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

  function watchBookAnchors() {
    const content = document.getElementById?.('book-content');
    if (!content) return;
    // EPUB 与页面中的控件可能重名。仅在浏览器会选中正文以外的元素时校正位置。
    function correctTarget() {
      let name = location.hash.slice(1);
      if (!name) return;
      try { name = decodeURIComponent(name); } catch {}
      const native = document.getElementById(name);
      if (!native || content.contains(native)) return;
      const targets = [...content.querySelectorAll('[id], a[name]')];
      const target = targets.find(el => el.id === name) || targets.find(el => el.name === name);
      target?.scrollIntoView({ block: 'start' });
    }
    window.addEventListener('pageshow', event => {
      if (!event.persisted && location.hash) setTimeout(correctTarget, 0);
    });
    window.addEventListener('hashchange', correctTarget);
    // 再点同一条脚注时浏览器不触发 hashchange。
    document.addEventListener('click', event => {
      if (!location.hash || event.defaultPrevented || event.button !== 0 ||
          event.ctrlKey || event.altKey || event.shiftKey || event.metaKey) return;
      const link = event.target.closest?.('#book-content a[href], #sidebar a.toc-link');
      if (link?.hash === location.hash && link.getAttribute('href')?.startsWith('#')) {
        setTimeout(correctTarget, 0);
      }
    });
  }

  function watch(main, restore) {
    watchBookAnchors();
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
    main.addEventListener('scroll', () => {
      // 恢复 scrollTop 本身也会触发 scroll，不应把它当成一次新的阅读。
      const restored = main.scrollTop === restoredTop;
      restoredTop = null;
      if (restored) return;
      moved = true;
      const range = main.scrollHeight - main.clientHeight;
      const scroll = range > 0 ? Math.min(1, Math.max(0, main.scrollTop / range)) : 0;
      pending = { chapter, href, scroll, timestamp: Date.now() };
      clearTimeout(timer);
      timer = setTimeout(save, 300);
    });
    window.addEventListener('pagehide', save);
    document.addEventListener?.('visibilitychange', () => {
      if (document.visibilityState === 'hidden') save();
    });
    if (restore) {
      window.addEventListener('load', () => {
        if (moved || location.hash) return;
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
  return { watch, refreshShelf };
})();
