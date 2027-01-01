#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { loadConfig, DEFAULT_CONFIG, loadMagpiePluginOptions } from '../src/config.mjs'
import { applyBridge, bridgeOrigin, rollbackBridge, runDoctor } from '../src/ops.mjs'
import { createBridgeServer } from '../src/server.mjs'

const help = `Antigravity BYOM 命令行工具

  magpie-agy-byom <命令> [选项]

  start       启动本机服务，收到 SIGINT 或 SIGTERM 时退出
  status      查看本机服务地址、缓存模型数和路由数
  doctor      只读检查 Node.js、Magpie 网关、本机服务和环境配置
  apply       配置登录脚本或 Windows 用户环境变量
  rollback    撤销本工具管理的环境配置
  help        显示帮助

  --host <host>         回环地址（默认 ${DEFAULT_CONFIG.host}）
  --port <port>         监听端口（默认 ${DEFAULT_CONFIG.port}，仅 start 可用 0）
  --magpie-url <url>    start 和 doctor 使用的 Magpie 地址（默认 ${DEFAULT_CONFIG.magpieUrl}）
  --official-url <url>  start 使用的可信 Cloud Code 地址（默认 ${DEFAULT_CONFIG.officialUrl}）
  --home <dir>          目标主目录（Windows 注册表仅限当前用户）
  --skip-health-check   跳过 apply 前的健康检查（Windows 用户变量会持久保存）
  --restore-backup      登录脚本未被改动时，从校验通过的备份恢复
  --dry-run             预览 apply 或 rollback 的操作，不写入更改
  --json                输出 JSON`

const endpoint = ['host', 'port']
const allowed = {
  start: [...endpoint, 'magpie-url', 'official-url'],
  status: endpoint,
  doctor: [...endpoint, 'magpie-url', 'home'],
  apply: [...endpoint, 'home', 'dry-run', 'skip-health-check'],
  rollback: ['home', 'dry-run', 'restore-backup'],
  help: [],
}
const strings = new Set(['host', 'port', 'magpie-url', 'official-url', 'home'])
const argv = process.argv.slice(2)
const asJson = argv.includes('--json')

function argumentsForCommand() {
  const command = argv.find(value => !value.startsWith('-')) ?? 'help'
  if (!Object.hasOwn(allowed, command)) throw new Error('未知命令。请运行 magpie-agy-byom help 查看帮助。')
  const options = Object.fromEntries(allowed[command].map(key => [key, { type: strings.has(key) ? 'string' : 'boolean' }]))
  options.json = { type: 'boolean' }
  options.help = { type: 'boolean', short: 'h' }
  try {
    const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true })
    if (positionals.length > 1 || command !== (positionals[0] ?? 'help') ||
        (values.home !== undefined && !values.home.trim())) throw new Error()
    return { command: values.help ? 'help' : command, flags: values }
  } catch { throw new Error(`${command} 的参数无效。请运行 magpie-agy-byom help 查看帮助。`) }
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
  } catch { throw new Error(`无法获取 ${origin} 的服务状态，请检查端口并运行 doctor。`) }
}

async function start(config) {
  const bridge = createBridgeServer(config)
  await bridge.start()
  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    try { await bridge.stop() } catch { reportError(new Error('Antigravity BYOM 本机服务关闭失败。')) }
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
  return print(await applyBridge({ ...local, host: config.host, port: config.port, skipHealthCheck: flags['skip-health-check'] }))
}

function reportError(error) {
  const message = error.code === 'EADDRINUSE' ? '监听端口已被占用，请用 --port 指定其他端口。'
    : error.code ? `操作失败（${error.code}），请检查文件权限和网络设置。` : error.message
  console.error(asJson ? JSON.stringify({ error: message }) : message)
  process.exitCode = 1
}

main().catch(reportError)
