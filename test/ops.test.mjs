import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual, promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import {
  applyBridge, cleanupWindowsEnvSync, getPaths, resolveLoginProfile,
  rollbackBridge, runDoctor, syncShellHookPreference,
} from '../src/ops.mjs';
import { agent, connect } from '../plugin/agent.js';
import { startHostRuntime } from '../src/host-runtime.mjs';
import { listenLoopback } from '../src/server.mjs';

const execute = promisify(execFile);
const read = path => readFileSync(path, 'utf8');
const mode = path => statSync(path).mode & 0o777;
const login = '# Existing login hook\n. "$HOME/.config/agy-byom/env.sh"\n';
const settings = {
  appearance: { theme: 'dark' },
  customModelsConfig: {
    unrelated: true,
    customModels: { existing: { label: 'Keep me', modelName: 'gemini-api://existing' } },
  },
};
const settingsText = JSON.stringify(settings, null, 2) + '\n';
const oldEndpoint = 'http://127.0.0.1:24180'; // A literal for comparisons only. Never contacted.

test('the root package registers one host, an agent and a sandboxed settings panel', () => {
  const dir = new URL('../', import.meta.url);
  const { name, main, bin, magpie } = JSON.parse(read(new URL('package.json', dir)));
  assert.equal(name, 'magpie-agy-byom');
  assert.equal(bin[name], './bin/magpie-agy-bridge.mjs');
  assert.equal(bin['magpie-agy-bridge'], bin[name]);
  assert.equal(main, './plugin/host.js');
  assert.equal(magpie.agent, './plugin/agent.js');
  assert.equal(magpie.name, 'Antigravity Bridge');
  assert.equal(Object.hasOwn(magpie, 'page'), false);
  assert.equal(Object.hasOwn(magpie, 'service'), false);
  assert.equal(magpie.permissions?.length ?? 0, 0);
  assert.deepEqual(magpie.options, {
    gatewayPort: 3425, requestTimeoutMs: 120000, catalogCacheTtlMs: 15000, autoConfigureShellHook: true,
  });
  assert.equal(magpie.panels.length, 1);
  const panel = magpie.panels.find(p => p.slot === 'settings');
  assert.equal(panel.file, 'plugin/ui/settings.html');
  assert.equal(panel.title, 'Antigravity Bridge');
  const html = read(new URL(panel.file, dir));
  const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)];
  const sources = scripts.map(([, attributes, code]) => {
    assert.equal(code.trim(), '', 'Magpie disallows inline scripts');
    return /\bsrc=["']([^"']+)["']/i.exec(attributes)?.[1];
  });
  assert.deepEqual(sources, ['_magpie/bridge.js', 'settings.js']);
  assert.match(scripts[1][1], /\bdefer\b/);
  assert.doesNotMatch(html, /\son\w+\s*=|<form\b/i);
  assert.match(html, /id="autoConfigureShellHook"[^>]*type="checkbox"[^>]*checked/);
  assert.match(html, /data-copy="http:\/\/127\.0\.0\.1:3426\/"/);
  assert.match(html, /<html lang="zh-CN">/);
  assert.match(html, /data-en="Auto-configure Antigravity environment">自动配置 Antigravity 环境</);
  assert.match(html, /data-en="Save settings">保存设置</);
  assert.match(html, /data-en="Loading settings…">正在读取设置…</);
  const settingsScript = read(new URL('settings.js', new URL(panel.file, dir)));
  assert.doesNotMatch(settingsScript, /\b(fetch|WebSocket|XMLHttpRequest)\s*\(/);
  for (const api of ['magpie.ready', 'magpie.options.get', 'magpie.options.set', 'magpie.copy']) {
    assert.ok(settingsScript.includes(api));
  }
});

test('settings default to Chinese and follow explicit English locale changes, including live messages', async () => {
  const fields = new Map();
  function getElementById(id) {
    if (!fields.has(id)) fields.set(id, { dataset: {}, addEventListener(event, cb) { this[event] = cb; } });
    return fields.get(id);
  }
  const save = getElementById('save');
  save.textContent = '保存设置';
  save.dataset.en = 'Save settings';
  const document = {
    documentElement: {}, getElementById,
    querySelectorAll: selector => selector === '[data-en]' ? [save] : [],
  };
  let setTheme;
  const magpie = { options: { get: async () => ({}) }, onTheme(cb) { setTheme = cb; } };
  await runInNewContext(read(new URL('../plugin/ui/settings.js', import.meta.url)), { document, magpie });
  assert.equal(document.documentElement.lang, 'zh-CN');
  assert.equal(save.textContent, '保存设置');
  getElementById('fields').input();
  const notice = getElementById('notice');
  assert.equal(notice.textContent, '有未保存的更改');
  for (const lang of ['en', 'zh-CN', 'en-US', 'fr']) {
    setTheme({ lang });
    const english = lang === 'en' || lang === 'en-US';
    assert.equal(document.documentElement.lang, english ? 'en' : 'zh-CN');
    assert.equal(save.textContent, english ? 'Save settings' : '保存设置');
    assert.equal(notice.textContent, english ? 'Unsaved changes' : '有未保存的更改');
  }
});

test('agent keeps its ownership marker through empty catalogs and refills', () => {
  const modelPath = 'customModelsConfig.customModels';
  assert.equal(agent.id, 'antigravity-bridge');
  assert.equal(agent.name, 'Antigravity Bridge');
  assert.equal(agent.config, '~/.gemini/antigravity/settings.json');
  assert.deepEqual(agent.merge, [modelPath]);
  const expected = { magpieAgyBridgeConnected: true, [modelPath]: {} };
  assert.deepEqual(connect(), expected);
  for (const models of [undefined, null, [], [{ id: '../bad' }]]) assert.deepEqual(connect({ models }), expected);
  const id = 'provider-1/auto/demo-2.0-chat';
  const populated = connect({ models: [{ id, name: 'Demo' }] });
  assert.deepEqual(populated, {
    magpieAgyBridgeConnected: true,
    [modelPath]: { [`magpie-plugin/${id}`]: { label: 'Demo (Magpie)', modelName: `gemini-api://http://127.0.0.1:3426/models/${id}` } },
  });
  assert.deepEqual(connect({ models: [] }), expected);
  assert.deepEqual(connect({ models: [{ id, name: 'Demo' }] }), populated);
});

test('agent prefers renamed labels and encodes only URL segments of literal routing IDs', () => {
  const models = [
    { id: 'auto/model.2', label: 'Chosen', magpie_label: 'Gateway', display_name: 'Fallback', name: 'Old' },
    { id: 'group/team A/v1.2+β', magpie_label: 'Team', display_name: 'Fallback', name: 'Old' },
    { id: 'group/team%2Fblue', display_name: 'Blue', name: 'Old' },
    { id: 'plain' },
  ];
  const rows = connect({ models })['customModelsConfig.customModels'];
  const base = 'gemini-api://http://127.0.0.1:3426/models/';
  assert.deepEqual(rows, {
    'magpie-plugin/auto/model.2': { label: 'Chosen (Magpie)', modelName: base + 'auto/model.2' },
    'magpie-plugin/group/team A/v1.2+β': { label: 'Team (Magpie)', modelName: base + 'group/team%20A/v1.2%2B%CE%B2' },
    'magpie-plugin/group/team%2Fblue': { label: 'Blue (Magpie)', modelName: base + 'group/team%252Fblue' },
    'magpie-plugin/plain': { label: 'plain (Magpie)', modelName: base + 'plain' },
  });
});

test('login profile selection respects zsh, bash, sh and an existing zsh profile when SHELL is unset', t => {
  const homeDir = mkdtempSync(join(tmpdir(), 'magpie-profile-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const profile = shell => resolveLoginProfile(homeDir, { SHELL: shell });
  assert.equal(profile('/bin/zsh'), join(homeDir, '.zlogin'));
  assert.equal(profile('/bin/bash'), join(homeDir, '.profile'));
  assert.equal(profile('/bin/sh'), join(homeDir, '.profile'));
  writeFileSync(join(homeDir, '.zlogin'), 'zsh');
  writeFileSync(join(homeDir, '.bash_profile'), 'bash');
  assert.equal(profile(undefined), join(homeDir, '.zlogin'));
  assert.equal(profile('/opt/example/bin/bash'), join(homeDir, '.bash_profile'));
  assert.equal(profile('/bin/sh'), join(homeDir, '.profile'));
  for (const SHELL of ['/bin/zsh', '/bin/bash', '/bin/sh']) {
    const paths = getPaths(homeDir, { SHELL }, 'linux');
    assert.equal(paths.profilePath, profile(SHELL));
    assert.equal(paths.zloginPath, paths.profilePath);
  }
});

test('the shell preference manages one block and backup across reloads, leaving settings alone', async t => {
  for (const [SHELL, file] of [['/bin/zsh', '.zlogin'], ['/bin/bash', '.bash_profile'], ['/bin/sh', '.profile']]) {
    const homeDir = mkdtempSync(join(tmpdir(), 'magpie-preference-'));
    t.after(() => rmSync(homeDir, { recursive: true, force: true }));
    const env = { SHELL };
    const profile = join(homeDir, file);
    writeFileSync(profile, login);
    const paths = getPaths(homeDir, env, 'linux');
    const backup = `${profile}.agy-byom.bak`;
    writeFileSync(backup, 'existing');
    mkdirSync(dirname(paths.settingsPath), { recursive: true });
    writeFileSync(paths.settingsPath, settingsText);
    const inode = statSync(paths.settingsPath).ino;
    const sync = autoConfigureShellHook => syncShellHookPreference({ homeDir, env, platform: 'linux', autoConfigureShellHook });
    await sync(false);
    assert.equal(existsSync(paths.backupsDir), false);
    await sync(true);
    await sync(true);
    assert.equal(readdirSync(paths.backupsDir).length, 1);
    assert.equal(existsSync(paths.enabledFile), true);
    assert.equal(read(profile).split('# >>> magpie-agy-bridge >>>').length, 2);
    await sync(false);
    await sync(false);
    assert.equal(read(profile), login);
    assert.equal(existsSync(paths.enabledFile), false);
    assert.equal(read(backup), 'existing');
    assert.equal(read(paths.settingsPath), settingsText);
    assert.equal(statSync(paths.settingsPath).ino, inode);
  }
});

// Exercise the Windows ownership logic without running PowerShell or reading a real registry.
const absent = { existed: false, value: null, kind: null };
const stringValue = (value, kind = 'REG_SZ') => ({ existed: true, value, kind });
const bridgeValue = stringValue('http://127.0.0.1:3426');

function mockWindows(t, initial = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), 'magpie-windows-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const paths = getPaths(homeDir, {}, 'win32');
  const current = structuredClone(initial);
  const calls = [];
  const journal = () => existsSync(paths.stateFile) ? JSON.parse(read(paths.stateFile)).windowsEnv : undefined;
  const mock = { paths, current, calls, journal };
  function invoke(file, args, options, sync) {
    assert.equal(file.toLowerCase(), 'powershell.exe');
    assert.deepEqual(args.slice(0, 3), ['-NoProfile', '-NonInteractive', '-Command']);
    assert.equal(options.shell, false);
    assert.equal(options.windowsHide, true);
    assert.equal(options.stdio, 'pipe');
    const { action, changes } = JSON.parse(options.env.MAGPIE_BRIDGE_ENV_REQUEST);
    assert.ok(['read', 'apply', 'restore'].includes(action));
    calls.push({ action, sync, script: args.at(-1) });
    if (action === 'apply') assert.ok(journal()?.instanceId, 'record the baseline before writing');
    for (const [name, { expected, target }] of Object.entries(changes ?? {})) {
      assert.ok(['CLOUD_CODE_URL', 'GOOGLE_GEMINI_BASE_URL', 'AICODE_ENDPOINT_URL'].includes(name));
      if (!isDeepStrictEqual(current[name] ?? absent, expected)) continue;
      if (target.existed) current[name] = target;
      else delete current[name];
      mock.afterWrite?.(action, name);
    }
    return JSON.stringify(current);
  }
  mock.options = {
    platform: 'win32', homeDir, instanceId: '11111111-1111-4111-8111-111111111111', skipHealthCheck: true,
    execFileImpl(file, args, options, callback) {
      try { callback(null, invoke(file, args, options, false)); } catch (error) { callback(error); }
    },
    execFileSyncImpl: (file, args, options) => invoke(file, args, options, true),
  };
  return mock;
}

test('Windows journals raw expandable values and absent keys once, then restores them on reload with auto-setup off', async t => {
  const initial = {
    CLOUD_CODE_URL: stringValue('https://%PROFILE%/fixture "x" $(test)', 'REG_EXPAND_SZ'),
    AICODE_ENDPOINT_URL: stringValue(oldEndpoint),
  };
  const { options, current, calls, paths, journal } = mockWindows(t, initial);
  await syncShellHookPreference(options);
  assert.deepEqual(current, { CLOUD_CODE_URL: bridgeValue, GOOGLE_GEMINI_BASE_URL: bridgeValue });
  assert.equal(journal().instanceId, options.instanceId);
  assert.deepEqual(journal().entries.CLOUD_CODE_URL.baseline, initial.CLOUD_CODE_URL);
  assert.deepEqual(journal().entries.GOOGLE_GEMINI_BASE_URL.baseline, absent);
  assert.deepEqual(journal().entries.AICODE_ENDPOINT_URL.baseline, initial.AICODE_ENDPOINT_URL);
  assert.equal(journal().entries.CLOUD_CODE_URL.applied, bridgeValue.value);
  assert.equal(paths.profilePath, null);
  for (const name of ['.profile', '.bash_profile', '.zlogin']) assert.equal(existsSync(join(options.homeDir, name)), false);
  assert.equal(existsSync(paths.settingsPath), false);
  const next = { ...options, instanceId: '22222222-2222-4222-8222-222222222222' };
  await syncShellHookPreference(next);
  assert.equal(journal().instanceId, next.instanceId);
  assert.deepEqual(journal().entries.CLOUD_CODE_URL.baseline, initial.CLOUD_CODE_URL);
  assert.deepEqual(journal().entries.GOOGLE_GEMINI_BASE_URL.baseline, absent);
  cleanupWindowsEnvSync(options); // An old instance cannot tear down the replacement.
  assert.deepEqual(current, { CLOUD_CODE_URL: bridgeValue, GOOGLE_GEMINI_BASE_URL: bridgeValue });
  await syncShellHookPreference({ ...next, autoConfigureShellHook: false });
  assert.deepEqual(current, initial);
  assert.equal(journal(), undefined);
  for (const { script } of calls) assert.ok(!script.includes(initial.CLOUD_CODE_URL.value));
});

test('Windows rollback removes only owned variables and respects changes by another tool', async t => {
  const external = stringValue('https://another.example.test');
  const { options, current, journal } = mockWindows(t, { AICODE_ENDPOINT_URL: external });
  await applyBridge(options);
  assert.deepEqual(current, { AICODE_ENDPOINT_URL: external, CLOUD_CODE_URL: bridgeValue, GOOGLE_GEMINI_BASE_URL: bridgeValue });
  current.GOOGLE_GEMINI_BASE_URL = external;
  await rollbackBridge(options);
  assert.deepEqual(current, { AICODE_ENDPOINT_URL: external, GOOGLE_GEMINI_BASE_URL: external });
  assert.equal(journal(), undefined);
  await rollbackBridge(options);
  assert.deepEqual(current, { AICODE_ENDPOINT_URL: external, GOOGLE_GEMINI_BASE_URL: external });
});

test('synchronous Windows cleanup restores the original values with their exact registry kinds', async t => {
  const initial = { GOOGLE_GEMINI_BASE_URL: stringValue('%ORIGIN%', 'REG_EXPAND_SZ') };
  const { options, current, journal, calls } = mockWindows(t, initial);
  await syncShellHookPreference(options);
  cleanupWindowsEnvSync(options);
  assert.deepEqual(current, initial);
  assert.ok(calls.some(call => call.sync && call.action === 'restore'));
  assert.equal(journal(), undefined);
});

test('a Windows host uses the bound port and restores the environment synchronously on stdin end', async t => {
  const initial = { CLOUD_CODE_URL: stringValue('https://example.test') };
  const { options, current, journal, calls } = mockWindows(t, initial);
  const stdin = new EventEmitter();
  const { bridge, stop } = await startHostRuntime({ ...options, port: 0, proc: new EventEmitter(), stdin });
  t.after(stop);
  const endpoint = stringValue(bridge.getAddress().url);
  assert.deepEqual(current, { CLOUD_CODE_URL: endpoint, GOOGLE_GEMINI_BASE_URL: endpoint });
  assert.ok(journal()?.instanceId);
  stdin.emit('end');
  assert.deepEqual(current, initial);
  assert.equal(journal(), undefined);
  assert.ok(calls.at(-1).sync);
  assert.equal(bridge.server.listening, false);
});

test('Windows dry runs and pre-existing matching variables confer no ownership', async t => {
  const initial = { CLOUD_CODE_URL: bridgeValue };
  const { options, current, journal, calls } = mockWindows(t, initial);
  await applyBridge({ ...options, dryRun: true });
  assert.deepEqual(calls, []);
  assert.equal(journal(), undefined);
  await syncShellHookPreference(options);
  assert.ok(!Object.hasOwn(journal().entries, 'CLOUD_CODE_URL'));
  await rollbackBridge(options);
  assert.deepEqual(current, initial);
});

test('Windows doctor reports stale managed values without returning their contents', async t => {
  const { options, current } = mockWindows(t, { CLOUD_CODE_URL: stringValue('private-fixture') });
  const doctor = healthy => runDoctor({
    ...options,
    fetchImpl: async url => url.endsWith('/healthz')
      ? Response.json({ ok: healthy }, { status: healthy ? 200 : 503 })
      : Response.json({ data: [] }),
  });
  await syncShellHookPreference(options);
  const running = await doctor(true);
  assert.equal(running.platform, 'win32');
  assert.equal(running.windowsEnvApplied, true);
  assert.equal(running.windowsEnvStale, false);
  assert.equal((await doctor(false)).windowsEnvStale, true);
  current.CLOUD_CODE_URL = stringValue('external-fixture');
  const changed = await doctor(true);
  assert.equal(changed.windowsEnvApplied, false);
  assert.equal(changed.windowsEnvStale, true);
  assert.doesNotMatch(JSON.stringify([running, changed]), /private-fixture|external-fixture/);
  await rollbackBridge(options);
  assert.equal((await doctor(false)).windowsEnvStale, false);
});

test('Windows rollback recovers both endpoints after a port change is interrupted between writes', async t => {
  const initial = { CLOUD_CODE_URL: stringValue('%ORIGINAL%', 'REG_EXPAND_SZ') };
  const fixture = mockWindows(t, initial);
  await syncShellHookPreference(fixture.options);
  fixture.afterWrite = action => { if (action === 'apply') throw new Error('Interrupted update'); };
  await assert.rejects(syncShellHookPreference({ ...fixture.options, port: 4567 }));
  const endpoints = Object.values(fixture.current).map(entry => entry.value).sort();
  assert.deepEqual(endpoints, [bridgeValue.value, 'http://127.0.0.1:4567']);
  fixture.afterWrite = undefined;
  await rollbackBridge(fixture.options);
  assert.deepEqual(fixture.current, initial);
  assert.equal(fixture.journal(), undefined);
});

test('Windows keeps a recovery journal when restoration is interrupted', async t => {
  const fixture = mockWindows(t);
  await syncShellHookPreference(fixture.options);
  fixture.afterWrite = action => { if (action === 'restore') throw new Error('Interrupted write'); };
  assert.throws(() => cleanupWindowsEnvSync(fixture.options));
  assert.ok(fixture.journal()?.instanceId);
  fixture.afterWrite = undefined;
  await rollbackBridge(fixture.options);
  assert.deepEqual(fixture.current, {});
  assert.equal(fixture.journal(), undefined);
});

async function serve(t, handler) {
  const server = createServer(handler);
  await listenLoopback(server, 0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

async function sandbox(t) {
  const homeDir = mkdtempSync(join(tmpdir(), 'magpie-bridge-test-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const paths = getPaths(homeDir, process.env, 'linux');
  assert.equal(paths.bridgeDir, join(homeDir, '.config', 'magpie-agy-bridge'));
  assert.equal(paths.zloginPath, paths.profilePath);
  assert.equal(paths.settingsPath, join(homeDir, '.gemini', 'antigravity', 'settings.json'));
  mkdirSync(dirname(paths.settingsPath), { recursive: true });
  writeFileSync(paths.zloginPath, login);
  writeFileSync(paths.settingsPath, settingsText);
  const existingBackups = [join(homeDir, '.agy-byom.bak'), `${paths.zloginPath}.agy-byom.bak`, `${paths.settingsPath}.agy-byom.bak`];
  for (const path of existingBackups) writeFileSync(path, 'original backup');
  const checkBackups = () => {
    for (const path of existingBackups) assert.equal(read(path), 'original backup');
  };

  const health = { ok: true };
  const port = await serve(t, (req, res) => {
    if (req.url !== '/healthz') return res.writeHead(404).end();
    res.writeHead(health.ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify(health));
  });
  const gatewayPort = await serve(t, (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') {
      return res.end(JSON.stringify({ data: [
        { id: 'provider/test', display_name: 'Demo', reasoning_levels: ['high', 'max'] },
        { id: 'provider/second', display_name: 'Second' },
      ] }));
    }
    res.writeHead(404).end();
  });
  const magpieUrl = `http://127.0.0.1:${gatewayPort}`;
  const options = { homeDir, platform: 'linux', port, magpieUrl, syncSettings: true, skipHealthCheck: true };
  return { homeDir, paths, options, health, checkBackups, bridgeUrl: `http://127.0.0.1:${port}` };
}

// Source only our generated hook, with no interactive shell, startup files or inherited credentials.
async function resolveEnvironment({ homeDir, paths }, resolving = '1', aiCode = oldEndpoint) {
  const { stdout } = await execute('sh', ['-c', `
    . "$1"
    printf '%s\\n' "$CLOUD_CODE_URL" "$GOOGLE_GEMINI_BASE_URL" "\${AICODE_ENDPOINT_URL-unset}"
  `, 'test-hook', paths.envShFile], {
    cwd: homeDir, timeout: 3000,
    env: {
      HOME: homeDir, PATH: process.env.PATH, ANTIGRAVITY_RESOLVING_ENVIRONMENT: resolving,
      CLOUD_CODE_URL: 'previous-cloud', GOOGLE_GEMINI_BASE_URL: 'previous-gemini', AICODE_ENDPOINT_URL: aiCode,
    },
  });
  return stdout.trimEnd().split('\n');
}

test('native takeover skips CLI sync even when empty, installs the hook and appears in doctor', async t => {
  const { options, paths, homeDir } = await sandbox(t);
  const native = JSON.stringify({ ...settings, magpieAgyBridgeConnected: true });
  writeFileSync(paths.settingsPath, native);
  const inode = statSync(paths.settingsPath).ino;
  const calls = [];
  const fetchImpl = async url => { calls.push(url); throw new Error('No catalog needed'); };
  for (const dryRun of [true, false]) {
    const result = await applyBridge({ ...options, dryRun, fetchImpl });
    assert.equal(result.applied, !dryRun);
    assert.equal(result.settingsUpdated, false);
    assert.equal(result.settingsSkippedReason, 'managed-by-magpie-native-takeover');
    assert.deepEqual(result.managedModelKeys, []);
    assert.equal(existsSync(paths.enabledFile), !dryRun);
    assert.equal(read(paths.settingsPath), native);
  }
  assert.deepEqual(calls, []);
  const doctor = await runDoctor(options);
  assert.equal(doctor.magpieNativeTakeover, true);
  assert.equal(doctor.zloginHook, true);
  await rollbackBridge({ platform: 'linux', homeDir, restoreBackup: true });
  assert.equal(read(paths.zloginPath), login);
  assert.equal(read(paths.settingsPath), native);
  assert.equal(statSync(paths.settingsPath).ino, inode);
});

test('native takeover defers rollback of prior CLI rows until disconnect', async t => {
  const { options, paths, homeDir } = await sandbox(t);
  const { managedModelKeys } = await applyBridge(options);
  const previous = read(paths.settingsPath);
  const native = JSON.parse(previous);
  native.magpieAgyBridgeConnected = true;
  const rows = connect({ models: [{ id: 'provider/test', label: 'Renamed' }] })['customModelsConfig.customModels'];
  Object.assign(native.customModelsConfig.customModels, rows);
  const text = JSON.stringify(native);
  writeFileSync(paths.settingsPath, text);
  const applied = await applyBridge(options);
  assert.equal(applied.settingsUpdated, false);
  assert.equal(read(paths.settingsPath), text);
  for (const dryRun of [true, false]) {
    const result = await rollbackBridge({ platform: 'linux', homeDir, restoreBackup: true, dryRun });
    assert.equal(result.settingsRestored, false);
    assert.equal(result.settingsSkippedReason, 'managed-by-magpie-native-takeover');
    assert.deepEqual(result.removedModelKeys, []);
    assert.equal(read(paths.settingsPath), text);
  }
  assert.equal(read(paths.zloginPath), login);
  assert.ok(!existsSync(paths.enabledFile));
  // Simulate Magpie restoring the original values of its own merged keys.
  writeFileSync(paths.settingsPath, previous);
  const result = await rollbackBridge({ platform: 'linux', homeDir });
  assert.deepEqual(result.removedModelKeys, managedModelKeys);
  assert.deepEqual(JSON.parse(read(paths.settingsPath)), settings);
  assert.ok(!existsSync(paths.stateFile));
});

test('a takeover during catalog fetch cannot be overwritten by a stale CLI sync', async t => {
  const { options, paths } = await sandbox(t);
  const native = JSON.stringify({ ...settings, magpieAgyBridgeConnected: true });
  const fetchImpl = async () => {
    writeFileSync(paths.settingsPath, native);
    return Response.json({ data: [{ id: 'late' }] });
  };
  await assert.rejects(applyBridge({ ...options, fetchImpl }), /Concurrent edit of settings\.json/);
  assert.equal(read(paths.settingsPath), native);
  assert.equal(read(paths.zloginPath), login);
  assert.ok(!existsSync(paths.enabledFile));
});

test('a hook-only apply during takeover preserves the original CLI rollback baseline', async t => {
  const { options, homeDir, paths } = await sandbox(t);
  rmSync(paths.settingsPath);
  await applyBridge(options);
  const installed = read(paths.settingsPath);
  const native = JSON.stringify({ ...JSON.parse(installed), magpieAgyBridgeConnected: true });
  writeFileSync(paths.settingsPath, native);
  await applyBridge({ ...options, syncSettings: false });
  await applyBridge(options);
  await rollbackBridge({ platform: 'linux', homeDir, restoreBackup: true });
  assert.equal(read(paths.settingsPath), native);
  writeFileSync(paths.settingsPath, installed); // Simulate a clean Magpie disconnect.
  await rollbackBridge({ platform: 'linux', homeDir, restoreBackup: true });
  assert.ok(!existsSync(paths.settingsPath));
});

test('doctor reports unknown takeover for malformed settings without exposing their contents', async t => {
  const { options, paths } = await sandbox(t);
  const malformed = '{"private-fixture":';
  writeFileSync(paths.settingsPath, malformed);
  const result = await runDoctor(options);
  assert.equal(result.magpieNativeTakeover, null);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
  await assert.rejects(applyBridge(options), /Expected a JSON object in settings\.json/);
  assert.equal(read(paths.settingsPath), malformed);
});

test('apply keeps private snapshots and repeated sync rolls back only managed edits', async t => {
  const { homeDir, paths, options, checkBackups, bridgeUrl } = await sandbox(t);
  const first = await applyBridge(options);
  assert.equal(first.applied, true);
  assert.equal(dirname(first.backupDir), paths.backupsDir);
  if (process.platform !== 'win32') assert.equal(mode(first.backupDir), 0o700);
  for (const [name, text] of [[basename(paths.profilePath), login], ['settings.json', settingsText]]) {
    const file = join(first.backupDir, name);
    if (process.platform !== 'win32') assert.equal(mode(file), 0o600);
    assert.equal(read(file), text);
  }
  if (process.platform !== 'win32') {
    assert.equal(mode(paths.envShFile), 0o600);
    assert.equal(mode(paths.enabledFile), 0o600);
  }
  assert.match(read(paths.envShFile), /ANTIGRAVITY_RESOLVING_ENVIRONMENT/);
  assert.match(read(paths.envShFile), /\/healthz/);
  assert.match(read(paths.envShFile), /AICODE_ENDPOINT_URL/);
  checkBackups();
  const initialLogin = read(paths.zloginPath);
  assert.ok(initialLogin.startsWith(login));
  assert.match(initialLogin, /magpie-agy-bridge\/env\.sh/);
  const second = await applyBridge(options);
  assert.notEqual(first.backupDir, second.backupDir);
  assert.equal(read(paths.zloginPath), initialLogin);
  assert.equal(initialLogin.split('# >>> magpie-agy-bridge >>>').length, 2);
  assert.equal(initialLogin.split('# <<< magpie-agy-bridge <<<').length, 2);
  const edited = JSON.parse(read(paths.settingsPath));
  assert.deepEqual(edited.appearance, settings.appearance);
  assert.equal(edited.customModelsConfig.unrelated, true);
  const entries = edited.customModelsConfig.customModels;
  assert.deepEqual(entries.existing, settings.customModelsConfig.customModels.existing);
  assert.ok(first.managedModelKeys.length >= 2);
  assert.deepEqual(Object.keys(entries).sort(), ['existing', ...first.managedModelKeys].sort());
  for (const key of first.managedModelKeys) assert.ok(entries[key].modelName.includes(bridgeUrl));
  checkBackups();

  // Edits made after activation must survive a rollback.
  edited.appearance.theme = 'light';
  entries.later = { label: 'Added later', modelName: 'gemini-api://later' };
  writeFileSync(paths.settingsPath, JSON.stringify(edited));
  writeFileSync(paths.zloginPath, `${initialLogin}\n# user edit\n`);
  await rollbackBridge({ platform: 'linux', homeDir });
  assert.ok(!existsSync(paths.enabledFile));
  const restoredLogin = read(paths.zloginPath);
  assert.ok(restoredLogin.startsWith(login));
  assert.match(restoredLogin, /# user edit/);
  assert.doesNotMatch(restoredLogin, /magpie-agy-bridge/);
  for (const key of first.managedModelKeys) delete entries[key];
  assert.deepEqual(JSON.parse(read(paths.settingsPath)), edited);
  checkBackups();
});

test('the hook requires app resolution, enabled flag and a healthy bridge, and scopes the AICode override', {
  skip: process.platform === 'win32' && 'requires a POSIX shell',
}, async t => {
  const box = await sandbox(t);
  const { options, health, paths } = box;
  await applyBridge({ ...options, syncSettings: false });
  const untouched = ['previous-cloud', 'previous-gemini', oldEndpoint];
  const active = [box.bridgeUrl, box.bridgeUrl];
  assert.deepEqual(await resolveEnvironment(box, '0'), untouched);
  assert.deepEqual(await resolveEnvironment(box), [...active, 'unset']);
  for (const custom of ['https://aicode.googleapis.com', 'http://127.0.0.1:24181']) {
    assert.deepEqual(await resolveEnvironment(box, '1', custom), [...active, custom]);
  }
  health.ok = false;
  assert.deepEqual(await resolveEnvironment(box), untouched);
  health.ok = true;
  rmSync(paths.enabledFile);
  assert.deepEqual(await resolveEnvironment(box), untouched);
  assert.equal(read(paths.settingsPath), settingsText);
});

test('doctor only observes state and exact rollback uses the first snapshot across repeated installs', async t => {
  const { homeDir, paths, options } = await sandbox(t);
  const before = await runDoctor(options);
  assert.equal(before.bridgeReachable, true);
  assert.equal(before.magpieReachable, true);
  assert.equal(before.modelCount, 2);
  assert.equal(before.magpieNativeTakeover, false);
  assert.equal(before.enabled, false);
  assert.equal(before.zloginHook, false);
  assert.ok(!existsSync(paths.bridgeDir));
  await applyBridge(options);
  await applyBridge(options);
  const after = await runDoctor(options);
  assert.equal(after.enabled, true);
  assert.equal(after.zloginHook, true);
  await rollbackBridge({ platform: 'linux', homeDir, dryRun: true });
  assert.ok(existsSync(paths.enabledFile));
  await rollbackBridge({ platform: 'linux', homeDir, restoreBackup: true });
  assert.equal(read(paths.zloginPath), login);
  assert.equal(read(paths.settingsPath), settingsText);
});

for (const refill of [false, true]) {
  test(`exact rollback restores settings bytes or absence after an empty catalog${refill ? ' and refill' : ''}`, async t => {
    for (const original of [null, '{ "theme" : "custom" }\n']) {
      const { homeDir, paths, options } = await sandbox(t);
      if (original === null) rmSync(paths.settingsPath);
      else writeFileSync(paths.settingsPath, original);
      const sync = data => applyBridge({ ...options, fetchImpl: async () => Response.json({ data }) });
      assert.equal((await sync([{ id: 'one.2' }])).managedModelKeys.length, 1);
      assert.equal((await sync([])).managedModelKeys.length, 0);
      if (refill) assert.equal((await sync([{ id: 'second' }])).managedModelKeys.length, 1);
      await rollbackBridge({ platform: 'linux', homeDir, restoreBackup: true });
      if (original === null) assert.ok(!existsSync(paths.settingsPath));
      else assert.equal(read(paths.settingsPath), original);
    }
  });
}

test('an empty catalog preserves unrelated settings edits during rollback', async t => {
  const { homeDir, paths, options } = await sandbox(t);
  writeFileSync(paths.settingsPath, '{"theme":"dark"}');
  await applyBridge(options);
  const edited = JSON.parse(read(paths.settingsPath));
  edited.theme = 'light';
  writeFileSync(paths.settingsPath, JSON.stringify(edited));
  await applyBridge({ ...options, fetchImpl: async () => Response.json({ data: [] }) });
  await rollbackBridge({ platform: 'linux', homeDir, restoreBackup: true });
  assert.deepEqual(JSON.parse(read(paths.settingsPath)), { theme: 'light' });
});

test('rollback respects manual edits even to a previously managed model', async t => {
  const { homeDir, paths, options } = await sandbox(t);
  const { managedModelKeys } = await applyBridge(options);
  const edited = JSON.parse(read(paths.settingsPath));
  const [changed, other] = managedModelKeys;
  edited.customModelsConfig.customModels[changed].label = 'Personal label';
  writeFileSync(paths.settingsPath, JSON.stringify(edited));
  await rollbackBridge({ platform: 'linux', homeDir, restoreBackup: true });
  const { customModels } = JSON.parse(read(paths.settingsPath)).customModelsConfig;
  assert.equal(customModels[changed].label, 'Personal label');
  assert.ok(!Object.hasOwn(customModels, other));
});

test('dry run and failed health check leave login, settings and backups untouched', async t => {
  const { options, paths, health, checkBackups } = await sandbox(t);
  health.ok = false;
  await applyBridge({ ...options, dryRun: true, skipHealthCheck: false });
  await assert.rejects(applyBridge({ ...options, skipHealthCheck: false }));
  assert.equal(read(paths.zloginPath), login);
  assert.equal(read(paths.settingsPath), settingsText);
  assert.ok(!existsSync(paths.enabledFile));
  assert.ok(!existsSync(paths.backupsDir));
  checkBackups();
});
