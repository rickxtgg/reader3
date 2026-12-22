window.NotesMarkdown = (() => {
  const colors = { yellow: '黄色', green: '绿色', blue: '蓝色', pink: '粉色' };
  const time = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'medium', hour12: false });

  // 只让模板产生 Markdown 结构。转义标签、自动链接、图片、行首列表等用户输入。
  function literal(text) {
    return text.replace(/[\\`*_[\]{}()#+.!|~^$=:@-]/g, '\\$&')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function singleLine(text) {
    return literal(String(text || '').replace(/\s+/g, ' ').trim());
  }

  function multiline(text, prefix = '') {
    return text.split(/\r\n?|\n|\u2028|\u2029/).map(line => prefix + literal(line)).join('  \n');
  }

  function chapterTitle(row) {
    const title = singleLine(row.chapter_title);
    const section = row.chapter_index == null ? '原章节已移除' : '第 ' + (row.chapter_index + 1) + ' 节';
    return title && title !== section ? section + ' · ' + title : section;
  }

  function entry(row) {
    const bookmark = row.kind === 'bookmark';
    const label = bookmark ? '书签' : (colors[row.color] || '') + '划线';
    const details = ['**' + label + '**'];
    if (!row.quote && Number.isFinite(row.scroll)) details.push('章节内 ' + Math.round(row.scroll * 100) + '%');
    const date = new Date(row.updated_at * 1000);
    if (Number.isFinite(date.getTime())) details.push(time.format(date));
    const parts = [details.join(' · ')];
    if (row.quote) parts.push(multiline(row.quote, '> '));
    if (row.note) parts.push((bookmark ? '**备注**' : '**笔记**') + '  \n' + multiline(row.note));
    return parts.join('\n\n');
  }

  function group({ books, items }) {
    const groups = new Map(books.map(book => [book.key, { book, chapters: new Map() }]));
    for (const row of items) {
      const section = groups.get(row.book);
      if (!section) continue;
      // 失联章节沿用原文件名分组，文件名和书库标识不写入导出文件。
      const key = row.chapter_index ?? String(row.chapter_href || row.chapter_title || '');
      if (!section.chapters.has(key)) section.chapters.set(key, []);
      section.chapters.get(key).push(row);
    }
    return [...groups.values()].filter(section => section.chapters.size);
  }

  function render(groups) {
    const parts = ['# 读书笔记'];
    for (const { book, chapters } of groups) {
      parts.push('## ' + (singleLine(book.title) || '未命名书籍'));
      if (book.author) parts.push('作者 · ' + singleLine(book.author));
      const index = rows => rows[0].chapter_index ?? Infinity;
      for (const rows of [...chapters.values()].sort((a, b) => index(a) - index(b))) {
        parts.push('### ' + chapterTitle(rows[0]));
        rows.sort((a, b) => a.start - b.start || a.scroll - b.scroll || a.updated_at - b.updated_at);
        for (const row of rows) parts.push(entry(row));
      }
    }
    return parts.join('\n\n') + '\n';
  }

  function download(data) {
    const groups = group(data);
    // 固定前缀避开 Windows 保留名。按字符截断，避免把 emoji 拆成两个代理项。
    const title = groups.length === 1 ? String(groups[0].book.title || '') : '';
    const name = Array.from(title.replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]+/g, ' '))
      .slice(0, 56).join('').trim().replace(/[. ]+$/, '');
    const link = document.createElement('a');
    link.download = '读书笔记' + (name ? '-' + name : '') + '.md';
    const url = URL.createObjectURL(new Blob([render(groups)], { type: 'text/markdown;charset=utf-8' }));
    try {
      link.href = url;
      document.body.append(link);
      link.click();
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  return { format: data => render(group(data)), download };
})();
