import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { buffer as readBuffer, json as readJson } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { unzip } from 'node:zlib';
import { createCatalogManager } from './catalog.mjs';
import { isLoopback, loadConfig, loopbackPort } from './config.mjs';
import { createGoogleTransport } from './google-transport.mjs';
import {
  buildMagpieGeneratePath, buildMagpieHeaders, buildOfficialHeaders, filterUpstreamResponseHeaders, formatGoogleError,
  parseDirectGeminiPath, pipeGeminiSseAsV1Internal, unwrapV1InternalRequest, wrapV1InternalResponse,
} from './protocol.mjs';
import { createSignatureStore } from './signatures.mjs';

const MODEL_ACTIONS = new Set(['generateContent', 'streamGenerateContent', 'countTokens']);
const MAX_ENVELOPE_BYTES = 64 * 1024 * 1024;
const decompress = promisify(unzip);

// A system's ephemeral port range can overlap the Fetch standard's blocked ports.
// https://fetch.spec.whatwg.org/#port-blocking (unprivileged ports only)
const FETCH_BLOCKED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);

export async function listenLoopback(server, port, host) {
  if (!isLoopback(host)) throw new Error('The listening address must be a loopback address');
  for (let attempt = 0; attempt < 8; attempt++) {
    server.listen(port, host);
    await once(server, 'listening');
    if (port !== 0 || !FETCH_BLOCKED_PORTS.has(server.address().port)) return;
    await new Promise(resolve => server.close(resolve));
  }
  throw new Error('Unable to allocate an HTTP-compatible ephemeral port');
}

function sendJson(res, status, data, headers) {
  res.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function fail(res, code, message, status) {
  sendJson(res, code, formatGoogleError(code, message, status));
}

function responseHeaders({ headers, transport }) {
  return filterUpstreamResponseHeaders(headers, { preserveEncoding: transport === 'go' });
}

function responseBody(upstream, onChunk) {
  return Readable.fromWeb(upstream.body).on('data', onChunk);
}

async function relay(upstream, res, { signal, onChunk }) {
  res.writeHead(upstream.status, responseHeaders(upstream));
  if (!upstream.body) return res.end();
  await pipeline(responseBody(upstream, onChunk), res, { signal });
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

function isCrossSitePost({ method, headers }) {
  if (method !== 'POST') return false;
  const site = headers['sec-fetch-site'];
  const mode = headers['sec-fetch-mode'];
  if (site !== undefined && site !== 'none' && site !== 'same-origin') return true;
  if (site === 'same-origin' || headers.origin || !mode || mode === 'same-origin') return false;
  // Node's fetch sends `cors` even on server-to-server requests, without Site or Origin.
  return mode !== 'cors' || site !== undefined;
}

function directList(models, apiVersion) {
  if (apiVersion === 'v1') return { object: 'list', data: models.map(({ id }) => ({ id, object: 'model' })) };
  return { models: models.map(model => ({
    name: `models/${model.id}`, displayName: model.displayName,
    inputTokenLimit: model.contextWindow, outputTokenLimit: model.maxOutputTokens,
    supportedGenerationMethods: [...MODEL_ACTIONS],
  })) };
}

export function createBridgeServer(options = {}) {
  const env = options.env ?? process.env;
  const config = Object.freeze(loadConfig(options, env));
  // Different loopback names can reach one socket, including on implicit HTTP(S) ports.
  const officialPort = loopbackPort(config.officialUrl);
  const gatewayPort = loopbackPort(config.magpieUrl);
  if (gatewayPort === officialPort) throw new Error('Official and Magpie endpoints must use separate loopback ports');
  const upstreamPorts = [gatewayPort, officialPort];
  if (upstreamPorts.includes(config.port)) throw new Error('The listening port must differ from upstream ports');
  const fetchImpl = options.fetchImpl ?? fetch;
  let catalog, signatures, googleTransport;

  async function sendPicker(response, res, { catalog, onChunk }) {
    // Keep the upstream bytes until we know we can actually change the picker.
    // Only the Go transport delivers raw compressed bytes. Fetch has decoded them.
    const headers = responseHeaders(response);
    const bytes = await readBuffer(responseBody(response, onChunk));
    const original = () => res.writeHead(response.status, headers).end(bytes);
    const encoding = headers['content-encoding']?.toLowerCase() ?? 'identity';
    if (draining || !['identity', 'gzip', 'deflate'].includes(encoding)) return original();
    let doc;
    try {
      const json = encoding === 'identity' ? bytes : await decompress(bytes, { maxOutputLength: MAX_ENVELOPE_BYTES });
      doc = JSON.parse(json);
    } catch {
      return original();
    }
    const merged = await catalog.mergeAvailableModels(doc);
    // A draining host can no longer publish new slots. Preserve unmodified
    // envelopes, including Google errors, byte for byte.
    if (draining || Object.keys(merged?.models ?? {}).length === Object.keys(doc?.models ?? {}).length) return original();
    delete headers['content-encoding'];
    return sendJson(res, response.status, merged, headers);
  }

  async function handle(req, res, activity) {
    const { signal, onChunk, catalog, signatures, googleTransport } = activity;
    const { host, origin } = req.headers;
    const address = getAddress();
    const authority = new URL(address.url).host;
    const authorities = [`127.0.0.1:${address.port}`, `localhost:${address.port}`, authority];
    if (!authorities.includes(host) || req.headersDistinct.host?.length !== 1 ||
        (req.headersDistinct.origin?.length ?? 0) > 1 || (origin !== undefined && origin !== `http://${host}`) ||
        isCrossSitePost(req)) {
      return fail(res, 403, 'Local requests only', 'PERMISSION_DENIED');
    }
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const method = req.method;
    if (method === 'GET' && path === '/healthz') return sendJson(res, 200, { ok: true, service: 'magpie-agy-byom' });
    if (method === 'GET' && (path === '/' || path === '/status')) {
      const status = {
        ok: true, host: config.host, port: address.port, listening: server.listening, shellMode: config.shellMode,
        agentState: catalog.getAgentStatus(), slotsCount: catalog.slotsCount, signaturesCount: signatures.size(),
        catalog: catalog.getStats(), googleTransport: googleTransport.getStatus(),
      };
      return path === '/' ? sendStatusPage(res, authority, status) : sendJson(res, 200, status);
    }

    const direct = parseDirectGeminiPath(path);
    if (direct && method === 'GET' && !direct.rawModel) {
      // Build both response formats from the same authorized rows as the picker.
      const models = await catalog.getDirectModels();
      return sendJson(res, 200, directList(models, direct.apiVersion));
    }
    if (direct ? method !== 'POST' : !/^\/v1internal[:/]/.test(path)) {
      return fail(res, 404, 'Unknown endpoint', 'NOT_FOUND');
    }
    const bytes = direct || method === 'GET' || method === 'HEAD' ? undefined : await readRequestBody(req, res);
    if (bytes === null) return;
    async function official() {
      onChunk();
      const { status, headers, bodyStream, transport } = await googleTransport.request({
        method, path: path + url.search, headers: buildOfficialHeaders(req.headers, { preserveEncoding: true }),
        bodyBuffer: bytes, timeoutMs: config.requestTimeoutMs, signal,
      });
      onChunk();
      const response = { status, headers, body: bodyStream, transport };
      if (method === 'POST' && path === '/v1internal:fetchAvailableModels' && status === 200 && bodyStream) {
        return sendPicker(response, res, activity);
      }
      return relay(response, res, activity);
    }
    const action = direct?.action ?? path.slice('/v1internal:'.length);
    if (!direct && (method !== 'POST' || !path.startsWith('/v1internal:') || !MODEL_ACTIONS.has(action))) {
      return official();
    }
    const json = direct ? null : readEnvelope(bytes, res);
    if (!direct && !json) return;
    const identifiers = direct ? [direct.rawModel] : [
      json.model, json.request?.model, json.request?.generateContentRequest?.model, json.generateContentRequest?.model,
    ].filter(id => id != null);
    const [identifier, ...nested] = identifiers;
    const route = await catalog.ensureAndResolve(identifier);
    const unavailable = () => fail(res, 400, 'Unknown or unavailable Magpie model', 'INVALID_ARGUMENT');
    if (!route) {
      if (direct || identifiers.some(id => catalog.isOwnedModelIdentifier(id))) return unavailable();
      return official();
    }

    // Recheck after the asynchronous lookup. The agent can change the allowlist
    // and its gateway together, even while a standalone discovery is running.
    const gateway = catalog.agentGatewayUrl ?? config.magpieUrl;
    const port = loopbackPort(gateway);
    const matches = id => {
      const current = catalog.resolveModel(id);
      return current?.magpieModelId === route.magpieModelId && current.effort === route.effort;
    };
    if (port === address.port || port === officialPort || !matches(identifier) ||
        nested.some(id => catalog.isOwnedModelIdentifier(id) && !matches(id))) return unavailable();
    const target = buildMagpieGeneratePath(route.magpieModelId, route.effort, action, { literal: true });
    // Rebuild the query so a Google key or access token cannot reach the gateway.
    const alt = url.searchParams.get('alt') === 'sse' ? '?alt=sse' : '';
    async function magpie(body) {
      onChunk();
      const response = await fetchImpl(gateway + target + alt, {
        method, headers: buildMagpieHeaders(req.headers), body, signal, redirect: 'manual', duplex: 'half',
      });
      onChunk();
      return response;
    }
    if (direct) return relay(await magpie(req), res, activity);

    let body;
    try {
      body = unwrapV1InternalRequest(json, action === 'countTokens' ? undefined : route);
    } catch {
      return fail(res, 400, 'Invalid Gemini request', 'INVALID_ARGUMENT');
    }
    const scope = { sessionId: json.sessionId || json.request?.sessionId || null, baseModelId: route.magpieModelId };
    if (config.thoughtSignatureStore) body = signatures.restoreInboundPayload(body, scope);
    const response = await magpie(JSON.stringify(body));
    if (!response.ok || !response.body || action === 'countTokens') return relay(response, res, activity);
    const rewritePayload = payload => signatures.rewriteOutboundPayload(payload, scope);
    const headers = responseHeaders(response);
    if (action === 'streamGenerateContent') {
      res.writeHead(response.status, {
        ...headers,
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders();
      return pipeGeminiSseAsV1Internal(response.body, res, { signal, onChunk, rewritePayload });
    }
    const answer = await readJson(responseBody(response, onChunk));
    sendJson(res, response.status, answer?.error ? answer : wrapV1InternalResponse(rewritePayload(answer)), headers);
  }

  let inFlight = 0;
  let draining;
  const server = createServer((req, res) => {
    if (draining) return fail(res, 503, 'Service is shutting down', 'UNAVAILABLE');
    inFlight++;
    const controller = new AbortController();
    let timeout;
    function onChunk() {
      if (timeout) timeout.refresh();
      else if (!controller.signal.aborted) timeout = setTimeout(() => controller.abort(), config.requestTimeoutMs);
    }
    res.once('close', () => {
      clearTimeout(timeout);
      if (!res.writableFinished) controller.abort();
      if (--inFlight === 0 && draining) server.closeIdleConnections();
    });
    handle(req, res, { signal: controller.signal, onChunk, catalog, signatures, googleTransport }).catch(error => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      if (controller.signal.aborted || error.code === 'TIMEOUT') {
        return fail(res, 504, 'Upstream request timed out', 'DEADLINE_EXCEEDED');
      }
      fail(res, 502, 'Upstream request failed', 'UNAVAILABLE');
    });
  });

  function getAddress() {
    const address = server.address();
    if (!address) return null;
    const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    return { ...address, url: `http://${host}:${address.port}` };
  }

  // Coalesce concurrent starts or stops. An opposite operation waits for the
  // previous bind or drain, including the interval before server.listening.
  let pending;
  function transition(operation) {
    if (pending?.operation === operation) return pending.promise;
    const result = pending ? pending.promise.then(operation, operation) : operation();
    const promise = result.finally(() => {
      if (pending?.promise === promise) pending = null;
    });
    pending = { operation, promise };
    return promise;
  }

  async function start() {
    if (!server.listening) {
      await listenLoopback(server, config.port, config.host);
      if (upstreamPorts.includes(server.address().port)) {
        await stop();
        throw new Error('The listening port must differ from upstream ports');
      }
      if (pending?.operation === stop) return getAddress(); // Skip setup on early shutdown.
      // The previous host can change both caches until it releases the port.
      catalog = createCatalogManager({
        magpieUrl: config.magpieUrl, modelPrefix: config.modelPrefix, cacheTtlMs: config.catalogCacheTtlMs,
        timeoutMs: Math.min(5000, config.requestTimeoutMs), fetchImpl,
        agentStateFile: config.agentStateFile, slotsFile: config.slotsFile,
        allowGatewayFallback: options.allowGatewayFallback ?? true,
      });
      signatures = createSignatureStore({ filePath: config.signaturesFile, enabled: config.thoughtSignatureStore });
      googleTransport = createGoogleTransport({
        upstream: config.officialUrl, mode: config.googleTransport, binDir: config.binDir,
        binaryPathOverride: config.goHelperPath, autoDownload: config.autoDownload, fetchImpl, env,
        spawnImpl: options.spawnImpl,
      });
    }
    return getAddress();
  }

  function stop() {
    if (!server.listening) return Promise.resolve();
    catalog?.stopPersisting();
    signatures?.stopPersisting();
    const deadline = setTimeout(() => server.closeAllConnections(), config.drainTimeoutMs);
    draining = once(server, 'close').finally(async () => {
      clearTimeout(deadline);
      await googleTransport?.close();
    }).finally(() => { draining = null; });
    server.close(); // Stop accepting connections while active responses finish.
    return draining;
  }

  return {
    server, config, get catalog() { return catalog; }, getAddress,
    start: () => transition(start), stop: () => transition(stop),
  };
}

// Only loopback authorities, fixed labels and counters enter this document.
function sendStatusPage(res, bridge, { agentState, shellMode, catalog, slotsCount, signaturesCount, googleTransport }) {
  const transports = { go: 'Go 转发器', fetch: 'JavaScript fetch', 'fetch-fallback': 'JavaScript fetch（回退）' };
  const modes = { agent: '已连接', disabled: '已停用', invalid: '配置无效', disconnected: '未连接', gateway: '独立网关模式' };
  const gateway = new URL(agentState.gatewayUrl).host;
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(`<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>magpie-agy-byom 运行状态 · Magpie</title>
<style>
:root{color-scheme:light dark;font:100%/1.5 system-ui,sans-serif}
main{max-width:30rem;margin:10vh auto;padding:1rem}
h1{font-size:1.5rem;letter-spacing:-.03em}
small{color:light-dark(#087465,#80e2cc);font-weight:600}
dl{display:grid;grid-template-columns:auto 1fr;gap:.8rem 1rem;font-variant-numeric:tabular-nums}
dd{margin:0;text-align:right;overflow-wrap:anywhere}
</style></head><body><main>
<small>本机服务运行中</small>
<h1>magpie-agy-byom</h1>
<dl>
  <dt>本机服务地址</dt><dd><code>${bridge}</code></dd>
  <dt>Magpie 网关</dt><dd><code>${gateway}</code></dd>
  <dt>智能体连接状态</dt><dd>${modes[agentState.mode]}</dd>
  <dt>环境配置模式</dt><dd><code>${shellMode}</code></dd>
  <dt>Google 请求转发方式</dt><dd>${transports[googleTransport.activeTransport]}${googleTransport.downloading ? ' · 下载中' : ''}</dd>
  <dt>缓存模型数</dt><dd>${catalog.cachedModelCount}</dd>
  <dt>模型路由数</dt><dd>${catalog.routeCount}</dd>
  <dt>已记录槽位数</dt><dd>${slotsCount}</dd>
  <dt>工具签名缓存条目</dt><dd>${signaturesCount}</dd>
</dl>
<p>此页仅供查看。更改共享模型或重新打开模型选择器后，刷新此页查看统计。</p>
</main></body></html>`);
}
