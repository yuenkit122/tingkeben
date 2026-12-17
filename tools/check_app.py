"""在全新 Chromium 上下文里运行，拦截全部非本地请求。仅开发测试需要 Python Playwright。"""
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, *_):
        pass


def check(browser, base):
    errors = []
    page = browser.new_page(service_workers="block", locale="zh-CN", reduced_motion="reduce")
    page.set_default_timeout(4500)
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route("**/*", lambda r: r.continue_() if r.request.url.startswith(base) else r.abort())
    page.goto(base, wait_until="networkidle")
    run, click = page.evaluate, page.click
    wait = page.wait_for_selector
    wait(".welcome")
    click("#new-course")
    page.fill("#c-name", "MMD1010 Accounting")
    page.keyboard.press("Escape")
    assert page.is_visible("#c-save")
    page.keyboard.press("Escape")
    assert page.is_hidden("#modal")
    assert run("document.activeElement.id") == "new-course"
    click("#new-course")
    page.fill("#c-name", "MMD1020 Principles of Management")
    click("#c-save")
    wait(".course-drop")
    cid = run("State.courses[0].id")
    assert page.locator(".subject-name h1").inner_text().strip() == "Principles of Management"
    print("OK 课程创建、弹窗防误关、焦点归还")
    page.set_input_files("#file-in", [
        {"name": name, "mimeType": "text/plain", "buffer": b"Coursework in two weeks"}
        for name in ("Week 1 Intro.txt", "Week 2 Strategy.txt")])
    wait(".file[data-id] [data-act=view]")
    page.wait_for_function("document.querySelectorAll('.file [data-act=view]').length === 2")
    page.fill("#filter-files", "Week 2")
    assert page.locator(".file:visible").count() == 1
    assert page.locator(".fgroup:visible").count() == 1
    page.check(".file:visible input")
    page.fill("#filter-files", "nothing")
    assert page.is_visible("#filter-none")
    page.fill("#filter-files", "")
    assert page.locator("#selcount").inner_text() == "1"
    click("#sel-clear")
    click('[data-tab="notes"]')
    click("#c-newnote")
    wait("#nb-split")
    nid = run("location.hash.slice(6)")
    run("""async nid => {
      await Promise.all(Array.from({length:20},(_,i) => DB.patch('notes', nid, n=>{n['k'+i]=i})));
      const note=await DB.get('notes',nid);
      if(!Array.from({length:20},(_,i)=>note['k'+i]===i).every(Boolean)) throw Error('并发覆盖');
      const old=note.updatedAt;
      await DB.patch('notes',nid,()=>false);
      if((await DB.get('notes',nid)).updatedAt!==old) throw Error('空写改变时间');
      await DB.patch('notes',nid,n=>{n.title='Week 2 & 3';n.markdown='结构分析与管理';});
      if(await DB.patch('notes','missing',n=>n) !== null) throw Error('记录复活');
    }""", nid)
    page.reload(wait_until="networkidle")
    wait("#nb-split")
    assert page.url.endswith("#note-" + nid)
    print("OK 本地导入、按周筛选、空白笔记、深链接、20 次并发保存")
    run("location.hash='home'")
    wait(".subject")
    page.keyboard.press("Control+k")
    page.fill("#find-q", "结构分析")
    page.keyboard.press("Enter")
    wait("#nb-split")
    assert page.url.endswith("#note-" + nid)
    run("location.hash='home'")
    wait(".subject")
    click("[data-find='笔记']")
    wait(".found")
    assert page.locator(".found").count() == 1
    click('[data-type="课件"]')
    assert page.locator(".found").count() == 2
    page.keyboard.press("Escape")
    assert page.is_hidden("#modal")
    click("#sched-list")
    click("#sc-add2")
    page.fill("#sc-start", "11:00")
    page.fill("#sc-end", "09:00")
    click("#sc-save")
    assert run("Schedule.load().length") == 0
    page.fill("#sc-end", "13:00")
    click("#sc-save")
    wait(".sched-item")
    click("#modal [data-close]")
    wait("#spotlight [data-study]")
    assert page.get_attribute("#spotlight [data-study]", "data-study") == cid
    run("Schedule.remove(Schedule.load()[0].id);Schedule.add({courseId:'missing',name:'Old'});renderHome()")
    wait("#spotlight [data-study]", state="detached")
    print("OK 全文搜索、分类、课表校验、即时刷新、无失效课程误跳转")
    run("""async nid => {
      const stream=AI.deepseekStream;
      try {
        const args={course:State.courses[0],noteId:nid,title:'Week 2 & 3',fileIds:[(await DB.all('files'))[0].id],style:'brief'};
        const wait=async()=>{for(let i=0;i<100&&State.gens.has(nid);i++)await new Promise(resolve=>setTimeout(resolve,10))};
        AI.deepseekStream=async({onText})=>{onText('Incomplete');throw Error('模拟断网')};
        await startGeneration(args);await wait();
        if((await DB.get('notes',nid)).markdown!=='结构分析与管理')throw Error('失败覆盖原文');
        AI.deepseekStream=async({onText})=>{
          await DB.patch('notes',nid,n=>{n.extraNotes='并发补充'});
          onText('笔记完成');return '笔记完成';
        };
        await startGeneration(args);await wait();
        const n=await DB.get('notes',nid);
        if(n.markdown!=='笔记完成'||n.extraNotes!=='并发补充'||n.status!=='done')throw Error('生成结果');
      } finally { AI.deepseekStream=stream; }
    }""",nid)
    print("OK 模拟生成断网保留原文、成功写入与并发补充")

    run("""async () => {
      const id='c_b';
      await DB.put('courses',{id,name:'MMD2030 Marketing',code:'MMD2030',createdAt:Date.now(),
        vocabExtra:{market:{en:'Market',zh:'市场'}},vocab:{market:{status:'in',due:1}}});
      await loadCourses(); await route();
    }""")
    page.wait_for_function("document.querySelector('#ls-w')?.textContent.includes('1 个')")
    assert page.get_attribute("a:has(>#ls-w)", "href") == "#vocab~c_b"
    run("""async () => {
      const q={q:'Question',options:['Yes','No'],answer:0};
      await DB.put('notes',{id:'n_b',courseId:'c_b',title:'课堂疑问',status:'done',createdAt:Date.now(),
       study:{quiz:[q]},wrong:[{qi:0,q:q.q}],todo:[{t:'解释市场需求'}]});
      localStorage.setItem('tingkeben.deadlines',JSON.stringify({items:[{id:'d_b',name:'Report',courseId:'c_b',due:Date.now()+1500000}]}));
      await route();
    }""")
    assert "分钟" in page.inner_text(".remaining")
    click("[data-dl-done]")
    wait(".due-row", state="detached")
    click("#undo-deadline")
    wait(".due-row")
    click("#todo-notes")
    wait(".found")
    assert "解释市场需求" in page.inner_text(".found")
    click(".found")
    wait(".todo-card[open]")
    run("(id)=>location.hash='review~'+id", cid)
    wait("#hub-vocab")
    page.wait_for_function("document.querySelector('#hub-vocab')?.textContent.includes('清空')")
    assert page.locator(".plan-item").count() == 0
    assert "0 道" in page.inner_text('[href^="#wrong"]')
    run("location.hash='review~c_b'")
    wait(".plan-item")
    assert "1 道" in page.inner_text('[href^="#wrong"]')
    click('[href="#wrong~c_b"]')
    wait(".wb-item")
    print("OK 仅生词到期提醒、待办、截止时间、按课程筛选复习和错题")
    run("""async nid=>{
      const t=Date.now();
      const parsed=TranscriptImport.parse('1\\n00:00:01,000 --> 00:00:03,000\\nHello world.\\n\\n2\\n00:00:04,000 --> 00:00:05,000\\nAnother line.','lecture.srt');
      if(parsed.segments.length!==2)throw Error('字幕导入');
      const session=await TranscriptImport.save({parsed,title:'Test',courseId:'c_b',fileName:'lecture.srt'});
      await DB.put('audio',{id:'a_1',sessionId:session.id,blob:new Blob(['sample'])});
      await DB.patch('notes','n_b',n=>{n.sessionIds=['pending',session.id];n.sessionId=session.id});
      await deleteSession(session.id);
      if(await DB.count('audio') || (await DB.get('notes','n_b')).sessionId!=='pending')throw Error('录音清理');
      await DB.put('sessions',{id:'s_cloud',courseId:'c_b',startedAt:t,segments:[]});
      await DB.patch('notes',nid,n=>{n.sessionIds=['s_remaining','s_cloud'];n.sessionId='s_cloud'});
      const stamp=(await DB.get('notes',nid)).updatedAt;
      const cloud={v:1,items:{'sessions/s_cloud':{d:1,u:t+1000}}};
      const old=window.fetch;
      window.fetch=async(url,opts)=>String(url).endsWith('/index.json')
        ? Response.json(cloud):new Response('{}',{status:opts?.method==='GET'?404:200});
      Object.assign(Settings.load(),{cloudUrl:'https://offline.invalid',cloudToken:'mock'});
      try { await Sync.syncNow(); } finally {
        Object.assign(Settings.load(),{cloudUrl:'',cloudToken:''});window.fetch=old;
      }
      const n=await DB.get('notes',nid);
      if(n.updatedAt!==stamp||n.sessionId!=='s_remaining'||await DB.get('sessions','s_cloud'))throw Error('同步清理 '+Sync.status().err);
    }""", nid)
    print("OK 字幕导入、音频删除、模拟云端删除、未同步录音与更新时间保留")
    run("""async () => {
      // 仅在这个隔离页面替换采集与转写，不访问麦克风或外部服务。
      const oldCapture = AudioCapture.prototype.start, oldTranscriber = LiveTranscriber.prototype.start;
      const settings = Settings.load();
      settings.geminiKey = 'mock'; settings.saveAudio = true;
      AudioCapture.prototype.start = async function(){ this.stop = () => {}; };
      LiveTranscriber.prototype.start = function(){
        this.stop=async()=>{};this.sendAudio=()=>{};this.unsentSec=()=>0;
      };
      const course=State.courses[1];
      try {
        const first=new LiveSession({course});
        await first.start();
        for(let i=0;i<20;i++) first.capture.onChunk(new Int16Array(1600),0);
        if(first.elapsed()!==2)throw Error('录音时间不匹配');
        first._flush();
        const saved=await first.stop();
        if(!await resumable([saved]))throw Error('本地续录被拒绝');
        const next=new LiveSession({course,resume:{...saved,duration:300}});
        await next.start();
        State.live=next;
        await deleteCourse(course.id);
        if(!await DB.get('courses',course.id)||await deleteSession(saved.id))throw Error('录音期间误删');
        for(let i=0;i<10;i++)next.capture.onChunk(new Int16Array(1600),0);
        const rec=await next.stop();
        State.live=null;
        const wave=await sessionWav(rec.id);
        if(rec.duration!==3||wave.size!==96044)throw Error('续录时间轴与 WAV 文件不一致');
        await DB.delByIndex('audio','sessionId',rec.id);
        if(await resumable([rec]))throw Error('无本地音频的记录被续录');
        await deleteSession(rec.id);
      } finally {
        State.live=null;settings.geminiKey='';
        AudioCapture.prototype.start=oldCapture; LiveTranscriber.prototype.start=oldTranscriber;
      }
    }""")
    print("OK 模拟采样、后台落盘、续录、WAV 长度、录音中删除保护")
    run("location.hash='home'")
    wait(".subject")
    for width in (320,375,390,430,600,768,820,1024,1280,1440):
        page.set_viewport_size({"width":width,"height":850})
        assert run("document.documentElement.scrollWidth<=innerWidth"), width
    click(".subject:first-child summary")
    click("[data-del-course]:visible")
    assert run("State.courses.length") == 2
    click("[data-del-course].armed")
    page.wait_for_function("document.querySelectorAll('.subject').length===1")
    assert run("DB.count('files')") == 0
    assert run("DB.count('notes')") == 1
    run("""async()=>{
      window.mockVault=[];
      window.fetch=async (url,opts={})=>{
        if(url.endsWith('/login'))return Response.json({token:'mock',name:'tester',role:'user'});
        if(url.endsWith('/vault.json')){
          window.mockVault.push(opts.method);
          return Response.json({settings:{deepseekKey:'mock-remote'}});
        }
        if(url.endsWith('/me'))return Response.json({name:'tester',role:'user'});
        return Response.json({v:1,items:{}});
      };
      Settings.save({deepseekKey:'mock-local'});
      await Sync.login('https://offline.invalid','mock','tester');
      await Sync.syncNow();
      if(Sync.vaultEnabled()||window.mockVault.length||Settings.load().deepseekKey!=='mock-local')throw Error('登录误同步');
      location.hash='settings~sync';
    }""")
    wait('#cl-vault')
    click('#cl-vault')
    click('#vault-download')
    page.wait_for_function("Sync.vaultEnabled() && Settings.load().deepseekKey==='mock-remote'")
    assert run('window.mockVault') == ['GET']
    click('#cl-vault')
    assert not run('Sync.vaultEnabled()')
    click('#cl-vault')
    click('#vault-upload')
    assert run('window.mockVault') == ['GET']
    click('#vault-upload')
    page.wait_for_function("Sync.vaultEnabled()")
    assert run('window.mockVault') == ['GET','PUT']
    run("Settings.save({deepseekKey:'mock-changed'})")
    click('#cl-vault')
    page.wait_for_timeout(3150)
    assert run('window.mockVault') == ['GET','PUT']
    assert not run("Sync.vaultEnabled()")
    print("OK 模拟登录不读写密钥、手动下载、二次确认上传、关停后取消延迟上传")
    assert not errors, errors
    print("OK 10 种宽度、二次删除确认、课程数据隔离，无脚本异常")
    page.context.close()


if __name__ == "__main__":
    # 浏览器并发请求全套静态资源，避免默认 5 个等待连接在较慢机器上丢请求。
    ThreadingHTTPServer.request_queue_size = 64
    with ThreadingHTTPServer(("127.0.0.1", 0), partial(Handler, directory=str(ROOT))) as server:
        Thread(target=server.serve_forever, daemon=True).start()
        try:
            with sync_playwright() as playwright:
                browser = playwright.chromium.launch(headless=True)
                try:
                    check(browser, f"http://127.0.0.1:{server.server_port}/")
                finally:
                    browser.close()
        finally:
            server.shutdown()
