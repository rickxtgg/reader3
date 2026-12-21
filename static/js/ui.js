(() => {
  function initImageRewrite(bookId) {
    try {
      const container = document.getElementById('book-content');
      if (!container) return;
      const dir = window.BOOK_DIR || '';
      const q = dir ? ('?dir=' + encodeURIComponent(dir)) : '';
      const imgs = container.querySelectorAll('img');
      imgs.forEach(img => {
        const src = img.getAttribute('src') || '';
        if (!src) return;
        const lower = src.toLowerCase();
        const isAbsolute = lower.startsWith('http://') || lower.startsWith('https://') || lower.startsWith('data:') || lower.startsWith('/');
        if (isAbsolute) return;
        const name = src.split('/').pop();
        img.setAttribute('src', `/read/${encodeURIComponent(bookId)}/images/${encodeURIComponent(name)}${q}`);
      });
    } catch {}
  }

  function initParagraphSelection(selectorsCsv) {
    const contentArea = document.querySelector('.content-area') || document.querySelector('.book-content') || document.querySelector('.content') || document.body;
    if (!contentArea) return;
    const selectors = (selectorsCsv || '').split(',').map(s => s.trim()).filter(Boolean);
    const matchesParagraph = (el) => selectors.some(sel => el.matches && el.matches(sel));
    contentArea.addEventListener('click', function(e) {
      if (e.target.closest('a[href]') || !window.getSelection().isCollapsed) return;
      let target = e.target;
      while (target && target !== contentArea) {
        if (matchesParagraph(target)) {
          let list = window.ttsParagraphs || [];
          if (!list.length && typeof window.initTTSParagraphs === 'function') {
            try { window.initTTSParagraphs(false); } catch {}
            list = window.ttsParagraphs || [];
          }
          const idx = list.findIndex(p => p.node === target);
          if (idx >= 0) {
            selectParagraph(idx, 'auto');
          }
          return;
        }
        target = target.parentElement;
      }
    });
  }

  function initBlankCloseListener() {
    document.addEventListener('click', function(e) {
      const toolbar = document.getElementById('paragraph-toolbar');
      const fab = document.getElementById('paragraph-fab');
      if (!toolbar || toolbar.style.display === 'none') return;
      if (toolbar.contains(e.target) || (fab && fab.contains(e.target))) return;
      if (e.target.closest('.paragraph-selected')) return;
      hideToolbar();
    });
  }
  function highlight(idx, behavior = 'smooth') {
    try {
      document.querySelectorAll('.tts-highlight').forEach(el => el.classList.remove('tts-highlight'));
      const list = window.ttsParagraphs || [];
      const para = list[idx];
      if (!para) return;
      para.node.classList.add('tts-highlight');
      if (behavior !== 'locate' && document.getElementById('tts-follow')?.checked === false) return;
      window.ReadingPosition?.ignoreScroll?.();
      para.node.scrollIntoView({ behavior: behavior === 'auto' || behavior === 'locate' ? 'auto' : 'smooth', block: 'center' });
    } catch {}
  }

  function selectParagraph(idx, behavior = 'smooth') {
    const para = window.ttsParagraphs?.[idx];
    if (!para) return;
    window.selectedParagraphIndex = idx;
    showToolbar();
    try {
      document.querySelectorAll('.paragraph-selected').forEach(el => el.classList.remove('paragraph-selected'));
      para.node.classList.add('paragraph-selected');
      para.node.scrollIntoView({ behavior: behavior === 'auto' ? 'auto' : 'smooth', block: 'center' });
    } catch {}
  }

  function showToolbar() {
    try {
      const toolbar = document.getElementById('paragraph-toolbar');
      if (toolbar) {
        toolbar.style.display = 'flex';
      }
      document.getElementById('paragraph-fab').setAttribute('aria-expanded', 'true');
      const infoEl = document.getElementById('para-info');
      const list = window.ttsParagraphs || [];
      const idx = (window.selectedParagraphIndex ?? -1);
      if (infoEl) {
        if (idx >= 0 && list[idx]) {
          infoEl.textContent = `第 ${idx + 1}/${list.length} 段`;
        } else {
          infoEl.textContent = '未选择段落';
        }
      }
    } catch {}
  }

  function hideToolbar() {
    try {
      const toolbar = document.getElementById('paragraph-toolbar');
      if (toolbar) toolbar.style.display = 'none';
      document.getElementById('paragraph-fab').setAttribute('aria-expanded', 'false');
      document.querySelectorAll('.paragraph-selected').forEach(el => el.classList.remove('paragraph-selected'));
    } catch {}
  }

  async function startHere() {
    const idx = (window.selectedParagraphIndex ?? -1);
    if (!window.ttsParagraphs?.[idx]) return;
    if (!document.getElementById('tts-panel')?.classList?.contains('visible')) window.toggleTTSPanel?.();
    try { if (typeof window.hideParagraphToolbar === 'function') window.hideParagraphToolbar(); } catch {}
    try { if (typeof window.ttsPlay === 'function') await window.ttsPlay(true, idx); } catch {}
  }

  async function saveProgressHere() {
    const idx = (window.selectedParagraphIndex ?? -1);
    if (!window.ttsParagraphs?.[idx]) return;
    if (!await window.saveProgressToServer(window.Reader.chapterIndex, idx, true)) return;
    if (window.selectedParagraphIndex !== idx || document.getElementById('paragraph-toolbar')?.style.display === 'none') return;
    try { if (typeof window.updateTTSStatus === 'function') window.updateTTSStatus('进度已保存到第 ' + (idx + 1) + ' 段'); } catch {}
    window.showMessage?.('success', '进度已保存到第 ' + (idx + 1) + ' 段');
  }

  async function copySelectedText() {
    const idx = (window.selectedParagraphIndex ?? -1);
    if (idx < 0) return;
    const list = window.ttsParagraphs || [];
    const para = list[idx];
    if (!para) return;
    const text = para.text || '';
    let copied = false;
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      document.body.appendChild(textarea);
      textarea.select();
      try { copied = document.execCommand('copy'); } catch {}
      textarea.remove();
    }
    window.showMessage(copied ? 'success' : 'warn', copied ? '段落已复制' : '复制失败，请手动选择文字');
  }

  window.UI = {
    highlight,
    selectParagraph,
    showToolbar,
    hideToolbar,
    selectPrevParagraph: () => selectParagraph(window.selectedParagraphIndex - 1),
    selectNextParagraph: () => selectParagraph(window.selectedParagraphIndex + 1),
    initImageRewrite,
    initParagraphSelection,
    initBlankCloseListener,
    startHere,
    saveProgressHere,
    copySelectedText,
  };
  try {
    if (window.__deferredImageRewrite) {
      initImageRewrite(window.__deferredImageRewrite);
      window.__deferredImageRewrite = null;
    }
  } catch {}
})();
