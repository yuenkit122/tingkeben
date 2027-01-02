/* 课上没跟上（2.9.0）
   上课时点「没听懂」：位置照旧先记下（live.js 的 confused()，不靠网络）。然后在旁边问一次文字 AI（DeepSeek 或 Claude，看设置）：
   把老师最近一分半钟说的话用三四行中文讲一遍，出在字幕下面的小卡片里，同时存到这一次「没听懂」的记录上
   （catchup 字段，可有可无；下课后回看页的「没听懂的地方」里直接看得到）。

   这是旁路：它慢、失败、超时都只影响这张卡片。不碰录音、转写、翻译和保存的时序，也不往每句话都会走的路径里加东西。
   没填 key、设置里关掉了、断着网：什么都不做，点「没听懂」和以前完全一样。 */
const CatchUp = (() => {
  const WINDOW_SEC = 90;     // 往回看多久
  const MAX_CHARS = 2400;    // 给 AI 的原话最多这么多字（放不下时留最后面的）
  const MAX_DRAFT = 400;     // 还没识别完的那半句最多带这么多字
  const MAX_OUT = 320;       // 卡片里最多留这么多字
  const MAX_LINES = 6;
  // firstMs：这么久一个字都没回来就不等了；totalMs：已经在出字（或者 AI 说了它在想），最多等到这时候；minGapMs：两次请求至少隔这么久（连点不重复花钱）
  const cfg = { firstMs: 15000, totalMs: 30000, minGapMs: 10000, maxTokens: 400 };
  const LATER = '已经记下位置，下课后可以在回看页用中文重讲。';
  const GAP_NOTE = '（这里有一段因为断网没有转写出来）';

  const help = () => (typeof ICON !== 'undefined' ? ICON.help : '');
  const escHTML = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clock = s => { s = Math.max(0, Math.round(Number(s) || 0)); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60; return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0'); };
  const flat = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

  /* ---------- 不碰界面的小函数（tools/check_catchup.cjs 测的就是这几个） ---------- */

  /* 这次能不能用：'ok' 能；'off' 设置里关了；'nokey' 现在选的那家没填 key；'offline' 断着网。
     不是 'ok' 的时候什么都不做，点「没听懂」和以前一样 */
  function usable(s, online) {
    if (!s || s.liveCatchup === false) return 'off';
    if (!AI.textAI(s).ready) return 'nokey';
    if (online === false) return 'offline';
    return 'ok';
  }

  /* 取最近约 90 秒已经定稿的句子（now = 点「没听懂」时的录音秒数）。
     draft 是还没识别完的那半句：老师此刻正在说的往往就是没听懂的地方，带上，但会标明「可能不准」。
     断网空档的记号句换成一句说明，让 AI 知道这里缺了一段，不要拿它当老师的话。
     key 用来判断「老师有没有讲新的话」：一样就不用再问一遍。 */
  function recent(segments, now, draft) {
    const list = Array.isArray(segments) ? segments : [];
    const from = (Number(now) || 0) - WINDOW_SEC;
    const lines = [];
    let size = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      const g = list[i];
      if (!g) continue;
      const t = Number(g.t) || 0;
      if (t < from) break;
      if (g.gap) { if (!lines.length || !lines[0].gap) lines.unshift({ t, en: g.unsure ? '（这里有一段没有听出字，可能没人讲话）' : GAP_NOTE, gap: true }); continue; }
      let en = flat(g.en);
      if (!en) continue;
      if (size + en.length > MAX_CHARS) {
        if (lines.some(l => !l.gap)) break;
        en = en.slice(-MAX_CHARS);
      }
      size += en.length;
      lines.unshift({ t, en, id: g.id });
    }
    const real = lines.filter(l => !l.gap);
    const d = flat(draft).slice(-MAX_DRAFT);
    const mark = l => (l.id != null ? String(l.id) : 't' + l.t);
    return {
      lines, draft: d, empty: !real.length && !d,
      key: (real.length ? mark(real[0]) + '>' + mark(real[real.length - 1]) + '#' + real.length : '') + '|' + d,
    };
  }

  /* 这门课的术语表里，刚才这段话里真出现过的那几个（最多 8 个）：让 AI 用课件里的译法，顺便帮它认出识别错的词 */
  function pickTerms(glossary, text) {
    const out = [];
    if (!glossary || typeof glossary !== 'object') return out;
    const hay = ' ' + String(text || '').toLowerCase() + ' ';
    for (const en of Object.keys(glossary)) {
      const zh = flat(glossary[en]), term = flat(en);
      if (!term || !zh || term.length < 3) continue;
      if (hay.indexOf(term.toLowerCase()) < 0) continue;
      out.push(term + ' = ' + zh);
      if (out.length >= 8) break;
    }
    return out;
  }

  const SYSTEM = `你是坐在中国留学生旁边的助教。他正在上课，刚才这一两分钟没跟上，点了「没听懂」。他只有几秒钟看你的回答，看完要接着听课。
只根据下面给你的转写来写。转写是语音识别出来的，可能有错字，也可能断在半句。
用简体中文写，一共不超过 4 行、120 个字。每行用下面固定的开头，不要用 Markdown 符号，不要客套话：
在讲：老师刚才在讲什么（一两句大白话，说意思，不要逐句翻译）
术语：刚才出现的关键术语，写成 English（中文），最多 3 个，用「；」隔开。没有就不写这一行
要做的事：老师有没有布置作业、让看哪一页、提到考试或截止时间。没有就写「没有布置」
没听清：转写明显残缺、前后对不上、看不出在讲什么的地方，如实说哪里没听清。都清楚就不写这一行
不许编：转写里没有的内容、数字、日期、结论一律不写。实在看不出在讲什么，就直接写「在讲：这段转写不清楚，看不出在讲什么」。`;

  function prompt({ courseName, lines, draft, at, glossary }) {
    const rows = (lines || []).map(l => `[${clock(l.t)}] ${l.en}`);
    const said = rows.join('\n');
    const d = flat(draft);
    const terms = pickTerms(glossary, said + ' ' + d);
    const user = [
      courseName ? '课程：' + flat(courseName) : '',
      terms.length ? '这门课的术语（转写里的错字按它纠正，译法照它来）：' + terms.join('；') : '',
      '老师刚才说的（方括号里是录音时间）：',
      said || '（这一分半钟里没有识别完整的句子）',
      d ? '（下面是最后这半句，还没识别完，可能不准）\n' + d : '',
      `学生在 ${clock(at)} 点了「没听懂」。`,
    ].filter(Boolean).join('\n');
    return { system: SYSTEM, user };
  }

  /* 把 AI 的回答收拾成能直接放进卡片的几行纯文字：去掉 Markdown 记号和列表符号，最多 6 行、三百来字。
     cut = 写到字数上限被掐断了：末尾补一个「…」，别让半句话看起来像说完了 */
  function tidy(text, cut) {
    const s = String(text == null ? '' : text).replace(/\r/g, '').replace(/```[a-z]*/gi, '').replace(/\*\*|`/g, '');   // 不动下划线：__init__ 这类写法是课上的内容，不是加粗记号
    const lines = s.split('\n').map(l => l.replace(/^\s*(?:#{1,6}\s*|[-*•·]\s+|\d+[.)]\s+|\d+、\s*)/, '').replace(/[ \t]+/g, ' ').trim()).filter(Boolean);
    let out = lines.slice(0, MAX_LINES).join('\n');
    const over = out.length > MAX_OUT;
    if (over) out = out.slice(0, MAX_OUT);
    if ((over || cut) && out) out = out.replace(/[，、；：,;:。.\s]+$/, '') + '…';
    return out;
  }

  /* 这一下要不要新发请求：
     'new'   发；
     'join'  上一个还没回来，搭它的车（结果也记到这一次的位置上）；
     'again' 刚问过（10 秒内），或者老师还没讲新的话：把上一张卡片再亮出来，不重复花钱 */
  function decide(last, now, key) {
    if (!last) return 'new';
    if (last.status === 'wait' || last.status === 'write') return 'join';
    if (now - last.startedAt < cfg.minGapMs) return 'again';
    if (last.status === 'done' && last.key === key) return 'again';
    return 'new';
  }

  /* 报错说人话（卡片地方小，只说一句原因；后面统一接「已经记下位置…」） */
  function why(e) {
    const st = e && e.status, ai = e && e.provider === 'claude' ? 'Claude' : 'DeepSeek';
    if (e && e.out && e.partial && /DeepSeek 顶着/.test(e.message || '')) return 'Claude 写到一半没额度了，再点一次就由 DeepSeek 来写。';
    if (e && e.held) return '离 Claude 这个月的上限很近了，前面的还没写完。过一会儿再点一次。';
    if (e && (e.capped || e.out)) return 'Claude 这个月的额度用完了，下课后去「设置」填一个 DeepSeek key，以后就能自动接上。';   // 填了的早就换过去了，走不到这里
    if (st === 403 && ai === 'Claude') return '现在的网络或账号用不了 Claude，下课后去「设置」看看，或者换回 DeepSeek。';
    if (st === 401 || st === 403) return ai + ' 不认现在这个 key，下课后去「设置」检查一下。';
    if (st === 402) return ai + ' 账户余额不足，充值以后才能用。';
    if (st === 429 || st === 529) return ai + ' 这会儿太忙，过一会儿再点。';
    if (e && e.net) return '现在连不上 ' + ai + '（网络不稳）。';
    if (e && e.refusal) return 'Claude 没有回答这一段。';
    return '这次没能写出中文要点。';
  }

  /* ---------- 卡片 ---------- */
  let cur = null;   // 当前这张卡片：{ sess, recId, t, items, key, startedAt, status: wait | write | done | fallback, text, msg, open, gone, flash }
                    // open = false：收成一条细条（点一下再展开，不用重新问一次）；gone = true：细条也关掉了
  let raf = 0;
  const host = () => (typeof document !== 'undefined' ? document.getElementById('l-catchup') : null);

  /* 卡片出来 / 变高以后字幕区会变矮：正在跟着老师看最新一句的话，把字幕贴回底部（自己往回翻着看的不动） */
  function refit() {
    try {
      const caps = document.getElementById('captions');
      if (caps && caps._live && caps._live.follow) caps.scrollTop = caps.scrollHeight;
    } catch (e) {}
  }

  function paint() {
    raf = 0;
    const box = host();
    if (!box) return;
    const c = cur;
    const wrap = box.parentElement && box.parentElement.classList ? box.parentElement.classList : null;   // 给所在的栏做个记号：卡片开着时字幕区至少留几行（见 styles.css）
    if (!c || c.gone || c.sess !== box._sess) {
      if (!box.hidden || box._sig) { box.hidden = true; box._sig = ''; box.innerHTML = ''; if (wrap) wrap.remove('cu-open'); refit(); }
      return;
    }
    // 这张卡片管着的几次「没听懂」的时间（连着点、搭车的都算）：都写在标题上，每点一次都看得出记上了
    const times = [];
    for (const it of c.items) { const k = clock(it.t); if (!times.includes(k)) times.push(k); }
    const when = (times.length > 3 ? '…' : '') + times.slice(-3).join('、') || clock(c.t);
    const many = times.length > 1;
    if (!c.open) {
      // 收起：不整张拿掉，留一条细条。上课时想再看一眼，点它就展开，不用再点一次「没听懂」（那样会多记一个位置、多问一次）
      const sig = 'min|' + c.status + '|' + c.startedAt + '|' + when;
      if (box._sig !== sig) {
        box._sig = sig;
        box.className = 'catchup cu-min';
        const label = c.status === 'wait' ? '正在看老师刚才讲了什么…' : c.status === 'fallback' && !c.text ? (many ? '位置都记下了' : '位置记下了') : '中文要点';
        box.innerHTML = `<div class="cu-bar"><button type="button" class="cu-head" data-cu-open aria-expanded="false" aria-label="展开刚才的中文要点"><span class="cu-title">${help()}${escHTML(when)} ${label}</span><span class="cu-x">展开</span></button>`
          + `<button type="button" class="cu-gone" data-cu-gone aria-label="关掉这一条（下课后在回看页还能看到）" title="关掉这一条">×</button></div>`;
      }
      box.hidden = false;
      if (wrap) wrap.remove('cu-open');
      refit();
      return;
    }
    const sig = c.status + (c.thinking ? '+' : '') + '|' + c.t + '|' + c.startedAt + '|' + when;
    if (box._sig !== sig) {
      box._sig = sig;
      box.className = 'catchup cu-' + c.status;
      // 卡片出来时不再弹提示条（提示条正好会盖住卡片），所以「位置记下了」写在卡片标题里
      const title = c.status === 'fallback' && !c.text ? (many ? '位置都记下了' : '位置记下了') : (many ? '都记下了' : '记下了') + ' · 老师刚才在讲';
      const foot = c.status === 'done' ? 'AI 按刚才的转写写的，可能有错。已经存好，下课后在回看页「没听懂的地方」还能看到。'
        : c.status === 'write' ? 'AI 按刚才的转写写的，可能有错。' : '';
      box.innerHTML = `<button type="button" class="cu-head" data-cu-close aria-expanded="true" aria-label="收起这张中文要点卡片"><span class="cu-title">${help()}${escHTML(when)} ${title}</span><span class="cu-x">收起</span></button>`
        + `<div class="cu-body">${c.status === 'wait' ? '<div class="cu-wait"><span class="spin"></span><span>' + (c.thinking ? 'AI 正在想，想好了再写，会慢一些…' : '正在看老师刚才这一两分钟讲了什么…') + '</span></div>' : ''}<div class="cu-text"></div><div class="cu-msg"></div>${foot ? `<div class="cu-foot">${foot}</div>` : ''}</div>`;
      try { const body = box.querySelector('.cu-body'); if (body) body.onscroll = () => moreBelow(box); } catch (e) {}
    }
    // AI 写的字只用 textContent 放进去，不当成网页代码
    const text = box.querySelector('.cu-text'), msg = box.querySelector('.cu-msg');
    if (text && text.textContent !== c.text) text.textContent = c.text;
    if (msg && msg.textContent !== c.msg) msg.textContent = c.msg;
    box.hidden = false;
    if (wrap) wrap.add('cu-open');
    // 刚又点了一次「没听懂」而没有新发请求（卡片还是这一张）：闪一下，看得出这一下也记上了
    if (c.flash) {
      c.flash = 0;
      try { box.classList.remove('cu-flash'); void box.offsetWidth; box.classList.add('cu-flash'); } catch (e) {}
    }
    moreBelow(box);
    refit();
  }
  // 卡片里的字比卡片高（工作台右栏矮，常见）：没滚到底时把底边淡掉，看得出下面还有（iPad 上滚动条平时不显示）
  function moreBelow(box) {
    try {
      const body = box.querySelector('.cu-body');
      if (body && box.classList) box.classList.toggle('cu-more', body.scrollHeight - body.scrollTop - body.clientHeight > 6);
    } catch (e) {}
  }
  // 出字的时候一帧最多画一次；页面在后台时不画（回来时 mount / 下一次状态变化会补上）
  function paintSoon() {
    if (raf) return;
    if (typeof requestAnimationFrame !== 'function' || (typeof document !== 'undefined' && document.hidden)) { paint(); return; }
    raf = requestAnimationFrame(paint);
  }

  /* 把这段中文记到「没听懂」的记录上。
     录音还在进行：内存里那一条已经改了，让录音照常的定时保存带上它（不另外写库，不和录音抢）。
     录音已经收尾：等它最后一次存盘落地，再只把这一个字段补进库里。 */
  function persist(c, items) {
    const sess = c.sess, text = c.text;
    try { if (!sess.closed) { sess.scheduleSave(); return; } } catch (e) {}
    // 「没听懂」的记录只会往后加：用「第几次 + 几分几秒」对上库里的那一条（同一秒里点了两次也不会记错）
    const all = (sess.record && sess.record.confused) || [];
    const marks = items.map(it => ({ i: all.indexOf(it), t: it.t })).filter(m => m.i >= 0);
    const done = [];
    Promise.resolve(sess.finalWrite).catch(() => {}).then(() => DB.patch('sessions', c.recId, rec => {
      done.length = 0;
      for (const m of marks) { const x = (rec.confused || [])[m.i]; if (x && x.t === m.t && !x.catchup) { x.catchup = text; done.push(m); } }
      if (!done.length) return false;
    })).then(saved => { if (saved && done.length) showInReview(c.recId, done, text); }).catch(() => {});
  }
  /* 点完「没听懂」马上就停了录音：回答到的时候人已经在回看页了。那一页是按库里当时的样子画的，
     这里把刚补进库的这段中文直接添到「没听懂的地方」对应那一行里（只添字，不重画整页，不打断正在做的事） */
  function showInReview(recId, marks, text) {
    try {
      if (typeof location === 'undefined' || location.hash !== '#session-' + recId) return;
      for (const m of marks) {
        const row = document.querySelector('.confused-box [data-cf="' + m.i + '"]');
        if (!row || row.querySelector('.cf-quick')) continue;
        const div = document.createElement('div'), b = document.createElement('b');
        div.className = 'cf-quick'; b.textContent = '课上看到的中文要点';
        div.appendChild(b); div.appendChild(document.createTextNode(text));
        row.insertBefore(div, row.querySelector('.cf-ex'));
      }
    } catch (e) {}
  }

  function run(c, pick) {
    const sess = c.sess;
    const ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    let over = false, cut = false, timer = null;
    // 等太久：停下，卡片退回「已经记下位置」。已经写出来的半截留在卡片上给你看，但不存（没写完的东西不当成结果）
    const giveUp = () => {
      if (over) return;
      over = true;
      try { ctl && ctl.abort(); } catch (e) {}
      c.status = 'fallback';
      c.msg = (c.thinking ? (c.text ? '时间到了，只写到这里。' : `AI 想了 ${Math.round(cfg.totalMs / 1000)} 秒还没写出来。想快一点，下课后去「设置」把 Claude「快的」那一档换回 Haiku 5.5。`)
        : c.text ? '网络太慢，只写到这里。' : `等了 ${Math.round(cfg.firstMs / 1000)} 秒还没有结果（网络可能有点慢）。`) + LATER;
      paint();
    };
    timer = setTimeout(giveUp, cfg.firstMs);
    const toTotal = () => { clearTimeout(timer); timer = setTimeout(giveUp, Math.max(1000, cfg.totalMs - (Date.now() - c.startedAt))); };
    const mat = { courseName: sess.course && sess.course.name, lines: pick.lines, draft: pick.draft, at: c.t, glossary: sess.glossary };
    const { system, user } = prompt(mat);
    let job;
    try { job = Promise.resolve(AI.write('catchup', mat, {
      system, user, thinking: false, maxTokens: cfg.maxTokens, purpose: 'catchup', signal: ctl ? ctl.signal : undefined,
      onFinish: r => { cut = r === 'length'; },
      // 「快的」那一档换成了会先想再写的模型：连接有动静、只是还没出字，不能算网络慢，多等到 totalMs（默认的 Haiku 5.5 不想，走不到这里）
      onThinking: () => { if (over || c.thinking || c.status !== 'wait') return; c.thinking = true; toTotal(); paint(); },
      // Claude 没额度，换 DeepSeek 从头写：等第一个字的时间也重新算
      onSwitch: () => { if (over) return; c.thinking = false; clearTimeout(timer); timer = setTimeout(giveUp, cfg.firstMs); paint(); },
      onText: t => {
        if (over) return;
        const shown = tidy(t);
        if (!shown) return;
        if (c.status === 'wait') {
          c.status = 'write';
          toTotal();
        }
        c.text = shown;
        paintSoon();
      },
    })); } catch (e) { job = Promise.reject(e); }
    job.then(text => {
      if (over) return;
      const out = tidy(text, cut);
      if (!out) throw new Error('empty');
      over = true;
      c.text = out; c.status = 'done'; c.msg = '';
      for (const it of c.items) it.catchup = out;
      persist(c, c.items);
      paint();
    }).catch(e => {
      if (over) return;
      over = true;
      c.status = 'fallback';
      c.msg = (c.text ? '写到一半断了。' : why(e)) + LATER;
      paint();
    }).then(() => { clearTimeout(timer); });
  }

  /* 点完「没听懂」、位置已经记下以后调用（sess = 正在录的那一段，t = confused() 返回的秒数）。
     返回 true = 字幕下面出了卡片（调用方不用再弹提示条，免得盖住卡片）；false = 这次不出（没开、没 key、断网、页面上没有放卡片的地方），调用方照旧提示 */
  function after(sess, t) {
    const list = sess && sess.record && sess.record.confused;
    const item = list && list[list.length - 1];
    if (!item || item.t !== t) return false;
    if (usable(Settings.load(), typeof navigator !== 'undefined' ? navigator.onLine : true) !== 'ok') return false;
    const box = host();
    if (!box) return false;
    box._sess = sess;
    const now = Date.now();
    const last = cur && cur.sess === sess ? cur : null;
    const pick = recent(sess.segments, t, sess.draftEn);
    if (decide(last, now, pick.key) !== 'new') {
      last.items.push(item); last.open = true; last.gone = false; last.flash = now;
      if (last.status === 'done') { item.catchup = last.text; persist(last, [item]); }
      paint();
      return true;
    }
    const c = cur = { sess, recId: sess.record.id, t, items: [item], key: pick.key, startedAt: now, status: 'wait', text: '', msg: '', open: true };
    if (pick.empty) {
      c.status = 'fallback';
      c.msg = '刚才这一两分钟还没有转写出文字，没法总结。' + LATER;
      paint();
      return true;
    }
    paint();
    run(c, pick);
    return true;
  }

  /* 录音页 / 工作台画好以后调用：接上「收起」，并把还开着的卡片放回去（中途切到别的页面再回来时用） */
  function mount(sess) {
    const box = host();
    if (!box) return;
    box._sess = sess;
    box.onclick = e => {
      const hit = sel => (e.target && e.target.closest ? e.target.closest(sel) : null);
      if (!cur) return;
      if (hit('[data-cu-close]')) { cur.open = false; paint(); }
      else if (hit('[data-cu-open]')) { cur.open = true; paint(); }
      else if (hit('[data-cu-gone]')) { cur.gone = true; paint(); }
    };
    paint();
  }

  return { after, mount, usable, recent, pickTerms, prompt, tidy, decide, why, cfg, WINDOW_SEC, LATER, SYSTEM, state: () => cur };
})();
