import assert from 'node:assert/strict';
import { createServer, get } from 'node:http';
import test from 'node:test';
import { createBridgeServer, listenLoopback } from '../src/server.mjs';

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
  'x-bridge-local': 'fixture-private', 'user-agent': 'google-genai-sdk/1.0',
};
const prompt = { contents: [{ role: 'user', parts: [{ text: 'Look up a value.' }] }] };
const thought = { text: 'Checking ✓', thought: true, thoughtSignature: 'c2ln' };
const call = { functionCall: { name: 'lookup', args: { value: 3 }, id: 'c1' }, thoughtSignature: 'c2lnMg==' };
const usageMetadata = { promptTokenCount: 3, thoughtsTokenCount: 2, candidatesTokenCount: 4, totalTokenCount: 9 };
const answer = {
  candidates: [{ content: { role: 'model', parts: [call] }, finishReason: 'STOP' }],
  modelVersion: id, usageMetadata,
};
const frames = [{ candidates: [{ content: { role: 'model', parts: [thought] } }] }, answer];
const asEvent = frame => `data: ${JSON.stringify(frame)}\n\n`;
const officialBody = ' { "native" : true, "response" : {"extra":1} }\n';
const officialStream = ': keepalive\r\n\r\ndata: {"response":{"native":true}}\r\n\r\n';

async function mock(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) body += chunk;
    const record = { method: req.method, url: req.url, headers: req.headers, body };
    requests.push(record);
    res.setHeader('content-type', 'application/json');
    await respond(record, res);
  });
  await listenLoopback(server, 0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

async function fixture(t, {
  catalogStatus = 200, officialStatus = 200, generate, stream, catalogCacheTtlMs, officialModels = native,
  data = [{ id, display_name: 'Demo', reasoning_levels: ['low', 'high', 'max'] }],
} = {}) {
  const official = await mock(t, ({ url }, res) => {
    res.setHeader('x-test-origin', 'official');
    res.statusCode = officialStatus;
    if (url === '/v1internal:fetchAvailableModels' && officialStatus === 200) return res.end(JSON.stringify(officialModels));
    if (url.includes(':streamGenerateContent')) {
      res.setHeader('content-type', 'text/event-stream');
      return res.end(officialStream);
    }
    res.end(officialBody);
  });
  const magpie = await mock(t, ({ url, method }, res) => {
    if (method === 'GET' && ['/v1/models', '/v1beta/models'].includes(url)) {
      res.statusCode = catalogStatus;
      return res.end(JSON.stringify(catalogStatus === 200 ? { data } : { error: 'offline' }));
    }
    if (url.includes(':streamGenerateContent')) {
      res.setHeader('content-type', 'text/event-stream');
      if (stream) return stream(res);
      return res.end(frames.map(asEvent).join(''));
    }
    if (url.endsWith(':countTokens')) return res.end('{"totalTokens":7}');
    if (generate) return generate(res);
    res.end(JSON.stringify(answer));
  });
  const bridge = createBridgeServer({ host: '127.0.0.1', port: 0, officialUrl: official.url, magpieUrl: magpie.url, catalogCacheTtlMs });
  await bridge.start();
  t.after(() => bridge.stop());
  const base = bridge.getAddress().url;
  const request = (path, body) => fetch(base + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...googleHeaders },
    body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  return { base, request, official: official.requests, magpie: magpie.requests, magpieUrl: magpie.url };
}

function assertClean(requests) {
  for (const { headers, url, method } of requests) {
    if (method === 'POST') assert.equal(headers['user-agent'], 'antigravity/magpie-agy-byom');
    assert.equal(headers['x-magpie-session'], undefined);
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
  assert.equal(picker.models[highKey].modelUrl, `gemini-api://${id}@high`);
  assert.notEqual(picker.models[highKey].model, native.models['gemini-pro'].model);
  assert.equal(official[0].headers.authorization, googleHeaders.authorization);
  assert.equal(magpie[0].url, '/v1/models');
  assertClean(magpie);
});

test('Magpie discovery failure leaves the native picker available', async t => {
  const { request, magpie } = await fixture(t, { catalogStatus: 500 });
  const response = await request('/v1internal:fetchAvailableModels', {});
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), native);
  assert.ok(magpie.length > 0);
  assertClean(magpie);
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
  assert.equal(magpie.filter(r => r.method === 'POST').length, 0);
});

async function assertUnavailable(response) {
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {
    error: { code: 400, status: 'INVALID_ARGUMENT', message: 'Unknown or unavailable Magpie model' },
  });
}

for (const catalogStatus of [200, 503]) {
  test(`unknown Magpie IDs stay local for all three actions with catalog status ${catalogStatus}`, async t => {
    const { request, magpie, official } = await fixture(t, { catalogStatus });
    const missing = 'magpie/removed';
    await assertUnavailable(await request('/v1internal:generateContent', { model: missing, request: prompt }));
    await assertUnavailable(await request('/v1internal:streamGenerateContent?alt=sse', {
      request: { model: `models/${missing}`, ...prompt },
    }));
    const count = { generateContentRequest: { model: `gemini-api://models/${missing}`, ...prompt } };
    await assertUnavailable(await request('/v1internal:countTokens', { request: count }));
    await assertUnavailable(await request('/v1internal:countTokens', count));
    assert.equal(official.length, 0);
    assert.ok(magpie.every(r => r.method === 'GET'));
  });
}

test('expired Magpie keys and placeholders cannot send a prompt to Google or a replacement model', async t => {
  const data = [{ id }];
  const { request, official, magpie } = await fixture(t, { data, catalogCacheTtlMs: 0 });
  const { models } = await (await request('/v1internal:fetchAvailableModels', {})).json();
  const key = `magpie/${id}`;
  const slot = models[key].model;
  data[0] = { id: 'replacement' };
  for (const action of ['generateContent', 'streamGenerateContent', 'countTokens']) {
    for (const model of [slot, key]) {
      await assertUnavailable(await request(`/v1internal:${action}`, { model, request: prompt }));
    }
  }
  assert.deepEqual(official.map(r => r.url), ['/v1internal:fetchAvailableModels']);
  assert.ok(magpie.every(r => r.method === 'GET'));
});

test('native prefix collisions and unassigned slots preserve the original Google request', async t => {
  const nativeSlot = 'MODEL_PLACEHOLDER_M334';
  const officialModels = { models: { [highKey]: { model: nativeSlot } } };
  const { request, official, magpie } = await fixture(t, { officialModels });
  await (await request('/v1internal:fetchAvailableModels', {})).json();
  for (const model of [highKey, `models/${highKey}`, nativeSlot, 'MODEL_PLACEHOLDER_M1650', 'gemini-new']) {
    const body = JSON.stringify({ model, sessionId: 'fixture', request: prompt }, null, 2);
    const response = await request('/v1internal:generateContent', body);
    assert.equal(await response.text(), officialBody);
    assert.equal(official.at(-1).body, body);
    assert.equal(official.at(-1).headers['user-agent'], googleHeaders['user-agent']);
  }
  assert.ok(magpie.every(r => r.method === 'GET'));
});

test('catalog key and placeholder both unwrap to the same isolated Magpie request', async t => {
  const { request, magpie, official } = await fixture(t);
  const { models } = await (await request('/v1internal:fetchAvailableModels', {})).json();
  for (const model of [models[highKey].model, highKey]) {
    const response = await request('/v1internal:generateContent?key=fixture-key&access_token=fixture-query', {
      project: 'fixture-project', model, request: prompt, requestId: 'fixture-request', userAgent: 'fixture-agent',
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { response: answer });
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
    const response = await request('/v1internal:streamGenerateContent?alt=sse', { model: highKey, request: prompt });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/event-stream/);
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      if (text.includes('\n\n')) firstRead.resolve();
    }
  } finally {
    firstRead.resolve();
  }
  assert.equal(text, frames.map(response => asEvent({ response })).join(''));
  assert.equal(magpie.at(-1).url, `/v1beta/models/${id}:high:streamGenerateContent?alt=sse`);
  assert.equal(official.length, 0);
  assertClean(magpie);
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

test('direct Gemini generation, SSE and token counting stay raw and omit Google credentials', async t => {
  const { request, magpie, official } = await fixture(t);
  for (const [effort, action, expected] of [
    ['high', 'streamGenerateContent?alt=sse', frames.map(asEvent).join('')],
    ['max', 'generateContent', answer],
    ['high', 'countTokens', { totalTokens: 7 }],
  ]) {
    const url = `/v1beta/models/${id}@${effort}:${action}`;
    const response = await request(`${url}${url.includes('?') ? '&' : '?'}key=fixture-key`, prompt);
    assert.equal(response.status, 200);
    if (typeof expected === 'string') assert.equal(await response.text(), expected);
    else assert.deepEqual(await response.json(), expected);
    const sent = magpie.at(-1);
    assert.equal(sent.url, `/v1beta/models/${id}:${effort}:${action}`);
    assert.deepEqual(JSON.parse(sent.body).contents, prompt.contents);
  }
  assert.equal(official.length, 0);
  assertClean(magpie);
});

test('internal token counting accepts nested model IDs and returns the raw token count', async t => {
  const { request, magpie, official } = await fixture(t);
  const body = { model: `models/${id}@high`, sessionId: 'private', ...prompt };
  const nested = { generateContentRequest: body };
  for (const data of [{ project: 'fixture-project', request: body }, { request: nested }, nested]) {
    const response = await request('/v1internal:countTokens', data);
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
  const options = { host: '127.0.0.1', port: 0 };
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
  const { request, base, magpieUrl, magpie, official } = await fixture(t);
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
  const { base, request, magpie, official } = await fixture(t);
  for (const url of ['/healthz', '/status']) {
    const response = await request(url);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^application\/json/);
    const body = await response.json();
    if (url === '/healthz') assert.deepEqual(body, { ok: true });
    else {
      assert.deepEqual(body, { ok: true, host: '127.0.0.1', port: Number(new URL(base).port), catalog: body.catalog });
      assert.equal(body.catalog.cachedModelCount, 0);
      assert.equal(body.catalog.routeCount, 0);
    }
    assert.doesNotMatch(JSON.stringify(body), /fixture-|authorization|cookie|api[-_]?key|access[-_]?token|secret/i);
  }
  assert.equal(official.length, 0);
  assert.equal(magpie.length, 0);
});
