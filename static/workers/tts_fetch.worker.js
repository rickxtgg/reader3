importScripts('./wav_utils.js');

const controllers = new Map();

self.onmessage = async (e) => {
  const data = e.data || {};
  const type = data.type;

  if (type === 'stop') {
    try {
      for (const [, ctl] of controllers) {
        try { ctl.abort(); } catch {}
      }
    } catch {}
    controllers.clear();
    return;
  }

  if (type !== 'fetch') return;

  const { index, text, ttsParams, preload } = data;
  let streamed = false;
  const controller = new AbortController();

  try {
    controllers.set(index, controller);
    const resp = await fetch('/api/tts/speak?text=' + encodeURIComponent(text) + '&' + ttsParams, {
      signal: controller.signal
    });

    const kind = await audioResponseKind(resp);
    if (!preload && (kind === 'raw' || kind === 'stream-wav') && resp.body) {
      const reader = resp.body.getReader();
      const chunks = [];
      let pending = new Uint8Array();
      let layout;
      let remaining;

      while (true) {
        const { done, value } = await reader.read();
        if (value) chunks.push(value);
        let bytes = value || new Uint8Array();
        if (pending.length) {
          const joined = new Uint8Array(pending.length + bytes.length);
          joined.set(pending);
          joined.set(bytes, pending.length);
          bytes = joined;
        }

        // 网络分块可能切开 WAV 头或一个 16 位采样。
        if (!layout) {
          layout = audioLayout(bytes, kind, done);
          if (!layout) {
            pending = bytes;
            continue;
          }
          bytes = bytes.subarray(layout.offset);
          remaining = layout.size;
        }

        // 已知 data 长度时，不能把随后的元数据当作音频。
        if (bytes.length > remaining) bytes = bytes.subarray(0, remaining);
        const count = Math.floor(bytes.length / 2);
        pending = bytes.subarray(count * 2);
        remaining -= count * 2;
        if (count) {
          const view = new DataView(bytes.buffer, bytes.byteOffset, count * 2);
          const samples = new Float32Array(count);
          for (let i = 0; i < count; i++) {
            samples[i] = view.getInt16(i * 2, true) / 32768;
          }
          self.postMessage({
            type: 'f32Chunk', index, sampleRate: layout.sampleRate, buffer: samples.buffer, preload: false
          }, [samples.buffer]);
          streamed = true;
        }
        if (done) break;
      }

      const blob = buildWavBlob(await new Blob(chunks).arrayBuffer(), kind);
      self.postMessage({ type: 'blob', index, blob, streamed, preload: !!preload });
      return;
    }

    const blob = await bufferedAudioBlob(resp, kind);
    self.postMessage({ type: 'blob', index, blob, streamed: false, preload: !!preload });

  } catch (err) {
    const aborted = err?.name === 'AbortError';
    controller.abort();
    // 片段已经入队时重试会导致重复朗读。
    const message = (streamed ? 'TTS_STREAM_INTERRUPTED:' : '') + (err?.message || 'ERROR');
    self.postMessage({ type: 'error', index, error: aborted ? 'ABORTED' : message });
  } finally {
    if (controllers.get(index) === controller) controllers.delete(index);
  }
};
