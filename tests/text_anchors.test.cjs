const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = readFileSync(path.join(__dirname, '../static/js/text-anchors.js'), 'utf8');
const text = (data, top = 100, line = 100) => ({ nodeType: 3, data, top, line, childNodes: [] });

function element(...childNodes) {
  const el = {
    nodeType: 1, childNodes, style: {},
    contains(n) { return n === this || this.childNodes.some(c => c === n || c.contains?.(n)); },
    closest() { return this; },
    append(n) { this.childNodes.push(n); },
    setAttribute(name, value) { this[name] = value; },
    replaceChildren(fragment) { this.childNodes = fragment.childNodes; },
    getBoundingClientRect() { return { left: 10, top: 50 }; },
  };
  for (const child of childNodes) child.parentElement = el;
  return el;
}

function setup(...children) {
  const content = element(...children);
  const main = element(content);
  main.clientHeight = 400;
  main.scrollTop = 200;
  main.getBoundingClientRect = () => ({ top: 60, bottom: 460 });
  const highlights = new Map();
  let selection;
  const page = {
    document: {
      createElement: () => element(), createDocumentFragment: () => element(),
      createRange: () => ({
        setStart(node, n) { this.startContainer = node; this.startOffset = n; },
        setEnd(node, n) { this.endContainer = node; this.endOffset = n; },
        selectNodeContents(node) { this.setStart(node, 0); this.setEnd(node, node.data.length); },
        getBoundingClientRect() {
          const a = this.startContainer, b = this.endContainer;
          const top = a.top + Math.floor(this.startOffset / a.line) * 20;
          const bottom = b.top + Math.ceil(this.endOffset / b.line) * 20;
          return { top, bottom, left: 60, right: 102, width: 42, height: bottom - top };
        },
        getClientRects() { return [this.getBoundingClientRect()]; },
      }),
    },
    getSelection: () => selection,
    ReadingPosition: { ignoreScroll() { page.ignored = true; } },
    CSS: { highlights }, Highlight: class extends Array {},
    addEventListener(type, callback) { page[type] = callback; },
  };
  page.window = page;
  vm.runInNewContext(script, page);
  const anchors = page.createTextAnchors(content, main);
  function select(startContainer, startOffset, endContainer, endOffset) {
    selection = {
      rangeCount: 1, getRangeAt: () => ({ startContainer, startOffset, endContainer, endOffset }),
    };
    return anchors.selection();
  }
  return { anchors, main, content, select, highlights, page };
}

function checkRange(range, from, begin, to, end) {
  assert.equal(range.startContainer, from);
  assert.equal(range.startOffset, begin);
  assert.equal(range.endContainer, to);
  assert.equal(range.endOffset, end);
}

test('selection uses chapter UTF-16 offsets across inline markup and paragraphs', () => {
  const a = text('  日🌲'), b = text('落'), c = text('山谷。  ');
  const first = element(a, element(b)), last = element(c);
  const { anchors, content, select } = setup(text('\n'), first, text('\n'), last);
  const mark = select(a, 3, c, 2);
  assert.deepEqual({ ...mark }, { start: 4, end: 10, quote: '🌲落\n山谷', prefix: '\n  日', suffix: '。  ' });
  checkRange(anchors.locate(mark), a, 3, c, 2);
  assert.deepEqual({ ...anchors.paragraph(first) }, { ...select(content, 1, content, 2) });
  assert.equal(anchors.paragraph(first).quote, '日🌲落');
  assert.equal(select(first, 1, last, 1).quote, '落\n山谷。');
  assert.equal(select(a, 0, a, 2), null);
  assert.equal(select(text('outside'), 0, c, 2), null);
  assert.equal(anchors.paragraph(element()), null);
});

test('snippets and adjacent context never split a surrogate pair', () => {
  const p = text('🌕' + '月'.repeat(39) + '🍃' + '雨'.repeat(39) + '🌗');
  const { select } = setup(p);
  const mark = select(p, 42, p, 43);
  assert.equal(mark.quote, '🍃');
  assert.equal(mark.end - mark.start, 2);
  assert.equal(mark.prefix, '月'.repeat(39));
  assert.equal(mark.suffix, '雨'.repeat(39));
});

test('changed chapter offsets require unambiguous matching context', () => {
  const p = text('新增。小雨。再见。大雨。再见。');
  const { anchors } = setup(p);
  const item = { start: 2, end: 4, quote: '再见', prefix: '大雨。', suffix: '。' };
  checkRange(anchors.locate(item), p, 12, p, 14);
  assert.equal(anchors.locate({ ...item, prefix: '雨。' }), null);
  assert.equal(anchors.locate({ ...item, quote: '已删除' }), null);
  assert.equal(anchors.locate({ ...item, quote: '' }), null);
});

test('a repeated quote inserted at the old offset cannot override matching context', () => {
  const p = text('小雨。再见。大雨。再见。');
  const { anchors } = setup(p);
  const item = { start: 3, end: 5, quote: '再见', prefix: '大雨。', suffix: '。' };
  checkRange(anchors.locate(item), p, 9, p, 11);
  checkRange(anchors.locate({ ...item, prefix: '小雨。' }), p, 3, p, 5);
  assert.equal(anchors.locate({ ...item, prefix: '暴雨。' }), null);
});

test('clicks between paragraphs are outside the highlighted text', () => {
  const first = text('清晨', 100), second = text('薄雾', 180);
  const { anchors, select } = setup(element(first), element(second));
  const item = select(first, 1, second, 2);
  assert.equal(anchors.hitTest(item, 70, 140), false);
  assert.equal(anchors.hitTest(item, 70, 110), true);
  assert.equal(anchors.hitTest(item, 70, 190), true);
});

test('full-text search ignores whitespace and ASCII case, matches literal punctuation, and counts non-overlapping hits', () => {
  const a = text('  a.[\n'), b = text('X  ]  A.\x85['), c = text('\ufeffx]🌕aaa');
  const { anchors } = setup(a, b, c);
  checkRange(anchors.search('A.[x]'), a, 2, b, 4);
  checkRange(anchors.search('a . [X]', 1), b, 6, c, 3);
  checkRange(anchors.search('🌕'), c, 3, c, 5);
  assert.equal(anchors.search('aa', 1), null);
  assert.equal(anchors.search('aa', -1), null);
  assert.equal(anchors.search(' \t'), null);
  assert.equal(anchors.search('A.[x]', 2), null);
});

test('a bookmark starts at the first visible line and skips hidden or offscreen text', () => {
  const first = text('前文', 10), hidden = text('隐藏', -100), long = text('一二三四五六七八九十', 20, 3);
  const { anchors } = setup(first, text('\n'), hidden, element(long), text('后文', 105));
  const item = anchors.bookmark();
  assert.equal(item.quote, '七八九十');
  checkRange(anchors.locate(item), long, 6, long, 10);
  assert.equal(setup(element()).anchors.bookmark(), null);
  assert.equal(setup(text('下一屏', 500)).anchors.bookmark(), null);
  assert.equal(setup(text('月'.repeat(63) + '🌕')).anchors.bookmark().quote, '月'.repeat(63));
});

test('custom highlights preserve native selection, other highlight groups and reading progress', () => {
  const p = text('深山来客', 400);
  const { anchors, main, highlights, select, page } = setup(p);
  const a = select(p, 1, p, 3), b = anchors.search('客');
  highlights.set('unrelated', {});
  anchors.paint([{ ...a, color: 'blue' }], b);
  checkRange(highlights.get('reader-blue')[0], p, 1, p, 3);
  assert.equal(highlights.get('reader-current')[0], b);
  assert.equal(highlights.get('reader-current').priority, 1);
  assert.equal(anchors.selection().quote, a.quote);
  assert.equal(anchors.reveal(b), true);
  assert.equal(main.scrollTop, 420);
  assert.equal(page.ignored, true);
  anchors.paint([], null);
  assert.deepEqual([...highlights.keys()], ['unrelated']);
});

test('fallback overlays redraw after reflow and do not wrap or replace chapter nodes', () => {
  const p = text('清晨', 140);
  const { page, anchors, main, content } = setup(p);
  delete page.CSS;
  anchors.paint([{ ...anchors.paragraph(p), color: 'green' }], null);
  const layer = main.childNodes.at(-1);
  assert.equal(layer['aria-hidden'], 'true');
  assert.equal(layer.childNodes[0].className, 'reader-green');
  assert.equal(layer.childNodes[0].style.top, '90px');
  p.top += 25;
  page.resize();
  assert.equal(layer.childNodes[0].style.top, '115px');
  anchors.paint([], null);
  assert.equal(layer.childNodes.length, 0);
  assert.deepEqual(content.childNodes, [p]);
});

test('a multi-paragraph fallback highlight only covers text boxes', () => {
  const first = text('清晨', 100), second = text('薄雾', 180);
  const { page, main, anchors, select } = setup(element(first), element(second));
  delete page.CSS;
  anchors.paint([{ ...select(first, 1, second, 2), color: 'pink' }], null);
  const blocks = main.childNodes.at(-1).childNodes;
  assert.deepEqual(blocks.map(node => node.style.height), ['20px', '20px']);
  assert.deepEqual(blocks.map(node => node.style.top), ['50px', '130px']);
});
