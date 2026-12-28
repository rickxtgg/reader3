/**
 * 朗读和预加载共用的合成请求与音频处理。
 */

function fetchSpeech(text, ttsParams, signal, preload = false) {
  const params = new URLSearchParams(ttsParams);
  if (params.get('engine') !== 'mimo') {
    return fetch('/api/tts/speak?text=' + encodeURIComponent(text) + '&' + ttsParams, { signal });
  }
  // MiMo 只接收所选模式的字段，正文和风格指令不放入 URL。
  const mode = params.get('mode') || 'preset';
  const body = {
    engine: 'mimo', text, mode,
    stream: !preload && mode === 'preset' && params.get('stream') === 'true',
  };
  if (params.has('style')) body.style = params.get('style');
  if (mode === 'preset' && params.has('voice')) body.voice = params.get('voice');
  if (mode === 'clone' && params.has('sample')) body.sample = params.get('sample');
  return fetch('/api/tts/speak', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal,
  });
}

async function audioResponseKind(resp) {
  const type = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  if (!resp.ok || type === 'application/json') throw new Error(await parseTTSError(resp));
  if (/^audio\/(x-)?wav(e)?$/.test(type)) {
    return resp.headers.get('x-tts-streaming') === '1' ? 'stream-wav' : 'wav';
  }
  if (/^audio\/(x-)?(raw|pcm)$/.test(type) || type === 'application/octet-stream') return 'raw';
  if (!type.startsWith('audio/')) throw new Error('语音服务返回了非音频数据');
  return 'encoded';
}

// 分块读取时，只有读到 data 块才能确定采样位置。fmt 可变长，其他块按偶数字节对齐。
function audioLayout(bytes, kind, done) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (bytes.length < 12 && !done) return null;
  if (bytes.length < 12 || view.getUint32(0) !== 0x52494646 || view.getUint32(8) !== 0x57415645) {
    if (kind !== 'raw') throw new Error('WAV 音频头无效');
    return { offset: 0, sampleRate: 32000, blockAlign: 2, size: Infinity };
  }
  let sampleRate, blockAlign;
  for (let pos = 12; pos + 8 <= bytes.length;) {
    const tag = view.getUint32(pos);
    const length = view.getUint32(pos + 4, true);
    const offset = pos + 8;
    if (tag === 0x64617461) { // data
      if (!sampleRate || !blockAlign) throw new Error('WAV 音频格式无效');
      // 流式合成在发送 WAVE 头时尚未确定最终长度。
      const unknown = kind !== 'wav' && (length === 0 || length === 0xffffffff);
      return { offset, sampleRate, blockAlign, size: unknown ? Infinity : length };
    }
    if (tag === 0x666d7420) { // fmt
      if (length < 16) throw new Error('WAV 音频格式无效');
      if (offset + 16 > bytes.length) break;
      const format = view.getUint16(offset, true);
      const channels = view.getUint16(offset + 2, true);
      sampleRate = view.getUint32(offset + 4, true);
      blockAlign = view.getUint16(offset + 12, true);
      const bits = view.getUint16(offset + 14, true);
      if (kind !== 'wav' && (format !== 1 || channels !== 1 || bits !== 16 || blockAlign !== 2)) {
        throw new Error('流式播放需要单声道 16 位 PCM 音频');
      }
    }
    pos = offset + length + (length % 2);
  }
  if (done) throw new Error('WAV 音频头不完整');
  return null;
}

function buildWavBlob(buffer, kind) {
  const { offset, blockAlign, size } = audioLayout(new Uint8Array(buffer), kind, true);
  const available = buffer.byteLength - offset;
  const dataLength = size === Infinity ? available : size;
  if (!dataLength || dataLength > available || dataLength % blockAlign) {
    throw new Error('音频采样数据不完整');
  }
  if (!offset) return pcmToWav(buffer, 32000, 1, 16);
  const view = new DataView(buffer);
  const declared = view.getUint32(4, true);
  if (declared !== 0xffffffff && declared + 8 > buffer.byteLength) throw new Error('WAV 音频被截断');
  if (kind !== 'wav') {
    view.setUint32(4, buffer.byteLength - 8, true);
    view.setUint32(offset - 4, dataLength, true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

async function bufferedAudioBlob(resp, kind) {
  if (kind !== 'encoded') return buildWavBlob(await resp.arrayBuffer(), kind);
  const blob = await resp.blob();
  if (!blob.size) throw new Error('语音服务返回了空音频');
  return blob;
}

function writeString(view, offset, string) {
  for (let i = 0; i < string.length; i++) {
    view.setUint8(offset + i, string.charCodeAt(i));
  }
}

function pcmToWav(pcmArrayBuffer, sampleRate, numChannels, bitsPerSample) {
  const bytesPerSample = bitsPerSample / 8;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcmArrayBuffer.byteLength;
  const headerSize = 44;
  const totalSize = headerSize + dataSize;

  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);

  writeString(view, 0, 'RIFF');
  view.setUint32(4, totalSize - 8, true);
  writeString(view, 8, 'WAVE');

  writeString(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);

  writeString(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  new Uint8Array(buffer, 44).set(new Uint8Array(pcmArrayBuffer));

  return new Blob([buffer], { type: 'audio/wav' });
}

/**
 * 解析 TTS 错误响应，返回格式化的错误文本
 */
async function parseTTSError(resp) {
  let errText = 'HTTP ' + resp.status;
  try {
    const ct = (resp.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      const data = await resp.json();
      const detail = (data && (data.detail || data)) || {};
      const code = detail.error_code || detail.code || data?.error_code || data?.code;
      const msg = typeof detail === 'string' ? detail : detail.message || detail.detail || '';
      const message = typeof msg === 'string' ? msg : JSON.stringify(msg);
      if (code) return code + ':' + message;
      if (message) errText = message;
    } else {
      const textBody = await resp.text();
      if (textBody) errText = textBody;
    }
  } catch (e) {}
  // 保留上游引擎的业务错误码，仅对未分类的 401 提示重新配对。
  if (resp.status === 401) return 'LAN_PAIRING_EXPIRED:配对已过期，请重新配对。';
  return errText;
}
