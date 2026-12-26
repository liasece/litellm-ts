# 订阅运行时（进程内）

订阅 Provider 在 LiteLLM 进程内执行。代码位置：`src/subscriptions/native/`。

## 结构

- `accountStore.ts`：账号仓库，正文与有效性都在数据库（`LiteLLM_SubscriptionAccount`）；ID 为 `sha256(source + "\0" + key)` 前 16 位（沿用旧 `auth_index`，额度接口与书签不变）。首次启动时导入 `CLIPROXY_RUNTIME_ROOT/auths` 与 `.trash` 的旧 JSON，完成后不再扫描或写回账号文件（永久删除时例外，见下）。
- `scheduler.ts`：会话亲和 + priority 分层 + 平滑加权轮询（或按别名传入的 `least-recently-used`）；权重 0 暂停调度，账号列表来自 `accountStore`。
  别名层声明的目标分配规则经请求上下文传到 `bridge.ts`，再作为 `select` 的最后一个参数进入调度：
  `least-recently-used` 选最久没有被用过的账号，`balanced` 沿用平滑加权轮询。这样同一个免费模型
  既能在多个目标之间分摊，也能在目标后面的多个账号之间分摊，不会出现「目标换了、账号仍固定在第一个」。
  冷却和处置按失败语义分类（`failure.ts` 的 `classifyUpstreamFailure`）：凭据失效与额度耗尽记在账号上
  （换模型也不会好，整账号避开）；模型权限（403，如套餐权益结束或地区限制）、限流、上游故障只记在
  「账号 + 上游模型」上（同账号其他模型不受影响）。额度耗尽冷却默认 30 分钟，上游错误里带重置时间时
  按重置时间冷却（上限 24 小时）。分类依次看额度耗尽文案、适配器对结构化错误体的 `classifyFailure`
  结果、状态码兜底（401 凭据、402 额度、403 权限、429 限流、408/5xx 上游、其余请求错误）——403 不再
  默认是凭据问题；CommandCode 的 403 `permission_error`（免费模型窗口结束）只冷却该模型，不刷新凭据、
  不换账号，直接交回路由层让别名或 fallback 链换模型。
  选号顺序：从未失败过的账号优先；所有账号都失败过时，按「失败时间从远到近」挑，
  最近失败的账号最后才试。同组内再按 priority、会话亲和与加权轮询分散，不会把流量压死在一个账号上。
  会话亲和只在当前候选池内生效——把会话钉在刚失败过的账号上正是要避免的行为。
   未命中亲和的新会话还会先按消耗优先级的分档分组（见 `quota/consumptionPriority.ts`），优先落在分档更高的账号组里，组内再按权重/LRU 分摊；分档只在错误史与冷却分组之后生效，不会把刚失败过的账号凭高分数提回前面。
- `quota/QuotaAvailability.ts`：额度闸门。额度确定用尽（窗口剩余 0 且有未来重置时间）的账号
  不参与调度，直到重置时间；`SubscriptionRuntimeManager` 每 5 分钟串行刷新各账号额度快照，
  失败不动已有状态；全部账号被挡住时兜底放行一个并告警，避免额度接口抖动打挂整个模型。
- `quota/consumptionPriority.ts`：消耗优先级。动机是有些账号额度很多却来不及消耗，窗口重置时
  剩余额度直接作废。它从额度快照为每个账号算一个 0..100 的分数——分数由**瓶颈窗口**（最紧的
  一块额度窗口）决定：瓶颈剩余额度越多、瓶颈越临近重置越高（紧迫度在距重置 24 小时内线性
  衰减；多块并列最紧时紧迫度取最高的一块），宽裕窗口不替瓶颈抬分——与额度闸门「任一窗口用尽
  即拦」同口径。首版曾用「最宽裕窗口 + 全窗口最大 stake」的口径，2026-12-25 生产上对
  CommandCode 饱和：五小时窗口人人接近满额且都在一小时内重置，每个账号都触顶 100，真正拉开
  差距的月度窗口（18%..98%）不可见；改瓶颈口径后账号间重新可分。没有额度窗口数据的账号没有
  分数，按中档（中性）参与调度——不知道不等于差，也不值得优先。`SubscriptionRuntimeManager`
  在周期额度刷新与账号卡片手动查询两条路径上喂快照，调度器通过 `consumptionBand` 钩子读分档：
  **新会话（未命中亲和）优先落在分档最小的账号组里**，同组内仍按平滑加权轮询或 LRU 分摊并发，
  会话亲和与冷却分组语义不变；高组被冷却或额度挡住时自然落到下一组。分数只在进程内，重启后由
  启动时的首轮额度刷新重建，不落盘。管理面 `GET /subscriptions/accounts` 的每个账号带
  `consumption_priority`（分数，无数据为 null），账号表据此显示一列。
- `quota/accountStatePersistence.ts` + `LiteLLM_SubscriptionAccountState`：最近失败时间与额度耗尽
  截止时间落盘，启动时恢复，重启后不必再用真实失败重新探路。
- `quota/quotaSnapshotPersistence.ts` + `LiteLLM_SubscriptionQuotaSnapshot`：最近一次额度快照
  （窗口、余额、套餐、订阅状态与抓取时间，与额度接口响应同形）按账号整体落盘。周期刷新的同一份
  事实写进这张表，`GET /subscriptions/accounts/:id/quota` 缺省读取存量快照立即返回，配额页打开与
  轮询不再逐账号等上游；只有带 `refresh=true` 的手动刷新穿透上游并覆盖存量。读取时校验 payload
  形状，损坏当作没有快照回落真实上游；落盘失败只记日志，不影响调度与本次查询。
- `bridge.ts`：解析 `litellm-subscription://<source>/<operation>`，选择账号、刷新凭据、按入口/上游协议翻译请求与响应；流式响应通过有状态 translator 转换。失败是否换号按语义类别和操作区分：对话类换可恢复失败的账号；图片、视频与语音只换上游在开工前明确拒绝的 `credential`/`quota`/`rate_limit`，因为 `upstream`（5xx 或 408）时生成任务可能已经创建并计费。`permission` 与 `request` 两类不换号。判定集中在 `isAccountRetryable(operation, kind)`，新增操作时先想清楚重试的副作用再决定是否加进 `ACCOUNT_RETRY_OPERATIONS`。
- `providers/`：九家 Provider 适配器（Codex、Claude、Kimi、Antigravity、xAI、CommandCode、OpenCode Go、DevEco Code、OpenKodo），负责路由、上游 URL/头、协议特化、目录与额度。
- 协议转换不在这里：桥接只决定「入口协议 → 上游协议」这条边，转换器在 `src/protocol/pairs/<inbound>-to-<wire>/`，每条有向边一份（请求、响应、流各一个文件），派发在 `src/protocol/translate.ts`；同协议直通只改写模型名。这里不设中间协议，读任意一对协议的行为不需要同时理解另外两种协议。以下跨协议语义由转换器负责：字段不保证一一对应，Anthropic 的 `output_config.format` 没有名称，转成 Responses 时由编码器补默认 `text.format.name`（`structured_output`），否则上游按缺参拒绝（Codex 报 `Missing required parameter: 'text.format.name'`）。Chat Completions 的 `response_format.json_schema.name` 同样必填：Anthropic 的 `output_config.format` 与 Gemini 的 `responseSchema` 都没有名称，转成 chat 时由编码器补默认名称 `structured_output`，否则 OpenAI 兼容上游按缺参拒绝（OpenCode Go 报 `missing field \`name\``）。`strict`在 Responses 里省略即视为严格模式，而严格模式要求每个对象节点把属性列全并显式`additionalProperties: false`；调用方多不写 `strict`，所以编码器按 schema 形态判定：可满足就显式 `true`，否则发 `false`并保留原 schema，避免宽松 schema 被上游以`Invalid schema for response_format`拒掉。这里不替调用方改写 schema（那会把可选字段变成必填，改掉语义），显式`strict: true`也照原样保留。另外`user`是 OpenAI 的字段，上限 64 字符：Anthropic 入口把`device_id/account_uuid/session_id`打包进`metadata.user_id`，编码器会截断后才外发，并从其中的 `session_id`取会话标识作`prompt_cache_key`（`user_id` 指人不指会话，直接拿它做缓存键会让同一用户的并行会话互撞）。
- `SubscriptionRuntimeManager.ts`：设置、账号、OAuth、目录、额度、日志与管理 API 的后端；管理面展示账号 `status`/`last_error`/`refresh_failures` 与最近限流快照。初始化时注册 `SubscriptionDispatch` 处理器。
- `SubscriptionSpecialEndpoints.ts`：Responses compact、alpha search、xAI 视频/语音、Gemini generate/countTokens 等非标准路径；成功请求按 deployment 写入 SpendLogs。
- `upstream/`：上游模型元信息的持久弱缓存，详见下节。
- `SubscriptionResponsesWebSocket.ts`：`/v1/responses` 与 `/backend-api/codex/responses` 的 WebSocket 入口，把每轮 `response.create` 还原成 HTTP SSE，逐轮重新鉴权并记账；成功的轮次记 usage，失败的轮次记 `status=failure` 与上游错误（此前失败轮次不落日志）。

## 上游方言

订阅上游并不总是原样说四种官方协议，所以这里把「某家供应商实际在说的某种官方协议」单独叫作方言（dialect）。方言有名字（`<source>.<base>`）和一个官方 `base` 协议；客户端看到的仍然只有官方协议。

三条规则：

- 适配器的 `route()` 返回 `SubscriptionDialect`，不直接返回协议名。方言由 `src/subscriptions/native/providers/dialects.ts` 的 `providerDialect(source, base, hooks)` 生成，名字固定成 `<source>.<base>`，同一家供应商的多种路由（OpenCode 按模型分别走 chat、messages、responses）在日志与测试里可以分辨。
- 方言只做一个方向的特化，方向写在类型上：请求方向由适配器的计划构造负责（`build()` 及其 `*Plan` 助手），因为 URL、请求头与凭据绑在一起，单独抽出来只会多一层间接；响应方向作为方言的钩子声明，桥接层在按 `base` 翻译之前调 `unwrapResponse` / `unwrapEvent` 拆信封或改字段，翻译之后调 `patchResponse` / `patchEvent` 还原被拍平的工具名、补思考文本。
- 方言不新增 `pairs` 有向边，也不许协议层认识供应商。`src/protocol/ProtocolBoundary.test.ts` 保证 `src/protocol/**` 只引用自己目录内的模块。

桥接层按 `dialect.base` 选转换器，并把整个方言对象写进上游计划的 `dialect` 字段，响应方向的四个钩子都从计划里取，因此没有钩子的方言在协议相同时可以直接透传；`plan.protocol` 与 `dialect.base` 不一致时记一条告警，因为响应方向已经按 base 定好，此时再换协议只会把错误推得更远。

| Provider    | 方言名                                                                | base                 | 该方言的特化                                                                            |
| ----------- | --------------------------------------------------------------------- | -------------------- | --------------------------------------------------------------------------------------- |
| Codex       | `codex.responses`                                                     | responses            | developer 指令、`store: false`、加密推理内容回放                                        |
| Claude      | `claude.messages`、`claude.<inbound>`（count_tokens 与 compact 透传） | messages / 入口协议  | cch 签名、`metadata.user_id` 打包会话                                                   |
| Kimi        | `kimi.<inbound>`（count_tokens 固定 messages）                        | 入口协议             | thinking 参数、UUID 形式的签名                                                          |
| Antigravity | `antigravity.gemini`                                                  | gemini               | Cloud Code `v1internal` 信封与 `response` 解包，`thinkingLevel`、`thoughtSignature`     |
| xAI         | `xai.responses`                                                       | responses            | `encrypted_content` 回放，只接 Responses                                                |
| CommandCode | `commandcode.chat`、`commandcode.messages`、`commandcode.responses`   | 模型元信息声明的协议 | 工具表单化、响应补 reasoning、`CommandCode-Session-Id` 会话头                           |
| OpenCode Go | `opencode-go.chat`、`opencode-go.messages`、`opencode-go.responses`   | 模型元信息声明的协议 | `x-opencode-session` 会话头、按模型挑端点                                               |
| DevEco Code | `deveco.chat`                                                         | chat                 | 华为会话/任务头、思考开关、HTTP 200 错误体改写                                          |
| OpenKodo    | `openkodo.chat`、`openkodo.messages`、`openkodo.responses`            | 模型元信息声明的协议 | 模型 ID 改写、`developer`→`system`、Messages 补 `max_tokens`                            |

CommandCode 的端点按上游 `/models` 条目自带的 `supported_endpoints` 选择，规则在 `subscriptions/native/commandcodeEndpoints.ts`，目录解析、上游元信息（`metadata.protocol`）与请求侧 `route()` 三处共用。多协议按 responses → messages → chat 取值，保留 responses 以承载 namespace 工具与思考摘要；条目没有声明时才按名称兜底（Claude 走 messages、其余 responses）。2026-12-23 修复前只按名称路由，`stealth/crux-alpha:free` 这类「仅 `/chat/completions`」的条目（目录中占 20/118）会被送去 `/responses` 并收到上游 400 `Model ... is not available on this endpoint`。

CommandCode Provider API 自 2026-12-23 00:00 UTC 起要求 GOAT、Pro、Max 套餐的对话请求带 `CommandCode-Session-Id`；缺失会返回 400 `session_id_required`，且请求不计费。适配器发送桥接层解析出的会话 ID，既接受上游文档列出的客户端会话头，也接受请求体会话字段、metadata 与首条用户消息摘要；实际头值必须由 1..256 个可打印 ASCII 字符组成，否则改用会话键的 SHA-256，保证同一会话仍得到稳定且合法的值。MOAT API 的 `/inference/v1` 不要求该头。

## DevEco Code 的登录与协议

DevEco Code 是华为的订阅套餐，模型目录按账号下发，网关不维护静态模型表。它的登录不是标准 OAuth：华为登录页完成后只把 `tempToken` POST 到本机回环地址的 10101 端口（页面写 `localhost`，助手监听 `127.0.0.1`），生产网关收不到这个地址。所以登录会话展示一条命令，用户在本机运行零依赖的 `ui/litellm-dashboard/public/deveco-login-helper.mjs` 接住回调。`tempToken` 绑定登录时的出口 IP，生产网关直接换取会失败，因此助手先在本机调用华为的 `temptoken/check` 换成 30 天有效的 JWT，再打印 `tempToken=<JWT>&siteId=1&code=...` 让用户粘贴回 Dashboard；本机换取失败时仍输出原始 `tempToken` 作为回退。网关识别出 JWT 后直接用它换 30 分钟有效的 access token，否则再尝试用 `tempToken` 换取 JWT。JWT 是长期凭据，刷新时不需要 refresh token，只要带同一个 JWT 请求 `jwToken/check` 并把 `refresh` 设为 `true`。

登录输出里的 `{origin}` 由 Dashboard 替换成当前页面来源，因为后端不知道用户从哪个地址打开页面。用户必须先在本机用 DevEco Code 登录并同意华为的产品协议；网关读不到用户本机的协议状态，不能替用户确认，文档与登录提示只能明确要求。账号还必须是大陆实名认证的华为账号，非 CN 账号在登录校验时就会被拒绝。

对话请求有两条固定路径：流式走 `/sse/codeGenie/maas/v2/chat/completions` 并要求 `Accept: text/event-stream`，非流式走 `/sse/codeGenie/maas/v2/no-stream/chat/completions` 并要求 `Accept: application/json`，两者混用会得到 406。适配器每次请求带 `Chat-Id`、`Session-Id`、`x-deveco-session`、`x-deveco-task` 与客户端版本头；会话 ID 从桥接层会话键派生，任务 ID 由「会话、用户消息数量与最后一条用户消息内容」派生，因此同一回合的工具步骤复用同一个任务，而连续说「继续」的新回合不会复用。推理模型请求体带 `thinking: { type: "enabled" }`，思考档位优先用调用方值，不在账号目录的合法档位里时用目录默认值。

上游会用 HTTP 200 返回 `errorCode`（例如 4016 表示登录失效），不会用 401。方言的 `validateResponse` 在桥接层判断成功前把这种响应改写成真实状态码，否则调度器会把失败记成成功，账号既不冷却也不换号。响应结束或调用方取消后，适配器尽力调用一次 `exitSessionQueue` 退出上游队列；失败只记日志，不影响已经完成的响应。

模型目录来自账号级 `GET /codeGenie/modelConfig`，解析时排除 `task_default_model_map.blacklist`、按 `model_id` 去重，并保留上游的大小写。请求前必须按当前账号目录校验模型：上游对未知模型会静默回落到 `deepseek-v4-flash`，把「模型是否存在」交给上游会让计费与日志记错模型。目录不可用时只允许内置的 `DeepSeek-V4.1-Flash-1017` 与 `GLM-5.3` 两个回退项通过。

账号积分的查询入口是 `/codeGenie/credit/query`；账号未开通积分时，适配器改用 `/sse/codeGenie/queryUsageQuota` 的小时/周/月窗口。当前上游把同一份小时额度按模型名重复写进 `usage`，所以只取第一个桶计算窗口，并把该桶的 `used` 与 `total` 作为「Hourly 免费额度」的 tokens 余额展示，不能把各模型键相加。`nextResetTime` 是不带时区的 UTC 时间，官方 CLI 和适配器都补 `Z` 后解析，不能按网关本地时区解释。

## Antigravity 的客户端身份

Cloud Code 把请求当成官方客户端的私有协议来校验，所以 Antigravity 适配器除了套 `v1internal` 信封，还要在几个容易露馅的地方跟官方客户端保持一致。这些细节集中在 `providers/antigravity.ts`、`providers/antigravityPayloadOrder.ts` 与 `auth/antigravityVersion.ts`。

- 版本号从官方 Hub 更新清单动态拉：`auth/antigravityVersion.ts` 在运行时启动阶段拉一次 `version:`，缓存 6 小时，请求路径只读内存值并在过期后顺便续期。清单里的版本必须能在 `ANTIGRAVITY_HUB_CHANGELISTS` 里查到配套 changelist 才会上报，否则退回「已映射的最高版本 + 它的 CL」，因为 changelist 属于具体构建，新版本配旧 CL 比版本落后更像伪造。Google 发布新构建后补一行映射即可，不用改代码。账号上的 `user_agent` 仍然优先，可以用它钉住某个已验证的版本。
- 请求体按官方字段顺序序列化：`orderAntigravityPayload` 在信封、`request`、`contents`/`parts`、工具声明与 schema 上按固定键序重排，表外的键排在已知键之后。工具调用参数、`properties` 与 `$defs` 只递归不重排，因为那里的键序是用户数据。这样同一个对话每次发出去的字节形态一致，不会因为翻译器与 schema 清洗的插入顺序而漂移。
- 生成类请求体按需 gzip：超过 1 KB 且压缩确有收益时压成 gzip，并带上 `Content-Encoding: gzip`；小请求体不压，因为压了反而多一层特征。计划的 `logBody` 保留明文，日志与排障读不到压缩字节。上游若回 415，桥接层用同一份请求的明文重放一次，编码协商失败不该变成推理失败。
- 原生头透传：只放行 `X-Goog-Request-Reason` 与 `X-Vertex-AI-LLM-Shared-Request-Type`，值里带换行的一律丢弃。这两个头是官方客户端会带的请求来源标记，其余下游头不进来。
- `TOS_VIOLATION` 即停用账号：适配器的 `suspendedReason` 从 400/403 的错误体里识别 `TOS_VIOLATION`、`TOS_VIOLATION_CONTACT_SUPPORT`、`WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT`，桥接层在凭据刷新分支之前拦下它，写入 `disabled: true` 与 `disabled (upstream suspension)`，然后换下一个账号；没有别的账号就把上游的 403 原样交回。停用是终态，刷新 token 与换号都不会让它恢复，多刷一次只会白打一次上游。
- `endpoint_mode` 选择推理端点：缺省（或 `v1internal`）走 daily Cloud Code，`v1alpha`（别名 `aicode`）走 `aicode.googleapis.com` 的 `/v1alpha:*`。是否已迁移由 Google 侧决定，所以只接受账号上的显式配置，不做自动探测；`base_url` 仍然覆盖地址，但版本段跟随模式。

## OpenKodo 的协议与计价

OpenKodo 用控制台签发的 API key（`ok_live_…`，Bearer / Messages 的 `x-api-key` 均可）接入，没有 OAuth；Dashboard 的订阅页与 OpenCode Go 共用加密保存的 key 表单（`/subscriptions/openkodo/keys`）。同一把 key 同时提供 OpenAI Chat Completions、OpenAI Responses 与 Anthropic Messages 三条兼容面。

- 协议：公开目录的 `provider` 是 `anthropic` 时走 Messages；其余模型只要 `capabilities` 含 `responses` 就走 Responses，否则走 Chat Completions。判定在 `src/subscriptions/native/openkodoProtocol.ts`，目录与上游元信息解析共用它；元信息还没到时才按模型名前缀兜底。`build()` 去掉 `openkodo/` 前缀、把 `developer` 角色改成 `system`、Messages 缺 `max_tokens` 时补 4096，并用通用的 `normalizeToolNames` 兜住过长或非安全工具名。
- 目录：账号目录 `GET /v1/models` 决定这个 key 可用的模型，公开目录 `GET /api/public/models` 补价格、厂商、能力与协议。公开目录的 `id` 是 UUID，真正的模型 ID 在 `code`；没有账号或账号目录失败时回退公开目录，两者都失败才用内置回退项。只承接 `kind=chat` 且未停用、未标记即将上线的条目，图片、视频等非对话模型不进入目录。
- 额度：`GET /api/plugin/usage` 的三组 `*_used_pct`（5 小时 rolling、7 天 weekly、月度 plan）映射成百分比窗口，旧服务端缺百分比时从微美元字段现算。429 `five_hour_credit_limit` / `weekly_credit_limit` 是账号级额度耗尽，其他 429（并发或普通限流）仍按 `rate_limit`；`email` 与 CommandCode 的 whoami 邮箱一样会回写账号的展示身份。
- 计价：公开目录的价格单位是「微美元 / 百万 token」，换算为 per-token。DeepSeek 同时发布 offpeak 价时，用 offpeak 价作为基础价，峰时倍率由标准价与 offpeak 价推出（当前为 2），峰时窗口是工作日北京时间 09:00–12:00 与 14:00–18:00，并带 2026–2027 年国务院公布的法定节假日；没有 offpeak 价的模型没有峰时规则。`high_rate_threshold_tokens` 非零的模型声明长上下文阶梯价（输入 token 严格超过阈值后整单切换到 `high_*` 单价），经 `UpstreamModelMetadata.priceTiers` 与 `CustomCostPerToken.long_context_tiers` 进入计费；只有相应基础价确实来自上游时才采用阶梯，部署手写单价优先。

## 请求链路

1. 标准端点（`/v1/chat/completions`、`/v1/messages`、`/v1/responses`、图片）选择 deployment；Gemini 客户端通过 `/v1beta/models/<model>:generateContent` 或 `:streamGenerateContent` 进入同一桥接层，`GET /v1beta/models` 返回 Antigravity 目录；Gemini 请求也按 `acompletion` 记录 SpendLogs。
2. `SubscriptionProvider` 生成 `litellm-subscription://` 请求，不携带内部 key；同时剥掉 `litellm_params` 里的部署配置（连接字段、限流与成本、`tags`、`guardrails` 等），只让协议参数进入请求体，账号与连接由 bridge 解析。严格校验的订阅上游会拒绝未知字段，例如 OpenCode Go 对 `guardrails` 返回 400 `unsupported_parameter`。
3. `ProviderRequestExecutor` 把请求交给已注册的运行时处理器。
4. `SubscriptionBridge` 选账号，`auth.ensureCredential` 刷新后重读账号行，按 `route()` 选方言，再用方言的 `base` 决定上游协议；不同协议先转换。
5. 适配器 `build()` 生成上游 URL/头/体。失败先经 `classifyUpstreamFailure` 分类：只有 `credential` 才刷新凭据并在同账号重试一次；额度耗尽（含 400 文案里的余额不足）按账号标记 exhausted 并换号；`credential`/`quota`/`rate_limit` 可换下一个账号，`upstream` 只在对话类换，`permission`/`request` 不换号。最多尝试 3 个账号，仅 chat/messages/responses/compact/alpha.search 等对话类进入常规换号预算。
   分类优先采用适配器对结构化错误体的 `classifyFailure`（如 CommandCode 的 `error.type` / `error.code`），再按状态码兜底；但额度耗尽文案先于适配器分类判断，因为 CommandCode 用 400 `invalid_request_error` 表达余额不足，若当成请求错误会让整个订阅判失败、跳过同 Provider 的其他账号。403 在适配器没有明确语义时按 `permission` 处理，不能当成凭据错误。
6. 适配器 `build()` 成功后，桥接层把实际发送的 credential 哈希与最新账号 ID 写入请求作用域。Usage 的账号归因只认这组事实；token 刷新后账号 ID 可能变化，不能沿用调用方最初选中的快照。这组事实同时写进在途行的 `upstream_account_kind/id/provider`（`ActiveRequestJournal`），所以请求还没结算时，账号卡片上的「In progress · N」入口就已经能按账号统计它属于谁，点开的侧边窗口里能看到具体几行；换账号重试会改写这三列，按钮与窗口随后跟着换。
7. 上游 JSON/SSE 经适配器钩子与协议 translator 回到入口协议；Codex 的 SSE 可能不带 `Content-Type`，桥接层以流式计划和入口流式请求共同判定，不能只依赖响应头。`ProviderRequestExecutor` 之外的重试、fallback、冷却、spend 仍由 Router/端点负责。
8. Codex 凭据带 `use_siwc` 时，非 Codex 客户端使用嵌套 `siwc` token（`chatgpt.tokens.use.direct`），Codex 客户端固定外层 token；两层分别刷新并共用同一账号的进程内锁。
9. 模型目录：Codex 先用静态快照（`src/data/subscription-models.json`）与内置图片模型，再用账号 token 调 `GET {base}/models?client_version=…` 补入上游刚发布的模型（10 分钟缓存，`catalog/codexCatalog.ts`）；拉取失败只回退静态快照。CommandCode / OpenCode Go 同样走上游 `/models`（`catalog/dynamicCatalog.ts`）；OpenKodo 合并账号 `/v1/models` 与公开 `/api/public/models`；DevEco Code 走账号级 `/codeGenie/modelConfig`（`catalog/devecoCatalog.ts`）。Antigravity 的静态快照只作为基底，适配器再把上游元信息服务已经缓存、快照里还没有的模型追加进来（`providers/antigravity.ts` 的 `antigravityCatalog`），跳过账号没有资格的 `-disabled` 条目与不接受对话的 `tab_` 补全模型；其余来源仍只有静态快照。静态文件是某一时刻的快照，加新模型时不要靠手改 JSON 追新模型。

- OpenCode Go 的上游端点由模型条目自己声明：`recommended_api`（`chat-completions` / `messages` / `responses`）优先，`api` 表作为次级依据，名称前缀只在元信息尚未到达时兜底。只按名字猜家族会让上游新上架的免费模型（`hungerg-free`、`beam-free`、`iceman-contributor-free` 都没有已知前缀）被判成「不支持该模型」，整条部署随即冷却——这类 400 发生在预检，日志里只有冷却原因。判定集中在 `src/subscriptions/native/opencodeProtocol.ts`，目录与上游元信息解析共用它；声明 `systemone`、`interactions` 等非对话协议的条目（decision、embedding）仍然不承接。

## 上游模型元信息（持久弱缓存）

上游 `/models` 往往比本地目录更早知道上下文长度、输出上限、价格与能力。运行时把九家来源的模型信息抓下来，作为**模型配置的缺省值**，而不是新的真相来源。

- 九家适配器在 `src/subscriptions/native/upstream/`：OpenCode Go（`limit.context/output` + `cost.text.*` + `cost.multipliers` + `go.monthly_usage` + `capabilities`）、OpenKodo（公开目录的 `context_window`/`max_output` + 能力与思考档位 + 标准/offpeak 价 + 长上下文阶梯价）、CommandCode（`context_length`）、Codex（`context_window` + `supported_reasoning_levels`）、Claude（`/v1/models` 的可空限额 + 公开 `model-catalog.json` 的 `runtime.max_*`）、Kimi（`context_length` + 图片/推理开关）、Antigravity（Cloud Code `v1internal:fetchAvailableModels` 的 `maxTokens`/`maxOutputTokens`）、xAI（官方 API 的 `context_length` + 「USD 分 / 100M token」价格，或 CLI proxy 的 `context_window`）、DevEco Code（账号目录的 `context_window`/`output` 与思考/工具能力，单价显式写 0）。字段名与单位差异只存在于适配器；统一结构是 `UpstreamModelMetadata`。上游没给的字段保持 `undefined`，不拿静态目录冒充。
- 解析对可选字段完全宽容：缺字段、换名字、返回空列表、HTTP 错误都只影响「有没有提示信息」，不会让请求失败。
- 落库 `LiteLLM_UpstreamModelMeta`：`(source, model_id)` 主键，另有一行 `model_id='*'` 记录来源状态（`ok` / `unsupported` / `error` + 错误摘要）。正常与「上游不支持」缓存 4 小时，失败缓存 10 分钟，避免上游故障时无限重试。
- 读取永不等待上游：`get()` 先返回内存/库里的旧值，过期后在后台刷新（single-flight，同一来源并发只打一次）。目录新鲜时查不到的模型不触发回源，且同一来源 30 秒内最多回源一次——否则每次代理请求都会因为「本地没有这个模型」放大成一次上游调用。成功拉取会同时把来源状态行写回数据库，重启后据此判断是否真的需要重新拉取。启动预热 `upstream_model_info` 异步执行，不阻塞监听。
- 合并优先级：部署 `model_info` 配置 > 内置价目表 > 上游。上游只填空缺（`null`/`undefined`），已配置的值（含 `0` 与 `false`）不被覆盖；`applyUpstreamFills` 返回被填的字段名，供界面标注「来自上游」。模型编辑表单把留空的上下文/单价按「未配置」处理（写 `null` 删除键），历史上的 `0` 单价在计费侧同样视为未配置，否则上游价永远进不来。
- 峰时规则：OpenCode Go 在目录里用 `cost.multipliers` 声明加价时段（工作日的 UTC 01:00-04:00 与 06:00-10:00 翻倍），`src/subscriptions/native/upstream/peakPricing.ts` 把它翻成部署 `peak_pricing` 的形状，翻译不了（两种倍率、未知节点）就返回 `undefined` 交回配置兜底，绝不当成「上游说没有加价」。OpenKodo 的 offpeak 价与标准价、峰时窗口与法定节假日由 `/api/public/models` 的字段和官方文档声明，解析在 `upstream/openkodo.ts`。适配器上的 `peakPricingAuthority` 决定目录是否说了算：OpenCode Go、CommandCode 与 OpenKodo 置为真，因为前两者的倍率/规则是上游计费口径的一部分，后者根本不按峰谷计费；其余来源没有这项约定，仍按部署配置走，不会被目录悄悄改写。目录抓成功时以目录为准，没抓到过才退回部署配置——资料缺失不等于上游确认没有加价；缓存记录还必须带 `peakPricingEvaluated`，因为升级前落库的旧记录没解析过这项字段，误当成「确认没有加价」会让加价在缓存过期前的最长四小时里消失。CommandCode 曾经沿用别家抄来的两倍窗口，上游并不收这笔钱，账目因此虚增。
- 月度额度：OpenCode Go 的 `go.monthly_usage` 给出每个模型在各档位（`go` / `go-plus` / `go-teams`）下的月度美元上限，读进 `UpstreamModelMetadata.monthlyUsage`。这是**模型级**上限，不是账号级额度：一个账号可以同时跑多个模型，各模型的额度互不相干，所以它只用于展示模型能花多少钱，不参与账号额度卡的百分比换算。CommandCode 的 `/alpha/billing/subscriptions` 只回 `planId` 不回金额，`quota.ts` 里的套餐表（`individual-goat → GOAT 70`）仍是唯一的月度分母来源，属于兜底展示值；额度池取 `max(计划额度, 剩余 credits) + 已购`，所以计划表过时也不会把剩余额度算多。
- 订阅状态统一用 `subscription_state`（`active` / `canceling` / `canceled`）表达：CommandCode 取 `/alpha/billing/subscriptions` 的成功响应（`data: null` 或 `status` 为 `canceled` / `incomplete_expired` 是 `canceled`，`cancelAtPeriodEnd` 是 `canceling`）；OpenCode Go 取 `/console/api/go/status`（`access` 为空即 `canceled`，`cancelAtPeriodEnd` 为 `canceling`），该请求与 `/usage` 都按可选请求处理，`canceled` 时要能在 `/usage` 返回 403 的情况下仍得出结论。`active` 表示供应商没有安排到期取消，也就是会自动续期；额度卡片、上游账号配额表和账号状态列都把它显示为「自动续期」，`canceling` 显示为「到期后不续订」。已结束（`canceled`）的账号没有可用额度，运行时写 `disabled: true`、`status: disabled (subscription canceled)` 并停止调度；`canceling` 只是到期不续订，当前周期内仍可调度。运行时只把 `canceling` / `canceled` 写进账号行（`active` 清除），`active` 由额度快照直接展示；续订恢复后清除自动禁用状态并重新启用，其他原因造成的禁用保持不变。没有提供订阅状态的来源（Codex、Claude、Kimi、Antigravity、xAI、DevEco Code、OpenKodo）不展示续订状态，不能从套餐名或到期时间推断。
- 费用：`RouterSpendInfo` 在部署配置没有正价时用上游目录价（价目表只有按族名模糊匹配的启发式，与上游实际计费口径不一致时不采用；上游也没有价格才回退价目表）。因此带价目表的来源（当前是 OpenCode Go 与 OpenKodo；Codex、CommandCode、Kimi、DevEco Code 的目录只给上下文与能力）不要在模型设置里写单价：设置值与目录价是两处维护，上游调价后必然漂移。同样的道理，部署的 `model_info` 里也不保留单价副本——它和 `litellm_params` 同属「配置」，会压过上游价。单价是历史事实——上游调价、部署改价、价目表更新都不该改写旧账——所以请求发生时把「实际使用的 per-token 单价 + 每字段来源 + 当时的上游目录价与抓取时间」冻结进 `metadata.cost_breakdown.price_snapshot`；Logs 与日志详情只读这份快照，不按当前配置推断。OpenKodo 的 `priceTiers` 在请求输入 token 超过阈值时整单切换阶梯价，`resolveLongContextTier` 与 `resolvePeakMultiplier` 在同一处计费路径里叠加，快照里的 `unit_prices` 就是当时那一档的实收单价。
- 请求校验：`limits.ts` 在桥接层检查 `max_output_tokens`/`max_completion_tokens`/`max_tokens`/`maxOutputTokens` 与 Gemini 的 `generationConfig.maxOutputTokens`，超过缓存里的上游上限就把请求值改写到上限再发上游，并留一条 warn 与 `litellm_llm_output_limit_clamped_total` 计数；没有缓存时一律原样放行。改写发生在协议转换之前，入站字段名与上游字段名的差异由转换器负责。只有 `max_tokens` 被压过时，`thinking.budget_tokens` 才会跟着压到上限以下（否则 Messages 上游会因为「预算不小于 max_tokens」再回一次 400）；客户端原始请求体不改写，日志与费用仍按调用方声明的值记录。这次改写同时记一条 `output_limit:clamped` 能力标记，Logs 的 Feature 列与详情能看到压了哪些字段。
- 直连部署没有订阅上游目录：由 `src/router/OutputLimitClamp.ts` 按 `model_info.max_output_tokens` 走同一套字段改写，Router 与 Chat / Anthropic 手写派发路径在发往上游前都会调用。模型未声明上限或请求未超限时原样放行；订阅部署由桥上处理，不走直连这一层。
- 界面：`/v2/model/info` 的 `upstream_model_info`（与 `model_info` 平级，不污染 73 键契约）与 `GET /model/upstream_info?model=` 提供按模型组名取数的入口。上游图标是**来源标记**而不是资料入口：只有当前显示的值确实由上游补位（该字段在 `filled_fields` 里）时才出现——模型列表/卡片的限额与价格列、编辑表单里留空的字段、详情与浮层里的事实块；模型名、fallback、虚拟密钥、用量与速度表等取值与上游无关的位置不再挂图标。上游声明了峰时倍价与月度额度的模型，事实块会多出「峰时倍价」「月度额度」两行（`upstream_model_info` 的 `peak_pricing` / `monthly_usage` 字段），单价气泡只列四个计费单价，不混入这两项。费用位置另用请求时冻结的 `price_snapshot` 判断：只有本次单价真的来自上游才显示图标，气泡只列四个计费单价与来源，不混入上下文长度；日志详情直接铺开冻结单价，历史行没有快照时一律不显示来源标记。

## 账号与持久化

- 表 `LiteLLM_SubscriptionAccount`：`account_id`（即 `auth_index`）、`provider`、`account_key`（沿用旧 auth 文件名）、`payload`（旧 auth JSON 原文）、`trashed_at`、时间戳。**有效性只看 `trashed_at`**：为 `NULL` 才参与调度与管理面默认列表；回收站账号仍在表里，恢复就是清空该字段。
- 部分唯一索引 `(provider, account_key) WHERE trashed_at IS NULL`：同一来源同一个键最多一个有效账号；回收站里允许同名旧行，和旧 `.trash` 目录并存语义一致。`account_id` 仍按 `sha256(source + "\0" + key)` 派生，所以同一 `(source, key)` 在回收站与有效区并存会撞主键——登录与导入都先查重，不会制造这种组合。
- 一次性迁移：首次启动时 `importLegacyFiles()` 扫描旧 `auths` 目录与 `.trash`，把文件名与正文写成账号行（回收站文件名去掉 `<epochMs>-` 前缀），已存在的行跳过。完成后把 `LiteLLM_Config.subscription_account_legacy_import_state.completed` 落库；后续启动只看标记，不再扫描目录，避免已彻底删除的账号被旧文件带回来。同一个键在两边都有时按回收站导入：旧实现的设置保存会把已撤销的 key 投影回有效文件，只认目录里的文件就会让刚回收的账号复活；正文取磁盘上的最新副本，`trashed_at` 取最近一次回收时间。之后运行时不再读写账号文件；磁盘上的旧文件保留为冷备份，不再被更新。**回滚到旧镜像只能看到部署时刻的 token**，新的刷新结果不会写回文件。
- 托管投影：CommandCode 托管账号仍在 `config_yaml.plugins.managed-accounts.commandcode`，OpenCode key 在 `SubscriptionAccountKeys`，运行时把两者投影成账号行（更新正文，不改有效性）。从配置移除的托管账号进回收站并打 `managed_removed` 标记，重新加回配置时会恢复；管理面手工回收的账号不会被投影复活。保存设置不会把已撤销的 key 或已回收的账号重新变成有效。
- 删除分两步：先回收（`DELETE /subscriptions/accounts/:auth_index`），再从回收站彻底删除（`DELETE .../purge`）。purge 同时移除它在 `config_yaml` 的 CommandCode 条目或 `SubscriptionAccountKeys` 里的 key，否则下次投影会重建账号行；并删除 auth 根目录及 `.trash` 中与该账号键匹配的冷备份，防止回滚旧镜像或重新导入时复活。活跃账号不能直接 purge，必须先回收；恢复是 `POST .../restore`。列表里所有来源（包括托管 CommandCode）都走同一套按钮：活跃账号只有「回收站」（保留配置来源），回收站内才有「恢复」和「删除」。旧文件名路由已由稳定账号 ID 取代，兼容入口 `/cliproxy/*` 同样接受账号 ID 或账号键。
- 回收站账号不参与调度、额度查询（`GET .../quota` 返回 404）与上游账号额度页（`GET /subscriptions/accounts` 只回有效账号）；它们只出现在 `include_trashed=true` 的管理面列表里，等人工恢复或彻底删除。
- 账号展示身份优先取管理员设置的 `payload.display_name`，其次取邮箱：OAuth 账号由登录流程写 `payload.email`，CommandCode 由额度里的 `whoami` 提供。OpenCode Go 只按 API key 识别订阅，`/usage` 没有身份字段，所以账号表的 Account 列允许登记展示邮箱（写 `payload.email`，清空即删除），账号表和额度卡片据此显示；这是展示线索，不发送给上游，也不猜测归属。`payload.label` 仍是旧数据与 Key 型账号的兜底展示名。
- 管理面 `PATCH /subscriptions/accounts/:account` 是统一的账号编辑入口，支持 `disabled`、`weight`、`priority`、`email`、`display_name`、`api_key`；所有字段先校验再写入，空值 `null` 表示清除。`display_name` 是管理员设置的显示名，展示优先级为 display_name → email → label → auth 文件名。`api_key` 只对 CommandCode、OpenCode Go、OpenKodo 开放：OpenCode Go / OpenKodo 更新加密保存的密钥记录，CommandCode 更新配置里的托管账号条目或已保存密钥记录；CommandCode 的账号 ID 由 key 派生，换 key 会生成新账号并把旧行移入回收站，换号前的 display_name、email、weight、priority、disabled 会带到新账号。OAuth 账号的凭据只能通过重新登录更新。`priority` 参与调度分层，数值越小越优先。
- 并发刷新用进程内账号锁（按账号 ID 串行）；锁超时返回「订阅账号正在刷新，请稍后重试」，不要靠并发重试。
- OpenCode Go 上游固定使用 `User-Agent: litellm-ts`，不透传下游 UA：OpenCode 的 Cloudflare 会对 `Python-urllib`、`python-requests` 等通用 HTTP 客户端返回 1010 Access denied，曾使网关把这个 403 当成账号级凭据失败而冷却整个 Provider；现在 403 按模型级 `permission` 冷却，仍必须使用可接受的 UA，避免模型本身被拒绝。客户端类型仍通过 `x-opencode-client` / `x-opencode-project` 保留。
- OpenCode Go 还要求每次请求带 `x-opencode-session`：缺失时上游直接 400 `MissingSessionID`，不会返回内容。适配器用桥接层解析出的会话键生成该头，没有会话键时退回稳定设备 ID，因此同一个会话在账号间分流时仍保持亲和。
- `No deployments available` 文案末尾会附上 `Most recent cooldown (<deployment>): HTTP <status>: <上游原文>`，并在日志 `error_information.cooldown_context` 保留完整冷却诊断；排查时先看这段原因，不要只按「模型不存在」处理。fallback trace 也复用同一份原因。
- 账号的「当前状态」由 `SubscriptionRuntimeManager` 汇总成 `GET /subscriptions/accounts` 的 `health`，只有三个来源：额度闸门（`QuotaAvailability.state`，落盘可恢复）、调度器冷却（`SubscriptionAccountScheduler.cooldown`，取账号级与模型级里最晚结束的一条）、桥接层最近错误（`SubscriptionBridge.lastError`，成功一次即清）。`health` 同时返回 `cooldown_kind` 与 `last_error.kind`（`credential`/`permission`/`quota`/`rate_limit`/`upstream`/`request`），标签和语气必须按 kind 显示，不能再用 403 等状态码硬判原因；只有缺失 kind 的旧载荷才按状态码兜底（401 才是凭据，403 是模型权限）。三者都是进程内事实，重启后从零观察；卡片和账号表都用同一套 `AccountHealthLogic` 判断优先级（禁号 → 额度耗尽 → 冷却 → 最近失败），新增状态时改这里，不要在组件里另起一套文案。
- 不要把 token、API key 或完整上游请求体写进日志。

## 排查

- `/subscriptions/status`、`/subscriptions/accounts`、`/subscriptions/logs`、`/subscriptions/models`、`/subscriptions/oauth/*` 是当前管理面；`/cliproxy/*` 保留兼容。
- 请求报「订阅运行时尚未初始化」：容器 warmUp 未完成或初始化失败。
- 请求报「没有可用的 <source> 订阅账号」：数据库里没有该来源的有效账号，或全部 disabled。
- 上游 401 反复出现：检查账号行 `payload` 的 refresh_token 与 `expired`/`timestamp`；`invalid_grant` 一类终态错误会自动禁用账号并在账号表显示 `disabled (invalid grant)`，重新启用会清除状态。
- 请求返回 429「所有账号都在冷却中」：文案里带「该模型（<model>）」「最近失败：HTTP 429: <上游摘要>」，
  先按摘要判断是限流、余额还是鉴权；再看账号表的 Rate limit 状态与上游 `Retry-After`，不要并发重复刷新。
  只有全部模型都被挡时才是账号级冷却（凭证或额度），单个模型冷却不影响同账号其他模型。
- 请求 429 且日志里只有「No deployments available」：Logs 详情的 **Cooldown cause** 区块来自
  `error_information.cooldown_context`，列出触发冷却的 deployment、上游状态码、错误原文、冷却时长与起点。
  这类请求在预检阶段就被拦下，日志里本来不会有自己的上游交换，只能靠这条记录回溯。
- Responses WebSocket 失败轮次现在会写一条 failure SpendLog 并带上上游错误；
  改造前这个入口只记成功，上游 429 在 Logs 上完全不可见。
- 上游报余额/额度不足（如「insufficient credits」，或 429 文案里的「weekly usage limit … resets at …」）：
  运行时会先换账号重试，并把该账号按重置时间冷却（无重置时间则 30 分钟），同时写进额度闸门；
  日志出现「订阅账号额度耗尽，切换账号重试」即表示请求本来会失败、被换账号救回来了。
  重置时间到期后闸门自动放行，长期余额见底的账号应及时补额度或禁用，而不是靠冷却兜底。
- 日志出现「额度闸门挡住了全部账号，兜底放行一个」：额度快照认为所有账号都没额度，但请求仍在来。
  说明额度视图与事实不一致（接口抖动、窗口口径不同或刚充值），此时放行一次让上游给结论；
  连续出现要核对 `GET /subscriptions/accounts/<account>/quota` 的窗口数据。
