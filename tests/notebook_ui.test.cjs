const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = name => readFileSync(path.join(__dirname, '../static/js', name + '.js'), 'utf8');

const book = { key: 'a'.repeat(32), book_id: 'Book + 书', title: '山中', author: '林',
  directory: 'public id', progress_key: 'public id', count: 45 };
const row = { id: 'b'.repeat(32), book: book.key, kind: 'highlight', chapter_title: '山中第一夜',
  chapter_index: 0, quote: '风吹树梢', note: '记住这次旅行', updated_at: 1000, color: 'yellow' };
const page = (changes = {}) => ({ total: 45, items: [row], offset: 0, books: [book], ...changes });

function setup() {
  class Element {
    constructor(id) { this.id = id; this.children = []; this.value = ''; this.handlers = {}; this.dataset = {}; this.elements = {}; }
    addEventListener(name, callback) { this.handlers[name] = callback; }
    querySelector(name) { return this.elements[name] ||= new Element(name); }
    replaceChildren(...children) { this.children = children; }
    setAttribute(name, value) { this[name] = String(value); }
    get firstElementChild() { return this.children[0]; }
    get lastElementChild() { return this.children.at(-1); }
  }
  const root = new Element();
  const el = id => root.querySelector(id);
  const results = el('notebook-results'), panel = el('notebook-panel');
  for (const id of ['notebook-empty', 'notebook-row']) {
    el(id).content = { firstElementChild: { cloneNode: () => new Element(id) } };
  }
  const filters = ['all', 'note', 'bookmark', 'highlight'].map(kind => ({ ...new Element(), dataset: {kind}, setAttribute: Element.prototype.setAttribute }));
  el('notebook-kinds').querySelectorAll = () => filters;
  el('notebook-pager').replaceChildren(new Element(), new Element());
  let timer;
  const calls = [], downloads = [], store = new Map();
  const context = {
    URL, URLSearchParams, AbortController,
    location: { href: 'http://localhost/' },
    history: { replaceState(_state, _title, url) { context.location.href = url.href; } },
    sessionStorage: { setItem: (key, value) => store.set(key, value), getItem: key => store.get(key), removeItem: key => store.delete(key) },
    document: { getElementById: el, createElement: id => new Element(id) },
    addEventListener() {}, Option: class { constructor(text, value) { Object.assign(this, {text, value}); } },
    Shelf: {open: () => { panel.open = true; }},
    NotesMarkdown: { download: data => downloads.push(data) },
    setTimeout(fn) { timer = fn; }, clearTimeout() { timer = null; },
    fetch: (url, options) => new Promise(resolve => calls.push({
      url, body: JSON.parse(options.body), signal: options.signal,
      reply: (body, status = 200) => resolve({ ok: status === 200, status, json: async () => body }),
    })),
  };
  context.window = context;
  vm.createContext(context);
  for (const name of ['text-jump', 'notebook']) vm.runInContext(source(name), context);
  const run = () => { const fn = timer; timer = null; return fn(); };
  const open = () => { el('open-notebook').onclick(); return run(); };
  return { el, panel, context, run, open, filters, results, calls, downloads, store };
}

test('notebook is lazy and ignores a search completing after a newer selection', async () => {
  const ui = setup();
  assert.equal(ui.calls.length, 0);
  const first = ui.open();
  ui.filters[1].onclick();
  const next = ui.run();
  assert.equal(ui.calls[0].signal.aborted, true);
  assert.equal(ui.calls[1].body.kind, 'note');
  ui.calls[1].reply(page({total: 1}));
  await next;
  ui.calls[0].reply(page());
  await first;
  assert.equal(ui.el('notebook-count').textContent, '1 条记录');
  assert.equal(ui.el('notebook-pager').hidden, true);
});

test('page navigation and export preserve the filter, export includes all pages', async () => {
  const ui = setup();
  ui.el('notebook-book').value = book.key;
  ui.el('notebook-query').value = '  旅 行 ';
  const first = ui.open();
  ui.calls[0].reply(page());
  await first;
  ui.el('notebook-pager').lastElementChild.onclick();
  const next = ui.run();
  assert.equal(ui.calls[1].body.offset, 40);
  ui.calls[1].reply(page({offset: 40}));
  await next;
  const exported = ui.el('notebook-export').onclick();
  assert.deepEqual(ui.calls[2].body, {query: '旅 行', book: book.key, kind: 'all', export: true});
  ui.calls[2].reply(page({ items: Array(45).fill(row) }));
  await exported;
  assert.equal(ui.downloads[0].items.length, 45);
  ui.el('notebook-book').onchange();
  const missing = ui.run();
  ui.calls[3].reply(page({ total: 0, items: [], books: [] }));
  await missing;
  assert.equal(ui.el('notebook-book').value, book.key);
  assert.equal(ui.el('notebook-export').disabled, true);
});

test('long excerpts locate across whitespace and safely expand untrusted text', async () => {
  const ui = setup();
  ui.el('notebook-query').value = '🌲山路';
  const first = ui.open();
  const note = '开头'.repeat(130) + '🌲山\n 路<img src=bad>';
  ui.calls[0].reply(page({ items: [{...row, note}] }));
  await first;
  const article = ui.results.firstElementChild;
  const excerpt = article.querySelector('.entry-note');
  assert.equal(excerpt.children[1].textContent, '🌲山\n 路');
  assert.equal(excerpt.children[2], '<img src=bad>');
  assert.ok(excerpt.children[0].startsWith('…'));
  const more = article.querySelector('.entry-more');
  assert.equal(more.hidden, false);
  more.onclick();
  assert.equal(excerpt.children[0], '开头'.repeat(130));
  assert.equal(more.textContent, '收起');
});

test('jump uses the latest chapter, sends no note text in the URL and consumes only a matching target', async () => {
  const ui = setup();
  const first = ui.open();
  ui.calls[0].reply(page());
  await first;
  const jump = ui.results.firstElementChild.querySelector('.entry-jump').onclick();
  assert.equal(ui.calls[1].url, '/api/annotations/locate');
  ui.calls[1].reply({chapter_index: 3, chapter_href: 'reordered.xhtml'});
  await jump;
  const url = new URL(ui.context.location.href, 'http://localhost');
  assert.equal(url.pathname, '/read/Book%20%2B%20%E4%B9%A6/3');
  assert.equal(url.searchParams.get('dir'), book.directory);
  assert.deepEqual([...url.searchParams.keys()], ['dir', 'locate']);
  assert.ok(![...ui.store.values()][0].includes(row.note));
  for (const [key, chapter] of [['wrong', 3], [book.progress_key, 0]]) {
    ui.context.location.href = url.href;
    assert.equal(ui.context.TextJump.take(key, chapter), undefined);
  }
  ui.context.location.href = url.href;
  const target = ui.context.TextJump.take(book.progress_key, 3);
  assert.equal(target.id, row.id);
  assert.equal(target.href, 'reordered.xhtml');
  assert.equal(ui.store.size, 0);
  assert.equal(new URL(ui.context.location.href).searchParams.has('locate'), false);
});

test('closing the notebook cancels pending navigation and export', async () => {
  const ui = setup();
  const first = ui.open();
  ui.calls[0].reply(page());
  await first;
  const jump = ui.results.firstElementChild.querySelector('.entry-jump').onclick();
  const exported = ui.el('notebook-export').onclick();
  ui.panel.handlers.close();
  ui.calls[1].reply({chapter_index: 3, chapter_href: 'late.xhtml'});
  ui.calls[2].reply(page());
  await Promise.all([jump, exported]);
  assert.equal(ui.context.location.href, 'http://localhost/');
  assert.equal(ui.downloads.length, 0);
});
