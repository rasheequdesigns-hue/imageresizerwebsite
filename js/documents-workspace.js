/**
 * StudioSuite 50 — Documents Workspace (Google Drive / Docs Hub)
 * Includes:
 * - DocumentsWorkspace (grid/list view, search, breadcrumbs, drag-and-drop upload, context menu)
 * - FloatingActionMenu (+ button with Scan, Upload File, Create Folder, New Doc, Upload Folder)
 * - RichDocEditor (Google Docs-style editor with autosave, PDF export & print)
 * - FilePreviewModal (in-app viewer for images, PDFs, text files)
 */
(function () {
  'use strict';

  function esc(str) {
    return String(str || '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function formatDate(ts) {
    if (!ts) return '—';
    const d = new Date(ts);
    const diffMs = Date.now() - d.getTime();
    if (diffMs < 60000) return 'Just now';
    if (diffMs < 3600000) return `${Math.floor(diffMs / 60000)}m ago`;
    if (diffMs < 86400000) return `${Math.floor(diffMs / 3600000)}h ago`;
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  }

  function formatSize(bytes) {
    if (!bytes || bytes <= 0) return '—';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  function iconForItem(item) {
    if (item.type === 'folder') return { icon: 'fa-folder', color: 'text-amber-500', bg: 'bg-amber-50' };
    if (item.type === 'doc') return { icon: 'fa-file-lines', color: 'text-blue-600', bg: 'bg-blue-50' };
    if (item.type === 'pdf') return { icon: 'fa-file-pdf', color: 'text-rose-600', bg: 'bg-rose-50' };
    if (item.type === 'image') return { icon: 'fa-file-image', color: 'text-emerald-600', bg: 'bg-emerald-50' };
    return { icon: 'fa-file', color: 'text-slate-600', bg: 'bg-slate-100' };
  }

  function notify(msg, type = 'info') {
    if (window.showToast) window.showToast(msg, type);
    else console.log(`[Drive ${type}]`, msg);
  }

  // ── DocumentsWorkspace Controller ───────────────────────────────────────────

  const DocumentsWorkspace = {
    _currentFolderId: null,
    _viewMode: localStorage.getItem('ss_drive_view') || 'grid',
    _searchQuery: '',
    _fabOpen: false,
    _autosaveTimer: null,
    _openMenuId: null,

    async renderWorkspace(containerEl, docId = null) {
      if (!containerEl) return;
      if (docId) {
        await RichDocEditor.open(containerEl, docId);
        return;
      }

      containerEl.innerHTML = `
        <div id="drive-drop-zone" class="max-w-7xl mx-auto px-4 py-6 sm:py-8 pb-28 space-y-6 min-h-[75vh] relative">
          <!-- Workspace Header -->
          <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div class="flex items-center gap-3">
              <div class="w-10 h-10 rounded-2xl bg-gradient-to-tr from-indigo-600 to-purple-600 text-white flex items-center justify-center text-lg shadow-md">
                <i class="fa-solid fa-folder-open"></i>
              </div>
              <div>
                <h1 class="text-xl sm:text-2xl font-black text-slate-900 tracking-tight">My Documents</h1>
                <p class="text-xs text-slate-500">Personal Drive &bull; Stored privately in your browser</p>
              </div>
            </div>

            <div class="flex items-center gap-2 flex-wrap">
              <button type="button" id="drive-scan-shortcut" class="px-3.5 py-2 rounded-xl bg-gradient-to-r from-cyan-600 to-indigo-600 hover:opacity-95 text-white text-xs font-extrabold shadow-sm flex items-center gap-1.5 transition">
                <i class="fa-solid fa-camera"></i> Scan Document
              </button>
              <a href="#" class="px-3.5 py-2 rounded-xl bg-white border border-slate-200 hover:border-indigo-300 text-slate-700 text-xs font-bold flex items-center gap-1.5 transition">
                <i class="fa-solid fa-arrow-left"></i> All Tools
              </a>
            </div>
          </div>

          <!-- Local storage explanation -->
          <div class="flex items-start gap-2.5 p-3 rounded-xl bg-indigo-50/80 border border-indigo-200 text-[11px] text-indigo-800 leading-relaxed">
            <i class="fa-solid fa-circle-info text-indigo-600 mt-0.5 flex-shrink-0"></i>
            <p>Everything here is saved locally in your browser (IndexedDB) &mdash; nothing is uploaded to a server. Storage is limited by your browser/device (typically a few hundred MB to a few GB). Clearing your browser data, or using private/incognito mode, will erase these files, so keep originals elsewhere.</p>
          </div>

          <!-- Toolbar: Breadcrumbs + Search + View Toggle -->
          <div class="bg-white border border-slate-200 rounded-2xl p-3 flex flex-col md:flex-row md:items-center justify-between gap-3 shadow-sm">
            <nav id="drive-breadcrumbs" class="flex items-center gap-1.5 text-xs font-bold text-slate-600 overflow-x-auto py-0.5"></nav>

            <div class="flex items-center gap-2">
              <div class="relative flex-1 md:w-64">
                <i class="fa-solid fa-magnifying-glass absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 text-xs pointer-events-none"></i>
                <input type="text" id="drive-search-input" value="${esc(this._searchQuery)}" placeholder="Search files &amp; folders..." class="custom-input w-full pl-8 pr-3 py-1.5 text-xs rounded-xl bg-slate-50">
              </div>

              <div class="flex bg-slate-100 rounded-xl p-0.5 border border-slate-200 shrink-0">
                <button type="button" id="drive-view-grid" title="Grid view" class="px-2.5 py-1.5 rounded-lg text-xs transition ${this._viewMode === 'grid' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-500 hover:text-slate-800'}">
                  <i class="fa-solid fa-grip"></i>
                </button>
                <button type="button" id="drive-view-list" title="List view" class="px-2.5 py-1.5 rounded-lg text-xs transition ${this._viewMode === 'list' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-500 hover:text-slate-800'}">
                  <i class="fa-solid fa-list"></i>
                </button>
              </div>
            </div>
          </div>

          <!-- Drag-and-drop overlay indicator -->
          <div id="drive-drag-overlay" class="hidden fixed inset-0 z-50 bg-indigo-900/60 backdrop-blur-sm flex items-center justify-center p-6 pointer-events-none">
            <div class="bg-white rounded-3xl p-8 text-center shadow-2xl border-2 border-dashed border-indigo-500 max-w-sm">
              <i class="fa-solid fa-cloud-arrow-up text-4xl text-indigo-600 mb-3"></i>
              <h3 class="font-extrabold text-lg text-slate-900">Drop files to upload</h3>
              <p class="text-xs text-slate-500 mt-1">They'll be saved into the current folder.</p>
            </div>
          </div>

          <!-- Items Area -->
          <div id="drive-items-container" class="min-h-[300px]"></div>

          <!-- Hidden File & Folder Upload Inputs -->
          <input type="file" id="drive-upload-file-input" multiple accept="image/*,.pdf,.docx,.doc,.txt,.md,.csv,.xlsx,.pptx" class="hidden">
          <input type="file" id="drive-upload-folder-input" webkitdirectory directory multiple class="hidden">
        </div>
      `;

      // Wire events
      document.getElementById('drive-scan-shortcut').onclick = () => this.openScanner();
      document.getElementById('drive-search-input').oninput = (e) => {
        this._searchQuery = e.target.value;
        this._refreshItems();
      };
      document.getElementById('drive-view-grid').onclick = () => this.setViewMode('grid');
      document.getElementById('drive-view-list').onclick = () => this.setViewMode('list');
      document.getElementById('drive-upload-file-input').onchange = (e) => this._handleFileUpload(Array.from(e.target.files || []));
      document.getElementById('drive-upload-folder-input').onchange = (e) => this._handleFolderUpload(Array.from(e.target.files || []));

      // Drag & drop on desktop
      const dropZone = document.getElementById('drive-drop-zone');
      const dragOverlay = document.getElementById('drive-drag-overlay');
      let dragDepth = 0;
      dropZone.addEventListener('dragenter', (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        dragDepth++;
        dragOverlay?.classList.remove('hidden');
      });
      dropZone.addEventListener('dragover', (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
      });
      dropZone.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0) dragOverlay?.classList.add('hidden');
      });
      dropZone.addEventListener('drop', (e) => {
        if (!e.dataTransfer?.files?.length) return;
        e.preventDefault();
        dragDepth = 0;
        dragOverlay?.classList.add('hidden');
        this._handleFileUpload(Array.from(e.dataTransfer.files));
      });

      // Close open context menu on outside click
      document.addEventListener('click', (e) => {
        if (!e.target.closest('.drive-ctx-portal') && !e.target.closest('[data-ctx-toggle]')) {
          this._closeAllContextMenus();
        }
      });

      FloatingActionMenu.mount();
      await this._refreshBreadcrumbs();
      await this._refreshItems();
    },

    setViewMode(mode) {
      this._viewMode = mode;
      localStorage.setItem('ss_drive_view', mode);
      const g = document.getElementById('drive-view-grid');
      const l = document.getElementById('drive-view-list');
      if (g) g.className = `px-2.5 py-1.5 rounded-lg text-xs transition ${mode === 'grid' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`;
      if (l) l.className = `px-2.5 py-1.5 rounded-lg text-xs transition ${mode === 'list' ? 'bg-white text-indigo-600 shadow-sm' : 'text-slate-500 hover:text-slate-800'}`;
      this._refreshItems();
    },

    async openFolder(folderId) {
      this._currentFolderId = folderId || null;
      this._searchQuery = '';
      const si = document.getElementById('drive-search-input');
      if (si) si.value = '';
      await this._refreshBreadcrumbs();
      await this._refreshItems();
    },

    async _refreshBreadcrumbs() {
      const nav = document.getElementById('drive-breadcrumbs');
      if (!nav) return;
      const trail = await DriveStorage.getBreadcrumbPath(this._currentFolderId);
      const parts = [
        `<button type="button" data-bc-id="" class="hover:text-indigo-600 flex items-center gap-1 whitespace-nowrap ${!this._currentFolderId ? 'text-indigo-600 font-extrabold' : ''}"><i class="fa-solid fa-hard-drive"></i> My Drive</button>`
      ];
      trail.forEach((folder, i) => {
        const isLast = i === trail.length - 1;
        parts.push(`<i class="fa-solid fa-chevron-right text-[9px] text-slate-300 shrink-0"></i>`);
        parts.push(`<button type="button" data-bc-id="${esc(folder.id)}" class="hover:text-indigo-600 whitespace-nowrap truncate max-w-[160px] ${isLast ? 'text-indigo-600 font-extrabold' : ''}">${esc(folder.name)}</button>`);
      });
      nav.innerHTML = parts.join('');
      nav.querySelectorAll('[data-bc-id]').forEach(btn => {
        btn.onclick = () => this.openFolder(btn.dataset.bcId || null);
      });
    },

    async _refreshItems() {
      const box = document.getElementById('drive-items-container');
      if (!box) return;

      const items = this._searchQuery.trim()
        ? await DriveStorage.searchItems(this._searchQuery)
        : await DriveStorage.getChildren(this._currentFolderId);

      if (items.length === 0) {
        box.innerHTML = `
          <div class="bg-white border-2 border-dashed border-slate-200 rounded-3xl p-12 text-center space-y-4">
            <div class="w-16 h-16 rounded-2xl bg-indigo-50 text-indigo-500 flex items-center justify-center text-3xl mx-auto">
              <i class="fa-solid ${this._searchQuery.trim() ? 'fa-magnifying-glass' : 'fa-folder-plus'}"></i>
            </div>
            <div class="space-y-1">
              <h3 class="text-base font-extrabold text-slate-900">
                ${this._searchQuery.trim() ? 'No matching files or folders' : 'This folder is empty'}
              </h3>
              <p class="text-xs text-slate-500 max-w-sm mx-auto">
                ${this._searchQuery.trim()
                  ? 'Try a different search term or clear the search box.'
                  : 'Tap the <strong>+</strong> button in the bottom-right corner to scan a document, upload files, create a folder, or start a new document.'}
              </p>
            </div>
          </div>
        `;
        return;
      }

      if (this._viewMode === 'list') {
        box.innerHTML = `
          <div class="bg-white border border-slate-200 rounded-2xl shadow-sm overflow-visible">
            <div class="grid grid-cols-12 gap-2 px-4 py-2.5 border-b border-slate-100 text-[10px] font-extrabold uppercase tracking-wider text-slate-400">
              <div class="col-span-6 sm:col-span-5">Name</div>
              <div class="col-span-3 hidden sm:block">Modified</div>
              <div class="col-span-3 sm:col-span-2">Size</div>
              <div class="col-span-3 sm:col-span-2 text-right">Actions</div>
            </div>
            <div class="divide-y divide-slate-100">
              ${items.map(item => this._renderListRow(item)).join('')}
            </div>
          </div>
        `;
      } else {
        const folders = items.filter(i => i.type === 'folder');
        const files = items.filter(i => i.type !== 'folder');
        box.innerHTML = `
          <div class="space-y-6">
            ${folders.length ? `
              <div class="space-y-2.5">
                <h2 class="text-[11px] font-extrabold uppercase tracking-wider text-slate-400 px-1">Folders</h2>
                <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                  ${folders.map(item => this._renderFolderCard(item)).join('')}
                </div>
              </div>
            ` : ''}
            ${files.length ? `
              <div class="space-y-2.5">
                <h2 class="text-[11px] font-extrabold uppercase tracking-wider text-slate-400 px-1">Files</h2>
                <div class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3.5">
                  ${files.map(item => this._renderFileCard(item)).join('')}
                </div>
              </div>
            ` : ''}
          </div>
        `;
      }

      this._bindItemEvents(box);
    },

    _renderFolderCard(item) {
      return `
        <div data-item-id="${esc(item.id)}" class="drive-item group relative bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl p-3.5 flex items-center justify-between gap-2 cursor-pointer shadow-sm hover:shadow-md transition">
          <div class="flex items-center gap-2.5 min-w-0">
            <i class="fa-solid fa-folder text-amber-500 text-xl shrink-0"></i>
            <span class="text-xs font-extrabold text-slate-800 truncate">${esc(item.name)}</span>
          </div>
          ${this._renderContextMenuButton(item)}
        </div>
      `;
    },

    _renderFileCard(item) {
      const ic = iconForItem(item);
      const previewArea = item.thumbnail
        ? `<img src="${item.thumbnail}" alt="${esc(item.name)}" class="w-full h-full object-cover">`
        : `<div class="w-full h-full flex items-center justify-center ${ic.bg}"><i class="fa-solid ${ic.icon} ${ic.color} text-3xl"></i></div>`;

      return `
        <div data-item-id="${esc(item.id)}" class="drive-item group relative bg-white border border-slate-200 hover:border-indigo-300 rounded-2xl overflow-hidden cursor-pointer shadow-sm hover:shadow-md transition flex flex-col">
          <div class="h-32 bg-slate-50 border-b border-slate-100 relative overflow-hidden">
            ${previewArea}
            ${item.isScan ? `<span class="absolute top-2 left-2 px-2 py-0.5 rounded-full bg-slate-900/80 text-cyan-300 text-[9px] font-extrabold uppercase">Scan${item.pageCount > 1 ? ` · ${item.pageCount}p` : ''}</span>` : ''}
          </div>
          <div class="p-3 flex items-center justify-between gap-1.5">
            <div class="min-w-0">
              <p class="text-xs font-extrabold text-slate-800 truncate" title="${esc(item.name)}">${esc(item.name)}</p>
              <p class="text-[10px] text-slate-400 mt-0.5">${formatDate(item.updatedAt)}${item.size ? ` &bull; ${formatSize(item.size)}` : ''}</p>
            </div>
            ${this._renderContextMenuButton(item)}
          </div>
        </div>
      `;
    },

    _renderListRow(item) {
      const ic = iconForItem(item);
      return `
        <div data-item-id="${esc(item.id)}" class="drive-item drive-row grid grid-cols-12 gap-2 px-4 py-3 items-center cursor-pointer transition">
          <div class="col-span-6 sm:col-span-5 flex items-center gap-3 min-w-0">
            <div class="w-8 h-8 rounded-lg ${ic.bg} flex items-center justify-center shrink-0">
              <i class="fa-solid ${ic.icon} ${ic.color} text-sm"></i>
            </div>
            <span class="text-xs font-extrabold text-slate-800 truncate">${esc(item.name)}</span>
            ${item.isScan ? `<span class="hidden md:inline px-1.5 py-0.5 rounded bg-cyan-50 text-cyan-700 border border-cyan-200 text-[9px] font-bold">Scan</span>` : ''}
          </div>
          <div class="col-span-3 hidden sm:block text-xs text-slate-500">${formatDate(item.updatedAt)}</div>
          <div class="col-span-3 sm:col-span-2 text-xs text-slate-500">${item.type === 'folder' ? '—' : formatSize(item.size)}</div>
          <div class="col-span-3 sm:col-span-2 flex justify-end">
            ${this._renderContextMenuButton(item)}
          </div>
        </div>
      `;
    },

    _renderContextMenuButton(item) {
      return `
        <div class="relative shrink-0" onclick="event.stopPropagation()">
          <button type="button" data-ctx-toggle="${esc(item.id)}" class="drive-icon-btn w-7 h-7 flex items-center justify-center" aria-label="More options" aria-haspopup="menu">
            <i class="fa-solid fa-ellipsis-vertical text-xs"></i>
          </button>
        </div>
      `;
    },

    _closeAllContextMenus() {
      document.querySelectorAll('.drive-ctx-portal').forEach(m => m.remove());
      this._openMenuId = null;
    },

    _openContextMenu(item, anchorEl) {
      document.querySelectorAll('.drive-ctx-portal').forEach(m => m.remove());
      this._openMenuId = item.id;
      const portal = document.createElement('div');
      portal.className = 'drive-ctx-portal';
      portal.setAttribute('role', 'menu');

      const openLabel = item.type === 'folder' ? 'Open' : (item.type === 'doc' ? 'Edit Document' : 'Preview');
      const openIcon = item.type === 'folder' ? 'fa-folder-open' : (item.type === 'doc' ? 'fa-file-pen' : 'fa-eye');

      portal.innerHTML = `
        <button type="button" class="drive-menu-item" data-act="open" role="menuitem">
          <i class="fa-solid ${openIcon} w-4"></i> ${openLabel}
        </button>
        <button type="button" class="drive-menu-item" data-act="rename" role="menuitem">
          <i class="fa-solid fa-pen w-4"></i> Rename
        </button>
        <button type="button" class="drive-menu-item" data-act="move" role="menuitem">
          <i class="fa-solid fa-folder-tree w-4"></i> Move to Folder
        </button>
        <button type="button" class="drive-menu-item" data-act="duplicate" role="menuitem">
          <i class="fa-solid fa-clone w-4"></i> Duplicate
        </button>
        ${item.type === 'folder'
          ? `<button type="button" class="drive-menu-item" data-act="download-zip" role="menuitem">
               <i class="fa-solid fa-file-zipper w-4"></i> Download (ZIP)
             </button>`
          : `<button type="button" class="drive-menu-item" data-act="download" role="menuitem">
               <i class="fa-solid fa-download w-4"></i> Download
             </button>`}
        <div class="drive-menu-sep"></div>
        <button type="button" class="drive-menu-item drive-menu-danger" data-act="delete" role="menuitem">
          <i class="fa-solid fa-trash-can w-4"></i> Delete
        </button>
      `;
      document.body.appendChild(portal);

      // Position relative to the anchor, flipping near viewport edges
      const rect = anchorEl.getBoundingClientRect();
      const pw = portal.offsetWidth;
      const ph = portal.offsetHeight;
      const gap = 6;
      let left = rect.right - pw;
      let top = rect.bottom + gap;
      if (left < 8) left = 8;
      if (left + pw > window.innerWidth - 8) left = window.innerWidth - pw - 8;
      if (top + ph > window.innerHeight - 8) top = rect.top - ph - gap;
      if (top < 8) top = 8;
      portal.style.left = `${left}px`;
      portal.style.top = `${top}px`;

      portal.querySelectorAll('[data-act]').forEach(btn => {
        btn.onclick = async (e) => {
          e.stopPropagation();
          this._closeAllContextMenus();
          await this._handleContextAction(btn.dataset.act, item);
        };
      });
    },

    async _handleContextAction(action, item) {
      const id = item.id;
      if (action === 'open') {
        if (item.type === 'folder') this.openFolder(item.id);
        else if (item.type === 'doc') window.location.hash = `#documents/${item.id}`;
        else FilePreviewModal.open(item);
      } else if (action === 'rename') {
        this._openRenameDialog(item);
      } else if (action === 'move') {
        this._openMoveModal(item);
      } else if (action === 'download') {
        await this.downloadItem(item);
      } else if (action === 'download-zip') {
        await this.downloadFolderAsZip(item);
      } else if (action === 'duplicate') {
        await this.duplicateItem(item);
      } else if (action === 'delete') {
        const msg = item.type === 'folder'
          ? `Delete folder "${item.name}" and everything inside it?`
          : `Delete "${item.name}"?`;
        if (confirm(msg)) {
          await DriveStorage.deleteItem(id);
          notify('Deleted.', 'info');
          this._refreshItems();
        }
      }
    },

    _bindItemEvents(box) {
      box.querySelectorAll('.drive-item').forEach(el => {
        el.onclick = async () => {
          const id = el.dataset.itemId;
          const item = await DriveStorage.getItem(id);
          if (!item) return;
          if (item.type === 'folder') {
            this.openFolder(item.id);
          } else if (item.type === 'doc') {
            window.location.hash = `#documents/${item.id}`;
          } else {
            FilePreviewModal.open(item);
          }
        };
      });

      box.querySelectorAll('[data-ctx-toggle]').forEach(btn => {
        btn.onclick = async (e) => {
          e.stopPropagation();
          const id = btn.dataset.ctxToggle;
          if (this._openMenuId === id) {
            this._closeAllContextMenus();
            return;
          }
          const item = await DriveStorage.getItem(id);
          if (!item) return;
          this._openContextMenu(item, btn);
        };
      });
    },

    async downloadItem(item) {
      if (item.type === 'doc') {
        const blob = new Blob([
          `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(item.name)}</title></head><body style="font-family:sans-serif;max-width:800px;margin:40px auto;line-height:1.6">${item.content || ''}</body></html>`
        ], { type: 'text/html' });
        this._triggerDownload(blob, `${item.name}.html`);
        return;
      }
      const blob = await DriveStorage.getBlob(item.id);
      if (!blob) { notify('File data not found.', 'error'); return; }
      this._triggerDownload(blob, item.name);
    },

    _triggerDownload(blob, filename) {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    },

    _openRenameDialog(item) {
      const modalId = 'drive-rename-modal';
      document.getElementById(modalId)?.remove();

      const modal = document.createElement('div');
      modal.id = modalId;
      modal.className = 'fixed inset-0 z-[95] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4';
      modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
      modal.innerHTML = `
        <form id="drive-rename-form" class="bg-white rounded-3xl border border-slate-200 shadow-2xl max-w-sm w-full p-5 space-y-4">
          <h3 class="font-extrabold text-base text-slate-900 flex items-center gap-2">
            <i class="fa-solid fa-pen text-indigo-500"></i> Rename
          </h3>
          <input type="text" id="drive-rename-name" value="${esc(item.name)}" required class="custom-input w-full text-sm font-bold">
          <div class="flex justify-end gap-2">
            <button type="button" data-rename-cancel class="drive-btn-secondary px-4 py-2 rounded-xl text-xs font-bold">Cancel</button>
            <button type="submit" class="btn-gradient px-5 py-2 rounded-xl text-xs font-extrabold">Save</button>
          </div>
        </form>
      `;
      document.body.appendChild(modal);

      const inp = document.getElementById('drive-rename-name');
      inp?.focus();
      const dot = item.name.lastIndexOf('.');
      if (dot > 0) inp?.setSelectionRange(0, dot);
      else inp?.select();

      modal.querySelector('[data-rename-cancel]').onclick = () => modal.remove();
      document.getElementById('drive-rename-form').onsubmit = async (e) => {
        e.preventDefault();
        const next = inp.value.trim();
        if (!next) return;
        await DriveStorage.renameItem(item.id, next);
        modal.remove();
        notify('Renamed successfully.', 'success');
        this._refreshItems();
      };
    },

    async downloadFolderAsZip(folderItem) {
      if (!window.JSZip) { notify('ZIP library not loaded.', 'error'); return; }
      notify('Preparing ZIP...', 'info');

      const uniqueName = (name, used) => {
        if (!used.has(name)) { used.add(name); return name; }
        const dot = name.lastIndexOf('.');
        const base = dot > 0 ? name.slice(0, dot) : name;
        const ext = dot > 0 ? name.slice(dot) : '';
        let i = 2, cand;
        do { cand = `${base} (${i})${ext}`; i++; } while (used.has(cand));
        used.add(cand);
        return cand;
      };

      const zip = new window.JSZip();
      const addFolder = async (folderId, zipFolder) => {
        const children = await DriveStorage.getChildren(folderId);
        const used = new Set();
        for (const child of children) {
          const safe = uniqueName(child.name, used);
          if (child.type === 'folder') {
            await addFolder(child.id, zipFolder.folder(safe));
          } else if (child.type === 'doc') {
            const html = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(child.name)}</title></head><body style="font-family:sans-serif;max-width:800px;margin:40px auto;line-height:1.6">${child.content || ''}</body></html>`;
            zipFolder.file(`${safe}.html`, html);
          } else {
            const blob = await DriveStorage.getBlob(child.id);
            if (blob) zipFolder.file(safe, blob);
          }
        }
      };

      await addFolder(folderItem.id, zip.folder(folderItem.name || 'folder'));
      const content = await zip.generateAsync({ type: 'blob' });
      this._triggerDownload(content, `${(folderItem.name || 'folder').trim()}.zip`);
      notify('ZIP downloaded.', 'success');
    },

    async duplicateItem(item) {
      const dot = (item.type === 'folder' || item.type === 'doc') ? -1 : item.name.lastIndexOf('.');
      const base = dot > 0 ? item.name.slice(0, dot) : item.name;
      const ext = dot > 0 ? item.name.slice(dot) : '';
      const copyName = `${base} (copy)${ext}`;

      if (item.type === 'folder') {
        await this._duplicateFolder(item.id, item.parentId, copyName);
      } else if (item.type === 'doc') {
        await DriveStorage.createDoc(copyName, item.parentId, item.content || '<p></p>');
      } else {
        const blob = await DriveStorage.getBlob(item.id);
        await DriveStorage.saveFileBlob({
          name: copyName,
          blob: blob || new Blob([]),
          mimeType: item.mimeType,
          parentId: item.parentId,
          thumbnail: item.thumbnail || null,
          isScan: item.isScan,
          pageCount: item.pageCount
        });
      }
      notify('Duplicated.', 'success');
      this._refreshItems();
    },

    async _duplicateFolder(folderId, parentId, name) {
      const newFolder = await DriveStorage.createFolder(name, parentId);
      const children = await DriveStorage.getChildren(folderId);
      for (const child of children) {
        if (child.type === 'folder') {
          await this._duplicateFolder(child.id, newFolder.id, child.name);
        } else if (child.type === 'doc') {
          await DriveStorage.createDoc(child.name, newFolder.id, child.content || '<p></p>');
        } else {
          const blob = await DriveStorage.getBlob(child.id);
          await DriveStorage.saveFileBlob({
            name: child.name,
            blob: blob || new Blob([]),
            mimeType: child.mimeType,
            parentId: newFolder.id,
            thumbnail: child.thumbnail || null,
            isScan: child.isScan,
            pageCount: child.pageCount
          });
        }
      }
    },

    async _openMoveModal(item) {
      const folders = await DriveStorage.getAllFolders();
      const options = folders.filter(f => f.id !== item.id);
      const modalId = 'drive-move-modal';
      document.getElementById(modalId)?.remove();

      const modal = document.createElement('div');
      modal.id = modalId;
      modal.className = 'fixed inset-0 z-[90] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4';
      modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
      modal.innerHTML = `
        <div class="bg-white rounded-3xl border border-slate-200 shadow-2xl max-w-sm w-full p-5 space-y-4">
          <div class="flex items-center justify-between">
            <h3 class="font-extrabold text-sm text-slate-900">Move "${esc(item.name)}"</h3>
            <button type="button" onclick="document.getElementById('${modalId}').remove()" class="text-slate-400 hover:text-slate-700"><i class="fa-solid fa-xmark"></i></button>
          </div>
          <div class="space-y-1.5 max-h-60 overflow-y-auto">
            <button type="button" data-move-target="" class="w-full text-left px-3 py-2.5 rounded-xl hover:bg-indigo-50 text-xs font-bold text-slate-700 flex items-center gap-2 border border-slate-200">
              <i class="fa-solid fa-hard-drive text-indigo-500"></i> My Drive (Root)
            </button>
            ${options.map(f => `
              <button type="button" data-move-target="${esc(f.id)}" class="w-full text-left px-3 py-2.5 rounded-xl hover:bg-indigo-50 text-xs font-bold text-slate-700 flex items-center gap-2 border border-slate-100">
                <i class="fa-solid fa-folder text-amber-500"></i> ${esc(f.name)}
              </button>
            `).join('')}
          </div>
        </div>
      `;
      document.body.appendChild(modal);

      modal.querySelectorAll('[data-move-target]').forEach(btn => {
        btn.onclick = async () => {
          try {
            await DriveStorage.moveItem(item.id, btn.dataset.moveTarget || null);
            modal.remove();
            notify('Item moved.', 'success');
            this._refreshItems();
          } catch (err) {
            notify(err.message, 'error');
          }
        };
      });
    },

    // ── Actions triggered by + Menu ───────────────────────────────────────────

    openScanner() {
      if (!window.CameraScanner) {
        notify('Camera scanner failed to load.', 'error');
        return;
      }
      CameraScanner.open({
        folderId: this._currentFolderId,
        onSaved: () => this._refreshItems()
      });
    },

    triggerFileUpload() {
      document.getElementById('drive-upload-file-input')?.click();
    },

    triggerFolderUpload() {
      document.getElementById('drive-upload-folder-input')?.click();
    },

    openCreateFolderDialog() {
      const modalId = 'drive-create-folder-modal';
      document.getElementById(modalId)?.remove();

      const modal = document.createElement('div');
      modal.id = modalId;
      modal.className = 'fixed inset-0 z-[90] bg-slate-900/60 backdrop-blur-sm flex items-center justify-center p-4';
      modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
      modal.innerHTML = `
        <form id="drive-new-folder-form" class="bg-white rounded-3xl border border-slate-200 shadow-2xl max-w-sm w-full p-5 space-y-4">
          <h3 class="font-extrabold text-base text-slate-900 flex items-center gap-2">
            <i class="fa-solid fa-folder-plus text-amber-500"></i> New Folder
          </h3>
          <input type="text" id="drive-new-folder-name" placeholder="Folder name" value="Untitled Folder" required class="custom-input w-full text-sm font-bold">
          <div class="flex justify-end gap-2">
            <button type="button" onclick="document.getElementById('${modalId}').remove()" class="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-bold text-slate-700">Cancel</button>
            <button type="submit" class="btn-gradient px-5 py-2 rounded-xl text-xs font-extrabold">Create</button>
          </div>
        </form>
      `;
      document.body.appendChild(modal);
      const inp = document.getElementById('drive-new-folder-name');
      inp?.focus(); inp?.select();

      document.getElementById('drive-new-folder-form').onsubmit = async (e) => {
        e.preventDefault();
        const name = inp?.value?.trim();
        if (!name) return;
        await DriveStorage.createFolder(name, this._currentFolderId);
        modal.remove();
        notify(`Folder "${name}" created.`, 'success');
        this._refreshItems();
      };
    },

    async createNewDocument() {
      const doc = await DriveStorage.createDoc('Untitled Document', this._currentFolderId, '<p></p>');
      window.location.hash = `#documents/${doc.id}`;
    },

    async _generateImageThumb(file) {
      if (!file.type.startsWith('image/')) return null;
      return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = (e) => {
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
          im.src = e.target.result;
        };
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(file);
      });
    },

    async _handleFileUpload(files) {
      if (!files.length) return;
      notify(`Uploading ${files.length} file${files.length > 1 ? 's' : ''}...`, 'info');
      for (const file of files) {
        const thumb = await this._generateImageThumb(file);
        await DriveStorage.saveFileBlob({
          name: file.name,
          blob: file,
          mimeType: file.type || 'application/octet-stream',
          parentId: this._currentFolderId,
          thumbnail: thumb
        });
      }
      notify(`Uploaded ${files.length} file${files.length > 1 ? 's' : ''}!`, 'success');
      this._refreshItems();
    },

    async _handleFolderUpload(files) {
      if (!files.length) return;
      const folderCache = new Map();
      const rootName = files[0].webkitRelativePath?.split('/')[0] || 'Uploaded Folder';
      const rootFolder = await DriveStorage.createFolder(rootName, this._currentFolderId);
      folderCache.set(rootName, rootFolder.id);

      for (const file of files) {
        const parts = (file.webkitRelativePath || file.name).split('/');
        let parentId = rootFolder.id;
        let pathKey = parts[0];
        for (let i = 1; i < parts.length - 1; i++) {
          pathKey += '/' + parts[i];
          if (!folderCache.has(pathKey)) {
            const sub = await DriveStorage.createFolder(parts[i], parentId);
            folderCache.set(pathKey, sub.id);
          }
          parentId = folderCache.get(pathKey);
        }
        const thumb = await this._generateImageThumb(file);
        await DriveStorage.saveFileBlob({
          name: file.name,
          blob: file,
          mimeType: file.type || 'application/octet-stream',
          parentId,
          thumbnail: thumb
        });
      }
      notify(`Uploaded folder "${rootName}" (${files.length} files).`, 'success');
      this._refreshItems();
    }
  };

  // ── Floating Action Button (+ New Menu) ─────────────────────────────────────

  const FloatingActionMenu = {
    mount() {
      document.getElementById('drive-fab-root')?.remove();
      const root = document.createElement('div');
      root.id = 'drive-fab-root';
      root.className = 'fixed bottom-24 sm:bottom-24 right-5 sm:right-8 z-50 flex flex-col items-end gap-3';
      root.innerHTML = `
        <div id="drive-fab-menu" class="hidden bg-white rounded-2xl border border-slate-200 shadow-2xl p-2 w-60 space-y-1 animate-fade-in">
          <button type="button" data-fab="scan" class="w-full px-3.5 py-2.5 rounded-xl hover:bg-cyan-50 text-left flex items-center gap-3 transition">
            <span class="w-8 h-8 rounded-lg bg-cyan-100 text-cyan-700 flex items-center justify-center"><i class="fa-solid fa-camera"></i></span>
            <span><b class="block text-xs text-slate-900">Scan Document</b><span class="block text-[10px] text-slate-500">Auto-detect borders &amp; PDF</span></span>
          </button>
          <button type="button" data-fab="upload" class="w-full px-3.5 py-2.5 rounded-xl hover:bg-indigo-50 text-left flex items-center gap-3 transition">
            <span class="w-8 h-8 rounded-lg bg-indigo-100 text-indigo-700 flex items-center justify-center"><i class="fa-solid fa-cloud-arrow-up"></i></span>
            <span><b class="block text-xs text-slate-900">Upload File</b><span class="block text-[10px] text-slate-500">Images, PDF, DOCX, TXT</span></span>
          </button>
          <button type="button" data-fab="folder" class="w-full px-3.5 py-2.5 rounded-xl hover:bg-amber-50 text-left flex items-center gap-3 transition">
            <span class="w-8 h-8 rounded-lg bg-amber-100 text-amber-700 flex items-center justify-center"><i class="fa-solid fa-folder-plus"></i></span>
            <span><b class="block text-xs text-slate-900">Create Folder</b><span class="block text-[10px] text-slate-500">Organize your files</span></span>
          </button>
          <button type="button" data-fab="doc" class="w-full px-3.5 py-2.5 rounded-xl hover:bg-blue-50 text-left flex items-center gap-3 transition">
            <span class="w-8 h-8 rounded-lg bg-blue-100 text-blue-700 flex items-center justify-center"><i class="fa-solid fa-file-pen"></i></span>
            <span><b class="block text-xs text-slate-900">New Document</b><span class="block text-[10px] text-slate-500">Rich-text editor with autosave</span></span>
          </button>
          <button type="button" data-fab="upload-folder" class="w-full px-3.5 py-2.5 rounded-xl hover:bg-emerald-50 text-left flex items-center gap-3 transition">
            <span class="w-8 h-8 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center"><i class="fa-solid fa-folder-open"></i></span>
            <span><b class="block text-xs text-slate-900">Upload Folder</b><span class="block text-[10px] text-slate-500">Import directory tree</span></span>
          </button>
        </div>

        <button type="button" id="drive-fab-btn" aria-label="New item" class="w-14 h-14 rounded-2xl btn-gradient shadow-xl flex items-center justify-center text-2xl transition-transform" style="line-height:1;">
          <i id="drive-fab-icon" class="fa-solid fa-plus" style="display:inline-block; transform-origin:center; transition:transform 0.2s ease;"></i>
        </button>
      `;
      document.body.appendChild(root);

      const fabBtn = document.getElementById('drive-fab-btn');
      const menu = document.getElementById('drive-fab-menu');
      const icon = document.getElementById('drive-fab-icon');

      const toggle = (show) => {
        menu.classList.toggle('hidden', !show);
        icon.style.transform = show ? 'rotate(45deg)' : '';
      };

      fabBtn.onclick = (e) => {
        e.stopPropagation();
        toggle(menu.classList.contains('hidden'));
      };
      document.addEventListener('click', (e) => {
        if (!root.contains(e.target)) toggle(false);
      });

      root.querySelectorAll('[data-fab]').forEach(btn => {
        btn.onclick = () => {
          toggle(false);
          const act = btn.dataset.fab;
          if (act === 'scan') DocumentsWorkspace.openScanner();
          else if (act === 'upload') DocumentsWorkspace.triggerFileUpload();
          else if (act === 'folder') DocumentsWorkspace.openCreateFolderDialog();
          else if (act === 'doc') DocumentsWorkspace.createNewDocument();
          else if (act === 'upload-folder') DocumentsWorkspace.triggerFolderUpload();
        };
      });
    },

    unmount() {
      document.getElementById('drive-fab-root')?.remove();
    }
  };

  // ── Rich Text Document Editor (Google Docs-style) ───────────────────────────

  const RichDocEditor = {
    _saveTimer: null,

    async open(containerEl, docId) {
      FloatingActionMenu.unmount();
      const item = await DriveStorage.getItem(docId);
      if (!item || item.type !== 'doc') {
        containerEl.innerHTML = `
          <div class="max-w-lg mx-auto my-16 p-8 bg-white rounded-3xl border border-slate-200 shadow-lg text-center space-y-4">
            <i class="fa-solid fa-file-circle-xmark text-4xl text-rose-500"></i>
            <h2 class="text-xl font-extrabold text-slate-900">Document Not Found</h2>
            <a href="#documents" class="btn-gradient inline-block px-6 py-2.5 rounded-xl text-xs font-extrabold">Back to My Documents</a>
          </div>
        `;
        return;
      }

      containerEl.innerHTML = `
        <div class="min-h-screen bg-slate-100 flex flex-col">
          <!-- Top Bar -->
          <div class="bg-white border-b border-slate-200 px-3 sm:px-6 py-2.5 flex flex-wrap items-center justify-between gap-2 sticky top-14 z-30 shadow-sm">
            <div class="flex items-center gap-2.5 flex-1 min-w-[180px]">
              <a href="#documents" class="w-8 h-8 rounded-lg hover:bg-slate-100 flex items-center justify-center text-slate-600 transition" title="Back to Drive">
                <i class="fa-solid fa-arrow-left"></i>
              </a>
              <i class="fa-solid fa-file-lines text-blue-600 text-lg"></i>
              <input type="text" id="rde-title" value="${esc(item.name)}" class="text-sm sm:text-base font-extrabold text-slate-900 bg-transparent border border-transparent hover:border-slate-200 focus:border-indigo-500 focus:bg-white rounded-lg px-2 py-1 outline-none flex-1 min-w-0">
              <span id="rde-save-status" class="text-[10px] font-bold text-emerald-600 whitespace-nowrap hidden sm:inline"><i class="fa-solid fa-cloud-check mr-1"></i>Saved</span>
            </div>

            <div class="flex items-center gap-1.5">
              <button type="button" id="rde-export-pdf" class="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold flex items-center gap-1.5 transition">
                <i class="fa-solid fa-file-pdf"></i> Export PDF
              </button>
              <button type="button" id="rde-print" class="px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold flex items-center gap-1.5 transition">
                <i class="fa-solid fa-print"></i> Print
              </button>
            </div>
          </div>

          <!-- Formatting Toolbar -->
          <div class="bg-slate-50 border-b border-slate-200 px-3 sm:px-6 py-1.5 flex items-center gap-1 overflow-x-auto sticky top-[106px] z-20">
            <select id="rde-block-format" class="text-xs font-bold bg-white border border-slate-200 rounded-lg px-2 py-1 mr-1">
              <option value="P">Normal</option>
              <option value="H1">Heading 1</option>
              <option value="H2">Heading 2</option>
              <option value="H3">Heading 3</option>
            </select>
            ${[
              { cmd: 'bold', icon: 'fa-bold', title: 'Bold' },
              { cmd: 'italic', icon: 'fa-italic', title: 'Italic' },
              { cmd: 'underline', icon: 'fa-underline', title: 'Underline' },
              { cmd: 'insertUnorderedList', icon: 'fa-list-ul', title: 'Bullet list' },
              { cmd: 'insertOrderedList', icon: 'fa-list-ol', title: 'Numbered list' },
              { cmd: 'justifyLeft', icon: 'fa-align-left', title: 'Align left' },
              { cmd: 'justifyCenter', icon: 'fa-align-center', title: 'Align center' },
              { cmd: 'justifyRight', icon: 'fa-align-right', title: 'Align right' },
              { cmd: 'undo', icon: 'fa-rotate-left', title: 'Undo' },
              { cmd: 'redo', icon: 'fa-rotate-right', title: 'Redo' }
            ].map(b => `
              <button type="button" data-cmd="${b.cmd}" title="${b.title}" class="w-8 h-8 rounded-lg hover:bg-white hover:shadow-sm text-slate-700 flex items-center justify-center text-xs transition">
                <i class="fa-solid ${b.icon}"></i>
              </button>
            `).join('')}
          </div>

          <!-- Paper Canvas -->
          <div class="flex-1 p-4 sm:p-8 flex justify-center">
            <div id="rde-editor" contenteditable="true" class="bg-white shadow-lg border border-slate-200 rounded-xl w-full max-w-[816px] min-h-[70vh] p-6 sm:p-12 text-slate-900 text-sm leading-relaxed outline-none prose max-w-none">${item.content || '<p></p>'}</div>
          </div>
        </div>
      `;

      const editor = document.getElementById('rde-editor');
      const titleInp = document.getElementById('rde-title');
      const statusEl = document.getElementById('rde-save-status');

      const scheduleSave = () => {
        if (statusEl) statusEl.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-1 text-indigo-500"></i>Saving...';
        clearTimeout(this._saveTimer);
        this._saveTimer = setTimeout(async () => {
          await DriveStorage.updateDocContent(docId, editor.innerHTML, titleInp.value);
          if (statusEl) statusEl.innerHTML = '<i class="fa-solid fa-circle-check mr-1"></i>Saved';
        }, 500);
      };

      editor.addEventListener('input', scheduleSave);
      titleInp.addEventListener('input', scheduleSave);

      containerEl.querySelectorAll('[data-cmd]').forEach(btn => {
        btn.onclick = () => {
          editor.focus();
          document.execCommand(btn.dataset.cmd, false, null);
          scheduleSave();
        };
      });

      document.getElementById('rde-block-format').onchange = (e) => {
        editor.focus();
        document.execCommand('formatBlock', false, e.target.value);
        scheduleSave();
      };

      document.getElementById('rde-print').onclick = () => window.print();
      document.getElementById('rde-export-pdf').onclick = () => {
        const { jsPDF } = window.jspdf || {};
        if (!jsPDF) { notify('jsPDF not available.', 'error'); return; }
        const pdf = new jsPDF({ unit: 'pt', format: 'a4' });
        pdf.setFont('helvetica', 'bold');
        pdf.setFontSize(16);
        pdf.text(titleInp.value || 'Document', 40, 50);
        pdf.setFont('helvetica', 'normal');
        pdf.setFontSize(11);
        const lines = pdf.splitTextToSize(editor.innerText || '', 515);
        pdf.text(lines, 40, 80);
        pdf.save(`${(titleInp.value || 'document').trim()}.pdf`);
        notify('Exported PDF!', 'success');
      };
    }
  };

  // ── In-App File Preview Modal ───────────────────────────────────────────────

  const FilePreviewModal = {
    async open(item) {
      document.getElementById('drive-preview-modal')?.remove();
      const blob = await DriveStorage.getBlob(item.id);
      if (!blob) { notify('Could not load file content.', 'error'); return; }
      const url = URL.createObjectURL(blob);

      const modal = document.createElement('div');
      modal.id = 'drive-preview-modal';
      modal.className = 'fixed inset-0 z-[95] bg-slate-950/80 backdrop-blur-sm flex items-center justify-center p-3 sm:p-6 animate-fade-in';
      const cleanup = () => { URL.revokeObjectURL(url); modal.remove(); };
      modal._cleanup = cleanup;
      modal.onclick = (e) => { if (e.target === modal) cleanup(); };

      let bodyHtml = '';
      if (item.mimeType?.startsWith('image/')) {
        bodyHtml = `<div class="p-4 flex items-center justify-center bg-slate-900 overflow-auto flex-1"><img src="${url}" alt="${esc(item.name)}" class="max-w-full max-h-[75vh] object-contain rounded-lg shadow-xl"></div>`;
      } else if (item.mimeType === 'application/pdf') {
        bodyHtml = `<iframe src="${url}" class="w-full flex-1 bg-white border-0" style="min-height:70vh"></iframe>`;
      } else if (item.mimeType?.startsWith('text/') || item.name?.endsWith('.md') || item.name?.endsWith('.csv')) {
        const text = await blob.text();
        bodyHtml = `<pre class="p-6 text-xs font-mono text-slate-800 bg-white overflow-auto flex-1 whitespace-pre-wrap">${esc(text)}</pre>`;
      } else {
        bodyHtml = `
          <div class="p-12 text-center bg-white flex-1 flex flex-col items-center justify-center gap-3">
            <i class="fa-solid fa-file text-5xl text-slate-300"></i>
            <p class="text-sm font-bold text-slate-700">Preview not available for this file type</p>
            <p class="text-xs text-slate-500">${esc(item.mimeType || 'Unknown format')} &bull; ${formatSize(item.size)}</p>
          </div>`;
      }

      modal.innerHTML = `
        <div class="bg-white rounded-3xl overflow-hidden shadow-2xl w-full max-w-5xl max-h-[92vh] flex flex-col border border-slate-700/40">
          <div class="bg-slate-900 text-white px-5 py-3 flex items-center justify-between gap-3 shrink-0">
            <div class="min-w-0">
              <h3 class="text-sm font-extrabold truncate">${esc(item.name)}</h3>
              <p class="text-[10px] text-slate-400">${formatSize(item.size)} &bull; ${formatDate(item.updatedAt)}</p>
            </div>
            <div class="flex items-center gap-2 shrink-0">
              <a href="${url}" download="${esc(item.name)}" class="px-3 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-xs font-bold flex items-center gap-1.5 transition">
                <i class="fa-solid fa-download"></i> Download
              </a>
              <button type="button" id="dp-close" class="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 flex items-center justify-center transition">
                <i class="fa-solid fa-xmark"></i>
              </button>
            </div>
          </div>
          ${bodyHtml}
        </div>
      `;
      document.body.appendChild(modal);
      document.getElementById('dp-close').onclick = cleanup;
    }
  };

  // ── Global dismissal: Escape closes menus & dialogs ─────────────────────────
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    DocumentsWorkspace._closeAllContextMenus();
    ['drive-rename-modal', 'drive-move-modal', 'drive-create-folder-modal'].forEach(id => {
      document.getElementById(id)?.remove();
    });
    const pv = document.getElementById('drive-preview-modal');
    if (pv) {
      if (typeof pv._cleanup === 'function') pv._cleanup();
      else pv.remove();
    }
  });

  window.DocumentsWorkspace = DocumentsWorkspace;
  window.FloatingActionMenu = FloatingActionMenu;
  window.RichDocEditor = RichDocEditor;
  window.FilePreviewModal = FilePreviewModal;
})();
