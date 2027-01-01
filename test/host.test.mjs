import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  return { proc: new EventEmitter(), stdin: new EventEmitter(), homeDir, env: { SHELL: '/bin/zsh' }, platform: 'linux', port: 0 };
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
    gatewayPort: 4242, requestTimeoutMs: 600000, catalogCacheTtlMs: 1000, autoConfigureShellHook: false,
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
  assert.equal(bridge.config.requestTimeoutMs, 600000);
  assert.equal(bridge.config.catalogCacheTtlMs, 1000);
  assert.deepEqual(calls, [{
    homeDir: args.homeDir, env: args.env, platform: args.platform, host, port, autoConfigureShellHook: false, skipHealthCheck: true,
  }]);
  assert.deepEqual(await (await fetch(`${url}/healthz`)).json(), { ok: true });
});

for (const event of ['end', 'close', 'SIGTERM', 'SIGINT']) {
  test(`${event} releases the port immediately and detaches retirement listeners`, async t => {
    const args = sandbox(t);
    const { bridge, stop } = await startHostRuntime({ ...args, options: { autoConfigureShellHook: false } });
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
  const active = await startHostRuntime({ ...args, options: { autoConfigureShellHook: true } });
  t.after(active.stop);
  assert.match(readFileSync(paths.profilePath, 'utf8'), /magpie-agy-byom\/env\.sh/);
  assert.ok(readFileSync(paths.envShFile, 'utf8').includes(active.bridge.getAddress().url));
  assert.equal(existsSync(paths.enabledFile), true);
  await active.stop();
  assert.equal(existsSync(paths.enabledFile), true, 'a host retirement alone leaves the health guard in place');
  const reloaded = await startHostRuntime({ ...args, options: { autoConfigureShellHook: false } });
  t.after(reloaded.stop);
  assert.equal(readFileSync(paths.profilePath, 'utf8'), original);
  assert.equal(existsSync(paths.enabledFile), false);
  assert.equal(existsSync(paths.settingsPath), false);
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
    assert.equal(setup.autoConfigureShellHook, true);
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
  const args = { ...sandbox(t), platform: 'win32', options: { autoConfigureShellHook: false } };
  const warn = t.mock.method(console, 'warn', () => {});
  let preference;
  const opsModule = {
    syncShellHookPreference(options) { preference = options.autoConfigureShellHook; },
    cleanupWindowsEnvSync() { throw new Error('private-registry-value'); },
  };
  const { bridge, stop } = await startHostRuntime({ ...args, opsModule });
  t.after(stop);
  assert.equal(preference, false);
  args.stdin.emit('end');
  assert.equal(bridge.server.listening, false);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /^Antigravity BYOM /);
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /private-registry-value/);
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
  const options = { gatewayPort: 3426, requestTimeoutMs: 4999, catalogCacheTtlMs: 300001, autoConfigureShellHook: 'false' };
  const { bridge, stop } = await startHostRuntime({ ...args, options, opsModule });
  t.after(stop);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /^Antigravity BYOM /);
  assert.doesNotMatch(warn.mock.calls[0].arguments.join(' '), /private-profile-data/);
  assert.equal(bridge.config.magpieUrl, 'http://127.0.0.1:3425');
  assert.equal(bridge.config.requestTimeoutMs, 120000);
  assert.equal(bridge.config.catalogCacheTtlMs, 15000);
  assert.equal(bridge.config.autoConfigureShellHook, true);
  assert.equal((await fetch(`${bridge.getAddress().url}/healthz`)).status, 200);
});
