import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import * as plugin from '../plugin/host.js';
import { startHostRuntime } from '../src/host-runtime.mjs';
import { getPaths } from '../src/ops.mjs';
import { listenLoopback } from '../src/server.mjs';

const host = '127.0.0.1';

function sandbox(t) {
  const homeDir = mkdtempSync(join(tmpdir(), 'magpie-host-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const env = { SHELL: '/bin/zsh', MAGPIE_AGY_BYOM_NO_DOWNLOAD: '1' };
  return { proc: new EventEmitter(), stdin: new EventEmitter(), homeDir, env, platform: 'linux', port: 0 };
}

async function listen(t, port = 0) {
  const server = createServer();
  await listenLoopback(server, port, host);
  t.after(() => { if (server.listening) server.close(); });
  return server;
}

test('Magpie Discover sees both localized summaries and a single host function', () => {
  const { description, magpie } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(description.includes(magpie.name));
  assert.match(description, /\p{Script=Han}/u);
  assert.match(magpie.summary.zh, /\p{Script=Han}/u);
  assert.doesNotMatch(magpie.summary.en, /\p{Script=Han}/u);
  for (const locale of ['en', 'zh']) {
    const summary = magpie.summary[locale];
    assert.equal(typeof summary, 'string');
    assert.ok(summary.trim().length > 0);
    assert.ok(Buffer.byteLength(summary, 'utf8') <= 300, `${locale} summary exceeds 300 UTF-8 bytes`);
  }
  assert.deepEqual(Object.keys(plugin), ['default']);
  assert.equal(typeof plugin.default, 'function');
});

test('concurrent host starts share a single bridge, apply bounded options and run the hook once', async t => {
  const args = sandbox(t);
  const calls = [];
  args.opsModule = { syncShellHookPreference(params) { calls.push(params); } };
  args.options = {
    gatewayPort: 4242, shellMode: 'off', googleTransport: 'fetch', thoughtSignatureStore: false,
    host: '0.0.0.0', port: 9999, officialUrl: 'http://localhost:8080', homeDir: '/untrusted',
  };
  const [runtime, other] = await Promise.all([startHostRuntime(args), startHostRuntime(args)]);
  t.after(runtime.stop);
  assert.equal(runtime, other);
  const { bridge } = runtime;
  const { port, url } = bridge.getAddress();
  assert.ok(port > 0);
  assert.equal(bridge.config.host, host);
  assert.equal(bridge.config.port, 0);
  assert.equal(bridge.config.officialUrl, 'https://daily-cloudcode-pa.googleapis.com');
  assert.equal(bridge.config.magpieUrl, 'http://127.0.0.1:4242');
  assert.equal(bridge.server.requestTimeout, 0);
  assert.equal(bridge.server.timeout, 0);
  assert.equal(bridge.config.googleTransport, 'fetch');
  assert.equal(bridge.config.thoughtSignatureStore, false);
  assert.deepEqual(calls, [{
    homeDir: args.homeDir, env: args.env, platform: args.platform, host, port, shellMode: 'off', skipHealthCheck: true,
  }]);
  assert.equal(bridge.config.shellMode, 'off');
  assert.deepEqual(await (await fetch(`${url}/healthz`)).json(), { ok: true, service: 'magpie-agy-byom' });
});

test('host restricts transport overrides and waits for its helper to exit on shutdown', { timeout: 8000 }, async t => {
  const args = sandbox(t);
  const paths = getPaths(args.homeDir, args.env, args.platform);
  Object.assign(args.env, {
    MAGPIE_AGY_BYOM_GOOGLE_TRANSPORT: 'auto', MAGPIE_AGY_BYOM_GO_HELPER: process.execPath,
    OFFICIAL_CLOUD_CODE_URL: 'http://localhost:9000', MAGPIE_URL: 'http://localhost:9001',
    MAGPIE_AGY_BYOM_HOST: '0.0.0.0', MAGPIE_AGY_BYOM_PORT: '9999',
  });
  const options = { googleTransport: 'fetch', goHelperPath: '/untrusted', binDir: '/untrusted', shellMode: 'off' };
  const script = `
    process.stdin.on('data', chunk => {
      if (chunk.includes('init')) console.log('{"type":"ready"}');
      if (chunk.includes('shutdown')) process.exit(0);
    });
  `;
  let child, ready;
  const { bridge, stop } = await startHostRuntime({ ...args, options, spawnImpl(file, _, init) {
    child = spawn(file, ['-e', script], init);
    ready = once(child.stdout, 'data');
    return child;
  } });
  t.after(stop);
  assert.equal(bridge.config.googleTransport, 'auto');
  assert.equal(bridge.config.goHelperPath, process.execPath);
  assert.equal(bridge.config.binDir, paths.binDir);
  assert.equal(bridge.config.autoDownload, false);
  assert.equal(bridge.config.officialUrl, 'https://daily-cloudcode-pa.googleapis.com');
  assert.equal(bridge.config.magpieUrl, 'http://127.0.0.1:3425');
  assert.equal(bridge.config.host, host);
  assert.equal(bridge.config.port, 0);
  assert.ok(child);
  await ready;
  const status = await (await fetch(`${bridge.getAddress().url}/status`)).json();
  assert.equal(status.googleTransport.activeTransport, 'go');
  args.stdin.emit('end');
  await stop();
  assert.equal(child.exitCode, 0);
});

for (const event of ['end', 'close', 'SIGTERM', 'SIGINT']) {
  test(`${event} releases the port immediately and detaches retirement listeners`, async t => {
    const args = sandbox(t);
    const { bridge, stop } = await startHostRuntime({ ...args, options: { shellMode: 'off' } });
    t.after(stop);
    const { port } = bridge.getAddress();
    const source = event.startsWith('SIG') ? args.proc : args.stdin;
    source.emit(event);
    assert.equal(bridge.server.listening, false);
    assert.deepEqual(args.stdin.eventNames(), []);
    assert.deepEqual(args.proc.eventNames(), []);
    // A real second listener can bind without waiting for the close callback.
    await listen(t, port);
  });
}

test('EADDRINUSE returns promptly and hands off to the replacement host once the old listener closes', { timeout: 3000 }, async t => {
  const previous = await listen(t);
  const port = previous.address().port;
  const args = sandbox(t);
  const calls = [];
  const opsModule = { syncShellHookPreference(params) { calls.push(params); } };
  const { bridge, stop } = await startHostRuntime({ ...args, port, opsModule });
  t.after(stop);
  assert.equal(bridge.server.listening, false);
  assert.deepEqual(calls, []);
  // Keep the test alive while the plugin's retry timer is deliberately unreferenced.
  const timeout = setTimeout(() => {}, 3000);
  t.after(() => clearTimeout(timeout));
  const listening = once(bridge.server, 'listening');
  previous.close();
  await listening;
  const response = await fetch(`${bridge.getAddress().url}/healthz`);
  assert.equal(response.status, 200);
  assert.equal(bridge.getAddress().port, port);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].port, port);
});

test('retirement during handoff cancels pending retries', async t => {
  const previous = await listen(t);
  const args = sandbox(t);
  const port = previous.address().port;
  const { bridge, stop } = await startHostRuntime({ ...args, port });
  t.after(stop);
  args.stdin.emit('close');
  previous.close();
  await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(bridge.server.listening, false);
  assert.equal(existsSync(getPaths(args.homeDir, args.env, args.platform).bridgeDir), false);
  await listen(t, port);
});

test('a reload applies the shell hook when enabled and rolls it back when disabled', async t => {
  const args = sandbox(t);
  const paths = getPaths(args.homeDir, args.env, args.platform);
  const original = 'export EXAMPLE=1\n';
  writeFileSync(paths.profilePath, original);
  const active = await startHostRuntime({ ...args, options: { shellMode: 'app' } });
  t.after(active.stop);
  assert.match(readFileSync(paths.profilePath, 'utf8'), /magpie-agy-byom\/env\.sh/);
  assert.ok(readFileSync(paths.envShFile, 'utf8').includes(active.bridge.getAddress().url));
  assert.equal(existsSync(paths.enabledFile), true);
  await active.stop();
  assert.equal(existsSync(paths.enabledFile), true, 'a host retirement alone leaves the health guard in place');
  const reloaded = await startHostRuntime({ ...args, options: { shellMode: 'off' } });
  t.after(reloaded.stop);
  assert.equal(readFileSync(paths.profilePath, 'utf8'), original);
  assert.equal(existsSync(paths.enabledFile), false);
  assert.equal(existsSync(join(args.homeDir, '.gemini', 'antigravity', 'settings.json')), false);
});

test('Windows restores its own environment before readline can exit and before releasing the port', async t => {
  for (const event of ['end', 'close', 'exit', 'SIGTERM', 'SIGINT']) {
    const args = { ...sandbox(t), platform: 'win32' };
    const source = ['end', 'close'].includes(event) ? args.stdin : args.proc;
    const order = [];
    // Magpie registered its exit handler before initializing this plugin.
    source.once(event, () => order.push('Magpie'));
    let setup, cleanup, bridge;
    const opsModule = {
      syncShellHookPreference(options) { setup = options; },
      cleanupWindowsEnvSync(options) {
        cleanup = options;
        order.push({ listening: bridge.server.listening, aborted: setup.signal.aborted });
      },
    };
    const execFileImpl = () => assert.fail('no PowerShell process expected');
    const execFileSyncImpl = () => assert.fail('no PowerShell process expected');
    const runtime = await startHostRuntime({ ...args, opsModule, execFileImpl, execFileSyncImpl });
    t.after(runtime.stop);
    bridge = runtime.bridge;
    const { port } = bridge.getAddress();
    source.emit(event);
    args.proc.emit('exit');
    args.stdin.emit('close');
    assert.deepEqual(order, [{ listening: true, aborted: true }, 'Magpie']);
    assert.equal(setup.shellMode, 'app');
    assert.equal(setup.platform, 'win32');
    assert.equal(setup.execFileImpl, execFileImpl);
    assert.ok(setup.instanceId);
    assert.deepEqual(cleanup, { homeDir: args.homeDir, platform: 'win32', instanceId: setup.instanceId, execFileSyncImpl });
    assert.equal(bridge.server.listening, false);
    await listen(t, port);
  }
});

test('Windows cancels an in-flight setup before synchronously restoring its journal', async t => {
  const args = { ...sandbox(t), platform: 'win32' };
  const started = Promise.withResolvers();
  const order = [];
  const opsModule = {
    syncShellHookPreference({ signal }) {
      started.resolve();
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
        order.push('abort');
        reject(signal.reason);
      }, { once: true }));
    },
    cleanupWindowsEnvSync() { order.push('restore'); },
  };
  const startup = startHostRuntime({ ...args, opsModule });
  await started.promise;
  args.stdin.emit('end');
  assert.deepEqual(order, ['abort', 'restore']);
  const { bridge, stop } = await startup;
  t.after(stop);
  assert.equal(bridge.server.listening, false);
});

test('Windows disables automatic setup on request and releases the port even if restoration fails', async t => {
  const args = { ...sandbox(t), platform: 'win32', options: { shellMode: 'off' } };
  const warn = t.mock.method(console, 'warn', () => {});
  let preference;
  const opsModule = {
    syncShellHookPreference(options) { preference = options.shellMode; },
    cleanupWindowsEnvSync() { throw new Error('private-registry-value'); },
  };
  const { bridge, stop } = await startHostRuntime({ ...args, opsModule });
  t.after(stop);
  assert.equal(preference, 'off');
  args.stdin.emit('end');
  assert.equal(bridge.server.listening, false);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /^magpie-agy-byom /);
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /private-registry-value/);
});

test('retirement during the initial bind waits for closure without starting a helper or shell setup', async t => {
  const args = sandbox(t);
  args.env.MAGPIE_AGY_BYOM_GO_HELPER = process.execPath;
  const calls = [];
  const startup = startHostRuntime({
    ...args, spawnImpl() { calls.push('spawn'); },
    opsModule: { syncShellHookPreference() { calls.push('setup'); } },
  });
  args.stdin.emit('end');
  const { bridge, stop } = await startup;
  t.after(stop);
  assert.equal(bridge.server.listening, false);
  assert.deepEqual(calls, []);
});

test('a Windows host retiring before bind leaves the active owner’s variables alone', async t => {
  const previous = await listen(t);
  const calls = [];
  const opsModule = {
    syncShellHookPreference() { calls.push('setup'); },
    cleanupWindowsEnvSync() { calls.push('cleanup'); },
  };
  const args = { ...sandbox(t), platform: 'win32', port: previous.address().port, opsModule };
  const { stop } = await startHostRuntime(args);
  t.after(stop);
  args.stdin.emit('end');
  assert.deepEqual(calls, []);
});

test('a shell error is sanitized and leaves the bridge available with safe defaults', async t => {
  const args = sandbox(t);
  const warn = t.mock.method(console, 'warn', () => {});
  const opsModule = { async syncShellHookPreference() { throw new Error('private-profile-data'); } };
  const options = { gatewayPort: 3426, shellMode: 'invalid', googleTransport: 'invalid', thoughtSignatureStore: 'false' };
  const { bridge, stop } = await startHostRuntime({ ...args, options, opsModule });
  t.after(stop);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /^magpie-agy-byom /);
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /private-profile-data/);
  assert.equal(bridge.config.magpieUrl, 'http://127.0.0.1:3425');
  assert.equal(bridge.config.googleTransport, 'auto');
  assert.equal(bridge.config.thoughtSignatureStore, true);
  assert.equal(bridge.config.shellMode, 'app');
  assert.equal((await fetch(`${bridge.getAddress().url}/healthz`)).status, 200);
});

test('host authorizes only the connected agent and honors shellMode, private paths and signature settings', async t => {
  const args = sandbox(t);
  const paths = getPaths(args.homeDir, args.env, args.platform);
  const hits = [];
  const active = Promise.withResolvers();
  const gateway = createHttpServer((req, res) => {
    hits.push(req.url);
    req.resume();
    res.setHeader('content-type', 'application/json');
    if (req.method === 'POST') return active.resolve(res);
    res.writeHead(405).end();
  });
  await listenLoopback(gateway, 0, host);
  t.after(() => new Promise(resolve => gateway.close(resolve)));
  const gatewayPort = gateway.address().port;
  const options = {
    gatewayPort, shellMode: 'all', thoughtSignatureStore: false,
    agentStateFile: null, slotsFile: null, signaturesFile: null,
  };
  args.env.MAGPIE_AGY_BYOM_DRAIN_TIMEOUT_MS = '1250';
  const { bridge, stop } = await startHostRuntime({ ...args, options });
  t.after(stop);
  assert.equal(bridge.config.shellMode, 'all');
  assert.equal(bridge.config.thoughtSignatureStore, false);
  assert.equal(bridge.config.drainTimeoutMs, 1250);
  for (const file of ['agentStateFile', 'slotsFile', 'signaturesFile']) assert.equal(bridge.config[file], paths[file]);
  for (const file of [paths.profilePath, paths.interactiveProfilePath]) assert.match(readFileSync(file, 'utf8'), /env\.sh/);
  const { url } = bridge.getAddress();
  const agentState = async () => (await (await fetch(`${url}/status`)).json()).agentState;
  const count = id => fetch(`${url}/v1internal:countTokens`, {
    method: 'POST', body: JSON.stringify({ model: `magpie/${id}`, request: {} }),
  });
  const gatewayUrl = `http://${host}:${gatewayPort}`;
  const disconnected = { exists: false, enabled: false, connected: false, mode: 'disconnected', modelCount: 0, gatewayUrl };
  assert.deepEqual(await agentState(), disconnected);
  assert.equal((await count('hidden')).status, 400);
  assert.deepEqual(hits, []);
  writeFileSync(paths.agentStateFile, JSON.stringify({
    enabled: true, gatewayUrl, models: [{ id: 'shared', context: 8000, output: 6000 }],
  }));
  assert.deepEqual(await agentState(), { exists: true, enabled: true, connected: true, mode: 'agent', modelCount: 1, gatewayUrl });
  assert.equal((await count('hidden')).status, 400);
  const pending = count('shared');
  const upstream = await active.promise;
  rmSync(paths.agentStateFile);
  assert.deepEqual(await agentState(), disconnected);
  assert.equal((await count('shared')).status, 400);
  assert.deepEqual(hits, ['/v1beta/models/shared:countTokens']);
  args.proc.emit('SIGTERM');
  assert.equal(bridge.server.listening, false);
  const draining = stop();
  assert.equal(stop(), draining);
  upstream.end('{"totalTokens":3}');
  assert.deepEqual(await (await pending).json(), { totalTokens: 3 });
  await draining;

  const reloaded = await startHostRuntime({ ...args, options: { shellMode: 'off' } });
  t.after(reloaded.stop);
  for (const file of [paths.profilePath, paths.interactiveProfilePath, paths.enabledFile]) assert.equal(existsSync(file), false);
});
