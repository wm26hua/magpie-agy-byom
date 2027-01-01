import assert from 'node:assert/strict';
import {
  lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createCatalogManager, fetchMagpieModels, ModelCatalog } from '../src/catalog.mjs';
import { createSignatureStore, SIGNATURE_STANDIN } from '../src/signatures.mjs';
import { loadConfig, loadMagpiePluginOptions } from '../src/config.mjs';
import {
  buildMagpieGeneratePath, buildMagpieHeaders, buildOfficialHeaders, filterUpstreamResponseHeaders,
  parseDirectGeminiPath, pipeGeminiSseAsV1Internal, unwrapV1InternalRequest, wrapV1InternalResponse,
} from '../src/protocol.mjs';

const id = 'provider-1/auto/demo-2.0-chat';
const magpieUrl = 'http://127.0.0.1:3425'; // All catalog requests use a stubbed fetch.
const model = {
  id, display_name: 'Demo', context_window: 128000, max_output_tokens: 32000,
  modalities: { input: ['text', 'image'] },
  reasoning_levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
};

function stateFiles(t) {
  const dir = mkdtempSync(join(tmpdir(), 'magpie-protocol-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    agentStateFile: join(dir, 'agent-state.json'), slotsFile: join(dir, 'slots.json'),
    filePath: join(dir, 'signatures.json'),
  };
}

function catalogWith(fetchImpl) {
  return new ModelCatalog({ magpieUrl, fetchImpl });
}

test('config permits ephemeral loopback ports and limits credential-bearing official destinations', () => {
  const env = { MAGPIE_AGY_BYOM_HOST: 'localhost', MAGPIE_AGY_BYOM_PORT: '9999', MAGPIE_URL: `${magpieUrl}/` };
  const config = loadConfig({}, env);
  assert.equal(config.host, 'localhost');
  assert.equal(config.port, 9999);
  assert.equal(loadConfig({ port: 0 }, env).port, 0);
  assert.equal(config.magpieUrl, magpieUrl);
  for (const invalid of [
    { host: '0.0.0.0' }, { port: 65536 }, { magpieUrl: 'https://example.test' },
    { officialUrl: 'https://daily-cloudcode-pa.googleapis.com.example.test' },
    { officialUrl: 'http://daily-cloudcode-pa.googleapis.com' },
    { magpieUrl: 'http://127.0.0.1:3425/?key=fixture' },
  ]) assert.throws(() => loadConfig(invalid, {}));
});

test('plugin options are allowlisted and explicit configuration takes precedence', async () => {
  const calls = [];
  const plugin = await loadMagpiePluginOptions({
    execFileImpl(file, args, options, callback) {
      calls.push({ file, args, shell: options.shell });
      callback(null, JSON.stringify({
        gatewayPort: 4567, requestTimeoutMs: 5000, catalogCacheTtlMs: 300000, autoConfigureShellHook: false,
        host: '0.0.0.0', port: 8888, officialUrl: 'https://example.test', ignored: 'fixture',
      }));
    },
  });
  assert.equal(calls[0].file, 'magpie');
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['plugin', 'options', manifest.name]);
  assert.ok(!calls[0].shell);
  assert.deepEqual(plugin, {
    magpieUrl: 'http://127.0.0.1:4567', requestTimeoutMs: 5000, catalogCacheTtlMs: 300000, autoConfigureShellHook: false,
  });
  const applied = loadConfig({}, {}, plugin);
  assert.equal(applied.magpieUrl, plugin.magpieUrl);
  assert.equal(applied.requestTimeoutMs, plugin.requestTimeoutMs);
  assert.equal(applied.catalogCacheTtlMs, plugin.catalogCacheTtlMs);
  assert.equal(applied.autoConfigureShellHook, false);
  assert.equal(loadConfig({}, {}).autoConfigureShellHook, true);
  const env = { MAGPIE_URL: 'http://127.0.0.1:4568' };
  assert.equal(loadConfig({}, env, plugin).magpieUrl, env.MAGPIE_URL);
  const explicit = loadConfig({ magpieUrl, requestTimeoutMs: 8500, catalogCacheTtlMs: 1234 }, env, plugin);
  assert.equal(explicit.magpieUrl, magpieUrl);
  assert.equal(explicit.requestTimeoutMs, 8500);
  assert.equal(explicit.catalogCacheTtlMs, 1234);

  const root = fileURLToPath(new URL('..', import.meta.url)).slice(0, -1);
  const names = [];
  const local = await loadMagpiePluginOptions({
    execFileImpl(_file, args, _options, callback) {
      names.push(args.at(-1));
      callback(null, args.at(-1) === root ? '{"autoConfigureShellHook":false}' : '{}');
    },
  });
  assert.deepEqual(names, [manifest.name, root]);
  assert.deepEqual(local, { autoConfigureShellHook: false });
});

test('plugin option bounds are inclusive and invalid fields are ignored independently', async () => {
  const load = values => loadMagpiePluginOptions({
    execFileImpl: (_file, _args, _options, callback) => callback(null, JSON.stringify(values)),
  });
  assert.deepEqual(await load({ gatewayPort: 1024, requestTimeoutMs: 600000, catalogCacheTtlMs: 1000 }), {
    magpieUrl: 'http://127.0.0.1:1024', requestTimeoutMs: 600000, catalogCacheTtlMs: 1000,
  });
  assert.deepEqual(await load({ gatewayPort: 65535, requestTimeoutMs: 600001, catalogCacheTtlMs: 999 }), {
    magpieUrl: 'http://127.0.0.1:65535',
  });
  for (const values of [
    { gatewayPort: 1023, requestTimeoutMs: 4999, catalogCacheTtlMs: 300001 },
    { gatewayPort: 65536, requestTimeoutMs: 600001, catalogCacheTtlMs: 999 },
    { gatewayPort: 3425.1, requestTimeoutMs: 'invalid', catalogCacheTtlMs: null },
    { gatewayPort: 3426, autoConfigureShellHook: 'false' },
    { autoConfigureShellHook: 1 },
  ]) assert.deepEqual(await load(values), {});
});

test('missing Magpie CLI and malformed or unset options fall back to defaults', async () => {
  const missing = Object.assign(new Error('not installed'), { code: 'ENOENT' });
  for (const [error, stdout] of [[missing, ''], [null, ''], [null, 'not JSON'], [null, 'null']]) {
    const plugin = await loadMagpiePluginOptions({
      execFileImpl: (_file, _args, _options, callback) => callback(error, stdout),
    });
    assert.deepEqual(plugin, {});
    assert.deepEqual(loadConfig({}, {}, plugin), loadConfig({}, {}));
  }
});

test('Magpie identifies Antigravity without a session header, official requests retain client identity', () => {
  const safe = { 'content-type': 'application/json', accept: 'text/event-stream' };
  const gateway = { ...safe, 'user-agent': 'antigravity/magpie-agy-byom' };
  const client = {
    authorization: 'fixture-only', cookie: 'test=fixture', 'x-goog-api-key': 'fixture-only',
    'x-goog-user-project': 'test-project', 'x-client-data': 'test-client',
    'user-agent': 'google-genai-sdk/1.0', 'x-magpie-session': 'fixture-session', 'x-magpie-agent': 'other',
  };
  const incoming = {
    ...safe, ...client, host: 'example.test', connection: 'keep-alive',
    'content-length': '42', 'transfer-encoding': 'chunked',
  };
  assert.deepEqual(buildMagpieHeaders(incoming), gateway);
  assert.deepEqual(buildMagpieHeaders({ ...safe, Authorization: 'fixture-only', 'X-Goog-Other': 'test' }), gateway);
  assert.deepEqual(buildOfficialHeaders(incoming), { ...safe, ...client });
});

test('local and hop-by-hop fields are filtered both ways without losing response cookies', () => {
  const headers = new Headers({
    connection: 'Close, X-Transient', 'x-transient': 'private', 'X-Bridge-Local': 'hidden',
    'x-bridge-secret': 'hidden', 'content-type': 'application/json', 'content-length': '3',
    'content-encoding': 'gzip', 'x-upstream': 'ok',
  });
  const expected = { 'content-type': 'application/json', 'x-upstream': 'ok' };
  assert.deepEqual(buildOfficialHeaders(headers), { ...expected, 'content-encoding': 'gzip' });
  headers.append('set-cookie', 'a=one');
  headers.append('set-cookie', 'b=two');
  assert.deepEqual(filterUpstreamResponseHeaders(headers), { ...expected, 'set-cookie': ['a=one', 'b=two'] });
  assert.equal(headers.get('x-bridge-local'), 'hidden');
});

test('raw relays preserve caller and upstream encodings unless explicitly marked hop-by-hop', () => {
  const raw = { preserveEncoding: true };
  for (const [filter, field, value] of [
    [buildOfficialHeaders, 'accept-encoding', 'gzip, deflate'],
    [filterUpstreamResponseHeaders, 'content-encoding', 'gzip'],
  ]) {
    const headers = new Headers({ [field]: value, 'X-Bridge-Test': 'hidden', 'content-length': '27' });
    assert.deepEqual(filter(headers), {});
    assert.deepEqual(filter(headers, raw), { [field]: value });
    headers.set('connection', `Keep-Alive, ${field.toUpperCase()}`);
    assert.deepEqual(filter(headers, raw), {});
    assert.deepEqual(filter({}, raw), {});
  }
  assert.equal(buildMagpieHeaders({ 'accept-encoding': 'gzip' })['accept-encoding'], undefined);
});

test('Magpie paths keep nested IDs and add only active effort suffixes', () => {
  for (const [name, effort, action, expected] of [
    [id, 'high', 'generateContent', `${id}:high:generateContent`],
    [`models/${id}`, 'max', 'streamGenerateContent', `${id}:max:streamGenerateContent`],
    [`models/${id}`, 'none', 'countTokens', `${id}:countTokens`],
    [id, '', 'generateContent', `${id}:generateContent`],
  ]) {
    assert.equal(buildMagpieGeneratePath(name, effort, action), `/v1beta/models/${expected}`);
  }
});

test('direct Gemini paths split at the last colon across all three ingress forms', () => {
  for (const root of ['/v1beta/models', '/v1/models', '/models']) {
    for (const rawModel of [`${id}@high`, `${id}:max`, id]) {
      const parsed = parseDirectGeminiPath(`${root}/${rawModel}:streamGenerateContent`);
      assert.equal(parsed.rawModel, rawModel);
      assert.equal(parsed.action, 'streamGenerateContent');
    }
  }
  assert.deepEqual(parseDirectGeminiPath('/v1beta/models'), {
    apiVersion: 'v1beta', rawModel: null, action: 'list',
  });
  assert.equal(parseDirectGeminiPath('/v1internal:generateContent'), null);
});

test('unwrap keeps multi-turn thought and tool parts intact, without envelope metadata or mutation', () => {
  const request = {
    systemInstruction: { parts: [{ text: 'Use the lookup tool.' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Look up 7.' }] },
      { role: 'model', parts: [
        { text: 'Checking', thought: true, thoughtSignature: 'c2ln' },
        { functionCall: { id: 'c1', name: 'lookup', args: { value: 7 } }, thoughtSignature: 'c2lnMg==' },
      ] },
      { role: 'user', parts: [{ functionResponse: { id: 'c1', name: 'lookup', response: { result: 8 } } }] },
    ],
    tools: [{ functionDeclarations: [{ name: 'lookup', description: 'Look up a number.' }] }],
    toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
    safetySettings: [{ category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' }],
    generationConfig: { maxOutputTokens: 80, temperature: 0 },
  };
  const envelope = { model: id, project: 'fixture', requestId: 'test', userAgent: 'test', request };
  const original = structuredClone(envelope);
  const result = unwrapV1InternalRequest(envelope, { effort: 'high' });
  const { thinkingConfig, ...generationConfig } = result.generationConfig;
  assert.equal(thinkingConfig.includeThoughts, true);
  assert.equal(thinkingConfig.thinkingLevel.toLowerCase(), 'high');
  assert.deepEqual({ ...result, generationConfig }, request);
  result.contents[1].parts[1].functionCall.args.value = 9;
  assert.deepEqual(envelope, original);
});

test('unwrap accepts only Gemini fields from raw and wrapped requests', () => {
  const gemini = {
    contents: [], systemInstruction: { parts: [] }, tools: [], toolConfig: {}, safetySettings: [],
    generationConfig: { temperature: 0 }, cachedContent: 'cachedContents/example',
  };
  const request = {
    ...gemini, model: id, sessionId: 'private', labels: { app: 'fixture' }, project: 'test',
    userAgent: 'client', requestId: 'example', unknown: {},
  };
  const nested = { model: id, sessionId: 'outer', generateContentRequest: request };
  for (const input of [request, { request }, nested, { request: nested }]) {
    assert.deepEqual(unwrapV1InternalRequest(input), gemini);
  }
  assert.throws(() => unwrapV1InternalRequest({ request: { generateContentRequest: null } }), TypeError);
});

test('unwrap converts safe nonnegative schema counts recursively without changing literal data', () => {
  const parameters = {
    type: 'OBJECT', minProperties: '0', maxProperties: '8',
    properties: {
      values: { type: 'ARRAY', minItems: '1', maxItems: '2', items: {
        anyOf: [{ type: 'STRING', minLength: '3', maxLength: '4' }, { type: 'NUMBER', minimum: '5' }],
      } },
      invalid: { minItems: '-1', maxItems: '1.5', minLength: '', maxLength: '9007199254740992',
        minProperties: '3e2', maxProperties: 12 },
    },
    default: { minItems: '6' }, example: { minLength: '1' },
  };
  const request = { tools: [{ googleSearch: {} }, { functionDeclarations: [{ name: 'lookup', parameters }] }] };
  const before = structuredClone(request);
  const result = unwrapV1InternalRequest({ request });
  assert.deepEqual(result.tools[1].functionDeclarations[0].parameters, {
    ...parameters, minProperties: 0, maxProperties: 8,
    properties: {
      ...parameters.properties,
      values: { type: 'ARRAY', minItems: 1, maxItems: 2, items: {
        anyOf: [{ type: 'STRING', minLength: 3, maxLength: 4 }, { type: 'NUMBER', minimum: '5' }],
      } },
    },
  });
  assert.deepEqual(request, before);
});

test('JSON Schema declarations normalize only parameter constraints, never literals or tool output', () => {
  const schema = { type: 'string', minLength: '2', default: { minLength: '3' }, examples: [{ maxItems: '4' }] };
  const declaration = { name: 'lookup', parametersJsonSchema: structuredClone(schema), responseJsonSchema: schema };
  const payload = unwrapV1InternalRequest({ tools: [{ functionDeclarations: [declaration] }] });
  assert.deepEqual(payload.tools[0].functionDeclarations[0], {
    ...declaration, parametersJsonSchema: { ...schema, minLength: 2 },
  });
});

test('model turns split at each tool response run without moving thoughts, signatures or explicit budgets', () => {
  const thought = { text: 'Checking', thought: true, thoughtSignature: 'sig1' };
  const call = { functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'sig2' };
  const first = { functionResponse: { name: 'lookup', response: { result: 'a' } } };
  const second = { functionResponse: { name: 'lookup', response: { result: 'b' } } };
  const text = { text: 'Continue' };
  const contents = [
    { role: 'model', parts: [thought, call, first, second, text, first] },
    { role: 'user', parts: [text, second] },
    { role: 'model', parts: [second] },
  ];
  for (const thinkingBudget of [0, 512]) {
    const request = { contents, generationConfig: { thinkingConfig: { thinkingBudget } } };
    const before = structuredClone(request);
    const result = unwrapV1InternalRequest({ request }, { effort: 'high' });
    assert.deepEqual(result.contents, [
      { role: 'model', parts: [thought, call] }, { role: 'user', parts: [first, second] },
      { role: 'model', parts: [text] }, { role: 'user', parts: [first] },
      contents[1], { role: 'user', parts: [second] },
    ]);
    assert.equal(result.generationConfig.thinkingConfig.thinkingBudget, thinkingBudget);
    assert.equal(result.generationConfig.thinkingConfig.thinkingLevel, undefined);
    assert.deepEqual(request, before);
  }
});

test('raw Gemini config is preserved and Gemini JSON is wrapped once', () => {
  const raw = { contents: [], generationConfig: { thinkingConfig: { thinkingLevel: 'LOW', includeThoughts: true } } };
  assert.deepEqual(unwrapV1InternalRequest(raw, { effort: 'max' }), raw);
  const response = { candidates: [{ finishReason: 'STOP' }], usageMetadata: { thoughtsTokenCount: 3 } };
  assert.deepEqual(wrapV1InternalResponse(response), { response });
});

test('catalog preserves native entries and order, skips occupied slots and resolves every Magpie alias', async () => {
  const catalog = catalogWith(async () => Response.json({ data: [model] }));
  const native = {
    models: {
      'gemini-pro': { model: 'MODEL_PLACEHOLDER_M334', quotaInfo: { remainingFraction: 0.15, resetTime: 'later' } },
      'gemini-flash': { model: 'MODEL_PLACEHOLDER_M336', quotaInfo: { remainingFraction: 0 } },
    },
    defaultAgentModelId: 'gemini-pro',
    groupedModels: { gemini: { displayName: 'Gemini', defaultThinkingSuffix: 'pro' } },
    agentModelSorts: [
      { name: 'Other', groups: [{ modelIds: ['gemini-flash'] }] },
      { name: 'Recommended', groups: [{ modelIds: ['gemini-pro', 'gemini-flash'] }, { modelIds: ['gemini-pro'] }] },
    ],
    extra: { preserve: true },
  };
  const original = structuredClone(native);
  const result = await catalog.mergeAvailableModels(native);
  assert.deepEqual(native, original);
  assert.deepEqual(result.extra, native.extra);
  assert.equal(result.defaultAgentModelId, native.defaultAgentModelId);
  assert.deepEqual(Object.keys(result.models).slice(0, 2), Object.keys(native.models));
  for (const [key, spec] of Object.entries(native.models)) assert.deepEqual(result.models[key], spec);
  assert.deepEqual(result.groupedModels.gemini, native.groupedModels.gemini);
  assert.deepEqual(result.agentModelSorts[0], native.agentModelSorts[0]);
  assert.deepEqual(result.agentModelSorts[1].groups[1], native.agentModelSorts[1].groups[1]);
  const sorted = result.agentModelSorts[1].groups[0].modelIds;
  assert.deepEqual(sorted.slice(0, 2), Object.keys(native.models));
  assert.equal(sorted[2], `magpie/${id}-high`);
  assert.deepEqual([...sorted].sort(), Object.keys(result.models).sort());

  const levels = { low: 1, medium: 2, high: 3, xhigh: 4, max: 4, ultra: 4 };
  const group = result.groupedModels[`magpie/${id}`];
  assert.equal(group.defaultThinkingSuffix, 'high');
  assert.deepEqual(group.supportedThinkingLevels.map(row => row.thinkingSuffix).sort(), Object.keys(levels).sort());
  const slots = new Set(Object.values(native.models).map(row => row.model));
  assert.equal(Object.keys(result.models).length, slots.size + Object.keys(levels).length);
  assert.equal(catalog.slotsCount, Object.keys(levels).length);
  for (const [effort, level] of Object.entries(levels)) {
    const key = `magpie/${id}-${effort}`;
    const entry = result.models[key];
    assert.match(entry.model, /^MODEL_PLACEHOLDER_M\d+$/);
    assert.ok(!slots.has(entry.model), 'placeholder already allocated');
    slots.add(entry.model);
    assert.equal(entry.modelUrl, undefined);
    assert.equal(entry.thinkingLevel, level);
    assert.equal(entry.supportsImages, true);
    assert.equal(entry.maxTokens, model.context_window);
    assert.equal(entry.maxOutputTokens, model.max_output_tokens);
    assert.equal(entry.apiProvider, 'API_PROVIDER_OPENAI_RESPONSES_VERTEX');
    assert.equal(entry.modelProvider, 'MODEL_PROVIDER_GOOGLE');
    for (const alias of [key, entry.model, `gemini-api://${id}@${effort}`, `${id}@${effort}`, `${id}:${effort}`]) {
      const route = catalog.resolveModel(alias);
      assert.equal(route?.magpieModelId, id, alias);
      assert.equal(route.effort, effort, alias);
      assert.equal(route.catalogKey, key, alias);
    }
  }
  for (const alias of [id, `models/${id}`]) assert.equal(catalog.resolveModel(alias)?.effort, 'high');
  for (const alias of ['gemini-pro', 'MODEL_PLACEHOLDER_M334', 'unknown']) assert.equal(catalog.resolveModel(alias), null);
});

test('native model URLs take precedence over every equivalent raw Magpie ID', async () => {
  const catalog = catalogWith(async () => Response.json({ data: [{ id: 'native-x' }, { id: 'other' }] }));
  const official = { models: { native: { model: 'FOO', modelUrl: 'gemini-api://models/native-x' } } };
  const picker = await catalog.mergeAvailableModels(official);
  assert.deepEqual(picker.models.native, official.models.native);
  for (const alias of ['native', 'FOO', 'gemini-api://models/native-x', 'gemini-api://native-x', 'models/native-x', 'native-x']) {
    assert.equal(catalog.resolveModel(alias), null, alias);
    assert.equal(catalog.isOwnedModelIdentifier(alias), false, alias);
    assert.equal(await catalog.ensureAndResolve(alias), null, alias);
  }
  assert.equal(catalog.resolveModel('other').magpieModelId, 'other');
});

test('literal IDs outrank effort aliases, and direct discovery offers usable IDs even for native collisions', async () => {
  const ids = ['demo/chat', 'demo/chat:high', 'demo/chat@high', 'models/abc', 'abc', 'native'];
  const rows = ids.map(id => ({ id, efforts: id === 'demo/chat' ? ['low', 'high'] : [] }));
  for (const data of [rows, [...rows].reverse()]) {
    const catalog = catalogWith(async () => Response.json({ data }));
    const { models } = await catalog.mergeAvailableModels({ models: { native: { model: 'GOOGLE' } } });
    const advertised = await catalog.getDirectModels();
    assert.deepEqual(advertised.map(row => row.id), data.map(row => row.id === 'native' ? 'magpie/native' : row.id));
    for (const [i, row] of advertised.entries()) {
      const route = catalog.resolveModel(row.id);
      assert.equal(route.magpieModelId, data[i].id);
      assert.equal(models[route.catalogKey].modelUrl, undefined);
      assert.equal(catalog.resolveModel(models[route.catalogKey].model), route);
      const path = buildMagpieGeneratePath(route.magpieModelId, route.effort, 'generateContent', { literal: true });
      const expected = row.id === 'demo/chat' ? 'demo/chat:high' : data[i].id.replace(':', '%3A').replace('@', '%40');
      assert.equal(path, `/v1beta/models/${expected}:generateContent`);
    }
    assert.equal(catalog.resolveModel('demo/chat:low'), catalog.resolveModel('demo/chat@low'));
    assert.equal(catalog.resolveModel('native'), null);
  }
  const onlyColon = catalogWith(async () => Response.json({ data: [{ id: 'demo/chat:high' }] }));
  assert.equal(await onlyColon.ensureAndResolve('demo/chat@high'), null);
});

test('IDs resembling enum slots or picker keys cannot hijack other model routes', async () => {
  const ids = ['model-a', 'magpie/model-a', 'MODEL_PLACEHOLDER_M334'];
  const catalog = catalogWith(async () => Response.json({ data: ids.map(id => ({ id })) }));
  const { models } = await catalog.mergeAvailableModels({ models: {} });
  assert.equal(Object.keys(models).length, ids.length);
  for (const id of ids) {
    const route = catalog.resolveModel(id);
    assert.equal(route?.magpieModelId, id);
    const row = models[route.catalogKey];
    assert.equal(row.modelUrl, undefined);
    assert.ok(!ids.includes(row.model));
    for (const alias of [route.catalogKey, row.model, `gemini-api://${id}`]) {
      assert.equal(catalog.resolveModel(alias)?.magpieModelId, id, alias);
    }
  }
});

test('catalog skips the gap between enum ranges when M334–399 are occupied', async () => {
  const models = Object.fromEntries(Array.from({ length: 66 }, (_, i) => [`native-${i}`, { model: `MODEL_PLACEHOLDER_M${334 + i}` }]));
  models.other = { model: 'MODEL_PLACEHOLDER_M738' };
  const catalog = catalogWith(async () => Response.json({ data: [{ ...model, reasoning_levels: ['high'] }] }));
  const result = await catalog.mergeAvailableModels({ models });
  const slot = result.models[`magpie/${id}-high`].model;
  assert.match(slot, /^MODEL_PLACEHOLDER_M\d+$/);
  const number = Number(slot.slice('MODEL_PLACEHOLDER_M'.length));
  assert.ok(number >= 739 && number <= 1650);
});

test('refresh preserves existing placeholder assignments when the model list is reordered', async () => {
  let rows = [model, { id: 'other' }];
  const catalog = catalogWith(async () => Response.json({ data: rows }));
  assert.equal((await catalog.ensureAndResolve(id)).magpieModelId, id);
  assert.equal(catalog.resolveModel('MODEL_PLACEHOLDER_M334'), null);
  const original = await catalog.mergeAvailableModels({ models: {} });
  rows = [...rows].reverse();
  const refreshed = await catalog.mergeAvailableModels({ models: {} }, { forceRefresh: true });
  assert.deepEqual(refreshed.models, original.models);
  const slot = original.models[`magpie/${id}-high`].model;
  assert.equal(catalog.resolveModel(slot).magpieModelId, id);
});

test('ownership follows the configured prefix and prior slots, with native aliases taking precedence', async () => {
  let rows = [{ id }];
  const catalog = new ModelCatalog({ magpieUrl, modelPrefix: 'custom/', cacheTtlMs: 0, fetchImpl: async () => {
    if (!rows) throw new Error('offline');
    return Response.json({ data: rows });
  } });
  const key = `custom/${id}`;
  assert.equal(catalog.ownsIdentifier('gemini-api://models/custom/missing'), true);
  assert.equal(catalog.ownsIdentifier('magpie/missing'), true);
  assert.equal(catalog.ownsIdentifier('MODEL_PLACEHOLDER_M334'), false);
  const original = await catalog.mergeAvailableModels({ models: {} });
  const slot = original.models[key].model;
  rows = null;
  for (const alias of [key, slot]) {
    assert.equal(catalog.ownsIdentifier(alias), true);
    assert.equal(await catalog.ensureAndResolve(alias), null);
  }
  rows = [{ id: 'replacement' }];
  const updated = await catalog.mergeAvailableModels({ models: {} });
  assert.notEqual(updated.models['custom/replacement'].model, slot);
  assert.equal(catalog.resolveModel(slot), null);
  assert.equal(catalog.ownsIdentifier(slot), true);
  rows = [{ id }];
  const restored = await catalog.mergeAvailableModels({ models: {} });
  assert.equal(restored.models[key].model, slot);
  await catalog.mergeAvailableModels({ models: { google: { model: slot, modelUrl: `gemini-api://${key}` } } });
  for (const alias of [key, `models/${key}`, slot]) {
    assert.equal(catalog.ownsIdentifier(alias), false);
    assert.equal(await catalog.ensureAndResolve(alias), null);
  }
});

test('picker refresh follows Magpie renames while preserving auto and group route IDs', async () => {
  const data = [
    { id: 'auto/demo.2', magpie_label: 'Automatic', display_name: 'Display', name: 'Old' },
    { id: 'group/private/team.1', display_name: 'Team', name: 'Old' },
    { id: 'remote/group/name', name: 'Shared' },
    { id: 'plain' },
  ];
  const catalog = catalogWith(async () => Response.json({ data }));
  const native = { models: {} };
  const result = await catalog.mergeAvailableModels(native);
  assert.deepEqual(Object.values(result.models).map(row => row.displayName), ['Automatic', 'Team', 'Shared', 'plain']);
  for (const { id } of data) {
    assert.equal(result.models[`magpie/${id}`].modelUrl, undefined);
    assert.equal(catalog.resolveModel(id).magpieModelId, id);
  }
  data[0].magpie_label = 'Renamed';
  const updated = await catalog.mergeAvailableModels(native, { forceRefresh: true });
  assert.equal(updated.models['magpie/auto/demo.2'].displayName, 'Renamed');
  assert.equal(updated.models['magpie/auto/demo.2'].model, result.models['magpie/auto/demo.2'].model);
});

test('catalog supports alternate reasoning metadata and the Gemini discovery fallback', async () => {
  const [modelInfo] = await fetchMagpieModels(magpieUrl, {
    fetchImpl: async () => Response.json({ data: [{ id, supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }] }] }),
  });
  assert.deepEqual(modelInfo.efforts, ['high', 'max']);
  const calls = [];
  const [fallback] = await fetchMagpieModels(magpieUrl, {
    fetchImpl: async url => {
      calls.push(new URL(url).pathname);
      return calls.length === 1 ? new Response(null, { status: 404 }) : Response.json({ models: [{ name: `models/${id}`, displayName: 'Gemini fallback' }] });
    },
  });
  assert.deepEqual(calls, ['/v1/models', '/v1beta/models']);
  assert.equal(fallback.id, id);
  assert.equal(fallback.displayName, 'Gemini fallback');
});

test('an unreachable gateway leaves the official picker usable and unchanged', async () => {
  const catalog = catalogWith(async () => { throw new TypeError('offline'); });
  const native = { models: { native: { quotaInfo: { remainingFraction: 0.4 } } }, defaultAgentModelId: 'native' };
  const result = await catalog.mergeAvailableModels(native);
  assert.deepEqual(result, native);
  assert.notEqual(result, native);
  assert.equal(catalog.resolveModel('native'), null);
});

const scope = { sessionId: 'private-session', modelRef: 'provider/tool-model@high' };
const toolCall = { id: 'c1', name: 'lookup', args: { b: [{ y: 2, x: 1 }], a: 'sensitive argument' } };
const signed = (thoughtSignature, functionCall = toolCall) => ({ functionCall, thoughtSignature });
const responseWith = (...parts) => ({ candidates: [{ content: { role: 'model', parts } }] });
const historyWith = (...parts) => ({ contents: [{ role: 'model', parts }] });

function restored(store, call = toolCall, context = scope, signature = SIGNATURE_STANDIN) {
  const history = historyWith(signed(signature, call));
  const result = store.restoreInboundPayload(history, context);
  assert.equal(history.contents[0].parts[0].thoughtSignature, signature);
  return result.contents[0].parts[0];
}

test('tool signatures round trip across effort levels, argument key order and AGY base64 encodings', () => {
  const store = createSignatureStore();
  const thought = { thought: true, text: 'Checking', thoughtSignature: 'text-signature' };
  const unsigned = { functionCall: { name: 'other' } };
  const response = responseWith(thought, signed('tool-signature'), unsigned);
  const before = structuredClone(response);
  const rewritten = store.rewriteOutboundPayload(response, scope);
  assert.deepEqual(rewritten, responseWith(thought, signed(SIGNATURE_STANDIN), unsigned));
  assert.deepEqual(response, before);
  const call = { ...toolCall, args: { a: 'sensitive argument', b: [{ x: 1, y: 2 }] } };
  for (const marker of [SIGNATURE_STANDIN, Buffer.from(SIGNATURE_STANDIN).toString('base64'),
    Buffer.from(SIGNATURE_STANDIN, 'base64url').toString('base64'), SIGNATURE_STANDIN.replaceAll('_', '/')]) {
    const restoredCall = restored(store, call, { ...scope, modelRef: 'provider/tool-model:low' }, marker);
    assert.deepEqual(restoredCall, signed('tool-signature', call));
  }
  const { id: omitted, ...withoutId } = call;
  assert.deepEqual(restored(store, withoutId), signed('tool-signature', withoutId));
  const history = historyWith(thought, signed('original'), unsigned);
  assert.deepEqual(store.restoreInboundPayload(history, scope), history);
});

test('resolved literal IDs keep separate histories even when they resemble wire references', () => {
  const store = createSignatureStore();
  const sessionId = 'unique';
  const ids = ['demo/chat', 'demo/chat@high', 'demo/chat:high', 'models/demo/chat'];
  for (const baseModelId of ids) {
    store.rewriteOutboundPayload(responseWith(signed(`signature/${baseModelId}`)), { sessionId, baseModelId });
  }
  for (const baseModelId of ids) {
    assert.deepEqual(restored(store, toolCall, { sessionId, baseModelId }), signed(`signature/${baseModelId}`));
  }
  assert.deepEqual(restored(store, toolCall, { sessionId, modelRef: 'demo/chat:low' }), signed('signature/demo/chat'));
});

test('unscoped, missing and mismatched tool signatures never cross model, session, tool, args or call ID', () => {
  const store = createSignatureStore();
  const payload = responseWith(signed('private'));
  const missing = [{}, null, { modelRef: 'provider/tool-model' }, { ...scope, sessionId: ' ' }, { ...scope, modelRef: '' }];
  for (const context of missing) {
    assert.deepEqual(store.rewriteOutboundPayload(payload, context), responseWith(signed(SIGNATURE_STANDIN)));
  }
  assert.equal(store.size(), 0);
  store.rewriteOutboundPayload(payload, scope);
  for (const context of [...missing, { ...scope, modelRef: 'other@high' }, { ...scope, sessionId: 'other' }]) {
    assert.deepEqual(restored(store, toolCall, context), { functionCall: toolCall });
  }
  for (const changes of [{ name: 'search' }, { args: {} }, { id: 'unknown' }, { id: 1 }]) {
    const call = { ...toolCall, ...changes };
    assert.deepEqual(restored(store, call), { functionCall: call });
  }
  const disabled = createSignatureStore({ enabled: false });
  assert.deepEqual(disabled.rewriteOutboundPayload(payload, scope), payload);
  assert.equal(disabled.size(), 0);
  assert.deepEqual(restored(disabled), { functionCall: toolCall });
});

test('parallel calls use exact IDs and refuse ambiguous signatures, including after restart', t => {
  const { filePath } = stateFiles(t);
  const store = createSignatureStore({ filePath });
  const second = { ...toolCall, id: 'c2' };
  const withoutId = { name: toolCall.name, args: toolCall.args };
  store.rewriteOutboundPayload(responseWith(signed('first'), signed('second', second)), scope);
  assert.deepEqual(restored(store), signed('first'));
  assert.deepEqual(restored(store, second), signed('second', second));
  assert.deepEqual(restored(store, withoutId), { functionCall: withoutId });
  store.rewriteOutboundPayload(responseWith(signed('conflicting')), scope);
  const reopened = createSignatureStore({ filePath });
  reopened.rewriteOutboundPayload(responseWith(signed('first')), scope);
  assert.deepEqual(restored(reopened), { functionCall: toolCall });
  assert.deepEqual(restored(reopened, withoutId), { functionCall: withoutId });
  assert.deepEqual(restored(reopened, second), signed('second', second));
});

test('private signature cache persists hashed keys, expires old data and respects the size limit', t => {
  const { filePath } = stateFiles(t);
  const store = createSignatureStore({ filePath, maxEntries: 1 });
  store.rewriteOutboundPayload(responseWith(signed('old')), scope);
  const other = { ...toolCall, id: 'c2' };
  store.rewriteOutboundPayload(responseWith(signed('new', other)), scope);
  store.flush();
  assert.equal(store.size(), 1);
  if (process.platform !== 'win32') assert.equal(lstatSync(filePath).mode & 0o777, 0o600);
  const json = readFileSync(filePath, 'utf8');
  assert.doesNotMatch(json, /private-session|sensitive argument|tool-model|lookup/);
  const reopened = createSignatureStore({ filePath });
  assert.deepEqual(restored(reopened, other), signed('new', other));
  assert.deepEqual(restored(reopened), { functionCall: toolCall });
  const expired = createSignatureStore({ filePath, ttlMs: 0 });
  assert.equal(expired.size(), 0);
  assert.deepEqual(restored(expired, other), { functionCall: other });
  assert.equal(createSignatureStore({ filePath }).size(), 0);
});

test('an expired signature after a fresh entry is discarded when reading a reordered cache', t => {
  const { filePath } = stateFiles(t);
  const store = createSignatureStore({ filePath });
  store.rewriteOutboundPayload(responseWith(signed('private')), scope);
  const saved = JSON.parse(readFileSync(filePath, 'utf8'));
  saved.entries.at(-1).at = 1;
  writeFileSync(filePath, JSON.stringify(saved));
  const reopened = createSignatureStore({ filePath });
  assert.equal(reopened.size(), 1);
  assert.deepEqual(restored(reopened), { functionCall: toolCall });
});

test('symlinks and special files are never read or replaced by private state caches', { skip: process.platform === 'win32' }, async t => {
  const { filePath, slotsFile, agentStateFile } = stateFiles(t);
  const target = `${filePath}.original`;
  createSignatureStore({ filePath: target }).rewriteOutboundPayload(responseWith(signed('private')), scope);
  const before = readFileSync(target, 'utf8');
  symlinkSync(target, filePath);
  const store = createSignatureStore({ filePath });
  assert.equal(store.size(), 0);
  store.rewriteOutboundPayload(responseWith(signed('different')), scope);
  store.flush();
  assert.ok(lstatSync(filePath).isSymbolicLink());
  symlinkSync(target, slotsFile);
  const catalog = createCatalogManager({ slotsFile, magpieUrl, fetchImpl: async () => Response.json({ data: [model] }) });
  await catalog.mergeAvailableModels({ models: {} });
  assert.ok(lstatSync(slotsFile).isSymbolicLink());
  assert.equal(readFileSync(target, 'utf8'), before);
  symlinkSync(target, agentStateFile);
  const unauthorized = createCatalogManager({ agentStateFile, magpieUrl, fetchImpl: async () => Response.json({ data: [model] }) });
  assert.deepEqual(await unauthorized.getMagpieModels(), []);
  const directory = join(filePath, '..');
  const memory = createSignatureStore({ filePath: directory });
  memory.rewriteOutboundPayload(responseWith(signed('private')), scope);
  assert.ok(lstatSync(directory).isDirectory());
  assert.deepEqual(restored(memory), signed('private'));
});

test('streaming rewrites each Gemini payload before wrapping and counts even partial chunks as activity', async () => {
  const store = createSignatureStore();
  const chunks = ['data: ', `${JSON.stringify(responseWith(signed('tool')))}\n\n`, 'data: [DONE]\n\n'].map(s => Buffer.from(s));
  const output = new PassThrough();
  let text = '';
  let count = 0;
  output.on('data', chunk => { text += chunk; });
  await pipeGeminiSseAsV1Internal(Readable.from(chunks), output, {
    onChunk() { count++; }, rewritePayload: part => store.rewriteOutboundPayload(part, scope),
  });
  assert.equal(count, chunks.length);
  assert.equal(text, `data: ${JSON.stringify({ response: responseWith(signed(SIGNATURE_STANDIN)) })}\n\n`);
  assert.deepEqual(restored(store), signed('tool'));
});

test('agent state is the only allowlist, changes immediately, and clears all routes on disconnect', async t => {
  const { agentStateFile, slotsFile } = stateFiles(t);
  let calls = 0;
  const catalog = createCatalogManager({
    magpieUrl, agentStateFile, slotsFile, allowGatewayFallback: false,
    fetchImpl: async () => { calls++; return Response.json({ data: [{ id: 'hidden' }] }); },
  });
  const native = { models: { google: { model: 'MODEL_PLACEHOLDER_M334' } } };
  assert.deepEqual(await catalog.mergeAvailableModels(native), native);
  assert.equal(catalog.getAgentStatus().connected, false);
  const gatewayUrl = 'http://localhost:4567';
  const state = {
    enabled: true, gatewayUrl, models: [
      { id: 'selected', name: 'Selected', context: 16384, output: 65536, images: true, efforts: ['high', 'low'] },
      { id: 'tiny', context: 15999 }, { name: 'missing-id' },
    ],
  };
  writeFileSync(agentStateFile, JSON.stringify(state));
  const picker = await catalog.mergeAvailableModels(native);
  assert.deepEqual(catalog.getAgentStatus(), {
    exists: true, enabled: true, connected: true, mode: 'agent', modelCount: 1, gatewayUrl,
  });
  assert.equal(catalog.slotsCount, 2);
  assert.equal(catalog.agentGatewayUrl, gatewayUrl);
  assert.deepEqual(Object.keys(picker.models), ['google', 'magpie/selected-high', 'magpie/selected-low']);
  const row = picker.models['magpie/selected-high'];
  assert.equal(row.supportsImages, true);
  assert.equal(row.displayName, 'Selected (High)');
  assert.equal(row.maxTokens, 16384);
  assert.equal(row.maxOutputTokens, 8192);
  assert.equal((await catalog.ensureAndResolve(row.model)).magpieModelId, 'selected');
  assert.equal(await catalog.ensureAndResolve('hidden'), null);
  assert.equal(await catalog.ensureAndResolve('tiny'), null);

  // A same-length change must be visible without waiting for the gateway TTL.
  state.models[0].id = 'replaced';
  writeFileSync(agentStateFile, JSON.stringify(state));
  utimesSync(agentStateFile, 1, 1);
  assert.equal(await catalog.ensureAndResolve('gemini-api://selected@high'), null);
  assert.equal(catalog.resolveModel(row.model), null);
  assert.equal(catalog.ownsIdentifier(row.model), true);
  assert.equal(catalog.resolveModel('replaced').magpieModelId, 'replaced');
  writeFileSync(agentStateFile, '{"enabled":true,"models":[]}');
  assert.equal(catalog.getAgentStatus().connected, true);
  assert.deepEqual(await catalog.getMagpieModels(), []);
  rmSync(agentStateFile);
  assert.deepEqual(catalog.getAgentStatus(), {
    exists: false, enabled: false, connected: false, mode: 'disconnected', modelCount: 0, gatewayUrl: magpieUrl,
  });
  assert.equal(catalog.slotsCount, 4);
  assert.equal(catalog.agentGatewayUrl, null);
  assert.deepEqual(await catalog.mergeAvailableModels(native), native);
  assert.equal(calls, 0);
});

test('only missing agent state allows standalone gateway discovery, including during a pending refresh', async t => {
  const { agentStateFile } = stateFiles(t);
  let resolveFetch;
  let calls = 0;
  const catalog = createCatalogManager({
    magpieUrl, agentStateFile, allowGatewayFallback: true,
    fetchImpl: async () => { calls++; return new Promise(resolve => { resolveFetch = resolve; }); },
  });
  const pending = catalog.ensureAndResolve('gemini-api://hidden');
  writeFileSync(agentStateFile, JSON.stringify({ enabled: true, models: [{ id: 'allowed' }] }));
  resolveFetch(Response.json({ data: [{ id: 'hidden' }] }));
  assert.equal(await pending, null);
  assert.equal(catalog.resolveModel('allowed').magpieModelId, 'allowed');
  for (const state of [
    { enabled: false, models: [{ id: 'allowed' }] }, { enabled: true }, null,
    { enabled: true, gatewayUrl: 'http://example.test:3425', models: [{ id: 'allowed' }] },
  ]) {
    writeFileSync(agentStateFile, JSON.stringify(state));
    assert.deepEqual(await catalog.getMagpieModels({ forceRefresh: true }), []);
    assert.equal(catalog.getAgentStatus().connected, false);
    assert.equal(catalog.agentGatewayUrl, null);
  }
  writeFileSync(agentStateFile, 'bad JSON');
  assert.equal(await catalog.ensureAndResolve('gemini-api://allowed'), null);
  assert.equal(catalog.getAgentStatus().enabled, null);
  assert.equal(catalog.getAgentStatus().exists, true);
  assert.equal(calls, 1);
  rmSync(agentStateFile);
  const gateway = catalog.getMagpieModels();
  resolveFetch(Response.json({ data: [{ id: 'gateway' }] }));
  assert.equal((await gateway)[0].id, 'gateway');
  assert.equal(calls, 2);
});

test('concurrent picker requests respect their own Google keys even when gateway discovery is shared', async () => {
  let calls = 0;
  const catalog = catalogWith(async () => { calls++; return Response.json({ data: [{ id: 'selected' }] }); });
  const native = { models: { 'magpie/selected': { model: 'GOOGLE' } } };
  const [first, second] = await Promise.all([
    catalog.mergeAvailableModels(native), catalog.mergeAvailableModels({ models: {} }),
  ]);
  assert.equal(calls, 1);
  assert.equal(first.models['magpie/selected'].model, 'GOOGLE');
  assert.equal(first.models['magpie/selected~2'].displayName, 'selected');
  assert.equal(second.models['magpie/selected'].displayName, 'selected');
});

test('late picker and signature updates from a draining instance cannot overwrite new state', async t => {
  const { slotsFile, filePath } = stateFiles(t);
  let release;
  const previous = new ModelCatalog({ slotsFile, magpieUrl, fetchImpl: () => new Promise(resolve => { release = resolve; }) });
  const signatures = createSignatureStore({ filePath });
  const delayed = previous.mergeAvailableModels({ models: {} });
  previous.stopPersisting();
  signatures.stopPersisting();
  const current = new ModelCatalog({ slotsFile, magpieUrl, fetchImpl: async () => Response.json({ data: [{ id: 'new' }] }) });
  await current.mergeAvailableModels({ models: {} });
  createSignatureStore({ filePath }).rewriteOutboundPayload(responseWith(signed('current')), scope);
  release(Response.json({ data: [model] }));
  await delayed;
  signatures.rewriteOutboundPayload(responseWith(signed('late')), scope);
  signatures.flush();
  assert.deepEqual(restored(signatures), signed('late'));
  assert.deepEqual(restored(createSignatureStore({ filePath })), signed('current'));
  assert.equal(previous.slotsCount, 6);
  assert.equal(new ModelCatalog({ slotsFile }).slotsCount, 1);
});

test('persistent owners survive cold starts, hash collisions, removal and learned Google slot claims', async t => {
  const { slotsFile } = stateFiles(t);
  // Both fixture IDs hash to M334. Retiring the first must force the second to probe.
  let rows = [{ id: 'collision-521' }];
  const restart = () => createCatalogManager({ slotsFile, magpieUrl, fetchImpl: async () => Response.json({ data: rows }) });
  const initial = await restart().mergeAvailableModels({ models: {} });
  const slot = initial.models['magpie/collision-521'].model;
  assert.equal(slot, 'MODEL_PLACEHOLDER_M334');
  if (process.platform !== 'win32') assert.equal(lstatSync(slotsFile).mode & 0o777, 0o600);
  const cold = restart();
  assert.equal(cold.ownsIdentifier(slot), true);
  assert.equal((await cold.ensureAndResolve(slot)).magpieModelId, rows[0].id);
  rows = [{ id: 'collision-1630' }];
  const replacement = restart();
  const updated = await replacement.mergeAvailableModels({ models: {} });
  assert.equal(updated.models['magpie/collision-1630'].model, 'MODEL_PLACEHOLDER_M335');
  assert.equal(await replacement.ensureAndResolve(slot), null);
  const retired = restart();
  assert.equal(retired.slotsCount, 2);
  assert.equal(retired.isOwnedModelIdentifier(slot), true);
  assert.equal(await retired.ensureAndResolve(slot), null);
  assert.equal(retired.isOwnedModelIdentifier('MODEL_PLACEHOLDER_M336'), false);
  rows.push({ id: 'collision-521' });
  const restoredCatalog = restart();
  const restoredPicker = await restoredCatalog.mergeAvailableModels({ models: {} });
  assert.equal(restoredPicker.models['magpie/collision-521'].model, slot);
  const claimed = await restoredCatalog.mergeAvailableModels({ models: { google: { model: slot } } });
  assert.equal(restoredCatalog.ownsIdentifier(slot), false);
  assert.equal(restoredCatalog.resolveModel(slot), null);
  const newSlot = claimed.models['magpie/collision-521'].model;
  assert.notEqual(newSlot, slot);
  assert.equal((await restart().ensureAndResolve(newSlot)).magpieModelId, 'collision-521');
});

test('an exhausted pool reclaims only the oldest inactive binding and never evicts an active model', async t => {
  const { slotsFile } = stateFiles(t);
  const rows = Array.from({ length: 979 }, (_, i) => ({ id: `model-${i}` }));
  const restart = () => new ModelCatalog({ magpieUrl, slotsFile, fetchImpl: async () => Response.json({ data: rows }) });
  const { models } = await restart().mergeAvailableModels({ models: {} });
  assert.equal(new Set(Object.values(models).map(row => row.model)).size, rows.length);
  const saved = JSON.parse(readFileSync(slotsFile, 'utf8'));
  const oldest = models['magpie/model-1'].model;
  saved.slots.find(row => row.slotId === oldest).lastSeenAt = 1;
  writeFileSync(slotsFile, JSON.stringify(saved));
  rows.splice(0, 2, { id: 'new' });
  const catalog = restart();
  const updated = await catalog.mergeAvailableModels({ models: {} });
  assert.equal(updated.models['magpie/new'].model, oldest);
  assert.equal(catalog.resolveModel(models['magpie/model-0'].model), null);
  assert.equal(updated.models['magpie/model-2'].model, models['magpie/model-2'].model);
  rows.unshift({ id: 'another' }, { id: 'extra' });
  const full = await catalog.mergeAvailableModels({ models: {} }, { forceRefresh: true });
  assert.equal(Object.keys(full.models).length, 979);
  for (const [key, row] of Object.entries(updated.models)) assert.equal(full.models[key].model, row.model);
});

test('expired gemini-api aliases refresh and stay locally owned after removal or gateway failure', async () => {
  let rows = [{ id: 'foo', efforts: ['high'] }];
  const catalog = createCatalogManager({ magpieUrl, cacheTtlMs: 0, fetchImpl: async () => {
    if (!rows) throw new Error('offline');
    return Response.json({ data: rows });
  } });
  const wire = 'gemini-api://foo@high';
  assert.equal((await catalog.ensureAndResolve(wire)).magpieModelId, 'foo');
  rows = [];
  assert.equal(await catalog.ensureAndResolve(wire), null);
  assert.equal(catalog.ownsIdentifier(wire), true);
  rows = null;
  assert.equal(await catalog.ensureAndResolve(wire), null);
  assert.equal(catalog.ownsIdentifier(wire), true);
  await catalog.mergeAvailableModels({ models: { google: { modelUrl: wire } } });
  assert.equal(catalog.ownsIdentifier(wire), false);
});

test('catalog filters short contexts and bounds output limits for gateway and Gemini metadata', async () => {
  const rows = [
    { id: 'too-small', context_window: 15999 }, { id: 'zero', context: 0 }, { id: 'defaults' },
    { id: 'minimum', max_input_tokens: 16000, max_output_tokens: 1 },
    { id: 'odd', context_length: '16001', max_output_tokens: '65536' },
    { name: 'models/gemini', inputTokenLimit: 16384, outputTokenLimit: 65536 },
  ];
  const catalog = catalogWith(async () => Response.json({ data: rows }));
  const picker = await catalog.mergeAvailableModels({ models: {} });
  assert.deepEqual(Object.values(picker.models).map(row => [row.displayName, row.maxTokens, row.maxOutputTokens]), [
    ['defaults', 200000, 32768], ['minimum', 16000, 1024], ['odd', 16001, 8000], ['gemini', 16384, 8192],
  ]);
  const filtered = catalogWith(async () => Response.json({ data: [rows[0]] }));
  assert.deepEqual(await filtered.getMagpieModels(), []);
});
