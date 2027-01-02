/* node tools/check_class_claude.cjs。真的 ai.js + claude.js + live.js 的开关表 + 假接口，不联网、不用真 key。
   验证「免费的忙不过来时用 Claude Haiku」这条课堂翻译通道：关着一次不发、请求长什么样、记账和每月上限、
   拒答 / 限流 / 断网 / 取消各怎么办、只在课堂翻译里用、陪跑，还有设置和花费页上的字；
   没额度时这一句马上轮到 DeepSeek，没有别家顶时句子留着、提醒只弹一次；翻译方式「只用 Claude Haiku」；Haiku 写草稿的间隔和歇一分钟。 */
'use strict';
const assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs');
const read = f => fs.readFileSync(__dirname + '/../' + f, 'utf8');
const SRC = { ai: read('ai.js') + '\n;globalThis.AI = AI;', prompts: read('prompts-claude.js'), claude: read('claude.js'), live: read('live.js') };
const settle = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

/* 虚拟时钟：1.2 秒、4 秒、20 秒这些都不用真等，机器再忙结果也一样 */
function clockwork(start) {
  let clock = start, seq = 0;
  const timers = new Map();
  class FakeDate extends Date { constructor(...a) { if (a.length) super(...a); else super(clock); } static now() { return clock; } }
  return { Date: FakeDate, now: () => clock,
    setTimeout: (fn, ms = 0) => { const id = ++seq; timers.set(id, { fn, at: clock + Math.max(0, ms) }); return id; }, clearTimeout: id => { timers.delete(id); },
    async advance(ms) {
      const end = clock + ms; await settle();
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]); clock = Math.max(clock, due[1].at); due[1].fn(); await settle();
      }
      clock = end; await settle();
    } };
}
function load(settings, reply, flags) {
  const c = clockwork(Date.UTC(2026, 11, 16, 2)), store = new Map(), sent = [], toasts = [];
  const S = { translateProvider: 'pool', poolOff: {}, ...settings };
  const box = vm.createContext({ console, Date: c.Date, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, setInterval: () => 0, clearInterval() {}, AbortController, DOMException, TextEncoder, TextDecoder, URL, Blob, Response,
    window: { addEventListener() {}, removeEventListener() {} }, ...(flags ? { LIVE_FLAGS: flags } : {}),
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) }, Settings: { load: () => S }, toast: m => toasts.push(m),
    fetch: async (url, o) => { const x = { url, headers: o.headers, body: JSON.parse(o.body), signal: o.signal, who: /anthropic/.test(url) ? 'haiku' : /deepseek/.test(url) ? 'deepseek' : /groq/.test(url) ? 'groq' : 'gemini' }; sent.push(x); return reply(x.who, o, sent.filter(y => y.who === x.who).length, x); } });
  for (const f of ['ai', 'prompts', 'claude', 'live']) vm.runInContext(SRC[f], box);
  // 发一次翻译，把钟拨到它有结果为止
  const go = async job => { let out = null; job.then(r => { out = { r }; }, e => { out = { e }; }); await settle(); for (let i = 0; !out && i < 600; i++) await c.advance(50); if (!out) throw new Error('一直没有结果'); if (out.e) throw out.e; return out.r; };
  const costs = () => Object.values(box.AI.Costs.all())[0] || {};
  return { ...c, go, box, tr: o => go(box.AI.translateBatch(ask(o))), AI: box.AI, Claude: box.Claude, S, sent, store, toasts, costs, who: () => sent.map(x => x.who).join(' '), row: () => box.AI.poolStatus().find(p => p.id === 'claude') };
}
const stream = chunks => { const enc = new TextEncoder(), q = chunks.map(t => enc.encode(t)); return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => ({ read: async () => (q.length ? { value: q.shift(), done: false } : { done: true }), cancel: async () => {}, releaseLock() {} }) } }; };
const sse = evs => evs.map(e => 'data: ' + JSON.stringify(e) + '\n\n');
const haiku = (text, stop = 'end_turn') => stream(sse([{ type: 'message_start', message: { usage: { input_tokens: 1200, output_tokens: 1 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 40 } }]));
const other = (text, who = 'groq') => stream(sse([who === 'gemini' ? { candidates: [{ content: { parts: [{ text }] } }] } : { choices: [{ delta: { content: text } }] }]));
const no = (status, type = 'x', message = 'busy', h = {}, details) => ({ ok: false, status, headers: { get: k => h[k] ?? null }, text: async () => JSON.stringify({ type: 'error', error: { type, message, details } }) });
const hang = (_, o) => new Promise((__, rej) => o.signal.addEventListener('abort', () => rej(new DOMException('a', 'AbortError'))));
const ask = o => ({ classroom: true, items: [{ id: 's0', en: 'Assets equal liabilities plus equity.' }], context: [{ en: 'Hello.', zh: '你好。' }], glossary: { equity: '权益' }, courseName: '会计', ...o });
const ON = { claudeKey: 'sk-ant-test', classClaude: true, blockClassDeepSeek: true, deepseekKey: 'd' };
const GOOD = '<s0> 资产等于负债加权益。\n###\n{"items":[],"terms":[]}';
const fails = p => p.then(() => assert.fail('应该报错'), e => e);

(async () => {
  // 1. 请求长什么样、花费怎么记
  {
    const p = load(ON, () => haiku(GOOD)), seen = [], r = await p.tr({ onPartial: z => seen.push(z.s0) });
    assert.equal(r.items[0].zh, '资产等于负债加权益。'); assert.match(r.provider, /Haiku/); assert.ok(seen.includes('资产等于负债加权益。'), '边写边显示');
    const b = p.sent[0].body;
    assert.deepEqual([b.model, b.max_tokens, b.stream, b.thinking.type, b.output_config.effort], ['claude-haiku-5-5', 1500, true, 'disabled', 'low']); assert.ok(!('temperature' in b) && !('top_p' in b), '关掉思考的 Haiku 不能带 temperature');
    const sys = b.system[0].text, msg = b.messages[0].content;
    assert.match(sys, /字幕员/); assert.match(sys, /输出格式/); assert.match(msg, /^课程：会计/); assert.ok(!/输出格式|字幕员/.test(msg)); assert.match(msg, /equity = 权益/); assert.match(msg, /你好。/); assert.match(msg, /<s0> Assets equal/);
    const c = p.costs(); assert.ok(Math.abs(c.claude.usd - (1200 * .1 + 40 * .5) / 1e6) < 1e-12); assert.equal(c.cl_translate.calls, 1); assert.ok(!c.pool, '不算进免费模型池的次数'); assert.equal(p.row().today, 1);
    const q = load({ ...ON, claudeFast: 'claude-opus-5-6' }, () => haiku(GOOD)); await q.tr(); assert.equal(q.sent[0].body.model, 'claude-haiku-5-5', '用户把「快的」换成别的型号也不跟着变');
    const cut = load(ON, () => haiku('<s0> 第一句。\n<s1> 第二句写到一半', 'max_tokens')), x = await cut.tr({ items: [{ id: 's0', en: 'One.' }, { id: 's1', en: 'Two.' }] }); assert.deepEqual([...x.items.map(i => i.zh)], ['第一句。'], '写到字数上限：只留写完的整行');
  }
  // 2. 关着一次都不发；没填 key、只用 DeepSeek、不是课堂翻译，也不发
  for (const [why, s, o, flags] of [['没打开', { classClaude: false }], ['默认（没有这个设置）', { classClaude: undefined }], ['没填 key', { claudeKey: '  ' }], ['划词翻译', {}, { classroom: undefined }], ['开关表里关掉', {}, {}, { classClaude: 0 }]]) {
    const p = load({ ...ON, ...s, deepseekKey: '' }, () => haiku(GOOD), flags), e = await fails(p.tr(o)); assert.match(e.message, /还没有可用/, why); assert.equal(p.sent.length, 0, why); assert.equal(p.AI.canTranslate(ask(o)), false, why);
  }
  {
    const p = load({ ...ON, translateProvider: 'deepseek', blockClassDeepSeek: false }, () => { throw new TypeError('x'); }); await fails(p.tr()); assert.equal(p.who(), 'deepseek', '「只用 DeepSeek」时不碰 Haiku');
    const q = load(ON, () => haiku(GOOD)); assert.equal(q.AI.canTranslate({ classroom: true, blockDeepSeek: true }), true, '「课堂翻译不用 DeepSeek」只管 DeepSeek'); for (const poolFallback of ['pause', 'local']) assert.equal(load({ ...ON, poolFallback }, () => haiku(GOOD)).AI.canTranslate({ classroom: true }), true, '兜底选了什么不影响 Haiku');
  }
  console.log('OK 一次翻译的请求、记账、花费页用途都对；没打开 / 没填 key / 划词翻译 / 只用 DeepSeek 时一次都不发');

  // 3. 排在免费的后面、DeepSeek 的前面
  {
    const all = { ...ON, groqKey: 'g', blockClassDeepSeek: false }; let p = load(all, () => other(GOOD)); await p.tr(); assert.equal(p.who(), 'groq', '免费的能用就不花钱');
    p = load(all, w => (w === 'haiku' ? haiku(GOOD) : no(429, 'x', 'limited'))); await p.tr(); assert.equal(p.who(), 'groq groq haiku', '免费的都不行才找 Haiku，DeepSeek 在它后面');
  }
  // 4. 花到上限：当它不存在
  {
    const p = load({ ...ON, claudeBudget: .0001 }, () => haiku(GOOD)); p.store.set('tingkeben.costs', JSON.stringify({ '2026-12': { claude: { usd: 1 } } }));
    const e = await fails(p.tr()); assert.match(e.message, /这个月的额度用完了（1 月 1 日恢复）.*关掉「课堂翻译不用 DeepSeek」.*填一个免费翻译服务的 key/); assert.ok(!/填一个 DeepSeek/.test(e.message), '填过了的不再叫人填'); assert.equal(e.status, 403); assert.equal(p.sent.length, 0); assert.equal(p.AI.translateBlocker({ classroom: true, blockDeepSeek: true }), 'cap'); assert.ok(p.row().capped);
    p.S.groqKey = 'g'; const e2 = await fails(p.tr()); assert.ok(e2 && p.who().startsWith('groq'), '别家照常用');
    const q = load({ ...ON, claudeBudget: .0001, blockClassDeepSeek: false }, () => other(GOOD)); q.store.set('tingkeben.costs', JSON.stringify({ '2026-12': { claude: { usd: 1 } } })); await q.tr(); assert.equal(q.who(), 'deepseek', '到上限后照旧按设置用 DeepSeek');
    // 离上限太近、前面的还没写完时 claude.js 自己会拦：同样当它不存在，不歇它，也不说成断网
    const r = load({ ...ON, claudeBudget: 1, claudeBudgetOff: false }, () => haiku(GOOD)); r.store.set('tingkeben.costs', JSON.stringify({ '2026-12': { claude: { usd: .9999 } } })); const job = r.tr({ items: [{ id: 's0', en: 'One.' }] }), e3 = await fails(r.tr()); await job; assert.equal(e3.status, 429); assert.ok(!e3.offline && !r.row().cooling);
  }
  // 5. 拒答、限流、断网、取消、key 不对
  {
    let p = load({ ...ON, blockClassDeepSeek: false }, w => (w === 'haiku' ? haiku('', 'refusal') : other(GOOD))); let r = await p.tr(); assert.match(r.provider, /DeepSeek/); assert.ok(!p.row().cooling, '拒答：换下一家，不歇');
    p = load(ON, () => haiku('', 'refusal')); let e = await fails(p.tr()); assert.ok(e.refusal && !e.timeout); e = await fails(p.tr()); assert.ok(!e.offline, '不算断网');
    p = load(ON, () => { throw new TypeError('Failed to fetch'); }); e = await fails(p.tr()); assert.equal(e.timeout, true, '断网：句子要能放回队列'); assert.equal(e.status, 0);
    p = load(ON, () => no(429, 'rate_limit_error', 'slow', { 'retry-after': '5' })); const t0 = p.now(); e = await fails(p.tr()); assert.equal(e.status, 429); assert.equal(p.sent.length, 1, '限流：不在里面排队重试，马上交还'); assert.ok(p.now() - t0 < 500); assert.ok(!/自动再试了 0/.test(e.message)); assert.ok(p.row().cooling); await p.advance(7000); assert.ok(!p.row().cooling, '对方说 5 秒后再试，就按它说的');
    p = load(ON, hang); const ctl = new AbortController(); p.setTimeout(() => ctl.abort(), 800); e = await fails(p.tr({ signal: ctl.signal })); assert.equal(e.name, 'AbortError'); assert.equal(p.costs().cl_cut.calls, 1, '取消的也记一笔估算'); assert.ok(!p.row().cooling);
    p = load({ ...ON, claudeKey: 'sk-中文' }, () => haiku(GOOD)); e = await fails(p.tr()); assert.equal(e.status, 401, 'key 里混进中文：照 key 不对来提示，不说成断网'); assert.equal(p.sent.length, 0);
    p = load(ON, () => no(404, 'not_found_error', 'model: claude-haiku-5-5')); await fails(p.tr()); assert.ok(p.row().gone, '账号用不了这个型号：歇 6 小时'); p.S.claudeKey = 'sk-ant-new'; assert.ok(!p.row().cooling);
    p = load(ON, () => haiku('')); e = await fails(p.tr()); assert.ok(e.invalidTranslation, '回了空：和别家一样算没翻成，不算断网');
  }
  // claude.js 的老用法不变：不传 retries 照旧自动再试
  {
    const p = load(ON, (w, o, n) => (n < 3 ? no(529, 'overloaded_error') : haiku('好'))); p.Claude.cfg.backoff = [10, 10]; const t = await p.go(p.Claude.send({ model: 'claude-haiku-5-5', max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'x' }] }, { purpose: 'chat' })); assert.equal(t, '好'); assert.equal(p.sent.length, 3);
  }
  console.log('OK 免费的在前、DeepSeek 在后；到上限当它不存在；拒答换家、限流马上交还、断网回队列、取消也记账');

  // 6. 只剩它：出错只歇 3 秒；401 这些不算
  {
    let p = load(ON, () => no(529, 'overloaded_error')); await fails(p.tr()); assert.ok(p.row().cooling); await p.advance(3300); assert.ok(!p.row().cooling, '529 只歇 3 秒'); await fails(p.tr()); await p.advance(3300); assert.ok(p.row().cooling, '连着第二次照旧歇 20 秒');
    p = load(ON, () => no(401, 'authentication_error')); await fails(p.tr()); await p.advance(3300); assert.ok(p.row().cooling, 'key 不对不放宽，不然每句都撞一次');
  }
  // 7. 陪跑：免费的同公司不找，找 Haiku；Haiku 自己慢，再发一份
  {
    let p = load({ ...ON, groqKey: 'g' }, (w, o) => (w === 'groq' ? hang(w, o) : haiku(GOOD))); let r = await p.tr({ hedge: true }); assert.equal(p.who(), 'groq haiku'); assert.match(r.provider, /Haiku/); assert.ok(p.sent[0].signal.aborted);
    p = load({ ...ON, groqKey: 'g', geminiKey: 'm' }, (w, o) => (w === 'groq' ? hang(w, o) : w === 'gemini' ? other(GOOD, 'gemini') : haiku(GOOD))); await p.tr({ hedge: true }); assert.equal(p.who(), 'groq gemini', '有别的公司的免费服务就先找它');
    p = load(ON, (w, o, n) => (n === 1 ? hang(w, o) : haiku(GOOD))); r = await p.tr({ hedge: true }); assert.equal(p.who(), 'haiku haiku'); assert.match(r.provider, /Haiku/); assert.ok(!p.row().cooling, '自己陪自己不罚');
    p = load(ON, hang); await fails(p.tr({ hedge: true })); assert.equal(p.sent.length, 2); await p.advance(1900); assert.ok(!p.row().cooling, '两份都没成只算一次：从头一份失败起歇 3 秒');
    p = load(ON, hang); await fails(p.tr()); assert.equal(p.sent.length, 1, '课后补翻不抢跑');
    // 付费来陪跑的输了马上停（少花几个字的钱）；免费的陪跑要留到领跑的写完
    const first = (t, all) => { let done = false; const s = stream([]); s.body.getReader = () => ({ read: () => new Promise(res => p.setTimeout(() => { if (done) return res({ done: true }); done = true; res({ value: new TextEncoder().encode(sse([{ choices: [{ delta: { content: all } }] }])[0]), done: false }); }, t)), cancel: async () => {}, releaseLock() {} }); return s; };
    p = load({ ...ON, groqKey: 'g' }, (w, o) => (w === 'groq' ? first(1500, GOOD) : hang(w, o))); const job = p.AI.translateBatch(ask({ hedge: true })); await p.advance(1600); assert.equal(p.who(), 'groq haiku'); assert.ok(p.sent[1].signal.aborted, '第一家一出字，付费的就停'); assert.match((await p.go(job)).provider, /Groq/);
  }
  // 出错时给的办法要对得上：课堂翻译的 Haiku 归它自己的开关管，换「文字 AI」、换模型都没用
  {
    for (const [status, type, msg] of [[400, 'invalid_request_error', 'x'], [403, 'permission_error', 'x'], [403, 'x', 'region'], [404, 'not_found_error', 'model: claude-haiku-5-5'], [500, 'api_error', 'x'], [529, 'overloaded_error', 'x']]) {
      const p = load(ON, () => no(status, type, msg)), e = await fails(p.tr()); assert.ok(!/文字 AI 用哪家|换一个模型/.test(e.message), status + '：' + e.message); assert.match(e.message, /课堂翻译」把「免费的忙不过来时用 Claude Haiku」关掉/); const last = p.Claude.lastError().message; assert.ok(!/文字 AI 用哪家|换一个模型/.test(last) && /关掉/.test(last), '设置里「最近一次出错」也一样：' + last);
      const q = load(ON, () => no(status, type, msg)); q.Claude.cfg.backoff = [10, 10]; const t = await fails(q.go(q.Claude.send({ model: 'claude-haiku-5-5', max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'x' }] }, { purpose: 'chat' }))); assert.ok(!/课堂翻译/.test(t.message), '别的用途说法不变');
    }
    assert.ok(read('app.js').includes('免费的忙不过来时用 Claude Haiku'), '提示里说的开关名字要和设置里的一样');
  }
  console.log('OK 只剩 Haiku 时出错只歇 3 秒、key 不对不放宽；陪跑先找别家免费的，再找 Haiku，它自己慢就再发一份；输了马上停；报错时说的是它自己的开关');

  // 9. Claude 没额度：这一句马上轮到 DeepSeek，不等、不算连不上、不罚它歇着，也只说一次
  const LOW = () => no(400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.'), DS = { blockClassDeepSeek: false };
  for (const hedge of [false, true]) for (const [why, r] of [['余额不够', LOW], ['402', () => no(402, 'billing_error', 'x')], ['每月限额', () => no(400, 'invalid_request_error', 'You have reached your specified API usage limits.')]]) {
    const p = load({ ...ON, ...DS, groqKey: 'g' }, w => (w === 'haiku' ? r() : w === 'deepseek' ? other(GOOD) : no(429, 'x', 'limited'))), t0 = p.now(), x = await p.tr({ hedge });
    assert.match(x.provider, /DeepSeek/, why); assert.equal(p.who(), 'groq groq haiku deepseek', why); assert.ok(p.now() - t0 < 500, '不等'); assert.deepEqual([p.row().cooling, p.row().out, p.row().capped, p.AI.classClaude()], [false, true, false, 'out'], why); assert.equal(p.toasts.length, 1);
    await p.tr({ hedge }); assert.ok(p.who().endsWith('deepseek') && p.sent.filter(y => y.who === 'haiku').length === 1, '接下来的句子不再撞它'); assert.equal(p.toasts.length, 1);
    await p.advance(6 * 3600e3); assert.deepEqual([p.AI.classClaude(), p.row().out, p.row().cooling], ['ok', false, false], '6 小时后能再试，没被罚歇着');
  }
  {
    // 只剩它、又没 DeepSeek：说清楚几号恢复、填什么；不说成断网、限流。免费的还在歇时照旧等
    let p = load(ON, LOW), e = await fails(p.tr()); assert.equal(e.status, 403); assert.match(e.message, /说额度用完了（每月送的额度预计 1 月 1 日到）.*关掉「课堂翻译不用 DeepSeek」.*免费翻译服务/); assert.ok(!/填一个 DeepSeek/.test(e.message)); assert.ok(!e.offline && !e.timeout && e.gone);
    for (const [s, re] of [[{ deepseekKey: '' }, /去设置填一个 DeepSeek key、关掉「课堂翻译不用 DeepSeek」，或者填一个免费/], [{ deepseekKey: '', ...DS }, /去设置填一个 DeepSeek key，或者填一个免费/], [{ ...DS, poolOff: { deepseek: true } }, /去设置把模型池里的 DeepSeek 打开，或者填一个免费/]]) { const q = load({ ...ON, ...s }, LOW); assert.match((await fails(q.tr())).message, re); }
    assert.equal(p.AI.translateBlocker({ classroom: true }), 'out'); assert.equal(p.AI.translateBlocker({}), '', '划词翻译不归这个开关管，还有 DeepSeek');
    p = load({ ...ON, groqKey: 'g' }, w => (w === 'haiku' ? LOW() : no(429, 'x', 'limited'))); e = await fails(p.tr()); assert.equal(e.status, 429); assert.ok(!e.offline);
  }
  console.log('OK Claude 没额度：同一句马上轮到 DeepSeek，只撞一次、只说一次，不罚歇着；没有别家时说清楚几号恢复、填什么');

  // 9b. 模型池 + Haiku 能接班：「均衡」一直一句一翻，不看免费的还剩几次；它没额度、被关掉、没填 key 时，照老规矩看免费的
  {
    const POOL1 = { ...ON, cerebrasKey: 'c', cerebrasModel: 'm' };   // 只有一家免费的：没有 Haiku 就不够「一句一翻」
    assert.equal(load(POOL1, () => haiku(GOOD)).AI.roomy(), true);
    for (const s of [{ claudeKey: '' }, { classClaude: false }, { translateProvider: 'deepseek' }]) assert.equal(load({ ...POOL1, ...s }, () => haiku(GOOD)).AI.roomy(), false, JSON.stringify(s));
    const p = load({ ...ON, ...DS }, w => (w === 'haiku' ? LOW() : other(GOOD))); assert.equal(p.AI.roomy(), true); await p.tr(); assert.equal(p.AI.roomy(), false, '没额度了就回到老规矩');
  }
  console.log('OK 「均衡」：Haiku 能接班时一直一句一翻，它用不了时看免费的还剩多少');

  // 10. 翻译方式「只用 Claude Haiku」：先 Haiku，不行就 DeepSeek，不碰免费的
  const ONLY = { ...ON, ...DS, translateProvider: 'claude', groqKey: 'g', geminiKey: 'm' };
  {
    let p = load(ONLY, () => haiku(GOOD)); assert.equal(p.AI.translateProvider(), 'claude'); assert.equal(p.AI.roomy(), true, '一句一翻'); await p.tr({ hedge: true }); await p.tr({ classroom: undefined }); assert.equal(p.who(), 'haiku haiku', '划词翻译也用它'); assert.equal(p.AI.translateBlocker({}), '');
    p = load({ ...ONLY, classClaude: false }, () => haiku(GOOD)); await p.tr(); assert.equal(p.who(), 'haiku', '「免费的忙不过来时」那个开关不管这一项'); assert.equal(p.row().off, false);
    p = load(ONLY, (w, o, n) => (n === 1 ? hang(w, o) : haiku(GOOD))); await p.tr({ hedge: true }); assert.equal(p.who(), 'haiku haiku', '慢了自己再发一份');
    // 模型池里给 DeepSeek 的开关不影响它当备用
    for (const s of [{}, { poolFallback: 'pause', poolOff: { deepseek: true } }]) for (const hedge of [false, true]) {
      p = load({ ...ONLY, ...s }, w => (w === 'haiku' ? LOW() : other(GOOD))); const x = await p.tr({ hedge }); assert.equal(p.who(), 'haiku deepseek'); assert.match(x.provider, /DeepSeek/); assert.equal(p.AI.translateProvider(), 'deepseek', '没额度以后整个按「只用 DeepSeek」走'); assert.equal(p.AI.roomy(), false); await p.tr({ hedge }); assert.equal(p.who(), 'haiku deepseek deepseek');
      p = load({ ...ONLY, ...s }, w => (w === 'haiku' ? no(529, 'overloaded_error') : other(GOOD))); await p.tr({ hedge }); assert.equal(p.who(), 'haiku deepseek', '忙：这一句给 DeepSeek'); assert.ok(p.row().cooling && p.AI.roomy() === false); await p.tr({ hedge }); assert.equal(p.who(), 'haiku deepseek deepseek'); await p.advance(21e3); assert.equal(p.AI.roomy(), true); p.toasts.length && assert.fail('忙不提示');
    }
    // 到自己设的上限：一样
    p = load({ ...ONLY, claudeBudget: 1 }, w => other(GOOD)); p.store.set('tingkeben.claudeDays', JSON.stringify({ '2026-12-02': 1 })); await p.tr({ hedge: true }); assert.equal(p.who(), 'deepseek'); assert.ok(p.row().capped);
    // 没填 Claude key：和「只用 DeepSeek」一字不差
    const sent = []; for (const s of [{ translateProvider: 'deepseek' }, { translateProvider: 'claude', classClaude: true }]) { p = load({ ...ONLY, claudeKey: '', ...s }, () => other(GOOD)); await p.tr({ hedge: true }); sent.push(JSON.stringify(p.sent.map(x => [x.url, x.headers, x.body]))); assert.deepEqual([p.AI.translateProvider(), p.AI.roomy(), p.AI.translateBlocker({ classroom: true })], ['deepseek', false, '']); } assert.equal(sent[0], sent[1]);
    // 两家都不行：说得出差什么
    for (const [s, r, st, re, code] of [
      [{ claudeKey: '', deepseekKey: '' }, LOW, 401, /还没填 Claude 的 API key，也没填 DeepSeek key/, 'none'], [{ claudeKey: '', blockClassDeepSeek: true }, LOW, 403, /还没填 Claude 的 API key，DeepSeek 又被「课堂翻译不用 DeepSeek」挡住了/, 'guard'],
      [{ deepseekKey: '' }, LOW, 403, /额度用完了（每月送的额度预计 1 月 1 日到），也没填 DeepSeek key。.*填一个 DeepSeek key，或者把翻译方式改成模型池/, 'out'], [{ blockClassDeepSeek: true }, LOW, 403, /额度用完了（每月送的额度预计 1 月 1 日到），DeepSeek 又被.*关掉「课堂翻译不用 DeepSeek」(（重新开始录音后生效）)?，或者把翻译方式改成模型池/, 'out'],
      [{ deepseekKey: '', blockClassDeepSeek: true }, LOW, 403, /也没填 DeepSeek key，「课堂翻译不用 DeepSeek」还开着。去设置填一个 DeepSeek key、关掉「课堂翻译不用 DeepSeek」/, 'out'],
    ]) for (const hedge of [false, true]) { p = load({ ...ONLY, ...s }, r); const e = await fails(p.tr({ hedge })); assert.match(e.message, re, '撞上的那一句也说得对'); await fails(p.tr({ hedge })); assert.match((await fails(p.tr({ hedge }))).message, re); assert.equal((await fails(p.tr({ hedge }))).status, st); assert.ok(e.status === st, '第一句就说清楚：' + e.message); assert.equal(p.AI.translateBlocker({ classroom: true }), code); assert.ok(!/groq|gemini|deepseek/.test(p.who()) && p.sent.length <= 1); }
    p = load(ONLY, () => other(GOOD), { classClaude: 0 }); await p.tr(); assert.equal(p.who(), 'deepseek', '开关表里关掉：只剩 DeepSeek');
  }
  console.log('OK 「只用 Claude Haiku」：一句一翻、慢了自己再发一份、忙和没额度都由 DeepSeek 接上；没填 Claude key 时和「只用 DeepSeek」一字不差');

  // 10b. 真的 live.js：课上到一半没额度、又没人顶。句子留着不判失败，提醒只弹一次；填了 key（或者额度回来了）接着翻，横幅收起来
  for (const [s, fix, tip] of [[{ ...ONLY, deepseekKey: '' }, { deepseekKey: 'd' }, /填一个 DeepSeek key，或者/], [{ ...ONLY, blockClassDeepSeek: true }, { translateProvider: 'pool' }, /关掉「课堂翻译不用 DeepSeek」（重新开始录音后生效），或者把翻译方式改成模型池/], [ON, { groqKey: 'g' }, /或者填一个免费翻译服务的 key/]]) {
    const many = Array.from({ length: 8 }, (_, i) => `<s${i}> 资产等于负债。`).join('\n') + '\n###\n{"items":[],"terms":[]}';
    let n = 0; const p = load(s, w => (w === 'haiku' ? (++n <= 2 ? haiku(many) : LOW()) : other(many))), Live = vm.runInContext('LiveSession', p.box), said = [], st = [];
    const L = Object.create(Live.prototype); Object.assign(L, { segments: [], tq: [], glossary: {}, vocab: [], pace: 'fast', mode: 'VERBATIM', emit() {}, scheduleSave() {}, speakFinal() {}, blockDeepSeek: s.blockClassDeepSeek, onError: (m, kind) => said.push([m, kind]), onStatus: x => st.push([x, !!L.goneSaid]) });
    const speak = async k => { for (let i = 0; i < k; i++) { const g = { id: 'g' + L.segments.length, t: 0, en: 'Assets equal liabilities.', status: 'pending', queuedAt: p.now() }; L.segments.push(g); L.tq.push(g); L.pump(); await p.advance(3000); } };
    await speak(12); const sent = p.sent.length;
    assert.equal(said.length, 1, '提醒只弹一次：' + said.length); assert.equal(said[0][1], 'tr'); assert.match(said[0][0], /额度用完了.*去设置/); assert.match(said[0][0], tip);
    assert.equal(L.segments.filter(g => g.status === 'done').length, 2); assert.equal(L.segments.filter(g => g.status === 'failed').length, 0, '没翻的留在队列里'); assert.equal(n, 3, '只撞一次');
    Object.assign(p.S, fix); st.length = 0; await p.advance(30e3);
    assert.ok(L.segments.every(g => g.status === 'done') && p.sent.length > sent, '填好以后前面落下的也翻出来'); assert.deepEqual(st[0], ['live', false], '报一次状态，让界面收起横幅'); assert.equal(said.length, 1);
    // 一直没弄好就下课：剩下的算没翻成，课后能补
    const q = load(s, LOW), L2 = Object.create(vm.runInContext('LiveSession', q.box).prototype); Object.assign(L2, { segments: [], tq: [], glossary: {}, vocab: [], pace: 'fast', emit() {}, scheduleSave() {}, onError() {} });
    for (let i = 0; i < 3; i++) { const g = { id: 'x' + i, t: 0, en: 'A b c.', status: 'pending', queuedAt: 0 }; L2.segments.push(g); L2.tq.push(g); } L2.pump(); await q.advance(6000); L2.stopped = true; await q.advance(6000); assert.ok(L2.segments.every(g => g.status === 'failed') && !L2.tq.length);
  }
  console.log('OK 课上没额度又没人顶：只提醒一次、只撞一次，句子留着；弄好了接着翻，下课了留给课后补翻');

  // 11. 草稿用 Haiku
  {
    const D = { ...ON, ...DS, draftMode: 'claude' }, say = (p, o) => p.go(p.AI.translateDraft({ classroom: true, text: 'The midterm is on', context: [{ zh: '上一句' }], glossary: { midterm: '期中考试' }, courseName: '会计', ...o }));
    let p = load(D, () => haiku('期中考试在')), seen = []; assert.equal(await say(p, { onPartial: z => seen.push(z) }), '期中考试在'); assert.deepEqual(seen, ['期中考试在']);
    const b = p.sent[0].body; assert.deepEqual([b.model, b.max_tokens, b.stream, b.thinking, b.output_config], ['claude-haiku-5-5', 200, true, { type: 'disabled' }, { effort: 'low' }]); assert.ok(!('temperature' in b)); assert.equal(p.costs().cl_draft.calls, 1, '单独记一项');
    // 没填 key、没额度：照 DeepSeek 那一档走，提示词两家一样
    const q = load({ ...D, claudeKey: '' }, () => other('期中')), z = load({ ...D, draftMode: 'deepseek' }, () => other('期中')); await say(q); await say(z); assert.deepEqual(q.sent.map(x => [x.url, x.body]), z.sent.map(x => [x.url, x.body])); assert.equal(q.sent[0].body.messages[0].content, b.messages[0].content);
    assert.equal(await say(load({ ...D, claudeKey: '', blockClassDeepSeek: true }, () => other('x'))), '', '受「课堂翻译不用 DeepSeek」管'); assert.equal(await say(load({ ...D, blockClassDeepSeek: true }, () => haiku('期中'))), '期中', 'Haiku 不受它管');
    p = load(D, w => (w === 'haiku' ? LOW() : other('期中'))); await fails(say(p)); assert.equal(p.AI.draftBy(), 'deepseek'); assert.equal(await say(p), '期中'); assert.equal(p.who(), 'haiku deepseek');
    // 没额度也可能报 429：那不算忙，点了「再试」马上又用 Haiku，不用再等 60 秒
    p = load(D, () => no(429, 'rate_limit_error', 'x', {}, { error_code: 'enforced_spend_limit_reached' })); await fails(say(p)); assert.equal(p.AI.draftBy(), 'deepseek'); p.Claude.retryNow(); assert.equal(p.AI.draftBy(), 'claude');
    // 限流、忙：草稿停 60 秒，不重试；正式翻译照常找 Haiku
    for (const st of [429, 529]) {
      p = load({ ...D, translateProvider: 'claude' }, (w, o, n) => (n === 1 ? no(st, 'x', 'busy', { 'retry-after': '5' }) : haiku(GOOD))); await fails(say(p)); assert.equal(p.sent.length, 1, st + ' 不重试'); assert.equal(p.AI.draftBy(), 'rest'); assert.equal(await say(p), ''); assert.equal(p.sent.length, 1, '歇着时不发');
      assert.ok(!p.row().cooling && p.Claude.lastError() === null, '不连累正式翻译，也不算「最近一次出错」'); assert.match((await p.tr({ hedge: true })).provider, /Haiku/); await p.advance(59e3); assert.equal(p.AI.draftBy(), 'rest'); await p.advance(1100); assert.equal(p.AI.draftBy(), 'claude');
    }
    // 5 秒没写完就不等了
    p = load(D, hang); const t0 = p.now(), e = await fails(say(p)); assert.equal(e.name, 'AbortError'); assert.ok(p.now() - t0 <= 5100);

    // 真的 live.js：一直在说话，两次草稿之间隔多久；出错不影响录音那边
    const run = async (settings, reply, ms = 9000) => {
      const p = load(settings, reply), Live = vm.runInContext('LiveSession', p.box), at = [], f = p.box.fetch; p.box.fetch = (...a) => { at.push(p.now()); return f(...a); };
      const L = Object.create(Live.prototype); Object.assign(L, { segments: [], glossary: {}, draftEn: 'one two three', draftZh: '', recent: () => [], onInterim() {} });
      for (let i = 0; i < ms / 300; i++) { L.draftEn += ' word' + i; L.kickDraft(); await p.advance(300); }
      return { p, L, at, gaps: at.slice(1).map((t, i) => t - at[i]) };
    };
    let r = await run(D, () => haiku('中文')); assert.ok(r.at.length >= 5 && Math.min(...r.gaps) >= 1500, 'Haiku 至少隔 1.5 秒：' + r.gaps); assert.equal(r.L.draftZh, '中文');
    r = await run({ ...D, claudeKey: '' }, () => other('中文')); const old = await run({ ...D, draftMode: 'deepseek' }, () => other('中文')); assert.ok(Math.min(...r.gaps) >= 900 && Math.min(...r.gaps) < 1500); assert.deepEqual(r.gaps, old.gaps, '没填 Claude key：节奏和选 DeepSeek 时一样');
    r = await run(D, () => no(529, 'overloaded_error')); assert.equal(r.at.length, 1, '忙：一分钟内不再发'); assert.equal(r.L.draftOn(), false); assert.ok(!r.L.draftBusy, '出错以后能接着来'); await r.p.advance(60e3); assert.equal(r.L.draftOn(), true);
    r = await run(D, w => (w === 'haiku' ? LOW() : other('中文'))); assert.ok(r.p.who().startsWith('haiku deepseek deepseek'), '没额度：下一次草稿就换 DeepSeek'); assert.ok(!r.p.who().slice(5).includes('haiku'));
    r = await run({ ...D, claudeKey: '', blockClassDeepSeek: true }, () => other('x')); assert.equal(r.at.length, 0);
  }
  console.log('OK 草稿：请求和记账、两次之间至少 1.5 秒、忙了停 60 秒不重试不连累正式翻译、没额度换 DeepSeek；没填 Claude key 时和选 DeepSeek 一样');

  // 7b. 歇多久、什么时候再试
  {
    // Haiku 限流：每次都按它说的时间歇（5 到 60 秒），不越歇越久；没说时间的才按 1 分钟、5 分钟
    const p = load({ ...ON, deepseekKey: '' }, () => no(429, 'rate_limit_error', 'busy', { 'retry-after': '20' }));
    for (let i = 1; i <= 4; i++) { const e = await fails(p.tr()); assert.ok(e.waitMs >= 1000 && e.waitMs <= 5000, '告诉录音页几秒后再看：' + e.waitMs); assert.equal(p.sent.length, i); await p.advance(19e3); assert.ok(p.row().cooling); await p.advance(2.5e3); assert.ok(!p.row().cooling, `第 ${i} 次也只歇 20 秒`); }
    const long = load({ ...ON, deepseekKey: '' }, () => no(429, 'rate_limit_error', 'busy', { 'retry-after': '900' })); await fails(long.tr()); await long.advance(62e3); assert.ok(!long.row().cooling, '最多歇 1 分钟再看');
    const q = load({ ...ON, deepseekKey: '' }, () => no(429, 'rate_limit_error')); await fails(q.tr()); await q.advance(59e3); assert.ok(q.row().cooling); await q.advance(2e3); assert.ok(!q.row().cooling); await fails(q.tr()); await q.advance(290e3); assert.ok(q.row().cooling); await q.advance(11e3); assert.ok(!q.row().cooling);
    // 歇着的时候再来：不发请求，说最近一家还要多久
    const w = load({ ...ON, deepseekKey: '' }, () => no(429, 'rate_limit_error', 'busy', { 'retry-after': '10' })); await fails(w.tr()); await w.advance(8e3); const e = await fails(w.tr()); assert.equal(w.sent.length, 1); assert.ok(e.waitMs > 1500 && e.waitMs <= 3000, String(e.waitMs));
  }
  {
    // Haiku 明确回了「忙」、DeepSeek 又慢一次：网是通的，DeepSeek 只歇 3 秒。两家都没回音（多半断网）时不放宽
    const DS = p => p.AI.poolStatus().find(x => x.id === 'deepseek'), S2 = { ...ON, blockClassDeepSeek: false, translateProvider: 'claude' };
    const p = load(S2, (who, o) => (who === 'haiku' ? no(529, 'overloaded_error') : hang(who, o))); await fails(p.tr({ hedge: true })); assert.equal(p.who(), 'haiku deepseek'); assert.ok(DS(p).cooling); await p.advance(3.2e3); assert.ok(!DS(p).cooling && p.row().cooling, '只剩它一家：3 秒就再试');
    const q = load(S2, hang); await fails(q.tr({ hedge: true })); assert.ok(q.who().includes('deepseek')); await q.advance(3.2e3); assert.ok(DS(q).cooling, '都没回音：照旧歇 20 秒，不把句子的三次机会很快用完');
  }
  {
    // 今天免费的用完、付费的又接不上：说清楚填什么，留在队列里（gone），不说成「暂时受限」
    const day = () => no(429, 'x', 'Rate limit reached: tokens per day (TPD)'), G = { ...ON, groqKey: 'k', deepseekKey: '', blockClassDeepSeek: false };
    const p = load(G, who => (who === 'haiku' ? LOW() : day())); await fails(p.tr()); const e = await fails(p.tr()), n = p.sent.length; assert.ok(e.gone); assert.match(e.message, /今天免费的翻译额度用完了，Claude 说额度用完了.*填一个 DeepSeek key，就能接上/); await fails(p.tr()); assert.equal(p.sent.length, n, '不再白撞');
    p.S.deepseekKey = 'd'; await fails(p.tr()).catch(() => {}); assert.ok(p.who().endsWith('deepseek'), '填了 DeepSeek key 马上就去找它');
    const q = load({ ...G, claudeKey: '' }, day), x = await fails(q.tr()); assert.ok(x.gone); assert.match(x.message, /填一个 Claude key，或者填一个 DeepSeek key/); assert.match((await fails(load({ ...G, classClaude: false, deepseekKey: 'd', blockClassDeepSeek: true }, day).tr())).message, /打开「免费的忙不过来时用 Claude Haiku」，或者关掉「课堂翻译不用 DeepSeek」/);
    const m = load({ ...G, claudeKey: '' }, () => no(429, 'x', 'slow down')), y = await fails(m.tr()); assert.ok(!y.gone && y.waitMs, '每分钟的限流：过一会儿就好，照旧'); assert.match(y.message, /暂时受限/);
  }
  {
    // 正式翻译被 Haiku 限流了：草稿先让一分钟；之后 10 分钟里两样加起来快到 35 次就再让。没碰过限流的不管
    let busy = true; const D = { ...ON, draftMode: 'claude', translateProvider: 'claude', blockClassDeepSeek: true }, draft = p => p.go(p.AI.translateDraft({ classroom: true, text: 'The midterm is on' }));
    const p = load(D, () => (busy ? no(429, 'rate_limit_error', 'busy', { 'retry-after': '5' }) : haiku(GOOD))); await fails(p.tr()); assert.equal(p.AI.draftBy(), 'rest'); busy = false; await p.advance(61e3); assert.equal(p.AI.draftBy(), 'claude');
    const count = async p => { let n = 0; while (n < 60 && p.AI.draftBy() === 'claude') { if (n % 2) await draft(p); else await p.tr(); n++; } return n; }, n = await count(p); assert.ok(n >= 33 && n <= 37, '快到 35 次停草稿：' + n); await p.advance(61e3); assert.equal(p.AI.draftBy(), 'claude');
    assert.equal(await count(load(D, () => haiku(GOOD))), 60, '没碰过限流：不限草稿');
  }
  console.log('OK Haiku 每次限流按它说的时间歇；网是通的、只剩 DeepSeek 时只歇 3 秒；免费的今天用完又没人顶时说清楚填什么；草稿给正式翻译让路');

  // 8. 默认开（没填 Claude key 等于没有）、不跟着搬到别的设备、别的标签页改了要跟上；花费页和提示里的字
  {
    const db = read('db.js'), sync = read('sync.js'), app = read('app.js');
    assert.match(db, /classClaude: true,/); assert.match(db, /'claudeBudgetOff', 'claudeResetDay', 'classClaude'\]\) if \(all/); assert.ok(!sync.includes('classClaude'), 'sync.js 的两份名单里都不能有它');
    const piece = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return app.slice(i, j); };
    const p = load({ ...ON }, () => haiku(GOOD)); await p.tr();
    const html = vm.runInNewContext(piece('const PURPOSE', '\nfunction renderCosts') + `;claudeCosts(row)`, { Settings: { load: () => p.S }, Claude: p.Claude, AI: p.AI, row: p.costs() }); assert.match(html, /课堂翻译（Haiku）/); assert.match(html, /1 次/);
    const hint = (s, days) => { const q = load({ ...ON, ...s }, () => 0); if (days) q.store.set('tingkeben.claudeDays', JSON.stringify(days)); return vm.runInNewContext(piece('function classTranslationHint', '\n// split：') + ';classTranslationHint(S)', { AI: q.AI, S: q.S, claudeEmpty: x => q.Claude.spent(x) }); };
    assert.match(hint({}), /已阻止.*Claude Haiku（付费/); assert.match(hint({ blockClassDeepSeek: false }), /Claude Haiku（付费.*DeepSeek.*按用量计费/); assert.match(hint({ claudeKey: '' }), /还没填 Claude key/); assert.ok(!/Haiku/.test(hint({ classClaude: false }))); assert.ok(!/Haiku/.test(hint({ classClaude: false, blockClassDeepSeek: false })));
    assert.ok(!/Haiku/.test(hint({ translateProvider: 'deepseek', blockClassDeepSeek: false })), '只用 DeepSeek 时不提 Haiku');
    // 没额度：照样能录，别叫人改成仅听写；缺 key 才是要先改设置
    assert.match(hint({ translateProvider: 'claude' }, { '2026-12-02': 100 }), /额度用完了（1 月 1 日恢复），DeepSeek 又被阻止了，现在翻不了。照样能录音.*课后可以补翻/); assert.match(hint({ translateProvider: 'claude', claudeKey: '' }), /现在翻不了。请先改用模型池或仅听写/);
  }
  console.log('OK 默认开、只在本机；花费页有「课堂翻译」一项；开录页的提示写明会用付费的 Haiku');
})().catch(e => { console.error(e); process.exitCode = 1; });
