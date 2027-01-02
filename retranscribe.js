/* 用已存的录音补转断网漏掉的段落
   断网时没发出去的声音会被丢掉，转写里只留一句空档提示（g.gap）。但完整录音一直存在本机的 audio 表里：
   每条 { id, sessionId, idx, blob }，blob 是 16kHz 单声道 16 位 PCM（每秒 32000 字节，一条约 20 秒，
   2.10 以前约 60 秒，续录、停止时会有更短的块）。没能存进本机的块补成静音再切（live.js 的 fillHoles），时间才对得上。这里把空档那一段切出来交给 Gemini 重新听一遍，再把听到的句子放回转写。
   录音只在录这节课的那台设备上（不走云同步），所以别的设备上补不了。 */
const Retranscribe = (() => {
  const BPS = 32000;                    // 每秒字节数：16000 采样 × 2 字节
  const PRE = 4, POST = 6;              // 空档前后多带几秒，给模型一点上下文，也容得下时间轴的小误差
  const LEAD = 2, TAIL = 3;             // 只留开头落在「空档前 2 秒 ~ 空档后 3 秒」里的句子，再往外的本来就有转写
  const STEP = 0.01;
  const MAX_BODY = 18 * 1024 * 1024;    // 请求体上限（Gemini 一次最多收 20MB 左右）
  const NONE_ZH = '（重新听了这段录音，没有听到讲话）';
  const active = new Map();             // gapId → 正在跑的 Promise
  const activeOf = new Map();           // gapId → 录音 id（用来问「这段录音有没有在补」）
  const WIN_TIMEOUT = 180000;           // 每一段最多等 3 分钟：请求挂住不回时不能永远卡在「正在重听」

  /* 空档句空了多少秒：新数据直接有 gapSecs；老数据从提示文字里解析；都没有按 60 秒算 */
  function secsOf(g) {
    if (!g) return 60;
    const n = Number(g.gapSecs);
    if (Number.isFinite(n) && n > 0) return n;
    const m = /About (\d+) ?(秒|分钟)/.exec(String(g.en || '')) || /大约 ?(\d+) ?(秒|分钟)/.exec(String(g.zh || ''));
    if (m && Number(m[1]) > 0) return Number(m[1]) * (m[2] === '分钟' ? 60 : 1);
    return 60;
  }

  /* 老数据（2.8 以前）的空档没记 gapSecs，90 秒以上只留下四舍五入的「N 分钟」：真实时长在 N×60±30 秒之间，是个约数 */
  function approx(g) {
    if (!g) return false;
    const n = Number(g.gapSecs);
    if (Number.isFinite(n) && n > 0) return false;
    return /About \d+ ?分钟/.test(String(g.en || '')) || (!/About \d+ ?秒/.test(String(g.en || '')) && /大约 ?\d+ ?分钟/.test(String(g.zh || '')));
  }
  const SLOP = 30;                      // 约数的误差：前后各 30 秒
  /* 空档到哪一秒为止。精确的：开始 + 时长。约数的：用下一句的时间来定（下一句是重新连上以后的第一句话），
     但不超出「N 分钟 ± 30 秒」；后面没有句子了就按最长的算，宁可多听一截，也不漏掉尾巴 */
  function gapEnd(t0, secs, isApprox, nextT) {
    if (!isApprox) return t0 + secs;
    const lo = t0 + Math.max(1, secs - SLOP), hi = t0 + secs + SLOP;
    return Number.isFinite(nextT) ? Math.min(hi, Math.max(lo, nextT)) : hi;
  }

  /* 一节课里所有的空档句。tried：已经重听过一次、没听到讲话；approx：时长是老数据里的约数 */
  function gaps(s) {
    const out = [];
    ((s && s.segments) || []).forEach((g, i) => {
      if (!g || !g.gap) return;
      const o = { i, id: g.id, t: Number(g.t) || 0, secs: secsOf(g), tried: !!g.fixTried };
      if (approx(g)) o.approx = true;
      out.push(o);
    });
    return out;
  }

  /* 给一组 PCM 加 44 字节的 WAV 头（格式和 live.js 的 sessionWav 一样） */
  function wav(pcmBlobs) {
    const list = (pcmBlobs || []).filter(Boolean);
    const size = list.reduce((n, b) => n + b.size, 0);
    const h = new DataView(new ArrayBuffer(44));
    const w = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
    w(0, 'RIFF'); h.setUint32(4, 36 + size, true); w(8, 'WAVE'); w(12, 'fmt ');
    h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, 1, true);
    h.setUint32(24, 16000, true); h.setUint32(28, BPS, true); h.setUint16(32, 2, true); h.setUint16(34, 16, true);
    w(36, 'data'); h.setUint32(40, size, true);
    return new Blob([h.buffer, ...list], { type: 'audio/wav' });
  }

  /* 取录音里 [from, to) 秒的 PCM。时间轴按各块的实际字节数累加（块长不一定都是 60 秒），只切需要的字节 */
  async function slice(sessionId, from, to) {
    const parts = typeof sessionAudio === 'function' ? await sessionAudio(sessionId)
      : ((await DB.byIndex('audio', 'sessionId', sessionId)) || [])
        .filter(p => p && p.blob && p.blob.size > 0)
        .sort((a, b) => (a.idx || 0) - (b.idx || 0));
    if (!parts.length) return null;
    const total = parts.reduce((n, p) => n + p.blob.size, 0);
    const even = n => n - (n % 2);      // 16 位采样，不能从半个采样切
    const a = even(Math.min(total, Math.max(0, Math.floor((Number(from) || 0) * BPS))));
    const b = even(Math.min(total, Math.max(0, Math.floor((Number(to) || 0) * BPS))));
    if (!(b > a)) return null;
    const out = [];
    let pos = 0, real = false;
    for (const p of parts) {
      const end = pos + p.blob.size;
      if (end > a && pos < b) {
        const lo = Math.max(a, pos) - pos, hi = Math.min(b, end) - pos;
        out.push(lo === 0 && hi === p.blob.size ? p.blob : p.blob.slice(lo, hi));
        if (!p.hole) real = true;
      }
      pos = end;
      if (pos >= b) break;
    }
    return real ? new Blob(out, { type: 'application/octet-stream' }) : null;   // 整段都没存下来：当作没有录音，别拿静音去问
  }

  /* 把长范围平均切成每段不超过 max 秒的窗口 */
  function windows(from, to, max = 240) {
    from = Number(from); to = Number(to);
    if (!(max > 0) || !Number.isFinite(from) || !Number.isFinite(to) || !(to > from)) return [];
    const n = Math.ceil((to - from) / max) || 1;
    const step = (to - from) / n, out = [];
    for (let k = 0; k < n; k++) out.push([k ? from + step * k : from, k === n - 1 ? to : from + step * (k + 1)]);
    return out;
  }

  const clean = t => String(t == null ? '' : t).replace(/\s+/g, ' ').trim();
  /* 模型写的开始时间 → 秒。要求它写成 "MM:SS"（Gemini 官方就是用这种写法指音频位置的；让它写纯秒数容易混进 1.30 这种「1 分 30 秒」）；
     纯数字也认，当作秒。认不出 → null */
  function clipSec(x) {
    if (typeof x === 'number') return Number.isFinite(x) && x >= 0 ? x : null;
    if (typeof x !== 'string') return null;
    const v = x.trim();
    if (!v) return null;
    if (/^\d+(\.\d+)?$/.test(v)) return Number(v);
    return typeof Timeline !== 'undefined' ? Timeline.parse(v) : null;
  }
  /* 整句只有「[听不清]」这类记号（去掉以后不剩任何字） */
  const unheard = t => !t
    .replace(/[\[［【(（<]\s*(?:听不清楚?|inaudible|unintelligible|unclear)\s*[\]］】)）>]/gi, '')
    .replace(/听不清楚?/g, '')
    .replace(/[^\p{L}\p{N}]/gu, '');

  /* 模型返回的 [{ s, text }]（s 是相对这段音频开头的时间："MM:SS" 或秒数）→ 句子 [{ t, en }]
     只留 lo <= t <= hi 的；丢掉空的和纯「[听不清]」；按 t 升序；t 夹在 (prevT, nextT) 之间并保持严格递增。
     前后两句挨得太近、放不下时就在中间平均排开；前后时间相同（没有空隙）时全部贴在 prevT 上。 */
  function place(items, { from = 0, lo = -Infinity, hi = Infinity, prevT, nextT } = {}) {
    return fit(pick(items, { from, lo, hi }), prevT, nextT);
  }
  /* place 的前一半：过滤 + 按时间排好，时间还是模型听到的原样（去重听回声要用原样的时间） */
  function pick(items, { from = 0, lo = -Infinity, hi = Infinity } = {}) {
    const out = [];
    (Array.isArray(items) ? items : []).forEach((it, k) => {
      if (!it) return;
      const sec = clipSec(it.s), en = clean(it.text);
      if (sec == null || !en || unheard(en)) return;
      const t = Math.round((from + sec) * 100) / 100;
      if (t < lo || t > hi) return;
      out.push({ t, en, k });
    });
    out.sort((x, y) => x.t - y.t || x.k - y.k);
    return out;
  }
  /* place 的后一半：把时间夹进前后两句之间，保持严格递增 */
  function fit(list, prevT, nextT) {
    const out = (list || []).map((o, k) => ({ t: o.t, en: o.en, k }));
    const N = out.length;
    if (!N) return [];
    const p = Number.isFinite(prevT) ? prevT : -Infinity, n = Number.isFinite(nextT) ? nextT : Infinity;
    if (n <= p) out.forEach(o => { o.t = p; });
    else if (n - p <= (N + 1) * STEP) out.forEach((o, i) => { o.t = p + (n - p) * (i + 1) / (N + 1); });
    else {
      let last = p;
      for (const o of out) { if (o.t <= last) o.t = last + STEP; last = o.t; }
      let cap = n;
      for (let i = N - 1; i >= 0; i--) { if (out[i].t >= cap) out[i].t = cap - STEP; cap = out[i].t; }
      // 0.1 + 0.01 这种浮点尾巴收掉；收掉以后要是不再严格递增就保持原样
      const r = out.map(o => Math.round(o.t * 100) / 100);
      if (r.every((t, i) => t > (i ? r[i - 1] : p) && t < n)) out.forEach((o, i) => { o.t = r[i]; });
    }
    return out.map(({ t, en }) => ({ t, en }));
  }

  /* 前后多带的那几秒里，模型会把本来就有转写的话再听一遍：贴着空档两头、和相邻句子重复的丢掉。
     只丢「被旧句子完整包含」的；比旧句子多出内容的（旧句子当时被掐断了）留着 */
  const norm = t => String(t || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  /* fresh 的时间必须是模型听到的原样（还没夹进前后句之间）。tailFrom：从这一秒往后听到的话可能是空档后面本来就有的；
     until：空档后面的旧句子比到这一秒为止（至少比 3 句）。老数据的空档时长是约数，多听的那一截比较长，所以这两个由调用方给 */
  function dropEchoes(fresh, segs, i, t0, tailFrom, until) {
    const keys = list => list.filter(g => g && !g.gap).map(g => norm(g.en)).filter(x => x.length >= 12);
    const before = keys(segs.slice(Math.max(0, i - 3), i));
    const after = keys(segs.slice(i + 1).filter((g, k) => k < 3 || (Number.isFinite(until) && g && Number(g.t) <= until)));
    return fresh.filter(x => {
      const k = norm(x.en);
      if (k.length < 12) return true;
      if (x.t <= t0 + PRE && before.some(o => o.includes(k))) return false;
      if (x.t >= tailFrom && after.some(o => o.includes(k))) return false;
      return true;
    });
  }

  /* 音频 → base64（不带 data: 前缀）。测试里可以换掉 Retranscribe.toBase64 */
  function toBase64(blob) {
    if (typeof FileReader === 'undefined') {
      return blob.arrayBuffer().then(buf => {
        const bytes = new Uint8Array(buf); let s = '';
        for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
        return btoa(s);
      });
    }
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onerror = () => reject(fr.error || new Error('读不出这段录音'));
      fr.onload = () => { const u = String(fr.result || ''); resolve(u.slice(u.indexOf(',') + 1)); };
      fr.readAsDataURL(blob);
    });
  }

  const SCHEMA = {
    type: 'OBJECT',
    properties: { items: { type: 'ARRAY', items: { type: 'OBJECT', properties: { s: { type: 'STRING' }, text: { type: 'STRING' } }, required: ['s', 'text'] } } },
    required: ['items'],
  };
  function prompt(dur, terms) {
    return '这是一段大学课堂录音（主要是英语），长约 ' + Math.round(dur) + ' 秒。逐字转写里面的讲话：保持原语言，不翻译、不总结、不补充没说的话。\n'
      + '按自然句子切分，每句给出它在这段音频里开始的时间 s，一律写成 "MM:SS"（相对这段音频的开头，从 00:00 算起，比如第 75 秒写 "01:15"）。听不清的地方写 [听不清]；整段没人说话就返回空数组。\n'
      + (terms.length ? '这门课可能出现的术语（只用来帮助听写，录音里没说到的不要写出来）：' + terms.join(', ') + '\n' : '')
      + '只返回 JSON：{"items":[{"s":"00:00","text":"…"}]}';
  }
  /* 课程术语（英文）+ 这节课的术语表，最多 60 个 */
  async function termsFor(s) {
    const out = [], seen = new Set();
    const add = x => {
      const t = clean(typeof x === 'string' ? x : '');
      const k = t.toLowerCase();
      if (!t || t.length > 60 || !/[A-Za-z]/.test(t) || seen.has(k) || out.length >= 60) return;
      seen.add(k); out.push(t);
    };
    try { const c = s.courseId ? await DB.get('courses', s.courseId) : null; ((c && c.glossary) || []).forEach(add); } catch (e) { /* 读不到课程不影响补转 */ }
    Object.keys(s.glossary || {}).forEach(add);
    return out;
  }

  const fail = (msg, code) => { const e = new Error(msg); if (code) e.code = code; return e; };
  // 这段录音是不是正在（接着）录。State 在 app.js 里；测试环境没有它就当没在录
  const recording = id => { try { return typeof State !== 'undefined' && !!(State && State.live && State.live.record && State.live.record.id === id); } catch (e) { return false; } };
  /* 看门狗：外面取消（点了停止）或者等太久，都把这次请求掐掉。expired 只会 reject（用来和请求赛跑，请求本身不理会取消信号时也能脱身） */
  function watchdog(outer, ms) {
    let timer = null, late = false, off = null;
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const expired = new Promise((_, reject) => {
      const stop = why => { try { ctl && ctl.abort(); } catch (e) {} reject(why); };
      if (outer) {
        if (outer.aborted) stop(aborted());
        else if (outer.addEventListener) { off = () => stop(aborted()); outer.addEventListener('abort', off); }
      }
      if (typeof setTimeout === 'function' && ms > 0) timer = setTimeout(() => { late = true; stop(aborted()); }, ms);
    });
    expired.catch(() => {});
    return {
      signal: ctl ? ctl.signal : outer, expired, timedOut: () => late,
      clear() { if (timer) clearTimeout(timer); if (off && outer && outer.removeEventListener) outer.removeEventListener('abort', off); },
    };
  }
  const aborted = () => { const e = new Error('已取消'); e.name = 'AbortError'; return e; };
  /* 抛给界面的都得是能看懂的中文：AI.gemini 的报错本来就是中文，原样放行；别的英文报错包一层 */
  function readable(e) {
    if (e && e.name === 'AbortError') return e;
    const msg = String((e && e.message) || e || '');
    if (/[\u4e00-\u9fff]/.test(msg)) return e instanceof Error ? e : fail(msg);
    const out = fail('重听这段录音时出错了，转写没有改动。稍后再点一次试试。' + (msg ? '\n详情：' + msg.slice(0, 200) : ''));
    if (e && e.status != null) out.status = e.status;
    return out;
  }

  async function work(s, gap, { signal, onStatus } = {}) {
    const say = m => { try { onStatus && onStatus(m); } catch (e) { /* 界面回调出错不影响补转 */ } };
    const stop = () => { if (signal && signal.aborted) throw aborted(); };
    const st = Settings.load() || {};
    if (!String(st.geminiKey || '').trim()) throw fail('补转要用 Gemini，先去「设置」里填 Gemini 的 API key。', 'nokey');
    const t0 = Math.max(0, Number(gap.t) || 0), secs = Number(gap.secs) > 0 ? Number(gap.secs) : 60;
    if (recording(s.id)) throw fail('这段录音正在接着录，现在补不了。下课停止录音后再点一次。', 'live');
    // 老数据的空档时长是约数：先看库里这句空档后面那一句是几分几秒，用它定要听到哪儿
    let isApprox = !!gap.approx, nextT0;
    try {
      const cur = await DB.get('sessions', s.id);
      const segs0 = (cur && cur.segments) || s.segments || [];
      const i0 = segs0.findIndex(g => g && g.gap && g.id === gap.id);
      if (cur && i0 < 0) return { added: 0, gone: true };   // 这句空档已经被补上或删掉了，不用再花一次请求
      if (i0 >= 0) { isApprox = approx(segs0[i0]); if (segs0[i0 + 1]) nextT0 = Number(segs0[i0 + 1].t); }
    } catch (e) { /* 读不到就按手上这份算 */ }
    const end0 = gapEnd(t0, secs, isApprox, nextT0);
    const from = Math.max(0, t0 - PRE), to = end0 + POST;
    const wins = windows(from, to);
    const terms = await termsFor(s);
    const all = [];
    let heard = 0;
    for (let k = 0; k < wins.length; k++) {
      stop();
      const [a, b] = wins[k];
      say(wins.length > 1 ? `正在重听第 ${k + 1} / ${wins.length} 段…` : '正在重听这段录音…');
      const pcm = await slice(s.id, a, b);
      if (!pcm || pcm.size < BPS / 5) continue;   // 这一段没有录音（范围超出了录音末尾）
      const dur = pcm.size / BPS;
      const file = wav([pcm]);
      if (Math.ceil(file.size / 3) * 4 + 4096 > MAX_BODY)
        throw fail(`这一段录音太大（约 ${Math.round(file.size / 1048576)}MB），一次交不了，转写没有改动。可以下载录音自己回听这一段。`, 'toobig');
      const data = await api.toBase64(file);
      stop();
      // 每一段最多等 3 分钟：通过代理访问时连接偶尔会挂住不回，不能让页面永远停在「正在重听」
      const guard = watchdog(signal, WIN_TIMEOUT);
      let res;
      try {
        res = await Promise.race([AI.gemini({
          model: st.geminiSmartModel, temperature: 0, json: true, schema: SCHEMA, maxTokens: 8192, signal: guard.signal,
          parts: [{ inlineData: { mimeType: 'audio/wav', data } }, { text: prompt(dur, terms) }],
        }), guard.expired]);
      } catch (e) {
        if (guard.timedOut()) throw fail('等了 3 分钟 Gemini 还没有回应，已经停下，转写没有改动。检查一下网络，再点一次试试。', 'timeout');
        throw e;
      } finally { guard.clear(); }
      if (!res || !Array.isArray(res.items)) throw fail('Gemini 返回的内容格式不对，转写没有改动。再点一次试试。', 'format');
      heard++;
      for (const it of res.items) {
        const sec = it ? clipSec(it.s) : null;
        if (sec == null || sec > Math.ceil(dur)) continue;   // 时间认不出，或者标到了这段音频之外：不可信，丢掉
        all.push({ s: (a - from) + sec, text: it.text });
      }
    }
    if (!heard) throw fail('这台设备上找不到这一段的录音，补不了。录音只保存在当时录这节课的那台设备上，到那台设备上再点一次。', 'noaudio');
    stop();
    say('正在写回转写…');
    let added = 0, gone = false, liveNow = false;
    const saved = await DB.patch('sessions', s.id, rec => {
      const segs = Array.isArray(rec.segments) ? rec.segments : [];
      const i = segs.findIndex(g => g && g.gap && g.id === gap.id);
      if (i < 0) { gone = true; return false; }   // 这句空档已经被补上或删掉了
      if (recording(s.id)) { liveNow = true; return false; }   // 重听的这一两分钟里又接着录了：录音那边会整组存句子，这里写了也会被冲掉
      const prev = segs[i - 1], next = segs[i + 1];
      const nextT = next ? Number(next.t) : undefined;
      // 听到的范围是按 end0 切的，留哪些句子也按它算（不超过真正听过的那一段）
      const end = Math.min(end0, gapEnd(t0, secs, isApprox, nextT));
      const earliest = isApprox ? t0 + Math.max(1, secs - SLOP) : t0 + secs;
      const tailFrom = Math.min(end, earliest, Number.isFinite(nextT) ? nextT : Infinity) - POST;
      // 先用原样的时间去掉重听到的旧句子，再把时间夹进前后两句之间（夹过以后时间都挤在下一句前面，就分不出哪些是尾巴了）
      const kept = dropEchoes(pick(all, { from, lo: t0 - LEAD, hi: end + TAIL }), segs, i, t0, tailFrom, isApprox ? to : undefined);
      const fresh = fit(kept, prev ? Number(prev.t) : undefined, nextT);
      if (fresh.length) {
        segs.splice(i, 1, ...fresh.map(x => ({ id: DB.uid('g_'), t: x.t, en: x.en, zh: '', status: 'done', fix: 'audio' })));
        added = fresh.length;
      } else {
        segs[i].zh = NONE_ZH; segs[i].fixTried = true;
      }
      rec.segments = segs;
    });
    if (!saved) gone = true;   // 整节课已经被删掉
    if (liveNow) throw fail('这段录音又接着录了，这次重听的结果没有写进去，转写没有改动。下课停止录音后再点一次。', 'live');
    return { added, gone };
  }

  /* 补一处空档。同一处同时只跑一个：重复点会拿到同一个结果。失败时抛中文错误，转写不动 */
  function run(s, gap, opts) {
    if (!s || !s.id || !gap || !gap.id) return Promise.reject(fail('没找到要补的那一段，刷新页面后再试。'));
    if (active.has(gap.id)) return active.get(gap.id);
    const off = () => { active.delete(gap.id); activeOf.delete(gap.id); };
    const p = work(s, gap, opts || {}).then(
      r => { off(); return r; },
      e => { off(); throw readable(e); });
    active.set(gap.id, p); activeOf.set(gap.id, s.id);
    return p;
  }
  /* 这段录音有没有哪一处正在补（接着录之前要问一声） */
  const busy = sessionId => { for (const v of activeOf.values()) if (v === sessionId) return true; return false; };
  /* 这一处是不是正在补；不传参数 = 有没有任何一处在补 */
  const running = gapId => gapId == null ? active.size > 0 : active.has(gapId);

  const api = { secsOf, gaps, wav, slice, windows, place, run, running, busy, toBase64, NONE_ZH, WIN_TIMEOUT };
  return api;
})();
