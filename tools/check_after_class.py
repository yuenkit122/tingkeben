"""2.8.0「课后」这一套的端到端检查：课后速览、问这段录音、课后翻译成中文、用录音补转断网空档。

和 check_app.py 一样：无头 Chromium、全新的临时上下文、本地起一个只听 127.0.0.1 的服务器，
所有发往外网的请求一律拦掉（另外断言没有任何请求真的发向 AI 服务）。数据全是假的，key 是占位字符串。

假的 AI 接口就开在这个本地服务器上（/__fake/…），页面里的 fetch 在最前面被改写过去。
不直接用 page.route 伪造响应，是因为 route 只能一次把整段响应交出去，测不出「回答一个字一个字出来时
页面上有没有露出半截 <追问> 标签」；本地服务器可以真的一小块一小块往外吐。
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

BRIEF = {
    'tldr': '这节课讲了机会成本 (opportunity cost) 和沉没成本 (sunk cost)，最该记住的是做决定只看以后的成本。',
    'chapters': [
        {'t': '0:00', 'title': '回顾上节课的需求曲线', 'gist': '复习价格和需求量的关系'},
        {'t': '2:30', 'title': '机会成本是什么', 'gist': '放弃的最好选择的价值'},
        {'t': '5:15', 'title': '沉没成本为什么不该算', 'gist': '已经花掉的钱不影响以后的决定'},
        {'t': '7:30', 'title': '课堂练习和作业安排', 'gist': '做第 3 章练习'},
    ],
    'points': [
        {'t': '2:30', 'text': '机会成本不是花掉的钱，而是放弃的最好选择'},
        {'t': '5:15', 'text': '沉没成本已经收不回来，做决定时不要算进去'},
        {'t': '7:45', 'text': '考试常考：给一个情景，判断哪些成本相关'},
    ],
    'todos': [
        {'t': '8:00', 'kind': '作业', 'text': 'next Friday 前交第 3 章练习'},
        {'kind': '考试', 'text': '期中考范围是第 1–4 章'},
    ],
    'terms': [
        {'en': 'opportunity cost', 'zh': '机会成本', 'note': '放弃的最好选择的价值'},
        {'en': 'sunk cost', 'zh': '沉没成本', 'note': '已经花掉、收不回来的钱'},
        {'en': 'marginal analysis', 'zh': '边际分析', 'note': '只比较多做一点的好处和代价'},
    ],
    'questions': ['机会成本和沉没成本怎么区分？', '第 3 章练习要注意什么？', '期中考会怎么考机会成本？'],
}
ANSWER = '老师在（录音 0:30）先讲了机会成本的定义，后面 [1:15] 举了选课的例子。\n\n<追问>机会成本怎么算？｜它和沉没成本有什么区别？</追问>'


class Fake:
    """假 AI 接口的开关和收到的请求（测试线程和服务器线程共用）。"""
    log = []            # [{ kind: 'brief' | 'chat' | 'translate' | 'audio', body }]
    brief = 'ok'        # 'ok' | 'fail'（回 500）| 'drop'（一个字节都不回就把连接关掉：页面那边是没有状态码的连接失败）
    audio = 'ok'        # 'ok' | 'fail'
    chat = 'ok'         # 'ok' | 'hang'（连接开着但一个字都不出，直到改回 'ok' 或 20 秒）
    brief_delay = 0.35
    tr_delay = 0.12
    audio_delay = 0
    chunk_delay = 0.012

    @classmethod
    def of(cls, kind):
        return [x['body'] for x in cls.log if x['kind'] == kind]


def until(p, js, timeout=7.0):
    """等到 js 的结果为真。js 可以是 async 函数：p.evaluate 会等它的结果。
    （wait_for_function 不等 async 谓词——Promise 对象本身就是真值，立刻通过，等于没等、也没验。）"""
    end = time.time() + timeout
    while True:
        if p.evaluate(js):
            return
        if time.time() > end:
            raise AssertionError('等不到：' + js)
        time.sleep(0.05)


def tiny(text):
    """切成 1 / 2 / 3 个字一块：四个字的 <追问> 一定会被从中间切开。"""
    out, i, k = [], 0, 0
    while i < len(text):
        n = (1, 2, 3)[k % 3]
        out.append(text[i:i + n])
        i += n
        k += 1
    return out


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

    def deepseek(self, body):
        kind = 'brief' if body.get('response_format') else 'chat'
        Fake.log.append({'kind': kind, 'body': body})
        if kind == 'brief':
            time.sleep(Fake.brief_delay)
            if Fake.brief == 'fail':
                return self.reply(500, {'error': {'message': 'fake brief failure'}})
            if Fake.brief == 'drop':
                self.close_connection = True
                return
            text = json.dumps(BRIEF, ensure_ascii=False)
            parts = [text[i:i + 60] for i in range(0, len(text), 60)]
        else:
            if Fake.chat == 'hang':
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
                self.end_headers()
                self.wfile.flush()
                for _ in range(200):
                    if Fake.chat != 'hang':
                        break
                    time.sleep(0.1)
                return
            parts = tiny(ANSWER)
        events = [{'choices': [{'delta': {'content': p}}]} for p in parts]
        events.append({'choices': [{'delta': {}, 'finish_reason': 'stop'}], 'usage': {'prompt_tokens': 1000, 'completion_tokens': 80, 'total_tokens': 1080, 'prompt_cache_hit_tokens': 900, 'prompt_cache_miss_tokens': 100}})
        events.append('[DONE]')
        self.sse(events, Fake.chunk_delay)

    def gemini(self, body):
        parts = body.get('contents', [{}])[0].get('parts', [])
        if ':streamGenerateContent' in self.path:      # 翻译模型池
            Fake.log.append({'kind': 'translate', 'body': body})
            time.sleep(Fake.tr_delay)
            seg = parts[0]['text'].split('【当前片段】')[-1].split('输出格式')[0]
            lines = []
            for m in re.finditer(r'<(s\d+)> (.*)', seg):
                nums = ' '.join(re.findall(r'\d+', m.group(2)))   # 原文里的数字必须原样留在译文里，不然会被当成翻错
                lines.append(f'<{m.group(1)}> ' + (f'第 {nums} 点讲机会成本和供给' if nums else '这是补上的那句话的中文'))
            text = '\n'.join(lines) + '\n###\n{"items":[],"terms":[]}'
            half = len(text) // 2
            return self.sse([{'candidates': [{'content': {'parts': [{'text': t}]}}]} for t in (text[:half], text[half:])], 0.01)
        # generateContent：用录音补转
        seen = json.loads(json.dumps(body))
        for p in seen.get('contents', [{}])[0].get('parts', []):
            if 'inlineData' in p:
                p['inlineData']['data'] = len(p['inlineData']['data'])   # 只记长度，不留十几兆的 base64
        Fake.log.append({'kind': 'audio', 'body': seen})
        if Fake.audio_delay:
            time.sleep(Fake.audio_delay)
        if Fake.audio == 'fail':
            return self.reply(500, {'error': {'message': 'fake audio failure'}})
        items = [
            {'s': '00:06', 'text': 'So the first recovered sentence is about sunk cost.'},
            {'s': '00:14', 'text': 'And the second recovered sentence gives an example.'},
            {'s': '09:59', 'text': 'This timestamp is outside the clip and must be dropped.'},
        ]
        self.reply(200, {'candidates': [{'content': {'parts': [{'text': json.dumps({'items': items})}]}}], 'usageMetadata': {'totalTokenCount': 321}})


# 页面里最先执行：把发往 AI 服务的请求改到本地假接口；剪贴板和播放器换成能检查的假货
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
  window.players = [];
  const Native = window.Audio;
  window.Audio = function (url) { const a = new Native(url); a.muted = true; window.players.push(a); return a; };
})();"""

SEED = """async () => {
  const t = new Date(2026, 11, 16, 10, 5).getTime();
  Settings.save({ deepseekKey: 'test-key-not-real', geminiKey: 'test-key-not-real', translateGap: 40 });
  await DB.put('courses', { id: 'c', name: 'ECO1010 Microeconomics', code: 'ECO1010', createdAt: t, glossary: ['Sunk Cost', 'GST'] });
  // 录音 A：40 句只有英文的转写（done、没有中文）+ 1 句断网空档，2 个标记、1 个没听懂，本机存着整段录音
  const segs = [];
  for (let i = 0; i <= 40; i++) {
    if (i === 20) { segs.push({ id: 'g_gap', t: 300, gap: true, gapSecs: 20, status: 'done', en: '[About 20 秒 here were not transcribed because the network was down. Check the local recording.]', zh: '（这里大约 20 秒因为断网没有转写出文字，请回听本机录音）' }); continue; }
    segs.push({ id: 'a' + i, t: i * 15, en: 'Point ' + i + ' about opportunity cost and supply.', zh: '', status: 'done' });
  }
  segs[10].starred = true; segs[30].starred = true; segs[15].confused = true;
  await DB.put('sessions', { id: 'A', title: 'Week 3 Lecture', courseId: 'c', startedAt: t, duration: 615, hasAudio: true, segments: segs, glossary: {},
    highlights: [{ t: 150, near: segs[10].en }, { t: 450, near: segs[30].en }], confused: [{ t: 225, near: segs[15].en }] });
  for (let k = 0; k < 11; k++) await DB.put('audio', { id: 'A_' + String(k).padStart(4, '0'), sessionId: 'A', idx: k, blob: new Blob([new Int16Array(16000 * (k < 10 ? 60 : 15))]) });
  // 录音 B：老数据——没有 brief / chat / gapSecs，带老的「按话题分段」和中文翻译，没存录音
  const old = Array.from({ length: 16 }, (_, i) => ({ id: 'b' + i, t: i * 15, en: 'Old sentence ' + i + ' about demand.', zh: '第 ' + i + ' 句讲需求', status: 'done', by: 'Gemini' }));
  old[8] = { id: 'b8', t: 120, gap: true, status: 'done', en: '[About 2 分钟 here were not transcribed because the network was down. Check the local recording.]', zh: '（这里大约 2 分钟因为断网没有转写出文字，请回听本机录音）' };
  await DB.put('sessions', { id: 'B', title: 'Week 1 Lecture', courseId: 'c', startedAt: t - 14 * 86400000, duration: 240, hasAudio: false, segments: old, highlights: [], confused: [], glossary: { demand: '需求' },
    topics: [{ t: 0, title: '课程介绍' }, { t: 60, title: '需求曲线' }] });
  await DB.put('notes', { id: 'n', courseId: 'c', title: '第一周笔记', markdown: '# 需求\\n\\n需求曲线向右下倾斜。', createdAt: t });
  await linkSession(await DB.get('notes', 'n'), 'B');
  await loadCourses(); await route();
}"""

# 盯着聊天记录：回答一个字一个字出来的过程中，任何一刻都不能露出尖括号或「追问」两个字
WATCH = """() => {
  window.__leak = []; window.__busyLens = new Set();
  const log = document.querySelector('#drawer #chat-log');
  const look = () => {
    const text = [...log.querySelectorAll('.msg.assistant, .msg-next')].map(x => x.textContent).join('\\n');
    if (/[<＜>＞]|追问/.test(text)) window.__leak.push(text.slice(-80));
    const b = log.querySelector('.msg.busy'); if (b) window.__busyLens.add(b.textContent.length);
  };
  window.__watch && window.__watch.disconnect();
  window.__watch = new MutationObserver(look);
  window.__watch.observe(log, { childList: true, subtree: true, characterData: true });
}"""


def open_page(browser, base, width=1280, height=900, scheme='light'):
    ctx = browser.new_context(service_workers='block', reduced_motion='reduce', locale='zh-CN', color_scheme=scheme, viewport={'width': width, 'height': height})
    ctx.add_init_script(INIT)
    blocked = []
    ctx.route('**/*', lambda r: r.continue_() if r.request.url.startswith(base) else (blocked.append(r.request.url), r.abort()))
    page = ctx.new_page()
    page.set_default_timeout(7000)
    return ctx, page, blocked


def seed(page, base):
    page.goto(base, wait_until='networkidle')
    page.wait_for_selector('.welcome')
    page.evaluate(SEED)


def answered(page, n):
    """等到聊天记录里有 n 条消息、而且没有正在写的。"""
    page.wait_for_function("n => document.querySelectorAll('#drawer #chat-log .msg').length === n && !document.querySelector('#drawer .msg.busy')", arg=n)


def tab_on(p):
    """回看页现在停在哪个标签：按钮状态和真正露出来的那一块要一致。"""
    k = p.evaluate("document.querySelector('#s-tabs').dataset.tab")
    assert p.locator('#s-tabs [aria-selected="true"]').get_attribute('data-stab') == k
    assert [x for x in ('brief', 'text', 'marks') if p.evaluate("k => !document.querySelector('#s-pane-' + k).hidden", x)] == [k]
    return k


def check(browser, base):
    errors = []
    ctx, p, blocked = open_page(browser, base)
    p.on('pageerror', lambda e: errors.append(str(e)))
    run, wait, click = p.evaluate, p.wait_for_selector, p.click
    text = lambda sel: p.inner_text(sel).strip()
    seed(p, base)

    # ---------- a) 课后速览 ----------
    run("location.hash='session-A'")
    wait('#s-caps .cap')
    assert tab_on(p) == 'text', '还没有速览时直接打开转写'
    click('#s-tab-brief')
    wait('#s-brief .brief-empty')
    assert p.is_visible('#bf-go') and '整理速览' == text('#bf-go')
    assert p.locator('#s-caps .chapter-head').count() == 0 and p.locator('#s-caps .cap').count() == 41
    click('#bf-go')
    wait('#s-brief .brief-busy')
    assert p.locator('#bf-go').count() == 0, '整理中不能再点一次'
    wait('#s-brief .brief-tldr')
    assert '机会成本' in text('.brief-tldr')
    assert p.locator('.brief-chapters li').count() == 4 and p.locator('.brief-points li').count() == 3
    assert p.locator('.brief-todos li').count() == 2 and p.locator('.brief-terms .chip').count() == 3 and p.locator('.brief-ask .brief-q').count() == 3
    assert [x.strip() for x in p.locator('.brief-todos .brief-kind').all_inner_texts()] == ['作业', '考试']
    heads = p.locator('#s-caps .chapter-head')
    assert heads.count() == 4 and '机会成本是什么' in heads.nth(1).inner_text() and '2:30' in heads.nth(1).inner_text()
    assert run("document.querySelector('#s-caps .chapter-head[data-ch=\"2\"]').nextElementSibling.dataset.i") == '21', '章节小标题插在那一章第一句前面'
    assert p.locator('#s-caps .cap').count() == 41 and run("[...document.querySelectorAll('#s-caps .cap')].every((r, i) => Number(r.dataset.i) === i)"), '小标题不能打乱句子的下标'
    assert p.locator('#s-topicbar').count() == 0, '有速览时不再显示老的话题横条'
    req = Fake.of('brief')[0]
    user = req['messages'][1]['content']
    assert req['response_format'] == {'type': 'json_object'} and '课后速览' in req['messages'][0]['content']
    assert '课程：ECO1010 Microeconomics' in user and '录音日期：2026-12-16（星期三）' in user and '[9:45] Point 39 about' in user
    assert '【学生标记重点】' in user and '【学生没听懂】' in user and '（这里有一段因为断网没有转写）' in user and '截止时间照抄老师原话' in user
    saved = run("DB.get('sessions','A')")
    assert saved['brief']['v'] == 1 and saved['brief']['chapters'][2]['t'] == 315 and saved['brief']['segs'] == 40
    assert saved['topics'] == [{'t': c['t'], 'title': c['title']} for c in saved['brief']['chapters']]
    assert len(saved['segments']) == 41 and saved['highlights'][0]['t'] == 150, '只加速览，别的字段不动'
    # 点章节时间：跳到那一句，并从那里播放
    click('.brief-chapters li:nth-child(3) .tref')
    wait('#s-caps .cap[data-i="21"].flash-hit')
    assert tab_on(p) == 'text', '点速览里的时间自动切到转写'
    p.wait_for_function("window.players[0] && !players[0].paused && players[0].currentTime >= 313 && players[0].currentTime < 330")
    click('#p-play')
    click('#s-tab-brief')
    # 交代的事：复制成带课程名和日期的纯文字
    click('#bf-copy-todos')
    p.wait_for_function("window.__clip.length === 1")
    clip = run("window.__clip[0]")
    assert clip.startswith('ECO1010 Microeconomics · Week 3 Lecture · 2026-12-16（星期三）的课\n老师交代的事：\n- 【作业】next Friday 前交第 3 章练习（录音 8:00）\n- 【考试】期中考范围是第 1–4 章'), clip
    # 术语「加进这门课的专业词」：只加没有的，原来的不动
    click('#bf-terms-save')
    until(p, "async () => ((await DB.get('courses','c')).glossary || []).length === 4")
    assert run("DB.get('courses','c')")['glossary'] == ['Sunk Cost', 'GST', 'opportunity cost', 'marginal analysis']
    # 提示要说实话：默认的「整理听写 + 仅听写」上课时用不到专业词
    said = p.inner_text('#toast')
    assert '加了 2 个' in said and '逐字听写' in said and '用不上' in said and '转写和翻译会参考它们' not in said, said
    click('#bf-terms-save')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('已经都在')")
    assert len(run("DB.get('courses','c')")['glossary']) == 4
    # 刷新后速览还在
    p.reload(wait_until='networkidle')
    wait('#s-brief .brief-tldr')
    assert p.locator('#s-caps .chapter-head').count() == 4 and p.locator('.brief-chapters li').count() == 4
    # 重新整理失败：旧速览还在，并说明原因
    Fake.brief = 'fail'
    click('#bf-redo')
    wait('#s-brief .brief-busy')
    assert p.is_disabled('#bf-redo') and p.is_visible('.brief-tldr'), '重新整理时旧速览不清空'
    wait('#s-brief .brief-error')
    assert '没整理成' in text('.brief-error') and '500' in text('.brief-error') and p.is_visible('.brief-tldr')
    assert p.locator('.brief-chapters li').count() == 4 and not p.is_disabled('#bf-redo')
    assert run("DB.get('sessions','A')")['brief']['at'] == saved['brief']['at'], '失败不写库'
    Fake.brief = 'ok'
    # 收起 / 展开记得住
    click('#bf-fold')
    wait('#s-brief.folded')
    assert text('#bf-fold') == '展开' and p.is_hidden('.brief-grid') and p.is_visible('.brief-tldr')
    p.reload(wait_until='networkidle')
    wait('#s-brief.folded')
    click('#bf-fold')
    p.wait_for_function("!document.querySelector('#s-brief').classList.contains('folded')")
    assert p.is_visible('.brief-grid') and run("localStorage.getItem('tingkeben.briefFold')") == '0'
    print('OK 课后速览：空状态 → 整理中 → 卡片和章节小标题；点时间跳转并播放；复制交代的事；术语记到本课；刷新还在；重整失败保留旧的；收起记得住')

    # ---------- b) 问这段录音 ----------
    click('#s-ask')
    wait('#drawer.open #chat-log')
    assert text('#drawer .drawer-head b') == '问这段录音' and run("document.body.classList.contains('drawer-side')")
    assert '这节课想问什么' in text('#drawer .chat-empty') and '看老师的原话' in text('#drawer .chat-scope')
    p.wait_for_function("/会读：全部转写 40 句、速览/.test(document.querySelector('#drawer .chat-scope').textContent)")
    quick = [x.strip() for x in p.locator('#drawer #chat-quick button').all_inner_texts()]
    assert quick == ['这节课讲了什么？', '老师强调了哪些重点？', '有没有布置作业或提到考试？', '把我标了没听懂的 1 处再讲一遍', '考考我'], quick
    assert p.locator('#drawer #chat-win').count() == 0, '问录音时不显示「重点看最近」'
    assert run("['#s-caps', '#s-brief', '#player'].every(q => document.querySelector(q).getBoundingClientRect().right <= document.querySelector('#drawer').getBoundingClientRect().left + 1)"), '宽屏时正文给抽屉让位'
    run(WATCH)
    p.fill('#drawer #chat-text', '机会成本是什么意思')
    click('#drawer #chat-send')
    answered(p, 2)
    assert run("window.__leak") == [], '流式过程中露出了标签：' + str(run("window.__leak"))
    assert run("window.__busyLens.size") >= 5, '回答应该是一小块一小块显示出来的'
    body = p.locator('#drawer .msg.assistant .msg-body').last
    assert '<' not in body.inner_text() and '追问' not in body.inner_text()
    trefs = p.locator('#drawer .msg.assistant .tref')
    assert [x.strip() for x in trefs.all_inner_texts()] == ['0:30', '1:15']
    trefs.first.click()
    hear = '#drawer .quote-pop [data-hear]'
    wait(hear)
    assert 'Point 2 about opportunity cost' in text('#drawer .quote-pop') and text(hear) == '从这里听' and tab_on(p) == 'brief', '点时间先看这一句原话，不马上跳走'
    click(hear)
    wait('#s-caps .cap[data-i="2"].flash-hit')
    assert tab_on(p) == 'text', '点问答抽屉里的时间自动切到转写'
    p.wait_for_function("players.some(a => !a.paused && a.currentTime >= 28 && a.currentTime < 45)")
    click('#p-play')
    assert p.is_visible('#drawer.open'), '宽屏点时间不关抽屉'
    nexts = p.locator('#drawer .msg-next [data-next]')
    assert [x.strip() for x in nexts.all_inner_texts()] == ['机会成本怎么算？', '它和沉没成本有什么区别？']
    assert [x.strip() for x in p.locator('#drawer .msg.assistant .msg-acts button').all_inner_texts()] == ['复制', '重新回答', '出处 2']
    nexts.first.click()
    answered(p, 4)
    assert run("window.__leak") == []
    assert [x.strip() for x in p.locator('#drawer .msg.user').all_inner_texts()][1].startswith('机会成本怎么算？')
    assert p.locator('#drawer .msg-next').count() == 1, '追问只跟在最后一条回答下面'
    chats = Fake.of('chat')
    assert len(chats) == 2
    system = chats[0]['messages'][0]['content']
    a, b_ = system.index('## 这节课的速览'), system.index('## 课堂录音转写')
    assert a < b_ and 'Point 39 about opportunity cost' in system and '<追问>' in system
    assert chats[1]['messages'][0]['content'] == system, '同一段录音连着问，材料那一大段要逐字不变（DeepSeek 才能命中缓存）'
    hist = chats[1]['messages'][1:]
    assert [m['role'] for m in hist] == ['user', 'assistant', 'user'] and '追问' not in hist[1]['content'] and '<' not in hist[1]['content']
    rec = run("DB.get('sessions','A')")
    assert len(rec['chat']) == 4 and rec['chat'][1]['next'] == ['机会成本怎么算？', '它和沉没成本有什么区别？'] and '追问' not in rec['chat'][1]['content']
    assert rec['brief']['tldr'] and len(rec['segments']) == 41, '存聊天记录不能盖掉别的字段'
    # 复制 / 重新回答
    run("window.__clip = []")
    p.locator('#drawer .msg.assistant .msg-acts [data-act="copy"]').last.click()
    p.wait_for_function("window.__clip.length === 1")
    assert run("window.__clip[0]") == '老师在（录音 0:30）先讲了机会成本的定义，后面 [1:15] 举了选课的例子。'
    click('#drawer .msg-acts [data-act="redo"]')
    p.wait_for_function("document.querySelector('#drawer .msg.busy')")
    answered(p, 4)
    assert len(Fake.of('chat')) == 3 and len(run("DB.get('sessions','A')")['chat']) == 4, '重新回答不多插一条用户消息'
    # 刷新后聊天记录还在
    p.reload(wait_until='networkidle')
    wait('#s-brief .brief-tldr')
    assert not run("document.body.classList.contains('drawer-side')")
    click('#s-ask')
    wait('#drawer.open #chat-log')
    answered(p, 4)
    assert p.locator('#drawer .msg.assistant .tref').count() == 4
    click('#dr-x')
    p.wait_for_function("document.querySelector('#drawer').hidden && !document.body.classList.contains('drawer-side')")
    # 从速览卡片点「接着问」：抽屉关着时打开并直接发问；开着时在现有聊天里接着问
    p.locator('.brief-ask .brief-q').first.click()
    wait('#drawer.open #chat-log')
    answered(p, 6)
    assert p.locator('#drawer .msg.user').last.inner_text().strip().startswith('机会成本和沉没成本怎么区分？')
    p.locator('.brief-ask .brief-q').nth(1).click()
    answered(p, 8)
    assert p.locator('#drawer .msg.user').last.inner_text().strip().startswith('第 3 章练习要注意什么？')
    assert len(run("DB.get('sessions','A')")['chat']) == 8 and len(Fake.of('chat')) == 5
    # 窄屏：点时间后抽屉自己收起来，露出跳到的那一句
    p.set_viewport_size({'width': 820, 'height': 900})
    p.locator('#drawer .msg.assistant .tref').last.click()
    click('#drawer .quote-pop [data-hear]')
    p.wait_for_function("document.querySelector('#drawer').hidden")
    wait('#s-caps .cap[data-i="5"].flash-hit')
    run("players.forEach(a => a.pause())")
    # 抽屉自动收起后留一个「回到问答」：不用滚回页面最上面再点一次
    assert p.is_visible('#s-askback') and text('#s-askback') == '💬 回到问答'
    click('#s-askback')
    wait('#drawer.open #chat-log')
    assert p.locator('#s-askback').count() == 0 and p.locator('#drawer #chat-log .msg').count() == 8
    # Esc 关抽屉（自己关的不留「回到问答」）
    p.keyboard.press('Escape')
    p.wait_for_function("document.querySelector('#drawer').hidden")
    assert p.locator('#s-askback').count() == 0
    p.set_viewport_size({'width': 1280, 'height': 900})
    print('OK 问这段录音：流式回答全程不露标签、时间可点可跳、追问可点、落库、刷新还在、复制 / 重新回答、从速览接着问')

    # ---------- c) 翻译成中文 ----------
    assert text('#s-fix') == '翻译成中文' and p.is_visible('#s-fix')
    click('#s-fix')
    wait('#tr-go')
    assert '40 句' in text('#modal-box') and '免费的翻译服务' in text('#modal-box')
    Fake.tr_delay = 0.5   # 翻慢一点：下面要在翻到一半时看进度、试连点、再点停止
    click('#tr-go')
    p.wait_for_function("document.querySelector('#s-fix').textContent === '停止翻译'")
    p.wait_for_function("document.querySelector('#s-caps .cap[data-i=\"0\"] .zh')?.textContent.includes('第 0 点')")
    # 句数进度就显示在这一页（转写上方），这一页不再出左下角托盘（托盘会盖住播放键）
    p.wait_for_function("/已翻 \\d+ \\/ 40 句/.test(document.querySelector('[data-job-slot=\"tr:A\"]')?.textContent || '')")
    assert not run("[...document.querySelectorAll('.job-tray .prog')].some(x => x.dataset.job === 'tr:A')")
    # 防连点：刚开始的 0.8 秒内再点不算「停止」
    click('#s-fix')
    assert text('#s-fix') == '停止翻译' and not p.is_disabled('#s-fix'), '刚点开始就又点一下（连点 / 双击）不能当成停止'
    p.wait_for_timeout(850)
    click('#s-fix')   # 停
    Fake.tr_delay = 0.12
    p.wait_for_function("document.querySelector('#s-fix').textContent === '翻译成中文' && !document.querySelector('#s-fix').disabled")
    done = run("async () => (await DB.get('sessions','A')).segments.filter(g => !g.gap && g.zh).length")
    assert 6 <= done < 40, done
    assert '已停止' in text('#toast')
    # 点停止是「马上停」：正在翻的那一批直接掐掉（不落库），已经落库的都留着
    saved_en = run("async () => (await DB.get('sessions','A')).segments.filter(g => !g.gap && g.zh).map(g => g.en)")
    sent_before = len(Fake.of('translate'))
    click('#s-fix')   # 接着翻
    if 40 - done > 30:
        click('#tr-go')
    until(p, "async () => (await DB.get('sessions','A')).segments.every(g => g.gap || (g.zh && g.status === 'done' && g.by))")
    p.wait_for_function("document.querySelector('#s-fix').hidden")
    rec = run("DB.get('sessions','A')")
    assert rec['segments'][39]['zh'] == '第 39 点讲机会成本和供给' and rec['segments'][20]['gap'] and rec['brief'] and len(rec['chat']) == 8
    assert run("[...document.querySelectorAll('#s-caps .cap:not(.gap)')].every(r => r.querySelector('.zh') && r.querySelector('.en'))"), '翻好的句子原地换成中英对照'
    first = Fake.of('translate')[0]['contents'][0]['parts'][0]['text']
    assert '<s0> Point 0 about opportunity cost and supply.' in first and '课程：ECO1010 Microeconomics' in first
    asked = lambda reqs: [m for x in reqs for m in re.findall(r'<s\d+> (Point \d+ [^\n]*)', x['contents'][0]['parts'][0]['text'])]
    again = asked(Fake.of('translate')[sent_before:])
    assert not set(again) & set(saved_en), '停了再接着翻，不重复翻已经落库的句子'
    assert len(again) == 40 - done and 40 <= len(asked(Fake.of('translate'))) <= 46, '接着翻的正好是剩下没翻的；被掐掉的那一批最多重发一次'
    print('OK 只录英文的录音翻译成中文：先确认、逐批显示并落库、能停、再点接着翻')

    # ---------- d) 用录音补上断网空档 ----------
    assert '1 处' in text('.gap-bar') and '20 秒' in text('.gap-bar') and text('#s-gapall') == '补上这段'
    assert text('#s-caps .cap.gap [data-gapfix]') == '用录音补上这段'
    before = run("DB.get('sessions','A')")
    Fake.audio = 'fail'
    click('#s-caps .cap.gap [data-gapfix]')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('没补成')")
    assert '500' in text('#toast')
    p.wait_for_function("!document.querySelector('#s-caps .cap.gap [data-gapfix]').disabled")
    assert text('#s-caps .cap.gap [data-gapfix]') == '用录音补上这段'
    after = run("DB.get('sessions','A')")
    assert after['segments'] == before['segments'] and after['updatedAt'] == before['updatedAt'], 'Gemini 报错时转写原样不动'
    Fake.audio = 'ok'
    click('#s-caps .cap.gap [data-gapfix]')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('补上了 2 句')")
    p.wait_for_function("!document.querySelector('#s-caps .cap.gap') && document.querySelectorAll('#s-caps .cap').length === 42")
    rec = run("DB.get('sessions','A')")
    fresh = [g for g in rec['segments'] if g.get('fix') == 'audio']
    assert [g['en'] for g in fresh] == ['So the first recovered sentence is about sunk cost.', 'And the second recovered sentence gives an example.']
    assert [g['t'] for g in fresh] == [302, 310] and all(g['status'] == 'done' and g['zh'] == '' for g in fresh)
    ts = [g['t'] for g in rec['segments']]
    assert ts == sorted(ts) and len(set(ts)) == len(ts) and not any(g.get('gap') for g in rec['segments'])
    assert rec['brief'] and len(rec['chat']) == 8 and rec['segments'][0]['zh'], '补转只换掉空档那一句'
    assert p.locator('.gap-bar').count() == 0 and p.locator('#s-caps .chapter-head').count() == 4
    audio = Fake.of('audio')[-1]
    part = audio['contents'][0]['parts']
    assert part[0]['inlineData']['mimeType'] == 'audio/wav' and abs(part[0]['inlineData']['data'] - (44 + 30 * 32000) * 4 / 3) < 8, '只交空档前后那 30 秒'
    assert '"MM:SS"' in part[1]['text'] and 'Sunk Cost' in part[1]['text']
    assert audio['generationConfig']['responseSchema']['properties']['items']['items']['properties']['s']['type'] == 'STRING'
    # 补出来的两句没有中文：还能接着翻
    wait('#s-fix:not([hidden])')
    click('#s-fix')
    until(p, "async () => (await DB.get('sessions','A')).segments.every(g => g.zh)")
    p.wait_for_function("document.querySelector('#s-fix').hidden")
    print('OK 用录音补转：出错时转写不动并说明原因；成功后空档句换成补出来的句子并落库，还能接着翻译')

    # ---------- e) 设置开关、课程级问 AI ----------
    run("location.hash='settings~ai'")
    wait('#s-autobrief')
    assert p.is_checked('#s-autobrief'), '默认开'
    p.uncheck('#s-autobrief')
    p.wait_for_function("Settings.load().autoBrief === false")
    p.reload(wait_until='networkidle')
    wait('#s-autobrief')
    assert not p.is_checked('#s-autobrief')
    run("() => { Brief.want('B'); location.hash = 'session-B'; }")
    wait('#s-caps .cap')
    click('#s-tab-brief')
    wait('#s-brief .brief-empty')
    time.sleep(0.4)
    assert len(Fake.of('brief')) == 2 and p.locator('#s-brief .brief-busy').count() == 0, '关掉开关后下课不自动整理'
    run("location.hash='settings~ai'")
    wait('#s-autobrief')
    p.check('#s-autobrief')
    p.wait_for_function("Settings.load().autoBrief === true")
    run("location.hash='ask-c'")
    wait('#chat-log')
    n = len(Fake.of('chat'))
    p.locator('#chat-quick button', has_text='最近几节课老师都讲了什么？').click()
    p.wait_for_function("document.querySelectorAll('#chat-log .msg').length === 2 && !document.querySelector('.msg.busy')")
    system = Fake.of('chat')[n]['messages'][0]['content']
    assert '## 这门课的课堂录音（每段的速览）' in system and 'Week 3 Lecture' in system and BRIEF['tldr'] in system and '沉没成本为什么不该算' in system
    assert '另有 1 段录音还没整理速览' in system
    print('OK 设置里的「下课后自动整理课后速览」能保存并生效；课程级问 AI 带上了各段录音的速览')

    # ---------- f) 老数据、笔记页问 AI、工作台 ----------
    run("location.hash='session-B'")
    wait('#s-tabs')
    assert tab_on(p) == 'brief' and p.is_visible('#s-brief .brief-empty'), '这次打开期间选过的标签要记住'
    click('#s-tab-text')
    wait('#s-caps .cap')
    assert [x.strip().split('\n')[0] for x in p.locator('#s-topicbar .topic').all_inner_texts()] == ['课程介绍', '需求曲线'], '老的话题横条照旧'
    assert p.locator('#s-caps .chapter-head').count() == 2
    assert p.is_hidden('#s-fix') and p.locator('[data-gapfix]').count() == 0
    assert '1 处' in text('.gap-bar') and '2 分钟' in text('.gap-bar') and '没保存录音' in text('.gap-bar')
    assert p.locator('#s-gloss .chip').count() == 1 and p.locator('#player').count() == 0
    p.locator('#s-topicbar .topic').nth(1).click()
    wait('#s-caps .cap[data-i="4"].flash-hit')
    click('#s-ask')
    wait('#drawer.open #chat-log')
    p.wait_for_function("document.querySelector('#drawer .chat-scope').textContent.includes('全部转写')")
    assert '速览' not in text('#drawer .chat-scope')
    assert len(p.locator('#drawer #chat-quick button').all_inner_texts()) == 4, '没有「没听懂」标记时不出那个快捷问题'
    click('#dr-x')
    # 笔记页问 AI：这份笔记只关联一段录音，回答里的时间点了跳到那段录音的那一句
    run("location.hash='note-n'")
    wait('#n-ask')
    click('#n-ask')
    wait('#drawer.open #chat-log')
    assert text('#drawer .drawer-head b') == '问 AI' and not run("document.body.classList.contains('drawer-side')")
    assert p.locator('#drawer #chat-quick button').count() >= 3
    run(WATCH)
    p.fill('#drawer #chat-text', '需求曲线为什么向下')
    click('#drawer #chat-send')
    answered(p, 2)
    assert run("window.__leak") == []
    system = Fake.of('chat')[-1]['messages'][0]['content']
    assert '## 笔记：第一周笔记' in system and 'Old sentence 15 about demand.' in system and '## 这节课的速览' not in system
    assert len(run("DB.get('notes','n')")['chat']) == 2
    p.locator('#drawer .msg.assistant .tref').first.click()
    wait('#drawer .quote-pop [data-hear]')
    assert text('#drawer .quote-pop [data-hear]') == '去那节课看这句', '点了会离开这一页、而且没有录音可放：按钮上写清楚'
    click('#drawer .quote-pop [data-hear]')
    p.wait_for_function("location.hash === '#session-B'")
    wait('#s-caps .cap[data-i="2"].flash-hit')
    run("location.hash='desk-n'")
    wait('.desk .desk-top')
    assert p.is_visible('#dk-cols')
    # 刚下课（Brief.want）而且开关开着：进回看页自动整理一次
    run("() => { Brief.want('B'); location.hash = 'session-B'; }")
    p.wait_for_function("document.querySelector('#s-brief-st')?.textContent.includes('整理中')")   # 停在转写标签时，标签上写着进度
    assert tab_on(p) == 'text'
    click('#s-tab-brief')
    wait('#s-brief .brief-busy')
    wait('#s-brief .brief-tldr')
    assert p.is_hidden('#s-brief-st')
    assert p.locator('#s-topicbar').count() == 0 and p.locator('#s-caps .chapter-head').count() >= 2
    assert len(Fake.of('brief')) == 3 and run("DB.get('sessions','B')")['brief']['v'] == 1
    print('OK 老数据照常打开（话题横条、术语、没录音的空档提示）；笔记页问 AI 的时间能跳到录音；工作台正常；下课自动整理')

    # ---------- f2) 2.8.0 审查后补的回归 ----------
    # 关联笔记的标题里有 HTML：「AI 会读」那一行当纯文字显示，不能变成元素（标题默认取课件文件名，文件名是别人定的）
    run("""async () => { await DB.patch('notes', 'n', x => { x.title = 'Week 1 <Revenue & Cost><img src=x onerror="window.__xss=1">'; }); }""")
    click('#s-ask')
    wait('#drawer.open .chat-scope')
    p.wait_for_function("document.querySelector('#drawer .chat-scope').textContent.includes('<Revenue')")
    assert run("document.querySelector('#drawer .chat-scope').children.length") == 0 and not run("window.__xss"), '笔记标题里的 HTML 被执行了'
    assert '<Revenue & Cost><img src=x' in text('#drawer .chat-scope')
    # 没填 DeepSeek key：打的字不能被清掉
    wait('#drawer #chat-text')
    run("Settings.save({ deepseekKey: '' })")
    p.fill('#drawer #chat-text', '没填 key 时打的字')
    click('#drawer #chat-send')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('DeepSeek')")
    assert p.input_value('#drawer #chat-text') == '没填 key 时打的字'
    run("Settings.save({ deepseekKey: 'test-key-not-real' })")
    # 回答还在写的时候关掉抽屉再打开：正在回答的那个问题不能丢，写完要看得到、落库要成对
    Fake.chunk_delay = 0.06
    p.fill('#drawer #chat-text', '回答到一半关抽屉会不会丢')
    click('#drawer #chat-send')
    wait('#drawer .msg.busy')
    assert p.input_value('#drawer #chat-text') == '', '问题发出去以后才清输入框'
    p.wait_for_timeout(300)
    p.keyboard.press('Escape')
    p.wait_for_function("document.querySelector('#drawer').hidden")
    assert run("document.activeElement && document.activeElement.id") == 's-ask', '关抽屉后焦点回到「问这段录音」'
    click('#s-ask')
    wait('#drawer.open #chat-log')
    assert p.locator('#drawer .msg.user').last.inner_text().strip().startswith('回答到一半关抽屉会不会丢'), '重新打开后正在回答的那个问题不见了'
    assert p.locator('#drawer .msg.busy').count() == 1
    Fake.chunk_delay = 0.012
    answered(p, 2)
    chat = run("DB.get('sessions','B')")['chat']
    assert [m['role'] for m in chat] == ['user', 'assistant'] and chat[0]['content'].startswith('回答到一半关抽屉会不会丢'), chat
    click('#dr-x')
    p.wait_for_function("document.querySelector('#drawer').hidden")
    # 从别的设备同步来的录音（记录上写着有录音，本机其实没有声音）：不能说「录音还在本机」，也不放补转按钮
    run("""async () => {
      const a = await DB.get('sessions', 'A');
      const gap = { id: 'g_d', t: 211, gap: true, gapSecs: 20, status: 'done', en: '[About 20 秒 here were not transcribed because the network was down. Check the local recording.]', zh: '（这里大约 20 秒因为断网没有转写出文字，请回听本机录音）' };
      const d = Object.assign({}, a, { id: 'D', title: '别的设备录的', chat: [], segments: a.segments.slice(0, 14).concat(gap) });
      delete d.brief; delete d.topics;
      await DB.put('sessions', d);
      location.hash = 'session-D';
    }""")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === '别的设备录的'")
    wait('.gap-bar')
    assert '当时录课的那台设备' in text('.gap-bar') and '还在本机' not in text('.gap-bar')
    assert p.locator('#s-gapall').count() == 0 and p.locator('[data-gapfix]').count() == 0
    # 空档那一行只留中文说明，不露中英夹杂的占位句
    assert p.is_visible('#s-caps .cap.gap .zh') and not p.is_visible('#s-caps .cap.gap .en')
    p.select_option('#s-view', 'en')
    assert p.is_visible('#s-caps .cap.gap .zh') and not p.is_visible('#s-caps .cap.gap .en')
    p.select_option('#s-view', 'both')
    # 速览整理中可以停：不卡在「正在整理」，也不留半截
    Fake.brief_delay = 4
    click('#s-tab-brief')
    click('#bf-go')
    wait('#bf-stop')
    click('#bf-stop')
    wait('#s-brief .brief-empty')
    assert '停下' in text('#s-brief .brief-error') and not run("Brief.running('D')") and not run("DB.get('sessions','D')").get('brief')
    Fake.brief_delay = 0.35
    # 课间点了「翻译成中文」，又回工作台接着录同一段：翻译必须先停稳（不然录音那边一存，刚翻的中文就被冲掉）
    Fake.tr_delay = 0.4
    run("""async () => {
      const now = Date.now();
      Settings.save({ saveAudio: true, translateGap: 300 });
      const segs = Array.from({ length: 40 }, (_, i) => ({ id: 'r' + i, t: i * 7, en: 'Resume point ' + i + ' about supply.', zh: '', status: 'done' }));
      await DB.put('sessions', { id: 'R', title: '刚录的', courseId: 'c', startedAt: now - 600000, endedAt: now - 300000, duration: 300, hasAudio: true, segments: segs, highlights: [], confused: [], glossary: {} });
      await DB.put('audio', { id: 'R_0000', sessionId: 'R', idx: 0, blob: new Blob([new Int16Array(16000 * 5)]) });
      await DB.put('notes', { id: 'n2', courseId: 'c', title: '接着录的笔记', markdown: '# x', createdAt: now });
      await linkSession(await DB.get('notes', 'n2'), 'R');
      location.hash = 'session-R';
    }""")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === '刚录的'")
    click('#s-fix')
    click('#tr-go')
    p.wait_for_function("document.querySelector('#s-caps .cap[data-i=\"0\"] .zh')")
    run("location.hash='desk-n2'")
    wait('#dk-rtabs [data-r="live"]')
    click('#dk-rtabs [data-r="live"]')
    wait('#dk-start')
    p.wait_for_function("document.querySelector('#dk-startmode')?.textContent.includes('接着')")
    assert run("!!SessionTr.running('R')"), '翻译应该还在后台跑'
    run("() => { window.__toasts = []; const t = document.querySelector('#toast'); new MutationObserver(() => window.__toasts.push(t.textContent)).observe(t, { childList: true, characterData: true, subtree: true }); }")
    click('#dk-start')
    p.wait_for_function("window.__toasts.some(x => x.includes('先停下了'))")
    assert not run("!!SessionTr.running('R')"), '接着录之前翻译没有停稳'
    kept = run("async () => (await DB.get('sessions','R')).segments.filter(g => g.zh).length")
    p.wait_for_timeout(1200)
    assert run("async () => (await DB.get('sessions','R')).segments.filter(g => g.zh).length") == kept >= 6, '停下以后不该再往库里写'
    Fake.tr_delay = 0.12
    run("Settings.save({ translateGap: 40 })")
    print('OK 审查后补的回归：标题里的 HTML 不执行；没 key 不丢字；回答中关抽屉再开不丢问题；Esc 关抽屉；别的设备的录音不谎称能补；速览能停；接着录之前先停掉课后翻译')

    # ---------- g) 全程没有脚本异常，也没有请求真的发向 AI 服务 ----------
    assert not errors, errors
    leaked = [u for u in blocked if any(h in u for h in AI_HOSTS)]
    assert not leaked, leaked
    print('OK 全程无脚本异常，没有任何请求发向真实的 AI 服务')
    ctx.close()

# 假麦克风 + 假转写连接：让「开始录音」真的能走到 State.live（只验证写库和拦截逻辑，不验证真实采音）
FAKE_MIC = """() => {
  AudioCapture.prototype.start = async function () { this.source = 'mic'; };
  AudioCapture.prototype.stop = function () {};
  AudioCapture.prototype.wake = function () {};
  LiveTranscriber.prototype.start = function () {};
  LiveTranscriber.prototype.stop = async function () {};
  LiveTranscriber.prototype.sendAudio = function () {};
  LiveTranscriber.prototype.unsentSec = function () { return 0; };
}"""
GAP = "{ id: '%s', t: %d, gap: true, gapSecs: 3, status: 'done', en: '[About 3 秒 here were not transcribed because the network was down. Check the local recording.]', zh: '（这里大约 3 秒因为断网没有转写出文字，请回听本机录音）' }"


def check2(browser, base):
    """2.8.0 第二轮复查（12-30）修掉的问题，一条一条走一遍。单独一个全新的上下文，不受前面那一大段留下的数据影响。"""
    Fake.log.clear()
    Fake.brief = Fake.audio = Fake.chat = 'ok'
    Fake.brief_delay, Fake.tr_delay, Fake.chunk_delay, Fake.audio_delay = 0.35, 0.12, 0.012, 0
    errors = []
    ctx, p, blocked = open_page(browser, base, 390, 844)
    p.on('pageerror', lambda e: errors.append(str(e)))
    run, wait, click = p.evaluate, p.wait_for_selector, p.click
    text = lambda sel: p.inner_text(sel).strip()
    seed(p, base)
    run("() => { window.__toasts = []; const t = document.querySelector('#toast'); new MutationObserver(() => window.__toasts.push(t.textContent)).observe(t, { childList: true, characterData: true, subtree: true }); }")
    toasted = lambda word: p.wait_for_function("w => window.__toasts.some(x => x.includes(w))", arg=word)

    # ---------- 1) 窄屏点回答里的时间：抽屉收起后「回到问答」要在屏幕里、点得到、不压播放条 ----------
    n = 0
    for (w, h) in ((390, 844), (820, 1180)):
        p.set_viewport_size({'width': w, 'height': h})
        run("location.hash='home'")
        run("location.hash='session-A'")
        wait('#s-caps .cap')
        click('#s-ask')
        wait('#drawer.open #chat-log')
        p.fill('#drawer #chat-text', '老师先讲了什么？')
        click('#drawer #chat-send')
        n += 2
        answered(p, n)
        p.locator('#drawer .msg.assistant .tref').last.click()
        click('#drawer .quote-pop [data-hear]')
        p.wait_for_function("document.querySelector('#drawer').hidden")
        wait('#s-askback')
        p.wait_for_function("!document.querySelector('#player').hidden")
        p.wait_for_timeout(350)
        box = run("""() => {
          const b = document.querySelector('#s-askback'), r = b.getBoundingClientRect(), pl = document.querySelector('#player').getBoundingClientRect();
          const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
          return { top: r.top, bottom: r.bottom, vh: innerHeight, pos: getComputedStyle(b).position, hit: hit === b || b.contains(hit), ptop: pl.top, pbottom: pl.bottom };
        }""")
        assert box['pos'] == 'sticky', box
        assert box['top'] >= 0 and box['bottom'] <= box['vh'] and box['hit'], f'{w} 宽：「回到问答」不在屏幕里或点不到 {box}'
        assert box['bottom'] <= box['ptop'] + 1 and box['pbottom'] <= box['vh'] + 1, f'{w} 宽：「回到问答」压住了播放条 {box}'
        run("players.forEach(a => a.pause())")
    # 播放被系统拦下（iPad Safari 对不是点击当场发起的播放会这样）：说清楚已经定位、点播放条上的 ▶，不是含糊的「再点一次」
    click('#s-askback')
    wait('#drawer.open #chat-log')
    run("() => { window.__toasts.length = 0; players.forEach(a => { a.play = () => Promise.reject(new DOMException('no gesture', 'NotAllowedError')); }); }")
    p.locator('#drawer .msg.assistant .tref').first.click()
    click('#drawer .quote-pop [data-hear]')
    toasted('已经定位到')
    assert any('播放条上的 ▶' in x for x in run('window.__toasts')) and not any('再点一次播放' in x for x in run('window.__toasts'))
    p.set_viewport_size({'width': 1280, 'height': 900})
    print('OK 窄屏（390 / 820 宽）「回到问答」停在屏幕里、播放条上方、点得到；播放被拦时提示点播放条')

    # ---------- 2) 回看页选中文字点「问 AI」：打开这一页自己的「问这段录音」并带上引用 ----------
    run("location.hash='home'")
    run("location.hash='session-A'")
    wait('#s-caps .cap')
    run("() => { window.__toasts.length = 0; document.dispatchEvent(new CustomEvent('tkb-ask', { detail: { text: 'opportunity cost and supply' } })); }")
    wait('#drawer.open #chat-quote:not([hidden])')
    assert 'opportunity cost and supply' in text('#drawer #chat-quote') and not any('打开一份笔记' in x for x in run('window.__toasts'))
    run("document.dispatchEvent(new CustomEvent('tkb-ask', { detail: { text: 'second pick' } }))")   # 抽屉已经开着：只换引用
    p.wait_for_function("document.querySelector('#drawer #chat-quote').textContent.includes('second pick')")
    assert not any('打开一份笔记' in x for x in run('window.__toasts'))
    click('#drawer #chat-quote button')
    click('#dr-x')
    p.wait_for_function("document.querySelector('#drawer').hidden")
    print('OK 回看页选中文字点「问 AI」：打开「问这段录音」并带上引用，不再让人去别的页面')

    # ---------- 3) 回答卡住：换页面再回来也能停；清空时不留半截回答 ----------
    def clear():   # 「清空聊天记录」收在标题栏的 ⋯ 里，点两下才清
        click('#drawer #chat-more')
        click('#chat-clear')
        assert '清了找不回来' in text('#chat-clear')
        click('#chat-clear')
    Fake.chat = 'hang'
    run("location.hash='session-B'")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === 'Week 1 Lecture'")
    click('#s-ask')
    wait('#drawer.open #chat-text')
    p.fill('#drawer #chat-text', '这个问题会卡住')
    click('#drawer #chat-send')
    wait('#drawer .msg.busy')
    run("location.hash='home'")
    p.wait_for_function("document.querySelector('#drawer').hidden")
    run("location.hash='session-B'")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === 'Week 1 Lecture'")
    click('#s-ask')
    wait('#drawer.open [data-stop-else]')
    assert '上一个问题还在回答' in text('#drawer .msg.busy')
    p.fill('#drawer #chat-text', '再问一个')
    click('#drawer #chat-send')
    toasted('上一个问题还在回答')
    assert p.input_value('#drawer #chat-text') == '再问一个', '被拦下的问题不能从输入框里丢掉'
    click('#drawer [data-stop-else]')
    answered(p, 2)   # 那边收尾、存库，这边自己刷新出来：问题 + 「已停止」
    chat = run("DB.get('sessions','B')")['chat']
    assert [m['role'] for m in chat] == ['user', 'assistant'] and chat[0]['content'] == '这个问题会卡住' and chat[1].get('err'), chat
    Fake.chat = 'ok'
    click('#drawer #chat-send')   # 停掉以后马上能接着问
    answered(p, 4)
    # 回答写到一半点「清空」：清完就是空的，不会过一会儿冒出一条没有问题的半截回答
    Fake.chunk_delay = 0.07
    p.fill('#drawer #chat-text', '写到一半清空')
    click('#drawer #chat-send')
    p.wait_for_function("(document.querySelector('#drawer .msg.busy .msg-body')?.textContent || '').length > 6")
    clear()
    wait('#drawer .chat-empty')
    p.wait_for_timeout(900)
    assert run("DB.get('sessions','B')")['chat'] == [] and p.locator('#drawer #chat-log .msg').count() == 0, '清空以后又冒出了半截回答'
    assert p.get_attribute('#drawer #chat-send', 'aria-label') == '发送'
    # 别的聊天框里还在答的时候清空（抽屉重建过）：同样清干净
    p.fill('#drawer #chat-text', '在别处答着的时候清空')
    click('#drawer #chat-send')
    p.wait_for_function("(document.querySelector('#drawer .msg.busy .msg-body')?.textContent || '').length > 6")
    run("location.hash='home'")
    p.wait_for_function("document.querySelector('#drawer').hidden")
    run("location.hash='session-B'")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === 'Week 1 Lecture'")
    click('#s-ask')
    wait('#drawer.open [data-stop-else]')
    clear()
    p.wait_for_function("!document.querySelector('#drawer .msg.busy')")
    p.wait_for_timeout(1500)   # 比整段回答写完的时间长：要是没停掉，这时库里会多出一条回答
    assert run("DB.get('sessions','B')")['chat'] == [] and p.locator('#drawer #chat-log .msg').count() == 0, '别处在答时清空，过后又多出一条回答'
    Fake.chunk_delay = 0.012
    p.fill('#drawer #chat-text', '清空以后照常能问')
    click('#drawer #chat-send')
    answered(p, 2)
    click('#dr-x')
    p.wait_for_function("document.querySelector('#drawer').hidden")
    print('OK 回答卡住时换页面回来也能点「停止」并接着问；回答中清空（自己的 / 别处的）不留半截回答')

    # ---------- 4) 没归课程的录音点「变成复习清单」：说人话，不弹英文报错 ----------
    run("""async () => {
      const a = await DB.get('sessions', 'A');
      await DB.put('sessions', Object.assign({}, a, { id: 'N', title: '没归课程的', courseId: '', chat: [] }));
      window.__toasts.length = 0; location.hash = 'session-N';
    }""")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === '没归课程的'")
    assert p.is_hidden('#s-todo')
    click('#s-tab-marks')
    click('#s-todo')
    toasted('放进一门课')
    assert not any('Cannot read' in x for x in run('window.__toasts')) and not p.is_disabled('#s-todo')
    print('OK 没归课程的录音点「变成复习清单」有中文说明')

    # ---------- 5) 没填 key：翻译 / 补转直接给「去设置填 key」的按钮，不先弹「大约 N 分钟」的确认框 ----------
    run("location.hash='session-A'")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === 'Week 3 Lecture'")
    run("Settings.save({ deepseekKey: '', geminiKey: '' })")
    run("document.querySelector('#toast').hidden = true")   # 上一步的提示条还没消失时会盖在按钮上
    click('#s-fix')
    wait('#ak-go')
    assert p.locator('#tr-go').count() == 0 and '翻译' in text('#modal-box h2') and p.get_attribute('#ak-go', 'href') == '#settings~translate'
    assert not run("!!SessionTr.running('A')") and len(Fake.of('translate')) == 0
    click('#modal-box button[data-close]')
    # 只填了 DeepSeek key、又开着「课堂翻译不用 DeepSeek」：课后翻译也归这个开关管，一样是一家能用的都没有。
    # 以前这里照样先弹「大约 N 分钟」的确认框，点了开始才报「还没有可用的翻译模型」
    run("Settings.save({ deepseekKey: 'test-key-not-real', geminiKey: '', blockClassDeepSeek: true })")
    click('#s-fix')
    wait('#ak-go')
    assert p.locator('#tr-go').count() == 0 and '大约要' not in text('#modal-box'), text('#modal-box')
    assert '课堂翻译不用 DeepSeek' in text('#modal-box h2') and '只有 DeepSeek' in text('#modal-box') and p.get_attribute('#ak-go', 'href') == '#settings~translate'
    assert not run("!!SessionTr.running('A')") and len(Fake.of('translate')) == 0
    click('#modal-box button[data-close]')
    # 选了「只用 DeepSeek」、同时开着这个开关：两个设置冲突，同样当场说清楚
    run("Settings.save({ translateProvider: 'deepseek' })")
    click('#s-fix')
    wait('#ak-go')
    assert p.locator('#tr-go').count() == 0 and '只用 DeepSeek' in text('#modal-box') and '课堂翻译不用 DeepSeek' in text('#modal-box') and p.get_attribute('#ak-go', 'href') == '#settings~translate'
    assert not run("!!SessionTr.running('A')") and len(Fake.of('translate')) == 0
    click('#modal-box button[data-close]')
    # 把开关关掉（只用 DeepSeek、key 也填了）就能翻了：照常弹确认框，写明会花一点钱
    run("Settings.save({ blockClassDeepSeek: false })")
    click('#s-fix')
    wait('#tr-go')
    assert p.locator('#ak-go').count() == 0 and '大约要' in text('#modal-box') and 'DeepSeek' in text('#modal-box')
    click('#modal-box button[data-close]')
    assert not run("!!SessionTr.running('A')") and len(Fake.of('translate')) == 0
    # 选了「只用 Claude Haiku」：写明用的是它、算进每月上限、额度用完换谁；用不了的时候说清楚差哪一步
    run("Settings.save({ claudeKey: 'test-key-not-real', translateProvider: 'claude' })")
    click('#s-fix')
    wait('#tr-go')
    assert 'Claude Haiku' in text('#modal-box') and '每月上限' in text('#modal-box') and '额度用完会自动换成 DeepSeek' in text('#modal-box') and '免费' not in text('#modal-box'), text('#modal-box')
    click('#modal-box button[data-close]')
    run("Settings.save({ claudeKey: '', deepseekKey: '' })")
    click('#s-fix')
    wait('#ak-go')
    assert 'Claude 的 key' in text('#modal-box h2') and '也没填 DeepSeek' in text('#modal-box'), text('#modal-box')
    click('#modal-box button[data-close]')
    # 模型池：先免费的，再 Claude Haiku，再 DeepSeek，都写在前头；Claude 没额度了就不提它
    run("Settings.save({ claudeKey: 'test-key-not-real', deepseekKey: 'test-key-not-real', geminiKey: 'test-key-not-real', translateProvider: 'pool' })")
    click('#s-fix')
    wait('#tr-go')
    said = text('#modal-box')
    assert said.index('免费的翻译服务') < said.index('Claude Haiku（付费') < said.index('再改用 DeepSeek'), said
    click('#modal-box button[data-close]')
    run("localStorage.setItem('tingkeben.claudeOut', JSON.stringify({ at: Date.now() - 1000, why: 'balance', retryAt: Date.now() + 3600e3 }))")
    click('#s-fix')
    wait('#tr-go')
    assert 'Haiku' not in text('#modal-box') and '自动改用 DeepSeek' in text('#modal-box'), text('#modal-box')
    click('#modal-box button[data-close]')
    run("Claude.retryNow(); Settings.save({ claudeKey: '', geminiKey: '' })")
    assert not run("!!SessionTr.running('A')") and len(Fake.of('translate')) == 0
    run("Settings.save({ deepseekKey: '', translateProvider: 'pool' })")
    click('#s-caps .cap.gap [data-gapfix]')
    wait('#ak-go')
    assert 'Gemini' in text('#modal-box') and p.get_attribute('#ak-go', 'href') == '#settings~ai' and len(Fake.of('audio')) == 0
    click('#ak-go')
    p.wait_for_function("location.hash === '#settings~ai' && document.querySelector('#modal').hidden")
    run("Settings.save({ deepseekKey: 'test-key-not-real', geminiKey: 'test-key-not-real' })")
    print('OK 没填 key、或者唯一能用的 DeepSeek 被「课堂翻译不用 DeepSeek」挡住时点翻译 / 补转：一步到设置，不先谎报「大约 N 分钟」')

    # ---------- 6) 回看页点「优化笔记」又取消：不留下空的「课堂笔记」；点了开始的照常留着 ----------
    run("location.hash='session-A'")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === 'Week 3 Lecture'")
    notes0 = run("async () => (await DB.all('notes')).length")
    click('#s-enhance')
    wait('#ar-go')
    assert run("async () => (await DB.all('notes')).length") == notes0 + 1   # 弹窗要用，先建了一份空的
    click('#modal-box button[data-close]')
    until(p, f"async () => (await DB.all('notes')).length === {notes0}")
    click('#s-enhance')
    wait('#ar-go')
    p.keyboard.press('Escape')
    until(p, f"async () => (await DB.all('notes')).length === {notes0}")
    assert run("location.hash") == '#session-A'
    # 点了「开始生成」：笔记留着，生成完跳到笔记页
    click('#s-enhance')
    wait('#ar-go')
    click('#ar-go')
    p.wait_for_function("location.hash.startsWith('#note-')")
    made = run("async () => (await DB.all('notes')).filter(n => (n.sessionIds || []).includes('A'))")
    assert len(made) == 1 and '机会成本' in made[0]['markdown'], made
    p.wait_for_timeout(800)   # 清理的定时器早该过了：笔记还在
    assert run("async () => (await DB.all('notes')).length") == notes0 + 1
    print('OK 「优化笔记」取消（按钮 / Esc）不留空笔记；点了开始的笔记保留')

    # ---------- 7) 生成笔记时人已经在笔记页：写完自己刷新出来，不用退出去再进来 ----------
    Fake.chunk_delay = 0.06
    nid = run("""async () => {
      const course = await DB.get('courses', 'c');
      const id = await startGeneration({ course, fileIds: [], sessionId: 'B', sessionIds: ['B'], title: '生成中打开的笔记', style: 'detailed', extra: '' });
      location.hash = 'note-' + id;
      return id;
    }""")
    wait('#ai-note-slot [data-ai-note]')
    assert run(f"State.gens.has('{nid}')"), '假接口太快，没赶上「正在生成」'
    assert '正在生成' in text('#ai-note-slot') and p.is_disabled('#ai-note-slot [data-ai-note]')
    p.wait_for_function("(document.querySelector('#nb-right')?.textContent || '').includes('机会成本的定义')")
    assert not run(f"State.gens.has('{nid}')") and '正在生成' not in text('#ai-note-slot')
    Fake.chunk_delay = 0.012
    print('OK 笔记页：生成进行中进来，按钮写明正在生成，写完自动显示正文')

    # ---------- 8) 下课自动整理速览时切到后台：连接被掐的，回来自己再整理一次；接口明确报错的照常报错，不再花一次钱重试 ----------
    run("""async () => {
      const a = await DB.get('sessions', 'A');
      const e = Object.assign({}, a, { id: 'E', title: '刚下课的', chat: [] });
      delete e.brief; delete e.topics;
      await DB.put('sessions', e);
      window.__vis = 'visible';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => window.__vis });
      window.__toasts.length = 0;
    }""")
    Fake.brief, Fake.brief_delay = 'drop', 0.8   # 连接被掐掉（iPad 切到后台时系统会这样），不是接口报错
    before = len(Fake.of('brief'))
    run("() => { Brief.want('E'); location.hash = 'session-E'; }")
    wait('#bf-stop', state='attached')
    click('#s-tab-brief')
    wait('#bf-stop')
    run("() => { window.__vis = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); }")
    p.wait_for_function("(document.querySelector('#s-brief .brief-error')?.textContent || '').includes('会自动再整理一次')")
    assert len(Fake.of('brief')) == before + 1 and not any('速览没整理成' in x for x in run('window.__toasts')), '切后台导致的失败不该弹报错'
    Fake.brief, Fake.brief_delay = 'ok', 0.35
    run("() => { window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); }")
    wait('#s-brief .brief-tldr')
    assert len(Fake.of('brief')) == before + 2 and run("DB.get('sessions','E')").get('brief')
    # 同样是切到后台，但接口回的是明确的报错（500）：不是连接断了，照常报错；回到前台也不自己再试（再试也是白花一次钱）
    run("""async () => {
      const a = await DB.get('sessions', 'E'); const g = Object.assign({}, a, { id: 'G', title: '后台时接口报错的' }); delete g.brief; delete g.topics;
      await DB.put('sessions', g); window.__toasts.length = 0;
    }""")
    Fake.brief, Fake.brief_delay = 'fail', 0.8
    run("() => { Brief.want('G'); location.hash = 'session-G'; }")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === '后台时接口报错的'")
    wait('#bf-stop', state='attached')
    click('#s-tab-brief')
    run("() => { window.__vis = 'hidden'; document.dispatchEvent(new Event('visibilitychange')); }")
    toasted('速览没整理成')
    assert '会自动再整理一次' not in text('#s-brief .brief-error'), text('#s-brief .brief-error')
    Fake.brief_delay = 0.35
    run("() => { window.__vis = 'visible'; document.dispatchEvent(new Event('visibilitychange')); }")
    p.wait_for_timeout(2500)   # 要是会自己再试，回到前台 1.5 秒后请求就发出来了
    assert len(Fake.of('brief')) == before + 3 and not run("DB.get('sessions','G')").get('brief'), '接口明确报错的，回到前台不该自动再试'
    # 在前台、联着网时失败：照旧报错，不反复自己试
    run("""async () => {
      const a = await DB.get('sessions', 'E'); const f = Object.assign({}, a, { id: 'F', title: '前台失败的' }); delete f.brief; delete f.topics;
      await DB.put('sessions', f); window.__toasts.length = 0;
    }""")
    Fake.brief = 'fail'
    run("() => { Brief.want('F'); location.hash = 'session-F'; }")
    toasted('速览没整理成')
    p.wait_for_timeout(2000)
    assert len(Fake.of('brief')) == before + 4, '在前台失败不该自动重试'
    Fake.brief = 'ok'
    print('OK 自动整理速览时切到后台：连接被掐的回到前台自动再整理一次；接口明确报错（500）的照常报错、不再重试；前台失败照旧只报错')

    # ---------- 9) 课间点了「全部补上」，回工作台接着录：补转直接停掉，马上录上；接着录的那段在回看页不让改名 / 改转写 ----------
    run(FAKE_MIC)
    run("""async () => {
      const now = Date.now();
      Settings.save({ saveAudio: true });
      const segs = Array.from({ length: 30 }, (_, i) => ({ id: 'r' + i, t: i * 7, en: 'Resume point ' + i + ' about supply.', zh: '第 ' + i + ' 点讲供给', status: 'done', by: 'x' }));
      segs.splice(10, 0, %s); segs.splice(21, 0, %s);
      await DB.put('sessions', { id: 'R', title: '刚录的', courseId: 'c', startedAt: now - 600000, endedAt: now - 300000, duration: 300, hasAudio: true, segments: segs, highlights: [], glossary: {},
        confused: [{ t: 30, near: 'Resume point 4 about supply.' }] });
      for (let k = 0; k < 5; k++) await DB.put('audio', { id: 'R_000' + k, sessionId: 'R', idx: k, blob: new Blob([new Int16Array(16000 * 60)]) });
      await DB.put('notes', { id: 'n2', courseId: 'c', title: '接着录的笔记', markdown: '# x', createdAt: now });
      await linkSession(await DB.get('notes', 'n2'), 'R');
      location.hash = 'session-R';
    }""" % (GAP % ('g1', 66), GAP % ('g2', 136)))
    p.wait_for_function("document.querySelector('#s-title')?.textContent === '刚录的'")
    assert not p.is_disabled('#s-rename') and not p.is_disabled('#s-editmode') and p.locator('#s-recnow').count() == 0
    Fake.audio_delay = 6   # 每处空档 Gemini 要 6 秒：两处一共要十几秒
    click('#s-gapall')
    p.wait_for_function("Retranscribe.busy('R')")
    run("location.hash='desk-n2'")
    wait('#dk-rtabs [data-r="live"]')
    click('#dk-rtabs [data-r="live"]')
    wait('#dk-start')
    p.wait_for_function("document.querySelector('#dk-startmode')?.textContent.includes('接着')")
    run("window.__toasts.length = 0")
    t0 = time.time()
    click('#dk-start')
    p.wait_for_function("!!(State.live && State.live.record && State.live.record.id === 'R')", timeout=4000)
    assert time.time() - t0 < 4, '接着录被补转挡住了'
    assert not run("Retranscribe.busy('R')") and any('没补完的那一处先停下了' in x for x in run('window.__toasts')), run('window.__toasts')
    assert sum(1 for g in run("DB.get('sessions','R')")['segments'] if g.get('gap')) == 2, '被停下的补转不该改动转写'
    Fake.audio_delay = 0
    # 正在接着录的这一段：回看页上改名 / 修改转写 / 用中文重讲先不让点，并写明原因（改了会被录音的自动保存冲掉）
    run("location.hash='session-R'")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === '刚录的'")
    wait('#s-recnow')
    assert '正在接着录' in text('#s-recnow')
    assert p.is_disabled('#s-rename') and p.is_disabled('#s-editmode') and p.is_disabled('[data-cf-ex]')
    assert not p.is_visible('#s-fix') and p.locator('[data-gapfix]').count() == 0
    assert not p.is_disabled('#s-ask'), '速览和问这段录音照常能用'
    run("async () => { await State.live.save(); }")
    assert run("DB.get('sessions','R')")['title'] == '刚录的'
    run("async () => { try { await State.live.stop(); } catch (e) {} State.live = null; location.hash = 'home'; }")
    run("location.hash='session-R'")
    p.wait_for_function("document.querySelector('#s-title')?.textContent === '刚录的' && !document.querySelector('#s-recnow')")
    assert not p.is_disabled('#s-rename') and not p.is_disabled('#s-editmode')
    print('OK 接着录优先于补转（补转直接停下、转写不动）；正在接着录的那段在回看页不让改名 / 改转写 / 重讲')

    # ---------- 10) 手机宽度的工作台只显示一栏时占满屏幕宽度 ----------
    p.set_viewport_size({'width': 390, 'height': 844})
    run("location.hash='desk-n2'")
    wait('#dk-cols .dcol:not([hidden])')
    p.wait_for_timeout(500)
    if not p.is_visible('#dk-rtabs [data-r="live"]'):   # 切到右栏（翻译 / AI）：它记的宽度比例是 0.85，以前只占八成多
        click('.dk-toggles [data-col="right"]')
        p.wait_for_timeout(400)
    assert p.is_visible('#dk-rtabs [data-r="live"]')
    one = run("""() => {
      const cols = document.querySelector('#dk-cols'), vis = [...cols.querySelectorAll('.dcol')].filter(c => !c.hidden && c.getClientRects().length);
      const cs = getComputedStyle(cols), inner = cols.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
      return { n: vis.length, w: vis[0] ? vis[0].getBoundingClientRect().width : 0, inner, stacked: cols.classList.contains('stacked'), tpl: cols.style.gridTemplateColumns };
    }""")
    assert one['n'] == 1 and one['w'] >= one['inner'] - 2, f'手机上工作台这一栏没占满：{one}'
    p.set_viewport_size({'width': 1280, 'height': 900})
    print('OK 手机宽度的工作台单栏占满宽度')

    assert not errors, errors
    leaked = [u for u in blocked if any(h in u for h in AI_HOSTS)]
    assert not leaked, leaked
    print('OK 第二轮复查的回归全程无脚本异常，没有任何请求发向真实的 AI 服务')
    ctx.close()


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
                check(browser, f'http://127.0.0.1:{server.server_port}/')
                check2(browser, f'http://127.0.0.1:{server.server_port}/')
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
