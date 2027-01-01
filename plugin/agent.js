// Magpie evaluates this module without Node APIs, imports or the URL constructor.
export const agent = {
  id: 'magpie-agy-byom',
  name: 'magpie-agy-byom',
  dir: '~/.gemini',
  config: '~/.config/magpie-agy-byom/agent-state.json',
  format: 'json',
  ua: ['antigravity/magpie-agy-byom'],
  notice: '重启 Antigravity 后，勾选的 Magpie 模型会与 Google 模型一起出现在原生模型列表中。启用 agy CLI 时请新开终端。\n' +
    'Restart Antigravity to see the selected Magpie models alongside Google models in the native picker. Open a new terminal if agy CLI support is enabled.',
}

// Use the same allowlist when reading saved state as when Magpie writes it.
export function normalizeGatewayUrl(url) {
  const match = typeof url === 'string' && /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?\/?$/i.exec(url)
  if (!match || Number(match[1]) > 65535) throw new Error('Expected a loopback HTTP gateway origin.')
  return url.toLowerCase().replace(/\/$/, '')
}

export function connect({ gateway, models } = {}) {
  const gatewayUrl = gateway?.url === undefined ? undefined : normalizeGatewayUrl(gateway.url)
  const selected = []
  for (const entry of Array.isArray(models) ? models : []) {
    const id = entry?.id
    if (typeof id !== 'string' || /[?#\\\x00-\x1f]/.test(id)) continue
    if (id.split('/').some(segment => !segment || segment === '.' || segment === '..')) continue
    const model = {
      id,
      name: entry.label || entry.magpie_label || entry.display_name || entry.name || entry.displayName || id,
      context: entry.context ?? entry.context_window ?? entry.context_length ?? entry.max_input_tokens ?? entry.inputTokenLimit,
      output: entry.output ?? entry.max_output_tokens ?? entry.outputTokenLimit,
      images: entry.images ?? entry.supports_images ?? entry.supportsImages,
      pdf: entry.pdf ?? entry.supports_pdf ?? entry.supportsPdf,
      video: entry.video ?? entry.supports_video ?? entry.supportsVideo,
      modalities: entry.modalities && typeof entry.modalities === 'object' && !Array.isArray(entry.modalities)
        ? entry.modalities : undefined,
      efforts: entry.efforts ?? entry.reasoning_levels ?? entry.supported_reasoning_levels,
      defaultEffort: entry.default_reasoning_level ?? entry.default_reasoning_effort ?? entry.defaultEffort,
    }
    for (const key of Object.keys(model)) if (model[key] === undefined) delete model[key]
    selected.push(model)
  }
  // A nonempty result keeps Magpie's connection and disconnect/restore lifecycle active.
  return { enabled: true, ...(gatewayUrl ? { gatewayUrl } : {}), models: selected }
}
