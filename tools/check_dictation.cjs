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
const {LiveSession,LiveTranscriber,speechCorrector,recognitionTerms} = vm.runInContext(source+
  '\n;({LiveSession, LiveTranscriber, speechCorrector, recognitionTerms})',ctx);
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
