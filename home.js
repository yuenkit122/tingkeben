/* 课程主页。仅从本机数据计算，不为首页发起 AI 请求。 */
const DeskHome = (() => {
  // 首页、开机修复和全局搜索共用内存摘要。不要缓存课件原文、画板、音频或整条笔记。
  const cache = new Map();
  const normalize = s => String(s || '').normalize('NFKC').toLowerCase();
  const wordsOf = s => normalize(s).split(/\s+/).filter(Boolean);
  // 「这里断网了」「没有听出字」那种记号行不是老师说的话，搜不到它
  const transcript = g => g.gap ? '' : normalize([g.en, g.zh].filter(Boolean).join('\n'));
  const summaries = {
    files: ({id,courseId,status,name,moodleTitle,folder,phase,addedAt,prep,hasBlob,blob}) =>
      ({id,courseId,status,name,moodleTitle,folder,phase,addedAt,prep:prep && {terms:prep.terms},hasBlob:!!(hasBlob || blob)}),
    notes: ({id,courseId,title,createdAt,updatedAt,status,study,mastered,wrong,todo,sessionId,sessionIds,markdown,prevMarkdown}) =>
      ({id,courseId,title,createdAt,updatedAt,status,mastered,wrong,todo,sessionId,sessionIds,markdown,prevMarkdown:!!prevMarkdown,
        study:study && {points:(study.points || []).map(p => ({id:p.id})),quiz:(study.quiz || []).map(q => q && ({q:q.q}))}}),
    sessions: ({id,courseId,title,startedAt,segments}) => ({id,courseId,title,startedAt,
      lines:(segments || []).filter(g => g && !g.gap).map(g => ({t:g.t,text:transcript(g)}))})
  };
  DB.onChange(store => store ? cache.delete(store) : cache.clear());
  let expire;
  function list(store) {
    clearTimeout(expire);
    expire = setTimeout(() => cache.clear(), 5 * 60 * 1000);
    if (!cache.has(store)) {
      const read = DB.all(store).then(rows => rows.map(summaries[store]));
      cache.set(store, read);
      read.catch(() => { if (cache.get(store) === read) cache.delete(store); });
    }
    return cache.get(store);
  }

  // 只记当前标签页最近打开的几项，不在云端保存浏览记录和搜索词。
  const historyKey = 'tingkeben.recent';
  function recentIds() {
    try { const ids = JSON.parse(sessionStorage.getItem(historyKey) || '[]'); return Array.isArray(ids) ? ids : []; }
    catch (e) { return []; }
  }
  function opened(type, id) {
    const key = type + ':' + id;
    try { sessionStorage.setItem(historyKey, JSON.stringify([key,...recentIds().filter(x => x !== key)].slice(0,8))); } catch (e) {}
  }
  const paths = {
    search: '<circle cx="10.5" cy="10.5" r="6.8"/><path d="m16 16 5 5"/>',
    plus: '<path d="M5 12h14M12 5v14"/>',
    calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v4m10-4v4M3 10h18M7 14h2m3 0h1m3 0h1M7 17h2m3 0h1"/>',
    sync: '<path d="M3 10a9 9 0 0 1 15-4l2 2m0-5v5h-5m6 6a9 9 0 0 1-15 4l-2-2m0 5v-5h5"/>',
    arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
    paper: '<path d="M6 3h8l5 5v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm7 0v6h6M8 13h7m-7 4h5"/>',
    more: '<path d="M5 12h.01m7 0h.01M19 12h.01" stroke-width="3.4"/>',
    tick: '<path d="m5 12 5 5L20 7"/>',
    x: '<path d="m6 6 12 12m0-12L6 18"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  };
  function icon(name) {
    return `<svg class="line-icon" viewBox="0 0 24 24" aria-hidden="true">${paths[name]}</svg>`;
  }
  const color = (c, i = 0) => /^#[\da-f]{6}$/i.test(c.color) ? c.color : COLORS[i % COLORS.length];
  function title(c) {
    const name = shortName(c.name);
    const code = c.code || courseCode(c.name);
    return code && name.replace(/\s/g, '').toUpperCase().startsWith(code.toUpperCase())
      ? name.replace(/^[a-z]{3,4}\s?\d{4}[\s:–—-]*/i, '') || name : name;
  }
  function book(c, i) {
    return `<span aria-hidden="true" class="book-cover" style="--cover:${color(c, i)}"><i></i></span>`;
  }
  function courseCard(c, i, files, notes, sessions) {
    const id = esc(c.id), code = c.code || courseCode(c.name);
    const link = (tab, text, n) => `<a href="#course-${id}~${tab}">${text} <strong>${n}</strong></a>`;
    return `<article class="subject">
      <a class="subject-main" href="#course-${id}" title="${esc(c.name)}">
        ${book(c, i)}
        <div>${code ? `<small>${esc(code)}</small>` : ''}<h3>${esc(title(c))}</h3></div>
      </a>
      <details class="more"><summary aria-label="${esc(c.name)}的操作">${icon('more')}</summary>
        <div class="more-menu"><button data-study="${id}">进入课堂</button><button data-rename="course:${id}">重命名</button>
        <button data-course-settings="${id}">课程设置</button><button class="danger-text" data-keep data-del-course="${id}">删除课程</button></div>
      </details>
      ${c.examDate ? `<div class="subject-exam">考试 · ${esc(c.examDate)} · ${examCountdown(c.examDate)}</div>` : ''}
      <div class="subject-counts">${link('files','课件', files)}${link('notes','笔记', notes)}${link('sessions','录音', sessions)}</div>
    </article>`;
  }

  const create = () => `<button class="btn primary" id="new-course">${icon('plus')}新建课程</button>`;
  const sync = () => `<button class="btn" id="sync-moodle">${icon('sync')}同步 Moodle</button>`;
  const search = () => `<button class="find-open" data-find aria-label="搜索课程、课件、笔记和录音">${icon('search')}<span>搜索学习资料</span><kbd>${/Mac/.test(navigator.platform) ? '⌘' : 'Ctrl '}K</kbd></button>`;
  // 设置 AI 那一格：已经填好的不能还写「设置」，只差一家就写明差哪一家
  function aiReady() {
    const s = Settings.load(), ai = AI.textAI(s), gem = !!s.geminiKey;
    if (ai.ready && gem) return ['AI 已经配好', `${s.claudeKey && s.deepseekKey ? 'Claude、DeepSeek、Gemini' : `${ai.label}、Gemini`} 都填了，点这里可以改`, true];
    if (ai.ready) return ['还差 Gemini 的 key', `${ai.label} 填好了；上课实时转写要 Gemini`];
    if (gem) return [`还差 ${ai.lack || 'DeepSeek'} 的 key`, 'Gemini 填好了；' + ai.need];
    return ['设置 AI 笔记和转写', '按需配置 Claude（或 DeepSeek）、Gemini'];
  }
  function welcome() {
    const ai = aiReady();
    return `<section class="campus welcome">
      <div class="campus-copy">
        <small>${ICON.book} 欢迎使用听课本</small>
        <h2>从第一门课开始</h2>
        <p>给课程起个名字，就能写笔记、导入课件或录音。<br>已经在用 Moodle？也可以直接同步课程。</p>
        <div class="row">${create()}${sync()}</div>
      </div>
    </section>
    <div class="quick-start">
      <button id="welcome-cloud">${icon('sync')}<span><b>从其他设备恢复课程</b><small>登录已设置的云服务</small></span>${icon('arrow')}</button>
      <button id="welcome-guide">${ICON.spark}<span><b>${esc(ai[0])}</b><small>${esc(ai[1])}</small></span>${icon('arrow')}</button>
      <button id="welcome-ext">${icon('paper')}<span><b>连接 Moodle</b><small>查看听课本助手安装方法</small></span>${icon('arrow')}</button>
    </div>`;
  }
  // 课表找不到对应课程时只提供管理入口，防止录音被放进错误的课程。
  function spotlight(recent) {
    const n = Schedule.next();
    const c = n && State.courses.find(x => x.id === n.entry.courseId);
    const note = recent.find(x => x.status !== 'generating' && x.status !== 'error');
    const course = (note && State.courses.find(x => x.id === note.courseId)) || State.courses[0];
    const when = n && Schedule.when(n);
    const label = n ? (n.live ? '正在上课' : '下一节课') : note ? '继续学习' : '最近添加';
    const name = n ? Schedule.courseName(n.entry) : note ? note.title : State.courses[State.courses.length - 1]?.name || '';
    const info = n ? (c ? [when + '–' + n.entry.end, n.entry.room, n.inMs < 3600e3 && Schedule.countdown(n)].filter(Boolean).join('  ·  ') : '课程已移除，请在课表中重新安排。')
      : note ? course.name : '导入课件，或直接开始一份课堂笔记。';
    const primary = n ? (c ? `<button class="btn primary" data-study="${esc(c.id)}">${ICON.mic}进入课堂</button>` : '')
      : `<a class="btn primary" href="#${note ? 'note-' + esc(note.id) : 'course-' + esc(State.courses[State.courses.length - 1]?.id)}">${note ? '打开笔记' : '进入课程'}${icon('arrow')}</a>`;
    return `<section class="campus"><div class="campus-copy">
      <small>${n ? icon('clock') : ICON.book}${label}</small>
      <h2 title="${esc(name)}">${esc(name)}</h2><p>${esc(info)}</p>
      <div class="row">${primary}<button class="btn" id="sched-list">${icon('calendar')}我的课表</button></div>
    </div></section>`;
  }
  // spoken：老师课上说的、确认过日期的事（todos.js 从各段录音里收来的）。原有的截止日期一条不少、行为不变，只是按日期排在一起
  let spoken = [], spokenAll = [];   // 首页放前 6 条；「存进日历」存全部
  function deadlines() {
    const due = Deadlines.upcoming(6);
    const mixed = spoken.length && typeof Todos !== 'undefined' ? Todos.mergeAgenda(due, spoken) : null;
    const row = d => {
      const date = new Date(d.due);
      const c = State.courses.find(c => c.id === d.courseId);
      const when = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      const status = d.todo ? (/add submission|submit/i.test(d.todo) ? '待提交' : /attempt/i.test(d.todo) ? '待完成' : d.todo) : '';
      const meta = [c ? c.code || c.name : courseCode(d.course || '') || d.course, when, status].filter(Boolean);
      return `<div class="due-row${d.due - Date.now() < 3 * 86400e3 ? ' urgent' : ''}">
        <time datetime="${date.toISOString()}">${date.getMonth()+1}月<b>${date.getDate()}</b></time>
        <div>${/^https?:\/\//i.test(d.url) ? `<a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.name)}</a>` : `<b>${esc(d.name)}</b>`}
        <small>${esc(meta.join(' · '))}</small><small class="remaining" data-due="${Number(d.due)}">${Deadlines.left(d.due)}</small></div>
        <button class="done-task" data-dl-done="${esc(d.id)}" aria-label="完成 ${esc(d.name)}" title="标记完成">${icon('tick')}</button>
        ${d.manual ? `<button data-dl-del="${esc(d.id)}" aria-label="删除 ${esc(d.name)}" title="删除">${icon('x')}</button>` : ''}
      </div>`;
    };
    return `<section class="agenda" id="agenda-due"><div class="block-title"><h2>即将截止</h2><button id="dl-add">${icon('plus')}添加</button></div>
      ${mixed ? mixed.map(r => r.kind === 'todo' ? Todos.agendaRow(r.x, icon) : row(r.d)).join('') : due.length ? due.map(row).join('') : '<p>暂无待交作业或测验</p>'}
      ${mixed && spokenAll.length > spoken.length ? Todos.moreRow(spokenAll.slice(spoken.length)) : ''}
      ${Ext.version() ? '<button id="dl-refresh">从 Moodle 更新</button>' : ''}${mixed ? `<button id="dl-ics" data-td-act="ics" title="下载一个日历文件，iPad 上点开就能加进系统日历">存进日历</button><small class="td-ics-how">「存进日历」会下载一个日历文件（.ics）。${esc(Todos.ICS_HOW)}</small>` : ''}</section>`;
  }

  async function vocabulary(courses, target, filesByCourse) {
    let due = 0, first = '', failed = false;
    for (const c of courses) {
      if (!target.isConnected) return;
      try {
        const n = Learn.vstats(await Learn.vocab(c.id, filesByCourse && filesByCourse.get(c.id))).due;
        due += n;
        if (n && !first) first = c.id;
      } catch (e) { failed = true; }
    }
    if (!target.isConnected) return;
    target.textContent = failed ? '查看生词本' : due ? `待复习 ${due} 个` : '今日已清空';
    const link = target.closest('a');
    if (first && link) link.href = '#vocab~' + first;
  }

  function progress(notes) {
    const totals = notes.reduce((a, n) => {
      const p = Study.progress(n);
      a.done += p.done; a.total += p.total;
      return a;
    }, {done: 0, total: 0});
    const pct = totals.total ? Math.round(totals.done / totals.total * 100) : 0;
    const wrong = Learn.wrongList(notes, State.courses).length;
    const todos = notes.filter(n => (n.todo || []).some(x => !x.done));
    const week = Learn.week(notes);
    return `<section class="agenda progress-box"><div class="block-title"><h2>学习进度</h2><a href="#review">去复习 ${icon('arrow')}</a></div>
      <div class="study-summary">
        <div class="mastery" style="--progress:${pct}%"><b>${totals.total ? pct+'%' : '—'}</b></div>
        <div><b>${totals.total ? `已掌握 ${totals.done} / ${totals.total} 个知识点` : '还没有知识点'}</b><small>${totals.total ? `本周新增 ${week.n} 份笔记` : '生成笔记时勾选「重点」'}</small></div>
      </div>
      <a class="learning-link" href="#vocab">生词本<span id="ls-w">查看生词</span></a>
      <a class="learning-link" href="#wrong">错题本<span>${wrong ? `待练习 ${wrong} 道` : '暂无错题'}</span></a>
      ${todos.length ? `<button id="todo-notes" class="learning-link">未弄懂的内容<span>涉及 ${todos.length} 份笔记</span></button>` : ''}
      <a class="learning-link" href="#marks">考前重点${icon('arrow')}</a>
    </section>`;
  }

  function noteRow(n) {
    const c = State.courses.find(x => x.id === n.courseId);
    const status = n.status === 'error' ? '生成失败' : n.status === 'generating' ? '生成中' : noteSessionIds(n).length ? '含录音' : '';
    return `<a class="recent-row" href="#note-${esc(n.id)}">${icon('paper')}<span><b>${esc(n.title)}</b>
      <small>${esc([c && (c.code || c.name), status].filter(Boolean).join(' · '))}</small></span>
      <time>${fmtDate(n.updatedAt || n.createdAt)}</time></a>`;
  }
  let renderId = 0;
  function bindStudy(host) {
    $$('[data-study]', host).forEach(b => b.onclick = () => {
      const c = State.courses.find(x => x.id === b.dataset.study);
      if (c) openClassroom(c); else toast('找不到这门课，请检查课表');
    });
  }
  // 只更新时效性文字，不让定时器重画课件、笔记或打断正在操作的菜单。
  let refreshTime, homeTimer;
  function tick() {
    clearTimeout(homeTimer);
    if (document.hidden || !$('#spotlight')) { if (!$('#spotlight')) refreshTime = null; return; }
    refreshTime?.();
    homeTimer = setTimeout(tick,30000);
  }
  document.addEventListener('visibilitychange', tick);

  async function render() {
    const id = ++renderId, hash = location.hash, courses = State.courses;
    const date = new Date().toLocaleDateString('zh-CN', {month:'long',day:'numeric',weekday:'long'});
    const has = courses.length > 0;
    const [files, notes, sessions] = has ? await Promise.all([list('files'), list('notes'),
      Promise.all(courses.map(c => DB.count('sessions', 'courseId', c.id)))]) : [[], [], []];
    if (id !== renderId || hash !== location.hash) return;
    const byCourse = new Map(courses.map(c => [c.id, []])), counts = new Map();
    for (const f of files) if (byCourse.has(f.courseId)) byCourse.get(f.courseId).push(f);
    const current = notes.filter(n => byCourse.has(n.courseId));
    for (const n of current) counts.set(n.courseId, (counts.get(n.courseId) || 0) + 1);
    const recent = current.sort((a,b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt)).slice(0,6);
    view.innerHTML = `<div class="study-home">
      <header class="home-top"><h1>课程主页</h1><span>${date}</span>
        ${has ? `<div class="row">${search()}${sync()}${create()}</div>` : ''}</header>
      ${!has ? welcome() : `<div id="spotlight">${spotlight(recent)}</div>
        <div class="home-layout">
          <section class="my-subjects"><div class="block-title"><h2>我的课程 <span>${courses.length}</span></h2></div>
            <div class="subjects">${courses.map((c,i) => courseCard(c, i, byCourse.get(c.id).length, counts.get(c.id) || 0, sessions[i])).join('')}</div>
          </section>
          <aside class="agenda-column">${deadlines()}${progress(current)}${homeHint(keysReady())}</aside>
          <section class="home-recent">${recent.length ? `<div class="block-title"><h2>最近笔记</h2><button data-find="笔记">查看全部 ${icon('arrow')}</button></div>
            <div class="recent-list">${recent.map(noteRow).join('')}</div>` : ''}
            ${weekPrep(files)}</section>
        </div>`}
      </div>`;
    $('#new-course').onclick = () => courseModal();
    $('#sync-moodle').onclick = () => syncModal();
    if (!has) {
      $('#welcome-guide').onclick = () => { if (aiReady()[2]) location.hash = 'settings~ai'; else setupGuide(); };
      $('#welcome-cloud').onclick = () => cloudLoginModal();
      $('#welcome-ext').onclick = extGuide;
      return;
    }
    bindStudy(view);
    $('#sched-list').onclick = scheduleModal;
    const banner = $('#spotlight');
    const last = recent.map(({id,courseId,title,status}) => ({id,courseId,title,status}));
    let html = spotlight(last);
    refreshTime = () => {
      if (!banner.isConnected) return;
      const next = spotlight(last);
      if (html !== next && !banner.contains(document.activeElement)) {
        banner.innerHTML = html = next;
        bindStudy(banner);
        $('#sched-list',banner).onclick = scheduleModal;
      }
      $$('.remaining',view).forEach(el => {
        const t = Deadlines.left(Number(el.dataset.due));
        if (el.textContent !== t) el.textContent = t;
      });
    };
    clearTimeout(homeTimer);
    if (!document.hidden) homeTimer = setTimeout(tick,30000);
    vocabulary(courses, $('#ls-w'), byCourse);
    const todo = $('#todo-notes');
    if (todo) todo.onclick = () => find('待办');
    $$('[data-find]',view).forEach(b => b.onclick = () => find(b.dataset.find));
    $$('[data-course-settings]',view).forEach(b => b.onclick = () => courseModal(courses.find(c => c.id === b.dataset.courseSettings)));
    $$('[data-prep]',view).forEach(b => b.onclick = () => openDocModal(b.dataset.prep, 'prep'));
    const bindDue = () => {
    const refresh = $('#dl-refresh');
    if (refresh) refresh.onclick = async () => { refresh.disabled = true; await Deadlines.refresh(); if (refresh.isConnected) render(); };
    $('#dl-add').onclick = () => Deadlines.addModal(render);
    $$('[data-dl-del]', view).forEach(b => confirmClick(b, '删除', () => { Deadlines.remove(b.dataset.dlDel); render(); }));
    $$('[data-dl-done]', view).forEach(b => b.onclick = () => {
      if (!Deadlines.mark(b.dataset.dlDone, true)) return;
      toast('已标记完成', 6000);
      const undo = document.createElement('button');
      undo.textContent = '撤回'; undo.id = 'undo-deadline';
      undo.onclick = () => {
        if (!Deadlines.mark(b.dataset.dlDone, false)) return;
        toast('已恢复截止日期');
        if ($('.study-home')) render();
      };
      $('#toast').appendChild(undo);
      render();
    });
    };
    bindDue();
    // 老师课上说的事：读各段录音要一点时间，所以首页先照常画出来，读到了再把「即将截止」这一块换掉（其他地方不动）
    if (typeof Todos !== 'undefined') {
      const upcomingAll = () => Deadlines.load().items.filter(x => x.due > Date.now() - 3600e3 && !x.done);
      const home = $('.study-home', view);
      // 勾完成 / 改日期 / 移除 / 听原话 / 存进日历：挂在首页这一层上，「即将截止」那一块重画也不用重挂
      Todos.bind(home, {
        items: () => spokenAll, deadlines: upcomingAll, label: '即将截止',
        after: () => { if ($('.study-home')) render(); },   // 撤回时首页已经重画过一遍了：只要人还在首页就再画
      });
      Todos.homeItems(200).then(items => {
        if (id !== renderId || !home.isConnected) return;
        // 画出来的东西变没变：列出来的那几条 + 底下「还有 N 条没列在上面，最早的一条 X 截止」那一行。
        // 只比条数不够：没列出来的那几条里最早的一条改了日期，条数没变，那一行却该换了
        const shown = () => JSON.stringify(spoken) + (spokenAll.length > spoken.length ? Todos.moreRow(spokenAll.slice(spoken.length)) : '');
        const before = shown();
        spokenAll = items; spoken = items.slice(0, 6);
        const host = $('#agenda-due', home);
        if (!host || shown() === before || host.contains(document.activeElement)) return;
        host.outerHTML = deadlines();
        bindDue();
      }).catch(() => {});
    }
    const hint = $('[data-hint]', view);
    if (hint) {
      $('[data-hint-x]', hint).onclick = () => {
        try {
          const done = JSON.parse(localStorage.getItem('tingkeben.hints') || '{}') || {};
          done[hint.dataset.hint] = 1; localStorage.setItem('tingkeben.hints', JSON.stringify(done));
        } catch (e) {}
        hint.remove();
      };
      if (hint.dataset.hint === 'claude6') $('a', hint).onclick = $('[data-hint-x]', hint).onclick;   // 点「去看看」也算看过了，不再说第二遍
      const act = $('[data-hint-act]', hint);
      if (act) act.onclick = () => act.dataset.hintAct === 'guide' ? setupGuide() : cloudLoginModal();
    }
  }

  // 只有打开搜索时才读取录音转写。按录音分组，每段给出匹配的句子和时间。
  function find(filter = '') {
    modal(`<header class="find-top"><h2>搜索学习资料</h2><button class="btn small ghost" data-close>关闭</button></header>
      <label class="find-input">${icon('search')}<input type="search" aria-label="搜索关键词" placeholder="课程、课件名、笔记或课堂原话" autocomplete="off" id="find-q"></label>
      <div class="find-filters">${['','课程','课件','笔记','录音','待办'].map(t => `<button data-type="${t}">${t || '全部'}</button>`).join('')}</div>
      <div class="find-summary"><span class="hint" role="status" id="find-total">正在读取本机资料…</span><button type="button" id="find-clear" hidden>清除最近记录</button></div><div id="find-results"></div>`, (box, close) => {
      box.classList.add('finder');
      const q = $('#find-q',box), results = $('#find-results',box), count = $('#find-total',box);
      q.focus();
      const names = new Map(State.courses.map(c => [c.id, c.name]));
      let entries, limit = 40, timer, pendingKey;
      const clear = $('#find-clear',box);
      clear.onclick = () => { try { sessionStorage.removeItem(historyKey); } catch (e) {} paint(); q.focus(); };
      const entry = (type, name, item, url, body = '') => ({
        type, name, id: item.id, url, course: names.get(item.courseId) || '',
        title: normalize(name), terms: normalize([name, names.get(item.courseId)].join(' ')), body: type === '笔记' ? body : normalize(body),
        lines: item.lines
      });
      function paint() {
        const words = wordsOf(q.value);
        $$('[data-type]',box).forEach(b => b.setAttribute('aria-pressed', String(filter === b.dataset.type)));
        if (!entries || !q.isConnected) return;
        const recent = words.length ? [] : recentIds();
        const matches = [];
        for (const x of entries) {
          if (filter && x.type !== filter) continue;
          const order = recent.indexOf(x.type + ':' + x.id);
          const rest = words.filter(w => !x.terms.includes(w));
          if (!rest.length) {
            const score = order >= 0 ? order - 10 : words.every(w => x.title.includes(w)) ? 0 : 1;
            const line = words.length && x.lines?.find(g => words.every(w => g.text.includes(w)));
            matches.push({x, score, line, query:line ? words.join(' ') : ''});
          } else if (x.lines) {
            const line = x.lines.find(g => rest.every(w => g.text.includes(w)));
            if (line) matches.push({x, score:2, line, query:rest.join(' ')});
          } else if (x.body) {
            if (rest.every(w => x.body.includes(w))) matches.push({x, score:2, line:{text:x.body}, query:rest.join(' ')});
          }
        }
        matches.sort((a,b) => a.score - b.score);
        const recentCount = matches.filter(m => m.score < 0).length;
        clear.hidden = !recentCount;
        count.textContent = matches.length ? (recentCount ? '最近打开 · 当前标签页' : '找到 ' + matches.length + ' 项') : '没有匹配的资料，试试其他关键词或分类。';
        results.innerHTML = matches.slice(0,limit).map(({x,line,query},i) => {
          let excerpt = '';
          if (line) {
            const key = query.split(' ')[0], pos = line.text.indexOf(key);
            const end = line.text.indexOf('\n',pos);
            const a = Math.max(0,pos-25,line.text.lastIndexOf('\n',pos)+1);
            const b = Math.min(pos+key.length+62,end < 0 ? line.text.length : end);
            const snippet = (a && line.text[a-1] !== '\n' ? '…' : '') + esc(line.text.slice(a,pos)) + '<mark>' + esc(key) + '</mark>' +
              esc(line.text.slice(pos+key.length,b)) + (b < line.text.length && line.text[b] !== '\n' ? '…' : '');
            excerpt = '<small class="find-snippet">' + (line.t != null ? '<time>' + fmtTime(line.t) + '</time>' : '') + snippet + '</small>';
          }
          return (recentCount && i === recentCount ? '<div class="find-rest">其他资料</div>' : '') +
            `<button class="found" data-result="${i}"><small>${x.type}</small>
            <span><b>${esc(x.name)}</b>${x.course ? `<small>${esc(x.course)}</small>` : ''}${excerpt}</span>${icon('arrow')}</button>`;
        }).join('') + (matches.length > limit ? '<button class="btn small" id="more-found">显示更多</button>' : '');
        results.onclick = async e => {
          if (e.target.closest('#more-found')) { limit += 40; paint(); return; }
          const b = e.target.closest('[data-result]');
          if (!b) return;
          const {x,query} = matches[b.dataset.result];
          if (x.url) {
            close();
            if (x.type === '录音' && query) {
              if (location.hash !== '#' + x.url) { Nav.setTab(x.url); await route(); }
              const field = $('#s-search');
              if (field && location.hash === '#' + x.url) {
                field.value = query;
                field.dispatchEvent(new Event('input'));
              }
            } else if (x.type === '待办') {
              const openTodo = () => { const section = $('.todo-card'); if (section) { section.open = true; section.scrollIntoView({block:'nearest'}); } };
              if (location.hash === '#' + x.url) openTodo();
              else { Nav.setTab(x.url); await route(); openTodo(); }
            } else Nav.go(x.url);
            return;
          }
          const f = await DB.get('files', x.id);
          if (!q.isConnected) return;
          if (!f) { toast('课件已移除，请重新搜索'); return; }
          close();
          if (f.status === 'link') openLink(f);
          else if (f.status === 'ready' || /\.pdf$/i.test(f.name)) openDocModal(f.id);
          else Nav.go('course-' + f.courseId);
        };
      }
      results.onkeydown = e => {
        if (e.isComposing || !['ArrowUp','ArrowDown'].includes(e.key)) return;
        const rows = $$('button',results), i = rows.indexOf(e.target);
        if (i < 0) return;
        e.preventDefault();
        (e.key === 'ArrowUp' ? rows[i-1] || q : rows[i+1] || rows[i]).focus();
      };
      q.oninput = () => { results.scrollTop = 0; pendingKey = null; clearTimeout(timer); limit = 40; timer = setTimeout(paint, 80); };
      q.onkeydown = e => {
        if (e.isComposing) return;
        if (e.key === 'Enter' || e.key === 'ArrowDown') {
          e.preventDefault(); clearTimeout(timer);
          if (!entries) { pendingKey = e.key; return; }
          paint();
          const first = $('.found', results);
          if (first) e.key === 'Enter' ? first.click() : first.focus();
        }
      };
      $$('[data-type]',box).forEach(b => b.onclick = () => { pendingKey = null; filter = b.dataset.type; limit = 40; paint(); });
      paint();
      Promise.all(['files','notes','sessions'].map(list)).then(([files,notes,sessions]) => {
        if (!q.isConnected) return;
        entries = State.courses.map(c => entry('课程', c.name, c, 'course-' + c.id, c.code));
        const valid = x => names.has(x.courseId);
        for (const n of notes.filter(valid).sort((a,b) => (b.updatedAt || b.createdAt) - (a.updatedAt || a.createdAt))) {
          entries.push(entry('笔记', n.title, n, 'note-' + n.id, n.searchText ??= normalize(n.markdown)));
          for (const x of n.todo || []) if (!x.done) entries.push(entry('待办', x.t || n.title, n, 'note-' + n.id, n.title));
        }
        for (const f of files.filter(valid)) entries.push(entry('课件', f.name, f, '', f.moodleTitle));
        for (const s of sessions.filter(valid)) entries.push(entry('录音', s.title || fmtDate(s.startedAt), s, 'session-' + s.id));
        paint();
        const first = $('.found', results);
        if (first && pendingKey && document.activeElement === q) {
          pendingKey === 'Enter' ? first.click() : first.focus();
        }
      }).catch(() => { count.textContent = '无法读取本机资料，请关闭后重试。'; });
    });
  }
  document.addEventListener('keydown', e => {
    if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'k' || e.altKey || e.isComposing) return;
    if (!$('#modal').hidden || !State.courses.length || e.target.closest('input,textarea,select,[contenteditable]')) return;
    e.preventDefault(); find();
  });
  return { render, find, list, opened, wordsOf, transcript, vocabulary, icon, book, title, color };
})();
