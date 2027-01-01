import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { isDeepStrictEqual, promisify } from 'node:util';
import { connect } from '../plugin/agent.js';
import { resolveTransportBinarySpec } from '../src/google-transport.mjs';
import { applyBridge, getPaths, rollbackBridge, runDoctor } from '../src/ops.mjs';
import { createBridgeServer, listenLoopback } from '../src/server.mjs';

const execute = promisify(execFile);
const read = file => readFileSync(file, 'utf8');

function sandbox(t, platform = 'linux') {
  const homeDir = mkdtempSync(join(tmpdir(), 'magpie-ops-'));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const env = { SHELL: '/bin/bash' };
  return { homeDir, env, platform, paths: getPaths(homeDir, env, platform) };
}

test('POSIX apply reuses backups and rollback rejects corruption while preserving later edits', async t => {
  const { paths, ...options } = sandbox(t);
  const all = { ...options, shellMode: 'all', skipHealthCheck: true };
  const original = '# original login\n';
  writeFileSync(paths.profilePath, original);
  assert.equal((await applyBridge({ ...all, dryRun: true })).applied, false);
  assert.ok(!existsSync(paths.bridgeDir));
  const { backupDir } = await applyBridge(all);
  const backup = join(backupDir, basename(paths.profilePath));
  assert.equal(read(backup), original);
  assert.equal((await applyBridge(all)).backupDir, null);
  for (const file of [paths.profilePath, paths.interactiveProfilePath]) {
    assert.equal(read(file).split('# >>> magpie-agy-byom >>>').length, 2);
  }
  writeFileSync(backup, 'corrupt');
  const restore = () => rollbackBridge({ ...options, restoreBackup: true });
  await assert.rejects(restore(), /Backup checksum mismatch/);
  assert.ok(!existsSync(paths.enabledFile));
  assert.ok(existsSync(paths.stateFile));
  writeFileSync(backup, original);
  writeFileSync(paths.interactiveProfilePath, read(paths.interactiveProfilePath) + '# user edit\n');
  assert.equal((await restore()).profileRestored, true);
  assert.equal(read(paths.profilePath), original);
  assert.equal(read(paths.interactiveProfilePath), '# user edit\n');
  assert.ok(!existsSync(paths.stateFile));
});

test('app setup and the shell hook require a healthy bridge before exporting CLOUD_CODE_URL', async t => {
  const { paths, ...options } = sandbox(t);
  const health = { ok: false, service: 'magpie-agy-byom' };
  const server = createServer((req, res) => {
    if (req.url !== '/healthz') return res.writeHead(404).end();
    res.end(JSON.stringify(health));
  });
  await listenLoopback(server, 0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;
  const apply = () => applyBridge({ ...options, port });
  await assert.rejects(apply(), /health check/);
  assert.ok(!existsSync(paths.enabledFile));
  health.ok = true;
  await apply();
  if (process.platform === 'win32') return;
  async function resolveEnvironment(resolving = '1') {
    const { stdout } = await execute('sh', ['-c', '. "$1"; printf %s "$CLOUD_CODE_URL"', 'hook', paths.profilePath], {
      env: { HOME: options.homeDir, PATH: process.env.PATH, CLOUD_CODE_URL: 'prior', ANTIGRAVITY_RESOLVING_ENVIRONMENT: resolving },
    });
    return stdout;
  }
  assert.equal(await resolveEnvironment('0'), 'prior');
  assert.equal(await resolveEnvironment(), `http://127.0.0.1:${port}`);
  health.ok = false;
  assert.equal(await resolveEnvironment(), 'prior');
  health.ok = true;
  health.service = 'impostor';
  assert.equal(await resolveEnvironment(), 'prior');
});

test('Windows rollback restores the original registry type and leaves external edits alone', async t => {
  const { paths, ...options } = sandbox(t, 'win32');
  const baseline = { existed: true, kind: 'REG_EXPAND_SZ', value: '%ORIGINAL%' };
  let current = baseline;
  options.skipHealthCheck = true;
  options.env.PRIVATE_KEY = 'private';
  options.execFileImpl = (file, args, { env }, callback) => {
    assert.equal(file, 'powershell.exe');
    assert.equal(env.PRIVATE_KEY, undefined);
    const { action, changes, names } = JSON.parse(env.MAGPIE_AGY_BYOM_ENV_REQUEST);
    assert.deepEqual(names ?? Object.keys(changes), ['CLOUD_CODE_URL']);
    if (action === 'apply') {
      const { entries } = JSON.parse(read(paths.stateFile)).windowsEnv;
      assert.deepEqual(entries.CLOUD_CODE_URL.baseline, baseline);
    }
    const change = changes?.CLOUD_CODE_URL;
    if (change && isDeepStrictEqual(current, change.expected)) current = change.target;
    callback(null, JSON.stringify({ CLOUD_CODE_URL: current }));
  };
  await applyBridge(options);
  assert.equal(current.value, 'http://127.0.0.1:3426');
  await applyBridge({ ...options, port: 4567 });
  assert.equal(current.value, 'http://127.0.0.1:4567');
  await rollbackBridge(options);
  assert.deepEqual(current, baseline);
  await applyBridge(options);
  current = { ...baseline, value: 'external' };
  await rollbackBridge(options);
  assert.equal(current.value, 'external');
  assert.ok(!existsSync(paths.stateFile));
});

test('doctor probes HEAD / and counts distinct shared models even when offline', async t => {
  const { paths, ...options } = sandbox(t);
  const gatewayUrl = 'http://localhost:4567';
  const models = [{ id: 'shared' }, { id: 'shared' }, { id: '../bad' }];
  mkdirSync(paths.bridgeDir, { recursive: true });
  writeFileSync(paths.agentStateFile, JSON.stringify({ enabled: true, gatewayUrl, models }));
  const calls = [];
  async function probe(magpieUrl, offline = false) {
    const result = await runDoctor({
      ...options, magpieUrl,
      async fetchImpl(url, { method, redirect }) {
        if (url.endsWith('/healthz')) return Response.json({ ok: true, service: 'magpie-agy-byom' });
        calls.push({ url, method, redirect });
        if (offline) throw new Error('offline');
        return new Response(null, { status: 405 });
      },
    });
    assert.equal(result.bridgeReachable, true);
    assert.equal(result.agentState.modelCount, 1);
    assert.equal(result.modelCount, 1);
    return result.magpieReachable;
  }
  assert.equal(await probe(), true);
  assert.equal(await probe('http://localhost:5000', true), false);
  assert.equal(await probe('http://[::1]:3426'), false);
  assert.deepEqual(calls, [
    { url: `${gatewayUrl}/`, method: 'HEAD', redirect: 'manual' },
    { url: 'http://localhost:5000/', method: 'HEAD', redirect: 'manual' },
  ]);
  assert.ok(!existsSync(paths.slotsFile));
});

test('CLI supports plugin diagnostics and environment management and rejects standalone startup', async t => {
  const { homeDir, paths } = sandbox(t);
  mkdirSync(paths.bridgeDir, { recursive: true });
  writeFileSync(paths.agentStateFile, JSON.stringify(connect({ models: [{ id: 'private-model' }] })));
  const bridge = createBridgeServer({ homeDir, env: {}, port: 0, autoDownload: false });
  const { port, url } = await bridge.start();
  t.after(() => bridge.stop());
  async function cli(...args) {
    const { stdout } = await execute(process.execPath, ['./bin/magpie-agy-byom.mjs', ...args, '--json'], {
      cwd: new URL('../', import.meta.url), timeout: 10000,
      env: { HOME: homeDir, USERPROFILE: homeDir, PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SHELL: '/bin/bash' },
    });
    return JSON.parse(stdout);
  }
  assert.match((await cli('help')).help, /本机服务由 Magpie 启动/);
  await assert.rejects(cli('start'), error => error.code === 1 && /^未知命令/.test(JSON.parse(error.stderr).error));
  const endpoint = ['--port', String(port)];
  const home = ['--home', homeDir];
  const status = await cli('status', ...endpoint);
  assert.equal(status.origin, url);
  assert.equal(status.agentState.modelCount, 1);
  const platformTarget = resolveTransportBinarySpec({ binDir: paths.binDir }).target;
  assert.deepEqual(status.googleTransport, { ready: false, downloading: false, platformTarget, error: 'missing' });
  const doctor = await cli('doctor', ...home, ...endpoint, '--magpie-url', url);
  assert.deepEqual(doctor.googleTransport, { binaryReady: false, platformTarget });
  assert.equal(doctor.bridgeReachable, true);
  assert.equal(doctor.modelCount, 1);
  assert.doesNotMatch(JSON.stringify([status, doctor]), /private-model/);
  assert.equal((await cli('apply', ...home, ...endpoint, '--dry-run')).applied, false);
  assert.equal((await cli('rollback', ...home, '--dry-run')).rolledBack, false);
  if (process.platform !== 'win32') {
    await cli('apply', ...home, ...endpoint);
    assert.ok(existsSync(paths.enabledFile));
    assert.equal((await cli('rollback', ...home)).rolledBack, true);
    assert.ok(!existsSync(paths.enabledFile));
  }
});
