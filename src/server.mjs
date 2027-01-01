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
  pipeGeminiSseAsV1Internal, unwrapV1InternalRequest, wrapV1InternalResponse,
} from './protocol.mjs';
import { createSignatureStore } from './signatures.mjs';

const MODEL_ACTIONS = new Set(['generateContent', 'streamGenerateContent', 'countTokens']);
const EVENT_STREAM = /^text\/event-stream\s*(?:;|$)/i;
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

function isCrossSitePost({ method, headers }) {
  if (method !== 'POST') return false;
  const site = headers['sec-fetch-site'];
  const mode = headers['sec-fetch-mode'];
  if (site !== undefined && site !== 'none' && site !== 'same-origin') return true;
  if (site === 'same-origin' || headers.origin || !mode || mode === 'same-origin') return false;
  // Node's fetch sends `cors` even on server-to-server requests, without Site or Origin.
  return mode !== 'cors' || site !== undefined;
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
  if (options.googleTransport != null && typeof options.googleTransport.request !== 'function') {
    throw new TypeError('Expected a Google transport with a request method.');
  }
  let catalog, signatures, googleTransport;

  async function sendPicker({ status, headers, body }, res, catalog) {
    // Keep the upstream bytes until we know we can actually change the picker.
    const bytes = await readBuffer(Readable.fromWeb(body));
    const original = () => res.writeHead(status, filterUpstreamResponseHeaders(headers, { preserveEncoding: true })).end(bytes);
    const encoding = headers.get('content-encoding')?.toLowerCase() ?? 'identity';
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
    return sendJson(res, status, merged, filterUpstreamResponseHeaders(headers, { stripValidators: true }));
  }

  async function handle(req, res, { signal, catalog, signatures, googleTransport }) {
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
        return sendPicker(response, res, catalog);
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
    const port = loopbackPort(gateway);
    const matches = id => {
      const current = catalog.resolveModel(id);
      return current?.magpieModelId === route.magpieModelId && current.effort === route.effort;
    };
    if (port === address.port || port === officialPort || !matches(identifier) ||
        nested.some(id => catalog.ownsIdentifier(id) && !matches(id))) return unavailable();

    let body;
    try {
      body = unwrapV1InternalRequest(json, action === 'countTokens' ? undefined : route);
    } catch {
      return fail(res, 400, 'Invalid Gemini request', 'INVALID_ARGUMENT');
    }
    const scope = { sessionId: json.sessionId || json.request?.sessionId || null, baseModelId: route.magpieModelId };
    // A disabled store still removes stand-ins from previously saved chats.
    body = signatures.restoreInboundPayload(body, scope);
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
    const rewritePayload = payload => signatures.rewriteOutboundPayload(payload, scope);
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

  let inFlight = 0;
  let draining;
  const server = createServer((req, res) => {
    if (draining) return fail(res, 503, 'Service is shutting down', 'UNAVAILABLE');
    inFlight++;
    const controller = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) controller.abort();
      if (--inFlight === 0 && draining) server.closeIdleConnections();
    });
    handle(req, res, { signal: controller.signal, catalog, signatures, googleTransport }).catch(error => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      if (error.code === 'TIMEOUT') {
        return fail(res, 504, 'Upstream request timed out', 'DEADLINE_EXCEEDED');
      }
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
        magpieUrl: config.magpieUrl, modelPrefix: config.modelPrefix,
        agentStateFile: config.agentStateFile, slotsFile: config.slotsFile,
      });
      signatures = createSignatureStore({ filePath: config.signaturesFile, enabled: config.thoughtSignatureStore });
      googleTransport = options.googleTransport ?? createGoogleTransport({
        upstream: config.officialUrl, binDir: config.binDir,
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
      await googleTransport?.close?.();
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
  const helper = googleTransport.ready ? '已就绪' : googleTransport.downloading ? '下载中' : googleTransport.error ? '不可用' : '启动中';
  const modes = { agent: '已连接', disabled: '已停用', invalid: '配置无效', disconnected: '未连接' };
  const gateway = agentState.gatewayUrl ? new URL(agentState.gatewayUrl).host : '—';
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
  <dt>Google Go 转发器</dt><dd>${helper}</dd>
  <dt>缓存模型数</dt><dd>${catalog.cachedModelCount}</dd>
  <dt>模型路由数</dt><dd>${catalog.routeCount}</dd>
  <dt>已记录槽位数</dt><dd>${slotsCount}</dd>
  <dt>工具签名缓存条目</dt><dd>${signaturesCount}</dd>
</dl>
<p>此页仅供查看。更改共享模型或重新打开模型选择器后，刷新此页查看统计。</p>
</main></body></html>`);
}
