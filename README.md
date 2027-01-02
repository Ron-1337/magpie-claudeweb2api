# magpie-claudeweb2api

<img src="assets/icon-small.png" alt="magpie-claudeweb2api 图标" width="96" height="96" align="right">

> **使用前请了解封号风险。** 本插件通过 Claude 网页会话发起自动请求，可能导致限流、账号限制、暂停或永久封禁，以及订阅权益或数据损失。插件的请求节流不保证账号安全，请自行评估并承担使用风险。
>
> **免责声明：** 本项目为非官方第三方工具，按 [MIT 许可证](LICENSE)“按原样”提供，不保证账号安全、服务稳定性或持续可用性。在适用法律允许的范围内，作者及维护者不对使用本插件导致的封号、权益损失、数据丢失或其他损失承担责任。

将 Claude 网页会话接入 Magpie，作为独立的 `claude-web` provider 使用。登录后按账号发现网页可用模型，支持文本对话、流式回复和由客户端执行的工具调用。

**无需修改 Magpie 源码或应用补丁。** Go 后端随插件启动，由私有管道通信，不监听端口、不安装常驻服务；宿主退出后自动结束。插件图标随包提供，无需联网下载。

## 当前状态

当前版本 **0.2.6**（个人维护分支 `Ron-1337/magpie-claudeweb2api`），在原版基础上新增了：
- **按需原生网页搜索（`web_search_v0`）**：按 `model_selector/chat` 的 `capabilities.web_search` 动态向 Magpie 声明 `searchTool: true`；当请求携带 Anthropic `web_search*` 服务端工具（或插件 Options 开启 `webSearch: true`）时，自动向 Claude 网页端开启 `web_search_v0` 并将网页端搜索块转换为标准 `server_tool_use` / `web_search_tool_result` + 文本回复，普通对话仍保持 `tools: []` 避免额外消耗额度；
- **图片识别与多模态上传**：按 `model_selector/chat` 的 `mm_images` 动态向 Magpie 声明 `capabilities.input.image: true` / `attachment: true`，支持 Anthropic `user` 消息与 `tool_result` 中的 base64 图片（PNG/JPEG/GIF/WebP，单图上限 10 MiB），经 `POST /api/{org}/upload` 上传并挂载至 `/completion` 的 `files`（增量续聊时仅上传本轮新增图片，并缓存重复图片 `file_uuid`）；
- **真·增量续聊与跨号回切复用（`A → B → A`）**：会话绑定按 `(session, account, proxy)` 复合键隔离维护，且账号遭遇流前瞬时失败（`429/502/503/504`）时不销毁已提交会话；同一会话临时切到 B 后再切回 A 时，直接续接 A 原有的 `conv.uuid` 与前缀缓存，只增量补发在 B 上新增的问答轮次与本轮提问（同时支持按会话固定工具分隔符 `nonce`、编辑/重生成对话树节点回退及无 session 请求头隐式复用）；
- **动态 `effort` 档位与 Magpie 推理选择器集成**：从 `/api/organizations/{org}/model_selector/chat` 自动读取各模型支持的 `effort_options`（`low` / `medium` / `high` / `xhigh` / `max`），向 Magpie 声明 `capabilities.reasoning` 与 `variants`，并原生支持 `x-magpie-effort` 请求头、`output_config.effort` 与插件 `options.effort`（切换档位不重置会话缓存）；
- **原生继承 Magpie 代理配置**：自动通过 `magpie.proxy(origin)` 读取当前账号代理、Provider 默认代理或 Magpie 全局代理并按请求传入 Go 传输层（无需额外填写插件 `options.proxy`，显式配置 `options.proxy` 时仍可覆盖）；
- **脱敏错误诊断与宿主日志**：上游非 2xx / 代理连接失败 / SSE 错误返回包含端点、Cloudflare 头（`cf-mitigated` / `cf-ray` / `server`）和结构化 JSON 错误详情的脱敏报错，并通过 `client.app.log` 写入 Magpie 服务日志（严格过滤 Cookie、Token、代理密码与原始 HTML）；
- **邮箱自动命名与账号去重**：登录时实时校验 Cookie 并读取 Claude 账号邮箱与套餐，Magpie 账号列表直接显示邮箱（替代默认 `API Key xxxx`），同邮箱重新登录自动覆盖去重；
- **去二进制化分发**：Git 仓库不再提交 6 个平台大体积二进制，改为 GitHub Actions 在打 `v*` 标签时自动编译并发布到对应 Release，插件首次启动时仅按当前系统架构下载单个二进制并做 SHA-256 校验；
- **账号套餐自动识别**：解析 `/api/organizations` 自动区分 `Claude Free` / `Claude Pro` / `Claude Max (5x/20x)` / `Claude Team` / `Claude Enterprise`；
- **可用模型精准过滤**：优先读取 `/api/organizations/{org}/model_selector/chat`，自动剔除 `disabled` / `upgrade_required` / `deprecated` 模型，仅返回当前账号真正可用的模型；
- **四层分层缓存**：OS 级版本化二进制缓存 + Go 后端 5 分钟账号目录缓存（`fresh: true` 原生穿透）+ 脱敏 5h/7d 额度持久化缓存（`usage-cache.json`，仅含 SHA-256 哈希与额度窗口，零明文凭据）+ 满额 `message_limit` 自动冷却联动；
- **存活与临时会话优化**：验活检查 `active_flags` 封禁/限制标记，创建会话显式携带 `is_temporary: true`。

## 安装与登录

### 从 GitHub 直接安装

在 Magpie 的 Plugins 中输入下面的安装 spec，或使用 CLI：

```sh
magpie plugin add github:Ron-1337/magpie-claudeweb2api
magpie plugin login claude-web
magpie provider test claude-web
```

插件不再将预编译二进制提交进 Git 仓库。首次调用后端时，插件会按 `package.json` 版本号从 `github.com/Ron-1337/magpie-claudeweb2api/releases/download/v<version>/` 自动下载当前平台所需的单个二进制与 `checksums.json`，校验 SHA-256 后缓存到系统缓存目录（Windows: `%LOCALAPPDATA%\magpie-claudeweb2api`，macOS: `~/Library/Caches/magpie-claudeweb2api`，Linux: `~/.cache/magpie-claudeweb2api`），并自动清理旧版本缓存。本地开发执行 `npm run build` 后会优先使用仓库内 `bin/` 下的本地构建。

登录时粘贴 Claude 的 `sessionKey` 或完整 Cookie。凭据保存在 Magpie 的账号存储中，插件通过私有管道传给后端；请勿将 Cookie 写进插件 Options、README 或公开日志。

**更新提示说明：** 建议直接安装 `github:Ron-1337/magpie-claudeweb2api`（跟踪 `main` 分支）或轻量标签（非 annotated tag）。如果此前是从上游 `mu-zi-lee/magpie-claudeweb2api` 安装，请先移除旧插件再添加本仓库 spec。

### 本地开发安装

完整克隆仓库后也可以添加本地目录：

```sh
magpie plugin add /absolute/path/to/magpie-claudeweb2api
```

将路径替换为项目实际绝对路径。仅在修改 Go 后端后需要重新构建：`npm run build` 构建本机后端，`npm run build:all` 构建全部平台。开发构建需要 Node 22+ 和 Go 1.26.4+。

目前尚未发布到 npm。发布后可在 Plugins 中输入包名安装；当前 `.tgz` 是待发布的产物，不能直接把本地 `.tgz` 路径当作 Magpie 插件源码加载。

## 代理与选项

在 Magpie 的插件 Options 中设置：

```json
{
  "effort": "medium",
  "locale": "zh-CN",
  "timezone": "Asia/Shanghai",
  "contextLimit": 200000,
  "outputLimit": 8192
}
```

| 选项 | 说明 |
| --- | --- |
| `proxy` | 可选覆盖项；留空时自动继承 Magpie 的账号代理 → Provider 默认代理 → 全局代理（均未配置或设为直连时走直连）；显式填写代理 URL 或 `"direct"` 时优先使用该值 |
| `releaseMirror` | 可选，GitHub Release 二进制下载镜像前缀（如 `https://gh-proxy.com/`），默认直连并自动复用 Magpie 代理 |
| `persistUsageCache` | 是否将脱敏的 5h/7d 额度与套餐快照缓存到本机 `usage-cache.json`（默认 `true`，仅存 `sha256(sessionKey)`，不含任何凭据） |
| `webSearch` | 可选，是否默认对所有对话开启 Claude 网页搜索（默认 `false`，按需仅在请求携带 Anthropic `web_search` 工具时触发，推荐保持默认以节省 Free 额度） |
| `effort` | 默认思考强度（`low` / `medium` / `high` / `xhigh` / `max`）；当请求通过 Magpie 档位选择器（`x-magpie-effort`）或 `output_config.effort` 指定时优先采用请求值 |
| `locale` / `timezone` | 网页请求使用的语言和时区 |
| `contextLimit` / `outputLimit` | 向 Magpie 声明的规划上限，不代表账号的真实套餐限制 |
| `origin` | 默认 `https://claude.ai`；修改后会把 Cookie 发送到该地址，仅用于受信任的目标或本地测试 |

默认情况下，直接复用你在 Magpie 中配置的**账号代理 / Provider 默认代理 / 全局代理**（SOCKS5、HTTP、HTTPS 均可自动生效）。仅当需要为本插件单独强制指定或覆写代理（或强制直连 `"direct"`）时，再在插件 Options 中配置 `proxy`：

```json
{
  "proxy": "http://127.0.0.1:7890"
}
```

如果未在插件 Options 中填写 `proxy`，插件会在每次登录、模型刷新、验活和对话请求时实时查询 Magpie 当前作用域的有效代理。

## 功能与限制

| 功能 | 支持情况 |
| --- | --- |
| 网页模型发现、套餐识别与多账号 | 支持自动识别 Free/Pro/Max/Team/Enterprise，仅返回当前账号可用模型；账号调度由 Magpie 负责 |
| 文本聊天 | 支持流式和非流式 Anthropic Messages 响应 |
| 连续对话 | 支持按宿主对话标识或 `conversation_id` 复用网页会话 |
| 客户端工具 | 支持 `tool_use`、`tool_result`、工具选择和禁止并行；工具由客户端执行 |
| 停止词与取消 | 支持 `stop_sequences`、输出预算、取消和超时 |
| 上游错误 | 保留 401/403/429、Retry-After 和流中错误，不伪造成功结束 |
| 图片识别与网页搜索 | 支持用户消息与 `tool_result` 中的 base64 PNG/JPEG/GIF/WebP 图片（单图 ≤ 10 MiB），并按 `model_selector/chat` 向 Magpie 声明 `input.image` 与 `searchTool: true`（按需触发 `web_search_v0` 并输出标准 `server_tool_use` / `web_search_tool_result`）；暂不支持远端 URL 拉取、PDF/音频或 Artifacts/REPL |
| 额度与存活检测 | 支持实时验活（含 `active_flags` 封禁/限制识别）与对话流 `message_limit` 被动采集 5h/7d 额度快照 |
| 签名的 extended thinking、自动登录/续期 | 暂不支持 |
| 精确 token、prompt cache 计费 | 不支持；usage 按 Unicode 字符数 / 4 估算 |

Magpie 的推理/effort 档位选择器可直接使用：插件从 `model_selector/chat` 自动声明各模型的 `capabilities.reasoning` 与 `variants`（如 `low` / `medium` / `high` / `xhigh` / `max`），并按 `output_config.effort` > `x-magpie-effort` > `reasoning_effort` > 插件 `options.effort` > `medium` 优先级生效。显式指定 `effort` 或 `thinking: adaptive/enabled` 时自动转为网页接口 `thinking_mode: auto`；显式 `disabled` 或 `x-magpie-effort: off/none` 为 `off`。网页不保证官方 API 的 `budget_tokens` 预算，响应仍只提供文本和客户端工具调用，不提供签名思考块。

这是网页接口适配器，采样参数、system 优先级和工具协议不能等价于官方 API。工具调用通过提示词协议模拟，返回标准 `tool_use` 后交给客户端执行；后端不会执行客户端的 Bash、Read 或 Write。

使用多个账号时，同一对话应固定原账号。账号或插件代理变化会返回 409；插件不会替 Magpie 调度器自动固定账号，也不会通过轮换账号绕过限制。直接调用时可指定 `conversation_id`，后续请求保持相同 ID 并携带完整历史。

同一 sessionKey 的请求串行执行，完成后至少间隔 1 秒；模型列表缓存 60 秒；429 触发冷却，401/403 暂停该凭据在当前后端进程中的后续请求。这些措施用于控制请求量，不能承诺不会封号。

参数上限、Schema 支持范围、会话复用和远端清理边界见 [协议与会话说明](docs/protocol.md)。

## 删除插件

使用 Magpie 的删除按钮，或执行：

```sh
magpie plugin remove <安装时的 spec>
```

GitHub 安装时，`spec` 是添加时的完整 Git spec；本地目录安装时是路径；npm 安装时是对应包名或版本 spec。卸载按 Magpie 原有流程移除注册和 npm 安装包，本地源码目录保留。正在运行的请求可能延迟旧宿主退出；宿主退出后后端检测管道关闭，取消请求并结束。

Magpie 保存的登录凭据、账号显示记录、模型缓存和 Bun 下载缓存由宿主处理，不保证一次删除全部清空。如需移除保存的 Cookie，可在删除插件前先从 Magpie 移除相应账号。宿主也可能缓存插件图标；这些文件按 Magpie 自身规则管理。

插件不写独立的凭据、配置、日志、缓存或 PID 文件，不修改 PATH 或 shell 配置。Magpie 的共享账号存储、历史记录、路由、备份和导出由宿主或用户管理。远端会话清理为有界尝试，上游不可达或账号受限时无法保证成功。

## 开发与验证

```sh
npm run build          # 构建本机后端
npm test               # 插件、协议和真实后端进程测试
npm run test:go        # Go race tests
npm run build:all      # 构建 macOS / Linux / Windows 的 arm64 / x64 后端
npm run check          # 检查发行二进制和 SHA-256 清单
npm pack               # 生成发行包
npm run test:magpie -- /absolute/path/to/magpie-source
```

仓库已包含六个平台后端；修改后端源码后，完整发行包需要重新构建六个平台并同步校验清单。运行宿主集成测试还需要 Bun 和处于验收提交的 Magpie 源码；测试仅修改临时源码副本，不改动你安装的 Magpie。跨平台编译成功不等于已在对应系统运行验证。

- [原版 Magpie 集成验证](integrations/README.md)
- [设计与隔离边界](docs/design.md)
- [协议与会话说明](docs/protocol.md)
- [验证记录](docs/verification.md)
- [MIT 许可证](LICENSE)

本项目参考 Claude2api 的网页协议行为重新实现，未复制原来的 HTTP 服务、账号文件或服务端工具执行器。
