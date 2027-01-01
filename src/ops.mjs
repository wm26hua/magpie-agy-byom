import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { loadConfig, DEFAULT_CONFIG, isLoopback } from './config.mjs'
import { fetchMagpieModels } from './catalog.mjs'

const OPEN = '# >>> magpie-agy-bridge >>>'
const CLOSE = '# <<< magpie-agy-bridge <<<'
const HOOK = `${OPEN}
if [ -r "$HOME/.config/magpie-agy-bridge/env.sh" ]; then
  . "$HOME/.config/magpie-agy-bridge/env.sh"
fi
${CLOSE}
`
const PREFIX = 'magpie-bridge/'
const NATIVE_TAKEOVER = 'managed-by-magpie-native-takeover'
const managedByMagpie = settings => settings.magpieAgyBridgeConnected === true
const digest = text => text === null ? null : createHash('sha256').update(text).digest('hex')
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const json = value => JSON.stringify(value, null, 2) + '\n'

export function resolveLoginProfile(homeDir, env = process.env) {
  const shell = env.SHELL
  const zlogin = path.join(homeDir, '.zlogin')
  if (shell?.endsWith('/zsh') || (!shell && lstatSync(zlogin, { throwIfNoEntry: false }))) return zlogin
  if (shell?.endsWith('/bash')) {
    const bashProfile = path.join(homeDir, '.bash_profile')
    if (lstatSync(bashProfile, { throwIfNoEntry: false })) return bashProfile
  }
  return path.join(homeDir, '.profile')
}

export function getPaths(homeDir = os.homedir(), env = process.env, platform) {
  const bridgeDir = path.join(homeDir, '.config', 'magpie-agy-bridge')
  const profilePath = platform === 'win32' ? null : resolveLoginProfile(homeDir, env)
  return {
    bridgeDir,
    backupsDir: path.join(bridgeDir, 'backups'),
    enabledFile: path.join(bridgeDir, 'enabled'),
    envShFile: path.join(bridgeDir, 'env.sh'),
    stateFile: path.join(bridgeDir, 'state.json'),
    profilePath,
    zloginPath: profilePath, // Compatibility with callers of the original zsh-only API.
    settingsPath: path.join(homeDir, '.gemini', 'antigravity', 'settings.json'),
  }
}

export function bridgeOrigin({ host, port }) {
  if (!port) throw new Error('Use a nonzero bridge port for this command.')
  return `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`
}

async function healthy(origin, fetchImpl) {
  try {
    const response = await fetchImpl(`${origin}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(1500) })
    await response.body?.cancel()
    return response.status === 200
  } catch { return false }
}

function environmentScript(origin) {
  // curl -q ignores user curlrc. Refuse redirects, proxying, and partial timeouts.
  return `# Sourced by the magpie-agy-bridge login block.
if [ "\${ANTIGRAVITY_RESOLVING_ENVIRONMENT:-}" = 1 ] &&
   [ -f "$HOME/.config/magpie-agy-bridge/enabled" ] &&
   [ "$(command curl -q -fsS --max-time 0.5 --noproxy '*' -o /dev/null -w '%{http_code}' '${origin}/healthz' 2>/dev/null || printf failed)" = 200 ]; then
  export CLOUD_CODE_URL="${origin}"
  export GOOGLE_GEMINI_BASE_URL="${origin}"
  if [ "\${AICODE_ENDPOINT_URL:-}" = 'http://127.0.0.1:24180' ]; then
    unset AICODE_ENDPOINT_URL
  fi
fi
`
}

function snapshot(file) {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat) return { file, text: null, mode: 0o600 }
  if (!stat.isFile()) throw new Error(`Refusing to replace a link or special file (${path.basename(file)}).`)
  const bytes = readFileSync(file)
  if (!isUtf8(bytes)) throw new Error(`Expected UTF-8 in ${path.basename(file)}.`)
  return { file, text: bytes.toString(), mode: stat.mode & 0o777 }
}

function parseObject(snap) {
  if (snap.text === null) return {}
  // Parser errors can contain excerpts from user settings. Never echo them.
  try {
    const value = JSON.parse(snap.text)
    if (isRecord(value)) return value
  } catch {}
  throw new Error(`Expected a JSON object in ${path.basename(snap.file)}. Repair it before continuing.`)
}

function privateDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory()) throw new Error('The bridge directory must be a real directory.')
  chmodSync(dir, 0o700)
}

// Keep replacements on the same filesystem and avoid clobbering intervening edits.
function replace(before, text, mode = before.mode) {
  const current = snapshot(before.file)
  if (current.text !== before.text || current.mode !== before.mode) {
    throw new Error(`Concurrent edit of ${path.basename(before.file)}. Retry the command.`)
  }
  if (text === null) return rmSync(before.file, { force: true })
  const tmp = `${before.file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
    chmodSync(tmp, mode)
    renameSync(tmp, before.file)
  } finally { rmSync(tmp, { force: true }) }
}

function commit(changes) {
  const undo = []
  try {
    for (const [before, text, mode = before.mode] of changes) {
      if (before.text === text && before.mode === mode) continue
      replace(before, text, mode)
      undo.unshift([{ file: before.file, text, mode: text === null ? 0o600 : mode }, before.text, before.mode])
    }
  } catch (error) {
    let failed = false
    for (const args of undo) {
      try { replace(...args) } catch { failed = true }
    }
    if (failed) throw new Error('A file changed during setup. Check the private backups before retrying.')
    throw error
  }
}

function readState(file) {
  const snap = snapshot(file)
  const state = parseObject(snap)
  if (snap.text !== null && (state.version !== 1 || !isRecord(state.managedModelHashes) || !isRecord(state.files))) {
    throw new Error('Unsupported bridge state. Check the private backups before continuing.')
  }
  return { snap, state }
}

// A later host can inherit a different SHELL. Limit saved names to known profiles.
// Version 1 originally recorded only a zlogin snapshot.
function installedProfile(paths, state) {
  if (!state.files?.zlogin) return paths.profilePath
  const name = state.profile ?? '.zlogin'
  if (!['.zlogin', '.bash_profile', '.profile'].includes(name)) throw new Error('Invalid login profile in bridge state.')
  return path.join(path.dirname(paths.profilePath), name)
}

function stripHook(text, separator) {
  if (!text || (!text.includes(OPEN) && !text.includes(CLOSE))) return text
  const index = text.indexOf(HOOK)
  if (index < 0 || (index > 0 && text[index - 1] !== '\n') ||
      text.split(OPEN).length !== 2 || text.split(CLOSE).length !== 2) {
    throw new Error('The managed login block was edited. Review its markers before retrying.')
  }
  const tail = text.slice(index + HOOK.length)
  return text.slice(0, separator && !tail && index > 0 ? index - 1 : index) + tail
}

function modelRows(settings, create) {
  if (create && !Object.hasOwn(settings, 'customModelsConfig')) settings.customModelsConfig = {}
  const config = settings.customModelsConfig
  if (config === undefined) return {}
  if (!isRecord(config)) throw new Error('Expected customModelsConfig to be an object.')
  if (create && !Object.hasOwn(config, 'customModels')) config.customModels = {}
  if (config.customModels === undefined) return {}
  if (!isRecord(config.customModels)) throw new Error('Expected customModels to be an object.')
  return config.customModels
}

function removeOwned(rows, state) {
  const removed = []
  for (const [key, hash] of Object.entries(state.managedModelHashes ?? {})) {
    if (!key.startsWith(PREFIX) || !Object.hasOwn(rows, key) || digest(JSON.stringify(rows[key])) !== hash) continue
    delete rows[key]
    removed.push(key)
  }
  return removed
}

function pruneContainers(settings, state) {
  const config = settings.customModelsConfig
  if (state.createdModels && !Object.keys(config.customModels).length) delete config.customModels
  if (state.createdConfig && !Object.keys(config).length) delete settings.customModelsConfig
}

function syncModels(snap, settings, state, models, origin) {
  const createdConfig = state.createdConfig || settings.customModelsConfig === undefined
  const createdModels = state.createdModels || settings.customModelsConfig?.customModels === undefined
  const rows = modelRows(settings, true)
  const removed = removeOwned(rows, state)
  const hashes = {}
  for (const { id, displayName } of models) {
    const key = PREFIX + id
    if (Object.hasOwn(rows, key)) continue // Existing or individually edited row.
    const wireId = id.split('/').map(encodeURIComponent).join('/')
    const row = { label: `${displayName || id} (Magpie)`, modelName: `gemini-api://${origin}/models/${wireId}` }
    rows[key] = row
    hashes[key] = digest(JSON.stringify(row))
  }
  if (Object.keys(hashes).length) return { text: json(settings), hashes, createdConfig, createdModels }
  if (removed.length) pruneContainers(settings, state)
  return { text: removed.length ? json(settings) : snap.text, hashes }
}

function saveSnapshot(dir, snap, next, previous) {
  if (snap.text !== null) {
    writeFileSync(path.join(dir, path.basename(snap.file)), snap.text, { flag: 'wx', mode: 0o600 })
  }
  const sha256 = digest(snap.text)
  // Carry the first clean baseline through repeated applies. Once the user edits
  // a file, subsequent rollbacks must work selectively instead of rewinding it.
  const baseline = !previous ? { dir, sha256, mode: snap.mode }
    : previous.appliedSha256 === sha256 ? previous.baseline : null
  return { sha256, appliedSha256: digest(next), baseline }
}

const WINDOWS_INSTANCE = randomUUID()
const WINDOWS_KEYS = ['CLOUD_CODE_URL', 'GOOGLE_GEMINI_BASE_URL', 'AICODE_ENDPOINT_URL']
const OLD_AICODE = 'http://127.0.0.1:24180'
const absent = { existed: false, value: null, kind: null }
const literal = value => value === null ? absent : { existed: true, value, kind: 'REG_SZ' }
const sameValue = (a, b) => a.existed === b.existed && a.kind === b.kind && a.value === b.value

// The script is constant. Raw values, including unexpanded %references%, travel
// as JSON in a private child environment and never become PowerShell source.
const WINDOWS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = $env:MAGPIE_BRIDGE_ENV_REQUEST | ConvertFrom-Json
function Read-Value($name) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
  try {
    if ($key -and $key.GetValueNames() -contains $name) {
      $kind = switch ($key.GetValueKind($name).ToString()) {
        'String' { 'REG_SZ' }
        'ExpandString' { 'REG_EXPAND_SZ' }
        default { throw 'Unsupported environment value type' }
      }
      $value = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
      return @{existed=$true; value=$value; kind=$kind}
    }
    return @{existed=$false; value=$null; kind=$null}
  } finally { if ($key) { $key.Close() } }
}
function Same-Value($a, $b) {
  return $a.existed -eq $b.existed -and $a.kind -ceq $b.kind -and [string]::Equals($a.value, $b.value, [StringComparison]::Ordinal)
}
$result = @{}
$notify = $false
foreach ($name in 'CLOUD_CODE_URL','GOOGLE_GEMINI_BASE_URL','AICODE_ENDPOINT_URL') {
  $current = Read-Value $name
  $change = $request.changes.$name
  if ($change -and (Same-Value $current $change.expected)) {
    $target = $change.target
    if ($target.existed -and ($target.kind -eq 'REG_EXPAND_SZ' -or $target.value.Length -eq 0)) {
      # .NET Framework treats empty strings as deletions and defaults to REG_SZ.
      $kind = if ($target.kind -eq 'REG_EXPAND_SZ') { 'ExpandString' } else { 'String' }
      $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
      try { $key.SetValue($name, [string]$target.value, [Microsoft.Win32.RegistryValueKind]$kind) }
      finally { $key.Close() }
      $notify = $true
    } else {
      [Environment]::SetEnvironmentVariable($name, $target.value, 'User')
      $notify = $false
    }
    $current = Read-Value $name
    if (-not (Same-Value $current $target)) { throw 'Environment write failed' }
  }
  $result[$name] = $current
}
# Ordinary User writes already broadcast WM_SETTINGCHANGE. Notify Explorer if
# the final update was instead an exact raw registry restoration.
if ($notify) {
  Add-Type -Namespace Magpie -Name Notifications -MemberDefinition '
    [System.Runtime.InteropServices.DllImport("user32.dll", CharSet=System.Runtime.InteropServices.CharSet.Unicode)]
    public static extern System.IntPtr SendMessageTimeout(System.IntPtr hwnd, uint msg, System.UIntPtr wparam, string text, uint flags, uint timeout, System.IntPtr result);'
  [void][Magpie.Notifications]::SendMessageTimeout([IntPtr]65535, 26, [UIntPtr]::Zero, 'Environment', 2, 200, [IntPtr]::Zero)
}
$result | ConvertTo-Json -Depth 4 -Compress`

function registryValue(raw) {
  if (raw === undefined || raw?.existed === false) return absent
  if (raw?.existed !== true || !['REG_SZ', 'REG_EXPAND_SZ'].includes(raw.kind) || typeof raw.value !== 'string') {
    throw new Error('Invalid Windows environment record.')
  }
  return { existed: true, value: raw.value, kind: raw.kind }
}

function windowsRequest({ homeDir, execFileImpl, execFileSyncImpl, signal }, request, sync = false) {
  // A different --home never redirects HKCU. Only injected test doubles can
  // service a request outside the actual Windows user's profile.
  const useSync = sync || (!execFileImpl && !!execFileSyncImpl)
  const run = useSync ? execFileSyncImpl ?? execFileSync : execFileImpl ?? execFile
  if ((run === execFile || run === execFileSync) && (process.platform !== 'win32' || homeDir !== os.homedir())) {
    throw new Error('Windows environment access requires the current Windows user profile.')
  }
  const args = ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT]
  const options = {
    encoding: 'utf8', shell: false, windowsHide: true, stdio: 'pipe', timeout: useSync ? 1800 : 3000,
    env: { ...process.env, MAGPIE_BRIDGE_ENV_REQUEST: JSON.stringify(request) },
  }
  const failed = () => { throw new Error('Could not update or read the Windows user environment. Run doctor and retry.') }
  const parse = output => {
    const raw = JSON.parse(String(output.stdout ?? output).trim())
    if (!isRecord(raw)) failed()
    return Object.fromEntries(WINDOWS_KEYS.map(name => [name, registryValue(raw[name])]))
  }
  signal?.throwIfAborted()
  try {
    if (useSync) return parse(run('powershell.exe', args, options))
    return promisify(run)('powershell.exe', args, { ...options, signal }).then(parse).catch(failed)
  } catch { failed() }
}

function windowsEntries(state) {
  if (!state.windowsEnv) return {}
  const { instanceId, entries } = state.windowsEnv
  const invalid = () => { throw new Error('Invalid Windows recovery journal.') }
  const validEndpoint = value => {
    const url = URL.canParse(value) && new URL(value)
    return url && isLoopback(url.hostname) && value === `http://${url.hostname}:${url.port || 80}`
  }
  if (typeof instanceId !== 'string' || !instanceId || !isRecord(entries)) invalid()
  for (const [name, entry] of Object.entries(entries)) {
    if (!WINDOWS_KEYS.includes(name) || !isRecord(entry?.baseline)) invalid()
    const baseline = registryValue(entry.baseline)
    if (name === 'AICODE_ENDPOINT_URL') {
      if (entry.applied !== null || baseline.value !== OLD_AICODE || entry.previousApplied !== undefined) invalid()
    } else if (!validEndpoint(entry.applied) || (entry.previousApplied !== undefined && !validEndpoint(entry.previousApplied))) {
      invalid()
    }
  }
  return entries
}

async function planWindowsEnv(options, state, origin) {
  const previous = windowsEntries(state)
  const current = await windowsRequest(options, { action: 'read' })
  options.signal?.throwIfAborted()
  const entries = {}
  const changes = {}
  for (const name of WINDOWS_KEYS) {
    const before = current[name]
    const prior = previous[name]
    const owned = prior && (sameValue(before, literal(prior.applied)) ||
      (prior.previousApplied && sameValue(before, literal(prior.previousApplied))))
    const applied = name === 'AICODE_ENDPOINT_URL' ? null : origin
    if (!owned && applied === null && before.value !== OLD_AICODE) continue
    const target = literal(applied)
    // Do not adopt an unrelated identical value or reclaim someone else's edit.
    if (!owned && prior && !sameValue(before, prior.baseline)) {
      entries[name] = prior
      continue
    }
    if (!owned && sameValue(before, target)) continue
    entries[name] = { baseline: owned ? prior.baseline : before, applied }
    if (!sameValue(before, target)) {
      changes[name] = { expected: before, target }
      // A crash during a port change can leave either managed URL in HKCU.
      if (owned) entries[name].previousApplied = before.value
    }
  }
  return { journal: { instanceId: options.instanceId, entries }, changes }
}

function restoreWindowsEnv(options, { snap, state }, sync) {
  const entries = Object.entries(windowsEntries(state))
  function request(payload, next) {
    const result = windowsRequest(options, payload, sync)
    return sync ? next(result) : Promise.resolve(result).then(next)
  }
  function restore(current) {
    const changes = {}
    for (const [name, { baseline, applied, previousApplied }] of entries) {
      const oldPort = previousApplied && sameValue(current[name], literal(previousApplied))
      changes[name] = { expected: literal(oldPort ? previousApplied : applied), target: registryValue(baseline) }
    }
    // PowerShell rechecks ownership immediately before each mutation. A retry
    // after an interrupted restore skips keys that no longer match our value.
    return request({ action: 'restore', changes }, after => {
      for (const [name, { expected, target }] of Object.entries(changes)) {
        if (sameValue(after[name], expected) && !sameValue(after[name], target)) {
          throw new Error('Windows environment restoration is incomplete. Retry rollback.')
        }
      }
      const { windowsEnv, ...remaining } = state
      const keep = state.settingsManaged || state.files.zlogin || Object.keys(state.managedModelHashes).length
      replace(snap, keep ? json(remaining) : null, 0o600)
      return true
    })
  }
  // Normal shutdown uses just one child process. Only interrupted port changes
  // need a preliminary read to distinguish the two possible owned endpoints.
  return entries.some(([, entry]) => entry.previousApplied) ? request({ action: 'read' }, restore) : restore()
}

export function cleanupWindowsEnvSync({
  homeDir = os.homedir(), platform = process.platform, execFileSyncImpl, instanceId = WINDOWS_INSTANCE,
} = {}) {
  if (platform !== 'win32') return false
  const paths = getPaths(path.resolve(homeDir), {}, platform)
  const saved = readState(paths.stateFile)
  if (saved.state.windowsEnv?.instanceId !== instanceId) return false
  return restoreWindowsEnv({ homeDir, execFileSyncImpl }, saved, true)
}

function loginPlan(paths, state, origin) {
  const previousProfile = installedProfile(paths, state)
  const moving = previousProfile !== paths.profilePath
  const previousLogin = moving ? undefined : state.files?.zlogin
  const login = snapshot(paths.profilePath)
  const script = snapshot(paths.envShFile)
  const enabled = snapshot(paths.enabledFile)
  const separatorOwned = state.separator && previousLogin?.appliedSha256 === digest(login.text)
  const original = stripHook(login.text, separatorOwned) ?? ''
  const installed = login.text?.includes(HOOK)
  const separator = installed ? !!separatorOwned : !!original && !original.endsWith('\n')
  const newLogin = installed ? login.text : original + (separator ? '\n' : '') + HOOK
  return {
    login, newLogin, separator, previousLogin,
    installed: installed && !!previousLogin,
    updateScript: [script, environmentScript(origin), 0o600],
    enable: [enabled, '1\n', 0o600],
    oldHook: moving ? removeHook(previousProfile, state, paths.backupsDir) : null,
  }
}

export async function applyBridge({
  homeDir = os.homedir(), env = process.env, port = DEFAULT_CONFIG.port, host = DEFAULT_CONFIG.host,
  syncSettings = false, dryRun = false, skipHealthCheck = false,
  magpieUrl = DEFAULT_CONFIG.magpieUrl, fetchImpl = fetch,
  platform = process.platform, execFileImpl, execFileSyncImpl, instanceId = WINDOWS_INSTANCE, signal,
} = {}) {
  const config = loadConfig({ host, port, magpieUrl }, {})
  const origin = bridgeOrigin(config)
  if (!dryRun && !skipHealthCheck && !(await healthy(origin, fetchImpl))) {
    throw new Error(`No healthy bridge at ${origin}/healthz. Start the bridge with the same host and port, then retry apply.`)
  }
  const paths = getPaths(path.resolve(homeDir), env, platform)
  const { snap, state } = readState(paths.stateFile)
  const windows = platform === 'win32'
  const profile = windows ? null : loginPlan(paths, state, origin)
  const settings = syncSettings ? snapshot(paths.settingsPath) : null
  const object = syncSettings ? parseObject(settings) : null
  const skipSync = syncSettings && managedByMagpie(object)
  const shouldSync = syncSettings && !skipSync
  let sync = {
    text: settings?.text, hashes: state.managedModelHashes ?? {},
    createdConfig: state.createdConfig, createdModels: state.createdModels,
  }
  if (shouldSync) {
    const models = await fetchMagpieModels(config.magpieUrl, { fetchImpl }).catch(() => {
      throw new Error('Unable to read the Magpie catalog. Check --magpie-url and run doctor.')
    })
    sync = syncModels(settings, object, state, models, origin)
  }
  const { text: newSettings, hashes, createdConfig, createdModels } = sync
  const result = {
    applied: !dryRun, backupDir: null, envShPath: windows ? null : paths.envShFile,
    zloginUpdated: !!profile && profile.newLogin !== profile.login.text, settingsUpdated: newSettings !== settings?.text,
    managedModelKeys: Object.keys(hashes), dryRun,
  }
  if (skipSync) result.settingsSkippedReason = NATIVE_TAKEOVER
  if (dryRun) return result

  // Host reloads need no new snapshot. A changed port affects only the script.
  if (!syncSettings && profile?.installed) {
    commit([profile.updateScript, profile.enable])
    return result
  }

  const options = { homeDir, execFileImpl, execFileSyncImpl, instanceId, signal }
  const registry = windows && await planWindowsEnv(options, state, origin)
  signal?.throwIfAborted()
  privateDirectory(paths.bridgeDir)
  if (profile || shouldSync) {
    privateDirectory(paths.backupsDir)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    result.backupDir = mkdtempSync(path.join(paths.backupsDir, stamp + '-'))
  }
  const dir = result.backupDir
  // An empty catalog removes the last row but does not end this installation.
  // Keep the same restoration baseline until rollback, even across empty syncs.
  const hadSync = state.settingsManaged || !!state.managedModelKeys?.length
  const settingsBackup = shouldSync
    ? saveSnapshot(dir, settings, newSettings, hadSync ? state.files.settings : null)
    : state.files?.settings
  const next = {
    version: 1, backupDir: dir ?? state.backupDir, createdConfig, createdModels,
    settingsManaged: hadSync || result.settingsUpdated,
    managedModelKeys: result.managedModelKeys, managedModelHashes: hashes,
    files: { settings: settingsBackup },
  }
  const changes = []
  if (profile) {
    const { login, newLogin, previousLogin, oldHook } = profile
    next.profile = path.basename(login.file)
    next.separator = profile.separator
    next.files.zlogin = saveSnapshot(dir, login, newLogin, previousLogin)
    changes.push(profile.updateScript, [login, newLogin])
    if (oldHook) changes.push(oldHook)
  }
  if (dir) writeFileSync(path.join(dir, 'state.json'), json(next), { flag: 'wx', mode: 0o600 })
  if (result.settingsUpdated) {
    mkdirSync(path.dirname(settings.file), { recursive: true, mode: 0o700 })
    changes.push([settings, newSettings])
  }
  // Persist the first raw baseline and owner before the first HKCU mutation.
  if (registry) next.windowsEnv = registry.journal
  changes.push([snap, json(next), 0o600])
  if (profile) changes.push(profile.enable)
  commit(changes)
  if (registry) {
    const updates = Object.entries(registry.changes)
    if (updates.length) {
      const after = await windowsRequest(options, { action: 'apply', changes: registry.changes })
      if (updates.some(([name, change]) => !sameValue(after[name], change.target))) {
        throw new Error('Windows environment changed during setup. Run doctor and retry.')
      }
      if (updates.some(([name]) => registry.journal.entries[name].previousApplied)) {
        const previous = { ...snapshot(paths.stateFile), text: json(next) }
        for (const [name] of updates) delete registry.journal.entries[name].previousApplied
        replace(previous, json(next), 0o600)
      }
    }
    result.windowsEnvApplied = Object.keys(registry.journal.entries).length > 0
  }
  return result
}

function restoredChange(snap, record, backupsDir, restoreBackup, next) {
  const base = record?.baseline
  if (base && digest(snap.text) === record.appliedSha256) {
    if (base.sha256 === null) return [snap, null]
    if (restoreBackup) {
      if (path.dirname(base.dir) !== backupsDir) throw new Error('Invalid backup location in bridge state.')
      const backup = snapshot(path.join(base.dir, path.basename(snap.file)))
      if (digest(backup.text) !== base.sha256) throw new Error('Backup checksum mismatch. Retry rollback without --restore-backup.')
      return [snap, backup.text, base.mode]
    }
  }
  return [snap, next]
}

function removeHook(file, state, backupsDir, restoreBackup = false) {
  const login = snapshot(file)
  const record = state.files?.zlogin
  const separatorOwned = state.separator && record?.appliedSha256 === digest(login.text)
  const clean = stripHook(login.text, separatorOwned)
  if (clean === login.text) return null
  return restoredChange(login, record, backupsDir, restoreBackup, clean)
}

export async function rollbackBridge({
  homeDir = os.homedir(), env = process.env, restoreBackup = false, dryRun = false, hookOnly = false,
  platform = process.platform, execFileImpl, execFileSyncImpl, signal,
} = {}) {
  const paths = getPaths(path.resolve(homeDir), env, platform)
  const windows = platform === 'win32'
  // Disable first. Even an unreadable settings file must not leave routing on.
  let disabled = false
  if (windows) {
    const saved = readState(paths.stateFile)
    if (saved.state.windowsEnv && !dryRun) {
      disabled = await restoreWindowsEnv({ homeDir, execFileImpl, execFileSyncImpl, signal }, saved, false)
    }
  } else {
    const enabled = snapshot(paths.enabledFile)
    disabled = enabled.text !== null
    if (!dryRun && disabled) replace(enabled, null)
  }
  const { snap, state } = readState(paths.stateFile)
  const hook = !windows && removeHook(installedProfile(paths, state), state, paths.backupsDir, restoreBackup)
  const changes = hook ? [hook] : []
  let removedModelKeys = []
  let settingsRestored = false
  const hasRows = !!Object.keys(state.managedModelHashes ?? {}).length
  const pendingSettings = hasRows || state.settingsManaged
  let skipSettings = false
  if (pendingSettings && !hookOnly) {
    const settings = snapshot(paths.settingsPath)
    const object = parseObject(settings)
    skipSettings = managedByMagpie(object)
    if (!skipSettings) {
      if (hasRows) removedModelKeys = removeOwned(modelRows(object, false), state)
      if (removedModelKeys.length) pruneContainers(object, state)
      const text = removedModelKeys.length ? json(object) : settings.text
      const change = restoredChange(settings, state.files?.settings, paths.backupsDir, restoreBackup, text)
      settingsRestored = change[1] !== settings.text
      if (settingsRestored) changes.push(change)
    }
  }
  // Automatic hook removal must preserve any pending CLI rollback and its baseline.
  if (!skipSettings && !(hookOnly && pendingSettings) && snap.text !== null) changes.push([snap, null])
  const rolledBack = disabled || changes.length > 0
  if (!dryRun) commit(changes)
  const result = {
    rolledBack: !dryRun && rolledBack, zloginRestored: !!hook,
    settingsRestored, removedModelKeys, dryRun,
  }
  if (skipSettings) result.settingsSkippedReason = NATIVE_TAKEOVER
  return result
}

export async function syncShellHookPreference({
  autoConfigureShellHook = true, homeDir = os.homedir(), env = process.env,
  port = DEFAULT_CONFIG.port, host = DEFAULT_CONFIG.host, skipHealthCheck = true, fetchImpl = fetch,
  platform = process.platform, execFileImpl, execFileSyncImpl, instanceId, signal,
} = {}) {
  const context = { homeDir, env, platform, execFileImpl, execFileSyncImpl, signal }
  if (autoConfigureShellHook === false) return rollbackBridge({ ...context, hookOnly: true })
  if (autoConfigureShellHook !== true) throw new TypeError('autoConfigureShellHook must be a boolean.')
  return applyBridge({ ...context, instanceId, port, host, syncSettings: false, skipHealthCheck, fetchImpl })
}

export async function runDoctor({
  homeDir = os.homedir(), env = process.env, port = DEFAULT_CONFIG.port, host = DEFAULT_CONFIG.host,
  magpieUrl = DEFAULT_CONFIG.magpieUrl, fetchImpl = fetch,
  platform = process.platform, execFileImpl, execFileSyncImpl,
} = {}) {
  const config = loadConfig({ host, port, magpieUrl }, {})
  const paths = getPaths(homeDir, env, platform)
  const [models, bridgeReachable] = await Promise.all([
    fetchMagpieModels(config.magpieUrl, { fetchImpl }).catch(() => null),
    healthy(bridgeOrigin(config), fetchImpl),
  ])
  const present = file => !!lstatSync(file, { throwIfNoEntry: false })
  // A malformed or unreadable file leaves ownership unknown. Other checks
  // remain useful, and diagnostics must never echo excerpts from settings.
  let magpieNativeTakeover = null
  try { magpieNativeTakeover = managedByMagpie(parseObject(snapshot(paths.settingsPath))) } catch {}
  const windows = platform === 'win32'
  let windowsEnvApplied = false, windowsEnvStale = false
  if (windows) {
    try {
      const entries = Object.entries(windowsEntries(readState(paths.stateFile).state))
      if (entries.length) {
        const current = await windowsRequest({ homeDir, execFileImpl, execFileSyncImpl }, { action: 'read' })
        windowsEnvApplied = entries.every(([name, entry]) => sameValue(current[name], literal(entry.applied)))
        windowsEnvStale = !windowsEnvApplied || !bridgeReachable
      }
    } catch { windowsEnvApplied = windowsEnvStale = null }
  }
  return {
    platform, windowsEnvApplied, windowsEnvStale,
    nodeVersion: process.versions.node, nodeSupported: Number(process.versions.node.split('.')[0]) >= 22,
    magpieReachable: models !== null, modelCount: models?.length ?? 0, bridgeReachable,
    zloginHook: windows ? false : snapshot(paths.profilePath).text?.includes(HOOK) ?? false,
    enabled: windows ? windowsEnvApplied : present(paths.enabledFile), settingsPresent: present(paths.settingsPath), magpieNativeTakeover,
  }
}
