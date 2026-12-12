/* node tools/check_interpreter.cjs · 使用模拟语音和时钟，不访问网络、麦克风或扬声器。 */
'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs'), vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/../interpreter.js', 'utf8') + '\n;Interpreter';
const zh = { lang: 'zh_CN', name: '普通话', localService: true };
const other = [
  { lang: 'zh-CN', localService: false }, { lang: 'zh-CN' }, { lang: 'en-US', localService: true },
  { lang: 'yue-HK', localService: true }, { lang: 'zh-CN', name: '粤语', localService: true },
];
function setup(voices = [zh]) {
  const messages = [], spoken = [], timers = new Map(), listeners = new Set();
  let now = 0, id = 0;
  const engine = {
    voices, speaking: false, pending: false, cancellations: 0,
    getVoices() { return this.voices; },
    speak(u) { spoken.push(u); this.pending = true; },
    cancel() { this.cancellations++; this.pending = this.speaking = false; },
    addEventListener(type, fn) { assert.equal(type, 'voiceschanged'); listeners.add(fn); },
    removeEventListener(type, fn) { assert.equal(type, 'voiceschanged'); listeners.delete(fn); },
  };
  const api = vm.runInNewContext(source, {
    speechSynthesis: engine, SpeechSynthesisUtterance: class { constructor(t) { this.text = t; } },
    Date: { now: () => now },
    setTimeout(fn, ms) { timers.set(++id, { fn, at: now + ms }); return id; },
    clearTimeout(key) { timers.delete(key); },
  });
  function tick(ms = 0) {
    const end = now + ms;
    while (timers.size) {
      const [key, t] = [...timers].sort((a,b) => a[1].at - b[1].at)[0];
      if (t.at > end) break;
      timers.delete(key); now = t.at; t.fn();
    }
    now = end;
  }
  function begin() { engine.pending = false; engine.speaking = true; spoken.at(-1).onstart(); }
  function end() { engine.speaking = false; spoken.at(-1).onend(); tick(); }
  const start = () => api.start(m => messages.push(m));
  return { start, engine, api, spoken, messages, tick, begin, end, timers, listeners };
}

const unsupported = vm.runInNewContext(source, {});
assert(!unsupported.available() && !unsupported.start() && !unsupported.active());
let t = setup(other);
assert(t.start() && t.api.active());
t.api.speak('不能上传的句子');
t.tick(3000);
assert(!t.api.active() && !t.spoken.length && !t.listeners.size);
assert.match(t.messages.at(-1), /未找到本机普通话/);
t = setup([]);
assert(t.start());
t.api.speak('第一句。第二句！');
assert(!t.spoken.length);
t.engine.voices = other.concat({lang:'zh-TW',localService:true},zh);
t.listeners.forEach(fn => fn());
assert(!t.listeners.size && t.spoken.length === 1);
assert.equal(t.spoken[0].voice, zh);
t.begin(); t.end();
assert.equal(t.spoken[1].text, '第二句！');
t.begin(); t.end();
t.engine.voices = other;
t.api.speak('不要回退到联网声音');
assert(!t.api.active() && t.spoken.length === 2);
console.log('OK 不支持、仅联网/方言、延迟加载、优先本机普通话、按顺序播报与语音移除');

t = setup();
t.start(); t.api.speak('甲'); t.begin();
for (const word of ['乙','丙','丁','戊']) t.api.speak(word);
assert.equal(t.spoken.length, 1);
t.end(); t.begin(); t.end(); t.begin(); t.end();
assert.deepEqual(t.spoken.map(u => u.text), ['甲','丙','丁','戊']);
assert(t.messages.some(m => m.includes('积压')));
t.begin(); t.end();
t.api.speak('这是一个需要较长时间才能结束播报的普通话句子');
t.begin(); t.api.speak('过时'); t.tick(7100); t.end();
assert.equal(t.spoken.length, 5);
t.api.speak('下一句'); t.tick(3600);
assert(!t.api.active() && t.engine.cancellations === 1 && !t.timers.size);
t.start(); t.api.speak('卡住'); t.begin(); t.tick(15000);
assert(!t.api.active() && t.engine.cancellations === 2 && !t.timers.size);
console.log('OK 跳过超量或超时积压、启动和播报卡死自动退出');

t = setup();
t.engine.speaking = true;
assert(!t.start()); t.api.stop();
assert.equal(t.engine.cancellations, 0);
t.engine.speaking = false;
t.start(); t.api.speak('本句'); t.begin();
t.engine.pending = true;
t.api.stop();
assert.equal(t.engine.cancellations, 0);
t = setup([]);
t.start(); t.api.stop(); t.tick(10000);
assert(!t.listeners.size && !t.timers.size && !t.api.active());
t = setup();
t.start(); t.api.speak('上次录音。不要再播放。'); t.begin();
const stale = t.spoken[0].onend;
t.api.stop(); t.api.stop();
assert.equal(t.engine.cancellations, 1);
t.start(); t.api.speak('本次录音'); t.begin(); stale(); t.tick();
assert.deepEqual(t.spoken.map(u => u.text), ['上次录音。','本次录音']);
t.spoken.at(-1).onerror();
assert(!t.api.active() && !t.timers.size);
console.log('OK 避开其他朗读、停止清理、旧回调隔离与设备拒绝播报');
