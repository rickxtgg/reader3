(() => {
  const main = document.getElementById('main');
  const sidebar = document.getElementById('sidebar');
  const toggle = document.getElementById('toggle-toc');
  const drawer = matchMedia('(max-width: 1000px)');
  const toc = sidebar.querySelector('.toc-scroll');
  const settings = document.getElementById('voice-dialog');

  // 同一文件可能对应多个目录锚点，只选中读到的那一节。
  const currentLinks = [...toc.querySelectorAll('.toc-link.active')];
  const targets = currentLinks.map(link => {
    link.classList.remove('active');
    let name = link.hash.slice(1);
    try { name = decodeURIComponent(name); } catch {}
    return { link, node: document.getElementById(name) };
  }).filter(({ node }) => node && main.contains(node));
  let current;
  function updateSection() {
    if (sidebar.hidden || !currentLinks.length) return;
    const line = main.getBoundingClientRect().top + 64;
    let next = currentLinks[0];
    for (const { link, node } of targets) {
      if (node.getBoundingClientRect().top <= line) next = link;
    }
    if (current === next) return;
    current?.classList.remove('active');
    current?.removeAttribute('aria-current');
    current = next;
    current.classList.add('active');
    current.setAttribute('aria-current', 'location');
    current.scrollIntoView({ block: 'nearest' });
  }

  function setToc(open) {
    changeTypography(() => { sidebar.hidden = !open; });
    toggle.setAttribute('aria-expanded', open);
    if (open) {
      updateSection();
      current?.scrollIntoView({ block: 'center' });
    }
  }
  const defaultToc = () => setToc(!drawer.matches && readAppearance('reader3_toc') !== 'closed');
  function toggleToc() {
    setToc(sidebar.hidden);
    if (!drawer.matches) saveAppearance('reader3_toc', sidebar.hidden ? 'closed' : 'open');
  }
  toggle.addEventListener('click', toggleToc);
  document.getElementById('close-toc').addEventListener('click', toggleToc);
  document.getElementById('toc-shade').addEventListener('click', () => setToc(false));
  toc.addEventListener('click', event => {
    const button = event.target.closest('.toc-expand');
    if (button) button.setAttribute('aria-expanded', button.getAttribute('aria-expanded') !== 'true');
    if (drawer.matches && event.target.closest('a[href]')) setToc(false);
  });
  drawer.addEventListener('change', defaultToc);
  defaultToc();
  main.addEventListener('scroll', updateSection, { passive: true });
  window.addEventListener('load', updateSection);
  window.addEventListener('resize', updateSection);

  settings.addEventListener('click', event => {
    if (event.target === settings && event.clientX < settings.getBoundingClientRect().left) settings.close();
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || settings.open ||
        event.target.closest?.('dialog') ||
        document.getElementById('appearance').matches(':popover-open')) return;
    if (drawer.matches && !sidebar.hidden) {
      setToc(false);
      toggle.focus();
    } else if (document.getElementById('paragraph-toolbar').style.display !== 'none') {
      UI.hideToolbar();
    } else if (document.getElementById('tts-panel').classList.contains('visible')) {
      toggleTTSPanel();
    }
  });

  UI.initParagraphSelection(window.TTS_PARAGRAPH_SELECTORS);
  UI.initBlankCloseListener();
})();
