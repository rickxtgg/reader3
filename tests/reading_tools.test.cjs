const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const script = readFileSync(path.join(__dirname, '../static/js/reading-tools.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const mark = { id: 'old', kind: 'highlight', chapter_index: 0, quote: '山谷', start: 1, end: 3 };
const created = { ...mark, id: 'new', quote: '星空', start: 4, end: 6 };
const bookmark = { ...mark, id: 'book', kind: 'bookmark' };

function setup(pending) {
  class Element {
    dataset = {};
    handlers = {};
    parts = {};
    style = {};
    classList = { toggle() {} };
    addEventListener(type, callback) { this.handlers[type] = callback; }
    querySelector(selector) { return this.parts[selector] ||= new Element(); }
    querySelectorAll() { return []; }
    replaceChildren(...children) { this.children = children; }
    showModal() { this.open = true; }
    setAttribute() {}
    getBoundingClientRect() { return { top: 100, bottom: 200, left: 20, width: 300 }; }
  }
  const document = new Element();
  const el = id => document.querySelector(id);
  document.getElementById = el;
  el('main').dataset = { chapterIndex: '0', currentHref: 'a.html' };
  el('study-pager').firstElementChild = new Element();
  el('study-pager').lastElementChild = new Element();
  for (const id of ['study-row', 'study-empty']) {
    el(id).content = { firstElementChild: { cloneNode: () => new Element() } };
  }
  const calls = [], painted = [], revealed = [], handlers = {};
  const page = {
    document, innerWidth: 600, TextJump: { take: () => pending }, AbortController,
    createTextAnchors: () => ({
      selection: () => ({ quote: '星空', start: 4, end: 6 }),
      paint: rows => painted.push(Array.from(rows, row => row.id)),
      locate: row => row.id, reveal: id => revealed.push(id),
    }),
    getSelection: () => ({ getRangeAt: () => new Element(), removeAllRanges() {} }),
    addEventListener(type, callback) { handlers[type] = callback; },
    setTimeout() {}, showMessage() {}, matchMedia: () => ({ matches: false }),
    cancelAnimationFrame() {}, requestAnimationFrame: fn => fn(),
    fetch: (url, options) => new Promise(resolve => calls.push({
      url, body: JSON.parse(options.body),
      reply: data => resolve({ ok: true, json: async () => data }),
    })),
  };
  page.window = page;
  vm.runInNewContext(script, page);
  function quickSave() {
    document.handlers.selectionchange();
    return el('highlight-text').onclick();
  }
  return { el, calls, painted, quickSave, handlers, document, revealed };
}

test('returning to the tab during a notebook jump preserves the pending bookmark lookup', async () => {
  const ui = setup({ id: bookmark.id, href: 'a.html' });
  ui.document.handlers.visibilitychange();
  const loaded = ui.handlers.load();
  ui.calls[0].reply({ items: [mark, bookmark] });
  ui.calls[1]?.reply({ items: [mark] });
  await loaded;
  assert.deepEqual(ui.revealed, [bookmark.id]);
});

test('a quick highlight finishing before the initial list keeps both new and existing highlights', async () => {
  const { calls, painted, quickSave } = setup();
  const save = quickSave();
  calls[1].reply(created);
  await save;
  calls[0].reply({ items: [mark] });
  await tick();
  calls[2]?.reply({ items: [created, mark] });
  await tick();
  assert.deepEqual(painted.at(-1), ['new', 'old']);
});

for (const saveFirst of [true, false]) {
  test('opening bookmarks during a quick highlight enables add and export, save first = ' + saveFirst, async () => {
    const { el, calls, quickSave } = setup();
    calls[0].reply({ items: [mark] });
    await tick();
    const save = quickSave();
    el('open-marks').onclick();
    if (!saveFirst) {
      calls[2].reply({ items: [mark, bookmark] });
      await tick();
    }
    calls[1].reply(created);
    await save;
    if (saveFirst) calls[2].reply({ items: [mark, bookmark] });
    calls[3]?.reply({ items: [created, mark, bookmark] });
    await tick();
    assert.equal(el('add-bookmark').disabled, false);
    assert.equal(el('export-book-notes').disabled, false);
    assert.equal(el('study-status').textContent, '共 1 个书签');
  });
}
