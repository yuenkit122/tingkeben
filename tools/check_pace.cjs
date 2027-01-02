/* node tools/check_pace.cjs。只用 Node 自带模块和虚拟时钟，不联网、不用麦克风或 API key。
   验证「出字 / 出中文的节奏」相关的逻辑：停顿后不干等、限流后尽快恢复、积压时多带几句、
   定稿只多了逗号不重翻、两三个词的碎片不单独翻、断线后尽快重连、限流冷却不误判、中途卡住换一家。
   都是模拟数据，不能换算成真实课堂上的延迟。 */
'use strict';
const assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs');
const liveSrc = fs.readFileSync(__dirname + '/../live.js', 'utf8');
const aiSrc = fs.readFileSync(__dirname + '/../ai.js', 'utf8');
const settle = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(r => setImmediate(r)); };

/* 虚拟时钟：setTimeout 只登记，advance 才按时间顺序触发 */
function clockwork(start = 1e9) {
  let clock = start, seq = 0;
  const timers = new Map();
  class FakeDate extends Date {
    constructor(...a) { if (a.length) super(...a); else super(clock); }
    static now() { return clock; }
  }
  return {
    Date: FakeDate, timers,
    now: () => clock,
    setTimeout: (fn, ms = 0) => { const id = ++seq; timers.set(id, { fn, ms, at: clock + ms }); return id; },
    clearTimeout: id => { timers.delete(id); },
    async advance(ms, rounds) {
      const end = clock + ms;
      for (;;) {
        const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]); clock = Math.max(clock, due[1].at); due[1].fn();
        await settle(rounds);
      }
      clock = end; await settle(rounds);
    },
  };
}

/* ---------- live.js：翻译排队和断句 ---------- */
function live(settings, translate) {
  const c = clockwork();
  let uid = 0;
  const calls = [];
  const ctx = vm.createContext({
    Date: c.Date, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, clearInterval: () => {}, setInterval: () => 0, Blob, TextDecoder,
    DB: { uid: p => (p || '') + (++uid), put: async () => {} }, Settings: { load: () => settings },
    window: { addEventListener() {}, removeEventListener() {} },
    AI: { translateBatch: async o => { calls.push(o.items.map(i => i.en)); return translate ? translate(o, calls.length) : { items: o.items.map(i => ({ id: i.id, zh: '译文' })), provider: '模拟' }; } },
  });
  const api = vm.runInContext(liveSrc + '\n;({LiveSession, LiveTranscriber})', ctx);
  const begin = (opts = {}) => {
    const s = new api.LiveSession(opts);
    s.record = { highlights: [], confused: [] }; s.newSamples = 16000 * 75;
    const pump = s.pump.bind(s); s.errors = [];
    s.pump = () => pump().catch(e => { s.errors.push(e); });
    return s;
  };
  return { ...api, ...c, ctx, calls, begin };
}
const BALANCED = { liveEnglishOnly: false, liveMode: 'VERBATIM', draftMode: 'off', translatePace: 'balanced', maxWaitSec: 6 };
const FAST = { ...BALANCED, translatePace: 'fast' };

(async () => {
  // 1. 均衡节奏：老师停下来以后，这一句最多再等 1.5 秒就翻；还在往下说时照旧等第二句或 4.5 秒
  {
    const t = live(BALANCED), s = t.begin();
    s.onFinalText('Assets equal liabilities plus equity.');
    await t.advance(1400); assert.equal(t.calls.length, 0, '停顿后也要先等一小会儿，给下一句凑批的机会');
    await t.advance(200); assert.deepEqual(t.calls.map(b => b.length), [1], '停顿 1.5 秒就发，不等满 4.5 秒');
  }
  {
    const t = live(BALANCED), s = t.begin();
    let said = 'Assets equal liabilities plus equity. And';
    s.onDraft(said);
    for (const w of ['then', 'we', 'will', 'look', 'at', 'the', 'next', 'slide']) {   // 每半秒多说一个词，一直没停
      await t.advance(500); assert.equal(t.calls.length, 0, '老师还在说，没到 4.5 秒不发：' + w);
      s.onDraft(said += ' ' + w);
    }
    await t.advance(600); assert.deepEqual(t.calls.map(b => b.length), [1], '一直在说也最多等 4.5 秒');
  }
  {
    const t = live(BALANCED), s = t.begin();
    s.onDraft('Assets equal liabilities plus equity. And');
    await t.advance(700); s.onDraft('Assets equal liabilities plus equity. And then');
    await t.advance(700); s.onDraft('Assets equal liabilities plus equity. And then we');
    await t.advance(600); assert.equal(t.calls.length, 0);
    s.onFinalText('Assets equal liabilities plus equity.');   // 2 秒时定稿到了、这段说完了：已经等够 1.5 秒，马上发
    await settle(); assert.deepEqual(t.calls.map(b => b.length), [1], '定稿一到就重新算等待，不再干等');
  }
  {
    const t = live(BALANCED), s = t.begin();
    s.onFinalText('Assets equal liabilities plus equity.');
    await t.advance(300);
    s.onFinalText('Revenue increases equity.');
    await settle(); assert.deepEqual(t.calls.map(b => b.length), [2], '第二句一到，两句一起发');
  }
  {
    const t = live({ ...BALANCED, translatePace: 'saver' }), s = t.begin();
    s.onFinalText('Assets equal liabilities plus equity.');
    await t.advance(7900); assert.equal(t.calls.length, 0, '省额度档不提前发');
    await t.advance(200); assert.equal(t.calls.length, 1);
  }
  console.log('OK 均衡节奏：停顿 1.5 秒即翻，连续讲话仍等 4.5 秒或第二句，定稿到达即重算，省额度档不变');

  // 2. 限流过去以后尽快回到正常节奏
  {
    const limited = () => { throw Object.assign(new Error('limited'), { status: 429 }); };
    const t = live(FAST, (o, n) => n === 1 ? limited() : { items: o.items.map(i => ({ id: i.id, zh: '译文' })) });
    const s = t.begin();
    s.onFinalText('First sentence here.');
    await settle(); assert.equal(s.gap, 6000); assert.ok(s.rateLimited);
    await t.advance(6000); assert.equal(t.calls.length, 2); assert.equal(s.gap, 3000, '成功一次就降到 3 秒以内');
    assert.ok(!s.rateLimited);
    const gaps = [];
    for (let i = 0; i < 4; i++) { s.onFinalText(`Sentence number ${i} here.`); await t.advance(3000); gaps.push(s.gap); }
    assert.deepEqual(gaps, [1500, 750, 375, 0]);
    assert.ok(s.segments.every(g => g.status === 'done'));
  }
  console.log('OK 限流后间隔 6 秒 → 3 → 1.5 → 0.75 → 0，不再每次只降一成');

  // 3. 积压时一批多带几句
  {
    let release;
    const t = live(FAST, (o, n) => n === 1 ? new Promise(r => { release = () => r({ items: o.items.map(i => ({ id: i.id, zh: '译文' })) }); }) : { items: o.items.map(i => ({ id: i.id, zh: '译文' })) });
    const s = t.begin();
    s.onFinalText('The first one is slow.');
    await settle();
    for (let i = 0; i < 10; i++) s.onFinalText(`Backlog sentence ${i} here.`);
    release(); await settle(12); await t.advance(10);
    assert.deepEqual(t.calls.map(b => b.length), [1, 6, 4], '积压 10 句：两批发完（平时一批 3 句，要四批）');
  }
  {
    // 句子很长时不多带：一批的英文总词数封顶，免得译文太长被截断
    let release;
    const t = live(FAST, (o, n) => n === 1 ? new Promise(r => { release = () => r({ items: o.items.map(i => ({ id: i.id, zh: '译文' })) }); }) : { items: o.items.map(i => ({ id: i.id, zh: '译文' })) });
    const s = t.begin();
    s.onFinalText('The first one is slow.');
    await settle();
    const long = n => `Long sentence ${n} ` + Array.from({ length: 36 }, (_, k) => 'word' + k).join(' ') + ' end.';
    for (let i = 0; i < 7; i++) s.onFinalText(long(i));
    release(); await settle(12); await t.advance(10); await t.advance(10);
    assert.deepEqual(t.calls.map(b => b.length), [1, 3, 3, 1], '40 个词的长句：一批仍是 3 句');
  }
  {
    // 一次定稿里有三句：同一拍进队列，一次请求发完（以前拆成 1 句 + 2 句两次）
    const t = live(FAST), s = t.begin();
    s.onFinalText('Assets equal liabilities plus equity. Revenue always increases the equity. Expenses always decrease the equity.');
    await settle(); await t.advance(10);
    assert.deepEqual(t.calls.map(b => b.length), [3]);
  }
  console.log('OK 积压时一批最多带平时的两倍（不超过 8 句），不积压时不变');

  // 4. 界面回调抛错不能让翻译从此停摆
  {
    let boom = 0;
    const t = live(BALANCED);
    const s = t.begin({ onUpdate: () => { if (boom && !--boom) throw new Error('界面出错'); } });
    s.onFinalText('Assets equal liabilities plus equity.');
    boom = 1;   // 下一次界面刷新（发请求前标「翻译中」）抛错
    await t.advance(1600);
    assert.equal(s.errors.length, 0); assert.equal(s.translating, false, '出错后「正在翻译」标记必须放下');
    assert.equal(s.segments[0].status, 'failed', '取出来没翻成的那句标成失败，界面上才有重试按钮'); assert.equal(s.inFlight, 0);
    s.onFinalText('Revenue increases equity.'); s.onFinalText('Expenses decrease equity.');
    await settle(); assert.equal(t.calls.length, 1, '后面的句子照常翻译');
  }
  console.log('OK 翻译循环中途出错后还能继续翻后面的句子');

  // 5. 定稿只是补了逗号、句号、大小写：原地更新，不作废重翻；数字变了照样重翻
  {
    const t = live(FAST), s = t.begin();
    s.onDraft('so we debit cash and credit revenue');
    s.cutSentences(true); await settle();
    const id = s.segments[0].id;
    s.onFinalText('So, we debit cash, and credit revenue.');
    await settle();
    assert.equal(t.calls.length, 1); assert.equal(s.segments.length, 1);
    assert.equal(s.segments[0].id, id); assert.equal(s.segments[0].en, 'So, we debit cash, and credit revenue.');
    assert.equal(s.segments[0].zh, '译文');
    s.onDraft('the total is 1,500 dollars');
    s.cutSentences(true); await settle();
    s.onFinalText('The total is 1.500 dollars.');   // 数字里的符号变了 = 内容变了
    await settle();
    assert.equal(t.calls.length, 3); assert.equal(s.segments[1].en, 'The total is 1.500 dollars.');
    // 句子中间多出句号 = 断句变了，照样重翻
    s.onDraft('okay so we move on to the next one');
    s.cutSentences(true); await settle();
    const before = t.calls.length;
    s.onFinalText('Okay. So we move on to the next one.');
    await settle(); await t.advance(10);
    assert.ok(t.calls.length > before, '断句变了要重翻'); assert.equal(s.segments[2].en, 'Okay. So we move on to the next one.');
  }
  console.log('OK 定稿补标点不重翻，数字变化仍重翻');

  // 6. 停顿 0.8 秒时：两三个词的碎片先留在草稿里，再等 1.5 秒；够三个词或已是句尾就照常收
  {
    const t = live(FAST), s = t.begin();
    s.onDraft('So the');
    await t.advance(800); assert.equal(s.segments.length, 0, '「So the」不单独成句'); assert.equal(t.calls.length, 0);
    await t.advance(1400); assert.equal(s.segments.length, 0);
    await t.advance(100); assert.equal(s.segments.length, 1, '一直没有下文才收'); assert.equal(s.segments[0].en, 'So the');
  }
  {
    const t = live(FAST), s = t.begin();
    s.onDraft('So the');
    await t.advance(800);
    s.onFinalText('So the trial balance must agree.');   // 定稿先到：只翻一次完整的
    await settle(); await t.advance(3000);
    assert.deepEqual(t.calls.map(c => [...c]), [['So the trial balance must agree.']]);   // 先复制：vm 里建的数组原型不同，node 的 deepEqual 会判不等
  }
  {
    const t = live(FAST), s = t.begin();
    s.onDraft('So the balance');
    await t.advance(800); assert.equal(s.segments.length, 1, '够三个词照常在 0.8 秒收');
    const u = live(FAST), v = u.begin();
    v.onDraft('Okay.');
    await u.advance(800); assert.equal(v.segments.length, 1, '已经是一句话的结尾照常收');
  }
  console.log('OK 停顿时碎片不单独翻，定稿先到只翻一次，正常半句不受影响');

  // 6b. 几个边角：出错后队列里剩下的自动接着翻、长限流后一次成功回到 3 秒、成句即算停顿、分号冒号不重翻
  // 出错时队列里还有句子 → 取出来的那批标失败，过 1 秒剩下的自动接着翻
  {
    let boom = 0;
    const t = live(BALANCED);
    const s = t.begin({ onUpdate: () => { if (boom && !--boom) throw new Error('界面出错'); } });
    for (let i = 0; i < 12; i++) s.onFinalText(`Sentence number ${i} here.`);
    boom = 1;   // 12 句已同拍入队；下一次界面刷新（组批后标「翻译中」）抛错
    await settle();
    assert.equal(t.calls.length, 0); assert.equal(s.translating, false);
    assert.equal(s.segments.map(g => g.status).join(), [...Array(8).fill('failed'), ...Array(4).fill('pending')].join());
    await t.advance(900); assert.equal(t.calls.length, 0, '不到 1 秒不重启');
    await t.advance(200); assert.deepEqual(t.calls.map(b => b.length), [4], '队列里剩下的 1 秒后自动翻');
    assert.ok(s.segments.slice(8).every(g => g.status === 'done')); assert.equal(s.errors.length, 0);
  }
  // 限流把间隔顶到 48 秒后成功一次，直接回到 3 秒
  {
    let n = 0;
    const t = live(FAST, o => { if (++n <= 4) throw Object.assign(new Error('limited'), { status: 429 }); return { items: o.items.map(i => ({ id: i.id, zh: '译文' })) }; });
    const s = t.begin();
    s.onFinalText('First sentence here.'); await settle();
    const gaps = [s.gap];
    for (let i = 0; i < 3; i++) { await t.advance(s.gap); gaps.push(s.gap); }
    assert.deepEqual(gaps, [6000, 12000, 24000, 48000]);
    await t.advance(48000); assert.equal(s.gap, 3000, '歇过 48 秒，成功一次回到 3 秒'); assert.equal(s.segments[0].status, 'done');
  }
  // 草稿里的词都已成句（turn 还在、没有定稿）也算停顿：1.5 秒就发
  {
    const t = live(BALANCED), s = t.begin();
    s.onDraft('Assets equal liabilities plus equity.');
    await t.advance(800); assert.equal(s.segments.length, 1); assert.ok(s.turn, '没有定稿，turn 还在');
    await t.advance(1400); assert.equal(t.calls.length, 0);
    await t.advance(200); assert.deepEqual(t.calls.map(b => b.length), [1], '成句后 1.5 秒就发');
  }
  // 定稿只多了分号、冒号也不重翻
  {
    const t = live(FAST), s = t.begin();
    s.onDraft('first we debit cash then we credit revenue');
    s.cutSentences(true); await settle();
    const id = s.segments[0].id;
    s.onFinalText('First: we debit cash; then we credit revenue.');
    await settle(); await t.advance(10);
    assert.equal(t.calls.length, 1); assert.equal(s.segments.length, 1); assert.equal(s.segments[0].id, id);
    assert.equal(s.segments[0].en, 'First: we debit cash; then we credit revenue.');
  }
  console.log('OK 出错后剩余句子 1 秒后续翻，48 秒限流后回到 3 秒，成句即算停顿，补分号冒号不重翻');

  // 6c. 停止录音不空等：队列是空的马上收尾；限流等待中、还有半句草稿时也不会干等 20 秒
  {
    const t = live(FAST), s = t.begin();
    let done = false;
    s.finish().then(() => { done = true; }, e => { done = e; });
    await settle(20);
    assert.equal(done, true, '队列是空的：停止不用等');
  }
  {
    const t = live(FAST, () => { throw Object.assign(new Error('limited'), { status: 429 }); }), s = t.begin();
    s.onFinalText('First sentence here.'); await settle();
    assert.ok(s.rateLimited);
    s.onDraft('and then we look');
    let done = false;
    s.finish().then(() => { done = true; }, e => { done = e; });
    await settle(20); await t.advance(700, 20);
    assert.equal(done, true, '限流中停止：最多等一小会儿，不是 20 秒');
    assert.equal(s.tq.length, 0); assert.equal(s.translating, false);
  }
  console.log('OK 停止录音时空队列立即收尾，限流加半句草稿也不空等');

  // 6d. 中文同传时断网：手上的那一批放回队列过几秒再试（同一句最多 3 次），状态写「连不上」而不是「限流」
  {
    let n = 0; const st = [];
    const t = live(FAST, o => { if (++n <= 2) throw new TypeError('Failed to fetch'); return { items: o.items.map(i => ({ id: i.id, zh: '译文' })) }; });
    const s = t.begin({ onStatus: x => st.push(x) });
    s.onFinalText('First sentence here.'); await settle();
    assert.equal(s.segments[0].status, 'pending', '断网那一刻的句子不直接判失败'); assert.equal(st.join(), 'offline');
    assert.equal(s.gap, 3000); assert.ok(!s.rateLimited, '连不上不算限流');
    await t.advance(2900); assert.equal(t.calls.length, 1, '不到 3 秒不重试');
    await t.advance(200); assert.equal(t.calls.length, 2); assert.equal(s.segments[0].status, 'pending');
    s.onFinalText('Second sentence here.');
    await t.advance(3000); assert.equal(t.calls.length, 3);
    assert.deepEqual([...t.calls[2]], ['First sentence here.', 'Second sentence here.'], '网好了，先前那句排在前面一起翻');
    assert.ok(s.segments.every(g => g.status === 'done' && g.zh === '译文')); assert.equal(st.at(-1), 'live', '翻成了就把状态改回来');
    assert.ok(!s.netDown);
  }
  {
    const t = live(FAST, () => { throw new TypeError('Failed to fetch'); }), s = t.begin();
    s.onFinalText('First sentence here.'); await settle();
    await t.advance(3000); assert.equal(s.segments[0].status, 'pending');
    await t.advance(3000); assert.equal(t.calls.length, 3);
    assert.equal(s.segments[0].status, 'failed', '一直连不上：试满 3 次才标失败，界面上有重试按钮'); assert.equal(s.segments[0].error, 'Failed to fetch');
    await t.advance(120000); assert.equal(t.calls.length, 3, '之后不再自己重试'); assert.equal(s.translating, false);
  }
  {
    // 所有翻译服务都超时（没有 HTTP 回应）也算连不上；别的错误照旧直接标失败，不反复重试
    let n = 0;
    // 超时的错误形状照 ai.js 实际抛的写：普通 Error、status 0、带 timeout 记号（不是 AbortError）
    const t = live(FAST, o => { if (++n === 1) throw Object.assign(new Error('翻译超时，请稍后再试'), { status: 0, timeout: true }); return { items: o.items.map(i => ({ id: i.id, zh: '译文' })) }; }), s = t.begin();
    s.onFinalText('First sentence here.'); await settle();
    assert.equal(s.segments[0].status, 'pending', '网卡住（超时）也放回队列');
    await t.advance(3000); assert.equal(s.segments[0].status, 'done');
    // 同样没有状态码、但不是网络的事（数据不完整、没返回内容）：不反复试
    for (const err of [Object.assign(new Error('server'), { status: 500 }), new Error('boom'), Object.assign(new Error('翻译数据不完整，请稍后补翻。'), { status: 0 }), Object.assign(new TypeError('bad output'), { invalidTranslation: true })]) {
      const u = live(FAST, () => { throw err; }), v = u.begin();
      v.onFinalText('First sentence here.'); await settle();
      assert.equal(v.segments[0].status, 'failed'); await u.advance(60000); assert.equal(u.calls.length, 1);
    }
  }
  {
    // ai.js 说「刚才都连不上、现在都在歇」（429 + offline）：照旧放慢重试，但状态写连不上；真限流还是写限流
    const st = [];
    const t = live(FAST, () => { throw Object.assign(new Error('offline'), { status: 429, offline: true }); }), s = t.begin({ onStatus: x => st.push(x) });
    s.onFinalText('First sentence here.'); await settle();
    assert.equal(st.join(), 'offline'); assert.equal(s.gap, 6000); assert.equal(s.segments[0].status, 'pending');
    const st2 = [];
    const u = live(FAST, () => { throw Object.assign(new Error('limited'), { status: 429 }); }), v = u.begin({ onStatus: x => st2.push(x) });
    v.onFinalText('First sentence here.'); await settle();
    assert.equal(st2.join(), 'slow');
  }
  {
    // 连不上的时候点停止：不再等、不再试，剩下的标成没翻成（课后补翻）
    const t = live(FAST, () => { throw new TypeError('Failed to fetch'); }), s = t.begin();
    s.onFinalText('First sentence here.'); await settle();
    assert.ok(s.netDown);
    let done = false;
    s.finish().then(() => { done = true; }, e => { done = e; });
    await settle(20); await t.advance(700, 20);
    assert.equal(done, true, '连不上时停止：不用等'); assert.equal(t.calls.length, 1);
    assert.equal(s.segments[0].status, 'failed'); assert.equal(s.translating, false);
  }
  {
    // 麦克风断开后重新打不开（captureDead）：转写连接之后再报什么状态，界面收到的都是「已停止」
    const st = [];
    const t = live(FAST), s = t.begin({ onStatus: x => st.push(x) });
    s.report('live', true); s.report('slow');
    s.captureDead = true;
    s.report('rotating', true); s.report('live', true); s.report('slow'); s.report('offline');
    assert.equal(st.join(), 'live,slow,error,error,error,error'); assert.equal(s.connectionStatus, 'error', '页面重画时读到的也是已停止');
  }
  console.log('OK 断网时翻译放回队列重试 3 次、状态写连不上、网好后自动补上，其他错误照旧；麦克风失效后状态不会变回绿色');

  // 7. 用了一阵的连接断开后第一次重连只等 0.25 秒；10 秒发不出去算假死
  {
    const t = live(FAST), sockets = [];
    class Socket { constructor() { sockets.push(this); this.readyState = 0; this.sent = []; } send(x) { this.sent.push(x); } close() { this.readyState = 3; } }
    t.ctx.WebSocket = Socket;
    const tr = new t.LiveTranscriber({ vocab: [], mode: 'VERBATIM', onStatus() {}, onError() {} });
    tr.start();
    const ws = sockets[0]; ws.readyState = 1; ws.onopen();
    await ws.onmessage({ data: JSON.stringify({ setupComplete: {} }) }); await settle();
    assert.ok(tr.ready());
    await t.advance(11000);   // 这条线已经好好用了 10 秒以上
    ws.readyState = 3; ws.onclose({ code: 1006, reason: '' }); await settle();
    assert.ok([...t.timers.values()].some(x => x.ms === 250), '第一次重连 0.25 秒');
    await t.advance(250); assert.equal(sockets.length, 2);
    sockets[1].readyState = 3; sockets[1].onclose({ code: 1006, reason: '' }); await settle();
    assert.ok([...t.timers.values()].some(x => x.ms === 2000), '第二次起照旧 2、4、8 秒');
    await t.advance(2000); assert.equal(sockets.length, 3);
    tr.ws = { _ready: true, readyState: 1 }; tr.queue = [new Int16Array(1600)];
    tr.lastSent = t.now() - 9000; assert.equal(tr.stalled(), false);
    tr.lastSent = t.now() - 10001; assert.equal(tr.stalled(), true);
    tr.stopping = true;
  }
  {
    // 刚连上就被断开：不走 0.25 秒的快车道，免得服务器一直拒绝时一秒重连好几次
    const t = live(FAST), sockets = [];
    class Socket { constructor() { sockets.push(this); this.readyState = 0; this.sent = []; } send(x) { this.sent.push(x); } close() { this.readyState = 3; } }
    t.ctx.WebSocket = Socket;
    const tr = new t.LiveTranscriber({ vocab: [], mode: 'VERBATIM', onStatus() {}, onError() {} });
    tr.start();
    const ws = sockets[0]; ws.readyState = 1; ws.onopen();
    await ws.onmessage({ data: JSON.stringify({ setupComplete: {} }) }); await settle();
    await t.advance(2000);
    ws.readyState = 3; ws.onclose({ code: 1006, reason: '' }); await settle();
    assert.ok(![...t.timers.values()].some(x => x.ms === 250)); assert.ok([...t.timers.values()].some(x => x.ms === 1000), '刚连上就断：照旧等 1 秒');
    tr.stopping = true;
  }
  {
    // 连着断 7 次才提醒一句，而且带 'link' 记号：界面据此在连上以后把这条横幅收起来
    const t = live(FAST), sockets = [], told = [];
    class Socket { constructor() { sockets.push(this); this.readyState = 0; } send() {} close() { this.readyState = 3; } }
    t.ctx.WebSocket = Socket;
    const tr = new t.LiveTranscriber({ vocab: [], mode: 'VERBATIM', onStatus() {}, onError(m, kind) { told.push([m, kind]); } });
    tr.start();
    for (let i = 0; i < 7; i++) {
      assert.equal(told.length, 0, '前 6 次不打扰');
      const ws = sockets.at(-1); ws.readyState = 3; ws.onclose({ code: 1006, reason: '' }); await settle();
      await t.advance(10000);
    }
    assert.equal(told.length, 1); assert.match(told[0][0], /正在每 10 秒重连/); assert.equal(told[0][1], 'link');
    tr.stopping = true;
  }
  console.log('OK 用了一阵的连接断开后 0.25 秒重连，刚连上就断的照旧 1 秒起退避；10 秒发不出去判假死');

  /* ---------- ai.js：模型池的冷却和中途卡住 ---------- */
  function pool(handler, extra) {
    const c = clockwork(Date.UTC(2026, 11, 16, 2)), storage = new Map(), calls = [];
    const settings = { translateProvider: 'pool', geminiKey: 'k', poolFallback: 'pause', ...extra };
    const ctx = vm.createContext({
      AbortController, DOMException, TextDecoder, Date: c.Date, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout,
      localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
      Settings: { load: () => settings },
      fetch: async (url, o) => { const model = (/models\/([^:]+):/.exec(url) || [0, 'openai'])[1]; calls.push(model); return handler(model, o, calls.length, c); },
    });
    const AI = vm.runInContext(aiSrc + '\nAI', ctx);
    const cooling = id => AI.poolStatus().find(p => p.id === id).cooling;
    return { ...c, AI, calls, cooling };
  }
  const sse = text => new Response(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })}\n\n`);
  const good = () => sse('<s0> 译文\n###\n{"items":[],"terms":[]}');
  const fail = (status, message) => new Response(JSON.stringify({ error: { message } }), { status });
  const ask = () => ({ items: [{ id: 's0', en: 'First.' }], context: [], glossary: {}, vocab: [] });
  const FIRST = 'gemini-3.1-flash-lite-preview';
  const PER_MINUTE = 'You exceeded your current quota, please check your plan and billing details. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 10, model: gemini-3.1-flash-lite\nPlease retry in 45.2s.';
  const PER_DAY = 'You exceeded your current quota. * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 500, quotaId: GenerateRequestsPerDayPerProjectPerModel-FreeTier';

  // 8. Gemini 的每分钟限流（报错里也带 quota）不能当成「今天用完」停 6 小时
  {
    const p = pool(model => model === FIRST ? fail(429, PER_MINUTE) : good());
    const r = await p.AI.translateBatch(ask());
    assert.equal(r.items[0].zh, '译文'); assert.ok(p.cooling('gemini'));
    await p.advance(40e3); assert.ok(p.cooling('gemini'), '对方说 45 秒后再试，40 秒时还在歇');
    await p.advance(8e3); assert.ok(!p.cooling('gemini'), '48 秒后恢复（以前要 6 小时）');
  }
  {
    const p = pool(model => model === FIRST ? fail(429, PER_DAY) : good());
    await p.AI.translateBatch(ask());
    await p.advance(3600e3); assert.ok(p.cooling('gemini'), '明说是每天的额度用完，今天不再用');
  }
  {
    const p = pool(model => model === FIRST ? fail(429, 'limited') : good());
    await p.AI.translateBatch(ask()); await p.advance(59e3); assert.ok(p.cooling('gemini'));
    await p.advance(2e3); assert.ok(!p.cooling('gemini'), '第一次限流歇 1 分钟');
    await p.AI.translateBatch(ask()); await p.advance(61e3); assert.ok(p.cooling('gemini'), '连着第二次限流歇 5 分钟');
    await p.advance(240e3); assert.ok(!p.cooling('gemini'));
  }
  {
    // 「每天」只写在原始报错的 details 里（Gemini 实际就是这样），提示文字里看不出来：也要认得
    const body = JSON.stringify({ error: { code: 429, message: 'You exceeded your current quota, please check your plan and billing details.', status: 'RESOURCE_EXHAUSTED',
      details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier' }] }] } });
    const p = pool(model => model === FIRST ? new Response(body, { status: 429 }) : good());
    await p.AI.translateBatch(ask());
    await p.advance(3600e3); assert.ok(p.cooling('gemini'), '原始报错里写明是每天的额度');
  }
  {
    // Groq 的写法是 try again in 7.66s
    const p = pool(model => model === FIRST ? fail(429, 'Rate limit reached for model on tokens per minute (TPM): Limit 8000, Used 7900. Please try again in 7.66s.') : good());
    await p.AI.translateBatch(ask());
    await p.advance(8e3); assert.ok(p.cooling('gemini'));
    await p.advance(2e3); assert.ok(!p.cooling('gemini'), '按对方说的 8 秒左右恢复，不用停满 1 分钟');
  }
  {
    // 先慢了两次，再碰上一次普通限流：限流从第一档算（1 分钟），不会直接跳到半小时
    let mode = 'slow';
    const p = pool(model => model !== FIRST ? good() : mode === 'slow' ? fail(503, 'overloaded') : fail(429, 'limited'));
    await p.AI.translateBatch(ask()); await p.advance(21e3);
    await p.AI.translateBatch(ask()); await p.advance(41e3); assert.ok(!p.cooling('gemini'));
    mode = 'limited';
    await p.AI.translateBatch(ask()); await p.advance(61e3); assert.ok(!p.cooling('gemini'), '限流和太慢分开数');
  }
  console.log('OK 每分钟限流按对方给的时间恢复，每日额度仍停到明天，连续限流逐次加长，限流和太慢分开计数');

  // 9. 一直慢或出错的那家：20 秒 → 40 秒 → …，成功一次清零
  {
    let broken = true;
    const p = pool(model => model === FIRST && broken ? fail(503, 'overloaded') : good());
    await p.AI.translateBatch(ask()); await p.advance(21e3); assert.ok(!p.cooling('gemini'), '第一次歇 20 秒');
    await p.AI.translateBatch(ask()); await p.advance(21e3); assert.ok(p.cooling('gemini'), '连着第二次歇 40 秒');
    await p.advance(20e3); assert.ok(!p.cooling('gemini'));
    broken = false;
    const r = await p.AI.translateBatch(ask()); assert.match(r.provider, /Preview/);
    broken = true;
    await p.AI.translateBatch(ask()); await p.advance(21e3); assert.ok(!p.cooling('gemini'), '成功过一次，重新从 20 秒算');
  }
  {
    // 本机断网：每一家都失败。这不是哪一家慢，不能越歇越久，否则网恢复了还要多等近一分钟
    let offline = true;
    const p = pool(() => { if (offline) throw new TypeError('Load failed'); return good(); });
    await p.AI.translateBatch(ask()).catch(e => e); await p.advance(21e3);
    await p.AI.translateBatch(ask()).catch(e => e); await p.advance(21e3);
    assert.ok(!p.cooling('gemini'), '连着两轮全失败，每家仍只歇 20 秒');
    offline = false;
    const r = await p.AI.translateBatch(ask()); assert.equal(r.items[0].zh, '译文');
  }
  {
    // 断网后大家都在歇的那 20 秒：再来一批时没有一家可试。状态码仍是 429（照旧等一会儿再试），但带 offline 记号、话也说成连不上
    let offline = true;
    const p = pool(() => { if (offline) throw new TypeError('Load failed'); return good(); });
    const first = await p.AI.translateBatch(ask()).catch(e => e);
    assert.equal(first.name, 'TypeError'); assert.equal(first.status, undefined);
    await p.advance(3e3);
    const second = await p.AI.translateBatch(ask()).catch(e => e);
    assert.equal(second.status, 429); assert.equal(second.offline, true); assert.match(second.message, /连不上/);
    offline = false; await p.advance(18e3);
    const r = await p.AI.translateBatch(ask()); assert.equal(r.items[0].zh, '译文');
    // 真的被限流（每一家都回 429）不带这个记号
    const q = pool(() => fail(429, 'limited'));
    const limited = await q.AI.translateBatch(ask()).catch(e => e);
    assert.equal(limited.status, 429); assert.ok(!limited.offline); assert.match(limited.message, /暂时受限/);
    const again = await q.AI.translateBatch(ask()).catch(e => e);
    assert.equal(again.status, 429); assert.ok(!again.offline, '都在限流冷却里：还是限流');
    // 有一家是服务器出错（有 HTTP 回应）、其余连不上：不算断网
    const m = pool(model => { if (model === FIRST) return fail(503, 'overloaded'); throw new TypeError('Load failed'); });
    await m.AI.translateBatch(ask()).catch(e => e);
    const mixed = await m.AI.translateBatch(ask()).catch(e => e);
    assert.equal(mixed.status, 429); assert.ok(!mixed.offline);
  }
  console.log('OK 慢或出错的服务冷却逐次加长，成功后清零；整批都失败（断网）时不加长');

  // 10. 出了几个字就卡住：5 秒没有新内容就换下一家，不用等满 20 秒
  {
    const hang = o => new Response(new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: '<s0> 试算' }] } }] })}\n\n`));
        o.signal.addEventListener('abort', () => { try { ctrl.error(new DOMException('aborted', 'AbortError')); } catch (e) {} });
      },
    }));
    const p = pool((model, o) => model === FIRST ? hang(o) : good());
    const partial = [];
    const job = p.AI.translateBatch({ ...ask(), onPartial: zh => partial.push(zh.s0) });
    await settle(20);
    assert.deepEqual(p.calls, [FIRST]); assert.ok(partial.includes('试算'));
    await p.advance(4900, 20); assert.equal(p.calls.length, 1, '不到 5 秒先不换');
    await p.advance(200, 20);
    const r = await job;
    assert.equal(p.calls.length, 2); assert.equal(r.items[0].zh, '译文'); assert.ok(p.cooling('gemini'));
  }
  {
    // 只用 DeepSeek 时没有下一家可换：中途停 6 秒不放弃，流接上以后照常翻完
    const part = text => new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    const p = pool((model, o, n, c) => new Response(new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(part('<s0> 译'));
        c.setTimeout(() => { try { ctrl.enqueue(part('文\n###\n{"items":[],"terms":[]}')); ctrl.close(); } catch (e) {} }, 6000);
        o.signal.addEventListener('abort', () => { try { ctrl.error(new DOMException('aborted', 'AbortError')); } catch (e) {} });
      },
    })), { translateProvider: 'deepseek', deepseekKey: 'k' });
    const job = p.AI.translateBatch(ask());
    await settle(20); await p.advance(6100, 20);
    const r = await job;
    assert.equal(r.items[0].zh, '译文'); assert.equal(p.calls.length, 1);
  }
  console.log('OK 中途卡住 5 秒换下一家并翻完；只用 DeepSeek 时不提前放弃');

  // 10b. 几家都在歇：按最近一家还要歇多久等（waitMs），不翻倍；满一分钟才说一声，之后每分钟一次。转写也断着时不说
  {
    const errs = [], st = []; let busy = true;
    const t = live(FAST, o => { if (busy) throw Object.assign(new Error('都在歇'), { status: 429, waitMs: 2500 }); return { items: o.items.map(i => ({ id: i.id, zh: '译文' })) }; }), s = t.begin({ onError: (m, k) => errs.push(k + m), onStatus: x => st.push(x) });
    s.onFinalText('First sentence here.'); await settle(); assert.equal(s.gap, 2500);
    await t.advance(56e3); assert.equal(s.gap, 2500, '空等不翻倍'); assert.equal(s.segments[0].status, 'pending', '句子一直留在队列里'); assert.equal(errs.length, 0);
    await t.advance(6e3); assert.equal(errs.length, 1); assert.match(errs[0], /^slow翻译服务暂时受限/); await t.advance(60e3); assert.equal(errs.length, 2, '一分钟一次');
    busy = false; await t.advance(2600); assert.equal(s.segments[0].status, 'done', '最近一家一歇完就翻出来'); assert.equal(st.at(-1), 'live'); s.closed = true;
    const off = live(FAST, () => { throw Object.assign(new Error('连不上'), { status: 429, offline: true, waitMs: 5000 }); }), said = [], v = off.begin({ onError: m => said.push(m) }); v.connectionStatus = 'reconnecting';
    v.onFinalText('First sentence here.'); await settle(); await off.advance(130e3); assert.equal(said.length, 0, '转写也断着：那边有自己的提示，不说两遍'); v.connectionStatus = 'live'; await off.advance(6e3); assert.match(said.join(), /翻译服务连不上/); v.closed = true;
  }
  // 10c. 对方太忙（529）：先算没翻成、不挡后面的；又翻得出来了自动补，每句最多补两次；连着两次都忙，状态说「忙」
  {
    const st = [], down = new Set([1, 2]);
    const t = live(FAST, (o, n) => { if (down.has(n)) throw Object.assign(new Error('忙'), { status: 529 }); return { items: o.items.map(i => ({ id: i.id, zh: '译文' })) }; }), s = t.begin({ onStatus: x => st.push(x) });
    s.onFinalText('First sentence here.'); await settle(); await t.advance(500); assert.equal(s.segments[0].status, 'failed'); assert.ok(!st.includes('busy'), '偶尔一次不说');
    s.onFinalText('Second sentence here.'); await settle(); await t.advance(500); assert.equal(st.at(-1), 'busy', '连着两次：说一声对方忙');
    s.onFinalText('Third sentence here.'); await settle(); await t.advance(3000); assert.ok(s.segments.every(g => g.status === 'done'), '又翻得出来了：前面没翻成的自己补上'); assert.equal(st.at(-1), 'live'); s.closed = true;
    const only = o => o.items.some(i => /First/.test(i.en)), u = live(FAST, o => { if (only(o)) throw Object.assign(new Error('忙'), { status: 500 }); return { items: o.items.map(i => ({ id: i.id, zh: '译文' })) }; }), v = u.begin();
    for (const w of ['First', 'Second', 'Third', 'Fourth', 'Fifth']) { v.onFinalText(w + ' sentence here.'); await settle(); await u.advance(4000); }
    assert.equal(v.segments[0].status, 'failed'); assert.equal(u.calls.filter(c => c.some(x => /First/.test(x))).length, 3, '同一句最多自动补两次'); assert.ok(v.segments.slice(1).every(g => g.status === 'done'), '不连累别的句子'); v.closed = true;
  }
  // 10d. key 被拒：提示能自己收（kind 是 tr），状态不再是绿的，翻出一句就报恢复
  {
    const errs = [], st = []; let bad = true;
    const t = live(FAST, o => { if (bad) throw Object.assign(new Error('key 不对'), { status: 401 }); return { items: o.items.map(i => ({ id: i.id, zh: '译文' })) }; }), s = t.begin({ onError: (m, k) => errs.push(k), onStatus: x => st.push(x) });
    s.onFinalText('First sentence here.'); await settle(); assert.deepEqual(errs, ['tr']); assert.equal(s.keyBad, true); bad = false; const n = st.length;
    s.onFinalText('Second sentence here.'); await settle(); await t.advance(500); assert.equal(s.keyBad, false); assert.ok(st.length > n, '报一次状态，界面好把提示收起来'); s.closed = true;
  }
  console.log('OK 几家都在歇时按最近一家等、不翻倍；对方太忙没翻成的自动补翻，最多两次；key 被拒的提示改好就收');

  // 11. 真的 ai.js + 真的 live.js 连在一起：网「卡住」（请求发出去不回，被 4 秒超时掐掉）时句子放回队列，网好了自己翻出来。
  //     以前只用假的 translateBatch 抛 AbortError 测过，而 ai.js 实际抛的是包过的超时错误，那条重试从没生效
  {
    const c = clockwork(Date.UTC(2026, 11, 30, 2)), storage = new Map();
    let uid = 0, stuck = true, sent = 0;
    const settings = { ...FAST, translateProvider: 'pool', geminiKey: 'k', poolFallback: 'pause' };
    const ctx = vm.createContext({
      AbortController, DOMException, TextDecoder, Blob, Response, Date: c.Date, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, setInterval: () => 0, clearInterval: () => {},
      localStorage: { getItem: k => storage.get(k), setItem: (k, v) => storage.set(k, v) },
      Settings: { load: () => settings }, DB: { uid: p => (p || '') + (++uid), put: async () => {} },
      window: { addEventListener() {}, removeEventListener() {} },
      fetch: (url, o) => {
        sent++;
        if (!stuck) return Promise.resolve(good());
        return new Promise((_, reject) => o.signal.addEventListener('abort', () => reject(new DOMException('The operation was aborted.', 'AbortError'))));
      },
    });
    const api = vm.runInContext(aiSrc + '\n' + liveSrc + '\n;({ LiveSession, AI })', ctx);
    const shape = api.AI.translateBatch(ask()).catch(e => e);
    await settle(20); await c.advance(25000, 20);
    const e = await shape;
    assert.equal(e.name, 'Error'); assert.equal(e.status, 0); assert.equal(e.timeout, true, 'ai.js 的超时错误带 timeout 记号'); assert.match(e.message, /翻译超时/);
    await c.advance(120000, 20);   // 让各家的冷却过去
    const st = [];
    const s = new api.LiveSession({ onStatus: x => st.push(x) });
    s.record = { highlights: [], confused: [] }; s.newSamples = 16000 * 75;
    const pump = s.pump.bind(s); s.pump = () => pump().catch(() => {});
    s.onFinalText('First sentence here.'); await settle(20);
    await c.advance(25000, 20);
    assert.notEqual(s.segments[0].status, 'failed', '网卡住时这一句还在排队（或者正在再试），没有被判成翻译失败');
    assert.ok(s.segments[0].netTries >= 1); assert.ok(st.includes('offline'), '状态写的是连不上');
    stuck = false;
    await c.advance(60000, 20);
    assert.equal(s.segments[0].status, 'done', '网好了自己翻出来，不用点重试'); assert.equal(s.segments[0].zh, '译文');
    assert.equal(st.at(-1), 'live'); assert.ok(sent >= 3);
    s.closed = true;
  }
  console.log('OK 真 ai.js + 真 live.js：请求卡住超时后句子放回队列，网恢复后自动翻出');
})().catch(e => { console.error(e); process.exitCode = 1; });
