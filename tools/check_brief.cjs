/* 仅使用 Node 自带模块和假数据：假的 Settings / DB / AI / Jobs / document / navigator，不联网、不需要 API key。
   验证 brief.js：整理 AI 返回的脏数据、给 AI 的转写截短与抽样、过期判断、卡片 HTML 各状态与转义、生成流程。
   不衡量真实模型整理得好不好。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const timelineSrc = read('timeline.js'), briefSrc = read('brief.js');
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
const clone = x => JSON.parse(JSON.stringify(x));

assert.ok(!/\(\?<[=!]/.test(briefSrc), 'brief.js 里不能有正则 lookbehind（老 iPadOS 解析不了）');
assert.ok(!/sk-[A-Za-z0-9]{8,}/.test(briefSrc), 'brief.js 里不能有 key');

/* ---------- 假环境 ---------- */
function makeEnv(over = {}) {
  const env = {
    settings: { deepseekKey: 'test-key-not-real', autoBrief: true },
    store: { sessions: new Map(), courses: new Map() },
    calls: [], asked: [], patches: [], events: [], jobs: [],
    reply: () => '{}',
  };
  const sandbox = {
    console,
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    Settings: { load: () => env.settings },
    DB: {
      get: async (store, id) => { const r = env.store[store].get(id); return r ? clone(r) : undefined; },
      patch: async (store, id, fn) => {
        const cur = env.store[store].get(id);
        if (!cur) return null;
        const next = clone(cur);
        if (fn(next) === false) return next;
        env.store[store].set(id, next); env.patches.push({ store, id });
        return next;
      },
      put: async () => { throw new Error('不许用 DB.put 整条覆盖'); },
    },
    AI: {
      parseJSON(text) {
        const t = String(text).replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
        try { return JSON.parse(t); } catch (e) {}
        const a = t.indexOf('{'), b = t.lastIndexOf('}');
        if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e) {} }
        throw new Error('AI 返回的格式不对，再点一次重新生成。');
      },
      // 分流：真的在 ai.js（textAI / write）。这里记下给 Claude 的那份材料，请求照样走下面的假 deepseekStream
      textAI: (s = env.settings) => (s.textProvider === 'claude' && s.claudeKey ? { id: 'claude', label: 'Claude', ready: true, need: '' } : { id: 'deepseek', label: 'DeepSeek', ready: !!String(s.deepseekKey || '').trim(), need: String(s.deepseekKey || '').trim() ? '' : s.claudeKey ? '先去设置里把「文字 AI 用哪家」换成 Claude' : '先去设置里填 DeepSeek key' }),
      write(id, params, ds) { env.asked.push({ id, params: typeof params === 'function' ? params() : params }); return this.deepseekStream(ds); },
      deepseekStream: async opts => {
        env.calls.push(opts);
        const out = await env.reply(opts, env.calls.length);
        if (opts.onText) { opts.onText(out.slice(0, Math.ceil(out.length / 2))); opts.onText(out); }
        return out;
      },
    },
    Jobs: {
      start(id, label) {
        const j = { id, label, phases: [], lens: [], done: 0 };
        env.jobs.push(j);
        const api = { phase(l, lo, hi, o) { j.phases.push({ l, lo, hi, o }); return api; }, len(n) { j.lens.push(n); return api; }, sub() { return api; }, think(t, l) { (j.thinks = j.thinks || []).push([t, l]); return api; }, done() { j.done++; return api; } };
        return api;
      },
    },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init && init.detail; } },
    document: { dispatchEvent: e => { env.events.push({ type: e.type, detail: e.detail, running: env.Brief.running(e.detail.id) }); return true; } },
    navigator: { onLine: true },
    ...over,
  };
  for (const k of Object.keys(sandbox)) if (sandbox[k] === undefined) delete sandbox[k];
  const out = vm.runInNewContext(timelineSrc + '\n' + briefSrc + '\n({ Timeline, Brief })', sandbox);
  env.Brief = out.Brief; env.Timeline = out.Timeline; env.sandbox = sandbox;
  return env;
}
const rejects = async (p, re) => { let err = null; try { await p; } catch (e) { err = e; } assert.ok(err, '应该失败'); assert.match(String(err.message), re); return err; };

/* ---------- 假录音 ---------- */
function makeSession(n = 40, over = {}) {
  const segments = [];
  for (let i = 0; i < n; i++) segments.push({ id: 'g' + i, t: i * 30, en: `Sentence number ${i} about opportunity cost and supply.`, zh: '', status: 'done' });
  return { id: 'ses1', title: 'Week 3 Lecture', courseId: 'c1', duration: n * 30, segments, highlights: [], confused: [], ...over };
}
const course = { id: 'c1', name: 'Microeconomics' };
const goodRaw = () => ({
  tldr: '这节课讲了机会成本 (opportunity cost) 和供给曲线。',
  chapters: [{ t: '0:00', title: '回顾上节课内容', gist: '复习需求曲线' }, { t: '5:00', title: '机会成本的定义', gist: '放弃的最好选择' }, { t: '12:30', title: '供给曲线怎么画', gist: '价格和数量的关系' }],
  points: [{ t: '12:30', text: '供给曲线向右上倾斜' }, { t: '5:00', text: '机会成本不是花掉的钱' }],
  todos: [{ t: '18:00', kind: '作业', text: '周五前交第 3 章练习' }],
  terms: [{ en: 'opportunity cost', zh: '机会成本', note: '放弃的最好选择的价值' }],
  questions: ['机会成本和会计成本差在哪？', '供给曲线为什么向上？', '第 3 章练习要注意什么？'],
});

(async () => {
  const base = makeEnv();
  const { Brief } = base;

  /* ---------- 加载时不碰别的文件 ---------- */
  vm.runInNewContext(timelineSrc + '\n' + briefSrc + '\nBrief', {});   // 没有 Settings / DB / AI / Jobs / document / esc 也能加载
  const bare = makeEnv({ esc: undefined, Jobs: undefined, document: undefined, navigator: undefined, CustomEvent: undefined });
  assert.equal(bare.Brief.html(makeSession(5)), '');
  assert.match(bare.Brief.html(makeSession(40, { title: '<b>' })), /id="bf-go"/, '没有 esc 时用自带的转义');
  console.log('OK 加载时不引用 app.js / study.js 的东西');

  /* ---------- usable / stale / auto ---------- */
  assert.equal(Brief.MIN_SEGS, 12); assert.equal(Brief.MIN_SECS, 180);
  assert.equal(Brief.usable(makeSession(12)), true);
  assert.equal(Brief.usable(makeSession(11)), false);
  assert.equal(Brief.usable(null), false); assert.equal(Brief.usable({}), false); assert.equal(Brief.usable({ segments: null }), false);
  let s = makeSession(12);
  s.segments[3].gap = true;
  assert.equal(Brief.usable(s), false, '空档句不算');
  s = makeSession(12); s.segments[3].en = '   ';
  assert.equal(Brief.usable(s), false, '空句不算');

  s = makeSession(40);
  assert.equal(Brief.stale(s), false, '没有速览谈不上过期');
  s.brief = { v: 1, segs: 40, dur: 1200, tldr: 'x', chapters: [], points: [], todos: [], terms: [], questions: [] };
  assert.equal(Brief.stale(s), false);
  s.segments.push(...makeSession(7).segments);
  assert.equal(Brief.stale(s), false, '多 7 句不算');
  s.segments.push(makeSession(1).segments[0]);
  assert.equal(Brief.stale(s), true, '多 8 句算');
  s = makeSession(40, { brief: { segs: 40, dur: 1200 } });
  s.duration = 1259; assert.equal(Brief.stale(s), false);
  s.duration = 1260; assert.equal(Brief.stale(s), true, '长了 60 秒算');
  s = makeSession(40, { brief: { segs: 40, dur: 1200 } });
  for (let i = 0; i < 9; i++) s.segments.push({ t: 2000 + i, gap: true, en: '[gap]' });
  assert.equal(Brief.stale(s), false, '多出来的空档句不算');
  assert.equal(Brief.stale(null), false);

  const autoOf = (ses, settings, nav) => { const e = makeEnv({ navigator: nav === undefined ? { onLine: true } : nav }); Object.assign(e.settings, settings); return e.Brief.auto(ses); };
  assert.equal(autoOf(makeSession(40), {}), true);
  assert.equal(autoOf(makeSession(40), { autoBrief: undefined }), true, '老设置里没有 autoBrief：默认开');
  assert.equal(autoOf(makeSession(40), { autoBrief: false }), false);
  assert.equal(autoOf(makeSession(40), { deepseekKey: '' }), false);
  assert.equal(autoOf(makeSession(40), { deepseekKey: '   ' }), false);
  assert.equal(autoOf(makeSession(11), {}), false, '句子太少');
  assert.equal(autoOf(makeSession(40, { duration: 179 }), {}), false, '不到 3 分钟');
  assert.equal(autoOf(makeSession(40, { duration: 180 }), {}), true);
  assert.equal(autoOf(makeSession(40, { brief: { tldr: 'x' } }), {}), false, '已经有速览');
  assert.equal(autoOf(makeSession(40), {}, { onLine: false }), false, '断网');
  assert.equal(autoOf(makeSession(40), {}, {}), true, 'navigator.onLine 没有值时不拦');
  assert.equal(autoOf(null, {}), false);
  console.log('OK usable / stale / auto');

  /* ---------- want / wanted ---------- */
  assert.equal(Brief.wanted('a'), false);
  Brief.want('a');
  assert.equal(Brief.wanted('b'), false);
  assert.equal(Brief.wanted('a'), true);
  assert.equal(Brief.wanted('a'), false, '读到即清');
  console.log('OK want / wanted 是一次性的');

  /* ---------- transcript ---------- */
  s = makeSession(4);
  s.segments[1].important = true; s.segments[2].starred = true; s.segments[2].confused = true;
  s.segments.splice(3, 0, { t: 80, gap: true, en: '[About 37 秒 here were not transcribed because the network was down.]', zh: '…' });
  s.segments.push({ t: 200, en: '  ' }, null, { t: 210, en: 'multi\nline   text' });
  let tr = Brief.transcript(s);
  same(tr.text.split('\n'), [
    '[0:00] Sentence number 0 about opportunity cost and supply.',
    '[0:30]【老师强调】 Sentence number 1 about opportunity cost and supply.',
    '[1:00]【学生标记重点】【学生没听懂】 Sentence number 2 about opportunity cost and supply.',
    '[1:20]（这里有一段因为断网没有转写）',
    '[1:30] Sentence number 3 about opportunity cost and supply.',
    '[3:30] multi line text',
  ]);
  assert.equal(tr.sampled, false);
  same(Brief.transcript({}), { text: '', sampled: false });
  same(Brief.transcript(null), { text: '', sampled: false });

  // 只靠截短就够：不抽样
  s = makeSession(20);
  for (const g of s.segments) g.en = 'word '.repeat(100).trim();   // 499 字
  tr = Brief.transcript(s, 5000);
  assert.equal(tr.sampled, false, '截到 160 字就放得下');
  assert.equal(tr.text.split('\n').length, 20);
  assert.ok(tr.text.length <= 5000);
  assert.ok(tr.text.split('\n').every(l => l.replace(/^\[[\d:]+\] /, '').length === 160), '每句截到 160 字');
  assert.ok(tr.text.split('\n')[0].endsWith('…'));

  // 截短还不够：隔句抽样，带标记的全留，时间轴覆盖到最后
  s = makeSession(600);
  for (const g of s.segments) g.en = 'word '.repeat(100).trim();
  const marked = [7, 101, 333, 598];
  s.segments[7].important = true; s.segments[101].starred = true; s.segments[333].confused = true; s.segments[598].important = true;
  s.segments[250] = { t: 250 * 30, gap: true, en: '[gap]' };
  s.micLost = [{ t: 400 * 30 + 5, secs: 35 }];
  tr = Brief.transcript(s, 20000);
  assert.equal(tr.sampled, true);
  assert.ok(tr.text.length <= 20000, '抽样后不超预算：' + tr.text.length);
  let lines = tr.text.split('\n');
  assert.ok(lines.length < 600 && lines.length > 60, '抽样后还剩 ' + lines.length + ' 行');
  for (const i of marked) assert.ok(lines.some(l => l.startsWith(`[${base.Timeline.fmt(i * 30)}]【`)), '带标记的第 ' + i + ' 句被抽掉了');
  assert.ok(lines.some(l => l === `[${base.Timeline.fmt(250 * 30)}]（这里有一段因为断网没有转写）`), '空档句要留着');
  assert.ok(lines.some(l => l === `[${base.Timeline.fmt(400 * 30 + 5)}]（这里有一段没收到声音，没有录到）`), '没收到声音的时段也写进去');
  assert.ok(lines[0].startsWith('[0:00]'), '从头开始');
  assert.ok(lines[lines.length - 1].startsWith(`[${base.Timeline.fmt(599 * 30)}]`), '时间轴要覆盖到最后一句');
  const ts = lines.map(l => base.Timeline.parse(l.slice(0, l.indexOf(']') + 1)));
  assert.ok(ts.every((t, i) => !i || t >= ts[i - 1]), '抽样后时间仍然升序');
  const gaps = ts.slice(1).map((t, i) => t - ts[i]);
  assert.ok(Math.max(...gaps) <= 30 * 20, '抽样是均匀的，不是只留开头');

  // 标记句自己就超预算：也不能超、也不能抛错
  s = makeSession(400);
  for (const g of s.segments) { g.en = 'word '.repeat(100).trim(); g.important = true; }
  tr = Brief.transcript(s, 6000);
  assert.equal(tr.sampled, true);
  assert.ok(tr.text.length <= 6000, '全是标记句时也不超预算：' + tr.text.length);
  lines = tr.text.split('\n');
  assert.ok(lines.length >= 2 && lines[lines.length - 1].startsWith(`[${base.Timeline.fmt(399 * 30)}]`));
  console.log('OK transcript：格式、截短、抽样保留标记句并覆盖到最后');

  /* ---------- prompt ---------- */
  s = makeSession(40, { highlights: [{ t: 750, near: 'x' }, { t: 60 }], confused: [{ t: 300 }] });
  let p = Brief.prompt(s, course);
  assert.match(p.system, /课后速览/); assert.match(p.system, /只输出 JSON/);
  assert.ok(p.user.startsWith('课程：Microeconomics\n录音：Week 3 Lecture · 时长 20:00 · 40 句\n学生课堂上按过的标记：重点 1:00、12:30；没听懂 5:00\n\n转写：\n[0:00] Sentence number 0'), p.user.slice(0, 200));
  assert.ok(p.user.includes('"tldr"') && p.user.includes('"chapters"') && p.user.includes('"points"') && p.user.includes('"todos"') && p.user.includes('"terms"') && p.user.includes('"questions"'));
  assert.ok(p.user.includes('最多 4 段'), '20 分钟 → maxN = 4');
  assert.ok(p.user.includes('作业 / 考试 / 截止 / 通知'));
  assert.ok(!p.user.includes('隔句抽样'));
  assert.ok(!/test-key-not-real/.test(p.user + p.system), '提示词里不能带 key');
  p = Brief.prompt(makeSession(40, { duration: 3000 }), null);
  assert.ok(p.user.startsWith('课程：（未归课程）\n录音：Week 3 Lecture · 时长 50:00 · 40 句\n\n转写：\n'), '没有标记就不写那一行');
  assert.ok(p.user.includes('最多 10 段'));
  assert.ok(Brief.prompt(makeSession(40, { duration: 36000 }), course).user.includes('最多 24 段'));
  s = makeSession(40, { highlights: Array.from({ length: 50 }, (_, i) => ({ t: i * 10 })) });
  assert.equal(Brief.prompt(s, course).user.split('\n')[2].split('、').length, 30, '标记最多列 30 个');
  s = makeSession(40); s.segments[4].starred = true; s.segments[6].confused = true; delete s.highlights; delete s.confused;
  assert.equal(Brief.prompt(s, course).user.split('\n')[2], '学生课堂上按过的标记：重点 2:00；没听懂 3:00', '没有标记数组时看句子上的记号');
  s = makeSession(600); for (const g of s.segments) g.en = 'word '.repeat(100).trim();
  p = Brief.prompt(s, course, 20000);
  assert.ok(p.user.includes('（这节课很长，下面的转写是隔句抽样的，句子之间可能不连贯）\n\n转写：'));
  // 录音日期和星期：给模型推算「下周五交」用；没有开始时间的老数据不写这一行
  s = makeSession(40, { startedAt: new Date(2026, 11, 16, 10, 5).getTime(), highlights: [{ t: 60 }] });
  p = Brief.prompt(s, course);
  assert.ok(p.user.startsWith('课程：Microeconomics\n录音：Week 3 Lecture · 时长 20:00 · 40 句\n录音日期：2026-12-16（星期三）\n学生课堂上按过的标记：重点 1:00\n\n转写：\n'), p.user.slice(0, 200));
  assert.ok(!Brief.prompt(makeSession(40), course).user.includes('\n录音日期：'), '没有 startedAt 就不写日期');
  assert.ok(!Brief.prompt(makeSession(40, { startedAt: 'abc' }), course).user.includes('\n录音日期：'), '开始时间不是时间也不写');
  assert.ok(/截止时间照抄老师原话/.test(p.user) && /按上面的录音日期推出具体日期/.test(p.user) && /推不出就不写/.test(p.user), 'todos 的截止时间规则');
  console.log('OK prompt：骨架、标记、抽样提示、段数上限、录音日期和截止时间规则');

  /* ---------- normalize ---------- */
  s = makeSession(40);   // 句子在 0, 30, …, 1170 秒
  const t0 = Date.now();
  let b = Brief.normalize(goodRaw(), s);
  assert.equal(b.v, 1); assert.ok(b.at >= t0 && b.at <= Date.now()); assert.equal(b.segs, 40); assert.equal(b.dur, 1200);
  same(b.chapters, [{ t: 0, title: '回顾上节课内容', gist: '复习需求曲线' }, { t: 300, title: '机会成本的定义', gist: '放弃的最好选择' }, { t: 750, title: '供给曲线怎么画', gist: '价格和数量的关系' }]);
  same(b.points, [{ t: 300, text: '机会成本不是花掉的钱' }, { t: 750, text: '供给曲线向右上倾斜' }]);
  same(b.todos, [{ kind: '作业', text: '周五前交第 3 章练习', t: 1080 }]);
  same(b.terms, [{ en: 'opportunity cost', zh: '机会成本', note: '放弃的最好选择的价值' }]);
  assert.equal(b.questions.length, 3);
  same(Object.keys(b), ['v', 'at', 'segs', 'dur', 'tldr', 'chapters', 'points', 'todos', 'terms', 'questions']);

  // 完全没法用
  for (const junk of [null, undefined, 0, 42, '', 'not json', '{"tldr":', [], [goodRaw()], {}, { foo: 1 }, { tldr: '', chapters: [], points: [] }, { tldr: '   ', chapters: 'x', points: 7 }, { tldr: { a: 1 } }, { brief: null }, { data: [] }])
    assert.equal(Brief.normalize(junk, s), null, '应该是 null：' + JSON.stringify(junk));
  for (const ses of [null, undefined, {}, { segments: 'x' }]) assert.doesNotThrow(() => Brief.normalize(goodRaw(), ses));
  same(Brief.normalize(goodRaw(), null).chapters, [], '没有句子可吸：章节全丢');
  assert.equal(Brief.normalize({ tldr: 'x' }, null).segs, 0);
  // 自己引用自己、getter 抛错都不许让它抛异常
  const loop = { tldr: 'x' }; loop.chapters = [loop]; loop.points = [{ get t() { throw new Error('boom'); } }];
  assert.doesNotThrow(() => Brief.normalize(loop, s));

  // 多包一层 / 传的是字符串
  assert.equal(Brief.normalize({ brief: goodRaw() }, s).chapters.length, 3);
  assert.equal(Brief.normalize({ data: goodRaw() }, s).points.length, 2);
  assert.equal(Brief.normalize({ data: { brief: goodRaw() } }, s).points.length, 2);
  assert.equal(Brief.normalize({ whatever: goodRaw() }, s).points.length, 2);
  assert.equal(Brief.normalize(JSON.stringify(goodRaw()), s).chapters.length, 3);
  assert.equal(Brief.normalize('```json\n' + JSON.stringify(goodRaw()) + '\n```', s).chapters.length, 3);
  assert.equal(Brief.normalize({ summary: '只有总结' }, s).tldr, '只有总结');

  // 只有 tldr 也能用；字段缺了给空数组
  b = Brief.normalize({ tldr: '  只有\n总结  ' }, s);
  same([b.tldr, b.chapters, b.points, b.todos, b.terms, b.questions], ['只有 总结', [], [], [], [], []]);

  // 时间的各种写法；吸不上的丢掉
  b = Brief.normalize({ tldr: 'x', points: [
    { t: 750, text: '数字秒' }, { t: '750', text: '字符串秒' }, { t: '[12:31]', text: '带括号，吸到最近一句' }, { t: '12:44 左右', text: '带别的字' },
    { t: '0:12:30', text: '时分秒' }, { t: '99:00', text: '比最后一句晚太多' }, { t: 'abc', text: '认不出' }, { text: '没有时间' }, { t: null, text: 'null' },
    { t: -5, text: '负数' }, { t: '19:59', text: '比最后一句晚一点，吸到最后' }, '6:00 写成一句话的', 'no time here', 7, null,
  ] }, s);
  same(b.points, [{ t: 360, text: '写成一句话的' }, { t: 750, text: '数字秒' }, { t: 750, text: '字符串秒' }, { t: 750, text: '带括号，吸到最近一句' }, { t: 750, text: '带别的字' }, { t: 750, text: '时分秒' }, { t: 1170, text: '比最后一句晚一点，吸到最后' }]);
  // 空档句不参与吸附
  const sg = makeSession(40); sg.segments.splice(10, 0, { t: 299, gap: true, en: '[gap]' });
  same(Brief.normalize({ tldr: 'x', points: [{ t: '4:59', text: 'p' }] }, sg).points, [{ t: 300, text: 'p' }]);

  // chapters：升序、相同时间留第一个、第一段强制 0、不足 2 段清空、最多 24 段、截断
  b = Brief.normalize({ tldr: 'x', chapters: [
    { t: '10:00', title: '第三段' }, { t: '1:00', title: '第一段', gist: 'g' }, { t: '5:00', title: '第二段' }, { t: '5:10', title: '吸到同一句，丢掉' },
    { t: '99:00', title: '吸不上' }, { t: '2:00', title: '   ' }, { title: '没时间' }, 'x', null, { t: '15:00', title: '字'.repeat(50), gist: '句'.repeat(100) },
  ] }, s);
  same(b.chapters.map(c => [c.t, c.title.length > 10 ? c.title.length : c.title]), [[0, '第一段'], [300, '第二段'], [600, '第三段'], [900, 30]]);
  assert.equal(b.chapters[3].gist.length, 80); assert.ok(b.chapters[3].title.endsWith('…'));
  assert.equal(b.chapters[1].gist, '', '没有 gist 给空串');
  same(Brief.normalize({ tldr: 'x', chapters: [{ t: '5:00', title: '只有一段' }] }, s).chapters, [], '不足 2 段');
  same(Brief.normalize({ tldr: 'x', chapters: [{ t: '5:00', title: 'a' }, { t: '5:01', title: 'b' }] }, s).chapters, [], '去重后不足 2 段');
  assert.equal(Brief.normalize({ tldr: '', points: [], chapters: [{ t: '5:00', title: '只有一段' }] }, s), null, '章节清空后什么都没有');
  b = Brief.normalize({ tldr: 'x', chapters: Array.from({ length: 40 }, (_, i) => ({ t: i * 30, title: '段' + i })) }, s);
  assert.equal(b.chapters.length, 24); assert.equal(b.chapters[23].t, 690);
  same(Brief.normalize({ chapters: [{ t: 0, title: 'a' }, { t: 300, title: 'b' }] }, s).tldr, '', '没有 tldr 但有章节：能用');

  // points：最多 12、截断、去重
  b = Brief.normalize({ tldr: 'x', points: [{ t: 0, text: '重复' }, { t: 30, text: '重复' }, { t: 60, text: '字'.repeat(300) }, { t: 90, text: '' }, ...Array.from({ length: 20 }, (_, i) => ({ t: 120 + i * 30, text: '要点' + i }))] }, s);
  assert.equal(b.points.length, 12); assert.equal(b.points.filter(x => x.text === '重复').length, 1); assert.equal(b.points[1].text.length, 140);

  // todos：kind 不认识 → 通知；时间吸不上不带 t；最多 8
  b = Brief.normalize({ tldr: 'x', todos: [
    { t: '18:00', kind: '考试', text: '期中考到第 5 章' }, { t: '99:00', kind: '截止', text: '周五交' }, { kind: 'homework', text: '看第 4 章' }, { t: 'x', text: '带计算器' },
    { kind: '作业', text: '' }, { kind: '作业', text: '周五交' }, '下节课带电脑', { t: 0, kind: ' 作业 ', text: '字'.repeat(400) },
  ] }, s);
  same(b.todos.slice(0, 5), [{ kind: '考试', text: '期中考到第 5 章', t: 1080 }, { kind: '截止', text: '周五交' }, { kind: '通知', text: '看第 4 章' }, { kind: '通知', text: '带计算器' }, { kind: '通知', text: '下节课带电脑' }]);
  same([b.todos[5].kind, b.todos[5].t, b.todos[5].text.length], ['作业', 0, 160]);
  assert.ok(!('t' in b.todos[1]) && !('t' in b.todos[2]));
  assert.equal(Brief.normalize({ tldr: 'x', todos: Array.from({ length: 20 }, (_, i) => ({ text: '事' + i })) }, s).todos.length, 8);

  // terms：en 不分大小写去重、空的丢掉、截断、最多 14
  b = Brief.normalize({ tldr: 'x', terms: [
    { en: 'Opportunity Cost', zh: '机会成本', note: 'n' }, { en: 'opportunity cost', zh: '重复' }, { en: '', zh: '没英文' }, { en: 'no zh' }, { en: 'supply', zh: '  ' }, 'x', null,
    { en: 'e'.repeat(100), zh: '中'.repeat(100), note: '注'.repeat(200) }, ...Array.from({ length: 20 }, (_, i) => ({ en: 'term' + i, zh: '术语' + i })),
  ] }, s);
  assert.equal(b.terms.length, 14);
  same(b.terms[0], { en: 'Opportunity Cost', zh: '机会成本', note: 'n' });
  same([b.terms[1].en.length, b.terms[1].zh.length, b.terms[1].note.length], [60, 40, 80]);
  same(b.terms[2], { en: 'term0', zh: '术语0', note: '' });

  // questions：最多 4、每个 ≤ 40 字、去重；tldr ≤ 300
  b = Brief.normalize({ tldr: '总'.repeat(500), questions: ['问题一', '问题一', ' 问题二 ', '', null, 5, { q: '对象里的问题' }, '问'.repeat(80), '问题五', '问题六'] }, s);
  same(b.questions.map(q => (q.length > 10 ? q.length : q)), ['问题一', '问题二', '5', '对象里的问题']);
  assert.equal(Brief.normalize({ tldr: 'x', questions: ['问'.repeat(80)] }, s).questions[0].length, 40);
  assert.equal(b.tldr.length, 300);
  // 类型全错
  b = Brief.normalize({ tldr: 123, chapters: {}, points: 'x', todos: 5, terms: null, questions: {} }, s);
  same([b.tldr, b.chapters, b.points, b.todos, b.terms, b.questions], ['123', [], [], [], [], []]);
  console.log('OK normalize：脏输入、时间吸附、各字段上限与去重');

  /* ---------- text ---------- */
  s = makeSession(40); s.brief = Brief.normalize(goodRaw(), s);
  s.brief.todos.push({ kind: '通知', text: '下节课带计算器' });
  assert.equal(Brief.text(s), [
    '总结：这节课讲了机会成本 (opportunity cost) 和供给曲线。',
    '分段：\n[0:00] 回顾上节课内容：复习需求曲线\n[5:00] 机会成本的定义：放弃的最好选择\n[12:30] 供给曲线怎么画：价格和数量的关系',
    '重点：\n- [5:00] 机会成本不是花掉的钱\n- [12:30] 供给曲线向右上倾斜',
    '老师交代的事：\n- （作业）[18:00] 周五前交第 3 章练习\n- （通知）下节课带计算器',
    '术语：\n- opportunity cost：机会成本（放弃的最好选择的价值）',
  ].join('\n\n'));
  assert.equal(Brief.text(makeSession(40)), ''); assert.equal(Brief.text(null), ''); assert.equal(Brief.text({ brief: 'x' }), '');
  assert.equal(Brief.text({ brief: { tldr: '只有总结' } }), '总结：只有总结', '老数据缺字段也不报错');
  console.log('OK text：写成给 AI 看的文字');

  /* ---------- html ---------- */
  const count = (h, re) => (h.match(re) || []).length;
  assert.equal(Brief.html(makeSession(11)), '', '录音太短不出卡片');
  assert.equal(Brief.html(null), ''); assert.equal(Brief.html(undefined, { busy: true }), '');
  // 还没有
  let h = Brief.html(makeSession(40));
  assert.ok(h.startsWith('<section class="card pad brief" id="s-brief">') && h.endsWith('</section>'));
  assert.match(h, /<div class="brief-empty">/); assert.match(h, /<button class="btn primary" id="bf-go">整理速览<\/button>/);
  assert.ok(!/brief-error|brief-busy|brief-head|bf-redo/.test(h));
  // 没填 key
  const nokey = makeEnv(); nokey.settings.deepseekKey = '';
  h = nokey.Brief.html(makeSession(40));
  assert.match(h, /<a class="btn" href="#settings~ai">先去设置填 DeepSeek key<\/a>/); assert.ok(!/bf-go/.test(h));
  // Claude 的 key 填好了但没换过去：说清楚要去换；换过去以后能用，花费写美元
  nokey.settings.claudeKey = 'test-key-not-real'; assert.match(nokey.Brief.html(makeSession(40)), /去设置里选好 AI/);
  nokey.settings.textProvider = 'claude'; h = nokey.Brief.html(makeSession(40)); assert.match(h, /id="bf-go"/); assert.match(h, /约花 0\.1 到 0\.2 美元/);
  // 两家都没 key：说差什么，不报价；整理中说的时间看现在用哪家
  nokey.settings.claudeKey = ''; h = nokey.Brief.html(makeSession(40)); assert.ok(!/约花/.test(h) && h.includes(nokey.sandbox.AI.textAI().need), h);
  nokey.settings.claudeKey = 'test-key-not-real'; assert.match(nokey.Brief.html(makeSession(40), { busy: true }), /一般一两分钟/); assert.match(Brief.html(makeSession(40), { busy: true }), /一般十几秒/);
  // 出错（还没有速览）
  h = Brief.html(makeSession(40), { error: '连不上 <DeepSeek> & "网络"' });
  assert.match(h, /brief-empty/); assert.match(h, /id="bf-go"/);
  assert.ok(h.includes('<div class="brief-error">没整理成：连不上 &lt;DeepSeek&gt; &amp; &quot;网络&quot;</div>'));
  // 正在整理（还没有速览）
  h = Brief.html(makeSession(40), { busy: true });
  assert.ok(h.includes('<div class="brief-busy"><div data-job-slot="brief:ses1"></div><span class="hint">正在整理这节课的速览'));
  assert.ok(!/bf-go|brief-empty/.test(h), '整理中不再出「整理速览」按钮');
  h = Brief.html(makeSession(40, { id: 'a"><img src=x>' }), { busy: true });
  assert.ok(!h.includes('<img') && h.includes('data-job-slot="brief:a&quot;&gt;&lt;img src=x&gt;"'), 'id 也要转义');

  // 有速览
  s = makeSession(40); s.brief = Brief.normalize(goodRaw(), s);
  h = Brief.html(s);
  assert.match(h, /<b class="brief-title">课后速览<\/b><span class="hint brief-meta">AI 整理 · 以转写原文为准<\/span><span class="grow"><\/span>/);
  assert.match(h, /<button class="btn small ghost" id="bf-redo">重新整理<\/button>/);
  assert.match(h, /<button class="btn small ghost" id="bf-fold" aria-expanded="true">收起<\/button>/);
  assert.ok(h.includes('<p class="brief-tldr">这节课讲了机会成本 (opportunity cost) 和供给曲线。</p>'));
  assert.ok(h.includes('<ol class="brief-chapters"><li><button type="button" class="tref" data-t="0">0:00</button><div><b>回顾上节课内容</b><span>复习需求曲线</span></div></li>'));
  assert.ok(h.includes('<ul class="brief-points"><li><button type="button" class="tref" data-t="300">5:00</button><span>机会成本不是花掉的钱</span></li>'));
  assert.ok(h.includes('<h3>老师交代的事<button type="button" class="brief-mini" id="bf-copy-todos">复制</button></h3>') && h.includes('<ul class="brief-todos"><li><i class="brief-kind" data-kind="作业">作业</i><span>周五前交第 3 章练习</span><button type="button" class="tref" data-t="1080">18:00</button></li></ul>'));
  assert.ok(h.includes('<div class="brief-terms"><h3>术语<button type="button" class="brief-mini" id="bf-terms-save">加进这门课的专业词</button></h3><div class="chips"><span class="brief-term"><button class="chip" data-q="opportunity cost"'));
  assert.ok(/<em class="brief-note">[^<]+<\/em><\/span>/.test(h), '术语的一句话解释要直接看得到（iPad 没有悬停）');
  { const lone = makeSession(40, { courseId: '' }); lone.brief = Brief.normalize(goodRaw(), lone);
    const hl = Brief.html(lone);
    assert.ok(hl.includes('<div class="brief-terms"><h3>术语</h3>') && !hl.includes('bf-terms-save'), '没归课程的录音没有「加进这门课的专业词」'); }
  assert.ok(h.includes('>opportunity cost <span>机会成本</span></button>'));
  assert.ok(h.includes('<div class="brief-ask"><span class="hint">接着问 AI：</span><button class="chip brief-q" data-ask="机会成本和会计成本差在哪？">机会成本和会计成本差在哪？</button>'));
  assert.equal(count(h, /class="tref"/g), 6); assert.equal(count(h, /class="chip brief-q"/g), 3);
  assert.equal(count(h, /<div class="brief-col">/g), 2); assert.equal(count(h, /<section/g), 1); assert.equal(count(h, /<\/section>/g), 1);
  assert.ok(!/brief-stale|brief-busy|brief-error|brief-empty|bf-go|undefined|null|NaN/.test(h));
  for (const tag of ['div', 'ol', 'ul', 'li', 'button', 'span', 'p', 'h3', 'b', 'i']) assert.equal(count(h, new RegExp('<' + tag + '[ >]', 'g')), count(h, new RegExp('</' + tag + '>', 'g')), '标签没配对：' + tag);
  // 空的块不输出
  const s2 = clone(s); s2.brief.todos = []; s2.brief.terms = []; s2.brief.questions = [];
  h = Brief.html(s2);
  assert.ok(!/老师交代的事|brief-todos|brief-terms|brief-ask/.test(h));
  const s3 = clone(s); s3.brief.todos = [{ kind: '怪东西', text: '没时间的事' }];
  h = Brief.html(s3);
  assert.ok(h.includes('<li><i class="brief-kind" data-kind="通知">通知</i><span>没时间的事</span></li>'), '没有 t 的 todo 不出时间按钮');
  h = Brief.html({ id: 'old', segments: [], brief: { tldr: '只有总结的老数据' } });
  assert.ok(h.includes('只有总结的老数据') && !/brief-grid|undefined/.test(h), '缺字段的速览也能画');
  // 过期
  const s4 = clone(s); s4.duration += 120;
  h = Brief.html(s4);
  assert.ok(h.includes('<div class="brief-stale">这节课的转写后来有新增（接着录了，或用录音补上了空档），速览还是之前的。<button class="btn small" id="bf-update">更新速览</button></div>'));
  assert.ok(h.indexOf('brief-stale') > h.indexOf('brief-head') && h.indexOf('brief-stale') < h.indexOf('brief-body'));
  // 重新整理中：旧速览照常显示 + 进度
  h = Brief.html(s4, { busy: true });
  assert.ok(h.includes('brief-tldr') && h.includes('data-job-slot="brief:ses1"') && h.includes('id="bf-redo" disabled>正在整理…</button>'));
  assert.ok(h.indexOf('brief-busy') > h.indexOf('brief-head') && h.indexOf('brief-busy') < h.indexOf('brief-body'), '进度要紧跟在标题行下面：卡片很长，放在最底下点了像没反应');
  assert.ok(h.includes('<button type="button" class="btn small" id="bf-stop">停止</button>'), '整理中要有「停止」');
  assert.ok(!h.includes('brief-stale'), '整理中不再催更新');
  // 重新整理失败：旧速览还在 + 错误行
  h = Brief.html(s, { error: '网络断了' });
  assert.ok(h.includes('brief-tldr') && h.includes('<div class="brief-error">没整理成：网络断了</div>') && !h.includes('brief-empty'));
  assert.ok(h.indexOf('brief-error') < h.indexOf('brief-body'), '报错也放在标题行下面');
  // 收起
  h = Brief.html(s, { folded: true });
  assert.ok(h.startsWith('<section class="card pad brief folded" id="s-brief">') && h.includes('id="bf-fold" aria-expanded="false">展开</button>'));
  // 转义：所有来自数据的文字
  const evil = '<script>alert(1)</script>"\'&';
  const s5 = makeSession(40, { title: evil });
  s5.brief = { v: 1, at: 1, segs: 40, dur: 1200, tldr: evil, chapters: [{ t: 0, title: evil, gist: evil }, { t: 300, title: 'b', gist: '' }], points: [{ t: 30, text: evil }],
    todos: [{ kind: evil, text: evil, t: 60 }], terms: [{ en: evil, zh: evil, note: evil }], questions: [evil] };
  for (const opts of [{}, { busy: true }, { error: evil }, { folded: true }]) {
    h = Brief.html(s5, opts);
    assert.ok(!/<script|<\/script/i.test(h), '没转义：' + JSON.stringify(opts));
    assert.ok(!/="[^"]*<[^"]*"/.test(h), '属性里有没转义的尖括号');
  }
  h = Brief.html(s5);
  // tldr 1 + 章节标题和一句话 2 + 要点 1 + 交代的事 1（kind 不认识，换成「通知」）+ 术语 5（data-q / data-note / 英文 / 中文 / 看得见的解释）+ 问题 2
  assert.equal(count(h, /&lt;script&gt;alert\(1\)&lt;\/script&gt;&quot;&#39;&amp;/g), 12);
  assert.ok(Brief.html(makeSession(40, { title: evil }), { error: evil }).includes('没整理成：&lt;script&gt;'));
  console.log('OK html：还没有 / 没 key / 出错 / 整理中 / 有速览 / 过期 / 收起，全部转义');

  /* ---------- todosText / newTerms ---------- */
  s = makeSession(40, { startedAt: new Date(2026, 11, 16, 10, 5).getTime() }); s.brief = Brief.normalize(goodRaw(), s);
  s.brief.todos.push({ kind: '考试', text: '期中考第 1–4 章' }, { kind: '乱写的', text: '下节课带计算器', t: 60 }, { kind: '作业', text: '   ' });
  assert.equal(Brief.todosText(s, course),
    'Microeconomics · Week 3 Lecture · 2026-12-16（星期三）的课\n老师交代的事：\n- 【作业】周五前交第 3 章练习（录音 18:00）\n- 【考试】期中考第 1–4 章\n- 【通知】下节课带计算器（录音 1:00）');
  delete s.startedAt;
  assert.ok(Brief.todosText(s, null).startsWith('Week 3 Lecture\n老师交代的事：\n- 【作业】'), '没有课程、没有日期时不留空位');
  assert.equal(Brief.todosText(makeSession(40), course), '', '没有速览 → 空');
  s.brief.todos = []; assert.equal(Brief.todosText(s, course), '', '没有交代的事 → 空');

  s = makeSession(40); s.brief = Brief.normalize(goodRaw(), s);
  s.brief.terms = [{ en: 'opportunity cost', zh: '机会成本' }, { en: 'Sunk  Cost', zh: '沉没成本' }, { en: 'supply, demand', zh: '供需' }, { en: '机会', zh: '机会' },
    { en: 'OPPORTUNITY COST', zh: '重复' }, { en: 'x'.repeat(61), zh: '太长' }, { en: 'marginal utility', zh: '边际效用' }, null];
  assert.deepEqual(Array.from(Brief.newTerms(s, { glossary: ['Sunk cost', ' GST '] })), ['opportunity cost', 'marginal utility'], '已经有的（不分大小写和空格）、带逗号的、不是英文的、太长的、重复的都不要');
  assert.deepEqual(Array.from(Brief.newTerms(s, null)), ['opportunity cost', 'Sunk Cost', 'marginal utility'], '课程还没有专业词');
  assert.deepEqual(Array.from(Brief.newTerms(makeSession(40), { glossary: [] })), [], '没有速览 → 空');
  console.log('OK todosText：带课程名、日期和录音时间的纯文字；newTerms：只挑还没记过的英文术语');

  /* ---------- generate：成功 ---------- */
  const flush = () => new Promise(r => setTimeout(r, 0));
  let env = makeEnv();
  let stored = makeSession(40); stored.title = '库里的新标题';
  env.store.sessions.set('ses1', stored); env.store.courses.set('c1', course);
  env.reply = () => JSON.stringify(goodRaw());
  let page = makeSession(40); page.title = '页面上的旧标题';
  assert.equal(env.Brief.running('ses1'), false);
  let pr = env.Brief.generate(page, course);
  assert.equal(env.Brief.running('ses1'), true);
  assert.equal(env.calls.length, 0, '登记完才开跑');
  b = await pr;
  assert.equal(env.Brief.running('ses1'), false);
  assert.equal(env.calls.length, 1);
  let call = env.calls[0];
  same([call.json, call.thinking, call.maxTokens, call.purpose], [true, false, 8000, 'brief']);
  assert.equal(typeof call.onAlive, 'function'); assert.equal(typeof call.onFinish, 'function');
  assert.ok(call.user.includes('库里的新标题') && !call.user.includes('页面上的旧标题'), '用库里最新的记录');
  assert.ok(call.user.includes('课程：Microeconomics'));
  assert.equal(typeof call.onText, 'function');
  assert.equal(b.chapters.length, 3);
  same(env.store.sessions.get('ses1').brief, b, '写进库');
  same(env.store.sessions.get('ses1').topics, [{ t: 0, title: '回顾上节课内容' }, { t: 300, title: '机会成本的定义' }, { t: 750, title: '供给曲线怎么画' }]);
  assert.equal(env.store.sessions.get('ses1').title, '库里的新标题', '只改自己的字段');
  same(env.patches, [{ store: 'sessions', id: 'ses1' }]);
  same(page.brief, b, '也写到传进来的对象上'); same(page.topics, env.store.sessions.get('ses1').topics);
  assert.equal(page.title, '页面上的旧标题');
  assert.equal(env.events.length, 1);
  same([env.events[0].type, env.events[0].detail.id, env.events[0].running], ['tkb-brief', 'ses1', false], '发事件时已经不算「正在生成」');
  same(env.events[0].detail.brief, b); assert.ok(!('error' in env.events[0].detail));
  same([env.jobs.length, env.jobs[0].id, env.jobs[0].label, env.jobs[0].done], [1, 'brief:ses1', '课后速览', 1]);
  same(env.jobs[0].phases, [{ l: '正在整理这节课的速览', lo: .05, hi: .95, o: { expectLen: 1800, expectSec: 20 } }]);
  same(env.jobs[0].lens, [Math.ceil(env.reply().length / 2), env.reply().length], 'onText 收到的是累计全文，进度按长度报');

  // 没传课程：自己按 courseId 查
  env = makeEnv(); env.store.sessions.set('ses1', makeSession(40)); env.store.courses.set('c1', course);
  env.reply = () => JSON.stringify(goodRaw());
  await env.Brief.generate(makeSession(40));
  assert.ok(env.calls[0].user.startsWith('课程：Microeconomics\n'));
  // 没有章节：不动旧的 topics
  env = makeEnv(); stored = makeSession(40, { topics: [{ t: 0, title: '旧话题' }, { t: 600, title: '旧话题二' }] }); env.store.sessions.set('ses1', stored);
  env.reply = () => JSON.stringify({ tldr: '只有总结', points: [{ t: '5:00', text: 'p' }] });
  page = makeSession(40, { topics: clone(stored.topics) });
  b = await env.Brief.generate(page, course);
  same(b.chapters, []); same(env.store.sessions.get('ses1').topics, stored.topics, '没切出章节时不覆盖旧的话题分段'); same(page.topics, stored.topics);
  // 传了 signal
  env = makeEnv(); env.store.sessions.set('ses1', makeSession(40)); env.reply = () => JSON.stringify(goodRaw());
  const ac = new AbortController();
  await env.Brief.generate(makeSession(40), course, { signal: ac.signal });
  assert.equal(env.calls[0].signal, ac.signal);
  // 没有 Jobs / document 也能跑
  env = makeEnv({ Jobs: undefined, document: undefined, CustomEvent: undefined }); env.store.sessions.set('ses1', makeSession(40)); env.reply = () => JSON.stringify(goodRaw());
  assert.equal((await env.Brief.generate(makeSession(40), course)).chapters.length, 3);
  // 请求挂住（一个字都不来）：45 秒后自己停下，报中文原因，旧速览不动；Brief.stop 也能随时停
  {
    const timers = []; let hung = 0;
    const fakeTimers = { setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; }, clearTimeout: t => { const k = timers.indexOf(t); if (k >= 0) timers.splice(k, 1); }, AbortController };
    env = makeEnv(fakeTimers);
    const old = makeSession(40, { brief: { v: 1, at: 1, segs: 40, dur: 1200, tldr: '旧速览', chapters: [], points: [], todos: [], terms: [], questions: [] } });
    env.store.sessions.set('ses1', old);
    env.sandbox.AI.deepseekStream = opts => { hung++; env.calls.push(opts); return new Promise(() => {}); };
    let p = env.Brief.generate(clone(old), course);
    for (let k = 0; k < 50 && !timers.length; k++) await new Promise(r => setImmediate(r));
    // 两个表：45 秒没有任何动静就停；一直有动静但 4 分钟没写完也停
    same(timers.map(t => t.ms).sort((a, b) => a - b), [45000, 240000]); assert.equal(env.Brief.QUIET_MS, 45000); assert.equal(env.Brief.HARD_MS, 240000);
    timers.splice(0).filter(t => t.ms === 45000).forEach(t => t.fn());
    let e = await p.then(() => null, x => x);
    assert.ok(e && /等太久没有回应/.test(e.message) && /再点一次/.test(e.message), e && e.message);
    assert.ok(env.calls[0].signal.aborted, '超时后要把请求掐掉');
    assert.equal(env.Brief.running('ses1'), false); same(env.patches, []);
    same(env.store.sessions.get('ses1').brief.tldr, '旧速览');
    assert.ok(/等太久/.test(env.events[0].detail.error));
    assert.equal(env.events[0].detail.net, true, '等太久没回应算连接问题（页面据此决定要不要回前台再试一次）');
    same(env.jobs.map(j => j.done), [1]);
    // 点「停止」
    p = env.Brief.generate(clone(old), course);
    for (let k = 0; k < 50 && hung < 2; k++) await new Promise(r => setImmediate(r));
    assert.equal(env.Brief.stop('ses1'), true);
    e = await p.then(() => null, x => x);
    assert.equal(e && e.name, 'AbortError');
    assert.ok(env.events[1].detail.aborted && /已经停下来了/.test(env.events[1].detail.error));
    assert.equal(env.events[1].detail.net, false);
    assert.equal(timers.length, 0, '停下后看门狗要清掉'); assert.equal(env.Brief.stop('ses1'), false);
    same(env.patches, []);
    // AI 服务在排队（一直发心跳）或者先输出思考内容：连接是活的，不能在 45 秒时误杀。
    // 假的流每来一次数据就调 onAlive（ai.js 里 keep-alive 行和思考内容都会触发它），不调 onText
    let live = null;
    env.sandbox.AI.deepseekStream = opts => { env.calls.push(opts); return new Promise(res => { live = { opts, res }; }); };
    p = env.Brief.generate(clone(old), course);
    for (let k = 0; k < 50 && !live; k++) await new Promise(r => setImmediate(r));
    const quiet0 = timers.find(t => t.ms === 45000), hard0 = timers.find(t => t.ms === 240000);
    assert.ok(quiet0 && hard0);
    live.opts.onAlive();
    const quiet1 = timers.find(t => t.ms === 45000);
    assert.ok(quiet1 && quiet1 !== quiet0, '来了心跳 / 思考内容：45 秒的表要重新算');
    assert.equal(timers.find(t => t.ms === 240000), hard0, '这次请求 4 分钟的表不因为心跳往后推');
    assert.equal(timers.length, 2);
    live.opts.onSwitch();
    assert.ok(timers.length === 2 && !timers.includes(hard0) && !timers.includes(quiet1), 'Claude 没额度、换 DeepSeek 从头写：两个表都从头算');
    live.res(JSON.stringify(goodRaw()));
    b = await p;
    assert.equal(b.chapters.length, 3, '排了一阵队以后照常整理出来'); assert.equal(timers.length, 0);
    // 一直有心跳但 4 分钟还没写完：停下，话里不只说「检查网络」
    live = null;
    p = env.Brief.generate(clone(old), course);
    for (let k = 0; k < 50 && !live; k++) await new Promise(r => setImmediate(r));
    live.opts.onAlive(); live.opts.onAlive();
    timers.splice(0).filter(t => t.ms === 240000).forEach(t => t.fn());
    e = await p.then(() => null, x => x);
    assert.ok(e && /等太久/.test(e.message) && /AI 服务正忙/.test(e.message), e && e.message);
    assert.ok(live.opts.signal.aborted);
    assert.equal(env.events.at(-1).detail.net, true);
    // 4 分钟是每一次请求各算各的：第一次写到上限被掐断、换精简版重试时，两个表都重新挂（不是接着用第一次剩下的时间）
    live = null;
    env.sandbox.AI.deepseekStream = opts => { env.calls.push(opts); return new Promise(res => { live = { opts, res }; }); };
    p = env.Brief.generate(clone(old), course);
    for (let k = 0; k < 50 && !live; k++) await new Promise(r => setImmediate(r));
    const firstHard = timers.find(t => t.ms === 240000), firstLive = live;
    assert.ok(firstHard);
    live = null;
    firstLive.opts.onFinish('length'); firstLive.res('{"tldr":"写到一半');
    for (let k = 0; k < 50 && !live; k++) await new Promise(r => setImmediate(r));
    assert.ok(live && live !== firstLive, '被掐断后应该发出第二次（精简版）请求');
    const secondHard = timers.find(t => t.ms === 240000);
    assert.ok(secondHard && secondHard !== firstHard, '第二次请求要有自己的 4 分钟');
    same(timers.map(t => t.ms).sort((a, b) => a - b), [45000, 240000], '旧的表要清掉，不能两套一起走');
    live.opts.onFinish('stop'); live.res(JSON.stringify(goodRaw()));
    b = await p;
    assert.equal(b.chapters.length, 3); assert.equal(timers.length, 0);
    // 用 Claude：它一定先想一会儿，一般要一两分钟，掐早了钱照样花。两个表放宽到 2 分钟 / 6 分钟；想的时候进度写「理清思路」，开始写了才换成「正在写速览」
    Object.assign(env.settings, { textProvider: 'claude', claudeKey: 'test-key-not-real' }); live = null;
    p = env.Brief.generate(clone(old), course);
    for (let k = 0; k < 50 && !live; k++) await new Promise(r => setImmediate(r));
    same(timers.map(t => t.ms).sort((a, b) => a - b), [120000, 360000]);
    live.opts.onThinking(''); same(env.jobs.at(-1).thinks, [['', '正在读转写、理清思路']], '想的内容是空的也要报进度');
    assert.ok(!env.jobs.at(-1).phases.some(x => x.l === '正在写速览')); live.opts.onText('{'); live.opts.onText('{"'); assert.equal(env.jobs.at(-1).phases.filter(x => x.l === '正在写速览').length, 1);
    // 中途没额度换成 DeepSeek：表也换回它那一套
    Object.assign(env.settings, { textProvider: 'deepseek' }); live.opts.onSwitch(); same(timers.map(t => t.ms).sort((a, b) => a - b), [45000, 240000]);
    live.opts.onFinish('stop'); live.res(JSON.stringify(goodRaw())); assert.equal((await p).chapters.length, 3); assert.equal(timers.length, 0);
  }
  // 写到输出上限被掐断（JSON 不完整）：换精简版（段数减半）再试一次，不原样重来
  {
    env = makeEnv(); const long = makeSession(40); long.duration = 7200; env.store.sessions.set('ses1', long);
    const full = JSON.stringify(goodRaw());
    env.sandbox.AI.deepseekStream = async opts => { env.calls.push(opts); const n = env.calls.length; if (n === 1) { opts.onFinish('length'); return full.slice(0, Math.floor(full.length * .7)); } opts.onFinish('stop'); return full; };
    b = await env.Brief.generate(clone(long), course);
    assert.equal(env.calls.length, 2, '被掐断：换精简版再试一次');
    assert.ok(/最多 24 段/.test(env.calls[0].user) && /最多 12 段/.test(env.calls[1].user), '第二次段数减半');
    assert.ok(/写得紧凑/.test(env.calls[1].user) && !/写得紧凑/.test(env.calls[0].user));
    assert.equal(b.chapters.length, 3); assert.ok(env.store.sessions.get('ses1').brief);
    // 精简版还是被掐断：如实说，不再试，不写库
    env = makeEnv(); env.store.sessions.set('ses1', clone(long));
    env.sandbox.AI.deepseekStream = async opts => { env.calls.push(opts); opts.onFinish('length'); return full.slice(0, 200); };
    await rejects(env.Brief.generate(clone(long), course), /写到一半被截断了/);
    assert.equal(env.calls.length, 2); same(env.patches, []);
    // 没被掐断、只是格式不对：照旧只试一次
    env = makeEnv(); env.store.sessions.set('ses1', clone(long));
    env.sandbox.AI.deepseekStream = async opts => { env.calls.push(opts); opts.onFinish('stop'); return '这不是 JSON'; };
    await rejects(env.Brief.generate(clone(long), course), /没能整理出速览/);
    assert.equal(env.calls.length, 1);
  }
  console.log('OK 排队心跳 / 思考内容不会被 45 秒看门狗误杀，每次请求 4 分钟的上限仍然有效（重试时重新算）；输出被掐断时换精简版重试一次');
  console.log('OK generate 成功：用库里最新记录、只 patch 自己的字段、写回页面对象、发事件、进度条收尾；挂住 45 秒自己停、可以手动停');

  /* ---------- generate：太长重试 ---------- */
  env = makeEnv(); env.store.sessions.set('ses1', makeSession(40));
  const big = makeSession(3000); for (const g of big.segments) g.en = 'word '.repeat(60).trim();
  env.store.sessions.set('ses1', big);
  env.reply = (opts, n) => { if (n === 1) { const e = new Error('DeepSeek 说这次给的材料太长'); e.tooLong = true; throw e; } return JSON.stringify(goodRaw()); };
  b = await env.Brief.generate(clone(big), course);
  assert.equal(env.calls.length, 2, '太长：重试一次');
  assert.ok(env.calls[0].user.length > env.calls[1].user.length && env.calls[1].user.length < 90000, `第二次少带一些：${env.calls[0].user.length} → ${env.calls[1].user.length}`);
  assert.ok(env.calls[1].user.includes('隔句抽样'));
  assert.ok(b && env.store.sessions.get('ses1').brief);
  same([env.jobs.length, env.jobs[0].done], [1, 1]);
  same(env.events.map(e => !!e.detail.brief), [true]);
  // 两次都太长：失败，不再重试
  env = makeEnv(); env.store.sessions.set('ses1', makeSession(40));
  env.reply = () => { const e = new Error('DeepSeek 说这次给的材料太长，一次读不下。'); e.tooLong = true; throw e; };
  await rejects(env.Brief.generate(makeSession(40), course), /太长/);
  assert.equal(env.calls.length, 2);
  assert.equal(env.patches.length, 0);
  console.log('OK generate 太长：降到 80000 重试一次，只一次');

  /* ---------- generate：失败不写库、不动旧速览 ---------- */
  const oldBrief = { v: 1, at: 5, segs: 40, dur: 1200, tldr: '旧速览', chapters: [], points: [], todos: [], terms: [], questions: [] };
  const fail = async (setup, re, calls) => {
    const e = makeEnv(); e.store.sessions.set('ses1', makeSession(40, { brief: clone(oldBrief) }));
    const pg = makeSession(40, { brief: clone(oldBrief) });
    const arg = setup(e, pg);
    const err = await rejects(e.Brief.generate(arg === undefined ? pg : arg, course), re);
    assert.equal(e.patches.length, 0, '失败不写库');
    if (e.store.sessions.get('ses1')) same(e.store.sessions.get('ses1').brief, oldBrief, '旧速览不动');
    same(pg.brief, oldBrief, '页面对象上的旧速览不动');
    assert.equal(e.calls.length, calls);
    assert.equal(e.events.length, 1);
    same([e.events[0].type, e.events[0].detail.id, e.events[0].running], ['tkb-brief', pg.id, false]);
    assert.match(e.events[0].detail.error, re); assert.ok(!('brief' in e.events[0].detail));
    assert.ok(/[\u4e00-\u9fff]/.test(e.events[0].detail.error), '原因是中文');
    assert.equal(e.Brief.running('ses1'), false, '失败后不卡在「进行中」');
    assert.ok(e.jobs.every(j => j.done === 1), '进度条收尾');
    return { e, err };
  };
  await fail(e => { e.settings.deepseekKey = ''; }, /课后速览要用 DeepSeek，先去设置里填 key/, 0);
  await fail(e => { e.store.sessions.delete('ses1'); }, /这段录音已经被删除了/, 0);
  await fail(e => { e.store.sessions.set('ses1', makeSession(5, { brief: clone(oldBrief) })); }, /太短/, 0);
  await fail(e => { e.reply = () => '我整理不出来，抱歉'; }, /AI 没能整理出速览，再点一次试试/, 1);
  await fail(e => { e.reply = () => '{"tldr":"","chapters":[],"points":[]}'; }, /AI 没能整理出速览，再点一次试试/, 1);
  await fail(e => { e.reply = () => '[1,2,3]'; }, /AI 没能整理出速览，再点一次试试/, 1);
  await fail(e => { e.reply = () => { throw new Error('连不上 DeepSeek（Failed to fetch）。检查网络'); }; }, /连不上 DeepSeek/, 1);
  // 失败事件里的 net 记号：只有「没连上 / 连接中途断了 / 等太久」才带（ai.js 给这类错误标了 net）。页面靠它决定下课自动整理失败后要不要回到前台自己再试一次；
  // 接口明确报错（带状态码）、AI 回的东西不能用、录音没了这些，再试也是白花钱，都不带
  // Claude 没额度、又没有 DeepSeek 顶着：带 spent，页面不再叫人「再点一次」；有 DeepSeek 顶着的（写到一半才没额度）再点就行，不带
  for (const [more, want] of [[{ settings: { textProvider: 'deepseek', deepseekKey: '' } }, true], [{}, false]]) {
    const { e } = await fail(x => { x.reply = () => { Object.assign(x.settings, more.settings); throw Object.assign(new Error('Claude 说额度用完了。'), { out: true, status: 402 }); }; }, /额度用完了/, 1); assert.equal(e.events[0].detail.spent, want);
  }
  const netOf = async setup => (await fail(setup, /./, 1)).e.events[0].detail.net;
  assert.equal(await netOf(e => { e.reply = () => { throw Object.assign(new Error('连不上 DeepSeek（Failed to fetch）。检查网络'), { status: 0, net: true }); }; }), true, '没连上要带 net');
  assert.equal(await netOf(e => { e.reply = () => { throw Object.assign(new Error('和 DeepSeek 的连接中途断了（网络不稳？）。'), { status: 0, net: true }); }; }), true, '中途断了要带 net');
  assert.equal(await netOf(e => { e.reply = () => { throw Object.assign(new Error('DeepSeek 服务出错（500），过一会儿再试'), { status: 500 }); }; }), false, '接口报 500 不算连接问题');
  assert.equal(await netOf(e => { e.reply = () => { throw Object.assign(new Error('DeepSeek 余额不足，去充值后再试'), { status: 402 }); }; }), false, '接口报 402 不算连接问题');
  assert.equal(await netOf(e => { e.reply = () => { throw Object.assign(new Error('DeepSeek 没有返回内容，换个模型再试。'), { status: 0 }); }; }), false, '回了个空的不算连接问题');
  assert.equal(await netOf(e => { e.reply = () => '我整理不出来，抱歉'; }), false, '格式不对不算连接问题');
  // AI 写完之后、存之前录音被删了
  await fail(e => { e.reply = () => { e.store.sessions.delete('ses1'); return JSON.stringify(goodRaw()); }; }, /这段录音已经被删除了/, 1);
  // 用户取消
  const { e: abortEnv, err: abortErr } = await fail(e => { e.reply = () => { const x = new Error('The operation was aborted'); x.name = 'AbortError'; throw x; }; }, /./, 1);
  assert.equal(abortErr.name, 'AbortError', '取消的错误原样抛出'); assert.equal(abortEnv.events[0].detail.aborted, true);
  assert.equal(abortEnv.events[0].detail.net, false, '自己点停止的不算连接问题');
  // 传进来的东西不对
  env = makeEnv();
  await rejects(env.Brief.generate(null), /这段录音已经被删除了/);
  await rejects(env.Brief.generate({}), /这段录音已经被删除了/);
  assert.equal(env.events.length, 2);
  // 失败之后还能再来一次
  env = makeEnv(); env.store.sessions.set('ses1', makeSession(40));
  env.reply = () => 'oops';
  await rejects(env.Brief.generate(makeSession(40), course), /再点一次/);
  env.reply = () => JSON.stringify(goodRaw());
  assert.equal((await env.Brief.generate(makeSession(40), course)).chapters.length, 3);
  same(env.events.map(e => (e.detail.brief ? 'ok' : 'err')), ['err', 'ok']);
  console.log('OK generate 失败：没 key / 录音没了 / 太短 / 解析不出 / 网络 / 取消，都不写库、不动旧速览、发事件、能重来');

  /* ---------- generate：并发只跑一次 ---------- */
  env = makeEnv(); env.store.sessions.set('ses1', makeSession(40)); env.store.sessions.set('ses2', makeSession(40, { id: 'ses2' }));
  let release; const gate = new Promise(r => { release = r; });
  env.reply = async () => { await gate; return JSON.stringify(goodRaw()); };
  const p1 = env.Brief.generate(makeSession(40), course), p2 = env.Brief.generate(makeSession(40), course);
  assert.equal(p1, p2, '重复调用返回同一个 promise');
  const p3 = env.Brief.generate(makeSession(40, { id: 'ses2' }), course);
  assert.notEqual(p1, p3, '别的录音各跑各的');
  await flush(); await flush();
  assert.equal(env.Brief.generate(makeSession(40), course), p1, '跑到一半再点还是同一个');
  same([env.Brief.running('ses1'), env.Brief.running('ses2'), env.Brief.running('nope')], [true, true, false]);
  assert.equal(env.calls.length, 2, '两段录音各调一次 AI');
  release();
  const [b1, b2, b3] = await Promise.all([p1, p2, p3]);
  assert.equal(b1, b2); assert.notEqual(b1, b3);
  assert.equal(env.calls.length, 2); assert.equal(env.patches.length, 2); assert.equal(env.events.length, 2);
  same([env.Brief.running('ses1'), env.Brief.running('ses2')], [false, false]);
  const p4 = env.Brief.generate(makeSession(40), course);
  assert.notEqual(p4, p1, '跑完以后再点是新的一次');
  await p4; assert.equal(env.calls.length, 3);
  console.log('OK generate 并发：同一段录音同时只跑一个');

  /* ---------- 给 Claude 的材料：和提示词里拼的是同一份，只是分好类 ---------- */
  {
    const e = makeEnv(); e.store.sessions.set('ses1', makeSession(40)); e.reply = () => JSON.stringify(goodRaw());
    await e.Brief.generate(makeSession(40), { id: 'c1', name: 'Financial Accounting' });
    const { id, params: p } = e.asked[0], user = e.calls[0].user;
    assert.equal(id, 'brief'); assert.equal(p.courseName, 'Financial Accounting'); assert.equal(p.compact, false); assert.equal(p.sampled, false); assert.equal(p.n, 40);
    assert.ok(p.text && user.includes('转写：\n' + p.text + '\n'), '转写一字不差'); for (const k of ['day', 'marks']) if (p[k]) assert.ok(user.includes(p[k]), k);
    console.log('OK 换成 Claude 时交过去的材料和原来一样');
  }

  /* ---------- 真的 ai.js 的 deepseekStream：心跳和思考内容会触发 onAlive，被掐断会经 onFinish 告诉调用方 ---------- */
  {
    const enc = new TextEncoder();
    const data = o => `data: ${JSON.stringify(o)}\n\n`;
    const parts = [': keep-alive\n\n', ': keep-alive\n\n', data({ choices: [{ delta: { reasoning_content: '想一想' } }] }), data({ choices: [{ delta: { content: '{"tldr":' } }] }), data({ choices: [{ delta: { content: '"半截' }, finish_reason: 'length' }] }), 'data: [DONE]\n\n'];
    const box = {
      console, TextDecoder, AbortController, DOMException, Date, setTimeout, clearTimeout,
      localStorage: { getItem: () => null, setItem() {} },
      Settings: { load: () => ({ deepseekKey: 'test-key-not-real' }) },
      fetch: async () => new Response(new ReadableStream({ start(c) { for (const x of parts) c.enqueue(enc.encode(x)); c.close(); } })),
    };
    const AI = vm.runInNewContext(read('ai.js') + '\nAI', box);
    const seen = [];
    const out = await AI.deepseekStream({ system: 's', user: 'u', json: true, thinking: false, purpose: 'brief',
      onAlive: () => seen.push('alive'), onText: () => seen.push('text'), onThinking: () => seen.push('think'), onFinish: why => seen.push('finish:' + why) });
    assert.equal(out, '{"tldr":"半截', 'json 模式下被掐断不往正文里加提示');
    const firstText = seen.indexOf('text');
    assert.ok(seen.slice(0, firstText).filter(x => x === 'alive').length >= 1, '正文出来之前（心跳、思考内容）就要有 onAlive：' + seen.join(','));
    assert.ok(seen.filter(x => x === 'alive').length >= 1 && seen.includes('think'));
    assert.equal(seen.at(-1), 'finish:length', '写到上限被掐断要告诉调用方');
    console.log('OK ai.js deepseekStream：心跳 / 思考内容触发 onAlive，被掐断经 onFinish 传出');
    // 没连上、写到一半断了：带 net（没有状态码的连接问题）；接口回了状态码、或者回了个空的：不带
    const errOf = async fetch => { box.fetch = fetch; try { await AI.deepseekStream({ system: 's', user: 'u', json: true, thinking: false, purpose: 'brief' }); } catch (e) { return e; } return null; };
    let e = await errOf(async () => { throw new TypeError('Load failed'); });
    assert.ok(e && e.net === true && e.status === 0 && /连不上/.test(e.message), '没连上要带 net');
    e = await errOf(async () => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode(data({ choices: [{ delta: { content: '{"tldr":"半' } }] }))); }, pull(c) { c.error(new TypeError('network error')); } })));
    assert.ok(e && e.net === true && e.status === 0 && /连接中途断了/.test(e.message), '写到一半断了要带 net：' + (e && e.message));
    e = await errOf(async () => new Response('{"error":{"message":"boom"}}', { status: 500 }));
    assert.ok(e && e.status === 500 && !e.net, '接口报 500 不带 net');
    e = await errOf(async () => new Response('{"error":{"message":"Insufficient Balance"}}', { status: 402 }));
    assert.ok(e && e.status === 402 && !e.net, '接口报 402 不带 net');
    e = await errOf(async () => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode('data: [DONE]\n\n')); c.close(); } })));
    assert.ok(e && /没有返回内容/.test(e.message) && !e.net, '回了个空的不带 net');
    const gone = new AbortController(); gone.abort();
    box.fetch = async (u, o) => { const x = new Error('aborted'); x.name = 'AbortError'; throw x; };
    e = await AI.deepseekStream({ system: 's', user: 'u', signal: gone.signal }).then(() => null, x => x);
    assert.ok(e && e.name === 'AbortError' && !e.net, '自己取消的原样抛出');
    console.log('OK ai.js deepseekStream：没连上 / 中途断了带 net 记号，状态码报错、空回复、取消不带');
  }

  console.log('全部通过：check_brief');
})().catch(e => { console.error(e); process.exit(1); });
