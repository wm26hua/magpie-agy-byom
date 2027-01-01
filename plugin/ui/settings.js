const byId = id => document.getElementById(id)
const numbers = [...document.querySelectorAll('input[type="number"]')]
const hook = byId('autoConfigureShellHook')
const translations = [...document.querySelectorAll('[data-zh]')].map(node => [node, node.textContent])
let chinese = false
let message

function translate(theme) {
  chinese = theme?.lang?.startsWith('zh') ?? false
  document.documentElement.lang = chinese ? 'zh' : 'en'
  for (const [node, english] of translations) node.textContent = chinese ? node.dataset.zh : english
  if (message) notify(...message)
}

function notify(english, zh, error = false) {
  message = [english, zh, error]
  byId('notice').textContent = chinese ? zh : english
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
  hook.checked = options?.autoConfigureShellHook !== false
}

async function save() {
  const values = { autoConfigureShellHook: hook.checked }
  for (const input of numbers) {
    const value = input.valueAsNumber
    if (!valid(input, value)) {
      if (input.id === 'gatewayPort' && value === 3426) {
        notify('Port 3426 is reserved for the bridge.', '桥接服务已占用端口 3426。', true)
      } else {
        notify(`Enter a whole number from ${input.min} to ${input.max}.`, `请输入 ${input.min} 至 ${input.max} 的整数。`, true)
      }
      input.focus()
      return
    }
    values[input.id] = value
  }
  byId('fields').disabled = true
  try {
    const previous = await magpie.options.get()
    await magpie.options.set({ ...previous, ...values })
    notify('Saved. After Magpie reloads the plugin, fully quit and reopen Antigravity.', '已保存。Magpie 重新加载插件后，请完全退出并重新打开 Antigravity。')
  } catch {
    notify('Could not save settings. Please try again.', '无法保存设置，请重试。', true)
  } finally {
    // Magpie accepts one options write per second per plugin.
    setTimeout(() => { byId('fields').disabled = false }, 1000)
  }
}

async function copyStatus() {
  const url = byId('copyStatus').dataset.copy
  try {
    await magpie.copy(url)
    byId('clipboard').textContent = (chinese ? '已复制 ' : 'Copied ') + url
  } catch {
    byId('clipboard').textContent = (chinese ? '请手动复制 ' : 'Copy manually ') + url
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
      notify('Defaults loaded. Save to apply them.', '已载入默认值，保存后生效。')
    })
    byId('fields').addEventListener('input', () => notify('Unsaved changes', '有未保存的更改'))
    byId('fields').disabled = false
    notify('Changes take effect when Magpie reloads the plugin.', '设置将在 Magpie 重新加载插件时生效。')
  } catch {
    notify('Open this panel in Magpie to load settings.', '请在 Magpie 中打开此面板以读取设置。', true)
  }
}

init()
