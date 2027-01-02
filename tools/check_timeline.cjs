/* 仅使用 Node 自带模块，不需要网络、浏览器或 API key。
   验证 timeline.js：认时间、格式化、按时间找句子 / 章节、把文字里的时间拆出来、换成按钮（用一个极简的假 DOM）。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = path.join(__dirname, '..', 'timeline.js');
const src = fs.readFileSync(file, 'utf8');
const Timeline = vm.runInNewContext(src + '\nTimeline', {});
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);

/* ---------- 源码本身 ---------- */
assert.ok(!/\(\?<[=!]/.test(src), 'timeline.js 里不能有正则 lookbehind（老 iPadOS 解析不了）');
console.log('OK 源码里没有 lookbehind');

/* ---------- parse ---------- */
const parses = [
  ['12:30', 750], ['[12:30]', 750], ['（12:30）', 750], ['【12:30】', 750], ['(12:30)', 750], [' 12:30 ', 750],
  ['1:02:03', 3723], ['75:10', 4510], ['0:00', 0], ['12:30:45', 45045], ['12：30', 750],
  [750, 750], ['750', 750], [0, 0], [12.6, 13], ['12.4', 12],
  // 认不出
  ['', null], ['   ', null], ['abc', null], ['12:60', null], ['1:60:00', null], ['1:2', null], ['12:30 左右', null],
  ['12:30:45:10', null], [-5, null], [NaN, null], [Infinity, null], [null, null], [undefined, null], [{}, null], [[750], null], [true, null],
];
for (const [x, want] of parses) assert.equal(Timeline.parse(x), want, 'parse(' + JSON.stringify(x) + ')');
console.log('OK parse：各种括号、时分秒、纯秒数，以及认不出的写法');

/* ---------- fmt（和 app.js 的 fmtTime 逐个对比） ---------- */
const appSrc = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const fmtLine = appSrc.split('\n').find(l => l.startsWith('const fmtTime = '));
assert.ok(fmtLine, 'app.js 里没找到 fmtTime');
const fmtTime = vm.runInNewContext(fmtLine + '\nfmtTime', {});
for (const t of [0, 1, 9, 59, 60, 61, 599, 600, 750, 3599, 3600, 3723, 36000, 86399, 12.4, 12.6, 59.5, 3599.6, -3])
  assert.equal(Timeline.fmt(t), fmtTime(t), 'fmt(' + t + ')');
assert.equal(Timeline.fmt(750), '12:30');
assert.equal(Timeline.fmt(3723), '1:02:03');
assert.equal(Timeline.fmt(undefined), '0:00');
assert.equal(Timeline.fmt('abc'), '0:00');
for (const t of [0, 59, 750, 3723, 45045]) assert.equal(Timeline.parse(Timeline.fmt(t)), t, 'fmt 再 parse 回来 ' + t);
console.log('OK fmt：和 fmtTime 同格式，parse 能读回来');

/* ---------- indexAt / chapterAt ---------- */
const segs = [0, 10, 20, 20, 35, 100].map(t => ({ t }));
same([-5, 0, 5, 10, 19.9, 20, 34, 35, 99, 100, 1e6].map(t => Timeline.indexAt(segs, t)), [-1, 0, 0, 1, 1, 3, 3, 4, 4, 5, 5]);
assert.equal(Timeline.indexAt([], 10), -1);
assert.equal(Timeline.indexAt(null, 10), -1);
assert.equal(Timeline.indexAt(segs, NaN), -1);
assert.equal(Timeline.indexAt(segs, '20'), -1);
assert.equal(Timeline.indexAt([{ t: 5 }], 4), -1);
assert.equal(Timeline.indexAt([{ t: 5 }], 5), 0);
const big = Array.from({ length: 5000 }, (_, i) => ({ t: i * 3 }));
for (const t of [0, 1, 2, 3, 7499, 14997, 14999, 20000]) assert.equal(Timeline.indexAt(big, t), Math.min(4999, Math.floor(t / 3)), '二分 ' + t);
const chapters = [{ t: 0, title: 'a' }, { t: 300, title: 'b' }, { t: 900, title: 'c' }];
same([0, 299, 300, 899, 900, 5000].map(t => Timeline.chapterAt(chapters, t)), [0, 0, 1, 1, 2, 2]);
assert.equal(Timeline.chapterAt([{ t: 60 }], 30), -1);
assert.equal(Timeline.chapterAt([], 30), -1);
assert.equal(Timeline.chapterAt(undefined, 30), -1);
console.log('OK indexAt / chapterAt：二分、相同时间取最后一个、空表和越界');

/* ---------- snap ---------- */
same([0, 4, 5, 6, 14, 15, 16, 27, 28, 99, 100, 150, 190].map(t => Timeline.snap(segs, t)), [0, 0, 0, 10, 10, 10, 20, 20, 35, 100, 100, 100, 100]);
assert.equal(Timeline.snap(segs, 191), null, '比最后一句晚 90 秒以上');
assert.equal(Timeline.snap(segs, 130, 20), null, '自定义 slack');
assert.equal(Timeline.snap(segs, 120, 20), 100);
assert.equal(Timeline.snap([], 10), null);
assert.equal(Timeline.snap(null, 10), null);
assert.equal(Timeline.snap(segs, null), null);
assert.equal(Timeline.snap(segs, NaN), null);
assert.equal(Timeline.snap(segs, -1), null);
assert.equal(Timeline.snap(segs, '10'), null);
assert.equal(Timeline.snap([{ t: 40 }, { t: 60 }], 3), 40, '比第一句还早：吸到第一句');
console.log('OK snap：吸到最近一句、太晚 / 非法 / 空表返回 null');

/* ---------- split ---------- */
const times = (text, opts) => Timeline.split(text, opts).filter(p => p.t != null).map(p => p.t);
const labels = (text, opts) => Timeline.split(text, opts).filter(p => p.t != null).map(p => p.label);
const back = (text, opts) => Timeline.split(text, opts).map(p => (p.t != null ? p.label : p.text)).join('');

same(Timeline.split(''), []); same(Timeline.split(null), []); same(Timeline.split(undefined), []);
same(Timeline.split('没有时间的一句话'), [{ text: '没有时间的一句话' }]);
same(Timeline.split('老师讲了机会成本（录音 12:30）。'), [{ text: '老师讲了机会成本（录音 ' }, { t: 750, label: '12:30' }, { text: '）。' }]);
same(Timeline.split('[12:30]'), [{ text: '[' }, { t: 750, label: '12:30' }, { text: ']' }]);

// ① 「录音」之后 12 个字以内
same(times('（录音 12:30）'), [750]);
same(times('录音第 2 段 1:02:03 讲了这个'), [3723]);
same(times('见录音12:30'), [750]);
same(times('录音里大概在 75:10 的地方'), [4510]);
same(times('录音一二三四五六七八九十一二12:30'), [750], '正好 12 个字');
same(times('录音一二三四五六七八九十一二三12:30'), [], '13 个字，太远');
same(times('录音很清楚。老师在 12:30 说'), [], '中间隔了句号');
same(times('录音好吗？12:30 见'), [], '中间隔了问号');
same(times('录音！12:30'), [], '中间隔了叹号');
same(times('录音\n12:30'), [], '中间隔了换行');
same(times('老师在 12:30 说'), [], '没有「录音」也没有括号');
same(times('下午 3:30 交作业，比例 16:09'), [], '普通钟点和比例');

// ② 紧跟在左括号后面
same(times('[12:30] 讲到这里'), [750]);
same(times('【12:30】讲到这里'), [750]);
same(times('(12:30) and then'), [750]);
same(times('（12:30 左右）讲到这里'), [750]);
same(times('[ 1:02:03 ]'), [3723]);
same(times('（大约 12:30）'), [], '括号后面先是别的字');
same(times('（见第 3 页，12:30）'), [], '不是紧跟括号');
same(times('12:30] 讲到这里'), [], '只有右括号');

// ③ 一串时间 / 时间段
same(times('（录音 12:30、15:20 和 1:02:03）'), [750, 920, 3723]);
same(times('[12:30-13:00]'), [750, 780]);
same(times('[12:30 ~ 13:00]'), [750, 780]);
same(times('【12:30—13:00】'), [750, 780]);
same(times('（录音 12:30 至 13:00，14:10 及 15:00 到 15:30）'), [750, 780, 850, 900, 930]);
same(times('[12:30] 然后 13:00'), [750], '中间隔着别的字，不算一串');
same(times('[12:30]、13:00'), [750], '中间隔着右括号');
same(times('12:30、13:00'), [], '第一个就没认出来，后面的也不算');
same(times('[12:60]、13:00'), [], '前一个不是合法时间');

// ④ loose
same(times('老师在 12:30 说，后来 1:02:03 又说', { loose: true }), [750, 3723]);
same(times('12:30', { loose: true }), [750]);
same(times('下午 3:30', { loose: true }), [], '带「下午」的是钟点，不是录音时间');
// loose 兜底不认钟点和比例（回答「有没有布置作业」时几乎必然出现截止钟点，点了会跳到录音第 17 分钟，误导）
for (const clock of ['老师说作业周五 17:00 前交到 Moodle', 'Tutorial 在 Friday 5:00 pm', 'Tutorial on Fri 5:00 p.m. sharp', 'Deadline: 23:59 on Sunday', '下周二的课改到 10:30 开始',
  '借贷比例是 1:20', '12 月 3 日 17:00 截止', '作业 23:59 之前提交', 'The quiz is due 11:59', '明天 9:00 上课', 'debt to equity ratio of 1:20'])
  same(times(clock, { loose: true, max: 4500 }), [], '钟点 / 比例不该变成录音时间：' + clock);
// 但写明是录音位置的照认：规则 ①②③ 优先于上面的排除
same(times('老师在（录音 17:00）讲了这次作业的具体要求，交作业的时间是周五 17:00 前', { loose: true, max: 4500 }), [1020]);
same(times('周五的作业要求见 [40:10]', { loose: true, max: 4500 }), [2410]);
same(times('老师在 12:30 讲了定义，35:05 又举了例子', { loose: true, max: 4500 }), [750, 2105]);
same(times('The teacher explains this at 12:30 and again around 40:10.', { loose: true, max: 4500 }), [750, 2410]);
same(times('Sunny example at 5:10 shows the sum', { loose: true }), [310], 'sun 只在是单独一个词（星期缩写）时才算');
same(times('现金日记账的登记方法老师在现金日记账 12:30 讲过', { loose: true, max: 4500 }), [750], '「日记账」的日不是日期');
same(times('3 号 9:00 交，另见 12 月 3 日 17:00', { loose: true, max: 4500 }), [], '带日期的是钟点');
same(times('老师在 12:30 说', {}), []);
same(times('老师在 12:30 说', { loose: false }), []);

// 前后紧挨数字 / 冒号 / 小数点的都不算（loose 也一样）
for (const bad of ['比例 3:1', '3.12:30', '12:30:45:10', '1234:56', '12:345', 'v1.2:30', '0:5', '12:75', '1:75:00', '12:30:', ':12:30', '2026-12-30T10:12:30:00'])
  same(times(bad, { loose: true }), [], '不该认成时间：' + bad);
same(times('12:30:45', { loose: true }), [45045], 'h:mm:ss');
same(labels('[12:30:45]'), ['12:30:45']);
same(times('[112:30]'), [6750], '三位数分钟');
same(times('（录音 12:30:45:10）'), []);
same(times('（录音 3.12:30）'), []);
same(times('12:30。13:00.', { loose: true }), [750, 780], '后面是句号没关系');

// max
same(times('[12:30] [50:00]', { max: 1800 }), [750], '超过 max + 30 的不算');
same(times('[30:30] [30:31]', { max: 1800 }), [1830], '正好 max + 30 还算');
same(times('（录音 50:00、12:30）', { max: 1800 }), [750], '被 max 挡掉的不算，但后面仍在「录音」12 个字以内');
same(times('[50:00]、12:30', { max: 1800 }), [], '被 max 挡掉的不能当一串的开头');
same(times('[50:00]', { max: 0 }), []);
same(times('[0:20]', { max: 0 }), [20]);
same(times('[50:00]', {}), [3000]);

// 拆了再拼回去必须一字不差
for (const s of ['（录音 12:30、15:20 和 1:02:03）之后', '[12:30-13:00] 比例 3:1，录音第 2 段 1:02:03。', '12:30:45:10 [12:30]\n（12:30 左右）', 'a[0:00]b'])
  for (const o of [undefined, {}, { loose: true }, { max: 600 }]) assert.equal(back(s, o), s, '拼回原文 ' + s);
same(Timeline.split('a[0:00]b'), [{ text: 'a[' }, { t: 0, label: '0:00' }, { text: ']b' }], 't = 0 也是时间');
// 连续调用不串状态
same(times('[12:30]'), [750]); same(times('[12:30]'), [750]);
// 非字符串
same(times(1230, { loose: true }), []);
console.log('OK split：四条规则的正例反例、max、边界');

/* ---------- linkify（极简假 DOM） ---------- */
class TextNode { constructor(v) { this.nodeType = 3; this.nodeValue = v; this.parentNode = null; } get textContent() { return this.nodeValue; } }
class El {
  constructor(tag) {
    this.nodeType = 1; this.tagName = tag.toUpperCase(); this.childNodes = []; this.parentNode = null; this.attrs = {}; this.className = '';
    const self = this;
    this.classList = { contains: c => self.className.split(/\s+/).includes(c) };
    this.ownerDocument = doc;
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  append(...kids) { for (const k of kids) { const n = typeof k === 'string' ? new TextNode(k) : k; n.parentNode = this; this.childNodes.push(n); } return this; }
  insertBefore(n, ref) { const i = this.childNodes.indexOf(ref); assert.ok(i >= 0, 'insertBefore 的参照节点不在这里'); n.parentNode = this; this.childNodes.splice(i, 0, n); return n; }
  removeChild(n) { const i = this.childNodes.indexOf(n); assert.ok(i >= 0, 'removeChild 的节点不在这里'); this.childNodes.splice(i, 1); n.parentNode = null; return n; }
  set textContent(v) { this.childNodes = []; this.append(String(v)); }
  get textContent() { return this.childNodes.map(n => n.textContent).join(''); }
  all(pred, out = []) { for (const n of this.childNodes) if (n.nodeType === 1) { if (pred(n)) out.push(n); n.all(pred, out); } return out; }
}
const doc = { createElement: tag => new El(tag), createTextNode: v => new TextNode(v) };
const el = (tag, cls, ...kids) => { const e = new El(tag); e.className = cls || ''; return e.append(...kids); };
const trefs = root => root.all(n => n.tagName === 'BUTTON' && n.className === 'tref');

let root = el('div', '',
  el('p', '', '老师讲了机会成本（录音 12:30、15:20）。', el('b', '', '重点 [1:02:03]'), ' 比例 3:1，另见 40:00。'),
  el('pre', '', '[12:30] 代码块里的不动'),
  el('p', '', el('code', '', '[12:30]'), el('a', '', '[12:30] 链接'), el('button', '', '[12:30] 按钮'), el('span', 'tref', '[12:30]'), el('span', 'x tref y', '（录音 12:30）')),
  el('p', '', '没有时间'),
);
// 紧包着时间的那对括号（[1:02:03]）换成按钮后收掉：按钮本身就是个小框，两边再各留半个括号不好看，换行时还会拆开。
// 括号里只多了「录音」两个字的（2.11）也整个收掉，不然剩下「（录音 [12:30] ）」
const before = root.textContent.replace('重点 [1:02:03]', '重点 1:02:03').replace('（录音 12:30、15:20）。', '12:30 15:20。');
assert.equal(Timeline.linkify(root, {}), 3);
assert.equal(root.textContent, before, '换成按钮后，除了紧包着时间的那对括号，文字一个字不变');
let made = trefs(root);
same(made.map(b => [b.attrs['data-t'], b.textContent, b.attrs.type]), [['750', '12:30', 'button'], ['920', '15:20', 'button'], ['3723', '1:02:03', 'button']]);
assert.equal(made[2].parentNode.tagName, 'B', '嵌套元素里的也换');
assert.equal(root.childNodes[1].childNodes.length, 1, 'pre 里的没动');
assert.equal(root.childNodes[2].all(n => n.className === 'tref' && n.tagName === 'BUTTON').length, 0, 'code / a / button / .tref 里的没动');
assert.equal(Timeline.linkify(root, {}), 0, '再跑一遍不会重复换');
assert.equal(root.textContent, before);

root = el('div', '', el('p', '', '老师在 12:30 说，后来 50:00 又说，比例 3:1'));
assert.equal(Timeline.linkify(root), 0, '默认不认孤立的时间');
assert.equal(Timeline.linkify(root, { loose: true, max: 1800 }), 1, 'loose + max');
same(trefs(root).map(b => b.attrs['data-t']), ['750']);

root = el('div', '', el('p', '', '见 [12:30]、【13:00】 和 ( 14:00 )，大概 (15:00 左右)，（录音 0:30）那句，[16:00 开始'));
assert.equal(Timeline.linkify(root, {}), 6);
assert.equal(root.textContent, '见 12:30、13:00 和 14:00，大概 (15:00 左右)，0:30那句，[16:00 开始', '括号里只有时间（或者只多了「录音」）才收掉括号；还有别的字、或者括号不成对的不动');
same(trefs(root).map(b => b.textContent), ['12:30', '13:00', '14:00', '15:00', '0:30', '16:00']);

// 整个括号换掉：几种写法都认，括号里还有别的字的不动
for (const [t, want, n] of [
  ['甲（第 2 段录音 12:30）乙', '甲12:30乙', 1], ['甲（录音第2段 12:30）乙', '甲12:30乙', 1], ['甲（录音：12:30，录音 15:20）乙', '甲12:30 15:20乙', 2], ['甲(录音 1:02:03)乙', '甲1:02:03乙', 1],
  ['甲（录音 12:30 附近）乙', '甲（录音 12:30 附近）乙', 1], ['甲（见录音 12:30）乙', '甲（见录音 12:30）乙', 1], ['甲（录音 12:30 和课件第 3 页）乙', '甲（录音 12:30 和课件第 3 页）乙', 1], ['甲（录音 12:30', '甲（录音 12:30', 1],
]) { root = el('div', '', t); assert.equal(Timeline.linkify(root, {}), n, t); assert.equal(root.textContent, want); }
// 2.11 问 AI 的新回答：时间要正好是某一句的开头才变按钮（ok），对不上的留成普通文字，括号也留着
{
  const said = new Set([750, 920]), ok = t => said.has(t);
  root = el('div', '', '对的（录音 12:30），差一秒（录音 12:31），一对一错（录音 15:20、15:21）');
  assert.equal(Timeline.linkify(root, { loose: true, ok }), 2);
  assert.equal(root.textContent, '对的12:30，差一秒（录音 12:31），一对一错（录音 15:20、15:21）');
  same(trefs(root).map(b => b.attrs['data-t']), ['750', '920']);
  root = el('div', '', '差一秒（录音 12:31）'); assert.equal(Timeline.linkify(root, { loose: true }), 1, '不传 ok 的（老回答、速览、待办）规则照旧');
}

root = el('div', '', '[0:05] 直接挂在 root 下的文字');
assert.equal(Timeline.linkify(root, {}), 1);
same(root.childNodes.map(n => (n.nodeType === 3 ? n.nodeValue : '<' + n.attrs['data-t'] + '>')), ['<5>', ' 直接挂在 root 下的文字']);   // 那对括号收掉了，也不留空的文字节点

assert.equal(Timeline.linkify(null), 0);
assert.equal(Timeline.linkify(undefined, { loose: true }), 0);
assert.equal(Timeline.linkify(el('div', ''), {}), 0);
assert.equal(Timeline.linkify({}, {}), 0);
// 没有 ownerDocument 时用全局 document
const T2 = vm.runInNewContext(src + '\nTimeline', { document: doc });
root = el('div', '', '（录音 12:30）'); root.ownerDocument = null;
assert.equal(T2.linkify(root, {}), 1);
root = el('div', '', '（录音 12:30）'); root.ownerDocument = null;
assert.equal(Timeline.linkify(root, {}), 0, '没有 document 时不报错');
console.log('OK linkify：换成 .tref 按钮、跳过 code / pre / a / button / .tref、不重复换');

/* rows：收不到声音的时段（micLost）按时间插一行；没有就原样返回 */
{
  const segs = [{ t: 0, en: 'a' }, { t: 100, en: 'b' }, { t: 160, en: 'c' }], lost = Object.freeze([{ t: 400, secs: 150 }, { t: 120, secs: 35.4 }, null, { t: 5 }]);
  assert.equal(Timeline.rows({ segments: segs }), segs); assert.equal(Timeline.rows({ segments: segs, micLost: [] }), segs); same(Timeline.rows(null), []); same(Timeline.rows({ micLost: '坏的' }), []);
  const out = Timeline.rows({ segments: segs, micLost: lost });
  same(out.map(g => [g.t, g.zh || g.en]), [[0, 'a'], [100, 'b'], [120, '（这里约 35 秒没收到声音，没有录到）'], [160, 'c'], [400, '（这里约 3 分钟没收到声音，没有录到）']]);
  assert.ok(out[2].gap && out[2].lost); assert.equal(segs.length, 3, '原来的转写不动');
  console.log('OK rows：没收到声音的时段按时间占一行');
}
// 复制全文、AI 资料包、速览、问 AI 都要走 rows，不然看的人以为那一段没讲东西
for (const [f, re] of [['app.js', /function sessionTranscript\(s\) \{\s*return Timeline\.rows\(s\)/], ['export.js', /return Timeline\.rows\(s\)\.map/], ['brief.js', /Timeline\.rows\(s\)/], ['study.js', /Timeline\.rows\(s\)/]])
  assert.match(fs.readFileSync(path.join(__dirname, '..', f), 'utf8'), re, f);

console.log('全部通过：check_timeline');
