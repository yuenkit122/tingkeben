const fs = require('node:fs'), crypto = require('node:crypto'), assert = require('node:assert/strict');
// 仅用合成数据，不请求麦克风。对比同一台机器上本项目 2.6 的工作线程代码。
// 有 Git 历史时直接运行。使用源码包时，参数为受信任的旧版 live.js 文件路径。
const baseline = process.argv[2] ? fs.readFileSync(process.argv[2], 'utf8') :
  require('node:child_process').execFileSync('git', ['show', 'd407d99:live.js'], {cwd:__dirname,encoding:'utf8'});
function load(code) {
  // 2.7.2 起 LiveTranscriber 构造时会读一次设置（听写模式）；这里只比音频处理的耗时，给一个空设置就行
  const {src,T}=new Function('Settings',code+'\nreturn {src:WORKLET_SRC, T:LiveTranscriber};')({load:()=>({})});
  return {T,proc:(sampleRate,postMessage)=>{
    let Worklet;
    class Base {constructor(){this.port={postMessage}}}
    new Function('sampleRate','registerProcessor','AudioWorkletProcessor',src)(sampleRate,(_,C)=>Worklet=C,Base);
    return new Worklet();
  }};
}
const before=load(baseline), after=load(fs.readFileSync(__dirname+'/../live.js','utf8'));
let seed=17;
const chunks=Array.from({length:2048}, (_,n)=>[[Float32Array.from({length:128},(_,i)=>{
 seed=(Math.imul(seed,1664525)+1013904223)>>>0;
 return (seed/0x80000000-1)*1.15 + 0.4*Math.sin((n*128+i)*0.0575);})]]);
function digest({proc},rate) {
  const hash=crypto.createHash('sha256');
  const p=proc(rate,(data,transfer)=>{
    const d=structuredClone(data,{transfer});
    hash.update(d.pcm);hash.update(new Float64Array([d.rms]));
  });
  for(let j=0;j<Math.ceil(rate*3/128)+2;j++)p.process(chunks[j&2047]);
  return hash.digest('hex');
}
for (const rate of [16000,32000,44100,48000,88200,96000,192000]) assert.equal(digest(before,rate),digest(after,rate));
console.log('7 输入采样率 16–192 kHz 随机噪声+正弦，转移后每个 PCM 样本和 RMS 逐比特相同');
const median=x=>x.sort((a,b)=>a-b)[x.length>>1];
const cpu=f=>{const start=process.cpuUsage();f();const t=process.cpuUsage(start);return (t.user+t.system)/1000;};
function bench(name,make) {
 const old=make(before),now=make(after),a=[],b=[];
 old();now();
 for(let i=0;i<7;i++){
   if(i%2){a.push(cpu(old));b.push(cpu(now));}else{b.push(cpu(now));a.push(cpu(old));}
 }
 const m=median(a),n=median(b);
 console.log(name,'CPU ms',m.toFixed(2),'->',n.toFixed(2), ((n/m-1)*100).toFixed(1)+'%');
}
for(const rate of [44100,48000])bench('60s 重采样 '+rate,({proc})=>{
 let frames=0;
 const p=proc(rate,m=>{frames+=m.pcm.length;});
 return ()=>{for(let j=0;j<Math.ceil(rate*60/128);j++)p.process(chunks[j&2047]);};
});
const blocks=Array.from({length:600},(_,i)=>new Int16Array(1600).fill(i));
bench('60s 离线音频入队',({T})=>()=>{const t=new T({});for(const f of blocks)t.sendAudio(f);assert.equal(t.queue.length,600);});
bench('60s 在线编码和封装',({T})=>()=>{let bytes=0;const t=new T({});t.ws={readyState:1,_ready:true,bufferedAmount:0,send:x=>bytes+=x.length};for(const f of blocks)t.sendAudio(f);assert.ok(bytes>2500000);});
