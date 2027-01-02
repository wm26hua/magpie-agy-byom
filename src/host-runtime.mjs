import { DEFAULT_CONFIG, loadConfig } from './config.mjs'
import * as ops from './ops.mjs'
import { createBridgeServer } from './server.mjs'

// Magpie can initialize the same plugin more than once in its shared Bun host.
const hosts = new WeakMap()

export function startHostRuntime({
  proc = process, stdin = proc.stdin, port = DEFAULT_CONFIG.port,
  homeDir, env = process.env, opsModule = ops, platform = process.platform,
  execFileImpl, spawnImpl,
} = {}) {
  if (hosts.has(proc)) return hosts.get(proc)

  // Only the test harness can override the listener; the plugin takes no options.
  const config = loadConfig({ homeDir, port }, {
    MAGPIE_AGY_BYOM_GO_HELPER: env.MAGPIE_AGY_BYOM_GO_HELPER,
    MAGPIE_AGY_BYOM_NO_DOWNLOAD: env.MAGPIE_AGY_BYOM_NO_DOWNLOAD,
  })
  const bridge = createBridgeServer({
    ...config, homeDir, env, spawnImpl, autoDownload: !config.noDownload,
  })
  const events = [[stdin, 'end'], [stdin, 'close'], [proc, 'SIGTERM'], [proc, 'SIGINT']]
  let stopping
  let configuredWindowsEnv = false
  let timer
  let delay = 25
  // A reloading host can wait briefly for the retiring host to release the port.
  const deadline = Date.now() + 5000

  function stop() {
    if (stopping) return stopping
    clearTimeout(timer)
    for (const [source, event] of events) source?.off(event, stop)
    hosts.delete(proc)
    stopping = bridge.stop()
      .catch(() => console.warn('magpie-agy-byom could not close its listener.'))
      .then(() => {
        if (platform !== 'win32' || !configuredWindowsEnv) return
        configuredWindowsEnv = false
        return Promise.resolve(opsModule.disableEnv({ homeDir, env, platform, execFileImpl })).catch(() => {})
      })
    return stopping
  }

  async function bind() {
    let address
    try {
      address = await bridge.start()
    } catch (error) {
      if (stopping) return
      if (error.code === 'EADDRINUSE' && Date.now() < deadline) {
        timer = setTimeout(bind, delay)
        timer.unref?.()
        delay = Math.min(500, delay * 2)
        return
      }
      console.warn(`magpie-agy-byom could not listen on ${config.host}:${port}.`)
      return stop()
    }
    // stdin can close while the initial listen call is still pending.
    if (stopping) return stopping
    try {
      await opsModule.enableEnv({
        host: config.host, port: address.port, homeDir, env, platform, execFileImpl,
      })
      if (platform === 'win32') {
        configuredWindowsEnv = true
        if (stopping) {
          configuredWindowsEnv = false
          try {
            await opsModule.disableEnv({ homeDir, env, platform, execFileImpl })
          } catch {}
        }
      }
    } catch {
      if (!stopping) console.warn('magpie-agy-byom is running, but could not configure the environment.')
    }
  }

  // Magpie's readline close handler can synchronously exit on stdin end.
  for (const [source, event] of events) source?.prependOnceListener(event, stop)
  const startup = bind().then(() => ({ bridge, stop }))
  hosts.set(proc, startup)
  return startup
}
