/* 仅使用 Node 自带模块和假数据：假的 fetch / localStorage / 时钟，不联网、不需要 API key。
   用真的 prompts-claude.js + ai.js + claude.js 验证 Claude 这条通道：
     1. 请求长什么样、流式事件怎么读、各种停止原因
     2. 取消、断网、限流、各种报错：话说得对不对，已经写出来的字丢没丢，报错里有没有漏出 key
     3. 价格、记账、80% 提醒、上限、并发
     4. 每月从几号算、没额度了自动换 DeepSeek（同一次请求里接上）、6 小时后再试
     5. 「现在用哪家」的判断、设置默认值和搬家、密钥同步名单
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

// now：把「今天」定在哪一刻（不给就用真的时间）；ds：DeepSeek 这家怎么回（不写进 script，两家分开数）
const dsReply = (text = 'DS 写的', finish_reason = 'stop') => () => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason }] })}\n\n${finish_reason ? 'data: [DONE]\n\n' : ''}`, { status: 200 });   // 没给原因 = 半路断了
function makeEnv({ settings = {}, script = [], store = {}, broken = false, now = 0, ds = dsReply() } = {}) {
  // 主力固定成 Sonnet：这里的账都是按它的单价手算的。默认是哪个型号另有一段专门查
  // env.full：本机存满了，写不进去的是哪几项（true = 全部），读还是读得到
  const env = { full: null, settings: { claudeKey: KEY, textProvider: 'claude', claudeBudget: 100, claudeMain: 'claude-sonnet-5-6', ...settings }, script: [...script], calls: [], toasts: [], waits: [], store: { ...store }, now, ds, dsCalls: [] };
  class Clock extends Date { constructor(...a) { if (a.length || !env.now) super(...a); else super(env.now); } static now() { return env.now || Date.now(); } }
  const box = {
    console, TextDecoder, TextEncoder, AbortController, Response, Date: Clock, Promise,
    // 等待只记下多久，实际缩成千分之一，测试不用真等
    setTimeout: (fn, ms) => { if (ms < 100000) env.waits.push(ms); return setTimeout(fn, ms >= 100000 ? 1e8 : ms / 1000); },
    clearTimeout,
    localStorage: { getItem: k => (k in env.store ? env.store[k] : null), setItem: (k, v) => { if (broken || env.full === true || (env.full && env.full.includes(k))) throw new Error('QuotaExceeded'); env.store[k] = String(v); }, removeItem: k => { delete env.store[k]; } },
    Settings: { load: () => env.settings },
    toast: (t, ms) => env.toasts.push(t),
    fetch: async (url, o) => {
      if (/deepseek/.test(url)) { env.dsCalls.push({ url, ...o, json: JSON.parse(o.body) }); return env.ds(o, env.dsCalls.length); }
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
      [402, { type: 'billing_error', message: 'payment' }, /余额不够.*Billing.*会员费不能抵/, e => e.out === true],
      [400, { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API.' }, /^Claude 说额度用完了：账户余额不够.*DeepSeek key.*每月送的额度预计.*到；自己充值的.*现在就试试 Claude/, e => e.out === true && e.account === true],
      [403, { type: 'permission_error', message: 'Claude is not available in your region' }, /地区或网络用不了 Claude/],
      [403, { type: 'permission_error', message: 'nope' }, /403.*地区或网络不支持.*platform\.claude\.com/],
      [404, { type: 'not_found_error', message: 'model: x' }, /用不了 Sonnet 5\.6.*换一个模型/],
      [400, { type: 'invalid_request_error', message: 'In order to access this model, your organization or workspace must have data retention enabled.' }, /30 天数据保留.*Opus 5\.5/],
      [400, { type: 'invalid_request_error', message: 'You have reached your specified workspace API usage limits.' }, /^Claude 说额度用完了：.*不是听课本里设的上限/, e => e.account === true && e.out === true],
      [400, { type: 'invalid_request_error', message: 'workspace id header is required for this API key' }, /整个组织.*选定一个工作区.*重新建一个 key/, e => e.account === true],
      [400, { type: 'invalid_request_error', message: 'prompt is too long' }, /材料太长/, e => e.tooLong === true && !e.account],
      [413, { type: 'request_too_large', message: 'x' }, /材料太长/, e => e.tooLong === true],
      [429, { type: 'rate_limit_error', message: 'x', details: { error_code: 'enforced_spend_limit_reached' } }, /^Claude 说额度用完了：.*不是听课本.*预计.*恢复/, e => !e.tooLong && e.out === true],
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
    // 2027 年 1 月 10 日，默认 1 号重新算。上个月花的 70 不算在这个月里
    const month = usd => ({ 'tingkeben.costs': JSON.stringify({ '2026-12': { claude: { calls: 1, usd: 70 } }, '2027-01': { claude: { calls: 1, usd }, deepseek: { calls: 3, miss: 1 } } }) }), now = +new Date(2027, 0, 10, 12);
    let env = makeEnv({ now, store: month(79.999), script: [reply('x')] });
    await go(env); assert.equal(env.toasts.length, 1, '这个月过 80% 提醒'); assert.match(env.toasts[0], /80%.*停下来.*2 月 1 日恢复.*上限调高/, '没有 DeepSeek key：说的是会停下来');
    await go(env); assert.equal(env.toasts.length, 1, '只提醒一次');
    env.settings.claudeBudget = 50; env.toasts.length = 0; let r = await go(env);
    assert.ok(r.err.capped && /花到你设的上限/.test(r.err.message) && /把上限调高/.test(r.err.message) && /2 月 1 日恢复/.test(r.err.message) && /填一个 DeepSeek key 就能自动接上/.test(r.err.message), '调低上限马上管用：' + r.err.message);
    const n = env.calls.length; env.settings.claudeBudget = 101; await go(env); assert.ok(env.calls.length === n + 1 && env.toasts.length === 0, '还没到新上限的 80%，不提醒');
    env = makeEnv({ now, store: month(100), script: [reply('x')] }); r = await go(env); assert.ok(r.err.capped && env.calls.length === 0, '到上限就不发');
    env.settings.claudeBudgetOff = true; r = await go(env); assert.ok(r.text && env.toasts.length === 0, '关掉上限：照发，也不提醒');
    assert.equal(makeEnv({ settings: { claudeBudget: undefined } }).Claude.budget().cap, 100, '老设置里没有这一项：默认 100');
    // 80% 每一期提醒一次：新的一期花到 80% 再提醒
    env = makeEnv({ now, store: month(85), script: [reply('x')], settings: { deepseekKey: 'd' } }); await go(env); await go(env); assert.equal(env.toasts.length, 1); assert.match(env.toasts[0], /自动换成 DeepSeek，2 月 1 日换回来/);
    env.now = +new Date(2027, 1, 3); await go(env); assert.equal(env.toasts.length, 1, '新的一期刚开始，不提醒'); env.store['tingkeben.claudeDays'] = JSON.stringify({ '2027-02-02': 85 }); await go(env); assert.equal(env.toasts.length, 2, '新的一期又到 80%：再提醒一次');

    // 并发：同时点十次，只放行占得下的；写完以后位置还回来
    env = makeEnv({ now, store: month(99.5), script: [() => new Promise(res => env.hold.push(() => res(new Response(body(reply('x')), { status: 200 }))))] }); env.hold = [];
    const worst = env.Claude.worst(env.Claude.build('notes', { courseName: 'x', title: 'y', sources: [{ name: 'a', text: 'b' }], style: 'detailed' }));
    assert.ok(worst > .64 && worst < .7, '笔记最坏情况约 0.65 美元：' + worst);
    const ps = Array.from({ length: 10 }, () => go(env, {}, 'notes', { courseName: 'x', title: 'y', sources: [{ name: 'a', text: 'b' }], style: 'detailed' }));
    // 占位按写到上限的一半算（每个约 0.33 美元）：剩 0.5 美元时放行两个。按写满占的话，离上限还有好几美元就会把第二个请求挡下来
    await tick(); assert.equal(env.calls.length, 2, '剩 0.5 美元时十个一起点，只放行两个');
    env.hold.forEach(f => f()); const rs = await Promise.all(ps);
    assert.equal(rs.filter(x => x.err && x.err.capped && x.err.held && /没写完/.test(x.err.message)).length, 8);
    const again = go(env); await tick(); env.hold.at(-1)(); assert.equal((await again).text, 'x', '前面的写完了，就能再发');
    // 钱还剩着、只是别的请求占着：换 DeepSeek 时带 held，页面上不能说「没额度了」；真到上限的不带
    {
      env = makeEnv({ now, store: month(99.9), settings: { deepseekKey: 'd' }, script: [o => new Promise((_, no) => o.signal.addEventListener('abort', () => no(new Error('aborted'))))] }), stop = new AbortController();
      const got = [], ds = { system: 'S', user: 'U', purpose: 'notes', onSwitch: w => got.push(w.held) }, big = { hw: 'x'.repeat(200000) };
      const one = env.AI.write('my_notes', big, { ...ds, signal: stop.signal }).catch(() => {}); await tick(); assert.equal(await env.AI.write('my_notes', big, ds), 'DS 写的'); same(got, [true]); assert.equal(env.Claude.state(), 'ok'); stop.abort(); await one;
      env = makeEnv({ now, store: month(100), settings: { deepseekKey: 'd' } }); await env.AI.write('my_notes', big, { ...ds, onSwitch: w => got.push(w.held) }); same(got, [true, false]);
    }
    // 粗估 token：英文不能按字节算成中文那么贵
    { const est = text => env.Claude.worst({ model: 'claude-sonnet-5-6', max_tokens: 0, messages: [{ role: 'user', content: text }] }) / 2.5 * 1e6, en = est('a'.repeat(10000)), zh = est('字'.repeat(10000)); assert.ok(en >= 2500 && en <= 3500 && zh >= 10000 && zh <= 13000, en + ' / ' + zh); }

    // 本机存储写不进去：上限照样管用
    env = makeEnv({ settings: { claudeBudget: .006 }, broken: true, script: [reply('x')] });
    await go(env); await go(env); r = await go(env); assert.ok(r.err && r.err.capped && env.calls.length === 2, '存不进去也要数得住');
    // 本机存满了（老的还读得到，新的写不进去）：快到上限、到了上限都只提醒一次；按月那笔旧账不能每花一次又抄一遍；腾出地方以后把这段时间花的补记上
    env = makeEnv({ now, store: { ...month(50), 'tingkeben.claudeWarned': '2026-12-01|100|full' }, script: [reply('x')] }); env.full = ['tingkeben.claudeDays', 'tingkeben.claudeWarned'];
    for (let i = 0; i < 5; i++) await go(env); near(env.Claude.budget().spent, 50.02, '旧账 50，加上五次各 0.004'); near(JSON.parse(env.store['tingkeben.costs'])['2027-01'].claude.usd, 50.02);
    env.full = null; await go(env); near(Object.values(JSON.parse(env.store['tingkeben.claudeDays'])).reduce((a, b) => a + b, 0), 50.024, '能存了：存不进去的那几笔一起补上'); near(env.Claude.budget().spent, 50.024, '也不重复算');
    env = makeEnv({ now, store: { 'tingkeben.claudeDays': JSON.stringify({ '2027-01-05': 85 }), 'tingkeben.claudeWarned': '2026-12-01|100|near' }, script: [reply('x')] }); env.full = true;
    for (let i = 0; i < 4; i++) await go(env); assert.equal(env.toasts.length, 1, '提醒过的记号存不进去，也不能每次都弹');
    console.log('OK 上限：只算这一期的、80% 每期提醒一次、到顶不发、并发只多放一个、存不进去也数得住');
  }

  /* ---------- 7b. 每月从几号算起、按天记的账 ---------- */
  const DAY = d => [d.getFullYear(), d.getMonth() + 1, d.getDate()].join('-');
  {
    for (const [now, day, from, next, text] of [
      [[2027, 0, 10, 12], 1, '2027-1-1', '2027-2-1', '2 月 1 日'],
      [[2027, 0, 1], 1, '2027-1-1', '2027-2-1', '2 月 1 日'],                    // 刚好零点，就算新的一期
      [[2026, 11, 31, 23, 59], 1, '2026-12-1', '2027-1-1', '1 月 1 日'],
      [[2027, 0, 10], 15, '2026-12-15', '2027-1-15', '1 月 15 日'],              // 跨年：往前
      [[2026, 11, 20], 15, '2026-12-15', '2027-1-15', '1 月 15 日'],             // 跨年：往后
      [[2027, 0, 14, 23, 59], 15, '2026-12-15', '2027-1-15', '1 月 15 日'],
      [[2027, 0, 15], 15, '2027-1-15', '2027-2-15', '2 月 15 日'],
      [[2027, 1, 10], 31, '2027-1-31', '2027-2-28', '2 月 28 日'],               // 2 月没有 31 号：当月最后一天
      [[2027, 1, 28, 9], 31, '2027-2-28', '2027-3-31', '3 月 31 日'],
      [[2027, 2, 30], 31, '2027-2-28', '2027-3-31', '3 月 31 日'],
      [[2028, 1, 10], 30, '2028-1-30', '2028-2-29', '2 月 29 日'],               // 闰年
      [[2027, 3, 30], 31, '2027-4-30', '2027-5-31', '5 月 31 日'],
      [[2027, 0, 10], undefined, '2027-1-1', '2027-2-1', '2 月 1 日'], [[2027, 0, 10], '', '2027-1-1', '2027-2-1', '2 月 1 日'], [[2027, 0, 10], 0, '2027-1-1', '2027-2-1', '2 月 1 日'],
      [[2027, 0, 10], 'abc', '2027-1-1', '2027-2-1', '2 月 1 日'], [[2027, 0, 10], 99, '2026-12-31', '2027-1-31', '1 月 31 日'], [[2027, 0, 10], '15', '2026-12-15', '2027-1-15', '1 月 15 日'],
    ]) { const p = makeEnv({ now: +new Date(...now) }).Claude.period({ claudeResetDay: day }); same([DAY(p.from), DAY(p.next), p.nextText], [from, next, text], `${now} / ${day} 号`); }

    // 只加这一期的那几天；换一天重新算，数也跟着变
    const days = { 'tingkeben.claudeDays': JSON.stringify({ '2026-12-14': 1, '2026-12-15': 2, '2027-01-01': 4, '2027-01-14': 8, '2027-01-15': 16 }) };
    let env = makeEnv({ now: +new Date(2027, 0, 14, 23), store: days, settings: { claudeResetDay: 15 } });
    same([env.Claude.budget().spent, env.Claude.budget().next.getDate(), env.Claude.budget().nextText, env.Claude.budget().pct], [14, 15, '1 月 15 日', 14]);
    env.now = +new Date(2027, 0, 15); assert.equal(env.Claude.budget().spent, 16, '到了 15 号从头算'); env.settings.claudeResetDay = 1; assert.equal(env.Claude.budget().spent, 28);
    // 第一次建账：以前按月记的那笔，当月的算在今天，再往前的不管；花了新的接着加，不重复算
    const costs = { 'tingkeben.costs': JSON.stringify({ '2026-12': { claude: { usd: 9 } }, '2027-01': { claude: { usd: 3 } } }) };
    env = makeEnv({ now: +new Date(2027, 0, 10), store: costs, script: [reply('x')] }); await go(env); near(env.Claude.budget().spent, 3.004, '旧账加上这一次');
    same(Object.keys(JSON.parse(env.store['tingkeben.claudeDays'])), ['2027-01-10']); near(JSON.parse(env.store['tingkeben.costs'])['2027-01'].claude.usd, 3.004, '用量页的账照旧');
    // 按月的账跟本机日期走：墨尔本 2 月 1 日早上八点，UTC 还是 1 月 31 日
    { const tz = process.env.TZ; process.env.TZ = 'Australia/Melbourne'; const e = makeEnv({ now: Date.UTC(2027, 0, 31, 21), script: [reply('x')] }); await go(e); same([Object.keys(JSON.parse(e.store['tingkeben.costs'])), Object.keys(JSON.parse(e.store['tingkeben.claudeDays'])), e.AI.Costs.month()], [['2027-02'], ['2027-02-01'], '2027-02']); if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; }
    env = makeEnv({ now: +new Date(2027, 0, 10), store: costs }); env.Claude.budget(); env.now = +new Date(2027, 1, 2); assert.equal(env.Claude.budget().spent, 0, '建账以后，旧账不会跟着挪到后面的日子');
    // 太久以前的不留
    env = makeEnv({ now: +new Date(2027, 0, 10), store: { 'tingkeben.claudeDays': JSON.stringify({ '2026-10-20': 1, '2026-11-20': 1 }) }, script: [reply('x')] }); await go(env); same(Object.keys(JSON.parse(env.store['tingkeben.claudeDays'])), ['2026-11-20', '2027-01-10']);
    console.log('OK 每期从几号算：1 号、15 号、31 号遇到 2 月、闰年、跨年、乱填；只加这一期的；旧账只搬一次');
  }

  /* ---------- 7c. 没额度了自动换 DeepSeek ---------- */
  const LOW = { type: 'invalid_request_error', message: 'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.' };
  const JAN = +new Date(2027, 0, 10, 12), HOUR = 3600e3, BOTH = { deepseekKey: 'd' };
  // 照各处真正的用法发一次：ds 是给 DeepSeek 的整份参数。返回发出来的字、报的错、换家时拿到的名字
  async function ask(env, more = {}, id = 'my_notes') {
    const out = { swaps: [] }, ds = { system: 'S', user: 'U', thinking: false, maxTokens: 500, purpose: 'notes', onSwitch: w => out.swaps.push(w), ...more };
    try { out.text = await env.AI.write(id, () => ({ text: '手写', courseName: '会计' }), ds); } catch (e) { out.err = e; }
    return out;
  }
  {
    // 自己设的上限：这一次写完刚好过线 → 提示一次，下一次就是 DeepSeek；新的一期自动换回来
    const near100 = { 'tingkeben.claudeDays': JSON.stringify({ '2027-01-05': 99.998 }) };
    let env = makeEnv({ now: JAN, store: near100, settings: BOTH, script: [reply('Claude 写的')] }), r = await ask(env);
    assert.ok(r.text === 'Claude 写的' && !r.swaps.length); same(env.toasts, ['Claude 这个月的额度用完了，已经自动换成 DeepSeek，2 月 1 日换回来。']);
    same([env.Claude.state(), env.AI.textAI().id, env.AI.textAI().ready, env.AI.textAI().spare, env.AI.writer().label], ['cap', 'deepseek', true, 'cap', 'DeepSeek']);
    r = await ask(env); assert.ok(r.text === 'DS 写的' && env.calls.length === 1 && env.dsCalls.length === 1); assert.equal(env.toasts.length, 1, '只提示一次');
    same(r.swaps.map(w => [w.id, w.label]), [['deepseek', 'DeepSeek']], '一开头就在顶替的也说一声，署名才不会记错');
    env.settings.claudeBudget = 200; assert.equal(env.AI.textAI().id, 'claude', '调高上限马上换回来'); env.settings.claudeBudget = 100;
    env.settings.claudeBudgetOff = true; assert.equal(env.Claude.state(), 'ok', '不设上限：没有「到上限」这回事'); env.settings.claudeBudgetOff = false;
    env.now = +new Date(2027, 1, 1); same([env.Claude.state(), env.AI.textAI().id, env.AI.textAI().spare], ['ok', 'claude', '']); r = await ask(env); assert.equal(r.text, 'Claude 写的', '新的一期自动换回 Claude');

    // 没填 DeepSeek key：不能说「已经换成」，说清楚几号恢复、填什么
    env = makeEnv({ now: JAN, store: near100, settings: { claudeResetDay: 15 }, script: [reply('Claude 写的')] }); await ask(env);
    assert.equal(env.toasts.length, 1); assert.ok(!/已经|换成/.test(env.toasts[0]) && /1 月 15 日恢复.*填一个 DeepSeek key/.test(env.toasts[0]), env.toasts[0]);
    const t = env.AI.textAI(); same([t.id, t.ready, t.spare, t.lack], ['claude', false, '', 'DeepSeek']); assert.match(t.need, /^Claude 这个月的额度用完了（1 月 15 日恢复），.*填一个 DeepSeek key.*[^。]$/, '后面别处会接「。」，自己不带句号');
    r = await ask(env); assert.ok(r.err.capped && /1 月 15 日恢复/.test(r.err.message) && !r.swaps.length && !env.dsCalls.length);

    // Claude 说没额度，一个字都没写：同一次请求里马上由 DeepSeek 写完
    for (const [why, s] of [
      ['balance', bad(400, LOW)], ['balance', bad(402, { type: 'billing_error', message: 'x' })], ['balance', [start(), sse({ type: 'error', error: { type: 'billing_error', message: 'x' } })]],
      ['limit', bad(400, { type: 'invalid_request_error', message: 'You have reached your specified API usage limits.' })], ['limit', bad(429, { type: 'rate_limit_error', message: 'x', details: { error_code: 'enforced_spend_limit_reached' } })],
    ]) {
      env = makeEnv({ now: JAN, settings: BOTH, script: [s] }); const shown = []; r = await ask(env, { onText: x => shown.push(x) });
      assert.ok(r.text === 'DS 写的' && env.calls.length === 1 && env.dsCalls.length === 1, '不用再点一次'); same(shown, ['DS 写的']); same(r.swaps.map(w => w.label), ['DeepSeek']);
      same(env.toasts, ['Claude 说额度用完了，先换成 DeepSeek；之后会自动再试。']);
      const o = env.Claude.outInfo(); same([o.why, o.at, o.retryAt], [why, JAN, JAN + 6 * HOUR]); same([env.Claude.state(), env.AI.textAI().spare], ['out', 'out']);
      assert.ok(!env.store['tingkeben.claudeOut'].includes(KEY) && !env.store['tingkeben.claudeOut'].includes(KEY.slice(0, 8)), '记号里没有 key');
      await ask(env); assert.ok(env.calls.length === 1 && env.dsCalls.length === 2, '歇着的时候不再找 Claude');
    }
    // onSwitch 里改的 ds 字段算数；它自己出错也不连累这次写作
    env = makeEnv({ now: JAN, settings: BOTH, script: [bad(400, LOW)] }); const ds = { system: 'S', user: 'U', purpose: 'chat', thinking: false, onSwitch: () => { ds.maxTokens = 777; ds.user = '改过'; throw new Error('页面没了'); } };
    assert.equal(await env.AI.write('my_notes', { text: 'x' }, ds), 'DS 写的'); same([env.dsCalls[0].json.max_tokens, env.dsCalls[0].json.messages[1].content], [777, '改过']);

    // 顶着的 DeepSeek 也没余额：两家都要说，不能只说 DeepSeek
    const POOR = () => new Response('{}', { status: 402 });
    env = makeEnv({ now: JAN, settings: BOTH, script: [bad(400, LOW)], ds: POOR }); r = await ask(env); assert.equal(r.err.message, 'Claude 说额度用完了（每月送的额度预计 2 月 1 日到），顶着的 DeepSeek 也没余额了。给其中一家充值就能继续。');
    env = makeEnv({ now: JAN, settings: BOTH, store: { 'tingkeben.claudeDays': JSON.stringify({ '2027-01-05': 100 }) }, ds: POOR }); r = await ask(env); assert.match(r.err.message, /^Claude 这个月的额度用完了（2 月 1 日恢复），顶着的 DeepSeek 也没余额了。给 DeepSeek 充值，或者.*调高/);
    env = makeEnv({ now: JAN, settings: { ...BOTH, textProvider: 'deepseek' }, ds: POOR }); r = await ask(env); assert.equal(r.err.message, 'DeepSeek 账户余额不足（402），充值后再试。', '自己选的 DeepSeek：照旧');

    // 写到一半的不换；别的出错也不换
    env = makeEnv({ now: JAN, settings: BOTH, script: [[start(), open(0, 'text'), say(0, '半句'), sse({ type: 'error', error: { type: 'billing_error', message: 'x' } })]] });
    r = await ask(env); assert.ok(r.err.out && r.err.partial === '半句' && !env.dsCalls.length && !r.swaps.length, '写好的字不能突然没了'); assert.equal(r.err.message, 'Claude 写到一半说额度用完了，这次没写完。现在由 DeepSeek 顶着，再试一次就由它来写。', '说的是再点一次会怎样，不是几号恢复');
    r = await ask(env); assert.equal(r.text, 'DS 写的', '下一次就换了');
    env = makeEnv({ now: JAN, settings: BOTH, script: [[start(), open(0, 'text'), say(0, '\n '), sse({ type: 'error', error: { type: 'billing_error', message: 'x' } })]] }); r = await ask(env); assert.equal(r.text, 'DS 写的', '只写了个空行：等于没写，照样马上换');
    env = makeEnv({ now: JAN, script: [[start(), open(0, 'text'), say(0, '半句'), sse({ type: 'error', error: { type: 'billing_error', message: 'x' } })]] }); r = await ask(env); assert.match(r.err.message, /填一个 DeepSeek key.*写到一半停的/, '没有 DeepSeek 顶：不能说由它来写');
    for (const [name, s] of [['key 不对', bad(401, { type: 'authentication_error', message: 'x' })], ['地区', bad(403, { type: 'permission_error', message: 'region' })], ['忙', bad(529, { type: 'overloaded_error', message: 'x' })], ['限流', bad(429, { type: 'rate_limit_error', message: 'x' })], ['服务出错', bad(500, { type: 'api_error', message: 'x' })], ['断网', () => { throw new TypeError('Failed to fetch'); }], ['中途断', [start(), boom]], ['安全检查', reply('', 'refusal')], ['太长', bad(413, { type: 'x', message: 'x' })]]) {
      env = makeEnv({ now: JAN, settings: BOTH, script: [s] }); r = await ask(env); assert.ok(r.err && !r.err.out && !r.err.capped && !env.dsCalls.length && !r.swaps.length && env.Claude.state() === 'ok' && !env.toasts.length, name + '：不自动换');
    }
    // 没填 DeepSeek key：照实报，说清楚下一步
    env = makeEnv({ now: JAN, script: [bad(400, LOW)] }); r = await ask(env);
    assert.ok(r.err.out && r.err.account && /额度用完了.*填一个 DeepSeek key.*2 月 1 日到/.test(r.err.message) && !r.swaps.length, r.err && r.err.message); assert.ok(env.toasts.length === 1 && !/换成/.test(env.toasts[0]));
    assert.match(env.AI.textAI().need, /^Claude 说额度用完了（每月送的额度预计 2 月 1 日到），/, '自己充值的不会几号就「恢复」'); env.settings.deepseekKey = 'd'; assert.equal((await ask(env)).text, 'DS 写的', '填上 DeepSeek key 马上接上');
    // 开着「课堂翻译不用 DeepSeek」：换的只是写字的功能，别说成全换了
    const GUARD = { ...BOTH, blockClassDeepSeek: true };
    env = makeEnv({ now: JAN, settings: GUARD, script: [bad(400, LOW)] }); await ask(env); same(env.toasts, ['Claude 说额度用完了，笔记、问 AI 这些先换成 DeepSeek；之后会自动再试。']);
    env = makeEnv({ now: JAN, store: near100, settings: GUARD, script: [reply('x')] }); await ask(env); same(env.toasts, ['Claude 这个月的额度用完了，笔记、问 AI 这些已经自动换成 DeepSeek，2 月 1 日换回来。']);
    env = makeEnv({ now: JAN, store: { 'tingkeben.claudeDays': JSON.stringify({ '2027-01-05': 85 }) }, settings: GUARD, script: [reply('x')] }); await ask(env); assert.match(env.toasts[0], /到了上限，笔记、问 AI 这些会自动换成 DeepSeek，2 月 1 日换回来/);
    // 「额度用完了，几号恢复」全应用一句话：三种情况三个说法，没事时是空的
    const said = (o, more) => makeEnv({ now: JAN, settings: { ...BOTH, ...more }, store: o ? { 'tingkeben.claudeOut': JSON.stringify({ at: JAN - 1, why: o, retryAt: JAN + HOUR }) } : {} }).Claude.spent();
    same([said(), said('limit'), said('balance')], ['', 'Claude 说额度用完了（预计 2 月 1 日恢复）', 'Claude 说额度用完了（每月送的额度预计 2 月 1 日到）']);
    console.log('OK 到上限、接口说没额度：同一次请求里换 DeepSeek，只提示一次，新的一期换回来；写了一半的、别的出错都不换；没 DeepSeek key 说得清楚');
  }
  {
    // 停止：点了就不能又用 DeepSeek 发一遍
    let env = makeEnv({ now: JAN, settings: BOTH }), ctl = new AbortController(); env.script = [() => { ctl.abort(); return bad(400, LOW)(); }];
    let r = await ask(env, { signal: ctl.signal }); assert.ok(r.err.name === 'AbortError' && !env.dsCalls.length && !r.swaps.length);
    env = makeEnv({ now: JAN, settings: BOTH, store: { 'tingkeben.claudeDays': JSON.stringify({ '2027-01-05': 100 }) } }); ctl = new AbortController(); ctl.abort(); r = await ask(env, { signal: ctl.signal }); assert.ok(r.err.name === 'AbortError' && !env.dsCalls.length, '已经停了的，顶替的时候也不发');
    env = makeEnv({ now: JAN, settings: BOTH }); ctl = new AbortController(); env.Claude.run = async () => { ctl.abort(); throw Object.assign(new Error('x'), { capped: true, partial: '' }); }; r = await ask(env, { signal: ctl.signal }); assert.ok(r.err.name === 'AbortError' && !env.dsCalls.length);

    // 八个一起撞上：只提示一次，每个都各自换好
    env = makeEnv({ now: JAN, settings: BOTH, script: [bad(400, LOW)] }); const all = await Promise.all(Array.from({ length: 8 }, () => ask(env)));
    assert.ok(all.every(x => x.text === 'DS 写的' && x.swaps.length === 1)); same([env.calls.length, env.dsCalls.length, env.toasts.length], [8, 8, 1]);

    // 快到上限、前面的还没写完：这一次也交给 DeepSeek，不用等，也不说「用完了」
    env = makeEnv({ now: JAN, settings: BOTH, store: { 'tingkeben.claudeDays': JSON.stringify({ '2027-01-05': 79.95 }) }, script: [() => new Promise(res => { env.let = () => res(new Response(body(reply('先来的')), { status: 200 })); })] }); env.settings.claudeBudget = 80;
    const first = ask(env); await tick(); r = await ask(env); assert.ok(r.text === 'DS 写的' && r.swaps.length === 1 && !env.toasts.length && env.Claude.state() === 'ok'); env.let(); assert.equal((await first).text, '先来的');

    // 6 小时后自动再试：还是没有就接着歇、不再弹；有了就清掉
    env = makeEnv({ now: JAN, settings: BOTH, script: [bad(400, LOW), bad(400, LOW), reply('Claude 回来了')] }); await ask(env);
    env.now = JAN + 6 * HOUR - 1; assert.equal(env.Claude.state(), 'out'); env.now = JAN + 6 * HOUR; same([env.Claude.state(), env.Claude.outInfo()], ['ok', null]);
    r = await ask(env); assert.ok(r.text === 'DS 写的' && env.calls.length === 2 && env.Claude.outInfo().retryAt === JAN + 12 * HOUR); assert.equal(env.toasts.length, 1, '同一期里不每 6 小时弹一次');
    env.now = JAN + 12 * HOUR; r = await ask(env); assert.ok(r.text === 'Claude 回来了' && !('tingkeben.claudeOut' in env.store), '成功一次就清掉');
    env.script = [bad(400, LOW)]; await ask(env); assert.equal(env.toasts.length, 2, '恢复以后又用完：再说一次');
    // 新的一期比 6 小时先到：那时候就试
    env = makeEnv({ now: +new Date(2027, 0, 31, 22), settings: BOTH, script: [bad(400, LOW)] }); await ask(env); assert.equal(env.Claude.outInfo().retryAt, +new Date(2027, 1, 1)); env.now = +new Date(2027, 1, 1, 0, 1); assert.equal(env.Claude.state(), 'ok');
    // 没额度之前就发出去的那个，后来写完了：不能把刚记下的清掉
    env = makeEnv({ now: JAN, settings: BOTH, script: [() => new Promise(res => { env.let = () => res(new Response(body(reply('早发的')), { status: 200 })); }), bad(400, LOW)] });
    const early = ask(env); await tick(); env.now += 1000; await ask(env); env.let(); assert.equal((await early).text, '早发的'); assert.equal(env.Claude.state(), 'out');
    // 点「现在就再试」；设置里的「测试」歇着的时候也照发，通了就恢复
    env.Claude.retryNow(); same([env.Claude.state(), 'tingkeben.claudeOut' in env.store], ['ok', false]);
    env = makeEnv({ now: JAN, settings: BOTH, script: [bad(400, LOW), reply('OK')] }); await ask(env); env.now += 1000; await env.Claude.test(); assert.equal(env.Claude.state(), 'ok');
    // 别的标签页记下的也算；不设上限也照样认；没填 key 就是没填 key；存不进本机时这一页自己记着
    env = makeEnv({ now: JAN, settings: { ...BOTH, claudeBudgetOff: true }, store: { 'tingkeben.claudeOut': JSON.stringify({ at: JAN - HOUR, why: 'balance', retryAt: JAN + HOUR }) } }); assert.equal(env.Claude.state(), 'out'); env.settings.claudeKey = ''; assert.equal(env.Claude.state(), 'nokey');
    env = makeEnv({ now: JAN, settings: BOTH, broken: true, script: [bad(400, LOW)] }); await ask(env); await ask(env); same([env.Claude.state(), env.calls.length, env.dsCalls.length, env.toasts.length], ['out', 1, 2, 1]);
    // 存满了、本机还留着一条过了时间的老记号：看新记的那条，不能每次都去撞一遍
    env = makeEnv({ now: JAN, settings: BOTH, store: { 'tingkeben.claudeOut': JSON.stringify({ at: JAN - 9 * HOUR, why: 'balance', retryAt: JAN - 3 * HOUR }) }, script: [bad(400, LOW)] }); env.full = true; await ask(env); await ask(env); await ask(env); same([env.Claude.state(), env.calls.length, env.dsCalls.length], ['out', 1, 3]);
    env.full = null; env.now = JAN + 7 * HOUR; env.script = [reply('Claude 回来了')]; assert.equal((await ask(env)).text, 'Claude 回来了'); assert.equal(env.Claude.outInfo(), null, '成了两边都清掉');
    console.log('OK 停止后不再发；一起撞上只提示一次；6 小时后 / 新的一期自动再试，成了就清掉；早发晚到的不会误清');
  }
  {
    // JSON 类的活中途换家：照 DeepSeek 写回来的解析；「写满上限」是谁写的也要分清
    const study = { title: 't', markdown: 'm', sources: 's', parts: ['points'] }, good = '```json\n{"points":[{"id":"p1","title":"商誉","items":["x"],"page":""}]}\n```';
    let env = makeEnv({ now: JAN, settings: BOTH, script: [bad(400, LOW)], ds: dsReply(good) }); assert.equal((await env.AI.studyPack(study)).points[0].title, '商誉');
    assert.ok(env.dsCalls.length === 1 && env.dsCalls[0].json.response_format.type === 'json_object' && /复习材料，只要/.test(env.dsCalls[0].json.messages[1].content), '用的是 DeepSeek 自己那份提示词');
    env = makeEnv({ now: JAN, settings: BOTH, script: [reply('{"半截', 'max_tokens'), bad(400, LOW)], ds: dsReply('{"还是半截', 'length') }); await assert.rejects(env.AI.studyPack(study), e => !/精简版/.test(e.message), '第二遍是 DeepSeek 写的，不说「精简版」');
    env = makeEnv({ now: JAN, settings: BOTH, script: [bad(400, LOW)], ds: dsReply('{"preview":{"summary":"讲商誉"},"terms":[]}') }); assert.equal((await env.AI.prepPack({ name: 'a', text: 'b' })).preview.summary, '讲商誉');

    // 好几份课件同时在翻，翻到一半没额度：每一段都接得上，一段不漏，也只提示一次
    const code = read('study.js'), from = code.indexOf('const DocTr = '), docTr = code.slice(from, code.indexOf('\n})();', from) + 6);
    env = makeEnv({ now: JAN, settings: BOTH, script: [reply('## 第1页 C'), reply('## 第1页 C'), reply('## 第1页 C'), bad(400, LOW)], ds: dsReply('## 第2页 D') });
    const files = [1, 2, 3].map(n => ({ id: 'f' + n, name: n + '.pdf', text: [1, 2].map(k => `[第${k}页]\n` + 'a'.repeat(5900)).join('\n\n') })), job = { phase: () => job, len: () => job, sub: () => job, done: () => job };
    Object.assign(env.box, { Jobs: { start: () => job }, DB: { patch: async (_, id, fn) => { const f = files.find(x => x.id === id); fn(f); return f; } }, splitPages: t => t.split('\n\n').map((x, i) => ({ n: i + 1, text: x.replace(/^.*\n/, '') })) });
    const Tr = vm.runInContext(docTr + '\nDocTr', env.box), segs = Tr.progress(files[0]).total; assert.ok(segs >= 2);
    const done = await Promise.all(files.map(f => Tr.translate(f)));
    assert.ok(done.every(x => /C[\s\S]*D/.test(x)) && files.every(f => f.translationDone), '三份都翻完'); same([env.dsCalls.length, env.toasts.length], [3 * segs - 3, 1]);

    // 扫描件：前几页 Claude 读的，后面换成 DeepSeek，它不收图片：整份交给 Gemini，不能只剩半份
    env = makeEnv({ now: JAN, settings: { ...BOTH, geminiKey: 'fake-g' }, script: [reply('[第1页]'), bad(400, LOW)], ds: () => new Response('{"error":{"message":"image_url is not supported"}}', { status: 400 }) }); const real = env.box.fetch;
    env.box.fetch = async (u, o) => (/googleapis/.test(u) ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '整份' }] } }] }), { status: 200 }) : real(u, o));
    Object.assign(env.box, { btoa, Extract: { pageImages: async () => ({ pages: 8, images: async () => ['data:image/jpeg;base64,AAAA'] }) } });
    assert.equal((await env.AI.ocr({ size: 10, arrayBuffer: async () => new ArrayBuffer(4) }, 'application/pdf', 'a.pdf')).text, '整份'); assert.equal(env.dsCalls.length, 1);

    // 没填 Claude key：发给 DeepSeek 的和选「DeepSeek」时一字不差，也不会叫 onSwitch
    const bodies = []; for (const settings of [{ textProvider: 'deepseek', claudeKey: '', deepseekKey: 'd' }, { textProvider: 'claude', claudeKey: '', deepseekKey: 'd', claudeResetDay: 1, classClaude: true }]) { const e = makeEnv({ now: JAN, settings }), x = await ask(e, { json: true }); assert.ok(x.text === 'DS 写的' && !x.swaps.length && !e.calls.length && !e.toasts.length); bodies.push(e.dsCalls[0].body); }
    assert.equal(bodies[0], bodies[1]); assert.equal(bodies[0], JSON.stringify({ model: 'deepseek-flash', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: 'U' }], stream: true, stream_options: { include_usage: true }, max_tokens: 500, thinking: { type: 'disabled' }, response_format: { type: 'json_object' } }));
    console.log('OK 换家以后：JSON 照 DeepSeek 的读、并发翻课件一段不漏、扫描件不剩半份；没填 Claude key 时请求一字不变');
  }
  {
    // 问 AI：真的 answer()，页面那些函数换成假的。中途换成 DeepSeek：署名、上文条数、「深入」、写完没写完都按 DeepSeek 的来
    const code = read('study.js'), i = code.indexOf('    async function answer(g) {'), fn = code.slice(i, code.indexOf('/* ---------- 输入框 ---------- */', i));
    const chat = async (script, { mode = 'fast', g = {}, settings = BOTH, ds = dsReply('答案'), old = 6, reading = () => {} } = {}) => {
      const env = makeEnv({ now: JAN, settings, script, ds }), nop = () => {}, add = {};
      const store = { chat: [].concat(...Array.from({ length: old }, (_, k) => [{ role: 'user', content: '短标签' + k, q: '完整问题' + k }, { role: 'assistant', content: '答' + k }])) };
      Object.assign(add, { opt: { mode, deeper: !!g.deeper }, store, quote: null, qbox: {}, busy: null, mine: false, newTalk: false, olderOpen: false, follow: false, home: false, unsaved: false, session: null, course: { name: '会计' }, citeIdx: null, key: 'k', place: 'note', NAMES: { note: ['全部资料'] }, CITE_TIME: '', NEXT_ASK: '', STALL_MS: 1e6, answering: new Map(), wipes: new Map(), log: { isConnected: false },
        $$: () => [], setInterval: () => 0, clearInterval: nop, startAt: () => 0, isLast: () => true, peelNext: t => ({ text: String(t).trim(), next: [] }), clipThink: t => t, hideNext: t => t, hideOpenCite: t => t, saveChat: async () => {} });
      for (const k of ['paintBusy', 'taken', 'closeQuote', 'paint', 'jump', 'down', 'sayNow', 'settle', 'release', 'mark']) add[k] = nop;
      Object.assign(env.box, add); vm.runInContext(fn, env.box);
      await env.box.answer({ text: '什么是商誉', kind: 'note', wantRead: true, wantNext: false, scope: null, compose: async () => { reading(env); return { context: '材料', base: '材料', fresh: '', noteLine: '读了：笔记', steps: [], sum: '', miss: [] }; }, ...g });
      return { env, m: store.chat.at(-1), body: env.dsCalls.length ? env.dsCalls.at(-1).json : null };
    };
    let x = await chat([reply('Claude 答的')]); same([x.m.content, x.m.by, x.m.note, x.body], ['Claude 答的', 'Claude Sonnet 5.6', '读了：笔记 · 快速', null]);
    x = await chat([bad(400, LOW)]); same([x.m.content, 'by' in x.m, x.m.note, !!x.m.err], ['答案', false, '读了：笔记 · 快速', false], '换了以后不能还写 Claude');
    same([x.body.messages.length, x.body.messages[1].content, x.body.thinking.type, x.body.max_tokens], [10, '短标签2', 'disabled', 3000], 'DeepSeek 只带最近 8 条上文');
    // 和一开始就用 DeepSeek 发的一模一样
    const plain = await chat([], { settings: { deepseekKey: 'd', claudeKey: '' } }); same(x.body, plain.body); same(x.env.toasts.length, 1); assert.ok(!plain.env.calls.length && !('by' in plain.m));
    x = await chat([bad(400, LOW)], { g: { deeper: true } }); same([x.body.thinking.type, x.body.max_tokens, x.m.note, 'by' in x.m], ['enabled', 8000, '读了：笔记 · 详细思考', false], '「深入」只有 Claude 有：换成「详细」答'); assert.match(x.body.messages[0].content, /【详细思考模式】/); assert.equal(x.env.calls[0].json.model, 'claude-opus-5-6');
    // 备材料的时候别处刚好撞上没额度：发的时候已经是 DeepSeek，署名也得是它
    x = await chat([reply('Claude 答的')], { g: { deeper: true }, reading: env => { env.store['tingkeben.claudeOut'] = JSON.stringify({ at: JAN, why: 'balance', retryAt: JAN + HOUR }); } });
    same([x.m.content, 'by' in x.m, x.m.note, x.env.calls.length, x.body.messages.length, x.body.max_tokens], ['答案', false, '读了：笔记 · 详细思考', 0, 10, 8000]);
    // 换成 DeepSeek 以后中途断了（没说写完）：当成没写完，不能当成写完了
    x = await chat([bad(400, LOW)], { ds: dsReply('写了一半', null) }); assert.ok(x.m.pr.end === 'fail' && /和 DeepSeek 的连接中途断了/.test(x.m.note) && !('by' in x.m) && x.m.content === '写了一半');
    // 「用 DeepSeek 重答」还是直接找 DeepSeek
    x = await chat([reply('x')], { g: { ds: true } }); assert.ok(x.m.content === '答案' && !x.env.calls.length && !('by' in x.m));
    // 没有 DeepSeek key：报出来，给的是下一步
    x = await chat([bad(400, LOW)], { settings: {} }); assert.ok(x.m.err && /填一个 DeepSeek key/.test(x.m.content) && !x.body);

    // 学习讲义：进度和署名跟着换
    const ex = read('export.js'), j = ex.indexOf('  function startHandout('), hand = ex.slice(j, ex.indexOf('\n  function showRunning(', j));
    for (const [script, label, name] of [[[reply('讲义')], 'Claude', 'Claude Sonnet 5.6'], [[bad(400, LOW)], 'DeepSeek', 'DeepSeek deepseek-flash']]) {
      const env = makeEnv({ now: JAN, settings: BOTH, script }), phases = [], job = { phase: p => { phases.push(p); return job; }, len: () => job, sub: () => job, done: () => job }; let out; const over = new Promise(r => { out = r; });
      Object.assign(env.box, { running: null, last: null, Jobs: { start: () => job }, handoutPrompt: () => 'U', SYSTEM: () => 'S', transcriptOf: () => '', marksOf: () => [], confusedOf: () => [], noteBody: () => '', cleanMd: t => t, metaLine: () => '', showResult: () => out(), showRunning() {}, $: () => ({ hidden: true }) });
      vm.runInContext(hand, env.box); env.box.startHandout({ course: { id: 'c', name: '会计' }, files: [], notes: [], sessions: [] }, { title: 't', lang: 'zh' }); await over;
      assert.equal(env.box.last.model, name); assert.equal(phases.filter(p => /正在连接/.test(p)).at(-1), '正在连接 ' + label);
    }
    // 写到一半没额度：提示里那句「再试一次就由 DeepSeek 来写」要说全，不能截断
    {
      const env = makeEnv({ now: JAN, settings: BOTH, script: [[start(), open(0, 'text'), say(0, '讲义前半'), sse({ type: 'error', error: { type: 'billing_error', message: 'x' } })]] }), job = { phase: () => job, len: () => job, sub: () => job, done: () => job }; let out; const over = new Promise(r => { out = r; });
      Object.assign(env.box, { running: null, last: null, Jobs: { start: () => job }, handoutPrompt: () => 'U', SYSTEM: () => 'S', transcriptOf: () => '', marksOf: () => [], confusedOf: () => [], noteBody: () => '', cleanMd: t => t, metaLine: () => '', showResult: () => out(), showRunning() {}, $: () => ({ hidden: true }) });
      vm.runInContext(hand, env.box); env.box.startHandout({ course: { id: 'c', name: '会计' }, files: [], notes: [], sessions: [] }, { title: 't', lang: 'zh' }); await over;
      assert.equal(env.toasts.at(-1), '写到一半断了：Claude 写到一半说额度用完了，这次没写完。现在由 DeepSeek 顶着，再试一次就由它来写。已写的部分保留着');
    }
    // 重点 / 测验：没额度又没人顶，不叫人再点一次；别的出错照旧
    const fileStudy = read('study.js'), from2 = fileStudy.indexOf("  const PART_NAME = { points"), msgs = vm.runInNewContext(fileStudy.slice(from2, fileStudy.indexOf('  /* 一样一样出', from2)).replace(/\/\/ 把新生成的[\s\S]*?\n  }\n/, '') + ';doneMsg', {});
    assert.equal(msgs({ made: {}, failed: [['points', '没额度', true], ['quiz', '没额度', true]] }), '重点、测验题没出来（没额度）'); assert.equal(msgs({ made: { points: [1] }, failed: [['quiz', '忙', false]] }), '生成了 1 个重点；测验题没出来（忙），再点一次生成');
    assert.ok(/id="xp-save"/.test(ex) && ex.includes('model: r.model, handout: true'), '存进笔记时记的是真正写的那家');
    console.log('OK 问 AI、学习讲义中途换成 DeepSeek：署名、上文、回答方式、写没写完、进度文字都对');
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
    // 第一次来填 key 最常碰到「没余额」：先说去哪充、充好再点一次，不说几号恢复；按钮旁边已经写着，不再弹一条一样的
    const N = makeEnv({ settings: { deepseekKey: 'd' }, script: [bad(400, LOW)] }); await assert.rejects(N.Claude.test(), e => /key 是对的.*没有余额.*Billing 里充值或领额度，再点一次测试/.test(e.message) && !/恢复/.test(e.message)); assert.equal(N.toasts.length, 0); assert.equal(N.Claude.state(), 'out');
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

    // 扫描件：没开权限、key 管整个组织，是账号的事，直接说；图读不了、或者没额度又没 DeepSeek 顶的，整份转给 Gemini，而且说一声
    const scan = async (message, more = {}) => {
      const e = makeEnv({ settings: { geminiKey: 'fake-g', ...more }, script: [bad(400, { type: 'invalid_request_error', message })] }), claude = e.box.fetch; e.urls = [];
      e.box.fetch = async (u, o) => { e.urls.push(/googleapis/.test(u) ? 'gemini' : 'claude'); return /googleapis/.test(u) ? new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '识别结果' }] } }] }), { status: 200 }) : claude(u, o); };
      e.box.btoa = btoa; e.box.FileReader = class { readAsDataURL() { this.result = 'data:;base64,AAAA'; setTimeout(() => this.onload && this.onload(), 0); } };
      e.box.Extract = { pageImages: async () => ({ pages: 1, images: async () => ['data:image/jpeg;base64,AAAA'] }) };
      try { e.got = await e.AI.ocr({ size: 10, arrayBuffer: async () => new ArrayBuffer(4) }, 'application/pdf', 'a.pdf'); } catch (x) { e.err = x; }
      return e;
    };
    for (const [m, re] of [['your organization must have data retention enabled', /数据保留/], ['workspace id header is required', /整个组织/]]) {
      const e = await scan(m); assert.ok(e.err && re.test(e.err.message) && !e.urls.includes('gemini') && !e.toasts.some(t => /Gemini/.test(t)), m);
    }
    const e = await scan('image: could not process');
    assert.ok(e.got && e.got.text === '识别结果' && e.urls.at(-1) === 'gemini' && /a\.pdf.*改用 Gemini/.test(e.toasts[0]), '转给 Gemini 要说一声：' + e.toasts);
    {
      const x = await scan('Your credit balance is too low'); assert.ok(x.got && x.got.text === '识别结果' && !x.err, '不用再点一遍'); same(x.urls, ['claude', 'gemini']); assert.ok(x.toasts.some(t => t === 'Claude 没额度了，「a.pdf」改用 Gemini 识别。'), x.toasts.join());
    }
    { const x = await scan('Your credit balance is too low', { geminiKey: '' }); assert.ok(x.err && /余额不够.*填一个 DeepSeek key/.test(x.err.message), '没有 Gemini：照实报'); }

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
    const openDb = (saved, whole) => {   // whole：接着用另一个标签页留下的整份本机存储
      const store = whole || (saved ? { 'tingkeben.settings': JSON.stringify(saved) } : {}), on = {}, d = { store, on, again: 0, kept: () => JSON.parse(store['tingkeben.settings']) };
      const box = { console, EventTarget, indexedDB: {}, setTimeout: () => 0, localStorage: { getItem: k => store[k] || null, setItem: (k, v) => { store[k] = v; } }, Event: class { constructor(t) { this.type = t; } }, Claude: { retryNow: () => { d.again++; } } };
      box.window = { addEventListener: (t, f) => { on[t] = f; }, dispatchEvent() {} };
      d.S = vm.runInNewContext(read('db.js') + '\n;Settings', box); return d;
    };
    const OLD = { deepseekKey: 'd', deepseekModel: 'm', migrated2: true, migrated3: true, migrated4: true, migrated5: true };
    const { S, store, on } = openDb(OLD), s = S.load();
    same([s.deepseekKey, s.deepseekModel, s.textProvider, s.claudeKey, s.claudeBudget, s.claudeBudgetOff, s.claudeMain], ['d', 'm', 'claude', '', 100, false, '']);
    on.storage({ key: 'tingkeben.settings', newValue: JSON.stringify({ migrated6: true, textProvider: 'deepseek', claudeKey: 'c', claudeBudget: 5, claudeResetDay: 15, geminiKey: 'other' }) });
    same([S.load().textProvider, S.load().claudeBudget, S.load().claudeResetDay, S.load().geminiKey], ['deepseek', 5, 15, '']);
    on.storage({ key: 'tingkeben.settings', newValue: JSON.stringify({ claudeMain: 'claude-haiku-5-5', claudeFast: 'claude-sonnet-5-6', claudeDeep: 'claude-opus-5-5' }) });
    S.save({ theme: 'dark' });
    same(['claudeMain', 'claudeFast', 'claudeDeep'].map(k => JSON.parse(store['tingkeben.settings'])[k]), ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-5'], '另一页换了三档模型，这一页存别的设置时不能写回旧的');

    // 搬家：原来用 DeepSeek 的地方都改成先用 Claude；只搬一次，后来自己改回去的不再动
    const four = x => [x.textProvider, x.classClaude, x.translateProvider, x.draftMode], now = { now: +new Date(2027, 0, 10) };
    same([...four(openDb(null).S.load()), openDb(null).S.load().claudeResetDay], ['claude', true, 'pool', 'free', 1], '新装的');
    for (const [name, had, want] of [
      ['全用 DeepSeek', { textProvider: 'deepseek', classClaude: false, translateProvider: 'deepseek', draftMode: 'deepseek' }, ['claude', true, 'claude', 'claude']],
      ['免费的为主', { textProvider: 'deepseek', translateProvider: 'pool', draftMode: 'free' }, ['claude', true, 'pool', 'free']], ['草稿关着', { translateProvider: 'pool', draftMode: 'off' }, ['claude', true, 'pool', 'off']],
    ]) for (const claudeKey of ['', 'c']) {
      const d = openDb({ ...OLD, ...had, claudeKey }); same(four(d.S.load()), want, name); same(four(d.kept()), want, '马上存下来'); assert.equal(d.kept().migrated6, true); assert.equal(!!d.kept().newClaude, !!claudeKey, '填了 Claude key 的，首页要说一声');
      // 有 Claude key 就用 Claude；没填的和搬家前一样用 DeepSeek
      const e = makeEnv({ ...now, settings: d.S.load() }), before = makeEnv({ ...now, settings: { ...OLD, ...had, claudeKey: '' } }), see = x => [x.AI.textAI().id, x.AI.textAI().ready, x.AI.translateProvider(), x.AI.translateBlocker({ classroom: true }), x.AI.roomy()];
      if (claudeKey) same([e.AI.textAI().id, e.AI.translateProvider()], ['claude', want[2]], name); else { same(see(e), see(before), name + '：没填 Claude key，实际效果不变'); if (want[3] === 'claude') assert.equal(e.AI.draftBy(), 'deepseek'); }
      d.S.save({ textProvider: 'deepseek', translateProvider: 'deepseek', draftMode: 'deepseek', classClaude: false }); same(four(openDb(d.kept()).S.load()), ['deepseek', false, 'deepseek', 'deepseek'], '搬过以后自己选的 DeepSeek 不再动');
    }
    // 两个标签页：那一页填了 DeepSeek key、换了翻译方式，这一页马上跟上，存别的设置也不会写回去
    { const d = openDb({ ...OLD, migrated6: true, deepseekKey: '', translateProvider: 'pool' }); d.S.load(); d.on.storage({ key: 'tingkeben.settings', newValue: JSON.stringify({ migrated6: true, deepseekKey: 'new', translateProvider: 'claude', draftMode: 'claude' }) });
      same([d.S.load().deepseekKey, d.S.load().translateProvider, d.S.load().draftMode], ['new', 'claude', 'claude']); d.S.save({ theme: 'dark' }); same([d.kept().deepseekKey, d.kept().translateProvider], ['new', 'claude']); }
    // 升级时还开着的旧版页面一存设置，整份都是升级前的老值，记号也没了：这一页不跟；重新打开也按自己选过的还原，不会退回 DeepSeek，也不会把后来自己选的「只用 DeepSeek」改掉
    for (const mine of [{}, { textProvider: 'deepseek', translateProvider: 'deepseek', draftMode: 'off', classClaude: false }]) {
      const old = { ...OLD, textProvider: 'deepseek', classClaude: false, translateProvider: 'deepseek', draftMode: 'deepseek', claudeKey: 'c' }, d = openDb(old); d.S.load(); d.S.save(mine); const want = four(d.S.load()), raw = JSON.stringify({ ...old, captionSize: 24 });
      d.store['tingkeben.settings'] = raw; d.on.storage({ key: 'tingkeben.settings', newValue: raw }); same(four(d.S.load()), want, '开着的这一页');
      const again = openDb(null, d.store); same(four(again.S.load()), want, '重新打开'); assert.equal(again.S.load().captionSize, 24); assert.equal(again.kept().migrated6, true);
    }
    // 换了 key：上一个 key 说的「没额度」不算数；改别的设置不清
    { const d = openDb(OLD); d.S.save({ theme: 'x' }); assert.equal(d.again, 0); d.S.save({ claudeKey: 'c1' }); d.S.save({ claudeKey: 'c1', theme: 'y' }); assert.equal(d.again, 1); d.S.save({ claudeKey: 'c2' }); d.S.save({ claudeKey: '' }); assert.equal(d.again, 3); }
    { const e = makeEnv({ ...now, settings: BOTH }); e.script = [() => { e.settings.claudeKey = 'new-key'; return bad(400, LOW)(); }]; await ask(e); assert.equal(e.Claude.state(), 'ok', '等回话时换了 key：记号不能记到新 key 头上'); }

    const sync = read('sync.js'), keys = n => vm.runInNewContext(sync.match(new RegExp(`const ${n} = (\\[[^\\]]*\\])`))[1]);
    for (const n of ['MOVE_KEYS', 'VAULT_KEYS']) { assert.ok(keys(n).includes('claudeKey'), n); assert.ok(!keys(n).some(k => /^(textProvider|claude(?!Key$))/.test(k)), '用哪家和上限不跟着 key 走：' + n); }
    // 旧版设备存在云上 / 搬设置那串码里的「DeepSeek」：拉下来不能把搬好的又改回去；新版自己选的 DeepSeek 照收
    {
      const cut = (x, y) => { const i = sync.indexOf(x), j = sync.indexOf(y, i); assert.ok(i >= 0 && j > i, x); return sync.slice(i, j); };
      const dev = local => { const set = { ...local }, box = { Settings: { load: () => set, save: p => Object.assign(set, p) }, btoa, atob, escape, unescape, encodeURIComponent, decodeURIComponent, Date, puts: [], vaultMute: false }; box.putJSON = async (_, v) => { box.puts.push(JSON.parse(JSON.stringify(v))); };
        vm.createContext(box); vm.runInContext(cut('  const MOVE_KEYS = ', '  /* ---------- 听课本云服务') + cut('  const VAULT_KEYS = ', '  /* 账号：') + cut('  function applyVault(', '  // 第一次由用户'), box); return { set, box, two: () => [set.translateProvider, set.draftMode] }; };
      const DS = { translateProvider: 'deepseek', draftMode: 'deepseek' }, CL = { translateProvider: 'claude', draftMode: 'claude' }, FREE = { translateProvider: 'pool', draftMode: 'free' };
      const pull = (local, v) => { const d = dev(local); d.box.applyVault(v); return d.two(); };
      same(pull(CL, { at: 1, settings: DS }), ['claude', 'claude'], '旧版存的：不改回去'); same(pull(FREE, { at: 1, settings: DS }), ['claude', 'claude']); same(pull(DS, { at: 1, settings: DS }), ['deepseek', 'deepseek'], '这台自己选了 DeepSeek：不动'); same(pull(CL, { at: 1, settings: FREE }), ['pool', 'free']);
      const up = dev(DS); await up.box.uploadSettings(); assert.equal(up.box.puts[0].migrated6, true); same(pull(CL, up.box.puts[0]), ['deepseek', 'deepseek'], '新版存上去的是自己选的，照收');
      // 还没更新的设备只认「DeepSeek / 免费」：「claude」会让它翻译变成模型池、草稿没有。给它看的换成它认得的，新版自己的照原样
      for (const [deepseekKey, old] of [['k', ['deepseek', 'deepseek']], ['', ['pool', 'free']]]) {
        const d = dev({ ...CL, deepseekKey }); await d.box.uploadSettings(); const v = d.box.puts[0]; same([v.settings.translateProvider, v.settings.draftMode], old, '旧版读 settings 里的'); same(pull(FREE, v), ['claude', 'claude'], '新版读得到真正选的'); same(pull(DS, v), ['claude', 'claude']);
        const moved = JSON.parse(decodeURIComponent(escape(atob(d.box.exportSettings().slice(5))))); assert.equal(moved.draftMode, old[1]); const to = dev(FREE); to.box.importSettings(d.box.exportSettings()); assert.equal(to.set.draftMode, 'claude');
      }
      const code = o => 'TKB1:' + btoa(unescape(encodeURIComponent(JSON.stringify(o)))), paste = (local, c) => { const d = dev(local); d.box.importSettings(c); return d.set; };
      assert.equal(paste(CL, code({ draftMode: 'deepseek', deepseekKey: 'k' })).draftMode, 'claude'); same([paste(FREE, dev({ ...DS, deepseekKey: 'k' }).box.exportSettings()).draftMode, paste(FREE, dev({ ...DS, deepseekKey: 'k' }).box.exportSettings()).deepseekKey], ['deepseek', 'k']);
      assert.equal(vm.runInContext("importSettings(exportSettings())", dev({ deepseekKey: 'k' }).box), 1, '「导入了 N 项」里不算那个记号');
    }

    // 用量页：记账用到的每一种用途都叫得出名字（DeepSeek 顶着读扫描件、讲课件时也一样），不能花了钱却不列
    const app = read('app.js'), names = vm.runInNewContext(app.match(/const PURPOSE = (\{[^}]*\})/)[1].replace(/^/, '(') + ')');
    for (const f of fs.readdirSync(path.join(__dirname, '..')).filter(x => x.endsWith('.js'))) for (const [, p] of read(f).matchAll(/purpose: '(\w+)'/g)) assert.ok(p === 'test' || names[p], `${f} 的「${p}」在用量页没有名字`);

    const html = read('index.html'), sw = read('sw.js'), v = sw.match(/const V = '(\d+)'/)[1];
    for (const f of ['prompts-claude.js', 'claude.js']) assert.ok(html.includes(`src="${f}?v=${v}"`) && sw.includes(`withV('${f}')`), f + ' 要登记在 index.html 和 sw.js');
    const at = f => html.indexOf(`src="${f}?`); assert.ok(at('ai.js') < at('prompts-claude.js') && at('prompts-claude.js') < at('claude.js') && at('claude.js') < at('brief.js'), '加载顺序');
    assert.equal(new Set(html.match(/\?v=\d+/g)).size, 1, '构建号要一致');
    console.log('OK 用哪家只看一个函数、老设置照读、搬家只搬一次（没填 Claude key 的效果不变）、旧设备存的不会改回去、密钥名单、文件登记');
  }

  console.log('全部通过：check_claude');
  process.exit(0);   // 「挂住的连接」那几条留着没跑完的假定时器，直接收工
})().catch(e => { console.error(e); process.exit(1); });
