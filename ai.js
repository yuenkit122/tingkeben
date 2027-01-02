/* AI 调用：DeepSeek 生成笔记，Gemini 负责翻译和扫描件识别 */
const AI = (() => {
  const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
  const DEEPSEEK = 'https://api.deepseek.com';

  class AIError extends Error {
    constructor(msg, status) { super(msg); this.status = status; }
  }

  function friendly(provider, status, body) {
    let detail = '';
    try { const j = JSON.parse(body); detail = j.error?.message || j.message || ''; } catch (e) { detail = (body || '').slice(0, 200); }
    // Gemini 的 key 填错时回的是 400 + 一段英文，不是 401
    if (status === 400 && /api[ _]key/i.test(detail)) return `${provider} 不认这个 API key。去「设置」检查 key 有没有填错、有没有多复制空格。`;
    if (status === 401 || status === 403) return `${provider} 拒绝了这个 API key（${status}）。去「设置」检查 key 是否正确、是否已开通。${detail ? '\n' + detail : ''}`;
    if (status === 402) {
      // 本来就是 Claude 没额度才换过来顶的：两家都要说，不然只看到 DeepSeek 没钱，会以为是 DeepSeek 的事
      const st = provider === 'DeepSeek' ? textAI().spare : '';
      return !st ? `${provider} 账户余额不足（402），充值后再试。` : `${Claude.spent()}，顶着的 DeepSeek 也没余额了。${st === 'cap' ? '给 DeepSeek 充值，或者去设置把 Claude 的每月上限调高，就能继续。' : '给其中一家充值就能继续。'}`;
    }
    if (status === 429) return `${provider} 请求太频繁或额度用完（429），等一会儿再试。${detail ? '\n' + detail : ''}`;
    if (status === 404) return `${provider} 找不到这个模型（404）。去「设置」换一个模型名。${detail ? '\n' + detail : ''}`;
    return `${provider} 出错（${status}）：${detail || '未知错误'}`;
  }

  const KEY_NAMES = { gemini: ['geminiKey', 'Gemini'], deepseek: ['deepseekKey', 'DeepSeek'] };
  function needKey(name) {
    const s = Settings.load();
    const [field, label] = KEY_NAMES[name];
    const k = s[field];
    if (!k) throw new AIError(`还没填 ${label} 的 API key，先去「设置」填。`, 0);
    return k.trim();
  }

  /* 生成笔记固定用 DeepSeek（对比过 GLM-5.3-Flash：GLM 慢 4 倍，而且不允许网页直接调用） */
  /* ---------- 用量记账（按月，存在本机） ---------- */
  const COST_KEY = 'tingkeben.costs';
  const Costs = {
    month: () => { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'); },   // 本机日期，和 Claude 按天记的账同一个月；按 UTC 算的话，国内每月 1 号早上八点前花的会算进上个月
    all() { try { return JSON.parse(localStorage.getItem(COST_KEY) || '{}'); } catch (e) { return {}; } },
    add(kind, patch) {
      const all = this.all(), m = this.month();
      const row = all[m] = all[m] || {};
      const k = row[kind] = row[kind] || {};
      for (const [a, v] of Object.entries(patch)) k[a] = (k[a] || 0) + (v || 0);
      try { localStorage.setItem(COST_KEY, JSON.stringify(all)); } catch (e) {}
    },
    // DeepSeek 价格（元 / 百万 tokens），可在设置里改
    price() { const s = Settings.load(); return { miss: Number(s.dsPriceIn) || 2, hit: Number(s.dsPriceHit) || 0.04, out: Number(s.dsPriceOut) || 8 }; },
    yuan(ds) { const p = this.price(); return ((ds.miss || 0) * p.miss + (ds.hit || 0) * p.hit + (ds.out || 0) * p.out) / 1e6; },
  };
  function recordDs(u, purpose) {
    if (!u) return;
    const hit = u.prompt_cache_hit_tokens || 0, miss = u.prompt_cache_miss_tokens != null ? u.prompt_cache_miss_tokens : Math.max(0, (u.prompt_tokens || 0) - hit);
    Costs.add('deepseek', { calls: 1, hit, miss, out: u.completion_tokens || 0 });
    Costs.add('ds_' + (purpose || 'other'), { calls: 1, hit, miss, out: u.completion_tokens || 0 });
  }

  function notesProvider() {
    const s = Settings.load();
    return { id: 'deepseek', label: 'DeepSeek', url: DEEPSEEK + '/chat/completions', model: s.deepseekModel || 'deepseek-flash', thinking: s.deepseekThinking };
  }

  /* ---------- 文字 AI 现在用哪家 ----------
     笔记、问 AI、重点和测验、速览、课上没跟上、课件翻译这些「写字」的功能，能不能用、用哪家，都问这一个函数，别再各自去看 deepseekKey。
     设置里选了 Claude（默认）、而且填了 Claude key，才算用 Claude；其他情况一律是 DeepSeek，和以前一样。
     Claude 这个月的额度用完了，就由 DeepSeek 顶着，到了新的一期自动换回来（见 claude.js 的 state）。
     课堂翻译、实时转写、手写识别不归这里管（看 translateBlocker 和 geminiKey）。
     返回 { id: 'claude' | 'deepseek', label: 给人看的名字, ready: 有没有 key 可用, need: 不能用时该怎么办（能用时是空的），
            lack: 不能用时缺的是哪家的 key（给「还没填：…」这种短状态用；key 有了只是没切换时是空的）,
            spare: 现在是不是 DeepSeek 在顶替 Claude：'' 不是 | 'cap' Claude 花到每月上限了 | 'out' Claude 说没额度了 } */
  function textAI(s = Settings.load()) {
    const filled = k => !!String(s[k] || '').trim();
    const ready = filled('deepseekKey');
    if (s.textProvider === 'claude' && filled('claudeKey')) {
      const st = claudeState(s);
      if (st === 'ok') return { id: 'claude', label: 'Claude', ready: true, need: '', lack: '', spare: '' };
      if (!ready) return { id: 'claude', label: 'Claude', ready: false, need: `${Claude.spent(s)}，去设置里填一个 DeepSeek key 就能自动接上`, lack: 'DeepSeek', spare: '' };
      return { id: 'deepseek', label: 'DeepSeek', ready: true, need: '', lack: '', spare: st };
    }
    return { id: 'deepseek', label: 'DeepSeek', ready, spare: '', lack: ready || filled('claudeKey') ? '' : s.textProvider === 'claude' ? 'Claude' : 'DeepSeek', need: ready ? '' : filled('claudeKey') ? '先去设置里把「文字 AI 用哪家」换成 Claude（key 已经填好了），或者填 DeepSeek key' : s.textProvider === 'claude' ? '先去设置里填 Claude key（填 DeepSeek key 也行）' : '先去设置里填 DeepSeek key' };
  }

  const claudeState = s => (typeof Claude === 'undefined' ? 'ok' : Claude.state(s));

  // 长文现在由谁来写：「用 X 生成」「正在连接 X」和笔记记录里的 model 都看这里。name 是给人看的模型名
  const writer = (id = textAI().id) => {
    const model = id === 'claude' ? Claude.modelOf('main') : notesProvider().model;
    return { id, label: id === 'claude' ? 'Claude' : 'DeepSeek', model, name: id === 'claude' ? Claude.nameOf(model) : model };
  };

  /* ---------- 分流 ----------
     所有「写字」的功能都从这里发请求，各处不用自己判断用哪家：
     id      这件事在 prompts-claude.js 里的编号
     params  给 Claude 的材料，已经分好类。写成函数的话，只有真的用 Claude 时才会去拼
     ds      给 DeepSeek 的整份参数，原样交给 deepseekStream（选 DeepSeek 时和 2.9.0 一字不差）。
             回调、signal、purpose 两家共用这里面的；提示词、json、maxTokens、thinking 是 DeepSeek 自己的，Claude 那边写在提示词文件里
     Claude 一个字还没写就说没额度了：这一次马上改由 DeepSeek 写，不用再点一遍。写到一半的不换（写好的字会突然没了）；别的出错照旧报出来，不换。
     ds.onSwitch(现在写的是谁，同 writer()，多一个 held：额度没用完、只是别的请求占着位置)：DeepSeek 顶替 Claude 时，发请求之前叫一次，署名、进度文字、ds 里的字段都可以在里面改。
     一开头就在顶替的也会叫：调用方先看了用哪家、过一会儿才发，这中间可能刚好换了 */
  async function write(id, params, ds) {
    const swap = e => {
      if (ds.signal && ds.signal.aborted) throw Object.assign(new Error('已取消'), { name: 'AbortError' });
      try { if (ds.onSwitch) ds.onSwitch(Object.assign(writer('deepseek'), { held: !!(e && e.held) })); } catch (err) {}   // 页面那边画界面出错，不能连累这次写作
    };
    const now = textAI();
    if (now.id !== 'claude') { if (now.spare) swap(); return AI.deepseekStream(ds); }
    const { onText, onThinking, onAlive, onFinish, signal, purpose } = ds;
    try { return await Claude.run(id, typeof params === 'function' ? params() : params, { onText, onThinking, onAlive, onFinish, signal, purpose }); }
    catch (e) {
      if (!(e.capped || e.out) || String(e.partial || '').trim() || !String(Settings.load().deepseekKey || '').trim()) throw e;
      swap(e);
    }
    return AI.deepseekStream(ds);
  }

  // 这次是不是因为 Claude 没额度、又没有 DeepSeek 顶着才没写成：是的话再点一次也没用，别叫人再点
  const spentOut = e => !!(e && (e.out || e.capped)) && !textAI().ready;

  // 写到字数上限被掐断时，接在正文后面的那句话（DeepSeek 和 Claude 用同一句）
  const CUT_NOTE = '\n\n> ⚠️ 内容太长，写到这里被截断了（到了单次输出上限）。可以少选几份材料分开生成，或者让 AI「接着写」。';

  /* ---------- 流式生成笔记 ---------- */
  /* onAlive：连接上每来一点数据就叫一次（排队时的 keep-alive、思考内容也算），给调用方判断「连接是不是挂死了」用；
     onFinish(原因)：流结束时叫一次，原因是 'length' 表示写到字数上限被掐断（json 模式下正文里不会加提示，调用方自己处理） */
  async function deepseekStream({ system, user, messages, onText, onThinking, onAlive, onFinish, signal, thinking, json, maxTokens, purpose }) {
    const p = notesProvider();
    const key = needKey(p.id);
    const useThink = thinking === undefined ? p.thinking : thinking;
    const body = {
      model: p.model,
      messages: [{ role: 'system', content: system }, ...(messages || [{ role: 'user', content: user }])],
      stream: true, stream_options: { include_usage: true },
      max_tokens: maxTokens || 32000,
      thinking: { type: useThink ? 'enabled' : 'disabled' },
    };
    if (json) body.response_format = { type: 'json_object' };
    let res;
    try {
      res = await fetch(p.url, {
        method: 'POST', signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
        body: JSON.stringify(body),
      });
    } catch (e) {
      if (e.name === 'AbortError') throw e;
      // net：没连上（下面「写到一半断了」也带）。对方根本没回状态码，和 key 不对、余额不足那种明确的报错不是一回事，课后速览据此决定要不要自己再试一次
      throw Object.assign(new AIError(`连不上 ${p.label}（${e.message}）。检查网络；如果一直这样，可能是 ${p.label} 不允许网页直接调用，去「设置」换另一个模型。`, 0), { net: true });
    }
    if (!res.ok) {
      const raw = await res.text();
      // 材料超过模型一次能读的长度：单独标出来（tooLong），问 AI 那边会自动少带一些再试
      if ((res.status === 400 || res.status === 413) && /context|too long|too large|maximum|max.{0,12}(length|tokens)|token limit|exceed/i.test(raw)) {
        const err = new AIError(`${p.label} 说这次给的材料太长，一次读不下。少选几份课件 / 录音再试。`, res.status);
        err.tooLong = true; throw err;
      }
      throw new AIError(friendly(p.label, res.status, raw), res.status);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '', text = '', think = '', finish = '';
    while (true) {
      let value, done;
      try { ({ value, done } = await reader.read()); }
      catch (e) {
        if (e.name === 'AbortError' || (signal && signal.aborted)) throw e;
        // 写到一半网络断了：Safari 报的是英文「Load failed」，换成人话（已经写出来的部分调用方会留着）
        throw Object.assign(new AIError(`和 ${p.label} 的连接中途断了（网络不稳？）${text ? '，已经写出来的部分留着' : ''}。`, 0), { net: true });
      }
      if (done) break;
      if (onAlive) { try { onAlive(); } catch (e) {} }
      buf += dec.decode(value, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data:')) continue;
        const data = t.slice(5).trim();
        if (data === '[DONE]') { finish = finish || 'stop'; continue; }
        try {
          const j = JSON.parse(data);
          if (j.usage) recordDs(j.usage, purpose);
          if (j.choices?.[0]?.finish_reason) finish = j.choices[0].finish_reason;
          const d = j.choices?.[0]?.delta || {};
          if (d.reasoning_content) { think += d.reasoning_content; onThinking && onThinking(think); }
          if (d.content) { text += d.content; onText && onText(text); }
        } catch (e) { /* 半行，忽略 */ }
      }
    }
    if (onFinish) { try { onFinish(finish); } catch (e) {} }
    if (!text.trim()) throw new AIError(`${p.label} 没有返回内容，换个模型或少选几个文件再试。`, 0);
    // 写到字数上限被掐断：以前照常当成写完了，笔记 / 回答缺了后半截也没人知道
    if (finish === 'length' && !json && (purpose === 'chat' || purpose === 'notes')) { text += CUT_NOTE; onText && onText(text); }
    return text;
  }

  /* ---------- Gemini：普通请求 ---------- */
  async function gemini({ model, parts, json, schema, temperature = 0.3, signal, maxTokens }) {
    const key = needKey('gemini');
    const generationConfig = { temperature };
    if (maxTokens) generationConfig.maxOutputTokens = maxTokens;
    if (json) { generationConfig.responseMimeType = 'application/json'; if (schema) generationConfig.responseSchema = schema; }
    const res = await fetch(`${GEMINI}/models/${model}:generateContent`, {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts }], generationConfig }),
    }).catch(e => {
      if (e && e.name === 'AbortError') throw e;
      // 浏览器这里只会给一句英文 Load failed / Failed to fetch
      throw new AIError('连不上 Gemini：网络断了，或者现在这个网络访问不了 Google。检查网络后再试。', 0);
    });
    const raw = await res.text();
    if (!res.ok) throw new AIError(friendly('Gemini', res.status, raw), res.status);
    const j = JSON.parse(raw);
    Costs.add('gemini', { calls: 1, tokens: j.usageMetadata?.totalTokenCount || 0 });
    const text = (j.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('');
    if (!text) throw new AIError('Gemini 没有返回内容' + (j.promptFeedback?.blockReason ? '（' + j.promptFeedback.blockReason + '）' : ''), 0);
    if (json) {
      try { return JSON.parse(text); } catch (e) {
        const m = text.match(/\{[\s\S]*\}/); if (m) return JSON.parse(m[0]);
        throw new AIError('Gemini 返回的格式不对', 0);
      }
    }
    return text;
  }

  const b64 = buf => {
    const bytes = new Uint8Array(buf); let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };

  /* 扫描版 PDF / 照片 / 全是图的 PPT：用 DeepSeek（flash）或 Claude 识图读出文字，看设置里选了哪家。
     一次送 4 页图片，逐批拼起来；那家没配 key 或不接受图片时，才退回 Gemini。
     返回 { text, pages } */
  const OCR_PROMPT = '这是一份大学课件（或白板/讲义照片）。逐页完整转写上面所有文字，保持原文语言，不要翻译、不要总结。每页用一行“[第N页]”开头。标题保留层级，数学公式用 LaTeX（行内 $…$），表格用 Markdown 表格，图表用一句话说明它表达了什么，写成“（图：……）”。只输出转写内容。';
  async function ocr(blob, mimeType, name, onProgress) {
    const s = Settings.load();
    if (!textAI(s).ready) {
      if (s.geminiKey) return { text: await geminiOcr(blob, mimeType), pages: null };
      throw new AIError(`识图读不了这份课件：${textAI(s).need}。`, 0);
    }
    const doc = await Extract.pageImages(blob, name || 'file.pdf');
    const BATCH = 4, parts = [];
    let swapped = false;   // 中途换成 DeepSeek 读了：它可能不收图片，这时也能整份交给 Gemini
    for (let from = 1; from <= doc.pages; from += BATCH) {
      const to = Math.min(doc.pages, from + BATCH - 1);
      onProgress && onProgress(`${from}–${to} / ${doc.pages} 页`);
      const imgs = await doc.images(from, to);
      let text;
      try {
        text = await write('ocr', { imgs, from, to, pages: doc.pages }, {
          system: '你是课件文字识别（OCR）助手，只输出图片里的文字转写。',
          messages: [{ role: 'user', content: [
            { type: 'text', text: OCR_PROMPT + `\n这一批是第 ${from}–${to} 页（共 ${doc.pages} 页），页码从 ${from} 开始编。` },
            ...imgs.map(url => ({ type: 'image_url', image_url: { url } })),
          ] }],
          thinking: false, maxTokens: 8000, purpose: 'ocr', onSwitch: () => { swapped = true; },
        });
      } catch (e) {
        // 不收图片（400 / 422）且有 Gemini key：整份交给 Gemini，别直接报「读不了」。
        // Claude 没额度了、DeepSeek 又没接上的，也整份交给 Gemini，不用再点一遍。账号没开权限这些也是 400：那是账号的事，直接告诉用户，别不声不响地换一家
        const spent = !!(e.out || e.capped);
        if (s.geminiKey && (spent || ((from === 1 || swapped) && [400, 404, 415, 422].includes(e.status) && !e.account))) {
          if (e.provider === 'claude' && typeof toast === 'function') toast(`Claude ${e.held ? '这个月的上限快到了，' : spent ? '没额度了，' : '没读成'}「${name || '这份课件'}」${spent ? '' : '，这份'}改用 Gemini 识别。`, 6000);
          return { text: await geminiOcr(blob, mimeType), pages: null };
        }
        throw e;
      }
      parts.push(String(text || '').trim());
    }
    const text = parts.join('\n\n').trim();
    if (!text) throw new AIError('识图没读出文字（可能整份都是图、没有字）', 0);
    return { text, pages: doc.pages };
  }
  async function geminiOcr(blob, mimeType) {
    if (blob.size > 19 * 1024 * 1024) throw new AIError('文件超过 19MB，Gemini 一次读不了，先拆小一点。', 0);
    const data = b64(await blob.arrayBuffer());
    return gemini({
      model: Settings.load().geminiSmartModel,
      temperature: 0.1,
      parts: [
        { inlineData: { mimeType, data } },
        { text: '这是一份大学课件（或白板/讲义照片）。逐页完整转写上面所有文字，保持原文语言，不要翻译、不要总结。每页用一行“[第N页]”开头。标题保留层级，表格用 Markdown 表格，图表用一句话说明它表达了什么，写成“（图：……）”。只输出转写内容。' },
      ],
    });
  }

  /* ---------- 课堂实时翻译（一段一段翻） ---------- */
  const TRANSLATE_SCHEMA = {
    type: 'OBJECT',
    properties: {
      items: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            id: { type: 'STRING' },
            en_fixed: { type: 'STRING', description: '修正识别错误后的英文；没错就照抄原文' },
            zh: { type: 'STRING', description: '中文翻译' },
            important: { type: 'BOOLEAN', description: '是否是考试/作业/截止日期/老师强调的重点' },
          },
          required: ['id', 'en_fixed', 'zh', 'important'],
        },
      },
      terms: { type: 'ARRAY', items: { type: 'OBJECT', properties: { en: { type: 'STRING' }, zh: { type: 'STRING' } }, required: ['en', 'zh'] } },
    },
    required: ['items', 'terms'],
  };

  /* ---------- 正式翻译：免费模型池 ----------
     按顺序轮流用几家的免费额度：哪家慢（5 秒没出字）、报错或额度用完，就自动换下一家。
     每家今天用了多少次记在本机，快到上限就先跳过。 */
  const POOL = [
    // Groq 的免费额度按模型分别算（实测每个模型每天 1000 次、每分钟 8000 token），同一个 key 用两个模型
    { id: 'groq', label: 'Groq · Qwen', keyField: 'groqKey', modelField: 'groqModel', defModel: 'qwen/qwen3.8-27b', kind: 'openai', base: 'https://api.groq.com/openai/v1', rpm: 30, rpd: 1000, tpm: 8000, extra: { reasoning_format: 'hidden' }, signup: 'https://console.groq.com/keys', note: '实测 0.4–0.7 秒翻完，术语标注最好' },
    { id: 'groq2', label: 'Groq · GPT-OSS', keyField: 'groqKey', modelField: 'groqModel2', defModel: 'openai/gpt-oss-120b', kind: 'openai', base: 'https://api.groq.com/openai/v1', rpm: 30, rpd: 1000, tpm: 8000, extra: { reasoning_effort: 'low', include_reasoning: false }, shareKey: 'Groq', note: '实测 0.6–0.7 秒，口语更自然' },
    // Gemini 免费额度也是按模型分别算：同一个 Gemini key 用几个实测能用的模型
    { id: 'gemini', label: 'Gemini 3.1 Flash-Lite Preview', keyField: 'geminiKey', modelField: 'gmPool1', defModel: 'gemini-3.1-flash-lite-preview', kind: 'gemini', rpm: 10, rpd: 500, tpm: 250000, shareKey: 'Gemini', note: '实测 0.7–0.8 秒' },
    { id: 'gemini2', label: 'Gemini 3.1 Flash-Lite', keyField: 'geminiKey', modelField: 'gmPool2', defModel: 'gemini-3.1-flash-lite', kind: 'gemini', rpm: 10, rpd: 500, tpm: 250000, shareKey: 'Gemini', note: '实测 0.9–1.1 秒' },
    { id: 'gemini3', label: 'Gemini 3.5 Flash-Lite', keyField: 'geminiKey', modelField: 'gmPool3', defModel: 'gemini-3.5-flash-lite', kind: 'gemini', rpm: 10, rpd: 500, tpm: 250000, shareKey: 'Gemini', note: '实测 0.7–2.4 秒，偶尔啰嗦' },
    { id: 'cerebras', label: 'Cerebras', keyField: 'cerebrasKey', modelField: 'cerebrasModel', defModel: '', oldModel: 'llama-3.3-70b', kind: 'openai', base: 'https://api.cerebras.ai/v1', rpm: 30, rpd: 14400, tpm: 60000, signup: 'https://cloud.cerebras.ai', note: '原来默认的型号已经下线，请填你账号里能用的型号；没填就跳过' },
    { id: 'mistral', label: 'Mistral', keyField: 'mistralKey', modelField: 'mistralModel', defModel: 'mistral-small-latest', kind: 'openai', base: 'https://api.mistral.ai/v1', rpm: 50, rpd: 50000, tpm: 500000, signup: 'https://console.mistral.ai/api-keys', note: '免费档要同意数据用于训练' },
    { id: 'gemini4', label: 'Gemini 3.6 Flash', keyField: 'geminiKey', modelField: 'gmPool4', defModel: 'gemini-3.6-flash', kind: 'gemini', rpm: 5, rpd: 20, tpm: 250000, shareKey: 'Gemini', note: '翻得好但每天只有 20 次，放最后' },
    // 付费，归设置「课堂翻译」里的开关管。免费的都轮不上时才用它，只管课堂翻译；翻译方式选了「只用 Claude Haiku」时它排第一。型号写死：Claude「快的」那一档用户可能换成关不掉思考的型号，字幕等不起
    { id: 'claude', label: 'Claude Haiku 5.5（付费）', keyField: 'claudeKey', modelField: '', defModel: 'claude-haiku-5-5', kind: 'claude', rpm: 600, rpd: 1e9, tpm: 1e9, paid: true, note: '免费的忙不过来时用，算进 Claude 的每月上限' },
    { id: 'deepseek', label: 'DeepSeek（付费）', keyField: 'deepseekKey', modelField: 'deepseekModel', defModel: 'deepseek-flash', kind: 'openai', base: DEEPSEEK, rpm: 300, rpd: 1e9, tpm: 1e9, paid: true, extra: { thinking: { type: 'disabled' } }, note: '' },
  ];
  const USAGE_KEY = 'tingkeben.usage';
  // live.js 顶部的开关表 LIVE_FLAGS：每条改法都能单独关掉。ai.js 先加载，所以用到时才读；表里没写的算打开
  const flag = k => { const f = globalThis.LIVE_FLAGS; return !f || f[k] == null || !!f[k]; };
  // 给「这节课的速度」记数（live.js 提供，没有就算了）。记数出错不能影响翻译
  const note = (name, value) => { try { globalThis.LivePerf?.note(name, value); } catch (e) {} };
  const recent = {}, recentTok = {}, cooldown = {}, strikes = {}, slow = {};
  const restedAs = {}, gone = {}, dayOut = {};   // 歇着的是哪个「型号 + key」（只在内存里）；是不是因为型号下架、今天的额度用完才歇的
  const netCooled = new Set();         // 因为连不上才歇着的几家：网一回来就能放出来（netBack）
  const modelOf = (p, s) => String((p.modelField && s[p.modelField]) || '').trim() || p.defModel || (!flag('quota') && p.oldModel) || '';
  const sigOf = (p, s) => modelOf(p, s) + '\n' + String(s[p.keyField] || '').trim();
  let netDownUntil = 0;   // 上一批每一家都连不上（多半是本机断网）：这个时间之前，「没有一家可试」要如实说成连不上，不说成限流
  /* 某一家出错后先歇多久。连着出错才越歇越久，成功一次就清零：
     · 明说是每天的额度用完 → 6 小时
     · 其他限流（429）→ 1 分钟、5 分钟、30 分钟、6 小时。Gemini 每分钟限流的报错里也带 quota 这个词，
       以前一见 quota 就当成「今天用完」停 6 小时，三个 Gemini 模型一节课里各撞一次，免费翻译就只剩最慢的那条路
     · 型号下架 / 名字写错（404）→ 6 小时，再撞多少次都一样。用户改了型号或 key 马上能用，见 resting()
     · 太慢或其他错误 → 20 秒、40 秒、80 秒、最多 2 分钟。以前固定 20 秒，这家一直慢的话每隔二十多秒就白等一次 4 秒 */
  const wordsOf = e => [e.message, e.raw, e.detail].filter(Boolean).join(' ');   // detail 是 Claude 那边的英文原文
  const isDaily = e => e.status === 429 && /per[ _-]?day|daily|\b[RT]PD\b/i.test(wordsOf(e));   // 说的是「今天的额度用完」
  // 型号真的没了：要接口自己说「没有这个 model」才算。校园网登录页、网关吐出来的「404 Not Found」网页不算，照别的出错歇一会儿就再试
  const isGone = e => e.status === 404 && flag('quota') && /\bmodels?\b/i.test(e.raw != null ? (/^\s*[[{]/.test(e.raw) ? e.raw : '') : e.detail || '');
  function rest(p, e) {
    // 付费的 Claude 限流：每次都按它说的时间歇。越歇越久是给免费额度准备的，用在它身上，限流早就过去了还在干等
    if (p.kind === 'claude' && e.status === 429 && e.wait != null) return Math.min(60, Math.max(5, Math.ceil(e.wait))) * 1000 + 1000;
    // 限流和「太慢 / 出错」分开数：一家先慢了两次、再碰上一次普通的每分钟限流，不该直接停半小时
    if (e.status === 429) {
      const n = strikes[p.id] = (strikes[p.id] || 0) + 1;
      // 「每天」的标记常常只在原始报错里（Gemini 写在 quotaId：…PerDay…；Groq 写 tokens per day (TPD)），所以连原文一起看
      const text = wordsOf(e);
      if (isDaily(e)) return 6 * 3600e3;
      // 对方明说多少秒后再试，就按它说的来（Gemini：retry in 36s；Groq：try again in 7.66s）
      const asked = /(?:retry|try again) in (\d+(?:\.\d+)?)\s*s/i.exec(text);
      if (n === 1 && asked && +asked[1] <= 120) return Math.ceil(+asked[1]) * 1000 + 1000;
      return p.kind === 'claude' ? (n === 1 ? 60e3 : 300e3) : [60e3, 300e3, 1800e3][n - 1] || 6 * 3600e3;
    }
    if (isGone(e)) return 6 * 3600e3;
    const n = slow[p.id] = (slow[p.id] || 0) + 1;
    return Math.min(20e3 * 2 ** (n - 1), 120e3);
  }
  function cool(p, ms, as) { cooldown[p.id] = Date.now() + ms; restedAs[p.id] = as; gone[p.id] = dayOut[p.id] = false; }
  // 还在歇着吗。歇着的时候用户换了型号或 key，就当没歇过：不然改好了还要再等 6 小时
  function resting(p, s) {
    if (!((cooldown[p.id] || 0) > Date.now())) return false;
    if (!flag('quota') || restedAs[p.id] == null || restedAs[p.id] === sigOf(p, s)) return true;
    cooldown[p.id] = strikes[p.id] = slow[p.id] = lag[p.id] = 0; gone[p.id] = false; netCooled.delete(p.id);
    return false;
  }
  // 设置里点「测试」翻通了：说明现在能用，之前歇着的（型号下架、限流、连不上）马上放出来
  function revive(id) { cooldown[id] = strikes[id] = slow[id] = lag[id] = 0; gone[id] = false; netCooled.delete(id); }
  const estTokens = text => Math.ceil(text.length / 2.2) + 250; // 粗估：提示词 + 输出
  // Gemini 的每日额度在美国太平洋时间零点重置，所以按那边的日期另外数（u.g）；别家照旧按本机日期。格式化对象只建一次，新建很慢
  let pacific = null;
  const pacificDay = () => (pacific = pacific || new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' })).format(Date.now());
  function usage() {
    let u = {}; try { u = JSON.parse(localStorage.getItem(USAGE_KEY) || '{}'); } catch (e) {}
    const today = new Date().toDateString(), day = pacificDay();
    if (u.date !== today) u = { date: today, n: {}, g: u.g };
    if (!u.g || u.g.date !== day || !u.g.n) u.g = { date: day, n: {} };   // 旧格式没有 g：当成新的一天
    return u;
  }
  const tally = (u, p) => (p.kind === 'gemini' && flag('quota') ? u.g.n : u.n);
  function bump(p, tokens) {
    const id = p.id, u = usage(), n = tally(u, p); n[id] = (n[id] || 0) + 1;
    if (!p.paid) Costs.add('pool', { [id]: 1, tokens: tokens || 0 });   // 这一项只数免费的；付费的两家各有自己的账
    try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch (e) {}
    (recent[id] = recent[id] || []).push(Date.now());
    if (tokens) (recentTok[id] = recentTok[id] || []).push({ t: Date.now(), n: tokens });
  }
  /* 课堂翻译能不能用 Claude Haiku：'' 没打开开关 | 'key' 打开了但没填 Claude key | 'cap' Claude 花到每月上限了 | 'out' Claude 说没额度了（这两种都当它不存在） | 'ok' 能用。
     翻译方式选了「只用 Claude Haiku」的，不看那个开关 */
  function classClaude(s = Settings.load()) {
    if (!flag('classClaude') || (s.classClaude !== true && s.translateProvider !== 'claude') || typeof Claude === 'undefined') return '';
    const st = Claude.state(s);
    return st === 'nokey' ? 'key' : st;
  }
  function enabled(p, s) {
    if (p.kind === 'claude') return classClaude(s) === 'ok';
    if (p.id === 'deepseek' && s.translateProvider === 'claude') return !!s.deepseekKey?.trim();   // 这时 DeepSeek 是 Haiku 的备用，模型池里的开关不管它
    return !!s[p.keyField]?.trim() && !!modelOf(p, s) && !s.poolOff?.[p.id] && (!p.paid || (s.poolFallback || 'deepseek') === 'deepseek');
  }
  function canUse(p, tokens, s) {
    if (!enabled(p, s)) return false;
    // 每分钟 token 上限（Groq 只有 8000）：快到了就先用下一家
    if (p.tpm && tokens) {
      const used = (recentTok[p.id] = (recentTok[p.id] || []).filter(x => Date.now() - x.t < 60000)).reduce((a, x) => a + x.n, 0);
      if (used + tokens > p.tpm * 0.9) return false;
    }
    if (resting(p, s)) return false;
    const n = tally(usage(), p)[p.id] || 0;
    if (n >= p.rpd * 0.97) return false;
    const r = (recent[p.id] = (recent[p.id] || []).filter(t => Date.now() - t < 60000));
    return r.length < p.rpm * 0.9;
  }
  function poolStatus() {
    const s = Settings.load(), u = usage(), cl = classClaude(s);
    return POOL.filter(p => p.kind !== 'claude' || flag('classClaude')).map(p => {
      const cooling = resting(p, s), mine = p.kind === 'claude';
      return { ...p, model: modelOf(p, s), hasKey: !!s[p.keyField], off: mine ? !cl : !!(s.poolOff || {})[p.id], today: tally(u, p)[p.id] || 0, cooling, gone: cooling && !!gone[p.id], capped: mine && cl === 'cap', out: mine && cl === 'out' };
    });
  }

  // 今天免费的还剩几次。要歇很久的（今天的额度用完、型号下架）不算在内
  function freeLeft(s) {
    const u = usage();
    return POOL.reduce((n, p) => (p.paid || !enabled(p, s) || (resting(p, s) && cooldown[p.id] > Date.now() + 600e3) ? n : n + Math.max(0, Math.floor(p.rpd * 0.97) - (tally(u, p)[p.id] || 0))), 0);
  }
  // 额度宽不宽裕：「均衡」节奏据此决定要不要等第二句（live.js 的 pumpLoop）。
  // Claude Haiku 能接班时（填了 key、有额度、没关）一直一句一翻：免费的用完就轮到它，一节课全靠它也就一毛美元上下。
  // 没有它接班时的门槛 1000：只有 Gemini 的免费额度（三个型号一天共约 1450 次）时，原来的 500 会让一天三四节课的后半段提早走到付费的 DeepSeek
  function roomy() {
    const s = Settings.load(), mode = translateMode(s);
    if (mode !== 'deepseek' && canUse(POOL.find(p => p.kind === 'claude'), 900, s)) return true;
    return mode === 'pool' && freeLeft(s) >= 1000 && POOL.filter(p => !p.paid && canUse(p, 900, s)).length >= 2;
  }
  // 这家免费的今天用不了了：对方说今天的额度用完，或者本机数到了每天的次数
  const doneToday = (p, s) => !p.paid && ((!!dayOut[p.id] && resting(p, s)) || (tally(usage(), p)[p.id] || 0) >= p.rpd * 0.97);
  // 都在歇的时候，最近一家还要多久（毫秒）：录音页按它等，不用自己越猜越久。没在歇、只是这一分钟的次数用满了的，过几秒再看
  const soonest = (on, s) => Math.max(1000, Math.min(5000, ...on.map(p => (resting(p, s) ? cooldown[p.id] - Date.now() : 5000))));
  // 网回来了：因为连不上才歇着的几家马上放出来。真限流（429）的不在这个名单里，照旧歇着
  function netBack() {
    for (const id of netCooled) { cooldown[id] = 0; slow[id] = 0; }
    netCooled.clear(); netDownUntil = 0;
  }

  /* 翻译现在实际按哪种方式走：pool（免费模型池，默认）、deepseek（只用 DeepSeek）、claude（先 Claude Haiku，它不行就 DeepSeek）。
     设置里选了「只用 Claude Haiku」，但没填 Claude key、或者 Claude 没额度了：整个按「只用 DeepSeek」走，和以前选 DeepSeek 一样 */
  const translateMode = s => (s.translateProvider === 'claude' ? (classClaude(s) === 'ok' ? 'claude' : 'deepseek') : s.translateProvider === 'deepseek' ? 'deepseek' : 'pool');
  const translateProvider = () => translateMode(Settings.load());
  function blockClassDeepSeek(opts, settings) {
    return opts.classroom === true && (opts.blockDeepSeek === true || settings.blockClassDeepSeek === true);
  }
  // 这一次翻译可以找哪几家。translateBatch 和下面的 translateBlocker 用同一份名单，两边不会对不上。模型池里的 Claude Haiku 只管课堂翻译，划词翻译这些不找它；选了「只用 Claude Haiku」时都归它
  const candidates = (mode, blocked, classroom) => POOL.filter(p => p.id === 'deepseek' ? !blocked : p.kind === 'claude' ? mode === 'claude' || (mode === 'pool' && classroom === true) : mode === 'pool');
  /* 按现在的设置，这次翻译有没有一家能用（opts 和 translateBatch 的一样，只看 classroom / blockDeepSeek）。
     界面上先问这里，就不会「先弹确认框说大约 N 分钟，点了开始才报没有可用的翻译模型」。
     能翻 → ''；不能翻 → 原因：
       'ds-guard' 选了「只用 DeepSeek」，但课堂翻译不许用 DeepSeek      'ds-key' 选了「只用 DeepSeek」，没填 key
       'guard'    能用的只有 DeepSeek，但课堂翻译不许用它               'none'   一家能用的都没有（没填 key / 都关掉了）
       'cap'      能用的只有 Claude Haiku，但 Claude 已经花到每月上限了        'out'    同上，是 Claude 说没额度了
     选了「只用 Claude Haiku」的，Haiku 和 DeepSeek 都用不了才算不能翻：DeepSeek 有 key 只是不许用是 'guard'，没 key 是 'none' */
  function translateBlocker(opts = {}) {
    const s = Settings.load();
    const onlyDs = s.translateProvider === 'deepseek', blocked = blockClassDeepSeek(opts, s), cl = classClaude(s);
    if (onlyDs) return blocked ? 'ds-guard' : s.deepseekKey?.trim() ? '' : 'ds-key';
    if (candidates(translateMode(s), blocked, opts.classroom).some(p => enabled(p, s))) return '';
    if (s.translateProvider !== 'claude' && s.poolFallback === 'local' && localT) return '';   // Chrome 内置翻译已经就绪
    if ((opts.classroom === true || s.translateProvider === 'claude') && (cl === 'cap' || cl === 'out')) return cl;
    return blocked && enabled(POOL.find(p => p.id === 'deepseek'), s) ? 'guard' : 'none';
  }
  const canTranslate = opts => !translateBlocker(opts);
  /* Claude 没额度（或者没填 key）、别家也顶不上：差什么说什么，填了的不再叫人填。报错和界面上的弹窗都用它。
     正在录音时（只有录音页传 hedge）那个开关是开录时定下的，关掉了也要下一次录音才算数，见 live.js */
  const dsFix = (s, opts) => {
    const ds = !!s.deepseekKey?.trim(), off = blockClassDeepSeek(opts, s);
    return [ds ? '' : '填一个 DeepSeek key', off ? '关掉「课堂翻译不用 DeepSeek」' + (opts.hedge ? '（重新开始录音后生效）' : '') : ds ? '把模型池里的 DeepSeek 打开' : ''].filter(Boolean).join('、');
  };
  function noBackup(s = Settings.load(), opts = { classroom: true }) {
    const ds = !!s.deepseekKey?.trim(), off = blockClassDeepSeek(opts, s), only = s.translateProvider === 'claude';
    const why = !only ? '别的翻译服务也没有能用的' : ds ? 'DeepSeek 又被「课堂翻译不用 DeepSeek」挡住了' : '也没填 DeepSeek key' + (off ? '，「课堂翻译不用 DeepSeek」还开着' : '');
    return { head: Claude.spent(s) || (only ? '翻译选了「只用 Claude Haiku」，但还没填 Claude 的 API key' : 'Claude 现在用不了'), why, fix: dsFix(s, opts) + (only ? '，或者把翻译方式改成模型池' : '，或者填一个免费翻译服务的 key（Gemini 的免费 key 就行）') };
  }
  // gone：等多久都没用，录音页把句子留在队列里、提醒只弹一次，改好设置（或者额度回来了）就接着翻，见 live.js 的 pumpLoop
  const noBackupError = (s, opts, status) => { const b = noBackup(s, opts); return Object.assign(new AIError(`${b.head}，${b.why}。去设置${b.fix}。`, status), { gone: true }); };

  // 今天免费的都用完了，付费的又没有一家能接：要等到明天，和上面一样留在队列里，说清楚填什么就能接上
  const freeDoneError = (s, opts) => {
    const cl = typeof Claude !== 'undefined' && flag('classClaude'), spent = cl ? Claude.spent(s) : '', mine = spent || !cl ? '' : s.claudeKey?.trim() ? '打开「免费的忙不过来时用 Claude Haiku」' : '填一个 Claude key';
    return Object.assign(new AIError(`今天免费的翻译额度用完了${spent ? '，' + spent : ''}。去设置${[mine, dsFix(s, opts)].filter(Boolean).join('，或者')}，就能接上。`, 429), { gone: true });
  };

  /* 某一家这次没翻成：记账、定它歇多久。run 是这一批的账，as 是发出去时用的「型号 + key」，others() 问此刻还有没有别家能用 */
  function fault(run, p, e, as, others) {
    if (e.capped || e.out) return;   // Claude 没额度了：当它不存在，马上轮到下一家。什么时候再找它归 claude.js 管
    run.lastErr = e;
    if (e.refusal) return;           // 拒答是这几句的事：换下一家，不歇它，也不算连不上
    run.tried++;
    // 没有任何 HTTP 回应：断网或超时。对方明确回了话（限流、报错）就不是网络的事，网回来时不能跟着放出来
    if (!e.status) { run.netFails++; netCooled.add(p.id); } else netCooled.delete(p.id);
    const again = run.ids.has(p.id); run.ids.add(p.id);
    if (again && e.status !== 429) return;   // 同一家的两份都没成（Haiku 自己陪自己跑）：算一次，不加倍罚
    // 只剩它一家能用、头一次超时或 5xx：只歇 3 秒。照常歇 20 秒的话，这 20 秒就一句中文都没有。
    // 条件一个都不能少：网卡住时每家都会超时，放宽了会很快把句子的三次机会用完
    // （前面试过的别家里有明确回了话的，比如 529，说明网是通的，这一家照样算「只剩它」）
    const alone = flag('lastOne') && (e.timeout || e.status >= 500) && (run.ids.size === 1 || run.netFails < run.tried) && !slow[p.id] && !others();
    const ms = rest(p, e);           // 歇多久见 rest()
    cool(p, alone ? 3000 : ms, as);
    gone[p.id] = isGone(e); dayOut[p.id] = isDaily(e);
    if (p.kind === 'claude' && e.status === 429) holdDraft();   // 正式翻译都被限流了：草稿让路
    if (e.status !== 429 && !alone && !gone[p.id]) run.slowed.push(p);
  }
  function worked(run, p) {
    strikes[p.id] = slow[p.id] = lag[p.id] = 0; netDownUntil = 0; netCooled.delete(p.id);
    if (run.ids.has(p.id)) cooldown[p.id] = 0;   // 同一家的另一份刚才没成，这份成了：不用歇
  }

  /* ---------- 抢跑 ----------
     第一家 1.2 秒还没出第一个字，就叫另一家公司的一起翻，谁先出字先显示谁。最多两家同时跑。
     另一家等领跑的写完、数字核对过、一句不漏才停：领跑的数字翻错或漏了句子，慢的那家翻的正好补上（付费来陪跑的输了就马上停，省钱）。
     平时 0.7 秒内就出字，几乎不会触发。只有上课时的翻译队列用（opts.hedge），课后补翻、划词翻译不抢。
     花费闸：最多攒 5 次、每 20 秒补 1 次；今天免费的剩不到 300 次就不找免费的陪跑。 */
  const HEDGE_MS = 1200, lag = {};     // lag：连着几次被后起跑的那家抢先
  let hedgeTok = 5, hedgeAt = 0;
  function takeHedge() {
    const now = Date.now();
    hedgeTok = Math.min(5, hedgeTok + Math.max(0, now - hedgeAt) / 20000); hedgeAt = now;
    if (hedgeTok < 1) return false;
    hedgeTok--; return true;
  }
  // 翻成了给结果；能试的都试过了还不成给 null，由 translateBatch 照旧收尾
  function race({ opts, list, prompt, tokens, until, can, run }) {
    const used = new Set(), flights = new Set();
    const spare = new Set();   // 只是慢了一步被停掉的：没出过错，领跑的半路断了还能再找它
    let leader = null, over = false, part = null;   // part：已经写完、但漏了句子的那份
    return new Promise((resolve, reject) => {
      const drop = f => { f.dropped = true; clearTimeout(f.timer); flights.delete(f); f.ctl.abort(); };
      const finish = fn => { if (over) return; over = true; [...flights].forEach(drop); opts.signal?.removeEventListener('abort', cancel); fn(); };
      const cancel = () => finish(() => reject(new DOMException('已取消翻译', 'AbortError')));
      const next = () => {
        const p = Date.now() < until ? list.find(x => !used.has(x) && can(x)) || list.find(x => spare.has(x) && can(x)) : null;
        if (p) { spare.delete(p); launch(p, false); } else finish(() => resolve(null));
      };
      // 找谁陪跑：另一家公司的免费服务（同一家公司慢，多半一起慢），这一分钟至少还剩 3 次；没有就找 Haiku（打开了开关才有），它自己慢就再发一份；都没有就不抢
      const partner = p => {
        const now = Date.now(), left = q => Math.ceil(q.rpm * 0.9) - (recent[q.id] || []).filter(t => now - t < 60000).length;
        const free = freeLeft(Settings.load()) >= 300 && list.find(q => !q.paid && !used.has(q) && q.keyField !== p.keyField && can(q) && left(q) >= 3);
        return free || list.find(q => q.kind === 'claude' && (q === p || !used.has(q)) && can(q));
      };
      // 先出字的领跑。被后起跑的抢先：偶尔一次不罚；连着两次、而且另外还有两家免费的能用，才歇
      const lead = f => {
        leader = f;
        for (const x of [...flights]) if (x !== f) {
          if (x.p.paid && (x.second || x.p === f.p)) { drop(x); if (x.p !== f.p) spare.add(x.p); }
          if (x.second || x.p === f.p) continue;
          const n = lag[x.p.id] = (lag[x.p.id] || 0) + 1;
          if (n >= 2 && list.filter(o => !o.paid && o !== x.p && can(o)).length >= 2) cool(x.p, Math.min(20e3 * 2 ** (n - 2), 120e3), x.as);
        }
      };
      const launch = (p, second) => {
        const f = { p, second, ctl: new AbortController(), as: sigOf(p, Settings.load()), timer: null };
        used.add(p); flights.add(f);
        bump(p, tokens);   // 发出去就记一次，中途停掉的也算：宁可多记
        if (second) note('hedge', 1);
        else f.timer = setTimeout(() => {
          if (over || leader || flights.size !== 1 || Date.now() >= until) return;
          let q = null; try { q = partner(p); } catch (e) {}   // 抢跑只是锦上添花，出错就不抢
          if (q && takeHedge()) launch(q, true);
        }, HEDGE_MS);
        const landed = () => { clearTimeout(f.timer); flights.delete(f); };
        translateWith(p, { ...opts, signal: f.ctl.signal, onPartial: zh => {
          if (over || f.dropped) return;
          if (!leader && Object.values(zh).some(x => x && x.trim())) lead(f);
          if (leader === f && opts.onPartial) opts.onPartial(part ? { ...zh, ...Object.fromEntries(part.items.map(i => [i.id, i.zh])) } : zh);
        } }, prompt, until - Date.now(), true).then(r => {
          if (over || f.dropped) return;
          if (!leader) lead(f);
          landed(); worked(run, p); r.provider = p.label;
          if (part) {   // 前一份漏了几句：只拿这一份来补
            const have = new Set(part.items.map(i => i.id));
            r = { ...part, items: part.items.concat(r.items.filter(i => !have.has(i.id)).map(i => ({ ...i, by: p.label }))), terms: part.terms.concat(r.terms) };
          } else if (second) note('hedgeWin', 1);
          if (r.items.length >= opts.items.length || !flights.size) { finish(() => resolve(r)); return; }
          part = r; leader = null;
        }, e => {
          if (over || f.dropped) return;
          const led = leader === f; landed(); if (led) leader = null;
          // 译文不合格（数字对不上、回了空）：另一家还在翻就等它，没有才照旧报出去，不换家
          if (e.invalidTranslation) { if (!flights.size) finish(() => (part ? resolve(part) : reject(e))); return; }
          fault(run, p, e, f.as, () => [...flights].some(x => x.p !== p) || list.some(o => o !== p && can(o)));
          if (!flights.size) { if (part) finish(() => resolve(part)); else next(); return; }
          // 领跑的半路断了，剩下那家还没出字：不干等它，马上再叫一家免费的
          const q = led && !part && Date.now() < until && list.find(x => !x.paid && !used.has(x) && can(x));
          if (q) launch(q, false);
        }).catch(e => finish(() => reject(e)));   // 上面自己出错也要交差，不能让这一批一直悬着
      };
      opts.signal?.addEventListener('abort', cancel);
      next();
    });
  }

  async function translateBatch(opts) {
    const s = Settings.load();
    if (opts.signal?.aborted) throw new DOMException('已取消翻译', 'AbortError');
    const mode = translateMode(s), onlyDs = mode === 'deepseek';
    const blocked = blockClassDeepSeek(opts, s);
    if (onlyDs && s.translateProvider === 'claude' && (blocked || !s.deepseekKey?.trim())) {
      throw noBackupError(s, opts, blocked || /cap|out/.test(classClaude(s)) ? 403 : 401);
    }
    if (onlyDs && blocked) throw new AIError('课堂翻译已禁用 DeepSeek，但正式翻译选择了「只用 DeepSeek」。请先在设置中切换到模型池。', 403);
    if (onlyDs && !s.deepseekKey?.trim()) throw new AIError('已选择只用 DeepSeek，请在设置里填写 DeepSeek API key。', 401);
    const list = candidates(mode, blocked, opts.classroom);
    const run = { lastErr: null, tried: 0, netFails: 0, slowed: [], ids: new Set() };
    // 同一批复用提示词与等待预算，避免每换一家都重新等 20 秒。
    const prompt = translatePrompt(opts) + OUT_FORMAT;
    const tokens = estTokens(prompt), until = Date.now() + 20000;
    // 免费模型等待期间也可能刚开启限制，每次要用 DeepSeek 之前都再检查一次。
    const can = p => !(p.id === 'deepseek' && blockClassDeepSeek(opts, Settings.load())) && canUse(p, tokens, Settings.load());
    if (opts.hedge && !onlyDs && flag('hedge')) {
      // 等的时候变成了「只用 DeepSeek」（用户改了设置，或者选的 Claude Haiku 没额度了）：没发出去的不再发给别家，这一批按新的来
      const switched = () => translateProvider() === 'deepseek';
      const r = await race({ opts, list, prompt, tokens, until, run, can: p => !(p.id !== 'deepseek' && switched()) && can(p) });
      if (r) return r;
      if (switched()) return translateBatch(opts);
    } else for (const p of list) {
      if (!onlyDs && !can(p)) continue;
      if (Date.now() >= until) break;
      const as = sigOf(p, s);
      try {
        const r = await translateWith(p, opts, prompt, until - Date.now(), !onlyDs);
        bump(p, tokens); worked(run, p);
        r.provider = p.label;
        return r;
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        bump(p, tokens);
        if (onlyDs || e.invalidTranslation) throw e;
        fault(run, p, e, as, () => list.some(o => o !== p && can(o)));
      }
    }
    const { lastErr, tried, netFails, slowed } = run;
    // 这一批没有一家翻成：多半是本机断网，不是哪一家特别慢。这次不算进「越歇越久」，都只歇 20 秒，网一恢复就能接上
    for (const p of slowed) { slow[p.id] = Math.max(0, (slow[p.id] || 1) - 1); cooldown[p.id] = Math.min(cooldown[p.id], Date.now() + 20e3); }
    if (tried && netFails === tried) netDownUntil = Date.now() + 20e3;
    // 免费额度都用完了
    if (mode === 'pool' && s.poolFallback === 'local' && localT) {
      const zh = {};
      for (const i of opts.items) {
        if (opts.signal?.aborted) throw new DOMException('已取消翻译', 'AbortError');
        zh[i.id] = (await localT.translate(i.en)).trim();
      }
      return { ...finishOutput('', opts.items, zh), provider: 'Chrome 内置翻译' };
    }
    // 开着的几家全是型号下架（404）：等多久都没用，别说成「限流」
    const on = list.filter(p => enabled(p, s));
    if (!onlyDs && on.length && on.every(p => gone[p.id] && resting(p, s))) {
      const fixed = on.every(p => p.kind === 'claude');   // Haiku 的型号是固定的，换不了
      throw Object.assign(new AIError(fixed ? '这个 Claude 账号用不了 Claude Haiku（404），现在一句都翻不了。先到「设置 → 课堂翻译」' + (mode === 'claude' ? '把翻译方式改成模型池' : '把「免费的忙不过来时用 Claude Haiku」关掉') + '，再填一个免费翻译服务的 key。'
        : '翻译服务说没有你选的型号（404，可能已经下架），现在一句都翻不了。去「设置 → 课堂翻译」换一个型号，换好马上生效。', 404), { gone: true });
    }
    if (lastErr && lastErr.status !== 429) throw lastErr;
    if (!list.some(p => enabled(p, s)) && list.some(p => p.kind === 'claude') && /cap|out/.test(classClaude(s))) throw noBackupError(s, opts, 403);
    if (!list.some(p => enabled(p, s))) throw new AIError('还没有可用的翻译模型，请到设置检查模型开关和 API key。', 401);
    if (!onlyDs && on.every(p => doneToday(p, s))) throw freeDoneError(s, opts);
    const waitMs = soonest(on, s);
    // 刚才每一家都连不上、现在都在歇：不是额度的事。状态码照旧是 429（各处照旧「等一会儿再试」），多带一个 offline 记号，界面上才不会写成「限流」
    if (!lastErr && netDownUntil > Date.now()) throw Object.assign(new AIError('翻译服务暂时连不上，可能是断网了。过一会儿再试', 429), { offline: true, waitMs });
    throw Object.assign(new AIError('可用的翻译服务暂时受限' + (lastErr ? '（' + lastErr.message.slice(0, 80) + '）' : ''), 429), { waitMs });
  }

  const OUT_FORMAT = `

输出格式（严格遵守，不要多写别的）：
先每行一句中文翻译，行首写编号，例如：
<s0> 中文翻译
<s1> 中文翻译
然后单独一行写 ###
最后一行写 JSON，只列出改过英文或是重点的句子，没有就写空数组：{"items":[{"id":"s0","en_fixed":"修正后的英文","important":true}],"terms":[{"en":"","zh":""}]}`;

  /* 用某一家翻译。4 秒内没出第一个字就放弃，换下一家 */
  async function translateWith(p, opts, prompt = translatePrompt(opts) + OUT_FORMAT, budget = 20000, canSwitch = true) {
    const { items, signal, onPartial } = opts;
    if (signal?.aborted) throw new DOMException('已取消翻译', 'AbortError');
    const s = Settings.load();
    const key = (s[p.keyField] || '').trim();
    if (!key) throw new AIError(p.label + ' 还没有填写 API key。', 401);
    const model = modelOf(p, s);
    if (!model) throw new AIError(p.label + ' 还没有填写型号，请填你账号里能用的型号。', 400);
    const ctl = new AbortController(), t0 = Date.now();
    const onOuter = () => ctl.abort(); signal && signal.addEventListener('abort', onOuter);
    let firstTimer = setTimeout(() => ctl.abort(), 4000);
    const totalTimer = setTimeout(() => ctl.abort(), budget);
    // 出了几个字就卡住不动：5 秒没有新内容就放弃这家、换下一家。以前要等满整批的 20 秒，然后直接算失败。
    // 没有下一家可换时（只用 DeepSeek）不提前放弃：网络抖一下流还会接上，放弃了这一批就直接算失败
    let stallTimer = null;
    const alive = () => { if (!canSwitch) return; clearTimeout(stallTimer); stallTimer = setTimeout(() => ctl.abort(), 5000); };
    const firstWord = () => { clearTimeout(firstTimer); firstTimer = null; if (opts.hedge && !signal?.aborted) note('first:' + p.id, Date.now() - t0); };
    let res;
    try {
      if (p.kind === 'claude') {
        // 固定的规则和输出格式放 system，课程、术语、前文和这批句子放正文。发请求、记账、花费上限都归 claude.js 管；上课等不起，忙就马上换一家，不在里面排队重试
        let cut = false;
        let text = await Claude.send({
          model, max_tokens: 1500, stream: true, thinking: { type: 'disabled' }, output_config: { effort: 'low' },
          system: [{ type: 'text', text: TR_RULES + OUT_FORMAT }],
          messages: [{ role: 'user', content: prompt.slice(TR_RULES.length, prompt.length - OUT_FORMAT.length).trim() }],
        }, { purpose: 'translate', signal: ctl.signal, retries: 0, emptyOk: true, onFinish: why => { cut = why === 'length'; }, onText: t => {
          if (firstTimer && t.trim()) firstWord();
          if (!firstTimer) alive();
          if (onPartial) onPartial(translationLines(t));
        } });
        if (cut && !text.includes('###')) text = text.slice(0, text.lastIndexOf('\n') + 1);
        return finishOutput(text, items, translationLines(text));
      }
      if (p.kind === 'gemini') {
        const gc = { temperature: 0.3, maxOutputTokens: 1200 };
        if (/^gemini-3/.test(model)) gc.thinkingConfig = { thinkingLevel: 'minimal' };
        res = await fetch(`${GEMINI}/models/${model}:streamGenerateContent?alt=sse`, {
          method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
          body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: gc }),
        });
      } else {
        res = await fetch(p.base + '/chat/completions', {
          method: 'POST', signal: ctl.signal, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
          body: JSON.stringify(Object.assign({ model, messages: [{ role: 'user', content: prompt }], stream: true, temperature: 0.3, max_tokens: 1500 }, p.id === 'deepseek' ? { stream_options: { include_usage: true } } : {}, p.extra || {})),
        });
      }
      if (!res.ok) {
        const raw = await res.text(), err = new AIError(friendly(p.label, res.status, raw), res.status);
        err.raw = raw.slice(0, 4000);   // 只给 rest() 判断是每分钟还是每天的限流，不显示给用户
        throw err;
      }
      let text = '', changed = false, truncated = false;
      await readTranslationStream(res, j => {
        if (j.usage && p.id === 'deepseek') recordDs(j.usage, 'translate');
        if (!firstTimer) alive();   // 出字以后，只要还有数据在来就不算卡住
        const candidate = j.candidates?.[0], choice = j.choices?.[0];
        if (candidate?.finishReason === 'MAX_TOKENS' || choice?.finish_reason === 'length') truncated = true;
        const c = p.kind === 'gemini'
          ? (candidate?.content?.parts || []).filter(x => !x.thought).map(x => x.text || '').join('')
          : choice?.delta?.content;
        if (!c) return;
        if (!text.includes('###')) changed = true;
        text += c;
        if (firstTimer && text.trim()) firstWord();
        if (!firstTimer) alive();
      }, () => {
        if (changed && onPartial) onPartial(translationLines(text));
        changed = false;
      });
      // 被截断时可保留前面完整的行。只有元数据被截断时保留全部译文。
      if (truncated && !text.includes('###')) text = text.slice(0, text.lastIndexOf('\n') + 1);
      return finishOutput(text, items, translationLines(text));
    } catch (e) {
      // 超时（4 秒没出第一个字、或出字后卡住）：带个 timeout 记号。同传那边据此把句子放回队列重试，不直接判失败
      if (e.name === 'AbortError' && !signal?.aborted) throw Object.assign(new AIError(`${p.label} 翻译超时，请稍后再试`, 0), { timeout: true });
      if (e.provider === 'claude' && !e.status) {
        if (e.net) throw Object.assign(new AIError(`${p.label} 连不上，请稍后再试`, 0), { timeout: true });   // 句子放回队列，和别家断网时一样
        if (!e.refusal && !e.capped && !e.out) e.status = 401;   // key 里混进了空格、中文：不是网络的事，照 key 不对来提示
      }
      throw e;
    } finally {
      clearTimeout(firstTimer); clearTimeout(totalTimer); clearTimeout(stallTimer);
      signal && signal.removeEventListener('abort', onOuter);
    }
  }

  // 支持跨网络块的 UTF-8、CRLF 和末行没有换行的 SSE。收到结束标记即可返回。
  async function readTranslationStream(res, consume, paint) {
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = '', ended = false;
    try {
      while (!ended) {
        const { value, done } = await reader.read();
        ended = done;
        buf += dec.decode(value, { stream: !done });
        const lines = buf.split(/\r?\n/);
        buf = done ? '' : lines.pop();
        for (const line of lines) {
          const t = line.trim();
          if (!t.startsWith('data:')) continue;
          const d = t.slice(5).trim();
          if (d === '[DONE]') { paint?.(); return; }
          if (!d) continue;
          let j;
          try { j = JSON.parse(d); }
          catch (_) { throw new AIError('翻译数据不完整，请稍后补翻。', 0); }
          if (j?.error) throw new AIError(j.error.message || '翻译服务返回错误', Number(j.error.code) || 0);
          consume(j);
        }
        paint?.();
      }
    } finally {
      if (!ended) reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  function translationLines(text) {
    const zh = {};
    const lines = text.split('###', 1)[0].replace(/<\/s\d+>/gi, '').replace(/<(s\d+)>/gi, '\n$1 ');
    let key = '';
    for (const line of lines.split(/\r?\n/)) {
      const m = line.match(/^\s*(s\d+)(?:\s*[:：]\s*|\s+)(.*)$/i);
      if (m) { key = m[1].toLowerCase(); zh[key] = ''; }
      if (!key) continue;
      const part = (m ? m[2] : line).replace(/(?:<[/s\d]*|#{1,2})\s*$/, '').trim();
      if (part && !/^[`{]/.test(part)) zh[key] += (zh[key] ? ' ' : '') + part;
    }
    return zh;
  }

  function figures(text) {
    const s = text.normalize('NFKC').replace(/(\d),(?=\d{3}\b)/g, '$1').replace(/(\d)[-–](?=\d)/g,'$1 ')
      .replace(/(\d)\s*(?:percent\b|%)/gi, '$1%').replace(/百分之\s*(\d+(?:\.\d+)?)/g, '$1%');
    return (s.match(/[+-]?\d+(?:\.\d+)?%?/g) || []).map(n =>
      n.replace(/^([+-]?)0+(?=\d)/, '$1').replace(/(\.\d*?)0+(?=%?$)/, '$1').replace(/\.(?=%?$)/, ''));
  }
  function numberConflict(en, zh) {
    const a = figures(en), b = figures(zh);
    if (!a.length) return false;
    // 只拒绝明确不一致的阿拉伯数字。汉字计数、单位换算、分句重排不作强推断。
    if (/(?:million|billion|trillion|thousand|hundred)\b/i.test(en) || /[千万亿]|百分之[零〇一二三四五六七八九十两百]/.test(zh)) return false;
    if (!b.length) return !/[零〇一二三四五六七八九十两百]/.test(zh);
    return a.length === b.length && a.sort().join('|') !== b.sort().join('|');
  }

  function finishOutput(text, items, zh) {
    let meta = {};
    const jm = text.split('###')[1]?.match(/\{[\s\S]*\}/);
    if (jm) { try { meta = JSON.parse(jm[0]); } catch (e) { /* 元数据损坏不影响译文 */ } }
    const byId = {};
    if (Array.isArray(meta.items)) for (const it of meta.items) if (it?.id) byId[String(it.id).replace(/[<>]/g, '')] = it;
    const translated = [];
    let badNumber = false;
    for (const {id, en} of items) {
      if (!zh[id]) continue; // 缺句不能伪装成成功，让上层保留「补翻」
      if (numberConflict(en, zh[id])) { badNumber = true; continue; }
      const info = byId[id], fixed = info?.en_fixed;
      const safe = typeof fixed === 'string' && fixed.trim() && figures(fixed).join('|') === figures(en).join('|');
      translated.push({ id, zh: zh[id], en_fixed: safe ? fixed : en, important: info?.important === true });
    }
    if (!translated.length) {
      const e = new AIError(badNumber ? '译文里的数字与原文不一致，请核对或补翻。' : '没有收到对应的译文，请稍后补翻。', 0);
      e.invalidTranslation = true;
      throw e;
    }
    const terms = Array.isArray(meta.terms) ? meta.terms.filter(t => typeof t?.en === 'string' && typeof t.zh === 'string') : [];
    return { items: translated, terms: terms.map(t => ({ en: t.en.trim(), zh: t.zh.replace(/[（(][^）)]*[）)]/g, '').trim() })) };
  }

  /* Chrome 内置翻译（电脑本机运行，免费、不限次数）。第一次要下载英译中模型，必须在点击里触发 */
  let localT = null, localState = null;
  async function localAvailability() {
    if (!('Translator' in self)) return 'unsupported';
    try { return await Translator.availability({ sourceLanguage: 'en', targetLanguage: 'zh' }); } catch (e) { return 'unsupported'; }
  }
  function prepareLocalTranslator(onProgress) {
    // 不要在这之前 await：Chrome 只在用户点击的那一刻允许开始下载
    if (localT || !('Translator' in self)) return Promise.resolve(localT);
    localState = 'downloading';
    const p = Translator.create({
      sourceLanguage: 'en', targetLanguage: 'zh',
      monitor(m) { m.addEventListener('downloadprogress', e => onProgress && onProgress(e.loaded)); },
    }).then(t => { localT = t; localState = 'ready'; return t; }).catch(e => { localState = 'failed'; return null; });
    return p;
  }
  const localReady = () => !!localT;

  /* 草稿翻译：句子还没说完就先翻已经说出来的部分（灰色字幕）
     免费模式用 Chrome 内置翻译；Claude Haiku 和 DeepSeek 更准。选了 Claude Haiku 但没填 key、没额度时，按 DeepSeek 那一档走 */
  let draftRest = 0;   // Haiku 说忙、限流：到这个时间之前不出草稿。只管草稿，正式翻译照常
  // 碰到过限流（10 分钟内）：说明这个账号每分钟的次数不多，草稿和正式翻译加起来快到 35 次就先停一分钟草稿，把次数留给正式翻译
  let tightAt = 0, draftSent = [];
  const holdDraft = () => { tightAt = Date.now(); draftRest = tightAt + 60e3; };
  function draftRoom() {
    const now = Date.now(), fresh = t => now - t < 60e3;
    draftSent = draftSent.filter(fresh);
    if (now - tightAt < 600e3 && draftSent.length + (recent.claude || []).filter(fresh).length >= 35) { draftRest = now + 60e3; return false; }
    draftSent.push(now); return true;
  }
  // 选了 Claude Haiku 的草稿这会儿归谁：'claude' | 'rest' 先停一会儿 | 'deepseek'
  const draftBy = (s = Settings.load()) => (!flag('classClaude') || typeof Claude === 'undefined' || Claude.state(s) !== 'ok' ? 'deepseek' : Date.now() < draftRest ? 'rest' : 'claude');
  async function translateDraft(opts) {
    const s = Settings.load();
    const mode = s.draftMode || 'free';
    if (mode === 'off') return '';
    if (mode === 'free') {
      if (!localT) return '';
      const zh = await localT.translate(opts.text);
      opts.onPartial && opts.onPartial(zh);
      return zh;
    }
    const by = mode === 'claude' ? draftBy(s) : mode;
    if (by !== 'claude' && (by !== 'deepseek' || blockClassDeepSeek(opts, s))) return '';
    const ctl = new AbortController(), cancel = () => ctl.abort();
    if (opts.signal?.aborted) cancel();
    opts.signal?.addEventListener('abort', cancel);
    const timer = setTimeout(cancel, 5000);
    try { return await (by === 'claude' ? translateDraftClaude : translateDraftDeepseek)({ ...opts, signal: ctl.signal }); }
    finally { clearTimeout(timer); opts.signal?.removeEventListener('abort', cancel); }
  }
  function draftPrompt({ text, context, glossary, courseName }) {
    const gl = pickGlossary(glossary, text, 24).map(([en, zh]) => `${en}=${zh}`).join('；');
    const ctx = (context || []).slice(-2).map(c => c.zh).join(' ');
    // 固定的说明放在最前面，DeepSeek 会缓存这一段，重复请求更便宜更快
    return `你在给大学课堂做实时中文字幕的“草稿”。讲者这句话还没说完，只把已经说出来的英文翻成通顺的中文，不要补全后半句，不要解释，不要加引号，只输出中文。数字、金额、人名、课程代码照抄。
课程：${courseName || ''}
术语：${gl || '无'}
上文：${ctx || '无'}
英文（未说完）：${text}`;
  }
  // 忙就停一会儿，不排队重试：下一秒又有新的草稿了
  async function translateDraftClaude(opts) {
    if (!draftRoom()) return '';
    try {
      const out = await Claude.send({
        model: 'claude-haiku-5-5', max_tokens: 200, stream: true, thinking: { type: 'disabled' }, output_config: { effort: 'low' },
        messages: [{ role: 'user', content: draftPrompt(opts) }],
      }, { purpose: 'draft', signal: opts.signal, retries: 0, emptyOk: true, onText: t => opts.onPartial?.(t.trim()) });
      return out.trim();
    } catch (e) {
      if (!e.out && e.status === 429) holdDraft();
      else if (!e.out && e.status === 529) draftRest = Date.now() + 60e3;
      throw e;
    }
  }
  async function translateDraftDeepseek(opts) {
    const key = needKey('deepseek'), { signal, onPartial } = opts;
    const res = await fetch(DEEPSEEK + '/chat/completions', {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: Settings.load().deepseekModel || 'deepseek-flash', messages: [{ role: 'user', content: draftPrompt(opts) }], stream: true, stream_options: { include_usage: true }, temperature: 0.2, max_tokens: 200, thinking: { type: 'disabled' } }),
    });
    if (!res.ok) throw new AIError(friendly('DeepSeek', res.status, await res.text()), res.status);
    let out = '';
    await readTranslationStream(res, j => {
      if (j.usage) recordDs(j.usage, 'draft');
      const c = j.choices?.[0]?.delta?.content;
      if (c) { out += c; onPartial?.(out.trim()); }
    });
    return out.trim();
  }

  /* Gemini 免费版：一次翻几句，省请求次数 */
  async function translateGemini(opts) {
    const prompt = translatePrompt(opts) + '\n\n每一行单独翻译，按编号原样返回到 items 里（id 不带尖括号），顺序不变。';
    return gemini({ model: Settings.load().geminiFastModel, parts: [{ text: prompt }], json: true, schema: TRANSLATE_SCHEMA, temperature: 0.2, signal: opts.signal });
  }

  /* 规则放最前面、每次都一样，方便各家做前缀缓存；术语表只带这批用得上的，省 token */
  const TR_RULES = `你是 Monash 商科课堂的中文字幕员，听众是英文还不熟练的大一新生。把【当前片段】每一行译成简体中文字幕。
规则：
1. 意译、通顺口语，保留语气、例子和逻辑词（所以/但是/比如）；不加原文没有的内容。
2. 术语第一次出现写“中文（English）”，之后只写中文；已统一的译法必须沿用；新术语放进 terms。
3. 数字、金额、百分比、日期、公式、人名、公司名照原样。
4. 识别可能把专业词听错（如 "the bit"→"debit"），结合课程词和前文改正，改过的才写 en_fixed。
5. 讲到考试、作业、截止日期、评分、"this is important" 时 important=true。
6. 每个编号单独翻译，不合并、不漏句。半句只译已说部分，不补写。保留原文的阿拉伯数字和百分号，英文纠错也不得改数字。`;
  function pickGlossary(glossary, text, max) {
    const all = Object.entries(glossary || {});
    const low = text.toLowerCase();
    const hit = all.filter(([en]) => low.includes(en.toLowerCase()));
    const recent = all.slice(-6).filter(e => !hit.includes(e));
    return [...hit.slice(-max), ...recent].slice(0, max + 6);
  }
  function translatePrompt({ items, context = [], glossary, courseName, vocab, lean }) {
    const text = items.map(i => `<${i.id}> ${i.en}`).join('\n');
    const ctxList = lean ? context.slice(-2) : context;
    const ctx = ctxList.map(c => `EN: ${c.en}\n中: ${c.zh}`).join('\n');
    const gl = pickGlossary(glossary, text + ' ' + ctxList.map(c => c.en).join(' '), lean ? 12 : 30).map(([en, zh]) => `${en} = ${zh}`).join('\n');
    const low = items.map(i => i.en).join(' ').toLowerCase();
    const words = (vocab || []).filter(v => typeof v === 'string' && v.trim());
    const matches = words.filter(v => low.includes(v.toLowerCase()));
    const related = words.filter(v => low.includes(v.toLowerCase().split(' ')[0]));
    const vv = [...new Set([...matches, ...related, ...words])].slice(0, lean ? 12 : 25);
    return `${TR_RULES}

课程：${courseName || '（未指定）'}
课程常见词：${vv.join(', ') || '（无）'}
已统一的术语：
${gl || '（暂无）'}
前文（只作理解，不要翻译）：
${ctx || '（开头）'}

【当前片段】（语音识别结果，<id> 是编号）：
${text}`;
  }


  /* ---------- 笔记提示词 ---------- */
  const NOTES_SYSTEM = `你是一名耐心的商科助教，服务对象是马来西亚 Monash University Diploma of Business 的一年级学生。他的母语是中文，英文学术阅读和听课都比较吃力，但考试和作业全部用英文。你的任务是把课件或课堂记录整理成他能真正看懂、也能拿去复习考试的中英对照笔记。

写作规则：
- 只根据提供的材料整理。材料里没有、但理解所必需的补充（包括额外的规则、例外情况），一律在句末标注“（补充）”。不要编造数字、日期或老师没说的考试范围。
- 页码 [p.N] 只能标在确实出自那一页的内容后面；你自己举的例子、自己编的金额，不要标页码。
- 中英分开：正文一律用中文写，不要中英混杂成句。专业术语写成「中文（English）」——英文原词放在中文后面的括号里（考试要用英文），每个小节第一次出现都要带括号，之后可以只写中文。英文原句只出现在「定义」那一行，并紧跟中文意思。
- 解释要用大白话，多用生活或马来西亚本地商业的小例子（金额用 RM）。
- 引用课件时标页码，例如 [p.5]。
- 输出 Markdown，不要用代码块包住整篇笔记。`;

  function notesPrompt({ courseName, title, sources, transcript, highlights, style, extra }) {
    const detail = style === 'brief'
      ? '精简版：每个概念 2-4 行，整篇控制在一页半左右，适合考前快速过一遍。'
      : '详细版：每个概念都要讲透，有定义、解释、例子和考试提示，适合第一次学这一讲。';
    let material = '';
    for (const s of sources) material += `\n\n===== 课件：${s.name} =====\n${s.text}`;
    if (transcript) material += `\n\n===== 课堂录音转写（英文原话 + 中文翻译）=====\n${transcript}`;
    if (highlights && highlights.length) material += `\n\n===== 学生在课上标记的重点时刻 =====\n${highlights.join('\n')}`;

    return `请为课程「${courseName}」整理一份笔记，标题用：「${title}」。
${detail}

按这个结构写（某一部分材料里没有就省略）：

# ${title}
> 一句话说清这一讲在讲什么（中文）

## 核心概念
每个概念一个小节：
### 中文名（English Term）
- **定义**：“课件里的英文原句”（短的照抄，长的摘最关键半句）—— 中文意思
- **白话解释**：用中文讲清楚是什么、为什么重要
- **例子**：一个具体例子（会计题就写分录或算式）
- **考试提示**：通常怎么考、容易错在哪

## 公式 / 步骤
有计算或流程就用表格或编号步骤写清楚（会计分录用 Debit / Credit 表格）。

## 容易混淆
用表格对比容易搞混的概念（A vs B）。

## 关键词汇表
表格：English | 中文 | 一句话解释。把这讲所有重要英文词都放进去。

（不要写“本讲要点”和“自测题”——重点知识点和测验题会另外单独生成。）

${transcript ? '另外：如果课堂录音里老师强调了考试、作业或重点，在开头加一个「⚠️ 老师强调」小节列出来；最后再加一节「## 课堂上老师提到的」，写课件之外老师讲的例子、补充、课堂提问和答案（每条标时间）。' : ''}
${extra ? '学生的额外要求：' + extra : ''}
${sources.length > 1 ? `
这次有 ${sources.length} 份课件，必须按课件分开写，不要混在一起：
- 按材料里课件的顺序，一份课件写完再写下一份。每份课件的内容前面单独一行写：## 📄 课件：课件文件名（文件名照材料里「===== 课件：… =====」原样抄）
- 上面的结构（核心概念、公式、容易混淆、词汇表）在每份课件下面各写一遍。
- 每份课件下面的 [p.N] 指的是这份课件自己的第 N 页，不能标成别的课件的页码。
- 课堂录音的内容放在最后，不属于任何一份课件。` : ''}

以下是材料：${material}`;
  }

  /* ---------- 学习工具：重点 / 测验（一次生成，JSON） ---------- */
  const STUDY_SYSTEM = `你是给英语不好的中国留学生（Monash 马来西亚分校商科 Diploma）做复习材料的助教。只根据给你的笔记和课件出题，不要编材料里没有的内容。
中英分开：用简体中文写，专业术语写成「中文（English）」，英文原词放在括号里。考试是英文的，所以测验题题干后面附上关键英文原词。
只输出一个 JSON 对象，不要任何多余文字。`;
  /* parts：要哪几样，['points','quiz'] 的组合，只出要的那几样，省 token */
  const STUDY_PARTS = {
    points: { name: '重点知识点', schema: '"points": [ { "id": "p1", "title": "知识点名称，写成 中文（English）", "items": ["要点 1：一句中文，术语写成 中文（English）", "要点 2", "要点 3"], "page": "来源页码，比如 第5页；不知道就空字符串" } ]', rule: '- points 6-12 个知识点，每个 2-4 条要点（短句，能直接背），覆盖整份材料最重要、最可能考的内容，按学习顺序排。' },
    quiz: { name: '测验题', schema: '"quiz": [ { "type": "single", "q": "题目", "options": ["A 选项","B 选项","C 选项","D 选项"], "answer": 0, "explain": "为什么对、其他为什么错（2-3 句）", "point": "知识点 id" } ]', rule: '- quiz 10-15 道单选题，四个选项，干扰项要像真的；至少 1/3 是计算或情景应用题（如果材料有计算）。answer 是正确选项的下标（0-3），正确答案的位置要打乱，别总是同一个。\n- options 里不要写 A. B. 这样的字母前缀；explain 里也不要用字母指代选项，直接说内容（选项顺序会被打乱）。' },
  };
  function studyPrompt({ title, markdown, sources, parts = ['points', 'quiz'], points: known }) {
    const want = Object.keys(STUDY_PARTS).filter(k => parts.includes(k));
    const linkable = want.includes('points') || (known && known.length);
    const pointRule = want.includes('quiz')
      ? (linkable ? '- 每张卡片、每道题都必须填 point，指向一个知识点 id。' : '- 没有知识点列表，point 填空字符串。') : '';
    return `给这份材料生成复习材料，只要：${want.map(k => STUDY_PARTS[k].name).join('、')}。JSON 格式：
{
  ${want.map(k => STUDY_PARTS[k].schema).join(',\n  ')}
}
要求：
${want.map(k => STUDY_PARTS[k].rule).join('\n')}
${pointRule}
${!want.includes('points') && known && known.length ? `\n已有的知识点（point 用这些 id）：\n${known.map(p => `${p.id}: ${p.title}`).join('\n')}\n` : ''}
标题：${title}
${markdown ? `\n<笔记>\n${markdown}\n</笔记>` : ''}
${sources ? `\n<课件原文${markdown ? '（节选）' : ''}>\n${sources}\n</课件原文>` : ''}`;
  }
  // Claude 写满字数上限被掐断：原样再发一遍多半还是写不完，钱却要付两次，所以第二次要精简版（lean，写在提示词文件里），还不行就说清楚。DeepSeek 照旧原样再试。byClaude：这一遍真是 Claude 写的（只有它写完时会多报一份用量，中途换成 DeepSeek 的没有）
  const overflow = (cut, e, lean, byClaude) => (cut && byClaude ? new AIError(`内容太多，${lean ? '换成精简版还是' : ''}一次写不完。少放几份课件，或者把课件拆开再试。`, 0) : e);
  async function studyPack({ title, markdown, sources, signal, onText, parts = ['points', 'quiz'], points: known }) {
    let j, cut = false, claude = false;
    const want = Object.keys(STUDY_PARTS).filter(k => parts.includes(k));
    const maxTokens = 2000 + want.reduce((n, k) => n + ({ points: 4500, quiz: 8000 })[k], 0);
    for (let attempt = 0; ; attempt++) {
      const lean = cut; cut = false;
      const text = await write('study', { title, markdown, sources, parts: want, points: known, lean }, { system: STUDY_SYSTEM, user: studyPrompt({ title, markdown, sources, parts: want, points: known }), signal, onText, onFinish: (r, info) => { cut = r === 'length'; claude = !!info; }, thinking: false, json: true, maxTokens, purpose: 'study' });
      let out;
      try { j = parseJSON(text); out = studyOut(j, want, known); } catch (e) { if (attempt >= 1) throw overflow(cut, e, lean, claude); continue; } // 偶尔格式坏掉，自动再来一次
      const empty = want.filter(k => !out[k].length);
      if (!empty.length) return out;
      if (attempt >= 1) throw overflow(cut, new AIError(`AI 没给出${empty.map(k => STUDY_PARTS[k].name).join('、')}`, 0), lean, claude); // 格式对但内容是空的，也算没成功
    }
  }
  // 模型有时把答案写成字母 "B"，当成数字就成了 0，判分全错
  const answerIndex = (a, n) => {
    const m = /^\s*([A-Fa-f])\b/.exec(String(a));
    const k = m ? m[1].toUpperCase().charCodeAt(0) - 65 : Number(a);
    return Number.isInteger(k) && k >= 0 && k < n ? k : -1;
  };
  function studyOut(j, want, known) {
    const out = { at: Date.now() };
    let points = known || [];
    if (want.includes('points')) points = out.points = (j.points || []).filter(p => p && p.title).map((p, i) => ({ id: String(p.id || 'p' + (i + 1)), title: String(p.title), items: (Array.isArray(p.items) ? p.items : [p.detail]).filter(Boolean).map(String), page: String(p.page || '') }));
    const ids = new Set(points.map(p => p.id));
    const fix = id => ids.has(String(id)) ? String(id) : '';
    if (want.includes('quiz')) out.quiz = (j.quiz || []).filter(q => q && q.q && Array.isArray(q.options) && q.options.length >= 2 && answerIndex(q.answer, q.options.length) >= 0).map(q => {
      // 打乱选项顺序（模型爱把正确答案放在 B）；去掉选项开头自带的 "A." 之类
      const ans = answerIndex(q.answer, q.options.length);
      const opts = q.options.map((o, k) => ({ t: String(o).replace(/^\s*[A-F][.、)．]\s*/, ''), ok: k === ans })).sort(() => Math.random() - .5);
      return { q: String(q.q), options: opts.map(o => o.t), answer: opts.findIndex(o => o.ok), explain: String(q.explain || ''), point: fix(q.point) };
    });
    return out;
  }
  function parseJSON(text) {
    const t = String(text).replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
    try { return JSON.parse(t); } catch (e) {}
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (e) {} }
    throw new AIError('AI 返回的格式不对，再点一次重新生成。', 0);
  }

  /* ---------- 课前包：5 分钟预习卡 + 术语表（一次生成） ---------- */
  async function prepPack({ name, text, courseName, signal, onText }) {
    const user = `课程：${courseName || ''}\n课件：${name}\n\n给这份课件做「课前包」，学生上课前花 5 分钟看，上课时能听懂老师在讲什么。只输出 JSON：
{
  "preview": {
    "summary": "这节课讲什么（2-3 句中文，大白话）",
    "concepts": [ { "term": "中文（English）", "why": "一句话：是什么、为什么重要" } ],
    "hard": [ "上课可能听不懂的地方（一句话说明，并告诉学生听到哪个英文词时要注意）" ],
    "listen_for": [ "老师可能会说的英文关键句或短语" ]
  },
  "terms": [ { "en": "英文术语（课件原词）", "ipa": "英式音标，例如 /əˈkruːəl/", "zh": "中文", "explain": "一句中文解释", "example": "一个简短英文例句（课堂/商业场景）", "example_zh": "例句中文" } ]
}
要求：concepts 正好 3 个；hard 2-4 条；listen_for 3-5 条；terms 15-35 个，按课件出现顺序，只收专业词和学生可能不认识的学术词，不收 the/and 这类常用词。ipa 用英式（RP），写成 /.../ 结尾，不确定就留空字符串，不要编。

<课件>
${String(text).slice(0, 60000)}
</课件>`;
    let j, cut = false, claude = false;
    for (let attempt = 0; ; attempt++) {
      const lean = cut; cut = false;   // 见上面 overflow 的说明
      const out = await write('prep_pack', { name, text, courseName, lean }, { system: '你是给英语不好的中国留学生做课前预习材料的助教。中英分开：中文解释，英文原词放括号里。只输出 JSON。', user, signal, onText, onFinish: (r, info) => { cut = r === 'length'; claude = !!info; }, thinking: false, json: true, maxTokens: 8000, purpose: 'prep' });
      try { j = parseJSON(out); break; } catch (e) { if (attempt >= 1) throw overflow(cut, e, lean, claude); }
    }
    const pv = j.preview || {};
    return {
      preview: { summary: String(pv.summary || ''), concepts: (pv.concepts || []).slice(0, 4).map(c => ({ term: String(c.term || ''), why: String(c.why || '') })), hard: (pv.hard || []).map(String), listen: (pv.listen_for || []).map(String) },
      terms: (j.terms || []).filter(t => t && t.en && t.zh).map(t => ({ en: String(t.en).trim(), ipa: String(t.ipa || '').trim(), zh: String(t.zh).trim(), explain: String(t.explain || ''), example: String(t.example || ''), example_zh: String(t.example_zh || '') })),
      at: Date.now(),
    };
  }

  /* ---------- 补音标：给已经生成过的术语补 IPA（一次一批，便宜） ---------- */
  async function ipaFor(words) {
    if (!words.length) return {};
    const out = await write('ipa', { words }, {
      thinking: false, json: true, maxTokens: 2000, purpose: 'prep',
      system: '你是英语发音词典。只输出 JSON，不要解释。',
      user: `给下面这些英文术语标注英式音标（RP），用国际音标，写成 /.../。不确定的留空字符串，不要编。只输出 JSON：{"items":[{"en":"术语","ipa":"/.../"}]}\n\n${words.map(w => '- ' + w).join('\n')}`,
    });
    const j = parseJSON(out);
    const map = {};
    (j.items || []).forEach(x => { if (x && x.en) map[String(x.en).trim().toLowerCase()] = String(x.ipa || '').trim(); });
    return map;
  }

  /* ---------- 没听懂：用中文重新解释那一段 ---------- */
  function confusedPrompt({ courseName, around, near }) {
    return `课程：${courseName || ''}\n学生在上课时这里没听懂（标记时间附近老师说的话，语音识别可能有错）：\n${around}\n\n请用中文重新讲一遍老师在这段说了什么：先一句话总结，再分点解释难懂的词和逻辑（术语写成 中文（English）），最后如果有例子或数字，一步步讲清楚。简短。`;
  }

  /* ---------- 问 AI（围绕笔记 / 课件 / 录音） ---------- */
  // 版式：聊天框里按 Markdown 显示。``` 后面写「公式」的代码块界面会按公式排（study.js 的 dressFx）。放在材料前面、一个字不变，不影响缓存
  const CHAT_LAYOUT = `- 版式（聊天框很窄，按 Markdown 显示）：第一句就是答案，不重复问题、不说「好的」，说完就停，不再总结一遍。一段只说一件事，段与段之间空一行。
- 看问题选写法：问一个事实，一两句话答完，不列点；问步骤、流程，用 1. 2. 3.；问「讲了什么」「有哪些」，用列表，每条一句；比较两样东西，用表格，最多 3 列；计算题，先写公式，再代入数字，一行一步；会计分录，用三列表格：科目、Dr、Cr，不要用代码块。
- 公式单独放进代码块，\`\`\` 后面写「公式」两个字，里面一行一条，例如：
\`\`\`公式
折旧 = (成本 − 残值) ÷ 使用年限
\`\`\`
  不要写 LaTeX（$、\\frac 这些界面显示不出来）。
- 引用老师的原话用 > 开头：第一段英文原句，空一行（也以 > 开头），第二段中文意思。`;
  // home：这个聊天框里「全都读」的那一项叫什么（整节课 / 全部资料 / 整门课），让学生换范围时要说菜单上真有的名字
  function chatSystem({ courseName, context, free, home }) {
    if (free || !String(context || '').trim()) {
      return `你是「听课本」里的学习助教，学生是英语不太好的中国留学生，在读 Monash 马来西亚分校商科 Diploma（${courseName || '某门课'}）。
这次学生没让你读任何资料，就是直接聊天/问问题：按你已有的知识回答，别假装看过他的课件或录音。
回答规则：
- 用简体中文，口语、简短，先给结论再解释。专业术语写成「中文（English）」。
- 需要用到他的课程材料时，明确说「这个要看你课件里的定义，把分析范围换回「${home || '全部资料'}」再问」。
- 拿不准的地方标「（不确定）」。
- 要你出题时：一次 1-3 道，答案和解析写在每题下面。
- 计算题一步一步写。
- 不要替他写要交的作业或论文全文。
${CHAT_LAYOUT}`;
    }
    return `你是「听课本」里的学习助教，学生是英语不太好的中国留学生，在读 Monash 马来西亚分校商科 Diploma（${courseName || '某门课'}）。
回答规则：
- 用简体中文，口语、简短，先给结论再解释。专业术语写成「中文（English）」。
- 优先根据下面的材料回答，引用时注明出处，比如（Week 3 讲义 第5页）或（录音 12:30）。材料里没有的，可以用常识补充，但要标「（材料里没有，补充）」。
- 出处必须是真的：页码只能写材料里「[第N页]」标出来的那一页，录音时间只能写材料里方括号里出现过的时间；找不到确切位置就只写是哪份材料，不要编页码和时间。
- 只有 <材料> 里给了的才算看过。没给的课件、录音、笔记，不要说「课件里写了」「老师讲过」。
- 学生追问上一轮的内容时，以这次 <材料> 为准；上一轮你说的和材料对不上，就直接更正。
- 拿不准的地方标「（不确定）」。
- 学生要你出题时：一次出 1-3 道，答案和解析直接写在每道题下面。
- 计算题要一步一步写，数字对齐。
- 不要替学生写要交的作业或论文全文；可以讲思路、给提纲、帮改语法。
${CHAT_LAYOUT}

<材料>
${context}
</材料>`;
  }

  /* ---------- 课件全文翻译（逐页，中英对照） ---------- */
  const DOC_TR_SYSTEM = `你是课件翻译。把英文课件逐页翻成简体中文，给英语不好的中国留学生看。
规则：
- 保持原来的分页标记，每页以「## 第N页」开头。
- 每页先写中文翻译，排版尽量保持原样（标题、要点、表格用 Markdown）。
- 专业术语写成「中文（English）」，同一个术语全文翻法一致。
- 公式、数字、人名、公司名保持原样。
- 页面里只是页码、版权声明、"Monash University" 之类的无意义文字，直接省略。
- 不要加任何解释或总结，只翻译。`;
  function docTranslatePrompt(text) { return `翻译下面这些页：\n\n${text}`; }
  /* 课件逐页解析：上课工作台「对照」里，每页课件下面跟一段讲解 */
  const DOC_EX_SYSTEM = `你是商科助教，给英语不好的中国留学生（Monash Diploma of Business 一年级）逐页讲解英文课件。
规则：
- 保持原来的分页标记，每页以「## 第N页」开头，一页都不要漏、不要合并。
- 每页的讲解像老师边翻 PPT 边讲，分块写、块之间空一行，方便在小屏上扫读：
  **这页在讲**：一句话说清楚这页的主题。
  **关键概念**（没有就省略这块）：
  - 中文（English）：用大白话解释是什么意思
  **为什么重要 / 例子**：1–3 句，必要时举一个简单的生活或商业例子。
  公式单独一行写；有步骤的用 1. 2. 3. 编号。
- 不要逐句翻译，不要大段连在一起不换行。
- 专业术语写成「中文（English）」。
- 只有标题、目录、页码、版权、"Monash University" 之类的页，写一句「这页是××，没有新内容」就行。
- 不要开场白和总结，直接从第一页开始。`;
  function docExplainPrompt(text, courseName) { return `${courseName ? '课程：' + courseName + '\n\n' : ''}逐页讲解下面这些课件页：\n\n${text}`; }

  /* ---------- 测试连接 ---------- */
  async function testGemini() {
    const key = needKey('gemini');
    const res = await fetch(`${GEMINI}/models?pageSize=100`, { headers: { 'x-goog-api-key': key } });
    const raw = await res.text();
    if (!res.ok) throw new AIError(friendly('Gemini', res.status, raw), res.status);
    const names = (JSON.parse(raw).models || []).map(m => m.name.replace('models/', ''));
    return names;
  }
  async function testDeepseek() {
    const key = needKey('deepseek');
    const res = await fetch(`${DEEPSEEK}/models`, { headers: { Authorization: 'Bearer ' + key } });
    const raw = await res.text();
    if (!res.ok) throw new AIError(friendly('DeepSeek', res.status, raw), res.status);
    const names = (JSON.parse(raw).data || []).map(m => m.id);
    let balance = null;
    try {
      const b = await fetch(`${DEEPSEEK}/user/balance`, { headers: { Authorization: 'Bearer ' + key } });
      if (b.ok) { const j = await b.json(); balance = j.balance_infos?.[0]; }
    } catch (e) { /* 查不到余额也没关系 */ }
    return { names, balance };
  }

  /* ---------- 每页要点：不论这页讲什么，都从这页文字里提炼要点，标出重点 ---------- */
  async function pagePoints({ name, pages, onText }) {
    const body = pages.map(p => `[第${p.n}页]\n${String(p.text || '').slice(0, 1600)}`).join('\n\n');
    const out = await write('page_points', { name, pages }, {
      thinking: false, json: true, maxTokens: 6000, purpose: 'prep', onText,
      system: '你是商科助教，负责把课件一页一页讲清楚。学生英语不好，用简体中文写，专业术语写成 中文（English）。只输出 JSON。',
      user: `课件：${name}\n\n给每一页提炼要点。不要照抄英文，用中文讲这页在说什么；术语保留英文原词。只输出 JSON：\n{"pages":[{"n":1,"title":"6-14 字小标题","points":[{"t":"一条要点（不超过 40 字）","strong":true}]}]}\n\n规则：\n- 每页 2-5 条；这页没什么内容就给 1 条或空数组。\n- strong=true 只给真正的重点：定义、公式、考点、老师一定会问的东西。每页最多 2 条。\n- 页数必须和下面完全一致，不要合并、不要漏页。\n\n${body}`,
    });
    const j = parseJSON(out);
    return (j.pages || []).filter(x => x && x.n).map(x => ({
      n: Number(x.n),
      title: String(x.title || '').trim(),
      points: (x.points || []).filter(y => y && y.t).slice(0, 6).map(y => ({ t: String(y.t).slice(0, 120), strong: !!y.strong })),
    }));
  }

  return { Costs, textAI, writer, write, spentOut, CUT_NOTE, prepPack, confusedPrompt, studyPack, ipaFor, pagePoints, chatSystem, DOC_TR_SYSTEM, docTranslatePrompt, DOC_EX_SYSTEM, docExplainPrompt, parseJSON, deepseekStream, gemini, ocr, translateBatch, translateBlocker, noBackup, canTranslate, classClaude, roomy, netBack, revive, translateDraft, draftBy, translateProvider, POOL, poolStatus, translateWith, prepareLocalTranslator, localReady, localAvailability, localState: () => localState, notesPrompt, NOTES_SYSTEM, testGemini, testDeepseek, notesProvider, AIError, GEMINI };
})();
