import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAGPIE_HEADERS = new Set(['content-type', 'accept', 'user-agent']);
const HOP_HEADERS = [
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade',
  'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'accept-encoding', 'expect',
];

export function buildMagpieHeaders(incomingHeaders = {}) {
  const headers = new Headers(incomingHeaders);
  return Object.fromEntries([...headers].filter(([name]) => MAGPIE_HEADERS.has(name)));
}

export function buildOfficialHeaders(incomingHeaders = {}) {
  const headers = new Headers(incomingHeaders);
  for (const name of (headers.get('connection') ?? '').split(',')) {
    if (name.trim()) headers.delete(name.trim());
  }
  for (const name of HOP_HEADERS) headers.delete(name);
  return Object.fromEntries(headers);
}

export function buildMagpieGeneratePath(magpieModelId, effort, action) {
  const segments = magpieModelId.replace(/^models\//, '').split('/');
  if (segments.some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f?#]/.test(part)) ||
      !/^[a-z][a-z0-9_]*$/i.test(action) || (effort && !/^[a-z]+$/i.test(effort))) {
    throw new TypeError('Invalid Gemini model, effort or action');
  }
  const id = segments.map(encodeURIComponent).join('/');
  const level = effort && effort !== 'none' ? `:${effort}` : '';
  return `/v1beta/models/${id}${level}:${action}`;
}

export function unwrapV1InternalRequest(envelope, { effort } = {}) {
  const body = structuredClone(Object.hasOwn(envelope, 'request') ? envelope.request : envelope);
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new TypeError('Invalid Gemini request');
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

function translateEvent(event) {
  const data = event.split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).replace(/^ /, ''))
    .join('\n').trim();
  if (!data || data === '[DONE]') return '';
  const part = JSON.parse(data);
  return `data: ${JSON.stringify(part?.error ? part : wrapV1InternalResponse(part))}\n\n`;
}

async function* translateEvents(chunks) {
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of chunks) {
    pending += decoder.decode(chunk, { stream: true });
    const events = pending.split(/\r?\n\r?\n/);
    pending = events.pop();
    for (const event of events) {
      const frame = translateEvent(event);
      if (frame) yield frame;
    }
  }
  const last = translateEvent(pending + decoder.decode());
  if (last) yield last;
}

export async function pipeGeminiSseAsV1Internal(readableStream, nodeRes, { signal } = {}) {
  const input = readableStream.getReader ? Readable.fromWeb(readableStream) : readableStream;
  try {
    // Pipeline propagates backpressure and cancels the upstream reader on disconnect.
    await pipeline(input, translateEvents, nodeRes, { signal });
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}
