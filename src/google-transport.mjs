import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, lstatSync, readFileSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'
import { baseUrl, DEFAULT_CONFIG, getStatePaths, isGoogleTransport, isLoopback, scopedPowerShellEnv } from './config.mjs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const execute = promisify(execFile)
const releaseHosts = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'])
const downloads = new Map()

export function resolveTransportBinarySpec({
  version = pkg.version, platform = process.platform, arch = process.arch, binDir = getStatePaths().binDir,
} = {}) {
  const os = platform === 'win32' ? 'windows' : platform
  if (!['linux', 'darwin', 'windows'].includes(os) || !['x64', 'arm64'].includes(arch)) return null
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) throw new Error('Invalid release version')
  const target = `${os}-${arch === 'x64' ? 'amd64' : arch}`
  const name = `google-transport-v${version}-${target}`
  const binaryName = os === 'windows' ? name + '.exe' : name
  return {
    target, binaryName, binaryPath: join(binDir, binaryName),
    archiveName: name + (os === 'windows' ? '.zip' : '.tar.gz'),
    releaseBaseUrl: `https://github.com/wm26hua/magpie-agy-byom/releases/download/v${version}`,
  }
}

function executable(file, cached = false) {
  if (!file) return null
  try {
    const stat = lstatSync(file)
    if (!stat.isFile() || !stat.size || !lstatSync(dirname(file)).isDirectory()) return null
    if (cached && !lstatSync(dirname(dirname(resolve(file)))).isDirectory()) return null
    accessSync(file, constants.X_OK)
    return resolve(file) // Never search PATH for a helper.
  } catch { return null }
}

export function getTransportBinaryStatus({ env = process.env, ...options } = {}) {
  const spec = resolveTransportBinarySpec(options)
  const override = env.MAGPIE_AGY_BYOM_GO_HELPER
  const mode = env.MAGPIE_AGY_BYOM_GOOGLE_TRANSPORT ?? DEFAULT_CONFIG.googleTransport
  return {
    configuredMode: isGoogleTransport(mode) ? mode : null,
    platformTarget: spec?.target ?? null,
    binaryReady: !!(executable(override) || executable(spec?.binaryPath, true)),
  }
}

// No caller headers, credentials or arbitrary redirect destinations enter the
// bootstrap. An injected loopback fixture must stay on its own origin.
async function asset(base, name, limit, fetchImpl, signal) {
  let url = new URL(`${base}/${name}`)
  const local = isLoopback(url.hostname) ? url.origin : null
  for (let hop = 0; hop <= 5; hop++) {
    const trusted = local ? url.origin === local : url.protocol === 'https:' && !url.port && releaseHosts.has(url.hostname)
    if (!trusted || url.username || url.password || url.hash) throw new Error('Invalid release origin')
    const res = await fetchImpl(url.href, { redirect: 'manual', credentials: 'omit', signal })
    if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.has('location')) {
      await res.body?.cancel()
      url = new URL(res.headers.get('location'), url)
      continue
    }
    if (res.status !== 200 || Number(res.headers.get('content-length')) > limit) {
      await res.body?.cancel()
      throw new Error('Unavailable release asset')
    }
    const chunks = []
    let size = 0
    for await (const chunk of res.body) {
      size += chunk.length
      if (size > limit) throw new Error('Release asset too large')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, size)
  }
  throw new Error('Too many redirects')
}

const expandZip = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [IO.Compression.ZipFile]::OpenRead($env:MAGPIE_ARCHIVE)
try {
  $entry = $zip.Entries[0]
  if ($zip.Entries.Count -ne 1 -or $entry.FullName -cne $env:MAGPIE_MEMBER -or
      $entry.Length -gt 64MB -or (($entry.ExternalAttributes -shr 16) -band 0xf000) -eq 0xa000) { throw 'Invalid archive' }
} finally { $zip.Dispose() }
Expand-Archive -LiteralPath $env:MAGPIE_ARCHIVE -DestinationPath . -Force`

async function install(spec, base, fetchImpl, env, signal) {
  if (base !== spec.releaseBaseUrl) base = baseUrl('releaseBaseUrl', base)
  const { archiveName, binaryName, binaryPath } = spec
  const manifest = await asset(base, 'checksums.txt', 128 * 1024, fetchImpl, signal)
  const entries = manifest.toString().split(/\r?\n/).map(line => /^([0-9a-f]{64})\s+\*?(\S+)$/i.exec(line))
    .filter(match => match?.[2] === archiveName)
  if (entries.length !== 1) throw new Error('Missing or ambiguous release digest')
  const bytes = await asset(base, archiveName, 25 * 1024 * 1024, fetchImpl, signal)
  if (createHash('sha256').update(bytes).digest('hex') !== entries[0][1].toLowerCase()) throw new Error('Checksum mismatch')

  const dir = dirname(resolve(binaryPath))
  const parent = lstatSync(dirname(dir), { throwIfNoEntry: false })
  if (parent && !parent.isDirectory()) throw new Error('Unsafe state directory')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  if (!(await lstat(dir)).isDirectory()) throw new Error('Unsafe binary directory')
  const cwd = await mkdtemp(join(dir, '.install-'))
  try {
    const archive = join(cwd, archiveName)
    const file = join(cwd, binaryName)
    await writeFile(archive, bytes, { flag: 'wx', mode: 0o600 })
    const options = { cwd, signal, timeout: 15_000, windowsHide: true }
    if (process.platform === 'win32') {
      await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', expandZip], {
        ...options, env: scopedPowerShellEnv(env, { MAGPIE_ARCHIVE: archive, MAGPIE_MEMBER: binaryName }),
      })
    } else {
      // Only pipe a single named member to a new file. No archive path, link,
      // mode or device node is ever materialized by tar.
      const tar = { ...options, env: { PATH: env.PATH } }
      const { stdout } = await execute('tar', ['-tzf', archive], tar)
      if (stdout !== binaryName + '\n') throw new Error('Unexpected archive contents')
      const result = await execute('tar', ['-xOzf', archive, '--', binaryName], { ...tar, encoding: null, maxBuffer: 64 * 1024 * 1024 })
      await writeFile(file, result.stdout, { flag: 'wx', mode: 0o700 })
    }
    const stat = await lstat(file)
    if (!stat.isFile() || !stat.size || stat.nlink !== 1) throw new Error('Invalid transport binary')
    if (process.platform !== 'win32') await chmod(file, 0o700)
    signal.throwIfAborted()
    if (!lstatSync(binaryPath, { throwIfNoEntry: false })) await rename(file, binaryPath)
  } finally { await rm(cwd, { recursive: true, force: true }) }
}

// A reload can overlap the previous host. Share one bounded download attempt
// per release, including failed attempts, and never await it on a request.
function bootstrap(spec, base, fetchImpl, env) {
  const key = `${base}/${spec.archiveName}`
  if (!downloads.has(key)) {
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)])
    const done = install(spec, base, fetchImpl, env, signal).then(() => true, () => false)
    downloads.set(key, { done, controller, users: 0 })
  }
  const shared = downloads.get(key)
  shared.users++
  return shared
}

const childKeys = new Set(['SYSTEMROOT', 'WINDIR', 'PATH', 'HOME', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'NO_PROXY'])
const failure = code => Object.assign(new Error('Google transport failed'), { code })

function launch(file, upstream, env, spawnImpl, crashed) {
  const child = spawnImpl(file, [], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    env: Object.fromEntries(Object.entries(env).filter(([name]) => childKeys.has(name.toUpperCase()))),
  })
  const pending = new Map()
  let nextId = 0, stopped = false, started = false, finishInit
  const ready = new Promise(resolve => { finishInit = resolve })
  const exited = new Promise(resolve => child.once('close', resolve))
  const deadline = setTimeout(lost, 3000)
  function send(frame) {
    if (!stopped) child.stdin.write(JSON.stringify(frame) + '\n')
  }
  function finish(id, error) {
    const call = pending.get(id)
    if (!call) return
    pending.delete(id)
    call.signal?.removeEventListener('abort', call.abort)
    if (!call.controller) call.reject(error ?? failure('UPSTREAM_ERROR'))
    else if (error) call.controller.error(error)
    else call.controller.close()
  }
  function retire() {
    stopped = true
    clearTimeout(deadline)
    finishInit(false)
    for (const id of pending.keys()) finish(id, failure('HELPER_EXIT'))
  }
  function lost() {
    if (stopped) return
    retire()
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    crashed(exited)
  }
  async function close() {
    if (stopped) return exited
    retire()
    child.stdin.end('{"type":"shutdown"}\n')
    const timer = setTimeout(() => child.kill('SIGKILL'), 500)
    try { await exited } finally { clearTimeout(timer) }
  }

  function receive({ type, id, status, headers, chunk, code }) {
    if (stopped) return
    if (type === 'ready' && !started) {
      started = true
      clearTimeout(deadline)
      return finishInit(true)
    }
    if (!started || type === 'fatal') return lost()
    const call = pending.get(id)
    if (!call) return // A canceled stream may still have frames in the pipe.
    if (type === 'err') {
      return finish(id, failure(['ABORTED', 'TIMEOUT'].includes(code) ? code : 'UPSTREAM_ERROR'))
    }
    if (type === 'res' && !call.controller && Number.isInteger(status) && status >= 100 && status <= 599) {
      const fields = new Headers(headers)
      const bodyStream = new ReadableStream({
        start(controller) { call.controller = controller },
        // The helper starts with four credits. Replenish only the slots freed
        // by actual reads, including a reader already waiting for its chunk.
        pull(controller) {
          const credits = controller.desiredSize - call.credits
          if (credits > 0 && pending.has(id)) {
            call.credits += credits
            send({ type: 'ack', id, credits })
          }
        },
        cancel: call.abort,
      }, { highWaterMark: 4 })
      return call.resolve({ status, headers: fields, bodyStream, transport: 'go' })
    }
    if (type === 'data' && call.controller && call.credits > 0 && typeof chunk === 'string' && chunk.length <= 43692) {
      call.credits--
      return call.controller.enqueue(Buffer.from(chunk, 'base64'))
    }
    if (type === 'end' && call.controller) return finish(id)
    lost()
  }

  function request({ method, path, headers, bodyBuffer, timeoutMs, signal }) {
    const id = ++nextId
    const pairs = Array.isArray(headers) ? headers : [...new Headers(headers)]
    const body = bodyBuffer == null ? '' : Buffer.from(bodyBuffer).toString('base64')
    return new Promise((resolve, reject) => {
      function abort() {
        if (!pending.has(id)) return
        send({ type: 'cancel', id })
        finish(id, signal?.reason ?? failure('ABORTED'))
      }
      pending.set(id, { resolve, reject, signal, abort, credits: 4 })
      signal?.addEventListener('abort', abort, { once: true })
      send({ type: 'req', id, method, path, headers: pairs, body, timeoutMs })
    })
  }

  child.on('error', lost).once('close', lost)
  child.stdin.on('error', lost)
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  lines.on('error', lost).once('close', lost).on('line', line => {
    try { receive(JSON.parse(line)) } catch { lost() }
  })
  send({ type: 'init', upstream, proxy: '' })
  return { ready, request, close, get started() { return started && !stopped } }
}

export function createGoogleTransport({
  upstream = DEFAULT_CONFIG.officialUrl, env = process.env, mode = env.MAGPIE_AGY_BYOM_GOOGLE_TRANSPORT ?? 'auto',
  binDir, version, platform, arch, binaryPathOverride = env.MAGPIE_AGY_BYOM_GO_HELPER,
  autoDownload = true, releaseBaseUrl, fetchImpl = fetch, spawnImpl = spawn, logger = console,
} = {}) {
  upstream = baseUrl('officialUrl', upstream)
  if (!isGoogleTransport(mode)) throw new TypeError('googleTransport must be auto or fetch.')
  const spec = resolveTransportBinarySpec({ binDir, version, platform, arch })
  const find = () => executable(binaryPathOverride) ?? executable(spec?.binaryPath, true)
  let worker, download, closing, warned = false
  let crashes = []
  const retiring = new Set()
  let reason = spec ? 'missing' : 'unsupported'
  function crashed(exited) {
    worker = null
    if (exited) {
      retiring.add(exited)
      exited.then(() => retiring.delete(exited))
    }
    const now = Date.now()
    crashes = crashes.filter(time => now - time < 60_000)
    crashes.push(now)
    reason = crashes.length >= 3 ? 'crash-limit' : 'helper-failed'
    if (!warned) {
      warned = true
      const message = 'Google transport stopped. Interrupted requests will not be retried.'
      if (typeof logger === 'function') logger(message)
      else logger?.warn?.(message)
    }
  }
  function start(file) {
    if (closing || !file || reason === 'crash-limit') return false
    reason = 'starting'
    try {
      worker = launch(file, upstream, env, spawnImpl, crashed)
      return worker.ready
    } catch { crashed(); return false }
  }
  async function initialize() {
    if (mode === 'fetch') return false
    const file = find()
    if (file) return start(file)
    if (!spec || !autoDownload || env.MAGPIE_AGY_BYOM_NO_DOWNLOAD === '1') return false
    reason = 'downloading'
    download = bootstrap(spec, releaseBaseUrl ?? spec.releaseBaseUrl, fetchImpl, env)
    const installed = await download.done
    download = null
    reason = 'download-failed'
    return installed && start(find())
  }
  const ready = initialize()

  async function request({ method = 'GET', path, headers = {}, bodyBuffer, timeoutMs = 120_000, signal }) {
    signal?.throwIfAborted()
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || /[\\#\x00-\x1f]/.test(path)) {
      throw new TypeError('Expected a relative Google request path.')
    }
    if (mode === 'auto' && !download && !worker && !closing) start(find())
    const current = worker
    if (current && !current.started) {
      // An early abort must not wait out the helper handshake.
      await new Promise(resolve => {
        signal?.addEventListener('abort', resolve, { once: true })
        current.ready.then(() => { signal?.removeEventListener('abort', resolve); resolve() })
      })
    }
    signal?.throwIfAborted()
    if (closing) throw failure('CLOSED')
    // Once handed to the helper, a POST is never replayed, even on a pipe error.
    if (current?.started) return current.request({ method, path, headers, bodyBuffer, timeoutMs, signal })
    // Fetch decodes its own negotiated encodings. The caller may support
    // additional formats that this runtime cannot decode (e.g. zstd).
    const fetchHeaders = new Headers(headers)
    fetchHeaders.delete('accept-encoding')
    const response = await fetchImpl(upstream + path, {
      method, headers: fetchHeaders, body: bodyBuffer, redirect: 'manual', signal, duplex: 'half',
    })
    return { status: response.status, headers: response.headers, bodyStream: response.body, transport: 'fetch' }
  }
  function getStatus() {
    const go = worker?.started && !closing
    return {
      configuredMode: mode, activeTransport: mode === 'fetch' ? 'fetch' : go ? 'go' : 'fetch-fallback',
      binaryReady: mode === 'auto' && !!find(), downloading: !!download, platformTarget: spec?.target ?? null,
      fallbackReason: mode === 'auto' && !go ? reason : null,
    }
  }
  function close() {
    if (!closing) {
      if (download && --download.users === 0) download.controller.abort()
      closing = Promise.all([...retiring, worker?.close()]).then(() => {})
    }
    return closing
  }
  return { request, getStatus, close, ready }
}
