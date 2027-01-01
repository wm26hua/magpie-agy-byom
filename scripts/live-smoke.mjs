#!/usr/bin/env node
import { createServer } from 'node:http';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { DEFAULT_CONFIG } from '../src/config.mjs';
import { createBridgeServer, listenLoopback } from '../src/server.mjs';

const usage = 'node ./scripts/live-smoke.mjs [--magpie-url http://127.0.0.1:3425] [--model <id>] [--skip-live-gen]';
const host = '127.0.0.1';
const nativeId = 'gemini-smoke-native';
const native = {
  models: {
    [nativeId]: { model: 'GEMINI_PRO', quotaInfo: { remainingFraction: 0.75 } },
    'gemini-smoke-flash': { model: 'GEMINI_FLASH', quotaInfo: { remainingFraction: 0.5 } },
  },
  defaultAgentModelId: nativeId,
};
const contents = text => [{ role: 'user', parts: [{ text }] }];
const parts = body => body?.candidates?.flatMap(candidate => candidate.content?.parts ?? []) ?? [];

// Only constant diagnostics and counts are safe to print. Discard upstream messages, headers and bodies.
class CheckFailure extends Error {}
function check(condition, reason) {
  if (!condition) throw new CheckFailure(reason);
}

function mockOfficial(req, res) {
  req.resume();
  res.setHeader('content-type', 'application/json');
  switch (req.url) {
    case '/v1internal:loadCodeAssist': return res.end('{"currentTier":{"id":"smoke-tier"}}');
    case '/v1internal:fetchAvailableModels': return res.end(JSON.stringify(native));
    case '/v1internal:generateContent': return res.end('{"response":{"modelVersion":"official-smoke"}}');
    default: res.writeHead(404).end('{}');
  }
}

function readStream(text) {
  const events = text.trimEnd().split(/\r?\n\r?\n/);
  return events.map(event => {
    check(event.startsWith('data: {'), 'Invalid SSE framing or unexpected terminator');
    const frame = JSON.parse(event.slice(6));
    check(!frame.error && frame.response, 'Expected wrapped Gemini SSE data');
    return frame.response;
  });
}

async function smoke(bridge, options) {
  let failed = false;
  console.log('RESULT  SCENARIO                   DETAILS');
  async function scenario(title, run, skip = false) {
    let result = skip ? 'SKIP' : 'PASS';
    let details = 'Live generation disabled';
    try {
      if (!skip) details = await run();
    } catch (error) {
      failed = true;
      result = 'FAIL';
      details = error instanceof CheckFailure ? error.message : 'Request failed or invalid response';
    }
    console.log(`${result.padEnd(8)}${title.padEnd(27)}${details}`);
  }

  async function post(action, body) {
    const url = `${bridge.getAddress().url}/v1internal:${action}`;
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(125_000),
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new CheckFailure(`magpie-agy-byom returned HTTP ${response.status}`);
    }
    if (!action.startsWith('streamGenerateContent')) return response.json();
    check(response.headers.get('content-type')?.startsWith('text/event-stream'), 'Expected event stream');
    return readStream(await response.text());
  }

  await scenario('Service identity', async () => {
    const res = await fetch(`${bridge.getAddress().url}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(2000) });
    const body = await res.json();
    check(res.status === 200 && body.ok === true && body.service === 'magpie-agy-byom', 'Unexpected health response');
    return body.service;
  });

  await scenario('Official pass-through', async () => {
    const session = await post('loadCodeAssist', { metadata: {} });
    check(session.currentTier?.id === 'smoke-tier', 'Unexpected session response');
    return 'Session reached mock official';
  });

  let route;
  await scenario('Live model discovery', async () => {
    const picker = await post('fetchAvailableModels', {});
    check(picker.defaultAgentModelId === nativeId, 'Native default changed');
    for (const [id, row] of Object.entries(native.models)) {
      check(isDeepStrictEqual(picker.models?.[id], row), 'Native model or quota changed');
    }
    // Only send the synthetic prompt once the bridge has learned Google's IDs.
    // A real gateway may also publish a model named gemini-smoke-native.
    check(!bridge.catalog.resolveModel(nativeId), 'Native model claimed by Magpie');
    const nativeReply = await post('generateContent', { model: nativeId, request: { contents: contents('test') } });
    check(nativeReply.response?.modelVersion === 'official-smoke', 'Unexpected native generation response');
    const routes = Object.keys(picker.models).filter(id => !Object.hasOwn(native.models, id))
      .map(id => bridge.catalog.resolveModel(id)).filter(Boolean);
    check(routes.length, 'No Magpie models merged. Check the local gateway');
    route = options.model
      ? bridge.catalog.resolveModel(options.model)
      : routes.find(r => r.effort === 'high') ?? routes[0];
    check(route && Object.hasOwn(picker.models, route.catalogKey), 'Requested model missing from picker');
    return `2 native rows and ${routes.length} Magpie variants`;
  });

  function generate(request, streaming = false) {
    check(route, 'No usable Magpie model');
    const action = streaming ? 'streamGenerateContent?alt=sse' : 'generateContent';
    return post(action, { model: route.catalogKey, request });
  }

  const skip = options['skip-live-gen'];
  await scenario('Live generation', async () => {
    const { response } = await generate({
      contents: contents('Reply with exactly PONG.'), generationConfig: { maxOutputTokens: 64 },
    });
    check(parts(response).some(p => !p.thought && /\bPONG\b/i.test(p.text)), 'Missing PONG answer');
    return 'Wrapped text answer received';
  }, skip);

  await scenario('Live reasoning stream', async () => {
    const frames = await generate({
      contents: contents('Calculate 43 times 79 minus 17. Reply with only the result.'),
      generationConfig: { maxOutputTokens: 512, thinkingConfig: { includeThoughts: true } },
    }, true);
    check(frames.some(frame => parts(frame).some(p => p.thought === true)), 'Missing thought part');
    check(frames.some(frame => frame.candidates?.some(c => c.finishReason)), 'Missing finish reason');
    check(frames.some(frame => frame.usageMetadata?.totalTokenCount > 0), 'Missing token usage');
    return `${frames.length} wrapped events with thought, finish and usage`;
  }, skip);

  await scenario('Live tool calling', async () => {
    const { response } = await generate({
      contents: contents('Call lookup_city once with city equal to Paris.'),
      tools: [{ functionDeclarations: [{
        name: 'lookup_city', description: 'Look up a city by name.',
        parameters: { type: 'OBJECT', properties: { city: { type: 'STRING' } }, required: ['city'] },
      }] }],
      toolConfig: { functionCallingConfig: { mode: 'ANY', allowedFunctionNames: ['lookup_city'] } },
      generationConfig: { maxOutputTokens: 256 },
    });
    check(parts(response).some(p => p.functionCall?.name === 'lookup_city' && p.functionCall.args?.city === 'Paris'),
      'Missing expected function call');
    return 'Expected function name and arguments received';
  }, skip);
  if (failed) process.exitCode = 1;
}

async function main() {
  const { values } = parseArgs({ options: {
    'magpie-url': { type: 'string', default: DEFAULT_CONFIG.magpieUrl },
    model: { type: 'string' }, 'skip-live-gen': { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
  } });
  if (values.help) {
    console.log(usage + '\nBy default this sends three live generation requests that may consume quota.');
    return;
  }
  const magpieUrl = values['magpie-url'];
  check(new URL(magpieUrl).port !== '24180', 'Port 24180 is reserved for minhdevtry/agy-byom and excluded from smoke tests.');
  const official = createServer(mockOfficial);
  await listenLoopback(official, 0, host);
  try {
    const officialUrl = `http://${host}:${official.address().port}`;
    // Exercise only the requested gateway. Never load or modify the installed plugin's state.
    const bridge = createBridgeServer({
      host, port: 0, magpieUrl, officialUrl, allowGatewayFallback: true, googleTransport: 'fetch', autoDownload: false,
      agentStateFile: null, slotsFile: null, signaturesFile: null,
    });
    await bridge.start();
    try {
      await smoke(bridge, values);
    } finally {
      await bridge.stop();
    }
  } finally {
    await new Promise(resolve => official.close(resolve));
  }
}

main().catch(error => {
  console.error(error instanceof CheckFailure ? error.message : `Could not start smoke test.\n${usage}`);
  process.exitCode = 1;
});
