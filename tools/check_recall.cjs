/* 仅使用 Node 自带模块和假数据，不联网、不需要 API key，也不碰浏览器。
   验证 study.js 里「翻原话」（Recall）不碰界面的那几步：
     1. 词干、录音编号
     2. 从问题里取要找的东西：英文词、词组、中文对到英文（速览术语表 / 录音术语 / 上课常用词）、第 N 章
     3. 打分和挑片段：专业词和少见词分高、常见词不算、带前后两句、不超字数上限（30 段录音的课）
     4. 搜不到时的说法；追问时退回上一个问题
     5. 认出回答里的出处并校验：不存在的录音、越界的时间不变成按钮；编号变了以后的换算；复制时换成录音名
     6. linkify（极简假 DOM）
   study.js 整个文件要浏览器环境才跑得起来，这里只把 Recall 那一段截出来求值。
   不衡量真实模型会不会老老实实按格式写出处，也不衡量真实课堂上搜得准不准。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'study.js'), 'utf8');

assert.ok(!/\(\?<[=!]/.test(src), 'study.js 里不能有正则 lookbehind（老 iPadOS 解析不了，整个脚本都会挂）');
const from = src.indexOf('const Recall = (() => {');
const to = src.indexOf('/* ======================================================================\n   问 AI：围绕笔记', from);
assert.ok(from >= 0 && to > from, '在 study.js 里没找到 Recall 那一段（改名或挪位置了？）');
const block = src.slice(from, to);
for (const bad of ['.at(', 'findLast', 'structuredClone', 'replaceAll(', 'DB.', 'Settings.', 'localStorage', 'fetch(']) assert.ok(!block.includes(bad), 'Recall 里不该出现 ' + bad);
const Recall = vm.runInNewContext(block + '\nRecall', {});
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
const fmtDate = t => { const d = new Date(t); return `${d.getMonth() + 1}/${d.getDate()}`; };
const DAY = 86400000, T0 = new Date(2026, 8, 7, 10, 0).getTime();

/* ====================================================================
   1. 词干、录音编号
   ==================================================================== */
const { stem, alike } = Recall;
for (const [a, b] of [['impairment', 'impaired'], ['impairments', 'impair'], ['amortisation', 'amortized'], ['liabilities', 'liability'], ['stopped', 'stop'], ['managing', 'managed'], ['costs', 'cost'], ['recognised', 'recognize'], ['classes', 'class']]) {
  assert.equal(stem(a), stem(b), `${a} / ${b} 要削成同一个词干`);
}
for (const [a, b] of [['class', 'classic'], ['basis', 'base'], ['goodwill', 'good'], ['asset', 'assess']]) assert.notEqual(stem(a), stem(b), `${a} / ${b} 不是同一个词`);
assert.equal(alike(stem('depreciation'), stem('depreciate')), 0.7, '开头大半一样的算近似');
assert.equal(alike(stem('depreciation'), stem('depreciation')), 1);
assert.equal(alike(stem('account'), stem('accountability')), 0, '只是开头像的不算');
assert.equal(alike('cost', 'coast'), 0);

const seg = (t, en, zh, extra) => Object.assign({ id: 'g' + t, t, en, zh: zh || '', status: 'done' }, extra || {});
const rec = (id, week, segments, extra) => Object.assign({ id, courseId: 'c', title: `Week ${week} Lecture`, startedAt: T0 + week * 7 * DAY, duration: 3000, segments }, extra || {});
{
  const list = [rec('b', 2, []), rec('a', 1, []), { id: 'x', title: '', startedAt: 0, segments: [] }, rec('c', 2, [], { title: 'Week 2 Lecture' }), null, { title: '没有 id 的不算' }];
  const nb = Recall.number(list, fmtDate);
  same(nb.map(x => [x.n, x.s.id]), [[1, 'x'], [2, 'a'], [3, 'b'], [4, 'c']], '从早到晚编号，时间一样按 id');
  assert.equal(nb[0].name, '课堂录音', '没标题的叫「课堂录音」');
  assert.equal(nb[1].name, 'Week 1 Lecture');
  assert.ok(nb[2].name.startsWith('Week 2 Lecture（') && nb[2].name.includes('/'), '标题重名时带上日期：' + nb[2].name);
  assert.ok(Recall.number([rec('l', 1, [], { title: 'A'.repeat(60) })], fmtDate)[0].name.length <= 22, '按钮上的名字不能太长');
  assert.equal(Recall.listing(nb), '', '一句转写、一份速览都没有的录音不列进对照表');
  // 2.9.0 审查 UX-6：名字超过 22 个字会截短；开头一样、只有结尾不同的两段录音，截短后也得分得清（带上日期）
  {
    const two = Recall.number([rec('p', 3, [], { title: 'Microeconomics Lecture 3 - Elasticity' }), rec('q', 4, [], { title: 'Microeconomics Lecture 4 - Consumer choice' }), rec('r', 5, [], { title: 'Short one' })], fmtDate);
    assert.notEqual(two[0].name, two[1].name, '截短后撞名的两段录音，按钮上的名字不能一样：' + two[0].name);
    assert.ok(two[0].name.startsWith('Microeconomics Lectur…（') && two[1].name.startsWith('Microeconomics Lectur…（'), two[0].name);
    assert.equal(two[2].name, 'Short one', '没撞名的不带日期');
  }
  same(Recall.number(null), []);
}
console.log('OK 词干（单复数 / 时态 / 英式拼写）和录音编号（从早到晚、重名带日期）');

/* ====================================================================
   2 + 3. 一门小课：取词、打分、挑片段
   ==================================================================== */
const filler = (n, from = 0) => Array.from({ length: n }, (_, i) => seg(from + i * 12, `So let us move on to the next slide about ledger entry number ${i} and journal postings.`));
const course = { id: 'c', name: 'ACC1010', glossary: ['goodwill', 'accrual basis', 'IAS 36'] };
const W3 = rec('w3', 3, [
  ...filler(20),
  seg(300, 'Now goodwill is the amount we pay above the fair value of the net assets.', '商誉是我们支付的超过净资产公允价值的部分。'),
  seg(312, 'Every year we test goodwill for impairment, we do not amortise it.', '每年都要对商誉做减值测试，不做摊销。', { important: true }),
  seg(325, 'The impairment loss is the carrying amount minus the recoverable amount.'),
  seg(338, 'Recoverable amount is the higher of fair value less costs of disposal and value in use.'),
  ...filler(20, 400),
], { brief: { tldr: '商誉与减值', terms: [{ en: 'goodwill impairment', zh: '商誉减值', note: '商誉不值那么多钱了' }, { en: 'recoverable amount', zh: '可收回金额' }, { en: 'fixed cost', zh: '固定成本' }] } });
const W5 = rec('w5', 5, [
  ...filler(15),
  seg(200, 'Just so you know, chapter three will not be in the final exam.'),
  seg(214, 'So you can skip that one when you revise.'),
  { id: 'gap', t: 230, gap: true, gapSecs: 60, status: 'done', en: '[About 1 minute here were not transcribed because the network was down, goodwill impairment.]', zh: '（这里大约 1 分钟因为断网没有转写出文字）' },
  ...filler(15, 300),
  seg(600, 'The assignment is due next Friday at five pm, submit it on Moodle.'),
  seg(700, 'Opportunity kost is what you give up.', '机会成本就是你放弃的东西。'),
], { glossary: { 'sunk cost': '沉没成本' } });
const W4 = rec('w4', 4, [...filler(10), seg(150, 'Remember sunk costs should be ignored when you make a decision.'), ...filler(10, 200)]);
const numbered = Recall.number([W5, W3, W4], fmtDate);
same(numbered.map(x => x.s.id), ['w3', 'w4', 'w5']);
const lex = Recall.lexicon([W3, W4, W5], course);
const keys = (q, kind) => Recall.units(q, lex).filter(u => !kind || u.kind === kind).map(u => u.key);
const find = (question, more) => Recall.search(Object.assign({ question, numbered, course }, more || {}));

// 取词
same(keys('What is goodwill impairment?'), [stem('goodwill'), stem('impairment'), 'goodwill ' + stem('impairment')], '英文问题：实词 + 挨着的词组；what / is 不算');
assert.equal(Recall.units('goodwill', lex)[0].mult, 1.6, '课程专业词分量更高');
assert.equal(Recall.units('ledger', lex)[0].mult, 1);
same(keys('what did the teacher say about it'), [], '全是虚词和客套话：一个都不取');
assert.ok(keys('老师讲过商誉减值怎么算吗', 'p').includes('goodwill ' + stem('impairment')), '中文术语整个出现：对到英文词组');
assert.ok(keys('减值是怎么回事', 'w').includes(stem('impairment')), '只说了术语的一半（减值 ⊂ 商誉减值）也对得上');
assert.ok(!keys('老师讲过商誉减值怎么算吗').some(k => k.includes('fix')), '不相干的术语不带进来');
assert.ok(keys('沉没成本要不要算', 'p').includes('sunk cost'), '录音时记下的术语（session.glossary）也用');
{
  const u = keys('哪节课说了期末不考第 3 章');
  for (const k of ['final', 'chapter 3', 'chapter ' + stem('three'), 'examin']) assert.ok(u.includes(k), '缺 ' + k + '：' + u.join('|'));
  assert.ok(keys('第三章讲了什么').includes('chapter 3') && keys('第十二周').includes('week 12') && keys('week 3 的内容').includes('week ' + stem('three')), '中文数字、英文数字互相对得上');
  assert.ok(!keys('哪节课说了期末不考第 3 章', 'z').some(k => k.includes('哪') || k.includes('节课')), '提问的口头话不拿去搜');
  assert.ok(keys('会计恒等式', 'z').includes('会计恒等式') && keys('供给曲线', 'z').includes('供给'), '「会」「给」这些字在术语里常见，不能拿来断开');
}

// 中文问题 → 英文原话
{
  const r = find('老师讲过商誉减值怎么算吗');
  assert.ok(r.sentences > 0 && r.sessions === 1 && r.searched === 3 && !r.viaPrev, JSON.stringify([r.sentences, r.sessions, r.searched]));
  assert.ok(r.text.includes('### 录音1（' + numbered[0].head + '）'), '片段标出是哪段录音（编号 + 日期标题）');
  assert.ok(r.text.includes('[5:12]【老师强调】 Every year we test goodwill for impairment') && r.text.includes('\n　每年都要对商誉做减值测试'), '行首是时间，带课堂标记和中文');
  assert.ok(r.text.includes('[5:25] The impairment loss is the carrying amount'), '怎么算的那一句也在');
  assert.ok(r.text.includes('ledger entry number 18') && r.text.includes('ledger entry number 19'), '带上前面两句');
  assert.ok(!r.text.includes('录音2') && !r.text.includes('录音3'), '不相干的录音不带');
  assert.equal(Recall.usedLabel(r, true), `1 段录音里搜到的 ${r.sentences} 句原话`);
}
{
  const r = find('哪节课说了期末不考第 3 章');
  assert.ok(r.text.includes('### 录音3（') && r.text.includes('[3:20] Just so you know, chapter three will not be in the final exam.'), r.text);
  assert.ok(r.text.includes('[3:34] So you can skip that one when you revise.'), '带上后面一句');
  assert.ok(!r.text.includes('not transcribed'), '断网空档的占位句不算老师的原话');
}
assert.ok(find('goodwill impaired').text.includes('test goodwill for impairment'), '英文问题：时态不一样也找得到');
assert.ok(find('作业什么时候截止').text.includes('The assignment is due next Friday'), '上课常用词（作业、截止）对得上英文');
{
  const r = find('机会成本是什么');
  assert.ok(r.text.includes('[11:40] Opportunity kost is what you give up.'), '英文识别错了，但这句有中文译文：按中文也找得到');
}
{
  const r = find('sunk cost');
  assert.ok(r.text.includes('### 录音2（') && r.text.includes('[2:30] Remember sunk costs should be ignored'), r.text);
}
// 少见词分高、到处都是的词不算
{
  const many = rec('m', 1, Array.from({ length: 60 }, (_, i) => seg(i * 10, i === 30 ? 'The goodwill figure sits on the balance sheet.' : i % 2 ? `The cost of item ${i} goes up.` : `Nothing to see in sentence ${i}.`)));
  const nb = Recall.number([many], fmtDate), sents = Recall.corpus(nb);
  assert.equal(sents.length, 60);
  const ranked = Recall.rank(Recall.units('goodwill cost', Recall.lexicon([many], {})), sents);
  assert.equal(sents[ranked[0].k].g.t, 300, '少见的 goodwill 排最前');
  assert.ok(ranked.every(x => Math.abs(sents[x.k].g.t - 300) <= 20), '半数句子里都有的 cost 不算命中：' + ranked.length);
  const r = Recall.search({ question: 'goodwill cost', numbered: nb, course: {} });
  assert.equal(r.places, 1); assert.equal(r.sentences, 5, '一处 = 这一句 + 前后各两句');
  same(Recall.rank([], sents), []); same(Recall.rank(Recall.units('goodwill', null), []), []);
}
console.log('OK 取词（中文对上英文术语、常用词、第 N 章）→ 打分（专业词 / 少见词高、常见词不算）→ 片段带出处和前后句');

/* ====================================================================
   4. 搜不到时的说法；追问退回上一个问题
   ==================================================================== */
{
  const r = find('量子力学的薛定谔方程');
  assert.equal(r.sentences, 0); assert.equal(r.searched, 3);
  assert.ok(r.text.includes('没有搜到相关的句子') && r.text.includes('不要编') && !r.text.includes('### 录音'), r.text);
  assert.equal(Recall.usedLabel(r, true), '原话里没搜到相关的句子，下面只根据速览回答');
  assert.equal(Recall.usedLabel(r, false), '录音的原话里没搜到相关的句子');
  const none = Recall.search({ question: 'goodwill', numbered: Recall.number([rec('e', 1, [])], fmtDate), course });
  assert.equal(none.text, ''); assert.equal(none.searched, 0);
  assert.equal(Recall.usedLabel(none, true), '', '这门课没有逐句转写：什么都不写，不能说「搜过了」');
  assert.equal(Recall.usedLabel(null, true), '');
  assert.equal(find('what did the teacher say').sentences, 0, '问题里没有能搜的词');
  const again = find('能再举个例子吗？', { prev: '老师讲过商誉减值怎么算吗' });
  assert.ok(again.viaPrev && again.sentences > 0 && again.text.includes('goodwill'), '追问里没有能搜的词：按上一个问题搜');
  assert.ok(Recall.usedLabel(again, true).startsWith('这次的问题在原话里没搜到，按上一个问题在 1 段录音里搜到的 '));
  assert.ok(again.text.includes('一句都没搜到，下面是按学生上一个问题搜到的'), '材料里也要告诉 AI 这是按上一个问题搜的');
  assert.ok(!find('老师讲过商誉减值怎么算吗').text.includes('上一个问题'));
  assert.ok(!find('goodwill', { prev: 'sunk cost' }).viaPrev, '这次的问题搜得到就不看上一个问题');
  // 2.9.0 审查 R3-08：上一个问题也搜不到（中间隔了一句闲话）时，再往回找，最多回看 3 个
  {
    const far = find('再讲细一点', { prev: ['你好', '老师讲过商誉减值怎么算吗'] });
    assert.ok(far.viaPrev && far.sentences > 0 && far.back === 2 && far.text.includes('goodwill'), '隔了一句「你好」也接得上');
    assert.ok(Recall.usedLabel(far, true).startsWith('这次的问题在原话里没搜到，按前面问过的问题在 1 段录音里搜到的 '), Recall.usedLabel(far, true));
    assert.ok(far.text.includes('下面是按学生前面问过的一个问题搜到的'));
    assert.equal(again.back, 1);
    assert.equal(find('再讲细一点', { prev: ['你好', '谢谢', '好的', '老师讲过商誉减值怎么算吗'] }).sentences, 0, '最多往回看 3 个问题');
    assert.equal(find('再讲细一点', { prev: [] }).sentences, 0); assert.equal(find('再讲细一点', { prev: [null, 5, ''] }).sentences, 0);
    assert.equal(find('goodwill', { prev: ['sunk cost'] }).back, 0);
  }
  // 2.9.0 审查 R3-03：问的不是「老师说过什么」时，不能让 AI 冒出一句「录音原话里没搜到」
  for (const t of [r.text, again.text]) assert.ok(t.includes('只有当学生问的是') && t.includes('别的问题') && t.includes('不要提没搜到这件事'), t.slice(0, 300));
  assert.ok(!r.text.includes('并告诉学生「录音原话里没搜到」'), '不能无条件要求 AI 告诉学生没搜到');
  assert.ok(Recall.RULE.includes('不用提原话没搜到') && Recall.RULE.includes('任何情况下都不要编'));
  assert.equal(Recall.search().text, ''); assert.equal(Recall.search({ question: null, numbered: null }).searched, 0);
}
console.log('OK 搜不到时如实说（有没有速览两种说法），没有转写时什么都不说；追问没有关键词时退回上一个问题');

/* ====================================================================
   5. 30 段录音的课：不超字数上限
   ==================================================================== */
{
  const big = Array.from({ length: 30 }, (_, w) => rec('r' + w, w + 1, Array.from({ length: 300 }, (_, i) => seg(i * 9,
    i % 37 === 5 ? `In week ${w + 1} we look at goodwill impairment again, and here is a rather long explanation of the recoverable amount number ${i} that keeps going for a while so the sentence is not short at all.`
      : i % 53 === 7 ? 'x'.repeat(30) + ' goodwill ' + 'very long sentence '.repeat(200)
        : `Filler sentence ${i} of week ${w + 1} about ledgers, journals and trial balances.`,
    i % 37 === 5 ? '这一周我们再看一次商誉减值，下面是一段比较长的关于可收回金额的解释。' : ''))));
  const nb = Recall.number(big, fmtDate);
  assert.equal(Recall.corpus(nb).length, 9000);
  const t0 = Date.now();
  const r = Recall.search({ question: '商誉减值 goodwill impairment 怎么算', numbered: nb, course });
  const ms = Date.now() - t0;
  assert.ok(r.text.length <= 15000, `超了：${r.text.length}`);
  assert.ok(r.places > 3 && r.places <= 20, '最多 20 处：' + r.places);
  assert.ok(r.sentences <= 100 && r.sentences >= r.places, '每处最多 5 句：' + r.sentences);
  assert.ok(r.sessions >= 1 && r.sessions <= 20);
  assert.ok(Math.max(...r.text.split('\n').map(l => l.length)) <= 460, '特别长的句子要截短');
  assert.ok(ms < 4000, `9000 句搜一次用了 ${ms} 毫秒，太慢`);
  // 录音按从早到晚排，同一段里按时间排
  const heads = (r.text.match(/### 录音(\d+)/g) || []).map(x => Number(x.slice(6)));
  same(heads, heads.slice().sort((a, b) => a - b)); assert.equal(new Set(heads).size, heads.length, '同一段录音只出一个小标题');
  // 每句都很长的课：20 处放不下，按字数上限截住（而且把上限用得差不多，不是随便丢）
  const wordy = Array.from({ length: 30 }, (_, w) => rec('y' + w, w + 1, Array.from({ length: 60 }, (_, i) => seg(i * 20,
    (i % 6 === 2 ? 'Goodwill impairment again. ' : 'Nothing special here. ') + `Week ${w + 1} sentence ${i} goes on and on about the same ledger. `.repeat(7)))));
  const wr = Recall.search({ question: 'goodwill impairment', numbered: Recall.number(wordy, fmtDate), course });
  assert.ok(wr.text.length <= 15000 && wr.text.length > 10000, `每句都很长时：${wr.text.length}`);
  assert.ok(wr.places >= 3 && wr.places < 20 && wr.sentences < 60, `放不下 20 处：${wr.places} 处 ${wr.sentences} 句`);
  // 模型嫌太长时缩到三分之一
  const small = Recall.search({ question: 'goodwill impairment', numbered: nb, course, limit: 5000 });
  assert.ok(small.text.length <= 5000 && small.sentences > 0, `缩小上限后：${small.text.length}`);
  const tiny = Recall.search({ question: 'goodwill impairment', numbered: nb, course, limit: 10 });
  assert.ok(tiny.text.length <= 1500, '上限给得再小也不会一句都放不下还硬塞');
  // 挨着的几处并在一起，不重复带同一句
  const dense = rec('d', 1, Array.from({ length: 12 }, (_, i) => seg(i * 10, i >= 4 && i <= 7 ? `Goodwill impairment point ${i}.` : `Plain sentence ${i}.`)));
  const d = Recall.search({ question: 'goodwill impairment', numbered: Recall.number([dense], fmtDate), course });
  const lines = d.text.split('\n').filter(l => l[0] === '[');
  same(lines.map(l => l.slice(0, 6)), ['[0:20]', '[0:30]', '[0:40]', '[0:50]', '[1:00]', '[1:10]', '[1:20]', '[1:30]'], '第 2–9 句各出现一次');
  assert.equal(d.sentences, 8); assert.ok(!d.text.includes('……\n'), '连着的中间不加省略号');
}
console.log('OK 30 段录音、9000 句的课：片段不超过 1.5 万字、最多 20 处，缩小上限时跟着缩；挨着的并成一处');

/* ====================================================================
   6. 回答里的出处：认出来、校验、换算、复制
   ==================================================================== */
const cs = t => Recall.cites(t).map(h => [h.n, h.t]);
same(cs('老师说过（录音3 12:30）。'), [[3, 750]]);
same(cs('录音 3，12:30 和 录音12 · 1:02:03'), [[3, 750], [12, 3723]]);
same(cs('见录音3（12:30）、录音4 [0:05]、录音5 的 7:07'), [[3, 750], [4, 5], [5, 427]]);
same(cs('（录音3 12:30、15:02～16:00）'), [[3, 750], [3, 902], [3, 960]], '一个编号后面接着的几个时间');
same(cs('录音3 和录音 4 都提到了'), [[3, null], [4, null]], '光有编号');
same(cs('（录音 12:30）'), [], '没带编号的时间不是课程级的出处');
same(cs('这段录音3分钟，录音 2 段，录音1234，录音0 1:00，录音3 12:99，课堂录音 2026 年'), [[3, null]], '「录音3分钟」这类不是编号；12:99 不是时间（编号还算）');
same(cs('录音3 12:30:45:10'), [[3, null]], '后面还拖着数字的不是时间');
same(cs(''), []); same(cs(null), []);
{
  const h = Recall.cites('前面（录音3 12:30）后面')[0];
  assert.equal('前面（录音3 12:30）后面'.slice(h.start, h.end), '录音3 12:30');
  assert.equal('前面（录音3 12:30）后面'.slice(h.ls, h.le), '录音3');
}

const { sentenceAt } = Recall;
const times = [5, 20, 40.4, 61, 90];
assert.equal(sentenceAt(times, 20), 20); assert.equal(sentenceAt(times, 40), 40.4, '时间是四舍五入过的：对到最近的那一句');
assert.equal(sentenceAt(times, 0), 5); assert.equal(sentenceAt(times, 75), 61); assert.equal(sentenceAt(times, 119), 90);
assert.equal(sentenceAt(times, 121), null, '超出最后一句 30 秒：越界');
assert.equal(sentenceAt(times, 150, 200), 90, '还在录音总长以内的算最后一句');
assert.equal(sentenceAt(times, 201, 200), null);
for (const bad of [[[], 5], [null, 5], [times, -1], [times, NaN], [times, null], [times, '20']]) assert.equal(sentenceAt(bad[0], bad[1]), null);

const idx = Recall.index(numbered);
assert.ok(idx.get('w5').times.indexOf(230) < 0, '空档占位句不算一句');
const labels = { 1: 'w3', 2: 'w4', 3: 'w5', 9: 'deleted' };
const resolve = Recall.resolver(labels, idx);
same(resolve(1, 312), { id: 'w3', t: 312, name: 'Week 3 Lecture', day: '9/28' });
same(resolve(1, null), { id: 'w3', t: null, name: 'Week 3 Lecture' });
assert.equal(resolve(9, 10), null, '录音已经不在了');
assert.equal(resolve(4, 10), null, '编号不在这条回答的对照里');
assert.equal(resolve(1, 99999), null, '时间越界');
assert.equal(Recall.resolver(null, idx)(1, 10), null); assert.equal(Recall.resolver(labels, null)(1, 10), null);

const show = ps => ps.map(p => (p.id == null ? p.text : `<${p.id}@${p.t}|${p.label}>`)).join('');
/* 2.9.0 审查 D4：出处里的时间必须是材料里真给过的，AI 自己编的（哪怕碰巧落在录音长度以内）不能变成按钮 */
{
  const material = [
    '## 这门课的课堂录音（每段的速览）', '录音编号对照（从早到晚）：', '- 录音1：9/28 10:05 Week 3 Lecture', '',
    '### 录音3 · 10/12 9:30 Week 5 Lecture', '总结：讲了沉没成本', '分段：', '[3:20] 沉没成本', '- [1:02:03] 小结',
    '## 截止日期', '- 2026/12/25 23:59 作业',
    '## 今天', '2026/12/31 08:15:00',
    '## 按这次的问题在逐句转写里搜到的老师原话', '### 录音1（9/28 10:05 Week 3 Lecture）', '[5:00] Welcome.', '[5:12]【老师强调】 Goodwill is tested every year.', '　商誉每年测一次', '……', '[40:10] ratio is 3:2 here',
  ].join('\n');
  const giv = Recall.given(material);
  same(giv, { 3: [200, 3723], 1: [300, 312, 2410] }, '只收「### 录音N」下面的时间；标题行里的钟点、别的小节里的时间、比例都不算');
  same(Recall.given(''), {}); same(Recall.given(null), {});
  const ans = '商誉每年测一次（录音1 5:12、5:00、5:25）。沉没成本见（录音3 3:20）。另外（录音1 20:00）也讲过，（录音2 1:00）也是，录音3 提过。';
  const okT = Recall.citedTimes(ans, giv);
  same(okT, { 1: [312, 300], 3: [200] }, '材料里给过的、一秒不差才记；差 13 秒的 5:25、材料里没给过的时间、没给过任何时间的录音都不记');
  same(Recall.citedTimes(ans, {}), {}); same(Recall.citedTimes('', giv), {});
  const strict = Recall.resolver(labels, idx, okT);
  assert.equal(show(Recall.parts(ans, strict)), '商誉每年测一次（<w3@312|9/28 · 5:12>、<w3@300|5:00>、5:25）。沉没成本见<w5@200|10/12 · 3:20>。另外（录音1 20:00）也讲过，（录音2 1:00）也是，<w5@null|Week 5 Lecture> 提过。',
    '编出来的时间保持普通文字（录音在、时间也没越界，照样不变按钮）；光有编号的还是能点过去');
  same(resolve(1, 1200), { id: 'w3', t: sentenceAt(idx.get('w3').times, 1200, idx.get('w3').duration), name: 'Week 3 Lecture', day: '9/28' }, '老回答没有存核对过的时间：照旧只按录音和时间校验');
  assert.equal(Recall.resolver(labels, idx, {})(1, 312), null, '这条回答一个核对过的时间都没有：带时间的都不变按钮');
  same(Recall.resolver(labels, idx, {})(1, null), { id: 'w3', t: null, name: 'Week 3 Lecture' });
}
/* 第四轮审查：老师话里提到的钟点（「周五 14:30 考试」「23:59 前交」）不是录音里的位置，不能算「给过的录音时间」。
   录音时间在材料里都写在方括号里（[5:12]），只认这种 */
{
  const material = ['## 这门课的课堂录音（每段的速览）', '### 录音1 · 9/28 10:05 Week 3 Lecture', '总结：讲了期中安排，14:30 开考', '老师交代的事：', '- （考试）[5:12] 期中考试周五 14:30 开始，23:59 前交作业',
    '## 按这次的问题在逐句转写里搜到的老师原话', '### 录音1（9/28 10:05 Week 3 Lecture）', '[5:12] The midterm is on Friday at 14:30, and the assignment is due by 23:59.', '　期中考试在周五 14:30，作业 23:59 前交。',
    '[1:02:03]【老师强调】 see [slide 3] and (12:00)', '[ 7:30 ] 空格也认', '[12:30 附近] 不是单独一个时间的不认', '[99:99] 不像时间的不认'].join('\n');
  const giv = Recall.given(material);
  same(giv, { 1: [312, 312, 3723, 450] }, '只认方括号里的录音时间；话里的 14:30、23:59、(12:00) 都不算');
  const ans = '老师说期中考试在周五下午（录音1 14:30），作业（录音1 23:59）前交，原话在（录音1 5:12）。';
  const okT = Recall.citedTimes(ans, giv);
  same(okT, { 1: [312] }, '把话里的钟点写成出处：不算核对过');
  assert.equal(show(Recall.parts(ans, Recall.resolver({ 1: 'w3' }, idx, okT))), '老师说期中考试在周五下午（录音1 14:30），作业（录音1 23:59）前交，原话在<w3@312|9/28 · 5:12>。', '只有真的录音时间变成按钮');
}
/* 追问：上文里以前的回答会原样发给 AI，它复述那些出处（当时核对过的）时照样能点。
   编号变了按录音 id 换算；老回答没存核对过的时间、这次材料里没有那段录音的，不并 */
{
  const giv = { 3: [200] };
  const past = [
    { role: 'user', content: '商誉怎么测' },
    { role: 'assistant', content: '每年测一次（录音1 5:12、5:25）', cites: { 1: 'w3' }, citeT: { 1: [312, 325] } },   // 那时 w3 还是录音1
    { role: 'assistant', content: '老回答（录音2 1:00）', cites: { 2: 'w4' } },                                        // 没有 citeT
    { role: 'assistant', content: '那段录音后来删了', cites: { 5: 'gone' }, citeT: { 5: [60] } },
    { role: 'user', content: '学生自己打的字不算', cites: { 1: 'w5' }, citeT: { 1: [999] } },
    { role: 'assistant', content: '脏数据', cites: { 1: 'w5' }, citeT: { 1: ['x', -1, NaN, 200, 260] } },
    null, 'x',
  ];
  const nowOf = { w3: 2, w4: 1, w5: 3 };   // 中间新录过一节课：w3 现在是录音2
  const g2 = Recall.givenWith(giv, past, nowOf);
  same(g2, { 3: [200], 上文: { 2: [312, 325], 3: [200, 260] } }, '上文里核对过的时间按现在的编号并进来，单放在「上文」一格里（不和这次材料里的混在一起）');
  same(giv, { 3: [200] }, '不改传进来的那份');
  same(Recall.givenWith(null, null, null), {}); same(Recall.givenWith(giv, [], {}), giv); same(Recall.givenWith(giv, past, null), giv);
  same(Recall.citedTimes('刚才说的（录音2 5:12）', g2), { 2: [312] }, '追问时复述上一条的出处：算材料里给过的');
  same(Recall.citedTimes('刚才说的（录音2 5:12）', giv), {}, '（不并的话它就成了点不了的「（录音2 5:12）」）');
  same(Recall.citedTimes('编的（录音2 30:00），老回答里的（录音1 1:00）', g2), {}, '上文里没核对过的时间照旧不算');
  // 上文带过来的、这次材料里给过的，都只认一模一样的
  same(Recall.citedTimes('（录音2 5:20）（录音2 5:30）（录音3 3:20）（录音3 3:35）（录音3 4:30）', g2), { 3: [200] }, '离上文里的时间、离这次材料里的 3:20 差几秒的都不算；正好 3:20 的算');
  // 材料缩减后重问：换了一份新的材料，再并一次，结果一样（不会把「上文」那一格当成录音编号，也不会越并越多）
  same(Recall.givenWith(g2, past, nowOf), g2, '已经并过的再并一次不变');
  same(Recall.givenWith({ 1: [60] }, past, nowOf), { 1: [60], 上文: { 2: [312, 325], 3: [200, 260] } });
}
/* 追问时时间不能一轮一轮漂走。材料只给过 5:00，AI 第一次抄对了，之后每轮多写 20 秒 */
{
  const nowOf = { w3: 1 }, past = [];
  const material = ['### 录音1（9/28 10:05 Week 3 Lecture）', '[5:00] Goodwill is tested every year.'].join('\n');
  const seen = [];
  for (let round = 1, t = 280; round <= 5; round++) {
    t += 20;
    const ans = `见（录音1 ${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}）`;
    const giv = Recall.givenWith(round === 1 ? Recall.given(material) : {}, past, nowOf);   // 第 2 轮起这次的材料里没有这段录音，只有上文并进来的
    const okT = Recall.citedTimes(ans, giv);
    seen.push(!!(okT[1] && okT[1].includes(t)));
    past.push({ role: 'user', content: '再说说' }, { role: 'assistant', content: ans, cites: { 1: 'w3' }, citeT: okT });
  }
  same(seen, [true, false, false, false, false], '只有抄对的那次算；之后每次再偏 20 秒的都不算');
  // 原样复述上一条里核对过的那个时间：一直能点
  const again = Recall.citedTimes('见（录音1 5:00）', Recall.givenWith({}, past, nowOf));
  same(again, { 1: [300] });
}
assert.equal(show(Recall.parts('商誉每年测一次（录音1 5:12）。', resolve)), '商誉每年测一次<w3@312|9/28 · 5:12>。', '校验过：换成按钮，括号收掉');
assert.equal(show(Recall.parts('见（录音1 5:12、5:25）和录音3 的 3:20。', resolve)), '见<w3@312|9/28 · 5:12>、<w3@325|5:25>和<w5@200|10/12 · 3:20>。', '同一个编号的第二个时间只写时间');
assert.equal(show(Recall.parts('（录音9 1:00）（录音4 1:00）（录音1 999:00）', resolve)), '（录音9 1:00）（录音4 1:00）（录音1 999:00）', '不存在的录音、对照里没有的编号、越界的时间：保持普通文字');
assert.equal(show(Recall.parts('（录音1 5:12、999:00）', resolve)), '（<w3@312|9/28 · 5:12>、999:00）', '一组里有一个对不上：括号留着');
assert.equal(show(Recall.parts('（录音1 5:12；录音3 3:20）', resolve)), '（<w3@312|9/28 · 5:12>；<w5@200|10/12 · 3:20>）', '一个括号里两段录音：括号留着');
assert.equal(show(Recall.parts('录音2 讲过沉没成本。', resolve)), '<w4@null|Week 4 Lecture> 讲过沉没成本。', '光有编号：换成录音名（点了去那段录音）');
assert.equal(show(Recall.parts('（录音 12:30）没有编号', resolve)), '（录音 12:30）没有编号');
assert.equal(show(Recall.parts('没有出处的回答', resolve)), '没有出处的回答');
same(Recall.parts('', resolve), []); same(Recall.parts(null, resolve), []);
assert.equal(show(Recall.parts('（录音1 5:12）', null)), '（录音1 5:12）', '没有校验用的索引：一个都不换');
assert.equal(show(Recall.parts('（录音1 5:13）', resolve)), '<w3@312|9/28 · 5:13>', '老回答差一秒：跳到最近的那一句');
{
  // 2.11 起的新回答（第四个参数）：时间要正好是某一句的开头。上一轮的模拟里，「差 20 秒以内算对」会放过所有乱编的时间
  const exact = Recall.resolver(labels, idx, { 1: [312, 313] }, true);
  same(exact(1, 312), { id: 'w3', t: 312, name: 'Week 3 Lecture', day: '9/28' });
  assert.equal(exact(1, 313), null, '新回答差一秒也不变按钮');
  same(exact(1, null), { id: 'w3', t: null, name: 'Week 3 Lecture' }, '光有编号的照旧能点过去');
  // 速览的第一段一律写成 0:00，老师开口往往在几秒以后：0:00 就是第一句
  { const late = Recall.index(Recall.number([{ id: 'a', title: '晚开口', startedAt: T0, duration: 60, segments: [seg(3, 'x'), seg(9, 'y')] }], null));
    same(Recall.resolver({ 1: 'a' }, late, { 1: [0] }, true)(1, 0), { id: 'a', t: 3, name: '晚开口', day: '9/7' }, '0:00 落到第一句'); assert.equal(Recall.resolver({ 1: 'a' }, late, {}, true)(1, 0), null, '材料里没给过的 0:00 照样不算'); }
  // 对不上的时间不能点，但「录音1」学生看不懂：换成日期的普通文字；不认识的编号没法换，原样
  const nameOf = n => (n === 1 ? '9/28' : ''), swap = t => show(Recall.parts(t, exact, nameOf));
  assert.equal(swap('要考（录音1 40:23）。'), '要考（9/28 · 40:23）。');
  assert.equal(swap('要考（录音1 5:12、40:23）。'), '要考（<w3@312|9/28 · 5:12>、40:23）。');
  assert.equal(swap('要考（录音1 40:23、5:12）。'), '要考（9/28 · 40:23、<w3@312|9/28 · 5:12>）。');
  assert.equal(swap('要考（录音1 · 40:23；录音9 1:00）。'), '要考（9/28 · 40:23；录音9 1:00）。');
  // 同一天录了两段：只写日期分不清，按钮上写录音名
  const two = Recall.index(Recall.number([{ id: 'a', title: '上午', startedAt: new Date(2026, 8, 28, 9).getTime(), segments: [{ t: 5, en: 'x' }] }, { id: 'b', title: '下午', startedAt: new Date(2026, 8, 28, 15).getTime(), segments: [{ t: 5, en: 'x' }] }], null));
  same([two.get('a').day, two.get('b').day], ['', '']);
  assert.equal(show(Recall.parts('（录音1 0:05）', Recall.resolver({ 1: 'a' }, two))), '<a@5|上午 · 0:05>');
  assert.match(Recall.parts('（录音1 5:12）', resolve).find(p => p.id).full, /Week 3 Lecture/, '鼠标停上去能看到完整的录音名');
}

same(Recall.cited('（录音1 5:12）和录音3，还有录音7 1:00', labels), { 1: 'w3', 3: 'w5' }, '只记回答里用到、对照里也有的');
assert.equal(Recall.cited('没有出处', labels), null); assert.equal(Recall.cited('（录音1 5:12）', null), null);
// 后来在最前面补了一段更早的录音：编号整体后移，旧回答里的编号换成新的
assert.equal(Recall.relabel('见（录音1 5:12、5:25）和录音3 的 3:20', labels, { w3: 2, w4: 3, w5: 4 }), '见（录音2 5:12、5:25）和录音4 的 3:20');
assert.equal(Recall.relabel('（录音1 5:12）', labels, { w3: 1 }), '（录音1 5:12）', '编号没变的不动');
// 那段录音删了、或者编号本来就是 AI 编的：不能留着旧编号（会撞上现在的另一段录音），换成不带编号的说法
assert.equal(Recall.relabel('（录音9 1:00）和（录音7 2:00），还有录音3', labels, { w3: 3, w4: 2 }), '（已删除的录音 1:00）和（某段录音 2:00），还有已删除的录音');
same(Recall.cites(Recall.relabel('（录音9 1:00）（录音7 2:00）', labels, { w3: 3 })), [], '换过以后不会再被认成出处');
assert.equal(Recall.relabel('（录音1 5:12）', null, null), '（某段录音 5:12）');
assert.equal(Recall.relabel('没有出处', labels, { w3: 2 }), '没有出处');
assert.equal(Recall.plain('商誉每年测一次（录音1 5:12、5:25），录音9 1:00 不在了', resolve), '商誉每年测一次（「Week 3 Lecture」 5:12、5:25），录音9 1:00 不在了', '复制：编号换成录音名');
assert.equal(Recall.plain('没有出处', resolve), '没有出处');
assert.ok(Recall.RULE.includes('（录音3 12:30）') && Recall.RULE.includes('不要编'), '提示词里给了固定格式，并要求没搜到不要编');
assert.ok(Recall.RULE_FULL.includes('（录音3 12:30）') && Recall.RULE_FULL.includes('不要编') && !/搜到/.test(Recall.RULE_FULL), '挑几节课细读：固定格式照旧，不提搜到 / 没搜到（这次没有搜）');
console.log('OK 出处：各种写法都认，校验后才变按钮（录音不在 / 编号不对 / 时间越界保持文字），编号变了能换算，复制换成录音名');

/* ====================================================================
   7. linkify（极简假 DOM）
   ==================================================================== */
class TextNode { constructor(v) { this.nodeType = 3; this.nodeValue = v; this.parentNode = null; } get textContent() { return this.nodeValue; } }
class El {
  constructor(tag) { this.nodeType = 1; this.tagName = tag.toUpperCase(); this.childNodes = []; this.parentNode = null; this.attrs = {}; this.className = ''; this.ownerDocument = doc; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  appendChild(n) { n.parentNode = this; this.childNodes.push(n); return n; }
  insertBefore(n, ref) { n.parentNode = this; this.childNodes.splice(this.childNodes.indexOf(ref), 0, n); return n; }
  removeChild(n) { this.childNodes.splice(this.childNodes.indexOf(n), 1); n.parentNode = null; return n; }
  get textContent() { return this.childNodes.map(n => n.textContent).join(''); }
  set textContent(v) { this.childNodes = []; this.appendChild(new TextNode(String(v))); }
  all(pred, out = []) { for (const n of this.childNodes) if (n.nodeType === 1) { if (pred(n)) out.push(n); n.all(pred, out); } return out; }
}
const doc = { createElement: tag => new El(tag), createTextNode: v => new TextNode(v) };
const el = (tag, ...kids) => { const e = new El(tag); for (const k of kids) e.appendChild(typeof k === 'string' ? new TextNode(k) : k); return e; };
{
  const root = el('div', el('p', '商誉每年测一次（录音1 5:12），', el('strong', '录音3 3:20'), ' 说不考。'), el('pre', '（录音1 5:12）'), el('code', '录音1 5:12'), el('a', '录音1 5:12'), el('p', '（录音9 1:00）<img src=x onerror=1>'));
  assert.equal(Recall.linkify(root, resolve), 2);
  const btns = root.all(n => n.tagName === 'BUTTON');
  same(btns.map(b => [b.className, b.attrs.type, b.attrs['data-sid'], b.attrs['data-t'], b.textContent]), [['tref cref', 'button', 'w3', '312', '9/28 · 5:12'], ['tref cref', 'button', 'w5', '200', '10/12 · 3:20']]);
  assert.equal(root.childNodes[0].textContent, '商誉每年测一次9/28 · 5:12，10/12 · 3:20 说不考。');
  assert.equal(root.childNodes[4].textContent, '（录音9 1:00）<img src=x onerror=1>', '对不上的原样留着，而且始终是文字节点');
  assert.equal(root.all(n => n.tagName === 'IMG').length, 0);
  assert.equal(Recall.linkify(root, resolve), 0, '再跑一遍不会重复换');
  const bare = el('div', '录音2 讲过。');
  assert.equal(Recall.linkify(bare, resolve), 1);
  assert.equal(bare.childNodes[0].attrs['data-t'], undefined, '光有编号的按钮不带时间');
  assert.equal(Recall.linkify(null, resolve), 0); assert.equal(Recall.linkify(el('div', '（录音1 5:12）'), null), 0); assert.equal(Recall.linkify({}, resolve), 0);
}
console.log('OK linkify：换成 .tref.cref 按钮（带录音 id 和时间），跳过 code / pre / a，不重复换');

/* ====================================================================
   8. 接线（静态检查）：每次都变的材料排在最后
   ==================================================================== */
assert.match(src, /context = \[context, exObj \? exObj\.text : ex, exObj && exObj\.tail\]\.filter\(Boolean\)\.join/, '搜到的原话（tail）要排在不变的材料后面');
assert.match(src, /\(cite \? \(cite\.full \? Recall\.RULE_FULL : Recall\.RULE\) : ''\) \+ \(wantNext \? NEXT_ASK : ''\)/, '引用规则加在系统提示词最后（材料后面）；挑几节课细读时换成不提「搜到的片段」的那一份');
// 2.9.0 审查后补的几处接线
assert.ok(src.includes("if (!hit.searched) cite = null;"), '这门课没有带转写的录音：不加引用规则（R3-03）');
assert.ok(/numberedRecs = async \(\) => Recall\.number\(\(await DB\.byIndex\('sessions', 'courseId', course\.id\)\)\.filter\(s => !\(typeof Todos !== 'undefined' && Todos\.isCopy && Todos\.isCopy\(s\)\)\)/.test(src), '云同步的冲突副本不参加编号和搜索（R3-06）');
assert.ok(src.includes('cite.given = Recall.givenWith(cite.given, turns, nowOf)'), '追问时把上文里核对过的出处并进这次的 given');
assert.match(src, /cite = r\.cite \|\| null;[\s\S]{0,260}withPast\(\);\s*\n\s*\};[\s\S]{0,4000}await gather\(1 \/ 3\);/, '材料太长、缩减后重问：换了新材料以后要再并一次上文里的出处（页面上的走法在 check_features.py 里）');
assert.ok(src.includes('Recall.resolver(m.cites, citeIdx, m.citeT, !!m.pr)') && src.includes('m.citeT = Recall.citedTimes(m.content, cite.given)') && src.includes("cite.given = Recall.given(recTxt + '\\n' + tail)"), '回答里核对过的时间跟着回答存、显示时用它校验（D4）');
assert.ok(src.includes('prev: prevs && prevs.length ? prevs : prev') && src.includes('before = asked.slice(0, -1)') && src.includes('prevs: before.slice(-3).reverse()'), '追问往回找最近 3 个问题（R3-08）');
assert.match(src, /tail: `## 今天\\n\$\{new Date\(\)\.toLocaleString\('zh-CN'\)\}/, '「今天几点」每次都变，也放在最后');
console.log('OK 每次提问都变的部分（今天、搜到的原话、引用规则）排在不变的材料后面，不打乱可缓存的前缀');
