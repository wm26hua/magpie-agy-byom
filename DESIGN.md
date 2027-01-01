# magpie-agy-byom 设计说明

[magpie-agy-byom](https://github.com/wm26hua/magpie-agy-byom) 通过 Magpie 插件将本机网关提供的模型接入 Google Antigravity。本文依据 Magpie v0.1.6571 的插件接口和 Antigravity 2.43.1 的 Cloud Code 请求格式编写。内部接口可能随版本变化。

在 Magpie 的 **Plugins → Discover** 中留空搜索框，选择 **Have one in mind? → Install**，填入 `wm26hua/magpie-agy-byom`。启用和卸载步骤见[使用指南](./README.md)。

## 整体架构

插件采用原生模型列表集成（Pure Native）。Magpie 的智能体负责同步可用模型，宿主内的 HTTP 服务在 Cloud Code 响应中合并模型。Antigravity 应用和 `agy` 通过同一个 `CLOUD_CODE_URL` 访问本机服务，保留 Google 登录、原生模型与配额。子智能体和 `/swarm` 仍由 Antigravity 调度。宿主使用原生 ES 模块，无第三方 npm 依赖。Google 方向可选用一个只依赖 Go 标准库的子进程。

```mermaid
flowchart LR
    S["Magpie 智能体"] -->|"同步勾选的模型"| C["私有 agent-state.json"]
    C -->|"授权模型和网关地址"| B["Bun 宿主中的本机服务 127.0.0.1:3426"]
    P["插件设置"] -->|"启动和重载"| B
    P -->|"按 shellMode 配置 CLOUD_CODE_URL"| A["Antigravity 应用或 agy"]
    A -->|"Cloud Code 请求"| B
    B -->|"账号、原生模型及目录"| T["Go 转发器或 JavaScript fetch"]
    T --> G["Google Cloud Code"]
    B -->|"JavaScript fetch"| M["本机 Magpie 网关，默认端口 3425"]
```

## Magpie 插件与宿主生命周期

[插件清单](./package.json)声明主模块、智能体、设置面板和六项选项。[主模块](./plugin/host.js)只导出一个默认函数，按 [Magpie 的宿主约定](https://github.com/yetone/magpie/blob/v0.1.6571/internal/plugin/host.js#L1861-L1875)启动后返回空钩子对象。[宿主运行时](./src/host-runtime.mjs)按进程复用启动 Promise，成功绑定端口后再同步启动环境。配置环境失败时只输出固定警告，服务继续运行。

[设置面板](./plugin/ui/settings.html)通过 [Magpie 页面接口](./plugin/ui/settings.js)保存网关端口、响应与流空闲超时、目录缓存时间、`shellMode`、`googleTransport` 及 `thoughtSignatureStore`，也可复制状态页地址。面板以中文为默认语言，支持英文，遵守[宿主沙箱限制](https://github.com/yetone/magpie/blob/v0.1.6571/internal/gui/pluginpage.go#L247-L273)。[选项解析器](./src/config.mjs)在合并默认值前解析旧配置。显式模式优先，旧版 `autoConfigureShellHook: false` 对应 `off`。插件选项无法改变监听地址、状态目录或接收 Google 凭据的服务器。

- **重载**　[Magpie 可能等待旧宿主完成调用](https://github.com/yetone/magpie/blob/v0.1.6571/internal/plugin/host.go#L1012-L1080)。新宿主遇到 `EADDRINUSE` 后立即交还控制权，后台重试从 25 毫秒起逐次翻倍，上限 1 秒，覆盖约 10 分钟的交接期。新宿主在端口绑定成功后才读取槽位和签名。旧宿主释放端口前停止写入两类缓存，避免迟到的响应覆盖新记录。
- **退出**　标准输入结束、关闭或收到 `SIGINT`、`SIGTERM` 时取消重试。绑定成功的 Windows 宿主先同步恢复自己管理的环境，再释放端口。`stop()` 停止接收新连接，等待已有请求结束，超过 `drainTimeoutMs` 后强制关闭剩余连接。默认 15 秒，可通过 `MAGPIE_AGY_BYOM_DRAIN_TIMEOUT_MS` 设置为 500 至 60,000 毫秒。请求处理结束或达到时限后，再关闭 Go 子进程并等待它退出。外部强制结束进程会中断等待。

## 智能体连接与模型授权

[插件智能体](./plugin/agent.js)由 Magpie 内嵌的 JavaScript 引擎执行，使用独立的 `~/.config/magpie-agy-byom/agent-state.json`。`connect({ gateway, models })` 只返回连接标记、可选网关地址及勾选模型的元数据。即使列表为空，也会保留 `enabled: true`，以便 Magpie [继续同步](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/sync.go#L51-L108)和[断开时恢复原有状态](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/plugged.go#L318-L345)。不读写 Antigravity 的 `settings.json`，无需注册自定义模型地址。

```json
{
  "enabled": true,
  "gatewayUrl": "http://127.0.0.1:3425",
  "models": [
    { "id": "provider/demo", "name": "Demo", "context": 16384, "output": 65536, "images": true, "efforts": ["low", "high"] }
  ]
}
```

[模型目录](./src/catalog.mjs)按文件时间、大小和标识检查状态变更，智能体授权不受网关缓存有效期限制。选择器、Cloud Code 三种模型操作和 Gemini 直连路由共用这份目录。

| 状态 | 模型来源 |
| --- | --- |
| 已连接 | 只允许 `models` 中通过校验的模型，空数组表示零个 |
| 已禁用、格式无效或不可读 | 零个 Magpie 模型，保留原生 Google 路由 |
| 文件缺失，插件宿主 | 零个 Magpie 模型，等待连接。宿主固定使用 `allowGatewayFallback: false` |
| 文件缺失，独立运行 | 查询网关 `/v1/models`，失败再尝试 `/v1beta/models`。并发刷新复用请求，默认缓存 15 秒 |

智能体的 `gatewayUrl` 仅接受 `http://127.0.0.1`、`http://localhost` 或 `http://[::1]` 及可选端口，未指定时使用配置中的网关。[本机服务](./src/server.mjs)在发送前再次检查路由和实际端口，拒绝本机监听端口及回环 Cloud Code 端口，包含不同主机名表示的同一端口。不会跟随上游重定向。

## 请求路由与安全边界

服务要求唯一的 `Host` 与实际监听地址、`127.0.0.1` 或 `localhost` 及端口精确匹配。提供 `Origin` 时必须唯一，且等于 `http://<Host>`。POST 同时检查 `Sec-Fetch-Site` 和 `Sec-Fetch-Mode`，拒绝跨站浏览器请求，兼容 Node 的 `fetch` 单独发送的 `Sec-Fetch-Mode: cors`。本机服务不提供控制接口，也不验证本机程序的身份。

| 入口 | 行为 |
| --- | --- |
| `GET /` | 无脚本、禁用缓存的中文只读页，显示本机地址、智能体连接状态、环境模式、Google 请求转发方式与计数 |
| `GET /healthz` | HTTP 200 和 `{"ok":true,"service":"magpie-agy-byom"}`，检查服务身份，不探测上游 |
| `GET /status` | 返回 `ok`、`host`、`port`、`listening`、`shellMode`、`agentState`、`googleTransport`、`slotsCount`、`signaturesCount`、`catalog` |
| `POST /v1internal:fetchAvailableModels` | 先请求 Google 原生目录，成功后追加授权模型。Google 错误直接返回，网关列表不可用时保留原生目录 |
| `POST /v1internal:generateContent`、`streamGenerateContent`、`countTokens` | 按模型分流。Google 收到原始请求体，Magpie 收到解包后的 Gemini 请求。计数结果直接返回 |
| 其他 `/v1internal:*` 和 `/v1internal/…` | 转发到 Google，包括账号和实验配置请求 |
| `GET /models`、`/v1beta/models`、`/v1/models` | 根据授权目录生成列表，前两者返回 Gemini `models`，`/v1/models` 返回 `data`。无授权模型时返回空列表 |
| 上述路径下的 `POST /<id>:<action>` | 授权后转发给网关，保留原始 Gemini 请求和响应格式，未知或未授权模型在本机返回 400 |

Google 方向默认使用 `https://daily-cloudcode-pa.googleapis.com`，保留 Google 认证信息和独立的 `Set-Cookie` 响应头。开发者测试可指定回环服务，需使用虚构凭据。两个方向都移除请求与响应的 `x-bridge-*` 和逐跳头。转发到 Magpie 只复制 `content-type`、`accept`，查询参数只保留 `alt=sse`。Google 令牌、Cookie、API 密钥和会话头不会转发给网关。

按 [Magpie 的用量匹配规则](https://github.com/yetone/magpie/blob/v0.1.6571/internal/usage/request_page.go#L2532-L2687)，模型调用使用 `User-Agent: antigravity/magpie-agy-byom`，不添加 `x-magpie-session`。本机插件不执行工具，也不改写用量记录。

## Google 上游转发

[转发模块](./src/google-transport.mjs)在服务绑定成功后初始化，启动过程不等待下载。`googleTransport: auto` 优先使用本机 Go 程序，缺失、下载中或不可用时使用 JavaScript `fetch()`。`fetch` 模式禁用下载和子进程。Magpie 路由始终使用 JavaScript。`/status` 中的 `googleTransport` 提供 `configuredMode`、`activeTransport`（`go`、`fetch` 或 `fetch-fallback`）、`platformTarget`、`binaryReady`、`downloading`、`fallbackReason`，不显示本机文件路径。

**转发与取消**　[Go 程序](./native-src/main.go)的实现源码小于 10 KB，仅用标准库，不监听端口。子进程通过标准输入输出交换逐行 JSON，按请求 ID 并发传输。请求体最多 64 MiB，响应按不超过 32 KiB 的块传输，每个请求初始允许四块，消费后再补充额度。断开连接会取消对应请求。进程异常退出后不会重放已发送的请求。60 秒内连续三次异常后，本实例保持 `fetch()` 回退。

**HTTP 语义**　Go 使用系统信任根，最低 TLS 1.2，ALPN 仅声明 `http/1.1`，支持 `HTTPS_PROXY` 和 `NO_PROXY`。不自动添加压缩协商头或跟随重定向。原生响应保留压缩字节和 `Content-Encoding`。只在合并模型列表时解码 gzip 或 deflate 并移除旧的编码与长度。Google 错误、无法解码或没有新增模型的列表沿用原响应。`fetch()` 通常已解压响应，服务不会再次解压。

**下载与构建**　优先查找 `MAGPIE_AGY_BYOM_GO_HELPER` 指定的可信本机程序，再查找 `~/.config/magpie-agy-byom/bin/` 中对应版本的文件。缺少程序时，默认从本项目 GitHub Release 读取 `checksums.txt` 和当前平台的单个压缩包，核对 SHA-256 和唯一文件名后原子安装。校验值来自同一 Release，用于检查完整性，信任仍取决于发布来源。`MAGPIE_AGY_BYOM_NO_DOWNLOAD=1` 可禁用下载并继续使用已有程序。仓库不提交编译产物，用 Node.js 22+、Go 1.27+ 运行 `npm run build:transport` 可[自行构建](./scripts/build-transport.mjs)。

插件属于第三方集成，转发 Google 凭据及访问内部接口可能受服务条款和组织政策限制。切换传输方式无法保证账号安全或持续兼容。

## 模型列表合并与槽位分配

目录保留原生模型、配额、默认选择及排序。新增条目追加到推荐组或第一个排序的首组，`quotaInfo.remainingFraction` 固定为 `1`，只供界面兼容。显式上下文小于 16,000 的模型会被过滤。缺省上下文和输出分别为 200,000 和 32,768 个 token。`maxOutputTokens` 限制在 1,024 到上下文一半之间，上例会显示 8,192。

| 用途 | `provider/demo` 的 `high` 变体示例 |
| --- | --- |
| 选择器键 | `magpie/provider/demo-high` |
| 接口类型 | `API_PROVIDER_OPENAI_RESPONSES_VERTEX`（不设置 `modelUrl`，请求留在 `CLOUD_CODE_URL` 的 `/v1internal:*` 通道，且避免 `GOOGLE_GEMINI` 的 256K 压缩上限） |
| 持久槽位 | `MODEL_PLACEHOLDER_M334`，具体编号取决于绑定和原生占用 |
| 网关路径 | `/v1beta/models/provider/demo:high:generateContent` |

- 默认推理级别优先采用声明且受支持的值，其次为 `high`，最后取首个支持的级别。`xhigh`、`max` 和 `ultra` 均显示为级别 4，路由仍按后缀区分。短名称与原生模型冲突时，选择器和直连列表改用唯一选择器键。网关声明的 `:high`、`@high` 等字面 ID 优先于推理级别别名。
- 读取原生目录后才分配新槽位。按模型 ID 和推理级别的哈希探测 M334–M399、M738–M1650，避开 Google 的标识。`slots.json` 持久记录绑定、最后出现时间和停用标记。槽位耗尽时只回收最久未使用的非活跃项，没有可回收项时不再添加变体。
- 已知的 Google 原生标识优先。其他 `magpie/`、`gemini-api://` 和曾分配的槽位在缓存过期时重新检查。模型移除、无权访问或目录不可用时返回本机 `400 INVALID_ARGUMENT`，重启后仍能识别保留的旧槽位。未分配的占位符或无法匹配的普通短名称仍走 Google。

## 生成、流式响应与签名

[协议模块](./src/protocol.mjs)支持顶层、`request` 和嵌套的 `generateContentRequest`。Cloud Code 到 Gemini 只保留 `contents`、`systemInstruction`、`tools`、`toolConfig`、`safetySettings`、`generationConfig`、`cachedContent`。工具声明中长度、条目和属性数的非负整数字符串会转成数字，示例和默认值保持原样。`model` 消息中连续的 `functionResponse` 按原顺序拆到 `user` 消息。显式推理级别和预算（包括零）优先于路由默认值。

- 普通生成把 Gemini JSON 放入 `response`。流式生成按完整 SSE 事件即时封装，支持跨分片 UTF-8、多行 `data:` 及 CRLF，忽略 `[DONE]`。错误保留顶层 `error`。
- `requestTimeoutMs` 限制等待响应头和后续每个数据块的时间，默认 120 秒。原生流、直连 Gemini 流和转换后的 SSE 都在收到数据时重置计时。响应开始前超时返回 504，已开始的流超时则中止传输。管道处理背压，客户端断开时取消上游读取。
- `thoughtSignatureStore` 默认开启。[签名缓存](./src/signatures.mjs)将 Cloud Code 生成响应中 `functionCall` 的真实 `thoughtSignature` 换成占位符，文本部分的签名原样保留。匹配键是会话 ID、基础模型、工具名、规范化参数及可选调用 ID 的 SHA-256 摘要。相同模型的不同推理级别可共用签名。缺少会话、更换模型、冲突或过期时移除占位符，禁止借用其他调用的签名。
- `signatures.json` 最多保留 5,000 条匹配记录，有效期 30 天。一个带 ID 的调用可以产生两个键，便于客户端省略 ID 时查找。关闭功能后停止读写缓存，原文件保留。签名和槽位缓存使用 `0600` 临时文件和原子替换，拒绝符号链接与特殊文件。无法持久化时继续使用内存。

## 环境配置与恢复

[环境管理模块](./src/ops.mjs)将配置、恢复记录和备份保存在 `~/.config/magpie-agy-byom/`，仅设置 `CLOUD_CODE_URL`。旧版 `GOOGLE_GEMINI_BASE_URL` 和占位 `GEMINI_API_KEY` 不再注入。独立的 AICode 请求不经过本机服务。插件只清理恰好等于 `http://127.0.0.1:24180` 的旧 `AICODE_ENDPOINT_URL`，不会修改其他工具的脚本或备份。

### Linux 与 macOS

| 模式 | 生效范围 |
| --- | --- |
| `app` | 登录配置加载 `env.sh`，仅当 `ANTIGRAVITY_RESOLVING_ENVIRONMENT=1` 时生效 |
| `all` | 取消上述限制，同时管理 zsh 的 `~/.zshrc` 或 bash 的 `~/.bashrc`，让新终端中的 `agy` 继承变量 |
| `off` | 先移除 `enabled` 标记，再移除托管代码块并保留备份 |

zsh 登录时读取 `~/.zlogin`。bash 按 `~/.bash_profile`、`~/.bash_login`、`~/.profile` 的顺序选择已有文件，前两者均不存在时使用 `~/.profile`。未设置 `SHELL` 时优先使用已有的 `~/.zlogin`，其他情况使用 `~/.profile`。两种启用模式都要求私有目录存在 `enabled` 标记，且 `curl` 在 0.5 秒内从 `/healthz` 收到 HTTP 200 和本服务名称。条件不满足时保留原有环境，正常退出宿主也保留代码块。

首次修改前备份原文件，检查符号链接、特殊文件和并发修改。切换 Shell 或从 `all` 切回 `app` 会移除多余代码块。撤销时保留用户后续修改。旧版脚本随重新配置更新，已启动的进程请重启以刷新环境。

### Windows

`app` 和 `all` 均通过 PowerShell 修改 `HKCU\Environment` 中的当前用户变量，后续启动的其他程序也可能继承。子进程仅接收必要系统环境和操作请求。`state.json` 保存宿主实例、变量的原始值、注册表类型和预期写入值。`off`、回滚和正常退出时只恢复仍由本插件管理的值。升级时通过同一机制恢复旧版 Gemini 变量，外部修改保留。

[Magpie 的 readline 关闭处理程序](https://github.com/yetone/magpie/blob/v0.1.6571/internal/plugin/host.js#L4921-L4924)可能同步退出进程。宿主优先监听标准输入并处理进程退出事件，先取消进行中的设置，再同步恢复本实例对应的变量。强制结束或断电后可重新启用插件并选择 `off`，也可先关闭 Magpie 再运行 `rollback`。恢复后请从开始菜单或资源管理器重启应用。

## 开发者命令行

运行 `node ./bin/magpie-agy-byom.mjs help` 查看[命令行工具](./bin/magpie-agy-byom.mjs)用法，所有命令支持 `--json`。

| 命令 | 行为 |
| --- | --- |
| `start` | 启动独立服务，按包名或本地包目录查找 Magpie 插件选项。`--google-transport auto` 或 `fetch` 优先于 `MAGPIE_AGY_BYOM_GOOGLE_TRANSPORT` 和插件选项 |
| `status` | 从运行中的服务读取连接状态、环境模式、实际转发方式、缓存模型数、路由数、槽位及签名计数 |
| `doctor` | 只读检查 Node、网关、本机服务、本地 Go 程序、登录脚本或 Windows 恢复记录，读取磁盘上的 `shellMode`、`agentState`、`slotsCount`、`signaturesCount` |
| `apply --shell-mode app` | 检查本机服务后配置启动环境。可选 `all` 或 `off`，关闭时无需服务在线 |
| `rollback` | 撤销托管环境。`--restore-backup` 只在文件未被改动且备份通过校验时恢复原始快照 |

`doctor` 按 `--magpie-url`、`MAGPIE_URL`、已连接智能体的 `gatewayUrl`、`http://127.0.0.1:3425` 的优先级选择诊断目标。它不会把本机服务监听端口当成网关探测。顶层 `modelCount` 表示网关返回的可用模型数量，`agentState.modelCount` 表示通过目录校验的智能体授权模型数。`magpieNativeTakeover` 兼容字段取自智能体连接状态。损坏或不可读的记录可能显示 `null`，诊断不会输出密钥或签名原文。

`start` 可用 `--magpie-url` 指定缺少智能体网关地址时使用的本机网关。`--host` 和 `--port` 优先于 `MAGPIE_AGY_BYOM_HOST` 和 `MAGPIE_AGY_BYOM_PORT`。`apply`、`rollback` 支持 `--dry-run`。

## 验证范围

[持续集成](./.github/workflows/ci.yml)在 Linux、macOS 和 Windows 上用 Node.js 22 运行 `npm test`，在 Linux 上用 Bun 运行宿主、服务端和转发模块测试。Go 1.27.4 任务执行 `go vet ./...`、`go test -race ./...` 和 Windows ARM64 交叉编译。[测试](./test/)使用临时目录、虚构凭据与回环模拟服务，Windows 注册表通过模拟执行器验证。实际模型选择器显示效果仍需登录客户端验证。

[发布流程](./.github/workflows/release.yml)用 Go 1.27.4 交叉编译 Linux、macOS 和 Windows 的 amd64、arm64 六种目标。每个 `.tar.gz` 或 Windows `.zip` 的根目录只含对应的 `google-transport-v<版本>-<系统>-<架构>` 程序，Windows 文件名附加 `.exe`。工作流生成归档的 SHA-256 清单。手动运行只上传工作流产物，推送与包版本一致的 `v*` 标签时才发布 GitHub Release。

[冒烟脚本](./scripts/live-smoke.mjs)通过 `fetch()` 访问模拟的 Google 服务，不自动下载程序，只访问指定的本机 Magpie 网关，不读取已安装插件的智能体状态，槽位和签名仅保存在内存。先确认原生模型的归属，再向模拟的 Google 服务发送测试提示。`npm run smoke -- --skip-live-gen` 检查服务身份、Google 路由和模型发现。省略 `--skip-live-gen` 会发送三次真实生成请求，可能消耗配额。

## 致谢与参考项目

| 项目 | 借鉴内容 |
| --- | --- |
| **[minhdevtry/agy-byom](https://github.com/minhdevtry/agy-byom)** | 主要灵感与协议参考，包括 `v1internal` 模型列表合并、`MODEL_PLACEHOLDER_M*` 槽位分配、Cloud Code 与 `gemini-api://` 双入口路由及跨平台设置 `CLOUD_CODE_URL` 的方式 |
| **[yetone/magpie](https://github.com/yetone/magpie)** | 本机 AI 网关和原生插件运行环境，包括 `agent`、`panels` 与 Bun `main` 宿主 |
| **[google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)** | Cloud Code `v1internal` 请求、响应及 SSE 事件格式 |
| **[NoeFabris/opencode-antigravity-auth](https://github.com/NoeFabris/opencode-antigravity-auth)** | `fetchAvailableModels` 接口约定 |
