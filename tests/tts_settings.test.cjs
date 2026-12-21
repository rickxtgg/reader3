const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = readFileSync(path.join(__dirname, '../templates/reader.html'), 'utf8');
const readerScript = readFileSync(path.join(__dirname, '../static/js/reader.js'), 'utf8');
const moduleSource = readFileSync(path.join(__dirname, '../static/js/settings.js'), 'utf8');
function section(start, end) {
  const a = readerScript.indexOf(start), b = readerScript.indexOf(end, a);
  assert.ok(a >= 0 && b > a, start);
  return readerScript.slice(a, b);
}

function reader(server = {}, saved = {}) {
  const fields = {};
  for (const match of html.matchAll(/<(input|select|span|div)\b([^>]*?\bid="([^"]+)"[^>]*)>/g)) {
    const [, tag, attrs, id] = match;
    const initial = attrs.match(/\bvalue="([^"]*)"/)?.[1] ?? '';
    const field = fields[id] = {
      value: initial, defaultValue: initial, checked: /\bchecked\b/.test(attrs),
      type: attrs.match(/\btype="([^"]+)"/)?.[1] || tag, style: {},
      add(item) { this.options.push(item); },
      set innerHTML(_) { this.options.length = 0; },
    };
    if (tag === 'select') {
      const options = html.slice(match.index, html.indexOf('</select>', match.index));
      field.options = [...options.matchAll(/<option value="([^"]*)"([^>]*)>/g)]
        .map(m => ({ value: m[1], selected: m[2].includes('selected') }));
      field.value = (field.options.find(o => o.selected) || field.options[0])?.value ?? '';
    }
  }
  const storage = new Map([['reader3_tts_settings', JSON.stringify(saved)]]);
  const messages = [], requests = [];
  const page = {
    document: { getElementById: id => fields[id], createElement: () => ({}) },
    localStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    SERVER_TTS_CONFIG: server, SERVER_PRELOAD_DEFAULT: server.preload_count ?? -1,
    TTS_SETTINGS_KEY: 'reader3_tts_settings', TTS_ENGINE_KEY: 'reader3_tts_engine',
    TTS_PRELOAD_COUNT: -1, ttsAutoAdvance: true, ttsSkipToc: true, ttsSkipCopyright: true,
    ttsIsPlaying: false,
    Option: class { constructor(label, value) { this.value = value; } },
    URLSearchParams, console,
    showMessage: (type, content) => messages.push([type, content]),
    fetch: async (url, options) => {
      requests.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ success: true }) };
    },
  };
  page.window = page;
  vm.createContext(page);
  vm.runInContext([
    section('function onTTSEngineChange()', 'function syncReaderChrome()'),
    section('function updateEngineSettingsVisibility()', '// GPT-SoVITS 辅助函数'),
    section('async function persistPreloadCount(', '// 内存中的缓存状态'),
    section('function enqueueMoreFetches()', 'async function preloadNextChapter()'),
    moduleSource,
  ].join('\n'), page);
  return {
    fields, page, storage, requests, messages, settings: page.Settings,
    params: () => Object.fromEntries(new URLSearchParams(page.Settings.getParams())),
    saved: () => JSON.parse(storage.get('reader3_tts_settings')),
  };
}

test('first use applies server engine, voice and signed Edge settings before autoplay', () => {
  const r = reader({
    default_engine: 'gptsovits',
    edge: { rate: '+30%', volume: '-12%', pitch: '+4Hz', voice: 'en-US-JennyNeural' },
    gptsovits: { api_url: 'http://test:123', text_lang: 'ja', streaming_mode: false },
  });
  r.settings.load();
  assert.equal(r.params().engine, 'gptsovits');
  assert.equal(r.params().api_url, 'http://test:123');
  assert.equal(r.params().streaming_mode, 'false');
  assert.equal(r.params().text_lang, 'ja');
  r.fields['tts-engine'].value = 'edge';
  assert.deepEqual(r.params(), { engine: 'edge', rate: '+30%', volume: '-12%', pitch: '+4Hz', voice: 'en-US-JennyNeural' });
  const settings = html.indexOf("asset_url('js/settings.js')");
  assert.ok(settings >= 0 && settings < html.indexOf("asset_url('js/reader.js')"));
  const load = readerScript.indexOf('loadTTSSettings();');
  assert.ok(load >= 0 && load < readerScript.indexOf('checkAutoPlay();'));
});

test('follow mode defaults on and can be disabled independently of the speech engine', () => {
  const first = reader();
  first.settings.load();
  assert.equal(first.fields['tts-follow'].checked, true);
  first.fields['tts-follow'].checked = false;
  first.settings.save();
  assert.equal(first.saved().follow, false);
  const next = reader({}, first.saved());
  next.settings.load();
  assert.equal(next.fields['tts-follow'].checked, false);
  assert.equal(next.params().follow, undefined);
});

test('paired devices keep preload changes local and omit desktop speech settings', async () => {
  const r = reader({ lan: true, default_engine: 'gptsovits', preload_count: 2 }, {
    gptsovits: { url: 'http://old.test', ref: 'old.wav', speed: '1.25' },
    indextts: { url: 'http://old.test', spk: 'old.wav' },
  });
  for (const id of Object.keys(r.fields)) {
    if (/^(gptsovits|indextts)-/.test(id) && !id.endsWith('-settings') && !id.startsWith('gptsovits-speed')) {
      delete r.fields[id];
    }
  }
  delete r.fields['tts-upload-to-server'];
  r.settings.load();
  assert.deepEqual(r.params(), { engine: 'gptsovits', speed_factor: '1.25' });
  r.fields['tts-engine'].value = 'indextts';
  assert.deepEqual(r.params(), { engine: 'indextts' });
  r.fields['tts-engine'].value = 'edge';
  assert.ok(r.params().voice);
  assert.equal(r.fields['tts-preload-count'].value, 2);
  r.fields['tts-preload-count'].value = '3';
  await r.page.updatePreloadCount();
  assert.equal(r.saved().preload, 3);
  assert.deepEqual(r.saved().gptsovits, { speed: '1.25' });
  assert.deepEqual(r.saved().indextts, {});
  assert.deepEqual(r.requests, []);
  assert.deepEqual(r.messages, []);
});

test('GPT streaming requests its sample rate in WAV and model changes invalidate only that service', () => {
  const r = reader({ default_engine: 'gptsovits' });
  r.settings.load();
  const url = r.fields['gptsovits-url'].value;
  assert.equal(r.params().media_type, 'wav');
  assert.equal(r.params().model_revision, undefined);
  r.settings.markGPTModelChanged(url + '/');
  const first = r.params().model_revision;
  assert.ok(first);
  r.settings.load();
  assert.equal(r.params().model_revision, first);
  r.settings.markGPTModelChanged(url);
  assert.notEqual(r.params().model_revision, first);
  r.fields['gptsovits-url'].value = 'http://another.test';
  assert.equal(r.params().model_revision, undefined);
  r.fields['gptsovits-streaming'].checked = false;
  assert.equal(r.params().media_type, undefined);
});

test('Index-TTS keeps explicit zeroes, false and default format, and inherits missing fields', () => {
  const r = reader({ indextts: { top_k: 13, use_random: false } }, {
    engine: 'indextts', indextts: {
      emoAlpha: 0, intervalSilenceMs: 0, temperature: 0, doSample: false,
      bucketThreshold: 0, outputFormat: '', audioBitdepth: '',
    },
  });
  r.settings.load();
  const query = r.params();
  assert.equal(query.emo_alpha, '0');
  assert.equal(query.interval_silence_ms, '0');
  assert.equal(query.temperature, '0');
  assert.equal(query.bucket_threshold, '0');
  assert.equal(query.top_k, '13');
  assert.equal(query.use_random, 'false');
  assert.equal(query.do_sample, 'false');
  assert.equal(query.output_format, undefined);
  assert.equal(query.audio_bitdepth, undefined);
  r.settings.save();
  assert.equal(r.saved().indextts.outputFormat, '');
});

test('current reference and explicitly empty prompt stay separate from the server reference list', () => {
  const r = reader({ gptsovits: { prompt_text: 'old' } }, {
    engine: 'gptsovits', gptsovits: {
      seed: 0, ref: 'a&b.wav', prompt: '',
      refList: [{ value: '' }, { value: 'old.wav' }],
    },
  });
  const list = r.fields['gptsovits-ref-list'];
  const entry = { value: 'new.wav', dataset: { prompt: 'new', type: 'saved' } };
  list.options = [entry];
  r.settings.load();
  assert.deepEqual(list.options, [entry]);
  assert.equal(r.params().prompt_text, '');
  assert.equal(r.params().ref_audio_path, 'a&b.wav');
  assert.equal(r.params().seed, '0');
  r.settings.save();
  assert.equal(r.saved().gptsovits.refList, undefined);
  assert.equal(r.saved().gptsovits.ref, 'a&b.wav');
});

test('unlimited local preload survives a different server default and unrelated settings never rewrite it', () => {
  const r = reader({ preload_count: 7 }, { preload: -1 });
  r.settings.load();
  assert.equal(r.page.TTS_PRELOAD_COUNT, -1);
  r.page.onTTSEngineChange();
  r.page.saveTTSSettings();
  assert.equal(r.requests.length, 0);
  assert.equal(((html + readerScript).match(/onchange="onTTSEngineChange\(\)"|addEventListener\('change', onTTSEngineChange\)/g) || []).length, 1);
});

test('preload writes run in order, validate input and surface server failures', async () => {
  const r = reader({ preload_count: 1 });
  r.settings.load();
  const input = r.fields['tts-preload-count'];
  const changes = [];
  let resolveFirst;
  r.page.fetch = (_, options) => {
    changes.push(JSON.parse(options.body).count);
    if (changes.length === 1) return new Promise(resolve => { resolveFirst = resolve; });
    return Promise.resolve({ ok: false, status: 500 });
  };
  input.value = '0';
  const first = r.page.updatePreloadCount();
  input.value = '2';
  const last = r.page.updatePreloadCount();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(changes, [0]);
  resolveFirst({ ok: true, json: async () => ({ success: true }) });
  await Promise.all([first, last]);
  assert.deepEqual(changes, [0, 2]);
  assert.equal(r.saved().preload, 2);
  assert.ok(r.messages.length);
  for (const value of ['-2', '1.2', '']) {
    input.value = value;
    await r.page.updatePreloadCount();
    assert.equal(r.page.TTS_PRELOAD_COUNT, 2);
  }
  assert.deepEqual(changes, [0, 2]);
});

test('a storage write failure cannot replace all engine settings with empty objects', () => {
  const r = reader({}, { engine: 'gptsovits', gptsovits: { speed: 1.4 } });
  r.settings.load();
  const save = r.page.localStorage.setItem;
  r.page.localStorage.setItem = (key, value) => {
    if (value.length > 200) throw new Error('quota');
    save(key, value);
  };
  r.page.saveTTSSettings();
  assert.equal(r.saved().gptsovits.speed, 1.4);
  assert.ok(r.messages.length);
});

test('changing preload during playback trims only unstarted requests and respects the new limit', async () => {
  const r = reader();
  r.settings.load();
  let stopped = false;
  Object.assign(r.page, {
    ttsIsPlaying: true, ttsParagraphs: Array(6), ttsNextPlayIndex: 1,
    ttsFetchQueue: [2, 3, 4, 5], nextFetchIndex: 6,
    nextChapterPreloadStarted: true, nextChapterParagraphs: ['next'], nextPreloadTimer: null,
    TTS: { stopPreloadQueue() { stopped = true; } },
  });
  r.fields['tts-preload-count'].value = '0';
  await r.page.updatePreloadCount();
  assert.deepEqual([...r.page.ttsFetchQueue], []);
  assert.equal(r.page.nextFetchIndex, 2);
  assert.equal(stopped, true);
  r.fields['tts-preload-count'].value = '2';
  await r.page.updatePreloadCount();
  assert.deepEqual([...r.page.ttsFetchQueue], [2, 3]);
});
