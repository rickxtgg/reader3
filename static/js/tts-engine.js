(() => {
  let fetchWorker = null;
  let preloadWorker = null;
  const pending = new Map(); // index -> {resolve, reject}
  const preloadCache = new Map(); // id -> Blob
  const preloadCacheByTextKey = new Map();
  let idbPromise = null;
  let preloadRevision = 0;

  function currentParams() {
    return window.getTTSParams();
  }

  async function audioCacheKey(text, params = currentParams()) {
    const data = JSON.stringify([window.BOOK_ID || '', window.BOOK_DIR || '', text, params]);
    const bytes = new TextEncoder().encode(data);
    if (!window.crypto?.subtle) {
      // 普通 HTTP 环境用 FNV-1a 64 位摘要，长段落也生成定长查询键。
      let hash = 0xcbf29ce484222325n;
      for (const byte of bytes) {
        hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
      }
      return 'audio-v2:fnv1a64-' + hash.toString(16).padStart(16, '0');
    }
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    return 'audio-v2:' + Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
  }

  function openIDB() {
    if (idbPromise) return idbPromise;
    idbPromise = new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open('ttsPreload', 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains('blobs')) db.createObjectStore('blobs', { keyPath: 'key' });
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onclose = () => { idbPromise = null; };
          db.onversionchange = () => { db.close(); idbPromise = null; };
          resolve(db);
        };
        req.onerror = () => reject(req.error);
      } catch (e) { reject(e); }
    }).catch(error => {
      idbPromise = null;
      throw error;
    });
    return idbPromise;
  }

  function matchesFilter(row, filter) {
    if (filter?.engine && row.engine !== filter.engine) return false;
    if (!filter?.book) return true;
    // 旧记录不含目录，不能安全地归到当前书籍；仍可在“全部”中管理。
    return row.book === filter.book && row.directory === (window.BOOK_DIR || '');
  }

  async function writeStore(operation, revision) {
    try {
      const db = await openIDB();
      if (revision !== undefined && revision !== preloadRevision) return false;
      return await new Promise(resolve => {
        const tx = db.transaction('blobs', 'readwrite');
        tx.oncomplete = () => resolve(true);
        tx.onabort = () => resolve(false);
        operation(tx.objectStore('blobs'));
      });
    } catch { return false; }
  }

  async function idbGet(key) {
    // 在同一事务中读取并更新时间，避免清理后又把旧记录写回。
    let blob = null;
    await writeStore(store => {
      const req = store.get(key);
      req.onsuccess = () => {
        if (!req.result) return;
        blob = req.result.blob;
        store.put({ ...req.result, updatedAt: Date.now() });
      };
    });
    return blob;
  }

  async function idbGetAll(filter = null) {
    const db = await openIDB();
    const rows = await new Promise((resolve, reject) => {
      const tx = db.transaction('blobs', 'readonly');
      const req = tx.objectStore('blobs').getAll();
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error || new Error('读取本地缓存失败'));
    });
    return rows.filter(row => matchesFilter(row, filter));
  }

  function removeFromMemory(key) {
    const row = preloadCacheByTextKey.get(key);
    if (!row) return;
    preloadCacheByTextKey.delete(key);
    for (const [id, blob] of preloadCache) {
      if (blob === row.blob) preloadCache.delete(id);
    }
  }

  async function deletePreloadEntry(key) {
    // 即使 IndexedDB 不可用，也不能让下一次重试再次命中已损坏的音频。
    removeFromMemory(key);
    return writeStore(store => store.delete(key));
  }

  async function discardPreloadByText(text, params = currentParams()) {
    try {
      return deletePreloadEntry(await audioCacheKey(text, params));
    } catch { return false; }
  }

  async function clearIDBPreload(filter = null) {
    stopPreloadQueue();
    if (!filter?.book && !filter?.engine) {
      clearPreloadCache();
      return writeStore(store => store.clear());
    }
    preloadRevision++;
    for (const [key, row] of preloadCacheByTextKey) {
      if (matchesFilter(row, filter)) removeFromMemory(key);
    }
    return writeStore(store => {
      const request = store.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        if (matchesFilter(cursor.value, filter)) cursor.delete();
        cursor.continue();
      };
    });
  }

  async function listPreloadEntries(filter = null) {
    const rows = await idbGetAll(filter);
    return rows.sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ key, book, engine, blob, updatedAt }) => ({ key, book, engine, size: blob?.size || 0, updatedAt }));
  }

  function ensureFetchWorker() {
    if (fetchWorker) return fetchWorker;
    const worker = new Worker('/static/workers/tts_fetch.worker.js');
    fetchWorker = worker;
    worker.onmessage = (e) => {
      if (worker !== fetchWorker) return;
      const msg = e.data || {};
      if (msg.type === 'f32Chunk') {
        if (msg.preload) return;
        try {
          const buffer = msg.buffer;
          const arr = new Float32Array(buffer);
          if (typeof window.enqueueFloatChunk === 'function') {
            window.enqueueFloatChunk(arr, msg.sampleRate, msg.index);
          }
        } catch {}
        return;
      }
      if (msg.type === 'blob') {
        const entry = pending.get(msg.index);
        if (entry) {
          try {
            msg.blob._streamPlayed = !!msg.streamed;
          } catch {}
          pending.delete(msg.index);
          entry.resolve(msg.blob);
        }
        return;
      }
      if (msg.type === 'error') {
        const entry = pending.get(msg.index);
        if (entry) {
          pending.delete(msg.index);
          entry.reject(new Error(msg.error || 'ERROR'));
        }
        return;
      }
    };
    worker.onerror = () => {
      if (worker === fetchWorker) abortFetchWorker('WORKER_ERROR');
    };
    return worker;
  }

  function ensurePreloadWorker() {
    if (preloadWorker) return preloadWorker;
    const worker = new Worker('/static/workers/tts_preload.worker.js');
    preloadWorker = worker;
    worker.onmessage = async (e) => {
      if (worker !== preloadWorker) return;
      const msg = e.data || {};
      if (msg.type === 'preload_blob') {
        try { preloadCache.set(msg.id, msg.blob); } catch {}
        try {
          if (msg.text && typeof msg.ttsParams === 'string') {
            await setPreloadBlobByText(msg.text, msg.blob, msg.ttsParams);
          }
        } catch {}
        if (worker === preloadWorker && typeof window.onTTSPreloadBlob === 'function') window.onTTSPreloadBlob(msg.id, msg.blob);
        return;
      }
    };
    worker.onerror = () => {
      if (worker === preloadWorker) stopPreloadQueue();
    };
    return preloadWorker;
  }

  async function fetchAudioViaWorker(index, options = {}) {
    const para = (window.ttsParagraphs || [])[index];
    const text = options.text || (para ? para.text : null);
    if (!text) return null;

    const worker = ensureFetchWorker();
    const params = options.ttsParams ?? currentParams();

    return new Promise((resolve, reject) => {
      pending.set(index, { resolve, reject });
      worker.postMessage({ type: 'fetch', index, text, ttsParams: params, preload: !!options.preload });
    });
  }

  function abortFetchWorker(reason = 'ABORTED') {
    if (fetchWorker) {
      fetchWorker.onmessage = fetchWorker.onerror = null;
      fetchWorker.terminate?.();
      fetchWorker = null;
    }
    for (const entry of pending.values()) entry.reject(new Error(reason));
    pending.clear();
  }

  function startPreloadQueue(texts) {
    const worker = ensurePreloadWorker();
    const params = currentParams();
    const tasks = (texts || []).map((t, i) => ({ id: i, text: t }));
    preloadCache.clear();
    try { worker.postMessage({ type: 'start', tasks, ttsParams: params }); } catch {}
  }

  function stopPreloadQueue() {
    if (preloadWorker) {
      try { preloadWorker.postMessage({ type: 'stop' }); } catch {}
      preloadWorker.terminate?.();
      preloadWorker = null;
    }
  }

  function setPreloadBlob(id, blob) { try { preloadCache.set(id, blob); } catch {} }
  function getPreloadBlob(id) { try { return preloadCache.get(id) || null; } catch { return null; } }
  function clearPreloadCache() {
    preloadRevision++;
    preloadCache.clear();
    preloadCacheByTextKey.clear();
  }

  async function setPreloadBlobByText(text, blob, params = currentParams()) {
    try {
      const revision = preloadRevision;
      const book = window.BOOK_ID || '';
      const directory = window.BOOK_DIR || '';
      const engine = new URLSearchParams(params).get('engine') || 'edge';
      const key = await audioCacheKey(text, params);
      if (revision !== preloadRevision) return;
      const record = { key, blob, updatedAt: Date.now(), book, directory, engine };
      removeFromMemory(key);
      preloadCacheByTextKey.set(key, record);
      trimMemory();
      if (await writeStore(store => store.put(record), revision)) await trimStore();
    } catch {}
  }

  async function getPreloadBlobByText(text, params = currentParams()) {
    try {
      const revision = preloadRevision;
      const key = await audioCacheKey(text, params);
      if (revision !== preloadRevision) return null;
      const blob = preloadCacheByTextKey.get(key)?.blob || await idbGet(key);
      return revision === preloadRevision ? blob : null;
    } catch { return null; }
  }

  let preloadLimits = { maxItems: 300, maxTotalMB: 512 };
  function validLimit(value) {
    return Number.isSafeInteger(value) && value >= 0;
  }

  try {
    const saved = localStorage.getItem('TTS_PRELOAD_LIMITS');
    if (saved) {
      const obj = JSON.parse(saved);
      if (obj && validLimit(obj.maxItems) && validLimit(obj.maxTotalMB)) preloadLimits = obj;
    }
  } catch {}

  function setPreloadLimits({ maxItems = preloadLimits.maxItems, maxTotalMB = preloadLimits.maxTotalMB } = {}) {
    if (!validLimit(maxItems) || !validLimit(maxTotalMB)) return false;
    preloadLimits = { maxItems, maxTotalMB };
    try {
      localStorage.setItem('TTS_PRELOAD_LIMITS', JSON.stringify(preloadLimits));
      return true;
    } catch { return null; } // 本页仍可使用，刷新后无法保留
  }

  function getPreloadLimits() { return { ...preloadLimits }; }

  function excessEntries(rows) {
    const { maxItems, maxTotalMB } = preloadLimits;
    const maxBytes = maxTotalMB * 1024 * 1024;
    let bytes = rows.reduce((sum, row) => sum + (row.blob?.size || 0), 0);
    if (rows.length <= maxItems && bytes <= maxBytes) return [];
    rows.sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0));
    let removed = 0;
    while (rows.length - removed > maxItems || bytes > maxBytes) {
      bytes -= rows[removed++].blob?.size || 0;
    }
    return rows.slice(0, removed);
  }

  function trimMemory() {
    for (const row of excessEntries([...preloadCacheByTextKey.values()])) removeFromMemory(row.key);
  }

  async function trimStore() {
    // 读列表和淘汰在一个事务中完成，避免并发写入后按旧快照删除新记录。
    let removed = [];
    const ok = await writeStore(store => {
      const req = store.getAll();
      req.onsuccess = () => {
        removed = excessEntries(req.result);
        for (const row of removed) store.delete(row.key);
      };
    });
    if (ok) {
      for (const row of removed) {
        if (preloadCacheByTextKey.get(row.key)?.updatedAt <= row.updatedAt) removeFromMemory(row.key);
      }
    }
    return ok;
  }

  async function enforceLimits() {
    trimMemory();
    return trimStore();
  }

  async function getPreloadStats(filter = null) {
    const all = await idbGetAll(filter);
    const totalBytes = all.reduce((sum, row) => sum + (row.blob?.size || 0), 0);
    return { count: all.length, totalBytes, totalMB: +(totalBytes / 1024 / 1024).toFixed(2) };
  }

  window.TTS = {
    audioCacheKey,
    fetchAudioViaWorker,
    abortFetchWorker,
    startPreloadQueue,
    stopPreloadQueue,
    setPreloadBlob,
    getPreloadBlob,
    clearPreloadCache,
    setPreloadBlobByText,
    getPreloadBlobByText,
    discardPreloadByText,
    setPreloadLimits,
    getPreloadLimits,
    enforceLimits,
    getPreloadStats,
    listPreloadEntries,
    deletePreloadEntry,
    clearIDBPreload,
  };
})();
