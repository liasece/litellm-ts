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
| `applyAnthropicMessagesCompatibility` | `buildAnthropicUpstreamBody` | 对 Anthropic Messages 请求体统一执行 thinking 归一化，再按 `anthropicMessages` 档案依次启用对话中途工具变更降级、thinking 历史回显。 |
| `applyResponsesCompatibility` | `DeepSeekProvider`、`VllmProvider` 的 `transformResponsesRequest` | 按 `responses` 档案依次启用加密推理块剥离（`stripEncryptedReasoning`）与 reasoning 占位回填（`reasoningHistoryEcho`）。 |
| `applyChatCompletionsCompatibility` | `DeepSeekProvider`、`MiMoProvider`、`MiMoOpenAIProvider` 的 `transformRequest` | 按 `chatCompletions` 档案启用 `toolu_` id 前缀剥离、`max_completion_tokens` 改名。 |
| `DeepSeekReasoningReplay.ts` | Router / `/v1/messages` 的错误重试 | 收到「thinking/reasoning 必须回显」或上游模板拒绝 `thinking` 内容片段（如 `Unexpected content part type thinking`）的 400 时关闭思考重试一次；由错误内容触发，不是配置开关。 |

`normalizeAnthropicThinking` 不依赖 Provider 档案：它按模型目录的 `supports_adaptive_thinking`、
`supports_output_config`、`supports_reasoning` 等能力决定是否为旧 Claude 模型改写 thinking/effort。
旧模型仍需要它；模型目录更新后对应分支自然不再命中。

## 当前规则与复查

以下为 2026-12-17 复查、2026-12-23 增补 vLLM 规则的结论。新增规则要写清触发条件与删除条件；每次复查直接更新此表。

| 规则 | 启用出口 | 依据 / 现状 | 删除条件 |
| --- | --- | --- | --- |
| Anthropic thinking 能力归一化（`AnthropicThinkingCompatibility.ts`） | 按模型目录，不限 Provider | 旧 Claude 模型不支持 adaptive thinking 或高强度 effort；能力表仍有这类模型。adaptive/effort 分支只对 `litellm_provider=anthropic` 的目录条目生效；`drop_params` 的采样参数移除按能力表独立判断。 | 对应旧模型全部离开部署与模型目录，且 `supports_adaptive_thinking=false` 的 Anthropic 条目不再被使用。 |
| Anthropic thinking 历史回显（`deepseekAnthropicHistory.ts`） | `deepseek.anthropicMessages.thinkingHistoryEcho` | 2026-12-03 生产 `ac8491a7` 因缺 thinking 回显被 400 拒绝；2026-12-04 探针确认缺 thinking 400、补空 thinking 200、disabled 200。2026-12-17 再探：原样 400 `b213e170-f3a9-43ab-8e55-80e368c1cbf1`，补占位后 200。 | 上游文档允许省略，或去掉占位后回放探针 200。 |
| 对话中途工具变更 — DeepSeek（`AnthropicToolChanges.ts`） | `deepseek.anthropicMessages.toolChanges = "reference"` | 2026-12-17 生产 `7ad8bf47` 的 `/v1/messages`：`messages[662]` 内联 `tool_definition` 在 DeepSeek 返回 422 `unknown variant tool_definition, expected tool_reference`。同日再探：内联定义仍 422（`c57ce00f-e4b1-4e8e-9d66-6ccedddb8a3e`），`tool_removal` 仍 422（`18a47529-7fc6-4543-913e-6b39ad3030be`）。DeepSeek 文档只接受引用顶层 `tools` 的 `tool_reference`，不接受内联定义与 `tool_removal`；`deepseek-flash` 支持 `defer_loading`。提升的定义带 `defer_loading` 时去掉 `cache_control`，避免两者不能同时使用。 | DeepSeek 端点接受内联 `tool_definition` 后删除；`tool_removal` 被支持后单独恢复。 |
| 对话中途工具变更 — MiniMax（`AnthropicToolChanges.ts`） | `minimax.anthropicMessages.toolChanges = "strip"` | 同一生产请求在 MiniMax 返回 400 `unsupported content type 'tool_addition'`，该端点完全不接受变更块；2026-12-17 再探 `tool_addition` / `tool_removal` 仍为 400（错误码 2013），未取得对照 200（账号配额当时已 429）。 | MiniMax 文档与探针确认支持 `tool_addition` 后删除。 |
| DeepSeek Responses reasoning 回显（`deepseekResponsesHistory.ts`） | `deepseek.responses.reasoningHistoryEcho` | 2026-11-05/06 生产请求与 31 次探针确认：停在工具循环里的 Responses 请求，当前轮缺非空 reasoning item 会 400；2026-12-17 再探原样仍 400（`c0a01c2e-de32-468f-9f31-45159ada4f57`），在正确位置补占位后 200。 | 上游不再校验回显，或去掉占位后探针 200。 |
| Responses 加密推理块剥离（`EncryptedReasoningReplay.ts`） | `vllm.responses.stripEncryptedReasoning` | 加密推理块只有产它的上游能解密，vLLM 的 Responses 实现一条都不接受。2026-12-23 生产 `54f5a15d-518e-4631-8b3a-36f946c55333`：`free` 首跳 `qwen4-35b-a3b` 返回 400 `Encrypted content is not supported. (parameter=input)` 后回退 opencode-go；该会话的历史思考内容由 opencode-go 按 `include: ["reasoning.encrypted_content"]` 产出并由 Codex 原样回放。同日直连回放：原始 body 400，只删 6 个 reasoning 项的 `encrypted_content` 后 200（输入 173,593 token，输出 16）；vLLM 的 `/v1/messages` 与 Chat 出口会忽略外来 thinking 签名，不需要改写。部署后 `free` 的真实 Codex 会话由原先「qwen4 400 → fallback」变为 qwen4 直出成功。 | vLLM 支持 OpenAI 加密推理块后删除声明：原样回放探针 200。 |
| thinking 拒绝后的降级重试（`DeepSeekReasoningReplay.ts`） | 错误文本命中回显拒绝或 `content part type thinking`，且请求仍有 thinking/reasoning 可关闭 | 2026-12-04 探针确认 `thinking: disabled` 可接受；2026-12-20 生产 `local` 的 amperegen 模板以 `Tokenization failed: Unexpected content part type thinking` 拒绝旧路径原样透传的 Anthropic 请求体，加入同一降级触发。作为协议翻译与占位之外的最后兜底，代价是这一次回答没有思考。 | 上游不再以「must be passed back」或 thinking 内容片段类型拒绝，或协议翻译与占位已覆盖全部合法请求且线上不再出现这两类 400。 |
| MiMo 去掉 tool_call id 的 `toolu_` 前缀 | `mimo.chatCompletions.stripToolUseIdPrefix` | 只有本地经验注释，无公开文档或生产探针；2026-12-17 试图用现有中国区 MiMo 凭据直连国际区 OpenAI 端点返回 401，无法做有效对照，保留。 | 用 MiMo 端点做带/不带 `toolu_` 前缀的对照探针均 200，或拿到官方说明后删除。 |
| MiMo 国际区 `max_completion_tokens` → `max_tokens` | `mimo_global.chatCompletions.mapMaxCompletionTokensToMaxTokens` | Provider 注释称上游不支持前者；该改名是参数名等价替换（两者同时存在时保留较大值）。2026-12-17 国际区端点凭据不可用（401），未完成有效对照，保留。 | MiMo 端点接受 `max_completion_tokens` 后删除。 |

### 2026-12-17 消融记录

按每条规则的删除条件做「原样请求 vs 兼容后请求」的单变量对照；只有原样也被上游接受的规则才删除。
探针直连供应商端点，记录日期、模型、HTTP 状态与 usage，不把凭据写入文档。

| 已删除规则 | 对照结果（2026-12-17，`deepseek-v4-flash`） |
| --- | --- |
| Claude Code 计费块前缀投影 | 同一 system（约 3253 输入 token）连续请求：首个 `cch=10caf` 200 且 `cache_read=0`；相同 `cch` 第二次 200 且 `cache_read=3072`；改 `cch=210af` 仍 200 且 `cache_read=3072`；带 `cache_control: ephemeral` 的 2560 token 变体在改 `cch`、去掉 marker 后同样命中。上游自动缓存已不因该块或临时 marker 改前缀，删除 `DeepSeekAnthropicCache.ts`、声明、调用和测试。 |
| DeepSeek `developer` → `system` | 原样发送 `developer` role 200（输入 36 token）；同样的指令用 `system` 200（输入 36）。角色结构已被接受，删除字段、分支与测试。 |
| DeepSeek 强制 `tool_choice` 时关闭 thinking | `thinking: {type:"enabled"}` 下，原样 `tool_choice:"required"` 200、指定 function tool 200；兼容后的 `thinking: disabled` 对照也 200。上游已接受思考和强制选择并存，删除字段、分支与测试；`auto`/`none` 不再被连带修改。 |

同日复验但仍需要的规则：DeepSeek Anthropic thinking 回显（原样 400，补空 thinking 200）、
DeepSeek Responses reasoning 回显（原样 400，正确位置补占位 200）、DeepSeek 对话中途工具
内联定义与 removal（原样均 422）、MiniMax 对话中途工具块（原样均 400）。MiMo 国际区凭据
在现有部署中不可用，无法进行有效探针，相关两条规则保持原样。

## 新增与清理

1. 先记录上游缺口证据（生产请求 id、上游文档或探针结果），再加规则。
2. 在 `src/types/upstreamCompatibility.ts` 加字段，在对应 Provider 的
   `upstreamRequestCompatibility()` 中启用，行为写进 `src/providers/compatibility/` 并通过
   该模块的入口函数调用；不要在端点直接调用具体规则。
3. 同步本表与测试。每次上游升级后先看能否删除声明：删声明比加例外优先。规则只作用于命中的
   出口，未声明的出口不复制、不改写。消融时保留一份只差该规则的直连对照，记录日期、模型、
   状态/错误与必要的 usage；若对应凭据无法访问目标端点，写明 401/配额等具体阻塞并保留规则。

外部参考：Anthropic Messages 能力（含 mid-conversation tools）见
[Claude 文档](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages)；
DeepSeek 的 Anthropic 兼容与 Chat Completions 文档见
[Anthropic API](https://api-docs.deepseek.com/zh-cn/guides/anthropic_api/) 与
[Chat API](https://api-docs.deepseek.com/zh-cn/api/create-chat-completion)。
