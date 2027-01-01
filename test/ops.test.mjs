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
const agyByomEndpoint = 'http://127.0.0.1:24180'; // minhdevtry/agy-byom fixture. Never contacted.

test('the root package registers one host, an agent and a sandboxed settings panel', () => {
  const dir = new URL('../', import.meta.url);
  const { name, main, bin, scripts: commands, magpie } = JSON.parse(read(new URL('package.json', dir)));
  assert.equal(name, 'magpie-agy-byom');
  assert.deepEqual(bin, { [name]: `./bin/${name}.mjs` });
  assert.equal(commands.start, `node ${bin[name]} start`);
  assert.ok(existsSync(new URL(bin[name], dir)));
  assert.equal(main, './plugin/host.js');
  assert.equal(magpie.agent, './plugin/agent.js');
  assert.equal(magpie.name, name);
  assert.equal(agent.id, name);
  assert.equal(agent.name, name);
  assert.equal(Object.hasOwn(magpie, 'page'), false);
  assert.equal(Object.hasOwn(magpie, 'service'), false);
  assert.equal(magpie.permissions?.length ?? 0, 0);
  assert.deepEqual(magpie.options, {
    gatewayPort: 3425, requestTimeoutMs: 120000, catalogCacheTtlMs: 15000, autoConfigureShellHook: true,
  });
  assert.equal(magpie.panels.length, 1);
  const panel = magpie.panels.find(p => p.slot === 'settings');
  assert.equal(panel.file, 'plugin/ui/settings.html');
  assert.equal(panel.title, magpie.name);
  assert.equal(panel.titles.zh, magpie.name);
  const html = read(new URL(panel.file, dir));
  assert.match(html, /<title data-en="magpie-agy-byom settings">magpie-agy-byom 设置<\/title>/);
  assert.match(html, /<h2>magpie-agy-byom<\/h2>/);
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

test('CLI help identifies the plugin and its command', async () => {
  const { stdout } = await execute(process.execPath, ['./bin/magpie-agy-byom.mjs', 'help', '--json'], {
    cwd: new URL('../', import.meta.url),
  });
  const { help } = JSON.parse(stdout);
  assert.match(help, /^magpie-agy-byom 命令行工具/);
  assert.match(help, /magpie-agy-byom <命令> \[选项\]/);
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
  const port = { id: 'gatewayPort', min: '1024', max: '65535', defaultValue: '3425', focus() {} };
  const document = {
    documentElement: {}, getElementById,
    querySelectorAll: selector => selector === '[data-en]' ? [save] : [port],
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
  port.valueAsNumber = 3426;
  await save.click();
  assert.equal(notice.dataset.error, 'true');
  assert.match(notice.textContent, /端口 3426 由 magpie-agy-byom 使用/);
  setTheme({ lang: 'en' });
  assert.match(notice.textContent, /Port 3426 is reserved for magpie-agy-byom/);
});

test('agent keeps its ownership marker through empty catalogs and refills', () => {
  const modelPath = 'customModelsConfig.customModels';
  assert.equal(agent.config, '~/.gemini/antigravity/settings.json');
  assert.deepEqual(agent.merge, [modelPath]);
  const expected = { magpieAgyByomConnected: true, [modelPath]: {} };
  assert.deepEqual(connect(), expected);
  for (const models of [undefined, null, [], [{ id: '../bad' }]]) assert.deepEqual(connect({ models }), expected);
  const id = 'provider-1/auto/demo-2.0-chat';
  const populated = connect({ models: [{ id, name: 'Demo' }] });
  assert.deepEqual(populated, {
    magpieAgyByomConnected: true,
    [modelPath]: { [`magpie-agy-byom/${id}`]: { label: 'Demo (Magpie)', modelName: `gemini-api://http://127.0.0.1:3426/models/${id}` } },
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
    'magpie-agy-byom/auto/model.2': { label: 'Chosen (Magpie)', modelName: base + 'auto/model.2' },
    'magpie-agy-byom/group/team A/v1.2+β': { label: 'Team (Magpie)', modelName: base + 'group/team%20A/v1.2%2B%CE%B2' },
    'magpie-agy-byom/group/team%2Fblue': { label: 'Blue (Magpie)', modelName: base + 'group/team%252Fblue' },
    'magpie-agy-byom/plain': { label: 'plain (Magpie)', modelName: base + 'plain' },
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
    assert.equal((await sync(true)).profileUpdated, true);
    assert.equal((await sync(true)).profileUpdated, false);
    assert.equal(readdirSync(paths.backupsDir).length, 1);
    assert.equal(existsSync(paths.enabledFile), true);
    assert.equal(read(profile).split('# >>> magpie-agy-byom >>>').length, 2);
    env.SHELL = file === '.profile' ? '/bin/zsh' : '/bin/sh';
    const moved = resolveLoginProfile(homeDir, env);
    await sync(true);
    assert.equal(read(profile), login);
    assert.match(read(moved), /# >>> magpie-agy-byom >>>/);
    assert.equal((await sync(false)).profileRestored, true);
    assert.equal(existsSync(moved), false);
    assert.equal((await sync(false)).rolledBack, false);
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
const localKeyValue = stringValue('magpie-agy-byom-local');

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
    assert.match(args.at(-1), /\$env:MAGPIE_AGY_BYOM_ENV_REQUEST\b/);
    const { action, changes } = JSON.parse(options.env.MAGPIE_AGY_BYOM_ENV_REQUEST);
    assert.ok(['read', 'apply', 'restore'].includes(action));
    calls.push({ action, sync, script: args.at(-1) });
    if (action === 'apply') assert.ok(journal()?.instanceId, 'record the baseline before writing');
    for (const [name, { expected, target }] of Object.entries(changes ?? {})) {
      assert.ok(['CLOUD_CODE_URL', 'GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY', 'AICODE_ENDPOINT_URL'].includes(name));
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
    AICODE_ENDPOINT_URL: stringValue(agyByomEndpoint),
  };
  const { options, current, calls, paths, journal } = mockWindows(t, initial);
  await syncShellHookPreference(options);
  assert.deepEqual(current, { CLOUD_CODE_URL: bridgeValue, GOOGLE_GEMINI_BASE_URL: bridgeValue, GEMINI_API_KEY: localKeyValue });
  assert.equal(journal().instanceId, options.instanceId);
  assert.deepEqual(journal().entries.CLOUD_CODE_URL.baseline, initial.CLOUD_CODE_URL);
  assert.deepEqual(journal().entries.GOOGLE_GEMINI_BASE_URL.baseline, absent);
  assert.deepEqual(journal().entries.GEMINI_API_KEY.baseline, absent);
  assert.deepEqual(journal().entries.AICODE_ENDPOINT_URL.baseline, initial.AICODE_ENDPOINT_URL);
  assert.equal(journal().entries.CLOUD_CODE_URL.applied, bridgeValue.value);
  assert.equal(paths.profilePath, null);
  for (const name of ['.profile', '.bash_profile', '.zlogin']) assert.equal(existsSync(join(options.homeDir, name)), false);
  assert.equal(existsSync(paths.settingsPath), false);
  const next = { ...options, port: 4567, instanceId: '22222222-2222-4222-8222-222222222222' };
  await syncShellHookPreference(next);
  assert.equal(journal().instanceId, next.instanceId);
  assert.equal(journal().entries.CLOUD_CODE_URL.previousApplied, undefined);
  assert.deepEqual(journal().entries.CLOUD_CODE_URL.baseline, initial.CLOUD_CODE_URL);
  assert.deepEqual(journal().entries.GOOGLE_GEMINI_BASE_URL.baseline, absent);
  cleanupWindowsEnvSync(options); // Only the active instance owns the environment.
  const replacement = stringValue('http://127.0.0.1:4567');
  assert.deepEqual(current, { CLOUD_CODE_URL: replacement, GOOGLE_GEMINI_BASE_URL: replacement, GEMINI_API_KEY: localKeyValue });
  await syncShellHookPreference({ ...next, autoConfigureShellHook: false });
  assert.deepEqual(current, initial);
  assert.equal(journal(), undefined);
  for (const { script } of calls) assert.ok(!script.includes(initial.CLOUD_CODE_URL.value));
});

test('Windows rollback removes only owned variables and respects changes by another tool', async t => {
  const external = stringValue('https://another.example.test');
  const { options, current, journal } = mockWindows(t, { AICODE_ENDPOINT_URL: external });
  await applyBridge(options);
  assert.deepEqual(current, { AICODE_ENDPOINT_URL: external, CLOUD_CODE_URL: bridgeValue, GOOGLE_GEMINI_BASE_URL: bridgeValue, GEMINI_API_KEY: localKeyValue });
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
  assert.deepEqual(current, { CLOUD_CODE_URL: endpoint, GOOGLE_GEMINI_BASE_URL: endpoint, GEMINI_API_KEY: localKeyValue });
  assert.ok(journal()?.instanceId);
  stdin.emit('end');
  assert.deepEqual(current, initial);
  assert.equal(journal(), undefined);
  assert.ok(calls.at(-1).sync);
  assert.equal(bridge.server.listening, false);
});

test('Windows dry runs and pre-existing matching variables confer no ownership', async t => {
  const initial = { CLOUD_CODE_URL: bridgeValue, GEMINI_API_KEY: stringValue('user-existing-key') };
  const { options, current, journal, calls } = mockWindows(t, initial);
  await applyBridge({ ...options, dryRun: true });
  assert.deepEqual(calls, []);
  assert.equal(journal(), undefined);
  await syncShellHookPreference(options);
  assert.ok(!Object.hasOwn(journal().entries, 'CLOUD_CODE_URL'));
  assert.ok(!Object.hasOwn(journal().entries, 'GEMINI_API_KEY'));
  assert.deepEqual(current.GEMINI_API_KEY, initial.GEMINI_API_KEY);
  const count = calls.length;
  assert.equal((await rollbackBridge({ ...options, dryRun: true })).rolledBack, false);
  assert.equal(calls.length, count);
  assert.ok(journal());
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
  const endpoints = [fixture.current.CLOUD_CODE_URL.value, fixture.current.GOOGLE_GEMINI_BASE_URL.value].sort();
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
  const homeDir = mkdtempSync(join(tmpdir(), 'magpie-agy-byom-test-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const env = { SHELL: '/bin/sh' };
  const paths = getPaths(homeDir, env, 'linux');
  assert.equal(paths.bridgeDir, join(homeDir, '.config', 'magpie-agy-byom'));
  assert.equal(paths.settingsPath, join(homeDir, '.gemini', 'antigravity', 'settings.json'));
  mkdirSync(dirname(paths.settingsPath), { recursive: true });
  writeFileSync(paths.profilePath, login);
  writeFileSync(paths.settingsPath, settingsText);
  const existingBackups = [join(homeDir, '.agy-byom.bak'), `${paths.profilePath}.agy-byom.bak`, `${paths.settingsPath}.agy-byom.bak`];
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
  const options = { homeDir, env, platform: 'linux', port, magpieUrl, skipHealthCheck: true };
  return { homeDir, paths, options, health, checkBackups, bridgeUrl: `http://127.0.0.1:${port}` };
}

// Source only our generated hook, with no interactive shell, startup files or inherited credentials.
async function resolveEnvironment({ homeDir, paths }, resolving = '1', aiCode = agyByomEndpoint, apiKey = '') {
  const { stdout } = await execute('sh', ['-c', `
    . "$1"
    printf '%s\\n' "$CLOUD_CODE_URL" "$GOOGLE_GEMINI_BASE_URL" "\${AICODE_ENDPOINT_URL-unset}" "\${GEMINI_API_KEY-unset}"
  `, 'test-hook', paths.envShFile], {
    cwd: homeDir, timeout: 3000,
    env: {
      HOME: homeDir, PATH: process.env.PATH, ANTIGRAVITY_RESOLVING_ENVIRONMENT: resolving,
      CLOUD_CODE_URL: 'previous-cloud', GOOGLE_GEMINI_BASE_URL: 'previous-gemini', AICODE_ENDPOINT_URL: aiCode,
      ...(apiKey !== undefined ? { GEMINI_API_KEY: apiKey } : {}),
    },
  });
  return stdout.slice(0, -1).split('\n');
}

test('doctor reports corrupt settings without disclosure and environment changes leave them untouched', async t => {
  const { options, paths } = await sandbox(t);
  const malformed = '{"private-fixture":';
  writeFileSync(paths.settingsPath, malformed);
  const inode = statSync(paths.settingsPath).ino;
  const result = await runDoctor(options);
  assert.equal(result.settingsPresent, true);
  assert.equal(result.magpieNativeTakeover, null);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
  assert.ok(!existsSync(paths.bridgeDir));
  await applyBridge(options);
  await rollbackBridge(options);
  assert.equal(read(paths.settingsPath), malformed);
  assert.equal(statSync(paths.settingsPath).ino, inode);
});

test('apply reuses a private profile backup and rollback preserves later edits', async t => {
  const { paths, options, checkBackups } = await sandbox(t);
  const first = await applyBridge(options);
  assert.equal(first.applied, true);
  assert.equal(dirname(first.backupDir), paths.backupsDir);
  assert.deepEqual(readdirSync(first.backupDir).sort(), [basename(paths.profilePath), 'state.json']);
  const profileBackup = join(first.backupDir, basename(paths.profilePath));
  assert.equal(read(profileBackup), login);
  if (process.platform !== 'win32') {
    assert.equal(mode(first.backupDir), 0o700);
    for (const path of [profileBackup, join(first.backupDir, 'state.json'), paths.envShFile, paths.enabledFile, paths.stateFile]) {
      assert.equal(mode(path), 0o600);
    }
  }
  assert.match(read(paths.envShFile), /ANTIGRAVITY_RESOLVING_ENVIRONMENT/);
  assert.match(read(paths.envShFile), /\/healthz/);
  assert.match(read(paths.envShFile), /AICODE_ENDPOINT_URL/);
  checkBackups();
  const initialLogin = read(paths.profilePath);
  assert.ok(initialLogin.startsWith(login));
  assert.match(initialLogin, /magpie-agy-byom\/env\.sh/);
  assert.equal(initialLogin.split('# >>> magpie-agy-byom >>>').length, 2);
  assert.equal(initialLogin.split('# <<< magpie-agy-byom <<<').length, 2);
  const second = await applyBridge({ ...options, port: 4567 });
  assert.equal(second.backupDir, null);
  assert.match(read(paths.envShFile), /127\.0\.0\.1:4567/);
  assert.deepEqual(readdirSync(paths.backupsDir), [basename(first.backupDir)]);
  assert.equal(read(paths.profilePath), initialLogin);
  writeFileSync(paths.profilePath, `${initialLogin}\n# user edit\n`);
  await rollbackBridge({ ...options, restoreBackup: true });
  assert.ok(!existsSync(paths.enabledFile));
  assert.ok(!existsSync(paths.stateFile));
  assert.equal(read(paths.profilePath), `${login}\n# user edit\n`);
  assert.equal(read(paths.settingsPath), settingsText);
  checkBackups();
});

test('the login hook clears only the agy-byom AICode URL during a healthy, enabled Antigravity startup', {
  skip: process.platform === 'win32' && 'requires a POSIX shell',
}, async t => {
  const box = await sandbox(t);
  const { options, health, paths } = box;
  await applyBridge(options);
  const untouched = ['previous-cloud', 'previous-gemini', agyByomEndpoint, ''];
  const active = [box.bridgeUrl, box.bridgeUrl];
  assert.deepEqual(await resolveEnvironment(box, '0'), untouched);
  assert.deepEqual(await resolveEnvironment(box), [...active, 'unset', 'magpie-agy-byom-local']);
  assert.deepEqual(await resolveEnvironment(box, '1', agyByomEndpoint, 'user-custom-key'), [...active, 'unset', 'user-custom-key']);
  for (const custom of ['https://aicode.googleapis.com', 'http://127.0.0.1:24181', `${agyByomEndpoint}/`]) {
    assert.deepEqual(await resolveEnvironment(box, '1', custom), [...active, custom, 'magpie-agy-byom-local']);
  }
  health.ok = false;
  assert.deepEqual(await resolveEnvironment(box), untouched);
  health.ok = true;
  rmSync(paths.enabledFile);
  assert.deepEqual(await resolveEnvironment(box), untouched);
  assert.equal(read(paths.settingsPath), settingsText);
});

test('doctor detects native ownership even with no models and rollback verifies the original profile snapshot', async t => {
  const { paths, options } = await sandbox(t);
  const before = await runDoctor(options);
  assert.equal(before.bridgeReachable, true);
  assert.equal(before.magpieReachable, true);
  assert.equal(before.modelCount, 2);
  assert.equal(before.magpieNativeTakeover, false);
  assert.equal(before.enabled, false);
  assert.equal(before.profileHook, false);
  assert.ok(!existsSync(paths.bridgeDir));

  const native = JSON.stringify({ magpieAgyByomConnected: true, customModelsConfig: { customModels: {} } });
  writeFileSync(paths.settingsPath, native);
  const inode = statSync(paths.settingsPath).ino;
  const { backupDir } = await applyBridge(options);
  await applyBridge(options);
  const after = await runDoctor(options);
  assert.equal(after.magpieNativeTakeover, true);
  assert.equal(after.enabled, true);
  assert.equal(after.profileHook, true);
  assert.equal((await rollbackBridge({ ...options, dryRun: true })).rolledBack, false);
  assert.ok(existsSync(paths.enabledFile));

  const backup = join(backupDir, basename(paths.profilePath));
  writeFileSync(backup, 'corrupt');
  const restore = () => rollbackBridge({ ...options, restoreBackup: true });
  await assert.rejects(restore(), /Backup checksum mismatch/);
  assert.ok(!existsSync(paths.enabledFile));
  assert.ok(existsSync(paths.stateFile));
  writeFileSync(backup, login);
  assert.equal((await restore()).profileRestored, true);
  assert.equal(read(paths.profilePath), login);
  assert.equal(read(paths.settingsPath), native);
  assert.equal(statSync(paths.settingsPath).ino, inode);
});

test('dry runs, unhealthy endpoints and concurrent edits cannot commit a partial installation', async t => {
  const { options, paths, health, checkBackups } = await sandbox(t);
  health.ok = false;
  const preview = await applyBridge({ ...options, dryRun: true, skipHealthCheck: false });
  assert.equal(preview.applied, false);
  assert.equal(preview.profileUpdated, true);
  await assert.rejects(applyBridge({ ...options, skipHealthCheck: false }), /magpie-agy-byom did not pass the health check/);
  assert.equal(read(paths.profilePath), login);
  assert.ok(!existsSync(paths.bridgeDir));

  // Interleave another writer at the cancellation check between planning and committing.
  const edited = `${login}# user edit\n`;
  const signal = { throwIfAborted() { writeFileSync(paths.profilePath, edited); } };
  await assert.rejects(applyBridge({ ...options, signal }), /Concurrent edit of \.profile/);
  assert.equal(read(paths.profilePath), edited);
  for (const file of [paths.envShFile, paths.stateFile, paths.enabledFile]) assert.ok(!existsSync(file));
  assert.equal(read(paths.settingsPath), settingsText);
  checkBackups();
});
