window.Shelf = (() => {
  const byId = id => document.getElementById(id);
  const cards = () => [...document.querySelectorAll('.book-card')];
  const search = byId('search');
  const selectAll = byId('select-all');
  const batch = byId('batch');
  const manage = byId('manage');
  const recent = byId('recent');
  const checked = card => card.querySelector('.book-select');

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
  window.addEventListener('storage', applyTheme);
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
      if (panel.contains(byId('message-container'))) document.body.append(byId('message-container'));
    });
  }

  function showDetails(card) {
    const content = byId('detail-content');
    content.replaceChildren();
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
    open('book-panel');
  }
  document.addEventListener('click', event => {
    const trigger = event.target.closest('[data-panel]');
    if (trigger) open(trigger.dataset.panel);
    const detail = event.target.closest('.details');
    if (detail) showDetails(detail.closest('.book-card'));
  });

  // 续读只取本机保存过滚动位置的书。服务端记录的是独立的朗读进度。
  function showRecent() {
    let latest;
    for (const link of document.querySelectorAll('.book-card .resume-link:not([hidden])')) {
      if (!latest || Number(link.dataset.lastRead) > Number(latest.dataset.lastRead)) latest = link;
    }
    recent.hidden = !latest;
    if (!latest) return;
    const card = latest.closest('.book-card');
    const chapter = Number(new URL(latest.href).searchParams.get('resume_chapter')) + 1;
    const count = Number(latest.dataset.chapters);
    recent.querySelector('.recent-cover').replaceChildren(card.querySelector('.cover').cloneNode(true));
    recent.querySelector('h2').textContent = card.querySelector('.book-title').textContent;
    recent.querySelector('.recent-meta span').textContent = chapter <= count
      ? `第 ${chapter} 节 / 共 ${count} 节` : `共 ${count} 节`;
    recent.querySelector('.progress-track').hidden = !count || chapter > count;
    recent.querySelector('.progress-fill').style.width = (chapter / count * 100) + '%';
    byId('continue-link').href = latest.href;
  }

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
    for (const card of all) {
      const text = card.querySelector('.book-title').textContent + ' ' + card.querySelector('.author').textContent;
      card.hidden = !text.toLowerCase().includes(query);
      // 筛选后不能把已不可见的书交给批量操作。
      if (batch && (card.hidden || batch.hidden)) checked(card).checked = false;
    }
    const visible = all.filter(card => !card.hidden);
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
  }
  return { open, refresh };
})();
