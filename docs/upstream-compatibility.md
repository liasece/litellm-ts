# 上游请求兼容层

有些请求在协议上合法，但某个具体上游有已知缺口，必须临时改写即将发出的请求体才能完成。
这些补丁集中放在 `src/providers/compatibility/`，由 Provider 显式声明是否启用，避免散落在
端点、路由或 Provider 方法里。上游补齐能力后，删除声明与对应实现即可。

## 边界

- **属于这一层**：为绕开已知上游能力缺口而改写请求体；命中条件由 Provider 或模型能力决定；
  上游支持后取出这段逻辑，请求体就能恢复原样。
- **不属于**：
  - 协议转换与字段映射（`src/protocol/pairs/`、`AnthropicProvider`）——这是协议本身的契约，
    不是上游缺口。
  - 参数白名单、`supported_endpoints`、认证、base URL ——这些是 Provider 的能力声明。
  - 跨供应商签名能否回放：已集中在 `src/protocol/signature/targets.ts` 与 `compatibility.ts`，
    由协议层和订阅桥使用，不搬到 `providers/compatibility`。
  - 请求体的通用清洗（例如孤立 UTF-16 代理对）与客户端 `user|` 前缀归一化——属于传输和
    客户端约定。

## 开关与入口

Provider 可选实现 `ProviderConfig.upstreamRequestCompatibility()`（类型在
`src/types/upstreamCompatibility.ts`）。返回 `undefined` 或省略字段，表示该出口不开启对应
兼容改写；声明集中在 Provider 类文件里，具体行为全部在 `src/providers/compatibility/`。

| 入口 | 使用方 | 说明 |
| --- | --- | --- |
| `applyAnthropicMessagesCompatibility` | `buildAnthropicUpstreamBody` | 对 Anthropic Messages 请求体统一执行 thinking 归一化，再按 `anthropicMessages` 档案依次启用 Claude Code 前缀投影、对话中途工具变更降级、thinking 历史回显。 |
| `applyResponsesCompatibility` | `DeepSeekProvider.transformResponsesRequest` | 按 `responses.reasoningHistoryEcho` 决定是否给当前轮补 reasoning 占位。 |
| `applyChatCompletionsCompatibility` | `DeepSeekProvider`、`MiMoProvider`、`MiMoOpenAIProvider` 的 `transformRequest` | 按 `chatCompletions` 档案启用 role 降低、强制 `tool_choice` 时关闭 thinking、`toolu_` id 前缀剥离、`max_completion_tokens` 改名。 |
| `DeepSeekReasoningReplay.ts` | Router / `/v1/messages` 的错误重试 | 收到「thinking/reasoning 必须回显」的 400 时关闭思考重试一次；由错误内容触发，不是配置开关。 |

`normalizeAnthropicThinking` 不依赖 Provider 档案：它按模型目录的 `supports_adaptive_thinking`、
`supports_output_config`、`supports_reasoning` 等能力决定是否为旧 Claude 模型改写 thinking/effort。
旧模型仍需要它；模型目录更新后对应分支自然不再命中。

## 当前规则与复查

以下为 2026-12-17 复查的结论。新增规则要写清触发条件与删除条件；每次复查直接更新此表。

| 规则 | 启用出口 | 依据 / 现状 | 删除条件 |
| --- | --- | --- | --- |
| Anthropic thinking 能力归一化（`AnthropicThinkingCompatibility.ts`） | 按模型目录，不限 Provider | 旧 Claude 模型不支持 adaptive thinking 或高强度 effort；能力表仍有这类模型。adaptive/effort 分支只对 `litellm_provider=anthropic` 的目录条目生效；`drop_params` 的采样参数移除按能力表独立判断。 | 对应旧模型全部离开部署与模型目录，且 `supports_adaptive_thinking=false` 的 Anthropic 条目不再被使用。 |
| Anthropic thinking 历史回显（`deepseekAnthropicHistory.ts`） | `deepseek.anthropicMessages.thinkingHistoryEcho` | 2026-12-03 生产 `ac8491a7` 因缺 thinking 回显被 400 拒绝；2026-12-04 探针确认缺 thinking 400、补空 thinking 200、disabled 200。2026-12-17 DeepSeek Anthropic 文档仍要求工具轮回传 thinking。 | 上游文档允许省略，或去掉占位后回放探针 200。 |
| Claude Code 计费块前缀投影（`DeepSeekAnthropicCache.ts`） | `deepseek.anthropicMessages.claudeCodePrefixProjection` | Claude Code 的 `x-anthropic-billing-header` 含每请求变化的 `cch`，排在 system 首位会打断 DeepSeek 自动缓存的前缀匹配；投影只作用于选中的 DeepSeek 尝试。 | DeepSeek 自动缓存不再把该块计入前缀，或两轮不同 `cch` 的探针都命中缓存。 |
| 对话中途工具变更 — DeepSeek（`AnthropicToolChanges.ts`） | `deepseek.anthropicMessages.toolChanges = "reference"` | 2026-12-17 生产 `7ad8bf47` 的 `/v1/messages`：`messages[662]` 内联 `tool_definition` 在 DeepSeek 返回 422 `unknown variant tool_definition, expected tool_reference`。DeepSeek 文档只接受引用顶层 `tools` 的 `tool_reference`，不接受内联定义与 `tool_removal`；`deepseek-flash` 支持 `defer_loading`。提升的定义带 `defer_loading` 时去掉 `cache_control`，避免两者不能同时使用。 | DeepSeek 端点接受内联 `tool_definition` 后删除；`tool_removal` 被支持后单独恢复。 |
| 对话中途工具变更 — MiniMax（`AnthropicToolChanges.ts`） | `minimax.anthropicMessages.toolChanges = "strip"` | 同一生产请求在 MiniMax 返回 400 `unsupported content type 'tool_addition'`，该端点完全不接受变更块。 | MiniMax 文档与探针确认支持 `tool_addition` 后删除。 |
| DeepSeek Responses reasoning 回显（`deepseekResponsesHistory.ts`） | `deepseek.responses.reasoningHistoryEcho` | 2026-11-05/06 生产请求与 31 次探针确认：停在工具循环里的 Responses 请求，当前轮缺非空 reasoning item 会 400。 | 上游不再校验回显，或去掉占位后探针 200。 |
| 回显拒绝后的 thinking 降级重试（`DeepSeekReasoningReplay.ts`） | 错误文本命中且请求仍有 thinking/reasoning 可关闭 | 2026-12-04 探针确认 `thinking: disabled` 可接受；作为占位之外的最后兜底，代价是这一次回答没有思考。 | 上游不再以 「must be passed back」拒绝，或占位已保证全部合法历史通过且线上不再出现该 400。 |
| DeepSeek `developer` → `system` | `deepseek.chatCompletions.developerRoleToSystem` | DeepSeek Chat API 的 message role 只有 system/user/assistant/tool；OpenAI 的 developer 结构等价。2026-12-17 文档仍无 developer。 | DeepSeek 文档接受 `developer`，或实测原样转发 200。 |
| DeepSeek 强制 `tool_choice` 时关闭 thinking | `deepseek.chatCompletions.disableThinkingForForcedToolChoice` | 2026-12-17 DeepSeek Chat 文档：thinking 模式只拒绝 `required` 与指定具体工具，关闭 thinking 后可用。`auto`/`none` 合法，**不再**连带关闭 thinking。 | 上游在 thinking 模式接受 `required`/指定工具后删除。 |
| MiMo 去掉 tool_call id 的 `toolu_` 前缀 | `mimo.chatCompletions.stripToolUseIdPrefix` | 只有本地经验注释，无公开文档或生产探针；本轮未找到可证明不再需要的证据，保留。 | 用 MiMo 端点做带/不带 `toolu_` 前缀的对照探针均 200，或拿到官方说明后删除。 |
| MiMo 国际区 `max_completion_tokens` → `max_tokens` | `mimo_global.chatCompletions.mapMaxCompletionTokensToMaxTokens` | Provider 注释称上游不支持前者；该改名是参数名等价替换（两者同时存在时保留较大值）。 | MiMo 端点接受 `max_completion_tokens` 后删除。 |

## 新增与清理

1. 先记录上游缺口证据（生产请求 id、上游文档或探针结果），再加规则。
2. 在 `src/types/upstreamCompatibility.ts` 加字段，在对应 Provider 的
   `upstreamRequestCompatibility()` 中启用，行为写进 `src/providers/compatibility/` 并通过
   该模块的入口函数调用；不要在端点直接调用具体规则。
3. 同步本表与测试。每次上游升级后先看能否删除声明：删声明比加例外优先。规则只作用于命中的
   出口，未声明的出口不复制、不改写。

外部参考：Anthropic Messages 能力（含 mid-conversation tools）见
[Claude 文档](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages)；
DeepSeek 的 Anthropic 兼容与 Chat Completions 文档见
[Anthropic API](https://api-docs.deepseek.com/zh-cn/guides/anthropic_api/) 与
[Chat API](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion)。
