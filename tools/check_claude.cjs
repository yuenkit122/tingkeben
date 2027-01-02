/* 仅使用 Node 自带模块和假数据：假的 fetch / localStorage / 时钟，不联网、不需要 API key。
   用真的 prompts-claude.js + ai.js + claude.js 验证 Claude 这条通道：
     1. 请求长什么样、流式事件怎么读、各种停止原因
     2. 取消、断网、限流、各种报错：话说得对不对，已经写出来的字丢没丢，报错里有没有漏出 key
     3. 价格、记账、80% 提醒、上限、并发
     4. 「现在用哪家」的判断、设置默认值、密钥同步名单
   不衡量真实模型写得好不好，也不能证明真接口就是这样回的。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const src = read('claude.js');
const KEY = 'fake-claude-key-for-test';
const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-9, `${msg || ''} 得到 ${a}，应为 ${b}`);
const same = (a, b, msg) => assert.equal(JSON.stringify(a), JSON.stringify(b), msg);
const tick = () => new Promise(r => setImmediate(r));

assert.ok(!/\(\?<[=!]/.test(src), 'claude.js 里不能有正则 lookbehind（老 iPadOS 解析不了）');
for (const f of ['claude.js', 'tools/check_claude.cjs']) assert.ok(!/sk-[A-Za-z0-9]{6,}/.test(read(f)), f + ' 里不能有像 key 的字串');
assert.ok(!/console\./.test(src), 'claude.js 不往控制台写东西（免得把请求内容或 key 带出去）');

/* ---------- 假环境 ---------- */
const enc = new TextEncoder();
const sse = o => `event: ${o.type}\ndata: ${JSON.stringify(o)}\n\n`;
const start = (usage = { input_tokens: 1000, output_tokens: 1 }) => sse({ type: 'message_start', message: { id: 'msg_test', type: 'message', role: 'assistant', content: [], usage } });
const open = (index, type) => sse({ type: 'content_block_start', index, content_block: type === 'text' ? { type, text: '' } : { type, thinking: '', signature: '' } });
const say = (index, text) => sse({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });
const think = (index, thinking) => sse({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } });
const shut = index => sse({ type: 'content_block_stop', index });
const end = (stop_reason, usage = { output_tokens: 200 }, more) => sse({ type: 'message_delta', delta: { stop_reason, ...more }, usage }) + sse({ type: 'message_stop' });
const PING = sse({ type: 'ping' });
const reply = (text, stop, usage) => [start(), open(0, 'text'), say(0, text), shut(0), end(stop || 'end_turn', usage)];
const boom = Symbol('断网');

function body(chunks, signal) {
  let i = 0;
  return new ReadableStream({
    start(c) { if (signal) signal.addEventListener('abort', () => { try { c.error(Object.assign(new Error('aborted'), { name: 'AbortError' })); } catch (e) {} }); },
    async pull(c) {
      await tick();
      if (i >= chunks.length) { c.close(); return; }
      const x = chunks[i++];
      if (x === boom) { c.error(new TypeError('network error')); return; }
      if (typeof x === 'function') { await x(); return; }
      c.enqueue(typeof x === 'string' ? enc.encode(x) : x);
    },
  }, { highWaterMark: 0 });
}
const bad = (status, error, headers) => () => new Response(JSON.stringify({ type: 'error', error, request_id: 'req_test' }), { status, headers });

function makeEnv({ settings = {}, script = [], store = {}, broken = false } = {}) {
  // 主力固定成 Sonnet：这里的账都是按它的单价手算的。默认是哪个型号另有一段专门查
  const env = { settings: { claudeKey: KEY, textProvider: 'claude', claudeBudget: 100, claudeMain: 'claude-sonnet-5-6', ...settings }, script: [...script], calls: [], toasts: [], waits: [], store: { ...store } };
  const box = {
    console, TextDecoder, TextEncoder, AbortController, Response, Date, Promise,
    // 等待只记下多久，实际缩成千分之一，测试不用真等
    setTimeout: (fn, ms) => { if (ms < 100000) env.waits.push(ms); return setTimeout(fn, ms >= 100000 ? 1e8 : ms / 1000); },
    clearTimeout,
    localStorage: { getItem: k => (k in env.store ? env.store[k] : null), setItem: (k, v) => { if (broken) throw new Error('QuotaExceeded'); env.store[k] = String(v); } },
    Settings: { load: () => env.settings },
    toast: (t, ms) => env.toasts.push(t),
    fetch: async (url, o) => {
      env.calls.push({ url, ...o, json: JSON.parse(o.body) });
      if (o.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      const s = env.script.length > 1 ? env.script.shift() : env.script[0];
      if (typeof s === 'function') return s(o);
      return new Response(body(s, o.signal), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
  };
  vm.createContext(box);
  const all = vm.runInContext([read('prompts-claude.js'), read('ai.js'), src, ';({ Claude, AI, ClaudePrompts })'].join('\n'), box);
  return Object.assign(env, all, { box });
}
// 跑一次，把回调都记下来
async function go(env, opts = {}, id = 'my_notes', params = { text: '手写', courseName: '会计' }) {
  const log = [], out = { log, texts: [] };
  const o = { purpose: 'notes', onText: t => { out.texts.push(t); log.push('text'); }, onThinking: t => log.push('think:' + t), onAlive: () => log.push('alive'), onFinish: (why, info) => { log.push('finish:' + why); out.info = info; }, ...opts };
  try { out.text = await env.Claude.run(id, params, o); } catch (e) { out.err = e; }
  if (out.err) for (const k of ['message', 'detail', 'partial']) assert.ok(!String(out.err[k] || '').includes(KEY), '报错里不能带出 key：' + k);
  return out;
}
const spent = env => env.Claude.budget().spent;
const ledger = env => Object.values(JSON.parse(env.store['tingkeben.costs'] || '{}'))[0] || {};

(async () => {
  /* ---------- 1. 请求和正常的一次 ---------- */
  {
    // 中文字故意从中间劈开、行尾用 \r\n、最后没有换行：都要读得对
    const whole = enc.encode([start({ input_tokens: 1000, cache_read_input_tokens: 2000, cache_creation_input_tokens: 400, output_tokens: 1 }), PING, open(0, 'thinking'), think(0, ''), think(0, ''), shut(0), open(1, 'text'), say(1, '资产'), say(1, '等于负债加权益')].join('').replace(/\n/g, '\r\n'));
    const cut = whole.length - 40, tail = (shut(1) + end('end_turn', { output_tokens: 300 })).trimEnd();
    const env = makeEnv({ script: [[whole.slice(0, 7), whole.slice(7, cut), whole.slice(cut), tail]] });
    const r = await go(env, { purpose: 'recap' });
    assert.equal(r.text, '资产等于负债加权益');
    same(r.texts, ['资产', '资产等于负债加权益'], 'onText 给的是到现在为止的全文');
    assert.ok(r.log.indexOf('alive') < r.log.indexOf('text') && r.log.includes('think:'), '只有心跳、思考增量是空的，也要报「有动静」：' + r.log);
    assert.equal(r.log.at(-1), 'finish:stop');
    same(r.info, { model: 'claude-sonnet-5-6', usd: r.info.usd, usage: { in: 1000, read: 2000, write: 400, out: 300 } });
    const c = env.calls[0];
    assert.equal(c.url, 'https://api.anthropic.com/v1/messages'); assert.equal(c.method, 'POST');
    same(c.headers, { 'content-type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' });
    assert.ok(c.json.stream === true && !c.body.includes(KEY) && !('temperature' in c.json), 'key 只在请求头里；不带新模型不认的参数');
    console.log('OK 正常一次：请求头、分块边界、心跳、空的思考增量、正文按类型取');
  }

  /* ---------- 2. 停止原因 ---------- */
  {
    let env = makeEnv({ script: [reply('写到一半', 'max_tokens')] });
    let r = await go(env);
    assert.ok(r.log.includes('finish:length') && r.text.startsWith('写到一半') && r.text.endsWith(env.AI.CUT_NOTE) && r.texts.at(-1) === r.text, '笔记被掐断：和 DeepSeek 一样在末尾说明');
    env = makeEnv({ script: [reply('{"tldr":"半截', 'max_tokens')] });
    r = await go(env, { purpose: 'brief' }, 'brief', { courseName: 'x', transcript: '[0:01] hi' });
    assert.equal(r.text, '{"tldr":"半截', '要 JSON 的不往里加提示'); assert.ok(r.log.includes('finish:length'));

    // 要 JSON 的取最后一个文字块
    env = makeEnv({ script: [[start(), open(0, 'text'), say(0, '先说一句'), shut(0), open(1, 'text'), say(1, '{"a":1}'), shut(1), end('end_turn')]] });
    assert.equal((await go(env, {}, 'level', { name: 'a', text: 'b' })).text, '{"a":1}');
    env = makeEnv({ script: [[start(), open(0, 'text'), say(0, '前半'), shut(0), open(1, 'text'), say(1, '后半'), shut(1), end('end_turn')]] });
    assert.equal((await go(env)).text, '前半后半', '长文有几块就接起来');

    // 安全检查拦下：一个字没写 / 写了一半
    env = makeEnv({ script: [[start(), end('refusal', { output_tokens: 0 }, { stop_details: { category: 'bio', explanation: 'policy' } })]] });
    r = await go(env);
    assert.ok(r.err.refusal && /安全检查.*拦下了/.test(r.err.message) && r.err.detail === 'bio：policy' && r.log.includes('finish:refusal') && env.calls.length === 1);
    env = makeEnv({ script: [reply('写了一半', 'refusal')] });
    r = await go(env);
    assert.ok(r.err.refusal && r.err.partial === '写了一半' && /没写完/.test(r.err.message));

    // 格式没对上：丢掉重发一次；两次都不行才报错；两次的钱都要记
    env = makeEnv({ script: [reply('{"坏', 'schema_enforcement_failed'), reply('{"level":"easy"}')] });
    r = await go(env, {}, 'level', { name: 'a', text: 'b' });
    assert.equal(r.text, '{"level":"easy"}'); assert.equal(env.calls.length, 2); same(env.calls[0].json, env.calls[1].json, '原样重发');
    assert.equal(r.log.filter(x => /^finish/.test(x)).length, 1, '丢掉的那次不报写完');
    assert.equal(ledger(env).claude.calls, 2); near(spent(env), 2 * (1000 * 2 + 200 * 10) / 1e6);
    env = makeEnv({ script: [reply('{"坏', 'schema_enforcement_failed')] });
    r = await go(env, {}, 'level', { name: 'a', text: 'b' });
    assert.ok(r.err.schema && /连着两次/.test(r.err.message) && env.calls.length === 2, '最多重发一次');

    // 想太久，正文一个字没有 / 就是没内容
    env = makeEnv({ script: [[start(), open(0, 'thinking'), think(0, ''), shut(0), end('max_tokens')]] });
    r = await go(env); assert.ok(/用在思考上/.test(r.err.message) && r.log.includes('finish:length'));
    env = makeEnv({ script: [[start(), end('end_turn')]] });
    assert.match((await go(env)).err.message, /没有返回内容/);
    console.log('OK 停止原因：写完、掐断、拦下、格式失败重发一次、空回答');
  }

  /* ---------- 3. 取消、断网：已经写出来的字不能丢 ---------- */
  {
    let ctl = new AbortController();
    let env = makeEnv({ script: [[start(), open(0, 'text'), say(0, '已经写出来的字'), async () => { await tick(); ctl.abort(); }, say(0, '不该再出现')]] });
    let r = await go(env, { signal: ctl.signal });
    assert.ok(r.err.name === 'AbortError' && r.err.partial === '已经写出来的字' && !r.err.net, '用户取消：抛 AbortError，字还在');
    assert.ok(env.calls[0].signal.aborted, '请求真的停了');
    near(spent(env), (1000 * 2 + Math.ceil(21 * .4) * 10) / 1e6, '停掉的：输入照记，输出按字数估');
    ctl = new AbortController(); ctl.abort(); env = makeEnv({ script: [reply('x')] });
    r = await go(env, { signal: ctl.signal }); assert.ok(r.err.name === 'AbortError' && env.calls.length === 0, '还没发就取消：不发');

    env = makeEnv({ script: [() => { throw new TypeError('Failed to fetch'); }] });
    r = await go(env); assert.ok(r.err.net === true && r.err.status === 0 && /连不上 Claude.*地区/.test(r.err.message) && r.err.detail === 'Failed to fetch' && env.calls.length === 1);
    env = makeEnv({ script: [[start(), open(0, 'text'), say(0, '前半段'), boom]] });
    r = await go(env); assert.ok(r.err.net && r.err.partial === '前半段' && /这次没写完/.test(r.err.message));
    // 连接安静地关了、但没说写完：不能当成写完了
    env = makeEnv({ script: [[start(), open(0, 'text'), say(0, '前半段')]] });
    r = await go(env); assert.ok(r.err && r.err.net && r.err.partial === '前半段' && !r.log.some(x => /^finish/.test(x)));
    // 反过来：停止原因已经到了（正文和用量都齐了），后面断线、或者连接一直不关：都算写完，不再花一次钱
    const delta = end('end_turn').split('\n\n')[0] + '\n\n';
    for (const [tail, why] of [[[delta, boom], '收尾后断线'], [[delta], '收尾后悄悄关掉'], [[delta, () => new Promise(() => {})], '收尾后连接不关']]) {
      env = makeEnv({ script: [[start(), open(0, 'text'), say(0, '{"level":"easy"}'), shut(0), ...tail], reply('不该再发')] });
      r = await go(env, {}, 'level', { name: 'a', text: 'b' });
      assert.ok(r.text === '{"level":"easy"}' && r.log.at(-1) === 'finish:stop' && env.calls.length === 1, why + '：' + (r.err && r.err.message));
      near(spent(env), (1000 * 2 + 200 * 10) / 1e6, why + '：用量照接口报的记');
    }
    // 但用户点了停止就是停止
    ctl = new AbortController(); env = makeEnv({ script: [[start(), open(0, 'text'), say(0, '写完的字'), () => ctl.abort(), delta]] });
    r = await go(env, { signal: ctl.signal }); assert.ok(r.err && r.err.name === 'AbortError' && r.err.partial === '写完的字');

    // 发出去了、对方还没开始回就停：不知道收没收钱，按材料长度估一笔，单独一行看得见
    ctl = new AbortController(); env = makeEnv({ script: [o => new Promise((_, no) => o.signal.addEventListener('abort', () => no(Object.assign(new Error('aborted'), { name: 'AbortError' }))))] });
    let wait = go(env, { signal: ctl.signal }, 'my_notes', { hw: '字'.repeat(10000), courseName: '会计' }); while (!env.calls.length) await tick(); ctl.abort(); r = await wait;
    let L = ledger(env); assert.ok(r.err.name === 'AbortError' && L.cl_cut && L.cl_cut.calls === 1 && !L.cl_notes && L.cl_cut.out === 0, '单独记一行：' + JSON.stringify(L));
    assert.ok(L.cl_cut.in > 10000 && spent(env) > .02 && spent(env) < .05, '按材料长度估：' + spent(env));
    // 根本没送到（连不上）、对方明说没接（4xx / 5xx）：不记
    for (const s of [() => { throw new TypeError('Failed to fetch'); }, bad(400, { type: 'invalid_request_error', message: 'x' }), bad(500, { type: 'api_error', message: 'x' })]) { env = makeEnv({ script: [s] }); await go(env); assert.equal(spent(env), 0); }

    // 一点动静都没有：自己停下，不无限等
    env = makeEnv({ script: [[start(), () => new Promise(() => {})]] });
    env.Claude.cfg.quietMs = 20;
    r = await go(env); assert.ok(r.err && r.err.net, '连接挂住要自己停');
    console.log('OK 取消、连不上、中途断、悄悄关掉、挂住：都停得下来，写出来的字都在；收尾以后才断的算写完；刚发出去就停的按估算记一笔');
  }

  /* ---------- 4. 限流和忙：有限次重试 ---------- */
  {
    const busy = (h, type = 'overloaded_error', st = 529) => bad(st, { type, message: 'Overloaded' }, h);
    let env = makeEnv({ script: [busy({ 'retry-after': '7' }), busy({ 'retry-after': '7' }, 'rate_limit_error', 429), reply('好了')] });
    let r = await go(env);
    assert.equal(r.text, '好了'); assert.equal(env.calls.length, 3);
    assert.equal(env.waits.reduce((a, b) => a + b, 0), 14000, '按 retry-after 等：' + env.waits);
    assert.ok(r.log.slice(0, 4).every(x => x === 'alive'), '等的时候也报「还活着」，调用方不会以为挂住了');
    assert.equal(ledger(env).claude.calls, 1, '被拒的不算钱');
    env = makeEnv({ script: [busy()] });
    r = await go(env); assert.ok(r.err.status === 529 && env.calls.length === 3 && /自动再试了 2 次/.test(r.err.message)); assert.equal(env.waits.reduce((a, b) => a + b, 0), 8000, '没说等多久就按自己的节奏');
    env = makeEnv({ script: [busy({ 'retry-after': '200' }, 'rate_limit_error', 429)] });
    r = await go(env); assert.ok(env.calls.length === 1 && /4 分钟/.test(r.err.message), '要等太久就不干等：' + r.err.message);
    // 等的时候点了停止
    const ctl = new AbortController(); env = makeEnv({ script: [busy({ 'retry-after': '20' })] });
    const p = go(env, { signal: ctl.signal }); while (!env.waits.length) await tick(); ctl.abort();
    r = await p; assert.ok(r.err.name === 'AbortError' && env.calls.length === 1);
    // 200 以后流里才报忙：还没出字就再试；出了字就停下、留着
    const inside = sse({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' }, request_id: 'req_x' });
    env = makeEnv({ script: [[start(), inside], reply('好了')] }); r = await go(env); assert.ok(r.text === '好了' && env.calls.length === 2);
    env = makeEnv({ script: [[start(), open(0, 'text'), say(0, '半句'), inside], reply('好了')] });
    r = await go(env); assert.ok(r.err.status === 529 && r.err.partial === '半句' && env.calls.length === 1 && /没写完/.test(r.err.message) && /req_x/.test(r.err.detail), '已经显示出来的字不能被重来冲掉');
    console.log('OK 429 / 529：按 retry-after 等、最多再试两次、能停、出了字就不重来');
  }

  /* ---------- 5. 各种报错说人话 ---------- */
  {
    const cases = [
      [401, { type: 'authentication_error', message: 'invalid x-api-key ' + KEY }, /不认这个 API key.*platform\.claude\.com/],
      [402, { type: 'billing_error', message: 'payment' }, /余额不够.*Billing.*会员费不能抵/],
      [400, { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' }, /余额不够/],
      [403, { type: 'permission_error', message: 'Claude is not available in your region' }, /地区或网络用不了 Claude/],
      [403, { type: 'permission_error', message: 'nope' }, /403.*地区或网络不支持.*platform\.claude\.com/],
      [404, { type: 'not_found_error', message: 'model: x' }, /用不了 Sonnet 5\.6.*换一个模型/],
      [400, { type: 'invalid_request_error', message: 'In order to access this model, your organization or workspace must have data retention enabled.' }, /30 天数据保留.*Opus 5\.5/],
      [400, { type: 'invalid_request_error', message: 'You have reached your specified workspace API usage limits.' }, /额度用到顶了.*不是听课本里设的上限/, e => e.account === true],
      [400, { type: 'invalid_request_error', message: 'workspace id header is required for this API key' }, /整个组织.*选定一个工作区.*重新建一个 key/, e => e.account === true],
      [400, { type: 'invalid_request_error', message: 'prompt is too long' }, /材料太长/, e => e.tooLong === true && !e.account],
      [413, { type: 'request_too_large', message: 'x' }, /材料太长/, e => e.tooLong === true],
      [429, { type: 'rate_limit_error', message: 'x', details: { error_code: 'enforced_spend_limit_reached' } }, /这个月的额度用到顶.*不是听课本/, e => !e.tooLong],
      [400, { type: 'invalid_request_error', message: 'output_config: bad' }, /400.*最近一次出错/],
    ];
    for (const [st, err, re, more] of cases) {
      const env = makeEnv({ script: [bad(st, err)] }), r = await go(env);
      assert.match(r.err.message, re); assert.equal(r.err.status, st); assert.equal(env.calls.length, 1, st + ' 不重试');
      assert.ok(r.err.request === 'req_test' && r.err.type === err.type, '错误类型和请求编号单独放着，聊天记录只存这两样');
      assert.ok(r.err instanceof env.AI.AIError && r.err.provider === 'claude' && !r.err.net && /req_test/.test(r.err.detail), '英文原文放在 detail');
      assert.ok(!r.err.message.includes(err.message), '正文里不夹英文原文'); if (more) assert.ok(more(r.err));
      assert.equal(spent(env), 0);
    }
    let env = makeEnv({ script: [() => new Response('<html>Bad gateway</html>', { status: 502 })] });
    let r = await go(env); assert.ok(r.err.status === 502 && /临时出错/.test(r.err.message) && !/</.test(r.err.detail));
    // key 没填 / 混进中文：不发请求
    env = makeEnv({ settings: { claudeKey: '  ' }, script: [reply('x')] }); r = await go(env); assert.ok(/还没填 Claude/.test(r.err.message) && !env.calls.length);
    for (const k of ['假的 key', 'abc def', 'abc\u200bdef']) { env = makeEnv({ settings: { claudeKey: k }, script: [reply('x')] }); r = await go(env); assert.ok(/混进了空格/.test(r.err.message) && !env.calls.length && !r.err.message.includes(k)); }
    // 页面回调自己出错，不影响回答
    env = makeEnv({ script: [reply('照样写完')] }); r = await go(env, { onText: () => { throw new Error('页面没了'); } }); assert.equal(r.text, '照样写完');
    console.log(`OK 报错说人话：${cases.length + 2} 种，原文进详情，key 不外露`);
  }

  /* ---------- 6. 价格 ---------- */
  {
    const { Claude: C } = makeEnv({ script: [reply('x')] });
    const M = 1e6, one = (m, k, n = M) => C.cost(m, { in: 0, read: 0, write: 0, out: 0, [k]: n });
    // 题目给的单价：输入 / 输出 / 缓存读 / 缓存写
    for (const [m, i, o, r, w] of [['claude-sonnet-5-6', 2, 10, .1, 2.5], ['claude-opus-5-6', 4, 20, .2, 5]]) { near(one(m, 'in'), i); near(one(m, 'out'), o); near(one(m, 'read'), r); near(one(m, 'write'), w); }
    const H = 'claude-haiku-5-5';
    near(one(H, 'in', 1e5), .1 * .1, '刚好 10 万还是低价'); near(one(H, 'in', 100001), 100001 * .5 / M, '超过 10 万换高价'); near(one(H, 'out'), .5, '按提问长短分档，和输出长短无关');
    near(C.cost(H, { in: 50000, read: 40000, write: 10001, out: 1000 }), (50000 * .5 + 40000 * .05 + 10001 * .625 + 1000 * 2.5) / M, '三种输入加起来算长度');
    near(C.cost(H, { in: 50000, read: 40000, write: 10000, out: 1000 }), (50000 * .1 + 40000 * .01 + 10000 * .125 + 1000 * .5) / M);
    near(C.cost('claude-unknown-9', { in: M, read: 0, write: 0, out: 0 }), 4, '不认识的模型按最贵的算');
    same([0, .004, 1.234].map(C.money), ['$0.00', '不到 $0.01', '$1.23']); same([.004, 2].map(C.about), ['不到 $0.01', '约 $2.00']);
    // 收尾那次也报了输入：是累计数，不能重复加
    const env = makeEnv({ script: [[start({ input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 3 }), open(0, 'text'), say(0, 'x'), end('end_turn', { input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 400 })]] });
    await go(env, { purpose: 'chat' });
    const L = ledger(env); same([L.claude.calls, L.claude.in, L.claude.read, L.claude.out], [1, 1000, 5000, 400]); near(L.claude.usd, (2000 + 500 + 4000) / M); near(L.cl_chat.usd, L.claude.usd);
    assert.ok(!L.deepseek, '不混进 DeepSeek 的账');
    console.log('OK 价格：四种单价、Haiku 长短两档、累计数不重复加、按用途分开记');
  }

  /* ---------- 7. 80% 提醒、上限、并发 ---------- */
  {
    const month = usd => ({ 'tingkeben.costs': JSON.stringify({ '2026-12': { claude: { calls: 1, usd } }, '2027-01': { deepseek: { calls: 3, miss: 1 } } }) });
    let env = makeEnv({ store: month(79.999), script: [reply('x')] });
    await go(env); assert.equal(env.toasts.length, 1, '跨月累计，过 80% 提醒'); assert.match(env.toasts[0], /80%.*上限调高/);
    await go(env); assert.equal(env.toasts.length, 1, '只提醒一次');
    env.settings.claudeBudget = 50; env.toasts.length = 0; let r = await go(env);
    assert.ok(r.err.capped && /花到你设的上限/.test(r.err.message) && /把上限调高/.test(r.err.message) && /换回 DeepSeek/.test(r.err.message), '调低上限马上管用：' + r.err.message);
    const n = env.calls.length; env.settings.claudeBudget = 101; await go(env); assert.ok(env.calls.length === n + 1 && env.toasts.length === 0, '还没到新上限的 80%，不提醒');
    env = makeEnv({ store: month(100), script: [reply('x')] }); r = await go(env); assert.ok(r.err.capped && env.calls.length === 0, '到上限就不发');
    env.settings.claudeBudgetOff = true; r = await go(env); assert.ok(r.text && env.toasts.length === 0, '关掉上限：照发，也不提醒');
    assert.equal(makeEnv({ settings: { claudeBudget: undefined } }).Claude.budget().cap, 100, '老设置里没有这一项：默认 100');

    // 并发：同时点十次，只放行占得下的；写完以后位置还回来
    env = makeEnv({ store: month(99.5), script: [() => new Promise(res => env.hold.push(() => res(new Response(body(reply('x')), { status: 200 }))))] }); env.hold = [];
    const worst = env.Claude.worst(env.Claude.build('notes', { courseName: 'x', title: 'y', sources: [{ name: 'a', text: 'b' }], style: 'detailed' }));
    assert.ok(worst > .64 && worst < .7, '笔记最坏情况约 0.65 美元：' + worst);
    const ps = Array.from({ length: 10 }, () => go(env, {}, 'notes', { courseName: 'x', title: 'y', sources: [{ name: 'a', text: 'b' }], style: 'detailed' }));
    await tick(); assert.equal(env.calls.length, 1, '剩 0.5 美元时十个一起点，只放行一个');
    env.hold.forEach(f => f()); const rs = await Promise.all(ps);
    assert.equal(rs.filter(x => x.err && x.err.capped && /没写完/.test(x.err.message)).length, 9);
    const again = go(env); await tick(); env.hold.at(-1)(); assert.equal((await again).text, 'x', '前面的写完了，就能再发');

    // 本机存储写不进去：上限照样管用
    env = makeEnv({ settings: { claudeBudget: .006 }, broken: true, script: [reply('x')] });
    await go(env); await go(env); r = await go(env); assert.ok(r.err && r.err.capped && env.calls.length === 2, '存不进去也要数得住');
    console.log('OK 上限：跨月累计、80% 提醒一次、到顶不发、并发只多放一个、存不进去也数得住');
  }

  /* ---------- 8. 四档模型、测试按钮 ---------- */
  {
    const env = makeEnv({ settings: { claudeMain: '' }, script: [reply('x')] }), { Claude: C } = env;
    const chat = { courseName: 'x', context: 'c', tail: '', q: 'q', history: [] };
    const of = id => { const b = C.build(id, { ...chat, sources: [], lines: [{ t: 1, en: 'a' }], at: 2, text: 'a' }); return [b.model, b.output_config.effort]; };
    same(['notes', 'chat_note', 'doc_translate', 'level', 'catchup', 'chat_deep'].map(of), [['claude-opus-5-6', 'medium'], ['claude-opus-5-6', 'low'], ['claude-sonnet-5-6', 'low'], ['claude-sonnet-5-6', 'low'], ['claude-haiku-5-5', 'low'], ['claude-opus-5-6', 'high']], '要想明白的用 Opus，照着搬的用 Sonnet，等不起的用 Haiku');
    env.settings.claudePlain = 'claude-haiku-5-5'; same(of('doc_translate'), ['claude-haiku-5-5', 'low'], '每一档都能在设置里单独换');
    same(C.build('word', { en: 'asset' }).thinking, { type: 'disabled' }, 'Haiku 可以关思考');
    env.settings.claudeFast = 'claude-sonnet-5-6'; const b = C.build('word', { en: 'asset' });
    assert.ok(b.model === 'claude-sonnet-5-6' && !('thinking' in b) && b.max_tokens >= 4000, '换成关不掉思考的模型：不带那个参数，篇幅放宽');
    const show = { type: 'adaptive', display: 'summarized' };
    same([C.build('chat_deep', chat).thinking, C.build('chat_note', { ...chat, mode: 'deep' }).thinking, C.build('chat_note', { ...chat, mode: 'fast' }).thinking], [show, show, undefined], '问 AI 的「详细」「深入」要思考摘要，「快速」不要');
    env.settings.claudeDeep = 'claude-opus-5-5'; assert.equal(C.build('chat_deep', chat).model, 'claude-opus-5-5');
    same(C.build('chat_deep', chat).thinking, show, '「深入」换成 Opus 5.5（账号没开 30 天数据保留的人只能用它）也看得到想的过程：官方文档写明它认 display: summarized');
    env.settings.claudeDeep = 'claude-haiku-5-5'; assert.ok(!('thinking' in C.build('chat_deep', chat)), '没确认过的型号：不带，免得被拒收');
    for (const t of env.ClaudePrompts.TASKS) assert.ok(C.MODELS[env.ClaudePrompts.MODELS[t.tier]], '默认模型都要有单价');

    const T = makeEnv({ settings: { textProvider: 'deepseek' }, script: [[start({ input_tokens: 20, output_tokens: 1 }), open(0, 'thinking'), end('max_tokens', { output_tokens: 64 })]] });
    const t = await T.Claude.test(), q = T.calls[0].json;
    assert.ok(t.name === 'Sonnet 5.6' && q.max_tokens === 64 && q.messages.length === 1, '没写出字、只要有回应就算通');
    near(t.usd, (20 * 2 + 64 * 10) / 1e6); assert.ok(T.Claude.worst(q) * 7.3 < .01, '最坏也不到一分钱人民币'); assert.equal(ledger(T).cl_test.calls, 1, '测试也记账');
    const F = makeEnv({ script: [bad(401, { type: 'authentication_error', message: 'x' })] }); await assert.rejects(F.Claude.test(), /不认这个 API key/);
    console.log('OK 三档模型可换、测试按钮只发一次最小请求');
  }

  /* ---------- 8b. 材料里的半个字、写满上限、扫描件转交 ---------- */
  {
    // 𝑥、表情符号这类字占两个位置，按固定长度切会切出半个：发出去之前都要清掉
    const env = makeEnv({ script: [reply('x')] }), math = '𝑥=𝑎 ', whole = s => s.isWellFormed();
    for (const [id, p] of Object.entries({
      page_points: { name: 'a', pages: Array.from({ length: 12 }, (_, i) => ({ n: i + 1, text: 'a'.repeat(i % 7) + math.repeat(400) })) },
      recap: { title: 't', markdown: 'a' + '😀'.repeat(70000) }, my_notes: { title: 't', markdown: 'a' + '😀'.repeat(20000), hw: 'x' },
      doc_translate: { text: 'x', before: '😀'.repeat(3000) + 'a' }, prep_pack: { name: 'n', text: 'a' + math.repeat(20000) },
    })) {
      const raw = [], out = [], take = to => b => [...b.system, ...b.messages.flatMap(m => m.content)].forEach(x => x.text && to.push(x.text));
      take(raw)(env.ClaudePrompts.request(id, p)); take(out)(env.Claude.build(id, p));
      assert.ok(out.every(whole), id + '：发出去的文字里有半个字');
      same(out, raw.map(x => x.toWellFormed().replace(/\uFFFD/g, '')), id + '：只去掉那半个，别的一字不动');
    }

    // 重点 / 测验、课前包写满上限：第二次要精简版，不原样再付一次钱；还不行就说清楚
    const study = { title: 't', markdown: 'm', sources: 's', parts: ['points'] }, prep = { name: 'a', text: 'b' };
    const ask = e => JSON.stringify(e.calls.at(-1).json.messages), good = { study: '{"points":[{"title":"商誉","detail":"x","star":3,"where":""}],"quiz":[]}', prep: '{"summary":"讲商誉","hard":[],"terms":[],"questions":[]}' };
    for (const [name, run, ok] of [['重点', e => e.AI.studyPack(study), good.study], ['课前包', e => e.AI.prepPack(prep), good.prep]]) {
      let e = makeEnv({ script: [reply('{"半截', 'max_tokens')] });
      await assert.rejects(run(e), x => /内容太多.*精简版.*拆开再试/.test(x.message), name);
      assert.ok(e.calls.length === 2 && e.calls[0].body !== e.calls[1].body && /写短一点/.test(ask(e)), name + '：第二次要精简版');
      e = makeEnv({ script: [reply('{"半截', 'max_tokens'), reply(ok)] });
      await run(e); assert.equal(e.calls.length, 2, name + '：精简版写完了就用它');
      e = makeEnv({ script: [reply('{"坏的'), reply(ok)] });
      await run(e); assert.ok(e.calls.length === 2 && e.calls[0].body === e.calls[1].body, name + '：正常写完只是格式坏了，才原样再来一次');
      // DeepSeek：和 2.9.0 一样，原样再试一次，报原来的错
      e = makeEnv({ settings: { textProvider: 'deepseek', deepseekKey: 'd' } });
      e.box.fetch = async (u, o) => { e.calls.push({ url: u, body: o.body }); return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: '{"半截' }, finish_reason: 'length' }] })}\n\ndata: [DONE]\n\n`, { status: 200 }); };
      await assert.rejects(run(e), x => !/精简版/.test(x.message));
      assert.ok(e.calls.length === 2 && e.calls.every(c => c.url.includes('deepseek')) && e.calls[0].body === e.calls[1].body, name + '：DeepSeek 不变');
    }

    // 扫描件：余额不够、没开权限、key 管整个组织，是账号的事，直接说；真的是图读不了才转给 Gemini，而且说一声
    const scan = async (message, more = {}) => {
      const e = makeEnv({ settings: { geminiKey: 'fake-g', ...more }, script: [bad(400, { type: 'invalid_request_error', message })] }), claude = e.box.fetch; e.urls = [];
      e.box.fetch = async (u, o) => { e.urls.push(/googleapis/.test(u) ? 'gemini' : 'claude'); return /googleapis/.test(u) ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '识别结果' }] } }] }), { status: 200 }) : claude(u, o); };
      e.box.btoa = btoa; e.box.FileReader = class { readAsDataURL() { this.result = 'data:;base64,AAAA'; setTimeout(() => this.onload && this.onload(), 0); } };
      e.box.Extract = { pageImages: async () => ({ pages: 1, images: async () => ['data:image/jpeg;base64,AAAA'] }) };
      try { e.got = await e.AI.ocr({ size: 10, arrayBuffer: async () => new ArrayBuffer(4) }, 'application/pdf', 'a.pdf'); } catch (x) { e.err = x; }
      return e;
    };
    for (const [m, re] of [['Your credit balance is too low', /余额不够/], ['your organization must have data retention enabled', /数据保留/], ['workspace id header is required', /整个组织/]]) {
      const e = await scan(m); assert.ok(e.err && re.test(e.err.message) && !e.urls.includes('gemini') && !e.toasts.length, m);
    }
    const e = await scan('image: could not process');
    assert.ok(e.got && e.got.text === '识别结果' && e.urls.at(-1) === 'gemini' && /a\.pdf.*改用 Gemini/.test(e.toasts[0]), '转给 Gemini 要说一声：' + e.toasts);

    // 「快速」和「详细思考」要真的不一样；DeepSeek 那边的开关不受影响
    const c2 = { courseName: 'x', context: 'c', tail: '', q: 'q', history: [] };
    for (const id of ['chat_free', 'chat_note', 'chat_session', 'chat_course']) {
      const f = env.Claude.build(id, { ...c2, mode: 'fast' }), d = env.Claude.build(id, { ...c2, mode: 'deep' });
      same([f.output_config.effort, f.max_tokens, d.output_config.effort, d.max_tokens, d.model], ['low', 6000, 'medium', 12000, 'claude-sonnet-5-6'], id);
    }
    console.log('OK 半个字清掉、写满上限改要精简版、扫描件的账号问题不转交、两档回答真的不一样');
  }

  /* ---------- 9. 现在用哪家、设置默认值、密钥名单 ---------- */
  {
    const { AI } = makeEnv({ script: [reply('x')] });
    const who = s => { const t = AI.textAI(s); return [t.id, t.label, t.ready, t.need]; };
    same(who({ deepseekKey: 'd' }), ['deepseek', 'DeepSeek', true, ''], '老设置：还是 DeepSeek');
    same(who({}), ['deepseek', 'DeepSeek', false, '先去设置里填 DeepSeek key'], '和 2.9.0 的说法一样');
    same(who({ deepseekKey: 'd', claudeKey: 'c' }), ['deepseek', 'DeepSeek', true, ''], '填了 Claude key 也不自动换');
    same(who({ textProvider: 'claude', claudeKey: 'c' }), ['claude', 'Claude', true, '']);
    same(who({ textProvider: 'claude', claudeKey: ' ', deepseekKey: 'd' }), ['deepseek', 'DeepSeek', true, ''], '选了 Claude 但没 key：照旧 DeepSeek');
    assert.match(who({ claudeKey: 'c' })[3], /换成 Claude/);
    assert.equal(AI.textAI().id, 'claude', '不传参数就看当前设置');
    // 短状态里说缺哪家：选了 Claude 就写 Claude；key 填了只是没切换，不算缺
    same([{}, { textProvider: 'claude' }, { claudeKey: 'c' }, { textProvider: 'claude', deepseekKey: 'd' }, { textProvider: 'claude', claudeKey: 'c' }].map(s => AI.textAI(s).lack), ['DeepSeek', 'Claude', '', '', '']);

    // 真的 db.js：默认值、老设置照读、别的标签页改了马上跟上
    const store = { 'tingkeben.settings': JSON.stringify({ deepseekKey: 'd', deepseekModel: 'm', migrated2: true, migrated3: true, migrated4: true }) }, on = {};
    const box = { console, EventTarget, indexedDB: {}, setTimeout: () => 0, localStorage: { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = v; } }, Event: class { constructor(t) { this.type = t; } } };
    box.window = { addEventListener: (t, f) => { on[t] = f; }, dispatchEvent() {} };
    const S = vm.runInNewContext(read('db.js') + '\n;Settings', box), s = S.load();
    same([s.deepseekKey, s.deepseekModel, s.textProvider, s.claudeKey, s.claudeBudget, s.claudeBudgetOff, s.claudeMain], ['d', 'm', 'deepseek', '', 100, false, '']);
    on.storage({ key: 'tingkeben.settings', newValue: JSON.stringify({ textProvider: 'claude', claudeKey: 'c', claudeBudget: 5, geminiKey: 'other' }) });
    same([S.load().textProvider, S.load().claudeBudget, S.load().geminiKey], ['claude', 5, '']);
    on.storage({ key: 'tingkeben.settings', newValue: JSON.stringify({ claudeMain: 'claude-haiku-5-5', claudeFast: 'claude-sonnet-5-6', claudeDeep: 'claude-opus-5-5' }) });
    S.save({ theme: 'dark' });
    same(['claudeMain', 'claudeFast', 'claudeDeep'].map(k => JSON.parse(store['tingkeben.settings'])[k]), ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-5'], '另一页换了三档模型，这一页存别的设置时不能写回旧的');

    const sync = read('sync.js'), keys = n => vm.runInNewContext(sync.match(new RegExp(`const ${n} = (\\[[^\\]]*\\])`))[1]);
    for (const n of ['MOVE_KEYS', 'VAULT_KEYS']) { assert.ok(keys(n).includes('claudeKey'), n); assert.ok(!keys(n).some(k => /^(textProvider|claude(?!Key$))/.test(k)), '用哪家和上限不跟着 key 走：' + n); }

    const html = read('index.html'), sw = read('sw.js'), v = sw.match(/const V = '(\d+)'/)[1];
    for (const f of ['prompts-claude.js', 'claude.js']) assert.ok(html.includes(`src="${f}?v=${v}"`) && sw.includes(`withV('${f}')`), f + ' 要登记在 index.html 和 sw.js');
    const at = f => html.indexOf(`src="${f}?`); assert.ok(at('ai.js') < at('prompts-claude.js') && at('prompts-claude.js') < at('claude.js') && at('claude.js') < at('brief.js'), '加载顺序');
    assert.equal(new Set(html.match(/\?v=\d+/g)).size, 1, '构建号要一致');
    console.log('OK 用哪家只看一个函数、老设置照读、密钥名单、文件登记');
  }

  console.log('全部通过：check_claude');
  process.exit(0);   // 「挂住的连接」那几条留着没跑完的假定时器，直接收工
})().catch(e => { console.error(e); process.exit(1); });
