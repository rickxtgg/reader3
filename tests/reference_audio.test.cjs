const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const readerScript = readFileSync(path.join(__dirname, '../static/js/reader.js'), 'utf8');
function section(start, end) {
  const a = readerScript.indexOf(start), b = end ? readerScript.indexOf(end, a) : readerScript.length;
  assert.ok(a >= 0 && b > a);
  return readerScript.slice(a, b);
}

const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });

function reader(saved = []) {
  const fields = new Map(), messages = [];
  function control(id) {
    if (!fields.has(id)) {
      fields.set(id, {
        value: '', checked: false, style: {}, options: [], selectedIndex: 0,
        set innerHTML(value) { this.options = [{ value: '' }]; },
        appendChild(option) { this.options.push(option); },
      });
    }
    return fields.get(id);
  }
  const page = {
    URLSearchParams, SERVER_SAVED_REFS: saved, RESUME_PARAM: null,
    control, messages, Dialogs: { prompt: () => 'Sample', confirm: () => true },
    document: { getElementById: control, createElement: () => ({ dataset: {} }) },
    saveTTSSettings: () => true, showMessage(...args) { messages.push(args); },
    setTimeout() {}, loadTrainedModels() {}, console: { error() {}, log() {} },
  };
  page.window = page;
  vm.runInNewContext([
    section('async function readTTSResponse(', 'function loadTTSSettings('),
    section('async function loadIndexTTSUploadedAudios('),
  ].join('\n'), page);
  return page;
}

test('a blank transcript clears the old text and deletion specifies the selected variant', async () => {
  const path = 'reference & #1.wav';
  const page = reader([{ path, prompt: 'first' }, { path, prompt: '' }]);
  page.addDirRef(path, 'ignored duplicate');
  const select = page.control('gptsovits-ref-list');
  assert.equal(select.options.length, 3);
  page.control('gptsovits-prompt').value = 'previous';
  select.selectedIndex = 2;
  page.selectRefAudio(path);
  assert.equal(page.control('gptsovits-prompt').value, '');
  let query;
  page.fetch = async url => {
    query = new URL(url, 'http://localhost').searchParams;
    return response({ success: true, refs: [{ path, prompt: 'first' }] });
  };
  await page.deleteSelectedSavedRef();
  assert.equal(query.get('path'), path);
  assert.equal(query.get('prompt'), '');
  assert.equal(select.options[1].dataset.prompt, 'first');
});

test('a late directory response or unsuccessful replacement keeps the chosen file', async () => {
  const page = reader();
  let finish;
  page.fetch = () => new Promise(resolve => { finish = resolve; });
  const old = page.loadRefAudioDirFromConfig();
  page.addDirRef('manual.wav', 'manual');
  finish(response({ dir_path: 'old', files: [{ path: 'old.wav' }] }));
  await old;
  page.fetch = async () => response({ detail: 'missing directory' }, 400);
  await page.browseRefAudioDir();
  assert.equal(page.control('gptsovits-ref-list').options[1].value, 'manual.wav');
  assert.match(page.messages[0][1], /missing directory/);
});

test('a browser folder on a separate speech host stays usable without replacing the saved directory', async () => {
  const page = reader();
  page.fetch = async () => response({ dir_path: '/saved', files: [] });
  await page.loadRefAudioDirFromConfig();
  const defaults = [];
  page.showDirectoryPicker = async () => ({
    name: 'voices',
    async *values() {
      yield { kind: 'file', name: 'voice.AAC' };
      yield { kind: 'directory', name: 'folder.wav' };
      yield { kind: 'file', name: 'ignore.txt' };
    },
  });
  page.Dialogs.prompt = ({ value }) => {
    defaults.push(value);
    return '"/remote/voices/"';
  };
  page.fetch = async () => response({ detail: 'unknown path' }, 400);
  await page.browseRefAudioDir();
  const options = page.control('gptsovits-ref-list').options;
  assert.equal(options.length, 2);
  assert.equal(options[1].value, '/remote/voices/voice.AAC');
  assert.equal(options[1].dataset.prompt, 'voice');
  assert.equal(page.messages[0][0], 'warn');
  await page.browseRefAudioDir();
  assert.deepEqual(defaults, ['/saved', '/saved']);
});

test('failed preset requests and rejected control commands never report success', async () => {
  const page = reader();
  page.control('indextts-url').value = 'http://tts.test';
  page.fetch = async () => response({ detail: 'disk full' }, 500);
  await page.saveIndexTTSPreset();
  await page.loadIndexTTSPresets();
  page.fetch = async () => response({ success: false, message: 'offline' });
  await page.indexttsControl('restart');
  await page.gptsovitsControl('exit');
  assert.deepEqual(page.messages.map(([kind]) => kind), ['error', 'error', 'warn', 'warn']);
  assert.match(page.messages[0][1], /disk full/);
  assert.match(page.messages[3][1], /offline/);
});

test('cancelling a service action or preset prompt never sends a request', async () => {
  const page = reader();
  const calls = [];
  page.fetch = async url => { calls.push(url); return response({ success: true }); };
  page.Dialogs = { prompt: async () => null, confirm: async () => false };
  await page.saveIndexTTSPreset();
  await page.indexttsControl('exit');
  await page.gptsovitsControl('exit');
  assert.deepEqual(calls, []);
  assert.deepEqual(page.messages, []);
});

test('presets retain zero values, random sampling and the emotion text toggle', async () => {
  const page = reader();
  page._indextts_presets = [{
    name: 'Sample', emo_weight: 0, interval_silence: 0, top_k: 0, top_p: 0,
    emo_random: true, use_emo_text: true, do_sample: false,
  }];
  const expected = page._indextts_presets[0];
  page.loadIndexTTSPreset('Sample');
  let submitted;
  page.control('indextts-url').value = 'http://tts.test';
  page.fetch = async (url, options) => {
    if (!options) return response([]);
    submitted = JSON.parse(options.body);
    return response({ message: 'success' });
  };
  await page.saveIndexTTSPreset();
  for (const [name, value] of Object.entries(expected)) {
    assert.equal(submitted[name], value);
  }
});
