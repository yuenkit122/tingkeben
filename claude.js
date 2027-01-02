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
     按天记在这台设备上（本机日期 → 美元），上限管的是「这一期」加起来的数。一期从设置里选的那一天开始，默认 1 号。
     用量页的按月账（AI.Costs）另记一份，那边不管上限。
     并发：发之前先占个位（材料全按没命中缓存算，输出按写到上限的一半算），写完再换成实际花的。输出很少写满，按写满占的话，离上限还有好几美元就会把第二个请求挡下来。
     边界：
     · 同一个页面里，最多超出上限「最后放行的那一两个请求」的钱，平常几美分，最坏一两美元（一份写满 6.4 万 token 的笔记）。
     · 同时开几个标签页时，别的标签页正在跑的看不到，最多再各超出一个请求。
     · Mac 和 iPad 各记各的，两台都用的话要自己把上限分一分。
     · 中途停掉 / 断线的请求，接口来不及报思考用了多少，只能按写出来的字数估，会比账单少一点。
     · 发出去了、对方还没报第一个数就停掉的：官方没说收不收钱，按材料长度估一笔，单独记在「刚发出去就停了」里，可能比账单多。 */
  const WARNED = 'tingkeben.claudeWarned', DAYS = 'tingkeben.claudeDays', KEEP_DAYS = 70;
  const lost = {};       // 本机存储写不进去（无痕模式、存满了）时先记在这里，不然上限永远到不了。能写了就并进去
  let first = null;      // 第一次建的账写不进去时留着它：每次重新从按月的账里抄一遍，会把 lost 里的又算一遍
  let warnedAt = null;   // 这一期提醒到哪一步了，连同当时的上限值：中途调过上限的，按新的上限再提醒
  const flying = new Map();
  const filled = (k, s = Settings.load()) => !!String(s[k] || '').trim();
  const dayKey = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  /* 这一期从哪天到哪天。有些会员每月送的额度按扣款日到账，不是 1 号，所以哪天重新算可以设；那个月没有这一天，就算在当月最后一天 */
  function period(s = Settings.load()) {
    const now = new Date(), y = now.getFullYear(), m = now.getMonth(), day = Math.min(31, Math.max(1, Math.floor(Number(s.claudeResetDay)) || 1));
    const start = k => new Date(y, m + k, Math.min(day, new Date(y, m + k + 1, 0).getDate()));
    const k = now >= start(0) ? 0 : -1, next = start(k + 1);
    return { from: start(k), next, nextText: `${next.getMonth() + 1} 月 ${next.getDate()} 日` };
  }
  function days() {
    try { const d = JSON.parse(localStorage.getItem(DAYS)); if (d) return d; } catch (e) {}
    // 第一次建账：以前只按月记，分不出是哪天花的，这个月的都算在今天
    const today = dayKey(new Date()), old = AI.Costs.all()[today.slice(0, 7)], usd = Number(old && old.claude && old.claude.usd) || 0, d = first || (usd ? { [today]: usd } : {});
    try { localStorage.setItem(DAYS, JSON.stringify(d)); first = null; } catch (e) { first = d; }
    return { ...d };
  }
  function spend(usd) {
    const d = days(), today = dayKey(new Date()), old = new Date();
    old.setDate(old.getDate() - KEEP_DAYS);
    lost[today] = (lost[today] || 0) + usd;
    for (const [k, v] of Object.entries(lost)) d[k] = (Number(d[k]) || 0) + v;
    for (const k of Object.keys(d)) if (k < dayKey(old)) delete d[k];
    try { localStorage.setItem(DAYS, JSON.stringify(d)); for (const k of Object.keys(lost)) delete lost[k]; } catch (e) {}
  }
  function budget(s = Settings.load()) {
    const { from, next, nextText } = period(s), a = dayKey(from), b = dayKey(next), cap = Number(s.claudeBudget) > 0 ? Number(s.claudeBudget) : 100;
    let spent = 0;
    for (const book of [days(), lost]) for (const [k, v] of Object.entries(book)) if (k >= a && k < b) spent += Number(v) || 0;
    return { on: s.claudeBudgetOff !== true, cap, spent, pct: Math.round(spent / cap * 100), next, nextText };
  }

  /* ---------- 没额度了 ----------
     接口说余额不够 / 这个月的额度到顶时记一笔，各标签页都看得到，这段时间就不再找 Claude（AI.textAI() 会换成 DeepSeek）。
     6 小时后、或者新的一期开始时（取早的）再试一次：被拒不花钱，成了就清掉。换了 key（db.js 的 save 里叫 retryNow）也清掉。
     过了时间记号先留着不删：再试还是没额度的话，不用每 6 小时提醒一遍 */
  const OUT = 'tingkeben.claudeOut', HOLD_MS = 6 * 3600e3;
  let outMem = null;     // 写不进本机时先记在这里
  const outMark = () => { let o = null; try { o = JSON.parse(localStorage.getItem(OUT)); } catch (e) {} return outMem && !(o && o.at >= outMem.at) ? outMem : o; };   // 两边都有时看新的
  const outInfo = () => { const o = outMark(), now = Date.now(); return o && now >= o.at && now < o.retryAt ? o : null; };
  const retryNow = () => { outMem = null; try { localStorage.removeItem(OUT); } catch (e) {} };
  function ranOut(why, purpose) {
    const old = outMark(), p = period(), at = Date.now(), now = { at, why, retryAt: Math.min(at + HOLD_MS, p.next.getTime()) };
    try { localStorage.setItem(OUT, JSON.stringify(now)); outMem = null; } catch (e) { outMem = now; }
    // 好几个请求同时撞上的，第一个说过就行。设置里点「测试」的，按钮旁边就写着结果，不再弹
    if (purpose !== 'test' && (!old || old.at < p.from.getTime())) tell(standIn() ? `Claude 说额度用完了，${onlyText()}先换成 DeepSeek；之后会自动再试。` : `Claude 说额度用完了。${fillDs()}之后也会自动再试 Claude。`);
  }
  // 现在能不能用：'nokey' 没填 key | 'cap' 花到这一期的上限了 | 'out' 接口说没额度了 | 'ok'
  function state(s = Settings.load()) {
    if (!filled('claudeKey', s)) return 'nokey';
    const b = budget(s);
    return b.on && b.spent >= b.cap ? 'cap' : outInfo() ? 'out' : 'ok';
  }
  /* 「额度用完了，几号恢复」这半句，设置、主页、录音页、问 AI、报错都用它，别处不要另写一种。没事时是空的。
     余额不够的那种不能说「几号恢复」：只有每月送的额度才会自己到，自己充值的要去充 */
  function spent(s = Settings.load()) {
    const st = state(s), day = period(s).nextText, o = outInfo();
    if (st === 'cap') return `Claude 这个月的额度用完了（${day}恢复）`;
    return st !== 'out' ? '' : `Claude 说额度用完了（${o && o.why === 'balance' ? `每月送的额度预计 ${day}到` : `预计 ${day}恢复`}）`;
  }

  const RAISE = '去「设置 → AI 和 API key」的 Claude 那一栏把上限调高';
  const standIn = () => Settings.load().textProvider === 'claude' && filled('deepseekKey');   // Claude 不能用时，写字的功能有没有 DeepSeek 顶上
  const onlyText = () => (Settings.load().blockClassDeepSeek ? '笔记、问 AI 这些' : '');   // 开着「课堂翻译不用 DeepSeek」时，课堂翻译不会跟着换，别说成全换了
  const fillDs = () => (filled('deepseekKey') ? '' : '去设置里填一个 DeepSeek key 就能自动接上。');
  const tell = text => { if (typeof toast === 'function') toast(text, 10000); };
  function gate(own, purpose) {
    const b = budget(), o = outInfo();
    if (b.on && b.spent >= b.cap) throw fail(`Claude 这个月的额度用完了：已经花到你设的上限（${about(b.spent)}，上限 $${b.cap}），${b.nextText}恢复。这次没有发出去，也没有花钱。${fillDs()}想现在接着用 Claude，${RAISE}。`, 0, { capped: true });
    if (o && purpose !== 'test') throw noCredit(o.why, 0);   // 设置里的「测试」照发：刚充了钱，点一下就能恢复
    if (!b.on) return;
    let held = 0, n = 0;
    for (const [t, v] of flying) if (t !== own) { held += v; n++; }
    if (b.spent + held >= b.cap) throw fail(`离 Claude 这个月的上限（$${b.cap}）很近了，前面还有 ${n} 个请求没写完，这次先不发。等它们写完再点一次；${fillDs()}想多用，${RAISE}。`, 0, { capped: true, held: true });   // held：钱还没花完，只是别的请求占着。换 DeepSeek 时不能说成「没额度了」
  }
  function nudge() {
    const s = Settings.load(), b = budget(s);
    if (!b.on || b.spent < b.cap * .8) return;
    const full = b.spent >= b.cap, step = [dayKey(period(s).from), b.cap, full ? 'full' : 'near'].join('|');
    let said = ''; try { said = localStorage.getItem(WARNED); } catch (e) {}
    if (warnedAt === step || said === step) return;   // 本机写不进去时，存着的是老的，要看这个页面自己记的
    warnedAt = step;
    try { localStorage.setItem(WARNED, step); } catch (e) {}
    if (full) tell('Claude 这个月的额度用完了，' + (standIn() ? `${onlyText()}已经自动换成 DeepSeek，${b.nextText}换回来。` : `${b.nextText}恢复。${fillDs()}`));
    else tell(`Claude 这个月已经花了${about(b.spent)}，是你设的上限 $${b.cap} 的 ${b.pct}%。到了上限${standIn() ? (onlyText() ? '，' + onlyText() : '') + '会自动换成 DeepSeek' : '会停下来'}，${b.nextText}${standIn() ? '换回来' : '恢复'}；想多用就${RAISE}。`);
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
      spend(patch.usd);
      AI.Costs.add('claude', patch);
      AI.Costs.add('cl_' + purpose, patch);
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
  // 粗估 token，宁可多算一点：英文、数字约 3.3 个字符 1 个，中文每个字约 1.2 个
  const tokens = s => { s = String(s || ''); const zh = (s.match(/[^\x00-\x7f]/g) || []).length; return Math.ceil((s.length - zh) * .3 + zh * 1.2); };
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
  const worst = body => cost(body.model, { in: 0, read: 0, write: sizeOf(body), out: body.max_tokens });   // 最坏要花多少：输出写满
  const seat = body => cost(body.model, { in: 0, read: 0, write: sizeOf(body), out: body.max_tokens / 2 });   // 占位按这个

  /* ---------- 报错说人话 ----------
     字段：status（接口状态码；没收到回应、上限拦下的是 0）、partial（已经写出来的字）、detail（英文原文，给「详情」用，已经去掉 key）
     request 请求编号（找 Anthropic 查问题用，不含账号信息）
     记号：net 没连上或中途断了 · tooLong 材料太长 · capped 到了自己设的上限 · out Claude 那边没额度了（capped 和 out 都会换成 DeepSeek，见 AI.write） · refusal 安全检查拦下 · again 过一会儿可以自动再试 · account 账号或余额的问题，换份材料也没用（只标在 400 / 404 上，别的看状态码就分得清） */
  const fail = (msg, status, more) => Object.assign(new AI.AIError(msg, status), { provider: 'claude', partial: '', detail: '' }, more);
  let last = null;       // 最近一次出错，只留在这个页面里（不存盘）：提示条一闪就没了，设置的 Claude 那一栏还能看到原因和详情
  const aborted = partial => Object.assign(new Error('已取消'), { name: 'AbortError', provider: 'claude', partial });
  const CONSOLE = 'platform.claude.com';
  const SWITCH = '先到设置里把「文字 AI 用哪家」换回 DeepSeek';
  const CLASS_OFF = '先到「设置 → 课堂翻译」把「免费的忙不过来时用 Claude Haiku」关掉';
  const TR_OTHER = '先到「设置 → 课堂翻译」换一种翻译';
  const AGAIN = [429, 500, 502, 503, 504, 529];
  // why：'balance' 余额不够、付款出问题 | 'limit' Anthropic 那边的限额到顶
  const noCredit = (why, status, more) => fail((why === 'balance'
    ? `Claude 说额度用完了：账户余额不够，或者付款出了问题。${fillDs()}每月送的额度预计 ${period().nextText}到；自己充值的，到 ${CONSOLE} 的 Billing 里充好，再到「设置 → AI 和 API key」点「现在就试试 Claude」（claude.ai 的会员费不能抵这里；有些会员每月送 API 额度，要先领）。`
    : `Claude 说额度用完了：到了 Anthropic 那边的每月限制（不是听课本里设的上限），预计 ${period().nextText}恢复。${fillDs()}到 ${CONSOLE} 能看到额度和恢复时间。`), status, { ...more, again: false, account: true, out: true, why });
  /* 先看状态码和 error_code，再用英文原文挑一句更具体的。原文官方说过会改，所以每一支都有认不出来时的说法 */
  function explain(status, err, model) {
    const raw = String((err && err.message) || ''), code = (err && err.details && err.details.error_code) || '', type = (err && err.type) || '';
    const more = { type, code, again: AGAIN.includes(status) };
    const say = (msg, extra) => fail(msg, status, { ...more, ...extra });
    if (status === 401) return say('Claude 不认这个 API key。去「设置 → AI 和 API key」检查有没有贴错、少复制一段，或者这个 key 已经在 ' + CONSOLE + ' 里删掉了。');
    if (status === 402 || (status === 400 && /credit balance|billing/i.test(raw))) return noCredit('balance', status, more);
    if (status === 403 && /region|countr|location|territor/i.test(raw)) return say(`你现在所在的地区或网络用不了 Claude。换个网络再试，或者${SWITCH}。`);
    if (status === 403) return say(`Claude 不让这个 key 用（403）：可能是现在的地区或网络不支持，也可能是账号还没验证、没开权限。换个网络试试，到 ${CONSOLE} 看看账号有没有提示，或者${SWITCH}。`);
    if (status === 404) return say(`这个 Claude 账号用不了 ${nameOf(model)}。去「设置 → AI 和 API key」的 Claude 那一栏换一个模型。`, { account: true });
    if (status === 400 && /retention/i.test(raw)) return say(`${nameOf(model)} 要求账号开着「30 天数据保留」，你的账号没开。到 ${CONSOLE} 的设置里打开，或者去听课本设置的 Claude 那一栏，把用着 Opus 5.6 的那几档换成 Opus 5.5（一样的价钱，没有这个要求）。`, { account: true });
    // 没限定工作区的 key 要另带一个请求头，听课本没地方填
    if (status === 400 && /usage limit|spend limit/i.test(raw)) return noCredit('limit', status, more);
    if (status === 400 && /workspace[ -]?id/i.test(raw)) return say(`这个 key 管的是整个组织，听课本用不了。到 ${CONSOLE} 选定一个工作区（workspace），在里面重新建一个 key，再贴到「设置 → AI 和 API key」。`, { account: true });
    if (status === 413 || (status === 400 && /too long|too large|context window|maximum context/i.test(raw))) return say('Claude 说这次给的材料太长，一次读不下。少选几份课件 / 录音再试。', { tooLong: true });
    if (status === 429 && code === 'enforced_spend_limit_reached') return noCredit('limit', status, more);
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
      // 写到一半的不自动换（写好的字会突然没了），但要说清楚再点一次会怎样
      if (text) e.message = e.out && standIn() ? 'Claude 写到一半说额度用完了，这次没写完。现在由 DeepSeek 顶着，再试一次就由它来写。' : e.message + '（写到一半停的，这次没写完）';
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
      error: j => { const err = j.error || {}; throw refused({ billing_error: 402, overloaded_error: 529, rate_limit_error: 429, api_error: 500, timeout_error: 504 }[err.type] || 400, err, j.request_id); },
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
      if (e && opts && /^(translate|draft)$/.test(opts.purpose)) {
        const off = opts.purpose === 'draft' || Settings.load().translateProvider === 'claude' ? TR_OTHER : CLASS_OFF;
        e.message = String(e.message || e).replace(SWITCH, off).replace(/去「设置 → AI 和 API key」的 Claude 那一栏换一个模型/, `请${off}`);
      }
      if (e && e.name !== 'AbortError' && !(opts && opts.purpose === 'draft')) last = { at: Date.now(), message: String(e.message || e), detail: String(e.detail || '') };
      throw e;
    }
  }
  async function attempt(body, { onText, onThinking, onAlive, onFinish, signal, purpose = 'other', emptyOk = false, retries = cfg.retries } = {}) {
    const call = (fn, ...a) => { if (fn) try { fn(...a); } catch (e) {} };   // 页面那边画界面出错，不能把这次回答弄断
    const key = readKey(), json = !!(body.output_config && body.output_config.format), me = {};
    const opts = { signal, json, purpose, text: t => call(onText, t), think: t => call(onThinking, t), alive: () => call(onAlive) };
    gate(me, purpose);
    flying.set(me, seat(body));
    try {
      let tries = 0, redo = false, r;
      for (;;) {
        const began = Date.now();
        try { r = await once(body, key, opts); }
        catch (e) {
          if (e.out && String(Settings.load().claudeKey || '').trim() === key) ranOut(e.why, purpose);   // 等回话时已经换了 key 的不算
          // 只在「一个字都还没显示」时自动再试：已经有字了再从头来，页面上的字会突然消失
          if (!e.again || e.partial) throw e;
          const ms = e.wait != null ? Math.ceil(e.wait * 1000) : cfg.backoff[Math.min(tries, cfg.backoff.length - 1)];
          if (ms > cfg.waitMax) { e.message = `Claude 现在不接新请求，让我们等大约 ${ms > 90000 ? Math.ceil(ms / 60000) + ' 分钟' : Math.ceil(ms / 1000) + ' 秒'}。到时候再点一次；急用就${SWITCH}。`; throw e; }
          if (tries >= retries) { if (tries) e.message += `（已经自动再试了 ${tries} 次）`; throw e; }
          tries++;
          await pause(ms, signal, opts.alive);
          continue;
        }
        const o = outMark();
        if (o && o.at < began) retryNow();   // 说过没额度、后来发的又成了：清掉。没额度之前就发出去的那些不算
        if (r.stop !== 'schema_enforcement_failed') break;
        // 格式没对上：这份不能用，丢掉再要一次（两次都要钱）
        if (redo) throw fail('Claude 连着两次都没按要求的格式写出来，这次没有结果。过一会儿再点一次；还不行就少选一些材料。', 0, { schema: true });
        redo = true; gate(me, purpose);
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

  /* 设置里的「测试」：真的发一次最小的请求。最多写 64 个 token，用最贵的 Opus 也不到 1 分钱人民币；写没写完不要紧，有回应就说明 key、余额、网络、模型都通 */
  async function test() {
    const model = modelOf('main');
    let usd = 0;
    try {
      await send({ model, max_tokens: 64, stream: true, output_config: { effort: 'low' }, messages: [{ role: 'user', content: '只回复 OK。' }] },
        { purpose: 'test', emptyOk: true, onFinish: (_, i) => { usd = i.usd; } });
    } catch (e) {
      // 第一次来填 key 的人最常碰到这个：先说现在就能做的，不说「几号恢复」
      if (e.why === 'balance') e.message = `key 是对的，但 Claude 账户里没有余额，或者付款出了问题。去 ${CONSOLE} 的 Billing 里充值或领额度，再点一次测试（claude.ai 的会员费不能抵这里；有些会员每月送 API 额度，要先领）。`;
      throw e;
    }
    return { model, name: nameOf(model), usd };
  }

  return { MODELS, TIERS, cfg, modelOf, nameOf, cost, money, about, period, budget, state, spent, outInfo, retryNow, worst, build, run, send, test, lastError: () => last };
})();
if (typeof globalThis !== 'undefined') globalThis.Claude = Claude;
