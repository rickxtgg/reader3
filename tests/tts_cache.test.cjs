const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../static/js/tts-engine.js'), 'utf8');
const originalVoice = 'engine=edge&voice=A';
const changedVoice = 'engine=edge&voice=B';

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
  const html = readFileSync(path.join(__dirname, '../templates/reader.html'), 'utf8');
  const inputs = { 'tts-preload-max-items': { value: '10' }, 'tts-preload-max-mb': { value: '512' } };
  page.document = { getElementById: id => inputs[id] };
  page.refreshOpenPreloadPanel = () => {};
  page.updateTTSStatus = message => { page.status = message; };
  vm.runInNewContext(html.slice(html.indexOf('async function applyPreloadLimits()'),
    html.indexOf('async function showLocalPreloadStats()')), page);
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

test('discarding a stored preload keeps the same audio in a different book directory', async () => {
  const keys = new Set();
  const indexedDB = { open() {
    const request = { result: { transaction(name, mode) {
      assert.equal(name, 'blobs');
      assert.equal(mode, 'readwrite');
      const tx = { objectStore: () => keys };
      queueMicrotask(() => tx.oncomplete());
      return tx;
    } } };
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  const { page, tts } = cachePage({ indexedDB, crypto: webcrypto });
  const original = await tts.audioCacheKey('a');
  keys.add(original);
  page.BOOK_DIR = 'copy';
  keys.add(await tts.audioCacheKey('a'));
  assert.equal(await tts.discardPreloadByText('a'), true);
  assert.deepEqual([...keys], [original]);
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
  const html = readFileSync(path.join(__dirname, '../templates/reader.html'), 'utf8');
  const panel = { style: {} };
  const pending = [];
  const page = {
    document: { getElementById: () => panel },
    getSelectedPreloadFilter: () => ({}),
    TTS: { listPreloadEntries: () => new Promise(resolve => pending.push(resolve)) },
    renderPreloadDetail: rows => { panel.innerHTML = rows.join(','); },
  };
  page.window = page;
  vm.runInNewContext(html.slice(html.indexOf('let preloadDetailRevision ='),
    html.indexOf('function renderPreloadDetail(')), page);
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

test('filtered memory cleanup distinguishes both book directory and voice engine', async () => {
  const { page, tts } = cachePage();
  const edge = new Blob(['edge']), other = new Blob(['other']);
  const gpt = 'engine=gptsovits';
  await tts.setPreloadBlobByText('a', edge);
  await tts.setPreloadBlobByText('a', other, gpt);
  page.BOOK_DIR = 'copy';
  await tts.setPreloadBlobByText('a', edge);
  await tts.clearIDBPreload({ book: page.BOOK_ID, engine: 'edge' });
  assert.equal(await tts.getPreloadBlobByText('a'), null);
  page.BOOK_DIR = 'library';
  assert.equal(await tts.getPreloadBlobByText('a'), edge);
  await tts.clearIDBPreload({ book: page.BOOK_ID, engine: 'edge' });
  assert.equal(await tts.getPreloadBlobByText('a'), null);
  assert.equal(await tts.getPreloadBlobByText('a', gpt), other);
});

test('filtered cleanup applies only to the scope shown when confirmation opened', async () => {
  const html = readFileSync(path.join(__dirname, '../templates/reader.html'), 'utf8');
  const fields = {
    'tts-preload-filter': { value: 'book_engine', selectedOptions: [{ textContent: '当前书籍+引擎' }] },
    'tts-engine': { value: 'edge' },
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
  vm.runInNewContext(html.slice(html.indexOf('function getSelectedPreloadFilter()'),
    html.indexOf('function refreshOpenPreloadPanel()')), page);
  const pending = page.clearFilteredPreloadCache();
  fields['tts-preload-filter'].value = 'all';
  fields['tts-engine'].value = 'indextts';
  assert.equal(removed, undefined);
  accept(true);
  await pending;
  assert.deepEqual({ ...removed }, { book: 'book', engine: 'edge' });
});

test('clear all confirms before stopping and reports an incomplete server deletion', async () => {
  const html = readFileSync(path.join(__dirname, '../templates/reader.html'), 'utf8');
  const calls = [];
  const page = {
    Dialogs: { confirm: () => false }, ttsStop: async () => calls.push('stop'),
    TTS: { clearIDBPreload: async () => { calls.push('local'); return true; } },
    fetch: async () => { calls.push('server'); return { ok: false }; },
    knownMissingKeys: new Set(['missing']), refreshOpenPreloadPanel() {},
    updateTTSStatus: status => calls.push(status),
  };
  page.window = page;
  vm.runInNewContext(html.slice(html.indexOf('async function clearTTSCache()'),
    html.indexOf('window.clearTTSCache =')), page);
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
