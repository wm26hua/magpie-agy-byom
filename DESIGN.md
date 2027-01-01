# magpie-agy-byom 设计说明

[magpie-agy-byom](https://github.com/wm26hua/magpie-agy-byom) 以一个 [Magpie 插件包](./package.json)发布，界面名称为 **Antigravity Bridge**。本文以 Magpie v0.1.6571 和 Antigravity 2.43.1 中观察到的 Cloud Code 请求格式为准。这些内部接口可能随版本变化。安装、使用和卸载步骤见[使用指南](./README.md)。

## 整体架构

插件把两件事分开处理。**启用插件**会在 Magpie 的 Bun 宿主内启动本机 HTTP 服务，并按设置配置启动环境。**连接智能体**才会让 Magpie 将共享模型合并到 Antigravity 设置中。原生 Gemini 模型继续使用 Google 服务，子智能体和 `/swarm` 仍由 Antigravity 调度。

```mermaid
flowchart LR
    P["Magpie 插件设置"] -->|"保存选项"| H["Magpie 的 Bun 宿主"]
    H -->|"进程内启动"| B["桥接服务 127.0.0.1:3426"]
    H -->|"Linux 和 macOS"| L["登录脚本"]
    H -->|"Windows"| W["当前用户环境变量"]
    L -->|"启动时先检查服务状态"| A["Antigravity"]
    W -->|"启动时继承"| A
    S["Magpie 智能体管理"] -->|"合并或恢复共享模型"| C["Antigravity 设置"]
    C -->|"自定义模型地址"| A
    A -->|"Cloud Code 或 Gemini API"| B
    B -->|"原生请求"| G["Google Cloud Code"]
    B -->|"Magpie 模型请求"| M["本机 Magpie 网关，默认端口 3425"]
```

## Magpie 插件与宿主生命周期

Magpie v0.1.6571 的[网关路由](https://github.com/yetone/magpie/blob/v0.1.6571/internal/gateway/gateway.go#L1565-L1577)已支持 Gemini API。为兼容 Antigravity 的 `/v1internal:*` 请求，插件在 `127.0.0.1:3426` 上监听 HTTP，两个入口和只读诊断共用一个端口。[插件清单](./package.json)声明 `main` 模块、一个原生 `agent`、一个设置面板和四个选项，无独立页面、侧栏或服务代理，也无需额外的后台进程和系统服务。

### 启动、重载与退出

1. Magpie [加载主模块](https://github.com/yetone/magpie/blob/v0.1.6571/internal/plugin/host.js#L1861-L1875)时，向每个导出函数传入宿主输入和已保存选项。[入口模块](./plugin/host.js)只导出一个默认函数，启动后返回空的钩子对象。[宿主运行时](./src/host-runtime.mjs)按进程复用同一个启动 Promise，直接启动[桥接服务](./src/server.mjs)。
2. [选项解析器](./src/config.mjs)只接受本机网关端口、请求超时、模型列表缓存时间和布尔值 `autoConfigureShellHook`。前三项均限制取值范围。设置面板不能更改监听地址或接收 Google 凭据的 Cloud Code 目标。
3. 设置变更时，Magpie 会[等待正在处理的调用结束并关闭旧宿主](https://github.com/yetone/magpie/blob/v0.1.6571/internal/plugin/host.go#L1012-L1080)。若新宿主先启动并遇到 `EADDRINUSE`，首次尝试后就把控制权交回 Magpie，通过 `unref()` 定时器重试。间隔从 25 毫秒开始逐次翻倍，最多 1 秒，重试窗口覆盖旧宿主最长 10 分钟的等待期。插件不会终止占用端口的进程。
4. 只有成功绑定端口的宿主才会应用环境设置。配置环境失败时，宿主仅输出固定警告，桥接服务继续运行。标准输入结束或关闭，或收到 `SIGINT`、`SIGTERM` 时，宿主取消重试，恢复其管理的 Windows 环境变量并关闭监听。此时正在传输的流式响应可能中断。

### 设置面板

[设置页](./plugin/ui/settings.html)加载 [Magpie 页面桥接脚本](https://github.com/yetone/magpie/blob/v0.1.6571/internal/gui/pagebridge.js#L1-L62)和[延迟执行的面板脚本](./plugin/ui/settings.js)。Magpie 的[沙箱](https://github.com/yetone/magpie/blob/v0.1.6571/internal/gui/pluginpage.go#L247-L273)禁止网络请求和表单提交。面板只读写本插件的选项，在用户点击保存时校验并写入，通过 `magpie.copy` 复制状态页地址。初始内容和未识别的语言均使用简体中文，Magpie 明确指定英语时切换为英文。

## 智能体连接与模型同步

[插件智能体](./plugin/agent.js)的 ID 为 `antigravity-bridge`，与 [Magpie 内置的 Antigravity 智能体](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/antigravity.go#L117-L130)使用不同的配置文件。在 **Agents → Antigravity Bridge** 中连接后，Magpie 开始管理 `~/.gemini/antigravity/settings.json` 中对应的键。Windows 下的 `~` 由 Magpie 展开为用户主目录 `%USERPROFILE%`。

Magpie 会[合并短时间内的模型列表变更并刷新已连接的智能体](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/sync.go#L51-L108)。`connect()` 接收共享模型列表，为 `customModelsConfig.customModels` 生成逐项合并的数据。

| 字段 | 生成规则 |
| --- | --- |
| 合并键 | 使用 `magpie-agy-byom/<id>`，保留原始 ID 中的分组路径和点号 |
| `label` | 优先使用用户在 Magpie 中设置的名称，末尾加上 ` (Magpie)` |
| `modelName` | 使用 `gemini-api://http://127.0.0.1:3426/models/<id>`，仅对 ID 的各路径段做 URL 编码。智能体调用不能读取宿主选项，因此桥接端口固定 |

Magpie 会[按键展开合并映射](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/plugged.go#L353-L380)，同时[拒绝完全为空的结果](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/plugged.go#L593-L600)。因此 `connect()` 始终返回顶层标记 `magpieAgyByomConnected: true`。即使共享列表变空，Magpie 仍可清除最后一项并保留连接，后续再添加模型也能继续同步。断开连接时，Magpie 会[恢复原有键值](https://github.com/yetone/magpie/blob/v0.1.6571/internal/agent/plugged.go#L318-L345)，包括该标记。无关设置不受影响，手动修改的托管键可能被覆盖。

## 请求路由与安全边界

桥接服务要求唯一的 `Host` 与实际监听地址、`127.0.0.1` 或 `localhost` 及对应端口精确匹配。如果提供 `Origin`，它必须唯一且等于 `http://<Host>`。服务不提供控制接口或跨域访问。回环地址只限制访问范围，不验证本机客户端身份。其他本机进程也可能发起请求消耗配额，或占用端口冒充健康的服务。

| 入口 | 处理方式 |
| --- | --- |
| `GET /` | 简体中文只读状态页，仅显示本机地址和汇总计数。禁用缓存和脚本，不回显请求参数 |
| `GET /healthz` | 返回 HTTP 200 与 `{ "ok": true }`，仅证明桥接服务可响应 |
| `GET /status` | 返回监听地址、端口、运行状态和模型列表统计 |
| `POST /v1internal:fetchAvailableModels` | 先向 Google 请求原生模型列表。成功后合并 Magpie 模型，Google 返回的错误原样保留 |
| `POST /v1internal:generateContent`、`streamGenerateContent`、`countTokens` | 原生模型和未匹配的模型保留原请求体并转发到 Google。命中 Magpie 路由时转换为 Gemini API 请求。`countTokens` 响应直接返回 |
| 其他 `/v1internal:*` 和 `/v1internal/…` | 转发到 Google，包括会话、账号及实验配置请求 |
| `GET /v1beta/models`、`POST /v1beta/models/<id>:<action>` | 直接走 Magpie 的 Gemini API，兼容 `/v1/models` 和 `/models` 入口。JSON 和 SSE 响应无需包裹 |

**Google 方向**默认使用 `https://daily-cloudcode-pa.googleapis.com`。开发者命令行也允许指定受支持的 Google Cloud Code HTTPS 地址或回环测试服务。该方向会保留 Google 认证信息，因此本机模拟测试只能使用虚构数据。桥接服务拒绝代理到自身，也不允许两个回环上游共用同一端口，即使主机名不同。服务不会跟随上游重定向。

**Magpie 方向**仅从原请求中复制 `content-type`、`accept` 和 `user-agent` 三个请求头，查询参数只保留 `alt=sse`。授权头、Cookie、API 密钥和 Google 专用请求头不会随请求转发。用户提交的提示词、附件和工具调用数据会发送给所选的模型服务商。

## 模型列表合并与槽位分配

[模型发现模块](./src/catalog.mjs)优先查询 Magpie 的 `/v1/models`，失败时尝试 `/v1beta/models`。并发刷新共用一个请求，缓存默认有效期为 15 秒。若 Magpie 列表获取失败，仍返回 Google 的原生列表。

合并时保留 Google 原有模型、配额、默认选择及排序。原生模型的键、别名和分组优先，新增条目追加到推荐组或第一个可用排序的首组。Magpie 条目的 `quotaInfo.remainingFraction` 固定为 `1`，仅供界面兼容，不能用来判断服务商的真实剩余额度。

以模型 `provider/demo` 的 `high` 推理级别为例，各标识在请求链路中的作用如下。

| 用途 | 示例 |
| --- | --- |
| 模型选择器中的键 | `magpie/provider/demo-high` |
| 模型地址 | `gemini-api://provider/demo@high` |
| 未占用的占位符 | `MODEL_PLACEHOLDER_M334` |
| 网关生成请求 | `/v1beta/models/provider/demo:high:generateContent` |

- 收到原生模型列表后，分配器才会从 `MODEL_PLACEHOLDER_M*` 的 M334–M399、M738–M1650 两段范围内分配空闲槽位。刷新时尽量复用原分配，跳过已占用的标识。槽位耗尽后，剩余变体不再加入选择器。
- 默认推理级别优先采用网关声明且受支持的值，其次选择 `high`，最后回退到首个支持的级别。`xhigh`、`max` 和 `ultra` 在选择器里均映射到级别 4，实际路由仍用后缀区分。短名称冲突时，模型地址改用唯一的选择器键。

## 生成请求与流式响应

[协议转换模块](./src/protocol.mjs)取出 Cloud Code 外层对象中的 `request`，保留工具声明、思考签名和显式推理配置。显式预算（包括零）优先于路由默认值。桥接服务只传递工具调用数据，不执行工具。

- **普通生成**将成功的 Gemini JSON 放入一层 `response`，Google 格式的错误保留在顶层。
- **流式生成**按完整的服务器发送事件（SSE）逐条封装并立即转发。解析器支持跨分片的 UTF-8 字符、多行 `data:`、LF 和 CRLF 换行。错误事件保留顶层 `error`，忽略 `[DONE]`，结束时也不追加该标记。管道处理背压，客户端断开时取消上游读取。
- **直接调用 Gemini API** 的请求沿用原始 JSON 或 SSE 格式，不做上述 Cloud Code 封装。

## 环境配置与恢复

[环境管理模块](./src/ops.mjs)在所有平台上使用同一个 `autoConfigureShellHook` 开关，默认开启。切换开关只影响启动环境。Antigravity 的模型设置由 Magpie 通过[插件智能体](./plugin/agent.js)统一管理。

私有状态目录为 `~/.config/magpie-agy-byom/`。新版无法根据旧版的状态记录清理登录代码块或恢复 Windows 用户变量。[从旧版升级](./README.md#从旧版升级)前，请用旧版撤销环境配置并断开智能体连接。若曾用旧版命令行手动写入环境或模型设置，还需用旧版命令行执行 `rollback`。

### Linux 与 macOS

插件在登录配置文件末尾加入一段代码，加载私有状态目录下的 POSIX 脚本 `env.sh`。代码块以 `# >>> magpie-agy-byom >>>` 开始，以 `# <<< magpie-agy-byom <<<` 结束。首次配置时会将已有登录文件备份到 `backups/` 下带时间戳的目录，目录权限为 `0700`，快照权限为 `0600`。重复加载复用已有备份。更换登录 Shell 时，插件会迁移代码块。写入前会拒绝符号链接和特殊文件，并在替换文件前检查并发修改。

| 登录 Shell | 选用的配置文件 |
| --- | --- |
| zsh | `~/.zlogin` |
| bash | 优先使用已有的 `~/.bash_profile`，否则使用 `~/.profile` |
| 未设置 `SHELL` | 优先使用已有的 `~/.zlogin`，否则使用 `~/.profile` |
| 其他 POSIX Shell | `~/.profile` |

只有同时满足以下条件时，脚本才会将 `CLOUD_CODE_URL` 和 `GOOGLE_GEMINI_BASE_URL` 设为 `http://127.0.0.1:3426`。

1. `ANTIGRAVITY_RESOLVING_ENVIRONMENT=1`，表示 Antigravity 正在读取启动环境。
2. 私有状态目录中存在 `enabled` 标记文件。
3. `curl` 在 0.5 秒内从 `/healthz` 收到 HTTP 200。

任一条件不满足时，脚本保留现有环境。检查通过后，仅当 `AICODE_ENDPOINT_URL` 精确等于旧地址 `http://127.0.0.1:24180` 时才清除该变量。独立的 AICode 请求不经此桥接服务。

单纯退出宿主会保留登录代码块。要撤销自动配置，请在插件启用期间保存 `autoConfigureShellHook: false`。重新加载时插件先删除启用标记，再移除托管代码块。若标记或代码块被手动修改，需要人工核对。已运行的 Antigravity 必须完全退出并重启才能读取新环境。

### Windows

端口绑定成功后，宿主通过 Windows PowerShell 在 `HKCU\Environment` 中为当前用户设置 `CLOUD_CODE_URL` 和 `GOOGLE_GEMINI_BASE_URL`，仅在 `AICODE_ENDPOINT_URL` 精确等于上述旧地址时清除它。Windows 程序会继承启动进程的环境，同一用户随后打开的其他程序也可能受影响。插件发送设置变更通知以便资源管理器刷新环境。更改后请从开始菜单或资源管理器重启 Antigravity，已有终端可能继续传递旧值。

插件通过子进程环境变量 `MAGPIE_AGY_BYOM_ENV_REQUEST` 向固定的 PowerShell 脚本传递 JSON 请求，用户无需设置此变量。首次写入前，插件在恢复记录中保存每个变量原先是否存在、未经展开的原值、注册表类型、预期写入值及宿主实例 ID。重复配置保留首次记录。回滚前再次核对变量是否仍由插件管理，只对匹配项恢复原值和类型，原先不存在的变量则删除。外部修改会保留。将开关设为 `false` 并保存后，插件会在重载时执行回滚。

Magpie 的 [readline 关闭处理程序](https://github.com/yetone/magpie/blob/v0.1.6571/internal/plugin/host.js#L4921-L4924)可能同步退出进程。Windows 宿主优先注册标准输入事件处理程序，并监听进程退出和终止信号，确保正常退出时在释放端口前同步清理一次。未能绑定端口的宿主不参与清理。实例 ID 防止旧宿主回滚新宿主的变量。

强制结束进程或断电可能中断清理。Windows 用户变量持久生效，启动时没有登录脚本的健康检查，因此桥接服务离线时可能导致请求失败。可重启 Magpie，保持插件启用，关闭自动配置并保存。也可先关闭 Magpie，再运行命令行工具的 `rollback`。恢复未完成时保留恢复记录，`doctor` 通过 `windowsEnvApplied` 和 `windowsEnvStale` 报告状态，不输出注册表值。

### 开发者命令行

[命令行工具](./bin/magpie-agy-byom.mjs)的唯一入口是 `magpie-agy-byom`。在源码目录中可运行 `node ./bin/magpie-agy-byom.mjs help` 查看用法。所有命令都支持 `--json`。

| 命令 | 行为与输出 |
| --- | --- |
| `start` | 启动本机桥接服务。先按包名 `magpie-agy-byom` 查找 Magpie 插件选项，未找到可用选项时再按本地包根目录查找 |
| `status` | 读取运行中服务的地址、缓存模型数和路由数 |
| `doctor` | 只读检查运行环境、网关、桥接服务和智能体连接标记。`profileHook` 表示当前 POSIX 登录配置文件中是否有完整的托管代码块 |
| `apply` | 默认先检查桥接服务是否可用，再配置启动环境。`profileUpdated` 表示是否改动 POSIX 登录配置文件 |
| `rollback` | 撤销环境配置。`profileRestored` 表示是否从 POSIX 登录配置文件移除托管代码块 |

`start` 和 `doctor` 均可用 `--magpie-url` 指定本机网关地址。`doctor` 不读取插件选项，若在插件中改过网关端口，请在诊断时指定相同的地址。

`MAGPIE_AGY_BYOM_HOST` 和 `MAGPIE_AGY_BYOM_PORT` 指定命令行使用的桥接服务地址和端口，命令行参数 `--host` 和 `--port` 优先。更改命令行端口不会改变智能体写入的模型地址，该地址始终使用 `3426`。

`doctor --json` 中的 `magpieNativeTakeover` 来自 `settings.json` 的顶层标记 `magpieAgyByomConnected`。标记为 `true` 时，即使没有共享模型也报告 `true`。文件不存在或标记未启用时报告 `false`。文件损坏或不可读时报告 `null`，继续执行其他检查，不输出文件内容。

`apply` 和 `rollback` 只管理环境及其恢复记录，均不写入或备份 `settings.json`。加上 `--dry-run` 可预览操作，登录配置字段此时表示预计发生的改动。`rollback --restore-backup` 仅在登录文件内容与应用配置时一致且快照校验通过时使用备份恢复原文件。

## 验证范围

[自动化测试](./test/)覆盖回环路由、模型标识、宿主退出和临时用户目录中的配置恢复。Windows 测试使用模拟注册表和进程执行器。[冒烟测试](./scripts/live-smoke.mjs)使用模拟的 Google 服务和真实的 Magpie 网关。验证新版 Antigravity 的模型选择器仍需登录桌面客户端进行实测。

## 致谢与参考项目

| 项目 | 借鉴内容 |
| --- | --- |
| **[minhdevtry/agy-byom](https://github.com/minhdevtry/agy-byom)** | 主要灵感与协议参考，包括 `v1internal` 模型列表合并、`MODEL_PLACEHOLDER_M*` 槽位分配、Cloud Code 与 `gemini-api://` 双入口路由及跨平台设置 `CLOUD_CODE_URL` 的方式 |
| **[yetone/magpie](https://github.com/yetone/magpie)** | 本机 AI 网关和原生插件运行环境，包括 `agent`、`panels` 与 Bun `main` 宿主 |
| **[google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)** | Cloud Code `v1internal` 请求、响应及 SSE 事件格式 |
| **[NoeFabris/opencode-antigravity-auth](https://github.com/NoeFabris/opencode-antigravity-auth)** | `fetchAvailableModels` 接口约定 |
