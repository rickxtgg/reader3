(() => {
  const byId = id => document.getElementById(id);
  const main = byId('main');
  const content = byId('book-content');
  const anchors = window.createTextAnchors(content, main);
  const panel = byId('reading-tools');
  const editor = byId('mark-editor');
  const list = byId('study-list');
  const status = byId('study-status');
  const pager = byId('study-pager');
  const searchForm = byId('book-search');
  const input = searchForm.querySelector('input');
  const filter = byId('mark-filter').querySelector('input');
  const selectionBar = byId('selection-tools');
  const matchBar = byId('match-tools');
  const noteText = byId('note-text');
  const markError = byId('editor-error');
  const addBookmark = byId('add-bookmark');
  const exportBook = byId('export-book-notes');
  const chapter = Number(main.dataset.chapterIndex);
  const book = {
    book_id: main.dataset.bookId, directory: main.dataset.bookDir, progress_key: main.dataset.progressKey,
  };
  const shareHint = '已保存到电脑，已配对设备可查看';
  const pageSize = 40;
  let view, items = [], current = null, editing, selected;
  let searchPage = null, searched = 0, loaded = 0, saving = false, fullList = false, refreshing = false;

  async function api(path, values = {}, signal) {
    let res;
    try {
      res = await fetch('/api/' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...book, ...values }), signal,
      });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error('无法连接书库，请检查网络后重试');
    }
    if (res.status === 401) throw new Error('配对已过期，请返回书库重新配对');
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) {
      const detail = typeof data?.detail === 'string' ? data.detail : '';
      throw new Error(detail || '书库暂时不可用，请稍后重试');
    }
    return data;
  }

  function message(text = '', error = false) {
    status.classList.toggle('error', error);
    status.textContent = text;
  }

  function empty(title, subtitle) {
    const box = byId('study-empty').content.firstElementChild.cloneNode(true);
    const icon = ['search', 'bookmark', 'highlight'].indexOf(view);
    box.querySelectorAll('svg').forEach((node, index) => { if (index !== icon) node.remove(); });
    box.querySelector('strong').textContent = title;
    box.querySelector('span').textContent = subtitle;
    list.replaceChildren(box);
  }

  function chapterLabel(row) {
    if (row.chapter_index === null) return '原章节已移除 · ' + row.chapter_title;
    const section = '第 ' + (row.chapter_index + 1) + ' 节';
    return row.chapter_title && row.chapter_title !== section ? section + ' · ' + row.chapter_title : section;
  }

  // 书中的 HTML、搜索词和笔记都按纯文本呈现。
  function rowNode(row, isResult) {
    const card = byId('study-row').content.firstElementChild.cloneNode(true);
    const jump = card.querySelector('.study-jump');
    const text = card.querySelector('.study-excerpt');
    const edit = card.querySelector('.study-edit');
    card.querySelector('.study-chapter').textContent = chapterLabel(row);
    jump.disabled = row.chapter_index === null;
    if (isResult) {
      edit.remove();
      const matched = document.createElement('mark');
      matched.textContent = row.match;
      text.append(row.before, matched, row.after);
    } else {
      if (row.kind === 'highlight') jump.dataset.color = row.color;
      text.textContent = row.quote || '章节内 ' + Math.round(100 * row.scroll) + '%';
      const note = card.querySelector('.study-note');
      note.hidden = !row.note;
      note.textContent = row.note;
      const title = row.kind === 'bookmark' ? '编辑书签' : '编辑划线与笔记';
      edit.title = title;
      edit.setAttribute('aria-label', title);
      edit.addEventListener('click', () => openEditor(row));
    }
    jump.addEventListener('click', () => jumpTo(row));
    return card;
  }

  function renderSearch() {
    pager.hidden = true;
    list.scrollTop = 0;
    if (!searchPage) {
      message();
      return empty('在这本书中查找', '输入关键词，可跨章节搜索正文');
    }
    const { results, total, offset } = searchPage;
    message('找到 ' + total + ' 处匹配');
    if (!results.length) return empty('没有找到匹配内容', '试试更短的词语，或检查是否有错别字');
    list.replaceChildren(...results.map(row => rowNode(row, true)));
    pager.hidden = total <= pageSize;
    pager.querySelector('span').textContent = (offset / pageSize + 1) + ' / ' + Math.ceil(total / pageSize);
    pager.firstElementChild.disabled = !offset;
    pager.lastElementChild.disabled = offset + results.length >= total;
  }

  let searchController;
  async function search(query, offset = 0, focusIndex = null) {
    query = query.trim();
    if (!query || Array.from(query).length > 100) {
      message('请输入 1 至 100 个字', true);
      input.focus();
      return;
    }
    const ticket = ++searched;
    searchController?.abort();
    searchController = new AbortController();
    input.value = query;
    input.blur();
    message('正在搜索全书…');
    list.replaceChildren();
    pager.hidden = true;
    try {
      const data = await api('book/search', { query, offset }, searchController.signal);
      if (ticket !== searched) return;
      searchPage = { ...data, query, offset };
      if (panel.open && view === 'search') {
        renderSearch();
        const target = list.querySelectorAll('.study-jump')[focusIndex ?? 0];
        target?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: 'nearest' });
      }
    } catch (error) {
      if (ticket === searched && view === 'search') {
        searchPage = null;
        message(error.message, true);
      }
    }
  }
  searchForm.addEventListener('submit', event => {
    event.preventDefault();
    search(input.value);
  });
  input.addEventListener('input', () => {
    searched++;
    searchController?.abort();
    if (input.value.trim() !== searchPage?.query) searchPage = null;
    renderSearch();
  });
  pager.firstElementChild.onclick = () => search(searchPage.query, searchPage.offset - pageSize);
  pager.lastElementChild.onclick = () => search(searchPage.query, searchPage.offset + pageSize);

  function renderItems() {
    if (!panel.open || view === 'search' || !fullList) return;
    exportBook.disabled = items.length === 0;
    const isBookmark = view === 'bookmark';
    const query = isBookmark ? '' : filter.value.toLowerCase().trim();
    const rows = items.filter(row => row.kind === view && (!query ||
      [row.quote, row.note, row.chapter_title].some(text => text.toLowerCase().includes(query))));
    message(rows.length ? '共 ' + rows.length + (isBookmark ? ' 个书签' : ' 条划线与笔记') : '');
    if (!rows.length) {
      if (query) return empty('没有匹配的划线或笔记', '换个关键词试试');
      return isBookmark ? empty('还没有书签', '添加书签后，随时回到这一行') :
        empty('还没有划线或笔记', '在正文中选中文字，点「划线」或「写笔记」');
    }
    const scroll = list.scrollTop;
    list.replaceChildren(...rows.map(row => rowNode(row, false)));
    list.scrollTop = scroll;
  }
  filter.addEventListener('input', () => { list.scrollTop = 0; renderItems(); });

  function repaint() {
    anchors.paint(items.filter(row => row.kind === 'highlight' && row.chapter_index === chapter), current);
  }

  async function refresh(full) {
    const ticket = ++loaded;
    refreshing = true;
    fullList = false;
    addBookmark.disabled = true;
    exportBook.disabled = true;
    try {
      const { items: rows } = await api('annotations/list', full ? {} : { chapter_index: chapter });
      if (ticket !== loaded) return;
      items = rows;
      fullList = full;
      repaint();
      if (full) {
        addBookmark.disabled = saving;
        renderItems();
      }
      return rows;
    } catch (error) {
      if (ticket !== loaded) return;
      if (full && panel.open && view !== 'search') {
        message(error.message, true);
        empty('暂时无法加载', '请重新打开阅读工具再试');
      } else if (full) window.showMessage('warn', error.message);
    } finally {
      if (ticket === loaded) refreshing = false;
    }
  }

  function showPanel(next, focus = true) {
    view = next;
    list.replaceChildren();
    list.scrollTop = 0;
    panel.querySelectorAll('[data-view]').forEach(btn =>
      btn.setAttribute('aria-pressed', btn.dataset.view === view));
    searchForm.hidden = view !== 'search';
    addBookmark.hidden = view !== 'bookmark';
    byId('mark-filter').hidden = view !== 'highlight';
    byId('study-sharing').hidden = view === 'search';
    pager.hidden = true;
    if (!panel.open) {
      selectionBar.hidden = true;
      panel.showModal();
    }
    if (view === 'search') {
      renderSearch();
      if (focus) { input.focus(); input.select(); }
    } else {
      message('正在加载…');
      addBookmark.disabled = true;
      refresh(true);
    }
  }

  panel.querySelectorAll('[data-view]').forEach(btn => {
    btn.onclick = () => showPanel(btn.dataset.view);
  });
  byId('open-marks').onclick = () => showPanel('bookmark');
  exportBook.onclick = () => {
    // 两个分类共用全书列表。导出时始终包括书签和划线，不受当前筛选影响。
    const key = book.progress_key;
    NotesMarkdown.download({
      books: [{ key, title: document.title, author: main.dataset.bookAuthor }],
      items: items.map(row => ({ ...row, book: key })),
    });
  };
  byId('find-book').onclick = () => showPanel('search');
  panel.querySelector('[data-dismiss]').onclick = () => panel.close();
  panel.addEventListener('click', event => {
    if (event.target === panel && event.clientX < panel.getBoundingClientRect().left) panel.close();
  });

  // 跨章只在当前标签页暂存一次定位信息。搜索词、笔记和摘录不写入 URL。
  let lastMatch;
  function jumpTo(row) {
    const target = {
      book: book.progress_key, chapter: row.chapter_index, created: Date.now(),
      href: row.chapter_href ?? JSON.parse(main.dataset.spineHrefs)[row.chapter_index],
    };
    if (row.id) target.id = row.id;
    else {
      target.query = searchPage.query;
      target.occurrence = row.occurrence;
      target.offset = searchPage.offset;
      target.index = searchPage.results.indexOf(row);
    }
    if (target.chapter !== chapter) {
      try { TextJump.save(target); }
      catch { message('浏览器禁用了临时存储，无法跨章定位', true); return; }
      window.location.href = bookReadUrl(target.chapter, { locate: target.created });
      return;
    }
    panel.close();
    reveal(target, row.id ? row : null);
  }

  function clearMatch() {
    current = null;
    lastMatch = null;
    matchBar.hidden = true;
    repaint();
  }
  function placeMatchBar() {
    const rect = main.getBoundingClientRect();
    matchBar.style.top = Math.max(rect.top, rect.bottom - matchBar.offsetHeight - 16) + 'px';
    matchBar.style.left = (rect.left + rect.width / 2) + 'px';
  }
  function reveal(target, item) {
    clearMatch();
    if (target.href !== main.dataset.currentHref || (target.id && item?.chapter_index !== chapter)) {
      window.showMessage('warn', '位置已变化，请重新打开阅读工具');
      return;
    }
    current = item ? anchors.locate(item) : anchors.search(target.query, target.occurrence);
    if (!anchors.reveal(current)) {
      current = null;
      if (item?.kind === 'bookmark') {
        window.ReadingPosition.ignoreScroll();
        main.scrollTop = item.scroll * Math.max(0, main.scrollHeight - main.clientHeight);
        if (item.quote) window.showMessage('info', '原文有变化，已按章节进度定位');
      } else window.showMessage('warn', '没有找到对应的原文');
    }
    if (!item) {
      lastMatch = target;
      matchBar.hidden = false;
      placeMatchBar();
    } else if (current) {
      const flash = current;
      setTimeout(() => { if (current === flash) clearMatch(); }, 2200);
    }
    repaint();
  }
  byId('return-matches').onclick = () => {
    if (!lastMatch) return;
    const { query, offset, index } = lastMatch;
    showPanel('search', false);
    search(query, offset, index);
  };
  matchBar.querySelector('[data-dismiss]').onclick = clearMatch;
  if (window.ResizeObserver) new ResizeObserver(() => { if (!matchBar.hidden) placeMatchBar(); }).observe(main);

  const pending = TextJump.take(book.progress_key, chapter);
  let locatingMark = Boolean(pending?.id);
  const initial = refresh(locatingMark);
  if (pending) {
    // 等待图片和字体完成排版。主动滚动后不再抢走当前位置。
    const controller = new AbortController();
    const cancel = () => { locatingMark = false; controller.abort(); };
    for (const type of ['wheel', 'pointerdown', 'touchmove', 'keydown']) {
      document.addEventListener(type, cancel, { passive: true, signal: controller.signal });
    }
    window.addEventListener('load', async () => {
      const [rows] = await Promise.all([pending.id ? initial : null, document.fonts?.ready]);
      if (controller.signal.aborted) return;
      cancel();
      reveal(pending, rows?.find(row => row.id === pending.id));
    }, { once: true });
  }
  // 切回标签页时，不能用只含本章划线的请求作废正在定位书签的全书请求。
  function refreshVisible() {
    if (!document.hidden && !saving && !locatingMark) refresh(panel.open);
  }
  window.addEventListener('pageshow', event => { if (event.persisted) refreshVisible(); });
  document.addEventListener('visibilitychange', refreshVisible);

  function draft(kind, anchor) {
    const range = main.scrollHeight - main.clientHeight;
    return {
      kind, chapter_index: chapter, chapter_href: main.dataset.currentHref,
      scroll: range > 0 ? Math.min(1, Math.max(0, main.scrollTop / range)) : 0,
      quote: '', prefix: '', suffix: '', start: 0, end: 0, ...anchor,
      note: '', color: 'yellow',
    };
  }

  function remember(item, removed = false) {
    // 写入先于列表请求返回时，旧快照可能缺少本次写入，重新获取完整的当前视图。
    if (refreshing) refresh(panel.open && view !== 'search');
    items = items.filter(row => item.id !== row.id);
    if (!removed) items.unshift(item);
    repaint();
    renderItems();
  }

  function finishSaving() {
    saving = false;
    addBookmark.disabled = !fullList;
  }

  addBookmark.onclick = async () => {
    if (saving) return;
    saving = true;
    addBookmark.disabled = true;
    try {
      const saved = await api('annotations/create', draft('bookmark', anchors.bookmark()));
      const duplicate = items.some(row => row.id === saved.id);
      remember(saved);
      if (panel.open && view === 'bookmark') {
        list.scrollTop = 0;
        message(duplicate ? '此处已有书签' : '已添加书签');
      }
    } catch (error) {
      if (panel.open) message(error.message, true);
      else window.showMessage('warn', error.message);
    } finally {
      finishSaving();
    }
  };

  const color = () => editor.querySelector('input:checked').value;
  const identity = row => ({ id: row.id, version: row.version });
  const dirty = () => editing && (noteText.value !== editing.note || color() !== editing.color);
  function openEditor(row) {
    editing = row;
    markError.textContent = '';
    const bookmark = row.kind === 'bookmark';
    byId('editor-title').textContent = bookmark ? '编辑书签' : row.id ? '编辑划线与笔记' : '写笔记';
    byId('remove-mark').hidden = !row.id;
    const quote = editor.querySelector('blockquote');
    quote.textContent = row.quote || chapterLabel(row);
    quote.scrollTop = 0;
    editor.querySelector('fieldset').hidden = bookmark;
    for (const radio of editor.querySelectorAll('input')) radio.checked = radio.value === row.color;
    quote.dataset.color = bookmark ? '' : color();
    noteText.value = row.note;
    editor.showModal();
    window.addEventListener('beforeunload', guardDraft);
    noteText.focus({ preventScroll: true });
  }
  editor.addEventListener('change', () => {
    if (editing.kind === 'highlight') editor.querySelector('blockquote').dataset.color = color();
  });
  async function dismissEditor() {
    if (saving) return;
    if (!dirty() || await Dialogs.confirm({
      title: '放弃未保存的修改？', message: '关闭后将丢弃本次编辑的内容。', action: '放弃修改', danger: true,
    })) editor.close();
  }
  editor.querySelectorAll('[data-dismiss]').forEach(button => { button.onclick = dismissEditor; });
  editor.addEventListener('cancel', event => { event.preventDefault(); dismissEditor(); });
  function guardDraft(event) {
    if (editor.open && dirty()) { event.preventDefault(); event.returnValue = true; }
  }
  editor.addEventListener('close', () => window.removeEventListener('beforeunload', guardDraft));

  async function saveEdit(remove) {
    if (saving) return;
    if (remove && !await Dialogs.confirm({
      title: editing.kind === 'bookmark' ? '删除这个书签？' : '删除这条划线？',
      message: '附带的笔记也会从所有设备上移除。', action: '删除', danger: true,
    })) return;
    const note = noteText.value.trim();
    const swatch = color();
    markError.textContent = '';
    saving = true;
    const controls = editor.querySelectorAll('button, textarea, input');
    controls.forEach(control => { control.disabled = true; });
    try {
      if (remove) {
        await api('annotations/remove', identity(editing));
        remember(editing, true);
      } else {
        const saved = editing.id
          ? await api('annotations/edit', { ...identity(editing), note, color: swatch })
          : await api('annotations/create', { ...editing, note, color: swatch });
        remember(saved);
        if (!editing.id && (saved.note !== note || saved.color !== swatch)) {
          // 另一台设备先标记了同一处，保留当前输入供用户核对。
          markError.textContent = '此处已有划线，请先复制当前笔记，重新打开原划线后再编辑。';
          return;
        }
      }
      editor.close();
      const text = remove ? '已删除' : '已保存';
      if (panel.open) message(text);
      else window.showMessage('success', text);
    } catch (error) {
      markError.textContent = error.message;
    } finally {
      finishSaving();
      controls.forEach(control => { control.disabled = false; });
    }
  }
  byId('remove-mark').onclick = () => saveEdit(true);
  editor.querySelector('form').onsubmit = event => { event.preventDefault(); saveEdit(false); };

  function clearSelection() {
    selectionBar.hidden = true;
    selected = null;
    window.getSelection()?.removeAllRanges();
  }
  async function annotate(anchor, quick) {
    if (!anchor || saving) return;
    if (Array.from(anchor.quote).length > 2000) {
      window.showMessage('warn', '一次最多划线 2,000 字，请缩小选区');
      return;
    }
    clearSelection();
    clearMatch();
    const previous = items.find(row => row.kind === 'highlight' && row.chapter_index === chapter &&
      row.start === anchor.start && row.end === anchor.end && row.quote === anchor.quote);
    const data = previous || draft('highlight', anchor);
    if (previous || !quick) { openEditor(data); return; }
    saving = true;
    try {
      remember(await api('annotations/create', data));
      window.showMessage('success', shareHint);
    } catch (error) { window.showMessage('warn', error.message); }
    finally { finishSaving(); }
  }
  byId('note-paragraph').onclick = () => {
    const node = window.ttsParagraphs?.[window.selectedParagraphIndex]?.node;
    const anchor = node && anchors.paragraph(node);
    if (!anchor) { window.showMessage('info', '请先点选正文段落'); return; }
    window.UI.hideToolbar();
    annotate(anchor, false);
  };
  byId('highlight-text').onclick = () => annotate(selected, true);
  byId('annotate-text').onclick = () => annotate(selected, false);
  byId('find-text').onclick = () => {
    if (!selected) return;
    const query = selected.quote;
    if (Array.from(query).length > 100) {
      window.showMessage('warn', '搜索词最多 100 个字，请缩小选区');
      return;
    }
    clearSelection();
    showPanel('search', false);
    search(query);
  };
  selectionBar.querySelector('[data-dismiss]').onclick = clearSelection;
  // 鼠标点击浮条时保留原选区，触屏仍可拖动系统选区手柄。
  selectionBar.addEventListener('mousedown', event => event.preventDefault());
  function placeSelectionBar() {
    selected = !panel.open && !editor.open && anchors.selection();
    selectionBar.hidden = !selected;
    if (!selected) return;
    const rect = window.getSelection().getRangeAt(0).getBoundingClientRect();
    const area = main.getBoundingClientRect();
    if (rect.bottom < area.top || rect.top > area.bottom) { selectionBar.hidden = true; return; }
    const w = selectionBar.offsetWidth, h = selectionBar.offsetHeight;
    const left = Math.max(6, Math.min(innerWidth - w - 6, rect.left + (rect.width - w) / 2));
    const below = rect.bottom + 12;
    const coarse = window.matchMedia('(pointer: coarse)').matches;
    let top = rect.top - h - 10;
    if (top < area.top || (coarse && below + h <= area.bottom)) top = below;
    selectionBar.style.top = Math.max(area.top, Math.min(area.bottom - h - 6, top)) + 'px';
    selectionBar.style.left = left + 'px';
  }
  let frame;
  function scheduleSelection() {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(placeSelectionBar);
  }
  document.addEventListener('selectionchange', scheduleSelection);
  main.addEventListener('scroll', () => { if (selected) scheduleSelection(); }, { passive: true });
  window.addEventListener('resize', () => { if (selected) scheduleSelection(); });

  // 点中已有划线时直接编辑，普通段落点击仍交给朗读工具。
  content.addEventListener('click', event => {
    if (event.target.closest('a[href]') || !window.getSelection().isCollapsed ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    for (const row of items) {
      if (row.kind !== 'highlight' || row.chapter_index !== chapter) continue;
      if (anchors.hitTest(row, event.clientX, event.clientY)) {
        event.stopImmediatePropagation();
        clearMatch();
        openEditor(row);
        return;
      }
    }
  }, true);
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey ||
        event.target.isContentEditable || event.target.closest?.('input, textarea, select, dialog, [popover]')) return;
    if (event.key === '/') {
      event.preventDefault();
      showPanel('search');
    } else if (event.key === 'Escape' && (!selectionBar.hidden || !matchBar.hidden)) {
      event.preventDefault();
      if (!selectionBar.hidden) clearSelection();
      else clearMatch();
    }
  }, true);
})();
