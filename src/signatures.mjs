import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';

// The signature and slot caches share the same private JSON storage rules. Callers
// distinguish missing files from unsafe or unreadable state when authorizing models.
export function privateFileStat(file) {
  if (!file) return;
  const dir = lstatSync(dirname(file), { throwIfNoEntry: false });
  const stat = lstatSync(file, { throwIfNoEntry: false });
  if ((dir && !dir.isDirectory()) || (stat && !stat.isFile())) throw new Error('Unsafe private file');
  return stat;
}

export function readPrivateJson(file, stat = privateFileStat(file)) {
  if (!stat) return;
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const current = fstatSync(fd);
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino) throw new Error('Private file changed');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}

export function savePrivateJson(file, data) {
  if (!file) return true;
  let temp;
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    privateFileStat(file);
    const path = `${file}.${randomUUID()}.tmp`;
    const fd = openSync(path, 'wx', 0o600);
    temp = path;
    try {
      writeFileSync(fd, JSON.stringify(data));
    } finally {
      closeSync(fd);
    }
    renameSync(temp, file);
    return true;
  } catch {
    if (temp) {
      try { rmSync(temp, { force: true }); } catch { /* best effort */ }
    }
    return false;
  }
}

export const SIGNATURE_STANDIN = 'magpie_thought_sig_standin';
// AGY can encode the literal marker as bytes or decode it as base64url and
// serialize the resulting bytes in standard, padded base64.
const standIns = new Set([
  SIGNATURE_STANDIN,
  Buffer.from(SIGNATURE_STANDIN).toString('base64url'),
  Buffer.from(SIGNATURE_STANDIN, 'base64url').toString('base64url'),
]);
const isStandIn = value => typeof value === 'string' && value.length <= 40 &&
  standIns.has(value.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''));
const nonempty = value => typeof value === 'string' && value.trim() !== '';

function fingerprint(fields) {
  const json = JSON.stringify(fields, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]]));
  });
  return createHash('sha256').update(json).digest('base64url');
}

function callKeys(call, scope) {
  const { sessionId, baseModelId, modelRef } = scope ?? {};
  // Resolved catalog IDs are literal. Only a wire reference can carry an
  // optional effort level that should be removed before matching history.
  const model = baseModelId ?? (nonempty(modelRef) && modelRef.replace(/^gemini-api:\/\//, '').replace(/^models\//, '')
    .replace(/[@:](none|low|medium|high|xhigh|max|ultra)$/i, ''));
  if (!nonempty(sessionId) || !nonempty(model) || !nonempty(call.name)) return [];
  const fields = [sessionId, model, call.name, call.args ?? {}];
  const withoutId = fingerprint(fields);
  if (call.id == null || call.id === '') return [withoutId];
  if (!nonempty(call.id)) return [];
  // The last key is the only one eligible for restoration. A different explicit
  // call ID must never borrow the otherwise identical call's signature.
  return [withoutId, fingerprint([...fields, call.id])];
}

function rewriteParts(payload, outbound, transform) {
  const turns = outbound ? payload?.candidates : payload?.contents;
  if (!Array.isArray(turns)) return payload;
  let copy;
  for (const [i, turn] of turns.entries()) {
    const parts = (outbound ? turn?.content : turn)?.parts;
    if (!Array.isArray(parts)) continue;
    for (const [j, part] of parts.entries()) {
      if (!part?.functionCall || !nonempty(part.thoughtSignature)) continue;
      const signature = transform(part.functionCall, part.thoughtSignature);
      if (signature === part.thoughtSignature) continue;
      copy ??= structuredClone(payload);
      const item = (outbound ? copy.candidates[i].content : copy.contents[i]).parts[j];
      if (signature) item.thoughtSignature = signature;
      else delete item.thoughtSignature;
    }
  }
  return copy ?? payload;
}

export function createSignatureStore({ filePath, maxEntries = 5000, ttlMs = 30 * 24 * 60 * 60 * 1000, enabled = true } = {}) {
  const entries = new Map();
  let dirty = false;
  if (enabled && filePath) {
    try {
      const saved = readPrivateJson(filePath);
      if (saved?.version === 1 && Array.isArray(saved.entries)) {
        const now = Date.now();
        for (const entry of saved.entries) {
          if (typeof entry?.key !== 'string' || !/^[\w-]{43}$/.test(entry.key) ||
              !Number.isSafeInteger(entry.at) || entry.at > now ||
              (entry.signature !== null && (!nonempty(entry.signature) || isStandIn(entry.signature)))) continue;
          if (entry.at <= now - ttlMs) {
            dirty = true;
            continue;
          }
          entries.set(entry.key, { signature: entry.signature, at: entry.at });
        }
      }
    } catch { /* Missing or unreadable cache. Start empty. */ }
  }

  function prune(now) {
    for (const [key, entry] of entries) {
      if (entry.at > now - ttlMs && entries.size <= maxEntries) break;
      entries.delete(key);
      dirty = true;
    }
  }

  function flush() {
    prune(Date.now());
    if (!dirty || !filePath) return;
    const rows = Array.from(entries, ([key, entry]) => ({ key, ...entry }));
    dirty = !savePrivateJson(filePath, { version: 1, entries: rows });
  }
  flush();

  return {
    rewriteOutboundPayload(payload, scope) {
      if (!enabled) return payload;
      const at = Date.now();
      const result = rewriteParts(payload, true, (call, signature) => {
        if (isStandIn(signature)) return signature;
        for (const key of callKeys(call, scope)) {
          const prior = entries.get(key);
          const conflict = prior && prior.at > at - ttlMs && prior.signature !== signature;
          // Persist ambiguous keys as tombstones until expiry. A later matching
          // call cannot disambiguate the older history, even after a restart.
          entries.delete(key);
          entries.set(key, { signature: conflict ? null : signature, at });
          dirty = true;
        }
        return SIGNATURE_STANDIN;
      });
      flush();
      return result;
    },
    restoreInboundPayload(payload, scope) {
      flush();
      return rewriteParts(payload, false, (call, signature) => {
        if (!isStandIn(signature)) return signature;
        const entry = entries.get(callKeys(call, scope).at(-1));
        if (entry && entry.at > Date.now() - ttlMs) return entry.signature;
      });
    },
    size() {
      flush();
      return entries.size;
    },
    flush,
    stopPersisting() {
      filePath = undefined;
    },
  };
}
