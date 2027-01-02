"""2.10.0 文字 AI 换成 Claude 以后，各功能从头到尾走一遍。

无头 Chromium，每段一个全新的临时上下文；本地服务器只听 127.0.0.1，发往外网的请求一律拦掉。
Claude 接口是本地假的（/__fake/claude），按官方的流式事件回：message_start → content_block_start / delta / stop →
message_delta（收尾原因和用量）→ message_stop，中间夹 ping。key 是占位字符串。

假接口照真接口的规矩做两件事，任何一条不合规，最后都会报出来：
  1. 检查请求：必需的请求头、只许有的字段、最后一条必须是用户说的、缓存断点最多 4 个、只有 Haiku 能关思考、JSON 格式定义写全。
  2. 算缓存：断点之前的内容一字不差才算命中，命中多少就在用量里报多少。
"""
import hashlib
import json
import time
from functools import partial
from http.server import ThreadingHTTPServer
from threading import Thread
from playwright.sync_api import sync_playwright

import check_features as F
from check_features import AI_HOSTS, CU_LAYOUT, CU_SEED, RECALL_SEED, ROOT, Fake, until

KEY = 'test-key-not-real'
SONNET, HAIKU, OPUS = 'claude-sonnet-5-6', 'claude-haiku-5-5', 'claude-opus-5-6'


class Cl:
    """假 Claude 的开关（测试线程和服务器线程共用）。"""
    log = []        # 收到的请求体
    bad = []        # 不合规的地方
    cache = set()   # 写过缓存的前缀
    usage = []      # 每次报出去的用量
    answer = None   # 正文：字符串，或者 f(请求体) → 字符串；None = 默认
    think = ''      # 先想一段再写
    delay = 0.01    # 每一小块隔多久
    cut = None      # 写出多少个字以后停：配合 mid
    mid = None      # 写到一半发的错误事件；'drop' = 直接断线
    status = None   # (状态码, 错误类型, 英文原文)：不开始写就报错
    once = False    # status 只用一次
    stop = 'end_turn'

    @classmethod
    def reset(cls):
        cls.hush = 0   # 先想几秒，想的内容不给看（来的是空字）：Opus / Sonnet 平时就是这样
        cls.answer, cls.think, cls.delay, cls.cut, cls.mid, cls.status, cls.once, cls.stop = None, '', 0.01, None, None, None, False, 'end_turn'


def sample(s):
    """照着 JSON 格式定义造一份最小的合格数据"""
    if 'enum' in s:
        return s['enum'][0]
    t = s.get('type')
    if t == 'object':
        return {k: sample(v) for k, v in s['properties'].items()}
    return [sample(s['items'])] * 2 if t == 'array' else 1 if t in ('integer', 'number') else True if t == 'boolean' else '假的内容'


def blocks_of(body):
    """按接口拼提示词的顺序排成一列：系统提示词在前，消息在后。返回 [(内容, 有没有断点)]"""
    out = []
    def add(role, content):
        for b in ([{'type': 'text', 'text': content}] if isinstance(content, str) else content):
            b = dict(b)
            mark = bool(b.pop('cache_control', None))
            out.append((role + json.dumps(b, ensure_ascii=False, sort_keys=True), mark))
    add('system', body.get('system') or [])
    for m in body['messages']:
        add(m['role'], m['content'])
    return out


def size(text):
    return max(1, len(text.encode()) * 2 // 5)


def bill(body):
    """缓存：某个断点之前的内容一字不差地写过，就从缓存读（往回最多找 20 块，和官方一样）"""
    blocks, conf = blocks_of(body), json.dumps([body['model'], body.get('thinking'), body.get('output_config')], sort_keys=True)
    keys, h, total = [], hashlib.sha256(conf.encode()), [0]
    for text, _ in blocks:
        h.update(text.encode() + b'\0')
        keys.append(h.hexdigest())
        total.append(total[-1] + size(text))
    marks = [i for i, (_, m) in enumerate(blocks) if m]
    hit = max([i + 1 for m in marks for i in range(max(0, m - 20), m + 1) if keys[i] in Cl.cache] or [0])
    Cl.cache.update(keys[i] for i in marks)
    end = marks[-1] + 1 if marks else 0
    return {'cache_read_input_tokens': total[hit], 'cache_creation_input_tokens': max(0, total[end] - total[hit]), 'input_tokens': total[-1] - total[max(end, hit)], 'output_tokens': 1}


def check_request(body, headers):
    bad = []
    if headers.get('x-api-key') != KEY or headers.get('anthropic-version') != '2023-06-01' or headers.get('anthropic-dangerous-direct-browser-access') != 'true':
        bad.append('请求头不对')
    if set(body) - {'model', 'max_tokens', 'stream', 'system', 'messages', 'thinking', 'output_config'}:
        bad.append('多了字段：' + str(sorted(body)))
    if body.get('model') not in (SONNET, HAIKU, OPUS) or body.get('stream') is not True or not body.get('max_tokens'):
        bad.append('模型 / 流式 / 上限不对')
    # Haiku 可以关思考；Sonnet / Opus 不能关，只能要一份思考摘要（问 AI 的「详细」「深入」），别的写法都会被拒收
    if 'thinking' in body and not (body['thinking'] == {'type': 'disabled'} and body['model'] == HAIKU) and not (body['thinking'] == {'type': 'adaptive', 'display': 'summarized'} and body['model'] in (SONNET, OPUS)):
        bad.append('思考参数不对：' + str(body['thinking']))
    ms = body['messages']
    if ms[0]['role'] != 'user' or ms[-1]['role'] != 'user':
        bad.append('第一条和最后一条都得是用户说的')
    for m in ms:
        for b in ([{'type': 'text', 'text': m['content']}] if isinstance(m['content'], str) else m['content']):
            if b['type'] == 'text' and not b['text'].strip():
                bad.append('有空的文字块')
    if sum(m for _, m in blocks_of(body)) > 4:
        bad.append('缓存断点超过 4 个')
    def strict(s):
        if s.get('type') == 'object':
            if s.get('additionalProperties') is not False or sorted(s['required']) != sorted(s['properties']):
                bad.append('JSON 格式定义没写全')
            [strict(x) for x in s['properties'].values()]
        elif s.get('type') == 'array':
            strict(s['items'])
    strict((body['output_config'].get('format') or {}).get('schema') or {})
    return bad


class Handler(F.Handler):
    def do_POST(self):
        if not self.path.startswith('/__fake/claude'):
            return super().do_POST()
        body = json.loads(self.rfile.read(int(self.headers.get('Content-Length') or 0)))
        try:
            self.claude(body)
        except (BrokenPipeError, ConnectionResetError):
            pass   # 页面那边点了「停止」

    def claude(self, body):
        Cl.log.append(body)
        why = check_request(body, self.headers)
        if why:
            Cl.bad.append(why)
            return self.reply(400, {'type': 'error', 'error': {'type': 'invalid_request_error', 'message': '；'.join(why)}})
        if Cl.status:
            code, kind, msg = Cl.status
            if Cl.once:
                Cl.status = None
            return self.reply(code, {'type': 'error', 'error': {'type': kind, 'message': msg}, 'request_id': 'req_fake'})
        schema = (body['output_config'].get('format') or {}).get('schema')
        text = Cl.answer(body) if callable(Cl.answer) else Cl.answer
        if text is None:
            text = json.dumps(sample(schema), ensure_ascii=False) if schema else '这是假 Claude 的回答。'
        usage, mid, cut, stop, delay, think = bill(body), Cl.mid, Cl.cut, Cl.stop, Cl.delay, Cl.think
        Cl.usage.append(usage)
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream; charset=utf-8')
        self.end_headers()
        def ev(kind, **data):
            self.wfile.write(f'event: {kind}\ndata: {json.dumps({"type": kind, **data}, ensure_ascii=False)}\n\n'.encode())
            self.wfile.flush()
            time.sleep(delay)
        ev('message_start', message={'id': 'msg_fake', 'type': 'message', 'role': 'assistant', 'model': body['model'], 'content': [], 'stop_reason': None, 'stop_sequence': None, 'usage': usage})
        i = 0
        if Cl.hush:
            ev('content_block_start', index=0, content_block={'type': 'thinking', 'thinking': '', 'signature': ''})
            for _ in range(int(Cl.hush * 10)):
                ev('content_block_delta', index=0, delta={'type': 'thinking_delta', 'thinking': ''})
                time.sleep(.1)
            ev('content_block_stop', index=0)
            i = 1
        elif think:
            ev('content_block_start', index=0, content_block={'type': 'thinking', 'thinking': '', 'signature': ''})
            for k in range(0, len(think), 8):
                ev('content_block_delta', index=0, delta={'type': 'thinking_delta', 'thinking': think[k:k + 8]})
            ev('content_block_delta', index=0, delta={'type': 'signature_delta', 'signature': 'fake'})
            ev('content_block_stop', index=0)
            i = 1
        ev('content_block_start', index=i, content_block={'type': 'text', 'text': ''})
        ev('ping')
        part = text if cut is None else text[:cut]
        n = max(1, len(part) // 6)
        for k in range(0, len(part), n):
            ev('content_block_delta', index=i, delta={'type': 'text_delta', 'text': part[k:k + n]})
        if mid == 'drop':
            return
        if mid:
            return ev('error', error={'type': mid[0], 'message': mid[1]}, request_id='req_fake')
        ev('content_block_stop', index=i)
        ev('message_delta', delta={'stop_reason': stop, 'stop_sequence': None}, usage={'output_tokens': size(think + part)})
        ev('message_stop')


INIT = F.INIT.replace('const MAP = [', "const MAP = [['https://api.anthropic.com/v1/messages', '/__fake/claude'], ")
assert INIT != F.INIT
# 选 Claude；顺便记下每次用的是哪条提示词
USE = """async () => {
  Settings.save({ deepseekKey: '', claudeKey: '%s', textProvider: 'claude', autoBrief: false });
  window.ids = []; const run = Claude.run; Claude.run = (id, ...a) => { ids.push(id); return run(id, ...a); };
}""" % KEY
# 把这一期的花费写成正好这么多美元（claude.js 按天记的那本账），顺便设上限
SPEND = """([usd, cap]) => { const d = new Date(), p = n => String(n).padStart(2, '0');
  localStorage.setItem('tingkeben.claudeDays', JSON.stringify({ [d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())]: usd })); Settings.save({ claudeBudget: cap }); }"""
IDLE = "n => document.querySelectorAll('#chat-log .msg').length === n && !document.querySelector('.msg.busy')"


class Page:
    """一个全新的浏览器上下文。用完 close()，顺便查有没有脚本报错、有没有请求想往外发"""
    def __init__(self, browser, base, width=1280, height=900, scheme='light', touch=False):
        self.ctx = browser.new_context(service_workers='block', reduced_motion='reduce', locale='zh-CN', color_scheme=scheme,
                                       viewport={'width': width, 'height': height}, has_touch=touch, is_mobile=touch)
        self.ctx.add_init_script(INIT)
        self.blocked, self.errors = [], []
        self.ctx.route('**/*', lambda r: r.continue_() if r.request.url.startswith(base) else (self.blocked.append(r.request.url), r.abort()))
        self.p = self.ctx.new_page()
        self.p.set_default_timeout(8000)
        self.p.on('pageerror', lambda e: self.errors.append(str(e)))
        self.p.goto(base + ('?device=ipad' if touch and width > 500 else '?device=phone' if touch else ''), wait_until='networkidle')
        self.p.wait_for_selector('.welcome')
        Cl.reset()

    def text(self, sel):
        return self.p.inner_text(sel).strip()

    def ask(self, q, n):
        """在聊天框里问一句，等到一共 n 条、而且写完了；返回这次发出去的请求"""
        self.p.fill('#chat-text', q)
        self.p.click('#chat-send')
        self.p.wait_for_function(IDLE, arg=n)
        return Cl.log[-1]

    def how(self, pick=''):
        """打开输入框里的「回答方式」菜单；pick：点其中一项"""
        if self.p.is_hidden('#chat-pop-how'):
            self.p.click('#chat-how')
        if pick:
            self.p.click('#chat-pop-how ' + pick)
            self.p.wait_for_selector('#chat-pop-how', state='hidden')

    def close(self, what):
        assert not self.errors, self.errors
        assert not [u for u in self.blocked if any(h in u for h in AI_HOSTS)], self.blocked
        assert not Cl.bad, Cl.bad
        self.ctx.close()
        print('OK ' + what)


NOTE_SEED = """async () => {
  const t = new Date(2026, 8, 7, 10, 0).getTime();
  await DB.put('courses', { id: 'c', name: 'ACC1010 Accounting', code: 'ACC1010', createdAt: t, glossary: [] });
  const text = Array.from({ length: 60 }, (_, i) => 'Slide ' + (i + 1) + ': Goodwill is the excess of the purchase price over the fair value of net assets.').join('\\n');
  await DB.put('files', { id: 'f', courseId: 'c', name: 'Week 1 Goodwill.pdf', type: 'application/pdf', status: 'ready', text, pages: 12, createdAt: t });
  await DB.put('notes', { id: 'n', courseId: 'c', title: 'Week 3 笔记', markdown: '# 商誉\\n\\n商誉是收购价超过净资产公允价值的部分。', sourceFileIds: ['f'], createdAt: t, updatedAt: t, status: 'done' });
  await loadCourses(); await route();
}"""
MD = '# Week 1 商誉\n\n**商誉 (goodwill)** 是收购价超过净资产公允价值的部分。\n\n| 项目 | 金额 |\n|---|---|\n| 收购价 | 100 |\n\n最后一句。'


# ======================================================================
# 新手引导：Claude 在前、默认选中；DeepSeek 是备用
# ======================================================================
def check_guide(browser, base):
    w = Page(browser, base, 390, 844, touch=True)
    p, run = w.p, w.p.evaluate
    run('setupGuide(0)')
    p.wait_for_selector('#modal-box [data-via="claude"]')
    assert '有一个就行' in w.text('#modal-box')
    assert run("[...document.querySelectorAll('#modal-box [data-via]')].map(b => b.dataset.via + b.getAttribute('aria-pressed'))") == ['claudetrue', 'deepseekfalse'], 'Claude 排前面、默认选中'
    F.no_overflow(p, '#modal-box')
    Cl.status = (401, 'authentication_error', 'invalid x-api-key')
    p.fill('#sg-cl', KEY)
    p.click('#sg-ok')
    p.wait_for_function("document.querySelector('#modal-box').textContent.includes('Claude 不认这个 API key')")
    assert '第 1 步' in w.text('#modal-box h3') and KEY not in w.text('#modal-box'), '没测通就停在这一步，报错里不带 key'
    Cl.reset()
    p.click('#sg-ok')
    p.wait_for_function("document.querySelector('#modal-box h3').textContent.includes('第 2 步')")
    assert run("AI.textAI().id === 'claude' && AI.textAI().ready && keysReady().notes") and Cl.log[-1]['max_tokens'] == 64
    # 每月最多花多少，说的是他自己设的数
    for patch, want in (('{}', '每月最多花 100 美元'), ('{ claudeBudget: 30 }', '每月最多花 30 美元'), ('{ claudeBudgetOff: true }', '没有设每月上限')):
        run("Settings.save(%s); setupGuide(0)" % patch)
        assert want in w.text('#modal-box'), w.text('#modal-box')
    run("Settings.save({ claudeBudget: 100, claudeBudgetOff: false })")
    # key 对、账户里没余额：先说去哪充，同一句话不再弹一遍
    Cl.status = (400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.')
    run("document.querySelector('#toast').textContent = ''")
    p.click('#sg-ok')
    p.wait_for_function("document.querySelector('#sg-msg').textContent.includes('再点一次测试')")
    assert w.text('#sg-msg').startswith('✗ key 是对的') and 'Billing' in w.text('#sg-msg') and not p.text_content('#toast'), w.text('#sg-msg')
    F.no_overflow(p, '#modal-box')
    Cl.reset()
    run('Claude.retryNow()')
    # 有了 Claude key 再来填 DeepSeek：是填备用的，测通了（余额是 0 也算通）不把 Claude 停掉，并且当场写明
    for balance, name in (("{ total_balance: '10' }", '有余额'), ("{ total_balance: '0' }", '余额是 0')):
        run("Settings.save({ deepseekKey: '' }); AI.testDeepseek = async () => ({ balance: %s }); setupGuide(0)" % balance)
        assert p.get_attribute('#modal-box [data-via="claude"]', 'aria-pressed') == 'true'
        p.click('#modal-box [data-via="deepseek"]')
        assert '当备用' in w.text('#modal-box') and '只用' not in w.text('#modal-box h3')
        p.fill('#sg-ds', KEY)
        p.click('#sg-ok')
        p.wait_for_function("document.querySelector('#modal-box').textContent.includes('%s')" % ('第 2 步 ·' if name == '有余额' else '余额是 0'))
        assert run("Settings.load().textProvider === 'claude' && AI.textAI().id === 'claude'"), name
    # 自己选了「只用 DeepSeek」的：照旧先显示 DeepSeek，测通以后也不动
    run("Settings.save({ textProvider: 'deepseek' }); AI.testDeepseek = async () => ({}); setupGuide(0)")
    assert p.get_attribute('#modal-box [data-via="deepseek"]', 'aria-pressed') == 'true' and '当备用' not in w.text('#modal-box')
    p.click('#sg-ok')
    p.wait_for_function("document.querySelector('#modal-box h3').textContent.includes('第 2 步')")
    assert run("Settings.load().textProvider") == 'deepseek'
    # 只有 DeepSeek key、没填 Claude key：写字就用 DeepSeek
    run("Settings.save({ textProvider: 'claude', claudeKey: '' })")
    assert run("AI.textAI().id === 'deepseek' && AI.textAI().ready && !AI.textAI().spare")
    w.close('新手引导：Claude 在前、默认选中；测不通说得清楚，不带出 key；再填 DeepSeek 是当备用，不会把 Claude 停掉')


# ======================================================================
# 生成笔记：成功、中途停掉、写到一半出错、到花费上限
# ======================================================================
def check_notes(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.p.evaluate
    run(NOTE_SEED)
    run(USE)
    run("location.hash = 'course-c'")
    p.wait_for_selector('.file [type=checkbox]')
    p.check('.file[data-id="f"] [type=checkbox]')
    p.click('#sel-gen')
    p.wait_for_selector('#g-go')
    assert 'Opus 5.6' in w.text('#modal-box') and 'DeepSeek' not in w.text('#modal-box')
    for box in p.locator('#g-outs input').all():
        box.set_checked(box.get_attribute('value') == 'note')
    Cl.answer, Cl.think, Cl.delay = MD, '先看课件讲了什么，再分小节。', 0.05
    until(p, "() => ids.includes('level') && !document.querySelector('.lv-wait')")   # 新课件的难度是打开课程页就在后台判断的，等它判断完
    n0, spent0 = len(Cl.log), run('Claude.budget().spent')
    p.click('#g-go')
    p.wait_for_function("location.hash.startsWith('#note-')")
    nid = run("location.hash.slice(6).split('~')[0]")
    until(p, "async id => (await DB.get('notes', id)).status === 'done'", arg=nid)
    note = run("id => DB.get('notes', id)", nid)
    assert note['markdown'] == MD, note['markdown']
    p.wait_for_function("document.querySelector('.md') && document.querySelector('.md').textContent.includes('最后一句')")
    body = Cl.log[n0]
    assert len(Cl.log) == n0 + 1 and body['model'] == OPUS and run('ids') == ['level', 'notes'], run('ids')
    sent = json.dumps(body, ensure_ascii=False)
    assert 'Slide 60: Goodwill' in sent and KEY not in sent
    assert 'Opus 5.6' in json.dumps(run("id => DB.get('notes', id)", nid), ensure_ascii=False)
    spent = run('Claude.budget().spent')
    assert spent > spent0 > 0 and run("AI.Costs.all()[AI.Costs.month()].cl_notes.calls") == 1
    print('OK 选 Claude 生成笔记：材料都交过去了，正文一字不差存下来，花费记上了')

    # 写到一半出错：原来的笔记还在，说明白原因
    regen = """async () => { const course = State.courses.find(c => c.id === 'c');
      window.gen = startGeneration({ course, noteId: 'n', title: 'Week 3 笔记', fileIds: ['f'], style: 'detail' }); await gen; }"""
    old = run("DB.get('notes','n').then(n => n.markdown)")
    Cl.reset()
    Cl.answer, Cl.cut, Cl.mid, Cl.delay = MD, 30, ('overloaded_error', 'Overloaded'), 0.02
    run(regen)
    p.wait_for_function("!State.gens.has('n')")
    until(p, "async () => (await DB.get('notes','n')).status !== 'generating'")
    after = run("DB.get('notes','n')")
    assert after['markdown'] == old, after
    assert run('Claude.lastError().message').startswith('Claude 现在用的人太多') and 'Overloaded' in run('Claude.lastError().detail')
    # 中途停掉：同样保住原文，不算出错
    Cl.reset()
    Cl.answer, Cl.delay = MD * 3, 0.4
    n0, err0 = len(Cl.log), run('Claude.lastError().at')
    run(regen)
    while len(Cl.log) == n0:
        p.wait_for_timeout(50)
    p.wait_for_timeout(900)
    run("State.gens.get('n').ctl.abort()")
    p.wait_for_function("!State.gens.has('n')")
    assert run("DB.get('notes','n').then(n => n.markdown)") == old and run('Claude.lastError().at') == err0
    print('OK 写到一半出错、中途停掉：原来的笔记都还在，出错的原因留在设置里可查')

    # 到上限：一个请求都不发；调高以后接着能用
    Cl.reset()
    Cl.answer = MD
    run(SPEND, [5, 5])
    n0 = len(Cl.log)
    run(regen)
    p.wait_for_function("!State.gens.has('n')")
    assert len(Cl.log) == n0 and run("DB.get('notes','n').then(n => n.markdown)") == old
    said = run('Claude.lastError().message')
    assert '上限' in said and '没有发出去' in said and '调高' in said, said
    run("Settings.save({ claudeBudget: 50 })")
    run(regen)
    until(p, "async md => (await DB.get('notes','n')).markdown === md", arg=MD)
    # 设置里看得到花了多少、上限、最近一次出错
    run("location.hash = 'settings'")
    p.wait_for_selector('#cl-spent', state='attached')
    spent = p.text_content('#cl-spent')
    assert '这一期花了约 $5.' in spent and '上限 $50' in spent and run('Claude.budget().nextText') + '重新算' in spent, spent
    assert '最近一次出错' in p.text_content('#cl-last') and KEY not in p.text_content('#cl-last')
    w.close('到了花费上限：不发请求，说清楚怎么办；调高以后照常能用，设置里看得到花费和最近一次出错')


# ======================================================================
# 问 AI：多轮缓存、翻原话、深入回答、停止、报错、切回 DeepSeek
# ======================================================================
def upto(body, last):
    """到第 last 个断点（含）为止的前缀"""
    b = blocks_of(body)
    marks = [i for i, (_, m) in enumerate(b) if m]
    return [t for t, _ in b[:marks[last] + 1]]


def check_chat(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.p.evaluate
    run(RECALL_SEED)
    run(USE)
    run("Settings.save({ geminiKey: '%s' })" % KEY)
    run("location.hash = 'ask-c'")
    p.wait_for_selector('#chat-log .chat-empty')
    w.how()
    assert p.is_visible('#chat-deeper-row') and p.get_attribute('#chat-deeper', 'aria-checked') == 'false'
    assert 'Opus 5.6' in w.text('#chat-deeper-why') and '更慢' in w.text('#chat-deeper-why') and '更贵' in w.text('#chat-deeper-why')

    Cl.answer = '老师说商誉每年都要做减值测试，不摊销（录音2 0:24）。这处是编的：（录音9 1:00）。\n\n| 项目 | 做法 |\n|---|---|\n| 商誉 | 减值测试 |\n\n<追问>减值损失怎么算？</追问>'
    Cl.think = '先找老师的原话。'
    assert '不思考' not in w.text('#chat-mode [data-m="fast"] small'), 'Claude 一直会想，不能说不思考'
    w.how('[data-m="fast"]')
    one = w.ask('老师讲过商誉减值怎么算吗', 2)
    assert (one['output_config']['effort'], one['max_tokens']) == ('low', 6000)
    assert one['model'] == OPUS and run('ids') == ['chat_course']
    chips = p.locator('#chat-log .msg.assistant .cref')
    assert chips.count() == 1 and chips.nth(0).inner_text().strip() == '9/28 · 0:24', chips.all_inner_texts()
    assert run("DB.get('courses','c').then(c => c.chat[1].content)").count('\n|') == 3 and '减值测试' in w.text('#chat-log .msg.assistant .msg-body'), '表格原样留着（画表格的库走 CDN，测试里拦掉了）'
    assert '追问' not in w.text('#chat-log .msg.assistant .msg-body') and p.locator('#chat-log .msg-next [data-next]').all_inner_texts() == ['减值损失怎么算？']
    assert w.text('#chat-log .msg.assistant .by') == 'Claude Opus 5.6'
    assert 'thinking' not in one, '「快速」不要思考摘要'

    Cl.answer = '在第 5 周说的（录音3 0:12）。'
    two = w.ask('哪节课说了期末不考第 3 章', 4)
    assert upto(one, -1) == upto(two, -1)[:len(upto(one, -1))], '第二轮：断点之前的材料要一字不差，才读得到缓存'
    assert Cl.usage[-1]['cache_read_input_tokens'] > 0 and Cl.usage[-2]['cache_read_input_tokens'] == 0, Cl.usage[-2:]
    assert not [t for t in upto(two, -1) if '## 今天' in t], '带时间的、按问题搜到的都不能放进缓存那一截'
    three = w.ask('那小测考什么', 6)
    assert upto(two, -1) == upto(three, -1)[:len(upto(two, -1))], '第三轮：连前一轮的问答也读得到'
    assert Cl.usage[-1]['cache_read_input_tokens'] > Cl.usage[-2]['cache_read_input_tokens'], Cl.usage[-2:]
    last = json.dumps(three['messages'][-1], ensure_ascii=False)
    assert '那小测考什么' in last and '老师讲过商誉减值' not in last
    assert run("AI.Costs.all()[AI.Costs.month()].cl_chat.read") > 0
    print('OK 问 AI 连问三轮：前面的材料一字不差、第二轮起读到缓存；出处、表格、追问照旧，写着是哪个模型答的')

    # 出处点得动：跳到那段录音那一句
    chips.nth(0).click()
    p.wait_for_selector('#chat-log .quote-pop')
    assert 'Every year we test goodwill for impairment' in w.text('#chat-log .quote-pop') and run('location.hash') == '#ask-c', '先看原话，不马上跳走'
    p.click('#chat-log .quote-pop [data-hear]')
    p.wait_for_function("location.hash === '#session-w3' && !!document.querySelector('#s-caps .cap.flash-hit') && !document.querySelector('#s-pane-text').hidden")
    assert run("document.querySelector('#s-caps .cap.flash-hit').dataset.i") == '2'
    run("location.hash = 'ask-c'")
    p.wait_for_function(IDLE, arg=6)

    # 「详细思考」：还是主力那一档，但真的想得更细、写得更长
    w.how('[data-m="deep"]')
    more = run("() => Claude.build('chat_course', { mode: ChatOpt.get().mode, context: 'x', tail: '', q: 'q', history: [] })")
    assert (more['model'], more['output_config']['effort'], more['max_tokens']) == (OPUS, 'medium', 12000), more['output_config']
    assert more['thinking'] == {'type': 'adaptive', 'display': 'summarized'}
    w.how('[data-m="fast"]')
    # 深入回答：想得最久，只管这一次打开期间；写着是深入回答
    w.how('#chat-deeper')
    assert w.text('#chat-how') == '深入'
    Cl.answer = '想透了再答的内容。'
    deep = w.ask('把减值测试的道理讲透', 8)
    assert (deep['model'], deep['output_config']['effort'], deep['max_tokens']) == (OPUS, 'high', 32000) and run('ids')[-1] == 'chat_deep'
    assert deep['thinking'] == {'type': 'adaptive', 'display': 'summarized'}
    assert p.locator('#chat-log .msg.assistant .by').last.inner_text().strip() == 'Claude Opus 5.6'
    saved = run("DB.get('courses','c').then(c => c.chat)")
    assert saved[1]['by'] == 'Claude Opus 5.6' and saved[7]['by'] == 'Claude Opus 5.6' and '深入回答' in saved[7]['note']
    w.how('[data-m="fast"]')
    assert p.get_attribute('#chat-deeper', 'aria-checked') == 'false'
    print('OK 出处能点回原话；「深入回答」想得更久，回答下面标明')

    # 停止：写出来的留着，标一下没写完
    Cl.answer, Cl.delay = '第一段已经写出来了。' * 12, 0.4
    p.fill('#chat-text', '慢慢说')
    p.click('#chat-send')
    p.wait_for_function("(document.querySelector('.msg.busy') || {}).textContent?.includes('第一段已经写出来了')")
    p.click('#chat-send')
    p.wait_for_function(IDLE, arg=10)
    half = p.locator('#chat-log .msg.assistant').last
    assert '第一段已经写出来了' in half.inner_text() and '你点了停止，没写完。' in half.inner_text()
    assert '已停止，没写完' in run("DB.get('courses','c').then(c => c.chat.at(-1).note)")
    # 写到一半对方出错：留着写出来的，写明原因，英文原文收着放
    Cl.reset()
    Cl.answer, Cl.cut, Cl.mid = '前半截回答在这里，后面没了。' * 3, 20, ('overloaded_error', 'Overloaded for org-secret-0001')
    w.ask('再来一次', 12)
    bad = p.locator('#chat-log .msg.assistant').last
    assert '前半截回答在这里' in bad.inner_text() and '用的人太多' in bad.inner_text() and '写到一半断了' in bad.inner_text()
    # 详情里只有错误类型和请求编号；英文原文可能带账号编号，只留在内存里，不能进聊天记录（会跟着云同步和备份走）
    assert bad.locator('details').count() == 1 and not bad.locator('details').evaluate('d => d.open') and 'overloaded_error · req_fake' in bad.locator('details').text_content()
    assert 'org-secret-0001' not in run("DB.get('courses','c').then(c => JSON.stringify(c.chat))") and 'org-secret-0001' in run('Claude.lastError().detail')
    # 一个字没写就断线
    Cl.answer, Cl.cut, Cl.mid = 'x', 0, 'drop'
    w.ask('断线了吗', 14)
    assert '断了' in p.locator('#chat-log .msg.assistant').last.inner_text()
    # key 不对、余额不够：说清楚去哪改，不带出 key
    Cl.reset()
    for status, kind, msg, want in ((401, 'authentication_error', 'invalid x-api-key', '不认这个 API key'), (400, 'invalid_request_error', 'Your credit balance is too low', '余额不够')):
        Cl.status = (status, kind, msg)
        n = p.locator('#chat-log .msg').count() + 2
        w.ask('报错试试', n)
        said = p.locator('#chat-log .msg.assistant').last.inner_text()
        assert want in said and KEY not in said, said
    # 没额度、又没填 DeepSeek key：接着问的先不发，字留在框里，说清楚几号恢复、填哪个 key 能接上
    n0, back = len(Cl.log), run('Claude.budget().nextText')
    p.fill('#chat-text', '还能问吗')
    p.click('#chat-send')
    p.wait_for_function("t => { const x = document.querySelector('#toast').textContent; return x.includes(t) && x.includes('DeepSeek key'); }", arg=back)
    assert len(Cl.log) == n0 and p.input_value('#chat-text') == '还能问吗'
    run('Claude.retryNow()')
    # 材料太长：自动缩减再问一次，并且说明
    Cl.status, Cl.once, Cl.answer = (400, 'invalid_request_error', 'prompt is too long: 1200000 tokens > 1000000 maximum'), True, '缩减以后答出来了。'
    n0 = len(Cl.log)
    w.ask('材料太长会怎样', p.locator('#chat-log .msg').count() + 2)
    assert len(Cl.log) == n0 + 2 and len(Cl.log[-1]['messages']) <= 5
    assert '已自动缩减' in run("DB.get('courses','c').then(c => c.chat.at(-1).note)") and '已自动缩到三分之一' in p.locator('#chat-log .msg.assistant .think-steps').last.text_content()
    # 到上限：不发请求
    run(SPEND, [5, 5])
    run("document.querySelector('#toast').textContent = ''")
    n0 = len(Cl.log)
    p.fill('#chat-text', '到上限还能问吗')
    p.click('#chat-send')
    p.wait_for_function("t => { const x = document.querySelector('#toast').textContent; return x.includes('额度用完了') && x.includes(t); }", arg=back)
    assert len(Cl.log) == n0 and p.input_value('#chat-text') == '到上限还能问吗'
    p.fill('#chat-text', '')
    print('OK 停止、写到一半出错、断线、key 不对、余额不够、材料太长、到花费上限：每种都有着落，说得清下一步')

    # 切回 DeepSeek：请求走原来的接口，形状和以前一样；没有「深入回答」
    run("Settings.save({ textProvider: 'deepseek', deepseekKey: '%s' })" % KEY)
    p.reload(wait_until='networkidle')
    p.wait_for_function("document.querySelectorAll('#chat-log .msg').length > 10")
    w.how()
    assert p.is_hidden('#chat-deeper-row')
    assert w.text('#chat-mode [data-m="fast"] small') == '不思考，直接简短回答，出字最快' and w.text('#chat-mode [data-m="deep"] small') == '先想清楚再答，慢一些，讲得更细'
    w.how('[data-m="fast"]')
    n0, count, ds = len(Cl.log), p.locator('#chat-log .msg').count(), len(Fake.of('deepseek'))
    p.fill('#chat-text', '换回来以后呢')
    p.click('#chat-send')
    p.wait_for_function(IDLE, arg=count + 2)
    req = Fake.of('deepseek')[-1]
    assert len(Cl.log) == n0 and len(Fake.of('deepseek')) == ds + 1
    assert [m['role'] for m in req['messages']][0] == 'system' and len(req['messages']) <= 10 and '<材料>' in req['messages'][0]['content'] and req['max_tokens'] == 3000
    assert 'by' not in run("DB.get('courses','c').then(c => c.chat.at(-1))")
    bys = p.locator('#chat-log .msg.assistant .by').all_inner_texts()
    assert bys[0] == 'Claude Opus 5.6' and bys[-1] == 'DeepSeek', '以前 Claude 答的还标着，这条标 DeepSeek'
    w.close('切回 DeepSeek：走原来的接口，没有「深入回答」，以前的回答还标着是谁答的')


# ======================================================================
# 课后速览，以及其余的调用处：每条提示词都真的走到 Claude，格式都合规
# ======================================================================
BRIEF = {'tldr': '这节课讲商誉 (goodwill) 和减值测试。', 'chapters': [{'t': '0:00', 'title': '开场', 'gist': '回顾上节课'}, {'t': '0:24', 'title': '减值测试', 'gist': '商誉每年测一次'}],
         'points': [{'t': '0:24', 'text': '商誉不摊销，每年做减值测试'}], 'todos': [{'t': '0:36', 'kind': '作业', 'text': '做完第三章练习'}],
         'terms': [{'en': 'goodwill', 'zh': '商誉', 'note': '多付的那部分钱'}], 'questions': ['减值损失怎么算？']}


def by_hand(p):
    """要在页面上点的几处：优化笔记（插进录音和补充）、接着写、复盘、学习讲义、挑重点词、选中单词加生词本"""
    run = p.evaluate
    run("""async () => { const course = State.courses.find(c => c.id === 'c'), n = await DB.get('notes', 'n');
      await insertFromClass(n, course, { files: [], sessions: ['w3'], ink: false, extra: '我补一句', ai: new Set() }, () => {});
      await appendFromFiles(await DB.get('notes', 'n'), course, ['f'], () => {}); }""")
    run("location.hash = 'note-n~text'")
    p.click('#rc-go')
    until(p, "async () => !!(await DB.get('notes', 'n')).recap")
    run("ExportPack.open({ course: State.courses.find(c => c.id === 'c'), fileIds: ['f'], noteIds: ['n'] })")
    p.click('#xp-go')
    p.wait_for_function('ExportPack.running() === false')
    p.wait_for_selector('#modal-box #xp-docx')
    run('modal.close()')
    run("""async () => { const el = document.createElement('div'); el.id = 'dw-test'; el.className = 'md'; el.innerHTML = '<div></div><b>impairment</b>'; document.querySelector('#view').prepend(el);
      await DB.put('files', { id: 'f2', courseId: 'c', name: 'Week 2.pdf', type: 'application/pdf', status: 'ready', pages: 1, text: 'Impairment test.', createdAt: 2 });
      await Learn.deskWords(el.firstChild, { courseId: 'c', sourceFileIds: ['f2'] }, State.courses.find(c => c.id === 'c')); }""")
    p.click('#dw-test #dw-extract')
    until(p, "async () => !document.querySelector('#dw-test #dw-extract')?.disabled")
    p.locator('#dw-test > b').dblclick()
    p.click('.selpop [data-a="vocab"]')
    p.wait_for_function("!document.querySelector('.selpop .spin')")


def check_rest(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.p.evaluate
    log0 = len(Cl.log)
    run(RECALL_SEED)
    run(USE)
    run("""async () => {
      await DB.patch('sessions', 'w3', s => { delete s.brief; s.confused = [{ t: 24, near: s.segments[2].en }]; s.highlights = [{ t: 36, near: s.segments[3].en }]; });
      await DB.put('files', { id: 'f', courseId: 'c', name: 'Week 1.pdf', type: 'application/pdf', status: 'ready', pages: 3, text: '=== 第1页 ===\\nGoodwill and impairment.\\n\\n=== 第2页 ===\\nLedger entries.', createdAt: Date.now() });
    }""")
    run("location.hash = 'session-w3'")
    p.click('#s-tab-brief')
    p.wait_for_selector('#bf-go')
    Cl.answer, Cl.delay = json.dumps(BRIEF, ensure_ascii=False), 0.02
    p.click('#bf-go')
    p.wait_for_selector('#s-brief .brief-tldr')
    assert '减值测试' in w.text('.brief-tldr') and p.locator('.brief-chapters li').count() == 2 and p.locator('.brief-points li').count() == 1
    assert run('ids') == ['brief'] and Cl.log[-1]['model'] == OPUS and '[0:24]' in json.dumps(Cl.log[-1], ensure_ascii=False)
    assert run("DB.get('sessions','w3').then(s => s.brief.chapters[1].t)") == 24
    # 「没听懂」用中文重讲：写到一半断了，写出来的留着看，下面说原因，不存；再点一次能重来
    Cl.reset()
    Cl.answer, Cl.cut, Cl.mid = '这里讲的是商誉减值，前半段已经写出来了。后面没写。' * 2, 20, 'drop'
    p.click('#s-tab-marks')
    p.locator('.confused-box [data-cf] button', has_text='用中文重讲').first.click()
    p.wait_for_selector('.cf-ex .msg-why')
    assert '这里讲的是商誉减值' in w.text('.cf-ex') and '断了' in w.text('.cf-ex .msg-why') and not run("DB.get('sessions','w3').then(s => s.confused[0].explain || '')")
    Cl.reset()
    Cl.status = (401, 'authentication_error', 'x')
    p.locator('.confused-box [data-cf] button', has_text='用中文重讲').first.click()
    p.wait_for_function("document.querySelector('.cf-ex').textContent.includes('不认这个 API key')")
    Cl.reset()
    Cl.answer = '这里讲的是：商誉每年都要重新估一次值不值。'
    p.locator('.confused-box [data-cf] button', has_text='用中文重讲').first.click()
    until(p, "async () => !!(await DB.get('sessions','w3')).confused[0].explain")
    assert run('ids')[-1] == 'confused'
    Cl.reset()
    print('OK 课后速览、「没听懂」用中文重讲都由 Claude 写，时间对得上')

    # 其余的逐个叫一遍：解析得出东西、没有一个报错
    got = run("""async () => {
      const course = State.courses.find(c => c.id === 'c'), f = await DB.get('files', 'f'), s = await DB.get('sessions', 'w3');
      const png = await new Promise(r => { const c = document.createElement('canvas'); c.width = c.height = 40; c.toBlob(r, 'image/png'); });
      const out = {}, go = async (k, fn) => { try { const r = await Promise.race([fn(), new Promise((_, no) => setTimeout(() => no(Error('等太久')), 8000))]); out[k] = r === undefined ? 'ok' : JSON.stringify(r).slice(0, 120); } catch (e) { out[k] = '报错：' + e.message; } };
      await go('hardest', () => Learn.diffFile(f, course.name));
      await go('confused_list', async () => Learn.confusedList(await DB.get('notes', 'n'), s, course));
      await go('exam_marks', () => Learn.buildMarks(course));
      await go('topics', () => Learn.buildTopics(s, course));
      await go('ipa', () => AI.ipaFor(['goodwill']));
      await go('prep_pack', () => AI.prepPack({ name: f.name, text: f.text, courseName: course.name }));
      await go('page_points', () => AI.pagePoints({ name: f.name, pages: [{ n: 1, text: 'Goodwill and impairment.' }] }));
      await go('study', () => AI.studyPack({ title: 'Week 3', markdown: '# 商誉', sources: [], parts: ['points'] }));
      await go('doc_translate', () => DocTr.translate(f));
      await go('doc_explain', () => DocEx.explain(f, course));
      await go('ocr', () => AI.ocr(png, 'image/png', 'scan.png'));
      return out;
    }""")
    assert not [k for k, v in got.items() if v.startswith('报错')], got
    more = ['insert', 'notes', 'recap', 'handout', 'pick_words', 'word']
    by_hand(p)
    until(p, "want => want.every(k => ids.includes(k))", arg=more)
    used = run('ids')
    for k in got:
        assert k in used, f'{k} 没有走到 Claude：{used}'
    # 每条任务用的是不是自己那一档：查单词用快的，照着材料搬的用 Sonnet，要写得好的用 Opus
    tiers = run("ids.map(k => ClaudePrompts.MODELS[ClaudePrompts.get(k).tier])")
    models = [b['model'] for b in Cl.log[log0:]]
    assert sorted(models) == sorted(tiers[len(tiers) - len(models):]), (models, used)
    plain = {k for k in used if run("k => ClaudePrompts.get(k).tier === 'plain'", k)}
    assert {'doc_translate', 'ocr', 'hardest', 'ipa', 'pick_words'} <= plain and not plain & {'notes', 'study', 'recap', 'handout', 'doc_explain', 'brief'}, plain
    assert models.count(HAIKU) == 1 and models.count(SONNET) and models.count(OPUS), models
    assert not [b for b in Fake.of('deepseek')[DS0:]], '选了 Claude 就不该再有请求去 DeepSeek'
    w.close(f'其余 {len(got) + len(more)} 处（难度、清单、重点、切段、音标、预习、要点、测验、课件翻译和讲解、识图、插进笔记、接着写、复盘、讲义、挑词、查词）：都走 Claude，请求合规，结果读得出来')


# ======================================================================
# 课上没跟上：用 Haiku，卡片照旧
# ======================================================================
def check_catchup(browser, base):
    for width, height, touch, scheme in ((1280, 900, False, 'light'), (820, 1180, True, 'dark'), (390, 844, True, 'light')):
        w = Page(browser, base, width, height, scheme, touch)
        p, run = w.p, w.p.evaluate
        run(CU_SEED)
        run(USE)
        run("location.hash = 'live-c'")
        p.wait_for_selector('#l-start')
        p.click('#l-start')
        p.wait_for_selector('#l-stop')
        run("window.rec = State.live; rec.transcriber.onStatus('live'); rec.newSamples += 16000 * 100;")
        for i in range(8):
            run("i => say('Depreciation spreads the cost of an asset, sentence ' + i + '.', 3)", i)
        # 标记重点：按钮自己写上记在几分几秒，不弹提示条（它会压住最新的字幕）；宽度不变，旁边的按钮不挪位置
        box = lambda s: run("s => { const r = document.querySelector(s).getBoundingClientRect(); return [Math.round(r.x), Math.round(r.width)]; }", s)
        was = box('#l-mark'), box('#l-confused')
        run("document.querySelector('#toast').hidden = true")
        p.click('#l-mark')
        p.wait_for_function("/^已记 [12]:\\d\\d$/.test(document.querySelector('#l-mark').textContent)")
        assert (box('#l-mark'), box('#l-confused')) == was and p.is_hidden('#toast') and len(run('State.live.record.highlights')) == 1, (was, box('#l-mark'), box('#l-confused'))
        assert run("(() => { const b = document.querySelector('#l-mark'); return b.scrollWidth <= b.clientWidth; })()"), '字放得下'
        p.wait_for_function("document.querySelector('#l-mark').textContent.trim() === '标记重点'")
        Cl.answer, Cl.delay = '在讲：折旧是把买设备的钱摊到每一年\n术语：Depreciation（折旧）\n要做的事：没有', 0.05
        n0 = len(Cl.log)
        p.click('#l-confused')
        p.wait_for_selector('#l-catchup.cu-done')
        body = Cl.log[-1]
        assert len(Cl.log) == n0 + 1 and body['model'] == HAIKU and run('ids') == ['catchup'] and 'sentence 7' in json.dumps(body)
        assert '在讲：折旧' in w.text('#l-catchup .cu-text') and run('State.live.record.confused[0].catchup').startswith('在讲：折旧')
        assert not run(CU_LAYOUT, '.live-sheet'), run(CU_LAYOUT, '.live-sheet')
        if width != 1280:
            w.close(f'课上没跟上 {width}：Haiku 5.5 出要点，卡片不挡字幕')
            continue
        # 上着课 Claude 说没额度了：这一次由 DeepSeek 接着出要点，不用再点；录音不受影响（同一分钟里连着点不会重发，所以先等过 10 秒）
        Cl.reset()
        # 等的时候假麦克风要像真的一样一直交声音：8 秒一块都没有，收音看门狗会如实改报「收不到声音」
        run("window.mic = setInterval(() => rec.capture.onChunk(new Int16Array(1600), .01), 100)")
        p.wait_for_timeout(10500)
        Cl.status = (400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.')
        run("Settings.save({ deepseekKey: '%s' }); rec.newSamples += 16000 * 60; say('A brand new sentence about residual value.', 3);" % KEY)
        n0, ds = len(Cl.log), len(Fake.of('deepseek'))
        p.click('#l-confused')
        until(p, "() => !!(State.live.record.confused[1] && State.live.record.confused[1].catchup)")
        assert len(Cl.log) == n0 + 1 and len(Fake.of('deepseek')) == ds + 1 and run('AI.textAI().spare') == 'out'
        # 到了上限、又没有 DeepSeek 顶：只记位置，不发请求，录音照常
        Cl.reset()
        run(SPEND, [5, 5])
        run("Claude.retryNow(); Settings.save({ deepseekKey: '' }); rec.newSamples += 16000 * 60; say('One more sentence about disposal.', 3);")
        p.click('#l-confused')
        until(p, "() => State.live.record.confused.length === 3")
        p.wait_for_timeout(300)
        assert len(Cl.log) == n0 + 1 and len(Fake.of('deepseek')) == ds + 1 and not run('State.live.record.confused[2].catchup') and '实时转写中' in w.text('#l-status')
        w.close(f'课上没跟上 {width}：Haiku 5.5 出要点，卡片不挡字幕；没额度了同一次改由 DeepSeek 出；没人顶时只记位置，录音照常')


# ======================================================================
# 设置和状态：差哪一步说清楚；上限怎么填都不悄悄变；难度判断失败不卡着
# ======================================================================
def check_settings(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.p.evaluate
    run(NOTE_SEED)
    # 状态文字：设置首页和开屏检查说的是同一件事
    for st, tile, splash in (
        ("{}", '还没填：Gemini、Claude', '还没填 Claude / Gemini 的 key'),
        ("{ textProvider: 'deepseek' }", '还没填：Gemini、DeepSeek', '还没填 DeepSeek / Gemini 的 key'),
        ("{ claudeKey: 'x' }", '还没填：Gemini', '还没填 Gemini 的 key'),
        ("{ claudeKey: 'x', geminiKey: 'x' }", '✓ Claude 和 Gemini 都填了', 'Claude · Gemini 都已配置'),
        ("{ claudeKey: 'x', geminiKey: 'x', textProvider: 'deepseek' }", '选了只用 DeepSeek，还没填它的 key', '选了只用 DeepSeek，还没填它的 key'),
        ("{ deepseekKey: 'x' }", '还没填：Gemini', '还没填 Gemini 的 key'),
        ("{ deepseekKey: 'x', geminiKey: 'x' }", '✓ DeepSeek 和 Gemini 都填了', 'DeepSeek · Gemini 都已配置'),
    ):
        run("st => { Settings.save({ deepseekKey: '', claudeKey: '', geminiKey: '', textProvider: 'claude', ...st }); location.hash = 'home'; }", run('() => (%s)' % st))
        p.wait_for_timeout(120)
        run("location.hash = 'settings'")
        p.wait_for_function("t => [...document.querySelectorAll('#view *')].some(x => !x.children.length && x.textContent.trim() === t)", arg=tile)
        got = run(SPLASH_KEYS)
        assert got == splash, (st, got)

    # 生成窗口：差一步（选了只用 DeepSeek 却没填 / 两家都没填）就在原地说，窗口不关，不建笔记
    for st, want in (("{ claudeKey: 'x', textProvider: 'deepseek' }", 'Claude'), ("{ textProvider: 'claude' }", '填 Claude key')):
        run("st => { Settings.save({ deepseekKey: '', claudeKey: '', ...st }); generateModal({ course: State.courses.find(c => c.id === 'c'), preselect: ['f'] }); }", run('() => (%s)' % st))
        p.wait_for_selector('#g-go')
        p.wait_for_function("t => { const x = document.querySelector('#g-est').textContent; return x.startsWith('还不能生成') && x.includes(t); }", arg=want)
        p.click('#g-go')
        p.wait_for_function("document.querySelector('#toast').textContent === '还不能生成，原因写在按钮旁边'")
        assert want in w.text('#g-est') and '约' not in w.text('#g-est'), '点过以后原因还在，不报价：' + w.text('#g-est')
        assert p.is_visible('#g-go') and run("DB.all('notes').then(a => a.length)") == 1
        run('modal.close()')
    print('OK 差哪一步说清楚：设置首页、开屏检查、生成窗口说的一致，不建出错的空笔记')

    # 上限：空着是 100，不到 1 的按 1 存并说一声，别的照填
    run(USE)
    run("location.hash = 'settings~ai'")
    p.wait_for_selector('#cl-cap')
    for typed, want, said in (('0', 1, True), ('-5', 1, True), ('0.5', 1, True), ('', 100, False), ('2.5', 2.5, False), ('60', 60, False)):
        run("document.querySelector('#toast').textContent = ''")
        p.fill('#cl-cap', typed)
        p.press('#cl-cap', 'Tab')
        p.wait_for_timeout(60)
        assert run('Settings.load().claudeBudget') == want and float(p.input_value('#cl-cap')) == want, (typed, run('Settings.load().claudeBudget'))
        assert ('最低 1 美元' in p.text_content('#toast') and 'key 清空' in p.text_content('#toast')) == said, (typed, p.text_content('#toast'))
    # 每月几号重新算：1 到 31，填歪了按最近的算；「几号重新算」跟着变
    for typed, want in (('0', 1), ('40', 31), ('', 1), ('15', 15)):
        p.fill('#cl-day', typed)
        p.press('#cl-day', 'Tab')
        p.wait_for_timeout(60)
        assert run('Settings.load().claudeResetDay') == want and p.input_value('#cl-day') == str(want), (typed, run('Settings.load().claudeResetDay'))
    assert ' 月 15 日重新算' in p.text_content('#cl-spent'), p.text_content('#cl-spent')
    run("Settings.save({ claudeResetDay: 1 })")
    # 换一家：同一页上两个开关的说明马上跟着变
    lab = lambda: w.p.text_content('#s-autobrief-ai') + '｜' + w.p.text_content('#s-catchup-ai')
    assert '用 Claude，一节课' in lab() and '用 Claude 里「快的」' in lab() and 'DeepSeek' not in lab()
    p.select_option('#t-text', 'deepseek')
    p.wait_for_function("document.querySelector('#s-autobrief-ai').textContent === '用 DeepSeek，一节课约几分钱' && document.querySelector('#s-catchup-ai').textContent.startsWith('用 DeepSeek')")
    p.select_option('#t-text', 'claude')
    p.wait_for_function("document.querySelector('#s-autobrief-ai').textContent.startsWith('用 Claude')")
    assert '扫描件' in w.text('#text-ai') and '难度' in w.text('#text-ai')
    print('OK 上限怎么填都说得清；换一家以后，同一页别处的说明跟着变')

    # 难度没判断成：不一直写「判断中」，点一下能重来，不自己反复发
    Cl.reset()
    Cl.status = (401, 'authentication_error', 'x')
    n0 = len(Cl.log)
    run("location.hash = 'course-c'")
    p.wait_for_selector('button.lv-wait')
    assert w.text('button.lv-wait') == '难度没判断成，点这里再试' and '不认这个 API key' in p.get_attribute('button.lv-wait', 'title')
    run("location.hash = 'home'")
    p.wait_for_timeout(200)
    run("location.hash = 'course-c'")
    p.wait_for_selector('button.lv-wait')
    p.wait_for_timeout(400)
    assert len(Cl.log) == n0 + 1, '没点就不再发'
    Cl.reset()
    p.click('button.lv-wait')
    until(p, "async () => !!(await DB.get('files', 'f')).level")
    p.wait_for_function("!document.querySelector('.lv-wait')")
    assert len(Cl.log) == n0 + 2
    w.close('难度没判断成：说没判断成，点一下重来；不点不会自己一遍遍地发')


# ======================================================================
# 额度用完：自动换 DeepSeek，说清楚是谁在写、几号换回来
# ======================================================================
def check_spare(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.p.evaluate
    run(RECALL_SEED)
    run("Settings.save({ claudeKey: '%s', deepseekKey: '%s', geminiKey: 'x', textProvider: 'claude', autoBrief: false })" % (KEY, KEY))
    who = lambda: run("(({ id, ready, spare }) => [id, ready, spare || ''])(AI.textAI())")
    assert who() == ['claude', True, '']

    # 1. 本机记的花费到了上限：设置页、设置首页、开屏检查、用量页、问 AI 都说 DeepSeek 顶着、几号换回来
    run(SPEND, [20, 20])
    back = run('Claude.budget().nextText')
    assert who() == ['deepseek', True, 'cap']
    run("location.hash = 'settings~ai'")
    p.wait_for_selector('#t-text-st')
    st = w.text('#t-text-st')
    assert 'DeepSeek 顶着' in st and back + '恢复' in st and p.input_value('#t-text') == 'claude' and p.is_hidden('#t-text-retry'), st
    assert '上限 $20' in w.text('#cl-spent') and back + '重新算' in w.text('#cl-spent')
    run("location.hash = 'settings'")
    p.wait_for_selector('.set-cats')
    assert 'Claude 没额度，DeepSeek 顶着' in w.text('.set-cats'), w.text('.set-cats')
    # 「课堂翻译」那一格写的是现在真正在翻的那家
    tile = lambda: w.text('.set-cat[href="#settings~translate"] .pill')
    for patch, want in (("{ translateProvider: 'claude' }", 'Claude 没额度了，用 DeepSeek'), ("{ translateProvider: 'claude', deepseekKey: '' }", 'Claude 没额度了'), ("{ translateProvider: 'claude', claudeKey: '' }", '没填 Claude key，用 DeepSeek'), ("{ translateProvider: 'claude', claudeBudget: 50 }", 'Claude Haiku'), ("{ translateProvider: 'pool' }", '模型池')):
        run("s => { Settings.save({ claudeKey: '%s', deepseekKey: '%s', claudeBudget: 20, ...s }); location.hash = 'home'; }" % (KEY, KEY), run('() => (%s)' % patch))
        p.wait_for_selector('.study-home')
        run("location.hash = 'settings'")
        p.wait_for_selector('.set-cats')
        assert tile() == want, (patch, tile())
    run("Settings.save({ claudeKey: '%s', deepseekKey: '%s', claudeBudget: 20, translateProvider: 'pool' })" % (KEY, KEY))
    assert 'DeepSeek 顶着' in run(SPLASH_KEYS)
    run("location.hash = 'settings~usage'")
    p.wait_for_selector('#cl-costs')
    assert '到上限 $20 了，先用 DeepSeek' in w.text('#cl-costs') and back + '重新算' in w.text('#cl-costs')
    run("location.hash = 'ask-c'")
    p.wait_for_selector('#chat-log .chat-empty')
    n, ds = len(Cl.log), len(Fake.of('deepseek'))
    p.fill('#chat-text', '现在谁在答')
    p.click('#chat-send')
    p.wait_for_function(IDLE, arg=2)
    assert len(Cl.log) == n and len(Fake.of('deepseek')) == ds + 1, '到上限以后一个请求都不发给 Claude'
    assert 'by' not in run("DB.get('courses','c').then(c => c.chat.at(-1))")

    # 2. 把上限调高：马上换回 Claude
    run("Settings.save({ claudeBudget: 50 })")
    assert who() == ['claude', True, '']

    # 3. 上限没到，可是 Claude 说余额不够：同一次问答由 DeepSeek 写完，不让人再点一次，署名不是 Claude
    Cl.status = (400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.')
    n, ds = len(Cl.log), len(Fake.of('deepseek'))
    p.fill('#chat-text', '写到这一句没额度了')
    p.click('#chat-send')
    p.wait_for_function(IDLE, arg=4)
    last = run("DB.get('courses','c').then(c => c.chat.at(-1))")
    assert len(Cl.log) == n + 1 and len(Fake.of('deepseek')) == ds + 1, (len(Cl.log) - n, len(Fake.of('deepseek')) - ds)
    assert '这是本地假接口的回答' in last['content'] and 'by' not in last and not last.get('err'), last
    assert 'Claude 没额度了，这次由 DeepSeek 来答' in p.locator('#chat-log .msg.assistant .think-steps').last.text_content()
    assert '出错' not in p.locator('#chat-log .msg.assistant').last.inner_text()
    assert who() == ['deepseek', True, 'out'] and KEY not in run("JSON.stringify(localStorage.getItem('tingkeben.claudeOut'))")
    # 接着问：不再去撞 Claude
    p.fill('#chat-text', '再问一句')
    p.click('#chat-send')
    p.wait_for_function(IDLE, arg=6)
    assert len(Cl.log) == n + 1 and len(Fake.of('deepseek')) == ds + 2

    # 生成笔记也一样：同一次接着写完，笔记上记的是 DeepSeek 写的
    run("async () => { Claude.retryNow(); await DB.put('files', { id: 'sf', courseId: 'c', name: 'Week 1.pdf', type: 'application/pdf', status: 'ready', text: 'Goodwill is an asset.', pages: 1, createdAt: 1, level: { level: 'easy', why: 'x' } });"
        " const n = await DB.get('notes', 'n'); await startGeneration({ course: await DB.get('courses', 'c'), fileIds: ['sf'], title: n.title, style: 'brief', extra: '', noteId: 'n' }); }")
    p.wait_for_function("!State.gens.has('n')")
    note = run("DB.get('notes', 'n')")
    assert len(Cl.log) == n + 2 and '这是本地假接口的回答' in note['markdown'] and note['model'].startswith('DeepSeek') and not note.get('error'), (note['model'], note['markdown'][:60])

    # 4. 设置里写明原因和什么时候再试；点「现在就试试 Claude」就换回来
    Cl.reset()
    run("location.hash = 'settings~ai'")
    p.wait_for_selector('#t-text-retry:not([hidden])')
    st = w.text('#t-text-st')
    assert 'Claude 说额度用完了' in st and '自动再试' in st and 'DeepSeek 顶着' in st, st
    run("location.hash = 'settings~translate'")
    p.wait_for_selector('#pool .prow[data-id="claude"] .pill')
    assert w.text('#pool .prow[data-id="claude"] .pill') == '没额度了' and 'Claude 说额度用完了' in w.text('#haiku-row') and 'Claude 说额度用完了' in w.text('#set-policy'), w.text('#haiku-row')
    run("location.hash = 'settings~ai'")
    p.click('#t-text-retry')
    p.wait_for_function("document.querySelector('#t-text-st').textContent.startsWith('现在写字的功能都用 Claude')")
    assert p.is_hidden('#t-text-retry') and who() == ['claude', True, '']

    # 5. 没填 DeepSeek key：不说「已经换成」，说清楚几号恢复、填哪个 key 能接上；主页也提示
    run("Settings.save({ deepseekKey: '' })")
    run(SPEND, [20, 20])
    assert who()[:2] == ['claude', False] and back in run('AI.textAI().need') and 'DeepSeek' in run('AI.textAI().need')
    run("location.hash = 'home'")
    p.wait_for_selector('.hint-strip')
    assert back + '恢复' in w.text('.hint-strip') and 'DeepSeek key' in w.text('.hint-strip'), w.text('.hint-strip')
    run("location.hash = 'settings~ai'")
    p.wait_for_selector('#t-text-st')
    st = w.text('#t-text-st')
    assert '没有人能顶上' in st and '填一个 DeepSeek key' in st and '顶着' not in st, st
    # 就在这一页填上：马上改口
    p.fill('#k-deepseek', KEY)
    p.press('#k-deepseek', 'Tab')
    p.wait_for_function("document.querySelector('#t-text-st').textContent.includes('DeepSeek 顶着')")
    w.close('额度用完：到上限、Claude 说余额不够，都自动换 DeepSeek；同一次问答接着写完，说得清谁在写、几号换回来')


# 问 AI 页面上也要写明：现在是 DeepSeek 顶着、几号换回来。没事时不写
def check_spare_chat(browser, base):
    w = Page(browser, base, 390, 844, touch=True)
    p, run = w.p, w.p.evaluate
    run(RECALL_SEED)
    run("Settings.save({ claudeKey: '%s', deepseekKey: '%s', autoBrief: false })" % (KEY, KEY))
    def opened():
        run("location.hash = 'home'")
        p.wait_for_selector('.study-home')
        run("location.hash = 'ask-c'")
        p.wait_for_selector('#chat-log .chat-empty')
        return w.text('.chat')
    assert 'DeepSeek' not in opened()
    run(SPEND, [20, 20])
    said, back = opened(), run('Claude.budget().nextText')
    assert 'DeepSeek' in said and back in said, said
    assert said.count('额度用完了') == 1 and '现在由 DeepSeek 顶着' in said and '「深入」先用不了' in said, said
    assert not run(OVER, '.chat'), run(OVER, '.chat')
    w.how()
    assert p.is_visible('#chat-deeper') and p.is_disabled('#chat-deeper') and back in w.text('#chat-deeper-why') and '先用不了' in w.text('#chat-deeper-why'), w.text('#chat-pop-how')
    assert not run(OVER, '#chat-pop-how'), run(OVER, '#chat-pop-how')
    w.how('[data-m="fast"]')
    run("Settings.save({ claudeKey: '' })")
    assert '顶着' not in opened(), '没填 Claude key 的本来就用 DeepSeek，不提'
    w.how()
    assert p.is_hidden('#chat-deeper')
    w.close('额度用完时，问 AI 页面写明 DeepSeek 顶着、几号换回来；手机宽度放得下')


# 没额度时各处的进度和提示：换谁写说一声；没人能顶的时候不叫人「再点一次」
LOW = (400, 'invalid_request_error', 'Your credit balance is too low to access the Anthropic API.')


def check_spent(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.p.evaluate
    run(RECALL_SEED)
    run("Settings.save({ claudeKey: '%s', deepseekKey: '%s', geminiKey: 'x', autoBrief: false })" % (KEY, KEY))
    run("""async () => { await DB.patch('sessions', 'w3', s => { delete s.brief; });
      await DB.put('files', { id: 'f', courseId: 'c', name: 'Week 1.pdf', type: 'application/pdf', status: 'ready', pages: 1, text: 'Goodwill and impairment.', level: { level: 'easy', why: 'x' }, createdAt: Date.now() });
      window.phases = {}; const start = Jobs.start; Jobs.start = (id, label) => { const j = start(id, label), phase = j.phase; j.phase = (t, ...a) => { (phases[label.split('：')[0]] = phases[label.split('：')[0]] || []).push(t); return phase(t, ...a); }; return j; }; }""")
    # 补进笔记、优化笔记、复盘：刚好撞上没额度，进度条写明改由 DeepSeek 写，接着从头走到「正在写」
    Cl.status = LOW
    run("""async () => { const course = State.courses.find(c => c.id === 'c');
      await insertFromClass(await DB.get('notes', 'n'), course, { files: [], sessions: ['w3'], ink: false, extra: '我补一句', ai: new Set() }, () => {}); Claude.retryNow();
      await appendFromFiles(await DB.get('notes', 'n'), course, ['f'], () => {}); Claude.retryNow(); }""")
    run("location.hash = 'note-n~text'")
    p.click('#rc-go')
    until(p, "async () => !!(await DB.get('notes', 'n')).recap")
    for label, writing in (('优化笔记', '正在把课堂内容插进笔记'), ('补进笔记', '正在写笔记'), ('复盘', '正在写复盘')):
        got = run('k => phases[k] || []', label)
        assert 'Claude 没额度了，改由 DeepSeek 来写' in got and writing in got[got.index('Claude 没额度了，改由 DeepSeek 来写'):], (label, got)
    # 离上限很近、前一份还在写着占了位置：这次也先用 DeepSeek，可是额度没用完，不能说「没额度了」
    Cl.reset()
    Cl.hush = 3
    run('Claude.retryNow()')
    run(SPEND, [99.9, 100])
    run("phases = {}; window.first = AI.write('notes', { courseName: 'x', title: 'y', sources: [{ name: 'a', text: 'b' }], style: 'detailed' }, { system: 's', user: 'u', purpose: 'notes' }).catch(() => {}); 0")
    run("async () => appendFromFiles(await DB.get('notes', 'n'), State.courses.find(c => c.id === 'c'), ['f'], () => {})")
    assert '离 Claude 这个月的上限很近了，这次先用 DeepSeek 写' in run("phases['补进笔记']") and not [x for x in run("phases['补进笔记']") if '没额度' in x], run('phases')
    run("first")
    run(SPEND, [0, 100])
    print('OK 补进笔记、优化笔记、复盘：换成 DeepSeek 时进度条说一声；只是离上限很近的，不说成没额度了')

    # 「重新回答」撞上没额度、又没人顶：原来的回答放回去，也不叫人再点一次
    Cl.reset()
    run("Claude.retryNow(); Settings.save({ deepseekKey: '' })")
    run("location.hash = 'ask-c'")
    p.wait_for_selector('#chat-log .chat-empty')
    w.ask('什么是商誉', 2)
    was = run("DB.get('courses','c').then(c => c.chat.at(-1).content)")
    Cl.status = LOW
    p.click('#chat-log [data-act="redo"]')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('重新回答没成功')")
    said = p.text_content('#toast')
    assert said.endswith('原来的回答还在。') and '填一个 DeepSeek key' in said and run("DB.get('courses','c').then(c => c.chat.at(-1).content)") == was, said

    # 没有 DeepSeek key：速览卡片说清楚为什么、填什么；撞上时的提示不叫人再点
    run("Claude.retryNow(); Settings.save({ deepseekKey: '' })")
    run("location.hash = 'session-w3'")
    p.click('#s-tab-brief')
    p.click('#bf-go')
    p.wait_for_selector('.brief-error')
    said = p.text_content('#toast')
    assert '速览没整理成：Claude 说额度用完了' in said and '填一个 DeepSeek key' in said and '再点一次' not in said, said
    empty = w.text('.brief-empty')
    assert '额度用完了' in empty and '填一个 DeepSeek key' in empty and '约花' not in empty and '去设置填 DeepSeek key' in empty and p.locator('.brief-empty a[href="#settings~ai"]').count() == 1, empty
    # 别的出错照旧说可以再点
    run('Claude.retryNow()')
    Cl.status = (500, 'api_error', 'x')
    run('Claude.cfg.backoff = [10, 10]')
    run("location.hash = 'home'")
    p.wait_for_selector('.study-home')
    run("location.hash = 'session-w3'")
    p.click('#s-tab-brief')
    p.click('#bf-go')
    p.wait_for_function("document.querySelector('#toast').textContent.includes('可以再点一次「整理速览」')")
    # 课后翻译：只有 Haiku 能用、它又没额度，说清楚差哪一步，填过的不再叫人填
    Cl.reset()
    run(SPEND, [20, 20])
    for patch, want, no, to in (("{ translateProvider: 'claude' }", '也没填 DeepSeek key', '挡住', 'ai'), ("{ translateProvider: 'claude', deepseekKey: 'x', blockClassDeepSeek: true }", '关掉「课堂翻译不用 DeepSeek」，或者把翻译方式改成模型池', '填一个', 'translate'),
                                ("{ translateProvider: 'pool', geminiKey: '', deepseekKey: 'x', blockClassDeepSeek: true }", '关掉「课堂翻译不用 DeepSeek」，或者填一个免费翻译服务的 key', '填一个 DeepSeek', 'translate')):
        run("s => { Settings.save({ deepseekKey: '', geminiKey: 'x', blockClassDeepSeek: false, ...s }); document.querySelector('#toast').hidden = true; }", run('() => (%s)' % patch))
        run("async () => { await DB.patch('sessions', 'w3', s => { s.segments.forEach(g => { g.zh = ''; g.status = 'done'; }); }); location.hash = 'home'; }")
        p.wait_for_selector('.study-home')
        run("location.hash = 'session-w3'")
        p.click('#s-tab-text')
        p.click('#s-fix')
        p.wait_for_selector('#ak-go')
        box = w.text('#modal-box')
        assert 'Claude 的额度用完了' in box and want in box and no not in box and p.get_attribute('#ak-go', 'href') == '#settings~' + to, box
        p.click('#modal-box button[data-close]')
    w.close('没额度又没人顶：速览卡片、提示条、课后翻译都说清楚差什么，不叫人再点一次')


# ======================================================================
# 课堂翻译的几种选法：说的和实际用的对得上
# ======================================================================
def check_class_choice(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.p.evaluate
    run(NOTE_SEED)
    hint = lambda **s: run("s => { Settings.save({ claudeKey: '', deepseekKey: '', geminiKey: 'x', blockClassDeepSeek: false, translateProvider: 'pool', draftMode: 'free', translatePace: 'fast', ...s }); return [classTranslationHint(Settings.load()), AI.translateBlocker({ classroom: true })]; }", s)
    # 没填 Claude key 的：和以前一样，不提 Haiku
    said, why = hint(deepseekKey='x')
    assert 'Haiku' not in said and 'Claude' not in said and 'DeepSeek' in said and not why, said
    said, why = hint(claudeKey='x', deepseekKey='x')
    assert said.index('Claude Haiku（付费') < said.index('DeepSeek') and not why, said
    # 只用 Claude Haiku
    said, why = hint(claudeKey='x', deepseekKey='x', translateProvider='claude', draftMode='claude')
    assert '草稿使用 Claude Haiku' in said and '正式翻译使用 Claude Haiku' in said and '额度用完会换成 DeepSeek' in said and not why, said
    said, why = hint(deepseekKey='x', translateProvider='claude', draftMode='claude')
    assert '还没填 Claude key' in said and '现在用 DeepSeek 翻译' in said and '草稿使用 DeepSeek' in said and not why, said
    said, why = hint(claudeKey='x', deepseekKey='x', translateProvider='claude', blockClassDeepSeek=True)
    assert '已阻止使用 DeepSeek' in said and not why, said
    said, why = hint(deepseekKey='x', translateProvider='claude', blockClassDeepSeek=True)
    assert '现在翻不了' in said and why, (said, why)
    # 额度用完
    run(SPEND, [20, 20])
    said, why = hint(claudeKey='x', deepseekKey='x', translateProvider='claude')
    assert '额度用完了' in said and '现在用 DeepSeek 翻译' in said and not why, said
    said, why = hint(claudeKey='x', translateProvider='claude')
    assert '额度用完了' in said and '现在翻不了。照样能录音' in said and why, (said, why)
    # 点「开始录音」：只是没额度的照样开录，说一声课后能补翻；设置没弄好的才拦下
    record = lambda: run("""async () => { let n = 0; Settings.save({ liveEnglishOnly: false }); const ask = micState; micState = async () => "granted"; document.querySelector('#toast').textContent = '';
      const b = document.body.appendChild(document.createElement('button')); bindRecordingStart(b, async () => { n++; }); await b.onclick(); b.remove(); micState = ask; return [n, document.querySelector('#toast').textContent]; }""")
    n, said = record()
    assert n == 1 and '额度用完了' in said and '录音照常' in said and '课后可以补翻' in said, (n, said)
    for patch, want in ((dict(translateProvider='claude'), '还没填 Claude key'), (dict(deepseekKey='x', translateProvider='deepseek', blockClassDeepSeek=True), '冲突')):
        hint(**patch)
        n, said = record()
        assert n == 0 and want in said, (n, said)
    # 录音页那条「翻译翻不了」的横幅：又翻出来了才收，连接状态变了不收；别的横幅不受它影响
    shown = run("""() => { const box = document.body.appendChild(document.createElement('div')); box.innerHTML = '<span id="l-status"></span><div id="l-err"></div>'; const err = box.lastChild, out = [], was = State.live;
      State.live = { goneSaid: true }; liveUI.error('翻不了', 'tr'); for (const st of ['live', 'reconnecting', 'live']) liveUI.status(st); out.push(err.hidden);
      State.live.goneSaid = false; liveUI.status('live'); out.push(err.hidden); liveUI.error('存不进本机'); liveUI.status('live'); out.push(err.hidden); State.live = was; box.remove(); return out; }""")
    assert shown == [False, True, False], shown
    said, why = hint(claudeKey='x', deepseekKey='x')
    assert '额度用完了（' in said and '恢复），现在不会用 Haiku' in said and not why, said
    # 设置页：两个新选项选得上、存得住；Haiku 开关默认开
    run("Settings.save({ claudeKey: 'x', claudeBudget: 100 })")
    run("location.hash = 'settings~translate'")
    p.wait_for_selector('#t-prov')
    assert p.is_checked('#s-classclaude') and run('Settings.defaults.classClaude') is True
    p.select_option('#t-prov', 'claude')
    p.wait_for_function("document.querySelector('#set-policy').textContent.includes('正式翻译使用 Claude Haiku')")
    assert p.is_disabled('#p-fb') and '不起作用' in w.text('#s-classclaude-st')
    run("location.hash = 'settings~ai'")
    p.wait_for_selector('#d-mode')
    p.select_option('#d-mode', 'claude')
    assert run("(({ translateProvider, draftMode }) => [translateProvider, draftMode])(Settings.load())") == ['claude', 'claude']
    # 用量页：草稿翻译有中文名
    run("AI.Costs.add('cl_draft', { calls: 3, usd: .02 }); AI.Costs.add('claude', { calls: 3, usd: .02 }); location.hash = 'settings~usage'")
    p.wait_for_selector('#cl-costs .bars')
    assert '草稿翻译（Haiku）' in w.text('#cl-costs')
    w.close('课堂翻译：只用 Haiku、草稿用 Haiku、没填 key、额度用完、不许用 DeepSeek，每种说的都和实际一致')


# AI 写的字里夹着网页代码：不能改页面、不能让人填表、不能自己去外面取图
def check_markdown(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.p.evaluate
    # 画 Markdown 的两个库走 CDN，测试里拦掉了：换成假的，看交给 DOMPurify 的名单，和它放行以后怎么处理图片
    out = run("""() => {
      window.marked = { parse: t => t };
      window.DOMPurify = { sanitize: (h, c) => { window.cfg = c || {}; const t = document.createElement('template'); t.innerHTML = h;
        for (const k of cfg.FORBID_TAGS || []) t.content.querySelectorAll(k).forEach(x => x.remove());
        for (const k of cfg.FORBID_ATTR || []) t.content.querySelectorAll('[' + k + ']').forEach(x => x.removeAttribute(k)); return t.innerHTML; } };
      return { html: md('<style>body{display:none}</style><p style="position:fixed">正文</p><form action="https://evil.test"><input name="key"></form><input type="checkbox" disabled=""> 一项'
        + '<img src="https://evil.test/a.png?q=note" alt="图"><img src="//evil.test/b.png"><img src="data:image/png;base64,AA=="><img src="icon-180.png"><table><tbody><tr><td>格</td></tr></tbody></table>'), cfg };
    }""")
    html = out['html']
    for no in ('<style', '<form', 'position:fixed', 'name="key"', '<img src="https://evil', '<img src="//evil'):
        assert no not in html, (no, html)
    for yes in ('正文', 'type="checkbox"', '<img src="data:', '<img src="icon-180.png"', '图片：图</a>', '图片：//evil.test/b.png</a>', 'rel="noopener noreferrer"', '<div class="tbl"><table>'):
        assert yes in html, (yes, html)
    assert {'style', 'form', 'textarea', 'select', 'button'} <= set(out['cfg']['FORBID_TAGS']) and {'style', 'srcset'} <= set(out['cfg']['FORBID_ATTR'])
    run("h => { document.querySelector('#view').innerHTML = h; }", html)
    p.wait_for_timeout(200)
    assert not [u for u in w.blocked if 'evil' in u], w.blocked
    w.close('回答里夹着网页代码：样式、表单去掉，外面的图片换成链接不自动取；表格、勾选清单、本机的图照旧')


# 开屏检查里「AI 服务」那一行
SPLASH_KEYS = """async () => { document.querySelector('#sp-checks')?.remove(); const b = document.createElement('div'); b.id = 'sp-checks'; b.hidden = true; document.body.append(b);
  window.__tkSplashSkip = false; await splashChecks(); window.__tkSplashSkip = true; const row = [...b.children].find(x => x.textContent.includes('AI 服务')); b.remove(); return row.textContent.replace(/^.*?AI 服务/, '').trim(); }"""


# ======================================================================
# 三种宽度、深浅色：问 AI、设置、新手引导都不横着溢出
# ======================================================================
OVER = """sel => {
  const out = [], W = document.documentElement.clientWidth;
  if (document.documentElement.scrollWidth > W + 1) out.push('整页横向溢出 ' + document.documentElement.scrollWidth + ' > ' + W);
  for (const root of document.querySelectorAll(sel)) { const r = root.getBoundingClientRect();
    for (const el of root.querySelectorAll('*')) { const b = el.getBoundingClientRect(); if (!b.width || el.closest('.chat-quick, .seg *, .gnav, table, [hidden], option')) continue;
      if (b.right > r.right + 1 || b.left < r.left - 1) out.push((el.id || el.className || el.tagName) + ' 伸出去了 ' + Math.round(b.right - r.right)); } }
  return out.slice(0, 5);
}"""


def check_layout(browser, base):
    for width, height, touch in ((340, 740, True), (390, 844, True), (820, 1180, True), (1440, 900, False)):
        for scheme in ('light', 'dark'):
            w = Page(browser, base, width, height, scheme, touch)
            p, run = w.p, w.p.evaluate
            run(RECALL_SEED)
            run(USE)
            Cl.answer, Cl.cut, Cl.mid = MD * 2, 60, ('overloaded_error', 'Overloaded ' * 20)
            run("location.hash = 'ask-c'")
            p.wait_for_selector('#chat-log .chat-empty')
            w.ask('问一句', 2)
            w.how()
            box = p.locator('#chat-deeper').bounding_box()
            assert box['height'] >= (38 if touch else 28) and box['width'] >= 70, box
            bad = run(OVER, '.chat')
            w.how('[data-m="fast"]')
            bad += run(OVER, '.chat')
            p.locator('#chat-log details').last.evaluate('d => { d.open = true; }')
            bad += run(OVER, '.chat')
            SHOT and p.screenshot(path=f'{SHOT}/ask-{width}-{scheme}.png')
            # 笔记页右侧抽屉
            run("location.hash = 'note-n'")
            p.wait_for_selector('#n-ask')
            p.click('#n-ask')
            p.wait_for_selector('#drawer.open #chat-how')
            p.wait_for_timeout(250)
            w.how()
            bad += run(OVER, '#drawer .chat')
            w.how('[data-m="fast"]')
            bad += run(OVER, '#drawer .chat')
            log = p.locator('#drawer .chat-log').bounding_box()
            assert log['height'] >= 120, f'聊天记录被挤得太矮：{log}'
            SHOT and p.screenshot(path=f'{SHOT}/drawer-{width}-{scheme}.png')
            p.click('#dr-x')
            # 上课工作台的右栏（最窄的一种聊天框；窄屏上默认收着，先点开）
            run("location.hash = 'desk-n'")
            p.wait_for_selector('#dk-rtabs [data-r="chat"]', state='attached')
            if not p.is_visible('#dk-rtabs [data-r="chat"]'):
                p.click('.dk-toggles [data-col="right"]')
            p.click('#dk-rtabs [data-r="chat"]')
            p.wait_for_selector('#dk-right #chat-how')
            p.wait_for_timeout(300)
            w.how()
            bad += run(OVER, '#dk-right .chat')
            w.how('[data-m="fast"]')
            bad += run(OVER, '#dk-right .chat')
            bad += run("(() => { const b = document.querySelector('#dk-right #chat-send').getBoundingClientRect(), r = document.querySelector('#dk-right').getBoundingClientRect(); return b.bottom > r.bottom + 1 ? ['「发送」被挤出去 ' + Math.round(b.bottom - r.bottom)] : []; })()")
            SHOT and p.screenshot(path=f'{SHOT}/desk-{width}-{scheme}.png')
            run("location.hash = 'settings~ai'")
            p.wait_for_selector('#k-claude')
            p.wait_for_timeout(150)
            bad += run(OVER, '#view')
            SHOT and p.screenshot(path=f'{SHOT}/settings-{width}-{scheme}.png', full_page=True)
            # 话最长的时候：额度用完、DeepSeek 顶着
            run(SPEND, [20, 20])
            run("Settings.save({ deepseekKey: 'x' })")
            for page in ('settings~translate', 'settings~usage', 'settings', 'settings~ai'):
                run("h => { location.hash = h; }", page)
                p.wait_for_timeout(150)
                bad += run(OVER, '#view')
                SHOT and p.screenshot(path=f'{SHOT}/{page.replace("~", "-")}-spare-{width}-{scheme}.png', full_page=True)
            run('setupGuide(0)')
            p.wait_for_selector('#modal-box [data-via="claude"]')
            bad += run(OVER, '#modal-box')
            p.click('#modal-box [data-via="deepseek"]')
            bad += run(OVER, '#modal-box')
            bad += run("[...document.querySelectorAll('#modal-box [data-via]')].filter(b => b.getBoundingClientRect().bottom > b.parentElement.getBoundingClientRect().bottom + 1).map(b => '二选一的按钮被切掉了一截')")
            SHOT and p.screenshot(path=f'{SHOT}/guide-{width}-{scheme}.png')
            assert not bad, (width, scheme, bad)
            w.close(f'{width} 宽 · {"深色" if scheme == "dark" else "浅色"}：问 AI、抽屉、设置、新手引导都不溢出')


# ======================================================================
# 说得清、不挡手：老师刚才问了什么用最快的一档；想的时候进度在走；提示条不盖住输入框；升级后说一声现在用谁
# ======================================================================
# 提示条有没有压到输入框
HITS = "(() => { const a = document.querySelector('#toast').getBoundingClientRect(), b = document.querySelector('#chat-log') && document.querySelector('.chat-in').getBoundingClientRect(); return !!b && a.height > 0 && a.top < b.bottom && a.bottom > b.top; })()"


def check_teacher(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.p.evaluate
    run(RECALL_SEED)
    run(USE)
    run("DB.patch('notes', 'n', n => { n.sessionIds = ['w3']; })")
    run("location.hash = 'note-n'")
    p.wait_for_selector('#n-ask')
    p.click('#n-ask')
    p.wait_for_selector('#drawer.open #chat-how')
    # 先选「详细」再问：人在等着接话，这一问不看回答方式，用最快的一档、不思考
    w.how('[data-m="deep"]')
    p.click('#drawer [data-q="teacher"]')
    p.wait_for_function(IDLE, arg=2)
    b = Cl.log[-1]
    assert (run('ids')[-1], b['model'], b.get('thinking'), len(b['messages'])) == ('chat_teacher', HAIKU, {'type': 'disabled'}, 1) and b['max_tokens'] <= 1500, (run('ids'), b['model'], b.get('thinking'))
    assert 'ledger entry number 13' in json.dumps(b) and w.text('#chat-log .msg.assistant .by') == 'Claude Haiku 5.5'
    # 平常问的照旧：主力那一档，按他选的「详细」
    w.ask('商誉是什么', 4)
    assert (run('ids')[-1], Cl.log[-1]['model'], Cl.log[-1]['output_config']['effort']) == ('chat_note', OPUS, 'medium')
    # 刚聊过就想换回答方式：写明要重新读一遍材料；没聊过、开了新对话的不写
    w.how()
    assert '材料要重读一遍' in w.text('#chat-how-note')
    w.how('[data-m="fast"]')
    run("location.hash = 'ask-c2'")
    p.wait_for_selector('#chat-log .chat-empty')
    w.how()
    assert p.is_hidden('#chat-how-note')
    w.close('「老师刚才问了什么」：Haiku 5.5、不思考、不看「详细」；平常问的照旧；聊到一半换回答方式会说要重新读材料')


def check_thinking(browser, base):
    w = Page(browser, base)
    p, run = w.p, w.p.evaluate
    run(RECALL_SEED)
    run(USE)
    run("DB.patch('sessions', 'w3', s => { delete s.brief; })")
    Cl.hush, Cl.answer = 2.6, None
    run("location.hash = 'session-w3'")
    p.click('#s-tab-brief')
    p.wait_for_selector('#bf-go')
    assert '约花 0.1 到 0.2 美元' in w.text('.brief-empty'), w.text('.brief-empty')
    p.click('#bf-go')
    # Claude 平时不给看它在想什么：进度要走、要写想了几秒，不能停在「正在连接」，也不能写「已思考 0 字」
    p.wait_for_function("/正在想… [12] 秒/.test(document.body.innerText) && document.body.innerText.includes('正在读转写、理清思路')")
    assert '已思考 0 字' not in run('document.body.innerText') and '一般一两分钟' in w.text('#s-pane-brief')
    until(p, "async () => !!(await DB.get('sessions', 'w3')).brief")
    w.close('Claude 先想再写：进度写着「正在想… N 秒」，不会停在「正在连接」；速览写明要一两分钟、约 0.1 到 0.2 美元')


def check_told(browser, base):
    w = Page(browser, base, 390, 844, touch=True)
    p, run = w.p, w.p.evaluate
    # 还没建课程的首页：key 填到哪一步就写到哪一步，填好了不再写「设置」
    for st, want in (('{}', '设置 AI 笔记和转写'), ("{ claudeKey: 'x' }", '还差 Gemini 的 key'), ("{ geminiKey: 'x' }", '还差'), ("{ claudeKey: 'x', geminiKey: 'x' }", 'AI 已经配好')):
        run("st => { Settings.save({ deepseekKey: '', claudeKey: '', geminiKey: '', textProvider: 'claude', ...st }); location.hash = 'settings'; }", run('() => (%s)' % st))
        p.wait_for_selector('.set-cats')
        run("location.hash = 'home'")
        p.wait_for_selector('#welcome-guide')
        assert want in w.text('#welcome-guide b'), (st, w.text('#welcome-guide'))
    p.click('#welcome-guide')
    p.wait_for_selector('#k-claude')

    # 升级后自动改成先用 Claude 的：首页说一声每月最多花多少；点「去看看」或 ✕ 都不再出现
    run(RECALL_SEED)
    run("Settings.save({ claudeKey: '%s', deepseekKey: '%s', newClaude: true, autoBrief: false })" % (KEY, KEY))
    home = lambda: (run("location.hash = 'settings'"), p.wait_for_selector('.set-cats'), run("location.hash = 'home'"), p.wait_for_selector('.study-home'), p.wait_for_timeout(100))
    home()
    said = w.text('[data-hint="claude6"]')
    assert '现在默认用 Claude' in said and '每月最多花 100 美元，用完自动换 DeepSeek' in said, said
    F.no_overflow(p, '[data-hint="claude6"]')
    p.click('[data-hint="claude6"] a')
    p.wait_for_selector('#k-claude')
    home()
    assert p.locator('[data-hint="claude6"]').count() == 0, '看过就不再说'

    # 手机上「还不能生成」的提示条不能盖住它说的那行原因
    run("Settings.save({ claudeKey: '', deepseekKey: '', textProvider: 'claude' }); DB.put('files', { id: 'f', courseId: 'c', name: 'Week 1.pdf', type: 'application/pdf', status: 'ready', text: 'x', pages: 1, createdAt: 1, level: { level: 'easy', why: 'x' } })")
    run("generateModal({ course: State.courses.find(c => c.id === 'c'), preselect: ['f'] })")
    p.wait_for_selector('#g-est a')
    p.click('#g-go')
    p.wait_for_selector('#toast:not([hidden])')
    assert not run("(() => { const a = document.querySelector('#toast').getBoundingClientRect(), b = document.querySelector('#g-est').getBoundingClientRect(); return a.top < b.bottom && a.bottom > b.top; })()")
    p.click('#g-est a')   # 点原因就去设置，窗口收起
    p.wait_for_selector('#k-claude')
    assert p.locator('#g-go').count() == 0

    # 提示条：在问 AI 里挪到输入框上面；换页以后，上一页的收掉，刚弹的和写明要停很久的留着
    run("Settings.save({ claudeKey: '', deepseekKey: '', textProvider: 'claude' }); location.hash = 'ask-c'")
    p.wait_for_selector('#chat-log .chat-nokey')
    p.fill('#chat-text', '没填 key 能问吗')
    p.click('#chat-send')
    p.wait_for_function("document.querySelector('#toast').textContent === '还不能问 AI，原因写在上面。打的字还在' && !document.querySelector('#toast').hidden")
    assert not run(HITS) and p.input_value('#chat-text') == '没填 key 能问吗'
    run("toast('一句很长的提示，' .repeat(12), 5000)")
    assert not run(HITS), '长的也不能压住'
    p.wait_for_timeout(1100)
    run("location.hash = 'home'")
    p.wait_for_timeout(300)
    assert p.is_hidden('#toast'), '上一页的提示条没收'
    for ms, wait in ((2800, 0), (9000, 1100)):
        run("ms => { toast('x', ms); }", ms)
        p.wait_for_timeout(wait)
        run("location.hash = location.hash === '#home' ? 'settings' : 'home'")
        p.wait_for_timeout(100)
        assert p.is_visible('#toast'), (ms, wait)
    w.close('该说的说在当场：欢迎页写差哪个 key、升级后说一声现在用 Claude、提示条不盖住输入框也不跟着换页')


import os
SHOT = os.environ.get('TKB_SHOTS', '')   # 想看截图时给一个文件夹路径
DS0 = 0
CHECKS = [check_guide, check_notes, check_chat, check_rest, check_catchup, check_settings, check_spare, check_class_choice, check_markdown, check_layout, check_spare_chat, check_spent, check_teacher, check_thinking, check_told]


if __name__ == '__main__':
    import sys
    ThreadingHTTPServer.request_queue_size = 64
    server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(ROOT)))
    Thread(target=server.serve_forever, daemon=True).start()
    try:
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                for fn in CHECKS:
                    if len(sys.argv) > 1 and fn.__name__ not in sys.argv[1:]:
                        continue
                    DS0 = len(Fake.of('deepseek'))
                    fn(browser, f'http://127.0.0.1:{server.server_port}/')
            finally:
                browser.close()
    finally:
        server.shutdown()
        server.server_close()
