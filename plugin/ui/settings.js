const byId = id => document.getElementById(id)
const numbers = [...document.querySelectorAll('input[type="number"]')]
const mode = byId('shellMode')
const modes = ['app', 'all', 'off']
const transport = byId('googleTransport')
const signatures = byId('thoughtSignatureStore')
const translations = new Map([...document.querySelectorAll('[data-en]')].map(node =>
  [node, { zh: node.textContent, en: node.dataset.en }]))
let language = 'zh'

function translate(theme) {
  language = /^en(?:[-_]|$)/i.test(theme?.lang) ? 'en' : 'zh'
  document.documentElement.lang = language === 'en' ? 'en' : 'zh-CN'
  for (const [node, text] of translations) node.textContent = text[language]
}

function setMessage(id, zh, en) {
  const node = byId(id)
  const text = { zh, en }
  translations.set(node, text)
  node.textContent = text[language]
}

function notify(zh, en, error = false) {
  setMessage('notice', zh, en)
  byId('notice').dataset.error = String(error)
}

function valid(input, value) {
  return Number.isInteger(value) && value >= Number(input.min) && value <= Number(input.max) &&
    !(input.id === 'gatewayPort' && value === 3426)
}

function fill(options) {
  for (const input of numbers) {
    const value = options?.[input.id]
    input.value = valid(input, value) ? value : input.defaultValue
  }
  mode.value = modes.includes(options?.shellMode) ? options.shellMode : options?.autoConfigureShellHook === false ? 'off' : 'app'
  transport.value = options?.googleTransport === 'fetch' ? 'fetch' : 'auto'
  signatures.checked = options?.thoughtSignatureStore !== false
}

async function save() {
  if (!modes.includes(mode.value)) {
    notify('请选择有效的环境配置模式。', 'Select a valid environment mode.', true)
    mode.focus()
    return
  }
  if (!['auto', 'fetch'].includes(transport.value)) {
    notify('请选择有效的 Google 请求转发方式。', 'Select a valid Google transport.', true)
    transport.focus()
    return
  }
  const values = { shellMode: mode.value, googleTransport: transport.value, thoughtSignatureStore: signatures.checked }
  for (const input of numbers) {
    const value = input.valueAsNumber
    if (!valid(input, value)) {
      if (input.id === 'gatewayPort' && value === 3426) {
        notify('端口 3426 由 magpie-agy-byom 使用。请填写 Magpie 网关端口。', 'Port 3426 is reserved for magpie-agy-byom. Enter the Magpie gateway port.', true)
      } else {
        notify(`请输入 ${input.min} 至 ${input.max} 的整数。`, `Enter a whole number from ${input.min} to ${input.max}.`, true)
      }
      input.focus()
      return
    }
    values[input.id] = value
  }
  byId('fields').disabled = true
  try {
    const next = { ...await magpie.options.get(), ...values }
    delete next.autoConfigureShellHook
    await magpie.options.set(next)
    notify('已保存。Magpie 重新加载插件后，请重启 Antigravity。使用 agy 时请新开终端。', 'Saved. Restart Antigravity after Magpie reloads the plugin. Open a new terminal for agy.')
  } catch {
    notify('无法保存设置，请重试。', 'Could not save settings. Please try again.', true)
  } finally {
    // Magpie accepts one options write per second per plugin.
    setTimeout(() => { byId('fields').disabled = false }, 1000)
  }
}

async function copyStatus() {
  const url = byId('copyStatus').dataset.copy
  try {
    await magpie.copy(url)
    setMessage('clipboard', `已复制 ${url}`, `Copied ${url}`)
  } catch {
    setMessage('clipboard', `请手动复制 ${url}`, `Copy manually ${url}`)
  }
}

async function init() {
  try {
    await magpie.ready
    translate(magpie.theme)
    magpie.onTheme?.(translate)
    byId('copyStatus').addEventListener('click', copyStatus)
    byId('copyStatus').disabled = false
    fill(await magpie.options.get())
    byId('save').addEventListener('click', save)
    byId('defaults').addEventListener('click', () => {
      fill({})
      notify('已恢复默认值，保存后生效。', 'Defaults loaded. Save to apply them.')
    })
    byId('fields').addEventListener('input', () => notify('有未保存的更改', 'Unsaved changes'))
    byId('fields').disabled = false
    notify('设置将在 Magpie 重新加载插件时生效。', 'Changes take effect when Magpie reloads the plugin.')
  } catch {
    notify('请在 Magpie 中打开此面板以读取设置。', 'Open this panel in Magpie to load settings.', true)
  }
}

init()
