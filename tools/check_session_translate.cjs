// 回看页「翻译成中文 / 补翻」的分批逻辑：从 app.js 里取出 SessionTr，用假的 DB / AI / Jobs 跑（不联网）
const fs = require('fs'), path = require('path'), vm = require('vm'), assert = require('assert');
const src = fs.readFileSync(process.argv[2] || path.join(__dirname, '..', 'app.js'), 'utf8');
const a = src.indexOf('const SessionTr = (() => {'), b = src.indexOf('/* ---------- 录音回看 ---------- */');
assert(a > 0 && b > a, '没在 app.js 里找到 SessionTr（这个测试靠「const SessionTr = (() => {」和「/* ---------- 录音回看 ---------- */」两处定位，挪动代码后要同步改这里）');
// 没跑到最后就退出：有个 Promise 一直没结束（比如 halt 没把挂着的请求掐掉），事件循环空了，node 会安静地以 0 退出，看着像通过。这里兜住
let finished = false;
process.on('exit', c => { if (!finished && !c) { console.error('FAIL 没跑完就退出了（有 Promise 一直没结束）'); process.exitCode = 1; } });
const toasts = [], calls = [], synced = [], subs = [];
let rec, fail = null, gapMs = 1;
const clone = x => JSON.parse(JSON.stringify(x));
const ctx = {
  console, setTimeout, clearTimeout, toasts, State: { live: null }, AbortController,
  Sync: { schedule: ms => synced.push(ms) },
  toast: m => toasts.push(m),
  Settings: { load: () => ({ translateGap: gapMs }) },
  Jobs: { start: () => { const api = { phase: () => api, len: () => api, sub: m => { subs.push(m); return api; }, done: () => api, get: () => ({}) }; return api; } },
  DB: {
    get: async (st, id) => st === 'sessions' ? (rec && clone(rec)) : null,
    patch: async (st, id, fn) => { if (!rec) return null; const cur = clone(rec); if (fn(cur) === false) return cur; rec = cur; return clone(cur); },
  },
  AI: { translateBatch: async o => { calls.push(o.items.map(x => x.en)); if (fail) throw fail; return { provider: 'fake', items: o.items.map(x => ({ id: x.id, zh: '译:' + x.en })) }; } },
};
vm.runInNewContext(src.slice(a, b) + '\nthis.SessionTr = SessionTr;', ctx);
const T = ctx.SessionTr;
const mk = n => ({ id: 's', segments: Array.from({ length: n }, (_, i) => ({ id: 'g' + i, t: i * 4, en: 'E' + i, zh: '', status: 'done' })) });
const wait = async id => { for (let i = 0; i < 2000 && T.running(id); i++) await new Promise(r => setTimeout(r, 2)); assert(!T.running(id), '没结束'); };
(async () => {
  // pending / label
  assert(!T.pending({ gap: true, en: 'x', status: 'done', zh: '' }));
  assert(!T.pending({ en: '  ', status: 'failed' }));
  assert(T.pending({ en: 'x', status: 'failed', zh: '' }) && T.pending({ en: 'x', status: 'done' }) && !T.pending({ en: 'x', status: 'done', zh: '中' }));
  assert.strictEqual(T.label([{ en: 'a', status: 'failed' }, { en: 'b', status: 'done', zh: '好' }]), '补翻 1 句');
  assert.strictEqual(T.label([{ en: 'a', status: 'failed' }, { en: 'b', status: 'done' }]), '翻译成中文');
  assert.strictEqual(T.label([{ en: 'b', status: 'done', zh: '好' }]), '');
  assert.strictEqual(T.mins(31), 1); assert.strictEqual(T.mins(600), 14);
  // 只录英文 + 一句失败 + 一处空档：失败的先翻，空档不翻，全部落库
  rec = mk(14); rec.segments[9].status = 'failed'; rec.segments[3] = { id: 'gap', t: 12, gap: true, status: 'done', en: '[About 40 秒 …]', zh: '（空档）' };
  const seen = []; let ended = 0;
  T.start('s', { batch: l => seen.push(...l.map(g => g.id)), end: () => ended++ });
  assert(T.running('s'));
  assert.strictEqual(T.start('s', {}), T.running('s'), '同一段录音只跑一个');
  T.watch('s', { batch: l => seen.push(...l.map(g => g.id)), end: () => ended++ });
  await wait('s');
  assert.strictEqual(calls[0][0], 'E9', '失败的句子排第一');
  assert.strictEqual(calls.length, 3);
  assert(rec.segments.every(g => g.gap ? g.zh === '（空档）' : g.zh === '译:' + g.en && g.status === 'done' && g.by === 'fake'));
  assert.strictEqual(seen.length, 13); assert.strictEqual(ended, 1);
  assert(/翻好了 13 句/.test(toasts.pop()));
  // 用种子记录：点下去当场就发第一批
  rec = mk(2); calls.length = 0;
  T.start('s', {}, { rec: clone(rec), course: null });
  assert.strictEqual(calls.length, 1, '没有当场发出第一批');
  await wait('s');
  // 中途停：这一批落库，后面的不翻
  rec = mk(20); calls.length = 0; gapMs = 50;
  T.start('s', { batch: () => T.stop('s') });
  await wait('s');
  assert.strictEqual(calls.length, 1); assert.strictEqual(rec.segments.filter(g => g.zh).length, 6);
  assert(/已停止/.test(toasts.pop()));
  // 出错：已翻的保留，提示接着翻
  gapMs = 1; calls.length = 0; let n = 0;
  const real = ctx.AI.translateBatch;
  ctx.AI.translateBatch = async o => { if (++n === 2) throw new Error('翻译服务都在限流。'); return real(o); };
  T.start('s', {}); await wait('s');
  assert.strictEqual(rec.segments.filter(g => g.zh).length, 12);
  const m = toasts.pop(); assert(/限流。已经翻好的 6 句都留着，稍后再点一次/.test(m), m);
  ctx.AI.translateBatch = real;
  // 翻的过程中句子数变了（用录音补转插了句子）：按 id 找回来
  rec = mk(8); calls.length = 0;
  ctx.AI.translateBatch = async o => { rec.segments.unshift({ id: 'new', t: -1, en: 'N', zh: '新', status: 'done' }); return real(o); };
  T.start('s', {}); await wait('s');
  assert(rec.segments.filter(g => g.id !== 'new').every(g => g.zh === '译:' + g.en), '下标变了以后没翻上');
  ctx.AI.translateBatch = real;
  // 期间这句被改过 / 已经有中文：不覆盖
  rec = mk(2);
  ctx.AI.translateBatch = async o => { rec.segments[0].en = '改过了'; rec.segments[1].zh = '别处翻的'; return real(o); };
  T.start('s', {}); await wait('s');
  assert.strictEqual(rec.segments[0].zh, ''); assert.strictEqual(rec.segments[1].zh, '别处翻的');
  ctx.AI.translateBatch = real;
  // 录音中途被删：不复活
  rec = mk(3);
  ctx.AI.translateBatch = async o => { rec = null; return real(o); };
  const before = toasts.length;
  T.start('s', {}); await wait('s');
  assert.strictEqual(rec, null); assert.strictEqual(toasts.length, before);
  // 原文本来就是中文（导入的中文文稿、普通话课）：不算待翻；马来语、英文夹中文词照常翻；上课时翻译失败的老样子都算
  assert(!T.pending({ en: '这是第 0 句中文，讲的是借贷记账法。', zh: '', status: 'done' }), '中文原文不该出现翻译按钮');
  assert(!T.pending({ en: '呢個係廣東話嘅句子，講緊會計。', zh: '', status: 'done' }));
  assert(T.pending({ en: 'Hari ini kita belajar tentang akaun perniagaan.', zh: '', status: 'done' }), '马来语要能翻');
  assert(T.pending({ en: 'The 借方 (debit) side goes on the left of the T account.', zh: '', status: 'done' }));
  assert(T.pending({ en: '这句上课时翻译失败了', zh: '', status: 'failed' }));
  assert.strictEqual(T.label([{ en: '全是中文的一句话。', status: 'done' }]), '');
  // 有一批译文全不合格（数字对不上）：不整段停，后面的照翻；再点一次先翻没试过的，不卡在同一批
  const invalid = () => Object.assign(new Error('译文里的数字与原文不一致，请核对或补翻。'), { invalidTranslation: true });
  rec = mk(20); calls.length = 0; gapMs = 1;
  ctx.AI.translateBatch = async o => { if (o.items.some(x => /^E(6|7|8|9|10|11)$/.test(x.en))) { calls.push(o.items.map(x => x.en)); throw invalid(); } return real(o); };
  T.start('s', {}); await wait('s');
  assert.strictEqual(rec.segments.filter(g => g.zh).length, 14, '坏的一批不该挡住后面的');
  let msg = toasts.pop(); assert(/翻好了 14 句/.test(msg) && /6 句的译文和原文对不上/.test(msg) && /再点一次/.test(msg) && !/修改转写/.test(msg), msg);
  assert.strictEqual(T.label(rec.segments), '再试 6 句没翻出来的');
  // 其中一句后来能翻了（别的模型接手）：剩下的排在最后，提示如实
  calls.length = 0;
  ctx.AI.translateBatch = async o => { calls.push(o.items.map(x => x.en)); const ok = o.items.filter(x => x.en === 'E6'); if (!ok.length) throw invalid(); return { provider: 'fake', items: ok.map(x => ({ id: x.id, zh: '译:' + x.en })) }; };
  T.start('s', {}); await wait('s');
  assert.strictEqual(rec.segments.filter(g => g.zh).length, 15);
  msg = toasts.pop(); assert(/翻好了 1 句/.test(msg) && /5 句的译文和原文对不上/.test(msg), msg);
  // 没试过的排在试过没成的前面
  rec.segments.push({ id: 'gx', t: 999, en: 'Fresh', zh: '', status: 'done' }); calls.length = 0;
  ctx.AI.translateBatch = async o => { calls.push(o.items.map(x => x.en)); return real(o); };
  T.start('s', {}); await wait('s');
  assert.strictEqual(calls[0][0], 'Fresh', '没试过的要先翻');
  assert(rec.segments.every(g => g.zh)); assert(/翻好了 6 句$/.test(toasts.pop()));
  ctx.AI.translateBatch = real;
  // 这段录音又接着录了：不往库里写（录音那边会整组存句子），停下并说明
  rec = mk(8); calls.length = 0;
  ctx.AI.translateBatch = async o => { ctx.State.live = { record: { id: 's' } }; return real(o); };
  T.start('s', {}); await wait('s');
  assert.strictEqual(rec.segments.filter(g => g.zh).length, 0, '接着录的时候不能写库');
  msg = toasts.pop(); assert(/正在接着录/.test(msg) && /下课/.test(msg), msg);
  ctx.State.live = null; ctx.AI.translateBatch = real;
  // halt：停下并等这一批收尾（接着录之前用），不弹「已停止」
  rec = mk(20); gapMs = 5000; const nToast = toasts.length;
  T.start('s', {});
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(await T.halt('s', true), true);
  assert(!T.running('s'), 'halt 回来时必须已经停稳');
  assert.strictEqual(rec.segments.filter(g => g.zh).length, 6); assert.strictEqual(toasts.length, nToast);
  assert.strictEqual(await T.halt('s', true), false);
  gapMs = 1;
  // 连不上一次（iPad 切到后台时在途的请求被掐掉，Safari 报 Load failed）：自己等一会儿接着翻，不整个停下、不用再点
  rec = mk(20); calls.length = 0; subs.length = 0; n = 0; let nt = toasts.length;
  ctx.AI.translateBatch = async o => { if (++n === 2) { calls.push(['x']); throw new TypeError('Load failed'); } return real(o); };
  assert.strictEqual(T.busy(), false);
  T.start('s', {}); assert.strictEqual(T.busy(), true, '翻译进行中要让云同步知道'); await wait('s');
  assert.strictEqual(rec.segments.filter(g => g.zh).length, 20, '断一下以后要自己接上');
  assert.strictEqual(calls.length, 5, '第 2 批失败一次、重试一次，一共 5 次请求');
  assert(subs.some(m => /连不上翻译服务/.test(m) && /自动接着翻/.test(m)), '等的时候进度里要说明');
  assert.strictEqual(toasts.length, nt + 1); assert(/翻好了 20 句$/.test(toasts.pop()));
  assert.strictEqual(T.busy(), false);
  assert.strictEqual(synced.at(-1), 2000, '翻完以后马上同步一次（期间云同步是一分钟一次）');
  // 超时（ai.js 抛的是带 timeout 记号的错误）、「大家都连不上正在歇」（429 + offline）同样算连不上
  for (const mkErr of [() => Object.assign(new Error('Gemini 翻译超时，请稍后再试'), { status: 0, timeout: true }), () => Object.assign(new Error('翻译服务暂时连不上，可能是断网了。过一会儿再试'), { status: 429, offline: true })]) {
    rec = mk(8); n = 0;
    ctx.AI.translateBatch = async o => { if (++n === 1) throw mkErr(); return real(o); };
    T.start('s', {}); await wait('s');
    assert.strictEqual(rec.segments.filter(g => g.zh).length, 8); toasts.pop();
  }
  // 一直连不上：同一批试 4 次（1 次 + 重试 3 次）才停下，提示是中文、不带英文原文，已翻的留着
  rec = mk(20); calls.length = 0; n = 0;
  ctx.AI.translateBatch = async o => { if (++n >= 2) { calls.push(['x']); throw new TypeError('Load failed'); } return real(o); };
  T.start('s', {}); await wait('s');
  assert.strictEqual(calls.length, 5); assert.strictEqual(rec.segments.filter(g => g.zh).length, 6);
  msg = toasts.pop(); assert(/翻译停下来了：连不上翻译服务（网络断了，或者 iPad 切到后台了）。已经翻好的 6 句都留着/.test(msg) && !/Load failed/.test(msg), msg);
  // 真的限流（429，不带 offline）照旧直接停下，不反复试
  rec = mk(8); calls.length = 0;
  ctx.AI.translateBatch = async o => { calls.push(['x']); throw Object.assign(new Error('可用的翻译服务暂时受限'), { status: 429 }); };
  T.start('s', {}); await wait('s');
  assert.strictEqual(calls.length, 1); assert(/暂时受限/.test(toasts.pop()));
  // 连不上、正在等着重试的时候点停止：马上停，不等那 21 秒
  rec = mk(8); gapMs = 6000; nt = toasts.length;
  ctx.AI.translateBatch = async o => { throw new TypeError('Failed to fetch'); };
  T.start('s', {}); await new Promise(r => setTimeout(r, 20));
  assert(T.running('s'), '应该正在等着重试');
  let t0 = Date.now(); T.stop('s'); await wait('s');
  assert(Date.now() - t0 < 1000, '等重试的时候点停止要马上停'); assert(/已停止/.test(toasts.pop()));
  // 请求挂着不回的时候 halt（回工作台接着录）：直接掐掉这一批，不干等它回来；也不弹任何提示
  rec = mk(8); nt = toasts.length; let sig = null;
  ctx.AI.translateBatch = o => new Promise((_, reject) => { sig = o.signal; o.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
  T.start('s', {}); await new Promise(r => setTimeout(r, 20));
  t0 = Date.now();
  assert.strictEqual(await T.halt('s', true), true);
  assert(sig && sig.aborted, '正在飞的请求要被掐掉'); assert(Date.now() - t0 < 500, 'halt 不能等请求自己回来');
  assert(!T.running('s')); assert.strictEqual(rec.segments.filter(g => g.zh).length, 0); assert.strictEqual(toasts.length, nt, '被叫停不算出错，不弹提示');
  // 点「停止翻译」同样掐掉在飞的请求，只弹「已停止」
  T.start('s', {}); await new Promise(r => setTimeout(r, 20));
  T.stop('s'); await wait('s');
  assert(sig.aborted); assert.strictEqual(toasts.pop(), '已停止翻译');
  ctx.AI.translateBatch = real; gapMs = 1;
  finished = true;
  console.log('OK SessionTr：待翻判断、失败优先、分批落库、停止、出错保留、下标变化、不覆盖、删除不复活、中文原文不翻、坏批次不挡路、接着录时不写、halt');
  console.log('OK SessionTr：连不上自动重试（最多 3 次）、提示说中文、限流照旧停下、等重试 / 请求挂住时点停止或接着录马上停、翻译期间告知云同步');
})().catch(e => { console.error('FAIL', e); process.exit(1); });
