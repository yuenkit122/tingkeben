/* 用模拟的服务端字幕消息检查本地还原，不代表真实麦克风识别率。 */
'use strict';
const assert = require('node:assert/strict'), vm = require('node:vm'), fs = require('node:fs');
const source = fs.readFileSync(__dirname + '/../live.js','utf8');
let nextId = 0;
const timers = new Map();
const settings = {liveEnglishOnly:true, liveMode:'SMART', liveLanguage:'auto', draftMode:'off', translatePace:'fast'};
const sent = [];
const ctx = vm.createContext({
  DB:{uid:()=>String(++nextId)}, Settings:{load:()=>settings},
  Extract:{vocabulary: (texts,max) => texts.flatMap(t => t.split(',')).slice(0,max)},
  AI:{translateBatch:async ({items}) => {
    sent.push(items.map(g => g.en).join(' '));
    return {items:items.map(g => ({id:g.id, zh:'翻译', en_fixed:'Translator changed this'}))};
  }},
  setTimeout:(fn,ms) => {const id=++nextId;timers.set(id,{fn,ms});return id;},
  clearTimeout:id=>timers.delete(id),clearInterval:()=>{}
});
const {LiveSession,LiveTranscriber,speechCorrector,recognitionTerms,EMPHASIS} = vm.runInContext(source+
  '\n;({LiveSession, LiveTranscriber, speechCorrector, recognitionTerms, EMPHASIS})',ctx);
function begin(course) {
  const s = new LiveSession({course});
  s.record = {highlights:[], confused:[]};s.newSamples = 16000*75;
  return s;
}
const text = s=>s.segments.map(g => g.en).join(' ');
const settle=()=>new Promise(r=>setImmediate(r));
(async()=>{
  let s = begin();
  s.onDraft('A cruel basis');
  s.onDraft('Accrual basis accounting recognises revenue.');
  s.onFinalText('Accrual basis accounting recognises revenue.');
  assert.equal(text(s),'Accrual basis accounting recognises revenue.');
  s.onDraft('The amount was fifteen dollars');
  assert.equal(timers.get(s.stableTimer).ms,950);
  timers.get(s.stableTimer).fn();
  s.mark();
  s.onFinalText('The amount was fifty dollars.');
  assert.equal(s.segments.length,2);
  assert.equal(s.segments[1].en,'The amount was fifty dollars.');
  assert.ok(s.segments[1].starred);
  s.onFinalText('今天先讲现金流量表。');
  assert.ok(text(s).includes('今天先讲现金流量表。'));
  console.log('OK 句首更正不重复、定稿校正已显示的数字、保留标记和纯中文');
  s=begin();
  s.onDraft('We need to compare price and quantity.');
  s.cutNatural('pause');
  s.onFinalText('We need to compare price and quantity. Then compare price and quantity.');
  assert.equal(text(s),'We need to compare price and quantity. Then compare price and quantity.');
  s.onDraft('The next topic is');
  s.flushBuffer(); s.flushBuffer();
  s.onFinalText('market structure.');
  assert.ok(text(s).endsWith('The next topic is market structure.'));
  assert.ok(!s.draftEn);
  assert.ok(s.segments.every((g,i,a) => g.t<=75 && (!i||g.t>=a[i-1].t)));
  console.log('OK 重复短语不截掉后一句、连接边界清草稿、时间单调');
  const course = {glossary:['  IFRS  ','Cash Flow','cash   flow'],speechRules:[
    {from:'a cruel',to:'accrual'}, {from:'a cruel basis',to:'accrual basis'}, {from:'HR',to:'Human Resources'},
    {from:'a.b',to:'Alpha'}, {from:'爱福',to:'IFRS'}]};
  const fix = speechCorrector(course.speechRules);
  assert.equal(fix('A cruel basis applies. SHR and HR. a.b aab. 爱福准则'),'accrual basis applies. SHR and Human Resources. Alpha aab. IFRS准则');
  const files = [{id:'f0',text:'noise',prep:{terms:Array.from({length:140},(_,i)=>({en:'prior'+i,zh:'旧'}))}},
    {id:'f1',text:'equity,assets',prep:{terms:[{en:'Revenue',zh:'收入'}]}}];
  const {vocab,glossary} = recognitionTerms(course,files,'f1',['FIFO']);
  assert.equal(vocab.length,100);
  assert.equal(vocab[0],'FIFO');assert.equal(vocab[1],'IFRS');
  assert.equal(vocab.filter(t=>t.toLowerCase()==='cash flow').length,1);
  assert.ok(vocab.indexOf('equity')<vocab.indexOf('prior0'));
  assert.equal(glossary.Revenue,'收入');
  const transcriber=new LiveTranscriber({vocab,mode:'VERBATIM'});
  assert.equal(transcriber.setupMessage().setup.inputAudioTranscription.mode,'VERBATIM');
  assert.equal(settings.liveMode,'SMART');
  s=begin(course);
  s.onFinalText('Use a cruel basis.');
  assert.equal(s.segments[0].raw,'Use a cruel basis.');
  assert.equal(s.segments[0].en,'Use accrual basis.');
  assert.equal(text(begin()),'');
  console.log('OK 关键词优先、手填术语去重、整词替换与原文保留、本次设置隔离');
  // 停顿断句（仅听写）：0.95 秒没有新草稿就收一句。句尾的 ", okay?" 和逗号后的一两个词不能被甩成单独一行
  const pause = x => { const t=timers.get(x.stableTimer); assert.equal(t.ms,950); timers.delete(x.stableTimer); t.fn(); };
  const rows = x => x.segments.map(g => g.en).join(' | ');
  s=begin();
  s.onDraft('Assets equal liabilities plus equity, okay?');
  pause(s);
  assert.equal(rows(s),'Assets equal liabilities plus equity, okay?','最后一个词已经是问号：整句一起收');
  assert.equal(s.draftEn,'');
  s.onFinalText('Assets equal liabilities plus equity, okay?');
  assert.equal(rows(s),'Assets equal liabilities plus equity, okay?','定稿来了还是一行');
  s=begin();
  s.onDraft('So we debit cash, credit revenue');
  pause(s);
  assert.equal(rows(s),'So we debit cash, credit revenue','逗号后面只剩两个词：不留小尾巴');
  s.onDraft('So we debit cash, credit revenue and that closes the entry.');
  s.onFinalText('So we debit cash, credit revenue and that closes the entry.');
  assert.equal(rows(s),'So we debit cash, credit revenue | and that closes the entry.');
  s=begin();
  s.onDraft('So we debit cash, credit revenue.');
  pause(s);
  s.onFinalText('So we debit cash, credit revenue.');
  assert.equal(rows(s),'So we debit cash, credit revenue.','带句号的整句不在逗号处拦腰切开');
  s=begin();
  s.onDraft('First we record the sale, then we record the cost');
  pause(s);
  assert.equal(rows(s),'First we record the sale,','逗号后面还有三个词以上：照旧在逗号处收');
  assert.equal(s.draftEn,'then we record the cost');
  s.onFinalText('First we record the sale, then we record the cost.');
  assert.equal(rows(s),'First we record the sale, | then we record the cost.');
  s=begin();
  s.onDraft('We cover IFRS, GAAP, etc.');   // etc. 是缩写不算句尾，但逗号后只剩一个词，也整段收
  pause(s);
  assert.equal(rows(s),'We cover IFRS, GAAP, etc.');
  assert.ok(s.segments.every((g,i,a) => g.t<=75 && (!i||g.t>=a[i-1].t)));
  console.log('OK 停顿断句不把句尾和逗号后的一两个词甩成单独一行，长的后半句照旧留在草稿里');
  // 自动标【老师强调】：考试、作业、截止这类话才算；普通讲课里的 final / test / due / marks / grade / important / make sure 不算
  const stress = ['This will be on the exam.','That is a typical exam question.','The mid-term is in week six.','There is a quiz next Monday.',
    'The assignment is two thousand words.','The deadline is Friday at noon.','This comes up in the final.','It is due next Friday.','It’s due on the fifth.',
    'Submit it through Moodle.','This question is worth ten marks.','You will lose marks for that.','It is a 20 mark question.','This counts towards your final grade.',
    'This is really important.','These are all important.','That’s important.','It’s important, so write it down.','It is important to remember the format.','The most important ratio is the current ratio.',
    'Remember this for later.','Make sure you show your workings.','Don’t forget the units.','That is a key point.','This will be tested.','You must know this formula.',
    'Pay attention to the signs.','You will see this in the test.','We have a class test in week five.','Bring a calculator for the mock test.'];
  const plain = ['Sales fell due to the increase in price.','The final balance is carried forward.','We test whether debits equal credits.',
    'Mark the inventory down to net realisable value.','An important assumption is going concern.','Make sure the columns line up.',
    'The amount due from customers is a receivable.','Higher grade materials cost more.','Auditors perform tests of controls.','Companies submit their tax returns annually.',
    'This marks the end of the accounting period.','The loan is due in more than one year.','The final step is to close the accounts.','Investment grade bonds carry lower yields.',
    'We examine the trial balance.','The testing phase comes later.'];
  for (const t of stress) assert.ok(EMPHASIS.test(t),'应该标成老师强调：'+t);
  for (const t of plain) assert.ok(!EMPHASIS.test(t),'普通讲课内容不该标：'+t);
  s=begin();
  s.onFinalText('Sales fell due to the increase in price. This will be on the exam.');
  assert.equal(s.segments.map(g => g.important).join(),'false,true');
  console.log('OK 老师强调只认考试 / 作业 / 截止这类说法，due to、final balance、test whether 等普通讲课内容不再误标');
  settings.liveEnglishOnly=false;
  s=begin(course);s.mode='VERBATIM';
  s.onDraft('Please check the amount');
  s.cutSentences(true);
  await settle();
  s.onFinalText('Please check the amount.');
  await settle();
  assert.equal(sent.length,1);
  assert.equal(text(s),'Please check the amount.');
  s.onDraft('It was fifteen dollars');
  s.cutSentences(true);
  s.onFinalText('It was fifty dollars.');
  await settle();
  assert.equal(s.segments.length,2);
  assert.equal(s.segments[1].en,'It was fifty dollars.');
  assert.equal(s.segments[1].zh,'翻译');
  console.log('OK 逐字模式不采用翻译模型改写、标点变化不重翻、过期结果不能回写');
})().catch(e=>{console.error(e);process.exitCode=1});
