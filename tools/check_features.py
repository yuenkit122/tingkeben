"""2.9.0 新功能的端到端检查（每个功能一段，各管各的数据，互不依赖）。

和 check_after_class.py 一样：无头 Chromium、每段一个全新的临时上下文、本地起一个只听 127.0.0.1 的服务器，
所有发往外网的请求一律拦掉（另外断言没有任何请求真的发向 AI 服务）。数据全是假的，key 是占位字符串。

假的 AI 接口开在这个本地服务器上（/__fake/…），页面里的 fetch 在最前面被改写过去。
要用到 AI 的功能：在 Fake 里加开关、在 Handler.deepseek / Handler.gemini 里按请求内容分流，不要改别人那一段的回答。

加新功能的检查：写一个 check_xxx(browser, base)，登记到最下面的 CHECKS 里。不要动别人的段落。
"""
import json
import re
import time
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
AI_HOSTS = ('api.deepseek.com', 'api.anthropic.com', 'googleapis.com', 'api.groq.com', 'api.cerebras.ai', 'api.mistral.ai')


class Fake:
    """假 AI 接口的开关和收到的请求（测试线程和服务器线程共用）。"""
    log = []            # [{ kind, path, body }]
    chunk_delay = 0.01
    recall_answer = ''  # 翻原话：课程级问 AI 的假回答（空 = 用默认的那句）
    recall_fail = False # 翻原话：让课程级问 AI 的请求报错
    recall_too_long = 0 # 翻原话：接下来这么多次课程级问 AI 的请求回「材料太长」（页面会自动缩减后重问）
    todo_brief = None   # 老师交代的事：「重新整理」速览时假接口给的新速览（None = 不管，走默认）
    catchup_text = '在讲：这是本地假接口的中文要点。'   # 课上没跟上：假回答
    catchup_delay = 0.01  # 课上没跟上：每一小块之间隔多久（调大就能看到「正在出字」）
    catchup_hang = 0      # 课上没跟上：先晾这么多秒再回（模拟网络卡住）
    catchup_status = 0    # 课上没跟上：不是 0 就回这个错误码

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
        # 课上没跟上：系统提示词里有这一句的，是上课点「没听懂」后要的中文要点
        if '没跟上，点了「没听懂」' in str((body.get('messages') or [{}])[0].get('content', '')):
            return self.catchup()
        # 翻原话：系统提示词里带着引用规则的，是课程级问 AI
        if '【引用老师原话】' in str((body.get('messages') or [{}])[0].get('content', '')):
            if Fake.recall_too_long > 0:
                Fake.recall_too_long -= 1
                return self.reply(400, {'error': {'message': "This model's maximum context length is 65536 tokens. However, you requested 90000 tokens."}})
            if Fake.recall_fail:
                return self.reply(500, {'error': {'message': 'fake recall failure'}})
            text = Fake.recall_answer or text
        # 老师交代的事：「重新整理」课后速览时，给一份写法变了的新速览
        if Fake.todo_brief and '课后速览' in str((body.get('messages') or [{}])[0].get('content', '')):
            text = json.dumps(Fake.todo_brief, ensure_ascii=False)
        events = [{'choices': [{'delta': {'content': text}}]},
                  {'choices': [{'delta': {}, 'finish_reason': 'stop'}], 'usage': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15}},
                  '[DONE]']
        self.sse(events, Fake.chunk_delay)

    def catchup(self):
        if Fake.catchup_hang:
            time.sleep(Fake.catchup_hang)
        if Fake.catchup_status:
            return self.reply(Fake.catchup_status, {'error': {'message': 'fake catchup failure'}})
        text = Fake.catchup_text
        n = max(1, len(text) // 5)
        events = [{'choices': [{'delta': {'content': text[i:i + n]}}]} for i in range(0, len(text), n)]
        events += [{'choices': [{'delta': {}, 'finish_reason': 'stop'}], 'usage': {'prompt_tokens': 900, 'completion_tokens': 120, 'total_tokens': 1020}}, '[DONE]']
        self.sse(events, Fake.catchup_delay)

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
    seg('a', 2, 'The cash floor statement is next.'),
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
    assert [x.strip() for x in rows.nth(1).locator('del, ins').all_inner_texts()] == ['floor', 'flow']
    assert 'method' not in text('#s-learn-card'), '把 a 改成 the 不该问'
    # 审查 D3：这门课别的句子里还留着同样的写法 → 问的时候就说清楚有多少处（数到了再补上，所以等一下）
    p.wait_for_function("document.querySelector('#s-learn-card .learn-row').textContent.includes('还有 6 处')")
    warn = rows.nth(0).locator('.learn-warn').inner_text()
    assert '3 段录音' in warn and '都会写成' in warn and '不用' in warn, warn
    assert rows.nth(1).locator('.learn-warn').count() == 0, '别处没有这个词的不提醒'
    assert rules() == [{'from': 'old one', 'to': 'old 1'}] and ens('B') == [g['en'] for g in orig['B']['segments']], '数一下不改任何东西'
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
    assert [x.strip() for x in places.nth(0).locator('ins').all_inner_texts()] == ['Accrual'], '审查 UX-8：句首被换掉的那段，预览里就是大写开头'
    assert ens('B') == [g['en'] for g in orig['B']['segments']] and ens('A')[1] == 'A cruel basis records revenue when earned.', '预览时什么都没改'
    for scheme in ('dark', 'light'):
        p.emulate_media(color_scheme=scheme)
        for w, h in ((390, 844), (820, 1180), (1280, 900)):
            p.set_viewport_size({'width': w, 'height': h})
            p.wait_for_timeout(120)
            no_overflow(p, '#s-learn-card, #s-learn-card *')
        # 颜色可能是 rgb(...) 也可能是 color(srgb ...)（color-mix 算出来的）：都画到画布上再读像素，底色把那层淡淡的色块也叠上
        seen = run("""(() => {
          const cv = document.createElement('canvas'); cv.width = cv.height = 1;
          const g = cv.getContext('2d', { willReadFrequently: true });
          const px = (...layers) => { g.clearRect(0, 0, 1, 1); for (const c of layers) { g.fillStyle = c; g.fillRect(0, 0, 1, 1); } return g.getImageData(0, 0, 1, 1).data; };
          const lum = d => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(d[0]) + .7152 * f(d[1]) + .0722 * f(d[2]); };
          const sheet = getComputedStyle(document.querySelector('#s-learn-card .learn-preview')).backgroundColor;
          return ['del', 'ins', '.learn-line'].map(sel => {
            const el = document.querySelector(sel === '.learn-line' ? '#s-learn-card .learn-line' : '#s-learn-card .learn-place ' + sel), cs = getComputedStyle(el);
            const bg = lum(px(sheet, cs.backgroundColor)), fg = lum(px(sheet, cs.backgroundColor, cs.color));
            return (Math.max(fg, bg) + .05) / (Math.min(fg, bg) + .05);
          });
        })()""")
        assert all(c >= 4.5 for c in seen), f'{scheme} 下改前改后的字和底色对比不够（审查 UX-9：正文字要到 4.5）：{seen}'
    click('#s-learn-card [data-lf="apply"]')
    p.wait_for_function("document.querySelector('#s-learn-card').textContent.includes('已经改好')")
    run("State.live = null")
    said = text('#s-learn-card')
    assert '已经改好：2 段录音、5 处' in said and '中文翻译没有跟着变' in said and 'Week 4 Lecture' in said, said
    # 审查 UX-1：改了哪几段写出来、能点过去，并说明以后去哪撤回
    assert 'Week 3 Lecture 1 处' in said and 'Week 2 Lecture 4 处' in said and '以后想撤回' in said, said
    assert p.locator('#s-learn-card .learn-note a[href="#session-A"]').count() == 1 and p.locator('#s-learn-card .learn-note a[href="#session-B"]').count() == 1
    # 第四轮审查：手机宽度下这几个录音名折成两行，上下两行的可点范围不能压到对方的字上
    for w, h in ((390, 844), (820, 1180), (1280, 900)):
        p.set_viewport_size({'width': w, 'height': h})
        p.wait_for_timeout(120)
        no_mis_hit(p, '#s-learn-card .learn-note a', f'{w} 宽时套用结果里的录音名')
    # 上面那几个名字会不会折行要看屏宽和录音名有多长；这里摆一个一定会折成好几行的（窄栏里 5 个录音名），两种写法各一份
    run("""() => {
      const names = [1, 2, 3, 4, 5].map(i => '<a href="#hit' + i + '">Week ' + i + ' Lecture</a> 1 处').join('、');
      const box = document.createElement('div');
      box.id = 'hit-probe'; box.style.cssText = 'width:230px;padding:20px;background:var(--bg, #fff)';
      box.innerHTML = '<p class="learn-note">改了这几段：' + names + '</p><div class="learn-log"><div class="learn-logrow"><span class="grow">改了这几段：' + names + '</span></div></div>';
      document.querySelector('#s-learn-card').after(box);
    }""")
    lines = run("[...document.querySelectorAll('#hit-probe .learn-note a')].map(a => Math.round(a.getBoundingClientRect().top))")
    assert len(set(lines)) >= 3, f'这个用例要折成好几行才有意义：{lines}'
    no_mis_hit(p, '#hit-probe .learn-note a', '折成几行的录音名（说明文字里）')
    no_mis_hit(p, '#hit-probe .learn-logrow a', '折成几行的录音名（撤回记录里）')
    small = run("[...document.querySelectorAll('#hit-probe a')].map(b => b.getBoundingClientRect().height).filter(x => x < 38)")
    assert not small, f'折行以后可点的高度也不能小于 38px：{small}'
    run("document.querySelector('#hit-probe').remove()")
    a, b = run("DB.get('sessions','A')"), run("DB.get('sessions','B')")
    assert a['segments'][1]['en'] == 'Accrual basis records revenue when earned.' and a['segments'][1]['raw'] == 'A cruel basis records revenue when earned.', '审查 UX-8：句首不能变成小写'
    assert a['segments'][1]['zh'] == '权责发生制在赚到时确认收入。' and a['segments'][3]['en'] == 'This is a cruelty free example.'
    assert [g['en'] for g in b['segments']] == ['Remember accrual basis from last week.', 'Another accrual basis example, and accrual basis again.', orig['B']['segments'][2]['en'], 'It is accrual, they said.']
    assert [g['zh'] for g in b['segments']] == [g['zh'] for g in orig['B']['segments']], '中文译文不动'
    assert b['segments'][0]['raw'] == 'Remember a cruel basis from last week.' and b['segments'][3]['raw'] == 'It is a crew el, they said.', '原文留在 raw，已有的更早原文不覆盖'
    assert a['fixLog'][0]['id'] == b['fixLog'][0]['id'] and b['fixLog'][0]['n'] == 4
    assert run("DB.get('sessions','C')") == orig['C'] and run("DB.get('sessions','X')") == orig['X'] and run("DB.get('sessions','D')") == orig['D'], '正在录的、别的课的、没归课程的都不动'
    assert text('#s-caps .cap[data-i="1"] .en') == 'Accrual basis records revenue when earned.', '这一页上跟着变的句子原地换掉'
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

    # ---------- 4b) 审查 UX-1：当前这一段自己一处都没被改到（最常见：这段里只有刚手动改的那一处），撤回入口也得找得到 ----------
    run("location.hash='session-C'")
    p.wait_for_function("location.hash === '#session-C' && !!document.querySelector('#s-caps .cap[data-i=\"0\"]') && document.querySelector('#s-title').textContent.includes('Week 4')")
    edit({0: 'Today accrual basis continues.'}, 'C')
    wait('#s-learn-card [data-lf="keep"]')
    p.wait_for_function("document.querySelector('#s-learn-card').textContent.includes('还有 5 处')")
    click('#s-learn-card [data-lf="keep"]')
    wait('#s-learn-card .learn-row.kept')
    assert '已经记过' in text('#s-learn-card')
    click('#s-learn-card [data-lf="scan"]')
    wait('#s-learn-card .learn-preview')
    assert '找到 5 处' in text('#s-learn-card .learn-preview') and 'Week 4 Lecture' not in text('#s-learn-card .learn-preview')
    click('#s-learn-card [data-lf="apply"]')
    p.wait_for_function("document.querySelector('#s-learn-card').textContent.includes('已经改好：2 段录音、5 处')")
    assert 'fixLog' not in run("DB.get('sessions','C')"), '这一段自己没被改到'
    # 这一页的「可以撤回」那一行：虽然这段录音自己没有记录，也列出这门课别的录音里改了什么
    p.wait_for_function("!!document.querySelector('#s-learn-log details') && document.querySelector('#s-learn-log summary').textContent.includes('这门课别的录音里有 5 处')")
    click('#s-learn-card [data-lf="close"]')
    p.wait_for_function("document.querySelector('#s-learn').innerHTML === ''")
    assert p.locator('#s-learn-log details').count() == 1, '关掉卡片以后，撤回入口还在'
    p.reload(wait_until='networkidle')
    p.wait_for_function("!!document.querySelector('#s-learn-log details') && document.querySelector('#s-learn-log summary').textContent.includes('这门课别的录音里有 5 处')")
    click('#s-learn-log summary')
    row = text('#s-learn-log .learn-logrow')
    assert 'a cruel' in row and 'accrual' in row and '这段录音没有改到' in row and 'Week 3 Lecture 1 处' in row and 'Week 2 Lecture 4 处' in row, row
    assert p.locator('#s-learn-log .learn-logrow a[href="#session-B"]').count() == 1
    for w, h in ((390, 844), (820, 1180), (1280, 900)):
        p.set_viewport_size({'width': w, 'height': h})
        p.wait_for_timeout(120)
        no_overflow(p, '#s-learn-log, #s-learn-log *')
        small = run("[...document.querySelectorAll('#s-learn-log button, #s-learn-log a')].map(b => b.getBoundingClientRect().height).filter(x => x < 38)")
        assert not small, f'{w} 宽时撤回记录里有小于 38px 的按钮 / 链接：{small}'
        no_mis_hit(p, '#s-learn-log .learn-logrow a', f'{w} 宽时撤回记录里的录音名')
    click('#s-learn-log [data-lf="undo"]')
    click('#s-learn-log [data-lf="undo"]')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('已撤回')")
    assert '2 段录音、5 处' in text('#toast'), text('#toast')
    assert ens('A')[1] == 'A cruel basis records revenue when earned.' and ens('B')[0] == 'Remember a cruel basis from last week.' and ens('C') == ['Today accrual basis continues.']
    p.wait_for_function("document.querySelector('#s-learn-log').innerHTML === ''")
    # 从被改过的那一段看：除了「这段录音 N 处」，也写着另外还改了哪几段
    print('OK 当前这段自己没被改到时：套用结果写明改了哪几段（可点），关掉卡片、刷新以后这一页上仍然找得到「撤回」')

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
    edit({7: 'Filler sentence number 0 about <img src=x onerror="window.__xss=1"> and journals.'})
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


def no_mis_hit(p, sel, what):
    """几个挨着的链接（可点范围比字大）折成两行时：在一个链接的字上点，点到的必须是它自己，不能是上 / 下一行的另一个。"""
    r = p.evaluate("""sel => {
      const bad = [], links = [...document.querySelectorAll(sel)];
      for (const a of links) {
        a.scrollIntoView({ block: 'center' });
        const range = document.createRange(); range.selectNodeContents(a);
        for (const g of range.getClientRects()) for (let i = 1; i <= 9; i++) for (let j = 1; j <= 5; j++) {
          const hit = document.elementFromPoint(g.left + g.width * i / 10, g.top + g.height * j / 6), owner = hit && hit.closest('a');
          if (owner && owner !== a) bad.push(a.textContent.trim() + ' → ' + owner.textContent.trim());
        }
      }
      return { n: links.length, bad: [...new Set(bad)] };
    }""", sel)
    assert r['n'] >= 2 and not r['bad'], f'{what}：在这个链接的字上点，却点到了另一个：{r}'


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
    done = "n => document.querySelectorAll('#chat-log .msg').length === n && !document.querySelector('.msg.busy')"
    SNIP = '## 按这次的问题在逐句转写里搜到的老师原话'
    steps = lambda i: p.locator('#chat-log .msg.assistant').nth(i).locator('.think-steps').text_content()   # 第 i 条回答「分析过程」里写的步骤

    def ask(q, n):
        p.fill('#chat-text', q)
        click('#chat-send')
        p.wait_for_function(done, arg=n)
        return asks()[-1]['messages']

    # ---------- 1) 中文问题对上英文原话；材料里标清楚是哪段录音；每次都变的排在最后 ----------
    run("location.hash='ask-c'")
    wait('#chat-log .chat-empty')
    p.wait_for_function("/1 份笔记、截止日期、1 段录音的速览/.test(document.querySelector('#ak-chat .chat-scope').textContent)")
    assert '按你的问题去逐句转写里找老师的原话' in text('#chat-log .chat-empty'), text('#chat-log .chat-empty')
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
    hint = chat()[1]['note']
    assert '1 段课堂录音的速览' in hint and '+ 1 段录音里搜到的 ' in hint and '句原话' in hint and '没搜到' not in hint, hint
    assert '1 段录音的速览，另有 2 段还没整理' in steps(0) and re.search(r'搜到 1 段录音里的 \d+ 句', steps(0)) and '没搜到' not in steps(0), steps(0)
    assert re.search(r'读了 1 段录音的速览、\d+ 句原话', text('#chat-log .msg.assistant .think-h')), text('#chat-log .msg.assistant .think-h')
    chips = p.locator('#chat-log .msg.assistant .cref')
    assert chips.count() == 1 and chips.nth(0).inner_text().strip() == '9/28 · 0:24', chips.all_inner_texts()
    assert chips.nth(0).get_attribute('data-sid') == 'w3' and chips.nth(0).get_attribute('data-t') == '24'
    body = text('#chat-log .msg.assistant .msg-body')
    assert '（录音9 1:00）' in body and '（9/28 · 99:00）' in body and '录音2' not in body, '不存在的录音、越界的时间是普通文字；认得出是哪段录音的，编号换成日期：' + body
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
    assert '1 段录音里搜到的 ' in chat()[3]['note'] and re.search(r'搜到 1 段录音里的 \d+ 句', steps(1))
    assert p.locator('#chat-log .cref').all_inner_texts() == ['9/28 · 0:24', '10/12 · 0:12']
    print('OK 再问一个：不变的材料前缀一字不差，按新问题重新搜')

    # ---------- 3) 三种宽度、深浅色：不溢出、看得清、手指点得到 ----------
    for scheme in ('dark', 'light'):
        p.emulate_media(color_scheme=scheme)
        for w, h in ((390, 844), (820, 1180), (1280, 900)):
            p.set_viewport_size({'width': w, 'height': h})
            p.wait_for_timeout(120)
            no_overflow(p, '#ak-chat .msg, #ak-chat .cref, #ak-chat .chat-scope')
        seen = run("""(() => {
          // 出处的底色是半透明的：从最外层一路叠上来，量的是屏幕上真看到的颜色
          const cv = document.createElement('canvas'); cv.width = cv.height = 1; const x = cv.getContext('2d', { willReadFrequently: true });
          const rgb = list => { x.fillStyle = '#fff'; x.fillRect(0, 0, 1, 1); list.forEach(c => { x.fillStyle = c; x.fillRect(0, 0, 1, 1); }); return [...x.getImageData(0, 0, 1, 1).data].slice(0, 3); };
          const under = el => { const l = []; for (let n = el; n; n = n.parentElement) l.unshift(getComputedStyle(n).backgroundColor); return l; };
          const lum = c => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; const m = rgb(c); return .2126 * f(m[0]) + .7152 * f(m[1]) + .0722 * f(m[2]); };
          const el = document.querySelector('#chat-log .cref'), all = under(el), fg = lum(all.concat(getComputedStyle(el).color)), bg = lum(all);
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
    wait('#chat-log .quote-pop')
    assert 'chapter three will not be in the final exam' in text('#chat-log .quote-pop') and '10/12 · Week 5 Lecture' in text('#chat-log .quote-pop') and run("location.hash") == '#ask-c', '先看原话和出自哪节课，不马上跳走'
    click('#chat-log .quote-pop [data-hear]')
    p.wait_for_function("location.hash === '#session-w5'")
    wait('#s-caps .cap[data-i="1"].flash-hit')
    assert 'chapter three' in text('#s-caps .cap[data-i="1"]')
    # 回来（刷新页面）：旧回答里的出处照样校验、照样能点
    run("location.hash='ask-c'")
    p.wait_for_function("document.querySelectorAll('#chat-log .cref').length === 2")
    p.reload(wait_until='networkidle')
    p.wait_for_function("document.querySelectorAll('#chat-log .cref').length === 2")
    assert p.locator('#chat-log .cref').all_inner_texts() == ['9/28 · 0:24', '10/12 · 0:12']
    print('OK 点出处跳到那段录音的那一句；刷新以后旧回答里的出处还在')

    # ---------- 5) 一句都没搜到：如实说 ----------
    Fake.recall_answer = '录音原话里没搜到，下面只根据速览回答。'
    msgs = ask('量子力学的薛定谔方程是什么', 6)
    assert '；这次的问题在原话里没搜到，按上一个问题在 1 段录音里搜到的' in chat()[5]['note'] and '没搜到' in steps(2) and '上一个问题' in steps(2) and '句原话（按前面的问题搜的）' in p.locator('#chat-log .think-h').nth(2).inner_text(), '前面问过别的：退回上一个问题搜，写明白：' + steps(2)
    assert '下面是按学生上一个问题搜到的' in msgs[0]['content'] and 'cites' not in chat()[5]
    # 另一门课，头一个问题（没有上一个问题可退）：就是一句都没搜到
    p.select_option('#ak-c', 'c2')
    p.wait_for_function("location.hash === '#ask-c2' && !!document.querySelector('#chat-log .chat-empty')")
    msgs = ask('量子力学的薛定谔方程是什么', 2)
    sys3 = msgs[0]['content']
    assert '在这门课 1 段录音的逐句转写里没有搜到相关的句子' in sys3 and '不要编' in sys3 and '### 录音' not in sys3[sys3.index(SNIP):sys3.index('</材料>')], sys3[sys3.index(SNIP):]
    hint = run("DB.get('courses','c2')")['chat'][1]['note']
    assert '1 段课堂录音的速览；原话里没搜到相关的句子，下面只根据速览回答' in hint and '搜到的' not in hint, hint
    assert '没搜到' in steps(0) and '段录音里的' not in steps(0), steps(0)
    assert '读了 1 段录音的速览，原话里没搜到' in text('#chat-log .msg.assistant .think-h'), '没搜到要在收起来的那一行就看得出来：' + text('#chat-log .msg.assistant .think-h')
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
    assert [x.strip() for x in p.locator('#chat-log .msg.assistant').nth(3).locator('.cref').all_inner_texts()] == ['9/28 · 0:36', '0:24'], '同一段录音接着写的第二个时间只显示时间'
    p.locator('#chat-log .msg.assistant').nth(3).locator('[data-act="copy"]').click()
    p.wait_for_function("window.__clip.length === 1")
    assert run("window.__clip[0]") == '重新回答：账面价值减可收回金额（「Week 3 Lecture」 0:36、0:24）。', run("window.__clip[0]")
    Fake.recall_answer = '按公允价值减处置费用和使用价值里高的那个。'
    p.locator('#chat-log .msg-next [data-next]', has_text='可收回金额怎么定？').click()
    p.wait_for_function(done, arg=10)
    nxt = asks()[-1]['messages']
    assert nxt[-1]['content'] == '可收回金额怎么定？' and len(asks()) == n + 2
    assert '；这次的问题在原话里没搜到，按上一个问题在 1 段录音里搜到的' in chat()[9]['note'] and '上一个问题' in steps(4), '追问里没有能搜的词（可收回金额不在术语表里）：退回上一个问题搜，并如实写'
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
    assert [(b.get_attribute('data-sid'), b.inner_text().strip()) for b in p.locator('#chat-log .cref').all()] == [('w3', '9/28 · 0:24'), ('w3', '9/28 · 0:36'), ('w3', '0:24')], '编号变了，旧回答还是指向原来那段录音'
    assert '（录音3 0:12）' in p.locator('#chat-log .msg.assistant .msg-body').nth(1).inner_text(), '那段录音删掉了：出处变回普通文字'
    Fake.recall_answer = '第 0 周就预告过（录音1 0:00），第 3 周细讲（录音3 0:24）。'
    msgs = ask('goodwill 是哪周讲的', 12)
    hist = ' '.join(m['content'] for m in msgs[1:-1])
    assert '（录音3 0:36、0:24）' in hist and '录音2 0:36' not in hist, '带给 AI 的上文里，旧编号换成了现在的编号：' + hist
    assert '（已删除的录音 0:12）' in hist and '录音3 0:12' not in hist, '删掉的那段录音：上文里不留旧编号（不然会撞上现在的录音3）：' + hist
    last = p.locator('#chat-log .msg.assistant').nth(5)
    assert [b.get_attribute('data-sid') for b in last.locator('.cref').all()] == ['w0', 'w3']
    last.locator('.cref').nth(0).click()
    wait('#chat-log .quote-pop')
    assert '<img' in text('#chat-log .quote-pop .from') and '<img' in last.locator('.cref').nth(0).get_attribute('title')
    p.keyboard.press('Escape')
    p.wait_for_function("!document.querySelector('#chat-log .quote-pop')")
    last.locator('[data-act="src"]').click()
    wait('#chat-log .src-list .src')
    assert '<img' in text('#chat-log .src-list') and p.locator('#chat-log img').count() == 0 and run("window.__xss") is None, '录音标题里的 HTML 只当文字显示'
    last.locator('[data-act="src"]').click()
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
    assert '这次没答出来' in p.locator('#chat-log .msg.assistant').nth(6).inner_text() and chat()[13]['content'].startswith('（出错了：') and p.locator('#chat-log [data-act="redo"]').count() == 1
    Fake.recall_fail = False
    Fake.recall_answer = ''
    run("location.hash='session-w3'")
    wait('#s-ask')
    k = len(Fake.of('deepseek'))
    click('#s-ask')
    wait('#drawer.open #chat-log')
    p.locator('#drawer #chat-quick button', has_text='这节课讲了什么？').click()
    p.wait_for_function("document.querySelectorAll('#drawer #chat-log .msg').length === 2 && !document.querySelector('#drawer .msg.busy')")
    one = Fake.of('deepseek')[k]['messages'][0]['content']
    assert '【引用录音位置】' in one and '【引用老师原话】' not in one and SNIP not in one and '## 课堂录音转写' in one, '问这段录音照旧：读全部转写，不走翻原话'
    assert 'cites' not in run("DB.get('sessions','w3')")['chat'][1]
    print('OK 接口报错时落成一条「出错了」并可重新回答；「问这段录音」不受影响')

    finish(ctx, errors, blocked, '翻原话')


def check_recall_cites(browser, base):
    """翻原话的出处「能不能点」这条线是怎么接的（第四轮审查补的）。
    check_recall.cjs 只测了纯函数；把页面上的接线改坏（不并上文的出处、不存核对过的时间、显示时不校验…）它照样全过，所以在真页面上再走一遍。"""
    errors = []
    ctx, p, blocked = open_page(browser, base)
    p.on('pageerror', lambda e: errors.append(str(e)))
    run = p.evaluate
    start(p, base, RECALL_SEED)
    # 再放一份云同步留下的「（冲突副本）」（内容和 Week 3 一样）：不能参加录音编号，不然编号全错位、同一句原话搜到两遍
    run("""async () => {
      const s = await DB.get('sessions', 'w3');
      await DB.put('sessions', Object.assign({}, s, { id: 'w3-cabc12', title: 'Week 3 Lecture（冲突副本）', hasAudio: false }));
    }""")
    asks = lambda: [b for b in Fake.of('deepseek') if '【引用老师原话】' in b['messages'][0]['content']]
    chat = lambda: run("DB.get('courses','c').then(c => c.chat || [])")
    done = "n => document.querySelectorAll('#chat-log .msg').length === n && !document.querySelector('.msg.busy')"
    SNIP = '## 按这次的问题在逐句转写里搜到的老师原话'

    def ask(q, n):
        p.fill('#chat-text', q)
        p.click('#chat-send')
        p.wait_for_function(done, arg=n)
        last = p.locator('#chat-log .msg.assistant').last
        # note 是存下来的那一行（老设备看的），显示的是「分析过程」里的步骤：两边都交出去核对
        return {'chips': [x.strip() for x in last.locator('.cref').all_inner_texts()], 'body': last.locator('.msg-body').inner_text().strip(),
                'hint': chat()[-1]['note'], 'steps': last.locator('.think-steps').text_content(), 'saved': chat()[-1], 'sys': asks()[-1]['messages'][0]['content'], 'msgs': asks()[-1]['messages']}

    run("location.hash='ask-c'")
    p.wait_for_selector('#chat-log .chat-empty')

    # ---------- 1) 编的时间不能点（哪怕那段录音在、时间也没越界）；核对过的时间跟着回答存下来 ----------
    Fake.recall_answer = '老师说商誉每年都要做减值测试，不摊销（录音2 0:24）。另外（录音2 3:00）也提过，（录音1 0:36）也是。'
    a = ask('老师讲过商誉减值怎么算吗', 2)
    assert '冲突副本' not in a['sys'] and '- 录音4：' not in a['sys'] and '- 录音3：' in a['sys'], '冲突副本不参加录音编号'
    assert a['sys'][a['sys'].index(SNIP):].count('Every year we test goodwill for impairment') == 1, '同一句原话只该搜到一遍'
    assert a['chips'] == ['9/28 · 0:24'], a['chips']
    assert '（9/28 · 3:00）' in a['body'] and '（9/14 · 0:36）' in a['body'], '材料里没给过的时间（录音在、也没越界）不能变成按钮：' + a['body']
    assert a['saved']['cites'] == {'1': 'w1', '2': 'w3'} and a['saved'].get('citeT') == {'2': [24]}, a['saved']
    # 刷新以后（显示时重新校验）还是一样
    p.reload(wait_until='networkidle')
    p.wait_for_function("document.querySelectorAll('#chat-log .cref').length === 1")
    assert '（9/28 · 3:00）' in p.locator('#chat-log .msg.assistant .msg-body').inner_text(), '刷新以后编的时间也不能变成按钮'
    print('OK 出处接线：编的时间（录音在、没越界）不变按钮，刷新以后也不变；核对过的时间跟着回答存；冲突副本不参加编号')

    # ---------- 2) 追问：AI 复述上一条里核对过的出处，照样能点；差了几秒的、上一条里就是编的，不能点 ----------
    Fake.recall_answer = '在第 5 周说的（录音3 0:12）。前面说的商誉那句在（录音2 0:24），不是（录音2 0:30），也不是（录音2 3:00）。'
    b = ask('哪节课说了期末不考第 3 章', 4)
    assert 'goodwill' not in b['sys'][b['sys'].index(SNIP):], '这次的材料里没有商誉那一句（出处只能来自上文）'
    assert b['chips'] == ['10/12 · 0:12', '9/28 · 0:24'], '复述上文里核对过的出处应当能点：' + str(b['chips'])
    assert '（9/28 · 0:30）' in b['body'] and '（9/28 · 3:00）' in b['body'], '上文里没核对过的时间不能点：' + b['body']
    assert b['saved'].get('citeT') == {'2': [24], '3': [12]}, b['saved']
    print('OK 追问时复述上一条回答里核对过的出处：能点；上文里带过来的只认一模一样的时间')

    # ---------- 3) 材料太长、自动缩减后重问：上文里的出处照样能点 ----------
    n0 = len(asks())
    Fake.recall_too_long = 1
    c = ask('期末不考第 3 章是哪节课说的', 6)
    assert len(asks()) == n0 + 2 and Fake.recall_too_long == 0 and '已自动缩减' in c['hint'] and '已自动缩到三分之一' in c['steps'], '应当先回一次「材料太长」、缩减后再问一次（一共两次请求）：' + c['hint']
    assert c['chips'] == ['10/12 · 0:12', '9/28 · 0:24'], '缩减重问以后，上文里核对过的出处也要能点：' + str(c['chips'])
    assert c['saved'].get('citeT') == {'2': [24], '3': [12]}, c['saved']
    print('OK 材料太长、自动缩减后重问：上文里核对过的出处照样能点')

    # ---------- 4) 连着两个搜不到的问题：往回找到更早的那个问题去搜（不是只看上一个） ----------
    Fake.recall_answer = '录音原话里没搜到。'
    ask('量子力学的薛定谔方程是什么', 8)
    d = ask('那海森堡呢', 10)
    assert '按前面问过的问题在 1 段录音里搜到的' in d['hint'] and '前面问过的问题' in d['steps'] and 'chapter three will not be in the final exam' in d['sys'][d['sys'].index(SNIP):], '应当退回到更早的问题去搜：' + d['hint']
    print('OK 连着两个搜不到的问题：退回到更早问过的问题去搜，并如实写')

    # ---------- 5) 新录 / 删除录音以后：编号跟着变，上文里核对过的出处按新编号照样能点，删掉的那段不能点 ----------
    run("""async () => {
      const t = new Date(2026, 8, 1, 9, 0).getTime();
      await DB.put('sessions', { id: 'w0', title: 'Week 0', courseId: 'c', startedAt: t, duration: 60, hasAudio: false, glossary: {}, highlights: [], confused: [],
        segments: [{ id: 'z0', t: 0, en: 'Welcome to the course.', zh: '', status: 'done' }] });
      await DB.del('sessions', 'w5');
    }""")
    p.reload(wait_until='networkidle')
    p.wait_for_function("document.querySelectorAll('#chat-log .msg').length === 10")
    Fake.recall_answer = '商誉那句现在在（录音3 0:24），期末那句的录音删了（录音4 0:12），（录音2 0:24）不是。'
    e = ask('商誉那句在哪', 12)
    hist = ' '.join(m['content'] for m in e['msgs'][1:-1])
    assert '（录音3 0:24）' in hist and '（已删除的录音 0:12）' in hist, '上文里的编号要换成现在的：' + hist
    assert e['chips'] == ['9/28 · 0:24'], '编号变了以后按新编号能点；别的编号、删掉的录音不能点：' + str(e['chips'])
    assert '（录音4 0:12）' in e['body'] and '（9/14 · 0:24）' in e['body'], e['body']
    assert e['saved']['cites'].get('3') == 'w3' and e['saved'].get('citeT') == {'3': [24]}, e['saved']
    print('OK 新录 / 删除录音以后：上文里核对过的出处按新编号照样能点，对不上的不能点')

    # ---------- 5.5) 小屏手机：滚到最底，「发送」不能压在底部导航下面；消息多了还是在消息区里滚 ----------
    SEND = """() => {
      document.scrollingElement.scrollTop = 1e6;
      const s = document.querySelector('#chat-send').getBoundingClientRect(), bar = document.querySelector('#tabbar'), log = document.querySelector('#chat-log');
      const hit = document.elementFromPoint(s.left + s.width / 2, s.top + s.height / 2);
      return { send: [Math.round(s.top), Math.round(s.bottom)], bar: bar.getClientRects().length ? Math.round(bar.getBoundingClientRect().top) : null, vh: innerHeight,
               hit: hit ? (hit.closest('#chat-send') ? 'send' : hit.closest('#tabbar') ? 'tabbar' : hit.tagName) : 'none',
               log: [log.clientHeight, log.scrollHeight], card: Math.round(document.querySelector('#ak-chat').getBoundingClientRect().height) };
    }"""
    for w, h in ((390, 568), (390, 667), (390, 844), (360, 640)):
        p.set_viewport_size({'width': w, 'height': h})
        p.wait_for_timeout(150)
        r = run(SEND)
        assert r['bar'] is not None and r['hit'] == 'send' and r['send'][1] <= r['bar'], f'{w}x{h}：滚到最底，「发送」被底部导航挡住了：{r}'
        assert r['log'][0] >= 118 and r['log'][1] > r['log'][0] + 50 and r['card'] < 2 * h, f'{w}x{h}：消息应当在消息区里滚，不是把整页撑得老长：{r}'
        no_overflow(p, '#ak-chat, #ak-chat .chat-in, #ak-chat .cref')
    p.set_viewport_size({'width': 1280, 'height': 900})
    p.wait_for_timeout(150)
    r = run(SEND)
    assert r['hit'] == 'send' and abs(r['card'] - (900 - 100)) <= 2 and r['send'][1] <= 900, f'宽屏上聊天区占到屏高减 100，输入框整个在屏幕里：{r}'
    print('OK 小屏手机（390x568 / 390x667 / 360x640）：滚到最底「发送」点得到，消息多了照旧在消息区里滚；宽屏整块放得下')

    # ---------- 6) 这门课一段带转写的录音都没有：不加「引用老师原话」那段规则 ----------
    run("""async () => {
      const t = new Date(2026, 8, 7, 10, 0).getTime();
      await DB.put('courses', { id: 'c3', name: 'LAW1010 Law', code: 'LAW1010', createdAt: t + 2, glossary: [] });
      await DB.put('notes', { id: 'n3', courseId: 'c3', title: '合同法笔记', markdown: '# 要约\\n\\n要约是希望和他人订立合同的意思表示。', createdAt: t, updatedAt: t, status: 'done' });
      await loadCourses();
      location.hash = 'ask-c3';
    }""")
    p.wait_for_function("location.hash === '#ask-c3' && !!document.querySelector('#chat-log .chat-empty')")
    k = len(Fake.of('deepseek'))
    Fake.recall_answer = ''
    p.fill('#chat-text', '要约是什么')
    p.click('#chat-send')
    p.wait_for_function(done, arg=2)
    law = Fake.of('deepseek')[k]['messages'][0]['content']
    assert 'LAW1010' in law and '【引用老师原话】' not in law and SNIP not in law, '没有带转写的录音：不该带引用规则和「搜到的原话」小节'
    assert 'cites' not in run("DB.get('courses','c3')")['chat'][1]
    print('OK 这门课没有带转写的录音：不加引用规则，回答也不记出处')

    finish(ctx, errors, blocked, '翻原话的出处接线')


# ======================================================================
# 老师交代的事 → 待办和截止日期总表
# ======================================================================
def todo_days():
    """测试里的日期都按「今天」往前往后推，哪天跑都一样。上课是前天。"""
    import datetime
    today = datetime.date.today()
    d = lambda n: today + datetime.timedelta(days=n)
    return {'today': today, 'class': d(-2), 'a': d(5), 'b': d(9), 'manual': d(7), 'c': d(12), 'past': d(-20)}


def todo_seed(days):
    cls, a = days['class'], days['a']
    # 第 1 条：速览在括号里推好了日期；第 2 条：只有「下周五」这种相对说法；第 3 条：没有时间、带着 HTML
    todos = [
        {'t': 480, 'kind': '作业', 'text': f'next Friday（{a.month} 月 {a.day} 日）前交第 3 章练习'},
        {'t': 600, 'kind': '考试', 'text': '下周五小测，范围是第 1–4 章'},
        {'kind': '通知', 'text': '<img src=x onerror="window.__xss=1"> 下节课带计算器'},
    ]
    return """async () => {
  const D = %s;
  const at = (iso, h) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d, h, 5).getTime(); };
  const seg = (i, en, zh) => ({ id: 'g' + i, t: i * 60, en, zh: zh || '', status: 'done' });
  const lines = Array.from({ length: 16 }, (_, i) => seg(i, 'Filler sentence number ' + i + ' about elasticity.'));
  lines[8] = seg(8, 'Chapter three exercises are due <b>next Friday</b>, hand them in before class.', '第三章练习下周五交，上课前交。');
  lines[9] = Object.assign(seg(9, 'Do not forget to staple your pages.', '别忘了把纸订好。'), { t: 500 });   // 紧跟着的一句：原话里一并带上
  lines[10] = seg(10, 'There will be a quiz next Friday covering chapters one to four.', '下周五有个小测，范围是第一到第四章。');
  Settings.save({ deepseekKey: 'test-key-not-real', geminiKey: 'test-key-not-real' });
  await DB.put('courses', { id: 'c', name: 'ECO1010 Microeconomics', code: 'ECO1010', createdAt: 1, glossary: [] });
  await DB.put('courses', { id: 'c2', name: 'ACC1010 Accounting', code: 'ACC1010', createdAt: 2, glossary: [] });
  await DB.put('sessions', { id: 'w3', title: 'Week 3 Lecture', courseId: 'c', startedAt: at(D.cls, 10), duration: 960, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: lines,
    brief: { v: 1, at: 1, segs: 16, dur: 960, tldr: '这节课讲了弹性。', chapters: [], points: [{ t: 60, text: '弹性的定义' }], todos: D.todos, terms: [], questions: [] } });
  // 老录音：没有速览、没有 todoEdits；还有一条 todoEdits 是乱七八糟的东西
  await DB.put('sessions', { id: 'old', title: 'Week 1 Lecture', courseId: 'c', startedAt: at(D.cls, 10) - 14 * 86400000, duration: 120, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: lines.slice(0, 3) });
  await DB.put('sessions', { id: 'odd', title: 'Week 2 Lecture', courseId: 'c', startedAt: at(D.cls, 10) - 7 * 86400000, duration: 960, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: lines, todoEdits: 'oops',
    brief: { v: 1, at: 1, segs: 16, dur: 960, tldr: '这节课讲了供需。', chapters: [], points: [], todos: [], terms: [], questions: [] } });
  // 别的课上的一条，已经确认过日期（当作是另一台设备同步过来的）
  await DB.put('sessions', { id: 'acc', title: 'Accounting Week 3', courseId: 'c2', startedAt: at(D.cls, 14), duration: 960, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: lines,
    brief: { v: 1, at: 1, segs: 16, dur: 960, tldr: '讲了分录。', chapters: [], points: [], todos: [{ t: 120, kind: '截止', text: '小组名单发给助教' }], terms: [], questions: [] },
    todoEdits: { '120|小组名单发给助教': { due: D.c, inDue: true, at: 5, src: { kind: '截止', t: 120, text: '小组名单发给助教' } } } });
  // 原有的那套截止日期（只存在本机）：一条手动加的，夹在两条老师说的中间
  localStorage.setItem('tingkeben.deadlines', JSON.stringify({ items: [{ id: 'd_manual', name: 'Essay draft', courseId: 'c', course: 'ECO1010 Microeconomics', due: at(D.manual, 17), manual: true }] }));
  await loadCourses(); await route();
}""" % json.dumps({'cls': cls.isoformat(), 'c': days['c'].isoformat(), 'manual': days['manual'].isoformat(), 'todos': todos}, ensure_ascii=False)


def check_todos(browser, base):
    errors = []
    ctx, p, blocked = open_page(browser, base)
    p.on('pageerror', lambda e: errors.append(str(e)))
    run, wait, click = p.evaluate, p.wait_for_selector, p.click
    text = lambda sel: p.inner_text(sel).strip()
    days = todo_days()
    iso = lambda k: days[k].isoformat()
    # 页面上的日期写法：不是今年的带上年份（年底跑测试时，下周就是明年了）
    cn = lambda k: ('' if days[k].year == days['today'].year else f"{days[k].year} 年 ") + f"{days[k].month} 月 {days[k].day} 日"
    start(p, base, todo_seed(days))
    sess = lambda sid='w3': run("id => DB.get('sessions', id)", sid)
    edits = lambda sid='w3': sess(sid).get('todoEdits') or {}
    toast = lambda part: p.wait_for_function("t => !document.querySelector('#toast').hidden && document.querySelector('#toast').textContent.includes(t)", arg=part)
    items = lambda: p.locator('#s-brief .td-item')
    seed_todos = sess()['brief']['todos']

    def undo():
        click('#toast .td-undo')
        toast('已撤回')

    def sizes(sel, what):
        """三种宽度：不横向溢出，按钮不小于 38px。"""
        for w, h in ((1280, 900), (820, 1180), (390, 844)):
            p.set_viewport_size({'width': w, 'height': h})
            p.wait_for_timeout(120)
            no_overflow(p, sel + ', ' + sel + ' *')
            small = run("""sel => [...document.querySelectorAll(sel)].filter(b => b.getClientRects().length && !b.classList.contains('tref')).map(b => [b.textContent.trim() || b.className, Math.round(b.getBoundingClientRect().width), Math.round(b.getBoundingClientRect().height)]).filter(x => x[1] < 38 || x[2] < 38)""", what)
            assert not small, f'{w} 宽时有小于 38px 的按钮：{small}'
        p.set_viewport_size({'width': 1280, 'height': 900})

    # ---------- 1) 老数据照常打开；速览卡片里每条多了勾和「加进截止」 ----------
    for sid in ('old', 'odd'):
        run("id => { location.hash = 'session-' + id; }", sid)
        p.wait_for_function("id => location.hash === '#session-' + id && !!document.querySelector('#s-caps .cap')", arg=sid)
        assert p.locator('.td-item').count() == 0
    assert '老师交代的事' not in text('#s-brief'), '速览里没有交代的事：不多出一块空的'
    run("location.hash='session-w3'")
    wait('#s-brief .td-item')
    assert items().count() == 3 and p.locator('.brief-todos li').count() == 3
    assert [x.strip() for x in p.locator('#s-brief .td-item .brief-kind').all_inner_texts()] == ['作业', '考试', '通知']
    assert p.locator('#s-brief .td-check[aria-checked="false"]').count() == 3 and p.locator('#s-brief [data-td-act="due"]').count() == 3
    assert [b.strip() for b in p.locator('#s-brief [data-td-act="due"]').all_inner_texts()] == ['加进截止'] * 3
    assert p.locator('#s-brief img').count() == 0 and '<img src=x' in items().nth(2).inner_text() and run('window.__xss') is None, '速览里的文字只当文字显示'
    assert edits() == {} and 'todoEdits' not in sess(), '只是看：不往录音记录上写东西'
    sizes('#s-brief', '#s-brief .td-item button')
    print('OK 老录音（没有速览 / 没有 todoEdits / todoEdits 是乱的）照常打开；卡片里每条带勾和「加进截止」，三种宽度不溢出')

    # ---------- 2) 加进截止：认出来的日期只是先填上，点了确认才算数 ----------
    items().nth(0).locator('[data-td-act="due"]').click()
    wait('#modal:not([hidden]) #td-day')
    assert p.input_value('#td-day') == iso('a'), '括号里写明的日期：先填上'
    assert '认出来的' in text('#td-day-hint') and '可能不准' in text('#td-day-hint')
    assert 'ECO1010 Microeconomics' in text('.td-from') and 'Week 3 Lecture' in text('.td-from')
    q = text('#td-quote')
    assert '老师原话' in q and '8:00' in q and 'due <b>next Friday</b>' in q and '第三章练习下周五交' in q and 'staple your pages' in q, q
    assert p.locator('#td-quote b').count() == 1, '原话里的 HTML 只当文字（只有「老师原话」那个标题是粗体）'
    assert edits() == {}, '还没点确认：什么都没存'
    sizes('#modal-box', '#modal-box button, #modal-box input, #modal-box textarea')
    before = sess()
    click('#td-ok')
    toast('已经放进首页的「即将截止」')
    p.wait_for_function("document.querySelector('#modal').hidden")
    after = sess()
    k1 = list(after['todoEdits'])[0]
    assert after['todoEdits'][k1]['due'] == iso('a') and after['todoEdits'][k1]['inDue'] is True and 'text' not in after['todoEdits'][k1]
    assert after['brief'] == before['brief'] and after['brief']['todos'] == seed_todos, '速览原文一个字不动'
    assert after['updatedAt'] > (before.get('updatedAt') or 0), '这是学生自己的改动：要让云同步知道'
    assert {k: v for k, v in after.items() if k not in ('todoEdits', 'updatedAt')} == {k: v for k, v in before.items() if k != 'updatedAt'}, '只写 todoEdits，别的字段不碰'
    first = items().nth(0)
    assert f'截止 {cn("a")}' in first.inner_text() and '还剩 5 天' in first.inner_text() and first.locator('[data-td-act="due"]').inner_text().strip() == '改日期'
    # 撤回：回到没加之前
    undo()
    p.wait_for_function("document.querySelectorAll('#s-brief .td-due').length === 0")
    assert sess().get('todoEdits') == {}, '撤回后这一条去掉；这一栏留一个空的（不是没有这一栏），另一台设备同步时才知道是撤回了'
    items().nth(0).locator('[data-td-act="due"]').click()
    wait('#td-day')
    click('#td-ok')
    p.wait_for_function("document.querySelectorAll('#s-brief .td-due').length === 1")
    print('OK 加进截止：括号里的日期先填上并提醒核对，带着老师原话；点确认才写进 todoEdits（只写这一个字段），能撤回')

    # ---------- 3) 「下周五」这种不硬推：日期留空，不填不让加；顺手改文字 ----------
    items().nth(1).locator('[data-td-act="due"]').click()
    wait('#td-day')
    assert p.input_value('#td-day') == '', '相对说法：日期留空让学生自己填'
    assert '没有写明确的日期' in text('#td-day-hint') and '这节课是' in text('#td-day-hint') and cn('class') in text('#td-day-hint')
    n = len(edits())
    click('#td-ok')
    toast('先选一个截止日期')
    assert not run("document.querySelector('#modal').hidden") and len(edits()) == n, '没填日期：不存，小窗还开着'
    # 填了一个已经过去的日期：先拦一下
    p.fill('#td-day', iso('past'))
    click('#td-ok')
    p.wait_for_function("document.querySelector('#td-day-hint').classList.contains('bad')")
    assert '已经过了' in text('#td-day-hint') and len(edits()) == n
    p.fill('#td-day', iso('b'))
    p.fill('#td-text', '小测：第 1–4 章 <i>别忘了</i>')
    click('#td-ok')
    p.wait_for_function("document.querySelector('#modal').hidden")
    p.wait_for_function("document.querySelectorAll('#s-brief .td-due').length === 2")
    e2 = [v for v in edits().values() if v.get('text')][0]
    assert e2['due'] == iso('b') and e2['inDue'] is True and e2['text'] == '小测：第 1–4 章 <i>别忘了</i>' and e2['src']['text'] == seed_todos[1]['text']
    assert '<i>别忘了</i>' in items().nth(1).inner_text() and p.locator('#s-brief i:not(.brief-kind)').count() == 0, '自己改的文字也只当文字显示'
    # 勾掉第 3 条、再撤回、再勾
    items().nth(2).locator('.td-check').click()
    toast('已标记完成')
    p.wait_for_function("document.querySelectorAll('#s-brief .td-item.done').length === 1")
    assert len(edits()) == 3 and p.locator('#s-brief .td-item.done [data-td-act="due"]').count() == 0
    undo()
    p.wait_for_function("document.querySelectorAll('#s-brief .td-item.done').length === 0")
    assert len(edits()) == 2, '勾选撤回：这一条直接去掉'
    items().nth(2).locator('.td-check').click()
    p.wait_for_function("document.querySelectorAll('#s-brief .td-check[aria-checked=\"true\"]').length === 1")
    # 复制：带上改过的文字、截止日期、做完没
    run("window.__clip = []")
    click('#bf-copy-todos')
    p.wait_for_function("window.__clip.length === 1")
    clip = run("window.__clip[0]")
    assert f'- 【考试】小测：第 1–4 章 <i>别忘了</i>（截止 {iso("b")}）（录音 10:00）' in clip and f'（截止 {iso("a")}）（录音 8:00）' in clip and '下节课带计算器（已完成）' in clip, clip
    print('OK 相对说法不硬推（日期留空、不填不让加、过去的日期先拦一下）；改的文字照样转义；勾选能撤回；复制带上日期和完成情况')

    # ---------- 4) 重新整理速览：写法变了，勾选和日期还在 ----------
    Fake.todo_brief = {'tldr': '这节课讲了弹性（重新整理）。', 'chapters': [], 'points': [{'t': '1:00', 'text': '弹性的定义'}], 'todos': [
        {'t': '10:00', 'kind': '考试', 'text': '下周五小测，范围是第 1–4 章'},
        {'t': '8:00', 'kind': '作业', 'text': f'第 3 章练习要在 next Friday（{days["a"].month} 月 {days["a"].day} 日）上课前交'},
        {'t': '14:00', 'kind': '通知', 'text': '期末复习课改到周三'},
    ], 'terms': [], 'questions': []}
    old_edits = edits()
    click('#bf-redo')
    p.wait_for_function("document.querySelector('#s-brief .brief-tldr') && document.querySelector('#s-brief .brief-tldr').textContent.includes('重新整理') && !document.querySelector('#s-brief .brief-busy')")
    Fake.todo_brief = None
    assert [d['text'] for d in sess()['brief']['todos']][2] == '期末复习课改到周三' and edits() == old_edits, '更新速览只换速览，不动 todoEdits'
    rows = [r.inner_text() for r in items().all()]
    assert len(rows) == 4, rows
    assert '小测：第 1–4 章' in rows[0] and f'截止 {cn("b")}' in rows[0], '键对得上的：改的文字和日期还在'
    assert '上课前交' in rows[1] and f'截止 {cn("a")}' in rows[1] and '改日期' in rows[1], '同一句话、写法变了：日期认回来了'
    assert '期末复习课改到周三' in rows[2] and '加进截止' in rows[2] and '截止 ' not in rows[2], '新冒出来的一条：干干净净'
    assert '下节课带计算器' in rows[3] and '新的速览里没有这一条了' in rows[3] and p.locator('#s-brief .td-item.done').count() == 1, '新速览里没有了、但勾过的：留着'
    p.reload(wait_until='networkidle')
    wait('#s-brief .td-item')
    assert items().count() == 4 and p.locator('#s-brief .td-due').count() == 2 and p.locator('#s-brief .td-item.done').count() == 1, '刷新以后也一样'
    print('OK 重新整理速览以后：键对得上的、写法变了的都保住了勾选 / 日期 / 改的文字；速览里没有了但动过的留着')

    # ---------- 5) 首页「即将截止」：和原有的排在一起，听原话 / 勾完成 / 改日期 / 移除 / 撤回 ----------
    home_rows = lambda: [r.inner_text() for r in p.locator('#agenda-due .due-row').all()]
    run("location.hash='home'")
    p.wait_for_function("document.querySelectorAll('#agenda-due .td-due-row').length === 3")
    rows = home_rows()
    assert len(rows) == 4 and '上课前交' in rows[0] and 'Essay draft' in rows[1] and '小测：第 1–4 章' in rows[2] and '小组名单发给助教' in rows[3], rows
    assert 'ECO1010 · 老师课上说的 · Week 3 Lecture' in rows[0] and '还剩 5 天' in rows[0] and '听原话 8:00' in rows[0] and 'ACC1010' in rows[3]
    assert p.locator('#agenda-due .due-row:not(.td-due-row) [data-dl-done]').count() == 1 and p.locator('#agenda-due .due-row:not(.td-due-row) [data-dl-del]').count() == 1, '原有的那条还是原来的样子'
    assert p.locator('#agenda-due img').count() == 0 and p.locator('#agenda-due .td-due-row i').count() == 0 and '<i>别忘了</i>' in rows[2], '首页这几行里的文字也只当文字显示'
    sizes('#agenda-due', '#agenda-due .td-due-row button, #dl-ics')
    # 听原话：跳到那段录音的那一句
    p.locator('#agenda-due .td-due-row').nth(0).locator('[data-td-act="hear"]').click()
    p.wait_for_function("location.hash === '#session-w3' && !!document.querySelector('#s-caps .cap.flash-hit') && !document.querySelector('#s-pane-text').hidden")
    assert run("document.querySelector('#s-caps .cap.flash-hit').dataset.i") == '8', '跳到老师说这件事的那一句'
    run("location.hash='home'")
    p.wait_for_function("document.querySelectorAll('#agenda-due .td-due-row').length === 3")
    # 勾完成 → 撤回
    p.locator('#agenda-due .td-due-row').nth(0).locator('[data-td-act="done"]').click()
    toast('已标记完成')
    p.wait_for_function("document.querySelectorAll('#agenda-due .td-due-row').length === 2")
    assert [v for v in edits().values() if v.get('due') == iso('a')][0]['done'] is True
    undo()
    p.wait_for_function("document.querySelectorAll('#agenda-due .td-due-row').length === 3")
    assert 'done' not in [v for v in edits().values() if v.get('due') == iso('a')][0]
    # 改日期：改到最后面，顺序跟着变
    p.locator('#agenda-due .td-due-row').nth(0).locator('[data-td-act="due"]').click()
    wait('#td-day')
    assert p.input_value('#td-day') == iso('a') and '之前确认过的日期' in text('#td-day-hint') and text('#modal-box h2') == '改截止日期'
    late = (days['c'] + __import__('datetime').timedelta(days=3)).isoformat()
    p.fill('#td-day', late)
    click('#td-ok')
    p.wait_for_function("document.querySelector('#modal').hidden")
    p.wait_for_function("document.querySelectorAll('#agenda-due .due-row')[3] && document.querySelectorAll('#agenda-due .due-row')[3].textContent.includes('上课前交')")
    assert 'Essay draft' in home_rows()[0]
    # 移除 → 撤回
    p.locator('#agenda-due .td-due-row', has_text='小组名单发给助教').locator('[data-td-act="off"]').click()
    toast('已经从「即将截止」里移除')
    p.wait_for_function("document.querySelectorAll('#agenda-due .td-due-row').length === 2")
    acc = list(edits('acc').values())[0]
    assert acc['due'] == iso('c') and 'inDue' not in acc, '移除只是不在首页放了，日期还留着'
    undo()
    p.wait_for_function("document.querySelectorAll('#agenda-due .td-due-row').length === 3")
    assert list(edits('acc').values())[0]['inDue'] is True
    # 原有的那条：勾完成 / 撤销照旧
    click('#agenda-due [data-dl-done="d_manual"]')
    p.wait_for_function("document.querySelectorAll('#agenda-due .due-row').length === 3 && !document.querySelector('[data-dl-done]')")
    click('#undo-deadline')
    p.wait_for_function("!!document.querySelector('[data-dl-done=\"d_manual\"]')")
    assert len(home_rows()) == 4
    # 别的设备同步过来一条改动（这里直接改库）：回到首页能看到
    run("""DB.patch('sessions', 'acc', x => { x.todoEdits['120|小组名单发给助教'].done = true; })""")
    run("location.hash='settings'")
    p.wait_for_function("!document.querySelector('.study-home')")
    run("location.hash='home'")
    p.wait_for_function("document.querySelectorAll('#agenda-due .due-row').length === 3 && !document.querySelector('#agenda-due').textContent.includes('小组名单')")
    # 读全部录音是件重活：自己勾一下不重读；正在上课录音时（录音每隔一两秒自动存一次）一分钟内也不重读
    run("(() => { window.__all = 0; const real = DB.all; DB.all = (...a) => { if (a[0] === 'sessions') window.__all++; return real(...a); }; })()")
    go_home = lambda n: (run("location.hash='settings'"), p.wait_for_function("!document.querySelector('.study-home')"), run("location.hash='home'"),
                         p.wait_for_function("n => document.querySelectorAll('#agenda-due .td-due-row').length === n", arg=n))
    p.locator('#agenda-due .td-due-row').nth(0).locator('[data-td-act="done"]').click()
    p.wait_for_function("document.querySelectorAll('#agenda-due .td-due-row').length === 1")
    undo()
    p.wait_for_function("document.querySelectorAll('#agenda-due .td-due-row').length === 2")
    go_home(2)
    assert run("window.__all") == 0, '自己勾 / 撤回 / 来回切页面：都不用重读全部录音'
    run("State.live = { record: { id: 'someone-else' } }")
    run("DB.patch('sessions', 'old', x => { x.duration = 121; })")   # 录音的自动保存
    go_home(2)
    assert run("window.__all") == 0, '正在录音：一分钟内不重读'
    run("State.live = null")
    go_home(2)
    assert run("window.__all") == 1, '不在录音了：录音有过改动，重读一次'
    go_home(2)
    assert run("window.__all") == 1, '没有新改动：不再重读'
    print('OK 首页：老师说的和原有的按日期排在一起；听原话跳到那一句；勾完成 / 改日期 / 移除都落库，能撤回；原有那条的行为没变；不为勾一下重读全部录音')

    # ---------- 6) 存进日历：点的那一下就下载，内容是合规的日历文件 ----------
    with p.expect_download() as dl:
        click('#dl-ics')
    ics = Path(dl.value.path()).read_bytes().decode('utf-8')
    assert dl.value.suggested_filename == '听课本-即将截止.ics'
    assert ics.startswith('BEGIN:VCALENDAR\r\n') and ics.endswith('END:VCALENDAR\r\n') and '\n' not in ics.replace('\r\n', ''), '行尾都是 CRLF'
    flat = ics.replace('\r\n ', '')
    assert flat.count('BEGIN:VEVENT') == 3, flat
    assert f'DTSTART;VALUE=DATE:{iso("b").replace("-", "")}' in flat and f'DTSTART;VALUE=DATE:{late.replace("-", "")}' in flat and 'SUMMARY:【考试】ECO1010 小测：第 1–4 章 <i>别忘了</i>' in flat
    assert 'SUMMARY:【截止】ECO1010 Microeconomics Essay draft' in flat and '小组名单' not in flat, '原有的截止日期也带上；做完的不带'
    toast('日历文件存好了')
    # 审查 UX-3：怎么加进系统日历是常驻的一行小字（提示条几秒就没了，而且会盖住东西）
    how = text('#agenda-due .td-ics-how')
    assert 'iPad' in how and '添加全部' in how and 'Mac' in how and '.ics' in how, how
    print('OK 存进日历：下载一个 .ics（全天事件、CRLF）；iPad 上怎么加进系统日历是按钮旁边常驻的一行字')

    # ---------- 6b) 审查 UX-3：提示条不挡小窗；审查 UX-2：首页只放得下 6 条时明说后面还有 ----------
    # 勾一条（出一个带「撤回」的提示条）→ 马上点另一条的「改日期」：小窗开着的时候提示条收掉，日期框和「确认」都点得到
    p.set_viewport_size({'width': 390, 'height': 844})
    go_home(2)
    p.locator('#agenda-due .td-due-row').nth(0).locator('[data-td-act="done"]').click()
    toast('撤回')
    undo()
    p.wait_for_function("document.querySelectorAll('#agenda-due .td-due-row').length === 2")
    assert not run("document.querySelector('#toast').hidden"), '这时提示条还亮着'
    p.locator('#agenda-due .td-due-row').nth(0).locator('[data-td-act="due"]').click()
    wait('#td-day')
    assert run("document.querySelector('#toast').hidden"), '打开小窗时把还亮着的提示条收掉，不能盖在小窗上'
    hit = run("['#td-day', '#td-ok'].map(sel => { const b = document.querySelector(sel).getBoundingClientRect(); const el = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2); return !!el && !!el.closest(sel); })")
    assert hit == [True, True], f'手机宽度下日期框和「确认」要点得到：{hit}'
    click('#modal-box .td-form-acts [data-close]')
    p.wait_for_function("document.querySelector('#modal').hidden")
    # 提示条本身：一行放不下时不是药丸形的一大坨，空白处不拦点击
    run("toast('这是一条比较长的提示：' + '一二三四五六七八九十'.repeat(6), 4000)")
    shape = run("(() => { const t = document.querySelector('#toast'), cs = getComputedStyle(t), b = t.getBoundingClientRect(); return { pe: cs.pointerEvents, w: b.width, vw: innerWidth, left: b.left, right: b.right }; })()")
    assert shape['pe'] == 'none' and shape['left'] >= 0 and shape['right'] <= shape['vw'], shape
    run("document.querySelector('#toast').hidden = true")
    p.set_viewport_size({'width': 1280, 'height': 900})
    # 再来 8 条确认过日期的：首页放 6 条，剩下的写明还有几条、最早哪天、去哪看
    run("""async days => {
      const todos = Array.from({ length: 8 }, (_, i) => ({ t: 60 * (i + 1), kind: '作业', text: 'Problem set ' + (i + 1) + ' 交上来' }));
      const edits = {};
      todos.forEach((x, i) => { edits[Todos.keyOf(x)] = { due: days[i % days.length], inDue: true, at: 9, src: x }; });
      const base = await DB.get('sessions', 'acc');
      await DB.put('sessions', Object.assign({}, base, { id: 'many', title: 'Accounting Week 4', startedAt: base.startedAt + 7 * 86400000, updatedAt: Date.now(),
        brief: Object.assign({}, base.brief, { todos }), todoEdits: edits }));
    }""", [iso('c'), late])
    run("location.hash='settings'")
    p.wait_for_function("!document.querySelector('.study-home')")
    run("location.hash='home'")
    p.wait_for_function("!!document.querySelector('#agenda-due .td-more')")
    shown = p.locator('#agenda-due .td-due-row').count()
    more = text('#agenda-due .td-more')
    assert shown <= 6 and f'还有 {10 - shown} 条没列在上面' in more and '截止' in more and '交代的事' in more, (shown, more)
    link = p.locator('#agenda-due .td-more a[href="#course-c2~todos"]')
    assert link.count() == 1 and 'ACC1010' in link.inner_text(), more
    for w, h in ((390, 844), (820, 1180), (1280, 900)):
        p.set_viewport_size({'width': w, 'height': h})
        p.wait_for_timeout(120)
        no_overflow(p, '#agenda-due, #agenda-due *')
        small = run("[...document.querySelectorAll('#agenda-due .td-more a')].map(b => b.getBoundingClientRect().height).filter(x => x < 38)")
        assert not small, f'{w} 宽时「还有几条」里的链接不到 38px：{small}'
    link.click()
    p.wait_for_function("location.hash === '#course-c2~todos' && !!document.querySelector('.td-board .td-group')")
    assert p.locator('.td-board > .td-group').nth(0).locator('.td-item').count() == 8, '点过去看到的是全部'
    # 没列出来的那几条改了日期（条数没变、列出来的 6 条也没变）：回到首页，「最早的一条 X 截止」那一行要跟着变，不能还写着旧的日期
    first = "async () => { const all = await Todos.homeItems(200), rest = all.slice(6); return rest.length ? Todos.moreRow(rest).replace(/<[^>]+>/g, '').split('。')[0].replace(/\\s+/g, '') : ''; }"
    was = run(first)
    run("""async () => {
      const rest = (await Todos.homeItems(200)).slice(6);
      for (let i = 0; i < rest.length; i++) {
        const d = new Date(Date.now() + (90 + i) * 86400000), day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        await Todos.write(rest[i], { due: day, inDue: true });
      }
    }""")
    want = run(first)
    assert was and want and want != was and want.split('，')[0] == was.split('，')[0], ('条数不变、最早的一条变了', was, want)
    run("location.hash='home'")
    p.wait_for_function("!!document.querySelector('#agenda-due .td-more')")
    until(p, "want => document.querySelector('#agenda-due .td-more').textContent.replace(/\\s+/g, '').startsWith(want)", arg=want)
    run("location.hash='settings'")
    p.wait_for_function("!document.querySelector('.study-home')")
    run("DB.del('sessions', 'many')")
    run("location.hash='home'")
    p.wait_for_function("!!document.querySelector('.study-home') && !document.querySelector('#agenda-due .td-more')")
    print('OK 打开小窗时提示条不挡日期框和「确认」；首页只放前几条时写明还有几条、最早哪天，每门课一个入口点过去看全部')

    # ---------- 7) 课程页的总表 ----------
    run("location.hash='course-c'")
    p.wait_for_function("document.querySelector('#c-todo-n') && document.querySelector('#c-todo-n').textContent.trim() === '3'")
    tabs = run("(() => { const b = document.querySelector('.course-tabs [data-tab=\"todos\"]').getBoundingClientRect(); return { right: b.right, w: innerWidth }; })()")
    assert tabs['right'] <= tabs['w'], '「交代的事」标签要看得到'
    # 审查 UX-7：手机宽度下标签栏放不下 6 个 —— 右边淡出提示还能往右滑；选中的标签滚到看得见的地方
    p.set_viewport_size({'width': 390, 'height': 844})
    run("location.hash='course-c~todos'")
    p.wait_for_function("location.hash === '#course-c~todos' && !!document.querySelector('.td-board')")
    p.wait_for_function("(() => { const bar = document.querySelector('.course-tabs'), b = document.querySelector('.course-tabs [data-tab=\"todos\"]').getBoundingClientRect(), r = bar.getBoundingClientRect(); return b.left >= r.left - 1 && b.right <= r.right + 1; })()")
    run("location.hash='course-c'")
    p.wait_for_function("location.hash === '#course-c' && !!document.querySelector('#drop')")
    narrow = run("(() => { const bar = document.querySelector('.course-tabs'); return { over: bar.scrollWidth > bar.clientWidth + 6, fade: bar.classList.contains('more-right'), long: getComputedStyle(document.querySelector('.course-tabs .tab-long')).display }; })()")
    assert narrow['long'] == 'none' and (not narrow['over'] or narrow['fade']), f'窄屏：标签放不下时右边要有淡出提示：{narrow}'
    p.set_viewport_size({'width': 1280, 'height': 900})
    p.wait_for_timeout(120)
    click('.course-tabs [data-tab="todos"]')
    wait('.td-board .td-group')
    assert run("location.hash") == '#course-c~todos'
    groups = p.locator('.td-board > .td-group')
    assert groups.count() == 3 and '定了日期的' in groups.nth(0).inner_text() and '还没定日期' in groups.nth(1).inner_text() and '做完的' in groups.nth(2).inner_text()
    dated = [r.inner_text() for r in groups.nth(0).locator('.td-item').all()]
    assert len(dated) == 2 and '小测：第 1–4 章' in dated[0] and '上课前交' in dated[1], dated
    assert 'Week 3 Lecture' in dated[0] and cn('class') in dated[0] and '听原话 10:00' in dated[0] and f'截止 {cn("b")}' in dated[0]
    assert '期末复习课改到周三' in groups.nth(1).inner_text() and '加进截止' in groups.nth(1).inner_text()
    assert not run("document.querySelector('.td-done').open") and '小组名单' not in text('.td-board'), '做完的折起来；别的课的不在这里'
    assert p.locator('.td-board img').count() == 0
    sizes('.td-board', '.td-board button, .td-board summary')
    for w in (820, 390):   # 窄屏时标签栏可以横着滑，但这一页不能把整页撑宽
        p.set_viewport_size({'width': w, 'height': 900})
        p.wait_for_timeout(100)
        no_overflow(p, '.td-board')
    p.set_viewport_size({'width': 1280, 'height': 900})
    # 没定日期的那条：在这里定日期 → 排到上面，标签上的数字不变（还是没做完）
    groups.nth(1).locator('[data-td-act="due"]').click()
    wait('#td-day')
    p.fill('#td-day', iso('manual'))
    click('#td-ok')
    p.wait_for_function("document.querySelectorAll('.td-board > .td-group')[0].querySelectorAll('.td-item').length === 3")
    assert '期末复习课改到周三' in p.locator('.td-board > .td-group').nth(0).locator('.td-item').nth(0).inner_text()
    # 在总表里勾掉 → 挪到「做完的」；这条不要了 → 收起来，能都放回来
    p.locator('.td-board > .td-group').nth(0).locator('.td-item').nth(0).locator('.td-check').click()
    p.wait_for_function("document.querySelector('#c-todo-n').textContent.trim() === '2'")
    assert p.locator('.td-done .td-item').count() == 2
    p.locator('.td-board > .td-group').nth(0).locator('[data-td-act="due"]').nth(0).click()
    wait('#td-hide')
    click('#td-hide')
    toast('收起来了')
    wait('.td-board .td-hidden')
    assert p.locator('.td-board > .td-group').nth(0).locator('.td-item').count() == 1 and '有 1 条' in text('.td-hidden')
    click('.td-hidden [data-td-act="unhide"]')
    p.wait_for_function("!document.querySelector('.td-board .td-hidden') && document.querySelectorAll('.td-board > .td-group')[0].querySelectorAll('.td-item').length === 2")
    # 听原话 + 存进日历
    with p.expect_download() as dl:
        click('.td-board [data-td-act="ics"]')
    assert dl.value.suggested_filename == '听课本-ECO1010-老师交代的事.ics'
    one = Path(dl.value.path()).read_bytes().decode('utf-8').replace('\r\n ', '')
    assert one.count('BEGIN:VEVENT') == 2 and 'Essay draft' not in one, '课程页只存这门课老师交代的事'
    p.locator('.td-board > .td-group').nth(0).locator('[data-td-act="hear"]').nth(0).click()
    p.wait_for_function("location.hash === '#session-w3' && !!document.querySelector('#s-caps .cap.flash-hit') && !document.querySelector('#s-pane-text').hidden")
    assert run("document.querySelector('#s-caps .cap.flash-hit').dataset.i") == '10'
    # 一条都没有的课：说明白这里以后会有什么
    run("location.hash='course-c2~todos'")
    wait('.td-board')
    run("DB.patch('sessions', 'acc', x => { x.brief.todos = []; delete x.todoEdits; })")
    run("location.hash='course-c2'")
    p.wait_for_function("location.hash === '#course-c2' && !!document.querySelector('#drop')")
    click('.course-tabs [data-tab="todos"]')
    p.wait_for_function("location.hash === '#course-c2~todos' && !!document.querySelector('#tab-body .empty') && document.querySelector('#tab-body .empty').textContent.includes('还没有老师交代的事')")
    assert run("document.querySelector('#c-todo-n').textContent") == '', '一条都没有：标签上不写数字'
    print('OK 课程页「交代的事」：按日期排、没定日期的单列、做完的折起来；每条带哪节课、能点回原话；能定日期 / 勾掉 / 收起 / 存进日历')

    # ---------- 8) 深色、窄屏各看一眼不出错；录音被删了有着落 ----------
    ctx2, p2, blocked2 = open_page(browser, base, width=390, height=844, scheme='dark')
    p2.on('pageerror', lambda e: errors.append(str(e)))
    start(p2, base, todo_seed(days))
    p2.evaluate("location.hash='session-w3'")
    p2.wait_for_selector('#s-brief .td-item')
    p2.locator('#s-brief .td-item').nth(0).locator('[data-td-act="due"]').click()
    p2.wait_for_selector('#td-day')
    no_overflow(p2, '#modal-box, #modal-box *')
    p2.evaluate("DB.del('sessions', 'w3')")
    p2.click('#td-ok')
    p2.wait_for_function("document.querySelector('#toast').textContent.includes('已经被删除')")
    blocked.extend(blocked2)
    ctx2.close()
    print('OK 深色 + 手机宽度下小窗不溢出；确认时录音已经被删掉：说明白，不卡住')

    finish(ctx, errors, blocked, '老师交代的事')


# ======================================================================
# 课上没跟上：上课点「没听懂」，马上在字幕下面看到刚才一两分钟的中文要点
# ======================================================================
CU_MARK = '没跟上，点了「没听懂」'
CU_LATER = '已经记下位置，下课后可以在回看页用中文重讲。'
CU_ANSWER = '在讲：折旧是把买设备的钱摊到每一年\n术语：Depreciation（折旧）；<img src=x onerror="window.__xss=1">\n要做的事：周四前读第五章\n没听清：中间有一句数字没听清'
CU_SEED = """async () => {
  await DB.put('courses', { id: 'c', name: 'MMD1010 Financial Accounting', code: 'MMD1010', color: COLORS[2], createdAt: Date.now() });
  await DB.put('notes', { id: 'nq', courseId: 'c', title: '工作台录音', markdown: '# x', createdAt: Date.now() });
  await loadCourses();
  Settings.save({ geminiKey: 'simulated', deepseekKey: '', liveEnglishOnly: true, draftMode: 'off', captionView: 'en', saveAudio: false, autoBrief: false });
  // 假麦克风、假转写连接：不收音、不连网（和 check_simultaneous.py 一样的做法）
  window.micState = async () => 'granted';
  AudioCapture.prototype.start = async function () { this.stop = () => {}; };
  LiveTranscriber.prototype.start = function () { this.stop = async () => {}; this.sendAudio = () => {}; this.unsentSec = () => 0; this.ready = () => true; };
  // 老师说了一句话（secs = 这句话占了多少秒录音）
  window.say = (text, secs = 6) => { const s = State.live; s.newSamples += 16000 * secs; s.transcriber.onInterim(text); s.transcriber.onFinal(text); };
  window.toasts = [];
  new MutationObserver(() => { const t = document.querySelector('#toast'); if (t && !t.hidden && t.textContent && toasts[toasts.length - 1] !== t.textContent) toasts.push(t.textContent); })
    .observe(document.querySelector('#toast'), { childList: true, characterData: true, subtree: true, attributes: true });
}"""
# 卡片和周围东西的位置：都在屏幕里、不盖住最新的字幕、不盖住按钮和底部导航
CU_LAYOUT = """scope => {
  const R = el => el.getBoundingClientRect(), vis = el => !!el && el.getClientRects().length > 0;
  const card = document.querySelector('#l-catchup'), caps = document.querySelector('#captions'), interim = document.querySelector('#interim');
  const c = R(card), bad = [];
  if (!vis(card)) return ['卡片没显示'];
  if (document.documentElement.scrollWidth > document.documentElement.clientWidth + 1) bad.push('页面横向溢出');
  if (c.left < -1 || c.right > innerWidth + 1 || c.top < -1 || c.bottom > innerHeight + 1) bad.push('卡片伸到屏幕外 ' + JSON.stringify(c));
  const wrap = R(document.querySelector(scope));
  if (c.left < wrap.left - 1 || c.right > wrap.right + 1 || c.bottom > wrap.bottom + 1) bad.push('卡片伸出了它所在的栏');
  if (caps.clientHeight < 80) bad.push('字幕区被挤得只剩 ' + caps.clientHeight + 'px');
  if (R(caps).bottom > c.top + 1) bad.push('卡片盖住了字幕区');
  if (vis(interim) && R(interim).bottom > c.top + 1) bad.push('卡片盖住了正在识别的那半句');
  const last = caps.lastElementChild;
  if (last && !(R(last).bottom <= R(caps).bottom + 1 && R(last).bottom > R(caps).top)) bad.push('最新一句字幕不在字幕区里（没贴到底）');
  if (!caps._live.follow) bad.push('字幕不再跟着最新一句');
  const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
  for (const sel of ['#l-stop', '#dk-stop', '#l-mark', '#dk-mark', '#l-confused', '#dk-cf', '#l-focus', '#tabbar', '#l-jump']) {
    const el = document.querySelector(sel);
    if (vis(el) && hit(R(el), c)) bad.push('卡片盖住了 ' + sel);
  }
  for (const el of card.querySelectorAll('*')) { const b = R(el); if (vis(el) && (b.left < c.left - 1 || b.right > c.right + 1)) bad.push('卡片里的字横着溢出'); }
  const head = card.querySelector('.cu-head');
  if (R(head).height < 38 || R(head).width < 120) bad.push('「收起」太小，手指点不准：' + R(head).width + 'x' + R(head).height);
  const body = card.querySelector('.cu-body');
  if (body && body.clientHeight < 40) bad.push('卡片正文被挤得只剩 ' + body.clientHeight + 'px');   // 收成细条时没有正文
  const toast = document.querySelector('#toast');
  if (vis(toast) && hit(R(toast), c)) bad.push('提示条盖住了卡片');
  return bad;
}"""


def check_catchup(browser, base):
    cu = lambda: [b for b in Fake.of('deepseek') if CU_MARK in str((b.get('messages') or [{}])[0].get('content', ''))]
    for device, w, h in (('desktop', 1280, 900), ('ipad', 820, 1180), ('phone', 390, 844)):
        errors = []
        Fake.catchup_text, Fake.catchup_delay, Fake.catchup_hang, Fake.catchup_status = CU_ANSWER, 0.01, 0, 0
        ctx = browser.new_context(service_workers='block', reduced_motion='reduce', locale='zh-CN', viewport={'width': w, 'height': h},
                                  has_touch=device != 'desktop', is_mobile=device != 'desktop',
                                  color_scheme='dark' if device == 'ipad' else 'light')
        ctx.add_init_script(INIT)
        blocked = []
        ctx.route('**/*', lambda r: r.continue_() if r.request.url.startswith(base) else (blocked.append(r.request.url), r.abort()))
        p = ctx.new_page()
        p.set_default_timeout(7000)
        p.on('pageerror', lambda e: errors.append(str(e)))
        run, wait, click = p.evaluate, p.wait_for_selector, p.click
        p.goto(base + '?device=' + device, wait_until='networkidle')
        wait('.welcome')
        run(CU_SEED)
        marks = lambda: run("State.live.record.confused.map(c => ({ t: c.t, catchup: c.catchup || '' }))")
        layout = lambda scope: run(CU_LAYOUT, scope)

        # ---------- 1) 没填 key / 设置里关了 / 断着网：和以前完全一样，只记位置 ----------
        run("location.hash='live-c'")
        wait('#l-start')
        click('#l-start')
        wait('#l-stop')
        run("window.rec = State.live; rec.transcriber.onStatus('live'); say('Ancient history sentence about the syllabus.'); rec.newSamples += 16000 * 200;")
        for i in range(12):
            run("i => say('Filler sentence number ' + i + ' about the course outline.', 3)", i)
        run("say('Depreciation spreads the cost of an asset over its useful life.'); say('Please read chapter five before Thursday.'); rec.transcriber.onInterim('so the carrying amount');")
        p.wait_for_function("document.querySelectorAll('#captions .cap').length === 15")
        assert p.is_hidden('#l-catchup'), '没点之前不出卡片'
        n0 = len(cu())
        for name, on, off in (('没填 key', "Settings.save({ deepseekKey: '' })", "Settings.save({ deepseekKey: 'test-key-not-real' })"),
                              ('设置里关了', "Settings.save({ liveCatchup: false })", "Settings.save({ liveCatchup: true })"),
                              ('断着网', "Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => false })", "Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => true })")):
            run(on)
            before = len(marks())
            click('#l-confused')
            assert len(marks()) == before + 1, name + '：位置照记'
            assert run("toasts[toasts.length - 1]").endswith('课后在录音页点「用中文重讲」'), (name, run('toasts'))
            assert p.is_hidden('#l-catchup'), name + '：不出卡片'
            run(off)
        p.wait_for_timeout(150)
        assert len(cu()) == n0, '没 key / 关掉 / 断网时不发请求'
        assert run("CatchUp.state()") is None

        # ---------- 2) 开着：出字（流式）、写完、存到这次「没听懂」上；期间转写照常 ----------
        Fake.catchup_delay = 0.2
        run("document.querySelector('#toast').hidden = true; window.nToast = toasts.length")
        click('#l-confused')
        wait('#l-catchup.cu-wait, #l-catchup.cu-write')
        assert run("toasts.length === nToast && document.querySelector('#toast').hidden"), '出了卡片就不弹提示条（提示条会盖住卡片）'
        assert '记下了' in p.inner_text('#l-catchup .cu-title') and '收起' in p.inner_text('#l-catchup .cu-head')
        assert not layout('.live-sheet'), layout('.live-sheet')
        wait('#l-catchup.cu-write')
        part = p.inner_text('#l-catchup .cu-text')
        assert part and CU_ANSWER.startswith(part[:6]) and len(part) < len(CU_ANSWER), part   # 还没写完就已经看得到前半截
        run("say('This sentence arrives while the card is still writing.', 2)")   # 旁路：出字的时候老师接着讲，字幕照常出
        p.wait_for_function("document.querySelectorAll('#captions .cap').length === 16")
        assert '实时转写中' in p.inner_text('#l-status')
        wait('#l-catchup.cu-done')
        assert p.inner_text('#l-catchup .cu-text') == CU_ANSWER
        assert run("window.__xss") is None and p.locator('#l-catchup img').count() == 0, 'AI 的字只当文字'
        assert '可能有错' in p.inner_text('#l-catchup .cu-foot') and '没听懂的地方' in p.inner_text('#l-catchup .cu-foot')
        assert len(cu()) == n0 + 1
        body = cu()[-1]
        assert body['max_tokens'] == 400 and body['thinking'] == {'type': 'disabled'} and body['stream'] is True
        user = body['messages'][1]['content']
        assert 'Depreciation spreads the cost' in user and 'Please read chapter five before Thursday.' in user and 'so the carrying amount' in user, user
        assert 'Ancient history' not in user, '90 秒以前的话不带'
        assert 'MMD1010 Financial Accounting' in user and 'test-key-not-real' not in json.dumps(body, ensure_ascii=False)
        m = marks()
        assert len(m) == 4 and m[3]['catchup'] == CU_ANSWER and not any(x['catchup'] for x in m[:3]), m
        assert not layout('.live-sheet'), layout('.live-sheet')
        # 专注字幕模式下也不挡
        click('#l-focus')
        assert p.get_attribute('#l-focus', 'aria-pressed') == 'true' and p.is_visible('#l-catchup')
        assert not layout('.live-sheet'), ('专注字幕', layout('.live-sheet'))
        click('#l-focus')
        # 卡片开着的时候老师接着讲：字幕照常滚到最新一句
        for i in range(4):
            run("i => say('Sentence after the card number ' + i + '.', 2)", i)
        p.wait_for_function("document.querySelectorAll('#captions .cap').length === 20")
        p.wait_for_timeout(120)
        assert not layout('.live-sheet'), layout('.live-sheet')
        # 存进库了（跟着录音照常的定时保存）
        until(p, "async () => { const s = await DB.get('sessions', rec.record.id); return !!s && (s.confused || []).length === 4 && s.confused[3].catchup === State.live.record.confused[3].catchup; }")

        # ---------- 3) 收起；10 秒内再点：把刚才那张亮出来，不重复请求 ----------
        caps_h = run("document.querySelector('#captions').clientHeight")
        (p.tap if device != 'desktop' else p.click)('#l-catchup .cu-head')
        # 审查 UX-4：收起不是整张拿掉，留一条细条；上课时想再看一眼，点它就展开（不用再点一次「没听懂」多记一个位置、多问一次）
        wait('#l-catchup.cu-min')
        assert p.is_visible('#l-catchup') and p.locator('#l-catchup .cu-body').count() == 0
        strip = run("(() => { const b = document.querySelector('#l-catchup').getBoundingClientRect(), h = document.querySelector('#l-catchup [data-cu-open]').getBoundingClientRect(), x = document.querySelector('#l-catchup [data-cu-gone]').getBoundingClientRect(); return { h: b.height, open: [h.width, h.height], gone: [x.width, x.height], right: b.right, vw: innerWidth }; })()")
        assert strip['h'] <= 46 and strip['open'][1] >= 38 and strip['open'][0] >= 120 and min(strip['gone']) >= 38 and strip['right'] <= strip['vw'], strip
        assert '中文要点' in p.inner_text('#l-catchup .cu-title') and p.inner_text('#l-catchup .cu-x') == '展开'
        assert not layout('.live-sheet'), ('收成细条', layout('.live-sheet'))
        assert run("document.querySelector('#captions').clientHeight") > caps_h, '收起后地方还给字幕'
        assert run("document.querySelector('#captions')._live.follow")
        (p.tap if device != 'desktop' else p.click)('#l-catchup [data-cu-open]')
        wait('#l-catchup.cu-done')
        assert p.inner_text('#l-catchup .cu-text') == CU_ANSWER and len(cu()) == n0 + 1 and len(marks()) == 4, '展开：原样回来，不发请求、不多记位置'
        assert not layout('.live-sheet'), layout('.live-sheet')
        click('#l-catchup .cu-head')
        wait('#l-catchup.cu-min')
        click('#l-confused')
        wait('#l-catchup.cu-done')
        assert p.inner_text('#l-catchup .cu-text') == CU_ANSWER and len(cu()) == n0 + 1, '刚问过：不重复花钱'
        assert marks()[4]['catchup'] == CU_ANSWER
        # 审查 R3-07：这一下没有新发请求，标题上要看得出这次也记上了（两个时间都写着）
        title = p.inner_text('#l-catchup .cu-title')
        assert '都记下了' in title and '、' in title, title
        click('#l-catchup .cu-head')
        wait('#l-catchup.cu-min')
        # 细条右边的 ×：整条关掉（下课后回看页还看得到）
        click('#l-catchup [data-cu-gone]')
        p.wait_for_function("document.querySelector('#l-catchup').hidden")

        # ---------- 4) 连点：上一个还没回来，只发一次请求，位置照记 ----------
        run("CatchUp.cfg.minGapMs = 0; say('A brand new topic starts here, the reducing balance method.', 4)")
        Fake.catchup_delay = 0.25
        for _ in range(3):
            click('#l-confused')
        wait('#l-catchup.cu-write')
        click('#l-confused')
        wait('#l-catchup.cu-done')
        p.wait_for_timeout(200)
        assert len(cu()) == n0 + 2, f'连点 4 次只该多 1 次请求：{len(cu()) - n0 - 1}'
        m = marks()
        assert len(m) == 9 and all(x['catchup'] == CU_ANSWER for x in m[5:]), m
        assert 'reducing balance method' in cu()[-1]['messages'][1]['content']
        Fake.catchup_delay = 0.01

        # ---------- 5) 15 秒没结果（这里把等待调成 0.6 秒）：停下，卡片退回，录音不受影响 ----------
        assert run("CatchUp.cfg.firstMs") == 15000
        Fake.catchup_hang = 3
        run("CatchUp.cfg.firstMs = 600; say('Another new sentence before the network stalls.', 4)")
        click('#l-confused')
        wait('#l-catchup.cu-wait')
        assert '正在看老师刚才' in p.inner_text('#l-catchup')
        wait('#l-catchup.cu-fallback')
        assert p.inner_text('#l-catchup .cu-msg') == '等了 1 秒还没有结果（网络可能有点慢）。' + CU_LATER
        assert not p.locator('#l-catchup .spin').count(), '不能卡在「正在看」'
        assert not layout('.live-sheet'), layout('.live-sheet')
        m = marks()
        assert len(m) == 10 and not m[9]['catchup'], m
        n_caps = run("document.querySelectorAll('#captions .cap').length")
        run("say('The lecture simply goes on after the timeout.', 3)")
        p.wait_for_function("n => document.querySelectorAll('#captions .cap').length === n + 1", arg=n_caps)
        assert '实时转写中' in p.inner_text('#l-status') and p.is_hidden('#l-err')
        Fake.catchup_hang = 0
        run("CatchUp.cfg.firstMs = 15000")
        # 接口报错：说中文、有下一步
        Fake.catchup_status = 401
        run("say('One more sentence before the key is rejected.', 3)")
        click('#l-confused')
        p.wait_for_function("document.querySelector('#l-catchup.cu-fallback .cu-msg') && document.querySelector('#l-catchup .cu-msg').textContent.includes('key')")
        assert p.inner_text('#l-catchup .cu-msg') == 'DeepSeek 不认现在这个 key，下课后去「设置」检查一下。' + CU_LATER
        Fake.catchup_status = 0
        # 切到别的页面再回来：卡片还在
        run("location.hash='home'")
        p.wait_for_function("!document.querySelector('#l-catchup')")
        run("location.hash='live-c'")
        wait('#l-catchup.cu-fallback')
        assert p.is_visible('#l-catchup') and 'key' in p.inner_text('#l-catchup .cu-msg')

        # ---------- 6) 停止录音：回看页的「没听懂」清单里直接看得到，原来的「用中文重讲」还在 ----------
        rid = run("rec.record.id")
        click('#l-stop')
        p.wait_for_function("id => location.hash === '#session-' + id && !!document.querySelector('.confused-box')", arg=rid)
        click('#s-tab-marks')   # 「没听懂」清单在「标记」里
        assert run("State.live") is None
        quick = p.locator('.confused-box .cf-quick')
        assert quick.count() == 6, quick.count()
        assert quick.nth(0).inner_text().strip() == '课上看到的中文要点\n' + CU_ANSWER, quick.nth(0).inner_text()
        assert run("window.__xss") is None and p.locator('.confused-box img').count() == 0
        rows = p.locator('.confused-box .cf')
        assert rows.count() == 11 and p.locator('.confused-box [data-cf-ex]').count() == 11, '每一处都还能「用中文重讲」'
        assert rows.nth(0).locator('.cf-quick').count() == 0 and 'primary' in rows.nth(0).locator('[data-cf-ex]').get_attribute('class')
        assert rows.nth(3).locator('.cf-quick').count() == 1 and 'primary' not in rows.nth(3).locator('[data-cf-ex]').get_attribute('class'), '已经有中文要点的，不再催着花钱重讲'
        no_overflow(p, '.confused-box, .confused-box *')
        saved = run("id => DB.get('sessions', id)", rid)
        assert [bool(c.get('catchup')) for c in saved['confused']] == [False, False, False, True, True, True, True, True, True, False, False], saved['confused']
        assert all(c['near'] and isinstance(c['t'], (int, float)) for c in saved['confused']), '原来记的位置和附近原文照旧'
        # 课后「用中文重讲」照旧可用，和课上那段并排留着
        rows.nth(3).locator('[data-cf-ex]').click()
        until(p, "async id => { const s = await DB.get('sessions', id); return !!s.confused[3].explain; }", arg=rid)
        saved = run("id => DB.get('sessions', id)", rid)
        assert saved['confused'][3]['explain'] == '这是本地假接口的回答。' and saved['confused'][3]['catchup'] == CU_ANSWER
        # 接着录再停：这段中文还在
        run("""async id => {
          const s = await DB.get('sessions', id);
          const l = new LiveSession({ resume: s }); await l.start();
          l.newSamples += 16000 * 5; l.transcriber.onFinal('Resumed sentence.'); l.confused();
          await l.stop();
        }""", rid)
        saved = run("id => DB.get('sessions', id)", rid)
        assert len(saved['confused']) == 12 and saved['confused'][3]['catchup'] == CU_ANSWER and saved['confused'][8]['catchup'] == CU_ANSWER, '接着录以后中文要点还在'
        # 用量页：单独一项「课上没跟上」
        run("location.hash='settings~usage'")
        wait('#cs-m')
        assert '课上没跟上' in p.inner_text('#costs') and '2 次' in p.inner_text('#costs'), p.inner_text('#costs')
        # 设置里的开关：默认开，文案如实，关得掉
        run("location.hash='settings~ai'")
        wait('#s-catchup')
        assert p.is_checked('#s-catchup')
        label = run("document.querySelector('#s-catchup').closest('label').textContent")
        assert all(x in label for x in ('没听懂', 'DeepSeek', '不到 1 分钱', '课堂翻译不用 DeepSeek', '只记位置')), label
        no_overflow(p, '#s-catchup, label.switch')
        run("document.querySelector('#s-catchup').click()")
        assert run("Settings.load().liveCatchup") is False
        run("document.querySelector('#s-catchup').click()")
        assert run("Settings.load().liveCatchup") is True

        # ---------- 7) 笔记工作台里录音：同样可用 ----------
        run("CatchUp.cfg.minGapMs = 10000; location.hash='desk-nq'")
        wait('#dk-rtabs [data-r="live"]', state='attached')
        if not p.is_visible('#dk-rtabs [data-r="live"]'):   # 手机上右栏默认收着，先点开
            click('.dk-toggles [data-col="right"]')
        click('#dk-rtabs [data-r="live"]')
        wait('#dk-start')
        click('#dk-start')
        p.wait_for_function("State.live && State.live.noteId === 'nq'")
        wait('#dk-stop')
        run("window.rec = State.live; rec.transcriber.onStatus('live');")
        for i in range(10):
            run("i => say('Desk filler sentence number ' + i + ' goes here.', 3)", i)
        run("say('Goodwill is tested for impairment every year.', 4)")
        p.wait_for_function("document.querySelectorAll('#captions .cap').length === 11")
        assert p.is_hidden('#l-catchup')
        n1 = len(cu())
        run("document.querySelector('#toast').hidden = true; window.nToast = toasts.length")
        click('#dk-cf')
        wait('#l-catchup.cu-done')
        assert run("toasts.length === nToast && document.querySelector('#toast').hidden")
        assert p.inner_text('#l-catchup .cu-text') == CU_ANSWER and len(cu()) == n1 + 1
        assert 'Goodwill is tested for impairment' in cu()[-1]['messages'][1]['content']
        assert not layout('#dk-right'), layout('#dk-right')
        assert marks()[0]['catchup'] == CU_ANSWER
        # 审查 UX-5：工作台右栏里卡片原来最高 200px，四行要点只露一半。现在放高；真放不下时底边淡掉，看得出下面还有
        room = run("(() => { const c = document.querySelector('#l-catchup'), b = c.querySelector('.cu-body'); return { max: parseFloat(getComputedStyle(c).maxHeight), vh: innerHeight, cut: b.scrollHeight - b.clientHeight > 6, more: c.classList.contains('cu-more'), font: parseFloat(getComputedStyle(b).fontSize) }; })()")
        assert room['max'] >= min(320, room['vh'] * .45) - 1 and room['font'] >= 14, room
        assert room['cut'] == room['more'], f'字没露全时要有「下面还有」的淡出，露全了就不要：{room}'
        # 没填 key：工作台里也和以前一样
        run("Settings.save({ deepseekKey: '' })")
        click('#l-catchup .cu-head')
        wait('#l-catchup.cu-min')
        assert not layout('#dk-right'), ('收成细条', layout('#dk-right'))
        click('#l-catchup [data-cu-gone]')
        p.wait_for_function("document.querySelector('#l-catchup').hidden")
        click('#dk-cf')
        assert run("toasts[toasts.length - 1]").endswith('课后用中文重讲') and p.is_hidden('#l-catchup') and len(cu()) == n1 + 1
        run("Settings.save({ deepseekKey: 'test-key-not-real' })")
        did = run("rec.record.id")
        click('#dk-stop')
        p.wait_for_function("State.live === null")
        saved = run("id => DB.get('sessions', id)", did)
        assert [bool(c.get('catchup')) for c in saved['confused']] == [True, False], saved['confused']

        # ---------- 8) 点完「没听懂」马上停止录音：回答到的时候人已经在回看页，那一行里照样出现这段中文 ----------
        run("location.hash='live-c'")
        wait('#l-start')
        click('#l-start')
        wait('#l-stop')
        run("window.rec = State.live; rec.transcriber.onStatus('live'); say('Inventory is measured at the lower of cost and net realisable value.', 5)")
        p.wait_for_function("document.querySelectorAll('#captions .cap').length === 1")
        Fake.catchup_hang = 1.2
        click('#l-confused')
        wait('#l-catchup.cu-wait')
        rid = run("rec.record.id")
        click('#l-stop')
        p.wait_for_function("id => location.hash === '#session-' + id && !!document.querySelector('.confused-box')", arg=rid)
        click('#s-tab-marks')   # 「没听懂」清单在「标记」里
        assert p.locator('.confused-box .cf-quick').count() == 0, '回答还没到'
        wait('.confused-box [data-cf="0"] .cf-quick')
        assert p.inner_text('.confused-box [data-cf="0"] .cf-quick').strip() == '课上看到的中文要点\n' + CU_ANSWER
        assert run("window.__xss") is None and p.locator('.confused-box img').count() == 0
        assert run("id => DB.get('sessions', id)", rid)['confused'][0]['catchup'] == CU_ANSWER
        Fake.catchup_hang = 0
        print(f'OK 课上没跟上 · {device} {w}x{h}：出字、收起、超时退回、连点不重复请求、关掉 / 没 key / 断网不发请求、工作台同样可用、回看页看得到')
        finish(ctx, errors, blocked, f'课上没跟上（{device}）')


# 每个功能一段，按顺序跑
CHECKS = [check_learnfix, check_recall, check_recall_cites, check_todos, check_catchup]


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
