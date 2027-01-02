/* node tools/check_class_claude.cjs。真的 ai.js + claude.js + live.js 的开关表 + 假接口，不联网、不用真 key。
   验证「免费的忙不过来时用 Claude Haiku」这条课堂翻译通道：默认关、关着一次不发、请求长什么样、记账和花费上限、
   拒答 / 限流 / 断网 / 取消各怎么办、只在课堂翻译里用、陪跑，还有设置和花费页上的字。 */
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
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, Settings: { load: () => S }, toast: m => toasts.push(m),
    fetch: async (url, o) => { const x = { url, headers: o.headers, body: JSON.parse(o.body), signal: o.signal, who: /anthropic/.test(url) ? 'haiku' : /deepseek/.test(url) ? 'deepseek' : /groq/.test(url) ? 'groq' : 'gemini' }; sent.push(x); return reply(x.who, o, sent.filter(y => y.who === x.who).length, x); } });
  for (const f of ['ai', 'prompts', 'claude', 'live']) vm.runInContext(SRC[f], box);
  // 发一次翻译，把钟拨到它有结果为止
  const go = async job => { let out = null; job.then(r => { out = { r }; }, e => { out = { e }; }); await settle(); for (let i = 0; !out && i < 600; i++) await c.advance(50); if (!out) throw new Error('一直没有结果'); if (out.e) throw out.e; return out.r; };
  const costs = () => Object.values(box.AI.Costs.all())[0] || {};
  return { ...c, go, tr: o => go(box.AI.translateBatch(ask(o))), AI: box.AI, Claude: box.Claude, S, sent, store, toasts, costs, who: () => sent.map(x => x.who).join(' '), row: () => box.AI.poolStatus().find(p => p.id === 'claude') };
}
const stream = chunks => { const enc = new TextEncoder(), q = chunks.map(t => enc.encode(t)); return { ok: true, status: 200, headers: { get: () => null }, body: { getReader: () => ({ read: async () => (q.length ? { value: q.shift(), done: false } : { done: true }), cancel: async () => {}, releaseLock() {} }) } }; };
const sse = evs => evs.map(e => 'data: ' + JSON.stringify(e) + '\n\n');
const haiku = (text, stop = 'end_turn') => stream(sse([{ type: 'message_start', message: { usage: { input_tokens: 1200, output_tokens: 1 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }, { type: 'message_delta', delta: { stop_reason: stop }, usage: { output_tokens: 40 } }]));
const other = (text, who = 'groq') => stream(sse([who === 'gemini' ? { candidates: [{ content: { parts: [{ text }] } }] } : { choices: [{ delta: { content: text } }] }]));
const no = (status, type = 'x', message = 'busy', h = {}) => ({ ok: false, status, headers: { get: k => h[k] ?? null }, text: async () => JSON.stringify({ type: 'error', error: { type, message } }) });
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
    const e = await fails(p.tr()); assert.match(e.message, /上限/); assert.equal(e.status, 403); assert.equal(p.sent.length, 0); assert.equal(p.AI.translateBlocker({ classroom: true, blockDeepSeek: true }), 'cap'); assert.ok(p.row().capped);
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
    for (const [status, type, msg] of [[400, 'invalid_request_error', 'x'], [400, 'x', 'credit balance is too low'], [403, 'permission_error', 'x'], [403, 'x', 'region'], [404, 'not_found_error', 'model: claude-haiku-5-5'], [500, 'api_error', 'x'], [529, 'overloaded_error', 'x']]) {
      const p = load(ON, () => no(status, type, msg)), e = await fails(p.tr()); assert.ok(!/文字 AI 用哪家|换一个模型/.test(e.message), status + '：' + e.message); assert.match(e.message, /课堂翻译」把「免费的忙不过来时用 Claude Haiku」关掉/); const last = p.Claude.lastError().message; assert.ok(!/文字 AI 用哪家|换一个模型/.test(last) && /关掉/.test(last), '设置里「最近一次出错」也一样：' + last);
      const q = load(ON, () => no(status, type, msg)); q.Claude.cfg.backoff = [10, 10]; const t = await fails(q.go(q.Claude.send({ model: 'claude-haiku-5-5', max_tokens: 50, stream: true, messages: [{ role: 'user', content: 'x' }] }, { purpose: 'chat' }))); assert.ok(!/课堂翻译/.test(t.message), '别的用途说法不变');
    }
    assert.ok(read('app.js').includes('免费的忙不过来时用 Claude Haiku'), '提示里说的开关名字要和设置里的一样');
  }
  console.log('OK 只剩 Haiku 时出错只歇 3 秒、key 不对不放宽；陪跑先找别家免费的，再找 Haiku，它自己慢就再发一份；输了马上停；报错时说的是它自己的开关');

  // 8. 默认关、不跟着搬到别的设备、别的标签页改了要跟上；花费页和提示里的字
  {
    const db = read('db.js'), sync = read('sync.js'), app = read('app.js');
    assert.match(db, /classClaude: false,/); assert.match(db, /'claudeBudgetOff', 'classClaude'\]/); assert.ok(!sync.includes('classClaude'), 'sync.js 的两份名单里都不能有它');
    const piece = (a, b) => { const i = app.indexOf(a), j = app.indexOf(b, i); assert.ok(i >= 0 && j > i, a); return app.slice(i, j); };
    const p = load({ ...ON }, () => haiku(GOOD)); await p.tr();
    const html = vm.runInNewContext(piece('const PURPOSE', '\nfunction renderCosts') + `;claudeCosts(row)`, { Settings: { load: () => p.S }, Claude: p.Claude, AI: p.AI, row: p.costs() }); assert.match(html, /课堂翻译（Haiku）/); assert.match(html, /1 次/);
    const hint = s => { const q = load({ ...ON, ...s }, () => 0); return vm.runInNewContext(piece('function classTranslationHint', '\n// split：') + ';classTranslationHint(S)', { AI: q.AI, S: q.S }); };
    assert.match(hint({}), /已阻止.*Claude Haiku（付费/); assert.match(hint({ blockClassDeepSeek: false }), /Claude Haiku（付费.*DeepSeek.*按用量计费/); assert.match(hint({ claudeKey: '' }), /还没填 Claude key/); assert.ok(!/Haiku/.test(hint({ classClaude: false }))); assert.ok(!/Haiku/.test(hint({ classClaude: false, blockClassDeepSeek: false })));
    assert.ok(!/Haiku/.test(hint({ translateProvider: 'deepseek', blockClassDeepSeek: false })), '只用 DeepSeek 时不提 Haiku');
  }
  console.log('OK 默认关、只在本机；花费页有「课堂翻译」一项；开录页的提示写明会用付费的 Haiku');
})().catch(e => { console.error(e); process.exitCode = 1; });
