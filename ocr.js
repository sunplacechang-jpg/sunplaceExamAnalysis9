"use strict";
/* 本機辨識引擎。照片只在瀏覽器內處理。
   流程：EXIF 轉正 → 方向判斷 → 多版本前處理 → 找表頭或使用者指定欄位 → 依座標配對列與欄 → 逐格辨識。 */
const OCR = (() => {
  const CFG = window.APP_CONFIG || {};
  const GRADES = ["A++", "A+", "A", "B++", "B+", "B", "C"];
  const make = (w, h) => { const c = document.createElement("canvas"); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };
  const ctx = c => c.getContext("2d", { willReadFrequently: true });
  const free = c => { if (c) c.width = c.height = 1; };
  const fail = (kind, message) => Object.assign(new Error(message), { kind });

  /* ---- 取消 ---- */
  let cancelled = false, rejectCancel = null;
  const check = () => { if (cancelled) throw fail("cancel", "已取消"); };
  const guard = promise => new Promise((ok, no) => { rejectCancel = no; promise.then(ok, no); });
  function cancel() {
    cancelled = true;
    if (rejectCancel) rejectCancel(fail("cancel", "已取消"));
    dispose();
  }
  const reset = () => { cancelled = false; };

  /* ---- 載入影像 ---- */
  async function loadImage(source) {
    let bmp = null, url = null;
    try {
      try { bmp = await createImageBitmap(source, { imageOrientation: "from-image" }); } // 依 EXIF 轉正
      catch (e) { url = URL.createObjectURL(source); bmp = new Image(); bmp.src = url; await bmp.decode(); }
      const w = bmp.width, h = bmp.height, long = Math.max(w, h);
      const k = Math.min(3000 / long, Math.max(1, 2000 / long));
      const c = make(w * k, h * k), x = ctx(c);
      x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height); x.drawImage(bmp, 0, 0, c.width, c.height);
      return c;
    } catch (e) { throw fail("image", "瀏覽器無法開啟這張圖片（HEIC 請改存成 JPG）"); }
    finally { if (bmp && bmp.close) bmp.close(); if (url) URL.revokeObjectURL(url); }
  }
  const toBlob = c => new Promise((ok, no) => c.toBlob(b => b ? ok(b) : no(fail("image", "記憶體不足，請關閉其他分頁後重試")), "image/jpeg", 0.93));
  function turn(c, quarter) {
    const q = ((quarter % 4) + 4) % 4, out = make(q % 2 ? c.height : c.width, q % 2 ? c.width : c.height), x = ctx(out);
    x.translate(out.width / 2, out.height / 2); x.rotate(q * Math.PI / 2); x.drawImage(c, -c.width / 2, -c.height / 2);
    return out;
  }
  function cropCanvas(c, [x0, y0, x1, y1]) {
    const w = (x1 - x0) * c.width, h = (y1 - y0) * c.height, k = Math.min(3, Math.max(1, 2000 / Math.max(w, h)));
    const out = make(w * k, h * k); ctx(out).drawImage(c, x0 * c.width, y0 * c.height, w, h, 0, 0, out.width, out.height);
    return out;
  }

  /* ---- PDF ---- */
  async function openPdf(file) {
    if (!window.pdfjsLib) throw fail("load", "PDF 元件載入失敗，請檢查網路後重新整理");
    pdfjsLib.GlobalWorkerOptions.workerSrc = CFG.pdfWorker;
    let doc;
    try { doc = await pdfjsLib.getDocument({ data: await file.arrayBuffer(), cMapUrl: CFG.pdfAssets + "cmaps/", cMapPacked: true, standardFontDataUrl: CFG.pdfAssets + "standard_fonts/" }).promise; }
    catch (e) { throw fail("image", "PDF 無法開啟（可能損壞或有密碼）"); }
    const count = Math.min(doc.numPages, 20);
    return {
      count, cut: doc.numPages > 20,
      async page(i) {
        const pg = await doc.getPage(i + 1), v1 = pg.getViewport({ scale: 1 });
        const vp = pg.getViewport({ scale: 2800 / Math.max(v1.width, v1.height) });
        const words = (await pg.getTextContent()).items.filter(t => t.str.trim()).map(t => {
          const [a, b] = vp.convertToViewportPoint(t.transform[4], t.transform[5]);
          const w = t.width * vp.scale, h = (t.height || 10) * vp.scale;
          return { text: t.str, x0: a, x1: a + w, y0: b - h, y1: b, conf: 100 };
        });
        const canvas = make(vp.width, vp.height);
        await pg.render({ canvasContext: ctx(canvas), viewport: vp }).promise;
        return { words, canvas };
      }
    };
  }

  /* ---- 前處理 ---- */
  function grayOf(src) {
    const W = src.width, H = src.height, d = ctx(src).getImageData(0, 0, W, H).data, g = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) g[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10 | 0;
    return { g, W, H };
  }
  function boxMean(g, W, H, r) {
    const S = new Float64Array((W + 1) * (H + 1)), out = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) { let row = 0; for (let x = 0; x < W; x++) { row += g[y * W + x]; S[(y + 1) * (W + 1) + x + 1] = S[y * (W + 1) + x + 1] + row; } }
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const a = Math.max(0, x - r), b = Math.min(W, x + r + 1), c = Math.max(0, y - r), d = Math.min(H, y + r + 1);
      out[y * W + x] = (S[d * (W + 1) + b] - S[c * (W + 1) + b] - S[d * (W + 1) + a] + S[c * (W + 1) + a]) / ((b - a) * (d - c));
    }
    return out;
  }
  /* 增強：去雜訊、去除陰影、拉高局部對比 */
  function enhance({ g, W, H }) {
    const n = new Uint8Array(g);
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const i = y * W + x; n[i] = (g[i] * 4 + g[i - 1] + g[i + 1] + g[i - W] + g[i + W]) / 8; }
    const bg = boxMean(n, W, H, Math.max(20, W / 50 | 0)), out = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) out[i] = Math.max(0, Math.min(255, 255 - (1 - n[i] / Math.max(1, bg[i])) * 420));
    return { g: out, W, H };
  }
  function threshold({ g, W, H }, offset) {
    const mean = boxMean(g, W, H, Math.max(15, W / 70 | 0)), b = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) b[i] = g[i] < mean[i] - offset ? 1 : 0;
    return { b, W, H };
  }
  function grayCanvas({ g, W, H }) {
    const c = make(W, H), x = ctx(c), im = x.createImageData(W, H);
    for (let i = 0; i < W * H; i++) { im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = g[i]; im.data[i * 4 + 3] = 255; }
    x.putImageData(im, 0, 0); return c;
  }
  const binCanvas = ({ b, W, H }) => grayCanvas({ g: Uint8Array.from(b, v => v ? 0 : 255), W, H });
  function skewAngle({ b, W, H }) {
    const pts = []; for (let y = 0; y < H; y += 3) for (let x = 0; x < W; x += 3) if (b[y * W + x]) pts.push(x, y);
    let best = 0, score = -1;
    for (let deg = -8; deg <= 8; deg += 0.25) {
      const t = Math.tan(deg * Math.PI / 180), bins = new Float64Array(H + W);
      for (let i = 0; i < pts.length; i += 2) bins[Math.max(0, Math.round((pts[i + 1] - pts[i] * t + W / 2) / 3))]++;
      let s = 0; for (const v of bins) s += v * v;
      if (s > score) { score = s; best = deg; }
    }
    return best;
  }
  function rotate(c, deg) {
    const out = make(c.width, c.height), x = ctx(out);
    x.fillStyle = "#fff"; x.fillRect(0, 0, c.width, c.height);
    x.translate(c.width / 2, c.height / 2); x.rotate(-deg * Math.PI / 180); x.drawImage(c, -c.width / 2, -c.height / 2);
    return out;
  }
  /* 只清除「很長」的直線；短筆畫（含加號）一律保留。回傳表格線範圍 */
  function removeLines(bin) {
    const { b, W, H } = bin, minH = Math.max(110, W * 0.055 | 0), minV = Math.max(100, H * 0.055 | 0), kill = [];
    const box = [W, H, 0, 0];
    const mark = (i) => { kill.push(i); const x = i % W, y = i / W | 0; box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y); box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y); };
    // 允許上下（左右）偏移 1px，略歪或有透視的格線也能清掉
    const hz = (x, y) => b[y * W + x] || (y > 0 && b[(y - 1) * W + x]) || (y < H - 1 && b[(y + 1) * W + x]);
    const vt = (x, y) => b[y * W + x] || (x > 0 && b[y * W + x - 1]) || (x < W - 1 && b[y * W + x + 1]);
    for (let y = 0; y < H; y++) for (let x = 0, s = 0; x <= W; x++) if (x === W || !hz(x, y)) { if (x - s > minH) for (let i = s; i < x; i++) if (b[y * W + i]) mark(y * W + i); s = x + 1; }
    for (let x = 0; x < W; x++) for (let y = 0, s = 0; y <= H; y++) if (y === H || !vt(x, y)) { if (y - s > minV) for (let i = s; i < y; i++) if (b[i * W + x]) mark(i * W + x); s = y + 1; }
    for (const i of kill) b[i] = 0;
    return box[2] - box[0] > W * 0.4 && box[3] - box[1] > H * 0.15 ? [box[0] / W, box[1] / H, box[2] / W, box[3] / H] : null;
  }

  /* ---- 連通區塊 ---- */
  function components(bin) {
    const { b, W, H } = bin, seen = new Uint8Array(W * H), out = [];
    for (let s = 0; s < W * H; s++) {
      if (!b[s] || seen[s]) continue;
      const stack = [s], px = []; seen[s] = 1;
      let a = W, c = 0, t = H, d = 0;
      while (stack.length) {
        const p = stack.pop(), qx = p % W, qy = p / W | 0; px.push(p);
        if (qx < a) a = qx; if (qx > c) c = qx; if (qy < t) t = qy; if (qy > d) d = qy;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = qx + dx, ny = qy + dy, n = ny * W + nx;
          if (nx >= 0 && nx < W && ny >= 0 && ny < H && b[n] && !seen[n]) { seen[n] = 1; stack.push(n); }
        }
      }
      const w = c - a + 1, h = d - t + 1;
      if (px.length > 8 && h > 3 && w > 2 && h < 200 && w < 500) out.push({ x0: a, x1: c + 1, y0: t, y1: d + 1, w, h, cx: (a + c) / 2, cy: (t + d) / 2, px });
    }
    return out;
  }
  const bounds = cs => [Math.min(...cs.map(c => c.x0)), Math.min(...cs.map(c => c.y0)), Math.max(...cs.map(c => c.x1)), Math.max(...cs.map(c => c.y1))];
  const median = a => a.length ? [...a].sort((x, y) => x - y)[a.length >> 1] : 0;
  function crop(cs, W, height) {
    const [x0, y0, x1, y1] = bounds(cs), raw = make(x1 - x0, y1 - y0), rx = ctx(raw); rx.fillStyle = "#000";
    for (const c of cs) for (const p of c.px) rx.fillRect(p % W - x0, (p / W | 0) - y0, 1, 1);
    const k = height / raw.height, out = make(raw.width * k + 40, height + 40), o = ctx(out);
    o.fillStyle = "#fff"; o.fillRect(0, 0, out.width, out.height); o.drawImage(raw, 20, 20, raw.width * k, height);
    return out;
  }
  function isPlus(c, W) {
    if (c.w / c.h < 0.6 || c.w / c.h > 1.6 || c.w < 6) return false;
    let corner = 0; const rows = new Array(c.h).fill(0), cols = new Array(c.w).fill(0);
    for (const p of c.px) {
      const x = p % W - c.x0, y = (p / W | 0) - c.y0; rows[y]++; cols[x]++;
      if ((x < c.w * 0.25 || x >= c.w * 0.75) && (y < c.h * 0.25 || y >= c.h * 0.75)) corner++;
    }
    const mid = a => Math.max(...a.slice(a.length * 0.25 | 0, Math.ceil(a.length * 0.75)));
    return corner / c.px.length < 0.08 && mid(rows) >= c.w * 0.8 && mid(cols) >= c.h * 0.8;
  }

  /* ---- Tesseract（重複使用同一組 Worker） ---- */
  let workers = null, onModel = () => {};
  async function getWorkers() {
    if (workers) return workers;
    if (!window.Tesseract) throw fail("load", "辨識套件 tesseract.js 載入失敗。請檢查網路，或學校網路是否封鎖 cdn.jsdelivr.net");
    const t = CFG.tesseract, made = [];
    try {
      for (const lang of ["chi_tra", "eng"]) {
        const logger = m => onModel(m, lang);
        try {
          made.push(await guard(Tesseract.createWorker(lang, 1, { workerPath: t.workerPath, corePath: t.corePath, langPath: t.langPath[lang], logger })));
        } catch (e) { // 指定網址失敗時，改用套件預設網址再試一次
          if (e.kind) throw e;
          made.push(await guard(Tesseract.createWorker(lang, 1, { logger })));
        }
        check();
      }
    } catch (e) {
      made.forEach(w => w.terminate && w.terminate());
      if (e.kind === "cancel") throw e;
      throw fail("load", "語言模型或辨識核心下載失敗：" + String(e && e.message || e).slice(0, 120));
    }
    return (workers = { zh: made[0], en: made[1] });
  }
  function dispose() { if (workers) { for (const w of Object.values(workers)) if (w.terminate) w.terminate(); workers = null; } }
  async function read(which, image, psm, white = "") {
    check();
    const w = (await getWorkers())[which];
    try {
      await guard(w.setParameters({ tessedit_pageseg_mode: String(psm), tessedit_char_whitelist: white, user_defined_dpi: "300" }));
      return (await guard(w.recognize(image))).data;
    } catch (e) {
      if (e.kind) throw e;
      dispose(); throw fail("ocr", "OCR 執行失敗（可能記憶體不足）：" + String(e && e.message || e).slice(0, 120));
    }
  }
  const wordsOf = data => (data.words || []).map(w => ({ text: w.text, conf: w.confidence ?? w.c ?? 0, ...w.bbox }));

  /* ---- 表頭 ---- */
  const COLS = [["no", /座號|座位|號碼/], ["name", /姓名/], [0, /國文|國語|^國$/], [1, /數學|^數$/], [2, /英語|英文|^英$/], [3, /社會|^社$/], [4, /自然|^自$/], ["w", /寫作|作文/]];
  const LOOSE = { 0: /國/, 1: /數/, 2: /英/, 3: /社/, 4: /自/ };
  function lines(words) {
    const out = [];
    for (const w of [...words].sort((a, b) => a.y0 + a.y1 - b.y0 - b.y1)) {
      const cy = (w.y0 + w.y1) / 2, h = w.y1 - w.y0;
      const l = out.find(l => Math.abs(l.cy - cy) < Math.max(l.h, h) * 0.6);
      if (l) l.words.push(w); else out.push({ cy, h, words: [w] });
    }
    for (const l of out) l.words.sort((a, b) => a.x0 - b.x0);
    return out.sort((a, b) => a.cy - b.cy);
  }
  const chars = ws => ws.flatMap(w => [...w.text.replace(/\s/g, "")].map((ch, i, all) => ({ ch, x: w.x0 + (w.x1 - w.x0) * (i + 0.5) / all.length, y0: w.y0, y1: w.y1 })));
  function withRanges(cols) {
    cols.sort((a, b) => a.x - b.x);
    const gaps = cols.slice(1).map((c, i) => c.x - cols[i].x), gap = median(gaps) || 200;
    cols.forEach((c, i) => { c.x0 = i ? (cols[i - 1].x + c.x) / 2 : c.x - gap * 0.55; c.x1 = i < cols.length - 1 ? (cols[i + 1].x + c.x) / 2 : c.x + gap * 0.55;
      if (typeof c.key === "number") { c.x0 = Math.max(c.x0, c.x - gap * 0.65); c.x1 = Math.min(c.x1, c.x + gap * 0.65); } }); // 漏掉鄰欄時不把別科併進來
    return cols;
  }
  /* 表頭可能分兩行、科目順序不固定：合併相鄰行後依字找欄位 */
  function findHeader(words) {
    const ls = lines(words);
    let best = null;
    for (let i = 0; i < ls.length; i++) {
      const group = ls.slice(i, i + 3).filter(l => l.cy - ls[i].cy < ls[i].h * 2.6);
      for (let n = 1; n <= group.length; n++) {
        const cs = group.slice(0, n).map(l => chars(l.words)); // 每行各自比對
        const cols = [];
        for (const [key, re] of COLS) {
          let hit = null;
          for (const line of cs) {
            const text = line.map(c => c.ch).join(""), m = text.match(re);
            if (m) { const part = line.slice(m.index, m.index + m[0].length); hit = { key, x: part.reduce((a, c) => a + c.x, 0) / part.length, y1: Math.max(...part.map(c => c.y1)) }; break; }
          }
          if (!hit && LOOSE[key]) for (const line of cs) { const c = line.find(c => LOOSE[key].test(c.ch)); if (c) { hit = { key, x: c.x, y1: c.y1 }; break; } }
          if (hit) cols.push(hit);
        }
        const subjects = cols.filter(c => typeof c.key === "number").length;
        if (subjects >= 3 && (!best || cols.length > best.cols.length)) best = { cols, subjects };
      }
    }
    if (!best) return null;
    return { y: Math.max(...best.cols.map(c => c.y1)), cols: withRanges(best.cols), subjects: best.subjects };
  }

  /* 不同影像版本各自漏掉的表頭字，在同一座標系中互相補齊 */
  function mergeHeader(a, b) {
    if (Math.abs(a.y - b.y) > 60) return a;
    const gap = median(a.cols.slice(1).map((c, i) => c.x - a.cols[i].x));
    const cols = a.cols.map(c => ({ ...c }));
    for (const c of b.cols) if (!cols.some(d => d.key === c.key || Math.abs(d.x - c.x) < gap * 0.5)) cols.push({ ...c });
    return { y: Math.max(a.y, b.y), cols: withRanges(cols), subjects: cols.filter(c => typeof c.key === "number").length };
  }

  /* ---- 依座標配對列與欄 ---- */
  function columnItems(comps, col, fromY) {
    const inside = comps.filter(c => c.cx >= col.x0 && c.cx < col.x1 && c.y0 > fromY).sort((a, b) => a.cy - b.cy);
    const items = [];
    for (const c of inside) {
      const it = items[items.length - 1];
      if (it && c.y0 < it.y1 - Math.min(c.h, it.y1 - it.y0) * 0.35) { it.cs.push(c); it.y0 = Math.min(it.y0, c.y0); it.y1 = Math.max(it.y1, c.y1); }
      else items.push({ cs: [c], y0: c.y0, y1: c.y1 });
    }
    for (const it of items) it.cy = (it.y0 + it.y1) / 2;
    return items.filter(it => it.y1 - it.y0 > 9);
  }
  function rowsFrom(comps, header) {
    const cols = header.cols.map(c => ({ ...c, items: columnItems(comps, c, header.y + 2) }));
    const subj = cols.filter(c => typeof c.key === "number" && c.items.length);
    if (!subj.length) return { cols, rows: [] };
    const anchor = subj.reduce((a, b) => b.items.length > a.items.length ? b : a), ai = cols.indexOf(anchor);
    const h = median(anchor.items.map(i => i.y1 - i.y0));
    const pitch = median(anchor.items.slice(1).map((it, i) => it.cy - anchor.items[i].cy)) || h * 2;
    const rows = anchor.items.filter(it => it.y1 - it.y0 > h * 0.6 && it.y1 - it.y0 < h * 1.8).map(a => {
      const cells = new Map([[anchor.key, a]]);
      for (const step of [-1, 1]) {
        let y = a.cy;
        for (let i = ai + step; i >= 0 && i < cols.length; i += step) { // 沿相鄰欄追蹤，容許傾斜
          const near = cols[i].items.filter(it => Math.abs(it.cy - y) < pitch * 0.45).sort((p, q) => Math.abs(p.cy - y) - Math.abs(q.cy - y))[0];
          if (near) { cells.set(cols[i].key, near); y = near.cy; }
        }
      }
      return { cells, cy: a.cy, h };
    });
    return { cols, rows: rows.filter(r => [...r.cells.keys()].filter(k => typeof k === "number").length >= Math.min(2, subj.length)) };
  }
  function clusters(cs, gap) {
    const out = [];
    for (const c of [...cs].sort((a, b) => a.x0 - b.x0)) {
      const g = out[out.length - 1];
      if (g && c.x0 - g.x1 < gap) { g.cs.push(c); g.x1 = Math.max(g.x1, c.x1); } else out.push({ cs: [c], x1: c.x1 });
    }
    return out.map(g => g.cs);
  }
  /* 一群區塊 → 一個等級。回傳 null 代表不像等級；v 為空代表有歧義 */
  async function gradeOf(cs, W) {
    const tall = Math.max(...cs.map(c => c.h));
    let plus = 0, odd = 0; const rest = [];
    for (const c of cs) {
      if (c.h < tall * 0.85 && isPlus(c, W)) plus++;
      else if (c.h >= tall * 0.7) rest.push(c);
      else if (c.h > tall * 0.25) odd++;
    }
    if (rest.length !== 1 || rest[0].w > rest[0].h * 1.25) return rest.length === 1 ? { v: "", low: true, why: "字母與加號可能黏在一起" } : null;
    const img = crop(rest, W, 48);
    let data, letter = "";
    for (const psm of [10, 8, 13]) { data = await read("en", img, psm, "ABC"); if ((letter = (data.text.match(/[ABC]/) || [""])[0])) break; }
    free(img);
    if (!letter) return null;
    if (plus > 2 || odd || (letter === "C" && plus)) return { v: "", low: true, why: "加號數量不確定" };
    const v = letter + "+".repeat(plus);
    return { v, low: data.confidence < 60 };
  }
  async function gradeCell(item, W) {
    if (!item) return { v: "", low: true };
    const h = item.y1 - item.y0;
    // 同一欄可能還有分數或題數，逐群找出像等級的那一群
    const found = [];
    for (const g of clusters(item.cs, h * 0.42)) { const r = await gradeOf(g, W); if (r) found.push(r); }
    const good = found.filter(f => f.v);
    return good.length === 1 && found.length === 1 ? good[0] : good.length === 1 ? { v: good[0].v, low: true } : { v: "", low: true, why: found[0] && found[0].why };
  }
  async function textCell(item, W, kind) {
    if (!item) return { v: "", low: true };
    const img = crop(item.cs, W, kind === "name" ? 64 : 48);
    let v = "", data;
    for (const psm of kind === "name" ? [8, 7] : [7, 10, 8, 13]) {
      data = await read(kind === "name" ? "zh" : "en", img, psm, kind === "name" ? "" : "0123456789");
      v = kind === "name" ? data.text.replace(/[^\u4e00-\u9fff·A-Za-z]/g, "") : data.text.replace(/\D/g, "");
      if (v) break;
    }
    free(img);
    return { v, low: kind === "name" || !v || data.confidence < 75 };
  }
  async function readRows(canvas, comps, comps2, header, report) {
    const main = rowsFrom(comps, header), alt = rowsFrom(comps2, header), out = [];
    for (let i = 0; i < main.rows.length; i++) {
      report("解析第 " + (i + 1) + "/" + main.rows.length + " 列", 0.55 + 0.45 * i / main.rows.length);
      const row = main.rows[i], other = alt.rows.find(r => Math.abs(r.cy - row.cy) < row.h * 0.6);
      const r = { no: "", name: "", g: ["", "", "", "", ""], w: null, low: { g: [true, true, true, true, true], no: true, name: true, w: true }, hints: [] };
      for (const col of main.cols) {
        const item = row.cells.get(col.key);
        if (typeof col.key === "number") {
          let a = await gradeCell(item, canvas.width);
          // 不確定時換一個二值化版本比對；兩者衝突就留空
          if ((!a.v || a.low) && other) {
            const b = await gradeCell(other.cells.get(col.key), canvas.width);
            if (a.v && b.v && a.v !== b.v) a = { v: "", low: true, why: "可能是 " + a.v + " 或 " + b.v };
            else if (!a.v && b.v && !a.why) a = { v: b.v, low: true };
          }
          r.g[col.key] = a.v; r.low.g[col.key] = a.low;
          if (a.why) r.hints.push(["國文", "數學", "英語", "社會", "自然"][col.key] + "：" + a.why);
        } else if (col.key === "w") {
          const a = await textCell(item, canvas.width, "num"); r.w = /^[0-6]$/.test(a.v) ? +a.v : null; r.low.w = a.low || r.w === null;
        } else { const a = await textCell(item, canvas.width, col.key === "name" ? "name" : "num"); r[col.key] = a.v; r.low[col.key] = a.low; }
      }
      const cells = [...row.cells.values()].flatMap(c => c.cs), [x0, y0, x1, y1] = bounds(cells);
      const sx = Math.max(0, x0 - 10), sy = Math.max(0, y0 - 8), sw = Math.min(canvas.width, x1 + 10) - sx, sh = Math.min(canvas.height, y1 + 8) - sy;
      const k = Math.min(1, 90 / sh), s = make(sw * k, sh * k); ctx(s).drawImage(canvas, sx, sy, sw, sh, 0, 0, s.width, s.height);
      r.img = s.toDataURL("image/jpeg", 0.8); free(s);
      out.push(r);
    }
    // 漏讀座號：前後差 2 時補中間值，仍標黃
    for (let i = 1; i < out.length - 1; i++) if (!out[i].no && +out[i - 1].no && +out[i + 1].no - +out[i - 1].no === 2) out[i].no = String(+out[i - 1].no + 1);
    return out;
  }
  /* 直式個人成績單：每科一列 */
  async function slip(canvas, comps, words, report) {
    const r = { no: "", name: "", g: ["", "", "", "", ""], w: null, low: { g: [true, true, true, true, true], no: true, name: true, w: true }, hints: [] };
    let found = 0;
    const SUBJ = [/^[^\u4e00-\u9fff]*國(文|語)/, /^[^\u4e00-\u9fff]*數學/, /^[^\u4e00-\u9fff]*英(語|文)/, /^[^\u4e00-\u9fff]*社會/, /^[^\u4e00-\u9fff]*自然/];
    for (const l of lines(words)) {
      const cs = chars(l.words), text = cs.map(c => c.ch).join("");
      const no = text.match(/座號[:：]?(\d{1,3})/), name = text.match(/姓名[:：]?([\u4e00-\u9fff]{2,4}?)(?=座|班|學|$|[^\u4e00-\u9fff])/);
      if (no) r.no = no[1];
      if (name) r.name = name[1];
      const i = SUBJ.findIndex(re => re.test(text)), writing = /寫作|作文/.test(text);
      if (i < 0 && !writing) continue;
      const label = cs.find(c => /[文學語會然作]/.test(c.ch)); if (!label) continue;
      const h = label.y1 - label.y0;
      const right = comps.filter(c => c.x0 > label.x + h * 0.8 && c.cy > label.y0 - 4 && c.cy < label.y1 + 4);
      for (const g of clusters(right, h * 0.6)) {
        if (writing) { const a = await textCell({ cs: g }, canvas.width, "num"); if (/^[0-6]$/.test(a.v)) { r.w = +a.v; r.low.w = a.low; break; } }
        else { const a = await gradeOf(g, canvas.width); if (a && a.v) { r.g[i] = a.v; r.low.g[i] = a.low; found++; break; } }
      }
      report("解析各科", 0.8);
    }
    return found >= 3 ? [r] : [];
  }

  /* ---- 方向判斷 ---- */
  const keywords = text => (text.replace(/\s/g, "").match(/座|號|姓|名|國|文|數|學|英|語|社|會|自|然|寫|作|成|績|模|考|班/g) || []).length;
  async function orient(canvas, report) {
    const k = Math.min(1, 1800 / Math.max(canvas.width, canvas.height));
    const small = make(canvas.width * k, canvas.height * k); ctx(small).drawImage(canvas, 0, 0, small.width, small.height);
    let best = { q: 0, score: -1 };
    for (const q of [0, 1, 3, 2]) {
      report("判斷方向", 0.1);
      const t = turn(small, q), data = await read("zh", t, 11); free(t);
      // 只有方向正確時，表頭字才會排成同一橫列
      const head = findHeader(wordsOf(data));
      const score = (head ? head.cols.length * 1000 : 0) + keywords(data.text || "") * (data.confidence || 1) / 100;
      if (score > best.score) best = { q, score };
      if (head && head.subjects >= 4) break;
    }
    free(small);
    return best.q;
  }

  /* ---- 主流程 ----
     opts.columns：使用者在圖上點選的欄位 [{key,x,y}]（0~1 比例）
     opts.noOrient：使用者已手動旋轉或裁切 */
  async function recognize(input, report, opts = {}) {
    const diag = { words: [], text: "", steps: [], tableBox: null };
    onModel = (m, lang) => { if (m.status !== "recognizing text") report("載入" + (lang === "eng" ? "英數" : "中文") + "模型（第一次較久）", 0.02 + 0.08 * (m.progress || 0)); };
    report("載入辨識元件", 0.02); await getWorkers(); check();
    let canvas = input;
    if (!opts.columns && !opts.noOrient) {
      const q = await orient(canvas, report);
      if (q) { canvas = turn(canvas, q); diag.steps.push("自動旋轉 " + q * 90 + " 度"); }
    }
    report("影像處理：灰階與增強", 0.15); await new Promise(r => setTimeout(r, 30));
    let gray = grayOf(canvas);
    if (!opts.columns) { // 使用者點欄位時不可改變座標
      const deg = skewAngle(threshold(gray, 14));
      if (Math.abs(deg) >= 0.25) { canvas = rotate(canvas, deg); gray = grayOf(canvas); diag.steps.push("校正傾斜 " + deg.toFixed(2) + " 度"); }
    }
    const enh = enhance(gray);
    report("影像處理：二值化", 0.2); await new Promise(r => setTimeout(r, 30)); check();
    const bin = threshold(enh, 45), bin2 = threshold(gray, 12);
    diag.tableBox = removeLines(bin); removeLines(bin2);
    const comps = components(bin), comps2 = components(bin2);
    const done = rows => ({ rows, canvas, diag });

    if (opts.columns) {
      const h = median(comps.map(c => c.h).filter(v => v > 10)) || 30;
      const cols = opts.columns.map(c => ({ key: c.key, x: c.x * canvas.width, y: c.y * canvas.height }));
      const header = { y: Math.max(...cols.map(c => c.y)) + h * 0.7, cols: withRanges(cols) };
      diag.steps.push("使用手動指定欄位");
      const rows = await readRows(canvas, comps, comps2, header, report);
      if (!rows.length) throw Object.assign(fail("parse", "指定欄位下方找不到資料列。請點「表頭」的位置，並確認至少指定了科目欄"), { diag });
      return done(rows);
    }

    const variants = [["增強影像", () => grayCanvas(enh), 6], ["二值化影像", () => binCanvas(bin), 11], ["原始影像", () => { const c = make(canvas.width, canvas.height); ctx(c).drawImage(canvas, 0, 0); return c; }, 3]];
    let best = null, header = null, bestWords = [];
    for (let i = 0; i < variants.length; i++) {
      const [label, build, psm] = variants[i];
      report("OCR：" + label + "（" + (i + 1) + "/" + variants.length + "）", 0.25 + i * 0.1);
      const image = build(), data = await read("zh", image, psm); free(image);
      const words = wordsOf(data), head = findHeader(words);
      diag.steps.push(label + "：" + words.length + " 段文字，表頭" + (head ? "找到 " + head.subjects + " 科" : "未找到"));
      if (words.length > bestWords.length && !header) { bestWords = words; diag.text = data.text; }
      if (head) {
        if (!header || head.cols.length > header.cols.length) { const old = header; header = head; bestWords = words; diag.text = data.text; if (old) header = mergeHeader(header, old); }
        else header = mergeHeader(header, head);
      }
      if (header && header.cols.length >= 8) break;
    }
    // 表頭缺科目：只放大表頭那一橫條再讀一次
    if (header && header.subjects < 5) {
      const h = median(comps.map(c => c.h).filter(v => v > 10)) || 30, top = Math.max(0, header.y - h * 2), height = Math.min(canvas.height - top, h * 2.6);
      for (const [build, psm] of [[() => grayCanvas(enh), 6], [() => binCanvas(bin), 6], [() => grayCanvas(gray), 11]]) {
        report("重新讀取表頭", 0.52);
        const full = build(), band = make(full.width * 1.5, height * 1.5);
        ctx(band).drawImage(full, 0, top, full.width, height, 0, 0, band.width, band.height); free(full);
        const data = await read("zh", band, psm); free(band);
        const words = wordsOf(data).map(w => ({ ...w, x0: w.x0 / 1.5, x1: w.x1 / 1.5, y0: w.y0 / 1.5 + top, y1: w.y1 / 1.5 + top }));
        const head = findHeader(words);
        if (head) header = mergeHeader(header, head);
        if (header.subjects >= 5) break;
      }
    }
    diag.words = bestWords;
    if (bestWords.map(w => w.text).join("").length < 6) throw Object.assign(fail("notext", "圖片中讀不到文字。請確認照片清楚、不反光，且文字是正的"), { diag });
    if (header) {
      if (header.subjects < 5) diag.steps.push("表頭只認出 " + header.subjects + " 科，其餘科目需手動指定欄位");
      best = await readRows(canvas, comps, comps2, header, report);
    }
    if (!best || !best.length) best = await slip(canvas, comps, bestWords, report);
    if (!best.length) throw Object.assign(fail("parse", header ? "找到表頭，但下方解析不出資料列" : "讀到文字，但認不出表格表頭。請用「指定欄位」手動點選"), { diag });
    return done(best);
  }

  /* 有文字層的 PDF：直接依座標取字 */
  function fromWords(words) {
    const head = findHeader(words); if (!head) return [];
    return lines(words.filter(w => (w.y0 + w.y1) / 2 > head.y)).map(l => {
      const cell = k => { const c = head.cols.find(c => c.key === k); return c ? l.words.filter(w => (w.x0 + w.x1) / 2 >= c.x0 && (w.x0 + w.x1) / 2 < c.x1).map(w => w.text).join(" ") : ""; };
      const grade = k => { const hits = cell(k).replace(/＋/g, "+").split(/\s+/).filter(t => GRADES.includes(t)); return hits.length === 1 ? hits[0] : ""; };
      const w = cell("w").trim().match(/^([0-6])\s*(級分?)?$/);
      return { no: cell("no").trim(), name: cell("name").replace(/\s/g, ""), g: [0, 1, 2, 3, 4].map(grade), w: w ? +w[1] : null };
    }).filter(r => r.g.filter(Boolean).length >= 3);
  }

  return { loadImage, openPdf, recognize, fromWords, toBlob, turn, cropCanvas, cancel, reset, free };
})();
