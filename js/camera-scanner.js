/**
 * StudioSuite 50 — Smart Camera Document Scanner
 * 100% client-side, zero paid APIs, no login.
 *
 * Features
 *  - Rear camera by default, full resolution, correct (non-stretched) aspect ratio
 *  - Static alignment grid overlay in the live viewport (rule-of-thirds + document frame)
 *  - Robust permission/error handling (friendly messages, Retry, front/back switch, non-HTTPS notice)
 *  - Capture button disabled until a live stream is actually running
 *  - Tap-to-focus (best effort) and flash/torch toggle (when supported)
 *  - Frame-stability based auto-capture (3..2..1 countdown + haptics)
 *  - Auto edge detection + perspective correction (deskew) using OpenCV.js (loaded on demand)
 *  - The page is saved EXACTLY as captured after crop/deskew — no filters, no colour changes
 *  - Optional manual rectangular crop (draggable edges/corners) as a fallback
 *  - Multi-page session with reorder / delete, custom file name (name-1, name-2, …)
 *  - Image-only export: JPG (default) / PNG / WebP — separate files or a ZIP archive
 *  - Download and "Save to Documents" (IndexedDB) — no PDF is ever produced
 */
(function () {
  'use strict';

  const AUTO_CAPTURE_DELAY = 3000;   // ms of frame stability before auto-capture (3-2-1)
  const STABLE_FRAME_DIFF = 4.0;     // avg per-channel luma delta below which the frame is "stable"
  const DETECT_INTERVAL = 70;        // ms throttle between overlay / stability passes
  const OPENCV_URL = 'https://docs.opencv.org/4.10.0/opencv.js';
  const QUAD_INSET = 0.008;          // pull the detected quad in slightly (avoid background bleed)

  const FORMATS = {
    jpg:  { mime: 'image/jpeg', ext: 'jpg',  quality: 0.92 },
    png:  { mime: 'image/png',  ext: 'png',  quality: undefined },
    webp: { mime: 'image/webp', ext: 'webp', quality: 0.92 }
  };

  // ── Small helpers ───────────────────────────────────────────────────────────

  const clamp01 = (v) => Math.max(0, Math.min(1, v));
  const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

  function defaultScanFilename() {
    const now = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `Scan_${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}-${pad(now.getMinutes())}`;
  }

  // Removes characters that are illegal in file names and trims the result.
  function sanitizeName(name) {
    return String(name || '')
      .trim()
      .replace(/[\\/:*?"<>|]+/g, '-')
      .replace(/\s+/g, ' ')
      .replace(/^\.+/, '')
      .replace(/[.\s]+$/, '')
      .slice(0, 80);
  }

  function stripExt(name) {
    return String(name || '').replace(/\.(jpe?g|png|webp|pdf)$/i, '');
  }

  function dataUrlToBlob(dataUrl) {
    const [head, body] = dataUrl.split(',');
    const mime = (head.match(/data:([^;]+)/) || [, 'application/octet-stream'])[1];
    const bin = atob(body);
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return new Blob([arr], { type: mime });
  }

  function loadImageToCanvas(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = img.naturalWidth || img.width;
        c.height = img.naturalHeight || img.height;
        c.getContext('2d').drawImage(img, 0, 0);
        resolve(c);
      };
      img.onerror = () => reject(new Error('Could not read the captured image.'));
      img.src = dataUrl;
    });
  }

  // Crops a normalized rectangle (0..1) out of a source canvas at native resolution.
  function cropCanvasRect(sourceCanvas, rect) {
    const sw = sourceCanvas.width;
    const sh = sourceCanvas.height;
    const x = Math.max(0, Math.min(sw - 1, Math.round(clamp01(rect.x) * sw)));
    const y = Math.max(0, Math.min(sh - 1, Math.round(clamp01(rect.y) * sh)));
    const w = Math.max(1, Math.min(sw - x, Math.round(clamp01(rect.w) * sw)));
    const h = Math.max(1, Math.min(sh - y, Math.round(clamp01(rect.h) * sh)));

    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    out.getContext('2d').drawImage(sourceCanvas, x, y, w, h, 0, 0, w, h);
    return out;
  }

  // Applies a normalized drag delta to a crop rectangle and keeps it valid.
  function resizeCropRect(start, mode, dx, dy) {
    const MIN = 0.06;
    if (mode === 'move') {
      return {
        x: Math.max(0, Math.min(Math.max(0, 1 - start.w), start.x + dx)),
        y: Math.max(0, Math.min(Math.max(0, 1 - start.h), start.y + dy)),
        w: start.w,
        h: start.h
      };
    }
    let l = start.x, t = start.y, r = start.x + start.w, b = start.y + start.h;
    if (mode.indexOf('w') !== -1) l = Math.max(0, Math.min(r - MIN, l + dx));
    if (mode.indexOf('e') !== -1) r = Math.min(1, Math.max(l + MIN, r + dx));
    if (mode.indexOf('n') !== -1) t = Math.max(0, Math.min(b - MIN, t + dy));
    if (mode.indexOf('s') !== -1) b = Math.min(1, Math.max(t + MIN, b + dy));
    return { x: l, y: t, w: r - l, h: b - t };
  }

  // Sorts four arbitrary points into [top-left, top-right, bottom-right, bottom-left].
  function orderQuad(pts) {
    const sum = pts.map(p => p.x + p.y);
    const diff = pts.map(p => p.x - p.y);
    const at = (arr, fn) => arr.indexOf(fn === 'min' ? Math.min(...arr) : Math.max(...arr));
    return [
      pts[at(sum, 'min')],   // top-left
      pts[at(diff, 'max')],  // top-right
      pts[at(sum, 'max')],   // bottom-right
      pts[at(diff, 'min')]   // bottom-left
    ];
  }

  // Normalized bounding box of a quad — used as the manual-crop starting rect / fallback.
  function bboxOfQuad(quad) {
    if (!quad || quad.length !== 4) return { x: 0, y: 0, w: 1, h: 1 };
    const xs = quad.map(p => p.x), ys = quad.map(p => p.y);
    const x = clamp01(Math.min(...xs)), y = clamp01(Math.min(...ys));
    return {
      x,
      y,
      w: clamp01(Math.max(...xs)) - x,
      h: clamp01(Math.max(...ys)) - y
    };
  }

  // ── OpenCV.js loader (lazy, single-flight) ──────────────────────────────────

  let _cvPromise = null;
  function ensureCv() {
    if (window.__cvReady && window.cv) return Promise.resolve(window.cv);
    if (_cvPromise) return _cvPromise;

    _cvPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = OPENCV_URL;
      script.async = true;
      script.onerror = () => reject(new Error('OpenCV.js failed to load'));

      script.onload = () => {
        const started = Date.now();
        const tick = () => {
          const c = window.cv;
          if (c && typeof c.imread === 'function' && typeof c.findContours === 'function') {
            window.__cvReady = true;
            resolve(c);
            return;
          }
          if (Date.now() - started > 45000) { reject(new Error('OpenCV.js timed out')); return; }
          setTimeout(tick, 60);
        };
        tick();
      };

      document.head.appendChild(script);
    });

    return _cvPromise;
  }

  // ── Document detection + perspective correction ─────────────────────────────

  // Iterates the external contours of a binary Mat and returns the largest convex 4-gon.
  function findLargestQuad(cv, bin, w, h) {
    const contours = new cv.MatVector();
    const hierarchy = new cv.Mat();
    let best = null, bestArea = 0;
    try {
      cv.findContours(bin, contours, hierarchy, cv.RETR_EXTERNAL, cv.CHAIN_APPROX_SIMPLE);
      const imgArea = w * h;
      for (let i = 0; i < contours.size(); i++) {
        const c = contours.get(i);
        const area = cv.contourArea(c);
        if (area > imgArea * 0.12 && area > bestArea) {
          const peri = cv.arcLength(c, true);
          const approx = new cv.Mat();
          cv.approxPolyDP(c, approx, 0.02 * peri, true);
          if (approx.rows === 4 && cv.isContourConvex(approx)) {
            if (best) best.delete();
            best = approx;
            bestArea = area;
          } else {
            approx.delete();
          }
        }
        c.delete();
      }
    } catch (_) { /* ignore — handled by caller */ }
    contours.delete();
    hierarchy.delete();
    return best;
  }

  // Reads 4 corner points out of an approxPolyDP Mat, normalized to 0..1.
  function quadMatToNormalized(cv, mat, w, h) {
    const pts = [];
    for (let i = 0; i < 4; i++) {
      pts.push({ x: mat.data32S[i * 2] / w, y: mat.data32S[i * 2 + 1] / h });
    }
    return orderQuad(pts);
  }

  /**
   * Detects the document outline on a canvas and returns 4 normalized corners
   * ([tl, tr, br, bl]) or null when nothing convincing is found.
   */
  function detectDocumentQuad(cv, canvas) {
    const MAXW = 640;
    const scale = Math.min(1, MAXW / Math.max(canvas.width, canvas.height));
    const w = Math.max(1, Math.round(canvas.width * scale));
    const h = Math.max(1, Math.round(canvas.height * scale));

    const small = document.createElement('canvas');
    small.width = w;
    small.height = h;
    small.getContext('2d').drawImage(canvas, 0, 0, w, h);

    let src, gray, blur, edges, otsu, kernel;
    let quad = null;
    try {
      src = cv.imread(small);
      gray = new cv.Mat();
      blur = new cv.Mat();
      edges = new cv.Mat();
      otsu = new cv.Mat();
      kernel = cv.Mat.ones(5, 5, cv.CV_8U);

      cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
      cv.GaussianBlur(gray, blur, new cv.Size(5, 5), 0, 0, cv.BORDER_DEFAULT);

      // Candidate A — Canny edges (closes small gaps with a dilate pass)
      cv.Canny(blur, edges, 60, 180);
      cv.dilate(edges, edges, kernel);
      const qA = findLargestQuad(cv, edges, w, h);

      // Candidate B — Otsu binarisation (bright page on a darker surface)
      cv.threshold(blur, otsu, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      const qB = findLargestQuad(cv, otsu, w, h);

      const areaOf = (m) => {
        if (!m) return 0;
        let mn = Infinity, mx = -Infinity, mnY = Infinity, mxY = -Infinity;
        for (let i = 0; i < 4; i++) {
          mn = Math.min(mn, m.data32S[i * 2]);
          mx = Math.max(mx, m.data32S[i * 2]);
          mnY = Math.min(mnY, m.data32S[i * 2 + 1]);
          mxY = Math.max(mxY, m.data32S[i * 2 + 1]);
        }
        return (mx - mn) * (mxY - mnY);
      };

      const chosen = areaOf(qB) > areaOf(qA) ? qB : qA;
      const other = chosen === qB ? qA : qB;
      if (chosen) quad = quadMatToNormalized(cv, chosen, w, h);
      if (chosen) chosen.delete();
      if (other) other.delete();
    } catch (err) {
      console.warn('[CameraScanner] detection failed:', err);
      quad = null;
    } finally {
      [src, gray, blur, edges, otsu, kernel].forEach(m => { try { m && m.delete(); } catch (_) {} });
    }
    return quad;
  }

  // Perspective-warp a quad (normalized) out of a canvas. Returns a new canvas.
  function warpQuadToCanvas(cv, sourceCanvas, quad) {
    const W = sourceCanvas.width, H = sourceCanvas.height;
    const pts = quad.map(p => ({ x: clamp01(p.x) * W, y: clamp01(p.y) * H }));
    const [tl, tr, br, bl] = pts;

    // Optional slight inward inset to avoid a thin background fringe.
    const cx = (tl.x + tr.x + br.x + bl.x) / 4;
    const cy = (tl.y + tr.y + br.y + bl.y) / 4;
    const inset = (p) => ({
      x: Math.round(p.x + (cx - p.x) * QUAD_INSET),
      y: Math.round(p.y + (cy - p.y) * QUAD_INSET)
    });
    const [i0, i1, i2, i3] = [inset(tl), inset(tr), inset(br), inset(bl)];

    const outW = Math.max(1, Math.round(Math.max(dist(i0, i1), dist(i3, i2))));
    const outH = Math.max(1, Math.round(Math.max(dist(i0, i3), dist(i1, i2))));

    const src = cv.imread(sourceCanvas);
    const srcTri = cv.matFromArray(4, 1, cv.CV_32FC2, [i0.x, i0.y, i1.x, i1.y, i2.x, i2.y, i3.x, i3.y]);
    const dstTri = cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, outW, 0, outW, outH, 0, outH]);
    const M = cv.getPerspectiveTransform(srcTri, dstTri);
    const dst = new cv.Mat();

    try {
      cv.warpPerspective(src, dst, M, new cv.Size(outW, outH), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
      const out = document.createElement('canvas');
      out.width = outW;
      out.height = outH;
      cv.imshow(out, dst);
      return out;
    } finally {
      src.delete(); srcTri.delete(); dstTri.delete(); M.delete(); dst.delete();
    }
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
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return {
        title: 'Camera permission is blocked',
        message: 'You denied camera access. To allow it: tap the lock / ⓘ icon in your browser’s address bar → Permissions → set Camera to “Allow”, then reload and tap Retry. iPhone: Settings ▸ Safari ▸ Camera ▸ Allow.'
      };
    }
    if (name === 'SecurityError') {
      return {
        title: 'Camera needs HTTPS',
        message: 'This page must be served over https:// for the camera to work. Open the secure site, then tap Retry.'
      };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return {
        title: 'No camera found',
        message: 'We couldn’t find a camera on this device. Try “Switch camera”, or import a photo you already have.'
      };
    }
    if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
      return {
        title: 'Camera settings not supported',
        message: 'This device rejected the requested camera settings. Tap Retry and we’ll use simpler settings — or import a photo instead.'
      };
    }
    if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
      return {
        title: 'Camera is busy',
        message: 'Another app or tab may be using the camera. Close it, then tap Retry. You can also import a photo instead.'
      };
    }
    if (name === 'NotSupportedError') {
      return {
        title: 'Camera not supported',
        message: 'This browser doesn’t support camera capture. Try Chrome or Safari, or import a photo from your device.'
      };
    }
    if (name === 'TimeoutError') {
      return {
        title: 'Camera is taking too long',
        message: 'The camera did not start in time. Make sure no other app is using it (and that you’re on the https:// site), then tap Retry — or import a photo instead.'
      };
    }
    return {
      title: 'Camera unavailable',
      message: 'Please tap Retry, or import a photo from your device to continue.'
    };
  }

  // ── Scanner UI Controller ───────────────────────────────────────────────────

  const CameraScanner = {
    _overlay: null,
    _stream: null,
    _rafId: null,
    _videoTrack: null,
    _sampleCanvas: null,
    _cameraState: 'idle',      // idle | starting | ready | blocked
    _facingMode: 'environment',
    _torchOn: false,
    _torchSupported: false,
    _autoCapture: true,
    _prevFrame: null,
    _stableSince: null,
    _lastDetectTs: 0,
    _lastCountNum: 0,
    _pages: [],                // [{ rawDataUrl, autoQuad, autoDone, cropRect, _savedCrop, processedDataUrl }]
    _editingIdx: -1,
    _subMode: 'preview',       // preview | crop
    _fileName: '',
    _format: 'jpg',
    _targetFolderId: null,
    _onSaved: null,

    open({ folderId = null, onSaved = null } = {}) {
      this._targetFolderId = folderId || null;
      this._onSaved = onSaved;
      this._pages = [];
      this._editingIdx = -1;
      this._subMode = 'preview';
      this._fileName = '';
      this._format = 'jpg';
      this._prevFrame = null;
      this._stableSince = null;
      this._lastDetectTs = 0;
      this._lastCountNum = 0;
      this._torchOn = false;
      this._torchSupported = false;
      this._facingMode = 'environment';

      // Drop any stream left over from a previous session before reopening.
      this._stopStream();

      this._mountOverlay();
      this._showCameraMode();

      // Warm up the OpenCV engine so auto-detection is instant on first capture.
      ensureCv().catch(() => { /* graceful fallback to manual crop */ });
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
        this._stream.getTracks().forEach(t => {
          try { t.onended = null; t.stop(); } catch (_) { /* noop */ }
        });
        this._stream = null;
      }
      const video = this._el('sc-video');
      if (video) { try { video.srcObject = null; } catch (_) { /* noop */ } }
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

    _defaultName() {
      return defaultScanFilename();
    },

    // ── MODE 1: Live Camera Preview ───────────────────────────────────────────

    _showCameraMode() {
      if (!this._overlay) return;
      this._prevFrame = null;
      this._stableSince = null;
      this._lastDetectTs = 0;
      this._lastCountNum = 0;
      this._subMode = 'preview';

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

        <!-- File name (set while scanning) -->
        <div class="px-3 pt-2 pb-2 bg-slate-950 shrink-0">
          <div class="flex items-center gap-2 max-w-md mx-auto">
            <i class="fa-solid fa-pen text-cyan-400 text-xs" aria-hidden="true"></i>
            <input type="text" id="sc-filename-input" value="${this._fileName}" placeholder="File name (optional) — e.g. biology-notes"
              class="flex-1 min-w-0 bg-slate-900 border border-white/20 rounded-xl px-3 py-2.5 text-xs font-bold text-white outline-none focus:border-cyan-400 placeholder:text-slate-500">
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
              <p id="sc-fallback-detail" class="text-[10px] font-mono text-slate-500 break-words"></p>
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

      on('sc-filename-input', 'input', (e) => { this._fileName = e.target.value; });

      on('sc-auto-toggle', 'click', () => {
        this._autoCapture = !this._autoCapture;
        this._stableSince = null;
        this._prevFrame = null;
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
      on('sc-done-btn', 'click', () => this._showResultMode(this._pages.length - 1, 'preview'));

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

    // Tries progressively looser constraints so we get a stream on every device.
    async _requestStream() {
      const attempts = [
        { video: { facingMode: { exact: this._facingMode }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false },
        { video: { facingMode: this._facingMode }, audio: false },
        { video: { facingMode: { ideal: this._facingMode } }, audio: false },
        { video: true, audio: false }
      ];

      let lastErr = null;
      for (const constraints of attempts) {
        try {
          return await navigator.mediaDevices.getUserMedia(constraints);
        } catch (err) {
          lastErr = err;
          const name = err && err.name;
          // Terminal errors — retrying other constraints would just re-prompt / fail again.
          if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError' ||
              name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'NotReadableError' ||
              name === 'TrackStartError' || name === 'AbortError') {
            throw err;
          }
          // OverconstrainedError / TypeError → fall through to the next, looser set.
        }
      }
      throw lastErr || new Error('Could not start the camera');
    },

    async _startCamera() {
      this._setCameraState('starting');
      this._stopStream();

      // Hard timeout: never leave the UI hanging on "Starting camera…".
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._stopStream();
        const e = new Error('The camera did not start within 8 seconds'); e.name = 'TimeoutError';
        this._setCameraState('blocked', e);
      }, 8000);
      // Returns false if the watchdog already fired (so callers can bail out).
      const settle = () => { if (settled) return false; settled = true; clearTimeout(timer); return true; };

      try {
        if (!window.isSecureContext) {
          const e = new Error('A secure context (https://) is required to use the camera');
          e.name = 'SecurityError'; throw e;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          const e = new Error('This browser does not expose the camera API');
          e.name = 'NotSupportedError'; throw e;
        }

        const stream = await this._requestStream();
        if (!settle()) { stream.getTracks().forEach(t => t.stop()); return; }
        this._stream = stream;

        const video = this._el('sc-video');
        if (!video) { this._stopStream(); return; }

        // Attach the stream — set attributes AND properties (mobile browsers differ).
        video.setAttribute('playsinline', '');
        video.setAttribute('webkit-playsinline', '');
        video.setAttribute('autoplay', '');
        video.muted = true;
        video.defaultMuted = true;
        video.autoplay = true;
        video.playsInline = true;
        video.srcObject = stream;
        try { video.load(); } catch (_) { /* not all engines need it */ }

        // play() may reject under autoplay policy; we surface it and retry on first tap.
        try {
          await video.play();
        } catch (playErr) {
          console.warn('[CameraScanner] video.play() rejected:', playErr && playErr.name, playErr && playErr.message);
        }
        if (settled) { this._stopStream(); return; }

        this._videoTrack = stream.getVideoTracks()[0] || null;
        this._watchTrackEnd(this._videoTrack);
        this._detectTorchSupport();

        // Only declare "ready" once real frames are flowing (readyState>=2 && videoWidth>0).
        const playing = await this._waitForPlayback(video, () => settled);
        if (!settle()) return;
        if (!playing) {
          const e = new Error('The stream attached but no video frames arrived (readyState/videoWidth stayed 0)');
          e.name = 'NotReadableError'; throw e;
        }

        this._setCameraState('ready');
        this._startLoop();
      } catch (err) {
        if (!settle()) return; // watchdog already handled it
        this._stopStream();
        this._setCameraState('blocked', err);
      }
    },

    // Resolves true once the video element is really showing frames, false if aborted/timed out.
    _waitForPlayback(video, isAborted) {
      return new Promise((resolve) => {
        const started = Date.now();
        const check = () => {
          if (isAborted && isAborted()) return resolve(false);
          if (video.readyState >= 2 && video.videoWidth > 0) return resolve(true);
          if (Date.now() - started > 7000) return resolve(false);
          setTimeout(check, 100);
        };
        check();
      });
    },

    _watchTrackEnd(track) {
      if (!track) return;
      track.onended = () => {
        if (this._cameraState !== 'ready') return;
        const e = new Error('The camera stream ended unexpectedly (another app may have taken the camera)');
        e.name = 'NotReadableError';
        this._stopStream();
        this._setCameraState('blocked', e);
      };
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
        // Capture is only enabled when frames are actually flowing.
        const video = this._el('sc-video');
        const playing = !!(video && video.readyState >= 2 && video.videoWidth > 0);
        this._setCaptureEnabled(playing);
        this._setStatus(
          playing
            ? (this._autoCapture ? 'Ready — align the document inside the grid' : 'Ready — tap the shutter to capture')
            : 'Starting camera…',
          playing ? 'ok' : 'info'
        );
        return;
      }

      // blocked / error
      this._setCaptureEnabled(false);
      const info = classifyCameraError(err || {});
      const name = (err && err.name) ? err.name : 'Error';
      const message = (err && err.message) ? err.message : '';
      const titleEl = this._el('sc-fallback-title');
      const reasonEl = this._el('sc-fallback-reason');
      const detailEl = this._el('sc-fallback-detail');
      if (titleEl) titleEl.textContent = info.title;
      if (reasonEl) reasonEl.textContent = info.message;
      if (detailEl) detailEl.textContent = message ? `${name}: ${message}` : name;
      if (fallback) fallback.classList.remove('hidden');
      this._setStatus(`Camera error — ${name}`, 'warn');
    },

    // Best-effort tap-to-focus
    async _handleViewportTap(e) {
      const fallback = this._el('sc-fallback-box');
      if (fallback && !fallback.classList.contains('hidden')) return;

      // Mobile autoplay can be blocked — a tap resumes playback.
      const vid = this._el('sc-video');
      if (vid && vid.paused && vid.srcObject) {
        try { await vid.play(); } catch (_) { /* still blocked */ }
      }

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
            this._updateLiveOverlay(video, canvas, ts);
          }
        }
        this._rafId = requestAnimationFrame(loop);
      };
      this._rafId = requestAnimationFrame(loop);
    },

    // Draws the static alignment grid and (optionally) drives frame-stability auto-capture.
    _updateLiveOverlay(video, canvas, ts) {
      const ctx = canvas.getContext('2d');
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      this._drawAlignmentGrid(ctx, canvas.width, canvas.height);

      if (!this._autoCapture) {
        this._stableSince = null;
        this._hideCountdown();
        return;
      }

      const stable = this._checkFrameStability(video);
      if (stable) {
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
        this._setStatus('Align the document inside the grid', 'info');
      }
    },

    // Static rule-of-thirds grid + document alignment frame (resolution independent).
    _drawAlignmentGrid(ctx, w, h) {
      if (!w || !h) return;
      ctx.save();

      // Rule-of-thirds grid
      ctx.strokeStyle = 'rgba(255,255,255,0.28)';
      ctx.lineWidth = 1;
      for (let i = 1; i <= 2; i++) {
        const gx = (w * i) / 3;
        const gy = (h * i) / 3;
        ctx.beginPath(); ctx.moveTo(gx, 0); ctx.lineTo(gx, h); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke();
      }

      // Document alignment frame
      const m = Math.min(w, h) * 0.07;
      ctx.strokeStyle = 'rgba(34,211,238,0.85)';
      ctx.lineWidth = 2;
      ctx.setLineDash([12, 9]);
      ctx.strokeRect(m, m, w - m * 2, h - m * 2);

      // Corner brackets
      ctx.setLineDash([]);
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#22d3ee';
      const b = Math.min(w, h) * 0.08;
      [
        [m, m, 1, 1], [w - m, m, -1, 1], [w - m, h - m, -1, -1], [m, h - m, 1, -1]
      ].forEach(([cx, cy, sx, sy]) => {
        ctx.beginPath();
        ctx.moveTo(cx + sx * b, cy);
        ctx.lineTo(cx, cy);
        ctx.lineTo(cx, cy + sy * b);
        ctx.stroke();
      });

      ctx.restore();
    },

    // Compares the current downscaled frame to the previous one.
    _checkFrameStability(video) {
      const w = 48, h = 36;
      const c = this._sampleCanvas || (this._sampleCanvas = document.createElement('canvas'));
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, w, h);
      const data = ctx.getImageData(0, 0, w, h).data;

      let diff = 255;
      const prev = this._prevFrame;
      if (prev && prev.length === data.length) {
        let sum = 0;
        for (let i = 0; i < data.length; i += 4) {
          sum += Math.abs(data[i] - prev[i]) + Math.abs(data[i + 1] - prev[i + 1]) + Math.abs(data[i + 2] - prev[i + 2]);
        }
        diff = sum / (data.length * 0.75);
      }
      this._prevFrame = data;
      return diff < STABLE_FRAME_DIFF;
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

      const rawDataUrl = cap.toDataURL('image/jpeg', 0.95);

      this._vibrate(40);
      this._stopStream();
      this._cameraState = 'idle';

      // The whole frame is kept; auto edge-detection + deskew runs next.
      const page = { rawDataUrl, autoQuad: null, autoDone: false, cropRect: null, _savedCrop: null, processedDataUrl: null };
      this._pages.push(page);
      this._showResultMode(this._pages.length - 1, 'preview');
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
            const maxDim = 2200;
            const s = Math.min(1, maxDim / Math.max(img.width, img.height));
            tmp.width = Math.max(1, Math.round(img.width * s));
            tmp.height = Math.max(1, Math.round(img.height * s));
            tmp.getContext('2d').drawImage(img, 0, 0, tmp.width, tmp.height);

            this._pages.push({
              rawDataUrl: tmp.toDataURL('image/jpeg', 0.95),
              autoQuad: null,
              autoDone: false,
              cropRect: null,
              _savedCrop: null,
              processedDataUrl: null
            });

            pending--;
            if (pending === 0) {
              this._stopStream();
              this._cameraState = 'idle';
              this._showResultMode(firstNewIdx, 'preview');
            }
          };
          img.onerror = () => {
            pending--;
            if (pending === 0 && this._pages.length) this._showResultMode(this._pages.length - 1, 'preview');
          };
          img.src = e.target.result;
        };
        reader.onerror = () => {
          pending--;
          if (pending === 0 && this._pages.length) this._showResultMode(this._pages.length - 1, 'preview');
        };
        reader.readAsDataURL(file);
      });
    },

    // ── Image pipeline (auto-deskew → optional manual crop) ─────────────────────

    // Produces the final, filter-free canvas for a page:
    //   manual crop  →  rectangular crop of the raw capture
    //   auto quad    →  perspective-corrected (deskewed) page, edge to edge
    //   otherwise    →  the raw capture untouched
    async _renderProcessedCanvasObj(page) {
      const src = await loadImageToCanvas(page.rawDataUrl);
      let out = src;

      if (page.cropRect) {
        out = cropCanvasRect(src, page.cropRect);
      } else if (page.autoQuad) {
        try {
          const cv = await ensureCv();
          out = warpQuadToCanvas(cv, src, page.autoQuad);
        } catch (_) {
          // OpenCV unavailable — fall back to a tight rectangular crop of the detected area.
          out = cropCanvasRect(src, bboxOfQuad(page.autoQuad));
        }
      }
      return out;
    },

    // Renders the processed page and caches a small JPEG data URL (preview + thumbnails).
    async _renderProcessedPage(page) {
      const canvas = await this._renderProcessedCanvasObj(page);
      page.processedDataUrl = canvas.toDataURL('image/jpeg', 0.92);
      return page.processedDataUrl;
    },

    // Runs auto-detection once per page, then refreshes the visible preview.
    async _autoDetectAndRefresh(page, pageIdx) {
      if (!page.autoDone && !page.cropRect) {
        try {
          const cv = await ensureCv();
          const srcCanvas = await loadImageToCanvas(page.rawDataUrl);
          page.autoQuad = detectDocumentQuad(cv, srcCanvas);
        } catch (err) {
          page.autoQuad = null; // graceful: keep the raw capture, user can crop manually
        }
        page.autoDone = true;
        page.processedDataUrl = null;
        try { await this._renderProcessedPage(page); } catch (_) { /* noop */ }
      }

      // Only touch the DOM if the user is still on this page in preview mode.
      if (!this._overlay || this._editingIdx !== pageIdx || this._subMode !== 'preview') return;
      const img = this._el('ce-img');
      if (img) img.src = page.processedDataUrl || page.rawDataUrl;
      const sp = this._el('ce-processing-spinner');
      if (sp) sp.classList.add('hidden');
      this._refreshResultThumbs(pageIdx);
    },

    // ── MODE 2: Result (preview / manual crop) ────────────────────────────────

    _showResultMode(pageIdx, subMode = 'preview') {
      if (!this._overlay || !this._pages[pageIdx]) {
        if (!this._pages.length) this._showCameraMode();
        return;
      }
      this._editingIdx = pageIdx;
      this._subMode = subMode;
      const page = this._pages[pageIdx];
      const isCrop = subMode === 'crop';
      const processing = !isCrop && !page.autoDone && !page.cropRect;

      // Entering crop mode: seed the draft rect from the detected area (or the full frame).
      if (isCrop && !page._cropActive) {
        page._savedCrop = page.cropRect ? { ...page.cropRect } : null;
        if (!page.cropRect) page.cropRect = page.autoQuad ? bboxOfQuad(page.autoQuad) : { x: 0, y: 0, w: 1, h: 1 };
        page._cropActive = true;
      }

      const previewSrc = page.processedDataUrl || page.rawDataUrl;
      const editorSrc = isCrop ? page.rawDataUrl : previewSrc;

      this._overlay.innerHTML = `
        <!-- Top Bar -->
        <div class="flex items-center justify-between px-3 py-2.5 bg-slate-900 border-b border-white/10 gap-2 shrink-0">
          <button type="button" id="ce-retake-btn" class="min-h-[44px] px-3 rounded-xl bg-white/10 hover:bg-white/20 text-xs font-bold flex items-center gap-1.5 transition">
            <i class="fa-solid fa-camera-rotate"></i> Retake
          </button>

          <div class="text-center leading-tight">
            <p class="text-[10px] uppercase tracking-wider text-slate-400 font-bold">${isCrop ? 'Manual crop' : 'Preview'}</p>
            <p class="text-xs font-extrabold text-white">Page ${pageIdx + 1} of ${this._pages.length}</p>
          </div>

          <button type="button" id="ce-close-btn" class="w-11 h-11 rounded-full bg-white/10 hover:bg-red-500/80 flex items-center justify-center transition" aria-label="Close">
            <i class="fa-solid fa-xmark"></i>
          </button>
        </div>

        <!-- Editor / Preview Area -->
        <div class="flex-1 min-h-0 relative bg-slate-950 flex items-center justify-center p-3 sm:p-5 overflow-hidden">
          <div id="ce-stage" class="relative inline-flex items-center justify-center max-w-full max-h-full">
            <img id="ce-img" src="${editorSrc}" class="max-w-full max-h-[52vh] object-contain rounded-lg shadow-2xl block pointer-events-none select-none" alt="Scanned page">
            ${isCrop ? `<svg id="ce-crop-svg" class="absolute inset-0 w-full h-full overflow-visible touch-none"></svg>` : ''}
            <div id="ce-processing-spinner" class="${processing ? '' : 'hidden'} absolute inset-0 bg-slate-950/70 flex flex-col items-center justify-center rounded-lg gap-2">
              <i class="fa-solid fa-circle-notch fa-spin text-2xl text-cyan-400"></i>
              <span class="text-[11px] font-bold text-white">Straightening page…</span>
            </div>
          </div>
        </div>

        ${isCrop ? `
          <div class="px-3 py-2.5 bg-slate-900/95 border-t border-white/10 flex items-center justify-center gap-2 sm:gap-3 shrink-0 flex-wrap">
            <span class="text-[11px] text-slate-300"><i class="fa-solid fa-hand-pointer text-cyan-400 mr-1"></i> Drag the handles to frame the page, then apply.</span>
            <button type="button" id="ce-reset-crop-btn" class="min-h-[44px] px-3 rounded-xl bg-white/10 hover:bg-white/20 text-white font-bold text-xs transition">
              <i class="fa-solid fa-rotate-left mr-1"></i> Reset
            </button>
            <button type="button" id="ce-cancel-crop-btn" class="min-h-[44px] px-3 rounded-xl bg-white/10 hover:bg-white/20 text-white font-bold text-xs transition">
              <i class="fa-solid fa-xmark mr-1"></i> Cancel
            </button>
            <button type="button" id="ce-apply-crop-btn" class="min-h-[44px] px-4 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white font-extrabold text-xs transition">
              <i class="fa-solid fa-check mr-1"></i> Apply Crop
            </button>
          </div>
        ` : `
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
            <div class="flex items-center gap-2 flex-1 min-w-[190px]">
              <i class="fa-solid fa-pen text-cyan-400 text-xs shrink-0" aria-hidden="true"></i>
              <input type="text" id="ce-filename-input" value="${this._fileName}" placeholder="${this._defaultName()}"
                class="flex-1 min-w-0 bg-slate-900 border border-white/20 rounded-xl px-3 py-2.5 text-xs font-bold text-white outline-none focus:border-cyan-400 placeholder:text-slate-500">
              <span id="ce-ext-label" class="text-[11px] font-bold text-slate-400 shrink-0">.${(FORMATS[this._format] || FORMATS.jpg).ext}</span>
            </div>

            <select id="ce-format-select" class="bg-slate-900 border border-white/20 rounded-xl px-2.5 py-2.5 text-xs font-bold text-white outline-none">
              <option value="jpg" ${this._format === 'jpg' ? 'selected' : ''}>JPG</option>
              <option value="png" ${this._format === 'png' ? 'selected' : ''}>PNG</option>
              <option value="webp" ${this._format === 'webp' ? 'selected' : ''}>WebP</option>
            </select>

            <label id="ce-zip-wrap" class="${this._pages.length > 1 ? 'inline-flex' : 'hidden'} items-center gap-1.5 bg-slate-900 border border-white/20 rounded-xl px-2.5 py-2 text-[11px] font-bold text-slate-200 cursor-pointer">
              <input type="checkbox" id="ce-zip-chk" ${this._pages.length > 1 ? 'checked' : ''} class="accent-cyan-500 w-3.5 h-3.5">
              ZIP
            </label>

            <button type="button" id="ce-open-crop-btn" class="min-h-[44px] px-4 rounded-xl bg-white/10 hover:bg-white/20 text-white font-extrabold text-xs flex items-center gap-1.5 transition" title="Adjust crop corners">
              <i class="fa-solid fa-crop-simple"></i> Crop
            </button>
            <button type="button" id="ce-download-btn" class="min-h-[44px] px-4 rounded-xl bg-white/10 hover:bg-white/20 text-white font-extrabold text-xs flex items-center gap-1.5 transition">
              <i class="fa-solid fa-download"></i> Download
            </button>
            <button type="button" id="ce-save-btn" class="min-h-[44px] px-5 rounded-xl btn-gradient text-xs font-extrabold flex items-center gap-1.5">
              <i class="fa-solid fa-floppy-disk"></i> Save to Documents
            </button>
          </div>
        `}
      `;

      this._wireResultEvents(pageIdx, subMode);

      if (isCrop) {
        const imgEl = this._el('ce-img');
        if (imgEl) {
          if (imgEl.complete) this._attachCropHandles(page);
          else imgEl.onload = () => this._attachCropHandles(page);
        }
      } else {
        // Kick off auto-detection + deskew (no-op once the page is already processed).
        this._autoDetectAndRefresh(page, pageIdx);
      }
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

    // Re-renders just the thumbnail strip (keeps the save-bar input untouched).
    _refreshResultThumbs(activeIdx) {
      const strip = this._overlay && this._overlay.querySelector('[data-page-idx]');
      const host = strip ? strip.parentElement : null;
      if (!host) return;
      const addBtn = host.querySelector('#ce-add-page-btn');
      host.innerHTML = '';
      if (addBtn) host.appendChild(addBtn);
      host.insertAdjacentHTML('beforeend', this._thumbsHtml(activeIdx));
      this._wireThumbEvents(activeIdx, this._subMode);
      const zipWrap = this._el('ce-zip-wrap');
      if (zipWrap) zipWrap.classList.toggle('hidden', this._pages.length <= 1);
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
        el.onclick = () => this._showResultMode(parseInt(el.dataset.camPageIdx, 10), 'preview');
      });
    },

    _wireThumbEvents(pageIdx, subMode) {
      this._overlay.querySelectorAll('[data-page-idx]').forEach(el => {
        el.addEventListener('click', (e) => {
          if (e.target.closest('button')) return;
          this._showResultMode(parseInt(el.dataset.pageIdx, 10), subMode);
        });
      });
      this._overlay.querySelectorAll('[data-del-idx]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const delIdx = parseInt(btn.dataset.delIdx, 10);
          this._pages.splice(delIdx, 1);
          if (!this._pages.length) { this._showCameraMode(); return; }
          this._showResultMode(Math.max(0, Math.min(delIdx, this._pages.length - 1)), subMode);
        });
      });
      this._overlay.querySelectorAll('[data-move-left]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const i = parseInt(btn.dataset.moveLeft, 10);
          if (i > 0) {
            [this._pages[i - 1], this._pages[i]] = [this._pages[i], this._pages[i - 1]];
            this._showResultMode(i - 1, subMode);
          }
        });
      });
      this._overlay.querySelectorAll('[data-move-right]').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          const i = parseInt(btn.dataset.moveRight, 10);
          if (i < this._pages.length - 1) {
            [this._pages[i + 1], this._pages[i]] = [this._pages[i], this._pages[i + 1]];
            this._showResultMode(i + 1, subMode);
          }
        });
      });
    },

    _wireResultEvents(pageIdx, subMode) {
      const isCrop = subMode === 'crop';
      const page = this._pages[pageIdx];
      const on = (id, evt, fn) => { const el = this._el(id); if (el) el.addEventListener(evt, fn); };

      on('ce-close-btn', 'click', () => {
        if (page) { page._cropActive = false; page._savedCrop = null; }
        this.close();
      });

      on('ce-retake-btn', 'click', () => {
        this._pages.splice(pageIdx, 1);
        if (this._pages.length === 0) this._showCameraMode();
        else this._showResultMode(Math.max(0, pageIdx - 1), 'preview');
      });

      if (isCrop) {
        on('ce-cancel-crop-btn', 'click', async () => {
          page.cropRect = page._savedCrop;
          page._cropActive = false;
          page.processedDataUrl = null;
          await this._renderProcessedPage(page);
          this._showResultMode(pageIdx, 'preview');
        });
        on('ce-reset-crop-btn', 'click', () => {
          page.cropRect = page.autoQuad ? bboxOfQuad(page.autoQuad) : { x: 0, y: 0, w: 1, h: 1 };
          this._showResultMode(pageIdx, 'crop');
        });
        on('ce-apply-crop-btn', 'click', async () => {
          const sp = this._el('ce-processing-spinner');
          if (sp) sp.classList.remove('hidden');
          page._cropActive = false;
          page.processedDataUrl = null;
          await this._renderProcessedPage(page);
          this._showResultMode(pageIdx, 'preview');
          if (window.showToast) window.showToast('Crop applied.', 'success');
        });
        return;
      }

      // preview mode
      on('ce-add-page-btn', 'click', () => this._showCameraMode());
      on('ce-format-select', 'change', (e) => {
        this._format = e.target.value;
        const ext = this._el('ce-ext-label');
        if (ext) ext.textContent = '.' + (FORMATS[this._format] || FORMATS.jpg).ext;
      });
      on('ce-filename-input', 'input', (e) => { this._fileName = e.target.value; });
      on('ce-save-btn', 'click', () => this._saveScan('save'));
      on('ce-download-btn', 'click', () => this._saveScan('download'));

      // Manual crop entry
      const cropBtn = this._el('ce-open-crop-btn');
      if (cropBtn) cropBtn.addEventListener('click', () => this._showResultMode(pageIdx, 'crop'));

      this._wireThumbEvents(pageIdx, subMode);
    },

    // Renders the manual crop box (grid + draggable edges/corners) over the raw image.
    _attachCropHandles(page) {
      const img = this._el('ce-img');
      const svg = this._el('ce-crop-svg');
      if (!img || !svg) return;
      if (!page.cropRect) page.cropRect = { x: 0, y: 0, w: 1, h: 1 };

      const beginDrag = (ev, mode) => {
        ev.preventDefault();
        ev.stopPropagation();
        const bounds = img.getBoundingClientRect();
        if (!bounds.width || !bounds.height) return;
        const startX = ev.touches ? ev.touches[0].clientX : ev.clientX;
        const startY = ev.touches ? ev.touches[0].clientY : ev.clientY;
        const startRect = { ...page.cropRect };

        const move = (e) => {
          const cx = e.touches ? e.touches[0].clientX : e.clientX;
          const cy = e.touches ? e.touches[0].clientY : e.clientY;
          const dx = (cx - startX) / bounds.width;
          const dy = (cy - startY) / bounds.height;
          page.cropRect = resizeCropRect(startRect, mode, dx, dy);
          draw();
        };
        const stop = () => {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', stop);
          window.removeEventListener('touchmove', move);
          window.removeEventListener('touchend', stop);
          window.removeEventListener('touchcancel', stop);
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', stop);
        window.addEventListener('touchmove', move, { passive: false });
        window.addEventListener('touchend', stop);
        window.addEventListener('touchcancel', stop);
      };

      const draw = () => {
        const w = img.clientWidth;
        const h = img.clientHeight;
        if (!w || !h) return;
        svg.setAttribute('viewBox', `0 0 ${w} ${h}`);

        const r = page.cropRect;
        const x = r.x * w, y = r.y * h, cw = r.w * w, ch = r.h * h;

        // Rule-of-thirds guides inside the crop box
        let inner = '';
        for (let i = 1; i <= 2; i++) {
          const gx = x + (cw * i) / 3;
          const gy = y + (ch * i) / 3;
          inner += `<line x1="${gx}" y1="${y}" x2="${gx}" y2="${y + ch}" stroke="rgba(34,211,238,0.55)" stroke-width="1"/>`;
          inner += `<line x1="${x}" y1="${gy}" x2="${x + cw}" y2="${gy}" stroke="rgba(34,211,238,0.55)" stroke-width="1"/>`;
        }

        // Full-image alignment grid (kept subtle, always visible)
        let fullGrid = '';
        for (let i = 1; i <= 2; i++) {
          fullGrid += `<line x1="${(w * i) / 3}" y1="0" x2="${(w * i) / 3}" y2="${h}" stroke="rgba(255,255,255,0.22)" stroke-width="1"/>`;
          fullGrid += `<line x1="0" y1="${(h * i) / 3}" x2="${w}" y2="${(h * i) / 3}" stroke="rgba(255,255,255,0.22)" stroke-width="1"/>`;
        }

        const handles = [
          { m: 'nw', hx: x, hy: y, c: 'nwse-resize' },
          { m: 'n', hx: x + cw / 2, hy: y, c: 'ns-resize' },
          { m: 'ne', hx: x + cw, hy: y, c: 'nesw-resize' },
          { m: 'e', hx: x + cw, hy: y + ch / 2, c: 'ew-resize' },
          { m: 'se', hx: x + cw, hy: y + ch, c: 'nwse-resize' },
          { m: 's', hx: x + cw / 2, hy: y + ch, c: 'ns-resize' },
          { m: 'sw', hx: x, hy: y + ch, c: 'nesw-resize' },
          { m: 'w', hx: x, hy: y + ch / 2, c: 'ew-resize' }
        ];

        svg.innerHTML = `
          <defs>
            <mask id="ce-crop-mask">
              <rect x="0" y="0" width="${w}" height="${h}" fill="white"/>
              <rect x="${x}" y="${y}" width="${cw}" height="${ch}" fill="black"/>
            </mask>
          </defs>
          <rect x="0" y="0" width="${w}" height="${h}" fill="rgba(2,6,23,0.55)" mask="url(#ce-crop-mask)" pointer-events="none"/>
          <g pointer-events="none">${fullGrid}</g>
          <rect x="${x}" y="${y}" width="${cw}" height="${ch}" fill="transparent" stroke="#22d3ee" stroke-width="2" pointer-events="none"/>
          <g pointer-events="none">${inner}</g>
          <rect x="${x}" y="${y}" width="${cw}" height="${ch}" fill="transparent" data-move="1" style="cursor:move;"/>
          ${handles.map(hd => `
            <circle cx="${hd.hx}" cy="${hd.hy}" r="24" fill="transparent" data-handle="${hd.m}" style="cursor:${hd.c};"/>
            <circle cx="${hd.hx}" cy="${hd.hy}" r="9" fill="#ffffff" stroke="#0891b2" stroke-width="2.5" pointer-events="none"/>
          `).join('')}
        `;

        svg.querySelectorAll('[data-handle]').forEach(el => {
          const mode = el.getAttribute('data-handle');
          el.addEventListener('mousedown', (e) => beginDrag(e, mode));
          el.addEventListener('touchstart', (e) => beginDrag(e, mode), { passive: false });
        });
        const moveEl = svg.querySelector('[data-move]');
        if (moveEl) {
          moveEl.addEventListener('mousedown', (e) => beginDrag(e, 'move'));
          moveEl.addEventListener('touchstart', (e) => beginDrag(e, 'move'), { passive: false });
        }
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

    _encodeCanvas(canvas, formatId) {
      const f = FORMATS[formatId] || FORMATS.jpg;
      return canvas.toDataURL(f.mime, f.quality);
    },

    // Builds every output file (name + blob) for the current session.
    async _buildOutputs() {
      const typed = sanitizeName(this._fileName);
      const baseName = stripExt(typed) || this._defaultName();
      const fmt = FORMATS[this._format] || FORMATS.jpg;
      const outputs = [];

      for (let i = 0; i < this._pages.length; i++) {
        const canvas = await this._renderProcessedCanvasObj(this._pages[i]);
        const dataUrl = this._encodeCanvas(canvas, this._format);
        const name = this._pages.length > 1 ? `${baseName}-${i + 1}.${fmt.ext}` : `${baseName}.${fmt.ext}`;
        outputs.push({ name, blob: dataUrlToBlob(dataUrl), mimeType: fmt.mime });
      }
      return { baseName, ext: fmt.ext, outputs };
    },

    async _buildZip(baseName, outputs) {
      if (!window.JSZip) throw new Error('ZIP engine is not loaded. Please refresh and try again.');
      const zip = new JSZip();
      outputs.forEach(o => zip.file(o.name, o.blob));
      const blob = await zip.generateAsync({ type: 'blob' });
      return { name: `${baseName}.zip`, blob };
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
        const { baseName, outputs } = await this._buildOutputs();
        const wantZip = this._pages.length > 1 && this._el('ce-zip-chk') && this._el('ce-zip-chk').checked;

        if (mode === 'download') {
          if (wantZip) {
            const zip = await this._buildZip(baseName, outputs);
            this._triggerDownload(zip.blob, zip.name);
            if (window.showToast) window.showToast(`Downloaded "${zip.name}".`, 'success');
          } else {
            outputs.forEach(o => this._triggerDownload(o.blob, o.name));
            if (window.showToast) {
              window.showToast(outputs.length > 1 ? `Downloaded ${outputs.length} images.` : `Downloaded "${outputs[0].name}".`, 'success');
            }
          }
          setBusy(false);
          return;
        }

        // Save every page into the Documents workspace, keeping the custom name.
        const thumb = await this._makeThumb(outputs.length ? this._pages[0].processedDataUrl || this._pages[0].rawDataUrl : null);
        let first = null;
        for (const o of outputs) {
          const saved = await DriveStorage.saveFileBlob({
            name: o.name,
            blob: o.blob,
            mimeType: o.mimeType,
            parentId: this._targetFolderId,
            thumbnail: thumb,
            isScan: true,
            pageCount: 1
          });
          if (!first) first = saved;
        }

        const cb = this._onSaved;
        this.close();
        if (window.showToast) window.showToast(`Saved to My Documents${outputs.length > 1 ? ` (${outputs.length} images)` : ''}.`, 'success');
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
