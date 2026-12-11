/* 听课本 — 云同步（Cloudflare R2，浏览器直接连，不经过任何服务器）
   - 课程、课件文字、笔记（含画板手写、重点、聊天）、录音转写：自动同步，最后改的那台设备为准
   - 课件原文件（PDF/PPT）：上传一次；另一台设备打开时才下载，省 iPad 空间
   - 录音音频不同步（太大）
   - R2 的 key 只存在本机浏览器里 */
const Sync = (() => {
  const STORES = ['courses', 'files', 'notes', 'sessions'];
  const TOMB = 'tingkeben.tomb', LAST = 'tingkeben.syncAt';
  // 上一轮同步里「这台设备自己传上去 / 拿下来」的版本时间（只记比那轮开始时间晚的，很少几条）。
  // 同步进行中还在打字，传上去的版本时间会晚于 syncAt；下一轮看到云端时间 > syncAt，
  // 不能就当成「另一台设备改过」，否则每次边写边同步都会冒出一份假的冲突副本。
  const SEEN = 'tingkeben.syncSeen';
  // 云端登录过期（满 180 天，或主人改了密码）时记一笔：登录信息被清掉后，界面单看「没登录」分不出
  // 「从来没开过云同步」和「本来开着、过期后悄悄停了」。重新登录成功或主动退出时清掉
  const EXPIRED = 'tingkeben.cloudExpired';
  const expired = () => { try { return localStorage.getItem(EXPIRED) === '1'; } catch (e) { return false; } };
  const EXPIRED_MSG = '云端登录过期了，到「设置 → 云服务」重新输入密码';
  // 上一轮「该存冲突副本、却没存成」（下载云端那份或存副本时失败）的记录 → 当时云端的版本时间。
  // 这一轮结束 syncAt 就变成本轮开始时间，那边的版本时间早于它，下一轮按时间已经认不出是冲突，
  // 会直接上传把那边的改动盖掉；所以单独记下，云端还是那个版本就继续按冲突处理，直到副本存下来
  const CARRY = 'tingkeben.syncCarry';
  const enc = new TextEncoder();
  const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
  const sha = async d => hex(await crypto.subtle.digest('SHA-256', typeof d === 'string' ? enc.encode(d) : d));
  const hmac = async (k, m) => crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', typeof k === 'string' ? enc.encode(k) : k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), enc.encode(m));
  const uri = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

  function cfg() {
    const s = Settings.load();
    return { acct: (s.r2Account || '').trim(), id: (s.r2KeyId || '').trim(), secret: (s.r2Secret || '').trim(), bucket: (s.r2Bucket || '').trim() };
  }
  // 两种连法：① 听课本云服务（Worker，只要密码）② 直接连 R2（要 key，高级）
  const cloud = () => { const s = Settings.load(); return s.cloudUrl && s.cloudToken ? { url: s.cloudUrl.replace(/\/+$/, ''), token: s.cloudToken } : null; };
  const direct = () => { const c = cfg(); return !!(c.acct && c.id && c.secret && c.bucket); };
  const ready = () => !!cloud() || direct();
  const mode = () => cloud() ? 'cloud' : direct() ? 'r2' : '';

  /* AWS Signature V4（R2 兼容 S3），用浏览器自带的 WebCrypto 算 */
  async function signed(method, key, { body = null, query = {}, headers = {}, now = new Date() } = {}) {
    const c = cfg();
    const host = `${c.acct}.r2.cloudflarestorage.com`;
    const path = '/' + c.bucket + (key ? '/' + key.split('/').map(uri).join('/') : '');
    const amz = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
    const day = amz.slice(0, 8);
    const payload = body == null ? await sha('') : await sha(body instanceof Blob ? await body.arrayBuffer() : body);
    const qs = Object.keys(query).sort().map(k => `${uri(k)}=${uri(query[k])}`).join('&');
    const h = Object.assign({ host, 'x-amz-content-sha256': payload, 'x-amz-date': amz }, Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])));
    const names = Object.keys(h).sort();
    const canon = [method, path, qs, names.map(n => `${n}:${h[n]}\n`).join(''), names.join(';'), payload].join('\n');
    const scope = `${day}/auto/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', amz, scope, await sha(canon)].join('\n');
    let k = await hmac('AWS4' + c.secret, day); k = await hmac(k, 'auto'); k = await hmac(k, 's3'); k = await hmac(k, 'aws4_request');
    const sig = hex(await hmac(k, toSign));
    delete h.host;
    h.authorization = `AWS4-HMAC-SHA256 Credential=${c.id}/${scope}, SignedHeaders=${names.join(';')}, Signature=${sig}`;
    return { url: `https://${host}${path}${qs ? '?' + qs : ''}`, headers: h, canon, sig };
  }
  /* 每个请求都带超时：教室 WiFi 很差，没有超时的话一次卡住的请求会让整场同步
     永久挂住（running 一直不清空，之后所有自动同步都静默失效）。 */
  function timed(signal, ms) {
    const ac = new AbortController();
    const to = setTimeout(() => ac.abort(), ms);
    const ab = () => ac.abort();
    if (signal) signal.addEventListener('abort', ab, { once: true });
    return { signal: ac.signal, done() { clearTimeout(to); if (signal) signal.removeEventListener('abort', ab); } };
  }
  const TIMEOUT_JSON = 30000, TIMEOUT_BIG = 180000;
  async function req(method, key, opts = {}) {
    // 文字也可能很大（几百页课件的全文 + 手写），以前只把文件算「大」，大文字 30 秒超时、每次都失败
    const big = opts.body && (typeof opts.body === 'string' ? opts.body.length : (opts.body.size || 0)) > 2e6;
    const t = timed(opts.signal, opts.timeout || (big ? TIMEOUT_BIG : TIMEOUT_JSON));
    try { return await req2(method, key, opts, t.signal); }
    catch (e) {
      if (e && e.name === 'AbortError') throw new Error('网络太慢，这次请求超时了（' + key + '）');
      throw e;
    } finally { t.done(); }
  }
  async function req2(method, key, opts = {}, signal) {
    const c = cloud();
    if (c) {
      let r;
      const headers = { Authorization: 'Bearer ' + c.token };
      const ct = opts.headers && (opts.headers['content-type'] || opts.headers['Content-Type']); if (ct) headers['Content-Type'] = ct;
      try { r = await fetch(c.url + '/r2/' + key.split('/').map(encodeURIComponent).join('/'), { method, headers, body: opts.body == null ? undefined : opts.body, signal, cache: 'no-store' }); }   // no-store：同步的内容每次都要拿云端最新的，不许用浏览器 / 离线缓存里的旧的
      catch (e) { if (e && e.name === 'AbortError') throw e; throw new Error('连不上听课本云服务，检查网络。'); }
      if (r.status === 404 && opts.allow404) return null;
      if (r.status === 401) {
        // 记下「登录过期」并马上提醒一次：自动同步平时不弹提示，不说的话用户会以为两台设备还在同步
        const first = !expired();
        try { localStorage.setItem(EXPIRED, '1'); } catch (e) {}
        Settings.save({ cloudToken: '' }); lastErr = EXPIRED_MSG; emit();
        if (first && typeof toast === 'function') toast('云端登录过期了，两台设备暂时不会同步。到「设置 → 云服务」重新输入密码', 9000);
        throw new Error(EXPIRED_MSG);
      }
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error('云服务出错：' + (j.error || r.status)); }
      return r;
    }
    const s = await signed(method, key, opts);
    let r;
    try { r = await fetch(s.url, { method, headers: s.headers, body: opts.body == null ? undefined : opts.body, signal, cache: 'no-store' }); }
    catch (e) { if (e && e.name === 'AbortError') throw e; throw new Error('连不上 R2。最常见的原因是存储桶的 CORS 没设好（看设置里的第 4 步），或者 Account ID 填错了。'); }
    if (r.status === 404 && opts.allow404) return null;
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      const code = (t.match(/<Code>([^<]+)/) || [])[1] || r.status;
      const hint = { SignatureDoesNotMatch: 'Secret Access Key 不对', InvalidAccessKeyId: 'Access Key ID 不对', NoSuchBucket: '存储桶名字不对', AccessDenied: '这个 API 令牌没有这个存储桶的「读写」权限' }[code] || '';
      throw new Error(`R2 返回 ${code}${hint ? '：' + hint : ''}`);
    }
    return r;
  }
  const getJSON = async key => { const r = await req('GET', key, { allow404: true }); return r ? r.json() : null; };
  const putJSON = (key, obj) => req('PUT', key, { body: JSON.stringify(obj), headers: { 'content-type': 'application/json' } });

  const TOMB_TTL = 60 * 864e5; // 云端墓碑留 60 天，之后清掉，索引才不会被越撑越大

  /* 冲突副本（借鉴 BBNotes 的 ConflictCopyJournal）
     两边都在上次同步之后改过同一条记录时，原来的规则是「谁的 updatedAt 大谁活」——另一边的
     改动就无声无息地没了。用户会觉得「我的笔记在两台设备之间消失」。现在改成：照旧采用较新
     的那份，但把被顶掉的那份存成一条「（冲突副本）」，由用户自己决定要不要合并。
     只对 笔记/录音转写 做；课件是从 Moodle 重新导入的，复制一份反而添乱。
     课程不存副本，改成合并生词（见下面 mergeCourseWords）：以前两台设备各背了几个词，
     课程列表里就多出一门空的「XX（冲突副本）」，里面的生词进度也没办法合并回去。 */
  const CONFLICT_OK = ['notes', 'sessions'];
  /* 课程两边都改过时：整条照旧用较新的那份，但生词进度（vocab）和生词本（vocabExtra）按每个词合并——
     只有一边有的词补进来，两边都有的取较新的那份（先比改动时间 at，再比背过的次数 seen、下次复习时间 due）。
     直接改 base，有变化返回 true。 */
  const wordNewer = (a, b) => {
    if ((a.at || 0) !== (b.at || 0)) return (b.at || 0) > (a.at || 0);
    if ((a.seen || 0) !== (b.seen || 0)) return (b.seen || 0) > (a.seen || 0);
    return (b.due || 0) > (a.due || 0);
  };
  function mergeCourseWords(base, other) {
    let changed = false;
    for (const f of ['vocab', 'vocabExtra']) {
      const o = other && other[f];
      if (!o || typeof o !== 'object') continue;
      const m = Object.assign({}, base[f] || {});
      let ch = false;
      for (const [k, v] of Object.entries(o)) {
        if (!v || typeof v !== 'object') continue;
        if (!m[k] || wordNewer(m[k], v)) { m[k] = v; ch = true; }
      }
      if (ch) { base[f] = m; changed = true; }
    }
    return changed;
  }
  const stable = v => Array.isArray(v) ? '[' + v.map(stable).join(',') + ']'
    : v && typeof v === 'object' ? '{' + Object.keys(v).sort().filter(k => k !== 'updatedAt' && k !== 'playAt').map(k => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
    : JSON.stringify(v);
  function conflictCopy(store, loc, rem) {
    if (!CONFLICT_OK.includes(store)) return false;
    if (!loc || !loc.id) return false;
    if (stable(loc) === stable(rem)) return false;
    const label = loc.title || loc.name || '未命名';
    const dup = Object.assign({}, loc, {
      id: loc.id + '-c' + Date.now().toString(36).slice(-5),
      title: loc.title ? label + '（冲突副本）' : loc.title,
      name: loc.name ? label + '（冲突副本）' : loc.name,
      createdAt: Date.now(),
    });
    delete dup.updatedAt;
    if (store === 'sessions') dup.hasAudio = false; // 音频还挂在原来那条上，副本只留文字
    return dup;
  }

  /* 写云端索引前，重新读一次再合并。原来是把开始时读到的那份索引整份写回去，
     另一台设备在这期间上传的记录就会被覆盖掉（表现：某条笔记在两台设备上「消失」）。 */
  async function mergeIndex(mine) {
    let fresh = null;
    try { fresh = await getJSON('tingkeben/index.json'); } catch (e) { fresh = null; }
    if (!fresh || !fresh.items) return mine;
    const out = Object.assign({}, fresh.items);
    for (const [k, v] of Object.entries(mine)) {
      const o = out[k];
      if (!o) { out[k] = v; continue; }
      if ((v.u || 0) > (o.u || 0)) out[k] = v;
      else if ((v.u || 0) === (o.u || 0)) {
        const m = Object.assign({}, o, v);
        if (o.b || v.b) m.b = true; else delete m.b;
        out[k] = m;
      }
    }
    return out;
  }

  /* 本机删除记录（墓碑），同步时告诉另一台设备也删 */
  const tombs = () => { try { return JSON.parse(localStorage.getItem(TOMB) || '{}'); } catch (e) { return {}; } };
  function tomb(store, id) { if (!STORES.includes(store)) return; const t = tombs(); t[store + '/' + id] = Date.now(); try { localStorage.setItem(TOMB, JSON.stringify(t)); } catch (e) {} schedule(); }
  const stamp = r => r.updatedAt || r.createdAt || r.addedAt || r.startedAt || 1;

  /* 上传前去掉不同步的大字段 */
  function pack(store, r) {
    if (store !== 'files') return r;
    const { blob, ...rest } = r;
    return Object.assign(rest, { hasBlob: !!blob || !!r.hasBlob });
  }

  let running = null, timer = null, lastErr = '', nextAt = 0, retryN = 0, pending = 0, lastResult = null, counts = null, remoteItems = null;
  let prog = null; // 正在同步时：{ done, total, label, bytesDone, bytesTotal }
  // 本机数据最后一次改动的时间（DB.put / 删除 / 导入备份时 schedule() 不带参数调用，就记一下）。
  // 同步结束时拿它和本轮开始时间比，就知道同步期间有没有新改动，不用再把四张表全读一遍
  let dirtyAt = 0;
  const listeners = new Set();
  const AUTO = 'tingkeben.autoSync';
  const auto = () => localStorage.getItem(AUTO) !== '0';
  function setAuto(on) { try { localStorage.setItem(AUTO, on ? '1' : '0'); } catch (e) {} if (on) schedule(1000); else { clearTimeout(timer); nextAt = 0; } emit(); }
  const status = () => ({ ready: ready(), mode: mode(), running: !!running, at: Number(localStorage.getItem(LAST) || 0), err: lastErr, expired: !ready() && expired(), auto: auto(), nextAt, pending, counts, prog, lastResult, online: navigator.onLine !== false });
  const emit = () => listeners.forEach(fn => { try { fn(status()); } catch (e) {} });

  /* 每类数据：一共几条、已同步几条、没同步几条（要上传 / 要下载）
     有云端索引时按索引精确比较；还没拿到索引时按「上次同步之后改过的」估算 */
  let countTimer = null;
  // 每条记录占多大：只在记录改过时重算，不然每次保存都要把全部笔记序列化一遍
  const sizes = new Map();
  const recBytes = (st, r) => {
    const k = st + '/' + r.id, hit = sizes.get(k), u = stamp(r);
    if (hit && hit.u === u) return hit.n;
    let n = 0; try { n = new TextEncoder().encode(JSON.stringify(r, (key, v) => v instanceof Blob ? undefined : v)).length; } catch (e) {}
    sizes.set(k, { u, n }); return n;
  };
  function recount() {
    if (!ready()) return;   // 没登录云服务时这些数字没人看，不用把四张表读一遍
    const live = typeof State !== 'undefined' && State.live;
    // 录音时每一两秒就存一句：已经排上的那次数数不往后推，不然一直讲就一直数不成，侧栏一直说「都同步了」
    if (live && countTimer) return;
    clearTimeout(countTimer);
    countTimer = setTimeout(async () => {
      countTimer = null;
      const last = Number(localStorage.getItem(LAST) || 0), tb = tombs(), items = remoteItems;
      const by = {}, sum = { total: 0, synced: 0, up: 0, down: 0, del: 0, blobs: 0, blobsLocal: 0, blobsCloud: 0, bytes: 0, blobBytes: 0, upBytes: 0, downBytes: 0 };
      const haveBlobs = await DB.blobIds();
      for (const st of STORES) {
        if (st === 'blobs') continue;
        const locals = await DB.all(st), ids = new Set(locals.map(r => r.id));
        const c = { total: 0, synced: 0, up: 0, down: 0, bytes: 0 };
        for (const r of locals) {
          const rm = items && items[st + '/' + r.id];
          const needUp = items ? (!rm || rm.u < stamp(r)) : stamp(r) > last;
          const needDown = !!(items && rm && !rm.d && rm.u > stamp(r));
          c.total++; if (needUp) c.up++; else if (needDown) c.down++; else c.synced++;
          const own = recBytes(st, r), blob = st === 'files' && r.hasBlob ? (r.size || 0) : 0, here = st === 'files' && haveBlobs.has(r.id);
          c.bytes += own + blob; sum.blobBytes += blob;
          if (needUp) sum.upBytes += own;
          if (blob && here && !(rm && rm.b)) sum.upBytes += blob;
          if (blob && !here && rm && rm.b) sum.downBytes += blob;
          if (st === 'files') { sum.blobs++; if (here) sum.blobsLocal++; if (rm && rm.b) sum.blobsCloud++; }
        }
        if (items) for (const [key, rm] of Object.entries(items)) {
          if (!key.startsWith(st + '/') || rm.d) continue;
          const id = key.slice(st.length + 1);
          if (!ids.has(id) && !tb[key]) { c.total++; c.down++; }
        }
        by[st] = c; sum.total += c.total; sum.synced += c.synced; sum.up += c.up; sum.down += c.down; sum.bytes += c.bytes;
      }
      sum.del = Object.keys(tb).length;
      counts = { by, ...sum, exact: !!items };
      pending = sum.up + sum.del;
      emit();
    }, live ? 8000 : 250);   // 录音时每一两秒就存一次转写，别每次都把四张表全扫一遍（iPad 上费电、会卡）
  }
  // 打开同步面板时看一眼云端索引（只读一个小文件），「要下载几条」才准
  async function peek() {
    if (!ready() || running) return;
    try { const r = await getJSON('tingkeben/index.json'); remoteItems = (r && r.items) || {}; recount(); } catch (e) {}
  }

  // 不带参数 = 本机数据真的改了（db.js 的 DB.put、tomb()、导入备份）；带毫秒数的是「过一会儿同步一下」，不算改动
  function schedule(ms) {
    if (ms === undefined) dirtyAt = Date.now();
    ms = ms || 2000;
    // 马上就要同步的，「还有几条没同步」交给同步结束时去数；不会马上同步（没开自动 / 断网）才现在数。
    // 但眼下数出来是「全部已同步」时要马上数一次，不然侧栏在这一轮同步前（录音时最长一分钟）一直说都同步了
    if (!(ready() && auto() && navigator.onLine !== false) || !pending) recount();
    if (!ready() || !auto()) return;
    // 录音时每句都会存一次转写：最多一分钟同步一次。已经排上、一分钟内就到的那一轮不往后推（不然一直讲就一直同步不了）；
    // 排得更晚的（比如断网后出错重试退避到 5、10 分钟）拉回到一分钟后
    if (typeof State !== 'undefined' && State.live) { ms = Math.max(ms, 60000); if (timer && nextAt && nextAt <= Date.now() + ms) return; }
    clearTimeout(timer); nextAt = Date.now() + ms; emit();
    timer = setTimeout(() => { nextAt = 0; syncNow({ silent: true, auto: true }); }, ms);
  }

  const size = v => v == null ? 0 : v instanceof Blob ? v.size : typeof v === 'string' ? v.length : 0;

  async function syncNow({ silent = false, onProgress, auto: isAuto = false } = {}) {
    if (!ready()) { if (!silent) toast('先在「设置 → 云服务」登录'); return; }
    if (running) return running;
    if (navigator.onLine === false) { lastErr = '没有网络，联网后会自动同步'; emit(); return; }
    clearTimeout(timer); nextAt = 0;
    running = (async () => {
      const t0 = Date.now();
      const hadItems = !!remoteItems;   // 这次打开后还没拿到过云端索引 = 首次，结束时要数一遍
      let nOps = 0;                      // 本轮真要做的事（上传 / 下载 / 删除）有几件
      const lastSync = Number(localStorage.getItem(LAST) || 0);
      prog = { done: 0, total: 0, label: '检查云端…', bytesDone: 0, bytesTotal: 0 }; emit();
      const tick = (label, bytes = 0) => { prog.done++; prog.label = label; prog.bytesDone += bytes; onProgress && onProgress(`${prog.done} / ${prog.total} · ${label}`); emit(); };
      try {
        if (cloud()) await pullVault().catch(() => {});
        const remote = (await getJSON('tingkeben/index.json')) || { v: 1, items: {} };
        const items = remote.items || {};
        const tb = tombs();
        // 首次同步（或换了账号）时旧记录不可信，当成空的
        let seen = {}; if (lastSync) { try { seen = JSON.parse(localStorage.getItem(SEEN) || '{}') || {}; } catch (e) {} }
        const seenNext = {}, see = (k, u) => { if (u > t0) seenNext[k] = u; };
        // 检查点（见下面）中途写进云端索引的、这台设备自己传的版本：上一轮被打断时 LAST 没更新，
        // 不记下来的话，下一轮会把自己传的东西当成「另一台设备改的」，白白多出冲突副本
        let ckpt = {}; try { ckpt = JSON.parse(localStorage.getItem('tingkeben.syncCkpt') || '{}') || {}; } catch (e) {}
        const mineUp = {};
        let carry = {}; try { carry = JSON.parse(localStorage.getItem(CARRY) || '{}') || {}; } catch (e) {}
        const carryNext = {};

        // ① 先列出要做的事，才知道总共多少、进度条才准
        const ops = [];
        const haveBlobs = await DB.blobIds();
        for (const store of STORES) {
          const locals = await DB.all(store);
          const byId = new Map(locals.map(r => [r.id, r]));
          for (const r of locals) {
            const key = store + '/' + r.id, rm = items[key];
            // 原文件上次没传上去（超时等）：文字没变也要补传，以前会被一起跳过、永远传不上去
            // 原文件换过（Moodle 上更新了 / PPT 转成了 PDF）：blobAt 变了也要重传
            const needBlob = store === 'files' && r.hasBlob && haveBlobs.has(r.id) && (!(rm && rm.b) || (r.blobAt && rm.bAt !== r.blobAt));
            if (rm && rm.u >= stamp(r)) { if (needBlob) ops.push({ kind: 'blob', store, key, r, bytes: r.size || 0 }); continue; }
            // 本机较新、但云端在上次同步之后也被另一台设备改过（首次同步时只要两边都有就算）：
            // 直接传会把那边的改动无声覆盖掉，所以标上 conflict，上传前先把云端那份存成冲突副本。
            // 云端是删除标记就没什么可存的；seen 里记着的是这台设备自己上一轮的版本，不算冲突。
            // carry：上一轮该存副本没存成、云端还是那个版本的，照样算冲突（见 CARRY 的说明）。
            // 已知漏判：拿「云端时间 > 本机上次同步开始时间」判断有个窗口——另一台设备在本机上一轮开始前改了、
            // 却在本机读完索引之后才写进索引；或者两台设备时钟差得多。这种情况仍会直接覆盖、不留副本。
            // 要彻底解决得按每条记住「本机上次确认过的云端版本」，改动大，先不做
            const conflict = (CONFLICT_OK.includes(store) || store === 'courses') && !!rm && !rm.d && ((rm.u > lastSync && stamp(r) > lastSync && seen[key] !== rm.u && ckpt[key] !== rm.u) || carry[key] === rm.u);
            ops.push({ kind: 'up', store, key, r, rm, conflict });
            if (needBlob) ops.push({ kind: 'blob', store, key, r, bytes: r.size || 0 });
          }
          for (const [key, rm] of Object.entries(items)) {
            if (!key.startsWith(store + '/')) continue;
            const id = key.slice(store.length + 1), loc = byId.get(id);
            if (rm.d) { if (loc && rm.u >= stamp(loc)) ops.push({ kind: 'delLocal', store, key, id }); continue; }
            if (tb[key] && tb[key] >= rm.u) continue;
            if (loc && stamp(loc) >= rm.u) continue;
            ops.push({ kind: 'down', store, key, loc, rm });
          }
        }
        for (const [key, t] of Object.entries(tb)) { const rm = items[key]; if (!rm || (!rm.d && t >= rm.u)) ops.push({ kind: 'delRemote', key, t, rm }); }
        nOps = ops.length;
        prog.total = ops.length; prog.bytesTotal = ops.reduce((a, o) => a + (o.bytes || 0), 0);
        prog.label = ops.length ? '开始同步' : '已经是最新'; emit();

        // ② 同时做 6 条；任何一条失败都只影响它自己，不会拖垮整场同步
        const NAMES = { courses: '课程', files: '课件', notes: '笔记', sessions: '录音转写' };
        const nameOf = (store, r) => (r && (r.name || r.title)) || NAMES[store];
        let up = 0, down = 0, del = 0;
        const failed = [];

        async function doOp(o) {
          if (o.kind === 'up') {
            if (o.conflict) {
              // 先把另一台设备的那份拿下来存成冲突副本（和下载时的副本同一套写法），再覆盖云端。
              // 下载或存副本失败就直接抛错：这条这次不传（记进 failed，下次重试），不能白白把那边的改动盖掉
              const cur = await getJSON(`tingkeben/db/${o.key}.json`);
              if (cur && o.store === 'courses') {
                // 课程不存副本：把云端那份的生词合并进本机最新的这条（用 DB.patch 读最新的，同步期间背的词不会丢），再传合并后的
                const got = await DB.patch('courses', o.r.id, loc => { if (!mergeCourseWords(loc, cur)) return false; loc.updatedAt = Date.now(); }, { fromSync: true });
                if (!got) { tick(`跳过课程（本机刚删掉）· ${nameOf(o.store, o.r)}`); return; }
                o.r = got;
              } else
              if (cur) { const dup = conflictCopy(o.store, cur, o.r); if (dup) await DB.put(o.store, dup); }
              o.copied = true; // 副本已存（或云端那份不用存）：之后上传再失败，下一轮也不用再带着冲突标记
              see(o.key, o.rm.u); // 副本已经存了；就算下面上传失败，下一轮也别为同一个版本再存一份
            }
            await putJSON(`tingkeben/db/${o.key}.json`, pack(o.store, o.r));
            see(o.key, stamp(o.r)); mineUp[o.key] = stamp(o.r); o.done = true;
            // 合并而不是整条换掉：并行时「上传原文件」可能先跑完，它记下的 b / bAt 不能被冲掉
            items[o.key] = Object.assign({}, items[o.key] || {}, { u: stamp(o.r) }); delete items[o.key].d;
            up++; tick(`上传${NAMES[o.store]} · ${nameOf(o.store, o.r)}`);
          } else if (o.kind === 'blob') {
            const blob = await DB.getBlob(o.r.id);
            if (!blob) return; // 这台设备只同步过文字，原文件在另一台设备上，等它传
            await req('PUT', `tingkeben/blob/${o.r.id}`, { body: blob, headers: { 'content-type': o.r.type || 'application/octet-stream' } });
            // 并行时「上传课件」这条可能还没跑完，索引条目要自己兜底
            items[o.key] = Object.assign({ u: stamp(o.r) }, items[o.key] || {}, { b: true }, o.r.blobAt ? { bAt: o.r.blobAt } : {});
            tick(`上传课件原文件 · ${o.r.name}`, o.bytes);
          } else if (o.kind === 'down') {
            const r = await getJSON(`tingkeben/db/${o.key}.json`);
            if (!r) {
              // 索引里有、云端文件却没有（以前上传一半失败留下的）：以前每次都去下载、永远「没同步」。
              // 本机有这条就重新传上去；本机也没有就把这条索引作废
              if (o.loc) {
                o.loc.updatedAt = o.rm.u;   // 和索引对齐，两边一致后就不会再来回
                await putJSON(`tingkeben/db/${o.key}.json`, pack(o.store, o.loc));
                await DB.put(o.store, o.loc, { fromSync: true });
                items[o.key] = Object.assign({}, o.rm, { u: o.rm.u });
                see(o.key, o.rm.u);
                up++;
              } else items[o.key] = { u: o.rm.u, d: 1 };
              tick(`修复云端索引 · ${nameOf(o.store, o.loc)}`);
              return;
            }
            // 索引的时间比文件里记的新（两台设备同时传时会出现）：按索引的时间记下，不然下次又要下载
            if (o.rm && o.rm.u > stamp(r)) r.updatedAt = o.rm.u;
            // 另一台设备换了原文件（比如 PPT 转成了 PDF）：本机旧的那份删掉，打开时再从云端拿新的
            const swapped = o.store === 'files' && o.loc && r.hasBlob && (r.blobAt || 0) !== (o.loc.blobAt || 0);
            if (swapped) await DB.delBlob(o.loc.id).catch(() => {});
            // 老数据（v1）的原文件还挂在 files 记录的 blob 字段上、没搬进 blobs 表：下面整条换成云端那份
            // （云端那份不带 blob）原文件就跟着没了，所以先存进 blobs 表。存失败就抛错，这条先不换，下次再来。
            // 云端换过原文件的（上一行已经删了本机旧的）不用留；blobs 表里已经有了（后台搬过了）也别拿旧的去盖
            if (o.store === 'files' && o.loc && o.loc.blob && !swapped) {
              const cur = await DB.get('files', o.loc.id);   // 读最新的：后台可能刚搬完
              if (cur && cur.blob) {
                if (!(await DB.blobIds()).has(cur.id)) await DB.putBlob(cur.id, cur.blob);
                r.hasBlob = true;   // 和 db.js 迁移时一样标上；这样下次同步还会把它补传到云端
              }
            }
            // 课程：采用云端这份之前，先把本机的生词合并进去（不存冲突副本）。合并后和云端不一样了，
            // 就记成刚改过，下一轮会把合并结果传上去，另一台设备也能拿到
            if (o.store === 'courses' && o.loc) {
              const mine = (await DB.get('courses', o.loc.id)) || o.loc;   // 读最新的：同步这几秒里可能又背了词
              if (mergeCourseWords(r, mine)) { r.updatedAt = Date.now(); dirtyAt = Date.now(); }
            }
            {
              // 两边都动过同一条：先把本机这份另存为冲突副本，再采用云端的
              // （本机这份正好是这台设备上一轮自己同步的版本 = 之后没改过，就不算冲突）
              if (o.loc && lastSync && stamp(o.loc) > lastSync && stamp(r) > lastSync && seen[o.key] !== stamp(o.loc)) {
                try {
                  const dup = conflictCopy(o.store, o.loc, r);
                  if (dup) { await DB.put(o.store, dup); up++; }
                } catch (e) { /* 副本没存下来不影响主流程 */ }
              }
              await DB.put(o.store, r, { fromSync: true }); see(o.key, stamp(r)); down++;
            }
            tick(`下载${NAMES[o.store]} · ${nameOf(o.store, r)}`);
          } else if (o.kind === 'delLocal') {
            await DB.del(o.store, o.id, { fromSync: true }); if (o.store === 'sessions') await DB.delByIndex('audio', 'sessionId', o.id); del++;
            tick(`删除${NAMES[o.store]}（另一台设备删的）`);
          } else if (o.kind === 'delRemote') {
            // 不再吞错误：删不掉的墓碑要留着，否则下次会「删掉的笔记又回来了」
            if (o.rm) {
              await req('DELETE', `tingkeben/db/${o.key}.json`);
              if (o.rm.b) await req('DELETE', `tingkeben/blob/${o.key.split('/')[1]}`).catch(() => {});
            }
            items[o.key] = { u: o.t, d: 1 };
            del++;
            tick('删除云端的旧数据');
          }
        }

        // 检查点：每传完 20 件、或者隔了 30 秒，就把云端索引先写一次（同一时间只写一份，不和结尾那次抢）。
        // 以前索引只在整轮全部做完才写：第一次上传几百份课件，中途关掉或切后台，下次又从头全部重传
        let ckN = 0, ckAt = Date.now(), ckBusy = null;
        const checkpoint = () => {
          if (ckBusy || !ckN || (ckN < 20 && Date.now() - ckAt < 30000)) return;
          ckN = 0; ckAt = Date.now();
          ckBusy = (async () => {
            try {
              // 记录本身还没传完的（并行时原文件可能先传完）先不写进索引：不然中途被打断，另一台设备会以为这条已经在云端、却下载不到
              const snap = Object.assign({}, items), mine = Object.assign({}, mineUp);
              for (const o of ops) if (o.kind === 'up' && !o.done) { if (o.rm) snap[o.key] = o.rm; else delete snap[o.key]; }
              await putJSON('tingkeben/index.json', Object.assign({}, remote, { items: await mergeIndex(snap), at: Date.now() }));
              try { localStorage.setItem('tingkeben.syncCkpt', JSON.stringify(Object.assign(ckpt, mine))); } catch (e) {}
            }
            catch (e) { /* 检查点没写成不要紧，结尾还会写 */ }
            finally { ckBusy = null; }
          })();
        };
        const LIMIT = 6;
        const queue = ops.slice();
        let qi = 0;
        await Promise.all(Array.from({ length: Math.min(LIMIT, queue.length) }, async () => {
          while (qi < queue.length) {
            const o = queue[qi++];
            try { await doOp(o); if (o.kind !== 'down' && o.kind !== 'delLocal') ckN++; checkpoint(); }
            catch (e) {
              // 冲突副本还没存成就失败了：记下云端那个版本，下一轮继续按冲突处理，不能让它被直接覆盖
              if (o.kind === 'up' && o.conflict && !o.copied) carryNext[o.key] = o.rm.u;
              failed.push({ kind: o.kind, key: o.key, name: nameOf(o.store, o.r || o.loc), msg: (e && e.message) || String(e) });
              tick('跳过 ' + (nameOf(o.store, o.r || o.loc) || o.key), 0);
            }
          }
        }));

        // 只清掉本轮开始时就有、而且已经处理完的墓碑；失败的下次接着删。
        // 一定要重新读当前的墓碑再删：同步这几秒里用户新删的东西也写进了墓碑，
        // 以前整份覆盖会把它们抹掉，下次同步又从云端下回来（「删了又回来」）。
        // 同一条在同步期间又删了一次（时间变了）也留着，下次按新时间再处理
        const failedDel = new Set(failed.filter(f => f.kind === 'delRemote').map(f => f.key));
        const tbNow = tombs();
        for (const [k, t] of Object.entries(tb)) if (!failedDel.has(k) && tbNow[k] === t) delete tbNow[k];
        try { localStorage.setItem(TOMB, JSON.stringify(tbNow)); } catch (e) {}

        // 写索引前重新读一次云端再合并：两台设备同时同步时不互相覆盖
        let nextItems = items;
        if (ckBusy) await ckBusy;   // 等还在写的检查点写完，再写最后这一次
        if (ops.length) {
          nextItems = await mergeIndex(items);
          for (const [k, v] of Object.entries(nextItems)) if (v.d && Date.now() - (v.u || 0) > TOMB_TTL) delete nextItems[k];
          remote.items = nextItems; remote.at = Date.now();
          try { await putJSON('tingkeben/index.json', remote); }
          catch (e) { await new Promise(r => setTimeout(r, 800)); await putJSON('tingkeben/index.json', remote); }
        }
        remoteItems = nextItems;
        try { localStorage.setItem(LAST, String(t0)); localStorage.setItem(SEEN, JSON.stringify(seenNext)); localStorage.setItem(CARRY, JSON.stringify(carryNext)); localStorage.removeItem('tingkeben.syncCkpt'); } catch (e) {}
        retryN = 0; lastResult = { up, down, del, failed: failed.length, failedList: failed.slice(0, 20).map(f => `${f.name || f.key}：${f.msg}`), at: Date.now() };
        if (failed.length) {
          // 大部分都成功了，只是几条没过去：不当作整体失败，只排队重试那几条
          lastErr = `${failed.length} 条没同步成功（${failed[0].msg}），会自动重试`;
          if (!silent) toast(`同步完成：成功 ${up + down + del} 条，${failed.length} 条失败，稍后自动重试`, 6000);
          schedule(20000);
        } else {
          lastErr = '';
          if (!silent) toast(ops.length ? `同步完成：上传 ${up}、下载 ${down}${del ? '、删除 ' + del : ''}` : '已经是最新，不用同步');
        }
        // 刷新界面只是「顺手做的事」，它出错了不能算同步失败
        if (down || del) {
          try {
            await loadCourses();
            const h = location.hash.slice(1);
            if (!h.startsWith('desk-') && !State.live && !/~board/.test(h)) route();
          } catch (e) { console.warn('[sync] 界面刷新失败，不影响数据', e); }
        }
        return { up, down, del, failed: failed.length };
      } catch (e) {
        lastErr = e.message;
        if (!silent && !/登录过期/.test(e.message)) toast(e.message, 7000);   // 登录过期的提示在收到 401 的地方已经弹过了，不重复弹
        // 出错自动重试：30 秒、1 分钟、2 分钟、5 分钟…
        if (auto() && !/登录过期/.test(e.message)) { const wait = [30, 60, 120, 300, 600][Math.min(retryN++, 4)] * 1000; clearTimeout(timer); nextAt = Date.now() + wait; timer = setTimeout(() => { nextAt = 0; syncNow({ silent: true, auto: true }); }, wait); }
        throw e;
      } finally {
        running = null; prog = null;
        // 只在真有上传下载、首次、或出错时重数「还有几条没同步」：两边都没变的空轮不用再把四张表读一遍。
        // 出错也要数：schedule() 指望同步结束时来数，同步失败了不数，侧栏会一直显示「都同步了」
        if (nOps || !hadItems || lastErr) recount();
        emit();
        // 同步这几秒里本机又改了东西（db.js 每次存盘都会调 schedule() 记下 dirtyAt）：再排一轮把它传上去
        if (!lastErr && dirtyAt > t0) schedule(3000);
      }
    })();
    return running.catch(() => null);
  }

  /* 课件原文件：本机没有就从 R2 拿（iPad 打开课件时才下载） */
  const fetching = new Map();
  async function ensureBlob(f) {
    if (await DB.getBlob(f.id)) return f;
    if (!f.hasBlob || !ready()) return f;
    if (!fetching.has(f.id)) fetching.set(f.id, (async () => {
      toast('正在从云端下载 ' + f.name + ' …');
      const r = await req('GET', `tingkeben/blob/${f.id}`);
      const blob = await r.blob();
      await DB.putBlob(f.id, new Blob([blob], { type: f.type || blob.type }));
      return f;
    })().finally(() => fetching.delete(f.id)));
    return fetching.get(f.id);
  }
  async function downloadAll(onProgress) {
    const have = await DB.blobIds();
    const files = (await DB.all('files')).filter(f => f.hasBlob && !have.has(f.id));
    let i = 0;
    for (const f of files) { onProgress && onProgress(`${++i} / ${files.length} · ${f.name}`); await ensureBlob(f); }
    return files.length;
  }
  async function test() {
    await req('PUT', 'tingkeben/.ping', { body: String(Date.now()), headers: { 'content-type': 'text/plain' } });
    await req('GET', 'tingkeben/.ping');
    return true;
  }

  /* 两台设备之间搬设置（API key 等），通过剪贴板 / 隔空投送 */
  const MOVE_KEYS = ['geminiKey', 'deepseekKey', 'groqKey', 'cerebrasKey', 'mistralKey', 'r2Account', 'r2KeyId', 'r2Secret', 'r2Bucket', 'deepseekModel', 'groqModel', 'groqModel2', 'liveLanguage', 'translatePace', 'draftMode'];
  function exportSettings() { const s = Settings.load(); const o = {}; MOVE_KEYS.forEach(k => { if (s[k]) o[k] = s[k]; }); return 'TKB1:' + btoa(unescape(encodeURIComponent(JSON.stringify(o)))); }
  function importSettings(code) {
    const t = String(code).trim().replace(/^TKB1:/, '');
    const o = JSON.parse(decodeURIComponent(escape(atob(t))));
    const patch = {}; MOVE_KEYS.forEach(k => { if (o[k]) patch[k] = o[k]; });
    Settings.save(patch); return Object.keys(patch).length;
  }

  /* ---------- 听课本云服务：密码登录 + 云端保管 API key ---------- */
  const VAULT_KEYS = ['geminiKey', 'deepseekKey', 'groqKey', 'cerebrasKey', 'mistralKey', 'deepseekModel', 'groqModel', 'groqModel2', 'liveLanguage', 'liveMode', 'translatePace', 'draftMode', 'translateProvider', 'poolFallback', 'maxWaitSec', 'dsPriceIn', 'dsPriceHit', 'dsPriceOut'];
  /* 账号：云服务的主人只用密码；朋友用邀请码注册自己的用户名和密码，数据各存各的 */
  const login = (url, password, name) => enter(url, '/login', { password, name: String(name || '').trim().toLowerCase() });
  const register = (url, invite, name, password) => enter(url, '/register', { invite: String(invite || '').trim(), name: String(name || '').trim().toLowerCase(), password });
  async function enter(url, path, payload) {
    url = String(url || '').trim().replace(/\/+$/, '');
    if (!/^https:\/\//.test(url) && !/^http:\/\/localhost/.test(url)) throw new Error('云服务网址要以 https:// 开头');
    let r;
    try { r = await fetch(url + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); }
    catch (e) { throw new Error('连不上这个网址。检查网络，或者网址有没有抄错。'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(path === '/register' && r.status === 404 ? '这个云服务还是旧版，不支持邀请码注册（要先升级 Worker）' : j.error || ('登录失败 ' + r.status));
    // 换了账号：把上一个账号的同步进度清掉，不然会以为「云端都有了」而漏传
    const old = Settings.load();
    if (old.cloudUrl && (old.cloudUrl !== url || (old.cloudUser || '') !== (j.name || ''))) { localStorage.removeItem(LAST); remoteItems = null; }   // 上一个账号的云端索引也不能拿来数
    Settings.save({ cloudUrl: url, cloudToken: j.token, cloudUser: j.name || '', cloudRole: j.role || '' });
    try { localStorage.removeItem(EXPIRED); } catch (e) {} if (/登录过期/.test(lastErr)) lastErr = '';   // 重新登录成功：「登录过期」的记号清掉
    // 云端有保管的 key 就拿下来；没有就把本机的存上去
    const v = await getJSON('tingkeben/vault.json');
    if (v && v.settings) { const patch = {}; VAULT_KEYS.forEach(k => { if (v.settings[k] !== undefined && v.settings[k] !== '') patch[k] = v.settings[k]; }); vaultMute = true; Settings.save(patch); vaultMute = false; }
    else await pushVault();
    emit(); started = false; start(); syncNow({ silent: true });
    return { pulled: !!(v && v.settings) };
  }
  /* 云服务的其他接口：/me（用量）、/password、/admin/…（主人发邀请码、管账号） */
  async function api(path, method = 'GET', body) {
    const c = cloud(); if (!c) throw new Error('还没登录云服务');
    let r;
    try { r = await fetch(c.url + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + c.token }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, cache: 'no-store' }); }   // no-store：用量、账号这些也要最新的
    catch (e) { throw new Error('连不上听课本云服务，检查网络。'); }
    const j = await r.json().catch(() => ({}));
    if (r.status === 404) throw new Error('这个云服务还是旧版，没有这个功能（按「云服务说明」升级 Worker 就有了）');
    if (!r.ok) throw new Error(j.error || ('云服务出错 ' + r.status));
    return j;
  }
  const account = () => { const s = Settings.load(); return { user: s.cloudUser || '', role: s.cloudRole || '', url: s.cloudUrl || '' }; };
  async function me(fresh) { const j = await api('/me' + (fresh ? '?fresh=1' : '')); if (j.role && j.role !== Settings.load().cloudRole) Settings.save({ cloudRole: j.role, cloudUser: j.name || '' }); return j; }
  async function changePassword(old, password) { const j = await api('/password', 'POST', { old, password }); Settings.save({ cloudToken: j.token }); return true; }
  function logout(clearKeys) {
    const patch = { cloudToken: '', cloudRole: '' };
    if (clearKeys) VAULT_KEYS.forEach(k => { if (/Key$/.test(k)) patch[k] = ''; });
    try { localStorage.removeItem(EXPIRED); } catch (e) {} if (/登录过期/.test(lastErr)) lastErr = '';   // 自己点的退出，不算「过期」
    Settings.save(patch); started = false; remoteItems = null; emit();   // 退出后云端索引作废，下次登录（可能换了账号）重新拿
  }
  let vaultMute = false, vaultTimer = null;
  async function pushVault() {
    if (!cloud()) return;
    const s = Settings.load(), o = {}; VAULT_KEYS.forEach(k => { if (s[k] !== undefined) o[k] = s[k]; });
    await putJSON('tingkeben/vault.json', { at: Date.now(), settings: o });
  }
  // 设置里改了 key → 过几秒自动存到云端，别的设备下次登录 / 同步时拿到
  function onSettings(patch) {
    if (vaultMute || !cloud() || !Object.keys(patch || {}).some(k => VAULT_KEYS.includes(k))) return;
    clearTimeout(vaultTimer); vaultTimer = setTimeout(() => pushVault().catch(() => {}), 3000);
  }
  async function pullVault() {
    if (!cloud()) return;
    const v = await getJSON('tingkeben/vault.json');
    if (!v || !v.settings) return;
    const s = Settings.load(), patch = {};
    VAULT_KEYS.forEach(k => { if (v.settings[k] !== undefined && v.settings[k] !== '' && v.settings[k] !== s[k]) patch[k] = v.settings[k]; });
    if (Object.keys(patch).length) { vaultMute = true; Settings.save(patch); vaultMute = false; }
  }

  // 自动同步：打开时一次；看得见时每 30 秒一次；改了东西 2 秒后；切到后台时推一次；断网恢复后马上补
  let started = false;
  function start() {
    recount();
    if (!ready() || started) return;
    started = true;
    const go = () => auto() && syncNow({ silent: true, auto: true });
    setTimeout(go, 1500);
    // 录音时不跑这个 30 秒的轮询：录音期间靠存盘触发的 schedule()（最多一分钟一次），停止录音后会补一次
    setInterval(() => { if (document.visibilityState === 'visible' && !running && !(typeof State !== 'undefined' && State.live)) go(); }, 30000);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') go(); else schedule(2000); });
    window.addEventListener('online', () => { lastErr = ''; schedule(1000); });
    window.addEventListener('offline', () => { lastErr = '没有网络，联网后会自动同步'; emit(); });
  }

  const CORS = (origin) => JSON.stringify([{ AllowedOrigins: [origin, 'https://yuenkit122.github.io', 'http://localhost:8765'].filter((v, i, a) => a.indexOf(v) === i), AllowedMethods: ['GET', 'PUT', 'DELETE', 'HEAD'], AllowedHeaders: ['*'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 3600 }], null, 2);

  return { auto, setAuto, recount, peek, login, register, api, account, me, changePassword, logout, onSettings, pushVault, mode, syncNow, schedule, tomb, ready, status, listeners, ensureBlob, downloadAll, test, exportSettings, importSettings, start, CORS, signed, STORES };
})();
