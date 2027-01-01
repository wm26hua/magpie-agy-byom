import { once } from 'node:events';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ModelCatalog } from './catalog.mjs';
import { isLoopback, loadConfig } from './config.mjs';
import {
  buildMagpieGeneratePath, buildMagpieHeaders, buildOfficialHeaders, formatGoogleError,
  parseDirectGeminiPath, pipeGeminiSseAsV1Internal, unwrapV1InternalRequest, wrapV1InternalResponse,
} from './protocol.mjs';

const MODEL_ACTIONS = new Set(['generateContent', 'streamGenerateContent', 'countTokens']);
const MAX_ENVELOPE_BYTES = 64 * 1024 * 1024;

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

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function fail(res, code, message, status) {
  sendJson(res, code, formatGoogleError(code, message, status));
}

async function relay(upstream, res, signal) {
  // fetch decodes compressed bodies. Never pair decoded bytes with the upstream encoding/length.
  const headers = buildOfficialHeaders(upstream.headers);
  delete headers['content-encoding'];
  const cookies = upstream.headers.getSetCookie();
  if (cookies.length) headers['set-cookie'] = cookies;
  res.writeHead(upstream.status, headers);
  if (!upstream.body) return res.end();
  await pipeline(Readable.fromWeb(upstream.body), res, { signal });
}

async function readEnvelope(req, res) {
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
  const bytes = Buffer.concat(chunks, size);
  try {
    const json = JSON.parse(bytes);
    if (json && typeof json === 'object' && !Array.isArray(json)) return { bytes, json };
  } catch {
    // JSON errors can contain snippets of the prompt. Return a fixed message instead.
  }
  fail(res, 400, 'Expected a JSON request object', 'INVALID_ARGUMENT');
  return null;
}

function directTarget(rawModel) {
  const suffix = /[@:](none|low|medium|high|xhigh|max|ultra)$/i.exec(rawModel);
  return suffix
    ? { magpieModelId: rawModel.slice(0, suffix.index), effort: suffix[1].toLowerCase() }
    : { magpieModelId: rawModel };
}

export function createBridgeServer(options = {}) {
  const config = Object.freeze(loadConfig(options));
  const gateway = new URL(config.magpieUrl);
  const officialServer = new URL(config.officialUrl);
  // Different loopback names can reach one socket. Separate the credential-bearing
  // destination by effective port, including implicit HTTP and HTTPS defaults.
  const upstreamPorts = [gateway, officialServer]
    .filter(url => isLoopback(url.hostname))
    .map(url => Number(url.port || (url.protocol === 'https:' ? 443 : 80)));
  if (new Set(upstreamPorts).size !== upstreamPorts.length) {
    throw new Error('Official and Magpie endpoints must use separate loopback ports');
  }
  if (upstreamPorts.includes(config.port)) throw new Error('The listening port must differ from upstream ports');
  const fetchImpl = options.fetchImpl ?? fetch;
  const catalog = new ModelCatalog({
    magpieUrl: config.magpieUrl,
    modelPrefix: config.modelPrefix,
    cacheTtlMs: config.catalogCacheTtlMs,
    timeoutMs: Math.min(5000, config.requestTimeoutMs),
    fetchImpl,
  });

  async function handle(req, res, signal) {
    const { host, origin } = req.headers;
    const address = getAddress();
    const authority = new URL(address.url).host;
    const authorities = [`127.0.0.1:${address.port}`, `localhost:${address.port}`, authority];
    if (!authorities.includes(host) || req.headersDistinct.host?.length !== 1 ||
        (req.headersDistinct.origin?.length ?? 0) > 1 || (origin !== undefined && origin !== `http://${host}`)) {
      return fail(res, 403, 'Local requests only', 'PERMISSION_DENIED');
    }
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const method = req.method;
    if (method === 'GET' && path === '/') return sendStatusPage(res, authority, gateway.host, catalog.getStats());
    if (method === 'GET' && path === '/healthz') return sendJson(res, 200, { ok: true });
    if (method === 'GET' && path === '/status') {
      return sendJson(res, 200, { ok: true, host: config.host, port: address.port, catalog: catalog.getStats() });
    }

    // Local bridge metadata must never reach either upstream.
    for (const name of Object.keys(req.headers)) {
      if (name.startsWith('x-bridge-')) delete req.headers[name];
    }
    const rawBody = method === 'GET' || method === 'HEAD' ? undefined : req;
    const upstream = (destination, headers, body) => fetchImpl(destination, {
      method, headers, body, signal, redirect: 'manual', duplex: 'half',
    });
    const official = (body = rawBody) => upstream(config.officialUrl + path + url.search, {
      ...buildOfficialHeaders(req.headers), 'accept-encoding': 'identity',
    }, body);
    // Build the query from scratch as a Google API key or access token can also arrive here.
    const alt = url.searchParams.get('alt') === 'sse' ? '?alt=sse' : '';
    const magpie = (target, body = rawBody) => upstream(config.magpieUrl + target + alt,
      buildMagpieHeaders(req.headers), body);

    const direct = parseDirectGeminiPath(path);
    if (direct && method === 'GET' && direct.rawModel === null) {
      return relay(await magpie(`/${direct.apiVersion}/models`), res, signal);
    }
    if (direct && method === 'POST' && direct.rawModel) {
      const route = await catalog.ensureAndResolve(direct.rawModel) ?? directTarget(direct.rawModel);
      let target;
      try {
        target = buildMagpieGeneratePath(route.magpieModelId, route.effort, direct.action);
      } catch {
        return fail(res, 400, 'Invalid Gemini model path', 'INVALID_ARGUMENT');
      }
      return relay(await magpie(target), res, signal);
    }

    if (!/^\/v1internal[:/]/.test(path)) return fail(res, 404, 'Unknown endpoint', 'NOT_FOUND');
    if (method === 'POST' && path === '/v1internal:fetchAvailableModels') {
      const response = await official();
      if (!response.ok || !response.body) return relay(response, res, signal);
      const doc = await response.json();
      const merged = await catalog.mergeAvailableModels(doc);
      return sendJson(res, response.status, merged);
    }

    const action = path.slice('/v1internal:'.length);
    if (method !== 'POST' || !path.startsWith('/v1internal:') || !MODEL_ACTIONS.has(action)) {
      return relay(await official(), res, signal);
    }
    const envelope = await readEnvelope(req, res);
    if (!envelope) return;
    const { json, bytes } = envelope;
    const nested = (json.request ?? json).generateContentRequest;
    const identifier = json.model ?? json.request?.model ?? nested?.model;
    const route = await catalog.ensureAndResolve(identifier);
    if (!route) {
      if (catalog.ownsIdentifier(identifier)) {
        return fail(res, 400, 'Unknown or unavailable Magpie model', 'INVALID_ARGUMENT');
      }
      return relay(await official(bytes), res, signal);
    }

    const target = buildMagpieGeneratePath(route.magpieModelId, route.effort, action);
    let body;
    try {
      body = action === 'countTokens'
        ? unwrapV1InternalRequest(nested ?? json)
        : unwrapV1InternalRequest(json, route);
    } catch {
      return fail(res, 400, 'Invalid Gemini request', 'INVALID_ARGUMENT');
    }
    const response = await magpie(target, JSON.stringify(body));
    if (!response.ok || !response.body || action === 'countTokens') return relay(response, res, signal);
    if (action === 'streamGenerateContent') {
      res.writeHead(response.status, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        'x-accel-buffering': 'no',
      });
      res.flushHeaders();
      return pipeGeminiSseAsV1Internal(response.body, res, { signal });
    }
    const answer = await response.json();
    sendJson(res, response.status, answer?.error ? answer : wrapV1InternalResponse(answer));
  }

  const server = createServer((req, res) => {
    const disconnect = new AbortController();
    res.once('close', () => { if (!res.writableFinished) disconnect.abort(); });
    const timeout = AbortSignal.timeout(config.requestTimeoutMs);
    const signal = AbortSignal.any([disconnect.signal, timeout]);
    handle(req, res, signal).catch(() => {
      if (res.destroyed || res.writableEnded) return;
      if (res.headersSent) return res.destroy();
      if (timeout.aborted) return fail(res, 504, 'Upstream request timed out', 'DEADLINE_EXCEEDED');
      fail(res, 502, 'Upstream request failed', 'UNAVAILABLE');
    });
  });

  function getAddress() {
    const address = server.address();
    if (!address) return null;
    const host = address.family === 'IPv6' ? `[${address.address}]` : address.address;
    return { ...address, url: `http://${host}:${address.port}` };
  }

  async function start() {
    if (!server.listening) {
      await listenLoopback(server, config.port, config.host);
      if (upstreamPorts.includes(server.address().port)) {
        await stop();
        throw new Error('The listening port must differ from upstream ports');
      }
    }
    return getAddress();
  }

  async function stop() {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }

  return { server, config, catalog, start, stop, getAddress };
}

// Only validated loopback authorities and numeric counters enter this document.
function sendStatusPage(res, bridge, gateway, { cachedModelCount, routeCount }) {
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
  <dt>缓存模型数</dt><dd>${cachedModelCount}</dd>
  <dt>模型路由数</dt><dd>${routeCount}</dd>
</dl>
<p>此页仅供查看。首次查询模型列表后，刷新页面即可查看缓存统计。</p>
</main></body></html>`);
}
