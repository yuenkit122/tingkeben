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
  const STOP = new Set(('the a an and or of to in on for with by from as at is are was were be been this that these those it its into than then which who what when where how why can will may must should would could not no yes all any each more most other some such only own same so very just also about over under after before between through during without within upon per via our your their his her they them we you i he she us using use used based include includes including example examples chapter week lecture slide slides page topic unit learning objectives objective understand explain describe identify discuss overview summary introduction conclusion question questions answer answers figure table source copyright monash university malaysia').split(' '));

  function vocabulary(texts, max = 100) {
    const score = new Map();
    const add = (t, w) => { const k = t.trim(); if (k.length < 3 || k.length > 40) return; score.set(k, (score.get(k) || 0) + w); };
    for (const raw of texts) {
      const text = raw.replace(/\[第\d+页\]/g, ' ');
      // 连续大写开头的词组：Double Entry, Statement of Financial Position
      // 只在同一行里找词组（跨行拼起来的不算）
      const phraseRe = /\b([A-Z][a-z]+(?:[ \t]+(?:of|and|the|&)?[ \t]*[A-Z][a-z]+){1,4})\b/g;
      let m;
      while ((m = phraseRe.exec(text))) {
        const words = m[1].split(/[ \t]+/);
        if (STOP.has(words[words.length - 1].toLowerCase())) continue;
        add(m[1].replace(/[ \t]+/g, ' '), 3);
      }
      // 缩写：GST, SME, IFRS
      const acr = /\b([A-Z]{2,6}s?)\b/g;
      const notAcr = ['THE', 'AND', 'FOR', 'PAGE', 'NOTE', 'NOT', 'ARE', 'YOU', 'ALL', 'BUT'];
      while ((m = acr.exec(text))) if (!notAcr.includes(m[1])) add(m[1], 2);
      // 常见长词
      const words = text.toLowerCase().match(/[a-z][a-z-]{5,}/g) || [];
      for (const w of words) if (!STOP.has(w)) add(w, 1);
    }
    return [...score.entries()]
      .filter(([k, v]) => v >= 3)
      .sort((a, b) => b[1] - a[1])
      .slice(0, max)
      .map(([k]) => k);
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
