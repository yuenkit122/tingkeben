/* 听课本 — 离线缓存（Service Worker）
   作用：断网、或者教室 WiFi 很差的时候，页面也能打开，本地数据照常看。
   发布新版本时：把下面的 V 和 index.html 里所有 ?v= 改成同一个新数字。
   （就算忘了改这里，只要你改了 index.html 的 ?v=，也不会读到旧文件。） */

const V = '01022104';
const CACHE = 'tkb-' + V;

const BASE = self.location.href.replace(/sw\.js.*$/, '');
const abs = p => new URL(p, BASE).href;
const withV = p => abs(p) + '?v=' + V;

// 版本号带在 URL 上：换了 ?v= 就自然绕过旧缓存，不用依赖这里同步。
const SHELL = [
  abs(''), abs('index.html'),
  withV('styles.css'), withV('device.js'), withV('db.js'), withV('sync.js'),
  withV('extract.js'), withV('ai.js'), withV('prompts-claude.js'), withV('claude.js'), withV('interpreter.js'), withV('live.js'), withV('timeline.js'), withV('brief.js'), withV('todos.js'), withV('retranscribe.js'), withV('catchup.js'), withV('study.js'), withV('schedule.js'), withV('export.js'), withV('transcript-import.js'), withV('home.js'), withV('playback.js'), withV('app.js'),
  abs('manifest.webmanifest'), abs('campus.svg'),
  abs('icon-180.png'), abs('icon-192.png'), abs('icon-512.png'),
];

// 外部库也缓存一份，否则断网时 pdf.js / marked 拿不到，页面直接白屏。
const CDN = [
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  // pdf.js 真正干活的 worker：漏了它，断网时 PDF 课件打不开、也读不出文字
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/marked/12.0.2/marked.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/dompurify/3.1.6/purify.min.js',
];

function offlinePage() {
  return new Response(
    '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>听课本 · 离线</title>' +
    '<div style="font-family:-apple-system,system-ui,sans-serif;max-width:380px;margin:22vh auto;padding:0 24px;text-align:center;color:#2C47A5">' +
    '<h2 style="margin:0 0 10px">现在没有网络</h2>' +
    '<p style="color:#666;line-height:1.7;font-size:15px">听课本还没把页面缓存下来（或者缓存被系统清掉了）。<br>连上网打开一次就好，之后断网也能用。</p>' +
    '<a href="./index.html" style="display:inline-block;margin-top:14px;padding:10px 22px;border-radius:999px;background:#2C47A5;color:#fff;text-decoration:none">重试</a>' +
    '</div>',
    { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
  );
}

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    const add = u => c.add(new Request(u, { cache: 'reload' }));
    // 页面、样式、脚本缺一个都不行：有一个没存上就让这次安装失败（浏览器下次打开会再装），
    // 旧版本和它的缓存原样留着。以前失败被吞掉、旧缓存照删，下次断网就是白屏。
    const core = SHELL.filter(u => /\/$|\.html$|\.(css|js)\?v=/.test(u));
    await Promise.all(core.map(add));
    // 图标、外部库：一个失败不影响其他（比如某个 CDN 暂时抽风），用到时再补
    await Promise.all([...SHELL.filter(u => !core.includes(u)), ...CDN].map(u => add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith('tkb-') && k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const u = new URL(req.url);
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
  if (u.pathname.endsWith('/sw.js')) return;
  // 只缓存应用资源和列出的静态库。云同步、录音、AI 请求不得回退到过期缓存。
  if (u.origin !== self.location.origin && !CDN.includes(u.href)) return;
  if (u.origin === self.location.origin && !u.href.startsWith(BASE)) return;

  // 页面本身：先联网（保证一打开就是最新版）；断网、或者 2.5 秒还没回来（教室 WiFi 连着但很慢），就先用缓存里的
  if (req.mode === 'navigate') {
    const isApp = !u.pathname.includes('/download/'); // 下载页不是 App 本体，别把它存成离线首页
    const cp = caches.open(CACHE);
    const net = fetch(req).then(r => {
      // 只把正常的 HTML 存成离线首页：错误页、跳转来的别的站点都不存。
      // 而且只存「和这个缓存同一版」的页面：网上已经是新版时，新页面交给新版 Service Worker 连同它的脚本一起装，
      // 不然这个缓存里会变成「新页面 + 旧脚本」，下次断网打开就是坏的。
      if (isApp && r.ok && r.type === 'basic' && (r.headers.get('content-type') || '').includes('text/html')) {
        const copy = r.clone();
        e.waitUntil((async () => {
          const t = await copy.text();
          if (t.includes('?v=' + V)) await (await cp).put(abs('index.html'), new Response(t, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
        })().catch(() => {}));
      }
      return r;
    });
    e.waitUntil(net.catch(() => {}));
    e.respondWith((async () => {
      const c = await cp;
      const cached = isApp ? (await c.match(abs('index.html'))) || (await c.match(abs(''))) : await c.match(req, { ignoreSearch: true });
      if (!cached) { try { return await net; } catch (err) { return offlinePage(); } }
      const r = await Promise.race([net.catch(() => null), new Promise(res => setTimeout(() => res(null), 2500))]);
      return r && (r.ok || r.type === 'opaqueredirect') ? r : cached; // 跳转（比如网址少了结尾的 /）要原样交回去让浏览器跟
    })());
    return;
  }

  // 其它资源：同源的先联网（保证代码永远是新的），断网才用缓存；
  // 外部 CDN 的版本号是写死的，直接用缓存，省流量也快。
  e.respondWith((async () => {
    const c = await caches.open(CACHE);
    const same = u.origin === self.location.origin;
    // 脚本 / 样式拿不到时回一个错误，别把「现在没有网络」那页 HTML 当成 JS 交出去
    const miss = () => (req.destination === 'script' || req.destination === 'style') ? new Response('', { status: 504, statusText: 'offline' }) : offlinePage();
    if (same) {
      // 带当前版本号的文件内容不会再变：缓存里有就直接用，不等网络（本机开发时除外，改了代码要马上看到）
      const dev = /^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname);
      if (!dev && u.searchParams.get('v') === V) {
        const hit = await c.match(req);
        if (hit) return hit;
      }
      try {
        const r = await fetch(req);
        if (r && r.ok) c.put(req, r.clone()).catch(() => {});
        return r;
      } catch (err) {
        return (await c.match(req)) || (await c.match(req, { ignoreSearch: true })) || miss();
      }
    }
    const hit = await c.match(req);
    if (hit) {
      fetch(req).then(r => { if (r && (r.ok || r.type === 'opaque')) c.put(req, r.clone()); }).catch(() => {});
      return hit;
    }
    try {
      const r = await fetch(req);
      if (r && (r.ok || r.type === 'opaque')) c.put(req, r.clone()).catch(() => {});
      return r;
    } catch (err) {
      return (await c.match(req, { ignoreSearch: true })) || miss();
    }
  })());
});
