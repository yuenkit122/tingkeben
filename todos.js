/* ======================================================================
   老师交代的事 → 待办和截止日期总表
   课后速览里的「老师交代的事」（录音记录的 brief.todos）是 AI 整理的原文，这里一个字都不改。
   学生自己的勾选、确认过的截止日期、改过的文字，另存在录音记录的可选字段 todoEdits 里：
     todoEdits = { [键]: { done, doneAt, due: '2026-12-25', text, hidden, inDue, at, src: { kind, t, text } } }
   键 = 这条的时间 + 文字开头。「重新整理 / 更新速览」以后键对得上的照旧；对不上、但学生动过的
   （勾过、定过日期、改过字）也留着，不会跟着旧速览一起没了。
   截止日期只有学生自己点了确认才算数（due）；inDue = 放进首页的「即将截止」。
   录音记录本来就走云同步，所以 iPad 上勾掉，Mac 上也跟着变。老录音没有这个字段，照常显示。
   这个文件排在 brief.js 后面加载：DB / State / modal / toast / esc / download 都只在函数被调用时才用。
   ====================================================================== */
const Todos = (() => {
  const KINDS = ['作业', '考试', '截止', '通知'];
  const DAY = 86400e3;
  const GRACE_DAYS = 3;   // 过了截止日还没勾掉的，在首页再留 3 天（标「已过 N 天」），免得悄悄消失

  /* ---------- 小工具 ---------- */
  const html0 = x => String(x == null ? '' : x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const E = x => (typeof esc === 'function' ? esc(x) : html0(x));
  const one = x => (typeof x === 'string' || typeof x === 'number' ? String(x) : '').replace(/\s+/g, ' ').trim();
  const list = x => (Array.isArray(x) ? x : []);
  const isObj = x => !!x && typeof x === 'object' && !Array.isArray(x);
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  const p2 = n => String(n).padStart(2, '0');
  const nfkc = s => { try { return s.normalize('NFKC'); } catch (e) { return s; } };
  const isDigit = c => c != null && c >= '0' && c <= '9';
  const PUNCT = /[\s!-\/:-@\[-`{-~，。！？；：、（）【】《》「」『』“”‘’…—–·]/g;
  // 比较用：全角半角、大小写、空格和标点都不算数
  const norm = x => nfkc(one(x)).toLowerCase().replace(PUNCT, '');
  const fmtT = sec => { sec = Math.max(0, Math.round(Number(sec) || 0)); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), x = sec % 60; return (h ? h + ':' + p2(m) : m) + ':' + p2(x); };
  const timeOf = t => { const n = Number(t); return t != null && t !== '' && Number.isFinite(n) && n >= 0 ? n : null; };

  /* ---------- 日期（只到「哪一天」，按本机时区） ---------- */
  function validDay(day) {
    const m = typeof day === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
    if (!m) return false;
    const y = +m[1], mo = +m[2], d = +m[3];
    if (y < 2000 || y > 2100) return false;
    const x = new Date(y, mo - 1, d);
    return x.getFullYear() === y && x.getMonth() === mo - 1 && x.getDate() === d;
  }
  const parts = day => day.split('-').map(Number);
  const dayOf = ms => { const d = new Date(Number(ms)); return isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
  const dayStart = day => { const [y, m, d] = parts(day); return new Date(y, m - 1, d).getTime(); };
  const dayEnd = day => { const [y, m, d] = parts(day); return new Date(y, m - 1, d, 23, 59, 59, 999).getTime(); };
  // 离截止还有几天（按日历上的天数算；今天 = 0，过了是负数）
  const daysLeft = (day, now) => Math.round((dayStart(day) - dayStart(dayOf(now))) / DAY);
  function leftText(day, now) {
    const n = daysLeft(day, now);
    return n < 0 ? `已过 ${-n} 天` : n === 0 ? '今天截止' : n === 1 ? '明天截止' : `还剩 ${n} 天`;
  }
  function dayLabel(day, now) {
    if (!validDay(day)) return '';
    const [y, m, d] = parts(day);
    const sameYear = now == null || new Date(Number(now)).getFullYear() === y;
    return `${sameYear ? '' : y + ' 年 '}${m} 月 ${d} 日 周${'日一二三四五六'[new Date(y, m - 1, d).getDay()]}`;
  }

  /* ---------- 从一句话里认日期：只认写明了的（12 月 25 日、Dec 25、2026-12-25）----------
     「下周五」「next Friday」「明天」这类相对说法一律不推——推错了比不填更害人，留空让学生自己填。
     没写年份的：按上课那天往后找最近的一个（12 月的课上说「1 月 8 日」是明年 1 月）。 */
  const MON = 'jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?';
  const MONTH_NO = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  function yearFor(m, d, base) {
    let b = new Date(Number(base));
    if (base == null || isNaN(b.getTime())) b = new Date();
    let y = b.getFullYear();
    if (b.getTime() - new Date(y, m - 1, d).getTime() > 60 * DAY) y++;
    return y;
  }
  function datesIn(text, base) {
    const s = nfkc(one(text));
    const hits = [];
    const okYear = y => (y && +y >= 2000 && +y <= 2100 ? +y : 0);
    const add = (i, len, y, m, d) => {
      m = Number(m); d = Number(d);
      if (!(m >= 1 && m <= 12 && d >= 1 && d <= 31)) return;
      const day = `${y || yearFor(m, d, base)}-${p2(m)}-${p2(d)}`;
      if (!validDay(day)) return;
      if (hits.some(h => i < h.i + h.len && h.i < i + len)) return;   // 和前面认出来的是同一处
      hits.push({ i, len, day });
    };
    const each = (re, fn) => { let m; re.lastIndex = 0; while ((m = re.exec(s))) { if (!m[0]) { re.lastIndex++; continue; } fn(m, m.index, m[0].length); } };
    // 数字开头 / 结尾的写法：前后还连着数字、或者前面是冒号（12:30 Dec…）的不算
    const loose = (i, len) => isDigit(s[i - 1]) || s[i - 1] === ':' || isDigit(s[i + len]);
    each(/(\d{4})\s*[-\/.年]\s*(\d{1,2})\s*[-\/.月]\s*(\d{1,2})/g, (m, i, len) => { if (!loose(i, len) && okYear(m[1])) add(i, len, +m[1], m[2], m[3]); });
    // 「3 月 15 分钟的展示」「3 月 2 次小测」：后面没写日 / 号、紧跟着的是量词，那个数字不是几号
    const QUANT = /^\s*(?:分钟|分|个|次|页|章|节|题|道|篇|周|天|小时|份|人|组|%)/;
    // 量词那个字开头、其实是另一个词的不算量词，日期照认：「12 月 25 周五交」（星期几）、「12 月 25 个人作业截止」「12 月 25 分组名单要交」……
    // 「周一次」「周一节课」「周天天」里的「周」还是量词（每 2 周一次），不当星期几。只列常见的；没列到的宁可不认（留空让学生自己填）
    const NOT_QUANT = /^\s*(?:周[二三四五六日末内]|周一(?![次节回堂])|周天(?!天)|个人|分组|分班|分析|节日|节前|节后|题目|组长|组员|章节|次日|页码|篇幅|人工|天气)/;
    const dayWord = m => /[日号]\s*$/.test(m[0]);
    const notDay = (m, i, len) => { if (dayWord(m)) return false; const t = s.slice(i + len); return QUANT.test(t) && !NOT_QUANT.test(t); };
    // 写了「日 / 号」的，后面紧跟着数字也照认：那是钟点（12月25日23:59前提交），不是没写完的日子
    each(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]?/g, (m, i, len) => {
      const bad = dayWord(m) ? isDigit(s[i - 1]) || s[i - 1] === ':' : loose(i, len);
      if (!bad && !notDay(m, i, len)) add(i, len, 0, m[1], m[2]);
    });
    // 25/12/2026、12/25/2026：只有分得清哪个是月份时才认（两个都不超过 12 的不猜）
    each(/(\d{1,2})\s*[\/.]\s*(\d{1,2})\s*[\/.]\s*(\d{4})/g, (m, i, len) => {
      const a = +m[1], b = +m[2];
      if (loose(i, len) || !okYear(m[3])) return;
      if (a > 12 && b <= 12) add(i, len, +m[3], b, a);
      else if (b > 12 && a <= 12) add(i, len, +m[3], a, b);
    });
    // 英文月份大小写都认（sept 30、Sept 30 一样）。只有 may 和 march 例外，要首字母大写才认：
    // 小写的 may 多半是「可以」、march 多半是动词，认错了比不认更害人
    const month = w => { const k = w.slice(0, 3).toLowerCase(); return (k === 'may' || k === 'mar') && !/^[A-Z]/.test(w) ? 0 : MONTH_NO[k] || 0; };
    each(new RegExp('\\b(' + MON + ')\\b\\.?\\s*(\\d{1,2})(?:st|nd|rd|th)?\\b(?:\\s*,?\\s*(\\d{4})\\b)?', 'gi'), (m, i, len) => {
      const mo = month(m[1]);
      // 「8 Jan 17:00」「25 December 23.59」：月份后面那个数字紧跟着 :00 / .59，是钟点不是几号（日子写在月份前面，归下面那条规则认）。
      // 不拦的话会把 17:00 认成 1 月 17 日——预填的日子比真的截止晚，照着点确认就错过了
      if (!m[3] && /^(?::\d|\.\d\d(?!\d))/.test(s.slice(i + len))) return;
      if (mo) add(i, len, okYear(m[3]), mo, m[2]);
    });
    each(new RegExp('\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(' + MON + ')\\b\\.?(?:\\s*,?\\s*(\\d{4})\\b)?', 'gi'), (m, i, len) => {
      const mo = month(m[2]);
      if (mo && !isDigit(s[i - 1]) && s[i - 1] !== ':') add(i, len, okYear(m[3]), mo, m[1]);
    });
    hits.sort((a, b) => a.i - b.i);
    return { s, hits };
  }
  // 在不在括号里（速览会把按上课日期推出来的日期写在括号里：next Friday（12 月 25 日））
  function inParen(s, i) {
    let depth = 0;
    for (let k = 0; k < i; k++) { if (s[k] === '(') depth++; else if (s[k] === ')' && depth) depth--; }
    return depth > 0;
  }
  function guessDate(text, base) {
    const { s, hits } = datesIn(text, base);
    if (!hits.length) return null;
    const pick = hits.find(h => inParen(s, h.i)) || hits[0];
    // 「10 月 1 日至 7 日」这种一段日子：只认得出头一天，也按「不止一个日期」提醒
    const range = /^\s*(?:至|到|-|~|—|–)\s*\d/.test(s.slice(pick.i + pick.len));
    return { day: pick.day, many: range || new Set(hits.map(h => h.day)).size > 1, paren: inParen(s, pick.i) };
  }

  /* ---------- 稳定的键：时间 + 文字开头 ---------- */
  function keyOf(d) {
    const t = timeOf(d && d.t);
    return (t == null ? 'x' : Math.round(t)) + '|' + norm(d && d.text).slice(0, 16);
  }
  // 同一段录音里撞了键（同一句话、开头一样）的，按出现的先后加 #2、#3
  function keysOf(todos) {
    const seen = new Map();
    return list(todos).map(d => { const k = keyOf(d), n = (seen.get(k) || 0) + 1; seen.set(k, n); return n > 1 ? k + '#' + n : k; });
  }
  const srcOf = d => { const o = { kind: KINDS.includes(one(d && d.kind)) ? one(d.kind) : '通知', text: one(d && d.text).slice(0, 200) }; const t = timeOf(d && d.t); if (t != null) o.t = t; return o; };

  /* ---------- todoEdits 里的一条：只留认识的、合法的 ---------- */
  function cleanEdit(e) {
    if (!isObj(e)) return null;
    const o = {};
    if (e.done === true) { o.done = true; if (Number(e.doneAt) > 0) o.doneAt = Number(e.doneAt); }
    if (validDay(e.due)) o.due = e.due;
    const text = one(e.text).slice(0, 200);
    if (text) o.text = text;
    if (e.hidden === true) o.hidden = true;
    if (e.inDue === true && o.due) o.inDue = true;
    if (!Object.keys(o).length) return null;   // 什么都没动过：这一条不用存
    if (Number(e.at) > 0) o.at = Number(e.at);
    if (isObj(e.src) && one(e.src.text)) o.src = srcOf(e.src);
    return o;
  }
  function editsOf(s) {
    const out = {}, raw = s && s.todoEdits;
    if (!isObj(raw)) return out;
    for (const k of Object.keys(raw)) { const e = cleanEdit(raw[k]); if (e) out[k] = e; }
    return out;
  }
  /* 改一条，返回新的 todoEdits（不动传进来的那份）。别的键原样带着；这一条里不认识的字段（以后的版本加的）也留着。
     patch 里出现的才改：{ done, due（'' = 清掉日期）, text（'' 或和原文一样 = 改回原文）, hidden, inDue } */
  const KNOWN = ['done', 'doneAt', 'due', 'text', 'hidden', 'inDue', 'at', 'src'];
  function edit(edits, key, patch, src, now) {
    const all = Object.assign({}, isObj(edits) ? edits : {});
    const raw = isObj(all[key]) ? all[key] : {};
    const cur = Object.assign({}, raw);
    patch = patch || {};
    const orig = one(src && src.text) || one(isObj(raw.src) && raw.src.text);
    if (has(patch, 'done')) { if (patch.done) { cur.done = true; cur.doneAt = Number(now) || 0; } else { delete cur.done; delete cur.doneAt; } }
    if (has(patch, 'due')) { if (validDay(patch.due)) cur.due = patch.due; else { delete cur.due; delete cur.inDue; } }
    if (has(patch, 'text')) { const t = one(patch.text).slice(0, 200); if (t && t !== orig) cur.text = t; else delete cur.text; }
    if (has(patch, 'hidden')) { if (patch.hidden) cur.hidden = true; else delete cur.hidden; }
    if (has(patch, 'inDue')) { if (patch.inDue) cur.inDue = true; else delete cur.inDue; }
    cur.at = Number(now) || 0;
    if (src && one(src.text)) cur.src = srcOf(src);   // 记下 AI 原文的样子：以后速览重写了，靠它认回来
    return put(all, key, cur);
  }
  // 把一条整个换成 entry（撤回时用：换回改之前的样子；null = 删掉这一条）
  function put(edits, key, entry) {
    const all = Object.assign({}, isObj(edits) ? edits : {});
    const e = cleanEdit(entry);
    if (!e) { delete all[key]; return all; }
    const extra = {};
    if (isObj(entry)) for (const k of Object.keys(entry)) if (!KNOWN.includes(k)) extra[k] = entry[k];
    all[key] = Object.assign(extra, e);
    return all;
  }

  /* ---------- 速览重写以后，把以前的勾选认回来 ---------- */
  function dice(a, b) {
    if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
    const grams = s => { const m = new Map(); for (let i = 0; i < s.length - 1; i++) { const g = s.slice(i, i + 2); m.set(g, (m.get(g) || 0) + 1); } return m; };
    const A = grams(a), B = grams(b);
    let hit = 0;
    for (const [g, n] of A) hit += Math.min(n, B.get(g) || 0);
    return 2 * hit / (a.length - 1 + b.length - 1);
  }
  /* 一句话里的「编号」：数字（Tutorial 5、第 3 章、1-3 题）、写成汉字的第几 / 几章几题、单独一个大写字母（part A、Plan B）。
     「Tutorial 5」和「Tutorial 6」别的字全一样，却是两件事：只看文字像不像会认错，所以单拿出来比。 */
  const CN_DIGIT = '零一二三四五六七八九';
  function cnInt(w) {
    const v = c => CN_DIGIT.indexOf(c === '两' ? '二' : c);
    const i = w.indexOf('十');
    if (i < 0) return Number(Array.from(w).map(v).join(''));
    return (i === 0 ? 1 : v(w[i - 1])) * 10 + (i === w.length - 1 ? 0 : v(w[i + 1]));
  }
  function marks(text) {
    const s = nfkc(one(text)), out = new Set();
    let m;
    const num = /\d+(?:\.\d+)?/g;
    while ((m = num.exec(s))) out.add(String(Number(m[0])));
    // 汉字数字只在「第三章」「三月五日」「前三道题」这类地方算；「一下」「统一」「做一份」里的不算
    const cn = /[零一二两三四五六七八九十]{1,3}/g;
    while ((m = cn.exec(s))) {
      const prev = s[m.index - 1] || '', next = s[m.index + m[0].length] || '';
      const ordinal = prev === '第', dateish = '月日号'.includes(next) && next !== '';
      if (!ordinal && !dateish && !('章节题页次份篇课讲道条项'.includes(next) && next !== '' && m[0] !== '一')) continue;
      const n = cnInt(m[0]);
      if (Number.isFinite(n) && n >= 0) out.add(String(n));
    }
    const isLetter = c => !!c && /[A-Za-z]/.test(c);
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c >= 'A' && c <= 'Z' && c !== 'I' && !isLetter(s[i - 1]) && !isLetter(s[i + 1])) out.add('L' + c);
    }
    return out;
  }
  // 两边各有一个对方没有的编号 → 不是同一件事。只是一边多写了几个（比如补上了推算的日期）不算
  function clash(a, b) {
    const A = marks(a), B = marks(b);
    let onlyA = false, onlyB = false;
    for (const x of A) if (!B.has(x)) { onlyA = true; break; }
    for (const x of B) if (!A.has(x)) { onlyB = true; break; }
    return onlyA && onlyB;
  }
  const NEAR = 120;   // 换了说法的同一件事，指到的那句话一般就在原来那句前后；隔得更远的只认一字不差的
  // 两条是不是同一件事：0 = 不是；越大越像
  function like(a, b) {
    const na = norm(a.text), nb = norm(b.text);
    if (!na || !nb) return 0;
    if (na === nb) return 4;
    if (clash(a.text, b.text)) return 0;
    const d = dice(na, nb);
    if (a.t != null && b.t != null) {
      if (Math.round(a.t) === Math.round(b.t)) return d >= 0.45 ? 2 + d : 0;   // 还是那一句话，写法变了
      if (Math.abs(a.t - b.t) > NEAR) return 0;
    }
    return d >= 0.7 ? 1 + d : 0;
  }
  /* 这段录音的「老师交代的事」：速览原文 + 学生的改动，合成一张表。
     每条：{ key, kind, t, text（改过就是改过的）, orig（AI 原文）, edited, done, doneAt, due, inDue, hidden, orphan, src }
     orphan = 现在的速览里已经没有这一条了，但学生动过它，所以留着。 */
  function of(s) {
    const b = s && isObj(s.brief) ? s.brief : null;
    const raw = list(b && b.todos).filter(d => isObj(d) && one(d.text));
    const edits = editsOf(s), used = new Set(), ks = keysOf(raw);
    const baseOf = k => k.replace(/#\d+$/, '');
    // 撞键的那一组（k、k#2…）：#2 只是「第几个出现」，速览重写后先后一变就不是原来那条了，所以这一组不按键认，按下面的文字来认
    const crowd = new Map();
    for (const k of ks) crowd.set(baseOf(k), (crowd.get(baseOf(k)) || 0) + 1);
    for (const k of Object.keys(edits)) if (k !== baseOf(k)) crowd.set(baseOf(k), 2);
    const items = raw.map((d, i) => ({ key: ks[i], src: srcOf(d), e: null, loose: crowd.get(baseOf(ks[i])) > 1 }));
    const take = (it, k) => { it.key = k; it.e = edits[k]; used.add(k); };
    // 1) 键对得上的照旧。键一样、编号却对不上的（原来那条被删了，另一条排到了它的位置上）不算
    for (const it of items) {
      const e = edits[it.key];
      if (!e || it.loose || used.has(it.key)) continue;
      if (e.src && norm(e.src.text) !== norm(it.src.text) && clash(e.src.text, it.src.text)) continue;
      take(it, it.key);
    }
    // 2) 剩下的按「像不像」认回：所有可能的配对里从最像的开始配，不按条目的先后（先后靠前的一条不能把别人的改动抢走）
    const pairs = [];
    items.forEach((it, i) => {
      if (it.e) return;
      for (const k of Object.keys(edits)) {
        if (used.has(k) || !edits[k].src) continue;
        const sc = like(it.src, edits[k].src);
        if (sc > 0) pairs.push({ i, k, sc, pos: ks[i] === k ? 1 : 0 });
      }
    });
    // 一样像的（两条文字一模一样）：原来就在这个位置上的优先
    pairs.sort((a, b) => b.sc - a.sc || b.pos - a.pos || a.i - b.i);
    for (const p of pairs) if (!items[p.i].e && !used.has(p.k)) take(items[p.i], p.k);
    // 3) 撞键那一组里很老的改动（没记下原文的样子）：只能还按位置认
    for (const it of items) if (!it.e && it.loose && edits[it.key] && !edits[it.key].src && !used.has(it.key)) take(it, it.key);
    // 没认回来的条目，键不能和别人的改动重了（不然勾它一下会写到别人头上）：换一个空着的
    const taken = new Set(items.filter(it => it.e).map(it => it.key));
    for (const it of items) {
      if (it.e) continue;
      if (edits[it.key] || taken.has(it.key)) {
        const b = baseOf(it.key);
        let n = 1, k = b;
        while (edits[k] || taken.has(k)) k = b + '#' + (++n);
        it.key = k;
      }
      taken.add(it.key);
    }
    for (const k of Object.keys(edits)) {
      const e = edits[k];
      if (used.has(k) || !e.src || e.hidden || !(e.done || e.due || e.text)) continue;
      items.push({ key: k, src: e.src, e, orphan: true });
    }
    return items.map(it => {
      const e = it.e || {};
      return {
        key: it.key, kind: it.src.kind, t: it.src.t != null ? it.src.t : null,
        text: e.text || it.src.text, orig: it.src.text, edited: !!e.text,
        done: !!e.done, doneAt: e.doneAt || 0, due: e.due || '', inDue: !!(e.inDue && e.due), hidden: !!e.hidden,
        orphan: !!it.orphan, src: it.src,
      };
    });
  }

  /* ---------- 汇总、排序 ---------- */
  // 云同步留下的「（冲突副本）」录音：内容和原来那条一样，汇总时不算，免得每件事出现两遍
  const isCopy = s => !!s && /-c[0-9a-z]{1,8}$/.test(String(s.id || '')) && /（冲突副本）$/.test(String(s.title || ''));
  function collect(sessions, courses) {
    const cs = new Map(list(courses).filter(Boolean).map(c => [c.id, c]));
    const out = [];
    for (const s of list(sessions)) {
      if (!s || s.id == null) continue;
      const c = cs.get(s.courseId) || null;
      for (const it of of(s)) out.push(Object.assign(it, {
        sid: s.id, sTitle: one(s.title), sAt: Number(s.startedAt) || 0,
        courseId: c ? c.id : '', course: c ? one(c.code) || one(c.name) : '', courseName: c ? one(c.name) : '',
      }));
    }
    return out;
  }
  const byWhen = (a, b) => (a.sAt || 0) - (b.sAt || 0) || (a.t || 0) - (b.t || 0);
  // 首页「即将截止」里放哪些：确认过日期、放进了截止、没做完、没隐藏；过期超过 3 天的不再占位
  function upcoming(items, now, n) {
    return list(items).filter(x => x.inDue && x.due && !x.done && !x.hidden && daysLeft(x.due, now) >= -GRACE_DAYS)
      .map(x => Object.assign({}, x, { dueMs: dayEnd(x.due) }))
      .sort((a, b) => a.dueMs - b.dueMs || byWhen(a, b)).slice(0, n == null ? 6 : n);
  }
  // 和原有的截止日期（Moodle / 手动加的，带具体钟点）按时间排在一起；老师说的只到「哪一天」，算那天的最后一刻
  function mergeAgenda(deadlines, todos) {
    return list(deadlines).map(d => ({ kind: 'dl', due: Number(d && d.due), d }))
      .concat(list(todos).map(x => ({ kind: 'todo', due: Number(x && x.dueMs), x })))
      .filter(r => Number.isFinite(r.due))
      .map((r, i) => ({ r, i })).sort((a, b) => a.r.due - b.r.due || a.i - b.i).map(o => o.r);
  }
  // 课程页的总表：定了日期的按日期排、没定日期的单列（新课在前）、做完的另放
  function board(items) {
    const live = list(items).filter(x => !x.hidden), open = live.filter(x => !x.done);
    return {
      dated: open.filter(x => x.due).sort((a, b) => dayStart(a.due) - dayStart(b.due) || byWhen(a, b)),
      undated: open.filter(x => !x.due).sort((a, b) => (b.sAt || 0) - (a.sAt || 0) || (a.t || 0) - (b.t || 0)),
      done: live.filter(x => x.done).sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0) || byWhen(a, b)),
      hidden: list(items).filter(x => x.hidden),
    };
  }

  /* ---------- 日历文件（.ics） ---------- */
  function hash(str) {
    let a = 0x811c9dc5, b = 0x9747b28c;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      a = Math.imul(a ^ c, 0x01000193);
      b = Math.imul(b ^ c, 0x5bd1e995); b ^= b >>> 13;
    }
    return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0');
  }
  // 同一条事每次导出都是同一个 UID：改了日期再导一次，日历认得出是同一件事
  const uidOf = x => 'todo-' + hash(String(x.sid) + '\n' + String(x.key)) + '@tingkeben';
  const icsEsc = x => String(x == null ? '' : x).replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/[\u0000-\u001f\u007f]/g, '');
  // 一行不超过 75 个字节（按 UTF-8 算，不把一个汉字从中间劈开），超了换行并在下一行开头加一个空格
  function icsFold(line) {
    const out = [];
    let cur = '', bytes = 0;
    for (const ch of String(line)) {
      const cp = ch.codePointAt(0), n = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
      if (bytes + n > 75) { out.push(cur); cur = ' '; bytes = 1; }
      cur += ch; bytes += n;
    }
    out.push(cur);
    return out.join('\r\n');
  }
  const ymd = day => day.replace(/-/g, '');
  const nextDay = day => { const [y, m, d] = parts(day); return dayOf(new Date(y, m - 1, d + 1).getTime()); };
  const utc = ms => { const d = new Date(ms); return `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}T${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}Z`; };
  /* events：[{ uid, day: '2026-12-25'（全天） 或 at: 毫秒（有具体钟点，日历里占截止前的一刻钟）, summary, description }] */
  function ics(events, opts) {
    opts = opts || {};
    const stamp = utc(Number(opts.now) || Date.now());
    const L = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//tingkeben//todos//ZH', 'CALSCALE:GREGORIAN', 'X-WR-CALNAME:' + icsEsc(one(opts.name) || '听课本')];
    for (const ev of list(events)) {
      const uid = String((ev && ev.uid) || '').replace(/[^\w@.\-]/g, '');
      if (!uid) continue;
      let when;
      if (validDay(ev.day)) when = ['DTSTART;VALUE=DATE:' + ymd(ev.day), 'DTEND;VALUE=DATE:' + ymd(nextDay(ev.day))];
      else if (ev.at != null && Number.isFinite(Number(ev.at))) when = ['DTSTART:' + utc(Number(ev.at) - 15 * 60e3), 'DTEND:' + utc(Number(ev.at))];
      else continue;
      L.push('BEGIN:VEVENT', 'UID:' + uid, 'DTSTAMP:' + stamp, when[0], when[1], 'SUMMARY:' + icsEsc(one(ev.summary) || '老师交代的事'));
      if (ev.description) L.push('DESCRIPTION:' + icsEsc(ev.description));
      L.push('TRANSP:TRANSPARENT', 'END:VEVENT');
    }
    L.push('END:VCALENDAR');
    return L.map(icsFold).join('\r\n') + '\r\n';
  }
  // 哪些进日历：老师交代的事里定了日期、没做完、没隐藏的；加上（可选）原有那套还没到期的截止日期
  function icsEvents(items, deadlines) {
    const evs = [];
    for (const x of list(items)) {
      if (!x || !validDay(x.due) || x.done || x.hidden) continue;
      evs.push({
        uid: uidOf(x), day: x.due,
        summary: `【${x.kind}】${x.course ? x.course + ' ' : ''}${x.text}`,
        description: [
          x.courseName ? '课程：' + x.courseName : '',
          '来自课堂录音：' + (x.sTitle || '（没有标题）') + (x.sAt ? `（${dayOf(x.sAt)} 的课${x.t != null ? '，录音 ' + fmtT(x.t) : ''}）` : ''),
          x.edited ? 'AI 整理的原文：' + x.orig : '',
          '由听课本从课堂录音里整理，可能有错，请以老师原话为准。',
        ].filter(Boolean).join('\n'),
      });
    }
    for (const d of list(deadlines)) {
      const at = Number(d && d.due);
      if (!d || d.done || !Number.isFinite(at) || !one(d.name)) continue;
      evs.push({
        uid: 'dl-' + hash(String(d.id)) + '@tingkeben', at,
        summary: `【截止】${one(d.course) ? one(d.course) + ' ' : ''}${one(d.name)}`,
        description: [/^https?:\/\//i.test(d.url) ? d.url : '', '来自听课本的「即将截止」。'].filter(Boolean).join('\n'),
      });
    }
    return evs;
  }

  /* ======================================================================
     下面是要碰数据库和页面的部分
     ====================================================================== */

  /* ---------- 各段录音的精简摘要（只留和「交代的事」有关的字段，不留转写） ----------
     首页和课程页共用；录音有改动就作废重读。自己这边写的改动直接改摘要，不为勾一下重读全部录音。 */
  const slim = s => ({
    id: s.id, courseId: s.courseId, title: s.title, startedAt: s.startedAt,
    brief: isObj(s.brief) && list(s.brief.todos).length ? { todos: s.brief.todos } : null,
    todoEdits: isObj(s.todoEdits) && Object.keys(s.todoEdits).length ? s.todoEdits : null,
  });
  const worth = x => !!(x.brief || x.todoEdits) && !isCopy(x);
  let cache = null, cacheAt = 0, stale = false;
  const mine = { n: 0, seen: 0 };
  const recording = () => { try { return typeof State !== 'undefined' && !!State.live; } catch (e) { return false; } };
  const REC_HOLD = 60000;
  try {
    if (typeof DB !== 'undefined' && DB.onChange) DB.onChange(store => {
      if (store && store !== 'sessions') return;
      if (store && mine.n > 0) { mine.seen++; return; }   // 多半是自己刚写的那一下；写完以后再核对
      stale = true;
    });
  } catch (e) {}
  function load() {
    // 录音有改动 → 摘要过期，下次用到时重读。但正在上课录音时，录音每隔一两秒就自动存一次，每次都算「有改动」：
    // 这时一分钟内不重读（重读要把全部录音从库里读一遍，别在上课时添这个负担）。自己勾的、改的不受影响，那些是直接改摘要的
    if (cache && stale && !(recording() && Date.now() - cacheAt < REC_HOLD)) cache = null;
    if (!cache) {
      stale = false; cacheAt = Date.now();
      const p = DB.all('sessions').then(rows => rows.map(slim).filter(worth));
      cache = p;
      p.catch(() => { if (cache === p) cache = null; });
    }
    return cache;
  }
  function touch(saved) {
    if (!cache || !saved) return;
    const x = slim(saved);
    cache = cache.then(rows => {
      const next = rows.filter(r => r.id !== x.id);
      if (worth(x)) next.push(x);
      return next;
    });
    cache.catch(() => {});
  }
  // 只改录音记录上的 todoEdits（同一个事务里先读最新的再写）。fn(原来的 todoEdits) → 新的
  async function patchEdits(sid, fn) {
    mine.n++;
    const before = mine.seen;
    let saved = null;
    try {
      saved = await DB.patch('sessions', sid, x => {
        const next = fn(isObj(x.todoEdits) ? x.todoEdits : {});
        // 本来就没有这个字段、改完还是空的：不写（不平白刷新修改时间）。有过就留一个空的，不删字段——正在录音的那份内存记录靠「库里有值」来跟上
        if (!Object.keys(next).length && x.todoEdits === undefined) return false;
        x.todoEdits = next;
      });
    } finally {
      mine.n--;
      // 这期间除了自己这一下，还有别的录音改动（同步拉下来的、正在录的）：摘要不能再信，下次重读
      if (mine.seen - before > 1) stale = true;
      if (!mine.n) mine.seen = 0;
    }
    if (saved) touch(saved); else cache = null;
    return saved;
  }
  /* 改一条。返回 { saved（写完以后的录音记录）, prev（改之前这一条的样子，撤回时用） }；录音已经被删了 → null */
  async function write(item, patch) {
    let prev = null;
    const saved = await patchEdits(item.sid, raw => {
      prev = has(raw, item.key) ? raw[item.key] : null;
      return edit(raw, item.key, patch, item.src, Date.now());
    });
    return saved ? { saved, prev } : null;
  }
  const restore = (item, prev) => patchEdits(item.sid, raw => put(raw, item.key, prev));

  /* ---------- 页面上的小东西 ---------- */
  const TICK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  const say = (msg, ms) => { try { toast(msg, ms); } catch (e) {} };
  // 把还挂着的提示条收掉：它在手机上正好压着弹窗底下那排按钮；状态又变了的时候，旧的「已标记完成 · 撤回」也不该继续挂着
  const hush = () => { try { const t = document.getElementById('toast'); if (t) t.hidden = true; } catch (e) {} };
  // 带「撤回」的提示。按钮放在提示条里，不是每秒重画的地方
  function undoToast(msg, undo) {
    say(msg, 8000);
    let host = null;
    try { host = document.getElementById('toast'); } catch (e) {}
    if (!host) return;
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'td-undo'; b.textContent = '撤回';
    b.onclick = async () => {
      b.disabled = true;
      try { await undo(); say('已撤回'); }
      catch (e) { say('没撤回成：' + ((e && e.message) || e) + '。可以手动改回去', 6000); }
    };
    host.appendChild(b);
  }
  const kindChip = k => `<i class="brief-kind" data-kind="${E(k)}">${E(k)}</i>`;
  const check = x => `<button type="button" class="td-check" data-td-act="done" role="checkbox" aria-checked="${x.done ? 'true' : 'false'}" aria-label="${E((x.done ? '已经做完，点一下改回没做完：' : '做完了：') + x.text)}" title="${x.done ? '改回没做完' : '做完了'}">${TICK}</button>`;
  function dueLine(x, now) {
    if (!x.due) return '';
    const n = daysLeft(x.due, now);
    return `<small class="td-due${x.done ? '' : n < 0 ? ' late' : n < 3 ? ' soon' : ''}">截止 ${E(dayLabel(x.due, now))}${x.done ? '' : ' · ' + E(leftText(x.due, now))}${x.inDue || x.done ? '' : ' · 没放在首页'}</small>`;
  }
  const dueBtn = x => (x.done ? '' : `<button type="button" class="brief-mini" data-td-act="due">${x.inDue ? '改日期' : '加进截止'}</button>`);
  const hiddenLine = n => (n ? `<p class="hint td-hidden">有 ${n} 条被你标成「不要了」，没显示。<button type="button" class="brief-mini" data-td-act="unhide">都放回来</button></p>` : '');

  /* ---------- 速览卡片里的「老师交代的事」（事件由 Todos.bind 接，时间按钮还是卡片原来那套） ---------- */
  function cardHtml(s, now) {
    now = now || Date.now();
    const all = of(s), shown = all.filter(x => !x.hidden), hidden = all.length - shown.length;
    if (!all.length) return '';
    const row = x => `<li class="td-item${x.done ? ' done' : ''}" data-td="${E(x.key)}">${check(x)}${kindChip(x.kind)}
          <div class="td-main"><span class="td-text">${E(x.text)}</span>${x.orphan ? '<small class="td-note">更新速览之前记下的，新的速览里没有这一条了</small>' : ''}${dueLine(x, now)}</div>
          <span class="td-acts">${x.t != null ? `<button type="button" class="tref" data-t="${E(Math.round(x.t))}">${E(fmtT(x.t))}</button>` : ''}${dueBtn(x)}</span></li>`;
    return `<h3>老师交代的事${shown.length ? '<button type="button" class="brief-mini" id="bf-copy-todos">复制</button>' : ''}</h3>
        ${shown.length ? `<ul class="brief-todos td-list">${shown.map(row).join('')}</ul>` : ''}${hiddenLine(hidden)}`;
  }

  /* ---------- 首页「即将截止」里的一行 ---------- */
  function agendaRow(x, icon, now) {
    now = now || Date.now();
    const [, m, d] = parts(x.due), n = daysLeft(x.due, now);
    const meta = [x.course, '老师课上说的', x.sTitle].filter(Boolean).join(' · ');
    return `<div class="due-row td-due-row${n < 3 ? ' urgent' : ''}" data-td="${E(x.key)}" data-sid="${E(x.sid)}">
        <time datetime="${E(x.due)}">${m}月<b>${d}</b></time>
        <div><b>${E(x.text)}</b>
        <small>${E(meta)}</small><small class="td-left${n < 0 ? ' late' : ''}">${E(leftText(x.due, now))}</small>
        <span class="td-acts"><button type="button" data-td-act="hear">${x.t != null ? '听原话 ' + E(fmtT(x.t)) : '打开这节课'}</button><button type="button" data-td-act="due">改日期</button><button type="button" data-td-act="off">移除</button></span></div>
        <button type="button" class="done-task" data-td-act="done" aria-label="完成 ${E(x.text)}" title="标记完成">${typeof icon === 'function' ? icon('tick') : TICK}</button>
      </div>`;
  }
  // 怎么把下载的日历文件加进系统日历：常驻的一行小字（首页和课程页共用），不放在几秒就消失的提示条里
  const ICS_HOW = 'iPad / iPhone：在「文件」App 的「下载」里点开它，选「添加全部」；Mac：双击这个文件。';
  /* 首页只放最早的几条。后面还有的话必须明说，不然看着像完整的清单，学生会以为那之后都没事了。
     rest = 没列出来的那些（已经按日期排好）。每门课给一个入口，点了去那门课的「交代的事」 */
  function moreRow(rest, now) {
    rest = list(rest);
    if (!rest.length) return '';
    now = now || Date.now();
    const by = new Map();
    for (const x of rest) { const k = x.courseId || ''; if (!by.has(k)) by.set(k, { id: k, name: x.course || x.courseName || '', n: 0 }); by.get(k).n++; }
    const links = Array.from(by.values()).map(c => (c.id
      ? `<a href="#course-${E(c.id)}~todos">${E(c.name || '这门课')} ${c.n} 条</a>`
      : `<span>没归到课程的录音里 ${c.n} 条</span>`)).join('');
    return `<div class="td-more"><b>老师课上说的事还有 ${rest.length} 条没列在上面</b>，最早的一条 ${E(dayLabel(rest[0].due, now))} 截止。点下面去那门课的「交代的事」看全部：<span class="td-more-links">${links}</span></div>`;
  }
  // 首页要放的那几条（读各段录音的摘要；算好的排在一起交给 home.js）
  const homeItems = (n, now) => load().then(rows => upcoming(collect(rows, typeof State !== 'undefined' ? State.courses : []), now || Date.now(), n));
  const allItems = courseId => load().then(rows => collect(courseId == null ? rows : rows.filter(r => r.courseId === courseId), typeof State !== 'undefined' ? State.courses : []));
  const countOpen = courseId => allItems(courseId).then(items => items.filter(x => !x.hidden && !x.done).length);

  /* ---------- 「存进日历」：必须在点的那一下里直接下载，所以只用手上已经有的数据 ---------- */
  function saveIcs(items, deadlines, label) {
    const evs = icsEvents(items, deadlines);
    if (!evs.length) { say('还没有定了日期的事。先点某一条的「加进截止」，确认好日期再存。', 6000); return false; }
    try {
      const text = ics(evs, { now: Date.now(), name: '听课本 · ' + label });
      download(new Blob([text], { type: 'text/calendar;charset=utf-8' }), '听课本-' + String(label).replace(/[\\/:*?"<>|\s]+/g, '-') + '.ics');
    } catch (e) { say('日历文件没生成出来：' + ((e && e.message) || e) + '。再点一次试试', 6000); return false; }
    say(`日历文件存好了（${evs.length} 件事）。怎么加进系统日历，看「存进日历」旁边那行小字。`, 6000);
    return true;
  }

  /* ---------- 去听老师原话 ---------- */
  function hear(item, opt) {
    try { if (typeof modal === 'function' && modal.close) modal.close(); } catch (e) {}
    if (opt && opt.hear) { opt.hear(item); return; }
    try { if (item.t != null && typeof SessionJump !== 'undefined') SessionJump.set(item.sid, item.t); } catch (e) {}
    location.hash = 'session-' + item.sid;
  }

  /* ---------- 改一条并刷新页面；msg 不为空就给「撤回」 ---------- */
  async function change(item, patch, msg, opt) {
    let r = null;
    try { r = await write(item, patch); }
    catch (e) { say('没保存成：' + ((e && e.message) || e) + '。再点一次试试', 6000); return false; }
    if (!r) { say('这段录音已经被删除了，这一条也跟着没了。', 5000); if (opt && opt.after) opt.after(null, item); return false; }
    if (opt && opt.after) opt.after(r.saved, item);
    if (msg) undoToast(msg, async () => { const back = await restore(item, r.prev); if (opt && opt.after) opt.after(back, item); });
    return true;
  }

  /* ---------- 小表单：改文字、确认截止日期 ----------
     日期必须是学生自己点了「确认」才算数：认出来的日期只是先填上，旁边写明要核对。 */
  function form(item, opt) {
    opt = opt || {};
    hush();
    const now = Date.now();
    const guess = item.due ? null : (guessDate(item.text, item.sAt || now) || guessDate(item.orig, item.sAt || now));
    const classDay = item.sAt ? dayLabel(dayOf(item.sAt), now) : '';
    const hint = item.due ? '这是你之前确认过的日期，可以改。把日期清空再点保存，这条就不再算截止。'
      : guess ? `这个日期是从这句话里认出来的${guess.many ? '（里面不止一个日期，先填了' + (guess.paren ? '括号里的那个' : '第一个') + '）' : ''}。括号里的日期是 AI 按上课那天推算的，可能不准：对照老师的原话看一眼，没问题再点确认。`
        : `这句话里没有写明确的日期（「下周五」「next Friday」这类说法要自己换算）。${classDay ? '这节课是 ' + classDay + '上的。' : ''}`;
    const from = [item.courseName, item.sTitle, classDay ? classDay + '的课' : ''].filter(Boolean).join(' · ');
    modal(`<h2>${item.inDue ? '改截止日期' : '加进「即将截止」'}</h2>
      <p class="hint td-from">${kindChip(item.kind)} ${E(from)}</p>
      <div class="td-quote" id="td-quote" hidden></div>
      <div class="field"><label for="td-text">要做的事（可以改成自己看得懂的话）</label><textarea id="td-text" rows="3" maxlength="200">${E(item.text)}</textarea>
        ${item.edited ? `<span class="hint">AI 整理的原文：${E(item.orig)}<button type="button" class="brief-mini" id="td-orig">改回原文</button></span>` : ''}</div>
      <div class="field"><label for="td-day">截止日期</label><input id="td-day" type="date" min="2000-01-01" max="2100-12-31" value="${E(item.due || (guess ? guess.day : ''))}">
        <span class="hint" id="td-day-hint">${E(hint)}</span></div>
      <div class="row td-form-acts"><button type="button" class="btn small ghost td-drop" id="td-hide">这条不对，不要了</button><span class="grow"></span>
        <button type="button" class="btn" data-close>取消</button><button type="button" class="btn primary" id="td-ok">${item.inDue ? '保存' : '确认，加进截止'}</button></div>`, (box, close) => {
      const q = sel => box.querySelector(sel);
      const text = q('#td-text'), day = q('#td-day'), ok = q('#td-ok'), tip = q('#td-day-hint');
      const orig = q('#td-orig');
      if (orig) orig.onclick = () => { text.value = item.orig; text.focus(); };
      // 老师原话：这条对应的那一句（和后面紧跟的一句），方便不离开这个小窗就核对
      const quote = segs => {
        const host = q('#td-quote');
        if (!host || item.t == null) return;
        const rows = list(segs).filter(g => g && !g.gap && one(g.en));
        let i = -1;
        rows.forEach((g, k) => { if (Number(g.t) <= item.t + 0.5) i = k; });
        if (i < 0) return;
        const pick = rows.slice(i, i + 2).filter((g, k) => !k || Number(g.t) - Number(rows[i].t) <= 40);
        host.innerHTML = `<div class="td-quote-head"><b>老师原话</b><button type="button" class="brief-mini" id="td-hear">去听这一句</button></div>`
          + pick.map(g => `<p><span class="td-quote-t">${E(fmtT(g.t))}</span>${E(one(g.en))}${one(g.zh) ? `<span class="td-quote-zh">${E(one(g.zh))}</span>` : ''}</p>`).join('');
        host.hidden = false;
        q('#td-hear').onclick = () => hear(item, opt);
      };
      if (opt.session && String(opt.session.id) === String(item.sid)) quote(opt.session.segments);
      else if (item.t != null) DB.get('sessions', item.sid).then(s => { if (box.isConnected && s) quote(s.segments); }).catch(() => {});
      q('#td-hide').onclick = async () => {
        close();
        await change(item, { hidden: true, inDue: false }, '这条已经收起来了，不再出现在总表和首页里。', opt);
      };
      let pastOk = '';
      day.oninput = () => { pastOk = ''; tip.classList.remove('bad'); };
      // 在日期那一栏按回车 = 点确认（和别的表单一样）
      day.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); ok.click(); } };
      ok.onclick = async () => {
        if (ok.disabled) return;
        const t = one(text.value), d = day.value;
        if (!t) { say('要做的事不能是空的'); text.focus(); return; }
        const patch = { text: t };
        let msg = '';
        if (d) {
          if (!validDay(d)) { say('这个日期不对，重新选一下'); day.focus(); return; }
          if (daysLeft(d, Date.now()) < 0 && pastOk !== d) {
            pastOk = d;
            tip.textContent = `${dayLabel(d)} 已经过了（今天是 ${dayLabel(dayOf(Date.now()))}）。检查一下年份和月份；确定没错，就再点一次。`;
            tip.classList.add('bad');
            return;
          }
          patch.due = d; patch.inDue = true;
          msg = `已经放进首页的「即将截止」：${dayLabel(d, Date.now())}`;
        } else if (item.due) {
          patch.due = '';
          msg = '日期清掉了，这条不再出现在「即将截止」里。';
        } else if (t === item.text) { say('先选一个截止日期（点「截止日期」那一栏）。只想改文字的话，改完直接点确认。', 6000); day.focus(); return; }
        else msg = '文字改好了。还没定日期，所以没有放进「即将截止」。';
        ok.disabled = true;
        const done = await change(item, patch, msg, opt);
        if (done) close(); else if (ok.isConnected) ok.disabled = false;
      };
    });
  }

  /* ---------- 把一块页面上的勾、加进截止、听原话、移除接起来 ----------
     opt：{ items(): 这块页面上现在的条目（每条带 sid）, sid: 行上没写 data-sid 时用它, session: 这页就是这段录音时传进来（原话直接从它取）,
            after(saved, item): 写完以后重画, hear(item): 在本页跳到那一句, deadlines(): 「存进日历」时一并带上的原有截止日期, label: 日历文件名 } */
  function bind(host, opt) {
    host.addEventListener('click', async e => {
      const b = e.target.closest('[data-td-act]');
      if (!b || !host.contains(b) || b.disabled) return;
      const act = b.dataset.tdAct;
      let items = [];
      try { items = list(opt.items()); } catch (err) {}
      if (act === 'ics') { saveIcs(items, opt.deadlines ? opt.deadlines() : [], opt.label || '老师交代的事'); return; }
      if (act === 'unhide') {
        b.disabled = true;
        let saved = null, n = 0;
        try { for (const x of items.filter(x => x.hidden)) { const r = await write(x, { hidden: false }); if (r) { saved = r.saved; n++; } } }
        catch (err) { say('没放回来：' + ((err && err.message) || err) + '。再点一次试试', 6000); }
        if (n) say(`放回来了 ${n} 条`);
        if (opt.after) opt.after(saved, null);
        return;
      }
      const row = b.closest('[data-td]');
      if (!row) return;
      const sid = row.dataset.sid != null ? row.dataset.sid : opt.sid;
      const item = items.find(x => x.key === row.dataset.td && String(x.sid) === String(sid));
      if (!item) { say('这一条刚刚变了，页面这就刷新。'); if (opt.after) opt.after(null, null); return; }
      if (act === 'hear') hear(item, opt);
      else if (act === 'due') form(item, opt);
      else if (act === 'off') { b.disabled = true; await change(item, { inDue: false }, '已经从「即将截止」里移除。它还留在那节课的速览和课程页的总表里。', opt); if (b.isConnected) b.disabled = false; }
      else if (act === 'done') {
        b.disabled = true;
        if (item.done) hush();   // 改回没做完：上一条「已标记完成 · 撤回」别再挂着，和现在的状态相反
        await change(item, { done: !item.done }, item.done ? '' : '已标记完成', opt);
        if (b.isConnected) b.disabled = false;
      }
    });
  }

  /* ---------- 课程页的总表（「交代的事」标签页） ---------- */
  function boardRow(x, now) {
    const from = [x.sTitle || '没有标题的录音', x.sAt ? dayLabel(dayOf(x.sAt), now) + '的课' : ''].filter(Boolean).join(' · ');
    return `<li class="td-item${x.done ? ' done' : ''}" data-td="${E(x.key)}" data-sid="${E(x.sid)}">${check(x)}${kindChip(x.kind)}
        <div class="td-main"><span class="td-text">${E(x.text)}</span><small class="td-meta">${E(from)}</small>${dueLine(x, now)}</div>
        <span class="td-acts"><button type="button" class="tref td-hear" data-td-act="hear">${x.t != null ? '听原话 ' + E(fmtT(x.t)) : '打开这节课'}</button>${dueBtn(x)}</span></li>`;
  }
  function boardHtml(items, now) {
    const b = board(items);
    if (!b.dated.length && !b.undated.length && !b.done.length && !b.hidden.length) {
      return `<div class="empty"><strong>还没有老师交代的事</strong>录完一节课，课后速览会把老师说的作业、考试范围、截止时间整理出来，汇总在这里。<br>在这里可以勾掉做完的、确认截止日期、存进日历。</div>`;
    }
    const group = (title, rows, note) => (rows.length ? `<section class="card td-group"><h3>${title}<span>${rows.length}</span></h3>${note ? `<p class="hint">${note}</p>` : ''}<ul class="td-list">${rows.map(x => boardRow(x, now)).join('')}</ul></section>` : '');
    return `<div class="td-board">
      <div class="td-board-top"><p class="hint">从每节课的课后速览里收来的。AI 整理的可能有错，点「听原话」回去核对。日期要你自己确认过才算数，确认了的会出现在首页的「即将截止」里。</p>
        <button type="button" class="btn small" data-td-act="ics"${b.dated.length ? '' : ' disabled'} title="把定了日期的存成一个日历文件">存进日历</button></div>
      <p class="hint td-ics-tip">「存进日历」会下载一个日历文件（.ics），里面是下面定了日期、还没做完的 ${b.dated.length} 件事。${ICS_HOW}</p>
      ${group('定了日期的', b.dated)}${group('还没定日期', b.undated, '点「加进截止」填上日期，它就会按日期排到上面，并出现在首页。')}
      ${b.done.length ? `<details class="card td-group td-done"><summary>做完的 <span>${b.done.length}</span></summary><ul class="td-list">${b.done.map(x => boardRow(x, now)).join('')}</ul></details>` : ''}
      ${hiddenLine(b.hidden.length)}
    </div>`;
  }
  async function renderCourse(course, body, onCount) {
    let items = [];
    const paint = async () => {
      try { items = await allItems(course.id); }
      catch (e) { if (body.isConnected) body.innerHTML = '<div class="empty"><strong>没读出这门课的录音</strong>把听课本关掉重新打开，再回到这一页试试。</div>'; return; }
      if (!body.isConnected) return;
      const open = body.querySelector('.td-done') ? body.querySelector('.td-done').open : false;
      body.innerHTML = boardHtml(items, Date.now());
      const done = body.querySelector('.td-done');
      if (done && open) done.open = true;
      if (onCount) onCount(items.filter(x => !x.hidden && !x.done).length);
    };
    bind(body, {
      items: () => items, after: () => { paint(); },
      label: (one(course.code) || one(course.name) || '课程') + '-老师交代的事',
    });
    await paint();
  }

  return {
    KINDS, GRACE_DAYS,
    // 不碰页面的小函数（tools/check_todos.cjs 测的就是这些）
    keyOf, keysOf, of, edit, put, editsOf, like, marks, guessDate, validDay, dayOf, dayEnd, daysLeft, leftText, dayLabel,
    collect, upcoming, mergeAgenda, board, ics, icsEvents, icsFold, icsEsc, uidOf, isCopy,
    // 页面
    cardHtml, agendaRow, moreRow, ICS_HOW, boardHtml, homeItems, allItems, countOpen, bind, form, renderCourse, saveIcs, write, load,
  };
})();
