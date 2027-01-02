/* 仅使用 Node 自带模块和假数据：假的 Settings / DB / AI / document / 时钟，不联网、不需要 API key。
   验证 catchup.js（课上点「没听懂」马上出中文要点）：
     1. 取最近 90 秒的句子、拼提示词、收拾 AI 的回答、要不要新发请求 —— 这几个不碰界面的小函数
     2. 卡片的整个流程：出字、存到「没听懂」的记录上、连点不重复请求、15 秒超时退回、报错、没 key / 关掉 / 断网时什么都不做
   不衡量真实模型总结得准不准。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const src = fs.readFileSync(path.join(__dirname, '..', 'catchup.js'), 'utf8');
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
const tick = () => new Promise(r => setImmediate(r));

assert.ok(!/\(\?<[=!]/.test(src), 'catchup.js 里不能有正则 lookbehind（老 iPadOS 解析不了）');
assert.ok(!/sk-[A-Za-z0-9]{8,}/.test(src), 'catchup.js 里不能有 key');

/* ---------- 假环境：时钟、定时器、页面上放卡片的那个框、AI、数据库 ---------- */
function makeEnv(over = {}) {
  const env = {
    now: 1000000, timers: [], seq: 0,
    settings: Object.assign({ deepseekKey: 'test-key-not-real', liveCatchup: true }, over.settings),
    online: true, calls: [], asked: [], patches: [], store: new Map(),
    host: null, caps: { _live: { follow: true }, scrollTop: 0, scrollHeight: 500 },
  };
  env.makeHost = () => {
    const parts = {};
    return {
      hidden: true, className: '', onclick: null, _html: '', parts,
      set innerHTML(v) { this._html = v; parts['.cu-text'] = { textContent: '' }; parts['.cu-msg'] = { textContent: '' }; },
      get innerHTML() { return this._html; },
      querySelector: sel => parts[sel] || null,
    };
  };
  env.host = env.makeHost();
  // 走虚拟时钟：advance(ms) 把到点的定时器按顺序跑掉
  env.advance = async ms => {
    const end = env.now + ms;
    for (;;) {
      const due = env.timers.filter(t => t.at <= end).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      env.timers.splice(env.timers.indexOf(due), 1);
      env.now = due.at; due.fn();
      await tick();
    }
    env.now = end; await tick();
  };
  const sandbox = {
    console,
    Date: { now: () => env.now },
    setTimeout: (fn, ms) => { const id = ++env.seq; env.timers.push({ id, at: env.now + (ms || 0), fn }); return id; },
    clearTimeout: id => { const i = env.timers.findIndex(t => t.id === id); if (i >= 0) env.timers.splice(i, 1); },
    AbortController,
    Settings: { load: () => env.settings },
    navigator: { get onLine() { return env.online; } },
    document: { hidden: false, getElementById: id => (id === 'l-catchup' ? env.host : id === 'captions' ? env.caps : null) },
    AI: {
      // 分流：真的在 ai.js（textAI / write）。这里记下给 Claude 的那份材料，请求照样走下面的假 deepseekStream
      textAI: (s = env.settings) => (s.textProvider === 'claude' && s.claudeKey ? { id: 'claude', label: 'Claude', ready: true, need: '' } : { id: 'deepseek', label: 'DeepSeek', ready: !!String(s.deepseekKey || '').trim(), need: String(s.deepseekKey || '').trim() ? '' : s.claudeKey ? '先去设置里把「文字 AI 用哪家」换成 Claude' : '先去设置里填 DeepSeek key' }),
      write(id, params, ds) { env.asked.push({ id, params: typeof params === 'function' ? params() : params }); return this.deepseekStream(ds); },
      deepseekStream: opts => {
        env.calls.push(opts);
        return new Promise((resolve, reject) => {
          opts.resolve = resolve; opts.reject = reject;
          if (opts.signal) opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
      },
    },
    DB: {
      patch: async (store, id, fn) => {
        const cur = env.store.get(id);
        if (!cur) return null;
        const next = JSON.parse(JSON.stringify(cur));
        if (fn(next) === false) return next;
        env.store.set(id, next); env.patches.push({ store, id });
        return next;
      },
      put: async () => { throw new Error('不许用 DB.put 整条覆盖'); },
    },
  };
  env.CatchUp = vm.runInNewContext(src + '\nCatchUp', sandbox);
  return env;
}

// 一段正在录的假录音：confused() 和 live.js 里的一样，只记位置
function makeSess(over = {}) {
  const sess = Object.assign({
    record: { id: 'rec1', confused: [] }, course: { name: 'Financial Accounting' }, glossary: {}, draftEn: '', closed: false, saves: 0, sec: 100,
    segments: [
      { id: 'a', t: 5, en: 'Welcome back everyone.' },
      { id: 'b', t: 40, en: 'Depreciation spreads the cost of an asset over its useful life.' },
      { id: 'c', t: 70, en: 'The straight line method charges the same amount every year.' },
      { id: 'd', t: 95, en: 'Please read chapter five before Thursday.' },
    ],
    scheduleSave() { this.saves++; },
    confused() { const t = this.sec; this.record.confused.push({ t, near: 'near ' + t }); return t; },
  }, over);
  return sess;
}
const tap = (env, sess) => { const t = sess.confused(); return env.CatchUp.after(sess, t); };

(async () => {
  /* ====================================================================
     1. 不碰界面的小函数
     ==================================================================== */
  const { CatchUp } = makeEnv();
  same(CatchUp.cfg, { firstMs: 15000, totalMs: 30000, minGapMs: 10000, maxTokens: 400 }, '15 秒没结果就停、输出上限三百字左右');
  assert.equal(CatchUp.WINDOW_SEC, 90);

  // 能不能用
  assert.equal(CatchUp.usable({ deepseekKey: 'k' }, true), 'ok', '老设置里没有这个开关：默认开');
  assert.equal(CatchUp.usable({ deepseekKey: 'k', liveCatchup: true }, undefined), 'ok');
  assert.equal(CatchUp.usable({ deepseekKey: 'k', liveCatchup: false }, true), 'off');
  assert.equal(CatchUp.usable({ deepseekKey: '   ' }, true), 'nokey');
  assert.equal(CatchUp.usable({}, true), 'nokey');
  assert.equal(CatchUp.usable({ deepseekKey: 'k' }, false), 'offline');
  assert.equal(CatchUp.usable(null, true), 'off');
  assert.equal(CatchUp.usable({ claudeKey: 'k', textProvider: 'claude' }, true), 'ok', '只有 Claude key 也行');
  assert.equal(CatchUp.usable({ claudeKey: 'k' }, true), 'nokey', '填了 Claude key 但没换过去：不自动用');
  // 「课堂翻译不用 DeepSeek」和这个功能无关
  assert.equal(CatchUp.usable({ deepseekKey: 'k', blockClassDeepSeek: true }, true), 'ok');

  // 取最近 90 秒
  const segs = [
    { id: 's1', t: 100, en: 'Too old to matter.' },
    { id: 's2', t: 110, en: 'Exactly ninety seconds ago.' },
    { id: 's3', t: 150, en: '  Spaces   get\n squeezed. ' },
    { id: 's4', t: 160, en: '' },
    { id: 'g1', t: 170, gap: true, gapSecs: 20, en: '[About 20 秒 here were not transcribed…]', zh: '（…）' },
    { id: 's5', t: 195, en: 'Last full sentence.' },
  ];
  let r = CatchUp.recent(segs, 200, '  and the draft   half ');
  same(r.lines, [{ t: 110, en: 'Exactly ninety seconds ago.', id: 's2' }, { t: 150, en: 'Spaces get squeezed.', id: 's3' }, { t: 170, en: '（这里有一段因为断网没有转写出来）', gap: true }, { t: 195, en: 'Last full sentence.', id: 's5' }],
    '90 秒整的那句算在内，更早的不要；空句子跳过；断网空档换成一句说明');
  assert.equal(r.draft, 'and the draft half'); assert.equal(r.empty, false);
  assert.equal(r.key, 's2>s5#3|and the draft half');
  assert.equal(CatchUp.recent(segs, 201, '').lines[0].id, 's3', '再过 1 秒，那句就出了 90 秒');
  // 老师有没有讲新的话：多一句 / 半句变了，key 就变
  assert.notEqual(CatchUp.recent(segs.concat({ id: 's6', t: 199, en: 'New one.' }), 200, 'and the draft half').key, r.key);
  assert.notEqual(CatchUp.recent(segs, 200, 'and the draft half more').key, r.key);
  assert.equal(CatchUp.recent(segs, 200, 'and the draft   half').key, r.key);
  // 没有句子
  same(CatchUp.recent([], 50, ''), { lines: [], draft: '', empty: true, key: '|' });
  assert.equal(CatchUp.recent(undefined, 50, '').empty, true, '老数据 / 没有句子不报错');
  assert.equal(CatchUp.recent([{ id: 'x', t: 10, en: 'old' }], 500, '').empty, true, '最近 90 秒里什么都没有');
  assert.equal(CatchUp.recent([{ id: 'g', t: 480, gap: true, en: '[gap]' }], 500, '').empty, true, '只有断网空档：算没有内容');
  assert.equal(CatchUp.recent([], 50, 'only a draft').empty, false, '只有还没识别完的半句也能用');
  // 太长：留最后面的，至少留一句；半句最多 400 字
  const long = Array.from({ length: 40 }, (_, i) => ({ id: 'L' + i, t: 60 + i, en: ('w' + i + ' ').repeat(40).trim() }));
  r = CatchUp.recent(long, 100, 'x'.repeat(900));
  assert.ok(r.lines.length < 40 && r.lines.length >= 5, String(r.lines.length));
  assert.equal(r.lines[r.lines.length - 1].id, 'L39', '放不下时留最新的');
  assert.ok(r.lines.map(l => l.en).join('').length <= 2400);
  assert.equal(r.draft.length, 400);
  r = CatchUp.recent([{ id: 'huge', t: 90, en: 'a'.repeat(5000) + 'TAIL' }], 100, '');
  assert.equal(r.lines.length, 1); assert.equal(r.lines[0].en.length, 2400); assert.ok(r.lines[0].en.endsWith('TAIL'));
  // 没有 id 的老句子：用时间当记号
  assert.equal(CatchUp.recent([{ t: 95, en: 'no id' }], 100, '').key, 't95>t95#1|');

  // 术语：只带这段话里真出现过的，最多 8 个
  same(CatchUp.pickTerms({ Depreciation: '折旧', 'Straight Line': '直线法', Goodwill: '商誉', ab: '太短', Empty: '' }, 'the straight line method of depreciation'), ['Depreciation = 折旧', 'Straight Line = 直线法']);
  assert.equal(CatchUp.pickTerms(Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['term' + i, '词' + i])), Array.from({ length: 20 }, (_, i) => 'term' + i).join(' ')).length, 8);
  same(CatchUp.pickTerms(null, 'x'), []); same(CatchUp.pickTerms('oops', 'x'), []);

  // 提示词
  let p = CatchUp.prompt({ courseName: ' Financial  Accounting ', at: 200, draft: 'and the residual', glossary: { Depreciation: '折旧', Goodwill: '商誉' },
    lines: [{ t: 150, en: 'Depreciation spreads the cost.' }, { t: 170, en: '（这里有一段因为断网没有转写出来）', gap: true }, { t: 3700, en: 'Read chapter five.' }] });
  assert.equal(p.user, ['课程：Financial Accounting', '这门课的术语（转写里的错字按它纠正，译法照它来）：Depreciation = 折旧', '老师刚才说的（方括号里是录音时间）：',
    '[2:30] Depreciation spreads the cost.', '[2:50] （这里有一段因为断网没有转写出来）', '[1:01:40] Read chapter five.', '（下面是最后这半句，还没识别完，可能不准）', 'and the residual', '学生在 3:20 点了「没听懂」。'].join('\n'));
  for (const must of ['点了「没听懂」', '在讲：', '术语：', 'English（中文）', '要做的事：', '没有布置', '没听清：', '不许编', '不超过 4 行', '语音识别']) assert.ok(p.system.includes(must), '系统提示词要有：' + must);
  assert.equal(p.system, CatchUp.SYSTEM);
  p = CatchUp.prompt({ lines: [], draft: 'half a sentence', at: 12 });
  assert.equal(p.user, '老师刚才说的（方括号里是录音时间）：\n（这一分半钟里没有识别完整的句子）\n（下面是最后这半句，还没识别完，可能不准）\nhalf a sentence\n学生在 0:12 点了「没听懂」。', '没有课程、没有整句也拼得出来');

  // 收拾 AI 的回答
  assert.equal(CatchUp.tidy('在讲：折旧\n术语：Depreciation（折旧）'), '在讲：折旧\n术语：Depreciation（折旧）');
  assert.equal(CatchUp.tidy('## 要点\n\n- **在讲**：`折旧`\n* 术语：A（甲）\n1. 要做的事：没有布置\n2、没听清：无\r\n'), '要点\n在讲：折旧\n术语：A（甲）\n要做的事：没有布置\n没听清：无');
  assert.equal(CatchUp.tidy('1.5 倍余额递减法\n3) 第三点'), '1.5 倍余额递减法\n第三点', '「1.5 倍」不是列表编号，不能削掉');
  assert.equal(CatchUp.tidy('```\n在讲：x\n```'), '在讲：x');
  assert.equal(CatchUp.tidy('术语：__init__（构造方法）；snake_case（下划线命名）'), '术语：__init__（构造方法）；snake_case（下划线命名）', '下划线是课上的内容，不能当加粗记号削掉');
  assert.equal(CatchUp.tidy(Array.from({ length: 9 }, (_, i) => '第' + i + '行').join('\n')).split('\n').length, 6, '最多 6 行');
  const big = CatchUp.tidy('讲'.repeat(900));
  assert.equal(big.length, 321); assert.ok(big.endsWith('…'), '太长：截到三百来字并标「…」');
  assert.equal(CatchUp.tidy('在讲：写到一半，', true), '在讲：写到一半…', '被掐断的回答末尾标「…」');
  assert.equal(CatchUp.tidy('在讲：完整的一句。'), '在讲：完整的一句。');
  assert.equal(CatchUp.tidy('  \n\n '), ''); assert.equal(CatchUp.tidy(null), ''); assert.equal(CatchUp.tidy(undefined, true), '');
  assert.equal(CatchUp.tidy('<img src=x onerror=alert(1)>'), '<img src=x onerror=alert(1)>', '不负责转义：卡片只用 textContent 放字（下面第 2 部分验证）');

  // 要不要新发请求
  assert.equal(CatchUp.decide(null, 0, 'k'), 'new');
  assert.equal(CatchUp.decide({ status: 'wait', startedAt: 0, key: 'k' }, 99999, 'other'), 'join');
  assert.equal(CatchUp.decide({ status: 'write', startedAt: 0, key: 'k' }, 99999, 'other'), 'join');
  assert.equal(CatchUp.decide({ status: 'done', startedAt: 1000, key: 'k' }, 10999, 'other'), 'again', '10 秒内不再问');
  assert.equal(CatchUp.decide({ status: 'done', startedAt: 1000, key: 'k' }, 11000, 'other'), 'new');
  assert.equal(CatchUp.decide({ status: 'done', startedAt: 1000, key: 'k' }, 999999, 'k'), 'again', '老师没讲新的话：不重复花钱');
  assert.equal(CatchUp.decide({ status: 'fallback', startedAt: 1000, key: 'k' }, 10999, 'k'), 'again');
  assert.equal(CatchUp.decide({ status: 'fallback', startedAt: 1000, key: 'k' }, 11000, 'k'), 'new', '上次没成：过了 10 秒可以再试');

  // 报错说人话
  assert.ok(CatchUp.why({ status: 401 }).includes('key')); assert.ok(CatchUp.why({ status: 402 }).includes('余额'));
  assert.ok(CatchUp.why({ status: 429 }).includes('太忙')); assert.ok(CatchUp.why({ net: true }).includes('连不上'));
  for (const e of [{ status: 401 }, { status: 403 }, { status: 402 }, { status: 429 }, { net: true }, new Error('Load failed'), null]) assert.ok(/[\u4e00-\u9fff]/.test(CatchUp.why(e)) && !/Load failed/.test(CatchUp.why(e)));
  // 用 Claude 时说的是 Claude；没额度了（自己设的每月上限、或者 Claude 那边说没了）要说清楚下一步：填 DeepSeek key
  const cl = o => CatchUp.why({ provider: 'claude', ...o });
  for (const o of [{ status: 401 }, { status: 402 }, { status: 403 }, { status: 429 }, { status: 529 }, { net: true }, { capped: true, status: 0 }, { out: true, status: 402 }]) assert.ok(cl(o).includes('Claude') && !/DeepSeek (不认|账户|这会儿)/.test(cl(o)), cl(o));
  for (const o of [{ capped: true }, { out: true, status: 400 }, { out: true, status: 402 }, { out: true, status: 429 }]) assert.match(cl(o), /额度用完了.*填一个 DeepSeek key/); assert.match(cl({ status: 529 }), /太忙/);
  assert.equal(cl({ out: true, status: 402, partial: '- 在讲', message: 'Claude 写到一半说额度用完了，这次没写完。现在由 DeepSeek 顶着，再试一次就由它来写。' }), 'Claude 写到一半没额度了，再点一次就由 DeepSeek 来写。', 'DeepSeek key 填了的，不能又叫人去填');
  console.log('OK 取最近 90 秒的句子、术语、提示词、收拾回答、要不要新发请求、报错说人话');

  /* ====================================================================
     2. 卡片的流程
     ==================================================================== */
  // ---- 没填 key / 关掉 / 断网 / 页面上没有放卡片的地方：什么都不做 ----
  for (const [name, mod] of [['没填 key', e => { e.settings.deepseekKey = ''; }], ['设置里关了', e => { e.settings.liveCatchup = false; }], ['断着网', e => { e.online = false; }], ['页面上没有卡片的位置', e => { e.host = null; }]]) {
    const e = makeEnv(); mod(e);
    const host = e.host, s = makeSess();
    assert.equal(tap(e, s), false, name);
    assert.equal(e.calls.length, 0, name + '：不发请求');
    assert.equal(s.record.confused.length, 1, name + '：位置照记');
    assert.equal(e.timers.length, 0, name + '：不留定时器');
    if (host) { assert.equal(host.hidden, true, name + '：不出卡片'); assert.equal(host._html, ''); }
    assert.equal(e.CatchUp.state(), null);
  }

  // ---- 正常：出字、写完、存到记录上、收起 ----
  let env = makeEnv(), sess = makeSess({ draftEn: 'so the carrying amount', glossary: { Depreciation: '折旧' } });
  env.CatchUp.mount(sess);
  assert.equal(env.host.hidden, true, '没点之前不出卡片');
  assert.equal(tap(env, sess), true);
  assert.equal(env.calls.length, 1);
  let call = env.calls[0];
  assert.equal(call.purpose, 'catchup', '用量单独记一项'); assert.equal(call.thinking, false); assert.equal(call.maxTokens, 400);
  assert.ok(call.signal && !call.signal.aborted); assert.ok(!call.json);
  assert.equal(call.system, env.CatchUp.SYSTEM);
  assert.ok(call.user.includes('[0:40] Depreciation spreads the cost') && call.user.includes('[1:35] Please read chapter five before Thursday.') && call.user.includes('so the carrying amount') && call.user.includes('学生在 1:40 点了「没听懂」'), call.user);
  assert.ok(!call.user.includes('Welcome back everyone'), '90 秒以前的不带');
  assert.ok(call.user.includes('Depreciation = 折旧'));
  assert.ok(!call.user.includes('test-key-not-real') && !call.system.includes('test-key-not-real'), '提示词里不能带 key');
  assert.equal(env.host.hidden, false); assert.equal(env.host.className, 'catchup cu-wait');
  assert.ok(env.host._html.includes('data-cu-close') && env.host._html.includes('收起') && env.host._html.includes('1:40 记下了') && env.host._html.includes('正在看老师刚才'), env.host._html);
  assert.equal(env.caps.scrollTop, 500, '正跟着看最新一句：卡片出来后字幕贴回底部');
  assert.equal(sess.saves, 0, '还没结果：不另外催保存');
  call.onText('在讲：');
  assert.equal(env.host.className, 'catchup cu-write'); assert.equal(env.host.parts['.cu-text'].textContent, '在讲：');
  call.onText('在讲：**折旧**是把成本摊到使用年限\n- 术语：Depreciation（折旧）');
  assert.equal(env.host.parts['.cu-text'].textContent, '在讲：折旧是把成本摊到使用年限\n术语：Depreciation（折旧）', '出字的时候就收拾好');
  assert.ok(!sess.record.confused[0].catchup, '没写完不存');
  const answer = '在讲：折旧是把成本摊到使用年限\n术语：Depreciation（折旧）\n要做的事：周四前读第五章';
  call.onFinish('stop'); call.resolve(answer); await tick();
  assert.equal(env.host.className, 'catchup cu-done'); assert.equal(env.host.parts['.cu-text'].textContent, answer);
  assert.ok(env.host._html.includes('可能有错') && env.host._html.includes('没听懂的地方'));
  assert.equal(sess.record.confused[0].catchup, answer, '存到这一次「没听懂」的记录上');
  assert.equal(sess.record.confused[0].near, 'near 100', '原来记的东西不动');
  assert.equal(sess.saves, 1, '让录音照常的定时保存带上它'); assert.equal(env.patches.length, 0, '录音中不另外写库');
  assert.equal(env.timers.length, 0, '写完以后不留定时器');
  // 过了 30 秒也不会把写好的卡片改成超时
  await env.advance(40000);
  assert.equal(env.host.className, 'catchup cu-done');
  // 自己往回翻着看的时候，不把字幕拽回底部
  env.caps.scrollTop = 120; env.caps._live.follow = false;
  // 收起：不整张拿掉，留一条细条（2.9.0 审查 UX-4：以前收起后上课期间没法再打开，只能再点一次「没听懂」多花一次钱）
  const press = what => env.host.onclick({ target: { closest: sel => (sel === what ? {} : null) } });
  press('[data-cu-close]');
  assert.equal(env.host.hidden, false, '收起以后还留着一条'); assert.equal(env.host.className, 'catchup cu-min');
  assert.ok(env.host._html.includes('data-cu-open') && env.host._html.includes('展开') && env.host._html.includes('1:40 中文要点') && !env.host._html.includes('cu-body'), env.host._html);
  assert.ok(!env.host._html.includes('折旧'), '细条上不放正文');
  assert.equal(env.caps.scrollTop, 120);
  env.host.onclick({ target: { closest: () => null } });   // 点在别处：没反应
  assert.equal(env.host.className, 'catchup cu-min');
  // 点细条：原样展开，不发新请求、不多记位置
  press('[data-cu-open]');
  assert.equal(env.host.className, 'catchup cu-done'); assert.equal(env.host.parts['.cu-text'].textContent, answer);
  assert.equal(env.calls.length, 1, '展开不用再问一次'); assert.equal(sess.record.confused.length, 1, '展开不多记位置');
  // 再收起，点 ×：整条关掉
  press('[data-cu-close]'); press('[data-cu-gone]');
  assert.equal(env.host.hidden, true); assert.equal(env.host._html, ''); assert.equal(env.caps.scrollTop, 120);
  // 老师没讲新的话（哪怕过了很久）再点：把刚才那张亮出来，不重复请求；这一次的位置上也有这段中文
  sess.sec = 130;
  assert.equal(tap(env, sess), true);
  assert.equal(env.calls.length, 1); assert.equal(env.host.hidden, false); assert.equal(env.host.parts['.cu-text'].textContent, answer);
  assert.equal(sess.record.confused[1].catchup, answer); assert.equal(sess.saves, 2);
  // 2.9.0 审查 R3-07：没有新发请求的那一下，标题上要看得出这次也记上了（两个时间都写着）
  assert.ok(env.host._html.includes('❓ 1:40、2:10 都记下了 · 老师刚才在讲'), env.host._html);
  // 老师讲了新的话、也过了 10 秒：重新问
  sess.segments.push({ id: 'e', t: 128, en: 'Now the reducing balance method.' });
  assert.equal(tap(env, sess), true);
  assert.equal(env.calls.length, 2); assert.equal(env.host.className, 'catchup cu-wait');
  assert.ok(env.calls[1].user.includes('Now the reducing balance method.'));
  // 切到别的页面再回来（页面重画，换了一个新的框）：卡片接着显示，回答到了照样落在新框里
  env.host = env.makeHost(); env.CatchUp.mount(sess);
  assert.equal(env.host.hidden, false); assert.equal(env.host.className, 'catchup cu-wait');
  env.calls[1].resolve('在讲：余额递减法'); await tick();
  assert.equal(env.host.parts['.cu-text'].textContent, '在讲：余额递减法'); assert.equal(sess.record.confused[2].catchup, '在讲：余额递减法');
  // 换了一段录音（另一个页面上的框）：旧卡片不显示
  env.host = env.makeHost(); env.CatchUp.mount(makeSess());
  assert.equal(env.host.hidden, true);
  console.log('OK 出字、写完存到「没听懂」的记录上、收起、没讲新的话不重复请求、页面重画后接着显示');

  // ---- 连点：上一个还没回来，不重复请求，位置照记，结果两次都有 ----
  env = makeEnv(); sess = makeSess(); env.CatchUp.mount(sess);
  tap(env, sess); sess.sec = 101; tap(env, sess); sess.sec = 103; sess.segments.push({ id: 'z', t: 102, en: 'More words.' }); tap(env, sess);
  assert.equal(env.calls.length, 1, '连点三次只发一次请求');
  assert.equal(sess.record.confused.length, 3, '位置照记');
  assert.ok(env.host._html.includes('❓ 1:40、1:41、1:43 都记下了'), '搭车的几次都写在标题上：' + env.host._html);
  env.calls[0].onText('在讲：甲'); sess.sec = 104; tap(env, sess);
  assert.equal(env.calls.length, 1, '正在出字时再点也不重复请求');
  env.calls[0].resolve('在讲：甲乙'); await tick();
  same(sess.record.confused.map(c => c.catchup), ['在讲：甲乙', '在讲：甲乙', '在讲：甲乙', '在讲：甲乙']);
  // 刚写完 10 秒内又点（老师讲了新的话）：还是不重复请求
  await env.advance(5000); sess.sec = 110; sess.segments.push({ id: 'y', t: 108, en: 'Even more words.' });
  tap(env, sess);
  assert.equal(env.calls.length, 1); assert.equal(sess.record.confused[4].catchup, '在讲：甲乙');
  await env.advance(5001); sess.sec = 116; tap(env, sess);
  assert.equal(env.calls.length, 2, '过了 10 秒、老师又讲了新的：才再问一次');
  console.log('OK 连点不重复请求，位置照记');

  // ---- 15 秒没结果：停下，卡片退回，位置还在；迟到的回答不算 ----
  env = makeEnv(); sess = makeSess(); env.CatchUp.mount(sess);
  tap(env, sess); call = env.calls[0];
  await env.advance(14999);
  assert.equal(env.host.className, 'catchup cu-wait'); assert.equal(call.signal.aborted, false);
  await env.advance(1);
  assert.equal(call.signal.aborted, true, '到 15 秒把请求停掉');
  assert.equal(env.host.className, 'catchup cu-fallback');
  assert.equal(env.host.parts['.cu-msg'].textContent, '等了 15 秒还没有结果（网络可能有点慢）。已经记下位置，下课后可以在回看页用中文重讲。');
  assert.ok(env.host._html.includes('位置记下了') && !env.host._html.includes('正在看老师刚才'));
  call.onText('在讲：迟到的'); call.resolve('在讲：迟到的'); await tick();
  assert.equal(env.host.className, 'catchup cu-fallback'); assert.equal(env.host.parts['.cu-text'].textContent, '');
  assert.ok(!sess.record.confused[0].catchup, '超时的不存'); assert.equal(sess.record.confused.length, 1); assert.equal(sess.saves, 0);
  assert.equal(env.timers.length, 0);
  // 超时以后再点（离上次发请求早就过了 10 秒）：可以再试一次
  sess.sec = 118; tap(env, sess); assert.equal(env.calls.length, 2); assert.equal(env.host.className, 'catchup cu-wait');
  // 已经在出字，但一直写不完：到 30 秒停，半截留在卡片上、不存
  env.calls[1].onText('在讲：写了一半');
  await env.advance(13000); assert.equal(env.host.className, 'catchup cu-write', '已经在出字：过了第一个 15 秒不算超时');
  await env.advance(17001);
  assert.equal(env.calls[1].signal.aborted, true); assert.equal(env.host.className, 'catchup cu-fallback');
  assert.equal(env.host.parts['.cu-text'].textContent, '在讲：写了一半');
  assert.equal(env.host.parts['.cu-msg'].textContent, '网络太慢，只写到这里。已经记下位置，下课后可以在回看页用中文重讲。');
  assert.ok(sess.record.confused.every(c => !c.catchup), '没写完的不存');
  console.log('OK 15 秒没结果停下并退回，出字后最多写到 30 秒，没写完的不存');

  // ---- Claude「快的」那一档换成了会先想再写的模型：说了在想，就多等到 30 秒，话也不能怪网络 ----
  env = makeEnv(); sess = makeSess(); env.CatchUp.mount(sess); tap(env, sess); call = env.calls[0];
  assert.ok(env.host._html.includes('正在看老师刚才'));
  await env.advance(3000); call.onThinking(''); call.onThinking('');
  assert.ok(env.host._html.includes('AI 正在想') && !env.host._html.includes('正在看老师刚才'), env.host._html);
  await env.advance(26000); assert.equal(env.host.className, 'catchup cu-wait', '在想：过了 15 秒不掐断'); assert.equal(call.signal.aborted, false);
  await env.advance(1000);
  assert.equal(call.signal.aborted, true); assert.equal(env.host.className, 'catchup cu-fallback');
  assert.equal(env.host.parts['.cu-msg'].textContent, 'AI 想了 30 秒还没写出来。想快一点，下课后去「设置」把 Claude「快的」那一档换回 Haiku 5.5。已经记下位置，下课后可以在回看页用中文重讲。');
  call.onThinking(''); assert.equal(env.timers.length, 0, '停了以后再来的动静不算');
  // 想完写得出来：照常写完、存下来
  sess.sec = 140; sess.segments.push({ id: 'q', t: 138, en: 'Another new sentence.' }); tap(env, sess); call = env.calls[1];
  call.onThinking(''); await env.advance(20000); call.onText('在讲：想好了'); assert.equal(env.host.className, 'catchup cu-write');
  call.resolve('在讲：想好了再写'); await tick();
  assert.equal(env.host.className, 'catchup cu-done'); assert.equal(sess.record.confused[1].catchup, '在讲：想好了再写');
  // 想完写了一半到点：不说网络慢
  sess.sec = 200; sess.segments.push({ id: 'r', t: 198, en: 'Yet another sentence.' }); tap(env, sess); call = env.calls[2];
  call.onThinking(''); await env.advance(28000); call.onText('在讲：半截'); await env.advance(2001);
  assert.equal(env.host.parts['.cu-msg'].textContent, '时间到了，只写到这里。已经记下位置，下课后可以在回看页用中文重讲。');
  // 等到一半 Claude 说没额度、换 DeepSeek 从头写：等第一个字的 15 秒重新算，不说「正在想」
  {
    const env = makeEnv(), sess = makeSess(); tap(env, sess); env.calls[0].onThinking(''); await env.advance(14000);
    env.calls[0].onSwitch(); assert.ok(env.host._html.includes('正在看老师刚才') && !env.host._html.includes('正在想')); await env.advance(14000); assert.ok(!env.calls[0].signal.aborted, '换了以后还在等');
    env.calls[0].onText('重点是折旧。'); env.calls[0].resolve('重点是折旧。'); await env.advance(10); assert.equal(sess.record.confused[0].catchup, '重点是折旧。');
    const e2 = makeEnv(); tap(e2, makeSess()); await e2.advance(1000); e2.calls[0].onSwitch(); await e2.advance(15100); assert.ok(e2.calls[0].signal.aborted, '换了也不无限等');
  }
  console.log('OK 会先想再写的模型：说「正在想」、多等到 30 秒，超时不怪网络；中途换成 DeepSeek 时间重新算');

  // ---- 接口报错 / 中途断了 / 返回空的 ----
  for (const [err, want] of [[{ status: 401 }, 'DeepSeek 不认现在这个 key'], [{ status: 402 }, '余额不足'], [Object.assign(new Error('Load failed'), { net: true }), '连不上 DeepSeek'], [new TypeError('boom'), '这次没能写出中文要点。']]) {
    env = makeEnv(); sess = makeSess(); env.CatchUp.mount(sess);
    tap(env, sess); env.calls[0].reject(err); await tick();
    assert.equal(env.host.className, 'catchup cu-fallback');
    const msg = env.host.parts['.cu-msg'].textContent;
    assert.ok(msg.includes(want) && msg.endsWith(env.CatchUp.LATER) && !/Load failed|boom/.test(msg), msg);
    assert.ok(!sess.record.confused[0].catchup); assert.equal(env.timers.length, 0, '报错以后不留定时器');
  }
  // 刚报过错，10 秒内再点：不再发（卡片还是那句说明，位置照记）；过了 10 秒再点：再试一次
  await env.advance(2000); sess.sec = 103; assert.equal(tap(env, sess), true);
  assert.equal(env.calls.length, 1); assert.equal(env.host.className, 'catchup cu-fallback'); assert.equal(sess.record.confused.length, 2);
  await env.advance(8000); sess.sec = 111; tap(env, sess);
  assert.equal(env.calls.length, 2); assert.equal(env.host.className, 'catchup cu-wait');
  env = makeEnv(); sess = makeSess(); env.CatchUp.mount(sess);
  tap(env, sess); env.calls[0].onText('在讲：一半'); env.calls[0].reject(Object.assign(new Error('x'), { net: true })); await tick();
  assert.equal(env.host.parts['.cu-text'].textContent, '在讲：一半'); assert.equal(env.host.parts['.cu-msg'].textContent, '写到一半断了。' + env.CatchUp.LATER);
  assert.ok(!sess.record.confused[0].catchup);
  env = makeEnv(); sess = makeSess(); env.CatchUp.mount(sess);
  tap(env, sess); env.calls[0].onText('  \n'); assert.equal(env.host.className, 'catchup cu-wait', '只来了空白：还算在等');
  env.calls[0].resolve(' \n '); await tick();
  assert.equal(env.host.className, 'catchup cu-fallback'); assert.ok(env.host.parts['.cu-msg'].textContent.startsWith('这次没能写出中文要点。'));
  // 被字数上限掐断：末尾标「…」，照样存
  env = makeEnv(); sess = makeSess(); env.CatchUp.mount(sess);
  tap(env, sess); env.calls[0].onFinish('length'); env.calls[0].resolve('在讲：折旧，'); await tick();
  assert.equal(sess.record.confused[0].catchup, '在讲：折旧…');
  // 最近 90 秒什么都没转写出来：不发请求，说明白
  env = makeEnv(); sess = makeSess({ segments: [{ id: 'a', t: 5, en: 'Long ago.' }], sec: 400 }); env.CatchUp.mount(sess);
  assert.equal(tap(env, sess), true); assert.equal(env.calls.length, 0);
  assert.equal(env.host.parts['.cu-msg'].textContent, '刚才这一两分钟还没有转写出文字，没法总结。' + env.CatchUp.LATER);
  assert.equal(env.timers.length, 0);
  console.log('OK 接口报错、中途断开、返回空白、没有可总结的内容：卡片都有着落，不卡在「正在看」');

  // ---- AI 写的字只当文字，不当网页代码 ----
  env = makeEnv(); sess = makeSess({ course: { name: '<b>课</b>' } }); env.CatchUp.mount(sess);
  tap(env, sess); const evil = '在讲：<img src=x onerror="window.__xss=1"><script>1</script>';
  env.calls[0].onText(evil); env.calls[0].resolve(evil); await tick();
  assert.equal(env.host.parts['.cu-text'].textContent, evil);
  assert.ok(!env.host._html.includes('<img') && !env.host._html.includes('<script') && !env.host._html.includes('onerror'), 'AI 的字不能进 innerHTML');

  // ---- 录音已经收尾（最后一次存盘在路上）回答才到：等存盘落地，再只把这个字段补进库 ----
  env = makeEnv(); sess = makeSess(); env.CatchUp.mount(sess);
  tap(env, sess); sess.sec = 102; tap(env, sess);
  let landed; sess.closed = true; sess.finalWrite = new Promise(res => { landed = res; });
  sess.scheduleSave = () => { throw new Error('录音收尾以后不该再催它保存'); };
  sess.record.confused.push({ t: 102, near: '同一秒里又点了一次，但没搭上这次请求' }, { t: 300, near: '别的' });
  env.store.set('rec1', { id: 'rec1', title: '回看页改过的标题', confused: [{ t: 100, near: 'near 100' }, { t: 102, near: 'near 102', catchup: '库里已经有的' }, { t: 102, near: '同一秒里又点了一次，但没搭上这次请求' }, { t: 300, near: '别的' }], segments: [{ id: 'a' }] });
  env.calls[0].resolve('在讲：收尾后才到'); await tick(); await tick();
  assert.equal(env.patches.length, 0, '最后一次存盘还没落地：先等着');
  landed(); await tick(); await tick();
  assert.equal(env.patches.length, 1);
  same(env.store.get('rec1'), { id: 'rec1', title: '回看页改过的标题', confused: [{ t: 100, near: 'near 100', catchup: '在讲：收尾后才到' }, { t: 102, near: 'near 102', catchup: '库里已经有的' }, { t: 102, near: '同一秒里又点了一次，但没搭上这次请求' }, { t: 300, near: '别的' }], segments: [{ id: 'a' }] },
    '只补这次请求对应的、还没有中文要点的那一条（同一秒的另一条不沾光），别的字段一个不动');
  // 录音记录已经被删了：不写回去，也不报错
  env = makeEnv(); sess = makeSess(); env.CatchUp.mount(sess);
  tap(env, sess); sess.closed = true; sess.finalWrite = Promise.reject(new Error('存盘失败'));
  env.calls[0].resolve('在讲：没地方存'); await tick(); await tick(); await tick();
  assert.equal(env.patches.length, 0); assert.equal(env.store.size, 0);
  console.log('OK AI 的字不进 innerHTML；录音收尾后才到的回答只补这一个字段；记录被删了不写回去');
})().catch(e => { console.error(e); process.exitCode = 1; });
