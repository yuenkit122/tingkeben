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
    if (status === 402) return `${provider} 账户余额不足（402），充值后再试。`;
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
    month: () => new Date().toISOString().slice(0, 7),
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
     设置里选了 Claude、而且填了 Claude key，才算用 Claude；其他情况一律是 DeepSeek，和以前一样。
     课堂翻译、实时转写、手写识别不归这里管（看 translateBlocker 和 geminiKey）。
     返回 { id: 'claude' | 'deepseek', label: 给人看的名字, ready: 有没有 key 可用, need: 不能用时该怎么办（能用时是空的），
            lack: 不能用时缺的是哪家的 key（给「还没填：…」这种短状态用；key 有了只是没切换时是空的） } */
  function textAI(s = Settings.load()) {
    const filled = k => !!String(s[k] || '').trim();
    if (s.textProvider === 'claude' && filled('claudeKey')) return { id: 'claude', label: 'Claude', ready: true, need: '', lack: '' };
    const ready = filled('deepseekKey');
    return { id: 'deepseek', label: 'DeepSeek', ready, lack: ready || filled('claudeKey') ? '' : s.textProvider === 'claude' ? 'Claude' : 'DeepSeek', need: ready ? '' : filled('claudeKey') ? '先去设置里把「文字 AI 用哪家」换成 Claude（key 已经填好了），或者填 DeepSeek key' : s.textProvider === 'claude' ? '先去设置里填 Claude key（填 DeepSeek key 也行）' : '先去设置里填 DeepSeek key' };
  }

  // 长文现在由谁来写：「用 X 生成」「正在连接 X」和笔记记录里的 model 都看这里。name 是给人看的模型名
  const writer = () => {
    const { id, label } = textAI(), model = id === 'claude' ? Claude.modelOf('main') : notesProvider().model;
    return { id, label, model, name: id === 'claude' ? Claude.nameOf(model) : model };
  };

  /* ---------- 分流 ----------
     所有「写字」的功能都从这里发请求，各处不用自己判断用哪家：
     id      这件事在 prompts-claude.js 里的编号
     params  给 Claude 的材料，已经分好类。写成函数的话，只有真的用 Claude 时才会去拼
     ds      给 DeepSeek 的整份参数，原样交给 deepseekStream（选 DeepSeek 时和 2.9.0 一字不差）。
             回调、signal、purpose 两家共用这里面的；提示词、json、maxTokens、thinking 是 DeepSeek 自己的，Claude 那边写在提示词文件里 */
  async function write(id, params, ds) {
    if (textAI().id !== 'claude') return AI.deepseekStream(ds);
    const { onText, onThinking, onAlive, onFinish, signal, purpose } = ds;
    return Claude.run(id, typeof params === 'function' ? params() : params, { onText, onThinking, onAlive, onFinish, signal, purpose });
  }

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
          thinking: false, maxTokens: 8000, purpose: 'ocr',
        });
      } catch (e) {
        // 不收图片（400 / 422）且有 Gemini key：整份交给 Gemini，别直接报「读不了」。
        // Claude 余额不够、账号没开权限也是 400：那是账号的事，直接告诉用户，别不声不响地换一家
        if (from === 1 && [400, 404, 415, 422].includes(e.status) && s.geminiKey && !e.account) {
          if (e.provider === 'claude' && typeof toast === 'function') toast(`Claude 没读成「${name || '这份课件'}」，这份改用 Gemini 识别。`, 6000);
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
    { id: 'cerebras', label: 'Cerebras', keyField: 'cerebrasKey', modelField: 'cerebrasModel', defModel: 'llama-3.3-70b', kind: 'openai', base: 'https://api.cerebras.ai/v1', rpm: 30, rpd: 14400, tpm: 60000, signup: 'https://cloud.cerebras.ai', note: '没申请到也没关系，会自动跳过' },
    { id: 'mistral', label: 'Mistral', keyField: 'mistralKey', modelField: 'mistralModel', defModel: 'mistral-small-latest', kind: 'openai', base: 'https://api.mistral.ai/v1', rpm: 50, rpd: 50000, tpm: 500000, signup: 'https://console.mistral.ai/api-keys', note: '免费档要同意数据用于训练' },
    { id: 'gemini4', label: 'Gemini 3.6 Flash', keyField: 'geminiKey', modelField: 'gmPool4', defModel: 'gemini-3.6-flash', kind: 'gemini', rpm: 5, rpd: 20, tpm: 250000, shareKey: 'Gemini', note: '翻得好但每天只有 20 次，放最后' },
    { id: 'deepseek', label: 'DeepSeek（付费）', keyField: 'deepseekKey', modelField: 'deepseekModel', defModel: 'deepseek-flash', kind: 'openai', base: DEEPSEEK, rpm: 300, rpd: 1e9, tpm: 1e9, paid: true, extra: { thinking: { type: 'disabled' } }, note: '' },
  ];
  const USAGE_KEY = 'tingkeben.usage';
  const recent = {}, recentTok = {}, cooldown = {}, strikes = {}, slow = {};
  let netDownUntil = 0;   // 上一批每一家都连不上（多半是本机断网）：这个时间之前，「没有一家可试」要如实说成连不上，不说成限流
  /* 某一家出错后先歇多久。连着出错才越歇越久，成功一次就清零：
     · 明说是每天的额度用完 → 6 小时
     · 其他限流（429）→ 1 分钟、5 分钟、30 分钟、6 小时。Gemini 每分钟限流的报错里也带 quota 这个词，
       以前一见 quota 就当成「今天用完」停 6 小时，三个 Gemini 模型一节课里各撞一次，免费翻译就只剩最慢的那条路
     · 太慢或其他错误 → 20 秒、40 秒、80 秒、最多 2 分钟。以前固定 20 秒，这家一直慢的话每隔二十多秒就白等一次 4 秒 */
  function rest(p, e) {
    // 限流和「太慢 / 出错」分开数：一家先慢了两次、再碰上一次普通的每分钟限流，不该直接停半小时
    if (e.status === 429) {
      const n = strikes[p.id] = (strikes[p.id] || 0) + 1;
      // 「每天」的标记常常只在原始报错里（Gemini 写在 quotaId：…PerDay…；Groq 写 tokens per day (TPD)），所以连原文一起看
      const text = (e.message || '') + ' ' + (e.raw || '');
      if (/per[ _-]?day|daily|\b[RT]PD\b/i.test(text)) return 6 * 3600e3;
      // 对方明说多少秒后再试，就按它说的来（Gemini：retry in 36s；Groq：try again in 7.66s）
      const asked = /(?:retry|try again) in (\d+(?:\.\d+)?)\s*s/i.exec(text);
      if (n === 1 && asked && +asked[1] <= 120) return Math.ceil(+asked[1]) * 1000 + 1000;
      return [60e3, 300e3, 1800e3][n - 1] || 6 * 3600e3;
    }
    const n = slow[p.id] = (slow[p.id] || 0) + 1;
    return Math.min(20e3 * 2 ** (n - 1), 120e3);
  }
  const estTokens = text => Math.ceil(text.length / 2.2) + 250; // 粗估：提示词 + 输出
  function usage() {
    let u = {}; try { u = JSON.parse(localStorage.getItem(USAGE_KEY) || '{}'); } catch (e) {}
    const today = new Date().toDateString();
    if (u.date !== today) u = { date: today, n: {} };
    return u;
  }
  function bump(id, tokens) {
    const u = usage(); u.n[id] = (u.n[id] || 0) + 1;
    if (id !== 'deepseek') Costs.add('pool', { [id]: 1, tokens: tokens || 0 });
    try { localStorage.setItem(USAGE_KEY, JSON.stringify(u)); } catch (e) {}
    (recent[id] = recent[id] || []).push(Date.now());
    if (tokens) (recentTok[id] = recentTok[id] || []).push({ t: Date.now(), n: tokens });
  }
  function enabled(p, s) {
    return !!s[p.keyField]?.trim() && !s.poolOff?.[p.id] && (!p.paid || (s.poolFallback || 'deepseek') === 'deepseek');
  }
  function canUse(p, tokens, s) {
    if (!enabled(p, s)) return false;
    // 每分钟 token 上限（Groq 只有 8000）：快到了就先用下一家
    if (p.tpm && tokens) {
      const used = (recentTok[p.id] = (recentTok[p.id] || []).filter(x => Date.now() - x.t < 60000)).reduce((a, x) => a + x.n, 0);
      if (used + tokens > p.tpm * 0.9) return false;
    }
    if ((cooldown[p.id] || 0) > Date.now()) return false;
    const n = usage().n[p.id] || 0;
    if (n >= p.rpd * 0.97) return false;
    const r = (recent[p.id] = (recent[p.id] || []).filter(t => Date.now() - t < 60000));
    return r.length < p.rpm * 0.9;
  }
  function poolStatus() {
    const s = Settings.load(), u = usage();
    return POOL.map(p => ({ ...p, model: s[p.modelField] || p.defModel, hasKey: !!s[p.keyField], off: !!(s.poolOff || {})[p.id], today: u.n[p.id] || 0, cooling: (cooldown[p.id] || 0) > Date.now() }));
  }

  /* 翻译模式：pool（免费模型池，默认）或 deepseek（只用 DeepSeek） */
  function translateProvider() { return Settings.load().translateProvider === 'deepseek' ? 'deepseek' : 'pool'; }
  function blockClassDeepSeek(opts, settings) {
    return opts.classroom === true && (opts.blockDeepSeek === true || settings.blockClassDeepSeek === true);
  }
  // 这一次翻译可以找哪几家。translateBatch 和下面的 translateBlocker 用同一份名单，两边不会对不上
  const candidates = (onlyDs, blocked) => POOL.filter(p => p.id === 'deepseek' ? !blocked : !onlyDs);
  /* 按现在的设置，这次翻译有没有一家能用（opts 和 translateBatch 的一样，只看 classroom / blockDeepSeek）。
     界面上先问这里，就不会「先弹确认框说大约 N 分钟，点了开始才报没有可用的翻译模型」。
     能翻 → ''；不能翻 → 原因：
       'ds-guard' 选了「只用 DeepSeek」，但课堂翻译不许用 DeepSeek      'ds-key' 选了「只用 DeepSeek」，没填 key
       'guard'    能用的只有 DeepSeek，但课堂翻译不许用它               'none'   一家能用的都没有（没填 key / 都关掉了） */
  function translateBlocker(opts = {}) {
    const s = Settings.load();
    const onlyDs = s.translateProvider === 'deepseek', blocked = blockClassDeepSeek(opts, s);
    if (onlyDs) return blocked ? 'ds-guard' : s.deepseekKey?.trim() ? '' : 'ds-key';
    if (candidates(onlyDs, blocked).some(p => enabled(p, s))) return '';
    if (s.poolFallback === 'local' && localT) return '';   // Chrome 内置翻译已经就绪
    return blocked && enabled(POOL.find(p => p.id === 'deepseek'), s) ? 'guard' : 'none';
  }
  const canTranslate = opts => !translateBlocker(opts);

  async function translateBatch(opts) {
    const s = Settings.load();
    if (opts.signal?.aborted) throw new DOMException('已取消翻译', 'AbortError');
    const onlyDs = s.translateProvider === 'deepseek';
    const blocked = blockClassDeepSeek(opts, s);
    if (onlyDs && blocked) throw new AIError('课堂翻译已禁用 DeepSeek，但正式翻译选择了「只用 DeepSeek」。请先在设置中切换到模型池。', 403);
    if (onlyDs && !s.deepseekKey?.trim()) throw new AIError('已选择只用 DeepSeek，请在设置里填写 DeepSeek API key。', 401);
    const list = candidates(onlyDs, blocked);
    let lastErr = null, tried = 0, netFails = 0;
    const slowed = [];
    // 同一批复用提示词与等待预算，避免每换一家都重新等 20 秒。
    const prompt = translatePrompt(opts) + OUT_FORMAT;
    const tokens = estTokens(prompt), until = Date.now() + 20000;
    for (const p of list) {
      // 免费模型等待期间也可能刚开启限制，回退前再检查一次。
      if (p.id === 'deepseek' && blockClassDeepSeek(opts, Settings.load())) continue;
      if (!onlyDs && !canUse(p, tokens, s)) continue;
      if (Date.now() >= until) break;
      try {
        const r = await translateWith(p, opts, prompt, until - Date.now(), !onlyDs);
        bump(p.id, tokens);
        strikes[p.id] = 0; slow[p.id] = 0; netDownUntil = 0;
        r.provider = p.label;
        return r;
      } catch (e) {
        if (opts.signal?.aborted) throw e;
        lastErr = e;
        bump(p.id, tokens);
        if (onlyDs || e.invalidTranslation) throw e;
        tried++; if (!e.status) netFails++;   // 没有任何 HTTP 回应：断网或超时
        cooldown[p.id] = Date.now() + rest(p, e);   // 歇多久见 rest()
        if (e.status !== 429) slowed.push(p);
      }
    }
    // 这一批没有一家翻成：多半是本机断网，不是哪一家特别慢。这次不算进「越歇越久」，都只歇 20 秒，网一恢复就能接上
    for (const p of slowed) { slow[p.id] = Math.max(0, (slow[p.id] || 1) - 1); cooldown[p.id] = Math.min(cooldown[p.id], Date.now() + 20e3); }
    if (tried && netFails === tried) netDownUntil = Date.now() + 20e3;
    // 免费额度都用完了
    if (!onlyDs && s.poolFallback === 'local' && localT) {
      const zh = {};
      for (const i of opts.items) {
        if (opts.signal?.aborted) throw new DOMException('已取消翻译', 'AbortError');
        zh[i.id] = (await localT.translate(i.en)).trim();
      }
      return { ...finishOutput('', opts.items, zh), provider: 'Chrome 内置翻译' };
    }
    if (lastErr && lastErr.status !== 429) throw lastErr;
    if (!list.some(p => enabled(p, s))) throw new AIError('还没有可用的翻译模型，请到设置检查模型开关和 API key。', 401);
    // 刚才每一家都连不上、现在都在歇：不是额度的事。状态码照旧是 429（各处照旧「等一会儿再试」），多带一个 offline 记号，界面上才不会写成「限流」
    if (!lastErr && netDownUntil > Date.now()) throw Object.assign(new AIError('翻译服务暂时连不上，可能是断网了。过一会儿再试', 429), { offline: true });
    throw new AIError('可用的翻译服务暂时受限' + (lastErr ? '（' + lastErr.message.slice(0, 80) + '）' : ''), 429);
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
    const model = s[p.modelField] || p.defModel;
    const ctl = new AbortController();
    const onOuter = () => ctl.abort(); signal && signal.addEventListener('abort', onOuter);
    let firstTimer = setTimeout(() => ctl.abort(), 4000);
    const totalTimer = setTimeout(() => ctl.abort(), budget);
    // 出了几个字就卡住不动：5 秒没有新内容就放弃这家、换下一家。以前要等满整批的 20 秒，然后直接算失败。
    // 没有下一家可换时（只用 DeepSeek）不提前放弃：网络抖一下流还会接上，放弃了这一批就直接算失败
    let stallTimer = null;
    const alive = () => { if (!canSwitch) return; clearTimeout(stallTimer); stallTimer = setTimeout(() => ctl.abort(), 5000); };
    let res;
    try {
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
        if (firstTimer && text.trim()) { clearTimeout(firstTimer); firstTimer = null; }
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
     免费模式用 Chrome 内置翻译；DeepSeek 模式更准 */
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
    if (mode !== 'deepseek' || blockClassDeepSeek(opts, s)) return '';
    const ctl = new AbortController(), cancel = () => ctl.abort();
    if (opts.signal?.aborted) cancel();
    opts.signal?.addEventListener('abort', cancel);
    const timer = setTimeout(cancel, 5000);
    try { return await translateDraftDeepseek({ ...opts, signal: ctl.signal }); }
    finally { clearTimeout(timer); opts.signal?.removeEventListener('abort', cancel); }
  }
  async function translateDraftDeepseek({ text, context, glossary, courseName, signal, onPartial }) {
    const key = needKey('deepseek');
    const gl = pickGlossary(glossary, text, 24).map(([en, zh]) => `${en}=${zh}`).join('；');
    const ctx = (context || []).slice(-2).map(c => c.zh).join(' ');
    // 固定的说明放在最前面，DeepSeek 会缓存这一段，重复请求更便宜更快
    const prompt = `你在给大学课堂做实时中文字幕的“草稿”。讲者这句话还没说完，只把已经说出来的英文翻成通顺的中文，不要补全后半句，不要解释，不要加引号，只输出中文。数字、金额、人名、课程代码照抄。
课程：${courseName || ''}
术语：${gl || '无'}
上文：${ctx || '无'}
英文（未说完）：${text}`;
    const res = await fetch(DEEPSEEK + '/chat/completions', {
      method: 'POST', signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model: Settings.load().deepseekModel || 'deepseek-flash', messages: [{ role: 'user', content: prompt }], stream: true, stream_options: { include_usage: true }, temperature: 0.2, max_tokens: 200, thinking: { type: 'disabled' } }),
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
  // Claude 写满字数上限被掐断：原样再发一遍多半还是写不完，钱却要付两次，所以第二次要精简版（lean，写在提示词文件里），还不行就说清楚。DeepSeek 照旧原样再试
  const overflow = (cut, e, lean) => (cut && textAI().id === 'claude' ? new AIError(`内容太多，${lean ? '换成精简版还是' : ''}一次写不完。少放几份课件，或者把课件拆开再试。`, 0) : e);
  async function studyPack({ title, markdown, sources, signal, onText, parts = ['points', 'quiz'], points: known }) {
    let j, cut = false;
    const want = Object.keys(STUDY_PARTS).filter(k => parts.includes(k));
    const maxTokens = 2000 + want.reduce((n, k) => n + ({ points: 4500, quiz: 8000 })[k], 0);
    for (let attempt = 0; ; attempt++) {
      const lean = cut; cut = false;
      const text = await write('study', { title, markdown, sources, parts: want, points: known, lean }, { system: STUDY_SYSTEM, user: studyPrompt({ title, markdown, sources, parts: want, points: known }), signal, onText, onFinish: r => { cut = r === 'length'; }, thinking: false, json: true, maxTokens, purpose: 'study' });
      let out;
      try { j = parseJSON(text); out = studyOut(j, want, known); } catch (e) { if (attempt >= 1) throw overflow(cut, e, lean); continue; } // 偶尔格式坏掉，自动再来一次
      const empty = want.filter(k => !out[k].length);
      if (!empty.length) return out;
      if (attempt >= 1) throw overflow(cut, new AIError(`AI 没给出${empty.map(k => STUDY_PARTS[k].name).join('、')}`, 0), lean); // 格式对但内容是空的，也算没成功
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
    let j, cut = false;
    for (let attempt = 0; ; attempt++) {
      const lean = cut; cut = false;   // 见上面 overflow 的说明
      const out = await write('prep_pack', { name, text, courseName, lean }, { system: '你是给英语不好的中国留学生做课前预习材料的助教。中英分开：中文解释，英文原词放括号里。只输出 JSON。', user, signal, onText, onFinish: r => { cut = r === 'length'; }, thinking: false, json: true, maxTokens: 8000, purpose: 'prep' });
      try { j = parseJSON(out); break; } catch (e) { if (attempt >= 1) throw overflow(cut, e, lean); }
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

  return { Costs, textAI, writer, write, CUT_NOTE, prepPack, confusedPrompt, studyPack, ipaFor, pagePoints, chatSystem, DOC_TR_SYSTEM, docTranslatePrompt, DOC_EX_SYSTEM, docExplainPrompt, parseJSON, deepseekStream, gemini, ocr, translateBatch, translateBlocker, canTranslate, translateDraft, translateProvider, POOL, poolStatus, translateWith, prepareLocalTranslator, localReady, localAvailability, localState: () => localState, notesPrompt, NOTES_SYSTEM, testGemini, testDeepseek, notesProvider, AIError, GEMINI };
})();
