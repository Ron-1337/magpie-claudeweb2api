# 协议与会话说明

## 参数与限制

接受 Magpie 档位选择器下发的 `x-magpie-effort` 请求头、Anthropic `output_config.effort`、`thinking: { type: 'adaptive' | 'enabled' }` 及插件 `options.effort`；插件按 `model_selector/chat` 的 `effort_options` 动态向 Magpie 暴露 `capabilities.reasoning` 与 `variants`（`low` / `medium` / `high` / `xhigh` / `max`）。显式指定 `effort` 或开启 `thinking` 时转换为网页 `thinking_mode: auto`；显式 `disabled` 或 `x-magpie-effort: off/none` 时为 `off`。网页自行分配思考预算，不保证官方 API 的 `budget_tokens` 语义；响应仅返回文本和客户端工具调用，不提供签名思考历史。思考模式变化会重建网页会话；相同模式下调整 `effort` 会保持现有网页会话与前缀缓存。

`max_tokens` 同样采用每个估算 token 约 4 个 Unicode 字符的输出上限，最多 4 Mi 字符；达到上限返回 `max_tokens` 并取消上游。工具参数不会被截成无效 JSON，超出预算则报错。上游的 `max_tokens` 和 `refusal` 结束原因会保留。`stop_sequences` 最多 64 个，每个不超过 8192 个 UTF-16 单元；流式输出仅暂存可能匹配停止词的尾部。

网页接口不能等价实现官方 API 的采样参数或 system 优先级；角色和工具定义序列化进 prompt。图片支持 `user` 消息与 `tool_result` 内的 base64 块（PNG/JPEG/GIF/WebP，单图上限 10 MiB、单次最多 20 张），经 `POST /api/{org}/upload` 上传并作为 `files` 传入 `/completion`（增量续聊时仅上传新增轮次的图片；不支持远端 URL 拉取）。网页搜索采用按需模式：插件根据 `model_selector/chat` 的 `capabilities.web_search` 向 Magpie 声明模型级 `searchTool: true`，仅当请求 `tools` 携带 Anthropic `web_search*` 服务端工具（或插件显式配置 `webSearch: true`）且 `tool_choice != none` 时向 `/completion` 传入 `tools: [{"type":"web_search_v0","name":"web_search"}]`，并将上游网页搜索事件翻译为标准 `server_tool_use` 与 `web_search_tool_result` 块。工具 JSON Schema 校验覆盖类型、required、properties、additionalProperties、items、enum、const、本地 `$ref`、allOf / anyOf / oneOf / not、数值上下界、字符串长度、数组长度和唯一性、对象属性数量。字符串长度按 Unicode 字符计，枚举中的对象不受键顺序影响。外部引用在请求准备阶段拒绝；递归和校验操作量受限。未列出的约束（如 pattern、format、multipleOf 和条件 schema）由客户端工具验证，不宣称实现完整 JSON Schema。

多组织账号优先使用 Cookie 的 `lastActiveOrg`，但必须在账号组织列表中验证归属；过期或无归属的提示回退到第一个可用组织。查询 `/api/organizations` 时同时检查选中组织的未过期 `active_flags`：`banned` 立即拒绝（HTTP 403）并暂停该凭据，`restricted` 返回 HTTP 429 并按 `expires_at` 触发冷却。模型发现最多等待 20 秒。一个流的消费者过慢时，只取消该请求，保留其他账号的请求和后端浏览器身份。

创建网页会话时显式携带 `is_temporary: true`（无痕临时对话）。有对话标识时，会复用网页会话；没有标识时，每次请求创建临时会话并尝试删除。对话 SSE 流中的 `event: message_limit` 会被被动采集（按账号缓存在内存中），供 Magpie 的 `auth.usage()` 面板展示 5h / 7d 用量与重置时间。模型、system/工具设置变化或历史分支变化会清理旧会话并重建；失败、取消、本地停止词或输出预算截断的会话不再续用，避免下一轮带入未交付给客户端的内容。所有映射、历史摘要和父消息 UUID 只存在内存中，不存完整历史。每个账号最多保留 16 个会话；下次建立/查找会话时清理空闲超过 30 分钟的条目，超过容量时淘汰最旧条目。后端重启后映射消失，下一次用客户端完整历史重建。

后端检测到宿主管道关闭时，会在总计 1.5 秒期限内尝试删除所有保留会话；当前请求取消后的清理最多 3 秒。上游不可达、账号已经被拒绝/限流或进程被强制杀死时，远端会话清理无法保证。账号受限制时不会为了清理而继续发送请求；插件不生成独立的凭据、缓存或配置文件。

## 对话标识与请求保护

Magpie 的 `chat.headers` 钩子会自动传递宿主的对话标识。直接调用插件时，也接受请求体的扩展字段 `conversation_id`（优先，最多 256 字符）或 `X-Magpie-Session` / `X-Session-Id` 等会话头。标识必须对每段独立对话保持唯一；宿主未获得客户端 ID 时可能根据第一条消息推导标识，两个相同开场的独立对话应由客户端明确提供不同 ID。

```json
{
  "model": "你的网页模型 ID",
  "conversation_id": "my-dialogue-001",
  "max_tokens": 1024,
  "messages": [{ "role": "user", "content": "你好" }]
}
```

后续请求继续使用同一 ID（即便客户端未传任何会话头，插件也会按账号/代理/模型/上下文指纹与首条消息哈希自动推导隐式会话键），并携带完整历史。当上下文未变且新历史为已提交轮次（含校验过的上轮 assistant 输出哈希）的前缀延伸时，插件仅发送新增尾段消息作为增量 `prompt`（`delta_prompt`），并沿用该会话首轮固定的工具分隔符 `nonce`，不再重复发送 `[System]`、旧历史或工具定义，从而最大化命中 Claude 网页端原生前缀缓存；若用户在客户端编辑/重生成历史中的某一轮，则直接把 `parent_message_uuid` 回退到分叉前节点继续增量续聊；若后端会话已过期、换号或前文被篡改，自动无缝回退为新建会话并发送完整 `prompt`。已成功完成的相同请求会触发 409 并透明重建新会话重试。

对话在插件内按 `(session, account, proxy)` 复合键分别维护绑定与历史节点（每条已提交会话在遭遇 `429/502/503/504` 等流前瞬时错误时保留原会话状态不销毁）：同一会话从账号 A 临时故障转移到账号 B 后，再切回账号 A 时，会自动命中 A 原有的 `conv.uuid` 与分叉前节点，仅把在 B 上新增的中间问答轮次与本轮提问打包为增量 `delta_prompt` 续接，无需在 A 上重发 `[System]`、工具定义或前半段历史。**这不是自动把 Magpie 调度器固定到原账号**。多账号使用时建议在 Magpie 中开启「整个会话」保持；网关支持的 `X-Magpie-Account` 可用于明确指定账号。

上游非 2xx 响应、网络/代理拨号错误或 SSE 错误事件会提取端点路径（脱敏组织/会话 ID）、安全响应头（`cf-mitigated`、`cf-ray`、`server`）及结构化 JSON 错误字段，不回显原始 HTML/Cookie/代理密码，并同步通过 Magpie `client.app.log` 写入宿主日志。

后端独立执行以下保护，宿主重复请求也必须经过它们：

- 同一 sessionKey 的请求串行执行，上一个请求结束后至少间隔 1 秒；换模型、附属 Cookie 或代理仍共享保护。
- 账号目录（套餐识别 + 可用模型列表）在 Go 后端内存缓存 5 分钟；手动刷新与 `auth.usage()` 通过 `fresh: true` 原生穿透缓存并重新校验 `active_flags`，遇到 401/403 立即失效。
- 模型发现优先调用 `/api/organizations/{org}/model_selector/chat` 过滤掉 `disabled` / `upgrade_required` / `deprecated` 模型；回退 `/edge-api/bootstrap` 时对 Free 账号自动过滤非 Sonnet/Haiku 模型。
- 对话 SSE 捕获的 5h/7d 额度与套餐快照默认以 `sha256(sessionKey)` 脱敏缓存至本机 `usage-cache.json`（不存任何明文 Cookie/对话，可通过 `persistUsageCache: false` 关闭）；若 5h 窗口返回 `rejected` 或已达 100%，同步触发后端冷却至 `resets_at`。
- HTTP 或 SSE 的 429 触发冷却；支持秒数/HTTP 日期的 `Retry-After`，缺失或无效时默认 60 秒，范围 1 秒至 7 天。
- HTTP 或 SSE 的 401/403 暂停该 sessionKey 在当前后端进程中的后续请求；更新有效凭据或在网页解决限制后再重新加载。插件没有自动重试、验证码处理或绕过限制的逻辑。

这些是限制请求量和正确处理拒绝的措施，不能承诺账号不会被限制，也没有用真实账号验证其对封号概率的影响。不要把支持网页调用等同于获得官方 API 的使用保障。
