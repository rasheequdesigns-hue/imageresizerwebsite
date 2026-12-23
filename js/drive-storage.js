/**
 * StudioSuite 50 — DriveStorage (IndexedDB Persistence Layer)
 * Stores folders, uploaded files, scanned PDFs/images, and rich-text documents
 * locally in the browser with generous quota (no 5MB localStorage limit).
 */
(function () {
  'use strict';

  const DB_NAME = 'studiosuite_drive_db';
  const DB_VERSION = 1;
  const STORE_ITEMS = 'items';
  const STORE_BLOBS = 'blobs';

  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_ITEMS)) {
          const store = db.createObjectStore(STORE_ITEMS, { keyPath: 'id' });
          store.createIndex('parentId', 'parentId', { unique: false });
          store.createIndex('type', 'type', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error || new Error('IndexedDB failed to open'));
    });
    return dbPromise;
  }

  function makeId(prefix) {
    return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  }

  function txDone(tx) {
    return new Promise((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
    });
  }

  function reqPromise(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  const DriveStorage = {
    makeId,

    async getAllItems() {
      const db = await openDB();
      const tx = db.transaction(STORE_ITEMS, 'readonly');
      return await reqPromise(tx.objectStore(STORE_ITEMS).getAll());
    },

    async getChildren(parentId = null) {
      const all = await this.getAllItems();
      const target = parentId || null;
      return all
        .filter(item => (item.parentId || null) === target)
        .sort((a, b) => {
          if (a.type === 'folder' && b.type !== 'folder') return -1;
          if (a.type !== 'folder' && b.type === 'folder') return 1;
          return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
        });
    },

    async getItem(id) {
      const db = await openDB();
      const tx = db.transaction(STORE_ITEMS, 'readonly');
      return await reqPromise(tx.objectStore(STORE_ITEMS).get(id));
    },

    async getBlob(id) {
      const db = await openDB();
      const tx = db.transaction(STORE_BLOBS, 'readonly');
      const row = await reqPromise(tx.objectStore(STORE_BLOBS).get(id));
      return row ? row.blob : null;
    },

    async putItem(item, blob = null) {
      const db = await openDB();
      const stores = blob ? [STORE_ITEMS, STORE_BLOBS] : [STORE_ITEMS];
      const tx = db.transaction(stores, 'readwrite');
      const now = Date.now();
      const record = {
        ...item,
        id: item.id || makeId(item.type === 'folder' ? 'fld' : 'file'),
        parentId: item.parentId || null,
        createdAt: item.createdAt || now,
        updatedAt: now
      };
      tx.objectStore(STORE_ITEMS).put(record);
      if (blob) {
        tx.objectStore(STORE_BLOBS).put({ id: record.id, blob });
      }
      await txDone(tx);
      return record;
    },

    async createFolder(name, parentId = null) {
      const cleanName = (name || 'Untitled Folder').trim() || 'Untitled Folder';
      return await this.putItem({
        type: 'folder',
        name: cleanName,
        parentId: parentId || null,
        mimeType: 'application/x-folder',
        size: 0
      });
    },

    async createDoc(name, parentId = null, html = '<p></p>') {
      const cleanName = (name || 'Untitled Document').trim() || 'Untitled Document';
      return await this.putItem({
        type: 'doc',
        name: cleanName,
        parentId: parentId || null,
        mimeType: 'text/html',
        content: html,
        size: new Blob([html]).size
      });
    },

    async saveFileBlob({ name, blob, mimeType, parentId = null, thumbnail = null, isScan = false, pageCount = null }) {
      const finalMime = mimeType || blob.type || 'application/octet-stream';
      const itemType = finalMime === 'application/pdf' ? 'pdf' : (finalMime.startsWith('image/') ? 'image' : 'file');
      return await this.putItem({
        type: itemType,
        name: name || 'Untitled File',
        parentId: parentId || null,
        mimeType: finalMime,
        size: blob.size || 0,
        thumbnail: thumbnail || null,
        isScan: !!isScan,
        pageCount: pageCount || null
      }, blob);
    },

    async renameItem(id, newName) {
      const item = await this.getItem(id);
      if (!item) return null;
      item.name = (newName || item.name).trim() || item.name;
      return await this.putItem(item);
    },

    async moveItem(id, targetParentId) {
      const item = await this.getItem(id);
      if (!item) return null;
      if (id === targetParentId) return item;
      // Prevent moving a folder into its own descendant
      if (item.type === 'folder' && targetParentId) {
        const path = await this.getBreadcrumbPath(targetParentId);
        if (path.some(f => f.id === id)) {
          throw new Error('Cannot move a folder inside itself.');
        }
      }
      item.parentId = targetParentId || null;
      return await this.putItem(item);
    },

    async updateDocContent(id, html, newName = null) {
      const item = await this.getItem(id);
      if (!item) return null;
      item.content = html;
      item.size = new Blob([html || '']).size;
      if (newName !== null && newName.trim()) {
        item.name = newName.trim();
      }
      return await this.putItem(item);
    },

    async deleteItem(id) {
      const all = await this.getAllItems();
      const idsToDelete = new Set([id]);
      let added = true;
      while (added) {
        added = false;
        for (const item of all) {
          if (item.parentId && idsToDelete.has(item.parentId) && !idsToDelete.has(item.id)) {
            idsToDelete.add(item.id);
            added = true;
          }
        }
      }
      const db = await openDB();
      const tx = db.transaction([STORE_ITEMS, STORE_BLOBS], 'readwrite');
      const itemStore = tx.objectStore(STORE_ITEMS);
      const blobStore = tx.objectStore(STORE_BLOBS);
      idsToDelete.forEach(delId => {
        itemStore.delete(delId);
        blobStore.delete(delId);
      });
      await txDone(tx);
      return idsToDelete.size;
    },

    async getBreadcrumbPath(folderId) {
      if (!folderId) return [];
      const all = await this.getAllItems();
      const byId = new Map(all.map(x => [x.id, x]));
      const path = [];
      let cur = byId.get(folderId);
      const seen = new Set();
      while (cur && !seen.has(cur.id)) {
        seen.add(cur.id);
        path.unshift(cur);
        cur = cur.parentId ? byId.get(cur.parentId) : null;
      }
      return path;
    },

    async getAllFolders() {
      const all = await this.getAllItems();
      return all.filter(x => x.type === 'folder').sort((a, b) => a.name.localeCompare(b.name));
    },

    async searchItems(query) {
      const q = (query || '').trim().toLowerCase();
      if (!q) return [];
      const all = await this.getAllItems();
      return all
        .filter(item => (item.name || '').toLowerCase().includes(q))
        .sort((a, b) => {
          if (a.type === 'folder' && b.type !== 'folder') return -1;
          if (a.type !== 'folder' && b.type === 'folder') return 1;
          return (b.updatedAt || 0) - (a.updatedAt || 0);
        });
    }
  };

  window.DriveStorage = DriveStorage;
})();
