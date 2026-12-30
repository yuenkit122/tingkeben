const fs = require('fs'), vm=require('vm'), assert = require('node:assert/strict');
const code = fs.readFileSync(__dirname+'/../live.js', 'utf8');
const next = () => new Promise(r=>setImmediate(r));
let id=0, costs=0, cfg={liveEnglishOnly:true,draftMode:'off', translatePace:'fast'}, current=null;
const delayed = () => {let resolve,reject; let p=new Promise((res,rej)=>{resolve=res;reject=rej});return {p,resolve,reject}};
const DB = {uid:()=>String(++id),patch:async (store,id,cb) => {if(current)cb(current)}};
const AI = {Costs:{add:()=>++costs}};
const ctx=vm.createContext({DB,AI,Blob,Settings:{load:()=>cfg},setTimeout,clearTimeout,clearInterval});
const {LiveSession, LiveTranscriber} = vm.runInContext(code+'\n;({LiveSession,LiveTranscriber});',ctx);
const make=()=>Object.assign(new LiveSession({}),{record:{id:'r1',highlights:[],confused:[]},newSamples:32000});
(async()=>{
 let calls=[], audio=delayed(), tail=delayed(), stopCount=0;
 DB.put=async (store,value)=>{calls.push([store,structuredClone(value)]);if(store==='audio'&&value.idx===0)await audio.p;};
 let s=make();
 s.transcriber = {stop:()=>{stopCount++;return tail.p},unsentSec:()=>0};
 s.audioChunks.push(new Int16Array(16000));s.flushAudio();
 s.audioChunks.push(new Int16Array(16000));s.onFinalText('Courses begin here.');
 let stop=s.stop(), again=s.stop(), done=false;
 stop.then(()=>done=true);
 assert.equal(again,stop);
 await next();   // 存录音记录前先在同一个事务里读一眼库里最新的（见 live.js 的 writeRecord），所以比音频晚一拍
 assert.deepEqual(calls.map(([store])=>store),['audio','audio','sessions']);
 assert.equal(calls[1][1].blob.size,32000);
 assert.equal(calls[2][1].duration,2);
 assert.equal(calls[2][1].segments[0].en,'Courses begin here.');
 s.onDraft('Last words now');s.onFinalText('Last words now.');
 tail.resolve();await next();assert.equal(done,false);
 audio.resolve();await stop;
 assert.equal(stopCount,1);assert.equal(costs,1);
 assert.equal(calls.at(-1)[1].segments.length,2);
 assert.equal(calls.at(-1)[1].segments[1].en,'Last words now.');
 assert.equal(s.pendingWrites.size,0);
 console.log('OK immediate 2 PCM writes + text checkpoint, pending old chunk awaited, final accepted once, one stop & bill');
 let late=delayed(), finalSave=delayed();
 cfg.liveEnglishOnly=false;
 let clock=0;
 ctx.Date={now:()=>clock};
 ctx.setTimeout=(fn,m)=>{ if(m===300){clock+=20200;setImmediate(fn);return;}return setTimeout(fn,m)};
 AI.translateBatch=()=>late.p;
 s=make();
 let count=0;
 DB.put=async (store,obj)=>{current=structuredClone(obj); if(++count===2)await finalSave.p};
 s.onFinalText('Please save these words.');
 assert.ok(s.saveTimer);
 let stopLate=s.stop(); await next(); await next();
 assert.equal(s.closed,true);assert.equal(s.translating,true);
 late.resolve({items:[{id:'s0',zh:'翻译'}]});
 await next();assert.notEqual(current.segments[0].zh,'翻译');
 current.segments[0].en='I edited it.';
 finalSave.resolve();await stopLate;await next();
 assert.equal(current.segments[0].en,'I edited it.'); assert.notEqual(current.segments[0].zh,'翻译');
 assert.equal(s.translating,false);
 current.segments[0].en='Please save these words.';
 await s.patchSaved(s.segments,['Please save these words.']);
 assert.equal(current.segments[0].zh,'翻译');
 console.log('OK bilingual checkpoint, 20s timeout, delayed translation waits for DB and skips user edits');
 const t=new LiveTranscriber({}); let closed=0;
 t.ws={readyState:0,close:()=>closed++};t.pending={close:()=>closed++};await t.stop();assert.equal(closed,2);
 s=make();let warnings=0;
 s.onError=()=>warnings++;DB.put=async ()=>{throw Error('Quota exceeded')};
 s.audioChunks.push(new Int16Array(16000)); await s.stop();
 assert.equal(warnings,1);assert.equal(s.saveError.message,'Quota exceeded');
 assert.equal(s.pendingWrites.size,0);
 // 录音期间别处写到这条记录上的东西（课后速览、问这段录音的聊天、话题分段）不能被内存里的旧记录整条盖掉；补转的记号也不能丢
 {
  let stored={id:'r1',title:'旧标题',highlights:[],confused:[],segments:[],brief:{v:1,tldr:'库里后来生成的速览'},chat:[{role:'user',content:'库里后来问的'}],topics:[{t:0,title:'库里的分段'}],todoEdits:{'480|交作业':{done:true,due:'2026-12-25',inDue:true}}};
  const puts=[];
  DB.patch=async (store,id,cb)=>{ if(store!=='sessions'||!stored||stored.id!==id) return null; const cur=structuredClone(stored); if(cb(cur)===false) return cur; stored=structuredClone(cur); return cur; };
  DB.put=async (store,obj)=>{ puts.push(store); if(store==='sessions') stored=structuredClone(obj); };
  s=make();
  s.record={id:'r1',title:'录音时的标题',highlights:[],confused:[],brief:{v:1,tldr:'开始录音时读到的旧速览'},chat:[]};
  s.segments=[{id:'a',t:1,en:'Recovered from audio.',zh:'',status:'done',fix:'audio'},{id:'g',t:5,gap:true,gapSecs:20,fixTried:true,en:'[gap]',zh:'',status:'done'}];
  await s.save();
  assert.equal(stored.brief.tldr,'库里后来生成的速览'); assert.equal(stored.chat[0].content,'库里后来问的'); assert.equal(stored.topics[0].title,'库里的分段');
  assert.equal(stored.title,'录音时的标题','录音自己管的字段照常写');
  assert.equal(stored.segments[0].fix,'audio'); assert.equal(stored.segments[1].fixTried,true); assert.equal(stored.segments[1].gapSecs,20);
  assert.deepEqual(stored.todoEdits,{'480|交作业':{done:true,due:'2026-12-25',inDue:true}},'接着录的时候，「老师交代的事」里勾掉的、确认过的截止日期不能被录音的保存冲掉');
  assert.equal(s.record.brief.tldr,'库里后来生成的速览','内存里那份也跟上，下次保存不会又变回旧的');
  assert.deepEqual(puts,[],'库里已有这条记录时在一个事务里读了再写，不整条覆盖');
  stored=null; s=make(); s.record={id:'r2',highlights:[],confused:[]}; await s.save();
  assert.deepEqual(puts,['sessions']); assert.equal(stored.id,'r2','库里还没有这条记录时照常新建');
  assert.equal(s.pendingWrites.size,0);
  console.log('OK 保存录音不盖掉库里的速览 / 聊天 / 话题分段，补转记号 fix / fixTried 保留');
 }
 // 课上「没听懂」时生成的中文要点（confused[i].catchup，catchup.js 写的）：录音的保存、接着录都不能把它弄丢
 {
  let stored=null;
  DB.patch=async (store,id,cb)=>{ if(store!=='sessions'||!stored||stored.id!==id) return null; const cur=structuredClone(stored); if(cb(cur)===false) return cur; stored=structuredClone(cur); return cur; };
  DB.put=async (store,obj)=>{ if(store==='sessions') stored=structuredClone(obj); };
  // 1) 录音中：点了两次「没听懂」，第一次的中文要点已经写在内存里那一条上 → 保存后库里有，没生成的那条不会凭空多出来
  s=make(); s.record={id:'r3',highlights:[],confused:[]}; s.newSamples=16000*40;
  s.segments=[{id:'a',t:30,en:'Depreciation spreads the cost over the useful life.',zh:'',status:'done'}];
  const t1=s.confused(); s.record.confused[0].catchup='在讲：折旧是把成本摊到使用年限里\n要做的事：没有布置';
  s.newSamples=16000*70; const t2=s.confused();
  clearTimeout(s.saveTimer); s.saveTimer=null; await s.save();
  assert.equal(t1,40); assert.equal(t2,70);
  assert.equal(stored.confused.length,2);
  assert.equal(stored.confused[0].catchup,'在讲：折旧是把成本摊到使用年限里\n要做的事：没有布置','保存后中文要点还在');
  assert.ok(!('catchup' in stored.confused[1]),'没生成中文要点的那一次不会多出这个字段');
  assert.equal(stored.confused[0].near.includes('Depreciation'),true,'原来记的位置和附近原文照旧');
  assert.equal(stored.segments[0].confused,true,'句子上的「没听懂」记号照旧');
  // 2) 录音收尾以后中文要点才补进库（第二次那条），然后接着录：内存里那份是开始接着录时读到的旧样子 → 再保存不能把库里的冲掉
  stored.confused[1].catchup='在讲：直线法每年摊一样多';
  const resumed=structuredClone(stored); delete resumed.confused[1].catchup;   // 接着录时读到的还是没有第二条的那份
  s=make(); s.record=Object.assign({},resumed,{confused:resumed.confused||[]}); s.segments=resumed.segments.map(g=>Object.assign({},g)); s.previousSamples=16000*70; s.newSamples=16000*20;
  const t3=s.confused();   // 接着录以后又点了一次
  clearTimeout(s.saveTimer); s.saveTimer=null; await s.save();
  assert.equal(t3,90);
  assert.deepEqual(stored.confused.map(c=>c.t),[40,70,90],'接着录以后三次位置都在');
  assert.equal(stored.confused[0].catchup,'在讲：折旧是把成本摊到使用年限里\n要做的事：没有布置','接着录以后第一条的中文要点还在');
  assert.equal(stored.confused[1].catchup,'在讲：直线法每年摊一样多','收尾以后才补进库的那条，接着录再保存也不会被冲掉');
  assert.ok(!stored.confused[2].catchup,'新点的这一次还没有中文要点');
  assert.equal(s.record.confused[1].catchup,'在讲：直线法每年摊一样多','内存里那份也跟上，下次保存不会又变回没有');
  // 3) 内存里已经有新的中文要点时，以内存里的为准（不拿库里的旧字盖回去）
  s.record.confused[2].catchup='在讲：余额递减法前几年摊得多';
  stored.confused[0].catchup='库里的旧字'; await s.save();
  assert.equal(stored.confused[0].catchup,'在讲：折旧是把成本摊到使用年限里\n要做的事：没有布置');
  assert.equal(stored.confused[2].catchup,'在讲：余额递减法前几年摊得多');
  // 3b) 同一秒里点了两次、只有前一次有中文要点：后一次不能沾光
  stored={id:'r5',segments:[],highlights:[],confused:[{t:10,near:'a',catchup:'在讲：甲'},{t:10,near:'b'}]};
  s=make(); s.record={id:'r5',highlights:[],confused:[{t:10,near:'a'},{t:10,near:'b'}]}; await s.save();
  assert.deepEqual(stored.confused,[{t:10,near:'a',catchup:'在讲：甲'},{t:10,near:'b'}]);
  // 4) 老录音：没有 confused 数组也照常保存
  stored={id:'r4',segments:[],highlights:[]}; s=make(); s.record={id:'r4',highlights:[]}; await s.save();
  assert.equal(stored.id,'r4'); assert.equal(s.pendingWrites.size,0);
  console.log('OK 「没听懂」的课上中文要点（catchup）：保存、接着录、收尾后才补进库的，都还在');
 }
 console.log('OK close connecting sockets, report audio and session storage errors');
})().catch(e=>{console.error(e);process.exitCode=1})
