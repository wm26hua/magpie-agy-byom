# magpie-agy-byom

Choose models from your local Magpie gateway in Google Antigravity alongside native Gemini models. Keep your Google sign-in and quota information. The plugin appears as **Antigravity Bridge** and runs inside Magpie’s Bun host on `127.0.0.1:3426`.

## Magpie GUI One-Click Install

**Plugins → Discover → Have one in mind? → Install → `wm26hua/magpie-agy-byom`**

Leave the Discover search box empty. Under **Have one in mind?**, click **Install**, paste `wm26hua/magpie-agy-byom` and confirm.

If you prefer the CLI, run this command once.

```sh
magpie plugin add wm26hua/magpie-agy-byom
```

### Enable and connect

Fully quit Antigravity. You’ll need Magpie v0.1.6571 with Bun available, a running local gateway and at least one chat model shared with agents. **Linux and macOS** need `curl` and a writable login profile. **Windows** uses Windows PowerShell and sets environment variables for the current user. See [what changes on your computer](#what-changes-on-your-computer).

1. In **Settings → Plugins**, turn on **Antigravity Bridge**. Magpie starts the listener and configures the environment automatically. Check the [read-only status page](http://127.0.0.1:3426/) on the same computer.
2. In **Agents → Antigravity Bridge**, choose **Magpie** and connect. The agent named **Antigravity** is a separate built-in integration.
3. Reopen Antigravity, start a new chat and select a model.

## Daily use

Start Magpie before Antigravity and keep it running during chats. No bridge scripts, npm installation or terminal commands are needed after setup. Change model visibility and names in Magpie. Magpie updates connected agent entries automatically. If a model is missing, check sharing for **Antigravity Bridge** and reopen the picker. A newly started bridge can show zero cached models until the first discovery request.

Native Google requests continue to Google. Requests for Magpie models go to the local Magpie gateway and its chosen provider, including the prompts, attachments and tools you send. The bridge strips Google credentials from those requests. Use trusted local software and keep the listener private. Other local processes can send requests and consume quota.

## Settings

In **Settings → Plugins → Antigravity Bridge**, save changes and let Magpie reload the plugin. If the previous values are still active, restart Magpie. Fully quit and reopen Antigravity after environment changes. The panel includes **Copy read-only status URL**.

| Setting | Default | Allowed values |
| --- | --- | --- |
| Magpie gateway port | `3425` | `1024`–`65535`, excluding the bridge port `3426` |
| Request timeout | `120000` ms | `5000`–`600000` ms, including streams |
| Model catalog cache | `15000` ms | `1000`–`300000` ms |
| Auto-configure Antigravity environment | On | Uncheck and save to remove the login hook or restore managed Windows variables on reload |

### What changes on your computer

- **Linux and macOS** use a marked block in `~/.zlogin` for zsh, an existing `~/.bash_profile` for bash, or `~/.profile` otherwise. It sets endpoints only while Antigravity resolves its environment and the local bridge answers a health check within half a second.
- **Windows** sets `CLOUD_CODE_URL` and `GOOGLE_GEMINI_BASE_URL` under `HKCU\Environment`. These settings affect newly started programs for your user account. The plugin records prior values before applying changes and restores values it still owns on normal shutdown. Launch Antigravity from the Start menu or Explorer after enabling or disabling. Existing terminals can retain the previous environment.

See [environment setup and recovery](./DESIGN.md#environment-setup) for details.

## Disable or uninstall

- **To disable the plugin temporarily**, turn it off. Magpie disconnects the agent, restores its managed settings and retires the host. On Windows the plugin restores managed variables before closing the listener. The Linux/macOS hook stays on disk and leaves the environment alone while the bridge is offline. Fully quit and reopen Antigravity. Reconnect the agent after re-enabling the plugin.
- **To uninstall**, clear **Auto-configure Antigravity environment** and save while the plugin is still on. Let Magpie reload the plugin, or restart Magpie with it enabled. Then disconnect **Antigravity Bridge** in Agents, remove the plugin in Settings and relaunch Antigravity. Keep any private profile backups under `~/.config/magpie-agy-bridge/backups/` secure.

**After a Windows crash**, user variables can still point at an offline bridge. Restart Magpie with the plugin enabled, then clear the environment checkbox and save to restore the previous values. Alternatively, with Magpie closed and Node.js 22+ installed, run `node ./bin/magpie-agy-bridge.mjs rollback` from the checkout. Fully quit and reopen Antigravity afterwards.

## Development

To install a local checkout of [wm26hua/magpie-agy-byom](https://github.com/wm26hua/magpie-agy-byom), run `magpie plugin add ./magpie-agy-byom` from its parent directory and keep the checkout in place.

The optional developer tools require Node.js 22+. Run them from the repository root. The package has no npm dependencies.

```sh
npm test
npm run smoke -- --skip-live-gen
```

The tests use temporary homes and local fixtures. The smoke check uses a mock Google service and your live Magpie catalog. **`npm run smoke` without `--skip-live-gen` sends real generation requests and may consume quota.**

For a standalone development listener, stop the plugin first and run `npm start`. Run `node ./bin/magpie-agy-bridge.mjs help` for diagnostics and optional manual setup. See the [design notes](./DESIGN.md) for protocol details, failure modes and compatibility limits.

## Acknowledgments / 致谢与参考项目

- **[minhdevtry/agy-byom](https://github.com/minhdevtry/agy-byom)** provided the core inspiration and protocol reference for merging `v1internal` catalogs, allocating `MODEL_PLACEHOLDER_M*` slots, routing both Cloud Code and `gemini-api://` requests, and setting `CLOUD_CODE_URL` across platforms.
- **[yetone/magpie](https://github.com/yetone/magpie)** provides the local AI gateway and native plugin runtime, including `agent`, `panels` and the Bun `main` host.
- **[google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)** documents the Cloud Code `v1internal` request, response and server-sent event (SSE) formats in its client implementation.
- **[NoeFabris/opencode-antigravity-auth](https://github.com/NoeFabris/opencode-antigravity-auth)** served as a reference for the `fetchAvailableModels` contract.

## License

[MIT](./LICENSE) © 2027 wm26hua.
