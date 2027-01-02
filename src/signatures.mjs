import { createHash } from 'node:crypto';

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

function callKeys(call, sessionId, baseModelId) {
  if (!nonempty(sessionId) || !nonempty(baseModelId) || !nonempty(call.name)) return [];
  const fields = [sessionId, baseModelId, call.name, call.args ?? {}];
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

// In-memory only: signatures live for the host process that produced them.
export function createSignatureStore({ maxEntries = 2000 } = {}) {
  const entries = new Map();

  function remember(key, signature) {
    entries.delete(key);
    entries.set(key, signature);
    if (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  }

  return {
    rewrite(payload, sessionId, baseModelId) {
      return rewriteParts(payload, true, (call, signature) => {
        if (isStandIn(signature)) return signature;
        for (const key of callKeys(call, sessionId, baseModelId)) remember(key, signature);
        return SIGNATURE_STANDIN;
      });
    },
    restore(payload, sessionId, baseModelId) {
      return rewriteParts(payload, false, (call, signature) => {
        if (!isStandIn(signature)) return signature;
        return entries.get(callKeys(call, sessionId, baseModelId).at(-1));
      });
    },
    size() {
      return entries.size;
    },
  };
}
