import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import test from 'node:test';
import { connect } from '../plugin/agent.js';
import { ModelCatalog } from '../src/catalog.mjs';
import {
  buildMagpieHeaders, buildOfficialHeaders, filterUpstreamResponseHeaders,
  pipeGeminiSseAsV1Internal, unwrapV1InternalRequest, wrapV1InternalResponse,
} from '../src/protocol.mjs';
import { createSignatureStore, savePrivateJson, SIGNATURE_STANDIN } from '../src/signatures.mjs';

function stateFiles(t) {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-protocol-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { agentStateFile: join(dir, 'agent-state.json'), slotsFile: join(dir, 'slots.json') };
}

const call = { functionCall: { id: 'c1', name: 'lookup', args: { value: 7 } }, thoughtSignature: 'c2ln' };

test('unwrap splits tool results into user turns and normalizes schema counts without mutating input', () => {
  const result = { functionResponse: { name: 'lookup', response: { minItems: '3' } } };
  const parameters = { properties: { values: { minItems: '2' } }, default: { minItems: '4' } };
  const request = {
    model: 'private', sessionId: 'private', contents: [{ role: 'model', parts: [call, result] }],
    tools: [{ functionDeclarations: [{ name: 'lookup', parameters }] }],
  };
  const original = structuredClone(request);
  const body = unwrapV1InternalRequest({ project: 'private', request: { generateContentRequest: request } });
  assert.deepEqual(body, {
    contents: [{ role: 'model', parts: [call] }, { role: 'user', parts: [result] }],
    tools: [{ functionDeclarations: [{
      name: 'lookup', parameters: { properties: { values: { minItems: 2 } }, default: { minItems: '4' } },
    }] }],
  });
  assert.deepEqual(request, original);
  const answer = { candidates: [{ finishReason: 'STOP' }], usageMetadata: { totalTokenCount: 5 } };
  assert.deepEqual(wrapV1InternalResponse(answer), { response: answer });
});

test('route effort supplies defaults while explicit includeThoughts, budgets and levels win', () => {
  const unwrap = thinkingConfig => unwrapV1InternalRequest({
    request: { generationConfig: { thinkingConfig } },
  }, { effort: 'high' }).generationConfig.thinkingConfig;
  assert.deepEqual(unwrap({}), { thinkingLevel: 'high', includeThoughts: true });
  assert.deepEqual(unwrap({ includeThoughts: false }), { thinkingLevel: 'high', includeThoughts: false });
  for (const options of [{ thinkingBudget: 0 }, { thinkingBudget: 512 }, { thinkingLevel: 'LOW' }]) {
    const config = { ...options, includeThoughts: false };
    assert.deepEqual(unwrap(config), config);
  }
});

test('SSE reassembles split UTF-8, wraps data, passes through errors and omits the terminator', async () => {
  const bytes = Buffer.from(': ping\r\n\r\ndata: {"text":"✓"}\r\n\r\ndata: {"error":{"code":429}}\n\ndata: [DONE]\n\n');
  const split = bytes.indexOf('✓') + 1;
  const source = Readable.from([bytes.subarray(0, split), bytes.subarray(split)]);
  const output = new PassThrough();
  const result = text(output);
  await pipeGeminiSseAsV1Internal(source, output, { rewritePayload: part => part });
  assert.equal(await result, 'data: {"response":{"text":"✓"}}\n\ndata: {"error":{"code":429}}\n\n');
});

test('only Google receives credentials and only raw relays retain response validators and encoding', () => {
  const auth = { authorization: 'fixture', cookie: 'session=fixture', 'x-goog-api-key': 'key' };
  const safe = { 'content-type': 'application/json', accept: 'text/event-stream' };
  const official = { ...safe, ...auth, 'accept-encoding': 'gzip, deflate' };
  const incoming = { ...official, connection: 'x-local', 'x-local': 'private', 'x-bridge-id': 'private' };
  assert.deepEqual(buildOfficialHeaders(incoming), official);
  assert.deepEqual(buildMagpieHeaders(incoming), { ...safe, 'user-agent': 'antigravity/magpie-agy-byom' });

  const raw = { etag: '"v1"', 'content-md5': 'md5', 'content-digest': 'digest', 'content-encoding': 'gzip' };
  const headers = { ...raw, 'content-length': '23', 'x-bridge-id': 'private', 'x-upstream': 'ok' };
  assert.deepEqual(filterUpstreamResponseHeaders(headers, { preserveEncoding: true }), { ...raw, 'x-upstream': 'ok' });
  assert.deepEqual(filterUpstreamResponseHeaders(headers, { stripValidators: true }), { 'x-upstream': 'ok' });
});

test('selected upstream limits, modalities and default efforts reach the native picker', async t => {
  const files = stateFiles(t);
  const modalities = { input: ['text', 'image', 'pdf', 'video'] };
  const models = [
    {
      id: 'explicit', context_length: 12000, outputTokenLimit: 9000,
      supportsImages: true, supportsPdf: true, supportsVideo: true,
      supported_reasoning_levels: [{ effort: 'high' }, { effort: 'low' }], default_reasoning_level: 'low',
    },
    { id: 'inferred', modalities, reasoning_levels: ['high', 'low'], default_reasoning_effort: 'low' },
    { id: 'text', modalities, supports_images: false, supports_pdf: false, supports_video: false },
  ];
  assert.ok(savePrivateJson(files.agentStateFile, connect({ models })));
  const catalog = new ModelCatalog(files);
  const picker = await catalog.mergeAvailableModels({ models: {}, groupedModels: {} });
  for (const id of ['explicit', 'inferred']) {
    const key = `magpie/${id}`;
    assert.equal(catalog.resolveModel(id).effort, 'low');
    assert.equal(picker.groupedModels[key].defaultThinkingSuffix, 'low');
    for (const effort of ['high', 'low']) {
      const row = picker.models[`${key}-${effort}`];
      assert.deepEqual([row.supportsImages, row.supportsPdf, row.supportsVideo], [true, true, true]);
      for (const mime of ['image/png', 'application/pdf', 'video/mp4', 'video/webm']) {
        assert.equal(row.supportedMimeTypes[mime], true, mime);
      }
    }
  }
  const explicit = picker.models['magpie/explicit-low'];
  assert.equal(explicit.maxTokens, 12000);
  assert.equal(explicit.maxOutputTokens, 9000);
  assert.deepEqual(picker.models['magpie/text'].supportedMimeTypes, { 'text/plain': true });
  const normalized = await catalog.getMagpieModels();
  assert.ok(savePrivateJson(files.agentStateFile, { enabled: true, models }));
  assert.deepEqual(await catalog.getMagpieModels(), normalized);
});

test('agent state authorizes routes immediately and revokes them on disable, corruption or removal', async t => {
  const { agentStateFile } = stateFiles(t);
  const catalog = new ModelCatalog({ agentStateFile });
  const state = connect({ models: [{ id: 'selected' }] });
  assert.deepEqual(await catalog.getMagpieModels(), []);
  assert.equal(catalog.getAgentStatus().gatewayUrl, null);
  for (const revoke of [
    () => writeFileSync(agentStateFile, JSON.stringify({ ...state, enabled: false })),
    () => writeFileSync(agentStateFile, 'invalid JSON'),
    () => rmSync(agentStateFile),
  ]) {
    assert.ok(savePrivateJson(agentStateFile, state));
    assert.equal(catalog.resolveModel('magpie/selected').magpieModelId, 'selected');
    revoke();
    assert.equal(catalog.resolveModel('magpie/selected'), null);
    assert.equal(catalog.getAgentStatus().connected, false);
    assert.deepEqual(await catalog.getMagpieModels(), []);
  }
});

test('persisted slots survive restarts and cannot silently select a replacement model', async t => {
  const files = stateFiles(t);
  const select = id => assert.ok(savePrivateJson(files.agentStateFile, connect({ models: [{ id }] })));
  // These two IDs hash to the same initial slot.
  select('collision-521');
  const initial = await new ModelCatalog(files).mergeAvailableModels({ models: {} });
  const slot = initial.models['magpie/collision-521'].model;
  assert.match(slot, /^MODEL_PLACEHOLDER_M\d+$/);
  assert.equal(new ModelCatalog(files).resolveModel(slot).magpieModelId, 'collision-521');
  select('collision-1630');
  const replacement = new ModelCatalog(files);
  const picker = await replacement.mergeAvailableModels({ models: {} });
  assert.notEqual(picker.models['magpie/collision-1630'].model, slot);
  assert.equal(replacement.resolveModel(slot), null);
  assert.equal(replacement.ownsIdentifier(slot), true);
});

test('tool signatures round trip only within the original session and model', () => {
  const store = createSignatureStore();
  const scope = { sessionId: 'session', baseModelId: 'demo' };
  const content = { role: 'model', parts: [call] };
  const outbound = store.rewriteOutboundPayload({ candidates: [{ content }] }, scope);
  const history = { contents: [outbound.candidates[0].content] };
  assert.equal(history.contents[0].parts[0].thoughtSignature, SIGNATURE_STANDIN);
  assert.deepEqual(store.restoreInboundPayload(history, scope), { contents: [content] });
  for (const other of [{ ...scope, sessionId: 'other' }, { ...scope, baseModelId: 'other' }]) {
    const restored = store.restoreInboundPayload(history, other);
    assert.deepEqual(restored.contents[0].parts[0], { functionCall: call.functionCall });
  }
});
