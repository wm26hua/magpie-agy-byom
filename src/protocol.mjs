import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAGPIE_HEADERS = new Set(['content-type', 'accept']);
const GEMINI_FIELDS = new Set([
  'contents', 'systemInstruction', 'tools', 'toolConfig', 'safetySettings', 'generationConfig', 'cachedContent',
]);
const SCHEMA_COUNTS = ['minItems', 'maxItems', 'minLength', 'maxLength', 'minProperties', 'maxProperties'];
const HOP_HEADERS = [
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade',
  'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'expect',
];

function filteredHeaders(incoming) {
  const headers = new Headers(incoming);
  const connection = (headers.get('connection') ?? '').toLowerCase().split(',').map(name => name.trim());
  for (const name of [...headers.keys()]) {
    if (name.startsWith('x-bridge-') || HOP_HEADERS.includes(name) || connection.includes(name)) headers.delete(name);
  }
  return headers;
}

export function buildMagpieHeaders(incomingHeaders = {}) {
  const headers = filteredHeaders(incomingHeaders);
  // Magpie pairs Antigravity gateway usage with local sessions by agent and an empty session ID.
  const allowed = Object.fromEntries([...headers].filter(([name]) => MAGPIE_HEADERS.has(name)));
  return { ...allowed, 'user-agent': 'antigravity/magpie-agy-byom' };
}

export function buildOfficialHeaders(incomingHeaders = {}, { preserveEncoding = false } = {}) {
  const headers = filteredHeaders(incomingHeaders);
  if (!preserveEncoding) headers.delete('accept-encoding');
  return Object.fromEntries(headers);
}

export function filterUpstreamResponseHeaders(incomingHeaders = {}, { preserveEncoding = false } = {}) {
  const headers = filteredHeaders(incomingHeaders);
  headers.delete('accept-encoding');
  // Only a raw relay still carries the encoded bytes. Fetch decodes them for us.
  if (!preserveEncoding) headers.delete('content-encoding');
  const result = Object.fromEntries(headers);
  const cookies = headers.getSetCookie();
  if (cookies.length) result['set-cookie'] = cookies;
  return result;
}

export function buildMagpieGeneratePath(magpieModelId, effort, action, { literal = false } = {}) {
  const segments = (literal ? magpieModelId : magpieModelId.replace(/^models\//, '')).split('/');
  if (segments.some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f?#]/.test(part)) ||
      !/^[a-z][a-z0-9_]*$/i.test(action) || (effort && !/^[a-z]+$/i.test(effort))) {
    throw new TypeError('Invalid Gemini model, effort or action');
  }
  const id = segments.map(encodeURIComponent).join('/');
  const level = effort && effort !== 'none' ? `:${effort}` : '';
  return `/v1beta/models/${id}${level}:${action}`;
}

function normalizeSchema(schema) {
  if (!schema || typeof schema !== 'object') return;
  for (const key of SCHEMA_COUNTS) {
    const value = schema[key];
    if (typeof value === 'string' && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) {
      schema[key] = Number(value);
    }
  }
  // Only visit subschemas. Literal examples and defaults may use the same keys.
  for (const key of ['items', 'additionalProperties', 'not']) normalizeSchema(schema[key]);
  for (const key of ['properties', 'defs', '$defs', 'anyOf', 'oneOf', 'allOf', 'prefixItems']) {
    for (const child of Object.values(schema[key] ?? {})) normalizeSchema(child);
  }
}

function splitToolResponses(turn) {
  if (turn?.role !== 'model' || !Array.isArray(turn.parts) || !turn.parts.length) return [turn];
  const turns = [];
  let current;
  for (const part of turn.parts) {
    const role = part?.functionResponse != null ? 'user' : 'model';
    if (current?.role !== role) {
      current = { ...turn, role, parts: [] };
      turns.push(current);
    }
    current.parts.push(part);
  }
  return turns;
}

export function unwrapV1InternalRequest(envelope, { effort } = {}) {
  const outer = Object.hasOwn(envelope, 'request') ? envelope.request : envelope;
  const request = outer && Object.hasOwn(outer, 'generateContentRequest') ? outer.generateContentRequest : outer;
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new TypeError('Invalid Gemini request');
  const body = structuredClone(Object.fromEntries(Object.entries(request).filter(([key]) => GEMINI_FIELDS.has(key))));
  if (Array.isArray(body.contents)) body.contents = body.contents.flatMap(splitToolResponses);
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (!Array.isArray(tool?.functionDeclarations)) continue;
      for (const declaration of tool.functionDeclarations) {
        normalizeSchema(declaration?.parameters);
        normalizeSchema(declaration?.parametersJsonSchema);
      }
    }
  }
  const thinking = body.generationConfig?.thinkingConfig;
  // Explicit Gemini budgets (including zero) and levels take precedence over a route default.
  const level = thinking?.thinkingLevel || (thinking?.thinkingBudget == null ? effort : undefined);
  if ((level && level !== 'none') || thinking?.thinkingBudget) {
    body.generationConfig ??= {};
    const config = body.generationConfig.thinkingConfig ??= {};
    config.includeThoughts = true;
    if (level) config.thinkingLevel = level;
  }
  return body;
}

export function wrapV1InternalResponse(geminiJson) {
  return { response: geminiJson };
}

export function formatGoogleError(code, message, status = 'INTERNAL') {
  return { error: { code, status, message } };
}

export function parseDirectGeminiPath(pathname) {
  const match = /^\/(?:(v1beta|v1)\/)?models(?:\/(.*))?$/.exec(pathname);
  if (!match) return null;
  const apiVersion = match[1] ?? 'v1beta';
  if (!match[2]) return { apiVersion, rawModel: null, action: 'list' };
  let part;
  try {
    part = decodeURIComponent(match[2]);
  } catch {
    return null;
  }
  const colon = part.lastIndexOf(':');
  const action = part.slice(colon + 1);
  if (colon < 1 || !/^[a-z][a-z0-9_]*$/i.test(action)) return null;
  return { apiVersion, rawModel: part.slice(0, colon), action };
}

function translateEvent(event, rewritePayload) {
  const data = event.split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, ''))
    .join('\n').trim();
  if (!data || data === '[DONE]') return '';
  const part = JSON.parse(data);
  const payload = part?.error ? part : wrapV1InternalResponse(rewritePayload ? rewritePayload(part) : part);
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function* translateEvents(chunks, rewritePayload, onChunk) {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of chunks) {
    onChunk?.();
    pending += decoder.decode(chunk, { stream: true });
    const events = pending.split(/\r?\n\r?\n/);
    pending = events.pop();
    for (const event of events) {
      const frame = translateEvent(event, rewritePayload);
      if (frame) yield frame;
    }
  }
  const last = translateEvent(pending + decoder.decode(), rewritePayload);
  if (last) yield last;
}

export async function pipeGeminiSseAsV1Internal(readableStream, nodeRes, { signal, rewritePayload, onChunk } = {}) {
  const input = readableStream.getReader ? Readable.fromWeb(readableStream) : readableStream;
  try {
    // Pipeline propagates backpressure and cancels the upstream reader on disconnect.
    await pipeline(input, chunks => translateEvents(chunks, rewritePayload, onChunk), nodeRes, { signal });
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}
