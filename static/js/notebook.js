(() => {
  const el = id => document.getElementById(id);
  const panel = el('notebook-panel');
  const form = el('notebook-filters');
  const query = el('notebook-query');
  const scope = el('notebook-book');
  const kinds = el('notebook-kinds').querySelectorAll('button');
  const count = el('notebook-count');
  const results = el('notebook-results');
  const pager = el('notebook-pager');
  const download = el('notebook-export');
  const pageSize = 40;
  const dates = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'short', day: 'numeric' });
  let kind = 'all', offset = 0, timer, request, locating, exporting;

  async function post(action, values, signal) {
    let response;
    try {
      response = await fetch('/api/annotations/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(values), signal,
      });
    } catch {
      throw new Error('无法连接书库，请检查网络后重试');
    }
    if (response.status === 401) throw new Error('配对已过期，请刷新书库重新配对');
    const body = await response.json().catch(() => null);
    if (!response.ok || !body) {
      throw new Error(typeof body?.detail === 'string' ? body.detail : '暂时无法加载笔记本');
    }
    return body;
  }

  function stop() {
    clearTimeout(timer);
    request?.abort();
    locating?.abort();
    exporting?.abort();
  }

  async function jump(button, error, book, id) {
    locating?.abort();
    locating = new AbortController();
    const { signal } = locating;
    const { book_id, directory, progress_key } = book;
    button.disabled = true;
    error.textContent = '';
    try {
      const target = await post('locate', { book_id, directory, progress_key, id }, signal);
      if (signal.aborted) return;
      const created = Date.now();
      try {
        TextJump.save({ book: progress_key, id, chapter: target.chapter_index, href: target.chapter_href, created });
      } catch { throw new Error('无法使用临时存储，请允许浏览器存储后再定位'); }
      const params = new URLSearchParams({ dir: directory, locate: created });
      location.href = '/read/' + encodeURIComponent(book_id) + '/' + target.chapter_index + '?' + params;
    } catch (err) {
      if (!signal.aborted) error.textContent = err.message;
    } finally {
      button.disabled = false;
    }
  }

  // 保留折叠空白前的字符位置。摘录和关键词中换行的位置可以不同。
  const compact = value => value.replace(/\s+/gu, '').toUpperCase().toLowerCase();
  function match(text, needle) {
    if (!needle) return;
    let folded = '';
    const positions = [];
    for (const [index, letter] of text.entries()) {
      folded += compact(letter);
      while (positions.length < folded.length) positions.push(index);
    }
    const at = folded.indexOf(needle);
    if (at >= 0) return [positions[at], positions[at + needle.length - 1] + 1];
  }

  // 长笔记优先展示搜索词附近的内容，按 Unicode 字符截取，避免截断 emoji。
  function excerpt(element, value, needle, expanded) {
    element.hidden = !value;
    if (!value) return false;
    const text = Array.from(value);
    const hit = match(text, needle);
    const start = expanded || !hit ? 0 : Math.max(0, hit[0] - 32);
    const end = expanded ? text.length : Math.min(text.length, Math.max(start + 160, hit?.[1] || 0));
    const left = start ? '…' : '', right = end < text.length ? '…' : '';
    if (!hit) element.textContent = left + text.slice(start, end).join('') + right;
    else {
      const mark = document.createElement('mark');
      mark.textContent = text.slice(hit[0], hit[1]).join('');
      element.replaceChildren(left + text.slice(start, hit[0]).join(''), mark, text.slice(hit[1], end).join('') + right);
    }
    return start > 0 || end < text.length;
  }

  function entry(row, book, needle) {
    const card = el('notebook-row').content.firstElementChild.cloneNode(true);
    const find = selector => card.querySelector(selector);
    const bookmark = row.kind === 'bookmark';
    const date = new Date(row.updated_at * 1000);
    if (Number.isFinite(date.getTime())) {
      find('time').textContent = dates.format(date);
      find('time').dateTime = date.toISOString();
    }
    find('.entry-kind').textContent = bookmark ? '书签' : '划线';
    find('.entry-book').textContent = find('.entry-book').title = book.title;
    const chapter = row.chapter_title || '第 ' + (row.chapter_index + 1) + ' 节';
    find('.entry-chapter').textContent = find('.entry-chapter').title = chapter;
    const quote = find('blockquote');
    if (!bookmark) quote.dataset.color = row.color;
    const more = find('.entry-more');
    const render = expanded => {
      const clippedQuote = excerpt(quote, row.quote || '章节内 ' + Math.round(row.scroll * 100) + '%', needle, expanded);
      const clippedNote = excerpt(find('.entry-note'), row.note, needle, expanded);
      more.hidden = !expanded && !clippedQuote && !clippedNote;
      more.textContent = expanded ? '收起' : '展开';
      more.setAttribute('aria-expanded', expanded);
      more.onclick = () => render(!expanded);
    };
    render(false);
    const button = find('.entry-jump');
    button.onclick = () => jump(button, find('.entry-error'), book, row.id);
    return card;
  }

  function empty(title, description, action, handler) {
    const node = el('notebook-empty').content.firstElementChild.cloneNode(true);
    node.querySelector('strong').textContent = title;
    node.querySelector('p').textContent = description;
    if (action) {
      const button = node.querySelector('button');
      button.textContent = action;
      button.hidden = false;
      button.onclick = handler;
    }
    results.replaceChildren(node);
  }

  function filters() {
    return { query: query.value.trim(), book: scope.value, kind };
  }

  function choose(value) {
    kind = value;
    for (const button of kinds) button.setAttribute('aria-pressed', button.dataset.kind === kind);
  }

  function reset() {
    query.value = scope.value = '';
    choose('all');
    load();
  }

  function render(page, criteria, scroll) {
    const byKey = new Map(page.books.map(book => [book.key, book]));
    const options = [new Option('全部书籍', '')];
    const labels = new Map();
    for (const book of page.books) {
      const label = book.title + (book.author ? ' · ' + book.author : '');
      const copy = (labels.get(label) || 0) + 1;
      labels.set(label, copy);
      options.push(new Option(label + (copy > 1 ? '（副本 ' + copy + '）' : ''), book.key));
    }
    // 当前筛选的书被移出书架时保留范围，避免无意中改为全库导出。
    if (criteria.book && !byKey.has(criteria.book)) options.push(new Option('此书已无记录', criteria.book));
    scope.replaceChildren(...options);
    scope.value = criteria.book;
    scope.disabled = !page.books.length && !criteria.book;
    if (!page.items.length && page.total && page.offset > 0) return load(0);
    count.textContent = page.total + ' 条记录';
    download.disabled = !page.total;
    if (!page.books.length) {
      empty('还没有读书笔记', '阅读时添加书签，或选中文字划线、写笔记，之后就能在这里回顾。');
    } else if (!page.items.length) {
      empty('没有匹配的记录', '换个关键词或查看全部书籍。', '清除筛选', reset);
    } else {
      const needle = compact(criteria.query);
      results.replaceChildren(...page.items.map(row => entry(row, byKey.get(row.book), needle)));
    }
    pager.hidden = page.total <= pageSize;
    pager.firstElementChild.disabled = !page.offset;
    pager.lastElementChild.disabled = page.offset + pageSize >= page.total;
    pager.querySelector('span').textContent = (page.offset / pageSize + 1) + ' / ' + Math.ceil(page.total / pageSize);
    results.scrollTop = scroll;
  }

  function load(start = 0, delay = 0, preserve = false) {
    stop();
    const scroll = preserve ? results.scrollTop : 0;
    offset = start;
    const criteria = filters();
    download.disabled = true;
    pager.hidden = true;
    if (Array.from(criteria.query).length > 100) {
      count.textContent = '';
      return empty('搜索词过长', '请输入不超过 100 个字的关键词。');
    }
    count.textContent = '正在查找…';
    request = new AbortController();
    const { signal } = request;
    timer = setTimeout(async () => {
      if (signal.aborted) return;
      try {
        const page = await post('notebook', { ...criteria, offset: start, limit: pageSize }, signal);
        if (!signal.aborted) render(page, criteria, scroll);
      } catch (err) {
        if (signal.aborted) return;
        count.textContent = '';
        empty('无法打开笔记本', err.message, '重试', () => load(start));
      }
    }, delay);
  }

  download.onclick = async () => {
    download.disabled = true;
    exporting = new AbortController();
    const { signal } = exporting;
    const original = count.textContent;
    count.textContent = '正在导出…';
    try {
      const data = await post('notebook', { ...filters(), export: true }, signal);
      if (signal.aborted) return;
      if (!data.items.length) return load();
      NotesMarkdown.download(data);
      count.textContent = original;
    } catch (err) {
      if (!signal.aborted) count.textContent = err.message;
    } finally {
      if (!signal.aborted) download.disabled = false;
    }
  };
  el('open-notebook').onclick = () => {
    Shelf.open(panel.id);
    load(offset);
  };
  for (const button of kinds) button.onclick = () => { choose(button.dataset.kind); load(); };
  scope.onchange = () => load();
  query.oninput = event => { if (!event.isComposing) load(0, 300); };
  query.oncompositionend = () => load(0, 300);
  form.onsubmit = event => { event.preventDefault(); load(); };
  pager.firstElementChild.onclick = () => load(offset - pageSize);
  pager.lastElementChild.onclick = () => load(offset + pageSize);
  panel.addEventListener('close', stop);
  panel.addEventListener('restored', () => { if (panel.open) load(); });
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', event => {
    if (panel.open && event.persisted) load(offset, 0, true);
  });
})();
