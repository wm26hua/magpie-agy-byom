import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizeGatewayUrl } from '../plugin/agent.js';

export const DEFAULT_CONFIG = Object.freeze({
  host: '127.0.0.1',
  port: 3426,
  magpieUrl: 'http://127.0.0.1:3425',
  officialUrl: 'https://daily-cloudcode-pa.googleapis.com',
  modelPrefix: 'magpie/',
  drainTimeoutMs: 15_000,
  shellMode: 'app',
  googleTransport: 'auto',
  thoughtSignatureStore: true,
});

export function getStatePaths(homeDir = homedir()) {
  const bridgeDir = join(homeDir, '.config', 'magpie-agy-byom');
  return {
    bridgeDir,
    binDir: join(bridgeDir, 'bin'),
    agentStateFile: join(bridgeDir, 'agent-state.json'),
    slotsFile: join(bridgeDir, 'slots.json'),
    signaturesFile: join(bridgeDir, 'signatures.json'),
  };
}

export const isShellMode = mode => ['app', 'all', 'off'].includes(mode);
export const isGoogleTransport = mode => mode === 'auto' || mode === 'fetch';

const POWERSHELL_ENV = new Set([
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE',
  'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PSMODULEPATH',
]);

export function scopedPowerShellEnv(env, extra) {
  const safe = Object.entries(env).filter(([name]) => POWERSHELL_ENV.has(name.toUpperCase()));
  return { ...Object.fromEntries(safe), ...extra };
}

export function resolveShellMode(shellMode = DEFAULT_CONFIG.shellMode) {
  if (!isShellMode(shellMode)) throw new TypeError('shellMode must be app, all or off.');
  return shellMode;
}

export function isLoopback(host) {
  return host === 'localhost' || host === '::1' || host === '[::1]' ||
    (isIPv4(host) && host.startsWith('127.'));
}

export function loopbackPort(url) {
  const { hostname, port, protocol } = new URL(url);
  if (isLoopback(hostname)) return Number(port || (protocol === 'https:' ? 443 : 80));
}

export function baseUrl(name, value) {
  if (name === 'gatewayUrl') return normalizeGatewayUrl(value);
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.port === '0' || url.username || url.password ||
      url.href.includes('?') || url.href.includes('#')) {
    throw new Error(`${name} must be an HTTP(S) base URL without credentials, query or fragment`);
  }
  // Only Cloud Code or a deliberately configured local test server can receive Google auth.
  const cloudCode = name === 'officialUrl' && url.protocol === 'https:' && !url.port &&
    /^(?:(?:daily|autopush)-)?cloudcode-pa\.googleapis\.com$/.test(url.hostname);
  if (!cloudCode && !isLoopback(url.hostname)) {
    throw new Error(`${name} must use loopback${name === 'officialUrl' ? ' or HTTPS Google Cloud Code' : ''}`);
  }
  return url.href.replace(/\/+$/, '');
}

function integer(name, value, min, max) {
  if (!/^\d+$/.test(String(value)) || Number(value) < min || Number(value) > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
  }
  return Number(value);
}

export function parseMagpiePluginOptions(raw) {
  const allowed = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return allowed;
  const { gatewayPort } = raw;
  if (Number.isInteger(gatewayPort) && gatewayPort >= 1024 && gatewayPort <= 65535 && gatewayPort !== DEFAULT_CONFIG.port) {
    allowed.magpieUrl = `http://127.0.0.1:${gatewayPort}`;
  }
  if (isShellMode(raw.shellMode)) allowed.shellMode = raw.shellMode;
  if (isGoogleTransport(raw.googleTransport)) allowed.googleTransport = raw.googleTransport;
  if (typeof raw.thoughtSignatureStore === 'boolean') allowed.thoughtSignatureStore = raw.thoughtSignatureStore;
  return allowed;
}

export function loadConfig(overrides = {}, env = process.env, pluginOptions = {}) {
  const defaults = DEFAULT_CONFIG;
  const options = parseMagpiePluginOptions(pluginOptions);
  const host = overrides.host ?? env.MAGPIE_AGY_BYOM_HOST ?? defaults.host;
  if (!isLoopback(host)) throw new Error('The listening address must be a loopback address');
  const modelPrefix = overrides.modelPrefix ?? defaults.modelPrefix;
  if (typeof modelPrefix !== 'string' || !modelPrefix.trim()) throw new Error('Invalid modelPrefix');
  const port = integer('port', overrides.port ?? env.MAGPIE_AGY_BYOM_PORT ?? defaults.port, 0, 65535);
  const magpieUrl = baseUrl('magpieUrl', overrides.magpieUrl ?? env.MAGPIE_URL ??
    options.magpieUrl ?? defaults.magpieUrl);
  const officialUrl = baseUrl('officialUrl', overrides.officialUrl ?? env.OFFICIAL_CLOUD_CODE_URL ?? defaults.officialUrl);
  const shellMode = resolveShellMode(overrides.shellMode === undefined ? options.shellMode : overrides.shellMode);
  const thoughtSignatureStore = overrides.thoughtSignatureStore ?? options.thoughtSignatureStore ?? defaults.thoughtSignatureStore;
  if (typeof thoughtSignatureStore !== 'boolean') throw new TypeError('thoughtSignatureStore must be a boolean.');
  const googleTransport = overrides.googleTransport ?? env.MAGPIE_AGY_BYOM_GOOGLE_TRANSPORT ??
    options.googleTransport ?? defaults.googleTransport;
  if (!isGoogleTransport(googleTransport)) throw new TypeError('googleTransport must be auto or fetch.');
  const paths = getStatePaths(overrides.homeDir);
  return {
    host: host === '[::1]' ? '::1' : host,
    port,
    magpieUrl,
    officialUrl,
    modelPrefix,
    drainTimeoutMs: integer('drainTimeoutMs',
      overrides.drainTimeoutMs ?? env.MAGPIE_AGY_BYOM_DRAIN_TIMEOUT_MS ?? defaults.drainTimeoutMs, 500, 60_000),
    shellMode,
    thoughtSignatureStore,
    googleTransport,
    goHelperPath: overrides.goHelperPath ?? env.MAGPIE_AGY_BYOM_GO_HELPER,
    autoDownload: overrides.autoDownload !== false && env.MAGPIE_AGY_BYOM_NO_DOWNLOAD !== '1',
    binDir: overrides.binDir ?? paths.binDir,
    agentStateFile: overrides.agentStateFile === undefined ? paths.agentStateFile : overrides.agentStateFile,
    slotsFile: overrides.slotsFile === undefined ? paths.slotsFile : overrides.slotsFile,
    signaturesFile: overrides.signaturesFile === undefined ? paths.signaturesFile : overrides.signaturesFile,
  };
}
