import { startHostRuntime } from '../src/host-runtime.mjs'

// Magpie runs every exported function in this module.
// The bridge is zero-config, so Magpie's arguments are ignored.
export default async function startPluginHost() {
  await startHostRuntime()
  return {}
}
