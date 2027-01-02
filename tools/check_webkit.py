"""用 Safari 的引擎（WebKit）把主要页面走一遍。只能在装了 Xcode（或命令行工具）的 Mac 上跑，别的机器直接跳过。

别的浏览器测试用的都是 Chromium，Safari 特有的毛病（下拉框把页面撑宽、隐身模式存不了录音这类）查不出来。
这里现编一个看不见的小窗口（webkit_view.swift），不下载、不装东西、不抢焦点，只许连本机。
它不是真 iPad：没有触屏、没有 Apple Pencil、没有真麦克风，键盘弹出和切后台也测不到，这些仍然要真机看。

  python3 -B tools/check_webkit.py            全跑（约一分钟）
  python3 -B tools/check_webkit.py 存图的文件夹  顺便把每一页截图存下来
"""
import json
import re
import shutil
import subprocess
import sys
import tempfile
import time
from functools import partial
from http.server import ThreadingHTTPServer
from pathlib import Path
from threading import Thread

import check_chat_ui as C
from check_chat_ui import ANSWER, INIT, LIBS, NEXT, QUESTION, SEED, THINK, Say
from check_features import ROOT

UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15'
SHOTS = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else None


class Handler(C.Handler):
    def do_GET(self):
        name = self.path.split('?')[0]
        if name.startswith('/__cdn/'):
            return self.give((LIBS / name[7:]).read_bytes(), 'text/javascript')
        if name in ('/', '/index.html'):
            html = (ROOT / 'index.html').read_text('utf-8')
            if C.HAS_LIBS:   # 本机有现成的 marked、purify 就用，没有就和断网时一样走应用自己的退路
                html = re.sub(r'https://cdnjs[^"]*/(marked|purify)\.min\.js', r'/__cdn/\1.min.js', html)
            return self.give(re.sub(r'<script src="https://cdnjs[^"]*"></script>', '', html).encode(), 'text/html; charset=utf-8')
        return super().do_GET()

    def give(self, data, kind):
        self.send_response(200)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class Win:
    """一个全新的 WebKit 窗口，数据用完就删"""
    all = []

    def __init__(self, tool, base, width, height, device, dark=False):
        self.name = f'{device} {width}{" 深色" if dark else ""}'
        self.proc = subprocess.Popen([tool], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, text=True)
        Win.all.append(self.proc)
        init = "try { Object.defineProperty(ServiceWorkerContainer.prototype, 'register', { value: async () => ({ addEventListener() {}, update: async () => {} }) }); } catch (e) {}"
        if device != 'desktop':
            init += "Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });"
        self.do(op='open', url=base + ('' if device == 'desktop' else '?device=' + device), w=width, h=height, dark=dark, init=init + INIT, ua=UA)
        self.wait("!!document.querySelector('.welcome')")
        self.js('return await (' + SEED + ')()')
        self.js('for (const id of ["f9", "f5"]) await DB.patch("files", id, x => { x.size = 200000; })')
        self.wait("!document.querySelector('#splash') || document.querySelector('#splash').hidden || getComputedStyle(document.querySelector('#splash')).opacity === '0'")

    def do(self, **o):
        self.proc.stdin.write(json.dumps(o, ensure_ascii=False) + '\n')
        self.proc.stdin.flush()
        r = json.loads(self.proc.stdout.readline())
        assert r.get('ok'), f'{self.name}：{r.get("error")}'
        return r.get('value')

    def js(self, code, **args):
        return self.do(op='js', code=code, args=args)

    def wait(self, what, secs=10):
        end = time.time() + secs
        while not self.js('return ' + what):
            assert time.time() < end, f'{self.name}：等不到 {what}'
            time.sleep(.05)

    def shot(self, key):
        if SHOTS:
            SHOTS.mkdir(parents=True, exist_ok=True)
            self.do(op='shot', path=str(SHOTS / f'{self.name.replace(" ", "-")}-{key}.png'))

    def close(self):
        # 「ResizeObserver loop」是浏览器自己的提醒，不是错
        errors = [x for x in self.do(op='errors') if 'ResizeObserver loop' not in x]
        self.do(op='bye')
        self.proc.stdin.close()
        self.proc.wait(5)
        assert not errors, f'{self.name} 脚本报错：{errors[:3]}'


PAGES = ['home', 'course-c', 'course-c~recs', 'course-c~notes', 'session-w9', 'session-w6', 'note-n', 'note-n9', 'desk-n9', 'ask-c', 'settings', 'settings~ai', 'settings~trans', 'review', 'vocab', 'wrong', 'marks', 'live', 'live-c']


def check_pages(tool, base):
    for size in ((820, 1180, 'ipad'), (390, 844, 'phone', True), (1440, 900, 'desktop')):
        w = Win(tool, base, *size)
        for page in PAGES:
            w.js('location.hash = h', h=page)
            time.sleep(.35)
            over, words, bad = w.js("return [document.documentElement.scrollWidth - innerWidth, document.querySelector('#view').innerText.length, (document.body.innerText.match(/页面出错了|undefined|NaN|\\[object/) || [''])[0]]")
            assert over <= 1, f'{w.name} {page}：页面比屏幕宽 {over}px，能左右拖'
            assert words > 5 and not bad, f'{w.name} {page}：{bad or "是空的"}'
            thin = w.js("return [...document.querySelectorAll('#view select')].filter(s => { const c = getComputedStyle(s); return s.offsetWidth && (s.offsetHeight < 30 || c.backgroundImage === 'none' || parseFloat(c.paddingRight) < 20); }).map(s => s.id || s.className || s.name || s.outerHTML.slice(0, 60))")
            assert not thin, f'{w.name} {page}：下拉框被压扁了，或者箭头没了 {thin}'
            w.shot(page.replace('~', '_'))
        w.close()
        print(f'OK {w.name}：{len(PAGES)} 个页面都打得开，不横向溢出，没有脚本报错', flush=True)


def check_ask(tool, base):
    w = Win(tool, base, 820, 1180, 'ipad')
    log = "document.querySelector('#chat-log')"
    w.js("location.hash = 'session-w9'")
    w.wait("!!document.querySelector('#s-ask')")
    w.js("document.querySelector('#s-ask').click()")
    w.wait("!!document.querySelector('#drawer.open #chat-text')")
    Say.play(('think', THINK), ('wait', 'a'), ('text', ANSWER[:600]), ('wait', 'b'), ('text', ANSWER[600:] + NEXT))
    w.js("const t = document.querySelector('#chat-text'); t.value = q; t.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#chat-send').click()", q=QUESTION)
    w.wait("document.querySelector('.busy')?.textContent.includes('15,394')")
    w.shot('ask-think')
    Say.go('a')
    w.wait("document.querySelector('.busy .msg-body')?.textContent.includes('69,000')")
    time.sleep(.2)
    top = w.js(f'return {log}.scrollTop')
    Say.go('b')
    w.wait(f"document.querySelectorAll('#chat-log .msg').length === 2 && !document.querySelector('#chat-log .msg.busy')")
    time.sleep(.2)
    assert w.js(f'return {log}.scrollTop') == top, '写完那一下页面跳了'
    assert w.js("return document.querySelectorAll('#chat-log .tref:not([disabled])').length") >= 4, '回答里的时间应当能点'
    assert w.js(f'return {log}.scrollWidth - {log}.clientWidth') <= 1, '消息区横向溢出'
    w.js("document.querySelector('#chat-log .tref:not([disabled])').click()")
    w.wait("document.body.innerText.includes('The recoverable amount is what you can get back')")
    w.shot('ask-cite')
    # Safari 里拼音选词的回车：compositionend 先到，keydown 后到，只有 keyCode 是 229
    sent = len(Say.log)
    w.js("""const t = document.querySelector('#chat-text'); t.value = '测试'; t.dispatchEvent(new Event('input', { bubbles: true }));
      t.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true })); t.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      const e = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }); Object.defineProperty(e, 'keyCode', { get: () => 229 }); t.dispatchEvent(e)""")
    time.sleep(.3)
    assert len(Say.log) == sent, '拼音选词的回车把话发出去了'
    w.close()
    print('OK 问 AI：思考、写完不跳、时间能点、原话卡片、拼音回车', flush=True)


# 麦克风换成本机合成的一个音（不出声），听写服务换成假的：每 0.4 秒多给一个词，24 个词一段。收音、降采样、存块、停止、拼回放都是真代码
LIVE = r"""
  Settings.save({ geminiKey: 'test-key-not-real', liveEnglishOnly: true, saveAudio: true, autoBrief: false });
  window.micState = async () => 'granted';
  const ac = new AudioContext(), to = ac.createMediaStreamDestination(), g = ac.createGain(), o = ac.createOscillator();
  o.frequency.value = 300; g.gain.value = .3; o.connect(g); g.connect(to); o.start(); await ac.resume(); window.__tone = ac;
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async () => to.stream.clone(), enumerateDevices: async () => [], addEventListener() {} } });
  const WORDS = 'so we look at the recoverable amount and compare it with the carrying amount of the machine before we write the loss down today'.split(' ');
  window.WebSocket = class {
    constructor() { this.readyState = 0; this.n = 0; this.words = []; setTimeout(() => { this.readyState = 1; this.onopen?.({}); }, 30); }
    say(x) { this.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(x)).buffer }); }
    send(t) {
      if (JSON.parse(t).setup) { setTimeout(() => this.say({ setupComplete: {} }), 30); return; }
      if (!t.includes('audio/pcm') || ++this.n % 4) return;
      this.words.push(WORDS[this.words.length]);
      this.say({ serverContent: { interimInputTranscription: { text: this.words.join(' ') } } });
      if (this.words.length === WORDS.length) { this.say({ serverContent: { inputTranscription: { text: this.words.join(' ') + '.' } } }); this.words = []; }
    }
    close() { this.readyState = 3; setTimeout(() => this.onclose?.({ code: 1000, reason: '' }), 5); }
  };
  location.hash = 'live-c';
"""


def check_record(tool, base):
    w = Win(tool, base, 820, 1180, 'ipad')
    w.js(LIVE)
    w.wait("!!document.querySelector('#l-start')")
    w.js("document.querySelector('#l-start').click()")
    w.wait("!!document.querySelector('#l-stop') && State.live?.newSamples > 0")
    begin = time.time()
    first = w.js('return State.live.newSamples / 16000')
    time.sleep(22)
    got, secs = w.js('return State.live.newSamples / 16000') - first, time.time() - begin
    assert abs(got - secs) < 1, f'过了 {secs:.1f} 秒，只收到 {got:.1f} 秒声音'
    sid = w.js('return State.live.record.id')
    sizes = w.js("return (await DB.byIndex('audio', 'sessionId', id)).map(x => x.blob.size / 32000)", id=sid)
    assert sizes == [20], f'满 20 秒应当存下一块：{sizes}'
    w.shot('record')
    w.js("document.querySelector('#l-stop').click()")
    w.wait('!State.live', 15)
    w.wait("!!document.querySelector('#s-ask')")
    wav, dur, lines = w.js("const a = await sessionWav(id), s = await DB.get('sessions', id); return [a.size / 32000, s.duration, s.segments.length]", id=sid)
    assert abs(wav - dur) < 1.5 and lines >= 2, f'录音 {wav:.1f} 秒，记录 {dur} 秒，{lines} 句'
    w.shot('recorded')
    w.close()
    print(f'OK 上课：{secs:.0f} 秒里一秒没少收，20 秒存一块，停止后能回听，转写 {lines} 句', flush=True)


def main():
    if sys.platform != 'darwin' or not shutil.which('swiftc'):
        print('跳过：这个测试要在装了 Xcode 的 Mac 上跑')
        return
    with tempfile.TemporaryDirectory() as tmp:
        tool = str(Path(tmp) / 'tkb-webkit-view')
        subprocess.run(['swiftc', '-O', '-o', tool, str(ROOT / 'tools' / 'webkit_view.swift')], check=True)
        server = ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=str(ROOT)))
        server.daemon_threads = True
        Thread(target=server.serve_forever, daemon=True).start()
        base, failed = f'http://127.0.0.1:{server.server_port}/', []

        def lane(*checks):
            for fn in checks:
                try:
                    fn(tool, base)
                except Exception as e:
                    failed.append(fn.__name__)
                    print(f'FAIL {fn.__name__}：{e}', flush=True)
        lanes = [Thread(target=lane, args=x) for x in ((check_pages,), (check_ask, check_record))]
        for t in lanes:
            t.start()
        for t in lanes:
            t.join()
        server.shutdown()
        for p in Win.all:   # 中途失败的窗口没来得及自己收尾
            if p.poll() is None:
                p.kill()
                p.wait()
        shutil.rmtree(Path.home() / 'Library' / 'WebKit' / 'tkb-webkit-view', ignore_errors=True)   # 系统给这个小程序单独建的数据文件夹
        sys.exit(1 if failed else 0)


if __name__ == '__main__':
    main()
