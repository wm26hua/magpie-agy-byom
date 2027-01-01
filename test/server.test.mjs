import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buffer as readBuffer } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { deflateSync, gzipSync } from 'node:zlib';
import { connect } from '../plugin/agent.js';
import { resolveTransportBinarySpec } from '../src/google-transport.mjs';
import { createBridgeServer, listenLoopback } from '../src/server.mjs';
import { SIGNATURE_STANDIN } from '../src/signatures.mjs';

const id = 'provider-1/auto/demo-2.0-chat';
const highKey = `magpie/${id}-high`;
const native = {
  models: {
    'gemini-pro': { model: 'MODEL_PLACEHOLDER_M334', quotaInfo: { remainingFraction: 0.36 } },
    'gemini-flash': { model: 'GEMINI_FLASH', quotaInfo: { remainingFraction: 0.88 } },
  },
  defaultAgentModelId: 'gemini-flash',
};
const googleHeaders = {
  authorization: 'fixture-auth', cookie: 'session=fixture-cookie',
  'x-goog-api-key': 'fixture-key', 'x-goog-user-project': 'fixture-project',
  'x-goog-api-client': 'fixture-client', 'x-client-data': 'fixture-extra',
  'x-bridge-local': 'fixture-private', 'x-magpie-session': 'fixture-session', 'user-agent': 'google-genai-sdk/1.0',
};
const prompt = { contents: [{ role: 'user', parts: [{ text: 'Look up a value.' }] }] };
const thought = { text: 'Checking ✓', thought: true, thoughtSignature: 'c2ln' };
const call = { functionCall: { name: 'lookup', args: { value: 3 }, id: 'c1' }, thoughtSignature: 'c2lnMg==' };
const usageMetadata = { promptTokenCount: 3, thoughtsTokenCount: 2, candidatesTokenCount: 4, totalTokenCount: 9 };
const answer = {
  candidates: [{ content: { role: 'model', parts: [call] }, finishReason: 'STOP' }],
  modelVersion: id, usageMetadata,
};
const maskedAnswer = structuredClone(answer);
maskedAnswer.candidates[0].content.parts[0].thoughtSignature = SIGNATURE_STANDIN;
const frames = [{ candidates: [{ content: { role: 'model', parts: [thought] } }] }, answer];
const asEvent = frame => `data: ${JSON.stringify(frame)}\n\n`;
const officialBody = ' { "native" : true, "response" : {"extra":1} }\n';
const officialStream = ': keepalive\r\n\r\ndata: {"response":{"native":true}}\r\n\r\n';

const validators = { etag: '"fixture-tag"', 'content-md5': 'Zml4dHVyZQ==', 'content-digest': 'sha-256=:Zml4dHVyZQ==:' };
const defaultModels = [{ id, display_name: 'Demo', reasoning_levels: ['low', 'high', 'max'] }];
const isolated = { agentStateFile: null, slotsFile: null, signaturesFile: null, googleTransport: 'fetch', autoDownload: false };

function tempDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-server-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function stateFiles(t) {
  const dir = tempDirectory(t);
  return {
    agentStateFile: join(dir, 'agent-state.json'), slotsFile: join(dir, 'slots.json'), signaturesFile: join(dir, 'signatures.json'),
  };
}

async function mock(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    const record = { method: req.method, url: req.url, headers: req.headers, body };
    requests.push(record);
    res.setHeader('content-type', 'application/json');
    for (const [name, value] of Object.entries(validators)) res.setHeader(name, value);
    res.setHeader('x-bridge-private', 'fixture-private');
    res.setHeader('connection', 'keep-alive, x-local-hop');
    res.setHeader('x-local-hop', 'fixture-hop');
    await respond(record, res);
  });
  await listenLoopback(server, 0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

async function fixture(t, {
  officialStatus = 200, generate, stream, nativeStream, officialModels = native,
  agentStateFile, data = agentStateFile ? undefined : defaultModels, ...options
} = {}) {
  // Preserve explicitly supplied state across restarts, including a disconnected agent.
  agentStateFile ??= stateFiles(t).agentStateFile;
  if (data) writeFileSync(agentStateFile, JSON.stringify(connect({ models: data })));
  const official = await mock(t, ({ url }, res) => {
    res.setHeader('x-test-origin', 'official');
    res.setHeader('set-cookie', ['first=test; HttpOnly', 'second=test; SameSite=Lax']);
    res.statusCode = officialStatus;
    if (url === '/v1internal:fetchAvailableModels' && officialStatus === 200) {
      if (typeof officialModels === 'function') return officialModels(res);
      return res.end(JSON.stringify(officialModels));
    }
    if (url.includes(':streamGenerateContent')) {
      res.setHeader('content-type', 'text/event-stream');
      if (nativeStream) return nativeStream(res);
      return res.end(officialStream);
    }
    res.end(officialBody);
  });
  const magpie = await mock(t, ({ url }, res) => {
    if (url.includes(':streamGenerateContent')) {
      res.setHeader('content-type', 'text/event-stream');
      if (stream) return stream(res);
      return res.end(frames.map(asEvent).join(''));
    }
    if (url.endsWith(':countTokens')) return res.end('{"totalTokens":7}');
    if (generate) return generate(res);
    res.end(JSON.stringify(answer));
  });
  const bridge = createBridgeServer({
    host: '127.0.0.1', port: 0, officialUrl: official.url, magpieUrl: magpie.url, ...isolated, agentStateFile, ...options,
  });
  await bridge.start();
  t.after(() => bridge.stop());
  const base = bridge.getAddress().url;
  const request = (path, body) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...googleHeaders },
    body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  return { bridge, base, request, officialUrl: official.url, official: official.requests, magpie: magpie.requests, magpieUrl: magpie.url };
}

function assertClean(requests) {
  for (const { headers, url, method } of requests) {
    assert.equal(method, 'POST');
    assert.equal(headers['user-agent'], 'antigravity/magpie-agy-byom');
    assert.equal(headers['x-magpie-session'], undefined);
    assert.equal(headers['x-bridge-local'], undefined);
    for (const name of Object.keys(headers)) {
      assert.doesNotMatch(name, /^(authorization$|cookie$|x-goog-|x-client-data$)/i);
    }
    assert.doesNotMatch(url, /fixture-|[?&](key|access_token)=/i);
  }
}

test('Code Assist account and experiment endpoints reach only official, preserving authentication and bytes', async t => {
  const { request, official, magpie } = await fixture(t);
  for (const action of ['loadCodeAssist', 'fetchUserInfo', 'listExperiments']) {
    const url = `/v1internal:${action}`;
    const body = ' { "metadata" : {"ideType":"TEST"} }\n';
    const response = await request(url, body);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-test-origin'), 'official');
    assert.equal(await response.text(), officialBody);
    const sent = official.at(-1);
    assert.equal(sent.url, url);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.body, body);
    assert.equal(sent.headers.authorization, googleHeaders.authorization);
    assert.equal(sent.headers['x-goog-user-project'], googleHeaders['x-goog-user-project']);
    assert.equal(sent.headers['x-bridge-local'], undefined);
  }
  assert.equal(official.length, 3);
  assert.equal(magpie.length, 0);
});

test('available models retain all native rows and expose selectable Magpie variants', async t => {
  const { request, official, magpie } = await fixture(t);
  const response = await request('/v1internal:fetchAvailableModels', { project: 'fixture-project' });
  assert.equal(response.status, 200);
  const picker = await response.json();
  assert.equal(picker.defaultAgentModelId, native.defaultAgentModelId);
  for (const [key, row] of Object.entries(native.models)) assert.deepEqual(picker.models[key], row);
  assert.equal(picker.models[highKey].modelUrl, undefined);
  assert.equal(picker.models[highKey].apiProvider, 'API_PROVIDER_OPENAI_RESPONSES_VERTEX');
  assert.notEqual(picker.models[highKey].model, native.models['gemini-pro'].model);
  assert.equal(official[0].headers.authorization, googleHeaders.authorization);
  assert.equal(magpie.length, 0);
});

test('disconnected agent leaves the native picker and its validators unchanged', async t => {
  const { request, magpie } = await fixture(t, stateFiles(t));
  const response = await request('/v1internal:fetchAvailableModels', {});
  assert.equal(response.status, 200);
  assert.equal(await response.text(), JSON.stringify(native));
  for (const [name, value] of Object.entries(validators)) assert.equal(response.headers.get(name), value);
  assert.equal(magpie.length, 0);
});

test('official picker failure retains its status and exact body without probing Magpie', async t => {
  const { request, magpie } = await fixture(t, { officialStatus: 403 });
  const response = await request('/v1internal:fetchAvailableModels', {});
  assert.equal(response.status, 403);
  assert.equal(await response.text(), officialBody);
  assert.equal(magpie.length, 0);
});

test('native generation passes envelopes and official JSON or SSE through byte-for-byte', async t => {
  const { request, magpie, official } = await fixture(t);
  for (const [suffix, expected] of [['generateContent', officialBody], ['streamGenerateContent?alt=sse', officialStream]]) {
    const url = `/v1internal:${suffix}`;
    const body = JSON.stringify({ model: 'gemini-flash', project: 'fixture-project', request: prompt }, null, 2);
    const response = await request(url, body);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), expected);
    assert.equal(official.at(-1).url, url);
    assert.equal(official.at(-1).body, body);
    assert.equal(official.at(-1).headers.authorization, googleHeaders.authorization);
  }
  assert.equal(magpie.length, 0);
});

async function assertUnavailable(response) {
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Unknown or unavailable Magpie model' },
  });
}

for (const connected of [true, false]) {
  test(`unknown Magpie IDs stay local for all three actions when ${connected ? 'connected' : 'disconnected'}`, async t => {
    const { request, magpie, official } = await fixture(t, connected ? {} : stateFiles(t));
    const missing = 'magpie/removed';
    await assertUnavailable(await request('/v1internal:generateContent', { model: missing, request: prompt }));
    await assertUnavailable(await request('/v1internal:streamGenerateContent?alt=sse', {
      request: { model: `models/${missing}`, ...prompt },
    }));
    const count = { generateContentRequest: { model: `models/${missing}`, ...prompt } };
    await assertUnavailable(await request('/v1internal:countTokens', { request: count }));
    await assertUnavailable(await request('/v1internal:countTokens', count));
    assert.equal(official.length, 0);
    assert.equal(magpie.length, 0);
  });
}

test('expired Magpie keys and placeholders cannot send a prompt to Google or a replacement model', async t => {
  const { bridge, request, official, magpie } = await fixture(t, { data: [{ id }] });
  const { models } = await (await request('/v1internal:fetchAvailableModels', {})).json();
  const key = `magpie/${id}`;
  const slot = models[key].model;
  writeFileSync(bridge.config.agentStateFile, JSON.stringify(connect({ models: [{ id: 'replacement' }] })));
  for (const action of ['generateContent', 'streamGenerateContent', 'countTokens']) {
    for (const model of [slot, key, `models/${slot}`, `models/${key}`]) {
      await assertUnavailable(await request(`/v1internal:${action}`, { model, request: prompt }));
    }
  }
  assert.deepEqual(official.map(r => r.url), ['/v1internal:fetchAvailableModels']);
  assert.equal(magpie.length, 0);
});

test('native URLs, prefix collisions and unassigned slots preserve the original Google request', async t => {
  const nativeSlot = 'MODEL_PLACEHOLDER_M334';
  const modelUrl = `provider://models/${id}`;
  const officialModels = { models: { [highKey]: { model: nativeSlot, modelUrl } } };
  const { request, official, magpie } = await fixture(t, { officialModels });
  await (await request('/v1internal:fetchAvailableModels', {})).json();
  for (const model of [modelUrl, id, `models/${id}`, highKey, `models/${highKey}`, nativeSlot, 'MODEL_PLACEHOLDER_M1650', 'gemini-new']) {
    const body = JSON.stringify({ model, sessionId: 'fixture', request: prompt }, null, 2);
    const response = await request('/v1internal:generateContent', body);
    assert.equal(await response.text(), officialBody);
    assert.equal(official.at(-1).body, body);
    assert.equal(official.at(-1).headers['user-agent'], googleHeaders['user-agent']);
  }
  assert.equal(magpie.length, 0);
});

test('catalog key and placeholder both unwrap to the same isolated Magpie request', async t => {
  const { request, magpie, official } = await fixture(t);
  const { models } = await (await request('/v1internal:fetchAvailableModels', {})).json();
  for (const model of [models[highKey].model, highKey]) {
    const response = await request('/v1internal:generateContent?key=fixture-key&access_token=fixture-query', {
      project: 'fixture-project', model, request: prompt, requestId: 'fixture-request', userAgent: 'fixture-agent',
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { response: maskedAnswer });
    const sent = magpie.at(-1);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, `/v1beta/models/${id}:high:generateContent`);
    const { generationConfig, ...rest } = JSON.parse(sent.body);
    assert.deepEqual(rest, prompt);
    assert.equal(generationConfig.thinkingConfig.includeThoughts, true);
  }
  assert.equal(official.length, 1);
  assertClean(magpie);
});

test('Magpie receives normalized Gemini turns and schema counts without Cloud Code metadata', async t => {
  const { request, magpie, official } = await fixture(t);
  const result = { functionResponse: { id: 'c1', name: 'lookup', response: { value: 3 } } };
  const generationConfig = { thinkingConfig: { thinkingBudget: 0 } };
  const body = {
    sessionId: 'private', labels: { app: 'test' }, generationConfig,
    contents: [{ role: 'model', parts: [thought, call, result] }],
    tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { minProperties: '1' } }] }],
  };
  const response = await request('/v1internal:generateContent', { model: highKey, request: body });
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(magpie.at(-1).body), {
    generationConfig, contents: [{ role: 'model', parts: [thought, call] }, { role: 'user', parts: [result] }],
    tools: [{ functionDeclarations: [{ name: 'lookup', parameters: { minProperties: 1 } }] }],
  });
  assert.equal(official.length, 0);
  assertClean(magpie);
});

test('streaming flushes complete wrapped frames before upstream EOF, handles split UTF-8 and omits [DONE]', async t => {
  const firstRead = Promise.withResolvers();
  const { request, magpie, official } = await fixture(t, {
    async stream(res) {
      res.setHeader('content-type', 'Text/Event-Stream; charset=utf-8');
      const start = Buffer.from(`: ping\r\n\r\ndata: ${JSON.stringify(frames[0])}\r\n\r\n`);
      const split = start.indexOf('✓') + 1;
      res.write(start.subarray(0, split));
      await new Promise(resolve => setImmediate(resolve));
      res.write(start.subarray(split));
      await firstRead.promise;
      res.end(asEvent(frames[1]) + 'data: [DONE]\n\n');
    },
  });
  let text = '';
  try {
    const response = await request('/v1internal:streamGenerateContent?key=fixture-key', { model: highKey, request: prompt });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      if (text.includes('\n\n')) firstRead.resolve();
    }
  } finally {
    firstRead.resolve();
  }
  assert.equal(text, [frames[0], maskedAnswer].map(response => asEvent({ response })).join(''));
  assert.equal(magpie.at(-1).url, `/v1beta/models/${id}:high:streamGenerateContent?alt=sse`);
  assert.equal(official.length, 0);
  assertClean(magpie);
});

test('a non-SSE success from Magpie produces a sanitized 502 before streaming starts', async t => {
  const { request, magpie, official } = await fixture(t, {
    stream(res) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { message: 'fixture-private' } }));
    },
  });
  const response = await request('/v1internal:streamGenerateContent?alt=json', { model: highKey, request: prompt });
  assert.equal(response.status, 502);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.deepEqual(await response.json(), {
    error: { code: 502, status: 'UNAVAILABLE', message: 'Upstream request failed' },
  });
  assert.deepEqual(magpie.map(r => r.url), [`/v1beta/models/${id}:high:streamGenerateContent?alt=sse`]);
  assert.equal(official.length, 0);
});

test('stream errors remain top-level errors even with multiline event data', async t => {
  const error = { error: { code: 503, status: 'UNAVAILABLE', message: 'fixture' } };
  const { request } = await fixture(t, {
    stream(res) { res.end(`data: {"error":\ndata: ${JSON.stringify(error.error)}}\n\n`); },
  });
  const response = await request('/v1internal:streamGenerateContent?alt=sse', { model: highKey, request: prompt });
  assert.equal(await response.text(), asEvent(error));
});

test('Magpie errors retain Google error envelopes and HTTP status', async t => {
  const error = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'test limit' } };
  const { request } = await fixture(t, { generate(res) { res.statusCode = 429; res.end(JSON.stringify(error)); } });
  const response = await request('/v1internal:generateContent', { model: highKey, request: prompt });
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), error);
});

test('model endpoints outside v1internal return 404 without contacting either upstream', async t => {
  const { request, magpie, official } = await fixture(t);
  for (const root of ['/models', '/v1/models', '/v1beta/models']) {
    assert.equal((await request(root)).status, 404);
    for (const action of ['generateContent', 'streamGenerateContent', 'countTokens']) {
      const response = await request(`${root}/${id}:${action}?key=fixture-key`, prompt);
      assert.equal(response.status, 404);
      assert.equal((await response.json()).error.status, 'NOT_FOUND');
    }
  }
  assert.equal(official.length + magpie.length, 0);
});

test('internal token counting accepts nested model IDs and returns the raw token count', async t => {
  const { request, magpie, official } = await fixture(t);
  const body = { model: `models/${id}@high`, sessionId: 'private', ...prompt };
  const nested = { generateContentRequest: body };
  for (const data of [{ project: 'fixture-project', request: body }, { request: nested }, nested]) {
    const response = await request('/v1internal:countTokens?key=fixture-key', data);
    assert.deepEqual(await response.json(), { totalTokens: 7 });
    const sent = magpie.at(-1);
    assert.equal(sent.url, `/v1beta/models/${id}:high:countTokens`);
    assert.deepEqual(JSON.parse(sent.body), prompt);
  }
  assert.equal(official.length, 0);
  assertClean(magpie);
});

test('invalid generation JSON is rejected locally without echoing input', async t => {
  const { request, magpie, official } = await fixture(t);
  const response = await request('/v1internal:generateContent', 'fixture-private-input');
  assert.equal(response.status, 400);
  const result = await response.json();
  assert.equal(result.error.status, 'INVALID_ARGUMENT');
  assert.doesNotMatch(JSON.stringify(result), /fixture-/);
  assert.equal(official.length + magpie.length, 0);
});

test('the bridge refuses self-proxy loops and identical upstreams', () => {
  const options = {
    host: '127.0.0.1', port: 3000, magpieUrl: 'http://127.0.0.1:3001', officialUrl: 'http://127.0.0.1:3002',
  };
  for (const port of [3001, 3002]) assert.throws(() => createBridgeServer({ ...options, port }));
  assert.throws(() => createBridgeServer({ ...options, officialUrl: options.magpieUrl }));
});

test('loopback aliases cannot share an upstream port, including implicit HTTP and HTTPS ports', () => {
  const options = { host: '127.0.0.1', port: 0, ...isolated };
  for (const [magpieUrl, officialUrl] of [
    ['http://127.0.0.1:3425', 'http://localhost:3425'],
    ['http://127.0.0.1', 'http://localhost:80'],
    ['https://localhost:443', 'https://[::1]'],
  ]) {
    assert.throws(() => createBridgeServer({ ...options, magpieUrl, officialUrl }));
  }
  assert.doesNotThrow(() => createBridgeServer({
    ...options, magpieUrl: 'http://127.0.0.1:3425', officialUrl: 'http://localhost:3002',
  }));
});

test('the read-only status page is script-free, uncached and restricted to loopback', async t => {
  const { request, base, magpieUrl, magpie, official } = await fixture(t, stateFiles(t));
  const response = await request('/?key=fixture-query');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^text\/html/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.equal(response.headers.get('content-security-policy'), "default-src 'none'; style-src 'unsafe-inline'");
  const html = await response.text();
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /<title>magpie-agy-byom 运行状态 · Magpie<\/title>/);
  assert.match(html, /<h1>magpie-agy-byom<\/h1>/);
  assert.match(html, /本机服务运行中/);
  assert.match(html, /智能体连接状态<\/dt><dd>未连接/);
  assert.match(html, /环境配置模式<\/dt><dd><code>app/);
  assert.match(html, /Google 请求转发方式<\/dt><dd>JavaScript fetch/);
  assert.match(html, /已记录槽位数<\/dt><dd>0/);
  assert.match(html, /工具签名缓存条目<\/dt><dd>0/);
  assert.match(html, /缓存模型数<\/dt><dd>0<\/dd>/);
  assert.match(html, /模型路由数<\/dt><dd>0<\/dd>/);
  assert.ok(html.includes(new URL(base).host));
  assert.ok(html.includes(new URL(magpieUrl).host));
  assert.doesNotMatch(html, /fixture-|x-goog-|authorization|cookie|\son\w+\s*=|<(?:script|form|button)\b/i);

  // The socket connects only to the local fixture. node:http allows an explicit Host header.
  for (const headers of [{ host: '127.0.0.1.example.test' }, { origin: 'https://example.test' }, { origin: 'null' }]) {
    const status = await new Promise((resolve, reject) => {
      get(base, { headers, agent: false }, res => {
        res.resume();
        resolve(res.statusCode);
      }).once('error', reject);
    });
    assert.equal(status, 403);
  }

  assert.equal((await request('/unknown')).status, 404);
  assert.equal((await request('/unknown', {})).status, 404);
  assert.equal((await request('/', {})).status, 404);
  assert.equal(official.length + magpie.length, 0);
});

test('health and status expose diagnostics without request identities or upstream credentials', async t => {
  const magpieUrl = 'http://127.0.0.1:3425';
  const { base, request, magpie, official } = await fixture(t, {
    ...stateFiles(t), magpieUrl: `${magpieUrl}/fixture-private`,
  });
  for (const url of ['/healthz', '/status']) {
    const response = await request(url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^application\/json/);
    const body = await response.json();
    if (url === '/healthz') assert.deepEqual(body, { ok: true, service: 'magpie-agy-byom' });
    else {
      assert.deepEqual(body, {
        ok: true, host: '127.0.0.1', port: Number(new URL(base).port), listening: true, shellMode: 'app',
        agentState: { exists: false, enabled: false, connected: false, mode: 'disconnected', modelCount: 0, gatewayUrl: magpieUrl },
        slotsCount: 0, signaturesCount: 0, catalog: body.catalog,
        googleTransport: {
          configuredMode: 'fetch', activeTransport: 'fetch', binaryReady: false, downloading: false,
          platformTarget: resolveTransportBinarySpec()?.target ?? null, fallbackReason: null,
        },
      });
      assert.equal(body.catalog.cachedModelCount, 0);
      assert.equal(body.catalog.routeCount, 0);
    }
    assert.doesNotMatch(JSON.stringify(body), /fixture-|authorization|cookie|api[-_]?key|access[-_]?token|secret/i);
  }
  assert.equal(official.length, 0);
  assert.equal(magpie.length, 0);
});

test('generation and the picker share a live allowlist, including an empty or invalid state', async t => {
  const files = stateFiles(t);
  const { request, magpie, official } = await fixture(t, files);
  const setState = state => writeFileSync(files.agentStateFile, JSON.stringify(state));
  const pick = async () => (await request('/v1internal:fetchAvailableModels', {})).json();
  const key = 'magpie/shared';
  setState({ enabled: true, models: [{ id: 'shared', context: 8000, output: 6000 }] });
  const picker = await pick();
  assert.deepEqual(Object.keys(picker.models), [...Object.keys(native.models), key]);
  assert.equal(picker.models[key].maxTokens, 8000);
  assert.equal(picker.models[key].maxOutputTokens, 6000);
  const slot = picker.models[key].model;
  for (const model of [key, `models/${key}`, slot]) {
    const count = await request('/v1internal:countTokens', { model, request: prompt });
    assert.deepEqual(await count.json(), { totalTokens: 7 });
  }
  await assertUnavailable(await request('/v1internal:generateContent', { model: `magpie/${id}`, request: prompt }));
  await assertUnavailable(await request('/v1internal:streamGenerateContent', { model: `${key}-high`, request: prompt }));
  for (const state of [{ enabled: true, models: [] }, { enabled: false, models: [{ id }] }, { enabled: true, models: {} }]) {
    setState(state);
    await assertUnavailable(await request('/v1internal:generateContent', { model: key, request: prompt }));
    await assertUnavailable(await request('/v1internal:streamGenerateContent', { model: slot, request: prompt }));
    await assertUnavailable(await request('/v1internal:countTokens', { model: `magpie/${id}`, request: prompt }));
    assert.deepEqual(await pick(), native);
  }
  assert.deepEqual(magpie.map(r => r.url), Array(3).fill('/v1beta/models/shared:countTokens'));
  assert.deepEqual(official.map(r => r.url), Array(4).fill('/v1internal:fetchAvailableModels'));
  assertClean(magpie);
});

test('offline smoke uses a fixture or validates a shared picker key without contacting Magpie', async t => {
  const homeDir = tempDirectory(t);
  const configDir = join(homeDir, '.config', 'magpie-agy-byom');
  mkdirSync(configDir, { recursive: true });
  const agent = await mock(t, (_, res) => res.end('{}'));
  const other = await mock(t, (_, res) => res.end('{}'));
  const model = 'gemini-smoke-native';
  const state = connect({ gateway: { url: agent.url }, models: [{ id: model }] });
  writeFileSync(join(configDir, 'agent-state.json'), JSON.stringify(state));
  const script = fileURLToPath(new URL('../scripts/live-smoke.mjs', import.meta.url));
  const run = (...args) => promisify(execFile)(process.execPath, [script, '--skip-live-gen', ...args], {
    env: { ...process.env, HOME: homeDir, USERPROFILE: homeDir }, timeout: 5000,
  });
  assert.match((await run('--magpie-url', other.url)).stdout, /PASS +Agent model catalog .*simulated Magpie variants/);
  const shared = ['--model', `magpie/${model}`];
  assert.match((await run(...shared)).stdout, /PASS +Agent model catalog .*shared Magpie variants/);
  await assert.rejects(run('--model', model), { stdout: /Requested model missing from picker/ });
  await assert.rejects(run(...shared, '--magpie-url', other.url), { stdout: /Requested gateway differs/ });
  assert.equal(agent.requests.length + other.requests.length, 0);
});

test('a native short ID and the matching Magpie picker key reach different upstreams', async t => {
  const { request, official, magpie } = await fixture(t, { data: [{ id: 'gemini-flash' }] });
  const picker = await (await request('/v1internal:fetchAvailableModels', {})).json();
  const key = 'magpie/gemini-flash';
  assert.equal(picker.models[key].modelUrl, undefined);
  const count = model => request('/v1internal:countTokens', { model, request: prompt });
  for (const model of [key, picker.models[key].model]) {
    assert.deepEqual(await (await count(model)).json(), { totalTokens: 7 });
  }
  assert.equal(await (await count('gemini-flash')).text(), officialBody);
  assert.deepEqual(magpie.map(r => r.url), Array(2).fill('/v1beta/models/gemini-flash:countTokens'));
  assert.deepEqual(official.map(r => r.url), ['/v1internal:fetchAvailableModels', '/v1internal:countTokens']);
  assertClean(magpie);
});

test('literal effort-like IDs cannot borrow another model’s tool signature or route', async t => {
  const data = ['demo/chat', 'demo/chat:high', 'demo/chat@high', 'models/abc'].map(id => ({ id }));
  const { request, magpie } = await fixture(t, { data });
  const sessionId = 'shared-session';
  const first = await request('/v1internal:generateContent', { model: 'magpie/demo/chat', sessionId, request: prompt });
  const history = { contents: [(await first.json()).response.candidates[0].content] };
  for (const { id } of data.slice(1)) {
    const path = `/v1beta/models/${id.split('/').map(encodeURIComponent).join('/')}:countTokens`;
    for (const model of [id, `magpie/${id}`]) {
      const count = await request('/v1internal:countTokens', { model, request: history, sessionId });
      assert.equal(count.status, 200);
      assert.equal(magpie.at(-1).url, path);
      assert.equal(JSON.parse(magpie.at(-1).body).contents[0].parts[0].thoughtSignature, undefined);
    }
  }
});

test('only exact native model URLs may reach Google, and other URLs cannot select a Magpie model', async t => {
  const modelUrl = 'provider://models/native';
  const officialModels = { models: { native: { modelUrl } } };
  const { request, magpie, official } = await fixture(t, { officialModels });
  await (await request('/v1internal:fetchAvailableModels', {})).json();
  for (const model of [`provider://${id}@high`, `provider://models/${id}`, 'provider://native']) {
    await assertUnavailable(await request('/v1internal:generateContent', { model, request: prompt }));
    await assertUnavailable(await request('/v1internal:countTokens', { model: modelUrl, request: { model, ...prompt } }));
  }
  assert.equal(magpie.length, 0);
  assert.deepEqual(official.map(r => r.url), ['/v1internal:fetchAvailableModels']);
});

test('retired slots and picker keys fail closed across restarts, even before the picker is opened', async t => {
  const files = stateFiles(t);
  const select = models => writeFileSync(files.agentStateFile, JSON.stringify({ enabled: true, models }));
  select([{ id, efforts: ['high'] }]);
  const first = await fixture(t, files);
  const { models } = await (await first.request('/v1internal:fetchAvailableModels', {})).json();
  const { model: slot } = models[highKey];
  assert.equal((await (await first.request('/status')).json()).slotsCount, 1);
  await first.bridge.stop();

  const second = await fixture(t, files);
  assert.equal((await second.request('/v1internal:countTokens', { model: slot, request: prompt })).status, 200);
  select([{ id: 'replacement' }]);
  await assertUnavailable(await second.request('/v1internal:generateContent', { model: slot, request: prompt }));
  const records = JSON.parse(readFileSync(files.slotsFile, 'utf8')).slots;
  assert.equal(records.find(row => row.slotId === slot).retired, true);
  await second.bridge.stop();

  const { request, official, magpie } = await fixture(t, files);
  for (const model of [slot, `models/${slot}`, highKey, `models/${highKey}`]) {
    for (const action of ['generateContent', 'streamGenerateContent', 'countTokens']) {
      await assertUnavailable(await request(`/v1internal:${action}`, { request: { generateContentRequest: { model, ...prompt } } }));
    }
  }
  // An outer model must not bypass the nested ID's authorization.
  for (const model of ['gemini-flash', 'magpie/replacement']) {
    for (const nested of [slot, highKey]) {
      const generateContentRequest = { model: nested, ...prompt };
      await assertUnavailable(await request('/v1internal:generateContent', { model, request: { generateContentRequest } }));
      await assertUnavailable(await request('/v1internal:generateContent', { model, request: prompt, generateContentRequest }));
    }
  }
  assert.equal(official.length + magpie.length, 0);
  const picker = await (await request('/v1internal:fetchAvailableModels', {})).json();
  assert.notEqual(picker.models['magpie/replacement'].model, slot);
  assert.equal((await (await request('/status')).json()).slotsCount, 2);
});

test('a waiting replacement loads the latest bindings at bind time and owns all subsequent cache writes', { timeout: 5000 }, async t => {
  const files = stateFiles(t);
  // These IDs probe the same first slot. A stale owner table would silently reassign it.
  const previous = 'collision-521';
  const replacement = 'collision-1630';
  const select = id => writeFileSync(files.agentStateFile, JSON.stringify({ enabled: true, models: [{ id }] }));
  select(previous);
  const pendingCall = Promise.withResolvers();
  const pendingPicker = Promise.withResolvers();
  let hold = false;
  const { bridge, base, official } = await fixture(t, {
    ...files,
    generate(res) { return hold ? pendingCall.resolve(res) : res.end(JSON.stringify(answer)); },
    officialModels(res) { return hold ? pendingPicker.resolve(res) : res.end('{"models":{}}'); },
  });
  const next = createBridgeServer({ ...bridge.config, port: bridge.getAddress().port });
  t.after(() => next.stop());
  await assert.rejects(next.start(), { code: 'EADDRINUSE' });
  // Use fresh connections to the same port so no request reuses an old idle socket.
  const request = (path, body) => fetch(base + path, {
    method: 'POST', headers: { connection: 'close', 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const pick = async () => (await (await request('/v1internal:fetchAvailableModels', {})).json()).models;
  const generate = async (model, sessionId) => (await request('/v1internal:generateContent', { model, sessionId, request: prompt })).json();
  const slot = (await pick())[`magpie/${previous}`].model;
  await generate(slot, 'saved-before-handoff');
  hold = true;
  const oldCall = generate(slot, 'finishes-late');
  const oldPicker = pick();
  const [callReply, pickerReply] = await Promise.all([pendingCall.promise, pendingPicker.promise]);
  const retiring = bridge.stop();
  hold = false;
  select(replacement);
  await next.start();
  await assertUnavailable(await request('/v1internal:generateContent', { model: slot, request: prompt }));
  assert.ok(official.every(r => r.url.endsWith(':fetchAvailableModels')));
  const newSlot = (await pick())[`magpie/${replacement}`].model;
  assert.notEqual(newSlot, slot);
  await generate(newSlot, 'replacement');
  const saved = () => [files.slotsFile, files.signaturesFile].map(file => readFileSync(file, 'utf8'));
  const snapshot = saved();
  assert.equal(JSON.parse(snapshot[1]).entries.length, 4);
  pickerReply.end('{"models":{}}');
  callReply.end(JSON.stringify(answer));
  assert.deepEqual(await oldPicker, {});
  assert.deepEqual(await oldCall, { response: maskedAnswer });
  await retiring;
  assert.deepEqual(saved(), snapshot);
});

test('gateway overrides follow the agent and reject the bridge and Google ports through loopback aliases', async t => {
  const files = stateFiles(t);
  const { base, request, officialUrl, magpie, official } = await fixture(t, { ...files, shellMode: 'all' });
  const other = await mock(t, (_, res) => res.end('{"totalTokens":42}'));
  const use = gatewayUrl => writeFileSync(files.agentStateFile, JSON.stringify({ enabled: true, gatewayUrl, models: [{ id }] }));
  const count = () => request('/v1internal:countTokens', { model: `magpie/${id}`, request: prompt });
  const nested = () => request('/v1internal:countTokens', { generateContentRequest: { model: `models/magpie/${id}`, ...prompt } });
  use(other.url);
  assert.deepEqual(await (await count()).json(), { totalTokens: 42 });
  assert.deepEqual(await (await nested()).json(), { totalTokens: 42 });
  assertClean(other.requests);
  const status = await (await request('/status')).json();
  assert.equal(status.shellMode, 'all');
  assert.deepEqual(status.agentState, {
    connected: true, enabled: true, exists: true, mode: 'agent', modelCount: 1, gatewayUrl: other.url,
  });
  const html = await (await request('/')).text();
  assert.match(html, /已连接/);
  assert.ok(html.includes(new URL(other.url).host));
  for (const gateway of [`http://localhost:${new URL(base).port}`, `http://[::1]:${new URL(officialUrl).port}`, 'https://example.test']) {
    use(gateway);
    await assertUnavailable(await count());
    await assertUnavailable(await nested());
  }
  assert.equal(other.requests.length, 2);
  assert.equal(magpie.length + official.length, 0);
});

for (const action of ['generateContent', 'streamGenerateContent']) {
  test(`${action} unwraps nested turns, masks tool signatures and restores only the matching session and model`, async t => {
    const files = stateFiles(t);
    const options = { ...files, data: [{ id, efforts: ['high', 'low'] }, { id: 'other' }] };
    const first = await fixture(t, options);
    const sessionId = 'private-session';
    const res = await first.request(`/v1internal:${action}`, {
      sessionId, request: { generateContentRequest: { model: highKey, project: 'fixture-private', ...prompt } },
    });
    const sent = JSON.parse(first.magpie.at(-1).body);
    assert.deepEqual(sent.contents, prompt.contents);
    assert.equal(sent.generationConfig.thinkingConfig.thinkingLevel, 'high');
    assert.equal(sent.project, undefined);
    if (action === 'generateContent') assert.deepEqual(await res.json(), { response: maskedAnswer });
    else assert.equal(await res.text(), [frames[0], maskedAnswer].map(response => asEvent({ response })).join(''));
    const status = await (await first.request('/status')).json();
    assert.equal(status.signaturesCount, 2); // One exact ID and one fallback for clients omitting it.
    assert.doesNotMatch(JSON.stringify(status), /private-session|c2lnMg/);
    assertClean(first.magpie);
    await first.bridge.stop();

    const { request, magpie, official } = await fixture(t, options);
    const result = { functionResponse: { id: 'c1', name: 'lookup', response: { value: 3 } } };
    const history = { contents: [maskedAnswer.candidates[0].content, { role: 'user', parts: [result] }] };
    for (const [model, session, signature] of [
      [`magpie/${id}-low`, sessionId, call.thoughtSignature],
      ['magpie/other', sessionId, undefined], [highKey, 'different', undefined], [highKey, null, undefined],
    ]) {
      const response = await request(`/v1internal:${action}`, { model, request: { sessionId: session, ...history } });
      assert.equal(response.status, 200);
      await response.text();
      const body = JSON.parse(magpie.at(-1).body);
      assert.equal(body.contents[0].parts[0].thoughtSignature, signature);
      assert.equal(body.sessionId, undefined);
      assert.deepEqual(body.contents[1].parts, [result]);
    }
    assert.equal(official.length, 0);
    assertClean(magpie);
  });
}

test('disabled signature storage leaves Cloud Code JSON and SSE tool signatures untouched', async t => {
  const { request } = await fixture(t, { thoughtSignatureStore: false });
  const data = { model: highKey, request: prompt, sessionId: 'private' };
  assert.deepEqual(await (await request('/v1internal:generateContent', data)).json(), { response: answer });
  assert.equal(await (await request('/v1internal:streamGenerateContent', data)).text(),
    frames.map(response => asEvent({ response })).join(''));
  assert.equal((await (await request('/status')).json()).signaturesCount, 0);
});

function rawPost(url, body, headers = {}) {
  // Read the wire bytes directly. fetch would transparently decompress the response.
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { method: 'POST', headers, agent: false, signal: AbortSignal.timeout(5000) }, resolve);
    req.once('error', reject);
    req.end(body);
  });
}

test('fetch fallback merges a gzip picker without decoding it twice or retaining its encoding', async t => {
  const { base } = await fixture(t, {
    googleTransport: 'auto', binDir: tempDirectory(t), env: {},
    officialModels(res) {
      res.setHeader('content-encoding', 'gzip');
      res.end(gzipSync(JSON.stringify(native)));
    },
  });
  const reply = await rawPost(`${base}/v1internal:fetchAvailableModels`, '{}', { 'accept-encoding': 'gzip' });
  assert.equal(reply.headers['content-encoding'], undefined);
  const picker = JSON.parse(await readBuffer(reply));
  assert.deepEqual(picker.models['gemini-pro'], native.models['gemini-pro']);
  assert.ok(picker.models[highKey]);
});

test('Go preserves Google wire bytes, merges only decodable pickers, and closes after draining SSE', {
  timeout: 180_000,
}, async t => {
  const dir = tempDirectory(t);
  const goHelperPath = join(dir, process.platform === 'win32' ? 'helper.exe' : 'helper');
  const build = fileURLToPath(new URL('../scripts/build-transport.mjs', import.meta.url));
  await promisify(execFile)(process.execPath, [build, '--out', goHelperPath]);
  const raw = gzipSync(officialBody);
  let encoded = raw, encoding = 'gzip', status = 200;
  const cancelled = Promise.withResolvers();
  const waiting = Promise.withResolvers();
  const google = await mock(t, async ({ url }, res) => {
    if (url.includes(':streamGenerateContent')) {
      res.setHeader('content-type', 'text/event-stream');
      if (url.endsWith('cancel')) {
        res.once('close', cancelled.resolve);
        return res.write(officialStream);
      }
      if (url.endsWith('drain')) return waiting.resolve(res);
      await delay(350);
      res.write(officialStream);
      await delay(350);
      return res.end(officialStream);
    }
    res.setHeader('content-encoding', encoding);
    res.setHeader('content-length', encoded.length);
    res.setHeader('set-cookie', ['test=first', 'test2=second']);
    res.writeHead(status).end(encoded);
  });
  let child;
  const { base, bridge, request, magpie } = await fixture(t, {
    officialUrl: google.url, goHelperPath, googleTransport: 'auto',
    spawnImpl(...args) { child = spawn(...args); return child; },
  });
  const original = ' { "metadata" : {"test":true} }\n';
  const response = await rawPost(`${base}/v1internal:loadCodeAssist?x=1`, original, { authorization: 'fixture-auth' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['content-encoding'], 'gzip');
  for (const [name, value] of Object.entries(validators)) assert.equal(response.headers[name], value);
  assert.deepEqual(response.headers['set-cookie'], ['test=first', 'test2=second']);
  assert.equal(response.headers['x-bridge-private'], undefined);
  assert.deepEqual(await readBuffer(response), raw);
  const first = google.requests[0];
  assert.equal(first.url, '/v1internal:loadCodeAssist?x=1');
  assert.equal(first.headers.authorization, 'fixture-auth');
  assert.equal(first.body, original);
  for (const name of ['accept-encoding', 'accept-language', 'accept', 'user-agent', 'sec-fetch-mode']) {
    assert.equal(first.headers[name], undefined, name);
  }
  const diagnostics = await (await request('/status')).json();
  assert.equal(diagnostics.googleTransport.activeTransport, 'go');
  assert.equal(diagnostics.googleTransport.binaryReady, true);
  assert.equal(diagnostics.googleTransport.downloading, false);
  assert.ok(!JSON.stringify(diagnostics).includes(goHelperPath));
  assert.match(await (await request('/')).text(), /Google 请求转发方式<\/dt><dd>Go 转发器/);

  const endpoint = `${base}/v1internal:fetchAvailableModels`;
  for (const [name, compress] of [['gzip', gzipSync], ['deflate', deflateSync]]) {
    encoding = name;
    encoded = compress(JSON.stringify(native));
    const merged = await rawPost(endpoint, '{}', { 'accept-encoding': name });
    assert.equal(google.requests.at(-1).headers['accept-encoding'], name);
    assert.equal(merged.headers['content-encoding'], undefined);
    for (const header of Object.keys(validators)) assert.equal(merged.headers[header], undefined);
    const body = await readBuffer(merged);
    if (merged.headers['content-length']) assert.equal(Number(merged.headers['content-length']), body.length);
    const picker = JSON.parse(body);
    assert.deepEqual(picker.models['gemini-pro'], native.models['gemini-pro']);
    assert.ok(picker.models[highKey]);
  }
  for (const [code, name, bytes] of [
    [403, 'gzip', raw], [200, 'gzip', gzipSync('invalid json')], [200, 'gzip', Buffer.from('invalid gzip')],
    [200, 'unknown', raw], [200, 'gzip', gzipSync(' { "error": { "code": 429 } } ')],
  ]) {
    status = code;
    encoding = name;
    encoded = bytes;
    const unchanged = await rawPost(endpoint, '{}');
    assert.equal(unchanged.statusCode, code);
    assert.equal(unchanged.headers['content-encoding'], name);
    for (const [header, value] of Object.entries(validators)) assert.equal(unchanged.headers[header], value);
    assert.deepEqual(await readBuffer(unchanged), bytes);
  }
  assert.deepEqual(await (await request('/v1internal:countTokens', { model: highKey, request: prompt })).json(), { totalTokens: 7 });
  assertClean(magpie);
  const stream = tag => request(`/v1internal:streamGenerateContent?alt=sse&case=${tag}`, { model: 'gemini-pro', request: prompt });
  assert.equal(await (await stream('paused')).text(), officialStream.repeat(2));
  const live = await stream('cancel');
  await live.body.cancel();
  await cancelled.promise;
  const draining = stream('drain');
  const last = await waiting.promise;
  const closing = bridge.stop();
  assert.equal(child.exitCode, null);
  last.end(officialStream);
  assert.equal(await (await draining).text(), officialStream);
  await closing;
  assert.equal(child.exitCode, 0);
});

test('relays drop private and hop headers and strip validators only on rewritten bodies', async t => {
  const { request } = await fixture(t);
  for (const [action, model, rewritten] of [
    ['loadCodeAssist', 'native', false], ['fetchAvailableModels', 'native', true],
    ['generateContent', 'gemini-pro', false], ['streamGenerateContent', 'gemini-pro', false],
    ['generateContent', highKey, true], ['streamGenerateContent', highKey, true], ['countTokens', highKey, false],
  ]) {
    const response = await request(`/v1internal:${action}`, { model, request: prompt });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-bridge-private'), null);
    assert.equal(response.headers.get('x-local-hop'), null);
    for (const [name, value] of Object.entries(validators)) {
      assert.equal(response.headers.get(name), rewritten ? null : value, `${action} ${model} ${name}`);
    }
    if (model !== highKey) {
      assert.deepEqual(response.headers.getSetCookie(), ['first=test; HttpOnly', 'second=test; SameSite=Lax']);
    }
    await response.text();
  }
});

test('POST rejects cross-site browser requests before contacting any upstream', async t => {
  const { base, official, magpie } = await fixture(t);
  // Node fetch sets Sec-Fetch-Mode itself. Exercise the browser header combinations on the wire.
  const status = (path, headers) => new Promise((resolve, reject) => {
    const req = httpRequest(base + path, { method: 'POST', agent: false, headers }, res => {
      res.resume();
      resolve(res.statusCode);
    });
    req.once('error', reject);
    req.end('{}');
  });
  for (const path of ['/v1internal:loadCodeAssist', '/v1internal:generateContent']) {
    for (const headers of [
      { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site', origin: base },
      { 'sec-fetch-mode': 'no-cors' }, { 'sec-fetch-mode': 'navigate' },
      { 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'none' },
      { 'sec-fetch-site': 'same-origin', origin: 'https://example.test' },
    ]) assert.equal(await status(path, headers), 403);
  }
  assert.equal(official.length + magpie.length, 0);
  assert.equal(await status('/v1internal:loadCodeAssist', { 'sec-fetch-site': 'none' }), 200);
  assert.equal(await status('/v1internal:loadCodeAssist', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', origin: base }), 200);
});

test('wrapped Magpie and raw Google streams tolerate delayed headers and silent gaps', async t => {
  const frame = asEvent(frames[0]);
  async function stream(res) {
    await delay(350);
    res.write(frame);
    await delay(350);
    res.end(frame);
  }
  const { bridge, request } = await fixture(t, { stream, nativeStream: stream });
  assert.equal(bridge.server.requestTimeout, 0);
  assert.equal(bridge.server.timeout, 0);
  await Promise.all([
    [highKey, asEvent({ response: frames[0] })],
    ['gemini-flash', frame],
  ].map(async ([model, expected]) => {
    const response = await request('/v1internal:streamGenerateContent', { model, request: prompt });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), expected.repeat(2));
  }));
});

test('an upstream timeout is reported as a sanitized 504', async t => {
  const { request } = await fixture(t, {
    async fetchImpl() { throw Object.assign(new Error('fixture-private'), { code: 'TIMEOUT' }); },
  });
  const response = await request('/v1internal:loadCodeAssist', {});
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), {
    error: { code: 504, status: 'DEADLINE_EXCEEDED', message: 'Upstream request timed out' },
  });
});

test('client disconnect cancels Magpie before headers and during a silent stream', { timeout: 3500 }, async t => {
  const started = Promise.withResolvers();
  const cancelled = Promise.withResolvers();
  const streamClosed = Promise.withResolvers();
  const { base, request } = await fixture(t, {
    generate(res) {
      res.once('close', cancelled.resolve);
      started.resolve();
    },
    stream(res) {
      res.once('close', streamClosed.resolve);
      res.write(asEvent(frames[0]));
    },
  });
  const body = { model: highKey, request: prompt };
  const controller = new AbortController();
  const pending = fetch(`${base}/v1internal:generateContent`, {
    method: 'POST', body: JSON.stringify(body), signal: controller.signal,
  });
  await started.promise;
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await cancelled.promise;
  const stream = await request('/v1internal:streamGenerateContent', body);
  assert.equal(stream.status, 200);
  await stream.body.cancel();
  await streamClosed.promise;
});

test('concurrent starts share one helper and a stop during bind leaves nothing running', { timeout: 5000 }, async t => {
  const children = [];
  const bridge = createBridgeServer({
    ...isolated, env: {}, port: 0, googleTransport: 'auto', goHelperPath: process.execPath,
    spawnImpl(file, _, options) {
      const child = spawn(file, ['-e', `console.log('{"type":"ready"}'); process.stdin.resume();`], options);
      children.push(child);
      return child;
    },
  });
  t.after(async () => {
    await bridge.stop();
    for (const child of children) if (child.exitCode === null) child.kill();
  });
  const first = bridge.start();
  const concurrent = bridge.start();
  const [address, other] = await Promise.all([first, concurrent]);
  assert.equal(first, concurrent);
  assert.deepEqual(address, other);
  assert.equal(children.length, 1);
  await bridge.stop();
  assert.equal(children[0].exitCode, 0);
  const pending = bridge.start();
  const stopping = bridge.stop();
  assert.equal(bridge.stop(), stopping);
  await Promise.all([pending, stopping]);
  assert.equal(bridge.server.listening, false);
  assert.equal(children.length, 1);
  await bridge.start();
  await bridge.stop();
  assert.deepEqual(children.map(child => child.exitCode), [0, 0]);
});

test('stop releases the listener but waits for in-flight generation and is safe to repeat', { timeout: 3500 }, async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const { bridge, request } = await fixture(t, {
    async generate(res) {
      started.resolve();
      await finish.promise;
      res.end(JSON.stringify(answer));
    },
  });
  const response = request('/v1internal:generateContent', { model: highKey, request: prompt });
  await started.promise;
  let stopped = false;
  const closing = bridge.stop();
  assert.equal(bridge.stop(), closing);
  closing.then(() => { stopped = true; });
  assert.equal(bridge.server.listening, false);
  await delay(30);
  assert.equal(stopped, false);
  finish.resolve();
  assert.deepEqual(await (await response).json(), { response: maskedAnswer });
  await closing;
  assert.equal(stopped, true);
});

test('drain timeout terminates an unfinished stream and cancels its upstream reader', { timeout: 3500 }, async t => {
  const closed = Promise.withResolvers();
  const { bridge, request } = await fixture(t, {
    drainTimeoutMs: 500,
    stream(res) {
      res.once('close', closed.resolve);
      res.write(asEvent(frames[0]));
    },
  });
  const response = await request('/v1internal:streamGenerateContent', { model: highKey, request: prompt });
  assert.equal(response.status, 200);
  const truncated = assert.rejects(response.text());
  const start = performance.now();
  await bridge.stop();
  assert.ok(performance.now() - start >= 450);
  await Promise.all([truncated, closed.promise]);
});
