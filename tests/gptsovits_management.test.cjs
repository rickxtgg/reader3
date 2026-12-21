const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const readerScript = readFileSync(path.join(__dirname, '../static/js/reader.js'), 'utf8');
const code = readerScript.slice(readerScript.indexOf('// GPT-SoVITS 模型预设选择'),
                                readerScript.indexOf('// 页面加载时尝试加载训练模型列表'));
const response = (data, status = 200) => ({ ok: status < 400, status, json: async () => data });

function reader() {
  const fields = new Map(), messages = [], switched = [];
  const control = id => {
    if (!fields.has(id)) fields.set(id, {
      value: '', options: [],
      set innerHTML(value) { this.options = []; },
      appendChild(entry) { this.options.push(entry); },
    });
    return fields.get(id);
  };
  const page = {
    control, messages, switched, ttsIsPlaying: false, URLSearchParams,
    document: { getElementById: control, createElement: () => ({}) },
    Settings: { markGPTModelChanged(url) { switched.push(url); } },
    saveTTSSettings() {}, showMessage(...args) { messages.push(args); },
    console: { log() {} },
  };
  page.window = page;
  vm.runInNewContext(code, page);
  return page;
}

test('only the latest model directory can populate the list, and invalid roots are reported', async () => {
  const page = reader();
  const dir = page.control('gptsovits-model-dir');
  const select = page.control('gptsovits-gpt-trained');
  const models = name => response({ gpt_models: [{ name, path: name }], sovits_models: [] });
  let finish;
  page.fetch = () => new Promise(resolve => { finish = resolve; });
  dir.value = 'one';
  const late = page.loadTrainedModels();
  dir.value = 'two';
  page.fetch = async () => models('new.ckpt');
  await page.loadTrainedModels();
  finish(models('old.ckpt'));
  await late;
  assert.deepEqual(select.options.map(item => item.value), ['new.ckpt']);
  dir.value = 'missing';
  page.fetch = async () => response({ detail: 'missing directory' }, 400);
  await page.loadTrainedModels();
  assert.equal(select.options.length, 0);
  assert.match(page.messages.at(-1)[1], /missing directory/);
});

test('different model folders with the same name do not reuse the previous path', async () => {
  const page = reader();
  const folders = ['/a/voices', '/b/voices'];
  page.Dialogs = { prompt: () => folders.shift() };
  page.showDirectoryPicker = async () => ({
    name: 'voices',
    isSameEntry: async () => false,
    async *values() { yield { kind: 'file', name: 'model.ckpt' }; },
  });
  await page.browseModelPath('gpt');
  await page.browseModelPath('gpt');
  assert.equal(page.control('gptsovits-gpt-path').value, '/b/voices/model.ckpt');
});

test('the model picker offers only eligible files and cancellation keeps the previous selection', async () => {
  const page = reader();
  const field = page.control('gptsovits-sovits-path');
  field.value = 'earlier.pth';
  page.showDirectoryPicker = async () => ({
    name: 'voices',
    async *values() {
      yield { kind: 'file', name: 'first.pth' };
      yield { kind: 'file', name: 'ignore.ckpt' };
      yield { kind: 'file', name: 'second.PTH' };
    },
  });
  let selected = null;
  const dialogs = [];
  page.Dialogs = { prompt: async options => {
    dialogs.push(options);
    return options.choices ? selected : '/models';
  }};
  await page.browseModelPath('sovits');
  assert.equal(field.value, 'earlier.pth');
  assert.deepEqual(Array.from(dialogs[1].choices), ['first.pth', 'second.PTH']);
  selected = 'second.PTH';
  await page.browseModelPath('sovits');
  assert.equal(field.value, '/models/second.PTH');
});

test('changing weights waits for playback to stop, ignores double clicks and updates cache only on success', async () => {
  const page = reader();
  page.control('gptsovits-url').value = 'http://speech.test';
  page.control('gptsovits-gpt-path').value = 'a #1.ckpt';
  page.control('gptsovits-sovits-path').value = 'voice.pth';
  page.ttsIsPlaying = true;
  let finish;
  const events = [];
  page.ttsStop = () => new Promise(resolve => { events.push('stop'); finish = resolve; });
  page.fetch = async url => {
    events.push(new URL(url, 'http://local').searchParams.get('weights_path'));
    return response({ success: true });
  };
  const change = page.setGPTWeights();
  await page.setGPTWeights();
  assert.deepEqual(events, ['stop']);
  page.ttsIsPlaying = false;
  finish();
  await change;
  assert.deepEqual(events, ['stop', 'a #1.ckpt']);
  assert.deepEqual(page.switched, ['http://speech.test']);
  page.fetch = async () => response({ detail: 'cannot load' }, 400);
  await page.setSoVITSWeights();
  assert.match(page.messages.at(-1)[1], /cannot load/);
  assert.equal(page.switched.length, 1);
  page.fetch = async () => response({ success: false, message: 'busy' });
  await page.setSoVITSWeights();
  assert.equal(page.switched.length, 1);
});
