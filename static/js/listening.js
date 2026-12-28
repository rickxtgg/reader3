// 倒计时仅跟随本次自动连播。手动翻章、返回书库和停止均不延续。
window.Listening = (() => {
  const el = id => document.getElementById(id);
  const trigger = el('sleep-btn');
  const menu = el('sleep-menu');
  const compact = el('sleep-compact');
  const cancel = el('sleep-cancel');
  const end = el('sleep-chapter');
  const custom = el('sleep-custom');
  const minutes = custom.querySelector('input');
  const choices = menu.querySelectorAll('[data-minutes]');
  const limit = 240 * 60000;
  let deadline = 0;
  let duration = 0;
  let chapterOnly = false;
  let timer;
  let missed = false;

  // 两处倍速共用同一组选项。只改变后续片段的播放速度，保留朗读队列和定时。
  const speed = el('mimo-speed');
  const quickSpeed = el('speech-speed');
  for (const option of speed.options) quickSpeed.add(option.cloneNode(true));
  function syncSpeed() {
    quickSpeed.hidden = el('tts-engine').value !== 'mimo';
    quickSpeed.value = speed.value;
  }
  quickSpeed.onchange = () => {
    if (el('tts-engine').value !== 'mimo') return;
    speed.value = quickSpeed.value;
    saveTTSSettings();
  };

  function syncControls() {
    const index = Reader.tts.currentIndex();
    const total = Reader.tts.paragraphs.length;
    const playing = Reader.tts.isPlaying();
    el('speech-prev').disabled = !playing || index <= 0;
    el('speech-next').disabled = !playing || index + 1 >= total;
    el('spoken-position').textContent = !total ? '' :
      playing ? (index + 1) + ' / ' + total + ' 段' : '共 ' + total + ' 段';
  }

  function positionMenu() {
    if (!menu.matches(':popover-open')) return;
    const rect = trigger.getBoundingClientRect();
    menu.style.left = Math.max(12, Math.min(innerWidth - menu.offsetWidth - 12,
      rect.left + (rect.width - menu.offsetWidth) / 2)) + 'px';
    menu.style.top = Math.max(12, rect.top - menu.offsetHeight - 12) + 'px';
  }

  function display() {
    const active = chapterOnly || !!deadline;
    const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
    const clock = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
    const label = chapterOnly ? '本章结束' : deadline ? clock : '定时';
    const status = chapterOnly ? '读完本章后停止' : deadline ? '剩余 ' + clock : '暂未设置定时';
    trigger.classList.toggle('active', active);
    trigger.querySelector('span').textContent = compact.textContent = label;
    trigger.title = active ? '睡眠定时 · ' + status : '睡眠定时';
    el('sleep-state').textContent = status;
    cancel.hidden = compact.hidden = !active;
    end.setAttribute('aria-pressed', chapterOnly);
    for (const choice of choices) choice.setAttribute('aria-pressed', Number(choice.dataset.minutes) === duration);
    positionMenu();
  }

  function clear() {
    clearTimeout(timer);
    missed = false;
    deadline = duration = 0;
    chapterOnly = false;
    display();
  }

  function tick() {
    clearTimeout(timer);
    if (deadline && deadline <= Date.now()) {
      clear();
      ttsStop(false, '定时时间已到，已停止朗读');
      return;
    }
    display();
    if (deadline) timer = setTimeout(tick, Math.min(1000, Math.max(1, deadline - Date.now())));
  }

  function choose(value) {
    if (value !== 'chapter' && (!Number.isInteger(value) || value < 1 || value > 240)) return;
    chapterOnly = value === 'chapter';
    duration = chapterOnly ? 0 : value;
    deadline = chapterOnly ? 0 : Date.now() + value * 60000;
    if (chapterOnly) stopNextChapterPreload();
    menu.hidePopover();
    tick();
  }
  for (const button of choices) button.onclick = () => choose(Number(button.dataset.minutes));
  custom.onsubmit = event => { event.preventDefault(); choose(minutes.valueAsNumber); };
  end.onclick = () => choose('chapter');
  cancel.onclick = () => { clear(); menu.hidePopover(); };
  menu.addEventListener('toggle', positionMenu);
  window.addEventListener('resize', positionMenu);
  window.addEventListener('pagehide', clear);
  document.addEventListener('visibilitychange', () => { if (deadline) tick(); });
  el('speech-prev').onclick = () => jumpSpokenParagraph(-1);
  el('speech-next').onclick = () => jumpSpokenParagraph(1);
  el('tts-follow').addEventListener('change', event => {
    if (event.target.checked && Reader.tts.isPlaying()) highlightParagraph(Reader.tts.currentIndex(), 'auto');
  });

  // 自动翻章传绝对截止时间。加载下一章花费的时间也计入倒计时。
  if (IS_AUTOPLAY_JUMP) {
    const until = Number(urlParams.get('sleep_until'));
    if (Number.isSafeInteger(until) && until > 0 && until <= Date.now() + limit) {
      missed = until <= Date.now();
      if (!missed) deadline = until;
    }
  }
  tick();
  syncControls();
  syncSpeed();
  return {
    syncControls, syncSpeed, clear,
    chapterOnly: () => chapterOnly,
    deadline: () => deadline,
    expired: () => missed || Boolean(deadline && deadline <= Date.now()),
  };
})();
