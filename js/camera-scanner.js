/**
 * StudioSuite 50 — Smart Camera Document Scanner & Perspective Crop/Filter Editor
 * 100% client-side, zero paid APIs, no login.
 *
 * Features
 *  - Rear camera by default, full resolution, correct (non-stretched) aspect ratio
 *  - Real-time document edge/quadrilateral detection (grayscale -> blur -> Sobel -> quad fit)
 *  - Glowing translucent outline overlay drawn over the detected paper borders
 *  - Auto capture: locks when stable & aligned, 3..2..1 countdown + haptic feedback
 *  - Robust permission/error handling (friendly messages, Retry, front/back switch, non-HTTPS notice)
 *  - Capture button disabled until a live stream is actually running
 *  - Tap-to-focus (best effort) and flash/torch toggle (when supported)
 *  - Draggable 4-corner crop handles + true 4-point homography perspective warp (deskew)
 *  - Filters: Original, Magic Color, Grayscale, B&W (Document) with live preview
 *  - Rotate 90°, retake, add page, reorder / delete pages (multi-page session)
 *  - Export multi-page PDF (jsPDF) or JPG, download, and save into the Documents workspace
 */
(function () {
  'use strict';

  const AUTO_CAPTURE_DELAY = 3000;   // ms of stability before auto-capture (3-2-1)
  const MOVE_TOLERANCE = 0.028;      // normalized corner movement tolerance
  const DETECT_INTERVAL = 70;        // ms throttle between edge-detection passes
  const DEFAULT_FILTER = 'magic';    // scanner-friendly default

  const FILTERS = [
    { id: 'original', label: 'Original', icon: 'fa-image' },
    { id: 'magic', label: 'Magic Color', icon: 'fa-wand-magic-sparkles' },
    { id: 'grayscale', label: 'Grayscale', icon: 'fa-circle-half-stroke' },
    { id: 'bw', label: 'B&W', icon: 'fa-barcode' }
  ];

  // ── Geometry & Linear Algebra Helpers ───────────────────────────────────────

  function dist(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  function orderQuadPoints(pts) {
    // Returns [tl, tr, br, bl]
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    const sorted = [...pts].sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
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
    // Gaussian elimination with partial pivoting for an 8x8 homography system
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
    // Maps dst (u,v) -> src (x,y) for inverse warping (no holes)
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

  // ── Document Border Detector (Grayscale -> Blur -> Sobel -> Quad Fit) ───────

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

    const edgeMargin = 4;
    const pts = [];
    let edgePoints = 0;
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
      const take = Math.min(3, list.length);
      let sx = 0, sy = 0;
      for (let i = 0; i < take; i++) { sx += list[i].x; sy += list[i].y; }
      return { x: sx / take, y: sy / take };
    }

    const tl = pickCorner(candidatesTL, p => -(p.x + p.y));
    const tr = pickCorner(candidatesTR, p => p.x - p.y);
    const br = pickCorner(candidatesBR, p => p.x + p.y);
    const bl = pickCorner(candidatesBL, p => p.y - p.x);

    const quad = [tl, tr, br, bl];
    const area = quadArea(quad);
    const frameArea = w * h;

    if (area < frameArea * 0.10 || area > frameArea * 0.96) return null;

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

    if (filterName === 'magic') {
      // Magic Color: clean white background + boosted contrast/saturation for ink & stamps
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
          const f = 1.38;
          d[i]     = Math.max(0, Math.min(255, (r - 118) * f + 128));
          d[i + 1] = Math.max(0, Math.min(255, (g - 118) * f + 128));
          d[i + 2] = Math.max(0, Math.min(255, (b - 118) * f + 128));
        }
      }
    } else if (filterName === 'grayscale') {
      for (let i = 0; i < len; i += 4) {
        const v = (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) | 0;
        d[i] = v; d[i + 1] = v; d[i + 2] = v;
      }
    } else if (filterName === 'bw') {
      // Crisp Black & White Document (adaptive local-mean threshold via block map)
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

  function dataUrlToBlob(dataUrl) {
    const [head, body] = dataUrl.split(',');
    const mime = (head.match(/data:([^;]+)/) || [, 'application/octet-stream'])[1];
    const bin = atob(body);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  // ── Friendly camera-error classification ────────────────────────────────────

  function classifyCameraError(err) {
    const name = err && err.name ? err.name : '';
    if (!window.isSecureContext) {
      return {
        title: 'Camera needs a secure connection',
        message: 'Your browser only allows camera access over HTTPS. Open this page using https:// (or localhost), then tap Retry. In the meantime you can still scan by importing a photo.'
      };
    }
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return {
        title: 'Camera permission is blocked',
        message: 'You denied camera access. To allow it: tap the lock / camera icon in your browser’s address bar, set Camera to “Allow”, then tap Retry. You can also scan by importing a photo.'
      };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
      return {
        title: 'No usable camera found',
        message: 'We couldn’t find a rear camera on this device. Try “Switch camera”, or scan a photo you already have by importing it.'
      };
    }
    if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
      return {
        title: 'Camera is busy',
        message: 'Another app or tab may be using the camera. Close it, then tap Retry. You can also import a photo instead.'
      };
    }
    return {
      title: 'Camera unavailable',
      message: (err && err.message ? err.message + ' ' : '') + 'Please tap Retry, or import a photo from your device to continue.'
    };
  }

  // ── Scanner UI Controller ───────────────────────────────────────────────────

  const CameraScanner = {
    _overlay: null,
    _stream: null,
    _rafId: null,
    _videoTrack: null,
    _cameraState: 'idle',      // idle | starting | ready | blocked
    _facingMode: 'environment',
    _torchOn: false,
    _torchSupported: false,
    _autoCapture: true,
    _smoothedQuad: null,
    _stableSince: null,
    _lastDetectTs: 0,
    _lastCountNum: 0,
    _pages: [],                // [{ rawDataUrl, corners, filter, rotation, processedDataUrl }]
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
      this._stableSince = null;
      this._lastDetectTs = 0;
      this._lastCountNum = 0;
      this._torchOn = false;
      this._torchSupported = false;
      this._facingMode = 'environment';
      this._saveFormat = 'pdf';

      this._mountOverlay();
      this._showCameraMode();
    },

    close() {
      this._stopStream();
      this._cameraState = 'idle';
      if (this._overlay) {
        this._overlay.remove();
        this._overlay = null;
      }
      document.body.style.overflow = '';
    },

    _el(id) {
      return this._overlay ? this._overlay.querySelector('#' + id) : document.getElementById(id);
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
      this._videoTrack = null;
      this._torchSupported = false;
    },

    _mountOverlay() {
      if (this._overlay) this._overlay.remove();
      document.body.style.overflow = 'hidden';

      const el = document.createElement('div');
      el.id = 'smart-camera-scanner-overlay';
      el.className = 'fixed inset-0 z-[100] bg-slate-950 text-white flex flex-col select-none';
      document.body.appendChild(el);
      this._overlay = el;
    },

    _vibrate(pattern) {
      try { if (navigator.vibrate) navigator.vibrate(pattern); } catch (_) { /* noop */ }
    },

    _setStatus(text, tone = 'info') {
      const icon = this._el('sc-status-icon');
      const txt = this._el('sc-status-text');
      if (txt) txt.textContent = text;
      if (icon) {
        const cls = tone === 'ok'
          ? 'fa-circle-check text-emerald-400'
          : tone === 'warn'
            ? 'fa-triangle-exclamation text-amber-400'
            : 'fa-camera text-cyan-400';
        icon.className = 'fa-solid ' + cls;
      }
    },

    _setCaptureEnabled(enabled) {
      const btn = this._el('sc-shutter-btn');
      if (!btn) return;
      btn.dataset.ready = enabled ? '1' : '0';
      btn.classList.toggle('opacity-40', !enabled);
      btn.classList.toggle('cursor-not-allowed', !enabled);
      btn.classList.toggle('cursor-pointer', enabled);
    },

    _explainCaptureBlocked() {
      const msgs = {
        starting: 'The camera is still starting up — one moment.',
        blocked: 'The camera is not available. Fix the camera access above, then try again.',
        idle: 'The camera is not running. Tap Retry to start it.'
      };
      const msg = msgs[this._cameraState] || 'The camera is not ready yet.';
      if (window.showToast) window.showToast(msg, 'error');
      this._setStatus(msg, 'warn');
    },

    // ── MODE 1: Live Camera Preview ───────────────────────────────────────────

    _showCameraMode() {
      if (!this._overlay) return;
      this._smoothedQuad = null;
      this._stableSince = null;
      this._lastDetectTs = 0;
      this._lastCountNum = 0;

      this._overlay.innerHTML = `
        <!-- Top Controls -->
        <div class="flex items-center justify-between gap-2 px-3 py-2.5 bg-slate-950/95 backdrop-blur border-b border-white/10 shrink-0">
          <button type="button" id="sc-close-btn" class="w-11 h-11 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center transition shrink-0" aria-label="Close scanner">
            <i class="fa-solid fa-xmark text-base"></i>
          </button>

          <button type="button" id="sc-auto-toggle" class="min-h-[44px] px-3.5 rounded-full text-xs font-bold flex items-center gap-1.5 transition">
            <i class="fa-solid fa-bolt"></i> <span id="sc-auto-label">Auto capture: ON</span>
          </button>

          <div class="flex items-center gap-1.5 shrink-0">
            <button type="button" id="sc-switch-btn" class="w-11 h-11 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center transition" title="Switch camera" aria-label="Switch camera">
              <i class="fa-solid fa-camera-rotate text-base"></i>
            </button>
            <button type="button" id="sc-torch-btn" class="hidden w-11 h-11 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center transition" title="Toggle flash" aria-label="Toggle flash">
              <i class="fa-solid fa-lightbulb text-base"></i>
            </button>
          </div>
        </div>

        <!-- Camera Viewport -->
        <div id="sc-viewport" class="relative flex-1 min-h-0 bg-black flex items-center justify-center overflow-hidden">
          <video id="sc-video" autoplay playsinline muted class="w-full h-full object-contain"></video>
          <canvas id="sc-border-canvas" class="absolute inset-0 w-full h-full pointer-events-none"></canvas>

          <!-- Focus ring (tap to focus) -->
          <div id="sc-focus-ring" class="hidden absolute w-20 h-20 rounded-full border-2 border-white/90 shadow-[0_0_0_9999px_rgba(0,0,0,0)] pointer-events-none"></div>

          <!-- Status Pill (high-contrast: white text + dark scrim) -->
          <div class="absolute top-3 left-1/2 -translate-x-1/2 max-w-[90%] px-4 py-2 rounded-full bg-slate-900/80 border border-white/15 backdrop-blur-md text-[12px] font-bold text-white shadow-lg flex items-center gap-2">
            <i id="sc-status-icon" class="fa-solid fa-camera text-cyan-400"></i>
            <span id="sc-status-text" class="text-white whitespace-nowrap overflow-hidden text-ellipsis">Starting camera…</span>
          </div>

          <!-- Auto-capture countdown -->
          <div id="sc-countdown" class="hidden absolute inset-0 flex items-center justify-center pointer-events-none">
            <div class="w-24 h-24 rounded-full bg-black/55 border-4 border-emerald-400 flex items-center justify-center sc-countdown-pop">
              <span id="sc-countdown-num" class="text-5xl font-black text-white leading-none">3</span>
            </div>
          </div>

          <!-- Camera fallback / error state -->
          <div id="sc-fallback-box" class="hidden absolute inset-0 bg-slate-950/97 flex flex-col items-center justify-center p-6 text-center gap-4">
            <div class="w-16 h-16 rounded-2xl bg-indigo-500/20 border border-indigo-400/30 text-indigo-300 flex items-center justify-center text-3xl">
              <i class="fa-solid fa-camera-slash"></i>
            </div>
            <div class="space-y-1.5 max-w-sm">
              <h3 id="sc-fallback-title" class="text-lg font-extrabold text-white">Camera unavailable</h3>
              <p id="sc-fallback-reason" class="text-xs text-slate-300 leading-relaxed">Camera access was blocked.</p>
            </div>
            <div class="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button type="button" id="sc-retry-btn" class="min-h-[44px] px-5 rounded-xl btn-gradient text-xs font-extrabold inline-flex items-center gap-2">
                <i class="fa-solid fa-rotate-right"></i> Retry
              </button>
              <button type="button" id="sc-switch-btn-2" class="min-h-[44px] px-5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-extrabold inline-flex items-center gap-2">
                <i class="fa-solid fa-camera-rotate"></i> Switch camera
              </button>
              <button type="button" id="sc-import-btn-2" class="min-h-[44px] px-5 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-extrabold inline-flex items-center gap-2">
                <i class="fa-solid fa-image"></i> Import photo
              </button>
            </div>
          </div>
        </div>

        <!-- Page Thumbnail Strip -->
        <div id="sc-thumbs" class="hidden px-3 py-2 bg-slate-900 border-t border-white/10 items-center gap-2 overflow-x-auto shrink-0"></div>

        <!-- Bottom Action Bar -->
        <div class="px-4 py-3 bg-slate-950 border-t border-white/10 flex items-center justify-between gap-3 shrink-0">
          <!-- Import from gallery -->
          <label class="w-14 h-14 rounded-2xl bg-white/10 hover:bg-white/20 flex flex-col items-center justify-center text-slate-200 transition cursor-pointer" title="Import from gallery">
            <i class="fa-solid fa-image text-base"></i>
            <span class="text-[9px] font-bold mt-0.5">Import</span>
            <input type="file" id="sc-import-input" accept="image/*" multiple class="hidden">
          </label>

          <!-- Shutter -->
          <button type="button" id="sc-shutter-btn" data-ready="0" aria-label="Capture page" class="w-[76px] h-[76px] rounded-full border-4 border-white p-1.5 flex items-center justify-center active:scale-95 transition shadow-xl shadow-black/50 cursor-not-allowed">
            <span class="w-full h-full rounded-full bg-white transition block"></span>
          </button>

          <!-- Finish / review -->
          <div class="w-14 flex justify-end">
            <button type="button" id="sc-done-btn" class="hidden w-14 h-14 rounded-2xl bg-emerald-600 hover:bg-emerald-500 flex-col items-center justify-center text-white transition" title="Review & save pages">
              <i class="fa-solid fa-check text-base"></i>
              <span class="text-[9px] font-bold mt-0.5">Done</span>
            </button>
          </div>
        </div>
      `;

      this._wireCameraEvents();
      this._refreshCameraThumbs();
      this._startCamera();
    },

    _wireCameraEvents() {
      const on = (id, evt, fn) => { const el = this._el(id); if (el) el.addEventListener(evt, fn); };

      on('sc-close-btn', 'click', () => this.close());

      on('sc-auto-toggle', 'click', () => {
        this._autoCapture = !this._autoCapture;
        this._stableSince = null;
        this._hideCountdown();
        this._updateAutoToggle();
        if (!this._autoCapture) this._setStatus('Auto capture off — tap the shutter to capture', 'info');
      });

      on('sc-switch-btn', 'click', () => this._switchCamera());
      on('sc-switch-btn-2', 'click', () => this._switchCamera());

      on('sc-torch-btn', 'click', () => this._toggleTorch());

      on('sc-retry-btn', 'click', () => this._startCamera());
      on('sc-import-btn-2', 'click', () => this._el('sc-import-input') && this._el('sc-import-input').click());

      on('sc-shutter-btn', 'click', () => this._captureFromVideo());
      on('sc-done-btn', 'click', () => this._showCropAndFilterMode(this._pages.length - 1));

      on('sc-import-input', 'change', (e) => {
        const files = Array.from(e.target.files || []);
        e.target.value = '';
        this._handleImportedFiles(files);
      });

      const viewport = this._el('sc-viewport');
      if (viewport) viewport.addEventListener('click', (e) => this._handleViewportTap(e));

      this._updateAutoToggle();
    },

    _updateAutoToggle() {
      const btn = this._el('sc-auto-toggle');
      const label = this._el('sc-auto-label');
      if (label) label.textContent = `Auto capture: ${this._autoCapture ? 'ON' : 'OFF'}`;
      if (btn) {
        btn.className = `min-h-[44px] px-3.5 rounded-full text-xs font-bold flex items-center gap-1.5 transition ${this._autoCapture ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-400/40' : 'bg-white/10 text-slate-300 border border-white/15'}`;
      }
    },

    async _startCamera() {
      this._setCameraState('starting');
      this._stopStream();

      try {
        if (!window.isSecureContext) {
          const e = new Error('Insecure context'); e.name = 'InsecureContextError'; throw e;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          const e = new Error('Camera API not supported'); e.name = 'NotSupportedError'; throw e;
        }

        const stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: this._facingMode },
            width: { ideal: 1920 },
            height: { ideal: 1080 }
          },
          audio: false
        });
        this._stream = stream;

        const video = this._el('sc-video');
        if (!video) { this._stopStream(); return; }
        video.srcObject = stream;
        try { await video.play(); } catch (_) { /* autoplay guarded */ }

        this._videoTrack = stream.getVideoTracks()[0] || null;
        this._detectTorchSupport();
        this._setCameraState('ready');
        this._startLoop();
      } catch (err) {
        this._setCameraState('blocked', err);
      }
    },

    _detectTorchSupport() {
      const track = this._videoTrack;
      const torchBtn = this._el('sc-torch-btn');
      let supported = false;
      if (track && typeof track.getCapabilities === 'function') {
        try {
          const caps = track.getCapabilities();
          supported = !!(caps && (caps.torch || (caps.fillLightMode && caps.fillLightMode.includes('flash'))));
        } catch (_) { supported = false; }
      }
      this._torchSupported = supported;
      if (torchBtn) torchBtn.classList.toggle('hidden', !supported);
    },

    async _toggleTorch() {
      if (!this._videoTrack || !this._torchSupported) return;
      this._torchOn = !this._torchOn;
      try {
        await this._videoTrack.applyConstraints({ advanced: [{ torch: this._torchOn }] });
        const btn = this._el('sc-torch-btn');
        if (btn) {
          btn.classList.toggle('bg-amber-400', this._torchOn);
          btn.classList.toggle('text-slate-900', this._torchOn);
        }
      } catch (_) { this._torchOn = !this._torchOn; }
    },

    _switchCamera() {
      this._facingMode = this._facingMode === 'environment' ? 'user' : 'environment';
      this._torchOn = false;
      this._startCamera();
    },

    _setCameraState(state, err) {
      this._cameraState = state;
      const fallback = this._el('sc-fallback-box');
      const countdown = this._el('sc-countdown');
      if (countdown) countdown.classList.add('hidden');

      if (state === 'starting') {
        if (fallback) fallback.classList.add('hidden');
        this._setCaptureEnabled(false);
        this._setStatus('Starting camera…', 'info');
        return;
      }

      if (state === 'ready') {
        if (fallback) fallback.classList.add('hidden');
        this._setCaptureEnabled(true);
        this._setStatus(this._autoCapture ? 'Ready — align the document in the frame' : 'Ready — tap the shutter to capture', 'ok');
        return;
      }

      // blocked / error
      this._setCaptureEnabled(false);
      const info = classifyCameraError(err || {});
      const titleEl = this._el('sc-fallback-title');
      const reasonEl = this._el('sc-fallback-reason');
      if (titleEl) titleEl.textContent = info.title;
      if (reasonEl) reasonEl.textContent = info.message;
      if (fallback) fallback.classList.remove('hidden');
      this._setStatus('Camera blocked', 'warn');
    },

    // Best-effort tap-to-focus
    async _handleViewportTap(e) {
      const fallback = this._el('sc-fallback-box');
      if (fallback && !fallback.classList.contains('hidden')) return;

      const ring = this._el('sc-focus-ring');
      const viewport = this._el('sc-viewport');
      if (ring && viewport) {
        const r = viewport.getBoundingClientRect();
        const x = e.clientX - r.left;
        const y = e.clientY - r.top;
        ring.style.left = (x - 40) + 'px';
        ring.style.top = (y - 40) + 'px';
        ring.classList.remove('hidden');
        ring.classList.remove('sc-focus-pulse');
        void ring.offsetWidth;
        ring.classList.add('sc-focus-pulse');
        setTimeout(() => ring.classList.add('hidden'), 700);
      }

      const track = this._videoTrack;
      if (!track || typeof track.getCapabilities !== 'function') return;
      try {
        const caps = track.getCapabilities();
        if (caps.focusMode && caps.focusMode.length) {
          const rect = this._el('sc-video').getBoundingClientRect();
          const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
          const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
          const advanced = [{ focusMode: caps.focusMode.includes('single-shot') ? 'single-shot' : caps.focusMode[0] }];
          if (caps.pointsOfInterest) advanced[0].pointsOfInterest = [{ x: nx, y: ny }];
          await track.applyConstraints({ advanced });
        }
      } catch (_) { /* not supported — visual feedback only */ }
    },

    _startLoop() {
      const loop = (ts) => {
        if (!this._overlay || !this._el('sc-video')) return;
        const video = this._el('sc-video');
        const canvas = this._el('sc-border-canvas');

        if (video && canvas && video.readyState >= 2 && this._cameraState === 'ready') {
          if (ts - this._lastDetectTs > DETECT_INTERVAL) {
            this._lastDetectTs = ts;
            const rect = video.getBoundingClientRect();
            if (rect.width && rect.height) {
              canvas.width = rect.width;
              canvas.height = rect.height;
            }
            this._processDetection(video, canvas, ts);
          }
        }
        this._rafId = requestAnimationFrame(loop);
      };
      this._rafId = requestAnimationFrame(loop);
    },

    _processDetection(video, canvas, ts) {
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      const detected = detectDocumentQuad(video, 200);

      if (!detected) {
        this._smoothedQuad = null;
        this._stableSince = null;
        this._lastCountNum = 0;
        this._hideCountdown();
        this._setStatus('Align the document inside the frame', 'info');
        return;
      }

      const ordered = orderQuadPoints(detected);

      if (!this._smoothedQuad) {
        this._smoothedQuad = ordered;
      } else {
        let maxMove = 0;
        const prev = this._smoothedQuad;
        this._smoothedQuad = prev.map((p, i) => {
          const m = dist(p, ordered[i]);
          if (m > maxMove) maxMove = m;
          return { x: p.x + (ordered[i].x - p.x) * 0.35, y: p.y + (ordered[i].y - p.y) * 0.35 };
        });

        const normMove = maxMove / Math.max(1, video.videoWidth);
        const stable = normMove < MOVE_TOLERANCE;

        if (this._autoCapture && stable) {
          if (!this._stableSince) this._stableSince = ts;
          const elapsed = ts - this._stableSince;

          if (elapsed >= AUTO_CAPTURE_DELAY) {
            this._stableSince = null;
            this._hideCountdown();
            this._lastCountNum = 0;
            this._vibrate([45, 35, 70]);
            this._captureFromVideo();
            return;
          }

          const n = Math.max(1, Math.ceil((AUTO_CAPTURE_DELAY - elapsed) / 1000));
          if (n !== this._lastCountNum) {
            this._lastCountNum = n;
            this._vibrate(25);
          }
          this._showCountdown(n);
          this._setStatus(`Hold steady — capturing in ${n}…`, 'warn');
        } else {
          this._stableSince = null;
          this._lastCountNum = 0;
          this._hideCountdown();
          this._setStatus(
            this._autoCapture ? 'Document detected — hold steady' : 'Document detected — tap the shutter',
            'ok'
          );
        }
      }

      // Map normalized video coords -> letterboxed canvas coords (object-contain)
      const vw = video.videoWidth, vh = video.videoHeight;
      const scale = Math.min(canvas.width / vw, canvas.height / vh);
      const offX = (canvas.width - vw * scale) / 2;
      const offY = (canvas.height - vh * scale) / 2;
      const mapped = this._smoothedQuad.map(p => ({ x: offX + p.x * scale, y: offY + p.y * scale }));

      const stableNow = !!this._stableSince || this._stableSince === 0;

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(mapped[0].x, mapped[0].y);
      for (let i = 1; i < 4; i++) ctx.lineTo(mapped[i].x, mapped[i].y);
      ctx.closePath();
      ctx.fillStyle = 'rgba(34, 211, 238, 0.16)';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = stableNow ? '#34d399' : '#22d3ee';
      ctx.shadowColor = stableNow ? '#34d399' : '#22d3ee';
      ctx.shadowBlur = 14;
      ctx.stroke();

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
    },

    _showCountdown(n) {
      const wrap = this._el('sc-countdown');
      const num = this._el('sc-countdown-num');
      if (num) num.textContent = String(n);
      if (wrap) wrap.classList.remove('hidden');
    },

    _hideCountdown() {
      const wrap = this._el('sc-countdown');
      if (wrap) wrap.classList.add('hidden');
    },

    _captureFromVideo() {
      const video = this._el('sc-video');
      if (this._cameraState !== 'ready' || !video || !video.videoWidth) {
        this._explainCaptureBlocked();
        return;
      }

      const cap = document.createElement('canvas');
      cap.width = video.videoWidth;
      cap.height = video.videoHeight;
      cap.getContext('2d').drawImage(video, 0, 0, cap.width, cap.height);

      const rawDataUrl = cap.toDataURL('image/jpeg', 0.94);
      const detected = this._smoothedQuad || detectDocumentQuad(cap, 220);
      const corners = detected
        ? detected.map(p => ({ x: p.x / cap.width, y: p.y / cap.height }))
        : [{ x: 0.08, y: 0.08 }, { x: 0.92, y: 0.08 }, { x: 0.92, y: 0.92 }, { x: 0.08, y: 0.92 }];

      this._vibrate(40);
      this._stopStream();
      this._cameraState = 'idle';
      this._pages.push({
        rawDataUrl,
        corners,
        filter: DEFAULT_FILTER,
        rotation: 0,
        processedDataUrl: null
      });
      this._showCropAndFilterMode(this._pages.length - 1);
    },

    _handleImportedFiles(files) {
      const images = (files || []).filter(f => f && f.type && f.type.startsWith('image/'));
      if (!images.length) {
        if (window.showToast) window.showToast('Please choose image files.', 'error');
        return;
      }
      if (window.showToast) window.showToast(`Importing ${images.length} image${images.length > 1 ? 's' : ''}…`, 'info');

      let pending = images.length;
      const firstNewIdx = this._pages.length;
      images.forEach((file) => {
        const reader = new FileReader();
        reader.onload = (e) => {
          const img = new Image();
          img.onload = () => {
            const tmp = document.createElement('canvas');
            const maxDim = 2000;
            const s = Math.min(1, maxDim / Math.max(img.width, img.height));
            tmp.width = Math.max(1, Math.round(img.width * s));
            tmp.height = Math.max(1, Math.round(img.height * s));
            tmp.getContext('2d').drawImage(img, 0, 0, tmp.width, tmp.height);

            const detected = detectDocumentQuad(tmp, 220);
            const corners = detected
              ? detected.map(p => ({ x: p.x / tmp.width, y: p.y / tmp.height }))
              : [{ x: 0.06, y: 0.06 }, { x: 0.94, y: 0.06 }, { x: 0.94, y: 0.94 }, { x: 0.06, y: 0.94 }];

            this._pages.push({
              rawDataUrl: tmp.toDataURL('image/jpeg', 0.94),
              corners,
              filter: DEFAULT_FILTER,
              rotation: 0,
              processedDataUrl: null
            });

            pending--;
            if (pending === 0) {
              this._stopStream();
              this._cameraState = 'idle';
              this._showCropAndFilterMode(firstNewIdx);
            }
          };
          img.onerror = () => {
            pending--;
            if (pending === 0 && this._pages.length) this._showCropAndFilterMode(this._pages.length - 1);
          };
          img.src = e.target.result;
        };
        reader.onerror = () => {
          pending--;
          if (pending === 0 && this._pages.length) this._showCropAndFilterMode(this._pages.length - 1);
        };
        reader.readAsDataURL(file);
      });
    },

    // ── MODE 2: Crop Handles, Perspective Warp, Filters & Multi-Page ──────────

    _renderProcessedPage(pageObj) {
      return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
          const src = document.createElement('canvas');
          src.width = img.width;
          src.height = img.height;
          src.getContext('2d').drawImage(img, 0, 0);

          const absCorners = pageObj.corners.map(c => ({ x: c.x * src.width, y: c.y * src.height }));
          let warped = perspectiveWarpCanvas(src, absCorners, 1600);
          const turns = Math.round(((pageObj.rotation % 360) + 360) % 360 / 90);
          for (let r = 0; r < turns; r++) warped = rotateCanvas90(warped);
          applyDocumentFilter(warped, pageObj.filter || DEFAULT_FILTER);
          const dataUrl = warped.toDataURL('image/jpeg', 0.92);
          pageObj.processedDataUrl = dataUrl;
          resolve(dataUrl);
        };
        img.onerror = () => resolve(pageObj.rawDataUrl);
        img.src = pageObj.rawDataUrl;
      });
    },

    _showCropAndFilterMode(pageIdx, subMode = 'crop') {
      if (!this._overlay || !this._pages[pageIdx]) {
        if (!this._pages.length) this._showCameraMode();
        return;
      }
      this._editingIdx = pageIdx;
      const page = this._pages[pageIdx];
      const isCrop = subMode === 'crop';

      this._overlay.innerHTML = `
        <!-- Top Bar -->
        <div class="flex items-center justify-between px-3 py-2.5 bg-slate-900 border-b border-white/10 gap-2 shrink-0">
          <button type="button" id="ce-retake-btn" class="min-h-[44px] px-3 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold flex items-center gap-1.5 transition">
            <i class="fa-solid fa-camera-rotate"></i> Retake
          </button>

          <div class="flex bg-slate-950 rounded-xl p-1 border border-white/10">
            <button type="button" id="ce-tab-crop" class="min-h-[40px] px-3 rounded-lg text-xs font-extrabold transition ${isCrop ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'}">
              <i class="fa-solid fa-crop-simple mr-1"></i> Borders
            </button>
            <button type="button" id="ce-tab-filter" class="min-h-[40px] px-3 rounded-lg text-xs font-extrabold transition ${!isCrop ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:text-white'}">
              <i class="fa-solid fa-sliders mr-1"></i> Filter
            </button>
          </div>

          <button type="button" id="ce-close-btn" class="w-11 h-11 rounded-full bg-white/10 hover:bg-red-500/80 flex items-center justify-center transition" aria-label="Close">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>

        <!-- Editor Area -->
        <div class="flex-1 min-h-0 relative bg-slate-950 flex items-center justify-center p-3 sm:p-5 overflow-hidden">
          <div id="ce-stage" class="relative inline-flex items-center justify-center max-w-full max-h-full">
            <img id="ce-img" src="${isCrop ? page.rawDataUrl : (page.processedDataUrl || page.rawDataUrl)}" class="max-w-full max-h-[52vh] object-contain rounded-lg shadow-2xl block pointer-events-none select-none" alt="Scanned page">
            ${isCrop ? `<svg id="ce-crop-svg" class="absolute inset-0 w-full h-full overflow-visible touch-none"></svg>` : ''}
            <div id="ce-processing-spinner" class="hidden absolute inset-0 bg-slate-950/60 flex items-center justify-center rounded-lg">
              <i class="fa-solid fa-circle-notch fa-spin text-2xl text-cyan-400"></i>
            </div>
          </div>
        </div>

        <!-- Filters / Rotate Bar (filter mode) -->
        ${!isCrop ? `
          <div class="px-3 py-2.5 bg-slate-900/95 border-t border-white/10 flex flex-wrap items-center justify-center gap-2 shrink-0">
            ${FILTERS.map(f => `
              <button type="button" data-filter="${f.id}" class="ce-filter-btn min-h-[44px] px-3 rounded-xl text-xs font-bold flex items-center gap-1.5 transition ${page.filter === f.id ? 'bg-indigo-600 text-white shadow' : 'bg-white/10 text-slate-300 hover:bg-white/20'}">
                <i class="fa-solid ${f.icon}"></i> ${f.label}
              </button>
            `).join('')}
            <button type="button" id="ce-rotate-btn" class="min-h-[44px] px-3 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold text-white flex items-center gap-1.5 transition">
              <i class="fa-solid fa-rotate-right"></i> Rotate 90°
            </button>
          </div>
        ` : `
          <div class="px-3 py-2.5 bg-slate-900/95 border-t border-white/10 flex items-center justify-center gap-3 shrink-0 flex-wrap">
            <span class="text-[11px] text-slate-300"><i class="fa-solid fa-hand-pointer text-cyan-400 mr-1"></i> Drag the 4 corners to fit the page, then apply.</span>
            <button type="button" id="ce-apply-crop-btn" class="min-h-[44px] px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-extrabold text-xs transition">
              Apply &amp; Deskew <i class="fa-solid fa-arrow-right ml-1"></i>
            </button>
          </div>
        `}

        <!-- Multi-page Thumbnail Strip (reorder / delete) -->
        <div class="px-3 py-2 bg-slate-900 border-t border-white/10 flex items-center gap-2 overflow-x-auto shrink-0">
          <button type="button" id="ce-add-page-btn" class="shrink-0 w-14 h-[68px] rounded-lg border-2 border-dashed border-white/25 hover:border-cyan-400 flex flex-col items-center justify-center text-slate-300 transition" title="Add page">
            <i class="fa-solid fa-plus"></i>
            <span class="text-[9px] font-bold mt-0.5">Page</span>
          </button>
          ${this._thumbsHtml(pageIdx)}
        </div>

        <!-- Save Bar -->
        <div class="px-3 py-3 bg-slate-950 border-t border-white/10 flex flex-wrap items-center gap-2 justify-between shrink-0">
          <input type="text" id="ce-filename-input" value="${defaultScanFilename()}" placeholder="Document name" class="flex-1 min-w-[150px] bg-slate-900 border border-white/20 rounded-xl px-3 py-2.5 text-xs font-bold text-white outline-none focus:border-cyan-400">
          <select id="ce-format-select" class="bg-slate-900 border border-white/20 rounded-xl px-2.5 py-2.5 text-xs font-bold text-white outline-none">
            <option value="pdf" ${this._saveFormat === 'pdf' ? 'selected' : ''}>PDF (${this._pages.length}p)</option>
            <option value="image" ${this._saveFormat === 'image' ? 'selected' : ''}>JPG</option>
          </select>
          <button type="button" id="ce-download-btn" class="min-h-[44px] px-4 rounded-xl bg-white/10 hover:bg-white/20 text-white font-extrabold text-xs flex items-center gap-1.5 transition">
            <i class="fa-solid fa-download"></i> Download
          </button>
          <button type="button" id="ce-save-btn" class="min-h-[44px] px-5 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 hover:opacity-95 text-white font-extrabold text-xs flex items-center gap-1.5 shadow-lg transition">
            <i class="fa-solid fa-floppy-disk"></i> Save to Documents
          </button>
        </div>
      `;

      this._wireCropEvents(pageIdx, subMode);
    },

    _thumbsHtml(activeIdx) {
      return this._pages.map((p, i) => `
        <div class="relative shrink-0 rounded-lg border-2 ${i === activeIdx ? 'border-cyan-400' : 'border-white/15'} overflow-hidden bg-black" data-page-idx="${i}">
          <img src="${p.processedDataUrl || p.rawDataUrl}" class="w-12 h-16 object-cover block" alt="Page ${i + 1}">
          <span class="absolute bottom-0 left-0 right-0 bg-black/70 text-[9px] font-bold text-center py-0.5 text-white">${i + 1}</span>
          <div class="absolute top-0 right-0 flex">
            <button type="button" data-del-idx="${i}" title="Delete page" class="w-5 h-5 bg-red-600 text-white text-[9px] flex items-center justify-center"><i class="fa-solid fa-xmark"></i></button>
          </div>
          <div class="absolute bottom-5 left-0 right-0 flex justify-between px-0.5">
            <button type="button" data-move-left="${i}" title="Move left" class="w-5 h-5 rounded bg-black/60 text-white text-[9px] flex items-center justify-center ${i === 0 ? 'opacity-30 pointer-events-none' : ''}"><i class="fa-solid fa-chevron-left"></i></button>
            <button type="button" data-move-right="${i}" title="Move right" class="w-5 h-5 rounded bg-black/60 text-white text-[9px] flex items-center justify-center ${i === this._pages.length - 1 ? 'opacity-30 pointer-events-none' : ''}"><i class="fa-solid fa-chevron-right"></i></button>
          </div>
        </div>
      `).join('');
    },

    _refreshCameraThumbs() {
      const strip = this._el('sc-thumbs');
      const doneBtn = this._el('sc-done-btn');
      const has = this._pages.length > 0;
      if (doneBtn) doneBtn.classList.toggle('hidden', !has);
      if (doneBtn) doneBtn.classList.toggle('flex', has);
      if (!strip) return;
      if (!has) {
        strip.classList.add('hidden');
        strip.classList.remove('flex');
        return;
      }
      strip.classList.remove('hidden');
      strip.classList.add('flex');
      strip.innerHTML = `
        <span class="text-[10px] font-bold text-slate-400 shrink-0 pr-1">${this._pages.length} page${this._pages.length > 1 ? 's' : ''}</span>
        ${this._pages.map((p, i) => `
          <button type="button" data-cam-page-idx="${i}" class="relative shrink-0 rounded-lg border-2 ${i === this._pages.length - 1 ? 'border-cyan-400' : 'border-white/15'} overflow-hidden bg-black">
            <img src="${p.processedDataUrl || p.rawDataUrl}" class="w-10 h-14 object-cover block" alt="Page ${i + 1}">
            <span class="absolute bottom-0 left-0 right-0 bg-black/70 text-[8px] font-bold text-center text-white">${i + 1}</span>
          </button>
        `).join('')}
      `;
      strip.querySelectorAll('[data-cam-page-idx]').forEach(el => {
        el.onclick = () => this._showCropAndFilterMode(parseInt(el.dataset.camPageIdx, 10));
      });
    },

    _wireCropEvents(pageIdx, subMode) {
      const isCrop = subMode === 'crop';
      const page = this._pages[pageIdx];
      const on = (id, evt, fn) => { const el = this._el(id); if (el) el.addEventListener(evt, fn); };

      on('ce-close-btn', 'click', () => this.close());
      on('ce-retake-btn', 'click', () => {
        this._pages.splice(pageIdx, 1);
        if (this._pages.length === 0) this._showCameraMode();
        else this._showCropAndFilterMode(Math.max(0, pageIdx - 1), 'crop');
      });
      on('ce-tab-crop', 'click', () => this._showCropAndFilterMode(pageIdx, 'crop'));
      on('ce-tab-filter', 'click', async () => {
        await this._renderProcessedPage(page);
        this._showCropAndFilterMode(pageIdx, 'filter');
      });
      on('ce-add-page-btn', 'click', () => this._showCameraMode());
      on('ce-format-select', 'change', (e) => { this._saveFormat = e.target.value; });
      on('ce-save-btn', 'click', () => this._saveScan('save'));
      on('ce-download-btn', 'click', () => this._saveScan('download'));

      // Thumbnail strip interactions
      this._overlay.querySelectorAll('[data-page-idx]').forEach(el => {
        el.addEventListener('click', async (e) => {
          if (e.target.closest('button')) return;
          const idx = parseInt(el.dataset.pageIdx, 10);
          this._showCropAndFilterMode(idx, subMode);
        });
      });
      this._overlay.querySelectorAll('[data-del-idx]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const delIdx = parseInt(btn.dataset.delIdx, 10);
          this._pages.splice(delIdx, 1);
          if (!this._pages.length) { this._showCameraMode(); return; }
          this._showCropAndFilterMode(Math.max(0, Math.min(delIdx, this._pages.length - 1)), subMode);
        });
      });
      this._overlay.querySelectorAll('[data-move-left]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const i = parseInt(btn.dataset.moveLeft, 10);
          if (i > 0) {
            [this._pages[i - 1], this._pages[i]] = [this._pages[i], this._pages[i - 1]];
            this._showCropAndFilterMode(i - 1, subMode);
          }
        });
      });
      this._overlay.querySelectorAll('[data-move-right]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const i = parseInt(btn.dataset.moveRight, 10);
          if (i < this._pages.length - 1) {
            [this._pages[i + 1], this._pages[i]] = [this._pages[i], this._pages[i + 1]];
            this._showCropAndFilterMode(i + 1, subMode);
          }
        });
      });

      if (isCrop) {
        on('ce-apply-crop-btn', 'click', async () => {
          const sp = this._el('ce-processing-spinner');
          if (sp) sp.classList.remove('hidden');
          await this._renderProcessedPage(page);
          this._showCropAndFilterMode(pageIdx, 'filter');
        });
        const imgEl = this._el('ce-img');
        if (imgEl) {
          if (imgEl.complete) this._attachCropHandles(page);
          else imgEl.onload = () => this._attachCropHandles(page);
        }
      } else {
        this._overlay.querySelectorAll('.ce-filter-btn').forEach(btn => {
          btn.addEventListener('click', async () => {
            page.filter = btn.dataset.filter;
            const sp = this._el('ce-processing-spinner');
            if (sp) sp.classList.remove('hidden');
            const outUrl = await this._renderProcessedPage(page);
            const imgEl = this._el('ce-img');
            if (imgEl) imgEl.src = outUrl;
            if (sp) sp.classList.add('hidden');
            this._overlay.querySelectorAll('.ce-filter-btn').forEach(b => {
              const active = b.dataset.filter === page.filter;
              b.className = `ce-filter-btn min-h-[44px] px-3 rounded-xl text-xs font-bold flex items-center gap-1.5 transition ${active ? 'bg-indigo-600 text-white shadow' : 'bg-white/10 text-slate-300 hover:bg-white/20'}`;
            });
          });
        });
        on('ce-rotate-btn', 'click', async () => {
          page.rotation = (page.rotation + 90) % 360;
          const sp = this._el('ce-processing-spinner');
          if (sp) sp.classList.remove('hidden');
          const outUrl = await this._renderProcessedPage(page);
          const imgEl = this._el('ce-img');
          if (imgEl) imgEl.src = outUrl;
          if (sp) sp.classList.add('hidden');
        });
      }
    },

    _attachCropHandles(page) {
      const img = this._el('ce-img');
      const svg = this._el('ce-crop-svg');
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
            <circle cx="${p.x}" cy="${p.y}" r="22" fill="transparent" data-handle="${i}" style="cursor:grab; touch-action:none;"></circle>
            <circle cx="${p.x}" cy="${p.y}" r="10" fill="#ffffff" stroke="#06b6d4" stroke-width="3" pointer-events="none"></circle>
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
      if (img.decode) img.decode().then(draw).catch(() => {});
    },

    _makeThumb(dataUrl) {
      return new Promise((resolve) => {
        const im = new Image();
        im.onload = () => {
          const c = document.createElement('canvas');
          const s = 260 / Math.max(im.width, im.height);
          c.width = Math.max(1, Math.round(im.width * s));
          c.height = Math.max(1, Math.round(im.height * s));
          c.getContext('2d').drawImage(im, 0, 0, c.width, c.height);
          resolve(c.toDataURL('image/jpeg', 0.72));
        };
        im.onerror = () => resolve(null);
        im.src = dataUrl;
      });
    },

    async _buildPdfBlob(dataUrls) {
      const { jsPDF } = window.jspdf || {};
      if (!jsPDF) throw new Error('PDF engine is not loaded. Please refresh and try again.');
      let doc = null;
      for (let i = 0; i < dataUrls.length; i++) {
        const im = await new Promise((res, rej) => {
          const img = new Image();
          img.onload = () => res(img);
          img.onerror = rej;
          img.src = dataUrls[i];
        });
        const orientation = im.width > im.height ? 'l' : 'p';
        const size = [im.width * 0.75, im.height * 0.75];
        if (i === 0) doc = new jsPDF({ orientation, unit: 'pt', format: size });
        else doc.addPage(size, orientation);
        doc.addImage(dataUrls[i], 'JPEG', 0, 0, size[0], size[1], undefined, 'FAST');
      }
      return doc.output('blob');
    },

    _triggerDownload(blob, filename) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1500);
    },

    async _saveScan(mode) {
      const saveBtn = this._el('ce-save-btn');
      const dlBtn = this._el('ce-download-btn');
      const active = mode === 'download' ? dlBtn : saveBtn;
      const originalHtml = active ? active.innerHTML : '';
      const setBusy = (busy) => {
        if (active) {
          active.disabled = busy;
          active.innerHTML = busy ? '<i class="fa-solid fa-circle-notch fa-spin mr-1"></i> Working…' : originalHtml;
        }
      };
      setBusy(true);

      try {
        const baseName = (this._el('ce-filename-input')?.value || defaultScanFilename()).trim() || defaultScanFilename();
        const format = this._el('ce-format-select')?.value || 'pdf';

        const dataUrls = [];
        for (const p of this._pages) {
          dataUrls.push(p.processedDataUrl || await this._renderProcessedPage(p));
        }

        const thumb = await this._makeThumb(dataUrls[0]);
        const outputs = [];

        if (format === 'image') {
          for (let i = 0; i < dataUrls.length; i++) {
            const name = dataUrls.length > 1
              ? `${baseName.replace(/\.(jpe?g)$/i, '')}_${i + 1}.jpg`
              : `${baseName.replace(/\.(jpe?g)$/i, '')}.jpg`;
            outputs.push({ name, blob: dataUrlToBlob(dataUrls[i]), mimeType: 'image/jpeg', pageCount: 1 });
          }
        } else {
          const blob = await this._buildPdfBlob(dataUrls);
          const name = baseName.toLowerCase().endsWith('.pdf') ? baseName : `${baseName}.pdf`;
          outputs.push({ name, blob, mimeType: 'application/pdf', pageCount: dataUrls.length });
        }

        if (mode === 'download') {
          outputs.forEach(o => this._triggerDownload(o.blob, o.name));
          if (window.showToast) window.showToast(outputs.length > 1 ? `Downloaded ${outputs.length} files.` : `Downloaded "${outputs[0].name}".`, 'success');
          setBusy(false);
          return;
        }

        // Save into the Documents workspace
        let first = null;
        for (const o of outputs) {
          const saved = await DriveStorage.saveFileBlob({
            name: o.name,
            blob: o.blob,
            mimeType: o.mimeType,
            parentId: this._targetFolderId,
            thumbnail: thumb,
            isScan: true,
            pageCount: o.pageCount
          });
          if (!first) first = saved;
        }

        const cb = this._onSaved;
        this.close();
        if (window.showToast) window.showToast(`Saved to My Documents${outputs.length > 1 ? ` (${outputs.length} files)` : ''}.`, 'success');
        if (cb) cb(first);
      } catch (err) {
        console.error('[CameraScanner] save error:', err);
        if (window.showToast) window.showToast(err.message || 'Failed to save scan.', 'error');
        setBusy(false);
      }
    }
  };

  window.CameraScanner = CameraScanner;
})();
