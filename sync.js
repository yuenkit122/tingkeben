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
      try { r = await fetch(c.url + '/r2/' + key.split('/').map(encodeURIComponent).join('/'), { method, headers, body: opts.body == null ? undefined : opts.body, signal }); }
      catch (e) { if (e && e.name === 'AbortError') throw e; throw new Error('连不上听课本云服务，检查网络。'); }
      if (r.status === 404 && opts.allow404) return null;
      if (r.status === 401) {
        if (cloud()?.token === c.token && cloud()?.url === c.url) Settings.save({ cloudToken: '' });
        emit(); throw new Error('云端登录过期了，到「设置 → 云同步」重新输入密码');
      }
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error('云服务出错：' + (j.error || r.status)); }
      return r;
    }
    const s = await signed(method, key, opts);
    let r;
    try { r = await fetch(s.url, { method, headers: s.headers, body: opts.body == null ? undefined : opts.body, signal }); }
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
     只对 课程/笔记/录音转写 做；课件是从 Moodle 重新导入的，复制一份反而添乱。 */
  const CONFLICT_OK = ['courses', 'notes', 'sessions'];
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
    // 重读失败时保留云端现状，不能用旧快照覆盖另一台刚提交的索引。
    const fresh = await getJSON('tingkeben/index.json');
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
  let dirtyAt = 0, revision = 0, clean = null, countRun = 0;
  let accountRevision = 0, activeRevision = 0;
  const sameAccount = () => accountRevision === activeRevision;
  const summaries = new Map(); // 只缓存侧栏统计的编号、时间和字节数，不保留课件正文或转写
  const invalidate = store => {
    revision++;
    clean = null;
    if (store) summaries.delete(store); else summaries.clear();
  };
  // 包含事务提交、其他标签页改动，以及不支持跨页通知的浏览器回到前台。
  DB.onChange(invalidate);
  const online = () => navigator.onLine !== false;
  const liveNow = () => typeof State !== 'undefined' && State.live;
  // 课后「翻译成中文」正在跑（app.js 的 SessionTr；它比这个文件晚加载，所以用到时才取）
  const trBusy = () => { try { return typeof SessionTr !== 'undefined' && !!SessionTr.busy(); } catch (e) { return false; } };
  function cancelScheduled() {
    clearTimeout(timer); timer = null; nextAt = 0;
    clearTimeout(pollTimer); pollTimer = null;
  }
  const listeners = new Set();
  const AUTO = 'tingkeben.autoSync';
  const auto = () => localStorage.getItem(AUTO) !== '0';
  function setAuto(on) {
    try { localStorage.setItem(AUTO, on ? '1' : '0'); } catch (e) {}
    cancelScheduled();
    if (on) { invalidate(); schedule(1000); }
    emit();
  }
  const status = () => ({ ready: ready(), mode: mode(), running: !!running, at: Number(localStorage.getItem(LAST) || 0), err: lastErr, auto: auto(), nextAt, pending, counts, prog, lastResult, online: navigator.onLine !== false });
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
  async function summary(store) {
    const hit = summaries.get(store);
    if (hit && Date.now() - hit.at < 120000) return hit.rows;
    const rev = revision;
    const rows = (await DB.all(store)).map(r => ({
      id: r.id, updatedAt: stamp(r), hasBlob: r.hasBlob, size: r.size, bytes: recBytes(store, r),
    }));
    if (revision === rev) summaries.set(store, { rows, at: Date.now() });
    return rows;
  }
  function recount(immediate = false) {
    if (!ready()) return;   // 没登录云服务时这些数字没人看，不用把四张表读一遍
    const live = liveNow();
    // 录音时每一两秒就存一句：已经排上的那次数数不往后推，不然一直讲就一直数不成，侧栏一直说「都同步了」
    if (live && countTimer && !immediate) return;
    clearTimeout(countTimer);
    countTimer = setTimeout(async () => {
      countTimer = null;
      if (!ready()) return;
      const run = ++countRun;
      const last = Number(localStorage.getItem(LAST) || 0), tb = tombs(), items = remoteItems;
      const by = {}, sum = { total: 0, synced: 0, up: 0, down: 0, del: 0, blobs: 0, blobsLocal: 0, blobsCloud: 0, bytes: 0, blobBytes: 0, upBytes: 0, downBytes: 0 };
      const haveBlobs = await DB.blobIds();
      for (const st of STORES) {
        const locals = await summary(st), ids = new Set(locals.map(r => r.id));
        const c = { total: 0, synced: 0, up: 0, down: 0, bytes: 0 };
        for (const r of locals) {
          const rm = items && items[st + '/' + r.id];
          const needUp = items ? (!rm || rm.u < stamp(r)) : stamp(r) > last;
          const needDown = !!(items && rm && !rm.d && rm.u > stamp(r));
          c.total++; if (needUp) c.up++; else if (needDown) c.down++; else c.synced++;
          const own = r.bytes, blob = st === 'files' && r.hasBlob ? (r.size || 0) : 0, here = st === 'files' && haveBlobs.has(r.id);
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
      if (run !== countRun || !ready()) return;
      counts = { by, ...sum, exact: !!items };
      pending = sum.up + sum.del;
      emit();
    }, live && !immediate ? (pending ? 60000 : 8000) : 250); // 录音中首次提示仍在 8 秒内，已有待同步提示时按分钟更新大小
  }
  // 打开同步面板时看一眼云端索引（只读一个小文件），「要下载几条」才准
  async function peek() {
    if (!ready() || running) return;
    summaries.clear(); // 用户主动展开详情，立即重新计数
    if (online()) {
      try { const r = await getJSON('tingkeben/index.json'); remoteItems = (r && r.items) || {}; } catch (e) {}
    }
    recount(true);
  }

  // 不带参数 = 本机数据真的改了（db.js 的 DB.put、tomb()、导入备份）；带毫秒数的是「过一会儿同步一下」，不算改动
  function schedule(ms) {
    if (ms === undefined) { dirtyAt = Date.now(); clean = null; }
    if (!ready()) return;
    ms = ms || 2000;
    // 马上就要同步的，「还有几条没同步」交给同步结束时去数；不会马上同步（没开自动 / 断网）才现在数。
    // 但眼下数出来是「全部已同步」时要马上数一次，不然侧栏在这一轮同步前（录音时最长一分钟）一直说都同步了
    if (!auto() || !online() || !pending) recount();
    if (!auto() || !online()) return;
    // 录音时每句都会存一次转写：最多一分钟同步一次。已经排上、一分钟内就到的那一轮不往后推（不然一直讲就一直同步不了）；
    // 排得更晚的（比如断网后出错重试退避到 5、10 分钟）拉回到一分钟后
    // 课后「翻译成中文」也一样：每翻完一批（6 句）存一次。不限的话一节长课要把整条录音重新上传几百遍，很费流量和电；
    // 翻完 / 停下时那边会再叫一次 schedule(2000)，最后的结果两秒内就传上去
    if (liveNow() || trBusy()) {
      clearTimeout(pollTimer); pollTimer = null;
      ms = Math.max(ms, 60000);
      if (timer && nextAt && nextAt <= Date.now() + ms) return;
    }
    clearTimeout(timer); nextAt = Date.now() + ms; emit();
    timer = setTimeout(runScheduled, ms);
  }

  const size = v => v == null ? 0 : v instanceof Blob ? v.size : typeof v === 'string' ? v.length : 0;

  async function syncNow({ silent = false, onProgress, auto: isAuto = false } = {}) {
    if (!ready()) { if (!silent) toast('先在「设置 → 云同步」登录'); return; }
    if (running) {
      if (!isAuto) invalidate();
      if (sameAccount()) return running.catch(() => null);
      // 退出后立刻重新登录：等待旧轮结束，新账号的首次核对不能被旧请求吃掉。
      const target = accountRevision;
      await running.catch(() => null);
      if (target === accountRevision && ready()) return syncNow({ silent, onProgress, auto: isAuto });
      return;
    }
    if (navigator.onLine === false) { lastErr = '没有网络，联网后会自动同步'; emit(); return; }
    cancelScheduled();
    if (!isAuto) invalidate(); // 手动同步始终完整检查
    activeRevision = accountRevision;
    const checkAccount = () => { if (!sameAccount()) throw new Error('云同步账号已切换'); };
    running = (async () => {
      const t0 = Date.now(), rev = revision;
      const hadItems = !!remoteItems;   // 这次打开后还没拿到过云端索引 = 首次，结束时要数一遍
      let nOps = 0;                      // 本轮真要做的事（上传 / 下载 / 删除）有几件
      const lastSync = Number(localStorage.getItem(LAST) || 0);
      prog = { done: 0, total: 0, label: '检查云端…', bytesDone: 0, bytesTotal: 0 }; emit();
      const tick = (label, bytes = 0) => { prog.done++; prog.label = label; prog.bytesDone += bytes; onProgress && onProgress(`${prog.done} / ${prog.total} · ${label}`); emit(); };
      try {
        if (cloud()) await pullVault().catch(() => {});
        checkAccount();
        const remote = (await getJSON('tingkeben/index.json')) || { v: 1, items: {} };
        checkAccount();
        const items = remote.items || {};
        const tb = tombs();
        const haveBlobs = await DB.blobIds();
        // 云端索引仍每次都取。仅在上次完整核对一致、两端都没变化时跳过正文扫描。
        // 本机原文件和删除记录独立存储，也需逐次核对；最长两分钟强制全量复查。
        if (isAuto && clean && !lastErr && t0 >= clean.at && t0 - clean.at < 120000 &&
            !Object.keys(tb).length && clean.blobs.size === haveBlobs.size &&
            [...haveBlobs].every(id => clean.blobs.has(id)) && clean.index === JSON.stringify(items)) {
          return { up: 0, down: 0, del: 0, failed: 0 };
        }
        clean = null;
        // 首次同步（或换了账号）时旧记录不可信，当成空的
        let seen = {}; if (lastSync) { try { seen = JSON.parse(localStorage.getItem(SEEN) || '{}') || {}; } catch (e) {} }
        const seenNext = {}, see = (k, u) => { if (u > t0) seenNext[k] = u; };
        let carry = {}; try { carry = JSON.parse(localStorage.getItem(CARRY) || '{}') || {}; } catch (e) {}
        const carryNext = {};

        // ① 先列出要做的事，才知道总共多少、进度条才准
        const ops = [];
        for (const store of STORES) {
          const locals = await DB.all(store);
          const byId = new Map(locals.map(r => [r.id, r]));
          for (const r of locals) {
            const key = store + '/' + r.id, rm = items[key];
            // 原文件上次没传上去（超时等）：文字没变也要补传，以前会被一起跳过、永远传不上去
            // 原文件换过（Moodle 上更新了 / PPT 转成了 PDF）：blobAt 变了也要重传
            const needBlob = store === 'files' && r.hasBlob && haveBlobs.has(r.id) && (!(rm && rm.b) || (r.blobAt && rm.bAt !== r.blobAt));
            // 远端更新或删除时只下载 / 删除。旧原文件不能和新版元数据同时反向上传。
            if (rm && rm.u >= stamp(r)) {
              if (rm.u === stamp(r) && !rm.d && needBlob && (!rm.bAt || rm.bAt < r.blobAt)) ops.push({ kind: 'blob', store, key, r, bytes: r.size || 0 });
              continue;
            }
            // 本机较新、但云端在上次同步之后也被另一台设备改过（首次同步时只要两边都有就算）：
            // 直接传会把那边的改动无声覆盖掉，所以标上 conflict，上传前先把云端那份存成冲突副本。
            // 云端是删除标记就没什么可存的；seen 里记着的是这台设备自己上一轮的版本，不算冲突。
            // carry：上一轮该存副本没存成、云端还是那个版本的，照样算冲突（见 CARRY 的说明）。
            // 已知漏判：拿「云端时间 > 本机上次同步开始时间」判断有个窗口——另一台设备在本机上一轮开始前改了、
            // 却在本机读完索引之后才写进索引；或者两台设备时钟差得多。这种情况仍会直接覆盖、不留副本。
            // 要彻底解决得按每条记住「本机上次确认过的云端版本」，改动大，先不做
            const conflict = CONFLICT_OK.includes(store) && !!rm && !rm.d && ((rm.u > lastSync && stamp(r) > lastSync && seen[key] !== rm.u) || carry[key] === rm.u);
            // 同一份课件先传文字再传原文件，避免文字上传失败却标记为已同步。
            ops.push({ kind: 'up', store, key, r, rm, conflict, needBlob, bytes: needBlob ? r.size || 0 : 0 });
          }
          for (const [key, rm] of Object.entries(items)) {
            if (!key.startsWith(store + '/')) continue;
            const id = key.slice(store.length + 1), loc = byId.get(id);
            if (rm.d) { if (loc && rm.u >= stamp(loc)) ops.push({ kind: 'delLocal', store, key, id, loc }); continue; }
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
        let up = 0, down = 0, del = 0, indexChanged = false;
        const failed = [];

        const removedSessions = new Set();
        // 网络请求可能比用户打字、删除或开始录音慢，落盘前重新核对。冲突交给下一轮处理。
        function checkLocal(o, cur) {
          checkAccount();
          const live = liveNow();
          if (live && cur && ((o.store === 'sessions' && live.record?.id === cur.id) ||
              (o.store === 'notes' && live.noteId === cur.id) ||
              (o.store === 'courses' && live.course?.id === cur.id))) throw new Error('正在录音，稍后再同步');
          if (tombs()[o.key] !== tb[o.key] || !!cur !== !!o.loc || (cur && stamp(cur) !== stamp(o.loc))) {
            throw new Error('本机内容刚有变化，已保留本机改动');
          }
        }
        async function applyDownload(o, r) {
          if (!r.id || o.key !== o.store + '/' + r.id) throw new Error('云端记录编号不一致');
          if (!o.loc) {
            checkLocal(o, await DB.get(o.store, r.id));
            return DB.put(o.store, r, { fromSync: true });
          }
          let sound = false;   // 这段录音的声音在不在这台设备上
          if (o.store === 'sessions' && (r.hasAudio || o.loc.hasAudio)) try { sound = await DB.count('audio', 'sessionId', r.id) > 0; } catch (e) { sound = true; }
          const saved = await DB.patch(o.store, r.id, cur => {
            checkLocal(o, cur);
            // 2.8.0 起录音记录上多了课后速览（brief）和问这段录音的聊天记录（chat）。还在用旧版（2.7.x）的设备不认识这两栏：
            // 它手上是旧的就改了这段录音（改名、标重点）再传上来时，云端那份压根没有这两栏，整条换掉就把本机花钱整理的速览和聊天无声弄没了。
            // 所以：云端这份「没有这一栏」而本机有，就留本机的。清空聊天存的是空数组（不是没有这一栏），照常同步过来。
            // 保住的内容只在本机，要等本机下次改这段录音才会再传上云。
            const keep = {}, holes = cur.audioHoles;
            // 录音的缺口（audioHoles）、没收到声音的时段（micLost）、这节课的速度（perf）也一样：旧版设备不认识。
            // 缺口（audioHoles）说的是存在本机的声音：声音在这台设备上，就只信本机的（弄丢了，回放时后面的声音会整段提前；
            // 补存成功、本机已经划掉的，也不能被别处的旧记录带回来）。声音不在这台设备上，就照云端的来，不留旧的
            if (o.store === 'sessions') for (const k of ['brief', 'chat', 'micLost', 'perf']) if (cur[k] !== undefined && r[k] === undefined) keep[k] = cur[k];
            for (const k of Object.keys(cur)) delete cur[k];
            Object.assign(cur, r, keep);
            if (sound) { if (holes === undefined) delete cur.audioHoles; else cur.audioHoles = holes; }
          }, { fromSync: true });
          if (!saved) throw new Error('本机已删除，跳过下载');
        }
        async function doOp(o) {
          if (o.kind === 'up') {
            if (o.conflict) {
              // 先把另一台设备的那份拿下来存成冲突副本（和下载时的副本同一套写法），再覆盖云端。
              // 下载或存副本失败就直接抛错：这条这次不传（记进 failed，下次重试），不能白白把那边的改动盖掉
              const cur = await getJSON(`tingkeben/db/${o.key}.json`);
              checkAccount();
              if (cur) { const dup = conflictCopy(o.store, cur, o.r); if (dup) await DB.put(o.store, dup); }
              o.copied = true; // 副本已存（或云端那份不用存）：之后上传再失败，下一轮也不用再带着冲突标记
              see(o.key, o.rm.u); // 副本已经存了；就算下面上传失败，下一轮也别为同一个版本再存一份
            }
            checkAccount();
            await putJSON(`tingkeben/db/${o.key}.json`, pack(o.store, o.r));
            see(o.key, stamp(o.r));
            // 保留之前传成功的原文件版本，等新版上传成功后再更新。
            items[o.key] = Object.assign({}, items[o.key] || {}, { u: stamp(o.r) }); delete items[o.key].d;
            indexChanged = true;
            up++;
            if (!o.needBlob) { tick(`上传${NAMES[o.store]} · ${nameOf(o.store, o.r)}`); return; }
          }
          if (o.kind === 'blob' || o.needBlob) {
            const blob = await DB.getBlob(o.r.id);
            const cur = await DB.get('files', o.r.id);
            checkAccount();
            if (!blob || !cur || (cur.blobAt || 0) !== (o.r.blobAt || 0)) throw new Error('课件刚有变化，稍后再上传');
            await req('PUT', `tingkeben/blob/${o.r.id}`, { body: blob, headers: { 'content-type': o.r.type || 'application/octet-stream' } });
            items[o.key].b = true;
            if (o.r.blobAt) items[o.key].bAt = o.r.blobAt;
            else delete items[o.key].bAt;
            indexChanged = true;
            tick(`上传课件原文件 · ${o.r.name}`, o.bytes);
          } else if (o.kind === 'down') {
            const r = await getJSON(`tingkeben/db/${o.key}.json`);
            checkAccount();
            if (!r) {
              // 索引里有、云端文件却没有（以前上传一半失败留下的）：以前每次都去下载、永远「没同步」。
              // 本机有这条就重新传上去；本机也没有就把这条索引作废
              if (o.loc) {
                checkLocal(o, await DB.get(o.store, o.loc.id));
                const repair = { ...o.loc, updatedAt: o.rm.u };
                await putJSON(`tingkeben/db/${o.key}.json`, pack(o.store, repair));
                await applyDownload(o, repair);
                items[o.key] = Object.assign({}, o.rm, { u: o.rm.u });
                see(o.key, o.rm.u);
                up++;
              } else { items[o.key] = { u: o.rm.u, d: 1 }; indexChanged = true; }
              tick(`修复云端索引 · ${nameOf(o.store, o.loc)}`);
              return;
            }
            // 索引的时间比文件里记的新（两台设备同时传时会出现）：按索引的时间记下，不然下次又要下载
            if (o.rm && o.rm.u > stamp(r)) r.updatedAt = o.rm.u;
            // 另一台设备换了原文件（比如 PPT 转成了 PDF）：本机旧的那份删掉，打开时再从云端拿新的
            const swapped = o.store === 'files' && o.loc && r.hasBlob && (r.blobAt || 0) !== (o.loc.blobAt || 0);
            // 新版本原文件尚未上传成功时保留本机可用的旧版本。
            if (swapped && (!o.rm.b || (o.rm.bAt || 0) !== (r.blobAt || 0))) throw new Error('新课件还在上传，暂时保留本机版本');
            // 老数据（v1）的原文件还挂在 files 记录的 blob 字段上、没搬进 blobs 表：下面整条换成云端那份
            // （云端那份不带 blob）原文件就跟着没了，所以先存进 blobs 表。存失败就抛错，这条先不换，下次再来。
            // 云端换过原文件的不用留；blobs 表里已经有了（后台搬过了）也别拿旧的去盖
            if (o.store === 'files' && o.loc && o.loc.blob && !swapped) {
              const cur = await DB.get('files', o.loc.id);   // 读最新的：后台可能刚搬完
              if (cur && cur.blob) {
                if (!(await DB.blobIds()).has(cur.id)) await DB.putBlob(cur.id, cur.blob);
                r.hasBlob = true;   // 和 db.js 迁移时一样标上；这样下次同步还会把它补传到云端
              }
            }
            {
              // 两边都动过同一条：先把本机这份另存为冲突副本，再采用云端的
              // （本机这份正好是这台设备上一轮自己同步的版本 = 之后没改过，就不算冲突）
              if (o.loc && ((stamp(o.loc) > lastSync && stamp(r) > lastSync && seen[o.key] !== stamp(o.loc)) || carry[o.key] === o.rm.u)) {
                const dup = conflictCopy(o.store, o.loc, r);
                if (dup) {
                  checkLocal(o, await DB.get(o.store, o.loc.id));
                  await DB.put(o.store, dup);
                }
              }
              await applyDownload(o, r);
              if (swapped) await DB.delBlob(o.loc.id);
              see(o.key, stamp(r)); down++;
            }
            tick(`下载${NAMES[o.store]} · ${nameOf(o.store, r)}`);
          } else if (o.kind === 'delLocal') {
            checkLocal(o, await DB.get(o.store, o.id));
            if (o.store === 'sessions') await DB.delByIndex('audio', 'sessionId', o.id);
            await DB.del(o.store, o.id, { fromSync: true });
            if (o.store === 'sessions') removedSessions.add(o.id);
            del++;
            tick(`删除${NAMES[o.store]}（另一台设备删的）`);
          } else if (o.kind === 'delRemote') {
            // 不再吞错误：删不掉的墓碑要留着，否则下次会「删掉的笔记又回来了」
            if (o.rm) {
              await req('DELETE', `tingkeben/db/${o.key}.json`);
              if (o.rm.b && sameAccount()) await req('DELETE', `tingkeben/blob/${o.key.split('/')[1]}`).catch(() => {});
            }
            items[o.key] = { u: o.t, d: 1 };
            indexChanged = true;
            del++;
            tick('删除云端的旧数据');
          }
        }

        const LIMIT = 6;
        const queue = ops.slice();
        let qi = 0;
        await Promise.all(Array.from({ length: Math.min(LIMIT, queue.length) }, async () => {
          while (qi < queue.length && sameAccount()) {
            const o = queue[qi++];
            try { await doOp(o); }
            catch (e) {
              // 冲突副本还没存成就失败了：记下云端那个版本，下一轮继续按冲突处理，不能让它被直接覆盖
              if (o.kind === 'up' && o.conflict && !o.copied) carryNext[o.key] = o.rm.u;
              if (o.kind === 'down' && o.loc && CONFLICT_OK.includes(o.store)) carryNext[o.key] = o.rm.u;
              failed.push({ kind: o.kind, key: o.key, name: nameOf(o.store, o.r || o.loc), msg: (e && e.message) || String(e) });
              tick('跳过 ' + (nameOf(o.store, o.r || o.loc) || o.key), 0);
            }
          }
        }));

        // 等本轮笔记也下载完再清理引用，保留云端时间，避免把清理当成一次本机编辑。
        checkAccount();
        await unlinkSessions(removedSessions, null, true);

        // 纯下载不必重读和重写索引。只有索引成功提交后才能清理本机删除记录；
        // 否则断网重试时，旧索引中的已删内容会被再次下载。
        let nextItems = items;
        if (indexChanged) {
          const commit = async () => {
            checkAccount();
            nextItems = await mergeIndex(items);
            checkAccount();
            for (const [k, v] of Object.entries(nextItems)) if (v.d && Date.now() - (v.u || 0) > TOMB_TTL) delete nextItems[k];
            await putJSON('tingkeben/index.json', { ...remote, items: nextItems, at: Date.now() });
          };
          try { await commit(); }
          catch (e) { checkAccount(); await new Promise(r => setTimeout(r, 800)); await commit(); }
        }

        // 只清掉本轮开始时就有、而且已经处理完的墓碑；失败的下次接着删。
        // 一定要重新读当前的墓碑再删：同步这几秒里用户新删的东西也写进了墓碑，
        // 以前整份覆盖会把它们抹掉，下次同步又从云端下回来（「删了又回来」）。
        // 同一条在同步期间又删了一次（时间变了）也留着，下次按新时间再处理
        checkAccount();
        const failedDel = new Set(failed.filter(f => f.kind === 'delRemote').map(f => f.key));
        const tbNow = tombs();
        for (const [k, t] of Object.entries(tb)) if (!failedDel.has(k) && tbNow[k] === t) delete tbNow[k];
        try { localStorage.setItem(TOMB, JSON.stringify(tbNow)); } catch (e) {}

        remoteItems = nextItems;
        if (!ops.length && rev === revision && !Object.keys(tbNow).length) {
          clean = { at: t0, blobs: haveBlobs, index: JSON.stringify(items) };
        }
        try { localStorage.setItem(LAST, String(t0)); localStorage.setItem(SEEN, JSON.stringify(seenNext)); localStorage.setItem(CARRY, JSON.stringify(carryNext)); } catch (e) {}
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
            // 同步不能中断答题、回听、手写或正在输入的内容。保留当前页，离开再进时读取新版。
            const busy = /^(desk|session|note|review|ask|vocab|wrong|marks|live)([-~]|$)/.test(h) ||
              document.querySelector('#ex-submit, #modal:not([hidden]), #view :is(input,textarea,select,[contenteditable]):focus') ||
              document.querySelector('#filter-files')?.value;
            if (!busy && !State.live) {
              const top = window.scrollY;
              await route();
              if (location.hash.slice(1) === h) window.scrollTo(0,top);
            }
          } catch (e) { console.warn('[sync] 界面刷新失败，不影响数据', e); }
        }
        return { up, down, del, failed: failed.length };
      } catch (e) {
        if (!sameAccount() && !/登录过期/.test(e.message)) return;
        lastErr = e.message;
        if (!silent) toast(e.message, 7000);
        // 出错自动重试：30 秒、1 分钟、2 分钟、5 分钟…
        if (auto() && ready() && online() && !/登录过期/.test(e.message)) {
          const wait = [30, 60, 120, 300, 600][Math.min(retryN++, 4)] * 1000;
          cancelScheduled(); nextAt = Date.now() + wait; timer = setTimeout(runScheduled, wait);
        }
        throw e;
      } finally {
        running = null; prog = null;
        // 只在真有上传下载、首次、或出错时重数「还有几条没同步」：两边都没变的空轮不用再把四张表读一遍。
        // 出错也要数：schedule() 指望同步结束时来数，同步失败了不数，侧栏会一直显示「都同步了」
        if (sameAccount() && (nOps || !hadItems || lastErr)) recount(true);
        emit();
        // 同步这几秒里本机又改了东西（db.js 每次存盘都会调 schedule() 记下 dirtyAt）：再排一轮把它传上去
        if (sameAccount() && !lastErr && dirtyAt > t0) schedule(3000);
        armPoll();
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
      // 文字和原文件分开上传。两者的版本还没对上时，不要把旧 PPT 缓存成新版 PDF。
      const key = 'files/' + f.id;
      const matches = rm => rm?.b && !rm.d && (rm.bAt || 0) === (f.blobAt || 0);
      if (!matches(remoteItems?.[key])) {
        const idx = await getJSON('tingkeben/index.json');
        if (!matches(idx?.items?.[key])) throw new Error('课件原文件尚未同步完成，请先在原设备同步后重试');
      }
      const r = await req('GET', `tingkeben/blob/${f.id}`, { allow404: true, timeout: TIMEOUT_BIG });
      if (!r) throw new Error('云端还没有原文件，请先在原设备同步');
      const blob = await r.blob();
      const cur = await DB.get('files', f.id);
      if (!cur || (cur.blobAt || 0) !== (f.blobAt || 0)) throw new Error('下载期间课件已变化，请重新打开');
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
  const MOVE_KEYS = ['geminiKey', 'deepseekKey', 'claudeKey', 'groqKey', 'cerebrasKey', 'mistralKey', 'r2Account', 'r2KeyId', 'r2Secret', 'r2Bucket', 'deepseekModel', 'groqModel', 'groqModel2', 'liveLanguage', 'translatePace', 'draftMode'];
  /* 还没更新的设备不认「claude」这个值（翻译会变成模型池、草稿会没有），所以给它们看的写成 DeepSeek，没填 DeepSeek key 就写免费的那种；
     真正的选择另放在 picks 里，新版先看它 */
  function forOld(o, s) {
    const picks = {};
    for (const [k, free] of [['translateProvider', 'pool'], ['draftMode', 'free']]) if (o[k] === 'claude') { picks[k] = o[k]; o[k] = String(s.deepseekKey || '').trim() ? 'deepseek' : free; }
    return picks;
  }
  function exportSettings() { const s = Settings.load(); const o = { migrated6: true }; MOVE_KEYS.forEach(k => { if (s[k]) o[k] = s[k]; }); o.picks = forOld(o, s); return 'TKB1:' + btoa(unescape(encodeURIComponent(JSON.stringify(o)))); }
  /* 旧版设备存的「DeepSeek」（翻译方式、草稿）：那时付费的只有它，放到现在就是「先 Claude，没额度再换 DeepSeek」。
     新版存的带着 migrated6 记号，是自己选的，照收；本机自己选了 DeepSeek 的也不动 */
  const fromOld = (k, value, marked) => (!marked && value === 'deepseek' && /^(translateProvider|draftMode)$/.test(k) && Settings.load()[k] !== 'deepseek' ? 'claude' : value);
  function importSettings(code) {
    const t = String(code).trim().replace(/^TKB1:/, '');
    const o = JSON.parse(decodeURIComponent(escape(atob(t))));
    const patch = {}; MOVE_KEYS.forEach(k => { if (o[k]) patch[k] = (o.picks && o.picks[k]) || fromOld(k, o[k], o.migrated6); });
    Settings.save(patch); return Object.keys(patch).length;
  }

  /* ---------- 听课本云服务：密码登录 + 云端保管 API key ---------- */
  // Claude 只带 key。用哪家、哪个模型、每月上限和哪天重新算，每台设备各自定：花费本来就是每台各记各的
  const VAULT_KEYS = ['geminiKey', 'deepseekKey', 'claudeKey', 'groqKey', 'cerebrasKey', 'mistralKey', 'deepseekModel', 'groqModel', 'groqModel2', 'liveLanguage', 'liveMode', 'translatePace', 'draftMode', 'translateProvider', 'poolFallback', 'maxWaitSec', 'dsPriceIn', 'dsPriceHit', 'dsPriceOut'];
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
    disableVault();
    Settings.save({ cloudUrl: url, cloudToken: j.token, cloudUser: j.name || '', cloudRole: j.role || '' });
    emit(); start(); syncNow({ silent: true });
    return { pulled: false };
  }
  /* 云服务的其他接口：/me（用量）、/password、/admin/…（主人发邀请码、管账号） */
  async function api(path, method = 'GET', body) {
    const c = cloud(); if (!c) throw new Error('还没登录云服务');
    let r;
    try { r = await fetch(c.url + path, { method, headers: Object.assign({ Authorization: 'Bearer ' + c.token }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined }); }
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
    disableVault();
    const patch = { cloudToken: '', cloudRole: '' };
    if (clearKeys) VAULT_KEYS.forEach(k => { if (/Key$/.test(k)) patch[k] = ''; });
    Settings.save(patch); remoteItems = null; emit();   // 退出后云端索引作废，下次登录（可能换了账号）重新拿
  }
  // 课程和 AI 密钥分开授权。默认关闭，登录、退出和换账号均重置。
  // 开关独立于可复制的设置，每次检查都重新读取，另一标签页关闭后也能拦住延迟上传。
  const VAULT_OPT = 'tingkeben.vaultOptIn';
  const vaultIdentity = () => JSON.stringify([account().url, account().user]);
  let vaultMute = false, vaultTimer = null, vaultRevision = 0;
  function vaultEnabled() {
    try { return !!cloud() && localStorage.getItem(VAULT_OPT) === vaultIdentity(); }
    catch (e) { return false; }
  }
  function cancelVault() {
    clearTimeout(vaultTimer); vaultTimer = null; vaultRevision++;
  }
  window.addEventListener('storage', e => { if (e.key === VAULT_OPT || e.key === null) cancelVault(); });
  function disableVault() {
    cancelVault();
    localStorage.removeItem(VAULT_OPT);
  }
  function applyVault(v) {
    if (!v || !v.settings) return false;
    const s = Settings.load(), patch = {};
    VAULT_KEYS.forEach(k => {
      const value = (v.picks && v.picks[k]) || fromOld(k, v.settings[k], v.migrated6);
      if (value !== undefined && value !== '' && value !== s[k]) patch[k] = value;
    });
    vaultMute = true;
    try { if (Object.keys(patch).length) Settings.save(patch); }
    finally { vaultMute = false; }
    return true;
  }
  async function uploadSettings() {
    const s = Settings.load(), data = {};
    for (const k of VAULT_KEYS) if (s[k] !== undefined) data[k] = s[k];
    await putJSON('tingkeben/vault.json', { at: Date.now(), migrated6: true, picks: forOld(data, s), settings: data });
  }
  // 第一次由用户选定覆盖方向，下载不到配置时不能擅自改成上传。
  async function enableVault(direction) {
    if (!cloud()) throw new Error('请先登录云服务');
    cancelVault();
    const rev = vaultRevision, identity = vaultIdentity(), token = cloud().token;
    let v;
    if (direction === 'download') v = await getJSON('tingkeben/vault.json');
    else if (direction === 'upload') await uploadSettings();
    else throw new Error('请选择同步方向');
    if (rev !== vaultRevision || identity !== vaultIdentity() || cloud()?.token !== token) throw new Error('登录或同步设置已变化，请重新确认');
    if (direction === 'download' && !applyVault(v)) throw new Error('云端还没有 AI 设置，请先在原设备上传');
    localStorage.setItem(VAULT_OPT, identity);
  }
  function onSettings(patch) {
    if (Object.keys(patch || {}).some(k => /^(cloudToken|cloudUrl|cloudUser|r2Account|r2Bucket|r2KeyId|r2Secret)$/.test(k))) {
      accountRevision++;
      invalidate();
      cancelScheduled();
      clearTimeout(countTimer); countTimer = null; countRun++;
      remoteItems = counts = lastResult = null; pending = retryN = 0; lastErr = '';
      armPoll();
    }
    if (vaultMute || !vaultEnabled() || !Object.keys(patch || {}).some(k => VAULT_KEYS.includes(k))) return;
    cancelVault();
    const rev = vaultRevision;
    vaultTimer = setTimeout(async () => {
      if (rev !== vaultRevision || !vaultEnabled()) return;
      try { await uploadSettings(); }
      catch (e) { toast('AI 设置同步失败，请检查网络后再试', 5000); }
      finally { if (rev === vaultRevision) vaultTimer = null; }
    }, 3000);
  }
  async function pullVault() {
    if (!vaultEnabled() || vaultTimer) return;
    const rev = vaultRevision;
    const v = await getJSON('tingkeben/vault.json');
    if (rev === vaultRevision && vaultEnabled()) applyVault(v);
  }

  // 自动同步：打开时一次；看得见时每 30 秒一次；改了东西 2 秒后；切到后台时推一次；断网恢复后马上补
  let started = false, pollTimer = null;
  function runScheduled() {
    timer = null; nextAt = 0;
    if (auto() && ready() && online()) return syncNow({ silent: true, auto: true });
  }
  function armPoll(delay = 30000) {
    clearTimeout(pollTimer); pollTimer = null;
    // 关闭同步、退登、断网、切后台或录音时不挂空转的定时器；出错时遵守退避时间。
    // 课后翻译进行中也不轮询：那期间改动一分钟同步一次（见 schedule），轮询只会每 30 秒把整条录音多传一遍
    if (!started || !auto() || !ready() || !online() || running || liveNow() || trBusy() ||
        document.hidden || (lastErr && timer)) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      // 这 30 秒里开始翻译了：这一轮不跑，也不再挂定时器空等。翻译结束时 SessionTr 会 schedule(2000)，那一轮同步完（syncNow 收尾的 armPoll）自然恢复轮询
      if (trBusy()) return;
      if (!document.hidden && !liveNow() && auto() && ready() && online() && !running) {
        return syncNow({ silent: true, auto: true });
      }
    }, delay);
  }
  function start() {
    if (!ready()) return;
    recount();
    if (started) return;
    started = true;
    armPoll(1500);
    document.addEventListener('visibilitychange', () => {
      clearTimeout(pollTimer); pollTimer = null;
      if (document.hidden) {
        if (auto() && ready() && online() && !running) syncNow({ silent: true, auto: true });
      } else { invalidate(); schedule(2000); }
    });
    window.addEventListener('online', () => { invalidate(); lastErr = ''; schedule(1000); });
    window.addEventListener('offline', () => {
      cancelScheduled();
      if (!ready()) return;
      lastErr = '没有网络，联网后会自动同步'; emit();
    });
    window.addEventListener('storage', e => {
      if (e.key !== AUTO && e.key !== null) return;
      cancelScheduled();
      if (auto()) { invalidate(); armPoll(); }
      emit();
    });
  }

  const CORS = (origin) => JSON.stringify([{ AllowedOrigins: [origin, 'https://yuenkit122.github.io', 'http://localhost:8765'].filter((v, i, a) => a.indexOf(v) === i), AllowedMethods: ['GET', 'PUT', 'DELETE', 'HEAD'], AllowedHeaders: ['*'], ExposeHeaders: ['ETag'], MaxAgeSeconds: 3600 }], null, 2);

  return { auto, setAuto, recount, peek, login, register, api, account, me, changePassword, logout, onSettings, vaultEnabled, enableVault, disableVault, mode, syncNow, schedule, tomb, ready, status, listeners, ensureBlob, downloadAll, test, exportSettings, importSettings, start, CORS, signed, STORES };
})();
