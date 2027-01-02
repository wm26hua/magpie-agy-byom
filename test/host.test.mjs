import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { connect as netConnect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { connect } from '../plugin/agent.js';
import * as plugin from '../plugin/host.js';
import { startHostRuntime } from '../src/host-runtime.mjs';
import { getPaths } from '../src/ops.mjs';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const { main, magpie } = JSON.parse(read('package.json'));
const execute = promisify(execFile);

function tempHome(t, prefix) {
  const homeDir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  return homeDir;
}

test('Magpie registers a zero-config manifest with a single default host export', () => {
  assert.equal(main, './plugin/host.js');
  assert.deepEqual(Object.keys(plugin), ['default']);
  assert.equal(typeof plugin.default, 'function');
  assert.match(read('plugin/host.js'), /await startHostRuntime\(\)/);
  assert.equal(magpie.name, 'magpie-agy-byom');
  assert.equal(magpie.agent, './plugin/agent.js');
  for (const key of ['panels', 'options', 'plugin', 'ui']) assert.equal(magpie[key], undefined, key);
  assert.deepEqual(readdirSync(new URL('../plugin/', import.meta.url)).sort(), ['agent.js', 'host.js']);
});

test('the agent runs in a bare VM sandbox and strips secrets', () => {
  const source = read('plugin/agent.js').replace(/^export /gm, '');
  const bare = runInNewContext(`${source}; ({ agent, connect })`, {});
  assert.equal(bare.agent.id, magpie.name);
  assert.equal(bare.agent.config, '~/.config/magpie-agy-byom/agent-state.json');
  assert.deepEqual(JSON.parse(JSON.stringify(bare.connect())), { enabled: true, models: [] });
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
  assert.throws(() => connect({ gateway: { url: 'http://other.example' } }), /loopback/);
});

test('host runtime shares one listener, stops on stdin end and gates CLOUD_CODE_URL on /healthz', async t => {
  const homeDir = tempHome(t, 'magpie-host-');
  const env = { SHELL: '/bin/bash', MAGPIE_AGY_BYOM_NO_DOWNLOAD: '1' };
  const args = { homeDir, port: 0, platform: 'linux', proc: new EventEmitter(), stdin: new EventEmitter(), env };
  const [runtime, other] = await Promise.all([startHostRuntime(args), startHostRuntime(args)]);
  t.after(runtime.stop);
  assert.equal(runtime, other);
  const { url } = runtime.bridge.getAddress();
  assert.deepEqual(await (await fetch(`${url}/healthz`)).json(), { ok: true, service: 'magpie-agy-byom' });
  const paths = getPaths(homeDir, env, 'linux');
  assert.ok(existsSync(paths.enabledFile) && existsSync(paths.envShFile));
  if (process.platform !== 'win32') {
    const resolve = async () => (await execute('sh', ['-c', '. "$1"; printf %s "$CLOUD_CODE_URL"', 'hook', paths.profilePath], {
      env: { HOME: homeDir, PATH: process.env.PATH, CLOUD_CODE_URL: 'prior' },
    })).stdout;
    assert.equal(await resolve(), url);
    rmSync(paths.enabledFile);
    assert.equal(await resolve(), 'prior');
  }
  const socket = netConnect(runtime.bridge.getAddress().port, '127.0.0.1');
  await once(socket, 'connect');
  socket.write('GET /healthz HTTP/1.1\r\n');
  args.stdin.emit('end');
  assert.equal(runtime.bridge.server.listening, false);
  await runtime.stop();
  socket.destroy();
});

test('stopping a Windows host clears the user CLOUD_CODE_URL variable synchronously', async t => {
  const homeDir = tempHome(t, 'magpie-host-win-');
  const calls = [];
  const order = [];
  const proc = new EventEmitter();
  const stdin = new EventEmitter();
  const args = {
    homeDir, port: 0, platform: 'win32', proc, stdin,
    env: { MAGPIE_AGY_BYOM_NO_DOWNLOAD: '1' },
    execFileImpl(file, argv, options, callback) { calls.push({ file, argv, options }); order.push('enable'); callback(null, ''); },
    execFileSyncImpl(file, argv, options) {
      order.push('disable');
      assert.equal(bridge.server.listening, true);
      calls.push({ file, argv, options });
      return '';
    },
  };
  const { bridge, stop } = await startHostRuntime(args);
  t.after(stop);
  const { port } = bridge.getAddress();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'powershell.exe');
  assert.match(calls[0].argv.at(-1), new RegExp(`SetEnvironmentVariable\\('CLOUD_CODE_URL', 'http://127\\.0\\.0\\.1:${port}', 'User'\\)`));
  // Magpie's readline close handler can synchronously exit right after stdin ends.
  proc.once('exit', () => order.push('exit'));
  stdin.on('end', () => proc.emit('exit'));
  stdin.emit('end');
  assert.deepEqual(order, ['enable', 'disable', 'exit']);
  assert.equal(calls.length, 2);
  assert.match(calls[1].argv.at(-1), /SetEnvironmentVariable\('CLOUD_CODE_URL', \$null, 'User'\)/);
  await stop();
  assert.equal(calls.length, 2);
});
