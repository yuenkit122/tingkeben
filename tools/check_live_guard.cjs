/* node tools/check_live_guard.cjs。只用 Node 自带模块和虚拟时钟，不联网、不用麦克风或 API key。
   验证录音和听写「出事时稳不稳」：
     1. 全文保险：听写服务改成每次回全文时，不丢词、不重复；换连接从头认
     2. 存录音：存失败的块 5 秒后补存、拼起来和原声逐采样一致；真丢了的补静音，拼接 / 补转 / 接着录的时间都对得上
     3. 收音看门狗：只发现、唤醒、提示，不重开麦克风；有声音时不误报
     4. 追赶时钟：断网 30 秒补听出来的句子，时间偏差九成不超过 3 秒
     5. 有人声却不出字：15 秒换线，放音乐时越换越稀，安静教室和长停顿不误换；服务器只是卡了一阵，晚到的字放回原处
     6. 「连接断开」记号、这节课的速度
     7. 开关表关掉以后是 2.10.0 的老样子；新加的记录出错不影响录音
   都是模拟数据（假麦克风、假听写服务），不能换算成真实课堂。 */
'use strict';
const assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs'), path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const script = new vm.Script(read('live.js') + '\n;globalThis.T = { LiveSession, LiveTranscriber, sessionWav, sessionAudio, fillHoles, cumulCut, LivePerfLog };', { filename: 'live.js' });
const refill = new vm.Script(read('retranscribe.js') + '\n;globalThis.Retranscribe = Retranscribe;', { filename: 'retranscribe.js' });
const plain = x => JSON.parse(JSON.stringify(x));
const rng = seed => () => { seed |= 0; seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
const pick = (list, p) => { const a = list.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(a.length * p))]; };

/* ---------- 虚拟时钟 ---------- */
function clockwork(start) {
  let now = start, seq = 0; const q = [], live = new Set();
  const less = (a, b) => a.at < b.at || (a.at === b.at && a.id < b.id);
  const put = t => { let i = q.push(t) - 1; while (i) { const p = (i - 1) >> 1; if (!less(q[i], q[p])) break; [q[i], q[p]] = [q[p], q[i]]; i = p; } };
  const take = () => { const top = q[0], last = q.pop(); if (q.length) { q[0] = last; for (let i = 0; ;) { let m = i; for (const c of [2 * i + 1, 2 * i + 2]) if (c < q.length && less(q[c], q[m])) m = c; if (m === i) break; [q[i], q[m]] = [q[m], q[i]]; i = m; } } return top; };
  class FakeDate extends Date { constructor(...a) { if (a.length) super(...a); else super(now); } static now() { return now; } }
  const setTimeout = (fn, ms = 0) => { const id = ++seq; live.add(id); put({ id, at: now + Math.max(0, Number(ms) || 0), fn }); return id; };
  const setInterval = (fn, ms) => { const id = ++seq; live.add(id); const arm = () => put({ id, at: now + ms, fn: () => { live.add(id); arm(); fn(); } }); arm(); return id; };
  return { Date: FakeDate, now: () => now, setTimeout, setInterval, clearTimeout: id => live.delete(id), clearInterval: id => live.delete(id),
    async until(end) {
      while (q.length && q[0].at <= end) { const t = take(); if (!live.delete(t.id)) continue; now = Math.max(now, t.at); t.fn(); await new Promise(r => setImmediate(r)); }
      now = end; await new Promise(r => setImmediate(r));
    },
    /* 页面卡住 ms 毫秒：时间过去了，定时器一个都没响 */
    freeze(ms) { now += ms; } };
}

/* ---------- 一节课：每个词都不一样，方便数丢了哪个、重复了哪个。quiet = [[第几秒, 多少秒, 响的比例]] 没人讲课的时段 ---------- */
function lecture(seed, minutes, quiet = []) {
  const r = rng(seed * 7919), words = [], loud = new Uint8Array(minutes * 600 + 1200), rest = quiet.slice();
  let t = 3000, s = 0;
  while (t < minutes * 60000) {
    if (rest.length && t / 1000 >= rest[0][0]) { const [, len, rate] = rest.shift(); for (let i = Math.ceil(t / 100) + 2; i < (t / 100 | 0) + len * 10 - 2; i++) if (r() < rate) loud[i] = 1; t += len * 1000; }
    const n = 4 + (r() * 16 | 0);
    for (let w = 0; w < n; w++) { const d = 340 * (.7 + r() * .6); words.push({ id: 'w' + s + 'x' + w, txt: 'w' + s + 'x' + w + (w === n - 1 ? '.' : ''), from: t, to: t + d }); t += d; }
    const g = r(); t += g < .6 ? 120 + r() * 300 : g < .9 ? 800 + r() * 1200 : 3000 + r() * 3000; s++;
  }
  const ends = new Map();
  for (const w of words) { for (let c = w.from / 100 | 0; c <= (w.to - 1) / 100 | 0; c++) loud[c] = 1; const e = (w.to - 1) / 100 | 0; if (!ends.has(e)) ends.set(e, []); ends.get(e).push(w); }
  return { words, loud, ends, end: t };
}

/* ---------- 一次录音：真的 live.js + 假的麦克风、听写服务、数据库 ---------- */
async function world({ seed = 1, minutes = 5, quiet, flags, settings, failPut, resume, store, ctxState, lag = 450, retranscribe } = {}) {
  const T0 = 1.7e12, c = clockwork(T0), r = rng(seed * 104729), L = lecture(seed, minutes, quiet);
  const W = { c, L, T0, net: 'up', conns: [], errors: [], status: [], gum: 0, mics: [], resumes: 0, store: store || { sessions: new Map(), audio: new Map() }, puts: [], win: {} };
  W.sec = () => (c.now() - T0) / 1000;
  W.at = (sec, fn) => c.setTimeout(fn, T0 + sec * 1000 - c.now());
  W.to = sec => c.until(T0 + sec * 1000);
  W.cut = down => { W.net = down ? 'down' : 'up'; if (down) W.conns.forEach(x => x.die(1006)); else (W.win.online || []).forEach(f => f()); };
  class Socket {
    constructor() {
      Object.assign(this, { readyState: 0, bufferedAmount: 0, at: W.sec(), heard: new Set(), turn: [], quiet: 0, proc: 0, out: 0 }); W.conns.push(this);
      c.setTimeout(() => { if (this.readyState) return; if (W.net === 'down') return this.die(1006); this.readyState = 1; this.onopen?.(); }, W.net === 'down' ? 50 : 300);
    }
    die(code) { if (this.readyState === 3) return; this.readyState = 3; c.setTimeout(() => this.onclose?.({ code, reason: '' }), 1); }
    close() { this.die(1000); }
    say(at, obj) { this.out = Math.max(this.out + 1, at); c.setTimeout(() => { if (this.readyState !== 1 || this.mute) return; const go = () => this.onmessage?.({ data: JSON.stringify(obj) }); if (this.late) this.late.push(go); else go(); }, this.out - c.now()); }
    send(text) {
      if (this.readyState !== 1) throw new Error('not open');
      if (text.startsWith('{"setup"')) return this.say(c.now() + 250, { setupComplete: {} });
      if (text.includes('audioStreamEnd')) { this.ended = true; const last = Math.max(0, ...this.heard), w = L.words.find(w => (w.from / 100 | 0) <= last && ((w.to - 1) / 100 | 0) > last); if (w && this.cover(w)) this.turn.push(w); return this.final(400); }
      const i = Buffer.from(text.slice(text.indexOf('"data":"') + 8, text.indexOf('"data":"') + 12), 'base64').readInt16LE(0);
      this.heard.add(i); this.proc = Math.max(c.now(), this.proc + 10);   // 积压的声音按 10 倍速听
      let fresh = false;
      for (const w of L.ends.get(i) || []) if (this.cover(w)) { this.turn.push(w); fresh = true; }
      if (fresh) this.say(this.proc + lag, { serverContent: { interimInputTranscription: { text: this.turn.map(w => w.txt).join(' ') } } });
      this.quiet = L.loud[i] ? 0 : this.quiet + 1;
      if (this.turn.length && this.quiet === 7) this.final(400);
    }
    cover(w) { const a = w.from / 100 | 0, b = (w.to - 1) / 100 | 0; let n = 0; for (let k = a; k <= b; k++) if (this.heard.has(k)) n++; return n / (b - a + 1) >= .6; }
    final(ms) { const text = this.turn.map(w => w.txt).join(' '); this.turn = []; if (text) this.say(this.proc + ms, { serverContent: { inputTranscription: { text } } }); }
  }
  class Ctx {
    constructor() { this.state = ctxState || 'running'; this.sampleRate = 48000; this.audioWorklet = { addModule: async () => {} }; this.destination = {}; }
    createMediaStreamSource() { return { connect: x => x, disconnect() {} }; } createGain() { return { gain: {}, connect: x => x }; }
    async resume() { W.resumes++; if (W.resumeWorks) this.state = 'running'; } async close() { this.state = 'closed'; }
  }
  class Node { constructor(ctx) { this.port = {}; W.mics.push({ ctx, node: this }); } connect(x) { return x; } disconnect() {} }
  const track = () => { const h = {}; return { muted: false, readyState: 'live', stop() { this.readyState = 'ended'; }, addEventListener: (k, f) => (h[k] = h[k] || []).push(f), fire(k) { (h[k] || []).forEach(f => f()); } }; };
  let uid = 0;
  const DB = {
    uid: p => (p || '') + (++uid),
    async put(table, obj) { W.puts.push({ table, idx: obj.idx, at: W.sec() }); if (failPut?.(table, obj, W)) throw new Error('QuotaExceeded'); W.store[table].set(obj.id, obj); },
    async get(table, id) { return W.store[table].get(id); },
    async patch(table, id, fn) { const cur = W.store[table].get(id); if (!cur) return null; const copy = structuredClone(cur); if (fn(copy) === false) return cur; W.puts.push({ table, at: W.sec() }); W.store[table].set(id, structuredClone(copy)); return copy; },
    async byIndex(table, key, id) { return [...W.store[table].values()].filter(x => x[key] === id); },
  };
  const cfg = { geminiKey: '假的', liveEnglishOnly: true, liveMode: 'VERBATIM', liveModel: 'x', liveLanguage: 'en-GB', draftMode: 'off', translatePace: 'fast', maxWaitSec: 6, saveAudio: false, ...settings };
  const box = W.box = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, Date: c.Date, setTimeout: c.setTimeout, clearTimeout: c.clearTimeout, setInterval: c.setInterval, clearInterval: c.clearInterval,
    Blob, TextDecoder, btoa, WebSocket: Socket, AudioWorkletNode: Node, URL: { createObjectURL: () => '', revokeObjectURL() {} }, DB, Settings: { load: () => cfg, save() {} },
    AI: { Costs: { add() {} }, translateBatch: async o => { await new Promise(res => c.setTimeout(res, 300)); o.onPartial?.(Object.fromEntries(o.items.map(i => [i.id, '译']))); await new Promise(res => c.setTimeout(res, 300)); return { items: o.items.map(i => ({ id: i.id, zh: '译文' })), provider: '模拟' }; } },
    navigator: { get onLine() { return W.net === 'up'; }, mediaDevices: { getUserMedia: async () => { W.gum++; const t = W.track = track(); return { getAudioTracks: () => [t], getTracks: () => [t] }; } } },
    document: W.doc = { hidden: false, visibilityState: 'visible', addEventListener() {}, removeEventListener() {} },
    window: { AudioContext: Ctx, addEventListener: (k, f) => (W.win[k] = W.win[k] || []).push(f), removeEventListener: (k, f) => { W.win[k] = (W.win[k] || []).filter(x => x !== f); } },
  });
  if (flags) box.LIVE_FLAGS = flags;
  script.runInContext(box); if (retranscribe) refill.runInContext(box);
  const s = W.s = new box.T.LiveSession({ course: null, resume, onUpdate() {}, onInterim() {}, onLevel() {}, onQuiet() {}, onStatus: st => W.status.push([W.sec(), st]), onError: (m, kind) => W.errors.push([W.sec(), m, kind]) });
  await s.start();
  W.fed = [];
  const feed = () => {
    const i = Math.round((c.now() - T0) / 100), m = W.mics[W.mics.length - 1];
    if (!W.noMic && m.ctx.state === 'running' && m.node.port.onmessage && !s.stopped) {
      const pcm = new Int16Array(1600), mute = W.track.muted;
      if (!mute) { pcm[0] = i; if (cfg.saveAudio) for (let k = 1; k < 1600; k++) pcm[k] = (i * 31 + k) % 30000 + 1; }
      W.fed.push(pcm);
      m.node.port.onmessage({ data: { pcm, rms: mute ? 0 : L.loud[i] ? .05 : .002 } });
    }
    c.setTimeout(feed, 100);
  };
  c.setTimeout(feed, 100);
  W.score = () => {
    const have = new Map(), miss = [];
    for (const g of s.segments) if (!g.gap) for (const x of g.en.replace(/\./g, '').split(' ')) have.set(x, (have.get(x) || 0) + 1);
    for (const w of L.words) if (w.to < c.now() - T0 - 5000 && !have.has(w.id)) miss.push(w);
    return { miss, secs: miss.reduce((n, w) => n + (w.to - w.from) / 1000, 0), dup: [...have.values()].filter(n => n > 1).length, gaps: s.segments.filter(g => g.gap) };
  };
  return W;
}
const bytesOf = async blobs => Buffer.concat(await Promise.all(blobs.map(async b => Buffer.from(await b.arrayBuffer()))));
const pcmOf = list => Buffer.concat(list.map(p => Buffer.from(p.buffer)));

const checks = {
  async 全文保险() {
    const W = await world({ minutes: 1 }), { cumulCut, LiveTranscriber } = W.box.T, r = rng(7);
    // 一段有重复词的英文，切成长短不一的句子
    const base = 'the cost of goods sold is the cost of the inventory that we sold and the closing inventory is what we have left at the end of the year so if the closing inventory is too high then the cost of goods sold is too low and the profit is too high which is the same as saying that the error moves the profit from next year into this year and that is why we count the inventory and test the cost at the end of every year before we close the books'.split(' ');
    for (const mode of ['一句归一句', '每次都是全文', '全文，还会回头改前面']) {
      let n = 0, lost = 0, more = 0;
      for (let k = 0; k < 60; k++) {
        const st = { last: [], on: false }; let all = [], from = -1;
        for (let i = 0; i < 12; i++) {
          let at = r() * (base.length - 30) | 0; if (at === from) at++; from = at;   // 已知的代价：同一句 12 个词以上原样重讲、又接着往下说，重复的那句只显示一遍
          const piece = base.slice(at, at + 4 + (r() * 22 | 0)); all = all.concat(piece);
          let send = mode === '一句归一句' ? piece : all;
          if (mode.startsWith('全文，') && r() < .3 && send.length > 60) { send = send.slice(); const k = 14 + (r() * (send.length - piece.length - 24) | 0); if (r() < .5) send[k] = 'fixed'; else send.splice(k, 1); all = send; }
          const got = cumulCut(st, send.join(' ')).split(' ').filter(Boolean); n++;
          if (got.length < piece.length) lost += piece.length - got.length; else if (got.length > piece.length) { more += got.length - piece.length; assert.ok(all.length - piece.length < 12, '多出几个词只可能在开头不足 12 个词的时候：第 ' + i + ' 句'); }
          assert.equal(got.slice(-piece.length).join(' '), piece.join(' '));
        }
      }
      assert.ok(n >= 700); assert.equal(lost, 0, mode + '：丢词必须是 0'); if (mode === '一句归一句') assert.equal(more, 0);
    }
    // 接在真的连接上：换连接从头认；切完是空的撤回草稿，不当一句话，也不走「分段」
    const said = [], t = new LiveTranscriber({ vocab: [], onInterim: x => said.push('草稿 ' + x), onFinal: x => said.push('定稿 ' + x), onBoundary: () => said.push('分段'), onRetract: () => said.push('撤回') });
    const a = {}, b = {}, one = base.slice(0, 14).join(' '), two = base.slice(0, 22).join(' ');
    const fin = (text, ws) => t.deliver({ inputTranscription: { text } }, ws), dra = text => t.deliver({ interimInputTranscription: { text } }, a);
    fin(one, a); fin(two, a); dra(two); fin(two, a);
    assert.deepEqual(said, ['定稿 ' + one, '定稿 ' + base.slice(14, 22).join(' '), '草稿 ' + two, '撤回']);
    said.length = 0; fin(two, b); assert.deepEqual(said, ['定稿 ' + two], '新连接不拿旧连接的全文来比');
    said.length = 0; W.box.LIVE_FLAGS.cumulGuard = 0; fin(two, a); assert.deepEqual(said, ['定稿 ' + two], '关掉就照原样');
    console.log('OK 全文保险：三种回法各 720 句丢 0 词，换连接从头认，没有新内容时撤回草稿');
  },

  async 存录音() {
    // 第 2、3 块第一次写都失败 → 5 秒后同一个号补存；拼起来和原声逐采样一致
    const failed = new Set();
    let W = await world({ minutes: 2, settings: { saveAudio: true }, failPut: (t, o) => t === 'audio' && (o.idx === 1 || o.idx === 2) && !failed.has(o.idx) && failed.add(o.idx) });
    await W.to(41); assert.deepEqual(W.puts.filter(p => p.table === 'audio').map(p => p.idx), [0, 1], '20 秒存一次');
    assert.deepEqual(plain(W.s.record.audioHoles), [{ idx: 1, secs: 20, t: 20 }], '一失败就先记下缺口');
    assert.equal(W.errors.length, 1); assert.match(W.errors[0][1], /存不进本机/);
    await W.to(44.9); assert.equal(W.puts.filter(p => p.idx === 1).length, 1);
    await W.to(46); assert.equal(W.puts.filter(p => p.idx === 1).length, 2); assert.equal(W.s.record.audioHoles, undefined, '补上了就划掉'); assert.equal(W.s.audioWarned, false);
    await W.to(75); const stop = W.s.stop(); await W.to(85); await stop;
    let wav = await W.box.T.sessionWav(W.s.record.id), raw = Buffer.from(await wav.arrayBuffer());
    assert.ok(raw.subarray(44).equals(pcmOf(W.fed)), '补存以后逐采样一致'); assert.equal(raw.readUInt32LE(40), W.fed.length * 3200);
    assert.ok(!('audioHoles' in W.store.sessions.get(W.s.record.id)));

    // 停止时还有没补上的：先补存，再写记录
    let broken = true; W = await world({ minutes: 2, settings: { saveAudio: true }, failPut: t => t === 'audio' && broken });
    await W.to(30); assert.equal(W.store.audio.size, 0); broken = false; W.s.audioRetry.length === 1 || assert.fail('要留着没存进去的那块');
    W.s.retryLater = () => {}; W.c.clearTimeout(W.s.retryAudioTimer); W.s.retryAudioTimer = null;   // 不等 5 秒，直接停
    const end = W.s.stop(); await W.to(40); await end;
    assert.ok(Buffer.from(await (await W.box.T.sessionWav(W.s.record.id)).arrayBuffer()).subarray(44).equals(pcmOf(W.fed)));
    assert.ok(W.puts.map(p => p.table).lastIndexOf('sessions') > W.puts.map(p => p.table).lastIndexOf('audio'), '最后写的是记录');

    // 一直存不进去：最多留 10 分钟，最早的放弃，缺口如实记着，提示不刷屏；恢复后继续
    broken = false; W = await world({ minutes: 15, settings: { saveAudio: true }, failPut: t => t === 'audio' && broken, retranscribe: true });
    await W.to(61); broken = true; await W.to(60 + 700); assert.ok(W.s.audioRetry.reduce((n, p) => n + p.secs, 0) <= 600);
    assert.equal(W.errors.length, 2, '提示只有「存不进」和「开始丢了」两条：' + W.errors.map(e => e[1])); broken = false;
    await W.to(60 + 730); assert.equal(W.s.audioRetry.length, 0); assert.match(W.errors[2][1], /100 秒没存下来/);
    const done = W.s.stop(); await W.to(60 + 740); await done;
    const id = W.s.record.id, rec = W.store.sessions.get(id), holes = plain(rec.audioHoles);
    assert.deepEqual(holes.map(h => h.idx), [3, 4, 5, 6, 7]); assert.ok(holes.every((h, i) => h.secs === 20 && h.t === 60 + i * 20));
    const all = pcmOf(W.fed), want = Buffer.from(all); want.fill(0, 60 * 32000, 160 * 32000);
    assert.ok(Buffer.from(await (await W.box.T.sessionWav(id)).arrayBuffer()).subarray(44).equals(want), '缺的那段是静音，后面的声音一个采样都不挪');
    // 补转切音频：缺口后面的时间照样准；整段都在缺口里的当作没有录音
    const slice = async (a, b) => { const x = await W.box.Retranscribe.slice(id, a, b); return x && bytesOf([x]); };
    assert.ok((await slice(300, 310)).equals(all.subarray(300 * 32000, 310 * 32000)));
    assert.ok((await slice(150, 170)).equals(want.subarray(150 * 32000, 170 * 32000))); assert.equal(await slice(70, 90), null);
    // 接着录：时间轴和块号都从缺口算完以后接着走（最后一块没存进去的也占着号）
    const store = W.store, before = W.fed.length; rec.audioHoles.push({ idx: W.s.audioIdx, secs: 20, t: 0 });
    const next = await world({ seed: 2, minutes: 1, settings: { saveAudio: true }, store, resume: structuredClone(rec) });
    assert.equal(next.s.previousSamples, before * 1600 + 20 * 16000); assert.equal(next.s.audioIdx, W.s.audioIdx + 1);
    await next.to(25); const off = next.s.stop(); await next.to(32); await off;
    const joined = Buffer.from(await (await next.box.T.sessionWav(id)).arrayBuffer()).subarray(44);
    assert.ok(joined.subarray(all.length + 20 * 32000).equals(pcmOf(next.fed)), '接着录的声音落在正确的时间上');
    // 记录里有缺口、但那一块其实存上了：以声音为准；老记录没有这个字段照常
    const { fillHoles } = W.box.T, b0 = { idx: 0, blob: new Blob(['ab']) };
    assert.equal(fillHoles([b0], [{ idx: 0, secs: 20 }]).length, 1); assert.equal(fillHoles([b0], undefined).length, 1); assert.equal(fillHoles([b0], [null, { idx: 1 }, { idx: 'x', secs: 3 }]).length, 1);
    console.log('OK 存录音：失败的块 5 秒后补存、逐采样一致；停止先补；超过 10 分钟才丢，缺口补静音，回放 / 补转 / 接着录的时间都不偏');
  },

  async 收音看门狗() {
    // 一直有声音（哪怕很轻）：10 分钟不重开、不唤醒、不提示
    let W = await world({ minutes: 10, quiet: [[60, 300, 0]] }); await W.to(600);
    assert.equal(W.gum, 1); assert.equal(W.resumes, 0); assert.deepEqual(W.errors, []); assert.equal(W.s.record.micLost, undefined);
    // 一块都不来，唤醒有用：3 秒唤醒，接着录，不提示
    W = await world({ minutes: 4 }); W.resumeWorks = true; W.at(60, () => { W.mics[0].ctx.state = 'interrupted'; }); await W.to(62.5); assert.equal(W.resumes, 0); await W.to(64.5); assert.equal(W.resumes, 1);
    await W.to(90); assert.equal(W.gum, 1); assert.deepEqual(W.errors, []); assert.ok(W.s.elapsed() >= 84);
    // 一块都不来，唤醒没用：8 秒提示一条、状态不是绿的、不重开；声音回来后自动收起，记下这一段，但不标成空档
    W = await world({ minutes: 6 }); W.at(60, () => { W.noMic = true; }); W.at(200, () => { W.noMic = false; }); await W.to(67); assert.equal(W.errors.length, 0); await W.to(69.5);
    assert.equal(W.errors.length, 1); assert.match(W.errors[0][1], /收不到声音/); assert.equal(W.errors[0][2], 'mic'); assert.equal(W.s.connectionStatus, 'nosound');
    await W.to(199); assert.equal(W.errors.length, 1, '一次事故只提示一条'); assert.ok(!W.status.some(([t, st]) => t > 70 && st !== 'nosound')); assert.equal(W.gum, 1);
    await W.to(260); assert.equal(W.status.at(-1)[1], 'live'); assert.equal(W.errors.length, 1);
    const lost = plain(W.s.record.micLost); assert.equal(lost.length, 1); assert.ok(Math.abs(lost[0].t - 60) <= 1 && Math.abs(lost[0].secs - 140) <= 1, JSON.stringify(lost)); assert.ok(!W.s.segments.some(g => g.gap), '没录到的那段不标空档');
    // 轨道被系统静音：来的全是 0。3 秒多就提示；2 秒自己好的不算
    W = await world({ minutes: 6 }); W.at(60, () => { W.track.muted = true; }); W.at(62, () => { W.track.muted = false; }); W.at(100, () => { W.track.muted = true; }); W.at(160, () => { W.track.muted = false; });
    await W.to(99); assert.deepEqual(W.errors, []); await W.to(104.5); assert.equal(W.errors.length, 1); await W.to(170); assert.equal(W.status.at(-1)[1], 'live'); assert.equal(W.gum, 1);
    assert.ok(Math.abs(W.s.record.micLost[0].t - 100) <= 1 && Math.abs(W.s.record.micLost[0].secs - 60) <= 1);
    // 页面卡了 5 秒（定时器自己迟到）、页面在后台：不是麦克风的事
    W = await world({ minutes: 3 }); await W.to(60); W.noMic = true; await W.to(62); W.c.freeze(9000); await W.to(71.9); W.noMic = false; await W.to(75); assert.equal(W.resumes, 0); assert.deepEqual(W.errors, []);
    W.doc.hidden = true; W.noMic = true; await W.to(130); assert.equal(W.resumes, 0); assert.deepEqual(W.errors, []);
    // 从一开始就没有声音块：8 秒内发现
    W = await world({ minutes: 1 }); W.noMic = true; await W.to(9); assert.equal(W.errors.length, 1); assert.ok(W.errors[0][0] <= 8.4, '第 ' + W.errors[0][0] + ' 秒');
    console.log('OK 收音看门狗：有声音时 10 分钟不误报，3 秒唤醒、8 秒提示一条、不重开；页面卡住 / 在后台不算；一开始就没声音 8 秒内发现');
  },

  async 追赶时钟() {
    const errs = async flags => {
      const out = [];
      for (const seed of [1, 2, 3]) {
        const W = await world({ seed, minutes: 8, flags }); for (const t of [120, 300]) { W.at(t, () => W.cut(true)); W.at(t + 30, () => W.cut(false)); } await W.to(470);
        const when = new Map(W.L.words.map(w => [w.id, w.from / 1000]));
        for (const g of W.s.segments) { const t = when.get(g.en.split(' ')[0].replace('.', '')); if ([120, 300].some(x => t >= x - 2 && t < x + 45)) out.push(g.t - t); }
        assert.ok(W.s.segments.every((g, i, a) => !i || g.t >= a[i - 1].t), '时间只往后走');
      }
      return out;
    };
    const on = await errs(), off = await errs({ chaseClock: 0 }), abs = a => a.map(Math.abs);
    assert.ok(on.length > 50); assert.ok(pick(abs(on), .9) <= 3, '九成偏差 ' + pick(abs(on), .9).toFixed(1)); assert.ok(pick(abs(off), .9) > 15, '关掉就是老样子，偏晚十几秒以上');
    console.log(`OK 追赶时钟：断网 30 秒补出来的句子，时间偏差 中位 ${pick(abs(on), .5).toFixed(1)} / 九成 ${pick(abs(on), .9).toFixed(1)} 秒（关掉时 ${pick(abs(off), .5).toFixed(1)} / ${pick(abs(off), .9).toFixed(1)}）`);
  },

  async 不出字就换线() {
    const mute = W => { W.conns[W.conns.length - 1].mute = true; };
    // 真假死
    let W = await world({ minutes: 4 }); W.at(100, () => mute(W)); await W.to(200);
    let when = W.conns[1].at - 100, got = W.score(); assert.ok(when > 14 && when < 19, '换线用了 ' + when); assert.equal(W.conns.length, 2);
    assert.ok(got.secs < 16, '丢了 ' + got.secs); assert.equal(got.gaps.length, 1); assert.match(got.gaps[0].zh, /连接断开/); assert.ok(!/断网/.test(got.gaps[0].zh)); assert.ok(Math.abs(got.gaps[0].t - 100) <= 2 && Math.abs(got.gaps[0].gapSecs - when) <= 3, JSON.stringify(got.gaps)); assert.equal(got.dup, 0);
    const quickLost = got.secs;
    W = await world({ minutes: 4, flags: { quickStall: 0, cutMark: 0 } }); W.at(100, () => mute(W)); await W.to(200); got = W.score();
    assert.ok(W.conns[1].at - 100 > 59, '关掉就是老样子：1 分钟'); assert.equal(got.gaps.length, 0); const slowLost = got.secs; assert.ok(slowLost > quickLost * 2);
    // 放 5 分钟音乐：15 → 15 → 60 → 180 秒，记号并成一条；放完照常，一个词不丢
    W = await world({ minutes: 9, quiet: [[100, 300, 1]] }); await W.to(520); got = W.score();
    const kicks = W.conns.slice(1).map(x => x.at); assert.equal(kicks.length, 4, '换了 ' + kicks); const gapsBetween = kicks.slice(1).map((x, i) => Math.round(x - kicks[i])); assert.deepEqual(gapsBetween.map(x => Math.round(x / 15) * 15), [15, 60, 180]);
    assert.equal(got.miss.length, 0); assert.equal(got.dup, 0); assert.equal(got.gaps.length, 1); assert.match(got.gaps[0].zh, /音乐、视频/); assert.equal(W.s.stallKicks, 0, '稳定出字 30 秒后清零');
    // 老师长停顿、安静教室（一成时间有响动）：不换线，不留记号
    W = await world({ minutes: 12, quiet: [[60, 25, .05], [150, 90, .05], [300, 300, .1]] }); await W.to(520); got = W.score();
    assert.equal(W.conns.length, 1, '不该换线'); assert.equal(got.gaps.length, 0); assert.equal(got.miss.length, 0);
    // 断网 30 秒刚连上：不能拿断网那段时间算「没出字」又换一次
    W = await world({ minutes: 4 }); W.at(100, () => W.cut(true)); W.at(130, () => W.cut(false)); await W.to(132); const n = W.conns.length; await W.to(220); assert.equal(W.conns.length, n); assert.ok(W.score().secs < 2);
    // 服务器只是卡了 20 / 40 秒：字晚到，照样放回原处，记号撤掉，不丢不重
    for (const mode of [{ liveEnglishOnly: true }, { liveEnglishOnly: false }]) for (const len of [20, 40]) {
      W = await world({ seed: len, minutes: 4, settings: mode });
      W.at(100, () => { W.conns[0].late = []; }); W.at(100 + len, () => { const x = W.conns[0], h = x.late; x.late = null; h.forEach(f => f()); }); await W.to(210); got = W.score();
      assert.ok(W.conns.length === 2 && got.miss.length <= 1, `卡 ${len} 秒：少了 ${got.miss.length} 个词`); assert.equal(got.dup, 0); assert.equal(got.gaps.length, 0);
      const order = W.s.segments.map(g => g.en.split(' ')[0].match(/\d+/g).map(Number)).map(([a, b]) => a * 100 + b); assert.ok(order.every((x, i) => !i || x > order[i - 1]), '句子顺序不乱'); assert.ok(W.s.segments.every((g, i, a) => !i || g.t >= a[i - 1].t));
      assert.ok(W.s.segments.slice(0, -1).every(g => g.status === 'done')); assert.equal(W.conns[0].readyState, 3, '听完就挂断');
    }
    console.log(`OK 有人声却不出字：真假死 ${when.toFixed(0)} 秒换线、丢 ${quickLost.toFixed(0)} 秒（原来 ${slowLost.toFixed(0)}）；放音乐 5 分钟换 4 次；长停顿、安静教室 0 次；服务器卡 20 / 40 秒不丢不重`);
  },

  async 连接断开的记号() {
    // 平时断一下：只差一两秒，不留记号
    let W = await world({ minutes: 4 }); for (const t of [60, 100, 140]) W.at(t, () => W.conns[W.conns.length - 1].die(1006)); await W.to(200); assert.equal(W.score().gaps.length, 0);
    // 不出字 9 秒以后断开：留记号，时间和长短对得上，课后能补
    W = await world({ minutes: 4, settings: { saveAudio: true }, retranscribe: true }); W.at(60, () => { W.conns[0].mute = true; }); W.at(69, () => W.conns[0].die(1006)); await W.to(120);
    const [g] = W.score().gaps; assert.ok(g && Math.abs(g.t - 60) <= 2 && g.gapSecs >= 6 && g.gapSecs <= 11, JSON.stringify(g)); assert.match(g.zh, /因为连接断开没有转写出文字，请回听本机录音/);
    const stop = W.s.stop(); await W.to(130); await stop; const saved = W.store.sessions.get(W.s.record.id);
    assert.deepEqual(plain(W.box.Retranscribe.gaps(saved)).map(x => [x.t, x.secs]), [[g.t, g.gapSecs]]); assert.ok(!('cut' in saved.segments.find(x => x.gap)));
    // 停止的时候正假死着：也留
    W = await world({ minutes: 4 }); W.at(60, () => { W.conns[0].mute = true; }); await W.to(70); const end = W.s.stop(); await W.to(80); await end; assert.equal(W.score().gaps.length, 1);
    console.log('OK 「连接断开」记号：丢 3 秒以上才留，位置长短对得上，课后能补转');
  },

  async 这节课的速度() {
    const W = await world({ minutes: 5, settings: { liveEnglishOnly: false } });
    W.at(100, () => W.cut(true)); W.at(120, () => W.cut(false));
    W.at(50, () => { const P = W.box.LivePerf; P.note('hedge', 1); P.note('hedge'); P.note('first:groq', 640); P.note('first:groq', 820); P.note('坏的', 'x'); P.note(); });
    await W.to(290); const stop = W.s.stop(); await W.to(300); await stop;
    const perf = plain(W.store.sessions.get(W.s.record.id).perf);
    for (const k of ['first', 'en', 'fin', 'zh1', 'zh', 'all']) assert.ok(Array.isArray(perf[k]) && perf[k].length === 4 && perf[k][0] > 3, k + ' ' + JSON.stringify(perf[k]));
    assert.ok(perf.zh1[1] >= .2 && perf.zh1[1] <= .8 && perf.zh[1] >= perf.zh1[1]); assert.ok(perf.en[1] > .5 && perf.en[1] < 2);
    assert.equal(perf.counts.relink, 1); assert.ok(perf.counts.turns > 5); assert.equal(perf.back.length, 1); assert.ok(Math.abs(perf.back[0][0] - 20.5) < 1.5);
    assert.deepEqual(perf.notes, { hedge: 2, 'first:groq': [2, 820, 820, 820] });
    JSON.stringify(perf, (k, v) => { assert.ok(v && typeof v === 'object' || typeof v === 'number', '只有数字：' + k + ' ' + v); return v; });
    const P = W.box.LivePerf, rows = plain(P.rows(perf)); assert.ok(rows.some(x => x[0] === '抢跑' && x[1] === '2 次')); assert.ok(rows.some(x => x[0] === '首字 · groq' && x[1] === '0.82 / 0.82 / 0.82 秒（2 次）')); assert.match(P.text(perf), /老师停下 → 英文定下来/);
    assert.deepEqual(plain(P.rows(undefined)), [], '老录音没有就不显示'); assert.equal(P.log, null); P.note('停了以后', 1);
    console.log('OK 这节课的速度：只有数字，别处记的有就显示；老录音不显示');
  },

  async 开关和兜底() {
    // 全关：60 秒存一次、失败就算了，和 2.10.0 一样
    const off = { audioSafe: 0, chaseClock: 0, cumulGuard: 0, cutMark: 0, perf: 0, micWatch: 0, quickStall: 0 };
    let W = await world({ minutes: 4, settings: { saveAudio: true }, flags: off, failPut: (t, o) => t === 'audio' && o.idx === 0 }); W.at(100, () => { W.noMic = true; }); W.at(130, () => { W.noMic = false; });
    await W.to(200); assert.deepEqual(W.puts.filter(p => p.table === 'audio').map(p => p.idx), [0, 1]); assert.equal(W.errors.length, 1); assert.equal(W.resumes, 0);
    const stop = W.s.stop(); await W.to(210); await stop; const rec = W.store.sessions.get(W.s.record.id); for (const k of ['perf', 'audioHoles', 'micLost']) assert.ok(!(k in rec), k);
    // 新加的记录、计时全都出错：录音照存，字照出
    W = await world({ minutes: 2, settings: { saveAudio: true } }); const boom = () => { throw new Error('故意出错'); };
    W.s.noteChunk = W.s.checkMic = boom; for (const k of ['voice', 'began', 'final', 'commit', 'look', 'count', 'result']) W.s.perf[k] = boom;
    await W.to(61); const end = W.s.stop(); await W.to(70); await end;
    assert.ok(Buffer.from(await (await W.box.T.sessionWav(W.s.record.id)).arrayBuffer()).subarray(44).equals(pcmOf(W.fed))); assert.equal(W.score().miss.filter(w => w.to < 60000).length, 0);
    // onChunk 里「计数 → 存块」永远排最前
    const body = read('live.js').match(/const onChunk = \(pcm, rms\) => \{([\s\S]*?)\n    \};/)[1].split('\n').map(x => x.trim()).filter(Boolean);
    assert.match(body[0], /^if \(this\.stopped\) return;/); assert.match(body[1], /^this\.newSamples \+= pcm\.length;/); assert.match(body[2], /^if \(s\.saveAudio\) \{ this\.audioChunks\.push\(pcm\);/); assert.match(body[3], /^this\.transcriber\.sendAudio/); assert.match(body[body.length - 1], /^try \{ this\.noteChunk\(rms\); \} catch/);
    assert.ok(!/\(\?<[=!]/.test(read('live.js')), '不用 lookbehind（iPad Safari）');
    console.log('OK 开关全关是老样子；新加的记录出错时录音逐采样完整、字照出');
  },
};
(async () => {
  const only = process.argv[2];
  for (const [name, fn] of Object.entries(checks)) if (!only || name.includes(only)) await fn();
})().catch(e => { console.error(e); process.exitCode = 1; });
