import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { createGoogleTransport, resolveTransportBinarySpec } from '../src/google-transport.mjs'
import { listenLoopback } from '../src/server.mjs'

const root = mkdtempSync(join(tmpdir(), 'magpie-transport-'))
after(() => rmSync(root, { recursive: true, force: true }))
const { binaryPath, target: platformTarget, releaseBaseUrl } = resolveTransportBinarySpec({ binDir: root })
const bytes = async response => Buffer.from(await new Response(response.bodyStream).arrayBuffer())
let built = false

function helper() {
  if (!built) {
    execFileSync(process.execPath, ['./scripts/build-transport.mjs', '--out', binaryPath], {
      cwd: new URL('../', import.meta.url),
    })
    built = true
  }
  return binaryPath
}

async function server(t, respond) {
  const http = createServer(respond)
  await listenLoopback(http, 0, '127.0.0.1')
  t.after(() => new Promise(resolve => { http.close(resolve); http.closeAllConnections() }))
  return `http://127.0.0.1:${http.address().port}`
}

function transport(t, options) {
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, API_KEY: 'private' }
  const client = createGoogleTransport({ env, binDir: join(root, 'empty'), autoDownload: false, ...options })
  t.after(() => client.close())
  return client
}

test('a missing or downloading helper blocks Google requests, including after a failed download', async t => {
  const calls = []
  const upstream = await server(t, (req, res) => { calls.push(req.url); res.end() })
  const request = client => client.request({ method: 'POST', path: '/call', bodyBuffer: Buffer.from('private') })
  const missing = transport(t, { upstream })
  assert.equal(await missing.ready, false)
  assert.deepEqual(missing.getStatus(), { ready: false, downloading: false, platformTarget, error: 'missing' })
  await assert.rejects(request(missing), { code: 'HELPER_UNAVAILABLE' })

  const download = Promise.withResolvers()
  const client = transport(t, {
    upstream, autoDownload: true,
    fetchImpl(url) {
      calls.push(url)
      return url.endsWith('/checksums.txt') ? download.promise : new Response(null, { status: 404 })
    },
  })
  assert.deepEqual(client.getStatus(), { ready: false, downloading: true, platformTarget, error: null })
  await assert.rejects(request(client), { code: 'HELPER_UNAVAILABLE' })
  download.resolve(new Response(null, { status: 404 }))
  assert.equal(await client.ready, false)
  assert.equal(client.getStatus().error, 'download-failed')
  await assert.rejects(request(client), { code: 'HELPER_UNAVAILABLE' })
  assert.deepEqual(calls, [`${releaseBaseUrl}/checksums.txt`])
})

test('the Go helper starts with scoped environment and relays binary requests and responses', { timeout: 120000 }, async t => {
  const payload = Buffer.alloc(256 * 1024, 0x93)
  const requests = []
  const upstream = await server(t, async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    requests.push([req.method, req.url, req.headers['x-test'], Buffer.concat(chunks)])
    res.writeHead(200, { 'content-encoding': 'opaque' }).end(payload)
  })
  let child
  const client = transport(t, {
    upstream, binaryPathOverride: helper(),
    spawnImpl(file, args, options) {
      assert.equal(options.env.API_KEY, undefined)
      child = spawn(file, args, options)
      return child
    },
  })
  assert.equal(await client.ready, true)
  assert.deepEqual(client.getStatus(), { ready: true, downloading: false, platformTarget, error: null })
  await assert.rejects(client.request({ path: '//elsewhere.invalid' }), /relative/)
  const bodyBuffer = Buffer.from([0xff, 0, 0x28])
  const response = await client.request({ method: 'POST', path: '/call?q=1', headers: { 'x-test': 'sent' }, bodyBuffer })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-encoding'), 'opaque')
  assert.deepEqual(await bytes(response), payload)
  assert.deepEqual(requests, [['POST', '/call?q=1', 'sent', bodyBuffer]])
  await client.close()
  assert.equal(child.exitCode, 0)
  await assert.rejects(client.request({ path: '/closed' }), { code: 'CLOSED' })
})

test('aborting a request and canceling a stream close upstream connections without losing the helper', {
  timeout: 120000,
}, async t => {
  const received = Promise.withResolvers()
  const aborted = Promise.withResolvers()
  const canceled = Promise.withResolvers()
  const upstream = await server(t, (req, res) => {
    if (req.url === '/pending') {
      res.once('close', aborted.resolve)
      received.resolve()
    } else if (req.url === '/stream') {
      res.once('close', canceled.resolve)
      res.write('first')
    } else res.end('ok')
  })
  const client = transport(t, { upstream, binaryPathOverride: helper() })
  const controller = new AbortController()
  const pending = client.request({ path: '/pending', signal: controller.signal })
  await received.promise
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await aborted.promise
  const stream = await client.request({ path: '/stream' })
  const reader = stream.bodyStream.getReader()
  assert.equal(Buffer.from((await reader.read()).value).toString(), 'first')
  await reader.cancel()
  await canceled.promise
  const next = await client.request({ path: '/ok' })
  assert.equal(client.getStatus().ready, true)
  assert.equal((await bytes(next)).toString(), 'ok')
})

test('a helper crash fails the in-flight POST without replaying it', { timeout: 120000 }, async t => {
  const requests = []
  let child
  const upstream = await server(t, (req, res) => {
    requests.push(req.url)
    if (requests.length === 1) child.kill('SIGKILL')
    else res.end('duplicate')
  })
  const client = transport(t, {
    upstream, binaryPathOverride: helper(), logger: null,
    spawnImpl(...args) { child = spawn(...args); return child },
  })
  assert.equal(await client.ready, true)
  await assert.rejects(client.request({ method: 'POST', path: '/generate' }), { code: 'HELPER_EXIT' })
  assert.equal(client.getStatus().error, 'helper-failed')
  assert.deepEqual(requests, ['/generate'])
})
