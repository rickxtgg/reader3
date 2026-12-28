(() => {
  // 每行按本地设置名、控件 ID 后缀、接口字段名排列。仅用于页面的字段不参与合成请求。
  const fields = {
    mimo: [
      ['mode', 'mode', 'mode'],
      ['voice', 'voice', 'voice'],
      ['style', 'style'],
      ['description', 'description'],
      ['sample', 'sample'],
      ['stream', 'stream'],
      ['speed', 'speed'],
    ],
    gptsovits: [
      ['version', 'version'],
      ['method', 'method', 'method'],
      ['streaming', 'streaming', 'streaming_mode'],
      ['url', 'url', 'api_url'],
      ['ref', 'ref', 'ref_audio_path'],
      ['prompt', 'prompt', 'prompt_text'],
      ['textLang', 'text-lang', 'text_lang'],
      ['promptLang', 'prompt-lang', 'prompt_lang'],
      ['topK', 'top-k', 'top_k'],
      ['topP', 'top-p', 'top_p'],
      ['temperature', 'temperature', 'temperature'],
      ['textSplit', 'text-split', 'text_split_method'],
      ['speed', 'speed', 'speed_factor'],
      ['repetition', 'repetition', 'repetition_penalty'],
      ['seed', 'seed', 'seed'],
      ['parallel', 'parallel', 'parallel_infer'],
      ['splitBucket', 'split-bucket', 'split_bucket'],
      ['batchSize', 'batch-size', 'batch_size'],
      ['sampleSteps', 'sample-steps', 'sample_steps'],
      ['gptPath', 'gpt-path'],
      ['sovitsPath', 'sovits-path'],
      ['modelDir', 'model-dir'],
    ],
    indextts: [
      ['url', 'url', 'api_url'],
      ['spk', 'spk', 'spk_audio_prompt'],
      ['emo', 'emo', 'emo_audio_prompt'],
      ['emoAlpha', 'emo-alpha', 'emo_alpha'],
      ['useEmoText', 'use-emo-text', 'use_emo_text'],
      ['emoText', 'emo-text', 'emo_text'],
      ['outputFormat', 'output-format', 'output_format'],
      ['audioBitdepth', 'audio-bitdepth', 'audio_bitdepth'],
      ['maxTextTokens', 'max-text-tokens', 'max_text_tokens_per_segment'],
      ['intervalSilenceMs', 'interval-silence', 'interval_silence_ms'],
      ['doSample', 'do-sample', 'do_sample'],
      ['useRandom', 'use-random', 'use_random'],
      ['resumeProject', 'resume-project', 'resume_project'],
      ['splitBucket', 'split-bucket', 'split_bucket'],
      ['bucketThreshold', 'bucket-threshold', 'bucket_threshold'],
      ['topP', 'top-p', 'top_p'],
      ['topK', 'top-k', 'top_k'],
      ['temperature', 'temperature', 'temperature'],
      ['lengthPenalty', 'length-penalty', 'length_penalty'],
      ['numBeams', 'num-beams', 'num_beams'],
      ['repetitionPenalty', 'repetition-penalty', 'repetition_penalty'],
      ['maxMelTokens', 'max-mel-tokens', 'max_mel_tokens'],
      ['concurrency', 'concurrency', 'concurrency'],
    ],
  };

  const control = id => document.getElementById(id);
  const engines = Object.keys(fields);
  const read = el => el.type === 'checkbox' ? el.checked : el.value;
  // 配对设备只能选择公开的 MiMo 音色与样本，其他引擎沿用电脑上的服务配置。
  const lanFields = {
    mimo: fields.mimo,
    gptsovits: fields.gptsovits.filter(([, , param]) => param === 'speed_factor'),
    indextts: [],
  };
  const activeFields = engine => (SERVER_TTS_CONFIG.lan ? lanFields : fields)[engine];

  function updateVisibility() {
    const selected = control('tts-engine').value;
    for (const engine of engines) {
      control(engine + '-settings').style.display = selected === engine ? 'block' : 'none';
    }
    const mode = control('mimo-mode').value;
    control('mimo-presets').hidden = control('mimo-live').hidden = mode !== 'preset';
    control('mimo-samples').hidden = mode !== 'clone';
    control('mimo-design').hidden = mode !== 'design';
    control('mimo-styles').hidden = mode === 'design';
    if (!SERVER_TTS_CONFIG.lan) {
      control('mimo-sample-actions').hidden = !control('mimo-sample').value;
      control('mimo-save-design').hidden = mode !== 'design';
      if (selected !== 'mimo' || mode !== 'design') setDesignPreview(null);
    }
  }

  function mimoValidation() {
    if (control('tts-engine').value !== 'mimo') return '';
    const mode = control('mimo-mode').value;
    if (mode === 'design' && !control('mimo-description').value.trim()) return '请先在朗读设置中填写音色描述';
    if (mode === 'clone' && !control('mimo-sample').value) return '请先在朗读设置中选择参考音频';
    return '';
  }

  // 方案保留当时的风格指令。修改或删除预设不会改动已保存的书籍设置。
  const stylesKey = 'reader3_mimo_styles';
  let styles = [];

  function syncStyle() {
    const text = control('mimo-style').value.trim();
    for (const button of control('mimo-styles').querySelectorAll('[data-style]')) {
      button.setAttribute('aria-pressed', button.dataset.style === text);
    }
    const match = styles.find(item => item.text === text);
    control('mimo-style-list').value = match?.name || '';
    control('mimo-style-delete').hidden = !match;
    control('mimo-style-save').disabled = !text || !!match;
  }

  function readStyles() {
    const items = JSON.parse(localStorage.getItem(stylesKey) || '[]');
    if (!Array.isArray(items) || !items.every(item =>
      typeof item?.name === 'string' && item.name.trim() && item.name.length <= 32 &&
      typeof item.text === 'string' && item.text.trim() && item.text.length <= 1000)) throw new Error();
    return items;
  }

  function refreshStyles() {
    try { styles = readStyles(); }
    catch {
      styles = [];
      showMessage('warn', '无法读取此浏览器中的风格预设');
    }
    const list = control('mimo-style-list');
    list.innerHTML = '';
    const prompt = new Option(styles.length ? '我的风格预设' : '暂无自定义风格', '');
    prompt.disabled = true;
    list.add(prompt);
    for (const item of styles) list.add(new Option(item.name, item.name));
    list.disabled = !styles.length;
    syncStyle();
  }

  window.addEventListener?.('storage', event => {
    if (event.key === stylesKey || event.key === null) refreshStyles();
  });

  function setMimoStyle(text) {
    if (control('mimo-style').value === text) return;
    control('mimo-style').value = text;
    onTTSEngineChange();
  }

  function chooseStyle() {
    const selected = styles.find(item => item.name === control('mimo-style-list').value);
    if (selected) setMimoStyle(selected.text);
  }

  function commitStyle(name, previous, text) {
    try {
      // 确认框打开期间，其他阅读页可能已新增预设或改动同名指令。
      const items = readStyles();
      if (items.find(item => item.name === name)?.text !== previous?.text) {
        refreshStyles();
        return showMessage('warn', '此风格已在其他页面更改，请核对后重试');
      }
      const next = items.filter(item => item.name !== name);
      if (text) next.unshift({ name, text });
      localStorage.setItem(stylesKey, JSON.stringify(next));
      refreshStyles();
      showMessage('success', text ? '已保存风格「' + name + '」' : '已删除风格预设');
    } catch { showMessage('error', '无法更新风格，请检查浏览器存储权限和空间'); }
  }

  async function saveStyle() {
    const text = control('mimo-style').value.trim();
    if (!text || styles.some(item => item.text === text)) return;
    const name = (await Dialogs.prompt({
      title: '保存朗读风格', label: '风格名称（最多 32 字）', action: '保存',
      message: '本浏览器的其他书籍也可以选用此风格。',
    }))?.trim();
    if (!name) return;
    if (name.length > 32) return showMessage('warn', '风格名称不能超过 32 字');
    const previous = styles.find(item => item.name === name);
    if (previous && !await Dialogs.confirm({
      title: '更新「' + name + '」？', message: '此名称已存在，已应用到书籍的风格不会改变。', action: '更新',
    })) return;
    commitStyle(name, previous, text);
  }

  async function deleteStyle() {
    const name = control('mimo-style-list').value;
    const previous = styles.find(item => item.name === name);
    if (!previous || !await Dialogs.confirm({
      title: '删除风格「' + name + '」？', message: '只从预设列表移除，已应用的风格会保留。',
      action: '删除', danger: true,
    })) return;
    commitStyle(name, previous);
  }

  // 密钥只从密码框发送至本机，绝不加入 fields、合成参数或浏览器存储。
  const keyField = control('mimo-key');
  control('voice-dialog').addEventListener('close', () => {
    if (keyField) keyField.value = '';
    setDesignPreview(null);
  });
  async function saveMimoKey(clear = false) {
    if (!keyField || SERVER_TTS_CONFIG.lan || keyField.disabled) return;
    if (clear && !await Dialogs.confirm({
      title: '清除电脑上的 MiMo 密钥？', message: '已配对设备也将无法合成新的 MiMo 语音。',
      action: '清除', danger: true,
    })) return;
    const api_key = clear ? '' : keyField.value.trim();
    keyField.value = '';
    if (!clear && !api_key) return showMessage('warn', '请先输入 MiMo API Key');
    const buttons = [keyField, control('mimo-key-save'), control('mimo-key-clear')];
    buttons.forEach(el => { el.disabled = true; });
    try {
      const data = await readTTSResponse(await fetch('/api/tts/mimo/key', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ api_key }),
      }));
      if (data.configured !== !clear) throw new Error();
      SERVER_TTS_CONFIG.mimo.configured = data.configured;
      control('mimo-key-status').textContent = 'MiMo API Key · ' + (clear ? '未配置' : '已配置');
      control('mimo-key-clear').hidden = clear;
      control('mimo-key-panel').open = clear;
      showMessage('success', clear ? 'MiMo 密钥已清除' : '密钥已保存在电脑上，可试听验证');
    } catch {
      showMessage('error', '无法更新 MiMo 密钥，请检查输入和电脑端配置');
    } finally {
      buttons.forEach(el => { el.disabled = false; });
    }
  }

  // 只保留当前设计的试听结果，保存时直接复用这次音频，不再发起云端合成。
  let designPreview = null;
  function setDesignPreview(blob) {
    if (SERVER_TTS_CONFIG.lan) return;
    designPreview = blob;
    control('mimo-save-design').disabled = !blob;
  }

  const samplesUrl = '/api/tts/mimo/samples';
  async function changeLibrary(action) {
    if (SERVER_TTS_CONFIG.lan || control('mimo-upload').disabled) return;
    const buttons = ['upload', 'original', 'rename', 'delete', 'sample', 'save-design'].map(id => control('mimo-' + id));
    buttons.forEach(el => { el.disabled = true; });
    try {
      await action();
    } catch (error) {
      showMessage('error', '更新音色库失败，' + error.message);
    } finally {
      buttons.forEach(el => { el.disabled = false; });
      control('mimo-save-design').disabled = !designPreview;
    }
  }

  async function saveSample(file, name) {
    const select = control('mimo-sample');
    const bookOnly = control('mimo-book').checked;
    const body = new FormData();
    if (name) {
      body.append('file', file, 'design.wav');
      body.append('name', name);
    } else {
      body.append('file', file);
    }
    const row = await readTTSResponse(await fetch(samplesUrl, { method: 'POST', body }));
    const existing = Array.from(select.options).find(o => o.value === row.id);
    if (existing) existing.text = row.name;
    else select.add(new Option(row.name, row.id));
    // 上传期间如果切换了模式、修改了描述或开始了新的试听，保留当前设置。
    const useDesign = name && file === designPreview;
    if (bookOnly === control('mimo-book').checked && control('tts-engine').value === 'mimo'
        && (useDesign || (!name && control('mimo-mode').value === 'clone'))) {
      control('mimo-mode').value = 'clone';
      select.value = row.id;
      onTTSEngineChange();
    }
    showMessage('success', '音色库已保存「' + row.name + '」');
  }

  function uploadMimoSample(input) {
    const file = input.files[0];
    if (!file || SERVER_TTS_CONFIG.lan) return;
    input.value = '';
    return changeLibrary(() => saveSample(file));
  }

  async function saveMimoDesign() {
    if (SERVER_TTS_CONFIG.lan || !designPreview) return;
    const clip = designPreview;
    const name = (await Dialogs.prompt({
      title: '保存设计音色', label: '音色名称（最多 40 字）', action: '保存并选用',
      message: '将本次试听录音保存在电脑上，并切换到音色复刻。已配对设备也可选用。',
    }))?.trim();
    if (name && clip === designPreview) return changeLibrary(() => saveSample(clip, name));
  }

  async function editMimoSample(action) {
    const select = control('mimo-sample');
    const id = select.value;
    if (SERVER_TTS_CONFIG.lan || !id) return;
    const option = select.selectedOptions[0];
    const deleting = action === 'delete';
    let name;
    if (deleting) {
      if (!await Dialogs.confirm({
        title: '删除「' + option.text + '」？', danger: true, action: '删除音色',
        message: '删除音色库中的录音，所有设备都无法再用它合成。导入前的原文件和已缓存的朗读音频会保留。',
      })) return;
    } else {
      name = (await Dialogs.prompt({
        title: '重命名音色', label: '音色名称（最多 40 字）', value: option.text, action: '保存',
      }))?.trim();
      if (!name || name === option.text) return;
    }
    return changeLibrary(async () => {
      const row = await readTTSResponse(await fetch(samplesUrl + '/' + encodeURIComponent(id) + '/' + action, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
      }));
      if (!deleting) {
        option.text = row.name;
      } else {
        const selected = select.value === id;
        option.remove();
        if (selected) {
          select.value = '';
          if (control('tts-engine').value === 'mimo' && control('mimo-mode').value === 'clone') onTTSEngineChange();
        }
      }
      showMessage('success', deleting ? '已从音色库删除' : '音色已重命名为「' + row.name + '」');
    });
  }

  function syncControls() {
    const limited = TTS_PRELOAD_COUNT >= 0;
    control('tts-preload-limited').checked = limited;
    control('tts-preload-count').hidden = control('tts-preload-count').disabled = !limited;
    ttsAutoAdvance = control('tts-auto-advance').checked;
    ttsSkipToc = control('tts-skip-toc').checked;
    ttsSkipCopyright = control('tts-skip-copyright').checked;
    control('gptsovits-speed-value').textContent = control('gptsovits-speed').value + 'x';
    if (!SERVER_TTS_CONFIG.lan) {
      control('indextts-emo-alpha-value').textContent = control('indextts-emo-alpha').value;
    }
    updateVisibility();
    syncStyle();
    window.Listening?.syncSpeed();
  }

  // 书籍标识包含目录和书籍版本。旧的扁平音色记录没有 engine，使用通用引擎。
  const bookVoiceKey = () => 'reader3_mimo:' + control('main').dataset.progressKey;
  const initialMimo = Object.fromEntries(fields.mimo.map(([key, suffix]) =>
    [key, read(control('mimo-' + suffix))]));

  function applyPlan(settings, legacyEngine, book) {
    setDesignPreview(null);
    control('mimo-book').checked = !!book;
    control('tts-engine').value = [book?.engine, settings.engine, legacyEngine, SERVER_TTS_CONFIG.default_engine, 'mimo']
      .map(engine => engine === 'edge' ? 'mimo' : engine)
      .find(engine => engines.includes(engine));
    const saved = book || settings.mimo;
    for (const [key, suffix, param] of fields.mimo) {
      const el = control('mimo-' + suffix);
      const value = saved?.[key] ?? (param ? SERVER_TTS_CONFIG.mimo?.[param] : undefined);
      if (el.type === 'checkbox') el.checked = value === true;
      else if (typeof value === 'string' && (!el.options || Array.from(el.options).some(o => o.value === value))) {
        el.value = value;
      } else el.value = initialMimo[key];
    }
  }

  function toggleBookPlan() {
    const toggle = control('mimo-book');
    if (toggle.checked) {
      try {
        const plan = { engine: control('tts-engine').value, ...readEngine('mimo') };
        localStorage.setItem(bookVoiceKey(), JSON.stringify(plan));
        showMessage('success', '已为本书保存朗读方案，后续更改会自动记住');
      } catch {
        toggle.checked = false;
        showMessage('warn', '无法保存本书方案，请检查浏览器的存储权限和空间');
      }
      return;
    }
    const before = getParams();
    let settings, legacy;
    try {
      settings = JSON.parse(localStorage.getItem(TTS_SETTINGS_KEY)) || {};
      legacy = localStorage.getItem(TTS_ENGINE_KEY);
      localStorage.removeItem(bookVoiceKey());
    } catch {
      toggle.checked = true;
      return showMessage('warn', '无法恢复通用方案，已保留本书设置');
    }
    applyPlan(settings, legacy);
    syncControls();
    window.syncReaderChrome?.();
    if (getParams() !== before) applySpeechChange();
    showMessage('success', '已恢复通用朗读方案');
  }

  function readEngine(engine) {
    return Object.fromEntries(activeFields(engine).map(([key, suffix]) =>
      [key, read(control(engine + '-' + suffix))]));
  }

  function save() {
    syncControls();
    const settings = {
      autoAdvance: ttsAutoAdvance,
      follow: control('tts-follow').checked,
      skipToc: ttsSkipToc,
      skipCopyright: ttsSkipCopyright,
      preload: TTS_PRELOAD_COUNT,
      mimoConcurrency: MIMO_CONCURRENCY,
      engine: control('tts-engine').value,
      uploadToServer: control('tts-upload-to-server')?.checked,
    };
    for (const engine of engines) settings[engine] = readEngine(engine);
    const scoped = control('mimo-book').checked;
    if (scoped) {
      const defaults = JSON.parse(localStorage.getItem(TTS_SETTINGS_KEY)) || {};
      localStorage.setItem(bookVoiceKey(), JSON.stringify({ engine: settings.engine, ...settings.mimo }));
      settings.mimo = defaults.mimo;
      settings.engine = defaults.engine;
    }
    localStorage.setItem(TTS_SETTINGS_KEY, JSON.stringify(settings));
    if (!scoped) localStorage.setItem(TTS_ENGINE_KEY, settings.engine);
  }

  function load() {
    let settings = {}, legacyEngine, book;
    try {
      legacyEngine = localStorage.getItem(TTS_ENGINE_KEY);
      settings = JSON.parse(localStorage.getItem(TTS_SETTINGS_KEY)) || {};
      const override = JSON.parse(localStorage.getItem(bookVoiceKey()) || 'null');
      if (override && typeof override === 'object' && !Array.isArray(override)) book = override;
    } catch {
      showMessage('warn', '无法读取本地朗读设置，已使用服务端默认值');
    }
    control('tts-auto-advance').checked = settings.autoAdvance !== false;
    control('tts-follow').checked = settings.follow !== false;
    control('tts-skip-toc').checked = settings.skipToc !== false;
    control('tts-skip-copyright').checked = settings.skipCopyright !== false;
    if (!SERVER_TTS_CONFIG.lan) control('tts-upload-to-server').checked = !!settings.uploadToServer;
    applyPlan(settings, legacyEngine, book);
    const preloadDefault = SERVER_TTS_CONFIG.lan && control('tts-engine').value === 'mimo' ? -1 : SERVER_PRELOAD_DEFAULT;
    TTS_PRELOAD_COUNT = [settings.preload, preloadDefault, -1]
      .find(value => Number.isSafeInteger(value) && value >= -1);
    control('tts-preload-count').value = TTS_PRELOAD_COUNT;
    MIMO_CONCURRENCY = [1, 2, 3, 4].includes(settings.mimoConcurrency) ? settings.mimoConcurrency : 1;
    control('mimo-concurrency').value = String(MIMO_CONCURRENCY);
    refreshStyles();
    for (const engine of engines) {
      if (engine === 'mimo') continue;
      for (const [key, suffix, param] of activeFields(engine)) {
        const el = control(engine + '-' + suffix);
        const value = settings[engine]?.[key] ?? (param ? SERVER_TTS_CONFIG[engine]?.[param] : undefined);
        if (value != null) {
          if (el.type === 'checkbox') {
            el.checked = value === true;
          } else if (el.type === 'range' || el.type === 'number') {
            const number = Number(value);
            if (value !== '' && Number.isFinite(number)) el.value = String(number);
          } else if (!el.options || Array.from(el.options).some(o => o.value === value)) {
            el.value = value;
          }
        }
        if (engine === 'gptsovits' && key === 'version') updateGPTSoVITSLangOptions();
      }
    }
    syncControls();
  }

  // 远端模型是有状态的，同一个 URL 切换权重后，旧音频不能再用于新请求。
  const unsavedVersions = new Map();
  const modelKey = url => 'reader3_gpt_model:' + url.trim().replace(/\/+$/, '');
  function markGPTModelChanged(url) {
    const key = modelKey(url);
    const version = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
    try {
      localStorage.setItem(key, version);
      unsavedVersions.delete(key);
    } catch {
      unsavedVersions.set(key, version);
      showMessage('warn', '模型已切换，但缓存标记只能在本页生效');
    }
  }

  function getParams() {
    const engine = control('tts-engine').value;
    if (engine === 'mimo') {
      const mode = control('mimo-mode').value;
      const style = control(mode === 'design' ? 'mimo-description' : 'mimo-style').value.trim();
      const params = new URLSearchParams({ engine, mode, style });
      if (mode === 'preset') {
        params.set('voice', control('mimo-voice').value);
        params.set('stream', control('mimo-stream').checked);
      } else if (mode === 'clone') params.set('sample', control('mimo-sample').value);
      return params.toString();
    }
    const params = ['engine=' + engine];
    for (const [key, suffix, param] of activeFields(engine)) {
      if (!param) continue;
      const el = control(engine + '-' + suffix);
      let value = read(el);
      if (['ref', 'spk', 'emo'].includes(key)) value = value.trim().replace(/^["']|["']$/g, '');
      // 用户清空参考路径或提示词后必须发送空串，否则服务端会再次套用默认值。
      if (value === '' && !['ref', 'spk', 'emo', 'prompt', 'emoText'].includes(key)) continue;
      params.push(param + '=' + encodeURIComponent(value));
    }
    if (engine === 'gptsovits' && !SERVER_TTS_CONFIG.lan) {
      if (control('gptsovits-streaming').checked) params.push('media_type=wav');
      const key = modelKey(control('gptsovits-url').value);
      let version = unsavedVersions.get(key);
      try { version ||= localStorage.getItem(key); } catch {}
      if (version) params.push('model_revision=' + encodeURIComponent(version));
    }
    return params.join('&');
  }

  window.Settings = { onEngineChange: save, updateVisibility, save, load, getParams, markGPTModelChanged, toggleBookPlan,
    mimoValidation, setMimoStyle, syncStyle, chooseStyle, saveStyle, deleteStyle,
    saveMimoKey, uploadMimoSample, setDesignPreview, saveMimoDesign, editMimoSample };
})();
