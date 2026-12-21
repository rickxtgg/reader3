(() => {
  // 每行按本地设置名、控件 ID 后缀、接口字段名排列。仅用于页面的字段不参与合成请求。
  const fields = {
    edge: [
      ['voice', 'voice', 'voice'],
      ['rate', 'rate', 'rate'],
      ['volume', 'volume', 'volume'],
      ['pitch', 'pitch', 'pitch'],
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
  // 配对设备沿用电脑的模型、音色和服务地址，旧的本地设置也不能覆盖这些参数。
  const lanFields = {
    edge: fields.edge,
    gptsovits: fields.gptsovits.filter(([, , param]) => param === 'speed_factor'),
    indextts: [],
  };
  const activeFields = engine => (SERVER_TTS_CONFIG.lan ? lanFields : fields)[engine];

  function updateVisibility() {
    const selected = control('tts-engine').value;
    for (const engine of engines) {
      control(engine + '-settings').style.display = selected === engine ? 'block' : 'none';
    }
  }

  function edgeValue(name) {
    const value = Number(control('edge-' + name).value);
    return (value >= 0 ? '+' : '') + value + (name === 'pitch' ? 'Hz' : '%');
  }

  function syncControls() {
    ttsAutoAdvance = control('tts-auto-advance').checked;
    ttsSkipToc = control('tts-skip-toc').checked;
    ttsSkipCopyright = control('tts-skip-copyright').checked;
    for (const name of ['rate', 'volume', 'pitch']) {
      control('edge-' + name + '-value').textContent = edgeValue(name);
    }
    control('gptsovits-speed-value').textContent = control('gptsovits-speed').value + 'x';
    if (!SERVER_TTS_CONFIG.lan) {
      control('indextts-emo-alpha-value').textContent = control('indextts-emo-alpha').value;
    }
    updateVisibility();
  }

  function save() {
    syncControls();
    const settings = {
      autoAdvance: ttsAutoAdvance,
      follow: control('tts-follow').checked,
      skipToc: ttsSkipToc,
      skipCopyright: ttsSkipCopyright,
      preload: TTS_PRELOAD_COUNT,
      engine: control('tts-engine').value,
      uploadToServer: control('tts-upload-to-server')?.checked,
    };
    for (const engine of engines) {
      settings[engine] = {};
      for (const [key, suffix] of activeFields(engine)) {
        settings[engine][key] = read(control(engine + '-' + suffix));
      }
    }
    localStorage.setItem(TTS_SETTINGS_KEY, JSON.stringify(settings));
    localStorage.setItem(TTS_ENGINE_KEY, settings.engine);
  }

  function load() {
    let settings = {}, legacyEngine;
    try {
      legacyEngine = localStorage.getItem(TTS_ENGINE_KEY);
      settings = JSON.parse(localStorage.getItem(TTS_SETTINGS_KEY)) || {};
    } catch {
      showMessage('warn', '无法读取本地朗读设置，已使用服务端默认值');
    }
    control('tts-auto-advance').checked = settings.autoAdvance !== false;
    control('tts-follow').checked = settings.follow !== false;
    control('tts-skip-toc').checked = settings.skipToc !== false;
    control('tts-skip-copyright').checked = settings.skipCopyright !== false;
    if (!SERVER_TTS_CONFIG.lan) control('tts-upload-to-server').checked = !!settings.uploadToServer;
    TTS_PRELOAD_COUNT = [settings.preload, SERVER_PRELOAD_DEFAULT, -1]
      .find(value => Number.isSafeInteger(value) && value >= -1);
    control('tts-preload-count').value = TTS_PRELOAD_COUNT;
    control('tts-engine').value = [settings.engine, legacyEngine, SERVER_TTS_CONFIG.default_engine, 'edge']
      .find(engine => engines.includes(engine));

    for (const engine of engines) {
      for (const [key, suffix, param] of activeFields(engine)) {
        const el = control(engine + '-' + suffix);
        const value = settings[engine]?.[key] ?? (param ? SERVER_TTS_CONFIG[engine]?.[param] : undefined);
        if (value != null) {
          if (el.type === 'checkbox') {
            el.checked = value === true;
          } else if (el.type === 'range' || el.type === 'number') {
            // Edge 的配置文件使用带符号和单位的值，控件只接受数字。
            const number = engine === 'edge' ? parseFloat(value) : Number(value);
            if (value !== '' && Number.isFinite(number)) el.value = String(number);
          } else if (el.options && !Array.from(el.options).some(o => o.value === value)) {
            // 配置文件中的 Edge 语音可能不在内置的精简列表内。
            if (engine === 'edge' && key === 'voice' && value) {
              el.add(new Option(value, value));
              el.value = value;
            }
          } else {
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
    const params = ['engine=' + engine];
    for (const [key, suffix, param] of activeFields(engine)) {
      if (!param) continue;
      const el = control(engine + '-' + suffix);
      let value = read(el);
      if (engine === 'edge' && key !== 'voice') value = edgeValue(key);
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

  window.Settings = { onEngineChange: save, updateVisibility, save, load, getParams, markGPTModelChanged };
})();
