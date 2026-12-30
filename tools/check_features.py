"""2.9.0 新功能的端到端检查（每个功能一段，各管各的数据，互不依赖）。

和 check_after_class.py 一样：无头 Chromium、每段一个全新的临时上下文、本地起一个只听 127.0.0.1 的服务器，
所有发往外网的请求一律拦掉（另外断言没有任何请求真的发向 AI 服务）。数据全是假的，key 是占位字符串。

假的 AI 接口开在这个本地服务器上（/__fake/…），页面里的 fetch 在最前面被改写过去。
要用到 AI 的功能：在 Fake 里加开关、在 Handler.deepseek / Handler.gemini 里按请求内容分流，不要改别人那一段的回答。

加新功能的检查：写一个 check_xxx(browser, base)，登记到最下面的 CHECKS 里。不要动别人的段落。
"""
import json
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
AI_HOSTS = ('api.deepseek.com', 'googleapis.com', 'api.groq.com', 'api.cerebras.ai', 'api.mistral.ai')


class Fake:
    """假 AI 接口的开关和收到的请求（测试线程和服务器线程共用）。"""
    log = []            # [{ kind, path, body }]
    chunk_delay = 0.01
    recall_answer = ''  # 翻原话：课程级问 AI 的假回答（空 = 用默认的那句）
    recall_fail = False # 翻原话：让课程级问 AI 的请求报错

    @classmethod
    def of(cls, kind):
        return [x['body'] for x in cls.log if x['kind'] == kind]


def until(p, js, timeout=7.0, arg=None):
    """等到 js 的结果为真。js 可以是 async 函数：p.evaluate 会等它的结果。
    （wait_for_function 不等 async 谓词——Promise 对象本身就是真值，立刻通过，等于没等、也没验。）"""
    end = time.time() + timeout
    while True:
        if p.evaluate(js, arg) if arg is not None else p.evaluate(js):
            return
        if time.time() > end:
            raise AssertionError('等不到：' + js)
        time.sleep(0.05)


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def end_headers(self):
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get('Content-Length') or 0))
        try:
            body = json.loads(raw or b'{}')
        except ValueError:
            body = {}
        try:
            if self.path.startswith('/__fake/deepseek/'):
                self.deepseek(body)
            elif self.path.startswith('/__fake/gemini/'):
                self.gemini(body)
            else:
                self.send_error(404)
        except (BrokenPipeError, ConnectionResetError):
            pass   # 页面那边点了「停止」

    def reply(self, status, obj):
        data = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def sse(self, events, delay):
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
        self.end_headers()
        for ev in events:
            self.wfile.write(('data: ' + (ev if isinstance(ev, str) else json.dumps(ev, ensure_ascii=False)) + '\n\n').encode())
            self.wfile.flush()
            time.sleep(delay)

    # 默认的假回答：一句固定的话。哪个功能要别的回答，在这里按请求内容分流（先判断自己的，再落到默认）
    def deepseek(self, body):
        Fake.log.append({'kind': 'deepseek', 'path': self.path, 'body': body})
        text = '{}' if body.get('response_format') else '这是本地假接口的回答。'
        # 翻原话：系统提示词里带着引用规则的，是课程级问 AI
        if '【引用老师原话】' in str((body.get('messages') or [{}])[0].get('content', '')):
            if Fake.recall_fail:
                return self.reply(500, {'error': {'message': 'fake recall failure'}})
            text = Fake.recall_answer or text
        events = [{'choices': [{'delta': {'content': text}}]},
                  {'choices': [{'delta': {}, 'finish_reason': 'stop'}], 'usage': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15}},
                  '[DONE]']
        self.sse(events, Fake.chunk_delay)

    def gemini(self, body):
        Fake.log.append({'kind': 'gemini', 'path': self.path, 'body': body})
        part = {'candidates': [{'content': {'parts': [{'text': '{}'}]}}], 'usageMetadata': {'totalTokenCount': 1}}
        if ':streamGenerateContent' in self.path:
            return self.sse([part], Fake.chunk_delay)
        self.reply(200, part)


# 页面里最先执行：把发往 AI 服务的请求改到本地假接口；剪贴板换成能检查的假货；记下所有提示
INIT = """(() => {
  const real = window.fetch.bind(window);
  const MAP = [['https://api.deepseek.com', '/__fake/deepseek'], ['https://generativelanguage.googleapis.com', '/__fake/gemini']];
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input.url;
    for (const [from, to] of MAP) if (url.startsWith(from)) return real(location.origin + to + url.slice(from.length), init);
    return real(input, init);
  };
  window.__clip = [];
  try { Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async t => { window.__clip.push(String(t)); } } }); } catch (e) {}
})();"""


def open_page(browser, base, width=1280, height=900, scheme='light'):
    ctx = browser.new_context(service_workers='block', reduced_motion='reduce', locale='zh-CN', color_scheme=scheme, viewport={'width': width, 'height': height})
    ctx.add_init_script(INIT)
    blocked = []
    ctx.route('**/*', lambda r: r.continue_() if r.request.url.startswith(base) else (blocked.append(r.request.url), r.abort()))
    page = ctx.new_page()
    page.set_default_timeout(7000)
    return ctx, page, blocked


def start(page, base, seed_js):
    """打开首页、灌假数据。seed_js 是一个 async 函数的源码，结尾自己调 loadCourses() / route()。"""
    page.goto(base, wait_until='networkidle')
    page.wait_for_selector('.welcome')
    page.evaluate(seed_js)


def finish(ctx, errors, blocked, name):
    assert not errors, errors
    leaked = [u for u in blocked if any(h in u for h in AI_HOSTS)]
    assert not leaked, leaked
    print(f'OK {name}：全程无脚本异常，没有任何请求发向真实的 AI 服务')
    ctx.close()


def no_overflow(p, what):
    """页面不能横向溢出；what 里的元素不能伸到屏幕外面。"""
    r = p.evaluate("""sel => {
      const w = document.documentElement.clientWidth;
      const bad = [...document.querySelectorAll(sel)].filter(el => el.getClientRects().length).map(el => el.getBoundingClientRect()).filter(b => b.left < -1 || b.right > w + 1).length;
      return { w, page: document.documentElement.scrollWidth, bad };
    }""", what)
    assert r['page'] <= r['w'] + 1 and r['bad'] == 0, f'横向溢出：{r}'


# ======================================================================
# 改一处、学一处：转写改错后记成这门课的听写纠错规则
# ======================================================================
LEARN_SEED = """async () => {
  const t = new Date(2026, 11, 16, 10, 5).getTime();
  const seg = (id, i, en, zh) => ({ id: id + i, t: i * 15, en, zh: zh || '', status: 'done' });
  await DB.put('courses', { id: 'c', name: 'ACC1010 Accounting', code: 'ACC1010', createdAt: t, glossary: [], speechRules: [{ from: 'old one', to: 'old 1' }] });
  await DB.put('courses', { id: 'c2', name: 'ECO1010 Economics', code: 'ECO1010', createdAt: t + 1, glossary: [] });
  await DB.put('sessions', { id: 'A', title: 'Week 3 Lecture', courseId: 'c', startedAt: t, duration: 200, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: [
    seg('a', 0, 'We use a cruel basis in this course.', '我们在这门课用权责发生制。'),
    seg('a', 1, 'A cruel basis records revenue when earned.', '权责发生制在赚到时确认收入。'),
    seg('a', 2, 'The cash flaw statement is next.'),
    seg('a', 3, 'This is a cruelty free example.'),
    seg('a', 4, 'We need a method for this.'),
    seg('a', 5, 'The deprecation expense is high.'),
    seg('a', 6, 'Please open the leisure book now.'),
    ...Array.from({ length: 30 }, (_, i) => seg('a', 7 + i, 'Filler sentence number ' + i + ' about ledgers and journals.')),
  ] });
  await DB.put('sessions', { id: 'B', title: 'Week 2 Lecture', courseId: 'c', startedAt: t - 7 * 86400000, duration: 100, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: [
    seg('b', 0, 'Remember a cruel basis from last week.', '记得上周的权责发生制。'),
    seg('b', 1, 'Another A CRUEL basis example, and a cruel basis again.', '又一个例子。'),
    { id: 'bgap', t: 40, gap: true, gapSecs: 20, status: 'done', en: '[About 20 秒 here were not transcribed, a cruel basis.]', zh: '（这里大约 20 秒因为断网没有转写出文字，请回听本机录音）' },
    Object.assign(seg('b', 3, 'It is a cruel, they said.'), { raw: 'It is a crew el, they said.' }),
  ] });
  await DB.put('sessions', { id: 'C', title: 'Week 4 Lecture', courseId: 'c', startedAt: t + 7 * 86400000, duration: 50, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: [seg('c', 0, 'Today a cruel basis continues.')] });
  await DB.put('sessions', { id: 'D', title: 'Loose recording', courseId: null, startedAt: t + 86400000, duration: 50, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: [seg('d', 0, 'We use a cruel basis in this loose one.')] });
  await DB.put('sessions', { id: 'X', title: 'Other course', courseId: 'c2', startedAt: t, duration: 50, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: [seg('x', 0, 'Economists ignore a cruel basis.')] });
  await loadCourses(); await route();
}"""


def check_learnfix(browser, base):
    errors = []
    ctx, p, blocked = open_page(browser, base)
    p.on('pageerror', lambda e: errors.append(str(e)))
    run, wait, click = p.evaluate, p.wait_for_selector, p.click
    text = lambda sel: p.inner_text(sel).strip()
    start(p, base, LEARN_SEED)
    rules = lambda cid='c': run("id => DB.get('courses', id).then(c => c.speechRules || [])", cid)
    ens = lambda sid: [g['en'] for g in run("id => DB.get('sessions', id)", sid)['segments']]

    def edit(changes, sid='A'):
        """点「修改转写」，把第 i 句的英文换掉，再点「保存修改」。"""
        p.wait_for_function("id => location.hash === '#session-' + id && !!document.querySelector('#s-editmode') && !document.querySelector('#s-editmode').disabled", arg=sid)
        click('#s-editmode')
        p.wait_for_function("document.querySelector('#s-caps').classList.contains('editing')")
        for i, en in changes.items():
            run("([i, en]) => { document.querySelector(`#s-caps .cap[data-i=\"${i}\"] .en`).textContent = en; }", [i, en])
        click('#s-editmode')
        p.wait_for_function("document.querySelector('#s-editmode').textContent === '修改转写'")

    # ---------- 1) 保存后在页面上问（不弹窗），常见词、没改英文的不问 ----------
    run("location.hash='session-A'")
    wait('#s-caps .cap[data-i="36"]')
    assert run("document.querySelector('#s-learn').innerHTML") == '' and run("document.querySelector('#s-learn-log').innerHTML") == ''
    orig = {sid: run("id => DB.get('sessions', id)", sid) for sid in 'ABCDX'}
    run("window.scrollTo(0, document.body.scrollHeight)")   # 翻到转写后半段再改：卡片在置顶那一条里，应该还看得到
    edit({0: 'We use accrual basis in this course.', 2: 'The cash flow statement is next.', 4: 'We need the method for this.'})
    wait('#s-learn-card')
    assert run("document.querySelector('#modal').hidden"), '不能用弹窗问'
    rows = p.locator('#s-learn-card .learn-row')
    assert rows.count() == 2, rows.all_inner_texts()
    assert 'a cruel' in rows.nth(0).inner_text() and 'accrual' in rows.nth(0).inner_text() and '以后这门课都把' in rows.nth(0).inner_text()
    assert [x.strip() for x in rows.nth(1).locator('del, ins').all_inner_texts()] == ['flaw', 'flow']
    assert 'method' not in text('#s-learn-card'), '把 a 改成 the 不该问'
    box = run("(() => { const b = document.querySelector('#s-learn-card').getBoundingClientRect(); return { top: b.top, bottom: b.bottom, h: innerHeight }; })()")
    assert box['top'] >= 0 and box['bottom'] <= box['h'], f'翻到下面改完，卡片要在屏幕里：{box}'
    assert ens('A')[0] == 'We use accrual basis in this course.' and rules() == [{'from': 'old one', 'to': 'old 1'}], '还没点「记住」：只保存了转写，规则没动'
    # 三种宽度、浅色：不横向溢出，按钮够大
    for w, h in ((1280, 900), (820, 1180), (390, 844)):
        p.set_viewport_size({'width': w, 'height': h})
        p.wait_for_timeout(120)
        no_overflow(p, '#s-learn-card, #s-learn-card *')
        small = run("[...document.querySelectorAll('#s-learn-card button')].map(b => b.getBoundingClientRect().height).filter(x => x < 38)")
        assert not small, f'{w} 宽时卡片里有小于 38px 的按钮：{small}'
    p.set_viewport_size({'width': 1280, 'height': 900})
    print('OK 保存修改后在页面上逐条问（不弹窗、置顶可见、三种宽度不溢出）；常见词不问')

    # ---------- 2) 「不用」/「记住」：规则写进这门课，真的 speechCorrector / LiveSession 认 ----------
    rows.nth(1).locator('[data-lf="skip"]').click()
    p.wait_for_function("document.querySelectorAll('#s-learn-card .learn-row').length === 1")
    assert rules() == [{'from': 'old one', 'to': 'old 1'}]
    click('#s-learn-card [data-lf="keep"]')
    wait('#s-learn-card .learn-row.kept')
    assert rules() == [{'from': 'old one', 'to': 'old 1'}, {'from': 'a cruel', 'to': 'accrual'}], rules()
    assert '记住了' in text('#s-learn-card') and '课程设置' in text('#s-learn-card')
    assert run("State.courses.find(c => c.id === 'c').speechRules.length") == 2, '内存里的课程列表也要跟上'
    assert run("DB.get('courses','c').then(c => speechCorrector(c.speechRules)('On an A Cruel basis, a cruelty example.'))") == 'On an accrual basis, a cruelty example.'
    assert run("DB.get('courses','c').then(c => new LiveSession({ course: c }).correct('We use a cruel basis.'))") == 'We use accrual basis.', '下一次录音用的就是这条规则'
    assert ens('B') == [g['en'] for g in orig['B']['segments']], '只是记住：以前的录音不动'
    print('OK 「记住」写进这门课的纠错规则（格式和手填的一样），下一次录音的 speechCorrector 生效')

    # ---------- 3) 套用到以前的录音：先预览，确认才改；正在录音的跳过 ----------
    run("State.live = { record: { id: 'C' } }")   # 假装 Week 4 正在录
    click('#s-learn-card [data-lf="scan"]')
    wait('#s-learn-card .learn-preview')
    pv = text('#s-learn-card .learn-preview')
    assert '找到 5 处' in pv and '2 段录音' in pv and 'Week 3 Lecture · 1 处' in pv and 'Week 2 Lecture · 4 处' in pv, pv
    assert '「Week 4 Lecture」正在录音' in pv and '跳过' in pv and '中文翻译不会跟着变' in pv and '撤回' in pv, pv
    assert 'Other course' not in pv and 'cruelty' not in pv and 'not transcribed' not in pv, '别的课、cruelty、空档占位句都不在里面'
    places = p.locator('#s-learn-card .learn-place')
    assert places.count() == 4, '一句一行：5 处分在 4 句里'
    line = places.nth(1).inner_text()
    assert 'Remember' in line and [x.strip() for x in places.nth(2).locator('del').all_inner_texts()] == ['A CRUEL', 'a cruel'] and [x.strip() for x in places.nth(2).locator('ins').all_inner_texts()] == ['accrual', 'accrual']
    assert ens('B') == [g['en'] for g in orig['B']['segments']] and ens('A')[1] == 'A cruel basis records revenue when earned.', '预览时什么都没改'
    for scheme in ('dark', 'light'):
        p.emulate_media(color_scheme=scheme)
        for w, h in ((390, 844), (820, 1180), (1280, 900)):
            p.set_viewport_size({'width': w, 'height': h})
            p.wait_for_timeout(120)
            no_overflow(p, '#s-learn-card, #s-learn-card *')
        seen = run("""(() => {
          const lum = c => { const m = c.match(/[\\d.]+/g).map(Number); const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(m[0]) + .7152 * f(m[1]) + .0722 * f(m[2]); };
          const bg = lum(getComputedStyle(document.querySelector('#s-learn-card .learn-preview')).backgroundColor);
          return ['del', 'ins', '.learn-line'].map(sel => { const fg = lum(getComputedStyle(document.querySelector('#s-learn-card .learn-place ' + (sel === '.learn-line' ? '' : sel)) || document.querySelector('#s-learn-card .learn-line')).color); return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05); });
        })()""")
        assert all(c >= 3 for c in seen), f'{scheme} 下改前改后的字和底色对比不够：{seen}'
    click('#s-learn-card [data-lf="apply"]')
    p.wait_for_function("document.querySelector('#s-learn-card').textContent.includes('已经改好')")
    run("State.live = null")
    said = text('#s-learn-card')
    assert '已经改好：2 段录音、5 处' in said and '中文翻译没有跟着变' in said and 'Week 4 Lecture' in said, said
    a, b = run("DB.get('sessions','A')"), run("DB.get('sessions','B')")
    assert a['segments'][1]['en'] == 'accrual basis records revenue when earned.' and a['segments'][1]['raw'] == 'A cruel basis records revenue when earned.'
    assert a['segments'][1]['zh'] == '权责发生制在赚到时确认收入。' and a['segments'][3]['en'] == 'This is a cruelty free example.'
    assert [g['en'] for g in b['segments']] == ['Remember accrual basis from last week.', 'Another accrual basis example, and accrual basis again.', orig['B']['segments'][2]['en'], 'It is accrual, they said.']
    assert [g['zh'] for g in b['segments']] == [g['zh'] for g in orig['B']['segments']], '中文译文不动'
    assert b['segments'][0]['raw'] == 'Remember a cruel basis from last week.' and b['segments'][3]['raw'] == 'It is a crew el, they said.', '原文留在 raw，已有的更早原文不覆盖'
    assert a['fixLog'][0]['id'] == b['fixLog'][0]['id'] and b['fixLog'][0]['n'] == 4
    assert run("DB.get('sessions','C')") == orig['C'] and run("DB.get('sessions','X')") == orig['X'] and run("DB.get('sessions','D')") == orig['D'], '正在录的、别的课的、没归课程的都不动'
    assert text('#s-caps .cap[data-i="1"] .en') == 'accrual basis records revenue when earned.', '这一页上跟着变的句子原地换掉'
    assert p.locator('#s-learn-log details').count() == 1 and '1 处' in text('#s-learn-log summary')
    assert not p.is_disabled('#s-editmode')
    print('OK 套用到以前的录音：预览列出哪几段、各几处、改前改后；确认后只改英文、原文留在 raw；正在录的跳过')

    # ---------- 4) 刷新页面以后还能撤回 ----------
    p.reload(wait_until='networkidle')
    wait('#s-caps .cap[data-i="36"]')
    assert run("document.querySelector('#s-learn').innerHTML") == '', '刷新后那张卡片不在了'
    wait('#s-learn-log details')
    click('#s-learn-log summary')
    assert 'a cruel' in text('#s-learn-log .learn-logrow') and 'accrual' in text('#s-learn-log .learn-logrow')
    click('#s-learn-log [data-lf="undo"]')
    assert '再点一次' in text('#s-learn-log [data-lf="undo"]') and ens('B')[0] == 'Remember accrual basis from last week.', '点一下只是确认，不直接撤'
    click('#s-learn-log [data-lf="undo"]')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('已撤回')")
    assert '2 段录音、5 处' in text('#toast'), text('#toast')
    a = run("DB.get('sessions','A')")
    assert run("DB.get('sessions','B')") == {**orig['B'], 'updatedAt': run("DB.get('sessions','B').then(s => s.updatedAt)")}, 'B 和套用之前一模一样（raw、fixLog 都不留）'
    assert a['segments'][1]['en'] == 'A cruel basis records revenue when earned.' and 'raw' not in a['segments'][1] and 'fixLog' not in a
    assert a['segments'][0]['en'] == 'We use accrual basis in this course.', '手动改的那句不受撤回影响'
    assert text('#s-caps .cap[data-i="1"] .en') == 'A cruel basis records revenue when earned.' and run("document.querySelector('#s-learn-log').innerHTML") == ''
    assert rules()[-1] == {'from': 'a cruel', 'to': 'accrual'}, '撤回套用不删规则'
    print('OK 刷新页面后仍可「撤回这次套用」（点两下确认），所有录音原样恢复')

    # ---------- 5) 课程设置里看得到、删得掉 ----------
    run("location.hash='course-c'")
    wait('#c-edit', state='attached')
    run("document.querySelector('#c-edit').click()")
    wait('#c-rules')
    assert p.input_value('#c-rules') == 'old one → old 1\na cruel → accrual' and text('#c-rule-count') == '2'
    assert '记住' in text('.asr-rules .hint')
    p.fill('#c-rules', 'old one → old 1')
    click('#c-save')
    until(p, "async () => (await DB.get('courses','c')).speechRules.length === 1")
    assert rules() == [{'from': 'old one', 'to': 'old 1'}]
    print('OK 学到的规则在课程设置的「听写纠错」里看得到、删得掉，手填照旧可用')

    # ---------- 6) 已经有同一个「错的」：先问要不要换；「不记了」换回原来的 ----------
    run("DB.patch('courses','c', c => { c.speechRules.push({ from: 'deprecation', to: 'depreciating' }); }).then(() => { location.hash = 'session-A'; })")
    wait('#s-caps .cap[data-i="36"]')
    edit({5: 'The depreciation expense is high.'})
    wait('#s-learn-card [data-lf="keep"]')
    click('#s-learn-card [data-lf="keep"]')
    wait('#s-learn-card [data-lf="swap"]')
    assert '已经记过' in text('#s-learn-card') and 'depreciating' in text('#s-learn-card') and len(rules()) == 2
    click('#s-learn-card [data-lf="swap"]')
    wait('#s-learn-card .learn-row.kept')
    assert rules() == [{'from': 'old one', 'to': 'old 1'}, {'from': 'deprecation', 'to': 'depreciation'}]
    click('#s-learn-card [data-lf="forget"]')
    p.wait_for_function("document.querySelector('#s-learn-card').textContent.includes('换回原来的写法')")
    assert rules() == [{'from': 'old one', 'to': 'old 1'}, {'from': 'deprecation', 'to': 'depreciating'}]
    click('#s-learn-card [data-lf="close"]')
    p.wait_for_function("document.querySelector('#s-learn').innerHTML === ''")
    print('OK 同一个「错的」已有别的写法时先问；「不记了」把规则换回原样')

    # ---------- 7) 到 50 条上限：说明白、不写库；删掉一条后「再试一次」能记上 ----------
    run("DB.patch('courses','c', c => { c.speechRules = Array.from({ length: 50 }, (_, i) => ({ from: 'wordx' + i, to: 'fixed' + i })); })")
    edit({6: 'Please open the ledger book now.'})
    wait('#s-learn-card [data-lf="keep"]')
    click('#s-learn-card [data-lf="keep"]')
    p.wait_for_function("document.querySelector('#s-learn-card').textContent.includes('到上限了')")
    assert '50 条' in text('#s-learn-card') and '课程设置' in text('#s-learn-card') and '删掉' in text('#s-learn-card') and len(rules()) == 50
    assert p.get_attribute('#s-learn-card a.btn', 'href') == '#course-c'
    run("DB.patch('courses','c', c => { c.speechRules.pop(); })")
    click('#s-learn-card [data-lf="keep"]')
    wait('#s-learn-card .learn-row.kept')
    assert len(rules()) == 50 and rules()[-1] == {'from': 'leisure', 'to': 'ledger'}
    click('#s-learn-card [data-lf="scan"]')
    p.wait_for_function("document.querySelector('#s-learn-card').textContent.includes('没有找到')")
    click('#s-learn-card [data-lf="unscan"]')
    print('OK 到上限时说明白并告诉去哪删，不悄悄超过 50 条；腾出位置后再试能记上；以前的录音里没有时如实说')

    # ---------- 8) 改后的写法里带 HTML：当文字显示 ----------
    edit({2: 'The cash <img src=x onerror="window.__xss=1"> statement is next.'})
    p.wait_for_function("document.querySelector('#s-learn-card').textContent.includes('<img')")
    assert p.locator('#s-learn-card img').count() == 0 and run("window.__xss") is None
    click('#s-learn-card [data-lf="close"]')
    print('OK 用户写的内容进卡片前都转义了')

    # ---------- 9) 录音没归到课程：不问「记住」，提示先归到课程；归进去以后接着问 ----------
    run("location.hash='session-D'")
    wait('#s-move')
    edit({0: 'We use accrual basis in this loose one.'}, 'D')
    wait('#s-learn-card')
    assert '还没归到课程' in text('#s-learn-card') and p.locator('#s-learn-card [data-lf="keep"]').count() == 0
    p.select_option('#s-move', 'c2')
    wait('#s-learn-card [data-lf="keep"]')
    click('#s-learn-card [data-lf="keep"]')
    wait('#s-learn-card .learn-row.kept')
    assert rules('c2') == [{'from': 'a cruel', 'to': 'accrual'}] and len(rules('c')) == 50, '记到现在所在的那门课，别的课不动'
    # 正在改转写时不让套用（那一页的句子会被换掉）
    click('#s-learn-card [data-lf="scan"]')
    wait('#s-learn-card .learn-preview')
    assert '找到 1 处' in text('#s-learn-card .learn-preview') and 'Other course' in text('#s-learn-card .learn-preview')
    click('#s-editmode')
    click('#s-learn-card [data-lf="apply"]')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('保存修改')")
    assert run("DB.get('sessions','X')") == orig['X'], '正在改转写时点确认：不改'
    click('#s-editmode')
    p.wait_for_function("document.querySelector('#s-editmode').textContent === '修改转写'")
    click('#s-learn-card [data-lf="apply"]')
    p.wait_for_function("document.querySelector('#s-learn-card').textContent.includes('已经改好：1 段录音、1 处')")
    assert ens('X') == ['Economists ignore accrual basis.']
    # 刚套用完，卡片上直接撤回
    click('#s-learn-card [data-lf="undo"]')
    click('#s-learn-card [data-lf="undo"]')
    until(p, "async () => (await DB.get('sessions','X')).segments[0].en === 'Economists ignore a cruel basis.'")
    assert 'fixLog' not in run("DB.get('sessions','X')") and '已撤回' in text('#s-learn-card')
    print('OK 没归课程时不问、归进去以后接着问；正在改转写时不套用；刚套用完可以直接撤回')

    finish(ctx, errors, blocked, '改一处、学一处')


# ======================================================================
# 翻原话：课程级「问 AI」按问题去逐句转写里找老师的原话，回答里的出处可点
# ======================================================================
RECALL_SEED = """async () => {
  const t = new Date(2026, 8, 7, 10, 0).getTime(), WEEK = 7 * 86400000;
  const seg = (id, i, en, zh, extra) => Object.assign({ id: id + i, t: i * 12, en, zh: zh || '', status: 'done' }, extra || {});
  const filler = (id, n, from) => Array.from({ length: n }, (_, i) => seg(id, from + i, 'So let us move on to the next slide about ledger entry number ' + (from + i) + ' and journal postings.'));
  Settings.save({ deepseekKey: 'test-key-not-real', geminiKey: 'test-key-not-real' });
  await DB.put('courses', { id: 'c', name: 'ACC1010 Accounting', code: 'ACC1010', createdAt: t, glossary: ['goodwill'] });
  await DB.put('courses', { id: 'c2', name: 'ECO1010 Economics', code: 'ECO1010', createdAt: t + 1, glossary: [] });
  await DB.put('notes', { id: 'n', courseId: 'c', title: 'Week 3 笔记', markdown: '# 商誉\\n\\n商誉是收购价超过净资产公允价值的部分。', createdAt: t, updatedAt: t, status: 'done' });
  await DB.put('sessions', { id: 'w1', title: 'Week 1 Lecture', courseId: 'c', startedAt: t + WEEK, duration: 400, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: filler('a', 12, 0) });
  await DB.put('sessions', { id: 'w3', title: 'Week 3 Lecture', courseId: 'c', startedAt: t + 3 * WEEK, duration: 400, hasAudio: false, glossary: {}, highlights: [], confused: [],
    brief: { v: 1, at: t, segs: 14, dur: 400, tldr: '这节课讲商誉和减值测试。', chapters: [{ t: 0, title: '商誉', gist: '商誉怎么来的' }], points: [], todos: [], questions: [],
      terms: [{ en: 'goodwill impairment', zh: '商誉减值', note: '商誉不值那么多钱了' }] },
    segments: [...filler('b', 2, 0),
      seg('b', 2, 'Every year we test goodwill for impairment, we do not amortise it.', '每年都要对商誉做减值测试，不做摊销。', { important: true }),
      seg('b', 3, 'The impairment loss is the carrying amount minus the recoverable amount.'),
      ...filler('b', 10, 4)] });
  await DB.put('sessions', { id: 'w5', title: 'Week 5 Lecture', courseId: 'c', startedAt: t + 5 * WEEK, duration: 400, hasAudio: false, glossary: {}, highlights: [], confused: [],
    segments: [seg('c', 0, 'Welcome back everyone.'), seg('c', 1, 'Just so you know, chapter three will not be in the final exam.'), seg('c', 2, 'So you can skip that one when you revise.'), ...filler('c', 9, 3)] });
  await DB.put('sessions', { id: 'x', title: 'Other course', courseId: 'c2', startedAt: t, duration: 50, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: [seg('x', 0, 'Goodwill impairment in another course.')],
    brief: { v: 1, at: t, segs: 1, dur: 50, tldr: '别的课的速览。', chapters: [], points: [], todos: [], terms: [], questions: [] } });
  await loadCourses(); await route();
}"""


def check_recall(browser, base):
    errors = []
    ctx, p, blocked = open_page(browser, base)
    p.on('pageerror', lambda e: errors.append(str(e)))
    run, wait, click = p.evaluate, p.wait_for_selector, p.click
    text = lambda sel: p.inner_text(sel).strip()
    start(p, base, RECALL_SEED)
    asks = lambda: [b for b in Fake.of('deepseek') if '【引用老师原话】' in b['messages'][0]['content']]
    chat = lambda: run("DB.get('courses','c').then(c => c.chat || [])")
    done = "n => document.querySelectorAll('#chat-log > .msg').length === n && !document.querySelector('.msg.busy')"
    SNIP = '## 按这次的问题在逐句转写里搜到的老师原话'

    def ask(q, n):
        p.fill('#chat-text', q)
        click('#chat-send')
        p.wait_for_function(done, arg=n)
        return asks()[-1]['messages']

    # ---------- 1) 中文问题对上英文原话；材料里标清楚是哪段录音；每次都变的排在最后 ----------
    run("location.hash='ask-c'")
    wait('#chat-log .chat-empty')
    assert '原话' in text('#ak-chat .chat-scope') and '原话' in text('#chat-log .chat-empty') and '出处可以点' in text('#chat-log .chat-empty')
    Fake.recall_answer = '老师说商誉每年都要做减值测试，不摊销（录音2 0:24）。这两处是编的：（录音9 1:00）（录音2 99:00）。\n\n<追问>减值损失怎么算？</追问>'
    msgs = ask('老师讲过商誉减值怎么算吗', 2)
    sys1 = msgs[0]['content']
    order = ['<材料>', '## 这门课的笔记', '## 这门课的课堂录音（每段的速览）', '录音编号对照', '### 录音2 · ', '## 截止日期', '## 今天', SNIP, '</材料>', '【引用老师原话】']
    at = [sys1.find(x) for x in order]
    assert all(i >= 0 for i in at) and at == sorted(at), f'材料顺序不对：{list(zip(order, at))}'
    snip = sys1[sys1.index(SNIP):sys1.index('</材料>')]
    assert '### 录音2（' in snip and 'Week 3 Lecture）' in snip and '[0:24]【老师强调】 Every year we test goodwill for impairment' in snip and '每年都要对商誉做减值测试' in snip, snip
    assert '[0:36] The impairment loss is the carrying amount' in snip and 'another course' not in sys1 and '### 录音3' not in snip and '### 录音1（' not in snip, '只带相关的那几句，别的课的不带'
    for line in ('- 录音1：', '- 录音2：', '- 录音3：'):
        assert line in sys1, line
    hint = text('#chat-log .msg.assistant .hint')
    assert '1 段课堂录音的速览' in hint and '+ 1 段录音里搜到的 ' in hint and '句原话' in hint and '没搜到' not in hint, hint
    chips = p.locator('#chat-log .msg.assistant .cref')
    assert chips.count() == 1 and chips.nth(0).inner_text().strip() == 'Week 3 Lecture · 0:24', chips.all_inner_texts()
    assert chips.nth(0).get_attribute('data-sid') == 'w3' and chips.nth(0).get_attribute('data-t') == '24'
    body = text('#chat-log .msg.assistant .msg-body')
    assert '（录音9 1:00）' in body and '（录音2 99:00）' in body and '录音2 0:24' not in body, '不存在的录音、越界的时间保持普通文字：' + body
    saved = chat()
    assert saved[1]['cites'] == {'2': 'w3'} and saved[1]['next'] == ['减值损失怎么算？'] and '录音2 0:24' in saved[1]['content'], saved[1]
    print('OK 中文问题搜到英文原话，材料里标了录音编号和时间；回答里校验过的出处变成「录音名 · 时间」，编的两处还是普通文字')

    # ---------- 2) 换个问题：前面不变的材料一字不差（能命中缓存），搜到的原话换了 ----------
    Fake.recall_answer = '在第 5 周说的（录音3 0:12），原话是 chapter three will not be in the final exam。'
    msgs = ask('哪节课说了期末不考第 3 章', 4)
    sys2 = msgs[0]['content']
    assert sys1[:sys1.index('## 今天')] == sys2[:sys2.index('## 今天')], '两次提问，「今天」之前的材料必须一模一样'
    snip2 = sys2[sys2.index(SNIP):sys2.index('</材料>')]
    assert '### 录音3（' in snip2 and '[0:12] Just so you know, chapter three will not be in the final exam.' in snip2 and 'goodwill' not in snip2, snip2
    assert msgs[1]['role'] == 'user' and '（录音2 0:24）' in msgs[2]['content'] and '追问' not in msgs[2]['content'], '上一轮的问答照常带着'
    assert '1 段录音里搜到的 ' in p.locator('#chat-log .msg.assistant .hint').nth(1).inner_text()
    assert p.locator('#chat-log .cref').all_inner_texts() == ['Week 3 Lecture · 0:24', 'Week 5 Lecture · 0:12']
    print('OK 再问一个：不变的材料前缀一字不差，按新问题重新搜')

    # ---------- 3) 三种宽度、深浅色：不溢出、看得清、手指点得到 ----------
    for scheme in ('dark', 'light'):
        p.emulate_media(color_scheme=scheme)
        for w, h in ((390, 844), (820, 1180), (1280, 900)):
            p.set_viewport_size({'width': w, 'height': h})
            p.wait_for_timeout(120)
            no_overflow(p, '#ak-chat .msg, #ak-chat .cref, #ak-chat .chat-scope')
        seen = run("""(() => {
          const rgb = c => { const cv = document.createElement('canvas'); cv.width = cv.height = 1; const x = cv.getContext('2d'); x.fillStyle = c; x.fillRect(0, 0, 1, 1); return [...x.getImageData(0, 0, 1, 1).data].slice(0, 3); };
          const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; const m = rgb(c); return .2126 * f(m[0]) + .7152 * f(m[1]) + .0722 * f(m[2]); };
          const cs = getComputedStyle(document.querySelector('#chat-log .cref')), fg = lum(cs.color), bg = lum(cs.backgroundColor);
          return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
        })()""")
        assert seen >= 3, f'{scheme} 下出处按钮的字和底色对比不够：{seen}'
    run("document.documentElement.classList.add('is-touch')")
    touch = run("[...document.querySelectorAll('#chat-log .cref')].map(b => b.getBoundingClientRect().height - 2 * parseFloat(getComputedStyle(b, '::after').top || '0'))")
    assert touch and all(x >= 38 for x in touch), f'触屏上出处按钮能点到的高度不够 38px：{touch}'
    run("document.documentElement.classList.remove('is-touch')")
    print('OK 出处按钮在 1280 / 820 / 390、深浅色下都不溢出、对比够；触屏上可点区域不小于 38px')

    # ---------- 4) 点出处：跳到那段录音的那一句 ----------
    p.locator('#chat-log .cref').nth(1).click()
    p.wait_for_function("location.hash === '#session-w5'")
    wait('#s-caps .cap[data-i="1"].flash-hit')
    assert 'chapter three' in text('#s-caps .cap[data-i="1"]')
    # 回来（刷新页面）：旧回答里的出处照样校验、照样能点
    run("location.hash='ask-c'")
    p.wait_for_function("document.querySelectorAll('#chat-log .cref').length === 2")
    p.reload(wait_until='networkidle')
    p.wait_for_function("document.querySelectorAll('#chat-log .cref').length === 2")
    assert p.locator('#chat-log .cref').all_inner_texts() == ['Week 3 Lecture · 0:24', 'Week 5 Lecture · 0:12']
    print('OK 点出处跳到那段录音的那一句；刷新以后旧回答里的出处还在')

    # ---------- 5) 一句都没搜到：如实说 ----------
    Fake.recall_answer = '录音原话里没搜到，下面只根据速览回答。'
    msgs = ask('量子力学的薛定谔方程是什么', 6)
    assert '；这次的问题在原话里没搜到，按上一个问题在 1 段录音里搜到的' in p.locator('#chat-log .msg.assistant .hint').nth(2).inner_text(), '前面问过别的：退回上一个问题搜，写明白'
    assert '下面是按学生上一个问题搜到的' in msgs[0]['content'] and 'cites' not in chat()[5]
    # 另一门课，头一个问题（没有上一个问题可退）：就是一句都没搜到
    p.select_option('#ak-c', 'c2')
    p.wait_for_function("location.hash === '#ask-c2' && !!document.querySelector('#chat-log .chat-empty')")
    msgs = ask('量子力学的薛定谔方程是什么', 2)
    sys3 = msgs[0]['content']
    assert '在这门课 1 段录音的逐句转写里没有搜到相关的句子' in sys3 and '不要编' in sys3 and '### 录音' not in sys3[sys3.index(SNIP):sys3.index('</材料>')], sys3[sys3.index(SNIP):]
    hint = text('#chat-log .msg.assistant .hint')
    assert '1 段课堂录音的速览；原话里没搜到相关的句子，下面只根据速览回答' in hint and '搜到的' not in hint, hint
    assert 'cites' not in run("DB.get('courses','c2')")['chat'][1] and p.locator('#chat-log .cref').count() == 0
    p.select_option('#ak-c', 'c')
    p.wait_for_function("location.hash === '#ask-c' && document.querySelectorAll('#chat-log .cref').length === 2")
    print('OK 搜不到时材料里写明没搜到、不许编；回答下面那行如实写「原话里没搜到相关的句子，下面只根据速览回答」')

    # ---------- 6) 重新回答、追问：按各自的问题重新搜；复制把编号换成录音名 ----------
    Fake.recall_answer = '可收回金额减账面价值，见（录音2 0:36）。\n\n<追问>可收回金额怎么定？</追问>'
    msgs = ask('impairment loss 怎么算', 8)
    n = len(asks())
    Fake.recall_answer = '重新回答：账面价值减可收回金额（录音2 0:36、0:24）。\n\n<追问>可收回金额怎么定？</追问>'
    click('#chat-log .msg-acts [data-act="redo"]')
    p.wait_for_function("document.querySelector('#chat-log').textContent.includes('重新回答：')")
    p.wait_for_function(done, arg=8)
    assert len(asks()) == n + 1 and len(chat()) == 8, '重新回答不多插消息'
    redo = asks()[-1]['messages']
    assert '[0:36] The impairment loss is the carrying amount' in redo[0]['content'][redo[0]['content'].index(SNIP):] and redo[-1]['content'] == 'impairment loss 怎么算'
    assert [x.strip() for x in p.locator('#chat-log .msg.assistant').nth(3).locator('.cref').all_inner_texts()] == ['Week 3 Lecture · 0:36', '0:24'], '同一段录音接着写的第二个时间只显示时间'
    p.locator('#chat-log .msg.assistant').nth(3).locator('[data-act="copy"]').click()
    p.wait_for_function("window.__clip.length === 1")
    assert run("window.__clip[0]") == '重新回答：账面价值减可收回金额（「Week 3 Lecture」 0:36、0:24）。', run("window.__clip[0]")
    Fake.recall_answer = '按公允价值减处置费用和使用价值里高的那个。'
    p.locator('#chat-log .msg-next .chip', has_text='可收回金额怎么定？').click()
    p.wait_for_function(done, arg=10)
    nxt = asks()[-1]['messages']
    assert nxt[-1]['content'] == '可收回金额怎么定？' and len(asks()) == n + 2
    assert '；这次的问题在原话里没搜到，按上一个问题在 1 段录音里搜到的' in p.locator('#chat-log .msg.assistant .hint').nth(4).inner_text(), '追问里没有能搜的词（可收回金额不在术语表里）：退回上一个问题搜，并如实写'
    assert '下面是按学生上一个问题搜到的' in nxt[0]['content'] and '[0:36] The impairment loss' in nxt[0]['content']
    print('OK 重新回答、追问都按各自的问题重新搜；复制出去的文字里编号换成了录音名')

    # ---------- 7) 中间补了一段更早的录音（编号整体后移）、删了一段：旧回答不点错 ----------
    run("""async () => {
      const t = new Date(2026, 8, 1, 9, 0).getTime();
      await DB.put('sessions', { id: 'w0', title: '<img src=x onerror="window.__xss=1"> Week 0', courseId: 'c', startedAt: t, duration: 60, hasAudio: false, glossary: {}, highlights: [], confused: [],
        segments: [{ id: 'z0', t: 0, en: 'Welcome, the goodwill topic comes in week three.', zh: '', status: 'done' }, { id: 'z1', t: 12, en: 'Bring a calculator.', zh: '', status: 'done' }] });
      await DB.del('sessions', 'w5');
    }""")
    p.reload(wait_until='networkidle')
    p.wait_for_function("document.querySelectorAll('#chat-log .cref').length === 3")
    assert [(b.get_attribute('data-sid'), b.inner_text().strip()) for b in p.locator('#chat-log .cref').all()] == [('w3', 'Week 3 Lecture · 0:24'), ('w3', 'Week 3 Lecture · 0:36'), ('w3', '0:24')], '编号变了，旧回答还是指向原来那段录音'
    assert '（录音3 0:12）' in p.locator('#chat-log .msg.assistant .msg-body').nth(1).inner_text(), '那段录音删掉了：出处变回普通文字'
    Fake.recall_answer = '第 0 周就预告过（录音1 0:00），第 3 周细讲（录音3 0:24）。'
    msgs = ask('goodwill 是哪周讲的', 12)
    hist = ' '.join(m['content'] for m in msgs[1:-1])
    assert '（录音3 0:36、0:24）' in hist and '录音2 0:36' not in hist, '带给 AI 的上文里，旧编号换成了现在的编号：' + hist
    assert '（已删除的录音 0:12）' in hist and '录音3 0:12' not in hist, '删掉的那段录音：上文里不留旧编号（不然会撞上现在的录音3）：' + hist
    last = p.locator('#chat-log .msg.assistant').nth(5)
    assert [b.get_attribute('data-sid') for b in last.locator('.cref').all()] == ['w0', 'w3']
    assert '<img' in last.locator('.cref').nth(0).inner_text() and p.locator('#chat-log img').count() == 0 and run("window.__xss") is None, '录音标题里的 HTML 只当文字显示'
    assert chat()[11]['cites'] == {'1': 'w0', '3': 'w3'}
    # 点一个已经被删掉的录音（另一台设备刚删的）：说明白，不跳走
    run("DB.del('sessions', 'w0')")
    last.locator('.cref').nth(0).click()
    p.wait_for_function("document.querySelector('#toast').textContent.includes('已经被删除')")
    assert run("location.hash") == '#ask-c'
    print('OK 新录 / 删除录音以后：旧回答的出处不点错，删掉的变回文字；上文里的编号跟着换；标题里的 HTML 不执行')

    # ---------- 8) 接口报错：有着落，不卡在「进行中」；别的问 AI 入口不受影响 ----------
    Fake.recall_fail = True
    p.fill('#chat-text', 'goodwill impairment')
    click('#chat-send')
    p.wait_for_function(done, arg=14)
    assert '出错了' in p.locator('#chat-log .msg.assistant').nth(6).inner_text() and p.locator('#chat-log .msg-acts [data-act="redo"]').count() == 1
    Fake.recall_fail = False
    Fake.recall_answer = ''
    run("location.hash='session-w3'")
    wait('#s-ask')
    k = len(Fake.of('deepseek'))
    click('#s-ask')
    wait('#drawer.open #chat-log')
    p.locator('#drawer #chat-quick button', has_text='这节课讲了什么？').click()
    p.wait_for_function("document.querySelectorAll('#drawer #chat-log > .msg').length === 2 && !document.querySelector('#drawer .msg.busy')")
    one = Fake.of('deepseek')[k]['messages'][0]['content']
    assert '【引用录音位置】' in one and '【引用老师原话】' not in one and SNIP not in one and '## 课堂录音转写' in one, '问这段录音照旧：读全部转写，不走翻原话'
    assert 'cites' not in run("DB.get('sessions','w3')")['chat'][1]
    print('OK 接口报错时落成一条「出错了」并可重新回答；「问这段录音」不受影响')

    finish(ctx, errors, blocked, '翻原话')


# 每个功能一段，按顺序跑
CHECKS = [check_learnfix, check_recall]


def serve():
    ThreadingHTTPServer.request_queue_size = 64
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(ROOT)))
    Thread(target=server.serve_forever, daemon=True).start()
    return server


if __name__ == '__main__':
    server = serve()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                for fn in CHECKS:
                    fn(browser, f'http://127.0.0.1:{server.server_port}/')
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
