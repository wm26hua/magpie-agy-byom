const modelPath = 'customModelsConfig.customModels'

export const agent = {
  id: 'antigravity-bridge',
  name: 'Antigravity Bridge',
  config: '~/.gemini/antigravity/settings.json',
  merge: [modelPath],
}

export function connect({ models } = {}) {
  const entries = {}
  for (const entry of models ?? []) {
    const id = entry?.id
    if (typeof id !== 'string' || /[?#\\\x00-\x1f]/.test(id)) continue
    const segments = id.split('/')
    if (segments.some(segment => !segment || segment === '.' || segment === '..')) continue
    // Keep the merge key and route literal. Only the URL needs escaping.
    const wireId = segments.map(encodeURIComponent).join('/')
    entries[`magpie-plugin/${id}`] = {
      label: `${entry.label || entry.magpie_label || entry.display_name || entry.name || id} (Magpie)`,
      modelName: `gemini-api://http://127.0.0.1:3426/models/${wireId}`,
    }
  }
  // The marker keeps an empty catalog connected so Magpie can retire the last row.
  return { magpieAgyBridgeConnected: true, [modelPath]: entries }
}
