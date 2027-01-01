import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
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
import { loadConfig, parseMagpiePluginOptions } from '../src/config.mjs';
import { startHostRuntime } from '../src/host-runtime.mjs';
import { listenLoopback } from '../src/server.mjs';

const execute = promisify(execFile);
const read = path => readFileSync(path, 'utf8');
const mode = path => statSync(path).mode & 0o777;
const login = '# Existing login hook\n. "$HOME/.config/example/env.sh"\n';
const settings = {
  appearance: { theme: 'dark' },
  customModelsConfig: {
    unrelated: true,
    customModels: { existing: { label: 'Keep me', modelName: 'provider/existing' } },
  },
};
const settingsText = JSON.stringify(settings, null, 2) + '\n';
function fixturePaths(homeDir, env, platform) {
  return { ...getPaths(homeDir, env, platform), settingsPath: join(homeDir, '.gemini', 'antigravity', 'settings.json') };
}

test('the root package registers one host, an agent and a sandboxed settings panel', () => {
  const dir = new URL('../', import.meta.url);
  const { name, main, bin, files, scripts: commands, magpie } = JSON.parse(read(new URL('package.json', dir)));
  assert.equal(name, 'magpie-agy-byom');
  assert.deepEqual(bin, { [name]: `./bin/${name}.mjs` });
  assert.equal(Object.hasOwn(commands, 'start'), false);
  assert.equal(commands['build:transport'], 'node ./scripts/build-transport.mjs');
  assert.deepEqual(files.filter(file => file.startsWith('native-src/')), ['native-src/go.mod', 'native-src/main.go']);
  assert.ok(files.includes('scripts/build-transport.mjs'));
  assert.ok(files.every(file => file === 'LICENSE' || /\.(js|mjs|css|html|go|mod|md)$/.test(file)));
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
    gatewayPort: 3425, shellMode: 'app', googleTransport: 'auto', thoughtSignatureStore: true,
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
  assert.match(html, /<select id="shellMode">/);
  assert.match(html, /<select id="googleTransport">/);
  assert.deepEqual([...html.matchAll(/<option value="(\w+)"/g)].map(match => match[1]), ['app', 'all', 'off', 'auto', 'fetch']);
  assert.match(html, /id="thoughtSignatureStore"[^>]*type="checkbox"[^>]*checked/);
  assert.match(html, /<input id="gatewayPort" type="number"/);
  assert.deepEqual([...html.matchAll(/<(?:input|select) id="(\w+)"/g)].map(match => match[1]), Object.keys(magpie.options));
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

async function cli(...args) {
  const { stdout } = await execute(process.execPath, ['./bin/magpie-agy-byom.mjs', ...args, '--json'], {
    cwd: new URL('../', import.meta.url), timeout: 10000,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SHELL: '/bin/bash' },
  });
  return JSON.parse(stdout);
}

test('CLI help lists plugin management commands and rejects standalone startup', async () => {
  const { help } = await cli('help');
  assert.match(help, /^magpie-agy-byom 命令行工具/);
  assert.match(help, /magpie-agy-byom <命令> \[选项\]/);
  assert.match(help, /--shell-mode <app\|all\|off>/);
  assert.match(help, /本机服务由 Magpie 启动/);
  assert.deepEqual([...help.matchAll(/^  (\w+)\s+/gm)].map(match => match[1]), ['status', 'doctor', 'apply', 'rollback', 'help']);
  assert.doesNotMatch(help, /\bstart\b|--official-url|--google-transport/);
  await assert.rejects(cli('start'), error => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, '');
    assert.match(JSON.parse(error.stderr).error, /^未知命令。.*magpie-agy-byom help/);
    return true;
  });
  await assert.rejects(cli('doctor', '--official-url', 'http://localhost'), /参数无效/);
  await assert.rejects(cli('doctor', '--google-transport', 'fetch'), /参数无效/);
  await assert.rejects(cli('apply', '--shell-mode', 'invalid', '--dry-run'), /shellMode/);
  await assert.rejects(cli('doctor', '--shell-mode', 'all'), /参数无效/);
});

test('CLI apply and rollback manage the environment while doctor and status report only safe fields', async t => {
  const { paths, options, homeDir } = await sandbox(t);
  const base = ['--home', homeDir, '--port', String(options.port)];
  const preview = await cli('apply', ...base, '--shell-mode', 'all', '--dry-run');
  assert.equal(preview.shellMode, 'all');
  assert.equal(preview.applied, false);
  assert.ok(!existsSync(paths.stateFile));
  if (process.platform !== 'win32') await cli('apply', ...base, '--shell-mode', 'all');
  mkdirSync(paths.bridgeDir, { recursive: true });
  writeFileSync(paths.agentStateFile, JSON.stringify(connect({
    gateway: { url: options.magpieUrl }, models: [{ id: 'private-id' }, { id: 'short', context: 8000 }, { id: 'private-id' }],
  })));
  writeFileSync(paths.slotsFile, JSON.stringify({ version: 1, slots: ['private-slot', 'b'] }));
  writeFileSync(paths.signaturesFile, JSON.stringify({ version: 1, entries: ['private-signature'] }));
  const agentState = { exists: true, connected: true, enabled: true, modelCount: 2 };
  const doctor = await cli('doctor', ...base);
  const self = await cli('doctor', ...base, '--magpie-url', `http://localhost:${options.port}`);
  assert.equal(self.magpieReachable, false);
  assert.equal(self.modelCount, agentState.modelCount);
  assert.equal(doctor.modelCount, agentState.modelCount);
  assert.equal(doctor.bridgeReachable, true);
  assert.equal(doctor.magpieReachable, true);
  assert.equal(doctor.shellMode, process.platform === 'win32' ? 'off' : 'all');
  assert.deepEqual(doctor.agentState, agentState);
  assert.equal(doctor.slotsCount, 2);
  assert.equal(doctor.signaturesCount, 1);
  assert.equal(doctor.googleTransport.configuredMode, 'auto');
  assert.equal(doctor.googleTransport.binaryReady, false);
  assert.ok(!existsSync(paths.binDir));
  assert.doesNotMatch(JSON.stringify(doctor), /private-/);
  const googleTransport = {
    configuredMode: 'auto', activeTransport: 'fetch-fallback', binaryReady: false,
    downloading: true, platformTarget: 'linux-amd64', fallbackReason: 'downloading',
  };
  const port = await serve(t, (req, res) => {
    assert.equal(req.url, '/status');
    res.end(JSON.stringify({
      googleTransport: { ...googleTransport, binaryPath: 'private-path' },
      ok: true, shellMode: 'all', agentState: { ...agentState, secret: 'private-state' },
      slotsCount: 2, signaturesCount: 1, catalog: { cachedModelCount: 2, routeCount: 3, secret: 'private-catalog' },
    }));
  });
  assert.deepEqual(await cli('status', '--port', String(port)), {
    ok: true, origin: `http://127.0.0.1:${port}`, shellMode: 'all', agentState, googleTransport,
    slotsCount: 2, signaturesCount: 1, catalog: { cachedModelCount: 2, routeCount: 3 },
  });
  assert.equal((await cli('rollback', '--home', homeDir, '--dry-run')).rolledBack, false);
  if (process.platform !== 'win32') {
    assert.ok(existsSync(paths.enabledFile));
    assert.equal((await cli('rollback', '--home', homeDir)).rolledBack, true);
    assert.ok(!existsSync(paths.enabledFile));
    await cli('apply', ...base);
    assert.equal((await cli('apply', '--home', homeDir, '--shell-mode', 'off')).rolledBack, true);
    assert.ok(!existsSync(paths.enabledFile));
  }
});

async function settingsPanel(options = {}) {
  const fields = new Map();
  function getElementById(id) {
    if (!fields.has(id)) fields.set(id, { dataset: {}, focus() {}, addEventListener(event, cb) { this[event] = cb; } });
    return fields.get(id);
  }
  const save = getElementById('save');
  save.textContent = '保存设置';
  save.dataset.en = 'Save settings';
  fields.set('gatewayPort', {
    min: '1024', max: '65535', defaultValue: '3425', focus() {},
    get valueAsNumber() { return Number(this.value); },
  });
  const document = {
    documentElement: {}, getElementById,
    querySelectorAll: selector => selector === '[data-en]' ? [save] : [],
  };
  let setTheme;
  const writes = [];
  const magpie = {
    options: { get: async () => options, set: async next => writes.push({ ...next }) },
    onTheme(cb) { setTheme = cb; },
  };
  await runInNewContext(read(new URL('../plugin/ui/settings.js', import.meta.url)), {
    document, magpie, setTimeout: callback => callback(),
  });
  return { document, getElementById, save, setTheme, writes };
}

test('settings validate shell and transport modes, save signatures and preserve unrelated options', async () => {
  const { getElementById, save, writes } = await settingsPanel({
    shellMode: 'off', googleTransport: 'fetch', thoughtSignatureStore: false, unrelated: true,
  });
  const mode = getElementById('shellMode');
  const store = getElementById('thoughtSignatureStore');
  assert.equal(mode.value, 'off');
  assert.equal(store.checked, false);
  const transport = getElementById('googleTransport');
  assert.equal(transport.value, 'fetch');
  transport.value = 'invalid';
  await save.click();
  assert.deepEqual(writes, []);
  transport.value = 'fetch';
  mode.value = 'invalid';
  await save.click();
  assert.equal(getElementById('notice').dataset.error, 'true');
  assert.deepEqual(writes, []);
  mode.value = 'all';
  const port = getElementById('gatewayPort');
  for (const invalid of ['1023', '65536', '3426', '3425.5']) {
    port.value = invalid;
    await save.click();
    assert.equal(getElementById('notice').dataset.error, 'true');
    assert.deepEqual(writes, []);
  }
  port.value = '1024';
  await save.click();
  assert.deepEqual(writes, [{
    shellMode: 'all', googleTransport: 'fetch', thoughtSignatureStore: false,
    gatewayPort: 1024, unrelated: true,
  }]);
  getElementById('defaults').click();
  assert.equal(transport.value, 'auto');
  assert.equal(port.valueAsNumber, 3425);
  assert.equal(mode.value, 'app');
  assert.equal(store.checked, true);
  const invalid = await settingsPanel({ shellMode: 'invalid' });
  assert.equal(invalid.getElementById('shellMode').value, 'app');
});

test('settings default to Chinese and follow explicit English locale changes, including live messages', async () => {
  const { document, getElementById, save, setTheme } = await settingsPanel();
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
  getElementById('gatewayPort').value = '3426';
  await save.click();
  assert.equal(notice.dataset.error, 'true');
  assert.match(notice.textContent, /端口 3426 由 magpie-agy-byom 使用/);
  setTheme({ lang: 'en' });
  assert.match(notice.textContent, /Port 3426 is reserved for magpie-agy-byom/);
});

test('native agent retains its private connection even when the checked catalog is empty', () => {
  assert.equal(agent.dir, '~/.gemini');
  assert.equal(agent.config, '~/.config/magpie-agy-byom/agent-state.json');
  assert.equal(agent.format, 'json');
  assert.deepEqual(agent.ua, ['antigravity/magpie-agy-byom']);
  assert.match(agent.notice, /重启 Antigravity/);
  assert.match(agent.notice, /new terminal/);
  assert.ok(!Object.hasOwn(agent, 'merge'));
  const expected = { enabled: true, models: [] };
  assert.deepEqual(connect(), expected);
  const badIds = [null, 42, '', 'q?', 'h#', 'back\\slash', 'nul\0', 'c\x1f', 'e//f', './z', 'y/../z', '/z', 'z/'];
  for (const models of [undefined, null, {}, [], [null, ...badIds.map(id => ({ id }))]]) {
    assert.deepEqual(connect({ models }), expected);
  }
  // Magpie's embedded JS provides neither URL nor Node APIs.
  const script = read(new URL('../plugin/agent.js', import.meta.url)).replace(/^export /gm, '');
  const state = runInNewContext(`${script}\nconnect({ gateway: { url: 'http://localhost:3425' } })`);
  assert.equal(state.gatewayUrl, 'http://localhost:3425');
});

test('agent accepts only plain loopback HTTP origins and never reads a gateway key', () => {
  for (const origin of ['http://127.0.0.1', 'http://localhost:1', 'http://[::1]:65535', 'http://127.0.0.1:3425']) {
    for (const url of [origin, origin + '/']) {
      const gateway = { url, get key() { throw new Error('Never read a key'); } };
      assert.deepEqual(connect({ gateway }), { enabled: true, gatewayUrl: origin, models: [] });
    }
  }
  for (const url of [null, 123, '', 'http://localhost:0', 'http://127.0.0.1:65536', 'http://127.1', 'https://localhost',
    'http://127.0.0.1/private', 'http://127.0.0.1?private', 'http://[::1]#private', 'http://private@localhost',
    'http://localhost@private', 'http://localhost.private', 'http://0.0.0.0', 'http://[::]', 'http://localhost\n']) {
    assert.throws(() => connect({ gateway: { url } }), error => /loopback/.test(error.message) && !error.message.includes('private'));
  }
});

test('agent keeps literal IDs and normalizes only checked model metadata', () => {
  const models = [
    { id: 'auto/model.2', label: 'Chosen', magpie_label: 'Gateway', display_name: 'Fallback', name: 'Old',
      context: 100000, context_window: 18000, output: 10000, max_output_tokens: 4000,
      images: false, supports_images: true, efforts: ['low'], reasoning_levels: ['high'], private: 'secret' },
    { id: 'group/team A/v1.2+β', magpie_label: 'Team', display_name: 'Fallback', name: 'Old',
      context_window: 90000, max_output_tokens: 20000, supports_images: true, reasoning_levels: ['medium'] },
    { id: 'group/team%2Fblue', display_name: 'Blue', name: 'Old', max_input_tokens: 64000, supported_reasoning_levels: ['max'] },
    { id: 'named', name: 'Name' }, { id: 'plain' },
  ];
  const state = JSON.parse(JSON.stringify(connect({ models })));
  assert.deepEqual(state, { enabled: true, models: [
    { id: 'auto/model.2', name: 'Chosen', context: 100000, output: 10000, images: false, efforts: ['low'] },
    { id: 'group/team A/v1.2+β', name: 'Team', context: 90000, output: 20000, images: true, efforts: ['medium'] },
    { id: 'group/team%2Fblue', name: 'Blue', context: 64000, efforts: ['max'] },
    { id: 'named', name: 'Name' }, { id: 'plain', name: 'plain' },
  ] });
});

test('config resolves a validated plugin gateway port after explicit and environment overrides', () => {
  for (const gatewayPort of [1024, 4567, 65535]) {
    assert.equal(loadConfig({}, {}, { gatewayPort }).magpieUrl, `http://127.0.0.1:${gatewayPort}`);
  }
  for (const gatewayPort of [1023, 3426, 65536, 3425.5, '4567', null]) {
    const options = { gatewayPort, magpieUrl: 'http://localhost:9999' };
    assert.equal(loadConfig({}, {}, options).magpieUrl, 'http://127.0.0.1:3425');
  }
  const env = { MAGPIE_URL: 'http://localhost:4500' };
  const options = { gatewayPort: 4567 };
  assert.equal(loadConfig({}, env, options).magpieUrl, env.MAGPIE_URL);
  const magpieUrl = 'http://localhost:4501';
  assert.equal(loadConfig({ magpieUrl }, env, options).magpieUrl, magpieUrl);
});

test('config resolves shell mode, bounded drain time, signature policy and private paths', () => {
  const defaults = loadConfig({}, {});
  assert.equal(defaults.shellMode, 'app');
  assert.equal(defaults.thoughtSignatureStore, true);
  assert.equal(defaults.drainTimeoutMs, 15000);
  assert.equal(defaults.googleTransport, 'auto');
  assert.equal(defaults.autoDownload, true);
  const transportEnv = {
    MAGPIE_AGY_BYOM_GOOGLE_TRANSPORT: 'fetch', MAGPIE_AGY_BYOM_GO_HELPER: '/test/google-helper',
    MAGPIE_AGY_BYOM_NO_DOWNLOAD: '1',
  };
  const transport = loadConfig({}, transportEnv, { googleTransport: 'auto' });
  assert.equal(transport.googleTransport, 'fetch');
  assert.equal(transport.goHelperPath, transportEnv.MAGPIE_AGY_BYOM_GO_HELPER);
  assert.equal(transport.autoDownload, false);
  assert.equal(loadConfig({ autoDownload: true }, transportEnv).autoDownload, false);
  assert.equal(loadConfig({ googleTransport: 'auto' }, transportEnv).googleTransport, 'auto');
  assert.equal(loadConfig({}, {}, { googleTransport: 'fetch' }).googleTransport, 'fetch');
  assert.throws(() => loadConfig({ googleTransport: 'invalid' }, {}), /googleTransport/);
  assert.throws(() => loadConfig({}, { MAGPIE_AGY_BYOM_GOOGLE_TRANSPORT: 'go' }), /googleTransport/);
  assert.deepEqual(parseMagpiePluginOptions({ googleTransport: 'go', goHelperPath: '/bad', binDir: '/bad' }), {});
  for (const shellMode of ['app', 'all', 'off']) {
    const config = loadConfig({}, {}, { shellMode, thoughtSignatureStore: false });
    assert.equal(config.shellMode, shellMode);
    assert.equal(config.thoughtSignatureStore, false);
  }
  assert.deepEqual(parseMagpiePluginOptions({ shellMode: 'bad', agentStateFile: 'untrusted', thoughtSignatureStore: 'false' }), {});
  assert.throws(() => loadConfig({ shellMode: 'invalid' }, {}), /shellMode/);
  assert.throws(() => loadConfig({ thoughtSignatureStore: 'true' }, {}), /thoughtSignatureStore/);
  assert.equal(loadConfig({}, { MAGPIE_AGY_BYOM_DRAIN_TIMEOUT_MS: '500' }).drainTimeoutMs, 500);
  assert.equal(loadConfig({ drainTimeoutMs: 60000 }, { MAGPIE_AGY_BYOM_DRAIN_TIMEOUT_MS: '500' }).drainTimeoutMs, 60000);
  for (const drainTimeoutMs of [499, 60001, 1000.1, 'bad']) assert.throws(() => loadConfig({ drainTimeoutMs }, {}), /drainTimeoutMs/);
  const homeDir = join(tmpdir(), 'magpie-paths');
  const config = loadConfig({ homeDir }, {});
  const paths = getPaths(homeDir, {}, 'linux');
  assert.ok(!Object.hasOwn(paths, 'settingsPath'));
  assert.equal(config.binDir, join(paths.bridgeDir, 'bin'));
  assert.equal(paths.binDir, config.binDir);
  for (const [field, name] of [['agentStateFile', 'agent-state.json'], ['slotsFile', 'slots.json'], ['signaturesFile', 'signatures.json']]) {
    assert.equal(config[field], join(homeDir, '.config', 'magpie-agy-byom', name));
    assert.equal(paths[field], config[field]);
  }
});

test('login profile selection respects zsh, bash, sh and an existing zsh profile when SHELL is unset', t => {
  const homeDir = mkdtempSync(join(tmpdir(), 'magpie-profile-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const profile = shell => resolveLoginProfile(homeDir, { SHELL: shell });
  assert.equal(profile('/bin/zsh'), join(homeDir, '.zlogin'));
  assert.equal(profile('/bin/bash'), join(homeDir, '.profile'));
  assert.equal(profile('/bin/sh'), join(homeDir, '.profile'));
  writeFileSync(join(homeDir, '.zlogin'), 'zsh');
  writeFileSync(join(homeDir, '.profile'), 'sh');
  writeFileSync(join(homeDir, '.bash_login'), 'bash');
  assert.equal(profile('/bin/bash'), join(homeDir, '.bash_login'));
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
    const paths = fixturePaths(homeDir, env, 'linux');
    const backup = `${profile}.user.bak`;
    writeFileSync(backup, 'existing');
    mkdirSync(dirname(paths.settingsPath), { recursive: true });
    writeFileSync(paths.settingsPath, settingsText);
    const inode = statSync(paths.settingsPath).ino;
    const sync = shellMode => syncShellHookPreference({ homeDir, env, platform: 'linux', shellMode });
    await sync('off');
    assert.equal(existsSync(paths.backupsDir), false);
    assert.equal((await sync('app')).profileUpdated, true);
    assert.equal((await sync('app')).profileUpdated, false);
    assert.equal(readdirSync(paths.backupsDir).length, 1);
    assert.equal(existsSync(paths.enabledFile), true);
    assert.equal(read(profile).split('# >>> magpie-agy-byom >>>').length, 2);
    env.SHELL = file === '.profile' ? '/bin/zsh' : '/bin/sh';
    const moved = resolveLoginProfile(homeDir, env);
    await sync('app');
    assert.equal(read(profile), login);
    assert.match(read(moved), /# >>> magpie-agy-byom >>>/);
    assert.equal((await sync('off')).profileRestored, true);
    assert.equal(existsSync(moved), false);
    assert.equal((await sync('off')).rolledBack, false);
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
  const paths = fixturePaths(homeDir, {}, 'win32');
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
    const { action, changes, names = Object.keys(changes) } = JSON.parse(options.env.MAGPIE_AGY_BYOM_ENV_REQUEST);
    assert.ok(['read', 'apply', 'restore'].includes(action));
    assert.deepEqual(names, ['CLOUD_CODE_URL']);
    calls.push({ action, sync, script: args.at(-1), envNames: Object.keys(options.env) });
    if (action === 'apply') assert.ok(journal()?.instanceId, 'record the baseline before writing');
    for (const [name, { expected, target }] of Object.entries(changes ?? {})) {
      assert.equal(name, 'CLOUD_CODE_URL');
      if (!isDeepStrictEqual(current[name] ?? absent, expected)) continue;
      if (target.existed) current[name] = target;
      else delete current[name];
      mock.afterWrite?.(action, name);
    }
    return JSON.stringify(Object.fromEntries(names.map(name => [name, current[name]])));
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

test('Windows scopes the environment of every PowerShell process, including synchronous shutdown', async t => {
  const { calls, options } = mockWindows(t);
  const secret = 'MAGPIE_TEST_PRIVATE_PROCESS_SECRET';
  const previous = process.env[secret];
  try {
    process.env[secret] = 'private';
    await applyBridge(options);
    cleanupWindowsEnvSync(options);
  } finally {
    if (previous === undefined) delete process.env[secret];
    else process.env[secret] = previous;
  }
  const allowed = ['SystemRoot', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE',
    'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PSModulePath', 'MAGPIE_AGY_BYOM_ENV_REQUEST'];
  assert.ok(calls.some(call => call.sync));
  for (const { envNames } of calls) {
    assert.ok(!envNames.includes(secret));
    assert.ok(envNames.every(key => allowed.some(name => key.toUpperCase() === name.toUpperCase())));
  }
  calls.length = 0;
  const env = { Path: 'path', SystemRoot: 'sys', PSModulePath: 'ps', EXAMPLE_API_KEY: 'private', GITHUB_TOKEN: 'private' };
  await applyBridge({ ...options, env });
  await rollbackBridge({ ...options, env });
  for (const { envNames } of calls) {
    assert.deepEqual(envNames.sort(), ['MAGPIE_AGY_BYOM_ENV_REQUEST', 'PSModulePath', 'Path', 'SystemRoot']);
  }
});

test('Windows journals only CLOUD_CODE_URL and preserves its baseline across owner and port changes', async t => {
  const initial = {
    CLOUD_CODE_URL: stringValue('https://%PROFILE%/fixture "x" $(test)', 'REG_EXPAND_SZ'),
  };
  const { options, current, calls, paths, journal } = mockWindows(t, initial);
  await syncShellHookPreference(options);
  assert.deepEqual(current, { CLOUD_CODE_URL: bridgeValue });
  assert.equal(journal().instanceId, options.instanceId);
  assert.deepEqual(journal().entries, { CLOUD_CODE_URL: { baseline: initial.CLOUD_CODE_URL, applied: bridgeValue.value } });
  assert.equal(paths.profilePath, null);
  for (const name of ['.profile', '.bash_profile', '.bash_login', '.zlogin']) assert.equal(existsSync(join(options.homeDir, name)), false);
  assert.equal(existsSync(paths.settingsPath), false);
  const next = { ...options, port: 4567, instanceId: '22222222-2222-4222-8222-222222222222' };
  await syncShellHookPreference(next);
  assert.equal(journal().instanceId, next.instanceId);
  const replacement = stringValue('http://127.0.0.1:4567');
  assert.deepEqual(journal().entries, { CLOUD_CODE_URL: { baseline: initial.CLOUD_CODE_URL, applied: replacement.value } });
  cleanupWindowsEnvSync(options); // Only the active instance owns the environment.
  assert.deepEqual(current, { CLOUD_CODE_URL: replacement });
  await syncShellHookPreference({ ...next, shellMode: 'off' });
  assert.deepEqual(current, initial);
  assert.equal(journal(), undefined);
  for (const { script } of calls) assert.ok(!script.includes(initial.CLOUD_CODE_URL.value));
});

test('Windows rollback removes only owned variables and respects changes by another tool', async t => {
  const external = stringValue('https://another.example.test');
  const { options, current, journal } = mockWindows(t, { EXAMPLE_URL: external });
  await applyBridge(options);
  assert.deepEqual(current, { EXAMPLE_URL: external, CLOUD_CODE_URL: bridgeValue });
  current.CLOUD_CODE_URL = external;
  await applyBridge({ ...options, port: 4567 });
  assert.deepEqual(current, { EXAMPLE_URL: external, CLOUD_CODE_URL: external });
  await rollbackBridge(options);
  assert.deepEqual(current, { EXAMPLE_URL: external, CLOUD_CODE_URL: external });
  assert.equal(journal(), undefined);
  await rollbackBridge(options);
  assert.deepEqual(current, { EXAMPLE_URL: external, CLOUD_CODE_URL: external });
});

test('synchronous Windows cleanup restores the original values with their exact registry kinds', async t => {
  const initial = { CLOUD_CODE_URL: stringValue('%ORIGIN%', 'REG_EXPAND_SZ') };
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
  const { bridge, stop } = await startHostRuntime({
    ...options, port: 0, proc: new EventEmitter(), stdin, options: { googleTransport: 'fetch' },
  });
  t.after(stop);
  const endpoint = stringValue(bridge.getAddress().url);
  assert.deepEqual(current, { CLOUD_CODE_URL: endpoint });
  assert.ok(journal()?.instanceId);
  stdin.emit('end');
  assert.deepEqual(current, initial);
  assert.equal(journal(), undefined);
  assert.ok(calls.at(-1).sync);
  assert.equal(bridge.server.listening, false);
});

test('Windows dry runs and pre-existing matching variables confer no ownership', async t => {
  const initial = { CLOUD_CODE_URL: bridgeValue, EXAMPLE_API_KEY: stringValue('user-existing-key') };
  const { options, current, journal, calls } = mockWindows(t, initial);
  await applyBridge({ ...options, dryRun: true });
  assert.deepEqual(calls, []);
  assert.equal(journal(), undefined);
  await syncShellHookPreference(options);
  assert.deepEqual(journal().entries, {});
  assert.deepEqual(current, initial);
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
      ? Response.json({ ok: healthy, service: 'magpie-agy-byom' }, { status: healthy ? 200 : 503 })
      : new Response(null, { status: 405 }),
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

test('Windows rollback recognizes a managed port change interrupted before the journal is finalized', async t => {
  const initial = { CLOUD_CODE_URL: stringValue('%ORIGINAL%', 'REG_EXPAND_SZ') };
  const fixture = mockWindows(t, initial);
  await syncShellHookPreference(fixture.options);
  fixture.afterWrite = action => { if (action === 'apply') throw new Error('Interrupted update'); };
  await assert.rejects(syncShellHookPreference({ ...fixture.options, port: 4567 }));
  assert.equal(fixture.current.CLOUD_CODE_URL.value, 'http://127.0.0.1:4567');
  assert.equal(fixture.journal().entries.CLOUD_CODE_URL.previousApplied, bridgeValue.value);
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
  const paths = fixturePaths(homeDir, env, 'linux');
  assert.equal(paths.bridgeDir, join(homeDir, '.config', 'magpie-agy-byom'));
  mkdirSync(dirname(paths.settingsPath), { recursive: true });
  writeFileSync(paths.profilePath, login);
  writeFileSync(paths.settingsPath, settingsText);
  const existingBackups = [join(homeDir, '.user.bak'), `${paths.profilePath}.user.bak`, `${paths.settingsPath}.user.bak`];
  for (const path of existingBackups) writeFileSync(path, 'original backup');
  const checkBackups = () => {
    for (const path of existingBackups) assert.equal(read(path), 'original backup');
  };

  const health = { ok: true, service: 'magpie-agy-byom' };
  const port = await serve(t, (req, res) => {
    if (req.url !== '/healthz') return res.writeHead(404).end();
    res.writeHead(health.status ?? (health.ok ? 200 : 503), { 'content-type': 'application/json' }).end(JSON.stringify(health));
  });
  const gatewayPort = await serve(t, (req, res) => {
    assert.equal(req.method, 'HEAD');
    assert.equal(req.url, '/');
    res.writeHead(405).end();
  });
  const magpieUrl = `http://127.0.0.1:${gatewayPort}`;
  const options = { homeDir, env, platform: 'linux', port, magpieUrl, skipHealthCheck: true };
  return { homeDir, paths, options, health, checkBackups, bridgeUrl: `http://127.0.0.1:${port}` };
}

// Source only our generated hook, with no interactive shell, startup files or inherited credentials.
async function resolveEnvironment({ homeDir, paths }, resolving = '1', apiKey) {
  const { stdout } = await execute('sh', ['-c', `
    . "$1"
    printf '%s\\n' "$CLOUD_CODE_URL" "$EXAMPLE_URL" "\${EXAMPLE_API_KEY-unset}"
  `, 'test-hook', paths.envShFile], {
    cwd: homeDir, timeout: 3000,
    env: {
      HOME: homeDir, PATH: process.env.PATH, ANTIGRAVITY_RESOLVING_ENVIRONMENT: resolving,
      CLOUD_CODE_URL: 'previous-cloud', EXAMPLE_URL: 'previous-url',
      ...(apiKey !== undefined ? { EXAMPLE_API_KEY: apiKey } : {}),
    },
  });
  return stdout.slice(0, -1).split('\n');
}

test('doctor counts shared models independently of HEAD reachability, honors overrides and skips its own port', async t => {
  const { paths, options } = await sandbox(t);
  mkdirSync(paths.bridgeDir, { recursive: true });
  const gatewayUrl = 'http://localhost:4288';
  writeFileSync(paths.agentStateFile, JSON.stringify({
    enabled: true, gatewayUrl, models: [
      { id: 'a' }, { id: 'a' }, { id: 'b', context: 8000 }, { id: 'c', context: 0 }, { id: '../bad' },
    ],
  }));
  const slots = JSON.stringify({ version: 1, slots: [
    { slotId: 'MODEL_PLACEHOLDER_M334', modelKey: '["a",""]', lastSeenAt: 1, retired: false },
  ] });
  writeFileSync(paths.slotsFile, slots);
  const probe = async ({ magpieUrl, MAGPIE_URL, offline = false } = {}) => {
    const calls = [];
    const result = await runDoctor({
      ...options, port: 3426, magpieUrl, env: { ...options.env, MAGPIE_URL },
      async fetchImpl(url, { method, redirect }) {
        if (url.endsWith('/healthz')) return Response.json({ ok: true, service: 'magpie-agy-byom' });
        calls.push({ url, method, redirect });
        if (offline) throw new Error('gateway offline');
        return new Response(null, { status: 405 });
      },
    });
    assert.equal(result.bridgeReachable, true);
    assert.equal(result.agentState.modelCount, 3);
    assert.equal(result.modelCount, 3);
    assert.equal(result.magpieReachable, !offline && calls.length === 1);
    assert.equal(result.slotsCount, 1);
    assert.equal(read(paths.slotsFile), slots);
    assert.ok(!existsSync(paths.signaturesFile));
    return calls;
  };
  const head = origin => [{ url: `${origin}/`, method: 'HEAD', redirect: 'manual' }];
  const MAGPIE_URL = 'http://127.0.0.1:4500';
  assert.deepEqual(await probe(), head(gatewayUrl));
  assert.deepEqual(await probe({ offline: true }), head(gatewayUrl));
  assert.deepEqual(await probe({ MAGPIE_URL }), head(MAGPIE_URL));
  assert.deepEqual(await probe({ magpieUrl: 'http://localhost:4501', MAGPIE_URL }), head('http://localhost:4501'));
  assert.deepEqual(await probe({ magpieUrl: 'http://[::1]:3426' }), []);
});

test('doctor handles corrupt private records without disclosure and never needs Antigravity settings', async t => {
  const { options, paths } = await sandbox(t);
  const malformed = '{"private-fixture":';
  writeFileSync(paths.settingsPath, malformed);
  const inode = statSync(paths.settingsPath).ino;
  mkdirSync(paths.bridgeDir, { recursive: true });
  for (const file of [paths.agentStateFile, paths.slotsFile, paths.signaturesFile]) writeFileSync(file, malformed);
  const result = await runDoctor(options);
  assert.deepEqual(result.agentState, { exists: true, connected: false, enabled: null, modelCount: 0 });
  assert.equal(result.modelCount, 0);
  assert.equal(result.slotsCount, null);
  assert.equal(result.signaturesCount, null);
  assert.doesNotMatch(JSON.stringify(result), /private-fixture/);
  await applyBridge(options);
  await rollbackBridge(options);
  assert.equal(read(paths.settingsPath), malformed);
  assert.equal(read(paths.agentStateFile), malformed);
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
  assert.ok(read(paths.envShFile).includes(`export CLOUD_CODE_URL="http://127.0.0.1:${options.port}"`));
  assert.match(read(paths.envShFile), /curl -q -fsS --max-time 0\.5 --noproxy '\*'/);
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

test('the app hook sets only CLOUD_CODE_URL during a healthy, enabled Antigravity startup', {
  skip: process.platform === 'win32' && 'requires a POSIX shell',
}, async t => {
  const box = await sandbox(t);
  const { options, health, paths } = box;
  await applyBridge(options);
  const untouched = ['previous-cloud', 'previous-url', 'unset'];
  assert.deepEqual(await resolveEnvironment(box, '0'), untouched);
  assert.deepEqual(await resolveEnvironment(box), [box.bridgeUrl, 'previous-url', 'unset']);
  assert.deepEqual(await resolveEnvironment(box, '1', 'user-custom-key'), [box.bridgeUrl, 'previous-url', 'user-custom-key']);
  health.ok = false;
  assert.deepEqual(await resolveEnvironment(box), untouched);
  health.ok = true;
  rmSync(paths.enabledFile);
  assert.deepEqual(await resolveEnvironment(box), untouched);
  assert.equal(read(paths.settingsPath), settingsText);
});

test('apply, doctor and POSIX hooks require HTTP 200, the bridge service and boolean ok=true', async t => {
  const box = await sandbox(t);
  const { health, options, paths } = box;
  const apply = () => applyBridge({ ...options, skipHealthCheck: false });
  health.service = 'impostor';
  await assert.rejects(apply(), /health check/);
  assert.equal((await runDoctor(options)).bridgeReachable, false);
  assert.ok(!existsSync(paths.enabledFile));
  await applyBridge(options);
  if (process.platform !== 'win32') assert.equal((await resolveEnvironment(box))[0], 'previous-cloud');
  health.service = 'magpie-agy-byom';
  health.status = 201;
  await assert.rejects(apply(), /health check/);
  if (process.platform !== 'win32') assert.equal((await resolveEnvironment(box))[0], 'previous-cloud');
  health.status = 200;
  for (const ok of [false, undefined, 'true']) {
    health.ok = ok;
    await assert.rejects(apply(), /health check/);
    assert.equal((await runDoctor(options)).bridgeReachable, false);
    if (process.platform !== 'win32') assert.equal((await resolveEnvironment(box))[0], 'previous-cloud');
  }
  health.ok = true;
  await apply();
  assert.equal((await runDoctor(options)).bridgeReachable, true);
});

test('POSIX all, app and off move between both profiles without losing original files or user edits', async t => {
  for (const [SHELL, loginName, interactiveName] of [
    ['/bin/zsh', '.zlogin', '.zshrc'], ['/bin/bash', '.bash_profile', '.bashrc'],
    ['/bin/bash', '.bash_login', '.bashrc'], ['/bin/bash', '.profile', '.bashrc'],
  ]) {
    const box = await sandbox(t);
    const { homeDir, health } = box;
    const options = { ...box.options, env: { SHELL }, skipHealthCheck: false };
    const loginFile = join(homeDir, loginName);
    const interactiveFile = join(homeDir, interactiveName);
    writeFileSync(loginFile, '# original login');
    writeFileSync(interactiveFile, '# interactive\n');
    const sync = shellMode => syncShellHookPreference({ ...options, shellMode });
    const first = await sync('all');
    assert.equal(first.profileUpdated, true);
    assert.equal((await runDoctor(options)).shellMode, 'all');
    assert.equal((await sync('all')).backupDir, null);
    assert.doesNotMatch(read(box.paths.envShFile), /ANTIGRAVITY_RESOLVING_ENVIRONMENT/);
    for (const file of [loginFile, interactiveFile]) {
      assert.equal(read(file).split('# >>> magpie-agy-byom >>>').length, 2);
      assert.ok(existsSync(join(first.backupDir, basename(file))));
      if (process.platform !== 'win32') {
        const shell = { homeDir, paths: { envShFile: file } };
        assert.deepEqual(await resolveEnvironment(shell, '0'), [box.bridgeUrl, 'previous-url', 'unset']);
        health.service = 'wrong-service';
        assert.equal((await resolveEnvironment(shell, '0'))[0], 'previous-cloud');
        health.service = 'magpie-agy-byom';
      }
    }
    writeFileSync(interactiveFile, read(interactiveFile) + '# user edit\n');
    assert.equal((await sync('app')).profileUpdated, true);
    assert.equal((await runDoctor(options)).shellMode, 'app');
    assert.equal(read(interactiveFile), '# interactive\n# user edit\n');
    assert.equal(read(loginFile).split('# >>> magpie-agy-byom >>>').length, 2);
    if (process.platform !== 'win32') assert.equal((await resolveEnvironment(box, '0'))[0], 'previous-cloud');
    health.ok = false;
    assert.equal((await sync('off')).rolledBack, true);
    assert.equal((await runDoctor(options)).shellMode, 'off');
    assert.equal(read(loginFile), '# original login');
    assert.equal(read(interactiveFile), '# interactive\n# user edit\n');
    assert.ok(!existsSync(box.paths.enabledFile));
    assert.ok(!existsSync(box.paths.stateFile));
    assert.equal((await sync('off')).rolledBack, false);
  }
});

test('app to all keeps the original login backup, removes both old shell blocks and cleans up generated files', async t => {
  const { options, paths, homeDir } = await sandbox(t);
  const env = { SHELL: '/bin/bash' };
  const app = await applyBridge({ ...options, env });
  assert.equal(JSON.parse(read(paths.stateFile)).shellMode, 'app');
  const all = await applyBridge({ ...options, env, shellMode: 'all' });
  assert.equal(JSON.parse(read(paths.stateFile)).profile.baseline.dir, app.backupDir);
  assert.ok(all.backupDir);
  assert.ok(existsSync(join(homeDir, '.bashrc')));
  env.SHELL = '/bin/zsh';
  await applyBridge({ ...options, env, shellMode: 'all' });
  assert.equal(read(paths.profilePath), login);
  assert.ok(!existsSync(join(homeDir, '.bashrc')));
  assert.ok(existsSync(join(homeDir, '.zlogin')));
  assert.ok(existsSync(join(homeDir, '.zshrc')));
  await rollbackBridge({ ...options, restoreBackup: true });
  assert.ok(!existsSync(join(homeDir, '.zlogin')));
  assert.ok(!existsSync(join(homeDir, '.zshrc')));
});

test('two-profile installation rejects symlinks and concurrent edits without a partial installation', {
  skip: process.platform === 'win32' && 'requires POSIX symlinks',
}, async t => {
  const { options, paths, homeDir } = await sandbox(t);
  const all = { ...options, env: { SHELL: '/bin/bash' }, shellMode: 'all' };
  const rc = join(homeDir, '.bashrc');
  symlinkSync(paths.settingsPath, rc);
  await assert.rejects(applyBridge(all), /link or special file/);
  assert.equal(read(paths.settingsPath), settingsText);
  assert.equal(read(paths.profilePath), login);
  assert.ok(!existsSync(paths.bridgeDir));
  rmSync(rc);
  const signal = { throwIfAborted() { writeFileSync(rc, '# concurrent edit'); } };
  await assert.rejects(applyBridge({ ...all, signal }), /Concurrent edit of \.bashrc/);
  assert.equal(read(paths.profilePath), login);
  assert.equal(read(rc), '# concurrent edit');
  for (const file of [paths.envShFile, paths.enabledFile, paths.stateFile]) assert.ok(!existsSync(file));
  const { backupDir } = await applyBridge(all);
  writeFileSync(join(backupDir, '.bashrc'), 'corrupt');
  await assert.rejects(rollbackBridge({ ...all, restoreBackup: true }), /Backup checksum mismatch/);
  assert.ok(!existsSync(paths.enabledFile));
  for (const file of [paths.profilePath, rc]) assert.match(read(file), /# >>> magpie-agy-byom >>>/);
  await applyBridge({ ...all, shellMode: 'off' });
  assert.equal(read(paths.profilePath), login);
  assert.equal(read(rc), '# concurrent edit');
});

test('doctor detects an agent connection even with no models and rollback verifies the original profile snapshot', async t => {
  const { paths, options } = await sandbox(t);
  const before = await runDoctor(options);
  assert.equal(before.bridgeReachable, true);
  assert.equal(before.magpieReachable, true);
  assert.equal(before.modelCount, 0);
  assert.equal(before.enabled, false);
  assert.equal(before.profileHook, false);
  assert.ok(!existsSync(paths.bridgeDir));

  assert.deepEqual(before.agentState, { exists: false, connected: false, enabled: false, modelCount: 0 });
  assert.equal(before.slotsCount, 0);
  assert.equal(before.signaturesCount, 0);
  mkdirSync(paths.bridgeDir, { recursive: true });
  const agentState = JSON.stringify(connect());
  writeFileSync(paths.agentStateFile, agentState);
  const inode = statSync(paths.agentStateFile).ino;
  const { backupDir } = await applyBridge(options);
  await applyBridge(options);
  const after = await runDoctor(options);
  assert.deepEqual(after.agentState, { exists: true, connected: true, enabled: true, modelCount: 0 });
  assert.equal(after.modelCount, 0);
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
  assert.equal(read(paths.agentStateFile), agentState);
  assert.equal(statSync(paths.agentStateFile).ino, inode);
  writeFileSync(paths.agentStateFile, JSON.stringify({ enabled: false, models: [{ id: 'retired' }] }));
  assert.deepEqual((await runDoctor(options)).agentState, { exists: true, connected: false, enabled: false, modelCount: 0 });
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
