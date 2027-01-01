import { randomUUID } from 'node:crypto'
import { DEFAULT_CONFIG, parseMagpiePluginOptions } from './config.mjs'
import * as ops from './ops.mjs'
import { createBridgeServer } from './server.mjs'

// Magpie can initialize the same plugin more than once in its shared Bun host.
const hosts = new WeakMap()

export function startHostRuntime({
  options = {}, proc = process, stdin = proc.stdin, port = DEFAULT_CONFIG.port,
  homeDir, env = process.env, opsModule = ops, platform = process.platform,
  execFileImpl, execFileSyncImpl,
} = {}) {
  if (hosts.has(proc)) return hosts.get(proc)

  // Only the test harness can override the listener. Plugin options never select
  // a bind address or a destination for credential-bearing Google requests.
  const config = { ...DEFAULT_CONFIG, ...parseMagpiePluginOptions(options), port }
  const bridge = createBridgeServer(config)
  const events = [[stdin, 'end'], [stdin, 'close'], [proc, 'SIGTERM'], [proc, 'SIGINT']]
  const windows = platform === 'win32'
  const instanceId = windows ? randomUUID() : undefined
  const setup = windows ? new AbortController() : undefined
  if (windows) events.push([proc, 'exit'])
  let bound = false
  let retired = false
  let timer
  let delay = 25
  // Magpie v0.1.6571 may drain pending host calls for up to ten minutes.
  const deadline = Date.now() + 601_000

  function stop() {
    if (retired) return
    retired = true
    clearTimeout(timer)
    for (const [source, event] of events) source?.off(event, stop)
    // On Windows, finish restoring this instance's values while we still own
    // the port. A new host may be waiting to bind and claim its own values.
    if (windows && bound) {
      setup.abort()
      try {
        opsModule.cleanupWindowsEnvSync({ homeDir, platform, instanceId, execFileSyncImpl })
      } catch {
        console.warn('Antigravity Bridge could not restore the Windows environment. Retry rollback.')
      }
    }
    hosts.delete(proc)
    return bridge.stop().catch(() => console.warn('Antigravity Bridge could not close its listener.'))
  }

  async function bind() {
    let address
    try {
      address = await bridge.start()
    } catch (error) {
      if (retired) return
      if (error.code === 'EADDRINUSE' && Date.now() < deadline) {
        // Return control to Magpie promptly while the retiring host frees the port.
        timer = setTimeout(bind, delay)
        timer.unref?.()
        delay = Math.min(1000, delay * 2)
        return
      }
      console.warn(`Antigravity Bridge could not listen on ${config.host}:${port}.`)
      return stop()
    }
    // stdin can close while the initial listen call is still pending.
    if (retired) return bridge.stop()
    bound = true
    try {
      await opsModule.syncShellHookPreference({
        autoConfigureShellHook: config.autoConfigureShellHook !== false,
        homeDir, env, platform, host: config.host, port: address.port, skipHealthCheck: true,
        ...(windows && { instanceId, execFileImpl, execFileSyncImpl, signal: setup.signal }),
      })
    } catch {
      // Never print profile contents, settings or a filesystem error to Magpie's RPC stream.
      if (!retired) console.warn('Antigravity Bridge is running, but could not configure the environment.')
    }
  }

  // Magpie's readline close handler can synchronously exit on stdin end.
  for (const [source, event] of events) source?.prependOnceListener(event, stop)
  const startup = bind().then(() => ({ bridge, stop }))
  hosts.set(proc, startup)
  return startup
}
