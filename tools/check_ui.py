"""2.11 界面回归：回看页的三个标签、笔记的阅读 / 手写、开录页的「更多设置」、录音页顶栏、工作台分栏。
无头浏览器、独立存储、外网全拦；麦克风、转写、翻译、播放都是假的，不发任何 AI 请求。"""
from playwright.sync_api import sync_playwright
from check_workflows import BASE, ROOT, serve, until

SEED = r"""async () => {
  const t = new Date(2026, 11, 16, 10, 5).getTime();
  Settings.save({ geminiKey: 'test-key-not-real', deepseekKey: 'test-key-not-real', autoBrief: false });
  // 画 Markdown 的库走 CDN，这里拦掉了：换成只认标题、表格、页码的小假货
  window.marked = { parse: s => s.split(/\n\n+/).map(b => {
    if (/^\|/.test(b)) { const rows = b.split('\n').filter(x => !/^\|[-:| ]+\|$/.test(x)).map(x => x.slice(1, -1).split('|'));
      return '<table><tbody>' + rows.map(r => '<tr>' + r.map(c => '<td>' + c + '</td>').join('') + '</tr>').join('') + '</tbody></table>'; }
    const h = /^(#+) (.*)/.exec(b); return h ? `<h${h[1].length}>${h[2]}</h${h[1].length}>` : '<p>' + b + '</p>'; }).join('') };
  window.DOMPurify = { sanitize: h => h };
  await DB.put('courses', { id: 'c', name: 'ACC1100 Financial Accounting', code: 'ACC1100', createdAt: t, color: COLORS[1] });
  const zh = ['大家早上好', '今天讲权责发生制', '预收收入是负债', '下面看折旧'], en = ['Good morning everyone', 'Today is about accrual accounting', 'Unearned revenue is a liability', 'Now depreciation'];
  const segs = Array.from({ length: 80 }, (_, i) => ({ id: 'g' + i, t: i * 10, en: en[i % 4] + ' ' + i + '.', zh: zh[i % 4] + ' ' + i + '。', status: 'done' }));
  const base = { courseId: 'c', startedAt: t, duration: 800, hasAudio: true, segments: segs, glossary: { depreciation: '折旧' }, confused: [], highlights: [] };
  await DB.put('sessions', { ...base, id: 's1', title: '有速览的课', confused: [{ t: 420, near: segs[42].en }], highlights: [{ t: 300, near: segs[30].en }],
    chat: [{ role: 'user', content: '什么是预收收入', at: t }, { role: 'assistant', content: '老师在（录音 6:20）讲过。', at: t }],
    brief: { v: 1, at: t, segs: 80, tldr: '这节课讲权责发生制。', chapters: [{ t: 0, title: '开场', gist: '回顾' }, { t: 250, title: '预收收入', gist: '负债' }, { t: 550, title: '折旧', gist: '直线法' }],
      points: [{ t: 520, text: '预收收入是负债' }], todos: [{ t: 700, kind: '作业', text: '做练习 3.6', due: '下周五' }], terms: [{ en: 'depreciation', zh: '折旧' }], ask: ['预收收入怎么记'] } });
  await DB.put('sessions', { ...base, id: 's2', title: '没速览的课', startedAt: t + 1, highlights: [{ t: 300, near: segs[30].en }] });
  for (const id of ['s1', 's2']) for (let k = 0; k < 14; k++) await DB.put('audio', { id: id + '_' + String(k).padStart(4, '0'), sessionId: id, idx: k, blob: new Blob([new Int16Array(16000 * 60)]) });
  const text = '=== 第1页 ===\nAccrual basis.\n\n=== 第2页 ===\nUnearned revenue.\n\n=== 第3页 ===\nDepreciation.';
  await DB.put('files', { id: 'f', courseId: 'c', name: 'Week 3.pdf', week: 3, kind: 'lecture', type: 'application/pdf', status: 'ready', pages: 3, text, createdAt: t });
  const wide = '| 比较 | 收付实现制 Cash basis | 权责发生制 Accrual basis | 老师举的例子 |\n|---|---|---|---|\n| 收入什么时候记 | 收到现金时记 | 赚到的时候记 | 健身房一月收了整年会费 |\n| 费用什么时候记 | 付出现金时记 | 发生的时候记 | 预付一整年的保险 |';
  const markdown = '# 第三周笔记\n\n收入在赚到时记。\n\n' + wide + '\n\n' + Array.from({ length: 30 }, (_, i) => '第 ' + i + ' 段，复习时要读的正文。').join('\n\n');
  await DB.put('notes', { id: 'n1', courseId: 'c', title: '没有手写的笔记', sourceFileIds: ['f'], markdown, createdAt: t });
  const ink = { id: 'n2', courseId: 'c', title: '有手写的笔记', sourceFileIds: ['f'], markdown, createdAt: t };
  Board.world(ink).strokes.push({ tool: 'pen', c: '#1b2233', w: 3, p: 1, pts: [[40, 40, .5], [90, 70, .5], [140, 60, .5]] });
  await DB.put('notes', ink);
  await loadCourses(); await route();
  // 播放器：不真的出声，时间由测试来拨
  window.players = [];
  window.Audio = function () { const a = new EventTarget(); Object.assign(a, { paused: true, currentTime: 0, playbackRate: 1, duration: 800, readyState: 4, preload: '', src: '',
      play() { a.paused = false; a.dispatchEvent(new Event('play')); a.onplay?.(); return Promise.resolve(); }, pause() { a.paused = true; a.dispatchEvent(new Event('pause')); a.onpause?.(); },
      load() {}, removeAttribute() {}, tick(t) { a.currentTime = t; a.dispatchEvent(new Event('timeupdate')); a.ontimeupdate?.(); } }); players.push(a); return a; };
}"""

LIVE = r"""() => {
  window.micState = async () => 'granted';
  AudioCapture.prototype.start = async function () { window.capArgs = [...arguments]; this.stop = () => {}; };
  LiveTranscriber.prototype.start = function () { this.stop = async () => {}; this.sendAudio = () => {}; this.unsentSec = () => 0; this.ready = () => true; };
  AI.translateBatch = async ({ items }) => window.failAll ? { items: [] } : { items: items.map(({ id, en }) => ({ id, zh: '中文：' + en })), provider: '假的' };
  window.say = t => { const s = State.live; s.newSamples += 16000 * 6; s.transcriber.onInterim(t); s.transcriber.onFinal(t); };
}"""


class Page:
    def __init__(self, browser, w, h, device, scheme='light', keep=None):
        self.errors, self.outside = [], []
        touch = device != 'desktop'
        self.ctx = browser.new_context(service_workers='block', reduced_motion='reduce', locale='zh-CN', color_scheme=scheme,
                                       viewport={'width': w, 'height': h}, has_touch=touch, is_mobile=touch)
        def route(r):
            if not r.request.url.startswith((BASE, 'blob:', 'data:')) and 'cdnjs' not in r.request.url and 'jsdelivr' not in r.request.url:
                self.outside.append(r.request.url)
            serve(r)
        self.ctx.route('**/*', route)
        self.p = p = self.ctx.new_page()
        p.set_default_timeout(5000)
        p.on('pageerror', lambda e: self.errors.append(str(e)))
        self.run, self.wait, self.click = p.evaluate, p.wait_for_selector, p.click
        p.goto(BASE + '?device=' + device, wait_until='load')
        p.wait_for_selector('.welcome', timeout=15000)
        self.run("window.exitSplash && exitSplash(0)")
        self.run(SEED)

    def go(self, h, sel):
        self.run("h => { location.hash = h; }", h)
        self.wait(sel)

    def tab(self):
        """回看页停在哪个标签：按钮状态和真正露出来的那一块要一致。"""
        k = self.run("document.querySelector('#s-tabs').dataset.tab")
        assert self.p.locator('#s-tabs [aria-selected="true"]').get_attribute('data-stab') == k
        assert self.run("[...document.querySelectorAll('.s-pane')].filter(x => !x.hidden).map(x => x.id)") == ['s-pane-' + k]
        return k

    def seen(self, i, what):
        """第 i 句真的在屏幕里：不在标签条、搜索条、播放条底下。"""
        self.p.wait_for_function("""i => { const r = document.querySelector(`#s-caps .cap[data-i="${i}"]`).getBoundingClientRect();
          const top = document.querySelector('.session-filter').getBoundingClientRect().bottom, foot = document.querySelector('#player').getBoundingClientRect().top;
          return r.height > 0 && r.top >= top - 1 && r.bottom <= foot + 1; }""", arg=i)
        assert self.tab() == 'text', what

    def no_overflow(self, what):
        assert self.run("document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1"), what + '：页面横向溢出'

    def big(self, sels, what, least=44):
        """手指点得准：高和宽都不小于 44px。"""
        for sel in sels:
            for b in self.p.locator(sel).all():
                if not b.is_visible(): continue
                r = b.bounding_box()
                assert r['height'] >= least - .6 and r['width'] >= least - 8, (what, sel, b.inner_text(), r)

    def close(self, name):
        assert not self.errors, self.errors
        assert not self.outside, self.outside
        self.ctx.close()
        print('OK', name)


def check_tabs(browser, w, h, device):
    x = Page(browser, w, h, device)
    p, run, wait, click = x.p, x.run, x.wait, x.click
    x.go('session-s1', '#s-brief .brief-tldr')
    assert x.tab() == 'brief', '有速览：打开就是速览'
    assert p.is_visible('#player'), '播放条任何标签下都在'
    x.no_overflow('速览')
    if device != 'desktop': x.big(['#s-tabs button', '.session-actions .btn', '.gnav .gn-btn', '#p-play'], '回看页')
    size = run("(() => { const r = document.querySelector('#p-play').getBoundingClientRect(); return [r.width, r.height]; })()")
    assert size[0] >= (28 if device == 'desktop' else 43) and abs(size[0] - size[1]) < 14, ('播放键压扁了', size)

    def from_tab(k, act, i, what):
        click('#s-tab-' + k)
        assert x.tab() == k and p.is_visible('#player')
        act()
        x.seen(i, what)

    # 速览里的时间：章节、重点、交代的事
    from_tab('brief', lambda: click('.brief-chapters li:nth-child(3) .tref'), 55, '速览的章节时间')
    from_tab('brief', lambda: click('.brief-points .tref'), 52, '速览的重点时间')
    from_tab('brief', lambda: click('.brief-todos .tref'), 70, '速览里交代的事')
    # 术语：在转写里找
    from_tab('brief', lambda: p.locator('.brief-terms .chip').first.click(), 3, '速览里的术语')
    assert p.input_value('#s-search').lower() == 'depreciation'
    p.fill('#s-search', '')
    # 标记、没听懂
    from_tab('marks', lambda: click('.mark-time'), 30, '标记重点的时间')
    from_tab('marks', lambda: click('[data-cf-go]'), 41, '没听懂 · 跳过去')
    # 问 AI 抽屉里的时间
    click('#s-tab-brief')
    click('#s-ask')
    wait('#drawer.open .msg.assistant .tref')
    p.locator('#drawer .msg.assistant .tref').first.click()
    click('#drawer .quote-pop [data-hear]')   # 先看到这一句原话，再点「从这里听 / 跳到这句」
    p.wait_for_function("document.querySelector('#s-tabs').dataset.tab === 'text'")
    if p.is_visible('#drawer.open'): click('#dr-x')
    x.seen(38, '问 AI 抽屉里的时间')
    # 播放高亮：在别的标签按播放也会亮出正在念的那句；边听边去看速览，不会被拽回来；回到转写再接着跟
    run("players.forEach(a => a.pause())")
    if p.get_attribute('#p-follow', 'aria-pressed') == 'false': click('#p-follow')   # 前面搜索时自动停过跟随
    click('#s-tab-brief')
    click('#p-play')
    p.wait_for_function("players.some(a => !a.paused)")
    run("players.find(a => !a.paused).tick(601)")
    x.seen(60, '播放高亮')
    click('#s-tab-brief')
    run("players.find(a => !a.paused).tick(655)")
    p.wait_for_timeout(120)
    assert x.tab() == 'brief' and run("players.some(a => !a.paused)"), '边听边看速览：声音不停，也不被拽回转写'
    click('#s-tab-text')
    x.seen(65, '回到转写接着跟')
    run("players.forEach(a => a.pause())")
    # 待办里的出处：从课程页点过来，哪怕上次在这段录音里选的是「标记」
    click('#s-tab-marks')
    x.go('course-c~todos', '[data-td-act="hear"]')
    p.locator('[data-td-act="hear"]').first.click()
    p.wait_for_function("location.hash === '#session-s1' && !!document.querySelector('#s-tabs')")
    p.wait_for_function("document.querySelector('#s-tabs').dataset.tab === 'text'")
    x.seen(70, '待办里的出处')
    run("players.forEach(a => a.pause())")
    # 别处跳来（翻原话、问 AI 的出处、搜索都走这一条）
    for t, i in ((130, 13), (640, 64)):
        run("location.hash = 'home'")
        p.wait_for_function("!document.querySelector('#s-tabs')")
        run("t => { SessionJump.set('s1', t); location.hash = 'session-s1'; }", t)
        p.wait_for_function("document.querySelector('#s-tabs')?.dataset.tab === 'text'")
        x.seen(i, 'SessionJump')
        run("players.forEach(a => a.pause())")
    # 首页的全局搜索：搜到课堂原话，点开就是那一句
    run("location.hash = 'home'")
    p.wait_for_function("!document.querySelector('#s-tabs')")
    p.keyboard.press('Control+k')
    p.fill('#find-q', '有速览 liability 62')
    wait('.find-snippet')
    p.press('#find-q', 'Enter')
    wait('#s-caps .current-hit[data-i="62"]', state='attached')
    x.seen(62, '全局搜索')
    # 自己选过的标签，这次打开期间记得住；程序切过去的不算
    run("location.hash = 'home'")
    p.wait_for_function("!document.querySelector('#s-tabs')")
    x.go('session-s1', '#s-tabs')
    assert x.tab() == 'marks', '记住上次自己点的标签'
    # 没有速览：直接是转写，而且第一屏就看得到
    x.go('session-s2', '#s-tabs')
    p.wait_for_function("document.querySelector('#s-title').textContent === '没速览的课'")
    assert x.tab() == 'text', '没有速览：默认打开转写'
    run("window.scrollTo(0, 0)")
    y = run("document.querySelector('#s-caps .cap').getBoundingClientRect().bottom / innerHeight")
    assert y < .7, ('转写不在第一屏', y)
    click('#s-tab-brief')
    assert p.is_visible('#bf-go'), '没有速览时，速览标签里能点「整理速览」'
    x.no_overflow('没有速览')
    # 打印：三块内容都印出来，标签条和按钮不印
    x.go('session-s1', '#s-tabs')
    p.wait_for_function("document.querySelector('#s-title').textContent === '有速览的课'")
    p.emulate_media(media='print')
    for sel in ('.brief-tldr', '.marks-card .mark-item', '.confused-box .cf', '#s-caps .cap[data-i="0"]', '#s-caps .cap[data-i="79"]'):
        assert p.locator(sel).first.is_visible(), '打印少了 ' + sel
    assert p.is_hidden('#s-tabs') and p.is_hidden('#player')
    p.emulate_media(media='screen')
    x.close(f'录音回看 {w}：三个标签；时间、标记、术语、问 AI、待办、别处跳来、播放高亮都自动切到转写并露出那一句；记住选择；打印不少内容')


def check_note(browser):
    # 手机：没有手写的默认阅读；有手写的默认还是画板
    x = Page(browser, 390, 844, 'phone')
    p, run, wait, click = x.p, x.run, x.wait, x.click
    x.go('note-n1', '.note-read #note-body')
    assert p.get_attribute('[data-nv="read"]', 'aria-pressed') == 'true' and p.locator('.board-tools').count() == 0
    sizes = run("[...document.querySelectorAll('#note-body p')].map(e => parseFloat(getComputedStyle(e).fontSize))")
    assert sizes and min(sizes) >= 16, sizes
    tbl = run("(() => { const t = document.querySelector('.note-read .tbl'); t.scrollLeft = 60; return [t.scrollWidth, t.clientWidth, t.scrollLeft, getComputedStyle(t.querySelector('td')).fontSize]; })()")
    assert tbl[0] > tbl[1] + 20 and tbl[2] > 0 and float(tbl[3][:-2]) >= 15, ('表格要能横着滑', tbl)
    x.no_overflow('手机阅读')
    x.big(['#note-view button'], '阅读 / 手写')
    board = run("DB.get('notes','n1').then(n => JSON.stringify(n.board || null))")
    click('[data-nv="write"]')
    wait('.board-tools')
    assert p.locator('.note-read').count() == 0
    run("location.hash = 'home'")
    x.go('note-n1', '.board-tools')   # 记住了「手写」
    click('[data-nv="read"]')
    wait('.note-read #note-body')
    assert board == 'null' or run("DB.get('notes','n1').then(n => (n.board.world.strokes || []).length)") == 0
    # 正在生成的：边写边出字，写完自动换成正文；空白笔记：说清楚，点一下去手写
    run("window.genGo = async () => { await DB.put('notes', { id: 'n3', courseId: 'c', title: '生成中', markdown: '', createdAt: Date.now() }); State.gens.set('n3', { text: '# 写着\\n\\n第一段', listeners: new Set(), ctl: { abort() {} } }); location.hash = 'note-n3'; }; genGo()")
    p.wait_for_function("document.querySelector('.note-read')?.textContent.includes('第一段')")
    run("(async () => { const g = State.gens.get('n3'); await DB.patch('notes', 'n3', n => { n.markdown = '# 写完了\\n\\n最后一段'; }); State.gens.delete('n3'); [...g.listeners].forEach(f => f()); })()")
    p.wait_for_function("document.querySelector('.note-read')?.textContent.includes('最后一段')")
    run("DB.put('notes', { id: 'n4', courseId: 'c', title: '空白的', markdown: '', createdAt: Date.now() })")
    x.go('note-n4', '#nr-write')
    click('#nr-write')
    wait('.board-tools')
    # 有手写的：选了阅读也看得到「这份有手写」，点一下就去画板，不改记住的选择
    x.go('note-n2', '.note-read #note-inkhint, .note-read ~ #note-inkhint, #note-inkhint')
    click('#note-inkhint')
    wait('.board-tools')
    assert run("localStorage.getItem('tingkeben.noteView')") == 'read'
    assert run("DB.get('notes','n2').then(n => n.board.world.strokes.length)") == 1, '手写还在'
    run("localStorage.removeItem('tingkeben.noteView'); location.hash = 'home'")
    p.wait_for_function("!document.querySelector('#note-view')")
    x.go('note-n2', '.board-tools')
    assert p.locator('.note-read').count() == 0, '有手写的笔记，手机上默认还是画板'
    x.close('笔记 手机：没手写的默认阅读、正文不小于 16px、表格能横滑；有手写的默认画板；切换记得住，手写不丢')
    # iPad、电脑：默认不变
    for w, h, device in ((1180, 820, 'ipad'), (820, 1180, 'ipad'), (1440, 900, 'desktop')):
        x = Page(browser, w, h, device)
        x.go('note-n1', '.board-tools')
        assert x.p.locator('.note-read').count() == 0 and x.p.is_visible('#note-view')
        x.click('[data-nv="read"]')
        x.wait('.note-read #note-body')
        assert x.run("parseFloat(getComputedStyle(document.querySelector('#note-body p')).fontSize)") >= 16
        x.no_overflow(f'阅读 {w}')
        x.close(f'笔记 {device} {w}：默认仍是画板，能切到阅读')


def check_live(browser, w, h, device):
    x = Page(browser, w, h, device)
    p, run, wait, click = x.p, x.run, x.wait, x.click
    run(LIVE)
    run("Settings.save({ liveEnglishOnly: false, liveMode: 'SMART', translatePace: 'fast', blockClassDeepSeek: false, saveAudio: false })")
    x.go('live-c', '#l-start')
    # 第一屏：课程、模式、大按钮都在；别的收着，一行小字说清楚现在选的是什么
    for sel in ('#l-course', '#l-interpret', '#l-enonly', '#l-start', '#l-more > summary'):
        r = p.locator(sel).bounding_box()
        assert r and r['y'] >= 0 and r['y'] + r['height'] <= h - (60 if device == 'phone' else 0), (sel, r)
    assert p.locator('#l-start').bounding_box()['height'] >= 54
    for sel in ('#l-speech', '#l-terms', '#l-pace', '#l-guard'): assert p.is_hidden(sel), sel
    now = p.inner_text('#l-now')
    assert '英语' in now and '整理听写' in now and '逐句' in now, now
    # 展开改几样，再收起来：照旧生效
    click('#l-more > summary')
    p.select_option('#l-speech', 'VERBATIM')
    p.fill('#l-terms', 'IFRS, accrual basis')
    p.select_option('#l-pace', 'saver')
    click('#l-guard')
    assert p.is_visible('#l-terms') and p.input_value('#l-terms') == 'IFRS, accrual basis' and p.input_value('#l-speech') == 'VERBATIM', '改了别的选项，填过的不能丢'
    click('#l-more > summary')
    assert p.is_hidden('#l-terms')
    now = p.inner_text('#l-now')
    assert '逐字听写' in now and '2 个关键词' in now and '逐句' not in now, now
    x.no_overflow('开录页')
    click('#l-start')
    wait('#l-stop')
    got = run("(() => { const s = State.live, c = Settings.load(); return [s.mode, s.lessonTerms, c.translatePace, c.blockClassDeepSeek, c.liveEnglishOnly]; })()")
    assert got == ['VERBATIM', ['IFRS', 'accrual basis'], 'saver', True, False], got

    # 顶栏并成一行（手机两行），其余都给字幕
    run("State.live.transcriber.onStatus('live'); State.live.pace = 'fast'")
    for i in range(14): run("i => say('Sentence number ' + i + ' about accrual accounting and revenue.')", i)
    p.wait_for_function("document.querySelectorAll('#captions .zh').length >= 14 || document.querySelectorAll('#captions .cap').length === 14")
    run("document.querySelector('#toast').hidden = true; State.live.transcriber.onInterim('Right now the lecturer is saying this')")
    p.wait_for_function("document.querySelector('#interim .d-en')?.textContent.includes('lecturer')")
    box = run("""(() => { const R = s => document.querySelector(s).getBoundingClientRect(); const a = R('.live-sheet'), t = R('.live-top');
      return { share: a.height / innerHeight, top: t.height, ys: ['#l-stop', '#l-mark', '#l-confused', '#l-focus', '#l-aa'].map(s => { const r = R(s); return r.top + r.height / 2; }) }; })()""")
    if w >= 800:
        assert box['share'] >= .7, box
        assert box['top'] <= 72 and max(box['ys']) - min(box['ys']) < 4, ('顶栏要在一行里', box)
    else: assert box['top'] <= 130 and box['share'] >= .6, box
    for sel in ('#l-stop', '#l-mark', '#l-confused', '#l-focus', '#l-aa > summary', '#l-clock', '#l-status', '.gnav #gn-back, .gnav .gn-btn'):
        assert p.locator(sel).first.is_visible(), '少了 ' + sel
    if device != 'desktop': x.big(['#l-stop', '#l-mark', '#l-confused', '#l-focus', '#l-aa > summary'], '录音页')
    x.no_overflow('录音页')
    assert run("document.querySelector('#l-focus').getAttribute('aria-pressed')") == 'false' , '不自动进「专注」'
    # 正在说的那句：和正文一个颜色、比定稿的英文大
    look = run("""(() => { const S = s => getComputedStyle(document.querySelector(s)); const a = S('#interim .d-en'), b = S('#captions .en');
      return [a.color, getComputedStyle(document.querySelector('.live-sheet')).color, parseFloat(a.fontSize), parseFloat(b.fontSize), a.fontStyle]; })()""")
    assert look[0] == look[1] and look[2] > look[3] + 2 and look[4] == 'normal', look
    # 「Aa」里的字号、双语照旧好用
    click('#l-aa > summary')
    cap = lambda: run("parseFloat(getComputedStyle(document.querySelector('#captions .zh')).fontSize)")
    a = cap(); click('#l-plus'); assert cap() > a
    click('#l-minus'); assert abs(cap() - a) < .1
    p.select_option('#l-view', 'zh'); assert p.locator('#captions .en').first.is_hidden()
    p.select_option('#l-view', 'both'); assert p.locator('#captions .en').first.is_visible()
    assert p.is_visible('#l-voice')
    click('#l-aa > summary')
    # 断线：横幅写了，提示条就不再说第二遍
    run("window.said = []; new MutationObserver(() => { const t = document.querySelector('#toast'); if (!t.hidden) said.push(t.textContent); }).observe(document.querySelector('#toast'), { childList: true, subtree: true, characterData: true, attributes: true })")
    run("State.live.onError('实时转写断开了，正在每 10 秒重连一次，网络恢复后会自动接上。', 'link')")
    assert '断开了' in p.inner_text('#l-err') and p.is_visible('#l-err')
    p.wait_for_timeout(120)
    assert not any('断开了' in s for s in run('said')), run('said')
    run("State.live.transcriber.onStatus('live')")
    # 没翻出来的：安静的一行字，点得到，点了就重翻
    run("window.failAll = true; say('This line fails to translate for now.')")
    wait('#captions [data-retry]')
    assert '点这里重试' in p.inner_text('#captions [data-retry]')
    run("window.failAll = false")
    click('#captions [data-retry]')
    p.wait_for_function("!document.querySelector('#captions [data-retry]')")
    click('#l-stop')
    p.wait_for_function("State.live === null && location.hash.startsWith('#session-')")
    wait('#s-caps .cap')
    assert x.tab() == 'text', '刚下课还没有速览：先看转写'
    x.close(f'开录和录音 {w}：第一屏能开录，收起的设置照旧生效；字幕占 {box["share"]:.0%} 高；断线只说一遍；没翻出来的能点着重试')


def check_desk(browser):
    vis = "() => ['left', 'mid', 'right'].filter(k => { const e = document.querySelector('#dk-cols .dcol[data-col=' + k + ']'); return e && !e.hidden && e.getClientRects().length; })"
    # 竖着折行：同一段文字占了不止一行
    fits = """() => [...document.querySelectorAll('.desk .btn, .desk .seg button')].filter(b => b.getClientRects().length && [...b.childNodes].some(n => {
      if (n.nodeType !== 3 || !n.data.trim()) return false;
      const r = document.createRange(); r.selectNodeContents(n); return new Set([...r.getClientRects()].filter(q => q.width > 1).map(q => Math.round(q.top))).size > 1;
    })).map(b => b.textContent.trim())"""
    for w, h, n in ((1180, 820, 2), (1440, 900, 3)):
        x = Page(browser, w, h, 'desktop')
        p, run, click = x.p, x.run, x.click
        x.go('desk-n1', '#dk-cols .dcol')
        p.wait_for_timeout(400)
        cols = run(vis)
        assert len(cols) == n, (w, cols)
        assert not run(fits), (w, '按钮文字竖着折了行', run(fits))
        x.no_overflow(f'工作台 {w}')
        if n == 2:
            assert cols == ['left', 'mid']
            click('.dk-toggles [data-col="right"]')   # 自己要开第三栏：照开
            p.wait_for_function("() => { const e = document.querySelector('#dk-cols .dcol[data-col=right]'); return !e.hidden && e.getClientRects().length; }")
            assert run(vis) == ['left', 'mid', 'right']
            p.wait_for_timeout(200)
            assert not run(fits), ('三栏时按钮文字折了行', run(fits))
            x.no_overflow('工作台手动三栏')
            run("location.hash = 'home'")
            p.wait_for_function("!document.querySelector('#dk-cols')")
            x.go('desk-n1', '#dk-cols .dcol')
            p.wait_for_timeout(300)
            assert run(vis) == ['left', 'mid', 'right'], '自己打开过第三栏，下次还在'
        x.close(f'工作台 {w}：默认开 {n} 栏，按钮文字不折行' + ('；手动开第三栏照旧可以' if n == 2 else ''))


def check_small(browser):
    x = Page(browser, 390, 844, 'phone')
    p, run, click = x.p, x.run, x.click
    # 生成弹窗：「开始生成」一打开就在屏幕里，勾选框是方的
    run("""async () => { for (let i = 0; i < 14; i++) await DB.put('files', { id: 'm' + i, courseId: 'c', name: 'Week ' + i + ' Lecture with a fairly long file name.pdf', week: i, kind: 'lecture', type: 'application/pdf', status: 'ready', pages: 3, text: '=== 第1页 ===\\nText.', createdAt: Date.now() + i }); }""")
    x.go('course-c', '#c-gen')
    click('#c-gen')
    x.wait('#g-go')
    r = p.locator('#g-go').bounding_box()
    assert r['y'] >= 0 and r['y'] + r['height'] <= 844, ('「开始生成」在屏幕外', r)
    for b in p.locator('#modal input[type=checkbox]').all()[:6]:
        q = b.bounding_box()
        assert abs(q['width'] - q['height']) < 1 and q['width'] >= 18, ('勾选框压扁了', q)
    bad = run("[...document.querySelectorAll('#g-files label')].filter(l => l.scrollHeight > l.clientHeight + 1 || l.offsetHeight < 44).length")
    assert not bad, '课件名折行时上下两条叠在一起了'
    p.keyboard.press('Escape')
    # 画笔颜色是正圆；深浅色的颜色变量都补齐了（不再是老的米色）
    x.go('note-n2', '.board-tools .colors button')
    dot = run("(() => { const c = getComputedStyle(document.querySelector('.board-tools .colors button'), '::after'); return [c.width, c.height]; })()")
    assert dot[0] == dot[1] != 'auto', ('颜色点不是正圆', dot)
    cool = "(() => { const s = getComputedStyle(document.documentElement); const e = document.createElement('i'); document.body.append(e); const out = ['--paper-2', '--material-solid'].map(k => { e.style.color = s.getPropertyValue(k); return getComputedStyle(e).color.match(/\\d+/g).map(Number); }); e.remove(); return out; })()"
    for theme in ('light', 'dark'):
        run("t => { document.documentElement.dataset.theme = t; }", theme)
        for c in run(cool): assert c[2] >= c[0], (theme, '还有偏黄的老颜色', c)
    x.close('小修：生成按钮一直在屏幕里、勾选框和颜色点不变形、长文件名不叠字、老颜色变量补齐')


def check_extras(browser, w, h, device):
    """2.11.0 收尾：弹窗图标、录音时离开、横幅收放、全部重试、进度卡让位、复盘标题、深色选中。"""
    x = Page(browser, w, h, device)
    p, run, wait, click = x.p, x.run, x.wait, x.click
    shown = lambda s: run("s => { const e = document.querySelector(s); return !!e && !e.hidden && e.getClientRects().length > 0; }", s)
    # 弹窗标题里的图标和字一样大（以前没有尺寸，撑成半屏）
    x.go('desk-n1', '[data-ai-note]')
    for what, js in (('优化笔记', "document.querySelector('[data-ai-note=\"opt\"]').click()"), ('重新生成', "document.querySelector('[data-ai-note=\"gen\"]').click()")):
        run(js)
        wait('#modal h2')
        for svg in run("[...document.querySelectorAll('#modal h2 svg')].map(s => { const r = s.getBoundingClientRect(); return [r.width, r.height]; })"):
            assert 12 <= svg[0] <= 32 and 12 <= svg[1] <= 32, (what, '标题图标大小不对', svg)
        assert what in p.inner_text('#modal h2'), p.inner_text('#modal h2')
        run("document.querySelector('#modal').hidden = true")
    x.go('note-n1~text', '.recap-bar')
    r = run("(() => { const g = document.querySelector('.recap-bar > .grow').getBoundingClientRect(); return [g.width, g.height]; })()")
    assert r[0] >= 220 and r[1] <= 80, ('复盘标题挤成一条', r)
    # 手机上标签排不下：选中的那个整个露出来
    for t in ('vocab', 'points', 'note'):
        x.go('note-n1~' + t, '#n-tabs .on')
        assert run("(() => { const a = document.querySelector('#n-tabs .on').getBoundingClientRect(), b = document.querySelector('#n-tabs').getBoundingClientRect(); return a.left >= b.left - 1 && a.right <= b.right + 1; })()"), (t, '选中的标签被切掉了')
    # 深色：选中的模式按钮看得清
    run("document.documentElement.dataset.theme = 'dark'; Settings.save({ liveEnglishOnly: false, translatePace: 'fast', saveAudio: false })")
    run(LIVE)
    x.go('live-c', '#l-interpret')
    ratio = run("""(() => { const e = [...document.querySelectorAll('.interpret-modes button')].find(b => b.getAttribute('aria-pressed') === 'true' || b.classList.contains('on')), c = getComputedStyle(e);
      const d = document.createElement('canvas').getContext('2d'), lum = v => { d.fillStyle = v; d.fillRect(0, 0, 1, 1); const a = [...d.getImageData(0, 0, 1, 1).data].slice(0, 3).map(k => (k /= 255) <= .03928 ? k / 12.92 : ((k + .055) / 1.055) ** 2.4); return .2126 * a[0] + .7152 * a[1] + .0722 * a[2]; };
      const [a, b] = [lum(c.color), lum(c.backgroundColor)].sort((m, n) => n - m); return (a + .05) / (b + .05); })()""")
    assert ratio >= 4.5, ('深色下选中的模式按钮看不清', ratio)
    run("document.documentElement.dataset.theme = 'light'")
    # 录音时去别的页面：顶上一直有一条能点回去的；录音页自己不放
    click('#l-start')
    wait('#l-stop')
    run("State.live.transcriber.onStatus('live')")
    assert not p.locator('#rec-back').count()
    for page, sel in (('home', '.study-home'), ('course-c', '#c-gen'), ('review', '#view h1'), ('session-s1', '#s-tabs'), ('ask-c', '.chat-dock')):
        x.go(page, sel)
        wait('#rec-back')
        r = p.locator('#rec-back').bounding_box()
        assert p.locator('#rec-back').count() == 1 and r['y'] >= 0 and 44 <= r['height'] <= 60 and r['width'] >= 280, (page, r)
        x.no_overflow(page + ' 录音横条')
    r = p.locator('.chat-dock').bounding_box()
    assert r['y'] + r['height'] <= h + 1, ('问 AI 整页：横条把输入框挤到屏幕外了', r)
    x.go('session-s1', '#s-tabs')
    if device == 'phone' or w == 820:   # 底栏 / 收窄的侧栏：一个红点，滚到哪都在
        where = '.tabbar a.rec' if device == 'phone' else '.nav a.rec'
        assert run("s => getComputedStyle(document.querySelector(s), '::after').width", where) == '8px'
    click('#rec-back')
    wait('#l-stop')
    assert run('location.hash') == '#live' and not p.locator('#rec-back').count()
    # 翻译限流那条横幅：定时换线、重连成功都不算恢复；翻译恢复了自己收；别的横幅不收
    run("State.live.rateLimited = true; State.live.onError('翻译服务暂时受限。原文仍在记录，停止后可在回看页补翻。', 'slow')")
    assert shown('#l-err')
    run("State.live.transcriber.onStatus('rotating'); State.live.transcriber.onStatus('live')")
    assert shown('#l-err') and p.inner_text('#l-status') == '翻译暂时限流', ('换线把限流提示收掉了', p.inner_text('#l-status'))
    run("State.live.rateLimited = false; liveUI.status('live')")
    assert not shown('#l-err') and p.inner_text('#l-status') == '实时转写中', '翻译恢复了，横幅还挂着'
    # 「翻译翻不了」：后来的提示盖不丢它，切走再回来也还在，胶囊不写绿色的「实时转写中」；翻译恢复了才收
    run("State.live.goneSaid = true; State.live.onError('Claude 说额度用完了，也没填 DeepSeek key。', 'tr'); State.live.report('live')")
    assert shown('#l-err') and p.inner_text('#l-status') == '翻译停了', p.inner_text('#l-status')
    run("State.live.transcriber.onStatus('reconnecting'); State.live.onError('实时转写断开了，正在重连。', 'link')")
    assert p.inner_text('#l-err') == '实时转写断开了，正在重连。', '断线更要紧，先显示它'
    run("State.live.transcriber.onStatus('live')")
    assert '额度用完了' in p.inner_text('#l-err'), '连上以后翻译那条没回来'
    run("State.live.micOut = { lost: { secs: 1 }, from: Date.now() }; State.live.onError('收不到声音，这段时间没有录到。', 'mic'); liveUI.status('nosound')")
    assert '收不到声音' in p.inner_text('#l-err') and '额度' not in p.inner_text('#l-err')
    run("State.live.micOut = null; liveUI.status('live')")
    assert '额度用完了' in p.inner_text('#l-err')
    run("State.live.onError('转写内容存不进本机：满了。')")
    assert '额度用完了' in p.inner_text('#l-err') and '存不进本机' in p.inner_text('#l-err'), '两件事都要看得到'
    run("window.toasts = []; window.toast = (t => (m, ...a) => { toasts.push(m); return t(m, ...a); })(toast); 0")
    x.go('home', '.study-home')
    for i in range(3):
        run("State.live.onError('Claude 说额度用完了，也没填 DeepSeek key。', 'tr')")
    assert run("toasts.length") == 0, '同一件事还没解除，别的页面上不再弹第二次'
    run("State.live.rateLimited = true; State.live.onError('翻译服务暂时受限。', 'slow'); State.live.onError('翻译服务暂时受限。', 'slow')")
    assert run("toasts.length") == 1, run('toasts')
    click('#rec-back')
    wait('#l-stop')
    assert shown('#l-err') and '额度用完了' in p.inner_text('#l-err') and '存不进本机' in p.inner_text('#l-err') and p.inner_text('#l-status') == '翻译停了', ('切页回来提示没了', p.inner_text('#l-status'))
    run("State.live.goneSaid = State.live.rateLimited = false; State.live.notices.other = ''; liveUI.status('live')")
    assert not shown('#l-err') and p.inner_text('#l-status') == '实时转写中'
    run("State.live.onError('录音没能存进本机')")
    run("liveUI.status('live')")
    assert shown('#l-err')
    run("State.live.notices = {}")
    # 收不到声音满 10 分钟：只留一条，话不打架；声音回来自己收
    run("State.live.micOut = { t: 1 }; State.live.onError('收不到声音，这段时间没有录到。', 'mic'); liveUI.quiet(10)")
    assert not shown('#l-err') and shown('#l-quiet') and '没有录到声音' in p.inner_text('#l-quiet') and '还在继续' not in p.inner_text('#l-quiet'), p.inner_text('#l-quiet')
    run("State.live.micOut = null; liveUI.status('live')")
    assert not shown('#l-quiet')
    run("liveUI.quiet(10)")
    assert shown('#l-quiet') and '录音还在继续' in p.inner_text('#l-quiet'), '只是没人讲话：还是原来那句'
    run("liveUI.status('live')")
    assert shown('#l-quiet'), '没人讲话那条不跟着状态收'
    run("document.querySelector('#l-quiet').hidden = true")
    # 剩几句没翻：一个按钮全部重试
    run("window.failAll = true; for (let i = 0; i < 3; i++) say('Failing line number ' + i + ' here.')")
    p.wait_for_function("document.querySelectorAll('#captions [data-retry]').length === 3")
    p.wait_for_function("document.querySelector('#l-retryall')?.textContent === '还有 3 句没翻 · 全部重试' && !document.querySelector('#l-retryall').hidden")
    if device != 'desktop': x.big(['#l-retryall'], '全部重试')
    run("window.failAll = false")
    click('#l-retryall')
    p.wait_for_function("!document.querySelector('#captions [data-retry]') && document.querySelector('#l-retryall').hidden")
    # 网回来时自动放回去重翻的：翻好了，屏幕上每一句都要换掉「还没翻」（以前只重画最后一句）
    run("window.failAll = true; for (let i = 0; i < 3; i++) say('Offline line number ' + i + ' here.')")
    p.wait_for_function("document.querySelectorAll('#captions [data-retry]').length === 3")
    run("window.failAll = false; State.live.segments.filter(g => g.status === 'failed').forEach(g => { g.netFailed = Date.now(); }); State.live.netBackAt = 0; State.live.netBack()")
    p.wait_for_function("!document.querySelector('#captions [data-retry]') && State.live.segments.every(g => g.gap || g.status === 'done')")
    # 左下角的进度卡：不盖字幕、输入框、播放条
    apart = """s => { const a = document.querySelector('.job-tray').getBoundingClientRect(), b = document.querySelector(s).getBoundingClientRect(); return a.height > 20 && (a.right <= b.left || b.right <= a.left || a.bottom <= b.top + .5 || b.bottom <= a.top + .5); }"""
    run("window.job = Jobs.start('t:1', '整理第 3 周的笔记')")
    p.wait_for_function(apart, arg='.live-sheet')
    share = run("document.querySelector('.live-sheet').getBoundingClientRect().height / innerHeight")
    p.wait_for_function("(() => { const b = document.querySelector('#captions'); return b._live.follow && b.scrollHeight - b.scrollTop - b.clientHeight <= 2; })()")   # 字幕框矮了一截，最新那句还贴着底
    assert share >= .45, ('进度卡把字幕挤没了', share)
    x.go('ask-c', '.chat-dock')
    p.wait_for_function(apart, arg='.chat-in')
    run("job.done()")
    p.wait_for_function("document.querySelector('.job-tray').hidden || !document.querySelector('.job-tray').children.length")
    x.go('live', '#l-stop')
    assert run("getComputedStyle(document.documentElement).getPropertyValue('--tray')") == ''
    click('#l-stop')
    p.wait_for_function("State.live === null")
    wait('#s-tabs')
    assert not p.locator('#rec-back').count()
    x.go('session-s1', '#player')
    run("window.job = Jobs.start('t:2', '整理第 3 周的笔记')")
    p.wait_for_function(apart, arg='#player')
    run("job.done()")
    # 句数、标记数：页头和标签对得上，记号行不算一句
    run("DB.patch('sessions', 's1', s => { s.segments[7] = { id: 'gap', t: 70, gap: true, gapSecs: 9, status: 'done', unsure: true, en: '[No words were recognised here: music or speaking]', zh: '（没有听出字：放音乐）' }; })")
    x.go('home', '.study-home')
    x.go('session-s1', '#s-tabs')
    head = p.inner_text('#view .head')
    assert '79 句' in head and '2 个标记' in head and '2' in p.inner_text('#s-tab-marks'), (head, p.inner_text('#s-tabs'))
    click('#s-tab-text')
    for q, n in (('music', 0), ('音乐', 0), ('折旧', 19)):
        p.fill('#s-search', q)
        p.wait_for_function("n => document.querySelectorAll('#s-caps .cap.hit').length === n", arg=n)
    # 「没能存进本机」：声音在这台、那一块真的没有，才提示；那块其实在、或者整段声音都不在这台，都不提示
    holes = lambda: run("[...document.querySelectorAll('.cap-lost')].filter(e => e.textContent.includes('没能存进')).length")
    run("DB.patch('sessions', 's1', s => { s.audioHoles = [{ idx: 3, secs: 20, t: 180 }, { idx: 40, secs: 20, t: 400 }]; s.micLost = [{ t: 500, secs: 35 }]; })")
    x.go('home', '.study-home')
    x.go('session-s1', '#s-tabs')
    assert holes() == 1, holes()
    assert '（这里约 35 秒没收到声音，没有录到）' in run("DB.get('sessions', 's1').then(sessionTranscript)"), '复制全文要写出没录到的那段'
    run("DB.byIndex('audio', 'sessionId', 's1').then(a => Promise.all(a.map(x => DB.del('audio', x.id))))")
    x.go('home', '.study-home')
    x.go('session-s1', '#s-tabs')
    assert holes() == 0, '声音不在这台设备上，别说「没能存进本机」'
    x.close(f'收尾 {w}：弹窗图标不撑大、录音时别的页面能点回去、横幅该收就收、一次重试全部、进度卡不挡东西、标题不挤、记号行不算句子')


def check_recback(browser):
    """在工作台里录着、去了首页：点「回到录音」要直接看到录音栏，不管当时停在哪一栏。"""
    for dims in ((390, 844, 'phone'), (820, 1180, 'ipad'), (1180, 820, 'ipad'), (1440, 900, 'desktop')):
        x = Page(browser, *dims)
        x.run(LIVE)
        x.go('desk-n1', '#dk-cols .dcol:not([hidden])')
        x.run("(() => { const s = State.live = new LiveSession({ course: State.courses[0] }); s.noteId = 'n1'; s.segments = s.segments || []; s.record = s.record || { id: 'x', segments: [], highlights: [], confused: [] }; })()")
        x.go('home', '.study-home')
        x.click('#rec-back')
        x.p.wait_for_function("[...document.querySelectorAll('#dk-stop')].some(e => e.getClientRects().length)")
        assert x.run('location.hash') == '#desk-n1'
        x.run('State.live = null')
        assert not x.errors, x.errors
        x.ctx.close()
    print('OK 工作台里录着去别的页面：点「回到录音」直接看到录音栏（390、820、1180、1440）')


def check_cost(browser):
    """上课时每秒都在改计时和字幕：不能有「整页重算样式」的 :has() 规则。数一下真的重算了多少个元素。"""
    css = (ROOT / 'styles.css').read_text(encoding='utf-8')
    for bad in ('#view:has(', 'main:has(', '.app:has(', '#interim:has('):
        assert bad not in css, ('这条会让每次改字幕都重算整页', bad)
    x = Page(browser, 1180, 820, 'ipad')
    p, run = x.p, x.run
    run(LIVE)
    run("Settings.save({ liveEnglishOnly: false, translatePace: 'fast', saveAudio: false })")
    x.go('live-c', '#l-start')
    x.click('#l-start')
    x.wait('#l-stop')
    run("State.live.transcriber.onStatus('live'); for (let i = 0; i < 300; i++) say('Sentence number ' + i + ' about accrual accounting.')")
    p.wait_for_function("document.querySelectorAll('#captions .cap').length === 300")
    p.wait_for_timeout(300)
    cdp = x.ctx.new_cdp_session(p)
    cdp.send('Performance.enable')
    spent = lambda: {m['name']: m['value'] for m in cdp.send('Performance.getMetrics')['metrics']}['RecalcStyleDuration'] * 1000
    a = spent()
    run("async () => { const c = document.querySelector('#l-clock'); for (let i = 0; i < 20; i++) { c.textContent = '12:' + (10 + i); c.getBoundingClientRect(); await new Promise(requestAnimationFrame); } }")
    each = (spent() - a) / 20
    assert each < 8, ('改一次计时要重算样式的毫秒数太多', each)
    x.click('#l-stop')
    x.p.wait_for_function("State.live === null")
    x.close(f'录音页 300 句时改一次计时，重算样式 {each:.1f} 毫秒')


if __name__ == '__main__':
    with sync_playwright() as pw:
        b = pw.chromium.launch(headless=True)
        for dims in ((390, 844, 'phone'), (1180, 820, 'ipad'), (1440, 900, 'desktop')):
            check_tabs(b, *dims)
        check_note(b)
        for dims in ((390, 844, 'phone'), (820, 1180, 'ipad'), (1180, 820, 'ipad'), (1440, 900, 'desktop')):
            check_live(b, *dims)
        check_desk(b)
        check_small(b)
        for dims in ((390, 844, 'phone'), (820, 1180, 'ipad'), (1180, 820, 'ipad'), (1440, 900, 'desktop')):
            check_extras(b, *dims)
        check_recback(b)
        check_cost(b)
        b.close()
