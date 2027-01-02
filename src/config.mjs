import { isIPv4 } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_CONFIG = Object.freeze({
  host: '127.0.0.1',
  port: 3426,
  magpieUrl: 'http://127.0.0.1:3425',
  officialUrl: 'https://daily-cloudcode-pa.googleapis.com',
  modelPrefix: 'magpie/',
});

export function getStatePaths(homeDir = homedir()) {
  const bridgeDir = join(homeDir, '.config', 'magpie-agy-byom');
  return {
    bridgeDir,
    binDir: join(bridgeDir, 'bin'),
    agentStateFile: join(bridgeDir, 'agent-state.json'),
  };
}

// Only the environment needed to launch powershell.exe reliably.
const POWERSHELL_ENV = new Set([
  'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'PATH', 'PATHEXT', 'TEMP', 'TMP', 'USERPROFILE',
  'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'PSMODULEPATH',
]);

export function scopedPowerShellEnv(env, extra) {
  const safe = Object.entries(env).filter(([name]) => POWERSHELL_ENV.has(name.toUpperCase()));
  return { ...Object.fromEntries(safe), ...extra };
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
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.port === '0' || url.username || url.password) {
    throw new Error(`${name} must be an HTTP(S) base URL without credentials`);
  }
  // Only Cloud Code or a deliberately configured local test server can receive Google auth.
  const cloudCode = name === 'officialUrl' && url.protocol === 'https:' && !url.port &&
    /^(?:(?:daily|autopush)-)?cloudcode-pa\.googleapis\.com$/.test(url.hostname);
  if (!cloudCode && !isLoopback(url.hostname)) {
    throw new Error(`${name} must use loopback${name === 'officialUrl' ? ' or HTTPS Google Cloud Code' : ''}`);
  }
  return url.href.replace(/\/+$/, '');
}

export function loadConfig(overrides = {}, env = process.env) {
  const defaults = DEFAULT_CONFIG;
  const host = overrides.host ?? env.MAGPIE_AGY_BYOM_HOST ?? defaults.host;
  if (!isLoopback(host)) throw new Error('The listening address must be a loopback address');
  const port = Number(overrides.port ?? env.MAGPIE_AGY_BYOM_PORT ?? defaults.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new RangeError('port must be an integer from 0 to 65535');
  const modelPrefix = overrides.modelPrefix ?? defaults.modelPrefix;
  if (typeof modelPrefix !== 'string' || !modelPrefix.trim()) throw new Error('Invalid modelPrefix');
  const magpieUrl = baseUrl('magpieUrl', overrides.magpieUrl ?? env.MAGPIE_URL ?? defaults.magpieUrl);
  const officialUrl = baseUrl('officialUrl', overrides.officialUrl ?? env.OFFICIAL_CLOUD_CODE_URL ?? defaults.officialUrl);
  const statePaths = getStatePaths(overrides.homeDir);
  const noDownload = overrides.autoDownload === false || env.MAGPIE_AGY_BYOM_NO_DOWNLOAD === '1';
  return {
    host: host === '[::1]' ? '::1' : host,
    port,
    magpieUrl,
    officialUrl,
    modelPrefix,
    statePaths,
    agentStateFile: statePaths.agentStateFile,
    binDir: statePaths.binDir,
    noDownload,
    autoDownload: !noDownload,
    goHelperPath: overrides.goHelperPath ?? env.MAGPIE_AGY_BYOM_GO_HELPER,
  };
}
