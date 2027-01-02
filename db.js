/* 听课本 — 本地数据库（IndexedDB）。所有数据只存在这台设备的浏览器里。
   v2（2026-10-31）：课件原文件从 files 表搬到单独的 blobs 表。
   原因：files 表原来把整份 PDF 和学习记录塞在同一条里，任何一次「列出所有课件」
   都会把上百个 PDF 一起读进内存（这台机器上有 180 多个课件），同步和首页都会被拖死。 */
const DB = (() => {
  const NAME = 'tingkeben';
  const VERSION = 2;
  const STORES = ['courses', 'files', 'notes', 'sessions', 'audio', 'blobs'];
  const SYNCED = ['courses', 'files', 'notes', 'sessions'];
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = ev => {
        const db = req.result;
        if (!db.objectStoreNames.contains('courses')) db.createObjectStore('courses', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('files')) {
          const s = db.createObjectStore('files', { keyPath: 'id' });
          s.createIndex('courseId', 'courseId');
        }
        if (!db.objectStoreNames.contains('notes')) {
          const s = db.createObjectStore('notes', { keyPath: 'id' });
          s.createIndex('courseId', 'courseId');
        }
        if (!db.objectStoreNames.contains('sessions')) {
          const s = db.createObjectStore('sessions', { keyPath: 'id' });
          s.createIndex('courseId', 'courseId');
        }
        if (!db.objectStoreNames.contains('audio')) {
          const s = db.createObjectStore('audio', { keyPath: 'id' });
          s.createIndex('sessionId', 'sessionId');
        }
        if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'id' });
        // 这里只建表，不搬老数据：升级事务里搬，iPad 空间一紧张就配额报错，整个升级 abort，库卡在 v1 以后每次都打不开；
        // 而且升到 v2 后这里再也不会触发，搬不完的会永远留在 files 里。老数据改成打开后在后台慢慢搬（见下面 migrateBlobs）。
      };
      req.onsuccess = () => {
        const db = req.result;
        // 每个会话只排一次后台搬家；等几秒再开始，别跟开屏、首页加载、同步抢
        if (!migrateTimer) migrateTimer = setTimeout(() => { migrateBlobs().catch(() => {}); }, 8000);
        // 浏览器随时可能关掉这条连接（另一个标签页升级数据库、iPad 回收内存、清除存储）。
        // 关掉之后必须把缓存清掉重新开，否则之后每一次读写都在用一个死连接，
        // 报 "The database connection is closing"，整个 app 到刷新前都好不了。
        db.onversionchange = () => { try { db.close(); } catch (e) {} dbp = null; };
        try { db.onclose = () => { dbp = null; }; } catch (e) {}
        resolve(db);
      };
      req.onerror = () => { dbp = null; reject(req.error); };
      req.onblocked = () => {
        dbp = null;
        try { if (typeof toast === 'function') toast('听课本在另一个标签页里开着，先关掉那个页面再来', 8000); } catch (e) {}
        reject(new Error('数据库被另一个标签页占用，关掉其他听课本页面再刷新'));
      };
    });
    return dbp;
  }

  async function tx(store, mode, fn) {
    try {
      return await txOnce(store, mode, fn);
    } catch (e) {
      // 连接失效：重开一次再试，用户完全不用管
      const dead = e && (/closing|InvalidState|not open|被另一个标签页占用/i.test((e.name || '') + ' ' + (e.message || '')));
      if (dead) {
        dbp = null;
        await new Promise(r => setTimeout(r, 60));
        return await txOnce(store, mode, fn);
      }
      throw e;
    }
  }

  // 列表只缓存摘要。事务提交后再通知，跨标签页只发送表名，不发送学习内容。
  const changes = new EventTarget();
  const notify = store => changes.dispatchEvent(new CustomEvent('change', { detail: store }));
  let channel;
  try {
    channel = new BroadcastChannel('tingkeben.library');
    channel.onmessage = e => { if (SYNCED.includes(e.data)) notify(e.data); };
  } catch (e) {} // 旧浏览器恢复到前台时重新读取
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => { if (!document.hidden && !channel) notify(null); });
    window.addEventListener('pageshow', e => { if (e.persisted) notify(null); });
  }

  async function txOnce(store, mode, fn) {
    const db = await open();
    return new Promise((resolve, reject) => {
      let t;
      try { t = db.transaction(store, mode); }
      catch (e) { dbp = null; reject(e); return; }
      const s = t.objectStore(store);
      let result;
      // 请求失败时必须显式 reject：原来只写了 .then，失败时会留下没人处理的 rejection
      Promise.resolve(fn(s)).then(r => { result = r; }, err => reject(err));
      t.oncomplete = () => {
        if (mode === 'readwrite' && SYNCED.includes(store)) {
          notify(store);
          try { channel?.postMessage(store); } catch (e) {}
        }
        resolve(result);
      };
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  const req2p = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

  /* ---- 老数据搬家：v1 时课件原文件存在 files.blob 里，要挪到 blobs 表 ----
     一条一个普通事务：files 和 blobs 在同一个事务里改，要么这条整个搬完，要么原样不动，不会丢文件。
     直接用 objectStore.put，不走 DB.put：搬家不算用户改动，不能改 updatedAt、不能触发同步。
     任何一条失败（多半是 iPad 空间不够 QuotaExceededError）就停，不重试，下次打开 app 再接着搬。
     连接被关掉（另一个标签页升级、iPad 回收、清除存储）时 dbp 会被清掉或换成新的，发现这点就停。 */
  let migrateTimer = null, migrating = null;
  function migrateBlobs() { return migrating || (migrating = runMigrate().finally(() => { migrating = null; })); }
  async function runMigrate() {
    const p0 = open();
    let db;
    try { db = await p0; } catch (e) { return 0; }
    const alive = () => dbp === p0;
    // 先用游标找出还带 blob 的课件 id：一次只拿一条，不像 getAll 那样把所有原文件同时攥在内存里
    let ids;
    try {
      ids = await new Promise((res, rej) => {
        const out = [], t = db.transaction('files', 'readonly');
        t.objectStore('files').openCursor().onsuccess = e => { const c = e.target.result; if (!c) return; if (c.value && c.value.blob) out.push(c.key); c.continue(); };
        t.oncomplete = () => res(out);
        t.onabort = () => rej(t.error || new Error('搬家扫描中断'));
      });
    } catch (e) { return 0; }
    let moved = 0;
    for (const id of ids) {
      if (!alive()) break;
      try { if (await moveOne(db, id)) moved++; } catch (e) { break; }
      await new Promise(r => setTimeout(r, 30)); // 让出主线程，别跟用户操作抢
    }
    return moved;
  }
  function moveOne(db, id) {
    return new Promise((res, rej) => {
      const t = db.transaction(['files', 'blobs'], 'readwrite'); // 连接已关会直接抛错 → reject → 停
      const fs = t.objectStore('files'), bs = t.objectStore('blobs');
      let did = false;
      // 在事务里重新读最新那条：扫描之后这条可能已被删、被改，或已经被别的写入去掉了 blob
      fs.get(id).onsuccess = e => {
        const v = e.target.result;
        if (!v || !v.blob) return;
        bs.get(id).onsuccess = e2 => {
          const cur = e2.target.result;
          // blobs 里已经有就以它为准（那是后来重新导入 / 从云端下回来的，比 files.blob 新），只把旧副本去掉
          if (!(cur && cur.blob)) bs.put({ id, blob: v.blob });
          delete v.blob;
          v.hasBlob = true; // 和原来升级时一样；同步打包时本来就把带 blob 的记成 hasBlob，云端看到的内容不变
          fs.put(v);
          did = true;
        };
      };
      t.oncomplete = () => res(did);
      t.onabort = () => rej(t.error || new Error('搬家事务中断'));
    });
  }

  return {
    STORES,
    onChange: fn => changes.addEventListener('change', e => fn(e.detail)),
    // 课程/课件/笔记/录音改动时记下时间，云同步按这个判断哪边新
    put(store, obj, opts) {
      if (SYNCED.includes(store) && !(opts && opts.fromSync)) { obj.updatedAt = Date.now(); typeof Sync !== 'undefined' && Sync.schedule(); }
      return tx(store, 'readwrite', s => req2p(s.put(obj)));
    },
    get: (store, id) => tx(store, 'readonly', s => req2p(s.get(id))),
    // 在同一个读写事务内读取、修改、写回。回调只做同步修改，避免两个保存任务同时拿到旧版本。
    async patch(store, id, fn, opts) {
      const local = SYNCED.includes(store) && !(opts && opts.fromSync);
      let changed = false;
      const current = await tx(store, 'readwrite', s => new Promise((resolve, reject) => {
        const read = s.get(id);
        read.onerror = () => reject(read.error);
        read.onsuccess = () => {
          try {
            const cur = read.result;
            if (!cur || fn(cur) === false) return resolve(cur || null);
            if (local) cur.updatedAt = Date.now();
            const write = s.put(cur);
            write.onerror = () => reject(write.error);
            write.onsuccess = () => { changed = true; resolve(cur); };
          } catch (e) { reject(e); }
        };
      }));
      if (changed && local && typeof Sync !== 'undefined') Sync.schedule();
      return current;
    },
    // 首页统计不需要反序列化每节课的完整转写，删除音频也只要主键。
    count: (store, index, value) => tx(store, 'readonly', s => req2p(index ? s.index(index).count(value) : s.count())),
    del(store, id, opts) {
      if (SYNCED.includes(store) && !(opts && opts.fromSync) && typeof Sync !== 'undefined') Sync.tomb(store, id);
      const p = tx(store, 'readwrite', s => req2p(s.delete(id)));
      return store === 'files' ? p.then(() => this.delBlob(id).catch(() => {})) : p;
    },
    all: (store) => tx(store, 'readonly', s => req2p(s.getAll())),
    byIndex: (store, index, value) => tx(store, 'readonly', s => req2p(s.index(index).getAll(value))),
    async delByIndex(store, index, value) {
      const ids = await tx(store, 'readwrite', s => new Promise((resolve, reject) => {
        const r = s.index(index).getAllKeys(value);
        r.onerror = () => reject(r.error);
        r.onsuccess = () => { r.result.forEach(id => s.delete(id)); resolve(r.result); };
      }));
      if (SYNCED.includes(store) && typeof Sync !== 'undefined') ids.forEach(id => Sync.tomb(store, id));
      if (store === 'files') for (const id of ids) await this.delBlob(id).catch(() => {});
      return ids.length;
    },
    /* ---- 课件原文件（单独一张表，列课件时不会把它们读进内存） ---- */
    getBlob: id => tx('blobs', 'readonly', s => req2p(s.get(id)))
      .then(r => (r && r.blob) || null)
      .then(b => b || tx('files', 'readonly', s => req2p(s.get(id))).then(f => (f && f.blob) || null)), // 还没搬过来的老数据
    putBlob(id, blob) { return tx('blobs', 'readwrite', s => req2p(s.put({ id, blob }))); },
    // 删原文件要两处都删：还没搬家的老数据，原文件挂在 files.blob 上（getBlob 也会去那儿读）。
    // 必须先去掉 files.blob 再删 blobs：后台搬家要是夹在中间，要么它先搬、随后被这里删掉，要么它看到 files.blob 已没了就不搬，
    // 不会把旧原文件搬回 blobs（sync 发现云端换了原文件时就靠这个，不然会一直打开旧版课件）。直接写 objectStore，不改 updatedAt、不触发同步
    delBlob: id => tx('files', 'readwrite', s => { const r = s.get(id); r.onsuccess = () => { const v = r.result; if (v && v.blob) { delete v.blob; s.put(v); } }; })
      .catch(() => {}).then(() => tx('blobs', 'readwrite', s => req2p(s.delete(id)))),
    // 手动触发老数据搬家（测试用），返回这次搬了几条；打开后 8 秒也会自动跑一次
    migrateBlobs: () => migrateBlobs(),
    blobIds: () => tx('blobs', 'readonly', s => req2p(s.getAllKeys())).then(ks => new Set(ks || [])),
    uid: (p = '') => p + Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
  };
})();

/* 设置保存在 localStorage；密钥云同步需由用户在当前设备单独开启 */
const Settings = (() => {
  const KEY = 'tingkeben.settings';
  const defaults = {
    geminiKey: '',
    deepseekKey: '',
    deepseekModel: 'deepseek-flash',
    deepseekThinking: true,
    textProvider: 'claude',     // 文字 AI 用哪家：claude | deepseek。选了 claude 但没填 key、或者这个月额度用完时用 DeepSeek（见 ai.js 的 textAI）
    claudeKey: '',
    claudeMain: '', claudePlain: '', claudeFast: '', claudeDeep: '',   // 四档模型；空着 = 用默认的（prompts-claude.js 的 MODELS），以后换默认不用搬数据
    claudeBudget: 100, claudeBudgetOff: false,        // 每月花费上限（美元，只算这台设备的），到了就换 DeepSeek
    claudeResetDay: 1,                                // 每月几号重新算（1–31，那个月没有这一天就算最后一天）
    geminiFastModel: 'gemini-3.1-flash-lite',
    geminiSmartModel: 'gemini-3.8-flash',
    liveModel: 'gemini-3.5-transcribe-live',
    liveLanguage: 'en-GB',
    liveMode: 'SMART',
    saveAudio: true,
    micRaw: false,   // true = 关掉浏览器降噪（老师离得远时可能更准，要在教室实测）
    translateGap: 6000,
    translateProvider: 'pool', // pool 免费模型池 | claude 先 Claude Haiku，没填 key、没额度时换 DeepSeek | deepseek 只用 DeepSeek
    groqKey: '', groqModel: 'qwen/qwen3.8-27b', groqModel2: 'openai/gpt-oss-120b',
    cerebrasKey: '', cerebrasModel: '',   // 原来默认的 llama-3.3-70b 已经下线，型号要用户自己填
    mistralKey: '', mistralModel: 'mistral-small-latest',
    poolOff: {},
    blockClassDeepSeek: false, // 本机课堂翻译保护，不跟随密钥同步，也不影响整理笔记和问 AI
    classClaude: true,         // 免费的忙不过来时，课堂翻译用 Claude Haiku（付费，填了 Claude key 才算数）。只在本机，不跟着设置搬到别的设备
    poolFallback: 'deepseek',
    draftMode: 'free',         // free Chrome 内置 | claude 先 Claude Haiku，用不了时换 DeepSeek | deepseek | off
    maxWaitSec: 6,
    translatePace: 'balanced',
    autoStudy: false,
    autoBrief: true,   // 下课后自动整理「课后速览」
    liveCatchup: true, // 上课点「没听懂」时，马上用中文说说刚才一两分钟在讲什么（要 DeepSeek key；关掉只记位置）
    autoDiff: true,
    liveEnglishOnly: true, // 仅听写不调用翻译。用户主动选择同传后，在本机记住该选择
    micId: '',
    r2Account: '', r2KeyId: '', r2Secret: '', r2Bucket: 'tingkeben',
    cloudUrl: '', cloudToken: '', cloudUser: '', cloudRole: '',
    captionView: 'both',
    captionSize: 20,
  };
  let cache = null;
  /* 「用哪家」这四项另存一份。升级时还开着的旧版页面一存设置，就会拿它手上的老值整份盖掉（连 migrated6 记号一起没了）：
     照着盖过的搬，自己后来选的「只用 DeepSeek」会被改掉；不搬，又退回升级前。有这一份就按它还原 */
  const PICKS = 'tingkeben.picks6', PICK_KEYS = ['textProvider', 'classClaude', 'translateProvider', 'draftMode'];
  function store() {
    try {
      localStorage.setItem(KEY, JSON.stringify(cache));
      localStorage.setItem(PICKS, JSON.stringify(Object.fromEntries(PICK_KEYS.map(k => [k, cache[k]]))));
    } catch (e) { /* 存不了就只留在内存 */ }
  }
  function load() {
    if (cache) return cache;
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(KEY) || '{}'); } catch (e) { saved = {}; }
    cache = Object.assign({}, defaults, saved);
    // 旧版存下的默认值换成新的（3.5 Flash-Lite 免费版实测有时要 20 多秒）
    if (!cache.migrated2) {
      if (cache.geminiFastModel === 'gemini-3.5-flash-lite') cache.geminiFastModel = 'gemini-3.1-flash-lite';
      if (cache.translateProvider === 'gemini') cache.translateProvider = 'pool';
      cache.migrated2 = true;
    }
    // 生成笔记不再默认连带出重点和测验（用户要求，省算力）
    if (!cache.migrated4) { cache.autoStudy = false; cache.migrated4 = true; try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch (e) {} }
    if (!cache.migrated3) {
      if (cache.groqModel === 'llama-3.3-70b-versatile') cache.groqModel = 'qwen/qwen3.8-27b';
      cache.migrated3 = true;
      try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch (e) {}
    }
    // Cerebras 原来默认的型号已经下线：存着的旧默认值清空，等用户填自己账号里能用的
    if (!cache.migrated5) {
      if (cache.cerebrasModel === 'llama-3.3-70b') cache.cerebrasModel = '';
      cache.migrated5 = true;
      try { localStorage.setItem(KEY, JSON.stringify(cache)); } catch (e) {}
    }
    // 原来用 DeepSeek 的地方都改成先用 Claude，额度用完再自动换 DeepSeek。没填 Claude key 的，实际还是一直用 DeepSeek，和以前一样
    if (!cache.migrated6) {
      let mine = null; try { mine = JSON.parse(localStorage.getItem(PICKS)); } catch (e) {}
      if (mine) Object.assign(cache, mine);
      else {
        if (saved.claudeKey && saved.textProvider !== 'claude') cache.newClaude = true;   // 首页说一声（app.js 的 homeHint）：不是他自己选的，又要花美元
        cache.textProvider = 'claude'; cache.classClaude = true;
        for (const k of ['translateProvider', 'draftMode']) if (cache[k] === 'deepseek') cache[k] = 'claude';
      }
      cache.migrated6 = true;
      store();
    }
    return cache;
  }
  function save(patch) {
    const key = load().claudeKey;
    cache = Object.assign(load(), patch);
    store();
    if (cache.claudeKey !== key && typeof Claude !== 'undefined') Claude.retryNow();   // 换了 key：上一个 key 说的「没额度了」不算数
    if (typeof Sync !== 'undefined') Sync.onSettings(patch);
    return cache;
  }
  // 其他标签页更改课堂费用限制时，当前页不能继续拿缓存里的旧值调用付费服务。
  if (typeof window !== 'undefined') window.addEventListener('storage', e => {
    if (e.key !== KEY || !cache || !e.newValue) return;
    let all, next;
    try { all = JSON.parse(e.newValue); next = all?.blockClassDeepSeek; } catch { return; }
    // 在另一个标签页换了用哪家或模型、填了或删了 key、调低了花费上限：这一页也要马上照做（不跟的话，这一页下次存设置会把旧的写回去）。
    // 没带 migrated6 的是还没更新的旧版页面存的：「用哪家」是升级前的老值，不跟
    for (const k of ['textProvider', 'translateProvider', 'draftMode', 'deepseekKey', 'claudeKey', 'claudeMain', 'claudePlain', 'claudeFast', 'claudeDeep', 'claudeBudget', 'claudeBudgetOff', 'claudeResetDay', 'classClaude']) if (all && k in all && (all.migrated6 || !PICK_KEYS.includes(k))) cache[k] = all[k];
    if (typeof next !== 'boolean' || next === cache.blockClassDeepSeek) return;
    cache.blockClassDeepSeek = next;
    window.dispatchEvent(new Event('class-policy-change'));
  });
  return { load, save, defaults };
})();
