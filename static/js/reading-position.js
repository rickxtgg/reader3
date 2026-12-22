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
    try {
      localStorage.setItem(storageKey, JSON.stringify(position));
      return true;
    } catch { return false; }
  }

  // 标识只属于当前浏览器和站点。存储不可用时，不为每一次滚动生成临时设备。
  function deviceId() {
    const name = 'reader3_device_id';
    try {
      const stored = localStorage.getItem(name);
      if (/^[0-9a-f]{32}$/.test(stored)) return stored;
      const bytes = window.crypto.getRandomValues(new Uint8Array(16));
      const id = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
      localStorage.setItem(name, id);
      if (localStorage.getItem(name) === id) return id;
    } catch {}
    return null;
  }

  function deviceType() {
    const ua = window.navigator?.userAgent || '';
    if (/iPad|Tablet/i.test(ua) || (/Macintosh/i.test(ua) && navigator.maxTouchPoints > 1) ||
        (/Android/i.test(ua) && !/Mobile/i.test(ua))) return 'tablet';
    return /iPhone|iPod|Mobile/i.test(ua) ? 'phone' : 'desktop';
  }

  const clamp = value => Math.max(0, Math.min(1, value));
  const fraction = value => Number.isFinite(value) && value >= 0 && value <= 1;

  // 两台设备的行宽、字号和段落高度可能完全不同。以正文顶部附近的段落为基准，
  // 只传叶子段序号和段内的纵向比例。没有可用段落时仍可按章节比例接读。
  function paragraphLocator(main) {
    let nodes;
    function paragraphs() {
      if (!nodes) {
        const content = document.getElementById('book-content');
        const selectors = 'p, div, h1, h2, h3, h4, h5, h6, li, blockquote, td, th, pre';
        nodes = Array.from(content?.querySelectorAll(selectors) || [])
          .filter(node => !node.querySelector(selectors));
      }
      return nodes;
    }
    const line = () => main.getBoundingClientRect().top + 24;

    function capture(scroll) {
      if (!scroll) return null;
      const list = paragraphs();
      if (!list.length) return null;
      // 防抖期间可能已开始自动跟读，用保存时的滚动比例还原当时视线的位置。
      const y = line() + scroll * (main.scrollHeight - main.clientHeight) - main.scrollTop;
      let low = 0, high = list.length, index, rect;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        // 隐藏的注释和空段落没有高度。跳过它们，但保留完整列表的序号。
        let i = mid;
        let box = list[i].getBoundingClientRect();
        while (!box.height && ++i < high) box = list[i].getBoundingClientRect();
        if (i < high && box.bottom <= y) {
          low = i + 1;
        } else {
          if (i < high) { index = i; rect = box; }
          high = mid;
        }
      }
      if (!rect || rect.top > y + main.clientHeight) return null;
      return { paragraph_index: index, offset: clamp((y - rect.top) / rect.height) };
    }

    function restore(record) {
      const range = Math.max(0, main.scrollHeight - main.clientHeight);
      const index = record.paragraph_index;
      if (Number.isSafeInteger(index) && index >= 0 && fraction(record.offset)) {
        const rect = paragraphs()[index]?.getBoundingClientRect();
        if (rect?.height) {
          const top = main.scrollTop + rect.top + record.offset * rect.height - line();
          main.scrollTop = Math.max(0, Math.min(range, top));
          return;
        }
      }
      main.scrollTop = range * record.scroll;
    }
    return { capture, restore };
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
    let anchorTimer;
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
      anchorTimer = setTimeout(() => {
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
      clearTimeout(anchorTimer);
      anchorTimer = setTimeout(() => {
        if (location.hash !== link.hash) return;
        if (toc || repeated) correctTarget();
        if (toc) confirm(timestamp);
      }, 0);
    });
    return () => clearTimeout(anchorTimer);
  }

  function watch(main, restore) {
    const turn = takeNavigation(main.dataset.progressKey);
    const historyVisit = window.performance?.getEntriesByType?.('navigation')[0]?.type === 'back_forward';
    automatic = Boolean(location.hash || turn || historyVisit);
    const storageKey = key(main.dataset.progressKey);
    const chapter = Number(main.dataset.chapterIndex);
    const href = main.dataset.currentHref;
    const locator = paragraphLocator(main);
    const url = new URL(location.href);
    const requested = url.searchParams.get('handoff');
    if (requested !== null && restore && !historyVisit) {
      // 若字体加载前用户已开始滚动，刷新时也应按新的本机位置继续读。
      url.searchParams.delete('handoff');
      try { window.history.replaceState(window.history.state, '', url.href); } catch {}
    }
    const openedAt = Date.now();
    let timer = null;
    let pending = null;
    let restoredTop = null;
    let moved = false;
    let syncWarning = false;
    let syncRequest = 0;
    let resumeWhenVisible;

    async function send(position) {
      const id = deviceId();
      const { bookId, bookDir, progressKey } = main.dataset;
      if (!id || !bookId || !bookDir || !progressKey) return;
      const request = ++syncRequest;
      let warning = '阅读位置已保存在本机，暂时无法同步到其他设备';
      try {
        const anchor = locator.capture(position.scroll);
        const response = await fetch('/api/reading-position', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          keepalive: true,
          body: JSON.stringify({
            book_id: bookId, directory: bookDir, progress_key: progressKey,
            chapter_index: chapter, chapter_href: href, read_at: position.timestamp,
            device_id: id, device_type: deviceType(), scroll: position.scroll,
            paragraph_index: anchor?.paragraph_index ?? null, offset: anchor?.offset ?? 0,
          }),
        });
        if (response.status === 401) warning = '配对已过期，阅读位置仅保存在本机，请返回书库重新配对';
        if (response.status === 409) warning = '书籍已变更，无法同步阅读位置，请返回书库刷新';
        if (!response.ok) throw new Error();
        if (request === syncRequest) syncWarning = false;
      } catch {
        if (request === syncRequest && !syncWarning && document.visibilityState !== 'hidden') {
          window.showMessage?.('warn', warning);
          syncWarning = true;
        }
      }
    }

    function remember(position, sync) {
      // 另一个标签页可能已写入更新的位置，按滚动时间而非定时器触发时间排序。
      const timestamp = read(storageKey)?.timestamp;
      if (Number.isFinite(timestamp) && timestamp > position.timestamp && timestamp <= Date.now()) return;
      if (write(storageKey, position) && sync) send(position);
    }
    function save() {
      if (!pending) return;
      clearTimeout(timer);
      timer = null;
      remember(pending, true);
      pending = null;
    }
    function position(timestamp) {
      const range = main.scrollHeight - main.clientHeight;
      const scroll = range > 0 ? clamp(main.scrollTop / range) : 0;
      return { chapter, href, scroll, timestamp };
    }
    function confirmTurn(timestamp) {
      if (!automatic) return;
      if (document.visibilityState === 'hidden') {
        resumeWhenVisible = () => confirmTurn(timestamp);
        return;
      }
      pending = position(timestamp);
      save();
    }
    const cancelAnchor = watchBookAnchors(historyVisit ? null : turn, confirmTurn);
    function manual() {
      automatic = false;
      if (requested !== null) moved = true;
    }
    main.addEventListener('wheel', manual, { passive: true });
    main.addEventListener('touchmove', manual, { passive: true });
    main.addEventListener('pointerdown', manual);
    document.addEventListener?.('keydown', event => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key) &&
          !event.defaultPrevented && !event.target?.closest?.('input, textarea, select, dialog, [popover]')) manual();
    });
    main.addEventListener('scroll', () => {
      if (automatic || document.visibilityState === 'hidden') return;
      // 恢复 scrollTop 本身也会触发 scroll，不应把它当成一次新的阅读。
      const restored = main.scrollTop === restoredTop;
      restoredTop = null;
      if (restored) return;
      moved = true;
      pending = position(Date.now());
      clearTimeout(timer);
      timer = setTimeout(save, 300);
    });
    window.addEventListener('pagehide', () => {
      // 取消本次进入页面时尚未完成的定位，浏览器返回后仍允许主动选择目录。
      moved = true;
      cancelAnchor();
      resumeWhenVisible = null;
      save();
    });
    document.addEventListener?.('visibilitychange', () => {
      if (document.visibilityState === 'hidden') save();
      else if (resumeWhenVisible) {
        resumeWhenVisible();
        resumeWhenVisible = null;
      }
    });
    if (restore && !turn && !historyVisit) {
      function applyPosition() {
        if (moved || location.hash || automatic) return;
        if (requested !== null) {
          if (document.visibilityState === 'hidden') {
            resumeWhenVisible = applyPosition;
            return;
          }
          let record;
          try { record = JSON.parse(main.dataset.handoff); } catch {}
          if (!requested || record?.record_id !== requested || record.chapter_index !== chapter ||
              !fraction(record.scroll)) {
            window.showMessage?.('warn', '接读位置已变化，请返回书库刷新');
            return;
          }
          ignoreScroll();
          locator.restore(record);
          remember(position(openedAt), false);
          return;
        }
        const saved = read(storageKey);
        if (!saved || (saved.href ? saved.href !== href : saved.chapter !== chapter)) return;
        main.scrollTop = saved.scroll * Math.max(0, main.scrollHeight - main.clientHeight);
        restoredTop = main.scrollTop;
      }
      window.addEventListener('load', () => {
        if (requested !== null && document.fonts?.ready) document.fonts.ready.then(applyPosition);
        else applyPosition();
      }, { once: true });
    }
    return storageKey;
  }

  let shelfGrid, counts, byStorageKey;
  function refreshShelf(changedKey) {
    const grid = document.getElementById('book-cards');
    let links;
    if (changedKey && byStorageKey && shelfGrid === grid) {
      links = byStorageKey.get(changedKey) || [];
    } else {
      links = document.querySelectorAll('a[data-progress-key]');
      shelfGrid = grid;
      counts = new Map();
      byStorageKey = new Map();
      for (const link of links) {
        const { bookId, progressKey } = link.dataset;
        counts.set(bookId, (counts.get(bookId) || 0) + 1);
        const id = key(progressKey);
        if (!byStorageKey.has(id)) byStorageKey.set(id, []);
        byStorageKey.get(id).push(link);
      }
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
      if (!saved && link.hidden && !Number(link.dataset.lastRead)) continue;
      const url = new URL(link.href);
      url.searchParams.delete('resume_chapter');
      url.searchParams.delete('resume_href');
      link.hidden = !saved || (!saved.href && saved.chapter >= Number(chapters));
      link.dataset.lastRead = saved?.timestamp || 0;
      if (!link.hidden) {
        url.searchParams.set('resume_chapter', saved.chapter);
        if (saved.href) url.searchParams.set('resume_href', saved.href);
      }
      if (link.href !== url.href) link.href = url.href;
    }
  }
  return { watch, refreshShelf, prepareNavigation, ignoreScroll, deviceId };
})();
