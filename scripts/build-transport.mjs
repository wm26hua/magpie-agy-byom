#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  os: { type: 'string', default: process.platform === 'win32' ? 'windows' : process.platform },
  arch: { type: 'string', default: process.arch === 'x64' ? 'amd64' : process.arch },
  out: { type: 'string' }, check: { type: 'boolean' }, json: { type: 'boolean' },
} });
const { os, arch } = values;
const target = `${os}-${arch}`;

function build(binaryPath) {
  const dir = dirname(binaryPath);
  if (values.out === undefined) {
    const state = lstatSync(dirname(dir), { throwIfNoEntry: false });
    if (state && !state.isDirectory()) throw new Error('Unsafe state directory');
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (values.out === undefined) {
    if (!lstatSync(dir).isDirectory()) throw new Error('Expected a private bin directory');
    if (process.platform !== 'win32') chmodSync(dir, 0o700);
  }
  // Stage on the same filesystem so a failed build leaves an existing helper intact.
  const temp = mkdtempSync(join(dir, '.google-transport-'));
  try {
    const file = join(temp, os === 'windows' ? 'helper.exe' : 'helper');
    execFileSync('go', ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w', '-o', file, '.'], {
      cwd: new URL('../native-src/', import.meta.url),
      env: { ...process.env, CGO_ENABLED: '0', GOOS: os, GOARCH: arch, GOWORK: 'off' },
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    if (process.platform !== 'win32') chmodSync(file, 0o700);
    renameSync(file, binaryPath);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function main() {
  if (values.out === '') throw new Error('Expected a file path for --out');
  if (!['linux', 'darwin', 'windows'].includes(os) || !['amd64', 'arm64'].includes(arch)) {
    throw new Error(`Unsupported transport target ${target}`);
  }
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const name = `google-transport-v${version}-${target}${os === 'windows' ? '.exe' : ''}`;
  const binaryPath = values.out === undefined
    ? join(homedir(), '.config', 'magpie-agy-byom', 'bin', name) : resolve(values.out);
  if (!values.check) build(binaryPath);
  const stat = lstatSync(binaryPath, { throwIfNoEntry: false });
  const exists = stat?.isFile() ?? false;
  const sha256 = exists ? createHash('sha256').update(readFileSync(binaryPath)).digest('hex') : null;
  if (values.json) {
    console.log(JSON.stringify({ target, binaryPath, exists, size: exists ? stat.size : 0, sha256 }));
  } else {
    console.log(`${sha256 ?? 'Missing'}  ${binaryPath}`);
  }
  if (!exists) process.exitCode = 1;
}

try {
  main();
} catch (error) {
  console.error(values.json ? JSON.stringify({ error: error.message }) : error.message);
  process.exitCode = 1;
}
