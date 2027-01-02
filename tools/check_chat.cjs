/* 仅使用 Node 自带模块和假数据，不联网、不需要 API key，也不碰浏览器。
   验证 study.js 里「问 AI」不碰界面的那几块小逻辑：
     1. 追问建议标签 <追问>…</追问>：从回答里摘干净（完整的、写到一半的、没有的、各种分隔符）
     2. Chat.fitTranscripts：录音太长放不下时的三步降级（{ briefs: true }），以及不传第三个参数时和 2.7.2 一字不差
   study.js 整个文件要浏览器环境才跑得起来，这里只把 Chat 开头那段纯函数截出来求值。
   不衡量真实模型会不会老老实实按格式写追问。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const src = read('study.js');

assert.ok(!/\(\?<[=!]/.test(src), 'study.js 里不能有正则 lookbehind（老 iPadOS 解析不了，整个脚本都会挂）');

/* ---------- 把 Chat 开头的纯函数截出来 ---------- */
const from = src.indexOf('const Chat = (() => {');
const to = src.indexOf('\n  async function buildContext(', from);
assert.ok(from >= 0 && to > from, '在 study.js 里没找到 Chat 开头到 buildContext 之间的那段（函数改名或挪位置了？）');
const pure = src.slice(from, to) + '\n  return { segLine, fitTranscripts, peelNext, hideNext, clipSession, saidIn };\n})();\nChat';
// 和 app.js 的 fmtTime 同一个写法
const fmtTime = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
const fakeBrief = { text: s => (s && s.brief ? '总结：' + s.brief.tldr : '') };
const load = extra => vm.runInNewContext(pure, Object.assign({ fmtTime }, extra));
const Chat = load({ Brief: fakeBrief });
const ChatNoBrief = load({});   // brief.js 没加载时（typeof Brief === 'undefined'）

// study.js 对外确实把这几个挂在 Chat 上
assert.match(src, /return \{ mount, setQuote, fitTranscripts, peelNext, hideNext, CTX \};/, 'Chat 要对外提供 fitTranscripts / peelNext / hideNext');

/* ====================================================================
   1. 追问标签
   ==================================================================== */
const { peelNext, hideNext } = Chat;
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);

// 完整的标签
same(peelNext('答案是 A。\n\n<追问>为什么不是 B？｜能举个例子吗？｜这个会考吗？</追问>'),
  { text: '答案是 A。', next: ['为什么不是 B？', '能举个例子吗？', '这个会考吗？'] }, '完整标签');
same(peelNext('答案是 A。\n<追问>为什么不是 B？｜能举个例子吗？</追问>\n'), { text: '答案是 A。', next: ['为什么不是 B？', '能举个例子吗？'] }, '标签后面还有换行');

// 几种分隔符：全角竖线、半角竖线、换行；前面带序号 / 短横线的也认
same(peelNext('正文<追问>问题一|问题二｜问题三</追问>').next, ['问题一', '问题二', '问题三'], '半角和全角竖线混着用');
same(peelNext('正文\n<追问>\n1. 问题一\n2、问题二\n- 问题三\n</追问>').next, ['问题一', '问题二', '问题三'], '一行一个、带序号');
same(peelNext('正文<追问> 问题一 ｜｜  ｜ 问题二 </追问>').next, ['问题一', '问题二'], '空的那几格不要');
same(peelNext('正文<追问>一｜二｜三｜四｜五</追问>').next, ['一', '二', '三'], '最多 3 个');
same(peelNext('正文<追问>一样｜一样｜另一个</追问>').next, ['一样', '另一个'], '重复的只留一个');
same(peelNext('正文<追问>' + '很'.repeat(41) + '｜' + '好'.repeat(40) + '</追问>').next, ['好'.repeat(40)], '超过 40 个字的不要，刚好 40 个字的要');
same(peelNext('正文<追问>**加粗**的<b>问题</b>和 `code`？</追问>').next, ['加粗的问题和 code？'], '问题当纯文字显示：夹的 HTML 标签、Markdown 加粗和反引号去掉');
same(peelNext('正文<追问>-1 是什么意思？｜10.5 是怎么算出来的？｜* 号代表什么？</追问>').next, ['-1 是什么意思？', '10.5 是怎么算出来的？', '号代表什么？'], '负数和小数开头的问题不当成序号删掉');
same(peelNext('正文<追问>1.问题一｜2) 问题二｜3）问题三</追问>').next, ['问题一', '问题二', '问题三'], '序号后面没空格也认');

// 没有标签：正文一个字不动（只去掉结尾的空白）
for (const t of ['就是普通回答。', '当 a < b 时成立，<b>注意</b>符号', '| 表头 | 表头 |\n|---|---|\n| 1 ｜ 2 |', '他追问了一句：为什么？', '```html\n<div>追问</div>\n```']) {
  same(peelNext(t), { text: t, next: [] }, '没有标签时不动正文：' + t);
  assert.equal(hideNext(t), t, '没有标签时流式显示也不动：' + t);
}
same(peelNext('结尾有空行\n\n'), { text: '结尾有空行', next: [] });
same(peelNext(''), { text: '', next: [] });
same(peelNext(null), { text: '', next: [] });
same(peelNext(undefined), { text: '', next: [] });
same(peelNext('<追问>只有追问？</追问>'), { text: '', next: ['只有追问？'] }, '整个回答只有标签');

// 写法不太标准的标签
same(peelNext('正文＜追问＞问题一｜问题二＜/追问＞'), { text: '正文', next: ['问题一', '问题二'] }, '全角尖括号');
same(peelNext('正文< 追问 >问题一｜问题二< / 追问 >'), { text: '正文', next: ['问题一', '问题二'] }, '标签里多打了空格');
same(peelNext('正文</追问>'), { text: '正文', next: [] }, '只剩一个收尾标签');
same(peelNext('前半句<追问>问题一？</追问>后半句<追问>问题二？</追问>'), { text: '前半句后半句', next: ['问题一？', '问题二？'] }, '写了两个标签');

// 只有开头、没有收尾（回答被截断）：从 <追问> 起都不算正文；最后一个问题多半没写完
same(peelNext('正文\n<追问>问题一｜问题二'), { text: '正文', next: ['问题一'] }, '没收尾：最后半个问题不要');
same(peelNext('正文\n<追问>问题一｜问题二？'), { text: '正文', next: ['问题一', '问题二？'] }, '没收尾，但最后一个以问号结束，算写完了');
same(peelNext('正文\n<追问>问题一｜问题二｜'), { text: '正文', next: ['问题一', '问题二'] }, '没收尾，停在分隔符上');
same(peelNext('正文<追问>'), { text: '正文', next: [] });
same(peelNext('正文<追问'), { text: '正文', next: [] });
same(peelNext('正文<追'), { text: '正文', next: [] });

// 流式显示：回答一个字一个字出来，任何时候都不能露出尖括号标签（正文里特意不放尖括号，方便整体检查）
const body = '机会成本（opportunity cost）就是你放弃的那个最好的选择。\n\n- 例一：去上课，放弃打工的 50 块\n- 例二（录音 12:30）：老师举了买房的例子';
const tails = [
  '\n\n<追问>为什么不算沉没成本？｜考试会怎么考？｜再举一个例子</追问>',
  '\n＜追问＞为什么不算沉没成本？|考试会怎么考？＜/追问＞\n',
  '\n< 追问 >\n1. 为什么不算沉没成本？\n2. 考试会怎么考？\n</ 追问 >',
];
for (const tail of tails) {
  const full = body + tail;
  for (let i = 0; i <= full.length; i++) {
    const shown = hideNext(full.slice(0, i));
    assert.ok(!/[<>＜＞]/.test(shown) && !/追问/.test(shown), `写到第 ${i} 个字时露出了标签：${JSON.stringify(shown.slice(-24))}`);
    assert.ok(body.startsWith(shown), `写到第 ${i} 个字时，显示的不是正文的开头：${JSON.stringify(shown.slice(-24))}`);
    if (i >= body.length) assert.equal(shown, body, '正文写完以后，显示的就是完整正文');
  }
  assert.equal(peelNext(full).text, body, '收完以后正文完整');
  assert.ok(peelNext(full).next.length >= 2, '收完以后拿到追问');
}
assert.equal(hideNext('正文 <'), '正文', '刚冒出一个尖括号也先藏住');
assert.equal(hideNext('正文 ＜'), '正文');
assert.equal(hideNext(''), '');
assert.equal(hideNext(null), '');

// 落库的正文再摘一遍不会变（复制、带给模型的上文都会再过一遍 peelNext）
for (const t of ['答案是 A。\n\n<追问>为什么？｜会考吗？</追问>', body + tails[0], '没有标签', '正文<追问>问题一｜问']) {
  const once = peelNext(t).text;
  same(peelNext(once), { text: once, next: [] }, '摘过一次的正文里不该再有标签');
}
// 回答正好在追问标签里被字数上限掐断：ai.js 追加的「内容太长」提醒要留在正文里，没写完的半句问题不能变成追问按钮
{
  const warn = '\n\n> ⚠️ 内容太长，写到这里被截断了。可以让我「接着写」，或者把问题拆小一点再问。';
  same(peelNext('正文讲完了。\n\n<追问>机会成本怎么算？｜它和沉没成' + warn), { text: '正文讲完了。' + warn, next: ['机会成本怎么算？'] }, '掐在标签中间');
  same(peelNext('正文写到一半就' + warn), { text: '正文写到一半就' + warn, next: [] }, '没有标签时提醒原样留着');
  same(peelNext('正文。\n<追问>问题一？｜问题二？</追问>' + warn), { text: '正文。' + warn, next: ['问题一？', '问题二？'] }, '标签完整时提醒也留着');
  assert.ok(!/[<＜]/.test(hideNext('正文讲完了。\n\n<追问>机会成本怎么算？｜它和沉没成' + warn)));
}
console.log('OK 追问标签：完整 / 半截 / 没有 / 多种分隔符 / 全角和多空格写法，流式过程中始终不露标签');

/* ====================================================================
   2. fitTranscripts
   ==================================================================== */
/* 2.7.2 的原版（从那一版的 study.js 原样抄来，只当对照用）：不传第三个参数时，新版必须和它一字不差——
   app.js 里生成笔记的两处调用靠的就是这个。 */
function makeOld(segLine) {
  return function fitTranscripts(list, budget) {
    const items = list.map(s => ({ s, zh: true, segs: s.segments || [], cut: 0 }));
    const cost = (it, g) => 12 + (g.important ? 6 : 0) + (g.starred ? 8 : 0) + (g.confused ? 7 : 0) + (g.en || '').length + (it.zh && g.zh ? g.zh.length + 2 : 0);
    const size = it => it.segs.reduce((n, g) => n + cost(it, g), 0);
    let total = items.reduce((n, it) => n + size(it), 0);
    let noZh = 0, dropped = 0;
    for (const it of items) {
      if (total <= budget) break;
      const before = size(it); it.zh = false; const after = size(it);
      if (after < before) { noZh++; total -= before - after; }
    }
    for (const it of items) {
      if (total <= budget) break;
      let k = 0;
      while (k < it.segs.length && total > budget) { total -= cost(it, it.segs[k]); k++; }
      it.cut = k; dropped += k; it.segs = it.segs.slice(k);
    }
    const kept = items.filter(it => it.segs.length);
    const sentences = kept.reduce((n, it) => n + it.segs.length, 0);
    const blocks = items.map((it, i) => {
      if (!it.segs.length) return '';
      const head = `### 第 ${i + 1} 段${items.length > 1 && i === items.length - 1 ? '（最近一段）' : ''}${it.s.title ? '：' + it.s.title : ''}`;
      const gap = it.cut ? `\n……（这一段 ${fmtTime(it.segs[0].t)} 之前的 ${it.cut} 句太长没给你，不要猜那部分讲了什么）` : '';
      return head + gap + '\n' + it.segs.map(g => segLine(g, it.zh)).join('\n');
    }).filter(Boolean);
    const caveats = [];
    if (dropped) caveats.push(`太长，最早的 ${dropped} 句没带上`);
    if (noZh) caveats.push('较早的只带了英文原话');
    return {
      text: `## 课堂录音转写（共 ${items.length} 段${kept.length < items.length ? `，最早的 ${items.length - kept.length} 段太长没给你` : ''}；按时间从早到晚）\n${blocks.join('\n\n')}`,
      label: `录音 ${kept.length} 段 ${sentences} 句` + (caveats.length ? `（${caveats.join('；')}）` : '（全部）'),
    };
  };
}
const oldFit = makeOld(Chat.segLine);
const { fitTranscripts } = Chat;

/* 造一段录音：n 句，每句英文正好 50 个字（开头是「标签-序号 」，方便查这一句在不在），中文 20 个字 */
function rec(tag, n, { zh = true, marks = {}, brief = null, title = '' } = {}) {
  const segments = [];
  for (let i = 0; i < n; i++) {
    const g = { t: i * 30, en: (tag + '-' + String(i).padStart(2, '0') + ' ').padEnd(50, 'x') };
    if (zh) g.zh = '中'.repeat(20);
    if (marks[i]) g[marks[i]] = true;
    segments.push(g);
  }
  const s = { id: tag, title, segments };
  if (brief) s.brief = { v: 1, tldr: brief };
  return s;
}
const has = (text, tag, i) => text.includes(tag + '-' + String(i).padStart(2, '0') + ' ');
const count = (text, tag) => (text.match(new RegExp(tag + '-\\d\\d ', 'g')) || []).length;
const three = () => [
  rec('A', 40, { brief: '第一节课讲了供给和需求', title: '第一节' }),
  rec('B', 40, { marks: { 3: 'important', 5: 'starred', 7: 'confused' }, title: '第二节' }),
  rec('C', 40, { brief: '第三节课讲了弹性', title: '第三节' }),
];
// 每句：带中文 84 字、不带 62 字；B 段的三个标记另加 6 + 8 + 7。三段全带 = 10101，全去掉中文 = 7461

/* ---------- 不传 briefs：和 2.7.2 一字不差 ---------- */
{
  let seed = 20261230;
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  let cases = 0;
  for (let round = 0; round < 60; round++) {
    const list = [];
    for (let k = 0, n = rnd(4); k < n; k++) {
      const marks = {};
      for (let j = 0; j < 6; j++) marks[rnd(30)] = ['important', 'starred', 'confused'][rnd(3)];
      list.push(rec('R' + k, rnd(30), { zh: rnd(3) > 0, marks, brief: rnd(2) ? '有速览' : null, title: rnd(2) ? '标题' + k : '' }));
    }
    if (rnd(5) === 0) list.push({ id: 'empty', title: '没有句子的', segments: [] });
    if (rnd(7) === 0) list.push({ id: 'none' });
    for (const budget of [0, 1, 50, 300, 900, 1500, 2600, 4000, 7000, 1e6]) {
      const want = oldFit(list, budget);
      same(fitTranscripts(list, budget), want, `不传第三个参数要和 2.7.2 一样（第 ${round} 组，上限 ${budget}）`);
      same(fitTranscripts(list, budget, undefined), want);
      same(fitTranscripts(list, budget, null), want);
      same(fitTranscripts(list, budget, {}), want);
      same(fitTranscripts(list, budget, { briefs: false }), want);
      same(ChatNoBrief.fitTranscripts(list, budget), want, 'brief.js 没加载时也一样');
      cases++;
    }
  }
  // 固定的几档也对一下，并确认不传 briefs 时哪怕有速览也绝不会用
  for (const budget of [20000, 9500, 6000, 3500, 800, 10]) {
    const got = fitTranscripts(three(), budget);
    same(got, oldFit(three(), budget), '三段录音，上限 ' + budget);
    assert.ok(!got.text.includes('速览') && !got.label.includes('速览'), '不传 briefs 时不该出现速览');
  }
  // app.js 里生成笔记的两处调用都只传两个参数
  const calls = read('app.js').match(/Chat\.fitTranscripts\([^()]*\)/g) || [];
  assert.equal(calls.length, 2, 'app.js 里应该正好有两处 Chat.fitTranscripts 调用');
  for (const c of calls) assert.equal(c.split(',').length, 2, 'app.js 生成笔记的调用不该传第三个参数：' + c);
  console.log(`OK fitTranscripts 不传 briefs：${cases} 组随机数据 + 6 档固定数据，和 2.7.2 原版一字不差`);
}

/* ---------- 传 { briefs: true }：三步降级 ---------- */
const B = { briefs: true };
{
  // 放得下：全部原样，而且和不传 briefs 完全相同
  const all = fitTranscripts(three(), 20000, B);
  assert.equal(all.label, '录音 3 段 120 句（全部）');
  same(all, oldFit(three(), 20000));
  assert.ok(all.text.includes('　' + '中'.repeat(20)), '放得下时中文也带着');

  // ① 只差一点：去掉最早一段的中文就够了，不动用速览
  const s1 = fitTranscripts(three(), 9500, B);
  assert.equal(s1.label, '录音 3 段 120 句（较早的只带了英文原话）');
  same(s1, oldFit(three(), 9500), '只走到第一步时，和不传 briefs 相同');
  assert.ok(!s1.text.includes('速览'));
  assert.equal(count(s1.text, 'A') + count(s1.text, 'B') + count(s1.text, 'C'), 120, '英文原话一句不少');

  // ② 中文全去掉还不够：最早那段有速览，整段换成速览，并且明说
  const s2 = fitTranscripts(three(), 6000, B);
  assert.equal(s2.label, '录音 3 段 80 句（较早 1 段只带了速览；较早的只带了英文原话）');
  assert.equal(count(s2.text, 'A'), 0, '换成速览的那段不再带逐句转写');
  assert.ok(s2.text.includes('### 第 1 段：第一节\n（这一段太长，只给了速览'), '要明说这一段只给了速览');
  assert.ok(s2.text.includes('总结：第一节课讲了供给和需求'), '速览的内容要在');
  assert.equal(count(s2.text, 'B'), 40, '第二段一句不少');
  assert.equal(count(s2.text, 'C'), 40, '最近一段一句不少');
  assert.ok(!s2.text.includes('总结：第三节课讲了弹性'), '最近一段有速览也不换，保留逐句转写');
  assert.ok(s2.text.length < oldFit(three(), 1e6).text.length);
  // 对比：不传 briefs 时同样的上限要丢掉 24 句
  assert.ok(/最早的 \d+ 句没带上/.test(oldFit(three(), 6000).label));

  // ③ 换了速览还不够：从最早的句子开始丢，但带标记的留下
  const s3 = fitTranscripts(three(), 3500, B);
  assert.match(s3.label, /^录音 3 段 (\d+) 句（较早 1 段只带了速览；太长，最早的 (\d+) 句没带上，不过那部分里带标记的 3 句留着；较早的只带了英文原话）$/);
  const [, keptN, cutN] = s3.label.match(/录音 3 段 (\d+) 句.*最早的 (\d+) 句/).map(Number);
  assert.equal(keptN + cutN, 80, '留下的 + 丢掉的 = 第二、三段的全部句子');
  assert.equal(count(s3.text, 'B') + count(s3.text, 'C'), keptN, '说留了多少句，就真的是多少句');
  assert.ok(cutN >= 20 && cutN < 37, '只丢够用的那么多，不多丢');
  for (const i of [3, 5, 7]) assert.ok(has(s3.text, 'B', i), `被丢范围里带标记的第 ${i} 句要留下`);
  assert.ok(s3.text.includes('【老师强调】') && s3.text.includes('【学生标记重点】') && s3.text.includes('【学生没听懂】'));
  for (const i of [0, 1, 2, 4, 6, 8]) assert.ok(!has(s3.text, 'B', i), `没标记的第 ${i} 句应该被丢掉`);
  assert.ok(has(s3.text, 'B', 39), '第二段后面的句子还在');
  assert.equal(count(s3.text, 'C'), 40, '最近一段一句不丢');
  assert.match(s3.text, /……（这一段 \d+:\d\d 之前有 \d+ 句太长没给你，那部分只留了带标记的 3 句；没给的部分不要猜讲了什么）/, '要明说丢了多少、留了什么');
  // 丢完以后，留下的句子还是按时间从早到晚
  const order = (s3.text.match(/B-\d\d /g) || []).map(x => Number(x.slice(2, 4)));
  same(order, order.slice().sort((a, b) => a - b), '留下的句子顺序不乱');

  // 规格里的例子：较早一段换成速览就够了，别的都没动
  const plain = () => [rec('A', 40, { zh: false, brief: '第一节的速览' }), rec('B', 20, { zh: false }), rec('C', 20, { zh: false })];
  const eg = fitTranscripts(plain(), 3000, B);
  assert.equal(eg.label, '录音 3 段 40 句（较早 1 段只带了速览）');
  assert.ok(eg.text.startsWith('## 课堂录音转写（共 3 段；按时间从早到晚）\n### 第 1 段\n（这一段太长，只给了速览'));

  // 较早的两段都有速览：按从早到晚换，够了就停
  const two = () => [rec('A', 40, { zh: false, brief: '甲' }), rec('B', 40, { zh: false, brief: '乙' }), rec('C', 10, { zh: false })];
  assert.equal(fitTranscripts(two(), 3200, B).label, '录音 3 段 50 句（较早 1 段只带了速览）');
  assert.equal(fitTranscripts(two(), 800, B).label, '录音 3 段 10 句（较早 2 段只带了速览）');

  // 较早的段没有速览：直接走第三步
  const noBrief = () => [rec('A', 40, { zh: false, marks: { 0: 'starred' } }), rec('C', 40, { zh: false })];
  const nb = fitTranscripts(noBrief(), 4000, B);
  assert.ok(!nb.text.includes('速览') && !nb.label.includes('速览'));
  assert.ok(has(nb.text, 'A', 0) && !has(nb.text, 'A', 1), '没有速览时，带标记的那句照样留下');
  assert.match(nb.label, /^录音 2 段 \d+ 句（太长，最早的 \d+ 句没带上，不过那部分里带标记的 1 句留着）$/);
  // brief.js 没加载：有 brief 字段也读不出文字，同样直接走第三步，不报错
  const nl = ChatNoBrief.fitTranscripts(three(), 6000, B);
  assert.ok(!nl.text.includes('速览') && /最早的 \d+ 句没带上/.test(nl.label));
  for (const i of [3, 5, 7]) assert.ok(has(ChatNoBrief.fitTranscripts(three(), 3500, B).text, 'B', i));

  // 速览比原文还长（录音很短、速览很啰嗦）：换了反而更占地方，不换
  const longBrief = () => [rec('A', 3, { zh: false, brief: '很'.repeat(500) }), rec('C', 40, { zh: false })];
  const lb = fitTranscripts(longBrief(), 2400, B);
  assert.ok(!lb.text.includes('只给了速览'), '速览比原文长时不换');

  // 只有一段（问这段录音就是这样）：没有「较早的段」，速览不替换它，直接丢最早的、留带标记的
  const one = fitTranscripts([rec('S', 60, { zh: false, brief: '这节课的速览', marks: { 1: 'confused', 2: 'important' } })], 2000, B);
  assert.ok(!one.text.includes('只给了速览') && has(one.text, 'S', 1) && has(one.text, 'S', 2) && !has(one.text, 'S', 0) && has(one.text, 'S', 59));
  assert.match(one.label, /^录音 1 段 \d+ 句（太长，最早的 \d+ 句没带上，不过那部分里带标记的 2 句留着）$/);

  // 带标记的句子特别多：留下的标记句最多占上限的四分之一，不能为了留它们把后面的全丢了，更不能超上限
  const marksAll = {}; for (let i = 0; i < 40; i++) marksAll[i] = 'starred';
  const heavy = fitTranscripts([rec('M', 40, { zh: false, marks: marksAll })], 700, B);
  assert.equal(count(heavy.text, 'M'), 10, '每句 70 字，上限 700 → 一共留 10 句');
  assert.ok(has(heavy.text, 'M', 0) && has(heavy.text, 'M', 1) && !has(heavy.text, 'M', 2) && !has(heavy.text, 'M', 31) && has(heavy.text, 'M', 32) && has(heavy.text, 'M', 39), '最早的留 2 句（占四分之一以内），其余给最近的');
  assert.equal(heavy.label, '录音 1 段 10 句（太长，最早的 30 句没带上，不过那部分里带标记的 2 句留着）');
  // 较早一段全是标记句、最近一段没有标记：最近一段不能被挤掉
  const squeeze = fitTranscripts([rec('M', 40, { zh: false, marks: marksAll }), rec('N', 20, { zh: false })], 1240, B);
  assert.equal(count(squeeze.text, 'M'), 4, '较早那段只留得下 4 句标记句');
  assert.equal(count(squeeze.text, 'N'), 15, '最近一段大部分还在');
  assert.ok(has(squeeze.text, 'N', 19) && !has(squeeze.text, 'N', 0));
  assert.match(squeeze.text, /### 第 1 段\n……（这一段有 36 句太长没给你，那部分只留了带标记的 4 句；没给的部分不要猜讲了什么）\n/);
  // 带标记的一句都没留住时，不说「留着」；整段没给的如实说
  const gone = fitTranscripts([rec('M', 5, { zh: false, marks: marksAll }), rec('N', 5, { zh: false })], 200, B);
  assert.equal(gone.label, '录音 1 段 3 句（太长，最早的 7 句没带上）');
  assert.ok(gone.text.startsWith('## 课堂录音转写（共 2 段，其中 1 段太长没给你；按时间从早到晚）\n### 第 2 段（最近一段）\n'));

  // 上限小到离谱：不报错；有速览的还是给速览，其余的如实说没给
  for (const budget of [0, 1, 10, -5]) {
    const tiny = fitTranscripts(three(), budget, B);
    assert.equal(tiny.label, '录音 1 段 0 句（较早 1 段只带了速览；太长，最早的 80 句没带上）');
    assert.ok(tiny.text.startsWith('## 课堂录音转写（共 3 段，其中 2 段太长没给你；按时间从早到晚）\n### 第 1 段：第一节\n'));
    assert.equal(count(tiny.text, 'A') + count(tiny.text, 'B') + count(tiny.text, 'C'), 0);
  }
  // 空的输入
  assert.equal(fitTranscripts([], 1000, B).label, '录音 0 段 0 句（全部）');
  assert.equal(fitTranscripts([{ id: 'x' }, { id: 'y', segments: [] }], 1000, B).label, '录音 0 段 0 句（全部）');

  // 上限从大到小一路降下来：给出去的字数跟着上限走（速览、标题、说明文字留一点余量），而且每一档都不报错
  for (let budget = 11000; budget >= 0; budget -= 137) {
    const r = fitTranscripts(three(), budget, B);
    assert.ok(r.text.length <= Math.max(budget, 0) + 700, `上限 ${budget} 时给了 ${r.text.length} 字，超太多`);
    const n = Number(r.label.match(/段 (\d+) 句/)[1]);
    assert.equal(count(r.text, 'A') + count(r.text, 'B') + count(r.text, 'C'), n, `上限 ${budget}：label 里的句数要和实际一致`);
  }

  // 不改传进来的录音（这些对象就是页面上正在用的那几条记录）
  const input = three(), snapshot = JSON.stringify(input);
  for (const budget of [20000, 9500, 6000, 3500, 800, 10]) { fitTranscripts(input, budget, B); fitTranscripts(input, budget); }
  assert.equal(JSON.stringify(input), snapshot, 'fitTranscripts 不能改动传进来的录音');
  console.log('OK fitTranscripts 传 briefs：① 去中文 → ② 较早的段换成速览 → ③ 丢最早的句子但留带标记的；label 和实际一致，不改原数据');
}

/* ---------- 用真的 brief.js / timeline.js 再走一遍第二步（确认 Brief.text 的真实写法接得上） ---------- */
{
  const real = vm.runInNewContext(read('timeline.js') + '\n' + read('brief.js') + '\n' + pure, { fmtTime, console });
  const list = three();
  list[0].brief = { v: 1, at: 1, segs: 40, dur: 1200, tldr: '这节课讲了供给和需求。', chapters: [{ t: 0, title: '供给', gist: '供给曲线' }, { t: 600, title: '需求', gist: '需求曲线' }], points: [{ t: 90, text: '价格上升，供给增加' }], todos: [{ kind: '作业', text: '做第 3 章练习' }], terms: [{ en: 'supply', zh: '供给', note: '愿意卖多少' }], questions: ['什么是均衡价格？'] };
  const r = real.fitTranscripts(list, 6000, B);
  assert.equal(r.label, '录音 3 段 80 句（较早 1 段只带了速览；较早的只带了英文原话）');
  for (const piece of ['这节课讲了供给和需求。', '[10:00] 需求', '[1:30] 价格上升，供给增加', '做第 3 章练习', 'supply']) assert.ok(r.text.includes(piece), '真的速览文字里应该有：' + piece);
  assert.ok(!r.text.includes('什么是均衡价格'), '速览里「建议接着问」的问题不用给 AI 当材料');
  console.log('OK 接上真的 Brief.text：换成速览的那段带着总结、分段、重点、老师交代的事和术语');
}

/* ====================================================================
   3. 2.11：选一段时间（clipSession）、「分析过程」里写的步骤（fitTranscripts 的 steps）
   ==================================================================== */
{
  const { clipSession, saidIn } = Chat;
  const one = { id: 's', title: '第 9 周', duration: 400, segments: Array.from({ length: 40 }, (_, i) => ({ t: i * 10, en: i === 25 ? 'goodwill here' : 'line ' + i, zh: '第 ' + i + ' 句' })).concat({ t: 395, gap: true, en: 'gap' }),
    brief: { tldr: '整节课的总结', chapters: [{ t: 0, title: '甲' }, { t: 100, title: '乙' }, { t: 300, title: '丙' }], points: [{ t: 120, text: '乙的重点' }, { t: 350, text: '丙的重点' }], todos: [{ t: 110, text: '交作业' }, { text: '没写时间的事' }], terms: [{ en: 'Goodwill', zh: '商誉' }, { en: 'asset', zh: '资产' }] } };
  const snap = JSON.stringify(one), part = clipSession(one, [[100, 300]]);
  same(part.segments.map(g => g.t), Array.from({ length: 20 }, (_, i) => 100 + i * 10), '只剩选中的那一截：从开头那句算起，到结束时间之前');
  same([part.brief.tldr, part.brief.chapters, part.brief.points, part.brief.todos, part.brief.terms], ['', [{ t: 100, title: '乙' }], [{ t: 120, text: '乙的重点' }], [{ t: 110, text: '交作业' }], [{ en: 'Goodwill', zh: '商誉' }]], '速览只带这一截的；总结说的是整节课，不带；没提到的术语不带');
  same(clipSession(one, [[0, 20], [380, null]]).segments.map(g => g.t), [0, 10, 380, 390, 395], '不挨着的两截都要；结束时间是 null 表示到最后');
  assert.equal(JSON.stringify(one), snap, '不改原来的录音');
  same([part.clip, clipSession(one, [[0, 20], [380, null]]).clip], ['1:40–5:00', '0:00–0:20、6:20–6:40'], '剪的是哪几截跟着走');
  assert.equal(saidIn(one).length, 40, '断网空档的占位不算一句');

  // 步骤只写手上真有的数；没给全的单独标出来，并且说清楚是哪段录音、几点到几点、多少句
  const S = { briefs: true, steps: true };
  let r = Chat.fitTranscripts([one], 1e6, S);
  same([r.steps, r.miss, r.recs, r.n], [[['录音', '第 9 周，全部 40 句，6 分钟']], [], 1, 40]);
  r = Chat.fitTranscripts([part], 1e6, Object.assign({ only: '1:40–5:00' }, S));
  same(r.steps, [['录音', '第 9 周 1:40–5:00，20 句，其余的没读']], '选了时间段：写明其余的没读');
  same(Chat.fitTranscripts([part], 1e6, S).steps, [['录音', '第 9 周 1:40–5:00，20 句，其余的没读']], '从「只问这一段」来的（没有另外给范围的名字）：也不能写成「全部」');
  const list = three();
  for (const budget of [20000, 9500, 6000, 3500, 800]) {
    const plain = Chat.fitTranscripts(list, budget, { briefs: true }); r = Chat.fitTranscripts(list, budget, S);
    assert.equal(r.text, plain.text, '多要步骤不影响给 AI 的材料'); assert.equal(r.label, plain.label);
    const all = list.reduce((n, x) => n + saidIn(x).length, 0), lost = r.miss.reduce((n, m) => n + m.n, 0);
    assert.equal(r.n + lost, all, `上限 ${budget}：读到的 ${r.n} 句 + 没读到的 ${lost} 句 = 一共 ${all} 句`);
    assert.equal(r.steps.some(x => x[2]), r.miss.length > 0, '有没读到的才标提醒色');
    r.miss.forEach(m => assert.ok(m.sid && m.label && m.to > m.from && m.n > 0, JSON.stringify(m)));
  }
  r = Chat.fitTranscripts([one], 1e6, Object.assign({ head: s => '### 录音7 · ' + s.title }, S));
  assert.ok(r.text.includes('\n### 录音7 · 第 9 周\n'), '课程页挑几节课细读：小标题要写成「### 录音N」，回答里的出处才核对得上');
  console.log('OK 选一段时间只剩那一截（转写和速览都是）；步骤里的句数和给出去的一致，读到的加没读到的正好是全部');
}
