const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../static/js/disk-cache.js'), 'utf8');
const MB = 1024 ** 2;
const stats = { count: 8, total_size: 4 * MB, max_mb: 0 };
const options = { max_mb: 3, older_days: 7 };
const plan = { ...stats, ...options, remove_count: 2, remove_size: MB, token: 'a'.repeat(64) };
const applied = { ...plan, success: true, count: 6, total_size: 3 * MB };

function panel(responses, decision = true) {
  const requests = [], confirmations = [], classes = new Set();
  const fields = {
    cache: { open: false, addEventListener(type, handler) { this[type] = handler; } },
    size: {}, count: {}, refresh: {}, days: { disabled: true }, preview: { disabled: true },
    status: { classList: { add: name => classes.add(name), remove: name => classes.delete(name) } },
    limit: {
      disabled: true, reportValidity: () => true,
      get valueAsNumber() { return Number(this.value); },
    },
  };
  const page = {
    document: { getElementById: id => fields[id.replace(/^disk-/, '')] },
    Dialogs: { async confirm(dialog) { confirmations.push(dialog); return decision; } },
    async fetch(url, init) {
      requests.push({
        url, method: init.method || 'GET', cache: init.cache,
        data: init.body ? JSON.parse(init.body) : undefined,
      });
      const { code = 200, ...body } = responses.shift();
      return { status: code, ok: code === 200, json: async () => body };
    },
  };
  page.window = page;
  vm.runInNewContext(source, page);
  return {
    ...fields, requests, confirmations, classes,
    async open() {
      fields.cache.open = true;
      await fields.cache.toggle();
      fields.limit.value = String(options.max_mb);
      fields.days.value = String(options.older_days);
    },
  };
}

test('disk cache preview can be cancelled without applying the limit or cleanup', async () => {
  const ui = panel([stats, plan], false);
  await ui.open();
  await ui.preview.onclick();
  assert.deepEqual(ui.requests.map(r => r.url), ['/api/tts/cache/stats', '/api/tts/cache/preview']);
  assert.equal(ui.requests[1].method, 'POST');
  assert.deepEqual(ui.requests[1].data, options);
  assert.equal(ui.confirmations.length, 1);
  assert.equal(ui.confirmations[0].danger, true);
  assert.match(ui.confirmations[0].message, /2 条.*1\.00 MB.*3\.00 MB/);
  assert.match(ui.status.textContent, /已取消/);
  assert.match(ui.count.textContent, /8 条.*不限/);
  assert.equal(ui.preview.disabled, false);
});

test('confirmation applies the exact preview once and clears the one-time age filter', async () => {
  let accept;
  const ui = panel([stats, plan, applied], new Promise(resolve => { accept = resolve; }));
  await ui.open();
  const pending = ui.preview.onclick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ui.confirmations.length, 1);
  assert.ok([ui.limit, ui.days, ui.preview, ui.refresh].every(item => item.disabled));
  await ui.preview.onclick();
  assert.equal(ui.requests.length, 2);
  accept(true);
  await pending;
  assert.equal(ui.requests.length, 3);
  assert.equal(ui.requests[2].url, '/api/tts/cache/apply');
  assert.equal(ui.requests[2].method, 'POST');
  assert.deepEqual(ui.requests[2].data, { ...options, token: plan.token });
  assert.equal(ui.days.value, '0');
  assert.equal(ui.size.textContent, '3.00 MB');
  assert.match(ui.count.textContent, /6 条.*3 MB/);
  assert.ok([ui.limit, ui.days, ui.preview, ui.refresh].every(item => !item.disabled));
});

test('stale preview is never replayed automatically and retry requires fresh confirmation', async () => {
  const next = { ...plan, token: 'b'.repeat(64) };
  const ui = panel([stats, plan, { code: 409 }, next, applied]);
  await ui.open();
  await ui.preview.onclick();
  assert.ok(ui.classes.has('error'));
  assert.match(ui.status.textContent, /重新预览/);
  assert.equal(ui.requests.length, 3);
  assert.equal(ui.confirmations.length, 1);
  assert.equal(ui.size.textContent, '4.00 MB');
  assert.equal(ui.days.value, '7');
  assert.equal(ui.preview.disabled, false);
  await ui.preview.onclick();
  assert.deepEqual(ui.requests.slice(3).map(r => r.url), ['/api/tts/cache/preview', '/api/tts/cache/apply']);
  assert.deepEqual(ui.requests[4].data, { ...options, token: next.token });
  assert.equal(ui.confirmations.length, 2);
  assert.equal(ui.classes.has('error'), false);
});

test('closed cache section stays idle and failed initial statistics can be retried', async () => {
  const ui = panel([{ code: 503, detail: '暂时不可用' }, stats]);
  await ui.cache.toggle();
  assert.equal(ui.requests.length, 0);
  ui.cache.open = true;
  await ui.cache.toggle();
  assert.equal(ui.size.textContent, '读取失败');
  assert.ok(ui.classes.has('error'));
  assert.ok([ui.limit, ui.days, ui.preview].every(item => item.disabled));
  assert.equal(ui.refresh.disabled, false);
  await ui.refresh.onclick();
  assert.equal(ui.requests.length, 2);
  assert.ok(ui.requests.every(r => r.method === 'GET' && r.cache === 'no-store'));
  assert.equal(ui.size.textContent, '4.00 MB');
  assert.ok([ui.limit, ui.days, ui.preview].every(item => !item.disabled));
  assert.equal(ui.classes.has('error'), false);
});
