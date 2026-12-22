const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../static/js/notes-backup.js'), 'utf8');
const raw = ' {\r\n  "format": "reader3.annotations", "rows": [1.200, "\\u4e66"]\r\n}\n';
const preview = '/api/annotations/restore/preview';
const apply = '/api/annotations/restore/apply';
const plan = { books: 2, total: 6, added: 3, duplicates: 2, conflicts: 1, token: 'a'.repeat(64) };
const tick = () => new Promise(resolve => setImmediate(resolve));

function setup(responses = [], decision = true) {
  const panel = new EventTarget();
  const requests = [], prompts = [], links = [], downloads = [], restored = [], released = [];
  const status = { classList: new Set() };
  status.classList.remove = status.classList.delete;
  panel.addEventListener('restored', event => restored.push(event.type));
  const choose = {}, download = {}, file = { click() { assert.equal(file.value, ''); } };
  const fields = {
    'notebook-panel': panel, 'backup-download': download, 'backup-choose': choose,
    'backup-file': file, 'backup-status': status,
  };
  const page = {
    Event,
    document: {
      getElementById: id => fields[id],
      body: { append(link) { links.push(link); } },
      createElement(tag) {
        assert.equal(tag, 'a');
        return {
          click() { downloads.push({ name: this.download, href: this.href }); },
          remove() { links.splice(links.indexOf(this), 1); },
        };
      },
    },
    URL: {
      createObjectURL(blob) { page.blob = blob; return 'blob:snapshot'; },
      revokeObjectURL(url) { released.push(url); },
    },
    setTimeout(callback) { page.release = callback; },
    Dialogs: { confirm(options) { prompts.push(options); return decision; } },
    async fetch(url, options) {
      requests.push({ url, ...options });
      const { code = 200, json, disposition, blob } = await responses.shift();
      return {
        ok: code === 200, status: code, json: async () => json, blob: async () => blob,
        headers: { get: name => name === 'Content-Disposition' ? disposition : null },
      };
    },
  };
  page.window = page;
  vm.runInNewContext(source, page);
  return {
    page, requests, prompts, links, downloads, restored, released, status, choose, download, file,
    close() { panel.dispatchEvent(new Event('close')); },
    select(text = raw) {
      choose.onclick();
      file.value = 'test.json';
      file.files = [{ text: async () => text }];
      return file.onchange();
    },
  };
}

test('invalid files fail locally before any data is submitted', async () => {
  const ui = setup();
  for (const text of ['{', 'null', '# 读书笔记', '{"format":"other"}']) {
    await ui.select(text);
    assert.match(ui.status.textContent, /Reader3.*JSON/);
    assert.ok(ui.status.classList.has('error'));
    assert.equal(ui.choose.disabled, false);
  }
  assert.deepEqual(ui.requests, []);
  assert.deepEqual(ui.prompts, []);
});

test('cancelling after the summary never applies the backup', async () => {
  const ui = setup([{ json: plan }], false);
  await ui.select();
  assert.deepEqual(ui.requests.map(r => r.url), [preview]);
  assert.equal(ui.prompts.length, 1);
  assert.match(ui.prompts[0].message, /2 本书.*6 条.*恢复 3 条.*重复 2 条.*冲突 1 条.*保留/);
  assert.match(ui.status.textContent, /取消/);
  assert.deepEqual(ui.restored, []);
});

test('a preview with only duplicate and conflicting notes needs no confirmation or write', async () => {
  const ui = setup([{ json: { ...plan, added: 0, duplicates: 5 } }]);
  await ui.select();
  assert.deepEqual(ui.requests.map(r => r.url), [preview]);
  assert.deepEqual(ui.prompts, []);
  assert.match(ui.status.textContent, /恢复 0 条.*重复 5 条.*冲突 1 条/);
  assert.deepEqual(ui.restored, []);
});

test('only confirmation submits the exact original JSON and preview token, once', async () => {
  let accept;
  const ui = setup([{ json: plan }, { json: { added: 3 } }], new Promise(resolve => { accept = resolve; }));
  const pending = ui.select();
  await tick();
  assert.equal(ui.choose.disabled, true);
  assert.equal(ui.download.disabled, true);
  assert.equal(ui.prompts.length, 1);
  await ui.file.onchange();
  await ui.download.onclick();
  assert.equal(ui.requests.length, 1);
  accept(true);
  await pending;
  assert.deepEqual(ui.requests.map(r => r.url), [preview, apply]);
  assert.ok(ui.requests.every(r => r.method === 'POST' && r.headers['Content-Type'] === 'application/json'));
  assert.equal(ui.requests[0].body, '{"backup":' + raw + '}');
  assert.equal(ui.requests[1].body, '{"backup":' + raw + ',"token":"' + plan.token + '"}');
  assert.deepEqual(ui.restored, ['restored']);
  assert.match(ui.status.textContent, /已恢复 3 条/);
  assert.equal(ui.choose.disabled, false);
  assert.equal(ui.download.disabled, false);
});

test('a 409 requires a new selection, preview token and confirmation before retrying', async () => {
  const next = { ...plan, token: 'b'.repeat(64) };
  const ui = setup([
    { json: plan }, { code: 409, json: { detail: '记录已变化，请重新预览' } },
    { json: next }, { json: { added: 3 } },
  ]);
  await ui.select();
  assert.deepEqual(ui.requests.map(r => r.url), [preview, apply]);
  assert.match(ui.status.textContent, /重新预览/);
  assert.ok(ui.status.classList.has('error'));
  assert.equal(ui.choose.disabled, false);
  assert.deepEqual(ui.restored, []);
  await ui.select();
  assert.deepEqual(ui.requests.map(r => r.url), [preview, apply, preview, apply]);
  assert.equal(ui.prompts.length, 2);
  assert.equal(JSON.parse(ui.requests[3].body).token, next.token);
  assert.equal(ui.status.classList.has('error'), false);
  assert.deepEqual(ui.restored, ['restored']);
});

test('closing the notebook discards an in-flight preview and clears the file picker', async () => {
  let finish;
  const ui = setup([new Promise(resolve => { finish = resolve; })]);
  const pending = ui.select();
  await tick();
  assert.equal(ui.requests.length, 1);
  ui.close();
  finish({ json: plan });
  await pending;
  assert.equal(ui.file.value, '');
  assert.equal(ui.status.textContent, '');
  assert.deepEqual(ui.requests.map(r => r.url), [preview]);
  assert.deepEqual(ui.prompts, []);
  assert.deepEqual(ui.restored, []);
});

test('an error from a closed preview does not leak into the reopened panel', async () => {
  let finish;
  const ui = setup([new Promise(resolve => { finish = resolve; })]);
  const pending = ui.select();
  await tick();
  ui.close();
  finish({ code: 409, json: { detail: '记录已变化，请重新预览' } });
  await pending;
  assert.equal(ui.status.textContent, '');
  assert.equal(ui.choose.disabled, false);
});

test('closing during confirmation invalidates an otherwise accepted restore', async () => {
  let accept;
  const ui = setup([{ json: plan }], new Promise(resolve => { accept = resolve; }));
  const pending = ui.select();
  await tick();
  assert.equal(ui.prompts.length, 1);
  ui.close();
  accept(true);
  await pending;
  assert.equal(ui.status.textContent, '');
  assert.deepEqual(ui.requests.map(r => r.url), [preview]);
  assert.deepEqual(ui.restored, []);
});

test('download uses the original blob and safe attachment filename, then releases its URL', async () => {
  const name = 'reader3-annotations-2026-12-21.json';
  for (const filename of [name, '../unsafe.html']) {
    const blob = new Blob([raw], { type: 'application/json' });
    const ui = setup([{ disposition: 'attachment; filename="' + filename + '"', blob }]);
    await ui.download.onclick();
    assert.deepEqual(ui.requests, [{ url: '/api/annotations/backup', cache: 'no-store' }]);
    assert.equal(ui.page.blob, blob);
    assert.deepEqual(ui.downloads, [{ name: filename === name ? name : 'reader3-annotations.json', href: 'blob:snapshot' }]);
    assert.deepEqual(ui.links, []);
    assert.match(ui.status.textContent, /下载.*笔记/);
    assert.deepEqual(ui.released, []);
    ui.page.release();
    assert.deepEqual(ui.released, ['blob:snapshot']);
  }
});
