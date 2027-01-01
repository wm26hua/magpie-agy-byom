# magpie-agy-byom design

[wm26hua/magpie-agy-byom](https://github.com/wm26hua/magpie-agy-byom) ships a single [Magpie plugin package](./package.json), displayed as **Antigravity Bridge**. This design targets Magpie v0.1.6571 and the private Cloud Code request shapes observed in Antigravity 2.43.1. Those interfaces can change. The [installation guide](./README.md) covers daily use and removal.

## Acknowledgments / 致谢与参考项目

| Project | Contribution to the design |
| --- | --- |
| **[minhdevtry/agy-byom](https://github.com/minhdevtry/agy-byom)** | Core inspiration and protocol reference for `v1internal` catalog merging, `MODEL_PLACEHOLDER_M*` slot allocation, dual-ingress routing through Cloud Code and `gemini-api://`, and cross-platform `CLOUD_CODE_URL` environment injection. |
| **[yetone/magpie](https://github.com/yetone/magpie)** | Local AI gateway and native Magpie plugin runtime, including `agent`, `panels` and the Bun `main` host. |
| **[google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)** | Schema reference for Cloud Code `v1internal` requests, responses and server-sent events (SSE). |
| **[NoeFabris/opencode-antigravity-auth](https://github.com/NoeFabris/opencode-antigravity-auth)** | Reference for the `fetchAvailableModels` contract. |

## Architecture

```mermaid
flowchart LR
    P["Magpie Settings"] -->|"Saved options"| H["Magpie Bun host"]
    H -->|"Runs in process"| B["Bridge on 127.0.0.1 port 3426"]
    H -->|"Linux and macOS"| L["Login hook"]
    H -->|"Windows"| W["User environment"]
    L -->|"Health-checked endpoints at launch"| A["Antigravity"]
    W -->|"Inherited endpoints at launch"| A
    S["Magpie Agents"] -->|"Merge and restore shared models"| C["Antigravity settings"]
    C -->|"Direct model URLs"| A
    A -->|"Cloud Code or Gemini"| B
    B -->|"Native requests"| G["Google Cloud Code"]
    B -->|"Selected model requests"| M["Local Magpie gateway, default port 3425"]
```

## Plugin lifetime

Magpie's [gateway router](https://github.com/yetone/magpie/blob/v0.1.6571/internal/gateway/gateway.go#L1565-L1577) handles Gemini requests. Adding `/v1internal:*` requires an HTTP listener. A single Bun-hosted listener serves both request formats and read-only diagnostics. The [manifest](./package.json) declares a main module, a native agent, one Settings panel and four options. It declares no page, sidebar or service proxy.

Magpie [loads the main module](https://github.com/yetone/magpie/blob/v0.1.6571/internal/plugin/host.js#L1861-L1875) and invokes exported functions with the host input and saved options. [The entry point](./plugin/host.js) exports only the default function and returns an empty hook object. The [runtime](./src/host-runtime.mjs) shares one startup promise per process. It calls [the server](./src/server.mjs) directly. The [option parser](./src/config.mjs) accepts a bounded loopback gateway port, request timeout, catalog lifetime and a boolean hook preference. Host settings cannot change the bridge address or the credential-bearing Cloud Code destination.

Magpie [retires the shared host](https://github.com/yetone/magpie/blob/v0.1.6571/internal/plugin/host.go#L1012-L1080) on configuration changes. It may first drain active plugin calls. When stdin ends or closes, or the host receives `SIGINT` or `SIGTERM`, the runtime cancels retries, restores any Windows variables it owns and closes the listener. Active bridge streams can be interrupted. No additional background process or system service runs the bridge.

A replacement host can arrive first. On `EADDRINUSE` it returns control to Magpie after the first attempt, then retries with an unreferenced timer. Delays start at 25 ms and double to a one-second ceiling. The retry window covers Magpie’s ten-minute drain limit. The runtime never kills the other listener. It applies the environment preference only after its own listener binds. An environment setup error produces a fixed warning and leaves the bridge available.

The [Settings panel](./plugin/ui/settings.html) uses the [Magpie page bridge](https://github.com/yetone/magpie/blob/v0.1.6571/internal/gui/pagebridge.js#L1-L62) and a [deferred script](./plugin/ui/settings.js). Magpie’s [sandbox](https://github.com/yetone/magpie/blob/v0.1.6571/internal/gui/pluginpage.go#L247-L273) blocks network calls and form submission. The panel reads its own options, validates the fields and writes on Save. `magpie.copy` copies the local status URL. All labels follow Magpie’s English or Chinese locale.

## Native agent sync

The [agent](./plugin/agent.js) uses the distinct ID `antigravity-bridge`. Magpie’s [built-in Antigravity agent](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/antigravity.go#L117-L130) targets different files. Enabling this plugin starts the listener. **Agents → Antigravity Bridge → Connect** separately grants Magpie responsibility for the agent’s keys in `~/.gemini/antigravity/settings.json`.

Magpie [coalesces catalog changes and refreshes connected agents](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/sync.go#L51-L108). `connect()` receives shared models and returns individual entries for `customModelsConfig.customModels`. Each merge key retains the literal `magpie-plugin/<id>` namespace, including nested groups and dots. The label prefers Magpie’s renamed label. Only the path segments of `gemini-api://http://127.0.0.1:3426/models/<id>` are URL-encoded. The port is fixed because agent calls receive models independently of host options.

Magpie [expands the merge map](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/plugged.go#L353-L380) into per-key updates. A completely empty response would be [rejected](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/plugged.go#L593-L600), so the agent always returns `magpieAgyBridgeConnected: true` alongside the map. An empty catalog can then retire the last row and remain connected for later additions. Disconnect [restores the original values](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/plugged.go#L318-L345) including the marker. Unrelated settings stay in place. Manual changes to managed keys can be overwritten.

## Environment setup

[Environment automation](./src/ops.mjs) uses `autoConfigureShellHook` on all platforms. Magpie expands the agent’s `~/` path from the user home directory, including `%USERPROFILE%` on Windows. The plugin stores private setup state under `~/.config/magpie-agy-bridge/`.

### Linux and macOS

The plugin owns a marked login block. The first installation saves the existing profile in a timestamped directory with mode `0700` and snapshot mode `0600`. Repeated host loads reuse the backup. A changed shell moves the block between supported profiles. The code refuses to replace symlinks and special files and checks for concurrent edits before renaming staged replacements.

| Login shell | Profile |
| --- | --- |
| zsh | `~/.zlogin` |
| bash | Existing `~/.bash_profile`, otherwise `~/.profile` |
| Unset `SHELL` | Existing `~/.zlogin`, otherwise `~/.profile` |
| Other POSIX shells | `~/.profile` |

The block sources a POSIX script after existing login lines. It acts only if `ANTIGRAVITY_RESOLVING_ENVIRONMENT=1`, the local `enabled` flag exists and `curl` obtains HTTP 200 from `/healthz` within 0.5 seconds. If any check fails, existing environment values remain. On success it sets `CLOUD_CODE_URL` and `GOOGLE_GEMINI_BASE_URL` to `http://127.0.0.1:3426`. It clears `AICODE_ENDPOINT_URL` only for the exact legacy value `http://127.0.0.1:24180`. Separate AICode requests remain outside this bridge.

Saving `autoConfigureShellHook: false` while the plugin is enabled removes the flag and managed block on reload. Manually edited blocks require review. The hook preference never edits Antigravity settings. Host retirement alone leaves the guarded hook installed. An already-running Antigravity process keeps its startup environment until relaunched.

### Windows

Windows programs inherit their launcher’s environment. After binding, the host uses Windows PowerShell to set `CLOUD_CODE_URL` and `GOOGLE_GEMINI_BASE_URL` under `HKCU\Environment` for this user. It clears `AICODE_ENDPOINT_URL` only for the exact legacy endpoint `http://127.0.0.1:24180`. Other applications started by this user can see these changes. The host sends a settings-change notification so Explorer can refresh its environment. Fully quit and reopen Antigravity from Explorer or Start after changes. Existing terminals can still pass stale values to their children.

Before mutation the plugin journals each variable’s original presence, raw value, registry type, expected applied value and the host instance ID. Repeated setup preserves the first baseline. A normal rollback restores the original type and value or removes a previously absent variable. External changes are preserved. Saving the preference as `false` performs this rollback on reload.

Magpie’s [readline close handler](https://github.com/yetone/magpie/blob/v0.1.6571/internal/plugin/host.js#L4921-L4924) can exit synchronously. The Windows runtime prepends its own stdin handlers, guards process exit and signals, and runs synchronous cleanup once before releasing the port. A host that failed to bind leaves the active host’s environment alone. The instance ID prevents an old host from restoring a newer host’s variables.

A force kill or power loss can prevent cleanup. These variables persist without a health check. An offline bridge can then break requests. Restart Magpie and turn off automatic environment configuration while the plugin is enabled, or close Magpie and run the developer CLI’s `rollback` command. The recovery journal survives incomplete restoration. `doctor` reports `windowsEnvApplied` and `windowsEnvStale` without printing the registry values. Automated Windows tests use a simulated registry and injected process runners.

### Developer operations

The [optional developer CLI](./bin/magpie-agy-bridge.mjs) supports explicit setup and rollback under both `magpie-agy-byom` and its original alias `magpie-agy-bridge`. On `start` it looks up Magpie options by the new package name first, then the original name, then the local package root. The private state directory keeps its original name so existing backups remain available. `apply --sync-settings` is a separate one-time mode. It skips settings writes when the native agent marker is present. Rollback uses hashes to preserve edited CLI rows and defers settings cleanup during native ownership. Automatic hook removal preserves pending CLI cleanup and private backups.

## Routing and trust boundaries

The listener accepts matching loopback Host headers and rejects foreign browser origins. It exposes no control API or CORS access. Loopback limits reachability and provides no client authentication. Another local process could consume quota or impersonate a healthy listener. Keep the computer and local ports trusted.

| Request | Behavior |
| --- | --- |
| `GET /` | Return a script-free, uncached status page with endpoints and aggregate counters. |
| `GET /healthz` | Return HTTP 200 with `{ "ok": true }`. This checks listener availability only. |
| `GET /status` | Return host, port, health and catalog statistics. |
| `POST /v1internal:fetchAvailableModels` | Ask Google first and merge Magpie rows into successful catalogs. Preserve official failures. |
| `POST /v1internal:generateContent`, `streamGenerateContent`, `countTokens` | Preserve native or unknown envelopes for Google. Translate mapped models to the Magpie Gemini API. Token counts stay raw. |
| Other `/v1internal:*` and `/v1internal/…` paths | Forward to Google, including session, account and experiment calls. |
| `GET /v1beta/models` and `POST /v1beta/models/<id>:<action>` | Use Magpie’s direct Gemini format. Also accept `/v1/models` and `/models`. Preserve raw JSON and SSE. |

Google defaults to `https://daily-cloudcode-pa.googleapis.com`. The optional CLI also accepts supported Google Cloud Code HTTPS hosts or a loopback official test fixture. Use synthetic data with local fixtures because Google headers are retained. The server rejects self-proxy and shared upstream ports, including loopback aliases, and does not follow upstream redirects.

For Magpie, the bridge builds fresh headers from `content-type`, `accept` and `user-agent`, and carries only `alt=sse` from the query. Authorization, cookies, API keys and Google-specific headers stay out of these requests. Selected prompts, attachments and tool data reach the chosen provider.

## Picker and generation

[Discovery](./src/catalog.mjs) prefers Magpie’s `/v1/models` and falls back to `/v1beta/models`. Concurrent refreshes share a request and the default cache lifetime is 15 seconds. A discovery failure leaves Google’s catalog usable. The merge preserves native rows, quotas, default selection and sorting. Native aliases take priority. An advertised Magpie remaining fraction of `1` is a compatibility value and says nothing about actual provider quota.

For example, a high-effort model can use picker key `magpie/provider/demo-high`, URL `gemini-api://provider/demo@high` and an unused placeholder such as `MODEL_PLACEHOLDER_M334`. The allocator skips occupied slots in M334–399 and M738–1650 and preserves previous assignments when possible. It waits for a native catalog before assigning slots and omits variants that do not fit. The default variant follows the advertised preference, then high, then the first supported level. The suffix distinguishes `xhigh`, `max` and `ultra` even though all three map to picker level 4.

[Protocol translation](./src/protocol.mjs) sends the inner Cloud Code request to a route such as `/v1beta/models/provider/demo:high:generateContent`. It preserves tools, thought signatures and explicit reasoning settings. JSON responses are wrapped once under `response`. Each complete SSE event is wrapped and flushed as it arrives. The parser handles split UTF-8, multiline data and either line ending, and omits `[DONE]`. Google-shaped errors stay at the top level. The bridge never executes tools.

[Automated tests](./test/) exercise loopback routing, model identity, host retirement and disposable home directories. The [smoke script](./scripts/live-smoke.mjs) uses a mock Google service and a live Magpie gateway. A signed-in desktop session is still required to confirm picker compatibility for a new Antigravity release.
