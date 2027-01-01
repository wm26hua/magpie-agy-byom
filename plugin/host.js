import { startHostRuntime } from '../src/host-runtime.mjs'

// Magpie runs every exported function in this module.
export default async function startPluginHost(_input, options = {}) {
  await startHostRuntime({ options })
  return {}
}
