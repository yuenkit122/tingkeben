/* Claude 通道：浏览器直连 Claude 接口（流式）、把报错翻成人话、记花费、管花费上限。
   提示词在 prompts-claude.js，「现在用哪家」在 ai.js 的 textAI()，这里只管把请求发出去、把字接回来。

   用法（回调和 AI.deepseekStream 同形，onText 给的都是「到现在为止的全文」）：
     Claude.run('brief', { courseName, … }, { purpose: 'brief', signal, onText, onThinking, onAlive, onFinish })  →  全文

   · 不引 SDK（项目不用 npm），直接 fetch。key 只放在请求头里，不进报错、不进日志。
   · 出错时抛 AI.AIError，多带几个字段，见 fail()。写到一半才出错的，已经写出来的字在 e.partial 里，别丢。 */
const Claude = (() => {
  'use strict';
  const ENDPOINT = 'https://api.anthropic.com/v1/messages';
  const VERSION = '2023-06-01';   // 接口版本。2026-10-21 那版只是多禁了几个我们本来就不发的参数，要换只改这里

  /* ---------- 模型和单价 ----------
     美元 / 百万 token：in 普通输入、out 输出（思考也算）、read 从缓存读、write 写进缓存（5 分钟的那种）。
     官网调价就改这里。long：单次提问超过 LONG 个 token 时换的那一档 */
  const LONG = 100000;
  const MODELS = {
    'claude-sonnet-5-6': { name: 'Sonnet 5.6', price: { in: 2, out: 10, read: .1, write: 2.5 } },
    'claude-haiku-5-5': { name: 'Haiku 5.5', price: { in: .1, out: .5, read: .01, write: .125 }, long: { in: .5, out: 2.5, read: .05, write: .625 } },
    'claude-opus-5-6': { name: 'Opus 5.6', price: { in: 4, out: 20, read: .2, write: 5 } },
    'claude-opus-5-5': { name: 'Opus 5.5', price: { in: 4, out: 20, read: .2, write: 5 } },
  };
  const DEAREST = MODELS['claude-opus-5-6'];   // 表里没有的模型按最贵的算，宁可多算，不让上限形同虚设
  const nameOf = model => (MODELS[model] || { name: model }).name;
  const TIERS = { main: 'claudeMain', plain: 'claudePlain', fast: 'claudeFast', deep: 'claudeDeep' };
  const modelOf = (tier, s = Settings.load()) => String(s[TIERS[tier]] || '').trim() || ClaudePrompts.MODELS[tier];
  // u = { in, read, write, out }：三种输入加起来才是这次提问的总长度
  function cost(model, u) {
    const m = MODELS[model] || DEAREST;
    const p = m.long && u.in + u.read + u.write > LONG ? m.long : m.price;
    return (u.in * p.in + u.read * p.read + u.write * p.write + u.out * p.out) / 1e6;
  }
  const money = n => (n > 0 && n < .01 ? '不到 $0.01' : '$' + (n || 0).toFixed(2));
  const about = n => (n > 0 && n < .01 ? '' : '约 ') + money(n);   // 放在句子里用

  /* ---------- 花费和上限 ----------
     记在这台设备的用量表里（AI.Costs，按月），上限管的是所有月份加起来的累计数。
     并发：发之前先按「最坏情况」占个位（材料全按没命中缓存算、输出写满上限），写完再换成实际花的。
     边界：
     · 同一个页面里，最多超出上限「最后放行的那一个请求」的钱，平常几美分，最坏一两美元（一份写满 6.4 万 token 的笔记）。
     · 同时开几个标签页时，别的标签页正在跑的看不到，最多再各超出一个请求。
     · Mac 和 iPad 各记各的，两台都用的话要自己把上限分一分。
     · 中途停掉 / 断线的请求，接口来不及报思考用了多少，只能按写出来的字数估，会比账单少一点。
     · 发出去了、对方还没报第一个数就停掉的：官方没说收不收钱，按材料长度估一笔，单独记在「刚发出去就停了」里，可能比账单多。 */
  const WARNED = 'tingkeben.claudeWarned';
  let lost = 0;          // 本机存储写不进去（无痕模式、存满了）时先记在这里，不然上限永远到不了
  let warnedAt = null;   // 提醒过的是哪个上限值：调高以后重新算，到新的 80% 再提醒一次
  const flying = new Map();
  const saved = () => Object.values(AI.Costs.all()).reduce((n, m) => n + (Number(m && m.claude && m.claude.usd) || 0), 0);
  function budget(s = Settings.load()) {
    const spent = saved() + lost, cap = Number(s.claudeBudget) > 0 ? Number(s.claudeBudget) : 100;
    return { on: s.claudeBudgetOff !== true, cap, spent, pct: Math.round(spent / cap * 100) };
  }
  const RAISE = '去「设置 → AI 和 API key」的 Claude 那一栏把上限调高，或者把「文字 AI 用哪家」换回 DeepSeek';
  function gate(own) {
    const b = budget();
    if (!b.on) return;
    if (b.spent >= b.cap) throw fail(`Claude 已经花到你设的上限了（${about(b.spent)}，上限 $${b.cap}），这次没有发出去，也没有花钱。要接着用，${RAISE}。`, 0, { capped: true });
    let held = 0, n = 0;
    for (const [t, v] of flying) if (t !== own) { held += v; n++; }
    if (b.spent + held >= b.cap) throw fail(`离 Claude 的花费上限（$${b.cap}）很近了，前面还有 ${n} 个请求没写完，这次先不发。等它们写完再点一次；或者${RAISE}。`, 0, { capped: true });
  }
  function nudge() {
    const b = budget();
    if (!b.on || b.spent < b.cap * .8) return;
    try { warnedAt = localStorage.getItem(WARNED) || warnedAt; } catch (e) {}
    if (warnedAt === String(b.cap)) return;
    warnedAt = String(b.cap);
    try { localStorage.setItem(WARNED, warnedAt); } catch (e) {}
    if (typeof toast === 'function') toast(`Claude 已经花了${about(b.spent)}，是你设的上限 $${b.cap} 的 ${b.pct}%。${b.spent < b.cap ? '到了上限会停下来，不再发新请求' : '接下来不再发新请求'}；想多用就${RAISE.split('，')[0]}。`, 10000);
  }
  /* 一次请求的账。接口报的是累计数（开头报一次输入，收尾报一次输出），每次只把多出来的那部分记进去；
     输入一开头就记上，页面写到一半被系统关掉也不会整笔漏掉 */
  function meter(model, purpose) {
    const zero = { in: 0, read: 0, write: 0, out: 0 };
    let u = zero, usd = 0, begun = false, final = false;
    const book = next => {
      const now = cost(model, next), patch = { calls: begun ? 0 : 1, usd: now - usd };
      for (const k of Object.keys(zero)) patch[k] = next[k] - u[k];
      begun = true; u = next; usd = now;
      const before = saved();
      AI.Costs.add('claude', patch);
      AI.Costs.add('cl_' + purpose, patch);
      lost += Math.max(0, patch.usd - (saved() - before));
      nudge();
    };
    return {
      report(raw, last) {
        if (!raw) return;
        const pick = (k, old) => (typeof raw[k] === 'number' ? raw[k] : old);
        if (last) final = true;
        book({ in: pick('input_tokens', u.in), read: pick('cache_read_input_tokens', u.read), write: pick('cache_creation_input_tokens', u.write), out: pick('output_tokens', u.out) });
      },
      // 没等到收尾的用量就断了 / 停了：按已经写出来的字数估输出
      guess(text) { if (begun && !final) { const out = Math.max(u.out, tokens(text)); if (out > u.out) book({ ...u, out }); } },
      // 一个数都没报就停了：只估输入，换一个用途记，用量页里看得出哪些是估的
      unseen(size) { if (!begun) { purpose = 'cut'; book({ ...zero, in: size }); } },
      get info() { return { model, usd, usage: { ...u } }; },
    };
  }
  // 粗估 token：一个英文词约 1.3 个、一个汉字约 1.2 个，折下来都差不多是每个 UTF-8 字节 0.4 个
  const tokens = s => Math.ceil(new TextEncoder().encode(String(s || '')).length * .4);
  function sizeOf(body) {
    let n = 0;
    const add = b => {
      if (typeof b === 'string') n += tokens(b);
      else if (b.type === 'text') n += tokens(b.text);
      else if (b.type === 'image') n += 5000;
      else if (b.type === 'document') n += Math.max(5000, String((b.source && b.source.data) || '').length / 12);
    };
    [].concat(body.system || [], ...body.messages.map(m => m.content)).forEach(add);
    return Math.ceil(n);
  }
  const worst = body => cost(body.model, { in: 0, read: 0, write: sizeOf(body), out: body.max_tokens });

  /* ---------- 报错说人话 ----------
     字段：status（接口状态码；没收到回应、上限拦下的是 0）、partial（已经写出来的字）、detail（英文原文，给「详情」用，已经去掉 key）
     request 请求编号（找 Anthropic 查问题用，不含账号信息）
     记号：net 没连上或中途断了 · tooLong 材料太长 · capped 到了自己设的上限 · refusal 安全检查拦下 · again 过一会儿可以自动再试 · account 账号或余额的问题，换份材料也没用（只标在 400 / 404 上，别的看状态码就分得清） */
  const fail = (msg, status, more) => Object.assign(new AI.AIError(msg, status), { provider: 'claude', partial: '', detail: '' }, more);
  let last = null;       // 最近一次出错，只留在这个页面里（不存盘）：提示条一闪就没了，设置的 Claude 那一栏还能看到原因和详情
  const aborted = partial => Object.assign(new Error('已取消'), { name: 'AbortError', provider: 'claude', partial });
  const CONSOLE = 'platform.claude.com';
  const SWITCH = '先到设置里把「文字 AI 用哪家」换回 DeepSeek';
  const CLASS_OFF = '先到「设置 → 课堂翻译」把「免费的忙不过来时用 Claude Haiku」关掉';
  const AGAIN = [429, 500, 502, 503, 504, 529];
  /* 先看状态码和 error_code，再用英文原文挑一句更具体的。原文官方说过会改，所以每一支都有认不出来时的说法 */
  function explain(status, err, model) {
    const raw = String((err && err.message) || ''), code = (err && err.details && err.details.error_code) || '', type = (err && err.type) || '';
    const more = { type, code, again: AGAIN.includes(status) };
    const say = (msg, extra) => fail(msg, status, { ...more, ...extra });
    if (status === 401) return say('Claude 不认这个 API key。去「设置 → AI 和 API key」检查有没有贴错、少复制一段，或者这个 key 已经在 ' + CONSOLE + ' 里删掉了。');
    if (status === 402 || (status === 400 && /credit balance|billing/i.test(raw))) return say(`Claude 账户余额不够，或者付款出了问题。到 ${CONSOLE} 的 Billing 里充值（claude.ai 的会员费不能抵这里），或者${SWITCH}。`, { account: true });
    if (status === 403 && /region|countr|location|territor/i.test(raw)) return say(`你现在所在的地区或网络用不了 Claude。换个网络再试，或者${SWITCH}。`);
    if (status === 403) return say(`Claude 不让这个 key 用（403）：可能是现在的地区或网络不支持，也可能是账号还没验证、没开权限。换个网络试试，到 ${CONSOLE} 看看账号有没有提示，或者${SWITCH}。`);
    if (status === 404) return say(`这个 Claude 账号用不了 ${nameOf(model)}。去「设置 → AI 和 API key」的 Claude 那一栏换一个模型。`, { account: true });
    if (status === 400 && /retention/i.test(raw)) return say(`${nameOf(model)} 要求账号开着「30 天数据保留」，你的账号没开。到 ${CONSOLE} 的设置里打开，或者去听课本设置的 Claude 那一栏，把用着 Opus 5.6 的那几档换成 Opus 5.5（一样的价钱，没有这个要求）。`, { account: true });
    // 没限定工作区的 key 要另带一个请求头，听课本没地方填
    if (status === 400 && /usage limit|spend limit/i.test(raw)) return say(`Claude 账号的额度用到顶了（是 Anthropic 那边的限制，不是听课本里设的上限）。到 ${CONSOLE} 看看额度和恢复时间，或者${SWITCH}。`, { account: true });
    if (status === 400 && /workspace[ -]?id/i.test(raw)) return say(`这个 key 管的是整个组织，听课本用不了。到 ${CONSOLE} 选定一个工作区（workspace），在里面重新建一个 key，再贴到「设置 → AI 和 API key」。`, { account: true });
    if (status === 413 || (status === 400 && /too long|too large|context window|maximum context/i.test(raw))) return say('Claude 说这次给的材料太长，一次读不下。少选几份课件 / 录音再试。', { tooLong: true });
    if (status === 429 && code === 'enforced_spend_limit_reached') return say(`Claude 账号这个月的额度用到顶了（是 Anthropic 那边的限制，不是听课本里设的上限）。到 ${CONSOLE} 看看额度和恢复时间，或者${SWITCH}。`, { again: false });
    if (status === 429) return say('Claude 说请求太频繁了。过一两分钟再点一次。');
    if (status === 529) return say(`Claude 现在用的人太多，忙不过来。过几分钟再点一次，急用就${SWITCH}。`);
    if (status >= 500) return say(`Claude 那边临时出错了（${status}），不是你的问题。过几分钟再点一次，急用就${SWITCH}。`);
    return say(`Claude 没有接受这次请求（${status}），多半是听课本这边的问题。到「设置 → AI 和 API key」的 Claude 那一栏，把「最近一次出错」截图发给开发者；急用就${SWITCH}。`);
  }
  const broken = (text, e) => fail(`和 Claude 的连接中途断了（网络不稳？）${text ? '，这次没写完' : ''}。检查网络后再点一次。`, 0, { net: true, partial: text, detail: String((e && e.message) || '') });

  function readKey() {
    const k = String(Settings.load().claudeKey || '').trim();
    if (!k) throw fail('还没填 Claude 的 API key，先去「设置 → AI 和 API key」填。', 0);
    // 混进中文、空格、换行的 key 放不进请求头，浏览器会报一句看不懂的英文（有的还会把 key 原样带出来）
    if (/[^\x21-\x7e]/.test(k)) throw fail('Claude 的 API key 里混进了空格、换行或中文。去「设置 → AI 和 API key」删掉，重新复制一遍再贴。', 0);
    return k;
  }

  /* ---------- 发请求 ---------- */
  const cfg = {
    retries: 2,               // 忙 / 限流时最多自动再试几次
    backoff: [2000, 6000],    // 对方没说等多久时，自己等多久
    waitMax: 30000,           // 对方要我们等得比这更久：不干等，直接告诉用户
    quietMs: 120000,          // 这么久一点动静都没有（连心跳都没有）：当作连接挂住了，停下。写长 JSON 时心跳可能隔 30 秒，所以放宽些
  };
  // 排队等着再试：每 5 秒报一次「还活着」，免得调用方以为挂住了；点了停止马上醒
  const pause = (ms, signal, alive) => new Promise((resolve, reject) => {
    let left = ms, timer = null;
    const stop = () => { clearTimeout(timer); reject(aborted('')); };
    const step = () => {
      alive();
      if (left <= 0) { if (signal) signal.removeEventListener('abort', stop); resolve(); return; }
      const part = Math.min(5000, left); left -= part; timer = setTimeout(step, part);
    };
    if (signal) { if (signal.aborted) { stop(); return; } signal.addEventListener('abort', stop, { once: true }); }
    step();
  });
  const secondsOf = h => { if (!h) return null; const n = Number(h); if (Number.isFinite(n)) return Math.max(0, n); const d = Date.parse(h); return Number.isNaN(d) ? null : Math.max(0, (d - Date.now()) / 1000); };

  /* 发一次、读到底。返回 { text, stop, info, why }；没读完就出错的一律抛出去（带 partial） */
  async function once(body, key, { signal, json, purpose, text: onText, think: onThinking, alive }) {
    const ctl = new AbortController(), bill = meter(body.model, purpose);
    const stopIt = () => ctl.abort();
    let text = '', think = '', stop = '', why = '', over = false, sent = false, timer = null;
    const kinds = {};
    const beat = () => { clearTimeout(timer); timer = setTimeout(stopIt, cfg.quietMs); };
    const hide = t => String(t || '').split(key).join('…').replace(/sk-[\w-]{6,}/g, '…').slice(0, 400);
    const lostLine = e => (signal && signal.aborted ? aborted(text) : broken(text, e));
    const refused = (status, err, id) => {
      sent = false;   // 对方明确说了不行：不算钱
      const e = Object.assign(explain(status, err, body.model), { partial: text, request: hide(id), detail: hide([err && err.message, id].filter(Boolean).join(' · ')) });
      if (text) e.message += '（写到一半停的，这次没写完）';
      return e;
    };
    const on = {
      message_start: j => bill.report(j.message && j.message.usage),
      content_block_start: j => {
        const b = j.content_block || {};
        kinds[j.index] = b.type;
        // 要 JSON 的，正文是最后一个文字块
        if (b.type === 'text') { if (json) text = ''; if (b.text) { text += b.text; onText(text); } }
        if (b.type === 'thinking') onThinking(think);
      },
      content_block_delta: j => {
        const d = j.delta || {}, kind = kinds[j.index] || 'text';
        if (d.type === 'text_delta' && kind === 'text' && d.text) { text += d.text; onText(text); }
        else if (d.type === 'thinking_delta' && d.thinking) { think += d.thinking; onThinking(think); }
      },
      message_delta: j => {
        if (j.delta && j.delta.stop_reason) { stop = j.delta.stop_reason; why = (j.delta.stop_details && [j.delta.stop_details.category, j.delta.stop_details.explanation].filter(Boolean).join('：')) || ''; }
        bill.report(j.usage, !!stop);
      },
      // 已经开始写了才出错（多半是忙不过来）：状态码早就是 200 了，按错误类型补一个
      error: j => { const err = j.error || {}; throw refused({ overloaded_error: 529, rate_limit_error: 429, api_error: 500, timeout_error: 504 }[err.type] || 400, err, j.request_id); },
    };
    const line = l => {
      if (!l.startsWith('data:')) return;
      let j; try { j = JSON.parse(l.slice(5)); } catch (e) { return; }
      if (j && Object.prototype.hasOwnProperty.call(on, j.type)) on[j.type](j);
    };
    if (signal) { if (signal.aborted) throw aborted(''); signal.addEventListener('abort', stopIt); }
    try {
      beat();
      let res; sent = true;
      try {
        res = await fetch(ENDPOINT, {
          method: 'POST', signal: ctl.signal, body: JSON.stringify(body),
          headers: { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': VERSION, 'anthropic-dangerous-direct-browser-access': 'true' },
        });
      } catch (e) {
        if (signal && signal.aborted) throw aborted('');
        if (!ctl.signal.aborted) sent = false;   // 没连上（不是自己等太久停下的）：多半没送到，不估
        throw fail(`连不上 Claude。先检查网络；别的网页都能打开的话，可能是现在的网络或地区用不了 Claude，换个网络试试，或者${SWITCH}。`, 0, { net: true, detail: hide(e && e.message) });
      }
      if (!res.ok) {
        const raw = await res.text().catch(() => '');
        if (signal && signal.aborted) throw aborted('');
        let j = {}; try { j = JSON.parse(raw) || {}; } catch (e) {}
        const e = refused(res.status, j.error || { message: raw.replace(/<[^>]*>/g, ' ') }, j.request_id);
        e.wait = secondsOf(res.headers.get('retry-after'));
        throw e;
      }
      const reader = res.body.getReader(), dec = new TextDecoder();
      let buf = '';
      for (;;) {
        let part;
        try { part = await reader.read(); } catch (e) { throw lostLine(e); }
        buf += part.done ? dec.decode() + '\n' : dec.decode(part.value, { stream: true });
        if (!part.done) { beat(); alive(); }
        const lines = buf.split('\n'); buf = lines.pop();
        for (const l of lines) line(l.trim());
        // 说了停止原因就是写完了（用量也在同一条里），后面只剩一句收尾。不等连接关：收尾那一下断了、或者一直不关，这份答案也作数，不能让人再花一次钱
        if (stop && !part.done) reader.cancel().catch(() => {});
        if (stop || part.done) break;
      }
      if (signal && signal.aborted) throw aborted(text);
      if (!stop) throw lostLine();   // 连接关了但没说写完：是断了，不能当成写完了
      over = true;
      bill.guess(text);
      return { text, stop, why: hide(why), info: bill.info };
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', stopIt);
      if (!over) { bill.guess(text); if (sent) bill.unseen(sizeOf(body)); ctl.abort(); }
    }
  }

  /* body：完整的请求体。purpose：记账用的用途（和 DeepSeek 那边同一套名字）。retries：忙 / 限流时自动再试几次，课堂翻译传 0，马上交还给它换一家。
     onFinish(原因, { model, usd, usage })：写完时叫一次，'stop' 正常 / 'length' 写到字数上限 / 'refusal' 被安全检查拦下 */
  async function send(body, opts) {
    try { return await attempt(body, opts); }
    catch (e) {
      // 课堂翻译用的 Haiku 只归它自己的开关管，型号也是固定的：换「文字 AI」、换模型都没用，给的办法要对得上
      if (e && opts && opts.purpose === 'translate') e.message = String(e.message || e).replace(SWITCH, CLASS_OFF).replace(/去「设置 → AI 和 API key」的 Claude 那一栏换一个模型/, `请${CLASS_OFF}`);
      if (e && e.name !== 'AbortError') last = { at: Date.now(), message: String(e.message || e), detail: String(e.detail || '') };
      throw e;
    }
  }
  async function attempt(body, { onText, onThinking, onAlive, onFinish, signal, purpose = 'other', emptyOk = false, retries = cfg.retries } = {}) {
    const call = (fn, ...a) => { if (fn) try { fn(...a); } catch (e) {} };   // 页面那边画界面出错，不能把这次回答弄断
    const key = readKey(), json = !!(body.output_config && body.output_config.format), me = {};
    const opts = { signal, json, purpose, text: t => call(onText, t), think: t => call(onThinking, t), alive: () => call(onAlive) };
    gate(me);
    flying.set(me, worst(body));
    try {
      let tries = 0, redo = false, r;
      for (;;) {
        try { r = await once(body, key, opts); }
        catch (e) {
          // 只在「一个字都还没显示」时自动再试：已经有字了再从头来，页面上的字会突然消失
          if (!e.again || e.partial) throw e;
          const ms = e.wait != null ? Math.ceil(e.wait * 1000) : cfg.backoff[Math.min(tries, cfg.backoff.length - 1)];
          if (ms > cfg.waitMax) { e.message = `Claude 现在不接新请求，让我们等大约 ${ms > 90000 ? Math.ceil(ms / 60000) + ' 分钟' : Math.ceil(ms / 1000) + ' 秒'}。到时候再点一次；急用就${SWITCH}。`; throw e; }
          if (tries >= retries) { if (tries) e.message += `（已经自动再试了 ${tries} 次）`; throw e; }
          tries++;
          await pause(ms, signal, opts.alive);
          continue;
        }
        if (r.stop !== 'schema_enforcement_failed') break;
        // 格式没对上：这份不能用，丢掉再要一次（两次都要钱）
        if (redo) throw fail('Claude 连着两次都没按要求的格式写出来，这次没有结果。过一会儿再点一次；还不行就少选一些材料。', 0, { schema: true });
        redo = true; gate(me);
      }
      const end = r.stop === 'refusal' ? 'refusal' : r.stop === 'max_tokens' || r.stop === 'model_context_window_exceeded' ? 'length' : 'stop';
      call(onFinish, end, r.info);
      let text = r.text;
      if (end === 'refusal') throw fail(`Claude 的安全检查把这次的回答${text ? '拦在了半路，这次没写完' : '拦下了'}。换个说法、或者去掉敏感的材料再试；还不行就${SWITCH}。`, 0, { refusal: true, partial: text, detail: r.why });
      if (!text.trim() && !emptyOk) throw fail(end === 'length' ? 'Claude 把这次的篇幅都用在思考上了，正文一个字没写。再点一次试试；还不行就少选几份材料。' : 'Claude 没有返回内容。再点一次试试。', 0);
      if (end === 'length' && !json && (purpose === 'chat' || purpose === 'notes')) { text += AI.CUT_NOTE; opts.text(text); }
      return text;
    } finally { flying.delete(me); }
  }

  // 长材料按固定长度切，可能把一个表情、一个公式字母（占两个位置）切成半个。半个字不是合法的文字，对方多半会拒收，发之前统一去掉
  const whole = t => t.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, m => (m.length === 2 ? m : ''));

  /* 按提示词编号拼好请求体，换上设置里选的模型 */
  function build(id, params) {
    const body = ClaudePrompts.request(id, params);
    for (const b of [].concat(body.system || [], ...body.messages.map(m => m.content))) if (b.type === 'text') b.text = whole(b.text);
    body.model = modelOf(ClaudePrompts.get(id).tier);
    // 只有 Haiku 5.5 允许关掉思考；换成别的模型还带着会被拒收。思考也占篇幅，所以上限要放宽
    if (body.thinking && body.thinking.type === 'disabled' && body.model !== 'claude-haiku-5-5') { delete body.thinking; body.max_tokens = Math.max(body.max_tokens, 4000); }
    // 「把想的过程写成摘要」只对确认过认这个参数的型号带，换成别的型号就不带（照样能答，只是看不到思考内容）
    if (body.thinking && body.thinking.display && !['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-opus-5-5'].includes(body.model)) delete body.thinking;
    return body;
  }
  const run = (id, params, opts) => send(build(id, params), opts);

  /* 设置里的「测试」：真的发一次最小的请求。最多写 64 个 token，最贵也就半分钱人民币；写没写完不要紧，有回应就说明 key、余额、网络、模型都通 */
  async function test() {
    const model = modelOf('main');
    let usd = 0;
    await send({ model, max_tokens: 64, stream: true, output_config: { effort: 'low' }, messages: [{ role: 'user', content: '只回复 OK。' }] },
      { purpose: 'test', emptyOk: true, onFinish: (_, i) => { usd = i.usd; } });
    return { model, name: nameOf(model), usd };
  }

  return { MODELS, TIERS, cfg, modelOf, nameOf, cost, money, about, budget, worst, build, run, send, test, lastError: () => last };
})();
if (typeof globalThis !== 'undefined') globalThis.Claude = Claude;
