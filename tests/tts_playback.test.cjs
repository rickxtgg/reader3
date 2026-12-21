const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = readFileSync(path.join(__dirname, '../templates/reader.html'), 'utf8');
function section(start, end) {
  const first = html.indexOf(start);
  const last = html.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  return html.slice(first, last);
}

function reader() {
  const timers = new Map();
  let timerId = 0;
  const page = {
    console: { log() {}, error() {} },
    document: {
      getElementById: () => ({ style: {}, value: 'edge' }),
      querySelectorAll: () => [],
    },
    location: { search: '' },
    TTS: { clearPreloadCache() {}, stopPreloadQueue() {} },
    URLSearchParams, AbortController,
    CHAPTER_INDEX: 0, TOTAL_CHAPTERS: 2, gptWeightChangePending: false,
    shouldSkipCurrentChapter: () => false,
    bookReadUrl: i => '/read/book/' + i,
    progressQuery: () => 'book_id=book',
    highlightParagraph() {}, updateTTSProgress() {}, updateTTSStatus() {},
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    runTimers() {
      for (const fn of [...timers.values()]) fn();
      timers.clear();
    },
  };
  page.window = page;
  vm.createContext(page);
  vm.runInContext([
    section('let ttsParagraphs = [];', 'window.ttsPlay ='),
    section('function canResume(', '// === TTS 设置管理 ==='),
    section('const TTS_MAX_RETRY =', 'async function persistPreloadCount'),
    section('let globalAudioContext = null;', '// 流式接收并实时播放'),
    section('const knownMissingKeys =', '// Blob 转 Base64'),
    section('let playbackController =', '// 检测当前章节是否需要跳过'),
    section('// === 主控制函数 ===', '// 为了向后兼容'),
    'window.ttsParagraphs = ttsParagraphs = [{text: "one"}, {text: "two"}, {text: "three"}];',
  ].join('\n'), page);
  vm.runInContext(readFileSync(path.join(__dirname, '../static/js/ui.js'), 'utf8'), page);
  page.evaluate = code => vm.runInContext(code, page);
  return page;
}

test('model errors and partially played streams stop the queue without replaying or skipping ahead', async () => {
  for (const code of ['GPTSOVITS_MODEL_ERROR', 'GPTSOVITS_REFERENCE_ERROR', 'TTS_STREAM_INTERRUPTED']) {
    const page = reader();
    const requests = [], errors = [];
    page.fetchAudioForIndex = async index => {
      requests.push(index);
      throw new Error(code + ':test');
    };
    page.handleTTSError = (e, index) => errors.push([e.message, index]);
    await page.ttsPlay(true, 1);
    await new Promise(resolve => setImmediate(resolve));
    page.runTimers();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.evaluate('ttsIsPlaying'), false);
    assert.equal(page.evaluate('ttsStopping'), null);
    assert.deepEqual(requests, [1]);
    assert.deepEqual(errors, [[code + ':test', 1]]);
    assert.equal(page.location.href, undefined);
  }
});

test('a disconnected speech service gets a bounded retry on one paragraph and cannot skip a book', async () => {
  const page = reader();
  const requests = [], errors = [];
  page.fetchAudioForIndex = async index => {
    requests.push(index);
    throw new Error('GPTSOVITS_CONNECT_ERROR:offline');
  };
  page.handleTTSError = (e, index) => errors.push(index);
  await page.ttsPlay(true, 0);
  for (let i = 0; i < 12; i++) {
    await new Promise(resolve => setImmediate(resolve));
    page.runTimers();
  }
  assert.deepEqual(requests, [0, 0, 0, 0]);
  assert.deepEqual(errors, [0]);
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  assert.equal(page.location.href, undefined);
});

test('playback waits for weight selection and reuses complete streaming cache entries', async () => {
  const page = reader();
  page.document.getElementById = () => ({ value: 'gptsovits', checked: true, style: {} });
  page.gptWeightChangePending = true;
  await page.ttsPlay(true, 0);
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  page.gptWeightChangePending = false;
  page.evaluate('ttsIsPlaying = true');
  const audio = new Blob(['test']);
  page.getTTSParams = () => 'engine=gptsovits&streaming_mode=true&media_type=wav';
  page.TTS.audioCacheKey = async text => text;
  page.getCachedAudio = async key => key === 'one' && audio;
  assert.equal(await page.fetchAudioForIndex(0), audio);
  await page.ttsStop();
});

test('paired playback unlocks audio in the tap handler, including when changing paragraphs', async () => {
  const page = reader();
  page.Reader = { serverTtsConfig: { lan: true } };
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  const calls = [];
  page.webkitAudioContext = class {
    state = 'suspended';
    async resume() { calls.push('resume'); this.state = 'running'; }
    async close() { calls.push('close'); }
  };
  const first = page.ttsPlay(true, 0);
  assert.deepEqual(calls, ['resume']);
  await first;
  const jump = page.ttsPlay(true, 1);
  assert.deepEqual(calls, ['resume', 'close', 'resume']);
  await jump;
  assert.equal(page.evaluate('globalAudioContext.state'), 'running');
  await page.ttsStop();
});

test('paired playback checks local preloads and synthesizes without using the desktop cache', async () => {
  const page = reader();
  page.Reader = { serverTtsConfig: { lan: true } };
  page.evaluate('ttsIsPlaying = true');
  const audio = new Blob(['test']);
  page.getTTSParams = () => 'engine=edge';
  page.TTS.getPreloadBlobByText = async text => text === 'one' && audio;
  page.TTS.fetchAudioViaWorker = async index => {
    assert.equal(index, 1);
    return audio;
  };
  assert.equal(await page.fetchAudioForIndex(0), audio);
  assert.equal(await page.fetchAudioForIndex(1), audio);
  await page.ttsStop();
});

test('stop cancels a manual jump that is still closing the paused audio context', async () => {
  const page = reader();
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  await page.ttsPlay(true, 0);
  await page.ttsPause();
  let closed;
  page.context = { close: () => new Promise(resolve => { closed = resolve; }) };
  page.evaluate('globalAudioContext = context');
  page.selectedParagraphIndex = 2;
  const jump = page.UI.startHere();
  const stop = page.ttsStop();
  closed();
  await Promise.all([jump, stop]);
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  assert.equal(page.evaluate('ttsFetchQueue.length'), 0);
});

test('manual paragraph selection and resume override chapter skipping while regular play still skips', async () => {
  const page = reader();
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  page.shouldSkipCurrentChapter = () => true;
  page.selectedParagraphIndex = 1;
  page.UI.selectNextParagraph();
  await page.UI.startHere();
  assert.equal(page.evaluate('ttsCurrentIndex'), 2);
  await page.ttsPause();
  await page.ttsPlay();
  page.runTimers();
  assert.equal(page.evaluate('ttsIsPaused'), false);
  assert.equal(page.location.href, undefined);
  await page.ttsStop();
  await page.ttsPlay();
  page.runTimers();
  assert.equal(page.location.href, '/read/book/1');
});

test('the playback cursor, highlight and progress agree even when all paragraphs are buffered', async () => {
  const page = reader();
  const saved = [], highlighted = [], updated = [];
  page.saveProgressToServer = (_, idx) => saved.push(idx);
  page.highlightParagraph = idx => highlighted.push(idx);
  page.updateTTSProgress = () => updated.push(page.evaluate('ttsCurrentIndex'));
  page.evaluate(`
    ttsIsPlaying = true;
    globalAudioContext = { state: 'running', currentTime: 0 };
    scheduledSegments = [0,1,2].map(index => ({ index, startAt: index * 10 }));
    globalNextPlayTime = 30;
    ttsReadyQueue = [0,1,2].map(() => ({ _streamPlayed: true }));
  `);
  const monitor = page.startSegmentMonitor();
  const playback = page.startPlaybackWorker();
  assert.equal(page.evaluate('ttsCurrentIndex'), 0);
  page.evaluate('globalAudioContext.currentTime = 12');
  page.runTimers();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.evaluate('ttsCurrentIndex'), 1);
  assert.deepEqual(saved, [0, 1]);
  assert.deepEqual(highlighted, saved);
  assert.deepEqual(updated, saved);
  page.evaluate('ttsIsPlaying = false');
  page.runTimers();
  await Promise.all([monitor, playback]);
});

test('late progress save never changes a newer paragraph selection', async () => {
  const page = reader();
  let saved;
  page.Reader = { chapterIndex: 0 };
  page.saveProgressToServer = () => new Promise(resolve => { saved = resolve; });
  for (const para of page.ttsParagraphs) {
    para.node = { classList: { add() {} }, scrollIntoView() {} };
  }
  page.selectedParagraphIndex = 2;
  const saving = page.UI.saveProgressHere();
  page.UI.selectPrevParagraph();
  saved(true);
  await saving;
  assert.equal(page.selectedParagraphIndex, 1);
});

test('audio arriving after stop never creates an orphan audio context', async () => {
  const page = reader();
  let loaded;
  page.AudioContext = class { async decodeAudioData() { return {}; } };
  page.blob = { arrayBuffer: () => new Promise(resolve => { loaded = resolve; }) };
  page.evaluate('ttsIsPlaying = true; ttsPlaybackWorkerPromise = playAudioBlob(blob, 0)');
  const stopping = page.ttsStop();
  loaded(new ArrayBuffer(2));
  await stopping;
  assert.equal(page.evaluate('globalAudioContext'), null);
});

test('stop wins over an outstanding progress lookup and delayed navigation', async () => {
  const page = reader();
  let resolve;
  page.fetch = () => new Promise(done => { resolve = done; });
  const playing = page.ttsPlay();
  await page.ttsStop();
  resolve({ ok: false });
  await playing;
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  await page.ttsStop(true);
  await page.ttsStop();
  page.runTimers();
  assert.equal(page.location.href, undefined);
});

test('stop also cancels navigation requested by the resume button', async () => {
  const page = reader();
  let complete;
  page.fetch = () => new Promise(resolve => { complete = resolve; });
  const restoring = page.resumeFromLastProgress();
  await page.ttsStop();
  complete({ ok: true, json: async () => ({ chapter_index: 1, paragraph_index: 0 }) });
  await restoring;
  assert.equal(page.location.href, undefined);
});

test('zero lookahead queues only the current paragraph and recovers from a failed paragraph', async () => {
  const page = reader();
  page.evaluate('TTS_PRELOAD_COUNT = 0; enqueueMoreFetches()');
  assert.deepEqual([...page.evaluate('ttsFetchQueue')], [0]);
  page.evaluate('ttsIsPlaying = true; ttsFetchQueue = []; ttsReadyQueue[0] = "ERROR"');
  const playing = page.startPlaybackWorker();
  assert.deepEqual([...page.evaluate('ttsFetchQueue')], [1]);
  page.evaluate('ttsIsPlaying = false');
  page.runTimers();
  await playing;
});

test('resume from the last paragraph can preload the following chapter', async () => {
  const page = reader();
  let preloads = 0;
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  page.preloadNextChapter = () => { preloads++; };
  await page.ttsPlay(true, 2);
  assert.deepEqual([...page.evaluate('ttsFetchQueue')], [2]);
  page.evaluate('ttsFetchQueue.shift(); checkStartNextChapterPreload()');
  assert.equal(preloads, 1);
});

test('stopping cancels an outstanding next chapter preload', async () => {
  const page = reader();
  let signal;
  page.fetch = (_, options) => new Promise((resolve, reject) => {
    signal = options?.signal;
    signal?.addEventListener('abort', () => reject(signal.reason));
  });
  page.evaluate('ttsIsPlaying = true');
  const preload = page.preloadNextChapter();
  await page.ttsStop();
  assert.equal(signal?.aborted, true);
  await preload;
});

test('pause while speech is still loading keeps the session paused until resume', async () => {
  const page = reader();
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  await page.ttsPlay(true, 0);
  await page.ttsPause();
  assert.equal(page.evaluate('ttsIsPaused'), true);
  await page.ttsPlay();
  assert.equal(page.evaluate('ttsIsPaused'), false);
  assert.equal(page.evaluate('ttsIsPlaying'), true);
});

test('in-flight paragraphs are never added back to the fetch queue', () => {
  const page = reader();
  page.evaluate('enqueueMoreFetches(); ttsFetchQueue.shift(); ttsFetchQueue.shift(); ttsNextPlayIndex = 1; enqueueMoreFetches()');
  assert.deepEqual([...page.evaluate('ttsFetchQueue')], [2]);
});

test('stop also cancels a partially received audio cache response', async () => {
  const page = reader();
  let signal;
  page.fetch = async (_, options) => ({
    ok: true, status: 200,
    blob() {
      signal = options.signal;
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    },
  });
  page.evaluate('ttsIsPlaying = true');
  const pending = page.getCachedAudio('recording');
  await new Promise(resolve => setImmediate(resolve));
  await page.ttsStop();
  assert.equal(signal.aborted, true);
  assert.equal(await pending, null);
});
