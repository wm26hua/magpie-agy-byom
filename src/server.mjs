import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { buffer as readBuffer, json as readJson } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { unzip } from 'node:zlib';
import { ModelCatalog } from './catalog.mjs';
import { isLoopback, loadConfig } from './config.mjs';
import { createGoogleTransport } from './google-transport.mjs';
import {
  buildMagpieGeneratePath, buildMagpieHeaders, buildOfficialHeaders, filterUpstreamResponseHeaders, formatGoogleError,
  pipeGeminiSseAsV1Internal, unwrapV1InternalRequest, wrapV1InternalResponse,
} from './protocol.mjs';
import { createSignatureStore } from './signatures.mjs';

const MODEL_ACTIONS = new Set(['generateContent', 'streamGenerateContent', 'countTokens']);
const EVENT_STREAM = /^text\/event-stream\s*(?:;|$)/i;
const MAX_ENVELOPE_BYTES = 64 * 1024 * 1024;
const decompress = promisify(unzip);

export async function listenLoopback(server, port, host) {
  if (!isLoopback(host)) throw new Error('The listening address must be a loopback address');
  server.listen(port, host);
  await once(server, 'listening');
}

function sendJson(res, status, data, headers) {
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function fail(res, code, message, status) {
  sendJson(res, code, formatGoogleError(code, message, status));
}

async function relay(upstream, res, signal, options) {
  const headers = filterUpstreamResponseHeaders(upstream.headers, options);
  res.writeHead(upstream.status, headers);
  if (!upstream.body) return res.end();
  if (EVENT_STREAM.test(headers['content-type'])) res.flushHeaders();
  await pipeline(Readable.fromWeb(upstream.body), res, { signal });
}

function pathEffort(route, body) {
  // Magpie treats a URL suffix as a fixed effort, overriding the Gemini body.
  const { thinkingLevel, thinkingBudget } = body.generationConfig?.thinkingConfig ?? {};
  if (thinkingBudget === 0) return '';
  if (thinkingLevel == null) return thinkingBudget == null ? route.effort : '';
  const level = typeof thinkingLevel === 'string' ? thinkingLevel.toLowerCase() : '';
  return /^(?:low|medium|high|xhigh|max|ultra)$/.test(level) ? level : '';
}

async function readRequestBody(req, res) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_ENVELOPE_BYTES) {
      req.resume();
      fail(res, 413, 'Request exceeds the size limit', 'RESOURCE_EXHAUSTED');
      return null;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function readEnvelope(bytes, res) {
  try {
    const json = JSON.parse(bytes);
    if (json && typeof json === 'object' && !Array.isArray(json)) return json;
  } catch {
    // JSON errors can contain snippets of the prompt. Return a fixed message instead.
  }
  fail(res, 400, 'Expected a JSON request object', 'INVALID_ARGUMENT');
  return null;
}

export function createBridgeServer(options = {}) {
  const env = options.env ?? process.env;
  const config = Object.freeze(loadConfig(options, env));
  const fetchImpl = options.fetchImpl ?? fetch;
  if (options.googleTransport != null && typeof options.googleTransport.request !== 'function') {
    throw new TypeError('Expected a Google transport with a request method.');
  }
  let catalog, signatures, googleTransport;

  async function sendPicker({ status, headers, body }, res) {
    // Keep the upstream bytes until we know we can actually change the picker.
    const bytes = await readBuffer(Readable.fromWeb(body));
    const original = () => res.writeHead(status, filterUpstreamResponseHeaders(headers, { preserveEncoding: true })).end(bytes);
    const encoding = headers.get('content-encoding')?.toLowerCase() ?? 'identity';
    if (!['identity', 'gzip', 'deflate'].includes(encoding)) return original();
    let doc;
    try {
      const json = encoding === 'identity' ? bytes : await decompress(bytes, { maxOutputLength: MAX_ENVELOPE_BYTES });
      doc = JSON.parse(json);
    } catch {
      return original();
    }
    const merged = await catalog.mergeAvailableModels(doc);
    // Preserve unmodified envelopes, including Google errors, byte for byte.
    if (Object.keys(merged?.models ?? {}).length === Object.keys(doc?.models ?? {}).length) return original();
    return sendJson(res, status, merged, filterUpstreamResponseHeaders(headers, { stripValidators: true }));
  }

  async function handle(req, res, { signal, catalog, signatures, googleTransport }) {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const method = req.method;
    if (method === 'GET' && path === '/healthz') return sendJson(res, 200, { ok: true, service: 'magpie-agy-byom' });

    if (!/^\/v1internal[:/]/.test(path)) {
      return fail(res, 404, 'Unknown endpoint', 'NOT_FOUND');
    }
    const bytes = method === 'GET' || method === 'HEAD' ? undefined : await readRequestBody(req, res);
    if (bytes === null) return;
    async function official() {
      const { status, headers, bodyStream } = await googleTransport.request({
        method, path: path + url.search, headers: buildOfficialHeaders(req.headers), bodyBuffer: bytes, signal,
      });
      const response = { status, headers, body: bodyStream };
      if (method === 'POST' && path === '/v1internal:fetchAvailableModels' && status === 200 && bodyStream) {
        return sendPicker(response, res);
      }
      return relay(response, res, signal, { preserveEncoding: true });
    }
    const action = path.slice('/v1internal:'.length);
    if (method !== 'POST' || !path.startsWith('/v1internal:') || !MODEL_ACTIONS.has(action)) return official();
    const json = readEnvelope(bytes, res);
    if (!json) return;
    const identifiers = [
      json.model, json.request?.model, json.request?.generateContentRequest?.model, json.generateContentRequest?.model,
    ].filter(id => id != null);
    const [identifier, ...nested] = identifiers;
    const route = catalog.resolveModel(identifier);
    const unavailable = () => fail(res, 400, 'Unknown or unavailable Magpie model', 'INVALID_ARGUMENT');
    if (!route) {
      if (identifiers.some(id => catalog.ownsIdentifier(id))) return unavailable();
      return official();
    }

    // A change to the agent state can update the allowlist and gateway together.
    const gateway = catalog.agentGatewayUrl ?? config.magpieUrl;
    const matches = id => {
      const current = catalog.resolveModel(id);
      return current?.magpieModelId === route.magpieModelId && current.effort === route.effort;
    };
    if (!matches(identifier) || nested.some(id => catalog.ownsIdentifier(id) && !matches(id))) return unavailable();

    let body;
    try {
      body = unwrapV1InternalRequest(json, action === 'countTokens' ? undefined : route);
    } catch {
      return fail(res, 400, 'Invalid Gemini request', 'INVALID_ARGUMENT');
    }
    const sessionId = json.sessionId || json.request?.sessionId || null;
    const baseModelId = route.magpieModelId;
    // Restore remembered signatures; unknown stand-ins from saved chats are removed.
    body = signatures.restore(body, sessionId, baseModelId);
    const target = buildMagpieGeneratePath(route.magpieModelId, pathEffort(route, body), action);
    // Rebuild the query so a Google key or access token cannot reach the gateway.
    const streaming = action === 'streamGenerateContent';
    const alt = streaming ? '?alt=sse' : '';
    const response = await fetchImpl(gateway + target + alt, {
      method, headers: buildMagpieHeaders(req.headers), body: JSON.stringify(body), signal, redirect: 'manual',
    });
    if (!response.ok || action === 'countTokens') return relay(response, res, signal);
    if (streaming && (!response.body || !EVENT_STREAM.test(response.headers.get('content-type')))) {
      await response.body?.cancel();
      return fail(res, 502, 'Upstream request failed', 'UNAVAILABLE');
    }
    if (!response.body) return relay(response, res, signal);
    const rewritePayload = payload => signatures.rewrite(payload, sessionId, baseModelId);
    const headers = filterUpstreamResponseHeaders(response.headers, { stripValidators: true });
    if (streaming) {
      res.writeHead(response.status, {
        ...headers,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders();
      return pipeGeminiSseAsV1Internal(response.body, res, { signal, rewritePayload });
    }
    const answer = await readJson(Readable.fromWeb(response.body));
    sendJson(res, response.status, answer?.error ? answer : wrapV1InternalResponse(rewritePayload(answer)), headers);
  }

  const server = createServer((req, res) => {
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) controller.abort();
    });
    handle(req, res, { signal: controller.signal, catalog, signatures, googleTransport }).catch(() => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      fail(res, 502, 'Upstream request failed', 'UNAVAILABLE');
    });
  });
  // Generation may be silent for an arbitrary interval. A disconnected client still cancels it.
  server.requestTimeout = 0;
  server.timeout = 0;

  function getAddress() {
    const address = server.address();
    if (!address) return null;
    const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    return { ...address, url: `http://${host}:${address.port}` };
  }

  async function start() {
    if (!server.listening) {
      await listenLoopback(server, config.port, config.host);
      catalog = new ModelCatalog({
        agentStatePath: config.agentStateFile, magpieUrl: config.magpieUrl, modelPrefix: config.modelPrefix,
      });
      signatures = createSignatureStore();
      googleTransport = options.googleTransport ?? createGoogleTransport({
        upstream: config.officialUrl, binDir: config.statePaths.binDir,
        binaryPathOverride: config.goHelperPath, autoDownload: !config.noDownload,
        fetchImpl, env, spawnImpl: options.spawnImpl,
      });
    }
    return getAddress();
  }

  function stop() {
    if (!server.listening) return Promise.resolve();
    return new Promise(resolve => { server.close(() => resolve()); server.closeAllConnections?.(); })
      .then(() => googleTransport?.close?.());
  }

  return { server, config, getAddress, start, stop };
}
