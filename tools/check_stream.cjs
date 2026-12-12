/* node tools/check_stream.cjs
   在本地模拟音频、网络和时钟，不打开麦克风，不请求外部服务。 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const code = fs.readFileSync(path.join(__dirname, '../live.js'), 'utf8');
const next = () => new Promise(resolve => setImmediate(resolve));
const packet = (kind, text) => ({ serverContent: { [kind + 'Transcription']: { text } } });
const draft = text => packet('interimInput', text);
const final = text => packet('input', text);
const pcm = n => new Int16Array(1600).fill(n);
const sequence = (n, start = 0) => Array.from({length:n}, (_, i) => start+i);

function fixture() {
  const timers = new Map(), events = [], errors = [], sent = [], sockets = [];
  let clock = 0, key = 0, peak = 0;
  function setTimeout(fn, ms) { timers.set(++key, {fn, at:clock+ms}); return key; }
  async function advance(ms) {
    const end = clock + ms;
    for (;;) {
      await next();
      const timer = [...timers].filter(([, t]) => t.at <= end).sort((a,b) => a[1].at-b[1].at)[0];
      if (!timer) break;
      timers.delete(timer[0]); clock = timer[1].at; timer[1].fn();
    }
    clock = end;
  }
  class Socket {
    constructor() { sockets.push(this); this.readyState = 0; this.bufferedAmount = 0; }
    async ready() { this.readyState = 1; this.onopen(); await this.message({setupComplete:{}}); }
    message(data) { return this.onmessage({data:data instanceof Blob ? data : JSON.stringify(data)}); }
    send(text) {
      assert.equal(this.readyState, 1);
      const msg = JSON.parse(text);
      if (msg.setup) { this.setup = msg.setup; return; }
      if (msg.realtimeInput.audioStreamEnd) { this.sentAtEnd = sent.length; return; }
      if (this.breakSend) throw Error('模拟网络断开');
      const audio = msg.realtimeInput.audio;
      assert.equal(audio.mimeType,'audio/pcm;rate=16000');
      const bytes = Buffer.from(audio.data,'base64');
      assert.equal(bytes.length,3200);
      sent.push(bytes.readInt16LE(0));
      this.bufferedAmount += Buffer.byteLength(text);
      peak = Math.max(peak,this.bufferedAmount);
    }
    close() { if (this.readyState !== 3) { this.readyState = 3; return this.onclose({code:1006}); } }
  }
  const context = vm.createContext({
    WebSocket:Socket, Date:{now:()=>clock}, setTimeout, clearTimeout:k=>timers.delete(k), Blob, btoa,
    window:{addEventListener(){}, removeEventListener(){}},
    Settings:{load:()=>({liveMode:'VERBATIM',liveLanguage:'auto'})},
  });
  const {LiveTranscriber,AudioCapture,src} = vm.runInContext(code+'\n;({LiveTranscriber,AudioCapture,src:WORKLET_SRC})',context);
  const t = new LiveTranscriber({
    mode:'SMART', onInterim:v=>events.push('草稿 '+v), onFinal:v=>events.push('定稿 '+v),
    onBoundary:()=>events.push('分段'), onGap:s=>events.push('缺失 '+s), onError:e=>errors.push(e),
  });
  assert.equal(new LiveTranscriber({}).setupMessage().setup.inputAudioTranscription.mode,'VERBATIM');
  assert.equal(t.setupMessage().setup.inputAudioTranscription.mode,'SMART');
  t.start();
  return {t,advance,sockets,events,errors,sent,AudioCapture,src,peak:()=>peak};
}

async function check() {
  {
    const {AudioCapture,src} = fixture();
    for (const sampleRate of [44100,48000]) {
      const output = [];
      let Worklet;
      vm.runInNewContext(src, {
        sampleRate,registerProcessor:(_,C)=>{Worklet=C;},
        AudioWorkletProcessor:class { constructor(){ this.port={postMessage:p=>output.push(p)}; } },
      });
      const proc = new Worklet();
      for (let offset=0; offset<sampleRate+128; offset+=128) {
        proc.process([[Float32Array.from({length:128}, (_,i)=>0.5*Math.sin((offset+i)*Math.PI*880/sampleRate))]]);
      }
      assert.equal(output.length,10);
      assert.ok(output.every(p => p.pcm.length===1600 && Math.abs(p.rms-0.5/Math.sqrt(2))<0.002));
    }
    const frames = [], cap = new AudioCapture(data=>frames.push(...data)); cap.source='system';
    for (const len of [127,2500,573]) cap.onHelperData(new Int16Array(sequence(len,frames.length+(cap.pend?.length||0))));
    cap.stop();cap.onHelperData(pcm(0));
    assert.deepEqual(frames,sequence(3200));
    console.log('OK 44.1 / 48 kHz 正弦信号各得到 10 个 100ms 音频块，系统音频非整块输入保序');
  }
  {
    const {t,sockets,advance,sent,peak,events,errors} = fixture();
    for(let i=0;i<610;i++) t.sendAudio(pcm(i));
    assert.equal(t.unsentSec(),61);
    const ws=sockets[0]; await ws.ready();
    assert.equal(sent.length,16);
    await advance(150);
    assert.ok(t.queue.length>0);
    t.sendAudio(pcm(610));
    await advance(15000);
    assert.ok(t.stalled());
    for (let i=0; t.queue.length && i<50; i++) { ws.bufferedAmount=0; await advance(30); }
    assert.deepEqual(sent,sequence(601,10));
    assert.ok(peak()<128*1024+4500);
    assert.equal(t.unsentSec(),0); assert.deepEqual(events,['缺失 1']); assert.deepEqual(errors,[]);
    console.log('OK 61 秒断网，报告缺失 1 秒，601 块按序送出，模拟发送缓存峰值 '+peak()+' 字节');
  }
  {
    const {t,sockets,events,errors,sent,advance} = fixture();
    const old=sockets[0];await old.ready();
    let release;
    class Slow extends Blob { text() { return new Promise(res=>{release=res;}); } }
    const a=old.message(new Slow());
    const b=old.message(final('A'));
    await next();assert.deepEqual(events,[]);
    release(JSON.stringify(draft('A')));await Promise.all([a,b]);
    assert.deepEqual(events,['草稿 A','定稿 A']);
    t.sendAudio(pcm(7));old.breakSend=true;t.sendAudio(pcm(8));t.sendAudio(pcm(9));
    assert.equal(t.queue.length,2);
    await old.message(final('过期')); await sockets[1].ready();
    assert.deepEqual(sent,[7,8,9]);assert.deepEqual(events,['草稿 A','定稿 A','分段']);
    await sockets[1].close();
    await advance(1000); assert.equal(sockets.length,3);
    await advance(16000);assert.equal(sockets[2].readyState,3);
    await advance(1000);assert.equal(sockets.length,4);
    assert.deepEqual(errors,[]);
    console.log('OK 慢消息保序，发送异常后队首保留，过期连接隔离，握手超时重试');
  }
  {
    const {t,sockets,advance,events,errors} = fixture();
    const old=sockets[0];await old.ready();await old.message(draft('上句'));
    t.rotate();const now=sockets[1];await now.ready();
    await now.message(draft('下句'));await advance(850);
    assert.deepEqual(events,['草稿 上句']);
    await old.message(final('上句补全'));await now.message(final('下句'));
    assert.deepEqual(events,['草稿 上句','定稿 上句补全','分段','草稿 下句','定稿 下句']);
    t.rotate();const last=sockets[2];await last.ready();await last.message(final('首句'));
    await advance(999);assert.equal(events.at(-1),'定稿 下句');
    await advance(1);await now.message(final('过期'));
    assert.deepEqual(events.slice(-2),['分段','定稿 首句']);assert.deepEqual(errors,[]);
    console.log('OK 轮换时旧尾句先于新草稿；未收到尾句时恰好等待 1 秒，过期尾句不串入');
  }
  {
    const {t,sockets,advance,sent,errors} = fixture();
    const ws=sockets[0];await ws.ready();ws.bufferedAmount=200000;
    for(let i=0;i<60;i++) t.sendAudio(pcm(i));
    assert.equal(sent.length,0);ws.bufferedAmount=0;
    const stop=t.stop();
    for (let i=0; i<4; i++) {ws.bufferedAmount=0;await advance(20);}
    assert.equal(ws.sentAtEnd,60);
    await advance(2500);await stop;
    assert.deepEqual(sent,sequence(60));assert.equal(ws.readyState,3);assert.deepEqual(errors,[]);
    console.log('OK 停止时先补发滞留音频，再结束转写');
  }
  {
    const {t,sockets,advance,sent,errors} = fixture();
    const ws=sockets[0];
    t.sendAudio(pcm(33));
    const stop=t.stop();
    await advance(200); await ws.ready(); await advance(20);
    assert.deepEqual(sent,[33]);assert.equal(ws.sentAtEnd,1);
    await advance(2500);await stop;
    assert.deepEqual(errors,[]);
    console.log('OK 短录音停止时仍等待当前握手，连接就绪后发出首块');
  }
}
check().catch(e=>{console.error(e);process.exitCode=1;});
