/* 用录音补转断网空档（retranscribe.js）。
   只用 Node 自带模块：假的 DB、假的 AI.gemini、假的 FileReader、合成的 PCM，不联网、不需要 API key。
   验证的是切音频、放回句子、写库这些逻辑，不衡量模型实际听写的准确度。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.join(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'retranscribe.js'), 'utf8');
const liveSource = fs.readFileSync(path.join(root, 'live.js'), 'utf8');
const timelineSource = fs.readFileSync(path.join(root, 'timeline.js'), 'utf8');
const Timeline = vm.runInNewContext(timelineSource + '\nTimeline', {});   // retranscribe.js 用 Timeline.parse 认 "MM:SS"

const BPS = 32000;
const plain = x => JSON.parse(JSON.stringify(x));

/* 合成 PCM：第 n 个采样的值就是 n（取低 16 位），切出来以后能对上是从哪儿切的 */
function pcm(startSample, samples) {
  const a = new Int16Array(samples);
  for (let i = 0; i < samples; i++) a[i] = (startSample + i) & 0xffff;
  return new Blob([a.buffer]);
}
const sampleAt = async (blob, i) => new DataView(await blob.arrayBuffer()).getUint16(i * 2, true);

/* 假环境 */
function world({ settings = { geminiKey: 'test-key-not-real', geminiSmartModel: 'smart-model' } } = {}) {
  // 假定时器：不真的等 3 分钟，测试里手动 fire
  const timers = { list: [], set: (fn, ms) => { const t = { fn, ms }; timers.list.push(t); return t; }, clear: t => { const k = timers.list.indexOf(t); if (k >= 0) timers.list.splice(k, 1); },
    fire: () => { const l = timers.list.splice(0); l.forEach(t => t.fn()); return l; } };
  const stores = { sessions: new Map(), courses: new Map(), audio: [] };
  const log = { writes: 0, patches: 0, reads: 0, calls: [], readers: 0 };
  let uid = 0;
  const DB = {
    uid: (p = '') => p + 'new' + (++uid),
    get: async (store, id) => { const v = stores[store].get(id); return v ? structuredClone(v) : undefined; },
    byIndex: async (store, index, value) => { log.reads++; assert.equal(store + '.' + index, 'audio.sessionId'); return stores.audio.filter(a => a.sessionId === value); },
    // 和 db.js 的 patch 同一套语义：先读最新；回调返回 false 不写；记录不存在返回 null
    patch: async (store, id, fn) => {
      log.patches++;
      const cur = stores[store].get(id);
      if (!cur) return null;
      const copy = structuredClone(cur);
      if (fn(copy) === false) return copy;
      copy.updatedAt = 999;
      stores[store].set(id, plain(copy)); log.writes++;
      return copy;
    },
  };
  const queue = [];
  const AI = {
    gemini: async opts => {
      log.calls.push(opts);
      const next = queue.shift();
      if (!next) throw new Error('测试没给这次调用准备返回值');
      return typeof next === 'function' ? next(opts) : next;
    },
  };
  class FileReader {
    readAsDataURL(blob) {
      log.readers++;
      blob.arrayBuffer().then(buf => { this.result = 'data:' + blob.type + ';base64,' + Buffer.from(buf).toString('base64'); this.onload && this.onload(); },
        e => { this.error = e; this.onerror && this.onerror(); });
    }
  }
  const box = { DB, AI, Settings: { load: () => settings }, Blob, FileReader, console, setTimeout: timers.set, clearTimeout: timers.clear, AbortController, State: { live: null } };
  const R = vm.runInNewContext(timelineSource + '\n' + source + '\nRetranscribe', box);
  /* 往 audio 表里放一节课的录音：lens 是每块的秒数；故意打乱存放顺序 */
  function addAudio(sessionId, lens) {
    let at = 0; const rows = [];
    lens.forEach((secs, idx) => { const n = Math.round(secs * 16000); rows.push({ id: sessionId + '_' + String(idx).padStart(4, '0'), sessionId, idx, blob: pcm(at, n) }); at += n; });
    stores.audio.push(...rows.reverse());
  }
  return { R, DB, AI, stores, log, queue, addAudio, timers, box };
}

(async () => {
  /* ---------- secsOf / gaps ---------- */
  {
    const { R } = world();
    assert.equal(R.secsOf({ gap: true, gapSecs: 37, en: '[About 5 分钟 here were not transcribed]' }), 37, 'gapSecs 优先');
    assert.equal(R.secsOf({ gap: true, en: '[About 45 秒 here were not transcribed because the network was down. Check the local recording.]' }), 45);
    assert.equal(R.secsOf({ gap: true, en: '[About 3 分钟 here were not transcribed because the network was down. Audio may be unavailable.]' }), 180);
    assert.equal(R.secsOf({ gap: true, gapSecs: 0, en: '[About 12 秒 here were not transcribed]' }), 12, 'gapSecs 不是正数时回到文字解析');
    assert.equal(R.secsOf({ gap: true, en: '[something else]' }), 60);
    assert.equal(R.secsOf({ gap: true }), 60);
    assert.equal(R.secsOf(null), 60);
    const s = { segments: [{ id: 'a', t: 1, en: 'hi' }, { id: 'g1', t: 30, gap: true, gapSecs: 20 }, null, { id: 'b', t: 60, en: 'x' },
      { id: 'g2', t: 90, gap: true, en: '[About 2 分钟 here were not transcribed]', fixTried: true }] };
    assert.deepEqual(plain(R.gaps(s)), [{ i: 1, id: 'g1', t: 30, secs: 20, tried: false }, { i: 4, id: 'g2', t: 90, secs: 120, tried: true, approx: true }]);
    assert.deepEqual(plain(R.gaps({})), []);
    assert.deepEqual(plain(R.gaps(null)), []);
    console.log('OK secsOf 的三种来源（gapSecs / 提示文字里的秒和分钟 / 默认 60），gaps 列出所有空档句');
  }

  /* ---------- live.js：markGap 写入 gapSecs，保存时不丢 ---------- */
  {
    const m = /\n  markGap\(secs\) \{[\s\S]*?\n  \}\n/.exec(liveSource);
    assert.ok(m, 'live.js 里找不到 markGap');
    const markGap = vm.runInNewContext('(function ' + m[0].trim() + ')', { DB: { uid: p => p + 'x' } });
    const self = { record: { hasAudio: true }, audioWarned: false, segments: [{ t: 100 }], stopped: false, elapsed: () => 300, emit() {}, scheduleSave() {} };
    markGap.call(self, 37);
    const g = self.segments[1];
    assert.equal(g.gap, true); assert.equal(g.gapSecs, 37); assert.equal(g.t, 203);
    assert.ok(/About 37 秒/.test(g.en) && /37 秒/.test(g.zh), '原来的提示文字不变');
    markGap.call(self, 0);
    assert.equal(self.segments.length, 2);
    const save = /this\.record\.segments = this\.segments\.map\(\(\{([^}]*)\}\) => \(\{([^}]*)\}\)\)/.exec(liveSource);
    assert.ok(save && /\bgapSecs\b/.test(save[1]) && /\bgapSecs\b/.test(save[2]), '保存转写时要带上 gapSecs，不然存盘就丢了');
    for (const k of ['fix', 'fixTried']) assert.ok(new RegExp('\\b' + k + '\\b').test(save[1]) && new RegExp('\\b' + k + '\\b').test(save[2]), '补转过的课接着录时，' + k + ' 这个记号不能在保存时丢掉');
    const { R } = world();
    assert.equal(R.secsOf(g), 37);
    assert.equal(R.secsOf({ gap: true, en: g.en }), 37, '老数据（没有 gapSecs）从同一句提示里解析出同样的秒数');
    self.segments = []; markGap.call(self, 200);
    assert.equal(R.secsOf({ gap: true, en: self.segments[0].en }), 180, '90 秒以上提示里写的是四舍五入的分钟');
    console.log('OK live.js 的 markGap 记下 gapSecs，保存时保留；老提示文字能解析回秒数');
  }

  /* ---------- wav ---------- */
  {
    const { R } = world();
    const a = pcm(0, 1000), b = pcm(1000, 500);
    const w = R.wav([a, b]);
    assert.equal(w.type, 'audio/wav');
    assert.equal(w.size, 44 + 3000);
    const buf = Buffer.from(await w.arrayBuffer());
    assert.equal(buf.toString('latin1', 0, 4), 'RIFF'); assert.equal(buf.readUInt32LE(4), 36 + 3000);
    assert.equal(buf.toString('latin1', 8, 16), 'WAVEfmt ');
    assert.equal(buf.readUInt32LE(16), 16);       // fmt 块长度
    assert.equal(buf.readUInt16LE(20), 1);        // PCM
    assert.equal(buf.readUInt16LE(22), 1);        // 单声道
    assert.equal(buf.readUInt32LE(24), 16000);    // 采样率
    assert.equal(buf.readUInt32LE(28), 32000);    // 每秒字节数
    assert.equal(buf.readUInt16LE(32), 2);        // 每个采样 2 字节
    assert.equal(buf.readUInt16LE(34), 16);       // 16 位
    assert.equal(buf.toString('latin1', 36, 40), 'data'); assert.equal(buf.readUInt32LE(40), 3000);
    assert.equal(buf.readUInt16LE(44), 0); assert.equal(buf.readUInt16LE(44 + 2 * 1200), 1200);
    assert.equal(R.wav([]).size, 44);
    console.log('OK wav 的 44 字节头（RIFF / fmt / data、16kHz 单声道 16 位）和后面的数据');
  }

  /* ---------- slice ---------- */
  {
    const { R, addAudio } = world();
    addAudio('s1', [60, 25.5, 60]);      // 续录：中间一块不足 60 秒。一共 145.5 秒
    const cross = await R.slice('s1', 50, 70);            // 跨第 0、1 块
    assert.equal(cross.size, 20 * BPS);
    assert.equal(await sampleAt(cross, 0), (50 * 16000) & 0xffff);
    assert.equal(await sampleAt(cross, 10 * 16000), (60 * 16000) & 0xffff, '块与块之间接得上');
    assert.equal(await sampleAt(cross, 20 * 16000 - 1), (70 * 16000 - 1) & 0xffff);
    const uneven = await R.slice('s1', 80, 90);           // 第 1 块只到 85.5 秒：按实际字节数排时间轴
    assert.equal(uneven.size, 10 * BPS);
    assert.equal(await sampleAt(uneven, 0), (80 * 16000) & 0xffff);
    assert.equal(await sampleAt(uneven, 6 * 16000), (86 * 16000) & 0xffff);
    const three = await R.slice('s1', 59, 86);            // 一次跨三块
    assert.equal(three.size, 27 * BPS);
    assert.equal(await sampleAt(three, 27 * 16000 - 1), (86 * 16000 - 1) & 0xffff);
    const whole = await R.slice('s1', 60, 85.5);          // 正好是整块
    assert.equal(whole.size, 25.5 * BPS); assert.equal(await sampleAt(whole, 0), (60 * 16000) & 0xffff);
    const tail = await R.slice('s1', 140, 200);           // 结尾越界：只给有的
    assert.equal(tail.size, 5.5 * BPS);
    assert.equal(await sampleAt(tail, 0), (140 * 16000) & 0xffff);
    const head = await R.slice('s1', -5, 1);              // 开头越界
    assert.equal(head.size, BPS); assert.equal(await sampleAt(head, 0), 0);
    assert.equal(await R.slice('s1', 200, 300), null, '整个范围都在录音之后');
    assert.equal(await R.slice('s1', 10, 10), null);
    assert.equal(await R.slice('s1', 20, 10), null);
    assert.equal(await R.slice('nothing', 0, 10), null, '没有音频');
    const odd = await R.slice('s1', 0.0001, 1.0001);      // 3.2 和 32003.2 字节：都对齐到偶数
    assert.equal(odd.size % 2, 0); assert.equal(odd.size, BPS);
    assert.equal(await sampleAt(odd, 0), 1);
    console.log('OK slice 跨块 / 块长不齐 / 首尾越界 / 没音频 / 偶数对齐');
  }

  /* ---------- windows ---------- */
  {
    const { R } = world();
    assert.deepEqual(plain(R.windows(0, 100)), [[0, 100]]);
    assert.deepEqual(plain(R.windows(0, 240)), [[0, 240]]);
    assert.deepEqual(plain(R.windows(0, 100, 30)), [[0, 25], [25, 50], [50, 75], [75, 100]]);
    const w = plain(R.windows(10, 500));
    assert.equal(w.length, 3); assert.equal(w[0][0], 10); assert.equal(w[2][1], 500);
    w.forEach(([a, b], i) => { assert.ok(b > a && b - a <= 240 + 1e-9); if (i) assert.equal(a, w[i - 1][1], '窗口首尾相接'); });
    assert.deepEqual(plain(R.windows(5, 5)), []);
    assert.deepEqual(plain(R.windows(9, 3)), []);
    assert.deepEqual(plain(R.windows(NaN, 3)), []);
    console.log('OK windows 把长范围切成不超过上限、首尾相接的窗口');
  }

  /* ---------- place ---------- */
  {
    const { R } = world();
    const got = plain(R.place([
      { s: 30, text: '  Third   sentence. ' }, { s: 5, text: 'First sentence.' }, { s: 12, text: '[听不清]' }, { s: 13, text: ' ［听不清］。 ' },
      { s: 14, text: '' }, { s: 15, text: '   ' }, { s: 16 }, { s: 'x', text: 'bad time' }, { text: 'no time' }, null,
      { s: 17, text: '(inaudible)' }, { s: 18, text: 'So [听不清] the opportunity cost.' }, { s: 1, text: 'too early' }, { s: 90, text: 'too late' },
      { s: '20.5', text: 'Number as string.' }, { s: '00:22', text: 'Clock style.' }, { s: '[0:23]', text: 'Clock in brackets.' }, { s: '0:75', text: 'not a time' }, { s: -3, text: 'negative' },
    ], { from: 100, lo: 104, hi: 140 }));
    assert.deepEqual(got, [{ t: 105, en: 'First sentence.' }, { t: 118, en: 'So [听不清] the opportunity cost.' }, { t: 120.5, en: 'Number as string.' }, { t: 122, en: 'Clock style.' }, { t: 123, en: 'Clock in brackets.' }, { t: 130, en: 'Third sentence.' }],
      '过滤空的、纯听不清的、范围外的，按时间排好');
    assert.deepEqual(plain(R.place([{ s: 4, text: 'edge lo' }, { s: 40, text: 'edge hi' }], { from: 100, lo: 104, hi: 140 })).map(x => x.t), [104, 140], 'lo / hi 两头都算在内');
    // 夹在前后两句之间
    const c = plain(R.place([{ s: 0, text: 'a' }, { s: 0, text: 'b' }, { s: 3, text: 'c' }, { s: 9, text: 'd' }, { s: 9.5, text: 'e' }], { from: 100, prevT: 100, nextT: 109 }));
    assert.deepEqual(c.map(x => x.en), ['a', 'b', 'c', 'd', 'e'], '时间相同的保持模型给的先后');
    assert.deepEqual(c.map(x => x.t), [100.01, 100.02, 103, 108.98, 108.99]);
    const strict = (list, p, n) => list.every((x, i) => x.t > (i ? list[i - 1].t : p) && x.t < n);
    // 前后两句挨得太近：平均排开，仍然严格递增
    const tight = plain(R.place([1, 2, 3, 4, 5].map(i => ({ s: i, text: 'w' + i })), { from: 0, prevT: 10, nextT: 10.02 }));
    assert.equal(tight.length, 5); assert.ok(strict(tight, 10, 10.02), JSON.stringify(tight));
    // 前后时间相同：没有空隙可放，全部贴在前一句的时间上（顺序靠数组位置）
    const flat = plain(R.place([{ s: 1, text: 'x' }, { s: 2, text: 'y' }], { from: 0, prevT: 50, nextT: 50 }));
    assert.deepEqual(flat, [{ t: 50, en: 'x' }, { t: 50, en: 'y' }]);
    // 没有前后句：不夹
    assert.deepEqual(plain(R.place([{ s: 2, text: 'only' }], { from: 7 })), [{ t: 9, en: 'only' }]);
    assert.deepEqual(plain(R.place(null, {})), []);
    assert.deepEqual(plain(R.place([{ s: 1, text: 'x' }])), [{ t: 1, en: 'x' }]);
    // 随机压一压：结果始终严格递增并落在 (prevT, nextT) 里
    let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let round = 0; round < 300; round++) {
      const prevT = Math.round(rnd() * 1000) / 10, nextT = prevT + 0.01 + rnd() * (round % 3 ? 40 : 0.2);
      const items = Array.from({ length: 1 + Math.floor(rnd() * 25) }, (_, i) => ({ s: Math.round(rnd() * 600) / 10, text: 'w' + i }));
      const out = plain(R.place(items, { from: prevT - 5, prevT, nextT }));
      assert.equal(out.length, items.length);
      assert.ok(strict(out, prevT, nextT), JSON.stringify({ prevT, nextT, out }));
    }
    console.log('OK place 的过滤、排序、夹取（含挨得太近、时间相同、随机 300 组）');
  }

  /* ---------- run ---------- */
  const lesson = () => ({
    id: 's1', courseId: 'c1', title: '第 5 讲', hasAudio: true, duration: 300, updatedAt: 1,
    glossary: { 'opportunity cost': '机会成本', 'sunk cost': '沉没成本' }, brief: { v: 1, tldr: '旧速览' }, chat: [{ role: 'user', content: '问过的问题' }],
    segments: [
      { id: 'a', t: 100, en: 'So that is the first idea we covered today.', zh: '这就是今天讲的第一个概念。', status: 'done', starred: true },
      { id: 'g_gap', t: 120, gap: true, gapSecs: 30, status: 'done', en: '[About 30 秒 here were not transcribed because the network was down. Check the local recording.]', zh: '（这里大约 30 秒因为断网没有转写出文字，请回听本机录音）' },
      { id: 'b', t: 215, en: 'Now let us look at the next slide together.', zh: '现在一起看下一页。', status: 'done' },
    ],
  });
  const setup = opts => {
    const w = world(opts);
    w.stores.sessions.set('s1', lesson());
    w.stores.courses.set('c1', { id: 'c1', name: '经济学', glossary: ['marginal utility', 'Opportunity Cost', '纯中文词', 'x'.repeat(80)] });
    w.addAudio('s1', [60, 60, 45.5, 60, 60, 14.5]);   // 300 秒，中间有不齐的块
    return w;
  };
  const gapOf = w => w.R.gaps(w.stores.sessions.get('s1'))[0];

  {
    // 成功：空档句换成补出来的句子
    const w = setup();
    const before = plain(w.stores.sessions.get('s1'));
    const status = [];
    // 模型按提示词写 "MM:SS"（相对这段音频开头）；这段音频 40 秒
    w.queue.push({ items: [
      { s: '00:00', text: 'So that is the first idea we covered today.' },       // 多带的前 4 秒里，把上一句又听了一遍
      { s: '00:20', text: 'Second recovered sentence about sunk cost.' },
      { s: '00:05', text: 'First recovered sentence about opportunity cost.' },
      { s: '00:12', text: '[听不清]' },
      { s: '00:38', text: 'This starts after the gap window and is already transcribed.' },   // t = 154 > 120 + 30 + 3
      { s: '05:00', text: 'A timestamp outside this clip cannot be trusted.' },
      { s: '00:41', text: 'One second past the end of this clip is dropped too.' },          // 超过窗口长度（40 秒）的丢掉
      { s: '1.30', text: 'A minute-dot-second timestamp is read as 1.3 seconds, which is before the gap.' },
      { s: 'soon', text: 'A timestamp that is not a time is dropped.' },
      { s: '00:36', text: 'Now let us look at the next slide together.' },                    // 多带的后 6 秒里，把下一句也听到了
    ] });
    const r = plain(await w.R.run(before, gapOf(w), { onStatus: m => status.push(m) }));
    assert.deepEqual(r, { added: 2, gone: false });
    const after = w.stores.sessions.get('s1');
    assert.deepEqual(after.segments.map(g => g.en), [before.segments[0].en, 'First recovered sentence about opportunity cost.', 'Second recovered sentence about sunk cost.', before.segments[2].en]);
    const fresh = after.segments.slice(1, 3);
    assert.deepEqual(fresh.map(g => g.t), [121, 136]);
    fresh.forEach(g => { assert.equal(g.fix, 'audio'); assert.equal(g.zh, ''); assert.equal(g.status, 'done'); assert.ok(/^g_/.test(g.id)); assert.ok(!g.gap); });
    assert.notEqual(fresh[0].id, fresh[1].id);
    assert.deepEqual(after.segments[0], before.segments[0], '前后的句子原样不动');
    assert.deepEqual(after.segments[3], before.segments[2]);
    assert.deepEqual([after.title, after.brief, after.chat, after.glossary], [before.title, before.brief, before.chat, before.glossary], '只改转写，别的字段不碰');
    assert.equal(w.log.writes, 1, '只落一次库');
    assert.deepEqual(plain(w.R.gaps(after)), []);
    // 交给 Gemini 的内容
    assert.equal(w.log.calls.length, 1);
    const call = w.log.calls[0];
    assert.equal(call.model, 'smart-model'); assert.equal(call.temperature, 0); assert.equal(call.json, true); assert.equal(call.maxTokens, 8192);
    assert.deepEqual(plain(call.schema.required), ['items']); assert.deepEqual(plain(call.schema.properties.items.items.required), ['s', 'text']);
    assert.equal(call.schema.properties.items.items.properties.s.type, 'STRING', '时间让模型写成 "MM:SS" 字符串，不写纯秒数');
    assert.equal(call.parts[0].inlineData.mimeType, 'audio/wav');
    const audio = Buffer.from(call.parts[0].inlineData.data, 'base64');
    assert.equal(audio.length, 44 + 40 * BPS, '从空档前 4 秒到空档后 6 秒：116 ~ 156 秒');
    assert.equal(audio.toString('latin1', 0, 4), 'RIFF');
    assert.equal(audio.readUInt16LE(44), (116 * 16000) & 0xffff);
    assert.equal(audio.readUInt16LE(audio.length - 2), (156 * 16000 - 1) & 0xffff);
    assert.ok(w.log.readers >= 1, 'base64 走的是 FileReader.readAsDataURL');
    const text = call.parts[1].text;
    for (const term of ['marginal utility', 'Opportunity Cost', 'sunk cost']) assert.ok(text.includes(term), '提示词里要带术语 ' + term);
    assert.equal(text.split(/opportunity cost/i).length - 1, 1, '同一个术语不重复带');
    assert.ok(!text.includes('纯中文词') && !text.includes('xxxxxxxxxx'));
    assert.ok(/不翻译/.test(text) && /听不清/.test(text) && /空数组/.test(text));
    assert.ok(text.includes('"MM:SS"') && text.includes('相对这段音频的开头') && text.includes('{"s":"00:00"'), '提示词要写明时间格式');
    assert.ok(status.length >= 2 && status.every(m => typeof m === 'string' && m));
    assert.equal(w.R.running('g_gap'), false); assert.equal(w.R.running(), false);
    console.log('OK run 成功：空档句换成补转的句子（去掉重听到的旧句、听不清、范围外的），其余内容不动');
  }

  {
    // 模型什么也没听到：空档句留着，换一句说明
    const w = setup();
    const before = plain(w.stores.sessions.get('s1'));
    w.queue.push({ items: [] });
    assert.deepEqual(plain(await w.R.run(before, gapOf(w))), { added: 0, gone: false });
    const after = w.stores.sessions.get('s1');
    assert.equal(after.segments.length, 3);
    const g = after.segments[1];
    assert.equal(g.id, 'g_gap'); assert.equal(g.gap, true); assert.equal(g.fixTried, true);
    assert.equal(g.zh, '（重新听了这段录音，没有听到讲话）'); assert.equal(g.zh, w.R.NONE_ZH);
    assert.equal(g.en, before.segments[1].en); assert.equal(g.t, 120); assert.equal(g.gapSecs, 30);
    assert.deepEqual(plain(w.R.gaps(after)), [{ i: 1, id: 'g_gap', t: 120, secs: 30, tried: true }]);
    // 只听到听不清 / 范围外的：同样算没听到
    const w2 = setup();
    w2.queue.push({ items: [{ s: 10, text: '[听不清]' }, { s: 39.9, text: 'Out of the gap.' }] });
    assert.equal((await w2.R.run(lesson(), gapOf(w2))).added, 0);
    assert.equal(w2.stores.sessions.get('s1').segments[1].fixTried, true);
    console.log('OK run 空结果：保留空档句，改成「重新听了，没有听到讲话」并标 fixTried');
  }

  {
    // 等 Gemini 的时候，这句空档已经没了（另一处补好了 / 被删了）→ 不写
    const w = setup();
    w.queue.push(() => {
      const cur = w.stores.sessions.get('s1');
      cur.segments = cur.segments.filter(g => g.id !== 'g_gap'); cur.title = '别处刚改的标题';
      return { items: [{ s: 10, text: 'A sentence that should not be written.' }] };
    });
    assert.deepEqual(plain(await w.R.run(lesson(), gapOf(w))), { added: 0, gone: true });
    assert.equal(w.log.writes, 0);
    assert.deepEqual(w.stores.sessions.get('s1').segments.map(g => g.id), ['a', 'b']);
    // 等的时候别处改了别的字段、加了新句子：按最新的记录补，不用手上的旧对象盖回去
    const w2 = setup();
    w2.queue.push(() => {
      const cur = w2.stores.sessions.get('s1');
      cur.title = '别处刚改的标题'; cur.segments[0].zh = '别处刚改的翻译'; cur.segments.push({ id: 'c', t: 250, en: 'Added elsewhere.', zh: '', status: 'done' });
      return { items: [{ s: 10, text: 'Recovered while something else changed.' }] };
    });
    assert.equal((await w2.R.run(lesson(), gapOf(w2))).added, 1);
    const after = w2.stores.sessions.get('s1');
    assert.equal(after.title, '别处刚改的标题'); assert.equal(after.segments[0].zh, '别处刚改的翻译');
    assert.deepEqual(after.segments.map(g => g.id.replace(/^g_new\d+$/, 'NEW')), ['a', 'NEW', 'b', 'c']);
    // 整节课被删了
    const w3 = setup();
    w3.queue.push(() => { w3.stores.sessions.delete('s1'); return { items: [{ s: 10, text: 'Nobody to write to.' }] }; });
    assert.deepEqual(plain(await w3.R.run(lesson(), gapOf(w3))), { added: 0, gone: true });
    assert.equal(w3.log.writes, 0); assert.equal(w3.stores.sessions.has('s1'), false, '删掉的课不能被写回来');
    console.log('OK run 写库前先读最新：空档句已不存在 / 整节课已删不写，别处的改动不被盖掉');
  }

  {
    // 失败：不动转写，抛中文错误
    const rejects = async (p, test, why) => { let err; try { await p; } catch (e) { err = e; } assert.ok(err, '应该失败：' + why); assert.ok(test(err), why + '：' + err.message); return err; };
    const untouched = w => { assert.equal(w.log.writes, 0); assert.deepEqual(plain(w.stores.sessions.get('s1')), plain(lesson())); assert.equal(w.R.running('g_gap'), false); };

    let w = setup();
    w.queue.push(() => { const e = new Error('连不上 Gemini：网络断了，或者现在这个网络访问不了 Google。检查网络后再试。'); e.status = 0; throw e; });
    await rejects(w.R.run(lesson(), gapOf(w)), e => /连不上 Gemini/.test(e.message), '网络错误原样（中文）抛出');
    untouched(w);

    w = setup();
    w.queue.push(() => { throw new TypeError('Unexpected token < in JSON'); });
    await rejects(w.R.run(lesson(), gapOf(w)), e => /[\u4e00-\u9fff]/.test(e.message) && /没有改动/.test(e.message) && /Unexpected token/.test(e.message), '英文报错包成中文');
    untouched(w);

    w = setup();
    w.queue.push({ nothing: true });
    await rejects(w.R.run(lesson(), gapOf(w)), e => /格式不对/.test(e.message), '返回的不是 { items: [] }');
    untouched(w);

    w = setup({ settings: { geminiKey: '  ', geminiSmartModel: 'smart-model' } });
    await rejects(w.R.run(lesson(), gapOf(w)), e => e.code === 'nokey' && /Gemini/.test(e.message) && /设置/.test(e.message), '没填 Gemini key');
    assert.equal(w.log.calls.length, 0); assert.equal(w.log.reads, 0, '没 key 时连录音都不用读'); untouched(w);

    w = setup(); w.stores.audio.length = 0;
    await rejects(w.R.run(lesson(), gapOf(w)), e => e.code === 'noaudio' && /录音/.test(e.message), '录音不在本机');
    assert.equal(w.log.calls.length, 0); untouched(w);

    // 超过大小：正常切窗口到不了这个上限，用一块假的超大录音验证保护还在
    {
      const big = setup();
      big.stores.audio.length = 0;
      const huge = { size: 15 * 1024 * 1024, slice() { return this; } };   // 15MB 的 PCM，base64 后超过 18MB
      big.stores.audio.push({ id: 's1_0000', sessionId: 's1', idx: 0, blob: huge });
      // 只测大小保护：假对象进不了真的 Blob，所以给这一份代码配一个只会算大小的 Blob
      const box = { DB: big.DB, AI: big.AI, Settings: { load: () => ({ geminiKey: 'test-key-not-real', geminiSmartModel: 'm' }) },
        Blob: class { constructor(parts) { this.size = parts.reduce((n, p) => n + (p.size != null ? p.size : p.byteLength), 0); } }, console };
      const R2 = vm.runInNewContext(timelineSource + '\n' + source + '\nRetranscribe', box);
      R2.toBase64 = async () => { throw new Error('不该走到编码这一步'); };
      await rejects(R2.run(lesson(), { id: 'g_gap', t: 0, secs: 230 }), e => e.code === 'toobig' && /太大/.test(e.message), '超过大小');
      assert.equal(big.log.calls.length, 0); assert.equal(big.log.writes, 0);
    }

    w = setup();
    const ac = new AbortController(); ac.abort();
    await rejects(w.R.run(lesson(), gapOf(w), { signal: ac.signal }), e => e.name === 'AbortError', '已取消');
    assert.equal(w.log.calls.length, 0); untouched(w);

    w = setup();
    const ac2 = new AbortController();
    w.queue.push(() => { ac2.abort(); return { items: [{ s: 10, text: 'Arrived after the user cancelled.' }] }; });
    await rejects(w.R.run(lesson(), gapOf(w), { signal: ac2.signal }), e => e.name === 'AbortError', '等结果时取消');
    untouched(w);

    await rejects(w.R.run(null, null), e => /[\u4e00-\u9fff]/.test(e.message), '参数不对');
    console.log('OK run 失败（网络 / 英文报错 / 格式不对 / 没 key / 没录音 / 太大 / 取消）都不动转写，报错是中文');
  }

  {
    // 长空档：分窗口逐个听，时间接得上；后面的窗口超出录音末尾就跳过
    const w = setup();
    const s = lesson();
    s.segments[1] = { id: 'g_gap', t: 100, gap: true, gapSecs: 480, status: 'done', en: '[About 8 分钟 here were not transcribed because the network was down. Check the local recording.]', zh: '…' };
    s.segments[0].t = 90; s.segments[2].t = 700;
    w.stores.sessions.set('s1', plain(s));
    const gap = gapOf(w);
    assert.equal(gap.secs, 480);
    // from = 96，to = 586 → 490 秒 → 3 个窗口，各约 163.3 秒；录音只有 300 秒，第 3 个窗口（422.7 秒起）没有声音
    w.queue.push({ items: [{ s: '00:10', text: 'In the first window.' }] });
    w.queue.push({ items: [{ s: '00:10', text: 'In the second window.' }, { s: '01:40', text: 'Past the end of this shorter clip.' }] });
    const status = [];
    const r = await w.R.run(s, gap, { onStatus: m => status.push(m) });
    assert.equal(r.added, 2);
    assert.equal(w.log.calls.length, 2, '没有声音的窗口不发请求');
    const step = 490 / 3;
    const lens = w.log.calls.map(c => Buffer.from(c.parts[0].inlineData.data, 'base64').length - 44);
    assert.ok(Math.abs(lens[0] - step * BPS) <= 2, '第一个窗口是完整的');
    assert.ok(Math.abs(lens[1] - (300 - 96 - step) * BPS) <= 2, '第二个窗口只到录音末尾');
    const fresh = w.stores.sessions.get('s1').segments.filter(g => g.fix === 'audio');
    assert.deepEqual(fresh.map(g => g.en), ['In the first window.', 'In the second window.']);
    assert.equal(fresh[0].t, 106);
    assert.ok(Math.abs(fresh[1].t - (96 + step + 10)) < 0.011, '第二个窗口里的秒数要加上窗口的起点');
    assert.ok(status.some(m => /1 \/ 3/.test(m)) && status.some(m => /2 \/ 3/.test(m)));
    console.log('OK run 长空档：分窗口重听，句子时间按窗口起点换算，超出录音的窗口跳过');
  }

  {
    // 同一处空档同时只跑一个
    const w = setup();
    let release; const wait = new Promise(r => { release = r; });
    w.queue.push(async () => { await wait; return { items: [{ s: 10, text: 'Only transcribed once.' }] }; });
    const p1 = w.R.run(lesson(), gapOf(w));
    const p2 = w.R.run(lesson(), gapOf(w));
    assert.equal(p1, p2, '重复点拿到同一个 Promise');
    assert.equal(w.R.running('g_gap'), true); assert.equal(w.R.running('other'), false); assert.equal(w.R.running(), true);
    release();
    assert.equal((await p1).added, 1);
    assert.equal(w.log.calls.length, 1); assert.equal(w.log.writes, 1);
    assert.equal(w.R.running('g_gap'), false);
    // 没有 FileReader 的环境（比如 worker）也能编码
    const box = { DB: w.DB, AI: w.AI, Settings: { load: () => ({}) }, Blob, btoa, console };
    const R3 = vm.runInNewContext(timelineSource + '\n' + source + '\nRetranscribe', box);
    assert.equal(await R3.toBase64(new Blob([Buffer.from('hello wav')])), Buffer.from('hello wav').toString('base64'));
    console.log('OK run 同一处空档同时只跑一个；running 报告进行中');
  }

  {
    /* 老数据（没有 gapSecs，只写了「2 分钟」）：真实时长在 90~150 秒之间，用下一句的时间来定听到哪儿 */
    const old = (realSecs, after) => {
      const w = world();
      w.stores.sessions.set('s1', { id: 's1', hasAudio: true, duration: 600, segments: [
        { id: 'a', t: 290, en: 'This is the sentence right before the network dropped.', zh: '', status: 'done' },
        { id: 'g_old', t: 300, gap: true, status: 'done', en: '[About 2 分钟 here were not transcribed because the network was down. Check the local recording.]', zh: '（这里大约 2 分钟因为断网没有转写出文字，请回听本机录音）' },
        ...after.map((en, k) => ({ id: 'n' + k, t: 300 + realSecs + k * 4, en, zh: '', status: 'done' })),
      ] });
      w.addAudio('s1', [60, 60, 60, 60, 60, 60, 60, 60, 60, 60]);
      return w;
    };
    const later = ['Okay we are back so let us continue with the ledger.', 'The second entry goes on the credit side here.', 'Remember that drawings reduce the capital account.',
      'So the closing balance is carried down to next month.', 'Any questions about the trial balance so far today.', 'Then we move on to the income statement now.'];
    // ① 真实丢了 149 秒：要一直听到 449 秒附近，尾巴上的句子留得下来
    let w = old(149, later);
    let g = w.R.gaps(w.stores.sessions.get('s1'))[0];
    assert.equal(g.approx, true); assert.equal(g.secs, 120);
    w.queue.push(o => ({ items: [{ s: '00:10', text: 'A sentence early in the gap that was lost.' }, { s: '02:25', text: 'A sentence in the last seconds of the long gap.' }] }));   // 296+145 = 441 秒
    let r = await w.R.run(w.stores.sessions.get('s1'), g);
    assert.equal(r.added, 2, '真实空档比「2 分钟」长：尾巴上的句子不能丢');
    let dur = (Buffer.from(w.log.calls[0].parts[0].inlineData.data, 'base64').length - 44) / BPS;
    assert.equal(dur, 159, '从 296 秒听到 449 + 6 秒');
    let segs = w.stores.sessions.get('s1').segments;
    assert.deepEqual(segs.slice(1, 3).map(x => x.t), [306, 441]);
    assert.ok(segs.every((x, k) => !k || x.t > segs[k - 1].t), '时间仍然严格升序');
    // ② 真实只丢了 95 秒：听到下一句为止，后面本来就有的话不再插一遍
    w = old(95, later);
    g = w.R.gaps(w.stores.sessions.get('s1'))[0];
    w.queue.push(o => ({ items: [{ s: '00:30', text: 'Something said while the network was down.' },
      ...later.slice(0, 2).map((en, k) => ({ s: Timeline.fmt(99 + k * 4), text: en }))] }));
    r = await w.R.run(w.stores.sessions.get('s1'), g);
    dur = (Buffer.from(w.log.calls[0].parts[0].inlineData.data, 'base64').length - 44) / BPS;
    assert.equal(dur, 105, '只听到下一句（395 秒）再多 6 秒，不按 120 秒硬听');
    assert.equal(r.added, 1, '空档后面已有的句子被重听到，不能再插一遍');
    segs = w.stores.sessions.get('s1').segments;
    assert.equal(segs.filter(x => x.en === later[0]).length, 1);
    // ③ 老空档是最后一句（后面没有句子）：按最长的算
    w = old(100, []);
    g = w.R.gaps(w.stores.sessions.get('s1'))[0];
    w.queue.push({ items: [{ s: '02:20', text: 'Heard near the very end of the possible range.' }] });
    r = await w.R.run(w.stores.sessions.get('s1'), g);
    assert.equal((Buffer.from(w.log.calls[0].parts[0].inlineData.data, 'base64').length - 44) / BPS, 160);
    assert.equal(r.added, 1);
    // 新数据（有 gapSecs）不算约数
    assert.equal(w.R.gaps({ segments: [{ id: 'x', t: 1, gap: true, gapSecs: 120, en: '[About 2 分钟 here…]' }] })[0].approx, undefined);
    console.log('OK run 老录音的「N 分钟」空档：按下一句定范围，长的不漏尾巴，短的不重复插入');
  }

  {
    /* 请求挂住不回：3 分钟后自己停下，报中文原因，转写不动；外面点了停止也立刻脱身 */
    const w = setup();
    const before = plain(w.stores.sessions.get('s1'));
    let seenSignal = null;
    w.queue.push(o => { seenSignal = o.signal; return new Promise(() => {}); });
    const p = w.R.run(lesson(), gapOf(w));
    assert.equal(w.R.busy('s1'), true); assert.equal(w.R.busy('other'), false);
    for (let k = 0; k < 50 && !w.timers.list.length; k++) await new Promise(r => setImmediate(r));
    assert.equal(w.timers.list.length, 1); assert.equal(w.timers.list[0].ms, 180000);
    w.timers.fire();
    const e1 = await p.then(() => null, e => e);
    assert.ok(e1 && /等了 3 分钟/.test(e1.message) && /再点一次/.test(e1.message), e1 && e1.message);
    assert.ok(seenSignal && seenSignal.aborted, '超时后要把请求掐掉');
    assert.deepEqual(plain(w.stores.sessions.get('s1')), before);
    assert.equal(w.R.running(), false); assert.equal(w.R.busy('s1'), false);
    // 外面取消
    const ctl = new AbortController();
    w.queue.push(() => new Promise(() => {}));
    const p2 = w.R.run(lesson(), gapOf(w), { signal: ctl.signal });
    for (let k = 0; k < 50 && !w.timers.list.length; k++) await new Promise(r => setImmediate(r));
    ctl.abort();
    const e2 = await p2.then(() => null, e => e);
    assert.equal(e2 && e2.name, 'AbortError');
    assert.equal(w.timers.list.length, 0, '结束后看门狗要清掉');
    assert.deepEqual(plain(w.stores.sessions.get('s1')), before);
    console.log('OK run 请求挂住：3 分钟超时 / 点停止都能脱身，转写不动');
  }

  {
    /* 这段录音正在接着录：不补（录音那边会整组存句子，写了也被冲掉） */
    const w = setup();
    const before = plain(w.stores.sessions.get('s1'));
    w.box.State.live = { record: { id: 's1' } };
    const e1 = await w.R.run(lesson(), gapOf(w)).then(() => null, e => e);
    assert.ok(e1 && /正在接着录/.test(e1.message)); assert.equal(w.log.calls.length, 0);
    // 重听期间才开始接着录：结果不写
    w.box.State.live = null;
    w.queue.push(() => { w.box.State.live = { record: { id: 's1' } }; return { items: [{ s: '00:10', text: 'Heard while the class resumed recording.' }] }; });
    const e2 = await w.R.run(lesson(), gapOf(w)).then(() => null, e => e);
    assert.ok(e2 && /又接着录了/.test(e2.message) && /转写没有改动/.test(e2.message));
    assert.deepEqual(plain(w.stores.sessions.get('s1')), before); assert.equal(w.log.writes, 0);
    console.log('OK run 正在接着录的录音不补、不写库');
  }

  // iPad 老系统不认正则 lookbehind，整份脚本会解析失败
  assert.ok(!/\(\?<[=!]/.test(source), 'retranscribe.js 里不许用正则 lookbehind');
  assert.ok(!/AIza[0-9A-Za-z_-]{10,}|sk-[0-9A-Za-z]{16,}/.test(source), '代码里不能有 API key');
  console.log('全部通过');
})().catch(e => { console.error(e); process.exit(1); });
