const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = readFileSync(path.join(__dirname, '../static/js/notes-markdown.js'), 'utf8');
const books = [
  { key: 'key-a', title: '同名书', author: '甲', directory: 'private-directory' },
  { key: 'key-b', title: '同名书', author: '乙' },
];
const item = {
  book: 'key-a', kind: 'highlight', chapter_index: 0, chapter_title: '起点',
  chapter_href: 'private-chapter', quote: '原文', note: '', color: 'green', scroll: 0.4, start: 20,
  id: 'private-id', prefix: 'private-prefix', suffix: 'private-suffix', updated_at: 1719897060,
};

function page(blocked = false) {
  const steps = [];
  const link = {
    click() { steps.push('click'); if (blocked) throw new Error('blocked'); },
    remove() { steps.push('remove'); },
  };
  const context = {
    window: {}, Blob,
    URL: {
      createObjectURL(blob) { context.file = blob; return 'blob:notes'; },
      revokeObjectURL(url) { steps.push('release ' + url); },
    },
    document: {
      createElement(tag) { assert.equal(tag, 'a'); return link; },
      body: { append(node) { assert.equal(node, link); steps.push('append'); } },
    },
    setTimeout(callback) { context.release = callback; },
  };
  vm.runInNewContext(source, context);
  return { ...context.window.NotesMarkdown, link, steps, context };
}

test('export follows book, chapter and reading order without changing the original list', () => {
  const items = [
    { ...item, book: 'key-b', quote: '另一本书' },
    { ...item, quote: '后半部', chapter_index: 1, chapter_title: '第 2 节', color: 'blue' },
    item,
    { ...item, quote: '开头', start: 3, color: 'pink' },
  ];
  const md = page().format({ books, items: Object.freeze(items) });
  assert.equal((md.match(/^## 同名书$/gm) || []).length, 2);
  assert.match(md, /作者 · 甲.*第 1 节 · 起点.*粉色划线.*开头.*绿色划线.*原文.*第 2 节.*蓝色划线.*后半部.*作者 · 乙.*另一本书/s);
  assert.doesNotMatch(md, /第 2 节 · 第 2 节|private-|key-[ab]/);
  const timestamp = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', hour12: false })
    .format(new Date(item.updated_at * 1000));
  assert.ok(md.includes(timestamp));
});

test('export keeps plain bookmarks, line breaks and notes from removed chapters', () => {
  const items = [
    { ...item, quote: '摘录一\r\n摘录二', note: '想法\n第二行', chapter_index: null, color: 'yellow' },
    { ...item, kind: 'bookmark', quote: '', start: 0, note: '重读\r原文' },
    { ...item, kind: 'bookmark', quote: '', start: 0, scroll: 0 },
  ];
  const md = page().format({ books, items });
  assert.match(md, /书签\*\* · 章节内 0%.*书签\*\* · 章节内 40%.*备注\*\*  \n重读  \n原文/s);
  assert.match(md, /### 原章节已移除 · 起点.*黄色划线.*> 摘录一  \n> 摘录二.*笔记\*\*  \n想法  \n第二行/s);
  assert.doesNotMatch(md, /作者 · 乙|null|undefined|\r/);
});

test('untrusted book metadata, excerpts and notes cannot inject Markdown, HTML or remote images', () => {
  const md = page().format({
    books: [{ key: item.book, title: '## 书名\n# 新标题', author: '<img src="x"> &amp;' }],
    items: [{
      ...item, chapter_title: '[链接](javascript:test)\r\n---',
      quote: '> 引用\n~~~\nwww.example.org',
      note: '![图片](https://example.org/a)\n![[嵌入]]\n<script>危险</script>\n# 标题\n```\n**强调**',
    }],
  });
  assert.equal((md.match(/^#+ /gm) || []).length, 3);
  assert.doesNotMatch(md, /<|!\[|\]\(|https:|javascript:|www\.|^---|~~~|```|\*\*强调/m);
  assert.ok(md.includes('&lt;img src') && md.includes('&amp;amp;'));
  assert.ok(md.includes('图片') && md.includes('嵌入') && md.includes('危险'));
});

test('download produces the formatted UTF-8 Markdown and releases the temporary URL after clicking', async () => {
  const { format, download, link, steps, context } = page();
  const data = {
    books: [{ key: item.book, title: 'CON:<>"|*/?\\\u202e' + '📖'.repeat(90) }],
    items: [item],
  };
  download(data);
  assert.match(link.download, /^读书笔记-CON .*\.md$/);
  assert.doesNotMatch(link.download, /[<>:"/\\|?*\u202e\uFFFD]|[\ud800-\udfff]/u);
  assert.ok(Buffer.byteLength(link.download) <= 255);
  assert.equal(context.file.type, 'text/markdown;charset=utf-8');
  assert.equal(await context.file.text(), format(data));
  assert.equal(link.href, 'blob:notes');
  assert.deepEqual(steps, ['append', 'click', 'remove']);
  context.release();
  assert.equal(steps.at(-1), 'release blob:notes');
});

test('multi-book downloads use a neutral filename and clean up even if the click is blocked', () => {
  const { download, link, steps, context } = page(true);
  assert.throws(() => download({ books, items: [item, { ...item, book: 'key-b' }] }), /blocked/);
  assert.equal(link.download, '读书笔记.md');
  context.release();
  assert.deepEqual(steps, ['append', 'click', 'remove', 'release blob:notes']);
});
