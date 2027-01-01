import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { fetchMagpieModels, ModelCatalog } from '../src/catalog.mjs';
import { loadConfig, loadMagpiePluginOptions } from '../src/config.mjs';
import {
  buildMagpieGeneratePath, buildMagpieHeaders, buildOfficialHeaders,
  parseDirectGeminiPath, unwrapV1InternalRequest, wrapV1InternalResponse,
} from '../src/protocol.mjs';

const id = 'provider-1/auto/demo-2.0-chat';
const magpieUrl = 'http://127.0.0.1:3425'; // All catalog requests use a stubbed fetch.
const model = {
  id, display_name: 'Demo', context_window: 128000, max_output_tokens: 32000,
  modalities: { input: ['text', 'image'] },
  reasoning_levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
};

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
  for (const input of [request, { request }]) assert.deepEqual(unwrapV1InternalRequest(input), gemini);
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
  for (const [effort, level] of Object.entries(levels)) {
    const key = `magpie/${id}-${effort}`;
    const entry = result.models[key];
    assert.match(entry.model, /^MODEL_PLACEHOLDER_M\d+$/);
    assert.ok(!slots.has(entry.model), 'placeholder already allocated');
    slots.add(entry.model);
    assert.equal(entry.modelUrl, `gemini-api://${id}@${effort}`);
    assert.equal(entry.thinkingLevel, level);
    assert.equal(entry.supportsImages, true);
    assert.equal(entry.maxTokens, model.context_window);
    assert.equal(entry.maxOutputTokens, model.max_output_tokens);
    assert.equal(entry.apiProvider, 'API_PROVIDER_GOOGLE_GEMINI');
    assert.equal(entry.modelProvider, 'MODEL_PROVIDER_GOOGLE');
    for (const alias of [key, entry.model, entry.modelUrl, `${id}@${effort}`, `${id}:${effort}`]) {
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
    assert.equal(await catalog.ensureAndResolve(alias), null, alias);
  }
  assert.equal(catalog.resolveModel('other').magpieModelId, 'other');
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
    assert.equal(row.modelUrl, `gemini-api://${id}`);
    assert.ok(!ids.includes(row.model));
    for (const alias of [route.catalogKey, row.model, row.modelUrl]) {
      assert.equal(catalog.resolveModel(alias)?.magpieModelId, id, alias);
    }
  }
});

test('catalog skips the gap between enum ranges when M334–399 are occupied', async () => {
  const models = Object.fromEntries(Array.from({ length: 66 }, (_, i) => [`native-${i}`, { model: `MODEL_PLACEHOLDER_M${334 + i}` }]));
  models.other = { model: 'MODEL_PLACEHOLDER_M738' };
  const catalog = catalogWith(async () => Response.json({ data: [{ ...model, reasoning_levels: ['high'] }] }));
  const result = await catalog.mergeAvailableModels({ models });
  assert.equal(result.models[`magpie/${id}-high`].model, 'MODEL_PLACEHOLDER_M739');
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
  assert.equal(catalog.ownsIdentifier('magpie/missing'), false);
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
    assert.equal(result.models[`magpie/${id}`].modelUrl, `gemini-api://${id}`);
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
