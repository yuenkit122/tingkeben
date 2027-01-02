/* node tools/check_hedge.cjs。真的 ai.js + 真的 live.js + 假接口 + 虚拟时钟，不联网、不用真 key。
   验证「翻译的快」这一组：抢跑、只剩一家时少歇、网回来马上补翻、额度宽裕时不等第二句、额度表（型号下架、太平洋日期、Cerebras 没填型号）。
   开关用的是 live.js 顶部 LIVE_FLAGS 里的默认值：合并时漏了哪一项，这里会跑不过。都是模拟数据，不能换算成真实课堂上的延迟。 */
'use strict';
const assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs');
const read = f => fs.readFileSync(__dirname + '/../' + f, 'utf8');
const SRC = read('ai.js') + '\n' + read('live.js') + '\n;({ AI, LiveSession, LivePerfLog })';
const settle = async (n = 25) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };
const START = Date.UTC(2026, 11, 16, 2);          // 太平洋时间 12 月 15 日 18 点

function clockwork(start) {
  let clock = start, seq = 0;
  const timers = new Map();
  class FakeDate extends Date { constructor(...a) { if (a.length) super(...a); else super(clock); } static now() { return clock; } }
  return {
    Date: FakeDate, now: () => clock,
    setTimeout: (fn, ms = 0) => { const id = ++seq; timers.set(id, { fn, at: clock + Math.max(0, ms) }); return id; },
    clearTimeout: id => { timers.delete(id); },
    async advance(ms) {
      const end = clock + ms; await settle();
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]); clock = Math.max(clock, due[1].at); due[1].fn(); await settle();
      }
      clock = end; await settle();
    },
  };
}
const IDS = { 'qwen/qwen3.8-27b': 'groq', 'openai/gpt-oss-120b': 'groq2', 'gemini-3.1-flash-lite-preview': 'gemini', 'gemini-3.1-flash-lite': 'gemini2', 'gemini-3.5-flash-lite': 'gemini3', 'gemini-3.6-flash': 'gemini4', 'deepseek-flash': 'deepseek' };
const off = (...keep) => Object.fromEntries(['groq', 'groq2', 'gemini', 'gemini2', 'gemini3', 'gemini4', 'cerebras', 'mistral'].filter(k => !keep.includes(k)).map(k => [k, true]));
const DONE = '\n###\n{"items":[],"terms":[]}';

/* plan(家, 第几次请求) 说明这次请求怎么表现：
   { at: [[毫秒, 文字], …] } 按时间吐字，吐完就结束 | { at, die: 毫秒 } 到点断掉 | { status, msg, raw } 报错（raw：接口回的不是 JSON，比如网页） | { hang: true } 一直不回 | { net: true } 连不上
   deaf：被取消了也照样吐字（模拟取消不及时） */
function world(plan, { settings = {}, flags, live = {}, realPerf } = {}) {
  const c = clockwork(START), store = new Map(), calls = [], notes = [];
  const S = { translateProvider: 'pool', groqKey: 'k', geminiKey: 'k', poolFallback: 'pause', liveEnglishOnly: false, liveMode: 'VERBATIM', draftMode: 'off', translatePace: 'fast', maxWaitSec: 6, ...settings };
  let uid = 0;
  const ctx = vm.createContext({
    AbortController, DOMException, TextDecoder, TextEncoder, Blob, console, Date: c.Date, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, setInterval: () => 0, clearInterval() {},
    localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }, Settings: { load: () => S },
    DB: { uid: p => (p || '') + (++uid), put: async () => {} }, window: { addEventListener() {}, removeEventListener() {} },
    ...(flags ? { LIVE_FLAGS: flags } : {}),
    fetch: (url, o) => {
      const body = JSON.parse(o.body), model = (/models\/([^:]+):/.exec(url) || [0, body.model])[1], id = IDS[model] || model, gem = url.includes('googleapis');
      const call = { id, at: c.now(), signal: o.signal, aborted: false }; calls.push(call);
      const p = plan(id, calls.filter(x => x.id === id).length) || { at: [[300, '<s0> 译文' + DONE]] };
      const abortErr = () => new DOMException('The operation was aborted.', 'AbortError');
      return new Promise((resolve, reject) => {
        let ctrl = null, over = false;
        const fail = e => { if (over) return; over = true; if (ctrl) { try { ctrl.error(e); } catch (x) {} } else reject(e); };
        o.signal.addEventListener('abort', () => { call.aborted = true; if (!p.deaf) fail(abortErr()); });
        if (p.net) return fail(new TypeError('Load failed'));
        if (p.status) return c.setTimeout(() => { if (!over) { over = true; resolve(new Response(p.raw ?? JSON.stringify({ error: { message: p.msg || 'error' } }), { status: p.status })); } }, p.after || 100);
        if (p.hang) return;
        const enc = new TextEncoder(), line = t => enc.encode('data: ' + JSON.stringify(gem ? { candidates: [{ content: { parts: [{ text: t }] } }] } : { choices: [{ delta: { content: t } }] }) + '\n\n');
        const open = () => { if (!ctrl) resolve(new Response(new ReadableStream({ start(x) { ctrl = x; } }))); };
        (p.at || []).forEach(([ms, t], i) => c.setTimeout(() => { if (over) return; open(); try { ctrl.enqueue(line(t)); if (i === p.at.length - 1 && !p.die) { over = true; ctrl.close(); } } catch (e) {} }, ms));
        if (p.die) c.setTimeout(() => { open(); fail(new TypeError('network error')); }, p.die);
        if (p.at && !p.at.length) c.setTimeout(() => { open(); over = true; ctrl.close(); }, 200);
      });
    },
  });
  const api = vm.runInContext(SRC, ctx), AI = api.AI;
  if (!realPerf) ctx.LivePerf = { note: (n, v) => notes.push([n, v]) };   // live.js 自己会放一个真的，所以要等它加载完再换成假的
  const pt = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(c.now());
  const w = { ...c, api, AI, S, calls, notes, store, ctx, ids: () => calls.map(x => x.id).join(' '), cooling: id => AI.poolStatus().find(p => p.id === id).cooling, row: id => AI.poolStatus().find(p => p.id === id),
    used: n => store.set('tingkeben.usage', JSON.stringify({ date: new c.Date().toDateString(), n, g: { date: pt(), n } })),
    ask: (o = {}) => { const seen = []; const job = { seen, n: 0 }; job.p = AI.translateBatch({ classroom: true, hedge: true, items: [{ id: 's0', en: 'First.' }], context: [], glossary: {}, vocab: [], onPartial: z => seen.push(z.s0), ...o }).then(r => { job.n++; job.r = r; }, e => { job.n++; job.e = e; }); return job; },
    begin: () => {
      const s = new api.LiveSession({ onStatus: x => (s.st = s.st || []).push(x), ...live }); s.record = { highlights: [], confused: [] }; s.newSamples = 16000 * 75; return s;
    } };
  return w;
}
const say = (ms, zh) => ({ at: [[ms, `<s0> ${zh}${DONE}`]] });
const slowGroq = (rest = {}) => id => (id === 'groq' ? { hang: true } : rest[id] || say(300, id));

(async () => {
  // 1. 什么时候起跑、找谁
  {
    const w = world(id => say(900, id)), j = w.ask(); await w.advance(3000);
    assert.equal(w.ids(), 'groq', '0.9 秒就出字：不叫第二家'); assert.equal(j.r.items[0].zh, 'groq');
    const v = world(slowGroq()), k = v.ask(); await v.advance(1199); assert.equal(v.ids(), 'groq', '不到 1.2 秒不抢');
    await v.advance(1); assert.equal(v.ids(), 'groq gemini', '1.2 秒整叫第二家，而且是另一家公司（不是 groq2）');
    await v.advance(1000); assert.match(k.r.provider, /Gemini/);
    const u = world(id => (/^gemini/.test(id) ? { hang: true } : say(300, id)), { settings: { poolOff: off('gemini', 'gemini2', 'gemini3') } });
    u.ask(); await u.advance(1300); assert.equal(u.ids(), 'gemini', '只剩同一家公司的：不抢');
  }
  // 2. 谁先出字用谁：领跑的写完、核对过，另一家才停；它吐的字不上屏、只交一次、两家各记一次
  {
    const w = world(id => (id === 'groq' ? { deaf: true, at: [[2000, '<s0> 迟到的字'], [2500, '还在写' + DONE]] } : { at: [[300, '<s0> 先'], [600, '到的' + DONE]] }));
    const j = w.ask(); await w.advance(1700); assert.ok(!w.calls[0].aborted, '领跑的还没写完：慢的那家先留着'); await w.advance(200); assert.ok(w.calls[0].aborted, '领跑的写完、没问题，另一家就停掉'); assert.ok(!w.calls[1].aborted);
    await w.advance(5000); assert.equal(j.n, 1); assert.equal(j.r.items[0].zh, '先到的'); assert.deepEqual([...new Set(j.seen)], ['先', '先到的'], '慢的那家吐的字一个都不上屏');
    const u = JSON.parse(w.store.get('tingkeben.usage')); assert.equal(u.n.groq, 1); assert.equal(u.g.n.gemini, 1, '两家各记一次');
    assert.ok(!w.cooling('groq'), '输一次不罚');
    // 领跑的半路断了，慢的那家还在写：直接接着用它的，不用重新叫
    const z = world((id, n) => (id === 'groq' ? (n === 1 ? { deaf: true, at: [[2000, '<s0> 迟到的字' + DONE]] } : say(1000, '重新找它')) : { at: [[300, '<s0> 先']], die: 500 }), { settings: { poolOff: off('groq', 'gemini') } });
    const y = z.ask(); await z.advance(6000); assert.equal(z.ids(), 'groq gemini'); assert.equal(y.r.items[0].zh, '迟到的字');
    // 那家也还没出字：不干等，马上再叫第三家
    const x = world(id => (id === 'groq' ? { hang: true } : id === 'gemini' ? { at: [[300, '<s0> 先']], die: 500 } : say(300, id)), { settings: { poolOff: off('groq', 'gemini', 'gemini2') } }), q = x.ask(); await x.advance(1750); assert.equal(x.ids(), 'groq gemini gemini2', '领跑的一断就叫'); await x.advance(1000); assert.equal(q.r.items[0].zh, 'gemini2');
    assert.deepEqual(w.notes.map(x => x[0]), ['hedge', 'first:gemini', 'hedgeWin']); assert.equal(w.notes[1][1], 300);
  }
  console.log('OK 抢跑：1.2 秒没出字才叫另一家公司，先出字的用，写完核对过才停另一家，它的字不上屏，各记一次');
  {
    // 先翻好的那家数字翻错了：慢的那家翻对了就用它的，不把整批作废
    const items = [{ id: 's0', en: 'Worth 30 marks.' }], bad = say(300, '值 50 分'), w = world(id => (id === 'groq' ? say(2500, '值 30 分') : bad)), j = w.ask({ items }); await w.advance(4000);
    assert.equal(w.ids(), 'groq gemini'); assert.equal(j.r?.items[0].zh, '值 30 分'); assert.match(j.r.provider, /Groq/);
    const v = world(id => (id === 'groq' ? say(2500, '值 20 分') : bad)), k = v.ask({ items }); await v.advance(4000); assert.ok(k.e.invalidTranslation, '两家都翻错：照旧报出去'); assert.equal(v.ids(), 'groq gemini');
    // 先翻好的漏了一句：只拿慢的那家来补漏的那句，已经上屏的不换、不消失；每句记着是谁翻的
    const two = [{ id: 's0', en: 'First.' }, { id: 's1', en: 'Second.' }], seen = [], a = world(id => (id === 'groq' ? { at: [[2000, '<s0> 慢一'], [2500, '\n<s1> 慢二' + DONE]] } : say(300, '快一'))), b = a.ask({ items: two, onPartial: z => seen.push({ ...z }) }); await a.advance(4000);
    assert.equal(a.ids(), 'groq gemini'); assert.equal(b.r.items.map(x => x.id + x.zh).join(), 's0快一,s1慢二'); assert.match(b.r.items[1].by, /Groq/); assert.ok(seen.every(z => z.s0 === '快一'), JSON.stringify(seen)); assert.ok(seen.some(z => z.s1 === '慢二'));
    // 慢的那家不成了（断掉、翻错、一直不回），或者本来就没有另一家在翻：交出已经翻好的，不多等、不作废
    for (const slow of [{ at: [[2000, '<s0> 慢']], die: 2500 }, { at: [[2500, '###']] }, { hang: true }]) { const c = world(id => (id === 'groq' ? slow : say(300, '快一')), { settings: { poolOff: off('groq', 'gemini') } }), d = c.ask({ items: two }); await c.advance(4200); assert.equal(d.r?.items.map(x => x.zh).join(), '快一'); assert.equal(d.n, 1); }
    const e = world(() => say(300, '快一')), f = e.ask({ items: two }); await e.advance(400); assert.equal(f.r.items.length, 1); assert.equal(e.ids(), 'groq', '漏句不另外多花一次');
  }
  console.log('OK 先翻好的那家数字翻错、漏了句子：用慢的那家补上，已经上屏的不变；慢的也不成就交出翻好的');

  // 3. 领跑的半路断了：换一家接上，屏上的字不变短、不变空（真的 live.js）
  for (const flags of [undefined, { hedge: 0 }]) {
    const w = world((id, n) => (id === 'groq' && n === 1 ? { at: [[300, '<s0> 资产等于负债加上']], die: 700 } : { at: [[300, '<s0> 资'], [600, '产等于'], [900, '负债加上所有者权益。' + DONE]] }), { flags, settings: { poolOff: off('groq', 'gemini') } });
    const shown = [], s = w.begin(); s.onUpdate = g => { if (g[0].status !== 'pending' && g[0].status !== 'translating') shown.push(g[0].zh); };
    s.onFinalText('Assets equal liabilities plus equity.'); await w.advance(6000);
    assert.equal(s.segments[0].zh, '资产等于负债加上所有者权益。'); assert.equal(w.ids(), 'groq gemini');
    const shrank = shown.some((z, i) => i && z.length < shown[i - 1].length);
    if (!flags) assert.ok(!shrank && shown.every(Boolean), '屏上的字不能变短：' + shown.join(' | ')); else assert.ok(shrank, '关掉开关就是老行为（会缩回去）：说明上面那条确实在测这件事');
    s.closed = true;
  }
  {
    // 两句一批：新的那家第一句写完了（第二句开始了），哪怕比旧字短也换上；整批都没成，半截要清掉
    const w = world((id, n) => (id === 'groq' ? { at: [[300, '<s0> 这是一句写得很长的旧译文']], die: 700 } : { at: [[300, '<s0> 短句。\n<s1> 第'], [5000, '二句' + DONE]] }), { settings: { poolOff: off('groq', 'gemini') } });
    const s = w.begin(); s.onFinalText('Assets equal liabilities plus equity. Revenue increases the equity of owners.'); await w.advance(1200);
    assert.equal(s.segments.length, 2); assert.equal(s.segments[0].zh, '短句。'); assert.equal(s.segments[1].zh, '第'); s.closed = true;
    const v = world(() => ({ at: [[300, '<s0> 半截']], die: 700 }), { settings: { poolOff: off('groq') } }), t = v.begin();
    t.onFinalText('First sentence here.'); await v.advance(500); assert.equal(t.segments[0].zh, '半截'); await v.advance(300); assert.equal(t.segments[0].zh, '', '整批都没成：半截清掉'); t.closed = true;
  }
  console.log('OK 领跑的半路断了换一家接上：屏上的字不变短、不变空；这一句写完就换；整批失败时清掉半截');

  // 4. 罚不罚
  {
    const w = world(slowGroq()); await (async () => { const a = w.ask(); await w.advance(2000); assert.ok(a.r); })();
    assert.ok(!w.cooling('groq')); const b = w.ask(); await w.advance(2000); assert.ok(b.r); assert.ok(w.cooling('groq'), '连输两次才歇');
    await w.advance(21e3); assert.ok(!w.cooling('groq'), '第一次歇 20 秒');
    const v = world(slowGroq(), { settings: { poolOff: off('groq', 'gemini') } }); for (let i = 0; i < 3; i++) { v.ask(); await v.advance(2000); } assert.ok(!v.cooling('groq'), '另外没有两家免费的能用：不歇');
    let bad = true; const u = world(id => (id === 'groq' && bad ? { hang: true } : say(300, id))); u.ask(); await u.advance(2000); bad = false; u.ask(); await u.advance(2000); bad = true; u.ask(); await u.advance(2000); assert.ok(!u.cooling('groq'), '中间赢过一次：重新数');
  }
  {
    // 数字和原文对不上：只有它一架在飞，直接报出去，不换家
    const w = world(() => say(300, '三月 9 日')), j = w.ask({ items: [{ id: 's0', en: 'Due on 12 March.' }] }); await w.advance(3000);
    assert.equal(w.ids(), 'groq'); assert.ok(j.e.invalidTranslation); assert.ok(!w.cooling('groq'));
    // 陪跑那家回空（200 但没有字）：等第一家，不把整批作废
    const v = world(id => (id === 'groq' ? say(2500, '第一家翻的') : { at: [] })), k = v.ask(); await v.advance(4000);
    assert.equal(v.ids(), 'groq gemini'); assert.equal(k.r.items[0].zh, '第一家翻的'); assert.match(k.r.provider, /Groq/);
    // 两架都没成才往下换
    const u = world(id => (id === 'groq' ? { hang: true } : id === 'gemini' ? { at: [] } : say(300, id)), { settings: { poolOff: off('groq', 'gemini', 'gemini2') } }), m = u.ask(); await u.advance(6000);
    assert.equal(u.ids(), 'groq gemini gemini2'); assert.equal(m.r.items[0].zh, 'gemini2');
  }
  console.log('OK 连输两次、而且另外还有两家能用才歇；数字对不上时照旧直接报；陪跑的回空就等第一家');

  // 5. 花费闸：这些时候都不抢
  {
    const two = { poolOff: off('groq', 'gemini') }, hedged = async (w, o) => { const n = w.calls.length; w.ask(o); await w.advance(1300); const got = w.calls.length - n; await w.advance(8000); return got === 2; };
    for (const [n, want] of [[6, true], [7, false]]) {   // 每分钟最多用 9 次：用了 6 次还剩 3 次
      const w = world(slowGroq(), { settings: { poolOff: off('gemini') } }); for (let i = 0; i < n; i++) { w.ask(); await w.advance(400); }
      w.S.poolOff = two.poolOff; assert.equal(await hedged(w), want, `这一分钟还剩 ${9 - n} 次`);
    }
    for (const [n, want] of [[334, true], [335, false]])   // 第一家这次发出去的也算用掉了
      { const w = world(slowGroq(), { settings: two }); w.used({ groq: 820, gemini: n }); assert.equal(await hedged(w), want, `今天免费的还剩 ${634 - n} 次`); }
    const w = world((id, n) => (id === 'groq' ? { hang: true } : say(50, id)), { settings: two });
    for (let i = 0; i < 5; i++) { const n = w.calls.length; w.ask(); await w.advance(1300); assert.equal(w.calls.length - n, 2, '攒着的第 ' + (i + 1) + ' 次'); }
    const n = w.calls.length; w.ask(); await w.advance(1300); assert.equal(w.calls.length - n, 1, '桶空了不抢'); await w.advance(45e3); assert.ok(await hedged(w), '过一阵补上了又能抢');
    assert.ok(!(await hedged(world(slowGroq()), { hedge: undefined })), '没传 hedge（课后补翻、划词翻译）不抢');
    assert.ok(!(await hedged(world(slowGroq(), { flags: { hedge: 0 } }))), '开关关掉不抢');
    const d = world(() => ({ at: [[2000, '<s0> 译文' + DONE]] }), { settings: { translateProvider: 'deepseek', deepseekKey: 'k' } }), j = d.ask(); await d.advance(3000); assert.equal(d.ids(), 'deepseek', '只用 DeepSeek 不抢'); assert.ok(j.r);
  }
  console.log('OK 每分钟只剩 2 次、今天只剩 299 次、桶空了、没传 hedge、只用 DeepSeek、开关关掉：都不抢');

  // 6. 只剩一家：头一次超时只歇 3 秒，第二次起照旧；条件一个都不能少
  {
    const one = { settings: { poolOff: off('gemini2') } };
    const w = world(() => ({ hang: true }), one), j = w.ask(); await w.advance(4100); assert.ok(j.e.timeout); assert.ok(w.cooling('gemini2')); await w.advance(3000); assert.ok(!w.cooling('gemini2'), '第一次歇 3 秒');
    w.ask(); await w.advance(4100); await w.advance(3000); assert.ok(w.cooling('gemini2'), '第二次就不止 3 秒了'); await w.advance(17e3); assert.ok(!w.cooling('gemini2'), '最多 20 秒');
    for (const [why, plan, opt] of [['还有别家能用', id => (id === 'gemini2' ? { hang: true } : say(300, id)), { settings: { poolOff: off('gemini2', 'gemini3') } }], ['限流', () => ({ status: 429, msg: 'limited' }), one], ['400', () => ({ status: 400, msg: 'bad request' }), one], ['开关关掉', () => ({ hang: true }), { ...one, flags: { lastOne: 0 } }]]) {
      const v = world(plan, opt); v.ask(); await v.advance(4500); await v.advance(3100); assert.ok(v.cooling('gemini2'), why + '：照旧歇'); }
    // 只剩付费的 DeepSeek（默认设置、免费用完）也一样；挡住它的时候不能算「还有别家」
    const d = world(id => (id === 'deepseek' ? { status: 503, msg: 'busy' } : null), { settings: { groqKey: '', geminiKey: '', deepseekKey: 'k', poolFallback: 'deepseek' } }); d.ask(); await d.advance(3200); assert.ok(!d.cooling('deepseek'), '只剩 DeepSeek 时 5xx 也只歇 3 秒');
    const g = world(() => ({ hang: true }), { settings: { poolOff: off('gemini2'), deepseekKey: 'k', poolFallback: 'deepseek', blockClassDeepSeek: true } }); g.ask(); await g.advance(7200); assert.equal(g.ids(), 'gemini2'); assert.ok(!g.cooling('gemini2'), '被挡住的 DeepSeek 不算还有别家');
  }
  {
    // 网卡住 25 秒：只剩一家时也不能很快把三次机会用完，句子还在排队；网好了自己翻出来
    let stuck = true; const w = world(() => (stuck ? { hang: true } : null), { settings: { poolOff: off('gemini2') } }), s = w.begin();
    s.onFinalText('First sentence here.'); await w.advance(25e3); assert.equal(s.segments[0].status, 'pending', '网卡住 25 秒，句子仍在排队'); stuck = false; await w.advance(60e3); assert.equal(s.segments[0].status, 'done'); s.closed = true;
  }
  console.log('OK 只剩一家能用时头一次只歇 3 秒、第二次照旧；限流、400、还有别家时不放宽；网卡住 25 秒句子仍在排队');

  // 7. 额度表
  {
    const w = world(id => (id === 'gemini' ? { status: 404, msg: 'models/gemini-3.1-flash-lite-preview is not found for API version v1beta' } : say(300, id)), { settings: { poolOff: off('gemini', 'gemini2') } });
    w.ask(); await w.advance(1000); assert.ok(w.cooling('gemini')); assert.ok(w.row('gemini').gone); await w.advance(5 * 3600e3); w.ask(); await w.advance(1000); assert.equal(w.ids(), 'gemini gemini2 gemini2', '型号下架：6 小时里只白撞一次');
    w.S.gmPool1 = 'my-model'; assert.ok(!w.cooling('gemini') && !w.row('gemini').gone); w.ask(); await w.advance(1000); assert.match(w.ids(), /gemini2 my-model/, '改了型号马上能用');
    const k = world(() => ({ status: 404, msg: 'model not found' }), { settings: { poolOff: off('gemini', 'gemini2') } }); k.ask(); await k.advance(1000); await k.advance(30e3); assert.ok(k.cooling('gemini') && k.cooling('gemini2'), '整批都是下架：也不缩回 20 秒'); k.S.geminiKey = 'new'; assert.ok(!k.cooling('gemini') && !k.cooling('gemini2'), '换了 key 马上能用');
    const d = world(() => ({ status: 429, msg: 'Limit per day' }), { settings: { poolOff: off('gemini2') } }); d.ask(); await d.advance(3600e3); assert.ok(d.cooling('gemini2')); d.S.geminiKey = 'another'; assert.ok(!d.cooling('gemini2'), '今天的额度用完，换一个账号的 key 马上能用');
    // 校园网登录页、网关吐的 404 网页：不是型号没了，照别的出错歇 20 秒就再试。接口没提型号的 404 也一样
    for (const p of [{ raw: '<html><head><title>404 Not Found</title></head><body>no such model page</body></html>' }, { raw: '404 page not found' }, { msg: 'Requested entity was not found.' }]) { let n = 0; const h = world(id => (id === 'gemini' && !n++ ? { status: 404, ...p } : say(300, id)), { settings: { poolOff: off('gemini', 'gemini2') } }); h.ask(); await h.advance(1000); assert.ok(h.cooling('gemini') && !h.row('gemini').gone); await h.advance(21e3); assert.ok(!h.cooling('gemini')); h.ask(); await h.advance(1000); assert.equal(h.ids(), 'gemini gemini2 gemini'); }
    // 设置里点「测试」翻通了：马上放出来
    w.S.gmPool1 = ''; const t = world((id, n) => (n === 1 ? { status: 404, msg: 'model not found' } : say(300, id)), { settings: { poolOff: off('gemini2') } }); t.ask(); await t.advance(1000); assert.ok(t.row('gemini2').gone); t.AI.revive('gemini2'); assert.ok(!t.cooling('gemini2') && !t.row('gemini2').gone); const tt = t.ask(); await t.advance(1000); assert.ok(tt.r);
    // 开着的几家型号全没了：说清楚要换型号，不说成「暂时受限」；换好以后自己接着翻
    const errs = [], g = world(id => (/^mine/.test(id) ? say(300, 'mine\n<s1> mine') : { status: 404, msg: 'model not found' }), { settings: { poolOff: off('gemini', 'gemini2') }, live: { onError: m => errs.push(m) } }), s = g.begin(); s.onFinalText('First sentence here.'); await g.advance(3000);
    assert.ok(errs.length && errs.every(m => /型号/.test(m) && /换一个/.test(m)), errs.join()); assert.equal(g.ids(), 'gemini gemini2', '不反复白撞'); g.S.gmPool1 = 'mine'; s.onFinalText('Second sentence here.'); await g.advance(8000); assert.equal(s.segments.map(x => x.zh).join(), 'mine,mine', '换好型号，前面没翻的也自己补上'); assert.equal(errs.length, 1, '提醒只弹一次');
    g.S.gmPool1 = ''; s.onFinalText('Third sentence here.'); await g.advance(3000); s.stopped = true; await g.advance(6000); assert.equal(s.segments[2].status, 'failed', '停止录音：不干等，标成没翻成，课后能补翻'); s.closed = true;
    const o = world(id => (id === 'gemini' ? { status: 404, msg: 'model not found' } : say(300, id)), { flags: { quota: 0 }, settings: { poolOff: off('gemini', 'gemini2') } }); o.ask(); await o.advance(21e3); assert.ok(!o.cooling('gemini'), '开关关掉：照旧 20 秒');
  }
  {
    const w = world(id => say(100, id), { settings: { poolOff: off('gemini2') } }); w.used({ gemini2: 485 }); const a = w.ask(); await w.advance(1000); assert.equal(a.e.status, 429, '今天的用完了');
    await w.advance(6 * 3600e3 - 3000); const b = w.ask(); await w.advance(500); assert.ok(b.e, '太平洋时间还没到零点'); await w.advance(3000); const c = w.ask(); await w.advance(1000); assert.ok(c.r, '太平洋时间过了零点就清零'); assert.equal(w.row('gemini2').today, 1);
    const old = world(id => say(100, id), { settings: { poolOff: off('groq', 'gemini2') } }); old.store.set('tingkeben.usage', JSON.stringify({ date: new old.Date().toDateString(), n: { groq: 970, gemini2: 485 } })); const e = old.ask(); await old.advance(1000); assert.equal(old.ids(), 'gemini2', '旧格式：Gemini 当成新的一天，Groq 照旧'); assert.ok(e.r);
    const z = world(id => say(100, id), { settings: { groqKey: '', geminiKey: '', cerebrasKey: 'k' } }), f = z.ask(); await z.advance(500); assert.equal(f.e.status, 401); assert.equal(z.calls.length, 0, 'Cerebras 没填型号：当没启用'); z.S.cerebrasModel = 'mine'; z.ask(); await z.advance(500); assert.equal(z.ids(), 'mine');
  }
  console.log('OK 型号下架歇 6 小时、换型号或 key 马上能用、测试翻通就放出来、全没了会说清楚；网页式的 404 不算下架；Gemini 按太平洋日期清零；Cerebras 没填型号就跳过');

  // 8. 中途打开「课堂翻译不用 DeepSeek」；外面取消
  {
    const w = world(() => { w.S.blockClassDeepSeek = true; return { status: 503, msg: 'busy' }; }, { settings: { groqKey: '', poolOff: off('gemini2'), deepseekKey: 'k', poolFallback: 'deepseek' } }), j = w.ask(); await w.advance(3000); assert.equal(w.ids(), 'gemini2', '中途打开限制：不再发 DeepSeek'); assert.ok(j.e);
    // 等第一家的时候改成「只用 DeepSeek」：不再叫别家陪跑、不再往下换别家，这一批转给 DeepSeek
    for (const first of [{ hang: true }, { status: 503, msg: 'busy', after: 900 }]) { const x = world((id, n) => (id === 'groq' ? first : say(300, id)), { settings: { deepseekKey: 'k' } }), y = x.ask(); await x.advance(500); x.S.translateProvider = 'deepseek'; await x.advance(8000); assert.equal(x.ids(), 'groq deepseek'); assert.equal(y.r?.items[0].zh, 'deepseek'); }
    const v = world(() => ({ hang: true })), ctl = new AbortController(), k = v.ask({ signal: ctl.signal }); await v.advance(1500); assert.equal(v.calls.length, 2); ctl.abort(); await v.advance(10); assert.equal(k.e.name, 'AbortError'); assert.ok(v.calls.every(x => x.aborted), '两架都停'); await v.advance(20e3); assert.equal(v.calls.length, 2); assert.ok(!v.cooling('groq') && !v.cooling('gemini'), '取消不算出错');
  }
  console.log('OK 中途打开「课堂翻译不用 DeepSeek」不再发 DeepSeek；中途改成只用 DeepSeek 不再发给别家；外面取消时两架都停');

  // 9. 网回来马上补翻
  {
    let up = false, groq = 'net'; const w = world(() => (up ? null : { net: true }), { settings: { poolOff: off('groq', 'gemini2') } }), s = w.begin();
    s.onFinalText('First sentence here.'); await w.advance(3000); assert.ok(s.netDown); assert.ok(w.cooling('groq') && w.cooling('gemini2'));
    up = true; s.netBack(); await w.advance(500); assert.equal(s.segments[0].status, 'done', '网一回来就翻出来，不等 20 秒');
    // 15 秒最多一次
    up = false; s.onFinalText('Second sentence here.'); await w.advance(3000); const n = w.calls.length; s.netBack(); await w.advance(100); assert.equal(w.calls.length, n, '15 秒内不重复触发'); await w.advance(12e3); up = true; s.netBack(); await w.advance(500); assert.equal(s.segments[1].status, 'done');
    await w.advance(20e3); const before = w.calls.length; s.netBack(); await w.advance(500); assert.equal(w.calls.length, before, '没断过网：什么都不做');
    s.closed = true;
    // 早先连不上、后来是真限流：网回来时不放出来（只放因为连不上才歇的）
    const v = world(id => (id === 'groq' && groq === 429 ? { status: 429, msg: 'limited' } : { net: true }), { settings: { poolOff: off('groq', 'gemini2') } });
    v.ask(); await v.advance(21e3); assert.ok(!v.cooling('groq')); groq = 429; v.ask(); await v.advance(1000); assert.ok(v.cooling('groq') && v.cooling('gemini2'));
    v.AI.netBack(); assert.ok(v.cooling('groq'), '真限流的不放出来'); assert.ok(!v.cooling('gemini2'), '连不上的放出来');
  }
  {
    // 试满三次判成没翻成的：自动放回队首，最多两次；停止录音后不做；3 分钟以前的不管
    const w = world(() => ({ net: true }), { settings: { poolOff: off('gemini2') } }), s = w.begin(), sent = []; s.onFinalText('First sentence here.'); await w.advance(1000);
    const fail = () => { for (const g of s.segments) { g.status = 'failed'; g.netFailed = w.now(); } s.tq.length = 0; };
    s.pump = () => { sent.push([...s.tq.map(g => g.en)]); };
    s.netBackAt = 0; s.segments.push({ ...s.segments[0], id: 'x', en: 'Second one.' }); fail(); s.tq.push({ en: 'Third, still waiting.', status: 'pending' }); s.netBack(); assert.deepEqual(sent[0], ['First sentence here.', 'Second one.', 'Third, still waiting.'], '放回队首、按原来的先后');
    await w.advance(16e3); fail(); s.netBack(); assert.equal(sent[1].length, 2); await w.advance(16e3); fail(); s.netBack(); assert.equal(sent[2].length, 0, '自动放回两次以后不再排');
    for (const g of s.segments) { g.netBacks = 0; } await w.advance(16e3); fail(); await w.advance(181e3); s.netBack(); assert.equal(sent[3].length, 0, '3 分钟以前的不管'); await w.advance(16e3); fail(); s.stopped = true; s.netBack(); assert.equal(sent.length, 4, '停止以后不触发'); s.stopped = false; s.closed = true; s.netBack(); assert.equal(sent.length, 4);
    await s.save().catch(() => {}); assert.ok(!('netBacks' in s.record.segments[0]) && !('netFailed' in s.record.segments[0]), '这些记号不存盘');
    const v = world(() => ({ net: true }), { flags: { netBack: 0 } }), t = v.begin(); t.onFinalText('First sentence here.'); await v.advance(3000); const n = v.calls.length; t.netBack(); await v.advance(100); assert.equal(v.calls.length, n, '开关关掉：什么都不做'); t.closed = true;
  }
  console.log('OK 网回来马上补翻：15 秒最多一次、真限流的不放出来、每句最多放回两次、停止后不做');

  // 10. 均衡节奏：额度宽裕时不等第二句
  {
    const go = async (used, opt) => { const w = world(id => say(200, id), { ...opt, settings: { translatePace: 'balanced', poolOff: off('groq', 'gemini2'), ...opt?.settings } }); if (used) w.used(used); const s = w.begin(); s.onFinalText('Assets equal liabilities plus equity.'); await w.advance(100); const n = w.calls.length; await w.advance(1600); s.closed = true; return [n, w.calls.length]; };
    assert.deepEqual(await go(), [1, 1], '宽裕：一句马上翻'); assert.deepEqual(await go({ groq: 455 }), [1, 1], '还剩 1000 次');
    assert.deepEqual(await go({ groq: 456 }), [0, 1], '只剩 999 次：照旧等第二句，停顿 1.5 秒才发'); assert.deepEqual(await go(null, { settings: { poolOff: off('groq') } }), [0, 1], '只有一家免费的能用');
    assert.deepEqual(await go(null, { settings: { translateProvider: 'deepseek', deepseekKey: 'k' } }), [0, 1], '只用 DeepSeek 不算宽裕'); assert.deepEqual(await go(null, { settings: { translatePace: 'saver' } }), [0, 0], '省额度档不变'); assert.deepEqual(await go(null, { flags: { easyPace: 0 } }), [0, 1], '开关关掉就是老节奏');
  }
  console.log('OK 均衡节奏：免费额度还剩 1000 次以上、有两家能用时一句一翻，否则照旧两句一起翻');

  // 11. 和录音、听写那一组对得上：开关在同一张表里；翻译记的数进得了「这节课的速度」，名字、单位都对
  {
    const w = world(slowGroq(), { realPerf: true }), P = w.ctx.LivePerf, log = P.log = new w.api.LivePerfLog();
    w.ask(); await w.advance(3000); assert.equal(w.ids(), 'groq gemini');
    const perf = JSON.parse(JSON.stringify(log.result(1))); assert.deepEqual(perf.notes, { hedge: 1, hedgeWin: 1, 'first:gemini': [1, 300, 300, 300] }, '首字记的是毫秒');
    const rows = Object.fromEntries(JSON.parse(JSON.stringify(P.rows(perf)))); assert.equal(rows['抢跑'], '1 次'); assert.equal(rows['抢跑赢了'], '1 次'); assert.equal(rows['首字 · Gemini 3.1 Flash-Lite Preview'], '0.3 / 0.3 / 0.3 秒（1 次）', '显示时换成秒，写服务的名字');
    P.log = null; const n = w.calls.length; w.ask(); await w.advance(3000); assert.ok(w.calls.length > n, '没在录音：不记，翻译照常');
    assert.deepEqual(Object.keys(w.ctx.LIVE_FLAGS).sort(), ['audioSafe', 'chaseClock', 'classClaude', 'cumulGuard', 'cutMark', 'easyPace', 'hedge', 'lastOne', 'micWatch', 'netBack', 'perf', 'quickStall', 'quota']); assert.ok(Object.values(w.ctx.LIVE_FLAGS).every(x => x === 1));
  }
  console.log('OK 两组的开关在同一张表里；翻译记的抢跑次数、各家首字能在「这节课的速度」里看到');
})().catch(e => { console.error(e); process.exitCode = 1; });
