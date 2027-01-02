/* 课堂实时转写 + 翻译
   流程：麦克风 → 16kHz PCM（每 100ms 一块）→ Gemini Live 转写（gemini-3.5-transcribe-live，带课程词汇表）
        → 每凑够一句 → Gemini Flash-Lite 结合前文和术语表翻成中文 → 存进本机。
   Gemini Live 单次连接最长 10 分钟：到 9 分钟自动无缝换一条新连接，中间的声音先缓存不丢。 */

/* 开关表：哪一条改法出了问题，把它改成 0 就退回 2.10.0 的做法，别的不受影响。不做成设置项 */
globalThis.LIVE_FLAGS = Object.assign({
  // 翻译的快（实现大半在 ai.js 的模型池里）
  quota: 1,        // 额度表：型号下架歇 6 小时（改了型号 / key 马上能用）、Gemini 按太平洋时间的日期数每天用了几次、Cerebras 没填型号就跳过
  netBack: 1,      // 网一回来就把因为连不上而歇着的翻译服务放出来，没翻成的句子自动补翻
  hedge: 1,        // 抢跑：第一家 1.2 秒没出字就叫另一家公司的一起翻，谁先出字用谁
  lastOne: 1,      // 只剩一家能用时，头一次超时只歇 3 秒，不歇 20 秒
  easyPace: 1,     // 「均衡」节奏：免费额度宽裕时一句一翻，不等第二句
  classClaude: 1,  // 设置里「免费的忙不过来时用 Claude Haiku」这个开关；0 = 整条通道连开关一起去掉
}, globalThis.LIVE_FLAGS);

const WORKLET_SRC = `
/* 降到 16kHz 前先低通：直接平均相邻采样挡不住 8kHz 以上的声音，它们会折回语音频段，
   s / f / t 这些辅音就糊了。这里用带 Hann 窗的 sinc 滤波，44.1k 这种非整数倍也按小数位置取值。 */
class PCM16 extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000; this.out = new Int16Array(1600); this.n = 0; this.sq = 0;
    const P = this.P = 32, half = this.half = Math.max(8, Math.ceil(this.ratio * 8)), c = Math.min(.5, 7200 / sampleRate);
    this.table = Array.from({ length: P }, (_, ph) => {
      const h = new Float32Array(2 * half); let sum = 0;
      for (let k = 0; k < 2 * half; k++) {
        const x = k - half + 1 - ph / P, a = 2 * Math.PI * c * x;
        const w = Math.abs(x) < half ? .5 + .5 * Math.cos(Math.PI * x / half) : 0;
        h[k] = (x === 0 ? 2 * c : Math.sin(a) / (Math.PI * x)) * w; sum += h[k];
      }
      for (let k = 0; k < 2 * half; k++) h[k] /= sum;
      return h;
    });
    // 镜像环形缓冲：每个输入样本写到两个位置，卷积时跨过环尾仍可连续读取。
    // 环长取 2 的幂，只在每个窗口开始时做一次回绕，不改变滤波系数和求和顺序。
    this.size = 2 ** Math.ceil(Math.log2(2 * half + 8));
    this.buf = new Float32Array(2 * this.size); this.count = 0; this.at = half;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    const { buf, size, half, P, table } = this, mask = size - 1;
    let { count, at, n, sq, out } = this;
    for (let i = 0; i < ch.length; i++) {
      const write = count++ & mask;
      buf[write] = buf[write + size] = ch[i];
      while (at + half + 1 < count) {
        let c0 = Math.floor(at), ph = Math.round((at - c0) * P);
        if (ph === P) { ph = 0; c0++; }
        const h = table[ph], base = (c0 - half + 1) & mask; let v = 0;
        for (let k = 0; k < 2 * half; k += 2) {
          v += buf[base + k] * h[k];
          v += buf[base + k + 1] * h[k + 1];
        }
        at += this.ratio;
        v = Math.max(-1, Math.min(1, v));
        sq += v * v;
        out[n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (n === 1600) {
          this.port.postMessage({ pcm: out, rms: Math.sqrt(sq / 1600) }, [out.buffer]);
          out = new Int16Array(1600);
          n = 0; sq = 0;
        }
      }
    }
    this.count = count; this.at = at; this.n = n; this.sq = sq; this.out = out;
    return true;
  }
}
registerProcessor('pcm16', PCM16);
`;

/* 录什么：mic = 麦克风（默认）；system = 电脑里播放的声音（上网课）；both = 两个混在一起（网课上自己也要发言）
   只有桌面版能录电脑声音；网页版 / iPad 一律当麦克风。 */
function sysAudioMode() { try { return (window.tkDesktop && tkDesktop.sysAudio && tkDesktop.sysAudio.mode) || 'none'; } catch (e) { return 'none'; } }
function audioSource() {
  let v = 'mic'; try { v = Settings.load().audioSource || 'mic'; } catch (e) {}
  if (v !== 'system' && v !== 'both') return 'mic';
  return sysAudioMode() === 'none' ? 'mic' : v;
}
const AUDIO_SOURCE_LABEL = { mic: '麦克风', system: '电脑里的声音', both: '麦克风 + 电脑声音' };
/* 录音页 / 工作台共用的「录什么」选择。网页版、iPad 不显示（录不了电脑声音） */
function audioSourcePickerHTML(id) {
  if (sysAudioMode() === 'none') return '';
  const cur = audioSource();
  const opts = [['mic', '🎙 麦克风', '在教室上课'], ['system', '💻 电脑里的声音', '上网课：录 Zoom、Teams、浏览器里放的声音'], ['both', '🎙＋💻 两个一起', '网课上你也要发言']];
  return `<div class="field asrc"><label>录什么</label><div class="seg" id="${id}" role="radiogroup" aria-label="录什么">${opts.map(([v, l, t]) => `<button type="button" data-asrc="${v}" class="${cur === v ? 'on' : ''}" title="${t}">${l}</button>`).join('')}</div>
    <span class="hint">${cur === 'mic' ? '录麦克风收到的声音。' : cur === 'system' ? '直接录电脑正在播放的声音，不用外放，戴耳机也行。' : '电脑声音和你的麦克风混在一起录。'}${cur !== 'mic' && sysAudioMode() === 'helper' ? '第一次用时 macOS 会问能不能录制系统声音，点「允许」。' : ''}</span></div>`;
}
function bindAudioSourcePicker(root, id, after) {
  const box = root.querySelector('#' + id); if (!box) return;
  box.querySelectorAll('[data-asrc]').forEach(b => b.onclick = () => { Settings.save({ audioSource: b.dataset.asrc }); after && after(); });
}
/* 只录电脑声音时不用麦克风，开始前别去查麦克风权限 */
const needsMic = () => audioSource() !== 'system';
/* 电脑声音没开起来的错误：给一句能照着做的话 */
function sysAudioHelp(e) {
  const m = String((e && e.message) || e || '');
  if (/权限|permission|denied|-?\d{3,}/i.test(m) && sysAudioMode() === 'helper') return '没能录到电脑声音：' + m + '。请到「系统设置 → 隐私与安全性 → 录屏与系统录音」里打开听课本，然后重新开始。';
  return '没能录到电脑声音：' + m;
}

/* 只录英文：录音的唯一用途是课后整理笔记，实时中文翻译用别的软件就够了 */
function liveEnglishOnly() { try { return Settings.load().liveEnglishOnly !== false; } catch (e) { return true; } }

class AudioCapture {
  constructor(onChunk, onLost) { this.onChunk = onChunk; this.onLost = onLost; }
  async start() {
    this.stopped = false;
    this.source = audioSource();
    this.mixQ = [];   // Mac 电脑声音：助手送来的 16k 样本先排队，和麦克风一块一块对齐着混
    if (this.source !== 'mic' && sysAudioMode() === 'helper') await this.startHelper();
    if (this.source === 'system' && sysAudioMode() === 'helper') return;   // 只录电脑声音：不用开麦克风
    if (this.source !== 'mic' && sysAudioMode() === 'loopback') {
      // Windows：系统声音走 getDisplayMedia（主进程直接给 loopback），画面那一路马上关掉
      const ds = await navigator.mediaDevices.getDisplayMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, video: true });
      ds.getVideoTracks().forEach(t => t.stop());
      if (!ds.getAudioTracks().length) throw Object.assign(new Error('没拿到电脑的声音。'), { name: 'SysAudioError' });
      this.sysStream = ds;
      ds.getAudioTracks().forEach(t => t.addEventListener('ended', () => { if (!this.stopped && this.onLost) this.onLost('system'); }));
    }
    if (this.source === 'system') { await this.startGraph(null); return; }
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: Object.assign({ channelCount: 1, echoCancellation: false, noiseSuppression: !Settings.load().micRaw, autoGainControl: true }, Settings.load().micId ? { deviceId: { ideal: Settings.load().micId } } : {}),
    });
    // 麦克风中途没了（AirPods 断开、拔掉耳机、系统换了输入设备）：以前没人知道，界面还显示在录，其实后面全是空的
    this.stream.getAudioTracks().forEach(t => t.addEventListener('ended', () => { if (!this.stopped && this.onLost) this.onLost('mic'); }));
    await this.startGraph(this.stream);
  }
  /* Mac：启动 tkb-syscap 助手，等它说 READY（最多 6 秒）。第一次用时 macOS 会弹窗要「录制系统声音」的权限 */
  async startHelper() {
    const sa = tkDesktop.sysAudio;
    this.offData = sa.onData(buf => this.onHelperData(new Int16Array(buf)));
    let ready, failed;
    const wait = new Promise((res, rej) => { ready = res; failed = rej; });
    this.offStatus = sa.onStatus(line => {
      if (/^READY/.test(line)) ready();
      else if (/^LEVEL\s/.test(line)) this.sysLevel = Number(line.split(/\s+/)[1]) || 0;
      else if (/^ERROR/.test(line)) { const m = line.replace(/^ERROR\s*/, ''); this.helperErr = m; failed(Object.assign(new Error(m), { name: 'SysAudioError' })); }
      else if (/^EXIT/.test(line)) { failed(Object.assign(new Error(this.helperErr || '电脑声音采集意外退出了'), { name: 'SysAudioError' })); if (!this.stopped && this.helperOn && this.onLost) this.onLost('system'); this.helperOn = false; }
    });
    const r = await sa.start();
    if (!r || !r.ok) { this.cleanHelper(); throw Object.assign(new Error((r && r.error) || '电脑声音采集启动失败'), { name: 'SysAudioError' }); }
    try { await Promise.race([wait, new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('电脑声音采集 6 秒没有响应。第一次用请在弹出的窗口里点「允许」，然后再点一次开始。'), { name: 'SysAudioError' })), 6000))]); }
    catch (e) { this.cleanHelper(); throw e; }
    this.helperOn = true;
  }
  cleanHelper() {
    this.helperOn = false;
    try { this.offData && this.offData(); } catch (e) {}
    try { this.offStatus && this.offStatus(); } catch (e) {}
    this.offData = this.offStatus = null;
    try { tkDesktop.sysAudio.stop(); } catch (e) {}
  }
  /* 助手送来的 PCM：只录电脑声音时每 1600 个样本交出去；和麦克风一起录时先排队，等麦克风那一块来了再混 */
  onHelperData(int16) {
    if (this.stopped) return;
    if (this.source === 'both') {
      for (let i = 0; i < int16.length; i++) this.mixQ.push(int16[i]);
      if (this.mixQ.length > 16000 * 3) this.mixQ.splice(0, this.mixQ.length - 16000 * 3);   // 最多压 3 秒，免得越积越多、对不上
      return;
    }
    if (this.pend && this.pend.length) { const m = new Int16Array(this.pend.length + int16.length); m.set(this.pend); m.set(int16, this.pend.length); this.pend = m; } else this.pend = int16;
    while (this.pend.length >= 1600) {
      const out = this.pend.slice(0, 1600); this.pend = this.pend.slice(1600);
      let sq = 0; for (let i = 0; i < out.length; i++) { const v = out[i] / 32768; sq += v * v; }
      this.onChunk(out, Math.sqrt(sq / 1600));
    }
  }
  /* 麦克风一块（1600 个样本）+ 排队里同样多的电脑声音，相加后限幅 */
  mix(pcm) {
    if (this.source !== 'both' || sysAudioMode() !== 'helper') return null;
    const out = new Int16Array(pcm.length); let sq = 0;
    const n = Math.min(pcm.length, this.mixQ.length), sys = this.mixQ.splice(0, n);
    for (let i = 0; i < pcm.length; i++) {
      const v = Math.max(-32768, Math.min(32767, pcm[i] + (i < n ? sys[i] : 0)));
      out[i] = v; const f = v / 32768; sq += f * f;
    }
    return { pcm: out, rms: Math.sqrt(sq / pcm.length) };
  }
  /* 把一个或两个声音源接进降采样的 worklet（Windows 的电脑声音也在这里一起混） */
  async startGraph(micStream) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new Ctx();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    const streams = [micStream, this.sysStream].filter(Boolean);
    this.srcs = streams.map(st => this.ctx.createMediaStreamSource(st));
    this.src = this.srcs[0];
    if (this.ctx.audioWorklet) {
      const url = URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
      try { await this.ctx.audioWorklet.addModule(url); }
      finally { URL.revokeObjectURL(url); }
      this.node = new AudioWorkletNode(this.ctx, 'pcm16');
      this.node.port.onmessage = e => { if (this.stopped) return; const m = this.mix(e.data.pcm); if (m) this.onChunk(m.pcm, m.rms); else this.onChunk(e.data.pcm, e.data.rms); };
      this.srcs.forEach(x => x.connect(this.node));
      // 接一个静音输出，保证 Safari 持续处理
      const mute = this.ctx.createGain(); mute.gain.value = 0;
      this.node.connect(mute).connect(this.ctx.destination);
    } else {
      // 旧浏览器兜底
      const ratio = this.ctx.sampleRate / 16000;
      this.node = this.ctx.createScriptProcessor(4096, 1, 1);
      let acc = [], pos = 0;
      this.node.onaudioprocess = e => {
        if (this.stopped) return; // 重连麦克风时，旧设备排队的回调不能混进新录音
        const ch = e.inputBuffer.getChannelData(0);
        for (let i = 0; i < ch.length; i++) { pos += 1; if (pos >= ratio) { pos -= ratio; acc.push(ch[i]); } }
        while (acc.length >= 1600) {
          const part = acc.splice(0, 1600); let sq = 0;
          const out = new Int16Array(1600);
          part.forEach((v, i) => { v = Math.max(-1, Math.min(1, v)); sq += v * v; out[i] = v < 0 ? v * 0x8000 : v * 0x7fff; });
          const m = this.mix(out); if (m) this.onChunk(m.pcm, m.rms); else this.onChunk(out, Math.sqrt(sq / 1600));
        }
      };
      this.srcs.forEach(x => x.connect(this.node)); this.node.connect(this.ctx.destination);
    }
  }
  /* 切到别的 App 再回来、来电话之后，音频可能被系统暂停：回来时接着跑 */
  wake() { try { if (this.ctx && this.ctx.state !== 'running' && this.ctx.state !== 'closed') this.ctx.resume(); } catch (e) {} }
  stop() {
    this.stopped = true;
    if (this.helperOn || this.offData) this.cleanHelper();
    try { (this.srcs || []).forEach(x => x.disconnect()); } catch (e) {}
    try { this.sysStream && this.sysStream.getTracks().forEach(t => t.stop()); } catch (e) {}
    try { this.src && this.src.disconnect(); } catch (e) {}
    try { this.node && this.node.disconnect(); } catch (e) {}
    try { this.stream && this.stream.getTracks().forEach(t => t.stop()); } catch (e) {}
    try { this.ctx && this.ctx.close(); } catch (e) {}
  }
}

function int16ToB64(int16) {
  const bytes = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength);
  if (bytes.toBase64) return bytes.toBase64(); // 新浏览器直接编码，老设备保留下方兼容路径
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

class LiveTranscriber {
  constructor({ vocab, mode, onInterim, onFinal, onStatus, onError, onGap, onBoundary, onRetract }) {
    this.mode = mode;
    this.onGap = onGap;
    this.onBoundary = onBoundary;
    this.onRetract = onRetract;
    Object.assign(this, { vocab, onInterim, onFinal, onStatus, onError });
    this.ws = null; this.pending = null; this.queue = []; this.stopping = false; this.retries = 0; this.rotateTimer = null;
    // 发给模型的词表偶尔会被它原样念回来，收字时摘掉（见 vocabEchoFilter）。只针对这次真正发出去的那份词表
    this.unecho = vocabEchoFilter(this.hints()); this.echoCut = 0;
  }
  /* 这次连接带给识别模型的关键词。「整理听写」不带：Google 12-04 在官方论坛确认，SMART 和 customVocabulary 一起用时，
     模型会把老师的话改写成词表里的词（说 the second one 就换成词表第 2 个词），目前没有开关，只能二选一。
     想让专业词听得更准，用「逐字听写」。翻译那一步两种方式都照常参考词表。 */
  hints() {
    const mode = this.mode || Settings.load().liveMode || 'SMART';
    return mode !== 'SMART' && Array.isArray(this.vocab) ? this.vocab.slice(0, 100) : [];
  }
  url() {
    const key = encodeURIComponent((Settings.load().geminiKey || '').trim());
    return `wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent?key=${key}`;
  }
  setupMessage() {
    const s = Settings.load();
    const cfg = { languageCodes: s.liveLanguage === 'auto' ? [] : [s.liveLanguage], mode: this.mode || s.liveMode || 'SMART' };
    const hints = this.hints();
    if (hints.length) cfg.customVocabulary = hints;
    return { setup: { model: 'models/' + s.liveModel, generationConfig: { responseModalities: ['TEXT'] }, inputAudioTranscription: cfg } };
  }
  start() {
    this.stopping = false; this.finished = false; this.fatal = false; this.open(false);
    // 网络回来了就马上连，不等下一次定时重试
    this._online = () => { if (!this.stopping && !this.ws && !this.pending) { clearTimeout(this.retryTimer); this.open(false); } };
    window.addEventListener('online', this._online);
  }
  /* 连接看着还在、其实已经不通了（合盖再打开、换了 Wi-Fi）：不等它自己报断开，直接换一条新的 */
  kick() {
    if (this.stopping || this.fatal) return;
    clearTimeout(this.drainTimer); clearTimeout(this.rotateTimer);
    this.finishHandoff();
    if (this.pending) { this.pending._retired = true; try { this.pending.close(); } catch (e) {} this.pending = null; }
    const old = this.ws;
    if (old?._ready) this.onBoundary?.();
    if (old) { old._retired = true; try { old.close(); } catch (e) {} }
    this.ws = null;
    clearTimeout(this.retryTimer);
    this.onStatus && this.onStatus('reconnecting');
    this.open(false);
  }
  dead() { const ws = this.ws; return !!(ws && !this.stopping && !this.fatal && ws.readyState >= 2); }   // 手上这条其实已经关了，却没人去重连
  stalled() { return this.ready() && this.queue.length > 0 && Date.now() - this.lastSent > 10000; }   // 10 秒一点都发不出去就算假死（原来 15 秒）。不能再短：上传别的东西把网占满时声音也会暂时发不动，太急着换线反而丢几秒
  ready() { const ws = this.ws; return !!(ws && ws._ready && ws.readyState === 1); }

  open(isRotation) {
    const ws = new WebSocket(this.url());
    try { ws.binaryType = 'arraybuffer'; } catch (e) {}   // 直接拿到字节，不用每条消息再异步读一次 Blob
    ws._ready = false;
    // 某些网络能建立连接，却一直等不到握手确认。超时按原来的重连策略重试。
    const handshake = setTimeout(() => { if (!ws._ready) try { ws.close(); } catch (e) {} }, 15000);
    // 浏览器把二进制消息交成 Blob。逐条解码，避免大包晚于后一条定稿到达，断线也先处理完末尾消息。
    let events = Promise.resolve();
    const ordered = fn => (events = events.then(fn).catch(() => { this.onError?.('一条实时转写消息未能处理'); }));
    ws.onopen = () => {
      if (this.finished || ws._retired || (this.stopping && (ws !== this.ws || !this.queue.length))) return;
      try { ws.send(JSON.stringify(this.setupMessage())); } catch (e) { ws.close(); }
    };
    ws.onmessage = ev => ordered(async () => {
      let raw = ev.data;
      if (typeof ArrayBuffer !== 'undefined' && raw instanceof ArrayBuffer) raw = new TextDecoder().decode(raw);
      else if (raw instanceof Blob) raw = await raw.text();
      if (this.finished || ws._retired) return;
      let msg; try { msg = JSON.parse(raw); } catch (e) { return; }
      if (msg.setupComplete) {
        if (ws._ready || ws.readyState !== 1 || (this.stopping && ws !== this.ws)) return;
        clearTimeout(handshake); clearTimeout(this.retryTimer);
        ws._ready = true; ws._readyAt = Date.now(); this.retries = 0; this.lastSent = Date.now();
        if (this.stopping) return; // 由 stop 统一排空，再发结束信号
        if (isRotation && this.ws && this.ws !== ws) {
          const old = this.ws;
          this.ws = ws;
          if (old._ready && old.readyState === 1) {
            // 新连接立即接收声音，文字最多等旧连接一秒，让旧末句先于新首句出现。
            this.handoff = { old, held: [], timer: setTimeout(() => this.finishHandoff(), 1000) };
            try { old.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch (e) {}
          } else { old._retired = true; try { old.close(); } catch (e) {} if (old._ready) this.onBoundary?.(); }
        } else {
          this.ws = ws;
        }
        this.pending = null;
        if (!this.flushQueue()) return;
        this.onStatus && this.onStatus('live');
        clearTimeout(this.rotateTimer);
        this.rotateTimer = setTimeout(() => this.rotate(), 9 * 60 * 1000);
        return;
      }
      const sc = msg.serverContent;
      if (this.handoff?.old === ws) {
        if (sc) this.deliver(sc);
        if (sc?.inputTranscription?.text) this.finishHandoff();
        return;
      }
      if (ws !== this.ws) return;
      if (msg.goAway) this.rotate();
      if (sc) { if (this.handoff) this.handoff.held.push(sc); else this.deliver(sc); }
      if (msg.error) this.onError && this.onError(msg.error.message || JSON.stringify(msg.error));
    });
    ws.onerror = () => { /* 细节在 onclose 里 */ };
    ws.onclose = ev => ordered(() => {
      clearTimeout(handshake);
      if (this.handoff?.old === ws) { this.finishHandoff(); return; }
      if (ws._retired || this.stopping) return;
      if (ws === this.pending) {
        this.pending = null;
        // 换线没换成：旧连接还在用，过几秒再换一次。以前这里就不再试了，旧连接到 10 分钟被服务器掐掉，中间会漏一小段
        if (this.ws && this.ws !== ws) { clearTimeout(this.rotateTimer); this.rotateTimer = setTimeout(() => this.rotate(), 8000); return; }
      }
      if (ws !== this.ws && this.ws) return; // 旧连接正常退休
      if (ws._ready) { this.finishHandoff(); this.onBoundary?.(); }
      clearTimeout(this.rotateTimer); clearTimeout(this.drainTimer);
      if (!ws._ready && ev.code !== 1000) {
        const reason = ev.reason || '';
        if (/API key|PERMISSION|UNAUTHENTICATED|invalid/i.test(reason) || ev.code === 1007 || ev.code === 1008) {
          this.onError && this.onError('Gemini 实时转写连不上：' + (reason || '请检查 API key 和模型名') + `（${ev.code}）`);
          this.onStatus && this.onStatus('error');
          this.fatal = true;   // key / 模型名不对：重连也没用，看门狗别再碰它
          return;
        }
      }
      // 意外断开：自动重连，期间声音先缓存
      this.ws = null;
      this.retries++;
      // 以前连续断 6 次（大约半分钟）就永久放弃，教室 Wi-Fi 掉一下，后面整节课都没有转写。
      // 现在一直重连：前几次很快，之后每 10 秒一次；只在第 7 次时提醒一句。
      // 额度用完 / 请求太频繁被断开：不是网络问题，别说「网络恢复后会自动接上」
      const quota = /quota|RESOURCE_EXHAUSTED|exceed|billing|rate limit/i.test(ev.reason || '');
      if (quota && !this.quotaTold) {
        this.quotaTold = true;
        this.onError && this.onError('Gemini 的额度用完了（或者请求太频繁），实时转写暂时停了，会每分钟再试一次。录音还在继续保存，课后可以听录音。可以到「设置」换一个 Gemini key。', 'link');
      }
      // 第二个参数 'link'：这是「连接正断着」的提示，连上以后界面会自动收起（见 app.js 的 liveUI.error / status）
      if (this.retries === 7 && !quota) this.onError && this.onError('实时转写断开了，正在每 10 秒重连一次，网络恢复后会自动接上。录音还在继续保存。' + (ev.reason ? '（' + ev.reason + '）' : ''), 'link');
      this.onStatus && this.onStatus('reconnecting');
      clearTimeout(this.retryTimer);
      // Wi-Fi 抖一下多半马上就能连上：这条线已经好好用了 10 秒以上、设备也显示有网，第一次只等 0.25 秒（原来 1 秒）。
      // 刚连上就被断开的不走快车道，否则服务器一直拒绝时会一秒重连好几次
      const blip = this.retries === 1 && ws._readyAt && Date.now() - ws._readyAt > 10000 && (typeof navigator === 'undefined' || navigator.onLine !== false);
      this.retryTimer = setTimeout(() => { if (!this.stopping && !this.ws && !this.pending) this.open(false); }, quota ? 60000 : blip ? 250 : this.retries > 6 ? 10000 : Math.min(500 * 2 ** this.retries, 8000));
    });
    if (isRotation) this.pending = ws; else this.ws = ws;
  }
  deliver(sc) {
    const draft = sc.interimInputTranscription?.text, final = sc.inputTranscription?.text;
    if (draft || final) this.quotaTold = false;
    if (draft) {
      const text = this.unecho(draft, true);
      if (text) { this.shownDraft = draft; this.onInterim?.(text); }
      // 回声是一个词一个词冒出来的，头一两个词还认不出来、已经显示出去了：等认出整条都是回声，把刚才那一小截撤回
      else if (this.shownDraft && draft.startsWith(this.shownDraft)) { this.shownDraft = ''; this.onRetract?.(); }
    }
    if (final) {
      const shown = this.shownDraft; this.shownDraft = '';
      const text = this.unecho(final);
      if (text !== final) {
        this.echoCut++;
        // 留个记号方便以后查：第几次、连接用了多久、原文多长（不打印内容，词表本身没有意义）
        try { console.warn(`[听课本] 摘掉一段识别词表回声（第 ${this.echoCut} 次，原文 ${final.length} 字，留下 ${text.length} 字）`); } catch (e) {}
      }
      // 整句都是词表回声：这一段到此为止，已经显示的草稿照常收好，免得下一句接在它后面。
      // 但那截草稿本身就是这串回声的开头时，撤回而不是收好
      if (text) this.onFinal?.(text);
      else { if (shown && final.startsWith(shown)) this.onRetract?.(); this.onBoundary?.(); }
    }
  }
  finishHandoff() {
    if (!this.handoff) return;
    const { old, held, timer } = this.handoff;
    this.handoff = null; clearTimeout(timer);
    old._retired = true;
    try { old.close(); } catch (e) {}
    this.onBoundary?.(); // 未能等到旧定稿时，先收好旧草稿，避免截掉下一段开头
    for (const sc of held) this.deliver(sc);
  }
  rotate() {
    if (this.stopping || this.pending || !this.ready()) return;
    this.finishHandoff();
    this.onStatus && this.onStatus('rotating');
    this.open(true);
  }
  sendAudio(int16) {
    if (this.stopping) return;
    // 采集每次都交出独立的 100ms 采样块。离线时和本地录音共用它，等真正能发再编码。
    this.queue.push(int16);
    if (this.ready()) this.flushQueue();
    if (this.queue.length > 600) { this.queue.shift(); this.dropped = (this.dropped || 0) + 1; } // 最多缓存 60 秒
  }
  /* 没能送去转写的声音有多少秒（断网太久被挤掉的 + 还排着队的） */
  unsentSec() { return Math.round(((this.dropped || 0) + this.queue.length) / 10); }
  flushQueue() {
    if (this.drainTimer != null) { clearTimeout(this.drainTimer); this.drainTimer = null; }
    // 一分钟的缓存有约 2.6 MB。分批发送，避免单次塞满 WebSocket，断线时未发送的仍留在队首。
    let budget = 16;
    while (this.queue.length && this.ready() && budget-- && (this.ws.bufferedAmount || 0) < 128 * 1024) {
      try { this.ws.send(JSON.stringify({ realtimeInput: { audio: { data: int16ToB64(this.queue[0]), mimeType: 'audio/pcm;rate=16000' } } })); }
      catch (e) { this.kick(); return false; }
      this.queue.shift(); this.lastSent = Date.now();
      if (this.dropped) {
        const secs = Math.round(this.dropped / 10); this.dropped = 0;
        if (secs) this.onGap?.(secs);
      }
    }
    // 仍在采集时，每个新音频块都会再试。网络拥塞时不用每 30ms 额外唤醒一次。
    if (this.queue.length && this.ready() && !this.stopping) {
      this.drainTimer = setTimeout(() => this.flushQueue(), this.ws.bufferedAmount >= 128 * 1024 ? 200 : 30);
    }
    return true;
  }
  async stop() {
    this.stopping = true;
    clearTimeout(this.rotateTimer); clearTimeout(this.retryTimer); clearTimeout(this.drainTimer);
    if (this._online) window.removeEventListener('online', this._online);
    const ws = this.ws;
    try { this.pending && this.pending.close(); } catch (e) {}
    // 短录音停止时握手可能尚未完成。给正在连接的通道和积压音频合计最多一秒钟。
    if (ws && this.queue.length) {
      const until = Date.now() + 1000;
      while (this.queue.length && ws.readyState < 2 && Date.now() < until) {
        if (this.ready() && !this.flushQueue()) break;
        if (this.queue.length) await new Promise(r => setTimeout(r, 20));
      }
    }
    if (this.ready()) {
      try { ws.send(JSON.stringify({ realtimeInput: { audioStreamEnd: true } })); } catch (e) {}
      await new Promise(r => setTimeout(r, 2500)); // 等最后一句转写回来
    }
    this.finishHandoff();
    this.finished = true;
    try { ws && ws.close(); } catch (e) {} // 还在等待握手时点停止，也要关掉
  }
}

const splitWords = t => t.split(/\s+/).filter(Boolean);
// 词表只放这堂课最有用的词。手填词与本课课件优先，按大小写和空白去重。
function recognitionTerms(course, files, focusId, lessonTerms = []) {
  const vocab = [], seen = new Set(), glossary = Object.create(null);
  const clean = t => typeof t === 'string' ? t.normalize('NFKC').trim().replace(/\s+/g,' ') : '';
  function add(text, zh) {
    const term = clean(text), key = term.toLowerCase();
    if (!term || term.length > 100 || !/[\p{L}\p{N}]/u.test(term) || /^(?:https?:|www\.)/i.test(term)) return;
    if (zh && !Object.hasOwn(glossary, term) && Object.keys(glossary).length < 60) glossary[term] = clean(zh);
    if (seen.has(key) || vocab.length >= 100) return;
    seen.add(key); vocab.push(term);
  }
  for (const term of lessonTerms) add(term);
  for (const term of course.glossary || []) add(term);
  for (const pair of course.speechRules || []) add(pair.to);
  const focus = files.find(f => f.id === focusId);
  const terms = file => { for (const t of file?.prep?.terms || []) if (t) add(t.en,t.zh); };
  terms(focus);
  if (focus?.text && vocab.length < 100) {
    for (const t of Extract.vocabulary([focus.text], 45)) add(t);
  }
  const rest = files.filter(f => f !== focus).sort((a,b) => (b.addedAt || 0) - (a.addedAt || 0));
  for (const f of rest) { if (vocab.length >= 100 && Object.keys(glossary).length >= 60) break; terms(f); }
  if (rest.length && vocab.length < 100) {
    for (const t of Extract.vocabulary(rest.map(f => f.text || ''),100)) add(t);
  }
  return {vocab, glossary};
}

/* 识别词表回声：听不清或一时没人说话时，转写模型偶尔会把我们给它的整张词表当成“听到的话”念出来，
   形如 'RM', 'SOCI', 'Trial Balance', …（一口气上百个）。这里把这种词表串从文字里摘掉，前后正常的话原样保留。
   判定从严，宁可漏掉也不能删老师真说的话（老师照着课件连念五六个术语很常见）：
     · 带引号的词表项连着出现 2 个以上（真人讲话的转写不会是 'A', 'B' 这种样子）。只删带引号的那一段，两头不带引号的术语留着
     · 不带引号：连着 8 个以上互不相同、且基本按词表顺序排的词表项，或连着 12 个以上（至少 10 个不同），中间没有任何别的词 */
function vocabEchoFilter(vocab) {
  const WORD = /[\p{L}\p{N}]+(?:[&/.+'’-][\p{L}\p{N}]+)*/gu;
  const QUOTE = `'"‘’“”\``;
  const toWords = t => (String(t).normalize('NFKC').toLowerCase().match(WORD) || []);
  const byFirst = new Map();
  let count = 0;
  (Array.isArray(vocab) ? vocab : []).forEach((term, idx) => {
    const words = typeof term === 'string' ? toWords(term) : [];
    if (!words.length || words.length > 12) return;
    if (!byFirst.has(words[0])) byFirst.set(words[0], []);
    byFirst.get(words[0]).push({ words, idx }); count++;
  });
  if (count < 2) return text => text;
  for (const list of byFirst.values()) list.sort((a, b) => b.words.length - a.words.length);
  const between = new RegExp(`^[\\s,;:、，${QUOTE}]*$`);   // 不含句号：前一句结尾恰好是个术语时，不能被并进后面那一串
  // 定稿末尾半截没收口的引号片段，只有它是某个词表项的开头才算回声（'kay、'cause 这种口语开头的真话要留下）
  const flat = [...byFirst.values()].flatMap(list => list.map(c => c.words.join(' ')));
  const isTermStart = frag => { const p = toWords(frag).join(' '); return !p || flat.some(t => t.startsWith(p)); };
  // 回声里被模型改了一两个字母的条目匹配不上词表：两段回声之间只夹着带引号的小片段时一起摘掉
  const quotedBits = new RegExp(`^[\\s,;、，]*(?:[${QUOTE}][^${QUOTE}]{1,60}[${QUOTE}][\\s,;、，.]*)*(?:[${QUOTE}][^${QUOTE}]{0,60})?$`);
  // draft：这是还在变的草稿。草稿里回声是一个词一个词冒出来的，贴着末尾的两个带引号词表项先不显示；
  // 定稿要连着三个才摘，老师说「she wrote 'Total Assets', 'Total Liabilities' on the board」这种话不能动
  const quotedGap = new RegExp(`^[\\s,;、，.]*(?:[${QUOTE}][^${QUOTE}]{1,60}[${QUOTE}][\\s,;、，.]*)*$`);
  return (text, draft) => {
    if (typeof text !== 'string' || text.length < 8) return text;
    // 全角引号、逗号先归一化再找位置（at 记下每个位置对应原文哪里）；留下来的话从原文里切，一个字符都不改
    let src = '', o = 0;
    const at = [];
    for (const ch of text) { const n = ch.normalize('NFKC'); for (let k = 0; k < n.length; k++) at.push(o); src += n; o += ch.length; }
    at.push(text.length);
    const toks = [];
    let m; WORD.lastIndex = 0;
    while ((m = WORD.exec(src))) toks.push({ w: m[0].toLowerCase(), s: m.index, e: WORD.lastIndex });
    if (toks.length < 2) return text;
    // 逐词做最长匹配，找出词表项
    const hits = [];
    for (let i = 0; i < toks.length;) {
      let hit = null;
      for (const cand of byFirst.get(toks[i].w) || []) {
        const n = cand.words.length;
        if (i + n > toks.length) continue;
        let same = true;
        for (let k = 1; k < n && same; k++) same = toks[i + k].w === cand.words[k];
        // 词表项内部只能隔着空格，不能跨逗号、句号
        for (let k = 1; k < n && same; k++) same = /^['’]?\s+$/.test(src.slice(toks[i + k - 1].e, toks[i + k].s));
        if (same) { hit = cand; break; }
      }
      if (!hit) { i++; continue; }
      const s = toks[i].s, e = toks[i + hit.words.length - 1].e;
      hits.push({ s, e, idx: hit.idx, quoted: QUOTE.includes(src[s - 1] || ' ') && QUOTE.includes(src[e] || ' ') });
      i += hit.words.length;
    }
    if (hits.length < 2) return text;
    const cuts = [];
    // 带引号的词表项：中间只隔着逗号，或别的带引号小片段（回声里被模型改了一两个字母的条目）的算一组
    const qh = hits.filter(h => h.quoted);
    for (let a = 0; a < qh.length;) {
      let b = a;
      while (b + 1 < qh.length && quotedGap.test(src.slice(qh[b].e + 1, qh[b + 1].s - 1))) b++;
      const distinct = new Set(qh.slice(a, b + 1).map(h => h.idx)).size;
      const growing = draft && distinct >= 2 && quotedBits.test(src.slice(qh[b].e + 1));
      if (distinct >= 3 || growing) cuts.push({ s: qh[a].s, e: qh[b].e, quoted: true });
      a = b + 1;
    }
    // 不带引号的：中间只隔着标点的词表项连成一串。老师照着幻灯片连念七八个术语是正常讲课，
    // 只有十几个词表项一口气连着出现才算回声
    for (let a = 0; a < hits.length;) {
      let b = a;
      while (b + 1 < hits.length && between.test(src.slice(hits[b].e, hits[b + 1].s))) b++;
      const run = hits.slice(a, b + 1);
      if (run.length >= 12 && new Set(run.map(h => h.idx)).size >= 10) cuts.push({ s: run[0].s, e: run[run.length - 1].e, quoted: false });
      a = b + 1;
    }
    if (!cuts.length) return text;
    cuts.sort((x, y) => x.s - y.s);
    // 把紧挨着的引号、分隔符算进去；带引号的回声之间、之后夹着的引号小片段也一起去掉
    for (const c of cuts) {
      while (c.s > 0 && QUOTE.includes(src[c.s - 1])) c.s--;
      while (c.e < src.length && QUOTE.includes(src[c.e])) c.e++;
    }
    const merged = [];
    for (const c of cuts) {
      const last = merged[merged.length - 1];
      if (last && (c.s <= last.e || ((last.quoted || c.quoted) && quotedBits.test(src.slice(last.e, c.s))))) { last.e = Math.max(last.e, c.e); last.quoted = last.quoted || c.quoted; }
      else merged.push(c);
    }
    for (const c of merged) {
      if (c.quoted) {
        // 收引号后面紧跟字母的不算（that's 里的撇号不是引号）
        const tail = src.slice(c.e), lead = tail.match(new RegExp(`^[\\s,;、，]*(?:[${QUOTE}][^${QUOTE}]{1,60}[${QUOTE}](?![\\p{L}\\p{N}])[\\s,;、，]*)+`, 'u'));
        if (lead) c.e += lead[0].length;
        // 末尾那个没收口的引号片段也不显示：草稿还在往外冒时一律不显示，定稿里只有它是某个词表项的开头才摘
        const open = src.slice(c.e).match(new RegExp(`^[\\s,;、，]*[${QUOTE}][^${QUOTE}]{0,60}$`));
        if (open && (draft || isTermStart(open[0]))) c.e = src.length;
        // 回声开头被模型改了一两个字母的条目排在第一个命中之前：同样是带引号的小片段，一起摘掉
        const head = src.slice(0, c.s).match(new RegExp(`(?:^|[\\s,;、，(\\[])((?:[${QUOTE}][^${QUOTE}]{1,60}[${QUOTE}][\\s,;、，]*)+)$`));
        if (head) c.s -= head[1].length;
      }
      // 整串被包在方括号、圆括号里的，括号一起去掉
      while (c.s > 0 && (src[c.s - 1] === '[' || src[c.s - 1] === '(')) c.s--;
      while (c.e < src.length && (src[c.e] === ']' || src[c.e] === ')')) c.e++;
    }
    // 把剩下的几段真话接起来：切口两边多出来的逗号、空格去掉；回声后面孤零零的句号只在前面没有句末标点时保留
    let out = '', pos = 0;
    const join = piece => {
      piece = piece.replace(/^[\s,;:、，]+|[\s,;:、，]+$/g, '');
      if (/^[.。]/.test(piece) && (!out || /[.!?。！？]$/.test(out))) piece = piece.replace(/^[.。]\s*/, '');
      if (piece) out += (out && !/^[.!?。！？]/.test(piece) ? ' ' : '') + piece;
    };
    for (const c of merged) { if (c.s > pos) join(text.slice(at[pos], at[c.s])); pos = Math.max(pos, c.e); }
    join(text.slice(at[pos]));
    return /[\p{L}\p{N}]/u.test(out) ? out.replace(/\s{2,}/g, ' ') : '';
  };
}

// 仅应用用户在该课程明确写下的替换。英文匹配整词，按长词优先，不做模糊猜测或链式替换。
function speechCorrector(rules) {
  const pairs = new Map();
  for (const item of Array.isArray(rules) ? rules.slice(0,50) : []) {
    const from = String(item?.from || '').trim().toLowerCase(), to = String(item?.to || '').trim();
    if (from && to && from.length <= 80 && to.length <= 80) pairs.set(from, to);
  }
  if (!pairs.size) return text => text;
  const choices = [...pairs.keys()].sort((a,b) => b.length-a.length).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const re = new RegExp(choices.join('|'), 'igu');
  const latin = ch => !!ch && /[\p{Script=Latin}0-9_]/u.test(ch);
  return text => text.replace(re,(match,offset) => {
    if ((latin(match[0]) && latin(text[offset-1])) ||
        (latin(match[match.length-1]) && latin(text[offset+match.length]))) return match;
    return pairs.get(match.toLowerCase()) || match;
  });
}

/* 把转写碎片凑成一句一句，按顺序翻译，术语保持一致 */
/* 翻译节奏。min=凑够几句一起翻，hold=最多等多久(ms)，max=一批最多几句，gap=两次请求最少间隔，ctx=带几句前文，lean=精简提示词 */
/* 老师强调的话：自动标成重点。
   以前 final、test、due、marks、grade、submit、important、make sure 单独出现就算，商科课上
   "due to" "the final balance" "we test whether" "an important assumption" 这类平常话全被标成【老师强调】，
   真正交代考试的话反而被淹没。现在这几个词要带上下文才算；exam、quiz、assignment、deadline 这类本身就够明确的照旧。
   只影响以后录的课，已有录音的标记不回头改。 */
const EMPHASIS = new RegExp('\\b(?:' + [
  'exams?', 'mid-?terms?', 'quiz(?:zes)?', 'assessments?', 'assignments?', 'deadlines?',
  // final：只认「期末」的说法（final exam 已被 exam 命中）
  'finals? week', 'the finals?(?=\\s*(?:[.,;:!?]|$)| (?:is|are|will|covers?)\\b)',
  // test：in / on / for the test、class test、mock test；不认 "we test whether" "tests of controls"
  '(?:in|on|for|before|after) (?:the|your|this|that|next) (?:class |mock |final )?tests?', '(?:class|mock|practice) tests?',
  // due：只认交作业的说法；"due to" "amount due from" 不算
  'due (?:on|by|next|this|tomorrow|today|(?:mon|tues|wednes|thurs|fri|satur|sun)day)',
  'submit (?:it|this|that|them|your|by|before|on|via|through|online)',
  // marks：几分、值多少分、丢分拿分；"mark the inventory down" 不算
  '(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|twenty-five|thirty|forty|fifty)[- ]marks?',
  'worth (?:[a-z0-9-]+ ){0,3}marks?', '(?:lose|get|gain|give|award|full|extra|easy|more|most|your) marks',
  '(?:your|final|passing|overall|module|course) grades?',
  // important：老师在强调才算；"an important assumption is ..." 不算
  '(?:very|really|super|extremely|most|particularly|especially|so) important',
  "(?:this|that|it|which)(?: is|'s|’s) (?:also |quite |again )?important",
  '(?:these|those|they) are (?:also |quite |all )?important',
  'important (?:to (?:remember|note|know|understand|learn)|point|thing|for (?:the|your) (?:exam|test|assessment|assignment))',
  'remember (?:this|that)', 'make sure (?:you|to|that you)', "don['’]?t forget", 'key point',
  'will be (?:tested|examined|asked)', 'must know', 'pay attention',
].join('|') + ')\\b', 'i');

const PACE = {
  fast:     { min: 1, hold: 0,    max: 3, gap: 0,    ctx: 4, lean: false },
  balanced: { min: 2, hold: 4500, max: 4, gap: 1200, ctx: 3, lean: true },
  saver:    { min: 3, hold: 8000, max: 6, gap: 3000, ctx: 2, lean: true },
};

class LiveSession {
  constructor({ course, onUpdate, onInterim, onStatus, onError, onLevel, onQuiet, resume }) {
    Object.assign(this, { course, onUpdate, onInterim, onStatus, onError, onLevel, onQuiet, resume });
    this.segments = [];
    this.originalOnly = liveEnglishOnly();
    // 录音开始时已开启的限制保持到本次结束。中途新开启的限制还会在发送前再次检查。
    this.blockDeepSeek = Settings.load().blockClassDeepSeek === true;
    this.pace = Settings.load().translatePace || 'balanced';
    this.inFlight = 0;
    this.glossary = {};
    this.buffer = ''; this.bufferStart = null; this.flushTimer = null;
    this.translating = false; this.tq = [];
    this.audioChunks = []; this.audioIdx = 0; this.saveTimer = null;
    this.pendingWrites = new Set();
    this.vocab = [];
    this.correct = speechCorrector(course?.speechRules);
  }
  async start() {
    const s = Settings.load();
    if (!s.geminiKey) throw new Error('还没填 Gemini API key，先去「设置」填。');
    // 课程词汇：从这门课已导入的课件里挑
    if (this.course || this.lessonTerms?.length) {
      const files = this.course ? await DB.byIndex('files', 'courseId', this.course.id) : [];
      const hints = recognitionTerms(this.course || {}, files, this.focusFileId, this.lessonTerms);
      this.vocab = hints.vocab;
      this.seedGlossary = hints.glossary;
    }
    this.mode = this.mode || s.liveMode || 'SMART';
    // 同一门课同一天录第二段时，标题带上时间，列表里一眼能分清
    const hm = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
    const today = new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' });
    this.record = {
      id: DB.uid('s_'), courseId: this.course ? this.course.id : null,
      title: `${today} ${hm} 课堂录音`,
      transcriptionMode:this.mode, startedAt: Date.now(), duration: 0, segments: [], highlights: [], confused: [], glossary: {}, hasAudio: s.saveAudio, audioSource: audioSource(),
    };
    if (this.seedGlossary) Object.assign(this.glossary, this.seedGlossary);
    // 录音和回放共用 16 kHz 的采样时间轴。切后台、授权等待和麦克风重连不产生音频。
    this.previousSamples = 0;
    this.newSamples = 0;
    // 接着上一段录：同一条录音记录，时间轴从上次结束的地方往后走，录音文件按顺序接在后面（不再分成新的一段）
    if (this.resume && this.resume.id) {
      const r = this.resume;
      this.segments = (r.segments || []).map(x => Object.assign({}, x));
      this.record = Object.assign({}, r, { audioSource: audioSource(), transcriptionMode:this.mode, segments: r.segments || [], highlights: r.highlights || [], confused: r.confused || [], glossary: r.glossary || {}, hasAudio: r.hasAudio || s.saveAudio, resumedAt: (r.resumedAt || []).concat(Date.now()), endedAt: 0 });
      Object.assign(this.glossary, r.glossary || {});
      const prev = Math.max(r.duration || 0, ...this.segments.map(g => g.t || 0));
      this.previousSamples = Math.round(prev * 16000);
      // 续录时保留补翻能力，尤其不能把上次未写完的流式译文当成定稿。
      for (const g of this.segments) {
        if (!g.status || g.status === 'done' || g.status === 'failed') continue;
        g.zh = '';
        if (this.originalOnly) g.status = 'failed';
        else { g.status = 'pending'; g.queuedAt = 0; this.tq.push(g); }
      }
      this.record.segments = this.segments.map(g => ({...g}));
      // 读不到旧块时不能从 0 开始写，否则会覆盖开头的音频。
      if (s.saveAudio) {
        const chunks = await DB.byIndex('audio', 'sessionId', r.id);
        this.audioIdx = chunks.reduce((m, a) => Math.max(m, (a.idx || 0) + 1), 0);
        if (chunks.length) this.previousSamples = chunks.reduce((sum, a) => sum + a.blob.size / 2, 0);
      }
    }
    this.transcriber = new LiveTranscriber({
      vocab: this.vocab, mode: this.mode,
      onBoundary: () => this.flushBuffer(),
      onRetract: () => this.dropTurn(),
      onInterim: t => this.onDraft(t),
      onFinal: t => this.onFinalText(t),
      onStatus: st => { this.report(st, true); if (st === 'live') { try { this.netBack(); } catch (e) {} } },
      onError: (m, kind) => this.onError && this.onError(m, kind),
      onGap: secs => { this.flushBuffer(); this.markGap(secs); },
    });
    const onChunk = (pcm, rms) => {
      if (this.stopped) return;
      this.newSamples += pcm.length;
      if (s.saveAudio) { this.audioChunks.push(pcm); if (this.audioChunks.length >= 600) this.flushAudio(); }
      this.transcriber.sendAudio(pcm);
      this.onLevel && this.onLevel(rms);
      if (rms > 0.02) this.loudNoText = (this.loudNoText || 0) + 1;   // 明显有人在说话、却一直没出字的时长（每块 0.1 秒）
      // 声音够响就算「在说话」，用来判断老师有没有停顿（只录英文时按停顿断句）
      if (rms > 0.008) { this.lastLoudAt = Date.now(); this.heard(); }
    };
    // 麦克风中途断了：自动重新打开一次（会用系统当前的输入设备），打不开就明说
    const onLost = async which => {
      if (this.stopped || this.reopening) return;
      this.reopening = true;
      this.voiceDeviceChange?.();
      this.onError && this.onError(which === 'system' ? '电脑声音采集断开了，正在重新打开…' : '麦克风断开了（耳机没电 / 拔掉了？），正在重新打开…');
      try { this.capture.stop(); } catch (e) {}
      await new Promise(r => setTimeout(r, 800));
      try {
        if (this.stopped) return;
        const cap = new AudioCapture(onChunk, onLost);
        await cap.start();
        if (this.stopped) { cap.stop(); return; }
        this.capture = cap; this.record.audioSource = cap.source;
        this.onError && this.onError((which === 'system' ? '电脑声音' : '麦克风') + '重新接上了，继续录。中间断开的那几秒没有录到。');
      } catch (e) {
        this.onError && this.onError((which === 'system' ? '电脑声音' : '麦克风') + '断开后重新打不开：' + (e.message || e) + '。现在没有在录音，请停止后再重新开始。');
        // 从这里起已经没有在收音。转写连接还活着，它以后每次重连、换线成功都会报「实时转写中」，不能让它把状态盖回绿色
        this.captureDead = true; this.report('error', true);
      } finally { this.reopening = false; }
    };
    this.capture = new AudioCapture(onChunk, onLost);
    await this.capture.start();
    this.record.audioSource = this.capture.source || this.record.audioSource;
    try {
      await this.writeRecord();
    } catch (e) {
      this.stopped = true; this.capture.stop();
      throw new Error('无法保存录音，请检查本机剩余空间后重试');
    }
    this.transcriber.start();
    try { this.wake = await navigator.wakeLock?.request('screen'); } catch (e) { /* 不支持就算了 */ }
    // 切走再回来：屏幕常亮会被系统收回，音频也可能被暂停，回来时都补上（iPad 上最常见）
    // 切到后台 / 页面要关掉时：还有没存的转写（等着 1.5 秒后存的那次）就马上存，免得被系统挂起或关窗时丢掉最后几句
    this._flush = () => {
      if (this.closed) return;
      const hasAudio = this.audioChunks.length > 0;
      if (hasAudio) this.flushAudio();
      if (!this.saveTimer && !hasAudio) return;
      clearTimeout(this.saveTimer); this.saveTimer = null;
      this.save().catch(() => {});   // 尽力而为；真存不进去，下一次定时存盘会照常提示
    };
    this._vis = async () => {
      if (document.visibilityState === 'hidden') { this._flush(); return; }
      if (this.stopped || document.visibilityState !== 'visible') return;
      this.capture && this.capture.wake();
      try { this.wake = await navigator.wakeLock?.request('screen'); } catch (e) {}
    };
    document.addEventListener('visibilitychange', this._vis);
    window.addEventListener('pagehide', this._flush);
    this.lastTextAt = Date.now(); this.loudNoText = 0; this.lastKickAt = 0;
    this.watchQuiet();
    this.lastLoudAt = Date.now();
    if (this.tq.length) this.pump();
  }
  elapsed() { return Math.round(((this.previousSamples || 0) + (this.newSamples || 0)) / 16000); }
  /* 把状态报给界面。link = 这是转写连接自己的状态（要记下来，页面重画时用）。
     麦克风断开后重开失败（captureDead）时一律报「已停止」：那以后连接状态再变也不算数。 */
  report(st, link) {
    if (this.captureDead) st = 'error';
    if (link) this.connectionStatus = st;
    this.onStatus?.(st);
  }
  /* 转写连接刚接上 = 网回来了：翻译也马上接着干，不等各家歇满 20 秒。
     只在之前真的断过时才做，15 秒最多一次；网其实没好的话，句子照旧回队列。 */
  netBack() {
    if (!LIVE_FLAGS.netBack || this.stopped || this.closed || this.originalOnly) return;
    const now = Date.now();
    if (!this.netDown && !this.netHeld && !this.segments.slice(-40).some(g => g.netFailed && g.status === 'failed')) return;
    if (now - (this.netBackAt || 0) < 15000) return;
    this.netBackAt = now; this.netHeld = false;
    AI.netBack?.();
    this.gap = 0; this.lastCall = null;
    for (const g of this.tq) g.netTries = 0;
    // 断网时试满三次、判成「没翻成」的：3 分钟以内的放回队首，按原来的先后，每句最多自动放回两次
    const again = this.segments.filter(g => g.netFailed && g.status === 'failed' && now - g.netFailed < 180000 && (g.netBacks || 0) < 2);
    for (const g of again) { g.netBacks = (g.netBacks || 0) + 1; g.netFailed = 0; g.netTries = 0; g.status = 'pending'; g.error = ''; }
    if (again.length) { this.tq.unshift(...again); this.emit(); }
    this.pump();
  }
  /* 静音看门狗（借鉴 Otter 的 NO_SPEECH 计时）：
     下课了忘了点停止、或者麦克风被系统静音，会一直录下去——两个半小时的空录音很常见。
     这里不自动停（自动停了万一只是老师在看视频就更糟），只到点提醒一次，人来决定。 */
  watchQuiet() {
    this.lastVoiceAt = Date.now();
    this.quietWarned = false;
    this.quietSnoozeUntil = 0;
    clearInterval(this.quietTimer);
    this.quietTimer = setInterval(() => {
      if (this.stopped) return;
      // 连接假死：数据发不出去越积越多，或者明明一直有人说话（累计 30 秒以上）却 1 分钟没出一个字 → 换一条连接。发送堵塞最多每 30 秒换一次，无字检测最多每 3 分钟换一次。
      const tr = this.transcriber;
      if (tr && tr.dead()) { tr.kick(); return; }
      const since = Date.now() - this.lastKickAt;
      if (tr && ((since > 30000 && tr.stalled()) ||
          (since > 180000 && tr.ready() && this.loudNoText >= 300 && Date.now() - this.lastTextAt > 60000))) {
        this.lastKickAt = Date.now(); this.loudNoText = 0; tr.kick();
      }
      if (Date.now() < this.quietSnoozeUntil) return;
      const mins = Math.floor((Date.now() - this.lastVoiceAt) / 60000);
      if (mins >= 10 && !this.quietWarned) {
        this.quietWarned = true;
        this.onQuiet && this.onQuiet(mins);
      }
    }, 5000);
  }
  heard() { this.lastVoiceAt = Date.now(); this.quietWarned = false; }

  /* ---------- 只录英文时的自然断句 ----------
     以前为了尽快翻译，草稿攒到十几个词就急着切，切口经常落在词组中间（"because the" / "which is"）。
     现在录音只用来整理笔记，不需要抢时间，所以改成按「说话人真的停了」来断：
       · 音量掉下去 0.7 秒 = 老师停顿 → 在停顿处（优先逗号后）收一句
       · 定稿（Gemini 在停顿后给的 final）自带标点 → 直接在 . ? ! 处切
       · 一直不停口：讲满 14 秒、攒够 26 个词才在逗号处切一段，不硬切
     翻译模式（关掉「只录英文」）还是走原来的快速切分。 */
  // 有待断句的原文才预约一次。说话时按最新音量推迟，不再整节课每 200ms 唤醒。
  watchSegments() {
    if (this.segTimer || this.stopped || !this.turn || !this.originalOnly) return;
    const delay = Math.max(0, (this.lastLoudAt || Date.now()) + 700 - Date.now());
    this.segTimer = setTimeout(() => {
      this.segTimer = null;
      if (!this.turn || this.stopped) return;
      const pending = splitWords(this.turn.text).length - this.turn.committed;
      if (pending < 3) return;
      if (Date.now() - (this.lastLoudAt || 0) >= 700) {
        this.cutNatural('pause'); this.showDraft(); return;
      }
      if (pending >= 26 && Date.now() - this.turn.startAt >= 14000) { this.cutNatural('long'); this.showDraft(); }
      this.watchSegments();
    }, delay);
  }
  /* 定稿里自带标点：按句子切开，碎句并到前一句 */
  commitSentenceWords(words, from) {
    const parts = [];
    let cur = [];
    for (const w of words) {
      cur.push(w);
      if (this.endsSentence(w) && cur.length >= 3) { parts.push(cur); cur = []; }
    }
    if (cur.length) parts.push(cur);
    if (parts.length > 1 && parts[parts.length - 1].length < 4) parts[parts.length - 2] = parts[parts.length - 2].concat(parts.pop());
    // 一次收进来好几句：时间从这一整段的开头依次往后排。以前每句都按「现在」往回推，长句反而排到短句前面
    const end = this.elapsed();
    const base = from ?? Math.max(0,end - Math.round(words.length * 0.35) - 1);
    let done = 0;
    for (const part of parts) {
      this.commitWords(part, Math.min(end,base + Math.round((end-base)*done/words.length)));
      done += part.length;
    }
  }
  cutNatural(reason) {
    if (!this.turn) return;
    const rest = splitWords(this.turn.text).slice(this.turn.committed);
    if (!rest.length) return;
    if (reason === 'force') { this.commitSentenceWords(rest); return; }
    if (rest.length < 3) return;
    let cut = rest.length - 1;
    if (reason === 'pause') {
      // 停顿前最后几个词里挑一个逗号收尾，句子更像人说的。两种情况不在逗号处切、整段一起收：
      // · 最后一个词已经带句号 / 问号：这就是一句完整的话，切了只会把 ", okay?" ", right?" 甩成单独一行
      // · 逗号后面只剩一两个词：留下的小尾巴等定稿来了也是孤零零一行
      if (!this.endsSentence(rest[rest.length - 1])) {
        for (let k = rest.length - 1; k >= Math.max(2, rest.length - 7); k--) if (/[,;:]$/.test(rest[k])) {
          if (rest.length - 1 - k >= 3) cut = k;
          break;
        }
      }
    } else {
      // 讲了很久没停：切在整句中间偏后的逗号处
      cut = Math.min(rest.length - 1, Math.max(8, Math.round(rest.length * .7)));
      for (let k = cut; k >= 6; k--) if (/[,;:]$/.test(rest[k])) { cut = k; break; }
    }
    this.commitWords(rest.slice(0, cut + 1));
  }
  endsSentence(w) {
    return /[.?!。！？]["')\]”’]?$/.test(w) && !/^(?:(?:[a-z]\.){1,4}|mr\.|mrs\.|ms\.|dr\.|prof\.|vs\.|etc\.)$/i.test(w);
  }
  // interim 是反复修订的当前语段。句首听错再改正不能把旧草稿当成上一句定稿。
  onDraft(t) {
    t = (t || '').trim();
    if (!t) return;
    this.heard(); this.lastTextAt = Date.now(); this.loudNoText = 0;
    if (!this.turn) this.turn = {
      text:'', committed:0, first:this.segments.length, startAt:Date.now(), pendingSince:Date.now(),
      at:Math.max(0, this.elapsed()-Math.ceil(splitWords(t).length*0.35))
    };
    if (this.turn.text === t) return;
    this.turn.text = t;
    clearTimeout(this.stableTimer);
    if (this.originalOnly) {
      // 后面已有下一个词时，先显示完整句子，后续定稿仍能修正数字和术语。
      const words = splitWords(t);
      for (let i = this.turn.committed; i < words.length - 1; i++) {
        if (i-this.turn.committed >= 2 && this.endsSentence(words[i])) {
          this.commitWords(words.slice(this.turn.committed,i+1));
        }
      }
      this.showDraft();
      if (words.length - this.turn.committed >= 3) this.watchSegments();
      this.stableTimer = setTimeout(() => { if (this.turn) { this.cutNatural('pause'); this.showDraft(); } }, 950);
      return;
    }
    this.cutSentences(false);
    this.showDraft();
    // 讲者停顿了一会儿：剩下的半句也先翻。只剩两三个词（"So the"）又不是一句话的结尾时先留在草稿里，
    // 多半马上有定稿或下文；再等 1.5 秒还没有才单独收，免得碎片白翻一次、定稿来了又作废重翻。
    const settle = final => {
      if (!this.turn) return;
      const rest = splitWords(this.turn.text).slice(this.turn.committed);
      if (!final && rest.length && rest.length < 3 && !this.endsSentence(rest[rest.length - 1])) { this.stableTimer = setTimeout(() => settle(true), 1500); return; }
      this.cutSentences(true); this.showDraft();
    };
    this.stableTimer = setTimeout(() => settle(false), 800);
  }
  cutSentences(force) {
    const words = splitWords(this.turn.text);
    let rest = words.slice(this.turn.committed);
    while (rest.length) {
      if (force) { this.commitWords(rest); return; }
      let cut = -1, chars = 0;
      for (let i = 0; i < rest.length; i++) {
        chars += rest[i].length + 1;
        const endsSentence = this.endsSentence(rest[i]);
        // 句子结束，后面已经开始说下一句（≥1 个词），而且这句不是太短（太短就和下一句合并）
        if (endsSentence && rest.length - i - 1 >= 1 && chars >= 15) { cut = i; break; }
        // 一直没有句号：太长就在逗号处切
        if (i >= 34 && rest.length - i - 1 >= 3) {
          let j = i; while (j > 12 && !/[,;:]$/.test(rest[j])) j--;
          cut = j > 12 ? j : i; break;
        }
      }
      // 长从句：已经有 10 个词以上、逗号后又说了 2 个词、等了 2.5 秒还没句号，就先在逗号处翻
      if (cut < 0 && Date.now() - this.turn.pendingSince > 2500) {
        for (let k = rest.length - 3; k >= 9; k--) if (/[,;:]$/.test(rest[k])) { cut = k; break; }
      }
      // 老师一直讲没有句号：超过设定秒数就强制翻一次（优先在逗号处切，最后两三个词留着等下文）
      if (cut < 0) {
        const maxWait = (Settings.load().maxWaitSec || 6) * 1000;
        if (rest.length >= 6 && Date.now() - this.turn.pendingSince > maxWait) {
          let j = rest.length - 3; while (j >= 3 && !/[,;:]$/.test(rest[j])) j--;
          cut = j >= 3 ? j : rest.length - 3;
        } else return;
      }
      this.commitWords(rest.slice(0, cut + 1));
      rest = rest.slice(cut + 1);
    }
  }
  commitWords(ws, at) {
    if (!ws.length) return;
    if (this.turn) { this.turn.committed += ws.length; this.turn.pendingSince = Date.now(); }
    const original = ws.join(' ').trim();
    if (!original || !/[\p{L}\p{N}]/u.test(original)) return;
    const text = this.correct(original);
    const lastT = this.segments.length ? this.segments[this.segments.length - 1].t || 0 : 0;   // 时间只往后走，不倒退
    const seg = { id: DB.uid('g_'), t: Math.max(lastT, at != null ? at : this.elapsed() - Math.round(ws.length * 0.35) - 1, 0), en: text, zh: '', status: 'pending', important: EMPHASIS.test(text) };
    if (text !== original) seg.raw = original;
    // 只沿用与本句相符的临时字幕，不能把上一句的意思挪到下一句。
    if (!this.originalOnly && this.draftZh && this.draftFor === text) seg.zhDraft = this.draftZh;
    this.draftVer = (this.draftVer || 0) + 1; this.draftZh = ''; this.draftFor = '';
    // 只录英文：这句直接算完成，不排队翻译、不花任何额度
    // 也要存盘：以前只有翻译完才存，「只录英文」（默认）下整节课的文字都只在内存里，中途闪退 / 刷新就全没了，只有点了「停止」才写进去
    if (this.originalOnly) { seg.status = 'done'; this.segments.push(seg); this.emit(); this.scheduleSave(); return; }
    this.segments.push(seg);
    seg.queuedAt = Date.now();
    if (this.voiceToken) seg.voiceToken = this.voiceToken;
    this.tq.push(seg);
    this.scheduleSave(); // 翻译可能一直没返回，先保存已经听到的原文
    this.emit();
    this.pump();
  }
  // 完整定稿只校正当前连接的当前语段。按顺序匹配已确认前缀，不从末尾倒找重复短语。
  onFinalText(t) {
    t = (t || '').trim();
    if (!t || !/[\p{L}\p{N}]/u.test(t)) return;
    clearTimeout(this.stableTimer); clearTimeout(this.segTimer); this.segTimer = null;
    this.heard(); this.lastTextAt = Date.now(); this.loudNoText = 0;
    const words = splitWords(t), turn = this.turn;
    this.turn = null;
    let first = turn?.first ?? this.segments.length, start = 0;
    // 原文相符的整句保留原来 ID、翻译和时间，不重复请求翻译。
    while (first < this.segments.length) {
      const row = this.segments[first], raw = row.raw || row.en;
      const n = splitWords(raw).length;
      const piece = words.slice(start,start+n).join(' ');
      if (raw !== piece) {
        // 只差字母大小写和词尾标点时直接校正，避免再次翻译。草稿常常少逗号，定稿补上后不该整段作废重翻。
        // 只放过词尾的逗号、分号、冒号和整句最后的句号：1.5、1,000、-5 里的符号还在，数字变了照样重翻；
        // 句子中间多出句号、问号说明断句变了，也照样重翻。
        const compare = str => str.toLowerCase().replace(/[,，;；:：]+(?=\s|$)/gu,'').replace(/[.!?。？！]+$/u,'');
        if (!piece || compare(raw) !== compare(piece)) break;
        row.en = this.correct(piece);
        row.raw = row.en === piece ? undefined : piece;
        this.emit(first); this.scheduleSave();
      }
      start += n; first++;
    }
    const replaced = this.segments.splice(first);
    if (replaced.length) {
      const old = new Set(replaced);
      this.tq = this.tq.filter(g => !old.has(g));
      for (const g of replaced) g.superseded = true;
    }
    const rest = words.slice(start);
    const at = replaced[0]?.t ?? (start ? undefined : turn?.at);
    this.commitSentenceWords(rest,at);
    if (replaced.length) {
      for (let i=0; i<replaced.length; i++) {
        const seg = this.segments[Math.min(first+i,this.segments.length-1)];
        if (seg && this.segments.length > turn.first) {
          if (replaced[i].starred) seg.starred = true;
          if (replaced[i].confused) seg.confused = true;
        }
      }
      this.emit(first); this.scheduleSave();
    }
    if (turn && this.voiceToken) {
      for (let i = turn.first; i < this.segments.length; i++) this.speakFinal(this.segments[i]);
    }
    this.showDraft();
    this.wakeBatch?.();   // 这一段说完了：让等着凑批的翻译重新算一下还要等多久
  }
  stopVoice() {
    if (this.voiceDeviceChange) {
      navigator.mediaDevices?.removeEventListener?.('devicechange',this.voiceDeviceChange);
      this.voiceDeviceChange = null;
    }
    if (this.voiceToken) { this.voiceToken = null; Interpreter.stop(); }
  }
  speakFinal(seg) {
    if (!this.voiceToken || seg.voiceToken !== this.voiceToken || !seg.zh || seg.status !== 'done' || seg.superseded || this.stopped) return;
    delete seg.voiceToken;
    if (Date.now() - seg.queuedAt < 20000) Interpreter.speak(seg.zh);
  }
  recent(limit) {
    const out = [];
    for (let i = this.segments.length - 1; i >= 0 && out.length < limit; i--) {
      const {en,zh,status,gap} = this.segments[i];
      if (gap) break;
      if (status === 'done' && zh) out.unshift({en,zh});
    }
    return out;
  }
  /* 草稿字幕：还没说完的这半句，英文实时显示，中文大约每秒更新一次（灰色），整句定下来后换成正式翻译 */
  showDraft() {
    const en = this.turn ? this.correct(splitWords(this.turn.text).slice(this.turn.committed).join(' ')) : '';
    if (en !== this.draftEn) {
      this.draftEn = en;
      if (!en || (this.draftFor && !en.startsWith(this.draftFor))) {
        this.draftZh = ''; this.draftFor = ''; this.draftVer = (this.draftVer || 0) + 1;
      }
    }
    this.paintDraft();
    this.kickDraft();
  }
  paintDraft() { this.onInterim && this.onInterim({ en: this.draftEn || '', zh: this.draftZh || '' }); }
  draftOn() {
    if (this.originalOnly || this.pace === 'saver' || (typeof document !== 'undefined' && document.hidden)) return false;
    const s = Settings.load(), mode = s.draftMode || 'free';
    if (mode === 'off') return false;
    if (mode === 'free') return AI.localReady();
    return !this.blockDeepSeek && !s.blockClassDeepSeek && !!s.deepseekKey;
  }
  async kickDraft() {
    if (!this.draftOn() || this.draftBusy || this.stopped) return;
    const en = this.draftEn;
    if (!en || splitWords(en).length < 3 || en === this.draftFor) return;
    const gap = (Settings.load().draftMode || 'free') === 'free' ? 300 : 900;
    const wait = (this.draftLast || 0) + gap - Date.now();
    if (wait > 0) { clearTimeout(this.draftTimer); this.draftTimer = setTimeout(() => this.kickDraft(), wait); return; }
    this.draftBusy = true; this.draftLast = Date.now(); this.draftFor = en;
    const ver = this.draftVer = (this.draftVer || 0) + 1;
    try {
      const ctx = this.recent(2);
      const full = await AI.translateDraft({
        classroom:true, blockDeepSeek:this.blockDeepSeek,
        text: en, context: ctx, glossary: this.glossary, courseName: this.course?.name,
        // 新草稿还没比旧的长时先不换，避免字幕“缩回去再长出来”地闪
        onPartial: zh => { if (ver === this.draftVer && zh.length >= (this.draftZh || '').length) { this.draftZh = zh; this.paintDraft(); } },
      });
      if (ver === this.draftVer && full) { this.draftZh = full; this.paintDraft(); }
    } catch (e) { /* 草稿翻译失败不影响正式翻译 */ }
    this.draftBusy = false;
    if (this.draftEn && this.draftEn !== this.draftFor) this.kickDraft();
  }
  flushBuffer() {
    // 停止录音时：草稿里剩下的也收掉
    clearTimeout(this.stableTimer);
    if (!this.turn) return;
    this.onFinalText(this.turn.text);
    if (this.turn) { this.turn = null; this.showDraft(); }
  }
  // 新句子和停止录音都能提前唤醒组批。API 限流的硬间隔则不能提前跳过。
  waitBatch(ms) {
    return new Promise(resolve => {
      const timer = setTimeout(() => this.wakeBatch?.(), ms);
      this.wakeBatch = () => { clearTimeout(timer); this.wakeBatch = null; resolve(); };
    });
  }
  async pump() {
    if (this.translating) { this.wakeBatch?.(); return; }
    if (!this.tq.length) return;
    this.translating = true;
    // 界面回调之类的地方万一抛错，也要把「正在翻译」的标记放下来，否则后面整节课都不再翻译。
    // 已经取出来还没翻完的那批标成「没翻成」（界面上才有重试按钮），队列里还有句子就过一秒接着翻
    let crashed = false;
    try { await this.pumpLoop(); }
    catch (e) {
      crashed = true;
      try { console.error('[听课本] 翻译循环出错', e); } catch (x) {}
      for (const g of this.flying || []) if (g.status === 'translating' || g.status === 'streaming') { g.zh = ''; g.status = 'failed'; g.error = '翻译中断了，可以点重试'; }
      this.inFlight = 0;
    } finally { this.translating = false; this.flying = null; }
    // 循环退出到这里之间又有句子进了队列（那时「正在翻译」还没放下，对方的 pump 被挡了回去）：接着翻
    if (this.tq.length && !this.closed) { if (crashed) setTimeout(() => this.pump(), 1000); else this.pump(); }
  }
  async pumpLoop() {
    // 让同一拍里一起定下来的几句先都进队列，再组批：一次定稿出三句时发一次请求，不拆成 1 句 + 2 句
    await null;
    // 组批等待、上下文和速率限制见 PACE。
    const P = PACE[this.pace] || PACE.balanced;
    const minGap = P.gap;
    if (this.gap == null || this.gap < minGap) this.gap = minGap;
    while (this.tq.length && !this.closed) {
      if (this.stopped && (this.rateLimited || this.netDown)) {   // 停止录音时还在限流 / 连不上：不再等，剩下的课后在回看页补翻
        for (const g of this.tq.splice(0)) g.status = 'failed';
        break;
      }
      const wait = this.lastCall == null ? 0 : this.lastCall + this.gap - Date.now();
      if (wait > 0) { await this.waitBatch(wait); continue; }
      if (this.closed || !this.tq.length) break; // 停止时可能已清空待翻译队列
      // 句子还不够一批、也没等太久：再等等，让后面的句子一起翻（停止录音时不等）
      // 老师停下来了（后面没有正在说的半句）：这句等不到「下一句一起翻」，最多再等 1.5 秒就发，不干等满 4.5 秒
      const age = Date.now() - (this.tq[0].queuedAt || 0);
      // 「均衡」：免费额度还宽裕就不等第二句，一句一翻；快用完了自动改回两句一起翻
      const easy = this.pace === 'balanced' && LIVE_FLAGS.easyPace && AI.roomy?.();
      const hold = easy ? 0 : this.pace !== 'saver' && this.speakerPaused() ? Math.min(P.hold, 1500) : P.hold;
      if (!this.stopped && this.tq.length < P.min && age < hold) { await this.waitBatch(hold - age); continue; }
      // 卡了一阵之后队列里积了很多句：一批多带几句，少跑几轮就能追上。
      // 多带的部分按英文总词数封顶（约 120 词）：句子太长时译文会被截断，后面几句就直接算没翻成
      let take = Math.min(P.max, this.tq.length);
      if (this.tq.length > P.max) {
        let words = 0;
        for (let i = 0; i < take; i++) words += splitWords(this.tq[i].en).length;
        const cap = Math.min(8, P.max * 2);
        while (take < cap && take < this.tq.length && (words += splitWords(this.tq[take].en).length) <= 120) take++;
      }
      const batch = this.flying = this.tq.splice(0, take);
      this.inFlight = batch.length;
      const originals = batch.map(g => g.en);
      batch.forEach(s => { s.status = 'translating'; });
      this.emit();
      const done = this.recent(P.ctx);
      this.lastCall = Date.now();
      let lastPaint = 0;
      try {
        const r = await AI.translateBatch({
          classroom:true, blockDeepSeek:this.blockDeepSeek, hedge:true,
          items: batch.map((s, i) => ({ id: 's' + i, en: s.en })),
          context: done, glossary: this.glossary, courseName: this.course?.name, vocab: this.vocab, lean: P.lean,
          // 流式：中文一边出来一边显示
          onPartial: zh => {
            if (this.closed) return;
            // 翻到一半换了一家，新的从头写起：屏上的字先留着，等新的不比它短、或者这一句已经写完（后面一句开始了）才换，字幕不会缩回去再长出来
            const fresh = i => !LIVE_FLAGS.hedge || zh['s' + i].length >= (batch[i].zh || '').length || batch.some((_, j) => j > i && zh['s' + j]);
            batch.forEach((seg, i) => { if (!seg.superseded && zh['s' + i] && fresh(i)) { seg.zh = zh['s' + i]; seg.status = 'streaming'; } });
            if (Date.now() - lastPaint > 120) { lastPaint = Date.now(); this.emit(); }
          },
        });
        const byId = {};
        (r.items || []).forEach(it => { byId[String(it.id).replace(/[<>]/g, '')] = it; });
        batch.forEach((seg, i) => {
          const it = byId['s' + i];
          if (seg.superseded) return;
          if (!it?.zh?.trim()) { seg.zh = ''; seg.status = 'failed'; seg.error = '这一句没有返回翻译'; return; }
          seg.zh = (it.zh || '').trim();
          // 逐字模式保留识别定稿。用户配置的替换也不能被翻译模型的建议改回去。
          if (this.mode !== 'VERBATIM' && originals[i] === seg.en && !seg.raw && it.en_fixed?.trim() && it.en_fixed.trim() !== seg.en) {
            seg.raw = seg.en; seg.en = this.correct(it.en_fixed.trim());
          }
          seg.important = seg.important || !!it.important;
          seg.by = r.provider;
          this.lastProvider = r.provider;
          seg.status = 'done';
          this.lastTranslationMs = Date.now() - this.lastCall;
          // 草稿里的句子先出字幕，等转写定稿核对数字、术语后才播音。
          if (!this.turn || (seg.voiceToken && this.segments.indexOf(seg) < this.turn.first)) this.speakFinal(seg);
        });
        (r.terms || []).forEach(t => { if (t.en && t.zh && !this.glossary[t.en]) this.glossary[t.en] = t.zh; });
        this.netHeld = false;
        if (this.rateLimited || this.netDown) { this.rateLimited = this.netDown = false; this.report(this.connectionStatus || 'live'); }
        // 限流过去了就尽快回到正常节奏。以前成功一次只降一成，歇过 60 秒要七八分钟才追平；
        // 模型池自己已经按每家的次数和冷却限速，这里不需要再慢慢恢复。
        this.gap = this.gap > 3000 ? 3000 : Math.max(minGap, this.gap < 400 ? 0 : this.gap * 0.5);
      } catch (e) {
        batch.forEach(g => { g.zh = ''; });
        if (e.offline) this.netHeld = true;   // 状态码是 429，其实是断网：网回来时要接着翻（见 netBack）
        const cut = !e.status && !e.invalidTranslation && (e.timeout || /^(TypeError|AbortError|TimeoutError)$/.test(e.name || '')), byNet = cut || e.offline;
        if (e.status === 429 && !this.closed && !this.stopped) {
          this.rateLimited = true;
          // 额度到了：放慢节奏，把这批放回队列稍后再翻
          this.gap = Math.min(Math.max(this.gap, 3000) * 2, 60000);
          batch.forEach(s => { s.status = 'pending'; });
          const retry = batch.filter(g => !g.superseded);
          this.tq.unshift(...retry);
          this.report(e.offline ? 'offline' : 'slow');   // offline：不是限流，是刚才每一家都连不上、现在都在歇（见 ai.js）
          if (this.gap >= 60000) {
            batch.forEach(s => { s.status = 'failed'; s.error = e.message; if (byNet) s.netFailed = Date.now(); });
            this.tq.splice(0, retry.length);
            this.onError && this.onError('翻译服务暂时受限。原文仍在记录，停止后可在回看页补翻。');
          }
        } else if (cut && !this.closed && !this.stopped && batch.every(g => (g.netTries || 0) < 2)) {
          // 连不上（断网、超时）：不是这几句的问题。放回队列过几秒再试，同一句最多试 3 次。
          // 网「卡住」时 ai.js 抛的是带 timeout 记号的超时错误（名字不是 AbortError），也算在这里；
          // 「翻译数据不完整」「没有返回内容」同样没有状态码，但不是网络的事，不反复试
          // 以前断网那一刻手上的这一批直接判「翻译失败」，网好了也没人再试，只能课后一句句点重试
          this.netDown = true;
          this.gap = Math.max(this.gap, 3000);
          batch.forEach(g => { g.status = 'pending'; g.netTries = (g.netTries || 0) + 1; });
          this.tq.unshift(...batch.filter(g => !g.superseded));
          this.report('offline');
        } else {
          batch.forEach(s => { s.status = 'failed'; s.error = e.message; if (byNet) s.netFailed = Date.now(); });
          if (e.status === 401 || e.status === 403) this.onError && this.onError(e.message);
        }
      }
      this.inFlight = 0;
      if (this.closed) await this.patchSaved(batch, originals);
      else { this.emit(); this.scheduleSave(); }
    }
  }
  /* 当前这一段草稿整条作废（识别服务念的是词表，不是老师的话）：草稿清掉，从它收出来的句子也撤回 */
  dropTurn() {
    clearTimeout(this.stableTimer); clearTimeout(this.segTimer); this.segTimer = null;
    const turn = this.turn;
    if (!turn) return;
    this.turn = null;
    const gone = this.segments.splice(turn.first);
    if (gone.length) {
      const old = new Set(gone);
      this.tq = this.tq.filter(g => !old.has(g));
      for (const g of gone) g.superseded = true;
      this.emit(turn.first); this.scheduleSave();
    }
    this.showDraft();
  }
  /* 现在没有正在说的半句话（草稿里的词都已经定成句子）= 老师停顿了 */
  speakerPaused() { return !this.turn || splitWords(this.turn.text).length <= this.turn.committed; }
  /* 已经收尾以后才翻完的句子：读库里最新的那条，只改这几句（不动标题、分段等后来改过的东西） */
  async patchSaved(batch, originals) {
    try {
      await this.finalWrite;
      await DB.patch('sessions', this.record.id, rec => {
        let changed = false;
        batch.forEach((g, i) => {
          const x = (rec.segments || []).find(y => y.id === g.id);
          if (!x || x.status === 'done' || x.en !== originals[i]) return;
          Object.assign(x, { en: g.en, zh: g.zh, raw: g.raw, important: x.important || g.important, by: g.by, status: g.status });
          changed = true;
        });
        return changed;
      });
    } catch (e) {}
  }
  async retry(segId) {
    const seg = this.segments.find(s => s.id === segId);
    if (!seg || seg.status !== 'failed' || this.stopped) return;
    if (this.originalOnly) { this.onError?.('当前仅听写，停止录音后可在回看页补翻。'); return; }
    seg.status = 'pending'; seg.queuedAt = 0; this.tq.push(seg); this.emit(); this.pump();
  }
  /* 没听懂：记下时间和前后几句，课后让 AI 用中文重讲 */
  confused() {
    const t = this.elapsed();
    let first = this.segments.length;
    while (first && this.segments[first-1].t >= t-45) first--;
    const near = this.segments.slice(first).map(g => g.en).join(' ') + (this.draftEn ? ' ' + this.draftEn : '');
    (this.record.confused = this.record.confused || []).push({ t, near: near.slice(-1200) });
    const last = this.segments[this.segments.length - 1]; if (last) last.confused = true;
    this.emit(); this.scheduleSave();
    return t;
  }
  mark() {
    const t = this.elapsed();
    const last = this.segments[this.segments.length - 1];
    this.record.highlights.push({ t, near: last ? last.en : '' });
    if (last) last.starred = true;
    this.emit(); this.scheduleSave();
    return t;
  }
  /* 断网太久、有一段声音没能转写：在转写里留一行记号。问 AI、整理笔记读的都是文字，
     不留记号的话，这几分钟对 AI 来说就像不存在，也没人知道该回去听录音。 */
  markGap(secs) {   // 注意：this.gap 是翻译节流用的毫秒数，别重名
    if (!(secs > 0)) return;
    const audio = this.record?.hasAudio && !this.audioWarned;
    const human = secs < 90 ? secs + ' 秒' : Math.round(secs / 60) + ' 分钟';
    const lastT = this.segments.length ? this.segments[this.segments.length - 1].t || 0 : 0;
    const remaining = this.stopped ? 0 : 60;
    this.segments.push({ id: DB.uid('g_'), t: Math.max(lastT, this.elapsed() - remaining - secs, 0), gap: true, gapSecs: secs, status: 'done',
      en: `[About ${human} here were not transcribed because the network was down. ${audio ? 'Check the local recording.' : 'Audio may be unavailable.'}]`,
      zh: `（这里大约 ${human}因为断网没有转写出文字，${audio ? '请回听本机录音' : '音频可能不可用'}）` });
    this.emit(); this.scheduleSave();
  }
  emit(fromIndex) { this.onUpdate && this.onUpdate(this.segments, fromIndex); }
  scheduleSave() {
    // 已经排了一次就不往后推：老师一直讲的时候每几秒都有新句子，一直往后推就一直存不上
    if (this.saveTimer || this.closed) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.save().catch(e => { if (!this.saveWarned) { this.saveWarned = true; this.onError && this.onError('转写内容存不进本机：' + (e.message || e) + '。可能是存储空间满了，先别关这一页。'); } }); }, 1500);
  }
  async write(store, value) {
    const p = DB.put(store, value);
    this.pendingWrites.add(p);
    try { await p; } finally { this.pendingWrites.delete(p); }
  }
  /* 把内存里这条录音记录写进库。
     录音（尤其是「接着录」）期间，别处可能刚往同一条记录上写了东西：课后速览、问这段录音的聊天记录、话题分段、「老师交代的事」的勾选和截止日期（todoEdits）。
     这些字段不归录音管，内存里这份是开始录音时读到的旧样子，整条写回去就把它们盖掉了。
     所以在同一个事务里先读库里最新的，把这几样带上再写。 */
  async writeRecord() {
    const rec = this.record;
    const p = (async () => {
      let saved = null;
      if (typeof DB.patch === 'function') saved = await DB.patch('sessions', rec.id, cur => {
        for (const k of ['brief', 'chat', 'topics', 'todoEdits']) if (cur[k] !== undefined) rec[k] = cur[k];
        // 「没听懂」课上生成的中文要点（catchup）可能是录音收尾以后才补进库的，接着录时内存里那份没有它：同一个位置（第几次、几分几秒都对得上）的带过来
        (rec.confused || []).forEach((c, i) => { const old = (cur.confused || [])[i]; if (c && !c.catchup && old && old.t === c.t && old.catchup) c.catchup = old.catchup; });
        for (const k of Object.keys(cur)) delete cur[k];
        Object.assign(cur, rec);
      });
      if (!saved) await DB.put('sessions', rec);   // 库里还没有这条（刚开始录）
    })();
    this.pendingWrites.add(p);
    try { await p; } finally { this.pendingWrites.delete(p); }
  }
  async save() {
    // fix / fixTried：课后用录音补转留下的记号，接着录时不能丢
    this.record.segments = this.segments.map(({ id, t, en, zh, raw, important, starred, confused, gap, gapSecs, fix, fixTried, by, status }) => ({ id, t, en, zh, raw, important, starred, confused, gap, gapSecs, fix, fixTried, by, status }));
    this.record.glossary = this.glossary;
    this.record.duration = this.endSec != null ? this.endSec : this.elapsed();
    await this.writeRecord();
  }
  async flushAudio() {
    if (!this.audioChunks.length) return;
    const blob = new Blob(this.audioChunks, { type: 'application/octet-stream' });
    this.audioChunks = [];
    const idx = this.audioIdx++;   // 先占号：两次 flush 挨得很近时不会抢到同一个序号
    try { await this.write('audio', { id: this.record.id + '_' + String(idx).padStart(4, '0'), sessionId: this.record.id, idx, blob }); }
    catch (e) { if (!this.audioWarned) { this.audioWarned = true; this.onError && this.onError('录音音频存不进本机（' + (e.message || e) + '），可能是存储空间满了。文字转写还在继续。'); } }
  }
  stop() {
    // 收尾时从工作台切到录音页再次点停止，共用一次收尾和计费。
    if (!this.stopPromise) this.stopPromise = this.finish();
    return this.stopPromise;
  }
  async finish() {
    this.stopped = true; clearTimeout(this.draftTimer); clearInterval(this.quietTimer); clearTimeout(this.segTimer);
    this.stopVoice();
    this.wakeBatch?.();
    clearTimeout(this.saveTimer); this.saveTimer = null;
    this.capture && this.capture.stop();
    this.endSec = this.elapsed();   // 时长在停止采集这一刻定下来。以前等转写、等翻译收尾的那二十几秒也算进时长，接着录时时间轴就往后错
    this.record.endedAt = Date.now();
    // 先提交剩余音频和当前文字。转写、翻译收尾最长要等二十多秒，期间用户可能已经锁屏。
    this.flushAudio();
    this.save().catch(() => {}); // 最终保存还会重试并报告错误
    await (this.transcriber && this.transcriber.stop());
    this.flushBuffer();
    // 停的时候正好断着网：最后那段没送出去的声音不会有文字，留个记号
    if (this.transcriber && this.transcriber.unsentSec() > 0) this.markGap(this.transcriber.unsentSec());
    this.pump();
    // 等翻译队列跑完（最多 20 秒）
    const until = Date.now() + 20000;
    while ((this.translating || this.tq.length) && Date.now() < until) await new Promise(r => setTimeout(r, 300));
    // 20 秒还没翻完的句子不再在后台接着翻（录音回看页有「补翻」）。以前翻译循环停了以后还一直跑，
    // 每翻完一批就把内存里这份旧记录整条写回去：时长越写越长，你在回看页改的标题、转写也会被盖掉。
    this.tq.length = 0;
    this.wakeBatch?.();
    // 正在等待翻译的半截文字不能在回看页伪装成最终译文。稍后返回仍可安全补写。
    for (const g of this.segments) if (g.status && g.status !== 'done' && g.status !== 'failed') {
      g.status = 'failed'; g.zh = '';
    }
    if (this._vis) document.removeEventListener('visibilitychange', this._vis);
    if (this._flush) window.removeEventListener('pagehide', this._flush);
    // 包括停止前自动分块或切后台触发的写入，全部完成后才能进入回放或续录。
    while (this.pendingWrites.size) await Promise.allSettled(this.pendingWrites);
    // 最后这次存盘失败（多半是存储满了）也要把录音正常收掉，不然按钮一直卡在「正在收尾…」、侧栏一直显示在录。
    // 前面每隔一两秒都存过，丢的最多是最后几句；失败原因记在 saveError 里，界面上会提示。
    clearTimeout(this.saveTimer); this.saveTimer = null;
    this.closed = true;   // 之后翻译才返回的，只补仍未编辑的句子
    this.finalWrite = this.save();
    try { await this.finalWrite; } catch (e) { this.saveError = e; }
    try { AI.Costs.add('live', { sec: Math.round(this.newSamples / 16000), sessions: 1 }); } catch (e) {}
    try { this.wake && this.wake.release(); } catch (e) {}
    return this.record;
  }
}

/* 把保存的 PCM 拼成 WAV，方便下载回听 */
async function sessionWav(sessionId) {
  const parts = (await DB.byIndex('audio', 'sessionId', sessionId)).sort((a, b) => a.idx - b.idx);
  if (!parts.length) return null;
  const size = parts.reduce((n, p) => n + p.blob.size, 0);
  const h = new DataView(new ArrayBuffer(44));
  const w = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
  w(0, 'RIFF'); h.setUint32(4, 36 + size, true); w(8, 'WAVE'); w(12, 'fmt ');
  h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
  h.setUint32(24, 16000, true); h.setUint32(28, 32000, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
  w(36, 'data'); h.setUint32(40, size, true);
  return new Blob([h.buffer, ...parts.map(p => p.blob)], { type: 'audio/wav' });
}
