const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = readFileSync(path.join(__dirname, '../templates/library.html'), 'utf8');
const script = html.slice(html.indexOf('async function retryImportJob('), html.indexOf('function updateProgressBars()'));
const response = (data, ok = true) => ({ ok, json: async () => data });

function library() {
  const list = {
    rows: [],
    appendChild(item) { this.rows.push(item); },
    set innerHTML(value) { this.rows = value ? [value] : []; },
  };
  const fields = {
    'trash-section': { open: true }, 'clear-trash': {},
    'trash-list': list,
    'trash-warning': { textContent: '' },
  };
  const page = {
    fields, messages: [], reloads: 0, refreshes: 0, cardsNeedRefresh: false,
    reads: 0, writes: 0, Dialogs: { confirm: () => true },
    location: { reload() { page.reloads++; } },
    showMessage(...args) { page.messages.push(args); },
    refreshJobs() { page.refreshes++; },
    document: {
      getElementById: key => fields[key],
      querySelectorAll: () => ['a', 'b'].map(id => ({
        checked: true, getAttribute: key => key === 'data-id' ? id : 'shelf',
      })),
      createElement: () => ({ style: {}, appendChild() {}, addEventListener() {} }),
    },
    async fetch(url, options) {
      if (url === '/api/books/trash') {
        page.reads++;
        return page.read?.() || response({ items: [], revision: 'current' });
      }
      page.writes++;
      page.written = { url, body: JSON.parse(options.body) };
      return page.write();
    },
  };
  page.window = page;
  vm.runInNewContext(script, page);
  return page;
}

test('partial deletion reports the failed items and updates the cards and open trash', async () => {
  const page = library();
  page.write = () => response({ success: false, removed: ['a'], errors: ['b locked'] });
  await page.deleteSelected();
  assert.equal(page.reloads, 0);
  assert.equal(page.refreshes, 1);
  assert.equal(page.cardsNeedRefresh, true);
  assert.equal(page.reads, 1);
  assert.equal(page.messages[0][0], 'warn');
  assert.match(page.messages[0][1], /1.*b locked/);
});

test('a failed trash read never renders an empty folder and later success clears the warning', async () => {
  const page = library();
  page.read = () => response({ detail: 'index unavailable' }, false);
  await page.loadTrash();
  assert.equal(page.fields['trash-list'].rows.length, 0);
  assert.match(page.fields['trash-warning'].textContent, /index unavailable/);
  page.read = () => response({ items: [{ key: 'x', id: 'book' }], revision: 'book' });
  await page.loadTrash();
  assert.equal(page.fields['trash-warning'].textContent, '');
  assert.equal(page.fields['trash-list'].rows.length, 1);
});

test('after partial clearing, an older pending list cannot bring deleted rows back', async () => {
  const page = library();
  await page.loadTrash();
  let old;
  page.read = () => new Promise(resolve => { old = resolve; });
  const reading = page.loadTrash();
  page.read = () => response({ items: [{ key: 'x', id: 'locked' }], revision: 'remaining' });
  page.write = () => response({ detail: 'locked' }, false);
  await page.clearTrash();
  old(response({ items: [{ id: 'gone' }, { id: 'locked' }], revision: 'old' }));
  await reading;
  assert.equal(page.reads, 3);
  assert.equal(page.written.url, '/api/books/trash/clear?revision=current');
  assert.equal(page.fields['trash-list'].rows.length, 1);
  assert.match(page.messages[0][1], /locked/);
});

test('double restore submits once and displays the alternate restored folder', async () => {
  const page = library();
  await page.loadTrash();
  let release;
  page.write = () => new Promise(resolve => { release = resolve; });
  const first = page.restoreTrash('key');
  const second = page.restoreTrash('key');
  assert.equal(page.writes, 1);
  release(response({ success: true, id: 'book_restored_data' }));
  await Promise.all([first, second]);
  assert.equal(page.reloads, 0);
  assert.equal(page.refreshes, 1);
  assert.equal(page.reads, 2);
  assert.equal(page.written.url, '/api/books/trash/restore?revision=current');
  assert.match(page.messages[0][1], /book_restored_data/);
});

test('clearing requires a successfully loaded snapshot and ignores buttons from old rows', async () => {
  const page = library();
  await page.clearTrash();
  await page.loadTrash();
  await page.restoreTrash('key', 'outdated');
  page.read = () => response({ detail: 'unavailable' }, false);
  await page.loadTrash();
  await page.clearTrash();
  assert.equal(page.writes, 0);
});

test('canceling move or clear never writes to the library', async () => {
  const page = library();
  page.Dialogs.confirm = async () => false;
  await page.loadTrash();
  await page.deleteSelected();
  await page.clearTrash();
  assert.equal(page.writes, 0);
});

test('a pending clear cannot delete a newer backup snapshot', async () => {
  const page = library();
  await page.loadTrash();
  let accept;
  page.Dialogs.confirm = () => new Promise(resolve => { accept = resolve; });
  const pending = page.clearTrash();
  page.read = () => response({ items: [{ id: 'new' }], revision: 'newer' });
  await page.loadTrash();
  accept(true);
  await pending;
  assert.equal(page.writes, 0);
  assert.match(page.messages.at(-1)[1], /重新确认/);
});
