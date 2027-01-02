"""2.11 问 AI 的新界面：滚动、分析过程、范围、出处、停止和断流、老聊天记录、三种地方三种宽度。

无头 Chromium，每段一个全新的临时上下文；本地服务器只听 127.0.0.1，发往外网的请求一律拦掉。数据全是编的，key 是占位字符串。
两家 AI 都是本地假的，照剧本走（Say.script）：想一段、写一段、停下来等测试放行、半路断线。
画表格和公式的库走 CDN：本机有现成的（../cdn 里的 marked、purify）就用，没有就跳过和它们有关的两条，并且写出来。

  python3 -B tools/check_chat_ui.py              全跑
  python3 -B tools/check_chat_ui.py check_scroll 只跑一段
"""
import json
import re
import sys
import time
from functools import partial
from http.server import ThreadingHTTPServer
from threading import Event, Thread
from playwright.sync_api import sync_playwright

import check_features as F
from check_features import AI_HOSTS, ROOT

KEY = 'test-key-not-real'
LIBS = ROOT.parent / 'cdn'
HAS_LIBS = (LIBS / 'marked.min.js').exists() and (LIBS / 'purify.min.js').exists()


class Say:
    """假 AI 的剧本（测试线程和服务器线程共用）。一步一个：('think', 文字) ('text', 文字) ('wait', 名字) ('hush', 名字) 连心跳都没有地等 ('drop',) 网络断了 ('end',) 没说写完就结束 ('http', 状态码, 报错)"""
    script = [('text', '这是本地假接口的回答。')]
    gates = {}
    log = []        # 收到的请求：(哪家, 请求体)
    delay = 0.004
    size = 12       # 一次吐几个字

    @classmethod
    def play(cls, *script):
        cls.script, cls.gates = list(script), {x[1]: Event() for x in script if x[0] in ('wait', 'hush')}

    @classmethod
    def go(cls, name):
        cls.gates[name].set()


class Handler(F.Handler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)) or b'{}')
        who = 'claude' if self.path.startswith('/__fake/claude') else 'deepseek' if self.path.startswith('/__fake/deepseek') else ''
        Say.log.append((who, body))
        try:
            self.claude(body) if who == 'claude' else self.deepseek(body) if who else self.reply(200, {})
        except (BrokenPipeError, ConnectionResetError):
            pass   # 页面那边点了「停止」

    def begin(self):
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
        if ('drop',) in Say.script:
            self.send_header('Content-Length', '99999999')   # 说好的长度没给够就断开：页面那边是真的「网络断了」
        self.end_headers()

    def put(self, text):
        self.wfile.write(text.encode())
        self.wfile.flush()
        time.sleep(Say.delay)

    def steps(self, ping):
        """照剧本走；等放行的时候每 0.1 秒发一下心跳，页面那边断开了就不等了"""
        for step in Say.script:
            if step[0] in ('wait', 'hush'):
                gate = Say.gates[step[1]]
                for _ in range(200):
                    if gate.wait(0.1):
                        break
                    if step[0] == 'wait':
                        ping()
            elif step[0] in ('think', 'text'):
                for i in range(0, len(step[1]), Say.size):
                    yield step[0], step[1][i:i + Say.size]
            else:
                yield step[0], step[1:]

    def deepseek(self, body):
        if Say.script[0][0] == 'http':
            return self.reply(Say.script[0][1], {'error': {'message': Say.script[0][2]}})
        self.begin()
        ev = lambda o: self.put('data: ' + json.dumps(o, ensure_ascii=False) + '\n\n')
        for kind, x in self.steps(lambda: self.put(': keep-alive\n\n')):
            if kind in ('drop', 'end'):
                return
            ev({'choices': [{'delta': {'reasoning_content' if kind == 'think' else 'content': x}}]})
        ev({'choices': [{'delta': {}, 'finish_reason': 'stop'}], 'usage': {'prompt_tokens': 10, 'completion_tokens': 5, 'total_tokens': 15}})
        self.put('data: [DONE]\n\n')

    def claude(self, body):
        """思考摘要要等那一段想完才一次送到；没要求给摘要（thinking.display）的，思考内容是空的"""
        if Say.script[0][0] == 'http':
            return self.reply(Say.script[0][1], {'type': 'error', 'error': {'type': Say.script[0][2], 'message': Say.script[0][3]}, 'request_id': 'req_fake'})
        self.begin()
        shown = (body.get('thinking') or {}).get('display') == 'summarized'
        ev = lambda kind, **d: self.put(f'event: {kind}\ndata: {json.dumps({"type": kind, **d}, ensure_ascii=False)}\n\n')
        ev('message_start', message={'id': 'm', 'type': 'message', 'role': 'assistant', 'model': body['model'], 'content': [], 'stop_reason': None, 'stop_sequence': None, 'usage': {'input_tokens': 10, 'output_tokens': 1}})
        now, i, held = '', -1, ''

        def close():
            if now == 'think':
                if shown:
                    ev('content_block_delta', index=i, delta={'type': 'thinking_delta', 'thinking': held})
                ev('content_block_delta', index=i, delta={'type': 'signature_delta', 'signature': 'fake'})
            if now:
                ev('content_block_stop', index=i)
        for kind, x in self.steps(lambda: ev('ping')):
            if kind in ('drop', 'end'):
                return
            if kind != now:
                close()
                now, i, held = kind, i + 1, ''
                ev('content_block_start', index=i, content_block={'type': 'thinking', 'thinking': '', 'signature': ''} if kind == 'think' else {'type': 'text', 'text': ''})
            if kind == 'think':
                held += x
            else:
                ev('content_block_delta', index=i, delta={'type': 'text_delta', 'text': x})
        close()
        ev('message_delta', delta={'stop_reason': 'end_turn', 'stop_sequence': None}, usage={'output_tokens': 20})
        ev('message_stop')


INIT = F.INIT.replace('const MAP = [', "const MAP = [['https://api.anthropic.com/v1/messages', '/__fake/claude'], ")

# 五段录音（最长的一段 1,125 句、分了 6 段）、两份笔记、两份课件
SEED = r"""async () => {
  const day = (m, d, h = 10) => new Date(2026, m - 1, d, h, 0).getTime();
  await DB.put('courses', { id: 'c', name: 'ACC1010 会计原理', code: 'ACC1010', createdAt: day(2, 1), glossary: [] });
  const CH = [['回顾上周：折旧和账面价值', 0, 142], ['什么时候要减值：内外部迹象', 860, 118], ['可收回金额怎么算', 1325, 196], ['例题：一台机器的减值', 2490, 205], ['商誉减值和现金产生单位', 3760, 248], ['作业 2 要求和期末提醒', 5895, 216]];
  const SAID = { 1325: ['The recoverable amount is what you can get back from the asset, either by selling it or by using it.', '可收回金额就是你能从这项资产里拿回多少，要么卖掉，要么接着用。'],
    1450: ['You always take the higher of the two, because a rational manager would pick whichever gives more.', '两个里永远取高的，理性的管理者会选拿得多的那个。'],
    2585: ['If we sell it today we get seventy-two, minus three thousand to dismantle and ship it.', '今天卖掉能拿七万二，再减三千拆机和运输。'],
    2670: ['Thirty thousand a year for three years, and we discount it at ten percent.', '每年三万，一共三年，按百分之十折现。'],
    2838: ['The difference goes to profit or loss. Please do not net it against revenue.', '差额计入当期损益，别拿去冲减收入。'],
    6022: ['Forty marks out of a hundred in the final exam are calculations, and you must show your workings.', '期末一百分里有四十分是计算，一定要写出步骤。'] };
  const TALK = ['So we look at the asset and ask whether its carrying amount is still right.', 'This is the part that students usually mix up in the exam.', 'Think about the cash flows the asset will bring in from now on.', 'Let us write that down and move to the next line.', 'The balance sheet shows the lower number after this step.'];
  const ZH = ['我们看着这项资产，问它的账面价值还对不对。', '考试里大家通常就是在这里弄混的。', '想一想这项资产以后能带来的现金流。', '把这一步写下来，再看下一行。', '做完这一步，资产负债表上显示的是较低的那个数。'];
  const lecture = (id, chapters, end, said, zh) => { const out = [];
    chapters.forEach(([, a, n], k) => { const b = k + 1 < chapters.length ? chapters[k + 1][1] : end, ts = Array.from({ length: n }, (_, i) => a + Math.floor(i * (b - a) / n));
      Object.keys(said).map(Number).filter(t => t >= a && t < b && !ts.includes(t)).forEach(t => { let j = 1; while (j < n - 1 && ts[j + 1] <= t) j++; ts[j] = t; });
      ts.forEach((t, i) => { const s = said[t]; out.push({ id: id + out.length, t, en: s ? s[0] : TALK[(i + k) % 5], zh: s ? s[1] : zh ? ZH[(i + k) % 5] : '', status: 'done' }); }); });
    return out; };
  const brief = ch => ({ v: 1, at: 1, tldr: '这节课讲资产减值：什么时候要做、可收回金额怎么算、商誉为什么不一样。', chapters: ch.map(([title, t]) => ({ t, title, gist: '老师带着做了一遍' })), points: [{ t: 1325, text: '可收回金额取两个数里较大的那个' }, { t: 1450, text: '理性的管理者会选拿得多的' }, { t: 2838, text: '减值计入当期损益' }], todos: [{ t: 6000, kind: '作业', text: '下周五前交作业 2' }], terms: [{ en: 'recoverable amount', zh: '可收回金额' }, { en: 'goodwill', zh: '商誉' }], questions: ['可收回金额怎么算？'] });
  const put = (id, title, m, d, ch, end, said, more) => DB.put('sessions', Object.assign({ id, title, courseId: 'c', startedAt: day(m, d), duration: end, hasAudio: false, glossary: {}, highlights: [], confused: [], segments: lecture(id, ch, end, said, true) }, more));
  const w9 = CH.map(x => x.slice());
  await put('w5', '第 5 周 折旧', 2, 14, [['折旧', 0, 987]], 6720, { 300: ['Depreciation spreads the cost over the useful life.', '折旧把成本摊到使用年限里。'] });
  await put('w6', '第 6 周 存货计价', 2, 21, [['存货', 0, 519]], 3480, { 600: ['FIFO means first in, first out.', '先进先出就是先买的先卖。'] }, { brief: brief([['先进先出', 0], ['加权平均', 1700]]) });
  await put('w7', '第 7 周 作业讲评', 2, 28, [['讲评', 0, 612]], 4080, { 2261: ['Chapter three is not examinable in the final exam, so do not spend your time there.', '第三章期末不考，别把时间花在那儿。'] }, { brief: brief([['作业 1 讲评', 0], ['期末范围', 2100]]) });
  await put('w9', '第 9 周 · 资产减值', 3, 14, w9, 7450, SAID, { brief: brief(w9), confused: [{ t: 1400 }, { t: 2700 }, { t: 3900 }] });
  const pages = n => Array.from({ length: n }, (_, i) => `[第${i + 1}页]\nSlide ${i + 1}: Impairment of assets, IAS 36. Carrying amount versus recoverable amount.`).join('\n\n');
  await DB.put('files', { id: 'f9', courseId: 'c', name: 'Week 9 Impairment.pdf', type: 'application/pdf', status: 'ready', text: pages(24), pages: 24, createdAt: day(3, 14), level: { level: 'medium', why: 'x' } });
  await DB.put('files', { id: 'f5', courseId: 'c', name: 'Week 5 Depreciation.pdf', type: 'application/pdf', status: 'ready', text: pages(27), pages: 27, createdAt: day(2, 14), level: { level: 'medium', why: 'x' } });
  await DB.put('notes', { id: 'n9', courseId: 'c', title: '第 9 周笔记', markdown: '# 资产减值\n\n账面价值高过可收回金额，就要减值。', sourceFileIds: ['f9'], sessionIds: ['w9'], createdAt: day(3, 14, 13), updatedAt: day(3, 14, 13), status: 'done' });
  await DB.put('notes', { id: 'n', courseId: 'c', title: '资产专题笔记', markdown: '# 资产专题\n\n先入账，再折旧，出了问题就减值，最后处置。', sourceFileIds: ['f5', 'f9'], sessionIds: ['w5', 'w6', 'w9'], createdAt: day(3, 15), updatedAt: day(3, 15), status: 'done' });
  Settings.save({ deepseekKey: '%KEY%', textProvider: 'deepseek', autoBrief: false });
  ChatOpt.set({ mode: 'deep', src: 'all', win: 0 });
  await loadCourses(); await route();
}""".replace('%KEY%', KEY)

THINK = '学生问的是可收回金额的算法，还点名要那个机器的例子。先去转写里找：22:05 老师给了定义，24:10 说取较高的那个，例题从 41:30 开始。\n\n把例题的数字抄出来核对一遍。账面价值 90,000。现在卖掉能拿 72,000，拆运费 3,000，所以公允价值减处置费用是 69,000。继续用的话每年 30,000，三年，折现率 10%，加起来是 74,606。\n\n取较大的 74,606，减值 90,000 − 74,606 = 15,394。'
ANSWER = """可收回金额（recoverable amount）就是两个数里**较大**的那个：现在卖掉能拿多少，和继续用下去能赚多少。老师那台机器算出来要减值 **RM 15,394**（录音 22:05）。

### 两个数怎么来

- **公允价值减处置费用**（fair value less costs of disposal）：卖价 72,000，减掉拆机和运费 3,000，是 69,000（录音 43:05）。
- **使用价值**（value in use）：以后每年赚的钱，按 10% 折成今天的钱再加起来（录音 44:30）。

```公式
30,000 ÷ 1.10 + 30,000 ÷ 1.10² + 30,000 ÷ 1.10³ = 74,606
```

### 放到一张表里

| 项目 | 金额（RM） | 怎么来的 |
|---|---:|---|
| 账面价值 carrying amount | 90,000 | 还没减的数 |
| 公允价值减处置费用 | 69,000 | 72,000 − 3,000 |
| 使用价值 | 74,606 | 上面那条算式 |
| **可收回金额** | **74,606** | 取较大的 |
| **减值损失** | **15,394** | 90,000 − 74,606 |

为什么取大的，老师是这么说的（录音 24:10）：

> You always take the higher of the two, because a rational manager would pick whichever gives more.
>
> 两个里永远取高的，理性的管理者会选拿得多的那个。

减值计入当期损益，不能拿去冲减收入，老师专门提醒过（录音 47:18）。这个时间是编的（录音 47:19）。"""
NEXT = '\n\n<追问>公允价值下跌就一定要减值吗？｜减值以后能不能再转回来？｜出一道类似的题让我算</追问>'
QUESTION = '可收回金额到底怎么算？老师那个机器的例子再讲一遍'
DONE = "n => document.querySelectorAll('#chat-log .msg').length === n && !document.querySelector('#chat-log .msg.busy')"


class Page:
    """一个全新的浏览器上下文。close() 顺便查有没有脚本报错、有没有请求想往外发"""
    def __init__(self, browser, base, width=1280, height=900, scheme='light', touch=False, motion='reduce', scale=1):
        self.ctx = browser.new_context(service_workers='block', reduced_motion=motion, locale='zh-CN', color_scheme=scheme, device_scale_factor=scale,
                                       viewport={'width': width, 'height': height}, has_touch=touch, is_mobile=touch)
        self.ctx.add_init_script(INIT)
        self.blocked, self.errors = [], []
        self.ctx.route('**/*', lambda r: self.route(r, base))
        self.p = self.ctx.new_page()
        self.p.set_default_timeout(8000)
        self.p.on('pageerror', lambda e: self.errors.append(str(e)))
        self.p.goto(base + ('?device=ipad' if touch and width > 500 else '?device=phone' if touch else ''), wait_until='load')
        self.p.wait_for_selector('.welcome')
        self.run = self.p.evaluate
        self.run(SEED)
        Say.play(('text', '这是本地假接口的回答。'))

    def route(self, r, base):
        url = r.request.url
        if url.startswith(base):
            return r.continue_()
        name = url.rsplit('/', 1)[-1]
        if HAS_LIBS and name in ('marked.min.js', 'purify.min.js'):
            return r.fulfill(path=str(LIBS / name), content_type='text/javascript')
        self.blocked.append(url)
        r.abort()

    def drawer(self, sid='w9'):
        """录音回看页的「问这段录音」"""
        self.run("h => { location.hash = h; }", 'session-' + sid)
        self.p.wait_for_selector('#s-ask')
        self.p.click('#s-ask')
        self.p.wait_for_selector('#drawer.open #chat-text')

    def shut(self):
        """关抽屉。关了以后旧的内容还留在页面里（藏着），测试里清掉，免得和后面别处的聊天框数混"""
        self.p.click('#dr-x')
        self.p.wait_for_function("document.querySelector('#drawer').hidden")
        self.run("() => { document.querySelector('#drawer').innerHTML = ''; }")

    def course(self):
        self.run("location.hash = 'ask-c'")
        self.p.wait_for_selector('#ak-chat #chat-text')

    def note(self, nid='n'):
        self.run("h => { location.hash = h; }", 'note-' + nid)
        self.p.wait_for_selector('#n-ask')
        self.p.click('#n-ask')
        self.p.wait_for_selector('#drawer.open #chat-text')

    def ask(self, q=QUESTION, n=None):
        """问一句；给了 n 就等到一共 n 条、而且写完了，返回这次发出去的请求体"""
        self.p.fill('#chat-text', q)
        self.p.click('#chat-send')
        if n:
            self.p.wait_for_function(DONE, arg=n)
            return Say.log[-1][1]

    def text(self, sel):
        return self.p.locator(sel).last.inner_text().strip()

    def close(self, what):
        assert not self.errors, self.errors
        assert not [u for u in self.blocked if any(h in u for h in AI_HOSTS)], self.blocked
        self.ctx.close()
        print('OK ' + what)


def sent(body):
    return json.dumps(body, ensure_ascii=False)


def material(body):
    """这次真的交给 AI 的东西：材料和要求都算，这一问和上文不算"""
    return body['messages'][0]['content'] if 'system' not in body else sent(body['system']) + sent(body['messages'][-1])


LOG = "document.querySelector('#chat-log')"
CLAUDE = "Settings.save({ textProvider: 'claude', claudeKey: 'test-key-not-real' })"
FILL = '\n\n'.join(f'第 {i} 段：先看账面价值，再看能拿回多少，两个数里取大的那个，差额就是减值损失，计入当期损益。' for i in range(1, 15))


# ======================================================================
# 滚动：问题钉在顶上，正文往下长，页面不动；点「↓」才跟；一点点往上滚不会被拽回来
# ======================================================================
def check_scroll(browser, base):
    w = Page(browser, base, 1280, 760)
    p, run = w.p, w.run
    w.drawer()
    top = lambda: run(LOG + '.scrollTop')
    gap = lambda: run(f'{LOG}.scrollHeight - {LOG}.scrollTop - {LOG}.clientHeight')
    grown = lambda s: p.wait_for_function("s => document.querySelector('#chat-log').textContent.includes(s)", arg=s)
    w.ask('先垫一问，把消息区撑长', 2)
    parts = [x for i in range(1, 10) for x in (('text', f'{FILL}\n\n放到第{i}截\n\n'), ('wait', str(i)))]
    Say.play(('think', '先找老师的定义。'), *parts, ('text', '最后一句。'))
    w.ask()
    grown('放到第1截')
    p.wait_for_timeout(120)
    q = run("(() => { const q = [...document.querySelectorAll('#chat-log .msg.user')].pop().getBoundingClientRect(); return q.top - document.querySelector('#chat-log').getBoundingClientRect().top; })()")
    assert 0 <= q <= 40, f'刚问的那句话应当钉在消息区顶上，现在离顶 {q}'
    a = top()
    Say.go('1')
    grown('放到第2截')
    p.wait_for_timeout(120)
    assert top() == a and gap() > 300, '默认不跟：正文往下长，页面一动不动'
    assert p.is_visible('.chat-down')
    # 点「↓」：跟着最新的字走
    p.click('.chat-down')
    Say.go('2')
    grown('放到第3截')
    p.wait_for_timeout(120)
    assert gap() <= 2, f'点了「↓」要跟着走，现在离底 {gap()}'
    # 跟着的时候一点点往上滚（触控板一次只有几像素）：不能被拽回去
    box = p.locator('#chat-log').bounding_box()
    p.mouse.move(box['x'] + box['width'] / 2, box['y'] + box['height'] / 2)
    for i, step in enumerate((3, 6, 25, 40)):
        b = top()
        p.mouse.wheel(0, -step)
        p.wait_for_function("b => document.querySelector('#chat-log').scrollTop < b", arg=b)
        p.wait_for_timeout(60)
        c = top()
        Say.go(str(3 + i))
        grown(f'放到第{4 + i}截')
        p.wait_for_timeout(120)
        assert abs(top() - c) <= 1, f'往上滚了 {step}px，又来新字的时候被拽走了：{c} → {top()}'
        if i < 3:   # 滚回底部（往下滚、离底 60px 以内）：接着跟
            for _ in range(40):
                if gap() <= 2:
                    break
                p.mouse.wheel(0, 900)
                p.wait_for_timeout(40)
            p.wait_for_timeout(80)
            assert gap() <= 2
    # 写完的那一下：不跳
    c = top()
    for i in (7, 8, 9):
        Say.go(str(i))
    p.wait_for_function(DONE, arg=4)
    p.wait_for_timeout(150)
    assert abs(top() - c) <= 1, f'写完的那一下页面跳了：{c} → {top()}'
    # 关了再开：停在最后一问的开头，不是最底下，也不是最顶上
    p.click('#dr-x')
    p.wait_for_function("document.querySelector('#drawer').hidden")
    p.click('#s-ask')
    p.wait_for_function("document.querySelectorAll('#drawer.open #chat-log .msg').length === 4")
    p.wait_for_timeout(350)
    q = run("(() => { const q = [...document.querySelectorAll('#chat-log .msg.user')].pop().getBoundingClientRect(); return q.top - document.querySelector('#chat-log').getBoundingClientRect().top; })()")
    assert 0 <= q <= 40 and gap() > 300, f'重新打开要停在最后一问的开头，现在离顶 {q}'
    # 一直跟着走到写完：下面冒出来的「复制 / 重新回答」也要露出来，不用自己再往下滑
    Say.play(('text', FILL + '\n\n' + FILL + '\n\n第三问写到一半'), ('wait', 'z'), ('text', '。写完了。' + NEXT))
    w.ask('第三问', 0)
    grown('第三问写到一半')
    p.click('.chat-down')
    Say.go('z')
    p.wait_for_function(DONE, arg=6)
    p.wait_for_timeout(150)
    assert gap() <= 2, f'跟着走的时候写完了，下面的按钮要露出来，现在离底 {gap()}'
    w.close('滚动：新问题钉在顶上、默认不跟、点「↓」才跟；3 / 6 / 25 / 40px 往上滚都不被拽回；写完不跳，跟着走的跟到底；重新打开停在最后一问')


# ======================================================================
# 输入框：拼音选词的回车不发送；上一个还在写时回车不算停止；自己长高
# ======================================================================
def check_input(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.run
    w.drawer()
    n = len(Say.log)
    assert p.is_disabled('#chat-send'), '没打字时发送是灰的'
    p.fill('#chat-text', '可收回')
    enter = "o => document.querySelector('#chat-text').dispatchEvent(new KeyboardEvent('keydown', Object.assign({ key: 'Enter', bubbles: true, cancelable: true }, o)))"
    for o in ({'isComposing': True}, {'keyCode': 229, 'isComposing': False}):   # 后一种是旧版 Safari：选词那下回车 isComposing 已经是 false
        assert run(enter, o) is True, '拼音选词的回车要留给输入法，不能拦下来'
    p.wait_for_timeout(250)
    assert len(Say.log) == n and p.input_value('#chat-text') == '可收回' and p.locator('#chat-log .msg').count() == 0, '拼音选词的回车被当成发送了'
    # Shift + 回车换行，框跟着长高，最高 168
    h1 = p.locator('#chat-text').bounding_box()['height']
    p.focus('#chat-text')
    for _ in range(3):
        p.keyboard.press('Shift+Enter')
        p.keyboard.type('再加一行')
    h2 = p.locator('#chat-text').bounding_box()['height']
    assert h2 > h1 + 40 and len(Say.log) == n
    p.fill('#chat-text', '很长\n' * 30)
    assert p.locator('#chat-text').bounding_box()['height'] <= 169
    # 正在写的时候按回车：不停止、不发送、字还在
    Say.play(('text', '写到一半'), ('wait', 'a'), ('text', '，写完了。'))
    p.fill('#chat-text', '第一个问题')
    p.keyboard.press('Enter')
    p.wait_for_function("document.querySelector('.msg.busy .msg-body')?.textContent.includes('写到一半')")
    assert p.input_value('#chat-text') == '' and p.get_attribute('#chat-send', 'aria-label') == '停止'
    p.fill('#chat-text', '第二个问题')
    p.keyboard.press('Enter')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('上一个还在写')")
    assert p.locator('.msg.busy').count() == 1 and p.input_value('#chat-text') == '第二个问题' and len(Say.log) == n + 1, '正在写时按回车把它停掉了，或者字丢了'
    Say.go('a')
    p.wait_for_function(DONE, arg=2)
    assert '写到一半，写完了。' in w.text('.msg.assistant .msg-body') and p.input_value('#chat-text') == '第二个问题' and p.is_enabled('#chat-send')
    # 还没发出去就出了意外：要说一声，字还在，不能悄悄没反应
    run("() => { const o = AI.textAI; window.__back = () => { AI.textAI = o; }; AI.textAI = () => { throw new Error('编的意外'); }; }")
    p.click('#chat-send')
    p.wait_for_function("/没能发出这个问题：编的意外/.test(document.querySelector('#toast').textContent)")
    assert p.input_value('#chat-text') == '第二个问题'
    run('window.__back()')
    w.ask('好了再问', 4)
    w.close('输入框：拼音选词的回车不发送，Shift + 回车换行会长高，正在写时按回车不误停、字不丢')


# ======================================================================
# 分析过程：只显示真实发生的事。DeepSeek 边想边出，Claude 想完给一份摘要
# ======================================================================
def check_think(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.run
    w.drawer()
    lb = lambda: w.text('#chat-log .think .lb')
    is_open = lambda: run("[...document.querySelectorAll('#chat-log .think')].pop().classList.contains('open')")
    chat = lambda sid='w9': run("id => DB.get('sessions', id).then(s => s.chat)", sid)
    Say.play(('think', '先找老师的定义，'), ('wait', 'a'), ('think', '再核对例题的数字。'), ('wait', 'b'), ('text', '取两个数里'), ('wait', 'c'), ('text', '大的那个。'))
    w.ask()
    p.wait_for_function("document.querySelector('.busy .think-text')?.textContent.includes('先找老师的定义')")
    assert is_open() and lb().startswith('正在想…') and '再核对' not in w.text('.think-text'), '想的时候展开着，来一段显示一段'
    steps = w.text('.think-steps')
    assert '第 9 周 · 资产减值，全部 1,125 句' in steps and '资产专题笔记' in steps and 'Week 9 Impairment.pdf，第 1–24 页' in steps, steps
    # 减弱动态效果时，「正在想…」不能变成看不见的透明字
    seen = run("(() => { const c = getComputedStyle(document.querySelector('.busy .think .lb')); return [c.color, c.webkitTextFillColor, c.animationName]; })()")
    assert all('rgba(0, 0, 0, 0)' not in x and 'transparent' not in x for x in seen[:2]) and seen[2] == 'none', seen
    p.wait_for_function("/正在想… \\d+ 秒/.test(document.querySelector('.busy .think .lb').textContent)")   # 秒数自己走
    Say.go('a')
    p.wait_for_function("document.querySelector('.busy .think-text').textContent.includes('再核对例题的数字')")
    Say.go('b')
    p.wait_for_function("document.querySelector('.busy .msg-body').textContent.includes('取两个数里')")
    assert not is_open() and re.match(r'想了 \d+ 秒 · 读了 1 段录音', lb()), '正文一开始写，过程自己收成一行：' + lb()
    Say.go('c')
    p.wait_for_function(DONE, arg=2)
    # 收成一行以后点开还看得到全部
    p.click('.think-h')
    assert is_open() and '先找老师的定义，再核对例题的数字。' in w.text('.think-text') and p.get_attribute('.think-h', 'aria-expanded') == 'true'
    pr = chat()[1]['pr']
    assert pr['th'] == '先找老师的定义，再核对例题的数字。' and pr['s'] >= 1 and any('1,125 句' in x[1] for x in pr['st']), pr
    # 字体：过程比正文小、颜色浅，和正文一眼分得开
    f = run("""(() => { const s = q => getComputedStyle(document.querySelector(q)); const a = s('#chat-log .think-text'), b = s('#chat-log .msg-body');
      return [parseFloat(a.fontSize), parseFloat(b.fontSize), a.color, b.color, a.fontFamily === b.fontFamily]; })()""")
    assert f[0] < f[1] and f[2] != f[3] and f[4], f

    # 他自己点过的，正文写起来也不收
    Say.play(('think', '慢慢想'), ('wait', 'a'), ('text', '第一段。'), ('wait', 'b'), ('text', '第二段。'))
    w.ask('再问一个')
    p.wait_for_function("document.querySelector('.busy .think-text')?.textContent.includes('慢慢想')")
    p.click('.busy .think-h')
    assert not is_open()
    p.click('.busy .think-h')
    Say.go('a')
    p.wait_for_function("document.querySelector('.busy .msg-body').textContent.includes('第一段')")
    p.wait_for_timeout(120)
    assert is_open(), '他自己点开的，不能自动收'
    Say.go('b')
    p.wait_for_function(DONE, arg=4)
    assert is_open(), '写完以后也照旧开着'

    # 快速：不思考，但读了什么照样写
    p.click('#chat-how')
    p.click('#chat-mode [data-m="fast"]')
    Say.play(('text', '直接答。'))
    body = w.ask('快速问一个', 6)
    assert body['thinking']['type'] == 'disabled' and lb().startswith('读了 1 段录音') and '想了' not in lb() and not run("[...document.querySelectorAll('.think-text')].pop()?.textContent")
    assert 'th' not in chat()[5]['pr']
    p.click('#chat-how')
    p.click('#chat-mode [data-m="deep"]')

    # 存下来的思考：只留最近 6 条，每条最多 4,000 字（录音会跟着云同步走）
    Say.size = 500
    try:
        Say.play(('think', '想了很久。' * 1200), ('text', '答案。'))
        for i in range(7):
            w.ask(f'连着问 {i}', 8 + i * 2)
    finally:
        Say.size = 12
    th = [len(m['pr'].get('th', '')) for m in chat() if m['role'] == 'assistant']
    assert len([x for x in th if x]) == 6 and all(x for x in th[-6:]) and 3000 < max(th) <= 4100, th
    assert all('st' in m['pr'] for m in chat() if m['role'] == 'assistant'), '读了什么一直留着'
    hist = Say.log[-1][1]['messages'][1:]
    assert '想了很久' not in sent(hist) and '全部 1,125 句' not in sent(hist), '思考和步骤不能进下一问的上文'

    # Claude：想的时候是空的，靠步骤和秒数有动静；想完一次给摘要
    run(CLAUDE)
    w.shut()
    w.drawer('w7')
    Say.play(('think', '先找老师说考什么，再核对。'), ('wait', 'a'), ('text', '第三章不考。'))
    w.ask('期末考什么')
    p.wait_for_function("/正在想… \\d+ 秒/.test(document.querySelector('.busy .think .lb')?.textContent || '')")
    assert is_open() and '全部 612 句' in w.text('.think-steps') and p.is_hidden('.busy .think-text'), '还没有摘要时不编，只有真的读了什么'
    assert Say.log[-1][1]['thinking'] == {'type': 'adaptive', 'display': 'summarized'}
    Say.go('a')
    p.wait_for_function(DONE, arg=2)
    assert not is_open() and re.match(r'想了 \d+ 秒 · 读了 1 段录音', lb()), lb()
    p.click('.think-h')
    assert '先找老师说考什么，再核对。' in w.text('.think-text') and chat('w7')[1]['pr']['th'] == '先找老师说考什么，再核对。'
    p.click('#chat-how')
    p.click('#chat-mode [data-m="fast"]')
    body = w.ask('快速再问', 4)
    assert 'thinking' not in body and p.locator('.think').last.locator('.think-text').count() in (0, 1) and '思考' not in lb()
    w.close('分析过程：DeepSeek 边想边出、Claude 想完给摘要；步骤是真读的；写起来自动收、他点过的不收；最多存 6 条、每条 4,000 字，不进上文')


# ======================================================================
# 停止、断线、没说写完就结束、挂住：写出来的都留着，两家一样
# ======================================================================
def check_halt(browser, base):
    for who in ('deepseek', 'claude'):
        w = Page(browser, base)
        p, run = w.p, w.run
        # 一分半没动静才算挂住：把这个定时缩短，别的定时不动
        short = "() => { const s = window.setTimeout; window.__short = true; window.setTimeout = (f, ms, ...a) => s(f, window.__short && ms >= 30000 ? ms / 100 : ms, ...a); }"
        if who == 'claude':
            run(CLAUDE)
        w.drawer()
        chat = lambda: run("DB.get('sessions','w9').then(s => s.chat)")
        last = lambda: w.text('#chat-log .msg.assistant')
        # 写到一半点停止
        Say.play(('think', '想一下。'), ('text', '前半截已经写出来了'), ('wait', 'a'), ('text', '后半截'))
        w.ask('停止')
        p.wait_for_function("document.querySelector('.busy .msg-body')?.textContent.includes('前半截已经写出来了')")
        p.wait_for_timeout(350)   # 离点发送不到 0.35 秒的算连点，不当成停止（check_hands 里有）
        p.click('#chat-send')
        p.wait_for_function(DONE, arg=2)
        assert '前半截已经写出来了' in last() and '你点了停止，没写完。' in last() and '后半截' not in last(), last()
        assert p.locator('#chat-log [data-act="redo"]').count() == 1 and p.locator('#chat-log [data-act="copy"]').count() == 1
        m = chat()[1]
        assert m['content'] == '前半截已经写出来了' and m['pr']['end'] == 'stop' and not m.get('err') and '没写完' in m['note'], m
        # 还没出字就停
        Say.play(('think', '想'), ('wait', 'a'), ('text', 'x'))
        w.ask('还没写就停')
        p.wait_for_function("(document.querySelector('.busy .think .lb')?.textContent || '').startsWith('正在想')")
        p.wait_for_timeout(350)
        p.click('#chat-send')
        p.wait_for_function(DONE, arg=4)
        assert '就停了' in last() or '停了' in last(), last()
        assert chat()[3]['content'] == '（已停止）' and chat()[3]['err'], chat()[3]
        # 网络断了 / 没说写完就结束：半截留着，说明白，能重新回答
        n = 4
        for kind in ('drop', 'end'):
            Say.play(('text', '断线前写的这半截，'), (kind,))
            n += 2
            w.ask('断线 ' + kind, n)
            assert '断线前写的这半截' in last() and '写到一半断了' in last() and '断了' in last(), (who, kind, last())
            m = chat()[-1]
            assert m['content'].startswith('断线前写的这半截') and m['pr']['end'] == 'fail', m
            assert p.locator('#chat-log .msg-fail [data-act="redo"]').count() == 1
            assert p.locator('#chat-log .msg-fail [data-act="redo-ds"]').count() == (1 if who == 'claude' else 0)
        # 刷新以后还在
        p.reload(wait_until='load')
        w.drawer()
        p.wait_for_function(DONE, arg=n)
        assert '断线前写的这半截' in last() and '写到一半断了' in last() and '你点了停止，没写完。' in p.locator('.msg.assistant').first.inner_text()
        # 重新回答：换掉最后那条；Claude 出错时还能点「用 DeepSeek 重答」，只换这一问，不改设置
        Say.play(('text', '这次答完整了。'))
        p.click('#chat-log .msg-fail [data-act="%s"]' % ('redo-ds' if who == 'claude' else 'redo'))
        p.wait_for_function("document.querySelector('#chat-log').textContent.includes('这次答完整了')")
        p.wait_for_function(DONE, arg=n)
        assert Say.log[-1][0] == 'deepseek' and '写到一半断了' not in last() and len(chat()) == n
        assert run('Settings.load().textProvider') == who
        if who == 'claude':
            assert 'by' not in chat()[-1] and p.locator('.msg.assistant .by').last.inner_text() == 'DeepSeek'
        # 一点动静都没有：自己停下，写出来的留着，说是自动停的
        run(short)
        Say.play(('text', '写到这里就没动静了'), ('hush', 'a'), ('text', 'x'))
        w.ask('挂住', n + 2)
        assert '写到这里就没动静了' in last() and '自动停下了' in last() and '你点了停止' not in last(), last()
        run('() => { window.__short = false; }')
        # 接口报错：说人话，能重新回答；以前答好的不丢
        Say.play(('http', 403, 'permission_error', 'boom') if who == 'claude' else ('http', 500, 'boom'))
        w.ask('报错', n + 4)
        assert '这次没答出来' in last() and p.locator('#chat-log .msg-fail [data-act="redo"]').count() == 1
        # 出错、停掉的不进上文（半截的回答照旧带着）
        Say.play(('text', '好。'))
        hist = sent(w.ask('接着问', n + 6)['messages'])
        assert '（已停止）' not in hist and '出错了' not in hist and '写到一半断了' not in hist, hist[-600:]
        w.close({'deepseek': 'DeepSeek', 'claude': 'Claude'}[who] + '：停止、断线、没说写完就结束、挂住、报错，写出来的半截都留着，刷新还在，能重新回答')


# ======================================================================
# 分析范围：菜单里每一项都真的改变了发出去的材料
# ======================================================================
HI, NET, LATE = 'You always take the higher of the two', 'Please do not net it against revenue', 'Forty marks out of a hundred'   # 24:10（第 3 段）、47:18（第 4 段）、1:40:22（最后一段）
SLIDE, NOTE = 'Slide 7: Impairment of assets', '出了问题就减值，最后处置'


def has(body, *want):
    """want 里的每一句在不在材料里 → 一串 1 / 0"""
    t = material(body)
    return ''.join('1' if x in t else '0' for x in want)


def check_scope(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.run
    pick = lambda k: (p.click('#chat-scope'), p.click(f'#chat-src [data-k="{k}"]'))
    pill = lambda: w.text('#chat-scope').split('\n')[0].strip()
    n = [0]

    def ask(q='问'):
        n[0] += 2
        return w.ask(q, n[0])

    def tick(*rows):
        for i in range(p.locator('.pop-sub .seg-row').count()):
            p.locator('.pop-sub .seg-row input').nth(i).set_checked(i in rows)

    # ---------- 问这段录音 ----------
    w.drawer()
    all5 = (HI, NET, LATE, SLIDE, NOTE)
    assert has(ask(), *all5) == '11111' and pill() == '整节课 1,125 句'
    p.click('#chat-scope')
    assert p.locator('#chat-src .pop-row b').all_inner_texts() == ['整节课', '选一段时间', '不读资料'] and '1,125 句' in w.text('#chat-src [data-k="all"]')
    p.click('#chat-src [data-k="range"]')
    assert p.is_disabled('#chat-range-ok') and p.locator('.pop-sub .seg-row').count() == 6, '还没勾的时候不能点「只读这些」'
    tick(2, 3)
    foot = w.text('.pop-foot span')
    assert '22:05–1:02:40' in foot and '401 句' in foot, '挨着的两段自动并成一段，句数是真数出来的：' + foot
    tick(2)
    assert '22:05–41:30' in w.text('.pop-foot span')
    p.click('#chat-range-ok')
    assert p.is_hidden('#chat-pop-scope') and pill() == '22:05–41:30'
    body = ask('只问这一段')
    assert has(body, *all5) == '10011', '选了第 3 段：前后别的段都不能带'
    assert '22:05' in material(body) and '速览' in material(body) and '这节课讲资产减值' not in material(body), '速览也只带这一段的；整节课的总结不带'
    assert w.text('#chat-log .q-scope') == '范围：22:05–41:30' and '其余的没读' in p.locator('.think-steps').last.text_content()
    saved = run("DB.get('sessions','w9').then(s => s.chat.at(-2).scope)")
    assert saved == {'k': 'range', 'label': '22:05–41:30'}, saved
    # 不挨着的两段
    p.click('#chat-scope')
    p.click('#chat-src [data-k="range"]')
    assert p.locator('.pop-sub .seg-row input').nth(2).is_checked(), '再打开时上次勾的还勾着'
    tick(2, 5)
    p.click('#chat-range-ok')
    assert has(ask(), *all5) == '10111' and pill().startswith('2 段 · ')
    # 课件关掉
    p.click('#chat-scope-off')
    assert pill() == '整节课 1,125 句'
    p.click('#chat-scope')
    p.click('#chat-docs')
    p.keyboard.press('Escape')
    assert has(ask(), *all5) == '11100' and '不带课件' in pill()
    # 不读资料
    pick('none')
    body = ask()
    assert has(body, *all5) == '00000' and '<材料>' not in material(body) and pill() == '不读资料'
    # 只在这个聊天框里有效：关了再开回到整节课
    p.click('#chat-scope-off')
    pick('range')
    tick(0)
    p.click('#chat-range-ok')
    p.click('#dr-x')
    p.wait_for_function("document.querySelector('#drawer').hidden")
    p.click('#s-ask')
    p.wait_for_function("document.querySelector('#drawer.open #chat-scope')?.textContent.startsWith('整节课')")
    w.shut()
    print('OK 范围 · 问这段录音：整节课、按分段勾、不挨着的两段、不带课件、不读资料，发出去的材料都跟着变；关了再开回到整节课')

    # ---------- 没整理过速览的录音：前半节 / 后半节，或者自己填 ----------
    w.drawer('w5')
    n[0] = 0
    early, late = 'Depreciation spreads the cost', "t => DB.get('sessions','w5').then(s => s.segments.filter(g => g.t >= t[0] && g.t < t[1]).length)"
    p.click('#chat-scope')
    p.click('#chat-src [data-k="range"]')
    assert p.locator('.pop-sub .seg-row span').all_inner_texts() == ['前半节', '后半节']
    for a, b, want in (('5', '4', '结束要比开始晚'), ('abc', '', '时间写成 22:05 这样')):
        p.fill('#chat-from', a)
        p.fill('#chat-to', b)
        assert want in w.text('.pop-foot span') and p.is_disabled('#chat-range-ok')
    p.fill('#chat-from', '5')      # 只写「5」当成 5 分钟
    p.fill('#chat-to', '10:00')
    k = run(late, [300, 600])
    assert '5:00–10:00' in w.text('.pop-foot span') and f'{k} 句' in w.text('.pop-foot span'), w.text('.pop-foot span')
    p.click('#chat-range-ok')
    body = ask()
    assert early in material(body) and len(re.findall(r'\[\d+:\d\d(?::\d\d)?\]', material(body).split('## 课堂录音转写')[-1])) == k, '只带填的那一截'
    pick('range')
    tick(1)
    assert p.input_value('#chat-from') == '', '打了勾，填的时间就清掉'
    p.click('#chat-range-ok')
    assert early not in material(ask())
    w.shut()
    print('OK 范围 · 没有分段的录音：前半节 / 后半节，自己填时间（填错了说清楚）')

    # ---------- 笔记页：全部资料 / 挑几段录音 / 只看笔记和课件 ----------
    w.note('n')
    n[0] = 0
    five = (early, 'FIFO means first in', HI, SLIDE, NOTE)
    assert has(ask(), *five) == '11111'
    pick('pick')
    tick(1)   # 从新到旧排：第 9 周、第 6 周、第 5 周
    assert '519 句' in w.text('.pop-foot span')
    p.click('#chat-range-ok')
    assert has(ask(), *five) == '01011', '只挑了第 6 周那段'
    pick('docs')
    assert has(ask(), *five) == '00011'
    pick('all')
    assert has(ask(), *five) == '11111'
    w.shut()
    print('OK 范围 · 笔记页：全部资料、挑几段录音、只看笔记和课件')

    # ---------- 课程页：整门课 / 挑几节课细读 ----------
    w.course()
    p.wait_for_function("document.querySelector('#chat-scope').textContent.includes('4 段录音')")
    n[0] = 0
    mid = "This is the part that students usually mix up in the exam."
    body = ask('量子力学是什么')
    assert material(body).count(mid) < 30, '整门课只带速览和搜到的几句，不是全部转写'
    pick('pick')
    tick(0, 1)   # 第 9 周、第 7 周
    assert '2 节 · 1,737 句' in w.text('.pop-foot span') and '装得下' in w.text('.pop-foot span'), w.text('.pop-foot span')
    p.click('#chat-range-ok')
    assert pill() == '细读 2 节'
    Say.play(('text', '第三章不考（录音3 37:41），计算占 40 分（录音4 1:40:22），编的（录音4 1:40:23）。'))
    body = ask('期末考什么')
    t = material(body)
    assert t.count(mid) > 300 and LATE in t and 'Chapter three is not examinable' in t and 'FIFO means first in' not in t, '挑的两节逐句全读，没挑的不带'
    assert '### 录音3 · ' in t and '### 录音4 · ' in t
    step = p.locator('.think-steps').last.text_content()
    assert '1,125 句' in step and '612 句' in step, step
    assert [x.strip() for x in p.locator('.msg.assistant').last.locator('.tref').all_inner_texts()] == ['2/28 · 37:41', '3/14 · 1:40:22'], '细读的那几节，出处照样能点'
    Say.play(('text', '好。'))
    print('OK 范围 · 课程页：整门课只带速览和搜到的原话；挑几节课细读就逐句全带，出处能点')

    # ---------- 上课工作台：只看笔记和课件；重点看最近 N（正在录音时） ----------
    run("""() => {
      const segs = Array.from({ length: 60 }, (_, i) => ({ id: 'L' + i, t: i * 10, en: i === 58 ? 'What is the recoverable amount here?' : 'Live line number ' + i, zh: '', status: 'done' }));
      State.live = { id: 'L', record: { id: 'L', title: '正在录', segments: segs }, course: State.courses.find(c => c.id === 'c'), noteId: 'n9', segments: segs, draftEn: '', elapsed: () => 600, stop() {} };
      location.hash = 'desk-n9';
    }""")
    p.wait_for_selector('#dk-rtabs [data-r="chat"]')
    p.click('#dk-rtabs [data-r="chat"]')
    p.wait_for_selector('#dk-right #chat-text')
    n[0] = 0
    FOC = '就是上面录音的最后一小段'
    Say.play(('text', '老师在（录音 24:10）说过。\n\n<追问>再来一个？</追问>'))
    body = ask()
    assert has(body, HI, 'Live line number 3', FOC) == '110', '正在录的也算在全部资料里'
    assert p.locator('#dk-right .tref').count() == 0 and p.locator('#dk-right .msg-next').count() == 0 and '追问' not in material(body)[-900:], '上课时时间不做成能点的，也不给追问'
    p.click('#chat-scope')
    p.click('#chat-win [data-w="60"]')
    p.keyboard.press('Escape')
    t = material(ask())
    assert FOC in t and 'Live line number 3' in t and t.split(FOC)[1].count('Live line number') <= 7, '重点看最近 1 分钟：最后再单独列一遍，前面的照样读'
    pick('docs')
    assert has(ask(), HI, 'Live line number 3', FOC, SLIDE) == '0001'
    # 常驻的「老师刚才问了什么」：不管范围选了什么，只读老师最近讲的
    p.click('#dk-right .chat-teacher')
    n[0] += 2
    p.wait_for_function(DONE, arg=n[0])
    t = material(Say.log[-1][1])
    assert 'What is the recoverable amount here?' in t and 'Live line number 3 ' not in t and HI not in t and '老师刚才问了什么' in w.text('.msg.user')
    run('() => { State.live = null; }')
    w.close('范围 · 工作台：正在录的也读；重点看最近一分钟；只看笔记和课件；「老师刚才问了什么」只读最近的')


# ======================================================================
# 回答里的时间：和句子开头一秒不差才能点；先看原话，再决定要不要去听
# ======================================================================
def check_times(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.run
    w.drawer()
    p.wait_for_function("document.querySelector('.chat-scope').textContent.includes('1,125 句')")
    Say.play(('text', ANSWER + NEXT))
    w.ask(QUESTION, 2)
    tr = p.locator('.msg.assistant .tref')
    assert [x.strip() for x in tr.all_inner_texts()] == ['22:05', '43:05', '44:30', '24:10', '47:18'], '对得上某一句开头的才能点，差一秒的 47:19 不能：' + str(tr.all_inner_texts())
    assert '（录音 47:19）' in w.text('.msg-body') and '（录音 22:05）' not in w.text('.msg-body')
    assert '提醒过。' in w.text('.msg-body').replace('\n', ''), '句号挪到时间前面'
    assert p.locator('.msg-body .nb').all_inner_texts() == ['24:10：'], '冒号跟着时间走，不会自己掉到下一行开头'
    assert p.locator('.msg-next [data-next]').count() == 3
    # 点时间：先看这一句的原话和翻译，页面不跳
    at = run('location.hash')
    tr.nth(3).click()
    p.wait_for_selector('.quote-pop')
    pop = w.text('.quote-pop')
    assert '24:10' in pop and HI in pop and '两个里永远取高的' in pop and '跳到这句' in pop, pop
    assert run('location.hash') == at and p.get_attribute('#s-tabs', 'data-tab') == 'brief' and tr.nth(3).get_attribute('aria-expanded') == 'true'
    b = run("(() => { const a = document.querySelector('.quote-pop').getBoundingClientRect(), l = document.querySelector('#chat-log').getBoundingClientRect(); return [a.left - l.left, l.right - a.right, a.top - l.top, l.bottom - a.bottom]; })()")
    assert all(x >= -1 for x in b), f'原话卡片伸到消息区外面了：{b}'
    p.keyboard.press('Escape')
    assert p.locator('.quote-pop').count() == 0 and p.is_visible('#drawer.open'), 'Esc 先关原话卡片，抽屉还在'
    # 用键盘：回车打开，焦点进到按钮上，Esc 退回原来那个时间
    tr.nth(0).focus()
    p.keyboard.press('Enter')
    p.wait_for_selector('.quote-pop')
    assert run("document.activeElement.dataset.hear") == 'w9'
    p.keyboard.press('Escape')
    assert run("document.activeElement.textContent").strip() == '22:05'
    # 出处：不重复、按时间排，一张卡一句原话
    assert w.text('[data-act="src"]') == '出处 5'
    p.click('[data-act="src"]')
    p.wait_for_selector('.src-list .src')
    assert p.locator('.src-list .src b').all_inner_texts() == ['22:05', '24:10', '43:05', '44:30', '47:18'] and NET in w.text('.src-list')
    # 复制的是原文
    run("() => { window.__clip = []; navigator.clipboard.writeText = t => { window.__clip.push(t); return Promise.resolve(); }; }")
    p.click('[data-act="copy"]')
    p.wait_for_function('window.__clip.length === 1')
    assert run('window.__clip[0]') == ANSWER
    if HAS_LIBS:
        # 公式是一块居中的字，表格、引用都画出来了，没有留下 ** 和 ```
        x = run("(() => { const b = document.querySelector('.msg-body'); return [b.querySelector('pre.fx')?.textContent.trim(), b.querySelectorAll('table tr').length, b.querySelectorAll('blockquote').length, b.querySelectorAll('h3, h4').length, /\\*\\*|```|###/.test(b.textContent)]; })()")
        assert x[0] and '74,606' in x[0].replace('\u00a0', ' ') and x[1:] == [6, 1, 2, False], x
    # 点「跳到这句」：切到「转写」标签、停在那一句
    p.click('.src-list .src >> nth=1 >> [data-hear]')
    p.wait_for_function("document.querySelector('#s-tabs').dataset.tab === 'text'")
    p.wait_for_function("(t => t && t.includes('You always take the higher'))(document.querySelector('#s-caps .cap.flash-hit')?.textContent)")
    # 本机存着录音：按钮写「从这里听」
    run("async () => { await DB.put('audio', { id: 'a1', sessionId: 'w9', idx: 0, t: 0, blob: new Blob(['x']) }); await DB.patch('sessions', 'w9', s => { s.hasAudio = true; }); }")
    tr.nth(0).click()
    p.wait_for_selector('.quote-pop')
    assert '从这里听' in w.text('.quote-pop')
    p.keyboard.press('Escape')
    # 从转写里选一句去问：引用带着录音时间
    run("document.dispatchEvent(new CustomEvent('tkb-ask', { detail: { text: 'You always take the higher of the two', t: 1450 } }))")
    p.wait_for_selector('#chat-quote:not([hidden])')
    assert w.text('#chat-quote span').startswith('24:10 ')
    Say.play(('text', '好。'))
    w.ask('这句什么意思', 4)
    assert Say.log[-1][1]['messages'][-1]['content'].startswith('关于这段（录音 24:10）：「You always') and w.text('.q-tx') == '这句什么意思' and HI in w.text('.q-ref')
    # 几个时间连着的：句号挪到第一个前面，不能插到两个时间中间
    Say.play(('text', '他讲过（录音 22:05、43:05）。算出来是 **15,394**（录音 44:30）。又说（录音 47:18），对。'))
    w.ask('再问', 6)
    assert re.sub(r'\s', '', w.text('.msg-body')) == '他讲过。22:0543:05算出来是15,394。44:30又说47:18，对。' and p.locator('.msg-body').last.locator('.nb').all_inner_texts() == ['47:18，'], w.text('.msg-body')
    w.close('时间：差一秒就不能点；点了先看原话，再跳到转写那一句；出处清单不重复；复制的是原文；选中的句子带着时间去问'
            + ('；公式、表格、引用都画得出来' if HAS_LIBS else '（这台机器没有画表格的库，公式和表格没查）'))


# ======================================================================
# 没读全要说、点一下只问那一段；改了范围再重新回答；重答失败不丢原来那条；读屏
# ======================================================================
def check_more(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.run
    # 三段录音加起来超过一次能带的上限：较早的那段放不下
    run("""async () => { for (const id of ['w5', 'w6', 'w9']) await DB.patch('sessions', id, s => { s.segments.forEach((g, i) => { g.en = ('sentence ' + id + ' ' + i + ' ').padEnd(id === 'w5' ? 260 : 120, 'x'); }); }); }""")
    w.note('n')
    p.fill('#chat-text', '三段串起来讲')
    Say.play(('text', '只根据后两段讲的。'))
    body = w.ask('三段串起来讲', 2)
    m = run("DB.get('notes', 'n').then(n => n.chat[1].pr)")
    assert m.get('miss') and m['miss'][0]['sid'] == 'w5' and '没读' in w.text('.msg-miss') and p.locator('.think .lb.warn').count() == 1, m
    lost = m['miss'][0]
    assert f"sentence w5 {987 - 1} " in material(body) and 'sentence w5 0 ' not in material(body), '写着没读到的就是真没给'
    assert p.locator('.msg-miss [data-miss]').count() == len(m['miss'])
    n = len(Say.log)
    p.click('.msg-miss [data-miss]')
    p.wait_for_function("document.querySelector('#chat-text').value === '三段串起来讲'")
    assert len(Say.log) == n and '第 5 周' in w.text('#chat-scope'), '只换范围、把问题放回去，不自动发'
    p.click('#chat-send')
    p.wait_for_function(DONE, arg=4)
    t = material(Say.log[-1][1])
    assert 'sentence w5 0 ' in t and 'sentence w9 ' not in t and f"sentence w5 {lost['n'] - 1} " in t
    step = p.locator('.think-steps').last.text_content()
    assert re.search(r'第 5 周 折旧 0:00–[\d:]+，%d 句，其余的没读' % lost['n'], step) and '全部' not in step, '只读了一截就不能写「全部」：' + step
    # 改了范围再点「重新回答」：按现在选着的读
    p.click('#chat-scope')
    p.click('#chat-src [data-k="docs"]')
    p.click('#chat-log [data-act="redo"]')
    p.wait_for_function("document.querySelectorAll('.think-steps').length === 2 && ![...document.querySelectorAll('.think-steps')].pop().textContent.includes('录音')")
    p.wait_for_function(DONE, arg=4)
    assert 'sentence w5' not in material(Say.log[-1][1]) and w.text('.q-scope') == '范围：笔记和课件'
    # 重新回答没成：原来那条放回去，说一声
    Say.play(('http', 500, 'boom'))
    p.click('#chat-log [data-act="redo"]')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('原来的回答还在')")
    p.wait_for_function(DONE, arg=4)
    assert '只根据后两段讲的。' in w.text('.msg.assistant .msg-body') and len(run("DB.get('notes', 'n').then(n => n.chat)")) == 4
    # 读屏：收起来的过程读不到也 Tab 不进去；状态只念阶段，不念秒数
    k = run("(() => { const t = [...document.querySelectorAll('.think')].pop(), i = t.querySelector('.think-in'); return [t.querySelector('.think-h').getAttribute('aria-expanded'), i.inert || i.hasAttribute('inert')]; })()")
    assert k == ['false', True], k
    Say.play(('think', '想'), ('wait', 'a'), ('text', '好。'))
    w.ask('读屏')
    p.wait_for_function("document.querySelector('#chat-say').textContent === '正在想'")
    Say.go('a')
    p.wait_for_function("document.querySelector('#chat-say').textContent === '回答写完了'")
    assert p.get_attribute('#chat-say', 'role') == 'status'
    w.close('没读到的写清楚是哪段、真的没给，点「只问这一段」换范围不自动发；重新回答按现在的范围；重答失败原来的还在；读屏只念阶段')


# ======================================================================
# 老聊天记录、新对话
# ======================================================================
OLD = r"""async () => {
  const t = Date.now() - 9e6;
  await DB.patch('sessions', 'w9', s => { s.chat = [
    { role: 'assistant', content: '孤零零的一条回答。', t: t - 9, note: '读了：录音 1 段 1125 句（全部） · 快速' },
    { role: 'user', content: '老师强调了哪些重点？', t }, { role: 'assistant', content: '取较大的（录音 24:10），差不多在 47:20 说别冲减收入。', t: t + 1, note: '读了：这节课的速览、录音 1 段 1125 句（全部） · 详细思考', by: 'Claude Sonnet 5.6', next: ['还有呢？'] },
    { role: 'user', content: '再讲讲商誉', t: t + 2 }, { role: 'assistant', content: '（出错了：网络断了，过一会儿再问一次）', t: t + 3, err: true },
    { role: 'user', content: '连着问了两句', t: t + 4 },
    { role: 'user', content: '关于这段：「The recoverable amount is what you can get back.」\n这句是什么意思？', t: t + 5 }, { role: 'assistant', content: '意思是你能从资产里拿回', t: t + 6, note: '读了：录音 1 段 1125 句（全部） · 已停止，没写完' },
    { role: 'user', content: '算了', t: t + 7 }, { role: 'assistant', content: '（已停止）', t: t + 8, err: true },
    { role: 'user', content: '没有 t 的', }, { role: 'assistant', content: '**最老的**记录，连 note 都没有。' },
  ]; });
}"""


def check_old(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.run
    run(OLD)
    chat = lambda: run("DB.get('sessions','w9').then(s => s.chat)")
    before = chat()
    w.drawer()
    p.wait_for_function(DONE, arg=12)
    a = [x.inner_text() for x in p.locator('.msg.assistant').all()]
    assert '孤零零的一条回答' in a[0] and '这次读了什么' in a[0] and '录音 1 段' not in a[0], a[0]
    assert '网络断了' in a[2] and '这次没答出来' in a[2] and '意思是你能从资产里拿回' in a[3] and '已停止，没写完' in a[3] and '已停止' in a[4] and '最老的' in a[5], a
    assert 'Claude Sonnet 5.6' in a[1] and p.locator('.by').all_inner_texts().count('DeepSeek') >= 1, '两家都答过：都标上'
    # 老回答里的时间：以前能点的还能点（不按新规则卡一秒不差）
    assert [x.strip() for x in p.locator('.msg.assistant').nth(1).locator('.tref').all_inner_texts()] == ['24:10', '47:20']
    p.locator('.msg.assistant').nth(1).locator('.think-h').click()
    assert '读了：这节课的速览、录音 1 段 1125 句（全部） · 详细思考' in p.locator('.msg.assistant').nth(1).inner_text()
    assert 'The recoverable amount is what you can get back.' in w.text('.q-ref >> nth=0') and '这句是什么意思？' in p.locator('.msg.user').nth(3).inner_text()
    assert chat() == before, '只是看看，不能改动老记录'
    # 接着问：老记录照样带进上文，出错的不带
    hist = Say.log[-1][1] if Say.log else None
    body = w.ask('接着问', 14)
    texts = [m['content'] for m in body['messages'][1:]]
    assert '**最老的**记录，连 note 都没有。' in texts and not [x for x in texts if '出错了' in x or '（已停止）' in x] and texts[-1] == '接着问', texts
    assert chat()[:12] == before and chat()[13]['pr']['st'], '新的一条带新字段，老的原样'
    # 新对话：之前的收起来、不进上文，但没有删
    p.click('#chat-new')
    p.wait_for_selector('.chat-empty')
    assert w.text('.chat-older') == '看之前的对话（7 问）' and p.locator('.msg').count() == 0 and len(chat()) == 14
    assert p.locator('#chat-quick button').count() == 5
    body = w.ask('新的开头', 2)
    assert [m['role'] for m in body['messages']] == ['system', 'user'], '新对话不带之前的问答'
    assert chat()[14]['fresh'] == 1 and len(chat()) == 16
    body = w.ask('第二句', 4)
    assert len(body['messages']) == 4, '同一段新对话里照旧带上文'
    p.click('.chat-older')
    p.wait_for_function(DONE, arg=18)
    assert w.text('.chat-older') == '收起之前的对话'
    p.reload(wait_until='load')
    w.drawer()
    p.wait_for_function(DONE, arg=4)
    # 快捷问题收进 ⋯；清空要点两下
    p.click('#chat-more')
    assert '老师强调了哪些重点？' in w.text('.chat-menu') and '考考我' in w.text('.chat-menu')
    p.click('#chat-clear')
    assert len(chat()) == 18, '点一下不能就清掉'
    p.click('#chat-clear')
    p.wait_for_selector('.chat-empty')
    assert chat() == [] and p.locator('.chat-older').count() == 0
    w.close('老聊天记录照常显示、不被改动，时间照旧能点；新对话不带之前的问答、之前的还看得到；清空要点两下')


# ======================================================================
# 三种地方、四种宽度、深浅色：不溢出，手指点得到
# ======================================================================
OVER = """() => {
  const out = [], W = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > W + 1) out.push('整页横向溢出 ' + document.documentElement.scrollWidth + ' > ' + W);
  const c = [...document.querySelectorAll('.chat')].find(x => x.getBoundingClientRect().width); if (!c) return ['没有聊天框'];
  const r = c.getBoundingClientRect();
  for (const el of c.querySelectorAll('*')) { const b = el.getBoundingClientRect(); if (!b.width || !b.height || el.closest('table, pre, [hidden]')) continue;
    if (b.right > r.right + 1 || b.left < r.left - 1) out.push((el.id || el.className || el.tagName) + ' 伸出去了 ' + Math.round(b.right - r.right)); }
  const s = c.querySelector('#chat-send').getBoundingClientRect(); if (s.bottom > innerHeight + 1) out.push('发送在屏幕外 ' + s.bottom);
  return out.slice(0, 5);
}"""
# 看着可以小，能点到的范围（算上 ::after 撑开的）不能小
SMALL = """least => {
  const c = [...document.querySelectorAll('.chat')].find(x => x.getBoundingClientRect().width), out = [];
  for (const b of [...c.querySelectorAll('button'), ...document.querySelectorAll('#drawer .chat-tools button, .ask-head .chat-tools button')]) {
    const r = b.getBoundingClientRect(); if (!r.width || !r.height || getComputedStyle(b).visibility === 'hidden') continue;
    const a = getComputedStyle(b, '::after'), grow = a.content !== 'none' && a.position === 'absolute' ? -2 * (parseFloat(a.top) || 0) : 0;
    if (r.height + grow < least - .6) out.push((b.id || b.className || b.textContent.trim().slice(0, 12)) + ' ' + Math.round(r.height + grow));
  }
  return out;
}"""
# 正文、过程、出处的字和它底下的颜色（半透明的一层层叠上来算）
CONTRAST = """() => {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1; const x = cv.getContext('2d', { willReadFrequently: true });
  const rgb = l => { x.fillStyle = '#fff'; x.fillRect(0, 0, 1, 1); l.forEach(c => { x.fillStyle = c; x.fillRect(0, 0, 1, 1); }); return [...x.getImageData(0, 0, 1, 1).data].slice(0, 3); };
  const lum = m => { const f = v => { v /= 255; return v <= .03928 ? v / 12.92 : Math.pow((v + .055) / 1.055, 2.4); }; return .2126 * f(m[0]) + .7152 * f(m[1]) + .0722 * f(m[2]); };
  return ['.msg-body p', '.think .lb', '.think-text', '.think-steps span', '.msg-body .tref', '.msg-acts button', '.msg-next button', '.msg.user', '#chat-scope', '#chat-text'].map(q => {
    const e = [...document.querySelectorAll(q)].find(y => y.getBoundingClientRect().width); if (!e) return [q, 0];
    const l = []; for (let n = e; n; n = n.parentElement) l.unshift(getComputedStyle(n).backgroundColor);
    const a = lum(rgb(l.concat(getComputedStyle(e).color))), b = lum(rgb(l)); return [q, Math.round((Math.max(a, b) + .05) / (Math.min(a, b) + .05) * 10) / 10]; });
}"""


def check_layout(browser, base):
    for width, height, touch in ((340, 740, False), (390, 844, True), (820, 1180, True), (1280, 900, False)):
        w = Page(browser, base, width, height, 'light', touch)
        p, run = w.p, w.run
        bad, dark = [], False

        def look(where):
            """两种颜色各看一遍"""
            nonlocal dark
            for _ in range(2):
                p.emulate_media(color_scheme='dark' if dark else 'light', reduced_motion='reduce')
                p.wait_for_timeout(40)
                bad.extend(f'{where} · {"深" if dark else "浅"}色：{x}' for x in run(OVER))
                dark = not dark
            dark = not dark
            if touch:
                bad.extend(f'{where}：{x} 太小' for x in run(SMALL, 40))

        def menus(where):
            for b, pop in (('#chat-scope', '#chat-pop-scope'), ('#chat-how', '#chat-pop-how'), ('#chat-more', '.chat-menu')):
                p.click(b)
                p.wait_for_selector(pop)
                r = p.locator(pop).bounding_box()
                if r['x'] < -1 or r['x'] + r['width'] > width + 1 or r['y'] < -1 or r['y'] + r['height'] > height + 1:
                    bad.append(f'{where}：{pop} 伸到屏幕外 {r}')
                look(f'{where} {pop}')
                p.keyboard.press('Escape')
                p.wait_for_function("s => { const e = document.querySelector(s); return !e || e.hidden; }", arg=pop)

        Say.play(('think', THINK), ('text', ANSWER + NEXT))
        # 抽屉
        w.drawer()
        p.wait_for_timeout(300)
        look('抽屉 空')
        w.ask(QUESTION * 3, 2)
        p.click('.think-h')
        p.click('[data-act="src"]')
        p.wait_for_selector('.src-list .src')
        look('抽屉 回答')
        p.locator('.msg-body .tref').nth(2).click()
        p.wait_for_selector('.quote-pop')
        look('抽屉 原话')
        for dk in ('light', 'dark'):
            p.emulate_media(color_scheme=dk, reduced_motion='reduce')
            p.wait_for_timeout(40)
            low = [x for x in run(CONTRAST) if x[1] < 4.5]
            if low:
                bad.append(f'{dk} 对比不够：{low}')
        p.keyboard.press('Escape')
        menus('抽屉')
        p.click('#chat-scope')
        p.click('#chat-src [data-k="range"]')
        look('抽屉 选时间')
        p.keyboard.press('Escape')
        if touch:   # 键盘弹出来时：输入框里的字不小于 16px，不然 iPad / iPhone 会自动放大整页
            assert run("parseFloat(getComputedStyle(document.querySelector('#chat-text')).fontSize)") >= 16
        w.shut()
        # 课程页
        w.course()
        Say.play(('text', '第三章不考（录音3 37:41），计算占 40 分（录音4 1:40:22）。\n\n' + ANSWER))
        w.ask('期末考什么', 2)
        look('课程页')
        menus('课程页')
        # 工作台
        run("location.hash = 'desk-n9'")
        p.wait_for_selector('#dk-rtabs [data-r="chat"]', state='attached')
        p.wait_for_timeout(250)
        if not p.is_visible('#dk-rtabs [data-r="chat"]'):
            p.click('.dk-toggles [data-col="right"]')
        p.click('#dk-rtabs [data-r="chat"]')
        p.wait_for_selector('#dk-right #chat-text')
        w.ask('可收回金额怎么算', 2)
        look('工作台')
        menus('工作台')
        assert not bad, f'{width} 宽：\n' + '\n'.join(bad[:12])
        w.close(f'{width} 宽：抽屉、课程页、工作台，空的、答完的、菜单、原话卡片，深浅色都不溢出' + ('，按钮都点得到' if touch else ''))


# ======================================================================
# 重新回答没写完：断网、没说写完就结束、停止、报错，原来那条完整的回答都还在，问题下面写的范围也换回去
# ======================================================================
def check_redo(browser, base):
    for who in ('deepseek', 'claude'):
        w = Page(browser, base)
        p, run = w.p, w.run
        if who == 'claude':
            run(CLAUDE)
        w.drawer()
        chat = lambda: run("DB.get('sessions','w9').then(s => s.chat)")
        good = '原来那条完整的好回答，' + '写了很多很多。' * 3
        Say.play(('text', good))
        w.ask('问', 2)
        p.click('#chat-scope')
        p.click('#chat-src [data-k="none"]')
        for how in (('drop',), ('end',), ('stop',), ('http', 403, 'permission_error', 'boom') if who == 'claude' else ('http', 500, 'boom')):
            run("() => { document.querySelector('#toast').textContent = ''; }")
            Say.play(*([how] if how[0] == 'http' else [('text', '新写的一半'), ('wait', 'a'), ('text', 'x')] if how[0] == 'stop' else [('text', '新写的一半'), how]))
            p.click('#chat-log [data-act="redo"]')
            if how[0] == 'stop':
                p.wait_for_function("document.querySelector('.busy .msg-body')?.textContent.includes('新写的一半')")
                assert w.text('.q-scope') == '范围：不读资料', '正在重答的时候写的是这次的范围'
                p.click('#chat-send')
            p.wait_for_function("document.querySelector('#toast').textContent.includes('原来的回答还在')")
            p.wait_for_function(DONE, arg=2)
            p.wait_for_function("DB.get('sessions','w9').then(s => s.chat.length === 2)")
            c = chat()
            assert c[1]['content'] == good and 'scope' not in c[0], (who, how, c)
            assert good in w.text('.msg.assistant .msg-body') and '新写的一半' not in w.text('#chat-log') and p.locator('.q-scope').count() == 0, (who, how, w.text('#chat-log'))
            assert p.locator('#chat-log [data-act="redo"]').count() == 1, '还能再点一次重新回答'
        # 原来那条自己就是写到一半停的：这次写得更多就用新的
        p.click('#chat-scope-off')
        Say.play(('text', '半截'), ('end',))
        w.ask('又问', 4)
        Say.play(('text', '这次写得更多但还是断了'), ('end',))
        p.click('#chat-log .msg-fail [data-act="redo"]')
        p.wait_for_function("document.querySelector('#chat-log').textContent.includes('这次写得更多但还是断了')")
        p.wait_for_function(DONE, arg=4)
        assert [m['content'] for m in chat()][2:] == ['又问', '这次写得更多但还是断了']
        # 点「重新回答」之前，别的设备同步来了新的一问一答：不能把人家那条换掉
        run("DB.patch('sessions', 'w9', s => { s.chat.push({ role: 'user', content: 'iPad 上问的', t: Date.now() }, { role: 'assistant', content: 'iPad 上的回答', t: Date.now() + 1 }); })")
        n = len(Say.log)
        p.click('#chat-log .msg-fail [data-act="redo"]')
        p.wait_for_function("document.querySelector('#toast').textContent.includes('别处更新过')")
        assert len(Say.log) == n and len(chat()) == 6 and 'iPad 上的回答' in w.text('#chat-log'), '记录更新过，没有误换，页面也跟着换成最新的'
        w.close({'deepseek': 'DeepSeek', 'claude': 'Claude'}[who] + '：重新回答时断网、没写完就结束、停止、报错，原来的完整回答和它的范围都还在；别处更新过的不误换')


# ======================================================================
# 回答到一半离开再回来：笔记、课程、工作台和录音页一样，看得到、停得下、写完自己出来，再问也不丢前面的
# ======================================================================
LIVE = """() => {
  const segs = Array.from({ length: 60 }, (_, i) => ({ id: 'L' + i, t: i * 10, en: 'Live line number ' + i, zh: '', status: 'done' }));
  State.live = { id: 'L', record: { id: 'L', title: '正在录', segments: segs }, course: State.courses.find(c => c.id === 'c'), noteId: 'n9', segments: segs, draftEn: '', elapsed: () => 600, stop() {} };
  location.hash = 'desk-n9';
}"""


def check_away(browser, base):
    for place, store, rid in (('note', 'notes', 'n'), ('course', 'courses', 'c'), ('drawer', 'sessions', 'w9')):
        w = Page(browser, base)
        p, run = w.p, w.run
        go = getattr(w, place)
        chat = lambda: run("([s, i]) => DB.get(s, i).then(x => (x.chat || []).map(m => m.content))", [store, rid])

        def leave():
            run("location.hash = 'home'")
            p.wait_for_selector('.home-hero, .hm-hero, #view h1')
            run("() => { const d = document.querySelector('#drawer'); if (d) { d.innerHTML = ''; } }")
            go()
        go()
        Say.play(('text', '第一个'), ('wait', 'a'), ('text', '回答。'))
        w.ask('第一个问题')
        p.wait_for_function("document.querySelector('.busy .msg-body')?.textContent.includes('第一个')")
        leave()
        p.wait_for_selector('#chat-log [data-stop-else]')
        n = len(Say.log)
        p.fill('#chat-text', '第二个问题')
        p.click('#chat-send')
        p.wait_for_function("/上一个/.test(document.querySelector('#toast').textContent)")
        assert len(Say.log) == n and p.input_value('#chat-text') == '第二个问题', '上一个还没写完：不发，字还在'
        Say.go('a')
        p.wait_for_function("document.querySelector('#chat-log').textContent.includes('第一个回答。')")
        assert p.locator('#chat-log [data-stop-else]').count() == 0
        Say.play(('text', '第二个回答。'))
        p.click('#chat-send')
        p.wait_for_function(DONE, arg=4)
        assert chat() == ['第一个问题', '第一个回答。', '第二个问题', '第二个回答。'], (place, chat())
        # 离开再回来：在这边点停止
        Say.play(('text', '第三个写到一半'), ('wait', 'b'), ('text', 'x'))
        w.ask('第三个问题')
        p.wait_for_function("document.querySelector('.busy .msg-body')?.textContent.includes('第三个')")
        leave()
        p.click('#chat-log [data-stop-else]')
        p.wait_for_function("document.querySelector('#chat-log').textContent.includes('你点了停止，没写完')")
        assert chat()[4:] == ['第三个问题', '第三个写到一半'], chat()
        # 离开再回来：清空，那边收尾以后也不能再冒出来
        Say.play(('text', '第四个写到一半'), ('wait', 'c'), ('text', 'x'))
        w.ask('第四个问题')
        p.wait_for_function("document.querySelector('.busy .msg-body')?.textContent.includes('第四个')")
        leave()
        p.wait_for_selector('#chat-log [data-stop-else]')
        p.click('#chat-more')
        p.click('#chat-clear')
        p.click('#chat-clear')
        p.wait_for_selector('.chat-empty')
        p.wait_for_timeout(300)
        assert chat() == [] and p.locator('#chat-log .msg').count() == 0, chat()
        # 聊天框开着的时候，别的设备的问答同步进了库：接着问不能把它盖掉
        run("([s, i]) => DB.patch(s, i, x => { x.chat = [{ role: 'user', content: 'iPad 上问的', t: 1 }, { role: 'assistant', content: 'iPad 上的回答', t: 2 }]; })", [store, rid])
        Say.play(('text', '好。'))
        w.ask('Mac 上问的', 4)
        assert chat() == ['iPad 上问的', 'iPad 上的回答', 'Mac 上问的', '好。'], chat()
        w.close({'note': '笔记页', 'course': '课程页', 'drawer': '录音页'}[place] + '：回答到一半离开再回来，看得到还在写、停得下、清得掉，写完自己出来；再问、同步来的，前面的都不丢')
    # 工作台：切到别的标签再切回来
    w = Page(browser, base)
    p, run = w.p, w.run
    run(LIVE)
    p.wait_for_selector('#dk-rtabs [data-r="chat"]')
    p.click('#dk-rtabs [data-r="chat"]')
    p.wait_for_selector('#dk-right #chat-text')
    Say.play(('text', '写到'), ('wait', 'a'), ('text', '一半。'))
    w.ask('工作台问的')
    p.wait_for_function("document.querySelector('.busy .msg-body')?.textContent.includes('写到')")
    tab = lambda k: run("k => { [...document.querySelectorAll('#dk-rtabs [data-r]')].find(x => (x.dataset.r === 'chat') === k).click(); }", k)
    p.fill('#chat-text', '打了一半')
    p.click('#chat-scope')
    p.click('#chat-src [data-k="docs"]')
    for _ in range(2):   # 切到录音栏看一眼再回来：写到一半的回答、选好的范围、打了一半的字都原样在，不是「上一个问题还在回答」
        tab(False)
        p.wait_for_selector('#dk-right #captions')
        assert not p.is_visible('#chat-text') and p.locator('#dk-right #captions').count() == 1
        tab(True)
        p.wait_for_selector('#dk-right #chat-text')
        assert not p.locator('#dk-right [data-stop-else]').count() and not p.locator('#dk-right #captions').count()
        assert '写到' in w.text('#dk-right .busy .msg-body') and '笔记和课件' in w.text('#chat-scope') and p.input_value('#chat-text') == '打了一半'
    tab(False)   # 人在录音栏的时候写完：回来就是写完的样子
    p.wait_for_selector('#dk-right #captions')
    Say.go('a')
    p.wait_for_function("!document.querySelector('#dk-right .msg.busy')")
    tab(True)
    p.wait_for_function("document.querySelector('#dk-right #chat-log').textContent.includes('写到一半。')")
    assert p.locator('#dk-right .msg').count() == 2 and '笔记和课件' in w.text('#chat-scope'), w.text('#chat-scope')
    w.ask('只看课件的第二问', 4)
    body = json.dumps(Say.log[-1], ensure_ascii=False)
    assert '录音转写' not in body, '切过标签以后，发出去的材料仍然只有笔记和课件'
    # 离开工作台再回来是新的聊天框：打了一半的字还在，写到一半的能停能等
    p.fill('#chat-text', '又打了一半')
    Say.play(('text', '第三问写到'), ('wait', 'b'), ('text', '一半。'))
    p.click('#chat-send')
    p.wait_for_function("document.querySelector('.busy .msg-body')?.textContent.includes('第三问写到')")
    p.fill('#chat-text', '还有一句没打完')
    here = p.evaluate('location.hash')
    run("() => { location.hash = 'home'; }")
    p.wait_for_selector('.study-home', state='attached')
    assert w.text('#rec-back').replace('\n', '') == '正在录音回到录音'
    run("h => { location.hash = h; }", here)
    p.wait_for_selector('#dk-rtabs [data-r="chat"]')
    assert not p.locator('#rec-back').count(), '工作台里有录音栏，不用那条'
    p.click('#dk-rtabs [data-r="chat"]')
    p.wait_for_selector('#dk-right [data-stop-else]')
    assert p.input_value('#dk-right #chat-text') == '还有一句没打完'
    Say.go('b')
    p.wait_for_function("document.querySelector('#dk-right #chat-log').textContent.includes('第三问写到一半。')")
    # 老师正在说、还没成句的那半句：默认范围和「重点看最近」都带上，放在最后、标明还没说完；范围选了只看课件就不带
    run("() => { State.live.draftEn = 'The midterm covers chapters one to four'; }")
    w.ask('老师刚说了什么', 8)
    body = json.dumps(Say.log[-1], ensure_ascii=False)
    assert body.count('The midterm covers chapters one to four') == 1 and '[正在说]' in body, body[-900:]
    p.click('#chat-scope')
    p.click('#chat-src [data-k="docs"]')
    w.ask('只看课件', 10)
    assert 'The midterm covers' not in json.dumps(Say.log[-1], ensure_ascii=False)
    run('() => { State.live = null; }')
    w.close('工作台：回答到一半切去录音栏再回来，半截回答、范围、打了一半的字都原样在；离开工作台再回来能接着等；正在说的半句也给 AI')


# ======================================================================
# 手快、半截字、菜单：连点两下只发一次而且框清掉；打了一半的字关了再开还在；菜单开着点外面只收菜单
# ======================================================================
def check_hands(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.run
    w.drawer()
    chat = lambda: run("DB.get('sessions','w9').then(s => (s.chat || []).map(m => m.content))")
    twice = {'同一瞬间点两下': "() => { const b = document.querySelector('#chat-send'); b.click(); b.click(); }",
             '回车按两下': "() => { const t = document.querySelector('#chat-text'); for (let i = 0; i < 2; i++) t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); }"}
    k = 0
    for name, js in list(twice.items()) + [('真的双击', None), ('第二下落在刚变出来的「停止」上', 0)]:
        n = len(Say.log)
        Say.play(('wait', 'a'), ('text', '好。'))
        p.fill('#chat-text', name)
        if js:
            run(js)
        elif js is None:
            p.dblclick('#chat-send')
        else:
            run("() => { const b = document.querySelector('#chat-send'); b.click(); const look = () => (b.classList.contains('stop') ? b.click() : requestAnimationFrame(look)); look(); }")
        p.wait_for_selector('.msg.busy')
        p.wait_for_timeout(200)
        Say.go('a')
        k += 2
        p.wait_for_function(DONE, arg=k)
        assert len(Say.log) == n + 1 and p.input_value('#chat-text') == '' and chat()[-2:] == [name, '好。'], (name, len(Say.log) - n, p.input_value('#chat-text'), chat()[-2:])
    # 打了一半：关了再开、回答中关掉、换页面再回来，都还在；别的录音里不能出现；发出去以后就没了
    p.fill('#chat-text', '打了一半的长问题')
    p.click('#dr-x')
    p.wait_for_function("document.querySelector('#drawer').hidden")
    p.click('#s-ask')
    p.wait_for_function("document.querySelector('#drawer.open #chat-text')?.value === '打了一半的长问题'")
    assert p.is_enabled('#chat-send')
    w.shut()
    w.drawer('w7')
    assert p.input_value('#chat-text') == ''
    w.shut()
    w.drawer('w9')
    assert p.input_value('#chat-text') == '打了一半的长问题'
    Say.play(('text', '好。'))
    p.click('#chat-send')
    p.wait_for_function(DONE, arg=k + 2)
    w.shut()
    w.drawer('w9')
    assert p.input_value('#chat-text') == ''
    w.shut()
    # 菜单开着，点外面的快捷问题 / 追问：第一下只收菜单，第二下才发
    w.drawer('w6')
    n = len(Say.log)
    Say.play(('text', '好。' + NEXT))
    quick = p.locator('#chat-quick button').first
    for opener in ('#chat-how', '#chat-more'):
        p.click(opener)
        quick.click(position={'x': 300, 'y': 10}, force=True)
        p.wait_for_timeout(250)
        assert len(Say.log) == n and p.locator('#chat-pop-how:not([hidden]), .chat-menu').count() == 0, opener + '：菜单收了，没有把问题发出去'
    quick.click()
    p.wait_for_function(DONE, arg=2)
    p.click('#chat-more')
    p.locator('.msg-next button').first.click(position={'x': 20, 'y': 10}, force=True)
    p.wait_for_timeout(250)
    assert len(Say.log) == n + 1 and p.locator('.chat-menu').count() == 0
    # 菜单开着直接去点输入框、另一个胶囊：一下就到，不用点两次
    p.click('#chat-how')
    p.click('#chat-text')
    assert run("document.activeElement.id") == 'chat-text' and p.is_hidden('#chat-pop-how')
    p.click('#chat-how')
    p.click('#chat-scope')
    assert p.is_visible('#chat-pop-scope') and p.is_hidden('#chat-pop-how')
    # 还没勾的时候「只读这些」看着就是不能点的
    p.click('#chat-src [data-k="range"]')
    off = run("(() => { const c = getComputedStyle(document.querySelector('#chat-range-ok')); return [c.backgroundColor, c.cursor]; })()")
    p.locator('.pop-sub .seg-row input').first.check()
    on = run("(() => { const c = getComputedStyle(document.querySelector('#chat-range-ok')); return [c.backgroundColor, c.cursor]; })()")
    assert off[0] != on[0] and off[1] == 'default' and on[1] == 'pointer', (off, on)
    w.close('手快连点只发一次、框清掉、不误停；打了一半的字关了再开还在；菜单开着点外面只收菜单；不能点的按钮看得出来')


# ======================================================================
# 「会读：…」和胶囊说同一件事；挑的录音后来没了，不能照发
# ======================================================================
def check_said(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.run
    say = lambda: w.text('.chat-scope')
    w.drawer()
    p.wait_for_function("document.querySelector('.chat-scope').textContent.includes('1,125 句')")
    p.click('#chat-scope')
    p.click('#chat-src [data-k="range"]')
    p.locator('.pop-sub .seg-row input').nth(2).check()
    p.click('#chat-range-ok')
    assert '22:05–41:30' in say() and '196 句' in say() and '1,125' not in say() and '2 份课件' in say(), say()
    p.click('#chat-scope')
    p.click('#chat-docs')
    p.keyboard.press('Escape')
    assert '196 句' in say() and '课件' not in say() and '资产专题笔记' not in say(), '关了「也读关联的笔记和课件」就不能还写着会读：' + say()
    p.click('#chat-scope')
    p.click('#chat-src [data-k="none"]')
    assert say().startswith('不读资料') and '会读：' not in say(), say()
    Say.play(('text', '好。'))
    w.ask('随便聊', 2)
    p.click('#chat-new')
    assert say().startswith('不读资料'), '开了新对话，范围没变，说明也不能变回去：' + say()
    assert '把分析范围换回「整节课」再问' in material(Say.log[-1][1])
    w.shut()
    w.note('n')
    p.click('#chat-scope')
    p.click('#chat-src [data-k="docs"]')
    assert '录音这次不读' in say() and '2 份课件' in say(), say()
    w.shut()
    # 课程页：挑两节，其中一节删了，只读剩下的并写明；两节都没了就不发
    w.course()
    p.wait_for_function("document.querySelector('#chat-scope').textContent.includes('4 段录音')")

    def pick(*rows):
        p.click('#chat-scope')
        p.click('#chat-src [data-k="pick"]')
        for i in rows:
            p.locator('.pop-sub .seg-row input').nth(i).check()
        p.click('#chat-range-ok')
    pick(1, 2)   # 第 7 周、第 6 周
    assert '2 节课的逐句转写，1,131 句' in say() and '原话' not in say(), say()
    run("DB.patch('sessions', 'w6', s => { s.courseId = 'other'; })")
    Say.play(('text', '好。'))
    t = material(w.ask('这两节讲了什么', 2))
    assert 'Chapter three is not examinable' in t and 'FIFO means first in' not in t and '学生挑了1 段录音' in t, t[:300]
    assert '按这次的问题在逐句转写里搜到的老师原话' not in t and '没搜到的写法' not in t and '录音原话里没搜到' not in t, '细读时给的是整节转写，不再按「搜到的片段」那套规则'
    assert '1 节已经删了或者挪走了，没读到' in p.locator('.think-steps').last.text_content() and w.text('#chat-scope').startswith('第 7 周'), w.text('#chat-scope')
    run("DB.del('sessions', 'w7')")
    n = len(Say.log)
    p.fill('#chat-text', '再问')
    p.click('#chat-send')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('已经不在了')")
    assert len(Say.log) == n and p.input_value('#chat-text') == '再问' and p.locator('#chat-log .msg').count() == 2
    p.click('#chat-scope')
    p.click('#chat-src [data-k="none"]')
    p.click('#chat-send')
    p.wait_for_function(DONE, arg=4)
    assert '把分析范围换回「整门课」再问' in material(Say.log[-1][1]), '课程页菜单上没有「整节课」'
    w.close('「会读：…」跟着范围走；挑的录音少了几节就只读剩下的并写明，一节都没了就不发')


# ======================================================================
# 写完那一下不跳；正在写的时候看不到「录音4」；0:00 能点；存着的坏数据不会当网页代码执行
# ======================================================================
WHERE = """s => { const L = document.querySelector('#chat-log'), b = [...document.querySelectorAll('#chat-log .msg-body')].pop();
  const e = [...b.querySelectorAll('li, p')].find(x => x.textContent.includes(s)); return [Math.round(e.getBoundingClientRect().top - L.getBoundingClientRect().top), Math.round(L.scrollTop)]; }"""


def check_still(browser, base):
    cited = lambda n: '\n\n'.join(f'{i}. 第{i}点：老师说账面价值要和可收回金额比，高出来的部分就是减值（录音{n} 22:05），后面又举了机器的例子（录音{n} 43:05）和折现的算法（录音{n} 44:30）。' for i in range(1, 31))
    for width, height, touch in ((340, 740, False), (390, 844, True), (820, 1180, True), (1440, 900, False)):
        w = Page(browser, base, width, height, 'light', touch)
        p, run = w.p, w.run
        for place, body in (('drawer', cited('')), ('course', cited(4))):
            getattr(w, place)()
            if place == 'course':
                p.wait_for_function("document.querySelector('#chat-scope').textContent.includes('段录音')")
                p.click('#chat-scope')
                p.click('#chat-src [data-k="pick"]')
                p.locator('.pop-sub .seg-row input').first.check()   # 细读第 9 周：三个时间都给过
                p.click('#chat-range-ok')
            Say.play(('think', '想'), ('text', body + '\n\n另外（录音4 1:4'), ('wait', 'a'), ('text', '0:23）不算。'), ('wait', 'b'), ('text', '\n\n完。' + NEXT))
            w.ask()
            p.wait_for_function("document.querySelector('.busy .msg-body')?.textContent.includes('另外')")
            p.wait_for_timeout(120)
            t = p.locator('.busy .msg-body').inner_text()
            assert '1:4' not in t, '写到一半的出处先藏住：' + t[-40:]
            if place == 'course':
                assert '录音4' not in t, '正在写的时候也不能露出「录音4」'
            assert p.locator('.busy .tref').count() == 90 and p.locator('.busy .tref:not([disabled])').count() == 0, '写的时候就占好位置，但还不能点'
            Say.go('a')
            p.wait_for_function("document.querySelector('.busy .msg-body').textContent.includes('不算')")
            run("""() => { const L = document.querySelector('#chat-log'), e = [...L.querySelectorAll('.busy li')].find(x => x.textContent.includes('第9点')); L.scrollTop += e.getBoundingClientRect().top - L.getBoundingClientRect().top - 120; }""")
            p.wait_for_timeout(120)
            a = run(WHERE, '第9点')
            assert run(f'{LOG}.scrollHeight - {LOG}.scrollTop - {LOG}.clientHeight') > 100, '离底太近会开始跟着最新的字走，量不出来'
            Say.go('b')
            p.wait_for_function(DONE, arg=2)
            p.wait_for_timeout(150)
            z = run(WHERE, '第9点')
            assert abs(a[0] - z[0]) <= 1, f'{width} {place}：写完那一下，正在看的那一段在屏幕上挪了 {z[0] - a[0]}px'
            assert p.locator('.msg-body .tref:not([disabled])').count() == 90
            if place == 'course':
                assert '录音4' not in w.text('.msg-body') and '（3/14 · 1:40:23）' in w.text('.msg-body') and [m for m in run("DB.get('courses','c').then(c => c.chat)") if '录音4 1:40:23' in m['content']], '对不上的写成日期（普通文字），存的还是原文'
            else:
                w.shut()
        w.close(f'{width} 宽：写完那一下正在看的那一段不动；写到一半的出处不露出来；对不上的时间写日期、不写「录音4」')
    # 速览第一段写的是 0:00，老师第 3 秒才开口：0:00 也能点，点了是第一句
    w = Page(browser, base)
    p, run = w.p, w.run
    run("DB.patch('sessions', 'w9', s => { s.segments[0].t = 3; })")
    w.drawer()
    Say.play(('text', '先回顾折旧（录音 0:00），再讲减值（录音 14:20）。编的（录音 0:01）。'))
    w.ask('讲了什么', 2)
    assert [x.strip() for x in p.locator('.msg.assistant .tref').all_inner_texts()] == ['0:00', '14:20']
    p.locator('.msg.assistant .tref').first.click()
    p.wait_for_selector('.quote-pop')
    assert w.text('.quote-pop .from b') == '0:03' and w.text('.quote-pop .en')
    w.shut()
    # 坏备份：过程里的秒数夹着网页代码
    run("""() => { window.__hit = 0; return DB.patch('sessions', 'w9', s => { const x = '<img src=x onerror="window.__hit=1">'; s.chat = [{ role: 'user', content: '问', t: 1 }, { role: 'assistant', content: '答', t: 2, pr: { s: x, st: x, miss: x, sum: x, cut: 1, end: 'stop' } },
        { role: 'user', content: '问', t: 3 }, { role: 'assistant', content: '答', t: 4, pr: { s: x, st: [[x, x, x]], sum: x, miss: [{ label: x, n: x, from: x, to: x }], why: x, end: 'fail' } }]; }); }""")
    w.drawer()
    p.wait_for_function(DONE, arg=4)
    p.wait_for_timeout(200)
    assert run('window.__hit') == 0 and p.locator('#chat-log img').count() == 0, '存着的记录里夹的网页代码被执行了'
    w.close('0:00 就是第一句；存着的坏数据只当文字显示')


# ======================================================================
# 放不下的东西：窄栏里的四列表格、长代码、六行的长问题、手机横过来的菜单
# ======================================================================
def check_fit(browser, base):
    for place, width, height, touch in (('drawer', 340, 740, False), ('drawer', 1280, 900, False), ('drawer', 390, 844, True), ('desk', 1180, 820, True), ('course', 1280, 900, False)):
        w = Page(browser, base, width, height, 'light', touch)
        p, run = w.p, w.run
        if place == 'desk':
            run("location.hash = 'desk-n9'")
            p.wait_for_selector('#dk-rtabs [data-r="chat"]', state='attached')
            p.wait_for_timeout(250)
            if not p.is_visible('#dk-rtabs [data-r="chat"]'):
                p.click('.dk-toggles [data-col="right"]')
            p.click('#dk-rtabs [data-r="chat"]')
            p.wait_for_selector('#dk-right #chat-text')
        else:
            getattr(w, place)()
        Say.play(('text', '| 项目 | 第一年（RM） | 第二年（RM） | 说明写得长一点 |\n|---|---:|---:|---|\n| 账面价值 | 90,000.00 | 72,000.00 | 原价减掉累计折旧以后剩下的那个数 |\n| 减值损失 | 15,394.00 | 0.00 | 计入当期损益 |\n\n```\nDr Impairment loss                                   15,394.00 and some more words here to be wide\n```'))
        w.ask('这是一道很长的作业题，要先读懂再回答，数字很多，别漏。' * 12, 2)
        x = run("""() => { const q = document.querySelector('.msg.user .q-tx'), c = getComputedStyle(q); const t = document.querySelector('.msg-body .tbl'), pre = document.querySelector('.msg-body pre');
          return { lines: q.getBoundingClientRect().height / parseFloat(c.lineHeight), fold: !!document.querySelector('.msg.user.fold'), cell: t ? Math.min(...[...t.querySelectorAll('tr:last-child td')].map(d => d.getBoundingClientRect().width)) : 99, em: t ? parseFloat(getComputedStyle(t.querySelector('td')).fontSize) : 14,
            wide: [t, pre].filter(Boolean).map(e => [e.scrollWidth > e.clientWidth + 4, e.classList.contains('more-right')]) }; }""")
        assert x['fold'] and abs(x['lines'] - 6) < 0.05, f'{place} {width}：长问题要正好露 6 行，现在 {x["lines"]:.2f} 行'
        if HAS_LIBS:
            assert x['cell'] >= x['em'] * 4, f'{place} {width}：第一列挤成一字一行了：{x}'
            assert all(a == b for a, b in x['wide']) and x['wide'][1][0], f'{place} {width}：能往右滑的要看得出来：{x}'
            run("() => { const e = document.querySelector('.msg-body pre'); e.scrollLeft = 9999; }")
            p.wait_for_function("!document.querySelector('.msg-body pre').classList.contains('more-right')")   # 滑到头了，就不淡出了
        w.close(f'{place} {width} 宽：四列表格不挤成一字一行、能滑的右边淡出去、长问题正好收成 6 行')
    for place in ('drawer', 'course'):
        w = Page(browser, base, 844, 390, 'light', True)
        p, run = w.p, w.run
        getattr(w, place)()
        p.wait_for_timeout(300)
        p.click('#chat-scope')
        p.wait_for_timeout(200)
        r = run("""() => { const m = document.querySelector('#chat-pop-scope'), b = m.getBoundingClientRect(), rows = [...m.querySelectorAll('.pop-row')].map(x => x.getBoundingClientRect()).filter(x => x.height);
          return { top: b.top, scroll: m.scrollHeight > m.clientHeight + 2, cut: rows.filter(x => x.top < b.bottom - 8 && x.bottom > b.bottom + 8).length, whole: rows.filter(x => x.bottom <= b.bottom + 1).length, all: rows.length }; }""")
        assert r['top'] >= 0 and (r['cut'] == 1 if r['scroll'] else r['whole'] == r['all']), f'{place} 横屏：还能往下滚的话，要露出半行让人看得出来 {r}'
        w.close(f'{place} 手机横屏：范围菜单不出屏幕，放不下时露半行')


CHECKS = [check_scroll, check_input, check_think, check_halt, check_redo, check_away, check_hands, check_scope, check_said, check_times, check_still, check_more, check_old, check_fit, check_layout]


if __name__ == '__main__':
    ThreadingHTTPServer.request_queue_size = 64
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(ROOT)))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                for fn in CHECKS:
                    if len(sys.argv) < 2 or fn.__name__ in sys.argv[1:]:
                        fn(browser, f'http://127.0.0.1:{server.server_port}/')
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
