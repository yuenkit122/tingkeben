/* 可选中文播报。仅在当前录音中由用户手动开启，只使用浏览器标记为本机的普通话语音。 */
const Interpreter = (() => {
  let run = null;
  const available = () => {
    try {
      return typeof SpeechSynthesisUtterance === 'function' && typeof speechSynthesis !== 'undefined' &&
        typeof speechSynthesis.getVoices === 'function' && typeof speechSynthesis.speak === 'function' &&
        typeof speechSynthesis.cancel === 'function';
    } catch (_) { return false; }
  };
  function localVoice(engine) {
    let voices;
    try { voices = engine.getVoices(); } catch (_) { return null; }
    const lang = v => String(v.lang || '').replace(/_/g, '-').toLowerCase();
    const local = voices.filter(v => v.localService === true &&
      /^(?:zh-(?:cn|hans(?:-cn|-sg)?|sg|tw|hant-tw)|cmn(?:-hans|-hant)?(?:-cn|-sg|-tw)?)$/.test(lang(v)) &&
      !/cantonese|粤语|粵語|广东话|廣東話|方言/i.test(v.name));
    return local.find(v => /-cn$/.test(lang(v))) || local[0];
  }

  function stop() {
    const s = run;
    if (!s) return;
    run = null;
    clearTimeout(s.timer);
    s.engine.removeEventListener?.('voiceschanged', s.ready);
    s.queue.length = 0;
    if (!s.current) return;
    s.current.onstart = s.current.onend = s.current.onerror = null;
    // cancel 会清掉整个系统队列。我们只交给引擎一句，后面还有别的朗读时不能误删。
    if (!s.engine.pending || (!s.started && !s.engine.speaking)) {
      try { s.engine.cancel(); } catch (_) {}
    }
  }
  function fail(s, message) {
    if (s !== run) return;
    stop();
    s.notify(message);
  }
  function dropped(s) {
    if (Date.now() < s.nextHint) return;
    s.nextHint = Date.now() + 5000;
    s.notify('已跳过积压的播报，完整译文仍在字幕里');
  }

  // 仅当前句进入系统语音引擎。积压时优先跟上老师，不在系统里排几十秒的语音。
  function play(s) {
    if (s !== run || s.loading || s.current || !s.queue.length) return;
    const engine = s.engine;
    if (engine.speaking || engine.pending || engine.paused) return fail(s, '其他朗读正在使用语音，中文播报已停止');
    while (s.queue.length && Date.now() - s.queue[0].at > 7000) {
      s.queue.shift();
      dropped(s);
    }
    if (!s.queue.length || run !== s) return;
    // 每次重查，防止耳机或语音设置变动后回退到默认的联网语音。
    const voice = localVoice(engine);
    if (!voice) return fail(s, '本机普通话语音已不可用，中文播报已停止');
    const { text } = s.queue.shift();
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.voice = voice; u.lang = voice.lang; u.rate = s.queue.length ? 1.22 : 1.12;
      s.current = u; s.started = false;
      const stalled = () => {
        if (s.current === u) fail(s, '设备语音没有响应，中文播报已停止。请重新开启');
      };
      s.timer = setTimeout(stalled, 3500);
      u.onstart = () => {
        if (s !== run || s.current !== u) return;
        s.started = true;
        clearTimeout(s.timer);
        s.timer = setTimeout(stalled, Math.min(12500, 3500 + text.length * 300));
      };
      u.onend = () => {
        if (s !== run || s.current !== u) return;
        clearTimeout(s.timer);
        s.current = null;
        if (s.queue.length) s.timer = setTimeout(() => play(s), 0);
      };
      u.onerror = () => {
        if (s !== run || s.current !== u) return;
        s.current = null;
        fail(s, '设备无法播放中文语音，请检查系统朗读设置后重新开启');
      };
      engine.speak(u);
    } catch (_) {
      s.current = null;
      fail(s, '语音启动失败，请检查设备的朗读设置');
    }
  }

  function start(notify = () => {}) {
    if (run) return true;
    if (!available()) { notify('此浏览器不支持语音播报'); return false; }
    const engine = speechSynthesis;
    if (engine.speaking || engine.pending || engine.paused) {
      notify('设备上还有其他朗读，请等朗读结束后再开启');
      return false;
    }
    const s = run = { engine, notify, loading: true, queue: [], nextHint: 0 };
    s.ready = () => {
      if (run !== s || !s.loading || !localVoice(engine)) return;
      s.loading = false;
      clearTimeout(s.timer);
      engine.removeEventListener?.('voiceschanged', s.ready);
      notify('中文播报已开启，使用本机普通话语音');
      play(s);
    };
    s.ready();
    if (s.loading && s === run) {
      engine.addEventListener?.('voiceschanged', s.ready);
      s.timer = setTimeout(() => {
        s.ready();
        if (s.loading) fail(s, '未找到本机普通话语音，请先在系统设置里下载中文普通话语音');
      }, 3000);
      notify('正在查找本机普通话语音…');
    }
    return run === s;
  }

  function speak(zh) {
    const s = run;
    if (!s || typeof zh !== 'string' || !zh.trim()) return;
    const at = Date.now();
    let text = '';
    const push = () => {
      if (!text.trim()) return;
      s.queue.push({ text: text.trim(), at });
      text = '';
      if (s.queue.length > 3) { s.queue.shift(); dropped(s); }
      play(s);
    };
    for (const ch of zh.trim()) {
      text += ch;
      if (/[。！？!?；;\n]/.test(ch) || (text.length >= 14 && /[，,、：]/.test(ch)) || text.length >= 36) push();
    }
    push();
  }
  return { available, start, active: () => !!run, speak, stop };
})();
