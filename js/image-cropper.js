/**
 * StudioSuite — Image Cropper (100% in-browser)
 * Draggable crop box (corner + edge handles), pinch/scroll zoom, 90° rotate +
 * fine straighten, flip H/V, aspect presets (incl. Passport 35×45mm), custom
 * pixel sizes, live crop dimensions + estimated output size, optional resize on
 * export, format + quality choice, custom file name (single / pattern for
 * batches with ZIP export) and Save to Documents (IndexedDB).
 *
 * No server, no login, no upload — everything stays on the device.
 */
(function () {
  'use strict';

  /* -------- virtual stage space (all transform math lives here) -------- */
  const VW = 1000, VH = 700;       // virtual stage size in px
  const MIN_CROP = 24;             // minimum crop size (virtual px)

  const RATIOS = [
    { id: 'free', label: 'Free', w: 0, h: 0 },
    { id: '1-1', label: '1:1', w: 1, h: 1 },
    { id: '4-3', label: '4:3', w: 4, h: 3 },
    { id: '3-4', label: '3:4', w: 3, h: 4 },
    { id: '16-9', label: '16:9', w: 16, h: 9 },
    { id: '9-16', label: '9:16', w: 9, h: 16 },
    { id: 'passport', label: 'Passport 35×45', w: 35, h: 45 },
    { id: 'custom', label: 'Custom px', w: 0, h: 0 }
  ];

  const FORMATS = {
    jpg: { mime: 'image/jpeg', ext: 'jpg' },
    png: { mime: 'image/png', ext: 'png' },
    webp: { mime: 'image/webp', ext: 'webp' }
  };

  const state = {
    mounted: false,
    root: null,
    images: [],           // [{ file, name, img, url, rot, straighten, flipH, flipV, zoom, tx, ty, crop }]
    active: 0,
    aspect: 'free',
    cfg: { format: 'jpg', quality: 0.9, outW: '', outH: '', lock: true, name: 'cropped-image' },
    drag: null,
    pointers: new Map(),
    pinch: null,
    estTimer: null
  };

  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const rad = (d) => (d * Math.PI) / 180;
  const $ = (id) => document.getElementById(id);

  /* ------------------------------------------------------------------ */
  /* Transform helpers ------------------------------------------------- */
  /* ------------------------------------------------------------------ */
  function totalAngle(im) { return im.rot + im.straighten; }

  function scale(im) { return baseScale(im) * im.zoom; }

  function baseScale(im) {
    const W = im.img.naturalWidth, H = im.img.naturalHeight;
    const a = rad(totalAngle(im));
    const c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
    const bw = W * c + H * s;
    const bh = W * s + H * c;
    return Math.min((VW * 0.94) / bw, (VH * 0.94) / bh);
  }

  // image (source px) -> stage (virtual px)
  function imageToStage(im, x, y) {
    const W = im.img.naturalWidth, H = im.img.naturalHeight;
    const sc = scale(im);
    const sx = im.flipH ? -sc : sc, sy = im.flipV ? -sc : sc;
    let rx = (x - W / 2) * sx, ry = (y - H / 2) * sy;
    const a = rad(totalAngle(im)), c = Math.cos(a), s = Math.sin(a);
    return [VW / 2 + im.tx + rx * c - ry * s, VH / 2 + im.ty + rx * s + ry * c];
  }

  // axis-aligned bounds of the transformed image clipped to the stage
  function imageBounds(im) {
    const W = im.img.naturalWidth, H = im.img.naturalHeight;
    const pts = [[0, 0], [W, 0], [W, H], [0, H]].map(([x, y]) => imageToStage(im, x, y));
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    pts.forEach(([x, y]) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); });
    minX = clamp(minX, 0, VW); minY = clamp(minY, 0, VH);
    maxX = clamp(maxX, 0, VW); maxY = clamp(maxY, 0, VH);
    return { x: minX, y: minY, w: Math.max(MIN_CROP, maxX - minX), h: Math.max(MIN_CROP, maxY - minY) };
  }

  function resetCrop(im) {
    im.zoom = 1; im.tx = 0; im.ty = 0;
    const b = imageBounds(im);
    im.crop = { x: b.x, y: b.y, w: b.w, h: b.h };
  }

  function aspectRatio() {
    if (state.aspect === 'custom') {
      const w = parseFloat($('ic-custom-w')?.value) || 0;
      const h = parseFloat($('ic-custom-h')?.value) || 0;
      if (w > 0 && h > 0) return w / h;
    }
    const r = RATIOS.find(x => x.id === state.aspect);
    return r && r.w > 0 ? r.w / r.h : 0; // 0 = free
  }

  /* ------------------------------------------------------------------ */
  /* UI building ------------------------------------------------------- */
  /* ------------------------------------------------------------------ */
  function template() {
    const ratioChips = RATIOS.map(r =>
      `<button type="button" class="ic-chip" data-ratio="${r.id}">${r.label}</button>`).join('');
    return `
    <div class="ic-wrap">
      <div id="ic-empty" class="ic-empty">
        <div class="ic-empty-icon"><i class="fa-solid fa-crop-simple"></i></div>
        <p class="font-extrabold text-sm text-slate-800">Drop images here, click to browse, or paste from clipboard</p>
        <p class="text-xs text-slate-400">JPG · PNG · WEBP — one or many. Nothing is uploaded.</p>
        <button type="button" id="ic-add-1" class="btn-gradient px-5 py-2.5 text-xs font-extrabold rounded-xl inline-flex items-center gap-2 mt-1">
          <i class="fa-solid fa-image"></i> Choose Images
        </button>
      </div>

      <div id="ic-editor" class="ic-editor hidden">
        <div class="ic-thumbs" id="ic-thumbs"></div>

        <div class="ic-stage" id="ic-stage" aria-label="Crop canvas (drag the handles to crop)">
          <div class="ic-stage-inner" id="ic-stage-inner">
            <img class="ic-img" id="ic-img" alt="Image being cropped" draggable="false">
          </div>
          <div class="ic-crop" id="ic-crop" role="group" aria-label="Crop selection">
            <span class="ic-grid"></span>
            <span class="ic-h ic-h-nw" data-h="nw"></span>
            <span class="ic-h ic-h-n"  data-h="n"></span>
            <span class="ic-h ic-h-ne" data-h="ne"></span>
            <span class="ic-h ic-h-e"  data-h="e"></span>
            <span class="ic-h ic-h-se" data-h="se"></span>
            <span class="ic-h ic-h-s"  data-h="s"></span>
            <span class="ic-h ic-h-sw" data-h="sw"></span>
            <span class="ic-h ic-h-w"  data-h="w"></span>
          </div>
          <div class="ic-readout" id="ic-dims">0 × 0 px</div>
        </div>

        <div class="ic-toolbar">
          <div class="ic-tools-group">
            <button type="button" class="ic-tool" id="ic-zoom-out" title="Zoom out" aria-label="Zoom out"><i class="fa-solid fa-magnifying-glass-minus"></i></button>
            <button type="button" class="ic-tool" id="ic-zoom-in" title="Zoom in" aria-label="Zoom in"><i class="fa-solid fa-magnifying-glass-plus"></i></button>
            <button type="button" class="ic-tool" id="ic-fit" title="Fit to view" aria-label="Fit image to view"><i class="fa-solid fa-expand"></i></button>
            <button type="button" class="ic-tool" id="ic-rot-l" title="Rotate left 90°" aria-label="Rotate left 90 degrees"><i class="fa-solid fa-rotate-left"></i></button>
            <button type="button" class="ic-tool" id="ic-rot-r" title="Rotate right 90°" aria-label="Rotate right 90 degrees"><i class="fa-solid fa-rotate-right"></i></button>
            <button type="button" class="ic-tool" id="ic-flip-h" title="Flip horizontal" aria-label="Flip horizontally"><i class="fa-solid fa-arrows-left-right"></i></button>
            <button type="button" class="ic-tool" id="ic-flip-v" title="Flip vertical" aria-label="Flip vertically"><i class="fa-solid fa-arrows-up-down"></i></button>
            <button type="button" class="ic-tool" id="ic-reset" title="Reset crop & undo" aria-label="Reset crop and undo changes"><i class="fa-solid fa-arrow-rotate-left"></i></button>
          </div>
          <div class="ic-straighten">
            <label for="ic-straighten">Straighten</label>
            <input type="range" id="ic-straighten" min="-45" max="45" value="0" step="0.5" aria-label="Fine straighten angle">
            <span id="ic-straighten-val">0°</span>
          </div>
        </div>

        <div class="ic-ratios">
          <span class="ic-label">Aspect</span>
          <div class="ic-chips" id="ic-ratios">${ratioChips}</div>
          <div class="ic-custom hidden" id="ic-custom-box">
            <input type="number" id="ic-custom-w" class="custom-input ic-mini" min="1" placeholder="W px" aria-label="Custom width pixels">
            <span>×</span>
            <input type="number" id="ic-custom-h" class="custom-input ic-mini" min="1" placeholder="H px" aria-label="Custom height pixels">
          </div>
        </div>

        <div class="ic-export glass-card">
          <div class="ic-export-head"><i class="fa-solid fa-sliders"></i> Export settings</div>
          <div class="ic-export-grid">
            <div class="ic-field">
              <label class="ic-label" for="ic-name">File name</label>
              <input type="text" id="ic-name" class="custom-input w-full text-xs" value="cropped-image" placeholder="cropped-image" aria-label="Output file name">
              <p class="ic-hint" id="ic-name-hint">Default: cropped-image</p>
            </div>
            <div class="ic-field">
              <label class="ic-label" for="ic-format">Format</label>
              <select id="ic-format" class="custom-input w-full text-xs">
                <option value="jpg" selected>JPG (small photos)</option>
                <option value="png">PNG (lossless / transparent)</option>
                <option value="webp">WEBP (modern)</option>
              </select>
            </div>
            <div class="ic-field" id="ic-quality-row">
              <label class="ic-label" for="ic-quality">Quality <span id="ic-quality-val">90%</span></label>
              <input type="range" id="ic-quality" min="10" max="100" value="90" class="w-full" aria-label="Image quality">
            </div>
            <div class="ic-field">
              <label class="ic-label" for="ic-outw">Resize on export (optional)</label>
              <div class="ic-resize-row">
                <input type="number" id="ic-outw" class="custom-input ic-mini" min="1" placeholder="Width" aria-label="Output width pixels">
                <span>×</span>
                <input type="number" id="ic-outh" class="custom-input ic-mini" min="1" placeholder="Height" aria-label="Output height pixels">
                <label class="ic-lock" title="Lock aspect ratio">
                  <input type="checkbox" id="ic-lock" checked> <i class="fa-solid fa-link"></i>
                </label>
              </div>
              <p class="ic-hint">Leave blank to keep the cropped pixel size.</p>
            </div>
          </div>

          <div class="ic-beforeafter">
            <figure class="ic-ba-item">
              <figcaption>Original</figcaption>
              <img id="ic-orig" alt="Original image preview">
            </figure>
            <figure class="ic-ba-item">
              <figcaption>Cropped result</figcaption>
              <img id="ic-result" alt="Cropped result preview">
            </figure>
            <div class="ic-est"><i class="fa-solid fa-weight-hanging"></i> <span id="ic-size-est">—</span></div>
          </div>

          <div class="ic-actions">
            <button type="button" id="ic-btn-download" class="btn-gradient px-5 py-3 text-sm font-extrabold rounded-xl inline-flex items-center justify-center gap-2">
              <i class="fa-solid fa-download"></i> <span id="ic-btn-download-label">Crop &amp; Download</span>
            </button>
            <button type="button" id="ic-btn-each" class="ic-btn-ghost hidden">
              <i class="fa-solid fa-file-arrow-down"></i> Download each
            </button>
            <button type="button" id="ic-btn-save" class="ic-btn-ghost">
              <i class="fa-solid fa-folder-open"></i> Save to Documents
            </button>
            <button type="button" id="ic-btn-more" class="ic-btn-ghost">
              <i class="fa-solid fa-plus"></i> Add more
            </button>
          </div>
        </div>
      </div>

      <input type="file" id="ic-file-input" accept="image/png,image/jpeg,image/webp" multiple class="hidden">
    </div>`;
  }

  function mount(rootEl) {
    const root = rootEl || $('image-cropper-root');
    if (!root) return;
    state.root = root;
    root.innerHTML = template();
    state.mounted = true;
    wireStatic();
    syncConfigToUI();
    renderThumbs();
    if (state.images.length) { showEditor(); render(); }
    else showEmpty();
    updateResultPreview();
  }

  // Reflect persisted export settings back into the freshly rendered controls.
  function syncConfigToUI() {
    const fmtSel = $('ic-format');
    if (fmtSel) fmtSel.value = state.cfg.format;
    const q = $('ic-quality');
    if (q) { q.value = Math.round(state.cfg.quality * 100); const qv = $('ic-quality-val'); if (qv) qv.textContent = `${Math.round(state.cfg.quality * 100)}%`; }
    const qRow = $('ic-quality-row');
    if (qRow) qRow.style.display = state.cfg.format === 'png' ? 'none' : '';
    const nameEl = $('ic-name');
    if (nameEl) nameEl.value = state.cfg.name;
    const ow = $('ic-outw'), oh = $('ic-outh');
    if (ow) ow.value = state.cfg.outW; if (oh) oh.value = state.cfg.outH;
  }

  /* ------------------------------------------------------------------ */
  /* Wiring ------------------------------------------------------------ */
  /* ------------------------------------------------------------------ */
  function wireStatic() {
    const fileInput = $('ic-file-input');
    const openPicker = () => fileInput && fileInput.click();
    $('ic-add-1')?.addEventListener('click', openPicker);
    $('ic-btn-more')?.addEventListener('click', openPicker);
    fileInput?.addEventListener('change', (e) => { if (e.target.files.length) addFiles(Array.from(e.target.files)); fileInput.value = ''; });

    const empty = $('ic-empty');
    ['dragover', 'dragenter'].forEach(ev => empty?.addEventListener(ev, (e) => { e.preventDefault(); empty.classList.add('dragover'); }));
    ['dragleave', 'drop'].forEach(ev => empty?.addEventListener(ev, (e) => { e.preventDefault(); empty.classList.remove('dragover'); }));
    empty?.addEventListener('drop', (e) => { const f = Array.from(e.dataTransfer.files); if (f.length) addFiles(f); });
    const stage = $('ic-stage');
    stage?.addEventListener('dragover', (e) => e.preventDefault());
    stage?.addEventListener('drop', (e) => { e.preventDefault(); const f = Array.from(e.dataTransfer.files); if (f.length) addFiles(f); });

    // paste from clipboard
    document.removeEventListener('paste', onPaste);
    document.addEventListener('paste', onPaste);

    // toolbar
    $('ic-zoom-in')?.addEventListener('click', () => zoomActive(1.15));
    $('ic-zoom-out')?.addEventListener('click', () => zoomActive(1 / 1.15));
    $('ic-fit')?.addEventListener('click', () => { const im = active(); if (im) { im.zoom = 1; im.tx = 0; im.ty = 0; render(); } });
    $('ic-rot-l')?.addEventListener('click', () => { const im = active(); if (im) { im.rot = (im.rot + 270) % 360; render(); } });
    $('ic-rot-r')?.addEventListener('click', () => { const im = active(); if (im) { im.rot = (im.rot + 90) % 360; render(); } });
    $('ic-flip-h')?.addEventListener('click', () => { const im = active(); if (im) { im.flipH = !im.flipH; render(); } });
    $('ic-flip-v')?.addEventListener('click', () => { const im = active(); if (im) { im.flipV = !im.flipV; render(); } });
    $('ic-reset')?.addEventListener('click', () => {
      const im = active(); if (!im) return;
      im.rot = 0; im.straighten = 0; im.flipH = false; im.flipV = false;
      const s = $('ic-straighten'); if (s) s.value = 0;
      $('ic-straighten-val').textContent = '0°';
      resetCrop(im); render();
      showToast && showToast('Crop reset.', 'info');
    });

    const st = $('ic-straighten');
    st?.addEventListener('input', () => {
      const im = active(); if (!im) return;
      im.straighten = parseFloat(st.value) || 0;
      $('ic-straighten-val').textContent = `${im.straighten}°`;
      render();
    });

    $('ic-ratios')?.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-ratio]'); if (!btn) return;
      state.aspect = btn.dataset.ratio;
      document.querySelectorAll('#ic-ratios .ic-chip').forEach(c => c.classList.toggle('active', c === btn));
      $('ic-custom-box').classList.toggle('hidden', state.aspect !== 'custom');
      applyAspect();
    });
    ['ic-custom-w', 'ic-custom-h'].forEach(id => $(id)?.addEventListener('input', () => { if (state.aspect === 'custom') applyAspect(); }));

    // export settings
    $('ic-name')?.addEventListener('input', (e) => { state.cfg.name = e.target.value; updateNameHint(); });
    $('ic-format')?.addEventListener('change', (e) => {
      state.cfg.format = e.target.value;
      $('ic-quality-row').style.display = e.target.value === 'png' ? 'none' : '';
      scheduleEstimate();
    });
    $('ic-quality')?.addEventListener('input', (e) => {
      state.cfg.quality = (parseInt(e.target.value, 10) || 90) / 100;
      $('ic-quality-val').textContent = `${e.target.value}%`;
      scheduleEstimate();
    });
    $('ic-outw')?.addEventListener('input', () => syncResize('w'));
    $('ic-outh')?.addEventListener('input', () => syncResize('h'));
    $('ic-lock')?.addEventListener('change', (e) => { state.cfg.lock = e.target.checked; });

    $('ic-btn-download')?.addEventListener('click', () => exportAll('download'));
    $('ic-btn-each')?.addEventListener('click', () => exportAll('each'));
    $('ic-btn-save')?.addEventListener('click', saveToDocuments);

    wireCropInteraction();
    updateNameHint();
  }

  function onPaste(e) {
    if (!state.mounted) return;
    const items = (e.clipboardData && e.clipboardData.items) || [];
    const files = [];
    for (const it of items) {
      if (it.type && it.type.startsWith('image/')) { const f = it.getAsFile(); if (f) files.push(f); }
    }
    if (files.length) { addFiles(files); showToast && showToast('Pasted image added.', 'success'); }
  }

  function wireCropInteraction() {
    const stage = $('ic-stage');
    if (!stage) return;

    stage.addEventListener('wheel', (e) => {
      const im = active(); if (!im) return;
      e.preventDefault();
      const r = stage.getBoundingClientRect();
      const fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
      const factor = e.deltaY < 0 ? 1.08 : 1 / 1.08;
      zoomAt(im, factor, fx * VW, fy * VH);
      render();
    }, { passive: false });

    stage.addEventListener('pointerdown', (e) => {
      const im = active(); if (!im) return;
      state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (state.pointers.size === 2) { startPinch(); return; }
      const handle = e.target.closest('.ic-h');
      const inCrop = e.target.closest('.ic-crop');
      const r = stage.getBoundingClientRect();
      const sx = r.width / VW, sy = r.height / VH;
      const px = (e.clientX - r.left) / sx, py = (e.clientY - r.top) / sy;
      state.drag = { mode: handle ? 'resize' : (inCrop ? 'move' : 'pan'), handle: handle ? handle.dataset.h : null, px, py, crop: { ...im.crop }, tx: im.tx, ty: im.ty };
      stage.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    stage.addEventListener('pointermove', (e) => {
      if (state.pointers.has(e.pointerId)) state.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (state.pinch) { updatePinch(); e.preventDefault(); return; }
      if (!state.drag) return;
      const im = active(); if (!im) return;
      const r = stage.getBoundingClientRect();
      const sx = r.width / VW, sy = r.height / VH;
      const px = (e.clientX - r.left) / sx, py = (e.clientY - r.top) / sy;
      const dx = px - state.drag.px, dy = py - state.drag.py;

      if (state.drag.mode === 'pan') {
        im.tx = state.drag.tx + dx;
        im.ty = state.drag.ty + dy;
      } else if (state.drag.mode === 'move') {
        const c = { ...state.drag.crop };
        c.x = clamp(c.x + dx, 0, VW - c.w);
        c.y = clamp(c.y + dy, 0, VH - c.h);
        im.crop = c;
      } else {
        resizeCrop(im, state.drag, dx, dy);
      }
      render();
      e.preventDefault();
    });

    const endPointer = (e) => {
      state.pointers.delete(e.pointerId);
      if (state.pointers.size < 2) { state.pinch = null; }
      if (state.drag && state.pointers.size === 0) state.drag = null;
    };
    stage.addEventListener('pointerup', endPointer);
    stage.addEventListener('pointercancel', endPointer);
    stage.addEventListener('pointerleave', (e) => { if (state.pointers.has(e.pointerId)) state.pointers.delete(e.pointerId); });
  }

  function startPinch() {
    const im = active(); if (!im) return;
    const pts = Array.from(state.pointers.values());
    state.pinch = { dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y), zoom: im.zoom };
    state.drag = null;
  }
  function updatePinch() {
    const im = active(); if (!im || !state.pinch) return;
    const pts = Array.from(state.pointers.values());
    if (pts.length < 2) return;
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const factor = dist / (state.pinch.dist || dist);
    im.zoom = clamp(state.pinch.zoom * factor, 0.15, 12);
    render();
  }

  function zoomAt(im, factor, vx, vy) {
    const old = im.zoom;
    const next = clamp(old * factor, 0.15, 12);
    if (next === old) return;
    // keep the virtual point under the cursor stable
    const k = next / old;
    im.tx = vx - (VW / 2) - (vx - (VW / 2) - im.tx) * k;
    im.ty = vy - (VH / 2) - (vy - (VH / 2) - im.ty) * k;
    im.zoom = next;
  }
  function zoomActive(factor) { const im = active(); if (im) { zoomAt(im, factor, VW / 2, VH / 2); render(); } }

  function resizeCrop(im, drag, dx, dy) {
    const c = { ...drag.crop };
    const h = drag.handle;
    if (h.includes('e')) c.w = drag.crop.w + dx;
    if (h.includes('s')) c.h = drag.crop.h + dy;
    if (h.includes('w')) { c.x = drag.crop.x + dx; c.w = drag.crop.w - dx; }
    if (h.includes('n')) { c.y = drag.crop.y + dy; c.h = drag.crop.h - dy; }

    const ratio = aspectRatio();
    if (ratio > 0) {
      // ratio is in output px == virtual px (uniform scale)
      const corner = (h === 'nw' || h === 'ne' || h === 'sw' || h === 'se');
      if (corner || h === 'e' || h === 'w') {
        c.h = c.w / ratio;
        if (h.includes('n')) c.y = drag.crop.y + drag.crop.h - c.h;
      } else {
        c.w = c.h * ratio;
        if (h.includes('w')) c.x = drag.crop.x + drag.crop.w - c.w;
      }
    }

    // enforce minimums & stage bounds without breaking ratio
    c.w = Math.max(MIN_CROP, c.w);
    c.h = Math.max(MIN_CROP, c.h);
    if (ratio > 0) { if (c.w / c.h > ratio) c.w = c.h * ratio; else c.h = c.w / ratio; }
    c.x = clamp(c.x, 0, VW - c.w);
    c.y = clamp(c.y, 0, VH - c.h);
    c.w = Math.min(c.w, VW - c.x);
    c.h = Math.min(c.h, VH - c.y);
    im.crop = c;
  }

  function applyAspect() {
    const im = active(); if (!im) return;
    const ratio = aspectRatio();
    if (ratio > 0) {
      const c = { ...im.crop };
      const cx = c.x + c.w / 2, cy = c.y + c.h / 2;
      let w = c.w, h = w / ratio;
      if (h > VH) { h = VH; w = h * ratio; }
      if (w > VW) { w = VW; h = w / ratio; }
      c.w = w; c.h = h;
      c.x = clamp(cx - w / 2, 0, VW - w);
      c.y = clamp(cy - h / 2, 0, VH - h);
      im.crop = c;
    }
    render();
  }

  function syncResize(which) {
    const wEl = $('ic-outw'), hEl = $('ic-outh');
    const im = active();
    if (state.cfg.lock && im) {
      const ratio = im.crop.w / im.crop.h;
      if (which === 'w' && wEl.value) hEl.value = Math.round(parseFloat(wEl.value) / ratio);
      if (which === 'h' && hEl.value) wEl.value = Math.round(parseFloat(hEl.value) * ratio);
    }
    state.cfg.outW = wEl.value; state.cfg.outH = hEl.value;
    scheduleEstimate();
  }

  function updateNameHint() {
    const hint = $('ic-name-hint');
    if (!hint) return;
    if (state.images.length > 1) {
      hint.textContent = `Pattern for ${state.images.length} images: ${(state.cfg.name || 'cropped-image')}-1, ${(state.cfg.name || 'cropped-image')}-2, …`;
    } else {
      hint.textContent = 'Default: cropped-image';
    }
    const eachBtn = $('ic-btn-each');
    if (eachBtn) eachBtn.classList.toggle('hidden', state.images.length < 2);
    const dlLabel = $('ic-btn-download-label');
    if (dlLabel) dlLabel.textContent = state.images.length > 1 ? 'Crop all & ZIP' : 'Crop & Download';
  }

  /* ------------------------------------------------------------------ */
  /* File handling ----------------------------------------------------- */
  /* ------------------------------------------------------------------ */
  const MAX_FILE = 40 * 1024 * 1024; // 40 MB per image guard
  function addFiles(files) {
    const accepted = files.filter(f => /^image\/(png|jpeg|jpg|webp)$/i.test(f.type));
    const rejected = files.length - accepted.length;
    if (rejected > 0) showToast && showToast(`Skipped ${rejected} file(s). Only JPG, PNG and WEBP are supported.`, 'error');
    let tooBig = 0;
    accepted.forEach(f => {
      if (f.size > MAX_FILE) { tooBig++; return; }
      const url = URL.createObjectURL(f);
      const img = new Image();
      img.onload = () => {
        const im = { file: f, name: f.name.replace(/\.[^/.]+$/, ''), img, url, rot: 0, straighten: 0, flipH: false, flipV: false, zoom: 1, tx: 0, ty: 0, crop: null };
        resetCrop(im);
        state.images.push(im);
        state.active = state.images.length - 1;
        renderThumbs();
        showEditor();
        render();
        updateNameHint();
      };
      img.onerror = () => { URL.revokeObjectURL(url); showToast && showToast(`Could not read ${f.name}.`, 'error'); };
      img.src = url;
    });
    if (tooBig > 0) showToast && showToast(`${tooBig} file(s) exceed the 40 MB limit and were skipped.`, 'error');
  }

  function active() { return state.images[state.active] || null; }

  function setActive(i) {
    if (i < 0 || i >= state.images.length) return;
    state.active = i;
    renderThumbs();
    render();
  }

  function removeImage(i) {
    const im = state.images[i]; if (!im) return;
    URL.revokeObjectURL(im.url);
    state.images.splice(i, 1);
    if (state.active >= state.images.length) state.active = state.images.length - 1;
    if (!state.images.length) { showEmpty(); renderThumbs(); updateNameHint(); return; }
    renderThumbs(); render(); updateNameHint();
  }
  window.icRemoveImage = removeImage;

  function showEmpty() { $('ic-empty')?.classList.remove('hidden'); $('ic-editor')?.classList.add('hidden'); }
  function showEditor() { $('ic-empty')?.classList.add('hidden'); $('ic-editor')?.classList.remove('hidden'); }

  function renderThumbs() {
    const wrap = $('ic-thumbs'); if (!wrap) return;
    wrap.classList.toggle('hidden', state.images.length <= 1);
    wrap.innerHTML = state.images.map((im, i) => `
      <div class="ic-thumb ${i === state.active ? 'active' : ''}" data-i="${i}" title="${im.name}">
        <img src="${im.url}" alt="${im.name}">
        <button type="button" class="ic-thumb-x" data-remove="${i}" aria-label="Remove image"><i class="fa-solid fa-xmark"></i></button>
      </div>`).join('');
    wrap.querySelectorAll('.ic-thumb').forEach(t => t.addEventListener('click', (e) => {
      if (e.target.closest('.ic-thumb-x')) return; setActive(parseInt(t.dataset.i, 10));
    }));
    wrap.querySelectorAll('.ic-thumb-x').forEach(b => b.addEventListener('click', (e) => { e.stopPropagation(); removeImage(parseInt(b.dataset.remove, 10)); }));
  }

  /* ------------------------------------------------------------------ */
  /* Render ------------------------------------------------------------ */
  /* ------------------------------------------------------------------ */
  function render() {
    const im = active(); if (!im) return;
    const img = $('ic-img');
    const inner = $('ic-stage-inner');
    const stage = $('ic-stage');
    if (!img || !stage || !inner) return;

    // scale the virtual stage to the rendered box
    const r = stage.getBoundingClientRect();
    const k = r.width ? r.width / VW : 1;
    inner.style.transform = `scale(${k})`;

    const W = im.img.naturalWidth, H = im.img.naturalHeight;
    const sc = scale(im);
    img.src = im.url;
    img.style.left = `${VW / 2 + im.tx - W / 2}px`;
    img.style.top = `${VH / 2 + im.ty - H / 2}px`;
    img.style.width = `${W}px`;
    img.style.height = `${H}px`;
    const sx = im.flipH ? -sc : sc, sy = im.flipV ? -sc : sc;
    img.style.transform = `rotate(${totalAngle(im)}deg) scale(${sx}, ${sy})`;

    // crop box
    const crop = $('ic-crop');
    const c = im.crop;
    crop.style.left = `${(c.x / VW) * 100}%`;
    crop.style.top = `${(c.y / VH) * 100}%`;
    crop.style.width = `${(c.w / VW) * 100}%`;
    crop.style.height = `${(c.h / VH) * 100}%`;
    crop.classList.toggle('ic-locked', aspectRatio() > 0);

    // readout
    const srcW = Math.round(c.w / sc), srcH = Math.round(c.h / sc);
    const dims = $('ic-dims');
    if (dims) dims.textContent = `${Math.max(1, srcW)} × ${Math.max(1, srcH)} px`;

    // keep resize fields in sync when locked and crop changes
    if (state.cfg.lock && state.cfg.outW && $('ic-outh')) {
      $('ic-outh').value = Math.round(parseFloat(state.cfg.outW) * (c.h / c.w));
    }

    scheduleEstimate();
  }

  let estRaf = null;
  function scheduleEstimate() {
    if (estRaf) cancelAnimationFrame(estRaf);
    estRaf = requestAnimationFrame(() => { estRaf = null; updateResultPreview(); });
  }

  function outputSize(im) {
    const sc = scale(im);
    const c = im.crop;
    let w = Math.max(1, Math.round(c.w / sc));
    let h = Math.max(1, Math.round(c.h / sc));
    const ow = parseFloat(state.cfg.outW), oh = parseFloat(state.cfg.outH);
    if (ow > 0 && oh > 0) { w = Math.round(ow); h = Math.round(oh); }
    else if (ow > 0) { w = Math.round(ow); h = Math.round(ow * (c.h / c.w)); }
    else if (oh > 0) { h = Math.round(oh); w = Math.round(oh * (c.w / c.h)); }
    // keep the export sane
    const maxDim = 12000;
    w = Math.min(maxDim, w); h = Math.min(maxDim, h);
    return { w, h };
  }

  function buildBlob(im) {
    return new Promise((resolve) => {
      const { w: outW, h: outH } = outputSize(im);
      const c = im.crop;
      const sc = scale(im);
      const W = im.img.naturalWidth, H = im.img.naturalHeight;
      const sx = im.flipH ? -sc : sc, sy = im.flipV ? -sc : sc;

      const canvas = document.createElement('canvas');
      canvas.width = outW; canvas.height = outH;
      const ctx = canvas.getContext('2d');
      const fmt = FORMATS[state.cfg.format] || FORMATS.jpg;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      if (fmt.mime === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, outW, outH); }

      ctx.translate(-c.x, -c.y);
      ctx.scale(outW / c.w, outH / c.h);
      ctx.translate(VW / 2 + im.tx, VH / 2 + im.ty);
      ctx.rotate(rad(totalAngle(im)));
      ctx.scale(sx, sy);
      ctx.translate(-W / 2, -H / 2);
      ctx.drawImage(im.img, 0, 0);

      const quality = fmt.mime === 'image/png' ? undefined : state.cfg.quality;
      canvas.toBlob((blob) => resolve(blob), fmt.mime, quality);
    });
  }

  async function updateResultPreview() {
    const im = active(); if (!im || !state.mounted) return;
    const orig = $('ic-orig'), result = $('ic-result'), est = $('ic-size-est');
    if (orig) orig.src = im.url;

    // quick low-res preview of the crop (cheap) for responsiveness
    const { w, h } = outputSize(im);
    if (est) est.textContent = `${w} × ${h} px`;
    scheduleSizeEstimate(im);
  }

  function scheduleSizeEstimate(im) {
    if (state.estTimer) clearTimeout(state.estTimer);
    state.estTimer = setTimeout(async () => {
      try {
        const blob = await buildBlob(im);
        if (!blob) return;
        const est = $('ic-size-est');
        const size = (typeof formatFileSize === 'function') ? formatFileSize(blob.size) : `${Math.round(blob.size / 1024)} KB`;
        const { w, h } = outputSize(im);
        if (est) est.textContent = `${w} × ${h} px · ≈ ${size}`;
        const result = $('ic-result');
        if (result) {
          const u = URL.createObjectURL(blob);
          if (result.dataset.u) URL.revokeObjectURL(result.dataset.u);
          result.dataset.u = u;
          result.src = u;
        }
      } catch (err) { /* ignore estimate errors */ }
    }, 320);
  }

  /* ------------------------------------------------------------------ */
  /* Export ------------------------------------------------------------ */
  /* ------------------------------------------------------------------ */
  function safeName(name, ext, index, total) {
    let base = (name || 'cropped-image').trim().replace(/[\\/:*?"<>|]+/g, '-').replace(/\.[A-Za-z0-9]+$/, '');
    if (!base) base = 'cropped-image';
    if (total > 1) base = `${base}-${index + 1}`;
    return `${base}.${ext}`;
  }

  async function exportAll(mode) {
    const imgs = state.images;
    if (!imgs.length) { showToast && showToast('Add at least one image first.', 'error'); return; }
    const fmt = FORMATS[state.cfg.format] || FORMATS.jpg;
    const btn = $('ic-btn-download');
    const label = $('ic-btn-download-label');
    const origHtml = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; if (label) label.textContent = 'Processing…'; }

    try {
      if (imgs.length === 1 || mode === 'each') {
        for (let i = 0; i < imgs.length; i++) {
          const blob = await buildBlob(imgs[i]);
          const name = safeName(state.cfg.name, fmt.ext, imgs.length > 1 ? i : 0, imgs.length > 1 ? imgs.length : 1);
          downloadBlob(blob, name);
          if (imgs.length > 1) await new Promise(r => setTimeout(r, 250));
        }
        showToast && showToast(imgs.length > 1 ? `Downloaded ${imgs.length} images.` : 'Cropped image downloaded.', 'success');
      } else {
        if (!window.JSZip) { // fallback: download individually
          for (let i = 0; i < imgs.length; i++) {
            const blob = await buildBlob(imgs[i]);
            downloadBlob(blob, safeName(state.cfg.name, fmt.ext, i, imgs.length));
            await new Promise(r => setTimeout(r, 250));
          }
          showToast && showToast(`Downloaded ${imgs.length} images.`, 'success');
        } else {
          const zip = new window.JSZip();
          for (let i = 0; i < imgs.length; i++) {
            const blob = await buildBlob(imgs[i]);
            zip.file(safeName(state.cfg.name, fmt.ext, i, imgs.length), blob);
            if (label) label.textContent = `Processing ${i + 1}/${imgs.length}…`;
          }
          const zipBlob = await zip.generateAsync({ type: 'blob' });
          const zipName = `${((state.cfg.name || 'cropped-image').trim().replace(/[\\/:*?"<>|]+/g, '-') || 'cropped-image')}.zip`;
          downloadBlob(zipBlob, zipName);
          showToast && showToast(`ZIP with ${imgs.length} images downloaded.`, 'success');
        }
      }
    } catch (err) {
      console.error('[ImageCropper] export error:', err);
      showToast && showToast('Could not export the image(s).', 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.innerHTML = origHtml; }
      updateNameHint();
    }
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename; a.rel = 'noopener';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function saveToDocuments() {
    const imgs = state.images;
    if (!imgs.length) { showToast && showToast('Add at least one image first.', 'error'); return; }
    if (!window.DriveStorage || !DriveStorage.saveFileBlob) { showToast && showToast('Documents storage is unavailable.', 'error'); return; }
    const fmt = FORMATS[state.cfg.format] || FORMATS.jpg;
    try {
      for (let i = 0; i < imgs.length; i++) {
        const blob = await buildBlob(imgs[i]);
        const name = safeName(state.cfg.name, fmt.ext, imgs.length > 1 ? i : 0, imgs.length > 1 ? imgs.length : 1);
        const saved = await DriveStorage.saveFileBlob({ name, blob, mimeType: fmt.mime });
        if (saved && saved.id) { /* stored */ }
      }
      showToast && showToast(imgs.length > 1 ? `Saved ${imgs.length} images to Documents.` : 'Saved to Documents.', 'success');
    } catch (err) {
      console.error('[ImageCropper] save error:', err);
      showToast && showToast('Could not save to Documents.', 'error');
    }
  }

  /* ------------------------------------------------------------------ */
  /* Public API -------------------------------------------------------- */
  /* ------------------------------------------------------------------ */
  window.ImageCropper = {
    mount,
    export: () => exportAll('download'),
    saveToDocuments,
    hasImages: () => state.images.length > 0
  };
})();
