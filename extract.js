/* 课件文字提取：PDF / PPTX / DOCX / TXT / MD / Moodle 打包下载的 ZIP */

/* 读纯文本文件：先看 BOM（UTF-16），再试 UTF-8，解不出来就当 GBK（国内软件导出的 txt / 字幕常见），免得一片乱码 */
function decodeTextSmart(buf) {
  const u = new Uint8Array(buf);
  try {
    if (u[0] === 0xFF && u[1] === 0xFE) return new TextDecoder('utf-16le').decode(buf);
    if (u[0] === 0xFE && u[1] === 0xFF) return new TextDecoder('utf-16be').decode(buf);
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (e) {
    try { return new TextDecoder('gbk').decode(buf); } catch (x) { return new TextDecoder().decode(buf); }
  }
}

const Extract = (() => {
  /* 读不了的时候说人话（pdf.js / JSZip 抛的都是英文） */
  function friendly(e, kind) {
    const m = String(e && e.message || e), n = e && e.name || '';
    if (n === 'PasswordException' || /password/i.test(m)) return new Error('这个 PDF 有密码，先去掉密码再导入');
    if (n === 'InvalidPDFException' || /invalid pdf/i.test(m)) return new Error('这个 PDF 文件坏了或者没下载完整，重新下载一份试试');
    if (/central directory|corrupted zip|is this a zip/i.test(m)) return new Error('这个 ' + kind + ' 文件打不开（可能没下载完整，或者其实不是这个格式），重新下载一份试试');
    if (/of null|of undefined|null is not|undefined is not/i.test(m)) return new Error('文件里没找到正文（可能是空文件，或者格式不标准）');
    return e;
  }

  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  const ext = name => (name.split('.').pop() || '').toLowerCase();
  const SUPPORTED = ['pdf', 'pptx', 'ppt', 'docx', 'doc', 'txt', 'md', 'png', 'jpg', 'jpeg', 'webp'];
  const MIME = {
    pdf: 'application/pdf', ppt: 'application/vnd.ms-powerpoint', doc: 'application/msword', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', txt: 'text/plain', md: 'text/markdown',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
  };

  function isSupported(name) { return SUPPORTED.includes(ext(name)); }

  async function pdfText(buf, onProgress) {
    const pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    const out = [];
    try {
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      // 按行重组：y 坐标变化就换行
      let lastY = null, line = '', lines = [];
      for (const it of tc.items) {
        const y = it.transform ? Math.round(it.transform[5]) : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2) { lines.push(line.trim()); line = ''; }
        line += it.str + (it.hasEOL ? '\n' : (it.str.endsWith(' ') ? '' : ' '));
        lastY = y;
      }
      if (line.trim()) lines.push(line.trim());
      const pageText = lines.join('\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
      out.push(`[第${i}页]\n${pageText}`);
      try { page.cleanup(); } catch (e) {}
      onProgress && onProgress(i / pdf.numPages);
    }
    return { text: out.join('\n\n'), pages: pdf.numPages };
    } finally {
      // 读完就放掉：从 Moodle 一次导几十个 PDF 时，不放的话 iPad 内存一直涨
      try { pdf.destroy(); } catch (e) {}
    }
  }

  function xmlTexts(xml, paraTag, textTag) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    const paras = doc.getElementsByTagName(paraTag);
    const lines = [];
    for (const p of paras) {
      const ts = p.getElementsByTagName(textTag);
      let s = '';
      for (const t of ts) s += t.textContent;
      if (s.trim()) lines.push(s.trim());
    }
    return lines;
  }

  async function pptxText(buf) {
    const zip = await JSZip.loadAsync(buf);
    const byNum = Object.keys(zip.files)
      .filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => parseInt(a.match(/slide(\d+)/)[1]) - parseInt(b.match(/slide(\d+)/)[1]));
    // 读一个 .rels 文件：{ rId: { type, target（已换成 zip 里的完整路径） } }
    const rels = async (path, baseDir) => {
      const f = zip.file(path); if (!f) return {};
      const doc = new DOMParser().parseFromString(await f.async('string'), 'application/xml');
      const out = {};
      for (const r of doc.getElementsByTagName('Relationship')) {
        let t = r.getAttribute('Target') || '';
        if (t.startsWith('/')) t = t.slice(1);
        else { const parts = (baseDir + '/' + t).split('/'), st = []; for (const x of parts) { if (x === '..') st.pop(); else if (x && x !== '.') st.push(x); } t = st.join('/'); }
        out[r.getAttribute('Id')] = { type: r.getAttribute('Type') || '', target: t };
      }
      return out;
    };
    // 页序按 presentation.xml 里放映的顺序来（文件编号是创建顺序：老师挪过页、删过页就和放映顺序对不上）
    let slideNames = byNum;
    try {
      const pres = zip.file('ppt/presentation.xml');
      if (pres) {
        const pr = await rels('ppt/_rels/presentation.xml.rels', 'ppt');
        const doc = new DOMParser().parseFromString(await pres.async('string'), 'application/xml');
        const ordered = [...doc.getElementsByTagName('p:sldId')].map(x => (pr[x.getAttribute('r:id')] || {}).target).filter(t => t && zip.file(t));
        if (ordered.length) slideNames = ordered;
      }
    } catch (e) { slideNames = byNum; }
    const out = [];
    for (let i = 0; i < slideNames.length; i++) {
      const n = slideNames[i], num = i + 1;
      const xml = await zip.file(n).async('string');
      const lines = xmlTexts(xml, 'a:p', 'a:t');
      let block = `[第${num}页]\n${lines.join('\n')}`;
      // 讲者备注按这一页自己的关联文件找（以前按文件编号配对：老师只给部分页写备注时，备注会挂到别的页上）
      let notesFile = null;
      try {
        const sr = await rels(n.replace(/([^/]+)$/, '_rels/$1.rels'), 'ppt/slides');
        const nr = Object.values(sr).find(r => /\/notesSlide$/.test(r.type));
        if (nr) notesFile = zip.file(nr.target);
      } catch (e) {}
      if (notesFile) {
        const notes = xmlTexts(await notesFile.async('string'), 'a:p', 'a:t').filter(l => !/^\d+$/.test(l));
        if (notes.length) block += `\n（讲者备注）${notes.join(' ')}`;
      }
      out.push(block);
    }
    return { text: out.join('\n\n'), pages: slideNames.length };
  }

  async function docxText(buf) {
    const zip = await JSZip.loadAsync(buf);
    const xml = await zip.file('word/document.xml').async('string');
    const lines = xmlTexts(xml, 'w:p', 'w:t');
    return { text: lines.join('\n'), pages: null };
  }

  /* 把一个文件读成 {text, pages, scanned}；图片和扫描版 PDF 交给 Gemini 识别 */
  async function fromFile(file, onProgress) {
    const e = ext(file.name);
    const buf = await file.arrayBuffer();
    let r;
    if (e === 'pdf') r = await pdfText(buf, onProgress).catch(x => { throw friendly(x, 'PDF'); });
    else if (e === 'pptx') r = await pptxText(buf).catch(x => { throw friendly(x, 'PPT'); });
    else if (e === 'docx') r = await docxText(buf).catch(x => { throw friendly(x, 'Word'); });
    else if (e === 'txt' || e === 'md') r = { text: decodeTextSmart(buf), pages: null };
    else if (['png', 'jpg', 'jpeg', 'webp'].includes(e)) r = { text: '', pages: 1 };
    // 老格式 .ppt / .doc 读不了文字：Mac 版听课本会先用 Keynote / Pages 转成 PDF，转好后各设备都能看
    else if (e === 'ppt' || e === 'doc') throw new Error('老格式 ' + e.toUpperCase() + '：打开 Mac 版听课本会自动转成 PDF');
    else throw new Error('不支持的文件类型：' + e);
    const chars = r.text.replace(/\[第\d+页\]/g, '').replace(/（讲者备注）/g, '').replace(/\s/g, '').length;
    r.scanned = (e === 'pdf' && r.pages && chars / r.pages < 30) || ['png', 'jpg', 'jpeg', 'webp'].includes(e)
      // 整份都是截图的 PPT / Word：也要识图
      || ((e === 'pptx' || e === 'docx') && chars < 30 * Math.max(1, r.pages || 1) && (await mediaImages(buf, e, 1)).length > 0);
    return r;
  }

  /* 把课件变成一张张图（给 AI 识图用）：PDF 每页渲染一张；图片原样；PPT / Word 取里面的图片。
     统一压成 JPEG、长边不超过 1600px，省流量也省 token */
  const MAX_SIDE = 1600;
  const canvasJpeg = c => c.toDataURL('image/jpeg', 0.82);
  async function imageToJpeg(blob) {
    const bmp = await createImageBitmap(blob);
    const k = Math.min(1, MAX_SIDE / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
    bmp.close && bmp.close();
    return canvasJpeg(c);
  }
  async function mediaImages(buf, e, limit = 200) {
    const zip = await JSZip.loadAsync(buf);
    const dir = e === 'pptx' ? 'ppt/media/' : 'word/media/';
    const num = n => parseInt((n.match(/(\d+)\.\w+$/) || [])[1] || '0');
    const names = Object.keys(zip.files).filter(n => n.startsWith(dir) && /\.(png|jpe?g|webp|gif|bmp)$/i.test(n)).sort((a, b) => num(a) - num(b));
    const out = [];
    for (const n of names.slice(0, limit)) out.push(await zip.file(n).async('blob'));
    return out;
  }
  // 返回 { pages, images(from, to) → [dataURL…] }：按需渲染，不一次把几百页都放进内存
  async function pageImages(blob, name) {
    const e = ext(name);
    if (e === 'pdf') {
      const pdf = await pdfjsLib.getDocument({ data: await blob.arrayBuffer() }).promise;
      return {
        pages: pdf.numPages,
        async images(from, to) {
          const out = [];
          for (let i = from; i <= to; i++) {
            const page = await pdf.getPage(i);
            const v0 = page.getViewport({ scale: 1 });
            const vp = page.getViewport({ scale: Math.min(2.5, MAX_SIDE / Math.max(v0.width, v0.height)) });
            const c = document.createElement('canvas'); c.width = Math.round(vp.width); c.height = Math.round(vp.height);
            const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
            await page.render({ canvasContext: g, viewport: vp }).promise;
            out.push(canvasJpeg(c));
            page.cleanup();
          }
          return out;
        },
      };
    }
    let blobs;
    if (['png', 'jpg', 'jpeg', 'webp'].includes(e)) blobs = [blob];
    else if (e === 'pptx' || e === 'docx') blobs = await mediaImages(await blob.arrayBuffer(), e);
    else throw new Error('这种文件不能识图：' + e);
    if (!blobs.length) throw new Error('这个文件里没有文字，也没有图片');
    return { pages: blobs.length, images: (from, to) => Promise.all(blobs.slice(from - 1, to).map(imageToJpeg)) };
  }

  /* Moodle 的“下载文件夹”是 ZIP：拆开，留下支持的文件 */
  async function unzipFiles(file) {
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const out = [];
    for (const [path, entry] of Object.entries(zip.files)) {
      if (entry.dir) continue;
      const base = path.split('/').pop();
      if (base.startsWith('.') || path.includes('__MACOSX')) continue;
      if (!isSupported(base)) continue;
      const blob = await entry.async('blob');
      const folder = path.includes('/') ? path.split('/').slice(0, -1).join(' / ') : '';
      out.push({ file: new File([blob], base, { type: MIME[ext(base)] || '' }), folder });
    }
    return out;
  }

  /* 从课件里挑出专业词，用来提高实时转写的准确度（Gemini customVocabulary） */
  // 标题、页脚、网址中的常用词不占用识别词槽。只提高课件里实际出现的术语的优先级。
  const STOP = new Set(`the a an and or of to in on for with by from as at is are was were be been this that these those it
    its into than then which who what when where how why can will may must should would could not no yes
    all any each more most other some such only own same so very just also about over under after before
    between through during without within upon per via our your their his her they them we you i he she
    us using use used based include includes including example examples chapter week lecture slide
    slides page topic unit learning objectives objective understand explain describe identify discuss
    overview summary introduction conclusion question questions answer answers figure table source
    copyright monash university malaysia has have had do does did cannot might if but much many less
    another every first second third last however because while often usually different important
    possible following able apply define list compare analyse analyze consider refer provide given make
    means called type types part main key review reading material materials content contents outcome
    outcomes student students class lectures course tutorial tutorials session module school college
    faculty education notes note text pages big issue issues book textbook edition pearson rights
    reserved press published publisher publishing limited adapted reproduced permission australia access
    online website http https www com org edu pdf ppt pptx moodle video link references reference
    activity activities exercise exercises assessment assignment exam test section topics here there
    please details click download required true false show shows made being since refers related result
    either understanding better applied general involve involves improve further help author authors
    oxford mcgraw hill`.split(/\s+/));
  // 账页表头：整条不要。只挡整条，Additional Paid-in Capital、Particulars of Claim 这类真术语照常保留
  const HEADER = new Set(['additional', 'particulars', 'additional information', 'date particulars']);
  const BUSINESS_ACR = new Set(('AI HR HRM CRM ERP IT GDP GNP CPI VAT GST SST SME MNC B2B B2C C2C CSR ESG KPI SWOT PEST PESTEL PESTLE STP USP CEO CFO COO CMO IPO FDI WTO IMF GAAP IFRS IAS MFRS FIFO LIFO COGS EBIT EBITDA EPS ROA ROE ROI ROCE NPV IRR WACC CAPM DCF PV FV CVP BEP CLV CAC SEO SEM').split(' '));
  const BUSINESS_TERM = /\b(?:statement of (?:financial position|cash flows)|cost of goods sold|return on (?:investment|assets|equity)|net present value|time value of money|gross domestic product|accounts (?:receivable|payable)|balance sheet|income statement|cash flows?|working capital|retained earnings|double[ -]entry|break[ -]even(?: point)?|accounting equation|trial balance|journal entr(?:y|ies)|(?:owner|shareholder)s?['’]s? equity|opportunity costs?|economies of scale|(?:price |income )?elasticity of (?:supply|demand)|marginal (?:cost|benefit|revenue|utility)|supply chain(?: management)?|(?:competitive|comparative) advantage|human resources?(?: management)?|market (?:segmentation|share|research|equilibrium)|marketing mix|brand equity|target market|consumer behaviou?r|corporate social responsibility|debit|credit|equity|assets|liabilities|revenue|expenses|depreciation|amorti[zs]ation|inflation)\b/gi;

  // 分录、T 形账、报表模板里的栏目缩写和占位符，以及 "30 June Year 1" 这类日期：都不是要听写的术语
  const LEDGER = new Set('dr cr ac rm bal bd cd xx xxx xxxx'.split(' '));
  const CALENDAR = new Set(`january february march april may june july august september october november december
    jan feb mar apr jun jul aug sep sept oct nov dec monday tuesday wednesday thursday friday saturday sunday
    year years month months day days date semester`.split(/\s+/));
  function splitLedger(words) {
    const parts = [[]];
    for (const w of words) { if (LEDGER.has(w.toLowerCase())) parts.push([]); else parts[parts.length - 1].push(w); }
    return parts.filter(p => p.length);
  }

  // 录音启动时同步执行。大课件分散抽取开头、中间和结尾，短课件用不完的额度留给后面的文件。
  function sampleVocabulary(raw, limit) {
    if (raw.length <= limit) return raw;
    const n = Math.floor(limit / 3), mid = Math.floor((raw.length - n) / 2);
    if (n < 40) return raw.slice(0, limit).replace(/\b[A-Za-z0-9]+$/, '');
    return [raw.slice(0, n).replace(/\b[A-Za-z0-9]+$/, ''),
      raw.slice(mid, mid + n).replace(/^[A-Za-z0-9]+|\b[A-Za-z0-9]+$/g, ''),
      raw.slice(-n).replace(/^[A-Za-z0-9]+/, '')].join('\n');
  }

  function vocabulary(texts, max = 100) {
    if (!(max > 0)) return [];
    const docs = texts.filter(t => typeof t === 'string' && t.length);
    const scores = new Map();
    let budget = 180000;
    const add = (term, priority, form = 0, key = term.toLowerCase()) => {
      if (term.length > 40 || (term !== 'IT' && STOP.has(key)) || HEADER.has(key)) return;
      const hit = scores.get(key);
      if (!hit) scores.set(key, { term, priority, form, count: 1 });
      else {
        hit.count++;
        hit.priority = Math.max(priority, hit.priority);
        if (form > hit.form) { hit.term = term; hit.form = form; }
      }
    };
    for (let i = 0; i < docs.length && budget; i++) {
      const sample = sampleVocabulary(docs[i], Math.ceil(budget / (docs.length - i)));
      budget -= sample.length;
      const text = sample.normalize('NFKC')
        .replace(/\[第\d+页\]|(?:https?:\/\/|www\.)\S+|\b[\w.+-]{1,64}@[\w.-]+/gi, '\n')
        .replace(/[‐‑‒–]/g, '-').replace(/[ \t]+/g, ' ')
        .replace(/\b(?:[A-Z]\.){2,6}/g, s => s.replace(/\./g, ''));
      // 先找缩写和正文里的全称。即使只出现一次，gross domestic product (GDP) 也要留住两种说法。
      // 同时出现 Dr 和 Cr 的才当成账页来处理。别的课件里 Dr Lim（老师的名字）、Cr Level（医学）要原样留着
      const ledgerDoc = /\bDr\b/i.test(text) && /\bCr\b/i.test(text);
      const acr = /\b(?:[A-Z][&/][A-Z]|[A-Z]\d[A-Z]|[47]Ps|[A-Z]{2,6}s?)\b/g;
      let m;
      while ((m = acr.exec(text))) {
        const abbr = m[0], base = abbr.replace(/s$/, '');
        const bracketed = text[m.index - 1] === '(' && text[acr.lastIndex] === ')';
        // XX / XXX 是报表里的占位符；A/C、B/D、C/D 和账页上的 DR、CR 是栏目缩写，都不是术语
        if ((STOP.has(base.toLowerCase()) && !(base === 'IT' && bracketed)) || /^X+$/.test(base)
          || /^(?:A\/C|[BC]\/[DF])$/.test(base) || (ledgerDoc && !bracketed && /^[DC]R$/.test(base))) continue;
        const known = BUSINESS_ACR.has(base) || /[&/\d]/.test(base);
        // 不把大写标题里的每个短词都误当缩写。SME / SMEs 同占一个位置，见过单数就优先显示单数。
        if (!known && !bracketed && (/[A-Z]{2} $/.test(text.slice(Math.max(0, m.index - 3), m.index)) || /^ [A-Z]{2}/.test(text.slice(acr.lastIndex, acr.lastIndex + 3)))) continue;
        add(abbr, bracketed ? 8 : known ? 6 : 2, abbr === base ? 4 : 3, base.toLowerCase());
        if (!bracketed || !/^[A-Z]{2,6}$/.test(base)) continue;
        const before = text.slice(Math.max(0, m.index - 80), m.index - 1).trimEnd() + ' ';
        const words = before.match(/(?:[A-Za-z-]+ ){1,9}$/)?.[0].trim().split(' ');
        if (!words) continue;
        let letters = '';
        for (let j = words.length - 1; j >= 0; j--) {
          if (/^(of|and|for|the|on|to|in)$/i.test(words[j])) continue;
          letters = words[j][0].toUpperCase() + letters;
          if (letters === base) { add(words.slice(j).join(' '), 8, 1); break; }
          if (letters.length >= base.length) break;
        }
      }
      BUSINESS_TERM.lastIndex = 0;
      while ((m = BUSINESS_TERM.exec(text))) add(m[0], m[0].includes(' ') ? 6 : 4, 1);
      // 同行标题保留连接词。去掉 Learning Objectives 这类前缀，也不拼接相邻两页。
      const phrase = /\b[A-Z][a-z]+(?:-[A-Za-z]+)?(?: (?:(?:of|and|for|the|on|to|in|&) )?[A-Z][a-z]+(?:-[A-Za-z]+)?){1,5}\b/g;
      while ((m = phrase.exec(text))) {
        const words = m[0].split(' ');
        while (words.length && (words[0] === '&' || STOP.has(words[0].toLowerCase()))) words.shift();
        while (words.length && (words[words.length - 1] === '&' || STOP.has(words[words.length - 1].toLowerCase()))) words.pop();
        // 账页上的 Dr / Cr / Ac / Rm 和 XXX 占位符不是术语：在这些词处切开，"Cr Unearned Revenue" 只留 "Unearned Revenue"
        for (const part of (ledgerDoc ? splitLedger(words) : [words.filter(w => !/^x+$/i.test(w))])) {
          while (part.length && (part[0] === '&' || STOP.has(part[0].toLowerCase()))) part.shift();
          while (part.length && (part[part.length - 1] === '&' || STOP.has(part[part.length - 1].toLowerCase()))) part.pop();
          if (part.length > 1 && !part.every(w => CALENDAR.has(w.toLowerCase())) && !part.some(w => /^[A-Z]/.test(w) && STOP.has(w.toLowerCase()))) add(part.join(' '), 4, 2);
        }
      }
      // 通用学科的长词至少出现三次。低优先级词的频率加分封顶，避免页脚挤走课堂术语。
      const word = /\b[A-Za-z]{3,}(?:-[A-Za-z]+)*\b/g;
      const run = [];
      let end = -1;
      const flush = () => {
        if (run.length === 2 && run[0] !== run[1]) add(run.join(' '), 2);
        run.length = 0;
      };
      while ((m = word.exec(text))) {
        const w = m[0].toLowerCase();
        if (w.length >= 6) add(w, 1);
        // 未收录的全小写双词术语，要求在明确的词组边界内至少出现两次，避免拼出半句话。
        const useful = w.length >= 4 && w === m[0] && !STOP.has(w);
        if (!useful || end + 1 !== m.index || text[end] !== ' ') flush();
        if (useful && run.length < 3) run.push(w);
        end = word.lastIndex;
      }
      flush();
    }
    return [...scores.values()].filter(x => x.priority >= 3 || x.count + x.priority >= 4)
      .map(x => ({ term: x.term, score: x.priority + Math.min(3, Math.log2(x.count)) }))
      .sort((a, b) => b.score - a.score).slice(0, max).map(x => x.term);
  }

  /* ---------- 判断这份材料是什么 ----------
     只看文件名和所在文件夹不够（Moodle 上经常叫 "Week 3"），所以拿到正文之后
     再按前几页的内容修正一次：比如出现 "Answer Key" 就标成参考答案。 */
  const KINDS = [
    { id: 'answer', label: '参考答案', name: /\b(answer|answers|solution|solutions|suggested|worked\s+answers?)\b/i, body: /\b(answer key|solutions?\b|suggested answers?|marking guide)\b/i },
    { id: 'exam', label: '考试', name: /\b(exam|mid-?term|final\s+test|test\s+\d|quiz)\b/i, body: /\b(instructions to candidates|examination|duration:?\s*\d+\s*minutes)\b/i },
    { id: 'tutorial', label: '练习题', name: /\b(tutorial|workshop|exercise|practice|problem\s+set|review\s+questions?|questions?)\b/i, body: /\b(question\s*1\b|attempt all|exercise\s*\d)\b/i },
    { id: 'assignment', label: '作业', name: /\b(assignment|homework|task\s*\d|project|group work)\b/i, body: /\b(submission|due date|word limit|assessment task)\b/i },
    { id: 'reading', label: '阅读材料', name: /\b(reading|readings|chapter|textbook|article|case\s+study)\b/i, body: /\b(journal|article|chapter\s*\d)\b/i },
    { id: 'guide', label: '课程说明', name: /\b(unit\s+guide|syllabus|outline|handbook|schedule|course\s+information)\b/i, body: /\b(learning outcomes|assessment\s+overview|unit\s+schedule)\b/i },
    { id: 'slides', label: '课件', name: /\b(slides?|lecture|notes?|week\s*\d|topic\s*\d)\b/i, body: /\b(lecture|slide|learning objectives)\b/i },
    { id: 'video', label: '视频', name: /\b(video|recording|webinar|youtube|vimeo|lecture\s+capture)\b/i, body: null },
    { id: 'link', label: '链接', name: /\bhttps?:\/\//i, body: null },
  ];
  function classify(name, folder, text) {
    const hay = `${folder || ''} ${name || ''}`;
    const body = String(text || '').slice(0, 4000);
    for (const k of KINDS) {
      if (k.name && k.name.test(hay)) return { id: k.id, label: k.label };
      if (k.body && body && k.body.test(body)) return { id: k.id, label: k.label };
    }
    return { id: 'file', label: '' };
  }
  /* 链接属于哪一类：能直接播放的还是外链 */
  function linkInfo(url) {
    const u = String(url || '');
    if (/(?:youtube\.com|youtu\.be)/i.test(u)) {
      const m = u.match(/(?:v=|youtu\.be\/|embed\/|shorts\/)([\w-]{6,})/);
      return { provider: 'youtube', id: m ? m[1] : '', label: 'YouTube' };
    }
    if (/vimeo\.com/i.test(u)) { const m = u.match(/vimeo\.com\/(\d+)/); return { provider: 'vimeo', id: m ? m[1] : '', label: 'Vimeo' }; }
    if (/(echo360|panopto|kaltura|mediaspace|zoom\.us)/i.test(u)) return { provider: 'video', id: '', label: '课堂录像' };
    if (/learning\.monash\.edu/i.test(u)) return { provider: 'moodle', id: '', label: 'Moodle 页面' };
    return { provider: 'web', id: '', label: '网页' };
  }

  return { fromFile, pageImages, unzipFiles, isSupported, vocabulary, ext, MIME, classify, linkInfo };
})();
