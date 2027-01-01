import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { agent, connect } from '../plugin/agent.js';
import * as plugin from '../plugin/host.js';
import { getStatePaths, loadConfig, parseMagpiePluginOptions } from '../src/config.mjs';
import { startHostRuntime } from '../src/host-runtime.mjs';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const { main, magpie } = JSON.parse(read('package.json'));
const defaults = { gatewayPort: 3425, shellMode: 'app', thoughtSignatureStore: true };
const settings = { gatewayPort: 4242, shellMode: 'all', thoughtSignatureStore: false };

test('Magpie registers one host, a private agent and a panel for all three options', () => {
  assert.equal(main, './plugin/host.js');
  assert.deepEqual(Object.keys(plugin), ['default']);
  assert.equal(typeof plugin.default, 'function');
  assert.equal(magpie.agent, './plugin/agent.js');
  assert.equal(agent.id, magpie.name);
  assert.equal(agent.config, '~/.config/magpie-agy-byom/agent-state.json');
  assert.deepEqual(magpie.options, defaults);
  const panel = magpie.panels.find(entry => entry.slot === 'settings');
  const html = read(panel.file);
  assert.deepEqual([...html.matchAll(/<(?:input|select) id="(\w+)"/g)].map(match => match[1]), Object.keys(defaults));
  assert.deepEqual([...html.matchAll(/<script src="([^"]+)"/g)].map(match => match[1]), ['_magpie/bridge.js', 'settings.js']);
  assert.doesNotMatch(html, /\son\w+\s*=|<form\b/i);
});

test('the settings panel validates the gateway, preserves unrelated options and restores defaults', async () => {
  const fields = {};
  function getElementById(id) {
    return fields[id] ??= { dataset: {}, focus() {}, addEventListener(event, fn) { this[event] = fn; } };
  }
  fields.gatewayPort = {
    min: '1024', max: '65535', defaultValue: '3425', focus() {},
    get valueAsNumber() { return Number(this.value); },
  };
  const writes = [];
  const document = { documentElement: {}, getElementById, querySelectorAll: () => [] };
  const options = { get: async () => ({ ...settings, other: true }), set: async next => writes.push({ ...next }) };
  await runInNewContext(read('plugin/ui/settings.js'), { document, magpie: { options }, setTimeout: fn => fn() });
  const { gatewayPort, save } = fields;
  assert.equal(gatewayPort.valueAsNumber, settings.gatewayPort);
  gatewayPort.value = '3426';
  await save.click();
  assert.equal(fields.notice.dataset.error, 'true');
  assert.deepEqual(writes, []);
  gatewayPort.value = '65535';
  await save.click();
  fields.defaults.click();
  await save.click();
  assert.deepEqual(writes, [{ ...settings, gatewayPort: 65535, other: true }, { ...defaults, other: true }]);
});

test('config accepts only validated plugin settings and gives explicit gateway overrides priority', () => {
  const { gatewayPort, ...rest } = settings;
  const magpieUrl = `http://127.0.0.1:${gatewayPort}`;
  assert.deepEqual(parseMagpiePluginOptions({ ...settings, host: '0.0.0.0', agentStateFile: null }), { ...rest, magpieUrl });
  assert.equal(loadConfig({}, {}, { gatewayPort }).magpieUrl, magpieUrl);
  const env = { MAGPIE_URL: 'http://localhost:4567' };
  assert.equal(loadConfig({}, env, settings).magpieUrl, env.MAGPIE_URL);
  assert.equal(loadConfig({ magpieUrl }, env, defaults).magpieUrl, magpieUrl);
  assert.deepEqual(parseMagpiePluginOptions({
    gatewayPort: 3426, magpieUrl, shellMode: 'bad', thoughtSignatureStore: 'false',
  }), {});
});

test('the agent preserves upstream capabilities and effort defaults without copying secrets', () => {
  const gateway = { url: 'http://localhost:3425/', get key() { throw new Error('private'); } };
  const modalities = { input: ['text', 'image', 'pdf', 'video'] };
  const selected = {
    id: 'team/model', label: 'Shared', context_length: 120000, outputTokenLimit: 8000,
    supportsImages: false, supportsPdf: true, supportsVideo: true, modalities,
    reasoning_levels: ['high', 'low'], default_reasoning_effort: 'low', secret: 'private',
  };
  assert.deepEqual(connect({ gateway, models: [selected, { id: '../bad' }] }), {
    enabled: true, gatewayUrl: 'http://localhost:3425', models: [{
      id: 'team/model', name: 'Shared', context: 120000, output: 8000,
      images: false, pdf: true, video: true, modalities, efforts: ['high', 'low'], defaultEffort: 'low',
    }],
  });
  assert.deepEqual(connect(), { enabled: true, models: [] });
  assert.throws(() => connect({ gateway: { url: 'http://other.example' } }), /loopback/);
});

test('concurrent host starts share one listener and stdin shutdown releases it for reload', async t => {
  const homeDir = mkdtempSync(join(tmpdir(), 'magpie-host-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const paths = getStatePaths(homeDir);
  const calls = [];
  const args = {
    homeDir, port: 0, platform: 'linux', proc: new EventEmitter(), stdin: new EventEmitter(),
    env: { MAGPIE_AGY_BYOM_NO_DOWNLOAD: '1' },
    options: { ...settings, host: '0.0.0.0', officialUrl: 'http://localhost:8080', agentStateFile: null },
    opsModule: { syncShellHookPreference(params) { calls.push(params); } },
  };
  const [runtime, other] = await Promise.all([startHostRuntime(args), startHostRuntime(args)]);
  const { bridge, stop } = runtime;
  t.after(stop);
  assert.equal(runtime, other);
  const { port, url } = bridge.getAddress();
  assert.equal(url, `http://127.0.0.1:${port}`);
  assert.equal(bridge.config.officialUrl, 'https://daily-cloudcode-pa.googleapis.com');
  assert.equal(bridge.config.magpieUrl, 'http://127.0.0.1:4242');
  assert.equal(bridge.config.thoughtSignatureStore, false);
  assert.deepEqual(calls.map(call => [call.port, call.shellMode]), [[port, 'all']]);
  const get = async path => (await fetch(url + path)).json();
  assert.deepEqual(await get('/healthz'), { ok: true, service: 'magpie-agy-byom' });
  const status = await get('/status');
  assert.equal(status.agentState.connected, false);
  assert.equal(status.googleTransport.ready, false);
  assert.equal(status.googleTransport.downloading, false);
  mkdirSync(paths.bridgeDir, { recursive: true });
  writeFileSync(paths.agentStateFile, JSON.stringify(connect({ models: [{ id: 'shared' }] })));
  assert.equal((await get('/status')).agentState.modelCount, 1);
  args.stdin.emit('end');
  assert.equal(bridge.server.listening, false);
  await stop();
  const reloaded = await startHostRuntime({ ...args, port });
  t.after(reloaded.stop);
  assert.equal(reloaded.bridge.getAddress().url, url);
  args.proc.emit('SIGTERM');
  await reloaded.stop();
  assert.equal(reloaded.bridge.server.listening, false);
});
