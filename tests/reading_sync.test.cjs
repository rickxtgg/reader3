const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

const source = readFileSync(path.join(__dirname, '../static/js/reading-position.js'), 'utf8');
const record = { record_id: 'abc', chapter_index: 2, scroll: 0.2, paragraph_index: 1, offset: 0.5 };
const handoff = '/read/sample/2?dir=alias&handoff=abc';

function reader(options = {}) {
  const storage = options.storage || new Map(), tab = options.tab || new Map();
  const events = {}, timers = new Map(), messages = [], calls = [];
  let next = 1;
  const main = {
    dataset: {
      progressKey: 'alias', bookDir: 'alias', bookId: 'sample',
      currentHref: 'Text/2.xhtml', chapterIndex: '2', handoff: JSON.stringify(options.record),
    },
    clientHeight: 400, scrollHeight: 1400, scrollTop: 0,
    getBoundingClientRect: () => ({ top: 72 }),
    addEventListener(name, callback) { events[name] = callback; },
  };
  const paragraphs = (options.boxes || [[90, 90], [200, 200], [440, 900]]).map(([top, height]) => ({
    textContent: 'private paragraph',
    querySelector: () => null,
    getBoundingClientRect() {
      const y = 72 + top - main.scrollTop;
      return { top: y, height, bottom: y + height };
    },
  }));
  const content = { querySelectorAll: () => [{ querySelector: () => paragraphs[0] }, ...paragraphs] };
  const page = {
    URL, location: new URL(options.url || '/read/sample/2?dir=alias', 'http://localhost:8123/'),
    history: { replaceState(_, __, url) { page.location = new URL(url); } },
    performance: { getEntriesByType: () => [{ type: options.type || 'navigate' }] },
    crypto: webcrypto, navigator: { userAgent: options.ua, maxTouchPoints: options.touches || 0 },
    localStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem(key, value) {
        if (options.disabled) throw new Error('disabled');
        storage.set(key, value);
      },
    },
    sessionStorage: {
      getItem: key => tab.get(key) ?? null,
      setItem: (key, value) => tab.set(key, value),
      removeItem: key => tab.delete(key),
    },
    document: {
      visibilityState: 'visible',
      getElementById: id => id === 'main' ? main : content,
      addEventListener(name, callback) { events[name] = callback; },
    },
    addEventListener(name, callback) { events[name] = callback; },
    setTimeout(callback) { timers.set(next, callback); return next++; },
    clearTimeout(id) { timers.delete(id); },
    showMessage: (type, text) => messages.push([type, text]),
    async fetch(url, options) {
      calls.push({ url, ...options, data: JSON.parse(options.body) });
      if (page.offline) throw new TypeError('offline');
      return { ok: true };
    },
  };
  page.window = page;
  vm.runInNewContext(source, page);
  const key = page.ReadingPosition.watch(main, options.restore !== false);
  return {
    page, events, main, storage, key, messages, calls, tab,
    saved: () => JSON.parse(storage.get(key) || 'null'),
    scroll(y) { main.scrollTop = y; events.scroll(); },
    flush() { for (const callback of timers.values()) callback(); timers.clear(); },
  };
}

test('device id is random, stable on the same origin, and optional without persistent storage', () => {
  const storage = new Map();
  const first = reader({ storage });
  const id = first.page.ReadingPosition.deviceId();
  assert.match(id, /^[a-f0-9]{32}$/);
  assert.equal(reader({ storage }).page.ReadingPosition.deviceId(), id);
  assert.notEqual(reader().page.ReadingPosition.deviceId(), id);
  const blocked = reader({ disabled: true });
  assert.equal(blocked.page.ReadingPosition.deviceId(), null);
  blocked.scroll(300);
  blocked.flush();
  assert.deepEqual(blocked.calls, []);
  const noCrypto = reader();
  noCrypto.page.crypto = null;
  noCrypto.scroll(300);
  noCrypto.flush();
  assert.deepEqual(noCrypto.calls, []);
  assert.equal(noCrypto.saved().scroll, 0.3);
});

test('the last debounced scroll reports only identifiers and the leaf paragraph at the reading line', () => {
  const view = reader({ ua: 'iPhone Mobile' });
  view.scroll(100);
  view.scroll(276);
  assert.equal(view.calls.length, 0);
  view.flush();
  view.events.pagehide();
  assert.equal(view.calls.length, 1);
  const [call] = view.calls;
  assert.equal(call.url, '/api/reading-position');
  assert.equal(call.method, 'POST');
  assert.equal(call.keepalive, true);
  assert.equal(call.headers['Content-Type'], 'application/json');
  assert.deepEqual(call.data, {
    book_id: 'sample', directory: 'alias', progress_key: 'alias', chapter_index: 2,
    chapter_href: 'Text/2.xhtml', device_id: view.page.ReadingPosition.deviceId(),
    device_type: 'phone', read_at: view.saved().timestamp, scroll: 0.276,
    paragraph_index: 1, offset: 0.5,
  });
  assert.doesNotMatch(call.body, /private paragraph/);
});

test('hidden elements neither interrupt paragraph lookup nor renumber later paragraphs', () => {
  const boxes = [[90, 90], [200, 200], [0, 0], [440, 900]];
  const view = reader({ boxes });
  view.scroll(276);
  view.flush();
  assert.equal(view.calls[0].data.paragraph_index, 1);
  assert.equal(view.calls[0].data.offset, 0.5);
  view.scroll(516);
  view.flush();
  assert.equal(view.calls[1].data.paragraph_index, 3);
  assert.equal(view.calls[1].data.offset, 1 / 9);
  const other = reader({ boxes, url: handoff, record: { ...record, paragraph_index: 2 } });
  other.events.load();
  assert.equal(other.main.scrollTop, 200);
});

test('the same paragraph and relative offset survive changed font and screen geometry', () => {
  const view = reader({ url: handoff, record, boxes: [[80, 420], [540, 520], [1110, 150]] });
  view.events.load();
  assert.equal(view.main.scrollTop, 776);
  assert.equal(view.saved().scroll, 0.776);
  assert.equal(view.page.location.search, '?dir=alias');
  view.events.scroll();
  view.events.pagehide();
  assert.equal(view.calls.length, 0);
  view.events.touchmove();
  view.scroll(800);
  view.flush();
  assert.equal(view.calls.length, 1);
  assert.equal(view.calls[0].data.device_type, 'desktop');
});

test('missing paragraph anchors fall back to percentage, but a stale handoff never saves a location', () => {
  for (const paragraph_index of [null, 999]) {
    const view = reader({ url: handoff, record: { ...record, paragraph_index } });
    view.events.load();
    assert.equal(view.main.scrollTop, 200);
    assert.equal(view.saved().scroll, 0.2);
    assert.deepEqual(view.calls, []);
  }
  for (const bad of [null, { ...record, record_id: 'other' }, { ...record, chapter_index: 1 }, { ...record, scroll: 2 }]) {
    const view = reader({ url: handoff, record: bad });
    view.events.load();
    assert.deepEqual(view.messages, [['warn', '接读位置已变化，请返回书库刷新']]);
    assert.equal(view.saved(), null);
    assert.deepEqual(view.calls, []);
  }
});

test('only an explicit new handoff navigates, and an early user scroll wins over late fonts', async () => {
  for (const options of [
    {}, { url: handoff, type: 'back_forward' }, { url: handoff + '#note' }, { url: handoff, restore: false },
  ]) {
    const view = reader({ record, ...options });
    view.events.load?.();
    assert.equal(view.main.scrollTop, 0);
    assert.equal(view.saved(), null);
  }
  const view = reader({ record, url: handoff });
  let finish;
  view.page.document.fonts = { ready: new Promise(resolve => { finish = resolve; }) };
  view.events.load();
  view.events.wheel();
  view.scroll(500);
  finish();
  await view.page.document.fonts.ready;
  view.events.pagehide();
  assert.equal(view.page.location.search, '?dir=alias');
  assert.equal(view.saved().scroll, 0.5);
  assert.equal(view.calls.length, 1);
  assert.equal(view.calls[0].data.scroll, 0.5);
});

test('a handoff in a background tab only takes effect on first display', () => {
  const view = reader({ url: handoff, record });
  view.page.document.visibilityState = 'hidden';
  view.events.load();
  assert.equal(view.saved(), null);
  view.page.document.visibilityState = 'visible';
  view.events.visibilitychange();
  assert.equal(view.saved().scroll, 0.276);
  assert.deepEqual(view.calls, []);
  view.events.wheel();
  view.scroll(500);
  view.events.visibilitychange();
  assert.equal(view.main.scrollTop, 500);
});

test('a chapter loaded while hidden is confirmed once on display, unless the page was left', () => {
  for (const abandoned of [false, true]) {
    const source = reader();
    source.page.ReadingPosition.prepareNavigation('/read/sample/2?dir=alias');
    const next = reader({ tab: source.tab, storage: source.storage });
    next.main.scrollHeight = next.main.clientHeight;
    next.page.document.visibilityState = 'hidden';
    next.events.pageshow({ persisted: false });
    assert.equal(next.saved(), null);
    if (abandoned) next.events.pagehide();
    next.page.document.visibilityState = 'visible';
    next.events.visibilitychange();
    next.events.visibilitychange();
    assert.equal(next.calls.length, abandoned ? 0 : 1);
    if (!abandoned) assert.equal(next.saved().scroll, 0);
  }
});

test('a delayed sync failure cannot show a warning after a newer save succeeded', async () => {
  const view = reader();
  const requests = [];
  view.page.fetch = () => new Promise(resolve => requests.push(resolve));
  for (const y of [100, 200]) {
    view.scroll(y);
    view.flush();
  }
  requests[1]({ ok: true });
  await new Promise(resolve => setImmediate(resolve));
  requests[0]({ ok: false, status: 409 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.saved().scroll, 0.2);
  assert.deepEqual(view.messages, []);
});

test('background changes and narrated scrolling never displace an earlier manual scroll', () => {
  const view = reader({ ua: 'Macintosh Safari', touches: 5 });
  view.scroll(276);
  view.page.ReadingPosition.ignoreScroll();
  view.scroll(500);
  view.page.document.visibilityState = 'hidden';
  view.events.visibilitychange();
  view.events.wheel();
  view.scroll(700);
  view.events.pagehide();
  assert.equal(view.calls.length, 1);
  assert.equal(view.calls[0].data.device_type, 'tablet');
  assert.equal(view.calls[0].data.paragraph_index, 1);
  assert.equal(view.calls[0].data.offset, 0.5);
  assert.equal(view.calls[0].data.scroll, 0.276);
});

test('only a confirmed short chapter turn reports the beginning, and late tabs cannot rewind it', () => {
  const old = reader();
  old.page.Date = { now: () => Date.now() - 5000 };
  old.scroll(700);
  old.page.Date = Date;
  const source = reader({ url: '/read/sample/1?dir=alias', tab: old.tab, storage: old.storage });
  source.page.ReadingPosition.prepareNavigation('/read/sample/2?dir=alias');
  const next = reader({ tab: old.tab, storage: old.storage });
  next.main.scrollHeight = next.main.clientHeight;
  assert.equal(next.calls.length, 0);
  next.events.pageshow({ persisted: false });
  old.events.pagehide();
  assert.equal(old.calls.length, 0);
  assert.equal(next.calls.length, 1);
  assert.equal(next.calls[0].data.scroll, 0);
  assert.equal(next.calls[0].data.paragraph_index, null);
  assert.equal(next.calls[0].data.offset, 0);
});

test('an offline reader keeps local progress and does not spam warnings', async () => {
  const view = reader();
  view.page.offline = true;
  for (const y of [310, 400]) {
    view.scroll(y);
    view.flush();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(view.saved().scroll, 0.4);
  assert.equal(view.messages.length, 1);
  view.page.offline = false;
  view.scroll(450);
  view.flush();
  assert.equal(view.calls.at(-1).data.scroll, 0.45);
});

test('expired pairing and changed books each explain the failed sync while retaining local progress', async () => {
  for (const [status, warning] of [[401, /重新配对/], [409, /书籍已变更/]]) {
    const view = reader();
    view.page.fetch = async () => ({ ok: false, status });
    view.scroll(100);
    view.flush();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(view.saved().scroll, 0.1);
    assert.match(view.messages[0][1], warning);
  }
});
