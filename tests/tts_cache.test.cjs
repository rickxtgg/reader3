const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../static/js/tts-engine.js'), 'utf8');
const readerScript = readFileSync(path.join(__dirname, '../static/js/reader.js'), 'utf8');
const originalVoice = 'engine=mimo&mode=preset&voice=Mia';
const changedVoice = 'engine=mimo&mode=preset&voice=Dean';

function cachePage(overrides = {}) {
  const workers = [];
  class Worker {
    constructor() { workers.push(this); }
    postMessage(data) { this.request = data; }
    terminate() { this.closed = true; }
  }
  const page = {
    BOOK_ID: 'book', BOOK_DIR: 'library', getTTSParams: () => originalVoice,
    URLSearchParams, TextEncoder, Worker, ttsParagraphs: [{ text: 'a' }], ...overrides,
  };
  page.window = page;
  vm.runInNewContext(source, page);
  return { page, workers, tts: page.TTS };
}

test('invalid cache limits never purge entries or replace the saved settings', async () => {
  const saved = [];
  const { page, tts } = cachePage({ localStorage: {
    getItem: () => '{"maxItems":-1,"maxTotalMB":0.5}', setItem: (_, v) => saved.push(v),
  } });
  assert.equal(tts.getPreloadLimits().maxItems, 300);
  for (const bad of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(tts.setPreloadLimits({ maxItems: bad, maxTotalMB: 1 }), false);
  }
  const inputs = { 'tts-preload-max-items': { value: '10' }, 'tts-preload-max-mb': { value: '512' } };
  page.document = { getElementById: id => inputs[id] };
  page.refreshOpenPreloadPanel = () => {};
  page.updateTTSStatus = message => { page.status = message; };
  vm.runInNewContext(readerScript.slice(readerScript.indexOf('async function applyPreloadLimits()'),
    readerScript.indexOf('async function showLocalPreloadStats()')), page);
  let runs = 0;
  tts.enforceLimits = async () => { runs++; return false; };
  for (const value of ['-1', '0.75', '', 'NaN']) {
    inputs['tts-preload-max-mb'].value = value;
    await page.applyPreloadLimits();
  }
  assert.equal(runs, 0);
  assert.deepEqual(saved, []);
  inputs['tts-preload-max-mb'].value = '1e3';
  await page.applyPreloadLimits();
  assert.equal(runs, 1);
  assert.equal(JSON.parse(saved[0]).maxTotalMB, 1000);
  assert.match(page.status, /失败/);
});

test('memory cache stays bounded when browser storage is unavailable', async () => {
  const { tts } = cachePage();
  tts.setPreloadLimits({ maxItems: 1, maxTotalMB: 1 });
  await tts.setPreloadBlobByText('first', new Blob(['first']));
  const second = new Blob(['second']);
  await tts.setPreloadBlobByText('second', second);
  assert.equal(await tts.getPreloadBlobByText('first'), null);
  assert.equal(await tts.getPreloadBlobByText('second'), second);
  assert.equal(await tts.enforceLimits(), false);
  tts.setPreloadLimits({ maxItems: 0 });
  await tts.enforceLimits();
  assert.equal(await tts.getPreloadBlobByText('second'), null);
});

test('discarding broken audio evicts only that preload even without IndexedDB', async () => {
  const { page, tts, workers } = cachePage();
  const broken = new Blob(['broken']), healthy = new Blob(['healthy']);
  tts.startPreloadQueue(['a', 'b']);
  for (const [id, text, blob] of [[0, 'a', broken], [1, 'b', healthy]]) {
    await workers[0].onmessage({ data: { type: 'preload_blob', id, text, blob, ttsParams: originalVoice } });
  }
  page.getTTSParams = () => changedVoice;
  await tts.setPreloadBlobByText('a', healthy);
  assert.equal(await tts.discardPreloadByText('a', originalVoice), false);
  assert.equal(tts.getPreloadBlob(0), null);
  assert.equal(tts.getPreloadBlob(1), healthy);
  assert.equal(await tts.getPreloadBlobByText('a', originalVoice), null);
  assert.equal(await tts.getPreloadBlobByText('a'), healthy);
  assert.equal(await tts.getPreloadBlobByText('b', originalVoice), healthy);
});

// Transactional in-memory fixture. Requests queued by callbacks run before commit,
// concurrent transactions see the latest committed snapshot, and abort discards all writes.
function cacheDB(legacy) {
  const stores = {};
  if (legacy) stores.blobs = new Map(legacy.map(row => [row.key, row]));
  const io = { blobReads: 0, blobWrites: 0, scans: 0, visits: 0 };
  function transaction() {
    const work = [];
    let aborted = false;
    function enqueue(action) {
      const req = {};
      work.push(() => { req.result = action(); req.onsuccess?.(); });
      return req;
    }
    function objectStore(name) {
      const table = () => stores[name];
      function read(row) {
        if (name === 'blobs') io.blobReads++;
        return row && { ...row };
      }
      function cursor(orderBy) {
        let rows;
        const req = {};
        function visit() {
          if (!rows) {
            rows = [...table().values()];
            if (orderBy) rows.sort((a, b) => a[orderBy] - b[orderBy]);
          }
          const value = rows.shift();
          if (value) io.visits++;
          req.result = value ? { value: read(value), continue() { work.push(visit); } } : null;
          req.onsuccess();
        }
        work.push(visit);
        return req;
      }
      return {
        put(value, key = value.key) {
          const snapshot = { ...value };
          if (name === 'blobs') io.blobWrites++;
          return enqueue(() => table().set(key, snapshot));
        },
        get: key => enqueue(() => read(table().get(key))),
        delete: key => enqueue(() => table().delete(key)),
        clear: () => enqueue(() => table().clear()),
        getAll: () => enqueue(() => { io.scans++; return [...table().values()].map(read); }),
        openCursor: () => cursor(),
        createIndex: (id, key) => assert.equal(id, key),
        index: id => ({ openCursor: () => cursor(id) }),
      };
    }
    const tx = { objectStore, abort() { aborted = true; } };
    queueMicrotask(() => {
      const snapshot = Object.fromEntries(Object.entries(stores).map(([k, v]) => [k, new Map(v)]));
      for (const action of work) if (!aborted) action();
      if (aborted || indexedDB.abortNext) {
        indexedDB.abortNext = false;
        Object.assign(stores, snapshot);
        tx.onabort();
      } else tx.oncomplete();
    });
    return tx;
  }
  const indexedDB = { stores, io, opens: 0, open(name, version) {
    indexedDB.opens++;
    assert.equal(name, 'ttsPreload');
    assert.equal(version, 2);
    const db = { transaction, objectStoreNames: { contains: key => key in stores } };
    const req = { result: db };
    function upgrade() {
      if (stores.entries) return req.onsuccess();
      req.transaction = transaction();
      req.transaction.oncomplete = () => req.onsuccess();
      db.createObjectStore = key => {
        stores[key] = new Map();
        return req.transaction.objectStore(key);
      };
      req.onupgradeneeded();
    }
    if (indexedDB.blocked) {
      indexedDB.resume = upgrade;
      indexedDB.fail = () => req.onerror();
      queueMicrotask(() => req.onblocked());
    } else queueMicrotask(upgrade);
    return req;
  } };
  return indexedDB;
}

function lanReader(indexedDB = cacheDB()) {
  const { page } = cachePage({
    indexedDB, Reader: { serverTtsConfig: { lan: true } }, ttsIsPlaying: true,
    waitForPlaybackResume: async () => true, playAudioBlob: async () => {},
    getTTSParams: () => originalVoice + '&stream=true',
  });
  vm.runInNewContext(readerScript.slice(readerScript.indexOf('const audioSources ='),
    readerScript.indexOf('function abortAllFetches()')), page);
  return page;
}

test('a complete LAN stream plays again from memory and after reloading without a second synthesis', async () => {
  const indexedDB = cacheDB();
  const page = lanReader(indexedDB);
  const stream = new Blob(['audio'], { type: 'audio/wav' });
  stream._streamPlayed = true;
  let requests = 0;
  page.TTS.fetchAudioViaWorker = async () => { requests++; return stream; };
  assert.equal(await page.fetchAudioForIndex(0), stream);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await page.TTS.getPreloadStats()).count, 1);
  for (const browser of [page, lanReader(indexedDB)]) {
    browser.getTTSParams = () => originalVoice + '&stream=false';
    browser.TTS.fetchAudioViaWorker = page.TTS.fetchAudioViaWorker;
    const clip = await browser.fetchAudioForIndex(0);
    assert.equal(requests, 1);
    assert.ok(!clip._streamPlayed);
    assert.equal(clip.type, 'audio/wav');
    assert.equal(await clip.text(), 'audio');
  }
});

test('LAN caches decoded MiMo clips only and respects disabled browser storage', async () => {
  const page = lanReader();
  const audio = new Blob(['voice']);
  page.TTS.fetchAudioViaWorker = async () => audio;
  page.getTTSParams = () => originalVoice;
  const clip = await page.fetchAudioForIndex(0);
  const cached = () => page.TTS.getPreloadBlobByText('a');
  assert.equal(await cached(), null);
  page.playAudioBlob = async () => { throw new Error('bad data'); };
  await assert.rejects(page.playBufferedAudio(clip, 0), /TTS_DECODE_ERROR/);
  assert.equal(await cached(), null);
  page.playAudioBlob = async () => {};
  await page.playBufferedAudio(clip, 0);
  assert.equal(await cached(), audio);
  await page.TTS.discardPreloadByText('a');
  page.TTS.setPreloadLimits({ maxItems: 0 });
  await page.playBufferedAudio(await page.fetchAudioForIndex(0), 0);
  assert.equal((await page.TTS.getPreloadStats()).count, 0);
});

test('discarding a stored preload keeps the same audio in a different book directory', async () => {
  const indexedDB = cacheDB();
  const { page, tts } = cachePage({ indexedDB, crypto: webcrypto });
  await tts.setPreloadBlobByText('a', new Blob(['original']));
  page.BOOK_DIR = 'copy';
  await tts.setPreloadBlobByText('a', new Blob(['copy']));
  assert.equal(await tts.discardPreloadByText('a'), true);
  tts.clearPreloadCache();
  assert.equal(await tts.getPreloadBlobByText('a'), null);
  page.BOOK_DIR = 'library';
  assert.equal(await (await tts.getPreloadBlobByText('a')).text(), 'original');
  assert.equal((await tts.getPreloadStats()).count, 1);
});

test('v1 entries are migrated once without rewriting audio and remain manageable by directory', async () => {
  const key = await cachePage().tts.audioCacheKey('hi');
  const indexedDB = cacheDB([
    { key, book: 'book', directory: 'library', engine: 'mimo', blob: new Blob(['voice']), updatedAt: 42 },
    { key: 'old', book: 'book', engine: 'edge', blob: new Blob(['past']) },
  ]);
  const { tts } = cachePage({ indexedDB });
  assert.deepEqual({ ...await tts.getPreloadStats() }, { count: 2, totalBytes: 9, totalMB: 0 });
  assert.equal(indexedDB.io.blobReads, 2);
  assert.equal(indexedDB.io.blobWrites, 0);
  assert.equal((await tts.getPreloadStats({ book: 'book' })).count, 1);
  assert.equal((await tts.listPreloadEntries({ engine: 'mimo' }))[0].key, key);
  assert.equal((await tts.listPreloadEntries({ engine: 'edge' }))[0].key, 'old');
  const other = cachePage({ indexedDB }).tts;
  assert.equal((await other.getPreloadStats()).totalBytes, 9);
  assert.equal(indexedDB.io.blobReads, 2);
  assert.equal(await (await other.getPreloadBlobByText('hi')).text(), 'voice');
  assert.equal(indexedDB.io.blobReads, 3);
  assert.equal(indexedDB.io.blobWrites, 0);
  assert.ok(indexedDB.stores.entries.get(key).updatedAt > 42);
  assert.equal(await tts.clearIDBPreload({ book: 'book' }), true);
  assert.equal((await other.getPreloadStats()).totalBytes, 4);
  assert.deepEqual([...indexedDB.stores.blobs.keys()], ['old']);
  assert.equal(indexedDB.io.blobReads, 3);
});

test('a blocked upgrade falls back to memory, shares a single open and recovers once unblocked', async () => {
  const indexedDB = cacheDB([]);
  indexedDB.blocked = true;
  const { tts } = cachePage({ indexedDB });
  await assert.rejects(tts.getPreloadStats(), /旧版阅读页/);
  await assert.rejects(tts.listPreloadEntries(), /旧版阅读页/);
  await tts.setPreloadBlobByText('a', new Blob(['in memory']));
  assert.equal(await (await tts.getPreloadBlobByText('a')).text(), 'in memory');
  for (let i = 0; i < 10; i++) assert.equal(await tts.getPreloadBlobByText('missing'), null);
  assert.equal(indexedDB.opens, 1);
  indexedDB.resume();
  await new Promise(setImmediate);
  await tts.setPreloadBlobByText('b', new Blob(['persisted']));
  tts.clearPreloadCache();
  assert.equal((await tts.getPreloadStats()).count, 1);
  assert.equal(await (await tts.getPreloadBlobByText('b')).text(), 'persisted');
  assert.equal(indexedDB.opens, 1);
});

test('a blocked upgrade that eventually fails allows a fresh open', async () => {
  const indexedDB = cacheDB();
  indexedDB.blocked = true;
  const { tts } = cachePage({ indexedDB });
  await assert.rejects(tts.getPreloadStats());
  indexedDB.blocked = false;
  indexedDB.fail();
  assert.equal((await tts.getPreloadStats()).count, 0);
  assert.equal(indexedDB.opens, 2);
});

test('normal writes and aggregate statistics do not scan audio or metadata', async () => {
  const indexedDB = cacheDB();
  const { tts } = cachePage({ indexedDB });
  for (let i = 0; i < 300; i++) await tts.setPreloadBlobByText('p' + i, new Blob(['ab']));
  await tts.setPreloadBlobByText('p0', new Blob(['updated']));
  assert.equal((await tts.getPreloadStats()).totalBytes, 605);
  assert.deepEqual(indexedDB.io, { blobReads: 0, blobWrites: 301, scans: 0, visits: 0 });
  await tts.setPreloadBlobByText('next', new Blob(['x']));
  assert.equal((await tts.getPreloadStats()).count, 300);
  assert.equal(indexedDB.io.visits, 1);
  const rows = await tts.listPreloadEntries();
  assert.equal(rows.length, 300);
  assert.equal('blob' in rows[0], false);
  assert.equal(indexedDB.io.blobReads, 0);
  assert.equal(indexedDB.io.scans, 1);
});

test('byte limit evicts only enough oldest metadata entries, oversize audio leaves smaller clips intact', async () => {
  let time = 0;
  const indexedDB = cacheDB();
  const { tts } = cachePage({ indexedDB, Date: { now: () => ++time } });
  tts.setPreloadLimits({ maxItems: 10, maxTotalMB: 1 });
  for (const text of ['a', 'b', 'c']) await tts.setPreloadBlobByText(text, new Blob([new Uint8Array(300000)]));
  tts.clearPreloadCache();
  assert.equal((await tts.getPreloadBlobByText('a')).size, 300000);
  await tts.setPreloadBlobByText('d', new Blob([new Uint8Array(600000)]));
  await tts.setPreloadBlobByText('huge', new Blob([new Uint8Array(2000000)]));
  assert.equal(indexedDB.io.visits, 2);
  assert.equal((await tts.getPreloadStats()).totalBytes, 900000);
  assert.equal(await tts.getPreloadBlobByText('b'), null);
  assert.equal(await tts.getPreloadBlobByText('c'), null);
  assert.equal(await tts.getPreloadBlobByText('huge'), null);
  assert.equal((await tts.getPreloadBlobByText('a')).size, 300000);
  tts.setPreloadLimits({ maxItems: 0 });
  assert.equal(await tts.enforceLimits(), true);
  await tts.setPreloadBlobByText('e', new Blob(['disabled']));
  assert.equal((await tts.getPreloadStats()).count, 0);
  assert.equal(indexedDB.stores.blobs.size, 0);
  assert.equal(await tts.getPreloadBlobByText('d'), null);
});

test('concurrent changes and failed transactions keep usage consistent with persisted clips', async () => {
  const indexedDB = cacheDB();
  const { tts } = cachePage({ indexedDB });
  const other = cachePage({ indexedDB }).tts;
  await Promise.all([tts.getPreloadStats(), other.getPreloadStats()]);
  await Promise.all([
    tts.setPreloadBlobByText('a', new Blob(['abc'])),
    other.setPreloadBlobByText('b', new Blob(['de'])),
  ]);
  assert.equal((await tts.getPreloadStats()).totalBytes, 5);
  indexedDB.abortNext = true;
  await tts.setPreloadBlobByText('a', new Blob(['replacement']));
  assert.equal(await (await tts.getPreloadBlobByText('a')).text(), 'replacement');
  assert.equal(await (await other.getPreloadBlobByText('a')).text(), 'abc');
  assert.equal((await other.getPreloadStats()).totalBytes, 5);
  assert.equal(await other.clearIDBPreload(), true);
  assert.equal((await tts.getPreloadStats()).count, 0);
  assert.equal(indexedDB.stores.entries.size, 0);
  assert.equal(indexedDB.stores.blobs.size, 0);
});

test('a zero limit clears preloads in bulk and stops the next chapter queue', async () => {
  const indexedDB = cacheDB();
  const { tts, workers } = cachePage({ indexedDB });
  await tts.setPreloadBlobByText('a', new Blob(['hello']));
  tts.startPreloadQueue(['a']);
  tts.setPreloadLimits({ maxTotalMB: 0 });
  assert.equal(await tts.enforceLimits(), true);
  assert.equal(workers[0].closed, true);
  tts.startPreloadQueue(['b']);
  assert.equal(workers.length, 1);
  assert.equal(indexedDB.io.visits, 0);
  assert.equal(await tts.getPreloadBlobByText('a'), null);
  assert.equal((await tts.getPreloadStats()).count, 0);
  assert.equal(indexedDB.stores.blobs.size, 0);
});

test('disabling preloads in one tab stops other tabs from refilling the shared store', async () => {
  const indexedDB = cacheDB();
  const store = new Map();
  const localStorage = { getItem: k => store.get(k), setItem: (k, v) => store.set(k, v) };
  const events = {};
  const first = cachePage({ indexedDB, localStorage });
  const other = cachePage({ indexedDB, localStorage, addEventListener: (k, fn) => { events[k] = fn; } });
  const key = 'TTS_PRELOAD_LIMITS';
  await other.tts.setPreloadBlobByText('a', new Blob(['early']));
  other.tts.startPreloadQueue(['b']);
  localStorage.setItem(key, '{"maxItems":-1,"maxTotalMB":0}');
  events.storage?.({ key });
  assert.equal(other.tts.getPreloadLimits().maxItems, 300);
  first.tts.setPreloadLimits({ maxItems: 0 });
  await first.tts.enforceLimits();
  events.storage?.({ key });
  await other.tts.setPreloadBlobByText('b', new Blob(['late']));
  assert.equal((await first.tts.getPreloadStats()).count, 0);
  assert.equal(other.workers[0].closed, true);
  first.tts.setPreloadLimits({ maxItems: 10 });
  events.storage?.({ key });
  assert.equal(other.tts.getPreloadLimits().maxItems, 10);
  assert.equal(await other.tts.getPreloadBlobByText('a'), null);
});

test('a transient IndexedDB open error does not disable caching for the whole page', async () => {
  let calls = 0;
  const { tts } = cachePage({ indexedDB: { open() { calls++; throw new Error('busy'); } } });
  await tts.clearIDBPreload();
  await tts.clearIDBPreload();
  assert.equal(calls, 2);
});

test('an unreadable database cannot be reported as zero cached entries', async () => {
  const { tts } = cachePage();
  await assert.rejects(tts.getPreloadStats());
  await assert.rejects(tts.listPreloadEntries());
});

test('a slow previous filter cannot replace the visible list of deletable items', async () => {
  const panel = { style: {} };
  const pending = [];
  const page = {
    document: { getElementById: () => panel },
    getSelectedPreloadFilter: () => ({}),
    TTS: { listPreloadEntries: () => new Promise(resolve => pending.push(resolve)) },
    renderPreloadDetail: rows => { panel.innerHTML = rows.join(','); },
  };
  page.window = page;
  vm.runInNewContext(readerScript.slice(readerScript.indexOf('let preloadDetailRevision ='),
    readerScript.indexOf('function renderPreloadDetail(')), page);
  const first = page.openPreloadDetailPanel();
  const second = page.openPreloadDetailPanel();
  pending[1](['new']);
  await second;
  pending[0](['old']);
  await first;
  assert.equal(panel.innerHTML, 'new');
});

test('stopping frees pending audio requests even when the worker is silent', async () => {
  const { tts, workers } = cachePage();
  const request = tts.fetchAudioViaWorker(0);
  tts.abortFetchWorker();
  assert.equal(workers[0].closed, true);
  await assert.rejects(request, /ABORTED/);
  const retry = tts.fetchAudioViaWorker(0);
  workers[1].onmessage({ data: { type: 'blob', index: 0, blob: new Blob(['new']) } });
  assert.equal(await (await retry).text(), 'new');
});

test('a broken worker is replaced and its late response cannot complete the retry', async () => {
  const { tts, workers } = cachePage();
  const first = tts.fetchAudioViaWorker(0);
  const late = workers[0].onmessage;
  workers[0].onerror();
  await assert.rejects(first, /WORKER_ERROR/);
  const second = tts.fetchAudioViaWorker(0);
  late({ data: { type: 'blob', index: 0, blob: new Blob(['old']) } });
  workers[1].onmessage({ data: { type: 'blob', index: 0, blob: new Blob(['new']) } });
  assert.equal(await (await second).text(), 'new');
});

test('clearing preloads ignores both late worker messages and in-flight key calculation', async () => {
  const { tts, workers } = cachePage();
  tts.startPreloadQueue(['a']);
  const late = workers[0].onmessage;
  const saving = tts.setPreloadBlobByText('a', new Blob(['old']));
  await tts.clearIDBPreload();
  await saving;
  await late({ data: { type: 'preload_blob', id: 0, text: 'a', ttsParams: originalVoice, blob: new Blob(['late']) } });
  assert.equal(tts.getPreloadBlob(0), null);
  assert.equal(await tts.getPreloadBlobByText('a'), null);
});

test('a result queued before changing chapters cannot populate the next chapter', async () => {
  const { tts, workers } = cachePage({ indexedDB: cacheDB() });
  const result = text => ({ data: {
    type: 'preload_blob', id: 0, text, ttsParams: originalVoice, blob: new Blob([text]),
  } });
  tts.startPreloadQueue(['old']);
  const queued = workers[0].onmessage;
  tts.startPreloadQueue(['new']);
  await queued(result('old'));
  assert.equal(tts.getPreloadBlob(0), null);
  assert.equal((await tts.getPreloadStats()).count, 0);
  await workers.at(-1).onmessage(result('new'));
  assert.equal(await tts.getPreloadBlob(0).text(), 'new');
});

test('scoped cleanup or a new queue during key calculation leaves no stale audio by paragraph id', async () => {
  for (const replace of [true, false]) {
    const indexedDB = cacheDB();
    const { tts, workers } = cachePage({ indexedDB });
    tts.startPreloadQueue(['a']);
    const saving = workers[0].onmessage({ data: {
      type: 'preload_blob', id: 0, text: 'a', ttsParams: originalVoice, blob: new Blob(['obsolete']),
    } });
    if (replace) tts.startPreloadQueue(['b']);
    else await tts.clearIDBPreload({ book: 'book' });
    await saving;
    assert.equal(tts.getPreloadBlob(0), null);
    assert.equal(await tts.getPreloadBlobByText('a'), null);
    assert.equal((await tts.getPreloadStats()).count, 0);
  }
});

test('filtered memory cleanup distinguishes both book directory and voice engine', async () => {
  const { page, tts } = cachePage();
  const mimo = new Blob(['mimo']), other = new Blob(['other']);
  const gpt = 'engine=gptsovits';
  await tts.setPreloadBlobByText('a', mimo);
  await tts.setPreloadBlobByText('a', other, gpt);
  page.BOOK_DIR = 'copy';
  await tts.setPreloadBlobByText('a', mimo);
  await tts.clearIDBPreload({ book: page.BOOK_ID, engine: 'mimo' });
  assert.equal(await tts.getPreloadBlobByText('a'), null);
  page.BOOK_DIR = 'library';
  assert.equal(await tts.getPreloadBlobByText('a'), mimo);
  await tts.clearIDBPreload({ book: page.BOOK_ID, engine: 'mimo' });
  assert.equal(await tts.getPreloadBlobByText('a'), null);
  assert.equal(await tts.getPreloadBlobByText('a', gpt), other);
});

test('filtered cleanup applies only to the scope shown when confirmation opened', async () => {
  const fields = {
    'tts-preload-filter': { value: 'book_engine', selectedOptions: [{ textContent: '当前书籍+引擎' }] },
    'tts-engine': { value: 'mimo' },
  };
  let accept, removed;
  const page = {
    BOOK_ID: 'book', document: { getElementById: id => fields[id] },
    Dialogs: { confirm: ({ message }) => {
      assert.match(message, /当前书籍\+引擎/);
      return new Promise(resolve => { accept = resolve; });
    }},
    TTS: { clearIDBPreload: async filter => { removed = filter; return true; } },
    refreshOpenPreloadPanel() {}, updateTTSStatus() {},
  };
  page.window = page;
  vm.runInNewContext(readerScript.slice(readerScript.indexOf('function getSelectedPreloadFilter()'),
    readerScript.indexOf('function refreshOpenPreloadPanel()')), page);
  const pending = page.clearFilteredPreloadCache();
  fields['tts-preload-filter'].value = 'all';
  fields['tts-engine'].value = 'indextts';
  assert.equal(removed, undefined);
  accept(true);
  await pending;
  assert.deepEqual({ ...removed }, { book: 'book', engine: 'mimo' });
});

test('clear all confirms before stopping and reports an incomplete server deletion', async () => {
  const calls = [];
  const page = {
    Dialogs: { confirm: () => false }, ttsStop: async () => calls.push('stop'),
    TTS: { clearIDBPreload: async () => { calls.push('local'); return true; } },
    fetch: async () => { calls.push('server'); return { ok: false }; },
    knownMissingKeys: new Set(['missing']), refreshOpenPreloadPanel() {},
    updateTTSStatus: status => calls.push(status),
  };
  page.window = page;
  vm.runInNewContext(readerScript.slice(readerScript.indexOf('async function clearTTSCache()'),
    readerScript.indexOf('window.clearTTSCache =')), page);
  await page.clearTTSCache();
  assert.deepEqual(calls, []);
  page.Dialogs.confirm = () => true;
  await page.clearTTSCache();
  assert.deepEqual(calls, ['stop', 'local', 'server', '服务端缓存清除失败']);
  assert.equal(page.knownMissingKeys.size, 0);
});

for (const secure of [true, false]) {
  test('audio cache identity and worker settings, secure context = ' + secure, async () => {
    let worker;
    let params = originalVoice;
    class Worker {
      constructor() { worker = this; }
      postMessage(message) { this.request = message; }
    }
    const page = {
      BOOK_ID: '同名书', BOOK_DIR: 'shelf-a', getTTSParams: () => params,
      crypto: secure ? webcrypto : undefined, URLSearchParams, TextEncoder, Worker,
    };
    page.window = page;
    vm.runInNewContext(source, page);
    const cache = page.TTS;
    const prefix = '同'.repeat(100);
    const paragraph = prefix + '甲';
    const key = await cache.audioCacheKey(paragraph);
    assert.match(key, /^audio-v2:/);
    assert.notEqual(key, await cache.audioCacheKey(prefix + '乙'));
    const longPrefix = '这是长中文段落。'.repeat(20000);
    const longKey = await cache.audioCacheKey(longPrefix + '甲');
    assert.equal(longKey.length, key.length);
    assert.ok(longKey.length <= 80);
    assert.notEqual(longKey, await cache.audioCacheKey(longPrefix + '乙'));
    assert.notEqual(key, await cache.audioCacheKey(paragraph, changedVoice));
    assert.notEqual(key, await cache.audioCacheKey(paragraph, originalVoice + '&style=warm'));
    const streamKey = (voice, stream) => cache.audioCacheKey(paragraph, voice + '&stream=' + stream);
    assert.equal(await streamKey(originalVoice, true), await streamKey(originalVoice, false));
    assert.notEqual(await streamKey(originalVoice, true), await streamKey(changedVoice, false));
    assert.notEqual(await streamKey('engine=gptsovits', true), await streamKey('engine=gptsovits', false));
    assert.notEqual(key, await cache.audioCacheKey(paragraph, 'engine=edge&voice=Mia'));
    const clone = 'engine=mimo&mode=clone&sample=';
    assert.notEqual(await cache.audioCacheKey(paragraph, clone + 'a'.repeat(64)),
      await cache.audioCacheKey(paragraph, clone + 'b'.repeat(64)));
    page.BOOK_DIR = 'shelf-b';
    assert.notEqual(key, await cache.audioCacheKey(paragraph));
    page.BOOK_DIR = 'shelf-a';

    cache.startPreloadQueue([paragraph]);
    assert.equal(worker.request.ttsParams, originalVoice);
    params = changedVoice;
    const recording = new Blob(['voice A']);
    await worker.onmessage({ data: {
      type: 'preload_blob', id: 0, text: paragraph,
      ttsParams: worker.request.ttsParams, blob: recording,
    } });
    assert.equal(await cache.getPreloadBlobByText(paragraph), null);
    params = originalVoice;
    assert.equal(await cache.getPreloadBlobByText(paragraph), recording);
  });
}
