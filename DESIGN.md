# magpie-agy-byom 设计说明

内部架构与契约参考。依据 Magpie v0.1.6571 的插件接口和 Antigravity 2.43.1 的 Cloud Code 请求格式，内部接口可能随版本变化。

## 数据流

```mermaid
flowchart LR
    S["Magpie 智能体"] -->|"勾选的模型"| C["~/.config/magpie-agy-byom/agent-state.json"]
    C --> B["Bun 宿主中的本机服务 127.0.0.1:3426"]
    B -->|"enableEnv 写入 CLOUD_CODE_URL"| A["Antigravity / agy"]
    A -->|"Cloud Code 请求"| B
    B -->|"账号、原生目录与请求"| T["Go 转发器子进程"]
    T --> G["Google Cloud Code"]
    B -->|"共享模型请求"| M["本机 Magpie 网关（默认 3425）"]
```

## 模块

| 文件 | 职责 |
| --- | --- |
| `package.json` | Magpie 清单：`main`、`agent`、`name`、`summary`、`files`、`scripts` |
| `plugin/host.js` | 唯一导出：默认函数调用 `startHostRuntime()` 后返回 `{}`，忽略 Magpie 传入的参数 |
| `plugin/agent.js` | 裸 VM 执行（不用 Node API、`import`、`URL`）：导出 `agent` 与 `connect()` |
| `src/host-runtime.mjs` | 按进程去重启动、绑定后启用环境、`EADDRINUSE` 重试、退出监听 |
| `src/server.mjs` | 本机 HTTP 服务：`/healthz`、`/v1internal*` 路由、模型列表合并、生成与 SSE 转换 |
| `src/protocol.mjs` | 头过滤、请求解包与响应封装、SSE 转 `v1internal`、工具 schema 规范化 |
| `src/catalog.mjs` | 授权模型读取、确定性占位槽位、选择器条目、路由解析 |
| `src/signatures.mjs` | 纯内存 `thoughtSignature` 占位与恢复 |
| `src/ops.mjs` | `enableEnv`/`disableEnv`：POSIX 托管块与 `env.sh`，Windows 用户变量 |
| `src/config.mjs` | 默认值、环境变量解析、回环校验、状态路径 |
| `src/google-transport.mjs` | 下载并校验 Go 转发器，管理 NDJSON 子进程 |
| `native-src/main.go` | Go 转发器：只用标准库，经 stdin/stdout 多路复用请求 |
| `scripts/build-transport.mjs` | 本地编译转发器到 `~/.config/magpie-agy-byom/bin/` 或 `--out` |

## 宿主契约

- 插件零配置：清单只声明 `main`、`agent`、`name`、`summary`，运行期不读取任何插件配置。
- `plugin/host.js` 只导出默认函数；同一 `proc` 重复启动返回同一 Promise（`WeakMap` 按进程保存）。
- 端口绑定成功后才调用 `ops.enableEnv`；失败只输出固定警告，服务继续运行。
- 重载：遇到 `EADDRINUSE` 时从 25ms 起翻倍、上限 500ms 重试，最长 5 秒。绑定成功后才读取智能体状态并启动转发器。
- 退出信号：`stdin` 的 `end`/`close`、`SIGINT`、`SIGTERM`，先移除监听再 `stop()`。
- Windows 宿主在 `stop()` 关闭桥接后调用 `disableEnv`，清除自己写入的 `CLOUD_CODE_URL`。POSIX 停服保留 `enabled` 标记与托管块，`env.sh` 按 `/healthz` 结果决定是否导出变量。
- `plugin/agent.js` 只用 ECMAScript 内置对象；`connect({ gateway, models })` 返回 `enabled: true`、可选回环 `gatewayUrl`、清洗后的模型元数据。空列表也保留 `enabled: true`，保持 Magpie 的同步和断开恢复。

## 授权模型与槽位

`src/catalog.mjs` 每次解析时重新读取 `agent-state.json`：缺失、禁用或损坏时开放零个 Magpie 模型；`enabled: true` 时只开放通过校验的 `models`。

- 元数据兼容 `label`/`magpie_label`/`display_name`、`context`/`context_window`/`context_length`/`max_input_tokens`/`inputTokenLimit`、`output`/`max_output_tokens`/`outputTokenLimit`、`images`/`pdf`/`video`/`supports_*`、`efforts`/`reasoning_levels`/`supported_reasoning_levels` 及默认级别；缺失时上下文和输出默认 200,000 / 32,768。
- 每个模型按 `defaultEffort` 优先列出变体，选择器键为 `magpie/<id>` 或 `magpie/<id>-<effort>`，展示名加 `(High)` 等后缀；原生目录带 `groupedModels` 时补 `supportedThinkingLevels`。
- 占位槽位按顺序确定性分配：`MODEL_PLACEHOLDER_M334`–`M399`、`M738`–`M1650`，跳过原生模型、原始 ID 和已分配槽位占用的标识。不落盘。
- 解析顺序：命中原生标识返回 `null` 走 Google；否则先查占位符和完整键，再查去掉 `models/` 前缀的别名，最后查基础 ID 与 `<id>@effort`/`<id>:effort`，字面 ID 优先。
- `ownsIdentifier`：`URI://`、`magpie/`、`modelPrefix` 或已绑定别名归本插件；命中但没有授权时本机返回 `400 INVALID_ARGUMENT`，请求不发往 Google。
- 选择器条目固定 `apiProvider: API_PROVIDER_OPENAI_RESPONSES_VERTEX`、`modelProvider: MODEL_PROVIDER_GOOGLE`、`quotaInfo.remainingFraction: 1`，并按模型能力填 `supportsImages`/`supportsPdf`/`supportsVideo` 和 `supportedMimeTypes`。

## 请求路由

`src/server.mjs` 只监听回环地址（默认 `127.0.0.1:3426`），不提供控制接口。

| 入口 | 行为 |
| --- | --- |
| `GET /healthz` | 返回 `{"ok":true,"service":"magpie-agy-byom"}` |
| `POST /v1internal:fetchAvailableModels` | 先经 Go 转发器取 Google 原生目录，支持 identity/gzip/deflate；成功且新增 `models` 时合并返回，否则按原始字节透传 |
| `POST /v1internal:generateContent`、`streamGenerateContent`、`countTokens` | 解析 `model`，命中 Magpie 路由则改写后发往网关，否则走 Google |
| 其他 `/v1internal*` | 经 Go 转发器发往 Google，保留原始编码和验证头 |
| 其他路径 | 返回 `404 NOT_FOUND` |

- 发往 Magpie 的请求只带 `content-type`、`accept` 和 `user-agent: antigravity/magpie-agy-byom`，丢弃查询串，流式固定加 `?alt=sse`；路径为 `/v1beta/models/<id>[:effort]:<action>`，`effort` 来自 `thinkingConfig`（预算为 0 或空时不指定）或路由默认值。
- 发往 Google 前把 `model` 校验为当前授权路由，网关地址取智能体提供的回环地址，否则用配置默认值；不跟随上游重定向。
- 协议转换（`src/protocol.mjs`）：解包顶层、`request` 和 `generateContentRequest`，只保留 `contents`、`systemInstruction`、`tools`、`toolConfig`、`safetySettings`、`generationConfig`、`cachedContent`；把 `model` 消息里连续的 `functionResponse` 拆到 `user` 消息；工具 schema 的长度和条目计数字符串转数字；启用推理时只在未设置时补 `includeThoughts: true`，保留显式 `false`。
- 响应：非流式包成 `{ response }`，错误保留顶层 `error`；流式逐条转成 `data: {...}\n\n`，上游成功但未返回 `text/event-stream` 时改回 `502`；`countTokens` 和错误直接透传。
- 取消与超时：客户端断开即中止对应上游请求；`requestTimeout` 和 `timeout` 设为 0，生成请求不设服务端时限。异常统一返回经过净化的 `502`。
- 每次请求重新读取 `agent-state.json`，核对路由仍在且网关地址一致，否则返回 `400`。

## 签名缓存

`src/signatures.mjs` 始终启用，纯内存保存。响应中 `functionCall` 的 `thoughtSignature` 替换为 `magpie_thought_sig_standin`（识别原始串和两种 base64 形式），下一轮请求时还原。

- 键为 `sessionId`、基础模型 ID、工具名、`args`（键排序）的 SHA-256；调用带 `id` 时另存含 `id` 的键，还原取后者。
- FIFO 淘汰，上限 2,000 条。缺少会话、更换模型或重启宿主时找不到键，直接删除占位符，不借用其他调用的签名。

## Go 转发器

`src/google-transport.mjs` 与 `native-src/main.go`，用 Go 1.27 编译，匹配原生 Antigravity 的 TLS 指纹（只用标准库，无第三方依赖）。

- 二进制定位：`MAGPIE_AGY_BYOM_GO_HELPER` → `~/.config/magpie-agy-byom/bin/google-transport-v<version>-<os>-<arch>[.exe]`，支持 linux、darwin、windows 的 amd64、arm64。缺失时从 GitHub Release 下载 `checksums.txt` 和压缩包，核对 SHA-256 与唯一文件名后原子替换。`MAGPIE_AGY_BYOM_NO_DOWNLOAD=1` 禁止下载。
- 协议：stdin/stdout NDJSON。首帧 `{type:"init", upstream}` 收到 `{type:"ready"}`；请求为 `{type:"req", id, method, path, headers, body(base64)}`；响应先回 `res`（状态与响应头），再发 `data`（每块不超过 32 KiB 的 base64，四块窗口流控，`ack` 补额度），以 `end` 结束，出错发 `err`，取消发 `cancel`。请求体上限 64 MiB。
- HTTP 行为：系统信任根、TLS ≥1.2、ALPN 只用 `http/1.1`，不跟随重定向，不自动加压缩头，不重放请求体；支持 `HTTPS_PROXY` 和 `NO_PROXY`。
- 生命周期：下载与启动不阻塞端口监听；下载中、缺失或启动失败时，Google 请求返回净化后的 `502`；进程崩溃不重放，60 秒内累计三次失败后进入 `crash-limit`；关闭时发送 `shutdown` 再回收子进程。
- 目标白名单：`officialUrl` 只允许 `*.cloudcode-pa.googleapis.com` 的 HTTPS 443 或回环地址。
- 响应头：合并模型、封装响应或改写 SSE 时移除 `etag`/`content-md5`/`content-digest`，透传 Google 响应时保留；两个方向都剥离 `x-bridge-*` 和逐跳头。

## 环境配置

`src/ops.mjs` 只管理 `CLOUD_CODE_URL`。

- POSIX `enableEnv`：向登录配置和交互式配置（路径不同时）插入托管块，写入 `~/.config/magpie-agy-byom/env.sh` 和 `enabled` 标记。zsh 用 `~/.zlogin` 与 `~/.zshrc`；bash 依次找 `.bash_profile`、`.bash_login`，都没有时用 `.profile`，交互式用 `~/.bashrc`；未设 `SHELL` 时已有 `.zlogin` 走 zsh，否则用 `.profile`。`env.sh` 要求 `enabled` 存在，且 `curl` 在 0.5 秒内从 `/healthz` 收到带 `"ok":true` 与 `"service":"magpie-agy-byom"` 的 HTTP 200，才导出 `CLOUD_CODE_URL`。`disableEnv` 先删 `enabled`，再移除两处托管块。
- Windows `enableEnv`：用 PowerShell 执行 `[Environment]::SetEnvironmentVariable('CLOUD_CODE_URL', url, 'User')`，子进程只继承必要系统环境；`disableEnv` 写入 `$null`。

## 环境变量

| 变量 | 作用 |
| --- | --- |
| `CLOUD_CODE_URL` | Antigravity 的启动变量，指向本机服务；POSIX 由 `env.sh` 按需导出，Windows 写入当前用户变量 |
| `MAGPIE_AGY_BYOM_GO_HELPER` | 指定已有转发器路径 |
| `MAGPIE_AGY_BYOM_NO_DOWNLOAD` | 为 `1` 时禁止自动下载 |
| `SHELL` | POSIX 下选择登录配置和交互式配置 |
| `MAGPIE_AGY_BYOM_HOST` / `MAGPIE_AGY_BYOM_PORT` / `MAGPIE_URL` / `OFFICIAL_CLOUD_CODE_URL` | `loadConfig` 接受的覆盖项，仅作用于直接调用和测试；插件宿主固定使用默认的 `127.0.0.1:3426`、`http://127.0.0.1:3425` 与官方 Cloud Code 地址，只透传 `MAGPIE_AGY_BYOM_GO_HELPER` 和 `MAGPIE_AGY_BYOM_NO_DOWNLOAD` |

## 验证

`npm test` 运行 Node 端测试（host、server、transport），Go 侧运行 `cd native-src && go test -race ./...`。CI（`.github/workflows/ci.yml`）在 Linux、macOS、Windows 上用 Node 22 运行测试，在 Linux 上用 Bun，并用 Go 1.27.4 执行 `go vet`、`go test -race` 和 Windows ARM64 交叉编译。发布流程（`.github/workflows/release.yml`）构建六个平台目标并生成 SHA-256 清单；推送与 `package.json` 版本一致的 `v*` 标签才发布 Release。
