import { randomUUID } from 'node:crypto'
import { DEFAULT_CONFIG, loadConfig, parseMagpiePluginOptions } from './config.mjs'
import * as ops from './ops.mjs'
import { createBridgeServer } from './server.mjs'

// Magpie can initialize the same plugin more than once in its shared Bun host.
const hosts = new WeakMap()

export function startHostRuntime({
  options = {}, proc = process, stdin = proc.stdin, port = DEFAULT_CONFIG.port,
  homeDir, env = process.env, opsModule = ops, platform = process.platform,
  execFileImpl, execFileSyncImpl, spawnImpl,
} = {}) {
  if (hosts.has(proc)) return hosts.get(proc)

  // Only the test harness can override the listener. Plugin options never select
  // a bind address or a destination for credential-bearing Google requests.
  const config = loadConfig({ homeDir, port }, {
    MAGPIE_AGY_BYOM_DRAIN_TIMEOUT_MS: env.MAGPIE_AGY_BYOM_DRAIN_TIMEOUT_MS,
    MAGPIE_AGY_BYOM_GOOGLE_TRANSPORT: env.MAGPIE_AGY_BYOM_GOOGLE_TRANSPORT,
    MAGPIE_AGY_BYOM_GO_HELPER: env.MAGPIE_AGY_BYOM_GO_HELPER,
    MAGPIE_AGY_BYOM_NO_DOWNLOAD: env.MAGPIE_AGY_BYOM_NO_DOWNLOAD,
  }, parseMagpiePluginOptions(options))
  const bridge = createBridgeServer({ ...config, env, spawnImpl, allowGatewayFallback: false })
  const events = [[stdin, 'end'], [stdin, 'close'], [proc, 'SIGTERM'], [proc, 'SIGINT']]
  const windows = platform === 'win32'
  const instanceId = windows ? randomUUID() : undefined
  const setup = windows ? new AbortController() : undefined
  if (windows) events.push([proc, 'exit'])
  let bound = false
  let stopping
  let timer
  let delay = 25
  // Magpie v0.1.6571 may drain pending host calls for up to ten minutes.
  const deadline = Date.now() + 601_000

  function stop() {
    if (stopping) return stopping
    clearTimeout(timer)
    for (const [source, event] of events) source?.off(event, stop)
    // On Windows, finish restoring this instance's values while we still own
    // the port. A new host may be waiting to bind and claim its own values.
    if (windows && bound) {
      setup.abort()
      try {
        opsModule.cleanupWindowsEnvSync({ homeDir, platform, instanceId, execFileSyncImpl })
      } catch {
        console.warn('magpie-agy-byom could not restore the Windows environment. Retry rollback.')
      }
    }
    hosts.delete(proc)
    stopping = bridge.stop().catch(() => console.warn('magpie-agy-byom could not close its listener.'))
    return stopping
  }

  async function bind() {
    let address
    try {
      address = await bridge.start()
    } catch (error) {
      if (stopping) return
      if (error.code === 'EADDRINUSE' && Date.now() < deadline) {
        // Return control to Magpie promptly while the retiring host frees the port.
        timer = setTimeout(bind, delay)
        timer.unref?.()
        delay = Math.min(1000, delay * 2)
        return
      }
      console.warn(`magpie-agy-byom could not listen on ${config.host}:${port}.`)
      return stop()
    }
    // stdin can close while the initial listen call is still pending.
    if (stopping) return stopping
    bound = true
    try {
      await opsModule.syncShellHookPreference({
        shellMode: config.shellMode,
        homeDir, env, platform, host: config.host, port: address.port, skipHealthCheck: true,
        ...(windows && { instanceId, execFileImpl, execFileSyncImpl, signal: setup.signal }),
      })
    } catch {
      // Never print profile contents, settings or a filesystem error to Magpie's RPC stream.
      if (!stopping) console.warn('magpie-agy-byom is running, but could not configure the environment.')
    }
  }

  // Magpie's readline close handler can synchronously exit on stdin end.
  for (const [source, event] of events) source?.prependOnceListener(event, stop)
  const startup = bind().then(() => ({ bridge, stop }))
  hosts.set(proc, startup)
  return startup
}
