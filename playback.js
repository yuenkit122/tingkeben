/* 课堂回放。只在首次播放或拖动时拼接 WAV，一个页面只持有一份音频。 */
const SessionPlayer = (() => {
  let dispose = null, seekTo = null, leave = null;
  function close() {
    dispose?.();
    dispose = null; seekTo = null; leave = null;
  }
  // 回看页换标签时告诉播放器：on = 离开了转写。播放不停，只是先不跟着滚；回到转写时接着跟
  function away(on) { leave?.(on); }
  // 从 t 秒开始播（速览、问 AI 回答里的时间点会调）。这一页没有播放器时返回 false，调用方自己决定怎么提示。
  function seek(t, { duration = 0 } = {}) {
    t = Number(t);
    if (!seekTo || !Number.isFinite(t)) return false;
    seekTo(Math.max(0, t), Number(duration) > 0 ? Number(duration) : 0);
    return true;
  }
  // reveal：跟着滚之前先把转写那个标签亮出来（藏着的句子滚不过去）
  function bind(s, caps, jumpTo, reveal = () => {}) {
    close();
    const player = $('#player'), play = $('#p-play'), seek = $('#p-seek'), speed = $('#p-rate');
    const clock = $('#p-time'), follow = $('#p-follow'), rows = $$('.cap', caps);
    const posKey = 'tingkeben.play.' + s.id;
    let audio, url, loading, closed = false, current = -1, savedAt = 0, stopAt = 0;
    let following = true, seq = 0, rate = 1, resumeAt = 0, paused = false;   // paused：因为去看别的标签才停的跟随
    const active = () => !closed && player.isConnected && location.hash === '#session-' + s.id;
    try {
      const saved = Number(localStorage.getItem(posKey));
      if (saved > 5 && (!s.duration || saved < s.duration - 10)) resumeAt = saved;
      rate = Number(localStorage.getItem('tingkeben.speed')) || 1;
    } catch (e) {}
    const rates = [1, 1.25, 1.5, 2, 0.75];
    if (!rates.includes(rate)) rate = 1;
    function persist() {
      if (!audio || !audio.readyState) return;
      savedAt = Date.now();
      try { localStorage.setItem(posKey, String(audio.ended ? 0 : Math.floor(audio.currentTime))); } catch (e) {}
    }
    function playing(on) {
      play.textContent = on ? '❚❚' : '▶';
      play.setAttribute('aria-label', on ? '暂停' : '播放');
    }
    function setFollow(on) {
      following = on; paused = false;
      follow.setAttribute('aria-pressed', String(on));
      follow.textContent = on ? '跟随中' : '跟随';
    }
    follow.onclick = () => {
      setFollow(!following);
      if (following && current >= 0) { reveal(); rows[current]?.scrollIntoView({ block: 'center' }); }
    };
    leave = on => {
      if (on) { if (following && audio && !audio.paused) { setFollow(false); paused = true; } return; }
      if (!paused) return;
      setFollow(true);
      if (audio && !audio.paused) rows[current]?.scrollIntoView({ block: 'center' });
    };
    caps.addEventListener('focusin', () => { if (caps.classList.contains('editing')) setFollow(false); });
    const pauseFollow = () => { if (audio && !audio.paused) setFollow(false); };
    $('#s-search').addEventListener('input', pauseFollow);
    for (const type of ['wheel','touchmove']) caps.addEventListener(type, pauseFollow, { passive:true });
    const background = () => { persist(); audio?.pause(); };
    window.addEventListener('pagehide', background);
    dispose = () => {
      closed = true;
      window.removeEventListener('pagehide', background);
      if (!audio) return;
      persist();
      audio.ontimeupdate = audio.onpause = audio.onplay = audio.onloadedmetadata = audio.onended = null;
      audio.pause(); audio.removeAttribute('src'); audio.load();
      URL.revokeObjectURL(url);
    };
    function tick() {
      if (!active()) return;
      const t = audio.currentTime;
      clock.textContent = fmtTime(t);
      seek.value = Math.floor(t);
      if (Date.now() - savedAt > 5000) persist();
      if (stopAt && t >= stopAt) { stopAt = 0; audio.pause(); }
      // 转写按时间排序。长录音不在每次 timeupdate 都重新扫描几千句。
      let lo = 0, hi = s.segments.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (s.segments[mid].t - 1.5 <= t) lo = mid + 1; else hi = mid;
      }
      if (current === lo - 1) return;
      rows[current]?.classList.remove('playing');
      current = lo - 1;
      const el = rows[current];
      if (!el) return;
      el.classList.add('playing');
      if (following && !caps.classList.contains('editing')) { reveal(); el.scrollIntoView({block:'center'}); }
    }
    async function load() {
      const wav = await sessionWav(s.id);
      if (!active()) return null;
      if (!wav) { toast('这段录音不在本机，可以先看转写'); return null; }
      url = URL.createObjectURL(wav);
      audio = new Audio(url);
      audio.preload = 'auto';
      audio.playbackRate = rate;
      if (resumeAt) audio.currentTime = resumeAt;
      audio.onloadedmetadata = () => {
        if (Number.isFinite(audio.duration)) seek.max = Math.ceil(audio.duration);
      };
      audio.ontimeupdate = tick;
      audio.onplay = () => playing(true);
      audio.onpause = () => { persist(); playing(false); };
      audio.onended = persist;
      return audio;
    }
    async function control(action) {
      const ticket = ++seq;
      try {
        if (!audio && !loading) {
          player.setAttribute('aria-busy','true');
          loading = load().finally(() => { player.removeAttribute('aria-busy'); loading = null; });
        }
        const a = audio || await loading;
        if (!a || ticket !== seq || !active()) return;
        stopAt = 0;
        await action(a);
      } catch (e) {
        if (!active() || e.name === 'AbortError') return;
        // iPad / iPhone 的 Safari 会拒绝「不是点击当场发起的播放」（这页第一次点时间要先把录音读出来、从别的页面点时间跳过来都算）。
        // 位置其实已经定好了，播放条也显示着：说清楚点哪里，而不是「再点一次」（窄屏上那个时间按钮可能已经随抽屉收起来了）
        if (e.name === 'NotAllowedError') toast(`已经定位到 ${fmtTime(audio ? audio.currentTime : 0)}，点一下播放条上的 ▶ 就从这里开始播`, 5000);
        else toast('未能播放录音，请再点一次播放');
      }
    }
    const playAt = (t, duration = 0) => control(a => {
      const start = Math.max(0, t - 1.5);
      a.currentTime = start;
      stopAt = duration ? start + duration : 0;
      return a.play();
    });
    seekTo = playAt;
    player.hidden = false;
    setFollow(true);
    speed.textContent = rate + '×';
    seek.value = resumeAt;
    clock.textContent = fmtTime(resumeAt);
    play.onclick = () => control(a => a.paused ? a.play() : a.pause());
    $('#p-back').onclick = () => control(a => { a.currentTime = Math.max(0,a.currentTime-5); });
    $('#p-fwd').onclick = () => control(a => { a.currentTime += 5; });
    seek.oninput = () => { const t = Number(seek.value); control(a => { a.currentTime = t; }); };
    speed.onclick = () => {
      rate = rates[(rates.indexOf(rate)+1) % rates.length];
      if (audio) audio.playbackRate = rate;
      speed.textContent = rate + '×';
      try { localStorage.setItem('tingkeben.speed',String(rate)); } catch (e) {}
    };
    for (const b of $$('[data-hl], [data-hl-play]')) b.onclick = () => {
      const t = s.highlights[Number(b.dataset.hl ?? b.dataset.hlPlay)].t;
      jumpTo(t); playAt(t, b.hasAttribute('data-hl') ? 8 : 30);
    };
    caps.addEventListener('click', e => {
      const listen = e.target.closest('#s-listen');
      if (caps.classList.contains('editing') || (!listen && (e.target.closest('button') || window.getSelection()?.isCollapsed === false))) return;
      const row = e.target.closest('.cap');
      if (row) playAt(s.segments[row.dataset.i].t);
    });
  }
  return { bind, close, seek, away };
})();

/* 从别的页面跳到某段录音的某个时间：先记一下，录音页画好后取走（只用一次，录音对不上就不给）。 */
const SessionJump = (() => {
  let want = null;
  return {
    set(id, t) {
      t = Number(t);
      want = id != null && Number.isFinite(t) && t >= 0 ? { id: String(id), t } : null;
    },
    take(id) {
      if (!want || want.id !== String(id)) return null;
      const t = want.t; want = null;
      return t;
    },
  };
})();
