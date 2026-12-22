const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const readerScript = readFileSync(path.join(__dirname, '../static/js/reader.js'), 'utf8');
function section(start, end) {
  const first = readerScript.indexOf(start);
  const last = readerScript.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  return readerScript.slice(first, last);
}

function reader() {
  const timers = new Map();
  const elements = new Map();
  let timerId = 0;
  const page = {
    console: { log() {}, error() {} },
    document: {
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, {
          style: {}, value: 'edge', setAttribute() {},
          classList: { add() {}, contains() { return true; } },
        });
        return elements.get(id);
      },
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
    section('let progressSaveErrorShown =', '// === TTS 设置管理 ==='),
    section('const TTS_MAX_RETRY =', 'async function persistPreloadCount'),
    section('let globalAudioContext = null;', '// 流式接收并实时播放'),
    section('const knownMissingKeys =', '// Blob 转 Base64'),
    section('let playbackController =', '// 检测当前章节是否需要跳过'),
    section('// === 主控制函数 ===', '// 为了向后兼容'),
    section('async function checkAutoPlay()', "document.addEventListener('DOMContentLoaded'"),
    'window.ttsParagraphs = ttsParagraphs = [{text: "one"}, {text: "two"}, {text: "three"}];',
  ].join('\n'), page);
  vm.runInContext(readFileSync(path.join(__dirname, '../static/js/ui.js'), 'utf8'), page);
  page.evaluate = code => vm.runInContext(code, page);
  return page;
}

test('an oversized audio clip stays a known miss until the server actually stores it', async () => {
  const page = reader();
  page.evaluate(section('async function cacheAudio(', '// PCM 转 WAV'));
  page.evaluate('ttsIsPlaying = true; playbackController = new AbortController()');
  page.blobToBase64 = async () => 'data';
  let reads = 0, oversized = true;
  page.fetch = async (_, options) => {
    if (options.method === 'POST') return { ok: true, json: async () => oversized
      ? { success: true, cached: false, size: 0 } : { success: true, size: 4 } };
    reads++;
    return { ok: true, status: 204 };
  };
  await page.getCachedAudio('key');
  await page.cacheAudio(0, {}, 'key');
  await page.getCachedAudio('key');
  assert.equal(reads, 1);
  oversized = false;
  await page.cacheAudio(0, {}, 'key');
  await page.getCachedAudio('key');
  assert.equal(reads, 2);
});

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

async function advance(page, turns = 16) {
  for (let n = 0; n < turns; n++) {
    await new Promise(resolve => setImmediate(resolve));
    page.runTimers();
  }
  await new Promise(resolve => setImmediate(resolve));
}

test('persistent network failures cannot silently finish a chapter, and retry targets the failed paragraph', async () => {
  const page = reader();
  const calls = [], failed = [];
  page.fetchAudioForIndex = async index => {
    calls.push(index);
    throw new TypeError('Failed to fetch');
  };
  page.handleTTSError = (_, index) => failed.push(index);
  await page.ttsPlay(true, 1);
  await advance(page);
  assert.deepEqual(calls, [1, 1, 1, 1]);
  assert.deepEqual(failed, [1]);
  assert.equal(page.location.href, undefined);
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  await page.retrySpeech();
  assert.deepEqual([...page.evaluate('ttsFetchQueue')], [1, 2]);
  assert.equal(page.document.getElementById('tts-recovery').hidden, true);
  await page.ttsStop();
});

test('a pairing error makes one request and offers inline pairing without losing the paragraph', async () => {
  const page = reader();
  page.Reader = { serverTtsConfig: { lan: true } };
  page.AudioContext = class { state = 'running'; async close() {} };
  const calls = [];
  page.fetchAudioForIndex = async index => {
    calls.push(index);
    throw new Error('LAN_PAIRING_EXPIRED:配对已过期');
  };
  page.handleTTSError = () => {};
  await page.ttsPlay(true, 1);
  await advance(page);
  assert.deepEqual(calls, [1]);
  assert.equal(page.location.href, undefined);
  assert.equal(page.document.getElementById('tts-skip').hidden, true);
  const requests = [];
  page.Dialogs = { prompt: async () => '001234' };
  page.fetch = async (url, opts) => {
    requests.push([url, opts.method, opts.body.get('code')]);
    return { ok: true, redirected: requests.length === 2 };
  };
  page.showMessage = () => {};
  await page.retrySpeech();
  assert.equal(page.evaluate('playbackFailure.expired'), true);
  await page.retrySpeech();
  assert.deepEqual(requests, [['/pair', 'POST', '001234'], ['/pair', 'POST', '001234']]);
  assert.equal(page.evaluate('playbackFailure.expired'), false);
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  await page.ttsPlay();
  assert.equal(page.evaluate('ttsCurrentIndex'), 1);
  await page.ttsStop();
});

test('a failed lookahead cannot interrupt the paragraph already playing', async () => {
  const page = reader();
  const failed = [];
  page.handleTTSError = (_, idx) => failed.push(idx);
  page.evaluate(`
    ttsIsPlaying = true;
    globalAudioContext = { state: 'running', currentTime: 0, close() {} };
    globalNextPlayTime = 4;
    ttsNextPlayIndex = 1;
    ttsReadyQueue[1] = {failure:new Error('Failed to fetch')};
  `);
  const playing = page.startPlaybackWorker();
  await advance(page, 2);
  assert.equal(page.evaluate('ttsIsPlaying'), true);
  assert.deepEqual(failed, []);
  page.evaluate('globalAudioContext.currentTime = 4');
  await advance(page, 2);
  await playing;
  assert.deepEqual(failed, [1]);
  assert.equal(page.location.href, undefined);
});

test('pairing that expires before progress lookup retries the lookup instead of playing paragraph zero', async () => {
  const page = reader();
  page.Reader = { serverTtsConfig: { lan: true } };
  page.AudioContext = class { state = 'running'; async close() {} };
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  page.Dialogs = { prompt: async () => '001234' };
  page.handleTTSError = () => {};
  const urls = [];
  page.fetch = async url => {
    urls.push(url);
    if (urls.length === 1) return { status: 401, ok: false };
    if (url === '/pair') return { ok: true, redirected: true };
    return { ok: true, json: async () => ({ chapter_index: 0, paragraph_index: 2 }) };
  };
  await page.ttsPlay();
  await advance(page, 2);
  assert.equal(page.evaluate('playbackFailure.index'), null);
  await page.retrySpeech();
  await page.retrySpeech();
  assert.equal(page.evaluate('ttsCurrentIndex'), 2);
  assert.deepEqual(urls, ['/api/progress?book_id=book', '/pair', '/api/progress?book_id=book']);
  await page.ttsStop();
});

test('a tap after blocked automatic playback keeps the new chapter start and ignores old progress', async () => {
  const page = reader();
  const urls = [];
  let resumes = 0;
  page.AudioContext = class {
    state = 'suspended';
    async resume() {
      if (!resumes++) throw new Error('tap required');
      this.state = 'running';
    }
    async close() {}
  };
  page.fetch = async url => {
    urls.push(url);
    return { ok: true, json: async () => ({ chapter_index: 0, paragraph_index: 2 }) };
  };
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  await page.ttsPlay(false, null, true);
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  await page.ttsPlay();
  assert.equal(page.evaluate('ttsCurrentIndex'), 0);
  assert.deepEqual(urls, []);
  assert.equal(resumes, 2);
  await page.ttsStop();
});

test('an expired progress save stops cached speech, but stale responses cannot stop a new session', async () => {
  const page = reader();
  Object.assign(page, {
    Reader: { serverTtsConfig: { lan: true } }, BOOK_ID: 'one', BOOK_DIR: 'alias',
    mainEl: { dataset: {progressKey: 'alias'} }, spineHrefs: ['one.xhtml'],
    handleTTSError() {},
  });
  let complete;
  page.fetch = () => new Promise(resolve => { complete = resolve; });
  page.evaluate('ttsIsPlaying = true; globalCurrentPlayingIndex = 1');
  const old = page.saveProgressToServer(0, 1);
  page.evaluate('playbackRevision++');
  complete({ status: 401 });
  assert.equal(await old, false);
  assert.equal(page.evaluate('ttsIsPlaying'), true);
  const current = page.saveProgressToServer(0, 1);
  complete({ status: 401 });
  assert.equal(await current, false);
  await advance(page, 2);
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  assert.equal(page.evaluate('playbackFailure.expired'), true);
  assert.equal(page.evaluate('playbackFailure.index'), 1);
});

test('a failed position lookup never silently starts over at the beginning', async () => {
  const page = reader();
  page.fetch = async () => { throw new TypeError('Failed to fetch'); };
  page.handleTTSError = () => {};
  await page.ttsPlay();
  await advance(page, 2);
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  assert.equal(page.evaluate('playbackFailure.index'), null);
  assert.equal(page.document.getElementById('tts-skip').hidden, true);
});

test('decoding failure stops instead of reaching the chapter end, and stop cancels recovery', async () => {
  const page = reader();
  const failures = [];
  page.fetchAudioForIndex = async () => new Blob(['invalid']);
  page.playAudioBlob = async () => { throw new Error('decode failed'); };
  page.handleTTSError = (e, idx) => failures.push([e.message, idx]);
  page.preloadNextChapter = () => {};
  await page.ttsPlay(true, 0);
  await advance(page);
  assert.equal(failures.length, 1);
  assert.match(failures[0][0], /^TTS_DECODE_ERROR:/);
  assert.equal(failures[0][1], 0);
  assert.equal(page.location.href, undefined);
  await page.ttsStop();
  await page.retrySpeech();
  await page.skipFailedParagraph();
  assert.equal(page.evaluate('ttsIsPlaying'), false);
});

test('a bad cached blob is replaced once with the same voice and only after successful decoding', async () => {
  const page = reader();
  const log = [];
  const bad = new Blob(['bad']), fresh = new Blob(['good']);
  page.evaluate('ttsIsPlaying = true');
  page.getTTSParams = () => 'engine=edge&voice=first';
  page.TTS.audioCacheKey = async () => 'entry';
  page.getCachedAudio = async () => bad;
  page.TTS.discardPreloadByText = async (text, params) => log.push(['discard', text, params]);
  page.TTS.fetchAudioViaWorker = async (idx, { ttsParams }) => {
    log.push(['new', idx, ttsParams]);
    return fresh;
  };
  page.playAudioBlob = async blob => {
    log.push(['decode', await blob.text()]);
    if (blob === bad) throw new Error('invalid');
  };
  page.cacheAudio = async (idx, blob, key) => log.push(['cache', idx, await blob.text(), key]);
  const cached = await page.fetchAudioForIndex(1);
  page.getTTSParams = () => 'engine=edge&voice=second';
  await page.playBufferedAudio(cached, 1);
  assert.deepEqual(log, [
    ['decode', 'bad'], ['discard', 'two', 'engine=edge&voice=first'],
    ['new', 1, 'engine=edge&voice=first'], ['decode', 'good'], ['cache', 1, 'good', 'entry'],
  ]);
});

test('chapter handoff has no fixed delay and a shelf link checks the latest spoken position', async () => {
  const page = reader();
  const calls = [], delays = [];
  const timer = page.setTimeout;
  page.setTimeout = (fn, ms) => { delays.push(ms); return timer(fn); };
  await page.ttsStop(true);
  assert.deepEqual(delays, [0]);
  page.runTimers();
  assert.equal(page.location.href, '/read/book/1');
  page.evaluate('playbackRevision = 0');
  page.history = { replaceState() {} };
  page.IS_AUTOPLAY_JUMP = true;
  page.CONTINUE_LISTENING = false;
  page.ttsPlay = (...args) => calls.push(args);
  await page.checkAutoPlay();
  assert.deepEqual(calls, [[false, null, true]]);
  page.CONTINUE_LISTENING = true;
  page.initialProgress = Promise.resolve({chapter_index: 0, paragraph_index: 2});
  await page.checkAutoPlay();
  assert.deepEqual(calls.at(-1), [true, 2, true]);
  page.initialProgress = Promise.resolve({chapter_index: 0, paragraph_index: 9});
  await page.checkAutoPlay();
  assert.equal(calls.length, 2);
  page.initialProgress = Promise.resolve({chapter_index: 0, paragraph_index: 0});
  const lookup = page.checkAutoPlay();
  await page.ttsStop();
  await lookup;
  assert.equal(calls.length, 2);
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

test('zero lookahead keeps a failed paragraph pending until the user skips it', async () => {
  const page = reader();
  page.evaluate('TTS_PRELOAD_COUNT = 0; enqueueMoreFetches()');
  assert.deepEqual([...page.evaluate('ttsFetchQueue')], [0]);
  page.evaluate('ttsIsPlaying = true; ttsFetchQueue = []; ttsReadyQueue[0] = {failure: new Error("offline")}');
  const failed = [];
  page.handleTTSError = (_, index) => failed.push(index);
  await page.startPlaybackWorker();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(failed, [0]);
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  assert.equal(page.location.href, undefined);
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  await page.skipFailedParagraph();
  assert.deepEqual([...page.evaluate('ttsFetchQueue')], [1]);
  assert.equal(page.evaluate('playbackFailure'), null);
  await page.ttsStop();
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

test('next chapter preload requests only the body and stops after finding enough usable paragraphs', async () => {
  const page = reader();
  page.evaluate(section('function bookReadUrl(', 'function progressQuery('));
  const requested = [], examined = [], queued = [];
  const paragraphs = ['skip', 'body', 'unused'].map(text => ({ text, querySelector: () => null }));
  Object.assign(page, {
    BOOK_ID: 'reader#1', BOOK_DIR: 'shelf & 1', TTS_PARAGRAPH_SELECTORS: 'p',
    fetch: async url => {
      requested.push(new URL(url, 'http://test/'));
      return { ok: true, text: async () => '<div id="book-content"></div>' };
    },
    DOMParser: class {
      parseFromString() {
        return { getElementById: id => id === 'book-content' && { querySelectorAll: () => paragraphs } };
      }
    },
    shouldSkipElement({ text }) { examined.push(text); return text === 'skip'; },
    extractTextFromElement: element => element.text,
    cleanTextForTTS: text => text.toUpperCase(),
    setInterval: () => 1,
  });
  page.TTS.startPreloadQueue = items => queued.push(...items);
  page.evaluate('ttsIsPlaying = true; TTS_PRELOAD_COUNT = 1');
  await page.preloadNextChapter();
  assert.equal(requested.length, 1);
  assert.equal(requested[0].pathname, '/read/reader%231/1');
  assert.deepEqual(Object.fromEntries(requested[0].searchParams), { dir: 'shelf & 1', fragment: '1' });
  assert.deepEqual(examined, ['skip', 'body']);
  assert.deepEqual(queued, ['BODY']);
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

function withListening(until = 0) {
  const page = reader();
  let now = 1700000000000;
  const events = {}, tiles = [];
  const element = id => page.document.getElementById(id);
  for (const id of ['sleep-btn', 'sleep-menu', 'sleep-custom', 'tts-follow']) {
    const target = element(id);
    target.classList.toggle = () => {};
    target.addEventListener = () => {};
    target.querySelector = () => element(id + '-field');
    target.querySelectorAll = () => tiles;
    target.hidePopover = () => {};
    target.matches = () => false;
  }
  tiles.push({ dataset: { minutes: '15' }, setAttribute() {} });
  page.addEventListener = page.document.addEventListener = (name, fn) => { events[name] = fn; };
  page.IS_AUTOPLAY_JUMP = !!until;
  page.CONTINUE_LISTENING = false;
  page.history = { replaceState() {} };
  page.urlParams = new URLSearchParams({ sleep_until: now + until });
  page.Date = { now: () => now };
  page.bookReadUrl = (i, params) => '/read/book/' + i + '?' + new URLSearchParams(params);
  page.Reader = { tts: {
    paragraphs: page.ttsParagraphs,
    currentIndex: () => page.evaluate('ttsCurrentIndex'),
    isPlaying: () => page.evaluate('ttsIsPlaying'),
  }};
  const status = [];
  page.updateTTSStatus = msg => status.push(msg);
  page.startFetchWorker = page.startPlaybackWorker = () => null;
  page.evaluate(readFileSync(path.join(__dirname, '../static/js/listening.js'), 'utf8'));
  return { page, element, events, status, tiles, advance(ms) { now += ms; } };
}

test('disabling follow keeps highlights and allows explicit navigation without automatic scrolling', () => {
  const { page, element } = withListening();
  const highlights = [], scrolls = [];
  page.ttsParagraphs[1].node = {
    classList: { add: name => highlights.push(name) },
    scrollIntoView: options => scrolls.push(options.behavior),
  };
  element('tts-follow').checked = false;
  page.UI.highlight(1);
  assert.deepEqual(highlights, ['tts-highlight']);
  assert.deepEqual(scrolls, []);
  page.UI.highlight(1, 'locate');
  element('tts-follow').checked = true;
  page.UI.highlight(1);
  assert.deepEqual(scrolls, ['auto', 'smooth']);
});

test('sleep timer uses the wall clock while paused, cancels autoplay and respects manual stop', async () => {
  const { page, tiles, advance, events, status, element } = withListening();
  await page.ttsPlay(true, 1);
  tiles[0].onclick();
  assert.equal(element('sleep-compact').textContent, '15:00');
  await page.ttsPause();
  advance(16 * 60000);
  events.visibilitychange();
  await new Promise(resolve => setImmediate(resolve));
  assert.match(status.at(-1), /定时/);
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  assert.equal(element('sleep-compact').hidden, true);
  assert.equal(page.location.href, undefined);
  tiles[0].onclick();
  await page.ttsStop();
  assert.equal(page.Listening.deadline(), 0);
});

test('sleep at chapter end cancels future prefetch and suppresses navigation exactly once', async () => {
  const { page, element, status } = withListening();
  await page.ttsPlay(true, 2);
  page.evaluate('nextChapterPreloadStarted = true; ttsFetchQueue = []');
  element('sleep-chapter').onclick();
  let preloads = 0;
  page.preloadNextChapter = () => { preloads++; };
  page.checkStartNextChapterPreload();
  assert.equal(preloads, 0);
  await page.ttsStop(true);
  page.runTimers();
  assert.equal(page.location.href, undefined);
  assert.match(status.at(-1), /本章朗读完成/);
  assert.equal(page.Listening.chapterOnly(), false);
  await page.ttsStop(true);
  page.runTimers();
  assert.equal(page.location.href, '/read/book/1?autoplay=1');
});

test('custom timer carries the actual deadline across autoplay and rejects expired chapter arrivals', async () => {
  const { page, element, advance } = withListening();
  const submit = n => {
    element('sleep-custom-field').valueAsNumber = n;
    element('sleep-custom').onsubmit({preventDefault() {}});
  };
  for (const n of [0, -2, 0.5, NaN, 241]) submit(n);
  assert.equal(page.Listening.deadline(), 0);
  submit(2);
  const until = page.Listening.deadline();
  assert.equal(until, 1700000120000);
  advance(70000);
  await page.ttsStop(true);
  page.runTimers();
  assert.equal(page.location.href, '/read/book/1?autoplay=1&sleep_until=' + until);
  const next = withListening(-1000);
  next.page.ttsPlay = () => assert.fail('late chapter must not play');
  await next.page.checkAutoPlay();
  assert.match(next.status.at(-1), /定时/);
  assert.equal(next.page.Listening.expired(), false);
  const live = withListening(5000);
  assert.equal(live.element('sleep-compact').textContent, '0:05');
  live.element('sleep-cancel').onclick();
  assert.equal(live.page.Listening.deadline(), 0);
});

test('skip controls stay in bounds, start at the audible index, and never play while seeking in pause', async () => {
  const { page, element } = withListening();
  assert.equal(element('speech-next').disabled, true);
  await page.ttsPlay(true, 0);
  page.evaluate('ttsNextPlayIndex = 3');
  page.Listening.syncControls();
  assert.equal(element('speech-prev').disabled, true);
  assert.equal(element('speech-next').disabled, false);
  await element('speech-next').onclick();
  assert.equal(page.evaluate('ttsCurrentIndex'), 1);
  await page.ttsPause();
  element('speech-next').onclick();
  page.Listening.syncControls();
  assert.equal(element('speech-next').disabled, true);
  assert.equal(element('spoken-position').textContent, '3 / 3 段');
  element('speech-next').onclick();
  assert.equal(page.evaluate('ttsIsPaused'), true);
  assert.equal(page.evaluate('ttsCurrentIndex'), 2);
  await page.ttsPlay();
  assert.equal(page.evaluate('ttsIsPaused'), false);
  assert.deepEqual([...page.evaluate('ttsFetchQueue')], [2]);
  await page.ttsStop();
  assert.equal(element('speech-next').disabled, true);
});

test('manual chapter turns supersede scheduled autoplay and its sleep timer', async () => {
  const { page, tiles } = withListening();
  page.evaluate(section('// 翻页导航函数', '// 从选中段落开始朗读'));
  page.matchMedia = () => ({ matches: true });
  tiles[0].onclick();
  await page.ttsStop(true);
  page.turnChapter('/manual', 'left');
  page.runTimers();
  assert.equal(page.location.href, '/manual');
  assert.equal(page.Listening.deadline(), 0);
});

test('a paired jump cancelled during cleanup also closes its newly unlocked audio context', async () => {
  const { page } = withListening();
  page.Reader.serverTtsConfig = { lan: true };
  let finish, closed = 0;
  page.AudioContext = class {
    state = 'running';
    close() { if (++closed === 1) return new Promise(resolve => { finish = resolve; }); }
  };
  await page.ttsPlay(true, 0);
  const jump = page.jumpSpokenParagraph(1);
  const stop = page.ttsStop();
  finish();
  await Promise.all([jump, stop]);
  assert.equal(page.evaluate('globalAudioContext'), null);
  assert.equal(closed, 2);
});

test('a late audio monitor tick while suspending cannot overwrite a paused selection', async () => {
  const { page } = withListening();
  let finish;
  page.ctx = { state: 'running', currentTime: 1, close() {},
    suspend: () => new Promise(resolve => { finish = resolve; }) };
  page.saveProgressToServer = () => {};
  await page.ttsPlay(true, 0);
  page.evaluate('globalAudioContext = ctx; scheduledSegments = [{ index: 0, startAt: 0 }]');
  const pause = page.ttsPause();
  page.jumpSpokenParagraph(1);
  page.startSegmentMonitor();
  finish();
  await pause;
  assert.equal(page.evaluate('ttsCurrentIndex'), 1);
  await page.ttsStop();
});

test('resuming after a browser error keeps the paused session available to retry', async () => {
  const { page, element } = withListening();
  await page.ttsPlay(true, 1);
  page.evaluate(`globalAudioContext = {
    suspend() {}, close() {}, resume() { return Promise.reject(new Error('blocked')); }
  }`);
  await page.ttsPause();
  await page.ttsPlay();
  assert.equal(page.evaluate('ttsIsPaused'), true);
  assert.equal(element('tts-play').hidden, false);
  page.evaluate('globalAudioContext.resume = () => {}');
  await page.ttsPlay();
  assert.equal(page.evaluate('ttsIsPaused'), false);
  await page.ttsStop();
});

test('restoring a saved paragraph supersedes an earlier paused jump and the old audio queue', async () => {
  const { page, element } = withListening();
  page.evaluate('let pendingResumeParagraph = null;');
  page.evaluate(section('function initTTSParagraphs(', 'function highlightParagraph('));
  const nodes = page.ttsParagraphs.map(({ text }) => ({ text, querySelectorAll: () => [] }));
  element('book-content').querySelectorAll = () => nodes;
  Object.assign(page, {
    shouldSkipElement: () => false, cleanTextForTTS: text => text,
    extractTextFromElement: node => node.text, showMessage() {},
    fetch: async () => ({ ok: true, json: async () => ({ chapter_index: 0, paragraph_index: 2 }) }),
  });
  await page.ttsPlay(true, 0);
  await page.ttsPause();
  page.jumpSpokenParagraph(1);
  await page.resumeFromLastProgress();
  assert.equal(page.evaluate('ttsCurrentIndex'), 2);
  await page.ttsPlay();
  assert.deepEqual([...page.evaluate('ttsFetchQueue')], [2]);
  await page.ttsStop();
});

test('shelf playback rechecks the latest chapter after pairing again', async () => {
  const { page } = withListening();
  let target;
  page.Reader.serverTtsConfig = { lan: true };
  page.CONTINUE_LISTENING = true;
  page.initialProgress = Promise.resolve({ expired: true });
  page.Dialogs = { prompt: async () => '001234' };
  page.handleTTSError = () => {};
  page.AudioContext = class { state = 'running'; async close() {} };
  page.location.replace = url => { target = url; };
  page.fetch = async url => url === '/pair' ? { ok: true, redirected: true } :
    { ok: true, json: async () => ({ chapter_index: 1, paragraph_index: 2 }) };
  await page.checkAutoPlay();
  await advance(page, 2);
  await page.retrySpeech();
  await page.retrySpeech();
  assert.equal(target, '/read/book/1?resume=1&para=2&listen=1');
  assert.equal(page.evaluate('ttsIsPlaying'), false);
});

test('a blocked audio context while starting a stream leaves a retryable paragraph', async () => {
  const { page } = withListening();
  page.handleTTSError = () => {};
  page.AudioContext = class {
    state = 'suspended';
    async resume() { throw new Error('blocked'); }
    async close() {}
  };
  await page.ttsPlay(true, 1);
  page.evaluate('globalPlayQueue.push({index: 1})');
  await page.startGlobalPlayer();
  await advance(page, 2);
  assert.equal(page.evaluate('ttsIsPlaying'), false);
  assert.equal(page.evaluate('playbackFailure.index'), 1);
  assert.equal(page.evaluate('globalPlayerRunning'), false);
});

test('leaving the reader cancels a pending lookup even when the page is kept in history', async () => {
  const { page, events } = withListening();
  page.evaluate(section('// 翻页导航函数', '// 从选中段落开始朗读'));
  let finish;
  page.fetch = () => new Promise(resolve => { finish = resolve; });
  const lookup = page.ttsPlay();
  events.pagehide({ persisted: true });
  finish({ ok: true, json: async () => ({ chapter_index: 0, paragraph_index: 1 }) });
  await lookup;
  assert.equal(page.evaluate('ttsIsPlaying'), false);
});
