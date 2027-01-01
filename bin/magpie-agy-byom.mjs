#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { loadConfig, DEFAULT_CONFIG, isGoogleTransport, isShellMode, loadMagpiePluginOptions } from '../src/config.mjs'
import { applyBridge, bridgeOrigin, rollbackBridge, runDoctor } from '../src/ops.mjs'
import { createBridgeServer } from '../src/server.mjs'

const help = `magpie-agy-byom 命令行工具

  magpie-agy-byom <命令> [选项]

  start       启动本机服务，收到 SIGINT 或 SIGTERM 时退出
  status      查看服务地址、环境模式、智能体连接和模型、槽位、签名统计
  doctor      只读检查 Node.js、Magpie 网关、本机服务和环境配置
  apply       配置 shell 或 Windows 用户环境中的 CLOUD_CODE_URL
  rollback    撤销本工具管理的环境配置
  help        显示帮助

  --host <host>         回环地址（默认 ${DEFAULT_CONFIG.host}）
  --port <port>         监听端口（默认 ${DEFAULT_CONFIG.port}，仅 start 可用 0）
  --magpie-url <url>    start 的备用网关地址或 doctor 的指定检查地址
                        doctor 默认检查智能体网关，未提供地址时使用 ${DEFAULT_CONFIG.magpieUrl}
  --official-url <url>  start 使用的可信 Cloud Code 地址（默认 ${DEFAULT_CONFIG.officialUrl}）
  --google-transport <auto|fetch>  start 默认自动下载并校验 Go 转发器，不可用时回退 fetch
                        选择 fetch 可禁用下载，仅使用 JS fetch
  --home <dir>          目标主目录（Windows 注册表仅限当前用户）
  --shell-mode <app|all|off>  apply 配置范围（默认 app 仅应用，all 包含 agy CLI，off 撤销配置）
                        Windows 上 app 和 all 均为当前用户配置变量
  --skip-health-check   跳过 apply 前的健康检查（Windows 用户变量会持久保存）
  --restore-backup      登录脚本未被改动时，从校验通过的备份恢复
  --dry-run             预览 apply 或 rollback 的操作，不写入更改
  --json                输出 JSON`

const endpoint = ['host', 'port']
const allowed = {
  start: [...endpoint, 'magpie-url', 'official-url', 'google-transport'],
  status: endpoint,
  doctor: [...endpoint, 'magpie-url', 'home'],
  apply: [...endpoint, 'home', 'shell-mode', 'dry-run', 'skip-health-check'],
  rollback: ['home', 'dry-run', 'restore-backup'],
  help: [],
}
const strings = new Set(['host', 'port', 'magpie-url', 'official-url', 'home', 'shell-mode', 'google-transport'])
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
    const { ok, catalog, shellMode, agentState, slotsCount, signaturesCount, googleTransport: transport } = await res.json()
    if (ok !== true || !Number.isSafeInteger(catalog?.cachedModelCount) || !Number.isSafeInteger(catalog?.routeCount)) throw new Error()
    // Whitelist fields and types even when another application owns the port.
    const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
    const flag = value => typeof value === 'boolean' ? value : null
    return {
      ok, origin, catalog: { cachedModelCount: catalog.cachedModelCount, routeCount: catalog.routeCount },
      shellMode: isShellMode(shellMode) ? shellMode : null,
      googleTransport: transport && {
        configuredMode: isGoogleTransport(transport.configuredMode) ? transport.configuredMode : null,
        activeTransport: ['go', 'fetch', 'fetch-fallback'].includes(transport.activeTransport) ? transport.activeTransport : null,
        binaryReady: flag(transport.binaryReady), downloading: flag(transport.downloading),
        platformTarget: typeof transport.platformTarget === 'string' && /^(linux|darwin|windows)-(amd64|arm64)$/.test(transport.platformTarget)
          ? transport.platformTarget : null,
        fallbackReason: ['unsupported', 'missing', 'downloading', 'download-failed', 'starting', 'helper-failed', 'crash-limit']
          .includes(transport.fallbackReason) ? transport.fallbackReason : null,
      },
      agentState: {
        exists: flag(agentState?.exists), connected: flag(agentState?.connected),
        enabled: flag(agentState?.enabled), modelCount: count(agentState?.modelCount),
      },
      slotsCount: count(slotsCount), signaturesCount: count(signaturesCount),
    }
  } catch { throw new Error(`无法获取 ${origin} 的服务状态，请检查端口并运行 doctor。`) }
}

async function start(config) {
  const bridge = createBridgeServer({ ...config, allowGatewayFallback: true })
  await bridge.start()
  let stopping = false
  const shutdown = async () => {
    if (stopping) return
    stopping = true
    try { await bridge.stop() } catch { reportError(new Error('magpie-agy-byom 本机服务关闭失败。')) }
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
  if (command === 'apply' && flags['shell-mode'] === 'off') return print(await applyBridge({ ...local, shellMode: 'off' }))
  if (command === 'doctor') {
    return print(await runDoctor({ homeDir: flags.home, host: flags.host, port: flags.port, magpieUrl: flags['magpie-url'] }))
  }
  const pluginOptions = command === 'start' ? await loadMagpiePluginOptions() : {}
  const config = loadConfig({
    port: flags.port, host: flags.host, magpieUrl: flags['magpie-url'], officialUrl: flags['official-url'],
    shellMode: flags['shell-mode'], googleTransport: flags['google-transport'], homeDir: flags.home,
  }, process.env, pluginOptions)
  if (command === 'start') return start(config)
  if (command === 'status') return print(await status(config))
  return print(await applyBridge({
    ...local, host: config.host, port: config.port, shellMode: config.shellMode, skipHealthCheck: flags['skip-health-check'],
  }))
}

function reportError(error) {
  const message = error.code === 'EADDRINUSE' ? '监听端口已被占用，请用 --port 指定其他端口。'
    : error.code ? `操作失败（${error.code}），请检查文件权限和网络设置。` : error.message
  console.error(asJson ? JSON.stringify({ error: message }) : message)
  process.exitCode = 1
}

main().catch(reportError)
