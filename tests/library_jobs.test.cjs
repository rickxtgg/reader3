const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = readFileSync(path.join(__dirname, '../templates/library.html'), 'utf8');
const script = html.slice(html.indexOf('const JOB_POLL_INTERVAL_MS'), html.lastIndexOf('</script>'));
const settle = () => new Promise(resolve => setImmediate(resolve));

function element(tag) {
  return {
    tag, style: {}, dataset: {}, children: [],
    set innerHTML(value) { this.children = value ? [value] : []; },
    get innerHTML() { return this.children.join(''); },
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.append(child); },
    addEventListener(type, listener) { this[type] = listener; },
  };
}

function shelf(revision, checked, directory = 'a') {
  const box = { checked, dataset: { dir: directory, id: 'book', progressKey: '/shelf|book' } };
  return {
    box, dataset: { libraryRevision: String(revision) },
    querySelectorAll: selector => selector.includes(':checked') && !box.checked ? [] : [box],
  };
}

async function library(jobs = [], revision = 0, lan = false) {
  const fields = new Map();
  const timers = [];
  function cards(checked) {
    const grid = shelf(app.snapshot.library_revision, checked, app.directory);
    grid.replaceWith = next => fields.set('book-cards', next);
    return grid;
  }
  function directories() {
    return {
      path: app.directory,
      replaceWith: next => fields.set('dir-list', next),
    };
  }
  const app = {
    messages: [], jobReads: 0, cardReads: 0, resumes: 0, reloads: 0, retries: 0,
    snapshot: { jobs, library_revision: revision },
    FormData: MapForm, location: { reload() { app.reloads++; } }, Dialogs: { confirm: () => true },
    addEventListener(event, fn) { app[event] = fn; },
    clearInterval() { app.tick = null; },
    setTimeout(fn) { timers.push(fn); },
    setInterval(fn) { app.tick = fn; return 1; },
    finishTimers() { timers.splice(0).forEach(fn => fn()); },
    ReadingPosition: { refreshShelf() { app.resumes++; } },
    DOMParser: class {
      parseFromString() {
        return { getElementById: id => id === 'book-cards' ? cards(false) : directories() };
      }
    },
    document: {
      querySelectorAll: () => [], createElement: element,
      getElementById(id) {
        if (lan && ['import-files', 'import-dir', 'job-list', 'trash-section'].includes(id)) return null;
        if (!fields.has(id)) fields.set(id, element(id));
        return fields.get(id);
      },
    },
    async fetch(url, options) {
      if (url === '/api/import/jobs') {
        app.jobReads++;
        if (app.jobResponse) return app.jobResponse();
        return { ok: true, json: async () => app.snapshot };
      }
      if (url === '/') {
        app.cardReads++;
        if (app.cardResponse) return app.cardResponse();
        return { ok: true, text: async () => 'shelf' };
      }
      if (url.includes('/retry')) {
        app.retries++;
        if (app.retryResponse) return app.retryResponse();
        return { ok: true, json: async () => ({ success: true }) };
      }
      if (url.includes('/scan-config')) return { ok: true, json: async () => app.scan };
      if (url.includes('/upload-books')) {
        if (app.onUpload) return app.onUpload(options);
        return { ok: true, json: async () => app.upload };
      }
      if (url === '/api/config/remove-directory') return app.remove(options);
      if (url === '/api/config/advanced') return app.advanced(options);
      throw new Error('unexpected request ' + url);
    },
  };
  app.window = app;
  app.get = app.document.getElementById;
  fields.set('book-cards', cards(true));
  fields.set('dir-list', directories());
  fields.set('trash-section', { open: false });
  vm.runInNewContext(script, app);
  app.showMessage = (...args) => app.messages.push(args);
  await settle();
  return app;
}

class MapForm extends Map {
  append(key, value) {
    if (!this.has(key)) this.set(key, []);
    this.get(key).push(value);
  }
  getAll(key) { return this.get(key) || []; }
}

test('the paired shelf skips job polling even when restored from browser history', async () => {
  const app = await library([], 0, true);
  assert.equal(app.jobReads, 0);
  assert.equal(app.tick, undefined);
  app.pagehide();
  app.pageshow({ persisted: true });
  assert.equal(app.jobReads, 0);
  assert.equal(app.tick, null);
});

test('a fast upload refreshes the shelf once without losing selections, errors or resume links', async () => {
  const app = await library();
  app.upload = { jobs: ['new'], errors: ['broken.epub'] };
  app.snapshot = { jobs: [{ id: 'new', status: 'done' }], library_revision: 1 };
  await app.uploadBooks({ target: { files: [{ name: 'book.epub' }] } });
  await settle();
  await app.refreshJobs();
  app.finishTimers();
  assert.equal(app.cardReads, 1);
  assert.equal(app.reloads, 0);
  assert.equal(app.get('book-cards').box.checked, true);
  assert.equal(app.resumes, 1);
  assert.equal(app.messages[0][0], 'warn');
  assert.match(app.messages[0][1], /broken.epub/);
});

test('historical successes must not trigger a refresh when the current batch fails', async () => {
  const app = await library([{ id: 'old', status: 'done' }, { id: 'now', status: 'queued' }], 5);
  app.snapshot.jobs[1].status = 'error';
  await app.refreshJobs();
  app.finishTimers();
  assert.equal(app.reloads + app.cardReads, 0);
});

test('running jobs do not inflate queued counts and retry follows the server capability', async () => {
  const app = await library([
    { id: 'a', status: 'queued', running: true }, { id: 'b', status: 'queued' },
    { id: 'gone', status: 'error', can_retry: false },
    { id: 'skip', status: 'skipped', can_retry: true },
  ]);
  const [summary, , , gone, skip] = app.get('job-list').children;
  assert.match(summary.textContent, /正在导入 1 本.*排队 1 本/);
  assert.ok(!gone.children.some(el => el.tag === 'button'));
  const button = skip.children.find(el => el.tag === 'button');
  assert.ok(button);
  let resolve;
  app.retryResponse = () => new Promise(done => { resolve = done; });
  button.click();
  button.click();
  assert.equal(app.retries, 1);
  app.snapshot = { jobs: [{ id: 'skip', status: 'done' }], library_revision: 1 };
  resolve({ ok: true, json: async () => ({ success: true }) });
  await settle();
  assert.equal(app.cardReads, 1);
});

test('an overlapping user refresh is coalesced and a failed poll keeps the previous rows', async () => {
  const app = await library([{ id: 'a', status: 'queued' }]);
  const list = app.get('job-list');
  const existing = list.children.at(-1);
  let resolve;
  app.jobResponse = () => new Promise(done => { resolve = done; });
  const polling = app.refreshJobs();
  app.tick();
  app.refreshJobs();
  assert.equal(app.jobReads, 2);
  app.jobResponse = () => ({ ok: false, status: 503, json: async () => ({}) });
  resolve(await app.jobResponse());
  await polling;
  await settle();
  assert.equal(app.jobReads, 3);
  assert.equal(list.children.at(-1), existing);
  assert.match(app.get('job-warning').textContent, /503/);
  app.jobResponse = null;
  await app.refreshJobs();
  assert.equal(app.get('job-warning').textContent, '');
});

test('partial scan reports failures and updates only the book cards', async () => {
  const app = await library();
  app.scan = { added: [{ id: 'new' }], errors: ['bad index'] };
  await app.scanConfigImport();
  await settle();
  app.finishTimers();
  assert.equal(app.cardReads, 1);
  assert.equal(app.reloads, 0);
  assert.equal(app.messages.at(-1)[0], 'warn');
  assert.match(app.messages.at(-1)[1], /bad index/);
});

test('a restored page catches compacted jobs and retries transient card failures', async () => {
  const app = await library([], 3);
  app.pagehide();
  assert.equal(app.tick, null);
  app.snapshot = { jobs: [], library_revision: 4 };
  app.cardResponse = () => ({ ok: false, status: 503 });
  app.pageshow({ persisted: true });
  await settle();
  assert.equal(app.cardReads, 1);
  assert.match(app.get('job-warning').textContent, /503/);
  assert.equal(app.get('book-cards').dataset.libraryRevision, '3');
  app.cardResponse = null;
  app.tick();
  await settle();
  assert.equal(app.get('book-cards').dataset.libraryRevision, '4');
  assert.equal(app.get('job-warning').textContent, '');
  assert.equal(app.cardReads, 2);
});

test('completed imports and directory changes reach the shelf even while another job is queued', async () => {
  const app = await library([{ id: 'next', status: 'queued' }]);
  app.snapshot.library_revision = 1;
  app.directory = '/shelf';
  await app.refreshJobs();
  assert.equal(app.cardReads, 1);
  assert.equal(app.get('dir-list').path, '/shelf');
  assert.equal(app.get('book-cards').box.checked, true);
  await app.refreshJobs();
  assert.equal(app.cardReads, 1);
  app.snapshot.library_revision = 2;
  await app.refreshJobs();
  assert.equal(app.cardReads, 2);
});

test('going back synchronizes jobs immediately and ignores replies from before navigation', async () => {
  const app = await library();
  let release;
  app.jobResponse = () => new Promise(resolve => { release = resolve; });
  const reading = app.refreshJobs();
  app.pagehide();
  app.jobResponse = null;
  app.snapshot = { jobs: [{ status: 'done' }], library_revision: 6 };
  app.pageshow({ persisted: true });
  await settle();
  assert.equal(app.get('book-cards').dataset.libraryRevision, '6');
  release({ ok: false, status: 503 });
  await reading;
  assert.equal(app.get('job-warning').textContent, '');
  assert.equal(app.cardReads, 1);
});

test('a manual scan finding no remaining books still refreshes the visible shelf', async () => {
  const app = await library();
  app.scan = { added: [], errors: [] };
  await app.scanConfigImport();
  await settle();
  assert.equal(app.cardReads, 1);
});

test('removing a directory preserves an upload, unsaved form values and the active page', async () => {
  const app = await library();
  const requests = [];
  app.get('keep-index').checked = true;
  app.get('cfg-cache-max').value = '42';
  app.remove = ({ body }) => {
    requests.push(JSON.parse(body));
    return { ok: true, json: async () => ({ success: true }) };
  };
  await Promise.all([app.removeDirectory('old'), app.removeDirectory('old')]);
  await settle();
  assert.deepEqual(requests, [{ path: 'old', keep_index: true }]);
  assert.equal(app.reloads, 0);
  assert.equal(app.cardReads, 1);
  assert.equal(app.get('cfg-cache-max').value, '42');
});

test('cancelling directory removal leaves the shelf and its selections untouched', async () => {
  const app = await library();
  app.Dialogs.confirm = async () => false;
  await app.removeDirectory('old');
  await settle();
  assert.equal(app.messages.length, 0);
  assert.equal(app.cardReads, 0);
  assert.equal(app.get('book-cards').box.checked, true);
});

test('advanced settings submit changed fields only and never truncate the import retention limit', async () => {
  const app = await library();
  const requests = [];
  app.advanced = options => {
    if (options?.method === 'POST') {
      requests.push(JSON.parse(options.body));
      return { ok: true, json: async () => ({ success: true }) };
    }
    return { ok: true, json: async () => ({ import_jobs_max: 20, cache_max_books: 10, reading_progress_save_interval: 3 }) };
  };
  await app.loadAdvancedSettings();
  const input = app.get('cfg-import-max');
  input.value = '1.2';
  await app.saveAdvancedSettings();
  assert.deepEqual(requests, []);
  input.value = '1e3';
  await app.saveAdvancedSettings();
  assert.deepEqual(requests, [{ import_jobs_max: 1000 }]);
  await app.saveAdvancedSettings();
  assert.equal(requests.length, 1);
  app.get('cfg-cache-max').value = '0';
  await app.saveAdvancedSettings();
  assert.deepEqual(requests[1], { cache_max_books: 0 });
});

test('advanced settings survive reopening, overlapping saves and an old success notice', async () => {
  const app = await library();
  let release;
  let writes = 0;
  app.advanced = options => {
    if (options?.method !== 'POST') return { ok: true, json: async () => ({ import_jobs_max: 30 }) };
    writes++;
    return new Promise(resolve => { release = resolve; });
  };
  await app.loadAdvancedSettings();
  app.get('cfg-import-max').value = '10';
  await app.loadAdvancedSettings();
  assert.equal(app.get('cfg-import-max').value, '10');
  const saving = app.saveAdvancedSettings();
  app.saveAdvancedSettings();
  assert.equal(writes, 1);
  release({ ok: true, json: async () => ({ success: true }) });
  await saving;
  app.get('cfg-import-max').value = '15';
  app.advanced = () => ({ ok: false, json: async () => ({ detail: 'busy' }) });
  await app.saveAdvancedSettings();
  app.finishTimers();
  assert.match(app.get('advanced-settings-status').textContent, /busy/);
});

test('large folder uploads respect the multipart file limit and preserve accepted jobs on partial failure', async () => {
  const app = await library();
  const files = Array.from({ length: 1001 }, (_, i) => ({ name: i + '.epub' }));
  files.splice(50, 0, { name: 'extra.png' });
  app.get('sanitize-name').checked = true;
  const batches = [];
  app.onUpload = async ({ body }) => {
    const batch = body.getAll('files');
    batches.push(batch);
    assert.deepEqual(body.getAll('sanitize'), ['1']);
    app.get('sanitize-name').checked = false;
    if (batches.length === 1 && batch.length <= 1000) {
      return { ok: true, json: async () => ({ jobs: batch.map(f => f.name) }) };
    }
    return { ok: false, json: async () => ({ detail: 'disk full' }) };
  };
  await app.uploadBooks({ target: { files } });
  assert.deepEqual(batches.map(items => items.length), [1000, 1]);
  assert.deepEqual(batches.flat(), files.filter(f => f.name.endsWith('.epub')));
  assert.equal(app.messages.at(-1)[0], 'warn');
  assert.match(app.messages.at(-1)[1], /1000.*disk full/);
});

test('unconfirmed uploads and scans never report empty success', async () => {
  const app = await library();
  app.upload = { success: false, detail: 'unavailable' };
  app.scan = { success: false, detail: 'unavailable' };
  await app.uploadBooks({ target: { files: [{ name: 'test.epub' }] } });
  await app.scanConfigImport();
  assert.deepEqual(app.messages.map(([type]) => type), ['error', 'error']);
  assert.ok(app.messages.every(([, msg]) => msg.includes('unavailable')));
});

test('an import-job outage does not block card synchronization after a manual scan', async () => {
  const app = await library();
  app.jobResponse = () => ({ ok: false, status: 503 });
  app.scan = { added: [{ id: 'added' }], errors: [] };
  await app.scanConfigImport();
  await settle();
  assert.equal(app.cardReads, 1);
  assert.match(app.get('job-warning').textContent, /503/);
});
