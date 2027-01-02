"""隔离浏览器中的听写、翻译、播报和回看。仅仿真，禁止真实收音、发声和对外请求。"""
from playwright.sync_api import sync_playwright
from check_workflows import BASE, serve


def check(browser, device, width, height, snapshot=None):
    errors = []
    ctx = browser.new_context(viewport={'width': width, 'height': height}, has_touch=device != 'desktop',
                              is_mobile=device != 'desktop', locale='zh-CN', reduced_motion='reduce',
                              service_workers='block')
    ctx.route('**/*', serve)
    p = ctx.new_page()
    p.on('pageerror', lambda e: errors.append(str(e)))
    p.set_default_timeout(5000)
    run, wait, click = p.evaluate, p.wait_for_selector, p.click

    def shot(key):
        assert run('document.documentElement.scrollWidth <= innerWidth'), (device, key)
        if snapshot:
            snapshot(p, device, key)

    p.goto(BASE + '?device=' + device, wait_until='networkidle')
    wait('.welcome')
    run("""async()=>{
      await DB.put('courses',{id:'c',name:'MMD1010 Financial Accounting',code:'MMD1010',color:COLORS[2],createdAt:Date.now()});
      await loadCourses();
      Settings.save({geminiKey:'simulated',liveEnglishOnly:true,draftMode:'off',captionView:'en',saveAudio:true});
      Object.defineProperty(window,'speechSynthesis',{value:{
        getVoices:()=>[{lang:'zh-CN',localService:true}],
        speak:u=>{spoken.push(u.text);u.onstart();setTimeout(()=>u.onend?.(),10)}, cancel:()=>{}
      }});
      window.SpeechSynthesisUtterance=class{constructor(t){this.text=t}};
      window.micState=async()=>'granted';
      AudioCapture.prototype.start=async function(){this.stop=()=>{};};
      LiveTranscriber.prototype.start=function(){
        this.stop=async()=>{};this.sendAudio=()=>{};this.unsentSec=()=>0;this.ready=()=>true;
      };
      window.spoken=[]; window.calls=[];
      const source = ['Today we will look at the statement of cash flows.',
        'We classify cash flows into three categories.',
        'These are operating, investing and financing activities.',
        'Remember that profit is not the same as cash flow.',
        'For example, a credit sale increases revenue immediately.',
        'The cash comes in when the customer pays.'];
      const answers = ['今天我们来看看现金流量表。','我们把现金流分为三类。','分别是经营活动、投资活动和筹资活动。',
        '请记住，利润不等于现金流。','例如，赊销商品会立即增加收入。','等客户付款时，才有现金流入。'];
      window.say=i=>{const s=State.live;s.newSamples+=16000*9;
        s.transcriber.onInterim(source[i]);s.transcriber.onFinal(source[i]);};
      AI.translateBatch=async({items,onPartial,classroom,blockDeepSeek})=>{
        if (!classroom || !blockDeepSeek) throw Error('课堂限制未传递');
        calls.push(items.map(g=>g.en));
        const ret=items.map(({id,en})=>({id,zh:answers[source.indexOf(en)]||'客户付款后，现金才到账。'}));
        onPartial?.(Object.fromEntries(ret.map(g=>[g.id,g.zh.slice(0,4)])));
        await new Promise(r=>setTimeout(r,70));
        if(window.missing)return {items:[]};
        return {items:ret,provider:'模拟课堂'};
      };
      location.hash='live-c';
    }""")
    wait('#l-interpret')
    assert p.is_hidden('#l-terms') and p.is_visible('#l-start')   # 关键词、听写方式这些平时折在「更多设置」里
    click('#l-more > summary')
    p.fill('#l-terms','cash flow, credit sale, IFRS')
    click('#l-interpret')
    assert p.input_value('#l-pace') == 'fast'
    p.select_option('#l-pace', 'saver')
    click('#l-enonly')
    click('#l-interpret')
    assert p.input_value('#l-pace') == 'saver'
    assert p.input_value('#l-terms').endswith('IFRS')
    p.select_option('#l-pace', 'fast')
    click('#l-guard')
    assert run('Settings.load().blockClassDeepSeek') and '已阻止' in p.inner_text('#l-policy')
    shot('setup')
    run('''()=>{
      Settings.save({translateProvider:'deepseek',deepseekKey:''});
      $('#l-start').click();
      if (State.startingCapture || State.live) throw Error('未配置翻译仍开录');
      Settings.save({deepseekKey:'simulated'});
      $('#l-start').click();
      if (State.startingCapture || State.live) throw Error('只用 DeepSeek 与本机限制冲突');
      Settings.save({translateProvider:'claude'});
      $('#l-start').click();
      if (State.startingCapture || State.live) throw Error('只用 Claude Haiku，但没填 Claude key、DeepSeek 又被限制，仍开录');
      Settings.save({translateProvider:'pool'});
      window.starts=0;
      AudioCapture.prototype.start=async function(){starts++;this.stop=()=>{}};
      $('#l-start').onclick();$('#l-start').onclick();
    }''')
    wait('#l-stop')
    click('#l-aa > summary')   # 字号、双语、播报都在「Aa」里
    wait('#l-voice')
    assert run('starts===1')
    assert p.input_value('#l-view') == 'both'
    run("window.rec=State.live;rec.transcriber.onStatus('live');say(0)")
    p.wait_for_function("rec.segments[0].status==='done'")
    assert run('spoken.length===0 && calls.length===1')
    # 横幅：「断开了，正在重连」在连上以后自己收起；别的提示（比如存不进本机）不是连接的事，照旧留着
    run("rec.transcriber.onError('实时转写断开了，正在每 10 秒重连一次，网络恢复后会自动接上。','link')")
    assert p.is_visible('#l-err')
    run("rec.transcriber.onStatus('reconnecting')")
    assert p.is_visible('#l-err') and '重新连接中' in p.inner_text('#l-status')
    run("rec.transcriber.onStatus('live')")
    assert p.is_hidden('#l-err') and '实时转写中' in p.inner_text('#l-status')
    run("rec.onError('转写内容存不进本机：模拟。先别关这一页。');rec.transcriber.onStatus('rotating');rec.transcriber.onStatus('live')")
    assert p.is_visible('#l-err') and '存不进本机' in p.inner_text('#l-err')
    # 翻译连不上时状态要写「连不上」，不是「限流」
    run("rec.report('offline')")
    assert '翻译连不上' in p.inner_text('#l-status')
    run("rec.report('live');$('#l-err').hidden=true;$('#toast').hidden=true")
    click('#l-voice')
    click('#l-voice-go')
    for i in range(1, 6):
        run(f'say({i})')
        p.wait_for_function("!rec.translating")
    p.wait_for_function('spoken.length===5')
    assert run("spoken.join('')===rec.segments.slice(1).map(g=>g.zh).join('')")
    assert run("calls.length===6 && calls.every(row=>row.length===1)")
    run("rec.mark();rec.transcriber.onInterim('Now let’s compare the two figures')")
    p.wait_for_function("document.querySelectorAll('#captions .zh').length===6")
    p.wait_for_timeout(280)
    assert run("!$('#tabbar').offsetHeight || $('#interim').getBoundingClientRect().bottom <= $('#tabbar').getBoundingClientRect().top + 1")
    if p.is_hidden('#l-view'): click('#l-aa > summary')   # 刚才点了确认播报的小窗，「Aa」自己收起了
    p.select_option('#l-view','zh')
    assert p.locator('#captions .en').first.is_hidden()
    p.select_option('#l-view','both')
    assert p.locator('#captions .en').first.is_visible()
    click('#l-aa > summary')
    assert p.is_hidden('#l-view')
    run('document.querySelector("#l-clock")._syncClock()')
    shot('interpret')
    click('#l-focus')
    assert p.is_hidden('#side') and p.is_hidden('#tabbar') and p.is_visible('#l-stop')
    assert run("$('#captions').getBoundingClientRect().bottom<=innerHeight")
    shot('focus')
    p.keyboard.press('Escape')
    assert p.get_attribute('#l-focus','aria-pressed')=='false'
    assert run('State.live===rec && starts===1')
    run("window.missing=true;rec.transcriber.onFinal('Cash is received after the customer pays.')")
    wait('#captions [data-retry]')
    assert run("rec.segments.at(-1).zh==='' && spoken.length===5")
    # 麦克风断开后重新打不开：从此没有在收音。转写连接之后换线、重连成功，状态也不能变回绿色的「实时转写中」
    run('''()=>{
      window.startOk=AudioCapture.prototype.start;
      AudioCapture.prototype.start=async function(){throw Error('模拟：麦克风打不开')};
      rec.capture.onLost('mic');
    }''')
    p.wait_for_function("rec.captureDead===true")
    run("AudioCapture.prototype.start=startOk")
    assert '转写已停止' in p.inner_text('#l-status') and '现在没有在录音' in p.inner_text('#l-err')
    run("rec.transcriber.onStatus('rotating');rec.transcriber.onStatus('live');rec.report('slow')")
    assert '转写已停止' in p.inner_text('#l-status') and p.is_visible('#l-err') and run("rec.connectionStatus==='error'")
    run("$('#toast').hidden=true")
    click('#l-stop')
    wait('#s-fix')
    assert run("!Interpreter.active() && State.live===null")
    assert run("async()=>{const s=await DB.get('sessions',rec.record.id);return s.segments.length===7&&s.segments[5].starred&&s.segments[6].status==='failed'}")
    run("window.missing=false")
    click('#s-fix')
    # wait_for_function 不等 async 谓词（Promise 本身是真值，立刻通过），所以自己轮询
    for _ in range(140):
        if p.evaluate("async()=> (await DB.get('sessions',rec.record.id)).segments[6].zh.endsWith('到账。')"): break
        p.wait_for_timeout(50)
    else: raise AssertionError('课后补翻没有落库')
    assert run("spoken.length===5")
    run('''async()=>{
      const s=await DB.get('sessions',rec.record.id);
      s.audioSource='system';
      s.segments.push({id:'incomplete',en:'Do not lose this sentence.',status:'streaming',zh:'半截',t:54});
      Settings.save({liveEnglishOnly:true});
      const l=new LiveSession({resume:s});await l.start();
      if(l.record.audioSource!=='mic'||l.segments.at(-1).status!=='failed'||l.segments.at(-1).zh||l.tq.length)throw Error('续录状态');
      await l.stop();
      Settings.save({liveEnglishOnly:false,translatePace:'balanced'});
      const a=new LiveSession({});await a.start();
      const before=calls.length;
      a.onFinalText('The first sentence is here.');
      if(calls.length!==before)throw Error('均衡模式提前发送');
      a.onFinalText('Our second sentence is here.');
      await new Promise(r=>setTimeout(r,150));
      if(calls.length!==before+1||calls.at(-1).length!==2)throw Error('整批未立即发送');
      await a.stop();
      Settings.save({translatePace:'fast'});
      AI.translateBatch=async()=>{throw Object.assign(new Error('429'),{status:429})};
      const b=new LiveSession({});await b.start();
      b.onFinalText('Wait for the next available provider.');
      await new Promise(r=>setTimeout(r,10));
      if(!b.rateLimited)throw Error('未检测到限流');
      await Promise.race([b.stop(),new Promise((_,reject)=>setTimeout(()=>reject(Error('限流导致停止卡住')),1200))]);
      if(b.segments[0].status==='done')throw Error('限流句丢失');
    }''')
    run("location.hash='settings~translate'")
    wait('#set-guard')
    assert p.is_checked('#set-guard')
    p.select_option('#t-prov','deepseek')
    assert '冲突' in p.inner_text('#set-policy')
    p.select_option('#t-prov','pool')
    click('#set-guard')
    assert run('!Settings.load().blockClassDeepSeek')
    run("location.hash='settings~usage'")
    wait('#cs-m')
    assert '估算' in p.inner_text('#costs') and '¥0</div>' not in p.inner_html('#costs')
    # 在笔记工作台里录音：10 分钟没声音也要提醒（那里没有横幅，用提示条）；断线横幅同样在连上后收起
    run('''async()=>{
      Settings.save({liveEnglishOnly:true});
      await DB.put('notes',{id:'nq',courseId:'c',title:'工作台录音',markdown:'# x',createdAt:Date.now()});
      location.hash='desk-nq';
    }''')
    wait('#dk-rtabs [data-r="live"]', state='attached')
    if not p.is_visible('#dk-rtabs [data-r="live"]'):   # 手机上右栏默认收着，先点开
        click('.dk-toggles [data-col="right"]')
    click('#dk-rtabs [data-r="live"]')
    wait('#dk-start')
    click('#dk-start')
    p.wait_for_function("State.live && State.live.noteId==='nq'")
    wait('#dk-stop')
    assert run("!document.querySelector('#l-quiet') && typeof State.live.onQuiet==='function'")
    run("State.live.onQuiet(12)")
    assert '已经 12 分钟没识别到声音' in p.inner_text('#toast')
    run("State.live.transcriber.onError('实时转写断开了，正在每 10 秒重连一次','link')")
    assert p.is_visible('#l-err')
    run("State.live.transcriber.onStatus('live')")
    assert p.is_hidden('#l-err')
    run("$('#toast').hidden=true")
    # 停止时存储满了：说清楚还差多少秒，能再试；窗口关掉声音也还在，存上以后缺口划掉。工作台和录音页两个停止按钮都要有
    def full_disk(stop):
        run('''()=>{const real=DB.put;window.diskFull=true;
          DB.put=(t,o,...r)=>t==='audio'&&diskFull?Promise.reject(Object.assign(Error('满了'),{name:'QuotaExceededError'})):real.call(DB,t,o,...r);
          window.diskBack=()=>{DB.put=real};
          const s=State.live;window.sid=s.record.id;s.newSamples+=16000*40;s.audioChunks.push(new Int16Array(16000*40).fill(500));}''')
        click(stop)
        p.wait_for_function("State.live===null", timeout=15000)
        wait('#ua-try')
        assert p.inner_text('#ua-n').startswith('40 秒') and '先别关这一页' in p.inner_text('#modal-box')
        click('#ua-try')
        p.wait_for_function("document.querySelector('#ua-msg').textContent.includes('还是存不进去')")
        assert p.is_enabled('#ua-try') and run("dispatchEvent(new Event('beforeunload',{cancelable:true}))") is False
        assert run("DB.get('sessions',sid).then(r=>r.audioHoles.length)") == 1
        shot('unsaved')
        run('diskFull=false')
        click('#ua-try')
        wait('#modal', state='hidden')
        assert '都存好了' in p.inner_text('#toast') and run("dispatchEvent(new Event('beforeunload',{cancelable:true}))") is True
        assert run("DB.get('sessions',sid).then(r=>!r.audioHoles)")
        assert run("DB.all('audio').then(a=>a.filter(x=>x.sessionId===sid).reduce((n,x)=>n+(x.blob?.size||0),0))") == 16000 * 40 * 2
        run("diskBack();document.querySelector('#toast').hidden=true")

    full_disk('#dk-stop')
    run("location.hash='live-c'")
    wait('#l-start')
    click('#l-start')
    wait('#l-stop')
    full_disk('#l-stop')
    assert not errors, errors
    ctx.close()
    print('OK', device, '同传节奏、双语切换、仅定稿模拟播报、流式缺句清理、停录及补翻、断线横幅自动收起、麦克风失效后状态不回绿、工作台静音提醒、停止时没存进去的录音能再存')


if __name__ == '__main__':
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for dimensions in [('phone',390,844), ('ipad',820,1180), ('desktop',1380,940)]:
            check(browser, *dimensions)
        browser.close()
