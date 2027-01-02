/* 听课本 — 学习工具：课件顺序的笔记 + 手写画板、重点/测验、词汇表、思维导图、问 AI、录音总结、课件翻译、截止日期。
   依赖 app.js 里的 $, $$, esc, md, toast, modal, fmtTime, fmtDate, State, DB, AI, Settings。 */

/* ---------- PDF 渲染（左栏课件、画板背景共用） ---------- */
const Pdf = (() => {
  // 每打开一份 PDF，pdf.js 都会在后台多占一份内存（整份文件 + 解析结果）。
  // iPad 上开过几份长课件就会被系统直接重载页面，所以最多留 2 份，最久没用的那份关掉。
  const MAX_DOCS = 2;
  const docs = new Map();
  // 正在用（取页、画页、读文字层）的课件不能关，不然那一页会画到一半失败
  const busy = new Map();
  function hold(fileId) {
    busy.set(fileId, (busy.get(fileId) || 0) + 1);
    let done = false;
    return () => { if (done) return; done = true; const n = (busy.get(fileId) || 1) - 1; if (n > 0) busy.set(fileId, n); else busy.delete(fileId); trimDocs(); };
  }
  function trimDocs() {
    for (const id of [...docs.keys()]) {   // Map 按放进去的先后排：前面的是最久没用的
      if (docs.size <= MAX_DOCS) break;
      if (busy.get(id)) continue;
      const p = docs.get(id); docs.delete(id);
      p.then(d => { try { d.destroy(); } catch (e) {} }, () => {});
    }
  }
  async function doc(fileId) {
    if (!docs.has(fileId)) {
      docs.set(fileId, (async () => {
        const f = await DB.get('files', fileId);
        let blob = await DB.getBlob(fileId);
        if (!blob && f) { await Sync.ensureBlob(f); blob = await DB.getBlob(fileId); }
        if (!blob) throw new Error(f && f.hasBlob ? '课件还在云端，连上网再打开' : '找不到这个课件的原文件');
        return pdfjsLib.getDocument({ data: await blob.arrayBuffer() }).promise;
      })());
    } else { const p = docs.get(fileId); docs.delete(fileId); docs.set(fileId, p); }   // 挪到最后 = 刚用过
    const p = docs.get(fileId);
    const release = hold(fileId);   // 自己这份先占着，免得刚打开就被下面的整理关掉
    try { trimDocs(); return await p; } catch (e) { if (docs.get(fileId) === p) docs.delete(fileId); throw e; } finally { release(); }
  }
  // 渲染好的整页图缓存：一张 2000 多像素宽的页就要十几 MB，原来留 60 张，iPad 撑不住，降到 8 张
  const MAX_CACHE = 8;
  const cache = new Map(); // `${fileId}:${page}:${w}` -> canvas
  // 挤出去的图把宽高设成 0：iOS Safari 不这样做，canvas 的内存要很久才还回去。
  // 等一个 setTimeout 再清：刚拿到这张图的人会在这之前（同一轮微任务里）把它复制走
  const drop = p => p.then(c => setTimeout(() => { c.width = 0; c.height = 0; }, 0), () => {});
  async function render(fileId, pageNum, widthPx) {
    const key = `${fileId}:${pageNum}:${widthPx}`;
    if (cache.has(key)) { const hit = cache.get(key); cache.delete(key); cache.set(key, hit); return hit; }
    const release = hold(fileId);
    const p = (async () => {
      const d = await doc(fileId);
      const page = await d.getPage(pageNum);
      const vp0 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: widthPx / vp0.width });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
      return c;
    })();
    cache.set(key, p);
    while (cache.size > MAX_CACHE) { const k = cache.keys().next().value; const old = cache.get(k); cache.delete(k); drop(old); }
    try { return await p; } catch (e) { if (cache.get(key) === p) cache.delete(key); throw e; } finally { release(); }
  }
  async function aspect(fileId, pageNum) {
    const release = hold(fileId);
    try { const d = await doc(fileId); const page = await d.getPage(pageNum); const vp = page.getViewport({ scale: 1 }); return vp.height / vp.width; } finally { release(); }
  }
  async function count(fileId) { const release = hold(fileId); try { return (await doc(fileId)).numPages; } finally { release(); } }
  return { doc, render, aspect, count, hold };
})();
const isPdf = f => f && /\.pdf$/i.test(f.name);

/* 课件还在读文字 / 等着识图 / 识图中：这时候拿去做 AI 只会得到空的或乱的结果，先拦下来 */
const UNREAD = ['extracting', 'scanned', 'ocr'];
async function unreadFiles(list) {
  const fs = await Promise.all((list || []).map(x => typeof x === 'string' ? DB.get('files', x).catch(() => null) : x));
  return fs.filter(f => f && UNREAD.includes(f.status));
}
function unreadMsg(bad) {
  const names = bad.slice(0, 2).map(f => '「' + f.name + '」').join('、') + (bad.length > 2 ? ` 等 ${bad.length} 份课件` : '');
  return `${names}还没对内容进行识别（正在识图），识别完再用 AI。`;
}
/* 有没识别完的就提示并返回 true */
async function blockIfUnread(list) {
  const bad = await unreadFiles(list);
  if (bad.length) { toast(unreadMsg(bad), 6000); return true; }
  return false;
}

/* 把带 [第N页] 标记的文字拆成页 */
function splitPages(text) {
  const out = []; const re = /\[第(\d+)页\]\n?/g; let m, last = null;
  while ((m = re.exec(text || ''))) { if (last) out.push({ n: last.n, text: text.slice(last.end, m.index).trim() }); last = { n: Number(m[1]), end: re.lastIndex }; }
  if (last) out.push({ n: last.n, text: text.slice(last.end).trim() });
  if (!out.length && text) out.push({ n: 1, text: text.trim() });
  return out;
}

/* ======================================================================
   进度条：所有 AI 生成任务都登记在这里，页面里和左下角都能看到进度
   ====================================================================== */
const Jobs = (() => {
  const map = new Map(); let tray = null, timer = null, dirty = false;
  /* 进度的依据：AI 实际写出来的字数 ÷ 预计字数。预计字数用这台设备过去的实际字数校准，用得越多越准。
     没有字数的阶段（连接、识别）才按时间估。 */
  const KEY = 'tingkeben.jobhist';
  const hist = () => { try { return JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { return {}; } };
  const kind = j => j.id.split(':')[0] + '|' + j.phaseLabel;
  function learn(j) {
    if (!j.baseLen || j.len < j.baseLen * .25) return;   // 中途失败的不算
    const h = hist(), k = kind(j), r = Math.max(.3, Math.min(4, j.len / j.baseLen));
    h[k] = h[k] ? h[k] * .6 + r * .4 : r;
    try { localStorage.setItem(KEY, JSON.stringify(h)); } catch (e) {}
  }
  function start(id, label) {
    const now = Date.now();
    const j = { id, label, t0: now, lo: 0, hi: .05, len: 0, pt0: now, moved: now, baseLen: 0, expectLen: 0, expectSec: 4, phaseLabel: '正在连接…', sub: '', shown: 0, rest: null };
    map.set(id, j); loop();
    const api = {
      phase(label, lo, hi, { expectLen = 0, expectSec = 10 } = {}) {
        learn(j);
        j.lo = Math.max(cur(j), lo); j.hi = hi; j.phaseLabel = label; j.baseLen = expectLen;
        j.expectLen = expectLen * (hist()[kind(j)] || 1); j.expectSec = expectSec; j.len = 0; j.pt0 = j.moved = Date.now();
        return api;
      },
      len(n) { if (n > j.len) j.moved = Date.now(); j.len = n; return api; },
      sub(t) { j.sub = t; return api; },   // 也可以给一个函数：每次画的时候现算（比如想了几秒）
      /* AI 在想：text 是它想的内容。DeepSeek 有字，按字数走；Claude 平时不给看，来的是空的，就按时间走、写想了几秒。
         以前空的当成没开始想，进度条停在「正在连接」不动，像卡死了 */
      think(text, label, lo, hi, expectLen) {
        if (j.phaseLabel !== label || !text === !!j.baseLen) api.phase(label, lo, hi, text ? { expectLen } : { expectSec: 40 });
        return text ? api.len(text.length).sub(`已思考 ${text.length} 字`) : api.sub(() => { const n = Math.round((Date.now() - j.pt0) / 1000); return '正在想…' + (n ? ` ${n} 秒` : ''); });
      },
      done() { learn(j); map.delete(id); if (!map.size) pause(); paint(); return api; },
      get: () => j,
    };
    return api;
  }
  // 线性走到 90%；比预计写得多就放慢，不倒退，也不会假装到 100%
  function cur(j) {
    const x = j.expectLen ? j.len / j.expectLen : (Date.now() - j.pt0) / 1000 / j.expectSec;
    const f = x < .9 ? x : .9 + .09 * (1 - Math.exp(-(x - .9) * 3));
    j.shown = Math.max(j.shown, Math.min(.99, j.lo + (j.hi - j.lo) * Math.max(0, f)));
    return j.shown;
  }
  const secs = j => Math.round((Date.now() - j.t0) / 1000);
  const subOf = j => (typeof j.sub === 'function' ? j.sub() : j.sub);
  // 剩余时间：正在写字时按这一次的真实写入速度算，其余按已用时间和进度推
  function left(j, p) {
    const now = Date.now(), used = (now - j.t0) / 1000, wrote = (now - j.pt0) / 1000;
    if (j.expectLen && !j.len && wrote > 20) return '等 AI 开始写…';
    if (j.len && now - j.moved > 15000) return '比平时慢，还在等 AI';
    if (p < .08 || used < 3) return '正在估算时间';
    const rest = j.expectLen && j.len > 50
      ? Math.max(0, j.expectLen - j.len) / (j.len / Math.max(1, wrote)) + (1 - j.hi) * used / Math.max(.05, p)
      : used * (1 - p) / p;
    j.rest = j.rest == null ? rest : j.rest * .85 + rest * .15;
    return j.rest < 5 ? '马上好' : j.rest < 60 ? `约剩 ${Math.ceil(j.rest / 5) * 5} 秒` : `约剩 ${Math.ceil(j.rest / 60)} 分钟`;
  }
  const note = j => `${left(j, cur(j))} · 已用 ${secs(j)} 秒`;
  function html(id, compact) {
    const j = map.get(id); if (!j) return '';
    const p = Math.round(cur(j) * 100);
    return `<div class="prog${compact ? ' compact' : ''}" data-job="${esc(id)}"><div class="prog-top"><span class="prog-ring" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${p}"><svg viewBox="0 0 36 36" aria-hidden="true"><circle class="bg" cx="18" cy="18" r="15.5"/><circle class="fg" cx="18" cy="18" r="15.5" pathLength="100" stroke-dasharray="100" stroke-dashoffset="${100 - p}"/></svg><em>${p}</em></span><b>${esc(compact ? j.label : j.phaseLabel)}</b><span class="grow"></span><span class="prog-n">${esc(note(j))}</span></div><div class="prog-bar"><i style="width:${p}%"></i></div><div class="hint prog-sub"${(compact ? j.phaseLabel : subOf(j)) ? '' : ' hidden'}>${esc(compact ? j.phaseLabel : subOf(j))}</div></div>`;
  }
  // 原地改数字：整块重写的话进度条的过渡动画永远播不出来，只会一格一格跳
  function update(el, j) {
    const p = Math.round(cur(j) * 100), compact = el.classList.contains('compact');
    const ring = $('.prog-ring', el);
    if (ring.getAttribute('aria-valuenow') !== String(p)) {
      $('.prog-bar i', el).style.width = p + '%';
      $('.fg', ring).setAttribute('stroke-dashoffset', 100 - p);
      $('em', ring).textContent = p;
      ring.setAttribute('aria-valuenow', p);
    }
    const setText = (node, value) => { if (node.textContent !== value) node.textContent = value; };
    setText($('.prog-top b', el), compact ? j.label : j.phaseLabel);
    setText($('.prog-n', el), note(j));
    const t = compact ? j.phaseLabel : subOf(j), sub = $('.prog-sub', el);
    setText(sub, t);
    if (sub.hidden !== !t) sub.hidden = !t;
  }
  /* 页面里的进度块：el 里放一个 [data-job-slot="id"]，这里会自动刷新 */
  function paint() {
    if (document.hidden) { dirty = true; return; }
    dirty = false;
    const slots = $$('[data-job-slot]');
    slots.forEach(el => {
      const id = el.dataset.jobSlot, now = el.firstElementChild;
      if (!map.has(id)) { if (now) el.innerHTML = ''; }
      else if (now && now.dataset.job === id) update(now, map.get(id));
      else el.innerHTML = html(id);
    });
    // 左下角任务托盘：当前页面没显示的任务放这里
    const shown = new Set(slots.map(el => el.dataset.jobSlot));
    const rest = [...map.keys()].filter(id => !shown.has(id));
    if (!tray) { tray = document.createElement('div'); tray.className = 'job-tray'; document.body.appendChild(tray); }
    if (tray.hidden !== !rest.length) tray.hidden = !rest.length;
    const have = [...tray.children].map(el => el.dataset.job);
    if (have.join('\n') === rest.join('\n')) [...tray.children].forEach(el => update(el, map.get(el.dataset.job)));
    else tray.innerHTML = rest.map(id => html(id, true)).join('');
    trayPlace();
  }
  /* 左下角的进度卡别盖住同一块地方的输入框、播放条：叠在它们上面。
     录音页一整屏都是字幕，没有空地方：让字幕那一屏矮一截，把底下空出来（--tray，见 styles.css） */
  function trayPlace() {
    const view = document.documentElement.style, live = !!$('.app.live-on');
    const me = tray.hidden ? null : tray.getBoundingClientRect();
    const need = me && live ? Math.ceil(me.height) + 8 + 'px' : '';
    if (view.getPropertyValue('--tray') !== need) { if (need) view.setProperty('--tray', need); else view.removeProperty('--tray'); }
    if (!me) return;
    let low = 0;
    for (const el of $$('#player, .chat-dock')) {
      if (!el.getClientRects().length) continue;
      const r = el.getBoundingClientRect();
      if (r.left < me.right && r.right > me.left && r.top < innerHeight) low = Math.max(low, innerHeight - r.top);
    }
    const bottom = low && low < innerHeight * .8 ? Math.ceil(low) + 8 + 'px' : '';
    if (tray.style.bottom !== bottom) tray.style.bottom = bottom;
  }
  // 只暂停隐藏页面的进度显示，不中断生成、录音或保存。
  function pause() { clearInterval(timer); timer = null; }
  function loop() {
    if (timer || document.hidden) return;
    timer = setInterval(paint, 500);
    paint();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) pause();
    else if (map.size) loop();
    else if (dirty) paint();
  });
  const slot = id => `<div data-job-slot="${esc(id)}">${html(id)}</div>`;
  return { start, slot, has: id => map.has(id), get: id => map.get(id), paint };
})();

/* ======================================================================
   手写画板：Apple Pencil 写字，手指只滚动；笔落下时手掌碰屏不算
   ====================================================================== */
const Board = (() => {
  const W = 1000;                 // 兼容旧的坐标/导出
  const COL = 680;                // 笔记文字列宽（世界坐标）
  const GAP = 120;                // 板块之间的空隙
  const INK = ['#1B2233', '#2C47A5', '#C0392B', '#2B7A4B'];
  const pref = () => { try { return JSON.parse(localStorage.getItem('tingkeben.board') || '{}'); } catch (e) { return {}; } };
  const savePref = p => { try { localStorage.setItem('tingkeben.board', JSON.stringify(Object.assign(pref(), p))); } catch (e) {} };

  /* ---------- 笔迹渲染 ----------
     原来的写法是「一段一点，每段单独 stroke」，线宽还跟着压力逐段跳。
     屏幕上的点只隔 1–3 像素，圆头端点互相叠在一起，边缘就是一串小鼓包 ——
     拿 Apple Pencil 写字时看到的「毛刺」其实是这个，不是采样率不够。

     现在改成：
       1. 先对点做一次低通平滑（手按得稳的地方磨平，快速划过的地方跟得紧，不会把大字磨圆）；
       2. 用「经过各点的二次贝塞尔」串成一条连续曲线，而不是一根根直线；
       3. 线宽按 12 个点一小段取平均（变化很缓），首尾略收细，看起来像笔锋。
     连续曲线的边缘是光滑的，这才是字迹清楚的关键。 */
  const mid = (a, b) => [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
  function smoothPts(raw) {
    const n = raw.length;
    if (n < 3) return raw;
    const out = new Array(n);
    out[0] = raw[0];
    let sx = raw[0][0], sy = raw[0][1], sp = raw[0][2] == null ? .5 : raw[0][2];
    for (let i = 1; i < n; i++) {
      const p = raw[i];
      const d = Math.hypot(p[0] - sx, p[1] - sy);
      const a = Math.min(.9, .3 + d / 16);
      sx += (p[0] - sx) * a; sy += (p[1] - sy) * a;
      sp += ((p[2] == null ? .5 : p[2]) - sp) * .25;
      out[i] = [sx, sy, sp];
    }
    return out;
  }
  /* 把 pts[i0..i1] 画成一条平滑的路径：每段以相邻两点的中点为终点，原点是控制点 */
  function pathRange(ctx, pts, scale, i0, i1) {
    ctx.beginPath();
    if (i0 === 0) ctx.moveTo(pts[0][0] * scale, pts[0][1] * scale);
    else { const m = mid(pts[i0 - 1], pts[i0]); ctx.moveTo(m[0] * scale, m[1] * scale); }
    for (let i = i0; i < i1; i++) {
      const m = mid(pts[i], pts[i + 1]);
      ctx.quadraticCurveTo(pts[i][0] * scale, pts[i][1] * scale, m[0] * scale, m[1] * scale);
    }
    if (i1 === pts.length - 1) ctx.lineTo(pts[i1][0] * scale, pts[i1][1] * scale);
  }
  /* 平滑后的点和外框按 pts 数组缓存：平移/缩放时每帧重画几百笔，不用每次重算 */
  const SM = new WeakMap();
  function strokeInfo(s) {
    const raw = s.pts || [];
    let v = SM.get(raw);
    if (!v || v.n !== raw.length) {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const q of raw) { if (q[0] < x0) x0 = q[0]; if (q[0] > x1) x1 = q[0]; if (q[1] < y0) y0 = q[1]; if (q[1] > y1) y1 = q[1]; }
      const pad = (s.w || 3) + 2;
      v = { n: raw.length, sm: smoothPts(raw), box: [x0 - pad, y0 - pad, x1 + pad, y1 + pad] };
      SM.set(raw, v);
    }
    return v;
  }
  /* 深色模式：显示时把深色墨水换成亮色（存的还是原色，导出/识别仍然是白底黑字） */
  const DARK_INK = { '#1b2233': '#E8ECF6', '#1a2030': '#E8ECF6', '#2c47a5': '#8FAAFF', '#c0392b': '#FF8A7A', '#2b7a4b': '#63D69E', '#b93434': '#FF8A7A' };
  const isDark = () => document.documentElement.dataset.theme === 'dark';
  const shown = c => (isDark() && DARK_INK[String(c || '').toLowerCase()]) || c;
  function drawStroke(ctx, s, scale, ocr, bold = 1) {
    const raw = s.pts; if (!raw || !raw.length) return;
    const pts = strokeInfo(s).sm;
    const hl = s.tool === 'hl';
    // bold：交给 AI 识别时把笔迹加粗一点，细笔写完的整页放大后不至于断成虚线
    const base = hl ? (s.w || 18) : (s.w || 3) * bold;
    ctx.save();
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    const col = ocr ? s.c : shown(s.c);
    ctx.strokeStyle = col; ctx.fillStyle = col;
    if (hl) ctx.globalAlpha = ocr ? .82 : (isDark() ? .38 : .3);

    if (pts.length === 1) {
      ctx.beginPath();
      ctx.arc(pts[0][0] * scale, pts[0][1] * scale, Math.max(.55, base * scale * .5), 0, Math.PI * 2);
      ctx.fill(); ctx.restore(); return;
    }
    if (hl) {
      // 交给 AI 识别时荧光笔要画实一点，不然只剩一层几乎看不见的淡黄
      ctx.lineWidth = Math.max(1, base * scale);
      pathRange(ctx, pts, scale, 0, pts.length - 1);
      ctx.stroke(); ctx.restore(); return;
    }

    const CH = 12, n = pts.length;
    const widthAt = pr => base * scale * (.6 + Math.min(1, Math.max(0, pr)) * .8);
    // 首尾各有一点点收细（笔锋），中间保持满宽
    const taper = i => Math.min(1, .58 + Math.min(i + 1, n - i) / 6);
    for (let i0 = 0; i0 < n - 1; i0 += CH) {
      const i1 = Math.min(n - 1, i0 + CH);
      let acc = 0; for (let k = i0; k <= i1; k++) acc += pts[k][2];
      ctx.lineWidth = Math.max(.55, widthAt(acc / (i1 - i0 + 1)) * Math.min(taper(i0), taper(i1)));
      pathRange(ctx, pts, scale, i0, i1);
      ctx.stroke();
    }
    ctx.restore();
  }

  /* 在笔记上改完字，把 HTML 变回 Markdown（只覆盖笔记用到的那几种格式） */
  function htmlToMd(root) {
    const inline = node => {
      let out = '';
      node.childNodes.forEach(n => {
        if (n.nodeType === 3) { out += n.textContent.replace(/\s+/g, ' '); return; }
        if (n.nodeType !== 1) return;
        if (n.dataset && n.dataset.ref) { out += n.dataset.ref; return; } // 课件页码小标签 → 还原成 [p.N]
        const t = n.tagName.toLowerCase(), inner = inline(n);
        if (t === 'strong' || t === 'b') out += inner.trim() ? `**${inner.trim()}**` : '';
        else if (t === 'em' || t === 'i') out += inner.trim() ? `*${inner.trim()}*` : '';
        else if (t === 'code') out += '`' + inner + '`';
        else if (t === 'a') out += `[${inner.trim()}](${n.getAttribute('href') || ''})`;
        else if (t === 'br') out += '\n';
        else out += inner;
      });
      return out.replace(/[ \t]+/g, ' ');
    };
    const out = [];
    const push = (s, br) => { if (s.trim()) out.push(br ? (out.length ? '\n\n' + s.trim() : s.trim()) : s.trim()); };
    root.childNodes.forEach(n => {
      if (n.nodeType === 3) { const t = n.textContent.trim(); if (t) push(t, out.length > 0); return; }
      if (n.nodeType !== 1) return;
      const t = n.tagName.toLowerCase();
      if (/^h[1-6]$/.test(t)) push('#'.repeat(Number(t[1])) + ' ' + inline(n).trim(), out.length > 0);
      else if (t === 'ul' || t === 'ol') {
        const items = [...n.children].map((li, i) => (t === 'ol' ? `${i + 1}. ` : '- ') + inline(li).trim()).filter(s => s.length > 2);
        if (items.length) push(items.join('\n'), out.length > 0);
      } else if (t === 'blockquote') push('> ' + inline(n).trim(), out.length > 0);
      else if (t === 'pre') push('```\n' + n.textContent.replace(/\s+$/, '') + '\n```', out.length > 0);
      else if (t === 'hr') push('---', out.length > 0);
      else if (t === 'table') {
        const rows = [...n.querySelectorAll('tr')].map(tr => '| ' + [...tr.children].map(td => inline(td).trim()).join(' | ') + ' |');
        if (rows.length) { rows.splice(1, 0, '|' + rows[0].split('|').slice(1, -1).map(() => ' --- ').join('|') + '|'); push(rows.join('\n'), out.length > 0); }
      } else push(inline(n).trim().replace(/\n{2,}/g, '\n'), out.length > 0);
    });
    return out.join('').replace(/\n{3,}/g, '\n\n').trim();
  }

  /* ---------- 世界：一整块无限画布 ----------
     以前是「一页一页固定大小的纸」，笔只能在纸里写。
     现在整份笔记是一块无限大的画布：课文页的要点是一块块「板块」，手写可以写在任何地方，
     上下左右都不封边；缩放/平移随意。老数据在打开时自动搬过来。 */
  function blockH(text) { return Math.max(820, 300 + Math.ceil(String(text || '').length / 36) * 30 + 320); }
  function world(note) {
    note.board = note.board || {};
    const b = note.board;
    if (b.world && Array.isArray(b.world.blocks)) {
      // 老数据：只有一块空的、但正文有内容 —— 直接把正文切成块，别让笔记看不见
      const w = b.world;
      if (w.blocks.length === 1 && !String(w.blocks[0].text || '').trim() && String(note.markdown || '').trim()) {
        w.blocks = blocksFromMd(note.markdown);
        layout(w);
      } else if (w.mdSig && w.mdSig !== mdSig(note.markdown) && String(note.markdown || '').trim()) {
        // 正文在别处改过（编辑正文 / 重新生成 / 手写整理进笔记）：板块跟着换，手写按页码留在原来那块旁边
        const oldY = new Map(w.blocks.map(b => [b.p, b.y]));
        w.blocks = blocksFromMd(note.markdown);
        layout(w);
        shiftInk(w, oldY);
      }
      w.mdSig = mdSig(note.markdown);
      return w;
    }
    const blocks = [], strokes = [];
    let y = 0;
    (b.pages || []).forEach((pg, i) => {
      const text = pg.text || '';
      const p = pg.p || (pg.bg && pg.bg.page) || (i + 1);
      blocks.push({ p, y, text });
      (pg.strokes || []).forEach(s => strokes.push(Object.assign({}, s, { p, pts: (s.pts || []).map(q => [q[0], q[1] + y, q[2]]) })));
      y += Math.max(pg.h || 0, blockH(text)) + GAP;
    });
    if (!blocks.length) blocks.push(...blocksFromMd(note.markdown || ''));
    if (!blocks.length) blocks.push({ p: 1, y: 0, text: '' });
    b.world = { strokes, blocks, mdSig: mdSig(note.markdown) };
    delete b.pages;
    return b.world;
  }
  /* 把正文切成一块块（按二级标题分，太长再按段落切开）
     多份课件的笔记里，每份课件以「## 📄 课件：文件名」开头：后面的块都记在那份课件名下（fn） */
  const FILE_H = /^##\s*📄\s*课件[:：]\s*(.+?)\s*$/;
  function blocksFromMd(md, startP = 1) {
    const text = String(md || '').trim();
    if (!text) return [];
    const parts = [];
    let buf = '', bufFn = null, curFn = null;
    const push = () => { if (buf.trim()) parts.push({ t: buf.trim(), fn: bufFn }); buf = ''; };
    for (const line of text.split('\n')) {
      if (/^##\s/.test(line)) push();
      const fm = line.match(FILE_H); if (fm) curFn = fm[1];
      if (!buf) bufFn = curFn;
      buf += (buf ? '\n' : '') + line;
      if (buf.length > 1400) {
        const cut = buf.lastIndexOf('\n', 1400);
        if (cut > 400) { parts.push({ t: buf.slice(0, cut).trim(), fn: bufFn }); buf = buf.slice(cut); }
      }
    }
    push();
    // 只有一行「📄 课件：…」的块并到下一块里
    for (let i = parts.length - 2; i >= 0; i--) if (FILE_H.test(parts[i].t) && !parts[i].t.includes('\n')) parts.splice(i, 2, { t: parts[i].t + '\n\n' + parts[i + 1].t, fn: parts[i + 1].fn });
    // 只有一个大标题（# 标题）的那一块并到下一块里，不然开头是一块几乎空白的板块
    if (parts.length > 1 && /^#\s[^\n]*$/.test(parts[0].t)) parts.splice(0, 2, { t: parts[0].t + '\n\n' + parts[1].t, fn: parts[1].fn });
    // 板块编号尽量用正文里的课件页码 [p.N]，左边课件才能对上；用过的页码不重复
    const used = new Set(), out = [];
    parts.forEach(({ t, fn }) => {
      const m = [...t.matchAll(/\[p\.?\s*(\d+)/g)].map(x => Number(x[1])).find(n => n >= 1 && !used.has(n));
      if (m) used.add(m);
      out.push(fn ? { p: m || 0, text: t, fn } : { p: m || 0, text: t });
    });
    let k = Math.max(startP - 1, ...used, out.length);
    out.forEach(b => { if (!b.p) b.p = ++k; });
    return out;
  }
  /* 这一块对应课件的第几页：编号 p 只是块的身份（手写跟着它走），多份课件时会撞号被改掉，
     不能直接当页码显示。先看块里有没有引用自己编号那页，没有就取第一个 [p.N]；一个都没有就不标。 */
  function pgOf(bl) {
    if (bl.pg) return bl.pg;
    const refs = [...String(bl.text || '').matchAll(/\[p\.?\s*(\d+)/g)].map(x => Number(x[1])).filter(n => n >= 1);
    return refs.includes(bl.p) ? bl.p : (refs[0] || null);
  }

  /* 多份课件的笔记：给每一块记上属于哪份课件（b.f）。
     有「📄 课件：文件名」标记的按名字对；老笔记没有标记，就看块里的英文词主要出自哪份课件，
     页码超出某份课件页数的不算它的；判断不出来就跟着上一块。 */
  function assignFiles(note, files) {
    if (!files || files.length < 2) return false;
    const wd = world(note);
    const ids = new Set(files.map(f => f.id));
    if (wd.blocks.every(b => ids.has(b.f))) return false;
    const norm = s => String(s || '').toLowerCase().replace(/\.[a-z0-9]{2,5}$/, '').replace(/[^a-z0-9一-鿿]+/g, '');
    const all = files;
    const byName = (fn, files) => {
      const k = norm(fn); if (!k) return null;
      return files.find(f => norm(f.name) === k) || files.find(f => { const n = norm(f.name); return n && (n.includes(k) || k.includes(n)); }) || null;
    };
    const words = s => String(s || '').toLowerCase().match(/[a-z][a-z-]{4,}/g) || [];
    // 没标记的块只可能来自生成过 AI 笔记的课件：后加进来、还没生成的课件不会分到老内容
    const ai = Array.isArray(note.aiFiles) ? files.filter(f => note.aiFiles.includes(f.id)) : [];
    if (ai.length) files = ai;
    const vocab = files.map(f => new Set(words(f.text)));
    const pages = files.map(f => f.pages || splitPages(f.text).length || 0);
    let prev = null;
    for (const b of wd.blocks) {
      if (ids.has(b.f)) { prev = b.f; continue; }
      let f = b.fn ? byName(b.fn, all) : null;
      if (!f) {
        const ws = [...new Set(words(b.text))].filter(w => !vocab.every(v => v.has(w)));
        const refs = [...String(b.text || '').matchAll(/\[p\.?\s*(\d+)/g)].map(m => Number(m[1]));
        const score = files.map((x, i) => refs.some(r => pages[i] && r > pages[i]) ? -1 : ws.filter(w => vocab[i].has(w)).length);
        const top = Math.max(...score);
        const cands = files.filter((x, i) => score[i] === top);
        f = top > 0 ? (cands.find(x => x.id === prev) || cands[0]) : null;
      }
      b.f = f ? f.id : (prev || files[0].id);
      prev = b.f;
    }
    return true;
  }
  /* 只看一份课件的那几块：画布照常读写 v.blocks / v.strokes / v.texts，
     commit() 再把改动并回整份笔记（别的课件的块、手写原样不动）。 */
  function scope(full, fileId) {
    const v = { blocks: full.blocks.filter(b => b.f === fileId), h: 0, mdSig: full.mdSig };
    const ps = new Set(v.blocks.map(b => b.p));
    v.strokes = full.strokes.filter(s => ps.has(s.p));
    v.texts = (full.texts || []).filter(t => ps.has(t.p));
    if (!v.blocks.length) v.blocks.push({ p: full.blocks.reduce((m, b) => Math.max(m, Number(b.p) || 0), 0) + 1, y: 0, text: '', f: fileId, ph: true });
    let ownB = new Set(v.blocks.filter(b => full.blocks.includes(b))), ownS = new Set(v.strokes), ownT = new Set(v.texts);
    v.commit = () => {
      // 整份笔记在别处被重新切过块（改了正文）：这份视图已经过期，不要拿旧的盖回去
      if (ownB.size && !full.blocks.some(b => ownB.has(b))) return;
      v.blocks.forEach(b => { b.f = fileId; });
      // 这份课件原来一块都没有时临时放的空白块：没写过东西就不存，免得以后生成的笔记上面多一块空白
      const keep = v.blocks.filter(b => !b.ph || String(b.text || '').trim() || v.strokes.some(s => s.p === b.p) || v.texts.some(t => t.p === b.p));
      keep.forEach(b => { delete b.ph; });
      const at = full.blocks.findIndex(b => ownB.has(b));
      const rest = full.blocks.filter(b => !ownB.has(b) && !v.blocks.includes(b));
      const i = at < 0 ? rest.length : full.blocks.slice(0, at).filter(b => !ownB.has(b)).length;
      full.blocks = [...rest.slice(0, i), ...keep, ...rest.slice(i)];
      full.strokes = full.strokes.filter(s => !ownS.has(s)).concat(v.strokes);
      full.texts = (full.texts || []).filter(t => !ownT.has(t)).concat(v.texts);
      full.mdSig = v.mdSig; full.h = Math.max(full.h || 0, v.h || 0);
      ownB = new Set(keep); ownS = new Set(v.strokes); ownT = new Set(v.texts);
    };
    return v;
  }
  const mdSig = s => { s = String(s || ''); let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return s.length + ':' + h; };

  /* 估算排版。手写永远跟着它所在的那一块走：块挪了多少，那一块的笔迹就挪多少。
     （以前每次打开笔记都先按估算高度排一次、再按实际高度排一次，中间笔迹没跟着挪，
       于是每打开一次手写就往上跑一截 —— 这是「手写和文字错位」的根源） */
  function layout(wd) {
    const oldY = new Map(wd.blocks.filter(b => typeof b.y === 'number').map(b => [b.p, b.y]));
    let y = 0;
    wd.blocks.forEach(bl => { bl.y = y; y += blockH(bl.text) + GAP; });
    wd.h = y;
    shiftInk(wd, oldY);
    return wd;
  }
  function shiftInk(wd, oldY) {
    const ny = new Map(wd.blocks.map(b => [b.p, b.y]));
    wd.strokes.forEach(s => {
      const oy = oldY.get(s.p), y2 = ny.get(s.p);
      if (oy == null || y2 == null || oy === y2) return;
      const d = y2 - oy; s.pts = s.pts.map(q => [q[0], q[1] + d, q[2]]);
    });
    // 打字文本框也跟着所在的那一块走
    (wd.texts || []).forEach(t => {
      const oy = oldY.get(t.p), y2 = ny.get(t.p);
      if (oy == null || y2 == null || oy === y2) return;
      t.y += y2 - oy;
    });
  }
  const sections = note => {
    const wd = world(note);
    return wd.blocks.map(bl => ({ p: bl.p, y: bl.y, text: bl.text, strokes: wd.strokes.filter(s => s.p === bl.p) }));
  };
  const hasInk = note => {
    try { return world(note).strokes.length > 0; } catch (e) { return false; }
  };
  const blockOf = (wd, y) => { let best = wd.blocks[0]; for (const b of wd.blocks) if (y >= b.y - 40) best = b; return best; };
  /* 在笔记最后接一段新内容：只新增板块，原来板块的编号（手写跟着编号走）一个都不改 */
  function appendMd(note, add) {
    const wd = world(note);
    const old = String(note.markdown || '').trim();
    note.markdown = old ? old + '\n\n' + add : add;
    const taken = new Set(wd.blocks.map(b => b.p));
    let next = Math.max(0, ...taken);
    const nb = blocksFromMd(add).map(b => { if (!b.p || taken.has(b.p)) b.p = ++next; else next = Math.max(next, b.p); taken.add(b.p); return { p: b.p, text: b.text }; });
    const last = wd.blocks[wd.blocks.length - 1];
    // 原来只有一块空白（还没写过正文）：直接换掉
    if (wd.blocks.length === 1 && !String(last.text || '').trim()) wd.blocks = [];
    if (wd.blocks.every(b => typeof b.y === 'number')) {
      const lb = wd.blocks[wd.blocks.length - 1];
      let y = Math.max(wd.h || 0, lb ? lb.y + blockH(lb.text) + GAP : 0);
      nb.forEach(b => { b.y = y; y += blockH(b.text) + GAP; wd.blocks.push(b); });
      wd.h = y;
    } else nb.forEach(b => wd.blocks.push(b));   // 位置还没排过：打开画布时会自动排（已有板块的位置不动）
    wd.mdSig = mdSig(note.markdown);
    return wd;
  }
  /* 在笔记中间插几段新内容：list = [{ i, md }]，i 是插在整份笔记第几块后面（0 = 最前面）。
     原来的块（文字、编号、手写）一个都不改，只多出新块；新块跟着前一块记在同一份课件名下。 */
  function insertMd(note, list) {
    const wd = world(note);
    const taken = new Set(wd.blocks.map(b => b.p));
    let next = Math.max(0, ...taken), n = 0;
    let doc = String(note.markdown || '').trim(), fallback = false;
    [...list].sort((a, b) => b.i - a.i).forEach(({ i, md }) => {
      md = String(md || '').trim(); if (!md) return;
      i = Math.max(0, Math.min(wd.blocks.length, i | 0));
      const ref = wd.blocks[i ? i - 1 : 0];
      const nb = blocksFromMd(md).map(b => { if (!b.p || taken.has(b.p)) b.p = ++next; else next = Math.max(next, b.p); taken.add(b.p); const o = { p: b.p, text: b.text }; if (ref && ref.f) o.f = ref.f; return o; });
      if (!nb.length) return;
      wd.blocks.splice(i, 0, ...nb);
      n += nb.length;
      // 正文里也插在同一个地方；找不到原文（块被按课件重排过）就用所有块重新拼
      if (!fallback) {
        const anchor = String((ref && ref.text) || '').trim();
        const at = anchor ? doc.indexOf(anchor) : -1;
        if (!i) doc = md + (doc ? '\n\n' + doc : '');
        else if (at >= 0) { const e = at + anchor.length; doc = doc.slice(0, e) + '\n\n' + md + doc.slice(e); }
        else fallback = true;
      }
    });
    if (!n) return 0;
    note.markdown = fallback ? wd.blocks.map(b => String(b.text || '').trim()).filter(Boolean).join('\n\n') : doc;
    // 重新排一次：后面的块往下挪，它们的手写跟着块一起挪
    layout(wd);
    wd.mdSig = mdSig(note.markdown);
    return n;
  }

  /* 把一块区域画成图（导出 / 交给 Gemini 认手写） */
  function inkImage(src, targetW = 1600, maxPx = 4.2e6, bold = 1, region) {
    const strokes = src.strokes || [];
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    if (region) { x0 = region.x0; y0 = region.y0; x1 = region.x1; y1 = region.y1; }
    else for (const s of strokes) for (const p of s.pts || []) {
      if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
    }
    if (!isFinite(x0)) return null;
    const pad = region ? 14 : 40;
    x0 -= pad; y0 -= pad; x1 += pad; y1 += pad;
    const bw = Math.max(80, x1 - x0), bh = Math.max(80, y1 - y0);
    let sc = targetW / bw;
    if (bw * bh * sc * sc > maxPx) sc = Math.sqrt(maxPx / (bw * bh));
    sc = Math.max(sc, .8);
    // 上面保底 0.8 倍之后，极长的板块还是可能超过 iOS 的画布上限（约 1600 万像素，超了就是一张白图）：最后硬性封顶一次
    if (bw * bh * sc * sc > 16e6) sc = Math.sqrt(16e6 / (bw * bh));
    const c = document.createElement('canvas');
    c.width = Math.round(bw * sc); c.height = Math.round(bh * sc);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
    ctx.translate(-x0 * sc, -y0 * sc);
    for (const s of strokes) drawStroke(ctx, s, sc, true, bold);
    return c;
  }
  const inkBox = src => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of (src && src.strokes) || []) for (const p of s.pts || []) {
      if (p[0] < x0) x0 = p[0]; if (p[0] > x1) x1 = p[0];
      if (p[1] < y0) y0 = p[1]; if (p[1] > y1) y1 = p[1];
    }
    return isFinite(x0) ? { x0, y0, x1, y1 } : null;
  };
  /* iOS Safari 对没挂在页面上的 canvas 调 toDataURL 有时会返回全白，先挂上去再截 */
  function shoot(canvas, mime, quality) {
    canvas.style.cssText = 'position:fixed;left:-99999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none';
    document.body.appendChild(canvas);
    let out;
    try { out = canvas.toDataURL(mime, quality); } finally { canvas.remove(); }
    return out;
  }

  /* ---------- 挂载 ---------- */
  let current = null;

  function mount(host, note, { course, onPageJump, fileId } = {}) {
    const onPageChange = null;   // 不再随滚动自动联动左边课件
    const full = world(note);
    // 只有出现还没排过的块（新加的、刚切出来的）才估算一次；排好的位置原样保留
    if (full.blocks.some(b => typeof b.y !== 'number')) layout(full);
    // 多份课件：只显示左边选中那份课件的块（每份课件各自从顶上排）
    const wd = fileId && full.blocks.some(b => b.f) ? scope(full, fileId) : full;
    const commit = () => { if (wd.commit) wd.commit(); };
    const P = Object.assign({ tool: 'select', color: INK[0], size: 3, penOnly: true }, pref());
    // 顺手把老页面里「第几页」的板书信息记下来，供左边课件联动
    // 每份笔记各记各的位置和缩放（以前是全局一个，换一份笔记会停在奇怪的地方）
    const savedView = null;   // 每次打开笔记都从最上面、100% 开始（不回到上次看到的位置）
    let view = Object.assign({ x: 0, y: -24, z: 1 }, savedView || {});
    const NS = { size: Math.min(24, Math.max(11, Number(P.noteSize) || 15)), bold: !!P.noteBold, ink: P.noteInk || '#1A2030' };

    host.innerHTML = `
      <div class="board-tools noprint">
        <div class="seg tools" role="group" aria-label="工具">
          <button data-tool="select" title="选择：双击改字、拖空白处移动（V）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 3l14 8-6 1.5L10 19z"/></svg><span class="lbl">选择</span></button>
          <button data-tool="hand" title="手：拖动画布（H / 按住空格）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 11V5.5a1.5 1.5 0 013 0V10m0-4.5a1.5 1.5 0 013 0V10m0-3a1.5 1.5 0 013 0v6.5A6.5 6.5 0 0110.5 20 5.5 5.5 0 015.6 17L3.8 13a1.4 1.4 0 012.4-1.4L8 14"/></svg><span class="lbl">手</span></button>
          <button data-tool="pen" title="笔（P；再点一下切成橡皮）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20l1-4L16.5 4.5a2.1 2.1 0 013 3L8 19z"/><path d="M14 7l3 3"/></svg><span class="lbl">笔</span></button>
          <button data-tool="hl" title="荧光笔"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 15l-3 3H3v-2l3-3"/><path d="M8 12l7.5-7.5a2 2 0 013 3L11 15z"/><path d="M14 21h7"/></svg><span class="lbl">荧光</span></button>
          <button data-tool="er" title="橡皮（E）"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 21h12"/><path d="M5.5 15.5l9-9a2 2 0 012.8 0l2.2 2.2a2 2 0 010 2.8L13 18H8z"/></svg><span class="lbl">橡皮</span></button>
          <button data-tool="text" title="文字（T）：点画布任意位置放一个文本框，直接打字"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 6V4h14v2"/><path d="M12 4v16"/><path d="M9 20h6"/></svg><span class="lbl">文字</span></button>
        </div>
        <div class="seg colors" role="group" aria-label="笔的颜色">${INK.map(c => `<button data-color="${c}" style="--sw:${c}" aria-label="颜色"></button>`).join('')}</div>
        <div class="seg sizes" role="group" aria-label="粗细"><button data-size="2" title="细" aria-label="细"><i style="--d:4px"></i></button><button data-size="3" title="中" aria-label="中"><i style="--d:7px"></i></button><button data-size="5" title="粗" aria-label="粗"><i style="--d:10px"></i></button></div>
        <div class="seg"><button data-act="undo" title="撤销（⌘Z · 两指轻点）" aria-label="撤销"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M4 9h10a6 6 0 010 12h-2"/></svg></button><button data-act="redo" title="重做（⇧⌘Z · 三指轻点）" aria-label="重做"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 14l5-5-5-5"/><path d="M20 9H10a6 6 0 000 12h2"/></svg></button></div>
        <div class="seg nav" role="group" aria-label="块">
          <button data-nav="-1" aria-label="上一块" title="上一块">‹</button>
          <span class="zoom-pct" id="ic-nav" title="第几块 / 共几块">1/1</span>
          <button data-nav="1" aria-label="下一块" title="下一块">›</button>
        </div>
        <div class="seg zoom" role="group" aria-label="缩放">
          <button data-zoom="-" title="缩小（⌘− · 捏合）" aria-label="缩小">−</button>
          <button data-zoom="fit" class="zoom-pct" id="b-zoom" title="点一下回到 100%">100%</button>
          <button data-zoom="+" title="放大（⌘+）" aria-label="放大">＋</button>
        </div>
        <span class="grow"></span>
        <button class="btn small ghost icon-btn" data-act="find" title="在笔记里找字（⌘F）" aria-label="查找"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="M20 20l-4.2-4.2"/></svg></button>
        <details class="more">
          <summary class="btn small">更多</summary>
          <div class="more-menu">
            <div class="mm-row"><span class="mm-lbl">笔记文字</span><button data-nfont="-" title="字小一点">A−</button><button data-nfont="+" title="字大一点">A+</button><button data-nbold="1" title="加粗"><b>B</b></button></div>
            <div class="mm-row"><span class="mm-lbl">文字颜色</span><button data-ncolor="#1A2030" class="nsw" style="--sw:#1A2030" aria-label="墨黑"></button><button data-ncolor="#2C47A5" class="nsw" style="--sw:#2C47A5" aria-label="蓝"></button><button data-ncolor="#B93434" class="nsw" style="--sw:#B93434" aria-label="红"></button></div>
            <button data-act="add" title="在最后加一块空白笔记">＋ 加一块空白</button>
            <button data-act="center" title="回到当前这一块">回到当前块</button>
            <label class="more-check"><input type="checkbox" id="b-pen" ${P.penOnly ? 'checked' : ''}>只用 Apple Pencil 写（手指只移动）</label>
            <button data-act="doc" title="按课件页码把要点排成一块块（手写都留着）">跟课件排页</button>
            <button data-act="export">导出手写图片</button>
            <button data-act="hw" title="用 Gemini 免费识别手写，整理后放进笔记">识别手写 → 笔记</button>
          </div>
        </details>
      </div>
      ${Device.touch && !pref().hintSeen ? `<div class="board-hint noprint">小技巧：Apple Pencil 在任何工具下都能直接写，写字时手掌压着屏幕也没关系 · 一指拖动、两指捏合缩放 · 两指轻点撤销、三指轻点重做 · 双击文字（或用笔点两下）就能改 <button class="btn small ghost" data-act="hint-x">知道了</button></div>` : ''}
      <div class="ic-stage" id="ic-stage">
        <div class="ic-world" id="ic-world"></div>
        <canvas class="ic-ink" id="ic-ink"></canvas>
        <canvas class="ic-live" id="ic-live"></canvas>
      </div>`;
    const hx = $('[data-act=hint-x]', host); if (hx) hx.onclick = () => { savePref({ hintSeen: 1 }); hx.parentElement.remove(); };

    const stage = $('#ic-stage', host), worldEl = $('#ic-world', host);
    const ink = $('#ic-ink', host), live = $('#ic-live', host);
    const ictx = ink.getContext('2d'), lctx = live.getContext('2d');
    let dpr = 1;
    let save = null;
    const saveView = () => {
      if (pref().views) savePref({ views: null });   // 以前存的「上次看到哪」清掉，不再记
    };
    let viewT = null;
    const persistView = () => { clearTimeout(viewT); viewT = setTimeout(saveView, 400); };
    let pending = false, cleaned = false, gone = false, mdDirty = false, saving = Promise.resolve();
    /* 存盘只写画板自己负责的字段：board（板块、手写、文本框都在 note.board.world 里），
       在板块上改过字时再加上 markdown（startEdit 改字会同步改正文）。
       以前是把打开画板时拿到的整条 note 写回去，会盖掉后台刚写进库的重点/测验（note.study）、别的设备同步来的改动。
       一次只存一份（排队），不然两次存盘交错时，后一次会拿库里的旧正文盖掉前一次刚写的正文。 */
    // 每个字段（board 除外）上次和库里对上时的样子，存盘后拷回时用来分辨「内存里有没有被别的模块改过」。
    // 转不成 JSON 的值给一个永远不相等的标记，当成「改过」，宁可不拷也不冲掉
    const snap = v => { try { return JSON.stringify(v); } catch (e) { return {}; } };
    const seen = {}; for (const k of Object.keys(note)) if (k !== 'board') seen[k] = snap(note[k]);
    const saveNow = () => (saving = saving.catch(() => {}).then(async () => {
      if (gone) return null;
      const withMd = mdDirty; mdDirty = false;
      let cur;
      try { cur = await DB.patch('notes', note.id, n => { n.board = note.board; if (withMd) n.markdown = note.markdown; }); }
      catch (e) { if (withMd) mdDirty = true; throw e; }
      // 笔记已经被删了：之后都不再存，免得把删掉的笔记又写回来
      if (!cur) { gone = true; pending = false; clearTimeout(save); return null; }
      // 库里最新的其他字段（重点/测验、标题、同步来的改动…）拷回内存，别处之后拿这个 note 整条写回时就不会用旧的盖掉。
      // board 不换：画布和撤销栈都抓着现在这个对象；正文刚又在画板上改过、还没存的话，也不拿库里的旧正文覆盖。
      // 只拷「内存里没人动过」的字段：这个 note 对象别的模块也拿着（问 AI 先把问题 push 进 note.chat、等回答完才存；
      // 测验先改 note.quizRun 再排队存），它们手上还没存的改动要是被库里的旧值冲掉，问题 / 进度就丢了
      for (const k of Object.keys(cur)) {
        if (k === 'board' || (k === 'markdown' && mdDirty)) continue;
        const mine = snap(note[k]), theirs = snap(cur[k]);
        if (mine === theirs) { seen[k] = theirs; continue; }   // 已经一样：只记下来，不换引用（别的模块可能正抓着这个子对象）
        if (mine !== seen[k]) continue;   // 打开画板之后内存里改过、库里还不是这个值：是别人还没存的改动，留着
        note[k] = cur[k]; seen[k] = theirs;
      }
      return cur;
    }));
    const persist = () => { commit(); if (gone) return; pending = true; clearTimeout(save); save = setTimeout(async () => { pending = false; saveView(); await saveNow(); }, 500); };
    // 最后一笔本来要等 0.5 秒才存：这期间切到别的 App 又被系统杀掉的话就丢了，所以一切到后台马上存
    const hideSave = e => { if ((e.type === 'pagehide' || document.visibilityState === 'hidden') && pending && !gone && !cleaned) { clearTimeout(save); pending = false; saveNow(); } };
    document.addEventListener('visibilitychange', hideSave); window.addEventListener('pagehide', hideSave);

    /* ---- 视图 ---- */
    let raf = 0;
    const applyView = () => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        worldEl.style.transform = `translate(${-view.x * view.z}px, ${-view.y * view.z}px) scale(${view.z})`;
        const lab = $('#b-zoom', host); if (lab) lab.textContent = Math.round(view.z * 100) + '%';
        paint();
      });
    };
    // 画布高度按「屏幕上还剩多少」算，保证整块都在可视区里，不用滚页面找
    const fitStage = () => {
      const offset = stage.getBoundingClientRect().top + (window.scrollY || 0);
      const avail = Math.max(360, window.innerHeight - offset - 16);
      if (Math.abs(stage.clientHeight - avail) > 4) stage.style.height = avail + 'px';
    };
    const resize = () => {
      fitStage();
      dpr = Math.min(2.5, window.devicePixelRatio || 1);
      const cw = Math.round(stage.clientWidth * dpr), ch = Math.round(stage.clientHeight * dpr);
      if (resize.done && ink.width === cw && ink.height === ch && live.width === cw && live.height === ch) return; // 尺寸没变：不清画布、不全量重画（第一次一定要画）
      resize.done = true;
      for (const c of [ink, live]) { c.width = cw; c.height = ch; }
      paint();
    };
    const toWorld = (cx, cy) => {
      const r = stage.getBoundingClientRect();
      return [view.x + (cx - r.left) / view.z, view.y + (cy - r.top) / view.z];
    };

    /* ---- 画 ---- */
    function paint() {
      const w = ink.width, h = ink.height;
      ictx.setTransform(1, 0, 0, 1, 0, 0);
      ictx.clearRect(0, 0, w, h); // 纯白画布：不画横线，整块都是写字的地方
      ictx.setTransform(view.z * dpr, 0, 0, view.z * dpr, -view.x * view.z * dpr, -view.y * view.z * dpr);
      // 只画看得见的笔画：长笔记几百笔时平移也不卡
      const vx0 = view.x, vy0 = view.y, vx1 = view.x + w / dpr / view.z, vy1 = view.y + h / dpr / view.z;
      for (const s of wd.strokes) {
        const b = strokeInfo(s).box;
        if (b[2] < vx0 || b[0] > vx1 || b[3] < vy0 || b[1] > vy1) continue;
        drawStroke(ictx, s, 1);
      }
      ictx.setTransform(1, 0, 0, 1, 0, 0);
    }

    /* ---- 板块（笔记文字）---- */
    const renderBlocks = () => {
      worldEl.innerHTML = wd.blocks.map((bl, i) => `<div class="ic-block" data-p="${bl.p}" data-i="${i}" style="top:${bl.y}px;width:${COL}px">
        ${bl.text ? `<div class="md"></div>` : `<div class="hint ic-empty">这一块还没有字，双击可以写</div>`}
        ${pgOf(bl) ? `<div class="ic-tag">P${pgOf(bl)}</div>` : ''}
      </div>`).join('');
      $$('.ic-block', worldEl).forEach((el, i) => {
        const bl = wd.blocks[i];
        if (bl.text) {
          const box = $('.md', el);
          // 页码引用 [p.3] 显示成小标签：点一下左边课件跳到那页；改字时不会被弄丢
          box.innerHTML = md(String(bl.text).replace(/\[p\.?\s*(\d+)(?:\s*[-–]\s*(\d+))?\]/g, (m, a, b2) => ` <span class="pref" data-ref="${m}" data-pg="${a}">p${a}${b2 ? '–' + b2 : ''}</span>`));
          $$('.pref', box).forEach(r => { r.contentEditable = 'false'; r.onclick = ev => { if (box.isContentEditable) return; ev.stopPropagation(); if (onPageJump) onPageJump(Number(r.dataset.pg)); }; });
        }
        el.addEventListener('dblclick', e => { e.preventDefault(); startEdit(i, e); });
        // 选块：点一下把它设为「当前块」（居中/联动用）
        el.addEventListener('pointerdown', () => { curBlock = i; });
      });
      curBlock = Math.min(curBlock, wd.blocks.length - 1);
      renderTexts();
    };

    /* ---- 文字工具：画布上任意位置的文本框（像 GoodNotes 的 T） ----
       存在 world.texts：{ id, p, x, y, text, size, c }，坐标是世界坐标，随缩放一起变；
       跟着所在那一块挪（shiftInk）。空的文本框离开编辑时自动删掉。 */
    wd.texts = wd.texts || [];
    function renderTexts() {
      $$('.ic-text', worldEl).forEach(el => el.remove());
      for (const t of wd.texts) worldEl.appendChild(textEl(t));
    }
    function textEl(t) {
      const el = document.createElement('div');
      el.className = 'ic-text'; el.dataset.id = t.id;
      el.style.left = t.x + 'px'; el.style.top = t.y + 'px';
      el.style.setProperty('--tsize', (t.size || 16) + 'px'); el.style.setProperty('--tc', shown(t.c || '#1A2030'));
      el.innerHTML = `<span class="ic-grip" title="拖动移动位置" aria-hidden="true">⠿</span><button class="ic-tx-del" title="删除这个文本框" aria-label="删除这个文本框">×</button><div class="ic-tx-body"></div>`;
      const body = $('.ic-tx-body', el); body.textContent = t.text || '';
      body.addEventListener('pointerdown', e => { if (['pen', 'hl', 'er'].includes(P.tool)) return; e.stopPropagation(); if (!body.isContentEditable) { e.preventDefault(); editText(t, el, e); } });
      $('.ic-tx-del', el).addEventListener('pointerdown', e => { e.stopPropagation(); e.preventDefault(); removeText(t); });
      // 拖着左上角的小点挪位置
      const grip = $('.ic-grip', el);
      grip.addEventListener('pointerdown', e => {
        e.stopPropagation(); e.preventDefault();
        try { grip.setPointerCapture(e.pointerId); } catch (err) {}
        const sx = e.clientX, sy = e.clientY, ox = t.x, oy = t.y;
        const mv = ev => { t.x = ox + (ev.clientX - sx) / view.z; t.y = oy + (ev.clientY - sy) / view.z; el.style.left = t.x + 'px'; el.style.top = t.y + 'px'; };
        const up = () => { grip.removeEventListener('pointermove', mv); grip.removeEventListener('pointerup', up); grip.removeEventListener('pointercancel', up); const b = blockOf(wd, t.y); t.p = b ? b.p : t.p; persist(); };
        grip.addEventListener('pointermove', mv); grip.addEventListener('pointerup', up); grip.addEventListener('pointercancel', up);
      });
      return el;
    }
    function editText(t, el, ev) {
      const body = $('.ic-tx-body', el);
      el.classList.add('editing');
      body.contentEditable = 'plaintext-only';
      if (body.contentEditable !== 'plaintext-only') body.contentEditable = 'true';
      body.spellcheck = false;
      body.focus();
      try {
        const sel = window.getSelection(); let range = null;
        if (ev && document.caretRangeFromPoint) range = document.caretRangeFromPoint(ev.clientX, ev.clientY);
        if (!range || !body.contains(range.startContainer)) { range = document.createRange(); range.selectNodeContents(body); range.collapse(false); }
        sel.removeAllRanges(); sel.addRange(range);
      } catch (e) {}
      const done = () => {
        body.removeEventListener('blur', done);
        body.contentEditable = 'false'; el.classList.remove('editing');
        t.text = body.innerText.replace(/\n+$/, '');
        if (!t.text.trim()) { removeText(t, true); return; }
        persist();
      };
      body.addEventListener('blur', done);
      body.addEventListener('keydown', k => { if (k.key === 'Escape') { k.preventDefault(); body.blur(); } k.stopPropagation(); });
    }
    function addText(cx, cy) {
      const [x, y] = toWorld(cx, cy);
      const b = blockOf(wd, y);
      const t = { id: 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5), p: b ? b.p : null, x: Math.round(x), y: Math.round(y - 10), text: '', size: Math.round(NS.size + 1), c: P.tool === 'text' && P.color ? P.color : NS.ink };
      wd.texts.push(t);
      const el = textEl(t); worldEl.appendChild(el);
      undo.push({ type: 'text', t }); redo.length = 0;
      editText(t, el, null);
    }
    function removeText(t, quiet) {
      wd.texts = wd.texts.filter(x => x !== t);
      const el = $(`.ic-text[data-id="${t.id}"]`, worldEl);
      // 正在打字时直接点 ×：先把刚打的字收下来，撤销时才找得回
      if (el && !quiet) { const b = $('.ic-tx-body', el); if (b && b.isContentEditable) t.text = b.innerText.replace(/\n+$/, ''); }
      if (el) el.remove();
      // 有字的文本框删掉后能用「撤销」找回（以前一碰 × 就没了）
      if (!quiet && (t.text || '').trim()) { undo.push({ type: 'deltext', t }); redo.length = 0; }
      persist(); if (!quiet) toast((t.text || '').trim() ? '删掉了文本框（点撤销可以找回）' : '删掉了文本框', 2200);
    }

    let curBlock = 0;

    /* 用真实渲染高度重排：估计值要么留大空隙、要么重叠，量一次最准。手写跟着块一起挪。 */
    function relayout() {
      const els = $$('.ic-block', worldEl);
      // 画布被藏起来（切到别的分栏 / 还没显示）时量出来全是 0，这时重排会把手写全挪乱
      if (!els.length || els.some(el => !el.offsetHeight)) { paint(); return; }
      const oldY = new Map(wd.blocks.map(b => [b.p, b.y]));
      let y = 0;
      wd.blocks.forEach((bl, i) => {
        bl.y = y;
        y += (els[i] ? els[i].offsetHeight + 56 : blockH(bl.text) + GAP);
      });
      wd.h = y;
      els.forEach((el, i) => { el.style.top = wd.blocks[i].y + 'px'; });
      shiftInk(wd, oldY);
      updateNav();
      paint();
    }

    function startEdit(i, ev) {
      if (P.tool !== 'select') return;
      const el = $$('.ic-block', worldEl)[i]; if (!el) return;
      let body = $('.md', el);
      if (!body || !body.textContent.trim() && !wd.blocks[i].text) {
        el.innerHTML = '<div class="md"></div>' + (pgOf(wd.blocks[i]) ? '<div class="ic-tag">P' + pgOf(wd.blocks[i]) + '</div>' : '');
        body = $('.md', el);
      }
      const before = wd.blocks[i].text || '';
      body.contentEditable = 'true'; body.spellcheck = false; body.classList.add('editing'); body.focus();
      const snap = htmlToMd(body);           // 进入编辑时的样子：没改就什么都不动
      // 光标落在你双击的地方，不要跳到末尾
      try {
        let range = null;
        if (ev && document.caretRangeFromPoint) range = document.caretRangeFromPoint(ev.clientX, ev.clientY);
        else if (ev && document.caretPositionFromPoint) { const cp = document.caretPositionFromPoint(ev.clientX, ev.clientY); if (cp) { range = document.createRange(); range.setStart(cp.offsetNode, cp.offset); } }
        const sel = window.getSelection();
        if (range && body.contains(range.startContainer)) { sel.removeAllRanges(); sel.addRange(range); }
      } catch (err) {}
      // 编辑时块会变高：实时把下面的块推开，不会盖住
      const grow = () => requestAnimationFrame(relayout);
      body.addEventListener('input', grow);
      const finish = async () => {
        body.removeEventListener('blur', finish);
        body.removeEventListener('input', grow);
        body.contentEditable = 'false'; body.classList.remove('editing');
        const newMd = htmlToMd(body);
        if (newMd === snap) { renderBlocks(); relayout(); return; }
        let doc = String(note.markdown || '');
        const at = before ? doc.indexOf(before) : -1;
        if (at >= 0) doc = doc.slice(0, at) + newMd + doc.slice(at + before.length);   // 不用 replace：正文里的 $ 会被当成特殊符号
        else {
          // 这一块不是从正文原样切出来的（比如按课件重排过）：用所有板块重新拼出正文，避免越改越重复
          wd.blocks[i].text = newMd;
          commit();
          doc = full.blocks.map(b => String(b.text || '').trim()).filter(Boolean).join('\n\n');
        }
        note.markdown = doc;
        mdDirty = true;   // 正文改了，下次存盘要把 markdown 一起写
        wd.blocks[i].text = newMd;
        wd.mdSig = mdSig(doc);
        renderBlocks(); relayout(); persist();
        toast('改好了', 1200);
      };
      body.addEventListener('blur', finish);
      body.addEventListener('keydown', ev => {
        if (ev.key === 'Escape' || ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter')) { ev.preventDefault(); body.blur(); }
      });
    }

    /* ---- 工具 ---- */
    const syncTools = () => {
      $$('[data-tool]', host).forEach(b => b.classList.toggle('on', b.dataset.tool === P.tool));
      $$('[data-color]', host).forEach(b => b.classList.toggle('on', b.dataset.color === P.color));
      $$('[data-size]', host).forEach(b => b.classList.toggle('on', Number(b.dataset.size) === P.size));
      const draw = ['pen', 'hl', 'er'].includes(P.tool);
      stage.classList.toggle('mode-select', P.tool === 'select');
      stage.classList.toggle('mode-hand', P.tool === 'hand');
      stage.classList.toggle('mode-ink', draw);
      stage.classList.toggle('mode-text', P.tool === 'text');
      stage.style.cursor = P.tool === 'hand' ? 'grab' : draw ? 'crosshair' : P.tool === 'text' ? 'text' : 'default';
      window.dispatchEvent(new Event('tk:tool'));
      $$('[data-nbold]', host).forEach(b => b.classList.toggle('on', NS.bold));
      $$('[data-ncolor]', host).forEach(b => { b.classList.toggle('on', b.dataset.ncolor === NS.ink); b.style.setProperty('--sw', shown(b.dataset.ncolor)); });
      $$('[data-color]', host).forEach(b => b.style.setProperty('--sw', shown(b.dataset.color)));
      host.style.setProperty('--note-size', NS.size + 'px');
      host.style.setProperty('--note-weight', NS.bold ? '600' : '400');
      host.style.setProperty('--note-ink', shown(NS.ink));
    };
    let prevTool = 'pen';
    // 课件上的手写和这里用同一份工具：工具栏显示着的时候，以它为准
    window.TkBoard = {
      host, get tool() { return P.tool; }, get color() { return P.color; }, get size() { return P.size; },
      set(patch) {
        if (patch.color) P.color = patch.color;
        if (patch.tool) { if (patch.tool === 'pen' || patch.tool === 'hl') prevTool = patch.tool; P.tool = patch.tool; }
        savePref({ tool: P.tool, color: P.color }); syncTools();
      },
    };
    $$('[data-tool]', host).forEach(b => b.onclick = () => {
      const t = b.dataset.tool;
      if (t === 'select' || t === 'hand' || t === 'text') { P.tool = t; savePref({ tool: t }); syncTools(); return; }
      if (t === P.tool && t !== 'er') { prevTool = t; P.tool = 'er'; }
      else if (t === 'er' && P.tool === 'er') P.tool = prevTool;
      else { if (t !== 'er') prevTool = t; P.tool = t; }
      savePref({ tool: P.tool }); syncTools();
    });
    $$('[data-color]', host).forEach(b => b.onclick = () => { P.color = b.dataset.color; if (P.tool === 'er') P.tool = 'pen'; savePref({ color: P.color, tool: P.tool }); syncTools(); });
    $$('[data-size]', host).forEach(b => b.onclick = () => { P.size = Number(b.dataset.size); savePref({ size: P.size }); syncTools(); });
    $('#b-pen', host).onchange = e => { P.penOnly = e.target.checked; savePref({ penOnly: P.penOnly }); };
    $$('[data-nfont]', host).forEach(b => b.onclick = () => { NS.size = Math.min(24, Math.max(11, NS.size + (b.dataset.nfont === '+' ? 1.5 : -1.5))); savePref({ noteSize: NS.size }); syncTools(); renderBlocks(); requestAnimationFrame(relayout); });
    $$('[data-nbold]', host).forEach(b => b.onclick = () => { NS.bold = !NS.bold; savePref({ noteBold: NS.bold }); syncTools(); requestAnimationFrame(relayout); });
    $$('[data-ncolor]', host).forEach(b => b.onclick = () => { NS.ink = b.dataset.ncolor; savePref({ noteInk: NS.ink }); syncTools(); });

    /* ---- 缩放 ---- */
    const zoomAt = (k, cx, cy) => {
      const r = stage.getBoundingClientRect();
      const px = cx == null ? r.width / 2 : cx - r.left, py = cy == null ? r.height / 2 : cy - r.top;
      const wx = view.x + px / view.z, wy = view.y + py / view.z;
      const z = Math.min(3, Math.max(.2, view.z * k));
      if (z === view.z) return;
      view.z = z; view.x = wx - px / z; view.y = wy - py / z;
      applyView(); persistView();
    };
    $$('[data-zoom]', host).forEach(b => b.onclick = () => {
      const z = b.dataset.zoom;
      if (z === 'fit') { zoomTo(1); return; }
      zoomAt(z === '+' ? 1.2 : 1 / 1.2);
    });
    // 回到 100%：以画布中心为准，不会突然跳到别处
    const zoomTo = z => zoomAt(Math.min(3, Math.max(.2, z)) / view.z);

    stage.addEventListener('wheel', e => {
      if (e.ctrlKey || e.metaKey || e.altKey) { e.preventDefault(); zoomAt(Math.exp(-e.deltaY * 0.0022), e.clientX, e.clientY); return; }
      // 普通滚轮 = 平移画布（这是无限画布，页面本身不滚）
      e.preventDefault();
      view.x += (e.shiftKey ? e.deltaY : e.deltaX) / view.z;
      view.y += (e.shiftKey ? 0 : e.deltaY) / view.z;
      applyView(); persistView(); notify();
    }, { passive: false });

    /* ---- 画 / 拖 ----
       手势规则（iPad 和 Mac 一样）：
       · 笔 / 鼠标左键：按当前工具写、涂、擦
       · 一根手指（开了「只用笔写」）/ 手工具 / 空格 / 中键 / 选择模式拖空白处：移动画布
       · 两根手指：捏合缩放 + 一起拖动；两指轻点 = 撤销，三指轻点 = 重做 */
    let cur = null, pan = null, spaceTmp = null;
    const pos = e => {
      const [x, y] = toWorld(e.clientX, e.clientY);
      return [x, y, e.pointerType === 'pen' ? (e.pressure || .5) : .5];
    };
    const allowed = e => {
      if (e.pointerType === 'pen') return true;
      if (e.pointerType === 'touch') return !P.penOnly;
      return e.button === 0 || e.buttons === 1;
    };
    const liveClear = () => { lctx.setTransform(1, 0, 0, 1, 0, 0); lctx.clearRect(0, 0, live.width, live.height); };
    const liveDraw = () => {
      liveClear();
      if (!cur || cur.er) return;
      lctx.setTransform(view.z * dpr, 0, 0, view.z * dpr, -view.x * view.z * dpr, -view.y * view.z * dpr);
      drawStroke(lctx, cur.s, 1);
      lctx.setTransform(1, 0, 0, 1, 0, 0);
    };

    const startPan = e => {
      try { stage.setPointerCapture(e.pointerId); } catch (err) {}
      pan = { id: e.pointerId, touch: e.pointerType === 'touch', t: Date.now(), x: e.clientX, y: e.clientY, vx: view.x, vy: view.y, moved: false };
      stage.classList.add('panning');
    };
    // 触屏：记下每根手指，用来做捏合和多指轻点
    const touches = new Map();
    let pinch = null, tap = null, touchLock = false, lastTap = null;
    const mid2 = () => { const [a, b] = [...touches.values()]; return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, d: Math.hypot(a.x - b.x, a.y - b.y) || 1 }; };
    // 手掌 / 卡住的触点：
    //  · 新的「第一根手指」落下时，之前记着的触点一定都已经抬起了（抬起事件可能落在画布外没收到），先清空，
    //    不然 touchLock 会一直开着，画布就再也拖不动了；
    //  · 笔一落下（PenGuard 发 tk:pendown），正在按着的手指全部当手掌作废，手掌刚才拖动 / 缩放画布的那一下也撤回。
    const dropTouches = restore => {
      if (restore && pan && pan.touch && Date.now() - pan.t < 900) { view.x = pan.vx; view.y = pan.vy; applyView(); }
      if (restore && pinch && pinch.v0 && Date.now() - pinch.t < 900) { view.x = pinch.v0.x; view.y = pinch.v0.y; view.z = pinch.v0.z; applyView(); }
      touches.clear(); pinch = null; tap = null; touchLock = false;
      if (pan && pan.touch) { pan = null; stage.classList.remove('panning'); }
      if (cur && cur.touch) { cur = null; liveClear(); }
    };
    const onPenDown = () => { if (!host.isConnected) { window.removeEventListener('tk:pendown', onPenDown); return; } if (touches.size || (pan && pan.touch) || (cur && cur.touch)) dropTouches(true); };
    window.addEventListener('tk:pendown', onPenDown);
    stage.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'touch') return;
      if (e.isPrimary && touches.size) dropTouches(false);
      touches.set(e.pointerId, { x: e.clientX, y: e.clientY, x0: e.clientX, y0: e.clientY });
      if (touches.size === 1) tap = { n: 1, t: Date.now(), moved: false };
      else if (tap) tap.n = Math.max(tap.n, touches.size);
      if (touches.size >= 2) {
        // 第二根手指落下：取消单指拖动和正在写的那一笔（手指写的），改成捏合
        // 先记下单指拖动开始时画布在哪（以前先把 pan 清掉再读，读到的永远是被手掌拖偏之后的位置，恢复不回去）
        const pan0 = pan && pan.touch && Date.now() - pan.t < 900 ? { x: pan.vx, y: pan.vy } : null; // 拖了很久的是正经平移，不往回弹
        pan = null; touchLock = true;
        if (cur && !cur.er && cur.touch) { cur = null; liveClear(); }
        const m = mid2(), r = stage.getBoundingClientRect();
        pinch = { t: Date.now(), v0: { x: pan0 ? pan0.x : view.x, y: pan0 ? pan0.y : view.y, z: view.z }, d: m.d, z: view.z, wx: view.x + (m.x - r.left) / view.z, wy: view.y + (m.y - r.top) / view.z };
      }
    }, true);
    stage.addEventListener('pointermove', e => {
      if (e.pointerType !== 'touch' || !touches.has(e.pointerId)) return;
      const t = touches.get(e.pointerId); t.x = e.clientX; t.y = e.clientY;
      if (tap && Math.hypot(t.x - t.x0, t.y - t.y0) > 12) tap.moved = true;
      if (pinch && touches.size >= 2) {
        e.preventDefault();
        const m = mid2(), r = stage.getBoundingClientRect();
        view.z = Math.min(3, Math.max(.2, pinch.z * m.d / pinch.d));
        view.x = pinch.wx - (m.x - r.left) / view.z;
        view.y = pinch.wy - (m.y - r.top) / view.z;
        applyView();
      }
    }, true);
    const touchUp = e => {
      if (e.pointerType !== 'touch' || !touches.has(e.pointerId)) return;
      touches.delete(e.pointerId);
      if (touches.size < 2 && pinch) { pinch = null; persistView(); notify(); }
      if (touches.size === 0) {
        if (tap && !tap.moved && e.type === 'pointerup' && Date.now() - tap.t < 320) {
          // 刚用笔写过（1.5 秒内）的多指轻点多半是手掌抬起，不当成撤销 / 重做
          if (!(typeof PenGuard !== 'undefined' && PenGuard.recent(1500))) { if (tap.n === 2) doUndo(true); else if (tap.n >= 3) doRedo(true); }
        }
        tap = null; touchLock = false;
      }
    };
    stage.addEventListener('pointerup', touchUp, true);
    stage.addEventListener('pointercancel', touchUp, true);
    // 手指拖到画布外面才抬起：画布收不到 pointerup，在 window 上补收
    const winUp = e => { if (!host.isConnected) { window.removeEventListener('pointerup', winUp); window.removeEventListener('pointercancel', winUp); return; } if (!stage.contains(e.target)) touchUp(e); };
    window.addEventListener('pointerup', winUp);
    window.addEventListener('pointercancel', winUp);

    // 移动画布：在整块舞台上接（选择模式下笔画层不接事件，拖空白处也要能挪）
    stage.addEventListener('pointerdown', e => {
      if (pan || cur) return;
      if (e.pointerType === 'touch' && touchLock) return;
      const editing = e.target.closest && e.target.closest('.md.editing');
      if (editing) return;
      const onBlock = e.target.closest && e.target.closest('.ic-block');
      if (e.target.closest && e.target.closest('.ic-text')) return;   // 文本框自己处理（编辑 / 拖动）
      // 正在改字时点了别处：先把改动收下（下面会 preventDefault，浏览器就不会自己失焦了）
      const ae = document.activeElement;
      if (ae && ae.isContentEditable && stage.contains(ae)) ae.blur();
      const drawTool = ['pen', 'hl', 'er'].includes(P.tool);
      const wantsPan = P.tool === 'hand' || spaceTmp || e.button === 1 || P.tool === 'text'
        || (e.pointerType === 'touch' && (P.penOnly || !drawTool))
        || (P.tool === 'select' && !onBlock && e.pointerType !== 'pen');
      if (!wantsPan) return;
      // 触屏在块上：判断双击（自己判断，触屏上浏览器的 dblclick 不可靠）
      if (e.pointerType === 'touch' && onBlock && P.tool === 'select') {
        const now = Date.now();
        if (lastTap && now - lastTap.t < 320 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 24) {
          lastTap = null; e.preventDefault(); startEdit(Number(onBlock.dataset.i), e); return;
        }
        lastTap = { t: now, x: e.clientX, y: e.clientY };
      }
      e.preventDefault();
      startPan(e);
    });
    stage.addEventListener('pointermove', e => {
      if (!pan || e.pointerId !== pan.id) return;
      if (touchLock && e.pointerType === 'touch') { pan = null; return; }
      if (Math.abs(e.clientX - pan.x) + Math.abs(e.clientY - pan.y) > 3) pan.moved = true;
      view.x = pan.vx - (e.clientX - pan.x) / view.z;
      view.y = pan.vy - (e.clientY - pan.y) / view.z;
      applyView();
    });
    const panEnd = e => {
      if (!pan || (e && e.pointerId !== pan.id)) return;
      const tap = !pan.moved && P.tool === 'text' && !spaceTmp && e && e.type === 'pointerup' && !touchLock;
      const at = pan;
      pan = null; stage.classList.remove('panning'); persistView(); notify();
      // 文字工具：点一下（没拖动）就在这里放一个文本框
      if (tap) addText(at.x, at.y);
    };
    stage.addEventListener('pointerup', panEnd);
    stage.addEventListener('pointercancel', panEnd);

    const inkDown = (e, el, tool, extra) => {
      e.preventDefault(); e.stopPropagation();
      try { el.setPointerCapture(e.pointerId); } catch (err) {}
      const p = pos(e);
      const blk = blockOf(wd, p[1]);
      curBlock = wd.blocks.indexOf(blk);
      if (tool === 'er') { cur = Object.assign({ er: true, id: e.pointerId, removed: [] }, extra); eraseAt(p, cur); return; }
      cur = Object.assign({ id: e.pointerId, t0: Date.now(), touch: e.pointerType === 'touch', s: { tool, c: tool === 'hl' ? '#FFD400' : P.color, w: tool === 'hl' ? 18 : P.size, pts: [p], p: blk ? blk.p : null } }, extra);
      liveDraw();
    };
    ink.addEventListener('pointerdown', e => {
      if (P.tool === 'hand' || P.tool === 'select' || P.tool === 'text' || spaceTmp || e.button === 1) return; // 交给上面的「移动画布」
      if (!allowed(e)) return;
      if (e.pointerType === 'touch' && (touchLock || touches.size > 1)) return;
      inkDown(e, ink, P.tool);
    });
    // Apple Pencil 在「选择」「手」模式下也直接写字（跟 GoodNotes 一样，笔永远是笔），
    // 不会因为手掌不小心点到了别的工具，笔就写不出来了。
    // 选择模式下用笔在文字上快速点两下 = 改字（双击）。
    let penTap = null;
    stage.addEventListener('pointerdown', e => {
      if (e.pointerType !== 'pen' || cur) return;
      if (!(P.tool === 'select' || P.tool === 'hand') || spaceTmp) return;
      const t = e.target;
      if (t.closest && (t.closest('.ic-text') || t.closest('.md.editing'))) return;
      const blockEl = t.closest && t.closest('.ic-block');
      inkDown(e, stage, ['pen', 'hl'].includes(prevTool) ? prevTool : 'pen', { viaStage: true, sel: P.tool === 'select', blockEl, x: e.clientX, y: e.clientY });
    }, true);
    stage.addEventListener('pointermove', e => { if (cur && cur.viaStage && e.pointerId === cur.id) inkMove(e); });
    stage.addEventListener('pointerup', e => { if (cur && cur.viaStage && e.pointerId === cur.id) end(e); });
    stage.addEventListener('pointercancel', e => { if (cur && cur.viaStage && e.pointerId === cur.id) end(e); });
    const inkMove = e => {
      if (!cur || e.pointerId !== cur.id) return;
      e.preventDefault();
      const co = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
      const evs = co.length ? co : [e];
      let added = false;
      for (const ev of evs) {
        const p = pos(ev);
        if (cur.er) { eraseAt(p, cur); continue; }
        const pts = cur.s.pts, last = pts[pts.length - 1];
        if (Math.hypot(p[0] - last[0], p[1] - last[1]) < .7 / view.z) continue;
        pts.push(p); added = true;
      }
      if (added && !liveRaf) liveRaf = requestAnimationFrame(() => { liveRaf = 0; liveDraw(); });
    };
    ink.addEventListener('pointermove', e => { if (cur && !cur.viaStage) inkMove(e); });
    let liveRaf = 0;
    const end = e => {
      if (!cur || (e && e.pointerId !== cur.id)) return;
      if (cur.er) { if (cur.removed.length) { undo.push({ type: 'erase', strokes: cur.removed }); redo.length = 0; persist(); paint(); } }
      else {
        wd.strokes.push(cur.s);
        undo.push({ type: 'add', stroke: cur.s }); redo.length = 0;
        paint(); persist();
        // 选择模式下用笔在文字块上快速点两下：撤回这两个小点，进入改字
        if (cur.sel && cur.blockEl) {
          const ps = cur.s.pts, xs = ps.map(q => q[0]), ys = ps.map(q => q[1]);
          const tiny = Math.max(...xs) - Math.min(...xs) < 4 && Math.max(...ys) - Math.min(...ys) < 4 && Date.now() - cur.t0 < 300;
          if (tiny && penTap && Date.now() - penTap.t < 380 && Math.hypot(cur.x - penTap.x, cur.y - penTap.y) < 24 && penTap.el === cur.blockEl) {
            wd.strokes = wd.strokes.filter(s => s !== cur.s && s !== penTap.s);
            undo.splice(-2, 2); paint(); persist();
            const i = Number(cur.blockEl.dataset.i), ev = { clientX: cur.x, clientY: cur.y };
            penTap = null; liveClear(); cur = null;
            startEdit(i, ev); return;
          }
          penTap = tiny ? { t: Date.now(), x: cur.x, y: cur.y, el: cur.blockEl, s: cur.s } : null;
        }
      }
      cancelAnimationFrame(liveRaf); liveRaf = 0;
      liveClear(); cur = null;
    };
    ink.addEventListener('pointerup', e => { if (cur && !cur.viaStage) end(e); });
    ink.addEventListener('pointercancel', e => { if (cur && !cur.viaStage) end(e); });
    function eraseAt(p, c) {
      const r = 14 / view.z;
      const keep = [];
      let hit = false;
      for (const s of wd.strokes) {
        const bx = strokeInfo(s).box;
        const near = p[0] > bx[0] - r && p[0] < bx[2] + r && p[1] > bx[1] - r && p[1] < bx[3] + r;
        if (near && s.pts.some(q => Math.hypot(q[0] - p[0], q[1] - p[1]) < r + s.w / 2)) { c.removed.push(s); hit = true; } else keep.push(s);
      }
      if (hit) { wd.strokes = keep; paint(); }
    }

    /* ---- 撤销 ---- */
    const undo = [], redo = [];
    const doUndo = quiet => {
      const a = undo.pop(); if (!a) { if (!quiet) toast('没有可以撤销的'); return; }
      if (a.type === 'add') wd.strokes = wd.strokes.filter(s => s !== a.stroke);
      else if (a.type === 'text') { wd.texts = wd.texts.filter(x => x !== a.t); renderTexts(); }
      else if (a.type === 'deltext') { if (!wd.texts.includes(a.t)) wd.texts.push(a.t); renderTexts(); }
      else wd.strokes.push(...a.strokes);
      redo.push(a); paint(); persist(); if (quiet) toast('已撤销', 900);
    };
    const doRedo = quiet => {
      const a = redo.pop(); if (!a) { if (!quiet) toast('没有可以重做的'); return; }
      if (a.type === 'add') wd.strokes.push(a.stroke);
      else if (a.type === 'text') { if (!wd.texts.includes(a.t)) wd.texts.push(a.t); renderTexts(); }
      else if (a.type === 'deltext') { wd.texts = wd.texts.filter(x => x !== a.t); renderTexts(); }
      else wd.strokes = wd.strokes.filter(s => !a.strokes.includes(s));
      undo.push(a); paint(); persist(); if (quiet) toast('已重做', 900);
    };
    $('[data-act=undo]', host).onclick = () => doUndo();
    $('[data-act=redo]', host).onclick = () => doRedo();

    /* ---- 键盘 ---- */
    const onKey = e => {
      if (!host.isConnected) { document.removeEventListener('keydown', onKey); document.removeEventListener('keyup', onUp); return; }
      const t = e.target;
      if (t && (/input|textarea|select/i.test(t.tagName) || t.isContentEditable)) return;
      if ((e.metaKey || e.ctrlKey) && (e.key === '=' || e.key === '+' || e.key === '-' || e.key === '0')) {
        e.preventDefault();
        if (e.key === '0') zoomTo(1); else zoomAt(e.key === '-' ? 1 / 1.2 : 1.2);
        return;
      }
      if (e.code === 'Space' && !spaceTmp) { spaceTmp = P.tool; P.tool = 'hand'; syncTools(); e.preventDefault(); return; }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'f') { e.preventDefault(); findModal(); return; }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? doRedo(true) : doUndo(true); return; }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === 'e') { P.tool = 'er'; syncTools(); }
      else if (k === 't') { P.tool = 'text'; syncTools(); }
      else if (k === 'v') { P.tool = 'select'; syncTools(); }
      else if (k === 'h') { P.tool = 'hand'; syncTools(); }
      else if (k === 'p') { P.tool = 'pen'; syncTools(); }
    };
    const onUp = e => { if (e.code === 'Space' && spaceTmp) { P.tool = spaceTmp; spaceTmp = null; syncTools(); } };
    document.addEventListener('keydown', onKey);
    document.addEventListener('keyup', onUp);

    /* ---- 加块 / 排版 / 导出 ---- */
    $('[data-act=add]', host).onclick = () => {
      const maxP = [...full.blocks, ...wd.blocks].reduce((m, b) => Math.max(m, Number(b.p) || 0), 0);
      wd.blocks.push({ p: maxP + 1, y: wd.h || 0, text: '' });
      renderBlocks(); relayout(); persist();
      gotoBlock(wd.blocks.length - 1);
    };
    const centerBtn = $('[data-act=center]', host);
    if (centerBtn) centerBtn.onclick = () => gotoBlock(curBlock);
    function updateNav() {
      const el = $('#ic-nav', host); if (!el) return;
      el.textContent = (Math.min(curBlock, wd.blocks.length - 1) + 1) + '/' + wd.blocks.length;
    }
    $$('[data-nav]', host).forEach(b => b.onclick = () => {
      const i = Math.max(0, Math.min(wd.blocks.length - 1, curBlock + Number(b.dataset.nav)));
      curBlock = i; gotoBlock(i); updateNav();
    });

    async function gotoBlock(i, smooth) {
      const bl = wd.blocks[Math.max(0, Math.min(i, wd.blocks.length - 1))]; if (!bl) return;
      curBlock = wd.blocks.indexOf(bl); updateNav();
      view.y = bl.y - 24;
      view.x = centerX();
      applyView(); persistView(); notify();
    }

    async function docLayout(quiet) {
      const files = (await Promise.all((note.sourceFileIds || []).map(id => DB.get('files', id)))).filter(Boolean);
      // 只看一份课件时：只排这份课件自己的块，页码对的是这份课件
      const f = wd.commit ? files.find(x => x.id === fileId) : files.find(x => /\.pdf$/i.test(x.name) && x.pages) || files.find(x => x.pages);
      if (!f) { if (!quiet) toast('这份笔记没有关联带页码的课件，先用「＋加一块」自己写'); return false; }
      const n = f.pages || await Pdf.count(f.id).catch(() => 0);
      if (!n) { if (!quiet) toast('读不到这份课件的页数'); return false; }
      const byPage = {}, loose = [];
      let head = '';
      const src = wd.commit ? wd.blocks.map(b => b.text || '').join('\n\n') : String(note.markdown || '');
      for (const raw of src.split('\n')) {
        const t = raw.trim();
        if (!t || /^<!--/.test(t)) continue;
        if (/^#{1,4}\s+/.test(t)) { head = t.replace(/^#+\s*/, '').trim(); continue; }
        const ps = [...new Set([...t.matchAll(/\[p\.?\s*(\d+)/g)].map(m => Number(m[1])))].filter(x => x >= 1 && x <= n);
        if (!ps.length) { loose.push(t); continue; }
        for (const pg of ps) {
          const b = byPage[pg] = byPage[pg] || [];
          const last = b[b.length - 1];
          if (!last || last.h !== head) b.push({ h: head, lines: [t] });
          else last.lines.push(t);
        }
      }
      const plan = [];
      for (const pg of Object.keys(byPage).map(Number).sort((a, b) => a - b)) {
        const b = byPage[pg];
        plan.push({ p: pg, text: b.map(x => (x.h ? `#### ${x.h}\n` : '') + x.lines.join('\n')).join('\n\n') });
      }
      let buf = '';
      const flush = () => { if (buf.trim()) plan.push({ p: 0, text: buf.trim() }); buf = ''; };
      for (const line of loose) { if ((buf + line).length > 800) flush(); buf += (buf ? '\n' : '') + line; }
      flush();
      if (!plan.length) { if (!quiet) toast('笔记里还没有标了页码 [p.N] 的段落'); return false; }
      // 保留手写：按页码把旧位置的偏移带过来
      const oldY = new Map(wd.blocks.map(b => [b.p, b.y]));
      plan.forEach(x => { if (x.p) x.pg = x.p; });
      if (wd.commit) {
        // 编号要在整份笔记里不撞号（别的课件也有第 3 页）；同一页原来那块的编号留着，手写才跟得上
        const old = new Map(wd.blocks.filter(b => pgOf(b)).map(b => [pgOf(b), b.p]));
        let k = full.blocks.reduce((m, b) => Math.max(m, Number(b.p) || 0), 0);
        plan.forEach(x => { x.f = fileId; x.p = (x.pg && old.get(x.pg)) || ++k; });
      } else {
        let k = Math.max(n, plan.length, ...plan.map(x => x.p));   // 不在课件里的段落：编号排在课件页码后面，不会撞号
        plan.forEach(x => { if (!x.p) x.p = ++k; });
      }
      wd.blocks = plan;
      layout(wd);
      shiftInk(wd, oldY);
      renderBlocks(); relayout(); persist();
      if (!quiet) toast(`按课件排好了 ${plan.length} 块，手写都留着`);
      return true;
    }
    $('[data-act=doc]', host).onclick = () => {
      const b = $('[data-act=doc]', host);
      if (wd.strokes.length && !b.dataset.armed) {
        b.dataset.armed = 1; const old = b.textContent; b.textContent = '再点一次：重排（手写会留着）';
        setTimeout(() => { if (b.isConnected) { delete b.dataset.armed; b.textContent = old; } }, 3200);
        return;
      }
      docLayout(false);
    };
    $('[data-act=export]', host).onclick = () => exportImages(note, wd);
    $('[data-act=hw]', host).onclick = async () => {
      const b = $('[data-act=hw]', host); b.disabled = true; const old = b.textContent;
      try { clearTimeout(save); pending = false; commit(); if (!await saveNow()) throw new Error('这份笔记已经被删掉了'); await Recap.handwritingMerge(note, course, t => { b.textContent = t; }); toast('手写已经整理进笔记'); }
      catch (e) { toast(e.message, 6000); }
      b.disabled = false; b.textContent = old;
    };

    function exportImages(note, wd) {
      const secs = wd.blocks.filter(bl => wd.strokes.some(s => s.p === bl.p) || bl.text);
      if (!secs.length) { toast('画布还是空的'); return; }
      toast('正在生成图片…');
      const w = window.open('', '_blank');
      if (!w) { toast('浏览器拦截了新窗口，允许弹出窗口后再试'); return; }
      const imgs = secs.map(bl => {
        const c = inkImage({ strokes: wd.strokes.filter(s => s.p === bl.p) }, 1400);
        return c ? `<h3 style="font:600 15px -apple-system">${pgOf(bl) ? 'P' + pgOf(bl) : ''}</h3><img src="${shoot(c, 'image/jpeg', .9)}">` : '';
      });
      w.document.write(`<title>${esc(note.title)} · 手写</title><style>body{margin:0;background:#888}img{display:block;width:100%;max-width:900px;margin:12px auto;background:#fff}h3{max-width:900px;margin:16px auto 0;color:#fff}@media print{body{background:#fff}img{margin:0;page-break-after:always;max-width:none}h3{color:#000}}</style>${imgs.join('')}<script>setTimeout(()=>print(),400)<\/script>`);
      w.document.close();
    }

    // 双击空白处：在最后加一块并跳过去
    stage.addEventListener('dblclick', e => {
      if (P.tool !== 'select' || e.target.closest('.ic-block') || e.target.closest('.ic-text')) return;
      const wy = toWorld(e.clientX, e.clientY)[1];
      let idx = wd.blocks.findIndex(bl => wy < bl.y + 120);
      if (idx < 0) idx = wd.blocks.length;
      const maxP = [...full.blocks, ...wd.blocks].reduce((m, b) => Math.max(m, Number(b.p) || 0), 0);
      wd.blocks.splice(idx, 0, { p: maxP + 1, y: idx < wd.blocks.length ? wd.blocks[idx].y : (wd.h || 0), text: '' });
      renderBlocks(); relayout(); persist();
      gotoBlock(idx);
      setTimeout(() => startEdit(idx, e), 60);
    });

    /* ---- 查找 ---- */
    function findModal() {
      modal(`<h2>在笔记里找</h2>
        <div class="field"><input id="fd-q" type="search" placeholder="输入几个字…" autocomplete="off"></div>
        <div class="fd-list" id="fd-list"><div class="hint">输入后回车，或者直接点结果跳过去</div></div>`, (box, close) => {
        const q = $('#fd-q', box), list = $('#fd-list', box);
        const search = () => {
          const k = q.value.trim().toLowerCase();
          if (!k) { list.innerHTML = '<div class="hint">输入后回车，或者直接点结果跳过去</div>'; return; }
          const hits = wd.blocks.map((b, i) => ({ b, i })).filter(x => (x.b.text || '').toLowerCase().includes(k)).slice(0, 20);
          list.innerHTML = hits.length ? hits.map(({ b, i }) => {
            const t = String(b.text || '');
            const at = t.toLowerCase().indexOf(k);
            const snip = t.slice(Math.max(0, at - 30), at + k.length + 50).replace(/\n/g, ' ');
            return `<button class="fd-item" data-i="${i}"><span class="pill mute">P${b.p}</span><span>${esc(snip)}</span></button>`;
          }).join('') : '<div class="hint">没找到</div>';
          $$('.fd-item', list).forEach(btn => btn.onclick = () => { close(); gotoBlock(Number(btn.dataset.i)); flashBlock(Number(btn.dataset.i)); });
        };
        q.oninput = search;
        q.onkeydown = e => { if (e.key === 'Enter') { const first = $('.fd-item', list); if (first) first.click(); } };
        q.focus();
      });
    }
    function flashBlock(i) {
      const el = $$('.ic-block', worldEl)[i]; if (!el) return;
      el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1600);
    }
    const findBtn = $('[data-act=find]', host); if (findBtn) findBtn.onclick = findModal;

    /* ---- 左边课件联动：画布挪到哪一块，就告诉左边显示第几页 ---- */
    let pageT = null;
    const notify = () => {
      if (!onPageChange) return;
      clearTimeout(pageT);
      pageT = setTimeout(() => {
        const bl = blockOf(wd, view.y + stage.clientHeight / view.z / 2);
        if (bl) onPageChange(bl.p);
      }, 260);
    };

    const pageBlock = p => { const i = wd.blocks.findIndex(b => pgOf(b) === p); return i >= 0 || wd.commit ? i : wd.blocks.findIndex(b => b.p === p); };
    function centerX() {
      const w = stage.clientWidth / view.z;
      return w >= COL + 24 ? -(w - COL) / 2 : -12 / view.z;
    }
    const me = current = {
      gotoPage(p, quiet) {
        const i = pageBlock(p); if (i < 0) return;
        curBlock = i; updateNav();
        view.y = wd.blocks[i].y - 24;
        applyView(); persistView();
      },
      pageAtCenter() { const bl = blockOf(wd, view.y + stage.clientHeight / view.z / 2); return bl ? pgOf(bl) : null; },
      flush() { clearTimeout(save); pending = false; commit(); return saveNow(); },
      destroy() { current = null; },
      note, world: wd,
    };

    // 首次进来 / 换了窗口大小之后，如果一块都看不见，就把视图拉回第一块
    const anyVisible = () => {
      const x0 = view.x, y0 = view.y;
      const x1 = x0 + stage.clientWidth / view.z, y1 = y0 + stage.clientHeight / view.z;
      return wd.blocks.some(bl => bl.y < y1 && bl.y + 160 > y0 && COL > x0 - 40 && 0 < x1 + 40);
    };
    resize();
    // 自动贴合宽度：缩到文字那一列刚好放得下（手机上也不会被切掉一半）。
    // 记下贴合时的宽度和视图：之后画布宽度变了（左边课件栏收起 / 展开、拖窗口），
    // 只要你还没自己缩放或左右拖过，就重新贴合一次 —— 以前只算一次，栏一变内容就缩在左半边。
    let auto = null;
    const autoFit = () => {
      view.z = Math.min(1, Math.max(.55, (stage.clientWidth - 28) / COL));
      view.x = centerX();
      auto = { w: stage.clientWidth, z: view.z, x: view.x };
    };
    if (!savedView || !anyVisible()) { autoFit(); view.y = -24; }
    renderBlocks();
    relayout();
    syncTools();
    applyView();
    // 页面刚渲染出来时上方的卡片高度还会变一次，多贴合几次
    requestAnimationFrame(() => resize());
    setTimeout(() => { if (stage.isConnected) resize(); }, 260);
    setTimeout(() => { if (stage.isConnected) resize(); }, 800);

    const onTheme = () => { if (!stage.isConnected) { document.removeEventListener('tk-theme', onTheme); return; } syncTools(); paint(); renderTexts(); };
    document.addEventListener('tk-theme', onTheme);
    const ro = new ResizeObserver(() => {
      if (!stage.isConnected) { cleanup(); return; }
      resize();
      if (auto && stage.clientWidth !== auto.w && view.z === auto.z && view.x === auto.x) { autoFit(); applyView(); }
    });
    ro.observe(stage);
    // 上面那块「还没搞懂的」展开/收起、窗口缩放，画布都跟着重新贴合
    let fitT = null;
    const refit = () => {
      if (!stage.isConnected) { cleanup(); return; }
      clearTimeout(fitT); fitT = setTimeout(() => { if (stage.isConnected) resize(); }, 120);
    };
    window.addEventListener('resize', refit);
    const bodyRo = new ResizeObserver(refit); bodyRo.observe(document.body);
    // 离开这页就把监听全撤掉（以前每打开一次笔记就多挂一组，越用越卡）
    function cleanup() {
      if (cleaned) return; cleaned = true;
      document.removeEventListener('visibilitychange', hideSave); window.removeEventListener('pagehide', hideSave);
      ro.disconnect(); bodyRo.disconnect(); window.removeEventListener('resize', refit);
      document.removeEventListener('keydown', onKey); document.removeEventListener('keyup', onUp);
      // 画板已经卸掉了：Board.current 还指着自己的话清掉，别处就不会去 flush / gotoPage 一块已经不在页面上的画板
      if (current === me) current = null;
      if (pending) { clearTimeout(save); pending = false; commit(); saveNow().catch(() => {}); }
    }
    // 磁盘里的手写有变化（别的设备同步过来）
    return { gotoPage: p => current && current.gotoPage(p) };
  }

  return { mount, pageImage: inkImage, inkImage, inkBox, shoot, hasInk, drawStroke, INK, world, sections, layout, blockOf, appendMd, insertMd, assignFiles, pgOf, get current() { return current; } };
})();

/* ======================================================================
   重点 / 测验
   ====================================================================== */
const Study = (() => {
  async function sourcesExcerpt(note, max = 30000) {
    const files = (await Promise.all((note.sourceFileIds || []).map(id => DB.get('files', id)))).filter(Boolean);
    let out = '', per = Math.floor(max / Math.max(1, files.length));
    for (const f of files) out += `\n# ${f.name}\n${(f.text || '').slice(0, per)}`;
    return out.trim();
  }
  const PART_NAME = { points: '重点', quiz: '测验题' };
  // 把新生成的几样合并进笔记，没重新生成的保留原样
  function merge(note, pack) {
    note.study = Object.assign({ points: [], quiz: [] }, note.study || {});
    if (pack.points) { note.study.points = pack.points; note.mastered = {}; }
    if (pack.quiz) { note.study.quiz = pack.quiz; note.quizLog = null; note.quizRun = null; }
    note.study.at = pack.at;
  }
  // 结果说实话：哪样出来了、哪样没出来、为什么
  const doneMsg = ({ made, failed }) => [
    made.points && `生成了 ${made.points.length} 个重点`, made.quiz && `生成了 ${made.quiz.length} 道题`,
    // 第三项 = Claude 没额度、又没人顶：再点也没用，原因里已经说了该填什么
    ...[...new Set(failed.map(f => f[1]))].map(why => `${failed.filter(f => f[1] === why).map(f => PART_NAME[f[0]]).join('、')}没出来（${why}）${failed.some(f => f[1] === why && f[2]) ? '' : '，再点一次生成'}`),
  ].filter(Boolean).join('；');
  /* 一样一样出：重点和题分开请求，一次写不完不会两样都丢；先出的重点马上存下，题也能挂到新重点上 */
  async function run(noteId, parts, job) {
    const want = ['points', 'quiz'].filter(k => parts.includes(k));
    const made = {}, failed = [];
    for (const [n, k] of want.entries()) {
      const note = await DB.get('notes', noteId); if (!note) break;
      const sources = await sourcesExcerpt(note, note.markdown ? 20000 : 60000);
      if (!String(note.markdown || '').trim() && !sources.trim()) { failed.push([k, '课件里读不出文字']); continue; }
      let first = true;
      try {
        const pack = await AI.studyPack({ title: note.title, parts: [k], points: (note.study && note.study.points) || [], markdown: (note.markdown || '').slice(0, 80000), sources, onText: t => { if (first) { first = false; job.phase('正在出' + PART_NAME[k], .08 + .89 * n / want.length, .08 + .89 * (n + 1) / want.length, { expectLen: 2500 }); } job.len(t.length).sub(`已写 ${t.length} 字`); } });
        const fresh = await DB.get('notes', noteId) || note;
        merge(fresh, pack);
        await DB.put('notes', fresh);
        made[k] = pack[k];
      } catch (e) { failed.push([k, e.message, AI.spentOut(e)]); }
    }
    return { made, failed };
  }
  async function generate(note, el, after, parts = ['points', 'quiz']) {
    if (!AI.textAI().ready) { toast(AI.textAI().need); return; }
    if (!note.markdown && !(note.sourceFileIds || []).length) { toast('这份笔记还是空的，先生成笔记或选课件'); return; }
    if (State.studyGens.has(note.id)) { toast('正在出了，好了会自动显示'); return; }
    State.studyGens.add(note.id);
    const job = Jobs.start('study:' + note.id, '出' + parts.map(k => PART_NAME[k]).join('、') + '：' + note.title);
    el.innerHTML = Jobs.slot('study:' + note.id);
    try {
      const res = await run(note.id, parts, job);
      Object.assign(note, await DB.get('notes', note.id) || {});
      toast(doneMsg(res), res.failed.length ? 7000 : undefined);
    } catch (e) { toast(e.message, 6000); }
    job.done(); State.studyGens.delete(note.id);
    // 等的时候切走又切回来，原来的 el 已经不在页面上了：重画当前页，不然结果看不到
    if (el.isConnected) after(); else refreshTabs(note.id, true);
  }
  function emptyGen(note, el, after, part) {
    if (State.studyGens.has(note.id) || Jobs.has('study:' + note.id)) { el.innerHTML = Jobs.slot('study:' + note.id) + '<p class="hint">好了会自动显示，可以先去看别的。</p>'; return; }
    const st = note.study || {};
    const missing = ['points', 'quiz'].filter(k => !(st[k] || []).length);
    el.innerHTML = `<div class="empty"><strong>还没有${PART_NAME[part]}</strong>只生成${PART_NAME[part]}，用${note.markdown ? '笔记和课件' : '选中的课件'}来出。
      <div class="row" style="justify-content:center;margin-top:14px"><button class="btn primary" id="st-gen">${ICON.spark}生成${PART_NAME[part]}</button>${missing.length > 1 ? `<button class="btn" id="st-gen-all">${missing.map(k => PART_NAME[k]).join(' + ')} 一起生成</button>` : ''}</div></div>`;
    $('#st-gen', el).onclick = () => generate(note, el, after, [part]);
    const all = $('#st-gen-all', el); if (all) all.onclick = () => generate(note, el, after, missing);
  }

  function points(note, el, { focus } = {}) {
    const st = note.study; if (!st || !(st.points || []).length) return emptyGen(note, el, () => points(note, el), 'points');
    note.mastered = note.mastered || {};
    const n = st.points.filter(p => note.mastered[p.id]).length;
    el.innerHTML = `
      <div class="study-head"><div class="grow"><b>已掌握 ${n} / ${st.points.length}</b><div class="level" style="width:100%;height:6px;margin-top:6px"><i style="width:${Math.round(n / st.points.length * 100)}%"></i></div></div>
        <button class="btn small ghost" id="st-re">重新生成</button></div>
      <div class="points">${st.points.map((p, i) => `
        <div class="kp ${note.mastered[p.id] ? 'done' : ''} ${focus === p.id ? 'focus' : ''}" data-id="${esc(p.id)}">
          <div class="kp-h"><b class="grow">${esc(p.title)}</b>${p.page ? `<span class="hint">${esc(p.page)}</span>` : ''}
            <button class="mbtn ${note.mastered[p.id] ? 'on' : ''}" data-m>${note.mastered[p.id] ? '✓ 已掌握' : '○ 未掌握'}</button></div>
          <ol class="kp-items">${(p.items || [p.detail || '']).map((t, k) => `<li><span class="kn">${String(k + 1).padStart(2, '0')}</span><span class="md">${md(t)}</span></li>`).join('')}</ol>
        </div>`).join('')}</div>`;
    $$('.kp', el).forEach(row => $('[data-m]', row).onclick = async () => {
      const id = row.dataset.id; note.mastered[id] = !note.mastered[id]; await DB.put('notes', note); points(note, el);
    });
    confirmClick($('#st-re', el), '再点一次：重新生成重点（会清掉掌握记录）', () => generate(note, el, () => points(note, el), ['points']));
    if (focus) setTimeout(() => $('.kp.focus', el)?.scrollIntoView({ behavior: 'smooth', block: 'center' }), 50);
  }

  function quiz(note, el, { gotoPoint } = {}) {
    const st = note.study; if (!st || !(st.quiz || []).length) return emptyGen(note, el, () => quiz(note, el, { gotoPoint }), 'quiz');
    // 做到哪一题存在笔记里（note.quizRun，跟着云同步走）：切走、关掉再回来都接着做；题重新出过才从头来
    const sig = `${st.at || 0}:${st.quiz.length}`;
    const had = note.quizRun;
    const ok = had && had.sig === sig && Array.isArray(had.set) && had.set.length && had.set.every(k => st.quiz[k]);
    let set = ok ? had.set : st.quiz.map((_, k) => k), i = ok ? had.i : 0, picked = ok ? had.picked : null, score = ok ? had.score : 0, wrong = ok ? had.wrong : [];
    let finished = ok && i >= set.length, writes = Promise.resolve();
    const L = 'ABCDEF';
    const remember = () => {
      note.quizRun = { sig, set, i, picked, score, wrong, at: Date.now() };
      // 只写这几样，别的（手写、笔记正文）以库里最新的为准
      writes = writes.then(async () => {
        const f = await DB.get('notes', note.id) || note;
        Object.assign(f, { quizRun: note.quizRun, quizLog: note.quizLog || null, wrong: note.wrong || [] });
        await DB.put('notes', f);
      }).catch(e => toast('进度没存上：' + e.message, 5000));
    };
    const restart = list => { set = list; i = 0; score = 0; wrong = []; picked = null; finished = false; remember(); paint(); };
    const reQuiz = () => generate(note, el, () => quiz(note, el, { gotoPoint }), ['quiz']);
    const paint = () => {
      if (i >= set.length) {
        if (!finished) { finished = true; note.quizLog = { at: Date.now(), score, total: set.length, wrong }; remember(); }
        el.innerHTML = `<div class="card pad" style="text-align:center"><div style="font-size:40px;font-weight:800">${score} / ${set.length}</div><div class="hint">${score === set.length ? '全对！' : `错了 ${wrong.length} 道，点下面的知识点回去看看`}</div>
          ${wrong.length ? `<div class="points" style="text-align:left;margin-top:14px">${wrong.map(k => { const q = st.quiz[k], pt = st.points.find(p => p.id === q.point); return `<div class="point"><div class="grow"><div class="pt">${esc(q.q)}</div><div class="hint">正确答案：${L[q.answer]}. ${esc(q.options[q.answer])}</div></div>${pt ? `<button class="btn small" data-go="${esc(pt.id)}">看重点</button>` : ''}</div>`; }).join('')}</div>` : ''}
          <div class="row" style="justify-content:center;margin-top:14px">${wrong.length ? '<button class="btn" id="qz-wrong">只做错题</button>' : ''}<button class="btn primary" id="qz-again">再做一遍</button><button class="btn ghost" id="qz-new">重新出题</button></div></div>`;
        $$('[data-go]', el).forEach(b => b.onclick = () => gotoPoint && gotoPoint(b.dataset.go));
        const w = $('#qz-wrong', el); if (w) w.onclick = () => restart(wrong.slice());
        $('#qz-again', el).onclick = () => restart(st.quiz.map((_, k) => k).sort(() => Math.random() - .5));
        confirmClick($('#qz-new', el), '再点一次：换一套新题（进度清零）', reQuiz);
        return;
      }
      const q = st.quiz[set[i]], pt = st.points.find(p => p.id === q.point);
      el.innerHTML = `
        <div class="row" style="justify-content:space-between"><span class="hint">第 ${i + 1} / ${set.length} 题 · 答对 ${score}</span><span class="row" style="gap:8px">${note.quizLog ? `<span class="hint">上次 ${note.quizLog.score}/${note.quizLog.total}</span>` : ''}${i || picked !== null ? '<button class="btn small ghost" id="qz-reset">重新开始</button>' : ''}<button class="btn small ghost" id="qz-new">重新出题</button></span></div>
        <div class="card pad quiz">
          <div class="qq">${esc(q.q)}</div>
          <div class="opts">${q.options.map((o, k) => `<button class="opt ${picked !== null ? (k === q.answer ? 'right' : k === picked ? 'wrong' : '') : ''}" data-k="${k}" ${picked !== null ? 'disabled' : ''}><b>${L[k]}</b><span>${esc(o)}</span></button>`).join('')}</div>
          ${picked !== null ? `<div class="explain ${picked === q.answer ? 'ok' : 'bad'}"><b>${picked === q.answer ? '答对了。' : `不对，正确答案是 ${L[q.answer]}。`}</b> ${esc(q.explain)}
            ${picked !== q.answer && pt ? `<div style="margin-top:8px"><button class="btn small" id="qz-pt">回到知识点：${esc(pt.title)}</button></div>` : ''}</div>` : ''}
        </div>
        <div class="row" style="justify-content:flex-end;margin-top:10px">${picked !== null ? `<button class="btn primary" id="qz-next">${i + 1 < set.length ? '下一题 ›' : '看成绩'}</button>` : ''}</div>`;
      $$('.opt', el).forEach(b => b.onclick = () => {
        picked = Number(b.dataset.k);
        const qi = set[i];
        if (picked === q.answer) {
          score++;
          const rec = (note.wrong || []).find(x => x.qi === qi);
          if (rec) { rec.ok = (rec.ok || 0) + 1; if (rec.ok >= 2) note.wrong = note.wrong.filter(x => x !== rec); }
        } else { wrong.push(qi); Learn.wrongAdd(note, qi); }
        remember();
        paint();
      });
      const n = $('#qz-next', el); if (n) n.onclick = () => { i++; picked = null; if (i < set.length) remember(); paint(); };
      const g = $('#qz-pt', el); if (g) g.onclick = () => gotoPoint && gotoPoint(q.point);
      const r = $('#qz-reset', el); if (r) confirmClick(r, '再点一次：清掉进度从第 1 题做', () => restart(st.quiz.map((_, k) => k)));
      confirmClick($('#qz-new', el), '再点一次：换一套新题（进度清零）', reQuiz);
    };
    paint();
  }
  /* 笔记生成完自动出重点/卡片/测验（后台跑，不挡界面） */
  async function background(noteId, parts = ['points', 'quiz']) {
    const names = parts.map(k => PART_NAME[k]).join('、');
    if (State.studyGens.has(noteId)) { toast('已经在出了，好了会自动显示'); return; }
    if (!AI.textAI().ready) { toast(`${names}没出：${AI.textAI().need}`, 6000); return; }
    State.studyGens.add(noteId); refreshTabs(noteId);
    let job = null;
    try {
      const note = await DB.get('notes', noteId);
      if (!note) return;
      if (!note.markdown && !(note.sourceFileIds || []).length) { toast(`${names}没出：这份笔记没有内容也没有课件`, 6000); return; }
      job = Jobs.start('study:' + noteId, '出' + names + '：' + note.title);
      const res = await run(noteId, parts, job);
      toast(`「${note.title}」${doneMsg(res)}`, res.failed.length ? 7000 : undefined);
    } catch (e) { toast('出复习材料失败：' + e.message, 5000); }
    finally { job && job.done(); State.studyGens.delete(noteId); refreshTabs(noteId, true); }
  }
  function refreshTabs(noteId, done) {
    const h = location.hash.slice(1);
    if (h.startsWith('note-' + noteId)) { const tab = h.split('~')[1] || 'note'; if (done && tab !== 'note') renderNote(noteId, tab); else DB.get('notes', noteId).then(n => { const t = $('#n-tabs'); if (t && n) { t.innerHTML = noteTabsHTML(tab, n); $$('[data-ntab]', t).forEach(b => b.onclick = () => noteTabGo(noteId, b.dataset.ntab)); } }); }
  }
  const progress = note => { const pts = (note.study && note.study.points) || []; return { done: pts.filter(p => (note.mastered || {})[p.id]).length, total: pts.length }; };
  return { points, quiz, progress, generate, background };
})();

/* ======================================================================
   笔记里的两个平行标签：课件（一页一页对应）· 词汇（术语 + 音标）
   ====================================================================== */
async function docTab(note, course, el) {
  const files = (await Promise.all((note.sourceFileIds || []).map(id => DB.get('files', id)))).filter(Boolean);
  const f = files.find(x => x.pages) || files[0];
  if (!f) { el.innerHTML = '<div class="empty"><strong>这份笔记还没关联课件</strong>生成笔记时选了课件，这里就会一页一页给出要点。</div>'; return; }
  const pages = splitPages(f.text);
  const total = Math.max(f.pages || 0, ...pages.map(x => x.n), 1);
  let kp = new Map(((f.keypoints) || []).map(x => [x.n, x]));
  const pdf = isPdf(f);

  const rowsHTML = () => {
    const list = Array.from({ length: total }, (_, i) => i + 1);
    return list.map(n => {
      const k = kp.get(n);
      const page = pages.find(x => x.n === n);
      const firstLine = (page && page.text || '').split('\n').map(l => l.trim()).filter(Boolean)[0] || '';
      const has = new RegExp(`\\[p\\.?\\s*${n}(?:\\b|\\])`).test(note.markdown || '');
      return `<div class="kp-page" data-p="${n}">
        <div class="kp-head">
          <span class="dm-p">P${n}</span>
          <b class="grow">${esc(k && k.title ? k.title : (firstLine ? firstLine.slice(0, 24) + (firstLine.length > 24 ? '…' : '') : '第 ' + n + ' 页'))}</b>
          <button class="btn small ghost" data-open="${n}" ${pdf || page ? '' : 'disabled'}>看课件</button>
          <button class="btn small ${k ? 'primary' : ''}" data-send="${n}" ${k ? '' : 'disabled'}>${has ? '已写进笔记' : '写进笔记'}</button>
        </div>
        ${k && k.points.length
          ? `<ul class="kp-points">${k.points.map(x => `<li class="${x.strong ? 'strong' : ''}">${esc(x.t)}</li>`).join('')}</ul>`
          : `<div class="hint kp-empty">${k ? '这一页没有可提炼的文字（可能是纯图）。' : '还没提取这一页的要点。'}</div>`}
      </div>`;
    }).join('');
  };

  el.innerHTML = `<div class="kp-wrap">
    <div class="row" style="justify-content:space-between;align-items:flex-start;margin-bottom:12px">
      <div class="grow"><b>${esc(f.name)}</b><div class="hint">${total} 页 · 每页几句中文要点，重点加粗；想边看课件边写就进「上课工作台」</div></div>
      <button class="btn small" id="dp-ai">${kp.size ? '重新提取' : ICON.spark + '提取每页要点'}</button>
    </div>
    <div class="kp-list" id="kp-list">${rowsHTML()}</div>
  </div>`;

  const bind = () => {
    $$('[data-open]', el).forEach(b => b.onclick = () => {
      const p = Number(b.dataset.open);
      openDocModal(f.id);
      let n = 0; const jump = () => {
        const t = document.querySelector(`#dv-host .pdfpage[data-p="${p}"], #dv-host .docpage[data-p="${p}"]`);
        if (t) { t.scrollIntoView({ block: 'start', behavior: 'smooth' }); return; }
        if (n++ < 20) setTimeout(jump, 200);
      };
      setTimeout(jump, 300);
    });
    $$('[data-send]', el).forEach(b => b.onclick = () => writePage(Number(b.dataset.send)));
  };

  async function writePage(p) {
    const k = kp.get(p); if (!k) return;
    const block = `### 第 ${p} 页要点\n${k.points.map(x => `- ${x.t} [p.${p}]`).join('\n')}\n`;
    const re = new RegExp(`###\\s*第\\s*${p}\\s*页要点\\n(?:[-*].*\\n)*`, 'g');
    // 拿库里最新那条，只改正文（和 board 的两个标记）；不用这个标签页打开时拿到的旧 note 整条写回
    // （会盖掉后台写的重点/测验、画板刚存的手写）
    const cur = await DB.patch('notes', note.id, n => {
      let md = String(n.markdown || '');
      md = md.replace(re, '').replace(/\n{3,}/g, '\n\n').trimEnd();
      n.markdown = md ? md + '\n\n' + block : block;
      n.board = n.board || { pages: [{ bg: null, h: 1414, strokes: [] }] };
      if (n.board.layout === 'doc') n.board.dirty = 1;
    });
    if (!cur) { toast('这份笔记已经被删掉了'); return; }
    // 内存里的 note 也跟上（下面「已写进笔记」靠它判断）；board 对象不替换，只在原来没有时补上
    note.markdown = cur.markdown; note.updatedAt = cur.updatedAt;
    if (!note.board) note.board = cur.board; else if (cur.board.dirty) note.board.dirty = cur.board.dirty;
    toast(`第 ${p} 页的要点写进笔记了`);
    $('#kp-list', el).innerHTML = rowsHTML(); bind();
  }

  bind();

  const ai = $('#dp-ai', el);
  ai.onclick = async () => {
    if (!AI.textAI().ready) { toast(AI.textAI().need); return; }
    ai.disabled = true; ai.textContent = '正在提取…';
    const job = Jobs.start('kp:' + f.id, '提取每页要点：' + f.name);
    try {
      const list = await AI.pagePoints({ name: f.name, pages: pages.map(x => ({ n: x.n, text: x.text })), onText: t => job.len(t.length) });
      job.done();
      const fresh = await DB.get('files', f.id);
      fresh.keypoints = list; await DB.put('files', fresh);
      kp = new Map(list.map(x => [x.n, x]));
      toast(`把 ${list.length} 页的要点都提出来了`);
      $('#kp-list', el).innerHTML = rowsHTML(); bind();
    } catch (e) { job.done(); toast(e.message, 6000); }
    ai.disabled = false; ai.textContent = '重新提取';
  };

  // 第一次进来还没提取过：直接开始（省一次点击）
  if (!kp.size && AI.textAI().ready) setTimeout(() => { if (ai.isConnected) ai.click(); }, 400);
}

/* ======================================================================
   思维导图：直接用笔记的标题层级画，不花 token
   ====================================================================== */
const MindMap = (() => {
  function tree(markdown, title) {
    const root = { t: title || '笔记', kids: [], d: 0 };
    const stack = [root];
    let lastHead = root;
    const clean = s => s.replace(/\*\*|__|`|\[([^\]]+)\]\([^)]*\)/g, '$1').replace(/<[^>]+>/g, '').replace(/[（(]第\s*\d+\s*页[）)]/g, '').trim();
    for (const line of (markdown || '').split('\n')) {
      const h = line.match(/^(#{1,4})\s+(.+)/);
      if (h) {
        let lvl = h[1].length; if (lvl === 1) { root.t = clean(h[2]); continue; }
        const node = { t: clean(h[2]), kids: [], d: lvl - 1 };
        while (stack.length > 1 && stack[stack.length - 1].d >= node.d) stack.pop();
        stack[stack.length - 1].kids.push(node); stack.push(node); lastHead = node; continue;
      }
      const b = line.match(/^(\s{0,3})[-*+]\s+(.+)/) || line.match(/^(\s{0,3})\d+[.)]\s+(.+)/);
      if (b && lastHead !== root && lastHead.kids.filter(k => k.leaf).length < 6) {
        const t = clean(b[2]).split(/[：:。；;]/)[0];
        if (t && t.length > 1) lastHead.kids.push({ t: t.length > 34 ? t.slice(0, 33) + '…' : t, kids: [], d: lastHead.d + 1, leaf: true });
      }
    }
    return root;
  }
  function mount(el, note) {
    const root = tree(note.markdown, note.title);
    if (!root.kids.length) { el.innerHTML = '<div class="empty"><strong>笔记还没有内容</strong>生成笔记之后，这里会按笔记的标题自动画出思维导图。</div>'; return; }
    let zoom = 1;
    const collapsed = new Set();
    el.innerHTML = `<div class="mm-tools noprint"><button class="btn small" data-z="-">−</button><button class="btn small" data-z="0">适应宽度</button><button class="btn small" data-z="+">＋</button><button class="btn small ghost" id="mm-all">全部展开</button><span class="hint">${matchMedia('(pointer: coarse)').matches ? '按住拖动平移 · 用左边的 − / ＋ 缩放' : '按住拖动或双指滑动平移 · 触控板捏合 / Ctrl+滚轮缩放'} · 点圆点收起 / 展开</span></div><div class="mm-wrap" id="mm-wrap"><svg class="mm"></svg></div>`;
    const svg = $('svg', el), wrap = $('.mm-wrap', el);
    const COLORS_ = ['#2C47A5', '#2B7A4B', '#B5532A', '#7A4BB0', '#A23B62', '#1F7A8C', '#8A6D1F'];
    const measure = (() => { const c = document.createElement('canvas').getContext('2d'); return (t, bold) => { c.font = `${bold ? 700 : 500} 14px ${getComputedStyle(document.body).fontFamily}`; return c.measureText(t).width; }; })();
    function draw() {
      const nodes = [], links = [];
      let y = 0; const ROW = 34, PADX = 14;
      // 文字超过节点宽度就截断加省略号，否则长句子会画到框外、被面板边缘切掉
      const fitText = (t, maxW, bold) => {
        if (measure(t, bold) <= maxW) return t;
        let s = t;
        while (s.length > 1 && measure(s + '…', bold) > maxW) s = s.slice(0, -1);
        return s + '…';
      };
      const colX = [];
      (function walk(n, depth, color, id) {
        n.id = id; n.depth = depth; n.color = color;
        n.w = Math.min(300, measure(n.t, depth < 2) + PADX * 2);
        colX[depth] = Math.max(colX[depth] || 0, n.w);
        const kids = collapsed.has(id) ? [] : n.kids;
        if (!kids.length) { n.y = y; y += ROW; }
        else { kids.forEach((k, i) => walk(k, depth + 1, depth === 0 ? COLORS_[i % COLORS_.length] : color, id + '.' + i)); n.y = (kids[0].y + kids[kids.length - 1].y) / 2; }
        nodes.push(n); kids.forEach(k => links.push([n, k]));
      })(root, 0, '#1B2233', 'r');
      const xs = [20]; for (let d = 1; d < colX.length; d++) xs[d] = xs[d - 1] + colX[d - 1] + 46;
      const W = xs[colX.length - 1] + colX[colX.length - 1] + 30, H = y + 20;
      const X = n => xs[n.depth], Y = n => n.y + 20;
      svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.style.width = W * zoom + 'px'; svg.style.height = H * zoom + 'px';
      svg.innerHTML = links.map(([a, b]) => { const x1 = X(a) + a.w, y1 = Y(a), x2 = X(b), y2 = Y(b), mx = (x1 + x2) / 2; return `<path d="M${x1} ${y1} C${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}" stroke="${b.color}" stroke-opacity=".55" stroke-width="1.6" fill="none"/>`; }).join('') +
        nodes.map(n => `<g class="mm-n ${n.depth === 0 ? 'root' : ''}" data-id="${n.id}">
          <rect x="${X(n)}" y="${Y(n) - 13}" width="${n.w}" height="26" rx="${n.depth === 0 ? 7 : 13}" fill="${n.depth === 0 ? '#1B2233' : n.depth === 1 ? n.color : 'var(--sheet)'}" stroke="${n.color}" stroke-opacity="${n.depth > 1 ? .45 : 1}"/>
          <text x="${X(n) + PADX}" y="${Y(n) + 5}" font-size="14" font-weight="${n.depth < 2 ? 700 : 500}" fill="${n.depth < 2 ? '#fff' : 'var(--ink)'}">${esc(fitText(n.t, n.w - PADX * 2, n.depth < 2))}</text>
          ${n.kids.length && n.depth > 0 ? `<circle cx="${X(n) + n.w + 7}" cy="${Y(n)}" r="6" fill="var(--sheet)" stroke="${n.color}" class="mm-tg"/>${collapsed.has(n.id) ? `<text x="${X(n) + n.w + 7}" y="${Y(n) + 4}" font-size="11" text-anchor="middle" fill="${n.color}" pointer-events="none">${n.kids.length}</text>` : ''}` : ''}
        </g>`).join('');
      $$('.mm-n', svg).forEach(g => g.onclick = () => {
        if (suppressClick) return; // 刚才是在拖地图，不是点节点
        const id = g.dataset.id; if (id === 'r') return;
        collapsed.has(id) ? collapsed.delete(id) : collapsed.add(id); draw();
      });
    }
    $$('[data-z]', el).forEach(b => b.onclick = () => {
      const z = b.dataset.z;
      if (z === '0') { const vb = svg.viewBox.baseVal; zoom = Math.min(1.4, (wrap.clientWidth - 10) / vb.width); }
      else zoom = Math.max(.3, Math.min(2.5, zoom * (z === '+' ? 1.2 : 1 / 1.2)));
      draw();
    });
    $('#mm-all', el).onclick = () => { collapsed.clear(); draw(); };
    draw();

    /* ---------- 拖动平移 / 滚轮缩放（只在地图上生效，滚轮不拦页面其它地方） ---------- */
    let drag = null, suppressClick = false;
    const beginDrag = e => {
      if (e.pointerType === 'touch') return; // 触屏留给页面滚动
      if (e.button !== 0) return;
      drag = { x: e.clientX, y: e.clientY, sl: wrap.scrollLeft, st: wrap.scrollTop, moved: false };
      wrap.classList.add('panning');
      try { wrap.setPointerCapture(e.pointerId); } catch (err) {}
    };
    const moveDrag = e => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      wrap.scrollLeft = drag.sl - dx;
      wrap.scrollTop = drag.st - dy;
    };
    const endDrag = () => {
      if (!drag) return;
      suppressClick = drag.moved;
      if (drag.moved) setTimeout(() => { suppressClick = false; }, 60);
      drag = null; wrap.classList.remove('panning');
    };
    wrap.addEventListener('pointerdown', beginDrag);
    wrap.addEventListener('pointermove', moveDrag);
    wrap.addEventListener('pointerup', endDrag);
    wrap.addEventListener('pointercancel', endDrag);
    wrap.addEventListener('pointerleave', endDrag);

    function zoomAt(k, cx, cy) {
      const next = Math.max(.25, Math.min(3, zoom * k));
      if (next === zoom) return;
      const r = wrap.getBoundingClientRect();
      const ox = cx - r.left + wrap.scrollLeft, oy = cy - r.top + wrap.scrollTop;
      const ratio = next / zoom;
      zoom = next;
      draw();
      // 让鼠标下面那个点留在原地，缩放时地图不会「跳走」
      wrap.scrollLeft = ox * ratio - (cx - r.left);
      wrap.scrollTop = oy * ratio - (cy - r.top);
    }
    wrap.addEventListener('wheel', e => {
      // 触控板双指滑动 / 普通滚轮 = 平移（交给浏览器滚动）；捏合（浏览器报成 ctrl+滚轮）或按住 Ctrl / ⌘ 才缩放
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const step = e.deltaMode === 1 ? 0.16 : 0.01; // 滚轮按「行」给的时候也不同
      // 鼠标滚轮一格的 deltaY 有 100 左右，不封顶的话一格就放大近 3 倍
      zoomAt(Math.exp(Math.max(-.25, Math.min(.25, -e.deltaY * step))), e.clientX, e.clientY);
      return;
      zoomAt(Math.exp(-e.deltaY * step), e.clientX, e.clientY);
    }, { passive: false });
    // 太宽就先缩到适应宽度
    const vb = svg.viewBox.baseVal; if (vb.width > wrap.clientWidth && wrap.clientWidth) { zoom = Math.max(.45, (wrap.clientWidth - 10) / vb.width); draw(); }
  }
  return { mount, tree };
})();

/* ======================================================================
   翻原话（2.9.0）：课程级「问 AI」按这次的问题，去这门课所有录音的逐句转写里找老师的原话，
   连同出处（哪段录音、几分几秒）一起交给 AI；回答里的出处校验过以后变成能点的按钮。
   全部在本机做，不联网、不花钱、没有额外的库：就是「取关键词 → 按句子打分 → 挑最相关的几处」。
   这一段除了最后的 linkify 都不碰界面和数据库，tools/check_recall.cjs 把它整段截出来单测。
   不用正则 lookbehind（老 iPadOS 会让整个脚本解析失败）。
   ====================================================================== */
const Recall = (() => {
  const LIMIT = 15000;   // 搜到的片段合计最多这么多字
  const PLACES = 20;     // 最多取几处
  const AROUND = 2;      // 每处带前后各几句
  const LINE = 420;      // 一句最多带这么多字（防着个别特别长的句子把地方占光）
  const MIN = 1.5;       // 一处至少要这么多分才算搜到（句子多于 40 句时才卡）：只沾了一个到处都是的词、或者一个泛泛的词的不算
  const isDigit = c => c >= '0' && c <= '9';
  const fmt = sec => { const s = Math.max(0, Math.round(Number(sec) || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
  const low = s => String(s == null ? '' : s).normalize('NFKC').toLowerCase();
  const list = x => (Array.isArray(x) ? x : []);
  const CJK = /[\u3400-\u9fff]/;
  const WORD = /[a-z]+|\d+/g;
  const wordsOf = text => low(text).replace(/['’]s\b/g, '').match(WORD) || [];

  // 常见虚词、提问时的客套话：不算关键词
  const STOP = new Set(('a an the and or but if so of to in on at by for from with about as into than then that this these those there here it its is are was were be been being am '
    + 'do does did done have has had having will would can could should shall may might must not no yes what which who whom whose when where why how '
    + 'i me my we our us you your he she they them their his her also just very really more most some any all each every other another such only own same too '
    + 'up down out over under again once ever never much many few lot lots get got go goes went going say says said saying tell told talk talks talked '
    + 'mention mentions mentioned teacher lecturer professor prof please thing things one ones like okay ok well now let know think want need use used make made').split(' '));

  /* 把一个英文词削成词干：复数、ing / ed、ation / ment、结尾的 e 都去掉，英式的 -ise 当成 -ize。
     很粗，只求问题里的词和转写里的词两边削出来一样（impairment / impaired → impair，amortisation / amortized → amortiz）。 */
  const stems = new Map();
  function stem(w) {
    const hit = stems.get(w); if (hit !== undefined) return hit;
    let s = w;
    if (s.length > 6) s = s.replace(/is(e|ed|es|ing|ation|ations)$/, 'iz$1');
    if (s.length > 4 && /ies$/.test(s)) s = s.slice(0, -3) + 'y';
    else if (s.length > 4 && /(ss|x|ch|sh|z)es$/.test(s)) s = s.slice(0, -2);
    else if (s.length > 3 && /s$/.test(s) && !/(ss|us|is)$/.test(s)) s = s.slice(0, -1);
    let cut = false;
    if (s.length > 5 && /ing$/.test(s)) { s = s.slice(0, -3); cut = true; }
    else if (s.length > 4 && /ed$/.test(s)) { s = s.slice(0, -2); cut = true; }
    if (cut && s.length > 3 && s[s.length - 1] === s[s.length - 2] && !/[aeioulsz]/.test(s[s.length - 1])) s = s.slice(0, -1);   // stopped → stop
    if (s.length > 8 && /ation$/.test(s)) s = s.slice(0, -5);
    else if (s.length > 7 && /ment$/.test(s)) s = s.slice(0, -4);
    if (s.length > 4 && /e$/.test(s)) s = s.slice(0, -1);
    if (stems.size > 60000) stems.clear();
    stems.set(w, s);
    return s;
  }
  // 两个词干算不算同一个词：一样 → 1；开头至少 5 个字母一样、而且占了较长那个的六成 → 0.7（depreciation / depreciate）；否则 0
  function alike(a, b) {
    if (a === b) return 1;
    if (a.length < 5 || b.length < 5 || a[0] !== b[0]) return 0;
    const n = Math.min(a.length, b.length); let p = 0;
    while (p < n && a[p] === b[p]) p++;
    return p >= 5 && p >= 0.6 * Math.max(a.length, b.length) ? 0.7 : 0;
  }

  /* ---------- 录音编号 ----------
     number(这门课的全部录音, 日期怎么写) → [{ n, s, name, head }]，从早到晚编成 录音1、录音2…
     name 是给学生看的名字（标题重名时带上日期），head 是给 AI 看的「日期 标题」。 */
  function number(sessions, fmtDate) {
    const date = t => { try { return t && fmtDate ? String(fmtDate(t)) : ''; } catch (e) { return ''; } };
    const all = list(sessions).filter(s => s && s.id != null).slice()
      .sort((a, b) => (Number(a.startedAt) || 0) - (Number(b.startedAt) || 0) || (String(a.id) < String(b.id) ? -1 : 1));
    const title = s => String(s.title || '').replace(/\s+/g, ' ').trim() || '课堂录音';
    // 名字太长会截短。重名要按「截短以后显示出来的样子」来数：开头一样、只有结尾不同的两段录音，截短后长得一模一样，也得带上日期才分得清
    const cut = t => (t.length > 22 ? t.slice(0, 21) + '…' : t);
    const seen = {};
    all.forEach(s => { const t = cut(title(s)); seen[t] = (seen[t] || 0) + 1; });
    return all.map((s, i) => {
      const t = title(s), d = date(s.startedAt), short = cut(t);
      return { n: i + 1, s, name: seen[short] > 1 && d ? `${short}（${d}）` : short, head: (d ? d + ' ' : '') + t };
    });
  }
  // 有内容（有句子或有速览）的录音才列进对照表
  const sentencesOf = s => list(s && s.segments).filter(g => g && !g.gap && (g.en || g.zh));
  function listing(numbered) {
    const rows = list(numbered).filter(x => sentencesOf(x.s).length || x.s.brief).map(x => `- 录音${x.n}：${x.head}`);
    return rows.length ? '录音编号对照（从早到晚；编号是程序编的，学生看不到）：\n' + rows.join('\n') : '';
  }
  // 校验出处用的小索引：录音 id → { name, day（3/14，没有日期、或者同一天录了两段就没有）, times（每句开始的秒数，从小到大）, duration }
  const dayOf = s => { const d = s && Number(s.startedAt) ? new Date(Number(s.startedAt)) : null; return d && !isNaN(d) ? (d.getMonth() + 1) + '/' + d.getDate() : ''; };
  function index(numbered) {
    const m = new Map(), days = {};
    for (const x of list(numbered)) { const d = dayOf(x.s); if (d) days[d] = (days[d] || 0) + 1; }
    for (const x of list(numbered)) {
      const times = sentencesOf(x.s).map(g => Number(g.t) || 0).sort((a, b) => a - b), d = dayOf(x.s);
      m.set(String(x.s.id), { name: x.name, day: d && days[d] === 1 ? d : '', times, duration: Number(x.s.duration) || 0 });
    }
    return m;
  }

  /* ---------- 中文 → 英文 ----------
     转写大多是英文，学生多半用中文问。三个来源把中文对到英文：
       ① 各段录音课后速览里的术语表（brief.terms 的 en / zh）② 录音时顺手记下的术语（session.glossary：{ 英文: 中文 }）
       ③ 下面这张上课常用词的小表（考试、作业、截止…，课程的术语表里不会有）
     课程设置里的「专业词」只有英文，用来给命中的词加分。 */
  const CLASSROOM = [
    ['期末', 'final'], ['期中', 'midterm|mid term|mid semester'], ['考试', 'exam|examination'], ['测验', 'quiz|test'], ['小测', 'quiz'],
    ['不考', 'not examinable|not be examined|not be tested|not assessed|not in the exam|not on the exam|excluded|examinable'],
    ['会考', 'examinable|will be tested|in the exam|on the exam'], ['要考', 'examinable|will be tested|in the exam|on the exam'], ['必考', 'examinable|definitely|in the exam'],
    ['考什么', 'exam|examinable|cover'], ['范围', 'cover|covered|scope', 0.3], ['重点', 'important|key|focus', 0.3], ['作业', 'assignment|homework'], ['截止', 'due|deadline'],
    ['提交', 'submit|submission'], ['小组', 'group'], ['报告', 'report'], ['展示', 'presentation'], ['演讲', 'presentation'], ['论文', 'essay'],
    ['公式', 'formula'], ['例子', 'example', 0.3], ['举例', 'example', 0.3], ['占比', 'percent|weighting|marks'], ['比重', 'percent|weighting|marks'], ['分数', 'marks|grade'], ['成绩', 'marks|grade|result'],
    ['开卷', 'open book'], ['闭卷', 'closed book'], ['计算器', 'calculator'], ['复习', 'revision|revise|review'], ['答案', 'answer|solution', 0.3],
    ['辅导课', 'tutorial'], ['出勤', 'attendance'], ['签到', 'attendance'], ['点名', 'attendance'], ['延期', 'extension'], ['抄袭', 'plagiarism'],
    ['字数', 'word count|word limit'], ['评分标准', 'rubric|marking criteria'], ['选择题', 'multiple choice|mcq'], ['简答题', 'short answer'], ['案例', 'case study|case'],
    ['课本', 'textbook'], ['教材', 'textbook'], ['练习', 'exercise|practice', 0.3], ['定义', 'definition|define', 0.3], ['区别', 'difference|different', 0.3], ['步骤', 'step', 0.3],
  ];   // 第三项 0.3：老师嘴边常挂着的泛泛的词（for example、important…），单靠它不算搜到，和别的词一起出现时才加一点分
  const UNIT_ZH = { '章': 'chapter', '周': 'week', '讲': 'lecture', '课': 'lecture', '单元': 'unit|topic', '题': 'question', '部分': 'part|section' };
  const NUM_EN = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen', 'twenty'];
  const NUM_ZH = '零一二三四五六七八九十';
  function zhNum(x) {
    if (/^\d+$/.test(x)) return Number(x);
    x = x.replace(/两/g, '二');
    if (x.length === 1) return NUM_ZH.indexOf(x);
    if (x[0] === '十') return 10 + (x[1] ? NUM_ZH.indexOf(x[1]) : 0);
    if (x[1] === '十') return NUM_ZH.indexOf(x[0]) * 10 + (x[2] ? NUM_ZH.indexOf(x[2]) : 0);
    return -1;
  }
  function lexicon(sessions, course) {
    const dict = [], seen = new Set(), boost = new Set();
    const put = (zh, en, mult) => {
      en = String(en == null ? '' : en).trim(); if (!en || !/[A-Za-z]/.test(en)) return;
      wordsOf(en).forEach(w => { if (!STOP.has(w) && w.length > 1) boost.add(stem(w)); });
      // 中文写了几种说法的（商誉 / 商誉减值），拆开各算一条
      for (const z of low(zh).split(/[\/、，,；;（）()｜|]+/)) {
        const k = z.replace(/\s+/g, ''); if (k.length < 2 || !CJK.test(k) || k.length > 16) continue;
        const key = k + '\n' + low(en); if (seen.has(key)) continue;
        seen.add(key); dict.push({ zh: k, en, mult });
      }
    };
    for (const s of list(sessions)) {
      for (const x of list(s && s.brief && s.brief.terms)) if (x) put(x.zh, x.en, 1.5);
      const g = s && s.glossary;
      if (g && typeof g === 'object' && !Array.isArray(g)) for (const en of Object.keys(g)) put(g[en], en, 1.5);
    }
    for (const en of list(course && course.glossary)) wordsOf(en).forEach(w => { if (!STOP.has(w) && w.length > 1) boost.add(stem(w)); });
    return { dict, boost };
  }

  // 提问时的口头话：从中文问题里拿掉，剩下的才拿去对术语、对中文译文
  const ZH_STOP = ['哪一节课', '哪节课', '哪一节', '哪一讲', '哪节', '哪次课', '这门课', '什么时候', '是什么', '是不是', '有没有', '能不能', '可不可以', '为什么', '怎么样', '怎么', '怎样', '如何', '什么', '哪些', '哪个', '哪里', '多少',
    '老师', '教授', '讲过', '讲了', '讲到', '讲的', '说过', '说了', '说的', '提到', '提过', '说到', '课上', '上课', '时候', '一下', '请问', '帮我', '告诉我', '告诉', '解释', '可以', '一遍', '列出来', '列出', '出来', '原话', '出处',
    '这个', '那个', '这些', '那些', '我们', '你们', '他们', '还是', '以及', '关于', '或者', '如果', '就是', '然后', '所以', '因为', '应该', '需要', '已经', '现在', '最近', '几节课', '都讲'];
  // 单个字只拿掉语气词和「的」「了」：别的字（会、给、或、就…）在术语里很常见（会计、供给、或有负债、就业），不能拿来断开
  const ZH_STOP1 = '的了吗呢吧啊呀';
  function zhChunks(q) {
    let s = q;
    for (const w of ZH_STOP) s = s.split(w).join(' ');
    const out = [];
    for (const piece of s.split(/[^\u3400-\u9fff]+/)) {
      let cur = '';
      for (const ch of piece) { if (ZH_STOP1.includes(ch)) { if (cur.length >= 2) out.push(cur); cur = ''; } else cur += ch; }
      if (cur.length >= 2) out.push(cur);
    }
    return out;
  }
  // 两段文字最长的公共连续片段有多长
  function common(a, b) {
    let best = 0;
    for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) {
      let k = 0;
      while (i + k < a.length && j + k < b.length && a[i + k] === b[j + k]) k++;
      if (k > best) best = k;
    }
    return best;
  }

  /* ---------- 从问题里取要找的东西 ----------
     units(问题, lexicon) → [{ kind, key, mult }]
       kind 'w'：一个英文词（词干）；'p'：一个英文词组（几个词干连着出现）；'z'：一小段中文（去有中文译文的句子里找）
       mult：这一项有多要紧（专业词、从术语表对过来的更高） */
  function units(question, lex) {
    const q = low(question), out = new Map();
    const dict = (lex && lex.dict) || [], boost = (lex && lex.boost) || new Set();
    const add = (kind, key, mult) => {
      if (!key || out.size >= 70) return;
      const id = kind + ':' + key, u = out.get(id);
      if (u) { if (mult > u.mult) u.mult = mult; } else out.set(id, { kind, key, mult });
    };
    const content = w => w.length > 1 && !isDigit(w[0]) && !STOP.has(w);
    // 一个英文说法：单个词就是一个词；几个词的话整个词组算一项，里面每个实词再各算一项（分量轻一些）
    const addEn = (en, mult) => {
      const ws = wordsOf(en); if (!ws.length) return;
      if (ws.length === 1) { if (content(ws[0])) add('w', stem(ws[0]), mult); return; }
      add('p', ws.map(stem).join(' '), mult);
      ws.forEach(w => { if (content(w)) add('w', stem(w), mult * 0.7); });
    };
    // ① 问题里直接写的英文词；挨着的两个词（goodwill impairment、IAS 36、week 3）另算一个词组
    {
      const re = new RegExp(WORD.source, 'g'), s = q.replace(/['’]s\b/g, '  ');
      let m, prev = null;
      while ((m = re.exec(s))) {
        const w = m[0], st = stem(w), num = isDigit(w[0]);
        if (content(w)) add('w', st, boost.has(st) ? 1.6 : 1);
        if (prev && /^[\s\-]*$/.test(s.slice(prev.end, m.index)) && content(prev.w) && (content(w) || num)) {
          add('p', prev.st + ' ' + st, 1);
          const k = num ? Number(w) : NUM_EN.indexOf(w);
          if (num && k >= 1 && k <= 20) add('p', prev.st + ' ' + stem(NUM_EN[k]), 1);       // week 3 → week three
          else if (!num && k >= 1) add('p', prev.st + ' ' + k, 1);                            // chapter three → chapter 3
        }
        prev = { w, st, end: m.index + w.length };
      }
    }
    if (!CJK.test(q)) return Array.from(out.values());
    // ② 第 3 章 / 第三周 → chapter 3、chapter three
    {
      const re = /第\s*(\d{1,3}|[一二三四五六七八九十两]{1,3})\s*(单元|部分|章|周|讲|课|题)/g;
      let m;
      while ((m = re.exec(q))) {
        const k = zhNum(m[1]); if (!(k >= 0)) continue;
        for (const w of UNIT_ZH[m[2]].split('|')) {
          add('p', stem(w) + ' ' + k, 1.4);
          if (k <= 20) add('p', stem(w) + ' ' + stem(NUM_EN[k]), 1.4);
          add('w', stem(w), 0.4);
        }
      }
    }
    // ③ 术语表 / 常用词表里的中文说法整个出现在问题里
    const covered = [];
    const whole = (zh, en, mult) => {
      let at = q.indexOf(zh), any = false;
      while (at >= 0) { covered.push([at, at + zh.length]); any = true; at = q.indexOf(zh, at + 1); }
      if (any) en.split('|').forEach(x => addEn(x, mult));
      return any;
    };
    const rest = [];
    for (const d of dict) if (!whole(d.zh, d.en, d.mult)) rest.push(d);
    for (const [zh, en, mult] of CLASSROOM) whole(zh, en, mult || 1);
    // ④ 只对上一半的（问「减值」，术语表里是「商誉减值」）：分量减半；已经被 ③ 整个对上的那几个字不再重复用
    const chunks = zhChunks(q);
    const free = c => { const at = q.indexOf(c); return at < 0 || !covered.some(([a, b]) => at >= a && at + c.length <= b); };
    const loose = [];
    for (const d of rest) {
      let best = 0;
      for (const c of chunks) { if (!free(c)) continue; const k = common(c, d.zh); if (k > best) best = k; }
      if (best >= 2 && best * 2 >= d.zh.length) loose.push({ d, r: best / d.zh.length });
    }
    loose.sort((a, b) => b.r - a.r).slice(0, 8).forEach(x => addEn(x.d.en, x.d.mult * 0.5));
    // ⑤ 中文本身：去带中文译文的句子里找（两个字一组；整个词不长的话也整个找一次）
    let z = 0;
    for (const c of chunks) {
      if (c.length <= 6 && z < 24) { add('z', c, 1); z++; }
      for (let i = 0; i + 2 <= c.length && c.length > 2 && z < 24; i++) { add('z', c.slice(i, i + 2), 0.5); z++; }
    }
    return Array.from(out.values());
  }

  /* ---------- 把所有句子摆开 ----------
     corpus(number() 的结果) → 一句一个 { si（第几段录音）, g, set（词干）, str（词干连成的一串）, zh（有中文时的原文） }。空档占位句不算。 */
  function corpus(numbered) {
    const sents = [];
    list(numbered).forEach((x, si) => {
      for (const g of sentencesOf(x.s)) {
        const raw = low([g.en, g.zh].filter(Boolean).join(' ')).replace(/['’]s\b/g, '');
        const ws = (raw.match(WORD) || []).map(stem);
        sents.push({ si, g, set: new Set(ws), str: ' ' + ws.join(' ') + ' ', zh: CJK.test(raw) ? raw : '' });
      }
    });
    return sents;
  }

  /* ---------- 打分 ----------
     rank(units, corpus) → [{ k（句子下标）, score }]，分高的在前。
     一句的分 = 它命中的每一项「少见程度 × 要紧程度」加起来（同一项命中几次只算一次）；
     越少见的词分越高，三成以上的句子里都有的词不算；前后两句里另外命中的项算一半（老师一个意思常常分两三句说）；总分太低的不要。 */
  function rank(us, sents) {
    const N = list(sents).length;
    us = list(us);
    if (!N || !us.length) return [];
    const vocab = new Set();
    for (const s of sents) s.set.forEach(w => vocab.add(w));
    const byStem = new Map();
    us.forEach((u, ui) => {
      if (u.kind !== 'w') return;
      vocab.forEach(v => { const f = alike(u.key, v); if (!f) return; let l = byStem.get(v); if (!l) byStem.set(v, l = []); l.push([ui, f]); });
    });
    const others = us.map((u, ui) => ({ u, ui })).filter(x => x.u.kind !== 'w');
    const hits = new Array(N), df = new Array(us.length).fill(0);
    sents.forEach((s, k) => {
      let h = null;
      const put = (ui, f) => { if (!h) h = new Map(); if ((h.get(ui) || 0) < f) h.set(ui, f); };
      s.set.forEach(w => { const l = byStem.get(w); if (l) for (const [ui, f] of l) put(ui, f); });
      for (const { u, ui } of others) {
        if (u.kind === 'p' ? s.str.includes(' ' + u.key + ' ') : !!(s.zh && s.zh.includes(u.key))) put(ui, 1);
      }
      if (h) { hits[k] = h; h.forEach((f, ui) => { df[ui]++; }); }
    });
    const weight = us.map((u, ui) => (!df[ui] || (N >= 40 && df[ui] / N > 0.3) ? 0 : Math.log(1 + N / df[ui]) * u.mult));
    const out = [];
    for (let k = 0; k < N; k++) {
      const h = hits[k]; if (!h) continue;
      let score = 0;
      h.forEach((f, ui) => { score += weight[ui] * f; });
      if (score <= 0) continue;
      const near = new Map();
      for (let d = -AROUND; d <= AROUND; d++) {
        const j = k + d, hj = d && j >= 0 && j < N && sents[j].si === sents[k].si ? hits[j] : null;
        if (hj) hj.forEach((f, ui) => { if (!h.has(ui) && (near.get(ui) || 0) < f) near.set(ui, f); });
      }
      near.forEach((f, ui) => { score += weight[ui] * f * 0.5; });
      if (N >= 40 && score < MIN) continue;
      out.push({ k, score });
    }
    return out.sort((a, b) => b.score - a.score || a.k - b.k);
  }

  // 给 AI 看的一行：和「问这段录音」里的写法一样（行首方括号里是时间）
  function line(g) {
    const en = String(g.en || '').replace(/\s+/g, ' ').trim(), zh = String(g.zh || '').replace(/\s+/g, ' ').trim();
    const clip = t => (t.length > LINE ? t.slice(0, LINE) + '…' : t);
    return `[${fmt(g.t)}]${g.important ? '【老师强调】' : ''}${g.starred ? '【学生标记重点】' : ''}${g.confused ? '【学生没听懂】' : ''} ${clip(en || zh)}${en && zh ? '\n　' + clip(zh) : ''}`;
  }
  const HEAD = '## 按这次的问题在逐句转写里搜到的老师原话';
  // 「原话里没搜到」这句话只在学生问的就是原话时才有用；问学习进度、复习计划、打个招呼时冒出这么一句，只会让人摸不着头脑
  const ONLY_IF = '只有当学生问的是「老师说过什么、哪节课讲的、原话是什么」这类要翻原话的问题时，才告诉他「录音原话里没搜到」，并建议换个说法或者用英文关键词再问一次；别的问题（学习进度、复习计划、把重点串一遍、打招呼这类）照常回答，不要提没搜到这件事。';

  /* ---------- 挑片段、拼成材料 ----------
     pick(rank 的结果, corpus, number 的结果, { limit, places }) → { text, places, sentences, sessions }
     从分最高的开始取（最多取 places 次），每次带前后各 AROUND 句，挨着的并成一处；分数不到最高分三成的不要；合计不超过 limit 个字。 */
  function pick(cands, sents, numbered, { limit = LIMIT, places = PLACES, note = '' } = {}) {
    const none = { text: '', places: 0, sentences: 0, sessions: 0 };
    cands = list(cands);
    if (!cands.length) return none;
    const floor = cands[0].score * 0.3;
    const chosen = [];                 // [{ si, a, b }]：句子下标的闭区间
    const taken = new Set();           // 已经带上的句子
    const build = () => {
      const bySi = new Map();
      for (const c of chosen) { let l = bySi.get(c.si); if (!l) bySi.set(c.si, l = new Set()); for (let k = c.a; k <= c.b; k++) l.add(k); }
      const blocks = [], sis = Array.from(bySi.keys()).sort((a, b) => a - b);
      let count = 0, runs = 0;
      for (const si of sis) {
        const ks = Array.from(bySi.get(si)).sort((a, b) => a - b), rows = [];
        ks.forEach((k, i) => { if (!i || k !== ks[i - 1] + 1) runs++; if (i && k !== ks[i - 1] + 1) rows.push('……'); rows.push(line(sents[k].g)); });
        count += ks.length;
        blocks.push(`### 录音${numbered[si].n}（${numbered[si].head}）\n${rows.join('\n')}`);
      }
      return { n: count, runs, sessions: sis.length,
        text: `${HEAD}\n（程序按关键词从逐句转写里搜出来的 ${runs} 处片段，每处带前后两句，中间隔着「……」；语音识别可能有错字。这不是完整转写：片段之外老师讲了什么你不知道，不要猜。${note}）\n\n${blocks.join('\n\n')}` };
    };
    let size = 200 + note.length, miss = 0;
    for (const c of cands) {
      if (chosen.length >= places || c.score < floor || miss >= 6) break;
      const si = sents[c.k].si;
      let a = c.k, b = c.k;
      while (a > 0 && c.k - (a - 1) <= AROUND && sents[a - 1].si === si) a--;
      while (b < sents.length - 1 && (b + 1) - c.k <= AROUND && sents[b + 1].si === si) b++;
      let cost = chosen.some(x => x.si === si) ? 4 : numbered[si].head.length + 16, fresh = 0;
      for (let k = a; k <= b; k++) if (!taken.has(k)) { cost += line(sents[k].g).length + 1; fresh++; }
      if (!fresh) continue;           // 这一句和它的前后句已经全在别的片段里了
      if (size + cost > limit) { miss++; continue; }
      size += cost; chosen.push({ si, a, b, k: c.k });
      for (let k = a; k <= b; k++) taken.add(k);
    }
    if (!chosen.length) return none;
    let r = build();
    while (r.text.length > limit && chosen.length > 1) { chosen.pop(); r = build(); }   // 估算万一偏小：从分最低的那处开始去掉
    if (r.text.length > limit) return none;
    return { text: r.text, places: r.runs, sentences: r.n, sessions: r.sessions, ks: chosen.map(c => c.k) };
  }
  /* 这几句到底是靠哪些词搜到的（最多 4 个，要紧的在前）：只写转写里真的出现过的那个词，给回答上面「按『期末、final』搜到…」用。
     太泛的词（example、important 这种，分量不到一半）不写；一个都说不出来就给空的，界面上就不提。 */
  function hitWords(us, sents, ks) {
    const got = new Map();
    const put = (w, v) => got.set(w, (got.get(w) || 0) + v);
    for (const k of list(ks)) {
      const s = sents[k]; if (!s) continue;
      const ws = Array.from(new Set(low(s.g.en).match(WORD) || []));
      for (const u of us) {
        if (u.mult < 0.5) continue;
        if (u.kind === 'w') ws.forEach(w => { if (alike(u.key, stem(w))) put(w, u.mult); });
        else if (u.kind === 'z' && s.zh && s.zh.includes(u.key)) put(u.key, u.mult);
      }
    }
    const out = [];
    for (const [w] of Array.from(got).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))) {
      // 「减值损失」已经有了，就不再写「减值」「值损」这种碎片；exam / exams 只留一个
      if (out.some(o => o.includes(w) || w.includes(o) || (!CJK.test(w) && stem(o) === stem(w)))) continue;
      out.push(w); if (out.length >= 4) break;
    }
    return out;
  }

  /* ---------- 一步到位 ----------
     search({ question, prev, numbered, course, limit }) → { text, sentences, sessions, places, searched, viaPrev, words }
     text 是放在材料最后的那一节（每次提问都不一样，所以必须排在不变的材料后面，前面的大段才能命中 DeepSeek 的缓存）。
     prev：上一个问题。这次的问题一句都没搜到时（「为什么？」「能举个例子吗？」这种追问没有能搜的词）退回去按上一个问题搜，并在材料和回答下面都写明。
     searched：这门课有几段录音有逐句转写；为 0 时 text 是空的（没东西可搜，什么都不用说）。 */
  function search({ question, prev, numbered, course, limit, places } = {}) {
    numbered = list(numbered);
    const sents = corpus(numbered);
    const searched = new Set(sents.map(s => s.si)).size;
    const empty = { text: '', sentences: 0, sessions: 0, places: 0, searched, viaPrev: false };
    if (!searched) return empty;
    const lex = lexicon(numbered.map(x => x.s), course);
    const opts = { limit: Math.max(1500, Math.floor(limit || LIMIT)), places: places || PLACES };
    let us = units(question, lex), got = pick(rank(us, sents), sents, numbered, opts), viaPrev = false, back = 0;
    if (!got.sentences) {
      // prev 可以是一个问题，也可以是前面的几个问题（最近的在前）：往回找最近一个搜得到原话的，最多回看 3 个。
      // 中间隔了一句「你好」「谢谢」这种闲话，再问「再讲细一点」时还能接上
      const olds = (Array.isArray(prev) ? prev : [prev]).filter(p => p && typeof p === 'string').slice(0, 3);
      for (let i = 0; i < olds.length; i++) {
        if (low(olds[i]) === low(question)) continue;
        const prevUs = units(olds[i], lex);
        const again = pick(rank(prevUs, sents), sents, numbered, Object.assign({ note: `注意：这次的问题在转写里一句都没搜到，下面是按学生${i ? '前面问过的一个' : '上一个'}问题搜到的；和这次的问题无关就不要引用。${ONLY_IF}` }, opts));
        if (again.sentences) { us = prevUs; got = again; viaPrev = true; back = i + 1; break; }
      }
    }
    if (!got.sentences) {
      return Object.assign(empty, { text: `${HEAD}\n（按这次的问题在这门课 ${searched} 段录音的逐句转写里没有搜到相关的句子。老师具体是怎么说的、在哪段录音的什么时间说的，你都不知道：不要编原话、录音编号和时间。照常根据上面的速览和笔记回答。${ONLY_IF}）` });
    }
    return { text: got.text, sentences: got.sentences, sessions: got.sessions, places: got.places, searched, viaPrev, back, words: hitWords(us, sents, got.ks) };
  }
  // 回答下面那行「这次读了什么」里，说原话的那一小段（如实写；没有逐句转写可搜时什么都不写）
  function usedLabel(res, hasBriefs) {
    if (!res || !res.searched) return '';
    if (res.sentences) return `${res.viaPrev ? `这次的问题在原话里没搜到，按${res.back > 1 ? '前面问过的' : '上一个'}问题在 ` : ''}${res.sessions} 段录音里搜到的 ${res.sentences} 句原话`;
    return hasBriefs ? '原话里没搜到相关的句子，下面只根据速览回答' : '录音的原话里没搜到相关的句子';
  }
  // 加在系统提示词最后（材料后面）
  const RULE = '\n\n【引用老师原话】材料最后「搜到的老师原话」是程序按这次的问题从逐句转写里搜出来的片段，不是完整转写。回答里用到其中的话、或者说到老师是在哪段录音什么时间讲的，就在那句话后面写（录音3 12:30）这种括号：编号照抄片段标题或速览标题里的「录音N」，时间照抄行首方括号里的；一个括号只写一个编号，同一段录音的几个时间用顿号隔开。只能写材料里真的出现过的编号和时间。材料里写着没搜到、或者搜到的片段答不了这个问题：学生问的是老师说过什么、哪节课讲的、原话是什么，就直接告诉他「录音原话里没搜到」，再根据速览和笔记回答；问的是别的（学习进度、复习计划、总结重点这类），照常回答，不用提原话没搜到。任何情况下都不要编老师的原话、编号和时间。「录音3」这种编号学生看不懂，只许写在这种括号里（界面会把它换成那段录音的名字）；正文里要说是哪节课，用它的日期或标题。';
  // 「挑几节课细读」时用：给的是逐句转写，没有另外搜，所以不提「搜到的片段」和「没搜到」
  const RULE_FULL = '\n\n【引用老师原话】学生挑了几节课要你细读，这几节给的是逐句转写（省略了哪里都写明了）。回答里用到老师的话、或者说到老师是在哪段录音什么时间讲的，就在那句话后面写（录音3 12:30）这种括号：编号照抄小标题里的「录音N」，时间照抄行首方括号里的；一个括号只写一个编号，同一段录音的几个时间用顿号隔开。这几节里找不到的，就说这几节里没找到；没挑的课这次没给你，不要说老师没讲过。任何情况下都不要编老师的原话、编号和时间。「录音3」这种编号学生看不懂，只许写在这种括号里（界面会把它换成那段录音的名字）；正文里要说是哪节课，用它的日期或标题。';

  /* ---------- 认出回答里的出处 ----------
     cites(文字) → [{ run, n, start, end, ls, le, t }]
       n：录音编号；t：秒（光写了编号没写时间是 null）；start–end：换成按钮时要换掉的那一截；
       ls–le：「录音3」这几个字的位置（同一个编号后面接着写的第二个、第三个时间没有，是 -1）；run：同一个编号带出来的算一组。
     认：（录音3 12:30）、录音 3，12:30、录音3 · 12:30、录音3（12:30）、录音3 12:30、15:02；
     不认：录音 12:30（那是没带编号的时间）、录音3分钟、录音1234。 */
  const SEP = ' \t·•,，、:：的在第于@-–—(（[【', OPENS = { '(': ')', '（': '）', '[': ']', '【': '】' };
  function timeAt(s, p) {
    const m = /^(\d{1,3})[:：](\d{2})(?:[:：](\d{2}))?/.exec(s.slice(p, p + 12));
    if (!m) return null;
    const end = p + m[0].length, after = s[end] || '';
    if (isDigit(after) || ((after === ':' || after === '：') && isDigit(s[end + 1] || ''))) return null;
    const a = Number(m[1]), b = Number(m[2]), c = m[3] == null ? null : Number(m[3]);
    if (b > 59 || (c != null && c > 59)) return null;
    return { t: c == null ? a * 60 + b : a * 3600 + b * 60 + c, end };
  }
  function cites(text) {
    const s = String(text == null ? '' : text), out = [], re = /录音\s*(\d{1,3})/g;
    let m, run = 0;
    while ((m = re.exec(s))) {
      const ls = m.index, le = ls + m[0].length, n = Number(m[1]), next = s[le] || '';
      if (!n || isDigit(next)) continue;
      if ((next === ':' || next === '：') && isDigit(s[le + 1] || '') && isDigit(s[le + 2] || '')) continue;   // 「录音 12:30」
      let p = le, k = 0, open = '';
      while (p < s.length && k < 6 && SEP.includes(s[p])) { if (OPENS[s[p]]) open = s[p]; p++; k++; }
      const tm = timeAt(s, p);
      if (!tm) {
        if (/^\s*(?:分|秒|小时|段|次|个|遍|条|句|年|月|日|号|％|%|\.\d|倍|页|行)/.test(s.slice(le, le + 4))) continue;   // 「录音3分钟」「录音3段」
        out.push({ run: ++run, n, start: ls, end: le, ls, le, t: null });
        continue;
      }
      let end = tm.end;
      if (open && s[end] === OPENS[open]) end++;   // 录音3（12:30）：收尾的括号一起换掉
      out.push({ run: ++run, n, start: ls, end, ls, le, t: tm.t });
      for (;;) {   // 同一个编号后面接着写的时间：12:30、15:02
        const j = /^[\s、，,~～\-–—和及至到]{1,4}/.exec(s.slice(end, end + 5)); if (!j) break;
        const t2 = timeAt(s, end + j[0].length); if (!t2) break;
        out.push({ run, n, start: end + j[0].length, end: t2.end, ls: -1, le: -1, t: t2.t });
        end = t2.end;
      }
      re.lastIndex = end;
    }
    return out;
  }
  /* 时间对不对得上一句话：times 是这段录音每句开始的秒数。对得上 → 那一句开始的时间（离得最近的那句）；对不上 → null。
     超出最后一句 30 秒以上（而且也超出了录音总长）就算越界。 */
  function sentenceAt(times, t, duration) {
    times = list(times);
    if (!times.length || typeof t !== 'number' || !Number.isFinite(t) || t < 0) return null;
    const last = times[times.length - 1];
    if (t > Math.max(last + 30, Number(duration) || 0)) return null;
    let lo = 0, hi = times.length - 1, at = -1;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (times[mid] <= t) { at = mid; lo = mid + 1; } else hi = mid - 1; }
    if (at < 0) return times[0];
    if (at === times.length - 1) return times[at];
    return t - times[at] <= times[at + 1] - t ? times[at] : times[at + 1];
  }
  /* 材料里真的给过 AI 哪些时间：given(材料文字) → { 编号: [秒, …] }。
     只看「### 录音N …」小标题下面的行，而且只认方括号里的（速览里的 [12:30]、搜到的片段行首的 [12:30]：录音时间都是这么写的）；
     标题行自己（里面有上课的钟点）、别的小节、老师话里提到的钟点（「周五 14:30 考试」「23:59 前交」）都不算——
     那些不是录音里的位置，AI 把它写成出处时不能变成能点的按钮（点了会跳到不相干的地方）。 */
  function given(text) {
    const out = {};
    let n = 0;
    for (const ln of String(text == null ? '' : text).split('\n')) {
      if (/^#{1,6}\s/.test(ln)) { const h = /^###\s*录音\s*(\d{1,3})(?!\d)/.exec(ln); n = h ? Number(h[1]) : 0; continue; }
      if (!n) continue;
      const re = /\[\s*(?=\d)/g;
      let m;
      while ((m = re.exec(ln))) {
        const at = m.index + m[0].length, tm = timeAt(ln, at);
        if (!tm || !/^\s*\]/.test(ln.slice(tm.end))) continue;
        (out[n] = out[n] || []).push(tm.t);
        re.lastIndex = tm.end;
      }
    }
    return out;
  }
  /* 这条回答里带时间的出处，哪些是材料里真给过的：citedTimes(回答, given 的结果) → { 编号: [秒, …] }（照回答里写的秒数记）。
     要一秒不差：行首的时间是让 AI 照抄的，抄对了就一定对得上。以前差 20 秒以内也算，几秒就有一句的课上，乱编一个时间几乎总能「对上」，
     点开却是不相干的一句。对不上的照样显示，只是普通文字、不能点。 */
  // 上文带过来的时间（givenWith 并进来的）另放在 giv 的 SAID 里：那是以前的回答记下的，老记录里有的偏了十几秒，分开放，别和这次材料里的混
  const SAID = '上文';
  const saidOf = giv => (giv && giv[SAID] && typeof giv[SAID] === 'object' ? giv[SAID] : {});
  function citedTimes(text, giv) {
    const out = {}, said = saidOf(giv);
    for (const h of cites(text)) {
      if (h.t == null) continue;
      const ts = list(giv && giv[h.n]), ex = list(said[h.n]);
      if (!ts.includes(h.t) && !ex.includes(h.t)) continue;
      if (!(out[h.n] = out[h.n] || []).includes(h.t)) out[h.n].push(h.t);
    }
    return out;
  }
  /* 追问时，上文里以前的回答会原样发给 AI，它复述那些出处时也该能点：
     givenWith(这次材料的 given, 一起发出去的上文, { 录音 id: 现在的编号 }) → 把上文各条回答里当时核对过的时间（m.citeT）并进来。
     编号按那条回答自己记的对照（m.cites）换成现在的编号；那段录音这次不在材料里的、以前没核对过的（老回答没有 citeT）不并。不改传进来的 giv。
     并进来的时间不和材料里的混在一起，单放在结果的「上文」这一格里（{ 编号: [秒, …] }）：citedTimes 对它们只认一模一样的，原因见 SAID。 */
  function givenWith(giv, msgs, nowOf) {
    const out = {}, said = {};
    for (const n of Object.keys(giv || {})) { if (n !== SAID) out[n] = list(giv[n]).slice(); }
    const old = saidOf(giv);
    for (const n of Object.keys(old)) said[n] = list(old[n]).slice();
    for (const m of list(msgs)) {
      if (!m || m.role !== 'assistant' || !m.cites || !m.citeT || typeof m.citeT !== 'object') continue;
      for (const n of Object.keys(m.citeT)) {
        const id = m.cites[n], nn = id != null && nowOf ? Number(nowOf[String(id)]) || 0 : 0;
        if (!nn) continue;
        for (const t of list(m.citeT[n])) {
          if (typeof t !== 'number' || !Number.isFinite(t) || t < 0) continue;
          if (!said[nn]) said[nn] = [];
          if (!said[nn].includes(t)) said[nn].push(t);
        }
      }
    }
    if (Object.keys(said).length) out[SAID] = said;
    return out;
  }
  /* resolver(这条回答记下的 { 编号: 录音 id }, index, 这条回答里核对过的时间) → (n, t) => { id, t, name } 或 null。
     先校验再给：编号要在这条回答的对照里、那段录音现在还在、时间对得上一句话；
     okT（citedTimes 的结果，跟着回答存着）有的话，带时间的出处还得是当时材料里真给过的。t 传 null 是光有编号的情况（只要录音在就行）。
     exact：2.11 起的新回答用，时间要正好是某句的开头；老回答不传，照旧落到最近的那一句，以前能点的还能点。
     0:00 例外：速览的第一段一律写成 0:00（brief.js），老师开口往往在几秒以后，0:00 就算第一句。 */
  function resolver(map, idx, okT, exact) {
    return (n, t) => {
      const id = map && map[n] != null ? String(map[n]) : '';
      const s = id && idx && idx.get ? idx.get(id) : null;
      if (!s) return null;
      if (t == null) return { id, t: null, name: s.name };
      if (okT && typeof okT === 'object' && !list(okT[n]).includes(t)) return null;
      const at = sentenceAt(s.times, t, s.duration);
      return at == null || (exact && t > 0 && Math.round(at) !== t) ? null : { id, t: at, name: s.name, day: s.day || '' };
    };
  }
  /* parts(文字, resolve) → [{ text } | { id, t, label }]：校验过的出处单独成一项，其余原样是文字。
     （录音3 12:30）整个括号里只有这一组出处、而且都校验过了：括号去掉（按钮自己就是一个整体）。
     nameOf(编号) → 那段录音的日期或名字（可以不给）：没通过校验的出处不能点，但「录音3」学生看不懂，照样换成「3/14 · 12:31」这种普通文字。 */
  const JOINS = /^[\s、，,~～\-–—和及至到]*$/;
  function parts(text, resolve, nameOf) {
    const s = String(text == null ? '' : text), hs = cites(s), out = [];
    const say = t => { const l = out[out.length - 1]; if (l && l.id == null) l.text += t; else if (t) out.push({ text: t }); };
    let pos = 0, lastRun = 0;
    const total = {}, okN = {};
    hs.forEach(h => { total[h.run] = (total[h.run] || 0) + 1; });
    for (const h of hs) {
      const r = h.start >= pos && resolve ? resolve(h.n, h.t) : null;
      if (!r) {
        const nm = nameOf && h.ls >= pos ? nameOf(h.n) : ''; if (!nm) continue;
        const gap = /^[\s·•,，、]*/.exec(s.slice(h.le))[0].length, timed = h.t != null && isDigit(s[h.le + gap] || '');
        say(s.slice(pos, h.ls) + nm + (timed ? ' · ' : '')); pos = timed ? h.le + gap : h.le;
        continue;
      }
      say(s.slice(pos, h.start));
      // 按钮上写「3/14 · 1:40:22」，录音全名放在 title 里（全名太长，一段话里夹三四个就没法读了）；没有日期的才写全名
      const time = r.t == null ? '' : fmt(h.t);
      out.push({ id: r.id, t: r.t, run: h.run, full: r.name + (time ? ' · ' + time : ''), label: lastRun === h.run && time ? time : time ? (r.day || r.name) + ' · ' + time : r.name });
      okN[h.run] = (okN[h.run] || 0) + 1; lastRun = h.run; pos = h.end;
    }
    say(s.slice(pos));
    for (let i = 1; i < out.length - 1; i++) {
      if (out[i].id == null || out[i - 1].id != null) continue;
      const run = out[i].run;
      let j = i;
      while (j + 2 < out.length && out[j + 1].id == null && JOINS.test(out[j + 1].text) && out[j + 2].id != null && out[j + 2].run === run) j += 2;
      const a = out[i - 1], b = out[j + 1];
      if (!b || b.id != null || okN[run] !== total[run]) { i = j; continue; }
      const open = /([(（\[【])\s*$/.exec(a.text), rest = b.text.replace(/^\s+/, '');
      if (open && rest[0] === OPENS[open[1]]) { a.text = a.text.slice(0, open.index); b.text = rest.slice(1); }
      i = j;
    }
    return out.filter(p => p.id != null || p.text);
  }
  // 这条回答里用到了哪些编号（只留对照里有的）→ { 编号: 录音 id }；一个都没有 → null。跟着这条回答存起来，以后新录了课、编号变了也还对得上。
  function cited(text, labels) {
    const out = {}; let any = false;
    for (const h of cites(text)) { const id = labels && labels[h.n]; if (id != null) { out[h.n] = String(id); any = true; } }
    return any ? out : null;
  }
  /* 旧回答再发给 AI 当上文之前：把里面的编号换成现在的编号（中间新录过课、删过录音，编号会变）。
     那段录音已经删了的、当时就是 AI 编出来的编号：换成不带编号的说法。不然旧编号会撞上现在的另一段录音，
     AI 照着上文再引用一次，就成了一个「校验得过、但指错了录音」的出处。 */
  function relabel(text, map, nowOf) {
    const s = String(text == null ? '' : text); let out = '', pos = 0;
    for (const h of cites(s)) {
      if (h.ls < 0 || h.ls < pos) continue;
      const id = map && map[h.n], nn = id != null && nowOf ? Number(nowOf[String(id)]) || 0 : 0;
      if (nn === h.n) continue;
      out += s.slice(pos, h.ls) + (nn ? '录音' + nn : id != null ? '已删除的录音' : '某段录音'); pos = h.le;
    }
    return out + s.slice(pos);
  }
  // 复制回答时：「录音3」换成那段录音的名字，别人（和以后的自己）才看得懂
  function plain(text, resolve) {
    const s = String(text == null ? '' : text); let out = '', pos = 0;
    for (const h of cites(s)) {
      if (h.ls < 0 || h.ls < pos) continue;
      const r = resolve ? resolve(h.n, null) : null;
      if (!r) continue;
      out += s.slice(pos, h.ls) + '「' + r.name + '」'; pos = h.le;
    }
    return out + s.slice(pos);
  }

  /* ---------- 界面：把回答里校验过的出处换成能点的小按钮（.tref.cref，带 data-sid / data-t） ----------
     和 Timeline.linkify 一个走法：只动文字节点，代码块、链接、按钮里的不碰；换过的不会再换。 */
  const SKIP = { CODE: 1, PRE: 1, A: 1, BUTTON: 1, SCRIPT: 1, STYLE: 1, TEXTAREA: 1 };
  function linkify(root, resolve, nameOf) {
    if (!root || !root.childNodes || !resolve) return 0;
    const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return 0;
    const nodes = [];
    (function walk(el) {
      for (const n of Array.from(el.childNodes || [])) {
        if (n.nodeType === 3) { if (/录音\s*\d/.test(n.nodeValue || '')) nodes.push(n); }
        else if (n.nodeType === 1) {
          if (SKIP[String(n.tagName || '').toUpperCase()]) continue;
          walk(n);
        }
      }
    })(root);
    let count = 0;
    for (const node of nodes) {
      const ps = parts(node.nodeValue, resolve, nameOf);
      if (!ps.some(p => p.id != null) && (ps[0] || {}).text === node.nodeValue) continue;
      const parent = node.parentNode; if (!parent) continue;
      for (const p of ps) {
        if (p.id == null) { parent.insertBefore(doc.createTextNode(p.text), node); continue; }
        const b = doc.createElement('button');
        b.setAttribute('type', 'button');
        b.className = 'tref cref';
        b.setAttribute('data-sid', p.id);
        if (p.t != null) b.setAttribute('data-t', String(p.t));
        if (p.full && p.full !== p.label) b.setAttribute('title', p.full);
        b.textContent = p.label;
        parent.insertBefore(b, node);
        count++;
      }
      parent.removeChild(node);
    }
    return count;
  }

  return { LIMIT, PLACES, RULE, RULE_FULL, stem, alike, number, listing, index, lexicon, units, corpus, rank, pick, search, usedLabel, cites, sentenceAt, resolver, parts, cited, given, givenWith, citedTimes, relabel, plain, linkify };
})();

/* ======================================================================
   问 AI：围绕笔记 / 课件 / 全部录音；只有「老师刚才问了什么」这个快捷按钮只用最近一分钟的录音
   ====================================================================== */
const CHAT_WINDOWS = [[0, '不限'], [10, '10秒'], [30, '30秒'], [60, '1分'], [120, '2分'], [180, '3分'], [300, '5分']];
const ChatOpt = {
  get() { try { return Object.assign({ win: 0, mode: 'fast', src: 'all' }, JSON.parse(localStorage.getItem('tingkeben.chatopt') || '{}')); } catch (e) { return { win: 0, mode: 'fast', src: 'all' }; } },
  set(p) { try { localStorage.setItem('tingkeben.chatopt', JSON.stringify(Object.assign(this.get(), p))); } catch (e) {} },
};
const Chat = (() => {
  let quote = null; // 引用：选中文字后点浮出来的「问 AI」（SelPop）带过来的 { text, t（从转写里选的才有：录音时间，秒） }

  // 一句转写一行：时间 + 课堂上的标记（老师强调 / 你点的重点 / 你点的没听懂）+ 英文原话，有中文翻译就另起一行
  function segLine(g, zh) { return `[${fmtTime(g.t)}]${g.important ? '【老师强调】' : ''}${g.starred ? '【学生标记重点】' : ''}${g.confused ? '【学生没听懂】' : ''} ${g.en}${zh && g.zh ? '\n　' + g.zh : ''}`; }
  function segText(segs) { return segs.map(g => segLine(g, true)).join('\n'); }

  /* 追问建议：让 AI 在回答最后另起一行写 <追问>问题一｜问题二</追问>。
     这几个函数不碰界面：把标签从正文里摘掉（学生任何时候都不该看到尖括号标签），并把里面的问题拆出来。
     全角尖括号、标签里多打的空格也认；没有用正则 lookbehind（老 iPadOS 不认）。 */
  const NEXT_FULL = /[<＜]\s*追问\s*[>＞]([\s\S]*?)[<＜]\s*\/\s*追问\s*[>＞]/g, NEXT_OPEN = /[<＜]\s*追问\s*[>＞]/, NEXT_CLOSE = /[<＜]\s*\/\s*追问\s*[>＞]/g;
  function nextItems(raw) {
    // 问题是当纯文字显示在小按钮上的：夹带的 HTML 标签、Markdown 的加粗和反引号去掉；行首的「- 」「1.」「2、」这类序号去掉
    // （「-1 是什么意思」「10.5 怎么来的」这种不是序号，不能误删）
    return String(raw || '').split(/[｜|\n]/).map(x => x.replace(/<[^>]*>/g, '').replace(/\*\*|__|`/g, '').replace(/^\s*(?:[-*•·]\s+|\d{1,2}\s*[.、)）](?!\d)\s*)/, '').trim()).filter(Boolean);
  }
  /* peelNext(回答全文) → { text: 摘掉标签后的正文, next: 追问（最多 3 个，每个不超过 40 字） } */
  function peelNext(text) {
    let s = String(text == null ? '' : text), items = [];
    // 回答太长被掐断时，ai.js 会在末尾追加一段「> ⚠️ 内容太长…」的提醒。正好掐在追问标签里的话，这段提醒会被当成「没写完的最后一个问题」吞掉，
    // 真正的半句问题反倒留下：先把提醒摘下来，处理完再接回正文末尾
    let warn = '';
    const wk = s.lastIndexOf('\n\n> ⚠️ 内容太长');
    if (wk >= 0) { warn = s.slice(wk); s = s.slice(0, wk); }
    const cut = !!warn && s.search(NEXT_OPEN) >= 0 && !NEXT_FULL.test(s);   // 掐在标签中间：最后一个问题没写完
    NEXT_FULL.lastIndex = 0;
    s = s.replace(NEXT_FULL, (all, inner) => { items = items.concat(nextItems(inner)); return ''; });
    // 只有开头、没有收尾（写到一半被截断）：从 <追问> 到结尾都不算正文；最后一个问题多半没写完，不要
    const open = s.search(NEXT_OPEN);
    if (open >= 0) {
      const tail = s.slice(open).replace(NEXT_OPEN, ''), part = nextItems(tail);
      if (part.length && (cut || !/[｜|\n?？]\s*$/.test(tail))) part.pop();
      items = items.concat(part); s = s.slice(0, open);
    }
    s = s.replace(NEXT_CLOSE, '').replace(/[<＜]\s*追\s*问?\s*$/, '').replace(/\s+$/, '');
    if (warn) s += warn.replace(/\s+$/, '');
    const next = [];
    for (const q of items) { if (q.length <= 40 && !next.includes(q) && next.length < 3) next.push(q); }
    return { text: s, next };
  }
  /* 回答还在一个字一个字往外写时用：除了 peelNext 摘的那些，结尾刚冒出来的半个标签（<、<追、<追问）也先藏住 */
  function hideNext(text) { return peelNext(text).text.replace(/[<＜]\s*$/, '').replace(/\s+$/, ''); }
  // 这段录音的速览写成文字（brief.js 还没加载、或者这段没有速览 → 空）
  function briefOf(s) { try { return s && s.brief && typeof Brief !== 'undefined' && Brief.text ? String(Brief.text(s) || '').trim() : ''; } catch (e) { return ''; } }

  /* 给 AI 的材料上限（字数）。以前录音一共只给 4 万字，一节长课就超了，前半节课直接被砍掉，
     问「老师开头讲了什么」AI 根本看不到。生成笔记时本来就是整段录音全给，模型放得下，这里也放开。
     万一模型报「太长」，send() 会自动缩到三分之一再问一次。 */
  const CTX = { note: 80000, files: 200000, rec: 300000 };

  const num = n => String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+$)/g, ',');   // 1,125
  // 2 小时 04 分 / 48 分钟 / 35 秒
  const human = sec => { const x = Math.max(0, Math.round(Number(sec) || 0)), h = Math.floor(x / 3600), m = Math.floor(x % 3600 / 60); return h ? `${h} 小时 ${String(m).padStart(2, '0')} 分` : m ? `${m} 分钟` : `${x} 秒`; };
  // 有内容的句子（断网空档的占位不算）；这段录音到几秒为止
  const saidIn = s => ((s && s.segments) || []).filter(g => g && !g.gap && (g.en || g.zh));
  const endOf = s => { const l = saidIn(s), t = l.length ? Number(l[l.length - 1].t) || 0 : 0; return Math.max(Number(s && s.duration) || 0, t + 1); };
  const inSpans = (t, spans) => spans.some(([a, b]) => t >= a && (b == null || t < b));

  /* 学生只选了一段时间：把这段录音剪成只剩那几截（新对象，不改原来的）。spans = [[从, 到], …]，到是 null 表示到最后。
     速览也只带对应的部分：分段、重点、老师交代的事按时间挑；总结说的是整节课，不带；术语只留这几截里真的提到的。 */
  function clipSession(s, spans) {
    const segments = (s.segments || []).filter(g => inSpans(Number(g.t) || 0, spans)), micLost = (Array.isArray(s.micLost) ? s.micLost : []).filter(m => m && inSpans(Number(m.t) || 0, spans));
    // clip：剪的是哪几截，过程里照着写「其余的没读」，不能说成「全部」
    const out = Object.assign({}, s, { segments, micLost, clip: spans.map(([a, z]) => fmtTime(a) + '–' + fmtTime(z == null ? endOf(s) : z)).join('、') }), b = s.brief;
    if (spans.every(([, z]) => z != null)) out.duration = 0;
    if (b && typeof b === 'object') {
      const at = x => x && typeof x.t === 'number' && inSpans(x.t, spans), l = x => (Array.isArray(x) ? x : []);
      const said = segments.map(g => (g.en || '') + ' ' + (g.zh || '')).join('\n').toLowerCase();
      out.brief = Object.assign({}, b, { tldr: '', chapters: l(b.chapters).filter(at), points: l(b.points).filter(at), todos: l(b.todos).filter(at), terms: l(b.terms).filter(x => x && x.en && said.includes(String(x.en).toLowerCase())) });
    }
    return out;
  }

  /* 「分析过程」里写的步骤：每一步是 [类别, 读了什么] 或 [类别, 什么没读到, 1]（1 = 要提醒）。
     rowsOf(fitTranscripts 里的 items) → { steps, miss, recs, n }
       miss：没逐句给 AI 的录音和时间段 [{ sid, label, from, to, n, brief? }]，回答下面的「没读到」和「只问这一段」用；
       recs：真的读到了的录音段数；n：真的逐句给了多少句。
     只写真给了的：句数是数出来的，不是估的。 */
  function rowsOf(items, opts) {
    const nameOf = s => (opts.nameOf && opts.nameOf(s)) || s.title || '这段录音';
    const ok = [], warn = [], miss = []; let recs = 0, n = 0;
    for (const it of items) {
      const all = saidIn(it.s); if (!all.length) continue;
      const name = nameOf(it.s), end = endOf(it.s), only = it.s.clip || opts.only, read = it.brief ? 0 : it.segs.filter(g => !g.gap && (g.en || g.zh)).length;
      if (read || it.brief) recs++;
      n += read;
      if (it.brief) { warn.push(['录音', `${name}：太长，只读了速览，没逐句读`, 1]); miss.push({ sid: it.s.id, label: name, from: 0, to: end, n: all.length, brief: 1 }); continue; }
      const zh = it.zhCut ? '（只带了英文原话）' : '';
      if (it.cut) {
        const to = it.from == null ? end : it.from;
        if (read) ok.push(['录音', `${name}，读了 ${num(read)} 句${zh}`]);
        warn.push(['录音', `${name} ${fmtTime(all[0].t)}–${fmtTime(to)} 没读到${it.marks ? `，标过的 ${it.marks} 句读了` : ''}`, 1]);
        miss.push({ sid: it.s.id, label: name, from: Math.floor(Number(all[0].t) || 0), to, n: it.cut });
      } else ok.push(['录音', only ? `${name} ${only}，${num(read)} 句，其余的没读${zh}` : `${name}，全部 ${num(read)} 句${it.s.live ? '，正在录的也算' : end > 1 ? '，' + human(end) : ''}${zh}`]);
    }
    // 录得多的（一份笔记挂了十几段）：读全了的并成一行，没读到的才一条条写
    const full = ok.length > 3 ? [['录音', `${ok.length} 段，读了 ${num(n)} 句${items.some(it => it.zhCut && !it.brief) ? '（较早的只带了英文原话）' : ''}`]] : ok;
    if (warn.length > 4) { const rest = warn.length - 3; warn.length = 3; warn.push(['录音', `还有 ${rest} 段也没读全`, 1]); }
    return { steps: full.concat(warn), miss, recs, n };
  }

  /* 把几段录音拼成给 AI 看的文字，尽量一句不丢：
       放得下 → 全部原样
       放不下 → 先把较早几段的中文翻译行去掉（英文原话都在）
       还放不下 → 才从最早的句子开始省略，并且明说省了多少句、从哪个时间开始才有
     返回 { text, label }：label 是显示在回答下面的那句「录音 N 段…」，实话实说。
     opts.briefs（只有问 AI 传；生成笔记不传，行为和以前一样）：放不下时多一步、少丢一点——
       ① 去掉较早几段的中文 → ② 较早的段有「课后速览」就整段换成速览，并明说 → ③ 还放不下才从最早的句子开始丢，
       但被丢的范围里带标记的句子（老师强调 / 你标的重点 / 你标的没听懂）留下。
     opts.steps（只有问 AI 传）：多返回 steps / miss / recs / n，见 rowsOf；opts.nameOf(录音) 是写给学生看的名字，opts.only 是他选的时间段。
     opts.head(录音)：每段的小标题自己定（课程级细读要写成「### 录音3 · …」，回答里的出处才对得上）。 */
  function fitTranscripts(list, budget, opts) {
    const useBriefs = !!(opts && opts.briefs);
    const items = list.map(s => ({ s, zh: true, segs: typeof Timeline !== 'undefined' && Timeline.rows ? Timeline.rows(s) : s.segments || [], cut: 0 }));   // 收不到声音的那几段也占一行，不然 AI 以为那会儿没讲东西
    const cost = (it, g) => 12 + (g.important ? 6 : 0) + (g.starred ? 8 : 0) + (g.confused ? 7 : 0) + (g.en || '').length + (it.zh && g.zh ? g.zh.length + 2 : 0);
    const size = it => it.segs.reduce((n, g) => n + cost(it, g), 0);
    let total = items.reduce((n, it) => n + size(it), 0);
    let noZh = 0, dropped = 0, briefed = 0, marksKept = 0;
    for (const it of items) {
      if (total <= budget) break;
      const before = size(it); it.zh = false; const after = size(it);
      if (after < before) { noZh++; it.zhCut = true; total -= before - after; }
    }
    if (useBriefs) {
      // ② 较早的段（最近一段不换）有速览：整段换成速览
      for (let i = 0; i < items.length - 1 && total > budget; i++) {
        const it = items[i], bt = briefOf(it.s), before = size(it);
        if (!bt || bt.length + 40 >= before) continue;
        it.brief = bt; it.segs = []; total -= before - (bt.length + 40); briefed++;
      }
      // ③ 从最早的句子开始丢；被丢范围里带标记的留下。
      //    留下的这些加起来最多占上限的四分之一（平时远远用不到）：不然标记特别多的时候，为了留住很早以前的标记句，
      //    反而要把最近讲的整段丢掉；也保证最后一定不超过模型一次能读的长度
      const marked = g => !!(g.important || g.starred || g.confused);
      let room = Math.max(0, Math.floor(budget / 4));
      for (const it of items) {
        if (total <= budget) break;
        if (it.brief) continue;
        const all = it.segs, keep = []; let k = 0;
        for (; k < all.length && total > budget; k++) {
          const g = all[k], c = cost(it, g);
          if (marked(g) && c <= room) { keep.push(g); room -= c; } else { total -= c; if (!g.lost) it.cut++; }
        }
        it.marks = keep.length; it.from = k < all.length ? all[k].t : null; it.segs = keep.concat(all.slice(k));
      }
      for (const it of items) { dropped += it.cut; marksKept += it.marks || 0; }
      noZh = items.filter(it => it.zhCut && it.segs.length).length;   // 换成了速览、或者一句都没留下的段，就不提「只带了英文」了
    } else {
      for (const it of items) {
        if (total <= budget) break;
        let k = 0;
        while (k < it.segs.length && total > budget) { total -= cost(it, it.segs[k]); k++; }
        it.cut = k; dropped += k; it.segs = it.segs.slice(k);
      }
    }
    const kept = items.filter(it => it.segs.length || it.brief);
    const sentences = kept.reduce((n, it) => n + it.segs.filter(g => !g.lost).length, 0);
    const blocks = items.map((it, i) => {
      if (!it.segs.length && !it.brief) return '';
      const head = opts && opts.head ? opts.head(it.s) : `### 第 ${i + 1} 段${items.length > 1 && i === items.length - 1 ? '（最近一段）' : ''}${it.s.title ? '：' + it.s.title : ''}`;
      if (it.brief) return head + '\n（这一段太长，只给了速览，没有逐句转写；速览里没写的细节不要猜）\n' + it.brief;
      const gap = !it.cut ? '' : !useBriefs ? `\n……（这一段 ${fmtTime(it.segs[0].t)} 之前的 ${it.cut} 句太长没给你，不要猜那部分讲了什么）`
        : `\n……（这一段${it.from == null ? '' : ' ' + fmtTime(it.from) + ' 之前'}有 ${it.cut} 句太长没给你${it.marks ? `，那部分只留了带标记的 ${it.marks} 句` : ''}；没给的部分不要猜讲了什么）`;
      return head + gap + '\n' + it.segs.map(g => segLine(g, it.zh)).join('\n');
    }).filter(Boolean);
    const caveats = [];
    if (briefed) caveats.push(`较早 ${briefed} 段只带了速览`);
    if (dropped) caveats.push(`太长，最早的 ${dropped} 句没带上` + (marksKept ? `，不过那部分里带标记的 ${marksKept} 句留着` : ''));
    if (noZh > 0) caveats.push('较早的只带了英文原话');
    // 开了 briefs 以后，整段没给的不一定是最早那几段（更早的可能换成了速览），所以换个说法；不开时一个字不变
    const gone = kept.length < items.length ? (useBriefs ? `，其中 ${items.length - kept.length} 段太长没给你` : `，最早的 ${items.length - kept.length} 段太长没给你`) : '';
    const out = {
      text: `## 课堂录音转写（共 ${items.length} 段${gone}；按时间从早到晚）\n${blocks.join('\n\n')}`,
      label: `录音 ${kept.length} 段 ${sentences} 句` + (caveats.length ? `（${caveats.join('；')}）` : '（全部）'),
    };
    return opts && opts.steps ? Object.assign(out, rowsOf(items, opts)) : out;
  }

  // 文字里最后一个页码（「[第12页]」）；没有页码标记的是 0
  const lastPage = t => { const re = /\[第(\d+)页\]/g; let m, n = 0; while ((m = re.exec(t || ''))) n = Math.max(n, Number(m[1])); return n; };

  /* 返回 { text, used, base, fresh, steps, sum, miss }：text 是拼好的整份材料（DeepSeek 用）；base / fresh 是同一份材料拆成「不常变的」和「每次都变的」两半（Claude 用）。
     used 是「这次真的读了哪些东西」，存在 note 里（没更新的旧设备靠它显示）；steps / sum / miss 是回答上面「分析过程」里的一行行、收起来时的那句话、没读到的录音。
     以前不管读没读到，一律写「读了笔记和课件」，空白笔记、没关联课件时也这么写，看着像引用了其实没有。
     顺序是有讲究的：不常变的（笔记、课件、录音）放前面，常变的（正在看的页、最近几句）放最后，
     这样上课时连着问几个问题，前面一大段能命中 DeepSeek 的缓存，又快又便宜。
     scale：材料上限的倍数，模型嫌太长时用 1/3 重来。
     only：学生自己选的范围，{ label, what }，在录音前面写明「其余的没给你」；step(一步)：每读完一样就叫一次，界面跟着多一行。 */
  async function buildContext({ note, fileIds, sessions, pageHint, focus, saying, scale = 1, session, only, step }) {
    const parts = [], used = [], steps = [], miss = [];
    const did = row => { steps.push(row); if (step) step(row); };
    // 一份笔记可以录好几段（每节课一段）：按时间顺序全部带上
    const list = (sessions || []).filter(x => x && (x.segments || []).length);
    // 问这段录音（session）：转写前面先放这节课的速览，AI 先有个提纲，再去转写里找细节和时间
    const bt = session ? briefOf(session) : '';
    const tr = list.length ? fitTranscripts(list, Math.max(2000, Math.floor(CTX.rec * scale) - bt.length), { briefs: true, steps: true, only: session && only ? only.label : '', nameOf: nameIn(list) }) : null;
    const sayRecs = () => { if (tr) { tr.steps.forEach(did); miss.push(...tr.miss); } };
    if (session) {
      sayRecs();
      if (bt) { const b = session.brief, c = (b.chapters || []).length, k = (b.points || []).length; did(['速览', [c && `${c} 个分段`, k && `${k} 个重点`].filter(Boolean).join('、') || (only ? '选的这一段' : '这节课的总结')]); }
    }
    const hasMd = !!(note && String(note.markdown || '').trim());
    if (hasMd) {
      const lim = Math.floor(CTX.note * scale), cut = note.markdown.length > lim;
      parts.push(`## 笔记：${note.title}\n${note.markdown.slice(0, lim)}${cut ? '\n……（笔记太长，后面的省略了）' : ''}`);
      used.push('笔记' + (cut ? '（太长，只读了前面）' : ''));
      did(cut ? ['笔记', `${note.title}：太长，只读到前面一部分`, 1] : ['笔记', note.title]);
    }
    const ids = [...new Set([...(fileIds || []), ...((note && note.sourceFileIds) || [])])];
    const files = (await Promise.all(ids.map(id => DB.get('files', id)))).filter(f => f && f.text);
    let cutFiles = 0;
    for (const f of files) {
      const lim = Math.max(4000, Math.floor(CTX.files * scale / files.length));
      const cut = f.text.length > lim; if (cut) cutFiles++;
      parts.push(`## 课件：${f.name}\n${f.text.slice(0, lim)}${cut ? '\n……（这份课件太长，后面的页没有给你，不要引用没给的页）' : ''}`);
      const pages = lastPage(cut ? f.text.slice(0, lim) : f.text);
      if (cut) did(['课件', `${f.name} ${pages ? `只读到第 ${pages} 页` : '太长，只读到前面一部分'}`, 1]);
      else if (files.length <= 3) did(['课件', f.name + (pages > 1 ? `，第 1–${pages} 页` : '')]);
    }
    if (files.length > 3 && cutFiles < files.length) did(['课件', `${files.length - cutFiles} 份，都读全了`]);
    if (files.length) used.push(`课件 ${files.length} 份` + (cutFiles ? `（${cutFiles} 份太长，只读了前面几页）` : ''));
    // 自己选了范围：先说清楚，AI 才不会拿没给的部分乱猜，也不会以为「老师没讲过」
    if (only && tr) parts.push(`## 这次的范围\n学生只选了${only.what}，其余的没有给你。问到没给的部分，就说这次没读那一段，让他把范围换回${session ? '整节课' : '全部资料'}再问，不要猜，也不要说老师没讲过。`);
    if (bt) { parts.push(`## ${only ? '选中部分的速览' : '这节课的速览'}（AI 整理的提纲，细节以后面的转写为准）\n${bt}`); used.push('这节课的速览'); }
    if (tr) { parts.push(tr.text); used.push(only ? `录音只读了${only.label}，${tr.n} 句` : tr.label); }
    if (!session) sayRecs();
    const fixed = parts.length;
    if (pageHint) { parts.push(`## 学生正在看的课件页：${pageHint.name} 第${pageHint.page}页\n${pageHint.text || '（这一页没有读到文字）'}`); used.push(`正在看的第 ${pageHint.page} 页`); did(['课件', `正在看的第 ${pageHint.page} 页`]); }
    if (focus) { parts.push(focus.text); used.push(focus.label); did(['录音', focus.label]); }
    if (saying) parts.push(`## 老师正在说的这一句（还没说完，接在上面录音的最后；语音识别可能有错字）\n[正在说] ${saying}`);
    const sum = [tr && tr.recs ? (only ? only.label : `${tr.recs} 段录音`) : '', files.length ? `${files.length} 份课件` : ''].filter(Boolean);
    if (!sum.length && saying) { sum.push('老师正在说的这一句'); used.push('老师正在说的这一句'); did(['录音', '老师正在说的这一句']); }
    if (!sum.length && hasMd) sum.push('笔记');
    return { text: parts.join('\n\n'), used, base: parts.slice(0, fixed).join('\n\n'), fresh: parts.slice(fixed).join('\n\n'), steps, miss, sum: sum.length ? '读了 ' + sum.join('、') : '' };
  }
  // 几段录音在界面上叫什么：标题一样的带上日期，不然「没读到：课堂录音」不知道是哪一段。正在录的那段照写「正在录的这节课」
  function nameIn(list) {
    const live = list.filter(s => s.live), old = list.filter(s => !s.live), m = new Map();
    Recall.number(old, fmtDate).forEach(x => m.set(x.s, x.name));
    live.forEach(s => m.set(s, s.title || '正在录的这节课'));
    return s => m.get(s) || s.title || '这段录音';
  }

  // 加在系统提示词最后（放在材料后面，不影响前面一大段命中缓存）；上课时不加，回答越短越好
  const NEXT_ASK = '\n\n【追问建议】回答写完以后，另起一行写 <追问>问题一｜问题二｜问题三</追问>：给 2-3 个学生看完这次回答最可能接着问的问题，每个不超过 20 个字，要和这次回答直接相关，用「｜」隔开。没有合适的就不写这一行。正文里不要提这个标签。';

  /* host: 放聊天框的元素；opts.getLive() 返回正在录的 LiveSession（给了就是工作台：输入框上面常驻「老师刚才问了什么」）；opts.getPage() 返回 {fileId,name,page,text}
     opts.session：问这段录音——聊天记录存在这段录音上，材料是它的速览 + 全部转写（+ opts.note：挂着这段录音的笔记和它的课件，只当材料）
     opts.onSeek(t)：回答里的时间点开原话以后，又点了「从这里听」；opts.ask：装好后立刻替用户发出这个问题
     opts.scope：空状态里「会读：…」那一行，纯文字或者 (facts) => 纯文字（这里统一转义，调用方不要自己 esc）；问录音和笔记时不用传，这里自己现数；
     opts.suggestions：快捷问题，string 或 { label, text }；opts.getExtra({ question, prev, prevs, scale, pick }) 可以返回字符串，也可以返回 { text, label, tail, cite, steps, sum, miss }
       （tail：每次提问都不一样的那部分材料，排在所有材料的最后；cite：{ labels: { 编号: 录音 id }, index }，回答里的出处靠它校验；
         steps / sum / miss：「分析过程」里写的，见 buildContext；pick：他挑了几节课细读时是 { ids, spans, what, label, clip }，没挑是 null）
     opts.recall：课程级问 AI 用（翻原话）——{ index(ids) → Promise<Map>（装好时读一次，旧回答里的出处才点得动）, recs() → 编好号的录音 }
     opts.tools：「新对话」「⋯」画在哪个元素里（抽屉标题行、工作台的标签行、课程页标题行）。不给就自己在消息区上面画一行
     opts.drawer：在右侧抽屉里 */
  // 问这段录音时加：让 AI 把录音位置写成（录音 12:30），界面才分得清哪些是录音位置、哪些是钟点（周五 17:00 前交）
  const CITE_TIME = '\n\n【引用录音位置】说到老师在录音里哪儿讲的，把时间写成（录音 12:30）这种样子，时间照抄转写行首的。作业截止、上课钟点这类不是录音位置的时间，照常写，不要加「录音」两个字。';
  // 正在回答的是哪一份（表名:id，录音 / 笔记 / 课程都登记）→ 那次请求的 AbortController。同一份东西的另一个聊天框（抽屉关了又开、换页面再回来）这时不能拿库里的旧记录顶掉内存里的，
  // 也先不让发新问题；但它能用这个 AbortController 把那次回答停掉（以前回答卡住时，新聊天框里没有任何停止的入口，只能刷新页面）
  const answering = new Map();
  const drafts = new Map();      // 打了还没发的字（表名:id → 文字）：抽屉关了又开、切走标签、换页面再回来都还在；只在内存里，刷新就没了
  const wipes = new Map();       // 聊天记录被「清空」过几次（表名:id → 次数）：清空以后才写完的回答不再放回去、不再存库
  const STALL_MS = 90000;        // 回答这么久一点动静都没有（思考内容、排队心跳都算动静）：当作连接挂住了，自己停下

  /* ---------- 图标（都是线条，跟着文字颜色走） ---------- */
  const ic = p => `<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${p}</svg>`;
  const I = {
    up: ic('<path d="M12 19V5M5.5 11.5 12 5l6.5 6.5" stroke-width="2.3"/>'), stop: ic('<rect x="6" y="6" width="12" height="12" rx="2.5" fill="currentColor" stroke="none"/>'),
    down: ic('<path d="M12 5v14M5.5 12.5 12 19l6.5-6.5"/>'), chev: ic('<path d="m9 6 6 6-6 6"/>'), cd: ic('<path d="m6 9 6 6 6-6"/>'), back: ic('<path d="m15 6-6 6 6 6"/>'),
    copy: ic('<rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M15 9V6.5A2.5 2.5 0 0 0 12.5 4h-6A2.5 2.5 0 0 0 4 6.5v6A2.5 2.5 0 0 0 6.5 15H9"/>'),
    redo: ic('<path d="M19.5 12a7.5 7.5 0 1 1-2.3-5.4L20 9.3"/><path d="M20 4.5v4.8h-4.8"/>'), src: ic('<path d="M5 6h14M5 12h14M5 18h8"/>'), go: ic('<path d="M12 18.5V6M6.5 11.5 12 6l5.5 5.5"/>'),
    play: ic('<path d="M8 5.5v13l10.5-6.5z" fill="currentColor"/>'), x: ic('<path d="M6 6l12 12M18 6 6 18"/>'), ck: ic('<path d="m5 12.5 4.5 4.5L19 7.5" stroke-width="2.2"/>').replace('<svg', '<svg class="ck"'),
    neu: ic('<path d="M12 4H7a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-5"/><path d="M18 3v6M15 6h6"/>'), dots: ic('<circle cx="5.5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="18.5" cy="12" r="1.4" fill="currentColor"/>'),
    hand: ic('<path d="M8 12V6.2a1.4 1.4 0 0 1 2.8 0V11m0-.6V4.8a1.4 1.4 0 0 1 2.8 0V11m0-.4V6a1.4 1.4 0 0 1 2.8 0v7.5c0 4-2.3 6.5-5.8 6.5-3 0-4.5-1.4-6-4.2L3.6 13a1.45 1.45 0 0 1 2.4-1.5L8 14"/>'),
  };

  /* ---------- 浮出来的小东西（两个菜单、⋯、原话）：点别处、按 Esc、换页面就收 ----------
     Esc 在捕获阶段接住：菜单开着时先收菜单，不会连抽屉一起关掉。 */
  const floats = new Set();   // { el, owner（点开它的那个按钮）, close(要不要把焦点还给 owner) }
  // 菜单开着时，第一下点外面只收菜单：不然会穿过去点到快捷问题、追问，一个没想问的问题就发出去了（还要花钱）。
  // 输入框那一块和标题那一行的按钮放行；看原话的小卡片不挡住别的，也不用拦
  let eat = false;
  const PASS = '.chat-in, .chat-tools, .drawer-head';
  function floatOn(f) { for (const o of [...floats]) if (o !== f) o.close(); floats.add(f); }
  document.addEventListener('pointerdown', e => {
    eat = false;
    for (const f of [...floats]) {
      if (f.el.contains(e.target) || (f.owner && f.owner.contains(e.target))) continue;
      if (!f.el.classList.contains('quote-pop') && !(e.target.closest && e.target.closest(PASS))) eat = true;
      f.close();
    }
  }, true);
  document.addEventListener('click', e => { if (!eat) return; eat = false; if (e.detail > 0) { e.preventDefault(); e.stopPropagation(); } }, true);   // detail 是 0 的是键盘按出来的，不拦
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing) return;
    const open = [...floats].filter(f => f.el.isConnected && !f.el.hidden);
    if (!open.length) return;
    e.preventDefault(); open.forEach(f => f.close(true));
  }, true);
  window.addEventListener('hashchange', () => { for (const f of [...floats]) f.close(); });
  // 菜单里用上下方向键挪
  const arrows = el => el.addEventListener('keydown', e => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const all = $$('button, input', el).filter(b => b.getClientRects().length && !b.disabled), i = all.indexOf(document.activeElement);
    if (all.length) { e.preventDefault(); all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus(); }
  });

  /* ---------- 分析过程 ----------
     p = { phase: read | wait | think | done | stop, secs（想了几秒，没想过是 null）, steps, sum, text（思考内容）, open } */
  const whole = n => Math.max(0, Math.round(Number(n) || 0));   // 秒数来自存着的记录（备份、别的设备），不一定是数字：先变成数字再往页面上写
  const secsText = x => { const n = whole(x); return n >= 60 ? `${Math.floor(n / 60)} 分 ${String(n % 60).padStart(2, '0')} 秒` : n < 1 ? '不到 1 秒' : `${n} 秒`; };
  const warnText = steps => { const w = (steps || []).filter(x => x[2]); return !w.length ? '' : w.length === 1 && w[0][0] === '录音' ? '缺一段' : '有没读全的'; };
  function thinkLabel(p) {
    const n = whole(p.secs);
    if (p.phase === 'read') return '正在读资料…';
    if (p.phase === 'wait') return '正在等 AI 回应…' + (n >= 1 ? ' ' + secsText(n) : '');
    if (p.phase === 'think') return '正在想…' + (n >= 1 ? ' ' + secsText(n) : '') + (n > 15 ? '，可以先看别的' : '');
    if (p.phase === 'stop') return p.secs == null ? '还没等到回答就停了' : n < 1 ? '刚开始想就停了' : `想到第 ${secsText(n)}停了`;
    const w = warnText(p.steps);
    return esc([p.secs == null ? '' : n < 1 ? '想了不到 1 秒' : '想了 ' + secsText(n), p.sum].filter(Boolean).join(' · ') || '这次的过程') + (w ? `，<b>${w}</b>` : '');
  }
  // 写到一半的「（录音4 1:4」先藏住：整个括号写完才认得出是哪段录音，提前露出来学生看到的是一个看不懂的编号，写完那一下还会跳
  const hideOpenCite = t => String(t || '').replace(/[（(]\s*[录音\s\d:：、，,；;~～–—-]{0,60}$/, '');
  // 横着放不下的表格、代码块：右边淡出去，一看就知道还能往右滑
  const edges = root => $$('.tbl, pre', root).forEach(x => x.classList.toggle('more-right', x.scrollWidth - x.clientWidth - x.scrollLeft > 4));
  const stepsHTML = steps => (steps || []).map(x => `<li${x[2] ? ' class="warn"' : ''}><b>${esc(x[0])}</b><span>${esc(x[1])}</span></li>`).join('');
  function thinkHTML(p) {
    // 不读资料、也没想过：没有什么过程可写，整块不画
    if ((p.phase === 'done' || p.phase === 'stop') && p.secs == null && !p.text && !(p.steps || []).length && p.phase !== 'stop') return '';
    const on = p.phase === 'read' || p.phase === 'wait' || p.phase === 'think';
    return `<div class="think${p.open ? ' open' : ''}"><button type="button" class="think-h" aria-expanded="${!!p.open}"><span class="lb${on ? ' on' : ''}${warnText(p.steps) && !on ? ' warn' : ''}">${thinkLabel(p)}</span>${I.chev}</button>`
      + `<div class="think-box"><div class="think-in"${p.open ? '' : ' inert'}><ul class="think-steps">${stepsHTML(p.steps)}</ul><div class="think-text" tabindex="0" role="region" aria-label="思考内容"${p.text ? '' : ' hidden'}>${esc(p.text || '')}</div></div></div></div>`;
  }
  function openThink(k, on, snap) {
    k.classList.toggle('snap', !!snap); k.classList.toggle('open', on);
    $('.think-h', k).setAttribute('aria-expanded', String(on)); $('.think-in', k).inert = !on;
  }

  /* 存多少思考文字：聊天记录跟着录音 / 笔记 / 课程整条上传，所以只留最近 6 条回答的、每条最多 4,000 字（合起来最多约 72 KB）；
     更早的只留秒数和步骤。截过的写明「后面的没存」，别让人以为 AI 想到一半断了。 */
  const KEEP_THINK = 6, THINK_MAX = 4000;
  function slimThoughts(chat) {
    let left = KEEP_THINK;
    for (let i = chat.length - 1; i >= 0; i--) { const p = chat[i].pr; if (p && p.th && --left < 0) { const q = Object.assign({}, p); delete q.th; chat[i].pr = q; } }
    return chat;
  }
  const clipThink = t => { t = String(t || '').trim(); return t.length > THINK_MAX ? t.slice(0, THINK_MAX) + '\n（后面的没存）' : t; };

  /* 公式：约定 AI 写成 ```公式 的代码块，这里挂上 .fx 按公式排。折行要折在运算符前面：
     ÷ × · 两边的空格、+ − = 后面的空格换成不换行空格。没更新的旧设备显示成普通代码块，也看得懂。 */
  function dressFx(body) {
    $$('pre > code', body).forEach(c => {
      if (!c.classList.contains('language-公式') || c.parentElement.classList.contains('fx')) return;
      c.parentElement.classList.add('fx');
      if (!c.firstElementChild) c.textContent = c.textContent.replace(/\s+$/, '').replace(/ ?([÷×·]) ?/g, '\u00a0$1\u00a0').replace(/([+−=-]) /g, '$1\u00a0');
    });
  }
  // 正在写的小圆点：跟在最后一个字后面，不另起一行
  function dotAt(body) {
    let n = body;
    while (n.lastElementChild && !(n.lastElementChild.nextSibling && String(n.lastElementChild.nextSibling.textContent || '').trim())) n = n.lastElementChild;
    if (n.matches('strong, em, code, a, br, hr, img, button') && n !== body) n = n.parentElement;
    if (n.matches('table, thead, tbody, tr, pre')) n = body;
    n.insertAdjacentHTML('beforeend', '<i class="msg-dot" aria-hidden="true"></i>');
  }
  // 存着的问题拆成「引用的那句」和「问题」：关于这段（录音 22:05）：「…」换行后面是问题
  const QUOTED = /^关于这段(?:（录音 ([\d:]+)）)?：「([\s\S]*?)」\n([\s\S]+)$/;
  const splitQuote = c => { const m = QUOTED.exec(c || ''); return m ? { ref: (m[1] ? m[1] + ' ' : '') + m[2], text: m[3] } : { ref: '', text: String(c || '') }; };

  function mount(host, { note, course, session, onSeek, ask, getLive, getPage, getFileIds, getExtra, extraLabel, compact, suggestions, scope: scopeText, recall, tools, drawer } = {}) {
    const store = session || note || course; // 聊天记录存在录音 / 笔记里；都没有就存在课程里
    store.chat = store.chat || [];
    const place = session ? 'session' : getLive ? 'desk' : recall ? 'course' : 'note';
    let busy = null, starting = false;
    const quick = suggestions || (session ? [
      '这节课讲了什么？', '老师强调了哪些重点？', '有没有布置作业或提到考试？',
      (session.confused || []).length ? { label: `把我标了没听懂的 ${session.confused.length} 处再讲一遍`, text: '把我在课上标了「没听懂」的地方（转写里带【学生没听懂】的句子和它前后）用中文再讲一遍，每一处写上录音时间。' } : null,
      { label: '考考我', text: '根据这节课讲的内容出 3 道考试风格的题（选择或计算），答案和解析直接写在每道题下面。' },
    ] : [
      // 录过音的笔记才有「老师刚才问了什么」；工作台的那一个常驻在输入框上面，不放进这里
      place === 'note' && noteSessionIds(note).length ? { q: 'teacher', label: '老师刚才问了什么？' } : null,
      { q: 'hard', label: '解释最难的概念' }, { q: 'quiz', label: '考考我' },
    ]).filter(Boolean);
    const quickBtn = (x, more = '', icon = '') => {
      const o = typeof x === 'string' ? { text: x } : x, text = String(o.text || o.label || ''), lab = String(o.label || text);
      return !lab ? '' : o.q ? `<button type="button"${more} data-q="${esc(o.q)}">${esc(lab)}${icon}</button>` : `<button type="button"${more} data-s="${esc(text)}"${lab !== text ? ` data-l="${esc(lab)}"` : ''}>${esc(lab)}${icon}</button>`;
    };
    const PH = { session: '问这段录音…', desk: '问任何问题…', course: '问这门课的任何问题…', note: '问这份笔记…' };
    host.innerHTML = `
      <div class="chat${compact ? ' compact' : ''}${drawer ? ' in-drawer' : ''}">
        ${tools ? '' : '<div class="chat-tools"></div>'}
        <div class="chat-log" id="chat-log"></div>
        <div class="sr-only" role="status" id="chat-say"></div>
        <div class="chat-dock">
          <button type="button" class="chat-down" hidden aria-label="回到最新">${I.down}</button>
          ${place === 'desk' ? `<div class="chat-first"><button type="button" class="chat-teacher" data-q="teacher">${I.hand}老师刚才问了什么？</button>${getPage ? '<button type="button" class="chat-page" data-q="page">总结这一页</button>' : ''}</div>` : ''}
          <div class="chat-in">
            <div class="chat-pop" id="chat-pop-scope" role="menu" aria-label="分析范围" hidden>
              <div class="pop-main">
                <div id="chat-src"></div>
                ${place === 'desk' ? `<div class="pop-sep"></div><div class="pop-sec"><b>重点看最近</b><small>录音照样全读，让 AI 多留意刚讲的</small><div class="pop-chips" id="chat-win" role="radiogroup" aria-label="让 AI 重点看老师最近多久讲的内容">${CHAT_WINDOWS.map(([v, l]) => `<button type="button" role="radio" data-w="${v}">${l}</button>`).join('')}</div></div>` : ''}
                ${session ? '<div id="chat-docs-row" hidden><div class="pop-sep"></div><button type="button" class="pop-row sw" id="chat-docs" role="menuitemcheckbox"><b>也读关联的笔记和课件</b><small></small><span class="pop-sw"></span></button></div>' : ''}
              </div>
              <div class="pop-sub" hidden></div>
            </div>
            <div class="chat-pop" id="chat-pop-how" role="menu" aria-label="回答方式" hidden>
              <div id="chat-mode">${['fast', 'deep'].map(m => `<button type="button" class="pop-row" role="menuitemradio" data-m="${m}"><b>${m === 'fast' ? '快速' : '详细'}</b>${I.ck}<small></small></button>`).join('')}</div>
              <div id="chat-deeper-row" hidden><button type="button" class="pop-row" role="menuitemradio" id="chat-deeper"><b>深入</b>${I.ck}<small id="chat-deeper-why"></small></button></div>
              <div class="pop-note" id="chat-how-note" hidden></div>
            </div>
            <div class="chat-quote" id="chat-quote" hidden><span></span><button type="button" aria-label="去掉引用">${I.x}</button></div>
            <textarea id="chat-text" rows="1" placeholder="${PH[place]}" aria-label="输入问题（回车发送，Shift + 回车换行）" enterkeyhint="send"></textarea>
            <div class="chat-bar">
              <span class="chat-scopebox"><button type="button" class="chat-pill" id="chat-scope" aria-haspopup="menu" aria-expanded="false"></button><button type="button" class="off" id="chat-scope-off" aria-label="回到默认范围">${I.x}</button></span>
              <button type="button" class="chat-pill" id="chat-how" aria-haspopup="menu" aria-expanded="false"></button>
              <button type="button" class="chat-send" id="chat-send" disabled aria-label="发送">${I.up}</button>
            </div>
          </div>
        </div>
      </div>`;
    const log = $('#chat-log', host), input = $('#chat-text', host), dock = $('.chat-dock', host), downBtn = $('.chat-down', host);
    const sn = session ? 'sessions' : note ? 'notes' : 'courses';
    const sayEl = $('#chat-say', host), sayNow = t => { const el = sayEl; if (el && el.textContent !== t) el.textContent = t; };   // 读屏只念阶段，不念秒数
    // 只存聊天记录这一栏：在同一个事务里读库里最新的那条、只改 chat 再写回去（DB.patch）。以前直接把手上这份（可能是旧的）整条写回，
    // 会把这期间在别处改的东西（画板手写、掌握进度、改名、刚生成的速览）盖掉。记录已经被删了就不写。
    const saveChat = () => DB.patch(sn, store.id, cur => { cur.chat = slimThoughts(store.chat); });
    // 这份东西（录音 / 笔记 / 课程）在别的聊天框里还有回答没写完：抽屉关了又开、切走标签又切回来、换了页面再回来
    const key = sn + ':' + store.id;
    let mine = false;   // 「正在回答」是不是这个聊天框自己登记的（回答写完到存好库之间 busy 已经清了，但还算自己的）
    const elsewhere = () => !busy && !mine && answering.has(key);
    // 放开「正在回答」，并告诉开着同一份的别的聊天框：库里有新的了
    const release = () => {
      if (!mine) return;
      answering.delete(key); mine = false;
      try { document.dispatchEvent(new CustomEvent('tkb-chat', { detail: { key, from: log } })); } catch (e) {}
    };
    /* 聊天记录以库里的为准：手上这份可能是画页面那一刻的旧样子（回答到一半离开又回来、另一台设备同步来新的一问一答），
       照它存回去会把中间问的几条盖掉。上次没存进库的时候（unsaved）手上的才是全的，不换。换了就马上重画，页面和记录要对得上。 */
    let unsaved = false;
    const takeChat = cur => {
      if (unsaved || !cur || !Array.isArray(cur.chat) || JSON.stringify(cur.chat) === JSON.stringify(store.chat)) return false;
      store.chat = cur.chat; return true;
    };
    const inClass = () => !!(getLive && getLive());

    /* ---------- 这里有哪些资料（菜单和空状态里的数字都从这儿来，从本机现数，不估） ---------- */
    const facts = { recs: [], n: 0, files: 0, note: '', fileNames: [] };
    const takeFacts = (sessions, noteRec) => {
      facts.recs = (place === 'course' ? sessions : Recall.number(sessions, fmtDate)).map(x => ({ id: x.s.id, s: x.s, name: x.name, n: saidIn(x.s).length, dur: endOf(x.s), at: Number(x.s.startedAt) || 0 })).filter(r => r.n);
      const live = inClass() ? getLive() : null, liveId = live && live.record ? live.record.id : null;
      facts.n = facts.recs.filter(r => r.id !== liveId).reduce((n, r) => n + r.n, 0) + (live ? saidIn(live).length : 0);
      if (noteRec) { facts.note = String(noteRec.title || '笔记'); facts.files = (noteRec.sourceFileIds || []).length; }
    };
    const gone = () => !host.isConnected || !host.contains(log);   // 页面换了，或者这一栏已经换成新的聊天框
    const loadFacts = async withNames => {
      try {
        const nowNote = note ? await DB.get('notes', note.id) || note : null;
        const sessions = session ? [await DB.get('sessions', session.id) || session] : recall ? (recall.recs ? await recall.recs() : []) : nowNote ? await noteSessions(nowNote) : [];
        takeFacts(sessions, nowNote);
        if (withNames && nowNote) facts.fileNames = (await Promise.all((nowNote.sourceFileIds || []).map(id => DB.get('files', id)))).filter(Boolean).map(f => f.name);
      } catch (e) {}
      if (gone()) return;
      syncOpts(); if (!popS.hidden) fitPop(popS);   // 读到了几份课件、几段录音，菜单会多出几行
    };
    // 「会读：…」写真实的数量。课程页和工作台由那边传进来（它们手上才有笔记数、截止日期）；函数的话拿现数的 facts 去拼
    const scopeLine = () => {
      const k = pickd.k, files = facts.files ? `${facts.files} 份课件` : '', more = place === 'session' && !docsOn ? [] : [note && place === 'session' ? facts.note : '', files].filter(Boolean);
      const count = (s, spans) => (spans ? saidIn(s).filter(g => inSpans(Number(g.t) || 0, spans)).length : saidIn(s).length);
      if (k === 'range') return `${pickd.what}，${num(facts.recs[0] ? count(facts.recs[0].s, pickd.spans) : 0)} 句${more.length ? '，还有' + more.join('和 ') : ''}。这段录音别的地方这次不读。`;
      if (k === 'pick') {
        const l = facts.recs.filter(r => pickd.ids.includes(r.id)), n = l.reduce((a, r) => a + count(r.s, pickd.spans && pickd.spans[r.id]), 0);
        return `${pickd.ids.length === 1 ? pickd.label : pickd.ids.length + (place === 'course' ? ' 节课' : ' 段录音')}的逐句转写${n ? `，${num(n)} 句` : ''}，还有${place === 'course' ? '这门课的笔记和截止日期' : '这份笔记' + (files ? '和 ' + files : '')}。${place === 'course' ? '别的课' : '别的录音'}这次不读。`;
      }
      if (k === 'docs') return `这份笔记${place === 'desk' ? '、左边的课件（含你正在看的那一页）' : files ? '、' + files : ''}。录音这次不读。`;
      if (typeof scopeText === 'function') return scopeText(facts);
      if (session) return facts.n ? `全部转写 ${num(facts.n)} 句${briefOf(facts.recs[0] && facts.recs[0].s) ? '、速览' : ''}${more.length ? '、' + more.join('和 ') : ''}。回答里的时间点一下，就能看老师的原话。` : '这段录音还没有转写内容' + (more.length ? `，只有${more.join('和 ')}。` : '，只能按常识回答。');
      if (place === 'note') return `这份笔记${facts.files ? `、${facts.files} 份课件` : ''}${facts.recs.length ? `、${facts.recs.length} 段录音 ${num(facts.n)} 句` : ''}。`;
      return String(scopeText || '');
    };
    const scopeSay = () => (pickd.k === 'none' ? '不读资料，直接聊。下面的快捷问题还是会先读资料再答。' : '会读：' + scopeLine());
    const paintScopeLine = () => { const el = $('.chat-scope', log), t = scopeSay(); if (el && el.textContent !== t) el.textContent = t; };

    /* ---------- 分析范围 ----------
       pickd = 现在选的范围：{ k: all | range | pick | docs | none, label, spans, ids }。只留在这个聊天框里，关掉就回到默认，
       免得下次忘了还在只读一小段；只有「不读资料」照旧记在 ChatOpt.src。docsOn：问这段录音时「也读关联的笔记和课件」 */
    const opt = ChatOpt.get();
    opt.deeper = false;   // 「深入」不记住：每次打开聊天框都从关着开始，免得忘了关、一直按贵的算
    // 「重点看最近 N」只在上课（正在录音）时有意义，没在录就回到「不限」
    if (!inClass()) opt.win = 0;
    let pickd = { k: opt.src === 'none' ? 'none' : 'all' }, docsOn = true;
    const hasDocs = () => !!(session && note);
    const setScope = s => { pickd = s; const src = s.k === 'none' ? 'none' : 'all'; if (opt.src !== src) { opt.src = src; ChatOpt.set({ src }); } syncOpts(); };
    const NAMES = { session: ['整节课', '全部转写'], note: ['全部资料', ''], desk: ['全部资料', ''], course: ['整门课', ''] };
    const scopeRows = () => {
      const r = facts.recs, out = [], none = { k: 'none', n: '不读资料', d: '直接聊，回得最快' };
      if (place === 'session') {
        const s = r[0], bt = briefOf(s && s.s);
        out.push({ k: 'all', n: '整节课', d: s ? `全部转写${bt ? '和速览' : ''} · ${num(s.n)} 句 · ${human(s.dur)}` : '这段录音还没有转写内容' });
        if (s && s.n > 1) out.push({ k: 'range', go: 1, n: '选一段时间', d: chaptersOf(s.s).length ? '按分段打勾，只读那几段' : '前半节、后半节，或者自己填时间' });
      } else if (place === 'course') {
        out.push({ k: 'all', n: '整门课', d: `笔记${r.length ? `、${r.length} 段录音的速览，再按问题搜老师原话` : '和截止日期'}` });
        if (r.length) out.push({ k: 'pick', go: 1, n: '挑几节课细读', d: '打勾的那几节，逐句转写全都读' });
      } else {
        const f = place === 'desk' ? '课件' : facts.files ? `${facts.files} 份课件` : '', rec = place === 'desk' ? (facts.n ? `录音 ${num(facts.n)} 句${inClass() ? '，正在录的也算' : ''}` : '') : r.length ? `${r.length} 段录音 · ${num(facts.n)} 句` : '';
        out.push({ k: 'all', n: '全部资料', d: ['笔记', f, rec].filter(Boolean).join('、') });
        if (place === 'note' && r.length > 1) out.push({ k: 'pick', go: 1, n: '挑几段录音', d: '打勾的那几段，逐句全读' });
        if (rec || inClass()) out.push({ k: 'docs', n: '只看笔记和课件', d: '不读录音' });
      }
      return out.concat(none);
    };
    const scopeLabel = () => pickd.label || (pickd.k === 'none' ? '不读资料' : pickd.k === 'docs' ? '笔记和课件' : NAMES[place][0]);
    const noDocs = () => hasDocs() && !docsOn && pickd.k !== 'none';
    const syncOpts = () => {
      // 工作台切走「问 AI」再切回来，同一栏里已经是新的聊天框：旧的那个收尾时别把自己的范围写到新的上面
      const src = $('#chat-src', host); if (!src || !host.contains(log)) return;
      const def = pickd.k === 'all' && !noDocs(), em = place === 'session' && facts.n ? `${num(facts.n)} 句` : place === 'note' && facts.recs.length ? `${facts.recs.length} 段录音` : place === 'course' && facts.recs.length ? `${facts.recs.length} 段录音` : '';
      $('#chat-scope', host).innerHTML = `<span>${esc(scopeLabel())}${noDocs() ? '，不带课件' : ''}${def && em ? ` <em>${em}</em>` : ''}</span>${I.cd}`;
      $('.chat-scopebox', host).classList.toggle('set', !def);
      const focused = src.contains(document.activeElement) ? document.activeElement.dataset.k : '';
      src.innerHTML = scopeRows().map(x => { const on = x.k === pickd.k; return `<button type="button" class="pop-row" role="menuitemradio" aria-checked="${on}" data-k="${x.k}"${x.k === 'all' || x.k === 'none' ? ` data-s2="${x.k}"` : ''}><b>${x.n}</b>${x.go && !on ? I.chev.replace('<svg', '<svg class="go"') : I.ck}<small>${esc(x.go && on && pickd.label ? '现在是 ' + pickd.label : x.d)}</small></button>`; }).join('');
      if (focused) { const b = $(`[data-k="${focused}"]`, src); if (b) b.focus(); }
      const dr = $('#chat-docs-row', host);
      if (dr) {
        dr.hidden = !hasDocs() || pickd.k === 'none';
        $('#chat-docs', dr).setAttribute('aria-checked', String(docsOn));
        $('small', dr).textContent = [facts.note].concat(facts.fileNames.length ? facts.fileNames : facts.files ? [`${facts.files} 份课件`] : []).filter(Boolean).slice(0, 4).join('、');
      }
      $$('#chat-win [data-w]', host).forEach(b => { const on = Number(b.dataset.w) === opt.win; b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on)); });
      const t = $('.chat-teacher', host); if (t) { const w = opt.win || 60; t.title = `只读老师最近 ${w < 60 ? w + ' 秒' : w / 60 + ' 分钟'}讲的`; }
      // 回答方式。「深入」只有用 Claude 时才有；Claude 没额度、DeepSeek 顶着的这几天留着它，置灰并写明哪天恢复，不然会以为功能没了
      const ai = AI.textAI(), claude = ai.id === 'claude'; if (!claude) opt.deeper = false;
      const how = opt.deeper ? 'deeper' : opt.mode;
      $('#chat-how', host).innerHTML = `<span>${how === 'deeper' ? '深入' : how === 'deep' ? '详细' : '快速'}</span>${I.cd}`;
      // 两档的说明：DeepSeek 是真的开关思考；Claude 一直会想，差别在想多细、写多长
      const why = claude ? { fast: '想得少、答得短，出字快一些', deep: '想得更细、写得更长，慢一些，也贵一点' } : { fast: '不思考，直接简短回答，出字最快', deep: '先想清楚再答，慢一些，讲得更细' };
      $$('#chat-mode [data-m]', host).forEach(b => { b.setAttribute('aria-checked', String(b.dataset.m === how)); $('small', b).textContent = why[b.dataset.m]; });
      $('#chat-deeper-row', host).hidden = !claude && !ai.spare;
      $('#chat-deeper', host).disabled = !claude;
      $('#chat-deeper', host).setAttribute('aria-checked', String(how === 'deeper'));
      if (claude || ai.spare) $('#chat-deeper-why', host).textContent = claude ? deeperWhy() : `${Claude.spent()}，现在由 DeepSeek 顶着，先用不了`;
      // Claude 刚读过的材料，5 分钟内接着问只收一点点；换一档就得整份重读。没在连着问的时候换，本来就要重读，不用提
      const was = store.chat[store.chat.length - 1], hn = $('#chat-how-note', host);
      hn.hidden = !(claude && !newTalk && pickd.k !== 'none' && was && was.role === 'assistant' && was.by && Date.now() - was.t < 300000);
      hn.textContent = hn.hidden ? '' : '聊到一半换，材料要重读一遍，下一问约 0.2 到 0.4 美元';
      paintScopeLine();   // 空聊天框里「会读：…」要和胶囊说的是同一个范围
    };
    // 模型名和贵几倍都按设置里真选的两档算，不写死
    const deeperWhy = () => {
      const m = Claude.modelOf('deep'), price = k => (Claude.MODELS[k] && Claude.MODELS[k].price.out) || 0, a = price(m), b = price(Claude.modelOf('main')), x = a && b ? a / b : 0;
      return `用 ${Claude.nameOf(m)} 想透了再答。更慢，也更贵${x > 1.05 ? `，单价是 ${Math.round(x * 10) / 10} 倍` : '（想得多，写得也多）'}。关掉聊天框就变回来`;
    };

    /* ---------- 两个菜单 ---------- */
    const popS = $('#chat-pop-scope', host), popH = $('#chat-pop-how', host);
    const popOf = (el, owner) => ({ el, owner, close(back) {
      if (el.hidden) { floats.delete(this); return; }
      const had = back && el.contains(document.activeElement);
      el.hidden = true; owner.setAttribute('aria-expanded', 'false'); floats.delete(this);
      if (had) owner.focus({ preventScroll: true });
    } });
    const fS = popOf(popS, $('#chat-scope', host)), fH = popOf(popH, $('#chat-how', host));
    const showMain = () => { $('.pop-main', popS).hidden = false; const sub = $('.pop-sub', popS); sub.hidden = true; sub.innerHTML = ''; popS.setAttribute('aria-label', '分析范围'); };
    /* 菜单往上长，最高到屏幕顶（或者裁掉它的那一栏的顶）。还是放不下就让最后一行只露半截，一看就知道能往下滚；
       以前固定留 190px，手机横过来正好露出三整行，看不出下面还有 */
    const fitPop = el => {
      el.style.maxHeight = '';
      const box = el.offsetParent; if (!box) return;
      let top = 8;
      for (let p = box.parentElement; p && p !== document.body; p = p.parentElement) if (getComputedStyle(p).overflowY !== 'visible') top = Math.max(top, p.getBoundingClientRect().top + 4);
      let h = Math.max(160, Math.min(520, box.getBoundingClientRect().top - 7 - top));
      if (el.scrollHeight > h && $('.pop-sub', el) && !$('.pop-sub', el).hidden) { el.style.maxHeight = h + 'px'; return; }   // 第二页底下有一条钉住的「只读这些」，行从它后面露出来，已经看得出能滚
      if (el.scrollHeight > h) {
        const y = el.getBoundingClientRect().top - el.scrollTop, mids = $$('.pop-row, .pop-sec', el).map(r => r.getBoundingClientRect()).filter(r => r.height).map(r => r.top - y + r.height / 2).filter(m => m <= h);
        if (mids.length) h = mids[mids.length - 1];
      }
      el.style.maxHeight = Math.round(h) + 'px';
    };
    const toggle = (f, e) => {
      if (!f.el.hidden) { f.close(); return; }
      if (document.activeElement === input) input.blur();   // iPad：先收键盘，不然菜单被顶到看不见的地方
      if (f === fS) { showMain(); loadFacts(true); }
      syncOpts(); f.el.hidden = false; f.owner.setAttribute('aria-expanded', 'true'); floatOn(f); f.el.scrollTop = 0; fitPop(f.el);
      // 回答方式的菜单从它自己的按钮上面长出来，靠右时往左让
      if (f === fH) f.el.style.left = compact ? '' : Math.max(-1, Math.min(f.owner.offsetLeft - 1, f.el.offsetParent.clientWidth - f.el.offsetWidth + 1)) + 'px';
      if (e && e.detail === 0) { const b = $('[aria-checked="true"]', f.el) || $('button', f.el); if (b) b.focus(); }   // 用键盘打开的，焦点跟进去
    };
    arrows(popS); arrows(popH);
    $('#chat-scope', host).onclick = e => toggle(fS, e);
    $('#chat-how', host).onclick = e => toggle(fH, e);
    $('#chat-scope-off', host).onclick = () => { docsOn = true; setScope({ k: 'all' }); fS.close(); };
    $('#chat-src', host).onclick = e => {
      const b = e.target.closest('[data-k]'); if (!b) return;
      if (b.dataset.k === 'range') return rangePage();
      if (b.dataset.k === 'pick') return pickPage();
      setScope({ k: b.dataset.k }); fS.close(true);
    };
    const docsBtn = $('#chat-docs', host); if (docsBtn) docsBtn.onclick = () => { docsOn = !docsOn; syncOpts(); };
    $$('#chat-win [data-w]', host).forEach(b => b.onclick = () => { opt.win = Number(b.dataset.w); ChatOpt.set({ win: opt.win }); syncOpts(); });
    $$('#chat-mode [data-m]', host).forEach(b => b.onclick = () => { opt.deeper = false; opt.mode = b.dataset.m; ChatOpt.set({ mode: opt.mode }); syncOpts(); fH.close(true); });
    $('#chat-deeper', host).onclick = () => { opt.deeper = true; syncOpts(); fH.close(true); };

    // 第二页（选一段时间 / 挑几节课）共用的壳：标题、列表、底下实时写选了多少
    const subPage = (title, rows, { onChange, onOk }) => {
      const sub = $('.pop-sub', popS);
      sub.innerHTML = `<div class="pop-head"><button type="button" class="pop-back" aria-label="返回">${I.back}</button>${title}</div>${rows}<div class="pop-foot"><span role="status"></span><button type="button" class="chat-btn main" id="chat-range-ok">只读这些</button></div>`;
      $('.pop-main', popS).hidden = true; sub.hidden = false; popS.scrollTop = 0; popS.setAttribute('aria-label', title);
      const ok = $('#chat-range-ok', sub), foot = $('.pop-foot span', sub);
      const upd = () => { const r = onChange(sub); foot.innerHTML = r.html; ok.disabled = !r.ok; };
      sub.onchange = upd; sub.oninput = upd;
      $('.pop-back', sub).onclick = () => { showMain(); fitPop(popS); const b = $('[aria-checked="true"]', popS); if (b) b.focus({ preventScroll: true }); };
      ok.onclick = () => { const s = onOk(sub); if (s) { setScope(s); fS.close(true); } };
      upd(); fitPop(popS); $('.pop-back', sub).focus({ preventScroll: true });
    };
    const ticked = sub => $$('input[type=checkbox]', sub).filter(x => x.checked).map(x => Number(x.value));

    /* 选一段时间：列速览的分段打勾，挨着的自动并成一段；没有速览的给前半节 / 后半节，也能自己填 */
    function rangePage() {
      const r = facts.recs[0]; if (!r) return;
      const said = saidIn(r.s), ch = chaptersOf(r.s), mid = said[Math.floor(said.length / 2)].t;
      const segs = ch.length ? ch.map((c, i) => ({ a: i ? c.t : 0, b: i + 1 < ch.length ? ch[i + 1].t : null, name: c.title })) : [{ a: 0, b: mid, name: '前半节' }, { a: mid, b: null, name: '后半节' }];
      const count = spans => said.filter(g => inSpans(Number(g.t) || 0, spans)).length;
      const rows = segs.map((x, i) => `<label class="seg-row"><input type="checkbox" value="${i}"${pickd.k === 'range' && (pickd.spans || []).some(([a, b]) => x.a >= a && (b == null || (x.b != null && x.b <= b))) ? ' checked' : ''}><time>${fmtTime(x.a)}</time><span>${esc(x.name)}</span><small>${num(count([[x.a, x.b]]))} 句</small></label>`).join('')
        + (ch.length ? '' : `<div class="pop-time"><label>或者自己填：从 <input type="text" id="chat-from" placeholder="0:00" autocomplete="off"></label><label>到 <input type="text" id="chat-to" placeholder="${fmtTime(r.dur)}" autocomplete="off"></label></div>`);
      const name = spans => spans.map(([a, b]) => fmtTime(a) + '–' + fmtTime(b == null ? r.dur : b)).join('、');
      // 只写「22」当成 22 分钟；「22:05」「1:02:40」照认
      const at = v => { v = String(v || '').trim(); return !v ? null : /^\d{1,3}$/.test(v) ? Number(v) * 60 : Timeline.parse(v); };
      const read = sub => {
        const f = $('#chat-from', sub), t = $('#chat-to', sub);
        if (f && (f.value.trim() || t.value.trim())) {
          const a = f.value.trim() ? at(f.value) : 0, b = t.value.trim() ? at(t.value) : null;
          if (a == null || (t.value.trim() && b == null)) return { err: '时间写成 22:05 这样' };
          if (b != null && b <= a) return { err: '结束要比开始晚' };
          return { spans: [[a, b]], one: 1 };
        }
        const spans = [];
        ticked(sub).forEach(i => { const l = spans[spans.length - 1]; if (l && l[1] === segs[i].a) l[1] = segs[i].b; else spans.push([segs[i].a, segs[i].b]); });
        return { spans, one: ticked(sub).length };
      };
      let last = '';
      subPage('选一段时间', rows, {
        onChange: sub => {
          // 自己填了时间，上面的勾就不算；反过来刚打了勾，就把填的清掉
          const act = document.activeElement, f = $('#chat-from', sub), t = $('#chat-to', sub), ticks = ticked(sub).join();
          if (f && ticks !== last && ticks && act !== f && act !== t) { f.value = ''; t.value = ''; }
          else if (f && (f.value.trim() || t.value.trim())) $$('input[type=checkbox]', sub).forEach(x => { x.checked = false; });
          last = ticked(sub).join();
          const x = read(sub); if (x.err) return { html: esc(x.err) };
          const n = x.spans.length ? count(x.spans) : 0;
          return { html: !x.spans.length ? '先勾一段' : `${esc(name(x.spans))}<br>${num(n)} 句`, ok: n > 0 };
        },
        onOk: sub => { const x = read(sub); return x.spans && x.spans.length ? { k: 'range', spans: x.spans, label: x.spans.length === 1 ? name(x.spans) : `${x.one} 段 · ${num(count(x.spans))} 句`, what: `这段录音的 ${name(x.spans)}` } : null; },
      });
    }
    /* 挑几节课细读（课程页）/ 挑几段录音（笔记页）：装不装得下，拿真的那套算法按真的上限试拼一遍 */
    function pickPage() {
      const list = facts.recs.slice().sort((a, b) => b.at - a.at), one = place === 'course' ? '节' : '段';
      const day = r => (r.at ? new Date(r.at).getMonth() + 1 + '/' + new Date(r.at).getDate() : '');
      const rows = list.map((r, i) => `<label class="seg-row"><input type="checkbox" value="${i}"${pickd.k === 'pick' && (pickd.ids || []).includes(r.id) ? ' checked' : ''}><time>${day(r)}</time><span>${esc(r.name)}</span><small>${num(r.n)} 句</small></label>`).join('');
      const chosen = sub => ticked(sub).map(i => list[i]).sort((a, b) => a.at - b.at);
      subPage(place === 'course' ? '挑几节课细读' : '挑几段录音', rows, {
        onChange: sub => {
          const a = chosen(sub); if (!a.length) return { html: '先勾一' + one };
          const fit = fitTranscripts(a.map(r => r.s), CTX.rec, { briefs: true, steps: true });
          return { ok: true, html: `${a.length} ${one} · ${num(a.reduce((n, r) => n + r.n, 0))} 句<br>${fit.miss.length ? '太长，较早的只读得到速览或一部分' : / 全部|（全部）/.test(fit.label) ? '装得下，逐句全读' : '装得下，较早的只带英文原话'}` };
        },
        onOk: sub => pickOf(chosen(sub)),
      });
    }
    function pickOf(a) { return { k: 'pick', ids: a.map(r => r.id), label: a.length === 1 ? a[0].name : place === 'course' ? `细读 ${a.length} 节` : `${a.length} 段录音`, what: `${a.length} 段录音：${a.map(r => r.name).join('、')}` }; }

    /* ---------- 新对话 / ⋯ ---------- */
    let newTalk = false, olderOpen = false;
    // 现在这段对话从第几条开始（最后一个带 fresh 的提问；点了「新对话」还没问的时候，前面的都算「之前的」）
    const startAt = () => { if (newTalk) return store.chat.length; for (let i = store.chat.length - 1; i > 0; i--) if (store.chat[i].fresh) return i; return 0; };
    const box = tools || $('.chat-tools', host);
    box.innerHTML = `<button type="button" class="chat-tool" id="chat-new" title="新对话" aria-label="新对话">${I.neu}<span>新对话</span></button><button type="button" class="chat-tool" id="chat-more" title="更多" aria-label="更多" aria-haspopup="menu" aria-expanded="false">${I.dots}</button>`;
    const late = () => { toast('上一个还在写。等它写完，或者先点停止'); return false; };
    $('#chat-new', box).onclick = () => {
      if (busy || mine || elsewhere()) return late();
      if (!store.chat.length || newTalk) { toast('现在就是新对话'); return; }
      newTalk = true; olderOpen = false; home = true; paint();
      if (!matchMedia('(pointer: coarse)').matches) input.focus({ preventScroll: true });   // 触屏上别把键盘弹出来
    };
    $('#chat-more', box).onclick = e => {
      const owner = e.currentTarget, was = [...floats].find(f => f.owner === owner);
      if (was) { was.close(); return; }
      const qs = (store.chat.length && !newTalk ? quick : []).concat(getPage ? [{ q: 'page', label: '总结这一页' }] : []);
      const el = document.createElement('div'); el.className = 'chat-menu'; el.setAttribute('role', 'menu'); el.setAttribute('aria-label', '更多');
      el.innerHTML = (qs.length ? '<small>快捷问题</small>' + qs.map(x => quickBtn(x, ' role="menuitem"')).join('') + '<div class="pop-sep"></div>' : '') + `<button type="button" role="menuitem" class="danger" id="chat-clear"${store.chat.length || busy || elsewhere() ? '' : ' disabled'}>清空聊天记录</button>`;
      document.body.appendChild(el);   // 标题那一行会裁掉超出去的东西，所以挂在 body 上、按按钮的位置摆
      const r = owner.getBoundingClientRect();
      el.style.top = Math.min(r.bottom + 4, innerHeight - el.offsetHeight - 8) + 'px'; el.style.right = Math.max(8, innerWidth - r.right) + 'px';
      const f = { el, owner, close(back) { floats.delete(f); el.remove(); owner.setAttribute('aria-expanded', 'false'); if (back && owner.isConnected) owner.focus({ preventScroll: true }); } };
      owner.setAttribute('aria-expanded', 'true'); floatOn(f); arrows(el);
      if (e.detail === 0) { const b = $('button:not(:disabled)', el); if (b) b.focus(); }
      $$('[data-s], [data-q]', el).forEach(b => b.addEventListener('click', () => f.close()));
      wireQuick(el);
      confirmClick($('#chat-clear', el), '确认清空，清了找不回来', async () => {
        f.close();
        wipes.set(key, (wipes.get(key) || 0) + 1);
        // 正在写的那次回答先停掉（在别的聊天框里答着的也一样），它收尾时看到清空过，就不会再把半截回答放回来
        const other = !busy ? answering.get(key) : null;
        if (busy) busy.ctl.abort(); else if (other) { try { other.abort(); } catch (err) {} }
        store.chat = []; newTalk = false; olderOpen = false; home = true; view.clear();
        await saveChat(); paint();
      });
    };

    /* ---------- 滚动 ----------
       只有一个开关 follow（要不要跟着最新的字走），默认不跟：问题钉在顶上，正文往下长，页面不动。
       点「↓」才开始跟；自己滚回底部也算，但要三个条件都满足：这一下是往下滚的、「↓」正亮着、离底 60px 以内。
       少了前两个，触控板往上慢慢滚（一次几像素）会被判成「到底了」，下一帧又被拽回去；iPad 到底时的回弹也会误触发。
       home：刚打开、他还没滚过——这时重画可以把位置摆回「最后一问的开头」，滚过以后就再也不动他的位置。 */
    let follow = false, home = true, mineTop = -1, was = 0;
    const gap = () => log.scrollHeight - log.scrollTop - log.clientHeight;
    const jump = y => { log.scrollTop = y; mineTop = was = log.scrollTop; };
    const down = () => { downBtn.hidden = gap() < 80; };
    const sizeTurn = () => { if (log.clientHeight) log.style.setProperty('--turn-h', Math.max(0, log.clientHeight - 44) + 'px'); };
    const goHome = () => { const t = $$('.turn', log).pop(); jump(t && !newTalk ? t.offsetTop - 14 : newTalk ? log.scrollHeight : 0); };
    log.addEventListener('scroll', () => {
      const t = log.scrollTop, dn = t > was; was = t;
      if (Math.abs(t - mineTop) < 2) { down(); return; }   // 是程序自己滚的，不是他
      mineTop = -1; home = false;
      if (busy && dn && !downBtn.hidden && gap() <= 60) follow = true;
      down();
    }, { passive: true });
    log.addEventListener('wheel', e => { home = false; if (e.deltaY < 0) follow = false; }, { passive: true });
    log.addEventListener('mousedown', e => { if (e.target === log) follow = false; });   // 拖滚动条
    let y0 = 0;
    log.addEventListener('touchstart', e => { y0 = e.touches[0].clientY; }, { passive: true });
    log.addEventListener('touchmove', e => { home = false; if (e.touches[0].clientY > y0 + 4) follow = false; }, { passive: true });
    log.addEventListener('keydown', e => { if (['ArrowUp', 'PageUp', 'Home'].includes(e.key)) { follow = false; home = false; } });
    downBtn.onclick = () => { follow = true; home = false; jump(1e7); down(); };
    // 抽屉藏着、栏还没摆好时高度是 0，只听窗口变化不够
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { if (!log.clientHeight) return; sizeTurn(); fold(); edges(log); for (const f of [fS, fH]) if (!f.el.hidden) fitPop(f.el); if (busy) paintBusy(); if (home) goHome(); down(); }).observe(log);
    log.addEventListener('scroll', e => { const x = e.target; if (x !== log && x.matches && x.matches('.tbl, pre')) edges(x.parentElement); }, { capture: true, passive: true });

    /* ---------- 回答里的时间 ----------
       新回答（带 pr 的）里的时间要和某一句的开头一秒不差才变成能点的；老回答照旧规则，以前能点的还能点。
       segOf：录音 id → 每句开始的秒数（一开始没有，读到了再补着换）。 */
    const starts = new Map();
    // 0:00 也算：速览的第一段一律从 0:00 写起（brief.js），老师开口往往在几秒以后，点了就是第一句
    const noteStarts = s => { const l = saidIn(s); if (s && s.id != null) starts.set(String(s.id), new Set((l.length ? [0] : []).concat(l.map(g => Math.round(Number(g.t) || 0))))); };
    if (session) noteStarts(session);
    const linkTimes = (body, m) => {
      if (typeof Timeline === 'undefined' || !Timeline.linkify) return;
      // 问这段录音：所有时间都认；笔记 / 工作台：只有这份笔记恰好关联一段录音、而且不在上课时才认（关联多段分不清是哪一段）
      const ids = note ? noteSessionIds(note) : [];
      let o = null, sid = '';
      if (session) { o = { loose: true, max: store.duration || undefined }; sid = String(session.id); }
      else if (note && !inClass() && ids.length === 1) { o = { loose: false }; sid = String(ids[0]); }
      if (!o) return;
      if (m.pr) { const set = starts.get(sid); if (!set) return; o.ok = t => set.has(t); }
      try { Timeline.linkify(body, o); } catch (e) {}
    };
    /* 课程级问 AI（翻原话）：回答里的（录音3 12:30）校验过以后换成「3/14 · 12:30」的小按钮。
       每条回答自己记着当时的 { 编号: 录音 id }（m.cites），所以后来新录了课、编号变了也不会点错；
       那段录音被删了、时间对不上一句话的，保持普通文字。citeIdx 还没读出来时先不换，读到了再换。 */
    let citeIdx = null;
    const citeOf = m => (recall && citeIdx && m && m.cites && typeof Recall !== 'undefined' ? Recall.resolver(m.cites, citeIdx, m.citeT, !!m.pr) : null);
    // 对不上的那几处不能点，但「录音4」是给 AI 看的编号：照样换成日期（没有日期的用名字），只是普通文字
    const nameOf = m => n => { const id = m.cites && m.cites[n], x = id != null && citeIdx ? citeIdx.get(String(id)) : null; return x ? x.day || x.name : ''; };
    const openCite = async (id, t) => {
      let s = null;
      try { s = await DB.get('sessions', id); } catch (e) {}
      if (!s) { toast('这段录音已经被删除了，跳不过去。', 5000); return; }
      try { if (t != null && typeof SessionJump !== 'undefined' && SessionJump.set) SessionJump.set(id, t); } catch (e) {}
      location.hash = 'session-' + id;
    };
    const seekTo = t => {
      if (session) { if (onSeek) { try { onSeek(t); } catch (e) {} } return; }
      const ids = note ? noteSessionIds(note) : [];
      if (ids.length !== 1) return;
      if (inClass()) { toast('正在录音，先不跳走。下课后再点这个时间回听。'); return; }
      try { if (typeof SessionJump !== 'undefined' && SessionJump.set) SessionJump.set(ids[0], t); } catch (e) {}
      location.hash = 'session-' + ids[0];
    };
    const sidOf = el => el.dataset.sid || (session ? session.id : (note && noteSessionIds(note)[0]) || '');
    /* 点时间先看原话：从本机的转写里取（不是 AI 写的），现读库里最新的。返回 { s, g, t } 或 null（录音删了、没有逐句转写） */
    const quoteAt = async (sid, t) => {
      let s = null; try { s = await DB.get('sessions', sid); } catch (e) {}
      if (!s && session && String(session.id) === String(sid)) s = session;
      const l = saidIn(s); if (!l.length) return null;
      const g = l.find(x => Math.round(Number(x.t) || 0) === t) || l[Math.max(0, Timeline.indexAt(l, t))];
      let sound = false; try { sound = !!s.hasAudio && await DB.count('audio', 'sessionId', sid) > 0; } catch (e) {}
      return { s, g, t, sound };
    };
    // 只有录音回看页能原地放；别处点了会离开这一页，按钮上说清楚。本机没有这段音频就只能跳到那一句
    const hearWord = q => (!q.sound ? (session ? '跳到这句' : '去那节课看这句') : session ? '从这里听' : '去那节课听');
    const hear = (sid, t) => (recall || (!session && note && noteSessionIds(note).length !== 1) ? openCite(sid, t) : seekTo(t));
    const fromLine = (q, sid) => { const x = recall && citeIdx ? citeIdx.get(String(sid)) : null; return x ? [x.day, x.name].filter(Boolean).join(' · ') : ''; };
    const sayHTML = g => `<div class="en" lang="en">${esc(g.en || g.zh)}</div>${g.en && g.zh ? `<div class="zh">${esc(g.zh)}</div>` : ''}`;
    let quoteSeq = 0;
    const closeQuote = () => { quoteSeq++; for (const f of [...floats]) if (f.el.classList.contains('quote-pop')) f.close(); };
    const quotePop = async (b, byKey) => {
      const my = ++quoteSeq, t = Number(b.dataset.t), sid = sidOf(b), q = await quoteAt(sid, t);
      if (my !== quoteSeq || !b.isConnected) return;
      if (!q) { hear(sid, t); return; }   // 没有原话可看（转写删了、录音删了）：照旧直接跳，那边会说清楚
      const el = document.createElement('div'), from = fromLine(q, sid);
      el.className = 'quote-pop'; el.setAttribute('role', 'dialog'); el.setAttribute('aria-label', '老师原话');
      el.innerHTML = `<div class="from"><b>${fmtTime(q.g.t)}</b>${esc(from || '老师原话')}</div>${sayHTML(q.g)}<div class="acts"><button type="button" class="chat-btn main" data-hear="${esc(sid)}" data-t="${t}">${q.sound ? I.play : ''}${hearWord(q)}</button></div>`;
      log.appendChild(el); b.setAttribute('aria-expanded', 'true');
      // 贴着那个时间：下面放不下就放上面，左右不出消息区
      const L = log.getBoundingClientRect(), r = b.getBoundingClientRect(), w = el.offsetWidth, h = el.offsetHeight;
      el.style.left = Math.max(12, Math.min(r.left - L.left - 20, log.clientWidth - w - 12)) + 'px';
      el.style.top = log.scrollTop + Math.max(4, r.bottom - L.top + h + 14 > log.clientHeight && r.top - L.top > h + 14 ? r.top - L.top - h - 8 : r.bottom - L.top + 8) + 'px';
      const f = { el, owner: b, close(back) { floats.delete(f); el.remove(); b.removeAttribute('aria-expanded'); if (back && b.isConnected) b.focus({ preventScroll: true }); } };
      floatOn(f);
      if (byKey) $('[data-hear]', el).focus({ preventScroll: true });
    };
    // 「出处 N」：正文里不重复的时间，按时间排；一张卡一句原话，超过 6 张先给 6 张
    const refsIn = body => { const seen = new Set(), out = []; $$('.tref[data-t]', body).forEach(b => { const sid = String(sidOf(b)), t = Number(b.dataset.t), k = sid + '@' + t; if (!seen.has(k)) { seen.add(k); out.push({ sid, t }); } }); return out; };
    const srcList = async (msg, all) => {
      const at = id => { const x = facts.recs.find(r => String(r.id) === id); return x ? x.at : 0; };
      const refs = refsIn($('.msg-body', msg)).sort((a, b) => (a.sid === b.sid ? a.t - b.t : at(a.sid) - at(b.sid))), show = all ? refs : refs.slice(0, 6);
      const got = await Promise.all(show.map(async r => Object.assign({ r }, await quoteAt(r.sid, r.t)))).catch(() => []);
      const btn = $('[data-act="src"]', msg); if (!msg.isConnected || !btn || btn.getAttribute('aria-expanded') !== 'true') return;
      const o = $('.src-list', msg); if (o) o.remove();
      $('.msg-acts', msg).insertAdjacentHTML('afterend', `<ul class="src-list">${got.filter(q => q.g).map(q => { const from = fromLine(q, q.r.sid), w = hearWord(q); return `<li class="src"><div class="from"><b>${fmtTime(q.g.t)}</b>${from ? ' · ' + esc(from) : ''}</div>${sayHTML(q.g)}<button type="button" class="hear" data-hear="${esc(q.r.sid)}" data-t="${q.r.t}" aria-label="${w}（${fmtTime(q.g.t)}）" title="${w}">${q.sound ? I.play : I.chev}</button></li>`; }).join('')}${refs.length > show.length ? `<li><button type="button" class="chat-btn" data-act="src-all">再看 ${refs.length - show.length} 处</button></li>` : ''}</ul>`);
      down();
    };

    /* ---------- 画 ---------- */
    // 哪几条的过程、出处、长问题是他自己点开的（按 m.t 记）：重画时照原样，别把他正在看的收起来
    const view = new Map();
    const seen = (m, k) => !!(view.get(m.t + (m.role === 'user' ? 'u' : 'a')) || {})[k];
    const mark = (m, k, on) => { const id = m.t + (m.role === 'user' ? 'u' : 'a'); view.set(id, Object.assign({}, view.get(id), { [k]: on })); };
    const htmlOf = new WeakMap();   // 聊久了有几十条回答：内容没变的不重新排版
    const bodyHTML = m => { const c = htmlOf.get(m); if (c && c[0] === m.content) return c[1]; const h = md(m.content); htmlOf.set(m, [m.content, h]); return h; };
    const noKey = () => { try { const t = AI.textAI(); return t.ready ? (t.spare ? `<div class="chat-nokey">${esc(Claude.spent())}。现在由 DeepSeek 顶着，「深入」先用不了。</div>` : '') : `<div class="chat-nokey">还不能问 AI：<a href="#settings~ai">${esc(t.need)}</a>。</div>`; } catch (e) { return ''; } };
    const TITLE = { session: '这节课想问什么？', course: '这门课想问什么？', desk: '随时问', note: '这份笔记想问什么？' };
    const emptyHTML = () => `<div class="chat-empty"><b>${TITLE[place]}</b><div class="chat-scope">${esc(scopeSay())}</div>${noKey()}<div class="chat-quick" id="chat-quick">${quick.map(x => quickBtn(x, '', I.go)).join('')}</div></div>`;
    const userHTML = (m, i) => {
      const q = splitQuote(m.content);
      return `<div class="msg user" data-mi="${i}">${q.ref ? `<span class="q-ref">${esc(q.ref.length > 160 ? q.ref.slice(0, 160) + '…' : q.ref)}</span>` : ''}<span class="q-tx">${esc(q.text)}</span>${m.scope && m.scope.label ? `<span class="q-scope">范围：${esc(m.scope.label)}</span>` : ''}</div>`;
    };
    const ERR = /^（出错了：([\s\S]*)）$/, ENDED = /(?:^|· )(?:快速|详细思考|深入回答)$/;
    const lastAnswer = i => !busy && !elsewhere() && !newTalk && i === store.chat.length - 1;
    const dsReady = () => { try { return AI.textAI().id === 'claude' && !!String(Settings.load().deepseekKey || '').trim(); } catch (e) { return false; } };
    function answerHTML(m, i, mixed) {
      const p = m.pr || null, tail = lastAnswer(i), canRedo = tail && i > 0 && store.chat[i - 1].role === 'user';
      const er = m.err ? ERR.exec(m.content || '') : null, halted = !!m.err && /^（已停止/.test(m.content || '');
      const half = !er && !halted;   // 有正文可看
      const end = p && p.end ? p.end : er ? 'fail' : halted ? 'stop' : '';
      let out = '';
      if (p) out += thinkHTML({ phase: p.cut ? 'stop' : 'done', secs: p.s == null ? null : p.s, steps: Array.isArray(p.st) ? p.st : [], sum: p.sum, text: p.th, open: seen(m, 'think') });
      // 老记录：末尾是「快速 / 详细思考」的收成一行「这次读了什么」，点开看原文；停止、出错的原因照旧直接写出来
      else if (m.note && ENDED.test(m.note)) out += `<div class="think${seen(m, 'think') ? ' open' : ''}"><button type="button" class="think-h" aria-expanded="${seen(m, 'think')}"><span class="lb">这次读了什么</span>${I.chev}</button><div class="think-box"><div class="think-in"${seen(m, 'think') ? '' : ' inert'}>${esc(m.note)}</div></div></div>`;
      if (half) out += `<div class="msg-body md">${bodyHTML(m)}</div>`;
      if (p && Array.isArray(p.miss) && p.miss.length) out += missHTML(p.miss);
      const redo = '<button type="button" data-act="redo" aria-label="重新回答">' + I.redo + '<span>重新回答</span></button>';
      const detail = m.detail ? `<details class="msg-why"><summary>详情（给开发者看）</summary>${esc(m.detail)}</details>` : '';
      if (end === 'fail') {
        const why = (p && p.why) || (er ? er[1] : '');
        out += `<div class="msg-fail" role="alert"><b>${half ? '写到一半断了' : '这次没答出来'}</b>${esc(why)}<div class="row">${canRedo ? `<button type="button" class="chat-btn main" data-act="redo">${I.redo}重新回答</button>${dsReady() ? '<button type="button" class="chat-btn" data-act="redo-ds">用 DeepSeek 重答</button>' : ''}` : ''}${half ? '<button type="button" class="chat-btn" data-act="copy">复制写好的</button>' : ''}</div>${detail}</div>`;
        return out;
      }
      const by = mixed && !m.err ? m.by || 'DeepSeek' : '';
      if (end === 'stop' && half) out += '<div class="msg-why">你点了停止，没写完。</div>';
      else if (end === 'stall') out += `<div class="msg-why">${esc((p && p.why) || '')}</div>`;
      else if (halted && !p) out += '<div class="msg-why">已停止</div>';
      else if (!p && m.note && !ENDED.test(m.note)) out += `<div class="msg-why">${esc(m.note)}</div>`;
      out += detail;
      const acts = (half ? `<button type="button" data-act="copy" aria-label="复制">${I.copy}<span>复制</span></button>` : '') + (canRedo ? redo : '') + (half ? `<button type="button" data-act="src" aria-expanded="${seen(m, 'src')}" hidden>${I.src}<i></i></button>` : '') + (by ? `<span class="by">${esc(by)}</span>` : '');
      return out + (acts ? `<div class="msg-acts">${acts}</div>` : '');
    }
    const missHTML = miss => `<div class="msg-miss">${miss.slice(0, 3).map((x, i) => `<div class="miss-row"><span><b>${x.brief ? '只读了速览：' : '没读到：'}</b>${x.brief ? `${esc(x.label)}，逐句的 ${num(x.n)} 句没读` : `${esc(x.label)} ${fmtTime(x.from)}–${fmtTime(x.to)}，共 ${num(x.n)} 句`}。${i === Math.min(miss.length, 3) - 1 ? '材料加起来太长，一次放不下。' : ''}</span><button type="button" class="chat-btn" data-miss="${i}">只问这一段</button></div>`).join('')}${miss.length > 3 ? `<div>还有 ${miss.length - 3} 段也没读全，展开上面的过程能看到。</div>` : ''}</div>`;
    const nextHTML = (m, i) => (lastAnswer(i) && !inClass() && Array.isArray(m.next) && m.next.length ? `<div class="msg-next">${m.next.slice(0, 3).map(q => `<button type="button" data-next="${esc(q)}">${esc(q)}${I.go}</button>`).join('')}</div>` : '');
    const busyHTML = () => `<div class="msg assistant busy">${thinkHTML(Object.assign({ open: busy.open }, stateOf(busy)))}<div class="msg-body md" hidden></div></div>`;
    const ELSE = '<div class="msg assistant busy" data-else><span class="spin"></span> <span class="hint">上一个问题还在回答，写完会显示在这里…</span> <button type="button" class="chat-btn" data-stop-else>停止</button></div>';
    // 正文里的公式、时间。正在写的时候和写完以后走同一遍：时间一直是同样大小的小标签，写完那一下不重新折行，正在看的那几行不会跳
    const decorate = (body, m) => {
      dressFx(body);
      if (!inClass()) { const r = citeOf(m); if (r) { try { Recall.linkify(body, r, nameOf(m)); } catch (e) {} } if (!recall) linkTimes(body, m); }
      /* 时间按钮后面紧跟着句号：挪到按钮前面，不然一个句号孤零零掉到下一行（只动显示，存的、复制的都是原文）。
         几个时间连着的（22:05、43:05。）挪到第一个前面；前面没有字、或者刚开了个括号的不挪，绑在一起就行 */
      const isT = x => !!x && x.nodeType === 1 && (x.classList.contains('tref') || x.classList.contains('nb')), isText = x => !!x && x.nodeType === 3;
      const trefs = $$('.tref', body);
      trefs.forEach(t => {
        const x = t.nextSibling, c = isText(x) ? /^\s*([。！？；])/.exec(x.nodeValue) : null; if (!c) return;
        let p = t;
        for (;;) { const y = p.previousSibling; if (isT(y)) p = y; else if (isText(y) && /^[\s、，,和及至到~～–—-]*$/.test(y.nodeValue) && isT(y.previousSibling)) p = y.previousSibling; else break; }
        const y = p.previousSibling; if (!y || y.nodeName === 'BR' || (isText(y) && /(?:^|[（(，、：；])\s*$/.test(y.nodeValue))) return;
        x.nodeValue = x.nodeValue.slice(c[0].length);
        if (isText(y)) y.nodeValue = y.nodeValue.replace(/\s+$/, '') + c[1]; else p.before(c[1]);   // 前面是加粗的字之类
      });
      // 还跟在时间后面的逗号、顿号、冒号：和时间绑在一起，不让它自己掉到下一行开头
      trefs.forEach(t => {
        const x = t.nextSibling, c = isText(x) && !t.parentElement.classList.contains('nb') ? /^[，、：；。！？]/.exec(x.nodeValue) : null; if (!c) return;
        const s = document.createElement('span'); s.className = 'nb'; t.before(s); s.append(t, c[0]); x.nodeValue = x.nodeValue.slice(1);
      });
      edges(body);
    };
    // 换好的正文，加上出处的个数。一个出处都没有就不显示那个按钮
    const dress = (el, m) => {
      const body = $('.msg-body', el); if (!body) return;
      decorate(body, m);
      const b = $('[data-act="src"]', el), n = refsIn(body).length;
      if (b) { b.hidden = !n; $('i', b).textContent = '出处 ' + n; if (n && seen(m, 'src') && !$('.src-list', el)) srcList(el, seen(m, 'srcAll')); }
    };
    // 出处索引、每句的时间后来才读到：只补着换，不整段重画
    const redress = () => { $$('.msg.assistant[data-mi]', log).forEach(el => { const m = store.chat[Number(el.dataset.mi)]; if (m) dress(el, m); }); if (home) goHome(); };   // 换成小标签会多出几行：还没滚过的话位置重新摆一次
    // 一问一答装进一个 .turn。记录不一定成对（删到 80 条时可能从回答开头，崩过的会有两条提问挨着）：碰到提问就开新的一轮，没有提问的回答自己成一轮
    const turns = from => { const out = []; for (let i = from; i < store.chat.length; i++) { const m = store.chat[i]; if (m.role === 'user' || !out.length) out.push([]); out[out.length - 1].push(i); } return out; };
    const turnHTML = (ix, last, mixed) => `<section class="turn${last ? ' now' : ''}">${ix.map(i => { const m = store.chat[i]; return m.role === 'user' ? '<h3 class="sr-only">你问</h3>' + userHTML(m, i) : m.role === 'assistant' ? `<h3 class="sr-only">AI 答</h3><div class="msg assistant" data-mi="${i}">${answerHTML(m, i, mixed)}</div>${nextHTML(m, i)}` : ''; }).join('')}${last && busy ? '<h3 class="sr-only">AI 答</h3>' + busyHTML() : last && elsewhere() ? ELSE : ''}</section>`;
    // 问题超过 7 行先收成 6 行，不然钉到顶上以后回答全在屏幕外。聊天框还藏着（高度是 0）时不量
    const fold = () => {
      $$('.msg.user:not([data-fold]) > .q-tx', log).forEach(t => {
        const lh = parseFloat(getComputedStyle(t).lineHeight), h = t.getBoundingClientRect().height, u = t.parentElement;
        if (!h || !(lh > 0)) return;
        u.dataset.fold = '1';
        if (h <= lh * 7.2) return;
        const m = store.chat[Number(u.dataset.mi)], open = !!m && seen(m, 'q');
        u.classList.toggle('fold', !open);
        t.insertAdjacentHTML('afterend', `<button type="button" class="q-more" aria-expanded="${open}">${open ? '收起' : '展开全部'}</button>`);
      });
    };
    // 哪条是哪个模型答的：只有 Claude 的回答带着名字（m.by）。这段对话里两家都有时，没带名字的就是 DeepSeek；从头到尾只用 DeepSeek 的对话不标
    const isMixed = () => store.chat.some(m => m.by);
    function paint() {
      syncOpts(); syncSend();
      const top = log.scrollTop, cut = startAt(), olds = store.chat.slice(0, cut).filter(m => m.role === 'user').length, mixed = isMixed();
      const ts = turns(olderOpen ? 0 : cut), bare = newTalk || !store.chat.length;
      const older = cut ? `<button type="button" class="chat-older" aria-expanded="${olderOpen}">${olderOpen ? '收起之前的对话' : `看之前的对话${olds ? `（${olds} 问）` : ''}`}</button>` : '';
      log.innerHTML = older + (!ts.length && !bare && (busy || elsewhere()) ? turnHTML([], true, mixed) : ts.map((ix, k) => turnHTML(ix, k === ts.length - 1 && !bare, mixed)).join('')) + (bare && !busy ? elsewhere() ? `<section class="turn now">${ELSE}</section>` : emptyHTML() : '');
      $$('.msg.assistant[data-mi]', log).forEach(el => dress(el, store.chat[Number(el.dataset.mi)]));
      wireQuick(log);
      sizeTurn(); fold();
      if (busy) { busy.drawn = ''; syncThink(); if (busy.text) writeBody(busy); }
      if (home) goHome(); else jump(top);
      down();
    }
    // 回答写完：原地把正在写的那一条换成正式的，不整段重画、不动滚动位置
    function settle() {
      const el = $('.msg.busy:not([data-else])', log), i = store.chat.length - 1, m = store.chat[i], turn = el && el.closest('.turn');
      if (!el || !m || m.role !== 'assistant' || !turn || (i > 0 && !$(`.msg.user[data-mi="${i - 1}"]`, turn))) return paint();
      const top = log.scrollTop, t = document.createElement('template');
      t.innerHTML = `<div class="msg assistant" data-mi="${i}">${answerHTML(m, i, isMixed())}</div>${nextHTML(m, i)}`;
      el.replaceWith(t.content);
      dress($(`.msg.assistant[data-mi="${i}"]`, turn), m);
      // 这段对话里第一次出现 Claude 的回答：前面没带名字的也要标上 DeepSeek
      if (m.by && store.chat.filter(x => x.by).length === 1 && store.chat.some(x => x.role === 'assistant' && !x.by && !x.err)) return paint();
      syncSend(); jump(top); down();
    }

    /* ---------- 正在回答的那一条 ---------- */
    const stateOf = b => {
      const now = Date.now(), since = t => Math.floor((now - t) / 1000);
      return { phase: b.phase, steps: b.steps, sum: b.sum, text: b.think, secs: b.phase === 'wait' ? since(b.waitAt) : b.phase === 'think' ? since(b.thinkAt) : b.thinkS };
    };
    function syncThink() {
      const b = busy, el = $('.msg.busy:not([data-else])', log); if (!b || !el) return;
      const k = $('.think', el), s = stateOf(b); if (!k) return;
      const on = s.phase === 'read' || s.phase === 'wait' || s.phase === 'think', lb = $('.lb', k), label = thinkLabel(s);
      if (lb.innerHTML !== label) lb.innerHTML = label;
      lb.classList.toggle('on', on); lb.classList.toggle('warn', !on && !!warnText(b.steps));
      const ul = $('.think-steps', k); if (ul.children.length !== b.steps.length || b.restep) { ul.innerHTML = stepsHTML(b.steps); b.restep = false; }
      const tx = $('.think-text', k);
      if (b.think && b.drawn !== b.think) {
        const near = tx.scrollHeight - tx.scrollTop - tx.clientHeight < 12;   // 他在里面往上翻着看，就不拽
        if (b.drawn && b.think.startsWith(b.drawn)) tx.appendChild(document.createTextNode(b.think.slice(b.drawn.length)));   // 只接新的字
        else tx.textContent = b.think;
        b.drawn = b.think; tx.hidden = false;
        if (near) tx.scrollTop = tx.scrollHeight;
      }
      // 不读资料的快速回答：写起来以后没有过程可看，整块拿掉
      k.hidden = s.phase === 'done' && b.thinkS == null && !b.think && !b.steps.length;
    }
    // 追问标签（哪怕只冒出半个）先藏住，不让学生看到尖括号
    function writeBody(b) {
      const el = $('.msg.busy:not([data-else])', log), shown = hideOpenCite(hideNext(b.text)); if (!el || !shown) return;
      const body = $('.msg-body', el);
      if (body.hidden) { body.hidden = false; const k = $('.think', el); if (k && !b.touched) { b.open = false; openThink(k, false, true); } syncThink(); }   // 正文第一个字出现的同一帧把过程收起来；他自己点开过就不收
      const m = { content: shown, pr: 1 };
      body.innerHTML = md(shown); decorate(body, b.cite ? b.cite(m) : m);
      $$('.tref', body).forEach(t => { t.disabled = true; });   // 写完才能点，灰着
      dotAt(body);
    }
    // 一帧最多画一次，只动正在写的那一条。以前每来几个字就把整段聊天记录（最多 80 条）全部重排一遍，聊久了 iPad 上会卡
    const paintBusy = () => {
      const b = busy; if (!b || b.raf) return;
      b.raf = requestAnimationFrame(() => {
        b.raf = 0; if (busy !== b || !log.isConnected || !log.clientHeight) return;   // 藏着的时候不画（上课时多半正在看字幕），露出来会补画，见下面的 back 和 ResizeObserver
        syncThink(); if (b.text) writeBody(b);
        if (follow) jump(1e7);
        down();
      });
    };

    // 聊天记录里的点击统一在这里接，整段重画以后不用重新绑
    log.addEventListener('click', e => {
      const el = e.target && e.target.closest ? e.target : null; if (!el) return;
      const byKey = e.detail === 0, box2 = el.closest('.msg'), m = box2 && box2.dataset.mi ? store.chat[Number(box2.dataset.mi)] : null;
      const hr = el.closest('[data-hear]'); if (hr) { closeQuote(); hear(hr.dataset.hear, Number(hr.dataset.t)); return; }
      const tr = el.closest('.tref');
      if (tr) {
        if (tr.closest('.msg.busy')) return;
        if (tr.dataset.t == null) { if (tr.dataset.sid) openCite(tr.dataset.sid, null); return; }   // 只写了哪段录音、没写时间
        const open = tr.getAttribute('aria-expanded') === 'true'; closeQuote(); if (!open) quotePop(tr, byKey);
        return;
      }
      const th = el.closest('.think-h');
      if (th) {
        const k = th.parentElement, on = !k.classList.contains('open');
        openThink(k, on); if (box2.classList.contains('busy')) { if (busy) { busy.touched = true; busy.open = on; } } else if (m) mark(m, 'think', on);
        setTimeout(down, 320); return;
      }
      const qm = el.closest('.q-more');
      if (qm) { const on = !qm.parentElement.classList.toggle('fold'); qm.textContent = on ? '收起' : '展开全部'; qm.setAttribute('aria-expanded', String(on)); if (m) mark(m, 'q', on); down(); return; }
      if (el.closest('.chat-older')) {
        // 之前的对话插在上面：正在看的这一屏不动
        const h = log.scrollHeight, top = log.scrollTop; olderOpen = !olderOpen; home = false; paint(); jump(Math.max(0, top + log.scrollHeight - h)); down(); return;
      }
      // 别的聊天框里那次回答（抽屉重建过、换过页面）：在这里也能停。那边会照常收尾、存库，这边随后自己刷新
      const se = el.closest('[data-stop-else]');
      if (se) { const c = answering.get(key); if (c) { se.disabled = true; se.textContent = '正在停…'; try { c.abort(); } catch (err) {} } return; }
      const nx = el.closest('[data-next]'); if (nx) { send(nx.dataset.next, { read: true }); return; }
      const ms = el.closest('[data-miss]'); if (ms && m && m.pr) { onlyThis(m.pr.miss[Number(ms.dataset.miss)], Number(box2.dataset.mi)); return; }
      const ab = el.closest('[data-act]'); if (!ab || !m) return;
      const act = ab.dataset.act;
      if (act === 'copy') copyMsg(m); else if (act === 'redo') redoLast(); else if (act === 'redo-ds') redoLast({ ds: true });
      else if (act === 'src') { const on = ab.getAttribute('aria-expanded') !== 'true'; ab.setAttribute('aria-expanded', String(on)); mark(m, 'src', on); const l = $('.src-list', box2); if (l) l.remove(); if (on) srcList(box2, seen(m, 'srcAll')); down(); }
      else if (act === 'src-all') { mark(m, 'srcAll', true); srcList(box2, true); }
    });
    // 只问没读到的那一段：换范围，把原来的问题放回输入框，不自动发；框里有没发的字就不动它
    const onlyThis = (x, mi) => {
      if (!x) return;
      const spans = [[x.from, x.to]], part = x.brief ? x.label : `${x.label} ${fmtTime(x.from)}–${fmtTime(x.to)}`;
      setScope(session ? { k: 'range', spans, label: `${fmtTime(x.from)}–${fmtTime(x.to)}`, what: `这段录音的 ${fmtTime(x.from)}–${fmtTime(x.to)}` } : { k: 'pick', ids: [x.sid], spans: x.brief ? undefined : { [x.sid]: spans }, label: part, what: '录音：' + part });
      const u = store.chat[mi - 1];
      if (!input.value.trim() && u && u.role === 'user') { input.value = splitQuote(u.q || u.content).text; typing(); }
      toast('范围换成这一段了，点发送就问');
    };
    const copyMsg = async m => { try { const r = citeOf(m), body = peelNext(m.content).text; await navigator.clipboard.writeText(r ? Recall.plain(body, r) : body); toast('已复制'); } catch (e) { toast('复制失败，长按文字手动复制'); } };
    // 重新回答：删掉最后这条回答，用它上面那个问题重问一次（不再插一条用户消息）。范围和回答方式都按现在选着的来：他多半就是改了才点重答的
    const redoLast = more => {
      if (busy || mine) return;
      const n = store.chat.length, a = store.chat[n - 1], u = store.chat[n - 2];
      if (!a || a.role !== 'assistant' || !u || u.role !== 'user') return;
      send(u.q || u.content, Object.assign({ redo: true, was: a.content, recentOnly: u.how === 'recent', read: u.how === 'read' }, more));
    };
    const qbox = $('#chat-quote', host);
    $('button', qbox).onclick = () => { quote = null; qbox.hidden = true; };
    if (quote) showQuote(qbox);

    /* 一次提问到底读什么：
         不读资料 → 什么都不读（而且不是快捷问题）
         只看最近 → 只有「老师刚才问了什么」这个快捷按钮用：只读最近一两分钟，图快
         其他     → 按选的范围读：默认是笔记 + 课件 + 全部录音（正在录的也算）。
                    上课时选了「重点看最近 N」，就在最后把最近 N 的原话再单独列一遍让 AI 重点看，前面的照样都读。
       以前选过一次「老师讲的 1 分」，之后每个问题都只读最近 1 分钟，前面录的 AI 全看不到。
       read: true = 这个问题必须看资料才能答（快捷问题、追问都是），即使选了「不读资料」也读（胶囊不变，过程那行照实写读了什么）
       redo: true = 「重新回答」：不插用户消息，把最后那条回答换掉；ds: true = 只有这一问改用 DeepSeek，不改设置 */
    async function send(text, o = {}) {
      if (busy || mine || starting) return false;
      starting = true;
      let go = null;
      try { go = await prepare(text, o); }
      catch (e) { toast('没能发出这个问题：' + ((e && e.message) || e) + '。刚才打的字还在，再点一次；还是不行就刷新页面。', 6000); }   // 以前悄悄什么都不发生
      finally { starting = false; }
      // 准备的这一小会儿里，别的聊天框可能已经在答同一段录音了
      if (!go || busy || elsewhere()) return false;
      try { return await answer(go); } finally { if (mine) { busy = null; release(); } }   // 万一半路出岔子，也不能一直锁着不让再问
    }
    /* 动手之前先查清楚：key、课件读没读完、录音还在不在、选的范围里有没有东西。走不下去就返回 null，问题原样留在输入框里。 */
    // 「重新回答」只换掉点的时候看到的那一条：准备的时候记录更新过、最后一条已经不是它了，就不动
    const isLast = was => { const n = store.chat.length, a = store.chat[n - 1], u = store.chat[n - 2]; return !!a && a.role === 'assistant' && !!u && u.role === 'user' && (was === undefined || a.content === was); };
    async function prepare(text, { recentOnly, label, read, redo, ds, was }) {
      if (elsewhere()) { toast('上一个问题还在回答，等它写完再问。'); return null; }
      const who = AI.textAI();
      if (!who.ready) { if ($('.chat-nokey', log)) toast('还不能问 AI，原因写在上面。打的字还在'); else toast(`还不能问 AI：${who.need}。刚才打的字还在输入框里。`, 5000); return null; }
      let sc = pickd.k === 'none' && (read || recentOnly) ? { k: 'all' } : pickd;
      const wantRead = sc.k !== 'none', noDoc = noDocs();
      const deeper = who.id === 'claude' && !ds && opt.deeper && !recentOnly;   // 这次用不用「深入」那一档（只有 Claude 有；「老师刚才问了什么」图快，固定用快档，不看「回答方式」）
      const kind = !wantRead ? 'free' : session ? 'session' : recall ? 'course' : 'note';   // Claude 那边四种问法各有一份规则
      // 用库里最新的这份笔记：聊天框打开以后新录的音、新加的课件、改过的正文，手上这份旧的里都没有
      let cur = note;
      if (note) { try { cur = await DB.get('notes', note.id) || note; } catch (e) {} }
      // 问这段录音：用库里最新的这条录音。速览、课后补的中文、用录音补转的句子，都是聊天框打开以后才写进库的
      let curS = null;
      if (session) {
        try { curS = await DB.get('sessions', session.id); } catch (e) { curS = session; }
        if (!curS) { toast('这段录音已经被删除了，没法再围绕它提问。', 6000); return null; }
        noteStarts(curS);
      }
      let curC = null;
      if (sn === 'courses') { try { curC = await DB.get('courses', store.id); } catch (e) {} }
      if (answering.has(key)) return null;   // 读库的这一小会儿里，另一个问题已经发出去了
      if (takeChat(session ? curS : note ? cur : curC)) paint();
      if (redo && !isLast(was)) { toast('这段对话刚在别处更新过。看一下最后一条，还要重答就再点一次。', 6000); return null; }
      const fileIds = (getFileIds && getFileIds()) || [];
      // 问这段录音时，关联笔记的课件只是顺带的材料：还没读出文字的直接不带，不拦着提问
      if (wantRead && !session && await blockIfUnread(fileIds.concat((cur && cur.sourceFileIds) || []))) return null;
      const live = getLive && getLive();
      // 在「课堂录音」页开的录音本来不属于哪份笔记。上课时在这份笔记里拿它问了 AI，就算这份笔记的：
      // 挂上去，下课后再来问还读得到（以前在录音页点了停止，这段就和笔记没关系了，再问 AI 读不到）
      if (live && cur && !live.noteId && live.record && live.course && live.course.id === cur.courseId) {
        live.noteId = cur.id;
        try { await linkSession(cur, live.record.id); if (cur !== note) Object.assign(note, { sessionIds: cur.sessionIds, sessionId: cur.sessionId }); } catch (e) {}
      }
      // 正在重新生成时库里的正文是空的，旧正文暂存在 prevMarkdown：问 AI 先照旧正文读（用副本；必须在上面 linkSession 之后，不能把它写回库）
      if (cur && !String(cur.markdown || '').trim() && cur.prevMarkdown) cur = Object.assign({}, cur, { markdown: cur.prevMarkdown });
      // 这份笔记的所有录音段，按时间从早到晚；正在录的那段用内存里最新的（库里的可能慢一两秒）
      const saved = session ? [curS] : cur ? await noteSessions(cur) : [];
      const liveId = live && live.record ? live.record.id : null;
      const everything = live ? saved.filter(x => x.id !== liveId).concat({ id: liveId, segments: live.segments, micLost: live.record && live.record.micLost, title: '正在录的这节课', live: true }) : saved;
      const last = everything[everything.length - 1] || null;
      const recentOf = secs => {
        const segs = last ? last.segments || [] : [];
        const end = live ? live.elapsed() : (segs.length ? segs[segs.length - 1].t + 10 : 0);
        const recent = segs.filter(g => g.t >= end - secs);
        const draft = live && live.draftEn ? `\n[正在说] ${live.draftEn}` : '';
        return { recent, draft, human: secs < 60 ? secs + ' 秒' : Math.round(secs / 60) + ' 分钟', empty: !recent.length && !draft };
      };
      if (!session && everything.length === 1 && !everything[0].live) noteStarts(everything[0]);   // 聊天框打开以后才录的那段也要认得出时间
      // 挑了几段细读：菜单点完以后，有的可能删了、挪到别的课去了（另一台设备同步过来的也算）。一段都不剩就不发；少了几段就只读剩下的，并在过程里写明
      let lost = 0;
      if (sc.k === 'pick' && !recentOnly) {
        const src = recall ? await Promise.all(sc.ids.map(id => DB.get('sessions', id).catch(() => null))) : everything;
        const left = src.filter(s => s && sc.ids.includes(s.id) && (!recall || s.courseId === store.id) && saidIn(s).length).map(s => s.id);
        if (!left.length) { toast(`挑的${place === 'course' ? '这几节课' : '这几段录音'}已经不在了，或者没有转写内容。换个范围再问，刚才打的字还在。`, 6000); loadFacts(); return null; }
        lost = sc.ids.length - left.length;
        if (lost) { sc = Object.assign(pickOf(left.map(id => facts.recs.find(r => r.id === id) || { id, name: '课堂录音' })), sc.spans ? { spans: sc.spans } : {}); setScope(sc); loadFacts(); }
      }
      // 只读选中的范围
      let sessions = everything;
      if (wantRead && !recentOnly) {
        if (sc.k === 'docs') sessions = [];
        else if (sc.k === 'range') sessions = [clipSession(curS, sc.spans)];
        else if (sc.k === 'pick' && !recall) sessions = everything.filter(s => sc.ids.includes(s.id)).map(s => (sc.spans && sc.spans[s.id] ? clipSession(s, sc.spans[s.id]) : s));
        if (sc.k === 'range' && !sessions.some(s => saidIn(s).length)) { toast('选的这部分现在没有转写内容了，换个范围再问。刚才打的字还在。', 6000); return null; }
      }
      const only = sc.k === 'range' || sc.k === 'pick' ? { label: sc.label, what: sc.what } : null;
      const pg = wantRead && getPage ? await getPage() : null;   // 老师多半在讲你正在看的这一页，带上它回答才对得上
      const withQuote = quote && !redo ? quote.text + '\n' + text : text;
      /* compose(scale, step) → { context, base, fresh, noteLine, steps, sum, miss, cite }；scale 是材料上限的倍数，模型嫌太长时用 1/3 再来一次；每读完一样叫一次 step。
         context 是整份材料（DeepSeek）；base 是其中不常变的、fresh 是每次提问都变的（Claude 分开放：base 一字不变，连着问才读得到缓存） */
      let compose, canShrink = false;
      if (!wantRead) {
        compose = async () => ({ context: '', base: '', fresh: '', noteLine: '直接聊 · 没读资料', steps: [], sum: '', miss: [] });
      } else if (recentOnly) {
        const r = recentOf(opt.win || 60);
        if (r.empty) { toast(live ? `最近 ${r.human}还没有转写内容` : '这份笔记还没有录音转写，没法知道老师刚才说了什么。', 6000); return null; }
        const context = `## 老师最近 ${r.human}说的话（语音识别，可能有错字）\n${segText(r.recent)}${r.draft}`
            + (pg && pg.text ? `\n\n## 学生正在看的课件页：${pg.name} 第${pg.page}页\n${pg.text}` : '')
            + (cur && cur.markdown ? `\n\n## 这节课的笔记（参考）\n${cur.markdown.slice(0, 3000)}` : '');
        const where = live ? '，正在录的这段' : everything.length > 1 ? '，最近一段录音' : '';
        compose = async (scale, step) => {
          const steps = [['录音', `老师最近 ${r.human}，${r.recent.length} 句${where}`], pg && pg.text && ['课件', `正在看的第 ${pg.page} 页`], cur && cur.markdown && ['笔记', `${cur.title}${cur.markdown.length > 3000 ? '，只读了开头' : ''}`]].filter(Boolean);
          steps.forEach(step);
          return { context, base: '', fresh: context, steps, miss: [], sum: `读了最近 ${r.human}（${r.recent.length} 句）`,
            noteLine: `只用了老师最近 ${r.human}讲的（${r.recent.length} 句${where}）${pg && pg.text ? ` + 正在看的第 ${pg.page} 页` : ''}${cur && cur.markdown ? ' + 笔记开头' : ''}` };
        };
      } else {
        let focus = null;
        if (live && opt.win && sc.k !== 'docs') {
          const r = recentOf(opt.win);
          if (!r.empty) focus = { text: `## 老师最近 ${r.human}说的话（就是上面录音的最后一小段，学生现在问的多半和这段有关，重点看；语音识别可能有错字）\n${segText(r.recent)}${r.draft}`, label: `重点看了最近 ${r.human}` };
        }
        canShrink = true;
        compose = async (scale, step) => {
          // 老师正在说的这一句还没收成句子，转写里没有：单独带上。「仅听写」要等停顿才收，一口气讲得越长，漏的越多（重点看最近 N 的那段里已经有了）
          const saying = live && !focus && sc.k !== 'docs' ? String(live.draftEn || '').trim() : '';
          const built = await buildContext({ note: noDoc ? null : cur, fileIds: noDoc ? [] : fileIds, sessions, pageHint: pg, focus, saying, scale, session: session ? sessions[0] : null, only, step });
          const used = built.used.slice(), steps = built.steps, miss = built.miss;
          if (lost) { const x = ['录音', `挑的里面有 ${lost} ${place === 'course' ? '节' : '段'}已经删了或者挪走了，没读到`, 1]; steps.push(x); step(x); }
          let context = built.text, { base, fresh, sum } = built, cite = null;
          if (getExtra) {
            // 翻原话要按「这次的问题」去搜（重新回答、追问都是新的一次）；prev 是上一个问题，这次的问题里没有能搜的词时用。只在现在这段对话里往回找
            const asked = store.chat.slice(startAt()).filter(m => m.role === 'user').map(m => m.q || m.content), before = asked.slice(0, -1);
            const ex = await getExtra({ question: withQuote, prev: before[before.length - 1] || '', prevs: before.slice(-3).reverse(), scale, pick: sc.k === 'pick' ? { ids: sc.ids, spans: sc.spans, what: sc.what, label: sc.label, clip: clipSession } : null }), exObj = ex && typeof ex === 'object' ? ex : null;
            // tail（按这次的问题搜到的原话）每次都不一样，排在最后：前面不变的大段材料才能命中 DeepSeek 的缓存
            context = [context, exObj ? exObj.text : ex, exObj && exObj.tail].filter(Boolean).join('\n\n');
            base = [base, exObj ? exObj.text : ex].filter(Boolean).join('\n\n'); fresh = [fresh, exObj && exObj.tail].filter(Boolean).join('\n\n');
            const word = (exObj && exObj.label) || extraLabel || '这门课的笔记摘要';
            used.push(word);
            ((exObj && exObj.steps) || [['资料', word]]).forEach(x => { steps.push(x); step(x); });
            if (exObj && exObj.miss) miss.push(...exObj.miss);
            sum = [sum, exObj && exObj.sum].filter(Boolean).join('、') || '读了这门课的资料';
            cite = (exObj && exObj.cite) || null;
          }
          return { context, base, fresh, steps, miss, cite, sum: sum || '没有可读的资料，按常识答的', noteLine: used.length ? '读了：' + used.join('、') : session ? '没有可读的资料（这段录音还没有转写内容），按常识答的' : '没有可读的资料（笔记是空的，也没关联课件和录音），按常识答的' };
        };
      }
      const scope = recentOnly ? null : sc.k === 'none' ? { k: 'none', label: '不读资料' } : sc.k !== 'all' || noDoc ? { k: sc.k, label: (sc.label || (sc.k === 'docs' ? '笔记和课件' : NAMES[place][0])) + (noDoc ? '，不带课件' : '') } : null;
      return { text, label, read, redo, was, recentOnly, ds, deeper, kind, wantRead, wantNext: !live, compose, canShrink, scope };   // wantNext：追问建议，上课时不要
    }

    async function answer(g) {
      const { text, kind, wantRead, wantNext, compose } = g;
      // 由谁来答：claude = 是不是 Claude；deeper = 用「深入」那一档；by = 记在回答上的模型名。备好材料、真要发的时候再看一遍：备材料要几秒，这中间 Claude 可能刚好没额度了
      let claude, deeper, by, careful;   // careful：「详细」那一档。「深入」只有 Claude 有，换成 DeepSeek 答时用「详细」
      const whoNow = (yes = !g.ds && AI.textAI().id === 'claude') => { claude = yes; deeper = claude && g.deeper; careful = !g.recentOnly && (opt.mode === 'deep' || (g.deeper && !claude)); by = claude ? 'Claude ' + Claude.nameOf(Claude.modelOf(g.recentOnly ? 'fast' : deeper ? 'deep' : 'main')) : ''; };
      whoNow();
      let q, um, old = null, oldScope = null, restored = false;
      if (g.redo) {
        // 到这一步（key、课件都没问题）才把旧回答拿下来；前面任何一步走不下去，旧回答都原样留着
        const n = store.chat.length;
        if (!isLast(g.was)) return false;
        old = store.chat.pop(); um = store.chat[n - 2]; q = text; oldScope = um.scope || null;
        if (g.scope) um.scope = g.scope; else delete um.scope;
      } else {
        q = quote ? `关于这段${quote.t != null ? `（录音 ${fmtTime(quote.t)}）` : ''}：「${quote.text}」\n${text}` : text;
        quote = null; qbox.hidden = true;
        // q / how / scope / fresh 只在需要时才有：显示的是短标签时记下真正发给 AI 的问题，「重新回答」要照原样再问一次
        um = { role: 'user', content: g.label || q, t: Date.now() };
        if (g.label && g.label !== q) um.q = q;
        if (g.recentOnly) um.how = 'recent'; else if (g.read) um.how = 'read';
        if (g.scope) um.scope = g.scope;
        if (newTalk && store.chat.length) um.fresh = 1;
        newTalk = false; olderOpen = olderOpen && !um.fresh;
        store.chat.push(um);
      }
      const b0 = busy = { text: '', think: '', drawn: '', ctl: new AbortController(), phase: wantRead ? 'read' : 'wait', waitAt: Date.now(), thinkAt: 0, thinkS: null, steps: [], sum: '', miss: [], open: true, touched: false };
      answering.set(key, b0.ctl); mine = true;   // 在哪儿问的都登记：离开再回来看得到「还在回答」，也停得下来
      // 回答写到一半时点了「清空」：清空以后才收尾的这一条不再放回聊天记录、不再存库（以前会剩下一条没有问题的半截回答）
      const wipe0 = wipes.get(key) || 0;
      const wiped = () => (wipes.get(key) || 0) !== wipe0;
      const add = m => { if (wiped()) return; store.chat.push(m); if (b0.touched) mark(m, 'think', b0.open); };
      // 连接挂住（一点数据都不来）：到时间自己停下，不然这段录音的问答会一直锁着
      let stallTm = null, stalled = false;
      const alive = () => { clearTimeout(stallTm); stallTm = setTimeout(() => { stalled = true; try { b0.ctl.abort(); } catch (e) {} }, STALL_MS); };
      const tick = setInterval(() => { if (busy === b0) paintBusy(); else clearInterval(tick); }, 500);   // 秒数自己走
      taken();   // 问题已经进了聊天记录：现在才清输入框（前面任何一步走不下去，打的字都还在）
      closeQuote(); follow = false; home = false; paint();
      // 把问题钉到顶上，然后就不动了
      { const t = $$('.turn', log).pop(); if (t) jump(t.offsetTop - 14); down(); }
      sayNow(wantRead ? '正在读资料' : '正在等 AI 回应');
      let noteLine = '', cite = null, context = '', base = '', fresh = '', history = [], nowOf = {};
      // 上文：DeepSeek 带最近 8 条；Claude 全交过去，由 prompts-claude.js 的 recentTurns 成批地砍（每问一次就往后滑一格的话，缓存永远读不到）。出错 / 被停掉的那几条不带，免得 AI 把「（出错了）」当成自己说过的话接着聊。点过「新对话」的，只带新对话里的
      // 旧回答里的（录音3 12:30）：编号换成这次材料里的编号（中间新录过课、删过录音，编号会变）；对不上任何录音的编号换成不带编号的说法
      const past = store.chat.slice(startAt(), -1).filter(m => (m.role === 'user' || m.role === 'assistant') && !m.err && !/^（(出错了|已停止)/.test(m.content || ''));
      const said = m => { const t = peelNext(m.content).text; try { return cite ? Recall.relabel(t, m.cites || {}, nowOf) : t; } catch (e) { return t; } };
      // 每次备好材料（compose）之后都要做一遍：材料太长、缩减后重问时 compose 会换一份新的 cite，只做一次的话重问那次就漏了
      const withPast = () => {
        nowOf = {};
        if (cite && cite.labels) for (const n of Object.keys(cite.labels)) nowOf[String(cite.labels[n])] = Number(n);
        const turns = claude ? past : past.slice(-8);
        history = turns.map(m => ({ role: m.role, content: m.role === 'assistant' ? said(m) : (claude && m.q) || m.content }));
        // 上文里以前的回答带着的出处（当时核对过的）AI 也看得到：它在这次回答里复述时，同样算「材料里给过的」，照样变成能点的按钮
        if (cite && cite.given) { try { cite.given = Recall.givenWith(cite.given, turns, nowOf); } catch (e) {} }
      };
      const gather = async scale => {
        b0.phase = wantRead ? 'read' : 'wait'; b0.steps = [];
        const r = await compose(scale, row => { b0.steps.push(row); paintBusy(); });
        if (b0.ctl.signal.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
        ({ context, base, fresh, noteLine } = r); cite = r.cite || null;
        if (cite && cite.index) citeIdx = new Map([...(citeIdx || []), ...cite.index]);   // 正在写的时候就要认得出是哪段录音
        b0.steps = r.steps; b0.sum = r.sum; b0.miss = r.miss; b0.restep = true;
        whoNow(); withPast();
      };
      // 这条回答用到了哪些录音编号：跟着回答存起来（m.cites），顺便把校验用的索引换成刚读到的
      const keepCites = m => {
        if (!cite) return m;
        try {
          const c = Recall.cited(m.content, cite.labels);
          // citeT：这条回答里带时间的出处，哪些是这次材料里真给过的（只有这些才变成能点的按钮）
          if (c) { m.cites = c; if (cite.given) m.citeT = Recall.citedTimes(m.content, cite.given); }
        } catch (e) {}
        return m;
      };
      b0.cite = keepCites;
      // 分析过程跟着回答存：想了几秒、读了什么、没读到什么、思考文字（限长）。th / pr 永远不进下一问的上文
      const prOf = more => {
        const pr = {}, secs = b0.thinkS == null && b0.thinkAt ? Math.round((Date.now() - b0.thinkAt) / 1000) : b0.thinkS;
        if (secs != null) pr.s = secs;
        if (b0.steps.length) pr.st = b0.steps.slice(0, 14).map(x => (x[2] ? [x[0], String(x[1]).slice(0, 160), 1] : [x[0], String(x[1]).slice(0, 160)]));
        if (b0.sum) pr.sum = b0.sum;
        if (b0.think.trim()) pr.th = clipThink(b0.think);
        if (b0.miss.length) pr.miss = b0.miss.slice(0, 8);
        return Object.assign(pr, more);
      };
      // 先写版式、再写篇幅：DeepSeek 的「快速」也给出题、算题、列清单留了口子，不然「最多 3 点」会把题目掐断
      const MODE = () => careful ? '\n\n【详细思考模式】把道理讲透：先给结论，再分步骤解释，必要时举例、指出容易混淆的地方。内容多的时候可以用「### 小标题」分段。'
        : '\n\n【快速模式】回答要短：先一句话给结论，最多再补 3 个要点，不要铺垫，不用小标题。出题、算题、列清单、翻译、把几节课串起来这类本来就长的，写完整，不受 3 个要点的限制。';
      const ask = () => {
        alive(); b0.phase = 'wait'; b0.waitAt = Date.now(); sayNow('正在等 AI 回应'); paintBusy();
        const onThinking = t => { if (t == null || b0.text) { if (t) b0.think = t; return; } if (!b0.thinkAt) { b0.thinkAt = Date.now(); b0.phase = 'think'; sayNow('正在想'); } b0.think = t; paintBusy(); };   // Claude 开始想时给的是空串，空串也算
        const forDs = () => ({
          system: AI.chatSystem({ courseName: course && course.name, context, free: !wantRead, home: homeName }) + MODE() + (session && wantRead ? CITE_TIME : '') + (cite ? (cite.full ? Recall.RULE_FULL : Recall.RULE) : '') + (wantNext ? NEXT_ASK : ''),
          messages: [...history, { role: 'user', content: q }],
          thinking: careful, maxTokens: careful ? 8000 : 3000,
          onThinking: claude || careful ? onThinking : undefined,
          // DeepSeek 正常写完一定会说一声（finish_reason）。没说就结束了 = 半路断的，不能当成写完了
          onFinish: claude ? undefined : f => { b0.cutoff = !f; },
        });
        const ds = {
          ...forDs(), onAlive: alive, signal: b0.ctl.signal, purpose: 'chat',
          onText: t => {
            if (!b0.text && t) { if (b0.thinkAt) b0.thinkS = Math.round((Date.now() - b0.thinkAt) / 1000); b0.phase = 'done'; }
            b0.text = t; paintBusy();
          },
          // Claude 没额度了，这一问由 DeepSeek 接着答：署名、带几条上文、怎么算写完都照 DeepSeek 的来
          onSwitch: w => {
            whoNow(false); withPast(); Object.assign(ds, forDs());
            b0.steps = b0.steps.concat([['AI', w && w.held ? '离 Claude 这个月的上限很近了，这次先用 DeepSeek' : 'Claude 没额度了，这次由 DeepSeek 来答']]);
            b0.think = ''; b0.thinkAt = 0; b0.thinkS = null; b0.phase = 'wait'; b0.waitAt = Date.now(); alive(); paintBusy();
          },
        };
        return g.ds ? AI.deepseekStream(ds) : AI.write(g.recentOnly ? 'chat_teacher' : deeper ? 'chat_deep' : 'chat_' + kind, () => ({
          kind, courseName: course && course.name, context: base, tail: fresh, history, q, mode: opt.mode, cite: cite && cite.full ? 'full' : !!cite, home: homeName, wantNext,
        }), ds);
      };
      const homeName = NAMES[place][0];   // 提示词里让学生「换回哪个范围」，要说这里菜单上真有的那个名字
      let ending = '回答写完了';
      try {
        let ans;
        await gather(1);
        try { ans = await ask(); }
        catch (e) {
          // 模型说材料太长放不下：缩到三分之一再问一次，并在过程里明说
          if (!(e.tooLong && g.canShrink) || b0.ctl.signal.aborted) throw e;
          await gather(1 / 3);
          if (claude) history = history.slice(-4);
          noteLine += '（材料太多，模型一次放不下，已自动缩减）';
          b0.steps = b0.steps.concat([['资料', '材料太多，模型一次放不下，已自动缩到三分之一', 1]]);
          ans = await ask();
        }
        // 追问标签从正文里摘掉，问题另存在 next 里（停掉 / 出错的回答不带）
        if (b0.cutoff) throw new Error('和 DeepSeek 的连接中途断了，已经写出来的部分留着。');
        const pe = peelNext(ans);
        if (!pe.text) throw new Error('AI 这次没有写出回答，再问一次试试');
        const am = { role: 'assistant', content: pe.text, t: Date.now(), note: [noteLine, deeper ? '深入回答' : careful ? '详细思考' : '快速'].filter(Boolean).join(' · '), pr: prOf() };
        if (by) am.by = by;
        if (wantNext && pe.next.length) am.next = pe.next;
        add(keepCites(am));
      } catch (e) {
        // 写了一半的都留着，不管是哪家、是停的还是断的（写到一半的追问标签、写到一半的出处不留）
        const part = hideOpenCite(hideNext(b0.text || e.partial || '')).trim(), who = by && { by };
        /* 「重新回答」没写完（停了、断了、出错）：原来那条回答放回去，连同它当时的范围。新的写了一半也不顶掉旧的，旧的是完整的。
           两种不放：旧的本身就是报错；旧的自己也没写完、而这次写得更多 */
        const half = m => !!(m.pr && m.pr.end) || /没写完|中途断了/.test(m.note || '');
        const back = old && !old.err && store.chat.length && !(half(old) && part.length > String(old.content || '').length) ? old : null;
        const putBack = say => { if (wiped()) return; store.chat.push(back); if (oldScope) um.scope = oldScope; else delete um.scope; restored = true; toast(say, 8000); };
        if (b0.ctl.signal.aborted) {
          ending = '已停止';
          // 点了「停止」、或者太久没动静自己停下的：已经写出来的留着，标一下没写完
          const slow = '等了很久没有新内容，自动停下了，没写完';
          if (back) putBack(stalled ? '重新回答没成功：等了一分半 AI 没有新内容。原来的回答还在，过一会儿再点一次「重新回答」。' : '停下了。原来的回答还在。');
          else if (part) add(keepCites({ role: 'assistant', content: part, t: Date.now(), ...who, note: [noteLine, stalled ? slow : '已停止，没写完'].filter(Boolean).join(' · '), pr: prOf(stalled ? { end: 'stall', why: slow + '。' } : { end: 'stop' }) }));
          else if (stalled) add({ role: 'assistant', content: '（出错了：等了一分半 AI 一直没有回应，已经停下。可能是网络不好，也可能是 AI 服务正忙，过一会儿再问一次）', t: Date.now(), err: true, pr: prOf({ end: 'fail' }) });
          else add({ role: 'assistant', content: '（已停止）', t: Date.now(), err: true, pr: prOf({ cut: 1, end: 'stop' }) });
        } else {
          ending = '这次没答出来';
          // 聊天记录会跟着云同步和备份走：对方回的英文原文里可能有账号编号，这里只留错误类型和请求编号（全文在设置的「最近一次出错」，不存盘）
          const why = e.provider === 'claude' && e.status ? [e.type, e.request].filter(Boolean).join(' · ') : e.detail, more = why ? { detail: why } : {};
          if (back) putBack('重新回答没成功：' + String(e.message).replace(/，已经写出来的部分留着。$|。$/, '') + '。原来的回答还在' + (AI.spentOut(e) ? '。' : '，可以再点一次「重新回答」。'));
          // 被安全检查拦下的那条标成出错，不带进后面的上文（带着会接着被拦）
          else if (part) add(keepCites({ role: 'assistant', content: part, t: Date.now(), ...who, note: [noteLine, e.message].filter(Boolean).join(' · '), ...more, ...(e.refusal && { err: true }), pr: prOf({ end: 'fail', why: e.message }) }));
          else add({ role: 'assistant', content: '（出错了：' + e.message + '）', t: Date.now(), err: true, ...more, pr: prOf({ end: 'fail' }) });
        }
      } finally { clearTimeout(stallTm); clearInterval(tick); }
      // 最多存 80 条。用 Claude 时一次删 8 条，不是每问一次删 2 条：开头老在变的话，聊天记录那一段就读不到缓存
      const extra = store.chat.length - 80;
      if (extra > 0) store.chat = store.chat.slice(claude ? Math.ceil(extra / 8) * 8 : extra);
      const stay = follow;   // 他一直跟着最新的字走：写完冒出来的「复制 / 重新回答 / 追问」也跟到底，不用再自己往下滑
      busy = null; follow = false;
      if (wiped()) store.chat = [];   // 在别的聊天框里清空的：手上这份也要空，不然以后整条写回去又回来了
      if (extra > 0 || wiped() || restored || !log.isConnected) paint(); else settle();   // 旧回答放回来时，问题下面写的范围也要跟着换回去，所以整段重画
      if (stay && !restored) { jump(1e7); down(); }
      sayNow(ending);
      // 先存库，再放开「正在回答」：别的聊天框（抽屉关了又开）要等库里有了这一问一答才去读。
      // 期间被清空过就不存了：清空那边已经把空的聊天记录存进库，这里再存会把这次的问题写回去
      try { if (!wiped()) await saveChat(); unsaved = false; }
      catch (e) { unsaved = true; toast('这次的问答没能存进本机（' + ((e && e.message) || e) + '）。先别关页面，要紧的内容先复制出来。', 8000); }
      finally { release(); }
      return true;
    }

    /* ---------- 输入框 ---------- */
    // 输入框里的字：问题真的发出去了才清（没填 key、课件还没读完这些走不下去的情况，打的字不能丢）
    let typed = null;
    const sendBtn = $('#chat-send', host);
    const syncSend = () => {
      const on = !!busy;
      if (sendBtn.classList.contains('stop') !== on || !sendBtn.firstChild) { sendBtn.classList.toggle('stop', on); sendBtn.innerHTML = on ? I.stop : I.up; sendBtn.setAttribute('aria-label', on ? '停止' : '发送'); sendBtn.title = on ? '停止' : ''; }
      sendBtn.disabled = !on && !input.value.trim();
    };
    const grow = () => { input.style.height = '26px'; input.style.height = Math.min(168, Math.max(26, input.scrollHeight)) + 'px'; };
    const typing = () => { if (input.value.trim()) drafts.set(key, input.value); else drafts.delete(key); grow(); syncSend(); };
    const taken = () => { if (typed != null && input.value.trim() === typed) { input.value = ''; drafts.delete(key); grow(); } typed = null; };
    let tapAt = 0;
    sendBtn.onclick = () => {
      const twice = Date.now() - tapAt < 350; tapAt = Date.now();
      if (starting) return;   // 手快连点了两下：第一下正在准备，第二下不算（以前第二下会让框里的字留着不清）
      if (busy) { if (!twice) busy.ctl.abort(); return; }   // 第一下刚发出去、按钮才变成「停止」，连点的第二下落在上面：不是要停
      const t = input.value.trim(); if (!t) { toast('先在框里输入问题'); input.focus(); return; }
      typed = t;
      Promise.resolve(send(t)).then(() => { typed = null; }, () => { typed = null; });
    };
    input.oninput = typing;
    // 拼音选词的那下回车不能当成发送：旧版 Safari 里那一下 isComposing 已经是 false，只有 keyCode 还是 229，两个都要看
    input.onkeydown = e => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (busy || mine) { toast('上一个还在写。写完再发，或者先点停止'); return; }   // 字留着，也不能当成点了停止
      sendBtn.click();
    };
    // 快捷问题：空状态里的、⋯ 菜单里的、工作台输入框上面那两个，都走这里
    async function runQuick(k) {
      if (k === 'teacher') return send('老师刚才问了什么问题？请先用一句中文复述老师的问题（附英文原话），再给出答案和简单解释；如果老师是在让大家讨论或做练习，也说清楚要做什么。如果最近没有提问，就用三句话总结老师刚才讲了什么。', { recentOnly: true, label: '老师刚才问了什么？' });
      if (k === 'hard') return send('这份材料里最难懂的 3 个概念是什么？每个用大白话解释，再举一个例子。', { label: '解释最难的概念', read: true });
      if (k === 'page') {
        const p = getPage && await getPage();
        if (!p) return send('用要点总结这份笔记的核心内容（不超过 8 条）。', { label: '总结这份笔记', read: true });
        return send(`总结我正在看的课件《${p.name}》第 ${p.page} 页：讲了什么、关键词、可能怎么考。`, { label: `总结这一页（${p.name} 第 ${p.page} 页）`, read: true });
      }
      if (k === 'quiz') return send('根据材料出 3 道考试风格的题（选择或计算），答案和解析直接写在每道题下面。', { label: '考考我', read: true });
    }
    function wireQuick(root) {
      $$('[data-s]', root).forEach(b => { b.onclick = () => { if (busy || mine) return late(); send(b.dataset.s, { read: true, label: b.dataset.l || undefined }); }; });
      $$('[data-q]', root).forEach(b => { b.onclick = () => { if (busy || mine) return late(); runQuick(b.dataset.q); }; });
    }
    wireQuick(dock);

    if (session) takeFacts([session], note); else if (note) takeFacts([], note);
    if (drafts.get(key)) input.value = drafts.get(key);
    paint(); grow();
    loadFacts();
    // 翻原话：读一次这门课的录音（名字、每句的时间），旧回答里的出处才能校验、才点得动
    if (recall && recall.index) {
      const ids = [];
      store.chat.forEach(m => { if (m && m.cites) for (const n of Object.keys(m.cites)) ids.push(String(m.cites[n])); });
      Promise.resolve().then(() => recall.index(ids)).then(ix => { if (!ix || !ix.get) return; citeIdx = new Map([...ix, ...(citeIdx || [])]); if (!gone()) redress(); }).catch(() => {});
    }
    const learnStarts = () => {
      if (recall || !note || session || noteSessionIds(note).length !== 1) return;
      DB.get('sessions', noteSessionIds(note)[0]).then(s => { noteStarts(s); if (!gone()) redress(); }).catch(() => {});
    };
    learnStarts();
    // 打开时把聊天记录换成库里最新的（原因见 takeChat）
    const reload = () => DB.get(sn, store.id).then(cur => {
      if (gone() || busy || starting) return;
      if (cur && session) noteStarts(cur);
      const waiting = $('[data-else]', log);   // 刚才显示着「上一个问题还在回答」
      if ((!answering.has(key) && takeChat(cur)) || session || waiting) paint();
    }).catch(() => {});
    reload();
    // 同一份东西在别的聊天框里答完了（抽屉关了又开、离开又回来）：把库里最新的聊天记录读进来
    const onChat = e => {
      if (gone()) { document.removeEventListener('tkb-chat', onChat); return; }
      const d = e.detail || {};
      if (d.key !== key) return;
      if (d.facts) loadFacts();                // 转写变了（用录音补上了几句）：范围和说明里的句数跟着变
      else if (d.from !== log) reload();
    };
    document.addEventListener('tkb-chat', onChat);
    // ask(问题)：替用户发一个问题（必读资料）。上一个还在回答时不抢，说一声
    const askNow = a => {
      const o = typeof a === 'string' ? { text: a } : (a || {}), text = String(o.text || o.label || '').trim();
      if (!text) return false;
      if (busy || mine) { late(); return false; }
      Promise.resolve(send(text, { read: true, label: o.label && o.label !== text ? o.label : undefined })).catch(e => { toast('没能发出这个问题：' + ((e && e.message) || e) + '。再点一次试试。', 6000); });
      return true;
    };
    if (ask) askNow(ask);
    /* 工作台右栏在「问 AI」和「录音」之间切：聊天框只是藏起来，不重建。选好的范围、正在写的回答、看到哪里都还在。
       以前每次重建：范围悄悄变回「全部资料」，写了一半的回答也要等全部写完才看得到。
       away：藏之前记住看到哪里；back：露出来以后补上这期间变了的（录音开始 / 停了、多了几句、别处的新问答） */
    let keepTop = 0;
    const away = () => { keepTop = log.scrollTop; closeQuote(); };
    const back = () => {
      if (!inClass()) opt.win = 0;
      jump(keepTop);
      if (quote) showQuote(qbox);
      if (busy) { syncOpts(); paintBusy(); } else { paint(); reload(); }
      grow(); loadFacts(); learnStarts();
    };
    return { send, ask: askNow, busy: () => !!busy, away, back };
  }
  // 速览的分段（两段以上才算分过段）
  function chaptersOf(s) { const c = s && s.brief && Array.isArray(s.brief.chapters) ? s.brief.chapters.filter(x => x && typeof x.t === 'number' && x.title) : []; return c.length > 1 ? c : []; }
  const showQuote = box => { const t = (quote.t != null ? fmtTime(quote.t) + ' ' : '') + quote.text.replace(/\s+/g, ' '); box.hidden = false; $('span', box).textContent = t.length > 90 ? t.slice(0, 90) + '…' : t; };
  window.addEventListener('hashchange', () => { quote = null; });   // 换了页面，上一页选中的那段引用不再跟过去
  // t：从转写里选的那一句的录音时间（秒），没有就不传
  function setQuote(text, t) { quote = { text: String(text || ''), t: typeof t === 'number' && isFinite(t) ? t : null }; const q = $('#chat-quote'); if (q) showQuote(q); }
  return { mount, setQuote, fitTranscripts, peelNext, hideNext, CTX };
})();

/* 右侧抽屉（笔记页、录音回看页用）。返回 { close }。
   opts.session：问这段录音——标题换成「问这段录音」，宽屏时正文给抽屉让出位置（body.drawer-side），可以一边看转写一边问。
   opts.ask：打开后立刻替用户发出这个问题；抽屉已经开着、问的还是同一份东西时不重建，直接在现有聊天里发问。 */
let chatDrawerCur = null;   // 当前开着的抽屉：{ key, api, close }
let chatDrawerKept = null;  // 刚关掉、但里面的回答还没写完的那个抽屉：再打开同一份时接着用，不重建（重建会把正在回答的那一问弄丢）
function chatDrawer(opts) {
  opts = opts || {};
  let d = $('#drawer');
  const key = opts.session ? 's:' + opts.session.id : opts.note ? 'n:' + opts.note.id : opts.course ? 'c:' + opts.course.id : '';
  const was = chatDrawerCur;
  const kept = chatDrawerKept;
  if (!was && kept && kept.key === key && d && kept.body && kept.body.isConnected && d.contains(kept.body) && kept.api && kept.api.busy && kept.api.busy()) {
    chatDrawerKept = null;
    kept.reopen(document.activeElement);
    if (opts.ask) kept.api.ask(opts.ask);   // 还在回答：会提示「上一个问题还在回答」
    return { close: kept.close };
  }
  chatDrawerKept = null;
  // （不看有没有 open 这个类：它是下一帧才加上的，刚打开就连点两个问题时会被误判成「没开着」而重建一遍）
  if (opts.ask && was && was.key === key && was.api && was.api.ask && d && !d.hidden && $('#chat-log', d)) { was.api.ask(opts.ask); return { close: was.close }; }
  if (!d) { d = document.createElement('aside'); d.id = 'drawer'; d.className = 'drawer'; document.body.appendChild(d); }
  const side = !!opts.session;
  d.innerHTML = `<div class="drawer-head"><b>${side ? '问这段录音' : '问 AI'}</b><span class="grow"></span><span class="chat-tools"></span><button type="button" class="chat-tool" id="dr-x" title="关闭" aria-label="关闭"><svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg></button></div><div class="drawer-body"></div>`;
  d.setAttribute('role', 'complementary'); d.setAttribute('aria-label', side ? '问这段录音' : '问 AI');
  const me = { key, api: null, close: null, body: $('.drawer-body', d), opener: document.activeElement };
  const show = () => {
    d.hidden = false; requestAnimationFrame(() => { if (chatDrawerCur === me) d.classList.add('open'); });
    document.body.classList.toggle('drawer-side', side);
    chatDrawerCur = me;
  };
  // 只关自己开的这一个：别处留着的旧 close 不会把后来新开的抽屉关掉
  me.close = () => {
    if (chatDrawerCur !== me) return;
    chatDrawerCur = null;
    chatDrawerKept = me.api && me.api.busy && me.api.busy() ? me : null;
    d.classList.remove('open'); document.body.classList.remove('drawer-side');
    setTimeout(() => { if (!chatDrawerCur) d.hidden = true; }, 200);
    // 焦点还给打开抽屉的那个按钮（用键盘的人不用从页面头重新 Tab）
    const op = me.opener; me.opener = null;
    try { if (op && op.isConnected && op.focus && d.contains(document.activeElement)) op.focus({ preventScroll: true }); } catch (e) {}
  };
  me.reopen = opener => { me.opener = opener || null; show(); };
  show();
  $('#dr-x', d).onclick = me.close;

  try { me.api = Chat.mount($('.drawer-body', d), Object.assign({}, opts, { drawer: true, tools: $('.drawer-head .chat-tools', d) })); }
  catch (e) { me.close(); throw e; }   // 聊天框没装起来：别留一个空抽屉挡在那儿，也别让正文一直被挤窄
  if (!opts.ask) setTimeout(() => { if (chatDrawerCur === me) $('#chat-text', d)?.focus(); }, 250);   // 直接发问时不抢焦点（iPad 上会把键盘弹出来挡住回答）
  return { close: me.close };
}
// Esc 关抽屉（和弹窗、「更多」菜单一致）。弹窗或「更多」菜单开着、正在用输入法组字时不抢
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || !chatDrawerCur) return;
  const m = $('#modal'); if (m && !m.hidden) return;
  if (document.querySelector('details.more[open]')) return;
  e.preventDefault(); chatDrawerCur.close();
});
window.addEventListener('hashchange', () => { chatDrawerCur = null; chatDrawerKept = null; document.body.classList.remove('drawer-side'); const d = $('#drawer'); if (d) { d.classList.remove('open'); d.hidden = true; } });

/* ======================================================================
   手写识别（课后优化笔记的流程在 app.js 的 enhanceNote / regenNote）
   ====================================================================== */
const Recap = (() => {
  /* ---------- 手写识别 ----------
     旧做法：把最多 10 页塞进同一次请求 —— 图被挤小、模型在几张图之间来回对齐，
     越往后的页认得越差，而且一页失败全军覆没。
     现在改成一次一页，每页带自检：认得不干净就自动换模型 / 画得更大 /
     把一页切成上下两半分开认，几份结果里留最好的那份。 */
  const HW_MAX_PAGES = 14;
  /* 词组级的「没认出来」：只有这些字样时继续往下试 */
  const HW_EMPTY = /^(?:[（(\[【]?\s*(?:看不清|高亮|空白)\s*[）)\]】]?|[\s\-—–·.,，。、→*#])+$/;
  const hwPrompt = which => `这是一张 iPad 上 Apple Pencil 手写笔记的截图（${which}，已裁好，只剩笔迹）。请只转写手写的内容。
规则：
1. 按书写顺序逐行输出，保留原本的分行和缩进；两栏并排的字先左栏后右栏。
2. 圈、划、箭头、大括号用文字说清楚：「圈出：elasticity」「下划线：demand curve」「→ 考点」。
3. 公式写成普通文字：x^2、a/b、ΔQ/ΔP、MC=MR。
4. 中英文照抄，不要翻译、不要补全、不要总结，不要加标题或序号。
5. 认不出的单个字用「□」，整行认不出写「（看不清）」。宁可留空也不要编，图里没有的字一个都不许出现。
6. 只有荧光笔、没有写字的地方写「（高亮）」；图里没有任何笔迹就只输出「（空白）」。
只输出转写结果，不要任何前言和解释。`;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const isRateErr = e => !!e && (e.status === 429 || /429|resource_exhausted|rate limit/i.test(String(e.message || '')));
  /* 这页认得干不干净：「看不清/□」太多，或者写了厚厚一页却只认出几个字，都算不行 */
  function hwPoor(text, page) {
    if (!text || HW_EMPTY.test(text)) return true;
    const body = text.replace(/\s/g, '');
    const bad = (text.match(/看不清|□/g) || []).length;
    if (bad >= 4 || bad * 6 > body.length) return true;
    const strokes = (page.strokes || []).length;
    if (strokes >= 18 && body.length < strokes * 2) return true;
    return false;
  }
  /* 几次尝试里留最好的一份：字越多越好，「看不清/□」越多越扣分 */
  const hwScore = t => !t ? -1 : t.replace(/\s/g, '').length - (t.match(/看不清|□/g) || []).length * 6;

  async function handwriting(note, onProgress) {
    const s = Settings.load();
    if (!s.geminiKey) throw new Error('识别手写要用 Gemini（免费），先到「设置 → AI 和 API key」填 Gemini key');
    // 无限画布：按「板块」取图，每块单独认
    const pages = Board.sections(note).filter(x => (x.strokes || []).length).map((x, i) => ({ p: x, n: i + 1 }));
    if (!pages.length) return '';
    const use = pages.slice(0, HW_MAX_PAGES);

    // 手写识别比翻译难，用「聪明」那档模型，不是 fastest 那档
    const strong = s.geminiSmartModel || 'gemini-3.8-flash';
    const fast = s.geminiFastModel || 'gemini-3.1-flash-lite';

    /* 一页 → 一张 PNG：裁到笔迹范围再放大，字才够清楚 */
    function shot(page, w, bold, region) {
      const c = Board.inkImage(page, w, 4.2e6, bold, region);
      if (!c) return null;
      const data = Board.shoot(c, 'image/png').split(',')[1] || '';
      return data.length > 64 ? data : null;
    }
    async function one(data, which, model) {
      if (!data) throw new Error('这一页没有笔迹');
      const txt = await AI.gemini({
        model, temperature: .05, maxTokens: 2800,
        parts: [{ inlineData: { mimeType: 'image/png', data } }, { text: hwPrompt(which) }],
      });
      return String(txt || '').trim();
    }
    /* 整页写得密密麻麻认不干净时：切成上下两半（中间留一点重叠）分开认 */
    async function halves(page, model) {
      const b = Board.inkBox(page); if (!b) return '';
      const midY = (b.y0 + b.y1) / 2, ov = Math.max(30, (b.y1 - b.y0) * .06);
      const out = [];
      const parts = [
        [{ x0: b.x0, y0: b.y0, x1: b.x1, y1: midY + ov }, '上半部分'],
        [{ x0: b.x0, y0: midY - ov, x1: b.x1, y1: b.y1 }, '下半部分'],
      ];
      for (const [r, which] of parts) {
        const d = shot(page, 2000, 1.12, r); if (!d) continue;
        const t = await one(d, '同一页手写笔记的' + which, model);
        if (t && !HW_EMPTY.test(t)) out.push(t);
      }
      return out.join('\n\n');
    }

    const chunks = [], failed = [];
    let missRow = 0;
    for (let i = 0; i < use.length; i++) {
      const { p, n } = use[i];
      onProgress && onProgress(`正在识别手写 ${i + 1}/${use.length} 页…`);
      // 一页最多四次机会：强模型 → 换个模型再看一遍 → 画大一点、笔迹加粗 → 切成上下两半
      const tries = [
        () => one(shot(p, 2000, 1), '整页', strong),
        () => one(shot(p, 2000, 1), '整页', fast),
        () => one(shot(p, 2800, 1.18), '整页', strong),
        () => halves(p, strong),
      ];
      let best = '', bestScore = -1;
      for (const fn of tries) {
        let t = '';
        try { t = await fn(); }
        catch (e) {
          if (!isRateErr(e)) continue;
          await sleep(12000); // 撞到每分钟限额：等一下，把这次试完
          try { t = await fn(); } catch (e2) { continue; }
        }
        const sc = hwScore(t);
        if (sc > bestScore) { best = t; bestScore = sc; }
        if (!hwPoor(t, p)) break; // 这一页已经认干净，后面的机会留给别的页
      }
      if (best && !HW_EMPTY.test(best)) { chunks.push(`[第${n}页]\n${best}`); missRow = 0; }
      else if (!/^[（(\[【]?\s*空白\s*[）)\]】]?$/.test(best || '')) {
        failed.push(n);
        // 连着几页全认不出，多半是笔迹/拍照问题，别把免费次数烧完
        if (++missRow >= 3 && i < use.length - 1) { onProgress && onProgress('连着几页都没认出来，先停了'); break; }
      }
    }

    if (!chunks.length) throw new Error('手写没认出来（笔迹太淡或太乱），换清楚一点的一页再试');
    if (failed.length) toast(`第 ${failed.join('、')} 页没认出来，已经跳过`, 6000);
    return chunks.join('\n\n');
  }

  /* 只有手写、没有录音：识别手写，整理后并入笔记 */
  const HS = '<!-- 手写整理 开始 -->', HE = '<!-- 手写整理 结束 -->';
  async function handwritingMerge(note, course, onStatus) {
    if (!Board.hasInk(note)) throw new Error('画板上还没有手写');
    if (!Settings.load().geminiKey) throw new Error('识别手写要用 Gemini（免费），先去设置里填 Gemini key');
    const job = Jobs.start('hw:' + note.id, '识别手写：' + note.title);
    try {
    const inkPages = Board.sections(note).filter(x => (x.strokes || []).length).length;
    const total = Math.min(HW_MAX_PAGES, inkPages);
    job.phase('正在识别手写', 0, .55, { expectSec: Math.min(90, 6 + total * 4) });
    onStatus && onStatus('正在识别手写…');
    const hw = await handwriting(note, t => { job.sub(t); onStatus && onStatus(t); });
    if (!hw.trim()) throw new Error('没有识别出手写内容');
    let out = hw;
    if (AI.textAI().ready) {
      onStatus && onStatus('正在整理…');
      job.phase('正在整理手写笔记', .55, .97, { expectLen: 1500 });
      out = await AI.write('my_notes', { courseName: course ? course.name : '', title: note.title, markdown: (note.markdown || '').split(HS)[0], hw }, { onText: t => job.len(t.length), system: '你在帮英语不好的中国留学生整理他自己上课时的手写笔记。保留他写的内容和意思，只把顺序理清、错字改正、补上缺的英文术语。中文解释，术语写成 中文（English）。不要编他没写的东西。输出 Markdown 要点，不要标题。', user: `课程：${course ? course.name : ''}\n笔记：${note.title}\n\n<课件笔记（参考，用来对上术语）>\n${(note.markdown || '').split(HS)[0].slice(0, 20000)}\n</课件笔记>\n\n<手写识别结果>\n${hw}\n</手写识别结果>`, thinking: false, maxTokens: 4000, purpose: 'recap' });
    }
    // 识别 + 整理要好几分钟，这期间画板可能又存过、后台可能写了重点/测验、别的设备可能同步来了改动：
    // 先把画板上没存的改动存掉，再拿库里最新的那条，只换掉正文里「手写整理」那一段，别的字段不碰
    if (Board.current && Board.current.note && Board.current.note.id === note.id) await Board.current.flush();
    const merge = md => `${String(md || '').replace(new RegExp(HS + '[\\s\\S]*?' + HE + '\\n?'), '').trimEnd()}\n\n${HS}\n## 我的手写笔记\n${out.trim()}\n${HE}\n`;
    const cur = await DB.patch('notes', note.id, n => { n.markdown = merge(n.markdown); });
    if (!cur) throw new Error('这份笔记已经被删掉了，整理好的手写没有保存');
    note.markdown = cur.markdown; note.updatedAt = cur.updatedAt;
    } finally { job.done(); }
  }
  return { handwritingMerge, handwriting };
})();

/* ======================================================================
   课件全文翻译（DeepSeek，不开思考，按页分批）
   ====================================================================== */
const DocTr = (() => {
  const running = new Map();
  // 按页切成每段约 6000 字；first = 这一段第一页的页码（用来判断翻到哪了）
  function chunksOf(f) {
    const chunks = []; let cur = '', first = 0;
    for (const pg of splitPages(f.text || '')) {
      const block = `[第${pg.n}页]\n${pg.text}\n\n`;
      if (cur && cur.length + block.length > 6000) { chunks.push({ text: cur, first }); cur = ''; }
      if (!cur) first = pg.n;
      cur += block;
    }
    if (cur) chunks.push({ text: cur, first });
    return chunks;
  }
  /* 翻到第几段了：{ done, total }。译文是翻完一整段才存一次的，所以看译文里出现过的最大页码就知道。
     老数据没有 translationDone 标记也能判断；译文里完全没有页码标记的（很老的翻译）当成翻完了，不去动它。 */
  function progress(f) {
    const chunks = chunksOf(f), total = chunks.length;
    if (!f.translation) return { done: 0, total };
    if (f.translationDone) return { done: total, total };
    // 译文里每页是「## 第N页」这样的小标题（AI.DOC_TR_SYSTEM 要求的）；[第N页] 的写法也认
    const ns = [...String(f.translation).matchAll(/(?:^#{1,3}\s*|\[)第\s*(\d+)\s*页/gm)].map(m => Number(m[1]));
    if (!ns.length) return { done: total, total };
    const max = Math.max(...ns);
    // 译文里出现过某一段里的页码，就说明这一段（以及它前面的）已经存好了。
    // 用每段的第一页来比：空白页、只有版权行的页 AI 会略过不写标题，拿最后一页比会误判成没翻完、重翻一遍。
    let k = 0; while (k < total && chunks[k].first <= max) k++;
    return { done: k, total };
  }
  async function translate(f, onProgress) {
    if (running.has(f.id)) return running.get(f.id);
    const job = Jobs.start('tr:' + f.id, '翻译课件：' + f.name);
    const p = (async () => {
      const chunks = chunksOf(f).map(c => c.text);
      // 上次翻到一半（关了页面、断网）：从没翻的那一段接着来，已经翻好的不重翻、不重复花钱
      const start = progress(f).done;
      let done = start ? String(f.translation || '').trimEnd() + '\n\n' : '';
      // 只写翻译这一个字段：翻译要跑几分钟，这期间课件上可能写了手写、别的设备同步来了改动，不能整条盖回去
      const save = async fin => {
        const cur = await DB.patch('files', f.id, x => { x.translation = done; if (fin) x.translationDone = true; });
        if (!cur) throw new Error('这份课件已经被删掉了，翻译停了');
        f.translation = done; if (fin) f.translationDone = true; f.updatedAt = cur.updatedAt;
      };
      for (let i = start; i < chunks.length; i++) {
        job.phase(`正在翻译 第 ${i + 1} / ${chunks.length} 段`, i / chunks.length, (i + 1) / chunks.length, { expectLen: chunks[i].length * .8 });
        const piece = await AI.write('doc_translate', { text: chunks[i], before: done }, { system: AI.DOC_TR_SYSTEM, user: AI.docTranslatePrompt(chunks[i]), thinking: false, maxTokens: 8000, purpose: 'doctr', onText: t => { job.len(t.length); onProgress && onProgress(done + t, i + 1, chunks.length); } });
        done += piece.trim() + '\n\n';
        await save(false);
      }
      await save(true);
      return done;
    })().finally(() => job.done());
    running.set(f.id, p);
    try { return await p; } finally { running.delete(f.id); }
  }
  const estimate = f => { const chars = (f.text || '').length; return Math.max(0.01, (chars / 3.5 * 2 + chars * 0.9 * 8) / 1e6); };
  return { translate, estimate, running, progress };
})();

/* 课件逐页解析（上课工作台「对照」）：一段段生成，生成一段就存一段，中途关掉下次接着来 */
const DocEx = (() => {
  const running = new Map();
  async function explain(f, course, onProgress) {
    if (running.has(f.id)) return running.get(f.id);
    const job = Jobs.start('ex:' + f.id, '解析课件：' + f.name);
    const p = (async () => {
      const pages = splitPages(f.text);
      const have = trByPage(f.explain || '');
      const todo = pages.filter(pg => !have[pg.n]);
      const chunks = []; let cur = '';
      for (const pg of todo) { const block = `[第${pg.n}页]\n${pg.text}\n\n`; if (cur && cur.length + block.length > 6000) { chunks.push(cur); cur = ''; } cur += block; }
      if (cur) chunks.push(cur);
      let done = String(f.explain || '').trim();
      for (let i = 0; i < chunks.length; i++) {
        job.phase(`正在解析 第 ${i + 1} / ${chunks.length} 段`, i / chunks.length, (i + 1) / chunks.length, { expectLen: chunks[i].length * .9 });
        const piece = await AI.write('doc_explain', { text: chunks[i], courseName: course && course.name }, { system: AI.DOC_EX_SYSTEM, user: AI.docExplainPrompt(chunks[i], course && course.name), thinking: false, maxTokens: 8000, purpose: 'docex',
          onText: t => { job.len(t.length); onProgress && onProgress((done ? done + '\n\n' : '') + t); } });
        done = (done ? done + '\n\n' : '') + piece.trim();
        const full = await DB.get('files', f.id) || f; full.explain = done; await DB.put('files', full); f.explain = done;
      }
      const full = await DB.get('files', f.id) || f; full.explain = done; full.explainDone = true; await DB.put('files', full);
      f.explain = done; f.explainDone = true;
      return done;
    })().finally(() => job.done());
    running.set(f.id, p);
    try { return await p; } finally { running.delete(f.id); }
  }
  const estimate = f => { const chars = (f.text || '').length; return Math.max(0.01, (chars / 3.5 * 2 + chars * 1.2 * 8) / 1e6); };
  // 整份解析一遍大概多少钱（写给人看的）。用的是主力那一档；写出来的加上想的，约是课件字符数的一半
  const price = f => { const chars = (f.text || '').length; return AI.textAI().id === 'claude' ? '$' + Math.max(0.01, Claude.cost(Claude.modelOf('main'), { in: chars / 3.5, read: 0, write: 0, out: chars * .5 })).toFixed(2) : '¥' + (estimate(f) * 7.2).toFixed(2); };
  return { explain, estimate, price, running };
})();

/* PDF 一页：画布 + 透明文字层（可以选中文字复制 / 翻译） */
async function renderPdfPageInto(el, fileId, pageNum) {
  const release = Pdf.hold(fileId);   // 画这一页（含文字层）期间，这份课件不能被关掉
  try {
  const d = await Pdf.doc(fileId); const page = await d.getPage(pageNum);
  const cssW = el.clientWidth || 600, dpr = Math.min(2, devicePixelRatio || 1);
  const vp0 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: cssW / vp0.width });
  const c = await Pdf.render(fileId, pageNum, Math.min(2400, Math.round(cssW * dpr)));
  const canvas = document.createElement('canvas'); canvas.width = c.width; canvas.height = c.height; canvas.getContext('2d').drawImage(c, 0, 0);
  // 同一页重画时，旧的底图先把内存还掉（iOS Safari 不清宽高，删掉的 canvas 内存很久才回收）；标注层不动，下面会被放回去
  el.querySelectorAll('canvas:not(.docink)').forEach(x => { x.width = 0; x.height = 0; });
  el.innerHTML = ''; el.style.aspectRatio = 'auto'; el.appendChild(canvas);
  // 画上去之后把页码徽标补回来（清空 innerHTML 会把它一起删掉）
  const badge = document.createElement('span');
  badge.className = 'pnum'; badge.textContent = 'P' + pageNum;
  el.appendChild(badge);
  try {
    const tl = document.createElement('div'); tl.className = 'textLayer';
    tl.style.width = vp.width + 'px'; tl.style.height = vp.height + 'px'; tl.style.setProperty('--scale-factor', vp.scale);
    el.appendChild(tl);
    const tc = await page.getTextContent();
    const task = pdfjsLib.renderTextLayer({ textContentSource: tc, container: tl, viewport: vp, textDivs: [] });
    await (task.promise || task);
  } catch (e) { /* 没有文字层也能看 */ }
  } finally { release(); }
}

/* 把中文翻译按「## 第N页」拆开 */
/* 以前生成的解析是一整段不换行的文字：显示时按句子切成小段（每 2 句一段），新生成的本来就分好块了 */
function tidyEx(t) {
  t = String(t || '').trim();
  if (/\n/.test(t) || t.length < 120) return t;
  const ss = t.match(/[^。！？!?]+[。！？!?]+[」”）)]*|[^。！？!?]+$/g) || [t];
  const out = [];
  for (let i = 0; i < ss.length; i += 2) out.push(ss.slice(i, i + 2).join('').trim());
  return out.join('\n\n');
}
function trByPage(tr) {
  const out = {}; const re = /^#{1,3}\s*第\s*(\d+)\s*页\s*$/gm; let m, last = null;
  while ((m = re.exec(tr || ''))) { if (last) out[last.n] = tr.slice(last.end, m.index).trim(); last = { n: Number(m[1]), end: re.lastIndex }; }
  if (last) out[last.n] = tr.slice(last.end).trim();
  return out;
}
/* 笔记里引用了第 N 页的段落 */
function noteRefsByPage(markdown) {
  const out = {};
  (markdown || '').split('\n').forEach(line => {
    const t = line.trim(); if (!t || /^#/.test(t)) return;
    const re = /\[p\.?\s*(\d+)/g; let m;
    while ((m = re.exec(t))) { const n = Number(m[1]); (out[n] = out[n] || []).push(t.replace(/^[-*]\s*/, '')); }
  });
  return out;
}

/* 看课件：原文 / 对照（逐页，课件和中文一起滑）/ 中文 / 预习 */
/* ======================================================================
   课件标注：在 PDF 课件页上直接写字 / 划重点。笔迹存在课件记录里（f.ink），会跟着云同步
   iPad：Apple Pencil 写，手指照常滚动；Mac：打开「标注」后用鼠标写
   ====================================================================== */
const DocInk = (() => {
  const W = 1000;
  const pref = () => { try { return Object.assign({ tool: 'pen', color: Board.INK[2], size: 3 }, JSON.parse(localStorage.getItem('tingkeben.docink') || '{}')); } catch (e) { return { tool: 'pen', color: '#C0392B', size: 3 }; } };
  const savePref = p => { try { localStorage.setItem('tingkeben.docink', JSON.stringify(Object.assign(pref(), p))); } catch (e) {} };

  // 画板工具栏显示着的时候，课件跟它用同一个工具（不然点了橡皮，课件上还在写字）
  const liveBoard = () => { const b = window.TkBoard; return b && b.host.isConnected && b.host.getClientRects().length ? b : null; };
  const NO_INK = { select: '选择', hand: '手', text: '文字' };
  const passing = () => { const b = liveBoard(); return !!b && !!NO_INK[b.tool]; };
  window.TkInkPass = passing;   // 防误触那边要知道：这时候笔不是在写字，别拦它滚动和选字
  let hinted = 0;
  const hint = () => { if (Date.now() - hinted < 20000) return; hinted = Date.now(); toast(`现在是「${NO_INK[liveBoard().tool]}」工具，要在课件上写字先点工具栏的笔`, 3000); };

  // 一份课件一个控制器：管工具、撤销、保存
  function controller(f) {
    f.ink = f.ink || {};
    const P = pref(), undo = [], layers = new Map();
    let on = false, save = null, penDown = false;
    const tool = () => liveBoard() || P;
    const persist = () => { clearTimeout(save); save = setTimeout(async () => { const full = await DB.get('files', f.id); if (!full) return; full.ink = f.ink; await DB.put('files', full); }, 800); };
    const paint = (L) => {
      const ctx = L.c.getContext('2d'); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, L.c.width, L.c.height);
      const sc = L.c.width / W; (f.ink[L.p] || []).forEach(st => Board.drawStroke(ctx, st, sc));
    };
    function attach(pageEl, p) {
      // 同一页重新渲染时（换栏宽、重新打开）只把原来的手写层放回去，不重复绑定事件
      // 滚远时被 release 释放过的层也走这里：size() 会把宽高设回来、从 f.ink 重画
      if (pageEl._ink) { const L0 = pageEl._ink; if (!L0.c.isConnected) pageEl.appendChild(L0.c); layers.set(p, L0); size(L0); L0.c.style.pointerEvents = on ? 'auto' : ''; L0.el.classList.toggle('inking', on); return; }
      const c = document.createElement('canvas'); c.className = 'docink';
      pageEl.appendChild(c);
      const L = { el: pageEl, c, p }; layers.set(p, L); pageEl._ink = L;
      size(L);
      let cur = null;
      L.busy = () => !!cur;   // 笔 / 鼠标正按在这一页上（写到一半），这时不能释放这一页
      const pos = e => { const r = c.getBoundingClientRect(); const k = W / r.width; return [Math.round((e.clientX - r.left) * k * 10) / 10, Math.round((e.clientY - r.top) * k * 10) / 10, e.pointerType === 'pen' ? (e.pressure || .5) : .5]; };
      // Apple Pencil 不管开没开标注都能写（像在纸上一样）；鼠标要先打开「标注」；手指永远是滚动
      const allowed = e => e.pointerType === 'pen' ? true : e.pointerType === 'touch' ? false : on && e.button === 0;
      pageEl.addEventListener('touchstart', e => { if (!passing() && [...e.touches].some(t => t.touchType === 'stylus')) e.preventDefault(); }, { passive: false });
      pageEl.addEventListener('touchmove', e => { if (!passing() && [...e.touches].some(t => t.touchType === 'stylus')) e.preventDefault(); }, { passive: false });
      pageEl.addEventListener('pointerdown', e => {
        if (!allowed(e)) return;
        if (passing()) { hint(); return; }
        if (e.pointerType === 'pen') penDown = true;
        e.preventDefault(); try { pageEl.setPointerCapture(e.pointerId); } catch (err) {}
        const pt = pos(e);
        const T = tool();
        if (T.tool === 'er') { cur = { er: true, id: e.pointerId, removed: [] }; erase(L, pt, cur); return; }
        cur = { id: e.pointerId, s: { tool: T.tool, c: T.tool === 'hl' ? '#FFD400' : T.color, w: T.tool === 'hl' ? 22 : T.size, pts: [pt] } };
      });
      pageEl.addEventListener('pointermove', e => {
        if (!cur || e.pointerId !== cur.id) return;
        e.preventDefault();
        const co = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
        for (const ev of (co.length ? co : [e])) {
          const pt = pos(ev);
          if (cur.er) { erase(L, pt, cur); continue; }
          const pts = cur.s.pts, last = pts[pts.length - 1];
          if (Math.hypot(pt[0] - last[0], pt[1] - last[1]) < 1.2) continue;
          pts.push(pt);
          const ctx = c.getContext('2d'), sc = c.width / W;
          if (cur.s.tool === 'hl') { paint(L); Board.drawStroke(ctx, cur.s, sc); } else Board.drawStroke(ctx, { ...cur.s, pts: [last, pt] }, sc);
        }
      });
      const end = e => {
        if (e.pointerType === 'pen') penDown = false;
        if (!cur || e.pointerId !== cur.id) return;
        if (cur.er) { if (cur.removed.length) { undo.push({ p, er: cur.removed }); persist(); } }
        else { (f.ink[p] = f.ink[p] || []).push(cur.s); undo.push({ p, add: cur.s }); persist(); }
        cur = null;
      };
      pageEl.addEventListener('pointerup', end); pageEl.addEventListener('pointercancel', end);
      c.style.pointerEvents = on ? 'auto' : '';
    }
    function size(L) {
      const r = L.el.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1);
      if (!r.width) return;
      L.c.width = Math.round(r.width * dpr); L.c.height = Math.round(r.height * dpr);
      paint(L);
    }
    function erase(L, pt, cur) {
      const list = f.ink[L.p] || [], keep = [];
      let hit = false;
      for (const st of list) { if (st.pts.some(q => Math.hypot(q[0] - pt[0], q[1] - pt[1]) < 16 + st.w / 2)) { cur.removed.push(st); hit = true; } else keep.push(st); }
      if (hit) { f.ink[L.p] = keep; paint(L); }
    }
    return {
      attach, resize: () => layers.forEach(size),
      get on() { return on; },
      setOn(v) { on = v; if (v && passing()) liveBoard().set({ tool: 'pen' }); layers.forEach(L => { L.c.style.pointerEvents = v ? 'auto' : ''; L.el.classList.toggle('inking', v); }); },
      // 这一页滚得很远：把标注层的位图清掉还内存（笔迹数据还在 f.ink 里，回来时 attach 会重画）。正在写的那一页不放，返回 false
      release(pageEl) { const L = pageEl && pageEl._ink; if (!L) return true; if (L.busy && L.busy()) return false; if (layers.get(L.p) === L) layers.delete(L.p); L.c.width = 0; L.c.height = 0; return true; },
      tool,
      setTool(patch) { const b = liveBoard(); if (b) b.set(patch); else { Object.assign(P, patch); savePref(patch); } },
      undo() { const a = undo.pop(); if (!a) { toast('没有可以撤销的'); return; } if (a.add) f.ink[a.p] = (f.ink[a.p] || []).filter(x => x !== a.add); else (f.ink[a.p] = f.ink[a.p] || []).push(...a.er); const L = layers.get(a.p); if (L) paint(L); persist(); },
      clearPage(p) { const had = f.ink[p] || []; if (!had.length) return false; undo.push({ p, er: had }); f.ink[p] = []; const L = layers.get(p); if (L) paint(L); persist(); return true; },
      count: () => Object.values(f.ink).reduce((a, l) => a + l.length, 0),
    };
  }
  return { controller };
})();

function mountDocViewer(host, f, { onPage, note, course } = {}) {
  let mode = host._mode || 'orig';
  const ink = DocInk.controller(f);   // PDF 和 PPT / Word 的文字页都能写
  const modes = [['orig', '原文'], ['pair', '对照'], ['zh', '中文'], ['prep', '课前包']];
  const paint = async () => {
    host._mode = mode;
    host.innerHTML = `
      <div class="doc-tools noprint">
        <div class="seg">${modes.map(([k, l]) => `<button data-m="${k}" class="${mode === k ? 'on' : ''}">${l}</button>`).join('')}</div>
        <span class="grow hint" id="dv-page"></span>
        <button class="btn small" id="dv-ink" hidden title="在课件上直接写字、划重点（Apple Pencil 不用打开也能写）">✎ 标注</button>
        <button class="btn small ghost" id="dv-add" hidden>＋到画板</button>
      </div>
      <div class="doc-inkbar noprint" id="dv-inkbar" hidden>
        <div class="seg"><button data-it="pen">✎ 笔</button><button data-it="hl">▮ 荧光</button><button data-it="er">⌫ 橡皮</button></div>
        <div class="seg colors">${Board.INK.map(c => `<button data-ic="${c}" style="--sw:${c}" aria-label="颜色"></button>`).join('')}</div>
        <div class="seg"><button data-ia="undo" title="撤销">↶</button><button data-ia="clear" title="清掉这一页的标注">清本页</button></div>
        <span class="hint">${Device.touch ? '用 Apple Pencil 写，手指滚动' : '按住鼠标左键在课件上写'}</span>
      </div>
      <div class="doc-body" id="dv-body"></div>`;
    $$('[data-m]', host).forEach(b => b.onclick = () => { mode = b.dataset.m; paint(); });
    const body = $('#dv-body', host);
    const trNeeded = () => {
      body.innerHTML = `<div class="empty"><strong>还没翻译</strong>整份课件逐页翻成中文，术语保留英文。翻好之后「中文」和「对照」都能看。<div class="row" style="justify-content:center;margin-top:12px"><button class="btn primary" id="dv-tr">翻译整份课件</button></div></div>`;
      $('#dv-tr', body).onclick = () => run();
    };
    if (mode === 'prep') return Prep.mount(body, f, course);
    if (mode === 'zh') {
      if (!f.translation && !DocTr.running.has(f.id)) return trNeeded();
      // 翻到一半停下的：说清楚还没翻完，给一个接着翻的入口（以前看起来像翻完了）
      const pg = DocTr.running.has(f.id) ? null : DocTr.progress(f);
      const partial = pg && pg.done < pg.total ? `<div class="card pad" style="margin-bottom:10px"><b>还没翻完</b> <span class="hint">翻了 ${pg.done} / ${pg.total} 段，下面只是前面一部分</span> <button class="btn small primary" id="dv-tr-more" style="margin-left:8px">接着翻译</button></div>` : '';
      body.innerHTML = (DocTr.running.has(f.id) ? Jobs.slot('tr:' + f.id) : '') + partial + `<div class="md tr-text">${md(f.translation || '')}</div>`;
      const more = $('#dv-tr-more', body); if (more) more.onclick = () => run();
      if (DocTr.running.has(f.id)) DocTr.running.get(f.id).then(() => { if (host.isConnected && mode === 'zh') paint(); });
      return;
    }
    const pdf = isPdf(f);
    if (!pdf && typeof autoPdf === 'function') autoPdf(f);   // Mac 版：PPT / Word 在后台转成 PDF，转好后再打开就是原样
    let n;
    if (pdf) {
      try { n = await Pdf.count(f.id); } catch (e) {
        const m = String(e && e.message || e), nm = e && e.name || '';
        const why = nm === 'PasswordException' || /password/i.test(m) ? '这个 PDF 有密码，打不开。去掉密码后重新导入。'
          : nm === 'InvalidPDFException' || /invalid pdf/i.test(m) ? '这个 PDF 文件坏了或者没下载完整。删掉重新导入试试。'
          : /fetch|network|load failed|worker/i.test(m) ? '打开 PDF 要用的组件没加载出来（多半是网络问题）。连上网后点「重试」。'
          : /[\u4e00-\u9fff]/.test(m) ? m : '这份 PDF 打不开。';
        body.innerHTML = `<div class="empty"><strong>课件打不开</strong>${esc(why)}<div class="row" style="justify-content:center;margin-top:12px"><button class="btn" id="dv-retry">重试</button></div>${/[\u4e00-\u9fff]/.test(m) ? '' : `<details style="margin-top:10px"><summary class="hint">出错详情</summary><div class="hint">${esc(m)}</div></details>`}</div>`;
        $('#dv-retry', body).onclick = () => paint();
        return;
      }
    }
    const textPages = splitPages(f.text);
    if (!pdf) n = textPages.length ? Math.max(...textPages.map(p => p.n)) : 0;
    const tr = trByPage(f.translation), refs = noteRefsByPage(note && note.markdown);
    // 每页右下角标一个页码，和笔记里的 [p.N] 对得上
    const pageBox = p => pdf
      ? `<div class="pdfpage" data-p="${p}"><div class="ph">第 ${p} 页</div><span class="pnum">P${p}</span></div>`
      : `<div class="docpage" data-p="${p}"><div class="hint">第 ${p} 页</div><div class="doc-text">${esc((textPages.find(x => x.n === p) || {}).text || '')}</div><span class="pnum">P${p}</span></div>`;
    if (mode === 'pair') {
      // 对照：一页课件 → 这一页的中文解析 → 下一页课件 …（竖着往下滑，不再左右分栏）
      const ex = trByPage(f.explain), busy = DocEx.running.has(f.id);
      const exHas = Object.keys(ex).length;
      const head = busy ? Jobs.slot('ex:' + f.id)
        : !String(f.text || '').trim() ? `<div class="banner"><div class="grow">这份课件读不出文字（可能是扫描件），先在课程页用 Gemini 识别文字，才能逐页解析。</div></div>`
        : !f.explainDone ? `<div class="banner"><div class="grow">${exHas ? `已经解析了 ${exHas} 页，还有没解析完的。` : '每页课件下面会跟一段中文讲解，像老师边翻 PPT 边讲。'}<span class="hint"> 约 ${DocEx.price(f)}（不确定）</span></div><button class="btn small primary" id="dv-ex">${exHas ? '接着解析' : '逐页解析这份课件'}</button></div>` : '';
      body.innerHTML = head + Array.from({ length: n }, (_, i) => i + 1).map(p => `<div class="pair pair-v" data-p="${p}">${pageBox(p)}<div class="pair-ex">${ex[p] ? `<div class="pair-ex-h">第 ${p} 页 · 解析</div><div class="md">${md(tidyEx(ex[p]))}</div>` : busy ? '<div class="hint">解析中…</div>' : f.explainDone ? '<div class="hint">（这页没有内容）</div>' : ''}${refs[p] ? `<details class="pair-note"><summary class="hint">笔记里讲到这一页（${refs[p].length}）</summary>${refs[p].map(t => `<div class="md">${md(t)}</div>`).join('')}</details>` : ''}</div></div>`).join('');
      const eb = $('#dv-ex', body); if (eb) eb.onclick = () => runEx();
      if (busy) DocEx.running.get(f.id).then(() => { if (host.isConnected && mode === 'pair') paint(); }, () => { if (host.isConnected && mode === 'pair') paint(); });
    } else body.innerHTML = Array.from({ length: n }, (_, i) => i + 1).map(pageBox).join('') || '<div class="empty">没有文字</div>';
    if (pdf) {
      // 长课件一路滚下去，原来每页画好的画布都一直留着，iPad 上几十页后内存不够，就白页 / 整页重载。
      // 现在：离视口 800px 内才画；滚出上下 3 屏（至少 2400px）以外，就把这一页的画布内存还掉，回来时再画。
      // 释放的范围必须比开始画的范围大（下限 2400px > 800px），不然会「刚画完就释放、释放完又画」来回转。
      const far = new Set();   // 现在在「很远」那一圈外面的页
      const freePage = el => {
        if (el.dataset.st !== 'done' || !far.has(el)) return;
        const c = el.querySelector('canvas:not(.docink)');
        if (!c || !c.width || !c.height) return;
        if (ink && !ink.release(el)) return;   // 笔正按在这一页上（写到一半）：这次先不放
        // 先按原来的长宽比把页高锁住，清掉画布后这一页不会变矮，上面的页不跳、滚动位置不乱（重画时 renderPdfPageInto 会解开）
        el.style.aspectRatio = c.width + ' / ' + c.height;
        c.width = 0; c.height = 0;
        const tl = el.querySelector('.textLayer'); if (tl) tl.remove();
        delete el.dataset.st; io.observe(el);   // 标回「没画」，滚回来时重新画
      };
      const io = new IntersectionObserver(ents => ents.forEach(async en => {
        if (!en.isIntersecting) return; const el = en.target; io.unobserve(el);
        if (el.dataset.st) return;
        el.dataset.st = 'loading';
        try { await renderPdfPageInto(el, f.id, Number(el.dataset.p)); if (ink && el.isConnected) ink.attach(el, Number(el.dataset.p)); el.dataset.st = 'done'; freePage(el); } catch (e) { el.dataset.st = 'fail'; el.innerHTML = `<div class="ph">第 ${el.dataset.p} 页没加载出来 <button class="btn small" data-retry>重试</button></div>`; const rb = el.querySelector('[data-retry]'); if (rb) rb.onclick = ev => { ev.stopPropagation(); delete el.dataset.st; el.innerHTML = `<div class="ph">第 ${el.dataset.p} 页</div>`; io.observe(el); }; }
      }), { root: body, rootMargin: '800px' });
      const farIo = new IntersectionObserver(ents => {
        if (!body.isConnected) { farIo.disconnect(); io.disconnect(); return; }   // 换了模式 / 关掉了：不再管这批页
        ents.forEach(en => { if (en.isIntersecting) far.delete(en.target); else { far.add(en.target); freePage(en.target); } });
      }, { root: body, rootMargin: Math.max(2400, body.clientHeight * 3) + 'px 0px' });
      $$('.pdfpage', body).forEach(el => { io.observe(el); farIo.observe(el); });
    } else $$('.docpage', body).forEach(el => ink.attach(el, Number(el.dataset.p)));
    const sel = mode === 'pair' ? '.pair' : pdf ? '.pdfpage' : '.docpage';
    const cur = new IntersectionObserver(ents => ents.forEach(en => { if (en.isIntersecting && en.intersectionRatio > .3) { const p = Number(en.target.dataset.p); host.dataset.page = p; const pg = $('#dv-page', host); if (pg) pg.textContent = `${p}/${n}`; onPage && onPage(p); } }), { root: body, threshold: [.3] });
    $$(sel, body).forEach(el => cur.observe(el));
    host.dataset.page = 1; $('#dv-page', host).textContent = `1/${n}`;
    const goto = e => { if (!host.isConnected) { document.removeEventListener('tkb-goto-page', goto); return; } const el = $(`${sel}[data-p="${e.detail.page}"]`, body); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
    document.addEventListener('tkb-goto-page', goto);
    const add = $('#dv-add', host); add.hidden = !(host._onAddPage && pdf); add.onclick = () => host._onAddPage && host._onAddPage(f.id, Number(host.dataset.page || 1));
    if (ink) {
      const ib = $('#dv-ink', host), bar = $('#dv-inkbar', host);
      ib.hidden = false;
      const syncBar = () => {
        const T = ink.tool();
        ib.classList.toggle('on', ink.on); bar.hidden = !ink.on;
        $$('[data-it]', bar).forEach(b => b.classList.toggle('on', b.dataset.it === T.tool));
        $$('[data-ic]', bar).forEach(b => b.classList.toggle('on', b.dataset.ic === T.color));
      };
      ib.onclick = () => { ink.setOn(!ink.on); syncBar(); };
      const onTool = () => { if (!host.isConnected || !bar.isConnected) { window.removeEventListener('tk:tool', onTool); return; } syncBar(); };
      window.addEventListener('tk:tool', onTool);
      $$('[data-it]', bar).forEach(b => b.onclick = () => { const T = ink.tool(); ink.setTool({ tool: b.dataset.it === T.tool && b.dataset.it !== 'er' ? 'er' : b.dataset.it }); syncBar(); });
      $$('[data-ic]', bar).forEach(b => b.onclick = () => { ink.setTool({ color: b.dataset.ic, tool: ink.tool().tool === 'er' ? 'pen' : ink.tool().tool }); syncBar(); });
      $('[data-ia=undo]', bar).onclick = () => ink.undo();
      $('[data-ia=clear]', bar).onclick = () => { if (!ink.clearPage(Number(host.dataset.page || 1))) toast('这一页没有标注'); };
      ink.setOn(ink.on); syncBar();
      let rz; const ro = new ResizeObserver(() => { clearTimeout(rz); rz = setTimeout(() => { if (!body.isConnected) { ro.disconnect(); return; } ink.resize(); }, 150); }); ro.observe(body);
    }
  };
  const runEx = async () => {
    if (!AI.textAI().ready) { toast(AI.textAI().need); return; }
    if (await blockIfUnread([f.id])) return;
    const pr = DocEx.explain(f, course);
    paint();
    try { await pr; toast('解析完成：' + f.name); } catch (e) { toast(e.message, 6000); }
    if (host.isConnected && mode === 'pair') paint();
  };
  const run = async () => {
    if (!AI.textAI().ready) { toast(AI.textAI().need); return; }
    if (await blockIfUnread([f.id])) return;
    // 每来一个字就把全文重新渲染一遍的话，课件越长越卡：最多每 0.3 秒画一次，翻完后 paint() 会画最终版
    let lastPaint = 0;
    const pr = DocTr.translate(f, (t) => { const now = Date.now(); if (now - lastPaint < 300) return; lastPaint = now; const el = $('.tr-text', host); if (el && mode === 'zh') el.innerHTML = md(t); });
    paint();
    try { await pr; toast('翻译完成：' + f.name); } catch (e) { toast(e.message, 6000); }
    if (host.isConnected) paint();
  };
  paint();
  return { page: () => Number(host.dataset.page || 1) };
}

/* ======================================================================
   课前包：5 分钟预习卡 + 术语表（带发音）
   ====================================================================== */
const Prep = (() => {
  const running = new Map();
  function speak(text) {
    try {
      const u = new SpeechSynthesisUtterance(text); u.lang = 'en-GB'; u.rate = .9;
      const v = speechSynthesis.getVoices().find(v => /en-GB/i.test(v.lang)) || speechSynthesis.getVoices().find(v => /^en/i.test(v.lang)); if (v) u.voice = v;
      speechSynthesis.cancel(); speechSynthesis.speak(u);
    } catch (e) { toast('这个浏览器不支持朗读'); }
  }
  async function make(f, course, onText) {
    if (running.has(f.id)) return running.get(f.id);
    const job = Jobs.start('prep:' + f.id, '课前包：' + f.name);
    let first = true;
    const p = (async () => {
      const full = await DB.get('files', f.id);
      if (UNREAD.includes(full.status)) throw new Error(unreadMsg([full]));
      const pack = await AI.prepPack({ name: full.name, text: full.text || '', courseName: course && course.name, onText: t => { if (first) { first = false; job.phase('正在写预习卡和术语表', .08, .97, { expectLen: 4500 }); } job.len(t.length).sub(`已写 ${t.length} 字`); onText && onText(t); } });
      full.prep = pack; await DB.put('files', full); Object.assign(f, { prep: pack });
      return pack;
    })().finally(() => job.done());
    running.set(f.id, p);
    try { return await p; } finally { running.delete(f.id); }
  }
  function mount(el, f, course) {
    const pk = f.prep;
    if (!pk) {
      if (running.has(f.id)) { el.innerHTML = Jobs.slot('prep:' + f.id); running.get(f.id).then(() => el.isConnected && mount(el, f, course)).catch(() => el.isConnected && mount(el, f, course)); return; }
      el.innerHTML = `<div class="empty"><strong>还没有课前包</strong>上课前 5 分钟看一眼：这节讲什么、3 个关键概念、可能听不懂的地方，再加一份中英术语表（带例句和发音）。<div class="row" style="justify-content:center;margin-top:12px"><button class="btn primary" id="pp-go">${ICON.spark}生成课前包</button></div></div>`;
      $('#pp-go', el).onclick = async () => {
        if (!AI.textAI().ready) { toast(AI.textAI().need); return; }
        const pr = make(f, course);
        el.innerHTML = Jobs.slot('prep:' + f.id);
        try { await pr; } catch (e) { toast(e.message, 6000); }
        if (el.isConnected) mount(el, f, course);
      };
      return;
    }
    const v = pk.preview;
    const hard = f.hard;
    el.innerHTML = `
      <div class="prep">
        ${hard && hard.pages.length ? `<div class="prep-card hard-card">
          <div class="prep-k">先啃这几页 · 最难的 ${hard.pages.length} 页</div>
          <div class="hard-list">${hard.pages.map(p => `<div class="hard-item"><span class="hard-p">P${p.page}</span><div class="grow">${esc(p.why)}</div></div>`).join('')}</div>
          ${hard.overall ? `<div class="hint" style="margin-top:8px">${esc(hard.overall)}</div>` : ''}
        </div>` : `<div class="row" style="justify-content:flex-end"><button class="btn small ghost" id="pp-diff">${ICON.spark}标出最难读的 3 页</button></div>`}
        <div class="prep-card">
          <div class="prep-k">5 分钟预习</div>
          <p class="prep-sum">${esc(v.summary)}</p>
          <div class="prep-k">3 个关键概念</div>
          <ol class="prep-c">${v.concepts.map(c => `<li><b>${esc(c.term)}</b><span>${esc(c.why)}</span></li>`).join('')}</ol>
          ${v.hard.length ? `<div class="prep-k">上课可能听不懂的地方</div><ul class="prep-h">${v.hard.map(h => `<li>${esc(h)}</li>`).join('')}</ul>` : ''}
          ${v.listen.length ? `<div class="prep-k">注意听老师说这些</div><div class="prep-l">${v.listen.map(t => `<button class="chip" data-say="${esc(t)}">🔊 ${esc(t)}</button>`).join('')}</div>` : ''}
        </div>
        <div class="row" style="justify-content:space-between;margin:14px 0 6px"><b>术语表 · ${pk.terms.length} 个</b><a class="hint" href="#vocab~${f.courseId}" title="整理出来的术语先筛一遍：不会的才进生词本">去筛词 ›</a></div>
        <div class="row" style="justify-content:flex-end;margin:-6px 0 6px"><div class="row" style="gap:4px"><button class="btn small ghost" id="pp-copy">复制</button><button class="btn small ghost" id="pp-re">重新生成</button></div></div>
        <div class="terms">${pk.terms.map(t => `<div class="term"><div class="term-h"><button class="say" data-say="${esc(t.en)}" aria-label="朗读">🔊</button><b>${esc(t.en)}</b><span class="term-zh">${esc(t.zh)}</span></div>${t.explain ? `<div class="term-x">${esc(t.explain)}</div>` : ''}${t.example ? `<div class="term-e"><button class="say small" data-say="${esc(t.example)}" aria-label="朗读例句">🔊</button><span>${esc(t.example)}</span></div><div class="term-ez">${esc(t.example_zh)}</div>` : ''}</div>`).join('')}</div>
      </div>`;
    $$('[data-say]', el).forEach(b => b.onclick = () => speak(b.dataset.say));
    const pd = $('#pp-diff', el);
    if (pd) pd.onclick = async () => { pd.disabled = true; pd.textContent = '正在读…'; try { await Learn.diffFile(f, course && course.name); mount(el, f, course); } catch (e) { toast(e.message, 6000); pd.disabled = false; pd.textContent = '标出最难读的 3 页'; } };
    $('#pp-copy', el).onclick = async () => { try { await navigator.clipboard.writeText(pk.terms.map(t => `${t.en}\t${t.zh}\t${t.explain}`).join('\n')); toast('已复制（可以粘贴到 Excel / Anki）'); } catch (e) { toast('复制失败'); } };
    confirmClick($('#pp-re', el), '再点一次重新生成', async () => { f.prep = null; const full = await DB.get('files', f.id); full.prep = null; await DB.put('files', full); mount(el, f, course); $('#pp-go', el)?.click(); });
  }
  return { mount, make, speak, running };
})();

/* ======================================================================
   选中文字的小工具条：复制 / 翻译 / 问 AI（课件、笔记、字幕都能用）
   ====================================================================== */
const SelPop = (() => {
  let pop = null, text = '', at = null, hideT;   // at：从转写里选的，记下那一句的录音时间（秒）
  const ensure = () => {
    if (pop) return pop;
    pop = document.createElement('div'); pop.className = 'selpop'; pop.hidden = true;
    pop.innerHTML = `<div class="row" style="gap:2px"><button data-a="copy">复制</button><button data-a="tr">翻译</button><button data-a="ask">问 AI</button><button data-a="vocab">＋生词本</button><button data-a="say">🔊</button></div><div class="selpop-out" hidden></div>`;
    document.body.appendChild(pop);
    pop.addEventListener('pointerdown', e => e.preventDefault()); // 点按钮时不丢失选区
    $$('button', pop).forEach(b => b.onclick = () => act(b.dataset.a));
    return pop;
  };
  async function act(a) {
    const out = $('.selpop-out', pop);
    if (a === 'copy') { try { await navigator.clipboard.writeText(text); toast('已复制'); } catch (e) { document.execCommand('copy'); toast('已复制'); } hide(); return; }
    if (a === 'say') { Prep.speak(text); return; }
    if (a === 'ask') { hide(); document.dispatchEvent(new CustomEvent('tkb-ask', { detail: { text, t: at } })); return; }
    if (a === 'vocab') { addToVocab(text, out); return; }
    if (a === 'tr') {
      out.hidden = false; out.innerHTML = '<span class="spin"></span>';
      try {
        const zh = await quickTranslate(text);
        out.innerHTML = `<div>${esc(zh)}</div>`;
      } catch (e) { out.textContent = '翻译失败：' + e.message; }
    }
  }
  /* 选中的词 / 短语 → 生词本。课程按你现在所在的页面判断（课程页、笔记、工作台、复习都行） */
  async function courseHere() {
    const h = location.hash.slice(1);
    if (h.startsWith('course-')) return h.slice(7).split('~')[0];
    if (h.startsWith('vocab~')) return h.split('~')[1];
    const m = h.match(/^(?:note|desk|review)-([^~]+)/);
    if (m) { const n = await DB.get('notes', m[1]); return n && n.courseId; }
    return null;
  }
  async function addToVocab(t, out) {
    const en = String(t || '').replace(/\s+/g, ' ').trim().replace(/^[^A-Za-z]+|[^A-Za-z)]+$/g, '');
    if (!en || en.length > 60 || en.split(' ').length > 6) { toast('选一个词或者短语（6 个词以内）再加'); return; }
    if (!/[A-Za-z]/.test(en)) { toast('生词本只收英文词'); return; }
    const cid = await courseHere();
    if (!cid) { toast('先进入一门课的笔记或课件页面，再加生词'); return; }
    out.hidden = false; out.innerHTML = '<span class="spin"></span> 正在查意思…';
    let w = { en, from: '自己加的' };
    try {
      if (AI.textAI().ready) {
        const ctx = (() => { try { const r = window.getSelection().getRangeAt(0); return (r.startContainer.parentElement || {}).textContent || ''; } catch (e) { return ''; } })().slice(0, 400);
        const raw = await AI.write('word', { en, ctx }, { thinking: false, json: true, maxTokens: 400, purpose: 'chat',
          system: '你是英汉词典，给英语不好的中国商科留学生解释单词。只输出 JSON。',
          user: `词：${en}\n上下文：${ctx}\n输出 JSON：{"zh":"简短中文意思（按上下文）","explain":"一句中文解释","example":"一个简单英文例句","example_zh":"例句中文"}` });
        const j = AI.parseJSON(raw);
        w = Object.assign(w, { zh: String(j.zh || ''), explain: String(j.explain || ''), example: String(j.example || ''), example_zh: String(j.example_zh || '') });
      } else w.zh = await quickTranslate(en).catch(() => '');
    } catch (e) { try { w.zh = await quickTranslate(en); } catch (x) {} }
    await Learn.addWord(cid, w);
    out.innerHTML = `<div><b>${esc(en)}</b> ${esc(w.zh || '')}</div><div class="hint">已加入生词本</div>`;
    toast('已加入生词本：' + en, 1600);
  }
  async function quickTranslate(t) {
    // 短句先试免费模型池；不行再用 Chrome 内置翻译
    try {
      const r = await AI.translateBatch({ items: [{ id: 's0', en: t.slice(0, 1500) }], context: [], glossary: {}, courseName: '', vocab: [], lean: true });
      const zh = (r.items[0] || {}).zh; if (zh) return zh;
    } catch (e) {
      if (AI.translateProvider() !== 'pool' || (Settings.load().draftMode || 'free') !== 'free') throw e;
    }
    if ((Settings.load().draftMode || 'free') !== 'free') throw new Error('这次没有返回译文');
    const local = await AI.translateDraft({ text: t.slice(0, 1500), context: [], glossary: {}, courseName: '' }).catch(() => '');
    if (local) return local;
    throw new Error('免费翻译暂时都用不了');
  }
  /* 选区 → 屏幕坐标。
     一行和好几行的差别很大：getBoundingClientRect() 给的是「整块的外框」，
     多行选区时会顶到第一行的顶上，工具栏飞到很远的地方或者盖住第一行。
     所以这里按每一行的 clientRect 来算：
       · 上面放得下就浮在第一行上方；
       · 放不下（贴着屏幕顶、或者多行已经占满）就落到最后一行的下面。 */
  let range = null;
  function rects() {
    try { return [...range.getClientRects()].filter(r => (r.width || r.height) && r.bottom > -2000); } catch (e) { return []; }
  }
  function place() {
    if (!pop || pop.hidden || !range) return;
    const rs = rects(); if (!rs.length) return hide();
    const first = rs[0], last = rs[rs.length - 1];
    const top = Math.min(...rs.map(r => r.top)), bottom = Math.max(...rs.map(r => r.bottom));
    if (bottom < 0 || top > window.innerHeight) return hide(); // 整段已经滚出屏幕
    const w = pop.offsetWidth || 220, h = pop.offsetHeight || 40;
    // 横向跟第一行（或最后一行）的中点对齐，别用整块的宽度
    const below = matchMedia('(pointer: coarse)').matches; // 触屏上系统菜单在选区上方
    const anchor = !below && top - h - 10 >= 8 ? first : last;
    const cx = anchor.left + Math.min(anchor.width, 260) / 2;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, cx - w / 2));
    let y = below ? bottom + 14 : top - h - 10;
    if (below && y + h > window.innerHeight - 8) y = top - h - 10; // 下面放不下才放上面
    if (y < 8) y = bottom + 10;                       // 上面放不下就放下面
    if (y + h > window.innerHeight - 8) y = Math.max(8, window.innerHeight - h - 8);
    pop.style.left = Math.round(left) + 'px';
    pop.style.top = Math.round(y) + 'px';
  }
  function show() {
    const s = window.getSelection(); if (!s || s.isCollapsed) return hide();
    const t = String(s).trim(); if (t.length < 1 || t.length > 3000) return hide();
    const node = s.anchorNode && (s.anchorNode.nodeType === 1 ? s.anchorNode : s.anchorNode.parentElement);
    if (!node || !node.closest('.doc-body, .md, .captions')) return hide();
    if (node.closest('textarea, input, .chat-in')) return hide();
    const row = node.closest('.cap'), ts = row && $('.ts', row);
    text = t; at = ts ? Timeline.parse(ts.textContent) : null; ensure();
    range = s.getRangeAt(0).cloneRange();
    $('.selpop-out', pop).hidden = true;
    pop.hidden = false;
    place();
    // 工具栏尺寸要等它显示出来才知道（第一次可能是 0）
    if (!pop.offsetWidth) requestAnimationFrame(place);
  }
  function hide() { range = null; if (pop) pop.hidden = true; }
  document.addEventListener('selectionchange', () => { clearTimeout(hideT); hideT = setTimeout(() => { const s = window.getSelection(); if (!s || s.isCollapsed) hide(); }, 200); });
  ['mouseup', 'touchend', 'keyup'].forEach(ev => document.addEventListener(ev, e => { if (pop && pop.contains(e.target)) return; setTimeout(show, 30); }));
  /* 滚动时跟着选区走：原来的做法是一滚就把它收掉，多行段落滚一点就点不到了。
     现在重新量一次位置；只有整段滚出屏幕才收起。 */
  let raf = 0;
  const follow = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; place(); });
  };
  window.addEventListener('scroll', follow, true);
  window.addEventListener('resize', follow);
  return { hide };
})();
/* 没有工作台的页面：选中「问 AI」就打开右侧抽屉 */
document.addEventListener('tkb-ask', async e => {
  Chat.setQuote(e.detail.text, e.detail.t);
  if (document.body.classList.contains('desk-mode')) { const b = $('#dk-rtabs [data-r="chat"]'); if (b) { if (!b.classList.contains('on')) b.click(); setTimeout(() => $('#chat-text')?.focus(), 100); } return; }
  const h = location.hash.slice(1);
  if (h.startsWith('note-')) { const nid = h.slice(5).split('~')[0]; const note = (Board.current && Board.current.note && Board.current.note.id === nid) ? Board.current.note : await DB.get('notes', nid); if (note) chatDrawer({ note, course: await DB.get('courses', note.courseId) }); }
  else if (h.startsWith('session-') && $('#s-ask')) {
    // 录音回看页：就用这一页自己的「问这段录音」。抽屉开着时引用已经放进去了；没开就替学生点开（打开时会带上这段引用）
    const d = $('#drawer');
    if (!(d && !d.hidden && chatDrawerCur && $('#chat-quote', d))) $('#s-ask').click();
    setTimeout(() => $('#chat-text')?.focus(), 350);
  }
  else toast('打开一份笔记或上课工作台再问 AI');
});

/* ======================================================================
   截止日期（Moodle 时间线 + 手动添加），存在本机
   ====================================================================== */
const Deadlines = (() => {
  const KEY = 'tingkeben.deadlines';
  function load() {
    try {
      const d = JSON.parse(localStorage.getItem(KEY));
      if (Array.isArray(d?.items)) return d;
    } catch (e) {}
    return { items: [] };
  }
  function save(d) {
    try { localStorage.setItem(KEY, JSON.stringify(d)); return true; }
    catch (e) { toast('未能保存截止日期，请检查浏览器存储空间'); return false; }
  }
  function mark(id, done) {
    const d = load(), item = d.items.find(x => x.id === id);
    if (!item) return false;
    item.done = done;
    return save(d);
  }
  async function refresh(silent) {
    if (!Ext.version()) { if (!silent) toast('要先装「听课本助手」扩展，才能读 Moodle 的截止日期'); return false; }
    try {
      const ev = await Ext.call('listDeadlines', {}, 60000);
      const d = load();
      const manual = d.items.filter(x => x.manual);
      const doneIds = new Set(d.items.filter(x => x.done).map(x => x.id));
      d.items = [...manual, ...ev.map(e => ({ ...e, id: 'm' + e.id, done: doneIds.has('m' + e.id) }))]; d.at = Date.now(); if (!save(d)) return false;
      if (!silent) toast(`更新了 ${ev.length} 个截止日期`);
      return true;
    } catch (e) {
      if (!silent) toast(e.code === 'cmd' ? '扩展版本太旧，换成新版「听课本助手」再试' : (e.message || '读取失败'), 6000);
      return false;
    }
  }
  function upcoming(n = 6) { const now = Date.now() - 3600e3; return load().items.filter(x => x.due > now && !x.done).sort((a, b) => a.due - b.due).slice(0, n); }
  function left(t) {
    const h = (t - Date.now()) / 3600e3;
    if (h < 0) return '已过';
    if (h < 1) return `还剩 ${Math.max(1, Math.ceil(h * 60))} 分钟`;
    if (h < 24) return `还剩 ${Math.floor(h)} 小时`;
    return `还剩 ${Math.round(h / 24)} 天`;
  }
  function addModal(after) {
    modal(`<h2>添加截止日期</h2>
      <div class="field"><label for="dl-n">内容</label><input id="dl-n" type="text" placeholder="例如 Assignment 1 提交"></div>
      <div class="field"><label for="dl-c">课程</label><select id="dl-c"><option value="">不选</option>${State.courses.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('')}</select></div>
      <div class="field"><label for="dl-t">截止时间</label><input id="dl-t" type="datetime-local"></div>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="dl-go">添加</button></div>`, (box, close) => {
      $('#dl-go', box).onclick = () => {
        const name = $('#dl-n', box).value.trim(), t = new Date($('#dl-t', box).value).getTime();
        if (!name || !t) { toast('内容和时间都要填'); return; }
        if (t <= Date.now()) { toast('请选择将来的截止时间'); return; }
        const courseId = $('#dl-c', box).value;
        const course = State.courses.find(c => c.id === courseId);
        const d = load(); d.items.push({ id: DB.uid('d_'), name, courseId, course: course ? course.name : '', due: t, manual: true }); if (!save(d)) return;
        close(); after && after();
      };
    });
  }
  function remove(id) { const d = load(); d.items = d.items.filter(x => x.id !== id); save(d); }
  return { load, refresh, upcoming, left, addModal, remove, mark };
})();

/* ======================================================================
   上课工作台：左课件 · 中笔记/画板 · 右实时翻译/问 AI
   ====================================================================== */
/* 工作台布局偏好：Mac 和 iPad 分开记（iPad 默认：课件 + 画板，不开右栏） */
const DeskPref = {
  key: () => 'tingkeben.desk' + (Device.ipad ? '.ipad' : ''),
  defaults: () => Device.ipad ? { left: true, mid: true, right: false, rtab: 'chat', one: 'left', split: true, mtab: 'note', w: { left: 1, mid: 1, right: .8 }, rmin: false } : { left: true, mid: true, right: true, rtab: 'chat', one: 'mid', split: false, mtab: 'note', w: { left: 1, mid: 1.15, right: .85 }, rmin: false },
  // 只记在这次打开的内存里：退出听课本再打开，工作台回到默认的样子（不记上次停在哪）
  mem: null,
  get() { if (!this.mem) { this.mem = this.defaults(); try { localStorage.removeItem(this.key()); } catch (e) {} } return Object.assign(this.defaults(), this.mem); },
  set(p) { this.mem = Object.assign(this.get(), p); },
};

async function renderDesk(noteId) {
  if (location.hash.slice(1) !== 'desk-' + noteId) return; // 已经离开这页了
  const note = await DB.get('notes', noteId);
  if (!note) { Nav.replace('home'); return; }
  const course = await DB.get('courses', note.courseId);
  // 只放这份笔记选中的课件（以前一进工作台就把整门课的课件都列出来）；笔记还没选课件时才列整门课
  const own = new Set(note.sourceFileIds || []);
  const files = sortFiles((await DB.byIndex('files', 'courseId', note.courseId)).filter(f => own.size ? own.has(f.id) : (f.status === 'ready' || isPdf(f))));
  const notes = (await DB.byIndex('notes', 'courseId', note.courseId)).sort((a, b) => b.createdAt - a.createdAt);
  if (location.hash.slice(1) !== 'desk-' + noteId) return;
  const P = DeskPref.get();
  // 空白工作台（还没加课件）：左栏先空着，等你在下拉框里选一份再加进来
  let fileId = !own.size ? '' : note.deskFile && files.some(f => f.id === note.deskFile) ? note.deskFile : (note.sourceFileIds || []).find(id => files.some(f => f.id === id)) || (files[0] && files[0].id);
  let midTab = 'note', viewer = null;
  view.innerHTML = `
    <div class="desk">
      <div class="desk-top noprint">
        ${Nav.crumb('note-' + note.id, '笔记', 'btn small ghost', '←')}
        <select id="dk-note" class="dk-sel" title="切换笔记">${notes.map(n => `<option value="${n.id}" ${n.id === note.id ? 'selected' : ''}>${esc(n.title)}</option>`).join('')}<option value="__new">＋ 新建空白笔记</option></select><button class="btn small ghost" data-rename="note:${note.id}" title="重命名这份笔记">重命名</button>
        <span class="grow"></span>
        <div class="seg dk-toggles" role="group" aria-label="显示哪几栏">
          <button data-col="left">课件</button><button data-col="mid">笔记</button><button data-col="right">翻译 / AI</button>
        </div>
        <button class="btn small" id="dk-split" hidden title="竖屏时上面看课件、下面写笔记">上下分屏</button>
      </div>
      <div class="desk-cols" id="dk-cols">
        <section class="dcol" data-col="left">
          <div class="dhead"><select id="dk-file" class="dk-sel">${files.length && !fileId ? '<option value="" selected>还没加课件 · 选一份加进来</option>' : ''}${files.length ? files.map(f => `<option value="${f.id}" ${f.id === fileId ? 'selected' : ''}>${esc(weekOf(f).label)}${phaseOf(f) ? '·' + phaseOf(f) : ''} · ${esc(f.name)}</option>`).join('') : '<option value="">这门课还没有课件</option>'}<option value="__add">＋ 上传 / 管理课件…</option></select></div>
          <div class="dbody" id="dk-doc"></div>
        </section>
        <div class="dk-divider" id="dk-divider" hidden role="separator" aria-label="拖动调整上下高度"><span></span></div>
        <section class="dcol" data-col="mid">
          <div class="dhead tabs" id="dk-mtabs">${noteTabsHTML('note', note)}</div>
          <div class="dbody" id="dk-mid"></div>
        </section>
        <section class="dcol" data-col="right">
          <div class="dhead tabs" id="dk-rtabs"><button data-r="chat">问 AI</button><button data-r="live">录音 / 同传</button><span class="grow"></span><span class="chat-tools" id="dk-tools"></span><button class="dk-min" id="dk-rmin" title="收成一个圆按钮" aria-label="把 AI 栏收起来">—</button></div>
          <div class="dbody" id="dk-right"></div>
        </section>
      </div>
      <button class="dk-fab" id="dk-fab" aria-label="展开 AI 问答" aria-hidden="true" tabindex="-1" title="展开 AI 问答">AI</button>
    </div>`;

  // 栏的显示 / 隐藏
  // Mac 窄窗口：一次一栏。iPad 竖屏：上下分屏（上面课件、下面笔记/画板），也可以切成一次一栏
  const cols = $('#dk-cols');
  const ipadPortrait = () => Device.ipad && Device.portrait();
  const narrow = () => !Device.ipad && window.innerWidth < 900;
  const stacked = () => ipadPortrait() && DeskPref.get().split;
  const single = () => narrow() || (ipadPortrait() && !DeskPref.get().split);
  // AI 栏收起来时变成一个圆形按钮（不占栏位），点一下再弹回来
  const fabOn = () => { const p = DeskPref.get(); return !!p.rmin && !stacked() && !single() && p.right; };
  // 三栏都想开、宽度却放不下（窗口大约窄于 1220）：先只摆两栏，少摆的那一栏在上面的按钮里点一下就出来（three = 你自己点开过第三栏，之后不再替你收）。
  // 来上课的（右栏停在「录音 / 同传」，或者正在录）留课件和字幕，其他时候留课件和笔记。进来时定一次，中途换右栏的标签不会让栏跳来跳去
  const COLS = ['left', 'mid', 'right'], spare = State.live || P.rtab === 'live' ? 'mid' : 'right';
  const folded = k => { const p = DeskPref.get(); return k === spare && !p.three && !p.rmin && !stacked() && !single() && COLS.every(x => p[x]) && cols.clientWidth < 1200; };
  // 每栏最窄多少：再窄工具条和按钮就要竖着折行了。实在摆不下（自己开了三栏的小窗口）才退回更窄的一档
  const minW = k => {
    const MIN = { left: 250, mid: 400, right: 300 }, vis = COLS.filter(x => !$(`.dcol[data-col=${x}]`, cols).hidden);
    return vis.reduce((n, x) => n + MIN[x], 12 * (vis.length - 1)) <= cols.clientWidth ? MIN[k] : k === 'right' ? 260 : 200;
  };
  // 只按当前偏好重算各栏宽度（拖动时用，不重建分隔条）
  const layoutTpl = () => {
    const p = DeskPref.get();
    const vis = $$('.dcol', cols).filter(c => !c.hidden).map(c => c.dataset.col);
    // 只剩一栏（手机 / iPad 窄分屏）：占满。记下来的宽度比例小于 1 时（比如 0.85fr）一栏填不满，右边会白白空着一条
    if (vis.length === 1) { cols.style.gridTemplateColumns = '1fr'; return; }
    const tpl = [];
    vis.forEach((k, i) => {
      if (i) tpl.push('12px');
      tpl.push(`minmax(${minW(k)}px,${(p.w && p.w[k]) || 1}fr)`);
    });
    cols.style.gridTemplateColumns = tpl.join(' ') || '1fr';
  };
  const applyCols = () => {
    const p = DeskPref.get();
    $$('.dk-gut', cols).forEach(g => g.remove());
    cols.classList.toggle('stacked', stacked());
    const rcol = $('.dcol[data-col=right]', cols), wasHidden = rcol.hidden;
    if (stacked()) {
      $$('.dcol', cols).forEach(c => { c.hidden = c.dataset.col === 'right' ? true : false; });
      cols.style.gridTemplateColumns = '1fr';
      cols.style.gridTemplateRows = `minmax(0,${p.splitRatio || 0.42}fr) auto minmax(0,${1 - (p.splitRatio || 0.42)}fr)`;
    } else {
      cols.style.gridTemplateRows = '';
      $$('.dcol', cols).forEach(c => { const k = c.dataset.col; c.hidden = single() ? p.one !== k : !p[k] || folded(k); });
      rcol.classList.remove('mini');
      // 收成圆按钮：右栏整个从排版里拿掉，把宽度让给课件和笔记
      if (fabOn()) rcol.hidden = true;
      const vis = $$('.dcol', cols).filter(c => !c.hidden).map(c => c.dataset.col);
      $$('.dk-gut', cols).forEach(g => g.remove());
      vis.forEach((k, i) => { if (i) { const g = document.createElement('div'); g.className = 'dk-gut'; g.dataset.a = vis[i - 1]; g.dataset.b = k; g.setAttribute('role', 'separator'); g.title = '拖动调整宽度（双击恢复默认）'; $(`.dcol[data-col=${k}]`, cols).before(g); } });
      layoutTpl();
      $$('.dk-gut', cols).forEach(g => bindGut(g));
    }
    $$('.dk-toggles button[data-col]').forEach(b => b.classList.toggle('on', stacked() ? b.dataset.col !== 'right' : single() ? p.one === b.dataset.col : p[b.dataset.col] && !folded(b.dataset.col)));
    const sp = $('#dk-split'); if (sp) { sp.hidden = !ipadPortrait(); sp.classList.toggle('on', !!p.split); }
    const dv = $('#dk-divider'); if (dv) dv.hidden = !stacked();
    const fab = $('#dk-fab');
    if (fab) {
      const on = fabOn();
      fab.classList.toggle('on', on);
      fab.setAttribute('aria-hidden', on ? 'false' : 'true');
      fab.tabIndex = on ? 0 : -1;
    }
    // 刚出现的栏轻轻滑进来（收起 AI 栏再展开、切分屏时都能看到）
    const nowVis = $$('.dcol', cols).filter(c => !c.hidden).map(c => c.dataset.col).join(',');
    if (prevVis) for (const c of $$('.dcol', cols)) {
      if (!c.hidden && !prevVis.split(',').includes(c.dataset.col)) {
        c.classList.remove('dk-enter'); void c.offsetWidth; c.classList.add('dk-enter');
        setTimeout(() => c.classList.remove('dk-enter'), 340);
      }
    }
    if (wasHidden !== rcol.hidden) {
      const caps = $('#captions', rcol);
      if (!rcol.hidden && caps?._live) liveUI.queue(caps);
      $('#l-clock', rcol)?._syncClock?.();
    }
    prevVis = nowVis;
  };
  let prevVis = '';
  // 拖动分隔条：左右两栏按比例分宽度，记在本机（Mac 和 iPad 各记各的）
  function bindGut(g) {
    g.onpointerdown = e => {
      e.preventDefault(); try { g.setPointerCapture(e.pointerId); } catch (err) {}
      const A = $(`.dcol[data-col=${g.dataset.a}]`, cols), B = $(`.dcol[data-col=${g.dataset.b}]`, cols);
      const wa = A.getBoundingClientRect().width, wb = B.getBoundingClientRect().width, x0 = e.clientX;
      const p = DeskPref.get(), w = Object.assign({}, p.w), fa = w[g.dataset.a] || 1, fb = w[g.dataset.b] || 1, tot = fa + fb;
      const min = minW;
      g.classList.add('drag'); document.body.classList.add('dk-dragging');
      const move = ev => {
        let na = wa + (ev.clientX - x0); na = Math.max(min(g.dataset.a), Math.min(wa + wb - min(g.dataset.b), na));
        w[g.dataset.a] = Math.round(tot * na / (wa + wb) * 100) / 100; w[g.dataset.b] = Math.round((tot - w[g.dataset.a]) * 100) / 100;
        DeskPref.set({ w }); layoutTpl();
      };
      const up = () => { g.classList.remove('drag'); document.body.classList.remove('dk-dragging'); g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up); };
      g.addEventListener('pointermove', move); g.addEventListener('pointerup', up); g.addEventListener('pointercancel', up);
    };
    g.ondblclick = () => { const p = DeskPref.get(); DeskPref.set({ w: Object.assign({}, p.w, DeskPref.defaults().w) }); applyCols(); };
  }
  // AI 栏收成一个圆按钮 / 再弹回来
  const setRmin = v => { DeskPref.set(v ? { rmin: true } : { rmin: false, three: true }); applyCols(); };
  $('#dk-rmin').onclick = () => setRmin(true);
  const fabBtn = $('#dk-fab'); if (fabBtn) fabBtn.onclick = () => setRmin(false);
  $$('.dk-toggles button[data-col]').forEach(b => b.onclick = () => {
    const k = b.dataset.col, p = DeskPref.get();
    if (stacked()) DeskPref.set({ split: false, one: k });
    else if (single()) DeskPref.set({ one: k });
    else if (folded(k)) DeskPref.set({ three: true });
    else if (k === 'right' && p.right && p.rmin) DeskPref.set({ rmin: false, three: true });
    else { const next = !p[k]; if (!next && COLS.filter(x => p[x]).length <= 1) return; DeskPref.set({ [k]: next, three: next }); }
    applyCols();
  });
  const spb = $('#dk-split'); if (spb) spb.onclick = () => { DeskPref.set({ split: !DeskPref.get().split }); applyCols(); };
  // 上下分屏中间的拖动条：手指或笔拖动调整课件和笔记的高度
  const dv = $('#dk-divider');
  if (dv) dv.addEventListener('pointerdown', e => {
    e.preventDefault(); try { dv.setPointerCapture(e.pointerId); } catch (err) {}
    const r = cols.getBoundingClientRect();
    const move = ev => { const ratio = Math.min(0.75, Math.max(0.2, (ev.clientY - r.top) / r.height)); DeskPref.set({ splitRatio: Math.round(ratio * 100) / 100 }); applyCols(); };
    const up = () => { dv.removeEventListener('pointermove', move); dv.removeEventListener('pointerup', up); dv.removeEventListener('pointercancel', up); };
    dv.addEventListener('pointermove', move); dv.addEventListener('pointerup', up); dv.addEventListener('pointercancel', up);
  });
  applyCols();
  const onResize = () => { if (!cols.isConnected) { window.removeEventListener('resize', onResize); return; } applyCols(); };
  window.addEventListener('resize', onResize);

  $('#dk-note').onchange = async e => {
    if (e.target.value === '__new') {
      const n = { id: DB.uid('n_'), courseId: note.courseId, createdAt: Date.now(), title: `${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} 课堂笔记`, markdown: '', status: 'done', sourceFileIds: fileId ? [fileId] : [], model: '' };
      await DB.put('notes', n); Nav.replace('desk-' + n.id);
    } else Nav.replace('desk-' + e.target.value);
  };

  // 中栏标签旁那一个「AI 笔记」按钮：跟着左栏选中的课件变（新增 / 优化 / 用录音生成）
  const aiSlot = () => mountAiNoteBtn($('#ai-note-slot'), note, course, files.some(f => f.id === fileId) ? fileId : '', files, () => { if (location.hash.slice(1) === 'desk-' + note.id) renderDesk(note.id); });
  // 左栏：课件
  const left = $('#dk-doc');
  let deskLock = () => {};
  const showDoc = async () => {
    const f = files.find(x => x.id === fileId);
    aiSlot();
    if (!f) { left.innerHTML = files.length ? '<div class="empty"><strong>这份笔记还没加课件</strong>可以先录音、手写。课件到了在上面下拉框选一份，就会加进这份笔记，之后能和录音一起生成笔记。</div>' : '<div class="empty">这门课还没有课件。可以先录音、手写；课件以后在上面「＋ 上传 / 管理课件」加。</div>'; return; }
    const full = await DB.get('files', f.id);
    // 「＋到画板」：在笔记画布里给这一页开一块（已经有就直接跳过去），去中间写
    // （以前写进了旧的 board.pages，换成无限画布后那里已经不显示了，点了没反应）
    left._onAddPage = async (fid, page) => {
      if (folded('mid')) { DeskPref.set({ three: true }); applyCols(); }   // 笔记栏因为地方不够收着：要往里写了，先摆出来
      // 只在画板开着的正是这份笔记时先存一下（画板卸掉后 Board.current 会是 null）；flush 也会把库里最新的其他字段拷回 note，下面整条写回时不会盖掉
      if (Board.current && Board.current.note && Board.current.note.id === note.id) await Board.current.flush();
      const wd = Board.world(note);
      if (multi()) {
        // 多份课件：只在这份课件自己的块里找 / 开块；编号整份笔记不撞号，页码另记
        let i = wd.blocks.findIndex(b => b.f === fid && Board.pgOf(b) === page);
        if (i < 0) {
          let last = -1; wd.blocks.forEach((b, k) => { if (b.f === fid && (Board.pgOf(b) || 0) < page) last = k; });
          if (last < 0) last = wd.blocks.findIndex(b => b.f === fid) - 1;
          i = last < -1 ? wd.blocks.length : last + 1;
          const maxP = wd.blocks.reduce((m, b) => Math.max(m, Number(b.p) || 0), 0);
          wd.blocks.splice(i, 0, { p: maxP + 1, pg: page, f: fid, y: i < wd.blocks.length ? wd.blocks[i].y : (wd.h || 0), text: '' });
          await DB.put('notes', note);
          toast(`第 ${page} 页已经在笔记里开了一块，直接写`);
        }
        showMid('note');
        setTimeout(() => Board.current && Board.current.gotoPage(page), 80);
        return;
      }
      let i = wd.blocks.findIndex(b => b.p === page);
      if (i < 0) {
        // 放在「页码比它小的最后一块」后面，保持跟课件顺序一致
        let last = -1; wd.blocks.forEach((b, k) => { if (b.p < page) last = k; });
        i = last + 1;
        if (wd.blocks.length === 1 && !String(wd.blocks[0].text || '').trim() && !wd.strokes.length) { wd.blocks = []; i = 0; }
        wd.blocks.splice(i, 0, { p: page, y: i < wd.blocks.length ? wd.blocks[i].y : (wd.h || 0), text: '' });
        await DB.put('notes', note);
        toast(`第 ${page} 页已经在笔记里开了一块，直接写`);
      }
      showMid('note');
      setTimeout(() => Board.current && Board.current.gotoPage(page), 80);
    };
    let lockBoard = 0;
    viewer = mountDocViewer(left, full, { note, course });   // 不自动联动，页码自己看
    deskLock = ms => { lockBoard = Date.now() + ms; };
  };
  $('#dk-file').onchange = async e => { if (e.target.value === '__add') { e.target.value = fileId || ''; noteFilesModal(note, course, () => renderDesk(note.id)); return; } if (!e.target.value) { e.target.value = fileId || ''; return; } if (Board.current && Board.current.note && Board.current.note.id === note.id) await Board.current.flush(); fileId = e.target.value; note.deskFile = fileId; pinAiFiles(note); if (!(note.sourceFileIds || []).includes(fileId)) note.sourceFileIds = [...(note.sourceFileIds || []), fileId]; await DB.put('notes', note); showDoc(); if (midTab === 'note' && multi()) showMid('note'); };
  // 这份笔记有好几份课件：中间的笔记只显示左边选中那份课件的部分
  const multi = () => (note.sourceFileIds || []).filter(id => files.some(f => f.id === id)).length > 1;
  showDoc();

  // 中栏：笔记和学习工具
  const mid = $('#dk-mid');
  const showMid = (tab, opt = {}) => {
    midTab = tab; DeskPref.set({ mtab: tab });
    $('#dk-mtabs').innerHTML = `<div class="dk-tablist">${noteTabsHTML(tab, note, true)}</div><span id="ai-note-slot" class="dk-enhance"></span>`;
    $$('#dk-mtabs [data-ntab]').forEach(b => b.onclick = () => showMid(b.dataset.ntab));
    aiSlot();
    mid.className = 'dbody';
    // 「笔记」就是白板：课件顺序的文字 + 手写，和笔记页里是同一个东西
    if (tab === 'note') {
      mid.className = 'dbody flush';
      // 画布挪到哪一块，左边课件跟到那一页（双向联动，和笔记页一样）
      if (multi() && Board.assignFiles(note, files.filter(f => (note.sourceFileIds || []).includes(f.id)))) DB.put('notes', note);
      return Board.mount(mid, note, { course, fileId: multi() ? fileId : null, onPageJump: p => document.dispatchEvent(new CustomEvent('tkb-goto-page', { detail: { page: p } })) });
    }
    if (tab === 'vocab') return Learn.deskWords(mid, note, course);
    mountNoteTool(tab, note, course, mid, { focus: opt.focus, toPoint: pid => showMid('points', { focus: pid }) });
  };
  showMid(['note', 'vocab', 'points', 'quiz', 'text'].includes(P.mtab) ? P.mtab : 'note');

  // 右栏：实时翻译 / 问 AI
  const right = $('#dk-right');
  right.innerHTML = '<div class="dk-pane"></div><div class="dk-pane" hidden></div>';
  const [chatPane, livePane] = right.children;
  let chatApi = null;
  const showRight = tab => {
    DeskPref.set({ rtab: tab });
    $$('#dk-rtabs [data-r]').forEach(b => b.classList.toggle('on', b.dataset.r === tab));
    const tools = $('#dk-tools'), chat = tab === 'chat', was = !chatPane.hidden;
    if (!chat && was && chatApi) chatApi.away();
    tools.hidden = chatPane.hidden = !chat; livePane.hidden = chat;   // 「新对话」「⋯」是问 AI 的，换到录音那一栏就收起来
    if (chat) {
      livePane.innerHTML = '';
      if (chatApi) { if (!was) chatApi.back(); return; }   // 聊天框只装一次，切走是藏起来（见 Chat.mount 末尾的 away / back）
      chatApi = Chat.mount(chatPane, { note, course, compact: true, tools, scope: '这份笔记、左边的课件（含你正在看的那一页）、这节课的录音，正在录的也算。', getLive: () => liveFor(course), getFileIds: () => fileId ? [fileId] : [],
        getPage: async () => { const f = files.find(x => x.id === fileId); if (!f || !viewer) return null; const p = viewer.page(); const full = await DB.get('files', f.id); return { fileId, name: f.name, page: p, text: (splitPages(full.text).find(x => x.n === p) || {}).text || '' }; } });
    } else deskLive(note, course, livePane);
  };
  $$('#dk-rtabs [data-r]').forEach(b => b.onclick = () => showRight(b.dataset.r));
  showRight(P.rtab || 'chat');
}

/* 正在录的这段，算不算这门课的？工作台右栏（字幕）和问 AI 用同一个判断。
   以前两处各写各的：在笔记 A 开录、切到同一门课的笔记 B，右栏照常出字幕，问 AI 却说「没在录音」；
   在「课堂录音」页录别的课时，问 AI 又会把那门课的转写当成这份笔记的。 */
function liveFor(course) {
  const l = State.live;
  if (!l) return null;
  return !l.course || !course || l.course.id === course.id ? l : null;
}
/* 再点开始时，是接着上一段录，还是新开一段：
   只有上一段是刚录的（3 小时以内：课间休息、误点了停止、页面被刷新）才接着录；
   隔了一天 / 一周的下一节课，新开一段。导入的文稿不接。
   以前不管隔多久都接在最近那段后面，几周的课挤成一条越来越长的录音，标题和日期还是第一周的。 */
const RESUME_WITHIN = 3 * 3600 * 1000;
async function resumable(list) {
  const r = list[list.length - 1];
  if (!r || r.imported || r.source === 'import') return null;
  // 在其他设备上只有转写，或保存音频开关变了，单独开一段，避免文字时间轴和回放错位。
  if (!!r.hasAudio !== !!Settings.load().saveAudio) return null;
  if (r.hasAudio && !await DB.count('audio', 'sessionId', r.id)) return null;
  const lastStart = Math.max(r.startedAt || 0, ...(r.resumedAt || []));
  // endedAt 只在正常点了停止时才写；比最后一次开始还早，说明后来又接着录过、没正常收尾（刷新 / 闪退），不能信它
  const end = r.endedAt && r.endedAt >= lastStart ? r.endedAt : Math.max(lastStart, (r.startedAt || 0) + (r.duration || 0) * 1000);
  return Date.now() - end < RESUME_WITHIN ? r : null;
}
/* 工作台右栏：实时转写翻译（和「课堂录音」页共用 liveUI） */
// 画板和撤销栈一直持有 note.board.world。绑定录音不能用读库快照替换画板、正文或问答。
async function linkDeskRecording(note, sid, ownerId = note.id) {
  const fresh = await DB.get('notes', ownerId);
  if (!fresh) throw Error('笔记已移除，无法关联录音');
  await linkSession(fresh, sid);
  if (note.id === ownerId) {
    note.sessionId = fresh.sessionId;
    note.sessionIds = fresh.sessionIds;
  }
  return fresh;
}
function deskLive(note, course, el) {
  const s = Settings.load();
  const sess = State.live;
  if (sess && sess.course && course && sess.course.id !== course.id) {
    el.innerHTML = `<div class="empty"><strong>正在录另一门课</strong>${esc(sess.course.name)}<div class="row" style="justify-content:center;margin-top:10px"><a class="btn" href="#live">去看</a></div></div>`; return;
  }
  if (!sess) {
    const enOnly = s.liveEnglishOnly !== false;
    el.innerHTML = `
      <div class="dk-rec">
        <button class="recbtn" id="dk-start" aria-label="开始录音"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="7"/></svg></button>
        <div><strong>开始录音</strong><div class="hint">${enOnly ? '录完后可以用原文整理笔记' : '实时转写英文 + 中文字幕'}<span id="dk-startmode"></span></div></div>
      </div>
      ${interpretationSetup('dk')}
      ${speechControls('dk', true)}
      ${audioSourcePickerHTML('dk-asrc')}
      ${!s.geminiKey ? '<div class="banner"><div class="grow">还没填 Gemini API key</div><a class="btn small primary" href="#settings~ai">去设置</a></div>' : ''}
      <div class="hint" style="margin-top:10px">开始录音后，这里会出现「重点」和「没听懂」两个按钮。老师讲到关键处点一下，课后会单独列出来。</div>
      <div id="dk-prev" class="dk-prev"></div>`;
    const redraw = () => {
      const mode = $('#dk-speech',el).value, terms = $('#dk-terms',el).value;
      deskLive(note,course,el);
      if ($('#dk-speech',el)) { $('#dk-speech',el).value = mode; $('#dk-terms',el).value = terms; }
    };
    bindInterpretation(el,'dk',redraw);
    bindAudioSourcePicker(el,'dk-asrc',redraw);
    (async () => {
      const list = await noteSessions(note);
      const host = $('#dk-prev', el); if (!host) return;
      const cont = await resumable(list);
      const sm = $('#dk-startmode', el); if (sm) sm.textContent = cont ? '；会接着刚才那段继续录' : list.length ? '；这是新的一段，之前的都留着' : '';
      host.innerHTML = list.length ? `<div class="hint" style="margin:14px 0 6px">${list.length > 1 ? `这份笔记录过 ${list.length} 段（都还在）。` : '这份笔记录过音。'}${cont ? '最近那段刚录不久，再点开始会<b>接着它继续录</b>：' : '再点开始会<b>新开一段</b>，问 AI 和整理笔记时每一段都会读：'}</div>${list.slice().reverse().map((x, i) => `<a class="dk-prev-item" href="#session-${x.id}"><span class="grow">第 ${list.length - i} 段 · ${fmtTime(x.duration)} · ${saidCount(x)} 句</span><span class="hint">${fmtDate(x.startedAt)}</span></a>`).join('')}` : '';
    })();
    const btn = $('#dk-start',el);
    bindRecordingStart(btn,async () => {
      // 刚录过（3 小时内）就接着那一段录，否则新开一段
      let resume = await resumable(await noteSessions(note));
      if (resume) {
        // 课后的「翻译成中文」/「用录音补上」可能还在往这段录音上写；接着录以后录音那边会把内存里的句子整组存回去，
        // 不先让它们停稳，刚翻好的中文、刚补回来的句子会被冲掉
        const rid = resume.id;
        const fixing = () => { try { return typeof Retranscribe !== 'undefined' && !!(Retranscribe.busy && Retranscribe.busy(rid)); } catch (e) { return false; } };
        let stoppedFix = false, stoppedTr = false;
        if (fixing()) {
          // 录音优先：老师已经开讲了，不能让学生干等补转（「全部补上」可以拖好几分钟）。把这一轮补转停掉——
          // 停下时正在补的那一处转写不改动，前面补好的都留着，下课后再点一次就行
          let ctl = null;
          try { ctl = typeof gapCtls !== 'undefined' ? gapCtls.get(rid) : null; } catch (e) {}
          if (ctl) { try { ctl.abort(); } catch (e) {} }
          for (let i = 0; i < 40 && fixing(); i++) await new Promise(r => setTimeout(r, 50));
          if (fixing()) { toast('刚才那段录音正在用录音补转，一时停不下来。去那段录音的页面点「正在重听… 点这里停止」，或者等它补完（一般一两分钟），再点开始。', 9000); return; }
          stoppedFix = true;
        }
        try { stoppedTr = typeof SessionTr !== 'undefined' && !!(await SessionTr.halt(rid, true)); } catch (e) {}
        if (stoppedFix || stoppedTr) {
          toast(stoppedFix && stoppedTr ? '刚才那段录音的补转和「翻译成中文」先停下了，已经补好、翻好的都留着。下课后在录音页再各点一次。'
            : stoppedFix ? '刚才那段录音没补完的那一处先停下了，已经补好的都留着。下课后在录音页再点一次。'
            : '刚才那段录音的「翻译成中文」先停下了，翻好的都留着。下课后在录音页再点一次接着翻。', 8000);
          resume = await resumable(await noteSessions(note));   // 重新读：要带上刚落库的那一批中文 / 刚补回来的句子
        }
      }
      if (!btn.isConnected) return;
      const live = new LiveSession({ course, resume, onUpdate: (segs, fromIndex) => liveUI.update(segs, fromIndex), onInterim: t => liveUI.interim(t), onStatus: st => liveUI.status(st), onError: (m, kind) => liveUI.error(m, kind), onLevel: r => liveUI.level(r), onQuiet: mins => liveUI.quiet(mins) });
      configureSpeech(live,'dk',el);
      live.focusFileId = note.deskFile || (note.sourceFileIds || [])[0];
      try { await live.start(); }
      catch (e) { live.capture?.stop(); throw e; }
      live.noteId = note.id;
      State.live = live;
      // 一开始录就把这段录音挂到笔记上。以前要等点「停止」才挂：上课中途 iPad 把页面刷新 / 闪退，
      // 已经录下的那半节课就成了没人认领的录音，回来问 AI、整理笔记都找不到它，再点开始还会另起一段。
      try { await linkDeskRecording(note, live.record.id); } catch (e) { toast('录音已开始，暂时未能关联笔记，停止时会重试'); }
      renderSide();
      if (btn.isConnected) deskLive(note,course,el);
      else toast('录音已开始，可从「课堂录音」查看和停止。');
    });
    return;
  }
  el.innerHTML = `
    <div class="dk-live-top">
      <button class="recbtn on small" id="dk-stop" aria-label="停止录音"><svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"/></svg></button>
      <div class="clock" id="l-clock">0:00</div><span class="pill" id="l-status">实时转写中</span><div class="level"><i id="l-level"></i></div>
      <span class="dk-live-acts"><button class="btn small" id="dk-mark">${ICON.star}重点</button><button class="btn small" id="dk-cf" title="记下这个位置。字幕下面会马上出刚才一两分钟的中文要点（要填 DeepSeek 或 Claude key），课后还能用中文重讲">${ICON.help}没听懂</button></span>
    </div>
    ${interpretationBar(sess)}
    <div class="hint mic-signal" role="status" id="l-signal" hidden></div>
    <div class="banner" id="l-err" hidden></div>
    <button type="button" class="btn small l-retryall" id="l-retryall" hidden></button>
    <div class="captions dk-caps" id="captions"></div>
    <div class="interim" id="interim"></div>
    <button class="btn small jump" id="l-jump" hidden>↓ 回到最新</button>
    <div class="catchup" id="l-catchup" hidden></div>`;
  const box = $('#captions', el);
  box.style.setProperty('--cap', Math.max(15, (s.captionSize || 20) - 3) + 'px'); $('#interim', el).style.setProperty('--cap', Math.max(15, (s.captionSize || 20) - 3) + 'px');
  $('#dk-mark', el).onclick = e => flashMark(e.currentTarget, sess.mark());
  $('#dk-cf', el).onclick = () => {
    const t = sess.confused();   // 先照旧把位置记下来（不靠网络）
    // 再看要不要在字幕下面出一张「老师刚才在讲什么」的中文小卡片（catchup.js），出不出都不影响上面记位置
    let card = false;
    try { card = typeof CatchUp !== 'undefined' && CatchUp.after(sess, t) === true; } catch (e) {}
    if (!card) toast('记下了 ' + fmtTime(t) + '，课后用中文重讲');   // 出了卡片就不弹提示条（会盖住卡片），「记下了」写在卡片标题里
  };
  liveUI.attach(box, sess);
  liveUI.status(sess.connectionStatus || 'connecting');
  try { if (typeof CatchUp !== 'undefined') CatchUp.mount(sess); } catch (e) {}
  const clock = $('#l-clock', el);
  let tick;
  clock._syncClock = () => {
    if (!clock.isConnected || State.live !== sess || document.hidden || clock.closest('[hidden]')) {
      clearInterval(tick); tick = null;
      return;
    }
    const time = fmtTime(sess.elapsed());
    if (clock.textContent !== time) clock.textContent = time;
    liveUI.signal(sess);
    if (!tick) tick = setInterval(clock._syncClock, 1000);
  };
  clock._syncClock();
  $('#dk-stop', el).onclick = async () => {
    const b = $('#dk-stop', el); b.disabled = true; $('#l-status', el).textContent = '正在收尾…';
    let rec = sess.record;
    try { rec = await sess.stop(); } catch (e) { sess.saveError = sess.saveError || e; }
    State.live = null; clearInterval(tick);
    // 录音期间同步被放慢了：停了就 2 秒后补一次，转写尽快上云
    if (typeof Sync !== 'undefined') try { Sync.schedule(2000); } catch (e) {} // 补同步出问题也不能挡住录音挂到笔记上
    renderSide();
    // 刚下课：记一笔，打开这段录音的回看页时自动整理一次课后速览（brief.js 没加载就跳过）
    try { if (rec && rec.id && typeof Brief !== 'undefined' && Brief.want) Brief.want(rec.id); } catch (e) {}
    if (sess.saveError) toast('录音停了，但最后几句没能存进本机（' + (sess.saveError.message || sess.saveError) + '）。多半是存储空间满了。', 9000);
    try { unsavedAudio(sess); } catch (e) {}
    // 停止时可能已切换笔记。原笔记已删或绑定失败，仍给出回放入口，不转挂当前笔记。
    let owner;
    try { owner = await linkDeskRecording(note, rec.id, sess.noteId || note.id); }
    catch (e) { toast('录音已停止，没能确认原笔记的录音关联，可从课程录音里查看', 6000); }
    if (!el.isConnected || State.live || !$('#dk-stop', el)) return; // 收尾期间已切到问 AI 等其他界面
    const replay = `<a class="btn" href="#session-${esc(rec.id)}">看课后速览和转写</a>`;
    if (!owner) {
      el.innerHTML = `<div class="empty"><strong>录音已停止</strong>原笔记已移除或关联失败，可直接查看这段录音。<div style="margin-top:12px">${replay}</div></div>`;
      return;
    }
    const switched = owner.id !== note.id, total = noteSessionIds(owner).length;
    const hint = switched ? `这段录音记在「${esc(owner.title)}」上（开始录的时候在那份笔记里）。` : total > 1 ? `这份笔记已关联 ${total} 段录音。` : '下一步：把老师讲的和你的手写一起整理进笔记。';
    const action = switched ? `<a class="btn primary" href="#desk-${esc(owner.id)}">回到原笔记</a>` : `<button class="btn primary" id="dk-recap">${ICON.spark}优化笔记</button>`;
    el.innerHTML = `<div class="empty"><strong>录好了 · ${fmtTime(rec.duration)} · ${saidCount(rec)} 句</strong>${hint}<div class="row" style="justify-content:center;margin-top:12px">${replay}<button class="btn" id="dk-again">${switched ? '录当前笔记' : '继续录'}</button>${action}</div></div>`;
    $('#dk-again', el).onclick = () => deskLive(note, course, el);
    if (!switched) $('#dk-recap', el).onclick = () => enhanceNote(note, course, () => renderDesk(note.id));
  };
}

/* ======================================================================
   问 AI（全局）：选一门课，问考试、进度、学习计划
   ====================================================================== */
async function renderAsk(courseId) {
  const courses = State.courses;
  if (!courses.length) { view.innerHTML = '<div class="empty"><strong>还没有课程</strong><a class="btn" href="#home">去创建或同步课程</a></div>'; return; }
  const here = location.hash;
  const course = await DB.get('courses', courseId || localStorage.getItem('tingkeben.askCourse') || courses[0].id) || await DB.get('courses', courses[0].id);
  if (here !== location.hash) return;
  try { localStorage.setItem('tingkeben.askCourse', course.id); } catch (e) {}
  view.innerHTML = `
    <div class="ask-head"><h1>问 AI</h1><select id="ak-c" aria-label="选择提问课程">${courses.map(c => `<option value="${c.id}" ${c.id === course.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select><span class="grow"></span><span class="chat-tools"></span></div>
    <div class="ask-page" id="ak-chat"></div>`;
  $('#ak-c').onchange = e => { Nav.replace('ask-' + e.target.value); };
  const notes = (await DB.byIndex('notes', 'courseId', course.id)).sort((a, b) => a.createdAt - b.createdAt);
  if (here !== location.hash || !$('#ak-chat')) return;
  // 这门课的全部录音，从早到晚编成 录音1、录音2…（给 AI 引用出处用；学生看到的是录音的名字）
  // 云同步留下的「（冲突副本）」不算：内容和原来那段一样，算进去同一句原话会搜到两遍、白占一半篇幅
  const numberedRecs = async () => Recall.number((await DB.byIndex('sessions', 'courseId', course.id)).filter(s => !(typeof Todos !== 'undefined' && Todos.isCopy && Todos.isCopy(s))), fmtDate);
  Chat.mount($('#ak-chat'), {
    course, tools: $('.ask-head .chat-tools', view),
    scope: facts => {
      const n = facts.recs.length, b = facts.recs.filter(r => r.s.brief).length;
      return `${notes.length ? `${notes.length} 份笔记、` : ''}截止日期${b ? `、${b} 段录音的速览` : ''}${n ? '，再按你的问题去逐句转写里找老师的原话' : ''}。课件原文不在里面，细问某一讲，去那份笔记或那段录音里问更准。`;
    },
    suggestions: ['最近有什么作业或考试要准备？', '最近几节课老师都讲了什么？', '我这门课的学习进度怎么样？哪些还没掌握？', '帮我安排下周的复习计划', '把这门课到现在的重点串起来讲一遍'],
    extraLabel: `这门课 ${notes.length} 份笔记的内容和掌握情况、截止日期`,
    recall: {
      // 校验出处用：这门课现在的录音，加上旧回答里引用过、后来被挪到别的课的那几段
      index: async ids => {
        const idx = Recall.index(await numberedRecs());
        for (const id of ids || []) {
          if (idx.has(id)) continue;
          let s = null;
          try { s = await DB.get('sessions', id); } catch (e) {}
          if (s) Recall.index(Recall.number([s], fmtDate)).forEach((v, k) => idx.set(k, v));
        }
        return idx;
      },
      recs: numberedRecs,
    },
    getExtra: async ({ question, prev, prevs, scale = 1, pick } = {}) => {
      /* 这门课的课堂录音，分两部分给：
         ① 每段的「课后速览」（从新到旧，合计不超过 4 万字）。每次提问时现读，刚整理好的速览马上读得到；没整理速览的只报个数，让 AI 能如实告诉学生。
         ② 按这次的问题，在所有录音的逐句转写里搜到的老师原话（Recall.search，最多 20 处、1.5 万字）。
         顺序有讲究：笔记、速览这些不怎么变的放前面，今天几点、搜到的原话这些每次都变的放最后，前面一大段才能命中 DeepSeek 的缓存。
         scale：模型嫌材料太长时用 1/3 再来一次，各部分的上限跟着缩。
         pick：学生在「分析范围」里挑了几节课细读——①② 都不要了，换成那几节的逐句转写（放不下时和别处一样从最早的开始省，并写明）。
         steps / sum / miss：回答上面「分析过程」里写的，只写真的读了什么。 */
      let recTxt = '', tail = '', cite = null, briefs = 0;
      const steps = [], miss = []; let sum = '', noHit = '', recSteps = [];
      let briefPart = '', nonePart = '', hitPart = '', missPart = '';   // 回答下面那行「读了什么」里，录音的几小段
      try {
        const numbered = await numberedRecs();
        const picked = pick ? numbered.filter(x => pick.ids.includes(x.s.id)) : null;
        if (picked) {
          const of = new Map(), labels = {};
          const list = picked.map(x => { const s = pick.spans && pick.spans[x.s.id] ? pick.clip(x.s, pick.spans[x.s.id]) : x.s; of.set(s, x); return s; });
          const fit = Chat.fitTranscripts(list, Math.max(2000, Math.floor(Chat.CTX.rec * scale)), { briefs: true, steps: true, head: s => `### 录音${of.get(s).n} · ${of.get(s).head}`, nameOf: s => of.get(s).name, only: pick.spans ? '只读了选的那一段' : '' });
          recTxt = `## 这次的范围\n学生挑了${pick.what}，要你细读。这几段给的是逐句转写（省略的地方写明了）；这门课别的录音这次没有给你，也没有另外去搜老师原话。问到没给的，就说这次没读那几节，不要猜。引用老师的话照样写（录音N 12:30）。\n\n` + fit.text;
          picked.forEach(x => { labels[x.n] = x.s.id; });
          cite = { labels, index: Recall.index(numbered), full: true }; cite.given = Recall.given(recTxt);   // full：给的是逐句转写，不是搜到的片段，引用规则换一份
          recSteps = fit.steps; miss.push(...fit.miss);
          sum = `细读了 ${picked.length} 节课，${fit.n.toLocaleString('en-US')} 句`;
          briefPart = fit.label;
        }
        const recs = picked ? [] : numbered.slice().reverse();
        const blocks = []; let room = Math.floor(40000 * scale), full = false, skipped = 0, none = 0;
        for (const x of recs) {
          const s = x.s;
          let bt = '';
          try { bt = s.brief && typeof Brief !== 'undefined' && Brief.text ? String(Brief.text(s) || '').trim() : ''; } catch (e) {}
          if (!bt) { if ((s.segments || []).length) none++; continue; }
          const block = `### 录音${x.n} · ${x.head}\n${bt}`;
          if (full || block.length > room) { full = true; skipped++; continue; }
          room -= block.length; blocks.push(block);
        }
        briefs = blocks.length;
        if (blocks.length || none) {
          const table = Recall.listing(numbered);
          recTxt = '## 这门课的课堂录音（每段的速览）\n'
            + (table ? table + '\n\n' : '')
            + (blocks.length ? '（下面从新到旧；速览是 AI 整理的提纲，不是逐句转写，细节不够时让学生去那段录音里问）\n' + blocks.join('\n\n') : '')
            + (skipped ? `\n\n（更早的 ${skipped} 段录音的速览放不下，没有给你）` : '')
            + (none ? `\n\n另有 ${none} 段录音还没整理速览，打开那段录音点「整理速览」后这里才读得到` : '');
          briefPart = (blocks.length ? `${blocks.length} 段课堂录音的速览` : '') + (skipped ? `（更早的 ${skipped} 段放不下）` : '');
          nonePart = none ? `另有 ${none} 段录音还没整理速览` : '';
          recSteps.push(['速览', [blocks.length && `${blocks.length} 段录音的速览`, none && `${blocks.length ? '另有 ' : ''}${none} 段还没整理`].filter(Boolean).join('，')]);
          if (skipped) recSteps.push(['速览', `更早的 ${skipped} 段速览没放进去，太长了`, 1]);
          if (blocks.length) sum = `${blocks.length} 段录音的速览`;
        }
        // 搜原话出了岔子不能连累提问：这一块单独兜住，出错就当没搜（回答下面也不会写搜到了什么）
        if (!picked) try {
          const labels = {};
          numbered.forEach(x => { labels[x.n] = x.s.id; });
          cite = { labels, index: Recall.index(numbered) };
          const hit = Recall.search({ question, prev: prevs && prevs.length ? prevs : prev, numbered, course, limit: Recall.LIMIT * scale });
          tail = hit.text;
          // 材料里真给过 AI 的时间（速览里的 + 搜到的片段里的）：回答里带时间的出处要对得上其中一个才算数
          cite.given = Recall.given(recTxt + '\n' + tail);
          // 这门课一段带转写的录音都没有：没有原话可引，就不加「引用老师原话」那段规则（不然 AI 会冒出一句多余的「录音原话里没搜到」）
          if (!hit.searched) cite = null;
          // 这次的问题搜到了：和速览并排写；没搜到、或者是按上一个问题搜的：放在最后单独说
          if (hit.sentences && !hit.viaPrev) hitPart = Recall.usedLabel(hit, briefs > 0); else missPart = Recall.usedLabel(hit, briefs > 0);
          if (hit.sentences) {
            const by = (hit.words || []).length ? `按「${hit.words.join('、')}」` : '';
            recSteps.push(['原话', `${hit.viaPrev ? `这次的问题没搜到，按${hit.back > 1 ? '前面问过的' : '上一个'}问题` : by}搜到 ${hit.sessions} 段录音里的 ${hit.sentences} 句（含前后句）`]);
            sum += `${sum ? '、' : ''}${hit.sentences} 句原话${hit.viaPrev ? '（按前面的问题搜的）' : ''}`;
          } else if (hit.searched) { recSteps.push(['原话', '按这次的问题没搜到相关的句子']); noHit = '，原话里没搜到'; }   // 收起来也要看得到：这条只是根据速览答的
        } catch (e) { tail = ''; hitPart = ''; missPart = ''; }
      } catch (e) {}
      const dl = Deadlines.upcoming(12).map(d => `- ${new Date(d.due).toLocaleString('zh-CN')} · ${d.course || ''} · ${d.name}`).join('\n');
      let notesTxt = '', budget = Math.floor(60000 * scale), short = 0;
      for (const n of notes) {
        const pg = Study.progress(n);
        const pts = n.study ? n.study.points.map(p => `  - ${(n.mastered || {})[p.id] ? '[已掌握]' : '[未掌握]'} ${p.title}`).join('\n') : '';
        const body = (n.markdown || '').slice(0, Math.max(2000, Math.floor(budget / Math.max(1, notes.length))));
        if (body.length < (n.markdown || '').length) short++;
        notesTxt += `\n### 笔记：${n.title}（${fmtDate(n.createdAt)}，知识点掌握 ${pg.done}/${pg.total}）\n${pts}\n${body}\n`;
      }
      steps.push(['笔记', notes.length ? `${notes.length} 份笔记和掌握情况、截止日期` : '还没有笔记，只看了截止日期']);
      if (short) steps.push(['笔记', `${short === notes.length ? '每份' : `其中 ${short} 份`}太长，只读到前面一部分`, 1]);
      return {
        steps: steps.concat(recSteps), miss, sum: /^细读/.test(sum) ? sum : '读了 ' + (sum || (notes.length ? `${notes.length} 份笔记` : '截止日期')) + noHit,
        text: `## 这门课的笔记\n${notesTxt || '（还没有笔记）'}${course.examDate ? `\n\n## 考试日期\n${course.examDate}` : ''}${recTxt ? '\n\n' + recTxt : ''}\n\n## 截止日期\n${dl || '（没有记录）'}`,
        tail: `## 今天\n${new Date().toLocaleString('zh-CN')}${tail ? '\n\n' + tail : ''}`,
        // 例：这门课 5 份笔记的内容和掌握情况、截止日期、9 段课堂录音的速览 + 3 段录音里搜到的 24 句原话，另有 2 段录音还没整理速览
        label: `这门课 ${notes.length} 份笔记的内容和掌握情况、截止日期` + (briefPart ? '、' + briefPart : '') + (hitPart ? (briefPart ? ' + ' : '、') + hitPart : '')
          + (nonePart ? (briefPart || hitPart ? '，' : '、') + nonePart : '') + (missPart ? '；' + missPart : ''),
        cite,
      };
    },
  });
}

/* ======================================================================
   课程级：知识点总结 / 模拟考试（用各笔记已生成的题，不额外花钱）
   ====================================================================== */
async function coursePointsModal(course) {
  const notes = (await DB.byIndex('notes', 'courseId', course.id)).filter(n => n.study).sort((a, b) => a.createdAt - b.createdAt);
  const total = notes.reduce((n, x) => n + x.study.points.length, 0), done = notes.reduce((n, x) => n + Study.progress(x).done, 0);
  modal(`<h2>课程知识点总结</h2><div class="hint">共 ${notes.length} 篇笔记、${total} 个知识点，已掌握 ${done} 个</div>
    <div class="kp-sum">${notes.map(n => `<details><summary><b>${esc(n.title)}</b> <span class="hint">${Study.progress(n).done}/${n.study.points.length}</span></summary>
      ${n.study.points.map(p => `<div class="kp-line ${(n.mastered || {})[p.id] ? 'done' : ''}"><span>${(n.mastered || {})[p.id] ? '✓' : '○'}</span><a href="#note-${n.id}~points">${esc(p.title)}</a></div>`).join('')}</details>`).join('') || '<div class="empty">还没有笔记生成过重点内容</div>'}</div>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>关闭</button></div>`);
}
async function mockExamModal(course) {
  const notes = (await DB.byIndex('notes', 'courseId', course.id)).filter(n => n.study && (n.study.quiz || []).length).sort((a, b) => a.createdAt - b.createdAt);
  if (!notes.length) { toast('还没有笔记生成过测验题 —— 先去笔记里出一次「测验」'); return; }
  // 笔记 → 周次（从来源课件推断），用来按 Topic 范围筛
  const weeks = {};
  for (const n of notes) {
    const fs = await Promise.all((n.sourceFileIds || []).map(id => DB.get('files', id)));
    const w = fs.filter(Boolean).map(f => weekOf(f).n).filter(x => x && x < 900);
    weeks[n.id] = w.length ? Math.min(...w) : 0;
  }
  const cfg = (course.exams && course.exams[0]) || { weights: {} };
  const wOf = id => (cfg.weights || {})[id] ?? 1;
  const minW = Math.min(...notes.map(n => weeks[n.id] || 99)), maxW = Math.max(...notes.map(n => weeks[n.id] || 0));
  const draftKey = 'paper:exam:' + course.id, draft = await Learn.paperDraft(draftKey);
  const examOpts = meta => ({ title: '模拟考试', meta, draftKey });
  modal(`<h2>模拟考试 · 按权重组卷</h2>
    ${draft ? `<div class="card pad row" style="margin-bottom:10px"><span class="grow">上次的卷子做到一半：已答 ${draft.ans.filter(a => a !== null).length} / ${draft.qs.length}${draft.left != null ? `，还剩 ${fmtTime(draft.left / 1000)}` : ''}</span><button class="btn primary" id="me-resume">接着做</button></div>` : ''}
    <p class="hint" style="margin:0">真考试里各 topic 占分不一样。给每份笔记填一个权重（1 = 正常，2 = 考得多，0 = 不考），题目按权重分，不是平均抽。</p>
    <div class="row" style="margin-top:12px"><div class="field grow"><label for="me-from">从 Week</label><input id="me-from" type="number" min="0" value="${minW === 99 ? 1 : minW}"></div>
      <div class="field grow"><label for="me-to">到 Week</label><input id="me-to" type="number" min="0" value="${maxW || 12}"></div>
      <div class="field grow"><label for="me-n">题数</label><input id="me-n" type="number" min="5" max="60" value="${cfg.count || 20}"></div>
      <div class="field grow"><label for="me-t">限时（分钟）</label><input id="me-t" type="number" min="5" max="180" value="30"></div></div>
    <div class="mk-weights">${notes.map(n => `<div class="wk-row"><span class="grow">${esc(n.title)} <span class="hint">${weeks[n.id] ? 'Week ' + weeks[n.id] + ' · ' : ''}${n.study.quiz.length} 题</span></span><input type="number" min="0" max="10" step="0.5" value="${wOf(n.id)}" data-w="${n.id}"></div>`).join('')}</div>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="me-go">组卷</button></div>`, (box, close) => {
    const applyRange = () => {
      const a = Number($('#me-from', box).value) || 0, b = Number($('#me-to', box).value) || 999;
      $$('[data-w]', box).forEach(inp => { const w = weeks[inp.dataset.w]; if (w && w >= 900) return; inp.value = (!w || (w >= a && w <= b)) ? (Number(inp.value) || 1) : 0; });
    };
    $('#me-from', box).onchange = applyRange; $('#me-to', box).onchange = applyRange;
    const mr = $('#me-resume', box); if (mr) mr.onclick = () => { close(); Learn.runPaper(course, draft.qs, draft.minutes, Object.assign(examOpts('接着上次做'), { resume: draft })); };
    $('#me-go', box).onclick = async () => {
      const weights = {}; $$('[data-w]', box).forEach(i => { weights[i.dataset.w] = Number(i.value) || 0; });
      const count = Math.max(5, Math.min(60, Number($('#me-n', box).value) || 20));
      const mins = Math.max(5, Number($('#me-t', box).value) || 30);
      const c2 = await DB.get('courses', course.id);
      c2.exams = [{ id: (c2.exams && c2.exams[0] && c2.exams[0].id) || DB.uid('ex_'), count, weights, at: Date.now() }];
      await DB.put('courses', c2);
      Object.assign(course, { exams: c2.exams });
      close();
      try {
        const { qs, pools } = await Learn.paperFor(course, { weights, count });
        if (!qs.length) { toast('没有抽到题，把权重调回来试试'); return; }
        Learn.runPaper(course, qs, mins, examOpts(`${pools.length} 个 topic 按权重组卷`));
      } catch (e) { toast(e.message, 6000); }
    };
  });
}
/* ======================================================================
   一份笔记可以上好几节课：每节课一段录音，都记在 note.sessionIds 里，
   note.sessionId 是老字段，只表示「时间最晚的那一段」。读一律用 noteSessionIds / noteSessions。
   ====================================================================== */
function noteSessionIds(note) {
  return note ? [...new Set([].concat(note.sessionIds || [], note.sessionId || []).filter(Boolean))] : [];
}
async function noteSessions(note) {
  const out = [];
  for (const id of noteSessionIds(note)) { const s = await DB.get('sessions', id); if (s) out.push(s); }
  return out.sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
}
/* 笔记和录音的关联只从这两个函数写：sessionIds 是全部，sessionId（老字段）= 时间最晚的一段。
   以前有 5 处各写各的，有的只写 sessionId：再挂下一段时，前一段就从笔记上掉了。 */
async function setNoteSessions(note, ids, { creating = false, generating = false, append = false } = {}) {
  const uniq = [...new Set(ids.filter(Boolean))];
  const found = await Promise.all(uniq.map(id => DB.get('sessions', id).catch(() => null)));
  const list = found.filter(Boolean).sort((a, b) => (a.startedAt || 0) - (b.startedAt || 0));
  // 本机暂时查不到的录音（多半是另一台设备录的、还没同步过来）不能顺手摘掉，原样留在前面
  const pending = uniq.filter((id, i) => !found[i]);
  note.sessionIds = pending.concat(list.map(x => x.id));
  note.sessionId = list.length ? list[list.length - 1].id : pending[pending.length - 1] || '';
  if (creating) await DB.put('notes', note);
  else {
    const saved = await DB.patch('notes',note.id,cur => {
      if (generating) {
        if (cur.markdown) pinAiFiles(cur);
        for (const key of ['title','sourceFileIds','style','extra','status','error']) cur[key] = note[key];
      }
      // 录音在后台结束时，别用之前打开的整份笔记覆盖后来写的内容。
      cur.sessionIds = append ? [...new Set([...noteSessionIds(cur), ...note.sessionIds])] : note.sessionIds;
      cur.sessionId = note.sessionId;
    });
    if (!saved) throw Error('笔记已移除，无法关联录音');
    note.sessionIds = saved.sessionIds;
  }
  return note;
}
async function linkSession(note, sid) { return setNoteSessions(note, noteSessionIds(note).concat(sid), { append:true }); }
/* 删一段录音：音频、转写一起删，并从挂着它的笔记上摘掉（以前不摘，笔记一直以为自己「含课堂录音」） */
async function deleteSession(id) {
  if (State.live?.record?.id === id) { toast('正在录音，请先停止录音'); return false; }
  const s = await DB.get('sessions', id);
  await DB.delByIndex('audio', 'sessionId', id);
  await DB.del('sessions', id);
  await unlinkSessions(new Set([id]), s && s.courseId);
  return true;
}

// 只移除明确删掉的录音。保留还在同步中的其他 id，以及用户刚写下的内容。
async function unlinkSessions(removed, courseId, fromSync = false) {
  if (!removed.size) return;
  const notes = courseId ? await DB.byIndex('notes', 'courseId', courseId) : await DB.all('notes');
  for (const n of notes) {
    if (!noteSessionIds(n).some(id => removed.has(id))) continue;
    await DB.patch('notes', n.id, cur => {
      const ids = noteSessionIds(cur);
      const keep = ids.filter(id => !removed.has(id));
      if (keep.length === ids.length) return false;
      cur.sessionIds = keep;
      if (!keep.includes(cur.sessionId)) cur.sessionId = keep[keep.length - 1] || '';
    }, { fromSync });
  }
}

/* ======================================================================
   5.0 学习闭环（2026-11-01）
   —— 生词本（艾宾浩斯）/ 课件难度预判 / 没听懂清单 / 老师划的重点 /
      录音按话题分段 / 复习优先级 / 错题本 / 加权模考 / 复制给 AI

   三条原则：
   1. 能用本地数据算出来的（优先级、错题、进度）绝不调用 AI；
   2. 必须用 AI 的（难度预判、没听懂重讲、话题分段、划重点整理）都是
      手指点一下才跑，能省的一次都不多花；
   3. 状态全部写回 courses / files / notes / sessions，跟着云同步走。
   ====================================================================== */
const Learn = (() => {
  const DAY = 86400e3;
  const weekStart = () => { const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.getTime(); };

  /* ==================== 1. 生词本（艾宾浩斯） ==================== */
  const BOX = [1, 3, 7, 16, 35, 60]; // 第 n 次答对后隔几天再见
  const vocCache = new Map();
  const dirty = new Set();
  let flushT = null;
  function flushLater(course) {
    dirty.add(course.id);
    clearTimeout(flushT);
    // 攒 1.2 秒再存，避免每点一个词就写一次库、触发一次云同步
    flushT = setTimeout(async () => {
      const ids = [...dirty]; dirty.clear();
      for (const id of ids) {
        const hit = vocCache.get(id);
        if (hit && hit.course) await DB.patch('courses', id, c => { c.vocab = hit.course.vocab || {}; });
      }
    }, 1200);
  }
  async function vocab(courseId, knownFiles) {
    if (vocCache.has(courseId)) return vocCache.get(courseId);
    const [files, course] = await Promise.all([knownFiles || DB.byIndex('files', 'courseId', courseId), DB.get('courses', courseId)]);
    const map = new Map();
    for (const f of files) for (const t of ((f.prep && f.prep.terms) || [])) {
      const k = String(t.en || '').toLowerCase().trim();
      if (!k || map.has(k)) continue;
      map.set(k, { key: k, en: String(t.en), zh: t.zh || '', explain: t.explain || '', example: t.example || '', example_zh: t.example_zh || '', from: f.name });
    }
    // 自己选中加进来的词（课件 / 笔记里选中 → 加入生词本）
    for (const x of Object.values((course && course.vocabExtra) || {})) {
      const k = String(x.en || '').toLowerCase().trim();
      if (!k) continue;
      const base = map.get(k) || { key: k, en: String(x.en), zh: '', explain: '', example: '', example_zh: '', from: '' };
      map.set(k, Object.assign(base, { zh: x.zh || base.zh, explain: x.explain || base.explain, example: x.example || base.example, example_zh: x.example_zh || base.example_zh, from: x.from || base.from }));
    }
    const st = (course && course.vocab) || {};
    // status：in = 在生词本里要背；known = 筛词时说「会」；没有 = 还没筛过的新词
    // （老数据：背过的词都算在生词本里）
    const items = [...map.values()].map(v => {
      const s = st[v.key];
      const status = s ? (s.status || (s.seen ? 'in' : '')) : '';
      return Object.assign(v, { status, box: s && s.box != null ? s.box : -1, due: s && s.due ? s.due : 0, ok: (s && s.ok) || 0, seen: (s && s.seen) || 0 });
    });
    const out = { course, items };
    vocCache.set(courseId, out);
    return out;
  }
  const inBook = v => v.items.filter(i => i.status === 'in');
  const pending = v => v.items.filter(i => !i.status);
  const dueItems = v => inBook(v).filter(i => i.due <= Date.now()).sort((a, b) => a.due - b.due);
  const vstats = v => ({
    total: inBook(v).length,
    due: dueItems(v).length,
    learned: inBook(v).filter(i => i.box >= 0).length,
    solid: inBook(v).filter(i => i.box >= 3).length,
    pending: pending(v).length,
    known: v.items.filter(i => i.status === 'known').length,
  });
  /* 筛词：整理出来的术语先一个个问你「会不会」，不会的才进生词本 */
  async function screenWord(courseId, item, known) {
    const v = await vocab(courseId); if (!v.course) return;
    const c = v.course; c.vocab = c.vocab || {};
    const cur = c.vocab[item.key] || { box: -1, ok: 0, seen: 0 };
    cur.status = known ? 'known' : 'in'; cur.at = Date.now();
    if (!known) { cur.box = -1; cur.due = Date.now(); }
    c.vocab[item.key] = cur;
    item.status = cur.status; item.box = cur.box; item.due = cur.due || 0;
    flushLater(c);
  }
  /* 选中文字 → 加入生词本：直接进生词本（你自己挑的就是不会的） */
  async function addWord(courseId, w) {
    const en = String(w.en || '').trim(); if (!en) return null;
    const key = en.toLowerCase();
    const c = await DB.get('courses', courseId); if (!c) return null;
    c.vocabExtra = c.vocabExtra || {};
    c.vocabExtra[key] = Object.assign({}, c.vocabExtra[key] || {}, { en, zh: w.zh || '', explain: w.explain || '', example: w.example || '', example_zh: w.example_zh || '', from: w.from || '', at: Date.now() });
    c.vocab = c.vocab || {};
    const cur = c.vocab[key] || { box: -1, ok: 0, seen: 0 };
    if (cur.status !== 'in') { cur.status = 'in'; cur.box = -1; cur.due = Date.now(); }
    c.vocab[key] = cur;
    await DB.put('courses', c);
    vocCache.delete(courseId);
    return key;
  }
  async function gradeWord(courseId, item, good) {
    const v = await vocab(courseId);
    if (!v.course) return;
    const c = v.course;
    c.vocab = c.vocab || {};
    const cur = c.vocab[item.key] || { box: -1, ok: 0, seen: 0 };
    if (good) { cur.box = Math.min(BOX.length - 1, cur.box + 1); cur.ok = (cur.ok || 0) + 1; }
    else { cur.box = 0; cur.ok = 0; } // 忘了就从头开始，10 分钟后再考一次
    cur.seen = (cur.seen || 0) + 1;
    cur.due = Date.now() + (good ? BOX[cur.box] * DAY : 10 * 60e3);
    cur.at = Date.now(); cur.status = 'in';
    c.vocab[item.key] = cur;
    item.box = cur.box; item.due = cur.due; item.seen = cur.seen; item.ok = cur.ok; item.status = 'in';
    flushLater(c);
  }
  /* 上课工作台的「重点词汇」：三档自评，对应不同的复习深度（都进生词本按遗忘曲线排）
     会 —— 已经掌握：直接从第 4 档开始，16 天后再见一次巩固
     中等 —— 学过但没掌握：从第 1 档开始，明天再见
     不会 —— 新学：10 分钟后再考一次，之后 1 / 3 / 7 天… */
  const RATE = { know: { box: 3, ms: () => BOX[3] * DAY }, mid: { box: 0, ms: () => BOX[0] * DAY }, no: { box: -1, ms: () => 10 * 60e3 } };
  async function rateWord(courseId, item, level) {
    const v = await vocab(courseId); if (!v.course) return;
    const c = v.course; c.vocab = c.vocab || {};
    const r = RATE[level], cur = c.vocab[item.key] || { box: -1, ok: 0, seen: 0 };
    Object.assign(cur, { status: 'in', box: r.box, due: Date.now() + r.ms(), seen: (cur.seen || 0) + 1, ok: level === 'know' ? (cur.ok || 0) + 1 : 0, rate: level, at: Date.now() });
    c.vocab[item.key] = cur;
    Object.assign(item, { status: 'in', box: cur.box, due: cur.due, seen: cur.seen, ok: cur.ok, rate: level });
    flushLater(c);
  }
  /* 没有课前包术语时：从这份课件里直接挑重点词 */
  async function extractTerms(courseId, file) {
    const out = await AI.write('pick_words', { name: file.name, text: file.text || '' }, {
      thinking: false, json: true, maxTokens: 4000, purpose: 'prep',
      system: '你帮英语不好的中国留学生从英文课件里挑重点词汇。只输出 JSON。',
      user: `从下面的课件里挑 15–30 个学生必须掌握的专业词 / 学术词（按课件出现顺序，不收 the/and 这类常用词）。只输出 JSON：{"terms":[{"en":"opportunity cost","zh":"机会成本","explain":"一句中文大白话解释","example":"课件里或简单的英文例句","example_zh":"例句中文"}]}\n\n<课件>\n${String(file.text || '').slice(0, 40000)}\n</课件>`,
    });
    const terms = (AI.parseJSON(out).terms || []).filter(t => t && t.en);
    const c = await DB.get('courses', courseId); if (!c) return 0;
    c.vocabExtra = c.vocabExtra || {};
    for (const t of terms) { const k = String(t.en).toLowerCase().trim(); if (!c.vocabExtra[k]) c.vocabExtra[k] = { en: String(t.en), zh: t.zh || '', explain: t.explain || '', example: t.example || '', example_zh: t.example_zh || '', from: file.name, at: Date.now() }; }
    await DB.put('courses', c);
    vocCache.delete(courseId);
    return terms.length;
  }
  /* 工作台中栏：这份笔记用到的课件里的重点词，一个一个过：英文 + 中文意思对照，点「会 / 中等 / 不会」 */
  async function deskWords(el, note, course) {
    const cid = note.courseId;
    const files = (await Promise.all((note.sourceFileIds || []).map(id => DB.get('files', id)))).filter(Boolean);
    const names = new Set(files.map(f => f.name));
    let round = null, idx = 0, show = false, tally = { know: 0, mid: 0, no: 0 };
    // 这节课课件里的词优先；还没评过的、到期该复习的才出现
    const pick = v => v.items.filter(i => !names.size || names.has(i.from))
      .filter(i => !i.status || (i.status === 'in' && i.due <= Date.now()))
      .sort((a, b) => (a.status ? 1 : 0) - (b.status ? 1 : 0) || a.due - b.due);
    const paint = async () => {
      if (!el.isConnected) return;
      const v = await vocab(cid);
      if (!round) { round = pick(v).map(i => i.key); idx = 0; }
      const list = round.map(k => v.items.find(i => i.key === k)).filter(Boolean);
      const w = list[idx];
      if (!w) {
        const left = files.filter(f => f.status === 'ready' && f.text);
        const done = tally.know + tally.mid + tally.no;
        el.innerHTML = `<div class="empty"><strong>${done ? '这一轮过完了' : '这节课暂时没有要过的重点词'}</strong>
          ${done ? `会 ${tally.know} · 中等 ${tally.mid} · 不会 ${tally.no}。都已经按遗忘曲线排进生词本，到时间会回到这里。` : '课件里的词都评过了（到期的会自动回来），或者这份课件还没整理出术语。'}
          <div class="row" style="justify-content:center;margin-top:12px;flex-wrap:wrap;gap:8px">
            ${left.length ? '<button class="btn primary" id="dw-extract">从课件里挑重点词</button>' : ''}
            <a class="btn ghost" href="#vocab~${esc(cid)}">打开生词本</a>
          </div></div>`;
        const ex = $('#dw-extract', el); if (ex) ex.onclick = async () => {
          if (!AI.textAI().ready) { toast(AI.textAI().need); return; }
          if (await blockIfUnread(files)) return;
          ex.disabled = true; ex.textContent = '正在挑词…';
          try { let n = 0; for (const f of left) n += await extractTerms(cid, f); toast(`挑出 ${n} 个重点词`); round = null; tally = { know: 0, mid: 0, no: 0 }; paint(); }
          catch (e) { toast(e.message, 5000); ex.disabled = false; ex.textContent = '从课件里挑重点词'; }
        };
        return;
      }
      el.innerHTML = `<div class="card pad vocab-top"><div class="row"><div class="grow"><b>重点词汇 ${idx + 1} / ${list.length}</b><div class="hint">看英文先想一想，再对照意思，按自己的掌握程度选</div>
          <div class="sb-bar" style="margin-top:8px"><i style="width:${Math.round(idx / list.length * 100)}%"></i></div></div></div></div>
        <div class="vword" id="dw-w">
          <div class="vw-en"><button class="say" data-say="${esc(w.en)}" aria-label="朗读">🔊</button>${esc(w.en)}</div>
          ${show ? `<div class="vw-zh">${esc(w.zh)}</div>${w.explain ? `<div class="vw-ex">${esc(w.explain)}</div>` : ''}${w.example ? `<div class="vw-sent">${esc(w.example)}${w.example_zh ? `<em>${esc(w.example_zh)}</em>` : ''}</div>` : ''}`
            : '<div class="hint" style="margin-top:10px">点一下看中文意思</div>'}
          ${w.from ? `<div class="hint vw-src">出自：${esc(w.from)}</div>` : ''}
        </div>
        <div class="row" style="justify-content:flex-end;margin-top:12px;gap:8px;flex-wrap:wrap">
          ${show ? '' : '<button class="btn" id="dw-show">看意思</button>'}
          <button class="btn danger" data-rate="no" title="新学：10 分钟后再考一次">不会</button>
          <button class="btn" data-rate="mid" title="学过但没掌握：明天再复习">中等</button>
          <button class="btn primary" data-rate="know" title="已经掌握：16 天后巩固一次">会</button>
        </div>`;
      $$('[data-say]', el).forEach(b => b.onclick = e => { e.stopPropagation(); Prep.speak(b.dataset.say); });
      const sh = $('#dw-show', el); if (sh) sh.onclick = () => { show = true; paint(); };
      $('#dw-w', el).onclick = () => { if (!show) { show = true; paint(); } };
      $$('[data-rate]', el).forEach(b => b.onclick = async () => { const lv = b.dataset.rate; await rateWord(cid, w, lv); tally[lv]++; idx++; show = false; paint(); });
    };
    paint();
  }
  /* 走一遍今天该背的词：先英→中，再点「认识 / 不认识」 */
  function vocabPage(el, courses, courseId) {
    const cid = courseId || (courses[0] && courses[0].id);
    if (cid) vocCache.delete(cid);   // 课前包刚生成过 / 别的设备同步过来新词：进来时重新读一次
    if (!cid) { el.innerHTML = '<div class="empty"><strong>还没有课程</strong>先建一门课、生成课前包，术语会自动进生词本。</div>'; return; }
    let idx = 0, show = false, order = [], screening = false, sOrder = [], sIdx = 0, sShow = false;
    const paint = async () => {
      const v = await vocab(cid);
      const st = vstats(v);
      if (screening) return paintScreen(v);
      if (!v.items.length) {
        el.innerHTML = `<div class="empty"><strong>这门课还没有生词</strong>课前包里的术语表会自动收进生词本 —— 到「课件 → 课前包」生成一份，回来这里就有词可背了。</div>`;
        return;
      }
      const screenBar = st.pending ? `<div class="card pad vocab-screen-bar"><div class="row"><div class="grow"><b>${st.pending} 个新整理出来的词还没筛</b><div class="hint">一个个看：会的直接跳过，不会的才放进生词本</div></div><button class="btn primary" id="vs-go">开始筛词</button></div></div>` : '';
      if (!st.total) {
        el.innerHTML = screenBar + `<div class="empty"><strong>生词本还是空的</strong>${st.pending ? '先筛一遍上面的新词，不会的会放进来。' : '在课件或笔记里选中一个词，点「加入生词本」；生成课前包后整理出来的术语也会让你先筛。'}</div>`;
        const g = $('#vs-go', el); if (g) g.onclick = startScreen;
        return;
      }
      if (!order.length) order = dueItems(v).slice(0, 20).map(i => i.key);
      const now = order.map(k => v.items.find(i => i.key === k)).filter(Boolean);
      const head = `<div class="card pad vocab-top"><div class="row" style="justify-content:space-between;align-items:flex-start">
        <div class="grow"><b>今天要背 ${st.due} 个</b><div class="hint">总共 ${st.total} 个 · 背过 ${st.learned} · 记牢 ${st.solid}（答对 4 次以上）</div>
        <div class="sb-bar green" style="margin-top:8px"><i style="width:${st.total ? Math.round(st.solid / st.total * 100) : 0}%"></i></div></div>
        <div class="row"><button class="btn small ${show ? '' : 'on'}" data-mode="all">看全部 ${st.total}</button></div></div></div>`;
      if (!now.length) {
        el.innerHTML = screenBar + head + `<div class="empty"><strong>今天的词都背完了 👍</strong>明天这个时候再来。想多背可以点上面的「看全部」。</div>`;
        const all = $('[data-mode=all]', el); if (all) all.onclick = async () => {
          const v2 = await vocab(cid); order = v2.items.slice().sort((a, b) => a.box - b.box).map(i => i.key); paint();
        };
        return;
      }
      idx = Math.max(0, Math.min(idx, now.length - 1));
      const w = now[idx];
      el.innerHTML = screenBar + head + `
        <div class="vword" id="vw">
          <div class="vw-en"><button class="say" data-say="${esc(w.en)}" aria-label="朗读">🔊</button>${esc(w.en)}</div>
          ${show ? `<div class="vw-zh">${esc(w.zh)}</div>${w.explain ? `<div class="vw-ex">${esc(w.explain)}</div>` : ''}${w.example ? `<div class="vw-sent"><button class="say small" data-say="${esc(w.example)}" aria-label="朗读例句">🔊</button><span>${esc(w.example)}</span><em>${esc(w.example_zh)}</em></div>` : ''}` : `<div class="hint">先自己想想它是什么意思，再翻面</div>`}
          <div class="hint vw-src">出自：${esc(w.from || '')}</div>
        </div>
        <div class="row" style="justify-content:space-between;margin-top:12px">
          <span class="hint">${idx + 1} / ${now.length}${w.box >= 0 ? ` · 第 ${w.box + 1} 档 · 下次 ${new Date(w.due).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}` : ' · 新词'}</span>
          <div class="row"><button class="btn small" id="vw-skip">跳过</button>${show ? `<button class="btn small danger" id="vw-no">不认识</button><button class="btn small primary" id="vw-yes">认识</button>` : `<button class="btn primary" id="vw-flip">翻面</button>`}</div>
        </div>`;
      $$('[data-say]', el).forEach(b => b.onclick = () => Prep.speak(b.dataset.say));
      const flip = $('#vw-flip', el); if (flip) flip.onclick = () => { show = true; paint(); };
      $('#vw', el).onclick = () => { if (!show) { show = true; paint(); } };
      $('#vw-skip', el).onclick = () => { idx++; show = false; paint(); };
      const yes = $('#vw-yes', el); if (yes) yes.onclick = async () => { await gradeWord(cid, w, true); idx++; show = false; paint(); };
      const no = $('#vw-no', el); if (no) no.onclick = async () => { await gradeWord(cid, w, false); idx++; show = false; paint(); };
      const g = $('#vs-go', el); if (g) g.onclick = startScreen;
    };
    const startScreen = async () => { const v = await vocab(cid); sOrder = pending(v).map(i => i.key); sIdx = 0; sShow = false; screening = true; paint(); };
    const paintScreen = v => {
      const list = sOrder.map(k => v.items.find(i => i.key === k)).filter(i => i && !i.status);
      if (!list.length) {
        screening = false; order = [];
        const st = vstats(v);
        el.innerHTML = `<div class="empty"><strong>筛完了</strong>生词本里现在有 ${st.total} 个词，会的 ${st.known} 个已经跳过。<div class="row" style="justify-content:center;margin-top:12px"><button class="btn primary" id="vs-done">开始背</button></div></div>`;
        $('#vs-done', el).onclick = () => paint();
        return;
      }
      const w = list[0], total = sOrder.length, doneN = total - list.length;
      el.innerHTML = `<div class="card pad vocab-top"><div class="row"><div class="grow"><b>筛词 ${doneN + 1} / ${total}</b><div class="hint">这个词你会吗？会的跳过，不会的放进生词本</div><div class="sb-bar" style="margin-top:8px"><i style="width:${Math.round(doneN / total * 100)}%"></i></div></div><button class="btn small ghost" id="vs-stop">先停一下</button></div></div>
        <div class="vword" id="vs-w">
          <div class="vw-en"><button class="say" data-say="${esc(w.en)}" aria-label="朗读">🔊</button>${esc(w.en)}</div>
          ${sShow ? `<div class="vw-zh">${esc(w.zh)}</div>${w.explain ? `<div class="vw-ex">${esc(w.explain)}</div>` : ''}${w.example ? `<div class="vw-sent">${esc(w.example)}${w.example_zh ? `<em>${esc(w.example_zh)}</em>` : ''}</div>` : ''}` : `<div class="hint" style="margin-top:10px">先自己想一下是什么意思，不确定就点「看意思」</div>`}
          <div class="hint vw-src">出自：${esc(w.from || '')}</div>
        </div>
        <div class="row" style="justify-content:flex-end;margin-top:12px;gap:8px">
          ${sShow ? '' : '<button class="btn" id="vs-show">看意思</button>'}
          <button class="btn danger" id="vs-no">不会，放进生词本</button><button class="btn primary" id="vs-yes">会，跳过</button>
        </div>`;
      $$('[data-say]', el).forEach(b => b.onclick = e => { e.stopPropagation(); Prep.speak(b.dataset.say); });
      const sh = $('#vs-show', el); if (sh) sh.onclick = () => { sShow = true; paint(); };
      $('#vs-yes', el).onclick = async () => { await screenWord(cid, w, true); sShow = false; paint(); };
      $('#vs-no', el).onclick = async () => { await screenWord(cid, w, false); sShow = false; paint(); };
      $('#vs-stop', el).onclick = () => { screening = false; order = []; paint(); };
    };
    paint();
  }

  /* ==================== 2. 课件难度预判 ==================== */
  async function diffFile(file, courseName) {
    if (!AI.textAI().ready) throw new Error('还不能预判难度：' + AI.textAI().need);
    if (!(file.text || '').trim()) throw new Error('这份课件还没读出文字，先识别/同步一次');
    const job = Jobs.start('diff:' + file.id, '预判难度：' + file.name);
    job.phase('正在读这份课件', .05, .9, { expectSec: 12 });
    try {
      const out = await AI.write('hardest', { courseName, name: file.name, text: file.text }, {
        thinking: false, json: true, maxTokens: 1400, purpose: 'prep',
        onText: t => job.len(t.length),
        system: '你是商科课程助教，帮英语不好的中国留学生找出「最该先啃」的几页。只输出 JSON。',
        user: `课程：${courseName || ''}\n课件：${file.name}\n\n判断这份课件里最难的 3 页（概念最密、公式最多、或者学生最容易听不懂的地方），以及整体难度。只输出 JSON：\n{"hardest":[{"page":12,"why":"这页为什么难（一句中文）"}],"overall":"整体难度和怎么读（一句中文）","tips":["针对这几页的读法建议（2 条）"]}\n\n<课件>\n${String(file.text).slice(0, 60000)}\n</课件>`,
      });
      const j = AI.parseJSON(out);
      file.hard = {
        pages: (j.hardest || []).slice(0, 3).map(x => ({ page: Number(x.page) || 0, why: String(x.why || '') })),
        overall: String(j.overall || ''), tips: (j.tips || []).map(String).slice(0, 3), at: Date.now(),
      };
      const fresh = await DB.get('files', file.id);
      if (fresh) { fresh.hard = file.hard; await DB.put('files', fresh); }
      return file.hard;
    } finally { job.done(); }
  }
  /* 整份课件的难度：简单 / 中等 / 困难。导入（或识图读出文字）时自动判断，不用点。
     只看前 1.2 万字、输出几十个 token，DeepSeek 一份不到 1 分钱，Claude 一份约 1 美分 */
  const LEVELS = { easy: '简单', medium: '中等', hard: '困难' };
  async function levelFile(file, courseName) {
    const out = await AI.write('level', { courseName, name: file.name, text: file.text }, {
      thinking: false, json: true, maxTokens: 200, purpose: 'prep',
      system: '你是大学课程助教，给英语不好的中国留学生判断课件难度。只输出 JSON。',
      user: `课程：${courseName || ''}\n课件：${file.name}\n\n这份课件对一个大一、英语一般的中国留学生来说整体难度是？只能选 easy / medium / hard 之一。只输出 JSON：{"level":"medium","why":"一句中文理由（15 字以内）"}\n\n<课件>\n${String(file.text).slice(0, 12000)}\n</课件>`,
    });
    const j = AI.parseJSON(out);
    const lv = LEVELS[j.level] ? j.level : 'medium';
    const level = { level: lv, label: LEVELS[lv], why: String(j.why || '').slice(0, 60), at: Date.now() };
    const fresh = await DB.get('files', file.id);
    if (fresh) { fresh.level = level; await DB.put('files', fresh); }
    file.level = level;
    return level;
  }
  let diffChain = Promise.resolve();
  const levelQueued = new Set(), levelFailed = new Map();   // levelFailed：这次打开期间没判断成的（课件 id → 原因）。不自动重试，免得到了花费上限、断网时一遍遍地发
  /* 导入完自动排队判断难度（一次一份，后台跑）。files 里已经判断过的、没文字的会跳过 */
  function diffAuto(files, courseName) {
    const s = Settings.load();
    if (s.autoDiff === false || !AI.textAI(s).ready) return 0;
    const list = files.filter(f => f && !f.level && !f.url && f.status === 'ready' && (f.text || '').trim().length > 200 && !levelQueued.has(f.id));
    list.forEach(f => levelQueue(f, courseName));
    return list.length;
  }
  function levelQueue(f, courseName) {
    levelQueued.add(f.id);
    const cname = courseName || ((State.courses || []).find(c => c.id === f.courseId) || {}).name || '';
    diffChain = diffChain.then(() => levelFile(f, cname)).catch(e => { levelFailed.set(f.id, String((e && e.message) || e)); }).then(() => typeof refreshIfOn === 'function' && refreshIfOn(f.courseId)).catch(() => {});
  }
  // 课件上那个「难度没判断成」的小标签被点了：再来一次。是学生自己点的，所以不看「自动判断难度」那个开关
  function levelRetry(file, courseName) { levelFailed.delete(file.id); levelQueue(file, courseName); }

  /* ==================== 3. 没听懂 → 复习清单 ==================== */
  const TODO = note => (note.todo = note.todo || []);
  async function confusedList(note, session, course) {
    const cf = (session.confused || []);
    if (!cf.length) throw new Error('这节课还没有点过「没听懂」');
    if (!AI.textAI().ready) throw new Error(AI.textAI().need);
    const job = Jobs.start('cf:' + session.id, '整理没听懂的地方');
    try {
      job.phase('正在整理你没听懂的地方', .06, .95, { expectSec: 14 });
      const around = cf.slice(0, 8).map(c => {
        const near = (session.segments || []).filter(g => Math.abs(g.t - c.t) < 90).map(g => `[${fmtTime(g.t)}] ${g.en}`).join('\n');
        return `【没听懂 ${fmtTime(c.t)}】\n${near || c.near || ''}`;
      }).join('\n\n');
      const out = await AI.write('confused_list', { courseName: course ? course.name : '', title: session.title, count: cf.length, around }, {
        thinking: false, json: true, maxTokens: 3000, purpose: 'chat',
        onText: t => job.len(t.length),
        system: '你是耐心的商科助教，学生英语不好。把学生课上没听懂的地方整理成能照着复盘的清单。只输出 JSON。',
        user: `课程：${course ? course.name : ''}\n课堂：${session.title}\n学生标记了 ${cf.length} 处没听懂。下面是每处前后老师说的话（语音识别可能有错）：\n\n${around}\n\n只输出 JSON：\n{"items":[{"title":"一句话：没听懂的是什么（中文，带英文术语）","explain":"用中文讲清楚（3-5 句，术语写 中文（English））","check":"复习时怎么自己验证懂了（一句）"}]}\n最多 5 条，按重要性排序。不要编老师没讲过的东西。`,
      });
      const j = AI.parseJSON(out);
      const items = (j.items || []).filter(x => x && x.title).slice(0, 5).map((x, i) => ({
        id: DB.uid('td_'), t: String(x.title), detail: String(x.explain || ''), check: String(x.check || ''),
        done: false, at: Date.now(), from: 'confused', sessionId: session.id, i,
      }));
      if (!items.length) throw new Error('没整理出内容，再点一次');
      // 同一节课重复整理时替换旧的，别堆成几十条
      // AI 要跑十几秒：拿库里最新那条，只改 todo，不用开始时拿到的旧 note 整条写回（会盖掉这期间存的手写、重点等）
      const cur = await DB.patch('notes', note.id, n => { n.todo = TODO(n).filter(x => x.sessionId !== session.id).concat(items); });
      if (!cur) throw new Error('这份笔记已经被删掉了，整理结果没有保存');
      note.todo = cur.todo; note.updatedAt = cur.updatedAt;
      return items;
    } finally { job.done(); }
  }
  async function todoToggle(note, id) {
    const it = TODO(note).find(x => x.id === id); if (!it) return;
    // 按你眼前看到的状态翻过来；写的时候拿库里最新那条，只改这一条待办（这里的 note 常常就是画板正抓着的那个对象，整条写回会盖掉别的字段）
    const done = !it.done, doneAt = done ? Date.now() : 0;
    const cur = await DB.patch('notes', note.id, n => { const x = TODO(n).find(y => y.id === id); if (!x) return false; x.done = done; x.doneAt = doneAt; });
    if (!cur) return;
    note.todo = cur.todo; note.updatedAt = cur.updatedAt;
  }

  /* ==================== 4. 老师亲口划的重点 ==================== */
  function gatherMarks(sessions) {
    const out = [];
    for (const s of sessions) {
      for (const h of (s.highlights || [])) out.push({ t: h.t, text: h.near || '', sid: s.id, title: s.title, kind: 'mark' });
      for (const g of (s.segments || [])) if (g.important && !g.starred) out.push({ t: g.t, text: g.en || '', sid: s.id, title: s.title, kind: 'auto' });
    }
    return out.sort((a, b) => a.sid === b.sid ? a.t - b.t : a.title.localeCompare(b.title));
  }
  async function buildMarks(course) {
    const sessions = await DB.byIndex('sessions', 'courseId', course.id);
    const raw = gatherMarks(sessions);
    if (!raw.length) throw new Error('这门课还没有标记或自动高亮的内容');
    if (!AI.textAI().ready) throw new Error(AI.textAI().need);
    const job = Jobs.start('marks:' + course.id, '整理考前重点：' + course.name);
    try {
      job.phase('正在把老师划过的地方合成一张纸', .06, .95, { expectSec: 16 });
      const lines = raw.slice(0, 120).map((x, i) => `${i + 1}. [${x.title} ${fmtTime(x.t)}] ${String(x.text).slice(0, 260)}`).join('\n');
      const out = await AI.write('exam_marks', { courseName: course.name, lines }, {
        thinking: false, json: true, maxTokens: 4000, purpose: 'recap',
        onText: t => job.len(t.length),
        system: '你是帮学生备考的助教。老师课上反复强调、明确说了考试/作业相关的内容，整理成考前只看这一页的清单。只输出 JSON。',
        user: `课程：${course.name}\n下面是这个学期课堂里「我按过标记」和「系统判定为考试/作业/老师强调」的原话（语音识别可能有错字）：\n\n${lines}\n\n只输出 JSON：\n{"items":[{"title":"考点（中文 + English 术语）","why":"老师原话的意思，一句话","level":"必考/可能考/了解"}],"summary":"这门课考前最该抓的 3 件事（一句中文）"}\n合并重复的说法，按重要性排序，最多 18 条。不要编没出现过的内容。`,
      });
      const j = AI.parseJSON(out);
      course.marks = {
        items: (j.items || []).filter(x => x && x.title).slice(0, 18).map(x => ({ title: String(x.title), why: String(x.why || ''), level: String(x.level || '') })),
        summary: String(j.summary || ''), at: Date.now(), n: raw.length,
      };
      await DB.put('courses', course);
      return course.marks;
    } finally { job.done(); }
  }

  /* ==================== 5. 录音按话题分段 ==================== */
  async function buildTopics(session, course) {
    if ((session.segments || []).length < 12) throw new Error('这段录音太短，不用分段');
    if (!AI.textAI().ready) throw new Error(AI.textAI().need);
    const job = Jobs.start('topic:' + session.id, '按话题分段');
    try {
      job.phase('正在听这节课讲了几个话题', .06, .95, { expectSec: 18 });
      // 整节课都给 AI 看（以前只看前 900 句，长课后半节没有话题）。太长就每句截短，再不行隔句抽样，时间轴仍然覆盖到最后
      const segs = session.segments.filter(g => (g.en || '').trim());
      let lines = segs.map(g => `[${fmtTime(g.t)}] ${g.en}`).join('\n');
      if (lines.length > 240000) lines = segs.map(g => `[${fmtTime(g.t)}] ${g.en.slice(0, 120)}`).join('\n');
      if (lines.length > 240000) { const k = Math.ceil(lines.length / 240000); lines = segs.filter((g, i) => i % k === 0).map(g => `[${fmtTime(g.t)}] ${g.en.slice(0, 120)}`).join('\n'); }
      const lastT = segs.length ? segs[segs.length - 1].t : 0;
      const maxN = Math.min(30, Math.max(12, Math.ceil(lastT / 300)));
      const out = await AI.write('topics', { courseName: course ? course.name : '', lines, maxN }, {
        thinking: false, json: true, maxTokens: 3000, purpose: 'recap',
        onText: t => job.len(t.length),
        system: '你是课堂录音的编辑，负责按老师换话题的位置切段落。只输出 JSON。',
        user: `课程：${course ? course.name : ''}\n下面是一节课的转写（每行开头是时间）。老师讲到新话题的地方切开，给每段起一个 8-16 字的中文小标题。只输出 JSON：\n{"topics":[{"t":123,"title":"小标题"}]}\n第一段必须从 0 开始；每 2-6 分钟一段；最多 ${maxN} 段，要一直切到这节课结束；标题要具体（写讲的是什么内容，不要写「继续讲解」）。\n\n<转写>\n${lines}\n</转写>`,
      });
      const j = AI.parseJSON(out);
      const tps = (j.topics || []).map(x => ({ t: Math.max(0, Number(x.t) || 0), title: String(x.title || '').trim() }))
        .filter(x => x.title).sort((a, b) => a.t - b.t).slice(0, maxN);
      if (tps.length < 2) throw new Error('没能切出话题，再点一次');
      if (!await DB.patch('sessions', session.id, cur => { cur.topics = tps; })) throw new Error('录音已移除');
      session.topics = tps;
      return tps;
    } finally { job.done(); }
  }

  /* ==================== 6. 复习优先级（不花钱） ==================== */
  function priority(notes, courses, courseId) {
    const out = [];
    const now = Date.now();
    for (const d of Deadlines.upcoming(10)) {
      const days = (d.due - now) / DAY;
      if (days > 21) continue;
      const key = String(d.course || '');
      const course = d.courseId ? courses.find(c => c.id === d.courseId)
        : courses.find(c => key && (key.includes(c.code || '\u0000') || c.name.includes(key) || key.includes(shortName(c.name))));
      if (courseId && (!course || course.id !== courseId)) continue;
      if (!course && (key || d.courseId)) continue;
      const pool = notes.filter(n => (!course || n.courseId === course.id) && n.status !== 'generating');
      const picks = pool.map(n => {
        const p = Study.progress(n);
        const rate = p.total ? p.done / p.total : (n.markdown ? .5 : 0);
        return { n, rate, p };
      }).sort((a, b) => a.rate - b.rate).slice(0, 3);
      if (!picks.length) continue;
      out.push({ d, course, days, picks });
      if (out.length >= 3) break;
    }
    return out;
  }
  function week(notes) {
    const ws = weekStart();
    const ns = notes.filter(n => (n.createdAt || 0) >= ws && n.status !== 'generating');
    const total = ns.reduce((a, n) => a + ((n.study && n.study.points) || []).length, 0);
    const done = ns.reduce((a, n) => a + Study.progress(n).done, 0);
    return { n: ns.length, total, done, rate: total ? done / total : 0 };
  }

  /* ==================== 7. 错题本 ==================== */
  function wrongAdd(note, qi) {
    const st = note.study || {};
    const q = (st.quiz || [])[qi]; if (!q) return;
    note.wrong = note.wrong || [];
    const hit = note.wrong.find(x => x.qi === qi && x.q === q.q);
    if (hit) { hit.at = Date.now(); hit.ok = 0; }
    else note.wrong.push({ qi, q: q.q, at: Date.now(), ok: 0 });
    // 一轮最多记 40 道，别把笔记撑大
    if (note.wrong.length > 40) note.wrong = note.wrong.slice(-40);
  }
  function wrongList(notes, courses) {
    const out = [];
    for (const n of notes) for (const w of (n.wrong || [])) {
      const q = (n.study && n.study.quiz || [])[w.qi];
      if (!q || q.q !== w.q) continue; // 题重新生成过，对不上了就跳过
      out.push({ q, noteId: n.id, noteTitle: n.title, courseId: n.courseId, courseName: (courses.find(c => c.id === n.courseId) || {}).name || '', n2: w.ok || 0, qi: w.qi });
    }
    return out.sort((a, b) => b.n2 - a.n2);
  }
  // 一份笔记只开一次读写事务。旧试卷可能来自重新出题前，题干和答案要能对上。
  function savePaper(qs, ans, reviewOnly) {
    const groups = new Map();
    qs.forEach((q, i) => {
      if (!q.noteId || q.qi == null) return;
      if (!groups.has(q.noteId)) groups.set(q.noteId, []);
      groups.get(q.noteId).push(i);
    });
    return Promise.all([...groups].map(([id, indices]) => DB.patch('notes', id, note => {
      let changed = false;
      for (const i of indices) {
        const q = qs[i], current = note.study?.quiz?.[q.qi];
        if (!current || current.q !== q.q || current.answer !== q.answer ||
            JSON.stringify(current.options) !== JSON.stringify(q.options)) continue;
        const hit = (note.wrong || []).find(w => w.qi === q.qi && w.q === q.q);
        if (ans[i] === q.answer) {
          if (!hit) continue;
          hit.ok = (hit.ok || 0) + 1;
          if (hit.ok >= 2) note.wrong = note.wrong.filter(w => w !== hit);
        } else if (reviewOnly) {
          if (!hit) continue;
          hit.ok = 0;
        } else wrongAdd(note, q.qi);
        changed = true;
      }
      return changed;
    })));
  }

  /* ==================== 8. 加权模考 ==================== */
  /* 每份笔记（≈ 一个 topic）一个权重，题目按权重分，而不是平均抽 */
  function pickWeighted(pools, total) {
    const sum = pools.reduce((a, p) => a + p.weight, 0) || 1;
    const bag = [], seen = new Set();
    const push = (q, w) => {
      const k = String(q.q || '').replace(/\s/g, '');
      if (seen.has(k)) return; // 两节课里出过同一题只算一次
      seen.add(k); bag.push(Object.assign({}, q, { _w: w }));
    };
    pools.forEach(p => {
      const want = Math.max(1, Math.round(total * p.weight / sum));
      p.qs.slice().sort(() => Math.random() - .5).slice(0, Math.min(want, p.qs.length)).forEach(q => push(q, p.weight));
    });
    // 还不够题数就从所有题里补（还是去重）
    if (bag.length < total) pools.forEach(p => p.qs.slice().sort(() => Math.random() - .5).forEach(q => { if (bag.length < total) push(q, p.weight); }));
    return bag.sort(() => Math.random() - .5).slice(0, total);
  }
  async function paperFor(course, cfg) {
    const notes = (await DB.byIndex('notes', 'courseId', course.id)).filter(n => n.study && (n.study.quiz || []).length);
    const pools = notes.map(n => ({
      note: n,
      weight: Math.max(0, Number((cfg.weights || {})[n.id] ?? 1)),
      qs: n.study.quiz.map((q, qi) => Object.assign({}, q, { noteId: n.id, noteTitle: n.title, courseId: course.id, qi })),
    })).filter(p => p.weight > 0 && p.qs.length);
    if (!pools.length) throw new Error('这门课还没有笔记生成过测验题（先去笔记里出一次测验）');
    const qs = pickWeighted(pools, Math.max(5, Math.min(60, cfg.count || 20)));
    return { qs, pools };
  }

  /* ==================== 9. 打包给别的 AI ==================== */
  function packPrompt(note, course, opts = {}) {
    const st = note.study || {};
    const parts = [];
    parts.push(`你是我的学习助教。下面是「${course ? course.name : '这门课'}」的课堂笔记资料，请基于它帮我${opts.task || '查漏补缺、出几道题考我'}。用中文回答，专业术语写成 中文（English）。`);
    if (opts.note !== false && note.markdown) parts.push(`\n## 笔记\n${note.markdown.slice(0, 14000)}`);
    if (opts.points !== false && (st.points || []).length) parts.push(`\n## 知识点（已掌握用 ✓）\n${st.points.map(p => `${(note.mastered || {})[p.id] ? '✓' : '·'} ${p.title}`).join('\n')}`);
    if (opts.wrong !== false && (note.wrong || []).length) {
      const w = (note.wrong || []).map(x => `- ${x.q}`).slice(0, 20);
      parts.push(`\n## 我做错过的题\n${w.join('\n')}`);
    }
    const td = (note.todo || []).filter(x => !x.done);
    if (opts.todo !== false && td.length) parts.push(`\n## 我还没搞懂的\n${td.map(x => `- ${x.t}`).join('\n')}`);
    parts.push('\n请先指出我最该补的 3 个地方，再给我讲解和练习。');
    return parts.join('\n');
  }

  /* ==================== 通用：一题一题的做题器（错题本 / 模考共用） ==================== */
  function runPaper(course, qs, minutes, opts = {}) {
    // 做到一半的卷子存在本机（opts.draftKey）：离开再回来接着做，限时只算真正在做的时间
    const key = opts.draftKey, was = opts.resume;
    const ans = was ? was.ans.slice() : new Array(qs.length).fill(null), L = 'ABCDEF';
    const end = minutes ? Date.now() + (was && was.left != null ? was.left : minutes * 60e3) : 0;
    let savedAt = 0, warned = false;
    const keep = () => {
      if (!key || ans.every(a => a === null)) return;
      savedAt = Date.now();
      DB.putBlob(key, { qs, ans, minutes, left: end ? Math.max(0, end - Date.now()) : null, at: savedAt }).catch(() => {
        if (!warned) toast('试卷进度没能保存，请先完成这次作答并检查设备空间', 6000);
        warned = true;
      });
    };
    if (key && !was) DB.delBlob(key).catch(() => {});
    const title = opts.title || '模拟考试';
    view.innerHTML = `<div class="head"><div><h1>${esc(title)}${course ? ' · ' + esc(course.name) : ''}</h1><div class="meta">${qs.length} 题${minutes ? ` · 限时 ${minutes} 分钟` : ' · 不限时'}${opts.meta ? ' · ' + esc(opts.meta) : ''}</div></div></div>
      <div class="card row paper-bar"><span class="grow hint" id="ex-progress" role="status"></span>
        ${minutes ? `<span class="clock" id="ex-clock">${fmtTime((end - Date.now()) / 1000)}</span>` : ''}
        <button class="btn small" id="ex-gap">找未答</button><button class="btn primary small" id="ex-submit">交卷</button></div>
      <div class="exam">${qs.map((q, i) => `<div class="card pad quiz" data-i="${i}" role="group" aria-labelledby="ex-q-${i}"><div class="qq" id="ex-q-${i}">${i + 1}. ${esc(q.q)} ${q.noteTitle ? `<span class="hint">· ${esc(q.noteTitle)}</span>` : ''}</div><div class="opts">${q.options.map((o, k) => `<button class="opt" data-k="${k}"><b>${L[k]}</b><span>${esc(o)}</span></button>`).join('')}</div></div>`).join('')}</div>`;
    const send = $('#ex-submit'), gap = $('#ex-gap'), progress = $('#ex-progress'), clock = $('#ex-clock');
    const cards = $$('.exam .quiz', view);
    let armed = false, lastGap = -1;
    const update = () => {
      armed = false;
      send.textContent = '交卷';
      const filled = ans.filter(a => a !== null).length;
      progress.textContent = `已答 ${filled} / ${qs.length}`;
      gap.hidden = filled === qs.length;
    };
    const jump = i => {
      lastGap = i;
      $('.opt', cards[i]).focus({ preventScroll: true });
      cards[i].scrollIntoView({ block: 'start' });
    };
    gap.onclick = () => {
      if (!ans.includes(null)) return;
      const i = ans.findIndex((a, k) => a === null && k > lastGap);
      jump(i < 0 ? ans.indexOf(null) : i);
    };
    cards.forEach((c, i) => {
      const options = $$('.opt', c);
      const select = () => options.forEach((b, k) => {
        b.classList.toggle('sel', ans[i] === k);
        b.setAttribute('aria-pressed', ans[i] === k);
      });
      select();
      options.forEach((b, k) => b.onclick = () => {
        if (ans[i] === k && !armed) return;
        ans[i] = k;
        select(); update(); keep();
      });
    });
    update();
    if (was && ans.includes(null)) jump(ans.indexOf(null));
    else window.scrollTo(0, 0);
    let tick = null;
    const submit = () => {
      if (tick) clearInterval(tick);
      if (!send.isConnected || send.disabled) return;
      send.disabled = true;
      const missed = qs.filter((q, i) => ans[i] !== q.answer);
      savePaper(qs, ans, opts.reviewOnly).catch(() => toast('错题本没能完整保存，请检查设备空间', 6000));
      if (key) DB.delBlob(key).catch(() => {});
      const score = qs.length - missed.length;
      const byNote = new Map();
      qs.forEach((q, i) => {
        const k = q.noteTitle || '其他';
        const b = byNote.get(k) || { n: 0, ok: 0 };
        b.n++; if (ans[i] === q.answer) b.ok++;
        byNote.set(k, b);
      });
      view.innerHTML = `<div class="head"><div><h1>成绩：${score} / ${qs.length}</h1><div class="meta">${Math.round(score / qs.length * 100)} 分 · ${missed.length ? '错题和未答题可单独重练' : '全部答对'}</div></div><div class="row">${missed.length ? `<button class="btn primary" id="ex-retry">只练错题（${missed.length}）</button>` : ''}${Nav.crumb('review', '复习', 'btn')}</div></div>
        ${byNote.size > 1 ? `<div class="card pad"><b>按 topic 看</b><div class="mk-rows">${[...byNote.entries()].map(([k, b]) => `<div class="mk-row"><span class="grow">${esc(k)}</span><span class="sb-bar green mk-bar"><i style="width:${Math.round(b.ok / b.n * 100)}%"></i></span><span class="hint">${b.ok}/${b.n}</span></div>`).join('')}</div></div>` : ''}
        <div class="exam">${qs.map((q, i) => `<div class="card pad quiz"><div class="qq">${i + 1}. ${esc(q.q)}</div><div class="opts">${q.options.map((o, k) => `<div class="opt ${k === q.answer ? 'right' : k === ans[i] ? 'wrong' : ''}"><b>${L[k]}</b><span>${esc(o)}</span></div>`).join('')}</div>
          <div class="explain ${ans[i] === q.answer ? 'ok' : 'bad'}"><b>${ans[i] === q.answer ? '对' : ans[i] === null ? '没答' : '错'}</b> · ${esc(q.explain || '')} ${q.noteId ? `<a href="#note-${q.noteId}~points">（${esc(q.noteTitle)}）</a>` : ''}</div></div>`).join('')}</div>`;
      // 只练本轮未答和答错的题，独立计分，不占用原模拟卷的续做草稿。
      if (missed.length) $('#ex-retry').onclick = () => runPaper(course, missed, 0, { title: '错题重练', reviewOnly: true });
      window.scrollTo(0, 0);
    };
    if (minutes) tick = setInterval(() => {
      if (!clock.isConnected) { clearInterval(tick); return; }
      const left = Math.max(0, end - Date.now());
      clock.textContent = fmtTime(left / 1000);
      if (!left) submit(); else if (Date.now() - savedAt > 10000) keep();
    }, 500);
    send.onclick = () => {
      const blank = ans.filter(a => a === null).length;
      if (blank && !armed) {
        armed = true;
        send.textContent = `剩 ${blank} 题未答，确认交卷`;
        return;
      }
      submit();
    };
  }

  const paperDraft = async key => {
    const d = await DB.getBlob(key).catch(() => null);
    return d && Array.isArray(d.qs) && Array.isArray(d.ans) && d.qs.length === d.ans.length &&
      d.qs.every(q => q && Array.isArray(q.options) && q.options.length) && d.ans.some(a => a !== null) ? d : null;
  };

  return {
    vocab, vocabPage, gradeWord, rateWord, deskWords, dueItems, vstats, addWord, screenWord,
    diffFile, diffAuto, levelRetry, levelWhy: id => levelFailed.get(id) || '', levelWaiting: id => levelQueued.has(id) && !levelFailed.has(id),
    confusedList, todoToggle, TODO,
    gatherMarks, buildMarks,
    buildTopics,
    priority, week,
    wrongAdd, wrongList,
    paperFor, pickWeighted, runPaper, paperDraft,
    packPrompt, DAY, weekStart,
  };
})();
