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
  for (const match of html.matchAll(/<(input|select|span|div|dialog|textarea|label|button|main|details)\b([^>]*?\bid="([^"]+)"[^>]*)>/g)) {
    const [, tag, attrs, id] = match;
    const initial = attrs.match(/\bvalue="([^"]*)"/)?.[1] ?? '';
    const field = fields[id] = {
      value: initial, defaultValue: initial, checked: /\bchecked\b/.test(attrs),
      disabled: /\bdisabled\b/.test(attrs), hidden: /\bhidden\b/.test(attrs),
      type: attrs.match(/\btype="([^"]+)"/)?.[1] || tag, style: {},
      addEventListener(type, fn) { this[type] = fn; },
      add(item) { this.options.push(item); item.remove = () => this.options.splice(this.options.indexOf(item), 1); },
      get selectedOptions() { return this.options.filter(o => o.value === this.value); },
      set innerHTML(_) { this.options.length = 0; },
    };
    if (tag === 'select') {
      const options = html.slice(match.index, html.indexOf('</select>', match.index));
      field.options = [...options.matchAll(/<option value="([^"]*)"([^>]*)>/g)]
        .map(m => ({ value: m[1], selected: m[2].includes('selected') }));
      if (id === 'mimo-voice') field.options = (server.mimo?.voices ?? ['mimo_default']).map(value => ({ value }));
      if (id === 'mimo-sample') field.options = [{value: ''}, ...(server.mimo?.samples ?? []).map(({ id: value }) => ({ value }))];
      field.value = (field.options.find(o => o.selected) || field.options[0])?.value ?? '';
    }
  }
  fields.main.dataset = { progressKey: 'book' };
  const styleButtons = [...html.matchAll(/<button type="button" data-style="([^"]*)"/g)]
    .map(match => ({dataset: {style: match[1]}, setAttribute(key, value) { this[key] = String(value); }}));
  fields['mimo-styles'].querySelectorAll = () => styleButtons;
  if (server.lan || server.mimo?.from_env) delete fields['mimo-key'];
  const storage = new Map([['reader3_tts_settings', JSON.stringify(saved)]]);
  const messages = [], requests = [];
  const page = {
    document: { getElementById: id => fields[id], createElement: () => ({}) },
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key) },
    SERVER_TTS_CONFIG: server, SERVER_PRELOAD_DEFAULT: server.preload_count ?? -1,
    TTS_SETTINGS_KEY: 'reader3_tts_settings', TTS_ENGINE_KEY: 'reader3_tts_engine',
    TTS_PRELOAD_COUNT: -1, MIMO_CONCURRENCY: 1, ttsAutoAdvance: true, ttsSkipToc: true, ttsSkipCopyright: true,
    ttsIsPlaying: false, playbackRevision: 0, requestedStart: null, playbackFailure: null,
    Option: class { constructor(label, value) { this.value = value; this.text = label; } },
    URLSearchParams, FormData, AbortController, console,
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
    section('function updateTTSStatus(', 'function handleTTSError('),
    section('function updateEngineSettingsVisibility()', '// GPT-SoVITS 辅助函数'),
    section('async function readTTSResponse(', '// GPT-SoVITS 服务控制'),
    section('async function persistPreloadCount(', '// 内存中的缓存状态'),
    section('function enqueueMoreFetches()', 'async function preloadNextChapter()'),
    moduleSource,
  ].join('\n'), page);
  return {
    fields, page, storage, requests, messages, styleButtons, settings: page.Settings,
    params: () => Object.fromEntries(new URLSearchParams(page.Settings.getParams())),
    saved: () => JSON.parse(storage.get('reader3_tts_settings')),
  };
}

test('first use applies server engine and MiMo voice before autoplay', () => {
  const r = reader({
    default_engine: 'gptsovits',
    mimo: { voice: '茉莉', voices: ['mimo_default', '茉莉'] },
    gptsovits: { api_url: 'http://test:123', text_lang: 'ja', streaming_mode: false },
  });
  r.settings.load();
  assert.equal(r.params().engine, 'gptsovits');
  assert.equal(r.params().api_url, 'http://test:123');
  assert.equal(r.params().streaming_mode, 'false');
  assert.equal(r.params().text_lang, 'ja');
  r.fields['tts-engine'].value = 'mimo';
  assert.deepEqual(r.params(), { engine: 'mimo', mode: 'preset', style: '', voice: '茉莉', stream: 'false' });
  const settings = html.indexOf("asset_url('js/settings.js')");
  assert.ok(settings >= 0 && settings < html.indexOf("asset_url('js/reader.js')"));
  const load = readerScript.indexOf('loadTTSSettings();');
  assert.ok(load >= 0 && load < readerScript.indexOf('checkAutoPlay();'));
});

test('MiMo replaces both old engine selections without importing legacy voice or speed', () => {
  for (const saved of [{ engine: 'edge', edge: { voice: 'legacy', rate: '+30%' } }, {}]) {
    const r = reader({ default_engine: 'indextts' }, saved);
    r.storage.set('reader3_tts_engine', 'edge');
    r.settings.load();
    assert.deepEqual(r.params(), { engine: 'mimo', mode: 'preset', voice: 'mimo_default', style: '', stream: 'false' });
    r.settings.save();
    assert.equal(r.saved().edge, undefined);
    assert.equal(r.storage.get('reader3_tts_engine'), 'mimo');
  }
});

test('MiMo respects mode-specific parameters on desktop and LAN, speed is local', () => {
  const sample = 'c'.repeat(64);
  for (const lan of [true, false]) {
    const r = reader({ lan, mimo: { samples: [{ id: sample, name: 'sample' }] } });
    r.settings.load();
    r.fields['mimo-stream'].checked = true;
    r.fields['mimo-speed'].value = '1.25';
    r.settings.setMimoStyle('  轻柔 & 自然 + 温暖  ');
    assert.deepEqual(r.params(), { engine: 'mimo', mode: 'preset', voice: 'mimo_default',
      style: '轻柔 & 自然 + 温暖', stream: 'true' });
    assert.equal(r.saved().mimo.speed, '1.25');
    r.fields['mimo-mode'].value = 'design';
    r.settings.save();
    assert.ok(r.settings.mimoValidation());
    assert.equal(r.fields['mimo-live'].hidden, true);
    assert.equal(r.fields['mimo-design'].hidden, false);
    r.fields['mimo-description'].value = '沉稳的男中音';
    assert.equal(r.settings.mimoValidation(), '');
    assert.deepEqual(r.params(), { engine: 'mimo', mode: 'design', style: '沉稳的男中音' });
    r.fields['mimo-mode'].value = 'clone';
    assert.ok(r.settings.mimoValidation());
    r.fields['mimo-sample'].value = sample;
    r.settings.save();
    assert.equal(r.settings.mimoValidation(), '');
    assert.deepEqual(r.params(), { engine: 'mimo', mode: 'clone', style: '轻柔 & 自然 + 温暖', sample });
    assert.equal(r.fields['mimo-samples'].hidden, false);
    assert.equal(r.fields['mimo-design'].hidden, true);
  }
});

test('MiMo book overrides do not change the default voice for other books', () => {
  const r = reader({ mimo: { voices: ['mimo_default', '茉莉', '白桦'] } }, { mimo: { voice: '茉莉' } });
  r.settings.load();
  r.fields['mimo-book'].checked = true;
  r.fields['mimo-voice'].value = '白桦';
  r.settings.save();
  assert.equal(r.saved().mimo.voice, '茉莉');
  r.fields.main.dataset.progressKey = 'another';
  r.settings.load();
  assert.equal(r.params().voice, '茉莉');
  assert.equal(r.fields['mimo-book'].checked, false);
  r.fields.main.dataset.progressKey = 'book';
  r.settings.load();
  assert.equal(r.params().voice, '白桦');
  assert.equal(r.fields['mimo-book'].checked, true);
});

test('a book plan restores the engine and complete MiMo settings without rewriting either global engine key', () => {
  for (const lan of [true, false]) {
    const id = 'b'.repeat(64);
    const r = reader({ lan, mimo: { samples: [{ id }], voices: ['mimo_default', '茉莉'] } },
      { engine: 'indextts', mimo: { voice: '茉莉' } });
    r.storage.set('reader3_tts_engine', 'indextts');
    r.settings.load();
    r.fields['mimo-book'].checked = true;
    r.settings.toggleBookPlan();
    r.fields['tts-engine'].value = 'mimo';
    r.fields['mimo-mode'].value = 'clone';
    r.fields['mimo-sample'].value = id;
    r.fields['mimo-description'].value = '设计旁白';
    r.fields['mimo-speed'].value = '1.5';
    r.fields['mimo-stream'].checked = true;
    r.settings.setMimoStyle('书内指令');
    assert.equal(r.saved().engine, 'indextts');
    assert.equal(r.storage.get('reader3_tts_engine'), 'indextts');
    assert.deepEqual(r.saved().mimo, { voice: '茉莉' });
    r.fields.main.dataset.progressKey = 'copy';
    r.settings.load();
    assert.equal(r.params().engine, 'indextts');
    assert.equal(r.fields['mimo-style'].value, '');
    assert.equal(r.fields['mimo-speed'].value, '1');
    assert.equal(r.fields['mimo-sample'].value, '');
    r.fields.main.dataset.progressKey = 'book';
    const revision = r.page.playbackRevision;
    r.settings.load();
    assert.equal(r.page.playbackRevision, revision);
    assert.deepEqual(r.params(), { engine: 'mimo', mode: 'clone', sample: id, style: '书内指令' });
    assert.equal(r.fields['mimo-speed'].value, '1.5');
    assert.equal(r.fields['mimo-stream'].checked, true);
    let refreshed = 0;
    r.page.syncReaderChrome = () => refreshed++;
    r.fields['mimo-book'].checked = false;
    r.settings.toggleBookPlan();
    assert.equal(refreshed, 1);
    assert.equal(r.storage.has('reader3_mimo:book'), false);
    assert.equal(r.params().engine, 'indextts');
    assert.equal(r.fields['mimo-description'].value, '');
    assert.equal(r.fields['mimo-stream'].checked, false);
    assert.equal(r.fields['mimo-speed'].value, '1');
    assert.equal(r.fields['mimo-voice'].value, '茉莉');
    assert.deepEqual(r.saved().mimo, { voice: '茉莉' });
  }
});

test('legacy book voices use the configured engine, reject missing samples and recover the latest defaults', () => {
  const r = reader({ default_engine: 'gptsovits' });
  r.storage.set('reader3_mimo:book', JSON.stringify({ mode: 'clone', sample: 'removed', speed: '1.75' }));
  r.settings.load();
  assert.equal(r.fields['mimo-book'].checked, true);
  assert.equal(r.params().engine, 'gptsovits');
  r.fields['tts-engine'].value = 'mimo';
  assert.match(r.settings.mimoValidation(), /参考音频/);
  r.storage.set('reader3_tts_settings', JSON.stringify({engine:'mimo', mimo:{style:'另一个标签页的设置'}}));
  r.fields['mimo-book'].checked = false;
  r.settings.toggleBookPlan();
  assert.equal(r.params().style, '另一个标签页的设置');
  assert.equal(r.params().mode, 'preset');
  assert.equal(r.fields['mimo-speed'].value, '1');
});

test('a stale tab or a failed storage operation cannot silently clear a saved book plan', () => {
  const r = reader();
  r.settings.load();
  const plan = JSON.stringify({voice: '茉莉'});
  r.storage.set('reader3_mimo:book', plan);
  r.settings.save();
  assert.equal(r.storage.get('reader3_mimo:book'), plan);
  r.page.localStorage.removeItem = r.page.localStorage.setItem = () => { throw new Error('storage'); };
  r.fields['mimo-book'].checked = true;
  r.settings.toggleBookPlan();
  assert.equal(r.fields['mimo-book'].checked, false);
  r.fields['mimo-book'].checked = false;
  r.settings.toggleBookPlan();
  assert.equal(r.fields['mimo-book'].checked, true);
  assert.equal(r.storage.get('reader3_mimo:book'), plan);
  assert.equal(r.messages.at(-1)[0], 'warn');
});

test('custom styles can be reused across books, replaced and deleted without changing saved book snapshots', async () => {
  const r = reader({ lan: true });
  const list = r.fields['mimo-style-list'];
  let confirmed = false;
  r.page.Dialogs = {prompt: async () => '我的旁白', confirm: async () => confirmed};
  r.settings.load();
  assert.equal(r.styleButtons[0]['aria-pressed'], 'true');
  assert.equal(list.disabled, true);
  r.fields['mimo-book'].checked = true;
  r.settings.setMimoStyle('  平静 & 自然  ');
  await r.settings.saveStyle();
  assert.equal(list.value, '我的旁白');
  assert.equal(r.styleButtons.every(b => b['aria-pressed'] === 'false'), true);
  r.fields.main.dataset.progressKey = 'copy';
  r.settings.load();
  assert.equal(list.disabled, false);
  assert.equal(r.params().style, '');
  list.value = '我的旁白';
  r.settings.chooseStyle();
  assert.equal(r.params().style, '平静 & 自然');
  assert.doesNotMatch(r.settings.getParams(), /我的旁白/);
  r.settings.setMimoStyle('低声');
  await r.settings.saveStyle();
  assert.equal(list.value, '');
  confirmed = true;
  await r.settings.saveStyle();
  assert.equal(list.value, '我的旁白');
  assert.equal(list.options.length, 2);
  confirmed = false;
  await r.settings.deleteStyle();
  assert.equal(list.value, '我的旁白');
  confirmed = true;
  await r.settings.deleteStyle();
  assert.equal(list.disabled, true);
  assert.equal(r.params().style, '低声');
  r.fields.main.dataset.progressKey = 'book';
  r.settings.load();
  assert.equal(r.params().style, '平静 & 自然');
  r.settings.setMimoStyle(r.styleButtons[2].dataset.style);
  assert.equal(r.styleButtons[2]['aria-pressed'], 'true');
});

test('confirming a style edit keeps new entries and protects concurrent edits from another tab', async () => {
  const r = reader();
  const key = 'reader3_mimo_styles';
  const first = { name: '旁白', text: '自然' }, other = { name: '短句', text: '明快' };
  r.storage.set(key, JSON.stringify([first]));
  r.settings.load();
  r.settings.setMimoStyle('轻声');
  const changeDuringConfirmation = items => async () => {
    r.storage.set(key, JSON.stringify(items));
    return true;
  };
  r.page.Dialogs = {
    prompt: async () => first.name,
    confirm: changeDuringConfirmation([first, other]),
  };
  await r.settings.saveStyle();
  assert.deepEqual(JSON.parse(r.storage.get(key)), [{name: first.name, text: '轻声'}, other]);
  const newer = [{name: first.name, text: '沉稳'}, other];
  r.page.Dialogs.confirm = changeDuringConfirmation(newer);
  await r.settings.deleteStyle();
  assert.deepEqual(JSON.parse(r.storage.get(key)), newer);
  assert.equal(r.params().style, '轻声');
  assert.equal(r.messages.at(-1)[0], 'warn');
});

test('broken style data or storage quota cannot overwrite presets or block ordinary playback', async () => {
  const r = reader({}, {mimo: {style: '现有风格'}});
  r.page.Dialogs = { prompt: async () => '新预设' };
  r.storage.set('reader3_mimo_styles', 'bad json');
  r.settings.load();
  await r.settings.saveStyle();
  assert.equal(r.storage.get('reader3_mimo_styles'), 'bad json');
  assert.equal(r.params().style, '现有风格');
  r.storage.delete('reader3_mimo_styles');
  r.page.localStorage.setItem = () => { throw new Error('quota'); };
  await r.settings.saveStyle();
  assert.equal(r.fields['mimo-style-list'].disabled, true);
  assert.equal(r.messages.at(-1)[0], 'error');
});

test('MiMo keys stay out of settings, parameters and server errors, and blank input cannot clear them', async () => {
  const r = reader({ mimo: { configured: false } });
  r.settings.load();
  const input = r.fields['mimo-key'];
  input.value = 'test-key';
  r.settings.save();
  assert.ok(![...r.storage.values(), r.settings.getParams()].join('').includes('test-key'));
  r.page.fetch = async (url, options) => {
    r.requests.push([url, JSON.parse(options.body)]);
    return { ok: true, json: async () => ({ configured: true }) };
  };
  const saving = r.settings.saveMimoKey();
  assert.equal(input.value, '');
  await saving;
  await r.settings.saveMimoKey();
  assert.deepEqual(r.requests, [['/api/tts/mimo/key', { api_key: 'test-key' }]]);
  assert.equal(r.page.SERVER_TTS_CONFIG.mimo.configured, true);
  input.value = 'test-key';
  r.page.fetch = async () => ({ ok: false, json: async () => ({ detail: 'test-key' }) });
  await r.settings.saveMimoKey();
  assert.equal(input.value, '');
  assert.ok(!JSON.stringify(r.messages).includes('test-key'));
  input.value = 'unsaved';
  r.fields['voice-dialog'].close();
  assert.equal(input.value, '');
  for (const server of [{ lan: true }, { mimo: { from_env: true } }]) {
    const locked = reader(server);
    await locked.settings.saveMimoKey();
    assert.deepEqual(locked.requests, []);
  }
});

test('MiMo imports a sample once and sends its ID, never its audio or filename, in speech settings', async () => {
  const r = reader({}, { mimo: { mode: 'clone' } });
  r.settings.load();
  const id = 'a'.repeat(64);
  r.page.fetch = async (url, options) => {
    assert.equal(url, '/api/tts/mimo/samples');
    assert.equal(options.body.get('file'), 'sample-data');
    return { ok: true, json: async () => ({ id, name: 'sample-name' }) };
  };
  const input = { files: ['sample-data'] };
  await r.settings.uploadMimoSample(input);
  await r.settings.uploadMimoSample(input);
  assert.equal(r.fields['mimo-sample'].options.length, 2);
  assert.equal(r.params().sample, id);
  assert.equal(r.saved().mimo.sample, id);
  assert.doesNotMatch([...r.storage.values(), r.settings.getParams()].join(''), /sample-data|sample-name/);
});

function previewReader() {
  const r = reader({}, { mimo: { mode: 'design', description: '沉稳自然' } });
  r.settings.load();
  r.fields['voice-dialog'].open = true;
  const clip = new Blob(['preview-wav'], { type: 'audio/wav' });
  r.sources = [];
  r.cloud = [];
  r.page.AudioContext = class {
    async resume() {}
    async close() {}
    async decodeAudioData(buf) { return Buffer.from(buf).toString(); }
    createBufferSource() {
      const source = { playbackRate: {}, connect() {}, start() {} };
      r.sources.push(source);
      return source;
    }
  };
  r.page.TTS = {
    fetchAudioViaWorker: async (index, params) => { r.cloud.push(params); return clip; },
    abortFetchWorker() {},
  };
  r.page.getTTSParams = r.settings.getParams;
  r.page.mimoSpeed = () => 1.5;
  r.page.ttsStopping = null;
  r.page.Dialogs = { prompt: async () => '设计音色', confirm: async () => true };
  r.page.handleTTSError = err => { throw err; };
  return r;
}

test('saving a design reuses the decoded preview, then selects it for cloning without resynthesis', async () => {
  const r = previewReader();
  const id = 'a'.repeat(64);
  assert.equal(r.fields['mimo-save-design'].disabled, true);
  await r.page.previewMimo(r.fields['mimo-preview']);
  assert.equal(r.sources[0].buffer, 'preview-wav');
  assert.equal(r.sources[0].playbackRate.value, 1.5);
  r.sources[0].onended();
  assert.equal(r.fields['mimo-save-design'].disabled, false);
  r.page.fetch = async (url, { body }) => {
    assert.equal(url, '/api/tts/mimo/samples');
    assert.equal(body.get('name'), '设计音色');
    assert.equal(await body.get('file').text(), 'preview-wav');
    return { ok: true, json: async () => ({ id, name: '设计音色' }) };
  };
  await r.settings.saveMimoDesign();
  assert.equal(r.cloud.length, 1);
  assert.deepEqual(r.params(), { engine: 'mimo', mode: 'clone', style: '', sample: id });
  assert.equal(r.saved().mimo.sample, id);
  assert.equal(r.fields['mimo-save-design'].hidden, true);
  assert.equal(r.fields['mimo-sample-actions'].hidden, false);
  assert.doesNotMatch([...r.storage.values()].join(''), /preview-wav/);
});

test('restoring another design cannot save the previous book preview as the default voice', async () => {
  const r = previewReader();
  r.fields['mimo-book'].checked = true;
  r.fields['mimo-description'].value = '书内旁白';
  r.settings.save();
  await r.page.previewMimo(r.fields['mimo-preview']);
  r.sources[0].onended();
  assert.equal(r.fields['mimo-save-design'].disabled, false);
  r.fields['mimo-book'].checked = false;
  r.settings.toggleBookPlan();
  assert.equal(r.fields['mimo-description'].value, '沉稳自然');
  assert.equal(r.fields['mimo-save-design'].disabled, true);
  await r.settings.saveMimoDesign();
  assert.equal(r.requests.length, 0);
});

test('a slow book sample deletion cannot clear the restored default sample', async () => {
  const selected = 'b'.repeat(64), active = 'a'.repeat(64);
  const r = reader({}, {mimo: {mode: 'clone', sample: selected}});
  const select = r.fields['mimo-sample'];
  select.add(new r.page.Option('默认', selected));
  select.add(new r.page.Option('本书', active));
  r.settings.load();
  r.fields['mimo-book'].checked = true;
  select.value = active;
  r.settings.save();
  let finish;
  r.page.Dialogs = {confirm: async () => true};
  r.page.fetch = () => new Promise(resolve => { finish = resolve; });
  const pending = r.settings.editMimoSample('delete');
  await new Promise(resolve => setImmediate(resolve));
  r.fields['mimo-book'].checked = false;
  r.settings.toggleBookPlan();
  assert.equal(select.value, selected);
  finish({ ok: true, json: async () => ({ id: active }) });
  await pending;
  assert.equal(select.value, selected);
  assert.equal(r.saved().mimo.sample, selected);
  assert.equal(select.options.length, 2);
});

test('editing, closing or cancelling a pending design cannot save a stale preview', async () => {
  const r = previewReader();
  const preview = () => r.page.previewMimo(r.fields['mimo-preview']);
  await preview();
  r.sources[0].onended();
  r.fields['voice-dialog'].close();
  await r.settings.saveMimoDesign();
  assert.equal(r.fields['mimo-save-design'].disabled, true);
  r.fields['voice-dialog'].open = true;
  let finish;
  r.page.TTS.fetchAudioViaWorker = () => new Promise(resolve => { finish = resolve; });
  for (const cancel of [false, true]) {
    const job = preview();
    await new Promise(resolve => setImmediate(resolve));
    if (cancel) r.page.stopMimoPreview();
    else r.fields['mimo-description'].value += '平静';
    finish(new Blob(['old']));
    await job;
    r.page.stopMimoPreview();
    assert.equal(r.fields['mimo-save-design'].disabled, true);
    await r.settings.saveMimoDesign();
  }
  assert.equal(r.requests.length, 0);
});

test('playing an original is local at 1x, rename preserves its ID and delete requires confirmation', async () => {
  const r = previewReader();
  const id = 'b'.repeat(64), path = '/api/tts/mimo/samples/' + id;
  const select = r.fields['mimo-sample'];
  select.add(new r.page.Option('原名', id));
  select.value = id;
  r.fields['mimo-mode'].value = 'clone';
  r.page.onTTSEngineChange();
  const calls = [];
  r.page.fetch = async (url, options) => {
    calls.push(url);
    assert.equal(options.method, 'POST');
    if (url.endsWith('/audio')) return { ok: true, blob: async () => new Blob(['original']) };
    return { ok: true, json: async () => ({ id, name: JSON.parse(options.body).name }) };
  };
  await r.page.previewMimo(r.fields['mimo-original'], true);
  assert.equal(r.cloud.length, 0);
  assert.equal(r.sources[0].buffer, 'original');
  assert.equal(r.sources[0].playbackRate.value, 1);
  r.sources[0].onended();
  const originalParams = r.settings.getParams();
  await r.settings.editMimoSample('rename');
  assert.equal(select.selectedOptions[0].text, '设计音色');
  assert.equal(originalParams, r.settings.getParams());
  r.page.Dialogs.confirm = async () => false;
  await r.settings.editMimoSample('delete');
  assert.deepEqual(calls, [path + '/audio', path + '/rename']);
  assert.equal(select.value, id);
  r.page.Dialogs.confirm = async () => true;
  await r.settings.editMimoSample('delete');
  assert.equal(calls.at(-1), path + '/delete');
  assert.equal(select.options.length, 1);
  assert.equal(r.saved().mimo.sample, '');
  assert.ok(r.settings.mimoValidation());
  assert.equal(r.fields['mimo-sample-actions'].hidden, true);
});

test('switching MiMo modes clears the previous preview validation message', async () => {
  const r = reader();
  r.settings.load();
  r.fields['voice-dialog'].open = true;
  r.fields['mimo-mode'].value = 'design';
  r.page.ttsStopping = null;
  await r.page.previewMimo(r.fields['mimo-preview']);
  assert.match(r.fields['settings-status'].textContent, /音色描述/);
  r.fields['mimo-mode'].value = 'clone';
  r.page.onTTSEngineChange();
  assert.doesNotMatch(r.fields['settings-status'].textContent, /音色描述/);
  assert.match(r.settings.mimoValidation(), /参考音频/);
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
  r.fields['tts-engine'].value = 'mimo';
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
  const engine = html.match(/<select id="tts-engine"[^>]*>/)[0];
  assert.equal(((engine + readerScript).match(/onchange="onTTSEngineChange\(\)"|addEventListener\('change', onTTSEngineChange\)/g) || []).length, 1);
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

test('preload switch defaults to unlimited and remembers the previous cap while editing', async () => {
  const r = reader({ default_engine: 'mimo' });
  r.settings.load();
  const toggle = r.fields['tts-preload-limited'], count = r.fields['tts-preload-count'];
  assert.equal(toggle.checked, false);
  assert.ok(count.hidden && count.disabled);
  toggle.checked = true;
  await r.page.togglePreloadLimit();
  assert.equal(count.hidden, false);
  assert.equal(count.disabled, false);
  assert.equal(r.saved().preload, 1);
  count.value = '0';
  await r.page.updatePreloadCount();
  toggle.checked = false;
  await r.page.togglePreloadLimit();
  assert.equal(r.saved().preload, -1);
  assert.ok(count.hidden && count.disabled);
  toggle.checked = true;
  await r.page.togglePreloadLimit();
  assert.equal(r.saved().preload, 0);
  assert.deepEqual(r.requests.map(body => body.count), [1, 0, -1, 0]);
});

test('MiMo defaults to unlimited chapter preload on LAN and respects saved limits', () => {
  const server = { lan: true, preload_count: 2, default_engine: 'gptsovits' };
  for (const preload of [undefined, 0, 3]) {
    const r = reader(server, { engine: 'mimo', preload });
    r.settings.load();
    assert.equal(r.page.TTS_PRELOAD_COUNT, preload ?? -1);
    assert.equal(r.fields['tts-preload-count'].value, preload ?? -1);
  }
  const r = reader(server);
  r.storage.set('reader3_mimo:book', JSON.stringify({ engine: 'mimo' }));
  r.settings.load();
  assert.equal(r.page.TTS_PRELOAD_COUNT, -1);
});

test('MiMo concurrency is a local preference independent of voice, preload and book on desktop and LAN', () => {
  for (const lan of [true, false]) {
    const r = reader({ lan });
    r.settings.load();
    const field = r.fields['mimo-concurrency'];
    assert.deepEqual(field.options.map(o => o.value), ['1', '2', '3', '4']);
    assert.equal(field.value, '1');
    const before = r.settings.getParams();
    r.fields['mimo-book'].checked = true;
    for (const count of [2, 3, 4, 1]) {
      field.value = String(count);
      r.page.updateMimoConcurrency();
      assert.equal(r.page.MIMO_CONCURRENCY, count);
      assert.equal(r.saved().mimoConcurrency, count);
      assert.equal(r.saved().preload, -1);
      assert.equal(r.settings.getParams(), before);
      const next = reader({ lan }, r.saved());
      next.settings.load();
      assert.equal(next.page.MIMO_CONCURRENCY, count);
      assert.equal(next.fields['mimo-concurrency'].value, String(count));
    }
    assert.deepEqual(r.requests, []);
  }
});

test('MiMo ignores invalid saved concurrency values', () => {
  for (const mimoConcurrency of [0, 1.5, 5, '4', null]) {
    const r = reader({}, { mimoConcurrency });
    r.settings.load();
    assert.equal(r.page.MIMO_CONCURRENCY, 1);
    assert.equal(r.fields['mimo-concurrency'].value, '1');
  }
  const r = reader({}, { mimoConcurrency: 3 });
  r.settings.load();
  for (const value of ['0', '4.1', '5', '']) {
    r.fields['mimo-concurrency'].value = value;
    r.page.updateMimoConcurrency();
    assert.equal(r.fields['mimo-concurrency'].value, '3');
    assert.equal(r.page.MIMO_CONCURRENCY, 3);
  }
});

test('MiMo can preload the rest of this chapter and respects an explicit paragraph limit', () => {
  const r = reader({ default_engine: 'mimo' }, { preload: -1 });
  r.settings.load();
  Object.assign(r.page, { ttsParagraphs: Array(8), ttsCurrentIndex: 1, ttsNextPlayIndex: 1, ttsFetchQueue: [], nextFetchIndex: 1 });
  r.page.enqueueMoreFetches();
  assert.deepEqual([...r.page.ttsFetchQueue], [1, 2, 3, 4, 5, 6, 7]);
  r.page.TTS_PRELOAD_COUNT = 2;
  r.page.enqueueMoreFetches();
  assert.deepEqual([...r.page.ttsFetchQueue], [1, 2, 3]);
  r.page.TTS_PRELOAD_COUNT = -1;
  r.fields['tts-engine'].value = 'gptsovits';
  r.page.onTTSEngineChange();
  r.page.enqueueMoreFetches();
  assert.deepEqual([...r.page.ttsFetchQueue], [1, 2, 3, 4, 5, 6, 7]);
  r.fields['tts-engine'].value = 'mimo';
  r.page.TTS_PRELOAD_COUNT = 0;
  r.page.enqueueMoreFetches();
  assert.deepEqual([...r.page.ttsFetchQueue], [1]);
});

test('changing preload during playback trims only unstarted requests and respects the new limit', async () => {
  const r = reader({ default_engine: 'gptsovits' });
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

test('MiMo preview text stays out of speech settings and resets to the example when cleared or closed', async () => {
  for (const lan of [false, true]) {
    const r = previewReader();
    r.page.SERVER_TTS_CONFIG.lan = lan;
    const input = r.fields['mimo-preview-text'];
    const preview = () => r.page.previewMimo(r.fields['mimo-preview']);
    const params = r.settings.getParams();
    input.value = '  只试听这句话。  ';
    r.page.onMimoPreviewInput();
    r.settings.save();
    assert.equal(r.cloud.length, 0);
    assert.equal(r.settings.getParams(), params);
    assert.doesNotMatch([...r.storage.values()].join(''), /只试听这句话/);
    await preview();
    assert.equal(r.cloud[0].text, '只试听这句话。');
    assert.equal(r.cloud[0].preload, true);
    r.page.resetMimoPreviewText();
    assert.equal(input.value, '');
    assert.equal(r.fields['mimo-save-design'].disabled, true);
    await preview();
    assert.match(r.cloud[1].text, /你好，欢迎使用朗读功能/);
    r.sources[1].onended();
    input.value = '字'.repeat(121);
    await preview();
    assert.equal(r.cloud.length, 2);
    assert.match(r.fields['settings-status'].textContent, /120/);
    r.fields['mimo-preview-options'].open = true;
    r.page.closeMimoPreview();
    assert.equal(input.value, '');
    assert.equal(r.fields['mimo-preview-options'].open, false);
  }
});

test('changing a pending MiMo preview text cancels that request and never enables saving its old recording', async () => {
  const r = previewReader();
  let finish;
  r.page.TTS.fetchAudioViaWorker = () => new Promise(resolve => { finish = resolve; });
  const pending = r.page.previewMimo(r.fields['mimo-preview']);
  await new Promise(resolve => setImmediate(resolve));
  r.fields['mimo-preview-text'].value = '新文案';
  r.page.onMimoPreviewInput();
  finish(new Blob(['old recording']));
  await pending;
  await r.settings.saveMimoDesign();
  assert.equal(r.sources.length, 0);
  assert.equal(r.fields['mimo-save-design'].disabled, true);
  assert.equal(r.requests.length, 0);
});
