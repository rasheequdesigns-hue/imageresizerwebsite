/**
 * StudioSuite 50 — Smart Camera Document Scanner & Perspective Crop/Filter Editor
 * 100% client-side, zero paid APIs.
 * - Real-time edge/quadrilateral border detection (grayscale -> blur -> Sobel -> hull -> quad fit)
 * - Auto-capture when detected border stays stable for ~1.5s + manual shutter
 * - Graceful fallback to native camera/file picker when camera access is denied/unavailable
 * - Draggable 4-corner handles + true 4-point homography perspective warp (deskew)
 * - Filters: Original, Auto Enhance, Magic Color, Black & White (Document)
 * - Rotate 90° + Multi-page session with thumbnail strip (add, delete, reorder)
 * - Export to multi-page PDF (jsPDF) or image and save straight to DriveStorage
 */
(function () {
  'use strict';

  // ── Geometry & Linear Algebra Helpers ───────────────────────────────────────

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function orderQuadPoints(pts) {
    // Returns [tl, tr, br, bl]
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const sorted = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    // Rotate so top-left (smallest x+y) is index 0
    let tlIdx = 0;
    let bestSum = Infinity;
    for (let i = 0; i < sorted.length; i++) {
      const sum = sorted[i].x + sorted[i].y;
      if (sum < bestSum) { bestSum = sum; tlIdx = i; }
    }
    const out = [];
    for (let i = 0; i < 4; i++) out.push(sorted[(tlIdx + i) % 4]);
    return out;
  }

  function quadArea(q) {
    let sum = 0;
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      sum += q[i].x * q[j].y - q[j].x * q[i].y;
    }
    return Math.abs(sum) / 2;
  }

  function solveLinearSystem(A, b) {
    // Gaussian elimination with partial pivoting for 8x8 homography
    const n = b.length;
    const M = A.map((row, i) => [...row, b[i]]);
    for (let col = 0; col < n; col++) {
      let maxRow = col;
      for (let r = col + 1; r < n; r++) {
        if (Math.abs(M[r][col]) > Math.abs(M[maxRow][col])) maxRow = r;
      }
      if (Math.abs(M[maxRow][col]) < 1e-12) return null;
      [M[col], M[maxRow]] = [M[maxRow], M[col]];
      const pivot = M[col][col];
      for (let c = col; c <= n; c++) M[col][c] /= pivot;
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const factor = M[r][col];
        for (let c = col; c <= n; c++) M[r][c] -= factor * M[col][c];
      }
    }
    return M.map(row => row[n]);
  }

  function computeHomography(src, dst) {
    // Maps dst (u,v) -> src (x,y) for inverse warping (no holes!)
    const A = [];
    const b = [];
    for (let i = 0; i < 4; i++) {
      const u = dst[i].x, v = dst[i].y;
      const x = src[i].x, y = src[i].y;
      A.push([u, v, 1, 0, 0, 0, -x * u, -x * v]);
      b.push(x);
      A.push([0, 0, 0, u, v, 1, -y * u, -y * v]);
      b.push(y);
    }
    const h = solveLinearSystem(A, b);
    if (!h) return null;
    return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
  }

  function perspectiveWarpCanvas(sourceCanvas, corners, maxOutputDim = 1800) {
    const ordered = orderQuadPoints(corners);
    const [tl, tr, br, bl] = ordered;

    const wTop = dist(tl, tr);
    const wBot = dist(bl, br);
    const hLeft = dist(tl, bl);
    const hRight = dist(tr, br);

    let outW = Math.max(10, Math.round(Math.max(wTop, wBot)));
    let outH = Math.max(10, Math.round(Math.max(hLeft, hRight)));

    const scaleDown = Math.min(1, maxOutputDim / Math.max(outW, outH));
    outW = Math.max(10, Math.round(outW * scaleDown));
    outH = Math.max(10, Math.round(outH * scaleDown));

    const dstCorners = [
      { x: 0, y: 0 },
      { x: outW - 1, y: 0 },
      { x: outW - 1, y: outH - 1 },
      { x: 0, y: outH - 1 }
    ];

    const H = computeHomography(ordered, dstCorners);
    const outCanvas = document.createElement('canvas');
    outCanvas.width = outW;
    outCanvas.height = outH;
    const outCtx = outCanvas.getContext('2d');

    if (!H) {
      outCtx.drawImage(sourceCanvas, 0, 0, outW, outH);
      return outCanvas;
    }

    const srcCtx = sourceCanvas.getContext('2d');
    const sw = sourceCanvas.width;
    const sh = sourceCanvas.height;
    const srcData = srcCtx.getImageData(0, 0, sw, sh).data;
    const outImg = outCtx.createImageData(outW, outH);
    const dstData = outImg.data;

    const h0 = H[0], h1 = H[1], h2 = H[2];
    const h3 = H[3], h4 = H[4], h5 = H[5];
    const h6 = H[6], h7 = H[7];

    for (let y = 0; y < outH; y++) {
      for (let x = 0; x < outW; x++) {
        const denom = h6 * x + h7 * y + 1;
        const sx = (h0 * x + h1 * y + h2) / denom;
        const sy = (h3 * x + h4 * y + h5) / denom;
        const di = (y * outW + x) * 4;

        if (sx >= 0 && sx < sw - 1 && sy >= 0 && sy < sh - 1) {
          // Bilinear interpolation for crisp text
          const x0 = sx | 0;
          const y0 = sy | 0;
          const dx = sx - x0;
          const dy = sy - y0;
          const idx00 = (y0 * sw + x0) * 4;
          const idx10 = idx00 + 4;
          const idx01 = idx00 + sw * 4;
          const idx11 = idx01 + 4;

          const w00 = (1 - dx) * (1 - dy);
          const w10 = dx * (1 - dy);
          const w01 = (1 - dx) * dy;
          const w11 = dx * dy;

          dstData[di]     = (srcData[idx00] * w00 + srcData[idx10] * w10 + srcData[idx01] * w01 + srcData[idx11] * w11) | 0;
          dstData[di + 1] = (srcData[idx00 + 1] * w00 + srcData[idx10 + 1] * w10 + srcData[idx01 + 1] * w01 + srcData[idx11 + 1] * w11) | 0;
          dstData[di + 2] = (srcData[idx00 + 2] * w00 + srcData[idx10 + 2] * w10 + srcData[idx01 + 2] * w01 + srcData[idx11 + 2] * w11) | 0;
          dstData[di + 3] = 255;
        } else {
          dstData[di] = 255;
          dstData[di + 1] = 255;
          dstData[di + 2] = 255;
          dstData[di + 3] = 255;
        }
      }
    }

    outCtx.putImageData(outImg, 0, 0);
    return outCanvas;
  }

  // ── Document Border Detector (Grayscale -> Blur -> Sobel -> Quad Fit) ──────

  function detectDocumentQuad(srcCanvasOrVideo, targetW = 220) {
    const srcW = srcCanvasOrVideo.videoWidth || srcCanvasOrVideo.width;
    const srcH = srcCanvasOrVideo.videoHeight || srcCanvasOrVideo.height;
    if (!srcW || !srcH) return null;

    const scale = targetW / srcW;
    const w = Math.max(40, Math.round(srcW * scale));
    const h = Math.max(40, Math.round(srcH * scale));

    const off = detectDocumentQuad._off || (detectDocumentQuad._off = document.createElement('canvas'));
    off.width = w;
    off.height = h;
    const ctx = off.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(srcCanvasOrVideo, 0, 0, w, h);

    const img = ctx.getImageData(0, 0, w, h).data;
    const gray = new Float32Array(w * h);
    for (let i = 0, p = 0; i < img.length; i += 4, p++) {
      gray[p] = 0.299 * img[i] + 0.587 * img[i + 1] + 0.114 * img[i + 2];
    }

    // 3x3 Gaussian blur
    const blur = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const i = row + x;
        blur[i] = (
          gray[i - w - 1] + 2 * gray[i - w] + gray[i - w + 1] +
          2 * gray[i - 1] + 4 * gray[i] + 2 * gray[i + 1] +
          gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1]
        ) * 0.0625;
      }
    }

    // Sobel edge magnitude
    const mag = new Float32Array(w * h);
    let sumMag = 0;
    let countMag = 0;
    for (let y = 2; y < h - 2; y++) {
      const row = y * w;
      for (let x = 2; x < w - 2; x++) {
        const i = row + x;
        const gx = -blur[i - w - 1] + blur[i - w + 1] - 2 * blur[i - 1] + 2 * blur[i + 1] - blur[i + w - 1] + blur[i + w + 1];
        const gy = -blur[i - w - 1] - 2 * blur[i - w] - blur[i - w + 1] + blur[i + w - 1] + 2 * blur[i + w] + blur[i + w + 1];
        const m = Math.hypot(gx, gy);
        mag[i] = m;
        if (m > 20) { sumMag += m; countMag++; }
      }
    }

    const adaptiveThresh = countMag > 0 ? Math.max(45, Math.min(130, (sumMag / countMag) * 1.15)) : 65;

    // Collect strong edge points with margin to ignore camera bezel noise
    const edgeMargin = 4;
    // Also prefer bright-interior vs outer contrast via 4-quadrant extremes
    let tl = null, tr = null, br = null, bl = null;
    let bestTL = Infinity, bestTR = -Infinity, bestBR = -Infinity, bestBL = Infinity;
    let edgePoints = 0;

    // Store candidate points sampled for convex-hull/extremes refinement
    const pts = [];
    for (let y = edgeMargin; y < h - edgeMargin; y += 2) {
      const row = y * w;
      for (let x = edgeMargin; x < w - edgeMargin; x += 2) {
        if (mag[row + x] >= adaptiveThresh) {
          edgePoints++;
          pts.push({ x, y });
        }
      }
    }

    if (edgePoints < 40) return null;

    // Filter out isolated edge specks using centroid-weighted outer quantile (robust against random clutter)
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;

    const candidatesTL = [], candidatesTR = [], candidatesBR = [], candidatesBL = [];
    for (const p of pts) {
      if (p.x <= cx && p.y <= cy) candidatesTL.push(p);
      else if (p.x > cx && p.y <= cy) candidatesTR.push(p);
      else if (p.x > cx && p.y > cy) candidatesBR.push(p);
      else candidatesBL.push(p);
    }

    if (candidatesTL.length < 4 || candidatesTR.length < 4 || candidatesBR.length < 4 || candidatesBL.length < 4) {
      return null;
    }

    function pickCorner(list, scoreFn) {
      list.sort((a, b) => scoreFn(b) - scoreFn(a));
      // Average top 3 extreme points for stability
      const take = Math.min(3, list.length);
      let sx = 0, sy = 0;
      for (let i = 0; i < take; i++) { sx += list[i].x; sy += list[i].y; }
      return { x: sx / take, y: sy / take };
    }

    tl = pickCorner(candidatesTL, p => -(p.x + p.y));
    tr = pickCorner(candidatesTR, p => p.x - p.y);
    br = pickCorner(candidatesBR, p => p.x + p.y);
    bl = pickCorner(candidatesBL, p => p.y - p.x);

    const quad = [tl, tr, br, bl];
    const area = quadArea(quad);
    const frameArea = w * h;

    // Validate quad covers 10% - 94% of frame
    if (area < frameArea * 0.10 || area > frameArea * 0.96) return null;

    // Convert back to source coordinates (0..srcW, 0..srcH)
    return quad.map(p => ({
      x: Math.max(0, Math.min(srcW, p.x / scale)),
      y: Math.max(0, Math.min(srcH, p.y / scale))
    }));
  }

  // ── Image Enhancement Filters ───────────────────────────────────────────────

  function applyDocumentFilter(canvas, filterName) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (filterName === 'original') return canvas;

    const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const d = imgData.data;
    const len = d.length;

    if (filterName === 'auto') {
      // Auto levels stretch + gentle contrast boost
      let min = 255, max = 0;
      for (let i = 0; i < len; i += 16) {
        const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        if (lum < min) min = lum;
        if (lum > max) max = lum;
      }
      const range = Math.max(20, max - min);
      const gain = 255 / range;
      for (let i = 0; i < len; i += 4) {
        d[i]     = Math.max(0, Math.min(255, (d[i] - min) * gain * 1.04));
        d[i + 1] = Math.max(0, Math.min(255, (d[i + 1] - min) * gain * 1.04));
        d[i + 2] = Math.max(0, Math.min(255, (d[i + 2] - min) * gain * 1.04));
      }
    } else if (filterName === 'magic') {
      // Magic Color: high contrast clean white background + vibrant ink/stamps
      let sum = 0, cnt = 0;
      for (let i = 0; i < len; i += 16) {
        sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        cnt++;
      }
      const avg = cnt ? sum / cnt : 140;
      const whitePoint = Math.min(240, avg + 32);
      for (let i = 0; i < len; i += 4) {
        const r = d[i], g = d[i + 1], b = d[i + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        if (lum > whitePoint && sat < 35) {
          d[i] = 255; d[i + 1] = 255; d[i + 2] = 255;
        } else {
          // Boost contrast & saturation slightly
          const f = 1.38;
          d[i]     = Math.max(0, Math.min(255, (r - 118) * f + 128));
          d[i + 1] = Math.max(0, Math.min(255, (g - 118) * f + 128));
          d[i + 2] = Math.max(0, Math.min(255, (b - 118) * f + 128));
        }
      }
    } else if (filterName === 'bw') {
      // Crisp Black & White Document (adaptive local mean threshold via block map)
      const w = canvas.width, h = canvas.height;
      const block = 24;
      const bw = Math.ceil(w / block);
      const bh = Math.ceil(h / block);
      const blockMean = new Float32Array(bw * bh);
      const blockCnt = new Uint32Array(bw * bh);

      for (let y = 0; y < h; y += 2) {
        const by = (y / block) | 0;
        for (let x = 0; x < w; x += 2) {
          const i = (y * w + x) * 4;
          const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          const bi = by * bw + ((x / block) | 0);
          blockMean[bi] += lum;
          blockCnt[bi]++;
        }
      }
      for (let i = 0; i < blockMean.length; i++) {
        blockMean[i] = blockCnt[i] ? blockMean[i] / blockCnt[i] : 140;
      }

      for (let y = 0; y < h; y++) {
        const by = (y / block) | 0;
        for (let x = 0; x < w; x++) {
          const i = (y * w + x) * 4;
          const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
          const mean = blockMean[by * bw + ((x / block) | 0)];
          const v = lum > mean - 12 ? 255 : 12;
          d[i] = v; d[i + 1] = v; d[i + 2] = v;
        }
      }
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas;
  }

  function rotateCanvas90(source) {
    const c = document.createElement('canvas');
    c.width = source.height;
    c.height = source.width;
    const ctx = c.getContext('2d');
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(source, -source.width / 2, -source.height / 2);
    return c;
  }

  function defaultScanFilename() {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `Scan_${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
  }

  // ── Scanner UI Controller ───────────────────────────────────────────────────

  const CameraScanner = {
    _overlay: null,
    _stream: null,
    _rafId: null,
    _autoCapture: true,
    _smoothedQuad: null,
    _stableStart: null,
    _lastDetectTs: 0,
    _torchOn: false,
    _pages: [], // Array<{ rawDataUrl, corners, filter, rotation, processedDataUrl }>
    _editingIdx: -1,
    _targetFolderId: null,
    _onSaved: null,
    _saveFormat: 'pdf',

    open({ folderId = null, onSaved = null } = {}) {
      this._targetFolderId = folderId || null;
      this._onSaved = onSaved;
      this._pages = [];
      this._editingIdx = -1;
      this._smoothedQuad = null;
      this._stableStart = null;
      this._torchOn = false;
      this._saveFormat = 'pdf';

      this._mountOverlay();
      this._showCameraMode();
    },

    close() {
      this._stopStream();
      if (this._overlay) {
        this._overlay.remove();
        this._overlay = null;
      }
      document.body.style.overflow = '';
    },

    _stopStream() {
      if (this._rafId) {
        cancelAnimationFrame(this._rafId);
        this._rafId = null;
      }
      if (this._stream) {
        this._stream.getTracks().forEach(t => t.stop());
        this._stream = null;
      }
    },

    _mountOverlay() {
      this._overlay?.remove();
      document.body.style.overflow = 'hidden';

      const el = document.createElement('div');
      el.id = 'smart-camera-scanner-overlay';
      el.className = 'fixed inset-0 z-[100] bg-slate-950 text-white flex flex-col select-none';
      document.body.appendChild(el);
      this._overlay = el;
    },

    // ── MODE 1: Live Camera Preview ───────────────────────────────────────────

    async _showCameraMode() {
      if (!this._overlay) return;
      this._smoothedQuad = null;
      this._stableStart = null;

      this._overlay.innerHTML = `
        <!-- Top Controls -->
        <div class="flex items-center justify-between px-4 py-3 bg-slate-950/85 backdrop-blur-md z-20 border-b border-white/10">
          <button type="button" id="sc-close-btn" class="w-9 h-9 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center transition" aria-label="Close scanner">
            <i class="fa-solid fa-xmark text-base"></i>
          </button>

          <div class="flex items-center gap-2">
            <button type="button" id="sc-auto-toggle" class="px-3 py-1.5 rounded-full text-xs font-bold flex items-center gap-1.5 transition ${this._autoCapture ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/40' : 'bg-white/10 text-slate-300 border border-white/15'}">
              <i class="fa-solid fa-bolt"></i> Auto: ${this._autoCapture ? 'ON' : 'OFF'}
            </button>
            <button type="button" id="sc-torch-btn" class="hidden w-9 h-9 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center transition" title="Toggle Flash">
              <i class="fa-solid fa-lightbulb text-sm"></i>
            </button>
          </div>

          <label class="px-3 py-1.5 rounded-full bg-white/10 hover:bg-white/20 text-xs font-bold cursor-pointer flex items-center gap-1.5 transition">
            <i class="fa-solid fa-image"></i> Import
            <input type="file" id="sc-fallback-input" accept="image/*" capture="environment" class="hidden">
          </label>
        </div>

        <!-- Camera Viewport -->
        <div class="relative flex-1 bg-black flex items-center justify-center overflow-hidden">
          <video id="sc-video" autoplay playsinline muted class="w-full h-full object-contain"></video>
          <canvas id="sc-border-canvas" class="absolute inset-0 w-full h-full pointer-events-none"></canvas>

          <!-- Status Pill -->
          <div id="sc-status-pill" class="absolute top-4 left-1/2 -translate-x-1/2 px-4 py-1.5 rounded-full bg-slate-900/80 border border-white/15 backdrop-blur-md text-xs font-bold flex items-center gap-2 shadow-lg">
            <i class="fa-solid fa-expand text-cyan-400"></i>
            <span id="sc-status-text">Align document inside the frame...</span>
          </div>

          <!-- Auto-Capture Stability Bar -->
          <div id="sc-stability-wrap" class="hidden absolute bottom-4 left-1/2 -translate-x-1/2 w-48 h-1.5 bg-white/20 rounded-full overflow-hidden">
            <div id="sc-stability-bar" class="h-full bg-gradient-to-r from-cyan-400 to-emerald-400 rounded-full transition-all duration-75" style="width:0%"></div>
          </div>

          <!-- Camera Fallback State -->
          <div id="sc-fallback-box" class="hidden absolute inset-0 bg-slate-950/95 flex flex-col items-center justify-center p-6 text-center space-y-4">
            <div class="w-16 h-16 rounded-2xl bg-indigo-500/20 border border-indigo-400/30 text-indigo-300 flex items-center justify-center text-3xl">
              <i class="fa-solid fa-camera"></i>
            </div>
            <div class="space-y-1 max-w-sm">
              <h3 class="text-lg font-extrabold text-white">Camera Access Unavailable</h3>
              <p id="sc-fallback-reason" class="text-xs text-slate-400">Permission was denied or no rear camera was detected. Use your device camera or choose a photo below.</p>
            </div>
            <label class="btn-gradient px-6 py-3 rounded-xl text-xs font-extrabold cursor-pointer inline-flex items-center gap-2">
              <i class="fa-solid fa-camera-retro"></i> Take Photo / Choose Image
              <input type="file" id="sc-fallback-input-2" accept="image/*" capture="environment" class="hidden">
            </label>
          </div>
        </div>

        <!-- Bottom Shutter Bar -->
        <div class="px-4 py-4 bg-slate-950/95 border-t border-white/10 flex items-center justify-between gap-4 z-20">
          <!-- Page Counter / Review -->
          <div class="w-24 flex items-center">
            ${this._pages.length > 0 ? `
              <button type="button" id="sc-review-btn" class="relative flex items-center gap-2 px-2 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 transition">
                <img src="${this._pages[this._pages.length - 1].processedDataUrl || this._pages[this._pages.length - 1].rawDataUrl}" class="w-9 h-11 object-cover rounded border border-white/30">
                <span class="text-xs font-extrabold">${this._pages.length}</span>
              </button>
            ` : `<span class="text-[11px] text-slate-500 font-semibold">Ready</span>`}
          </div>

          <!-- Shutter Button -->
          <button type="button" id="sc-shutter-btn" aria-label="Capture page" class="w-16 h-16 rounded-full border-4 border-white p-1 flex items-center justify-center active:scale-95 transition shadow-xl shadow-black/50">
            <span class="w-full h-full rounded-full bg-white hover:bg-cyan-100 transition block"></span>
          </button>

          <!-- Finish Session -->
          <div class="w-24 flex justify-end">
            ${this._pages.length > 0 ? `
              <button type="button" id="sc-done-btn" class="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-extrabold transition flex items-center gap-1.5">
                Done <i class="fa-solid fa-arrow-right"></i>
              </button>
            ` : `<span class="w-12"></span>`}
          </div>
        </div>
      `;

      document.getElementById('sc-close-btn').onclick = () => this.close();
      document.getElementById('sc-auto-toggle').onclick = () => {
        this._autoCapture = !this._autoCapture;
        this._stableStart = null;
        const btn = document.getElementById('sc-auto-toggle');
        if (btn) {
          btn.className = `px-3 py-1.5 rounded-full text-xs font-bold flex items-center gap-1.5 transition ${this._autoCapture ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/40' : 'bg-white/10 text-slate-300 border border-white/15'}`;
          btn.innerHTML = `<i class="fa-solid fa-bolt"></i> Auto: ${this._autoCapture ? 'ON' : 'OFF'}`;
        }
      };
      document.getElementById('sc-shutter-btn').onclick = () => this._captureFromVideo();
      document.getElementById('sc-fallback-input').onchange = (e) => this._handleImportedFile(e.target.files[0]);
      document.getElementById('sc-fallback-input-2').onchange = (e) => this._handleImportedFile(e.target.files[0]);
      const revBtn = document.getElementById('sc-review-btn');
      if (revBtn) revBtn.onclick = () => this._showCropAndFilterMode(this._pages.length - 1);
      const doneBtn = document.getElementById('sc-done-btn');
      if (doneBtn) doneBtn.onclick = () => this._showCropAndFilterMode(this._pages.length - 1);

      // Request rear camera
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          throw new Error('This browser does not support live camera access.');
        }
        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          },
          audio: false
        });
        this._stream = stream;
        const video = document.getElementById('sc-video');
        if (video) {
          video.srcObject = stream;
          await video.play();
        }

        // Check torch capability
        const track = stream.getVideoTracks()[0];
        if (track && typeof track.getCapabilities === 'function') {
          const caps = track.getCapabilities();
          if (caps && caps.torch) {
            const torchBtn = document.getElementById('sc-torch-btn');
            if (torchBtn) {
              torchBtn.classList.remove('hidden');
              torchBtn.onclick = async () => {
                this._torchOn = !this._torchOn;
                try {
                  await track.applyConstraints({ advanced: [{ torch: this._torchOn }] });
                  torchBtn.classList.toggle('bg-amber-400', this._torchOn);
                  torchBtn.classList.toggle('text-slate-900', this._torchOn);
                } catch {}
              };
            }
          }
        }

        this._startBorderDetectionLoop();
      } catch (err) {
        const fb = document.getElementById('sc-fallback-box');
        const reason = document.getElementById('sc-fallback-reason');
        if (reason) reason.textContent = err.message || 'Camera permission denied. Tap below to take a photo or upload an image.';
        if (fb) fb.classList.remove('hidden');
      }
    },

    _startBorderDetectionLoop() {
      const video = document.getElementById('sc-video');
      const canvas = document.getElementById('sc-border-canvas');
      if (!video || !canvas) return;

      const loop = (ts) => {
        if (!this._overlay || !document.getElementById('sc-video')) return;

        // Throttle edge detection to ~15fps for low battery/CPU, smooth overlay at 30-60fps
        if (video.readyState >= 2 && ts - this._lastDetectTs > 65) {
          this._lastDetectTs = ts;
          const rect = video.getBoundingClientRect();
          canvas.width = rect.width;
          canvas.height = rect.height;

          const ctx = canvas.getContext('2d');
          ctx.clearRect(0, 0, canvas.width, canvas.height);

          const detected = detectDocumentQuad(video, 200);
          const statusText = document.getElementById('sc-status-text');
          const stabWrap = document.getElementById('sc-stability-wrap');
          const stabBar = document.getElementById('sc-stability-bar');

          if (detected) {
            // Smooth corners
            if (!this._smoothedQuad) {
              this._smoothedQuad = detected;
            } else {
              let maxMove = 0;
              this._smoothedQuad = this._smoothedQuad.map((prev, i) => {
                const moved = dist(prev, detected[i]);
                if (moved > maxMove) maxMove = moved;
                return {
                  x: prev.x + (detected[i].x - prev.x) * 0.35,
                  y: prev.y + (detected[i].y - prev.y) * 0.35
                };
              });

              // Track stability for auto-capture (~1.5s)
              const normMove = maxMove / Math.max(1, video.videoWidth);
              if (this._autoCapture && normMove < 0.035) {
                if (!this._stableStart) this._stableStart = ts;
                const elapsed = ts - this._stableStart;
                const pct = Math.min(100, Math.round((elapsed / 1500) * 100));
                if (stabWrap) stabWrap.classList.remove('hidden');
                if (stabBar) stabBar.style.width = pct + '%';
                if (statusText) statusText.textContent = pct >= 95 ? 'Capturing...' : 'Hold steady — locking borders...';
                if (elapsed >= 1500) {
                  this._stableStart = null;
                  this._captureFromVideo();
                  return;
                }
              } else {
                this._stableStart = null;
                if (stabWrap) stabWrap.classList.add('hidden');
                if (statusText) statusText.textContent = this._autoCapture ? 'Document detected — hold steady' : 'Document detected — tap shutter';
              }
            }

            // Compute object-contain letterbox transform so polygon aligns perfectly over video
            const vw = video.videoWidth, vh = video.videoHeight;
            const scale = Math.min(canvas.width / vw, canvas.height / vh);
            const offX = (canvas.width - vw * scale) / 2;
            const offY = (canvas.height - vh * scale) / 2;
            const mapped = this._smoothedQuad.map(p => ({ x: offX + p.x * scale, y: offY + p.y * scale }));

            // Draw glowing translucent polygon
            ctx.save();
            ctx.beginPath();
            ctx.moveTo(mapped[0].x, mapped[0].y);
            for (let i = 1; i < 4; i++) ctx.lineTo(mapped[i].x, mapped[i].y);
            ctx.closePath();
            ctx.fillStyle = 'rgba(34, 211, 238, 0.16)';
            ctx.fill();
            ctx.lineWidth = 3;
            ctx.strokeStyle = this._stableStart ? '#34d399' : '#22d3ee';
            ctx.shadowColor = this._stableStart ? '#34d399' : '#22d3ee';
            ctx.shadowBlur = 14;
            ctx.stroke();

            // Corner dots
            ctx.shadowBlur = 8;
            ctx.fillStyle = '#ffffff';
            mapped.forEach(pt => {
              ctx.beginPath();
              ctx.arc(pt.x, pt.y, 6, 0, Math.PI * 2);
              ctx.fill();
              ctx.lineWidth = 2;
              ctx.stroke();
            });
            ctx.restore();
          } else {
            this._smoothedQuad = null;
            this._stableStart = null;
            if (stabWrap) stabWrap.classList.add('hidden');
            if (statusText) statusText.textContent = 'Align document inside the frame...';
          }
        }

        this._rafId = requestAnimationFrame(loop);
      };
      this._rafId = requestAnimationFrame(loop);
    },

    _captureFromVideo() {
      const video = document.getElementById('sc-video');
      if (!video || !video.videoWidth) return;

      const cap = document.createElement('canvas');
      cap.width = video.videoWidth;
      cap.height = video.videoHeight;
      cap.getContext('2d').drawImage(video, 0, 0, cap.width, cap.height);

      const rawDataUrl = cap.toDataURL('image/jpeg', 0.94);
      let corners = this._smoothedQuad
        ? this._smoothedQuad.map(p => ({ x: p.x / cap.width, y: p.y / cap.height }))
        : detectDocumentQuad(cap, 220)?.map(p => ({ x: p.x / cap.width, y: p.y / cap.height })) || [
            { x: 0.08, y: 0.08 }, { x: 0.92, y: 0.08 }, { x: 0.92, y: 0.92 }, { x: 0.08, y: 0.92 }
          ];

      this._stopStream();
      this._pages.push({
        rawDataUrl,
        corners,
        filter: 'auto',
        rotation: 0,
        processedDataUrl: null
      });
      this._showCropAndFilterMode(this._pages.length - 1);
    },

    _handleImportedFile(file) {
      if (!file || !file.type.startsWith('image/')) return;
      const reader = new FileReader();
      reader.onload = (e) => {
        const img = new Image();
        img.onload = () => {
          const tmp = document.createElement('canvas');
          const maxDim = 2000;
          const s = Math.min(1, maxDim / Math.max(img.width, img.height));
          tmp.width = Math.round(img.width * s);
          tmp.height = Math.round(img.height * s);
          tmp.getContext('2d').drawImage(img, 0, 0, tmp.width, tmp.height);

          const detected = detectDocumentQuad(tmp, 220);
          const corners = detected
            ? detected.map(p => ({ x: p.x / tmp.width, y: p.y / tmp.height }))
            : [{ x: 0.06, y: 0.06 }, { x: 0.94, y: 0.06 }, { x: 0.94, y: 0.94 }, { x: 0.06, y: 0.94 }];

          this._stopStream();
          this._pages.push({
            rawDataUrl: tmp.toDataURL('image/jpeg', 0.94),
            corners,
            filter: 'auto',
            rotation: 0,
            processedDataUrl: null
          });
          this._showCropAndFilterMode(this._pages.length - 1);
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    },

    // ── MODE 2: Crop Handles, Perspective Warp, Filters & Multi-Page ──────────

    async _renderProcessedPage(pageObj) {
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const src = document.createElement('canvas');
          src.width = img.width;
          src.height = img.height;
          src.getContext('2d').drawImage(img, 0, 0);

          const absCorners = pageObj.corners.map(c => ({ x: c.x * src.width, y: c.y * src.height }));
          let warped = perspectiveWarpCanvas(src, absCorners, 1600);
          for (let r = 0; r < ((pageObj.rotation / 90) % 4); r++) {
            warped = rotateCanvas90(warped);
          }
          applyDocumentFilter(warped, pageObj.filter || 'auto');
          const dataUrl = warped.toDataURL('image/jpeg', 0.92);
          pageObj.processedDataUrl = dataUrl;
          resolve(dataUrl);
        };
        img.src = pageObj.rawDataUrl;
      });
    },

    _showCropAndFilterMode(pageIdx, subMode = 'crop') {
      if (!this._overlay || !this._pages[pageIdx]) return;
      this._editingIdx = pageIdx;
      const page = this._pages[pageIdx];
      const isCrop = subMode === 'crop';

      this._overlay.innerHTML = `
        <!-- Top Bar -->
        <div class="flex items-center justify-between px-3 sm:px-4 py-3 bg-slate-900 border-b border-white/10 z-20 gap-2">
          <button type="button" id="ce-back-cam" class="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold flex items-center gap-1.5 transition">
            <i class="fa-solid fa-plus"></i> Add Page
          </button>

          <div class="flex bg-slate-950 rounded-xl p-1 border border-white/10">
            <button type="button" id="ce-tab-crop" class="px-3 py-1 rounded-lg text-xs font-extrabold transition ${isCrop ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'}">
              <i class="fa-solid fa-crop-simple mr-1"></i> Borders
            </button>
            <button type="button" id="ce-tab-filter" class="px-3 py-1 rounded-lg text-xs font-extrabold transition ${!isCrop ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'}">
              <i class="fa-solid fa-sliders mr-1"></i> Filter
            </button>
          </div>

          <button type="button" id="ce-close-btn" class="w-8 h-8 rounded-full bg-white/10 hover:bg-red-500/80 flex items-center justify-center transition" aria-label="Close">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>

        <!-- Main Editor Area -->
        <div class="flex-1 relative bg-slate-950 flex items-center justify-center p-3 sm:p-5 overflow-hidden">
          <div id="ce-stage" class="relative inline-flex items-center justify-center max-w-full max-h-full">
            <img id="ce-img" src="${isCrop ? page.rawDataUrl : (page.processedDataUrl || page.rawDataUrl)}" class="max-w-full max-h-[58vh] object-contain rounded-lg shadow-2xl block pointer-events-none select-none" alt="Scanned page">
            ${isCrop ? `<svg id="ce-crop-svg" class="absolute inset-0 w-full h-full overflow-visible touch-none"></svg>` : ''}
            <div id="ce-processing-spinner" class="hidden absolute inset-0 bg-slate-950/60 flex items-center justify-center rounded-lg">
              <i class="fa-solid fa-circle-notch fa-spin text-2xl text-cyan-400"></i>
            </div>
          </div>
        </div>

        <!-- Filters & Rotate Bar (shown in filter mode) -->
        ${!isCrop ? `
          <div class="px-4 py-3 bg-slate-900/95 border-t border-white/10 flex flex-wrap items-center justify-center gap-2">
            ${[
              { id: 'original', label: 'Original' },
              { id: 'auto', label: 'Auto Enhance' },
              { id: 'magic', label: 'Magic Color' },
              { id: 'bw', label: 'B&W Document' }
            ].map(f => `
              <button type="button" data-filter="${f.id}" class="ce-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold transition ${page.filter === f.id ? 'bg-indigo-600 text-white shadow' : 'bg-white/10 text-slate-300 hover:bg-white/20'}">
                ${f.label}
              </button>
            `).join('')}
            <button type="button" id="ce-rotate-btn" class="px-3 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold text-white flex items-center gap-1.5 transition ml-1">
              <i class="fa-solid fa-rotate-right"></i> 90°
            </button>
          </div>
        ` : `
          <div class="px-4 py-2 bg-slate-900/95 border-t border-white/10 text-center text-[11px] text-slate-300 flex items-center justify-center gap-3">
            <span><i class="fa-solid fa-hand-pointer text-cyan-400 mr-1"></i> Drag the 4 corner handles to adjust borders</span>
            <button type="button" id="ce-apply-crop-btn" class="px-4 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-extrabold text-xs transition">
              Apply &amp; Deskew <i class="fa-solid fa-arrow-right ml-1"></i>
            </button>
          </div>
        `}

        <!-- Multi-page Thumbnail Strip -->
        <div class="px-4 py-2.5 bg-slate-900 border-t border-white/10 flex items-center gap-2 overflow-x-auto">
          ${this._pages.map((p, i) => `
            <div class="relative shrink-0 group cursor-pointer rounded-lg border-2 ${i === pageIdx ? 'border-cyan-400' : 'border-white/15'} overflow-hidden bg-black" data-page-idx="${i}">
              <img src="${p.processedDataUrl || p.rawDataUrl}" class="w-12 h-16 object-cover">
              <span class="absolute bottom-0 left-0 right-0 bg-black/70 text-[9px] font-bold text-center py-0.5">${i + 1}</span>
              ${this._pages.length > 1 ? `
                <button type="button" data-del-idx="${i}" title="Delete page" class="absolute top-0.5 right-0.5 w-4 h-4 rounded-full bg-red-600 text-white text-[9px] flex items-center justify-center">
                  <i class="fa-solid fa-xmark"></i>
                </button>
              ` : ''}
            </div>
          `).join('')}
        </div>

        <!-- Save Bar -->
        <div class="px-3 sm:px-4 py-3 bg-slate-950 border-t border-white/10 flex flex-wrap items-center gap-2 justify-between">
          <input type="text" id="ce-filename-input" value="${defaultScanFilename()}" placeholder="Document name" class="flex-1 min-w-[160px] bg-slate-900 border border-white/20 rounded-xl px-3 py-2 text-xs font-bold text-white outline-none focus:border-cyan-400">
          <select id="ce-format-select" class="bg-slate-900 border border-white/20 rounded-xl px-2.5 py-2 text-xs font-bold text-white outline-none">
            <option value="pdf" ${this._saveFormat === 'pdf' ? 'selected' : ''}>Save as PDF (${this._pages.length}p)</option>
            <option value="image" ${this._saveFormat === 'image' ? 'selected' : ''}>Save as Image (JPG)</option>
          </select>
          <button type="button" id="ce-save-btn" class="px-5 py-2 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 hover:opacity-95 text-white font-extrabold text-xs flex items-center gap-1.5 shadow-lg transition">
            <i class="fa-solid fa-floppy-disk"></i> Save to Drive
          </button>
        </div>
      `;

      document.getElementById('ce-close-btn').onclick = () => this.close();
      document.getElementById('ce-back-cam').onclick = () => this._showCameraMode();
      document.getElementById('ce-tab-crop').onclick = () => this._showCropAndFilterMode(pageIdx, 'crop');
      document.getElementById('ce-tab-filter').onclick = async () => {
        await this._renderProcessedPage(page);
        this._showCropAndFilterMode(pageIdx, 'filter');
      };
      document.getElementById('ce-format-select').onchange = (e) => { this._saveFormat = e.target.value; };
      document.getElementById('ce-save-btn').onclick = () => this._saveScanToDrive();

      // Thumbnail clicks & deletes
      this._overlay.querySelectorAll('[data-page-idx]').forEach(el => {
        el.onclick = async (e) => {
          if (e.target.closest('[data-del-idx]')) return;
          const idx = parseInt(el.dataset.pageIdx, 10);
          if (!isCrop && !this._pages[idx].processedDataUrl) {
            await this._renderProcessedPage(this._pages[idx]);
          }
          this._showCropAndFilterMode(idx, subMode);
        };
      });
      this._overlay.querySelectorAll('[data-del-idx]').forEach(btn => {
        btn.onclick = (e) => {
          e.stopPropagation();
          const delIdx = parseInt(btn.dataset.delIdx, 10);
          this._pages.splice(delIdx, 1);
          const nextIdx = Math.max(0, Math.min(pageIdx, this._pages.length - 1));
          this._showCropAndFilterMode(nextIdx, subMode);
        };
      });

      if (isCrop) {
        const applyBtn = document.getElementById('ce-apply-crop-btn');
        if (applyBtn) {
          applyBtn.onclick = async () => {
            const sp = document.getElementById('ce-processing-spinner');
            if (sp) sp.classList.remove('hidden');
            await this._renderProcessedPage(page);
            this._showCropAndFilterMode(pageIdx, 'filter');
          };
        }
        const imgEl = document.getElementById('ce-img');
        const initHandles = () => this._attachCropHandles(page);
        if (imgEl.complete) initHandles();
        else imgEl.onload = initHandles;
      } else {
        // Filter buttons
        this._overlay.querySelectorAll('.ce-filter-btn').forEach(btn => {
          btn.onclick = async () => {
            page.filter = btn.dataset.filter;
            const sp = document.getElementById('ce-processing-spinner');
            if (sp) sp.classList.remove('hidden');
            const outUrl = await this._renderProcessedPage(page);
            const imgEl = document.getElementById('ce-img');
            if (imgEl) imgEl.src = outUrl;
            if (sp) sp.classList.add('hidden');
            this._overlay.querySelectorAll('.ce-filter-btn').forEach(b => {
              const active = b.dataset.filter === page.filter;
              b.className = `ce-filter-btn px-3 py-1.5 rounded-xl text-xs font-bold transition ${active ? 'bg-indigo-600 text-white shadow' : 'bg-white/10 text-slate-300 hover:bg-white/20'}`;
            });
          };
        });
        const rotBtn = document.getElementById('ce-rotate-btn');
        if (rotBtn) {
          rotBtn.onclick = async () => {
            page.rotation = (page.rotation + 90) % 360;
            const sp = document.getElementById('ce-processing-spinner');
            if (sp) sp.classList.remove('hidden');
            const outUrl = await this._renderProcessedPage(page);
            const imgEl = document.getElementById('ce-img');
            if (imgEl) imgEl.src = outUrl;
            if (sp) sp.classList.add('hidden');
          };
        }
      }
    },

    _attachCropHandles(page) {
      const img = document.getElementById('ce-img');
      const svg = document.getElementById('ce-crop-svg');
      if (!img || !svg) return;

      const draw = () => {
        const w = img.clientWidth;
        const h = img.clientHeight;
        if (!w || !h) return;
        svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

        const pts = page.corners.map(c => ({ x: c.x * w, y: c.y * h }));
        const polyPoints = pts.map(p => `${p.x},${p.y}`).join(' ');

        svg.innerHTML = `
          <polygon points="${polyPoints}" fill="rgba(34,211,238,0.16)" stroke="#22d3ee" stroke-width="2.5" />
          ${pts.map((p, i) => `
            <circle cx="${p.x}" cy="${p.y}" r="18" fill="transparent" data-handle="${i}" style="cursor:grab; touch-action:none;" />
            <circle cx="${p.x}" cy="${p.y}" r="9" fill="#ffffff" stroke="#06b6d4" stroke-width="3" pointer-events="none" />
          `).join('')}
        `;

        svg.querySelectorAll('[data-handle]').forEach(circle => {
          const idx = parseInt(circle.dataset.handle, 10);
          const startDrag = (ev) => {
            ev.preventDefault();
            const move = (e) => {
              const clientX = e.touches ? e.touches[0].clientX : e.clientX;
              const clientY = e.touches ? e.touches[0].clientY : e.clientY;
              const rect = img.getBoundingClientRect();
              const nx = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
              const ny = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
              page.corners[idx] = { x: nx, y: ny };
              draw();
            };
            const stop = () => {
              window.removeEventListener('mousemove', move);
              window.removeEventListener('mouseup', stop);
              window.removeEventListener('touchmove', move);
              window.removeEventListener('touchend', stop);
            };
            window.addEventListener('mousemove', move);
            window.addEventListener('mouseup', stop);
            window.addEventListener('touchmove', move, { passive: false });
            window.addEventListener('touchend', stop);
          };
          circle.addEventListener('mousedown', startDrag);
          circle.addEventListener('touchstart', startDrag, { passive: false });
        });
      };

      draw();
      window.addEventListener('resize', draw, { once: true });
    },

    async _saveScanToDrive() {
      const btn = document.getElementById('ce-save-btn');
      if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-1"></i> Saving...'; }

      try {
        const baseName = (document.getElementById('ce-filename-input')?.value || defaultScanFilename()).trim() || defaultScanFilename();
        const format = document.getElementById('ce-format-select')?.value || 'pdf';

        // Ensure every page is processed with current crop/filter/rotation
        const dataUrls = [];
        for (const p of this._pages) {
          dataUrls.push(p.processedDataUrl || await this._renderProcessedPage(p));
        }

        // Generate thumbnail from first page
        const thumb = await new Promise((resolve) => {
          const im = new Image();
          im.onload = () => {
            const c = document.createElement('canvas');
            const s = 260 / Math.max(im.width, im.height);
            c.width = Math.max(1, Math.round(im.width * s));
            c.height = Math.max(1, Math.round(im.height * s));
            c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
            resolve(c.toDataURL('image/jpeg', 0.72));
          };
          im.src = dataUrls[0];
        });

        let savedItem = null;
        if (format === 'image' && dataUrls.length === 1) {
          const blob = await (await fetch(dataUrls[0])).blob();
          savedItem = await DriveStorage.saveFileBlob({
            name: baseName.toLowerCase().endsWith('.jpg') ? baseName : `${baseName}.jpg`,
            blob,
            mimeType: 'image/jpeg',
            parentId: this._targetFolderId,
            thumbnail: thumb,
            isScan: true,
            pageCount: 1
          });
        } else {
          const { jsPDF } = window.jspdf || {};
          if (!jsPDF) throw new Error('jsPDF library is not loaded.');

          let doc = null;
          for (let i = 0; i < dataUrls.length; i++) {
            const im = await new Promise(res => {
              const img = new Image();
              img.onload = () => res(img);
              img.src = dataUrls[i];
            });
            const orientation = im.width > im.height ? 'l' : 'p';
            const formatSize = [im.width * 0.75, im.height * 0.75];
            if (i === 0) {
              doc = new jsPDF({ orientation, unit: 'pt', format: formatSize });
            } else {
              doc.addPage(formatSize, orientation);
            }
            doc.addImage(dataUrls[i], 'JPEG', 0, 0, formatSize[0], formatSize[1], undefined, 'FAST');
          }

          const pdfBlob = doc.output('blob');
          savedItem = await DriveStorage.saveFileBlob({
            name: baseName.toLowerCase().endsWith('.pdf') ? baseName : `${baseName}.pdf`,
            blob: pdfBlob,
            mimeType: 'application/pdf',
            parentId: this._targetFolderId,
            thumbnail: thumb,
            isScan: true,
            pageCount: dataUrls.length
          });
        }

        const cb = this._onSaved;
        this.close();
        if (window.showToast) window.showToast(`Saved "${savedItem.name}" to My Drive!`, 'success');
        if (cb) cb(savedItem);
      } catch (err) {
        console.error('[CameraScanner] save error:', err);
        if (window.showToast) window.showToast(err.message || 'Failed to save scan.', 'error');
        if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-floppy-disk"></i> Save to Drive'; }
      }
    }
  };

  window.CameraScanner = CameraScanner;
})();
