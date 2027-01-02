import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { connect } from '../plugin/agent.js';
import { createBridgeServer, listenLoopback } from '../src/server.mjs';
import { SIGNATURE_STANDIN } from '../src/signatures.mjs';

const id = 'provider/demo';
const key = `magpie/${id}-high`;
const prompt = { contents: [{ role: 'user', parts: [{ text: 'Hello' }] }] };
const answer = { candidates: [{ content: { role: 'model', parts: [{ text: 'Hello!' }] }, finishReason: 'STOP' }] };
const call = { name: 'lookup', args: { value: 7 } };
const signed = { candidates: [{ content: { role: 'model', parts: [{ functionCall: call, thoughtSignature: 'c2ln' }] }, finishReason: 'STOP' }] };
const native = { models: { gemini: { model: 'MODEL_PLACEHOLDER_M334', quotaInfo: { remainingFraction: 0.36 } } }, defaultAgentModelId: 'gemini' };
const nativeJson = ' { "response" : {"native":true} }\n';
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
  if (!url.includes(':streamGenerateContent')) return res.end(JSON.stringify(signed));
  res.setHeader('content-type', 'text/event-stream; charset=utf-8');
  res.end(`data: ${JSON.stringify(answer)}\n\ndata: [DONE]\n\n`);
}

async function fixture(t, reply = magpieReply) {
  const homeDir = mkdtempSync(join(tmpdir(), 'magpie-server-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const dir = join(homeDir, '.config', 'magpie-agy-byom');
  const agentStateFile = join(dir, 'agent-state.json');
  mkdirSync(dir, { recursive: true });
  writeFileSync(agentStateFile, JSON.stringify(connect({ models: [{ id, name: 'Demo', efforts: ['low', 'high'] }] })));
  const magpie = await mock(t, reply);
  const google = [];
  const googleTransport = {
    request({ path, headers, bodyBuffer }) {
      google.push({ path, headers, body: bodyBuffer.toString() });
      const body = path === '/v1internal:fetchAvailableModels' ? JSON.stringify(native) : nativeJson;
      return { status: 200, headers: new Headers(validators), bodyStream: new Response(body).body };
    },
  };
  const bridge = createBridgeServer({ env: {}, port: 0, homeDir, magpieUrl: magpie.url, googleTransport, autoDownload: false });
  const { url: base } = await bridge.start();
  t.after(() => bridge.stop());
  const post = (action, body, signal = AbortSignal.timeout(5000)) => fetch(`${base}/v1internal:${action}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...auth }, signal,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { base, post, agentStateFile, google, magpie: magpie.requests };
}

test('/healthz and the picker merge selected models without calling Magpie, then revoke on disconnect', async t => {
  const { base, post, agentStateFile, google, magpie } = await fixture(t);
  assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true, service: 'magpie-agy-byom' });
  const response = await post('fetchAvailableModels', {});
  assert.equal(response.status, 200);
  for (const name of ['content-encoding', ...Object.keys(validators)]) assert.equal(response.headers.get(name), null, name);
  const picker = await response.json();
  assert.deepEqual(picker.models.gemini, native.models.gemini);
  assert.equal(picker.models[key].displayName, 'Demo (High)');
  assert.notEqual(picker.models[key].model, native.models.gemini.model);
  rmSync(agentStateFile);
  assert.equal((await post('generateContent', { model: key, request: prompt })).status, 400);
  assert.deepEqual(await (await post('fetchAvailableModels', {})).json(), native);
  assert.deepEqual(google.map(r => r.path), Array(2).fill('/v1internal:fetchAvailableModels'));
  assert.equal(magpie.length, 0);
});

test('Magpie streams SSE with effort, strips Google credentials and restores signatures in memory', async t => {
  const { post, magpie, google } = await fixture(t);
  const first = await post('generateContent?key=fixture-key', { project: 'private', model: key, sessionId: 'session', request: prompt });
  assert.equal(first.status, 200);
  const part = (await first.json()).response.candidates[0].content.parts[0];
  assert.equal(part.thoughtSignature, SIGNATURE_STANDIN);
  assert.equal(google.length, 0);
  const [sent] = magpie;
  assert.equal(sent.url, `/v1beta/models/${id}:high:generateContent`);
  assert.equal(sent.headers['user-agent'], 'antigravity/magpie-agy-byom');
  for (const name of Object.keys(auth)) assert.equal(sent.headers[name], undefined, name);
  assert.deepEqual(JSON.parse(sent.body), { ...prompt, generationConfig: { thinkingConfig: { thinkingLevel: 'high', includeThoughts: true } } });
  await post('generateContent', { model: key, sessionId: 'session', request: { contents: [{ role: 'model', parts: [{ functionCall: call, thoughtSignature: part.thoughtSignature }] }] } });
  assert.equal(JSON.parse(magpie.at(-1).body).contents[0].parts[0].thoughtSignature, 'c2ln');
  const stream = await post('streamGenerateContent', { model: key, request: prompt });
  assert.match(stream.headers.get('content-type'), /^text\/event-stream/);
  assert.equal(await stream.text(), `data: ${JSON.stringify({ response: answer })}\n\n`);
  assert.equal(magpie.at(-1).url, `/v1beta/models/${id}:high:streamGenerateContent?alt=sse`);
});

test('native Google requests bypass Magpie and client cancellation closes the upstream stream', async t => {
  const { post, google, magpie } = await fixture(t);
  const body = JSON.stringify({ model: 'gemini', project: 'private', request: prompt }, null, 2);
  const response = await post('generateContent', body);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), nativeJson);
  for (const [name, value] of Object.entries(validators)) assert.equal(response.headers.get(name), value);
  const sent = google.at(-1);
  assert.equal(sent.path, '/v1internal:generateContent');
  assert.equal(sent.body, body);
  assert.equal(sent.headers.authorization, auth.authorization);
  assert.equal(magpie.length, 0);
  const started = Promise.withResolvers();
  const streaming = await fixture(t, (_, res) => started.resolve(res));
  const pending = streaming.post('streamGenerateContent', { model: key, request: prompt });
  const upstream = await started.promise;
  const closed = once(upstream, 'close');
  upstream.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: {}\n\n');
  const live = await pending;
  assert.equal(live.status, 200);
  await live.body.cancel();
  await closed;
});
