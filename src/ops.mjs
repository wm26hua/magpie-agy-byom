import { execFile, execFileSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_CONFIG, getStatePaths, scopedPowerShellEnv } from './config.mjs'

const OPEN = '# >>> magpie-agy-byom >>>'
const CLOSE = '# <<< magpie-agy-byom <<<'
const HOOK = `${OPEN}
if [ -r "$HOME/.config/magpie-agy-byom/env.sh" ]; then
  . "$HOME/.config/magpie-agy-byom/env.sh"
fi
${CLOSE}
`

function resolveLoginProfile(homeDir, env = process.env) {
  const shell = env.SHELL
  const zlogin = path.join(homeDir, '.zlogin')
  if (shell?.endsWith('/zsh') || (!shell && lstatSync(zlogin, { throwIfNoEntry: false }))) return zlogin
  if (shell?.endsWith('/bash')) {
    for (const name of ['.bash_profile', '.bash_login']) {
      const profile = path.join(homeDir, name)
      if (lstatSync(profile, { throwIfNoEntry: false })) return profile
    }
  }
  return path.join(homeDir, '.profile')
}

export function getPaths(homeDir = os.homedir(), env = process.env, platform = process.platform) {
  const paths = getStatePaths(homeDir)
  const { bridgeDir } = paths
  const profilePath = platform === 'win32' ? null : resolveLoginProfile(homeDir, env)
  const interactive = profilePath && (path.basename(profilePath) === '.zlogin' ? '.zshrc'
    : env.SHELL?.endsWith('/bash') ? '.bashrc' : null)
  const interactiveProfilePath = interactive && path.join(homeDir, interactive)
  return {
    ...paths,
    enabledFile: path.join(bridgeDir, 'enabled'),
    envShFile: path.join(bridgeDir, 'env.sh'),
    profilePath,
    interactiveProfilePath: interactiveProfilePath && interactiveProfilePath !== profilePath ? interactiveProfilePath : null,
  }
}

export function bridgeOrigin({ host = DEFAULT_CONFIG.host, port = DEFAULT_CONFIG.port }) {
  if (!port) throw new Error('Use a nonzero listening port for this command.')
  return `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`
}

function environmentScript(origin) {
  // Keep the response in a subshell. A timeout can yield a partial body and 200,
  // so require curl itself to succeed before testing the service and HTTP code.
  return `# Sourced by the magpie-agy-byom profile block.
if [ -f "$HOME/.config/magpie-agy-byom/enabled" ] && (
  body=$(command curl -q -fsS --max-time 0.5 --noproxy '*' -w ' HTTP %{http_code}' '${origin}/healthz' 2>/dev/null) || exit 1
  case "$body" in
    *'"ok":true'*'"service":"magpie-agy-byom"'*' HTTP 200'|*'"service":"magpie-agy-byom"'*'"ok":true'*' HTTP 200') true ;;
    *) false ;;
  esac
); then
  export CLOUD_CODE_URL="${origin}"
fi
`
}

function stripHook(text) {
  const start = text.indexOf(OPEN)
  const end = text.indexOf(CLOSE)
  if (start < 0 || end < start) return text
  let after = end + CLOSE.length
  if (text[after] === '\n') after++
  return text.slice(0, start) + text.slice(after)
}

function addHook(file) {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (text.includes(HOOK)) return
  const prefix = text && !text.endsWith('\n') ? `${text}\n` : text
  writeFileSync(file, prefix + HOOK)
}

function removeHook(file) {
  if (!file || !existsSync(file)) return false
  const text = readFileSync(file, 'utf8')
  const clean = stripHook(text)
  if (clean === text) return false
  writeFileSync(file, clean)
  return true
}

function applyPosix({ homeDir, env, platform, origin }) {
  const paths = getPaths(homeDir, env, platform)
  const targets = new Set([paths.profilePath, paths.interactiveProfilePath].filter(Boolean))
  for (const file of targets) addHook(file)
  mkdirSync(paths.bridgeDir, { recursive: true })
  writeFileSync(paths.envShFile, environmentScript(origin), { mode: 0o600 })
  writeFileSync(paths.enabledFile, '1\n', { mode: 0o600 })
}

function disablePosix({ homeDir, env, platform }) {
  const paths = getPaths(homeDir, env, platform)
  rmSync(paths.enabledFile, { force: true })
  const files = new Set([paths.profilePath, paths.interactiveProfilePath].filter(Boolean))
  let restored = false
  for (const file of files) if (removeHook(file)) restored = true
  return restored
}

async function setWindowsEnv(origin, env, execFileImpl) {
  const value = origin === null ? '$null' : `'${origin}'`
  const script = `[Environment]::SetEnvironmentVariable('CLOUD_CODE_URL', ${value}, 'User')`
  const run = execFileImpl ?? execFile
  await promisify(run)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', shell: false, windowsHide: true, stdio: 'pipe', timeout: 3000,
    env: scopedPowerShellEnv(env),
  })
}

export function disableWindowsEnvSync({ env = process.env, execFileSyncImpl = execFileSync } = {}) {
  execFileSyncImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    "[Environment]::SetEnvironmentVariable('CLOUD_CODE_URL', $null, 'User')"], {
    encoding: 'utf8', shell: false, windowsHide: true, stdio: 'pipe', timeout: 3000, env: scopedPowerShellEnv(env),
  })
}

export async function enableEnv({
  host = DEFAULT_CONFIG.host, port = DEFAULT_CONFIG.port,
  homeDir = os.homedir(), env = process.env, platform = process.platform, execFileImpl,
} = {}) {
  if (platform === 'win32') {
    await setWindowsEnv(bridgeOrigin({ host, port }), env, execFileImpl)
    return
  }
  applyPosix({ homeDir, env, platform, origin: bridgeOrigin({ host, port }) })
}

export async function disableEnv({
  homeDir = os.homedir(), env = process.env, platform = process.platform, execFileImpl,
} = {}) {
  if (platform === 'win32') {
    await setWindowsEnv(null, env, execFileImpl)
    return
  }
  return disablePosix({ homeDir, env, platform })
}
