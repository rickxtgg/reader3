// 浏览器阅读位置与服务器上的朗读进度分别保存。
window.ReadingPosition = (() => {
  const key = id => 'reader3_scroll_' + id;

  function read(storageKey) {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey));
      if (Number.isSafeInteger(saved?.chapter) && saved.chapter >= 0 &&
          Number.isFinite(saved.scroll) && saved.scroll >= 0 && saved.scroll <= 1 &&
          (saved.href === undefined || typeof saved.href === 'string')) return saved;
    } catch {}
    return null;
  }

  function write(storageKey, position) {
    try { localStorage.setItem(storageKey, JSON.stringify(position)); } catch {}
  }

  // 翻章只在本标签页留下一次性目标。下一章的预取、自动连播、浏览器返回都不算主动翻章。
  const turnKey = 'reader3_chapter_turn';
  function prepareNavigation(url) {
    // 离开时仍会刷写先前的手动滚动，但不要把旧页惯性滚动记成更新的进度。
    ignoreScroll();
    try {
      sessionStorage.setItem(turnKey, JSON.stringify({
        url: new URL(url, location.href).href,
        book: document.getElementById('main').dataset.progressKey,
        timestamp: Date.now(),
      }));
    } catch {}
  }

  function takeNavigation(book) {
    try {
      const raw = sessionStorage.getItem(turnKey);
      sessionStorage.removeItem(turnKey);
      const turn = JSON.parse(raw);
      const age = Date.now() - turn?.timestamp;
      if (turn?.book === book && turn.url === location.href &&
          Number.isFinite(turn.timestamp) && age >= 0 && age < 60000) return turn;
    } catch {}
    return null;
  }

  // 平滑滚动会触发多次 scroll。等用户手动接管，比按固定时长屏蔽事件更可靠。
  let automatic = false;
  function ignoreScroll() { automatic = true; }

  function watchBookAnchors(turn, confirm) {
    const content = document.getElementById?.('book-content');
    // EPUB 与页面中的控件可能重名。仅在浏览器会选中正文以外的元素时校正位置。
    function correctTarget() {
      let name = location.hash.slice(1);
      if (!content || !name) return;
      try { name = decodeURIComponent(name); } catch {}
      const native = document.getElementById(name);
      if (!native || content.contains(native)) return;
      const targets = [...content.querySelectorAll('[id], a[name]')];
      const target = targets.find(el => el.id === name) || targets.find(el => el.name === name);
      target?.scrollIntoView({ block: 'start' });
    }
    window.addEventListener('pageshow', event => {
      if (event.persisted) return ignoreScroll();
      if (!location.hash) {
        if (turn) confirm(turn.timestamp);
        return;
      }
      setTimeout(() => {
        correctTarget();
        if (turn) confirm(turn.timestamp);
      }, 0);
    });
    window.addEventListener('popstate', ignoreScroll);
    window.addEventListener('hashchange', correctTarget);
    document.addEventListener?.('click', event => {
      if (event.defaultPrevented || event.button !== 0 ||
          event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
      const link = event.target.closest?.('#book-content a[href], #sidebar a.toc-link');
      if (!link || (link.target && link.target !== '_self')) return;
      const toc = link.matches?.('#sidebar a.toc-link');
      if (!link.getAttribute('href')?.startsWith('#')) {
        if (toc) prepareNavigation(link.href);
        return;
      }
      ignoreScroll();
      const timestamp = Date.now();
      // 再点同一条脚注时浏览器不触发 hashchange。正文脚注临时跳转不覆盖阅读位置。
      const repeated = location.hash === link.hash;
      setTimeout(() => {
        if (location.hash !== link.hash) return;
        if (toc || repeated) correctTarget();
        if (toc) confirm(timestamp);
      }, 0);
    });
  }

  function watch(main, restore) {
    const turn = takeNavigation(main.dataset.progressKey);
    const historyVisit = window.performance?.getEntriesByType?.('navigation')[0]?.type === 'back_forward';
    automatic = Boolean(location.hash || turn || historyVisit);
    const storageKey = key(main.dataset.progressKey);
    const chapter = Number(main.dataset.chapterIndex);
    const href = main.dataset.currentHref;
    let timer = null;
    let pending = null;
    let restoredTop = null;
    let moved = false;
    function save() {
      if (!pending) return;
      clearTimeout(timer);
      timer = null;
      // 另一个标签页可能已写入更新的位置，按滚动时间而非定时器触发时间排序。
      const timestamp = read(storageKey)?.timestamp;
      if (!Number.isFinite(timestamp) || timestamp <= pending.timestamp || timestamp > Date.now()) {
        write(storageKey, pending);
      }
      pending = null;
    }
    function position(timestamp) {
      const range = main.scrollHeight - main.clientHeight;
      const scroll = range > 0 ? Math.min(1, Math.max(0, main.scrollTop / range)) : 0;
      return { chapter, href, scroll, timestamp };
    }
    watchBookAnchors(historyVisit ? null : turn, timestamp => {
      if (!automatic) return;
      pending = position(timestamp);
      save();
    });
    function manual() { automatic = false; }
    main.addEventListener('wheel', manual, { passive: true });
    main.addEventListener('touchmove', manual, { passive: true });
    main.addEventListener('pointerdown', manual);
    document.addEventListener?.('keydown', event => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key) &&
          !event.defaultPrevented && !event.target?.closest?.('input, textarea, select, dialog, [popover]')) manual();
    });
    main.addEventListener('scroll', () => {
      if (automatic) return;
      // 恢复 scrollTop 本身也会触发 scroll，不应把它当成一次新的阅读。
      const restored = main.scrollTop === restoredTop;
      restoredTop = null;
      if (restored) return;
      moved = true;
      pending = position(Date.now());
      clearTimeout(timer);
      timer = setTimeout(save, 300);
    });
    window.addEventListener('pagehide', save);
    document.addEventListener?.('visibilitychange', () => {
      if (document.visibilityState === 'hidden') save();
    });
    if (restore && !turn && !historyVisit) {
      window.addEventListener('load', () => {
        if (moved || location.hash || automatic) return;
        const saved = read(storageKey);
        if (!saved || (saved.href ? saved.href !== href : saved.chapter !== chapter)) return;
        main.scrollTop = saved.scroll * Math.max(0, main.scrollHeight - main.clientHeight);
        restoredTop = main.scrollTop;
      }, { once: true });
    }
    return storageKey;
  }

  function refreshShelf() {
    const links = document.querySelectorAll('a[data-progress-key]');
    const counts = new Map();
    for (const { dataset } of links) {
      counts.set(dataset.bookId, (counts.get(dataset.bookId) || 0) + 1);
    }
    for (const link of links) {
      const { bookId, progressKey, chapters } = link.dataset;
      const storageKey = key(progressKey);
      let saved = read(storageKey);
      // 旧键只有书名，存在同名书时保留原值，避免串到另一份副本。
      if (!saved && link.dataset.legacyProgress !== '0' && counts.get(bookId) === 1) {
        saved = read('reader3_' + bookId);
        if (saved && saved.chapter < Number(chapters)) write(storageKey, saved);
      }
      const url = new URL(link.href);
      url.searchParams.delete('resume_chapter');
      url.searchParams.delete('resume_href');
      link.hidden = !saved || (!saved.href && saved.chapter >= Number(chapters));
      link.dataset.lastRead = saved?.timestamp || 0;
      if (!link.hidden) {
        url.searchParams.set('resume_chapter', saved.chapter);
        if (saved.href) url.searchParams.set('resume_href', saved.href);
      }
      link.href = url.href;
    }
  }
  return { watch, refreshShelf, prepareNavigation, ignoreScroll };
})();
