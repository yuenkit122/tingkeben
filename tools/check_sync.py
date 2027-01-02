"""真实 IndexedDB + 模拟云端。无外部网络、真实账号或磁盘上的浏览器配置。"""
import json
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def check(browser, name, script, extra=()):
    page = browser.new_page(service_workers="block")
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route("**/*", lambda r: r.fulfill(status=200, content_type="text/html", body="<title>Test</title>"))
    page.goto("https://offline.invalid/")
    for file in ("db.js", "sync.js") + tuple(extra):
        page.add_script_tag(path=str(ROOT / file))
    page.evaluate("""() => {
        window.State = {};
        window.loadCourses = window.route = window.toast = window.unlinkSessions = () => {};
        Sync.setAuto(false);
        Settings.save({cloudUrl:'https://offline.invalid',cloudToken:'mock'});
        window.calls = [];
        window.index = {items:{}};
        window.objects = {};
        window.fetch = async (url, opts) => {
            if(url.endsWith('/login'))return Response.json({token:'mock', name:'tester'});
            const key = url.split('/r2/tingkeben/')[1], method = opts.method;
            calls.push(method + ' ' + key);
            const override = await window.intercept?.(key, method);
            if (override) return override;
            if (key === 'index.json') {
                if (method === 'PUT') window.index = JSON.parse(opts.body);
                return Response.json(index);
            }
            if (method === 'DELETE') delete objects[key];
            if (method === 'PUT') objects[key] = opts.body;
            return new Response(objects[key], {status: method === 'GET' && !objects[key] ? 404 : 200});
        };
        window.assert = (ok, msg) => { if (!ok) throw Error(msg + ' · ' + calls.join(', ')); };
        window.seed = async (store, local, remote) => {
            await DB.put(store, local, {fromSync:true});
            const key = store + '/' + remote.id;
            index.items[key] = {u:remote.updatedAt};
            objects['db/' + key + '.json'] = JSON.stringify(remote);
        };
    }""")
    try:
        page.evaluate('async () => {' + script + '}')
        assert not errors, errors
        print('OK', name)
    finally:
        page.close()


# 使用虚拟时钟驱动自动同步；数据库读写、事务通知和同步逻辑均用项目原实现。
CLOCK = """
    const nativeWait = window.setTimeout.bind(window);
    let now=Date.now(), serial=0, hidden=false, online=true;
    Date.now=()=>now;
    const queue=new Map();
    const set=(fn,delay,repeat=0)=>{queue.set(++serial,{fn,at:now+delay,repeat});return serial};
    window.setTimeout=(fn,d)=>set(fn,d);
    window.setInterval=(fn,d)=>set(fn,d,d);
    window.clearInterval=window.clearTimeout=id=>queue.delete(id);
    const advance=async ms=>{
        const until=now+ms;
        for (;;) {
            const next=[...queue].sort((a,b)=>a[1].at-b[1].at)[0];
            if (!next || next[1].at > until) break;
            const [id,job]=next;
            now=job.at;
            if (job.repeat) job.at+=job.repeat;
            else queue.delete(id);
            await job.fn();
            while(Sync.status().running) await new Promise(r=>nativeWait(r,1));
        }
        now=until;
    };
    Object.defineProperty(document,'hidden',{get:()=>hidden});
    Object.defineProperty(document,'visibilityState',{get:()=>hidden?'hidden':'visible'});
    Object.defineProperty(navigator,'onLine',{get:()=>online});
    const reads=[], original=DB.all;
    DB.all=st=>{reads.push(st); return original(st)};
    const polls=()=>calls.filter(s=>s==='GET index.json').length;
"""


def run(browser):
    check(browser, "新版课件不会被旧文件反向覆盖，纯下载不写索引", """
        const f={id:'f', name:'课件', updatedAt:10, blobAt:10, hasBlob:true};
        await seed('files', f, {...f, updatedAt:20, blobAt:20});
        await DB.putBlob('f', new Blob(['old']));
        Object.assign(index.items['files/f'], {b:true, bAt:20});
        objects['blob/f']='new';
        const r=await Sync.syncNow();
        assert(r.down===1 && !r.failed && calls.length===2 && !calls.some(c=>c.startsWith('PUT')), '产生多余请求或下载失败');
        assert(!await DB.getBlob('f'), '仍持有旧文件');
        await Sync.ensureBlob(await DB.get('files','f'));
        assert(await (await DB.getBlob('f')).text()==='new', '下载版本不对');
    """)
    check(browser, "新版原文件上传未完成时，保留本机可读版本", """
        const f={id:'f', name:'课件', updatedAt:10, blobAt:10, hasBlob:true};
        await seed('files', f, {...f, updatedAt:20, blobAt:20});
        await DB.putBlob('f',new Blob(['old']));
        Object.assign(index.items['files/f'], {b:true,bAt:10});
        const r=await Sync.syncNow();
        assert(r.failed===1 && (await DB.get('files','f')).blobAt===10, '原文件尚未传完就切换了版本');
        assert(await (await DB.getBlob('f')).text()==='old', '本机版本丢失');
    """)
    check(browser, "下载期间保存与删除笔记均不会被远端覆盖，重试保留冲突副本", """
        for (const id of ['edit','del']) await seed('notes',{id,title:'old',updatedAt:10},{id,title:'remote',updatedAt:20});
        localStorage.setItem('tingkeben.syncAt','15');
        window.intercept=async (key,method)=>{
            if (key==='db/notes/edit.json') await DB.patch('notes','edit',n=>{n.title='local'});
            if (key==='db/notes/del.json') await DB.del('notes','del');
        };
        const r=await Sync.syncNow();
        assert(r.failed===2 && (await DB.get('notes','edit')).title==='local', '并发编辑丢失');
        assert(!await DB.get('notes','del'), '删除的笔记复活');
        window.intercept=null;
        const retry=await Sync.syncNow();
        assert(!retry.failed && (await DB.all('notes')).some(n=>n.title==='remote（冲突副本）'), '缺少冲突副本');
        assert(index.items['notes/del'].d===1, '删除未同步');
    """)
    check(browser, "索引提交失败保留删除记录，重试时合并其他设备的新条目", """
        index.items['notes/a']={u:10};
        Sync.tomb('notes','a');
        window.intercept=(k,m)=>k==='index.json' && m==='PUT' ? Response.json({error:'断网'},{status:503}) : null;
        await Sync.syncNow();
        const pending=()=>JSON.parse(localStorage.getItem('tingkeben.tomb'))['notes/a'];
        assert(pending(), '索引写失败后丢掉了删除记录');
        let reads=0;
        window.intercept=(k,m)=>{
            if(k==='index.json' && m==='GET' && ++reads===2) index.items['notes/b']={u:30};
        };
        await Sync.syncNow();
        assert(!pending() && index.items['notes/a'].d===1 && index.items['notes/b'].u===30, '重试失败');
    """)
    check(browser, "课件文字上传失败不产生无效索引，重试补传原文件", """
        await DB.put('files',{id:'f', name:'file', hasBlob:true, blobAt:2});
        await DB.putBlob('f',new Blob(['sample']));
        window.intercept=(k,m)=>k==='db/files/f.json' && m==='PUT' ? Response.json({error:'断网'},{status:503}) : null;
        const r=await Sync.syncNow();
        assert(r.failed===1 && !index.items['files/f'] && !objects['blob/f'],'文字缺失却更新了索引');
        window.intercept=null;
        await Sync.syncNow();
        assert(index.items['files/f'].bAt===2 && await objects['blob/f'].text()==='sample','原文件未重试');
    """)
    check(browser, "只有元数据的设备不误上传原件，也不下载尚未替换的旧字节", """
        const file={id:'f',name:'file',hasBlob:true,updatedAt:20,blobAt:20};
        await DB.put('files',file,{fromSync:true});
        index.items['files/f']={u:20,b:true,bAt:10};
        objects['blob/f']='old';
        const r=await Sync.syncNow();
        assert(!r.failed && !r.up && !r.down, '没有原件却触发上传');
        let msg='';
        try { await Sync.ensureBlob(file); } catch(e) { msg=e.message; }
        assert(msg.includes('尚未同步') && !await DB.getBlob('f') && !calls.includes('GET blob/f'), '误用了旧原件');
    """)
    check(browser, "活动录音不会被云端删除", """
        await DB.put('sessions',{id:'s',updatedAt:1},{fromSync:true});
        await DB.put('audio',{id:'a', sessionId:'s', blob:new Blob(['audio'])});
        State.live={record:{id:'s'}};
        index.items['sessions/s']={u:2,d:1};
        await Sync.syncNow();
        assert(await DB.get('sessions','s') && await DB.count('audio')===1, '正在录音时删除了音频');
    """)


    check(browser, "录音转写连续保存 40 次，关闭自动同步时仅首次统计读取四张表", CLOCK + """
        State.live={record:{id:'lecture'}};
        for (let i=0;i<40;i++) {
            await DB.put('sessions',{id:'lecture',text:'sample '+i});
            await advance(1500);
        }
        assert(reads.length===4 && Sync.status().pending===1 && !calls.length, '录音保存重复加载 '+reads.length);
        State.live=null;
        Sync.schedule(2000);
        await advance(1000);
        assert(reads.length===5 && reads.at(-1)==='sessions', '停止录音后没有按需刷新统计');
    """)
    check(browser, "录音时一分钟上传最新内容一次，结束后两秒补传", CLOCK + """
        Sync.setAuto(true); Sync.start(); await advance(3000);
        reads.length=0; calls.length=0;
        State.live={record:{id:'lecture'}};
        for(let i=0;i<40;i++) {
            await DB.put('sessions',{id:'lecture',text:'sample '+i});
            await advance(1500);
        }
        await advance(1000);
        const uploads=()=>calls.filter(x=>x==='PUT db/sessions/lecture.json').length;
        const latest=()=>JSON.parse(objects['db/sessions/lecture.json']).text;
        assert(uploads()===1 && latest()==='sample 39' && reads.length<=6,'录音同步不符合预期');
        await DB.put('sessions',{id:'lecture',text:'final'});
        State.live=null; Sync.schedule(2000);
        await advance(2200);
        assert(uploads()===2 && latest()==='final','停止后未及时补传');
    """)
    check(browser, "课后翻译进行中一分钟同步一次、不轮询，翻完两秒内补传，之后恢复轮询", CLOCK + """
        Sync.setAuto(true); Sync.start(); await advance(3000);
        calls.length=0;
        let busy=true; window.SessionTr={busy:()=>busy};
        const uploads=()=>calls.filter(x=>x==='PUT db/sessions/lecture.json').length;
        const latest=()=>JSON.parse(objects['db/sessions/lecture.json']).text;
        // 每 8 秒翻完一批、落一次库，一共 40 批（320 秒）
        for(let i=0;i<40;i++) {
            await DB.put('sessions',{id:'lecture',text:'batch '+i});
            await advance(8000);
        }
        assert(uploads()>=4 && uploads()<=6,'翻译期间应约一分钟上传一次，实际 '+uploads()+' 次');
        assert(polls()<=uploads()*2,'翻译期间不该另外轮询（每轮同步看两次索引），实际看了 '+polls()+' 次');
        const before=uploads();
        await DB.put('sessions',{id:'lecture',text:'final'});
        busy=false; Sync.schedule(2000);
        await advance(2200);
        assert(uploads()===before+1 && latest()==='final','翻完后没有及时补传');
        const idle=polls();
        await advance(31000);
        assert(polls()===idle+1,'翻完以后轮询没有恢复');
    """)
    check(browser, "翻译开始前挂上的轮询到点不跑、也不空转；翻译期间不写库就一次都不同步，结束后轮询恢复", CLOCK + """
        Sync.setAuto(true); Sync.start(); await advance(3000);
        const idle=polls();
        assert(idle===1,'开头应该同步过一次');
        // 轮询已经挂上（30 秒后那一轮）。这时开始翻译，但一直没落库（比如连不上翻译服务、正等着重试）：schedule 不会被叫到，先前挂的轮询定时器照常到点
        let busy=true; window.SessionTr={busy:()=>busy};
        await advance(65000);
        assert(polls()===idle && !calls.some(c=>c.startsWith('PUT')),'翻译进行中不该轮询，实际多看了 '+(polls()-idle)+' 次索引');
        assert(!queue.size,'翻译进行中还挂着空转的定时器');
        // 翻译结束：SessionTr 会叫一次 schedule(2000)，那一轮同步完轮询恢复
        busy=false; Sync.schedule(2000);
        await advance(2200);
        assert(polls()===idle+1,'翻译结束后的那一轮同步没跑');
        await advance(30500);
        assert(polls()===idle+2,'翻译结束后轮询没有恢复');
        await advance(30000);
        assert(polls()===idle+3,'轮询恢复后没有接着一轮一轮跑');
    """)
    check(browser, "旧版设备传来的录音没有速览和聊天这两栏时保住本机的；清空聊天、新速览照常同步；笔记不受影响", """
        const segs=[{id:'g',t:0,en:'a'}];
        await seed('sessions',{id:'s',title:'原名',updatedAt:10,segments:segs,brief:{v:1,tldr:'本机的速览'},chat:[{role:'user',content:'问'},{role:'assistant',content:'答'}]},
            {id:'s',title:'旧版设备改的名字',updatedAt:20,segments:segs});
        await seed('notes',{id:'n',title:'笔记',updatedAt:10,chat:[{role:'user',content:'旧'}]},{id:'n',title:'笔记改名',updatedAt:20});
        let r=await Sync.syncNow();
        let got=await DB.get('sessions','s');
        assert(r.down===2 && !r.failed,'应下载两条');
        assert(got.title==='旧版设备改的名字' && got.updatedAt===20,'云端的改动没有下来');
        assert(got.brief && got.brief.tldr==='本机的速览' && got.chat.length===2,'本机的速览 / 聊天被旧版传来的记录换掉了');
        assert(!calls.some(c=>c.startsWith('PUT')),'保住本机字段不该触发上传');
        const note=await DB.get('notes','n');
        assert(note.title==='笔记改名' && note.chat===undefined,'笔记照旧整条替换（旧版本来就认识笔记的聊天记录）');
        // 新版设备清空了聊天、重新整理了速览：有这两栏，照常同步过来
        index.items['sessions/s']={u:30};
        objects['db/sessions/s.json']=JSON.stringify({id:'s',title:'旧版设备改的名字',updatedAt:30,segments:segs,brief:{v:1,tldr:'另一台设备新整理的'},chat:[]});
        r=await Sync.syncNow();
        got=await DB.get('sessions','s');
        assert(r.down===1 && got.chat.length===0 && got.brief.tldr==='另一台设备新整理的','清空聊天 / 新速览没有同步过来');
        // 本机之后改了这段录音：保住的内容跟着传上云
        index.items['sessions/s']={u:40};
        objects['db/sessions/s.json']=JSON.stringify({id:'s',title:'旧版又改名',updatedAt:40,segments:segs});
        await Sync.syncNow();
        await DB.patch('sessions','s',x=>{x.title='本机再改';});
        await Sync.syncNow();
        const up=JSON.parse(objects['db/sessions/s.json']);
        assert(up.title==='本机再改' && up.brief && up.brief.tldr==='另一台设备新整理的' && Array.isArray(up.chat),'本机改动后速览没有跟着传上云');
    """)
    check(browser, "问 AI 的新字段（分析过程、范围、新对话）跟着聊天记录原样上云、原样下来；只认识老字段的设备改了名再传回来也不掉", """
        const chat=[{role:'user',content:'商誉怎么测',t:1,scope:{k:'range',label:'22:05–46:30'},fresh:1},
            {role:'assistant',content:'每年测一次（录音 24:10）',t:2,note:'读了：全部转写 · 详细思考',by:'Claude Sonnet 5.6',pr:{s:14,sum:'读了 1 段录音',st:[['录音','第 9 周 22:05–46:30，436 句，其余的没读',1]],th:'先找老师的原话',miss:[{sid:'s',label:'第 9 周',from:0,to:40,n:8}],end:'stop'}}];
        await seed('notes',{id:'n',title:'笔记',updatedAt:10,chat},{id:'n',title:'笔记',updatedAt:10,chat});
        await DB.patch('notes','n',x=>{x.title='笔记改名';});
        await Sync.syncNow();
        let up=JSON.parse(objects['db/notes/n.json']);
        assert(JSON.stringify(up.chat)===JSON.stringify(chat),'新字段没有原样上云：'+JSON.stringify(up.chat));
        // 老版本的设备：不认识 pr / scope / fresh，但整条记录原样存、原样传，只改了标题
        up.title='老设备改的名字'; up.updatedAt=up.updatedAt+1000;
        index.items['notes/n']={u:up.updatedAt}; objects['db/notes/n.json']=JSON.stringify(up);
        await Sync.syncNow();
        const got=await DB.get('notes','n');
        assert(got.title==='老设备改的名字' && JSON.stringify(got.chat)===JSON.stringify(chat),'新字段没有原样下来');
    """)
    check(browser, "「老师交代的事」跟着整段录音走：云端较新就整条以云端为准，本机也改过的那份完整留在冲突副本里", """
        const todo={kind:'作业',text:'Assignment 1 周五交',t:300}, K='300|assignment1周五交';
        const segs=[{id:'g1',t:300,en:'Assignment one is due on Friday.'}];
        const mine={[K]:{done:true,doneAt:5,due:'2099-01-08',inDue:true,at:5,src:todo}};
        // s1 本机没再改过，旧版设备改了名；s2 两边都改过（本机 30、云端 40，上次同步 15）；s3 云端有这一栏、是空的（另一台全取消了）
        await seed('sessions',{id:'s1',title:'第 5 周',startedAt:1,updatedAt:10,segments:segs,todoEdits:mine,fixLog:[{id:'fx1',at:3,from:'a cruel',to:'accrual',n:1,items:[{k:'g1',t:300,was:'x',now:'y'}]}]},
            {id:'s1',title:'第 5 周（旧版改名）',startedAt:1,updatedAt:20,segments:segs});
        await seed('sessions',{id:'s2',title:'第 6 周',startedAt:2,updatedAt:30,segments:segs,todoEdits:mine},{id:'s2',title:'第 6 周（旧版改名）',startedAt:2,updatedAt:40,segments:segs});
        await seed('sessions',{id:'s3',title:'第 7 周',startedAt:3,updatedAt:10,segments:segs,todoEdits:mine},{id:'s3',title:'第 7 周',startedAt:3,updatedAt:20,segments:segs,todoEdits:{}});
        localStorage.setItem('tingkeben.syncAt','15');
        const r=await Sync.syncNow();
        assert(r.down===3 && !r.failed,'应下载三条：'+JSON.stringify(r));
        const all=await DB.all('sessions'), by=id=>all.find(x=>x.id===id);
        assert(by('s1').title==='第 5 周（旧版改名）' && by('s1').todoEdits===undefined,'主记录应当和云端一致，不能单独留下本机的勾和日期（留了两台会一直对不上）：'+JSON.stringify(by('s1').todoEdits));
        assert(by('s1').fixLog===undefined,'批量纠错的记录必须和句子配套：跟云端走');
        assert(by('s2').title==='第 6 周（旧版改名）' && by('s2').todoEdits===undefined,'两边都改过：主记录以后改的云端那份为准');
        const copies=all.filter(x=>Todos.isCopy(x));
        assert(copies.length===1 && copies[0].id.startsWith('s2-c') && JSON.stringify(copies[0].todoEdits)===JSON.stringify(mine),'两边都改过的那段照旧留一份完整的冲突副本');
        assert(JSON.stringify(by('s3').todoEdits)==='{}','另一台全取消了（空的一栏）：本机也要跟着取消');
        assert(!calls.some(c=>c.startsWith('PUT db/sessions/s')&&!c.includes('-c')),'下载回来的不该触发上传主记录');
    """, extra=("todos.js",))
    check(browser, "请求等待时退出再登录，不会复用旧索引或漏掉新账号的首次核对", """
        let first=true;
        window.intercept=async (key,method)=>{
            if (!first || key!=='index.json') return;
            first=false;
            Sync.logout(false);
            await Sync.login('https://offline.invalid','mock','tester');
            return Response.json({items:{'notes/stale':{u:10}}});
        };
        await Sync.syncNow();
        await Sync.syncNow();
        assert(calls.filter(x=>x==='GET index.json').length===2 && !calls.some(x=>x.includes('stale')), '复用了旧账号的任务');
    """)
    check(browser, "空闲每轮仍看云端索引，手动同步、超时、原文件与数据写入触发重新核对", CLOCK + """
        Sync.setAuto(true); Sync.start();
        await advance(2000);
        const first=polls(); reads.length=0;
        await advance(90000);
        assert(first===1 && polls()===4 && reads.length===0, '空闲三轮仍重复取正文 '+reads.length);
        await advance(30000);
        assert(reads.length===4, '未按期完整复查');
        reads.length=0;
        await Sync.syncNow();
        assert(reads.length===4,'手动同步没有完整检查');
        await DB.putBlob('new-file',new Blob(['test']));
        reads.length=0;
        await advance(30000);
        assert(reads.length===4,'本机原件变化被忽略');
        await DB.put('notes',{id:'n',title:'local',updatedAt:2},{fromSync:true});
        await advance(30000);
        assert(index.items['notes/n']?.u===2, '本机写入未同步');
        await advance(30000);
        index.items['notes/n2']={u:5};
        objects['db/notes/n2.json']=JSON.stringify({id:'n2',title:'new',updatedAt:5});
        await advance(30000);
        assert((await DB.get('notes','n2'))?.title==='new', '云端变化未下载');
        await advance(30000);
        Sync.tomb('notes','gone');
        await advance(2000);
        assert(index.items['notes/gone']?.d===1,'删除未同步');
    """)
    check(browser, "断网、后台、重新登录和关闭自动同步，不重复轮询且恢复后同步本机改动", CLOCK + """
        Sync.setAuto(true); Sync.start(); Sync.start();
        await advance(2000);
        online=false; window.dispatchEvent(new Event('offline'));
        await DB.put('notes',{id:'n1',title:'offline'});
        const before=polls();
        await advance(90000);
        assert(polls()===before && !queue.size, '离线仍有轮询任务');
        online=true; window.dispatchEvent(new Event('online'));
        await advance(2000);
        assert(index.items['notes/n1'],'联网未补传');
        hidden=true; document.dispatchEvent(new Event('visibilitychange'));
        await advance(90000);
        assert(!queue.size,'后台仍有空转定时器');
        hidden=false; document.dispatchEvent(new Event('visibilitychange'));
        await advance(2500);
        Sync.logout(false);
        await advance(90000);
        assert(!queue.size,'退出后还有轮询');
        await Sync.login('https://offline.invalid','mock','tester');
        await advance(2000);
        const logged=polls();
        await advance(60000);
        assert(polls()===logged+2,'重登漏同步或重复同步');
        Sync.setAuto(false);
        await advance(90000);
        assert(!queue.size && polls()===logged+2,'自动同步关闭后还在轮询');
    """)


# ---------- 两台设备（各有自己的 IndexedDB / localStorage）共用一份假云端，真的 db.js / sync.js / todos.js ----------
# 上面的用例都是「一台设备 + 预先摆好的云端」，测不到两台来回同步时才会出的毛病（取消掉的勾又冒出来、冲突副本一份接一份）。
PAIR_SETUP = """() => {
    window.State = {courses: [{id:'c1', name:'会计学', code:'ACC101'}]};
    window.loadCourses = window.route = window.toast = window.unlinkSessions = () => {};
    const real = Date.now.bind(Date);
    window.__off = 0;
    Date.now = () => real() + window.__off;
    Sync.setAuto(false);
    Settings.save({cloudUrl:'https://offline.invalid', cloudToken:'mock'});
    window.fetch = async (url, opts) => {
        const r = await window.cloudCall(opts.method, url.split('/r2/tingkeben/')[1], opts.body == null ? null : String(opts.body));
        return new Response(r.status === 404 ? null : r.body, {status: r.status});
    };
}"""
PAIR_TODOS = [{'kind': '作业', 'text': 'Assignment 1 周五交', 't': 300}, {'kind': '作业', 'text': '读第 3 章', 't': 900},
              {'kind': '通知', 'text': '带计算器', 't': 1200}, {'kind': '通知', 'text': '下周停课', 't': 1500}]


class PairCloud:
    def __init__(self):
        self.index, self.objects = {'v': 1, 'items': {}}, {}

    def call(self, method, key, body):
        if key == 'index.json':
            if method == 'PUT':
                self.index = json.loads(body)
            return {'status': 200, 'body': json.dumps(self.index)}
        if method == 'DELETE':
            self.objects.pop(key, None)
        elif method == 'PUT':
            self.objects[key] = body
        elif key not in self.objects:
            return {'status': 404, 'body': ''}
        return {'status': 200, 'body': self.objects.get(key, '')}

    def rec(self, sid='s1'):
        raw = self.objects.get(f'db/sessions/{sid}.json')
        return json.loads(raw) if raw else None

    def copies(self):
        return [json.loads(v) for k, v in self.objects.items() if k.startswith('db/sessions/') and '-c' in k]


class PairDevice:
    def __init__(self, browser, cloud):
        self.ctx = browser.new_context(service_workers="block")
        self.page = self.ctx.new_page()
        self.errors = []
        self.page.on("pageerror", lambda e: self.errors.append(str(e)))
        self.page.route("**/*", lambda r: r.fulfill(status=200, content_type="text/html", body="<title>Test</title>"))
        self.page.goto("https://offline.invalid/")
        self.page.expose_function("cloudCall", cloud.call)
        for file in ("db.js", "sync.js", "todos.js"):
            self.page.add_script_tag(path=str(ROOT / file))
        self.page.evaluate(PAIR_SETUP)

    def ev(self, js, arg=None):
        return self.page.evaluate(js, arg)

    def get(self, sid='s1'):
        return self.ev('(id) => DB.get("sessions", id)', sid)

    def todo(self, i, patch):      # 照界面的写法改第 i 条
        self.ev("""async ([i, patch]) => {
            const it = Todos.collect([await DB.get("sessions", "s1")], State.courses)[i];
            await Todos.write(it, patch);
        }""", [i, patch])

    def untouch(self, i):          # 提示条上的「撤回」：这一条换回没动过的样子（todos.js 的 restore 就是这样写的）
        self.ev("""async i => {
            const it = Todos.collect([await DB.get("sessions", "s1")], State.courses)[i];
            await DB.patch("sessions", "s1", x => { x.todoEdits = Todos.put(x.todoEdits, it.key, null); });
        }""", i)

    def rename(self, title):       # 和勾选无关的普通改动
        self.ev('(t) => DB.patch("sessions", "s1", x => { x.title = t; })', title)

    def sync(self):
        return self.ev('async () => { const r = await Sync.syncNow({silent:true}); return {up: r.up, down: r.down, failed: r.failed}; }')

    def shown(self, rec=None):     # 每条待办：文字/勾/日期/收起
        return self.ev('''async r => Todos.of(r || await DB.get("sessions", "s1")).map(x => [x.text, x.done ? "勾" : "", x.due, x.hidden ? "收起" : ""].filter(Boolean).join("/"))''', rec)

    def copies(self):
        return self.ev('async () => (await DB.all("sessions")).filter(x => Todos.isCopy(x))')

    def home(self):                # 首页「即将截止」里老师说的那几条
        return self.ev('async () => (await Todos.homeItems(200)).map(x => [x.sid, x.text, x.due].join("/"))')


class Pair:
    """开局：两台和云端都有同一段录音，早就同步好了。step() 把两台的钟一起往后拨（不用真的等）。"""
    def __init__(self, browser):
        self.cloud = PairCloud()
        self.A, self.B = PairDevice(browser, self.cloud), PairDevice(browser, self.cloud)
        self.A.ev('(todos) => DB.put("sessions", {id:"s1", courseId:"c1", title:"第 5 周", startedAt:1767000000000, segments:[{id:"g1", t:300, en:"Assignment one is due on Friday."}], brief:{v:1, todos}})', PAIR_TODOS)
        self.step(2000)
        self.run('ABAB')
        self.step(5000)

    def dev(self, n):
        return self.A if n == 'A' else self.B

    def step(self, ms=3000):
        for d in (self.A, self.B):
            d.ev('(ms) => { window.__off += ms; }', ms)

    def run(self, order, gap=3000):
        out = []
        for n in order:
            r = self.dev(n).sync()
            assert not r['failed'], (n, r)
            out.append(n + ':上%d下%d' % (r['up'], r['down']))
            self.step(gap)
        return out

    def same(self):
        a, b, c = self.A.get(), self.B.get(), self.cloud.rec()
        pick = lambda r: json.dumps([r.get('title'), r.get('segments'), r.get('todoEdits'), r.get('updatedAt')], ensure_ascii=False, sort_keys=True)
        return pick(a) == pick(b) == pick(c)

    def quiet(self, name):
        """先各同步两轮，再各同步两轮：后面这两轮不该再有上传下载，三份一致。"""
        trail = self.run('ABAB')
        rest = self.run('ABAB')
        assert all(x.endswith('上0下0') for x in rest), (name, '已经一致了还在上传下载', trail, rest)
        assert self.same(), (name, '两台和云端不一致', trail)
        for d in (self.A, self.B):
            assert not d.errors, d.errors

    def close(self):
        self.A.ctx.close()
        self.B.ctx.close()


def run_pair(browser):
    DUE = '2099-01-08'
    T = lambda *marks: [PAIR_TODOS[i]['text'] + (('/' + marks[i]) if i < len(marks) and marks[i] else '') for i in range(4)]

    # ① 一台取消勾选 / 清掉日期 / 放回来 / 撤回，另一台没动过：普通下载后也取消；之后在另一台改标题再同步，不会复活
    for how in ('取消', '撤回'):
        w = Pair(browser)
        w.A.todo(0, {'done': True})
        w.A.todo(1, {'due': DUE, 'inDue': True})
        w.A.todo(3, {'hidden': True})
        w.step(3000)
        w.quiet('开头')
        assert w.B.shown() == T('勾', DUE, '', '收起') and len(w.B.home()) == 1, (w.B.shown(), w.B.home())
        w.step(60000)
        if how == '取消':
            w.A.todo(0, {'done': False})
            w.A.todo(1, {'due': ''})
            w.A.todo(3, {'hidden': False})
        else:
            for i in (0, 1, 3):
                w.A.untouch(i)
        w.step(3000)
        w.run('AB')
        assert w.cloud.rec()['todoEdits'] == {}, (how, '全取消以后这一栏应当是空的、不是没有', w.cloud.rec()['todoEdits'])
        assert w.B.shown() == T() and w.B.home() == [], (how, '另一台还留着', w.B.shown(), w.B.home())
        w.B.rename('第 5 周（B 改名）')
        w.step(3000)
        w.quiet(how)
        for d in (w.A, w.B):
            assert d.get()['title'] == '第 5 周（B 改名）' and d.shown() == T() and d.home() == [], (how, '取消掉的又回来了', d.shown())
            assert d.copies() == [], (how, '不是冲突，不该有副本')
        assert w.cloud.rec()['todoEdits'] == {} and not w.cloud.copies()
        w.close()
    print('OK 一台取消勾选 / 清掉日期 / 放回来 / 撤回：另一台普通下载后也取消，之后改标题再同步不会复活')

    # ② 上次同步以后两台都动过同一段录音：整条以后改的那台为准，先改的那份完整留在一份「（冲突副本）」里。谁先改、谁先同步都一样
    for early, late in (('A', 'B'), ('B', 'A')):
        for first in ('A', 'B'):
            w = Pair(browser)
            name = '%s 先改、%s 后改、先同步 %s' % (early, late, first)
            w.dev(early).todo(0, {'done': True})
            w.dev(early).todo(1, {'due': DUE, 'inDue': True, 'text': '读第 3 章（自己改的字）'})
            before = w.dev(early).get()
            w.step(5000)
            w.dev(late).todo(2, {'due': '2099-02-01', 'inDue': True})
            w.step(3000)
            w.run(first + ('B' if first == 'A' else 'A'))
            w.quiet(name)
            for d in (w.A, w.B):
                assert d.shown() == T('', '', '2099-02-01'), (name, '主记录应当是后改的那份', d.shown())
                cs = d.copies()
                assert len(cs) == 1 and cs[0]['title'] == '第 5 周（冲突副本）', (name, '副本应当正好一份', [c['title'] for c in cs])
                assert cs[0]['todoEdits'] == before['todoEdits'] and cs[0]['segments'] == before['segments'] and cs[0]['brief'] == before['brief'], (name, '先改的那份在副本里不完整', cs[0])
                assert d.shown(cs[0]) == ['Assignment 1 周五交/勾', '读第 3 章（自己改的字）/' + DUE, '带计算器', '下周停课'], (name, d.shown(cs[0]))
                # ③ 副本里的待办不进首页
                assert d.home() == ['s1/带计算器/2099-02-01'], (name, '首页只放主记录的', d.home())
            assert len(w.cloud.copies()) == 1, (name, len(w.cloud.copies()))
            w.close()
    print('OK 两台都动过同一段录音：后改的为准，先改的那份连同勾、日期、改的字完整在一份冲突副本里；再各同步两轮不多出副本；副本里的不进首页「即将截止」')

    # ④ 这段录音第一次动「老师交代的事」（之前没有 todoEdits 这一栏），另一台后来只改了标题：
    #    两台和云端要一致，不能只有一台的主记录上留着日期——学生以为不用补，把副本删了，日期就真没了
    for early, late in (('A', 'B'), ('B', 'A')):
        for first in ('A', 'B'):
            w = Pair(browser)
            name = '第一次动待办、%s 后来只改标题、先同步 %s' % (late, first)
            assert 'todoEdits' not in w.dev(early).get(), (name, '开局不该有这一栏')
            w.dev(early).todo(1, {'due': DUE, 'inDue': True})
            before = w.dev(early).get()
            w.step(5000)
            w.dev(late).rename('第 5 周（只改了名）')
            w.step(3000)
            w.run(first + ('B' if first == 'A' else 'A'))
            w.quiet(name)
            for d in (w.A, w.B):
                assert d.get()['title'] == '第 5 周（只改了名）' and 'todoEdits' not in d.get() and d.home() == [], (name, '两台的主记录应当一样', d.get().get('todoEdits'))
                cs = d.copies()
                assert len(cs) == 1 and cs[0]['todoEdits'] == before['todoEdits'], (name, '日期应当完整留在一份副本里', cs)
            assert 'todoEdits' not in w.cloud.rec(), name
            w.close()
    print('OK 第一次动待办、另一台只改标题：两台和云端一致，日期完整留在冲突副本里')


def run_holes(browser):
    """录音有一块没存进本机（audioHoles）→ 补存成功 → 同步 → 另一台改名 → 再同步：缺口不能复活。页面上提示不提示见 check_ui.py。"""
    w = Pair(browser)
    w.A.ev("""async () => {
      for (const i of [0, 1, 3]) await DB.put('audio', { id: 's1_000' + i, sessionId: 's1', idx: i, blob: new Blob([new Int16Array(16000 * 20)]) });
      await DB.patch('sessions', 's1', x => { x.hasAudio = true; x.duration = 80; x.audioHoles = [{ idx: 2, secs: 20, t: 40 }]; });
    }""")
    w.step()
    w.quiet('有缺口')
    assert w.A.get()['audioHoles'] == w.B.get()['audioHoles'] == [{'idx': 2, 'secs': 20, 't': 40}]
    # 补存好了：那一块进了本机，缺口划掉（live.js 的 saveLeftAudio 就是这么做的）
    w.A.ev("""async () => {
      await DB.put('audio', { id: 's1_0002', sessionId: 's1', idx: 2, blob: new Blob([new Int16Array(16000 * 20)]) });
      await DB.patch('sessions', 's1', x => { delete x.audioHoles; });
    }""")
    w.step()
    w.quiet('补存以后')
    assert 'audioHoles' not in w.B.get(), '没有声音的那台还留着旧缺口，改个名就会把它传回去'
    w.B.rename('第 5 周（B 改名）')
    w.step()
    w.quiet('改名以后')
    a = w.A.get()
    assert a['title'] == '第 5 周（B 改名）' and 'audioHoles' not in a, ('缺口复活了', a.get('audioHoles'))
    # 就算云端真来了一份带旧缺口的（别的旧版设备传的）：声音在本机，只信本机；那块声音其实在的也不提示
    w.B.ev("() => DB.patch('sessions', 's1', x => { x.audioHoles = [{ idx: 2, secs: 20, t: 40 }]; })")
    w.step()
    w.run('BABA')
    assert 'audioHoles' not in w.A.get(), '别处的旧缺口不能盖到有声音的这台上'
    w.close()
    print('OK 录音缺口：补存成功后来回同步、另一台改名、别处传来旧缺口，都不复活')


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(headless=True)
        try:
            run(chromium)
            run_pair(chromium)
            run_holes(chromium)
        finally:
            chromium.close()
