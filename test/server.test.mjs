import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { connect } from '../plugin/agent.js';
import { createBridgeServer, listenLoopback } from '../src/server.mjs';

const id = 'provider/demo';
const key = `magpie/${id}-high`;
const prompt = { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] };
const answer = { candidates: [{ content: { role: 'model', parts: [{ text: 'Hello!' }] }, finishReason: 'STOP' }] };
const native = {
  models: { gemini: { model: 'MODEL_PLACEHOLDER_M334', quotaInfo: { remainingFraction: 0.36 } } },
  defaultAgentModelId: 'gemini',
};
const nativeJson = ' { "response" : {"native":true} }\n';
const nativeStream = ': ping\r\n\r\ndata: {"response":{"native":true}}\r\n\r\n';
const unavailable = { error: { code: 502, status: 'UNAVAILABLE', message: 'Upstream request failed' } };
const validators = { etag: '"v1"', 'content-md5': 'fixture', 'content-digest': 'fixture' };
const auth = { authorization: 'fixture-auth', cookie: 'sid=fixture', 'x-goog-api-key': 'fixture-key' };

async function mock(t, respond) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const record = { method: req.method, url: req.url, headers: req.headers, body: await text(req) };
    requests.push(record);
    res.setHeaders(new Headers({ 'content-type': 'application/json', ...validators }));
    respond(record, res);
  });
  await listenLoopback(server, 0, '127.0.0.1');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

function magpieReply({ url }, res) {
  if (url.includes(':streamGenerateContent')) {
    res.setHeader('content-type', 'text/event-stream; charset=utf-8');
    return res.end(`data: ${JSON.stringify(answer)}\n\ndata: [DONE]\n\n`);
  }
  res.end(JSON.stringify(answer));
}

async function fixture(t, { reply = magpieReply, gatewayPath = '', ...options } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), 'magpie-server-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const agentStateFile = join(homeDir, 'agent-state.json');
  const models = [{ id, name: 'Demo', efforts: ['low', 'high'] }];
  writeFileSync(agentStateFile, JSON.stringify(connect({ models })));
  const magpie = await mock(t, reply);
  const google = [];
  const googleTransport = {
    getStatus: () => ({ ready: true, downloading: false, platformTarget: 'linux-amd64', error: null }),
    request({ path, headers, bodyBuffer }) {
      google.push({ path, headers, body: bodyBuffer.toString() });
      const picker = path === '/v1internal:fetchAvailableModels';
      const bytes = picker ? gzipSync(JSON.stringify(native)) : path.includes(':streamGenerateContent') ? nativeStream : nativeJson;
      const fields = new Headers(validators);
      if (picker) fields.set('content-encoding', 'gzip');
      return { status: 200, headers: fields, bodyStream: new Response(bytes).body };
    },
  };
  const bridge = createBridgeServer({
    env: {}, port: 0, homeDir, agentStateFile, magpieUrl: magpie.url + gatewayPath,
    googleTransport, autoDownload: false, ...options,
  });
  const { url: base } = await bridge.start();
  t.after(() => bridge.stop());
  const post = (action, body, signal = AbortSignal.timeout(5000)) => fetch(`${base}/v1internal:${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth }, signal,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { post, base, agentStateFile, google, magpie: magpie.requests, gateway: magpie.url };
}

function assertRewritten(response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-encoding'), null);
  for (const name of Object.keys(validators)) assert.equal(response.headers.get(name), null, name);
}

test('picker merges selected models without querying Magpie and disconnect revokes old slots', async t => {
  const { post, agentStateFile, google, magpie } = await fixture(t);
  const response = await post('fetchAvailableModels', {});
  assertRewritten(response);
  const picker = await response.json();
  assert.deepEqual(picker.models.gemini, native.models.gemini);
  assert.equal(picker.defaultAgentModelId, 'gemini');
  assert.equal(picker.models[key].displayName, 'Demo (High)');
  assert.equal(picker.models[`magpie/${id}-low`].displayName, 'Demo (Low)');
  const slot = picker.models[key].model;
  assert.notEqual(slot, native.models.gemini.model);
  rmSync(agentStateFile);
  for (const model of [key, slot]) {
    const rejected = await post('generateContent', { model, request: prompt });
    assert.equal(rejected.status, 400);
    assert.equal((await rejected.json()).error.status, 'INVALID_ARGUMENT');
  }
  const original = await post('fetchAvailableModels', {});
  assert.equal(original.headers.get('content-encoding'), 'gzip');
  assert.deepEqual(await original.json(), native);
  assert.deepEqual(google.map(r => r.path), Array(2).fill('/v1internal:fetchAvailableModels'));
  assert.equal(magpie.length, 0);
});

test('Magpie receives the selected effort and Gemini body without Google credentials', async t => {
  const { post, magpie, google } = await fixture(t);
  const response = await post('generateContent?key=fixture-key', { project: 'private', model: key, request: prompt });
  assertRewritten(response);
  assert.deepEqual(await response.json(), { response: answer });
  assert.equal(google.length, 0);
  assert.equal(magpie.length, 1);
  const [sent] = magpie;
  assert.equal(sent.method, 'POST');
  assert.equal(sent.url, `/v1beta/models/${id}:high:generateContent`);
  assert.equal(sent.headers['user-agent'], 'antigravity/magpie-agy-byom');
  for (const name of Object.keys(auth)) assert.equal(sent.headers[name], undefined, name);
  assert.deepEqual(JSON.parse(sent.body), {
    ...prompt, generationConfig: { thinkingConfig: { thinkingLevel: 'high', includeThoughts: true } },
  });
});

test('Magpie streaming forces alt=sse and wraps Gemini frames', async t => {
  const { post, magpie } = await fixture(t);
  const response = await post('streamGenerateContent', { model: key, request: prompt });
  assertRewritten(response);
  assert.match(response.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(await response.text(), `data: ${JSON.stringify({ response: answer })}\n\n`);
  assert.equal(magpie[0].url, `/v1beta/models/${id}:high:streamGenerateContent?alt=sse`);
});

test('a successful non-SSE upstream response becomes a sanitized 502 before headers flush', async t => {
  const { post, magpie } = await fixture(t, { reply: (_, res) => res.end('{"error":{"message":"private"}}') });
  const response = await post('streamGenerateContent?alt=json', { model: key, request: prompt });
  assert.equal(response.status, 502);
  assert.match(response.headers.get('content-type'), /^application\/json/);
  assert.deepEqual(await response.json(), unavailable);
  assert.equal(magpie[0].url, `/v1beta/models/${id}:high:streamGenerateContent?alt=sse`);
});

test('native Google JSON and SSE retain request identity, response validators and exact bytes', async t => {
  const { post, google, magpie } = await fixture(t);
  const body = JSON.stringify({ model: 'gemini', project: 'private', request: prompt }, null, 2);
  for (const [action, expected] of [['generateContent', nativeJson], ['streamGenerateContent?alt=sse', nativeStream]]) {
    const response = await post(action, body);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), expected);
    for (const [name, value] of Object.entries(validators)) assert.equal(response.headers.get(name), value);
    const sent = google.at(-1);
    assert.equal(sent.path, `/v1internal:${action}`);
    assert.equal(sent.body, body);
    assert.equal(sent.headers.authorization, auth.authorization);
  }
  assert.equal(magpie.length, 0);
});

test('an unavailable helper returns 502 without contacting Google', async t => {
  const upstream = await mock(t, (_, res) => res.end('unexpected'));
  const { post } = await fixture(t, { googleTransport: null, officialUrl: upstream.url });
  const response = await post('loadCodeAssist', {});
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), unavailable);
  assert.equal(upstream.requests.length, 0);
});

test('status shows only the gateway origin and rejects cross-site access', async t => {
  const { base, gateway, google, magpie } = await fixture(t, { gatewayPath: '/private' });
  const status = await (await fetch(`${base}/status`)).json();
  assert.equal(status.agentState.connected, true);
  assert.equal(status.agentState.gatewayUrl, gateway);
  assert.doesNotMatch(JSON.stringify(status), /private/);
  const foreign = await fetch(`${base}/status`, { headers: { origin: 'https://example.test' } });
  assert.equal(foreign.status, 403);
  assert.equal(google.length + magpie.length, 0);
});

test('client cancellation closes Magpie before headers and during a silent stream', { timeout: 5000 }, async t => {
  for (const action of ['generateContent', 'streamGenerateContent']) {
    const started = Promise.withResolvers();
    const { post } = await fixture(t, { reply: (_, res) => started.resolve(res) });
    const controller = new AbortController();
    const pending = post(action, { model: key, request: prompt }, controller.signal);
    const upstream = await started.promise;
    const closed = once(upstream, 'close');
    if (action === 'generateContent') {
      controller.abort();
      await assert.rejects(pending, { name: 'AbortError' });
    } else {
      upstream.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: {}\n\n');
      const response = await pending;
      assert.equal(response.status, 200);
      await response.body.cancel();
    }
    await closed;
  }
});
