const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = readFileSync(path.join(__dirname, '../templates/reader.html'), 'utf8');
const readerScript = readFileSync(path.join(__dirname, '../static/js/reader.js'), 'utf8');
function section(start, end) {
  const first = readerScript.indexOf(start);
  const last = readerScript.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  return readerScript.slice(first, last);
}

function element() {
  const classes = new Set();
  return {
    style: { setProperty(key, value) { this[key] = value; } },
    set className(value) { classes.clear(); if (value) classes.add(value); },
    classList: {
      add(name) { classes.add(name); },
      remove(name) { classes.delete(name); },
      contains(name) { return classes.has(name); },
    },
  };
}

function reader(initial = {}, blocked = '') {
  const values = new Map(Object.entries(initial)), records = [], images = [], timers = new Map();
  const body = element(), root = element(), content = element();
  const controls = new Map();
  for (const match of html.matchAll(/id="([^"]+)"/g)) {
    controls.set(match[1], element());
  }
  const get = id => controls.get(id);
  let nextId = 0;
  const page = {
    document: {
      body, documentElement: root, getElementById: get,
      querySelector: () => content,
      querySelectorAll: () => [...controls].filter(([id]) => id.startsWith('btn-theme-')).map(([, el]) => el),
      addEventListener(type, callback) { page[type] = callback; },
    },
    localStorage: {
      getItem(key) { if (blocked === 'all') throw new Error('disabled'); return values.get(key) ?? null; },
      setItem(key, value) { if (blocked) throw new Error('full'); values.set(key, String(value)); },
      removeItem(key) { if (blocked) throw new Error('disabled'); values.delete(key); },
    },
    setTimeout(fn) { timers.set(++nextId, fn); return nextId; },
    clearTimeout(id) { timers.delete(id); },
    Image: class { constructor() { images.push(this); } },
    showMessage(type) { records.push(type); },
    CHAPTER_INDEX: 1, TOTAL_CHAPTERS: 3,
    goToPrevChapter() { records.push('prev'); }, goToNextChapter() { records.push('next'); },
  };
  vm.runInNewContext(section('const THEME_KEY =', '// === 目录导航 ==='), page);
  return { page, get, body, root, content, records, images, timers, values };
}

for (const blocked of ['all', 'writes']) {
  test('reader controls and chapter shortcuts work when storage blocks ' + blocked, () => {
    const { page, get, records } = reader({}, blocked);
    page.adjustFont(0.1);
    page.adjustFont(0.1);
    assert.equal(get('font-size-display').textContent, '135%');
    page.setTheme('dark');
    assert.ok(get('btn-theme-dark').classList.contains('active'));
    page.keydown({ key: 'ArrowRight', target: { tagName: 'DIV' } });
    assert.equal(records.at(-1), 'next');
  });
}

test('theme changes preserve background and saved low opacity', () => {
  const { page, get, root, body, images } = reader({ reader3_bg_image: 'a.png', reader3_bg_opacity: '0' });
  images[0].onload();
  page.setTheme('eye-care');
  assert.ok(body.classList.contains('has-bg-image'));
  assert.ok(body.classList.contains('theme-eye-care'));
  assert.ok(get('btn-theme-eye').classList.contains('active'));
  assert.equal(root.style['--bg-image-opacity'], '0');
});

test('changing font size or type keeps the current line in view after reflow', () => {
  const { page, get, content, root } = reader();
  const main = get('main');
  Object.assign(main, { scrollTop: 600, clientHeight: 800 });
  const text = {};
  Object.assign(get('book-content'), {
    getBoundingClientRect: () => ({ left: 400, width: 650 }),
    contains: node => node === text,
  });
  page.getComputedStyle = () => ({ scrollPaddingTop: '180px' });
  const range = {
    startContainer: text,
    getBoundingClientRect: () => ({
      top: 900 + (content.style.fontSize === '1.9em' ? 510 : 0)
        + (root.style['--content-font'] === '"SimSun"' ? 75 : 0) - main.scrollTop,
      height: 16,
    }),
  };
  page.document.caretRangeFromPoint = () => range;
  page.setFontSize(1.9);
  assert.equal(range.getBoundingClientRect().top, 300);
  page.setFont('songti');
  assert.equal(range.getBoundingClientRect().top, 300);
  main.scrollTop = 0;
  page.setFontSize(1.15);
  assert.equal(main.scrollTop, 0);
});

test('outdated image loads cannot replace a new background or undo clearing it', () => {
  const { page, get, root, records, values, timers, images } = reader({ reader3_bg_image: 'a.png' });
  page.setBgImage('b.png');
  images[1].onload();
  images[0].onload();
  assert.equal(values.get('reader3_bg_image'), 'b.png');
  assert.equal(root.style.backgroundImage, 'url("b.png")');
  page.setBgImage('slow.png');
  get('bg-url').value = 'queued.png';
  page.queueBgImage('queued.png');
  page.clearBgImage();
  images[2].onload();
  images[2].onerror();
  assert.equal(timers.size, 0);
  assert.equal(values.has('reader3_bg_image'), false);
  assert.equal(get('bg-url').value, '');
  assert.equal(root.style.backgroundImage, '');
  assert.deepEqual(records, []);
});

test('keyboard navigation never intercepts browser history, text editing, or toolbar controls', () => {
  const { page, get, records } = reader();
  for (const event of [
    { altKey: true }, { metaKey: true }, { ctrlKey: true }, { defaultPrevented: true },
    { isComposing: true }, { target: { tagName: 'SELECT' } }, { target: { isContentEditable: true } },
  ]) page.keydown({ key: 'ArrowLeft', target: { tagName: 'DIV' }, ...event });
  page.keydown({ key: '=', ctrlKey: true, target: { tagName: 'DIV' } });
  assert.equal(get('font-size-display').textContent, '115%');
  assert.deepEqual(records, []);
  page.keydown({ key: 'ArrowLeft', target: { tagName: 'DIV' } });
  assert.deepEqual(records, ['prev']);
});

test('chapter changes start immediately, preserving modified clicks, reduced motion and back navigation', () => {
  const moves = [], targets = [], effects = [];
  let reduced = true;
  const page = {
    document: { querySelector: () => ({ dataset: { prevUrl: '/prev', nextUrl: '/next' } }) },
    location: { set href(value) { moves.push(value); } },
    matchMedia: () => ({ matches: reduced }),
    ReadingPosition: { prepareNavigation(url) { targets.push(url); } },
    showPageTurnEffect(direction) { effects.push(direction); },
    addEventListener(type, fn) { page[type] = fn; },
  };
  page.window = page;
  vm.runInNewContext(section('// 翻页导航函数', '// 从选中段落开始朗读'), page);
  page.goToNextChapter({ ctrlKey: true });
  assert.deepEqual(targets, []);
  page.goToPrevChapter();
  page.goToNextChapter();
  assert.deepEqual(moves, ['/prev']);
  assert.deepEqual(effects, []);
  page.pagehide();
  reduced = false;
  let prevented = false;
  page.goToNextChapter({ button: 0, preventDefault() { prevented = true; } });
  assert.ok(prevented);
  assert.deepEqual(effects, ['left']);
  assert.deepEqual(moves, ['/prev', '/next']);
  assert.deepEqual(targets, moves);
  assert.doesNotMatch(html, /href="javascript:void\(0\)" onclick="goTo/);
});
