/* 听课本 — 界面与流程 */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const view = $('#view');

const ICON = {
  book: '<svg viewBox="0 0 24 24"><path d="M4 4.5A1.5 1.5 0 0 1 5.5 3H20v15H5.5A1.5 1.5 0 0 0 4 19.5z"/><path d="M4 19.5A1.5 1.5 0 0 0 5.5 21H20v-3"/><path d="M8 7h8M8 11h6"/></svg>',
  home: '<svg viewBox="0 0 24 24"><path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/></svg>',
  mic: '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  up: '<svg viewBox="0 0 24 24"><path d="M12 16V4M6 10l6-6 6 6M4 20h16"/></svg>',
  spark: '<svg viewBox="0 0 24 24"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/></svg>',
  chat: '<svg viewBox="0 0 24 24"><path d="M4 5h16v11H8l-4 4z"/><path d="M8 9h8M8 12h5"/></svg>',
  help: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M9.4 9.3a2.7 2.7 0 1 1 3.9 2.4c-.9.5-1.3 1-1.3 1.9"/><path d="M12 16.9v.1"/></svg>',
  star: '<svg viewBox="0 0 24 24"><path d="m12 3 2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/></svg>',
};
const COLORS = ['#2C47A5', '#2B7A4B', '#B5532A', '#7A4BB0', '#A23B62', '#1F7A8C', '#8A6D1F'];

const State = { courses: [], live: null, gens: new Map(), studyGens: new Set() };

/* ---------- 小工具 ---------- */
let toastTimer, toastAt = 0, toastLong = false;
function toast(msg, ms = 2800) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  toastAt = Date.now(); toastLong = ms >= 8000; placeToast();
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}
// 会压到问 AI 的输入框、生成窗口里「还不能生成」那行原因时，挪到它上面：不然刚打的字、发送按钮、原因都被盖住
function placeToast() {
  const t = $('#toast'); t.style.bottom = '';
  if (t.hidden) return;
  const a = t.getBoundingClientRect();
  const hit = $$('.chat-in, #g-est').map(x => x.getBoundingClientRect()).filter(r => r.height && r.left < a.right && r.right > a.left && r.top < a.bottom + 10 && r.bottom > a.top - 10);
  if (hit.length) t.style.bottom = Math.round(document.documentElement.clientHeight - Math.min(...hit.map(r => r.top)) + 10) + 'px';
}
/* 换页：上一页的提示条收掉，不然它说的事和眼前这一页对不上。两种留着：刚弹出来的（多半是「做好了」然后自动跳页）；
   写明要停 8 秒以上的（额度用完、写到一半断了），不属于哪一页，没看完不能丢 */
window.addEventListener('hashchange', () => {
  const t = $('#toast'); if (t.hidden) return;
  if (!toastLong && Date.now() - toastAt > 1000) { t.hidden = true; return; }
  setTimeout(placeToast, 400);   // 新页面画出来以后再看一眼位置
});
// 一段录音有几句话：「这里断网了」「没有听出字」那种记号行不算
const saidCount = s => ((s && s.segments) || []).filter(g => g && !g.gap && (g.en || g.zh)).length;
const fmtTime = s => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
const fmtSize = b => b > 1048576 ? (b / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB';
const fmtDate = t => new Date(t).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const courseCode = name => (name.match(/\b[A-Z]{3,4}\s?\d{4}\b/) || [''])[0].replace(/\s/, '');

/* AI 写的字是照着课件来的，课件里万一藏着网页代码，AI 可能原样抄进回答里。脚本 DOMPurify 本来就会去掉，这里再拦两类：
     · 能改页面样子、能骗人填东西的：样式、表单（一句 <style> 就能把整页变空白，而且回答会存下来，每次打开都这样）
     · 会自己去外面取东西的：图片地址里可以夹带笔记内容。外部图片换成一条链接，点了才打开；本站的、存在本机的照常显示 */
const MD_SAFE = { FORBID_TAGS: ['style', 'form', 'button', 'textarea', 'select', 'svg', 'math', 'video', 'audio', 'picture', 'source'], FORBID_ATTR: ['style', 'srcset', 'background', 'poster'] };
function plainImages(html) {
  if (!/<(img|input)/i.test(html)) return html;
  const t = document.createElement('template'); t.innerHTML = html;   // 放在 template 里的图片不会真的去加载
  $$('input:not([type=checkbox])', t.content).forEach(x => x.remove());   // 勾选清单的小方框留着
  $$('img', t.content).forEach(x => {
    const src = x.getAttribute('src') || '';
    let here = /^(data|blob):/i.test(src);
    try { here = here || new URL(src, location.href).origin === location.origin; } catch (e) {}
    if (here) return;
    const a = document.createElement('a');
    a.href = src; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = '图片：' + (x.getAttribute('alt') || src);
    x.replaceWith(a);
  });
  return t.innerHTML;
}
/* 样式类、编号和 data- 记号也能借用页面自己的样式和按钮：AI 抄来一句 class="modal" 就会铺满整屏、把「发送」盖住，而且会存下来。
   只留我们自己要用的：页码按钮（pref、data-ref、data-pg）和代码语言（language-…） */
function mdGuard() {
  const P = window.DOMPurify;
  if (mdGuard.on === P || !P.addHook) return;
  mdGuard.on = P;
  P.addHook('uponSanitizeAttribute', (node, d) => {
    const n = d.attrName;
    if (n === 'class') { d.attrValue = String(d.attrValue).split(/\s+/).filter(c => c === 'pref' || /^language-(?:[\w+#-]+|公式)$/.test(c)).join(' '); if (!d.attrValue) d.keepAttr = false; }
    else if (n === 'id' || n === 'name' || (n.startsWith('data-') && n !== 'data-ref' && n !== 'data-pg')) d.keepAttr = false;
  });
}
function md(text) {
  // 断网首次打开时第三方库可能未缓存。按纯文本安全显示，避免整页报错。
  if (!window.marked || !window.DOMPurify) return '<div style="white-space:pre-wrap">' + esc(text) + '</div>';
  mdGuard();
  const html = plainImages(DOMPurify.sanitize(marked.parse(text || '', { gfm: true, breaks: false }), MD_SAFE));
  return html.replace(/<table>/g, '<div class="tbl"><table>').replace(/<\/table>/g, '</table></div>');
}

function modal(html, onMount) {
  const m = $('#modal'), box = $('#modal-box');
  const trigger = m.hidden ? document.activeElement : modal.trigger;
  modal.trigger = trigger;
  box.className = 'box'; box.innerHTML = html; m.hidden = false; delete box.dataset.sync; delete box.dataset.syncui;
  box.scrollTop = 0;
  box.setAttribute('aria-label', $('h2', box)?.textContent || '听课本');
  const close = () => {
    if (modal.close !== close || m.hidden) return;
    m.hidden = true; box.innerHTML = ''; delete box.dataset.sync; delete box.dataset.syncui;
    m.onkeydown = m.onclick = box.oninput = null;
    if (trigger && trigger.isConnected) trigger.focus({ preventScroll: true });
  };
  modal.close = close;
  let dirty = false, armed = 0;
  box.oninput = e => {
    if (e.target.matches('textarea, input:not([type=search]), select, [contenteditable]')) { dirty = true; armed = 0; }
  };
  function dismiss() {
    if (dirty && Date.now() - armed > 3000) {
      armed = Date.now(); toast('改动还没保存。再按一次 Esc 或点空白处放弃改动。'); return;
    }
    close();
  }
  m.onclick = e => { if (e.target === m) dismiss(); };
  m.onkeydown = e => {
    if (e.defaultPrevented || e.isComposing) return;
    if (e.key === 'Escape') { e.preventDefault(); dismiss(); return; }
    if (e.key !== 'Tab') return;
    const items = $$('input,textarea,select,button,a[href],summary,[tabindex="0"]', box)
      .filter(x => !x.disabled && x.tabIndex >= 0 && x.getClientRects().length);
    const first = items[0], last = items[items.length - 1];
    if (!first) { e.preventDefault(); box.focus(); }
    else if (e.shiftKey && (e.target === first || e.target === box)) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && e.target === last) { e.preventDefault(); first.focus(); }
  };
  $$('[data-close]', box).forEach(b => b.onclick = close);
  onMount && onMount(box, close);
  if (!m.hidden && !box.contains(document.activeElement)) box.focus({ preventScroll: true });
  return close;
}

/* 删除这类操作：第一次点变成“确认删除”，3 秒内再点才执行 */
function confirmClick(btn, label, fn) {
  btn.onclick = async () => {
    if (btn.dataset.armed) { await fn(); return; }
    const old = btn.innerHTML; btn.dataset.armed = '1'; btn.textContent = label; btn.classList.add('danger');
    setTimeout(() => { if (btn.isConnected) { delete btn.dataset.armed; btn.innerHTML = old; btn.classList.remove('danger'); } }, 3000);
  };
}

// 请浏览器别在空间紧张时自动清掉听课本的数据（以前只在导入课件时申请，只录音、记笔记的人从没申请过）
try { if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {}); } catch (e) {}

function download(blob, filename) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  // iPad Safari 会先问「要下载吗」，点慢了链接已经作废就下载失败，所以留足时间
  setTimeout(() => URL.revokeObjectURL(a.href), 120000);
}

/* notes：写字的功能（笔记、问 AI、重点……）现在能不能用，Claude 和 DeepSeek 有一个就行，看 AI.textAI() */
function keysReady() { const s = Settings.load(); return { gemini: !!s.geminiKey, notes: AI.textAI(s).ready }; }
/* Claude 没额度时的一句话，没事时是空的。设置、开屏检查、主页、录音页都用它，话在 claude.js 里拼 */
const claudeEmpty = s => Claude.spent(s);
/* 写之前刚好没额度、换成 DeepSeek 写：进度条说一声，字数从头数（用在 AI.write 的 onSwitch 里） */
const swapPhase = (job, w) => job.phase(w.held ? `离 Claude 这个月的上限很近了，这次先用 ${w.label} 写` : `Claude 没额度了，改由 ${w.label} 来写`, 0, .05, { expectSec: 3 }).sub('');

/* ---------- 导航 ---------- */
async function loadCourses() {
  State.courses = (await DB.all('courses')).sort((a, b) => a.createdAt - b.createdAt);
  renderSide();
}

/* 正在录音时去了别的页面：顶上放一条「正在录音 · 回到录音」。以前只有侧栏里一个小标，手机和 iPad 竖屏上根本看不见，
   点「进入课堂」还会弹出新建用的窗口，像是没在录一样。录音页自己、和看得到录音栏的工作台不用放 */
function recBack(r) {
  const on = !!State.live && !/^(live|desk-)/.test(r), old = $('#rec-back');
  if (!on) { if (old) old.remove(); return; }
  const a = old || document.createElement('a');
  a.href = '#' + (State.live.noteId ? 'desk-' + State.live.noteId : 'live');
  if (old) return;
  a.id = 'rec-back'; a.className = 'noprint';
  a.innerHTML = '<i aria-hidden="true"></i><b>正在录音</b><span>回到录音</span>';
  if (State.live.noteId) a.addEventListener('click', () => { try { DeskPref.set({ right: true, rmin: false, rtab: 'live', one: 'right', split: false }); } catch (e) {} });   // 回到工作台时把录音那一栏露出来
  view.before(a);
}
function renderSide() {
  const r = location.hash.slice(1) || 'home';
  const items = [['home', '课程主页', ICON.home], ['review', '复习', ICON.book], ['ask', '问 AI', ICON.chat], ['settings', '设置', ICON.gear]];
  const isOn = id => r === id || (id === 'ask' && r.startsWith('ask')) || (id === 'review' && /^(review|vocab|wrong|marks)/.test(r)) || (id === 'settings' && r.startsWith('settings')) ||
    (id === 'home' && (r.startsWith('course') || r.startsWith('note') || r.startsWith('desk') || r.startsWith('session') || r.startsWith('live')));
  const rec = id => (id === 'home' && State.live ? ' rec' : '');   // 手机底栏、收窄的侧栏放不下字：一个红点
  $('#nav').innerHTML = items.map(([id, label, ic]) => `<a href="#${id}" class="${isOn(id) ? 'on' : ''}${rec(id)}" title="${label}">${ic}<span class="lbl">${label}</span>${id === 'home' && State.live ? ' <span class="pill bad">录音中</span>' : ''}</a>`).join('');
  $('#tabbar').innerHTML = items.map(([id, label, ic]) => `<a href="#${id}" class="${isOn(id) ? 'on' : ''}${rec(id)}">${ic}${label}</a>`).join('');
  $$('#nav a.on, #tabbar a.on').forEach(a => a.setAttribute('aria-current', 'page'));
  recBack(r);
  const short = c => (c.code || courseCode(c.name)).replace(/^[A-Z]+/, '') || c.name.slice(0, 2);
  // 当前在哪门课里（课程页、它的笔记、工作台、复习、录音、生词本、问 AI）：左边那门课一直高亮
  const direct = (r.match(/^course-([^~]+)/) || r.match(/^(?:vocab|marks|review)~([^~]+)/) || r.match(/^(?:ask|live)-([^~]+)/) || [])[1] || '';
  $('#side-courses').innerHTML = State.courses.map((c, i) => `<a style="--course:${DeskHome.color(c,i)}" aria-label="${esc(c.name)}" class="course-link ${direct === c.id ? 'on' : ''}" data-cid="${c.id}" href="#course-${c.id}" title="${esc(c.name)}"><span class="cshort">${esc(short(c))}</span><span class="lbl">${esc(DeskHome.title(c))}</span></a>`).join('') ||
    '<div class="course-link" style="color:var(--faint)">还没有课程</div>';
  if (!direct) {
    const m = r.match(/^(note|desk|review|session)-([^~]+)/);
    if (m) DB.get(m[1] === 'session' ? 'sessions' : 'notes', m[2]).then(x => {
      if (!x || (location.hash.slice(1) || 'home') !== r) return;
      const el = document.querySelector(`#side-courses [data-cid="${x.courseId}"]`); if (el) el.classList.add('on');
    }).catch(() => {});
  }
  const tog = $('#side-tog'); if (tog) tog.onclick = () => Device.toggleSide();
}


/* ---------- 返回：回到你真正来的那一页 ----------
   每条历史记录都编号（history.state.i），并在 sessionStorage 里记下每个编号对应的页面。
   页面里的「←」按钮：有上一页就等于浏览器后退（iPad 侧滑、Mac 的 ⌘[ 也一样）；
   直接打开链接、没有上一页时，才去这一页的「上级」，而且用 replace，不会多出一条历史。
   跳转（旧链接、找不到的笔记、删除后）一律 replace，后退时不会被弹回来。 */
const Nav = (() => {
  const KEY = 'tingkeben.navstack';
  let stack = [];
  try { stack = JSON.parse(sessionStorage.getItem(KEY) || '[]'); } catch (e) {}
  const save = () => { try { sessionStorage.setItem(KEY, JSON.stringify(stack.slice(-80))); } catch (e) {} };
  const idx = () => (history.state && typeof history.state.i === 'number') ? history.state.i : -1;
  function track(r) {
    let i = idx();
    if (i < 0) {
      // 新的一条记录：接在上一条后面（上一条的编号存在 lastIdx 里）
      i = Nav.lastIdx + 1;
      try { history.replaceState({ i }, '', location.href); } catch (e) {}
      stack.length = Math.min(stack.length, i);
    }
    stack[i] = r; Nav.lastIdx = i; save();
  }
  const prev = () => { const i = idx(); return i > 0 ? stack[i - 1] || null : null; };
  function go(hash) { location.hash = hash; }
  // 换掉当前这条记录（不新增历史）：replaceState 不会触发 hashchange，所以手动 route 一次
  function replace(hash) { const i = idx(); try { history.replaceState(i >= 0 ? { i } : null, '', '#' + hash); } catch (e) { location.replace('#' + hash); return; } route(); }
  function back(fallback) { if (prev()) history.back(); else replace(fallback || 'home'); }
  // 页面里切标签（课件 / 笔记 / 重点 / 测验…）也算一步：返回键先回到上一个标签，再回上一页
  function setTab(hash) {
    if (location.hash.slice(1) === hash) return;
    const i = idx() + 1;
    try { history.pushState({ i }, '', '#' + hash); } catch (e) { return; }
    stack.length = i; stack[i] = hash; Nav.lastIdx = i; save();
  }
  // 「←」上显示的名字：按上一页是什么页来叫
  function label(h) {
    if (!h || h === 'home') return '课程主页';
    const id = h.replace(/^[a-z]+-/, '').split('~')[0];
    if (h.startsWith('course-')) { const c = State.courses.find(x => x.id === id); return c ? c.name : '课程'; }
    if (h.startsWith('note-')) return '笔记';
    if (h.startsWith('desk-')) return '上课工作台';
    if (h.startsWith('review-')) return '复习笔记';
    if (h.startsWith('review')) return '复习';
    if (h.startsWith('session-')) return '录音';
    if (h.startsWith('live')) return '录音';
    if (h.startsWith('settings')) return '设置';
    if (h.startsWith('ask')) return '问 AI';
    if (h.startsWith('vocab')) return '生词本';
    if (h.startsWith('wrong')) return '错题本';
    if (h.startsWith('marks')) return '考前重点';
    return '上一页';
  }
  // 所有返回按钮都一样：「← 返回」= 回到上一步（和浏览器后退、iPad 侧滑、Mac ⌘[ 完全相同）。
  // 只有一打开就是这一页、前面什么都没有的时候，才去 fallback（这一页的上级）。
  function crumb(fallback, fallbackLabel, cls = 'crumb', inner) {
    const p = prev();
    const text = inner != null ? inner : '← 返回';
    return `<a class="${cls}" data-back="${esc(fallback)}" href="#${esc(p || fallback)}" title="${esc('返回' + (p ? '：' + label(p) : ''))}">${text}</a>`;
  }
  function reset() { stack = []; Nav.lastIdx = -1; }
  return { track, prev, back, replace, go, setTab, crumb, label, reset, lastIdx: -1 };
})();
/* 全局导航：每一页都在同一个位置（内容区左上角；工作台在顶栏最左边）放两个键
   「← 返回」回到上一层，「⌂ 主页」直接回课程主页。以前每页的返回键位置都不一样（左上 / 右边 / 只有一个箭头）。
   各页原来自带的返回链接留着当「上一层是哪」的依据，但不再显示。 */
const GNav = (() => {
  function html() {
    return `<div class="gnav noprint" id="gnav"><button class="gn-btn" id="gn-back" title="返回上一层">← 返回</button><button class="gn-btn" id="gn-home" title="回到课程主页" aria-label="回到课程主页">⌂ 主页</button></div>`;
  }
  function mount() {
    const r = location.hash.slice(1) || 'home';
    const old = document.getElementById('gnav');
    // 侧栏直达的顶层页（复习 / 问 AI / 设置）不放：侧栏本身就是导航，再放一组「返回 / 主页」是重复的。
    // 从课程页点进来的「问 AI」还是留着返回键。
    const top = r === 'home' || r === 'review' || r.startsWith('review~') || r === 'settings' || r === 'ask' || (r.startsWith('ask-') && !(Nav.prev() || '').startsWith('course-'));
    if (top) { if (old) old.remove(); return; }
    const host = view.querySelector('.desk-top, .live-top') || view;   // 工作台、正在录音：并进顶上那一条，不单独占一行
    if (old && old.parentNode === host && host.firstElementChild === old) return;
    if (old) old.remove();
    host.insertAdjacentHTML('afterbegin', html());
    $('#gn-back').onclick = () => { const a = view.querySelector('a[data-back]'); Nav.back(a ? a.dataset.back : 'home'); };
    $('#gn-home').onclick = () => Nav.go('home');
  }
  // 页面自己重画（切标签、生成完刷新）时也要补上
  new MutationObserver(() => { if (!document.getElementById('gnav') || !view.contains(document.getElementById('gnav'))) mount(); }).observe(view, { childList: true });
  // 注意：mount 自己判断这一页要不要放，顶层页会直接跳过
  return { mount };
})();
document.addEventListener('click', e => {
  const a = e.target.closest && e.target.closest('a[data-back]');
  if (!a || e.metaKey || e.ctrlKey || e.button) return;
  e.preventDefault(); Nav.back(a.dataset.back);
});

async function route() {
  SessionPlayer.close();
  const r = location.hash.slice(1) || 'home';
  Nav.track(r);
  view.dataset.page = r.split(/[-~]/)[0];
  document.body.classList.toggle('desk-mode', r.startsWith('desk-'));
  document.body.classList.toggle('review-mode', r.startsWith('review-'));
  renderSide();
  window.scrollTo(0, 0);
  try {
    if (r === 'home') await renderHome();
    else if (r === 'settings' || r.startsWith('settings~')) renderSettings(r.split('~')[1] || '');
    else if (r === 'live' || r.startsWith('live-')) await renderLive(r.startsWith('live-') ? r.slice(5) : null);
    else if (r.startsWith('course-')) { const [id, tab] = r.slice(7).split('~'); await renderCourse(id, tab || 'files'); }
    else if (r.startsWith('note-')) { const [id, tab] = r.slice(5).split('~'); await renderNote(id, tab || 'note'); }
    else if (r.startsWith('desk-')) await renderDesk(r.slice(5));
    else if (r === 'review' || r.startsWith('review~')) await renderReview(r.split('~')[1] || '');
    else if (r === 'vocab' || r.startsWith('vocab~')) { const p = r.split('~'); await renderVocab(p[1] || '', p[2] || 'card'); }
    else if (r === 'wrong' || r.startsWith('wrong~')) await renderWrong(r.split('~')[1] || '');
    else if (r === 'marks' || r.startsWith('marks~')) await renderMarks(r.split('~')[1] || '');
    else if (r.startsWith('review-')) { const [id, tab] = r.slice(7).split('~'); await renderReviewNote(id, tab || 'note'); }
    else if (r === 'ask' || r.startsWith('ask-')) await renderAsk(r.slice(4) || null);
    else if (r.startsWith('session-')) await renderSession(r.slice(8));
    else await renderHome();
  } catch (e) {
    console.error(e);
    view.innerHTML = `<div class="empty"><strong>页面出错了</strong>刷新一下试试；还不行就回主页重新进来。<div class="row" style="justify-content:center;margin-top:10px"><button class="btn" onclick="location.reload()">刷新</button><a class="btn" href="#home">回主页</a></div><details style="margin-top:10px"><summary class="hint">出错详情（给开发者看）</summary><div class="hint">${esc(e && e.message || String(e))}</div></details></div>`;
  }
  GNav.mount();
  // 每次换页让内容重新淡入（上课工作台是全屏网格，CSS 里已经排除）
  view.classList.remove('tk-in');
  void view.offsetWidth;
  view.classList.add('tk-in');
  // 入场动画只在换页时播一次：播完就摘掉，否则页面里每次局部重画（答题、标已掌握、切标签）卡片都会再闪一遍
  clearTimeout(route.inT);
  route.inT = setTimeout(() => view.classList.remove('tk-in'), 700);
}
window.addEventListener('hashchange', route);

/* ---------- 主页 ---------- */
function renderHome() { return DeskHome.render(); }
/* 主页只留一条提示：按「最挡路」的顺序挑一条，点 × 关掉就不再烦 */
function homeHint(k) {
  let done = {};
  try { done = JSON.parse(localStorage.getItem('tingkeben.hints') || '{}'); } catch (e) {}
  const items = [];
  // Claude key 填了、只是没额度，又没有 DeepSeek 顶：不能说成「还没配置」。记号带上日期，下个月再用完还会提醒
  const empty = k.notes ? '' : claudeEmpty();
  if (empty) items.push({ id: 'empty-' + Claude.budget().nextText, t: empty, s: '填一个 DeepSeek key，以后就能自动接上。', cta: '去设置', href: '#settings~ai' });
  else if (Settings.load().newClaude && AI.textAI().id === 'claude') {
    // 升级后自动改成先用 Claude 的（见 db.js 的 migrated6）：要花美元，得说一声
    const b = Claude.budget();
    items.push({ id: 'claude6', t: '现在默认用 Claude', s: `笔记、问 AI 这些${b.on ? `每月最多花 ${b.cap} 美元，用完${Settings.load().deepseekKey ? '自动换 DeepSeek' : '就停下来'}` : '按用量付美元'}。要改去「设置 → AI 和 API key」。`, cta: '去看看', href: '#settings~ai' });
  } else if (!k.notes) items.push({ id: 'guide', t: '配置 AI 笔记', s: '手写与本地导入无需配置。', cta: '开始', act: 'guide' });
  if ((!k.notes && !empty) || !k.gemini) items.push({ id: 'key', t: 'AI 服务设置', s: `${!k.notes && !empty ? '生成笔记要 Claude 或 DeepSeek（有一个就行）' : ''}${!k.notes && !empty && !k.gemini ? '，' : ''}${!k.gemini ? '实时转写要 Gemini' : ''}。可在设置里配置。`, cta: '去设置', href: '#settings~ai' });
  if (!Sync.ready()) items.push({ id: 'sync', t: '云同步没开', s: '登录之后 Mac 和 iPad 的课程、笔记、录音会自动对上（没登录也能正常用）。', cta: '登录', act: 'login' });
  const pick = items.find(x => !done?.[x.id]);
  if (!pick) return '';
  return `<div class="hint-strip" data-hint="${pick.id}">
    <div class="grow"><b>${esc(pick.t)}</b> <span class="hint">${esc(pick.s)}</span></div>
    ${pick.href ? `<a class="btn small primary" href="${pick.href}">${esc(pick.cta)}</a>` : `<button class="btn small primary" data-hint-act="${pick.act}">${esc(pick.cta)}</button>`}
    <button class="btn small ghost" data-hint-x aria-label="不再提示">✕</button>
  </div>`;
}

/* 点了「标记重点」：按钮自己写上记在几分几秒，过一会儿变回来。不弹提示条：它正好压着最新那两行字幕。
   按钮宽度先钉住，旁边的「没听懂」不会挪到手指底下 */
function flashMark(btn, t, lead = '✓ ') {
  if (!btn._word) { btn._word = btn.innerHTML; btn.setAttribute('aria-live', 'polite'); btn.style.width = btn.getBoundingClientRect().width + 'px'; btn.style.flex = 'none'; }
  btn.classList.add('marked'); btn.textContent = lead + fmtTime(t);
  clearTimeout(btn._tm);
  btn._tm = setTimeout(() => { btn.innerHTML = btn._word; btn._word = null; btn.style.width = btn.style.flex = ''; btn.classList.remove('marked'); }, 1800);
}

/* 新手引导：4 步，做到哪一步记在本机（tingkeben.guide），关掉再打开接着做 */
const SITE_HELP = 'https://yuenkit122.github.io/tingkeben/download/';
function setupGuide(step) {
  const mem = () => { try { return JSON.parse(localStorage.getItem('tingkeben.guide') || '{}'); } catch (e) { return {}; } };
  const remember = patch => { try { localStorage.setItem('tingkeben.guide', JSON.stringify(Object.assign(mem(), patch))); } catch (e) {} };
  const done = () => { const s = Settings.load(), m = mem(); return [AI.textAI(s).ready, !!s.geminiKey || !!m.skip2, Sync.ready() || !!m.skip3 || !!m.built, Sync.ready() || !!m.skip3]; };
  const close = modal('', () => {});
  const box = $('#modal-box');
  // 第一步：Claude 是主力，DeepSeek 是备用，有一个就能用。默认先显示 Claude；自己选了 DeepSeek、只填了 DeepSeek、或者 Claude 没额度要填备用的，先显示 DeepSeek
  let via = (s => (s.textProvider === 'deepseek' || (s.deepseekKey && !s.claudeKey) || claudeEmpty(s) ? 'deepseek' : 'claude'))(Settings.load());
  const NAMES = ['文字 AI 的 key', 'Gemini key（可选）', '建自己的云（可选）', '登录云同步'];
  const paint = (i) => {
    const d = done();
    if (i == null) { i = mem().at != null && !d[mem().at] ? mem().at : d.findIndex(x => !x); if (i < 0) i = 4; }
    if (i < 4) remember({ at: i });
    const s = Settings.load(), b = Claude.budget(s);
    const head = `<h2>新手引导</h2><div class="row" style="gap:6px;flex-wrap:wrap">${NAMES.map((n, k) => `<button class="btn small ${k === i ? 'primary' : 'ghost'}" data-go="${k}">${d[k] ? '✓' : k + 1} ${n}</button>`).join('')}</div>`;
    const foot = (extra = '') => `<div class="hint" id="sg-msg"></div><div class="row" style="justify-content:space-between"><button class="btn ghost" id="sg-x">先到这，下次接着做</button><span>${extra}</span></div>`;
    const keyStep = (id, val, ph) => `<div class="field"><label for="${id}">粘贴到这里</label><input id="${id}" type="password" autocomplete="off" spellcheck="false" value="${esc(val || '')}" placeholder="${ph}"></div>`;
    const body = [
      () => `<p style="margin:0">整理笔记、问 AI、复习出题、翻译课件都靠它。<b>Claude 和 DeepSeek 有一个就行</b>，都填最稳：平时用 Claude，额度用完自动换 DeepSeek。按用量付费，钱直接付给那一家。</p>
        <div class="seg" role="group" aria-label="选一家" style="margin-top:10px;flex:none">${[['claude', 'Claude · 主力'], ['deepseek', 'DeepSeek · 备用']].map(([v, t]) => `<button type="button" data-via="${v}" class="${v === via ? 'on' : ''}" aria-pressed="${v === via}">${t}</button>`).join('')}</div>
        ${via === 'claude' ? `<ol class="steps">
          <li>打开 <a href="https://platform.claude.com" target="_blank" rel="noopener">platform.claude.com</a>，注册、登录。有些国家和地区用不了，打不开就用 DeepSeek。</li>
          <li>在 Billing 里充值，付美元。有些 claude.ai 会员每月送 API 额度，先去 claude.ai 的「设置 → Billing」领，就不用另外充。</li>
          <li>新建一个 API key，马上复制，粘贴到下面。</li>
        </ol>${keyStep('sg-cl', s.claudeKey, 'Claude 的 API key')}<p class="hint" style="margin:6px 0 0">测试会真的发一次最小的请求，花不到一分钱。通过以后，写字的功能就用 Claude，${b.on ? `每月最多花 ${b.cap} 美元` : '现在没有设每月上限'}（在「设置 → AI 和 API key」里能改）。用完要有人接手的话，点回这一步再填一个 DeepSeek key。</p>${foot('<button class="btn primary" id="sg-ok">测试并保存</button>')}` : `<ol class="steps">
          <li>打开 <a href="https://platform.deepseek.com" target="_blank" rel="noopener">platform.deepseek.com</a>，用手机号或邮箱注册、登录。</li>
          <li>左边「充值」，充一点钱，十块钱能用很久（可能要先实名认证，付款方式以页面为准）。</li>
          <li>左边「API keys」→「创建 API key」→ 起个名字 → 创建。</li>
          <li>弹出的 key（<code>sk-</code> 开头）<b>只显示一次</b>，马上复制，粘贴到下面。</li>
        </ol>${keyStep('sg-ds', s.deepseekKey, 'sk-…')}${s.claudeKey && s.textProvider === 'claude' ? '<p class="hint" style="margin:6px 0 0">你已经填了 Claude key，这个当备用：平时还是用 Claude，额度用完自动换它。想一直用 DeepSeek，去「设置 → AI 和 API key」的「文字 AI 用哪家」里选。</p>' : ''}${foot('<button class="btn primary" id="sg-ok">测试并保存</button>')}`}`,
      () => `<p style="margin:0">上课录音的实时转写要用它，有免费额度。不录音可以跳过，以后在「设置」里再填。Google 的服务在中国大陆的网络直接连不上。</p>
        <ol class="steps">
          <li>打开 <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a>，用 Google 账号登录。</li>
          <li>点「Create API key」，复制生成的 key，粘贴到下面。</li>
        </ol>${keyStep('sg-gm', s.geminiKey, 'AQ.… 或 AIza…')}${foot('<button class="btn" id="sg-skip">跳过</button> <button class="btn primary" id="sg-ok">测试并保存</button>')}`,
      () => `<p style="margin:0">只有一台设备就跳过。想让电脑和 iPad 自动同步，要用自己的 Cloudflare 账号建一个云服务（免费 10 GB，开通要绑卡或 PayPal，约 15 分钟），数据只在你自己手里。</p>
        <ol class="steps">
          <li>注册 <a href="https://dash.cloudflare.com/sign-up" target="_blank" rel="noopener">Cloudflare</a> → 开通 R2 → 建存储桶 <code>tingkeben</code>。</li>
          <li>Workers 和 Pages → 创建「Hello World」，名字 <code>tingkeben-cloud</code> → 编辑代码，换成 <a href="${SITE_HELP}worker.js" target="_blank" rel="noopener">worker.js</a> 的内容 → 部署。</li>
          <li>Worker 设置：绑定 R2 存储桶，变量名 <code>BUCKET</code>；加机密 <code>APP_PASSWORD</code>（你定的密码，至少 10 位）。</li>
          <li>浏览器打开 Worker 的网址，看到 <code>"ready":true</code> 就好了。</li>
        </ol>
        <div class="hint">每一步点哪里的详细说明：<a href="${SITE_HELP}#cloud" target="_blank" rel="noopener">打开完整教程</a></div>${foot('<button class="btn" id="sg-skip">不用云，跳过</button> <button class="btn primary" id="sg-ok">建好了，下一步</button>')}`,
      () => Sync.ready() ? `<p style="margin:0">云同步已经登录，这台设备会自动同步。</p>${foot('<button class="btn primary" id="sg-ok">完成</button>')}`
        : `<p style="margin:0">用上一步建好的云服务登录。<b>云服务网址</b>填 Worker 的网址，<b>用户名留空</b>，<b>密码</b>填 <code>APP_PASSWORD</code>。登录一次管 180 天，网址会记住，不用每次输。</p>${foot('<button class="btn" id="sg-skip">不用云，跳过</button> <button class="btn primary" id="sg-ok">去登录</button>')}`,
      () => `<p style="margin:0"><b>都配好了。</b>${Sync.ready() ? '云同步已登录。' : '没开云同步，数据只在这台设备上，以后想开在「设置 → 云同步」。'}</p><p>接下来：${(typeof Ext !== 'undefined' && Ext.builtIn && Ext.builtIn()) ? '点主页右上角「从 Moodle 同步」拉课件，或者' : ''}点「新建课程」，把 PDF / PPT 拖进去。</p><div class="row" style="justify-content:flex-end"><button class="btn primary" id="sg-x">开始用</button></div>`,
    ][i]();
    box.innerHTML = head + `<h3 style="margin:14px 0 6px">${i < 4 ? `第 ${i + 1} 步 · ${NAMES[i]}` : '完成'}</h3>` + body;
    const msg = (t, bad) => { const m = $('#sg-msg', box); if (m) { m.textContent = t; m.style.color = bad ? 'var(--danger)' : ''; } };
    $$('[data-go]', box).forEach(b => b.onclick = () => paint(Number(b.dataset.go)));
    $$('[data-via]', box).forEach(b => b.onclick = () => { via = b.dataset.via; paint(0); });
    const x = $('#sg-x', box); if (x) x.onclick = () => { close(); route(); };
    const sk = $('#sg-skip', box); if (sk) sk.onclick = () => { remember(i === 1 ? { skip2: 1 } : { skip3: 1 }); paint(i === 1 ? 2 : 4); };
    const ok = $('#sg-ok', box); if (!ok) return;
    ok.onclick = async () => {
      if (i === 0 || i === 1) {
        const cl = !i && via === 'claude', v = $(i ? '#sg-gm' : cl ? '#sg-cl' : '#sg-ds', box).value.trim();
        if (!v) { msg('先把 key 粘贴进来', true); return; }
        Settings.save({ [i ? 'geminiKey' : cl ? 'claudeKey' : 'deepseekKey']: v });
        ok.disabled = true; msg('测试中…');
        try {
          if (i) await AI.testGemini();
          else if (cl) { await Claude.test(); Settings.save({ textProvider: 'claude' }); }   // 在这里选了 Claude、又测通了，就是要用它
          else {
            const r = await AI.testDeepseek();
            // 不改 textProvider：多半是来填备用的，悄悄把 Claude 停了会吓一跳。没填 Claude key 的本来就会用 DeepSeek
            if (r.balance && Number(r.balance.total_balance) <= 0) { msg('key 是对的，但余额是 0，先去 DeepSeek 平台充值，不然用不了。key 已保存。', true); ok.disabled = false; ok.textContent = '下一步'; ok.onclick = () => paint(1); return; }
          }
          paint(i + 1);
        } catch (e) { msg('✗ ' + e.message + '（key 已保存，可以改了再试）', true); ok.disabled = false; }
      } else if (i === 2) { remember({ built: 1, skip3: 0 }); paint(3); }
      else if (i === 3) { if (Sync.ready()) paint(4); else { close(); cloudLoginModal(() => setupGuide(4)); } }
    };
  };
  paint(step);
}

function scheduleModal() {
  function refreshSchedule() {
    if ($('.study-home')) renderHome();
    const chip = $('a[href="#settings~schedule"] .pill');
    if (chip) chip.textContent = Schedule.load().length ? Schedule.load().length + ' 节课' : '还没填';
    scheduleModal();
  }
  const rows = Schedule.load().slice().sort((a, b) => a.day - b.day || String(a.start).localeCompare(String(b.start)));
  modal(`<div class="row"><h2 class="grow">课表</h2><button class="btn small" data-close>关闭</button></div>
    ${rows.length ? `<div class="sched-list">${rows.map(e => `<div class="sched-item"><span class="sched-day">${Schedule.DAY[e.day] || ''}</span><span class="sched-time">${esc(e.start)}–${esc(e.end)}</span><span class="grow">${esc(Schedule.courseName(e))}${e.room ? ` <span class="hint">${esc(e.room)}</span>` : ''}</span><button class="btn small ghost" data-sc-del="${esc(e.id)}" aria-label="删除这节">✕</button></div>`).join('')}</div>` : '<div class="hint" style="margin:10px 0">还没有课。添加后，首页会显示下一节课，到点提醒你开录。</div>'}
    <div class="row" style="justify-content:space-between;margin-top:16px;gap:10px;flex-wrap:wrap">
      <label class="switch" style="margin:0"><input type="checkbox" id="sc-remind" ${Schedule.remindOn() ? 'checked' : ''}>开课前 10 分钟提醒</label>
      <button class="btn primary small" id="sc-add2">＋ 添加</button>
    </div>
    <div class="hint" style="margin-top:8px">提醒用的是页面里的定时器：Mac 上听课本开着就行（挂在后台也可以）；iPad / 手机上只有听课本在前台时才会提醒，切到别的 App 就不响了。重要的课建议同时在系统日历里设提醒。</div>`, box => {
    $$('[data-sc-del]', box).forEach(b => confirmClick(b, '删除', () => { Schedule.remove(b.dataset.scDel); refreshSchedule(); }));
    $('#sc-add2', box).onclick = () => Schedule.addModal(refreshSchedule);
    $('#sc-remind', box).onchange = async e => {
      if (!e.target.checked) { Schedule.setRemind(false); return; }
      const p = await Schedule.askNotify();
      Schedule.setRemind(true);
      if (p === 'denied') toast('浏览器通知被拒绝了，只能在页面里提醒', 6000);
      else if (p === 'granted') toast('已开启，开课前 10 分钟提醒');
      else toast('已开启。这个浏览器发不了系统通知（iPad 要先「添加到主屏幕」），只会在听课本页面里弹提示', 7000);
    };
  });
}
function weekPrep(files) {
  const rows = State.courses.map(c => {
    const fs = files.filter(f => f.courseId === c.id && f.status === 'ready' && weekOf(f).n < 800 && phaseOf(f) !== '作业考试');
    if (!fs.length) return null;
    const wk = Math.max(...fs.map(f => weekOf(f).n));
    return { c, wk, fs: sortFiles(fs.filter(f => weekOf(f).n === wk)).slice(0, 4) };
  }).filter(Boolean);
  if (!rows.length) return '';
  return `<div class="card pad"><div class="row" style="justify-content:space-between"><b>课前 5 分钟预习</b><span class="hint">每门课最新一周的课件，点开看预习卡和术语表</span></div>
    <div class="prep-grid">${rows.map(r => `<div class="prep-course"><div class="hint"><b style="color:var(--ink)">${esc(r.c.code || r.c.name)}</b> · Week ${r.wk}</div>${r.fs.map(f => `<button class="prep-file" data-prep="${f.id}">${phaseOf(f) ? `<span class="tag ${phaseOf(f) === '预习' ? 'pre' : 'cls'}">${phaseOf(f)}</span>` : ''}<span class="grow">${esc(f.name.replace(/\.[^.]+$/, ''))}</span>${f.prep ? '<span class="pill ok">已备好</span>' : '<span class="pill mute">生成</span>'}</button>`).join('')}</div>`).join('')}</div></div>`;
}
/* 难度预判：哪 3 页最难、为什么、怎么读 */
function diffModal(f, course) {
  const h = f.hard;
  if (!h) return;
  modal(`<h2>这份课件最难的地方</h2>
    <p class="hint" style="margin:0">${esc(h.overall || '')}</p>
    <div class="hard-list">${h.pages.map(p => `<div class="hard-item"><span class="hard-p">P${p.page}</span><div class="grow"><b>为什么难</b><div class="hint">${esc(p.why)}</div></div><button class="btn small" data-page="${p.page}">打开这一页</button></div>`).join('')}</div>
    ${h.tips && h.tips.length ? `<div class="hard-tips"><b>怎么读这几页</b><ul>${h.tips.map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>知道了</button></div>`, (box, close) => {
    $$('[data-page]', box).forEach(b => b.onclick = () => {
      const page = Number(b.dataset.page);
      close();
      openDocModal(f.id);
      // 阅读器是异步渲染的，等它把页画出来再滚过去
      let tries = 0;
      const jump = () => {
        const el = document.querySelector(`#dv-host .pdfpage[data-p="${page}"]`);
        if (el) { el.scrollIntoView({ block: 'start', behavior: 'smooth' }); return; }
        if (tries++ < 20) setTimeout(jump, 200);
      };
      setTimeout(jump, 300);
    });
  });
}

async function openDocModal(fileId, mode, page) {
  const full = await DB.get('files', fileId); if (!full) return;
  const course = await DB.get('courses', full.courseId);
  DeskHome.opened('课件', full.id);
  modal(`<div class="row"><h2 class="grow">${esc(full.name)}</h2><button class="btn small" data-close>关闭</button></div><div class="doc-modal" id="dv-host"></div>`, box => { box.classList.add('wide'); const h = $('#dv-host', box); h._mode = mode || 'orig'; mountDocViewer(h, full, { course }); });
  // page：一打开就翻到那一页。课件要先读出页数才画得出来，等它画好再翻
  for (let i = 0; page && i < 60; i++) {
    await new Promise(r => setTimeout(r, 100));
    const h = $('#dv-host'); if (!h || $('#modal').hidden) return;
    if (!$(`[data-p="${page}"]`, h) || !h.dataset.page) continue;
    document.dispatchEvent(new CustomEvent('tkb-goto-page', { detail: { page } }));
    return;
  }
}
function examCountdown(d) {
  const days = Math.round((new Date(d + 'T00:00:00') - new Date(new Date().toDateString())) / 86400000);
  return days > 0 ? `还有 ${days} 天` : days === 0 ? '就是今天' : '已结束';
}
function noteItem(n) {
  const c = State.courses.find(x => x.id === n.courseId);
  const st = n.status === 'generating' || State.gens.has(n.id) ? '<span class="pill">生成中</span>' : n.status === 'error' ? '<span class="pill bad">失败</span>' : '';
  const pg = Study.progress(n);
  return `<a class="item" href="#note-${n.id}"><div class="grow"><div class="t">${esc(n.title)}</div><div class="s">${esc(c ? c.name : '')} · ${fmtDate(n.createdAt)}${pg.total ? ` · 掌握 ${Math.round(pg.done / pg.total * 100)}%` : ''}${noteSessionIds(n).length ? ' · 含录音' : ''}</div></div>${st}<button class="del-x ren-x" data-rename="note:${n.id}" title="重命名这份笔记" aria-label="重命名这份笔记"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4"/></svg></button><button class="del-x" data-del-note="${n.id}" title="删除这份笔记" aria-label="删除这份笔记"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 002 2h6a2 2 0 002-2l1-12M9 7V4h6v3"/></svg></button></a>`;
}

function courseModal(course) {
  const isNew = !course;
  course = course || { name: '', examDate: '', glossary: [] };
  modal(`
    <h2>${isNew ? '新建课程' : '课程设置'}</h2>
    <div class="field"><label for="c-name">课程名称</label><input id="c-name" type="text" value="${esc(course.name)}" placeholder="例如 MMD1010 Accounting 101"><span class="hint">建议用 Moodle 上的名字，带上课程代码</span></div>
    <div class="field"><label for="c-exam">考试日期（可不填）</label><input id="c-exam" type="date" value="${esc(course.examDate || '')}"></div>
    <div class="field"><label for="c-terms">专业词（可不填）</label><textarea id="c-terms" placeholder="用逗号分开，例如 accrual basis, double entry, GST">${esc((course.glossary || []).join(', '))}</textarea><span class="hint">选逐字听写时会把这些词交给识别服务，翻译成中文时也会参考。导入课件后会自动从课件里挑词，这里只需补充漏掉的。</span></div>
    <details class="asr-rules" ${course.speechRules?.length ? 'open' : ''}>
      <summary>听写纠错 · <span id="c-rule-count">${course.speechRules?.length || 0}</span> 条</summary>
      <div class="field"><label for="c-rules">每行填写一组「误听 → 正确写法」</label>
        <textarea id="c-rules" rows="3" placeholder="a cruel basis → accrual basis">${esc((course.speechRules || []).map(r => r.from+' → '+r.to).join('\n'))}</textarea>
        <span class="hint">只用于这门课之后的听写，原有录音不变。英文按整词匹配，不区分大小写。最多 50 条，也可用 -&gt; 分隔。在录音回看页改错词后点「记住」的，也会记在这里，不想要了删掉那一行就行。</span></div>
    </details>
    <div class="row" style="justify-content:space-between">
      ${isNew ? '<span></span>' : '<button class="btn danger small" id="c-del">删除这门课</button>'}
      <div class="row"><button class="btn" data-close>取消</button><button class="btn primary" id="c-save">${isNew ? '创建' : '保存'}</button></div>
    </div>`, (box, close) => {
    $('#c-rules', box).oninput = e => { $('#c-rule-count',box).textContent = e.target.value.split(/\n/).filter(x => x.trim()).length; };
    $('#c-name', box).focus();
    $('#c-save', box).onclick = async () => {
      const name = $('#c-name', box).value.trim();
      if (!name) { toast('先填课程名称'); return; }
      const speechRules = [];
      const seen = new Set();
      for (const line of $('#c-rules',box).value.split(/\n/)) {
        if (!line.trim()) continue;
        const pair = line.split(/→|->/).map(v => v.trim().replace(/\s+/g,' '));
        if (pair.length !== 2 || pair.some(t => !t || t.length > 80) || speechRules.length >= 50 || seen.has(pair[0].toLowerCase())) {
          toast('请按「误听 → 正确写法」每行写一条。误听不能重复，每侧最多 80 字，最多 50 条。',6000);
          $('#c-rules',box).closest('details').open = true;
          $('#c-rules',box).focus(); return;
        }
        seen.add(pair[0].toLowerCase()); speechRules.push({from:pair[0],to:pair[1]});
      }
      const c = Object.assign({}, course, {
        speechRules,
        id: course.id || DB.uid('c_'), name, code: courseCode(name), examDate: $('#c-exam', box).value,
        glossary: $('#c-terms', box).value.split(/[,，\n]/).map(s => s.trim()).filter(Boolean),
        createdAt: course.createdAt || Date.now(), color: course.color || COLORS[State.courses.length % COLORS.length],
      });
      const save = $('#c-save', box); save.disabled = true;
      try {
        if (isNew) await DB.put('courses', c);
        else if (!await DB.patch('courses', c.id, cur => {
          cur.name = c.name; cur.code = c.code; cur.glossary = c.glossary; cur.speechRules = c.speechRules; cur.examDate = c.examDate;
        })) { toast('这门课已被删除'); close(); return; }
        await loadCourses();
      } catch (e) { save.disabled = false; toast('课程保存失败，请检查本机存储空间后重试'); return; }
      if (!save.isConnected) return;
      close();
      if (isNew) location.hash = 'course-' + c.id; else route();
    };
    const del = $('#c-del', box);
    if (del) confirmClick(del, '再点一次：删除课程和里面所有课件、笔记、录音', async () => { await deleteCourse(course.id); close(); });
  });
}

/* ---------- 课程页 ---------- */
async function renderCourse(id, tab) {
  const here = location.hash;
  const hasTodos = typeof Todos !== 'undefined';   // 老师交代的事总表（todos.js）
  if (!['files','notes','sessions'].concat(hasTodos ? ['todos'] : []).includes(tab)) tab = 'files';
  const [course, files, notes, sessions] = await Promise.all([DB.get('courses', id),
    ...['files','notes','sessions'].map(store => tab === store
      ? DB.byIndex(store, 'courseId', id) : DB.count(store, 'courseId', id).then(length => ({ length })))]);
  if (here !== location.hash || here.slice(1).split('~')[0] !== 'course-' + id) return;
  if (!course) { Nav.replace('home'); return; }
  DeskHome.opened('课程',id);
  if (State.selectedCourse !== id) { State.selected = []; State.selectedCourse = id; }
  view.innerHTML = `
    <div>
      ${Nav.crumb('home', '课程主页')}
      <div class="head course-heading">
        <div class="grow subject-name">${DeskHome.book(course)}<div><h1>${esc(DeskHome.title(course))} <button class="del-x ren-x" data-rename="course:${course.id}" title="重命名这门课" aria-label="重命名这门课"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4"/></svg></button></h1><div class="meta">${[course.code,course.examDate && `考试 ${course.examDate} · ${examCountdown(course.examDate)}`].filter(Boolean).map(esc).join(' · ')}</div></div></div>
        <!-- 常用的放外面：上课、生成笔记、问 AI；考前才用的收进「考前复习」；设置和删除收进「⋯」 -->
        <div class="row"><a class="btn small" href="#ask-${id}" title="AI 读这门课所有笔记、掌握情况和截止日期">${ICON.chat}问 AI</a>
          <details class="more"><summary class="btn small">考前复习</summary><div class="more-menu"><button id="c-points">知识点总结</button><button id="c-mock">模拟考试</button><a href="#vocab~${id}">生词本</a><a href="#marks~${id}">考前重点</a></div></details>
          <details class="more"><summary class="btn small" aria-label="更多" title="课程设置 / 删除">⋯</summary><div class="more-menu"><button data-rename="course:${id}">重命名</button><button id="c-edit">课程设置</button><button class="danger-text" data-keep data-del-course="${id}">删除课程</button></div></details>
          <button class="btn" id="c-desk">${ICON.mic}上课</button><button class="btn primary" id="c-gen">${ICON.spark}生成笔记</button></div>
      </div>
    </div>
    <div class="tabs course-tabs">
      <button data-tab="files" class="${tab === 'files' ? 'on' : ''}">课件 ${files.length}</button>
      <button data-tab="notes" class="${tab === 'notes' ? 'on' : ''}">笔记 ${notes.length}</button>
      <button data-tab="sessions" class="${tab === 'sessions' ? 'on' : ''}"><span class="tab-long">课堂</span>录音 ${sessions.length}</button>
      ${hasTodos ? `<button data-tab="todos" class="${tab === 'todos' ? 'on' : ''}">交代的事<span id="c-todo-n"></span></button>` : ''}
    </div>
    <div id="tab-body"></div>`;
  $$('.course-tabs .on').forEach(b => b.setAttribute('aria-current','page'));
  // 窄屏（手机、iPad 侧拉小窗）四个标签放不下，要横着滑：把选中的那个滑出来，右边还有没露出来的就把边缘淡掉提示一下。
  // 只动标签栏自己的横向位置，不带着整页滚
  {
    const bar = $('.course-tabs'), on = $('.course-tabs .on');
    const edge = () => { if (bar.isConnected) bar.classList.toggle('more-right', bar.scrollWidth - bar.scrollLeft - bar.clientWidth > 6); };
    if (bar && on) {
      const a = on.getBoundingClientRect(), b = bar.getBoundingClientRect();
      if (a.right > b.right) bar.scrollLeft += a.right - b.right + 12;
      else if (a.left < b.left) bar.scrollLeft -= b.left - a.left + 12;
    }
    if (bar) { bar.addEventListener('scroll', edge, { passive: true }); edge(); }
  }
  $$('.course-tabs button').forEach(b => b.onclick = () => { Nav.setTab('course-' + id + '~' + b.dataset.tab); renderCourse(id, b.dataset.tab); });
  $('#c-edit').onclick = () => courseModal(course);
  $('#c-gen').onclick = () => generateModal({ course, preselect: State.selected || [] });
  $('#c-points').onclick = () => coursePointsModal(course);
  $('#c-mock').onclick = () => mockExamModal(course);
  $('#c-desk').onclick = () => openClassroom(course);
  const body = $('#tab-body');
  // 「交代的事」标签上的数字 = 这门课还没做完的条数（读的是各段录音的精简摘要，读不出就不写数字）
  const todoN = n => { const el = $('#c-todo-n'); if (el && el.isConnected) { el.textContent = n ? ' ' + n : ''; const bar = $('.course-tabs'); if (bar) bar.dispatchEvent(new Event('scroll')); } };
  if (hasTodos && tab !== 'todos') Todos.countOpen(id).then(todoN).catch(() => {});
  if (tab === 'todos') await Todos.renderCourse(course, body, todoN);
  else if (tab === 'files') await renderFilesTab(course, body, files);
  else if (tab === 'notes') {
    notes.sort((a, b) => b.createdAt - a.createdAt);
    body.innerHTML = notes.length ? `<div class="row" style="justify-content:flex-end;margin-bottom:10px"><button class="btn small" id="c-export" title="选课件、笔记、录音，导出成 Word 讲义或者喂给 AI 的资料包">导出学习资料</button><button class="btn small primary" id="c-newnote">＋ 空白笔记</button></div><div class="card list">${notes.map(noteItem).join('')}</div>`
      : `<div class="empty"><strong>还没有笔记</strong>
          <div style="margin:6px 0 14px">不用等课件：可以先建一份空白笔记，进去手写或录音，课件以后再补。</div>
          <div class="row" style="justify-content:center"><button class="btn" id="c-newnote">＋ 空白笔记</button><button class="btn primary" id="c-newnote2">${ICON.mic}手写 + 录音</button></div></div>`;
    const nb = $('#c-newnote', body); if (nb) nb.onclick = async () => { const n = await newBlankNote(course); location.hash = 'note-' + n.id; };
    const ce = $('#c-export', body); if (ce) ce.onclick = () => ExportPack.open({ course });
    const nb2 = $('#c-newnote2', body); if (nb2) nb2.onclick = () => studyFlow({ courseId: course.id });
  } else {
    sessions.sort((a, b) => b.startedAt - a.startedAt);
    body.innerHTML = `<div class="row" style="justify-content:flex-end;margin-bottom:10px"><button class="btn small" id="c-import-tr" title="听悟等软件导出的转写文稿（Word / txt / 字幕），导进来当一段课堂录音">导入转写文稿</button></div>` + (sessions.length ? `<div class="card list">${sessions.map(s => `<a class="item" href="#session-${s.id}"><div class="grow"><div class="t">${esc(s.title)}</div><div class="s">${fmtDate(s.startedAt)} · ${fmtTime(s.duration)} · ${saidCount(s)} 句</div></div></a>`).join('')}</div>`
      : `<div class="empty"><strong>还没有课堂录音</strong>点「上课」开始录音，或导入已有的转写文稿。</div>`);
    $('#c-import-tr', body).onclick = () => TranscriptImport.open({ courseId: course.id });
  }
}

/* 按周分组：从 Moodle 的栏目路径里找 Week N；Own time = 预习，Real time = 正课 */
function weekOf(f) {
  const src = (f.folder || '') + ' ' + (f.moodleTitle || '');
  const m = src.match(/\b(?:week|wk)\s*0*(\d{1,2})\b/i) || (f.name || '').match(/\b(?:week|wk|w)\s*0*(\d{1,2})\b/i);
  if (m) return { n: Number(m[1]), label: 'Week ' + Number(m[1]) };
  const top = (f.folder || '').split(' / ')[0].trim();
  if (/assess|assignment|exam/i.test(top)) return { n: 900, label: top };
  return top ? { n: 800, label: top } : { n: 999, label: '其他文件' };
}
function phaseOf(f) {
  if (f.phase) return f.phase === 'none' ? '' : f.phase;
  const src = (f.folder || '') + ' ' + (f.moodleTitle || '') + ' ' + f.name;
  if (/own[\s-]*time|pre[\s-]*(class|reading|work|lecture|session)|prepar|before (the )?class|self[\s-]*(study|paced)|independent/i.test(src)) return '预习';
  if (/real[\s-]*time|in[\s-]*class|lecture|tutorial|workshop|seminar|class activit|live session/i.test(src)) return '正课';
  if (/wrap[\s-]*up|after (the )?class|post[\s-]*class|review|revision/i.test(src)) return '课后';
  if (/assess|assignment|exam|test\b|quiz|rubric/i.test(src)) return '作业考试';
  return '';
}
function sortFiles(list) {
  const po = { '预习': 0, '正课': 1, '课后': 2, '作业考试': 3, '': 4 };
  return list.sort((a, b) => weekOf(a).n - weekOf(b).n || weekOf(a).label.localeCompare(weekOf(b).label) || po[phaseOf(a)] - po[phaseOf(b)] || (a.addedAt - b.addedAt) || a.name.localeCompare(b.name, undefined, { numeric: true }));
}

function fileIcon(name) {
  const e = Extract.ext(name);
  const cls = ['png', 'jpg', 'jpeg', 'webp'].includes(e) ? 'img' : e;
  return `<div class="ficon ${cls}">${e === 'jpeg' ? 'JPG' : e.toUpperCase()}</div>`;
}
function linkIcon(f) {
  const p = (f.kind && f.kind.provider) || 'web';
  const t = p === 'youtube' ? 'YT' : p === 'vimeo' ? 'VM' : p === 'video' ? 'VID' : p === 'moodle' ? 'M' : 'URL';
  return `<div class="ficon ${p}">${t}</div>`;
}
function fileStatus(f) {
  if (f.status === 'link') return `<span class="pill mute">${esc((f.kind && f.kind.label) || '链接')}</span>`;
  if (f.url && f.status === 'ready') return '<span class="pill ok">网页 · 已读取</span>';
  if (f.status === 'extracting') return '<span class="pill"><span class="spin" style="width:10px;height:10px;border-width:1.5px"></span>提取中</span>';
  if (f.status === 'ocr') { const pg = f.ocrProgress || OcrProg.get(f.id); return `<span class="pill"><span class="spin" style="width:10px;height:10px;border-width:1.5px"></span>AI 识图中${pg ? ' ' + esc(pg) : ''}</span>`; }
  if (f.status === 'scanned') return '<span class="pill warn">扫描件，等待识图</span>';
  if (f.status === 'error') return `<span class="pill bad" title="${esc(f.error)}">读取失败</span>${f.error ? `<span class="hint" style="margin-left:6px">${esc(String(f.error).slice(0, 60))}</span>` : ''}`;
  return `<span class="pill ok">已读取${f.pages ? ' ' + f.pages + ' 页' : ''}</span>` + pdfStatus(f);
}
/* PPT / Word 转 PDF 的结果：转换中 / 已转成 PDF / 没转成（鼠标停上去看原因，点「重试」再转一次） */
function pdfStatus(f) {
  if (pdfBusy.has(f.id)) return '<span class="pill"><span class="spin" style="width:10px;height:10px;border-width:1.5px"></span>正在转 PDF</span>';
  if (f.origName && /\.pdf$/i.test(f.name) && NEEDS_PDF.test(f.origName)) return '<span class="pill ok" title="原文件：' + esc(f.origName) + '">已转成 PDF</span>';
  if (canPdf() && NEEDS_PDF.test(f.name) && f.pdfError) return `<span class="pill bad" title="${esc(f.pdfError)}">没转成 PDF：${esc(f.pdfError.slice(0, 40))}</span><button class="tag" data-act="pdfretry">重试</button>`;
  return '';
}

async function renderFilesTab(course, body, initial) {
  State.selected = State.selected || [];
  const files = sortFiles(initial || await DB.byIndex('files', 'courseId', course.id));
  if (!body.isConnected) return;
  files.forEach(autoOcr);   // 以前导入、还没读到文字的扫描件：打开这门课就自动补上
  files.forEach(f => autoPdf(f));   // 以前导入的 PPT / Word：补转成 PDF，打开就是原样
  Learn.diffAuto(files, course.name);   // 还没判断难度的也顺手补上（后台，一次一份）
  const fileMap = new Map(files.map(f => [f.id, f]));
  State.selected = State.selected.filter(id => fileMap.get(id)?.status === 'ready');
  body.innerHTML = `
    <label class="drop course-drop" id="drop">
      <div class="grow"><strong>导入课件</strong><p>支持 PDF、PPTX、DOCX、图片、文本和 ZIP，可多选或拖入。</p></div>
      <span class="btn">${ICON.up}选择文件</span>
      <input type="file" id="file-in" multiple class="visually-hidden" aria-label="选择课件" accept=".pdf,.pptx,.docx,.txt,.md,.zip,.png,.jpg,.jpeg,.webp">
    </label>
    <div class="file-actions">
      ${files.length ? '<input id="filter-files" type="search" aria-label="筛选课件" placeholder="查找课件或周次">' : ''}
      <button class="btn small ghost" id="c-sync">同步 Moodle</button><button class="btn small ghost" id="add-link">添加链接</button>
    </div>
    <p id="filter-none" class="hint" role="status" hidden>没有匹配的课件，请换个关键词。</p>
    ${files.length ? `<div class="card files">${files.map((f, i) => `
      ${weekOf(f).label !== (files[i - 1] ? weekOf(files[i - 1]).label : null) ? `<div class="fgroup">${esc(weekOf(f).label)}</div>` : ''}
      <div class="file" data-id="${f.id}">
        <input type="checkbox" aria-label="选择 ${esc(f.name)}" ${State.selected.includes(f.id) ? 'checked' : ''} ${f.status !== 'ready' ? 'disabled' : ''}>
        ${f.status === 'link' ? linkIcon(f) : fileIcon(f.name)}
        <div style="min-width:0"><div class="name">${esc(f.name)}</div>
          <div class="sub">${phaseOf(f) ? `<button class="tag ${phaseOf(f) === '预习' ? 'pre' : phaseOf(f) === '正课' ? 'cls' : phaseOf(f) === '课后' ? 'post' : 'asm'}" data-act="phase" title="点一下改标签">${phaseOf(f)}</button>` : '<button class="tag none" data-act="phase" title="打标签">＋标签</button>'}${f.kind && f.kind.label ? `<span class="tag kind-${esc(f.kind.id)}" title="导入时按文件名和内容判断的">${esc(f.kind.label)}</span>` : ''}${fileStatus(f)}<span>${fmtSize(f.size)}</span>${f.moodleTitle && f.moodleTitle !== f.name.replace(/\.[^.]+$/, '') ? `<span>Moodle：${esc(f.moodleTitle)}</span>` : ''}${f.level ? `<span class="tag lv-${esc(f.level.level)}" title="${esc(f.level.why || '导入时 AI 判断的整体难度')}">${esc(f.level.label)}</span>` : f.status === 'ready' && !f.url && AI.textAI().ready ? (Learn.levelWhy(f.id) ? `<button class="tag lv-wait" data-act="level" title="${esc(Learn.levelWhy(f.id))}">难度没判断成，点这里再试</button>` : Learn.levelWaiting(f.id) ? '<span class="tag lv-wait" title="后台正在判断难度">难度判断中…</span>' : '') : ''}</div></div>
        <div class="acts">
          ${f.status === 'scanned' || f.status === 'error' ? '<button class="btn small" data-act="ocr">AI 识图读文字</button>' : ''}
          ${f.status === 'link' || (f.url && f.status === 'ready') ? '<button class="btn small primary" data-act="openlink">打开网页</button>' : ''}
          ${f.status === 'ready' || /\.pdf$/i.test(f.name) ? '<button class="btn small ghost" data-act="view">打开</button>' : ''}${f.status === 'ready' ? `<button class="btn small ghost" data-act="prep" title="5 分钟预习卡 + 术语表">${f.prep ? '课前包 ✓' : '课前包'}</button>` : ''}${f.status === 'ready' ? '<button class="btn small ghost" data-act="class" title="用这份课件上课：左边课件、中间笔记、右边翻译">上课</button>' : ''}
          <details class="more"><summary class="btn small ghost" aria-label="更多" title="重命名 / 删除">⋯</summary><div class="more-menu">
            <button data-rename="file:${f.id}">重命名</button>
            <button class="danger-text" data-keep data-act="del">删除</button>
          </div></details>
        </div>
      </div>`).join('')}</div>` : `<div class="empty"><strong>这门课还没有课件</strong>
        <div style="margin:6px 0 12px">课件可以以后再补 —— 手写板和课堂录音都不需要课件。</div>
        <button class="btn primary" id="nb-study">${ICON.mic}不用课件，先开始学</button>
        <div class="hint" style="margin-top:12px">要导课件：在 Moodle 打开课程 → 进入 Week 文件夹 → 点「Download folder」下载 ZIP，或者一个个下载 PDF/PPT，然后放到上面。</div></div>`}
    <div class="bar noprint" id="selbar" ${State.selected.length ? '' : 'hidden'}>
      <span class="grow">已选 <b id="selcount">${State.selected.length}</b> 个课件</span>
      <button class="btn small" id="sel-clear">取消</button>
      <button class="btn small" id="sel-export" title="把选中的课件，连同它们的笔记和课堂录音，导出成 Word 讲义或者喂给 AI 的资料包">导出学习资料</button>
      <button class="btn small primary" id="sel-gen">${ICON.spark}用选中的生成笔记</button>
    </div>`;

  // 补齐旧课件的自动分类，仅修改需要补的字段，不把整门课标为刚刚编辑。
  const needsKind = f => (f.status === 'ready' && !f.kind) || (f.status === 'link' && !f.kind?.provider);
  Promise.all(files.filter(needsKind).map(f => DB.patch('files', f.id, cur => {
    if (!needsKind(cur)) return false;
    cur.kind = cur.status === 'ready' ? Extract.classify(cur.name, cur.folder, cur.text)
      : Object.assign(Extract.linkInfo(cur.url || ''), { id: 'video' });
  }, { fromSync: true }))).catch(() => {});

  const filter = $('#filter-files', body);
  if (filter) {
    const rows = $$('.file', body), groups = $$('.fgroup',body);
    const labels = files.map(f => [weekOf(f).label, f.name, f.moodleTitle, phaseOf(f)].join(' ').toLowerCase());
    filter.value = State.fileFilter?.courseId === course.id ? State.fileFilter.text : '';
    filter.oninput = () => {
      const term = filter.value.trim().toLowerCase();
      State.fileFilter = { courseId: course.id, text: filter.value };
      const visible = new Set();
      rows.forEach((row,i) => {
        row.hidden = !labels[i].includes(term);
        if (!row.hidden) visible.add(weekOf(files[i]).label);
      });
      groups.forEach(g => { g.hidden = !visible.has(g.textContent); });
      $('#filter-none',body).hidden = visible.size !== 0;
    };
    filter.oninput();
  }

  const al = $('#add-link', body); if (al) al.onclick = () => addLinkModal(course);
  const sy = $('#c-sync', body); if (sy) sy.onclick = () => syncModal(course.id);
  $$('[data-act=openlink]', body).forEach(b => b.onclick = e => { e.preventDefault(); const f = files.find(x => x.id === b.closest('.file').dataset.id); if (f) openLink(f); });

  const input = $('#file-in', body), drop = $('#drop', body);
  const nbStudy = $('#nb-study', body); if (nbStudy) nbStudy.onclick = () => studyFlow({ courseId: course.id });
  input.onchange = () => { importFiles(course, [...input.files]); input.value = ''; };
  ['dragenter', 'dragover'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach(ev => drop.addEventListener(ev, e => { e.preventDefault(); drop.classList.remove('over'); }));
  drop.addEventListener('drop', e => importFiles(course, [...e.dataTransfer.files]));

  const syncBar = () => { $('#selbar', body).hidden = !State.selected.length; $('#selcount', body).textContent = State.selected.length; };
  $$('.file', body).forEach(row => {
    const id = row.dataset.id, f = fileMap.get(id);
    $('input[type=checkbox]', row).onchange = e => {
      State.selected = e.target.checked ? [...new Set([...State.selected, id])] : State.selected.filter(x => x !== id);
      syncBar();
    };
    const v = $('[data-act=view]', row); if (v) v.onclick = () => openDocModal(f.id);
    const pp = $('[data-act=prep]', row); if (pp) pp.onclick = () => openDocModal(f.id, 'prep');
    const dg = $('[data-act=diffgo]', row); if (dg) dg.onclick = async () => { dg.disabled = true; dg.textContent = '…'; try { await Learn.diffFile(f, course.name); toast('标出最难的 ' + f.hard.pages.length + ' 页了'); renderFilesTab(course, body); } catch (e) { toast(e.message, 6000); dg.disabled = false; dg.textContent = '难度'; } };
    const df = $('[data-act=diff]', row); if (df) df.onclick = e => { e.preventDefault(); diffModal(f, course); };
    const cl = $('[data-act=class]', row); if (cl) cl.onclick = () => startClass(course, [f.id], f.name.replace(/\.[^.]+$/, ''));
    const o = $('[data-act=ocr]', row); if (o) o.onclick = () => ocrFile(course, f);
    const pr = $('[data-act=pdfretry]', row); if (pr) pr.onclick = e => { e.preventDefault(); autoPdf(f, true); };
    const lv = $('[data-act=level]', row); if (lv) lv.onclick = e => { e.preventDefault(); toast('上次没成的原因：' + Learn.levelWhy(f.id), 6000); Learn.levelRetry(f, course.name); renderFilesTab(course, body); };
    const ph = $('[data-act=phase]', row); if (ph) ph.onclick = async e => {
      e.preventDefault();
      const order = ['预习', '正课', '课后', '作业考试', ''];
      f.phase = order[(order.indexOf(phaseOf(f)) + 1) % order.length] || 'none';
      await DB.patch('files', f.id, cur => { cur.phase = f.phase; }); renderFilesTab(course, body);
    };
    confirmClick($('[data-act=del]', row), '确认：连上面的手写、翻译一起删', async () => { await DB.del('files', id); State.selected = State.selected.filter(x => x !== id); renderCourse(course.id, 'files'); });
  });
  $('#sel-clear', body).onclick = () => { State.selected = []; renderFilesTab(course, body); };
  $('#sel-gen', body).onclick = () => generateModal({ course, preselect: State.selected });
  $('#sel-export', body).onclick = () => ExportPack.open({ course, fileIds: State.selected });
}

/* Moodle 里除了文件还有视频和网页：挂成一条链接，点开就能看 */
function addLinkModal(course, after) {
  modal(`<h2>添加视频 / 链接</h2>
    <p class="hint" style="margin:0">Moodle 里的 YouTube、课堂录像（Echo360 / Panopto）、网页说明都可以放这儿，一条一行。课件列表、工作台左栏都会出现。</p>
    <div class="field"><label for="lk-u">网址（可以一次贴多行）</label><textarea id="lk-u" rows="4" placeholder="https://www.youtube.com/watch?v=…&#10;https://learning.monash.edu/mod/page/view.php?id=…"></textarea></div>
    <div class="row"><div class="field grow"><label for="lk-t">标题（可不填，多行时忽略）</label><input id="lk-t" type="text" placeholder="例如 Week 3 课堂录像"></div>
      <div class="field grow"><label for="lk-w">哪一周</label><input id="lk-w" type="text" placeholder="Week 3"></div></div>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="lk-go">加进去</button></div>`, (box, close) => {
    $('#lk-go', box).onclick = async () => {
      const urls = $('#lk-u', box).value.split(/\n+/).map(x => x.trim()).filter(x => /^https?:\/\//i.test(x));
      if (!urls.length) { toast('先贴一个网址'); return; }
      const title = $('#lk-t', box).value.trim(), week = $('#lk-w', box).value.trim();
      const recs = [];
      for (const url of urls) {
        const info = Extract.linkInfo(url);
        let name = title;
        if (!name || urls.length > 1) {
          // 没填标题时给个好认的名字：YouTube 视频 / Moodle 页面 / 域名
          if (info.provider === 'youtube') name = 'YouTube 视频' + (info.id ? ' · ' + info.id.slice(0, 6) : '');
          else if (info.provider === 'vimeo') name = 'Vimeo 视频' + (info.id ? ' · ' + info.id : '');
          else if (info.provider === 'moodle') name = 'Moodle 页面 · ' + ((url.match(/id=(\d+)/) || [])[1] || '');
          else { try { name = new URL(url).hostname.replace(/^www\./, ''); } catch (e) { name = url.slice(0, 40); } }
        }
        recs.push({ id: DB.uid('f_'), courseId: course.id, name, url, folder: week, size: 0, status: 'link', pages: null,
          kind: { id: info.provider === 'web' || info.provider === 'moodle' ? 'link' : 'video', label: info.label, provider: info.provider, vid: info.id },
          addedAt: Date.now() });
      }
      for (const r of recs) await DB.put('files', r);
      close(); toast(`加了 ${recs.length} 条链接`);
      after ? after() : renderCourse(course.id, 'files');
    };
  });
}
function openLink(f) {
  const p = (f.kind && f.kind.provider) || 'web', vid = f.kind && f.kind.vid;
  if ((p === 'youtube' || p === 'vimeo') && vid) {
    const src = p === 'youtube' ? `https://www.youtube.com/embed/${vid}` : `https://player.vimeo.com/video/${vid}`;
    modal(`<div class="row"><h2 class="grow">${esc(f.name)}</h2><a class="btn small" href="${esc(f.url)}" target="_blank" rel="noopener">在浏览器打开</a><button class="btn small" data-close>关闭</button></div>
      <div class="video-wrap"><iframe src="${esc(src)}" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen></iframe></div>`, box => box.classList.add('wide'));
    return;
  }
  window.open(f.url, '_blank', 'noopener');
  toast(p === 'video' ? '课堂录像要在 Moodle 里看，已经在新标签页打开了' : '已经在新标签页打开');
}

async function importFiles(course, list) {
  if (!list.length) return;
  State.fileFilter = null;
  try { navigator.storage?.persist?.(); } catch (e) {}
  const items = [];
  for (const f of list) {
    if (Extract.ext(f.name) === 'zip') {
      toast('正在拆开 ' + f.name + ' …');
      try { items.push(...await Extract.unzipFiles(f)); } catch (e) { toast('ZIP 打不开：' + e.message, 4000); }
    } else if (Extract.isSupported(f.name)) items.push({ file: f, folder: '' });
    else toast('跳过不支持的文件：' + f.name);
  }
  if (!items.length) { toast('没有找到能读取的课件'); return; }
  toast(`导入 ${items.length} 个文件，正在读取文字…`);
  let recs;
  try { recs = await ingest(course, items); }
  catch (e) {
    refreshIfOn(course.id);
    toast('导入中断，请检查本机存储空间。已保存的课件仍在列表中。', 6000);
    return;
  }
  const scanned = recs.filter(r => r.status === 'scanned').length;
  const errors = recs.filter(r => r.status === 'error').length;
  const result = [`已读取 ${recs.length - scanned - errors} 份课件`];
  if (scanned) result.push(`${scanned} 份扫描件` + (keysReady().gemini || keysReady().notes ? '已排队识图' : '需要先设置 AI 识图'));
  if (errors) result.push(`${errors} 份读取失败，请查看课件列表`);
  toast(result.join('，'), 4500);
  // 顺手判断每份课件的难度：简单 / 中等 / 困难（后台跑）
  Learn.diffAuto(recs, course.name);
  return recs;
}

/* Mac 版：PPT / Word 用本机 PowerPoint / Word 转成 PDF 再存（没装 Office 就用 Keynote / Pages）。打开时按原样一页页显示、能在上面写；
   以前非 PDF 只能看提取出来的文字。原文件名记在 origName，和 Moodle 对账还按原名。
   网页版 / iPad 没有这个能力，原样保留，等 Mac 转好后通过云同步拿到 PDF。返回之后要用的文件（转好的 PDF 或原文件） */
const canPdf = () => !!(window.tkDesktop && tkDesktop.toPdf);
const NEEDS_PDF = /\.(pptx?|docx?)$/i;
/* 转换进度：左下角任务托盘显示「第 3 / 12 份」，全部转完给一句总结 */
const PdfJob = (() => {
  let total = 0, done = 0, ok = 0, job = null, names = [], why = '';
  const paint = () => job && job.phase(`把 PPT / Word 转成 PDF（${done} / ${total}）`, total ? done / total : 0, total ? Math.min(.99, (done + 1) / total) : .9, { expectSec: 25 });
  return {
    add(n = 1) { total += n; if (!job) job = Jobs.start('pdf-convert', '课件转 PDF'); paint(); },
    step(name) { if (job) job.sub(`正在转：${name}（Keynote / PowerPoint 会在后台打开一下）`); },
    async finish(success, name) {
      done++; if (success) { ok++; if (total === 1 && name) { done = total; if (job) job.done(); toast(`「${name}」转成 PDF 了，打开就是原样，能直接在上面写`, 4000); job = null; total = done = ok = 0; names = []; why = ''; return; } } else if (name) names.push(name);
      // 失败的原因（Mac 版会告诉我们 Keynote / PowerPoint 报了什么）
      if (!success && !why && window.tkDesktop && tkDesktop.pdfError) { const pend = done; try { why = (await tkDesktop.pdfError()) || ''; } catch (e) {} if (done !== pend) return; }
      if (done < total) { paint(); return; }
      if (job) job.done();
      if (total > 1 || !success) toast(ok === total ? `${ok} 份课件都转成 PDF 了，打开就是原样，能直接在上面写`
        : `转好 ${ok} 份，${total - ok} 份没转成：${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}。${why ? '原因：' + why + '。' : ''}下次打开听课本会再试`, why ? 12000 : 6000);
      job = null; total = done = ok = 0; names = []; why = '';
    },
  };
})();
async function swapToPdf(rec, file, counted) {
  if (!canPdf() || !NEEDS_PDF.test(rec.name) || !file) return file;
  if (!counted) PdfJob.add(1);
  PdfJob.step(rec.name);
  let bytes = null;
  try { bytes = await tkDesktop.toPdf(rec.name, new Uint8Array(await file.arrayBuffer())); } catch (e) { bytes = null; }
  // 没转成时 Mac 版会带回这一份的原因 { error }
  if (!bytes || !bytes.length) { swapToPdf.why = (bytes && bytes.error) || ''; if (!counted) PdfJob.finish(false, rec.name); return file; }
  const pdf = new File([bytes], rec.name.replace(/\.[^.]+$/, '') + '.pdf', { type: 'application/pdf' });
  await DB.putBlob(rec.id, pdf);
  Object.assign(rec, { origName: rec.origName || rec.name, name: pdf.name, type: 'application/pdf', size: pdf.size, blobAt: Date.now() });
  if (!counted) PdfJob.finish(true, rec.origName);
  return pdf;
}
/* 已经导入、还没转的 PPT / Word：排队一个个转。正文已经有就不动 */
const pdfTried = new Set(), pdfBusy = new Set();
// 一次排进几十份时别每份都重画一遍课件列表
const pdfRefresh = (() => { const ids = new Set(); let t = 0; return id => { ids.add(id); clearTimeout(t); t = setTimeout(() => { ids.forEach(refreshIfOn); ids.clear(); }, 400); }; })();
let pdfQ = Promise.resolve();
function autoPdf(f, force) {
  if (!canPdf() || !f || f.url || !NEEDS_PDF.test(f.name) || (pdfTried.has(f.id) && !force)) return;
  pdfTried.add(f.id);
  pdfBusy.add(f.id);
  pdfRefresh(f.courseId);
  PdfJob.add(1);
  pdfQ = pdfQ.then(async () => {
    let success = false, name = f.name, cur = null, why = '';
    try {
      cur = await DB.get('files', f.id).catch(() => null);
      if (!cur) { success = true; return; }                     // 已经删掉了
      name = cur.origName || cur.name;
      if (!NEEDS_PDF.test(cur.name)) { success = true; return; } // 别处已经转好
      let blob = await DB.getBlob(cur.id).catch(() => null);
      // 在别的设备（网页版 / iPad）导入的 PPT：这台 Mac 上只有文字，先从云端把原文件拿下来再转
      if (!blob && cur.hasBlob) { await Sync.ensureBlob(cur).catch(() => {}); blob = await DB.getBlob(cur.id).catch(() => null); }
      if (!blob) { why = '这台 Mac 上没有原文件，云端也没拿到'; return; }
      const pdf = await swapToPdf(cur, blob, true);
      if (pdf === blob) { why = swapToPdf.why || '转换没成功'; return; }
      if (!String(cur.text || '').trim() || cur.status === 'scanned' || cur.status === 'error') {
        try { const r = await Extract.fromFile(pdf); Object.assign(cur, { text: r.text, pages: r.pages, status: r.scanned ? 'scanned' : 'ready', error: '' }); } catch (e) {}
      }
      delete cur.pdfError;
      await DB.put('files', cur);   // blobAt 变了，云同步会把 PDF 传上去，iPad 就能看到原样
      success = true;
      autoOcr(cur);
    } finally {
      // 没转成：把原因记在课件上，课件列表里一直看得到，可以点重试
      if (!success && cur && why) { cur.pdfError = why.replace(/^没找到 Microsoft Word \/ Pages$/, '这台 Mac 没装 Word 或 Pages').replace(/^没找到 Microsoft PowerPoint \/ Keynote$/, '这台 Mac 没装 PowerPoint 或 Keynote'); await DB.put('files', cur).catch(() => {}); }
      pdfBusy.delete(f.id);
      pdfRefresh(f.courseId);
      PdfJob.finish(success, name);
    }
  }).catch(() => {});
}
/* 全部扫一遍：打开听课本、云同步拉下新课件、Moodle 同步完，都自动把还没转的排进去（不用一门门点开） */
let pdfScanT = null;
function autoPdfAll(delay = 3000) {
  if (!canPdf()) return;
  clearTimeout(pdfScanT);
  pdfScanT = setTimeout(async () => {
    const all = await DB.all('files').catch(() => []);
    all.filter(f => !f.url && f.hasBlob && NEEDS_PDF.test(f.name)).forEach(f => autoPdf(f));
  }, delay);
}

/* 存文件并提取文字；items: [{file, folder, meta}] */
async function ingest(course, items) {
  const recs = [], srcs = new Map();
  for (const { file, folder, meta } of items) {
    const rec = Object.assign({ id: DB.uid('f_'), courseId: course.id, name: file.name, folder, size: file.size, type: file.type || Extract.MIME[Extract.ext(file.name)] || '', hasBlob: true, text: '', pages: null, status: 'extracting', addedAt: Date.now() }, meta || {});
    await DB.putBlob(rec.id, file); // 原文件单独存，列课件时不会被读进内存
    srcs.set(rec.id, file);
    await DB.put('files', rec); recs.push(rec);
  }
  refreshIfOn(course.id);
  for (const rec of recs) {
    try {
      const r = await Extract.fromFile(await swapToPdf(rec, srcs.get(rec.id)));
      Object.assign(rec, { text: r.text, pages: r.pages, status: r.scanned ? 'scanned' : 'ready' });
      // 导进来顺手判断这是什么：课件 / 练习题 / 参考答案 / 阅读 / 作业 / 考试…
      rec.kind = Extract.classify(rec.name, rec.folder, r.text);
    } catch (e) { Object.assign(rec, { status: 'error', error: e.message }); }
    await DB.put('files', rec);
    refreshIfOn(course.id);
    autoOcr(rec);
  }
  return recs;
}

/* ---------- 扩展直接推过来的同步数据 ----------
   同步整个在插件里跑（列表、下载、截止日期），这里只负责写进本地库。
   以前是页面反过来一条条向扩展要，扩展/页面任一没就位就同步不了。 */
const ExtPush = (() => {
  const byMoodle = new Map();
  async function ensureCourse(c) {
    let local = (await DB.all('courses')).find(x => x.moodleId === c.id || (x.code && x.code === courseCode(c.name) && !x.moodleId));
    // 没变就不写：以前每次从 Moodle 同步都会把每门课「改」一遍，云同步就得把它们全部重传
    if (local && local.moodleId === c.id) { byMoodle.set(c.id, local.id); return local; }
    if (!local) local = { id: DB.uid('c_'), name: shortName(c.name), code: courseCode(c.name), examDate: '', glossary: [], createdAt: Date.now(), color: COLORS[State.courses.length % COLORS.length] };
    local.moodleId = c.id;
    await DB.put('courses', local);
    byMoodle.set(c.id, local.id);
    await loadCourses();
    return local;
  }
  /* 文字类条目的「类型」：作业 / 测验 / 每周说明 / 课程简介 / 成绩，导入时就标好 */
  const KIND_BY_MODULE = { assign: { id: 'assignment', label: '作业' }, quiz: { id: 'exam', label: '测验' }, section: { id: 'guide', label: '每周说明' }, overview: { id: 'guide', label: '课程说明' }, grades: { id: 'guide', label: '成绩' }, lti: { id: 'video', label: '课堂录像 / 外部工具' }, turnitintooltwo: { id: 'assignment', label: '作业（Turnitin）' }, assignfile: { id: 'assignment', label: '作业附件' } };
  /* 写进本地库：同一门课里 cmid + 文件名一样的就是同一个东西 —— 有就更新，没有才新建（以前每同步一次就多一份） */
  async function findSame(courseId, it) {
    const list = await DB.byIndex('files', 'courseId', courseId);
    return list.find(f => f.moodleCmid && f.moodleCmid === it.cmid && (it.link || f.name === it.name || f.origName === it.name));
  }
  // 文件解析排队做，一次一个（几十个 PDF 同时解析 iPad / 小内存 Mac 会卡死）
  let extractQ = Promise.resolve();
  const queueExtract = (rec, file, courseId) => {
    extractQ = extractQ.then(async () => {
      try {
        file = await swapToPdf(rec, file);
        const r = await Extract.fromFile(file);
        Object.assign(rec, { text: r.text, pages: r.pages, status: r.scanned ? 'scanned' : 'ready' });
        rec.kind = (rec.module && KIND_BY_MODULE[rec.module]) || Extract.classify(rec.name, rec.folder, r.text);
      } catch (e) { Object.assign(rec, { status: 'error', error: e.message }); }
      await DB.put('files', rec);
      refreshIfOn(courseId);
      autoOcr(rec);
      Learn.diffAuto([rec]);
    });
    return extractQ;
  };
  async function writeItem(courseId, it) {
    const old = await findSame(courseId, it);
    if (it.link) {
      const info = Extract.linkInfo(it.url || '');
      const hasText = (it.text || '').trim().length > 40;
      const k0 = KIND_BY_MODULE[it.module];
      const kind = hasText ? Object.assign(k0 || Extract.classify(it.name, it.folder, it.text), { provider: info.provider, vid: info.id, url: true })
        : (k0 ? Object.assign({}, k0, { provider: info.provider, vid: info.id }) : { id: info.provider === 'web' || info.provider === 'moodle' ? 'link' : 'video', label: info.label, provider: info.provider, vid: info.id });
      if (old) {
        // 和「要写进去的样子」比：以前正文变空时（会保留旧正文）每次都算「更新」，记录被反复改写、云同步跟着重传
        const nextText = hasText ? it.text : old.text, nextDue = it.due || old.due || 0;
        if (old.text === nextText && old.name === (it.name || old.name) && old.url === it.url && (old.due || 0) === nextDue && old.folder === (it.folder || old.folder)) return 'same';
        Object.assign(old, { name: it.name || old.name, url: it.url, folder: it.folder || old.folder, text: hasText ? it.text : old.text, status: hasText ? 'ready' : old.status, kind: Object.assign({}, old.kind || {}, kind), due: it.due || old.due || 0 });
        await DB.put('files', old);
        return 'updated';
      }
      await DB.put('files', { id: DB.uid('f_'), courseId, name: it.name || it.url, url: it.url, folder: it.folder || '', size: 0,
        status: hasText ? 'ready' : 'link', text: hasText ? it.text : '', pages: null, addedAt: Date.now(), moodleCmid: it.cmid || null, module: it.module || '', due: it.due || 0, kind });
      return 'added';
    }
    const bin = atob(it.b64 || ''); const u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    const file = new File([u], it.name, { type: it.mime || Extract.MIME[Extract.ext(it.name)] || '' });
    if (!Extract.isSupported(it.name)) return 'same';
    // Moodle 上换了新版本：原地替换文件，笔记、标注、难度标记都还挂在这条上
    const id = old ? old.id : DB.uid('f_');
    await DB.putBlob(id, file);
    const rec = Object.assign(old || { id, courseId, addedAt: Date.now() }, { name: it.name, origName: undefined, blobAt: Date.now(), folder: it.folder || (old && old.folder) || '', size: file.size, type: it.mime || '', hasBlob: true,
      status: 'extracting', moodleCmid: it.cmid || null, moodleRevision: it.revision || '', moodleTitle: it.moodleTitle || '', module: it.module || '' });
    if (old) rec.updatedFromMoodle = Date.now();
    await DB.put('files', rec);
    queueExtract(rec, file, courseId);
    return old ? 'updated' : 'added';
  }
  /* 本机已有：{ moodle 课程 id: ['cmid|文件名|版本', …] }，扩展据此跳过不用再下的文件 */
  async function haveMap(ids) {
    const out = {};
    const courses = await DB.all('courses');
    for (const mid of ids || []) {
      const c = courses.find(x => x.moodleId === mid); if (!c) continue;
      const files = await DB.byIndex('files', 'courseId', c.id);
      out[mid] = files.filter(f => f.moodleCmid && !f.url).map(f => `${f.moodleCmid}|${f.origName || f.name}|${f.moodleRevision || '*'}`)
        // 文字类（作业要求、每周说明、成绩…）给一个指纹，扩展先比对，只把变了的发过来（老扩展不认 L| 开头的，会忽略）
        .concat(files.filter(f => f.moodleCmid && f.url).map(f => `L|${f.moodleCmid}|${linkPrint(f.name, f.url, f.text, f.due)}`));
    }
    return out;
  }
  // 和扩展里的算法一样：名字 + 链接 + 正文 + 截止时间
  function linkPrint(name, url, text, due) {
    const s = [name || '', url || '', String(text || '').trim().length > 40 ? text : '', due || 0].join('\n');
    let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36) + s.length.toString(36);
  }
  /* 以前的版本每同步一次就重复一份：同一个 cmid + 文件名只留一份（被笔记用到、有标注的那份优先） */
  async function dedupe(courseId) {
    const files = await DB.byIndex('files', 'courseId', courseId);
    const notes = await DB.byIndex('notes', 'courseId', courseId);
    const used = new Set(notes.flatMap(n => [...(n.sourceFileIds || []), n.deskFile]).filter(Boolean));
    const score = f => (used.has(f.id) ? 100 : 0) + (f.ink && Object.keys(f.ink).length ? 50 : 0) + (f.prep ? 10 : 0) + (f.hard ? 10 : 0) + (f.keypoints ? 10 : 0) + (f.translation ? 10 : 0) + (f.status === 'ready' ? 1 : 0);
    const groups = new Map();
    for (const f of files) {
      if (!f.moodleCmid) continue;
      const k = f.moodleCmid + '|' + (f.url ? '' : (f.origName || f.name));
      (groups.get(k) || groups.set(k, []).get(k)).push(f);
    }
    let removed = 0;
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      g.sort((a, b) => score(b) - score(a) || (a.addedAt || 0) - (b.addedAt || 0));
      for (const f of g.slice(1)) { if (used.has(f.id)) continue; await DB.del('files', f.id); removed++; }
    }
    return removed;
  }
  async function handle(p) {
    try {
      if (p.type === 'start') {
        State.sync = { total: 0, done: 0, added: 0, updated: 0, same: 0, skipped: [], failed: [], current: '正在准备…', finished: false };
        showSyncProgress(true);
        for (const c of p.courses) await ensureCourse(c);
      } else if (p.type === 'course') {
        await ensureCourse(p.course);
        if (State.sync) State.sync.total += p.total || 0;
        showSyncProgress();
      } else if (p.type === 'item') {
        const cid = byMoodle.get(p.courseId) || p.courseId;
        const r = await writeItem(cid, p.item);
        if (State.sync) { State.sync.current = p.item.name; }
        showSyncProgress();
        return r;
      } else if (p.type === 'progress') {
        if (State.sync) Object.assign(State.sync, { done: p.done, added: p.added, updated: p.updated || 0, same: p.same || 0, current: p.current || '' }, p.failed ? { failed: p.failed } : {});
        showSyncProgress();
      } else if (p.type === 'deadlines') {
        const d = Deadlines.load();
        const doneIds = new Set(d.items.filter(x => x.done).map(x => x.id));   // 自己勾掉的不要被同步冲回来
        d.items = [...d.items.filter(x => x.manual), ...p.items.map(e => ({ ...e, id: 'm' + e.id, done: doneIds.has('m' + e.id) }))];
        d.at = Date.now();
        try { localStorage.setItem('tingkeben.deadlines', JSON.stringify(d)); } catch (e) {}
      } else if (p.type === 'error') {
        if (State.sync) { State.sync.finished = true; State.sync.current = ''; State.sync.failed = [p.message]; }
        showSyncProgress(true);
        toast('同步停下了：' + p.message, 8000);
        State.sync = null; SyncUI.render();
      } else if (p.type === 'done') {
        await extractQ;
        let removed = 0;
        for (const lid of new Set(byMoodle.values())) removed += await dedupe(lid).catch(() => 0);
        if (State.sync) Object.assign(State.sync, { finished: true, current: '', failed: p.failed || [], added: p.added, updated: p.updated || 0, same: p.same || 0, removed });
        showSyncProgress(true);
        toast(`同步完成：新增 ${p.added} 项${p.updated ? `，更新 ${p.updated} 项` : ''}${removed ? `，清掉 ${removed} 个重复课件` : ''}${p.failed && p.failed.length ? `，${p.failed.length} 个失败` : ''}`, 6000);
        await loadCourses(); State.sync = null; SyncUI.render();
        autoPdfAll(2000);   // 以前导入、这次同步跳过的 PPT 也补转
        try { localStorage.setItem('tingkeben.moodleAt', String(Date.now())); localStorage.setItem('tingkeben.moodleAdded', String(p.added)); } catch (e) {}
        if (location.hash.slice(1) === 'home' || !location.hash) route();
      }
    } catch (e) { console.warn('扩展推送处理失败', e); }
  }
  async function ask(q) {
    if (q.type === 'have') return haveMap(q.moodleIds);
    return null;
  }
  return { handle, ask, dedupe };
})();
document.documentElement.dataset.tkbReply = '1';   // 告诉扩展：这一版会回话（扩展据此等待「新增/更新/已有」）
window.addEventListener('message', async e => {
  if (e.source !== window || !e.data || e.data.tkbFrom !== 'ext' || !(e.data.push || e.data.ask)) return;
  const data = e.data.push ? await ExtPush.handle(e.data.push) : await ExtPush.ask(e.data.ask).catch(() => null);
  // 回话给扩展（新版扩展会等这个，用来跳过已有文件、统计新增/更新）
  if (e.data.replyId) window.postMessage({ tkbAppReply: e.data.replyId, data: data === undefined ? null : data }, location.origin);
});

/* ---------- 从 Moodle 同步（需要 Chrome 扩展「听课本助手」） ---------- */
const Ext = {
  version: () => document.documentElement.dataset.tkbExt || null,
  call(cmd, args, timeout = 180000) {
    return new Promise((resolve, reject) => {
      const id = DB.uid('x_');
      const t = setTimeout(() => { window.removeEventListener('message', h); reject({ code: 'timeout', message: '扩展太久没回应，重新加载页面再试' }); }, timeout);
      const h = e => {
        if (e.source !== window || !e.data || e.data.tkbFrom !== 'ext' || e.data.id !== id) return;
        window.removeEventListener('message', h); clearTimeout(t);
        e.data.ok ? resolve(e.data.data) : reject(e.data.error || { message: '扩展出错' });
      };
      window.addEventListener('message', h);
      window.postMessage({ tkbTo: 'ext', id, cmd, args }, location.origin);
    });
  },
};
const MOODLE = 'https://learning.monash.edu';
const shortName = n => n.replace(/\s*-\s*(January|February|March|April|May|June|July|August|September|October|November|December)\b.*$/i, '').trim();
const b64ToBlob = (b64, type) => { const bin = atob(b64); const u = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i); return new Blob([u], { type }); };
State.sync = null;

function extGuide() {
  const chrome = /Chrome\//.test(navigator.userAgent) && !/Edg\//.test(navigator.userAgent);
  modal(`
    <h2>先装「听课本助手」</h2>
    <p style="margin:0;color:var(--muted)">自动同步 Moodle 要靠这个 Chrome 扩展，它用你自己的 Moodle 登录读取课件，只读不改。${chrome ? '' : '<br><strong style="color:var(--warn)">你现在用的不是 Chrome。同步只能在 Mac 的 Chrome 里做，iPad 用不了。</strong>'}</p>
    <ol style="margin:0;padding-left:20px;line-height:1.9">
      <li>到<a href="${SITE_HELP}" target="_blank" rel="noopener">下载页</a>下载 <b>tingkeben-helper.zip</b>，解压</li>
      <li>Chrome 地址栏输入 <code>chrome://extensions</code> 回车</li>
      <li>打开右上角「开发者模式」</li>
      <li>点「加载已解压的扩展程序」，选解压出来的 <b>tingkeben-helper</b> 文件夹</li>
      <li>以后：在已登录的 Moodle 页面点右上角「听课本助手」图标 → 勾选课程 →「同步到听课本」</li>
    </ol>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>知道了</button><button class="btn primary" id="g-reload">已装好，刷新</button></div>`, box => { $('#g-reload', box).onclick = () => location.reload(); });
}

async function syncModal(onlyCourseId) {
  if (State.sync) { showSyncProgress(true); return; }
  // Mac 版里看不到 Chrome 的扩展：同步要在 Chrome 的 Moodle 页面上点扩展图标，数据会直接送进这里
  if (!Ext.version() && document.documentElement.dataset.tkbDesktop) {
    modal(`<h2>从 Moodle 同步到 Mac 版</h2>
      <ol style="margin:0;padding-left:20px;line-height:1.9">
        <li>保持这个 Mac 版听课本开着</li>
        <li>在 <b>Chrome</b> 里打开 Moodle 并登录</li>
        <li>点 Chrome 右上角「听课本助手」图标 → 勾选课程 →「同步到听课本」</li>
      </ol>
      <p class="hint" style="margin:0">扩展会直接把课件、作业要求、成绩等送进这个窗口，进度在这里显示。需要「听课本助手」1.6 以上。</p>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>知道了</button><a class="btn primary" href="${MOODLE}/my/courses.php" target="_blank" rel="noopener">打开 Moodle</a></div>`);
    return;
  }
  if (!Ext.version()) { extGuide(); return; }
  const close = modal(`<h2>从 Moodle 同步</h2><div class="thinking"><span class="spin"></span>正在读取你的 Moodle 课程…</div>`);
  let courses;
  try { courses = await Ext.call('listCourses', {}, 60000); }
  catch (e) {
    close();
    if (e.code === 'login') modal(`<h2>先登录 Moodle</h2><p style="margin:0">Moodle 的登录过期了。打开 Moodle 登录后，直接在 Moodle 页面点右上角「听课本助手」图标同步就行。</p><div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><a class="btn primary" href="${MOODLE}/my/courses.php" target="_blank" rel="noopener">打开 Moodle 登录</a></div>`);
    else toast(e.message || '读取 Moodle 失败', 6000);
    return;
  }
  const local = await DB.all('courses');
  modal(`
    <h2>从 Moodle 同步</h2>
    <p style="margin:0;color:var(--muted);font-size:14px">会自动建好课程、按周归类，已经导入过的文件不会重复下载。</p>
    <div class="checklist">${courses.map(c => `<label><input type="checkbox" value="${c.id}" ${!onlyCourseId || local.find(l => l.moodleId === c.id && l.id === onlyCourseId) ? 'checked' : ''}>${esc(c.name)}</label>`).join('')}</div>
    <label class="switch"><input type="checkbox" id="y-ebook">也同步 E-Book 课本章节（文件大、下载慢）</label>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="y-go">开始同步</button></div>`, (box, close2) => {
    $('#y-go', box).onclick = () => {
      const ids = $$('.checklist input:checked', box).map(i => Number(i.value));
      if (!ids.length) { toast('至少选一门课'); return; }
      const ebook = $('#y-ebook', box).checked;
      close2();
      runSync(courses.filter(c => ids.includes(c.id)), ebook);
    };
  });
}

/* 同步统一交给扩展后台去跑（和在 Moodle 页面点扩展图标是同一条路）：
   扩展抓 → 推给这个页面写库；已有的文件不重下，改过的原地更新，作业要求 / 每周说明 / 成绩一起带回来。 */
async function runSync(courses, includeEbook) {
  try {
    await Ext.call('startSync', { courses, ebook: !!includeEbook }, 60000);
    toast('开始同步，进度会显示在这里', 3000);
  } catch (e) {
    toast((e && e.message) || '同步没启动起来', 6000);
  }
}

function showSyncProgress(force) {
  SyncUI.render();
  const S = State.sync; if (!S) return;
  const m = $('#modal'), box = $('#modal-box');
  const open = !m.hidden && box.dataset.sync;
  if (!open && !force) return;
  // 正开着一个能打字的弹窗（编辑正文、补充笔记…）：不抢，只弹一句话。没有输入框的弹窗（同步面板、Moodle 选择）照常换成进度
  if (!open && !m.hidden && !box.dataset.syncui && box.querySelector('textarea, input[type=text], input:not([type]), [contenteditable]')) {
    if (S.finished) toast(`Moodle 同步结束：新增 ${S.added} 项` + (S.failed.length ? `，${S.failed.length} 个没成功（点侧栏的同步状态看详情）` : ''), 6000);
    return;
  }
  const html = `
    <h2>${S.finished ? '同步完成' : '正在同步 Moodle'}</h2>
    <div class="level" style="width:100%;height:8px"><i style="width:${S.total ? Math.round(S.done / S.total * 100) : 3}%"></i></div>
    <div style="font-size:14px">${S.finished ? `新增 <b>${S.added}</b> 项${S.updated ? ` · 更新 <b>${S.updated}</b> 项` : ''}${S.same ? ` · ${S.same} 项没变化` : ''}${S.removed ? ` · 清掉 ${S.removed} 个重复` : ''}` : `${S.done} / ${S.total || '…'} · ${esc(S.current)}${S.added || S.updated ? `<div class="hint">新增 ${S.added || 0} · 更新 ${S.updated || 0}${S.same ? ' · 没变化 ' + S.same : ''}</div>` : ''}`}</div>
    ${S.skipped.length ? `<details><summary style="font-size:13px;color:var(--muted)">${S.skipped.length} 个文件类型不支持，已跳过</summary><div class="hint">${S.skipped.map(esc).join('<br>')}</div></details>` : ''}
    ${S.failed.length ? `<details ${S.finished ? 'open' : ''}><summary style="font-size:13px;color:var(--danger)">${S.failed.length} 个没同步成功</summary><div class="hint">${S.failed.map(esc).join('<br>')}</div></details>` : ''}
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>${S.finished ? '关闭' : '放到后台继续'}</button></div>`;
  if (!open) modal(html); else box.innerHTML = html;
  box.dataset.sync = '1';
  $$('[data-close]', box).forEach(b => b.onclick = () => { m.hidden = true; box.innerHTML = ''; delete box.dataset.sync; });
}
function refreshIfOn(courseId) {
  const h = location.hash.slice(1);
  if (h === 'course-' + courseId || h === 'course-' + courseId + '~files') {
    const y = window.scrollY;
    renderCourse(courseId, 'files').then(() => window.scrollTo(0, y));
  }
}

/* 识图进度只放内存（不值得为它写库、触发同步）：课程页重画时从这里取，所以进度能显示出来 */
const OcrProg = new Map();
async function ocrFile(course, f, { silent = false } = {}) {
  const original = await DB.patch('files', f.id, cur => { cur.status = 'ocr'; cur.ocrProgress = ''; });
  if (!original) return;
  f = original; refreshIfOn(course.id);
  try {
    const mime = f.type || Extract.MIME[Extract.ext(f.name)];
    let blob = await DB.getBlob(f.id);
    if (!blob) { await Sync.ensureBlob(f); blob = await DB.getBlob(f.id); }
    if (!blob) throw new Error('课件原文件还不在本机，连上网再试');
    let lastPaint = 0;
    const r = await AI.ocr(blob, mime, f.name, p => {
      f.ocrProgress = p; OcrProg.set(f.id, p);
      // 每次回调都整页重画的话，识一份长课件页面会一直闪、点不动：最多 2 秒画一次
      if (Date.now() - lastPaint > 2000) { lastPaint = Date.now(); refreshIfOn(course.id); }
    });
    f.text = r.text; if (r.pages) f.pages = r.pages;
    f.status = 'ready'; f.error = '';
    f.kind = (f.module && f.kind) || Extract.classify(f.name, f.folder, f.text);
  } catch (e) { f.status = 'error'; f.error = e.message; if (!silent) toast(e.message, 5000); }
  delete f.ocrProgress; OcrProg.delete(f.id);
  const saved = await DB.patch('files', f.id, cur => {
    if ((cur.blobAt || 0) !== (f.blobAt || 0)) return false;
    delete cur.ocrProgress;
    for (const k of ['status','text','pages','error','kind']) if (k in f) cur[k] = f[k];
  });
  refreshIfOn(course.id);
  if (saved?.status === 'ready') { toast('识图完成：' + saved.name); Learn.diffAuto([saved]); }
}

/* 没读到文字的课件（扫描版 PDF、照片、全是图的 PPT）：导入后自动排队识图，一次一个，不用再手点。
   每个文件这次打开听课本只自动试一次，失败了留着「AI 识图读文字」按钮手动重试 */
const ocrTried = new Set();
let ocrQ = Promise.resolve();
function autoOcr(f) {
  if (!f || f.status !== 'scanned' || ocrTried.has(f.id)) return;
  const s = Settings.load();
  if (!AI.textAI(s).ready && !s.geminiKey) return;
  ocrTried.add(f.id);
  ocrQ = ocrQ.then(async () => {
    const cur = await DB.get('files', f.id).catch(() => null);
    if (cur && cur.status === 'scanned') await ocrFile({ id: cur.courseId }, cur, { silent: true });
  });
}

/* ---------- 生成笔记 ---------- */
const GEN_OUTS = [['note', '笔记', '按课件顺序的中英对照讲义'], ['points', '重点', '要背的知识点'], ['quiz', '测验', '单选题 + 解析']];
const GenPref = {
  get() { try { const v = JSON.parse(localStorage.getItem('tingkeben.genouts') || 'null'); return Array.isArray(v) && v.length ? v : ['note']; } catch (e) { return ['note']; } },
  set(v) { try { localStorage.setItem('tingkeben.genouts', JSON.stringify(v)); } catch (e) {} },
};
async function generateModal({ course, preselect = [], sessionId = null, noteId = null, title: presetTitle = '' }) {
  const files = sortFiles((await DB.byIndex('files', 'courseId', course.id)).filter(f => f.status === 'ready'));
  const sessions = (await DB.byIndex('sessions', 'courseId', course.id)).sort((a, b) => b.startedAt - a.startedAt);
  if (!files.length && !sessions.length) {
    modal(`<h2>还没有能用的材料</h2>
      <p class="hint" style="margin:0">生成笔记要先有课件的文字，或者一段课堂录音。不过可以先建一份空白笔记，进去手写、录音，材料齐了再回来生成。</p>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="gm-study">${ICON.mic}手写笔记 + 课堂录音</button></div>`, (box, close) => {
      $('#gm-study', box).onclick = () => { close(); studyFlow({ courseId: course.id }); };
    });
    return;
  }
  const firstSel = files.find(f => preselect.includes(f.id));
  const defTitle = presetTitle || (sessionId ? (sessions.find(s => s.id === sessionId)?.title || '课堂笔记') : firstSel ? firstSel.name.replace(/\.[^.]+$/, '') : '');
  const p = AI.writer();
  const outs = GenPref.get();
  modal(`
    <h2>生成</h2>
    <div class="field"><label>要生成什么（可以多选）</label>
      <div class="outs" id="g-outs">${GEN_OUTS.map(([k, l, d]) => `<label class="out"><input type="checkbox" value="${k}" ${outs.includes(k) ? 'checked' : ''}><b>${l}</b><small>${d}</small></label>`).join('')}</div></div>
    <div class="field"><label>用哪些课件</label>
      ${files.length ? `<div class="checklist" id="g-files">${files.map(f => `<label><input type="checkbox" value="${f.id}" ${preselect.includes(f.id) ? 'checked' : ''}><span class="hint" style="min-width:58px">${esc(weekOf(f).label)}</span>${phaseOf(f) ? `<span class="tag ${phaseOf(f) === '预习' ? 'pre' : phaseOf(f) === '正课' ? 'cls' : phaseOf(f) === '课后' ? 'post' : 'asm'}">${phaseOf(f)}</span>` : ''}${esc(f.name)}</label>`).join('')}</div>` : '<span class="hint">这门课还没有已读取的课件</span>'}
    </div>
    ${sessions.length ? `<div class="field"><label>加上课堂录音（可选，一节课分几段录的可以都勾上）</label>
      <div class="checklist" id="g-sess">${sessions.map(s => `<label><input type="checkbox" value="${s.id}" ${s.id === sessionId ? 'checked' : ''}><span class="hint" style="min-width:58px">${new Date(s.startedAt).getMonth() + 1}/${new Date(s.startedAt).getDate()}</span>${esc(s.title)} · ${fmtTime(s.duration)}</label>`).join('')}</div>
      <span class="hint">会把老师强调的考试、作业重点单独列出来</span></div>` : ''}
    <div class="field"><label for="g-title">标题</label><input id="g-title" type="text" value="${esc(defTitle)}" placeholder="例如 Week 1 会计等式"></div>
    <div class="field g-notes-only"><label>笔记详细程度</label><div class="radios">
      <label><input type="radio" name="g-style" value="detailed" checked>详细（第一次学）</label>
      <label><input type="radio" name="g-style" value="brief">精简（考前复习）</label></div></div>
    <div class="field g-notes-only"><label for="g-extra">笔记的额外要求（可不填）</label><input id="g-extra" type="text" placeholder="例如：多给几道计算题"></div>
    <div class="modal-foot"><div class="hint grow" id="g-est"></div><button class="btn" data-close>取消</button><button class="btn primary" id="g-go">${ICON.spark}开始生成</button></div>`, (box, close) => {
    const picked = () => $$('#g-outs input:checked', box).map(i => i.value);
    const est = () => {
      const o = picked();
      $$('.g-notes-only', box).forEach(el => { el.hidden = !o.includes('note'); });
      $('#g-go', box).innerHTML = `${ICON.spark}${o.length ? '生成' + o.map(k => GEN_OUTS.find(x => x[0] === k)[1]).join(' + ') : '先选要生成什么'}`;
      const ids = $$('#g-files input:checked', box).map(i => i.value);
      const chars = files.filter(f => ids.includes(f.id)).reduce((n, f) => n + (f.text || '').length, 0);
      const sids = $$('#g-sess input:checked', box).map(i => i.value);
      const sChars = sessions.filter(s => sids.includes(s.id)).reduce((n, s) => n + (s.segments || []).reduce((m, g) => m + (g.en || '').length + (g.zh || '').length, 0), 0);
      const wan = (chars + sChars) / 10000;
      const ai = AI.textAI();
      if (!ai.ready) { $('#g-est', box).innerHTML = `还不能生成：<a href="#settings~ai">${esc(ai.need)}</a>`; $('#g-est a', box).onclick = () => close(); return; }
      $('#g-est', box).textContent = `用 ${p.label}（${p.name}）· 材料约 ${wan >= 1 ? wan.toFixed(1) + ' 万字' : Math.round(chars + sChars) + ' 字'}` + (o.length > 1 || (o.length && !o.includes('note')) ? ' · 只生成勾选的，不会多出别的' : '');
    };
    $$('input,select', box).forEach(i => i.addEventListener('change', est)); est();
    $('#g-go', box).onclick = async () => {
      const o = picked();
      if (!o.length) { toast('先勾选要生成什么'); return; }
      GenPref.set(o);
      const ids = $$('#g-files input:checked', box).map(i => i.value);
      // 按上课先后排好；sid = 最晚的一段（老字段 note.sessionId 用）
      const sids = sessions.filter(s => $$('#g-sess input:checked', box).some(i => i.value === s.id)).sort((a, b) => a.startedAt - b.startedAt).map(s => s.id);
      const sid = sids[sids.length - 1] || null;
      if (!ids.length && !sid) { toast('至少选一个课件或一段录音'); return; }
      if (!o.includes('note') && !ids.length) { toast('只出重点 / 卡片 / 测验时要选课件（录音要先生成笔记）'); return; }
      // 没填 key、额度用完又没人顶：窗口留着，直接说差哪一步，别先建一份出错的笔记
      const ai = AI.textAI();
      if (!ai.ready) { est(); toast('还不能生成，原因写在按钮旁边'); return; }
      const title = $('#g-title', box).value.trim() || (sid ? '课堂笔记' : files.find(f => f.id === ids[0]).name.replace(/\.[^.]+$/, ''));
      const style = $('input[name=g-style]:checked', box).value;
      const extra = $('#g-extra', box).value.trim(); // 关窗之前先读，关了就读不到了
      close();
      const parts = o.filter(k => k !== 'note');
      try {
        if (o.includes('note')) {
          const id = await startGeneration({ course, fileIds: ids, sessionId: sid, sessionIds: sids, title, style, extra, noteId, thenParts: parts });
          if (!id) return;
          State.selected = [];
          location.hash = 'note-' + id;
        } else {
          // 不要笔记：建一份只放复习材料的记录，直接从课件出重点 / 卡片 / 测验
          const n = noteId ? await DB.get('notes', noteId) : { id: DB.uid('n_'), courseId: course.id, createdAt: Date.now(), markdown: '', status: 'done', model: '' };
          Object.assign(n, { title, sourceFileIds: [...new Set([...(n.sourceFileIds || []), ...ids])] });
          await DB.put('notes', n);
          State.selected = [];
          location.hash = 'note-' + n.id + '~' + parts[0];
          Study.background(n.id, parts);
        }
      } catch (e) { toast('没能开始生成：' + e.message, 6000); }
    };
  });
}

function sessionTranscript(s) {
  return Timeline.rows(s).map(g => `[${fmtTime(g.t)}]${g.important ? '【重点】' : ''}${g.starred ? '【学生标记】' : ''} ${g.en}\n　　${g.zh || ''}`).join('\n');
}

/* ---------- 笔记的课件：建好以后也能随时加新课件 / 去掉课件 ----------
   · 勾选这门课已有的课件，或者直接从电脑上传新的（上传完自动勾上）
   · 新加的课件可以只「加进来」（左边能看、能在课件上写），也可以让 AI 把它的内容整理好接在笔记后面
     —— 原来的笔记文字、手写、文本框都不动，只在最后多出新的几块 */
async function noteFilesModal(note, course, after) {
  if (!course) course = await DB.get('courses', note.courseId);
  const before = new Set(note.sourceFileIds || []);
  let chosen = new Set(before);
  let q = '';
  const usable = f => f.status !== 'link' && f.status !== 'error';
  const load = async () => sortFiles((await DB.byIndex('files', 'courseId', course.id)).filter(usable));
  let files = await load();
  modal(`<h2>这份笔记的课件</h2>
    <p class="hint" style="margin:0">勾上的课件会出现在笔记左边，也能拿来生成笔记。随时可以再来加新的。</p>
    <div class="row" style="gap:8px;margin-top:10px">
      <input type="search" id="nf-q" placeholder="搜课件名字 / 第几周" style="flex:1;min-width:0">
      <label class="btn small" style="cursor:pointer">＋ 从电脑上传<input type="file" id="nf-up" multiple accept=".pdf,.ppt,.pptx,.doc,.docx,.txt,.md,.zip,.png,.jpg,.jpeg" hidden></label>
    </div>
    <div class="nf-list" id="nf-list"></div>
    <div id="nf-mode"></div>
    <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-close>取消</button><button class="btn primary" id="nf-ok">保存</button></div>`, (box, close) => {
    const list = $('#nf-list', box), modeEl = $('#nf-mode', box);
    const paint = () => {
      const shown = files.filter(f => !q || (f.name + ' ' + weekOf(f).label + ' ' + (f.folder || '')).toLowerCase().includes(q));
      list.innerHTML = shown.length ? shown.map(f => `<label class="nf-item${chosen.has(f.id) ? ' on' : ''}"><input type="checkbox" data-f="${f.id}" ${chosen.has(f.id) ? 'checked' : ''}>
        <span class="grow"><b>${esc(f.name)}</b><span class="hint">${esc(weekOf(f).label)}${f.status === 'extracting' ? ' · 正在读取文字…' : f.status === 'scanned' ? ' · 扫描件' : ''}</span></span></label>`).join('')
        : `<div class="empty" style="padding:18px">${files.length ? '没有找到' : '这门课还没有课件，点「从电脑上传」，或者先从 Moodle 同步'}</div>`;
      $$('[data-f]', list).forEach(cb => cb.onchange = () => { cb.checked ? chosen.add(cb.dataset.f) : chosen.delete(cb.dataset.f); cb.closest('.nf-item').classList.toggle('on', cb.checked); paintMode(); });
      paintMode();
    };
    const paintMode = () => {
      const added = [...chosen].filter(x => !before.has(x));
      if (!added.length || !String(note.markdown || '').trim()) { modeEl.innerHTML = ''; return; }
      const keep = modeEl.querySelector('input[name=nf-m]:checked');
      const v = keep ? keep.value : 'link';
      modeEl.innerHTML = `<div class="field" style="margin-top:12px"><label>新加的 ${added.length} 份课件</label>
        <label class="radio"><input type="radio" name="nf-m" value="link" ${v === 'link' ? 'checked' : ''}> 只加进来：左边能看、能在课件上写，笔记文字不变</label>
        <label class="radio"><input type="radio" name="nf-m" value="append" ${v === 'append' ? 'checked' : ''}> 把新课件的内容整理好，接在笔记后面（${AI.textAI().label}，原来的笔记和手写都不动）</label></div>`;
    };
    $('#nf-q', box).oninput = e => { q = e.target.value.trim().toLowerCase(); paint(); };
    $('#nf-up', box).onchange = async e => {
      const picked = [...e.target.files]; e.target.value = '';
      if (!picked.length) return;
      const recs = (await importFiles(course, picked)) || [];
      recs.forEach(r => chosen.add(r.id));
      files = await load(); paint();
    };
    $('#nf-ok', box).onclick = async () => {
      const ids = files.map(f => f.id).filter(id => chosen.has(id));
      // 不在这门课列表里的老 id（比如被删的课件）顺手清掉
      const added = ids.filter(x => !before.has(x));
      const mode = (modeEl.querySelector('input[name=nf-m]:checked') || {}).value || 'link';
      const fresh = await DB.get('notes', note.id) || note;
      pinAiFiles(fresh);
      fresh.sourceFileIds = ids;
      if (!ids.includes(fresh.deskFile)) fresh.deskFile = added[0] || ids[0] || '';
      else if (added.length) fresh.deskFile = added[0];   // 刚加的课件直接显示在左边
      await DB.put('notes', fresh);
      Object.assign(note, { sourceFileIds: fresh.sourceFileIds, deskFile: fresh.deskFile });
      close();
      const removed = [...before].filter(x => !ids.includes(x)).length;
      toast(added.length || removed ? `课件已更新：加了 ${added.length} 份${removed ? `，去掉 ${removed} 份` : ''}` : '课件没有变化', 2000);
      if (added.length && mode === 'append') appendFromFiles(fresh, course, added, after);
      after && after();
    };
    paint();
  });
}

/* 把新课件整理成笔记，接在原来的笔记后面。只新增板块，原来板块的编号不变，手写就不会跑位。 */
async function appendFromFiles(note, course, fileIds, after) {
  if (!keysReady().notes) { toast(AI.textAI().need + '。弄好才能整理笔记', 4000); return; }
  const job = Jobs.start('note-add:' + note.id, '补进笔记：' + note.title);
  try {
    // 刚上传的课件可能还在读文字，等一下（最多 90 秒）
    let files = [];
    for (let t = 0; t < 90; t++) {
      files = (await Promise.all(fileIds.map(id => DB.get('files', id)))).filter(Boolean);
      if (!files.some(f => f.status === 'extracting')) break;
      job.phase('等课件读完文字', 0, .05, { expectSec: 20 });
      await new Promise(r => setTimeout(r, 1000));
    }
    const src = files.filter(f => (f.text || '').trim());
    if (!src.length) { job.done(); toast('新课件还读不出文字（扫描件正在后台 AI 识图，好了再生成），这次只加进来了', 5000); return; }
    job.phase('正在读课件、理清思路', .05, .35, { expectLen: 4000 });
    const extra = [note.extra || '', '这是同一份笔记的续写：学生已经有前面的笔记，现在只需要把下面这几份新课件整理成笔记，接在后面。不要重复写课程介绍，第一行用二级标题写这份课件讲的主题（标题里带上课件名），其余格式和前面保持一致。'].filter(Boolean).join('\n');
    const mat = { courseName: course.name, title: note.title, sources: src.map(f => ({ name: f.name, text: (f.text || '').slice(0, 600000) })), transcript: '', highlights: [], style: note.style || 'detailed', extra };
    const user = AI.notesPrompt(mat);
    let writing = false;
    // 「这是续写」Claude 那边用 append 说，extra 里只留学生自己写的要求
    const text = await AI.write('notes', { ...mat, extra: note.extra || '', append: true }, {
      system: AI.NOTES_SYSTEM, user, purpose: 'notes', onSwitch: w => { writing = false; swapPhase(job, w); },
      onThinking: t => { if (!writing) job.think(t, '正在读课件、理清思路', .05, .35, 4000); },
      onText: t => { if (!writing) { writing = true; job.phase('正在写笔记', .35, .98, { expectLen: 8000 }); } job.len(t.length).sub(`已写 ${t.length} 字`); },
    });
    let add = String(text || '').trim().replace(/^#\s[^\n]*\n+/, '');   // 去掉续写里多出来的一级大标题
    // 记上这段属于哪份课件，笔记页左边选这份课件时右边才只显示它
    if (src.length === 1 && !/^##\s*📄/m.test(add)) add = `## 📄 课件：${src[0].name}\n\n` + add;
    if (!add) throw new Error(AI.textAI().label + ' 没有返回内容');
    const saved = await DB.patch('notes', note.id, n => {
      n.aiFiles = [...new Set([...aiFilesOf(n), ...src.map(f => f.id)])];
      Board.appendMd(n, add);
    });
    if (!saved) throw new Error('笔记已被删除');
    job.done();
    toast(`新课件的笔记已经接在后面了（${src.length} 份）`, 3000);
    if (location.hash.slice(1).startsWith('note-' + note.id) || location.hash.slice(1) === 'desk-' + note.id) { after ? after() : route(); }
  } catch (e) { job.done(); toast('补进笔记失败：' + e.message, 6000); }
}

/* 本机发起、还没结束的生成（笔记 id 列表，存 localStorage）。
   开机扫尾只修这里面的：status 是 generating 的笔记也可能是另一台设备正在生成、或者早生成好了只是还没同步过来，不能碰 */
const LOCAL_GENS = 'tingkeben.localGens';
function localGens() { try { const a = JSON.parse(localStorage.getItem(LOCAL_GENS) || '[]'); return Array.isArray(a) ? a : []; } catch (e) { return []; } }
function markLocalGen(id, on) {
  try { const s = new Set(localGens()); if (on) s.add(id); else s.delete(id); if (s.size) localStorage.setItem(LOCAL_GENS, JSON.stringify([...s])); else localStorage.removeItem(LOCAL_GENS); } catch (e) { /* 存不了就算了，最多开机时不帮它改状态 */ }
}

/* sessionIds：用这几段录音（不传就只用 sessionId 那一段）；hw / extraNotes：这次额外交给 AI 的材料（画板上认出来的手写、补充笔记），不存进 note.extra */
async function startGeneration({ course, fileIds, sessionId, sessionIds, title, style, extra, hw = '', extraNotes = '', noteId, thenParts = [], keepSources = false }) {
  // 同一份笔记同时跑两次生成会互相覆盖，本机记录也会乱（工作台的「重新生成」按钮没挡这个）
  if (noteId && State.gens.has(noteId)) { toast('这份笔记正在生成，等它写完'); return null; }
  if (await blockIfUnread(fileIds)) return null;
  const files = await Promise.all(fileIds.map(id => DB.get('files', id)));
  const sessions = (await Promise.all((sessionIds || (sessionId ? [sessionId] : [])).map(id => DB.get('sessions', id)))).filter(x => x && (x.segments || []).length);
  const p = AI.writer();
  const note = noteId ? await DB.get('notes', noteId) : { id: DB.uid('n_'), courseId: course.id, createdAt: Date.now() };
  if (!note) { toast('这份笔记已经被删掉了'); return null; }
  // 原来的笔记文字：生成过程中一直留在库里，失败 / 中途停止时还能保住（以前一开始就清空，断网、余额不足就整份没了，还会同步到别的设备）
  const prevMd = String(note.markdown || '');
  const had = !!prevMd.trim();
  // 老笔记没记过 aiFiles 时是按 sourceFileIds 推算的；下面要改 sourceFileIds，先按原样记死，失败保留原文时它才对得上原文
  if (had) pinAiFiles(note);
  // model、aiFiles 描述的是「正文是谁、用哪些课件写的」，等新正文真的写进去时再一起改（见下面收尾）
  const mine = { model: p.label + ' ' + p.name, aiFiles: fileIds.slice() };
  // keepSources：只拿其中一份课件生成时，别把笔记里其他已经加进来的课件丢掉
  Object.assign(note, { title, sourceFileIds: keepSources ? [...new Set([...(note.sourceFileIds || []), ...fileIds])] : fileIds, sessionId: sessionId || note.sessionId, style, extra, markdown: prevMd, status: 'generating', error: '' });
  markLocalGen(note.id, true);   // 先记下来再写库：万一写完就崩，开机也知道这条是本机发起的
  // 这次用到的录音都记到笔记上（以前只记最后一段，问 AI 时前面几段读不到）；setNoteSessions 里会写库
  try {
    await setNoteSessions(note, noteSessionIds(note).concat(sessions.map(x => x.id)), { creating: !noteId, generating:true, append:true });
  } catch (e) { markLocalGen(note.id,false); toast('未能开始生成。' + e.message,6000); return null; }
  const gen = { text: '', think: '', thought: false, ctl: new AbortController(), listeners: new Set() };
  State.gens.set(note.id, gen);
  // 进度条：连接 → 读课件思考 → 写笔记（按已写字数估算）
  const job = Jobs.start('note:' + note.id, '生成笔记：' + title);
  const srcChars = files.filter(Boolean).reduce((n, f) => n + (f.text || '').length, 0);
  const expectWrite = Math.max(3000, Math.min(style === 'brief' ? 6000 : 14000, srcChars * (style === 'brief' ? .35 : .8)));
  let phase = 0;
  const ping = () => {
    if (gen.text && phase < 2) { phase = 2; job.phase('正在写笔记', .35, .98, { expectLen: expectWrite }); }
    else if (gen.thought && phase < 1) phase = 1;   // 开始想了就算，不看有没有字：Claude 平时不给看它想了什么
    if (phase === 2) job.len(gen.text.length).sub(`已写 ${gen.text.length} 字`);
    else if (phase === 1) job.think(gen.think, '正在读课件、理清思路', .05, .35, 4000);
    gen.listeners.forEach(fn => fn());
  };
  job.phase('正在连接 ' + p.label, 0, .05, { expectSec: 3 });
  const mat = {
    courseName: course.name, title,
    sources: files.filter(Boolean).map(f => ({ name: f.name, text: (f.text || '').slice(0, 600000) })),
    transcript: sessions.map((x, i) => (sessions.length > 1 ? `### 第 ${i + 1} 段 · ${x.title}（${fmtDate(x.startedAt)}）\n` : '') + sessionTranscript(x)).join('\n\n'),
    highlights: sessions.flatMap(x => (x.highlights || []).map(h => `[${sessions.length > 1 ? x.title + ' ' : ''}${fmtTime(h.t)}] ${h.near}`)),
    style, extra,
  };
  // DeepSeek 的提示词没有单独放手写和补充笔记的地方，跟在「额外要求」后面；Claude 那边分开给
  const addendum = [hw ? '学生的课堂手写笔记如下，请整合进对应的地方（保留他的意思，标「✍️ 我的手写」）：\n' + hw : '', extraNotes ? '学生课后补充的笔记如下，请整合进对应的地方：\n' + extraNotes : ''].filter(Boolean).join('\n\n');
  const user = AI.notesPrompt({ ...mat, extra: [extra, addendum].filter(Boolean).join('\n\n') });
  let autoStudy = false;
  (async () => {
    let res, msg = '', ms = 0;   // res：收尾时要写回的字段（只写这次生成负责的）；msg：写完后提示的话
    try {
      const text = await AI.write('notes', { ...mat, hw, extraNotes }, {
        system: AI.NOTES_SYSTEM, user, signal: gen.ctl.signal, purpose: 'notes',
        // Claude 刚好没额度了，这份改由 DeepSeek 写：笔记上记的、进度条上写的都跟着改
        onSwitch: w => { mine.model = w.label + ' ' + w.name; gen.think = ''; gen.thought = false; phase = 0; swapPhase(job, w); },
        onThinking: t => { gen.think = t; gen.thought = true; ping(); },
        onText: t => { gen.text = t; ping(); },
      });
      res = Object.assign({ markdown: text, status: 'done', error: '' }, mine);
      autoStudy = thenParts.length > 0 || Settings.load().autoStudy === true;
      msg = '笔记生成好了：' + title + (autoStudy ? '，接着出你勾选的复习材料…' : '');
    } catch (e) {
      const stop = e.name === 'AbortError', part = gen.text || '';
      // 原来有内容时，什么情况下保留原文：
      // · 出错（断网、余额不足、超时）：一律保留原文，新写的半截不要 —— 半截笔记顶掉一整份完整笔记，等于丢数据
      // · 自己点的停止：新写的不比原来短才换成新的（用户多半是觉得够了才停）；比原来短就保留原文，
      //   因为停下来的那份必然缺后半截，而原文是完整的。宁可让用户再点一次重新生成，也不悄悄丢内容
      if (had && (!stop || part.trim().length < prevMd.trim().length)) {
        // error 留空、只用 toast 说：笔记页对「有正文又有 error」的统一加「内容可能不完整」，会让人以为原文也被截断了
        res = { status: 'done', error: '' };
        msg = stop ? '已停止：新写的还没原来的多，原来的笔记保留着' : '重新生成没成功（' + e.message + '），原来的笔记保留着'; ms = 6000;
      } else {
        res = Object.assign({ markdown: part, status: part ? 'done' : 'error', error: stop ? '已停止' : e.message }, part ? mine : {});
        if (!stop) { msg = e.message; ms = 6000; }
      }
      // 笔记断了不等于勾选的那几样不用出了：照样从写好的部分（或保留的原文）和课件出（自己点的停止除外）
      autoStudy = !stop && thenParts.length > 0;
    }
    // 生成期间用户可能在写手写、别的设备也可能同步过来改动：读库里最新那条，只改上面这几样
    let saved = null, bad = '';
    try { saved = await DB.patch('notes', note.id, cur => { Object.assign(cur, res); }); markLocalGen(note.id, false); }
    catch (e) { bad = e.message; }   // 没存上：本机记录留着，下次打开时开机扫尾会把它从「生成中」改回来
    finally {
      State.gens.delete(note.id);   // 不管存没存上都要清，不然界面一直卡在「生成中」
      job.done();
      ping();
    }
    if (bad) { toast('笔记没存上：' + bad, 6000); return; }
    // 生成期间笔记被删了（patch 返回 null，没写回）：不提示、也不接着出复习材料
    if (!saved) return;
    if (msg) toast(msg, ms || undefined);
    if (autoStudy) Study.background(note.id, thenParts.length ? thenParts : ['points', 'quiz']);
  })();
  return note.id;
}

/* ---------- 学习流程：手写笔记 + 课堂录音 ---------- */

/* 新建一份空白笔记。不要求先有课件 —— 画板和录音本来就不依赖课件，
   课件只是左边拿来对照的东西，随时后补。 */
async function newBlankNote(course, { files = [], title = '' } = {}) {
  const f = files[0] || null;
  const n = {
    id: DB.uid('n_'), courseId: course.id, createdAt: Date.now(),
    title: title || `${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} 课堂笔记`,
    markdown: '', status: 'done', sourceFileIds: files.slice(), deskFile: f, model: '',
  };
  await DB.put('notes', n);
  return n;
}

/* 一个入口：进去就是「中间画板 + 右栏实时录音」，课件可有可无。
   以前想学习必须先导课件，没课件就只能在空页面干瞪眼；现在课件只影响左栏。 */
async function studyFlow({ courseId = null, noteId = null, title = '' } = {}) {
  const courses = State.courses;
  if (!courses.length) { toast('先在首页点「新建课程」，建一门课再开始'); return; }
  const course = courses.find(c => c.id === courseId) || courses[0];
  const [allFiles, allNotes] = await Promise.all([
    DB.byIndex('files', 'courseId', course.id),
    DB.byIndex('notes', 'courseId', course.id),
  ]);
  const ready = sortFiles(allFiles.filter(f => f.status === 'ready' || isPdf(f)));
  const notes = allNotes.sort((a, b) => b.createdAt - a.createdAt);
  modal(`<h2>${ICON.mic}手写笔记 + 课堂录音</h2>
    <p class="hint" style="margin:0">不用课件也能开始。iPad 上用 Apple Pencil 直接在笔记上写，右栏同时录音并出中文字幕；下课后点「优化笔记」，AI 把老师讲的和你手写的合到一起。</p>
    <div class="field"><label for="sf-c">哪门课</label><select id="sf-c">${courses.map(c => `<option value="${c.id}" ${c.id === course.id ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select></div>
    <div class="field"><label for="sf-f">左边放哪份课件（可以不选）</label>
      <select id="sf-f"><option value="">不用课件 / 还没有</option>${ready.map(f => `<option value="${f.id}">${esc(weekOf(f).label)} · ${esc(f.name)}</option>`).join('')}</select>
      <span class="hint">${ready.length ? '只影响左栏显示，不影响手写和录音；上课时也能换' : '这门课还没有课件，左栏先空着。课件以后导进来，再进工作台一样能看'}</span></div>
    <div class="field"><label for="sf-n">记在哪份笔记</label>
      <select id="sf-n"><option value="">新建一份空白笔记</option>${notes.map(n => `<option value="${n.id}" ${n.id === noteId ? 'selected' : ''}>${esc(n.title)}</option>`).join('')}</select></div>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="sf-go">${ICON.mic}进入：笔记 + 录音</button></div>`, (box, close) => {
    $('#sf-c', box).onchange = e => { close(); studyFlow({ courseId: e.target.value }); };
    $('#sf-go', box).onclick = async () => {
      const fid = $('#sf-f', box).value;
      const chosen = $('#sf-n', box).value;
      let n = chosen ? await DB.get('notes', chosen) : null;
      if (!n) n = await newBlankNote(course, { files: fid ? [fid] : [], title });
      if (fid) {
        n.deskFile = fid;
        pinAiFiles(n);
        if (!(n.sourceFileIds || []).includes(fid)) n.sourceFileIds = [...(n.sourceFileIds || []), fid];
        await DB.put('notes', n);
      }
      // 进工作台先把分栏对到手写和录音：中间笔记 + 右边录音
      DeskPref.set({ mtab: 'note', rtab: 'live' });
      close();
      location.hash = 'desk-' + n.id;
    };
  });
}

/* 两个 AI 笔记入口共用的「参考范围」：课件 / 课堂录音 / 画板手写 / 补充笔记，默认全勾，
   不用再一份课件一份课件地点。read(box) 读出勾了哪些。 */
async function aiRange(note, { optimize }) {
  const files = sortFiles((await Promise.all((note.sourceFileIds || []).map(id => DB.get('files', id)))).filter(Boolean));
  const sessions = (await noteSessions(note)).filter(s => (s.segments || []).length);
  const ai = new Set(aiFilesOf(note));
  const ink = Board.hasInk(note);
  const html = `<div class="field"><label>参考范围</label><div class="checklist" id="ar-list">
    ${files.map(f => `<label><input type="checkbox" data-k="file" value="${f.id}" checked><span class="ic">${ICON.book}</span>${esc(f.name)}${optimize && !ai.has(f.id) ? ' <span class="hint">还没生成笔记，整理好接在最后</span>' : ''}</label>`).join('')}
    ${sessions.map(s => `<label><input type="checkbox" data-k="rec" value="${s.id}" checked><span class="ic">${ICON.mic}</span>${esc(s.title)} <span class="hint">${fmtDate(s.startedAt)} · ${fmtTime(s.duration)}</span></label>`).join('')}
    ${ink ? '<label><input type="checkbox" data-k="ink" checked>✍️ 画板手写 <span class="hint">用 Gemini 识别</span></label>' : ''}
    ${files.length || sessions.length || ink ? '' : '<span class="hint">这份笔记还没有课件、录音和手写，可以在下面写补充笔记</span>'}
  </div></div>
  <div class="field"><label for="ar-extra">补充笔记（可选）</label>
    <textarea id="ar-extra" style="min-height:110px" placeholder="课上额外记的、老师口头说的、课后想补充的…">${esc(note.extraNotes || '')}</textarea></div>
  ${sessions.length ? '' : '<div class="hint">这份笔记还没关联课堂录音。<button class="btn small ghost" id="ar-link">关联课堂录音</button></div>'}`;
  const read = box => {
    const on = k => $$(`#ar-list input[data-k="${k}"]:checked`, box).map(i => i.value);
    return { files: on('file'), sessions: on('rec'), ink: on('ink').length > 0, extra: $('#ar-extra', box).value.trim(), ai };
  };
  return { html, read };
}
async function saveExtra(note, extra) { if (extra !== (note.extraNotes || '')) { note.extraNotes = extra; await DB.patch('notes', note.id, cur => { cur.extraNotes = extra; }); } }

/* 优化原笔记：用勾选的录音 / 手写 / 补充笔记，把笔记里没有的插到最相关的那块后面。
   已经生成的内容一个字不改，只多出「🎙 课堂补充」几块；勾上的课件里还没生成过笔记的，整理好接在最后。 */
async function enhanceNote(note, course, after) {
  if (!String(note.markdown || '').trim()) return regenNote(note, course, after);
  const r = await aiRange(note, { optimize: true });
  modal(`<h2>${ICON.spark}优化笔记</h2>
    <p class="hint" style="margin:0">把录音里老师讲的、你手写和补充的，插到笔记里最相关的位置（可能在中间）。已经生成的内容不会改动。</p>
    ${r.html}
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="ar-go">开始优化</button></div>`, (box, close) => {
    const lk = $('#ar-link', box); if (lk) lk.onclick = () => { close(); linkSessionModal(note, () => enhanceNote(note, course, after)); };
    $('#ar-go', box).onclick = async () => {
      const sel = r.read(box);
      const fresh = sel.files.filter(id => !sel.ai.has(id));
      const cls = sel.sessions.length || sel.ink || sel.extra;
      if (!cls && !fresh.length) { toast('勾上录音或手写，或者写几句补充笔记，才有东西可以插进去'); return; }
      await saveExtra(note, sel.extra);
      close();
      if (cls) { toast('开始优化笔记，左下角能看进度'); await insertFromClass(note, course, sel, after); }
      if (fresh.length) await appendFromFiles(note, course, fresh, after);
    };
  });
}

const INSERT_SYSTEM = `你是给英语不好的中国留学生（Monash 马来西亚分校商科 Diploma）补课堂笔记的助教。用简体中文写，专业术语写成「中文（English）」。
你会拿到：一份已经写好的笔记，切成了编号的板块 [#1] [#2] …；这节课的录音转写（语音识别，有错字，结合上下文纠正）、学生手写、学生课后补充的笔记、学生标记的重点和没听懂的地方，可能还有课件原文做参考。
任务：把笔记里还没有的、老师特别强调的、学生自己记的东西，插到最相关的板块后面。
硬规则：
1. 原来的板块一个字都不能改、不能重写、不能删，你只输出要插进去的新内容。
2. 每一段插入单独一行写「<<<插入 N>>>」开头（N = 插在第 N 块后面；插在最前面写 0），下一行起是 Markdown。
3. 每段第一行写「## 🎙 课堂补充：小标题」，正文用 ### 小标题或要点，正文里不要再出现 ## 或 # 标题。
4. 只写笔记里没有的，不要把已有内容再抄一遍；同一个板块的补充合成一段。
5. 老师强调「会考」的标「⭐ 可能考」；考试 / 作业 / 截止日期写清楚；学生没听懂的地方用中文讲清楚；学生手写的内容保留他的意思，标「✍️ 我的手写」。
6. 能对上时间就在条目后标（12:30），拿不准的标「（不确定）」。找不到相关板块的，插在最后一块后面。
没有值得补的就只输出「（无）」。`;

/* 解析「<<<插入 N>>>」：N 换成那块的编号 p（AI 写的时候用户可能还在改笔记，按 p 找比按位置稳） */
function parseInserts(out, list) {
  const parts = String(out || '').split(/^\s*<<<\s*插入\s*(\d+)\s*>>>\s*$/m);
  const res = [];
  for (let k = 1; k < parts.length; k += 2) {
    const N = Number(parts[k]);
    const lines = String(parts[k + 1] || '').trim().split('\n');
    if (!lines.join('').trim() || /^[（(]无[）)]$/.test(lines.join('').trim())) continue;
    // 正文里的大标题降成三级，不然会被切成新的一块、还可能被当成「📄 课件」分界
    let md = lines.map((l, i) => i && /^#{1,2}\s/.test(l) ? l.replace(/^#{1,2}\s/, '### ') : l).join('\n').trim();
    if (!/^##\s/.test(md)) md = '## 🎙 课堂补充\n\n' + md.replace(/^#\s/, '### ');
    const t = N ? (list.find(x => x.i === N) || list[list.length - 1]) : null;
    res.push({ p: t ? t.b.p : null, md });
  }
  return res;
}

async function insertFromClass(note, course, sel, after) {
  if (!keysReady().notes) { toast(AI.textAI().need + '。弄好才能整理笔记', 4000); return; }
  const job = Jobs.start('recap:' + note.id, '优化笔记：' + note.title);
  const flush = async () => { if (Board.current && Board.current.note && Board.current.note.id === note.id) await Board.current.flush(); };
  try {
    await flush();
    let hw = '';
    if (sel.ink) {
      job.phase('正在识别画板上的手写', 0, .3, { expectSec: 40 });
      try { hw = await Recap.handwriting(await DB.get('notes', note.id) || note, t => job.sub(t)); }
      catch (e) { toast('手写识别没成功（' + String(e.message).slice(0, 70) + '），这次先不用手写', 6000); }
    }
    const sessions = (await Promise.all(sel.sessions.map(id => DB.get('sessions', id)))).filter(x => x && (x.segments || []).length);
    if (!sessions.length && !hw && !sel.extra) throw new Error('没有能用的录音、手写或补充笔记');
    const base = await DB.get('notes', note.id) || note;
    const blocks = Board.world(base).blocks;
    // 多份课件：只给 AI 看勾上的那几份课件的块（编号仍是整份笔记里的编号）
    const pick = new Set(sel.files), byFile = pick.size && blocks.some(b => b.f);
    const list = blocks.map((b, k) => ({ i: k + 1, b })).filter(x => !byFile || !x.b.f || pick.has(x.b.f));
    if (!list.length) throw new Error('勾上的课件在这份笔记里还没有内容');
    const noteFull = list.map(x => `[#${x.i}]\n${String(x.b.text || '').trim().slice(0, 3000)}`).join('\n\n');
    const noteTxt = noteFull.slice(0, 80000);
    const refs = (await Promise.all(sel.files.filter(id => sel.ai.has(id)).map(id => DB.get('files', id)))).filter(f => f && (f.text || '').trim());
    const refFull = refs.map(f => `===== ${f.name} =====\n${f.text.slice(0, 60000)}`).join('\n\n');
    const refTxt = refFull.slice(0, 150000);
    const limited = noteFull.length > noteTxt.length || refFull.length > refTxt.length ||
      list.some(x => String(x.b.text || '').trim().length > 3000) || refs.some(f => f.text.length > 60000);
    if (limited) toast('材料较长，AI 只参考部分笔记或课件。原文会完整保留。', 6500);
    const marks = sessions.flatMap(x => (x.highlights || []).map(h => `[${x.title} ${fmtTime(h.t)}] ${h.near || ''}`));
    const cfs = sessions.flatMap(x => (x.confused || []).map(c => `[${x.title} ${fmtTime(c.t)}] ${c.near || ''}`));
    // 录音全部带上；实在太长时省掉的是最早的句子，并且会在文字里告诉 AI（以前是只留开头 18 万字，刚录的那节课反而被砍掉）
    const transcript = sessions.length ? Chat.fitTranscripts(sessions, 300000).text : '';
    const user = `课程：${course ? course.name : ''}\n笔记标题：${base.title}\n\n<笔记板块（最后一块是 #${list[list.length - 1].i}）>\n${noteTxt}\n</笔记板块>\n\n<学生标记的重点时间>\n${marks.join('\n') || '（没有）'}\n</学生标记的重点时间>\n\n<学生没听懂的地方>\n${cfs.join('\n') || '（没有）'}\n</学生没听懂的地方>\n\n<学生手写>\n${hw || '（没有）'}\n</学生手写>\n\n<学生课后补充的笔记（他自己记的，优先采用）>\n${sel.extra || '（没有）'}\n</学生课后补充的笔记>\n\n<录音转写>\n${transcript || '（没有）'}\n</录音转写>${refTxt ? `\n\n<课件原文（只做参考，对上术语和位置）>\n${refTxt}\n</课件原文>` : ''}`;
    let started = false;
    const out = await AI.write('insert', { courseName: course ? course.name : '', title: base.title, noteTxt, lastNo: list[list.length - 1].i, marks, cfs, hw, extra: sel.extra, transcript, refTxt }, { system: INSERT_SYSTEM, user, thinking: false, maxTokens: 8000, purpose: 'recap', onSwitch: w => { started = false; swapPhase(job, w); }, onThinking: t => { if (!started) job.think(t, '正在对照笔记和课堂内容', .05, .35, 3000); }, onText: t => { if (!started) { started = true; job.phase('正在把课堂内容插进笔记', .35, .97, { expectLen: 3500 }); } job.len(t.length).sub(`已写 ${t.length} 字`); } });
    const ins = parseInserts(out, list);
    if (!ins.length) { toast('对照下来，笔记里都已经有了，没有要补的', 4000); return; }
    await flush();
    const saved = await DB.patch('notes', note.id, n => {
      const wb = Board.world(n).blocks;
      Board.insertMd(n, ins.map(x => { const at = x.p == null ? 0 : wb.findIndex(b => b.p === x.p) + 1; return { i: at > 0 || x.p == null ? at : wb.length, md: x.md }; }));
      n.recapAt = Date.now();
    });
    if (!saved) throw new Error('笔记已被删除');
    toast(`笔记优化好了：插进去 ${ins.length} 段课堂补充`, 3000);
    if (location.hash.slice(1).startsWith('note-' + note.id) || location.hash.slice(1) === 'desk-' + note.id) { after ? after() : route(); }
  } catch (e) { toast('优化笔记失败：' + e.message, 6000); }
  finally { job.done(); }
}

/* 新生成 / 重新生成：用勾选的课件 + 录音 + 手写 + 补充笔记写一整份新笔记，覆盖原来的文字（手写笔迹和文本框留着） */
async function regenNote(note, course, after) {
  const had = !!String(note.markdown || '').trim();
  const r = await aiRange(note, { optimize: false });
  modal(`<h2>${ICON.spark}${had ? '重新生成 AI 笔记' : '生成 AI 笔记'}</h2>
    <p class="hint" style="margin:0">${had ? '用勾选的材料重新写一整份笔记，<b>会覆盖现在笔记里的全部文字</b>（画板上的手写笔迹和文本框不删）。只想补内容、不想动原文，用「优化笔记」。' : '用勾选的材料写一整份笔记。'}</p>
    ${r.html}
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="ar-go">${had ? '覆盖重新生成' : '开始生成'}</button></div>`, (box, close) => {
    const lk = $('#ar-link', box); if (lk) lk.onclick = () => { close(); linkSessionModal(note, () => regenNote(note, course, after)); };
    $('#ar-go', box).onclick = async () => {
      const sel = r.read(box);
      if (!sel.files.length && !sel.sessions.length && !sel.ink && !sel.extra) { toast('至少勾一份课件、一段录音，或者写几句补充笔记'); return; }
      if (State.gens.has(note.id)) { toast('这份笔记正在生成，等它写完'); return; }
      if (!keysReady().notes) { toast(AI.textAI().need + '。弄好才能整理笔记', 4000); return; }
      await saveExtra(note, sel.extra);
      close();
      let hw = '';
      if (sel.ink) {
        const job = Jobs.start('hw:' + note.id, '识别手写：' + note.title);
        toast('先识别画板上的手写，好了接着生成笔记');
        try { job.phase('正在识别手写', 0, .95, { expectSec: 40 }); hw = await Recap.handwriting(note, t => job.sub(t)); }
        catch (e) { toast('手写识别没成功（' + String(e.message).slice(0, 70) + '），这次先不用手写', 6000); }
        finally { job.done(); }
      }
      const id = await startGeneration({ course, fileIds: sel.files, sessionId: sel.sessions[sel.sessions.length - 1] || note.sessionId, sessionIds: sel.sessions, title: note.title, style: note.style || 'detailed', extra: note.extra, hw, extraNotes: sel.extra, noteId: note.id, keepSources: true });
      if (!id) return;
      toast('开始生成 AI 笔记，左下角能看进度');
      const g = State.gens.get(id);
      if (g) { const fn = () => { if (!State.gens.has(id)) { g.listeners.delete(fn); after && after(); } }; g.listeners.add(fn); }
    };
  });
}

/* 上课：找这份课件已有的笔记，没有就建一份空白的，然后进工作台 */
/* 一键进课堂：直接是三栏（左课件 / 中笔记或画板 / 右翻译·AI），不再先弹模式选择框。
   模式（画板 / 笔记 / 重点…）在课堂里用中栏的标签切换，不用重新进来一次。 */
async function openClassroom(course, fileId) {
  if (!course) { toast('先选一门课'); return; }
  const [files, notes] = await Promise.all([
    DB.byIndex('files', 'courseId', course.id),
    DB.byIndex('notes', 'courseId', course.id),
  ]);
  const ready = sortFiles(files.filter(f => f.status === 'ready' || isPdf(f)));
  const ns = notes.sort((a, b) => b.createdAt - a.createdAt);
  // 优先上次在这门课用的笔记（有 deskFile 的），否则最近一份
  const note = ns.find(n => n.deskFile) || ns[0];
  // 没指定课件：先问一下。以前一点「上课」就直接进上次那份笔记，想先开个空白工作台录音都不行
  if (!fileId) {
    modal(`<h2>${ICON.mic}上课</h2>
      <p class="hint" style="margin:0">可以先开一个空白工作台录音、手写；课件以后在左栏随时加，加好再生成笔记，录音会一起用上。</p>
      <div style="display:grid;gap:8px;margin-top:14px">
        <button class="btn primary" id="oc-blank">${ICON.mic}新建空白工作台，先录音</button>
        ${note ? `<button class="btn" id="oc-last">接着上次：${esc(note.title)}</button>` : ''}
        ${ready.length || ns.length ? '<button class="btn ghost" id="oc-more">选课件 / 选笔记…</button>' : ''}
      </div>`, (box, close) => {
      $('#oc-blank', box).onclick = async () => {
        close();
        const n = await newBlankNote(course, { title: `${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} ${course.code || course.name}` });
        DeskPref.set({ left: true, mid: true, mtab: 'note', rtab: 'live' });
        location.hash = 'desk-' + n.id;
      };
      const last = $('#oc-last', box); if (last) last.onclick = () => { close(); DeskPref.set({ left: true, mid: true, mtab: 'note', rtab: 'live' }); location.hash = 'desk-' + note.id; };
      const more = $('#oc-more', box); if (more) more.onclick = () => { close(); startClassModal(course); };
    });
    return;
  }
  const fid = fileId || (note && note.deskFile) || (ready[0] && ready[0].id) || '';
  if (note) {
    if (fid && note.deskFile !== fid) { note.deskFile = fid; await DB.patch('notes', note.id, cur => { cur.deskFile = fid; }); }
    // 进课堂默认是「画板 + 录音」，笔记/重点/卡片在教室里点中栏标签随时切
    DeskPref.set({ left: true, mid: true, mtab: 'note', rtab: 'live' });
    location.hash = 'desk-' + note.id;
    return;
  }
  const title = `${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} ${course.code || course.name}`;
  await startClass(course, fid ? [fid] : [], title);
}

async function startClass(course, fileIds, title) {
  const notes = await DB.byIndex('notes', 'courseId', course.id);
  let n = fileIds.length ? notes.filter(x => (x.sourceFileIds || []).includes(fileIds[0])).sort((a, b) => b.createdAt - a.createdAt)[0] : null;
  if (!n) { n = { id: DB.uid('n_'), courseId: course.id, createdAt: Date.now(), title: title || `${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} 课堂笔记`, markdown: '', status: 'done', sourceFileIds: fileIds, model: '' }; await DB.put('notes', n); }
  n.deskFile = fileIds[0] || n.deskFile; await DB.put('notes', n);
  location.hash = 'desk-' + n.id;
}
async function startClassModal(course) {
  const files = sortFiles((await DB.byIndex('files', 'courseId', course.id)).filter(f => f.status === 'ready'));
  const notes = (await DB.byIndex('notes', 'courseId', course.id)).sort((a, b) => b.createdAt - a.createdAt);
  modal(`<h2>开始上课</h2><p class="hint" style="margin:0">Mac 上三栏：左边课件、中间笔记和手写、右边实时翻译和问 AI。iPad 竖着用可以一次看一栏。</p>
    <div class="field"><label for="sc-f">这节课用哪份课件</label><select id="sc-f"><option value="">不用课件</option>${files.map(f => `<option value="${f.id}">${esc(weekOf(f).label)}${phaseOf(f) ? ' · ' + phaseOf(f) : ''} · ${esc(f.name)}</option>`).join('')}</select></div>
    <div class="field"><label for="sc-n">记在哪份笔记</label><select id="sc-n"><option value="">新建空白笔记</option>${notes.map(n => `<option value="${n.id}">${esc(n.title)}</option>`).join('')}</select><span class="hint">选了已经生成好的笔记，上课时可以边听边对照</span></div>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="sc-go">进入工作台</button></div>`, (box, close) => {
    const fsel = $('#sc-f', box), nsel = $('#sc-n', box);
    fsel.onchange = () => { const m = notes.find(n => (n.sourceFileIds || []).includes(fsel.value)); if (m) nsel.value = m.id; };
    $('#sc-go', box).onclick = async () => {
      close();
      if (nsel.value) { const n = await DB.get('notes', nsel.value); if (fsel.value) { n.deskFile = fsel.value; pinAiFiles(n); if (!(n.sourceFileIds || []).includes(fsel.value)) n.sourceFileIds = [...(n.sourceFileIds || []), fsel.value]; await DB.put('notes', n); } location.hash = 'desk-' + n.id; }
      else { const f = files.find(x => x.id === fsel.value); const n = { id: DB.uid('n_'), courseId: course.id, createdAt: Date.now(), title: f ? f.name.replace(/\.[^.]+$/, '') : `${new Date().toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })} 课堂笔记`, markdown: '', status: 'done', sourceFileIds: f ? [f.id] : [], deskFile: f ? f.id : null, model: '' }; await DB.put('notes', n); location.hash = 'desk-' + n.id; }
    };
  });
}

/* ---------- 笔记页 ---------- */
// 笔记页的功能标签：笔记（画布）/ 重点 / 测验 / 思维导图 / 生词本 / 复盘
/* 笔记页的标签：重点 / 测验 / 思维导图 / 生词本 是单独的复习页面，点进去算「进了一页」，
   返回键才能回到这份笔记（以前是原地替换，返回就跳过笔记直接回到更早的页面 / 复习主页）。
   笔记 / 复盘 在笔记页里切换。 */
function noteTabGo(id, tab) {
  Nav.setTab('note-' + id + (tab === 'note' ? '' : '~' + tab)); renderNote(id, tab);
}
// 按一节课的顺序：笔记（上课记）→ 复盘（课后理顺）→ 重点（要背的）→ 测验（检验）→ 重点词汇（这节课的生词）
const NOTE_TABS = [['note', '笔记'], ['text', '复盘'], ['points', '重点'], ['quiz', '测验'], ['vocab', '重点词汇']];
function noteTabsHTML(tab, note, desk) {
  const pg = Study.progress(note);
  // 「重点词汇」= 这份笔记课件里的重点词，一个个过；整门课的生词本在课程页 / 复习里
  return NOTE_TABS.map(([k, l]) => `<button data-ntab="${k}" class="${tab === k ? 'on' : ''}">${l}${k === 'points' && pg.total ? ` <span class="pill mute">${pg.done}/${pg.total}</span>` : ''}${k !== 'note' && k !== 'board' && k !== 'map' && State.studyGens.has(note.id) ? ' <span class="spin" style="width:10px;height:10px;border-width:1.5px"></span>' : ''}</button>`).join('');
}
/* 在 pane 里画一个笔记工具（笔记以外的标签） */
function mountNoteTool(tab, note, course, pane, go) {

  if (tab === 'points') return Study.points(note, pane, { focus: go && go.focus });
  if (tab === 'quiz') return Study.quiz(note, pane, { gotoPoint: id => go && go.toPoint(id) });
  if (tab === 'map') tab = 'text';
  if (tab === 'doc') return docTab(note, course, pane);
  if (tab === 'text') return renderRecap(note, course, pane, note.id, () => mountNoteTool('text', note, course, pane, go));
  if (tab === 'vocab') return Learn.deskWords(pane, note, course);

}
/* 「笔记」标签有两种看法：阅读（一篇文章，字大、表格能横着滑）和手写（画板）。正文是同一份，手写画在画板上。
   选过一次就记在这台设备上，以后每份笔记都按它来；没选过时只有手机、而且这份没有手写，才默认阅读（手机上画板的字太小），iPad 和电脑照旧是画板。 */
const NoteView = (() => {
  const KEY = 'tingkeben.noteView';
  let once = null;   // { id, v }：只这一次、只这一份（阅读时点「这份有手写」、从别处点「去手写」进来），不改记住的选择
  window.addEventListener('hashchange', () => { if (once && !location.hash.slice(1).startsWith('note-' + once.id)) once = null; });
  // 画板上有没有手写或者自己打的文本框：这两样阅读视图里看不到
  const byHand = note => { try { const w = Board.world(note); return w.strokes.length > 0 || (w.texts || []).some(t => String(t.text || '').trim()); } catch (e) { return false; } };
  const phone = () => Device.phone || (!Device.ipad && window.innerWidth <= 600);
  const saved = () => { try { const v = localStorage.getItem(KEY); return v === 'read' || v === 'write' ? v : ''; } catch (e) { return ''; } };
  return {
    byHand,
    of: note => once && once.id === note.id ? once.v : saved() || (phone() && !byHand(note) ? 'read' : 'write'),
    set(v) { once = null; try { localStorage.setItem(KEY, v); } catch (e) {} },
    peek(id, v) { once = { id, v }; },
  };
})();
async function renderNote(id, tab = 'note', opt = {}) {
  if (!location.hash.slice(1).startsWith('note-' + id)) return; // 已经离开这页了（异步回调晚到），不要把别的页面盖掉
  if (tab === 'board') tab = 'note'; // 画板已经并进笔记，老链接直接落到笔记
  if (tab === 'map') tab = 'text';   // 思维导图并进了「复盘」
  const note = await DB.get('notes', id);
  if (!note) { Nav.replace('home'); return; }
  const course = await DB.get('courses', note.courseId);
  const files = (await Promise.all((note.sourceFileIds || []).map(f => DB.get('files', f)))).filter(Boolean);
  if (location.hash.slice(1).split('~')[0] !== 'note-' + id) return;
  DeskHome.opened('笔记',id);
  const gen = State.gens.get(id);
  view.innerHTML = `
    <div class="noprint">
      ${Nav.crumb('course-' + note.courseId + '~notes', course ? course.name : '课程')}
      <div class="head" style="margin-top:6px">
        <div class="grow"><h1>${esc(note.title)} <button class="del-x ren-x" data-rename="note:${id}" title="重命名这份笔记" aria-label="重命名这份笔记"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4zM14 6l4 4"/></svg></button></h1>
          <div class="meta">${[fmtDate(note.createdAt), esc(note.model || ''), files.length ? '来源：' + files.map(f => esc(f.name)).join('、') : '', noteSessionIds(note).length ? '含课堂录音' : ''].filter(Boolean).join(' · ')}</div></div>
        <div class="row"><a class="btn" href="#desk-${id}">上课工作台</a><button class="btn" id="n-ask">问 AI</button></div>
      </div>
      <div class="tabs" id="n-tabs">${noteTabsHTML(tab, note)}</div>
    </div>
    <div id="n-pane"></div>`;
  $$('[data-ntab]').forEach(b => b.onclick = () => noteTabGo(id, b.dataset.ntab));
  { const on = $('#n-tabs .on'); if (on) on.scrollIntoView({ inline: 'nearest', block: 'nearest', behavior: 'instant' }); }   // 手机上标签排不下：选中的那个要看得全
  $('#n-ask').onclick = () => chatDrawer({ note, course });
  const pane = $('#n-pane');
  // 「笔记」= 课件顺序的笔记文字 + 手写画板（合在一页）；「纯文本」还是老式的文章视图
  if (tab === 'note') {
    // 左边课件、右边笔记（白板），左边滑到哪一页，右边就跟着滚到那一页
    pane.innerHTML = `<div id="note-todo"></div><div class="row noprint note-acts" id="note-acts"></div>
      <div class="nb-split" id="nb-split"><button class="btn small nb-doc-tog noprint" id="nb-doc-tog" aria-expanded="false">${ICON.book}显示课件</button><aside class="nb-left" id="nb-left"></aside><section class="nb-right" id="nb-right"></section></div>`;
    // 窄屏（iPad 竖屏 / 手机）：课件默认收起，点一下在画布上方展开，不用滚到最底下找
    const tog = $('#nb-doc-tog');
    const setDoc = on => { $('#nb-split').classList.toggle('doc-on', on); tog.innerHTML = ICON.book + (on ? '收起课件' : '显示课件'); tog.setAttribute('aria-expanded', on ? 'true' : 'false');  };
    tog.onclick = () => setDoc(!$('#nb-split').classList.contains('doc-on'));
    try { localStorage.removeItem('tingkeben.nbDoc'); } catch (e) {}   // 每次打开都是默认（课件收起），不记上次
    renderTodo($('#note-todo'), note, course, () => renderTodo($('#note-todo'), note, course));
    const reading = NoteView.of(note) === 'read';
    $('#note-acts').innerHTML = `<div class="seg note-view" id="note-view" role="group" aria-label="笔记怎么看"><button type="button" data-nv="read" aria-pressed="${reading}" class="${reading ? 'on' : ''}">阅读</button><button type="button" data-nv="write" aria-pressed="${!reading}" class="${reading ? '' : 'on'}">手写</button></div>` + noteActsHTML(note, 'board');
    bindNoteActs(note, course, id, 'board');
    const switchView = async (v, keep) => {
      // 刚写的几笔、刚改的字先落库，再换（重画时是从库里重新读的）
      try { if (Board.current && Board.current.note === note) await Board.current.flush(); } catch (e) {}
      if (keep) NoteView.set(v); else NoteView.peek(id, v);
      if (pane.isConnected) renderNote(id);
    };
    $$('[data-nv]', pane).forEach(b => b.onclick = () => { if (!b.classList.contains('on')) switchView(b.dataset.nv, true); });
    // 左右不再自动联动（用户要求：标着页数自己滑）。只有点笔记里的页码小标签时，左边才跳到那一页。
    // 好几份课件时：左边选哪份课件，右边就只显示那份课件的笔记，页码也是那份课件的页码
    let docPaneRef = null;
    const multi = files.length > 1;
    if (!reading && multi && Board.assignFiles(note, files)) await DB.put('notes', note);
    const mountBoard = fileId => Board.mount($('#nb-right'), note, { course, fileId: multi ? fileId : null, onPageJump: p => { if (docPaneRef) docPaneRef.scrollTo(p); } });
    const onFile = async fid => {
      if (Board.current) await Board.current.flush();
      if (note.deskFile !== fid) { note.deskFile = fid; await DB.patch('notes', note.id, cur => { cur.deskFile = fid; }); }
      docPaneRef = null;
      if (multi && !reading) mountBoard(fid);
      mountAiNoteBtn($('#ai-note-slot'), note, course, fid, files, aiAfter);
    };
    const firstFile = noteDocFile(note, files);
    const aiAfter = () => { if (location.hash.slice(1).startsWith('note-' + id)) renderNote(id); };
    mountAiNoteBtn($('#ai-note-slot'), note, course, firstFile, files, aiAfter);
    if (reading) readNote(); else mountBoard(firstFile);
    // 阅读视图：和「复习阅读」同一套排版（字号也是同一个），画在右边；左边的课件、上面的按钮都照旧
    function readNote() {
      const host = $('#nb-right');
      host.innerHTML = `${NoteView.byHand(note) ? '<button type="button" class="note-inkhint noprint" id="note-inkhint">✎ 这份有手写，点这里看</button>' : ''}
        <article class="sheet note-read" style="--rv-size:${ReviewPref.get().size}px"><div id="note-body" class="md"></div></article>`;
      const hint = $('#note-inkhint', host); if (hint) hint.onclick = () => switchView('write', false);
      const body = $('#note-body', host);
      if (gen) {   // 正在生成：边写边显示
        let last = 0, timer = null;
        const paint = () => {
          if (!body.isConnected || !State.gens.has(id)) { gen.listeners.delete(paint); return; }
          const t = Date.now();
          if (t - last < 250) { clearTimeout(timer); timer = setTimeout(paint, 260); return; }
          last = t;
          body.innerHTML = `<div class="noprint prog-sticky">${Jobs.slot('note:' + id)}</div>` + (gen.text ? md(gen.text) : '');
        };
        gen.listeners.add(paint); paint();
        return;
      }
      if (!String(note.markdown || '').trim()) {
        body.innerHTML = `<div class="empty">${note.status === 'error' ? `<strong>生成失败</strong>${esc(note.error)}` : '<strong>这份笔记还没有文字</strong>'}<div class="row" style="justify-content:center;margin-top:12px"><button class="btn" id="nr-write">去手写</button></div></div>`;
        $('#nr-write', body).onclick = () => switchView('write', false);
        return;
      }
      body.innerHTML = md(note.markdown) + (note.error ? `<p class="noprint" style="color:var(--warn)">（${esc(note.error)}，内容可能不完整）</p>` : '');
      linkPageRefs(body, note);
      // 点 p.3：把课件亮出来、翻到那一页。没有能翻的课件时就是普通文字，别做成点了没反应的按钮
      if (!files.some(f => f.pages || isPdf(f))) { $$('.pref', body).forEach(b => { const x = document.createElement('span'); x.className = 'hint'; x.textContent = b.textContent; b.replaceWith(x); }); return; }
      const owner = [];   // 好几份课件时，第几个页码标签属于哪份课件
      if (multi) try { for (const b of Board.world(note).blocks) for (const _ of String(b.text || '').match(/\[p\.?\s*\d+(?:\s*[-–]\s*\d+)?\]/g) || []) owner.push(b.f); } catch (e) {}
      const prefs = $$('.pref', body);
      prefs.forEach((b, i) => b.onclick = async () => {
        const sel = $('#nb-file'), f = owner.length === prefs.length ? owner[i] : null;
        // 手机、iPad 竖屏：课件栏在文章最上面，翻过去就丢了正在读的地方。改成弹窗里看那一页，关掉还在原处
        if (tog.getClientRects().length) { openDocModal(f || (sel && sel.value) || firstFile, 'orig', Number(b.dataset.page)); return; }
        if (f && sel && sel.value !== f && [...sel.options].some(o => o.value === f)) { sel.value = f; await sel.onchange(); }
        if (docPaneRef) docPaneRef.scrollTo(Number(b.dataset.page));
      });
    }
    // 进来时这份笔记正在生成（比如从课程页点「生成笔记」直接跳到这页）：按钮写明「正在生成」，写完以后把这页重画一次。
    // 以前这个视图不等生成结束：提示「笔记生成好了」，页面却一直是「这一块还没有字」和「生成 AI 笔记」按钮，像没生成一样，容易再点一次又花一次钱
    if (gen) {
      $$('#ai-note-slot [data-ai-note]').forEach((x, i, all) => { x.disabled = true; if (i === all.length - 1) x.textContent = '正在生成…'; });
      const here = () => pane.isConnected && location.hash.slice(1).split('~')[0] === 'note-' + id;
      const done = async () => {
        if (!here()) { gen.listeners.delete(done); return; }
        if (State.gens.has(id)) return;
        gen.listeners.delete(done);
        // 生成期间写在画板上的手写 / 文本框先落库（只存画板自己的字段），再重画
        try { if (Board.current && Board.current.note === note) await Board.current.flush(); } catch (e) {}
        if (here()) renderNote(id);
      };
      gen.listeners.add(done);
    }
    Promise.resolve(noteDocPane($('#nb-left'), note, course, null, { onFile, onReady: x => { docPaneRef = x || null; } })).then(x => { docPaneRef = x || null; });
    return;
  }
  if (tab !== 'text') {
    pane.className = 'card pad tool-pane';
    mountNoteTool(tab, note, course, pane, { focus: opt.focus, toPoint: pid => { Nav.setTab('note-' + id + '~points'); renderNote(id, 'points', { focus: pid }); } });
    return;
  }
  pane.innerHTML = `<div id="note-todo"></div><div class="row noprint note-acts" id="note-acts"></div><article class="sheet"><div id="note-body" class="md"></div></article>`;
  const body = $('#note-body'), acts = $('#note-acts');
  renderTodo($('#note-todo'), note, course, () => renderTodo($('#note-todo'), note, course));

  if (gen) {
    acts.innerHTML = '<button class="btn small" id="n-stop">停止生成</button>';
    $('#n-stop').onclick = () => gen.ctl.abort();
    let last = 0, timer = null;
    const paint = () => {
      if (!body.isConnected) { gen.listeners.delete(paint); return; }
      if (!State.gens.has(id)) { gen.listeners.delete(paint); renderNote(id); return; }
      const now = Date.now();
      if (now - last < 250) { clearTimeout(timer); timer = setTimeout(paint, 260); return; }
      last = now;
      body.innerHTML = `<div class="noprint prog-sticky">${Jobs.slot('note:' + id)}${gen.think && !gen.text ? `<details class="hint"><summary>看看它在想什么</summary><pre>${esc(gen.think.slice(-2000))}</pre></details>` : ''}</div>` + (gen.text ? md(gen.text) : '');
    };
    gen.listeners.add(paint); paint();
    return;
  }

  // 复盘：课后把这份笔记（含课堂上老师提到的、你的手写整理、没听懂的、错题）重新理一遍逻辑、重新排版，专门给复习用。
  // 原来的笔记和画布不动，复盘单独存在 note.recap；想看 / 改原文，点「原始笔记」。
  if (!opt.raw) { renderRecap(note, course, pane, id); return; }
  if (note.status === 'error') body.innerHTML = `<div class="empty"><strong>生成失败</strong>${esc(note.error)}</div>`;
  else if (!note.markdown) body.innerHTML = `<div class="empty"><strong>这是一份空白笔记</strong>可以直接点「编辑」写，或者直接在笔记上写；有课件的话点「生成」让 AI 先写一稿。</div>`;
  else body.innerHTML = md(note.markdown) + (note.error ? `<p class="noprint" style="color:var(--warn)">（${esc(note.error)}，内容可能不完整）</p>` : '');
  linkPageRefs(body, note);
  acts.innerHTML = `<button class="btn small" id="n-back-recap">← 回到复盘</button>` + noteActsHTML(note, 'text');
  $('#n-back-recap').onclick = () => renderNote(id, 'text');
  bindNoteActs(note, course, id, 'text');
  mountAiNoteBtn($('#ai-note-slot'), note, course, noteDocFile(note, files), files, () => renderNote(id, 'text', { raw: true }));
  $('#n-edit').onclick = () => {
    body.innerHTML = `<textarea id="n-text" style="min-height:60vh;font-family:var(--mono);font-size:14px">${esc(note.markdown)}</textarea>
      <div class="row noprint" style="justify-content:flex-end;margin-top:10px"><button class="btn" id="n-cancel">取消</button><button class="btn primary" id="n-save">保存</button></div>`;
    $('#n-cancel').onclick = () => renderNote(id, 'text', { raw: true });
    $('#n-save').onclick = async () => { note.markdown = $('#n-text').value; await DB.patch('notes', note.id, cur => { cur.markdown = note.markdown; }); toast('已保存'); renderNote(id, 'text', { raw: true }); };
  };
}

/* ---------- 复盘 ---------- */
const RECAP_SYSTEM = `你是耐心的商科助教，帮一个英语不好的中国留学生（Monash Diploma of Business 一年级）做课后复盘。
你会拿到他这节课的笔记（可能包含「课堂上老师提到的」、他的手写整理），以及他没听懂的地方和做错的题。
任务：把这些内容重新理一遍逻辑、重新排版，写成一份适合复习的复盘讲义。要求：
- 用中文写，专业术语写成「中文（English）」。
- 不照搬原笔记的顺序：先讲清楚这节课要解决什么问题，再按「概念之间的逻辑关系」重新排（先基础后进阶、因果、对比）。
- 结构：
  ## 一句话总结
  ## 知识框架（用缩进列表画出概念之间的关系）
  ## 逐个讲清楚（每个概念：是什么 → 为什么重要 → 一个简单例子；容易混的放在一起对比，可以用表格）
  ## 老师强调的 / 可能考的
  ## 我还没搞懂的（针对他没听懂的地方和错题，用更简单的话重讲；没有就省略这一节）
  ## 自测 5 题（问答题，每题答案直接写在题目下面）
- 只用材料里有的内容，不要编造课上没讲的东西；材料没说清的地方写「（课件没说清，建议问老师）」。
- 直接从第一个标题开始，不要开场白。`;
function recapMaterial(note, session) {
  const todo = (note.todo || []).filter(x => !x.done).map(x => `- ${x.t}${x.detail ? '：' + x.detail : ''}`).join('\n');
  const quiz = (note.study && note.study.quiz) || [];
  const wrong = (note.wrong || []).map(w => quiz[w.qi]).filter(Boolean).map(q => `- ${q.q}${q.explain ? '（解析：' + String(q.explain).slice(0, 200) + '）' : ''}`).join('\n');
  // 好几段录音的都带上（以前只看第一段）
  const list = (Array.isArray(session) ? session : session ? [session] : []).filter(x => x && (x.segments || []).length);
  const tr = list.length ? Chat.fitTranscripts(list, 200000).text : '';
  // 笔记里已经写了「课堂上老师提到的」，就不再附整份转写
  return { todo, wrong, transcript: /课堂上老师提到/.test(note.markdown || '') ? '' : tr };
}
function recapInput(note, course, { todo, wrong, transcript: tr }) {
  return `课程：${course ? course.name : ''}\n这节课：${note.title}\n\n【笔记】\n${String(note.markdown || '').slice(0, 120000)}\n\n` +
    (todo ? `【没听懂 / 待搞懂】\n${todo}\n\n` : '') + (wrong ? `【做错的题】\n${wrong}\n\n` : '') +
    (tr ? `【课堂录音转写（语音识别可能有错，只用来补充）】\n${tr}\n\n` : '') +
    '请写复盘讲义。';
}
const recapRunning = new Map();
async function renderRecap(note, course, pane, id, rerender) {
  const busy = recapRunning.get(id);
  const again = () => { if (!pane.isConnected) return; if (rerender) rerender(); else if (location.hash.slice(1) === 'note-' + id + '~text') renderNote(id, 'text'); };
  pane.className = 'card pad tool-pane';
  pane.innerHTML = `<div class="row noprint recap-bar">
      <div class="grow"><b>复盘</b> <span class="hint">${note.recap ? '整理于 ' + fmtDate(note.recapAt || Date.now()) + (note.recapSig && note.recapSig !== recapSig(note) ? ' · 笔记后来改过，可以重新整理' : '') : '课后把这节课重新理一遍逻辑、重新排版，专门用来复习'}</span></div>
      <button class="btn small primary" id="rc-enhance" title="先用录音、手写和补充笔记把原来的 AI 笔记补完整，再复盘会更准">${ICON.spark}优化笔记</button>
      ${note.recap && !busy ? `<button class="btn small" id="rc-copy">复制</button><button class="btn small" id="rc-docx">导出 Word</button><button class="btn small" id="rc-pdf">导出 PDF</button><button class="btn small" id="rc-redo">重新整理</button>` : ''}
      ${rerender ? '' : '<button class="btn small ghost" id="rc-raw" title="看 / 改原来的笔记文字">原始笔记</button>'}
    </div>
    <div class="recap-host"><div class="recap-wrap">
      <article class="sheet recap-text"><div class="md" id="rc-body"></div></article>
      <aside class="recap-map noprint"><div class="recap-map-h"><b>思维导图</b><span class="hint" id="rc-map-src"></span></div><div id="rc-map"></div></aside>
    </div></div>`;
  const body = $('#rc-body', pane);
  // 右边思维导图：有复盘就按复盘的结构画，没有就先按原笔记的标题画（本地画，不花钱）
  const mapSrc = note.recap && !busy ? note.recap : note.markdown;
  $('#rc-map-src', pane).textContent = note.recap && !busy ? '按复盘画的' : '按笔记标题画的，复盘后会按复盘重画';
  MindMap.mount($('#rc-map', pane), { id: note.id, title: note.title, markdown: mapSrc || '' });
  const rawBtn = $('#rc-raw', pane); if (rawBtn) rawBtn.onclick = () => renderNote(id, 'text', { raw: true });
  $('#rc-enhance', pane).onclick = () => enhanceNote(note, course, async () => { Object.assign(note, await DB.get('notes', id)); again(); });
  const start = () => {
    if (!String(note.markdown || '').trim()) { toast('这份笔记还没有文字：先生成笔记，或者点「优化笔记」把录音、手写和补充笔记整理进来'); return; }
    if (!keysReady().notes) { toast(AI.textAI().need); return; }
    const job = Jobs.start('recap:' + id, '复盘：' + note.title);
    const run = (async () => {
      const session = await noteSessions(note).catch(() => []);
      let txt = '';
      job.phase('正在理清这节课的逻辑', .02, .3, { expectLen: 3000 });
      const mat = recapMaterial(note, session);
      const out = await AI.write('recap', { courseName: course ? course.name : '', title: note.title, markdown: String(note.markdown || ''), ...mat }, {
        system: RECAP_SYSTEM, user: recapInput(note, course, mat), purpose: 'notes', onSwitch: w => { txt = ''; swapPhase(job, w); },
        onThinking: t => { if (!txt) job.think(t, '正在理清这节课的逻辑', .02, .3, 3000); },
        onText: t => { if (!txt) job.phase('正在写复盘', .3, .98, { expectLen: 7000 }); txt = t; job.len(t.length).sub(`已写 ${t.length} 字`); const el = pane.isConnected && $('#rc-body', pane); if (el) el.innerHTML = md(t); },
      });
      const n = await DB.patch('notes', id, cur => {
        cur.recap = String(out || '').trim(); cur.recapAt = Date.now(); cur.recapSig = recapSig(note);
      });
      if (!n) throw new Error('笔记已被删除');
      Object.assign(note, { recap: n.recap, recapAt: n.recapAt, recapSig: n.recapSig });
      toast('复盘整理好了：' + note.title);
    })().catch(e => toast('复盘失败：' + e.message, 6000)).finally(() => { job.done(); recapRunning.delete(id); again(); });
    recapRunning.set(id, run);
    renderRecap(note, course, pane, id, rerender);
  };
  if (busy) { body.innerHTML = `<div class="noprint">${Jobs.slot('recap:' + id)}</div>`; return; }
  if (!note.recap) {
    body.innerHTML = `<div class="empty"><strong>还没有复盘</strong>把这节课的笔记、课堂上老师提到的、你的手写整理、没听懂的地方和错题放在一起，重新理顺逻辑、重新排版，最后附 5 道自测题。原来的笔记不会被改。<div class="row" style="justify-content:center;margin-top:12px"><button class="btn primary" id="rc-go">开始复盘</button></div></div>`;
    $('#rc-go', pane).onclick = start; return;
  }
  body.innerHTML = md(note.recap);
  $('#rc-redo', pane).onclick = start;
  $('#rc-copy', pane).onclick = async () => { try { await navigator.clipboard.writeText(note.recap); toast('已复制'); } catch (e) { toast('复制失败'); } };
  $('#rc-docx', pane).onclick = async () => { try { await Docx.save(note.recap, { title: note.title + ' 复盘', meta: [course && course.name, '复盘讲义', fmtDate(note.recapAt || Date.now())].filter(Boolean).join('　·　'), footer: note.title }); toast('Word 文件已下载'); } catch (e) { toast('导出 Word 失败：' + e.message, 6000); } };
  $('#rc-pdf', pane).onclick = () => { toast('在打印窗口选「存储为 PDF」'); setTimeout(() => window.print(), 300); };
}
const recapSig = n => { const s = String(n.markdown || '') + '|' + (n.todo || []).length + '|' + (n.wrong || []).length; let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return s.length + ':' + h; };

function noteActsHTML(note, view) {
  return `
    <span id="ai-note-slot" class="ai-note-slot"></span>
    <button class="btn small" id="n-link" title="选哪几段课堂录音算这份笔记的：问 AI、课后优化都会读它们">${noteSessionIds(note).length ? '录音 · ' + noteSessionIds(note).length + ' 段' : '关联课堂录音'}</button>
    <button class="btn small" id="n-files" title="给这份笔记加课件 / 去掉课件，可以随时加新的">＋ 课件${(note.sourceFileIds || []).length ? ' · ' + note.sourceFileIds.length : ''}</button>
    <button class="btn small" id="n-ai" title="把笔记 + 错题 + 没搞懂的打包成一段 prompt">复制给 AI</button>
    <details class="more">
      <summary class="btn small">更多</summary>
      <div class="more-menu">
        <button id="n-edit">编辑正文</button>
        <button id="n-copy">复制 Markdown</button>
        ${view === 'board' ? `<a href="#note-${note.id}~text">复盘</a>` : `<a href="#note-${note.id}" id="n-write">笔记 + 手写</a>`}
        <button id="n-export" title="和课件、课堂录音一起整合成讲义，或者打包喂给 AI">导出 Word / 学习资料</button>
        <button id="n-pdf">导出 PDF</button>
        <a href="#review-${note.id}" title="只读的大字版，适合考前过一遍">复习阅读（只读）</a>
        <button class="danger-text" data-keep data-del-note="${note.id}">删除笔记</button>
      </div>
    </details>`;
}
function bindNoteActs(note, course, id, view) {
  const copy = $('#n-copy'); if (copy) copy.onclick = async () => { try { await navigator.clipboard.writeText(note.markdown); toast('已复制 Markdown，可以粘贴到 Goodnotes / Notion'); } catch (e) { toast('复制失败，长按文字手动复制'); } };
  const ai = $('#n-ai'); if (ai) ai.onclick = () => aiPackModal(note, course);
  const xp = $('#n-export'); if (xp) xp.onclick = async () => { xp.closest('details')?.removeAttribute('open'); ExportPack.open({ course: course || await DB.get('courses', note.courseId), noteIds: [note.id] }); };
  const pdf = $('#n-pdf'); if (pdf) pdf.onclick = () => { toast('在打印窗口选「存储为 PDF」'); setTimeout(() => window.print(), 300); };
  const nf = $('#n-files'); if (nf) nf.onclick = () => noteFilesModal(note, course, () => renderNote(id, view === 'board' ? 'note' : 'text'));
  const lk = $('#n-link'); if (lk) lk.onclick = () => linkSessionModal(note, () => renderNote(id));
  const del = $('#n-del'); if (del) confirmClick(del, '确认删除', async () => { await DB.del('notes', id); toast('笔记已删除'); Nav.back('course-' + note.courseId + '~notes'); });
  const ed = $('#n-edit'); if (ed) ed.onclick = () => editMarkdown(note, () => renderNote(id, view === 'board' ? 'note' : 'text'));
  const wr = $('#n-write'); if (wr) wr.onclick = () => NoteView.peek(id, 'write');
}

/* 改正文：两种视图都能用，弹窗里改，保存后回到原视图 */
function editMarkdown(note, after) {
  modal(`<h2>编辑正文</h2><p class="hint" style="margin:0">手写和课件页不受影响；笔记是按 [p.3] 这样的页码对上课件的。</p>
    <textarea id="em-t" style="min-height:50vh;font-family:var(--mono);font-size:14px;width:100%">${esc(note.markdown || '')}</textarea>
    <div class="row" style="justify-content:flex-end;margin-top:10px"><button class="btn" data-close>取消</button><button class="btn primary" id="em-save">保存</button></div>`, (box, close) => {
    $('#em-save', box).onclick = async () => { note.markdown = $('#em-t', box).value; await DB.patch('notes', note.id, cur => { cur.markdown = note.markdown; }); close(); toast('已保存'); after && after(); };
  });
}

/* 这节还没搞懂的（「没听懂」一键转过来的待办清单） */
function renderTodo(host, note, course, after) {
  const list = (note.todo || []);
  const open = list.filter(x => !x.done);
  if (!list.length) { host.innerHTML = ''; return; }
  host.innerHTML = `<details class="card pad todo-card noprint">
    <summary><b>还没搞懂的 · ${open.length}</b><span class="hint">勾掉就是真懂了</span></summary>
    <div class="todo-list">${list.map(x => `<div class="todo-item ${x.done ? 'done' : ''}" data-td="${esc(x.id)}">
      <button class="todo-box" aria-label="${x.done ? '标记为没懂' : '标记为懂了'}">${x.done ? '✓' : ''}</button>
      <div class="grow"><b>${esc(x.t)}</b>${x.detail ? `<div class="hint todo-d">${esc(x.detail)}</div>` : ''}${x.check ? `<div class="hint todo-c">自测：${esc(x.check)}</div>` : ''}</div>
      ${x.sessionId ? `<a class="btn small ghost" href="#session-${x.sessionId}" title="回到那节课">回看</a>` : ''}
    </div>`).join('')}</div></details>`;
  $$('[data-td]', host).forEach(row => $('.todo-box', row).onclick = async () => {
    await Learn.todoToggle(note, row.dataset.td);
    after && after();
  });
}

/* 一键打包给别的 AI（Claude / ChatGPT / LearnlyAI 都行） */
function aiPackModal(note, course) {
  const st = note.study || {};
  const has = { note: !!note.markdown, points: (st.points || []).length, wrong: (note.wrong || []).length, todo: (note.todo || []).filter(x => !x.done).length };
  modal(`<h2>复制给 AI</h2>
    <p class="hint" style="margin:0">打包成一段 prompt，直接粘到 Claude / ChatGPT / LearnlyAI 继续问，不用手动贴来贴去。</p>
    <div class="checklist">
      ${has.note ? `<label><input type="checkbox" id="ap-note" checked>笔记正文</label>` : ''}
      ${has.points ? `<label><input type="checkbox" id="ap-points" checked>${has.points} 个知识点（已掌握的标 ✓）</label>` : ''}
      ${has.wrong ? `<label><input type="checkbox" id="ap-wrong" checked>${has.wrong} 道做错过的题</label>` : ''}
      ${has.todo ? `<label><input type="checkbox" id="ap-todo" checked>${has.todo} 条还没搞懂的</label>` : ''}
    </div>
    <div class="field"><label for="ap-task">想让它做什么</label><input id="ap-task" type="text" value="查漏补缺，并出 5 道题考我" placeholder="例如：用更简单的中文重讲一遍 / 出 10 道题 / 帮我写复习计划"></div>
    <div class="field"><label for="ap-pre">预览</label><textarea id="ap-pre" rows="7" style="font-family:var(--mono);font-size:12.5px"></textarea></div>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>关闭</button><button class="btn primary" id="ap-go">复制</button></div>`, (box, close) => {
    const build = () => Learn.packPrompt(note, course, {
      task: $('#ap-task', box).value.trim(),
      note: !!$('#ap-note', box)?.checked, points: !!$('#ap-points', box)?.checked,
      wrong: !!$('#ap-wrong', box)?.checked, todo: !!$('#ap-todo', box)?.checked,
    });
    const upd = () => { $('#ap-pre', box).value = build(); };
    $$('input[type=checkbox], #ap-task', box).forEach(el => el.onchange = upd);
    $('#ap-task', box).oninput = upd;
    upd();
    $('#ap-go', box).onclick = async () => {
      try { await navigator.clipboard.writeText(build()); toast('已复制，粘到 Claude / ChatGPT 就行'); close(); }
      catch (e) { toast('复制失败，手动选中下面的预览复制'); }
    };
  });
}
/* 笔记里的 [p.5] 变成可点的小标签（在工作台里点了会跳到课件那一页） */
function linkPageRefs(body, note) {
  body.innerHTML = body.innerHTML.replace(/\[p\.?\s*(\d+)(?:\s*[-–]\s*(\d+))?\]/g, (m, a) => `<button class="pref" data-page="${a}">p.${a}</button>`);
  $$('.pref', body).forEach(b => b.onclick = () => document.dispatchEvent(new CustomEvent('tkb-goto-page', { detail: { page: Number(b.dataset.page) } })));
}

async function linkSessionModal(note, after) {
  const sessions = (await DB.byIndex('sessions', 'courseId', note.courseId)).sort((a, b) => b.startedAt - a.startedAt);
  if (!sessions.length) { toast('这门课还没有课堂录音'); return; }
  const linked = new Set(noteSessionIds(note));
  modal(`<h2>关联课堂录音</h2><p class="hint" style="margin:0">同一份笔记可以关联好几段录音（一门课上好几节课），整理时一起用。</p>
    <div class="checklist" id="ls-list">${sessions.map(s => `<label><input type="checkbox" value="${s.id}" ${linked.has(s.id) ? 'checked' : ''}>${esc(s.title)} <span class="hint">${fmtDate(s.startedAt)} · ${fmtTime(s.duration)}</span></label>`).join('')}</div>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="ls-go">关联</button></div>`, (box, close) => {
    $('#ls-go', box).onclick = async () => {
      const ids = $$('#ls-list input:checked', box).map(i => i.value);
      // 清单里没列出来的已关联录音（还没同步到这台设备的、被移到别的课程的）原样留着，只按清单里的勾选增减
      const shown = new Set(sessions.map(x => x.id));
      await setNoteSessions(note, ids.concat(noteSessionIds(note).filter(x => !shown.has(x)))); close(); after && after();
    };
  });
}

/* 笔记页左边的课件栏：一页一页画出来，滚到哪一页就告诉右边 */
/* 这份笔记里哪些课件已经生成过 AI 笔记（note.aiFiles）。
   老笔记没记过：没正文就是一份都没有；只有一份课件就是它；多份就看笔记块分给了哪些课件。 */
function aiFilesOf(note) {
  if (Array.isArray(note.aiFiles)) return note.aiFiles;
  const ids = note.sourceFileIds || [];
  if (!String(note.markdown || '').trim()) return [];
  if (ids.length <= 1) return ids.slice();
  try { const fs = new Set(Board.world(note).blocks.map(b => b.f).filter(Boolean)); return fs.size ? ids.filter(id => fs.has(id)) : ids.slice(); }
  catch (e) { return ids.slice(); }
}
/* 往笔记里加课件之前先把「哪些课件有 AI 笔记」记死，不然新加的课件会被当成已经生成过 */
function pinAiFiles(note) { if (!Array.isArray(note.aiFiles)) note.aiFiles = aiFilesOf(note); }

/* 中栏标签旁两个按钮：「优化笔记」把课堂内容插进去、原文不动；「重新生成」整份覆盖。点了都先勾参考范围 */
function aiNoteBtnHTML(note) {
  const has = !!String(note.markdown || '').trim();
  return (has ? `<button class="btn small primary" data-ai-note="opt" title="用录音、手写和补充笔记，把没写到的插进笔记里（已经生成的内容不动）">${ICON.spark}优化笔记</button>` : '')
    + `<button class="btn small${has ? '' : ' primary'}" data-ai-note="gen" title="${has ? '用勾选的材料重新写一整份，覆盖现在的笔记文字' : '用勾选的课件、录音、手写生成 AI 笔记'}">${has ? '重新生成' : ICON.spark + '生成 AI 笔记'}</button>`;
}
/* 动作栏里放这两个按钮 */
function mountAiNoteBtn(slot, note, course, fid, files, after) {
  if (!slot) return;
  slot.innerHTML = aiNoteBtnHTML(note);
  bindAiNoteBtn(slot, note, course, after);
}
function bindAiNoteBtn(host, note, course, after) {
  $$('[data-ai-note]', host).forEach(b => b.onclick = async () => {
    if (State.gens.has(note.id)) { toast('这份笔记正在生成，等它写完'); return; }
    if (Board.current && Board.current.note === note) await Board.current.flush();
    if (b.dataset.aiNote === 'opt') enhanceNote(note, course, after); else regenNote(note, course, after);
  });
}

/* 笔记页左边默认显示哪份课件（右边的笔记也跟着它） */
function noteDocFile(note, files) {
  const pdfs = sortFiles(files).filter(f => f.pages || isPdf(f));
  if (!pdfs.length) return null;
  return note.deskFile && pdfs.some(f => f.id === note.deskFile) ? note.deskFile : pdfs[0].id;
}

async function noteDocPane(host, note, course, onPage, { onFile, onReady } = {}) {
  const files = sortFiles((await Promise.all((note.sourceFileIds || []).map(id => DB.get('files', id)))).filter(Boolean));
  const pdfs = files.filter(f => f.pages || isPdf(f));
  if (!pdfs.length) {
    host.innerHTML = '<div class="empty"><strong>还没关联课件</strong>把 Moodle 的 PDF 导进来，这里就会一页一页显示，右边笔记跟着走。</div>';
    const sp = host.closest('.nb-split'); if (sp) { sp.classList.add('no-doc'); window.dispatchEvent(new Event('resize')); }
    return;
  }
  let cur = noteDocFile(note, files);
  const draw = async () => {
    const f = pdfs.find(x => x.id === cur) || pdfs[0];
    const full = await DB.get('files', f.id);
    const pdf = isPdf(f);
    if (!pdf) autoPdf(f);
    const textPages = pdf ? [] : splitPages(full.text); // 只切一次（以前每画一页都把全文重新切一遍）
    const maxN = textPages.reduce((a, x) => Math.max(a, x.n), 0); // 页码可能有跳号（比如空白页没有标记），按最大页码排
    const n = pdf ? await Pdf.count(f.id).catch(() => 0) : (Math.max(textPages.length, maxN) || 1);
    if (!n) { host.innerHTML = '<div class="empty">这份课件读不出页数</div>'; return; }
    host.innerHTML = `<div class="nb-head">${pdfs.length > 1
      ? `<select id="nb-file" class="dk-sel">${pdfs.map(x => `<option value="${x.id}" ${x.id === cur ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select>`
      : `<b class="grow">${esc(f.name)}</b>`}<span class="hint">${n} 页</span></div>
      <div class="nb-pages" id="nb-pages">${Array.from({ length: n }, (_, i) => i + 1).map(p => {
        if (pdf) return `<div class="pdfpage nb-page" data-p="${p}"><div class="ph">第 ${p} 页</div><span class="pnum">P${p}</span></div>`;
        const txt = (textPages.find(x => x.n === p) || {}).text || '';
        return `<div class="docpage nb-page" data-p="${p}"><div class="doc-text">${esc(txt)}</div><span class="pnum">P${p}</span></div>`;
      }).join('')}</div>`;
    const sel = $('#nb-file', host); if (sel) sel.onchange = async () => { cur = sel.value; if (onFile) await onFile(cur); const x = await draw(); if (onReady) onReady(x); };
    const pages = $('.nb-pages', host);
    const ink = DocInk.controller(full);   // 这里的课件也能直接用笔写，和文档查看器存在同一份 f.ink
    if (pdf) {
      // 和课件查看器（study.js mountDocViewer）一样：离视口 600px 内才画；滚出上下 3 屏（至少 2400px）以外，
      // 就把这一页的底图内存还掉，回来时再画。释放范围必须比开始画的范围大，不然会来回画。
      // 标注笔迹存在 f.ink 里，不会丢；正写到一半的那一页 ink.release 会拒绝，这次先不放
      const far = new Set();   // 现在在「很远」那一圈外面的页
      const freePage = node => {
        if (node.dataset.st !== 'done' || !far.has(node)) return;
        const c = node.querySelector('canvas:not(.docink)');
        if (!c || !c.width || !c.height) return;
        if (!ink.release(node)) return;
        // 先按原来的长宽比把页高锁住，清掉画布后这一页不会变矮，滚动位置不乱（重画时 renderPdfPageInto 会解开）
        node.style.aspectRatio = c.width + ' / ' + c.height;
        c.width = 0; c.height = 0;
        const tl = node.querySelector('.textLayer'); if (tl) tl.remove();
        delete node.dataset.st; io.observe(node);   // 标回「没画」，滚回来时重新画
      };
      const io = new IntersectionObserver(ents => ents.forEach(async en => {
        if (!en.isIntersecting) return;
        const node = en.target; io.unobserve(node);
        if (node.dataset.st) return;
        node.dataset.st = 'loading';
        try { await renderPdfPageInto(node, f.id, Number(node.dataset.p)); if (node.isConnected) ink.attach(node, Number(node.dataset.p)); node.dataset.st = 'done'; freePage(node); } catch (e) { node.dataset.st = 'fail'; node.innerHTML = `<div class="ph">第 ${node.dataset.p} 页加载失败</div>`; }
      }), { root: pages, rootMargin: '600px' });
      const farIo = new IntersectionObserver(ents => {
        if (!pages.isConnected) { farIo.disconnect(); io.disconnect(); return; }   // 换了课件 / 离开了这页：不再管这批页
        ents.forEach(en => { if (en.isIntersecting) far.delete(en.target); else { far.add(en.target); freePage(en.target); } });
      }, { root: pages, rootMargin: Math.max(2400, pages.clientHeight * 3) + 'px 0px' });
      $$('.nb-page', host).forEach(x => { io.observe(x); farIo.observe(x); });
    } else $$('.nb-page', host).forEach(x => ink.attach(x, Number(x.dataset.p)));
    let rz; const ro = new ResizeObserver(() => { clearTimeout(rz); rz = setTimeout(() => { if (!pages.isConnected) { ro.disconnect(); return; } ink.resize(); }, 150); }); ro.observe(pages);
    let ticking = false;
    const pick = () => {
      ticking = false;
      if (!pages.isConnected || !pages.offsetParent || !pages.clientHeight) return;   // 课件栏收起时不要乱报页码（会把画布拽到最后一块）
      const nodes = $$('.nb-page', host);
      if (!nodes.length) return;
      // 滚到底/滚到顶直接取最后一页/第一页，否则取离顶边最近的那页
      if (pages.scrollTop + pages.clientHeight >= pages.scrollHeight - 6) return onPage && onPage(Number(nodes[nodes.length - 1].dataset.p));
      if (pages.scrollTop <= 2) return onPage && onPage(Number(nodes[0].dataset.p));
      const top = pages.getBoundingClientRect().top + 12;
      let best = 1, bestD = Infinity;
      for (const node of nodes) {
        const r = node.getBoundingClientRect();
        if (r.bottom <= top + 4) continue;
        const d = Math.abs(r.top - top);
        if (d < bestD) { bestD = d; best = Number(node.dataset.p); }
      }
      onPage && onPage(best);
    };
    let lock = 0;
    pages.addEventListener('scroll', () => {
      if (Date.now() < lock) return;
      if (!ticking) { ticking = true; requestAnimationFrame(pick); }
    }, { passive: true });
    setTimeout(pick, 300);
    return {
      scrollTo(p) {
        const el = $(`.nb-page[data-p="${p}"]`, host); if (!el) return;
        lock = Date.now() + 700;          // 防止两边互相推
        el.scrollIntoView({ block: 'start' });
      },
    };
  };
  return draw();
}

/* ---------- 实时转写翻译 ---------- */
// 本次录音可单独选逐字或整理模式，不改变别的课堂的默认选项。
// 「课堂录音」和笔记工作台共用，开录前说明翻译服务与额度，默认不发起翻译。
function classTranslationGuard(prefix) {
  return `<label class="class-guard"><input id="${prefix}-guard" type="checkbox" ${Settings.load().blockClassDeepSeek ? 'checked' : ''}>
    <span>课堂翻译不用 DeepSeek</span></label>`;
}
function classTranslationHint(s) {
  // 付费的两家各自能不能用。Claude Haiku 排在前面，会花钱，要说在前头
  const cl = AI.classClaude(s), ds = !s.blockClassDeepSeek && !!s.deepseekKey?.trim(), only = s.translateProvider;
  const gone = /cap|out/.test(cl) ? claudeEmpty(s) + '，' : '';
  if (only === 'deepseek') {
    if (s.blockClassDeepSeek) return '和「只用 DeepSeek」冲突，请先改用模型池或仅听写。';
    return ds ? '正式翻译使用 DeepSeek，按用量计费。' : '缺少 DeepSeek 密钥，请先填写或选择仅听写。';
  }
  // 草稿这次会落到哪家
  const wants = s.translatePace === 'saver' ? '' : s.draftMode;
  const draft = wants === 'claude' && AI.draftBy(s) !== 'deepseek' ? '草稿使用 Claude Haiku。' : ['claude', 'deepseek'].includes(wants) && ds ? '草稿使用 DeepSeek。' : '';
  if (only === 'claude') {
    if (cl === 'ok') return draft + '正式翻译使用 Claude Haiku（付费，算进 Claude 的每月上限）。' + (ds ? '额度用完会换成 DeepSeek，按用量计费。' : s.blockClassDeepSeek ? '已阻止使用 DeepSeek，额度用完就只留原文。' : '还没填 DeepSeek key，额度用完就只留原文。');
    const why = gone || '还没填 Claude key，';
    return ds ? draft + why + '现在用 DeepSeek 翻译，按用量计费。' : why + (s.blockClassDeepSeek ? 'DeepSeek 又被阻止了' : '也没填 DeepSeek key') + '，现在翻不了。' + (gone ? '照样能录音，先只留原文，课后可以补翻。' : '请先改用模型池或仅听写。');
  }
  const haiku = cl === 'ok' ? '免费的忙不过来时会用 Claude Haiku（付费，算进 Claude 的每月上限）。' : gone ? gone + '现在不会用 Haiku。' : '';
  if (s.blockClassDeepSeek) return '已阻止同传、草稿和补翻使用 DeepSeek。' + draft + haiku + (cl === 'key' ? '还没填 Claude key，免费的忙不过来时没有付费的能顶上。' : '') + '其他服务按账号计费。';
  const fallback = ds && (s.poolFallback || 'deepseek') === 'deepseek' && !s.poolOff?.deepseek;
  if (draft || fallback) return draft + haiku + (fallback ? (cl === 'ok' ? '还不行可能改用 DeepSeek。' : '限流、超时或报错时可能改用 DeepSeek。') : '') + '按用量计费。';
  return haiku + '原文和相关术语会发给已配置的翻译服务，费用取决于账号。';
}
// split：开录页把「选模式」和「节奏、翻译限制」拆开放，后一半收进「更多设置」；工作台右栏还是放在一起
function interpretationSetup(prefix, split) {
  const s = Settings.load(), original = s.liveEnglishOnly !== false;
  const modes = `<div class="interpret-modes" role="group" aria-label="录音模式">
      <button class="btn" id="${prefix}-enonly" aria-pressed="${original}">仅听写</button>
      <button class="btn" id="${prefix}-interpret" aria-pressed="${!original}">中文同传</button>
    </div>`;
  const pace = `<select aria-label="同传节奏" id="${prefix}-pace">
        <option value="fast" ${s.translatePace === 'fast' ? 'selected' : ''}>逐句快译</option>
        <option value="balanced" ${s.translatePace === 'balanced' ? 'selected' : ''}>均衡 · 额度够时一句一译</option>
        <option value="saver" ${s.translatePace === 'saver' ? 'selected' : ''}>省额度 · 不译草稿</option>
      </select>
      <span class="hint pace-note" id="${prefix}-pace-note"></span>`;
  const policy = `<div class="hint" role="status" id="${prefix}-policy"></div>`;
  const guard = (inner = '') => `<div class="guard-row">
        ${classTranslationGuard(prefix)}
        ${inner}
        <a href="#settings~translate">翻译设置</a>
      </div>`;
  const plain = '<div class="hint">保存老师的原话。想边听边看译文，选「中文同传」。</div>';
  if (split) return {
    top: `<div class="interpret-setup">${modes}${original ? plain : policy}</div>`,
    more: original ? '' : `<div class="interpret-setup"><div class="field"><label for="${prefix}-pace">同传节奏</label>${pace}</div>${guard()}</div>`,
  };
  return `<div class="interpret-setup">${modes}${original ? plain : pace + guard(policy)}</div>`;
}
function bindInterpretation(root, prefix, redraw) {
  const el = key => $('#' + prefix + '-' + key, root);
  for (const key of ['enonly','interpret']) el(key).onclick = () => {
    const original = key === 'enonly';
    if (original === liveEnglishOnly()) return;
    const changes = {liveEnglishOnly:original};
    if (!original) {
      // 首次主动选择同传采用逐句快译，以后沿用手动选过的节奏。
      if (!Settings.load().paceChosen) changes.translatePace = 'fast';
      changes.paceChosen = true;
      if (Settings.load().captionView === 'en') changes.captionView = 'both';
    }
    Settings.save(changes);
    redraw();
  };
  const pace = el('pace');
  if (!pace) return;
  const explain = () => {
    el('policy').textContent = classTranslationHint(Settings.load());
    el('pace-note').textContent = {
      fast:'成句即发送，请求较多。',
      balanced: Settings.load().translateProvider !== 'deepseek' && AI.classClaude() === 'ok' ? (Settings.load().translateProvider === 'claude' ? '一句一翻' : '一句一翻，免费的忙不过来就换 Claude Haiku 接着翻') + '；Claude 没额度时再看情况两句一起翻。' : ['claude', 'deepseek'].includes(Settings.load().translateProvider) ? '每两句一起翻，最多等约 4.5 秒。' : '至少两个免费服务能用、今天还剩 1000 次以上时一句一翻，免费次数会用得快一些；不够时自动改成两句一起翻。', saver:'最多等约 8 秒凑一批，关闭临时翻译。'
    }[pace.value];
  };
  explain();
  el('guard').onchange = e => { Settings.save({blockClassDeepSeek:e.target.checked}); explain(); };
  pace.onchange = () => { Settings.save({translatePace:pace.value, paceChosen:true}); explain(); };
}
window.addEventListener('class-policy-change', () => {
  const s = Settings.load();
  for (const prefix of ['l','dk','set']) {
    const check = $('#' + prefix + '-guard');
    if (!check) continue;
    check.checked = s.blockClassDeepSeek;
    $('#' + prefix + '-policy').textContent = classTranslationHint(s);
  }
});
function prepareInterpretation() {
  const s = Settings.load();
  if (!liveEnglishOnly() && ((s.translatePace !== 'saver' && (s.draftMode || 'free') === 'free') || s.poolFallback === 'local')) AI.prepareLocalTranslator();
}
// 两个入口共用同一个锁。等授权或读库时再次点击不能打开第二支麦克风。
function bindRecordingStart(btn, launch) {
  btn.onclick = async () => {
    if (State.live || State.startingCapture) return;
    const s = Settings.load();
    if (!s.geminiKey?.trim()) { toast('请先到设置中填写 Gemini API key。',5000); return; }
    if (!liveEnglishOnly() && ['claude', 'deepseek'].includes(s.translateProvider)) {
      // 设置没弄好的先不开录。只是 Claude 没额度的照样录：上课时间不等人，翻译课后能补
      const why = AI.translateBlocker({ classroom: true }), spent = /^(cap|out)$/.test(why);
      if (why) toast(spent ? claudeEmpty(s) + '，现在翻不了。录音照常，先只留原文，课后可以补翻。' : classTranslationHint(s),6000);
      if (why && !spent) return;
    }
    State.startingCapture = true;
    const controls = Array.from((btn.closest('.dk-rec')?.parentElement || btn.closest('.card') || btn).querySelectorAll('.interpret-setup button,.interpret-setup select,.interpret-setup input,.speech-controls input,.speech-controls select,#l-course,#dk-asrc,#l-asrc')).filter(el => !el.disabled);
    controls.push(btn);
    controls.forEach(el => el.disabled = true);
    const retry = () => { if (btn.isConnected) btn.click(); };
    try {
      prepareInterpretation();
      if (needsMic() && await micState() === 'denied') { micHelp(retry); return; }
      if (btn.isConnected) await launch();
    } catch (e) {
      if (e.name === 'SysAudioError') toast(sysAudioHelp(e),9000);
      else if (e.name === 'NotAllowedError' || /permission|denied/i.test(String(e.message || ''))) micHelp(retry);
      else toast(e.name === 'NotFoundError' ? '没找到麦克风。检查麦克风有没有接好，或在「设置」里换一个麦克风。' : e.message,6000);
    } finally {
      State.startingCapture = false;
      controls.forEach(el => el.disabled = false);
    }
  };
}
// 录音页右上角的「Aa」：字号、双语、播报。上课时难得动一次，收在一起，把地方让给字幕
function captionMenu(sess) {
  const plain = sess.originalOnly ?? liveEnglishOnly();
  return `<details class="more live-aa" id="l-aa"><summary class="btn" title="字号、双语、播报"><span aria-hidden="true">Aa</span><span class="sr-only">字幕设置：字号、双语、播报</span></summary>
    <div class="more-menu aa-menu" data-keep>
      <div class="aa-row"><span class="grow">字号</span><button class="btn" id="l-minus" aria-label="字小一点">A−</button><button class="btn" id="l-plus" aria-label="字大一点">A＋</button></div>
      ${plain ? '' : `<div class="aa-row"><label class="grow" for="l-view">显示</label><select id="l-view" aria-label="字幕显示"><option value="both">双语</option><option value="zh">中文</option><option value="en">原文</option></select></div>
      <div class="aa-row"><span class="grow">用耳机听</span><button class="btn" id="l-voice" aria-pressed="false" title="需本机普通话语音和耳机">中文播报</button></div>`}
    </div></details>`;
}
function interpretationBar(sess) {
  if (sess.originalOnly ?? liveEnglishOnly()) return '';
  return `<div class="interpret-bar">
    <span class="interpret-name">中文同传</span>
    <span id="l-progress" class="hint grow"></span>
    <select id="l-view" aria-label="字幕显示"><option value="both">双语</option><option value="zh">中文</option><option value="en">原文</option></select>
    <button class="btn small" id="l-voice" aria-pressed="false" title="需本机普通话语音和耳机">中文播报</button>
  </div>`;
}
function paintVoiceButton(sess) {
  const btn = $('#l-voice');
  if (!btn || sess !== State.live) return;
  const on = !!sess.voiceToken && Interpreter.active();
  btn.textContent = on ? '停止播报' : '中文播报';
  btn.setAttribute('aria-pressed', String(on));
  btn.closest('.live-aa')?.classList.toggle('voicing', on);   // 收着的时候「Aa」也变蓝，知道正在播报
}
function bindLiveInterpretation(box,sess) {
  const view = $('#l-view');
  const apply = () => {
    box.classList.toggle('only-zh', view?.value === 'zh');
    box.classList.toggle('only-en', !view || view.value === 'en');
    if (box._live) liveUI.queue(box);
  };
  if (!view) { apply(); return; }
  view.value = Settings.load().captionView || 'both';
  view.onchange = () => { Settings.save({captionView:view.value}); apply(); };
  apply();
  paintVoiceButton(sess);
  $('#l-voice').onclick = () => {
    if (sess.stopped || State.live !== sess) return;
    if (sess.voiceToken) { sess.stopVoice(); paintVoiceButton(sess); return; }
    if (!Interpreter.available()) { toast('此浏览器没有语音朗读功能，双语字幕可以继续用。'); return; }
    if ((sess.capture?.source || sess.record.audioSource) !== 'mic') {
      toast('正在录电脑声音，播报也可能被录进去。请使用麦克风录音并佩戴耳机。',6000); return;
    }
    modal(`<h2>用耳机听中文</h2>
      <p>请确认耳机已连接，并且系统输出选中了耳机。外放可能被麦克风再次录入。</p>
      <p class="hint">从下一句开始，用本机普通话语音读出定稿。讲得很快时会跳过积压的播报，字幕依然保留。停止录音后自动关闭。</p>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="l-voice-go">已戴耳机，开始播报</button></div>`, (dialog,close) => {
      $('#l-voice-go',dialog).onclick = () => {
        close();
        if (sess.stopped || State.live !== sess || sess.reopening || (sess.capture?.source || sess.record.audioSource) !== 'mic') return;
        sess.voiceToken = {};
        const ok = Interpreter.start(message => {
          if (!Interpreter.active()) sess.stopVoice();
          paintVoiceButton(sess); toast(message,5000);
        });
        if (!ok) sess.voiceToken = null;
        else {
          sess.voiceDeviceChange = () => {
            sess.stopVoice(); paintVoiceButton(sess);
            toast('音频设备有变化，已关播报。确认耳机连接后可重新开启。',5000);
          };
          navigator.mediaDevices?.addEventListener?.('devicechange',sess.voiceDeviceChange);
        }
        paintVoiceButton(sess);
      };
    });
  };
}

function speechControls(prefix, compact = false) {
  const precise = Settings.load().liveMode === 'VERBATIM';
  return `<div class="speech-controls${compact ? ' compact' : ''}">
    <div class="field">
      <label for="${prefix}-speech">听写方式</label>
      <select id="${prefix}-speech">
        <option value="VERBATIM" ${precise ? 'selected' : ''}>逐字听写 · 保留原话</option>
        <option value="SMART" ${!precise ? 'selected' : ''}>整理听写 · 去掉口头语</option>
      </select>
    </div>
    <div class="field">
      <label for="${prefix}-terms">本节关键词 <small>选填</small></label>
      <input id="${prefix}-terms" type="text" maxlength="420" autocomplete="off" placeholder="如 IFRS, accrual basis">
    </div>
    <div class="hint">关键词用逗号分隔，只用于本次。专有名词或数字多的课请选逐字听写：只有逐字听写会把关键词交给识别服务，整理听写只在翻译成中文时参考（仅听写时用不上）。</div>
  </div>`;
}
function configureSpeech(session, prefix, root) {
  session.mode = $('#'+prefix+'-speech',root)?.value || Settings.load().liveMode;
  session.lessonTerms = ($('#'+prefix+'-terms',root)?.value || '').split(/[,，;；]/).map(t => t.trim()).filter(Boolean);
}

async function renderLive(courseId) {
  const s = Settings.load();
  if (State.live) return renderLiveRunning();
  const courses = State.courses, setup = interpretationSetup('l', true);
  view.innerHTML = `
    <div class="head"><div>${Nav.prev() ? Nav.crumb('home', '课程主页') : ''}<h1>课堂录音</h1><div class="meta">${Settings.load().liveEnglishOnly !== false ? '按所选语言保留原文，课后可以用来整理笔记' : '边录边看双语字幕，课后可回听原话、整理笔记'}</div></div></div>
    ${!s.geminiKey ? '<div class="banner"><div class="grow"><strong>还没填 Gemini API key</strong></div><a class="btn primary small" href="#settings~ai">去设置</a></div>' : ''}
    <div class="card pad rec-card">
      <div class="field"><label for="l-course">这是哪门课</label>
        <select id="l-course"><option value="">不属于任何课程</option>${courses.map(c => `<option value="${c.id}" ${c.id === courseId ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}</select>
        <span class="hint">录音会存进这门课</span></div>
      ${setup.top}
      <button class="btn rec-go" id="l-start"><i aria-hidden="true"></i>开始录音</button>
      <details class="rec-more" id="l-more">
        <summary><b>更多设置</b><span class="hint" id="l-now"></span></summary>
        <div class="rec-more-in">
          ${speechControls('l')}
          ${setup.more}
          ${audioSourcePickerHTML('l-asrc')}
          <div class="hint">识别语言：${esc(langLabel(s.liveLanguage))}，在<a href="#settings~ai">设置</a>里改。选了课程又用逐字听写时，会带上这门课课件里的专业词。</div>
        </div>
      </details>
    </div>
    <div class="card pad row" style="gap:12px"><div class="grow"><strong>已经用别的软件录好了？</strong><div class="hint">听悟等软件导出的转写文稿（Word「原文和译文」、txt、srt / vtt 字幕）可以直接导进来，当一段课堂录音用</div></div><button class="btn" id="l-import-tr">导入转写文稿</button></div>
    <details class="card pad rec-tips">
      <summary>上课时这样用</summary>
      · 手机或 iPad 放在离老师近一点的桌上，第一次会问你要麦克风权限，点「允许」。<br>
      · 想一边录一边在 iPad 上手写：用分屏把听课本和 Goodnotes 并排放。听课本完全切到后台时，iPadOS 可能会停掉麦克风（不确定，建议先试一节课）。<br>
      · 听到老师说重点，点「标记重点」，整理笔记时会单独列出来。<br>
      · 录音计时来自实际收音。中文同传的出字速度取决于网络和翻译服务，失败的句子可在课后补翻。
    </details>`;
  // 「更多设置」收着时，用一行小字说清楚现在选的是什么
  const now = () => {
    const pick = sel => { const el = $(sel, view); return el && el.selectedOptions[0] ? el.selectedOptions[0].textContent.split(' · ')[0] : ''; };
    const terms = ($('#l-terms', view)?.value || '').split(/[,，;；]/).filter(x => x.trim()).length;
    const src = $('#l-asrc .on', view);
    $('#l-now').textContent = [langLabel(s.liveLanguage).replace(/（.*$/, ''), pick('#l-speech'), pick('#l-pace'), terms ? terms + ' 个关键词' : '', src ? src.textContent.replace(/^[^\u4e00-\u9fff]+/, '') : ''].filter(Boolean).join(' · ');
  };
  const redraw = () => {
    const cid = $('#l-course').value, mode = $('#l-speech').value, terms = $('#l-terms').value, open = $('#l-more').open;
    renderLive(cid);
    if ($('#l-speech')) { $('#l-speech').value = mode; $('#l-terms').value = terms; $('#l-more').open = open; $('#l-more').dispatchEvent(new Event('input')); }
  };
  for (const ev of ['input', 'change']) $('#l-more').addEventListener(ev, now);
  now();
  bindInterpretation(view,'l',redraw);
  bindAudioSourcePicker(view,'l-asrc',redraw);
  $('#l-import-tr').onclick = () => TranscriptImport.open({ courseId: $('#l-course').value });
  const btn = $('#l-start');
  bindRecordingStart(btn, async () => {
    const cid = $('#l-course').value;
    const course = cid ? await DB.get('courses', cid) : null;
    if (!btn.isConnected) return;
    const sess = new LiveSession({
      course,
      onUpdate: (segs, fromIndex) => liveUI.update(segs, fromIndex),
      onInterim: t => liveUI.interim(t),
      onStatus: st => liveUI.status(st),
      onError: (m, kind) => { liveUI.error(m, kind); },
      onLevel: r => liveUI.level(r),
      onQuiet: mins => liveUI.quiet(mins),
    });
    configureSpeech(sess,'l',view);
    try { await sess.start(); }
    catch (e) { sess.capture?.stop(); throw e; }
    State.live = sess;
    renderSide();
    if (btn.isConnected) renderLiveRunning();
    else toast('录音已开始，可从「课堂录音」查看和停止。');
  });
}
/* 麦克风权限引导：Chrome 一旦记住「拒绝」，再点开始录音也不会有任何弹窗，
   所以先查权限状态，被拒就一步步告诉用户去哪儿改。 */
async function micState() {
  try {
    if (!navigator.permissions || !navigator.permissions.query) return 'prompt';
    const st = await navigator.permissions.query({ name: 'microphone' });
    return st.state;
  } catch (e) { return 'prompt'; }
}
function micHelp(onRetry) {
  const isIOS = Device.ipad || /iPad|iPhone|iPod/.test(navigator.userAgent);
  modal(`<h2>先允许麦克风</h2>
    <p class="hint" style="margin:0">录音要用麦克风。浏览器只在你点「允许」时才给，之前如果点过「阻止」，它就不会再问了 —— 按下面三步改回来。</p>
    <ol class="mic-steps">
      <li>点地址栏<b>左边那个图标</b>（🔒 锁，或者 ⓘ / 两个滑块的图标）</li>
      <li>找到<b>麦克风（Microphone）</b>，改成 <b>允许（Allow）</b></li>
      <li>回到这个页面<b>刷新一次</b>，再点开始录音</li>
    </ol>
    ${isIOS ? '<p class="hint">iPad / iPhone 的 Safari：点地址栏左边的「大小／aA」→ 网站设置 → 麦克风 → 允许；如果还不行，去「设置 → Safari → 麦克风」看看。</p>' : '<p class="hint">Chrome：也可以点右上角 ⋮ → 设置 → 隐私和安全 → 网站设置 → 麦克风，把 tingkeben 从「不允许」里删掉。</p>'}
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>知道了</button><button class="btn primary" id="mic-retry">我改好了，再试一次</button></div>`, (box, close) => {
    $('#mic-retry', box).onclick = () => { close(); onRetry && onRetry(); };
  });
}
const langLabel = c => ({ 'en-GB': '英语（英式/马来西亚口音）', 'en-US': '英语（美式）', 'en-IN': '英语（印度口音）', 'ms-MY': '马来语', 'cmn-Hans-CN': '普通话', 'yue-Hant-HK': '粤语', auto: '自动识别' }[c] || c);

const liveUI = {
  // 每个字幕窗口独立保存渲染进度。切到工作台再回来，旧窗口的回调不能滚动新窗口。
  attach(box, sess) {
    const jump = $('#l-jump', box.parentElement), interim = $('#interim', box.parentElement);
    box.style.scrollBehavior = 'auto'; // 平滑滚动的中间帧会被误判成手动回看
    bindLiveInterpretation(box,sess);
    const ui = box._live = { sess, progress:$('#l-progress'), retryAll:$('#l-retryall'), interim, follow: true, watch: new Set(), segs: sess.segments, from: 0 };
    // 横幅、进度卡出来时字幕框会矮一截：本来跟着最新的就接着贴住底，也别把这种高度变化当成「学生自己往上翻了」
    let high = box.clientHeight;
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => { high = box.clientHeight; if (ui.follow) box.scrollTop = box.scrollHeight; }).observe(box);
    box.addEventListener('scroll', () => {
      if (ui.follow && box.clientHeight !== high) return;
      ui.follow = box.scrollTop + box.clientHeight >= box.scrollHeight - 40;
      jump.hidden = ui.follow;
    });
    jump.onclick = () => { ui.follow = true; jump.hidden = true; box.scrollTop = box.scrollHeight; };
    // 断网、限流以后常常一次剩好几句没翻：不用一句一句点
    if (ui.retryAll) ui.retryAll.onclick = () => {
      const ids = [];
      ui.segs.forEach((g, i) => { if (g.status === 'failed') { ui.watch.add(i); ids.push(g.id); } });   // 记进 watch：翻好以后这几行才会重画
      ids.forEach(id => State.live?.retry(id));
    };
    this.interim({ en: sess.draftEn, zh: sess.draftZh });
    if (sess.notices?.passing) { sess.notices.other = ''; sess.notices.passing = false; }
    this.queue(box);
  },
  update(segs, fromIndex) {
    const box = $('#captions'), ui = box?._live;
    if (!ui) return;
    // 除了新句子，标记会改动上一句，听写定稿还可能回改或缩短整段。
    const from = segs !== ui.segs ? 0 : Number.isInteger(fromIndex) ? Math.max(0, fromIndex) : Infinity;
    ui.segs = segs;
    ui.from = Math.min(ui.from, from, Math.max(0, box.childElementCount - 1));
    this.queue(box);
  },
  interim(d) {
    const box = $('#captions'), ui = box?._live;
    if (!ui) return;
    const en = typeof d === 'string' ? d : d?.en || '', zh = en ? d?.zh || '' : '';
    if (en === ui.en && zh === ui.zh) return;
    ui.en = en; ui.zh = zh; ui.draft = true;
    this.queue(box);
  },
  queue(box) {
    const ui = box._live;
    if (ui.queued || document.hidden || box.closest('[hidden]')) return;
    ui.queued = true;
    requestAnimationFrame(() => {
      ui.queued = false;
      if (!box.isConnected || box._live !== ui || document.hidden || box.closest('[hidden]')) return;
      if (ui.progress) {
        const {pace,tq,inFlight,lastTranslationMs,rateLimited} = ui.sess;
        const count = (tq?.length || 0) + (inFlight || 0);
        const progress = rateLimited ? '限流中' : count ? '待译 ' + count + ' 句' :
          lastTranslationMs != null ? (/^(DeepSeek|Claude Haiku)/.exec(ui.sess.lastProvider || '')?.[0].concat(' · ') || '上次翻译 ') + (lastTranslationMs / 1000).toFixed(1) + ' 秒' :
          ({fast:'逐句快译',saver:'省额度',balanced:'均衡'})[pace] || '就绪';
        if (ui.progress.textContent !== progress) ui.progress.textContent = progress;
      }
      const { segs, from, watch, interim } = ui;
      const paint = i => {
        const g = segs[i];
        let el = box.children[i];
        if (!el) { el = document.createElement('div'); box.appendChild(el); }
        if (g.status === 'done' || g.status === 'failed') watch.delete(i); else watch.add(i);
        const fl = (g.important ? 1 : 0) | (g.starred ? 2 : 0) | (g.confused ? 4 : 0), k = el._k;
        if (k && k.id === g.id && k.status === g.status && k.t === g.t && k.en === g.en && k.zh === g.zh && k.zhDraft === g.zhDraft && k.by === g.by && k.fl === fl) return;
        el._k = { id: g.id, status: g.status, t: g.t, en: g.en, zh: g.zh, zhDraft: g.zhDraft, by: g.by, fl };
        el.dataset.id = g.id;
        el.className = 'cap' + (g.important ? ' important' : '') + (g.starred ? ' starred' : '') + (g.confused ? ' confused' : '');
        const html = capHTML(g);
        if (el._html !== html) { el.innerHTML = html; el._html = html; }
        const r = $('[data-retry]', el);
        if (r) r.onclick = () => { watch.add(i); State.live?.retry(g.id); };
      };
      if (from !== Infinity) {
        while (box.childElementCount > segs.length) {
          watch.delete(box.childElementCount - 1);
          box.lastElementChild.remove();
        }
        // 只回看尚未译完的旧句，已定稿的长课历史不再逐句扫描。
        for (const i of watch) if (i < from) paint(i);
        for (let i = from; i < segs.length; i++) paint(i);
        ui.from = Infinity;
        if (ui.retryAll) {
          let n = 0; for (const g of segs) if (g.status === 'failed') n++;
          const show = n > 1 && !ui.sess.originalOnly;
          if (show) { const t = `还有 ${n} 句没翻 · 全部重试`; if (ui.retryAll.textContent !== t) ui.retryAll.textContent = t; }
          if (ui.retryAll.hidden !== !show) ui.retryAll.hidden = !show;
        }
      }
      if (ui.draft) {
        ui.draft = false;
        if (!interim.firstElementChild) interim.innerHTML = '<div class="d-zh"><span></span><span class="caret"></span></div><div class="d-en"></div>';
        const zh = interim.firstElementChild, en = interim.lastElementChild;
        if (zh.firstChild.textContent !== ui.zh) zh.firstChild.textContent = ui.zh;
        if (en.textContent !== ui.en) en.textContent = ui.en;
        zh.hidden = !ui.zh; en.hidden = !ui.en;
        interim.classList.toggle('blank', !ui.zh && !ui.en);
        if (ui.follow) interim.scrollTop = interim.scrollHeight;
      }
      if (ui.follow) box.scrollTop = box.scrollHeight;
    });
  },
  status(st) {
    const sess = State.live, n = sess?.notices || {};
    // 已经解除的提示划掉：「收不到声音」（mic）等声音回来；「断开了，正在重连」（link）等连上；「翻译翻不了」（tr）、「翻译暂时受限」（slow）等翻译恢复。换线、重连成功不算翻译恢复
    if (st !== 'nosound') delete n.mic;
    if (st === 'live') delete n.link;
    if (!sess?.goneSaid && !sess?.keyBad) delete n.tr;
    if (!sess?.rateLimited) delete n.slow;
    const quiet = $('#l-quiet');
    if (st !== 'nosound' && quiet && quiet.dataset.kind === 'mic') { quiet.hidden = true; quiet.dataset.kind = ''; }
    this.banner();
    const el = $('#l-status'); if (!el) return;
    // 听写好好的、翻译却停着：别写绿色的「实时转写中」
    if (sess && /^(live|rotating)$/.test(st)) st = sess.goneSaid || sess.keyBad ? 'notr' : sess.rateLimited ? (sess.netHeld ? 'offline' : 'slow') : sess.busyRuns > 1 ? 'busy' : st;
    const map = { connecting:['mute','连接中…'], live: ['ok', '实时转写中'], reconnecting: ['warn', '重新连接中…'], rotating: ['ok', '实时转写中'], error: ['bad', '转写已停止'], slow: ['warn', '翻译暂时限流'], busy: ['warn', '翻译服务忙，稍后补翻'], notr: ['warn', '翻译停了'], offline: ['warn', '翻译连不上，稍后重试'], nosound: ['bad', '收不到声音'] };
    const [cls, txt] = map[st] || ['mute', st];
    el.className = 'pill ' + cls; el.textContent = txt;
  },
  /* 横幅。还没解除的提示都记在这节课上（sess.notices），这里只管画：后来的盖不丢前面的，切走再回来也还在。
     同时有好几条时只显示最要紧的：收不到声音 > 转写断线 > 翻译停了 > 翻译限流，它解除了就换成下一条。
     没有分类的（存不进本机、麦克风重新打不开）另起一行，一直留着 */
  banner() {
    const el = $('#l-err'), n = State.live?.notices, quiet = $('#l-quiet'); if (!el || !n) return;
    const asked = !!quiet && !quiet.hidden && quiet.dataset.kind === 'mic';   // 「已经 10 分钟没声音」那条已经说了没录到，不说两遍
    const kind = ['mic', 'link', 'tr', 'slow'].find(k => n[k] && !(k === 'mic' && asked)) || '';
    el.textContent = [n[kind], n.other].filter(Boolean).join('\n');
    el.dataset.kind = kind; el.hidden = !el.textContent;
  },
  // kind 见上面；不传的一直留着；'ok' 是好消息（重新接上了、补存好了），切走再回来就不留了
  // 页面上看得到横幅，就不再弹提示条：同一句话说两遍，提示条还正好盖住最下面的字幕。在别的页面、或者工作台右栏关着时才弹，同一件事没解除之前只弹第一次
  error(m, kind) {
    const el = $('#l-err'), sess = State.live, k = /^(mic|link|tr|slow)$/.test(kind || '') ? kind : 'other';
    let again = false;
    if (sess) {
      const n = sess.notices = sess.notices || {};
      again = k !== 'other' && !!n[k]; n[k] = m;
      if (k === 'other') n.passing = kind === 'ok';
      this.banner();
    } else if (el) { el.hidden = false; el.textContent = m; }
    if (!again && (!el || !el.getClientRects().length)) toast(m, 7000);
  },
  // 给出麦克风和网络两种不同的提示。只检测持续近静音或过强，不根据音量猜测字词。
  signal(sess) {
    const el = $('#l-signal');
    if (!el || document.hidden) return;
    const q = Math.floor((sess.transcriber?.queue?.length || 0)/10);
    const msg = sess.lowSamples >= 120 ? '声音很小，请确认麦克风位置' :
      sess.hotSamples >= 20 ? '音量偏大，请降低输入音量' :
      q >= 2 ? `有约 ${q} 秒音频等待发送` : '';
    if (msg !== el.textContent) { el.textContent = msg; el.hidden = !msg; }
  },
  // 音量条：以前每 0.1 秒改一次 width（还带过渡），整节课页面都在重新排版。
  // 现在条本身铺满，用 scaleX 伸缩（只走合成，不排版）；变化不到 3% 就不写；窗口看不见时也不写
  level(r) {
    const sess = State.live;
    if (sess) {
      sess.lowSamples = r < 0.0003 ? (sess.lowSamples || 0) + 1 : 0;
      sess.hotSamples = r > 0.65 ? (sess.hotSamples || 0) + 1 : 0;
    }
    if (document.hidden) return;
    if (sess && (sess.levelFrame = !sess.levelFrame)) return;
    const el = $('#l-level'); if (!el || el.closest('[hidden]')) return;
    const v = Math.max(0, Math.min(1, (Number(r) || 0) * 4));
    if (el._lv === undefined) { el.style.width = '100%'; el.style.transformOrigin = 'left center'; el.style.transition = 'none'; el._lv = -1; }
    if (Math.abs(v - el._lv) < 0.03) return;
    el._lv = v; el.style.transform = 'scaleX(' + v.toFixed(3) + ')';
  },
  /* 10 分钟没听到声音：不自动停，问一句（学 Otter 的 NO_SPEECH，但决定权留给人） */
  quiet(mins) {
    const el = $('#l-quiet');
    // 「收不到声音，这段时间没有录到」还挂着：别再说「录音还在继续」，两句话对不上。收成一条，照实说没录到
    const out = !!State.live?.micOut || !!State.live?.notices?.mic;
    const why = out ? '这段时间没有录到声音。是不是下课了？也可能在通话，或者麦克风被静音了。' : '是不是下课了？也可能麦克风被静音了。录音还在继续。';
    // 笔记工作台里没有这条横幅（那里地方小）：用一条停留久一点的提示代替。以前在工作台里录音永远收不到这个提醒
    if (!el) toast(`已经 ${mins} 分钟没识别到声音。${why}要结束请点停止。`, 15000);
    else {
      const t = $('#l-quiet-t'), w = $('#l-quiet-w'); if (t) t.textContent = `已经 ${mins} 分钟没识别到声音`;
      if (w) w.textContent = why;
      el.dataset.kind = out ? 'mic' : '';
      el.hidden = false;
      this.banner();
    }
    try { if (typeof Notification !== 'undefined' && Notification.permission === 'granted') new Notification('听课本还在录音', { body: `${mins} 分钟没听到声音，是不是下课了？`, tag: 'tkb-quiet' }); } catch (e) {}
  },
};
document.addEventListener('visibilitychange', () => {
  $('#l-clock')?._syncClock?.();
  const box = $('#captions');
  if (!document.hidden && box?._live) liveUI.queue(box);
});
function capHTML(g) {
  // 只录英文时没有中文，别留一行空的「翻译中…」
  if (g.status === 'done' && !g.zh) return `<div class="ts">${fmtTime(g.t)}</div><div><div class="en">${esc(g.en)}</div></div>`;
  const zh = g.status === 'done' ? esc(g.zh) : g.status === 'streaming' ? esc(g.zh) + '<span class="caret"></span>' : g.zhDraft && g.status !== 'failed' ? `<span class="draft">${esc(g.zhDraft)}</span>` : g.status === 'failed' ? `<button type="button" class="failed" data-retry>还没翻 · 点这里重试</button>` : '<span class="wait">翻译中…</span>';
  return `<div class="ts" title="${esc(g.by ? '翻译：' + g.by : '')}">${fmtTime(g.t)}</div><div><div class="zh">${zh}</div><div class="en">${esc(g.en)}</div></div>`;
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !e.defaultPrevented && !e.isComposing && $('#modal').hidden) {
    $('#l-focus[aria-pressed="true"]')?.click();
  }
});
/* 上课页的版式（字幕占满一屏、专注字幕）靠 .app 上的两个类，不用 CSS 的 :has()：
   有 :has() 在，每秒改一次计时、每来一句字幕，浏览器都要把整页两千多句的样式重算一遍，越往后越卡。
   页面换掉时（切走、停止录音）由下面的观察器收回来 */
function liveLayout() {
  const c = view.closest('.app').classList;
  c.toggle('live-on', !!view.querySelector(':scope > .live-top'));
  c.toggle('live-focus', !!view.querySelector('#l-focus[aria-pressed="true"]'));
}
new MutationObserver(liveLayout).observe(view, { childList: true });
function renderLiveRunning() {
  const sess = State.live, s = Settings.load();
  view.innerHTML = `
    <div class="card live-top">
      <button class="recbtn on" id="l-stop" aria-label="停止录音"><svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"/></svg></button>
      <div class="live-state"><div class="clock" id="l-clock">0:00</div><div class="row"><span class="pill" id="l-status">连接中…</span><div class="level"><i id="l-level"></i></div></div></div>
      <div class="grow live-course"><strong>${esc(sess.course ? sess.course.name : '课堂录音')}</strong><div class="hint">${(sess.originalOnly ?? liveEnglishOnly()) ? '' : '<span id="l-progress"></span>'}<span class="live-mode">${(sess.originalOnly ?? liveEnglishOnly()) ? '' : '中文同传 · '}${sess.mode === 'VERBATIM' ? '逐字听写' : '整理听写'}${sess.mode === 'VERBATIM' && sess.vocab.length ? ` · ${Math.min(sess.vocab.length, 100)} 个关键词` : ''}</span></div></div>
      <div class="live-acts">
      <button class="btn" id="l-mark">${ICON.star}标记重点</button>
      <button class="btn" id="l-confused" title="记下这个位置。字幕下面会马上出刚才一两分钟的中文要点（要填 Claude 或 DeepSeek key），课后还能用中文重讲">${ICON.help}没听懂</button>
      <button class="btn" id="l-focus" aria-pressed="false" title="隐藏导航，按 Esc 退出">专注字幕</button>
      </div>
      ${captionMenu(sess)}
    </div>
    <div class="hint mic-signal" role="status" id="l-signal" hidden></div>
    <div class="banner" id="l-err" hidden></div>
    <button type="button" class="btn small l-retryall" id="l-retryall" hidden></button>
    <div class="banner quiet-banner" id="l-quiet" hidden>
      <div class="grow"><strong id="l-quiet-t">已经 10 分钟没识别到声音</strong><div class="hint" id="l-quiet-w">是不是下课了？也可能麦克风被静音了。录音还在继续。</div></div>
      <button class="btn small" id="l-quiet-cont">继续录</button>
      <button class="btn small primary" id="l-quiet-stop">结束录音</button>
    </div>
    <div class="card live-sheet" style="display:flex;flex-direction:column">
      <div class="captions" id="captions"></div>
      <div class="interim" id="interim"></div>
      <button class="btn small jump" id="l-jump" hidden>↓ 回到最新</button>
      <div class="catchup" id="l-catchup" hidden></div>
    </div>`;
  liveLayout();
  const box = $('#captions');
  const applyView = () => { box.style.setProperty('--cap', s.captionSize + 'px'); $('#interim').style.setProperty('--cap', s.captionSize + 'px'); if (box._live) liveUI.queue(box); };
  applyView();
  const focus = $('#l-focus');
  focus.onclick = () => {
    const on = focus.getAttribute('aria-pressed') !== 'true';
    focus.setAttribute('aria-pressed', String(on));
    focus.textContent = on ? '退出专注' : '专注字幕';
    liveLayout();
    // 保持当前回看位置。原先跟随老师时才对齐到最新一句。
    if (box._live?.follow) box.scrollTop = box.scrollHeight;
    window.scrollTo({top:0,behavior:'instant'});
  };
  $('#l-minus').onclick = () => { s.captionSize = Math.max(14, s.captionSize - 2); Settings.save({ captionSize: s.captionSize }); applyView(); };
  $('#l-plus').onclick = () => { s.captionSize = Math.min(40, s.captionSize + 2); Settings.save({ captionSize: s.captionSize }); applyView(); };
  $('#l-mark').onclick = e => flashMark(e.currentTarget, sess.mark(), '已记 ');
  $('#l-confused').onclick = () => {
    const t = sess.confused();   // 先照旧把位置记下来（不靠网络）
    // 再看要不要在字幕下面出一张「老师刚才在讲什么」的中文小卡片（catchup.js）。它出不出、成不成都不影响上面记位置
    let card = false;
    try { card = typeof CatchUp !== 'undefined' && CatchUp.after(sess, t) === true; } catch (e) {}
    if (!card) toast('记下了 ' + fmtTime(t) + '，课后在录音页点「用中文重讲」');   // 出了卡片就不弹提示条：提示条正好会盖住卡片，「记下了」写在卡片标题里
  };
  $('#l-quiet-cont').onclick = () => { $('#l-quiet').hidden = true; sess.quietWarned = false; sess.quietSnoozeUntil = Date.now() + 10 * 60000; liveUI.banner(); };
  $('#l-quiet-stop').onclick = () => { $('#l-quiet').hidden = true; $('#l-stop').click(); };
  liveUI.attach(box, sess);
  liveUI.status(sess.connectionStatus || 'connecting');
  try { if (typeof CatchUp !== 'undefined') CatchUp.mount(sess); } catch (e) {}
  const clock = $('#l-clock');
  let tick;
  clock._syncClock = () => {
    if (!clock.isConnected || State.live !== sess || document.hidden) { clearInterval(tick); tick = null; return; }
    const t = fmtTime(sess.elapsed());
    if (clock.textContent !== t) clock.textContent = t;
    liveUI.signal(sess);
    if (!tick) tick = setInterval(clock._syncClock,1000);
  };
  clock._syncClock();
  $('#l-stop').onclick = async () => {
    const btn = $('#l-stop'); btn.disabled = true; btn.classList.remove('on');
    liveUI.status('error'); $('#l-status').textContent = '正在收尾…';
    let rec = sess.record;
    try { rec = await sess.stop(); } catch (e) { sess.saveError = sess.saveError || e; }
    State.live = null; clearInterval(tick);
    // 录音期间同步被放慢了（最后那次存盘时还在录音，只排到很久以后）：停了就 2 秒后补一次，转写尽快上云
    if (typeof Sync !== 'undefined') try { Sync.schedule(2000); } catch (e) {} // 补同步出问题也不能挡住后面跳回放页
    renderSide();
    if (sess.saveError) toast('录音停了，但最后几句没能存进本机（' + (sess.saveError.message || sess.saveError) + '）。多半是存储空间满了。', 9000);
    unsavedAudio(sess);
    // 从工作台开始、在这一页停的：照样挂到那份笔记上（以前只改了 sessionId，没进 sessionIds，再录下一段时这一段就从笔记里掉了）
    if (sess.noteId) {
      try {
        const n = await DB.get('notes',sess.noteId);
        if (n) await linkSession(n,rec.id);
        else toast('原笔记已移除，录音可单独回看。');
      } catch (e) { toast('暂时无法关联原笔记，录音可单独回看。',5000); }
    }
    // 刚下课：回看页打开时自动整理一次课后速览（设置里可以关）
    try { if (typeof Brief !== 'undefined') Brief.want(rec.id); } catch (e) {}
    location.hash = 'session-' + rec.id;
  };
}

/* 停止录音时还有声音没存进本机（多半是存储空间满了）：它们还在内存里。明说，给一个「再试一次」，自己也每 10 秒再试。
   关掉这一页、或者用户选了不要，才真的没了；录音记录里已经记着缺口，回听时那里是静音，后面的时间不会乱 */
function unsavedAudio(sess) {
  const count = () => { try { return sess.unsavedAudio?.() || 0; } catch (e) { return 0; } };
  if (!count()) return;
  const span = n => n < 90 ? n + ' 秒' : Math.round(n / 60) + ' 分钟', part = id => $('#' + id);
  const leave = e => { e.preventDefault(); e.returnValue = '还有录音没存进本机，离开就没了'; };
  const free = () => { clearInterval(timer); window.removeEventListener('beforeunload', leave); if (part('ua-try')) modal.close(); };
  const again = async () => {
    let r; try { r = await sess.saveLeftAudio(); } catch (e) {}
    const left = count();
    if (!left) { free(); if (r !== null) toast('剩下的录音都存好了', 4000); return; }
    if (part('ua-n')) part('ua-n').textContent = span(left);
  };
  const timer = setInterval(again, 10000);
  window.addEventListener('beforeunload', leave);
  modal(`<h2>还有约 <span id="ua-n">${span(count())}</span>录音没存进这台设备</h2>
    <p>多半是存储空间满了，文字不受影响。<b>先别关这一页</b>：清出一点空间，再点「再试一次」（不点也会每 10 秒自己再试）。关掉这一页，这几段声音就没了，回听时那里是静音。</p>
    <p class="hint" id="ua-msg" role="status"></p>
    <div class="row" style="justify-content:flex-end"><button class="btn" id="ua-drop">不要了</button><button class="btn primary" id="ua-try">再试一次</button></div>`, box => {
    $('#ua-drop', box).onclick = free;
    $('#ua-try', box).onclick = async () => {
      const b = part('ua-try'), msg = part('ua-msg'); b.disabled = true; msg.textContent = '正在存…';
      await again();
      b.disabled = false; msg.textContent = '还是存不进去。再清出一些空间试试：比如删掉别的 App 或者旧录音。';
    };
  });
}

/* ---------- 课后补中文翻译 ----------
   只录英文的课（句子存成 done、没有中文）和上课时翻译失败的句子，都在回看页补。
   离开这页也接着翻（左下角任务托盘看得到）；同一段录音同时只跑一个；每批翻完就落库，
   随时能停，下次从没翻的地方接着来。 */
const SessionTr = (() => {
  const runs = new Map();   // 录音 id → { stop, done, total, ui, wake, at, promise }
  const tried = new Set();  // 这次打开 App 期间译文没被采用的句子（数字对不上 / 没翻出来）：下次排到最后，不挡着后面的
  const keyOf = g => (g.id || '') + '|' + g.t + '|' + g.en;
  const same = (a, b) => !!a && !!b && a.id === b.id && a.t === b.t && a.en === b.en;
  // 原文本来就是中文（导入的中文文稿、普通话 / 粤语课）：不用翻。一半以上是汉字才算，马来语、英文夹几个中文词的照常翻
  const isChinese = en => { const t = String(en || '').replace(/\s/g, ''); return !!t && (t.match(/[\u3400-\u9fff]/g) || []).length * 2 >= t.length; };
  const pending = g => {
    if (!g || g.gap || !String(g.en || '').trim()) return false;
    if (g.status !== 'done') return true;   // 上课时翻译失败 / 没翻完的，老样子都算
    return !String(g.zh || '').trim() && !isChinese(g.en);
  };
  // 先补「翻译失败 / 没翻完」的（页面上看着是坏的），再按顺序翻只有英文的；刚才试过、译文没被采用的排到最后
  const todoOf = segs => {
    const list = (segs || []).map((g, i) => ({ g, i })).filter(x => pending(x.g));
    const order = list.filter(x => x.g.status !== 'done').concat(list.filter(x => x.g.status === 'done'));
    return order.filter(x => !tried.has(keyOf(x.g))).concat(order.filter(x => tried.has(keyOf(x.g))));
  };
  const count = segs => (segs || []).filter(pending).length;
  const label = segs => {
    const list = (segs || []).filter(pending);
    if (!list.length) return '';
    if (list.every(g => tried.has(keyOf(g)))) return `再试 ${list.length} 句没翻出来的`;
    return list.every(g => g.status !== 'done') ? `补翻 ${list.length} 句` : '翻译成中文';
  };
  // 这段录音是不是正在（接着）录：录音那边会把内存里的句子整组写回库，这时往库里写中文会被它冲掉
  const recording = id => { try { return typeof State !== 'undefined' && !!(State.live && State.live.record && State.live.record.id === id); } catch (e) { return false; } };
  const mins = n => Math.max(1, Math.ceil(n / 6 * 8 / 60));
  const call = (run, name, arg) => { try { run.ui && run.ui[name] && run.ui[name](arg); } catch (e) {} };
  // 连不上（断网、请求超时、iPad 切到后台时在途的请求被系统掐掉）：不是这几句的问题，等一会儿自己再试，不整个停下
  const netErr = e => !!e && !e.invalidTranslation && (e.offline || (!e.status && (e.timeout || /^(TypeError|AbortError|TimeoutError)$/.test(e.name || ''))));
  // 等一会儿再试：页面在后台就先等回到前台，断网就先等联网（最多等 10 分钟），然后再歇一小会儿（默认 21 秒，等各家翻译服务的 20 秒冷却过去）。
  // 等的时候点「停止翻译」、或者回工作台接着录，照常马上停（run.wake）
  const waitNet = run => new Promise(done => {
    let tm = null, over = false;
    const doc = typeof document !== 'undefined' ? document : null, win = typeof window !== 'undefined' ? window : null;
    const blocked = () => !!(doc && doc.visibilityState === 'hidden') || (typeof navigator !== 'undefined' && navigator.onLine === false);
    const fin = () => {
      if (over) return; over = true;
      clearTimeout(tm);
      try { doc && doc.removeEventListener('visibilitychange', check); win && win.removeEventListener('online', check); } catch (e) {}
      run.wake = null; done();
    };
    function check() { clearTimeout(tm); tm = setTimeout(fin, blocked() ? 600000 : Math.min(21000, (Settings.load().translateGap || 6000) * 3.5)); }
    try { doc && doc.addEventListener('visibilitychange', check); win && win.addEventListener('online', check); } catch (e) {}
    run.wake = fin;
    check();
  });
  // seed = { rec, course }：回看页手上现成的记录，只用来列出要翻哪些句子（不用等读库，点下去当场就发第一批）；落库时一律以库里最新的为准
  async function work(id, run, seed) {
    let job = null, finished = false, gone = false, err = null, liveNow = false, bad = 0;
    try {
      const rec = seed && seed.rec && seed.rec.id === id ? seed.rec : await DB.get('sessions', id);
      if (!rec) { gone = true; return; }
      // 存一份快照：页面那边翻好一句会改自己手上的对象，这里核对用的必须是开始时的样子
      const todo = todoOf(rec.segments).map(x => ({ i: x.i, g: { id: x.g.id, t: x.g.t, en: x.g.en, status: x.g.status } }));
      run.total = todo.length;
      if (!todo.length) { finished = true; return; }
      const course = seed && seed.rec === rec ? seed.course : rec.courseId ? await DB.get('courses', rec.courseId) : null;
      if (typeof Jobs !== 'undefined') {
        job = Jobs.start('tr:' + id, '翻译转写');
        job.phase('正在把转写翻译成中文', .02, .98, { expectLen: todo.length, expectSec: todo.length / 6 * 8 });
        job.sub(`已翻 0 / ${todo.length} 句`);
      }
      for (let i = 0; i < todo.length && !run.stop; i += 6) {
        const batch = todo.slice(i, i + 6);
        const blockDeepSeek = Settings.load().blockClassDeepSeek === true;
        if (recording(id)) { liveNow = true; break; }
        let r = null;
        for (let netTries = 0; !r && !run.stop;) {
          try { r = await AI.translateBatch({ classroom:true, blockDeepSeek, signal: run.ctl ? run.ctl.signal : undefined, items: batch.map(({g}, j) => ({ id: 's' + j, en: g.en })), context: [], glossary: rec.glossary || {}, courseName: course?.name, vocab: [] }); }
          catch (e) {
            // 点了「停止翻译」/ 回工作台接着录：正在飞的这一批直接掐掉（不用等它回来），这不算出错
            if (run.stop) break;
            // 这一批的译文全都不合格（数字和原文对不上 / 没给对应的译文）：记下来，接着翻后面的，不整段停
            if (e && e.invalidTranslation) { r = { items: [] }; break; }
            // 连不上：同一批最多自己再试 3 次。以前断一下就整个停下，iPad 切到后台几乎必中，回来还得自己发现、再点一次。限流这些照旧停下
            if (!netErr(e) || ++netTries > 3) throw e;
            if (job) job.sub(`连不上翻译服务，${typeof document !== 'undefined' && document.visibilityState === 'hidden' ? '回到前台后' : '过一会儿'}自动接着翻（已翻 ${run.done} / ${todo.length} 句）`);
            await waitNet(run);
            if (job && !run.stop) job.sub(`已翻 ${run.done} / ${todo.length} 句`);
          }
        }
        if (!r) break;   // 等的时候 / 请求在飞的时候被叫停
        const by = new Map((r.items || []).map(it => [String(it.id).replace(/[<>]/g, ''), it]));
        const hit = [];
        batch.forEach(({g}, j) => { if (by.get('s' + j)?.zh?.trim()) tried.delete(keyOf(g)); else { tried.add(keyOf(g)); bad++; } });
        const saved = await DB.patch('sessions', id, cur => {
          hit.length = 0;
          if (recording(id)) { liveNow = true; return false; }
          batch.forEach(({g, i:k}, j) => {
            const it = by.get('s' + j);
            if (!it?.zh?.trim()) return;
            // 先按原来的位置核对；这期间用录音补转过（句子数变了）就按 id 找回这一句
            let actual = cur.segments?.[k];
            if (!same(actual, g)) actual = g.id ? (cur.segments || []).find(x => same(x, g)) : null;
            if (!actual || !pending(actual)) return;
            Object.assign(actual, { zh: it.zh.trim(), by: r.provider, important: actual.important || !!it.important, status: 'done' });
            hit.push(actual);
          });
          return hit.length > 0;
        });
        if (!saved) { gone = true; break; }   // 录音已经被删掉了，不写回去
        if (liveNow) break;                   // 这段录音又接着录了：停下，等下课再翻
        run.done += hit.length;
        if (job) job.len(Math.min(todo.length, i + batch.length)).sub(`已翻 ${run.done} / ${todo.length} 句`);
        call(run, 'batch', hit);
        if (i + 6 < todo.length && !run.stop) {
          await new Promise(r => { const tm = setTimeout(r, Settings.load().translateGap || 6000); run.wake = () => { clearTimeout(tm); r(); }; });
          run.wake = null;
        }
      }
      finished = !run.stop && !gone && !liveNow;
    } catch (e) { err = e; }
    finally {
      if (job) {
        // 中途停下的不拿来校准「预计要多久」
        if (!finished) { const j = job.get && job.get(); if (j) j.baseLen = 0; }
        job.done();
      }
      runs.delete(id);
      // 翻译期间云同步是一分钟一次（见 sync.js 的 schedule）：结束后两秒内把最后的结果传上去。带毫秒数 = 「同步一下」，不算新改动
      try { if (typeof Sync !== 'undefined' && run.total) Sync.schedule(2000); } catch (e) {}
      const left = run.total - run.done;
      // 连不上时浏览器给的是英文（Safari 是 Load failed）：换成人话
      const why = err && netErr(err) && !/[\u4e00-\u9fff]/.test(String(err.message || '')) ? '连不上翻译服务（网络断了，或者 iPad 切到后台了）' : String((err && err.message) || err).replace(/[。.\s]+$/, '');
      if (err) toast(`翻译停下来了：${why}。${run.done ? `已经翻好的 ${run.done} 句都留着，` : ''}稍后再点一次，从没翻的地方接着翻。`, 9000);
      else if (gone) { /* 录音没了，不用提示 */ }
      else if (liveNow) toast(`这段录音正在接着录，翻译先停下了${run.done ? `（已经翻好的 ${run.done} 句都留着）` : ''}。下课停止录音后，再点一次「翻译成中文」接着翻。`, 9000);
      else if (run.stop) { if (!run.quiet) toast(run.done ? `已停止，翻好的 ${run.done} 句都留着。想继续再点一次「翻译成中文」。` : '已停止翻译'); }
      else if (run.total && bad > 0) toast(`${run.done ? `翻好了 ${run.done} 句。` : ''}还有 ${Math.max(bad, left)} 句的译文和原文对不上（多半是数字不一致），没有采用，这几句先只留英文。过一会儿再点一次试试（换到另一家翻译服务常常就过了）。`, 10000);
      else if (run.total && left > 0) toast(`翻好了 ${run.done} 句，还有 ${left} 句这次没翻出来。再点一次接着翻。`, 7000);
      else if (run.total) toast(`翻好了 ${run.done} 句`);
      call(run, 'end');
    }
  }
  return {
    pending, count, label, mins, isChinese,
    running: id => runs.get(id) || null,
    // 有没有哪段录音正在翻（云同步据此放慢到一分钟一次：每翻完一批就整条上传一遍太费流量）
    busy: () => runs.size > 0,
    // 停下并等它停稳（接着录之前用：不等它停稳，录音那边一存就把刚翻的冲掉了）。quiet：不弹「已停止」
    // 正在飞的那一批直接掐掉，不等它回来：老师已经开讲了，不能让学生干等十几秒
    async halt(id, quiet) {
      const run = runs.get(id); if (!run) return false;
      run.stop = true; if (quiet) run.quiet = true; run.wake && run.wake();
      try { run.ctl && run.ctl.abort(); } catch (e) {}
      try { await run.promise; } catch (e) {}
      return true;
    },
    // ui = { batch(刚翻好的句子), end() }：回看页用来原地更新；页面重画后再 start 一次会换成新页面的
    start(id, ui, seed) {
      let run = runs.get(id);
      if (run) { run.ui = ui; return run; }
      run = { stop: false, done: 0, total: 0, ui, wake: null, at: Date.now(), promise: null, ctl: typeof AbortController !== 'undefined' ? new AbortController() : null };
      runs.set(id, run);
      run.promise = work(id, run, seed);
      return run;
    },
    watch(id, ui) { const run = runs.get(id); if (run) run.ui = ui; return run || null; },
    // 点了就停：正在飞的那一批掐掉（已经落库的都留着），不用停在「正在停…」等它回来
    stop(id) { const run = runs.get(id); if (run) { run.stop = true; run.wake && run.wake(); try { run.ctl && run.ctl.abort(); } catch (e) {} } },
  };
})();

/* 要用的功能还没填 key：弹一个小窗，一步跳到设置里填 key 的那一栏（只弹一句提示的话，还得自己去找设置在哪） */
function askForKey(title, text, cat = 'ai', go = '去设置填 key', later = '先不填') {
  modal(`<h2>${esc(title)}</h2><p style="margin:0">${esc(text)}</p>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>${esc(later)}</button><a class="btn primary" id="ak-go" href="#settings~${cat}" data-close>${esc(go)}</a></div>`);
}

/* 回看页点「优化笔记」时，这段录音还没挂在任何笔记上，会先建一份空笔记给弹窗用。
   弹窗被取消（不是点「开始生成」关掉的）就把这份空笔记删掉：以前每取消一次，课程里就多一份空的「课堂笔记」。
   只删确实还是空的（没有正文、补充笔记、手写，也没在生成、没在录音）；拿不准就留着 */
function dropNoteIfCancelled(noteId) {
  const wrap = $('#modal');
  if (!wrap || wrap.hidden || typeof MutationObserver === 'undefined') return;
  let last = '';
  const onClick = e => { last = e.target.closest && e.target.closest('#ar-go') ? 'go' : 'other'; };
  const onKey = e => { if (e.key === 'Escape') last = 'esc'; };
  const stop = () => { mo.disconnect(); wrap.removeEventListener('click', onClick, true); wrap.removeEventListener('keydown', onKey, true); };
  const mo = new MutationObserver(() => {
    if (!wrap.hidden) return;
    if (last === 'go') { stop(); return; }   // 点「开始生成」关掉的：笔记要留着
    setTimeout(async () => {
      if (!wrap.hidden) return;              // 又弹出了窗口（去关联录音 → 回到生成窗口）：接着等
      stop();
      try {
        if (State.gens.has(noteId) || State.live?.noteId === noteId) return;
        const cur = await DB.get('notes', noteId);
        if (!cur || String(cur.markdown || '').trim() || String(cur.extraNotes || cur.extra || '').trim() || cur.status === 'generating' || Board.hasInk(cur)) return;
        await DB.del('notes', noteId);
      } catch (e) { /* 删不掉就留着，不影响别的 */ }
    }, 600);
  });
  mo.observe(wrap, { attributes: true, attributeFilter: ['hidden'] });
  wrap.addEventListener('click', onClick, true); wrap.addEventListener('keydown', onKey, true);
}

/* ---------- 2.9.0 改一处、学一处 ----------
   在回看页「修改转写」里把听错的词改对以后，问一句「以后这门课都这样改吗」。
   点「记住」= 往这门课的听写纠错规则（course.speechRules，和课程设置里手填的是同一份）里加一条，下次录音由 live.js 的 speechCorrector 套用；
   之后还可以「套用到以前的录音」：先预览、确认后才改，只改英文原文，改之前的原文留在每句的 raw 里，
   每段录音上记一笔 fixLog（哪次、哪几句、改前改后），所以刷新页面、换一台设备以后都还能「撤回这次套用」。
   哪几处会被改，一律交给真正录音时用的 speechCorrector 来判断，这里不另写一套匹配。 */
const FixLearn = (() => {
  const MAX_RULES = 50, MAX_LEN = 80, MAX_WORDS = 4;   // 前两个要和 live.js 的 speechCorrector、课程设置里的上限一致（tools/check_learnfix.cjs 会核对）
  const KEEP_LOG = 12;                                 // 每段录音最多留最近 12 次批量修改的记录（更早的不能再一键撤回，原文仍在 raw 里）
  const MARK = '\u0001';
  // 太常见的词：单独拿来当「误听」会把别的句子里本来对的话也改掉（例如把 a 一律改成 the），所以不学
  const COMMON = new Set((`a an the this that these those there here it its it's i i'm you your we our us they them their he him his she her me my mine
    is are was were be been being am do does did done doing have has had having will would shall should can could may might must
    not no nor yes so too very just only also even still yet then than now
    and or but if because as while when where what which who whom whose why how
    of in on at by for with about against between into through during before after above below to from up down out off over under again once
    all any both each few more most other some such own same
    one two three four five six seven eight nine ten first second last next new old good bad big small long little much many
    get got go goes going went gone make made take took come came see saw know knew think thought say said says tell told want use used using
    find give gave work call try ask need feel become leave put mean keep let begin seem help talk turn start show hear play run move like live
    believe hold bring happen write sit stand lose pay meet look looks looking
    thing things time times way ways day days year years people man men woman women lot lots kind sort bit part case point number
    okay ok right well yeah yep oh um uh hmm
    don't doesn't didn't isn't aren't wasn't weren't can't couldn't won't wouldn't shouldn't i've you've we've they've i'll you'll we'll they'll
    he's she's that's there's what's let's we're you're they're
    about above across actually almost alone along already although always among another answer anyone anybody anything anyway around asked
    away back became behind best better beyond bring brought build built buy came cannot carry cause certain change check child children
    city class clear close cold common complete consider country course cover cut data date deal decide different door draw early earth
    east easy either else end enough ever every everyone everybody everything everyday example fact fall family far fast father feet fell
    felt field final fine fire follow food foot force form found free friend front full general girl given great green ground group grow
    half hand hard head heard heart here high himself herself home hope hour house however human hundred idea important inside instead
    itself kept known land large late later lead learn least left less letter life light line list lost love low main mark matter maybe
    might mile mind miss money month morning mother name near never night none north note nothing notice often open order others outside
    page paper past pattern perhaps person picture piece place plan plant possible power probably problem question quite rather reach read
    ready real really reason red remember rest result river road room round rule school sea seen sentence several short side simple since
    sing six size slow someone somebody something sometimes sometime soon sound south space special spell state stay step stood stop story
    street strong study sun sure table teach thank themselves though thousand today tonight tomorrow together top toward towards town tree
    true understand unit until upon usually voice wait walk warm watch water week weak whether white whole hole wide wife wind wish within
    without word world wrong young sat set add sum due net fee sale sell rate into onto ahead apart nobody anymore whatever whenever wherever
    altogether buy won son ate led per law`).split(/\s+/));
  const WORD = /^\p{Script=Latin}+(?:['’-]\p{Script=Latin}+)*$/u;                      // 字母组成的词，中间可以有撇号、连字符
  const TRIM = /^[\s.,;:!?…"“”‘’'()[\]{}，。；：！？、]+|[\s.,;:!?…"“”‘’'()[\]{}，。；：！？、]+$/g;   // 一段话两头的标点、引号、括号
  const toks = t => String(t || '').trim().split(/\s+/).filter(Boolean);
  const keyOf = w => w.toLowerCase().replace(/’/g, "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');   // 比较用：不看大小写和两头的标点
  const squash = t => String(t).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  // 比较用：不看大小写和标点，但词和词之间的空格算数（连字符当空格：right of use 和 right-of-use 是同一个写法）
  const flat = t => String(t).toLowerCase().replace(/[-‐‑–—]+/g, ' ').replace(/[^\p{L}\p{N}\s]+/gu, '').replace(/\s+/g, ' ').trim();
  const plain = w => w.toLowerCase().replace(/’/g, "'");
  const ready = () => typeof speechCorrector === 'function';
  const fixer = rule => ready() ? speechCorrector([{ from: rule.from, to: rule.to }]) : t => t;
  const swap = (text, rule) => fixer(rule)(String(text || ''));
  // 同一个词的单复数、时态变化（cost / costs / costing）不是听错
  const stem = w => { w = plain(w).replace(/'s$/, ''); const cut = w.replace(/ies$/, 'y').replace(/(?:ing|ed|es|s)$/, ''); return (cut.length >= 3 ? cut : w).replace(/e$/, ''); };
  const inflected = (a, b) => {
    a = plain(a); b = plain(b);
    if (stem(a) === stem(b)) return true;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    return short.length >= 3 && long.startsWith(short) && ['s', 'es', 'd', 'ed', 'ing', "'s", 'ly', 'r', 'er'].includes(long.slice(short.length));
  };

  /* 这一条能不能学成规则。能学返回 ''，不能学返回原因：
     empty 一边是空的 / long 太长或超过 4 个词 / letters 改前那段不是纯字母的词或词组（或改后的写法存不进规则）/
     same 只差大小写、标点、连字符 / common 改前那段全是常见词或一两个字母的词，或者是单独一个不超过 4 个字母的短词（buy、hour、form 这类：
     记成规则以后每节课里本来对的也会被改掉，这种要学就去课程设置里手填）/ inflect 只是单复数、时态变化 /
     听写把一个术语拆成两个词（good will → goodwill、in come → income）是课堂上最常见的错：字母一个没变、只是并成了一个词的照样能学，
     只要并出来的不是平常话里的词（may be → maybe、in to → into 这类两种写法都对，不学）。
     loop 改后的写法里又含有改前的写法（套用两遍会越改越长） */
  function judge(from, to) {
    from = String(from || ''); to = String(to || '');
    if (!from || !to) return 'empty';
    if (from.length > MAX_LEN || to.length > MAX_LEN) return 'long';
    const fw = from.split(' '), tw = to.split(' ');
    if (fw.length > MAX_WORDS || tw.length > MAX_WORDS) return 'long';
    if (!fw.every(w => WORD.test(w))) return 'letters';
    if (!/[\p{L}\p{N}]/u.test(to) || /[\n\r→]/.test(to) || to.includes('->')) return 'letters';   // 课程设置里一行一条、用箭头分隔：带箭头或换行的存进去会读不回来
    if (flat(from) === flat(to)) return 'same';
    const letters = squash(from);
    if (letters === squash(to) && fw.length > tw.length) {   // 几个词并成了一个（或更少的几个）
      if (letters.length < 5 || tw.some(w => COMMON.has(plain(w)))) return 'common';
    } else {
      if (fw.every(w => w.length <= 2 || COMMON.has(plain(w)))) return 'common';
      // 单独一个短词（buy、hour、form、sea…）几乎都是平常话里的词，词表列不全，所以按长度一刀切；
      // 一个元音都没有的（jst、cpd）不是英文单词，只会是把缩写听错了，照样能学
      if (fw.length === 1 && letters.length <= 4 && /[aeiouy]/.test(letters)) return 'common';
    }
    if (fw.length === 1 && tw.length === 1 && inflected(fw[0], tw[0])) return 'inflect';
    if (swap(to, { from, to }) !== to) return 'loop';
    return '';
  }

  // 两句话按词对齐，找出被换掉的几小段：a[a0..a1) 换成了 b[b0..b1)
  function hunks(a, b) {
    let s = 0;
    while (s < a.length && s < b.length && a[s] === b[s]) s++;
    let ea = a.length, eb = b.length;
    while (ea > s && eb > s && a[ea - 1] === b[eb - 1]) { ea--; eb--; }
    const n = ea - s, m = eb - s;
    if (!n && !m) return [];
    if (!n || !m || n * m > 40000) return [{ a0: s, a1: ea, b0: s, b1: eb }];
    const W = m + 1, dp = new Uint16Array((n + 1) * W);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      dp[i * W + j] = a[s + i] === b[s + j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    }
    const out = [];
    let i = 0, j = 0, cur = null;
    const shut = () => { if (cur) { cur.a1 = s + i; cur.b1 = s + j; out.push(cur); cur = null; } };
    while (i < n || j < m) {
      if (i < n && j < m && a[s + i] === b[s + j]) { shut(); i++; j++; continue; }
      if (!cur) cur = { a0: s + i, a1: s + i, b0: s + j, b1: s + j };
      if (j >= m || (i < n && dp[(i + 1) * W + j] >= dp[i * W + j + 1])) i++; else j++;
    }
    shut();
    return out;
  }

  // 一句话改前改后 → 可以学的「错的 → 对的」。整句重写、只加词 / 只删词、只改标点大小写的都不算
  function pairsOf(before, after) {
    const A = toks(before), B = toks(after);
    if (!A.length || !B.length) return [];
    const hs = hunks(A.map(keyOf), B.map(keyOf));
    const changed = hs.reduce((n, h) => n + (h.a1 - h.a0), 0);
    if (hs.length > 3 || (A.length >= 6 && changed * 2 > A.length)) return [];   // 改了一大半：是重写，不是纠错
    const out = [];
    for (const h of hs) {
      if (h.a1 === h.a0 || h.b1 === h.b0 || h.a1 - h.a0 > MAX_WORDS || h.b1 - h.b0 > MAX_WORDS) continue;
      const rawFrom = A.slice(h.a0, h.a1).join(' ').replace(TRIM, '');
      let to = B.slice(h.b0, h.b1).join(' ').replace(TRIM, '');
      // 句子开头那个词的大写是因为在句首：规则里记成小写，不然以后句子中间也会冒出大写（全大写的缩写 GST、IFRS 不动）
      const atStart = h.a0 === 0 || /[.!?。！？]["”’)]*$/.test(A[h.a0 - 1]);
      if (atStart && /^\p{Lu}/u.test(rawFrom) && /^\p{Lu}\p{Ll}+(?:$|[\s-])/u.test(to)) to = to[0].toLowerCase() + to.slice(1);
      const from = rawFrom.toLowerCase();
      if (!judge(from, to)) out.push({ from, to });
    }
    return out;
  }

  // 一次保存里改过的所有句子 → 去重后的建议（同一个「错的」只留出现次数最多的那个写法），最多 max 条
  function suggest(changes, max = 6) {
    const byFrom = new Map();
    for (const c of Array.isArray(changes) ? changes : []) {
      const seen = new Set();
      for (const p of pairsOf(c && c.before, c && c.after)) {
        if (seen.has(p.from + MARK + p.to)) continue;
        seen.add(p.from + MARK + p.to);
        const tos = byFrom.get(p.from) || new Map();
        tos.set(p.to, (tos.get(p.to) || 0) + 1);
        byFrom.set(p.from, tos);
      }
    }
    const out = [];
    for (const [from, tos] of byFrom) {
      let best = null;
      for (const [to, n] of tos) if (!best || n > best.n) best = { from, to, n };
      out.push(best);
    }
    return out.slice(0, max);
  }

  /* ----- 规则：格式和课程设置里手填的完全一样（{ from, to }），同一个「错的」只留一条 ----- */
  const sameFrom = (r, from) => String(r && r.from || '').trim().toLowerCase() === String(from).toLowerCase();
  // 直接改传进来的课程对象（在 DB.patch 里用）。status：added 加上了 / same 早就有 / clash 已有同一个「错的」但写法不同 / replaced 换成了新的 / full 到上限了
  function addRule(course, from, to, replace) {
    const rules = Array.isArray(course.speechRules) ? course.speechRules : [];
    const k = rules.findIndex(r => sameFrom(r, from));
    if (k >= 0) {
      const prev = String(rules[k].to || '');
      if (prev.trim() === to) return { status: 'same', changed: false };
      if (!replace) return { status: 'clash', prev, changed: false };
      rules[k] = { from, to };
      course.speechRules = rules;
      return { status: 'replaced', prev, changed: true };
    }
    if (rules.length >= MAX_RULES) return { status: 'full', changed: false };
    course.speechRules = rules.concat([{ from, to }]);
    return { status: 'added', changed: true };
  }
  // 撤回刚才记的那一条：规则还是我们写的样子才动；当时是「换成新的」就换回原来的写法
  function dropRule(course, from, to, prev) {
    const rules = Array.isArray(course.speechRules) ? course.speechRules : [];
    const k = rules.findIndex(r => sameFrom(r, from));
    if (k < 0 || String(rules[k].to || '').trim() !== to) return false;
    if (prev) rules[k] = { from, to: prev }; else rules.splice(k, 1);
    course.speechRules = rules;
    return true;
  }

  /* ----- 套用到已有的录音 ----- */
  // 把一句话按「会被改的地方」切开：返回 { bits, hits }，bits 比 hits 多一段，hits 是原文里被换掉的那几小段
  function pieces(text, rule) {
    text = String(text || '');
    if (!ready() || !text || text.includes(MARK)) return { bits: [text], hits: [] };
    const from = String(rule.from || '').trim();
    const bits = swap(text, { from, to: MARK }).split(MARK), hits = [];
    let pos = 0;
    for (let i = 0; i < bits.length - 1; i++) { pos += bits[i].length; hits.push(text.slice(pos, pos + from.length)); pos += from.length; }
    return { bits, hits };
  }
  const usable = g => !!g && !g.gap && typeof g.en === 'string' && !!g.en;   // 断网空档的占位句不碰
  /* 一句话套上规则以后的样子：{ after, n: 改了几处, tos: 每一处换上去的写法 }；不用改返回 null。
     规则里「对的」是小写开头（句首的大写不带进规则）、而被换掉的那段在句首而且原来是大写开头时，换上去的也大写开头，
     不然「A cruel basis records…」会变成小写开头的「accrual basis records…」，看着像又被改坏了。句子中间的照规则原样写。
     只在套用到已有录音这一步这样做；录音时的 speechCorrector 不动。
     例外：「对的」头一个词本来就是小写开头、后面带大写的专有写法（iPhone、eBay、mRNA、pH），在句首也照原样写，不改成 IPhone。 */
  function rewrite(text, rule) {
    const after = swap(text, rule);
    if (after === text) return null;
    const { bits, hits } = pieces(text, rule), to = String(rule.to || '');
    const plain = /^\p{Ll}/u.test(to) && !/\p{Lu}/u.test(to.split(/\s/)[0]);   // 头一个词是普通的小写词，句首才跟着大写
    if (!hits.length || bits.join(to) !== after) return { after, n: Math.max(1, hits.length), tos: null };
    let before = '';
    const tos = hits.map((h, i) => {
      before += bits[i];
      const atStart = /(?:^|[.!?。！？…]["”’)\]]*\s)\s*["“‘(\[]*$/.test(before);
      before += h;
      return atStart && plain && /^\p{Lu}/u.test(h) ? to[0].toUpperCase() + to.slice(1) : to;
    });
    return { after: bits.map((b, i) => b + (i < tos.length ? tos[i] : '')).join(''), n: hits.length, tos };
  }
  // 这段录音里会改哪几句（只看，不改）
  function scanSession(s, rule) {
    const segs = [];
    let count = 0;
    (s && Array.isArray(s.segments) ? s.segments : []).forEach((g, i) => {
      if (!usable(g)) return;
      const r = rewrite(g.en, rule);
      if (!r) return;
      count += r.n;
      segs.push({ i, t: g.t, before: g.en, after: r.after, n: r.n, tos: r.tos });
    });
    return { count, segs };
  }
  const logOf = s => (s && Array.isArray(s.fixLog) ? s.fixLog : []).filter(e => e && e.id && Array.isArray(e.items) && e.items.length);
  // 真的改（在 DB.patch 里用，直接改传进来的录音记录）。返回改了几处
  function applySession(cur, rule, batch, at) {
    const found = scanSession(cur, rule);
    if (!found.count) return 0;
    const items = [];
    for (const x of found.segs) {
      const g = cur.segments[x.i];
      const item = { k: g.id || '', t: g.t, was: g.en, now: x.after };
      if (x.n > 1) item.n = x.n;   // 这一句里不止一处
      // 原文留在 raw 里（和录音时纠错、翻译模型改词用的是同一个字段）；raw 里已经有更早的原文就不覆盖
      if (g.raw == null || g.raw === '') { g.raw = g.en; item.raw = 1; }
      g.en = x.after;
      items.push(item);
    }
    cur.fixLog = logOf(cur).concat([{ id: batch, at, from: rule.from, to: rule.to, n: found.count, items }]).slice(-KEEP_LOG);
    return found.count;
  }
  // 撤回某一次套用：只把「还是我们改成的样子」的句子改回去；之后又手动改过的不动。返回 { back, kept }（都按「处」算），没有这一次的记录返回 null
  function undoSession(cur, batch) {
    const log = logOf(cur), entry = log.find(e => e.id === batch);
    if (!entry) return null;
    let back = 0, kept = 0;
    const segs = Array.isArray(cur.segments) ? cur.segments : [];
    for (const it of entry.items) {
      const g = segs.find(x => x && (x.id || '') === it.k && x.t === it.t);
      const n = Number(it.n) || 1;
      if (!g || g.en !== it.now) { kept += n; continue; }
      g.en = it.was;
      if (it.raw && g.raw === it.was) delete g.raw;
      back += n;
    }
    const rest = log.filter(e => e.id !== batch);
    if (rest.length) cur.fixLog = rest; else delete cur.fixLog;
    return { back, kept };
  }

  // 现在不能动这段录音的原因（正在录 / 正在翻译 / 正在补转），能动返回 ''
  function skipWhy(sid) {
    try { if (State.live && State.live.record && State.live.record.id === sid) return '正在录音'; } catch (e) {}
    try { if (typeof SessionTr !== 'undefined' && SessionTr.running(sid)) return '正在翻译成中文'; } catch (e) {}
    try { if (typeof Retranscribe !== 'undefined' && Retranscribe.busy(sid)) return '正在用录音补转'; } catch (e) {}
    return '';
  }
  const byTime = (a, b) => (b.startedAt || 0) - (a.startedAt || 0);

  async function remember(courseId, from, to, replace) {
    let res = null;
    const saved = await DB.patch('courses', courseId, cur => { res = addRule(cur, from, to, replace); if (!res.changed) return false; });
    if (!saved) return { status: 'gone' };
    res.rules = saved.speechRules || [];
    return res;
  }
  async function forget(courseId, from, to, prev) {
    let ok = false;
    const saved = await DB.patch('courses', courseId, cur => { ok = dropRule(cur, from, to, prev); if (!ok) return false; });
    return { ok, rules: saved ? saved.speechRules || [] : null };
  }
  // 这门课的录音，不算云同步留下的「（冲突副本）」：内容和原来那段差不多，算进去同一处会数两遍；副本是留底，套用规则时也不去改它。
  // 和首页、翻原话用同一个判断（Todos.isCopy）。撤回不走这里：副本里要是带着以前批量改的记录，照样能一起撤回
  const isCopy = s => typeof Todos !== 'undefined' && !!Todos.isCopy && Todos.isCopy(s);
  const ofCourse = async courseId => (await DB.byIndex('sessions', 'courseId', courseId)).filter(s => !isCopy(s));
  // 问「要不要记住」之前先数一下：这门课现有的录音里，这些「错的」还各有多少处没改（记成规则以后，录音时这些写法都会被改）。只数，不改
  async function countLeft(rules, courseId) {
    const list = await ofCourse(courseId);
    return rules.map(rule => {
      let places = 0, sessions = 0;
      for (const s of list) { const n = scanSession(s, rule).count; if (n) { places += n; sessions++; } }
      return { places, sessions };
    });
  }
  /* 这门课所有录音里的批量修改记录，按「哪一次」合起来：[{ id, at, from, to, places, sessions: [{ id, title, n }] }]，新的在前。
     回看页用：当前这段自己一处都没被改到时，也得找得到「撤回」。读一遍这门课的录音要一点时间，所以记着；录音一有改动就作废重读。 */
  const courseLogs = new Map();
  try { if (typeof DB.onChange === 'function') DB.onChange(store => { if (!store || store === 'sessions') courseLogs.clear(); }); } catch (e) {}
  function courseLog(courseId) {
    if (!courseId) return Promise.resolve([]);
    if (!courseLogs.has(courseId)) {
      const p = DB.byIndex('sessions', 'courseId', courseId).then(list => {
        const by = new Map();
        for (const s of list) for (const e of logOf(s)) {
          const b = by.get(e.id) || { id: e.id, at: e.at, from: e.from, to: e.to, places: 0, sessions: [] };
          const n = Number(e.n) || e.items.length;
          b.places += n; b.sessions.push({ id: s.id, title: s.title || '', n });
          by.set(e.id, b);
        }
        return Array.from(by.values()).sort((a, b) => (b.at || 0) - (a.at || 0));
      });
      courseLogs.set(courseId, p);
      p.catch(() => { if (courseLogs.get(courseId) === p) courseLogs.delete(courseId); });
    }
    return courseLogs.get(courseId);
  }
  // 预览：这门课哪几段录音会改、各几处
  async function scanAll(rule, courseId) {
    const list = (await ofCourse(courseId)).sort(byTime);
    const out = { total: 0, sessions: [], skipped: [] };
    for (const s of list) {
      const found = scanSession(s, rule);
      if (!found.count) continue;
      const why = skipWhy(s.id);
      if (why) { out.skipped.push({ title: s.title || '', why }); continue; }
      out.total += found.count;
      out.sessions.push({ id: s.id, title: s.title || '', startedAt: s.startedAt, count: found.count, segs: found.segs });
    }
    return out;
  }
  // 确认后真的改。一段一段写，每段各自带着这一次的记录：中途哪段没写成，已经写的照样能撤回
  async function applyAll(rule, courseId) {
    const batch = DB.uid('fx_'), at = Date.now();
    const list = (await ofCourse(courseId)).sort(byTime);
    const out = { batch, sessions: 0, places: 0, ids: [], list: [], skipped: [], failed: [] };
    for (const s of list) {
      if (!scanSession(s, rule).count) continue;
      const why = skipWhy(s.id);
      if (why) { out.skipped.push({ title: s.title || '', why }); continue; }
      try {
        let n = 0;
        const saved = await DB.patch('sessions', s.id, cur => { n = skipWhy(cur.id) ? 0 : applySession(cur, rule, batch, at); if (!n) return false; });
        if (saved && n) { out.sessions++; out.places += n; out.ids.push(s.id); out.list.push({ id: s.id, title: saved.title || '', n }); }
      } catch (e) { out.failed.push({ title: s.title || '', why: e && e.message || String(e) }); }
    }
    courseLogs.delete(courseId);
    return out;
  }
  // 撤回这一次套用：这门课里带着这次记录的录音都改回去（sid：从哪段录音的页面点的，它不在这门课里时也算上）
  async function undoAll(batch, courseId, sid) {
    const list = courseId ? await DB.byIndex('sessions', 'courseId', courseId) : [];
    if (sid && !list.some(x => x.id === sid)) { const one = await DB.get('sessions', sid); if (one) list.push(one); }
    const out = { sessions: 0, back: 0, kept: 0, skipped: [], failed: [] };
    for (const s of list) {
      if (!logOf(s).some(e => e.id === batch)) continue;
      const why = skipWhy(s.id);
      if (why) { out.skipped.push({ title: s.title || '', why }); continue; }
      try {
        let r = null;
        const saved = await DB.patch('sessions', s.id, cur => { r = skipWhy(cur.id) ? null : undoSession(cur, batch); if (!r) return false; });
        if (saved && r) { out.sessions++; out.back += r.back; out.kept += r.kept; }
      } catch (e) { out.failed.push({ title: s.title || '', why: e && e.message || String(e) }); }
    }
    courseLogs.clear();
    return out;
  }

  /* ----- 回看页上的那张卡片 ----- */
  let st = null;      // { sid, items }：这次保存问出来的几条。只在这次打开期间有；撤回入口靠录音记录上的 fixLog，刷新后还在
  let ui = null;      // { host, ctx }：现在画在哪
  let working = 0;
  const q = t => `「${esc(t)}」`;
  const names = list => list.map(x => `「${x.title || '没有标题的录音'}」${x.why}`).join('、');

  // 保存修改后调用：changes = [{ before, after }]（英文原文改前改后）。返回这次问了几条
  function offer(sid, changes) {
    if (!ready()) return 0;
    let fresh = [];
    try { fresh = suggest(changes); } catch (e) { fresh = []; }
    if (!fresh.length) return 0;
    const old = st && st.sid === sid ? st.items.filter(x => x.step === 'kept' && !fresh.some(f => f.from === x.from)) : [];
    st = { sid, items: fresh.map(f => ({ from: f.from, to: f.to, n: f.n, step: 'ask' })).concat(old) };
    return fresh.length;
  }
  const busy = sid => working > 0 && !!st && st.sid === sid;

  function placeHTML(x, rule) {
    const { bits, hits } = pieces(x.before, rule);
    if (!hits.length) return `<del>${esc(x.before)}</del> <ins>${esc(x.after)}</ins>`;
    const short = (t, where) => t.length <= 70 ? t : where === 'head' ? '…' + t.slice(-60) : where === 'tail' ? t.slice(0, 60) + '…' : t.slice(0, 30) + ' … ' + t.slice(-30);
    return bits.map((b, i) => esc(short(b, i === 0 ? 'head' : i === bits.length - 1 ? 'tail' : 'mid')) + (i < hits.length ? `<del>${esc(hits[i])}</del><ins>${esc(x.tos && x.tos[i] != null ? x.tos[i] : rule.to)}</ins>` : '')).join('');
  }
  function previewHTML(it, k) {
    const sc = it.scan;
    const skipped = sc.skipped.length ? `<p class="hint">${esc(names(sc.skipped))}，这次先跳过。</p>` : '';
    if (!sc.total) return `<div class="learn-preview"><p>这门课现有的录音里没有找到 ${q(it.from)}，不用改。</p>${skipped}<div class="learn-acts"><button class="btn small" data-lf="unscan" data-k="${k}">知道了</button></div></div>`;
    const openAll = sc.total <= 8;
    return `<div class="learn-preview">
      <p>这门课的录音里找到 <b>${sc.total}</b> 处 ${q(it.from)}，在 ${sc.sessions.length} 段录音里。确认后改成 ${q(it.to)}：</p>
      ${sc.sessions.map((s, n) => `<details class="learn-sess"${openAll || n === 0 ? ' open' : ''}><summary>${esc(fmtDate(s.startedAt))} · ${esc(s.title || '没有标题的录音')} · ${s.count} 处</summary>
        ${s.segs.slice(0, 20).map(x => `<div class="learn-place"><span class="learn-t">${fmtTime(x.t || 0)}</span><span class="learn-line">${placeHTML(x, it)}</span></div>`).join('')}
        ${s.segs.length > 20 ? `<div class="hint">这段录音还有 ${s.segs.length - 20} 句，改法一样，没有全列出来。</div>` : ''}</details>`).join('')}
      <p class="hint">只改英文原文，中文翻译不会跟着变（想改中文，到那段录音里点「修改转写」）。改之前的原文都留着，改完随时可以点「撤回这次套用」。</p>${skipped}
      <div class="learn-acts"><button class="btn small primary" data-lf="apply" data-k="${k}">确认修改这 ${sc.total} 处</button><button class="btn small" data-lf="unscan" data-k="${k}">先不改</button></div></div>`;
  }
  function rowHTML(it, k, course) {
    const spin = it.busy ? '<span class="spin" aria-hidden="true"></span>' : '';
    const note = it.note ? `<p class="learn-note${it.bad ? ' bad' : ''}">${esc(it.note)}</p>` : '';
    const pair = `<del>${esc(it.from)}</del> 改成 <ins>${esc(it.to)}</ins>`;
    if (it.step === 'ask') {
      if (it.full) return `<div class="learn-row"><div class="learn-q">这门课的听写纠错已经有 ${MAX_RULES} 条，到上限了，${q(it.from + ' → ' + it.to)} 这条没记上。先去这门课右上角「⋯」→「课程设置」→「听写纠错」删掉几条不用的，再回来点「再试一次」。${note}</div>
        <div class="learn-acts">${spin}<a class="btn small" href="#course-${esc(course.id)}">去这门课</a><button class="btn small primary" data-lf="keep" data-k="${k}">再试一次</button><button class="btn small" data-lf="skip" data-k="${k}">不用了</button></div></div>`;
      if (it.clash) return `<div class="learn-row"><div class="learn-q">这门课已经记过把 <del>${esc(it.from)}</del> 改成 <ins>${esc(it.clash)}</ins>。要换成 <ins>${esc(it.to)}</ins> 吗？${note}</div>
        <div class="learn-acts">${spin}<button class="btn small primary" data-lf="swap" data-k="${k}">换成新的</button><button class="btn small" data-lf="skip" data-k="${k}">保留原来的</button></div></div>`;
      // 这门课别的句子里还留着同样的写法：记成规则以后录音时都会被改，先说清楚（那些地方要是本来就对，就不该记）
      const left = it.left && it.left.places ? `<p class="learn-note learn-warn">注意：这门课的录音里还有 ${it.left.places} 处 ${q(it.from)}（在 ${it.left.sessions} 段录音里）没改过。记住以后，录音时听到的 ${q(it.from)} 都会写成 ${q(it.to)}；要是那些地方本来就是对的，点「不用」。</p>` : '';
      return `<div class="learn-row"><div class="learn-q">以后这门课都把 ${pair} 吗？${it.n > 1 ? `<span class="hint">（这次有 ${it.n} 句这样改）</span>` : ''}${left}${note}</div>
        <div class="learn-acts">${spin}<button class="btn small primary" data-lf="keep" data-k="${k}">记住</button><button class="btn small" data-lf="skip" data-k="${k}">不用</button></div></div>`;
    }
    const head = it.added ? `记住了：以后这门课录音时，听到 <del>${esc(it.from)}</del> 会自动写成 <ins>${esc(it.to)}</ins>。` : `这门课已经记过把 ${pair}，以后录音时会自动改。`;
    // 已经套用过的：每一次一句说明，各有各的「撤回」（一般只有一次；有录音被跳过、后来又补套用时才会有第二次）
    const dones = it.done || [], many = dones.length > 1, last = dones[dones.length - 1];
    // 改了哪几段要写出来、能点过去：当前这一段自己没被改到时，以后只有在那几段的页面上才看得到改了什么
    const where = d => (d.list && d.list.length ? `（${d.list.map(x => `<a href="#session-${esc(x.id)}">${esc(x.title || '没有标题的录音')}</a> ${x.n} 处`).join('、')}）` : '');
    const doneHTML = dones.map((d, i) => `<p class="learn-note">${many ? `第 ${i + 1} 次：` : ''}${d.places ? `已经改好：${d.sessions} 段录音、${d.places} 处${where(d)}。中文翻译没有跟着变，想改中文到那段录音里点「修改转写」。以后想撤回：打开这门课任何一段录音，转写上方有一行「…批量改的 · 可以撤回」。` : '这次一处都没改成。'}${d.skipped.length ? esc(names(d.skipped)) + '，这次跳过了。' : ''}${d.failed.length ? esc(d.failed.map(x => `「${x.title}」没改成（${x.why}）`).join('、')) + '。检查本机存储空间后可以再套用一次。' : ''}</p>`).join('');
    const undoBtns = dones.map((d, i) => d.places ? `<button class="btn small" data-lf="undo" data-batch="${esc(d.batch)}">${many ? `撤回第 ${i + 1} 次套用` : '撤回这次套用'}</button>` : '').join('');
    const more = !last ? `<button class="btn small primary" data-lf="scan" data-k="${k}">套用到以前的录音</button>`
      : last.skipped.length || last.failed.length ? `<button class="btn small" data-lf="scan" data-k="${k}">再找一遍没改到的</button>` : '';
    const body = doneHTML + (it.scan ? previewHTML(it, k)
      : `<div class="learn-acts">${spin}${more}${undoBtns}${it.added && !last ? `<button class="btn small" data-lf="forget" data-k="${k}">不记了</button>` : ''}<button class="btn small" data-lf="skip" data-k="${k}">好了</button></div>`);
    return `<div class="learn-row kept"><div class="learn-q"><span class="learn-ok" aria-hidden="true">✓</span> ${head}${note}</div>${body}</div>`;
  }
  function paint() {
    if (!ui || !ui.host.isConnected) return;
    const { host, logHost, ctx } = ui;
    const items = st && st.sid === ctx.id ? st.items : [];
    const shown = items.map((it, k) => it.step === 'gone' ? '' : rowHTML(it, k, ctx.course || {})).filter(Boolean);
    let html = '';
    if (shown.length && !ctx.course) {
      html += `<div class="learn" id="s-learn-card"><div class="learn-row"><div class="learn-q">想让以后的课自动这样改？这段录音还没归到课程里，没法记成这门课的规则。先在上面把它放进一门课，这里就会问你。</div><div class="learn-acts"><button class="btn small" data-lf="close">知道了</button></div></div></div>`;
    } else if (shown.length) {
      html += `<div class="learn" id="s-learn-card" role="region" aria-label="听写纠错">
        <div class="learn-head"><b>刚才改的词，要不要让这门课以后自动改对？</b><button class="btn small ghost" data-lf="close">关闭</button></div>
        ${shown.join('')}
        ${items.some(x => x.step === 'kept') ? '<p class="hint learn-foot">记住的规则在这门课右上角「⋯」→「课程设置」→「听写纠错」里，随时可以改、可以删。</p>' : ''}</div>`;
    }
    host.innerHTML = html;
    html = '';
    const log = logHost ? logOf(ctx.s) : [];
    // 这门课别的录音里的批量修改（ui.all 是整门课的，读到了才有）：这一段自己没被改到，也要在这里找得到「撤回」
    const all = logHost && Array.isArray(ui.all) ? ui.all : [];
    const elsewhere = b => b.sessions.filter(x => x.id !== ctx.id);
    const links = b => elsewhere(b).map(x => `<a href="#session-${esc(x.id)}">${esc(x.title || '没有标题的录音')}</a> ${x.n} 处`).join('、');
    const others = all.filter(b => !log.some(e => e.id === b.id) && elsewhere(b).length);
    if (log.length || others.length) {
      const total = log.reduce((n, e) => n + (Number(e.n) || e.items.length), 0);
      const otherTotal = others.reduce((n, b) => n + elsewhere(b).reduce((m, x) => m + x.n, 0), 0);
      const also = e => { const b = all.find(x => x.id === e.id); return b && elsewhere(b).length ? `，另外还改了 ${links(b)}` : ''; };
      html += `<details class="learn-log"${ui.logOpen ? ' open' : ''}><summary>${log.length ? `这段录音有 ${total} 处是按听写纠错批量改的 · 可以撤回` : `这门课别的录音里有 ${otherTotal} 处是按听写纠错批量改的 · 可以撤回`}</summary>
        ${log.slice().reverse().map(e => `<div class="learn-logrow"><div class="grow">${esc(fmtDate(e.at))} 把 <del>${esc(e.from)}</del> 改成了 <ins>${esc(e.to)}</ins> · 这段录音 ${Number(e.n) || e.items.length} 处${also(e)}</div><button class="btn small" data-lf="undo" data-batch="${esc(e.id)}">撤回这次套用</button></div>`).join('')}
        ${others.map(b => `<div class="learn-logrow"><div class="grow">${esc(fmtDate(b.at))} 把 <del>${esc(b.from)}</del> 改成了 <ins>${esc(b.to)}</ins> · 这段录音没有改到，改的是 ${links(b)}</div><button class="btn small" data-lf="undo" data-batch="${esc(b.id)}">撤回这次套用</button></div>`).join('')}
        <p class="hint">撤回会把这门课所有录音里这一次改的地方都改回原样；之后又改过的句子不会动。</p></details>`;
    }
    if (logHost) logHost.innerHTML = html;
    for (const el of [host, logHost]) if (el && working) el.querySelectorAll('button').forEach(b => { b.disabled = true; });
    const lg = logHost && logHost.querySelector('details');
    if (lg) lg.ontoggle = () => { if (ui && ui.host === host) ui.logOpen = lg.open; };
  }

  const said = (it, text, bad) => { it.note = text; it.bad = !!bad; };
  const undoText = r => {
    const bits = [];
    bits.push(r.back ? `已撤回：${r.sessions} 段录音、${r.back} 处改回了原样。` : '没有需要改回去的地方。');
    if (r.kept) bits.push(`有 ${r.kept} 处后来又改过（你手动改的，或者被另一次批量修改改过），没有动。`);
    if (r.skipped.length) bits.push(names(r.skipped) + '，先没动；等它结束后到那段录音里再点「撤回这次套用」。');
    if (r.failed.length) bits.push(r.failed.map(x => `「${x.title}」没撤回成（${x.why}）`).join('、') + '。检查本机存储空间后再点一次。');
    return bits.join('');
  };
  async function act(name, k, btn) {
    if (!ui || working) return;
    const { ctx } = ui, course = ctx.course;
    const it = st && st.sid === ctx.id ? st.items[k] : null;
    const run = async fn => {
      working++; if (it) it.busy = true; ctx.lock(); paint();
      try { await fn(); }
      catch (e) { if (it) said(it, '没弄成：' + (e && e.message || e) + '。检查本机存储空间后再点一次。', true); else toast('没弄成：' + (e && e.message || e) + '。检查本机存储空间后再点一次。', 7000); }
      finally { working--; if (it) it.busy = false; if (ui) ui.ctx.lock(); paint(); loadAll(); }
    };
    if (name === 'close') { if (st && st.sid === ctx.id) st = null; paint(); return; }
    if (name === 'undo') {
      const batch = btn.dataset.batch;
      if (!btn.dataset.armed) {   // 点两下才撤回，免得手滑
        btn.dataset.armed = '1'; btn.dataset.label = btn.textContent; btn.textContent = '再点一次：确认撤回'; btn.classList.add('danger');
        setTimeout(() => { if (btn.isConnected && btn.dataset.armed) { delete btn.dataset.armed; btn.textContent = btn.dataset.label; btn.classList.remove('danger'); } }, 3000);
        return;
      }
      const why = ctx.blocked();
      if (why) { toast(why, 6000); return; }
      await run(async () => {
        const r = await undoAll(batch, ctx.s.courseId, ctx.id);
        const text = undoText(r);
        const mine = st && st.sid === ctx.id ? st.items.filter(x => (x.done || []).some(d => d.batch === batch)) : [];
        for (const x of mine) {
          if (!r.skipped.length && !r.failed.length) { x.done = x.done.filter(d => d.batch !== batch); x.scan = null; }
          said(x, text, r.failed.length > 0);
        }
        toast(text, 7000);
        await ctx.sync();
      });
      return;
    }
    if (!it) return;
    if (name === 'skip') { it.step = 'gone'; if (st.items.every(x => x.step === 'gone')) st = null; paint(); return; }
    if (name === 'unscan') { it.scan = null; paint(); return; }
    if (!course) return;
    const rule = { from: it.from, to: it.to };
    if (name === 'keep' || name === 'swap') {
      await run(async () => {
        const r = await remember(course.id, it.from, it.to, name === 'swap');
        it.note = ''; it.bad = false; it.full = false; it.clash = '';
        if (r.status === 'gone') { said(it, '这门课已经被删掉了，没法记。', true); return; }
        if (r.status === 'full') { it.full = true; return; }
        if (r.status === 'clash') { it.clash = r.prev; return; }
        it.step = 'kept'; it.added = r.status !== 'same'; it.prev = r.status === 'replaced' ? r.prev : '';
        if (r.rules) course.speechRules = r.rules;
        if (r.changed) { try { await loadCourses(); } catch (e) {} }
      });
    } else if (name === 'forget') {
      await run(async () => {
        const r = await forget(course.id, it.from, it.to, it.prev);
        if (r.rules) course.speechRules = r.rules;
        it.step = 'ask'; it.added = false; it.scan = null; it.done = [];
        said(it, r.ok ? (it.prev ? `已经换回原来的写法「${it.prev}」。` : '好，这条不记了。') : '这条规则已经在课程设置里被改过或删掉了，这里没有再动它。');
        it.prev = '';
        if (r.ok) { try { await loadCourses(); } catch (e) {} }
      });
    } else if (name === 'scan') {
      await run(async () => { it.note = ''; it.scan = await scanAll(rule, course.id); });
    } else if (name === 'apply') {
      const why = ctx.blocked();
      if (why) { toast(why, 6000); return; }
      await run(async () => {
        const r = await applyAll(rule, course.id);
        it.scan = null;
        if (!r.places && !r.failed.length && !r.skipped.length) { said(it, '这门课的录音里已经没有要改的地方了。'); return; }
        it.done = (it.done || []).concat([r]);
        await ctx.sync();
      });
    }
  }
  // 读整门课的批量修改记录（不挡页面：先照常画，读到了再补上）
  function loadAll() {
    const mine = ui;
    if (!mine || !mine.logHost || !mine.ctx.s || !mine.ctx.s.courseId) return;
    courseLog(mine.ctx.s.courseId).then(list => {
      if (ui !== mine || !mine.host.isConnected) return;
      const before = JSON.stringify(mine.all || []);
      mine.all = list;
      if (!working && JSON.stringify(list) !== before) paint();
    }).catch(() => {});
  }
  // 数一下还没回答的那几条在这门课别的句子里还有多少处（数到了再补上提醒）
  function probe() {
    const mine = st, at = ui;
    if (!mine || !at || !at.ctx.course || mine.sid !== at.ctx.id) return;
    const todo = mine.items.filter(it => it.step === 'ask' && it.left === undefined);
    if (!todo.length) return;
    for (const it of todo) it.left = null;   // 正在数
    countLeft(todo.map(it => ({ from: it.from, to: it.to })), at.ctx.course.id).then(res => {
      todo.forEach((it, i) => { it.left = res[i]; });
      if (st === mine && ui === at && !working && res.some(r => r.places)) paint();
    }).catch(() => {});
  }
  /* 把卡片画进回看页。host 放卡片，logHost 放「批量改过、可以撤回」的记录。ctx：{ id, s, course, blocked() 现在不能改这段录音的原因, lock() 让「修改转写」按钮跟着忙闲变, sync() 库里改完以后把这一页的句子刷新 } */
  function mount(host, logHost, ctx) {
    if (!host) return;
    ui = { host, logHost, ctx, logOpen: false };
    if (st && st.sid !== ctx.id) st = null;   // 换到另一段录音了：上一段没答完的不带过来
    const onClick = e => {
      const b = e.target.closest('[data-lf]');
      if (!b || b.disabled || b.tagName === 'A') return;
      act(b.dataset.lf, Number(b.dataset.k), b);
    };
    host.onclick = onClick;
    if (logHost) logHost.onclick = onClick;
    paint();
    probe();
    loadAll();
  }

  return { MAX_RULES, MAX_LEN, MAX_WORDS, KEEP_LOG, ready, judge, hunks, pairsOf, suggest, addRule, dropRule, pieces, scanSession, applySession, undoSession, logOf,
    remember, forget, scanAll, applyAll, undoAll, countLeft, courseLog, rewrite, offer, mount, busy };
})();

/* ---------- 录音回看 ---------- */
let sessionBriefOff = null;   // 回看页监听「速览生成好了」的事件，离开这页 / 重画时解绑
const gapCtls = new Map();    // 录音 id → AbortController：正在用录音补转的那一轮，点「停止」用（页面重画后还找得到）
const sessionTab = new Map();   // 录音 id → 这次打开听课本期间，你自己点过的标签（速览 / 转写 / 标记）。只记在内存里，关掉再开就按默认来
let sessionSeek = null;       // { id, fn }：问 AI 抽屉里点时间要跳到「现在画着的这一页」。抽屉开着时页面可能重画过（补转、改归属），不能攥着旧页面的元素
async function renderSession(id) {
  if (location.hash.slice(1) !== 'session-' + id) return; // 已经离开这页了
  const s = await DB.get('sessions', id);
  if (!s) { Nav.replace('home'); return; }
  const course = s.courseId ? await DB.get('courses', s.courseId) : null;
  // hasAudio 跟着录音记录云同步，声音本身不同步：从别的设备同步来的录音，本机其实没有声音，补转做不了
  let audioHere = !!s.hasAudio;
  if (s.hasAudio) { try { audioHere = (await DB.count('audio', 'sessionId', id)) > 0; } catch (e) {} }
  // 「没能存进本机」的那几块：后来补存成功了、或者声音压根不在这台设备上的，不提示（记录可能是从别的设备同步来的旧样子）
  const holes = [];
  if (audioHere) for (const h of Array.isArray(s.audioHoles) ? s.audioHoles : []) {
    if (!h || !Number.isFinite(h.t)) continue;
    let there = false; try { there = !!(await DB.get('audio', id + '_' + String(h.idx).padStart(4, '0'))); } catch (e) {}
    if (!there) holes.push(h);
  }
  if (location.hash.slice(1) !== 'session-' + id) return;
  SessionPlayer.close();
  if (sessionBriefOff) sessionBriefOff();
  DeskHome.opened('录音',id);
  s.segments = s.segments || []; s.highlights = s.highlights || [];
  // 这段录音是不是正在（接着）录。录音那边每隔一两秒把内存里的整条记录存回库（只保住速览 / 聊天 / 话题分段），
  // 这时在这页改名、改转写、用中文重讲、换课程，都会显示成功、然后被下一次自动保存悄悄冲掉：所以先不让改
  const recNow = () => !!(State.live && State.live.record && State.live.record.id === id);
  const recordingNow = recNow();
  const REC_WAIT = '这段录音正在接着录，现在改了会被录音的自动保存冲掉。停止录音后再改。';
  const view_ = Settings.load().captionView;
  const hasBrief = typeof Brief !== 'undefined', canRefill = typeof Retranscribe !== 'undefined';
  const briefOk = () => { try { return hasBrief && !!Brief.usable(s); } catch (e) { return false; } };
  const hasChapters = () => !!(s.brief && Array.isArray(s.brief.chapters) && s.brief.chapters.length);
  const hasTerms = () => !!(s.brief && Array.isArray(s.brief.terms) && s.brief.terms.length);
  // 断网空档：重听过、确实没人说话的（fixTried）不再算进「还没补」的
  const gapSecs = g => { try { if (canRefill) return Number(Retranscribe.secsOf(g)) || 60; } catch (e) {} return Number(g.gapSecs) || 60; };
  // 「没有听出字」的（unsure，多半是没人讲话、放音乐）也不算，想补可以点那一行自己的按钮
  const gapsLeft = s.segments.filter(g => g.gap && !g.fixTried && !g.unsure);
  const gapTotal = gapsLeft.reduce((n, g) => n + gapSecs(g), 0);
  const gapWhy = gapsLeft.some(g => /连接断开/.test(g.zh || '')) ? '断网或连接断开' : '断网';
  const gapSpan = gapTotal >= 90 ? Math.round(gapTotal / 60) + ' 分钟' : Math.round(gapTotal) + ' 秒';
  // 录音本身的缺口：上课时收不到声音（通话、静音）的，和没能存进本机的。老录音没有这两个字段
  const span = n => n < 90 ? Math.round(n) + ' 秒' : Math.round(n / 60) + ' 分钟';
  const lostRows = [
    ...(Array.isArray(s.micLost) ? s.micLost : []).map(m => [Number(m.t) || 0, `这里有约 ${span(Number(m.secs) || 0)}没收到声音（可能在通话或被静音），没有录到`]),
    ...holes.sort((a, b) => a.t - b.t)
      .reduce((out, h) => { const p = out[out.length - 1]; if (p && Math.abs(p.t + p.secs - h.t) <= 2) p.secs += h.secs; else out.push({ t: h.t, secs: h.secs }); return out; }, [])
      .map(h => [h.t, `从 ${fmtTime(h.t)} 起约 ${span(h.secs)}的录音没能存进本机，回听时是静音`]),
  ].sort((a, b) => a[0] - b[0]);
  const lostHTML = upTo => { let out = ''; while (lostRows.length && lostRows[0][0] <= upTo) out += `<div class="cap-lost">${esc(lostRows.shift()[1])}</div>`; return out; };
  const speed = typeof LivePerf !== 'undefined' ? LivePerf.rows(s.perf) : [];
  // 三个标签：速览 / 转写 / 标记。三块都画在页面上，切换只是藏起来（打印时三块都印，见 styles.css）
  const TABS = [['brief', '速览'], ['text', '转写'], ['marks', '标记']];
  const markN = s.highlights.length + (s.confused || []).length;
  const wasTab = $('#s-tabs')?.dataset.sid === String(id) ? $('#s-tabs').dataset.tab : '';   // 同一页原地重画（补转、换课程）：停在原来那个标签
  let tab = wasTab || sessionTab.get(id) || (s.brief ? 'brief' : 'text');
  // 标记那一刻老师在讲什么：先给中文，英文跟在后面。老录音只存了半句英文，就在转写里按时间找回整句
  const nearHTML = (t, near, n = 1) => {
    const segs = s.segments.filter(g => !g.gap && g.t <= t + 1 && g.t >= t - 45 && (g.en || g.zh)).slice(-n);
    const zh = segs.map(g => g.zh || '').join(''), en = segs.map(g => g.en || '').join(' ');
    const raw = String(near || '').trim();
    const tail = raw.length > 200 ? '…' + raw.slice(-200).replace(/^\S*\s+/, '') : raw;   // 存的那段太长时只留末尾，从一个完整的词开始
    if (zh) return `<span class="near-zh">${esc(zh)}</span><span class="near-en">${esc(en || tail)}</span>`;
    return en || tail ? `<span class="near-zh">${esc(en || tail)}</span>` : '<span class="near-en">（这里没识别到文字）</span>';
  };
  view.innerHTML = `
    <div>
      ${Nav.crumb(course ? 'course-' + course.id + '~sessions' : 'home', course ? course.name : '课程主页')}
      <div class="head" style="margin-top:6px">
        <div class="grow"><h1 id="s-title">${esc(s.title)}</h1><div class="meta">${fmtDate(s.startedAt)} · ${fmtTime(s.duration)} · ${saidCount(s)} 句${markN ? ' · ' + markN + ' 个标记' : ''}</div></div>
        <div class="row session-actions">
          <button class="btn primary" id="s-ask">${ICON.chat}问这段录音</button>
          ${course ? `<button class="btn" id="s-enhance" title="把这段录音和手写内容一起整理进笔记">${ICON.spark}优化笔记</button>` : ''}
          <button class="btn small" id="s-fix" hidden>翻译成中文</button>
          <details class="more" id="s-more"><summary class="btn" aria-label="更多录音操作">更多 ▾</summary>
            <div class="more-menu">
              ${course ? '<button id="s-gen">整理成新笔记</button><button id="s-merge">并入已有笔记</button>' : ''}
              <button id="s-rename">重命名录音</button>
              <button id="s-copy">复制全文</button>
              ${s.hasAudio ? '<button id="s-audio">下载录音</button>' : ''}
              <hr><button class="danger-text" data-keep id="s-del">删除录音</button>
            </div>
          </details>
        </div>
      </div>
    </div>
    ${recordingNow ? '<div class="banner" id="s-recnow"><div class="grow">这段录音正在接着录。改名、修改转写、用中文重讲要等停止录音以后再做（现在改了会被录音的自动保存冲掉）；速览和问这段录音可以照常用。</div></div>' : ''}
    ${!course ? '<div class="banner"><div class="grow">这段录音没有归到课程里。要整理成笔记，先把它放进一门课。</div><select id="s-move" style="width:auto"><option value="">选择课程</option>' + State.courses.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('') + '</select></div>' : ''}
    <div class="tabs s-tabs noprint" id="s-tabs" role="tablist" aria-label="这段录音" data-sid="${esc(id)}" data-tab="${tab}">${TABS.map(([k, l]) => `<button type="button" role="tab" id="s-tab-${k}" data-stab="${k}" aria-controls="s-pane-${k}" aria-selected="${tab === k}" class="${tab === k ? 'on' : ''}">${l}${k === 'marks' && markN ? ' ' + markN : ''}${k === 'brief' ? '<span id="s-brief-st"></span>' : ''}</button>`).join('')}</div>
    <div class="noprint" data-job-slot="tr:${id}"></div>
    <section class="s-pane" id="s-pane-brief" role="tabpanel" aria-labelledby="s-tab-brief" ${tab === 'brief' ? '' : 'hidden'}>
    <div id="s-brief-host"></div>
    ${Object.keys(s.glossary || {}).length && !hasTerms() ? `<div class="card pad" id="s-gloss"><div style="font-size:13px;font-weight:700;color:var(--muted);margin-bottom:8px">本节课术语</div><div class="chips">${Object.entries(s.glossary).map(([en, zh]) => `<button class="chip" data-q="${esc(en)}">${esc(en)} <span>${esc(zh)}</span></button>`).join('')}</div></div>` : ''}
    <div class="empty noprint" id="s-nobrief" hidden><strong>这段录音没有速览</strong>转写的句子太少，整理不出来。</div>
    </section>
    <section class="s-pane" id="s-pane-marks" role="tabpanel" aria-labelledby="s-tab-marks" ${tab === 'marks' ? '' : 'hidden'}>
    ${markN ? '' : '<div class="empty noprint"><strong>这节课没有标记</strong>上课时点「标记重点」或「没听懂」，下课后会列在这里。</div>'}
    ${(s.confused || []).length ? `<div class="card pad confused-box"><div style="font-size:13px;font-weight:700;color:var(--warn);margin-bottom:8px"><span class="ic">${ICON.help}</span>没听懂的地方 · ${s.confused.length}</div>${s.confused.map((c, i) => `<div class="cf" data-cf="${i}"><div class="row"><span class="clock" style="font-size:13px">${fmtTime(c.t)}</span><span class="grow cf-near mark-near">${nearHTML(c.t, c.near, 2)}</span><button class="btn small ghost" data-cf-go>跳过去</button><button class="btn small ${c.explain || c.catchup ? '' : 'primary'}" data-cf-ex>${c.explain ? '重新讲' : '用中文重讲'}</button></div>${c.catchup ? `<div class="cf-quick"><b>课上看到的中文要点</b>${esc(c.catchup)}</div>` : ''}${c.explain ? `<div class="md cf-ex">${md(c.explain)}</div>` : '<div class="cf-ex" hidden></div>'}</div>`).join('')}      <div class="row" style="justify-content:flex-end;margin-top:10px"><button class="btn primary" id="s-todo">${ICON.spark}变成复习清单（Top 5）</button></div></div>` : ''}
    ${(s.highlights || []).length ? `<div class="card pad marks-card">
      <div class="row" style="justify-content:space-between"><b>${ICON.star}标记重点 · ${s.highlights.length}</b><span class="hint">只回看你按过标记的时间点，不用从头听</span></div>
      <div class="mark-list">${s.highlights.map((h, i) => `<div class="mark-item"><button class="mark-time" data-hl="${i}" title="跳到这一句">${fmtTime(h.t)}</button><span class="grow mark-near">${nearHTML(h.t, h.near)}</span><button class="btn small ghost" data-hl-play="${i}">听 30 秒</button></div>`).join('')}</div>
    </div>` : ''}
    </section>
    <section class="s-pane" id="s-pane-text" role="tabpanel" aria-labelledby="s-tab-text" ${tab === 'text' ? '' : 'hidden'}>
    ${!s.brief && (s.segments || []).length >= 12 && ((s.topics || []).length || !briefOk()) ? `<div class="topics noprint" id="s-topicbar">${(s.topics || []).length
      ? s.topics.map((t, i) => `<button class="topic" data-topic="${i}"><b>${esc(t.title)}</b><span>${fmtTime(t.t)}</span></button>`).join('')
      : `<button class="btn small" id="s-topics" title="按老师换话题的位置切段，每段一个标题">${ICON.spark}按话题分段</button>`}</div>` : ''}
    <div class="session-filter noprint">
      <div class="transcript-search">
        <input type="search" id="s-search" aria-label="搜索转写内容" placeholder="搜索这节课的中英文转写">
        <span class="hint" id="s-found" role="status"></span>
        <button class="btn small" id="s-prev" aria-label="上一个结果" title="上一个结果 · Shift + Enter" hidden>↑</button>
        <button class="btn small" id="s-next" aria-label="下一个结果" title="下一个结果 · Enter" hidden>↓</button>
      </div>
      <select id="s-view" aria-label="转写显示语言" style="width:auto;min-height:40px"><option value="both">中英</option><option value="zh">只看中文</option><option value="en">只看英文</option></select>
      <button class="btn small" id="s-editmode">修改转写</button>
      <div id="s-learn"></div>
    </div>
    <div id="s-learn-log" class="noprint"></div>
    ${!gapsLeft.length ? '' : s.hasAudio && !audioHere
      ? `<div class="gap-bar noprint"><div class="grow">这节课有 ${gapsLeft.length} 处因为${gapWhy}没转写（共约 ${gapSpan}）。这节课的录音保存在当时录课的那台设备上（录音不走云同步），到那台设备上打开这一页才能补。</div></div>`
      : s.hasAudio
      ? (canRefill ? `<div class="gap-bar noprint"><div class="grow">这节课有 ${gapsLeft.length} 处因为${gapWhy}没转写（共约 ${gapSpan}）。录音还在本机，可以让 AI 重新听一遍补上。</div><button class="btn small primary" id="s-gapall">${gapsLeft.length > 1 ? '全部补上' : '补上这段'}</button></div>` : '')
      : `<div class="gap-bar noprint"><div class="grow">这节课有 ${gapsLeft.length} 处因为${gapWhy}没转写（共约 ${gapSpan}）。这节没保存录音，补不了；想以后能补，去<a href="#settings~ai">设置</a>打开「同时保存录音」。</div></div>`}
    <div class="card seg-list"><div class="captions" id="s-caps" style="max-height:none">${s.segments.map((g, i) => {
      const gap = i > 0 && g.t - s.segments[i - 1].t > 25;
      return `${lostHTML(g.t)}${gap ? '<div class="para-gap"></div>' : ''}<div class="cap seek${g.important ? ' important' : ''}${g.starred ? ' starred' : ''}${g.confused ? ' confused' : ''}${g.gap ? ' gap' : ''}" data-i="${i}">${capHTML(g)}</div>`;
    }).join('') || '<div class="empty" style="margin:16px">这段录音没有识别到内容</div>'}${lostHTML(Infinity)}</div></div>
    ${speed.length ? `<details class="card pad rec-tips s-speed noprint" id="s-speed"><summary>这节课的速度</summary>
      <div class="hint">三个数是中位 / 九成 / 最慢。只有数字，没有课上说的内容。</div>
      <dl>${speed.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
      <button class="btn small" id="s-speed-copy">复制</button></details>` : ''}
    </section>
    ${s.hasAudio ? `<div class="player noprint" id="player" hidden>
      <button class="btn small ghost" id="p-back" aria-label="后退 5 秒">↺ 5</button>
      <button class="btn small primary" id="p-play" aria-label="播放">▶</button>
      <button class="btn small ghost" id="p-fwd" aria-label="前进 5 秒">5 ↻</button>
      <span class="clock" id="p-time" style="font-size:13px">0:00</span>
      <input type="range" id="p-seek" aria-label="播放进度" min="0" max="${s.duration}" step="1" value="0" class="grow">
      <span class="clock" style="font-size:13px">${fmtTime(s.duration)}</span>
      <button class="btn small" id="p-rate" title="播放速度">1×</button>
      <button class="btn small" id="p-follow" title="自动滚动到当前句">跟随中</button>
    </div>` : ''}`;
  // 换标签：只藏 / 显，不重画（搜索、正在改的字、播放都不受影响）。
  // 自己点的（by 为真）记下来，每个标签各自记住看到哪儿；程序切的（跳到某个时间）只负责把转写亮出来，滚到哪由跳转的那段代码管
  const tabBar = $('#s-tabs'), tabY = {};
  const showTab = (k, by) => {
    if (by) sessionTab.set(id, k);
    if (k === tab || !tabBar.isConnected) return;
    const top = () => { const r = $('#s-pane-' + tab).getBoundingClientRect(); return Math.max(0, r.top + window.scrollY - tabBar.offsetHeight - 14); };
    const y = window.scrollY, head = top();
    tabY[tab] = y;
    tab = k; tabBar.dataset.tab = k;
    $$('[data-stab]', tabBar).forEach(b => { const on = b.dataset.stab === k; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
    for (const [x] of TABS) $('#s-pane-' + x).hidden = x !== k;
    if (k === 'brief') paintBriefTab();
    if (by) window.scrollTo(0, tabY[k] != null ? tabY[k] : Math.min(y, head));
    SessionPlayer.away(k !== 'text');   // 边听边翻别的标签：先别跟着滚，不然下一句一到又被拽回转写；回到转写再接着跟
  };
  $$('[data-stab]', tabBar).forEach(b => b.onclick = () => showTab(b.dataset.stab, true));
  tabBar.onkeydown = e => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0; if (!step) return;
    e.preventDefault();
    const k = TABS[(TABS.findIndex(x => x[0] === tab) + step + TABS.length) % TABS.length][0];
    showTab(k, true); $('#s-tab-' + k).focus();
  };
  // 「速览」标签上的小字：在别的标签看着时，也知道它是正在整理、整理好了还是没整理成
  let briefNews = '';
  function paintBriefTab() {
    const el = $('#s-brief-st'); if (!el) return;
    if (tab === 'brief') briefNews = '';
    let run = false; try { run = hasBrief && !!Brief.running(id); } catch (e) {}
    el.textContent = run ? ' · 整理中' : briefNews ? ' · ' + briefNews : '';
  }
  const gen = $('#s-gen'); if (gen) gen.onclick = () => generateModal({ course, sessionId: s.id });
  // 按话题分段：有就跳转，没有就生成
  $$('[data-topic]').forEach(b => b.onclick = () => {
    const t = s.topics[Number(b.dataset.topic)];
    if (!t) return;
    jumpTo(t.t);
  });
  const tp = $('#s-topics');
  if (tp) tp.onclick = async () => {
    tp.disabled = true;
    try {
      const topics = await Learn.buildTopics(s,course);
      if (!tp.isConnected) return;
      const host = tp.parentElement;
      host.innerHTML = topics.map((t,i) => `<button class="topic" data-topic="${i}"><b>${esc(t.title)}</b><span>${fmtTime(t.t)}</span></button>`).join('');
      $$('[data-topic]',host).forEach(b => b.onclick = () => jumpTo(topics[b.dataset.topic].t));
      if (!(s.topics || []).length) s.topics = topics;
      paintChapters();
      toast('分好段了');
    } catch (e) { tp.disabled = false; toast(e.message,6000); }
  };
  const todoBtn = $('#s-todo');
  if (todoBtn) todoBtn.onclick = async () => {
    // 复习清单要放进这门课的一份笔记里：没归课程时先说清楚（以前直接弹一句英文报错）
    if (!course) { toast('先在上面把这段录音放进一门课，再整理复习清单。', 6000); return; }
    todoBtn.disabled = true;
    try {
      const notes = await DB.byIndex('notes', 'courseId', s.courseId);
      let n = notes.filter(x => noteSessionIds(x).includes(s.id)).sort((a, b) => b.createdAt - a.createdAt)[0];
      if (!n) { n = await newBlankNote(course, {}); await linkSession(n, s.id); }
      const items = await Learn.confusedList(n, s, course);
      toast(`整理出 ${items.length} 条，已经放进「${n.title}」的待办`);
      location.hash = 'note-' + n.id;
    } catch (e) { toast(e.message, 6000); todoBtn.disabled = false; }
  };
  const enh = $('#s-enhance'); if (enh) enh.onclick = async () => {
    const notes = await DB.byIndex('notes', 'courseId', course.id);
    let n = notes.filter(x => noteSessionIds(x).includes(s.id)).sort((a, b) => b.createdAt - a.createdAt)[0];
    const fresh = !n;   // 这段录音还没挂在任何笔记上：先建一份空的（弹窗里要用它）
    if (!n) { n = await newBlankNote(course, {}); }
    await linkSession(n, s.id);
    await enhanceNote(n, course, () => { location.hash = 'note-' + n.id; });
    if (fresh) dropNoteIfCancelled(n.id);
  };
  const mg = $('#s-merge'); if (mg) mg.onclick = async () => {
    const notes = (await DB.byIndex('notes', 'courseId', course.id)).filter(n => n.markdown).sort((a, b) => b.createdAt - a.createdAt);
    if (!notes.length) { toast('这门课还没有笔记，点「整理成新笔记」'); return; }
    modal(`<h2>并入已有笔记</h2><div class="field"><select id="mg-n">${notes.map(n => `<option value="${n.id}" ${noteSessionIds(n).includes(s.id) ? 'selected' : ''}>${esc(n.title)}</option>`).join('')}</select><span class="hint">课件笔记不动，在下面加一部分「课堂上老师提到的」：老师强调的、课件之外的补充、课堂提问和答案、你的手写</span></div>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="mg-go">开始整理</button></div>`, (box, close) => {
      $('#mg-go', box).onclick = async () => { const n = await DB.get('notes', $('#mg-n', box).value); await linkSession(n, s.id); close(); enhanceNote(n, course, () => { location.hash = 'note-' + n.id; }); };
    });
  };

  $$('[data-cf]').forEach(row => {
    const c = s.confused[Number(row.dataset.cf)];
    $('[data-cf-go]', row).onclick = () => { showTab('text'); let k = 0; s.segments.forEach((g, i) => { if (g.t <= c.t - 8) k = i; }); const el = $(`.cap[data-i="${k}"]`); if (el) { el.scrollIntoView({ block: 'center' }); el.click(); el.classList.add('flash-hit'); setTimeout(() => el.classList.remove('flash-hit'), 1600); if (!s.hasAudio) toast('跳到了 ' + fmtTime(c.t) + '（这节没有保存录音，只能看文字）'); } };
    if (recordingNow) $('[data-cf-ex]', row).disabled = true;
    $('[data-cf-ex]', row).onclick = async () => {
      if (recNow()) { toast(REC_WAIT, 6000); return; }
      if (!AI.textAI().ready) { askForKey('「用中文重讲」要先填 key', AI.textAI().need + '。弄好以后回到这一页再点一次。'); return; }
      const ex = $('.cf-ex', row); ex.hidden = false; ex.className = 'md cf-ex'; ex.innerHTML = '<span class="spin"></span>';
      const around = s.segments.filter(g => g.t >= c.t - 60 && g.t <= c.t + 20).map(g => `[${fmtTime(g.t)}] ${g.en}`).join('\n') || c.near;
      let wrote = false;
      try {
        c.explain = await AI.write('confused', { courseName: course && course.name, around, near: c.near, at: c.t }, { system: '你是耐心的商科助教，学生是英语不好的中国留学生。', user: AI.confusedPrompt({ courseName: course && course.name, around }), thinking: false, maxTokens: 1500, purpose: 'chat', onText: t => { wrote = true; ex.innerHTML = md(t); } });
        await DB.patch('sessions', id, cur => {
          const item = cur.confused?.[Number(row.dataset.cf)];
          if (!item || item.t !== c.t || item.near !== c.near) return false;
          item.explain = c.explain;
        });
      } catch (e) {
        // 写到一半才出错：写出来的留着看（没写完，不存），原因放在下面
        if (wrote) ex.insertAdjacentHTML('beforeend', `<div class="msg-why">${esc(e.message)}</div>`); else ex.textContent = e.message;
      }
    };
  });
  // 显示方式
  const caps = $('#s-caps');
  // 只录英文、还没翻译的课：整页都是英文，就按正文的大小和颜色显示（不然是一整页灰色小字）
  const anyZh = () => s.segments.some(g => !g.gap && g.zh);
  const applyView = v => { const zh = anyZh(); caps.classList.toggle('only-zh', zh && v === 'zh'); caps.classList.toggle('only-en', v === 'en' || !zh); };
  $('#s-view').value = view_; applyView(view_);
  $('#s-view').onchange = e => { Settings.save({ captionView: e.target.value }); applyView(e.target.value); };

  const search = $('#s-search'), found = $('#s-found'), prev = $('#s-prev'), next = $('#s-next');
  const rows = $$('.cap', caps), edit = $('#s-editmode');
  let hits = [], cursor = -1, text = null;
  const listen = document.createElement('button');
  listen.id = 's-listen';
  listen.textContent = '▶ 回听';
  listen.setAttribute('aria-label','从命中句开始回听');
  function focusHit(i) {
    if (!hits.length) return;
    showTab('text');
    hits[cursor]?.classList.remove('current-hit');
    cursor = (i + hits.length) % hits.length;
    const row = hits[cursor];
    row.classList.add('current-hit');
    if (s.hasAudio) $('.ts',row).append(listen);
    found.textContent = (cursor + 1) + ' / ' + hits.length;
    const rect = row.getBoundingClientRect();
    const footer = $('#player') || $('#tabbar');
    if (rect.top < $('.session-filter').getBoundingClientRect().bottom + 8 || rect.bottom > (footer?.getBoundingClientRect().top || innerHeight) - 12) {
      row.scrollIntoView({ block:'center' });
    }
  }
  function doSearch() {
    const words = DeskHome.wordsOf(search.value);
    search.closest('.session-filter').classList.toggle('finding', !!words.length);   // 手机上平时和「中英」「修改转写」挤一行，搜起来才单独占一行
    for (const row of hits) row.classList.remove('hit','current-hit');
    listen.remove(); hits = []; cursor = -1;
    if (words.length) {
      text ||= s.segments.map(DeskHome.transcript);
      let useBoth = false;
      const lang = $('#s-view').value;
      text.forEach((line, i) => {
        if (!words.every(w => line.includes(w))) return;
        if (lang !== 'both' && !useBoth) {
          const visible = DeskHome.transcript({[lang]:s.segments[i][lang]});
          useBoth = !words.every(w => visible.includes(w));
        }
        rows[i].classList.add('hit'); hits.push(rows[i]);
      });
      // 搜英文、只看中文时仍能看到命中的内容，本次临时切换，不改全局偏好。
      if (useBoth) { $('#s-view').value = 'both'; applyView('both'); }
    }
    prev.hidden = next.hidden = hits.length < 2;
    found.textContent = words.length ? '无匹配' : '';
    focusHit(0);
  }
  prev.onclick = () => focusHit(cursor - 1);
  next.onclick = () => focusHit(cursor + 1);
  search.addEventListener('input', doSearch);
  search.onkeydown = e => {
    if (e.isComposing || e.key !== 'Enter') return;
    e.preventDefault(); focusHit(cursor + (e.shiftKey ? -1 : 1));
  };
  const fillSearch = q => { showTab('text'); search.value = q; search.dispatchEvent(new Event('input')); };
  $$('.chip[data-q]').forEach(c => { if (!c.closest('#s-brief-host')) c.onclick = () => fillSearch(c.dataset.q); });   // 速览卡片里的术语走卡片自己的事件委托

  // 只写用户改动过的句子。编辑过程中若其他设备改了同一句，保留输入供核对。
  let editing = false, savingEdit = false, gapBusy = 0;
  // 正在保存修改 / 正在翻译 / 正在用录音补转时，先不让改转写（句子正在变，改了也对不上）
  const lockEdit = () => { edit.disabled = recordingNow || savingEdit || gapBusy > 0 || !!SessionTr.running(id) || FixLearn.busy(id); };
  const sameSegment = (a,b) => a && a.id === b.id && a.t === b.t && a.en === b.en;
  function setEditing(on) {
    editing = on;
    $$('.cap .zh, .cap .en', caps).forEach(el => {
      if (el.matches('.zh') && s.segments[el.closest('.cap').dataset.i].status !== 'done') return;
      el.setAttribute('contenteditable', on ? 'plaintext-only' : 'false');
      if (on && !el.isContentEditable) el.contentEditable = 'true';
    });
    caps.classList.toggle('editing',on);
    edit.textContent = on ? '保存修改' : '修改转写';
    for (const el of [$('#s-fix'),$('#s-topics'),$('#s-move')]) if (el) el.disabled = on;
  }
  edit.onclick = async () => {
    if (!editing) { setEditing(true); toast('直接点文字修改，改完点「保存修改」'); return; }
    const changes = [];
    rows.forEach((row,i) => {
      const g = s.segments[i], en = $('.en',row)?.textContent.trim() || '';
      const zh = g.status === 'done' ? $('.zh',row)?.textContent.trim() : undefined;
      const patch = {};
      if (en !== (g.en || '')) patch.en = en;
      if (zh != null && zh !== (g.zh || '')) patch.zh = zh;
      if (Object.keys(patch).length) changes.push({i, g, patch});
    });
    if (!changes.length) { setEditing(false); return; }
    savingEdit = true; lockEdit();
    try {
      const saved = await DB.patch('sessions',id,cur => {
        for (const {i,g,patch} of changes) {
          const actual = cur.segments?.[i];
          if (!sameSegment(actual,g) || ('zh' in patch && actual.zh !== g.zh)) throw Error('这句话刚在别处改过。请先复制你的修改，再重新打开核对');
          Object.assign(actual,patch);
        }
      });
      if (!saved) throw Error('录音已移除，请复制保存你的修改');
      // 改一处、学一处：英文原文里改掉的词，问一句要不要记成这门课的纠错规则（空档占位句不算）
      const fixed = changes.filter(c => 'en' in c.patch && !c.g.gap).map(c => ({ before: c.g.en || '', after: c.patch.en }));
      for (const {g,patch} of changes) Object.assign(g,patch);
      setEditing(false); text = null;
      if (caps.isConnected) {
        doSearch(); toast('转写已保存');
        try { if (FixLearn.offer(id, fixed)) paintLearn(); } catch (e) {}
      }
    } catch (e) { toast('未能保存。' + e.message,7000); }
    finally { savingEdit = false; lockEdit(); }
  };
  // 卡片放在置顶的那一条里（刚点过的「保存修改」正下方），翻到转写中间时也看得到；批量改过的记录放在它下面
  const paintLearn = () => FixLearn.mount($('#s-learn'), $('#s-learn-log'), {
    id, s, course,
    blocked: () => editing ? '先点「保存修改」把正在改的内容存好，再点这个。' : savingEdit ? '正在保存修改，等一下再点。' : gapBusy > 0 ? '正在用录音补转，等它结束再点。' : '',
    lock: () => { if (edit.isConnected) lockEdit(); },
    // 库里改完以后：把这一页上跟着变了的句子换掉，不整页重画（不打断播放和搜索）
    async sync() {
      const cur = await DB.get('sessions', id);
      if (!cur || !caps.isConnected) return;
      const segs = cur.segments || [];
      if (segs.length !== s.segments.length || segs.some((g, i) => g.id !== s.segments[i].id || g.t !== s.segments[i].t)) { renderSession(id); return; }
      segs.forEach((g, i) => {
        const mine = s.segments[i];
        if (mine.en === g.en) return;
        mine.en = g.en;
        if (g.raw === undefined) delete mine.raw; else mine.raw = g.raw;
        if (!editing && rows[i]) rows[i].innerHTML = capHTML(mine);
      });
      if (cur.fixLog) s.fixLog = cur.fixLog; else delete s.fixLog;
      text = null;
      if (search.value) doSearch();
    },
  });
  paintLearn();

  // 录音回放：点句子跳到那里，播放时高亮当前句（借鉴 Otter）
  // 「跳到某个时间」都从这里走：人在速览 / 标记时先把转写亮出来，藏着的时候是滚不过去的
  const jumpTo = t => { showTab('text'); let k = 0; s.segments.forEach((g, i) => { if (g.t <= t) k = i; }); const el = $(`.cap[data-i="${k}"]`, caps); if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash-hit'); setTimeout(() => el.classList.remove('flash-hit'), 1600); } return el; };
  if (s.hasAudio) SessionPlayer.bind(s, caps, jumpTo, () => showTab('text'));
  // 这节没存录音时，标记也能跳：只跳文字，不给假播放器
  $$('[data-hl]').forEach(b => { if (!b.onclick) b.onclick = () => { jumpTo(s.highlights[Number(b.dataset.hl)].t); toast('这节没保存录音，已经跳到对应文字'); }; });
  $$('[data-hl-play]').forEach(b => { if (!b.onclick) b.onclick = () => { const t = s.highlights[Number(b.dataset.hlPlay)].t; jumpTo(t); toast('这节没保存录音，已经跳到 ' + fmtTime(t)); }; });
  if (recordingNow) $('#s-rename').disabled = true;
  $('#s-rename').onclick = () => recNow() ? toast(REC_WAIT, 6000) : modal(`<h2>改名</h2><input id="r-in" type="text" value="${esc(s.title)}"><div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="r-ok">保存</button></div>`, (box, close) => {
    $('#r-ok', box).onclick = async () => {
      const title = $('#r-in', box).value.trim() || s.title;
      if (!await DB.patch('sessions',id,cur => { cur.title = title; })) { toast('录音已移除'); return; }
      s.title = title; close();
      if (caps.isConnected) $('#s-title').textContent = title;
    };
  });
  $('#s-copy').onclick = async () => { try { await navigator.clipboard.writeText(sessionTranscript(s)); toast('已复制'); } catch (e) { toast('复制失败'); } };
  const sp = $('#s-speed-copy'); if (sp) sp.onclick = async () => { try { await navigator.clipboard.writeText(LivePerf.text(s.perf)); toast('已复制'); } catch (e) { toast('复制失败'); } };
  const au = $('#s-audio'); if (au) au.onclick = async () => { const w = await sessionWav(s.id); if (!w) { toast('没有保存录音'); return; } download(w, s.title.replace(/[\\/:*?"<>|]/g, '_') + '.wav'); };
  /* ----- 补中文翻译：只录英文的课、上课时翻译失败的句子（真正干活的是上面的 SessionTr） ----- */
  const fx = $('#s-fix');
  function paintFix() {
    const run = SessionTr.running(id);
    if (run) { fx.hidden = false; fx.disabled = run.stop; fx.textContent = run.stop ? '正在停…' : '停止翻译'; }
    else { const lb = recordingNow ? '' : SessionTr.label(s.segments); fx.hidden = !lb; fx.disabled = editing; if (lb) fx.textContent = lb; }
    lockEdit();
  }
  const trUi = {
    batch(list) {   // 翻好一批：原地换成中英对照，不重画整页
      if (!caps.isConnected) return;
      for (const a of list) {
        const k = s.segments.findIndex(g => g.id === a.id && g.t === a.t && g.en === a.en);
        if (k < 0 || !rows[k]) continue;
        Object.assign(s.segments[k], a);
        rows[k].innerHTML = capHTML(s.segments[k]);
      }
      text = null;
      applyView($('#s-view').value);   // 第一批中文到了：从「整页英文」换回中英对照的样子
    },
    end() {
      if (!caps.isConnected) return;
      paintFix();
      if (search.value) doSearch();
    },
  };
  SessionTr.watch(id, trUi);   // 离开过这页、回来时还在翻：接着显示进行中
  paintFix();
  fx.onclick = () => {
    if (fx.disabled) return;
    const going = SessionTr.running(id);
    if (going) {
      if (Date.now() - (going.at || 0) < 800) return;   // 刚点开始就又点了一下（连点 / 双击）：不当成「停止」
      SessionTr.stop(id); paintFix(); return;            // 进行中再点 = 停（正在翻的这一批不要了，已经落库的都留着）
    }
    const n = SessionTr.count(s.segments);
    if (!n || editing) return;
    if (navigator.onLine === false) { toast('现在没联网，翻译要联网。连上网后再点一次。', 5000); return; }
    const st = Settings.load(), ds = st.translateProvider === 'deepseek';
    // 按现在的设置一家能用的翻译服务都没有：直接说，并给一步到设置的按钮。以前先弹确认框说「大约 N 分钟」，点了开始才告诉你没有可用的翻译模型。
    // 问的是 ai.js 里和 translateBatch 同一套判断，参数也和 SessionTr 真正发请求时一样（课后翻译算课堂翻译，受「课堂翻译不用 DeepSeek」管）
    let why = '';
    try { why = AI.translateBlocker({ classroom: true, blockDeepSeek: st.blockClassDeepSeek === true }); } catch (e) {}
    if (why) {
      if (why === 'ds-guard') askForKey('翻译被「课堂翻译不用 DeepSeek」挡住了', '你在设置里选了翻译「只用 DeepSeek」，同时又开着「课堂翻译不用 DeepSeek」（课后翻译也归这个开关管），两个设置互相冲突，所以现在翻不了。去设置把「翻译方式」改成模型池，或者关掉「课堂翻译不用 DeepSeek」，再回到这一页点一次「翻译成中文」。', 'translate', '去设置改一下', '先不改');
      else if (why === 'ds-key') askForKey('翻译要先填 DeepSeek 的 key', '你在设置里选了翻译「只用 DeepSeek」，但还没填 DeepSeek 的 API key。填好以后回到这一页再点一次「翻译成中文」。');
      else if (st.translateProvider === 'claude' || why === 'cap' || why === 'out') {
        const b = AI.noBackup(st);
        askForKey(claudeEmpty(st) ? 'Claude 的额度用完了' : '翻译要先填 Claude 的 key', `${b.head}，${b.why}，所以现在翻不了。去设置${b.fix}，再回到这一页点一次「翻译成中文」。`, st.deepseekKey?.trim() ? 'translate' : 'ai', '去设置改一下', '先不改');
      }
      else if (why === 'guard') askForKey('翻译被「课堂翻译不用 DeepSeek」挡住了', '现在能用的翻译服务只有 DeepSeek（别的都还没填 key，或者被关掉了），但你开着「课堂翻译不用 DeepSeek」（课后翻译也归这个开关管），所以现在翻不了。去设置填一个免费翻译服务的 key（Gemini 的免费 key 就行），或者关掉这个开关，再回到这一页点一次「翻译成中文」。', 'translate', '去设置改一下', '先不改');
      else askForKey('翻译要先填一个翻译服务的 key', '课后翻译和上课时的中文翻译用的是同一批翻译服务，现在一家能用的都没有（还没填 key，或者在设置里都关掉了）。填一个 key 就行（Gemini 的免费 key 也可以），填好以后回到这一页再点一次「翻译成中文」。', 'translate');
      return;
    }
    const go = () => { SessionTr.start(id, trUi, { rec: s, course }); paintFix(); };
    if (n <= 30) { go(); return; }
    // 会花钱的要如实说，不能只写「免费」。付费的先 Claude Haiku，再 DeepSeek
    const cl = AI.classClaude(st), dsOk = st.blockClassDeepSeek !== true && !!st.deepseekKey?.trim(), toSet = t => `<a href="#settings~translate" data-close>设置</a>${t}`;
    const paidBackup = dsOk && (st.poolFallback || 'deepseek') === 'deepseek' && !st.poolOff?.deepseek;
    const who = ds ? '用的是你在设置里选的 DeepSeek（和上课时一样，会花一点钱）'
      : st.translateProvider === 'claude' ? (cl === 'ok' ? `用的是你在设置里选的 Claude Haiku（付费，算进 Claude 的每月上限）${dsOk ? '，额度用完会自动换成 DeepSeek（也要花一点钱）' : ''}` : `${claudeEmpty(st) || '还没填 Claude key'}，这次用 DeepSeek（会花一点钱）`)
      : cl === 'ok' ? `先用免费的翻译服务（和上课时一样）；免费额度不够用时会自动改用 Claude Haiku（付费，算进 Claude 的每月上限）${paidBackup ? '，它也用不了再改用 DeepSeek（也要花一点钱）' : ''}。不想花钱可以先去${toSet('关掉「免费的忙不过来时用 Claude Haiku」')}${paidBackup ? '，再打开「课堂翻译不用 DeepSeek」' : ''}`
      : paidBackup ? `先用免费的翻译服务（和上课时一样）；免费额度不够用时会自动改用 DeepSeek（要花一点钱，不想花钱可以先去${toSet('打开「课堂翻译不用 DeepSeek」')}）`
      : '用的是免费的翻译服务（和上课时一样）';
    modal(`<h2>把这节课翻译成中文</h2>
      <p>一共 ${n} 句要翻，${who}，大约要 ${SessionTr.mins(n)} 分钟。</p>
      <p class="hint">翻好一句显示一句，不用守着：进度显示在转写上方，离开这页后在左下角。想停随时点「停止翻译」，已经翻好的都留着，下次从没翻的地方接着翻。</p>
      <p class="hint">iPad 上请让听课本留在前台、别锁屏（切到后台系统会把翻译暂停）；切走了也不要紧，回来以后会自己接着翻。</p>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>先不翻</button><button class="btn primary" id="tr-go">开始翻译</button></div>`, (box, close) => {
      $('#tr-go', box).onclick = () => { close(); if (caps.isConnected && !editing && !SessionTr.running(id)) go(); };
    });
  };
  // 「还没翻 · 点这里重试」：翻好后那一行会重画，所以用事件委托
  caps.addEventListener('click', e => { if (e.target.closest('[data-retry]') && !fx.hidden && !SessionTr.running(id)) fx.click(); });
  confirmClick($('#s-del'), '确认删除', async () => { if (await deleteSession(s.id)) Nav.back(course ? 'course-' + course.id + '~sessions' : 'home'); });
  const mv = $('#s-move'); if (mv && recordingNow) mv.disabled = true;
  if (mv) mv.onchange = async () => { if (!mv.value) return; if (recNow()) { mv.value = ''; toast(REC_WAIT, 6000); return; } if (await DB.patch('sessions', id, cur => { cur.courseId = mv.value; })) { toast('已放进课程'); renderSession(id); } };

  /* ----- 2.8.0：时间点跳转、章节小标题、课后速览、问这段录音、用录音补转 ----- */
  const onPage = () => location.hash.slice(1) === 'session-' + id && caps.isConnected;
  // 跳到某个时间：文字一定跳；有录音就从那里播
  const seekTo = t => {
    t = Number(t); if (!Number.isFinite(t)) return;
    jumpTo(t);
    if (s.hasAudio) SessionPlayer.seek(t);
    else toast('这节没保存录音，已经跳到对应文字');
  };
  // 章节小标题：插在每章第一句前面。不是 .cap，不影响 rows 的下标；速览后来才生成 / 更新时再调一次即可
  function paintChapters() {
    $$('.chapter-head', caps).forEach(el => el.remove());
    const list = hasChapters() ? s.brief.chapters : Array.isArray(s.topics) ? s.topics : [];
    let last = -1;
    list.forEach((c, i) => {
      const t = Number(c && c.t);
      if (!c || !c.title || !Number.isFinite(t)) return;
      let k = -1;
      for (let j = last + 1; j < s.segments.length; j++) if (s.segments[j].t >= t) { k = j; break; }
      if (k < 0 || !rows[k]) return;
      last = k;
      const head = document.createElement('div');
      head.className = 'chapter-head'; head.dataset.ch = String(i);
      head.innerHTML = `<b>${esc(c.title)}</b><span>${fmtTime(t)}</span>`;
      rows[k].before(head);
    });
  }
  paintChapters();

  // 问这段录音
  let askDrawer = null;
  async function openAsk(ask) {
    if (typeof chatDrawer !== 'function') { toast('问 AI 还没准备好，刷新一下页面再试'); return; }
    let note = null;
    try {
      if (s.courseId) note = (await DB.byIndex('notes', 'courseId', s.courseId)).filter(x => noteSessionIds(x).includes(s.id)).sort((a, b) => b.createdAt - a.createdAt)[0] || null;
    } catch (e) {}
    if (!onPage()) return;
    const opts = {
      session: s, course, note,
      onSeek: t => { if (sessionSeek && sessionSeek.id === id) sessionSeek.fn(t); },
    };
    if (ask) opts.ask = ask;
    askBack(false);
    try { askDrawer = chatDrawer(opts) || null; } catch (e) { toast('问 AI 没打开：' + (e.message || e) + '。刷新一下页面再试', 6000); }
  }
  // 窄屏点了回答里的时间，抽屉会自动收起：留一个「回到问答」的小按钮，不用滚回页面最上面再点一次
  const askBack = show => {
    let b = $('#s-askback');
    if (!show) { if (b) b.remove(); return; }
    if (b || !caps.isConnected) return;
    b = document.createElement('button');
    b.type = 'button'; b.id = 's-askback'; b.className = 'btn small primary ask-back noprint'; b.innerHTML = ICON.chat + '回到问答';
    b.onclick = () => { b.remove(); openAsk(); };
    caps.closest('.seg-list').after(b);
    // 贴着屏幕下沿、停在播放条（没有播放条时是手机的底部导航）上方：按它们实际的位置算，
    // 手机上播放条会折成两行、还叠着底部导航，写死一个高度不是压住进度条就是飘得太高
    const place = () => {
      if (!b.isConnected) { mo && mo.disconnect(); window.removeEventListener('resize', place); return; }
      const pl = $('#player'), tb = $('#tabbar');
      const foot = pl && !pl.hidden ? pl : tb && tb.getClientRects().length ? tb : null;
      b.style.bottom = Math.round(foot ? Math.max(12, innerHeight - foot.getBoundingClientRect().top + 8) : 16) + 'px';
    };
    const pl = $('#player');
    const mo = pl && typeof MutationObserver !== 'undefined' ? new MutationObserver(place) : null;   // 点了时间以后播放条才出现
    if (mo) mo.observe(pl, { attributes: true, attributeFilter: ['hidden'] });
    window.addEventListener('resize', place);
    place();
  };
  sessionSeek = { id, fn: t => {
    if (!onPage()) return;
    seekTo(t);
    if (innerWidth < 1100 && $('#drawer') && !$('#drawer').hidden) {   // 窄屏抽屉盖着正文：收起来才看得到跳到的那一句
      $('#dr-x')?.click();
      askBack(true);
    }
  } };
  $('#s-ask').onclick = () => { askBack(false); openAsk(); };

  // 课后速览卡片
  const briefHost = $('#s-brief-host');
  let briefErr = '', briefRun = null;
  function paintBrief(busy) {
    if (!hasBrief) return;
    let html = '';
    try { html = Brief.html(s, { busy: busy == null ? !!Brief.running(id) : busy, error: briefErr }) || ''; } catch (e) { html = ''; }
    briefHost.innerHTML = html;
    const fold = $('#bf-fold', briefHost), card = $('#s-brief', briefHost);
    if (fold && card) {
      let folded = false;
      try { folded = localStorage.getItem('tingkeben.briefFold') === '1'; } catch (e) {}
      card.classList.toggle('folded', folded);
      fold.setAttribute('aria-expanded', String(!folded));
      fold.textContent = folded ? '展开' : '收起';
    }
    try { if (html && typeof Jobs !== 'undefined') Jobs.paint(); } catch (e) {}
    $('#s-nobrief').hidden = !!html || !!$('#s-gloss');
    paintBriefTab();
  }
  // 速览好了 / 更新了：只重画卡片和章节小标题，不整页重画（不打断播放和搜索）
  function briefChanged(busy) {
    paintBrief(busy);
    paintChapters();
    if (s.brief) $('#s-topicbar')?.remove();
    if (hasTerms()) $('#s-gloss')?.remove();
  }
  // 刚下课自动整理的那一次：学生多半马上合上 iPad / 切到别的 App，页面被系统挂起、请求断掉。
  // 记下这期间页面有没有进过后台；因为这个失败的，回到前台 / 连上网以后自己再整理一次（只一次），不用学生回来对着报错再点
  let briefAuto = null;   // { hid, used, off }
  const visible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
  function retryBriefWhenBack() {
    const go = () => {
      if (!visible() || navigator.onLine === false) return;
      document.removeEventListener('visibilitychange', go); window.removeEventListener('online', go);
      setTimeout(() => { if (onPage() && !s.brief && !recNow() && !Brief.running(id)) startBrief(); }, 1500);
    };
    document.addEventListener('visibilitychange', go); window.addEventListener('online', go);
    go();
  }
  function startBrief(isAuto) {
    if (!hasBrief) return;
    briefErr = '';
    if (briefAuto && briefAuto.off) briefAuto.off();
    briefAuto = null;
    if (isAuto === true) {
      const a = briefAuto = { hid: !visible(), used: false, off: null };
      const mark = () => { if (!visible()) a.hid = true; };
      document.addEventListener('visibilitychange', mark);
      a.off = () => document.removeEventListener('visibilitychange', mark);
    }
    let p = null;
    try { p = Brief.generate(s, course); } catch (e) { briefErr = e.message || String(e); }
    briefRun = p;
    paintBrief(p ? true : false);
    // 正常情况下结果走 tkb-brief 事件；这里再兜一次底，免得卡在「正在整理」
    if (p && p.then) p.then(
      b => { if (onPage() && briefRun === p) { if (b && typeof b === 'object') s.brief = b; briefChanged(false); } },
      e => { if (onPage() && briefRun === p) { briefErr = briefErr || (e && e.message) || String(e); paintBrief(false); } });
  }
  // 「老师交代的事」复制成纯文字（带课程名和录音日期），方便贴进日历 / 备忘录
  async function copyTodos() {
    let txt = '';
    try { txt = Brief.todosText(s, course); } catch (e) {}
    if (!txt) return;
    try { await navigator.clipboard.writeText(txt); toast('已复制，可以贴进日历或备忘录'); }
    catch (e) { toast('复制失败，长按文字手动复制'); }
  }
  // 速览里的术语记进这门课的「专业词」：只加还没有的，原来填的一个不动
  async function saveTerms(btn) {
    if (!course || btn.disabled) return;
    let added = [], full = false;
    btn.disabled = true;
    try {
      const saved = await DB.patch('courses', course.id, cur => {
        const have = Array.isArray(cur.glossary) ? cur.glossary : [];
        added = Brief.newTerms(s, cur);   // 以库里最新的为准：别处刚加过的不重复加
        if (!added.length) return false;
        if (have.length + added.length > 200) { full = true; added = []; return false; }
        cur.glossary = have.concat(added);
      });
      if (!saved) { toast('这门课已经被删除了'); return; }
      if (full) { toast('这门课的专业词已经很多了（上限 200 个）。先去课程设置里删掉一些不用的，再来记。', 7000); return; }
      if (!added.length) { toast('这些术语已经都在这门课的专业词里了'); return; }
      course.glossary = saved.glossary;
      try { await loadCourses(); } catch (e) {}
      // 说实话：默认的「整理听写 + 仅听写」上课时用不到专业词（整理听写不带词表，见 live.js 的 hints()；仅听写不翻译）
      toast(`加了 ${added.length} 个英文词到「${course.name}」的专业词。以后这门课选「逐字听写」或开中文同传时会参考它们，课后用录音补转也会；默认的「整理听写 + 仅听写」上课时用不上。在课程设置的「专业词」里可以改。`, 9000);
    } catch (e) { toast('没记成：' + (e.message || e) + '。再点一次试试', 6000); }
    finally { if (btn.isConnected) btn.disabled = false; }
  }
  const onBrief = e => {
    if (!onPage()) { if (location.hash.slice(1) !== 'session-' + id || !caps.isConnected) offBrief(); return; }
    const d = e.detail || {};
    if (d.id !== id) return;
    const a = briefAuto; briefAuto = null;
    if (a && a.off) a.off();
    if (tab !== 'brief') briefNews = d.brief ? '好了' : d.aborted ? '' : '没整理成';
    if (d.brief) { s.brief = d.brief; briefErr = ''; if (hasChapters()) s.topics = s.brief.chapters.map(({ t, title }) => ({ t, title })); briefChanged(false); if (tab !== 'brief') toast('速览整理好了，点上面的「速览」看'); }
    else if (d.error && d.net && a && !a.used && !d.aborted && !s.brief && (a.hid || navigator.onLine === false)) {
      // 自动整理时切到了后台 / 断了网，而且确实是连接断了或等太久没回应（d.net，见 brief.js）：不弹报错，等回来自己再整理一次。
      // 接口明确报了错（key 不对、余额不足、服务出错）的不在这里，走下面照常报错：那种再试一次也是白花钱
      a.used = true;
      briefErr = '刚才切到后台（或者断网）时连接断了。回到这一页、连上网以后会自动再整理一次，不用点';
      paintBrief(false);
      retryBriefWhenBack();
    }
    else if (d.error) {
      briefErr = String(d.error); paintBrief(false);
      // 卡片可能被收起或滚出屏幕了：再弹一句，免得点了以后像没反应。自己点「停止」的不用弹
      // Claude 没额度、又没人顶的（d.spent）：再点也没用，报错里已经说了该填什么，别再叫人点
      if (!d.aborted) toast((s.brief ? '速览没更新成：' : '速览没整理成：') + briefErr.replace(/[。.\s]+$/, '') + '。' + (s.brief ? '旧的还在' + (d.spent ? '。' : '，可以再点一次。') : d.spent ? '' : '可以再点一次「整理速览」。'), 7000);
    }
  };
  const onLeave = () => { if (location.hash.slice(1) !== 'session-' + id) offBrief(); };
  function offBrief() {
    document.removeEventListener('tkb-brief', onBrief);
    window.removeEventListener('hashchange', onLeave);
    if (sessionBriefOff === offBrief) sessionBriefOff = null;
  }
  if (hasBrief) {
    document.addEventListener('tkb-brief', onBrief);
    window.addEventListener('hashchange', onLeave);
    sessionBriefOff = offBrief;
    briefHost.addEventListener('click', e => {
      const hit = sel => e.target.closest(sel);
      const tref = hit('.tref[data-t]'), term = hit('.chip[data-q]'), q = hit('[data-ask]');
      if (tref) seekTo(tref.dataset.t);
      else if (term) fillSearch(term.dataset.q);
      else if (q) openAsk(q.dataset.ask);
      else if (hit('#bf-go, #bf-redo, #bf-update')) { if (!Brief.running(id)) startBrief(); }
      else if (hit('#bf-stop')) { const b = hit('#bf-stop'); b.disabled = true; b.textContent = '正在停…'; try { Brief.stop(id); } catch (err) {} }
      else if (hit('#bf-copy-todos')) copyTodos();
      else if (hit('#bf-terms-save')) saveTerms(hit('#bf-terms-save'));
      else if (hit('#bf-fold')) {
        const card = $('#s-brief', briefHost), folded = !card.classList.contains('folded');
        try { localStorage.setItem('tingkeben.briefFold', folded ? '1' : '0'); } catch (err) {}
        paintBrief();
      }
    });
    // 「老师交代的事」每条的勾、「加进截止」：只写这段录音的 todoEdits（todos.js），写完把卡片重画一遍
    if (typeof Todos !== 'undefined') Todos.bind(briefHost, {
      sid: id, session: s,
      items: () => Todos.collect([s], course ? [course] : []),
      after: saved => { if (!onPage()) return; if (saved) s.todoEdits = saved.todoEdits; paintBrief(); },
      hear: x => { if (x.t != null) seekTo(x.t); },
    });
    let wanted = false, auto = false, running = false;
    try { wanted = !!Brief.wanted(id); running = !!Brief.running(id); auto = wanted && !running && !recordingNow && !!Brief.auto(s); } catch (e) {}
    if (auto) startBrief(true); else paintBrief(running);
  }

  // 断网空档：用本机存着的录音让 AI 重听一遍补上（按钮只在回看页加，capHTML 不动）
  const gapBtns = () => $$('[data-gapfix]', caps);
  const gapIdle = g => g.fixTried ? '再听一次' : '用录音补上这段';
  // 正在重听的那一处：按钮变成能点的「停止」（请求挂住时不至于只能刷新页面）
  const gapStopBtn = b => { b.disabled = false; b.dataset.gapstop = '1'; b.textContent = '正在重听… 点这里停止'; };
  if (canRefill && s.hasAudio && audioHere && !recordingNow) {
    rows.forEach((row, i) => {
      const g = s.segments[i];
      if (!g.gap || !g.id) return;
      let busy = false; try { busy = !!Retranscribe.running(g.id); } catch (e) {}
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'btn small noprint'; b.dataset.gapfix = g.id;
      b.textContent = gapIdle(g);
      if (busy) { gapBusy++; b.dataset.busy = '1'; }   // 上次进这页时开始的补转还在跑：跑完那边会重画这页
      (row.lastElementChild || row).append(b);
    });
    if (gapBusy) { gapBtns().forEach(b => { if (b.dataset.busy && gapCtls.has(id)) gapStopBtn(b); else { b.disabled = true; if (b.dataset.busy) b.textContent = '正在重听…'; } }); const all = $('#s-gapall'); if (all) all.disabled = true; lockEdit(); }
  } else $('#s-gapall')?.remove();
  async function fixGaps(ids) {
    if (!canRefill || gapBusy) return;
    if (editing) { toast('先点「保存修改」，再来补这段'); return; }
    if (!Settings.load().geminiKey) { askForKey('用录音补转要用 Gemini', '还没填 Gemini 的 API key（免费的就行）。填好以后回到这一页再点一次。'); return; }
    if (navigator.onLine === false) { toast('现在没联网，补转要联网。连上网后再点一次。', 5000); return; }
    let list = [];
    try { list = Retranscribe.gaps(s).filter(x => ids.includes(x.id)); } catch (e) {}
    if (!list.length) return;
    const all = $('#s-gapall'), allText = all ? all.textContent : '';
    gapBusy = list.length; lockEdit();
    gapBtns().forEach(b => { b.disabled = true; });
    if (all) all.disabled = true;
    let added = 0, ok = 0, goneN = 0, err = null;
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    if (ctl) gapCtls.set(id, ctl);
    for (let i = 0; i < list.length; i++) {
      const b = gapBtns().find(x => x.dataset.gapfix === list[i].id);
      if (b) { if (ctl) gapStopBtn(b); else b.textContent = '正在重听…'; }
      if (all && list.length > 1) all.textContent = `正在重听 ${i + 1} / ${list.length}…`;
      try { const r = await Retranscribe.run(s, list[i], ctl ? { signal: ctl.signal } : {}); added += Number(r && r.added) || 0; if (r && r.gone) goneN++; ok++; }
      catch (e) { err = e; break; }
      if (b && b.isConnected) { delete b.dataset.gapstop; b.disabled = true; b.textContent = '补好了'; }
    }
    if (gapCtls.get(id) === ctl) gapCtls.delete(id);
    gapBusy = 0;
    if (err && err.name === 'AbortError') toast(ok ? `已停止。前面补上的 ${added} 句都留着，这一处的转写没有改动。` : '已停止，转写没有改动。', 6000);
    else if (err) toast((ok ? `补上了 ${added} 句，后面的没补成：` : '没补成：') + (err.message || err), 8000);
    else toast(added ? `补上了 ${added} 句` : goneN === ok ? '这处空档已经在别处处理过了，这就刷新页面' : '重新听了这段录音，没有听到讲话', 5000);
    if (location.hash.slice(1) !== 'session-' + id) return;
    if (ok || !caps.isConnected) {
      // 转写变了（或者这页中途被重画过）：整页重画一次，尽量留在原来的位置
      if ($('#s-caps')?.classList.contains('editing')) { toast('补好了。保存完修改后重新打开这页就能看到', 6000); return; }
      const y = window.scrollY;
      await renderSession(id);
      window.scrollTo(0, y);
      document.dispatchEvent(new CustomEvent('tkb-chat', { detail: { key: 'sessions:' + id, facts: 1 } }));   // 开着的「问这段录音」：句数跟着变
      return;
    }
    gapBtns().forEach(b => { b.disabled = false; delete b.dataset.gapstop; const g = s.segments.find(x => x.id === b.dataset.gapfix); b.textContent = g ? gapIdle(g) : '用录音补上这段'; });
    if (all) { all.disabled = false; all.textContent = allText; }
    lockEdit();
  }
  caps.addEventListener('click', e => {
    const b = e.target.closest('[data-gapfix]'); if (!b || b.disabled) return;
    if (b.dataset.gapstop) { const c = gapCtls.get(id); if (c) { b.disabled = true; b.textContent = '正在停…'; c.abort(); } return; }
    fixGaps([b.dataset.gapfix]);
  });
  const gapAll = $('#s-gapall'); if (gapAll) gapAll.onclick = () => fixGaps(gapsLeft.map(g => g.id).filter(Boolean));

  // 从别的页面（笔记里问 AI 的回答）点时间跳过来的：跳到那一句
  let jt = null;
  try { if (typeof SessionJump !== 'undefined') jt = SessionJump.take(id); } catch (e) {}
  if (jt != null) { jumpTo(jt); if (s.hasAudio) SessionPlayer.seek(jt); }
}

/* ---------- 设置 ---------- */
/* Claude 的一档模型（主力 / 照着做的 / 快的 / 深入回答）。存空字符串 = 用默认的，以后默认换新模型时跟着换 */
function claudeTier(tier, label, hint) {
  const now = Claude.modelOf(tier), def = ClaudePrompts.MODELS[tier], list = Object.keys(Claude.MODELS);
  if (!list.includes(now)) list.push(now);   // 别处带过来的、表里没有的模型：照样显示出来，别悄悄换掉
  const text = m => { const p = Claude.MODELS[m]; return p ? `${m === def ? '默认 · ' : ''}${p.name}（$${p.price.in} / $${p.price.out}）` : m; };   // 「默认」写在最前面：手机上下拉框窄，后半截会被截掉
  return `<div class="field"><label for="cl-${tier}">${label}</label><select id="cl-${tier}">${list.map(m => `<option value="${m === def ? '' : esc(m)}" ${m === now ? 'selected' : ''}>${esc(text(m))}</option>`).join('')}</select><span class="hint">${hint}</span></div>`;
}
function renderSettings(cat = '') {
  const s = Settings.load();
  const keyField = (id, label, val, hint) => `
    <div class="field"><label for="${id}">${label}</label>
      <div class="keyrow"><input id="${id}" type="password" autocomplete="off" spellcheck="false" value="${esc(val)}" placeholder="粘贴 API key"><button class="btn small" data-show="${id}">显示</button><button class="btn small" data-test="${id}">测试</button></div>
      <span class="hint">${hint}</span><div class="result" id="${id}-r"></div></div>`;
  view.innerHTML = `
    <div class="head"><div><h1>设置</h1><div class="meta">${Sync.vaultEnabled() ? '本机已开启 AI 设置与 API key 云同步。' : 'API key 默认保存在本机，可在「云同步」里单独开启密钥同步。'}</div></div></div>
    <div class="settings">
      <section class="card pad">
        <div class="row" style="justify-content:space-between"><h2>这台设备</h2><span class="pill">${{ ipad: 'iPad 版', desktop: 'Mac 版', phone: '手机版' }[Device.kind]}</span></div>
        <p>iPad 版：侧边栏能收起、工作台竖屏上下分屏、默认打开画板、按钮更大。一般自动识别，认错了可以在这里改。</p>
        <div class="seg" role="radiogroup" aria-label="设备">${[['auto', '自动识别'], ['desktop', 'Mac'], ['ipad', 'iPad']].map(([v, l]) => `<button data-dev="${v}" class="${Device.choice() === v ? 'on' : ''}">${l}${v === 'auto' ? `（${{ ipad: 'iPad', desktop: 'Mac', phone: '手机' }[Device.detected]}）` : ''}</button>`).join('')}</div>
        <h2 style="margin-top:18px">外观</h2>
        <p>深色模式下页面和笔记画布变暗，手写颜色显示时会自动提亮；课件 PDF 保持白纸，方便看原件。每台设备各自设置。</p>
        <div class="seg theme-seg" role="radiogroup" aria-label="外观">${[
          ['auto', '跟随系统', '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8M12 17v4"/></svg>'],
          ['light', '浅色', '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>'],
          ['dark', '深色', '<svg viewBox="0 0 24 24"><path d="M20 14.5A8.5 8.5 0 019.5 4a8.5 8.5 0 1010.5 10.5z"/></svg>'],
        ].map(([v, l, ic]) => `<button data-theme="${v}" role="radio" aria-checked="${(s.theme || 'auto') === v}" class="${(s.theme || 'auto') === v ? 'on' : ''}">${ic}${l}</button>`).join('')}</div>
      </section>
      <section class="card pad">
        <div class="row" style="justify-content:space-between"><h2>课表与上课提醒</h2><button class="btn small" id="set-sched">管理课表</button></div>
        <p>填好每周的上课时间，首页会显示下一节课；开课前 10 分钟提醒你开录，录音自动归到那门课。</p>
        <label class="switch"><input type="checkbox" id="set-remind" ${Schedule.remindOn() ? 'checked' : ''}>开课前 10 分钟提醒（浏览器要允许通知；听课本开着才有效）</label>
      </section>
      <section class="card pad">
        <h2>Gemini（实时转写 + 翻译 + 扫描件识别）</h2>
        <p>在 <a href="https://aistudio.google.com/apikey" target="_blank" rel="noopener">Google AI Studio</a> 免费申请，新 key 以 AQ. 开头。</p>
        ${keyField('k-gemini', 'Gemini API key', s.geminiKey, '')}
        <div class="two" style="margin-top:14px">
          <div class="field"><label for="m-live">实时转写模型</label><input id="m-live" type="text" list="dl-live" value="${esc(s.liveModel)}"></div>
          <div class="field"><label for="m-smart">扫描件识别模型</label><input id="m-smart" type="text" list="dl-gem" value="${esc(s.geminiSmartModel)}"></div>
          <div class="field"><label for="l-lang">老师说的语言</label><select id="l-lang">${['en-GB', 'en-US', 'en-IN', 'ms-MY', 'cmn-Hans-CN', 'yue-Hant-HK', 'auto'].map(c => `<option value="${c}" ${s.liveLanguage === c ? 'selected' : ''}>${langLabel(c)}</option>`).join('')}</select></div>
          <div class="field"><label for="l-mode">转写方式</label><select id="l-mode"><option value="SMART" ${s.liveMode === 'SMART' ? 'selected' : ''}>整理版（去掉 um、uh，数字格式化；识别时不用关键词）</option><option value="VERBATIM" ${s.liveMode === 'VERBATIM' ? 'selected' : ''}>逐字版（保留原话；识别时用关键词）</option></select></div>
        </div>
        <div class="two" style="margin-top:14px">
          <div class="field"><label for="d-mode">草稿翻译（老师说几个词就先出灰色中文）</label>
            <select id="d-mode">
              <option value="free" ${(s.draftMode || 'free') === 'free' ? 'selected' : ''}>免费：Chrome 内置翻译（Mac 的 Chrome 可用）</option>
              <option value="claude" ${s.draftMode === 'claude' ? 'selected' : ''}>Claude Haiku（付费，iPad 也能用），额度用完换 DeepSeek</option>
              <option value="deepseek" ${s.draftMode === 'deepseek' ? 'selected' : ''}>DeepSeek（付费，iPad 也能用）</option>
              <option value="off" ${s.draftMode === 'off' ? 'selected' : ''}>关闭</option>
            </select>
            <div class="row" style="gap:8px;margin-top:4px"><button class="btn small" id="d-dl">下载 Chrome 内置翻译</button><span class="hint" id="d-st"></span></div>
          </div>
          <div class="field"><label for="t-pace">正式翻译节奏</label>
            <select id="t-pace">
              <option value="balanced" ${(s.translatePace || 'balanced') === 'balanced' ? 'selected' : ''}>均衡（推荐） · 额度宽裕时一句一翻；快用完时自动改成两句一起翻</option>
              <option value="fast" ${s.translatePace === 'fast' ? 'selected' : ''}>极速：一句一翻，最快但最费额度</option>
              <option value="saver" ${s.translatePace === 'saver' ? 'selected' : ''}>省额度 · 等 3 句或约 8 秒再提交翻译</option>
            </select><span class="hint">「均衡」在 Claude Haiku 能帮忙时（填了 Claude key、还有额度）一句一翻；没有它的话，要至少两个免费服务能用、今天还剩 1000 次以上才一句一翻，不够时两句一起翻。选了「只用 DeepSeek」时一直是两句一起翻。灰色草稿（Chrome 内置翻译）不受影响，照样马上出来</span></div>
          <div class="field"><label for="w-max">老师一直不停时，最多几秒强制翻一次</label><input id="w-max" type="number" min="3" max="20" value="${s.maxWaitSec || 6}"><span class="hint">越小中文越及时，但句子会被切得更碎；建议 5–8</span></div>
        </div>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="s-micraw" ${s.micRaw ? 'checked' : ''}>关掉麦克风降噪（老师离得远、字幕漏词时试试，下次录音生效）</label>
        <div class="field" style="margin-top:8px"><label for="s-mic">麦克风</label><div class="row"><select id="s-mic" class="grow"><option value="">系统默认麦克风</option>${s.micId ? `<option value="${esc(s.micId)}" selected>上次选的麦克风</option>` : ''}</select><button class="btn small" id="s-mic-scan">列出麦克风</button></div><span class="hint">Mac 外接了麦克风或者用 AirPods 时可以在这里选</span></div>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="s-auto-study" ${s.autoStudy === true ? 'checked' : ''}>每次生成笔记后，都自动出重点和测验题（默认关；一般在「生成」窗口里按需勾选就行）</label>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="s-audio" ${s.saveAudio ? 'checked' : ''}>同时保存录音（之后可以下载回听，1 小时约 115MB）</label>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="s-autobrief" ${s.autoBrief !== false ? 'checked' : ''}><span>下课后自动整理「课后速览」（<span id="s-autobrief-ai"></span>；关掉后可以在录音页手动点）</span></label>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="s-catchup" ${s.liveCatchup !== false ? 'checked' : ''}><span>上课点「没听懂」时，马上用中文说说老师刚才一两分钟在讲什么（<span id="s-catchup-ai"></span>）</span></label>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="s-autodiff" ${s.autoDiff !== false ? 'checked' : ''}>导入课件后自动标出「最难的 3 页」（一次导入最多扫 8 份）</label>
        <label class="switch" style="margin-top:8px"><input type="checkbox" id="l-enonly2" ${s.liveEnglishOnly !== false ? 'checked' : ''}>录音只保留转写原文，不生成中文翻译</label>
        <div class="row" style="margin-top:12px"><button class="btn small" id="t-live">测试实时转写连接</button><div class="result" id="t-live-r"></div></div>
      </section>
      <section class="card pad">
        <h2>课堂翻译</h2>
        <div class="guard-row">
          ${classTranslationGuard('set')}
          <div class="hint" id="set-policy" role="status"></div>
        </div>
        <p>这个开关仅保存在本机，不影响笔记和问 AI。模型池按下方顺序尝试已配置的服务，超时、限流或出错时会尝试下一家。上课时第一家 1.2 秒还没出字，会同时再问另一家，谁先翻好用谁，两次都算次数。已有请求无法撤回。</p>
        <p><a href="#settings~ai">调整草稿、翻译节奏和听写语言</a></p>
        <div class="field" style="margin-bottom:12px"><label for="t-prov">翻译方式</label><select id="t-prov">
          <option value="pool" ${!['claude', 'deepseek'].includes(s.translateProvider) ? 'selected' : ''}>模型池（先用免费的，按顺序尝试）</option>
          <option value="claude" ${s.translateProvider === 'claude' ? 'selected' : ''}>只用 Claude Haiku（付费），额度用完换 DeepSeek</option>
          <option value="deepseek" ${s.translateProvider === 'deepseek' ? 'selected' : ''}>只用 DeepSeek</option>
        </select></div>
        <div class="pool" id="pool"></div>
        <div class="field" style="margin-top:12px"><label for="p-fb">模型池服务不可用时</label><select id="p-fb">
          <option value="deepseek" ${(s.poolFallback || 'deepseek') === 'deepseek' ? 'selected' : ''}>尝试 DeepSeek（付费，受上方开关限制）</option>
          <option value="local" ${s.poolFallback === 'local' ? 'selected' : ''}>改用 Chrome 内置翻译（免费，质量差一些，iPad 不能用）</option>
          <option value="pause" ${s.poolFallback === 'pause' ? 'selected' : ''}>暂停翻译，只保留原文</option>
        </select></div>
        <div id="haiku-row" style="margin-top:12px" hidden>
          <label class="switch"><input type="checkbox" id="s-classclaude" ${s.classClaude === true ? 'checked' : ''}>免费的忙不过来时用 Claude Haiku（付费）</label>
          <div class="hint" id="s-classclaude-st"></div>
        </div>
      </section>
      <section class="card pad" id="text-ai">
        <h2>文字 AI 用哪家</h2>
        <p>管整理笔记、问 AI、重点和测验、课后速览、课上没跟上、课件翻译这些写字的功能。导入扫描件时的识图、导入后自动判断难度也用这一家，会自动花一点钱。上课的实时转写和中文翻译、用录音补转、识别手写不归这里管。</p>
        <div class="field"><label for="t-text">平时用</label><select id="t-text"><option value="claude">Claude，额度用完自动换 DeepSeek</option><option value="deepseek">只用 DeepSeek</option></select></div>
        <div class="row" style="margin-top:10px"><span class="hint grow" id="t-text-st" role="status"></span><button class="btn small primary" id="t-text-go" hidden>换成 Claude</button><button class="btn small" id="t-text-retry" hidden>现在就试试 Claude</button></div>
      </section>
      <section class="card pad" id="claude-set">
        <h2>Claude</h2>
        <p>到 <a href="https://platform.claude.com" target="_blank" rel="noopener">platform.claude.com</a> 注册、充值，再建一个 API key 贴到下面。有些 claude.ai 会员每月送 API 额度，要先去 claude.ai 的「设置 → Billing」领，领到了就不用另外充。</p>
        ${keyField('k-claude', 'Claude API key', s.claudeKey, '默认只存在这台设备里。点「测试」会真的发一次最小的请求，花不到一分钱人民币。')}
        <p class="hint" style="margin:14px 0 0">整理一份笔记大约 0.2 到 0.7 美元，一节课的速览约 0.1 到 0.2 美元，问 AI 连着问每次 2 到 5 美分（估算）。括号里是每一百万 token 的美元单价：前面是它读的，后面是它写的。</p>
        <div class="two" style="margin-top:8px">
          ${claudeTier('main', '主力', '要想明白、写得好的：整理笔记、讲义、问 AI、速览、重点和测验、复盘。Opus 5.6 要求账号开着 30 天数据保留（一般默认就开着），报错说没开时换成 Opus 5.5，价钱一样')}
          ${claudeTier('plain', '照着做的', '照着材料搬、不用多想的：课件翻译、识图、判断难度、挑生词、音标')}
          ${claudeTier('fast', '快的', '课上没跟上、「老师刚才问了什么」、查单词，要马上出字。换成 Sonnet 或 Opus 会先想再写，课上可能等不及')}
          ${claudeTier('deep', '深入回答', '只在问 AI 的「回答方式」里选了「深入」时用。默认和主力是同一个型号，只是想得更久')}
        </div>
        <div class="two" style="margin-top:14px">
          <div class="field"><label for="cl-cap">每月最多花多少（美元）</label><input id="cl-cap" type="number" inputmode="decimal" min="1" step="1" value="${Claude.budget(s).cap}" ${s.claudeBudgetOff ? 'disabled' : ''}>
            <label class="switch" style="font-size:13px"><input type="checkbox" id="cl-cap-on" ${s.claudeBudgetOff ? '' : 'checked'}>到了就不再用 Claude，换 DeepSeek</label>
            <span class="hint">到 80% 提醒一次。这是每台设备各记各的估算，Mac 和 iPad 加起来可能会超；真的没额度了，Claude 会直接拒绝，听课本也会自动换 DeepSeek。</span></div>
          <div class="field"><label for="cl-day">每月几号重新算</label><input id="cl-day" type="number" inputmode="numeric" min="1" max="31" step="1" value="${s.claudeResetDay || 1}">
            <span class="hint">会员送的额度按到账日算：在 platform.claude.com 的 Billing 里看「Promotional credits」哪天到期，就填几号。那个月没有这一天，就算到月底。</span></div>
        </div>
        <p class="hint" style="margin:10px 0 0">账号里另外充过钱、或者开了自动充值（auto-reload）的话，送的额度用完会接着扣那笔钱。不想多花，就在 Billing 里把自动充值关掉。</p>
        <div class="hint" id="cl-spent" style="margin-top:10px"></div>
        <div class="hint" id="cl-last" style="margin-top:6px"></div>
      </section>
      <section class="card pad">
        <h2>DeepSeek（备用）</h2>
        <p>Claude 的额度用完时，由它自动顶上；没填 Claude key 的话，写字的功能就一直用它。</p>
        ${keyField('k-deepseek', 'DeepSeek API key', s.deepseekKey, '在 platform.deepseek.com 申请，按用量付费')}
        <div class="two" style="margin-top:10px">
          <div class="field"><label for="m-ds">模型</label><input id="m-ds" type="text" list="dl-ds" value="${esc(s.deepseekModel)}"><span class="hint">deepseek-flash = V4.1-Flash-1017</span></div>
          <label class="switch" style="align-self:end;padding-bottom:10px"><input type="checkbox" id="ds-think" ${s.deepseekThinking ? 'checked' : ''}>先思考再写（更准，慢一点）</label>
        </div>
      </section>
      <section class="card pad" id="cloud">
        <div class="row" style="justify-content:space-between"><h2>云服务（跨设备同步）</h2><span class="pill ${Sync.mode() === 'cloud' ? 'ok' : 'mute'}" id="cl-st">${Sync.mode() === 'cloud' ? '已登录' : '未登录'}</span></div>
        <p>登录后同步课程、课件、笔记、手写和录音转写。录音音频留在本机。</p>
        ${Sync.mode() === 'cloud' ? `<div class="row"><span class="hint">账号：<b>${Sync.account().role === 'owner' ? '云服务主人' : esc(Sync.account().user || '（旧版登录，重新登录一次可看到账号信息）')}</b> · ${esc(s.cloudUrl)}</span></div>
          <div class="hint" id="cl-usage"></div>
          <label class="switch"><input type="checkbox" id="cl-vault" ${Sync.vaultEnabled() ? 'checked' : ''}>同步 AI 设置和 API key</label>
          <p class="hint">仅在信任的云服务上开启。服务管理员可以查看上传的密钥。关闭后停止本机同步，云端已有的副本会保留。</p>
          <div class="row" style="margin-top:8px"><button class="btn small primary" id="cl-sync">立即同步</button><button class="btn small" id="r2-all">全部课件下载到本机</button>${Sync.account().role === 'owner' ? '<button class="btn small" id="cl-admin">邀请朋友 / 管理账号</button>' : ''}${Sync.account().role === 'user' ? '<button class="btn small" id="cl-pwd">改密码</button>' : ''}<button class="btn small ghost" id="cl-out">退出登录</button><span class="hint" id="r2-info"></span></div>`
          : `<div class="row"><button class="btn primary" id="cl-login">登录</button><button class="btn small" id="cl-guide">一步步教我建</button><button class="btn ghost small" id="cl-reg">我有邀请码</button></div>
          <div class="hint">云服务要自己建一个：用自己的 Cloudflare 账号，免费额度 10 GB，大约 15 分钟，数据只在你自己手里。点「一步步教我建」，里面有完整教程。不登录也能正常用，只是不在设备之间同步。</div>`}
      </section>
      <section class="card pad" id="r2">
        <details><summary style="font-weight:600;cursor:pointer">高级：不用云服务，直接连 R2（要在每台设备填 key）</summary>
        <div class="row" style="justify-content:flex-end"><span class="pill ${Sync.mode() === 'r2' ? 'ok' : 'mute'}" id="r2-st">${Sync.mode() === 'r2' ? '已设置' : '未设置'}</span></div>
        <p>Mac 和 iPad 之间自动同步课程、课件、笔记、画板手写和录音转写（录音音频不同步）。直接连你自己的存储桶，不经过别的服务器；key 只存在这台设备里。</p>
        <details ${Sync.ready() ? '' : 'open'}><summary style="font-weight:600;cursor:pointer">第一次设置（Mac 上做一次，约 10 分钟）</summary>
          <ol class="steps">
            <li>打开 <a href="https://dash.cloudflare.com/sign-up" target="_blank" rel="noopener">Cloudflare</a> 注册（可以用 Gmail），左边菜单进 <b>R2 对象存储</b>，按提示开通。开通要绑一张卡或 PayPal，免费额度内（10 GB）不扣钱（不确定会不会先预授权一小笔）。</li>
            <li>点「创建存储桶」，名字填 <code>tingkeben</code>，位置选「自动」或亚太。</li>
            <li>回到 R2 首页 →「管理 API 令牌」→「创建 API 令牌」：权限选 <b>对象读和写</b>，只给 <code>tingkeben</code> 这个桶。创建后会显示 <b>Access Key ID</b> 和 <b>Secret Access Key</b>（只显示一次，马上复制），页面上方还有 <b>Account ID</b>。</li>
            <li>进 tingkeben 桶 →「设置」→「CORS 策略」→「添加 / 编辑」，把下面这段整段粘贴进去保存：
              <pre class="cors" id="r2-cors">${esc(Sync.CORS(location.origin))}</pre><button class="btn small" id="r2-cors-copy">复制这段</button></li>
            <li>把 Account ID、Access Key ID、Secret Access Key 填到下面，点「测试连接」→「立即同步」。</li>
            <li>iPad：在 Mac 上点「复制设置给另一台设备」，用隔空投送或通用剪贴板发到 iPad，在 iPad 的听课本设置里点「粘贴设置」，所有 API key 一次填好。</li>
          </ol>
        </details>
        <div class="two" style="margin-top:10px">
          <div class="field"><label for="r2-acct">Account ID</label><input id="r2-acct" type="text" autocomplete="off" spellcheck="false" value="${esc(s.r2Account)}" placeholder="32 位字母数字"></div>
          <div class="field"><label for="r2-bucket">存储桶名字</label><input id="r2-bucket" type="text" autocomplete="off" spellcheck="false" value="${esc(s.r2Bucket)}"></div>
          <div class="field"><label for="r2-id">Access Key ID</label><input id="r2-id" type="password" autocomplete="off" spellcheck="false" value="${esc(s.r2KeyId)}"></div>
          <div class="field"><label for="r2-secret">Secret Access Key</label><input id="r2-secret" type="password" autocomplete="off" spellcheck="false" value="${esc(s.r2Secret)}"></div>
        </div>
        <div class="row" style="margin-top:10px">
          <button class="btn small" id="r2-test">测试连接</button>
          <button class="btn small primary" id="r2-sync">立即同步</button>
          <button class="btn small" id="r2-all2" title="默认只在打开课件时才下载，这里可以一次全部下到本机（离线也能看）">全部课件下载到本机</button>
          <span class="hint" id="r2-info2"></span>
        </div>
        <div class="row" style="margin-top:8px">
          <button class="btn small ghost" id="mv-copy">复制设置给另一台设备</button>
          <button class="btn small ghost" id="mv-paste">粘贴设置</button>
          <span class="hint">会带上所有 API key，只发给你自己的设备</span>
        </div>
      
        </details>
      </section>
      <section class="card pad" id="costs"></section>
      <section class="card pad">
        <h2>数据</h2>
        <p>数据存在这台设备里；在「设置 → 云同步」登录后会自动同步到另一台设备。也可以手动导出备份。</p>
        <div class="row"><button class="btn small" id="b-export">导出备份</button><label class="btn small">导入备份<input type="file" id="b-import" accept=".json" hidden></label><span class="hint" id="b-usage"></span></div>
      </section>
    </div>
    <datalist id="dl-live"><option value="gemini-3.5-transcribe-live"></datalist>
    <datalist id="dl-gem"><option value="gemini-3.5-flash-lite"><option value="gemini-3.1-flash-lite"><option value="gemini-3.8-flash"><option value="gemini-3.6-flash"></datalist>
    <datalist id="dl-ds"><option value="deepseek-flash"><option value="deepseek-v4-pro"></datalist>`;

  const bind = (sel, key, fn = v => v) => { const el = $(sel); el.addEventListener('change', () => { Settings.save({ [key]: fn(el.type === 'checkbox' ? el.checked : el.value) }); toast('已保存'); }); };
  bind('#k-gemini', 'geminiKey', v => v.trim()); bind('#k-deepseek', 'deepseekKey', v => v.trim());
  bind('#k-claude', 'claudeKey', v => v.trim());
  for (const [tier, field] of Object.entries(Claude.TIERS)) bind('#cl-' + tier, field);
  bind('#cl-cap-on', 'claudeBudgetOff', on => !on);
  // 上限：空着算默认的 100；填了但不到 1 的按 1 存，并且说一声（填 0 的人是想少花，不能悄悄变成 100）
  $('#cl-cap').addEventListener('change', e => {
    const t = e.target.value.trim(), n = Number(t), low = t !== '' && n < 1;
    Settings.save({ claudeBudget: low ? 1 : n || 100 });
    if (low) toast('最低 1 美元，已经按 1 存了。一点都不想花，就把上面的 Claude key 清空，全部改用 DeepSeek。', 7000); else toast('已保存');
  });
  bind('#cl-day', 'claudeResetDay', v => Math.max(1, Math.min(31, Math.round(Number(v)) || 1)));
  // 文字 AI 现在到底是谁在写、为什么
  const paintText = () => {
    const st = Settings.load(), now = AI.textAI(st), has = !!st.claudeKey, ds = !!st.deepseekKey, want = st.textProvider !== 'deepseek', b = Claude.budget(st), empty = claudeEmpty(st);
    $('#t-text').value = want ? 'claude' : 'deepseek';
    $('#t-text-go').hidden = want || !has;
    $('#t-text-retry').hidden = !want || Claude.state(st) !== 'out';
    const o = Claude.outInfo(), again = o && empty.startsWith('Claude 说') ? `，${new Date(o.retryAt).toLocaleString('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' })} 自动再试` : '';
    const spare = '还没填 DeepSeek key：填一个备用，Claude 的额度用完时就能自动接上。';
    $('#t-text-st').textContent = !want ? (ds ? '你选了只用 DeepSeek，现在写字的功能都用它。' + (has ? 'Claude 的 key 留着，想用就点右边。' : '') : has ? '你选了只用 DeepSeek，但还没填它的 key，现在什么都写不了。填一个，或者点右边换成 Claude。' : '还没填 DeepSeek 的 key，在下面填。')
      : !has ? (ds ? '还没填 Claude 的 key，所以现在用 DeepSeek。在下面填好 Claude key，就会自动换过去。' : '两家的 key 都还没填。先填 Claude 的；DeepSeek 便宜，可以当备用，也可以只填它。')
      : empty ? (ds ? `${empty}${again}。现在由 DeepSeek 顶着，恢复以后自动换回 Claude。` : `${empty}${again}。现在没有人能顶上，写字的功能先停着：在下面填一个 DeepSeek key，马上就能接着用。`)
      : '现在写字的功能都用 Claude。' + (ds ? '额度用完会自动换成 DeepSeek。' : spare);
    // 上面「讲课录音」那一栏里两个开关的说明：换了一家，价钱也跟着变
    $('#s-autobrief-ai').textContent = now.id === 'claude' ? '用 Claude，一节课约 0.1 到 0.2 美元' : '用 DeepSeek，一节课约几分钱';
    $('#s-catchup-ai').textContent = now.id === 'claude' ? '用 Claude 里「快的」那一档，每点一次不到 1 美分。没填 key 或关掉以后，点「没听懂」只记位置' : '用 DeepSeek，每点一次不到 1 分钱；和「课堂翻译不用 DeepSeek」那个开关无关。没填 DeepSeek key 或关掉以后，点「没听懂」只记位置';
    $('#cl-cap').value = b.cap; $('#cl-cap').disabled = !b.on; $('#cl-day').value = st.claudeResetDay || 1;
    $('#cl-spent').textContent = has || b.spent ? `这台设备上，这一期花了${b.spent ? Claude.about(b.spent) : ' $0'}${b.on ? `，上限 $${b.cap}` : '，没有设上限'}，${b.nextText}重新算。明细在「设置 → 用量和费用」。` : '';
    const bad = Claude.lastError();
    $('#cl-last').innerHTML = bad ? `<details><summary>最近一次出错（${esc(new Date(bad.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }))}）</summary>${esc(bad.message)}${bad.detail ? `<br>详情（给开发者看）：${esc(bad.detail)}` : ''}</details>` : '';
  };
  const useText = id => {
    Settings.save({ textProvider: id }); paintText();
    toast(id === 'deepseek' ? '已换成只用 DeepSeek' : AI.textAI().id === 'claude' ? '已换成 Claude，从下一次生成开始用' : '已保存。现在还轮不到 Claude，原因写在下面', 4000);
  };
  $('#t-text').onchange = e => useText(e.target.value);
  $('#t-text-go').onclick = () => useText('claude');
  $('#t-text-retry').onclick = () => { Claude.retryNow(); paintText(); refreshPolicy(); renderPool(); toast(Settings.load().deepseekKey ? '下一次会先试 Claude；它还是说没额度的话，会自动再换回 DeepSeek。' : '下一次会先试 Claude。它还是说没额度的话，要先充值，或者在下面填一个 DeepSeek key 备用。', 6000); };
  for (const id of ['#k-claude', '#k-deepseek', '#cl-cap', '#cl-cap-on', '#cl-day']) $(id).addEventListener('change', paintText);
  paintText();
  bind('#m-live', 'liveModel', v => v.trim()); bind('#m-smart', 'geminiSmartModel', v => v.trim());
  const setSched = $('#set-sched'); if (setSched) setSched.onclick = () => scheduleModal();
  const setRemind = $('#set-remind'); if (setRemind) setRemind.onchange = async e => {
    if (!e.target.checked) { Schedule.setRemind(false); return; }
    const p = await Schedule.askNotify(); Schedule.setRemind(true);
    if (p === 'denied') toast('浏览器通知被拒绝了，只能在页面里提醒', 6000);
    else if (p !== 'granted') toast('已开启。这个浏览器发不了系统通知（iPad 要先「添加到主屏幕」），只会在听课本页面里弹提示', 7000);
  };
  bind('#m-ds', 'deepseekModel', v => v.trim()); bind('#ds-think', 'deepseekThinking');
  bind('#l-lang', 'liveLanguage'); bind('#l-mode', 'liveMode'); bind('#s-audio', 'saveAudio'); bind('#s-micraw', 'micRaw'); bind('#t-prov', 'translateProvider'); bind('#d-mode', 'draftMode'); bind('#t-pace', 'translatePace'); bind('#s-auto-study', 'autoStudy'); bind('#s-autobrief', 'autoBrief'); bind('#s-catchup', 'liveCatchup'); bind('#s-mic', 'micId'); bind('#s-autodiff', 'autoDiff'); bind('#l-enonly2', 'liveEnglishOnly');
  $('#t-pace').addEventListener('change', () => Settings.save({paceChosen:true}));
  $('#s-mic-scan').onclick = async () => {
    try {
      const st = await navigator.mediaDevices.getUserMedia({ audio: true }); st.getTracks().forEach(t => t.stop());
      const devs = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === 'audioinput');
      const cur = Settings.load().micId;
      $('#s-mic').innerHTML = '<option value="">系统默认麦克风</option>' + devs.map(d => `<option value="${esc(d.deviceId)}" ${d.deviceId === cur ? 'selected' : ''}>${esc(d.label || '麦克风')}</option>`).join('');
      toast(`找到 ${devs.length} 个麦克风`);
    } catch (e) { toast(e && e.name === 'NotFoundError' ? '没找到麦克风：检查一下有没有插好 / 连上' : e && e.name === 'NotAllowedError' ? '没有麦克风权限：到浏览器或系统设置里允许听课本用麦克风' : '麦克风打不开：' + (e && e.message || e), 6000); }
  };
  bind('#w-max', 'maxWaitSec', v => Math.max(3, Math.min(20, Number(v) || 6)));
  const dst = $('#d-st'), ddl = $('#d-dl');
  const showLocal = async () => {
    const a = AI.localReady() ? 'available' : await AI.localAvailability();
    dst.textContent = { available: '已就绪 ✓', downloadable: '还没下载（约几十 MB，下载一次就行）', downloading: '下载中…', unsupported: '这个浏览器不支持（iPad / Safari 选 Claude Haiku、DeepSeek，或者关闭）' }[a] || a;
    ddl.hidden = a === 'available' || a === 'unsupported';
  };
  showLocal();
  ddl.onclick = () => {
    dst.textContent = '下载中…';
    AI.prepareLocalTranslator(p => { dst.textContent = `下载中 ${Math.round(p * 100)}%`; }).then(t => { if (t) { toast('Chrome 内置翻译已就绪'); } else toast('下载失败，稍后再试'); showLocal(); });
  };
  bind('#p-fb', 'poolFallback');
  bind('#set-guard','blockClassDeepSeek');
  const refreshPolicy = () => {
    $('#set-policy').textContent = classTranslationHint(Settings.load());
    $('#p-fb').disabled = ['claude', 'deepseek'].includes(Settings.load().translateProvider);
    paintHaiku();
  };
  // Haiku 开关：没填 Claude key 时开不了，写明去哪填；已经开着的随时能关
  const paintHaiku = () => {
    const st = Settings.load(), box = $('#s-classclaude'), key = !!st.claudeKey?.trim(), only = { deepseek: '只用 DeepSeek', claude: '只用 Claude Haiku' }[st.translateProvider], empty = claudeEmpty(st);
    $('#haiku-row').hidden = !AI.poolStatus().some(p => p.kind === 'claude');
    box.disabled = (!key || !!only) && !box.checked;
    $('#s-classclaude-st').innerHTML = '默认开，排在 DeepSeek 前面，算进 Claude 的每月上限。一节 50 分钟的课全靠它翻，估计约 1 毛美元，课越长越多。只管上课和课后的翻译，和「课堂翻译不用 DeepSeek」那个开关无关；上面选了「暂停翻译，只保留原文」也照样会用它，不想用就关掉这里。只在这台设备上生效。'
      + (!key ? '<br>还没填 Claude key，现在不会用它。去 <a href="#settings~ai">设置 → AI 和 API key</a> 的 Claude 那一栏填。' : only ? `<br>翻译方式选了「${only}」，这个开关现在不起作用。` : empty ? `<br>${empty}，现在不会用它。` + (Claude.state(st) === 'cap' ? '想接着用，到 <a href="#settings~ai">设置 → AI 和 API key</a> 把每月上限调高。' : '去充值，或者等每月送的额度到；充好以后，到 <a href="#settings~ai">设置 → AI 和 API key</a> 点「现在就试试 Claude」。') : '');
  };
  bind('#s-classclaude','classClaude');
  $('#s-classclaude').addEventListener('change', () => renderPool());
  $('#k-claude').addEventListener('change', () => renderPool());
  for (const id of ['#set-guard','#t-prov','#p-fb','#d-mode','#t-pace','#k-deepseek','#k-claude','#cl-cap','#cl-cap-on','#s-classclaude']) $(id)?.addEventListener('change', refreshPolicy);
  $('#pool').addEventListener('change',refreshPolicy);
  refreshPolicy();
  renderPool();
  renderCosts();
  bindR2();
  $$('.theme-seg [data-theme]').forEach(b => b.onclick = () => {
    const v = b.dataset.theme; Settings.save({ theme: v }); if (window.__tkTheme) window.__tkTheme(v);
    $$('.theme-seg [data-theme]').forEach(x => { x.classList.toggle('on', x === b); x.setAttribute('aria-checked', x === b ? 'true' : 'false'); });
  });
  $$('[data-dev]').forEach(b => b.onclick = () => { Device.setChoice(b.dataset.dev); toast('已切换，正在重新打开…'); setTimeout(() => location.reload(), 500); });
  settingsCategories(cat);
  $$('[data-show]').forEach(b => b.onclick = () => { const i = $('#' + b.dataset.show); i.type = i.type === 'password' ? 'text' : 'password'; b.textContent = i.type === 'password' ? '显示' : '隐藏'; });
  $$('[data-test]').forEach(b => b.onclick = async () => {
    const id = b.dataset.test, r = $('#' + id + '-r');
    // 先保存输入框里的值
    const v = $('#' + id).value.trim(), field = { 'k-gemini': 'geminiKey', 'k-deepseek': 'deepseekKey', 'k-claude': 'claudeKey' }[id];
    // 框是空的、本机却存着 key：是在别的标签页填的，这一页还没刷新。拿存着的去测，别把它清掉（想删 key，清空输入框本身就会存）
    if (v || !Settings.load()[field]) Settings.save({ [field]: v }); else $('#' + id).value = Settings.load()[field];
    r.className = 'result'; r.textContent = '测试中…'; b.disabled = true;
    try {
      if (id === 'k-gemini') {
        const names = await AI.testGemini(); const st = Settings.load();
        const want = [st.geminiFastModel, st.geminiSmartModel, st.liveModel];
        const missing = want.filter(m => !names.includes(m));
        r.className = 'result ' + (missing.length ? 'bad' : 'ok');
        r.textContent = missing.length ? `key 可用，但这些模型你的账号用不了：${missing.join('、')}。可用的有：${names.filter(n => /flash|live|transcribe/.test(n)).slice(0, 12).join('、')}` : `可用 ✓（找到 ${names.length} 个模型，包括设置里的 3 个）`;
      } else if (id === 'k-claude') {
        paintText();
        const t = await Claude.test();
        r.className = 'result ok'; r.textContent = `可用 ✓ ${t.name} 有回应，这次花了${Claude.about(t.usd)}。${Settings.load().textProvider === 'deepseek' ? '不过上面选的是「只用 DeepSeek」，要用它就点「换成 Claude」。' : ''}`;
      } else {
        const { names, balance } = await AI.testDeepseek();
        r.className = 'result ok'; r.textContent = `可用 ✓ 模型：${names.join('、')}${balance ? ` · 余额 ${balance.total_balance} ${balance.currency}` : ''}`;
      }
    } catch (e) {
      r.className = 'result bad'; r.textContent = e.message;
      if (e.detail) r.insertAdjacentHTML('beforeend', `<details><summary class="hint">详情（给开发者看）</summary><div class="hint">${esc(e.detail)}</div></details>`);
    }
    if (id !== 'k-gemini') { paintText(); refreshPolicy(); renderPool(); }   // 测通了、或者被告知没额度，上面写的「现在是谁在写」都会变
    b.disabled = false;
  });
  $('#t-live').onclick = () => {
    const r = $('#t-live-r'); r.className = 'result'; r.textContent = '连接中…';
    if (!Settings.load().geminiKey) { r.className = 'result bad'; r.textContent = '先填 Gemini key'; return; }
    const t = new LiveTranscriber({ vocab: [], onStatus: st => { if (st === 'live') { r.className = 'result ok'; r.textContent = '实时转写可以用 ✓'; t.stopping = true; try { t.ws.close(); } catch (e) {} } }, onError: m => { r.className = 'result bad'; r.textContent = m; } });
    t.start();
    setTimeout(() => { if (r.textContent === '连接中…') { r.className = 'result bad'; r.textContent = '10 秒内没连上：检查 key，或者你的账号暂时用不了这个实时模型'; t.stopping = true; try { t.ws && t.ws.close(); } catch (e) {} } }, 10000);
  };
  $('#b-export').onclick = exportBackup;
  $('#b-import').onchange = e => { const f = e.target.files[0]; if (f) importBackup(f); };
  navigator.storage?.estimate?.().then(est => { $('#b-usage') && ($('#b-usage').textContent = `已用 ${fmtSize(est.usage || 0)}`); }).catch(() => {});
}

/* 免费模型池：每家一行，按优先顺序 */
const poolPill = p => !p.hasKey ? ['mute', '没填 key'] : p.kind === 'claude' && p.off ? ['mute', '没打开'] : p.out ? ['warn', '没额度了'] : p.capped ? ['warn', '到每月上限'] : !p.model ? ['mute', '没填型号'] : p.gone ? ['warn', '型号已下架'] : p.cooling ? ['warn', '暂停中'] : ['ok', '可用'];
function renderPool() {
  const box = $('#pool'); if (!box) return;
  const s = Settings.load();
  box.innerHTML = AI.poolStatus().map((p, i) => {
    const shared = p.shareKey ? `用 ${p.shareKey} 的 key（这个模型有自己单独的免费额度）` : p.id === 'deepseek' ? '正式翻译可使用已配置的 DeepSeek 密钥，课堂限制优先。' : p.kind === 'claude' ? '用 Claude 的 key。开关在下面：「免费的忙不过来时用 Claude Haiku」。' : '';
    const [tone, state] = poolPill(p);
    return `
    <div class="prow ${p.off ? 'off' : ''}" data-id="${p.id}">
      <div class="pnum">${i + 1}</div>
      <div class="pmain">
        <div class="row" style="gap:8px"><strong>${esc(p.label)}</strong><span class="hint">${esc(p.note)}</span>
          <span class="grow"></span>
          <span class="pill ${tone}">${state}</span>
          <span class="hint" style="font-variant-numeric:tabular-nums">今天 ${p.today}${p.rpd < 1e8 ? ' / ' + p.rpd : ''} 次</span></div>
        ${shared ? `<div class="hint">${shared}</div>` : `
        <div class="keyrow" style="margin-top:6px"><input type="password" data-key="${p.keyField}" value="${esc(s[p.keyField] || '')}" placeholder="粘贴 ${esc(p.label)} API key" autocomplete="off" spellcheck="false">
          <a class="btn small" href="${p.signup}" target="_blank" rel="noopener">去申请</a></div>`}
        <div class="row" style="gap:8px;margin-top:6px">
          ${p.kind === 'claude' ? '' : `<input type="text" data-model="${p.modelField}" value="${esc(p.model)}" placeholder="${p.defModel ? '' : '请填你账号里能用的型号'}" style="max-width:260px;min-height:34px;font-family:var(--mono);font-size:13px" aria-label="${esc(p.label)} 模型">`}
          <button class="btn small" data-ptest="${p.id}">测试</button>
          ${p.paid ? '' : `<label class="switch" style="font-size:13px"><input type="checkbox" data-poff="${p.id}" ${p.off ? '' : 'checked'}>启用</label>`}
          <span class="result" data-pres="${p.id}"></span>
        </div>
      </div>
    </div>`;
  }).join('');
  const repill = el => {
    const row = el.closest('.prow'), now = row && AI.poolStatus().find(x => x.id === row.dataset.id), pill = row && $('.pill', row);
    if (now && pill) { const [tone, state] = poolPill(now); pill.className = 'pill ' + tone; pill.textContent = state; }
  };
  $$('[data-key]', box).forEach(i => i.onchange = () => { Settings.save({ [i.dataset.key]: i.value.trim() }); toast('已保存'); renderPool(); });
  $$('[data-model]', box).forEach(i => i.onchange = () => {
    Settings.save({ [i.dataset.model]: i.value.trim() }); toast('已保存');
    // 换了型号，「型号已下架」「没填型号」马上跟着变。只改这一格，整块重画的话正要点的「测试」会点空
    repill(i);
  });
  $$('[data-poff]', box).forEach(c => c.onchange = () => { const off = Object.assign({}, Settings.load().poolOff || {}); off[c.dataset.poff] = !c.checked; Settings.save({ poolOff: off }); renderPool(); });
  $$('[data-ptest]', box).forEach(b => b.onclick = async () => {
    const p = AI.POOL.find(x => x.id === b.dataset.ptest), r = $(`[data-pres="${p.id}"]`, box);
    r.className = 'result'; r.textContent = '测试中…'; b.disabled = true;
    const t0 = performance.now();
    try {
      const out = await AI.translateWith(p, { items: [{ id: 's0', en: 'So when you record the bit side, the debit side, the accounting equation must still balance.' }], context: [], glossary: {}, courseName: 'MMD1010 Accounting 101', vocab: ['debit', 'accounting equation'] });
      r.className = 'result ok'; r.textContent = `✓ ${Math.round(performance.now() - t0)} 毫秒：${out.items[0].zh}`;
      AI.revive(p.id); repill(b);   // 现在翻得通：之前歇着的（型号下架、限流）马上能用
    } catch (e) { r.className = 'result bad'; r.textContent = e.message; }
    b.disabled = false;
  });
}

/* 云同步设置 */
/* 登录云服务的窗口（设置页和主页都用） */
function cloudLoginModal(after, startTab) {
  const s = Settings.load();
  let tab = startTab || 'login';
  const url0 = s.cloudUrl || DEFAULT_CLOUD;
  const close = modal('', () => {});
  const box = $('#modal-box');
  const paint = () => {
    const reg = tab === 'reg';
    box.innerHTML = `<h2>${reg ? '用邀请码注册' : '登录听课本云服务'}</h2>
      <div class="row"><button class="btn small ${reg ? '' : 'primary'}" id="cl-t1">登录</button><button class="btn small ${reg ? 'primary' : ''}" id="cl-t2">我有邀请码，注册</button></div>
      ${reg ? '<div class="field"><label for="cl-inv">邀请码</label><input id="cl-inv" type="text" autocomplete="off" spellcheck="false" placeholder="例如 ABCDE-FGH23"></div>' : ''}
      <div class="field"><label for="cl-url">云服务网址</label><input id="cl-url" type="url" autocomplete="url" spellcheck="false" value="${esc(url0)}" placeholder="https://tingkeben-cloud.你的名字.workers.dev"><span class="hint">${reg ? '给你邀请码的人会一起告诉你' : '你自己建的 Worker 的网址。还没建？看「帮助 → 云服务说明」'}</span></div>
      <div class="field"><label for="cl-name">用户名</label><input id="cl-name" type="text" autocomplete="username" autocapitalize="off" spellcheck="false" value="${reg ? '' : esc(s.cloudUser || '')}" placeholder="${reg ? '自己定：3–20 位小写字母、数字' : '自己建的云服务：留空'}"></div>
      <div class="field"><label for="cl-pw">密码</label><input id="cl-pw" type="password" autocomplete="${reg ? 'new-password' : 'current-password'}" placeholder="${reg ? '至少 8 位' : ''}"></div>
      ${reg ? '<div class="field"><label for="cl-pw2">再输一次密码</label><input id="cl-pw2" type="password" autocomplete="new-password"></div>' : ''}
      ${reg ? '<div class="hint">密码记好：对方看不到你的密码，忘了只能请对方重置。</div>' : ''}
      <div class="hint">登录后只同步学习资料。API key 需在「设置 → 云同步」单独开启。</div>
      <div class="hint" id="cl-msg"></div>
      <div class="row" style="justify-content:flex-end"><button class="btn" id="cl-x">取消</button><button class="btn primary" id="cl-go">${reg ? '注册并登录' : '登录'}</button></div>`;
    const msg = t => { $('#cl-msg', box).textContent = t; };
    $('#cl-x', box).onclick = close;
    $('#cl-t1', box).onclick = () => { tab = 'login'; paint(); };
    $('#cl-t2', box).onclick = () => { tab = 'reg'; paint(); };
    const pw = $('#cl-pw', box);
    (reg ? $('#cl-inv', box) : url0 ? pw : $('#cl-url', box)).focus();
    const go = async () => {
      const url = $('#cl-url', box).value, p = pw.value, name = $('#cl-name', box).value;
      if (!url || !p) { msg('网址和密码都要填'); return; }
      if (reg && !$('#cl-inv', box).value.trim()) { msg('要填邀请码'); return; }
      if (reg && !name.trim()) { msg('要定一个用户名'); return; }
      if (reg && p !== $('#cl-pw2', box).value) { msg('两次输入的密码不一样'); return; }
      const b = $('#cl-go', box); b.disabled = true; msg(reg ? '注册中…' : '登录中…');
      try {
        if (reg) await Sync.register(url, $('#cl-inv', box).value, name, p);
        else await Sync.login(url, p, name);
        close(); toast('登录成功，正在同步课程。API key 同步已关闭。', 5000);
        await loadCourses(); after ? after() : route();
      } catch (e) { msg('✗ ' + e.message); b.disabled = false; }
    };
    $('#cl-go', box).onclick = go;
    $$('input', box).forEach(i => i.onkeydown = e => { if (e.key === 'Enter') go(); });
  };
  paint();
}

/* 云服务主人：发邀请码、看每个人用了多少、停用账号 */
function cloudAdminModal() {
  const close = modal('<h2>邀请朋友 / 管理账号</h2><div class="hint">读取中…</div>', () => {});
  const box = $('#modal-box');
  const inviteText = code => `听课本云服务邀请\n1. 打开听课本 → 设置 → 云同步 →「我有邀请码，注册」\n2. 邀请码：${code}\n3. 用户名和密码自己定（密码至少 8 位）。密码我看不到，忘了告诉我，我帮你重置。\n云服务网址（一般已经填好）：${Sync.account().url}`;
  const showCode = c => c.slice(0, 5) + '-' + c.slice(5);
  const load = async (flash) => {
    let d;
    try { d = await Sync.api('/admin/overview'); }
    catch (e) { box.innerHTML = `<h2>邀请朋友 / 管理账号</h2><p style="color:var(--danger)">${esc(e.message)}</p><div class="row" style="justify-content:flex-end"><button class="btn" id="ad-x">关闭</button></div>`; $('#ad-x', box).onclick = close; return; }
    const total = d.ownerBytes + d.users.reduce((n, u) => n + u.usedBytes, 0);
    box.innerHTML = `<h2>邀请朋友 / 管理账号</h2>
      <p style="margin:0">每个邀请码只能注册一个账号。朋友的课件和笔记存在你的云端、和你的分开放，但占你的空间（Cloudflare R2 免费 10 GB，现在一共用了 ${fmtSize(total)}，其中你自己 ${fmtSize(d.ownerBytes)}）。</p>
      <div class="row" style="align-items:end">
        <div class="field" style="flex:1"><label for="ad-note">给谁（备注）</label><input id="ad-note" type="text" maxlength="40" placeholder="例如：小陈"></div>
        <div class="field"><label for="ad-q">空间上限</label><select id="ad-q"><option value="512">500 MB</option><option value="1024" selected>1 GB</option><option value="2048">2 GB</option><option value="5120">5 GB</option></select></div>
        <button class="btn primary" id="ad-new">生成邀请码</button>
      </div>
      <div id="ad-flash">${flash || ''}</div>
      ${d.invites.length ? `<h3 style="margin:10px 0 4px">还没用的邀请码</h3>${d.invites.map(i => `<div class="row" style="justify-content:space-between"><span><code>${showCode(i.code)}</code> <span class="hint">${esc(i.note)} · ${i.quotaMB >= 1024 ? i.quotaMB / 1024 + ' GB' : i.quotaMB + ' MB'}</span></span><span><button class="btn small" data-copy="${i.code}">复制邀请</button> <button class="btn small ghost" data-del="${i.code}">作废</button></span></div>`).join('')}` : ''}
      <h3 style="margin:10px 0 4px">已注册的账号（${d.users.length}）</h3>
      ${d.users.length ? d.users.map(u => `<div class="row" style="justify-content:space-between"><span><b>${esc(u.name)}</b> <span class="hint">${esc(u.note)} · 用了 ${fmtSize(u.usedBytes)} / ${u.quotaMB >= 1024 ? u.quotaMB / 1024 + ' GB' : u.quotaMB + ' MB'}${u.disabled ? ' · <span style="color:var(--danger)">已停用</span>' : ''}</span></span><span><button class="btn small" data-reset="${esc(u.name)}">重置密码</button> <button class="btn small ghost" data-toggle="${esc(u.name)}" data-on="${u.disabled ? 1 : 0}">${u.disabled ? '恢复' : '停用'}</button></span></div>`).join('') : '<div class="hint">还没有人注册。</div>'}
      <div class="hint">停用 = 对方登录不了、同步停掉，数据还留在云端，可以恢复。用量大约 10 分钟更新一次。</div>
      <div class="row" style="justify-content:flex-end"><button class="btn" id="ad-x">关闭</button></div>`;
    $('#ad-x', box).onclick = close;
    const copy = async code => { try { await navigator.clipboard.writeText(inviteText(showCode(code))); toast('邀请已复制，发给朋友就行'); } catch (e) { toast('复制失败，手动抄邀请码：' + showCode(code), 8000); } };
    $('#ad-new', box).onclick = async () => {
      const b = $('#ad-new', box); b.disabled = true;
      try { const j = await Sync.api('/admin/invite', 'POST', { note: $('#ad-note', box).value.trim(), quotaMB: Number($('#ad-q', box).value) }); await copy(j.code); await load(`<div class="hint" style="color:var(--ok, green)">新邀请码 <code>${j.show}</code> 已复制到剪贴板，连同使用步骤一起，直接粘贴发给朋友。</div>`); }
      catch (e) { toast(e.message, 6000); b.disabled = false; }
    };
    $$('[data-copy]', box).forEach(b => b.onclick = () => copy(b.dataset.copy));
    $$('[data-del]', box).forEach(b => confirmClick(b, '确认作废', async () => { try { await Sync.api('/admin/invites/' + b.dataset.del, 'DELETE'); await load(); } catch (e) { toast(e.message, 6000); } }));
    $$('[data-toggle]', box).forEach(b => confirmClick(b, b.dataset.on === '1' ? '确认恢复' : '确认停用', async () => { try { await Sync.api('/admin/users/' + b.dataset.toggle, 'POST', { disabled: b.dataset.on !== '1' }); await load(); } catch (e) { toast(e.message, 6000); } }));
    $$('[data-reset]', box).forEach(b => confirmClick(b, '确认重置', async () => {
      try { const j = await Sync.api('/admin/users/' + b.dataset.reset, 'POST', { resetPassword: true }); await load(`<div class="hint">${esc(b.dataset.reset)} 的临时密码：<code>${j.tempPassword}</code>（只显示这一次。发给对方，让对方登录后在「设置 → 云同步 → 改密码」换掉）</div>`); }
      catch (e) { toast(e.message, 6000); }
    }));
  };
  load();
}
function cloudPasswordModal() {
  modal(`<h2>改云服务密码</h2>
    <div class="field"><label for="cp-old">原密码</label><input id="cp-old" type="password" autocomplete="current-password"></div>
    <div class="field"><label for="cp-new">新密码（至少 8 位）</label><input id="cp-new" type="password" autocomplete="new-password"></div>
    <div class="hint">改完后，你的其他设备要用新密码重新登录一次。</div><div class="hint" id="cp-msg"></div>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="cp-go">改密码</button></div>`, (box, close) => {
    $('#cp-go', box).onclick = async () => {
      try { await Sync.changePassword($('#cp-old', box).value, $('#cp-new', box).value); close(); toast('密码改好了'); }
      catch (e) { $('#cp-msg', box).textContent = '✗ ' + e.message; }
    };
  });
}
const DEFAULT_CLOUD = ''; // 不预填任何人的云服务：每个人用自己建的

function bindR2() {
  const cl = $('#cl-login'); if (cl) cl.onclick = () => cloudLoginModal(() => renderSettings('sync'));
  const cr = $('#cl-reg'); if (cr) cr.onclick = () => cloudLoginModal(() => renderSettings('sync'), 'reg');
  const cg = $('#cl-guide'); if (cg) cg.onclick = () => setupGuide(2);
  const ca = $('#cl-admin'); if (ca) ca.onclick = cloudAdminModal;
  const cw = $('#cl-pwd'); if (cw) cw.onclick = cloudPasswordModal;
  const cu = $('#cl-usage'); if (cu) Sync.me().then(m => { if (!cu.isConnected) return; cu.textContent = '云端已用 ' + fmtSize(m.usedBytes) + (m.quotaMB ? ' / 上限 ' + (m.quotaMB >= 1024 ? m.quotaMB / 1024 + ' GB' : m.quotaMB + ' MB') : '') + '（约 10 分钟更新一次）'; if (m.role === 'owner' && !$('#cl-admin')) renderSettings(); }).catch(() => {});
  const co = $('#cl-out'); if (co) co.onclick = () => modal(`<h2>退出登录</h2><p style="margin:0">这台设备不再自动同步。课件和笔记还留在这台设备上。</p><label class="switch"><input type="checkbox" id="lo-k" checked>同时清掉这台设备上的 API key（借别人电脑用的话一定要勾）</label><div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="lo-go">退出</button></div>`, (box, close) => { $('#lo-go', box).onclick = () => { Sync.logout($('#lo-k', box).checked); close(); toast('已退出云服务'); renderSettings('sync'); }; });
  const cs = $('#cl-sync'); if (cs) cs.onclick = async () => { cs.disabled = true; await Sync.syncNow({ onProgress: t => { const i = $('#r2-info'); if (i) i.textContent = t; } }); cs.disabled = false; };
  const vault = $('#cl-vault');
  if (vault) vault.onchange = () => {
    if (!vault.checked) { Sync.disableVault(); toast('已停止本机密钥同步，云端已有副本保留'); return; }
    vault.checked = false;
    modal(`<h2>开启 AI 设置和密钥同步</h2>
      <p>云服务为 ${esc(Sync.account().url)}。服务管理员可查看同步的 API key。开启后，本机修改的 AI 设置和密钥也会自动上传。</p>
      <p>选择首次同步的方向。使用云端设置会替换本机对应配置，上传本机设置会覆盖已有云端配置。</p>
      <div class="row"><button class="btn" data-close>取消</button>
        <button class="btn" id="vault-download">使用云端设置</button>
        <button class="btn" id="vault-upload">上传本机设置</button></div>`, (box, close) => {
      const apply = async direction => {
        const buttons = $$('button', box);
        buttons.forEach(b => b.disabled = true);
        try {
          await Sync.enableVault(direction);
          close(); toast('本机已开启 AI 设置和密钥同步');
          if (vault.isConnected) renderSettings('sync');
        } catch (e) { toast(e.message, 6000); buttons.forEach(b => b.disabled = false); }
      };
      $('#vault-download', box).onclick = () => apply('download');
      confirmClick($('#vault-upload', box), '确认覆盖云端设置', () => apply('upload'));
    });
  };
  const info = $('#r2-info') || $('#r2-info2'); if (!info) return;
  const paint = st => { if (!info.isConnected) { Sync.listeners.delete(paint); return; } info.textContent = st.running ? '同步中…' : st.err ? '上次出错：' + st.err : st.at ? '上次同步 ' + fmtDate(st.at) : ''; };
  Sync.listeners.add(paint); paint(Sync.status());
  [['#r2-acct', 'r2Account'], ['#r2-bucket', 'r2Bucket'], ['#r2-id', 'r2KeyId'], ['#r2-secret', 'r2Secret']].forEach(([id, k]) => $(id).addEventListener('change', e => { Settings.save({ [k]: e.target.value.trim() }); paint(Sync.status()); }));
  $('#r2-cors-copy').onclick = async () => { try { await navigator.clipboard.writeText($('#r2-cors').textContent); toast('已复制，粘贴到 R2 的 CORS 策略里'); } catch (e) { toast('复制失败，手动选中复制'); } };
  const info2 = $('#r2-info2');
  $('#r2-test').onclick = async () => { const b = $('#r2-test'); b.disabled = true; const info = info2; info.textContent = '测试中…'; try { await Sync.test(); info.textContent = '✓ 连接正常，可以同步'; Sync.start(); } catch (e) { info.textContent = '✗ ' + e.message; } b.disabled = false; };
  $('#r2-sync').onclick = async () => { const b = $('#r2-sync'); b.disabled = true; await Sync.syncNow({ onProgress: t => { info2.textContent = t; } }); b.disabled = false; paint(Sync.status()); };
  const dlAll = $('#r2-all') || $('#r2-all2'); if (dlAll) dlAll.onclick = async () => { const b = dlAll; b.disabled = true; try { const n = await Sync.downloadAll(t => { info.textContent = '下载 ' + t; }); toast(n ? `下载了 ${n} 个课件` : '课件都已经在本机了'); } catch (e) { toast(e.message, 6000); } b.disabled = false; paint(Sync.status()); };
  $('#mv-copy').onclick = async () => { try { await navigator.clipboard.writeText(Sync.exportSettings()); toast('已复制。用隔空投送或通用剪贴板发到 iPad，再点「粘贴设置」', 5000); } catch (e) { modal(`<h2>复制下面这段</h2><textarea readonly style="min-height:120px">${esc(Sync.exportSettings())}</textarea><div class="row" style="justify-content:flex-end"><button class="btn" data-close>好</button></div>`); } };
  $('#mv-paste').onclick = () => modal(`<h2>粘贴设置</h2><textarea id="mv-t" style="min-height:120px" placeholder="TKB1:……"></textarea><div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="mv-go">导入</button></div>`, (box, close) => {
    navigator.clipboard?.readText?.().then(t => { if (/^TKB1:/.test(t)) $('#mv-t', box).value = t; }).catch(() => {});
    $('#mv-go', box).onclick = () => { try { const n = Sync.importSettings($('#mv-t', box).value); close(); toast(`导入了 ${n} 项设置`); renderSettings(); if (Sync.ready()) { Sync.start(); Sync.syncNow(); } } catch (e) { toast('格式不对，要粘贴以 TKB1: 开头的那一段'); } };
  });
}

/* 用量与费用看板 */
const PURPOSE = { notes: '生成笔记', study: '重点 / 卡片 / 测验', prep: '课前包', chat: '问 AI', catchup: '课上没跟上', brief: '课后速览', recap: '录音总结 / 手写', doctr: '课件翻译', docex: '课件讲解', ocr: '识别扫描件', translate: '课堂正式翻译', draft: '草稿翻译', other: '其他' };
/* Claude 单独一栏。没填过 key、也没用过的人看不到这一栏 */
function claudeCosts(row) {
  const s = Settings.load(), b = Claude.budget(s), c = row.claude || {};
  if (!s.claudeKey && !b.spent && !c.calls) return '';
  const tk = n => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n || 0));
  const label = { ...PURPOSE, translate: '课堂翻译（Haiku）', draft: '草稿翻译（Haiku）', test: '测试 key', cut: '刚发出去就停了（估算）' };
  const bars = Object.keys(row).filter(k => k.startsWith('cl_')).map(k => ({ t: label[k.slice(3)] || label.other, r: row[k] })).sort((x, y) => y.r.usd - x.r.usd);
  const top = Math.max(1e-6, ...bars.map(x => x.r.usd)), { from } = Claude.period(s);
  const full = Claude.state(s) === 'out' ? 'Claude 说额度用完了' : b.on && b.spent >= b.cap ? `到上限 $${b.cap} 了` : '';
  return `<div id="cl-costs" style="margin-top:22px;padding-top:16px;border-top:1px solid var(--line)">
    <h2>Claude</h2>
    <div class="cost-tiles">
      <div class="tile"><div class="tk">这一期花了（${from.getMonth() + 1} 月 ${from.getDate()} 日起）</div><div class="tv">${Claude.money(b.spent)}</div>
        ${b.on ? `<div class="bar-track" role="img" aria-label="用了上限的 ${b.pct}%"><i style="width:${Math.min(100, b.pct)}%${b.pct >= 80 ? ';background:var(--danger)' : ''}"></i></div>` : ''}
        <div class="hint">${full ? full + (s.deepseekKey ? '，先用 DeepSeek' : '，先停着') : b.on ? `上限 $${b.cap}，用了 ${b.pct}%` : '没有设上限'} · ${b.nextText}重新算 · <a href="#settings~ai">去调整</a></div></div>
      <div class="tile"><div class="tk">这个月估算费用</div><div class="tv">${Claude.money(c.usd)}</div><div class="hint">${c.calls || 0} 次 · 输入 ${tk(c.in)} · 缓存读 ${tk(c.read)} · 缓存写 ${tk(c.write)} · 输出 ${tk(c.out)}</div></div>
    </div>
    ${bars.length ? `<div class="hint" style="margin:10px 0 4px">这个月花在哪</div><div class="bars">${bars.map(x => `<div class="bar-row"><span>${x.t}</span><div class="bar-track"><i style="width:${Math.max(2, x.r.usd / top * 100)}%"></i></div><b>${x.r.usd < .01 ? '&lt;$0.01' : Claude.money(x.r.usd)}</b><span class="hint">${x.r.calls} 次</span></div>`).join('')}</div>` : '<p class="hint">这个月还没有用过 Claude</p>'}
    <p class="hint">这是估算：按接口每次报回来的用量和官网标价算，以 Claude Console（platform.claude.com）的账单为准。写到一半停掉的，接口没报思考用了多少，会算少一点；刚发出去、对方还没开始回就停掉的，不知道收没收钱，按材料长度估一笔，可能算多。只算这台设备，别的设备另外记。「这一期」从你设的那天算起，「这个月」按日历从 1 号算起，两个数可能不一样。</p>
  </div>`;
}
function renderCosts() {
  const box = $('#costs'); if (!box) return;
  const all = AI.Costs.all(); const months = Object.keys(all).sort().reverse();
  const m = box.dataset.m || months[0] || AI.Costs.month();
  const row = all[m] || {};
  const ds = row.deepseek || {}, live = row.live || {}, gem = row.gemini || {}, pool = row.pool || {};
  const yuan = AI.Costs.yuan(ds);
  const tk = n => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n || 0);
  const purposes = Object.keys(PURPOSE).map(k => ({ k, r: row['ds_' + k] })).filter(x => x.r);
  const maxY = Math.max(0.0001, ...purposes.map(x => AI.Costs.yuan(x.r)));
  const poolRows = AI.POOL.filter(p => pool[p.id]).map(p => ({ label: p.label, n: pool[p.id] }));
  const p = AI.Costs.price();
  box.innerHTML = `
    <div class="row" style="justify-content:space-between"><h2>用量与费用</h2><select id="cs-m" style="width:auto;min-height:34px">${(months.length ? months : [m]).map(x => `<option ${x === m ? 'selected' : ''}>${x}</option>`).join('')}</select></div>
    <div class="cost-tiles">
      <div class="tile"><div class="tk">DeepSeek 估算费用</div><div class="tv">¥${yuan.toFixed(2)}</div><div class="hint">${ds.calls || 0} 次 · 输入 ${tk((ds.miss || 0) + (ds.hit || 0))}（缓存命中 ${tk(ds.hit)}）· 输出 ${tk(ds.out)}</div></div>
      <div class="tile"><div class="tk">Gemini 实时转写</div><div class="tv">${Math.round((live.sec || 0) / 60)} 分钟</div><div class="hint">${live.sessions || 0} 节课 · 按账号计费</div></div>
      <div class="tile"><div class="tk">翻译模型池调用</div><div class="tv">${poolRows.reduce((n, r) => n + r.n, 0)} 次</div><div class="hint">约 ${tk(pool.tokens)} tokens · 不含付费的 DeepSeek 和 Claude</div></div>
      <div class="tile"><div class="tk">Gemini 识别（扫描件 / 手写）</div><div class="tv">${gem.calls || 0} 次</div><div class="hint">按账号计费</div></div>
    </div>
    <p class="hint">仅统计本机记录的用量。DeepSeek 按下方固定单价估算，未区分时段。其他服务可能另行收费，实际金额以各家账单为准。</p>
    ${purposes.length ? `<div class="hint" style="margin:10px 0 4px">DeepSeek 花在哪</div><div class="bars">${purposes.map(x => { const y = AI.Costs.yuan(x.r); return `<div class="bar-row"><span>${PURPOSE[x.k]}</span><div class="bar-track"><i style="width:${Math.max(2, y / maxY * 100)}%"></i></div><b>¥${y.toFixed(2)}</b><span class="hint">${x.r.calls} 次</span></div>`; }).join('')}</div>` : '<p class="hint">这个月还没有用过 DeepSeek</p>'}
    ${poolRows.length ? `<div class="hint" style="margin:10px 0 4px">模型池调用明细</div><div class="chips">${poolRows.map(r => `<span class="chip">${esc(r.label)} <span>${r.n}</span></span>`).join('')}</div>` : ''}
    <details style="margin-top:10px"><summary class="hint">DeepSeek 价格（元 / 百万 tokens，官网调价了就改这里）</summary>
      <div class="row" style="margin-top:8px"><label class="field grow"><span class="hint">输入（没命中缓存）</span><input type="number" step="0.1" id="cs-in" value="${p.miss}"></label><label class="field grow"><span class="hint">输入（命中缓存）</span><input type="number" step="0.01" id="cs-hit" value="${p.hit}"></label><label class="field grow"><span class="hint">输出</span><input type="number" step="0.1" id="cs-out" value="${p.out}"></label></div>
      <p class="hint">可按你的模型和使用时段调整估算单价。</p>
    </details>
    ${claudeCosts(row)}`;
  $('#cs-m', box).onchange = e => { box.dataset.m = e.target.value; renderCosts(); };
  [['#cs-in', 'dsPriceIn'], ['#cs-hit', 'dsPriceHit'], ['#cs-out', 'dsPriceOut']].forEach(([id, k]) => $(id, box).onchange = e => { Settings.save({ [k]: Number(e.target.value) }); renderCosts(); });
}

/* 备份：课程、笔记、录音文字、课件文字（不含原文件和音频，体积小） */
async function exportBackup() {
  const [courses, notes, sessions, files] = await Promise.all(['courses', 'notes', 'sessions', 'files'].map(s => DB.all(s)));
  const data = { app: 'tingkeben', version: 1, exportedAt: new Date().toISOString(), courses, notes, sessions, files: files.map(({ blob, ...f }) => f) };
  download(new Blob([JSON.stringify(data)], { type: 'application/json' }), `听课本备份-${new Date().toISOString().slice(0, 10)}.json`);
  toast('备份已导出（不含原始课件文件和录音音频）', 4000);
}
/* 导入备份：不再整份覆盖。逐条比修改时间，本机没有、或者本机那条比备份旧，才导入；本机更新的跳过。
   以前逐条 DB.put，旧备份会盖掉新改的笔记，还被记成「现在改的」同步到所有设备。
   现在写入时保留备份里原来的修改时间（fromSync），之后的云同步照常按时间比较，旧数据不会顶掉别的设备上更新的版本。
   例外是本机没有的（多半是删掉了、想从备份找回来）：删除在同步里是一条带删除时间的记录，
   旧的修改时间比它早，同步时会被当成「已删」再删一遍，所以这种要把修改时间挪到删除之后（见 ibStamp）。 */
// 本机删过、还没同步出去的删除记录：取出删除时间，并把这条删除记录去掉（不然下次同步还会去云端删它）。
// sync.js 没有对外的接口，只能直接读写它存在 localStorage 的 'tingkeben.tomb'（{ '表/id': 删除时间 }）；
// 以后 sync.js 有了 Sync.untomb 之类的接口应改用它
function takeTomb(st, id) {
  try {
    const k = 'tingkeben.tomb', t = JSON.parse(localStorage.getItem(k) || '{}') || {}, at = Number(t[st + '/' + id]) || 0;
    if (at) { delete t[st + '/' + id]; localStorage.setItem(k, JSON.stringify(t)); }
    return at;
  } catch (e) { return 0; }
}
// 本机没有的记录导回来时用的修改时间。删除记录有两种：本机还没同步出去的（takeTomb 拿得到准确时间），
// 和已经同步到云端的（本机读不到云端索引）。后者一定是在本机上一次同步开始之前就有了
// （本机删的，删了才同步出去；别的设备删的，本机同步时才跟着删掉），所以挪到「上次同步开始」之后就盖得过它。
// 只挪到刚好晚一点、不用「现在」：别的设备在那之后真改过同一条的话，云端那份更新，同步时照样以它为准。
// 从没同步过的设备（新 iPad 先恢复备份）不挪：云端有的以云端为准，免得每条都冒出冲突副本
function ibStamp(st, it) {
  const del = takeTomb(st, it.id), last = typeof Sync !== 'undefined' ? Number(Sync.status().at) || 0 : 0, t = Math.max(del, last);
  return t ? Math.max(it.updatedAt || 0, t + 1) : it.updatedAt;
}
async function importBackup(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'tingkeben') throw new Error('这不是听课本的备份文件');
    const plan = [];   // 要写的，顺序跟原来一样：courses 先写，笔记 / 录音 / 课件挂在课程下面
    let total = 0, skip = 0, gone = 0;   // gone：本机没有的条数
    for (const st of ['courses', 'notes', 'sessions', 'files']) {
      const mine = new Map((await DB.all(st)).map(r => [r.id, r]));
      for (const it of data[st] || []) {
        if (!it || !it.id) continue;   // 坏记录没有 id 也写不进去，不计数
        total++;
        const cur = mine.get(it.id);
        // 老备份里没有 updatedAt 的当作 0：只在本机没有时导入。两边一样新也跳过（就是同一份）
        if (cur && (it.updatedAt || 0) <= (cur.updatedAt || 0)) { skip++; continue; }
        if (!cur) gone++;
        // 备份时正好在生成的笔记：开机扫尾只修本机发起的生成，导进来的不会被修，这里直接改掉，不然一直显示「生成中」。
        // 有正文的是那时的原文（生成开始不再清空），不写 error：笔记页见到 error 会说「内容可能不完整」
        if (st === 'notes' && it.status === 'generating') { if (it.markdown) { it.status = 'done'; it.error = ''; } else { it.status = 'error'; it.error = '备份时这份笔记正在生成，点「重新生成」'; } }
        plan.push([st, it]);
      }
    }
    if (!plan.length) { toast(`备份里共 ${total} 条，本机都已经是一样新或更新的，没有要导入的`, 5000); return; }
    modal(`<h2>导入备份</h2>
      <p>备份里共 <b>${total}</b> 条：</p>
      <p><b>${plan.length}</b> 条会导入（本机没有的，或者本机比备份旧的会被备份里的更新）；<br><b>${skip}</b> 条本机的更新，会跳过、不动。</p>
      ${gone ? `<p>其中 <b>${gone}</b> 条本机没有：删掉过的会恢复回来，开了云同步的话别的设备上也会跟着恢复。</p>` : ''}
      <p class="hint">导入的记录保留备份里原来的修改时间，之后按时间正常同步：别的设备上更新的版本不会被它顶掉。</p>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="ib-go">导入 ${plan.length} 条</button></div>`, (box, close) => {
      $('#ib-go', box).onclick = async () => {
        close();
        let n = 0, late = 0, ok = false;
        try {
          for (const [st, it] of plan) {
            // 弹窗开着的这段时间，同步可能下载了更新的版本、后台生成 / 出复习材料也可能刚写过：写之前再读一次最新的比
            const cur = await DB.get(st, it.id);
            if (cur && (it.updatedAt || 0) <= (cur.updatedAt || 0)) { late++; continue; }
            const rec = Object.assign({}, it);
            // 很老的课件记录里可能还夹着原文件（没搬进 blobs 表的），备份里没有它，别因为导入把原文件弄丢
            if (st === 'files' && cur && cur.blob && !rec.blob) rec.blob = cur.blob;
            if (!cur) rec.updatedAt = ibStamp(st, it);
            await DB.put(st, rec, { fromSync: true }); n++;
          }
          ok = true;
        } catch (e) { toast(`导入到一半出错了（${e.message}）：已导入 ${n} 条，没导入的还是本机原来的`, 6000); }
        // fromSync 写入不会自己排同步，全部写完排一次，让导入的数据按时间戳正常同步
        if (n && typeof Sync !== 'undefined') Sync.schedule();
        if (ok) toast(`导入了 ${n} 条，跳过 ${skip + late} 条（本机的更新）`, 4000);
        await loadCourses().catch(() => {}); route();
      };
    });
  } catch (e) { toast('导入失败：' + e.message, 5000); }
}



/* 设置首页和开屏检查共用：Claude 填了 key，但现在不是它在写的原因。一切正常、或者自己选了只用 DeepSeek 时是空的 */
function claudeIdle(s, now) {
  const empty = s.textProvider === 'deepseek' ? '' : claudeEmpty(s);
  if (empty) return empty + (now.ready ? '，DeepSeek 顶着' : '');
  return !now.ready && !now.lack ? '选了只用 DeepSeek，还没填它的 key' : '';
}
/* 设置分类：首页只放分类卡片，点进去才看到具体设置 */
const SET_CATS = [
  ['device', '外观和设备', '浅色 / 深色 · Mac 版 / iPad 版'],
  ['schedule', '课表与提醒', '每周上课时间、开课前提醒'],
  ['ai', 'AI 和 API key', 'Gemini、Claude、DeepSeek、每月上限'],
  ['translate', '课堂翻译', '模型池、Claude Haiku、DeepSeek'],
  ['sync', '云同步', 'Mac 和 iPad 之间同步'],
  ['usage', '用量和费用', '这个月花了多少'],
  ['data', '数据和备份', '导出、导入备份'],
];
const SET_ORDER = ['device', 'schedule', 'ai', 'translate', 'ai', 'ai', 'ai', 'sync', 'sync', 'usage', 'data']; // 设置页里每个区块属于哪一类（按出现顺序）
function settingsCategories(cat) {
  const wrap = $('.settings'); if (!wrap) return;
  const secs = $$(':scope > section', wrap);
  secs.forEach((sec, i) => { sec.dataset.cat = SET_ORDER[i] || 'data'; });
  const head = $('.head', view);
  if (!cat || !SET_CATS.some(c => c[0] === cat)) {
    secs.forEach(sec => { sec.hidden = true; });
    const s = Settings.load(), st = Sync.status(), text = AI.textAI(s), idle = claudeIdle(s, text); let miss = [!s.geminiKey && 'Gemini', text.lack].filter(Boolean);
    const status = {
      device: ({ auto: '跟随系统', light: '浅色', dark: '深色' }[s.theme || 'auto']) + ' · ' + { ipad: 'iPad 版', desktop: 'Mac 版', phone: '手机版' }[Device.kind],
      schedule: Schedule.load().length ? `${Schedule.load().length} 节课${Schedule.remindOn() ? ' · 会提醒' : ''}` : '还没填',
      // 这一格窄，只写短的；几号恢复、怎么办，点进去写着
      ai: [idle && claudeEmpty(s) && s.textProvider !== 'deepseek' ? `Claude 没额度，${text.ready ? 'DeepSeek 顶着' : '要填 DeepSeek'}` : idle, (miss = miss.filter(x => text.ready || !claudeEmpty(s) || x !== 'DeepSeek')).length && '还没填：' + miss.join('、')].filter(Boolean).join(' · ') || `✓ ${text.label} 和 Gemini 都填了`,
      translate: s.blockClassDeepSeek ? '已限制 DeepSeek' : s.translateProvider === 'claude' && AI.translateProvider() !== 'claude' ? (claudeEmpty(s) ? 'Claude 没额度了' : '没填 Claude key') + (s.deepseekKey ? '，用 DeepSeek' : '') : { pool: '模型池', claude: 'Claude Haiku', deepseek: 'DeepSeek', gemini: 'Gemini' }[s.translateProvider] || s.translateProvider || '',
      sync: !st.ready ? '还没登录' : st.counts && (st.counts.up + st.counts.down + st.counts.del) ? `${st.counts.up + st.counts.down + st.counts.del} 个没同步` : '✓ 已登录',
      usage: '', data: '',
    };
    const warn = { ai: !(s.geminiKey && text.ready), sync: !st.ready };
    wrap.insertAdjacentHTML('afterbegin', `<div class="set-cats">${SET_CATS.map(([k, t, d]) => `<a class="set-cat" href="#settings~${k}"><b>${t}</b><small>${d}</small>${status[k] ? `<span class="pill ${warn[k] ? 'warn' : 'mute'}">${esc(status[k])}</span>` : ''}<span class="set-go">›</span></a>`).join('')}</div>`);
    return;
  }
  secs.forEach(sec => { sec.hidden = sec.dataset.cat !== cat; });
  const title = SET_CATS.find(c => c[0] === cat)[1];
  if (head) head.innerHTML = `<div>${Nav.crumb('settings', '设置')}<h1 style="margin-top:6px">${title}</h1></div>`;
}

/* ---------- 复习模式：大字、少按钮，适合 iPad 拿在手上看 ---------- */
const REVIEW_TABS = [['note', '笔记'], ['text', '复盘'], ['points', '重点'], ['quiz', '测验']];
const ReviewPref = {
  get() { try { return Object.assign({ size: Device.ipad ? 19 : 17 }, JSON.parse(localStorage.getItem('tingkeben.review') || '{}')); } catch (e) { return { size: 18 }; } },
  set(p) { try { localStorage.setItem('tingkeben.review', JSON.stringify(Object.assign(this.get(), p))); } catch (e) {} },
};
async function renderReview(courseId) {
  const all = (await DB.all('notes')).filter(n => n.status !== 'generating').sort((a, b) => b.createdAt - a.createdAt);
  const courses = State.courses;
  const list = courseId ? all.filter(n => n.courseId === courseId) : all;
  const cname = id => (courses.find(c => c.id === id) || {}).name || '';

  // 正反馈：先说本周掌握了多少，而不是「0/32 还差 32 个」
  const wk = Learn.week(list);
  const goal = 0.6, diff = Math.round((wk.rate - goal) * 100);
  const mood = !wk.total ? 'flat' : diff >= 0 ? 'up' : 'down';
  const moodText = !wk.total ? '本周暂无可统计的知识点'
    : diff >= 0 ? `比「本周掌握 60%」的目标领先 ${diff} 个百分点，保持住`
    : `离「本周掌握 60%」还差 ${-diff} 个百分点，先把标了 ○ 的知识点过一遍`;

  // 今天先看什么：按考核截止日算，不花 token
  if (!location.hash.startsWith('#review') || (location.hash.split('~')[1] || '') !== courseId) return;
  const plan = Learn.priority(list, courses, courseId);
  const wb = Learn.wrongList(list, courses);

  view.innerHTML = `
    <div class="head"><div><h1>复习</h1><div class="meta">按课程查看学习进度，复习薄弱知识点。</div></div></div>

    <div class="card pad wk-card ${mood}">
      <div class="row" style="justify-content:space-between;align-items:flex-start">
        <div class="grow">
          <div class="wk-k">本周掌握</div>
          <div class="wk-n">${Math.round(wk.rate * 100)}<small>%</small></div>
          <div class="hint">本周 ${wk.n} 份笔记 · ${wk.done} / ${wk.total || 0} 个知识点 · ${esc(moodText)}</div>
        </div>
        <div class="wk-bar" aria-hidden="true"><i style="height:${Math.round(wk.rate * 100)}%"></i><span style="bottom:${goal * 100}%"></span></div>
      </div>
    </div>

    ${plan.length ? `<div class="card pad plan-card">
      <div class="row" style="justify-content:space-between"><b>今天先看什么</b><span class="hint">优先复习临近截止日期的内容</span></div>
      ${plan.map(p => `<div class="plan-item">
        <div class="plan-head"><span class="pill ${p.days < 3 ? 'bad' : p.days < 7 ? 'warn' : 'mute'}">${Deadlines.left(p.d.due)}</span><b class="grow">${esc(p.d.name)}</b><span class="hint">${esc(p.course ? p.course.name : '')}</span></div>
        <div class="plan-notes">${p.picks.map(x => `<a class="plan-note" href="#review-${x.n.id}"><span class="grow">${esc(x.n.title)}</span><span class="hint">${x.p.total ? `掌握 ${x.p.done}/${x.p.total}` : '还没出重点'}</span></a>`).join('')}</div>
      </div>`).join('')}
    </div>` : ''}

    <div class="hub">
      <a class="hub-card" href="#vocab${courseId ? '~' + courseId : ''}">
        <b>生词本</b><span class="hub-n" id="hub-vocab">—</span>
        <span class="hint">按记忆情况安排复习</span>
      </a>
      <a class="hub-card" href="#wrong${courseId ? '~' + courseId : ''}">
        <b>错题本</b><span class="hub-n">${wb.length} 道</span>
        <span class="hint">只刷做错的，连对两次自动出本</span>
      </a>
      <a class="hub-card" href="#marks${courseId ? '~' + courseId : ''}">
        <b>考前重点</b><span class="hub-n">重点回顾</span>
        <span class="hint">课上标记 + 自动识别的高亮，合成一页</span>
      </a>
      <a class="hub-card" href="#course-${(courses[0] && courses[0].id) || ''}~notes" data-mock>
        <b>模拟考试</b><span class="hub-n">开始组卷</span>
        <span class="hint">不同 topic 按占分抽题，比平均抽更像真考试</span>
      </a>
    </div>

    <h2 class="rv-h2">按课程看笔记</h2>
    <div class="chips" role="group" aria-label="按课程筛选">
      <a class="chip ${!courseId ? 'on' : ''}" href="#review">全部 <span>${all.length}</span></a>
      ${courses.map(c => `<a class="chip ${courseId === c.id ? 'on' : ''}" href="#review~${c.id}">${esc(c.name)} <span>${all.filter(n => n.courseId === c.id).length}</span></a>`).join('')}
    </div>
    ${list.length ? `<div class="rv-grid">${list.map(n => {
      const pg = Study.progress(n);
      const c = courses.find(x => x.id === n.courseId);
      const quiz = ((n.study && n.study.quiz) || []).length;
      const pct = pg.total ? Math.round(pg.done / pg.total * 100) : 0;
      return `<a class="rv-card" href="#review-${n.id}" style="--c:${(c && c.color) || 'var(--accent)'}">
        <span class="rv-course">${esc(cname(n.courseId))}</span>
        <b>${esc(n.title)}</b>
        <span class="rv-meta">${fmtDate(n.createdAt)}${n.markdown ? '' : ' · 还没有正文'}</span>
        ${pg.total ? `<span class="rv-prog"><span class="sb-bar green"><i style="width:${pct}%"></i></span><small>掌握 ${pct}%（${pg.done}/${pg.total}）${quiz ? ` · 测验 ${quiz} 题` : ''}${(n.wrong || []).length ? ` · 错题 ${n.wrong.length}` : ''}</small></span>` : '<span class="rv-prog"><small>还没生成重点和卡片</small></span>'}
      </a>`; }).join('')}</div>`
    : `<div class="empty"><strong>还没有笔记</strong>先在课程里生成笔记，再来复习。</div>`}`;

  // 生词本角标（异步，不挡页面）
  DeskHome.vocabulary(courses.filter(c => !courseId || c.id === courseId), $('#hub-vocab'));
  const mk = $('[data-mock]'); if (mk) mk.onclick = e => { e.preventDefault(); const c = courses.find(x => x.id === courseId) || courses[0]; if (c) mockExamModal(c); else toast('请先创建课程'); };
}

/* ---------- 生词本 ---------- */
async function renderVocab(courseId, mode = 'card') {
  const courses = State.courses;
  const cid = courseId || (courses[0] && courses[0].id);
  view.innerHTML = `<div class="head"><div><h1>重点词汇</h1><div class="meta">整理出来的术语先筛一遍，不会的进生词本按遗忘曲线背；课件或笔记里选中一个词也能直接加</div></div>${Nav.crumb('review', '复习', 'btn small ghost')}</div>
    <div class="chips">${courses.map(c => `<a class="chip ${cid === c.id ? 'on' : ''}" href="#vocab~${c.id}~${mode}">${esc(c.name)}</a>`).join('')}</div>
    <div class="seg" id="vb-mode" style="margin-bottom:12px"><button data-vm="card" class="${mode === 'card' ? 'on' : ''}">生词本</button><button data-vm="list" class="${mode === 'list' ? 'on' : ''}">全部词汇</button></div>
    <div id="vocab-body"></div>`;
  $$('#vb-mode [data-vm]').forEach(b => b.onclick = () => { Nav.setTab('vocab~' + cid + '~' + b.dataset.vm); renderVocab(cid, b.dataset.vm); });
  if (mode === 'list') await vocabList(cid, $('#vocab-body'));
  else Learn.vocabPage($('#vocab-body'), courses, cid);
}

/* 全部词汇：术语 + 音标 + 例句，可搜 */
async function vocabList(courseId, el) {
  const files = (await DB.byIndex('files', 'courseId', courseId)).filter(f => f.prep && (f.prep.terms || []).length);
  const terms = [], seen = new Set();
  for (const f of files) for (const t of ((f.prep && f.prep.terms) || [])) {
    const k = String(t.en || '').toLowerCase().trim(); if (!k || seen.has(k)) continue;
    seen.add(k); terms.push({ en: t.en, ipa: t.ipa || '', zh: t.zh, explain: t.explain || '', example: t.example || '', example_zh: t.example_zh || '', from: f.name, fileId: f.id });
  }
  if (!terms.length) {
    el.innerHTML = `<div class="empty"><strong>这门课还没有术语</strong>到「课件 → 课前包」生成一份，术语会同时进这里和生词本。</div>`;
    return;
  }
  vocabListHTML(el, terms, files);
}

function vocabListHTML(el, terms, files) {
  const missing = terms.filter(t => !t.ipa).length;
  el.innerHTML = `
    <div class="row" style="justify-content:space-between;align-items:flex-start;margin-bottom:10px">
      <div class="grow"><b>${terms.length} 个术语</b><div class="hint">来自这门课的课件和课堂录音 · 先在「生词本」里筛一遍，不会的才会进生词本按遗忘曲线背</div></div>
      ${missing ? `<button class="btn small" id="vb-ipa">补音标（${missing}）</button>` : ''}
    </div>
    <div class="row" style="margin-bottom:10px"><input id="vb-q" type="search" class="grow" placeholder="搜英文或中文…" style="max-width:320px"></div>
    <div class="vlist" id="vb-list">${terms.map((t, i) => `<div class="vitem" data-i="${i}">
      <div class="vi-h"><button class="say" data-say="${esc(t.en)}" aria-label="朗读">🔊</button><b>${esc(t.en)}</b>${t.ipa ? `<span class="vi-ipa">${esc(t.ipa)}</span>` : ''}<span class="vi-zh">${esc(t.zh)}</span></div>
      ${t.explain ? `<div class="vi-x">${esc(t.explain)}</div>` : ''}
      ${t.example ? `<div class="vi-e"><button class="say small" data-say="${esc(t.example)}" aria-label="朗读例句">🔊</button><span>${esc(t.example)}</span><em>${esc(t.example_zh)}</em></div>` : ''}
      <div class="vi-from">${esc(t.from || '')}</div>
    </div>`).join('')}</div>`;
  const list = $('#vb-list', el);
  $$('[data-say]', el).forEach(b => b.onclick = () => Prep.speak(b.dataset.say));
  $('#vb-q', el).oninput = e => {
    const k = e.target.value.trim().toLowerCase();
    $$('.vitem', list).forEach(row => { const t = terms[Number(row.dataset.i)]; row.hidden = !!k && !(t.en + ' ' + t.zh + ' ' + (t.explain || '')).toLowerCase().includes(k); });
  };
  const ipa = $('#vb-ipa', el);
  if (ipa) ipa.onclick = async () => {
    if (!AI.textAI().ready) { toast(AI.textAI().need); return; }
    ipa.disabled = true; ipa.textContent = '正在标…';
    try {
      const need = terms.filter(t => !t.ipa).slice(0, 60);
      const map = await AI.ipaFor(need.map(t => t.en));
      for (const f of files) {
        const fresh = await DB.get('files', f.id); if (!fresh.prep || !fresh.prep.terms) continue;
        let hit = false;
        fresh.prep.terms.forEach(x => { const v = map[String(x.en || '').toLowerCase().trim()]; if (v && !x.ipa) { x.ipa = v; hit = true; } });
        if (hit) await DB.put('files', fresh);
      }
      terms.forEach(t => { const v = map[String(t.en).toLowerCase().trim()]; if (v && !t.ipa) t.ipa = v; });
      toast('音标补好了'); vocabListHTML(el, terms, files);
    } catch (e) { toast(e.message, 6000); ipa.disabled = false; ipa.textContent = '补音标'; }
  };
}

/* ---------- 错题本 ---------- */
async function renderWrong(courseId = '') {
  const notes = (await DB.all('notes')).filter(n => (!courseId || n.courseId === courseId) && (n.wrong || []).length);
  const courses = State.courses;
  const items = Learn.wrongList(notes, courses);
  const draftKey = 'paper:wrong' + (courseId ? ':' + courseId : ''), draft = await Learn.paperDraft(draftKey);
  view.innerHTML = `<div class="head"><div><h1>错题本</h1><div class="meta">测验做错的题自动进来；同一道连对两次就出本</div></div>${Nav.crumb('review', '复习', 'btn small ghost')}</div>
    ${items.length ? `<div class="row" style="margin-bottom:12px">${draft ? `<button class="btn primary" id="wb-resume">接着刷（已答 ${draft.ans.filter(a => a !== null).length} / ${draft.qs.length}）</button>` : ''}<button class="btn ${draft ? '' : 'primary'}" id="wb-go">${draft ? '重新开始' : '开始刷错题'}（${items.length}）</button><span class="hint">做对了会从本子里淡出，别重做整套测验</span></div>
    <div class="wb-list">${items.map(it => `<div class="card pad wb-item">
      <div class="row" style="justify-content:space-between"><span class="pill mute">${esc(it.courseName)}</span><span class="hint">${esc(it.noteTitle)}</span></div>
      <div class="wb-q">${esc(it.q.q)}</div>
      <div class="wb-a"><b>答案：</b>${esc(it.q.options[it.q.answer])}<div class="hint" style="margin-top:4px">${esc(it.q.explain)}</div></div>
      <div class="row"><a class="btn small ghost" href="#note-${it.noteId}~points">看知识点</a><span class="grow"></span><button class="btn small" data-drop="${it.noteId}|${it.qi}">移出错题本</button></div>
    </div>`).join('')}</div>`
    : `<div class="empty"><strong>错题本是空的 👍</strong>去做一次测验，答错的题会自动进来。</div>`}`;
  const go = $('#wb-go');
  const wbOpts = { title: '错题重刷', meta: '连对两次自动出本', draftKey, reviewOnly: true };
  if (go) go.onclick = () => Learn.runPaper(null, items.map(it => Object.assign({}, it.q, { noteId: it.noteId, noteTitle: it.noteTitle, qi: it.qi })), 0, wbOpts);
  const wr = $('#wb-resume'); if (wr) wr.onclick = () => Learn.runPaper(null, draft.qs, 0, Object.assign({}, wbOpts, { resume: draft }));
  $$('[data-drop]').forEach(b => b.onclick = async () => {
    const [nid, qi] = b.dataset.drop.split('|');
    await DB.patch('notes', nid, n => { n.wrong = (n.wrong || []).filter(x => x.qi !== Number(qi)); });
    renderWrong(courseId);
  });
}

/* ---------- 老师亲口划的重点 ---------- */
async function renderMarks(courseId) {
  const courses = State.courses;
  const cid = courseId || (courses[0] && courses[0].id);
  const course = courses.find(c => c.id === cid);
  const sessions = cid ? await DB.byIndex('sessions', 'courseId', cid) : [];
  const raw = Learn.gatherMarks(sessions);
  const m = course && course.marks;
  view.innerHTML = `<div class="head"><div><h1>考前重点</h1><div class="meta">课上按的标记 + 系统识别的 exam / due / important，合成考前只看这一页</div></div>${Nav.crumb('review', '复习', 'btn small ghost')}</div>
    <div class="chips">${courses.map(c => `<a class="chip ${cid === c.id ? 'on' : ''}" href="#marks~${c.id}">${esc(c.name)}</a>`).join('')}</div>
    ${!course ? '<div class="empty"><strong>还没有课程</strong></div>' : !raw.length ? `<div class="empty"><strong>这门课还没有可整理的内容</strong>上课时按「标记重点」，或者让实时翻译跑起来 —— 说到考试、作业、重点的句子会自动高亮，这里就能收进来。</div>`
    : `<div class="card pad"><div class="row" style="justify-content:space-between"><div class="grow"><b>${raw.length} 条原始标记</b><div class="hint">来自 ${new Set(raw.map(x => x.sid)).size} 节课；按「必考 / 可能考 / 了解」整理成一张纸</div></div><button class="btn primary" id="mk-go">${m ? '重新整理' : '整理成一张纸'}</button></div>
      ${m ? `<div class="mk-sum">${esc(m.summary)}</div><div class="mk-list">${m.items.map(x => `<div class="mk-item"><span class="pill ${x.level === '必考' ? 'bad' : x.level === '可能考' ? 'warn' : 'mute'}">${esc(x.level || '看看')}</span><div class="grow"><b>${esc(x.title)}</b>${x.why ? `<div class="hint">${esc(x.why)}</div>` : ''}</div></div>`).join('')}</div>
      <div class="row" style="justify-content:flex-end"><button class="btn small ghost" id="mk-copy">复制给 AI 复习</button></div>` : `<div class="hint" style="margin-top:10px">还没整理过。整理后这里会是一张按「必考 / 可能考 / 了解」分好、可以直接背的清单。</div>`}</div>
      <details class="card pad" style="margin-top:12px"><summary><b>原始标记（${raw.length}）</b><span class="hint"> · 点开看老师原话</span></summary>
        <div class="mark-list" style="margin-top:10px">${raw.slice(0, 120).map(x => `<div class="mark-item"><a class="mark-time" href="#session-${x.sid}">${fmtTime(x.t)}</a><span class="grow mark-near">${esc((x.text || '').slice(0, 120))}</span>${x.kind === 'mark' ? '<span class="pill mute">我标的</span>' : ''}</div>`).join('')}</div>
      </details>`}`;
  const go = $('#mk-go');
  if (go) go.onclick = async () => {
    go.disabled = true;
    try { await Learn.buildMarks(course); toast('整理好了'); renderMarks(cid); }
    catch (e) { toast(e.message, 6000); go.disabled = false; }
  };
  const cp = $('#mk-copy');
  if (cp) cp.onclick = async () => {
    const text = `这是「${course.name}」老师课上明确划过的重点，考前帮我按重要性排一遍，并针对每条出一句自测问题：\n\n${m.summary}\n\n${m.items.map((x, i) => `${i + 1}. [${x.level}] ${x.title} —— ${x.why}`).join('\n')}`;
    try { await navigator.clipboard.writeText(text); toast('已复制，粘给 Claude / ChatGPT 都行'); } catch (e) { toast('复制失败'); }
  };
}
async function renderReviewNote(id, tab) {
  if (tab === 'map') tab = 'text';   // 思维导图并进了「复盘」
  if (!location.hash.slice(1).startsWith('review-' + id)) return;
  const note = await DB.get('notes', id);
  if (!note) { Nav.replace('review'); return; }
  const course = await DB.get('courses', note.courseId);
  const siblings = (await DB.byIndex('notes', 'courseId', note.courseId)).filter(n => n.status !== 'generating').sort((a, b) => a.createdAt - b.createdAt);
  const i = siblings.findIndex(n => n.id === id), prev = siblings[i - 1], next = siblings[i + 1];
  const P = ReviewPref.get();
  view.innerHTML = `
    <div class="rv">
      <div class="rv-top noprint">
        ${Nav.crumb('review~' + note.courseId, '复习', 'btn small ghost')}
        <div class="rv-title"><small>${esc(course ? course.name + ' · ' : '')}复习阅读（只读）</small><b>${esc(note.title)}</b></div>
        <div class="seg rv-tabs" role="tablist">${REVIEW_TABS.map(([k, l]) => `<button data-rt="${k}" class="${tab === k ? 'on' : ''}">${l}</button>`).join('')}</div>
        <div class="seg" role="group" aria-label="字号"><button data-fs="-1" title="字小一点">A−</button><button data-fs="1" title="字大一点">A+</button></div>
        <a class="btn small" id="rv-write" href="#note-${id}" title="去笔记页：可以手写、编辑、重新生成">去编辑 / 手写</a>
      </div>
      <div class="rv-body" id="rv-body" style="--rv-size:${P.size}px"></div>
      <div class="rv-nav noprint">
        ${prev ? `<a class="btn" href="#review-${prev.id}~${tab}">‹ ${esc(prev.title)}</a>` : '<span></span>'}
        <span class="hint">${i + 1} / ${siblings.length}</span>
        ${next ? `<a class="btn" href="#review-${next.id}~${tab}">${esc(next.title)} ›</a>` : '<span></span>'}
      </div>
    </div>`;
  $('#rv-write').onclick = () => NoteView.peek(id, 'write');
  $$('[data-rt]').forEach(b => b.onclick = () => { Nav.setTab('review-' + id + (b.dataset.rt === 'note' ? '' : '~' + b.dataset.rt)); renderReviewNote(id, b.dataset.rt); });
  $$('[data-fs]').forEach(b => b.onclick = () => { const size = Math.min(26, Math.max(14, ReviewPref.get().size + Number(b.dataset.fs))); ReviewPref.set({ size }); $('#rv-body').style.setProperty('--rv-size', size + 'px'); });
  const body = $('#rv-body');
  if (tab === 'note') {
    body.innerHTML = note.markdown ? `<article class="md">${md(note.markdown)}</article>` : `<div class="empty"><strong>这份笔记还没有正文</strong>去课程里点「生成」，或者在画板里手写。</div>`;
    linkPageRefs($('.md', body) || body, note);
    return;
  }
  body.classList.add('rv-tool');
  mountNoteTool(tab, note, course, body, { toPoint: pid => { Nav.setTab('review-' + id + '~points'); renderReviewNote(id, 'points'); } });
}

/* ---------- 同步状态条（侧边栏底部 + 手机右上角） ---------- */
const SyncUI = (() => {
  const pad = n => String(n).padStart(2, '0');
  const rel = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? '刚刚' : m < 60 ? m + ' 分钟前' : m < 24 * 60 ? Math.round(m / 60) + ' 小时前' : Math.round(m / 1440) + ' 天前'; };
  function when(t) {
    if (!t) return '还没同步过';
    const d = new Date(t), now = new Date(), y = new Date(now); y.setDate(now.getDate() - 1);
    const hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    const day = d.toDateString() === now.toDateString() ? '今天' : d.toDateString() === y.toDateString() ? '昨天' : `${d.getMonth() + 1}月${d.getDate()}日`;
    return `${day} ${hm}（${rel(t)}）`;
  }
  const secs = t => Math.max(1, Math.round((t - Date.now()) / 1000));
  const pct = p => p && p.total ? Math.round((p.bytesTotal ? (p.done / p.total) * 0.4 + (p.bytesDone / p.bytesTotal) * 0.6 : p.done / p.total) * 100) : 4;
  const mb = b => (b / 1048576).toFixed(b > 10485760 ? 0 : 1) + ' MB';
  const unsynced = c => c ? c.up + c.down + c.del : 0;

  // 当前状态 → 标题、副标题、进度
  function state(st) {
    const M = State.sync, c = st.counts;
    if (M && !M.finished) return { k: 'run', title: `正在导入 Moodle ${M.done} / ${M.total || '…'}`, sub: M.current || '', p: M.total ? Math.round(M.done / M.total * 100) : 4 };
    if (!st.ready) return { k: 'off', title: '云同步没开', sub: '点这里登录，Mac 和 iPad 才会同步' };
    if (st.running) { const p = st.prog; return { k: 'run', title: p && p.total ? `正在同步 ${p.done} / ${p.total}` : '正在检查云端…', sub: p ? p.label : '', p: pct(p) }; }
    const n = unsynced(c), ratio = c && c.total ? Math.round(c.synced / c.total * 100) : 100;
    const last = '最近同步 ' + when(st.at);
    if (!st.online) return { k: 'bad', title: n ? `${n} 个没同步 · 没网络` : '没有网络', sub: '联网后自动同步 · ' + last, p: ratio, green: true };
    if (st.err) return { k: 'bad', title: '同步出错' + (n ? ` · ${n} 个没同步` : ''), sub: st.err + (st.nextAt ? ` · ${secs(st.nextAt)} 秒后重试` : ''), p: ratio, green: true };
    if (n) return { k: 'wait', title: `还有 ${n} 个没同步`, sub: (st.auto ? (st.nextAt ? (State.live ? '录音中，稍后自动同步' : `${secs(st.nextAt)} 秒后自动同步`) : '马上自动同步') : '自动同步已关') + ' · ' + last, p: ratio, green: true };
    return { k: 'ok', title: c ? `全部已同步 ${c.synced} / ${c.total}` : '已同步', sub: last, p: c ? 100 : null, green: true };
  }

  let refresh;
  function render() {
    clearTimeout(refresh);
    if (document.hidden) return;
    const st = Sync.status(), x = state(st);
    const box = $('#syncbox');
    // 省电：这个函数每秒都可能跑一次。先把整段拼好，和上次写进去的比一比，一样就不动 DOM
    const h = `<button class="syncbox-btn s-${x.k}" id="sb-open" title="同步详情">
        <span class="sb-row"><span class="sb-dot"></span><b>${esc(x.title)}</b></span>
        ${x.p != null ? `<span class="sb-bar ${x.green ? 'green' : ''}"><i style="width:${x.p}%"></i></span>` : ''}
        <span class="sb-sub">${esc(x.sub)}</span></button>`;
    if (box && box._h !== h) { box._h = h; box.innerHTML = h; }
    const dot = $('#syncdot'), n = unsynced(st.counts);
    // 没登录云服务时不挂这个浮标：首页已经有提示，手机上也别挡着标题
    if (dot) {
      const off = x.k === 'off', cls = 'syncdot s-' + x.k, dh = `<span class="sb-dot"></span>${x.k === 'run' ? (x.p || 0) + '%' : x.k === 'ok' ? '✓ 已同步' : n ? n + ' 个没同步' : '!'}`;
      if (dot.hidden !== off) dot.hidden = off;
      if (dot.className !== cls) dot.className = cls;
      if (dot._h !== dh) { dot._h = dh; dot.innerHTML = dh; }
    }
    // 按钮被换掉（或侧栏重画过）后要重新绑；没换时再绑一次也没坏处
    const ob = $('#sb-open'); if (ob) ob.onclick = open;
    const mbox = $('#modal-box'), visible = mbox?.dataset.syncui && !$('#modal').hidden;
    if (visible) paintDetail(mbox);
    if (visible || x.k !== 'off') refresh = setTimeout(render, visible || (st.nextAt && !State.live) ? 1000 : 30000);
  }

  const NAMES = [['courses', '课程'], ['files', '课件'], ['notes', '笔记'], ['sessions', '录音转写']];
  function table(c) {
    if (!c) return '<div class="hint">正在统计…</div>';
    const cell = r => { const n = r.up + r.down; return n ? `<span class="sd-bad">${n}</span>${r.up ? ` <small>↑${r.up}</small>` : ''}${r.down ? ` <small>↓${r.down}</small>` : ''}` : '<span class="sd-ok">0</span>'; };
    return `<table class="sd-table"><thead><tr><th></th><th>一共</th><th>已同步</th><th>没同步</th><th>大小</th></tr></thead><tbody>
      ${NAMES.map(([k, n]) => `<tr><th>${n}</th><td>${c.by[k].total}</td><td>${c.by[k].synced}</td><td>${cell(c.by[k])}</td><td>${c.by[k].bytes ? fmtSize(c.by[k].bytes) : '—'}</td></tr>`).join('')}
      ${c.del ? `<tr><th>删除</th><td>—</td><td>—</td><td><span class="sd-bad">${c.del}</span> <small>↑${c.del}</small></td><td>—</td></tr>` : ''}
      <tr class="sum"><th>合计</th><td>${c.total}</td><td>${c.synced}</td><td>${cell({ up: c.up + c.del, down: c.down })}</td><td>${fmtSize(c.bytes)}</td></tr></tbody></table>
      <div class="hint">总共 ${fmtSize(c.bytes)}（课件原文件 ${fmtSize(c.blobBytes)}，笔记和资料 ${fmtSize(c.bytes - c.blobBytes)}）${c.upBytes ? ` · 待上传约 ${fmtSize(c.upBytes)}` : ''}${c.downBytes ? ` · 待下载约 ${fmtSize(c.downBytes)}` : ''}。录音音频不同步，不算在内。</div>
      <div class="hint">↑ 这台设备改了、还没传上云端　↓ 云端有新的、还没下载到这台设备${c.exact ? '' : '　（正在核对云端，数字可能还会变）'}</div>
      ${c.blobs ? `<div class="hint">课件原文件（PDF/PPT）：这台设备已下载 ${c.blobsLocal} / ${c.blobs} 个，其余打开时才下载。</div>` : ''}`;
  }

  function paintDetail(box) {
    const st = Sync.status(), x = state(st), p = st.prog, M = State.sync, c = st.counts;
    const mAt = Number(localStorage.getItem('tingkeben.moodleAt') || 0), mAdd = localStorage.getItem('tingkeben.moodleAdded');
    const lr = st.lastResult;
    box.innerHTML = `
      <h2>同步</h2>
      <section class="sd-card">
        <div class="row" style="justify-content:space-between"><b>Mac ⇄ iPad 云同步</b><span class="pill ${{ ok: 'ok', run: '', wait: 'warn', bad: 'bad', off: 'mute' }[x.k]}">${esc(x.title)}</span></div>
        ${st.ready ? `
        <div class="sd-last"><span>最近同步</span><b>${when(st.at)}</b>${lr ? `<small>上传 ${lr.up} · 下载 ${lr.down}${lr.del ? ' · 删除 ' + lr.del : ''}${lr.failed ? ` · <span class="sd-bad">失败 ${lr.failed}</span>` : ''}</small>` : ''}</div>
        ${st.running ? `<div class="sb-bar big"><i style="width:${pct(p)}%"></i></div>
          <div class="hint">${p && p.total ? `第 ${p.done} / ${p.total} 个` : '正在检查云端…'}${p && p.bytesTotal ? ` · 课件 ${mb(p.bytesDone)} / ${mb(p.bytesTotal)}` : ''}　${esc(p ? p.label : '')}</div>`
          : st.err ? `<div class="hint" style="color:var(--danger)">${esc(x.sub)}</div>` : ''}
        ${table(c)}
        ${lr && lr.failedList && lr.failedList.length ? `<details><summary class="hint" style="color:var(--danger)">${lr.failedList.length} 条没传过去，看是哪些</summary><div class="hint">${lr.failedList.map(esc).join('<br>')}</div></details>` : ''}
        <label class="switch"><input type="checkbox" id="sd-auto" ${st.auto ? 'checked' : ''}>自动同步${st.auto && st.nextAt && !st.running ? `<span class="hint">（${secs(st.nextAt)} 秒后）</span>` : ''}</label>
        <div class="hint">打开听课本时、每 30 秒、改完东西 2 秒后、切到后台时都会自动同步；断网恢复后马上补上，出错会自己重试；个别条目失败只跳过它，其余照常同步。</div>
        <div class="row" style="margin-top:4px"><button class="btn small primary" id="sd-now" ${st.running ? 'disabled' : ''}>${st.running ? '同步中…' : '立即同步'}</button><button class="btn small ghost" id="sd-set">云服务设置</button></div>`
        : `<div class="hint">${esc(x.sub)}</div><div class="row"><button class="btn small primary" id="sd-login">登录云服务</button></div>`}
      </section>
      <section class="sd-card">
        <div class="row" style="justify-content:space-between"><b>Moodle 课件导入</b>${M && !M.finished ? '<span class="pill">导入中</span>' : ''}</div>
        ${M && !M.finished ? `<div class="sb-bar big"><i style="width:${M.total ? Math.round(M.done / M.total * 100) : 4}%"></i></div><div class="hint">第 ${M.done} / ${M.total || '…'} 个 · ${esc(M.current || '')}</div>
          <div class="row"><button class="btn small" id="sd-mdetail">看详情</button></div>`
        : `<div class="sd-last"><span>最近导入</span><b>${mAt ? when(mAt) : '还没导入过'}</b>${mAt && mAdd != null ? `<small>新增 ${mAdd} 个课件</small>` : ''}</div>
          <div class="hint">已经导入过的文件不会重复下载，不确定有没有新课件就再同步一次。</div>
          <div class="row"><button class="btn small" id="sd-moodle">从 Moodle 同步</button></div>`}
      </section>
      <div class="row" style="justify-content:flex-end"><button class="btn" data-close>关闭</button></div>`;
    box.dataset.syncui = '1';
    const close = () => { $('#modal').hidden = true; box.innerHTML = ''; delete box.dataset.syncui; };
    $$('[data-close]', box).forEach(b => b.onclick = close);
    const a = $('#sd-auto', box); if (a) a.onchange = () => Sync.setAuto(a.checked);
    const n = $('#sd-now', box); if (n) n.onclick = () => Sync.syncNow();
    const g = $('#sd-set', box); if (g) g.onclick = () => { close(); location.hash = 'settings~sync'; };
    const l = $('#sd-login', box); if (l) l.onclick = () => { close(); cloudLoginModal(); };
    const md = $('#sd-mdetail', box); if (md) md.onclick = () => showSyncProgress(true);
    const mo = $('#sd-moodle', box); if (mo) mo.onclick = () => syncModal();
  }

  function open() { modal('', box => paintDetail(box)); render(); Sync.peek(); }

  Sync.listeners.add(render);
  document.addEventListener('visibilitychange',render);
  return { render, open };
})();

/* ---------- 启动 ---------- */
window.addEventListener('beforeunload', e => { if (State.live) { e.preventDefault(); e.returnValue = '正在录音，离开会停止录音'; } });
(async () => {
  if (!window.indexedDB) { exitSplash(); view.innerHTML = '<div class="empty"><strong>这个浏览器不能保存数据</strong>请用 Safari 或 Chrome 打开，不要用无痕模式。</div>'; return; }
  await loadCourses();
  Sync.start(); SyncUI.render();
  // Mac 版：开机先把还没转的 PPT / Word 转成 PDF；每次云同步结束再扫一遍（别的设备导入的也会转）
  autoPdfAll(5000);
  { let was = false; Sync.listeners.add(st => { if (was && !st.running) autoPdfAll(1500); was = !!st.running; }); }
  Schedule.start();
  // 接收扩展弹窗（在 Moodle 页面点的）发来的同步任务
  window.addEventListener('message', e => {
    if (e.source !== window || !e.data || e.data.tkbFrom !== 'ext' || !e.data.start) return;
    const { courses, ebook } = e.data.start;
    if (State.sync) { showSyncProgress(true); return; }
    if (State.live) { toast('正在录音，先停止录音再同步', 5000); return; }
    runSync(courses, ebook);
  });
  window.postMessage({ tkbAppReady: true }, location.origin);
  // 把上次没生成完的笔记标记为中断：只管本机发起的那些（localGens 里记着）。
  // 别的设备正在生成、或者已经生成好只是还没同步过来的，状态也是 generating，这里一律不动 ——
  // 以前全改一遍再刷新修改时间，会把另一台设备的笔记冲掉。本机发起的由本机来修，刷新修改时间、同步出去是对的。
  let keptOld = 0;
  for (const id of localGens()) {
    if (State.gens.has(id)) continue;   // 防万一：正在跑的不算中断
    try {
      await DB.patch('notes', id, n => {
        if (n.status !== 'generating') return false;
        if (!n.markdown && n.prevMarkdown) n.markdown = n.prevMarkdown;   // 2.3.7 测试版生成时会先把旧正文挪到 prevMarkdown
        delete n.prevMarkdown;
        // 现在生成开始时不再清空正文：还有正文就是原来那份（重新生成被打断），没有就是新笔记没写成。
        // 保留原文的不写 error：笔记页见到 error 会加「内容可能不完整」，原文其实是完整的，改用下面的 toast 说
        if (n.markdown) { n.status = 'done'; n.error = ''; keptOld++; }
        else { n.status = 'error'; n.error = '上次生成被中断，点「重新生成」'; }
      });
      markLocalGen(id, false);
    } catch (e) { /* 这条这次没改成，留着下次开机再试 */ }
  }
  if (keptOld) toast(`上次有 ${keptOld} 份笔记重新生成到一半被中断，原来的笔记保留着`, 5000);
  // 兜底：不在本机列表里、却「生成中」好几个小时的（任何一次生成都不会这么久）——比如本机清过 localStorage、
  // 老版本留下的、发起它的设备崩了没再打开，或者别处用旧对象整条写回把 generating 又写了回去。
  // 只在本机改个显示（fromSync：不改修改时间、不上传），别的设备上真有更新的版本照样按时间同步下来盖掉它，不会冲掉谁
  try {
    for (const n of await DeskHome.list('notes')) {
      if (!n.markdown && n.prevMarkdown && !State.gens.has(n.id)) { await DB.patch('notes', n.id, c => { if (c.markdown || !c.prevMarkdown) return false; c.markdown = c.prevMarkdown; delete c.prevMarkdown; if (c.status === 'generating') { c.status = 'done'; c.error = ''; } }, { fromSync: true }); continue; }
      if (n.status !== 'generating' || State.gens.has(n.id) || Date.now() - (n.updatedAt || n.createdAt || 0) < 6 * 3600e3) continue;
      await DB.patch('notes', n.id, c => {
        if (c.status !== 'generating' || State.gens.has(c.id)) return false;
        c.status = c.markdown ? 'done' : 'error';
        if (!c.markdown) c.error = '这份笔记没生成完，点「重新生成」';
      }, { fromSync: true });
    }
  } catch (e) { /* 修不了就下次开机再看，不影响打开 */ }
  // 直接打开课程、搜索结果或刷新时保留锚点，不重复弹出设备确认。
  try { history.replaceState(null, '', location.href); } catch (e) {}
  Nav.reset();
  await route();
  if (!window.__tkSplashSkip) await splashChecks();
  exitSplash();
  try { localStorage.setItem('tingkeben.welcomeSeen', '1'); } catch (e) {}
})().catch(e => {
  console.error(e); exitSplash();
  if (!view.children.length) view.innerHTML = '<div class="empty"><strong>无法读取本机资料</strong>请检查浏览器存储权限，再重新打开。<p><button class="btn" onclick="location.reload()">重试</button></p></div>';
});

/* 首次打开才显示自检；按键、点击可立即跳过。 */
async function splashChecks() {
  const box = document.getElementById('sp-checks');
  if (!box) return;
  const prog = document.getElementById('sp-prog');
  const skip = () => window.__tkSplashSkip;
  const wait = ms => new Promise(r => setTimeout(r, skip() ? 0 : ms));
  const MIN = 60;
  const steps = [];
  const s = Settings.load();
  const files = await DeskHome.list('files').catch(() => []);

  steps.push(['本地数据库', async () => {
    const [c, n, ss] = await Promise.all(['courses','notes','sessions'].map(st => DB.count(st)));
    return { ok: true, text: `${c} 门课 · ${files.length} 份课件 · ${n} 份笔记 · ${ss} 段录音` };
  }]);
  steps.push(['课件原文件', async () => {
    const have = await DB.blobIds();
    const need = files.filter(f => f.hasBlob);
    const local = need.filter(f => have.has(f.id)).length;
    return { ok: true, text: need.length ? `${local} / ${need.length} 份在本机${need.length - local ? '，其余打开时从云端下载' : ''}` : '还没有课件' };
  }]);
  steps.push(['课件文字', async () => {
    const wait = files.filter(f => ['scanned', 'ocr', 'extracting'].includes(f.status)).length;
    const bad = files.filter(f => f.status === 'error').length;
    if (wait || bad) return { ok: false, text: [wait && `${wait} 份等待识图`, bad && `${bad} 份读取失败`].filter(Boolean).join(' · ') };
    return { ok: true, text: '全部读好了' };
  }]);
  steps.push(['AI 服务', async () => {
    const t = AI.textAI(s), miss = [t.lack, !s.geminiKey && 'Gemini'].filter(Boolean);
    const idle = claudeIdle(s, t), gaps = [miss.length && '还没填 ' + miss.join(' / ') + ' 的 key', idle].filter(Boolean);
    return { ok: t.ready && !miss.length, text: gaps.join(' · ') || t.label + ' · Gemini 都已配置' };
  }]);
  steps.push(['云同步', async () => {
    if (!Sync.ready()) return { ok: false, text: '没登录（登录后 Mac 和 iPad 才同步）' };
    const st = Sync.status();
    if (st.err) return { ok: false, text: '上次出错：' + st.err };
    return { ok: true, text: st.at ? '已连接 · 上次同步 ' + new Date(st.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '已登录' };
  }]);
  steps.push(['这台设备', async () => {
    if (window.tkDesktop) return { ok: true, text: 'Mac 版 · PPT / Word 自动转 PDF' };
    return { ok: true, text: (Device.kind === 'ipad' ? 'iPad' : '网页版') + ' · 离线缓存' + ('serviceWorker' in navigator && navigator.serviceWorker.controller ? '已就绪' : '稍后自动建立') };
  }]);
  steps.push(['生词复习', async () => {
    let due = 0;
    for (const c of State.courses || []) { try { due += Learn.dueItems(await Learn.vocab(c.id, files.filter(f => f.courseId === c.id))).length; } catch (e) {} }
    return { ok: true, text: due ? `今天要复习 ${due} 个词` : '今天没有要复习的词' };
  }]);
  steps.push(['截止日期', async () => {
    const up = (typeof Deadlines !== 'undefined' && Deadlines.upcoming(20)) || [];
    const soon = up.filter(d => d.due - Date.now() < 3 * 86400e3).length;
    return { ok: !soon, text: up.length ? `${up.length} 项待办${soon ? `，${soon} 项 3 天内到期` : ''}` : '最近没有要交的' };
  }]);

  const total = steps.length;
  const setAll = k => { if (prog) prog.style.width = Math.round(k / total * 100) + '%'; };
  for (let i = 0; i < steps.length; i++) {
    if (skip()) return;
    const [name, fn] = steps[i];
    const li = document.createElement('li');
    li.className = 'sp-check run';
    li.innerHTML = `<span class="sp-ico"></span><span class="sp-name2">${esc(name)}</span><span class="sp-res">检查中…</span><span class="sp-mini"><i></i></span>`;
    box.appendChild(li);
    requestAnimationFrame(() => li.classList.add('in'));
    const bar = li.querySelector('.sp-mini i');
    // 这一项的进度条：慢慢走到 90%，检查完再补满
    bar.style.transition = `width ${skip() ? 0 : MIN}ms linear`;
    requestAnimationFrame(() => { bar.style.width = '90%'; });
    const t0 = Date.now();
    let r;
    try { r = await fn(); } catch (e) { r = { ok: false, text: e.message || '检查失败' }; }
    await wait(Math.max(0, MIN - (Date.now() - t0)));
    bar.style.transition = `width ${skip() ? 0 : 160}ms ease-out`; bar.style.width = '100%';
    await wait(50);
    li.className = 'sp-check in ' + (r.ok ? 'ok' : 'warn');
    li.querySelector('.sp-res').textContent = r.text;
    setAll(i + 1);
    await wait(20);
  }
  const bm = document.querySelector('meta[name="tkb-build"]');
  const li = document.createElement('li');
  li.className = 'sp-check in ready';
  li.innerHTML = `<span class="sp-ico"></span><span class="sp-name2">全部检查完成</span><span class="sp-res">${esc(bm && bm.dataset.version ? 'v' + bm.dataset.version : '')}</span>`;
  box.appendChild(li);
  await wait(220);
}

/* 首屏准备好即可进入 */
function exitSplash(delay = 0) {
  const sp = document.getElementById('splash');
  if (!sp) return;
  const reduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (sp.dataset.leaving) { if (!delay) { sp.classList.add('out'); setTimeout(() => sp.remove(), 650); } return; }
  sp.dataset.leaving = '1';
  setTimeout(() => {
    sp.classList.add('out');
    setTimeout(() => sp.remove(), reduced ? 30 : 700);
  }, reduced || window.__tkSplashSkip ? 0 : delay);
}

/* 「更多」菜单：点外面或点了菜单里的某一项就自动收起（以前要再点一次「更多」才关） */
document.addEventListener('click', e => {
  document.querySelectorAll('details.more[open]').forEach(d => {
    if (!d.contains(e.target)) { d.removeAttribute('open'); return; }
    const item = e.target.closest('.more-menu button, .more-menu a');
    if (item && !item.closest('.mm-row') && !item.closest('[data-keep]')) setTimeout(() => d.removeAttribute('open'), 0);
  });
}, true);
// 笔在画板上落笔不产生 click，菜单要在按下时就收起
document.addEventListener('pointerdown', e => {
  if (e.pointerType === 'pen') document.querySelectorAll('details.more[open]').forEach(d => { if (!d.contains(e.target)) d.removeAttribute('open'); });
}, true);
document.addEventListener('keydown', e => { if (e.key === 'Escape') document.querySelectorAll('details.more[open]').forEach(d => d.removeAttribute('open')); });


/* ---------- 删除：课程卡片、笔记列表、课程页、笔记页都能直接删（点两次确认，防手滑） ---------- */
async function deleteCourse(id) {
  if (State.live?.course?.id === id || State.live?.record?.courseId === id) { toast('这门课正在录音，请先停止录音'); return; }
  for (const st of ['files', 'notes', 'sessions']) {
    const items = await DB.byIndex(st, 'courseId', id);
    for (const it of items) { if (st === 'sessions') await DB.delByIndex('audio', 'sessionId', it.id); await DB.del(st, it.id); }
  }
  await DB.del('courses', id);
  for (const entry of Schedule.load()) if (entry.courseId === id) Schedule.remove(entry.id);
  await loadCourses();
  toast('课程已删除');
  if (location.hash.slice(1).includes(id) || location.hash.slice(1) === 'home' || !location.hash) { Nav.replace('home'); } else route();
}
async function deleteNote(id) {
  if (State.live?.noteId === id) { toast('这份笔记正在录音，请先停止录音'); return; }
  const n = await DB.get('notes', id);
  await DB.del('notes', id);
  toast('笔记已删除');
  if (location.hash.slice(1).startsWith('note-' + id) || location.hash.slice(1).startsWith('desk-' + id)) Nav.back(n ? 'course-' + n.courseId + '~notes' : 'home');
  else route();
}
/* 重命名：课程 / 笔记 / 课件，任何地方放一个 data-rename="course:id|note:id|file:id" 的按钮就行 */
async function renameItem(kind, id) {
  const store = { course: 'courses', note: 'notes', file: 'files' }[kind];
  const obj = store && await DB.get(store, id); if (!obj) return;
  const key = kind === 'course' ? 'name' : kind === 'note' ? 'title' : 'name';
  const ext = kind === 'file' ? (String(obj.name).match(/\.[a-z0-9]{1,5}$/i) || [''])[0] : '';
  const label = { course: '课程', note: '笔记', file: '课件' }[kind];
  modal(`<h2>重命名${label}</h2><div class="field"><input id="rn-in" type="text" value="${esc(obj[key] || '')}"></div>
    <div class="row" style="justify-content:flex-end"><button class="btn" data-close>取消</button><button class="btn primary" id="rn-ok">保存</button></div>`, (box, close) => {
    const inp = $('#rn-in', box); inp.focus();
    // 课件只选中文件名，扩展名留着
    inp.setSelectionRange(0, ext && inp.value.endsWith(ext) ? inp.value.length - ext.length : inp.value.length);
    const save = async () => {
      let v = inp.value.trim();
      if (!v) { toast('名字不能是空的'); return; }
      if (ext && !/\.[a-z0-9]{1,5}$/i.test(v)) v += ext;
      const saved = await DB.patch(store, id, fresh => {
        fresh[key] = v;
        if (kind === 'course') fresh.code = courseCode(v);
      });
      if (!saved) { close(); toast('内容已被删除'); return; }
      if (kind === 'note' && Board.current && Board.current.note && Board.current.note.id === id) Board.current.note.title = v;
      if (kind === 'course') await loadCourses();
      close(); toast('改好了', 1200); route();
    };
    $('#rn-ok', box).onclick = save;
    inp.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) save(); };
  });
}
document.addEventListener('click', e => {
  const b = e.target.closest && e.target.closest('[data-rename]');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  const d = b.closest('details'); if (d) d.open = false;
  const [kind, id] = b.dataset.rename.split(':');
  renameItem(kind, id);
}, true);
document.addEventListener('click', async e => {
  const b = e.target.closest && e.target.closest('[data-del-course],[data-del-note]');
  if (!b) return;
  e.preventDefault(); e.stopPropagation();
  if (!b.dataset.armed) {
    b.dataset.armed = '1'; b.dataset.old = b.innerHTML; b.classList.add('armed');
    b.textContent = b.dataset.delCourse ? '再点一次：删除这门课和里面所有课件、笔记、录音' : '再点一次删除';
    setTimeout(() => { if (b.isConnected && b.dataset.armed) { delete b.dataset.armed; b.innerHTML = b.dataset.old; b.classList.remove('armed'); } }, 3500);
    return;
  }
  if (b.dataset.delCourse) await deleteCourse(b.dataset.delCourse); else await deleteNote(b.dataset.delNote);
}, true);
