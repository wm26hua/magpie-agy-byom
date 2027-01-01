import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { after, test } from 'node:test'
import { gzipSync } from 'node:zlib'
import { createGoogleTransport, getTransportBinaryStatus, resolveTransportBinarySpec } from '../src/google-transport.mjs'
import { listenLoopback } from '../src/server.mjs'

const root = mkdtempSync(join(tmpdir(), 'magpie-transport-'))
after(() => rmSync(root, { recursive: true, force: true }))
const temp = () => mkdtempSync(join(root, 'test-'))
const env = { ...process.env }
for (const key of Object.keys(env)) if (/^MAGPIE_AGY_BYOM_|^(https?|no)_proxy$/i.test(key)) delete env[key]
const version = '0.1.2-test'
const spec = resolveTransportBinarySpec({ version, binDir: root })
const bytes = async response => Buffer.from(await new Response(response.bodyStream).arrayBuffer())
const sha = data => createHash('sha256').update(data).digest('hex')
let built
function helper() {
  if (!built) {
    const json = execFileSync(process.execPath, ['./scripts/build-transport.mjs', '--out', spec.binaryPath, '--json'], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8',
    })
    built = JSON.parse(json).binaryPath
  }
  return built
}

async function server(t, respond) {
  const http = createServer(respond)
  await listenLoopback(http, 0, '127.0.0.1')
  t.after(() => new Promise(resolve => { http.close(resolve); http.closeAllConnections() }))
  return `http://127.0.0.1:${http.address().port}`
}
function transport(t, options) {
  const client = createGoogleTransport({ version, env, binDir: temp(), autoDownload: false, ...options })
  t.after(() => client.close())
  return client
}

test('release names and paths match all six platform targets and reject unsafe versions', () => {
  for (const platform of ['linux', 'darwin', 'win32']) {
    for (const arch of ['x64', 'arm64']) {
      const win = platform === 'win32'
      const target = `${win ? 'windows' : platform}-${arch === 'x64' ? 'amd64' : arch}`
      const stem = `google-transport-v${version}-${target}`
      const binaryName = win ? `${stem}.exe` : stem
      assert.deepEqual(resolveTransportBinarySpec({ platform, arch, version, binDir: root }), {
        target, binaryName, binaryPath: join(root, binaryName), archiveName: stem + (win ? '.zip' : '.tar.gz'),
        releaseBaseUrl: `https://github.com/wm26hua/magpie-agy-byom/releases/download/v${version}`,
      })
    }
  }
  assert.equal(resolveTransportBinarySpec({ platform: 'aix' }), null)
  assert.equal(resolveTransportBinarySpec({ arch: 'ia32' }), null)
  assert.throws(() => resolveTransportBinarySpec({ version: '../../other' }), /Invalid/)
  assert.throws(() => createGoogleTransport({ mode: 'go' }), /googleTransport/)
  assert.throws(() => createGoogleTransport({ upstream: 'https://elsewhere.invalid' }), /loopback/)
})

test('fetch mode, unsupported targets and disabled downloads never call GitHub or spawn a helper', async t => {
  const upstream = await server(t, (req, res) => res.writeHead(302, { location: '/next' }).end('manual'))
  for (const options of [
    { mode: 'fetch', binaryPathOverride: process.execPath }, { arch: 'ia32' },
    { env: { MAGPIE_AGY_BYOM_NO_DOWNLOAD: '1' } }, { autoDownload: false },
  ]) {
    const calls = []
    const client = transport(t, {
      upstream, autoDownload: true, ...options,
      spawnImpl() { calls.push('spawn') },
      fetchImpl(url, init) { calls.push(url); return fetch(url, init) },
    })
    assert.equal(await client.ready, false)
    assert.equal(client.getStatus().activeTransport, options.mode === 'fetch' ? 'fetch' : 'fetch-fallback')
    const response = await client.request({ path: '/probe' })
    assert.equal(response.status, 302)
    assert.equal(response.transport, 'fetch')
    assert.equal((await bytes(response)).toString(), 'manual')
    await assert.rejects(client.request({ path: '//elsewhere.invalid' }), /relative/)
    assert.deepEqual(calls, [`${upstream}/probe`])
  }
})

test('fetch negotiates decodable encodings independently while Go keeps the original Accept-Encoding', {
  timeout: 180_000,
}, async t => {
  const encodings = []
  const upstream = await server(t, (req, res) => {
    const encoding = req.headers['accept-encoding']
    encodings.push(encoding)
    if (encoding === 'zstd') res.writeHead(200, { 'content-encoding': 'zstd' }).end(Buffer.from('28b52ffd', 'hex'))
    else res.writeHead(200, { 'content-encoding': 'gzip' }).end(gzipSync('decoded'))
  })
  const headers = new Headers({ 'Accept-Encoding': 'zstd' })
  for (const mode of ['fetch', 'auto']) {
    const client = transport(t, {
      upstream, mode,
      fetchImpl(url, init) {
        assert.equal(new Headers(init.headers).has('accept-encoding'), false)
        return fetch(url, init)
      },
    })
    const response = await client.request({ path: '/compressed', headers })
    assert.equal((await bytes(response)).toString(), 'decoded')
    assert.equal(headers.get('accept-encoding'), 'zstd')
  }
  const client = transport(t, { upstream, binaryPathOverride: helper() })
  const raw = await client.request({ path: '/compressed', headers })
  assert.equal((await bytes(raw)).toString('hex'), '28b52ffd')
  assert.equal(encodings.at(-1), 'zstd')
})

test('binary selection rejects links and directories and doctor only inspects availability', async t => {
  const binDir = temp()
  const { binaryPath } = resolveTransportBinarySpec({ version, binDir })
  if (process.platform === 'win32') mkdirSync(binaryPath)
  else symlinkSync(process.execPath, binaryPath)
  const client = transport(t, { binDir })
  assert.equal(await client.ready, false)
  assert.equal(getTransportBinaryStatus({ version, binDir, env }).binaryReady, false)
  assert.equal(getTransportBinaryStatus({ env: { MAGPIE_AGY_BYOM_GO_HELPER: process.execPath } }).binaryReady, true)
})

test('a linked state directory cannot supply a cached helper to the bridge or doctor', async t => {
  const actual = temp()
  const alias = join(temp(), 'linked-state')
  mkdirSync(join(actual, 'bin'))
  writeFileSync(join(actual, 'bin', spec.binaryName), 'untrusted', { mode: 0o700 })
  symlinkSync(actual, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const binDir = join(alias, 'bin')
  let spawned = false
  const client = transport(t, { binDir, spawnImpl() { spawned = true } })
  assert.equal(await client.ready, false)
  assert.equal(spawned, false)
  assert.equal(client.getStatus().binaryReady, false)
  assert.equal(getTransportBinaryStatus({ version, binDir, env }).binaryReady, false)
  const override = { MAGPIE_AGY_BYOM_GO_HELPER: join(binDir, spec.binaryName) }
  assert.equal(getTransportBinaryStatus({ env: override }).binaryReady, true)
})

function archive(file, member) {
  const dir = temp()
  const path = join(dir, spec.archiveName)
  if (process.platform === 'win32') {
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Compress-Archive -LiteralPath $env:TEST_MEMBER -DestinationPath $env:TEST_ARCHIVE'], {
      env: { ...env, TEST_MEMBER: join(file, member), TEST_ARCHIVE: path },
    })
  } else execFileSync('tar', ['-czf', path, '-C', file, member])
  return readFileSync(path)
}

test('one verified platform archive promotes future requests while concurrent startup uses fetch', { timeout: 180_000 }, async t => {
  const binary = helper()
  const release = archive(root, spec.binaryName)
  const gate = Promise.withResolvers()
  const paths = []
  const releaseBaseUrl = await server(t, async (req, res) => {
    paths.push(req.url)
    if (req.url === '/checksums.txt') {
      await gate.promise
      return res.end(`${'f'.repeat(64)}  other-platform.zip\n${sha(release)}  ${spec.archiveName}\n`)
    }
    if (req.url === `/${spec.archiveName}`) return res.writeHead(302, { location: '/asset' }).end()
    if (req.url === '/asset') return res.end(release)
    res.writeHead(404).end()
  })
  const upstream = await server(t, (req, res) => res.end('ok'))
  const binDir = join(temp(), 'bin')
  const options = { upstream, releaseBaseUrl, binDir, autoDownload: true }
  const client = transport(t, options)
  const overlap = transport(t, options)
  assert.equal(client.getStatus().downloading, true)
  const early = await client.request({ path: '/probe', signal: AbortSignal.timeout(2000) })
  assert.equal(early.transport, 'fetch')
  assert.equal((await bytes(early)).toString(), 'ok')
  gate.resolve()
  assert.equal(await client.ready, true)
  assert.equal(await overlap.ready, true)
  assert.equal(client.getStatus().activeTransport, 'go')
  assert.equal(client.getStatus().downloading, false)
  assert.deepEqual(paths, ['/checksums.txt', `/${spec.archiveName}`, '/asset'])
  assert.deepEqual(readdirSync(binDir), [spec.binaryName])
  const installed = join(binDir, spec.binaryName)
  assert.equal(sha(readFileSync(installed)), sha(readFileSync(binary)))
  if (process.platform !== 'win32') {
    assert.equal(statSync(binDir).mode & 0o777, 0o700)
    assert.equal(statSync(installed).mode & 0o777, 0o700)
  }
  const cached = transport(t, { upstream, binDir })
  for (const current of [client, cached]) {
    const late = await current.request({ path: '/probe' })
    assert.equal(late.transport, 'go')
    assert.equal((await bytes(late)).toString(), 'ok')
  }
})

test('checksum mismatch, unexpected members, oversized assets and off-host redirects never publish or run files', async t => {
  const dir = temp()
  writeFileSync(join(dir, 'wrong.exe'), 'fixture')
  const wrong = archive(dir, 'wrong.exe')
  for (const scenario of ['mismatch', 'duplicate', 'wrong-member', 'redirect', 'oversized']) {
    const calls = []
    const binDir = temp()
    const releaseBaseUrl = await server(t, (req, res) => {
      if (scenario === 'redirect') return res.writeHead(302, { location: 'https://github.com.example.invalid/release' }).end()
      if (scenario === 'oversized') return res.writeHead(200, { 'content-length': 32 * 1024 * 1024 }).end('partial')
      if (req.url === '/checksums.txt') {
        const digest = scenario === 'mismatch' ? '0'.repeat(64) : sha(wrong)
        return res.end(`${digest} *${spec.archiveName}\r\n`.repeat(scenario === 'duplicate' ? 2 : 1))
      }
      res.end(wrong)
    })
    const options = {
      binDir, releaseBaseUrl, autoDownload: true,
      spawnImpl() { calls.push('spawn') },
      fetchImpl(url, init) {
        calls.push(url)
        if (!url.startsWith(releaseBaseUrl)) throw new Error('unexpected origin')
        return fetch(url, init)
      },
    }
    for (let instance = 0; instance < 2; instance++) {
      const client = transport(t, options)
      assert.equal(await client.ready, false)
      assert.equal(client.getStatus().fallbackReason, 'download-failed')
      assert.deepEqual(readdirSync(binDir), [])
    }
    const expected = [`${releaseBaseUrl}/checksums.txt`]
    if (['mismatch', 'wrong-member'].includes(scenario)) expected.push(`${releaseBaseUrl}/${spec.archiveName}`)
    assert.deepEqual(calls, expected)
  }
})

test('production bootstrap pins the release origin and allows only HTTPS release redirects', async t => {
  const urls = []
  const destinations = ['https://objects.githubusercontent.com/checksums', 'https://release-assets.githubusercontent.com/item',
    'http://github.com/bad']
  const client = transport(t, {
    autoDownload: true,
    async fetchImpl(url, init) {
      assert.equal(init.redirect, 'manual')
      assert.equal(init.credentials, 'omit')
      urls.push(url)
      return Response.redirect(destinations[urls.length - 1])
    },
  })
  assert.equal(await client.ready, false)
  assert.deepEqual(urls, [`${spec.releaseBaseUrl}/checksums.txt`, ...destinations.slice(0, 2)])
  const invalid = transport(t, {
    autoDownload: true, releaseBaseUrl: 'https://github.com/other/release', fetchImpl() { urls.push('unexpected') },
  })
  assert.equal(await invalid.ready, false)
  assert.equal(urls.length, 3)
})

test('Go multiplexes byte-exact responses, with four initial credits, duplicate headers and no unrelated environment', {
  timeout: 120_000,
}, async t => {
  const requests = []
  const payload = Buffer.alloc(1024 * 1024, 0x93)
  const upstream = await server(t, async (req, res) => {
    const chunks = []
    for await (const part of req) chunks.push(part)
    requests.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) })
    res.setHeader('set-cookie', ['a=1; HttpOnly', 'b=2; Secure'])
    if (req.url === '/slow?stream=1') {
      res.setHeader('content-encoding', 'opaque')
      res.end(payload)
    } else res.writeHead(302, { location: '/do-not-follow' }).end('other response')
  })
  const windowFull = Promise.withResolvers()
  let child, childEnv, frames = 0
  const client = transport(t, {
    upstream, binaryPathOverride: helper(),
    env: { ...env, API_KEY: 'private', HTTPS_PROXY: 'http://localhost:1234', NO_PROXY: '127.0.0.1' },
    spawnImpl(file, args, options) {
      childEnv = { ...options.env } // Node itself appends NODE_V8_COVERAGE on instrumented runs.
      child = spawn(file, args, options)
      createInterface({ input: child.stdout }).on('line', line => {
        const msg = JSON.parse(line)
        if (msg.id === 1 && msg.type === 'data' && ++frames === 4) windowFull.resolve()
      })
      return child
    },
  })
  const bodyBuffer = Buffer.from([0xff, 0, 0x28])
  const first = await client.request({
    method: 'POST', path: '/slow?stream=1', bodyBuffer,
    headers: [['x-multi', 'first'], ['x-multi', 'second']], signal: AbortSignal.timeout(5000),
  })
  assert.equal(first.transport, 'go')
  assert.equal(first.headers.get('content-encoding'), 'opaque')
  assert.deepEqual(first.headers.getSetCookie(), ['a=1; HttpOnly', 'b=2; Secure'])
  assert.equal(childEnv.API_KEY, undefined)
  assert.equal(childEnv.HTTPS_PROXY, 'http://localhost:1234')
  for (const key of Object.keys(childEnv)) {
    assert.match(key, /^(SYSTEMROOT|WINDIR|PATH|HOME|SSL_CERT_(FILE|DIR)|HTTPS_PROXY|NO_PROXY)$/i)
  }
  await windowFull.promise
  const second = await client.request({ path: '/redirect', signal: AbortSignal.timeout(5000) })
  assert.equal(second.status, 302)
  assert.equal((await bytes(second)).toString(), 'other response')
  assert.equal(frames, 4, 'the unread stream must not prevent a separate call completing')
  const received = []
  for await (const chunk of first.bodyStream) {
    assert.ok(chunk.length <= 32 * 1024)
    received.push(chunk)
  }
  assert.deepEqual(Buffer.concat(received), payload)
  assert.deepEqual(requests.map(r => r.path), ['/slow?stream=1', '/redirect'])
  assert.deepEqual(requests[0].body, bodyBuffer)
  assert.equal(requests[0].headers['x-multi'], 'first, second')
  for (const name of ['accept', 'accept-language', 'accept-encoding', 'sec-fetch-mode', 'user-agent']) {
    assert.equal(requests[0].headers[name], undefined)
  }
  await Promise.all([client.close(), client.close()])
  assert.equal(child.exitCode, 0)
  await assert.rejects(client.request({ path: '/closed' }), { code: 'CLOSED' })
})

test('Go propagates aborts and stream cancellation and only times out requests with an explicit limit', {
  timeout: 120_000,
}, async t => {
  const received = new Map(), closed = new Map()
  const upstream = await server(t, (req, res) => {
    received.get(req.url)?.resolve()
    res.once('close', () => closed.get(req.url)?.resolve())
    if (req.url === '/ok') return res.end('ok')
    if (req.url.startsWith('/body')) res.write('first')
  })
  let write
  const client = transport(t, {
    upstream, binaryPathOverride: helper(),
    spawnImpl(...args) {
      const child = spawn(...args)
      write = t.mock.method(child.stdin, 'write')
      return child
    },
  })
  await assert.rejects(client.request({ path: '/invalid', signal: AbortSignal.abort() }), { name: 'AbortError' })
  for (const path of ['/headers', '/body', '/body-cancel']) {
    const controller = new AbortController()
    received.set(path, Promise.withResolvers())
    closed.set(path, Promise.withResolvers())
    const response = client.request({ path, signal: controller.signal })
    if (path === '/headers') {
      await received.get(path).promise
      controller.abort()
      await assert.rejects(response, { name: 'AbortError' })
    } else {
      const reader = (await response).bodyStream.getReader()
      assert.equal(Buffer.from((await reader.read()).value).toString(), 'first')
      if (path === '/body-cancel') await reader.cancel()
      else {
        controller.abort()
        await assert.rejects(reader.read(), { name: 'AbortError' })
      }
    }
    await closed.get(path).promise
  }
  await assert.rejects(client.request({ path: '/hung', timeoutMs: 80 }), { code: 'TIMEOUT' })
  const stalled = await client.request({ path: '/body-timeout', timeoutMs: 100 })
  await assert.rejects(bytes(stalled), { code: 'TIMEOUT' })
  assert.equal((await bytes(await client.request({ path: '/ok' }))).toString(), 'ok')
  assert.equal(client.getStatus().activeTransport, 'go')
  const requests = write.mock.calls.map(call => JSON.parse(call.arguments[0])).filter(frame => frame.type === 'req')
  assert.deepEqual(Object.fromEntries(requests.map(({ path, timeoutMs }) => [path, timeoutMs])), {
    '/headers': 0, '/body': 0, '/body-cancel': 0, '/hung': 80, '/body-timeout': 100, '/ok': 0,
  })
})

test('Go failure rejects active streams and POSTs without replay, warns once and bounds restarts', {
  timeout: 120_000,
}, async t => {
  const children = [], warnings = [], posts = []
  const upstream = await server(t, (req, res) => {
    if (req.url === '/body') return res.write('first')
    posts.push(req.url)
    if (posts.length <= 3) return children.at(-1).kill('SIGKILL')
    res.end('fallback')
  })
  const client = transport(t, {
    upstream, binaryPathOverride: helper(), logger: { warn: message => warnings.push(message) },
    spawnImpl(...args) { const child = spawn(...args); children.push(child); return child },
  })
  const local = await client.request({ path: '/body' })
  const post = i => client.request({ method: 'POST', path: `/post-${i}`, bodyBuffer: Buffer.from('private-body') })
  for (let i = 1; i <= 3; i++) {
    await assert.rejects(post(i), { code: 'HELPER_EXIT' })
    if (i === 1) await assert.rejects(bytes(local), { code: 'HELPER_EXIT' })
    assert.equal(posts.length, i)
    assert.equal(client.getStatus().activeTransport, 'fetch-fallback')
  }
  assert.equal(client.getStatus().fallbackReason, 'crash-limit')
  const fallback = await post(4)
  assert.equal(fallback.transport, 'fetch')
  assert.equal((await bytes(fallback)).toString(), 'fallback')
  assert.deepEqual(posts, ['/post-1', '/post-2', '/post-3', '/post-4'])
  assert.equal(children.length, 3)
  assert.equal(warnings.length, 1)
  assert.doesNotMatch(warnings[0], /private-body|post-|127\.0\.0\.1/)
})

test('close aborts a pending bootstrap without executing anything or waiting for network', async t => {
  const binDir = temp()
  let signal
  const client = transport(t, {
    binDir, autoDownload: true, releaseBaseUrl: 'http://localhost:5100',
    fetchImpl(url, options) {
      signal = options.signal
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    },
  })
  assert.equal(client.getStatus().downloading, true)
  await client.close()
  assert.ok(signal.aborted)
  assert.equal(await client.ready, false)
  assert.ok(!existsSync(join(binDir, spec.binaryName)))
})

test('an aborted handshake returns promptly and close terminates an unresponsive child', { timeout: 4000 }, async t => {
  let child
  const client = transport(t, {
    binaryPathOverride: process.execPath,
    spawnImpl(file, args, options) {
      child = spawn(file, ['-e', 'setInterval(() => {}, 60000)'], options)
      return child
    },
  })
  const controller = new AbortController()
  const pending = client.request({ path: '/waiting', signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal(client.getStatus().fallbackReason, 'starting')
  await client.close()
  assert.equal(await client.ready, false)
  assert.ok(child.exitCode !== null || child.signalCode)
})

test('malformed response headers fail the dispatched request without replaying it through fetch', { timeout: 4000 }, async t => {
  let replayed = false, child
  const script = `
    console.log(JSON.stringify({ type: 'ready' }))
    process.stdin.on('data', data => {
      if (data.toString().includes('"req"')) console.log(JSON.stringify({
        type: 'res', id: 1, status: 200, headers: [['invalid name', 'sensitive']],
      }))
    })`
  const client = transport(t, {
    binaryPathOverride: process.execPath, logger: null,
    spawnImpl(file, args, options) { child = spawn(file, ['-e', script], options); return child },
    fetchImpl() { replayed = true; return Response.json({}) },
  })
  await assert.rejects(client.request({ method: 'POST', path: '/call' }), { code: 'HELPER_EXIT' })
  assert.equal(replayed, false)
  await client.close()
  assert.ok(child.exitCode !== null || child.signalCode)
})
