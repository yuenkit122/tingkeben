"""本地学习流程回归。Chromium 使用隔离的存储、静音 WAV 和本地静态文件。"""
import time
from pathlib import Path
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
BASE = 'http://127.0.0.1:8165/'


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


def serve(route):
    url = route.request.url
    file = (ROOT / (urlparse(url).path[1:] or 'index.html')).resolve()
    if url.startswith(BASE) and ROOT in file.parents and file.is_file():
        return route.fulfill(path=file)
    route.abort()


def check(browser):
    errors = []
    ctx = browser.new_context(service_workers='block', reduced_motion='reduce', locale='zh-CN')
    ctx.route('**/*', serve)
    p = ctx.new_page()
    p.on('pageerror', lambda e: errors.append(str(e)))
    p.set_default_timeout(6000)
    run, wait, click = p.evaluate, p.wait_for_selector, p.click
    p.goto(BASE, wait_until='networkidle')
    wait('.welcome')
    run("""async()=>{
      const t=Date.now();
      await DB.put('courses',{id:'c',name:'MMD1010 Financial Accounting',code:'MMD1010',createdAt:t});
      window.questions=Array.from({length:5},(_,i)=>({q:'题目'+i,answer:0,options:['A','B','C','D'],noteId:'n',qi:i}));
      await DB.put('notes',{id:'n',courseId:'c',title:'课堂笔记',markdown:'income statements',createdAt:t,study:{quiz:questions,points:[]}});
      await DB.put('sessions',{id:'s',title:'Week 5 Lecture',duration:80,hasAudio:true,courseId:'c',startedAt:t,
        segments:Array.from({length:20},(_,i)=>({id:'g'+i,t:i*4,status:i===19?'failed':'done',
        en:i===4||i===16?'How is revenue recognised?':'Segment '+i,zh:i===4||i===16?'何时确认收入？':i===19?'':'第'+i+'句'}))});
      await DB.put('audio',{id:'a',sessionId:'s',idx:0,blob:new Blob([new Int16Array(16000*80)])});
      await loadCourses();await route();
      const copy=await DB.get('notes','n');
      await DB.patch('notes','n',n=>{n.markdown='新鲜笔记';});
      await linkSession(copy,'s');
      if((await DB.get('notes','n')).markdown!=='新鲜笔记')throw Error('录音覆盖笔记');
      Settings.save({captionView:'en'});
    }""")
    p.keyboard.press('Control+k')
    p.fill('#find-q', 'mmd1010 确认收入')
    wait('.find-snippet time')
    assert '确认收入' in p.inner_text('.find-snippet')
    p.press('#find-q','Enter')
    wait('#s-caps .current-hit[data-i="4"]')
    assert p.input_value('#s-view')=='both' and run('Settings.load().captionView')=='en'
    assert p.inner_text('#s-found')=='1 / 2'
    p.press('#s-search','Enter')
    wait('.current-hit[data-i="16"]')
    p.press('#s-search','Shift+Enter')
    wait('.current-hit[data-i="4"]')
    click('#s-prev')
    wait('.current-hit[data-i="16"]')
    for width in (320,375,390,768,820,1024,1380):
        p.set_viewport_size({'width':width,'height':850})
        assert run('document.documentElement.scrollWidth<=innerWidth'),width
    print('OK 搜索课程和课堂原话、双语定位、循环切换、7 种宽度、关联录音不覆盖笔记')
    run("""()=>{
      const original=sessionWav;
      window.loads=0;
      sessionWav=async id=>{window.loads++;await new Promise(r=>setTimeout(r,60));return original(id)};
      window.players=[];
      const Native=window.Audio;
      window.Audio=function(url){const a=new Native(url);a.muted=true;window.players.push(a);return a};
      for(const i of [1,4,7])document.querySelector('#s-caps [data-i="'+i+'"]').click();
    }""")
    p.wait_for_function('window.players[0]?.currentTime>=26 && !players[0].paused')
    assert run('loads===1 && players.length===1')
    click('#s-listen')
    p.wait_for_function('players[0].currentTime>62 && !players[0].paused')
    click('#p-rate')
    click('#p-follow')
    assert p.get_attribute('#p-follow','aria-pressed')=='false'
    click('#s-more summary')
    click('#s-rename')
    p.fill('#r-in','Lecture updated')
    click('#r-ok')
    p.wait_for_function("document.querySelector('#s-title').textContent==='Lecture updated'")
    assert run("!players[0].paused && players[0].playbackRate===1.25 && !players[1]")
    click('#p-play')
    click('#s-editmode')
    p.locator('#s-caps [data-i="3"] .en').fill('After revision')
    run("DB.patch('sessions','s',s=>{s.parallel='keep'})")
    click('#s-editmode')
    until(p, "async()=> (await DB.get('sessions','s')).segments[3].en==='After revision'")
    assert run("async()=> (await DB.get('sessions','s')).parallel==='keep'")
    run("location.hash='home'")
    wait('.subject')
    assert run("players[0].paused && !players[0].hasAttribute('src')")
    click('[data-find=""]')
    wait('#find-clear')
    assert 'Lecture updated' in p.locator('.found').first.inner_text()
    click('#find-clear')
    p.fill('#find-q','after revision')
    wait('.find-snippet')
    p.press('#find-q','Enter')
    wait('.current-hit[data-i="3"]')
    assert p.inner_text('#p-rate')=='1.25×'
    assert run("Number(document.querySelector('#p-seek').value)>=26")
    print('OK 3 次连点仅拼一份 WAV、改名不中断、记忆倍速与断点、编辑保留其他字段')
    assert p.inner_text('#s-fix')=='补翻 1 句' and p.is_visible('#s-fix')
    # 2.8.0 第二轮复查起：一家翻译服务的 key 都没填时，点翻译会直接带去设置（不再先开始、再报错）。这里的翻译接口是假的，填一个假 key 表示「已经配好」
    run("Settings.save({geminiKey:'test-key-not-real'})")
    run("""()=>{
      window.asked=[];
      AI.translateBatch=async o=>{window.asked.push(o.items.map(x=>x.en));return {items:[{id:'s0',zh:'补译'}]}};
      document.querySelector('#s-fix').click();
    }""")
    until(p, "async()=> (await DB.get('sessions','s')).segments[19].zh==='补译'", timeout=2.5)
    assert run("asked")==[['Segment 19']], '只补翻译失败的那一句，已有中文的不重翻'
    p.wait_for_function("document.querySelector('#s-fix').hidden")
    assert run("async()=> (await DB.get('sessions','s')).segments.filter((g,i)=>i<19&&i!==4&&i!==16).every((g,i)=>g.zh.startsWith('第'))")
    run("""async()=>{
      await DB.patch('sessions','s',s=>{s.segments[19].status='failed'});
      await renderSession('s');
      AI.translateBatch=()=>new Promise(r=>{window.finishTranslation=r});
      $('#s-fix').click();
      await DB.del('sessions','s');
      window.finishTranslation({items:[{id:'s0',zh:'晚到的翻译'}]});
    }""")
    p.wait_for_function("!document.querySelector('#s-fix').disabled")
    assert not run("DB.get('sessions','s')")
    # 只录英文的录音（句子都是 done、没有中文）：下课后可以翻译成中文；超过 30 句先确认，翻译失败的排最前，能停、能接着翻
    run("""async()=>{
      await DB.put('sessions',{id:'e',title:'English only',duration:200,courseId:'c',startedAt:Date.now(),
        segments:Array.from({length:40},(_,i)=>({id:'e'+i,t:i*5,status:i===7?'failed':'done',en:'English sentence '+i,zh:''}))});
      window.batches=[];window.hold=null;
      AI.translateBatch=async o=>{
        window.batches.push(o.items.map(x=>x.en));
        if(window.batches.length===2)await new Promise(r=>{window.hold=r});
        return {provider:'pool',items:o.items.map(x=>({id:x.id,zh:'中文：'+x.en}))};
      };
      Settings.save({translateGap:20});
      location.hash='session-e';
    }""")
    wait('#s-fix:not([hidden])')
    assert p.inner_text('#s-fix')=='翻译成中文'
    assert run("document.querySelector('#s-caps [data-i=\"0\"] .zh')")is None, '还没翻时只显示英文'
    click('#s-fix')
    wait('#tr-go')
    box=p.inner_text('#modal-box')
    assert '40 句' in box and '1 分钟' in box and '免费的翻译服务' in box and 'DeepSeek' not in box and '停止翻译' in box, box
    assert run("batches.length")==0, '确认之前不能开始翻'
    click('#tr-go')
    p.wait_for_function("document.querySelector('#s-fix').textContent==='停止翻译'")
    p.wait_for_function("!!window.hold")
    assert run("batches[0]")==['English sentence 7']+['English sentence %d'%i for i in range(5)], '翻译失败的那句排最前，其余按顺序，每批 6 句'
    p.wait_for_function("document.querySelector('#s-caps [data-i=\"7\"] .zh')?.textContent==='中文：English sentence 7'")
    assert run("document.querySelector('#s-editmode').disabled"), '翻译进行中不能改转写'
    p.wait_for_timeout(850)   # 刚开始的 0.8 秒内再点不算「停止」（防连点），等过了再点
    click('#s-fix')
    assert p.inner_text('#s-fix')=='正在停…' and p.is_disabled('#s-fix')
    run("hold()")
    p.wait_for_function("document.querySelector('#s-fix').textContent==='翻译成中文' && !document.querySelector('#s-fix').disabled")
    assert run("async()=> (await DB.get('sessions','e')).segments.filter(g=>g.zh).length")==12, '停下时这一批照常落库，后面的不再翻'
    assert run("batches.length")==2
    run("()=>{AI.translateBatch=async o=>{window.batches.push(o.items.map(x=>x.en));return {provider:'pool',items:o.items.map(x=>({id:x.id,zh:'中文：'+x.en}))}}}")
    click('#s-fix')   # 只剩 28 句，不到 30 句不再弹确认框，直接接着翻
    until(p, "async()=> (await DB.get('sessions','e')).segments.every(g=>g.zh==='中文：'+g.en&&g.status==='done'&&g.by==='pool')")
    p.wait_for_function("document.querySelector('#s-fix').hidden")
    assert run("batches[2][0]")=='English sentence 12', '再点一次从没翻的地方接着翻'
    assert run("batches.length")==2+5
    assert run("[...document.querySelectorAll('#s-caps .cap')].every(r=>r.querySelector('.zh')?.textContent.startsWith('中文：'))"), '页面上原地换成中英对照'
    assert run("!document.querySelector('#s-editmode').disabled")
    run("async()=>{await DB.del('sessions','e')}")
    print('OK 只录英文的录音课后翻译成中文：先确认、失败句优先、可停可续、逐批落库')
    run("location.hash='home'")
    wait('.subject')
    tab=ctx.new_page()
    tab.goto(BASE,wait_until='networkidle')
    tab.evaluate("DB.patch('notes','n',n=>{n.title='在另一页改名'})")
    until(p, "async()=> (await DeskHome.list('notes'))[0].title==='在另一页改名'")
    tab.close()
    assert not run("async()=> (await DeskHome.list('sessions')).length")
    print('OK 最后一批补翻立即写入、删除后不复活、跨标签页更新摘要')
    p.set_viewport_size({'width':320,'height':670})
    run("Learn.runPaper(null,questions,0,{draftKey:'paper:test'})")
    click('.quiz[data-i="0"] .opt[data-k="1"]')
    click('#ex-gap')
    assert run("document.activeElement.closest('.quiz')?.dataset.i")=='1'
    click('#ex-submit')
    click('.quiz[data-i="1"] .opt[data-k="1"]')
    assert p.inner_text('#ex-submit')=='交卷'
    click('#ex-submit')
    click('#ex-submit')
    wait('#ex-retry')
    assert run("async()=> (await DB.get('notes','n')).wrong.length")==5
    click('#ex-retry')
    assert p.locator('.quiz').count()==5
    assert run("document.documentElement.scrollWidth<=innerWidth")
    for k in range(2):
        if k: run("Learn.runPaper(null,questions,0,{reviewOnly:true})")
        p.locator('.quiz .opt[data-k="0"]').evaluate_all('ns=>ns.forEach(b=>b.click())')
        click('#ex-submit')
        assert run("async()=> (await DB.get('notes','n')).wrong.map(w=>w.ok)")==([1]*5 if k==0 else [])
    assert not errors,errors
    print('OK 错题逐份保存、漏答跳转、重练和连续两次答对出本')
    ctx.close()


if __name__ == '__main__':
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(headless=True)
        try:
            check(chromium)
        finally:
            chromium.close()
