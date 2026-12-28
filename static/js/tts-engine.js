(() => {
  let fetchWorker = null;
  let preloadWorker = null;
  let preloadBatch = 0;
  const pending = new Map(); // index -> {resolve, reject}
  const preloadCache = new Map(); // id -> Blob
  const preloadCacheByTextKey = new Map();
  let memoryBytes = 0;
  let idbPromise = null;
  let preloadRevision = 0;

  function currentParams() {
    return window.getTTSParams();
  }

  async function audioCacheKey(text, params = currentParams()) {
    // MiMo 两种传输方式在收齐后都是可重播的 WAV。沿用非流式缓存的键。
    if (params.startsWith('engine=mimo&')) params = params.replace(/&stream=true(?=&|$)/, '&stream=false');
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

  function metadata({ key, book, directory, engine, blob, updatedAt }) {
    return { key, book, directory, engine, size: blob?.size || 0, updatedAt: updatedAt || 0 };
  }

  function openIDB() {
    if (idbPromise) return idbPromise;
    let blocked = false;
    idbPromise = new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open('ttsPreload', 2);
        // 旧标签页可能长时间占用数据库。先让朗读回退到内存，共用这一次升级请求。
        req.onblocked = () => {
          blocked = true;
          reject(new Error('请关闭旧版阅读页以完成本地缓存升级'));
        };
        req.onupgradeneeded = () => {
          const db = req.result;
          const existing = db.objectStoreNames.contains('blobs');
          const entries = db.createObjectStore('entries', { keyPath: 'key' });
          entries.createIndex('updatedAt', 'updatedAt');
          const usage = db.createObjectStore('usage');
          const total = { count: 0, totalBytes: 0 };
          if (!existing) {
            db.createObjectStore('blobs', { keyPath: 'key' });
            usage.put(total, 'all');
            return;
          }
          // 升级时只遍历一次旧记录，旧音频不复制、不改写。升级失败会整体回滚。
          const request = req.transaction.objectStore('blobs').openCursor();
          request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) { usage.put(total, 'all'); return; }
            const row = metadata(cursor.value);
            entries.put(row);
            total.count++;
            total.totalBytes += row.size;
            cursor.continue();
          };
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onclose = () => { idbPromise = null; };
          db.onversionchange = () => { db.close(); idbPromise = null; };
          if (blocked) idbPromise = Promise.resolve(db);
          else resolve(db);
        };
        req.onerror = () => {
          if (blocked) idbPromise = null;
          reject(req.error);
        };
      } catch (e) { reject(e); }
    }).catch(error => {
      if (!blocked) idbPromise = null;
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

  async function transaction(mode, operation, revision) {
    const db = await openIDB();
    if (revision !== undefined && revision !== preloadRevision) throw new Error('预加载已取消');
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['blobs', 'entries', 'usage'], mode);
      let request;
      tx.oncomplete = () => resolve(request?.result);
      tx.onabort = () => reject(tx.error || new Error('读取本地缓存失败'));
      try {
        request = operation(tx.objectStore('blobs'), tx.objectStore('entries'), tx.objectStore('usage'));
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  }

  // 容量统计与写入、淘汰在同一事务中更新。并发标签页也只会读到上次已提交的总量。
  async function writeStore(operation, revision) {
    try {
      await transaction('readwrite', (blobs, entries, usage) => {
        const req = usage.get('all');
        req.onsuccess = () => {
          const total = req.result;
          function remove(row) {
            blobs.delete(row.key);
            entries.delete(row.key);
            total.count--;
            total.totalBytes -= row.size;
          }
          operation({ blobs, entries, total, remove, finish: () => usage.put(total, 'all') });
        };
      }, revision);
      return true;
    } catch { return false; }
  }

  async function idbGet(key) {
    // 命中时只更新元数据，避免为刷新访问时间重写整个 Blob。
    const row = await transaction('readwrite', (blobs, entries) => {
      const req = entries.get(key);
      req.onsuccess = () => {
        if (req.result) entries.put({ ...req.result, updatedAt: Date.now() });
      };
      return blobs.get(key);
    });
    return row?.blob || null;
  }

  async function listMetadata(filter) {
    const rows = await transaction('readonly', (_, entries) => entries.getAll());
    return rows.filter(row => matchesFilter(row, filter));
  }

  function removeFromMemory(key) {
    const row = preloadCacheByTextKey.get(key);
    if (!row) return;
    preloadCacheByTextKey.delete(key);
    memoryBytes -= row.blob.size;
    for (const [id, blob] of preloadCache) {
      if (blob === row.blob) preloadCache.delete(id);
    }
  }

  async function deletePreloadEntry(key) {
    // 即使 IndexedDB 不可用，也不能让下一次重试再次命中已损坏的音频。
    removeFromMemory(key);
    return writeStore(({ entries, remove, finish }) => {
      const req = entries.get(key);
      req.onsuccess = () => {
        if (!req.result) return;
        remove(req.result);
        finish();
      };
    });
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
      return writeStore(({ blobs, entries, total, finish }) => {
        blobs.clear();
        entries.clear();
        total.count = total.totalBytes = 0;
        finish();
      });
    }
    preloadRevision++;
    for (const [key, row] of preloadCacheByTextKey) {
      if (matchesFilter(row, filter)) removeFromMemory(key);
    }
    return writeStore(({ entries, remove, finish }) => {
      const request = entries.openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) { finish(); return; }
        if (matchesFilter(cursor.value, filter)) remove(cursor.value);
        cursor.continue();
      };
    });
  }

  async function listPreloadEntries(filter = null) {
    const rows = await listMetadata(filter);
    return rows.sort((a, b) => b.updatedAt - a.updatedAt)
      .map(({ key, book, engine, size, updatedAt }) => ({ key, book, engine, size, updatedAt }));
  }

  function ensureFetchWorker() {
    if (fetchWorker) return fetchWorker;
    const worker = new Worker('/static/workers/tts_fetch.worker.js?v=mimo1');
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
    const worker = new Worker('/static/workers/tts_preload.worker.js?v=mimo1');
    preloadWorker = worker;
    worker.onmessage = async (e) => {
      if (worker !== preloadWorker) return;
      const msg = e.data || {};
      if (msg.type === 'preload_blob') {
        const batch = preloadBatch;
        if (msg.text && typeof msg.ttsParams === 'string') {
          await setPreloadBlobByText(msg.text, msg.blob, msg.ttsParams, { batch, id: msg.id });
        } else setPreloadBlob(msg.id, msg.blob);
        if (batch === preloadBatch && typeof window.onTTSPreloadBlob === 'function') window.onTTSPreloadBlob(msg.id, msg.blob);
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
    if (cacheDisabled()) return;
    // 已投递的旧消息可能在新队列启动后才送达，按 Worker 实例隔离两章。
    stopPreloadQueue();
    const worker = ensurePreloadWorker();
    const params = currentParams();
    const tasks = (texts || []).map((t, i) => ({ id: i, text: t }));
    preloadCache.clear();
    try { worker.postMessage({ type: 'start', tasks, ttsParams: params }); } catch {}
  }

  function stopPreloadQueue() {
    preloadBatch++;
    if (preloadWorker) {
      try { preloadWorker.postMessage({ type: 'stop' }); } catch {}
      preloadWorker.terminate?.();
      preloadWorker = null;
    }
  }

  function setPreloadBlob(id, blob) {
    if (canStore(blob)) preloadCache.set(id, blob);
  }
  function getPreloadBlob(id) { try { return preloadCache.get(id) || null; } catch { return null; } }
  function clearPreloadCache() {
    preloadRevision++;
    preloadCache.clear();
    preloadCacheByTextKey.clear();
    memoryBytes = 0;
  }

  async function setPreloadBlobByText(text, blob, params = currentParams(), task) {
    try {
      if (!canStore(blob)) return;
      const revision = preloadRevision;
      const book = window.BOOK_ID || '';
      const directory = window.BOOK_DIR || '';
      const engine = new URLSearchParams(params).get('engine') || 'mimo';
      const key = await audioCacheKey(text, params);
      // 计算键期间可能已按书清理或切换到新队列。两种内存索引一起更新，避免留下孤立音频。
      if (revision !== preloadRevision || (task && task.batch !== preloadBatch) || !canStore(blob)) return;
      const record = { key, blob, updatedAt: Date.now(), book, directory, engine };
      removeFromMemory(key);
      preloadCacheByTextKey.set(key, record);
      if (task) preloadCache.set(task.id, blob);
      memoryBytes += blob.size;
      trimMemory();
      await trimStore(record, revision);
    } catch {}
  }

  async function getPreloadBlobByText(text, params = currentParams()) {
    if (cacheDisabled()) return null;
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

  const limitKey = 'TTS_PRELOAD_LIMITS';
  function readPreloadLimits() {
    try {
      const obj = JSON.parse(localStorage.getItem(limitKey));
      if (!obj || !validLimit(obj.maxItems) || !validLimit(obj.maxTotalMB)) return false;
      preloadLimits = { maxItems: obj.maxItems, maxTotalMB: obj.maxTotalMB };
      return true;
    } catch { return false; }
  }
  readPreloadLimits();

  // IndexedDB 由同源标签页共享。发起修改的页面负责清理磁盘，其余页面同步限制和内存。
  function syncPreloadLimits() {
    if (!readPreloadLimits()) return;
    if (cacheDisabled()) {
      stopPreloadQueue();
      clearPreloadCache();
    } else trimMemory();
    window.updatePreloadLimitsUI?.();
  }
  window.addEventListener?.('storage', event => {
    if (event.key === limitKey) syncPreloadLimits();
  });
  window.addEventListener?.('pageshow', event => {
    if (event.persisted) syncPreloadLimits();
  });

  function setPreloadLimits({ maxItems = preloadLimits.maxItems, maxTotalMB = preloadLimits.maxTotalMB } = {}) {
    if (!validLimit(maxItems) || !validLimit(maxTotalMB)) return false;
    preloadLimits = { maxItems, maxTotalMB };
    try {
      localStorage.setItem(limitKey, JSON.stringify(preloadLimits));
      return true;
    } catch { return null; } // 本页仍可使用，刷新后无法保留
  }

  function getPreloadLimits() { return { ...preloadLimits }; }

  function cacheDisabled() {
    return !preloadLimits.maxItems || !preloadLimits.maxTotalMB;
  }

  function overLimit(count, bytes) {
    return count > preloadLimits.maxItems || bytes > preloadLimits.maxTotalMB * 1024 * 1024;
  }

  function canStore(blob) {
    // 单条音频已超限时直接跳过，不挤掉其余仍可用的记录。
    return blob?.size > 0 && !overLimit(1, blob.size);
  }

  function trimMemory() {
    // 写入同一键时先删再插，Map 的首键就是最早写入的记录。
    while (overLimit(preloadCacheByTextKey.size, memoryBytes)) {
      removeFromMemory(preloadCacheByTextKey.keys().next().value);
    }
  }

  async function trimStore(record, revision) {
    const removed = [];
    const ok = await writeStore(({ blobs, entries, total, remove, finish }) => {
      function trim() {
        if (!overLimit(total.count, total.totalBytes)) { finish(); return; }
        // 只在超限时访问索引，从最久未使用的记录开始，达到上限即停止。
        const request = entries.index('updatedAt').openCursor();
        request.onsuccess = () => {
          const cursor = request.result;
          if (!cursor) { finish(); return; }
          const row = cursor.value;
          remove(row);
          removed.push(row);
          if (overLimit(total.count, total.totalBytes)) cursor.continue();
          else finish();
        };
      }
      if (!record || !canStore(record.blob)) { trim(); return; }
      const req = entries.get(record.key);
      req.onsuccess = () => {
        const row = metadata(record);
        if (!req.result) total.count++;
        total.totalBytes += row.size - (req.result?.size || 0);
        blobs.put({ key: row.key, blob: record.blob });
        entries.put(row);
        trim();
      };
    }, revision);
    if (ok) {
      for (const row of removed) {
        if (preloadCacheByTextKey.get(row.key)?.updatedAt <= row.updatedAt) removeFromMemory(row.key);
      }
    }
    return ok;
  }

  async function enforceLimits() {
    if (cacheDisabled()) return clearIDBPreload();
    trimMemory();
    return trimStore();
  }

  async function getPreloadStats(filter = null) {
    let count, totalBytes;
    if (filter?.book || filter?.engine) {
      const rows = await listMetadata(filter);
      count = rows.length;
      totalBytes = rows.reduce((sum, row) => sum + row.size, 0);
    } else {
      ({ count, totalBytes } = await transaction('readonly', (_, __, usage) => usage.get('all')));
    }
    return { count, totalBytes, totalMB: +(totalBytes / 1024 / 1024).toFixed(2) };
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
