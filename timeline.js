/* ======================================================================
   时间轴小工具：认出文字里的「12:30」这类录音时间、换成可以点的按钮，
   以及按时间找句子 / 找章节。纯函数为主，不依赖别的文件。
   注意：不用正则 lookbehind（老 iPadOS 会让整个脚本解析失败），前后字符都是手动检查的。
   ====================================================================== */
const Timeline = (() => {
  const TIME = /(\d{1,3}):(\d{2})(?::(\d{2}))?/g;
  const OPEN = '[【(（［〔';                     // 左括号：紧跟在后面的时间算数
  const STOP = /[。．.？?！!\n\r]/;             // 「录音」和时间之间不能隔着这些
  const JOIN = /^[\s、，,~～\-–—和及至到]+$/;   // 一串时间之间允许的连接符
  const isDigit = c => c >= '0' && c <= '9';

  // 三段数字 → 秒；分 / 秒超过 59 的不是时间
  function secsOf(a, b, c) {
    a = Number(a); b = Number(b);
    if (c == null) return b < 60 ? a * 60 + b : null;
    c = Number(c);
    return b < 60 && c < 60 ? a * 3600 + b * 60 + c : null;
  }

  function parse(x) {
    if (typeof x === 'number') return Number.isFinite(x) && x >= 0 ? Math.round(x) : null;
    if (typeof x !== 'string') return null;
    const s = x.trim().replace(/^[\[【(（［〔]\s*/, '').replace(/\s*[\]】)）］〕]$/, '').replace(/：/g, ':').trim();
    if (!s) return null;
    if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s));
    const m = /^(\d{1,3}):(\d{2})(?::(\d{2}))?$/.exec(s);
    return m ? secsOf(m[1], m[2], m[3]) : null;
  }

  function fmt(sec) {
    let s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
    return (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(x).padStart(2, '0');
  }

  // 二分：最后一个 list[i].t <= t 的下标
  function lastAtOrBefore(list, t) {
    if (!Array.isArray(list) || !list.length || typeof t !== 'number' || !Number.isFinite(t)) return -1;
    let lo = 0, hi = list.length - 1, at = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if ((Number(list[mid] && list[mid].t) || 0) <= t) { at = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return at;
  }
  const indexAt = (segs, t) => lastAtOrBefore(segs, t);
  const chapterAt = (chapters, t) => lastAtOrBefore(chapters, t);

  function snap(segs, t, slack = 90) {
    if (!Array.isArray(segs) || !segs.length || typeof t !== 'number' || !Number.isFinite(t) || t < 0) return null;
    const tOf = i => Number(segs[i] && segs[i].t) || 0;
    if (t > tOf(segs.length - 1) + slack) return null;
    const i = lastAtOrBefore(segs, t);
    if (i < 0) return tOf(0);
    if (i === segs.length - 1) return tOf(i);
    return t - tOf(i) <= tOf(i + 1) - t ? tOf(i) : tOf(i + 1);
  }

  /* loose 模式的兜底规则会把回答里所有孤立的 mm:ss 都当成录音时间；但「周五 17:00 前交」「5:00 pm」「Deadline: 23:59」
     这种是钟点，「比例 1:20」是比例，点了跳到录音第 17 分钟反而误导。看时间前后几个字，像钟点 / 比例的不算。
     （用截取子串再匹配的写法，不用正则 lookbehind。） */
  const CLOCK_AFTER = /^\s*(?:[ap]\.?\s?m\.?(?![a-z])|点|前交|前提交|之前|以前|截止|开始上课|上课|下课)/i;
  const CLOCK_BEFORE_ZH = /周[一二三四五六日天末]|星期|礼拜|上午|下午|早上|晚上|中午|凌晨|今天|明天|后天|截止|\d\s*[月日号]|比例|比率|之比/;   // 月 / 日 / 号前面要有数字：「现金日记账 12:30」不能被「日」字误伤
  const CLOCK_BEFORE_EN = /(?:deadline|due|ratio|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\b(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun))\b(?:\s+(?:of|is|at|by|on|was))?[^a-z]{0,6}$/i;
  function clocky(text, start, end) {
    if (CLOCK_AFTER.test(text.slice(end, end + 10))) return true;
    if (CLOCK_BEFORE_ZH.test(text.slice(Math.max(0, start - 8), start))) return true;
    return CLOCK_BEFORE_EN.test(text.slice(Math.max(0, start - 20), start));
  }

  /* 找出一段文字里所有算数的时间：[{ start, end, t, label }] */
  function find(text, { max, loose } = {}) {
    const out = [];
    const limit = typeof max === 'number' && Number.isFinite(max) ? max + 30 : Infinity;
    let lastEnd = -1;   // 上一个认出来的时间结束在哪（规则 ③ 用）
    TIME.lastIndex = 0;
    let m;
    while ((m = TIME.exec(text))) {
      const start = m.index, end = start + m[0].length;
      const before = start ? text[start - 1] : '', after = text[end] || '';
      // 前面紧挨数字 / 冒号 / 小数点，后面紧挨数字 / 冒号：是比例、小数或更长的一串数字，不是时间
      if (isDigit(before) || before === ':' || before === '.' || isDigit(after) || after === ':') {
        // 贪心匹配可能吃掉了本该属于后面的数字，退回去从下一个字符重新找
        TIME.lastIndex = start + 1; continue;
      }
      const t = secsOf(m[1], m[2], m[3]);
      if (t == null || t > limit) continue;
      let ok = false;
      {
        const head = text.slice(Math.max(0, start - 14), start);
        // ② 紧跟在左括号后面
        const tight = head.replace(/\s+$/, '');
        if (tight && OPEN.includes(tight[tight.length - 1])) ok = true;
        // ③ 紧接在上一个时间后面，只隔着顿号、逗号、波浪线、横线、和 / 及 / 至 / 到
        if (!ok && lastEnd >= 0) { const mid = text.slice(lastEnd, start); if (mid && JOIN.test(mid)) ok = true; }
        // ① 「录音」之后 12 个字以内，中间没有句号问号叹号换行
        if (!ok) {
          const k = head.lastIndexOf('录音');
          if (k >= 0) { const mid = head.slice(k + 2); if (mid.length <= 12 && !STOP.test(mid)) ok = true; }
        }
      }
      // ④ loose：其余孤立的时间也认，但像钟点 / 比例的不算（紧接在一个认出的时间后面的「12:30 之前」这类已由上面三条放行）
      if (!ok && loose && !clocky(text, start, end)) ok = true;
      if (!ok) continue;
      out.push({ start, end, t, label: m[0] });
      lastEnd = end;
    }
    return out;
  }

  function split(text, opts) {
    text = text == null ? '' : String(text);
    if (!text) return [];
    const parts = [];
    let pos = 0;
    for (const hit of find(text, opts || {})) {
      if (hit.start > pos) parts.push({ text: text.slice(pos, hit.start) });
      parts.push({ t: hit.t, label: hit.label });
      pos = hit.end;
    }
    if (pos < text.length) parts.push({ text: text.slice(pos) });
    return parts;
  }

  const SKIP = { CODE: 1, PRE: 1, A: 1, BUTTON: 1, SCRIPT: 1, STYLE: 1, TEXTAREA: 1 };
  const CLOSE = { '[': ']', '【': '】', '(': ')', '（': '）', '［': '］', '〔': '〕' };
  // 时间自己被一对括号包着（[12:30]、【12:30】、(12:30)）：换成按钮以后把这对括号去掉，不然按钮两边各剩半个括号，换行时还会拆开。
  // 括号里只多了「录音」「第 2 段录音」这几个字的（（录音 12:30）、（录音 12:30、15:02））：整个括号换成按钮，不然会剩下「（录音 [12:30] ）」。
  // 括号里还有别的字（「(12:30 左右)」），或者里面有一个时间没变成按钮的，不动。
  const REC = /([\[【(（［〔])\s*(?:第\s*\d{1,2}\s*段\s*)?录音\s*(?:第\s*\d{1,2}\s*段)?\s*[:：·,，]?\s*$/;
  function dropBrackets(parts) {
    for (let k = 1; k < parts.length - 1; k++) {
      const open = parts[k].t != null && parts[k - 1].t == null ? REC.exec(parts[k - 1].text) : null;
      if (!open) continue;
      let e = k;
      while (e + 2 < parts.length && parts[e + 1].t == null && parts[e + 2].t != null && /^\s*[、,，;；和及~～–—-]\s*(?:录音\s*)?$/.test(parts[e + 1].text)) e += 2;
      const end = parts[e + 1], rest = end && end.t == null ? end.text.replace(/^\s+/, '') : '';
      if (!rest || rest[0] !== CLOSE[open[1]]) continue;
      parts[k - 1].text = parts[k - 1].text.slice(0, open.index);
      end.text = rest.slice(1);
      for (let j = k + 1; j < e; j += 2) parts[j].text = ' ';
      k = e;
    }
    for (let k = 1; k < parts.length - 1; k++) {
      const a = parts[k - 1], b = parts[k + 1];
      if (parts[k].t == null || a.t != null || b.t != null) continue;
      const open = /([\[【(（［〔])\s*$/.exec(a.text);
      if (!open) continue;
      const rest = b.text.replace(/^\s+/, '');
      if (rest[0] !== CLOSE[open[1]]) continue;
      a.text = a.text.slice(0, open.index);
      b.text = rest.slice(1);
    }
    return parts;
  }
  /* opts.ok(秒)：问 AI 的新回答传，时间要正好是某一句的开头才变成按钮，对不上的留成普通文字 */
  function linkify(root, opts) {
    if (!root || !root.childNodes) return 0;
    const doc = root.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc) return 0;
    // 先收集再改：边走边改会把刚插进去的按钮也走一遍
    const nodes = [];
    (function walk(el) {
      for (const n of Array.from(el.childNodes || [])) {
        if (n.nodeType === 3) { if (/\d:\d\d/.test(n.nodeValue || '')) nodes.push(n); }
        else if (n.nodeType === 1) {
          if (SKIP[String(n.tagName || '').toUpperCase()]) continue;
          if (n.classList && n.classList.contains('tref')) continue;
          walk(n);
        }
      }
    })(root);
    let count = 0;
    for (const node of nodes) {
      const parts = split(node.nodeValue, opts || {}).map(p => (p.t != null && opts && opts.ok && !opts.ok(p.t) ? { text: p.label } : p));
      if (!parts.some(p => p.t != null)) continue;
      const parent = node.parentNode; if (!parent) continue;
      for (const p of dropBrackets(parts)) {
        if (p.t == null) { if (p.text) parent.insertBefore(doc.createTextNode(p.text), node); continue; }
        const b = doc.createElement('button');
        b.setAttribute('type', 'button');
        b.className = 'tref';
        b.setAttribute('data-t', String(p.t));
        b.textContent = p.label;
        parent.insertBefore(b, node);
        count++;
      }
      parent.removeChild(node);
    }
    return count;
  }

  /* 一段录音的每一行，给「复制全文」、资料包和 AI 用：句子，加上收不到声音的那几段（record.micLost，按时间插进去，写法和「没有听出字」一样）。
     不写的话，看的人和 AI 都会以为那几十秒没讲东西。没有这种时段就是原来的 segments */
  function rows(s) {
    const segs = (s && s.segments) || [], lost = (s && Array.isArray(s.micLost) ? s.micLost : []).filter(m => m && Number(m.secs) > 0);
    if (!lost.length) return segs;
    const add = lost.map(m => {
      const n = Number(m.secs), zh = n < 90 ? Math.round(n) + ' 秒' : Math.round(n / 60) + ' 分钟', en = n < 90 ? Math.round(n) + ' seconds' : Math.round(n / 60) + ' minutes';
      return { t: Number(m.t) || 0, gap: true, lost: true, status: 'done', en: `[No sound was received for about ${en} here, so nothing was recorded.]`, zh: `（这里约 ${zh}没收到声音，没有录到）` };
    }).sort((a, b) => a.t - b.t), out = [];
    for (const g of segs) { while (add.length && add[0].t <= (Number(g.t) || 0)) out.push(add.shift()); out.push(g); }
    return out.concat(add);
  }

  return { parse, fmt, indexAt, snap, chapterAt, split, linkify, rows };
})();
