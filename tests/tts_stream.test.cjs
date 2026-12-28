const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const workers = path.join(__dirname, '../static/workers');
const wav = readFileSync(path.join(workers, 'wav_utils.js'), 'utf8');
const samples = Int16Array.from({length: 60}, (_, i) => (i - 30) * 512);

function createWorker(preload) {
  const messages = [];
  const scope = {
    self: { postMessage(message) { messages.push(message); } },
    importScripts() {}, Blob, AbortController, URLSearchParams,
  };
  vm.createContext(scope);
  vm.runInContext(wav, scope);
  const filename = preload ? 'tts_preload.worker.js' : 'tts_fetch.worker.js';
  vm.runInContext(readFileSync(path.join(workers, filename), 'utf8'), scope);
  return { scope, messages };
}

const streamHeaders = { 'Content-Type': 'audio/wav; charset=binary', 'X-TTS-Streaming': '1' };
const play = scope => scope.self.onmessage({ data: { type: 'fetch', text: '段落', index: 2 } });
const preloadAudio = scope => scope.fetchBlobForText('段落', '', new AbortController());

test('MiMo sends the paragraph and allowed synthesis settings as JSON and preserves 24 kHz audio', async () => {
  const text = '第一段 & 第二段？';
  const style = '照读 + 不漏字\n缓慢';
  const voice = '茉莉';
  const ttsParams = new URLSearchParams({
    engine: 'mimo', mode: 'preset', text: 'ignored', voice, style, stream: 'true',
    sample: 'irrelevant', api_url: 'ignored', api_key: 'ignored',
  }).toString();
  for (const preload of [false, true]) {
    const { scope, messages } = createWorker(preload);
    const audio = scope.pcmToWav(samples.buffer, 24000, 1, 16);
    let request;
    scope.fetch = async (url, options) => {
      request = { url, ...options };
      return preload ? new Response(audio) : new Response(audio, { headers: streamHeaders });
    };
    let blob;
    if (preload) blob = await scope.fetchBlobForText(text, ttsParams, new AbortController());
    else {
      await scope.self.onmessage({ data: { type: 'fetch', index: 4, text, ttsParams } });
      assert.equal(messages[0]?.sampleRate, 24000);
      blob = messages.at(-1).blob;
    }
    assert.equal(request.url, '/api/tts/speak');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['Content-Type'], 'application/json');
    assert.equal(request.signal.aborted, false);
    assert.deepEqual(JSON.parse(request.body), { engine: 'mimo', text, mode: 'preset', voice, style, stream: !preload });
    assert.deepEqual(await blob.arrayBuffer(), await audio.arrayBuffer());
  }
});

test('a shared MiMo fetch worker sends live chunks only for the foreground paragraph', async () => {
  const { scope, messages } = createWorker(false);
  const audio = scope.pcmToWav(samples.buffer, 24000, 1, 16);
  const requests = [], finish = [];
  scope.fetch = (_, options) => new Promise(resolve => {
    const body = JSON.parse(options.body);
    requests.push([body.text, body.stream]);
    finish.push(() => resolve(new Response(audio, body.stream ? { headers: streamHeaders } : {})));
  });
  const jobs = [0, 1, 2, 3].map(index => scope.self.onmessage({ data: {
    type: 'fetch', index, text: String(index), preload: index > 0,
    ttsParams: 'engine=mimo&mode=preset&stream=true',
  } }));
  assert.deepEqual(requests, [['0', true], ['1', false], ['2', false], ['3', false]]);
  for (const index of [3, 1, 0, 2]) {
    finish[index]();
    await jobs[index];
  }
  assert.deepEqual(messages.map(m => [m.type, m.index]), [
    ['blob', 3], ['blob', 1], ['f32Chunk', 0], ['blob', 0], ['blob', 2],
  ]);
});

test('MiMo design and cloning use only the chosen mode and do not stream', async () => {
  const { scope, messages } = createWorker(false);
  const calls = [];
  scope.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return Response.json({ detail: { error_code: 'MIMO_AUTH_ERROR', message: 'key rejected' } }, { status: 401 });
  };
  const sample = 'a'.repeat(64);
  for (const mode of ['design', 'clone']) {
    const ttsParams = 'engine=mimo&voice=Dean&sample=' + sample + '&style=warm&stream=true&mode=' + mode;
    await scope.self.onmessage({ data: { type: 'fetch', index: 0, text: 'read', ttsParams } });
  }
  const base = { text: 'read', engine: 'mimo', style: 'warm', stream: false };
  assert.deepEqual(calls, [
    { url: '/api/tts/speak', body: { ...base, mode: 'design' } },
    { url: '/api/tts/speak', body: { ...base, mode: 'clone', sample } },
  ]);
  assert.deepEqual(messages.map(m => m.error), Array(2).fill('MIMO_AUTH_ERROR:key rejected'));
});

test('local engines retain the existing GET protocol for playback and preload', async () => {
  for (const engine of ['gptsovits', 'indextts']) {
    const ttsParams = 'engine=' + engine + '&prompt_text=A%26B';
    const text = '书 & 读';
    for (const preload of [false, true]) {
      const { scope } = createWorker(preload);
      let url;
      scope.fetch = async path => {
        url = path;
        return new Response(scope.pcmToWav(samples.buffer, 32000, 1, 16));
      };
      if (preload) await scope.fetchBlobForText(text, ttsParams, new AbortController());
      else await scope.self.onmessage({ data: { type: 'fetch', index: 0, text, ttsParams } });
      assert.equal(url, '/api/tts/speak?text=' + encodeURIComponent(text) + '&' + ttsParams);
    }
  }
});

async function fetchAudio(preload, withHeader, placeholder, withMetadata = false) {
  const { scope, messages } = createWorker(preload);
  const sampleRate = withHeader ? 24000 : 32000;
  const source = scope.pcmToWav(samples.buffer, sampleRate, 1, 16);
  let audio = withHeader ? await source.arrayBuffer() : samples.buffer;
  if (withMetadata) {
    const extra = new Uint8Array([74, 85, 78, 75, 1, 0, 0, 0, 19, 0]); // JUNK + 1 byte + padding
    audio = await new Blob([audio.slice(0, 12), extra, audio.slice(12)]).arrayBuffer();
    new DataView(audio).setUint32(4, audio.byteLength - 8, true);
  }
  const expected = withHeader ? audio.slice(0) : await source.arrayBuffer();
  if (placeholder != null) {
    const header = new DataView(audio);
    const lengthOffset = audio.byteLength - samples.byteLength - 4;
    header.setUint32(4, placeholder || lengthOffset - 4, true);
    header.setUint32(lengthOffset, placeholder, true);
  }
  const cuts = [0, 5, 26, 41, 47, 68, audio.byteLength];
  scope.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      for (let i = 1; i < cuts.length; i++) {
        controller.enqueue(new Uint8Array(audio, cuts[i - 1], cuts[i] - cuts[i - 1]));
      }
      controller.close();
    },
  }), {headers: placeholder == null ? {'Content-Type': 'audio/raw'} : streamHeaders});
  if (preload) {
    const blob = await preloadAudio(scope);
    assert.deepEqual(await blob.arrayBuffer(), expected);
  } else {
    await play(scope);
    const chunks = messages.filter(msg => msg.type === 'f32Chunk');
    assert.equal(messages.at(-1)?.type, 'blob', messages.at(-1)?.error);
    assert.deepEqual(chunks.flatMap(m => [...new Float32Array(m.buffer)]),
      Array.from(samples, value => value / 32768));
    assert.ok(chunks.every(message => message.sampleRate === sampleRate && message.index === 2));
    assert.deepEqual(await messages.at(-1).blob.arrayBuffer(), expected);
  }
}

test('raw PCM plays in order when network chunks split a 16-bit sample', () => fetchAudio(false, false));
test('split WAV header preserves the live sample rate and cached audio', () => fetchAudio(false, true));
test('preloading a split WAV header does not add a second header', () => fetchAudio(true, true));

for (const preload of [true, false]) {
  test('GPT WAV streams with an empty wave header get correct lengths, preload=' + preload,
    () => fetchAudio(preload, true, 0));
  test('GPT WAV streams skip metadata and replace unknown sizes, preload=' + preload,
    () => fetchAudio(preload, true, 0xffffffff, true));
}

test('an ordinary WAV is buffered for browser decoding, with no immediate stream playback', async () => {
  const { scope, messages } = createWorker(false);
  const audio = scope.pcmToWav(samples.buffer, 44100, 2, 16);
  scope.fetch = async () => new Response(audio);
  await play(scope);
  assert.deepEqual(messages.map(m => m.type), ['blob']);
  assert.equal(messages[0].streamed, false);
  assert.deepEqual(await messages[0].blob.arrayBuffer(), await audio.arrayBuffer());
});

test('truncated responses, invalid WAV headers and empty audio cannot populate either cache', async () => {
  const { scope, messages } = createWorker(false);
  const background = createWorker(true);
  const audio = await scope.pcmToWav(samples.buffer, 44100, 1, 16).arrayBuffer();
  const stereo = scope.pcmToWav(samples.buffer, 44100, 2, 16);
  for (const [body, headers] of [
    [audio.slice(0, -2), { 'Content-Type': 'audio/wav' }],
    [audio.slice(0, -1), streamHeaders],
    [audio.slice(0, 44), streamHeaders],
    [samples.buffer, streamHeaders],
    [stereo, streamHeaders],
    ['<html>upstream error</html>', { 'Content-Type': 'text/html' }],
    ['', { 'Content-Type': 'audio/mpeg' }],
  ]) {
    messages.length = 0;
    scope.fetch = background.scope.fetch = async () => new Response(body, { headers });
    await play(scope);
    assert.equal(messages.at(-1).type, 'error');
    assert.ok(!messages.some(message => message.type === 'blob'));
    await assert.rejects(preloadAudio(background.scope));
  }
});

test('an unclassified 401 signals pairing expiry without replacing engine-specific errors', async () => {
  const { scope, messages } = createWorker(false);
  const error = { error_code: 'INDEXTTS_HTTP_ERROR', message: 'service denied' };
  for (const response of [
    new Response(null, { status: 401 }),
    Response.json({ detail: 'unauthorized' }, { status: 401 }),
    Response.json({ detail: error }, { status: 401 }),
    Response.json({ code: error.error_code, detail: error.message }, { status: 401 }),
  ]) {
    scope.fetch = async () => response;
    await play(scope);
  }
  assert.deepEqual(messages.map(m => m.type), ['error', 'error', 'error', 'error']);
  assert.match(messages[0].error, /^LAN_PAIRING_EXPIRED:/);
  assert.equal(messages[1].error, messages[0].error);
  assert.equal(messages[2].error, 'INDEXTTS_HTTP_ERROR:service denied');
  assert.equal(messages[3].error, messages[2].error);
});

test('an expired pairing stops the preload queue after its first request', async () => {
  const { scope, messages } = createWorker(true);
  let calls = 0;
  scope.fetch = async () => { calls++; return new Response(null, { status: 401 }); };
  const tasks = Array.from({ length: 5 }, (_, id) => ({ id, text: String(id) }));
  await scope.self.onmessage({ data: { type: 'start', tasks } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.match(messages[0].error, /^LAN_PAIRING_EXPIRED:/);
});

test('MiMo stops after the first failed preload even with stale concurrency settings', async () => {
  const { scope, messages } = createWorker(true);
  let calls = 0;
  scope.fetch = async () => {
    calls++;
    return Response.json({ detail: { error_code: 'MIMO_RATE_LIMIT', message: 'later' } }, { status: 429 });
  };
  const tasks = Array.from({ length: 4 }, (_, id) => ({ id, text: String(id) }));
  await scope.self.onmessage({ data: { type: 'start', tasks, ttsParams: 'engine=mimo&concurrency=3' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  assert.deepEqual(messages.map(m => m.error), ['MIMO_RATE_LIMIT:later']);
});

test('stream truncation after a live chunk is reported distinctly to prevent replay', async () => {
  const { scope, messages } = createWorker(false);
  const audio = await scope.pcmToWav(samples.buffer, 44100, 1, 16).arrayBuffer();
  scope.fetch = async () => new Response(audio.slice(0, -2), { headers: streamHeaders });
  await play(scope);
  assert.deepEqual(messages.map(m => m.type), ['f32Chunk', 'error']);
  assert.match(messages.at(-1).error, /^TTS_STREAM_INTERRUPTED:/);
});

for (const error_code of ['GPTSOVITS_REFERENCE_ERROR', 'GPTSOVITS_CONFIG_ERROR', 'GPTSOVITS_MODEL_ERROR',
  'GPTSOVITS_BAD_AUDIO', 'GPTSOVITS_CONNECT_ERROR', 'INDEXTTS_CONNECT_ERROR']) {
  test('preloading stops after a persistent ' + error_code, async () => {
    const { scope, messages } = createWorker(true);
    const calls = [];
    scope.fetch = async (url, { signal }) => {
      calls.push(signal);
      if (calls.length === 2) {
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
      }
      return Response.json({ detail: { error_code, message: 'bad setting' } }, {status: 400});
    };
    const tasks = Array.from({ length: 6 }, (_, id) => ({ id, text: String(id) }));
    await scope.self.onmessage({ data: { type: 'start', tasks, ttsParams: 'concurrency=2' } });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 2);
    assert.ok(calls[1].aborted);
    assert.deepEqual(messages.map(m => m.error), [error_code + ':bad setting']);
  });
}
