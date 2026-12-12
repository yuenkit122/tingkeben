/* node tools/check_translate.cjs。所有翻译均由进程内的内存流模拟，不调用网络或真实账号。 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname,'../ai.js'),'utf8');

function fixture(settings, handler, globals = {}) {
  const calls = [], storage = new Map();
  const ctx = vm.createContext({
    AbortController, DOMException, TextDecoder, setTimeout, clearTimeout, ...globals,
    localStorage:{ getItem:k=>storage.get(k), setItem:(k,v)=>storage.set(k,v) },
    Settings:{load:()=>settings},
    self:{Translator:true}, Translator:{create:async()=>({translate:async text=>'本机译文'})},
    fetch:async (url,opts)=>{
      calls.push({url,body:JSON.parse(opts.body)});
      if (opts.signal?.aborted) throw opts.signal.reason;
      return handler(url,opts);
    },
  });
  return {AI:vm.runInContext(src+'\nAI',ctx),calls};
}

const opts = (en=['First.']) => ({items:en.map((en,i)=>({id:'s'+i,en})),context:[],glossary:{},vocab:[]});
const ds = {translateProvider:'deepseek',deepseekKey:'mock',geminiKey:'mock'};
const data = j=>'data: '+JSON.stringify(j);
const token = (content,finish_reason)=>data({choices:[{delta:{content},finish_reason}]});
function stream(text,size=7) {
  const bytes=Buffer.from(text);
  return new Response(new ReadableStream({start(ctrl) {
    for (let i=0; i<bytes.length; i+=size) ctrl.enqueue(bytes.subarray(i,i+size));
    ctrl.close();
  }}));
}

(async()=>{
  {
    const {AI,calls}=fixture({...ds,deepseekKey:'  ',poolFallback:'local'});
    await AI.prepareLocalTranslator();
    assert.equal(AI.translateProvider(),'deepseek');
    await assert.rejects(AI.translateBatch(opts()),e=>e.status===401&&/DeepSeek/.test(e.message));
    assert.equal(calls.length,0);
    const f=fixture({...ds,poolFallback:'local'},()=>new Response('Denied',{status:403}));
    await f.AI.prepareLocalTranslator();
    await assert.rejects(f.AI.translateBatch(opts()),e=>e.status===403);
    assert.equal(f.calls.length,1);assert.ok(f.calls[0].url.includes('deepseek'));
    const abort = new AbortController();abort.abort();
    await assert.rejects(f.AI.translateBatch({...opts(),signal:abort.signal}),e=>e.name==='AbortError');
    assert.equal(f.calls.length,1);
    console.log('OK 只用 DeepSeek 缺密钥、拒绝、已取消均不回落或额外发请求');
  }
  {
    const {AI,calls}=fixture(ds,()=>stream([
      token('<s0> 借'),token('方：12%。</s0> <s2> 第三句。'),
      token('\n###\n{"items":[{"id":"s0","important":true,"en_fixed":"Debit 21%."}],"terms":[null,{"en":"debit","zh":"借方（debit）"}]}'),
    ].join('\r\n\r\n'),1));
    const o=opts(['Debit 12%.','Second.','Last.']);
    o.glossary={debit:'借方'};
    o.vocab=[...Array.from({length:30},(_,i)=>'unused'+i),'Debit'];
    const partial=[];
    const r=await AI.translateBatch({...o,onPartial:x=>partial.push(x)});
    assert.equal(calls.length,1);assert.equal(r.items.length,2);assert.equal(r.items[1].id,'s2');
    assert.equal(r.items[0].zh,'借方：12%。');assert.equal(r.items[0].en_fixed,'Debit 12%.');
    assert.equal(r.items[0].important,true);assert.equal(r.terms[0].zh,'借方');
    assert.ok(partial.some(p=>p.s0==='借'));assert.ok(partial.every(p=>!JSON.stringify(p).includes('en_fixed')));
    const prompt=calls[0].body.messages[0].content;
    assert.ok(prompt.includes('debit = 借方'));assert.ok(prompt.includes('课程常见词：Debit'));
    console.log('OK 逐字节 UTF-8、无末换行、编号跳号、流式字幕、术语优先、英文数字保护');
  }
  {
    const tests=[
      ['-2.30','减少\n-2.3'],['1,000','1000'],['20%','百分之二十'],['20%','百分之20'],
      ['2026-12-12','2026年12月12日'],['5 million','500万'],['A 10% discount','减免 １２％'],['costs 37 dollars','没有费用。'],
    ];
    const text=tests.map((t,i)=>'<s'+i+'> '+t[1]).join('\n')+'\n###\n{"items":"wrong shape"}';
    const f=fixture(ds,()=>stream(token(text)));
    const r=await f.AI.translateBatch(opts(tests.map(t=>t[0])));
    assert.equal(r.items.map(i=>i.id).join(','),'s0,s1,s2,s3,s4,s5');
    assert.equal(r.items[0].zh,'减少 -2.3');
    const g=fixture({groqKey:'mock',deepseekKey:'mock'},()=>stream(token('<s0> 截止日期为 22 日')));
    await assert.rejects(g.AI.translateBatch(opts(['Due 23'])),/数字/);assert.equal(g.calls.length,1);
    const trunc=fixture(ds,()=>stream(token('<s0> 完整。\n<s1> 缺一半','length')));
    const result=await trunc.AI.translateBatch(opts(['First.','Second.']));
    assert.equal(result.items.length,1);assert.equal(result.items[0].zh,'完整。');
    console.log('OK 等效数字格式、明显数值冲突和遗漏、截断只保留完整行，不自动切换付费平台');
  }
  {
    const f=fixture({geminiKey:'mock',groqKey:'mock',poolFallback:'pause'},url=>url.includes('groq')
      ?new Response('limited',{status:429})
      :stream(data({candidates:[{content:{parts:[{text:'思考',thought:true},{text:'s0：中文翻译'}]}}]})+'\n\ndata: [DONE]\n'));
    const r=await f.AI.translateBatch(opts());
    assert.ok(r.provider.startsWith('Gemini'));assert.equal(r.items[0].zh,'中文翻译');
    assert.equal(f.calls.length,3);
    const off=fixture({deepseekKey:'mock',poolFallback:'pause',draftMode:'off'});
    await assert.rejects(off.AI.translateBatch(opts()),e=>e.status===401);
    assert.equal(await off.AI.translateDraft({text:'hello'}),'');assert.equal(off.calls.length,0);
    const local=fixture({deepseekKey:'mock',poolFallback:'local'});
    await local.AI.prepareLocalTranslator();
    assert.equal((await local.AI.translateBatch(opts())).items[0].zh,'本机译文');
    assert.equal(local.calls.length,0);
    const draft=fixture({...ds,draftMode:'deepseek'},()=>stream(token('草稿')));
    assert.equal(await draft.AI.translateDraft({text:'hi'}),'草稿');
    console.log('OK 原有免费池限流后依次切换、Gemini 思考过滤、关闭草稿、内置回退、草稿末包');
  }
  {
    let clock = 0;
    const slow=fixture({groqKey:'mock',geminiKey:'mock',deepseekKey:'mock'},()=>{
      clock += 4000;
      return new Response('Busy',{status:503});
    }, {Date:class extends Date {static now(){return clock;}}});
    await assert.rejects(slow.AI.translateBatch(opts()),e=>e.status===503);
    assert.equal(clock,20000);assert.ok(slow.calls.every(c=>!c.url.includes('deepseek')));
    const aborted=new AbortController();
    const cancel=fixture({groqKey:'mock',geminiKey:'mock'},(_,req)=>{
      aborted.abort();
      throw req.signal.reason;
    });
    await assert.rejects(cancel.AI.translateBatch({...opts(),signal:aborted.signal}),e=>e.name==='AbortError');
    assert.equal(cancel.calls.length,1);
    console.log('OK 5 次模拟请求共用 20 秒预算，中途取消不换服务');
  }
  {
    const classroom = { ...opts(), classroom:true };
    for (const local of [true,false]) {
      const request = {...classroom, blockDeepSeek:!local};
      const settings = {...ds, draftMode:'deepseek', blockClassDeepSeek:local, poolFallback:'deepseek'};
      const f = fixture(settings,()=>stream(token('<s0> 正常译文')));
      await assert.rejects(f.AI.translateBatch(request), e=>e.status===403 && /只用 DeepSeek/.test(e.message));
      assert.equal(await f.AI.translateDraft({...request,text:'hi'}),'');
      assert.equal(f.calls.length,0);
      assert.equal((await f.AI.translateBatch(opts())).items[0].zh,'正常译文');
      assert.equal(f.calls.length,1);
      const g = fixture({...settings,translateProvider:'pool'},()=>new Response('limited',{status:429}));
      await assert.rejects(g.AI.translateBatch(request),e=>e.status===429);
      assert.ok(g.calls.length>0 && g.calls.every(c=>!c.url.includes('deepseek')));
    }
    const settings = {groqKey:'mock',deepseekKey:'mock',poolFallback:'deepseek'};
    const h=fixture(settings,()=>{settings.blockClassDeepSeek=true;return new Response('limited',{status:429});});
    await assert.rejects(h.AI.translateBatch(classroom),e=>e.status===429);
    assert.ok(h.calls.length>0 && h.calls.every(c=>!c.url.includes('deepseek')));
    console.log('OK 课堂本机限制和单次限制阻断 DeepSeek 正式翻译、草稿及中途回退，其他翻译不受影响');
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
