/* 仅使用 Node 自带模块，不需要网络、麦克风或 API key。
   验证「识别词表被转写模型原样念回来」时能从文字里摘掉，而且不误删老师真说的话。
   样本取自 12-16 主人课堂上实际出现的那一句。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/../live.js', 'utf8');

const TERMS = ['RM', 'SOCI', 'SOFP', 'XXX', 'XX', 'SOFI', 'Times Interest Earned', 'EBIT', 'CPA', 'Trial Balance',
  'Accounts Receivable', 'Accounts Payable', 'Statement of Financial Position', 'Journal Entry', 'Balance Sheet',
  'Straight Line Method', 'Retained Earnings', 'Double Entry', 'Accounting Equation', 'Income Statement', 'SLM',
  'cash flow', 'AAPL', 'MSFT', 'AMZN', 'WMT', 'TSLA', 'TIE', 'ROA', 'ROE', 'EPS', 'Earnings Per Share', 'P/E',
  'Cost of Goods Sold', 'certified public accountant', 'COGS', 'depreciation', 'expenses', 'June Year',
  'Statement of Comprehensive Income', 'Revenue', 'journal entries', 'Liabilities', 'Debit', 'Credit', 'ASSETS',
  'Pathways and Immersion', 'Current Liabilities', 'Current Assets', 'Financial Statements', 'Total Assets', 'equity',
  'Return on Assets', 'Return on Equity', 'Sales Return', 'Statement of Cash Flows', 'Dr Cr Dr Cr', 'Net Income',
  'Gross Profit', 'Carriage Inwards', 'Purchase Return', 'Unearned Revenue', "Shareholders' Equity", 'Provision for Doubtful Debts', 'Bank Overdraft'];
const ECHO = TERMS.map(t => `'${t}'`).join(', ');

const ctx = vm.createContext({ DB: {}, AI: {}, Settings: { load: () => ({ geminiKey: 'k', liveModel: 'm', liveLanguage: 'en-GB' }) }, setTimeout, clearTimeout, clearInterval });
const { vocabEchoFilter, LiveTranscriber } = vm.runInContext(source + '\n;({vocabEchoFilter,LiveTranscriber})', ctx);
const clean = vocabEchoFilter(TERMS);

// 1. 整串回声：前后的真话留下，词表串去掉
assert.equal(clean(`Trillion. ${ECHO} What is that mean?`), 'Trillion. What is that mean?');
assert.equal(clean(ECHO), '');
assert.equal(clean(ECHO + '.'), '');
assert.equal(clean(`Okay. 'Trial Balance', 'Accounts Receivable', 'Accounts Payable'. So what is a trial balance?`), 'Okay. So what is a trial balance?');
// 双引号、弯引号、没有空格
assert.equal(clean(`So "RM", "SOCI", "SOFP" next slide.`), 'So next slide.');
assert.equal(clean(`So ‘RM’,‘SOCI’,‘SOFP’ next slide.`), 'So next slide.');
// 模型把个别条目改了一两个字母、或者夹了一个词表里没有的：带引号的小片段跟着一起去掉
assert.equal(clean(`So 'RM', 'SOCI', 'SOFPs', 'XXX', 'XX' okay let's continue.`), `So okay let's continue.`);
assert.equal(clean(`Right, 'RM', 'SOCI', 'Something Else', 'SOFP', 'Whatever' and then we move on.`), 'Right and then we move on.');
// 草稿一点点冒出来：贴着末尾的两个带引号词表项就先不显示，末尾没收口的那个也不显示
assert.equal(clean(`Trillion. 'RM',`, true), `Trillion. 'RM',`);
assert.equal(clean(`Trillion. 'RM', 'SOCI',`, true), 'Trillion.');
assert.equal(clean(`Trillion. 'RM', 'SOCI', 'SOF`, true), 'Trillion.');
assert.equal(clean(`Trillion. 'RM', 'SOCI', 'SOFP', 'Times Interest Ear`, true), 'Trillion.');
assert.equal(clean(`Trillion. 'RM', 'SOCI', 'SOFP', 'Times Interest Ear`), 'Trillion.');
// 回声紧贴着真话里的术语：只删带引号的那段
assert.equal(clean(`That goes to equity 'Debit', 'Credit', 'ASSETS' okay`), 'That goes to equity okay');
assert.equal(clean(`Trillion.'RM','SOCI','SOFP' okay`), 'Trillion. okay');
// 不带引号：十几个词表项一口气连着出现才算
assert.equal(clean('RM, SOCI, SOFP, XXX, XX, SOFI, Times Interest Earned, EBIT, CPA, Trial Balance, Accounts Receivable, Accounts Payable and so the trial balance must agree.'), 'and so the trial balance must agree.');
assert.equal(clean('Okay EBIT, RM, Debit, SOCI, equity, CPA, Revenue, SOFP, Credit, TIE, ROA, Balance Sheet, COGS so'), 'Okay so');
// 术语本身带撇号（复数所有格）：不能把引号配对打乱，留下半截
assert.equal(clean(`Trillion. 'Retained Earnings', 'Shareholders' Equity', 'Statement of Financial Position', 'Balance Sheet' What is that mean?`), 'Trillion. What is that mean?');
assert.equal(clean(`Trillion. "Retained Earnings", "Shareholders' Equity", "Statement of Financial Position", "Balance Sheet" What is that mean?`), 'Trillion. What is that mean?');
// 被改了字母的条目排在最前面、整串带方括号：一起摘掉
assert.equal(clean(`Trillion. 'RMs', 'SOCY', 'SOFP', 'XXX', 'XX' What is that mean?`), 'Trillion. What is that mean?');
assert.equal(clean(`Trillion. ['RM', 'SOCI', 'SOFP', 'XXX'] What is that mean?`), 'Trillion. What is that mean?');
// 回声后面紧跟以撇号开头的口语：是老师的话，留下
assert.equal(clean(`'RM', 'SOCI', 'SOFP' 'kay so next slide we go.`), `'kay so next slide we go.`);
assert.equal(clean(`'RM', 'SOCI', 'SOFP' 'cause that's how it works`), `'cause that's how it works`);
// 留下来的话一个字符都不改：½、²、全角标点和数字保持原样
assert.equal(clean(`Interest is 5½% on 10 m² … 'RM', 'SOCI', 'SOFP' okay.`), 'Interest is 5½% on 10 m² … okay.');
assert.equal(clean(`老师说，利润是５％！‘RM’、‘SOCI’、‘SOFP’ 对吗？`), '老师说，利润是５％！ 对吗？');
// 不带引号的长串：句号会打断，前一句结尾的术语不被一起吃掉
{
  const accounts = ['Cash', 'Accounts Receivable', 'Inventory', 'Prepaid Expenses', 'Equipment', 'Accumulated Depreciation', 'Accounts Payable',
    'Unearned Revenue', 'Share Capital', 'Retained Earnings', 'Sales Revenue', 'Cost of Goods Sold', 'Trial Balance'];
  const list = 'Cash, accounts receivable, inventory, prepaid expenses, equipment, accumulated depreciation, accounts payable, unearned revenue, share capital, retained earnings, sales revenue, cost of goods sold';
  assert.equal(vocabEchoFilter(accounts)(`Look at the trial balance. ${list}. Those are the accounts.`), 'Look at the trial balance. Those are the accounts.');
  // 只要中间有一个「and」、或者不满 12 个，就是老师在念科目，原样保留
  const spoken = `Look at the trial balance. ${list.replace(', cost', ' and cost')}. Those are the accounts.`;
  assert.equal(vocabEchoFilter(accounts)(spoken), spoken);
}
console.log('OK 整串回声、引号变体、被改动的条目、逐步冒出的草稿、不带引号的长串、带撇号的术语、原文不被改写');

// 2. 老师正常讲课：连说几个术语、列举、带引号提到一个词，都原样保留
for (const said of [
  'Assets equal liabilities plus equity.',
  'The five elements are assets, liabilities, equity, revenue and expenses.',
  'So we debit accounts receivable and credit revenue, then debit cash, credit accounts receivable.',
  'Remember ROA, ROE, EPS, these three ratios will be in the exam.',
  'Debit, credit, debit, credit. Debit, credit.',
  'Current assets, current liabilities, total assets, net income, gross profit, all of these are on the statement.',
  'We look at ROA, ROE, EPS, P/E today.',                                   // 正好是词表顺序，但只有 4 个
  'RM, SOCI, SOFP, XXX, XX, SOFI, Times Interest Earned, EBIT, CPA.',       // 照着幻灯片按顺序念了 9 个，不到 12 个
  `She wrote 'Total Assets', 'Current Assets' on the board.`,              // 定稿里两个带引号的术语是正常的话
  `She wrote 'Total Assets', 'Current Assets'`,
  `So 'RM', 'SOCI' okay let's continue.`,
  'Debit, credit, debit, credit, debit, credit, debit, credit, debit, credit, debit, credit.',   // 反复念 12 次，只有 2 个不同的词
  'Cash flow, revenue, expenses, depreciation, equity, liabilities, debit, credit, COGS.',       // 9 个术语但不是词表顺序
  `He said 'the balance sheet must balance', okay?`,
  `'Debit', credit, that is the rule.`,
  `He said 'debit' and then 'credit' on the other side.`,
  `This is called the 'accounting equation'.`,
  'Revenue, expenses.',
  'RM 500, that is the cash flow.',
  '这节课讲 trial balance 和 balance sheet。',
  '',
]) assert.equal(clean(said), said, said);
// 词表太小或没有词表：什么都不动
assert.equal(vocabEchoFilter([])(ECHO), ECHO);
assert.equal(vocabEchoFilter(['Debit'])(`'Debit', 'Debit'`), `'Debit', 'Debit'`);
assert.equal(vocabEchoFilter(null)('hello there'), 'hello there');
// 草稿里：两个带引号的术语后面已经接着说别的了，就照常显示
assert.equal(clean(`She wrote 'Total Assets', 'Current Assets' on the`, true), `She wrote 'Total Assets', 'Current Assets' on the`);
console.log('OK 正常讲课的术语、列举和单个引号词不受影响，空词表不处理');

// 3. 接在收字入口上：草稿和定稿都过滤；整句都是回声时不出字，只收好之前的草稿
{
  const got = [];
  const t = new LiveTranscriber({ vocab: TERMS, mode: 'VERBATIM', onInterim: x => got.push(['draft', x]), onFinal: x => got.push(['final', x]) });
  t.onBoundary = () => got.push(['boundary']);
  t.deliver({ interimInputTranscription: { text: 'Trillion.' } });
  t.deliver({ interimInputTranscription: { text: `Trillion. 'RM', 'SOCI', 'SOFP'` } });
  t.deliver({ inputTranscription: { text: `Trillion. ${ECHO} What is that mean?` } });
  t.deliver({ interimInputTranscription: { text: `'RM', 'SOCI', 'SOFP'` } });
  t.deliver({ inputTranscription: { text: ECHO } });
  t.deliver({ inputTranscription: { text: 'So the trial balance must agree.' } });
  assert.deepEqual(JSON.parse(JSON.stringify(got)), [
    ['draft', 'Trillion.'], ['draft', 'Trillion.'], ['final', 'Trillion. What is that mean?'],
    ['boundary'], ['final', 'So the trial balance must agree.'],
  ]);
  assert.equal(t.echoCut, 2);
  // 回声一个词一个词冒出来：头一截还认不出来、已经显示了，认出来以后撤回，不能被收成一句话
  const seen = [];
  const grow = new LiveTranscriber({ vocab: TERMS, mode: 'VERBATIM', onInterim: x => seen.push(['draft', x]), onFinal: x => seen.push(['final', x]),
    onBoundary: () => seen.push(['boundary']), onRetract: () => seen.push(['retract']) });
  grow.deliver({ interimInputTranscription: { text: `'RM',` } });
  grow.deliver({ interimInputTranscription: { text: `'RM', 'SOCI',` } });
  grow.deliver({ interimInputTranscription: { text: `'RM', 'SOCI', 'SOFP', 'XXX'` } });
  grow.deliver({ inputTranscription: { text: ECHO } });
  grow.deliver({ interimInputTranscription: { text: `'RM', 'SO` } });      // 中间没有别的草稿，定稿直接到
  grow.deliver({ inputTranscription: { text: ECHO } });
  grow.deliver({ interimInputTranscription: { text: 'Okay so' } });       // 真话草稿之后来了一条纯回声定稿：草稿照常收好，不撤回
  grow.deliver({ inputTranscription: { text: ECHO } });
  assert.deepEqual(JSON.parse(JSON.stringify(seen)), [
    ['draft', `'RM',`], ['retract'], ['boundary'],
    ['draft', `'RM', 'SO`], ['retract'], ['boundary'],
    ['draft', 'Okay so'], ['boundary'],
  ]);
  const plain = new LiveTranscriber({ vocab: [], onFinal: x => got.push(x) });
  plain.deliver({ inputTranscription: { text: ECHO } });
  assert.equal(got.pop(), ECHO);
}
console.log('OK 草稿与定稿都过滤，纯回声不出字，没有词表时原样放行');

// 4. 「整理听写」和关键词不能一起发（Google 确认这个组合会把话改写成词表里的词）：整理听写不带词表，逐字听写照常带
{
  const smart = new LiveTranscriber({ vocab: TERMS, mode: 'SMART' }).setupMessage().setup.inputAudioTranscription;
  assert.equal(smart.mode, 'SMART');
  assert.ok(!('customVocabulary' in smart));
  const byDefault = new LiveTranscriber({ vocab: TERMS }).setupMessage().setup.inputAudioTranscription;   // 设置里没存过听写方式时按整理听写
  assert.ok(!('customVocabulary' in byDefault));
  const exact = new LiveTranscriber({ vocab: TERMS, mode: 'VERBATIM' }).setupMessage().setup.inputAudioTranscription;
  assert.equal(exact.mode, 'VERBATIM');
  assert.deepEqual([...exact.customVocabulary], TERMS);
  const many = new LiveTranscriber({ vocab: Array.from({ length: 130 }, (_, i) => 'term' + i), mode: 'VERBATIM' }).setupMessage().setup.inputAudioTranscription;
  assert.equal(many.customVocabulary.length, 100);
  assert.ok(!('customVocabulary' in new LiveTranscriber({ vocab: [], mode: 'VERBATIM' }).setupMessage().setup.inputAudioTranscription));
}
console.log('OK 整理听写不带词表，逐字听写带词表且最多 100 个');
