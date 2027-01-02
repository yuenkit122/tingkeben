/* 仅使用 Node 自带模块和假数据，不联网、不需要 API key，也不碰浏览器和数据库。
   验证 todos.js（老师交代的事 → 待办和截止日期总表）里不碰页面的那些小函数：
     1. 稳定的键（时间 + 文字开头）
     2. 从一句话里认日期：只认写明了的，「下周五」这类相对说法不推
     3. todoEdits 的改 / 撤回：只动自己那一条，不认识的字段和别的条目原样带着
     4. 速览重写以后把勾选和日期认回来；速览里没有了但学生动过的留着
     5. 首页的合并排序、课程页总表的分组
     6. 日历文件（.ics）：全天事件、UID 稳定、文字转义、折行、CRLF
     7. 画出来的 HTML 都转义过
   页面上的流程（点勾、确认日期、撤回、首页和课程页）在 tools/check_features.py 里用无头浏览器走。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const src = read('todos.js');
// 比内容：对象里字段的先后不算数（数组的先后算）
const canon = v => (Array.isArray(v) ? '[' + v.map(canon).join(',') + ']' : v && typeof v === 'object' ? '{' + Object.keys(v).sort().map(k => JSON.stringify(k) + ':' + canon(v[k])).join(',') + '}' : JSON.stringify(v === undefined ? null : v));
const same = (a, b, msg) => assert.equal(canon(a), canon(b), msg);
const clone = x => JSON.parse(JSON.stringify(x));

assert.ok(!/\(\?<[=!]/.test(src), 'todos.js 里不能有正则 lookbehind（老 iPadOS 解析不了，整个脚本都会挂）');
assert.ok(!/sk-[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_\-]{20,}/.test(src), 'todos.js 里不能有 key');
assert.ok(!/\.(at|findLast|replaceAll)\(|structuredClone|Object\.hasOwn\(/.test(src), 'todos.js 里不用 Safari 15 没有的写法');

// 没有 DB / document / toast 也要能加载（纯函数不依赖它们）
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const Todos = vm.runInNewContext(src + '\nTodos', { console, esc });
const T = Todos;

// 登记：index.html、sw.js 都要有，而且排在 brief.js 后面、study.js 前面
{
  const html = read('index.html'), sw = read('sw.js');
  const at = name => html.indexOf(`<script src="${name}?v=`);
  assert.ok(at('todos.js') > at('brief.js') && at('todos.js') < at('study.js') && at('brief.js') > 0, 'index.html 里 todos.js 要排在 brief.js 后面、study.js 前面');
  const v = /<script src="app\.js\?v=(\d+)"/.exec(html)[1];
  assert.ok(html.includes(`<script src="todos.js?v=${v}"></script>`), 'todos.js 的 ?v= 要和别的脚本一样');
  assert.ok(sw.includes("withV('todos.js')"), 'sw.js 的 SHELL 里要有 todos.js（不然断网打不开）');
  assert.ok(/for \(const k of \[[^\]]*'todoEdits'[^\]]*\]\) if \(cur\[k\] !== undefined\) rec\[k\] = cur\[k\];/.test(read('live.js')), 'live.js 保存录音时要保住库里的 todoEdits');
}

const day = (y, m, d, h = 10) => new Date(y, m - 1, d, h).getTime();
const CLASS = day(2026, 12, 16);   // 这节课是 2026-12-16（周三）上的

/* ====================================================================
   1. 稳定的键
   ==================================================================== */
{
  const a = { t: 480, kind: '作业', text: 'next Friday（12 月 25 日）前交第 3 章练习' };
  assert.equal(T.keyOf(a), '480|nextfriday12月25日');
  assert.equal(T.keyOf({ t: 480.4, text: ' Next  Friday(12月25日)前交第 3 章练习，别忘了。' }), T.keyOf(a), '空格、全角半角、大小写、标点、后面多出来的字都不影响键');
  assert.notEqual(T.keyOf({ t: 481, text: a.text }), T.keyOf(a), '时间不一样 → 键不一样');
  assert.notEqual(T.keyOf({ t: 480, text: '期中考范围是第 1–4 章' }), T.keyOf(a), '文字开头不一样 → 键不一样');
  assert.equal(T.keyOf({ t: 30, text: '一二三四五六七八九十一二三四五六七八九十' }), '30|一二三四五六七八九十一二三四五六', '文字只取开头 16 个字');
  assert.equal(T.keyOf({ text: '下节课带计算器' }), 'x|下节课带计算器', '没有时间的用 x 占位');
  assert.equal(T.keyOf({ t: null, text: '下节课带计算器' }), T.keyOf({ t: undefined, text: '下节课带计算器' }));
  assert.equal(T.keyOf({ t: 0, text: '开头就说的' }), '0|开头就说的', '时间是 0 也算有时间');
  assert.equal(T.keyOf(null), 'x|', '乱七八糟的输入不抛异常');
  same(T.keysOf([a, a, { t: 480, text: a.text + '（第二遍）' }, { t: 9, text: '别的' }]), ['480|nextfriday12月25日', '480|nextfriday12月25日#2', '480|nextfriday12月25日#3', '9|别的'], '同一段录音里撞了键：按先后加 #2 #3');
  console.log('OK 稳定的键：时间 + 文字开头，不受空格 / 标点 / 全角半角影响，撞键按先后编号');
}

/* ====================================================================
   2. 认日期：只认写明了的
   ==================================================================== */
{
  const g = (text, base = CLASS) => { const r = T.guessDate(text, base); return r ? r.day : null; };
  // 写明了的
  assert.equal(g('12 月 25 日前交第 3 章练习'), '2026-12-25');
  assert.equal(g('12月25号交'), '2026-12-25');
  assert.equal(g('2027年1月8日期中考'), '2027-01-08');
  assert.equal(g('截止 2026-12-31'), '2026-12-31');
  assert.equal(g('截止 2026/12/31 23:59'), '2026-12-31');
  assert.equal(g('due Dec 25'), '2026-12-25');
  assert.equal(g('due December 25th, 2026'), '2026-12-25');
  assert.equal(g('due on 25 December'), '2026-12-25');
  assert.equal(g('due on the 25th of Dec 2026'), '2026-12-25');
  assert.equal(g('Exam on May 5'), '2027-05-05', '大写的 May 是五月');
  assert.equal(g('提交到 25/12/2026'), '2026-12-25', '日在前：25 不可能是月份');
  assert.equal(g('提交到 12/25/2026'), '2026-12-25', '月在前：25 不可能是月份');
  // 速览把推出来的日期写在括号里：有括号里的日期就用括号里的
  same(T.guessDate('next Friday（12 月 25 日）前交第 3 章练习', CLASS), { day: '2026-12-25', many: false, paren: true });
  same(T.guessDate('12 月 20 日发题，下周五(12 月 25 日)交', CLASS), { day: '2026-12-25', many: true, paren: true }, '不止一个日期：先用括号里的，并且说明有好几个');
  same(T.guessDate('12 月 20 日发题，12 月 25 日交', CLASS), { day: '2026-12-20', many: true, paren: false }, '没有括号：先用第一个，并且说明有好几个');
  // 没写年份：按上课那天往后找最近的
  assert.equal(g('1 月 8 日期中考'), '2027-01-08', '12 月的课上说 1 月 → 明年');
  assert.equal(g('12 月 20 日交', day(2026, 1, 10)), '2026-12-20', '1 月的课上说 12 月 → 今年');
  assert.equal(g('11 月 30 日那次小测', CLASS), '2026-11-30', '刚过去半个月的日期不跳到明年');
  assert.equal(g('12 月 25 日交', NaN), String(new Date().getFullYear() + (Date.now() - new Date(new Date().getFullYear(), 11, 25).getTime() > 60 * 86400e3 ? 1 : 0)) + '-12-25', '不知道上课日期时按今天算，不抛异常');
  // 相对说法、含糊的：一律不推
  for (const text of ['下周五前交第 3 章练习', 'due next Friday', '明天交', 'tomorrow', '周五 23:59 前', '月底前', '12 月底交', '下节课带计算器', 'in two weeks', '第 3 章 12 页', '录音 12:30 那里说的', '3/4 的同学要重做', '05/06/2026 交', 'you may 5 times retry', 'chapter 12 march forward', '']) {
    assert.equal(g(text), null, '不该认出日期：' + text);
  }
  assert.equal(g('2 月 30 日交'), null, '不存在的日期不认');
  assert.equal(g('13 月 1 日'), null);
  assert.equal(g('112月5日'), null, '前面还连着数字的不算');
  assert.equal(g('12:30 Dec lecture'), null, '钟点后面跟着月份名的不当日期');
  assert.equal(g('1999-12-25'), null, '年份离谱的不认');
  assert.equal(g(null), null);
  // 2.9.0 审查后补的：不是日期的几种写法不能预填成日期
  for (const text of ['3 月 15 分钟的展示', '3月2次小测', '每 2 月 3 页笔记', '11 月 20 个单词', '3 月 2 周的实习', '1 月 8 节课']) assert.equal(g(text), null, '「N 月 M」后面跟着量词的不是几号：' + text);
  for (const text of ['12 月 25 周五前交', '12月25周五交报告', '12 月 25（周五）交', '12月25日周五', '12 月 27 周日交', '12 月 26 周末前']) assert.ok(/^2026-12-2[567]$/.test(g(text) || ''), '「周」后面是星期几的不是量词，日期照认：' + text);
  // 第四轮审查后补的
  // ① 英文「日 月 钟点」：钟点不能被当成日子（8 Jan 17:00 不是 1 月 17 日）
  for (const [text, want] of [['Submit by 25 Dec 17:00', '2026-12-25'], ['due 25 December 23:59', '2026-12-25'], ['Essay due 8 Jan 17:00 via Moodle', '2027-01-08'],
    ['Monday 4 January 12:00 noon', '2027-01-04'], ['8 January 10:00 exam', '2027-01-08'], ['交到 Moodle，截止 8 Jan 17:00', '2027-01-08'], ['Hand in by 8 Jan 17.00', '2027-01-08'],
    ['8 Jan, 17:00', '2027-01-08'], ['8 Jan at 17:00', '2027-01-08'], ['8 Jan 5pm', '2027-01-08'], ['8 Jan 2027 17:00', '2027-01-08'],
    ['Dec 25 17:00', '2026-12-25'], ['Dec 25 at 17:00', '2026-12-25'], ['December 25 23:59', '2026-12-25'], ['Dec 25, 2026 17:00', '2026-12-25']]) {
    assert.equal(g(text), want, '英文日期带钟点：' + text);
  }
  assert.equal(g('Jan 17:00 lecture'), null, '月份后面直接是钟点：没有日子可认');
  // ② 中文日期后面紧贴着钟点（写了日 / 号的）照认
  for (const [text, want] of [['12月25日23:59前提交', '2026-12-25'], ['12月25号17点前交', '2026-12-25'], ['1月8日9点考试', '2027-01-08'], ['12月25日12:30交', '2026-12-25'], ['12 月 25 日17:00 前', '2026-12-25'], ['12:30 12 月 25 日', '2026-12-25']]) {
    assert.equal(g(text), want, '日期后面紧跟钟点：' + text);
  }
  assert.equal(g('12月255日'), null, '没写完的数字（后面没有日 / 号、还连着数字）照旧不认');
  assert.equal(g('112月25日9点'), null);
  // ③ 量词那个字开头的普通词不是量词；「周一次 / 周一节课 / 周天天」里的周还是量词
  for (const text of ['12 月 25 个人作业截止', '12 月 25 分组名单要交', '12 月 25 人工智能课的报告要交', '12 月 25 节日前交', '12 月 25 题目要定下来', '12 月 25 组长把名单发我',
    '12 月 25 章节测验', '12 月 25 周内交', '12 月 25 次日补交', '12 月 25 页码标好', '12 月 25 篇幅不超过两页的短文要交', '12 月 25 天气好的话户外上课', '12 月 25 周一到周五都可以交']) {
    assert.equal(g(text), '2026-12-25', '量词那个字开头的普通词，日期照认：' + text);
  }
  assert.equal(g('12 月 28 周一交'), '2026-12-28');
  for (const text of ['3 月 2 周一次的小测', '2 月 3 周一节课', '1 月 2 周天天有课', '3 月 2 周', '12 月 25 天之前', '6 月 30 人的名额', '6 月 30 组', '12 月 3 次作业', '课程 12 月 30 页讲义', '3 个月 15 天', '12 月 25 %']) {
    assert.equal(g(text), null, '还是量词，不是几号：' + text);
  }
  assert.equal(g('3 月 15 日的展示'), '2027-03-15');
  assert.equal(g('3 月 15 号前交'), '2027-03-15');
  assert.equal(g('sept 30'), '2027-09-30', '英文月份大小写都认');
  assert.equal(g('due dec 25'), '2026-12-25');
  assert.equal(g('you may 5 times retry'), null, '小写的 may 还是不认');
  assert.equal(g('march 5 steps forward'), null, '小写的 march 还是不认');
  same(T.guessDate('10月1日至7日放假', CLASS), { day: '2027-10-01', many: true, paren: false }, '一段日子：只认得出头一天，要提醒不止一个日期');
  same(T.guessDate('12 月 20 日 - 24 日交', CLASS), { day: '2026-12-20', many: true, paren: false });
  console.log('OK 认日期：只认写明了的（中文 / 英文 / 数字写法、括号里推好的优先）；相对说法和含糊写法一律留空');
}

/* ====================================================================
   3. 日期小工具
   ==================================================================== */
{
  assert.ok(T.validDay('2026-12-25') && T.validDay('2028-02-29'));
  for (const bad of ['2026-02-30', '2026-13-01', '26-12-25', '2026-12-5', '', null, 20261225, '1999-01-01', '2101-01-01']) assert.ok(!T.validDay(bad), '不合法：' + bad);
  assert.equal(T.dayOf(day(2026, 12, 16, 23)), '2026-12-16');
  assert.equal(T.dayOf(NaN), '');
  const now = day(2026, 12, 16, 22);
  same(['2026-12-13', '2026-12-16', '2026-12-17', '2026-12-25', '2027-01-08'].map(d => T.leftText(d, now)), ['已过 3 天', '今天截止', '明天截止', '还剩 9 天', '还剩 23 天']);
  assert.equal(T.daysLeft('2026-12-17', day(2026, 12, 16, 0)), 1, '按日历上的天数算，不管现在是几点');
  assert.equal(T.daysLeft('2026-12-17', day(2026, 12, 16, 23)), 1);
  assert.ok(T.dayEnd('2026-12-25') > day(2026, 12, 25, 23) && T.dayEnd('2026-12-25') < day(2026, 12, 26, 0));
  assert.equal(T.dayLabel('2026-12-25', now), '12 月 25 日 周五');
  assert.equal(T.dayLabel('2027-01-08', now), '2027 年 1 月 8 日 周五', '不是今年的带上年份');
  assert.equal(T.dayLabel('乱写', now), '');
  console.log('OK 日期小工具：合法性、还剩几天、星期');
}

/* ====================================================================
   4. todoEdits：改一条 / 撤回
   ==================================================================== */
const SRC = { kind: '作业', t: 480, text: 'next Friday（12 月 25 日）前交第 3 章练习' };
const KEY = T.keyOf(SRC);
{
  const NOW = 1790000000000;
  // 老数据没有这个字段
  same(T.edit(undefined, KEY, { done: true }, SRC, NOW), { [KEY]: { done: true, doneAt: NOW, at: NOW, src: SRC } });
  same(T.edit(null, KEY, {}, SRC, NOW), {}, '什么都没改：不留空壳');
  same(T.edit('乱七八糟', KEY, { hidden: true }, SRC, NOW), { [KEY]: { hidden: true, at: NOW, src: SRC } });
  // 确认日期 + 放进截止
  let e = T.edit({}, KEY, { due: '2026-12-25', inDue: true }, SRC, NOW);
  same(e, { [KEY]: { due: '2026-12-25', inDue: true, at: NOW, src: SRC } });
  // 只动 patch 里提到的；不改传进来的那份
  const before = clone(e);
  const e2 = T.edit(e, KEY, { done: true }, SRC, NOW + 1);
  same(e, before, '不改传进来的对象');
  same(e2[KEY], { done: true, doneAt: NOW + 1, due: '2026-12-25', inDue: true, at: NOW + 1, src: SRC });
  same(T.edit(e2, KEY, { done: false }, SRC, NOW + 2)[KEY], { due: '2026-12-25', inDue: true, at: NOW + 2, src: SRC }, '取消勾选：日期还在');
  same(T.edit(e2, KEY, { inDue: false }, SRC, NOW + 2)[KEY], { done: true, doneAt: NOW + 1, due: '2026-12-25', at: NOW + 2, src: SRC }, '从截止里移除：日期和勾都还在');
  same(T.edit(e, KEY, { due: '' }, SRC, NOW + 2), {}, '清掉日期：也就不在截止里了；这一条没别的改动，整条去掉');
  same(T.edit({}, KEY, { due: '2026-02-30', inDue: true }, SRC, NOW), {}, '不合法的日期不存，也不会单独留一个 inDue');
  same(T.edit({}, KEY, { inDue: true }, SRC, NOW), {}, '没有日期的不能进截止');
  // 改文字：和 AI 原文一样 = 没改
  same(T.edit({}, KEY, { text: '  周五前交\n第 3 章 ' }, SRC, NOW)[KEY].text, '周五前交 第 3 章');
  same(T.edit({ [KEY]: { text: '周五前交', at: 1, src: SRC } }, KEY, { text: SRC.text }, SRC, NOW), {}, '改回原文：不再存一份一样的');
  same(T.edit({ [KEY]: { text: '周五前交', at: 1, src: SRC } }, KEY, { text: SRC.text }, null, NOW), {}, '没传原文时用之前记下的原文比');
  assert.equal(T.edit({}, KEY, { text: 'x'.repeat(500) }, SRC, NOW)[KEY].text.length, 200, '文字最长 200 字');
  // 别的条目、不认识的字段（以后的版本加的）原样带着
  const mixed = { other: { done: true, at: 5, future: { a: 1 } }, junk: 'not an object', [KEY]: { due: '2026-12-25', inDue: true, remind: '1d', at: 3 } };
  const m2 = T.edit(mixed, KEY, { done: true }, SRC, NOW);
  same(m2.other, mixed.other, '别的条目一个字不动');
  assert.equal(m2.junk, 'not an object', '看不懂的条目也不删（读的时候会跳过）');
  assert.equal(m2[KEY].remind, '1d', '这一条里不认识的字段留着');
  same(Object.keys(T.editsOf({ todoEdits: m2 })).sort(), [KEY, 'other'].sort(), '读的时候只认合法的条目');
  same(T.editsOf({ todoEdits: [1, 2] }), {}); same(T.editsOf(null), {}); same(T.editsOf({}), {});
  // 撤回：整条换回改之前的样子
  same(T.put(m2, KEY, mixed[KEY])[KEY], { remind: '1d', due: '2026-12-25', inDue: true, at: 3 }, '撤回到改之前');
  same(T.put({ [KEY]: { done: true }, other: { hidden: true } }, KEY, null), { other: { hidden: true } }, '改之前没有这一条：撤回 = 删掉');
  /* 取消勾选 / 都放回来以后这一条什么改动都不剩：直接删掉这个键，和没动过一样；别的条目不受影响。
     整栏删空了留一个空对象（见 todos.js 的 patchEdits），云同步靠它分清「全取消了」和「旧版设备没有这一栏」（check_sync.py 里测） */
  {
    const ticked = T.edit({ other: { done: true, at: 1 } }, KEY, { done: true }, SRC, NOW);
    const off = T.edit(ticked, KEY, { done: false }, SRC, NOW + 5);
    same(off, { other: { done: true, at: 1 } }, '只勾过的一条取消勾选：整条去掉，别的条目还在');
    same(T.edit(T.edit({}, KEY, { hidden: true }, SRC, NOW), KEY, { hidden: false }, SRC, NOW + 5), {}, '「都放回来」：整条去掉');
    same(T.edit({}, KEY, { done: false }, SRC, NOW), {}, '本来就没有这一条、取消完也没有');
    const sOff = { id: 's', brief: { todos: [SRC] }, todoEdits: T.edit(T.edit({}, KEY, { done: true }, SRC, NOW), KEY, { done: false }, SRC, NOW + 5) };
    same(T.of(sOff).map(x => [x.key, x.done, x.due, x.hidden, x.orphan, x.edited]), [[KEY, false, '', false, false, false]], 'of()：和没动过一样');
    same(T.of(Object.assign({}, sOff, { brief: { todos: [] } })), [], '速览里没有这一条了：取消过的不会当成「学生动过的」留在表里');
    same(T.edit(sOff.todoEdits, KEY, { done: true }, SRC, NOW + 9), { [KEY]: { done: true, doneAt: NOW + 9, at: NOW + 9, src: SRC } }, '取消以后再勾：照常');
  }
  console.log('OK todoEdits：只改自己那一条里提到的字段，别的条目和不认识的字段原样带着；撤回能回到改之前');
}

/* ====================================================================
   5. 合成一张表；速览重写以后认回来
   ==================================================================== */
const session = (todos, edits, extra) => Object.assign({ id: 's1', title: 'Week 3 Lecture', courseId: 'c1', startedAt: CLASS, segments: [], brief: todos ? { v: 1, tldr: '…', todos } : undefined }, edits ? { todoEdits: edits } : {}, extra || {});
const TODOS = [
  { t: 480, kind: '作业', text: 'next Friday（12 月 25 日）前交第 3 章练习' },
  { t: 900, kind: '考试', text: '期中考范围是第 1–4 章' },
  { kind: '通知', text: '下节课带计算器' },
];
{
  // 老录音：没有 todoEdits、没有 brief、brief 里没有 todos
  same(T.of(session(null)), []);
  same(T.of({}), []); same(T.of(null), []);
  same(T.of({ brief: 'oops', todoEdits: 'oops' }), []);
  same(T.of(session([])), []);
  const plain = T.of(session(TODOS));
  same(plain.map(x => [x.kind, x.t, x.text, x.done, x.due, x.inDue, x.hidden, x.edited, x.orphan]), [
    ['作业', 480, TODOS[0].text, false, '', false, false, false, false],
    ['考试', 900, TODOS[1].text, false, '', false, false, false, false],
    ['通知', null, TODOS[2].text, false, '', false, false, false, false]], '没有改动：就是速览原文');
  same(plain.map(x => x.key), T.keysOf(TODOS));
  same(T.of(session([{ kind: '乱写', text: ' 有 文字 ' }, { text: '' }, null, '字符串', { kind: '作业' }])).map(x => [x.kind, x.text]), [['通知', '有 文字']], '脏数据：没文字的丢掉，类别不认识的当通知');

  // 学生动过以后
  let edits = {};
  edits = T.edit(edits, plain[0].key, { due: '2026-12-25', inDue: true, text: '周五前交第 3 章练习' }, plain[0].src, 100);
  edits = T.edit(edits, plain[1].key, { done: true }, plain[1].src, 200);
  edits = T.edit(edits, plain[2].key, { hidden: true }, plain[2].src, 300);
  const cur = T.of(session(TODOS, edits));
  same(cur.map(x => [x.text, x.orig, x.edited, x.done, x.due, x.inDue, x.hidden]), [
    ['周五前交第 3 章练习', TODOS[0].text, true, false, '2026-12-25', true, false],
    [TODOS[1].text, TODOS[1].text, false, true, '', false, false],
    [TODOS[2].text, TODOS[2].text, false, false, '', false, true]]);
  assert.equal(cur[1].doneAt, 200);

  // 「重新整理 / 更新速览」：AI 重写了一遍
  const REDO = [
    { t: 900, kind: '考试', text: '期中考范围是第 1–4 章' },                                    // 一字不差
    { t: 480, kind: '作业', text: '第 3 章练习要在 next Friday（12 月 25 日）之前交上来' },        // 还是那一句话，写法变了
    { t: 1500, kind: '通知', text: '下节课带计算器' },                                           // 文字没变，这次给了时间
    { t: 2000, kind: '截止', text: '小组名单周三前发给助教' },                                   // 新冒出来的
  ];
  const redo = T.of(session(REDO, edits));
  same(redo.map(x => [x.text, x.done, x.due, x.inDue, x.hidden, x.orphan]), [
    [TODOS[1].text, true, '', false, false, false],
    ['周五前交第 3 章练习', false, '2026-12-25', true, false, false],
    ['下节课带计算器', false, '', false, true, false],
    ['小组名单周三前发给助教', false, '', false, false, false]], '更新速览以后：勾选、日期、改过的文字、「不要了」都还在各自那条上');
  assert.equal(redo[1].key, plain[0].key, '认回来的那条接着用原来的键（再改还是改同一条）');
  assert.equal(redo[1].orig, REDO[1].text, '原文显示的是新速览里的写法');

  // 新速览里干脆没有这条了：学生动过的留着（标 orphan），只是标了「不要了」的不留
  const gone = T.of(session([REDO[3]], edits));
  same(gone.map(x => [x.text, x.orig, x.kind, x.t, x.done, x.due, x.inDue, x.orphan]), [
    ['小组名单周三前发给助教', '小组名单周三前发给助教', '截止', 2000, false, '', false, false],
    ['周五前交第 3 章练习', TODOS[0].text, '作业', 480, false, '2026-12-25', true, true],
    [TODOS[1].text, TODOS[1].text, '考试', 900, true, '', false, true]], '速览里没有了但学生动过的：留着，不会跟着旧速览一起没了');
  same(T.of(session(null, edits)).map(x => x.orphan), [true, true], '连速览都没有了也一样留着');
  // 不相干的新条目不能把旧的勾选抢走
  const other = T.of(session([{ t: 480, kind: '作业', text: '完全不同的另一件事情要大家去做' }, { t: 3000, kind: '考试', text: '期末考在一月' }], edits));
  same(other.filter(x => !x.orphan).map(x => [x.done, x.due]), [[false, ''], [false, '']], '时间碰巧一样但说的是另一件事 / 都是考试但不是同一场：不套旧的勾选和日期');
  assert.equal(T.like({ t: 1, text: '期中考范围是第 1–4 章' }, { t: 1, text: '期中考范围是第 1-4 章。' }) > 0, true);
  assert.equal(T.like({ t: 1, text: '期中考范围是第 1–4 章' }, { t: 1, text: '下节课带计算器' }), 0);
  assert.equal(T.like({ text: '' }, { text: '' }), 0);

  // 撞键的两条各管各的
  const twin = [{ t: 60, kind: '作业', text: '交练习' }, { t: 60, kind: '作业', text: '交练习' }];
  const tk = T.keysOf(twin);
  same(T.of(session(twin, T.edit({}, tk[1], { done: true }, twin[1], 1))).map(x => x.done), [false, true]);

  /* ---- 2.9.0 审查 D1 / R3-05：更新速览后，日期和勾不能跑到另一条相似的待办上 ---- */
  {
    const A = { kind: '作业', text: '完成 Tutorial 5 的第 1-3 题，下周一交', t: 300 }, B = { kind: '作业', text: '完成 Tutorial 6 的第 1-3 题，下周三交', t: 2400 };
    const s0 = session([A, B]);
    const a0 = T.of(s0)[0];
    const ed = T.edit({}, a0.key, { done: true, due: '2026-12-21', inDue: true }, a0.src, 1);
    const row = x => [x.text, x.done, x.due, x.inDue, x.orphan];
    // A 换了说法并指到相邻一句，B 一字没变：B 不能把 A 的日期领走；A 的日期留成「更新速览之前记下的」
    same(T.of(session([{ kind: '作业', text: '下周一前提交 Tutorial 5 前三道题', t: 360 }, B], ed)).filter(x => x.text === B.text).map(row), [[B.text, false, '', false, false]], 'Tutorial 6 不能显示 Tutorial 5 的截止日期');
    same(T.of(session([{ kind: '作业', text: '下周一前提交 Tutorial 5 前三道题', t: 360 }, B], ed)).filter(x => x.due).map(row), [[A.text, true, '2026-12-21', true, true]], '日期还在，留在原来那条上');
    // A 被 AI 删掉了，只剩 B
    same(T.of(session([B], ed)).map(row), [[B.text, false, '', false, false], [A.text, true, '2026-12-21', true, true]]);
    // 首页只放原来那条（它做完了所以不放）；换成没做完的再看
    const ed2 = T.edit({}, a0.key, { due: '2026-12-21', inDue: true }, a0.src, 1);
    same(T.upcoming(T.collect([session([B], ed2)], []), day(2026, 12, 15, 9)).map(x => x.text), [A.text], '首页显示的还是 Tutorial 5，不是 Tutorial 6');
    // 只差一个编号的，不管时间一样不一样都不是同一件事
    assert.equal(T.like(A, B), 0);
    assert.equal(T.like({ t: 300, text: 'Assignment 1 due Friday 5pm via Moodle' }, { t: 300, text: 'Assignment 2 due Friday 5pm via Moodle' }), 0, '同一句话里的 Assignment 1 和 2 也是两件事');
    assert.equal(T.like({ t: 10, text: '第三章课后习题周五交' }, { t: 12, text: '第四章课后习题周五交' }), 0, '汉字写的第几章也算编号');
    assert.equal(T.like({ t: 10, text: '第 3 章课后习题周五交' }, { t: 12, text: '第三章课后习题周五交。' }) > 0, true, '3 和 三 是同一个编号');
    assert.equal(T.like({ t: 100, text: 'Submit the group report part A by Monday' }, { t: 100, text: 'Submit the group report part B by Monday' }), 0, 'part A 和 part B 是两件事');
    // 一边只是多写了推算的日期：还是同一件事
    assert.equal(T.like({ t: 480, text: '下周五前交第 3 章练习' }, { t: 480, text: '下周五（12 月 25 日）前交第 3 章练习' }) > 0, true);
    // 时间隔得远的，只认一字不差的；隔一两分钟以内的还按文字像不像认
    assert.equal(T.like({ t: 300, text: '把小组名单用邮件发给助教老师' }, { t: 2400, text: '把小组名单用邮件发给助教老师们' }), 0, '隔了半个多小时、文字又不完全一样：不认');
    assert.equal(T.like({ t: 300, text: '把小组名单用邮件发给助教老师' }, { t: 2400, text: '把小组名单用邮件发给助教老师。' }), 4, '一字不差（标点不算）的照认');
    assert.equal(T.like({ t: 300, text: '把小组名单用邮件发给助教老师' }, { t: 360, text: '把小组名单用邮件发给助教老师们' }) > 0, true);
    same(Array.from(T.marks('完成 Tutorial 5 的第 1-3 题，第三章、十二月五日，做一下 part B，统一交')).sort(), ['1', '12', '3', '5', 'LB'], '「一下」「统一」里的一不算编号');

    // 认回按「最像的先配」：排在前面的一条不能把后面那条一字不差的改动抢走
    const P = { kind: '作业', text: '把小组报告的初稿发到 Moodle 论坛', t: 700 }, Q = { kind: '作业', text: '把小组报告的终稿发到 Moodle 论坛上', t: 760 };
    const edQ = T.edit({}, T.of(session([Q]))[0].key, { done: true }, Q, 1);
    same(T.of(session([P, Object.assign({}, Q, { t: 765 })], edQ)).map(x => [x.text, x.done]), [[P.text, false], [Q.text, true]]);

    // 撞键的一组（开头一样、时间一样 / 都没有时间）：速览重写后顺序反过来，勾选不能互换
    for (const [x, y] of [
      [{ kind: '作业', text: 'Read chapter 3 of the textbook before Monday' }, { kind: '作业', text: 'Read chapter 3 of the textbook before Friday and do Q1' }],
      [{ kind: '作业', text: 'Submit the group report part A by Monday', t: 100 }, { kind: '作业', text: 'Submit the group report part B by Friday', t: 100 }],
    ]) {
      const ks2 = T.keysOf([x, y]);
      assert.equal(ks2[1], ks2[0] + '#2', '这两条确实撞键');
      const e2 = T.edit({}, ks2[1], { done: true }, y, 1);                       // 勾掉第 2 条
      const flip = T.of(session([y, x], e2));
      same(flip.map(v => [v.text, v.done]), [[y.text, true], [x.text, false]], '顺序反过来以后，勾还在原来那条上');
      assert.equal(new Set(flip.map(v => v.key)).size, 2, '两条的键不能一样');
      // 再勾另一条：写进去以后两条各管各的
      const e3 = T.edit(e2, flip[1].key, { due: '2026-12-28', inDue: true }, flip[1].src, 2);
      same(T.of(session([y, x], e3)).map(v => [v.text, v.done, v.due]), [[y.text, true, ''], [x.text, false, '2026-12-28']]);
      same(T.of(session([x, y], e3)).map(v => [v.text, v.done, v.due]), [[x.text, false, '2026-12-28'], [y.text, true, '']], '再反回来也不串');
      // 只剩勾过的那条：勾还在
      same(T.of(session([y], e2)).map(v => [v.text, v.done, v.orphan]), [[y.text, true, false]]);
    }
    // 只剩没勾的那条，而且它排到了被勾那条原来的键上：编号对不上就不套
    const pa = { kind: '作业', text: 'Submit the group report part A by Monday', t: 100 }, pb = { kind: '作业', text: 'Submit the group report part B by Friday', t: 100 };
    const eA = T.edit({}, T.keysOf([pa, pb])[0], { done: true }, pa, 1);
    const onlyB = T.of(session([pb], eA));
    same(onlyB.map(v => [v.text, v.done, v.orphan]), [[pb.text, false, false], [pa.text, true, true]], 'part B 排到了 part A 的键上，也不能拿走 part A 的勾');
    assert.equal(new Set(onlyB.map(v => v.key)).size, 2, '没认回来的那条换了一个空着的键，勾它不会写到别人头上');
    const eB = T.edit(eA, onlyB[0].key, { done: true }, onlyB[0].src, 2);
    same(T.of(session([pb], eB)).map(v => [v.text, v.done, v.orphan]), [[pb.text, true, false], [pa.text, true, true]]);
  }
  console.log('OK 合成一张表：老录音照常；更新速览后勾选 / 日期 / 改的文字还在；速览里没有了但动过的留着；不相干的不乱套');
}

/* ====================================================================
   6. 汇总、首页合并排序、课程页分组
   ==================================================================== */
{
  const courses = [{ id: 'c1', name: 'ECO1010 Microeconomics', code: 'ECO1010' }, { id: 'c2', name: 'Accounting' }];
  const mk = (id, courseId, at, todos, patches) => {
    const s = { id, title: 'Lecture ' + id, courseId, startedAt: at, brief: { todos } };
    let e = {};
    T.of(s).forEach((x, i) => { if (patches[i]) e = T.edit(e, x.key, patches[i], x.src, patches[i].at || 50); });
    s.todoEdits = e;
    return s;
  };
  const now = day(2026, 12, 20, 9);
  const sessions = [
    mk('a', 'c1', day(2026, 12, 16), [{ t: 10, kind: '作业', text: 'A 作业' }, { t: 20, kind: '考试', text: 'A 考试' }, { t: 30, kind: '通知', text: 'A 通知' }, { t: 40, kind: '截止', text: 'A 过期很久' }],
      [{ due: '2026-12-25', inDue: true }, { due: '2026-12-22', inDue: true, done: true, at: 70 }, null, { due: '2026-12-10', inDue: true }]),
    mk('b', 'c2', day(2026, 12, 18), [{ t: 5, kind: '作业', text: 'B 作业' }, { t: 6, kind: '作业', text: 'B 刚过期' }, { t: 7, kind: '通知', text: 'B 不要了' }, { t: 8, kind: '作业', text: 'B 定了日期没进首页' }],
      [{ due: '2026-12-22', inDue: true }, { due: '2026-12-18', inDue: true }, { hidden: true, due: '2026-12-21', inDue: true }, { due: '2026-12-23' }]),
    mk('n', null, day(2026, 12, 19), [{ t: 1, kind: '作业', text: '没归课程的' }], [{ due: '2026-12-22', inDue: true }]),
    { id: 'old', title: '老录音', courseId: 'c1', startedAt: day(2026, 9, 1), segments: [] },
    null,
  ];
  const all = T.collect(sessions, courses);
  assert.equal(all.length, 9);
  same(all.filter(x => x.sid === 'a').map(x => [x.sTitle, x.courseId, x.course, x.courseName])[0], ['Lecture a', 'c1', 'ECO1010', 'ECO1010 Microeconomics']);
  same(all.filter(x => x.sid === 'b').map(x => x.course)[0], 'Accounting', '没有课程代码就用课程名');
  same(all.filter(x => x.sid === 'n').map(x => [x.courseId, x.course])[0], ['', ''], '没归课程的也算');

  // 首页：确认过日期 + 放进截止 + 没做完 + 没隐藏；过期 3 天内的还留着，更早的不占位
  const up = T.upcoming(all, now, 6);
  same(up.map(x => [x.text, x.due]), [['B 刚过期', '2026-12-18'], ['B 作业', '2026-12-22'], ['没归课程的', '2026-12-22'], ['A 作业', '2026-12-25']], '按日期排；同一天的按上课先后');
  same(T.upcoming(all, now, 2).map(x => x.text), ['B 刚过期', 'B 作业'], '最多 n 条');
  same(T.upcoming(all, day(2026, 12, 22, 0), 6).map(x => x.text), ['B 作业', '没归课程的', 'A 作业'], '过期超过 3 天：不再占首页的位置');
  assert.equal(up[1].dueMs, T.dayEnd('2026-12-22'));
  same(T.upcoming(null, now), []);

  // 和原有的截止日期（带钟点）排在一起：同一天里有钟点的在前，老师说的（只到哪一天）排在那天最后
  const moodle = [{ id: 'm1', name: 'Quiz 2', due: day(2026, 12, 22, 17) }, { id: 'm2', name: 'Essay', due: day(2026, 12, 19, 9) }, { id: 'm3', name: 'Final', due: day(2027, 1, 5, 9) }, { id: 'bad', name: '坏的', due: 'x' }];
  same(T.mergeAgenda(moodle, up).map(r => r.kind === 'dl' ? r.d.name : r.x.text), ['B 刚过期', 'Essay', 'Quiz 2', 'B 作业', '没归课程的', 'A 作业', 'Final']);
  same(T.mergeAgenda(moodle, []).map(r => r.d.id), ['m2', 'm1', 'm3'], '没有老师说的事：就是原来那几条');
  same(T.mergeAgenda(null, null), []);

  // 课程页的总表
  const b = T.board(all.filter(x => x.courseId === 'c1' || x.sid === 'b'));
  same(b.dated.map(x => x.text), ['A 过期很久', 'B 刚过期', 'B 作业', 'B 定了日期没进首页', 'A 作业'], '定了日期的按日期排（过期的在最前面，没放首页的也在）');
  same(b.undated.map(x => x.text), ['A 通知'], '没定日期的单列');
  same(b.done.map(x => x.text), ['A 考试'], '做完的另放');
  same(b.hidden.map(x => x.text), ['B 不要了']);
  same(T.board([]), { dated: [], undated: [], done: [], hidden: [] });

  // 冲突副本不重复算（由读摘要那一步过滤，这里只测认不认得出）
  assert.ok(T.isCopy({ id: 's1-cabc12', title: 'Week 3 Lecture（冲突副本）' }));
  assert.ok(!T.isCopy({ id: 's1-cabc12', title: 'Week 3 Lecture' }) && !T.isCopy({ id: 's1', title: '讲了什么是（冲突副本）' }) && !T.isCopy(null));
  console.log('OK 汇总：首页按日期合并排序（过期 3 天内还留着）、课程页分「定了日期 / 没定日期 / 做完」');
}

/* ====================================================================
   7. 日历文件
   ==================================================================== */
{
  const items = T.collect([session(TODOS, (() => {
    const p = T.of(session(TODOS));
    let e = T.edit({}, p[0].key, { due: '2026-12-31', inDue: true, text: '交第 3 章练习; 要求: a, b\\c\n第二行' }, p[0].src, 1);
    e = T.edit(e, p[1].key, { due: '2027-01-08', done: true }, p[1].src, 2);
    e = T.edit(e, p[2].key, { due: '2026-12-20', hidden: true }, p[2].src, 3);
    return e;
  })())], [{ id: 'c1', name: 'ECO1010 Microeconomics, 微观', code: 'ECO1010' }]);
  const evs = T.icsEvents(items, [{ id: 'm1', name: 'Quiz 2', course: 'ECO1010', due: Date.UTC(2026, 11, 22, 15, 59), url: 'https://moodle.example/quiz?id=2' }, { id: 'm2', name: '做完的', due: Date.UTC(2026, 11, 23), done: true }, { id: 'm3', name: '', due: 5 }, { id: 'm4', name: '坏的', due: 'x' }]);
  same(evs.map(e => e.summary), ['【作业】ECO1010 交第 3 章练习; 要求: a, b\\c 第二行', '【截止】ECO1010 Quiz 2'], '做完的、标了不要的、没名字的、日期坏的都不进日历');
  assert.ok(evs[0].description.includes('课程：ECO1010 Microeconomics, 微观') && evs[0].description.includes('来自课堂录音：Week 3 Lecture（2026-12-16 的课，录音 8:00）') && evs[0].description.includes('AI 整理的原文：' + TODOS[0].text) && evs[0].description.includes('请以老师原话为准'));
  const text = T.ics(evs, { now: Date.UTC(2026, 11, 20, 1, 2, 3), name: '听课本 · 即将截止' });

  // 行尾全是 CRLF，没有落单的 \n 或 \r；最后也以 CRLF 结束
  assert.ok(text.endsWith('END:VCALENDAR\r\n'));
  assert.ok(!/[^\r]\n/.test(text) && !/\r[^\n]/.test(text), '行尾必须是 CRLF');
  // 每一行不超过 75 个字节；续行以一个空格开头，拼回去和折之前一样
  const lines = text.split('\r\n');
  for (const l of lines) assert.ok(Buffer.byteLength(l, 'utf8') <= 75, '一行不能超过 75 字节：' + l);
  assert.ok(lines.some(l => l.startsWith(' ')), '长的行要折');
  assert.ok(!text.includes('\uFFFD'));
  const un = text.replace(/\r\n /g, '').split('\r\n');
  same(un.slice(0, 5), ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//tingkeben//todos//ZH', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:听课本 · 即将截止']);
  // 全天事件：DTEND 是第二天（这里正好跨年）
  const first = un.slice(un.indexOf('BEGIN:VEVENT'), un.indexOf('END:VEVENT') + 1);
  same(first.slice(0, 5), ['BEGIN:VEVENT', 'UID:' + T.uidOf(items[0]), 'DTSTAMP:20261220T010203Z', 'DTSTART;VALUE=DATE:20261231', 'DTEND;VALUE=DATE:20270101']);
  // 文字转义：反斜杠、分号、逗号、换行
  assert.equal(first[5], 'SUMMARY:【作业】ECO1010 交第 3 章练习\\; 要求: a\\, b\\\\c 第二行');
  assert.ok(first[6].startsWith('DESCRIPTION:课程：ECO1010 Microeconomics\\, 微观\\n来自课堂录音：Week 3 Lecture（2026-12-16 的课\\，录音 8:00）\\nAI 整理的原文：') || first[6].startsWith('DESCRIPTION:课程：ECO1010 Microeconomics\\, 微观\\n来自课堂录音：Week 3 Lecture（2026-12-16 的课，录音 8:00）\\nAI 整理的原文：'), first[6]);
  assert.equal(T.icsEsc('a\\b;c,d\r\ne\nf\rg\u0007h'), 'a\\\\b\\;c\\,d\\ne\\nf\\ngh');
  // 有具体钟点的（原有的截止日期）：UTC 时间，占截止前的一刻钟
  const second = un.slice(un.lastIndexOf('BEGIN:VEVENT'));
  assert.ok(second.includes('DTSTART:20261222T154400Z') && second.includes('DTEND:20261222T155900Z') && second.includes('SUMMARY:【截止】ECO1010 Quiz 2'));
  assert.ok(second.includes('DESCRIPTION:https://moodle.example/quiz?id=2\\n来自听课本的「即将截止」。'));
  assert.equal(un.filter(l => l === 'BEGIN:VEVENT').length, 2); assert.equal(un.filter(l => l === 'END:VEVENT').length, 2);

  // UID：同一条每次都一样（改了日期、改了文字也一样），不同的条目不一样，只有安全的字符
  const again = T.collect([session(TODOS, { [items[0].key]: { due: '2027-02-01', text: '换了文字', src: items[0].src } })], []);
  assert.equal(T.uidOf(again[0]), T.uidOf(items[0]), '改日期 / 改文字不换 UID');
  assert.notEqual(T.uidOf(items[1]), T.uidOf(items[0]));
  assert.notEqual(T.uidOf(Object.assign({}, items[0], { sid: 's2' })), T.uidOf(items[0]), '另一段录音里一样的话是另一条');
  assert.match(T.uidOf(items[0]), /^todo-[0-9a-f]{16}@tingkeben$/);
  // 折行不把一个字劈开：全是汉字 / 表情的长行
  const long = 'SUMMARY:' + '截止日期'.repeat(30) + '😀'.repeat(10);
  const folded = T.icsFold(long);
  for (const l of folded.split('\r\n')) assert.ok(Buffer.byteLength(l, 'utf8') <= 75);
  assert.equal(folded.replace(/\r\n /g, ''), long);
  assert.equal(T.icsFold('SHORT'), 'SHORT');
  // 空的、坏的事件不出错
  assert.equal(T.ics([], {}).split('\r\n').filter(Boolean).pop(), 'END:VCALENDAR');
  assert.ok(!T.ics([null, { uid: '' }, { uid: 'a', day: '2026-02-30' }, { uid: 'b' }], {}).includes('VEVENT'));
  assert.ok(T.ics([{ uid: 'a b;c\r\nX:1', day: '2026-12-25', summary: 'x' }], {}).includes('UID:abcX1\r\n'), 'UID 里的怪字符去掉，不能借换行塞进别的字段');
  console.log('OK 日历文件：全天事件（DTEND 是第二天）、UID 稳定、文字转义、按字节折行不劈字、行尾 CRLF');
}

/* ====================================================================
   8. 画出来的 HTML：来自 AI / 学生 / 录音标题的文字都转义
   ==================================================================== */
{
  const evil = '<img src=x onerror="window.__xss=1">';
  const s = session([{ t: 480, kind: '作业', text: evil + ' 12 月 25 日交' }, { t: 600, kind: '考试', text: '第二条' }, { kind: '通知', text: '第三条' }], null, { title: evil });
  const p = T.of(s);
  s.todoEdits = T.edit(T.edit(T.edit({}, p[0].key, { due: '2026-12-25', inDue: true, text: evil + '"改过' }, p[0].src, 1), p[1].key, { done: true }, p[1].src, 2), p[2].key, { hidden: true }, p[2].src, 3);
  const now = day(2026, 12, 20);
  const card = T.cardHtml(s, now);
  assert.ok(!card.includes('<img') && card.includes('&lt;img src=x onerror=&quot;window.__xss=1&quot;&gt;&quot;改过'), '卡片里的文字要转义');
  assert.ok(card.includes(`data-td="${p[0].key}"`) && !/[<>"'&]/.test(p[0].key), '自己算出来的键里没有要转义的字符');
  // 键也可能是库里存着的（别的设备、以后的版本写的）：放进属性照样转义
  const odd = T.cardHtml(session([], { '"><img src=x onerror=1>': { done: true, src: { kind: '作业', text: '怪键' } } }), now);
  assert.ok(odd.includes('data-td="&quot;&gt;&lt;img src=x onerror=1&gt;"') && !odd.includes('<img'), '键放进属性也要转义');
  assert.equal((card.match(/<li class="td-item/g) || []).length, 2, '标了不要的不画');
  assert.ok(card.includes('class="td-item done"') && card.includes('aria-checked="true"') && card.includes('aria-checked="false"'));
  assert.ok(card.includes('截止 12 月 25 日 周五 · 还剩 5 天') && card.includes('>改日期</button>') && card.includes('有 1 条被你标成「不要了」'));
  assert.ok(card.includes('<button type="button" class="tref" data-t="480">8:00</button>'), '时间按钮还是卡片原来那种（点了跳到那一句）');
  assert.ok(card.includes('id="bf-copy-todos"'));
  assert.equal(T.cardHtml(session(null)), '', '没有速览、没有改动：不画这一块');
  assert.equal(T.cardHtml(session([])), '');
  const plain = T.cardHtml(session(TODOS), now);
  assert.equal((plain.match(/>加进截止<\/button>/g) || []).length, 3, '还没定日期的每条都有「加进截止」');
  assert.ok(!plain.includes('td-due') && !plain.includes('td-hidden'));

  const items = T.collect([s], [{ id: 'c1', name: evil, code: evil }]);
  const row = T.agendaRow(T.upcoming(items, now)[0], () => '<svg></svg>', now);
  assert.ok(!row.includes('<img') && row.includes('data-sid="s1"') && row.includes('12月<b>25</b>') && row.includes('还剩 5 天') && row.includes('听原话 8:00') && row.includes('data-td-act="off"'), row);
  const board = T.boardHtml(items, now);
  assert.ok(!board.includes('<img') && board.includes('定了日期的<span>1</span>') && board.includes('做完的 <span>1</span>') && board.includes('都放回来') && !board.includes('disabled'));
  assert.ok(T.boardHtml([], now).includes('还没有老师交代的事'));
  assert.ok(T.boardHtml(T.collect([session(TODOS)], []), now).includes('data-td-act="ics" disabled'), '一条定了日期的都没有：「存进日历」点不了');
  console.log('OK 画出来的 HTML：文字和属性都转义；做完 / 不要了 / 定了日期各有各的样子');
}

console.log('全部通过：check_todos');
