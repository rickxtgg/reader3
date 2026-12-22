const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../static/js/library.js'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
const device = '0'.repeat(32);
const row = (key, extra = {}) => ({
  progress_key: key, device_type: 'phone', chapter_index: 2, paragraph_index: 0,
  record_id: 'a'.repeat(32), updated_at: 1234, ...extra,
});
const response = positions => ({ ok: true, json: async () => ({ positions }) });

function element(selector, ...children) {
  return {
    selector, dataset: {}, style: {}, value: '', children,
    contains(node) { return this === node || this.children.some(child => child.contains(node)); },
    addEventListener(event, fn) { this[event] = fn; },
    querySelector(name) {
      for (const child of this.children) {
        if (child.selector === name || '.' + child.className === name) return child;
        const nested = child.querySelector(name);
        if (nested) return nested;
      }
      return null;
    },
    cloneNode() {
      const copy = element(this.selector, ...this.children.map(c => c.cloneNode()));
      copy.dataset = { ...this.dataset };
      copy.href = this.href;
      copy.textContent = this.textContent;
      copy.hidden = this.hidden;
      return copy;
    },
    removeAttribute() {},
    append(child) {
      this.children.push(child);
      child.remove = () => this.children.splice(this.children.indexOf(child), 1);
    },
    replaceChildren(...next) { this.children = next; },
  };
}

function book(key, local = false) {
  const card = element('.book-card', ...['.resume-link', '.btn', '.book-title', '.author',
    '.cover', '.book-actions', '.book-data'].map(name => element(name)));
  const resume = card.querySelector('.resume-link');
  resume.hidden = !local;
  resume.dataset = { progressKey: key, bookId: 'same', chapters: '9', lastRead: '123' };
  resume.href = 'http://localhost/read/%E4%B9%A6%20%23?dir=' + encodeURIComponent(key);
  if (local) resume.href += '&resume_chapter=1&resume_href=part%202.xhtml';
  resume.closest = () => card;
  card.querySelector('.book-actions').before = link => {
    card.append(link);
    link.closest = () => card;
  };
  card.querySelector('.book-title').textContent = '同名书';
  card.querySelector('.author').textContent = '佚名';
  return card;
}

function shelf(books, id = device) {
  const requests = [], events = {};
  const fields = {
    'book-cards': element('grid', ...books),
    'detail-content': element('details'),
    'book-panel': element('dialog', element('.panel-body')),
    'continue-link': element('link', element('span')),
    recent: element('recent', ...['.eyebrow span', '.recent-meta span', '.recent-cover', 'h2',
      '.progress-track', '.progress-fill'].map(name => element(name))),
    'handoff-template': { content: { firstElementChild:
      element('.handoff', element('.handoff-device'), element('.handoff-position')) } },
  };
  fields['book-panel'].showModal = function () { this.open = true; };
  fields['book-panel'].close = function () { this.open = false; };
  const app = {
    URL, ReadingPosition: { deviceId: () => id }, fields, requests,
    addEventListener(event, fn) { events[event] = fn; },
    document: {
      body: { classList: { toggle() {} } },
      addEventListener(event, fn) { events[event] = fn; },
      getElementById(name) {
        if (['select-all', 'batch', 'manage'].includes(name)) return null;
        return fields[name] ??= element(name);
      },
      querySelectorAll(selector) {
        const cards = fields['book-cards'].children;
        if (selector === '.book-card') return cards;
        if (selector === '.book-card .resume-link:not([hidden])') {
          return cards.map(c => c.querySelector('.resume-link')).filter(l => !l.hidden);
        }
        if (selector === '.book-card .handoff') return cards.map(c => c.querySelector('.handoff')).filter(Boolean);
        return [];
      },
    },
    fetch(url, options) {
      return new Promise((resolve, reject) => requests.push({url, options, resolve, reject}));
    },
    details(card) {
      events.click({target: { closest: selector => selector === '.details' ? { closest: () => card } : null }});
    },
    events,
  };
  app.window = app;
  vm.runInNewContext(source, app);
  app.Shelf.refresh();
  return app;
}

test('one request covers both copies, preserves local links and updates the already open drawer', async () => {
  const left = book('a & b #书', true), right = book('other');
  const before = left.querySelector('.resume-link').href;
  const app = shelf([left, right]);
  app.details(left);
  app.events.focus();
  app.Shelf.refresh();
  assert.equal(app.requests.length, 1);
  assert.equal(app.requests[0].url, '/api/reading-position?device_id=' + device);
  assert.equal(app.requests[0].options.cache, 'no-store');
  app.requests[0].resolve(response([row('a & b #书')]));
  await settle();
  const other = left.querySelector('.handoff');
  const drawerLink = app.fields['detail-content'].querySelector('.handoff');
  assert.equal(other.querySelector('.handoff-device').textContent, '接着手机读');
  assert.equal(other.querySelector('.handoff-position').textContent, '第 3 节 · 第 1 段');
  const url = new URL(other.href);
  assert.equal(decodeURIComponent(url.pathname), '/read/书 #/2');
  assert.deepEqual(Object.fromEntries(url.searchParams), {dir: 'a & b #书', handoff: 'a'.repeat(32)});
  assert.equal(right.querySelector('.handoff'), null);
  assert.equal(drawerLink.href, other.href);
  app.document.hidden = true;
  app.events.visibilitychange();
  app.document.hidden = false;
  app.events.visibilitychange();
  app.requests[1].resolve(response([row('a & b #书', {paragraph_index: 10})]));
  await settle();
  assert.equal(left.querySelector('.handoff'), other);
  assert.equal(app.fields['detail-content'].querySelector('.handoff'), drawerLink);
  assert.equal(drawerLink.querySelector('.handoff-position').textContent, '第 3 节 · 第 11 段');
  assert.equal(left.querySelector('.resume-link').href, before);
  assert.equal(app.fields['continue-link'].href, before);
  assert.equal(app.fields['continue-link'].querySelector('span').textContent, '继续阅读');
  assert.equal(app.fields.recent.querySelector('.recent-meta span').textContent, '第 2 节 / 共 9 节');
});

test('a new device gets the latest valid remote record in the hero without inventing a local history', async () => {
  const key = '4'.repeat(32), card = book(key);
  const app = shelf([card, book('older'), book('stale')]);
  app.requests[0].resolve(response([
    row(key, {device_type: 'tablet', paragraph_index: null}),
    row('older', {device_type: 'desktop', updated_at: 1220}),
    row('stale', {chapter_index: 9, updated_at: 9999}),
    row('stale', {record_id: 'invalid'}), row('stale', {device_type: 'unknown'}),
    row('stale', {paragraph_index: -1}),
  ]));
  await settle();
  const action = app.fields['continue-link'];
  assert.equal(action.querySelector('span').textContent, '接着平板读');
  assert.equal(new URL(action.href).searchParams.get('dir'), key);
  assert.equal(app.fields.recent.querySelector('.recent-meta span').textContent, '第 3 节');
  assert.equal(app.fields.recent.querySelector('.progress-track').hidden, true);
  assert.equal(card.querySelector('.resume-link').hidden, true);
  app.details(card);
  assert.equal(app.fields['detail-content'].querySelector('.handoff').href, action.href);
  app.document.hidden = true;
  app.events.visibilitychange();
  app.events.focus();
  assert.equal(app.requests.length, 1);
  app.document.hidden = false;
  app.events.visibilitychange();
  app.requests[1].resolve(response([]));
  await settle();
  assert.equal(app.fields.recent.hidden, true);
  assert.equal(app.fields['detail-content'].querySelector('.handoff'), null);
  assert.equal(card.querySelector('.handoff'), null);
});

test('stale responses cannot replace records after shelf replacement or pagehide', async () => {
  const visible = book('key');
  const app = shelf([book('key')]);
  app.fields['book-cards'] = element('grid', visible);
  app.Shelf.refresh();
  app.events.pagehide();
  app.Shelf.refresh();
  assert.equal(app.requests.length, 3);
  app.requests[2].resolve(response([row('key', {device_type: 'desktop'})]));
  await settle();
  app.requests[1].resolve(response([row('key')]));
  app.requests[0].resolve(response([]));
  await settle();
  assert.equal(visible.querySelector('.handoff-device').textContent, '接着电脑读');
});

test('a local update also changes the open drawer and a replaced copy closes it', () => {
  const card = book('old', true), other = book('other', true);
  const app = shelf([other, card]);
  const details = app.fields['detail-content'];
  app.details(card);
  const link = card.querySelector('.resume-link');
  link.href = link.href.replace('resume_chapter=1', 'resume_chapter=4');
  app.Shelf.showRecent();
  assert.equal(details.querySelector('.primary').href, link.href);
  link.hidden = true;
  app.Shelf.showRecent();
  assert.equal(details.querySelector('.primary'), null);
  link.hidden = false;
  app.Shelf.showRecent();
  assert.equal(details.querySelector('.primary').href, link.href);
  const restored = book('old', true);
  const moved = restored.querySelector('.resume-link');
  moved.href = moved.href.replace('dir=old', 'dir=moved');
  app.fields['book-cards'] = element('grid', other, restored);
  app.Shelf.refresh();
  assert.equal(details.querySelector('.primary').href, moved.href);
  app.fields['book-cards'] = element('grid', other, book('replacement'));
  app.Shelf.refresh();
  assert.equal(app.fields['book-panel'].open, false);
});

test('a temporary handoff service failure leaves a previously loaded link in place', async () => {
  const card = book('key');
  const app = shelf([card]);
  app.requests[0].resolve(response([row('key')]));
  await settle();
  const link = card.querySelector('.handoff');
  app.document.hidden = true;
  app.events.visibilitychange();
  app.document.hidden = false;
  app.events.visibilitychange();
  app.requests[1].resolve({ok: false, status: 503});
  await settle();
  assert.equal(card.querySelector('.handoff'), link);
  assert.equal(app.fields.recent.hidden, false);
});

test('missing storage or unsupported and offline servers leave local reading usable', async () => {
  const card = book('shelf', true);
  const local = shelf([card], null);
  assert.equal(local.requests.length, 0);
  assert.equal(shelf([]).requests.length, 0);
  for (const offline of [false, true]) {
    const app = shelf([card]);
    if (offline) app.requests[0].reject(new TypeError('network offline'));
    else app.requests[0].resolve({ok: false, status: 404});
    await settle();
    assert.equal(app.fields['continue-link'].href, card.querySelector('.resume-link').href);
    assert.equal(card.querySelector('.handoff'), null);
  }
});
