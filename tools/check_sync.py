"""真实 IndexedDB + 模拟云端。无外部网络、真实账号或磁盘上的浏览器配置。"""
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]


def check(browser, name, script):
    page = browser.new_page(service_workers="block")
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.route("**/*", lambda r: r.fulfill(status=200, content_type="text/html", body="<title>Test</title>"))
    page.goto("https://offline.invalid/")
    for file in ("db.js", "sync.js"):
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


if __name__ == "__main__":
    with sync_playwright() as pw:
        chromium = pw.chromium.launch(headless=True)
        try:
            run(chromium)
        finally:
            chromium.close()
