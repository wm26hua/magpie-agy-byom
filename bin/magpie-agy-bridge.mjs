#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { loadConfig, DEFAULT_CONFIG, loadMagpiePluginOptions } from '../src/config.mjs'
import { applyBridge, bridgeOrigin, rollbackBridge, runDoctor } from '../src/ops.mjs'
import { createBridgeServer } from '../src/server.mjs'

const help = `Usage: magpie-agy-byom <command> [options]
Alias: magpie-agy-bridge

  start       Run the loopback bridge until SIGINT or SIGTERM
  status      Read the running bridge's public counters
  doctor      Check Node, Magpie, the bridge and local setup
  apply       Configure the login hook or Windows user environment
  rollback    Restore the environment and remove managed changes
  help        Show these commands

  --host <host>         Loopback host (default ${DEFAULT_CONFIG.host})
  --port <port>         Bridge port (default ${DEFAULT_CONFIG.port}, 0 for start only)
  --magpie-url <url>    Magpie base (default ${DEFAULT_CONFIG.magpieUrl})
  --official-url <url>  Trusted Cloud Code base for start (default ${DEFAULT_CONFIG.officialUrl})
  --home <dir>          Target home (Windows registry uses the current profile only)
  --sync-settings       Also merge local custom model rows during apply
  --skip-health-check   Skip apply's preflight (Windows user variables are persistent)
  --restore-backup      Roll back from verified snapshots when unchanged
  --dry-run             Preview apply or rollback without writing
  --json                Print machine-readable output`

const endpoint = ['host', 'port']
const allowed = {
  start: [...endpoint, 'magpie-url', 'official-url'],
  status: endpoint,
  doctor: [...endpoint, 'magpie-url', 'home'],
  apply: [...endpoint, 'magpie-url', 'home', 'dry-run', 'sync-settings', 'skip-health-check'],
  rollback: ['home', 'dry-run', 'restore-backup'],
  help: [],
}
const strings = new Set(['host', 'port', 'magpie-url', 'official-url', 'home'])
const argv = process.argv.slice(2)
const asJson = argv.includes('--json')

function argumentsForCommand() {
  const command = argv.find(value => !value.startsWith('-')) ?? 'help'
  if (!Object.hasOwn(allowed, command)) throw new Error('Unknown command. Run magpie-agy-byom help.')
  const options = Object.fromEntries(allowed[command].map(key => [key, { type: strings.has(key) ? 'string' : 'boolean' }]))
  options.json = { type: 'boolean' }
  options.help = { type: 'boolean', short: 'h' }
  try {
    const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true })
    if (positionals.length > 1 || command !== (positionals[0] ?? 'help') ||
        (values.home !== undefined && !values.home.trim())) throw new Error()
    return { command: values.help ? 'help' : command, flags: values }
  } catch { throw new Error(`Invalid arguments for ${command}. Run magpie-agy-byom help.`) }
}

function print(result) {
  if (asJson) return console.log(JSON.stringify(result))
  for (const [key, value] of Object.entries(result)) {
    console.log(`${key} = ${value !== null && typeof value === 'object' ? JSON.stringify(value) : value ?? '—'}`)
  }
}

async function status(config) {
  const origin = bridgeOrigin(config)
  try {
    const res = await fetch(`${origin}/status`, { redirect: 'error', signal: AbortSignal.timeout(2000) })
    if (res.status !== 200) throw new Error()
    const { ok, catalog } = await res.json()
    if (ok !== true || !Number.isSafeInteger(catalog?.cachedModelCount) || !Number.isSafeInteger(catalog?.routeCount)) throw new Error()
    // Only expose known counters, even if another application owns the port.
    return { ok, origin, catalog: { cachedModelCount: catalog.cachedModelCount, routeCount: catalog.routeCount } }
  } catch { throw new Error(`Bridge status unavailable at ${origin}. Check the port and run doctor.`) }
}

async function start(config) {
  const bridge = createBridgeServer(config)
  await bridge.start()
  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    try { await bridge.stop() } catch { reportError(new Error('Bridge shutdown failed.')) }
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  print({ listening: bridge.getAddress().url })
}

async function main() {
  const { command, flags } = argumentsForCommand()
  if (command === 'help') return asJson ? print({ help }) : console.log(help)
  const local = { homeDir: flags.home, dryRun: flags['dry-run'] }
  // Always allow rollback, including when an environment override is invalid.
  if (command === 'rollback') return print(await rollbackBridge({ ...local, restoreBackup: flags['restore-backup'] }))
  const pluginOptions = command === 'start' ? await loadMagpiePluginOptions() : {}
  const config = loadConfig({
    port: flags.port, host: flags.host, magpieUrl: flags['magpie-url'], officialUrl: flags['official-url'],
  }, process.env, pluginOptions)
  if (command === 'start') return start(config)
  if (command === 'status') return print(await status(config))
  if (command === 'doctor') return print(await runDoctor({ ...config, ...local }))
  return print(await applyBridge({
    ...config, ...local, syncSettings: flags['sync-settings'], skipHealthCheck: flags['skip-health-check'],
  }))
}

function reportError(error) {
  const message = error.code === 'EADDRINUSE' ? 'Bridge port in use. Choose another --port.'
    : error.code ? `Operation failed (${error.code}). Check file permissions and network settings.` : error.message
  console.error(asJson ? JSON.stringify({ error: message }) : message)
  process.exitCode = 1
}

main().catch(reportError)
