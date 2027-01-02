/* 仅使用 Node 自带模块和假数据，不联网、不需要 API key，也不碰浏览器。
   验证 app.js 里「改一处、学一处」（FixLearn）不碰界面的逻辑：
     1. 从一句话改前改后里认出「错的 → 对的」，以及哪些不许学（常见短词、只改大小写标点、整句重写……）
     2. 学到的规则格式和课程设置里手填的一样，用 live.js 里真的 speechCorrector / LiveSession 验证下一次录音会生效
     3. 套用到以前的录音：整词、不分大小写、只改英文、原文留在 raw、记一笔 fixLog；撤回能原样改回去
     4. 正在录音 / 正在翻译的那一段跳过；中途有一段写不进去，别的照样改、照样能撤回
   app.js 整个文件要浏览器环境才跑得起来，这里只把 FixLearn 那一段截出来求值。
   不衡量真实课堂上学生会怎么改转写。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const appSrc = read('app.js'), liveSrc = read('live.js');
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
const clone = x => JSON.parse(JSON.stringify(x));

/* ---------- 把 FixLearn 截出来 ---------- */
const from = appSrc.indexOf('const FixLearn = (() => {');
const to = appSrc.indexOf('/* ---------- 录音回看 ---------- */', from);
assert.ok(from >= 0 && to > from, '在 app.js 里没找到 FixLearn 那一段（改名或挪位置了？）');
const fixSrc = appSrc.slice(from, to);
assert.ok(!/\(\?<[=!]/.test(fixSrc), 'FixLearn 里不能有正则 lookbehind（老 iPadOS 解析不了，整个脚本都会挂）');
assert.ok(!/sk-[A-Za-z0-9]{8,}|AIza[0-9A-Za-z_-]{20,}/.test(fixSrc), 'FixLearn 里不能有 key');
assert.ok(!/DB\.put\(/.test(fixSrc), 'FixLearn 写库只能用 DB.patch');

/* ---------- 真的 speechCorrector / LiveSession（live.js） ---------- */
let nextId = 0;
const liveCtx = vm.createContext({
  DB: { uid: () => String(++nextId) },
  Settings: { load: () => ({ liveEnglishOnly: true, liveMode: 'SMART', liveLanguage: 'auto', draftMode: 'off', translatePace: 'fast' }) },
  Extract: { vocabulary: () => [] }, AI: {},
  setTimeout: () => ++nextId, clearTimeout: () => {}, clearInterval: () => {},
});
const { speechCorrector, LiveSession } = vm.runInContext(liveSrc + '\n;({ speechCorrector, LiveSession })', liveCtx);

/* ---------- 认「（冲突副本）」用的是 todos.js 里那一个判断（和首页、翻原话同一个） ---------- */
const Todos = vm.runInNewContext(read('todos.js') + '\nTodos', { console });

/* ---------- 假环境 ---------- */
function makeEnv(over = {}) {
  const env = { store: { sessions: new Map(), courses: new Map() }, patches: [], live: null, translating: new Set(), refilling: new Set(), failOn: new Set(), toasts: [], loads: 0 };
  let uid = 0;
  const sandbox = Object.assign({
    console, speechCorrector, Todos,
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    fmtDate: t => 'D' + t, fmtTime: t => 'T' + t,
    toast: m => env.toasts.push(m), loadCourses: async () => { env.loads++; },
    setTimeout: () => 0,
    State: { get live() { return env.live; } },
    SessionTr: { running: id => env.translating.has(id) ? {} : null },
    Retranscribe: { busy: id => env.refilling.has(id) },
    DB: {
      uid: p => p + (++uid),
      get: async (store, id) => { const r = env.store[store].get(id); return r ? clone(r) : undefined; },
      byIndex: async (store, index, value) => [...env.store[store].values()].filter(r => r[index] === value).map(clone),
      patch: async (store, id, fn) => {
        if (env.failOn.has(id)) throw new Error('存储空间不足');
        const cur = env.store[store].get(id);
        if (!cur) return null;
        const next = clone(cur);
        if (fn(next) === false) return next;
        env.store[store].set(id, next); env.patches.push({ store, id });
        return next;
      },
      put: async () => { throw new Error('不许用 DB.put 整条覆盖'); },
    },
  }, over);
  env.F = vm.runInNewContext(fixSrc + '\nFixLearn', sandbox);
  return env;
}
const env0 = makeEnv();
const F = env0.F;

(async () => {
  /* ====================================================================
     0. 上限要和 live.js、课程设置对得上
     ==================================================================== */
  assert.equal(F.MAX_RULES, 50); assert.equal(F.MAX_LEN, 80); assert.equal(F.MAX_WORDS, 4);
  assert.ok(liveSrc.includes('rules.slice(0,' + F.MAX_RULES + ')'), 'live.js 的 speechCorrector 只读前 50 条：上限改了要一起改');
  assert.ok(liveSrc.includes('from.length <= ' + F.MAX_LEN + ' && to.length <= ' + F.MAX_LEN), 'live.js 里每侧最多 80 个字：上限改了要一起改');
  assert.ok(appSrc.includes('speechRules.length >= ' + F.MAX_RULES), '课程设置里最多 50 条：上限改了要一起改');
  assert.ok(appSrc.includes("split(/→|->/)") && appSrc.includes("r.from+' → '+r.to"), '课程设置里一行一条「错的 → 对的」的格式变了，学到的规则要跟着核对');
  console.log('OK 条数、长度上限和 live.js、课程设置一致');

  /* ====================================================================
     1. 从改前改后里认出「错的 → 对的」
     ==================================================================== */
  const P = (a, b) => F.pairsOf(a, b);
  same(P('We use a cruel basis in this course.', 'We use accrual basis in this course.'), [{ from: 'a cruel', to: 'accrual' }], '最典型的：两个词听成了一个词');
  same(P('The cash lesser statement is next.', 'The cash lessor statement is next.'), [{ from: 'lesser', to: 'lessor' }], '单个不常见的词可以学');
  same(P('It is a cruel.', 'It is accrual.'), [{ from: 'a cruel', to: 'accrual' }], '词后面跟着的句号不算进规则');
  same(P('We call it "a cruel" basis', 'We call it "accrual" basis'), [{ from: 'a cruel', to: 'accrual' }], '引号不算进规则');
  same(P('Then the tea account shows the balance.', 'Then the T-account shows the balance.'), [{ from: 'tea account', to: 'T-account' }], '改后的写法可以带连字符、大写');
  same(P('The jst rate is ten percent.', 'The GST rate is ten percent.'), [{ from: 'jst', to: 'GST' }], '改成缩写');
  same(P('I f r s nine applies here today okay.', 'IFRS 9 applies here today okay.'), [], '改前那段全是一两个字母的词：不学');
  // 句首：规则里记成小写；全大写的缩写、原来就是小写开头的不动
  same(P('A cruel basis records revenue when earned.', 'Accrual basis records revenue when earned.'), [{ from: 'a cruel', to: 'accrual' }], '句首的大写不带进规则');
  same(P('That is it. A cruel basis is next.', 'That is it. Accrual basis is next.'), [{ from: 'a cruel', to: 'accrual' }], '上一句句号后面也算句首');
  same(P('Jst applies to most goods.', 'GST applies to most goods.'), [{ from: 'jst', to: 'GST' }], '句首的全大写缩写保持大写');
  same(P('We met canes yesterday.', 'We met Keynes yesterday.'), [{ from: 'canes', to: 'Keynes' }], '句子中间的人名保持大写');
  // 一句里改了两处
  same(P('The a cruel basis and the cash lesser statement.', 'The accrual basis and the cash lessor statement.'), [{ from: 'a cruel', to: 'accrual' }, { from: 'lesser', to: 'lessor' }], '一句里两处各算各的');

  // 不许学的
  const no = (a, b, why) => same(P(a, b), [], why);
  no('We use a basis here.', 'We use the basis here.', '把 a 改成 the：常见词，不学');
  no('Is it done?', 'Exit done?', '改前全是常见词（is it）：不学');
  no('They want to by shares.', 'They want to buy shares.', '两个字母的词（by）：不学');
  no('That is there book.', 'That is their book.', 'there / their：常见词，不学');
  no('the gst rate', 'The GST rate.', '只改大小写和标点');
  no('We use accrual basis', 'We use accrual basis.', '只加了句号');
  // 2.9.0 审查 R3-04：听写把一个术语拆成两个词（或反过来）是最常见的错，只差一个空格的也要能学
  same(P('The good will is tested.', 'The goodwill is tested.'), [{ from: 'good will', to: 'goodwill' }], '两个常见词并成一个术语：能学');
  same(P('The cash flow statement', 'The cashflow statement'), [{ from: 'cash flow', to: 'cashflow' }], '空格连写：能学');
  same(P('We mark up the price by ten percent.', 'We markup the price by ten percent.'), [{ from: 'mark up', to: 'markup' }]);
  same(P('Net in come rises here.', 'Net income rises here.'), [{ from: 'in come', to: 'income' }]);
  same(P('The goodwill is tested.', 'The good will is tested.'), [{ from: 'goodwill', to: 'good will' }], '一个词拆成两个：能学');
  no('It may be late today.', 'It maybe late today.', 'may be → maybe：两种写法都是平常话，不学');
  no('Put it in to the account.', 'Put it into the account.', 'in to → into：不学');
  no('That is a head of time.', 'That is ahead of time.', 'a head → ahead：不学');
  no('He is on it.', 'He is onit.', '并出来不到 5 个字母：不学');
  no("It's value is high.", 'Its value is high.', "It's → its 只差一个撇号：还是算没改");
  no('a right of use asset is here', 'a right-of-use asset is here', '只是加了连字符');
  // 2.9.0 审查 D3：日常短词（多半是同音词）记成规则以后，每节课里本来对的也会被改掉 → 不学
  for (const [f, t] of [['buy', 'by'], ['hour', 'our'], ['form', 'from'], ['sat', 'set'], ['won', 'one'], ['sea', 'see'], ['son', 'sun'], ['week', 'weak'], ['ate', 'eight'], ['red', 'read'], ['led', 'lead'],
    ['end', 'and'], ['add', 'ad'], ['cash', 'cache'], ['tax', 'tacks'], ['sale', 'sell'], ['rate', 'rent'], ['cost', 'coast'], ['debt', 'dead'], ['law', 'low'], ['high', 'hi'], ['low', 'law'], ['real', 'reel'],
    ['true', 'through'], ['data', 'date'], ['sum', 'some'], ['net', 'next'], ['due', 'do'], ['fee', 'free'], ['pay', 'pain'], ['flaw', 'flow'], ['cell', 'sell'], ['tea', 'T'], ['whole', 'hole'], ['here', 'hear']]) {
    no(`We should record the ${f} amount in the ledger today.`, `We should record the ${t} amount in the ledger today.`, `${f} → ${t}：单独一个日常短词，不学`);
    assert.equal(F.judge(f, t), 'common', f + ' → ' + t);
  }
  same(P('The jst rate is ten percent.', 'The GST rate is ten percent.'), [{ from: 'jst', to: 'GST' }], '一个元音都没有的短词不是英文单词，是缩写听错了：能学');
  same(P('The lesser pays rent.', 'The lessor pays rent.'), [{ from: 'lesser', to: 'lessor' }], '5 个字母以上、不在常见词里的单个词照旧能学');
  same(P('It is a buy back plan.', 'It is a buyback plan.'), [{ from: 'buy back', to: 'buyback' }], '短词出现在并词里不受这条限制');
  no('accrual basis accounting', 'accrual-basis accounting', '只是加了连字符');
  no('The cost is high.', 'The costs is high.', '单复数变化不是听错');
  no('We are cost the product.', 'We are costing the product.', '时态变化不是听错');
  no('The class is big.', 'The classes is big.', 'class / classes');
  no('We use basis here.', 'We use accrual basis here.', '只是加了一个词');
  no('We really use accrual basis here.', 'We use accrual basis here.', '只是删了一个词');
  no('So basically what I was trying to say is something else entirely.', 'The accrual basis records revenue when it is earned not received.', '整句重写');
  no('We use a cruel in the course today okay.', 'We use the accrual accounting basis method in the course today okay.', '改后超过 4 个词');
  no('one two alpha beta gamma delta epsilon six seven eight nine ten eleven twelve', 'one two red green blue pink grey six seven eight nine ten eleven twelve', '改前超过 4 个词');
  no('The rate is 24 percent.', 'The rate is 25 percent.', '改前那段不是字母词（数字）');
  no('今天讲权责发生制。', '今天讲收付实现制。', '中文原文不学');
  no('', 'accrual basis', '改前是空的');
  no('a cruel basis', '', '改后是空的');
  no('We use lesser here.', 'We use lessor -> here.', '改后带箭头，存不进「错的 → 对的」的格式');
  // 一句话里常见词和可学的各有一处：只留可学的那处
  same(P('We use a cruel basis in a course.', 'We use accrual basis in the course.'), [{ from: 'a cruel', to: 'accrual' }], '同一句里的 a → the 不带出来');

  // judge 的每种拒绝原因
  assert.equal(F.judge('a cruel', 'accrual'), '');
  assert.equal(F.judge('', 'x'), 'empty'); assert.equal(F.judge('x', ''), 'empty');
  assert.equal(F.judge('lesser', 'f'.repeat(81)), 'long'); assert.equal(F.judge('a b c d e', 'x'), 'long');
  assert.equal(F.judge('a b c lesser', 'lessor'), ''); assert.equal(F.judge('lesser', 'w x y z'), ''); assert.equal(F.judge('lesser', 'v w x y z'), 'long');
  assert.equal(F.judge('ifrs 9', 'IFRS nine'), 'letters'); assert.equal(F.judge('cruel, basis', 'accrual'), 'letters'); assert.equal(F.judge('权责', 'accrual'), 'letters');
  assert.equal(F.judge('lesser', '...'), 'letters'); assert.equal(F.judge('lesser', 'lessor → x'), 'letters'); assert.equal(F.judge('lesser', 'a\nb'), 'letters');
  assert.equal(F.judge('gst', 'GST'), 'same'); assert.equal(F.judge('cash flow', 'cashflow'), '', '并成一个词：能学'); assert.equal(F.judge('right of use', 'right-of-use'), 'same'); assert.equal(F.judge("it's", 'its'), 'same'); assert.equal(F.judge('may be', 'maybe'), 'common');
  for (const w of ['a', 'the', 'is', 'it', 'to', 'of', 'and', 'that', 'there', 'they', "don't", 'ok', 'xy', 'in come', 'is it', 'a the of']) assert.equal(F.judge(w, 'accrual'), 'common', w + ' 太常见，不许学');
  assert.equal(F.judge('a cruel', 'accrual'), '', '词组里只要有一个不常见的词就可以');
  assert.equal(F.judge('asset', 'assets'), 'inflect'); assert.equal(F.judge('lease', 'leasing'), 'inflect'); assert.equal(F.judge('companies', 'company'), 'inflect');
  assert.equal(F.judge('bases', 'basis'), '', 'bases → basis 不算单复数（可能真是听错）');
  assert.equal(F.judge('sales', 'cost of sales'), 'loop', '改后的写法里又有改前的写法：套用两遍会越改越长');
  console.log('OK 认得出小范围的词语替换；常见短词、只改大小写标点、单复数、整句重写、加词删词都不学');

  // 一次保存里的多句：去重、计数、最多 6 条；同一个「错的」两种改法取多的那个
  same(F.suggest([
    { before: 'We use a cruel basis.', after: 'We use accrual basis.' },
    { before: 'Again a cruel basis.', after: 'Again accrual basis.' },
    { before: 'And a cruel method.', after: 'And acrual method.' },
    { before: 'The cash lesser.', after: 'The cash lessor.' },
    { before: 'A to the.', after: 'The to a.' },
  ]), [{ from: 'a cruel', to: 'accrual', n: 2 }, { from: 'lesser', to: 'lessor', n: 1 }]);
  assert.equal(F.suggest(Array.from({ length: 9 }, (_, i) => ({ before: 'we see wordx' + 'abcdefghi'[i] + ' here', after: 'we see fixed' + 'abcdefghi'[i] + ' here' }))).length, 6, '一次最多问 6 条');
  same(F.suggest(null), []); same(F.suggest([null, {}, { before: 'x' }]), []);
  console.log('OK 一次保存里的多处改动去重、计数、限量');

  /* ====================================================================
     2. 规则格式 + 真的 speechCorrector / LiveSession
     ==================================================================== */
  const course = { id: 'c', name: 'ACC', speechRules: [{ from: 'old one', to: 'old 1' }] };
  same(F.addRule(course, 'a cruel', 'accrual'), { status: 'added', changed: true });
  same(course.speechRules, [{ from: 'old one', to: 'old 1' }, { from: 'a cruel', to: 'accrual' }], '新规则加在后面，只有 from / to 两个字段');
  same(F.addRule(course, 'a cruel', 'accrual'), { status: 'same', changed: false }, '一样的规则不重复加');
  same(F.addRule(course, 'A Cruel', 'accrual'), { status: 'same', changed: false }, '「错的」不分大小写算同一条');
  same(F.addRule(course, 'a cruel', 'accruals'), { status: 'clash', prev: 'accrual', changed: false }, '同一个「错的」已有别的写法：先问，不悄悄加第二条');
  assert.equal(course.speechRules.length, 2);
  same(F.addRule(course, 'a cruel', 'accruals', true), { status: 'replaced', prev: 'accrual', changed: true });
  same(course.speechRules[1], { from: 'a cruel', to: 'accruals' });
  assert.equal(F.dropRule(course, 'a cruel', 'accruals', 'accrual'), true, '撤回「换成新的」= 换回原来的写法');
  same(course.speechRules[1], { from: 'a cruel', to: 'accrual' });
  assert.equal(F.dropRule(course, 'a cruel', 'something else'), false, '规则已经被改成别的了就不动');
  assert.equal(F.dropRule(course, 'a cruel', 'accrual'), true);
  same(course.speechRules, [{ from: 'old one', to: 'old 1' }], '撤回后和原来一模一样');
  const bare = { id: 'n' };
  same(F.addRule(bare, 'lesser', 'lessor'), { status: 'added', changed: true }); same(bare.speechRules, [{ from: 'lesser', to: 'lessor' }], '老课程没有 speechRules 字段也能加');
  const full = { speechRules: Array.from({ length: 50 }, (_, i) => ({ from: 'word' + i, to: 'fix' + i })) };
  same(F.addRule(full, 'lesser', 'lessor'), { status: 'full', changed: false }); assert.equal(full.speechRules.length, 50, '到 50 条就不再加');
  same(F.addRule(full, 'word3', 'better', true), { status: 'replaced', prev: 'fix3', changed: true }); assert.equal(full.speechRules.length, 50, '满了也能替换已有的那条');

  // 学到的规则和课程设置里的写法来回一致（一行一条，箭头分隔）
  const learned = F.pairsOf('Then the tea account and a cruel basis.', 'Then the T-account and accrual basis.');
  const lines = learned.map(r => r.from + ' → ' + r.to).join('\n');
  same(lines.split(/\n/).map(line => { const pair = line.split(/→|->/).map(v => v.trim().replace(/\s+/g, ' ')); assert.equal(pair.length, 2); return { from: pair[0], to: pair[1] }; }), learned, '课程设置里打开再保存，规则不走样');

  // 真的 speechCorrector：下一次录音会按学到的规则改
  const fix = speechCorrector(learned);
  assert.equal(fix('On an A Cruel basis, the tea account is used.'), 'On an accrual basis, the T-account is used.', '整词、不分大小写');
  assert.equal(fix('A cruelty free tea accountant.'), 'A cruelty free tea accountant.', '只是开头几个字母一样的词不改');
  // 真的 LiveSession：收到一句定稿时按这门课的规则改，原文留在 raw
  const sess = new LiveSession({ course: { id: 'c', speechRules: learned } });
  sess.record = { highlights: [], confused: [] }; sess.newSamples = 16000 * 30;
  sess.onFinalText('We use a cruel basis and the tea account.');
  assert.equal(sess.segments.map(g => g.en).join(' '), 'We use accrual basis and the T-account.');
  assert.equal(sess.segments[0].raw, 'We use a cruel basis and the tea account.', '录音时被规则改过的句子，原文在 raw');
  // 被拒绝的那些如果真成了规则会误伤：用真的 speechCorrector 演示一遍，说明为什么要拒绝
  assert.equal(speechCorrector([{ from: 'a', to: 'the' }])('This is a test of a method.'), 'This is the test of the method.');
  console.log('OK 规则格式和手填的一致；真的 speechCorrector / LiveSession 在下一次录音里按学到的规则改');

  /* ====================================================================
     3. 套用到以前的录音 / 撤回
     ==================================================================== */
  const rule = { from: 'a cruel', to: 'accrual' };
  const mk = () => ({
    id: 'A', courseId: 'c', title: 'Week 3', startedAt: 1000, duration: 100, brief: { v: 1, tldr: '速览' }, chat: [{ role: 'user', content: '问' }],
    highlights: [{ t: 0, near: 'We use a cruel basis.' }],
    segments: [
      { id: 'g0', t: 0, en: 'We use a cruel basis.', zh: '我们用权责发生制。', status: 'done' },
      { id: 'g1', t: 10, en: 'A Cruel basis, then a cruel basis again.', zh: '', status: 'done' },
      { id: 'g2', t: 20, en: 'This is a cruelty free example.', zh: '', status: 'done' },
      { id: 'g3', t: 30, en: 'It is called a cruel.', zh: '', status: 'done', raw: 'It is called a crew el.' },
      { id: 'g4', t: 40, gap: true, gapSecs: 20, status: 'done', en: '[About 20 秒 here were not transcribed: a cruel basis]', zh: '（空档）' },
      { id: 'g5', t: 50, en: 'Nothing to change here.', zh: '', status: 'done' },
    ],
  });
  // 找出会被改的地方（用的是真的 speechCorrector）
  same(F.pieces('A Cruel basis, then a cruel basis again.', rule), { bits: ['', ' basis, then ', ' basis again.'], hits: ['A Cruel', 'a cruel'] });
  same(F.pieces('This is a cruelty free example.', rule), { bits: ['This is a cruelty free example.'], hits: [] });
  const sc = F.scanSession(mk(), rule);
  assert.equal(sc.count, 4); same(sc.segs.map(x => [x.i, x.n]), [[0, 1], [1, 2], [3, 1]], '整词匹配：cruelty 不算；空档占位句不碰');
  for (const x of sc.segs) { const p = F.pieces(x.before, rule); assert.equal(p.bits.map((b, i) => b + (i < x.tos.length ? x.tos[i] : '')).join(''), x.after, '预览里拼出来的改后样子就是真正会写进去的'); }
  // 2.9.0 审查 UX-8：被换掉的那段原来是大写开头（句首），换上去的也大写开头，句子不会变成小写开头
  same(sc.segs[1].tos, ['Accrual', 'accrual']);
  same(F.rewrite('A cruel basis records revenue when earned.', rule), { after: 'Accrual basis records revenue when earned.', n: 1, tos: ['Accrual'] });
  same(F.rewrite('We use a cruel basis.', rule), { after: 'We use accrual basis.', n: 1, tos: ['accrual'] }, '句子中间的照规则原样写');
  same(F.rewrite('Jst applies. The jst rate.', { from: 'jst', to: 'GST' }), { after: 'GST applies. The GST rate.', n: 2, tos: ['GST', 'GST'] }, '规则里本来就是大写的不动');
  same(F.rewrite('Canes said so.', { from: 'canes', to: 'Keynes' }).after, 'Keynes said so.');
  same(F.rewrite('Another A CRUEL basis example. "A cruel basis" again, (A cruel one) too.', rule).tos, ['accrual', 'Accrual', 'accrual'], '只有句首的才大写；句子中间原来大写的（全大写、括号里的）照规则写');
  same(F.rewrite('First point。A cruel basis is next! A cruel one.', rule).tos, ['accrual', 'Accrual'], '中文句号后面没有空格的不算句首；英文句号加空格后面的算');
  assert.equal(F.rewrite('Nothing here.', rule), null);
  // 第四轮审查：「对的」头一个词本来就是小写开头、后面带大写的专有写法，句首也照原样写（不是 IPhone / EBay / MRNA）
  for (const [text, r, want] of [
    ['I phone sales grew last year. Then the i phone took off.', { from: 'i phone', to: 'iPhone' }, 'iPhone sales grew last year. Then the iPhone took off.'],
    ['E bay is a marketplace. We looked at e bay.', { from: 'e bay', to: 'eBay' }, 'eBay is a marketplace. We looked at eBay.'],
    ['M RNA vaccines came later. The m RNA case.', { from: 'm rna', to: 'mRNA' }, 'mRNA vaccines came later. The mRNA case.'],
    ['P h matters here.', { from: 'p h', to: 'pH value' }, 'pH value matters here.'],
    // 普通的小写词照旧跟着句首大写，哪怕后面的词里带大写
    ['P value is below five percent. The p value matters.', { from: 'p value', to: 'p-value' }, 'P-value is below five percent. The p-value matters.'],
    ['A cruel basis is required.', { from: 'a cruel basis', to: 'accrual basis under IFRS' }, 'Accrual basis under IFRS is required.'],
  ]) assert.equal(F.rewrite(text, r).after, want, text);
  assert.equal(speechCorrector([rule])('A cruel basis.'), 'accrual basis.', '录音时的纠错（live.js）没有动，还是照规则原样写');

  const a = mk(), before = clone(a);
  assert.equal(F.applySession(a, rule, 'b1', 5000), 4);
  same(a.segments.map(g => g.en), ['We use accrual basis.', 'Accrual basis, then accrual basis again.', 'This is a cruelty free example.', 'It is called accrual.', before.segments[4].en, 'Nothing to change here.']);
  same(a.segments.map(g => g.zh), before.segments.map(g => g.zh), '中文译文一个字不动');
  assert.equal(a.segments[0].raw, 'We use a cruel basis.', '改之前的原文留在 raw');
  assert.equal(a.segments[3].raw, 'It is called a crew el.', 'raw 里已经有更早的原文就不覆盖');
  assert.equal(a.segments[2].raw, undefined); assert.equal(a.segments[5].raw, undefined);
  same([a.brief, a.chat, a.highlights, a.title, a.duration], [before.brief, before.chat, before.highlights, before.title, before.duration], '速览、聊天、标记这些别的字段不动');
  assert.equal(a.fixLog.length, 1);
  same({ id: a.fixLog[0].id, at: a.fixLog[0].at, from: a.fixLog[0].from, to: a.fixLog[0].to, n: a.fixLog[0].n }, { id: 'b1', at: 5000, from: 'a cruel', to: 'accrual', n: 4 });
  same(a.fixLog[0].items, [
    { k: 'g0', t: 0, was: 'We use a cruel basis.', now: 'We use accrual basis.', raw: 1 },
    { k: 'g1', t: 10, was: 'A Cruel basis, then a cruel basis again.', now: 'Accrual basis, then accrual basis again.', n: 2, raw: 1 },
    { k: 'g3', t: 30, was: 'It is called a cruel.', now: 'It is called accrual.' },
  ]);
  assert.equal(F.applySession(a, rule, 'b2', 6000), 0, '再套用一遍：没有可改的了');
  assert.equal(a.fixLog.length, 1, '没改东西就不多记一笔');
  // 撤回：原样改回去
  const a2 = clone(a);
  same(F.undoSession(a2, 'b1'), { back: 4, kept: 0 }, '撤回的数目和套用时一样按「处」算');
  same(a2, before, '撤回以后和套用之前一模一样（raw、fixLog 都不留痕迹）');
  assert.equal(F.undoSession(a2, 'b1'), null, '已经撤回过的不能再撤一次');
  // 套用之后又手动改过的句子：撤回时不动
  const a3 = clone(a);
  a3.segments[0].en = 'We use the accrual basis of accounting.';
  same(F.undoSession(a3, 'b1'), { back: 3, kept: 1 });
  assert.equal(a3.segments[0].en, 'We use the accrual basis of accounting.'); assert.equal(a3.segments[0].raw, 'We use a cruel basis.');
  assert.equal(a3.segments[1].en, before.segments[1].en); assert.equal(a3.segments[3].en, before.segments[3].en); assert.equal(a3.segments[3].raw, 'It is called a crew el.');
  assert.equal(a3.fixLog, undefined);
  // 两次不同的套用，各撤各的
  const a4 = mk();
  a4.segments[5].en = 'The cash lesser is here.';
  F.applySession(a4, rule, 'b1', 1); F.applySession(a4, { from: 'lesser', to: 'lessor' }, 'b2', 2);
  assert.equal(a4.fixLog.length, 2);
  same(F.undoSession(a4, 'b1'), { back: 4, kept: 0 });
  assert.equal(a4.segments[5].en, 'The cash lessor is here.'); assert.equal(a4.segments[0].en, 'We use a cruel basis.'); same(a4.fixLog.map(e => e.id), ['b2']);
  // 记录只留最近 12 次；格式不对的老记录不会让它出错
  const a5 = mk(); a5.fixLog = 'bad';
  for (let i = 0; i < 15; i++) { a5.segments[5].en = 'see wordq' + i + ' now'; F.applySession(a5, { from: 'wordq' + i, to: 'fixedq' + i }, 'k' + i, i); }
  assert.equal(a5.fixLog.length, F.KEEP_LOG); assert.equal(a5.fixLog[0].id, 'k3'); assert.equal(a5.fixLog[11].id, 'k14');
  same(F.logOf({ fixLog: [null, {}, { id: 'x', items: [] }, { id: 'y', items: [{ k: 'g', t: 0, was: 'a', now: 'b' }] }] }).map(e => e.id), ['y']);
  same(F.logOf(null), []); same(F.logOf({}), []);
  same(F.scanSession({ segments: [null, { en: 5 }, { id: 'z', t: 0, en: '' }] }, rule), { count: 0, segs: [] }, '缺字段的老数据不出错');
  same(F.scanSession({}, rule), { count: 0, segs: [] });
  console.log('OK 套用：整词、不分大小写、只改英文、原文留在 raw、记一笔；撤回原样改回，手动改过的不动');

  /* ====================================================================
     4. 整门课：记住 / 不记了 / 预览 / 套用 / 撤回（假的 DB）
     ==================================================================== */
  const env = makeEnv(), G = env.F;
  env.store.courses.set('c', { id: 'c', name: 'ACC', speechRules: [{ from: 'old one', to: 'old 1' }] });
  const sessOf = (id, startedAt, lines, extra) => Object.assign({ id, courseId: 'c', title: 'S-' + id, startedAt, segments: lines.map((en, i) => ({ id: id + i, t: i * 10, en, zh: '中' + i, status: 'done' })) }, extra);
  env.store.sessions.set('A', sessOf('A', 3000, ['We use a cruel basis.', 'Nothing here.']));
  env.store.sessions.set('B', sessOf('B', 2000, ['A cruel basis and a cruel method.', 'More a cruel things.']));
  env.store.sessions.set('C', sessOf('C', 4000, ['Live a cruel basis.']));
  env.store.sessions.set('D', sessOf('D', 1000, ['Translating a cruel basis.']));
  env.store.sessions.set('E', sessOf('E', 500, ['Clean sentence.']));
  env.store.sessions.set('X', Object.assign(sessOf('X', 100, ['Other course a cruel basis.']), { courseId: 'other' }));
  // 云同步留下的「（冲突副本）」：里面的句子和 A 一样。数「还有几处」、预览、套用都不算它（不算的话 A 那一处会数两遍）
  env.store.sessions.set('A-cabc12', sessOf('A-cabc12', 3000, ['We use a cruel basis.', 'Nothing here.'], { title: 'S-A（冲突副本）' }));
  const snap = () => clone([...env.store.sessions.entries()]);

  // 记住
  let r = await G.remember('c', 'a cruel', 'accrual');
  assert.equal(r.status, 'added'); same(env.store.courses.get('c').speechRules, [{ from: 'old one', to: 'old 1' }, { from: 'a cruel', to: 'accrual' }]);
  assert.equal(env.patches.length, 1);
  r = await G.remember('c', 'a cruel', 'accrual');
  assert.equal(r.status, 'same'); assert.equal(env.patches.length, 1, '已经有同样的规则：不写库');
  r = await G.remember('c', 'a cruel', 'acrual');
  assert.equal(r.status, 'clash'); assert.equal(r.prev, 'accrual'); assert.equal(env.patches.length, 1);
  assert.equal((await G.remember('gone', 'lesser', 'lessor')).status, 'gone', '课程被删了：如实说，不新建');
  env.store.courses.set('f', { id: 'f', speechRules: Array.from({ length: 50 }, (_, i) => ({ from: 'word' + i, to: 'fix' + i })) });
  assert.equal((await G.remember('f', 'lesser', 'lessor')).status, 'full'); assert.equal(env.store.courses.get('f').speechRules.length, 50);
  // 不记了
  await G.remember('c', 'lesser', 'lessor');
  same(await G.forget('c', 'lesser', 'lessor'), { ok: true, rules: [{ from: 'old one', to: 'old 1' }, { from: 'a cruel', to: 'accrual' }] });
  assert.equal((await G.forget('c', 'lesser', 'lessor')).ok, false, '已经不在了：不动别的规则');

  // 2.9.0 审查 D3：问「要不要记住」之前先数一下这门课别的句子里还有多少处（只数不改；别的课不算）
  {
    const b4 = snap(), n4 = env.patches.length;
    same(await G.countLeft([rule, { from: 'lesser', to: 'lessor' }, { from: 'clean', to: 'clear' }], 'c'), [{ places: 6, sessions: 4 }, { places: 0, sessions: 0 }, { places: 1, sessions: 1 }], '「还有 N 处」：冲突副本不算');
    same(snap(), b4, '数一下不改任何东西'); assert.equal(env.patches.length, n4);
    same(await G.courseLog('c'), [], '还没批量改过：整门课的记录是空的');
  }

  // 预览：C 正在录音、D 正在翻译 → 跳过并说明；别的课不碰；预览不写库
  env.live = { record: { id: 'C' } }; env.translating.add('D');
  const beforeAll = snap(), nPatch = env.patches.length;
  const pv = await G.scanAll(rule, 'c');
  assert.equal(pv.total, 4); same(pv.sessions.map(s => [s.id, s.count]), [['A', 1], ['B', 3]], '新的在前；各几处');
  same(pv.skipped, [{ title: 'S-C', why: '正在录音' }, { title: 'S-D', why: '正在翻译成中文' }]);
  same(snap(), beforeAll, '预览不改任何东西'); assert.equal(env.patches.length, nPatch);

  // 套用
  const done = await G.applyAll(rule, 'c');
  assert.equal(done.sessions, 2); assert.equal(done.places, 4); same(done.ids, ['A', 'B']); same(done.failed, []);
  same(done.skipped, [{ title: 'S-C', why: '正在录音' }, { title: 'S-D', why: '正在翻译成中文' }]);
  assert.equal(env.store.sessions.get('A').segments[0].en, 'We use accrual basis.');
  same(env.store.sessions.get('B').segments.map(g => g.en), ['Accrual basis and accrual method.', 'More accrual things.']);
  same(env.store.sessions.get('B').segments.map(g => g.zh), ['中0', '中1']);
  for (const id of ['C', 'D', 'E', 'X', 'A-cabc12']) same(env.store.sessions.get(id), new Map(beforeAll).get(id), id + ' 不该被动到');
  assert.equal(env.store.sessions.get('A').fixLog[0].id, done.batch); assert.equal(env.store.sessions.get('B').fixLog[0].id, done.batch, '同一次套用，各段录音记的是同一个编号');
  same(env.patches.slice(nPatch).map(p => p.id), ['A', 'B'], '只写真的改了的那几段');
  // 2.9.0 审查 UX-1：套用结果带着「改了哪几段、各几处」；整门课的批量修改记录从任何一段录音都查得到（当前这段自己没被改到也一样）
  same(done.list, [{ id: 'A', title: 'S-A', n: 1 }, { id: 'B', title: 'S-B', n: 3 }]);
  {
    const log = await G.courseLog('c');
    same(log.map(b => [b.id, b.at > 0, b.from, b.to, b.places]), [[done.batch, true, 'a cruel', 'accrual', 4]]);
    same(log[0].sessions.slice().sort((x, y) => (x.id < y.id ? -1 : 1)), [{ id: 'A', title: 'S-A', n: 1 }, { id: 'B', title: 'S-B', n: 3 }]);
    same(await G.courseLog('other'), [], '别的课没有');
    same(await G.courseLog(''), [], '没归课程的录音：不查');
  }

  // 撤回：B 这时正在补转 → 先不动，留着以后撤；A 改回去
  env.refilling.add('B');
  let un = await G.undoAll(done.batch, 'c', 'A');
  same(un, { sessions: 1, back: 1, kept: 0, skipped: [{ title: 'S-B', why: '正在用录音补转' }], failed: [] });
  same(env.store.sessions.get('A'), new Map(beforeAll).get('A'), 'A 和套用之前一模一样');
  assert.equal(env.store.sessions.get('B').fixLog.length, 1, 'B 的记录还在，等它忙完可以再撤');
  same((await G.courseLog('c')).map(b => [b.id, b.places, b.sessions.map(x => x.id)]), [[done.batch, 3, ['B']]], '整门课的记录跟着变：只剩 B 那 3 处（从 A 的页面也查得到）');
  env.refilling.clear();
  un = await G.undoAll(done.batch, 'c', 'B');
  same(un, { sessions: 1, back: 3, kept: 0, skipped: [], failed: [] });
  same(snap(), beforeAll, '全部撤回以后，所有录音和套用之前一模一样');
  same(await G.courseLog('c'), [], '全部撤回以后记录也空了');
  same(await G.undoAll(done.batch, 'c', 'A'), { sessions: 0, back: 0, kept: 0, skipped: [], failed: [] }, '撤回过了再点：什么都不做');

  // 中途有一段写不进去（存储满了）：别的照样改，照样能撤回
  env.live = null; env.translating.clear();
  const beforeFail = snap();
  env.failOn.add('B');
  const part = await G.applyAll(rule, 'c');
  same([part.sessions, part.places, part.ids], [3, 3, ['C', 'A', 'D']]);
  same(part.failed, [{ title: 'S-B', why: '存储空间不足' }]);
  same(env.store.sessions.get('B'), new Map(beforeFail).get('B'));
  env.failOn.clear();
  const again = await G.applyAll(rule, 'c');
  same([again.sessions, again.places, again.ids], [1, 3, ['B']], '再套用一次：只补上刚才没改成的那段');
  await G.undoAll(part.batch, 'c', 'A'); await G.undoAll(again.batch, 'c', 'A');
  same(snap(), beforeFail, '两次都撤回后恢复原样');
  // 从不在这门课里的录音页面点撤回（录音后来被挪到别的课）：那一段自己也算上
  const moved = await G.applyAll(rule, 'c');
  env.store.sessions.get('A').courseId = 'other';
  un = await G.undoAll(moved.batch, 'other', 'A');
  assert.equal(un.back, 1, '挪走的 A 自己改回去；other 里别的录音没有这次的记录，不动');
  env.store.sessions.get('A').courseId = 'c';
  await G.undoAll(moved.batch, 'c', 'A');
  same(snap(), beforeFail);
  // 冲突副本：新的套用不改它；但它要是套用以后才分出来的（带着那一次的记录），撤回时和别的录音一起改回去
  {
    const b = await G.applyAll(rule, 'c');
    assert.ok(!b.ids.includes('A-cabc12'), '套用不改冲突副本');
    env.store.sessions.set('A-cdef34', Object.assign(clone(env.store.sessions.get('A')), { id: 'A-cdef34', title: 'S-A（冲突副本）' }));
    assert.equal((await G.scanAll(rule, 'c')).total, 0, '只剩冲突副本里还有没改的：预览当作没有了');
    same(await G.countLeft([rule], 'c'), [{ places: 0, sessions: 0 }], '「还有 N 处」和预览、套用说的一致');
    await G.undoAll(b.batch, 'c', 'A');
    assert.equal(env.store.sessions.get('A-cdef34').segments[0].en, 'We use a cruel basis.'); assert.equal(env.store.sessions.get('A-cdef34').fixLog, undefined);
    env.store.sessions.delete('A-cdef34');
    same(snap(), beforeFail);
  }
  console.log('OK 整门课：记住 / 不记了、预览不写库、正在录音和正在翻译的跳过、冲突副本不算也不改、写失败不连累别的、撤回原样恢复');

  /* ====================================================================
     5. 卡片：转义、没归课程时不问、状态走得通
     ==================================================================== */
  const ui = makeEnv(), U = ui.F;
  ui.store.courses.set('c', { id: 'c', name: 'ACC', speechRules: [] });
  ui.store.sessions.set('A', sessOf('A', 3000, ['We use accrual basis.', 'Old a cruel basis here.']));
  const host = () => ({ isConnected: true, innerHTML: '', onclick: null, querySelectorAll: () => [], querySelector: () => null });
  const ctxOf = (s, c) => ({ id: s.id, s, course: c, blocked: () => '', lock() {}, async sync() { Object.assign(s, clone(ui.store.sessions.get(s.id))); if (!ui.store.sessions.get(s.id).fixLog) delete s.fixLog; } });
  const click = async (h, lf, extra = {}) => { await h.onclick({ target: { closest: () => ({ dataset: Object.assign({ lf, k: '0' }, extra), disabled: false, tagName: 'BUTTON', textContent: '', classList: { add() {}, remove() {} }, isConnected: true }) } }); await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r)); };
  // 没有可学的改动：不出卡片
  assert.equal(U.offer('A', [{ before: 'We use a basis.', after: 'We use the basis.' }]), 0);
  let h = host(), lg = host();
  const sA = clone(ui.store.sessions.get('A')), cA = clone(ui.store.courses.get('c'));
  U.mount(h, lg, ctxOf(sA, cA));
  assert.equal(h.innerHTML, ''); assert.equal(lg.innerHTML, '');
  // 来自用户的文字进页面前必须转义
  assert.equal(U.offer('A', [{ before: 'We use a cruel basis.', after: 'We use <img/src=x/onerror=alert(1)> basis.' }]), 1);
  U.mount(h, lg, ctxOf(sA, cA));
  assert.ok(h.innerHTML.includes('&lt;img/src=x/onerror=alert(1)&gt;') && !h.innerHTML.includes('<img'), '改后的写法要转义');
  // 没归课程：不问「记住」，只提示先归到课程
  U.mount(h, lg, ctxOf(sA, null));
  assert.ok(h.innerHTML.includes('还没归到课程里') && !h.innerHTML.includes('data-lf="keep"'));
  // 正常流程：问 → 记住 → 预览 → 确认 → 撤回
  assert.equal(U.offer('A', [{ before: 'We use a cruel basis.', after: 'We use accrual basis.' }]), 1);
  U.mount(h, lg, ctxOf(sA, cA));
  assert.ok(h.innerHTML.includes('data-lf="keep"') && h.innerHTML.includes('<del>a cruel</del>') && h.innerHTML.includes('<ins>accrual</ins>'));
  await click(h, 'keep');
  same(ui.store.courses.get('c').speechRules, [{ from: 'a cruel', to: 'accrual' }]); assert.equal(ui.loads, 1, '记住以后刷新一下内存里的课程列表');
  assert.ok(h.innerHTML.includes('记住了') && h.innerHTML.includes('data-lf="scan"') && h.innerHTML.includes('data-lf="forget"'));
  await click(h, 'scan');
  assert.ok(h.innerHTML.includes('找到 <b>1</b> 处') && h.innerHTML.includes('Old <del>a cruel</del><ins>accrual</ins> basis here.') && h.innerHTML.includes('中文翻译不会跟着变'));
  assert.equal(ui.store.sessions.get('A').segments[1].en, 'Old a cruel basis here.', '预览时还没改');
  await click(h, 'apply');
  assert.equal(ui.store.sessions.get('A').segments[1].en, 'Old accrual basis here.');
  assert.ok(h.innerHTML.includes('已经改好：1 段录音、1 处') && h.innerHTML.includes('data-lf="undo"'));
  assert.ok(lg.innerHTML.includes('可以撤回') && lg.innerHTML.includes('data-batch="' + ui.store.sessions.get('A').fixLog[0].id + '"'), '这段录音自己被改过：下面多一条能撤回的记录');
  // 另一次打开（卡片没了）：靠录音记录上的 fixLog 还能撤回
  const fresh = makeEnv(), V = fresh.F;
  fresh.store.courses.set('c', clone(ui.store.courses.get('c'))); fresh.store.sessions.set('A', clone(ui.store.sessions.get('A')));
  const h2 = host(), lg2 = host(), s2 = clone(fresh.store.sessions.get('A'));
  V.mount(h2, lg2, { id: 'A', s: s2, course: clone(fresh.store.courses.get('c')), blocked: () => '', lock() {}, async sync() { const cur = clone(fresh.store.sessions.get('A')); for (const k of Object.keys(s2)) delete s2[k]; Object.assign(s2, cur); } });
  assert.equal(h2.innerHTML, ''); assert.ok(lg2.innerHTML.includes('data-lf="undo"'));
  const batch = fresh.store.sessions.get('A').fixLog[0].id;
  await lg2.onclick({ target: { closest: () => ({ dataset: { lf: 'undo', batch, armed: '1' }, disabled: false, tagName: 'BUTTON', classList: { add() {}, remove() {} } }) } });
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r));
  assert.equal(fresh.store.sessions.get('A').segments[1].en, 'Old a cruel basis here.'); assert.equal(fresh.store.sessions.get('A').fixLog, undefined); assert.equal(fresh.store.sessions.get('A').segments[1].raw, undefined);
  assert.equal(lg2.innerHTML, '', '撤回后那条记录没了'); assert.ok(fresh.toasts.some(t => t.includes('已撤回') && t.includes('1 处')));
  same(fresh.store.courses.get('c').speechRules, [{ from: 'a cruel', to: 'accrual' }], '撤回套用不会顺手删规则');
  console.log('OK 卡片：转义、没归课程不问、记住 → 预览 → 确认 → 撤回走得通，换一次打开也能撤回');

  console.log('check_learnfix 全部通过');
})().catch(e => { console.error(e); process.exit(1); });
