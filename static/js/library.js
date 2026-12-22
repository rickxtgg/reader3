window.Shelf = (() => {
  const byId = id => document.getElementById(id);
  // 导入或移入备份区会整体替换书架。每次换架只索引一次书卡和检索文字。
  let indexedGrid, indexedCards;
  const titles = new WeakMap(), checkboxes = new WeakMap();
  function cards() {
    const grid = byId('book-cards');
    if (grid !== indexedGrid) {
      indexedGrid = grid;
      indexedCards = [...document.querySelectorAll('.book-card')];
    }
    return indexedCards;
  }
  const search = byId('search');
  const selectAll = byId('select-all');
  const batch = byId('batch');
  const manage = byId('manage');
  const recent = byId('recent');
  function checked(card) {
    if (!checkboxes.has(card)) checkboxes.set(card, card.querySelector('.book-select'));
    return checkboxes.get(card);
  }

  function applyTheme() {
    try {
      const theme = localStorage.getItem('reader3_theme');
      for (const name of ['dark', 'eye-care', 'cute', 'fresh', 'lavender']) {
        document.body.classList.toggle('theme-' + name, name === theme);
      }
    } catch {}
  }
  function setView(view) {
    document.body.classList.toggle('list-view', view === 'list');
    for (const button of document.querySelectorAll('[data-view]')) {
      button.setAttribute('aria-pressed', button.dataset.view === view);
    }
  }
  applyTheme();
  window.addEventListener('pageshow', applyTheme);
  window.addEventListener('storage', event => {
    if (!event.key || event.key === 'reader3_theme') applyTheme();
  });
  try { setView(localStorage.getItem('reader3_view') === 'list' ? 'list' : 'grid'); } catch {}
  for (const button of document.querySelectorAll('[data-view]')) {
    button.addEventListener('click', () => {
      setView(button.dataset.view);
      try { localStorage.setItem('reader3_view', button.dataset.view); } catch {}
    });
  }

  function open(id) {
    const panel = byId(id);
    panel.showModal();
    panel.querySelector('.panel-body').scrollTop = 0;
  }
  for (const panel of document.querySelectorAll('.drawer')) {
    panel.querySelector('[data-close]').onclick = () => panel.close();
    panel.addEventListener('click', event => {
      if (event.target === panel && event.clientX < panel.getBoundingClientRect().left) panel.close();
    });
    panel.addEventListener('close', () => {
      if (panel === byId('book-panel')) detailCard = null;
      if (panel.contains(byId('message-container'))) document.body.append(byId('message-container'));
    });
  }

  let detailCard;
  function renderDetails(card) {
    detailCard = card;
    const content = byId('detail-content');
    content.replaceChildren();
    content.dataset.bookKey = card.querySelector('.resume-link').dataset.progressKey;
    for (const selector of ['.cover', '.book-title', '.author', '.book-data', '.resume-link', '.btn']) {
      const node = card.querySelector(selector).cloneNode(true);
      if (selector === '.resume-link') {
        if (node.hidden) continue;
        node.removeAttribute('data-progress-key');
        node.className = 'primary';
      } else if (selector === '.btn' && content.querySelector('.primary')) {
        node.textContent = '从头阅读';
      }
      node.hidden = false;
      content.append(node);
    }
    const handoff = card.querySelector('.handoff');
    if (handoff) content.querySelector('.book-data').append(handoff.cloneNode(true));
  }
  function refreshDetails() {
    if (!byId('book-panel').open || !detailCard) return;
    const content = byId('detail-content');
    if (!byId('book-cards').contains(detailCard)) {
      // 导入或恢复后，同名的新副本不能沿用原来详情中的阅读和朗读链接。
      const card = cards().find(item =>
        item.querySelector('.resume-link').dataset.progressKey === content.dataset.bookKey);
      if (card) renderDetails(card);
      else byId('book-panel').close();
      return;
    }
    const local = detailCard.querySelector('.resume-link');
    const copy = content.querySelector('.primary');
    if (local.hidden ? copy : !copy) renderDetails(detailCard);
    else if (copy && copy.href !== local.href) copy.href = local.href;
  }
  function showDetails(card) {
    renderDetails(card);
    open('book-panel');
    refreshHandoffs();
  }
  document.addEventListener('click', event => {
    const trigger = event.target.closest('[data-panel]');
    if (trigger) open(trigger.dataset.panel);
    const detail = event.target.closest('.details');
    if (detail) showDetails(detail.closest('.book-card'));
  });

  // 本机最近阅读优先。首次用新设备打开书架时，在同一位置提供其他设备的接读入口。
  function showRecent(remoteOnly = false) {
    if (!remoteOnly) refreshDetails();
    let latest;
    for (const link of document.querySelectorAll('.book-card .resume-link:not([hidden])')) {
      if (!latest || Number(link.dataset.lastRead) > Number(latest.dataset.lastRead)) latest = link;
    }
    const local = Boolean(latest);
    if (local && remoteOnly) return;
    if (!local) {
      for (const link of document.querySelectorAll('.book-card .handoff')) {
        if (!latest || Number(link.dataset.updatedAt) > Number(latest.dataset.updatedAt)) latest = link;
      }
    }
    recent.hidden = !latest;
    if (!latest) return;
    const card = latest.closest('.book-card');
    const meta = recent.querySelector('.recent-meta span');
    const bar = recent.querySelector('.progress-track');
    recent.querySelector('.eyebrow span').textContent = local ? '最近阅读' : '其他设备最近阅读';
    byId('continue-link').querySelector('span').textContent = local ? '继续阅读' : latest.querySelector('.handoff-device').textContent;
    recent.querySelector('.recent-cover').replaceChildren(card.querySelector('.cover').cloneNode(true));
    recent.querySelector('h2').textContent = card.querySelector('.book-title').textContent;
    if (local) {
      const chapter = Number(new URL(latest.href).searchParams.get('resume_chapter')) + 1;
      const count = Number(latest.dataset.chapters);
      meta.textContent = chapter <= count ? `第 ${chapter} 节 / 共 ${count} 节` : `共 ${count} 节`;
      bar.hidden = !count || chapter > count;
      if (!bar.hidden) recent.querySelector('.progress-fill').style.width = (chapter / count * 100) + '%';
    } else {
      meta.textContent = latest.querySelector('.handoff-position').textContent;
      bar.hidden = true;
    }
    byId('continue-link').href = latest.href;
  }

  const devices = new Map([['desktop', '电脑'], ['phone', '手机'], ['tablet', '平板']]);
  const validIndex = value => Number.isSafeInteger(value) && value >= 0;
  function updateHandoff(parent, row, href) {
    let link = parent.querySelector('.handoff');
    if (!row) {
      link?.remove();
      return;
    }
    // 位置刷新时复用链接，保留书卡和详情内的键盘焦点。
    if (!link) {
      link = byId('handoff-template').content.firstElementChild.cloneNode(true);
      const actions = parent.querySelector('.book-actions');
      if (actions) actions.before(link);
      else parent.append(link);
    }
    link.href = href;
    link.dataset.updatedAt = row.updated_at;
    link.querySelector('.handoff-device').textContent = '接着' + devices.get(row.device_type) + '读';
    link.querySelector('.handoff-position').textContent = `第 ${row.chapter_index + 1} 节` +
      (row.paragraph_index === null ? '' : ` · 第 ${row.paragraph_index + 1} 段`);
  }

  function renderHandoffs(positions) {
    const entries = new Map();
    for (const row of positions) {
      if (!devices.has(row?.device_type) || typeof row.record_id !== 'string' || !/^[a-f0-9]{32}$/.test(row.record_id) ||
          !validIndex(row.chapter_index) || (row.paragraph_index !== null && !validIndex(row.paragraph_index)) ||
          !Number.isFinite(row.updated_at)) continue;
      entries.set(row.progress_key, row);
    }
    const details = byId('detail-content');
    let detailRow, detailUrl;
    for (const card of cards()) {
      const local = card.querySelector('.resume-link');
      const row = entries.get(local.dataset.progressKey);
      if (!row || row.chapter_index >= Number(local.dataset.chapters)) {
        updateHandoff(card, null);
        continue;
      }
      // 书名相同的副本可能来自不同目录。只使用当前书卡已给出的本机目录或局域网代号。
      const url = new URL(local.href);
      url.pathname += '/' + row.chapter_index;
      url.searchParams.delete('resume_chapter');
      url.searchParams.delete('resume_href');
      url.searchParams.set('handoff', row.record_id);
      updateHandoff(card, row, url.href);
      if (details.dataset.bookKey === row.progress_key) {
        detailRow = row;
        detailUrl = url.href;
      }
    }
    if (byId('book-panel').open) updateHandoff(details.querySelector('.book-data'), detailRow, detailUrl);
    showRecent(true);
  }

  // 书架、详情共享一次批量请求。本机其他标签滚动引发的 storage 事件只更新本机位置。
  let fetchedGrid, lastRequest = 0, generation = 0;
  async function refreshHandoffs() {
    const grid = byId('book-cards');
    if (document.hidden || !window.ReadingPosition?.deviceId || !grid.querySelector('.resume-link')) return;
    if (grid === fetchedGrid && Date.now() - lastRequest < 3000) return;
    fetchedGrid = grid;
    lastRequest = Date.now();
    const request = ++generation;
    const device = window.ReadingPosition.deviceId();
    if (!device) return renderHandoffs([]);
    let data;
    try {
      const response = await fetch('/api/reading-position?device_id=' + encodeURIComponent(device), {
        cache: 'no-store', signal: window.AbortSignal?.timeout?.(10000),
      });
      if (response.status >= 500) return;
      data = response.ok ? await response.json() : null;
    } catch { return; } // 网络暂时不可用时，仍可使用书库和本机记录。
    if (request === generation && grid === byId('book-cards')) {
      renderHandoffs(Array.isArray(data?.positions) ? data.positions : []);
    }
  }
  window.addEventListener('focus', refreshHandoffs);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) fetchedGrid = null;
    else refreshHandoffs();
  });
  window.addEventListener('pagehide', () => {
    generation++;
    fetchedGrid = null;
  });

  function updateSelection(visible) {
    const count = visible.filter(card => checked(card).checked).length;
    selectAll.disabled = !visible.length;
    selectAll.checked = count > 0 && count === visible.length;
    selectAll.indeterminate = count > 0 && count < visible.length;
    byId('selection-count').textContent = '已选 ' + count + ' 本';
    byId('move-selected').disabled = !count;
  }

  function filter() {
    const query = search.value.trim().toLowerCase();
    document.body.classList.toggle('searching', Boolean(query));
    const all = cards();
    const visible = [];
    for (const card of all) {
      if (query && !titles.has(card)) {
        const text = card.querySelector('.book-title').textContent + ' ' + card.querySelector('.author').textContent;
        titles.set(card, text.toLowerCase());
      }
      const hidden = !!query && !titles.get(card).includes(query);
      if (card.hidden !== hidden) card.hidden = hidden;
      if (!hidden) visible.push(card);
      // 筛选后不能把已不可见的书交给批量操作。
      if (batch && (hidden || batch.hidden) && checked(card).checked) checked(card).checked = false;
    }
    byId('book-count').textContent = visible.length + ' 本';
    byId('no-results').hidden = !all.length || visible.length > 0;
    if (!manage) return;
    manage.disabled = !all.length;
    updateSelection(visible);
  }

  search.addEventListener('input', filter);
  byId('clear-search').onclick = () => {
    search.value = '';
    filter();
    search.focus();
  };
  manage?.addEventListener('click', () => {
    batch.hidden = !batch.hidden;
    manage.setAttribute('aria-pressed', !batch.hidden);
    manage.querySelector('span').textContent = batch.hidden ? '批量管理' : '完成';
    document.body.classList.toggle('managing', !batch.hidden);
    filter();
  });
  document.addEventListener('change', event => {
    if (event.target !== selectAll && !event.target.matches('.book-select')) return;
    const visible = cards().filter(card => !card.hidden);
    if (event.target === selectAll) {
      for (const card of visible) checked(card).checked = selectAll.checked;
    }
    updateSelection(visible);
  });

  function refresh() {
    if (batch && !batch.hidden && !cards().length) manage.click();
    showRecent();
    filter();
    if (fetchedGrid !== byId('book-cards')) refreshHandoffs();
  }
  return { open, refresh, showRecent };
})();
