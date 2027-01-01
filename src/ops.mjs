import { execFile, execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { isUtf8 } from 'node:buffer'
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_CONFIG, getStatePaths, isLoopback, isShellMode, loadConfig, loopbackPort, resolveShellMode, scopedPowerShellEnv,
} from './config.mjs'
import { getTransportBinaryStatus } from './google-transport.mjs'
import { createCatalogManager, fetchMagpieModels } from './catalog.mjs'
import { readPrivateJson } from './signatures.mjs'

// Only clear the exact AICode endpoint used by minhdevtry/agy-byom.
const AGY_BYOM_AICODE_URL = 'http://127.0.0.1:24180'
// Retain the old sentinel solely to validate pre-upgrade Windows recovery journals.
const LEGACY_GEMINI_API_KEY = 'magpie-agy-byom-local'
const OPEN = '# >>> magpie-agy-byom >>>'
const CLOSE = '# <<< magpie-agy-byom <<<'
const HOOK = `${OPEN}
if [ -r "$HOME/.config/magpie-agy-byom/env.sh" ]; then
  . "$HOME/.config/magpie-agy-byom/env.sh"
fi
${CLOSE}
`
const digest = text => text === null ? null : createHash('sha256').update(text).digest('hex')
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const json = value => JSON.stringify(value, null, 2) + '\n'

export function resolveLoginProfile(homeDir, env = process.env) {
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
  return {
    ...paths,
    backupsDir: path.join(bridgeDir, 'backups'),
    enabledFile: path.join(bridgeDir, 'enabled'),
    envShFile: path.join(bridgeDir, 'env.sh'),
    stateFile: path.join(bridgeDir, 'state.json'),
    profilePath,
    interactiveProfilePath: interactive && path.join(homeDir, interactive),
  }
}

export function bridgeOrigin({ host, port }) {
  if (!port) throw new Error('Use a nonzero listening port for this command.')
  return `http://${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`
}

async function healthy(origin, fetchImpl) {
  try {
    const response = await fetchImpl(`${origin}/healthz`, { redirect: 'error', signal: AbortSignal.timeout(500) })
    if (response.status !== 200) {
      await response.body?.cancel()
      return false
    }
    const body = await response.json()
    return body?.ok === true && body.service === 'magpie-agy-byom'
  } catch { return false }
}

function environmentScript(origin, shellMode) {
  const gate = shellMode === 'app' ? '[ "${ANTIGRAVITY_RESOLVING_ENVIRONMENT:-}" = 1 ] &&\n   ' : ''
  // Keep the response in a subshell. A timeout can yield a partial body and 200,
  // so require curl itself to succeed before testing the service and HTTP code.
  return `# Sourced by the magpie-agy-byom profile block.
if ${gate}[ -f "$HOME/.config/magpie-agy-byom/enabled" ] && (
  body=$(command curl -q -fsS --max-time 0.5 --noproxy '*' -w ' HTTP %{http_code}' '${origin}/healthz' 2>/dev/null) || exit 1
  case "$body" in
    *'"magpie-agy-byom"'*' HTTP 200') true ;;
    *) false ;;
  esac
); then
  export CLOUD_CODE_URL="${origin}"
  if [ "\${AICODE_ENDPOINT_URL:-}" = '${AGY_BYOM_AICODE_URL}' ]; then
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
  if (!lstatSync(dir).isDirectory()) throw new Error('The magpie-agy-byom state directory must be a real directory.')
  chmodSync(dir, 0o700)
}

// Keep replacements on the same filesystem and avoid clobbering intervening edits.
function replace(before, text, mode = before.mode) {
  const current = snapshot(before.file)
  if (current.text !== before.text || current.mode !== before.mode) {
    throw new Error(`Concurrent edit of ${path.basename(before.file)}. Retry the command.`)
  }
  if (text === null) {
    rmSync(before.file, { force: true })
    return 0o600
  }
  const tmp = `${before.file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 })
    chmodSync(tmp, mode)
    // Windows reports writable files as 0666. Undo must match the actual mode.
    const appliedMode = process.platform === 'win32' ? lstatSync(tmp).mode & 0o777 : mode
    renameSync(tmp, before.file)
    return appliedMode
  } finally { rmSync(tmp, { force: true }) }
}

function commit(changes) {
  const undo = []
  try {
    for (const [before, text, mode = before.mode] of changes) {
      if (before.text === text && before.mode === mode) continue
      const appliedMode = replace(before, text, mode)
      undo.unshift([{ file: before.file, text, mode: appliedMode }, before.text, before.mode])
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

function readState(paths) {
  const snap = snapshot(paths.stateFile)
  const state = parseObject(snap)
  const record = paths.profilePath ? state.profile : state.windowsEnv
  if (snap.text !== null && (state.version !== 1 || !isRecord(record))) {
    throw new Error('Unsupported magpie-agy-byom state. Check the private backups before continuing.')
  }
  return { snap, state }
}

// A later host can inherit a different SHELL. A v1 login-only record is also valid.
function installedProfiles(paths, state) {
  const profiles = new Map()
  function add(record, names) {
    if (!names.includes(record?.name)) throw new Error('Invalid profile in magpie-agy-byom state.')
    profiles.set(path.join(path.dirname(paths.profilePath), record.name), record)
  }
  if (state.profile) add(state.profile, ['.zlogin', '.bash_profile', '.bash_login', '.profile'])
  if (state.interactiveProfile !== undefined) add(state.interactiveProfile, ['.zshrc', '.bashrc'])
  return profiles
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

function saveProfile(dir, login, newLogin, separator) {
  const name = path.basename(login.file)
  if (login.text !== null) {
    writeFileSync(path.join(dir, name), login.text, { flag: 'wx', mode: 0o600 })
  }
  // A block left without its state is removable, but is not a clean restore point.
  const baseline = login.text?.includes(HOOK) ? null : { dir, sha256: digest(login.text), mode: login.mode }
  return { name, separator, appliedSha256: digest(newLogin), baseline }
}

const WINDOWS_INSTANCE = randomUUID()
const LEGACY_KEYS = ['GOOGLE_GEMINI_BASE_URL', 'GEMINI_API_KEY']
const WINDOWS_KEYS = ['CLOUD_CODE_URL', ...LEGACY_KEYS, 'AICODE_ENDPOINT_URL']

const absent = { existed: false, value: null, kind: null }
const literal = value => value === null ? absent : { existed: true, value, kind: 'REG_SZ' }
const sameValue = (a, b) => a.existed === b.existed && a.kind === b.kind && a.value === b.value

// The script is constant. Raw values, including unexpanded %references%, travel
// as JSON in a private child environment and never become PowerShell source.
const WINDOWS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$request = $env:MAGPIE_AGY_BYOM_ENV_REQUEST | ConvertFrom-Json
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
foreach ($name in 'CLOUD_CODE_URL','GOOGLE_GEMINI_BASE_URL','GEMINI_API_KEY','AICODE_ENDPOINT_URL') {
  $change = $request.changes.$name
  if (-not $change -and $request.names -notcontains $name) { continue }
  $current = Read-Value $name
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

function windowsRequest({ homeDir, env = process.env, execFileImpl, execFileSyncImpl, signal }, request, sync = false) {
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
    env: scopedPowerShellEnv(env, { MAGPIE_AGY_BYOM_ENV_REQUEST: JSON.stringify(request) }),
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
      if (entry.applied !== null || baseline.value !== AGY_BYOM_AICODE_URL || entry.previousApplied !== undefined) invalid()
    } else if (name === 'GEMINI_API_KEY') {
      if (entry.applied !== LEGACY_GEMINI_API_KEY || entry.previousApplied !== undefined) invalid()
    } else if (!validEndpoint(entry.applied) || (entry.previousApplied !== undefined && !validEndpoint(entry.previousApplied))) {
      invalid()
    }
  }
  return entries
}

async function planWindowsEnv(options, state, origin) {
  const previous = windowsEntries(state)
  // No fresh install needs to read the user's Gemini key or base URL.
  const names = WINDOWS_KEYS.filter(name => !LEGACY_KEYS.includes(name) || previous[name])
  const current = await windowsRequest(options, { action: 'read', names })
  options.signal?.throwIfAborted()
  const entries = {}
  const changes = {}
  for (const name of WINDOWS_KEYS) {
    const before = current[name]
    const prior = previous[name]
    const owned = prior && (sameValue(before, literal(prior.applied)) ||
      (prior.previousApplied && sameValue(before, literal(prior.previousApplied))))
    if (LEGACY_KEYS.includes(name)) {
      // Drop old ownership only after the raw baseline has been restored. A crash
      // between writes must leave rollback able to finish the migration.
      if (owned && !sameValue(before, prior.baseline)) {
        entries[name] = prior
        changes[name] = { expected: before, target: registryValue(prior.baseline) }
      }
      continue
    }
    const applied = name === 'AICODE_ENDPOINT_URL' ? null : origin
    if (!owned && applied === null && before.value !== AGY_BYOM_AICODE_URL) continue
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

async function applyWindowsEnv(options, { snap, state }, origin) {
  const { journal, changes } = await planWindowsEnv(options, state, origin)
  options.signal?.throwIfAborted()
  privateDirectory(path.dirname(snap.file))
  // Persist the first raw baseline and owner before the first HKCU mutation.
  const next = { version: 1, shellMode: options.shellMode, windowsEnv: journal }
  const text = json(next)
  commit([[snap, text, 0o600]])
  const updates = Object.entries(changes)
  if (updates.length) {
    // Windows can report writable files as 0666 even when created with 0600.
    const pending = { ...snapshot(snap.file), text }
    const after = await windowsRequest(options, { action: 'apply', changes })
    if (updates.some(([name, change]) => !sameValue(after[name], change.target))) {
      throw new Error('Windows environment changed during setup. Run doctor and retry.')
    }
    for (const [name] of updates) {
      if (LEGACY_KEYS.includes(name)) delete journal.entries[name]
      else delete journal.entries[name].previousApplied
    }
    const finalized = json(next)
    if (text !== finalized) replace(pending, finalized, 0o600)
  }
  return Object.keys(journal.entries).length > 0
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
      replace(snap, null)
      return true
    })
  }
  // Normal shutdown uses just one child process. Only interrupted port changes
  // need a preliminary read to distinguish the two possible owned endpoints.
  const names = entries.filter(([, entry]) => entry.previousApplied).map(([name]) => name)
  return names.length ? request({ action: 'read', names }, restore) : restore()
}

export function cleanupWindowsEnvSync({
  homeDir = os.homedir(), env = process.env, platform = process.platform, execFileSyncImpl, instanceId = WINDOWS_INSTANCE,
} = {}) {
  if (platform !== 'win32') return false
  const paths = getPaths(path.resolve(homeDir), {}, platform)
  const saved = readState(paths)
  if (saved.state.windowsEnv?.instanceId !== instanceId) return false
  return restoreWindowsEnv({ homeDir, env, execFileSyncImpl }, saved, true)
}

function profilePlan(file, previous) {
  const before = snapshot(file)
  const original = stripHook(before.text, false) ?? '' // also validates both markers
  const installed = before.text?.includes(HOOK)
  const separator = !!original && !original.endsWith('\n')
  const text = installed ? before.text : original + (separator ? '\n' : '') + HOOK
  return { before, text, separator, record: installed ? previous : null }
}

function removeProfiles(profiles, backupsDir, restoreBackup) {
  const changes = []
  for (const [file, record] of profiles) {
    const change = removeHook(file, record, backupsDir, restoreBackup)
    if (change) changes.push(change)
  }
  return changes
}

export async function applyBridge({
  homeDir = os.homedir(), env = process.env, port = DEFAULT_CONFIG.port, host = DEFAULT_CONFIG.host,
  dryRun = false, skipHealthCheck = false, fetchImpl = fetch, shellMode, autoConfigureShellHook,
  platform = process.platform, execFileImpl, execFileSyncImpl, instanceId = WINDOWS_INSTANCE, signal,
} = {}) {
  const mode = resolveShellMode({ shellMode, autoConfigureShellHook })
  const context = { homeDir, env, platform, execFileImpl, execFileSyncImpl, signal }
  // Turning off setup must remain possible while the bridge is offline.
  if (mode === 'off') {
    const result = await rollbackBridge({ ...context, dryRun })
    return { ...result, shellMode: mode, applied: !dryRun, profileUpdated: result.profileRestored }
  }
  const origin = bridgeOrigin(loadConfig({ host, port }, {}))
  if (!dryRun && !skipHealthCheck && !(await healthy(origin, fetchImpl))) {
    throw new Error(`magpie-agy-byom did not pass the health check at ${origin}/healthz. Start the service with the same host and port, then retry apply.`)
  }
  const paths = getPaths(path.resolve(homeDir), env, platform)
  const saved = readState(paths)
  const windows = platform === 'win32'
  const result = {
    shellMode: mode, applied: !dryRun, backupDir: null, envShPath: windows ? null : paths.envShFile,
    profileUpdated: false, dryRun,
  }
  if (windows) {
    if (!dryRun) {
      const options = { ...context, instanceId, shellMode: mode }
      result.windowsEnvApplied = await applyWindowsEnv(options, saved, origin)
    }
    return result
  }

  const previous = installedProfiles(paths, saved.state)
  const files = [paths.profilePath]
  if (mode === 'all' && paths.interactiveProfilePath) files.push(paths.interactiveProfilePath)
  const plans = files.map(file => {
    const plan = profilePlan(file, previous.get(file))
    previous.delete(file)
    return plan
  })
  // A mode or shell change can retire one or both of the old blocks.
  const removals = removeProfiles(previous, paths.backupsDir)
  const script = snapshot(paths.envShFile)
  const enabled = snapshot(paths.enabledFile)
  result.profileUpdated = removals.length > 0 || plans.some(({ before, text }) => before.text !== text)
  if (dryRun) return result
  signal?.throwIfAborted()
  privateDirectory(paths.bridgeDir)
  // Reuse each profile's first snapshot on reload, even when adding another profile.
  if (plans.some(plan => !plan.record)) {
    privateDirectory(paths.backupsDir)
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    result.backupDir = mkdtempSync(path.join(paths.backupsDir, stamp + '-'))
  }
  const [profile, interactiveProfile] = plans.map(({ record, before, text, separator }) =>
    record ?? saveProfile(result.backupDir, before, text, separator))
  const next = json({ version: 1, shellMode: mode, profile, interactiveProfile })
  if (result.backupDir) {
    writeFileSync(path.join(result.backupDir, 'state.json'), next, { flag: 'wx', mode: 0o600 })
  }
  commit([
    [script, environmentScript(origin, mode), 0o600],
    ...plans.map(({ before, text }) => [before, text]), ...removals,
    [saved.snap, next, 0o600], [enabled, '1\n', 0o600],
  ])
  return result
}

function removeHook(file, record, backupsDir, restoreBackup = false) {
  const login = snapshot(file)
  const unchanged = !!record && record.appliedSha256 === digest(login.text)
  const clean = stripHook(login.text, unchanged && record.separator)
  if (clean === login.text) return null
  const base = record?.baseline
  if (unchanged && base) {
    if (base.sha256 === null) return [login, null]
    if (restoreBackup) {
      if (path.dirname(base.dir) !== backupsDir) throw new Error('Invalid backup location in magpie-agy-byom state.')
      const backup = snapshot(path.join(base.dir, path.basename(file)))
      if (digest(backup.text) !== base.sha256) throw new Error('Backup checksum mismatch. Retry rollback without --restore-backup.')
      return [login, backup.text, base.mode]
    }
  }
  return [login, clean]
}

export async function rollbackBridge({
  homeDir = os.homedir(), env = process.env, restoreBackup = false, dryRun = false,
  platform = process.platform, execFileImpl, execFileSyncImpl, signal,
} = {}) {
  const paths = getPaths(path.resolve(homeDir), env, platform)
  if (platform === 'win32') {
    const saved = readState(paths)
    const rolledBack = !dryRun && !!saved.state.windowsEnv
    if (rolledBack) await restoreWindowsEnv({ homeDir, env, execFileImpl, execFileSyncImpl, signal }, saved, false)
    return { rolledBack, profileRestored: false, dryRun }
  }

  // Disable first, even if a damaged state or edited block prevents removal.
  const enabled = snapshot(paths.enabledFile)
  const disabled = enabled.text !== null
  if (!dryRun && disabled) replace(enabled, null)
  const { snap, state } = readState(paths)
  const profiles = installedProfiles(paths, state)
  if (!profiles.size) {
    // A missing recovery file may still leave intact, recognizable blocks.
    profiles.set(paths.profilePath, null)
    if (paths.interactiveProfilePath) profiles.set(paths.interactiveProfilePath, null)
  }
  const changes = removeProfiles(profiles, paths.backupsDir, restoreBackup)
  const profileRestored = changes.length > 0
  if (snap.text !== null) changes.push([snap, null])
  if (!dryRun) commit(changes)
  return { rolledBack: !dryRun && (disabled || changes.length > 0), profileRestored, dryRun }
}

export function syncShellHookPreference(options = {}) {
  return applyBridge({ skipHealthCheck: true, ...options })
}

function present(file) {
  try { return !!lstatSync(file, { throwIfNoEntry: false }) } catch { return null }
}

function countRecords(file, key) {
  try {
    const data = readPrivateJson(file)
    if (data === undefined) return 0
    const records = data[key]
    return Array.isArray(records) ? records.length : null
  } catch { return null }
}

function readStatus(paths, env, platform) {
  // Use the same filtered allowlist as the server. Omit slotsFile so this
  // short-lived catalog never writes or retires a running server's slots.
  const catalog = createCatalogManager({ agentStateFile: paths.agentStateFile, allowGatewayFallback: false })
  const { exists, connected, enabled, modelCount, gatewayUrl } = catalog.getAgentStatus()
  let shellMode = null
  try {
    const { state, snap } = readState(paths)
    if (snap.text === null) shellMode = 'off'
    else if (state.shellMode === undefined) shellMode = 'app' // legacy setup
    else if (isShellMode(state.shellMode)) shellMode = state.shellMode
  } catch {}
  const status = {
    shellMode,
    googleTransport: getTransportBinaryStatus({ binDir: paths.binDir, env, platform }),
    agentState: { exists, connected, enabled, modelCount },
    slotsCount: countRecords(paths.slotsFile, 'slots'),
    signaturesCount: countRecords(paths.signaturesFile, 'entries'),
  }
  return { status, gatewayUrl }
}

// Diagnostics expose counts and flags only, even on unreadable private files.
export function getStatus({ homeDir, env, platform } = {}) {
  return readStatus(getPaths(homeDir, env, platform), env, platform).status
}

export async function runDoctor({
  homeDir = os.homedir(), env = process.env, port, host, magpieUrl, fetchImpl = fetch,
  platform = process.platform, execFileImpl, execFileSyncImpl,
} = {}) {
  const paths = getPaths(homeDir, env, platform)
  const { status, gatewayUrl } = readStatus(paths, env, platform)
  const config = loadConfig({ host, port, magpieUrl: magpieUrl ?? env.MAGPIE_URL ?? gatewayUrl }, env)
  const samePort = loopbackPort(config.magpieUrl) === config.port
  const [models, bridgeReachable] = await Promise.all([
    samePort ? null : fetchMagpieModels(config.magpieUrl, { fetchImpl }).catch(() => null),
    healthy(bridgeOrigin(config), fetchImpl),
  ])
  const windows = platform === 'win32'
  let profileHook = false
  if (!windows) {
    try { profileHook = snapshot(paths.profilePath).text?.includes(HOOK) ?? false } catch { profileHook = null }
  }
  let windowsEnvApplied = false, windowsEnvStale = false
  if (windows) {
    try {
      const entries = Object.entries(windowsEntries(readState(paths).state))
      if (entries.length) {
        const names = entries.map(([name]) => name)
        const current = await windowsRequest({ homeDir, env, execFileImpl, execFileSyncImpl }, { action: 'read', names })
        windowsEnvApplied = entries.every(([name, entry]) => sameValue(current[name], literal(entry.applied)))
        windowsEnvStale = !windowsEnvApplied || !bridgeReachable
      }
    } catch { windowsEnvApplied = windowsEnvStale = null }
  }
  return {
    platform, windowsEnvApplied, windowsEnvStale,
    nodeVersion: process.versions.node, nodeSupported: Number(process.versions.node.split('.')[0]) >= 22,
    magpieReachable: models !== null, modelCount: models?.length ?? 0, bridgeReachable,
    profileHook, enabled: windows ? windowsEnvApplied : present(paths.enabledFile),
    ...status, magpieNativeTakeover: status.agentState.connected,
  }
}
