importScripts('./wav_utils.js');

const controllers = new Map();
let runId = 0;

function abortAll() {
  try {
    for (const [, ctl] of controllers) {
      try { ctl.abort(); } catch {}
    }
  } catch {}
  controllers.clear();
}

async function fetchBlobForText(text, ttsParams, controller) {
  const resp = await fetch('/api/tts/speak?text=' + encodeURIComponent(text) + '&' + ttsParams, { signal: controller.signal });
  return bufferedAudioBlob(resp, await audioResponseKind(resp));
}

self.onmessage = async (e) => {
  const data = e.data || {};
  if (data.type === 'stop') {
    runId++;
    abortAll();
    return;
  }
  if (data.type !== 'start') return;

  runId++;
  const myRun = runId;
  abortAll();

  const tasks = Array.isArray(data.tasks) ? data.tasks : [];
  const ttsParams = data.ttsParams || '';

  // 从 ttsParams 中解析并发数 (concurrency=N)
  let concurrency = 1;
  try {
    const match = ttsParams.match(/concurrency=(\d+)/);
    if (match) {
        concurrency = parseInt(match[1], 10);
        if (isNaN(concurrency) || concurrency < 1) concurrency = 1;
        if (concurrency > 6) concurrency = 6;
    }
  } catch {}

  const MAX_CONCURRENCY = concurrency;
  const queue = [...tasks];

  const processNext = async () => {
    if (myRun !== runId || queue.length === 0) return;

    const t = queue.shift();
    const id = t.id;
    const text = t.text;
    if (!text) {
      await processNext();
      return;
    }

    if (myRun !== runId) return;
    const ctl = new AbortController();
    controllers.set(id, ctl);

    try {
      const blob = await fetchBlobForText(text, ttsParams, ctl);
      if (myRun === runId) {
        self.postMessage({ type: 'preload_blob', id, text, ttsParams, blob });
      }
    } catch (err) {
      const aborted = err && (err.name === 'AbortError');
      if (!aborted && myRun === runId) {
        const error = err?.message || 'ERROR';
        self.postMessage({ type: 'error', id, error });
        if (/^(LAN_PAIRING_EXPIRED|GPTSOVITS_((REFERENCE|CONFIG|MODEL|CONNECT)_ERROR|BAD_AUDIO)|INDEXTTS_CONNECT_ERROR|EDGE_NOT_INSTALLED):/.test(error)) {
          // 此队列的每个段落都使用同一套配置和配对会话。
          runId++;
          abortAll();
        }
      }
    } finally {
      if (controllers.get(id) === ctl) controllers.delete(id);
      if (myRun === runId) await processNext();
    }
  };

  // 启动初始批次
  const initialBatch = Math.min(MAX_CONCURRENCY, queue.length);
  for (let i = 0; i < initialBatch; i++) {
    processNext();
  }
};
