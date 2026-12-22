const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../static/js/reading-position.js'), 'utf8');
const ui = readFileSync(path.join(__dirname, '../static/js/ui.js'), 'utf8');
const reader = readFileSync(path.join(__dirname, '../static/js/reader.js'), 'utf8');

function page(storage, shelf, chapter = 1, restore = true, navigation = {}) {
  const events = {};
  const { tab = new Map(), url = '/read/one/' + chapter, type = 'navigate' } = navigation;
  const main = {
    dataset: { progressKey: shelf + '|one', currentHref: 'chapter#2.xhtml', chapterIndex: String(chapter) },
    scrollHeight: 600, clientHeight: 200, scrollTop: 0,
    addEventListener(type, fn) { events[type] = fn; },
  };
  const links = [];
  const context = {
    URL, location: new URL(url, 'http://localhost'),
    performance: { getEntriesByType: () => [{ type }] },
    document: {
      getElementById: id => id === 'main' ? main : null,
      querySelectorAll: () => links,
      addEventListener(type, fn) { events[type] = fn; },
    },
    sessionStorage: {
      getItem: key => tab.get(key) ?? null,
      setItem: (key, value) => tab.set(key, value),
      removeItem: key => tab.delete(key),
    },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
    },
    addEventListener(type, fn) { events[type] = fn; },
    setTimeout(fn) { events.timer = fn; return 1; },
    clearTimeout() { delete events.timer; },
  };
  context.window = context;
  vm.runInNewContext(source, context);
  const key = context.ReadingPosition.watch(main, restore);
  return { events, main, links, key, context, refresh: context.ReadingPosition.refreshShelf };
}

function link(shelf) {
  return {
    dataset: { bookId: 'one', progressKey: shelf + '|one', chapters: '2' },
    href: 'http://localhost/read/one?dir=' + encodeURIComponent(shelf),
  };
}

function click(view, href, toc, modifiers = {}) {
  const anchor = {
    href: new URL(href, view.context.location).href,
    hash: new URL(href, view.context.location).hash,
    matches: () => toc, getAttribute: () => href,
  };
  view.events.click({ target: { closest: () => anchor }, button: 0, ...modifiers });
}

test('a manual chapter turn records the destination once it appears, even with no scroll range', () => {
  const storage = new Map(), tab = new Map();
  const first = page(storage, 'shelf', 0, true, { tab });
  first.main.scrollTop = 160;
  first.events.scroll();
  first.context.ReadingPosition.prepareNavigation('/read/one/1');
  first.main.scrollTop = 280;
  first.events.scroll();
  first.events.pagehide();
  const saved = () => JSON.parse(storage.get(first.key));
  const next = page(storage, 'shelf', 1, true, { tab });
  next.main.scrollHeight = next.main.clientHeight;
  next.events.load?.();
  assert.equal(saved().chapter, 0);
  assert.equal(saved().scroll, 0.4);
  next.events.pageshow({ persisted: false });
  assert.equal(saved().chapter, 1);
  assert.equal(saved().href, next.main.dataset.currentHref);
  assert.equal(saved().scroll, 0);
  assert.equal(tab.size, 0);
  next.context.ReadingPosition.prepareNavigation('/read/one/0');
  page(storage, 'shelf', 0, true, { tab }).events.pageshow({ persisted: false });
  assert.equal(saved().chapter, 0);
});

test('previews, autoplay, another copy and history never confirm a pending chapter turn', () => {
  for (const [shelf, url, type] of [
    ['shelf', '/read/one/2'], ['shelf', '/read/one/1?autoplay=1'],
    ['other', '/read/one/1'], ['shelf', '/read/one/1', 'back_forward'],
  ]) {
    const storage = new Map(), tab = new Map();
    page(storage, 'shelf', 0, true, { tab }).context.ReadingPosition.prepareNavigation('/read/one/1');
    const target = page(storage, shelf, 1, true, { tab, url, type });
    target.events.pageshow({ persisted: false });
    if (type === 'back_forward') {
      target.main.scrollTop = 100;
      target.events.scroll();
    }
    target.events.pagehide();
    assert.equal(storage.size, 0);
  }
  const storage = new Map();
  const cached = page(storage, 'shelf');
  cached.events.pageshow({ persisted: true });
  cached.main.scrollTop = 100;
  cached.events.scroll();
  cached.events.pagehide();
  assert.equal(storage.size, 0);
});

test('a delayed chapter turn cannot replace newer progress from another tab', () => {
  const storage = new Map(), tab = new Map();
  const old = page(storage, 'shelf', 0, true, { tab });
  old.context.Date = { now: () => Date.now() - 5000 };
  old.context.ReadingPosition.prepareNavigation('/read/one/1');
  const target = page(storage, 'shelf', 1, true, { tab });
  const other = page(storage, 'shelf', 2);
  other.main.scrollTop = 160;
  other.events.scroll();
  other.events.pagehide();
  target.events.pageshow({ persisted: false });
  assert.equal(JSON.parse(storage.get(target.key)).chapter, 2);
  assert.equal(JSON.parse(storage.get(target.key)).scroll, 0.4);
});

test('disabled session storage and abandoned turns leave ordinary scrolling usable', () => {
  for (const tab of [null, new Map()]) {
    const storage = new Map();
    const old = page(storage, 'shelf', 0, true, { tab });
    old.context.Date = { now: () => Date.now() - 120000 };
    old.context.ReadingPosition.prepareNavigation('/read/one/1');
    const target = page(storage, 'shelf', 1, true, { tab });
    target.events.pageshow({ persisted: false });
    assert.equal(storage.size, 0);
    target.main.scrollTop = 100;
    target.events.scroll();
    target.events.pagehide();
    assert.equal(JSON.parse(storage.get(target.key)).scroll, 0.25);
  }
});

test('only explicit TOC destinations record same-page and cross-chapter anchors', () => {
  const storage = new Map(), tab = new Map();
  const p = page(storage, 'shelf', 0, true, { tab });
  const saved = () => JSON.parse(storage.get(p.key));
  click(p, '#section', true);
  p.context.location.hash = '#section';
  p.main.scrollTop = 180;
  p.events.scroll();
  p.events.timer();
  assert.equal(saved().scroll, 0.45);
  click(p, '#footnote', false);
  p.context.location.hash = '#footnote';
  p.main.scrollTop = 320;
  p.events.scroll();
  p.events.timer();
  p.events.pagehide();
  assert.equal(saved().scroll, 0.45);
  const url = '/read/one/1#section';
  click(p, url, false);
  click(p, url, true, { ctrlKey: true });
  assert.equal(tab.size, 0);
  click(p, url, true);
  const next = page(storage, 'shelf', 1, false, { tab, url });
  next.events.pageshow({ persisted: false });
  next.main.scrollTop = 80;
  next.events.timer();
  assert.equal(saved().chapter, 1);
  assert.equal(saved().scroll, 0.2);
});

test('returning from the back-forward cache still allows a new TOC choice', () => {
  const storage = new Map();
  const view = page(storage, 'shelf');
  view.events.pagehide();
  view.events.pageshow({ persisted: true });
  click(view, '#section', true);
  view.context.location.hash = '#section';
  view.main.scrollTop = 100;
  view.events.timer();
  assert.equal(JSON.parse(storage.get(view.key)).scroll, 0.25);
});

test('narration scrolling preserves a pending manual position until the user takes over', () => {
  for (const action of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
    const storage = new Map();
    const p = page(storage, 'shelf');
    vm.runInNewContext(ui, p.context);
    const scroll = top => { p.main.scrollTop = top; p.events.scroll(); };
    scroll(120);
    p.context.ttsParagraphs = [{ node: {
      classList: { add() {} }, scrollIntoView() { scroll(200); },
    } }];
    p.context.UI.highlight(0);
    scroll(320);
    p.events.timer();
    assert.equal(JSON.parse(storage.get(p.key)).scroll, 0.3);
    p.events[action]({ key: 'PageDown', target: p.main });
    scroll(360);
    p.events.pagehide();
    assert.equal(JSON.parse(storage.get(p.key)).scroll, 0.9);
  }
});

test('resume links are ready before cover images load and refreshed on browser back', () => {
  const library = readFileSync(path.join(__dirname, '../templates/library.html'), 'utf8');
  const p = page(new Map(), 'shelf');
  const updates = [];
  p.context.ReadingPosition.refreshShelf = key => updates.push(key);
  vm.runInNewContext(library.slice(library.indexOf('if (window.ReadingPosition)'),
    library.indexOf('const JOB_POLL_INTERVAL_MS')), p.context);
  assert.deepEqual(updates, [undefined]);
  p.events.pageshow({ persisted: false });
  assert.equal(updates.length, 1);
  p.events.pageshow({ persisted: true });
  p.events.storage({ key: 'reader3_device_id' });
  p.events.storage({ key: p.key });
  p.events.storage({ key: null });
  assert.deepEqual(updates, [undefined, undefined, p.key, undefined]);
});

test('a position update or deletion refreshes only the matching copy without rescanning the shelf', () => {
  const storage = new Map();
  const p = page(storage, 'a & b');
  const first = link('a & b'), other = link('other');
  p.links.push(first, other);
  p.refresh();
  const reads = [];
  p.context.localStorage.getItem = key => {
    reads.push(key);
    return storage.get(key) ?? null;
  };
  p.context.document.querySelectorAll = () => assert.fail('unexpected full shelf scan');
  storage.set(p.key, JSON.stringify({ chapter: 1, href: 'chapter#2.xhtml', scroll: 0.5, timestamp: 100 }));
  p.refresh(p.key);
  assert.equal(first.hidden, false);
  assert.equal(Number(first.dataset.lastRead), 100);
  assert.deepEqual(Object.fromEntries(new URL(first.href).searchParams), {
    dir: 'a & b', resume_chapter: '1', resume_href: 'chapter#2.xhtml',
  });
  storage.delete(p.key);
  p.refresh(p.key);
  assert.equal(first.hidden, true);
  assert.equal(Number(first.dataset.lastRead), 0);
  assert.deepEqual(Object.fromEntries(new URL(first.href).searchParams), { dir: 'a & b' });
  assert.equal(other.hidden, true);
  assert.deepEqual(reads, [p.key, p.key]);
});

test('a replacement shelf rebuilds the link index before a targeted position refresh', () => {
  const storage = new Map();
  const p = page(storage, 'shelf');
  let grid = {};
  p.context.document.getElementById = id => id === 'book-cards' ? grid : null;
  const old = link('shelf');
  p.links.push(old);
  p.refresh();
  grid = {};
  const current = link('shelf');
  p.links[0] = current;
  storage.set(p.key, JSON.stringify({ chapter: 1, scroll: 0.4 }));
  p.refresh(p.key);
  assert.equal(current.hidden, false);
  assert.equal(old.hidden, true);
});

test('pagehide flushes only a pending scroll and the shelf resumes the right copy', () => {
  const storage = new Map();
  const a = page(storage, 'a & b');
  const b = page(storage, 'other');
  a.main.scrollTop = 200;
  a.events.scroll();
  a.events.pagehide();
  assert.equal(a.events.timer, undefined);
  const saved = JSON.parse(storage.get(a.key));
  assert.equal(saved.scroll, 0.5);
  assert.equal(saved.chapter, 1);
  b.events.pagehide();
  assert.equal(storage.has(b.key), false);
  const first = link('a & b'), other = link('other');
  a.links.push(first, other);
  a.refresh();
  assert.equal(first.hidden, false);
  assert.equal(other.hidden, true);
  assert.deepEqual(Object.fromEntries(new URL(first.href).searchParams), {
    dir: 'a & b', resume_chapter: '1', resume_href: 'chapter#2.xhtml',
  });
});

test('restore follows the chapter file but never overrides a fragment, early movement or explicit target', () => {
  const storage = new Map();
  const a = page(storage, 'shelf', 0);
  storage.set(a.key, JSON.stringify({ chapter: 1, href: 'chapter#2.xhtml', scroll: 0.75 }));
  a.events.load();
  assert.equal(a.main.scrollTop, 300);
  for (const mode of ['anchor', 'moved', 'explicit', 'changed']) {
    const p = page(storage, 'shelf', 1, mode !== 'explicit');
    if (mode === 'anchor') p.context.location.hash = '#note';
    if (mode === 'moved') p.events.scroll();
    if (mode === 'changed') p.main.dataset.currentHref = 'other.xhtml';
    if (mode === 'changed') p.context.ReadingPosition.watch(p.main, true);
    p.events.load?.();
    assert.equal(p.main.scrollTop, 0, mode);
  }
});

test('book fragments win over matching reader controls on arrival and repeated clicks', () => {
  const p = page(new Map(), 'shelf', 0, false);
  const clicks = [];
  const scrolls = [];
  const host = {};
  const note = { id: 'sidebar', scrollIntoView() { scrolls.push('id'); } };
  const named = { name: 'main', scrollIntoView() { scrolls.push('name'); } };
  const content = {
    contains: element => element === note || element === named,
    querySelectorAll: () => [note, named],
  };
  const context = p.context;
  context.document.getElementById = id => id === 'book-content' ? content : host;
  context.document.addEventListener = (type, fn) => { if (type === 'click') clicks.push(fn); };
  context.setTimeout = fn => fn();
  context.location.hash = '#%73idebar';
  context.ReadingPosition.watch(p.main, false);
  p.events.pageshow({ persisted: false });
  assert.deepEqual(scrolls, ['id']);
  p.events.pageshow({ persisted: true });
  context.location.hash = '#main';
  p.events.hashchange();
  const link = { getAttribute: () => '#main', hash: '#main' };
  const target = { closest: () => link };
  for (const click of clicks) {
    click({ target, button: 0, ctrlKey: true });
    click({ target, button: 0 });
  }
  assert.deepEqual(scrolls, ['id', 'name', 'name']);
  context.document.getElementById = id => id === 'book-content' ? content : note;
  context.location.hash = '#sidebar';
  p.events.hashchange();
  assert.equal(scrolls.length, 3);
});

test('a delayed pagehide from a previous tab cannot rewind the newer reading position', () => {
  const storage = new Map();
  const old = page(storage, 'shelf', 0);
  const current = page(storage, 'shelf', 1);
  let time = 100;
  old.context.Date = current.context.Date = { now: () => time };
  old.main.scrollTop = 220;
  old.events.scroll();
  time = 200;
  current.main.scrollTop = 140;
  current.events.scroll();
  current.events.pagehide();
  time = 300;
  old.events.pagehide();
  assert.equal(JSON.parse(storage.get(old.key)).chapter, 1);
  assert.equal(JSON.parse(storage.get(old.key)).scroll, 0.35);
});

test('restoring scroll does not write back a stale location or suppress later user movement', () => {
  const storage = new Map();
  const p = page(storage, 'shelf');
  storage.set(p.key, JSON.stringify({ chapter: 1, scroll: 0.4 }));
  p.events.load();
  p.events.scroll();
  assert.equal(p.events.timer, undefined);
  p.main.scrollTop = 240;
  p.events.scroll();
  // A resize while the tab is hidden must not change the last observed position.
  p.main.scrollHeight = 1000;
  p.events.pagehide();
  assert.equal(JSON.parse(storage.get(p.key)).scroll, 0.6);
});

test('legacy positions migrate only on an unambiguous shelf and malformed values are ignored', () => {
  const storage = new Map([['reader3_one', '{"chapter":1,"scroll":0.5}']]);
  const p = page(storage, 'first');
  p.links.push(link('first'), link('second'));
  p.refresh();
  assert.ok(p.links.every(item => item.hidden));
  p.links.pop();
  p.refresh();
  assert.equal(p.links[0].hidden, false);
  p.events.load();
  assert.equal(p.main.scrollTop, 200);
  storage.clear();
  for (const value of ['bad', '{"chapter":0,"scroll":2}', '{"chapter":-1,"scroll":0.2}']) {
    storage.set(p.key, value);
    p.refresh();
    assert.equal(p.links[0].hidden, true);
  }
});

test('a new import never receives a legacy position for another book with the same name', () => {
  const storage = new Map([['reader3_one', '{"chapter":1,"scroll":0.8}']]);
  const view = page(storage, 'shelf');
  const fresh = link('shelf');
  fresh.dataset.legacyProgress = '0';
  view.links.push(fresh);
  view.refresh();
  assert.equal(fresh.hidden, true);
  assert.equal(storage.size, 1);
});

test('an outdated paragraph does not report success or stay queued for the next attempt', () => {
  const messages = [];
  const paragraphs = [];
  const context = {
    document: { getElementById: () => ({ querySelectorAll: () => [{ querySelectorAll: () => [] }] }) },
    shouldSkipElement: () => false, extractTextFromElement: () => 'paragraph', cleanTextForTTS: s => s,
    ttsParagraphs: paragraphs, ttsCurrentIndex: 0, pendingResumeParagraph: 3,
    updateTTSStatus() {}, updateTTSProgress() {}, highlightParagraph() {},
    showMessage(type) { messages.push(type); },
  };
  context.window = context;
  vm.runInNewContext(reader.slice(reader.indexOf('function initTTSParagraphs('),
    reader.indexOf('function highlightParagraph(')), context);
  context.initTTSParagraphs(false);
  assert.deepEqual(messages, ['warn']);
  assert.equal(context.pendingResumeParagraph, null);
  context.pendingResumeParagraph = 0;
  context.initTTSParagraphs(false);
  assert.deepEqual(messages, ['warn', 'success']);
  assert.equal(paragraphs.length, 1);
});
