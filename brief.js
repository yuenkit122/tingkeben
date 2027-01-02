/* ======================================================================
   课后速览：下课后让 AI 把这节课的转写整理成一段总结、分段目录、重点、
   老师交代的事和术语。结果存在录音记录的 brief 字段里（可选字段，老数据没有也照常）。
   这个文件排在 app.js 前面加载：Settings / DB / AI / Jobs / esc / Timeline 都只在函数被调用时才用。
   ====================================================================== */
const Brief = (() => {
  const MIN_SEGS = 12, MIN_SECS = 180;
  const KINDS = ['作业', '考试', '截止', '通知'];
  const SYSTEM = '你是中国留学生的课后助教。学生刚上完一节英文授课的大学课，下面是这节课的语音转写（每行开头是时间；语音识别会有错字、断句不准）。你的任务是整理一份「课后速览」。只输出 JSON，不要任何多余文字。';
  const TOO_SHORT = '这段录音太短，还整理不出速览。多录一会儿（至少十几句话）再试';
  const BAD_JSON = 'AI 没能整理出速览，再点一次试试';
  const GONE = '这段录音已经被删除了';

  const running = new Map();   // 录音 id → 正在跑的 promise
  const wants = new Set();     // 「刚下课，自动生成一次」的一次性记号

  /* ---------- 小工具 ---------- */
  const html0 = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const E = x => (typeof esc === 'function' ? esc(x) : html0(x));
  const fmt = t => Timeline.fmt(t);
  const spark = () => (typeof ICON !== 'undefined' ? ICON.spark : '');
  const one = x => (typeof x === 'string' || typeof x === 'number' ? String(x) : '').replace(/\s+/g, ' ').trim();
  const clip = (x, n) => { const s = one(x); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const list = x => (Array.isArray(x) ? x : []);
  const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
  // 现在用哪家 AI 整理、有没有 key 可用（DeepSeek 或 Claude，看设置）
  const who = () => { try { return AI.textAI(); } catch (e) { return { id: 'deepseek', label: 'DeepSeek', ready: false, need: '先去设置里填 DeepSeek key' }; } };
  const hasKey = () => who().ready;
  const noKey = () => { const w = who(); return /Claude/.test(w.need) ? '课后速览还用不了：' + w.need : '课后速览要用 DeepSeek，先去设置里填 key'; };
  // 有内容的句子：不是断网空档、英文不为空
  const content = s => list(s && s.segments).filter(g => g && !g.gap && String(g.en || '').trim());

  const usable = s => content(s).length >= MIN_SEGS;
  function stale(s) {
    const b = s && s.brief;
    if (!isObj(b)) return false;
    return content(s).length - (Number(b.segs) || 0) >= 8 || (Number(s.duration) || 0) - (Number(b.dur) || 0) >= 60;
  }

  /* ---------- 给 AI 看的转写 ---------- */
  function transcript(s, budget = 240000) {
    budget = Math.max(200, Number(budget) || 240000);
    const rows = [];   // { head, body, keep }  keep = 带标记的句子 / 空档，抽样时全留
    for (const g of typeof Timeline !== 'undefined' && Timeline.rows ? Timeline.rows(s) : list(s && s.segments)) {
      if (!g) continue;
      const head = `[${fmt(g.t)}]`;
      if (g.gap) { rows.push({ head, body: g.lost ? '（这里有一段没收到声音，没有录到）' : g.unsure ? '（这里有一段没有听出字，可能没人讲话）' : '（这里有一段因为断网没有转写）', keep: true }); continue; }
      const en = one(g.en);
      if (!en) continue;
      const tags = (g.important ? '【老师强调】' : '') + (g.starred ? '【学生标记重点】' : '') + (g.confused ? '【学生没听懂】' : '');
      rows.push({ head: head + tags + ' ', body: en, keep: !!tags });
    }
    const join = rs => rs.map(r => r.head + r.body).join('\n');
    let text = join(rows);
    if (text.length <= budget) return { text, sampled: false };
    // 第一步：每句截到 160 字
    for (const r of rows) if (r.body.length > 160) r.body = r.body.slice(0, 159) + '…';
    text = join(rows);
    if (text.length <= budget) return { text, sampled: false };
    // 第二步：隔句抽样。带标记的全留，最后一句必留（时间轴要覆盖到下课）
    const last = rows.length - 1;
    const pick = k => { let n = 0; return rows.filter((r, i) => r.keep || i === last || n++ % k === 0); };
    let k = 2, out = pick(k);
    while (join(out).length > budget && k < rows.length) { k = Math.ceil(k * 1.5); out = pick(k); }
    // 标记句本身就超了（极少见）：连标记句一起均匀抽
    if (join(out).length > budget) {
      const step = Math.ceil(join(out).length / budget) + 1, all = out;
      out = all.filter((r, i) => i % step === 0 || i === all.length - 1);
      while (out.length > 2 && join(out).length > budget) out.splice(out.length - 2, 1);
    }
    return { text: join(out), sampled: true };
  }

  /* ---------- 提示词 ---------- */
  function marksLine(s) {
    const times = arr => list(arr).map(h => Number(h && h.t)).filter(t => Number.isFinite(t) && t >= 0).sort((a, b) => a - b);
    const segT = key => content(s).filter(g => g[key]).map(g => ({ t: g.t }));
    let hi = times(s.highlights), cf = times(s.confused);
    if (!hi.length) hi = times(segT('starred'));
    if (!cf.length) cf = times(segT('confused'));
    const show = ts => ts.slice(0, 30).map(fmt).join('、');
    const parts = [];
    if (hi.length) parts.push('重点 ' + show(hi));
    if (cf.length) parts.push('没听懂 ' + show(cf));
    return parts.length ? '学生课堂上按过的标记：' + parts.join('；') : '';
  }
  // 录音是哪天上的课（按本机时区）：给模型推算「下周五交」这类说法用。没有开始时间的老数据不写
  function dayLine(s) {
    const d = new Date(Number(s && s.startedAt));
    if (!s || !s.startedAt || isNaN(d.getTime())) return '';
    const p2 = n => String(n).padStart(2, '0');
    return `录音日期：${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}（星期${'日一二三四五六'[d.getDay()]}）`;
  }
  // compact：精简版（上一次写到输出上限被掐断时用）——段数减半、每段更长，要点和术语也少要一些
  function prompt(s, course, budget, compact) {
    s = s || {};
    const tr = transcript(s, budget);
    const dur = Number(s.duration) || 0;
    const fullN = Math.min(24, Math.max(4, Math.ceil(dur / 300)));
    const maxN = compact ? Math.max(4, Math.ceil(fullN / 2)) : fullN;
    const marks = marksLine(s);
    const user = [
      `课程：${one(course && course.name) || '（未归课程）'}`,
      `录音：${one(s.title) || '（没有标题）'} · 时长 ${fmt(dur)} · ${content(s).length} 句`,
      dayLine(s) || null,
      marks || null,
      tr.sampled ? '（这节课很长，下面的转写是隔句抽样的，句子之间可能不连贯）' : null,
      '',
      '转写：',
      tr.text,
      '',
      '只输出这个 JSON：',
      '{"tldr":"…","chapters":[{"t":"0:00","title":"…","gist":"…"}],"points":[{"t":"12:30","text":"…"}],"todos":[{"t":"40:10","kind":"作业","text":"…"}],"terms":[{"en":"…","zh":"…","note":"…"}],"questions":["…"]}',
      '',
      '要求：',
      '- 全部用简体中文写；专业术语第一次出现时保留英文原词，如「机会成本 (opportunity cost)」。',
      '- t 一律照抄转写行首出现过的时间，不要自己估算。',
      '- tldr：两三句话，说清这节课讲了什么、最该记住什么。',
      `- chapters：按老师换话题的位置切；第一段必须是 0:00；${compact ? '每 6–15 分钟一段' : '每 3–8 分钟一段'}，最多 ${maxN} 段；title 8–16 个字，要具体（写讲的是什么，不要写「继续讲解」）；gist 一句话（不超过 40 字）。`,
      `- points：${compact ? '5–6' : '5–10'} 条要点，优先老师强调的（行里带【老师强调】）、反复讲的、明说会考的；每条不超过 60 字。`,
      '- todos：只写老师明确说出口的事——作业、考试范围、截止日期、下节课要带什么 / 讲什么；kind 只能是 作业 / 考试 / 截止 / 通知；一条都没有就给空数组，绝对不要编。',
      '- todos 里的截止时间照抄老师原话（比如 next Friday）；能按上面的录音日期推出具体日期的，在括号里补上，如「next Friday（12 月 25 日）」；推不出就不写日期。',
      `- terms：这节课出现的 ${compact ? '5–6' : '5–12'} 个专业术语；zh 是中文说法；note 是一句大白话解释（不超过 30 字）。`,
      compact ? '- 整个 JSON 写得紧凑：不要缩进、不要多余的换行和空格。' : null,
      '- questions：3 个学生接下来最值得问 AI 的问题，要具体到这节课的内容，每个不超过 24 字。',
      '- 转写里看不出来的不要写；明显是语音识别听错的词，按上下文纠正后再写。',
    ].filter(line => line !== null).join('\n');
    return { system: SYSTEM, user, sampled: tr.sampled };
  }
  // 同一份材料分好类给 Claude（它的规则和输出格式写在 prompts-claude.js）
  function material(s, course, budget, compact) {
    const tr = transcript(s, budget);
    return { courseName: one(course && course.name), title: one(s.title), dur: Number(s.duration) || 0, n: content(s).length, day: dayLine(s), marks: marksLine(s), text: tr.text, sampled: tr.sampled, compact: !!compact };
  }

  /* ---------- 把 AI 给的东西收拾成能存的样子（绝不抛异常） ---------- */
  const FIELDS = ['tldr', 'summary', 'chapters', 'points', 'todos', 'terms', 'questions'];
  function unwrap(raw) {
    if (typeof raw === 'string') {
      try { raw = typeof AI !== 'undefined' && AI.parseJSON ? AI.parseJSON(raw) : JSON.parse(raw); } catch (e) { return null; }
    }
    if (!isObj(raw)) return null;
    // 多包了一层：{ brief: {…} } / { data: {…} }
    for (let depth = 0; depth < 3 && !FIELDS.some(k => k in raw); depth++) {
      const inner = ['brief', 'data', 'result', 'json'].map(k => raw[k]).find(isObj) || Object.values(raw).find(v => isObj(v) && FIELDS.some(k => k in v));
      if (!inner) break;
      raw = inner;
    }
    return raw;
  }
  // 条目里的时间：数字当秒；字符串按 12:30 认，认不出再从里面找第一个时间
  function timeOf(x) {
    let t = Timeline.parse(x);
    if (t == null && typeof x === 'string') { const hit = Timeline.split(x, { loose: true }).find(p => p.t != null); if (hit) t = hit.t; }
    return t;
  }
  // 条目写成一句话（"12:30 要点"）时拆成 { t, text }
  function loose(x, key) {
    if (isObj(x)) return x;
    if (typeof x !== 'string') return {};
    const parts = Timeline.split(x, { loose: true });
    const hit = parts.find(p => p.t != null);
    const text = parts.filter(p => p.t == null).map(p => p.text).join(' ').replace(/^[\s\[\]【】()（）:：·、，,\-–—]+/, '').replace(/[\s\[【(（]+$/, '');
    return { t: hit ? hit.t : null, [key]: text };
  }
  function normalize(raw, s) {
    try { return normalize0(raw, s); } catch (e) { return null; }
  }
  function normalize0(raw, s) {
    raw = unwrap(raw);
    if (!raw) return null;
    const segs = content(s);
    const at = x => { const t = timeOf(x); return t == null ? null : Timeline.snap(segs, t); };
    const seen = () => { const set = new Set(); return k => (set.has(k) ? false : (set.add(k), true)); };

    const tldr = clip(raw.tldr != null ? raw.tldr : raw.summary, 300);

    let chapters = [];
    const tSeen = seen();
    list(raw.chapters).map(x => loose(x, 'title')).map(x => ({ t: at(x.t), title: clip(x.title, 30), gist: clip(x.gist, 80) }))
      .filter(x => x.t != null && x.title)
      .map((x, i) => ({ x, i })).sort((a, b) => a.x.t - b.x.t || a.i - b.i)
      .forEach(({ x }) => { if (tSeen(x.t)) chapters.push(x); });
    chapters = chapters.slice(0, 24);
    if (chapters.length < 2) chapters = [];
    else chapters[0].t = 0;

    const pSeen = seen();
    const points = list(raw.points).map(x => loose(x, 'text')).map(x => ({ t: at(x.t), text: clip(x.text, 140) }))
      .filter(x => x.t != null && x.text && pSeen(x.text)).slice(0, 12)
      .map((x, i) => ({ x, i })).sort((a, b) => a.x.t - b.x.t || a.i - b.i).map(o => o.x);

    const dSeen = seen();
    const todos = list(raw.todos).map(x => loose(x, 'text')).map(x => {
      const o = { kind: KINDS.includes(one(x.kind)) ? one(x.kind) : '通知', text: clip(x.text, 160) };
      const t = at(x.t);
      if (t != null) o.t = t;
      return o;
    }).filter(x => x.text && dSeen(x.text)).slice(0, 8);

    const eSeen = seen();
    const terms = list(raw.terms).filter(isObj).map(x => ({ en: clip(x.en, 60), zh: clip(x.zh, 40), note: clip(x.note, 80) }))
      .filter(x => x.en && x.zh && eSeen(x.en.toLowerCase())).slice(0, 14);

    const qSeen = seen();
    const questions = list(raw.questions).map(x => clip(isObj(x) ? (x.q != null ? x.q : x.text) : x, 40)).filter(x => x && qSeen(x)).slice(0, 4);

    if (!tldr && !chapters.length && !points.length) return null;
    return { v: 1, at: Date.now(), segs: segs.length, dur: Number(s && s.duration) || 0, tldr, chapters, points, todos, terms, questions };
  }

  /* ---------- 生成 ---------- */
  function emit(detail) {
    try {
      if (typeof document !== 'undefined' && typeof CustomEvent === 'function') document.dispatchEvent(new CustomEvent('tkb-brief', { detail }));
    } catch (e) {}
  }
  const noJob = () => { const j = { phase: () => j, think: () => j, len: () => j, sub: () => j, done: () => j }; return j; };
  // 这么久连接上一点动静都没有：当作连接挂住了，自己停下（不然卡片会永远停在「正在整理」）。
  // AI 服务忙的时候会先发一阵「还在排队」的心跳、或者先输出思考内容，这些都算动静，不会被误当成挂住
  const QUIET_MS = 45000;
  const HARD_MS = 240000;   // 一直有动静但这一次请求 4 分钟还没写完：也停下，不无限等。每发一次请求各算各的（太长少带一些重试、写不完换精简版重试，都会再等一轮）
  // 用 Claude 时放宽：它一定会先想一会儿，一般要一两分钟；写 JSON 时两次动静之间也可能隔三十秒。掐早了钱照样花，东西没拿到
  const QUIET_CLAUDE = 120000, HARD_CLAUDE = 360000;
  const MAX_OUT = 8000;     // 输出上限（按实际写出来的字数计费，上限高不多花钱）；4000 时长课偶尔写不完
  const TIMED_OUT = '等太久没有回应，已经停下，没有改动原来的速览。可能是网络不好，也可能是 AI 服务正忙，过一会儿再点一次试试';
  const CUT_OFF = '这节课内容太多，速览写到一半被截断了（换成精简版又试了一次，还是没写完），没有改动原来的速览。过一会儿再点一次试试';
  const ctls = new Map();   // 录音 id → { stop() }：给「停止」按钮用
  /* 看门狗：外面取消、点了停止、或者太久没有新字，都把这次请求掐掉。lost 只会 reject，用来和请求赛跑 */
  function watchdog(id, outer) {
    let timer = null, hard = null, late = false, off = null, kill = null, slow = false;
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const abortErr = () => { const e = new Error('已取消'); e.name = 'AbortError'; return e; };
    const lost = new Promise((_, reject) => { kill = why => { try { ctl && ctl.abort(); } catch (e) {} reject(why); }; });
    lost.catch(() => {});
    if (outer) {
      if (outer.aborted) kill(abortErr());
      else if (outer.addEventListener) { off = () => kill(abortErr()); outer.addEventListener('abort', off); }
    }
    const feed = () => {
      if (typeof setTimeout !== 'function') return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { late = true; kill(new Error(TIMED_OUT)); }, slow ? QUIET_CLAUDE : QUIET_MS);
    };
    // 每发一次请求调一次：两个表都从头算，等多久看现在用哪家。4 分钟不是几次请求加起来的总数——换精简版重试的那一次要是只剩前一次用剩的时间，多半刚开始就被掐掉，白花一次钱
    const arm = () => {
      if (typeof setTimeout !== 'function') return;
      if (hard) clearTimeout(hard);
      slow = who().id === 'claude';
      hard = setTimeout(() => { late = true; kill(new Error(TIMED_OUT)); }, slow ? HARD_CLAUDE : HARD_MS);
      feed();
    };
    const w = {
      signal: ctl ? ctl.signal : outer, lost, feed, arm, timedOut: () => late,
      stop: () => kill(abortErr()),
      clear() { if (timer) clearTimeout(timer); if (hard) clearTimeout(hard); timer = hard = null; if (off && outer && outer.removeEventListener) outer.removeEventListener('abort', off); if (ctls.get(id) === w) ctls.delete(id); },
    };
    ctls.set(id, w);
    return w;
  }
  async function run(s, course, signal) {
    if (!s || !s.id) throw new Error(GONE);
    if (!hasKey()) throw new Error(noKey());
    const cur = await DB.get('sessions', s.id);   // 以库里最新的为准：页面上的对象可能是旧的
    if (!cur) throw new Error(GONE);
    if (!usable(cur)) throw new Error(TOO_SHORT);
    if (!course && cur.courseId) { try { course = await DB.get('courses', cur.courseId); } catch (e) {} }
    let job = noJob();
    try { if (typeof Jobs !== 'undefined' && Jobs.start) job = Jobs.start('brief:' + s.id, '课后速览'); } catch (e) {}
    const dog = watchdog(s.id, signal);
    try {
      let cut = false;   // 最近一次请求是不是写到输出上限被掐断了
      const ask = (budget, compact) => {
        job.phase('正在整理这节课的速览', .05, .95, { expectLen: 1800, expectSec: 20 });
        let thought = false;
        const p = prompt(cur, course, budget, compact);
        cut = false;
        dog.arm();
        return Promise.race([AI.write('brief', () => material(cur, course, budget, compact), {
          system: p.system, user: p.user, json: true, thinking: false, maxTokens: MAX_OUT, purpose: 'brief', signal: dog.signal,
          onThinking: t => { dog.feed(); thought = true; job.think(t, '正在读转写、理清思路', .05, .4, 1800); },   // 只有 Claude 会先想
          onText: t => { dog.feed(); if (thought) { thought = false; job.phase('正在写速览', .4, .95, { expectLen: 1800 }); } job.len(String(t || '').length); },
          onAlive: dog.feed,
          onSwitch: () => { thought = false; dog.arm(); },   // Claude 没额度，换 DeepSeek 从头写：时间也从头算
          onFinish: why => { cut = why === 'length'; },
        }), dog.lost]).catch(e => { if (dog.timedOut()) throw new Error(TIMED_OUT); throw e; });
      };
      const read = out => { try { return normalize(AI.parseJSON(out), cur); } catch (e) { return null; } };
      let out, budget = 240000;
      try { out = await ask(budget); }
      catch (e) {
        if (!e || !e.tooLong) throw e;
        budget = 80000;
        out = await ask(budget);   // 模型说太长：少带一些再试一次
      }
      let b = read(out);
      if (!b && cut) {
        // 写到输出上限被掐断（JSON 不完整）：原样再来一次还是一样的下场、还白花一次钱。换成精简版（段数减半）再试一次
        out = await ask(budget, true);
        b = read(out);
        if (!b && cut) throw new Error(CUT_OFF);
      }
      dog.clear();
      if (!b) throw new Error(BAD_JSON);
      const topics = b.chapters.length ? b.chapters.map(({ t, title }) => ({ t, title })) : null;
      const saved = await DB.patch('sessions', s.id, x => { x.brief = b; if (topics) x.topics = topics; });
      if (!saved) throw new Error(GONE);
      s.brief = b;
      if (topics) s.topics = topics;
      return b;
    } finally { dog.clear(); try { job.done(); } catch (e) {} }
  }
  /* 停掉正在整理的这一次（卡片上的「停止」）。没在跑 → false */
  function stop(id) { const w = ctls.get(id); if (!w) return false; w.stop(); return true; }
  function generate(s, course, { signal } = {}) {
    const id = s && s.id;
    if (id != null && running.has(id)) return running.get(id);
    // 先登记再开跑：run 里任何一步出错都走下面两个出口，不会卡在「进行中」
    const p = Promise.resolve().then(() => run(s, course, signal)).then(
      b => { running.delete(id); emit({ id, brief: b }); return b; },
      e => {
        running.delete(id);
        const aborted = !!(e && e.name === 'AbortError');
        // net：没连上、连接中途断了、或者等太久没回应——对方没有明确回一个出错的状态码。下课自动整理时切到后台 / 断网的失败就是这一类，
        // 页面据此决定回到前台后要不要自己再整理一次；key 不对、余额不足、服务出错这些明确的报错，再试也是白花一次钱，不带这个记号
        const net = !aborted && !!e && (e.net === true || e.message === TIMED_OUT);
        // spent：Claude 没额度、又没有 DeepSeek 顶着，再点一次也没用
        emit({ id, error: aborted ? '已经停下来了，没有改动原来的速览' : String((e && e.message) || e || '出错了，再点一次试试'), aborted, net, spent: !!(e && (e.out || e.capped)) && !hasKey() });
        throw e;
      });
    if (id != null) running.set(id, p);
    return p;
  }
  const isRunning = id => running.has(id);
  const want = id => { if (id != null) wants.add(id); };
  const wanted = id => wants.delete(id);
  function auto(s) {
    try {
      if (!s || s.brief) return false;
      if (Settings.load().autoBrief === false || !hasKey()) return false;
      if (!usable(s) || (Number(s.duration) || 0) < MIN_SECS) return false;
      return !(typeof navigator !== 'undefined' && navigator.onLine === false);
    } catch (e) { return false; }
  }

  /* ---------- 写成给 AI 看的文字 ---------- */
  function text(s) {
    const b = s && s.brief;
    if (!isObj(b)) return '';
    const out = [];
    if (b.tldr) out.push('总结：' + b.tldr);
    if (list(b.chapters).length) out.push('分段：\n' + b.chapters.map(c => `[${fmt(c.t)}] ${c.title}${c.gist ? '：' + c.gist : ''}`).join('\n'));
    if (list(b.points).length) out.push('重点：\n' + b.points.map(p => `- [${fmt(p.t)}] ${p.text}`).join('\n'));
    if (list(b.todos).length) out.push('老师交代的事：\n' + b.todos.map(d => `- （${d.kind || '通知'}）${d.t != null ? `[${fmt(d.t)}] ` : ''}${d.text}`).join('\n'));
    if (list(b.terms).length) out.push('术语：\n' + b.terms.map(x => `- ${x.en}：${x.zh}${x.note ? '（' + x.note + '）' : ''}`).join('\n'));
    return out.join('\n\n');
  }

  /* ---------- 「老师交代的事」复制成纯文字（贴进日历 / 备忘录用），带课程名和录音日期 ---------- */
  function todosText(s, course) {
    let todos = list(s && isObj(s.brief) && s.brief.todos).filter(d => d && one(d.text));
    // 学生改过的文字、确认过的截止日期、勾掉的，复制出去时一并带上；标成「不要了」的不带（todos.js 没加载时照旧）
    try { if (s && typeof Todos !== 'undefined' && Todos.of) todos = Todos.of(s).filter(d => !d.hidden); } catch (e) {}
    if (!todos.length) return '';
    const day = dayLine(s).replace(/^录音日期：/, '');
    const head = [one(course && course.name), one(s.title), day ? day + '的课' : ''].filter(Boolean).join(' · ');
    return (head ? head + '\n' : '') + '老师交代的事：\n'
      + todos.map(d => `- 【${KINDS.includes(d.kind) ? d.kind : '通知'}】${one(d.text)}${d.due ? `（截止 ${d.due}）` : ''}${d.t != null ? `（录音 ${fmt(d.t)}）` : ''}${d.done ? '（已完成）' : ''}`).join('\n');
  }

  /* ---------- 速览里的术语，哪些还没记进这门课的「专业词」（course.glossary：一串英文词，转写和翻译会参考） ----------
     只挑英文词；不分大小写、不分多余空格去重；带逗号或换行的不要（课程设置里是用逗号分开存的）。 */
  function newTerms(s, course) {
    const key = x => one(x).normalize('NFKC').toLowerCase();
    const have = new Set(list(course && course.glossary).map(key));
    const out = [];
    for (const x of list(s && isObj(s.brief) && s.brief.terms)) {
      const en = one(x && x.en), k = key(en);
      if (!en || en.length > 60 || !/[A-Za-z]/.test(en) || /[,，\n]/.test(en) || have.has(k)) continue;
      have.add(k); out.push(en);
    }
    return out;
  }

  /* ---------- 卡片 HTML（事件由 app.js 绑） ---------- */
  const tref = t => `<button type="button" class="tref" data-t="${E(Math.round(Number(t) || 0))}">${E(fmt(t))}</button>`;
  function html(s, { busy, error, folded } = {}) {
    if (!s) return '';
    const b = isObj(s.brief) ? s.brief : null;
    if (!b && !usable(s)) return '';
    const key = hasKey();
    const err = error ? `<div class="brief-error">没整理成：${E(error)}</div>` : '';
    const busyHtml = busy ? `<div class="brief-busy"><div data-job-slot="${E('brief:' + s.id)}"></div><span class="hint">正在整理这节课的速览，${who().id === 'claude' ? '一般一两分钟' : '一般十几秒'}。可以先看转写。</span><button type="button" class="btn small" id="bf-stop">停止</button></div>` : '';
    if (!b) {
      if (busy) return `<section class="card pad brief" id="s-brief">${busyHtml}</section>`;
      const ai = who(), spent = !key && ai.id === 'claude';   // Claude 填了 key、只是没额度，又没有 DeepSeek 顶：说清楚为什么、填什么
      const go = key ? '<button class="btn primary" id="bf-go">整理速览</button>' : `<a class="btn" href="#settings~ai">${spent ? '去设置填 DeepSeek key' : /Claude/.test(ai.need) ? '去设置里选好 AI、填 key' : '先去设置填 DeepSeek key'}</a>`;
      return `<section class="card pad brief" id="s-brief"><div class="brief-empty"><div class="grow"><b class="brief-title">${spark()}课后速览</b><div class="hint">让 AI 把这节课整理成：一段总结、分段目录、重点、老师交代的作业和考试信息。${!key ? E(ai.need) : ai.id === 'claude' ? '用 Claude 整理，约花 0.1 到 0.2 美元' : '约花几分钱'}。</div></div>${go}</div>${err}</section>`;
    }
    const chapters = list(b.chapters), points = list(b.points), todos = list(b.todos), terms = list(b.terms), questions = list(b.questions);
    const off = busy ? ' disabled' : '';
    // 「老师交代的事」：todos.js 在的话交给它画（每条带勾、「加进截止」，学生改过的也算上）；不在就是原来只读的样子
    let todoBlock = null;
    try { if (typeof Todos !== 'undefined' && Todos.cardHtml) todoBlock = Todos.cardHtml(s); } catch (e) { todoBlock = null; }
    if (todoBlock == null) todoBlock = todos.length ? `<h3>老师交代的事<button type="button" class="brief-mini" id="bf-copy-todos">复制</button></h3>
        <ul class="brief-todos">${todos.map(d => { const k = KINDS.includes(d.kind) ? d.kind : '通知'; return `<li><i class="brief-kind" data-kind="${E(k)}">${E(k)}</i><span>${E(d.text)}</span>${d.t != null ? tref(d.t) : ''}</li>`; }).join('')}</ul>` : '';
    const colA = chapters.length ? `<div class="brief-col"><h3>这节课讲了什么</h3>
        <ol class="brief-chapters">${chapters.map(c => `<li>${tref(c.t)}<div><b>${E(c.title)}</b><span>${E(c.gist)}</span></div></li>`).join('')}</ol></div>` : '';
    const colB = points.length || todoBlock ? `<div class="brief-col">${points.length ? `<h3>重点</h3>
        <ul class="brief-points">${points.map(p => `<li>${tref(p.t)}<span>${E(p.text)}</span></li>`).join('')}</ul>` : ''}${todoBlock}</div>` : '';
    return `<section class="card pad brief${folded ? ' folded' : ''}" id="s-brief">
  <div class="brief-head">
    <b class="brief-title">${spark()}课后速览</b><span class="hint brief-meta">AI 整理 · 以转写原文为准</span><span class="grow"></span>
    <button class="btn small ghost" id="bf-redo"${off}>${busy ? '正在整理…' : '重新整理'}</button>
    <button class="btn small ghost" id="bf-fold" aria-expanded="${folded ? 'false' : 'true'}">${folded ? '展开' : '收起'}</button>
  </div>${stale(s) && !busy ? `
  <div class="brief-stale">这节课的转写后来有新增（接着录了，或用录音补上了空档），速览还是之前的。<button class="btn small" id="bf-update">更新速览</button></div>` : ''}${busyHtml}${err}
  <div class="brief-body">
    ${b.tldr ? `<p class="brief-tldr">${E(b.tldr)}</p>` : ''}
    ${colA || colB ? `<div class="brief-grid">${colA}${colB}</div>` : ''}
    ${terms.length ? `<div class="brief-terms"><h3>术语${s.courseId ? '<button type="button" class="brief-mini" id="bf-terms-save">加进这门课的专业词</button>' : ''}</h3><div class="chips">${terms.map(x => { const chip = `<button class="chip" data-q="${E(x.en)}"${x.note ? ` data-note="${E(x.note)}"` : ''}>${E(x.en)} <span>${E(x.zh)}</span></button>`; return x.note ? `<span class="brief-term">${chip}<em class="brief-note">${E(x.note)}</em></span>` : chip; }).join('')}</div><div class="hint brief-termhint">点一个术语，在转写里找它出现的地方。</div></div>` : ''}
    ${questions.length ? `<div class="brief-ask"><span class="hint">接着问 AI：</span>${questions.map(q => `<button class="chip brief-q" data-ask="${E(q)}">${E(q)}</button>`).join('')}</div>` : ''}
  </div>
</section>`;
  }

  return { MIN_SEGS, MIN_SECS, usable, stale, transcript, prompt, normalize, generate, stop, running: isRunning, QUIET_MS, HARD_MS, MAX_OUT, want, wanted, auto, text, todosText, newTerms, html };
})();
