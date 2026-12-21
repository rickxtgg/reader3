const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const readerScript = readFileSync(path.join(__dirname, '../static/js/reader.js'), 'utf8');
function section(start, end) {
  const first = readerScript.indexOf(start);
  const last = readerScript.indexOf(end, first);
  assert.ok(first >= 0 && last > first);
  return readerScript.slice(first, last);
}

function anchor(href) {
  return {
    href, dataset: { target: href }, classList: { toggle() {} },
    getAttribute(key) { return this[key]; },
    setAttribute(key, value) { this[key] = value; },
    addEventListener(type, fn) { this[type] = fn; },
  };
}

function reader(spineHrefs, index, body, toc = []) {
  const links = body.map(anchor);
  const entries = toc.map(anchor);
  const messages = [];
  vm.runInNewContext([
    section('function bookReadUrl(', 'function progressQuery('),
    section('// === 目录导航 ===', '// === TTS 朗读功能 ==='),
  ].join('\n'), {
    BOOK_ID: 'book#1', BOOK_DIR: 'a&b', URLSearchParams,
    CHAPTER_INDEX: index, CURRENT_HREF: spineHrefs[index], spineHrefs,
    document: { querySelectorAll: s => s.includes('.toc-link') ? entries : links },
    showMessage(type, text) { messages.push([type, text]); },
  });
  return { links, entries, messages };
}

test('EPUB links split the fragment before decoding file names and preserve the return target', () => {
  const spine = ['Text/ch.xhtml', 'Notes/n#1.xhtml', 'Notes/n#2.xhtml', 'Notes/n?2.xhtml', 'Notes/n%232.xhtml'];
  const { links, entries } = reader(spine, 0, [
    '../Notes/n%232.xhtml?foo=bar#foot', '../Notes/n%3F2.xhtml#foot', '../Notes/n%25232.xhtml',
  ], ['Notes/n%232.xhtml#foot']);
  assert.equal(links[0].href, '/read/book%231/2?dir=a%26b#foot');
  assert.equal(entries[0].href, links[0].href);
  assert.equal(links[1].href, '/read/book%231/3?dir=a%26b#foot');
  assert.equal(links[2].href, '/read/book%231/4?dir=a%26b');
  const notes = reader(spine, 2, ['../Text/ch.xhtml#back']);
  assert.equal(notes.links[0].href, '/read/book%231/0?dir=a%26b#back');
});

test('body and TOC have distinct bases and ambiguous file names never pick an arbitrary chapter', () => {
  const spine = ['text/ch.xhtml', 'text/a.xhtml', 'a.xhtml', 'OPS/one/b.xhtml', 'OPS/two/b.xhtml'];
  const { links, entries, messages } = reader(spine, 0, ['a.xhtml', '/a.xhtml', 'b.xhtml'], ['a.xhtml', 'two/b.xhtml']);
  assert.equal(links[0].href, '/read/book%231/1?dir=a%26b');
  assert.equal(links[1].href, '/read/book%231/2?dir=a%26b');
  assert.equal(entries[0].href, links[1].href);
  assert.equal(entries[1].href, '/read/book%231/4?dir=a%26b');
  let prevented = false;
  links[2].click({ preventDefault() { prevented = true; } });
  assert.ok(prevented);
  assert.equal(messages[0][0], 'error');
});

test('same-document fragments and external links retain browser click and history handling', () => {
  const original = ['#local', './ch.xhtml#%E6%B3%A8', 'HTTPS://example.org/ch.xhtml', '//example.org/ch.xhtml', 'tel:123'];
  const { links } = reader(['text/ch.xhtml'], 0, original);
  assert.deepEqual(links.map(link => link.href), ['#local', '#%E6%B3%A8', ...original.slice(2)]);
  assert.ok(links.every(link => !link.click));
});

for (const selection of ['footnote', 'text selection']) {
  test(selection + ' skips the paragraph toolbar, an ordinary click opens it', () => {
    const area = { addEventListener(type, fn) { this[type] = fn; } };
    const paragraph = {
      matches: s => s === 'p', closest: () => null, parentElement: area,
      classList: { add() {} }, scrollIntoView() {},
    };
    const toolbar = { style: { display: 'none' } };
    const info = {};
    const controls = {
      'paragraph-toolbar': toolbar, 'para-info': info,
      'paragraph-fab': { setAttribute(name, value) { this[name] = value; } },
    };
    const page = {
      document: { querySelector: () => area, querySelectorAll: () => [], getElementById: id => controls[id] },
      ttsParagraphs: [{ node: paragraph }], selectedParagraphIndex: -1,
      getSelection: () => ({ isCollapsed: selection !== 'text selection' }),
    };
    page.window = page;
    vm.runInNewContext(readFileSync(path.join(__dirname, '../static/js/ui.js'), 'utf8'), page);
    page.UI.initParagraphSelection('p');
    const link = { parentElement: paragraph };
    const nested = { closest: s => s === 'a[href]' ? link : null, parentElement: link };
    area.click({ target: selection === 'footnote' ? nested : paragraph });
    assert.equal(page.selectedParagraphIndex, -1);
    assert.equal(toolbar.style.display, 'none');
    page.getSelection = () => ({ isCollapsed: true });
    area.click({ target: paragraph });
    assert.equal(page.selectedParagraphIndex, 0);
    assert.equal(info.textContent, '第 1/1 段');
    assert.equal(toolbar.style.display, 'flex');
    assert.equal(controls['paragraph-fab']['aria-expanded'], 'true');
    page.UI.hideToolbar();
    assert.equal(toolbar.style.display, 'none');
    assert.equal(controls['paragraph-fab']['aria-expanded'], 'false');
  });
}
