# LiteLLM 上游对齐记录

本文件是 LiteLLM TS 与原版 [BerriAI/litellm](https://github.com/BerriAI/litellm) 对齐调查的维护入口。差异只分两类：**当前 TS 也存在的 BUG**与**上游新增能力**。创建以来的调查已完成；本批按用户选择实施 F02/F03/F04/F05/F06/F07/F15/F16/F19 的建议增量。范围为现有 Provider、Router 和数据库可承载的常用能力；缺少前置子系统与未采用的扩展逐条留档。业务修改位于未提交工作区；2026-10-12 经审查、修复与标准发布后已部署，验证和剩余边界见发布记录。

BUG 的入表条件是：TS 已有实际执行的对应功能；TS 当前实现可以触发相同用户问题；有源码路径和可观察证据。缺少上游子系统、实现机制不同、已具备修复行为或仅凭猜测的风险均不进入 BUG 表。相同用户问题不要求 Python 与 TS 的函数结构完全一致，但必须写清触发范围。

功能新增以本次 171 条官方 Release 声明为范围，展开回补的原始功能 PR，并补入未标 feat 的新增 API、兼容能力及模型数据；按能力而非 PR 数作采用决定。完整逐条清单在 [upstream-features.md](upstream-features.md)，每行保留上游链接、合并日期、发布证据和添加建议。**模型数据更新、分步实现和 backport 不等于独立新功能**。未发布且未被这些发布线引用的 main 改动不在本次完整功能清单范围。

## 本次基准与范围

| 项目 | 基准 |
| --- | --- |
| 调查日期 | 2026-10-11，Asia/Shanghai |
| 扫描窗口 | **项目创建 2026-05-29 09:40:23 至 2026-10-11 17:54，Asia/Shanghai**；按 GitHub Release 的 published_at 筛选，记录 PR 实际合并时间 |
| 创建证据 | origin 对应 GitHub 仓库元数据 created_at=2026-05-29T01:40:23Z；根提交 `d5c8dbe4fec34fcfb7348c0f62b8cb0a4e3eaaac` 作者时间 2026-05-29T01:40:45Z，提交者时间 2026-06-06T04:39:11Z。package.json、src/main.ts 首次加入该提交；创建起点采用仓库创建时间 |
| 上游正式版 | [v1.104.2](https://github.com/BerriAI/litellm/releases/tag/v1.104.2)，2026-10-08 发布，commit `fc3920bf403124ad075bc04990f999f7e0612e12` |
| 上游预发布 | [v1.106.0-rc.1](https://github.com/BerriAI/litellm/releases/tag/v1.106.0-rc.1)，2026-10-11 发布；[v1.106.0-dev.3](https://github.com/BerriAI/litellm/releases/tag/v1.106.0-dev.3)，2026-10-10 北京时间发布 |
| 上游 main 参考点 | `2a01fe6e5ca2ed67472ca0ed2909e66811ff8d35`，commit 时间 2026-10-11T09:01:56Z；仅作下次定位参考，不代表其全部改动均完成评审 |
| TS 源码基准 | `ef0ca0e03b2485aea0b9308d7bc42d1d7113e830`，调查开始时工作区干净 |
| 覆盖方式 | 分页获取 200 条 Release，已越过创建日期；窗口内 **171 条发布，其中正式版 101 条**。发布说明列表提取并去重得到 6302 个 PR 项目。按鉴权、路由、协议、费用、日志和管理界面筛选，之前抽样 53 项主题，现已改为 9 项验证成立的 BUG 和 50 个新增能力组；逐条索引列 1420 个原始功能/数据 PR，60 个回补或纯工程条目单独审计；不是逐条验证所有 BUG PR |
| 本地 Python checkout | 停在 `df8fd09d4d`，2026-05-28；本次上游事实使用在线官方 Release、PR 与固定 tag 文件，没有更新这个 checkout |
| 验证边界 | 源码调查、回归测试、完整后端 Jest、类型检查、构建与 9 个隔离探针；详见下方实施验证记录。2026-10-12 已补充生产 API 与真实协议调用验证；未证明所有 Provider/协议等价 |

补查完整 PR 元数据后，原来的 6302 个引用中，6298 个可以解析为 PR，4 个不是 PR；其中 136 个在项目创建前合并，不能作为创建以来的新增功能，1 个合并时间超过固定截止点。窗口内直接解析出 6161 个已合并 PR，另按 backport 正文展开其原始功能。新增清单含 1143 个 feat 标注/正文确认条目、277 个其他标注的能力与数据新增，共 1420 个原始 PR，归入 50 个能力组。工程维护与回补重复 60 条保留审计来源，不计为新增功能。

项目 Git 中存在创建后的自身 feat/fix 开发，判断以当前 TS 源码为准。根提交作者时间与 GitHub 创建时间接近，6 月 6 日的 committer 时间不作为创建起点。初始 Python 精确 commit 未被证明，不能把所有创建后上游行为都视为 TS 缺失。

## 一、BUG 修复：当前待办与已对齐历史

入表判断采用调查基准中的真实复现，不把功能空缺计为 BUG。[隔离诊断探针](upstream-alignment/verify-bugs.cjs) 已改为断言当前状态；合成 Provider、内存 DB、loopback HTTP 不涉及真实供应商或生产。[本批探针结果](upstream-alignment/implementation-probes.json) 保存 7 项修复及 2 项保留问题的证据。

### 当前仍存在的 BUG（本批未选范围）

| ID / 原建议顺序 | 上游修复 | TS 对应功能 | 修复前证据（调查基准） | 原源码依据与边界 | 本批当前状态 |
| --- | --- | --- | --- | --- | --- |
| BUG-06 / 优先 | [#35423](https://github.com/BerriAI/litellm/pull/35423)；v1.96.0；混合 feature 与修复 | 客户端 optionalParams 透传、mock_testing_* 运行时派发 | 未配置开启开关，mock_testing_rate_limit_error=true 仍触发实际 RateLimitError，未在请求门禁返回 400 | [ChatCompletionsEndpoint.ts](../src/proxy/ChatCompletionsEndpoint.ts)、[Router.ts](../src/router/Router.ts)、[RouterMockTesting.ts](../src/router/RouterMockTesting.ts)。本探针确认该参数；其他受控参数需实施时覆盖。新增统一配置开关列于 F21，已有路径未门禁属于本 BUG | 仍存在，待 F21 单独实施：客户端 mock_testing_* 门禁不在这 9 个采用组。 |
| BUG-07 / 随后 | [#42097](https://github.com/BerriAI/litellm/pull/42097)；v1.104.0 | 已执行的预算鉴权 | spend=10、max_budget=10，现有 checkBudget 抛 HTTP 429；预算耗尽仍冒充限流错误，可能引发无效重试 | [AuthChecks.ts](../src/auth/AuthChecks.ts)。对齐 budget_exceeded 默认 422，兼容配置允许旧 429；真实 RPM/TPM 仍为 429。公共错误契约变更需覆盖其他主体与 reservation | 仍存在，待 F14/F21 单独实施：预算错误 422/兼容 429 的公共契约未改。 |

### 已修复历史（只对已验证路径标记）

| ID / 原建议顺序 | 上游修复 | TS 对应功能 | 修复前证据（调查基准） | 原源码依据与边界 | 本批当前状态 |
| --- | --- | --- | --- | --- | --- |
| BUG-08 / 优先 | [#31469](https://github.com/BerriAI/litellm/pull/31469)、[#31810](https://github.com/BerriAI/litellm/pull/31810)；v1.92.0 | Key 对象授权与 permissions 存储/编辑 | 使用真实 AuthorizationGuard 和 /key/update，自己的 internal_user Key 写 permissions 返回 HTTP 200，内存 DB 收到特权字段 | [AuthorizationGuard.ts](../src/auth/AuthorizationGuard.ts)、[KeyManagementEndpoint.ts](../src/management/KeyManagementEndpoint.ts)。对象可编辑不等于能写管理员专属字段；只确认字段写保护缺失，不声称所有写入权限都已用于执行。缺省保留，显式 {} / null 与非空值均需相同门禁 | 已修复：非管理员写 permissions 返回 403，DB 未写特权字段；字段缺省保留。 |
| BUG-05 / 优先 | [#32083](https://github.com/BerriAI/litellm/pull/32083)；v1.92.0 | Provider 错误、fallback 错误与 API 错误响应 | 合成供应商错误含当前 deployment 配置的占位 key，穿过 Router 和 API 映射器后仍包含完整值 | [RouterExecution.ts](../src/router/RouterExecution.ts)、[ErrorResponseMapper.ts](../src/core/api/ErrorResponseMapper.ts)、[CooldownMasking.ts](../src/router/CooldownMasking.ts)。确认字符串内凭据未脱敏；不声称 TS 支持上游同样的 inline fallback dict。保留模型/错误类型等诊断信息 | 已修复指定路径：配置秘密从公开错误文本和详细上游错误负载中移除，保留错误类别与代码。 |
| BUG-01 / 优先 | [#39859](https://github.com/BerriAI/litellm/pull/39859)；v1.101.0 | 流式请求与 least-busy 活跃计数 | 返回 stream 时尚未消费任何 chunk，activeRequests 已从 1 减为 0，长流被当作空闲 | [RouterExecution.ts](../src/router/RouterExecution.ts)、[RoutingStrategies.ts](../src/router/RoutingStrategies.ts)。计数绑定消费/关闭/错误/断开生命周期，恰好释放一次；未以此宣称当前 deployment max_parallel_requests 已完整执行 | 已修复：消费前 active=1；消费、取消或失败后恰好释放一次，增加部署并发拒绝。 |
| BUG-09 / 优先 | [#42283](https://github.com/BerriAI/litellm/pull/42283)；v1.104.0 | 普通 Router 的流式响应与多候选 fallback | 配置 primary → [fb1, fb2]；primary 失败后进入 fb1，fb1 在首个有效输出前失败，只访问 primary、fb1，没有访问 fb2 | [RouterStreamWrapper.ts](../src/router/RouterStreamWrapper.ts)、[RouterExecution.ts](../src/router/RouterExecution.ts)。本次复现普通 Router 路径，未推广为所有 Messages/CLIProxy 都同样失败。保存原组/已尝试集合；已输出有效内容后不能重放 | 已修复普通 Router、Chat 与能力流式路径：primary → fb1 → fb2，首有效输出前失败可继续；已下发答案内容后不重放。判据见 [StreamOutputVisibility.ts](../src/router/StreamOutputVisibility.ts)：包络块、思考增量（reasoning/thinking）与错误透传块都不算锁定候选，只有正文/拒绝/工具调用增量才真的终结 fallback 空间（生产 request b28e4807 首个可见增量前断流、request f2dd8cd7 思考增量之后断流，两次都因此没 fallback）。 |
| BUG-02 / 随后 | [#35483](https://github.com/BerriAI/litellm/pull/35483)；v1.96.0 | 全局、deployment 重试及请求参数透传 | deployment.num_retries=2，请求 num_retries=0，实际执行 3 次 | [RouterExecution.ts](../src/router/RouterExecution.ts)。请求 0 必须关闭重试，缺省才继承；完整 header/body/deployment/global 优先级需实施时验收。本次只证明 body override 失效 | 已修复：显式 num_retries=0 仅调用一次；缺省继承部署和异常类别策略。 |
| BUG-03 / 随后 | [#40202](https://github.com/BerriAI/litellm/pull/40202)；v1.102.0 | 流式 TTFT 与 latency-based routing | 实际首 chunk 晚 400ms，wrapper 提前返回的 TTFT 仍为 0；另向 Router 提供 100ms、10 输出 token，记录为 10ms | [RouterStreamWrapper.ts](../src/router/RouterStreamWrapper.ts)、[RouterExecution.ts](../src/router/RouterExecution.ts)。首 token 到达时更新真实 TTFT，流式不能除以输出 token；非流式耗时口径独立处理 | 已修复：延迟首 chunk 报告 400ms，提供 100ms/10 token 仍记录 100ms；增加最近 10 个样本的可选分位数。 |
| BUG-04 / 随后 | [#39663](https://github.com/BerriAI/litellm/pull/39663)；v1.101.0 | 上下文窗口调用前预检 | max_input_tokens=100，工具 schema 20106 字符，仍只估算消息为 11 token，Provider 被调用 | [Router.ts](../src/router/Router.ts)、[RouterExecution.ts](../src/router/RouterExecution.ts)。本探针确认 Chat tools 漏计；Anthropic system、多模态和 Responses 要分别验证，不能一次性宣称全部复现 | 已修复指定路径：工具 schema 参与本地 tokenizer 估算，超过窗口时 Provider 调用数为 0；多模态专有附件 token 成本未计入本地文本估算。 |

预算委派的“多窗口预算”部分未列为 BUG，因为 TS 尚无对应完整功能；本次权限探针没有把单值预算提升算作上游同一个修复。仅凭类型中的 request_timeout 或 namespace 声明，也不新增一条未验证 BUG。

## 二、功能增加：完整能力分组及建议

下表每组对应逐条索引中的同名 F-ID；“条目数”是原始功能/数据 PR，不是独立功能数量，也不表示 TS 缺失数量。已有通用路径、管理桩和缺少专用 Provider 在建议中分别处理。采用前应再定位所选条目的最终版本和当前 TS 行为。

| ID | 上游新增能力与变化范围 | 原始条目数 | 是否添加的建议 | TS 核对入口 |
| --- | --- | --- | --- | --- |
| F01 模型、价格与能力数据 | 持续新增模型、价格/缓存价/区域价、上下文/能力与停用日期；新增模型名不等于新增 Provider | 312 | 建议更新固定正式版离线数据；已有远程更新，逐项核对计算器支持 | [src/cost/ModelCostMapService.ts](../src/cost/ModelCostMapService.ts) |
| F02 模型发现与信息查询 | Anthropic/Codex 模型发现、service_tiers、display_name、可发现/健康过滤、未注册模型信息和公共模型 Hub | 14 | 建议添加客户端兼容与 /utils/model_info；过滤/公共 Hub 按需要 | [src/proxy/ModelsEndpoint.ts](../src/proxy/ModelsEndpoint.ts) |
| F03 Chat 与工具参数兼容 | 新模型 reasoning/effort、tool streaming、系统消息排序、cache breakpoint 和 provider 参数映射 | 13 | 建议对当前 Provider 逐项补齐；不认定通用透传已经覆盖全部 | [src/providers/OpenAICompatProvider.ts](../src/providers/OpenAICompatProvider.ts) |
| F04 Responses API 扩展 | Responses input_tokens、新的 supported_endpoints 原生 opt-in、Fireworks/Bedrock 原生 Responses 分发 | 4 | 建议先加 input_tokens 与原生兼容；持久化、后台和续接另定范围 | [src/proxy/ResponsesApiEndpoints.ts](../src/proxy/ResponsesApiEndpoints.ts) |
| F05 Claude Code、Codex、Cursor 网关 | Claude-shaped 模型 ID、gateway 协议、OAuth/刷新撤销、Cursor 模型后缀、coding-agent 发现 | 8 | 建议添加有实际客户端需求的协议；已有 CLIProxy 路径需复用 | [旧 CLIProxy 入口已移除；现行订阅协议入口](agent-guides/subscription-runtime.md) |
| F06 SSE 心跳 | 全局及 deployment SSE keepalive，等待首 token/工具执行期间 ping | 2 | 建议添加到普通 Chat/Messages/Responses；CLIProxy 已有局部实现 | [src/proxy/ChatCompletionsEndpoint.ts](../src/proxy/ChatCompletionsEndpoint.ts) |
| F07 路由策略与参数 | 上下文 compact-to-fit、标签 required/deny、分组 priority、percentile TTFT、deployment cooldown/并发拒绝、模型额度发现 | 12 | 建议选择性添加；先修现有路由 BUG，再新增策略 | [src/router/RoutingStrategies.ts](../src/router/RoutingStrategies.ts) |
| F08 自动分类路由 | LLM/heuristic v2/hybrid/capability/Fuse/Jev/custom classifier，复杂度档位及虚拟 routing group | 13 | 按实际需求分期添加；当前没有完整 classifier 执行链 | [src/router/Router.ts](../src/router/Router.ts) |
| F09 自动路由调优与管理 | 语义关键词、自定义维度/提示词/档位、模态、上下文升级、会话/部署 affinity、reasoning/fast、测试与授权 | 64 | 随 F08 采用；默认会话 affinity 曾调整，不逐个叠加历史默认值 | [src/router/Router.ts](../src/router/Router.ts) |
| F10 Shadow evaluation | 盲评、反向/多 router、多 Key/Team/User/model-group、工具回合、费用与预算、流量影子分发 | 12 | 暂缓；需要真实自动路由评估目标、额外费用和隐私边界 | [src/router/Router.ts](../src/router/Router.ts) |
| F11 预算政策与窗口 | 多窗口独立账本、重置时间、rollover、团队/模型组共享预算、临时额度、预算耗尽节流 | 18 | 按预算需求添加；多窗口要完整账本/重置/并发/UI，不能只加字段 | [src/spend/SpendReservation.ts](../src/spend/SpendReservation.ts) |
| F12 限流与额度 | 输入/输出 TPM、标签/project 限流、输出预估、batch enqueued/TPD、Redis fail-closed | 12 | 建议按供应商额度需求添加；总 TPM/RPM 已有，独立桶和批次另实施 | [src/router/TPMRPMLimiter.ts](../src/router/TPMRPMLimiter.ts) |
| F13 Fallback 与拒绝策略 | Key budget_fallbacks、候选模型授权、safeguard refusal、默认策略和未知模型回退规则 | 6 | 建议先添加候选权限校验；预算/refusal 路由按需求 | [src/router/FallbackHandler.ts](../src/router/FallbackHandler.ts) |
| F14 新计费与成本诊断 | 未定价阻断、零费用分类计数、off-peak、按秒/PTU、分项成本、cache 成本预测与账单捕获率 | 15 | 建议添加未定价可选阻断和诊断；PTU/新价格模式按真实合同 | [src/cost/CostCalculator.ts](../src/cost/CostCalculator.ts) |
| F15 SpendLogs 内容控制 | metadata include/exclude、call/trace/session 关联、生命周期/router/预算/错误信息与日志脱敏 | 17 | 建议添加 metadata 控制与可诊断信息；保留账务上下文 | [src/spend/SpendTracker.ts](../src/spend/SpendTracker.ts) |
| F16 费用分析与 Usage API | caller-scoped 报表、按主体有界查询/搜索/导出、prompt-cache/auto-router savings 和模型/agent 聚合 | 12 | 建议添加有界查询与必要导出；自动路由 savings 随执行链 | [旧 AnalyticsEndpoints 桩已移除，见清理记录](cleanup-candidates.md) |
| F17 指标、Tracing 与日志集成 | OTEL 语义/metrics、Prometheus labels/独立端口、Arize/Phoenix/Langfuse/NewRelic/Datadog/PointFive/Zerobus 等 | 61 | 按现有监控体系选择；不同时接入全部回调和存储 | [src/core/utils/logger.ts](../src/core/utils/logger.ts) |
| F18 告警与通知 | Teams/Slack、用户 spend 异常、成员预算百分比、邮件/SMTP/GCC High、自托管邮件配置 | 9 | 按告警渠道添加；先确定发送、脱敏、去重与失败处理 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F19 Key、Team、User、Org 管理 | REST PATCH、bulk users/members、状态/过期/alias 搜索、软预算、service account、custom_key_policy | 24 | 建议添加常用查询与编辑协议；权限和预算委派必须同时验证 | [src/management/KeyManagementEndpoint.ts](../src/management/KeyManagementEndpoint.ts) |
| F20 企业身份与访问控制 | SSO/SAML/OIDC/SCIM、JWT team/key/agent 映射、end-user/resource 权限、claim 回退 | 16 | 按企业身份需求实施；SCIM/SSO 管理桩已在功能清理中移除，缺能力不报停用 BUG | [src/auth/UserApiKeyAuth.ts](../src/auth/UserApiKeyAuth.ts) |
| F21 登录与启动安全配置 | 密码策略/泄漏检测/修改/强制重置、失败登录限速、SSO-only、master key 检查、mock 门禁 | 10 | 建议添加实际登录和客户端测试参数门禁；外部泄漏检测按部署需求 | [src/proxy/LoginEndpoints.ts](../src/proxy/LoginEndpoints.ts) |
| F22 凭据、密文与 Secret Manager | display_name/不可变引用名、AES-GCM 版本迁移、OIDC workload federation、Vault/KMS/Conjur、FIPS | 15 | 建议加展示名；密文迁移/Secret Manager/联合身份需实际互操作需求 | [src/credentials/CredentialService.ts](../src/credentials/CredentialService.ts) |
| F23 MCP 执行与发现 | session 路由、工具发现/调用/search、catalog 分页、版本/能力、描述/schema 安全、转换和会话管理 | 35 | 按需求新建真实执行子系统；现有管理桩不足以移植补丁 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F24 MCP OAuth 与身份委派 | OAuth M2M/OBO/ID-JAG、DCR bridge、PKCE/resource/introspection/RS256、跨实例刷新、client credentials | 45 | 随 MCP 执行添加；先定义 caller 与 upstream credential 边界 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F25 MCP 权限、额度与接入安全 | Key/Team/access group/tool/client allowlist、RPM/concurrency、env/Extra Headers、stdio 默认禁用 | 15 | 启用 MCP 时必需；暂不给当前桩追加表面配置 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F26 Guardrail 供应商集成 | Cisco AI Defense、Purview、Headroom/Compresr、Straiker、DeepKeep、Alice、Conduct、TypeSafe、Akto 等 | 24 | 按风险和供应商选择；先落地可用执行链 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F27 Guardrail 与 Policy 执行能力 | logging_only input/output、并行/stream/后台 hooks、工具改写/PII/附件/vector chunk 扫描、优先级/fallback 策略 | 33 | 需先实现真实 hook，再按场景采用；管理 API 桩不算支持 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F28 Web Search | TinyFish/Nimble/Bing/AgentCore、objective+multi-query、拦截配置、权限默认拒绝 | 10 | 按搜索需求添加；已有查询路由不代表所有上游执行 Provider | [src/proxy/SearchToolsEndpoints.ts](../src/proxy/SearchToolsEndpoints.ts) |
| F29 Vector Store、RAG、Skills | Valkey/MongoDB 搜索/sidecar、indexes、上传权限、语义 Agent Skills 与 well-known 注册 | 11 | 按需求新建；当前向量库和 Prompt 管理多为桩 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F30 Agent、A2A 与 SDK 工具循环 | LangFlow/Watsonx/Foundry/Databricks/AgentCore、agent card/identity/permissions/kill switch、agent()/run_tool_loop | 14 | 暂缓；需要 Agent 产品与身份/费用执行契约 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F31 代码执行与沙箱 | E2B/OpenSandbox、Chat/Responses code interpreter、按 session 复用 | 5 | 暂缓；引入隔离执行、费用与生命周期管理 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F32 Files 与 Batches | managed files/类型与数量限制、跨团队隔离、provider 批处理、下载/取消、费用/退款/后台结算 | 18 | 按真实批量任务需求添加；先核对每个入口的执行实现 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F33 Audio、Speech 与 Realtime | Chirp/Gemini/xAI/Meta/Mistral 音频、Deepgram WebSocket、Transcribe/Azure Speech、duration 计费 | 12 | 按供应商和语音需求添加；通用 Audio/Realtime 路由不等于专用适配 | [src/proxy/AudioEndpoint.ts](../src/proxy/AudioEndpoint.ts) |
| F34 Image、Video 与 OCR | Fal/Dashscope/Azure/Vertex 图像/编辑/视频、Mistral/Cohere/Textract/Reducto 等 OCR 原生格式 | 24 | 按需求增加专用 Provider；Image 已有部分，OCR/Video 多为桩 | （管理桩已在功能清理中移除，见 [cleanup-candidates.md](cleanup-candidates.md)） |
| F35 新增 Provider 与专用兼容 | SCX/Cortecs/Reka/Prism/EdenAI/Sail/Nadir/Meta/Tencent/GDC 等及 Fireworks/Together 专用参数 | 28 | 通用 OpenAI-compatible 优先复用；专用鉴权/协议按需求添加 | [src/providers/ProviderRegistry.ts](../src/providers/ProviderRegistry.ts) |
| F36 云 Provider 原生能力 | Bedrock Converse/Mantle/native Responses、Azure/Vertex/Foundry、SigV4/STS/tags/区域/structured output | 32 | 有对应云需求再添加；TS 当前没有这些专用实现 | [src/providers/ProviderRegistry.ts](../src/providers/ProviderRegistry.ts) |
| F37 Caching | Valkey/Redis/Qdrant semantic cache、end-user scope、prompt caching 自动断点/Key 开关/预测 | 14 | 建议先添加 prompt caching；semantic backend 按命中场景和隔离需求 | [src/providers/AnthropicProvider.ts](../src/providers/AnthropicProvider.ts) |
| F38 Dashboard 管理能力 | Key/Team/Org/credential/路由/供应商配置、权限/预算字段、批量操作和服务端来源展示 | 88 | 按已实现后端逐项添加；不能只复制未工作的上游表单 | [src/management/ModelManagementEndpoint.ts](../src/management/ModelManagementEndpoint.ts) |
| F39 Dashboard Usage 与 Logs | 日志过滤/deep links/session/cache/batch、指标/导出/Guardrail monitor 与 savings | 44 | 建议添加常用过滤和链接；特殊分析依赖后端能力 | [旧 AnalyticsEndpoints 桩已移除，见清理记录](cleanup-candidates.md) |
| F40 Dashboard Chat 与 Playground | 流/非流、headers、请求指标、聊天 Key/Usage、Decisions 表单/预设/示例 | 13 | 建议按调用需求补齐；Decisions 控件随 F44 | [src/proxy/ChatCompletionsEndpoint.ts](../src/proxy/ChatCompletionsEndpoint.ts) |
| F41 Dashboard 导航、主题与表格 | Cmd+K、URL 状态/页面路径、table 搜索/筛选/列/选择、主题/logo、Home 和关联导航 | 64 | 建议常用导航与 URL 状态；技术组件迁移按 TS UI 约束 | [src/proxy/DiscoveryEndpoints.ts](../src/proxy/DiscoveryEndpoints.ts) |
| F42 CLI 与开发者接入 | lite login/keychain/PKCE/configure、coding-agent 包装、模型同步、debug/report、VS Code extension | 26 | 按客户端接入需求添加；不复制 Python entrypoint 机制 | [src/main.ts](../src/main.ts) |
| F43 Lens、LiteAdmin 与 ROI 产品 | trace investigation/worker/datasets/feedback、Slack/LiteAdmin 助手、Moyai/ROI 产品 | 49 | 暂缓；新增运维分析产品和 ClickHouse/Rust/worker 依赖，集成式 ROI 已撤销 | [旧 AnalyticsEndpoints 桩已移除，见清理记录](cleanup-candidates.md) |
| F44 Decisions 与 System One | /v1/decisions、/v1/systemone；OpenAI/TypeSafe/Microsoft-Decision-1/Databricks/hosted_vllm/Strands Decider | 9 | 有 decision 调用需求再添加；当前没有 API/Provider，不能只加 UI | [src/providers/ProviderRegistry.ts](../src/providers/ProviderRegistry.ts) |
| F45 Proxy 配置与 HTTP 运维能力 | response headers、root_path、reload/source/config sync、gzip/HTTP2、custom auth 检查、请求投影 | 18 | 建议选择有需求的小功能；已有 Express compression 等先排除重复实现 | [src/main.ts](../src/main.ts) |
| F46 健康、排空与容量控制 | /health/drain、worker admission、有界排队、健康保留/allowlist、过载行为 | 6 | 建议有界 drain/admission；需覆盖 SSE/断开/readiness，生产配置另授权 | [src/proxy/HealthEndpoint.ts](../src/proxy/HealthEndpoint.ts) |
| F47 数据库与账务基础设施 | SpendLogs partition/retention、lock/statement 时间、PgBouncer/Entra IAM/副本、sidecar spend 与账本写入 | 8 | 规模和数据库需求驱动；当前单事务账务，不复制 Python 异步批次机制 | [src/spend/SpendTracker.ts](../src/spend/SpendTracker.ts) |
| F48 部署与基础设施功能 | Helm/Terraform、独立 Redis/metrics/HPA、Quickstart Docker/Windows、一键 gateway+DB+UI | 29 | 参考运维目标；不直接复制到当前部署，不属于业务复刻 | [src/main.ts](../src/main.ts) |
| F49 Rust 核心、原生后端与 SDK 架构 | Rust OCR/router/realtime/tokenizer/secret/cache/tracing 与独立打包/开关 | 74 | 不建议整体复刻；TS/Node 先复用现有运行时，仅性能证据充分时引入原生依赖 | [src/main.ts](../src/main.ts) |
| F50 Interactions API | Vertex 原生 Interactions、background interaction 跨实例计费、queued 状态扩展 | 3 | 有 Google agent/interaction 需求再添加；当前无专用执行 Provider | [旧 GoogleEndpoints 桩已移除，见清理记录](cleanup-candidates.md) |

重点采用建议是 F02 模型发现/信息查询、F04 input_tokens、F06 SSE 心跳、F13 fallback 权限、F14 未定价阻断/零费用诊断、F15 metadata 控制、F37 prompt caching 和 F41 常用导航。它们不等于本次全部授权实施的清单。自动路由、多窗口预算、MCP、Guardrails、Agent、沙箱和 Lens 等需明确范围再实施。

调查基准的内置价格 JSON 与 v1.104.2 固定 SHA 的比较：TS 3010 个顶层键，上游 4382 个；新增 1678 个键、共同键中 1240 个值变化、旧快照独有 306 个键。键包含元数据/别名，不是可调用模型数。ModelCostMapService 已能加载 main 远程价格；没有访问生产 effective source，因此未报告“线上价格过期”BUG。

## 本批实施结果（2026-10-11）

实现基准仍为 `ef0ca0e03b2485aea0b9308d7bc42d1d7113e830`，实现游标是该基准上的未提交工作区。发布扫描游标保持 2026-10-11 17:54 北京时间，不因实现完成而移到最新 main。逐条采用状态见 [功能索引](upstream-features.md) 中相应组的“本批实施状态”列；不能将组内所有 PR 标为完全对齐。

| 项目 | 已实现、可观察结果 | 保留的能力边界与原因 | 验证入口 |
| --- | --- | --- | --- |
| F02 模型发现 | Anthropic/Claude Code 列表形状、配置 display_name、Codex service_tiers；Key/Team 模型权限交集、discoverable=false；GET /utils/model_info 查询未注册模型 | 未采用健康过滤、公开 Hub、leaderboard、access_windows 与回调过滤；它们涉及独立公开入口、时间授权或 callback 执行契约。Anthropic 列表当前一次返回，无分页 | ModelsEndpoint.test.ts、UtilEndpoints.test.ts |
| F03 Chat 参数  | prompt_cache_retention；新 Claude adaptive thinking 与旧模型 effort 转换；支持 drop_params 的采样参数清理；透传有限的上游 usage.cost                                                                                                                                                                                                                                                                                                                                                                                                                                                       | 从固定 v1.104.2 数据选取 8 个当前 OpenAI/Anthropic 模型能力条目，非全量价格表同步；当时未新增 Gemini/AIML/W&B Provider；Gemini native 支持于 2026-11-17 单独实施（见下文）。未生成上游未返回的成本，也未复刻 calculate_response_cost 选项                                                                                                                                                                                                                                                                                                                                                                                                                                               | UpstreamCompatibility.test.ts、ChatStreamingSpendLog.test.ts、ResponsesApiEndpoints.test.ts                                                                                                            |
| F04 Responses | /v1/responses/input_tokens（另有 /responses/input_tokens 与 /openai/v1/responses/input_tokens）；OpenAI-compatible supported_endpoints 原生 opt-in；选中部署的地址/凭据固定，默认 store=false | token 计数是本地 cl100k 估算，覆盖 instructions/input/tools，不把图片/音频/文件 base64 当作正文计数，且不含供应商专有的附件 token 成本；不调用模型、不预占费用；stored conversation/previous_response_id/prompt 计数拒绝。Fireworks/Bedrock 专用协议鉴权与存储/后台/续接未新增 | ResponsesInputTokens.test.ts、UpstreamCompatibility.test.ts、UpstreamRoutingRegression.test.ts |
| F05 编程客户端 | Claude-shaped 模型 ID 可逆转换，调用前解析为已配置模型；Cursor thinking/fast 后缀与 Chat/Responses 分流；Codex UA 默认 drop_params；/v1/messages 原生 opt-in | 复用现有 CLIProxy；未新增 Copilot Provider、Claude OAuth 网关/刷新撤销、Claude 插件 zip 分发。它们需要专用身份或客户端插件子系统 | CodingClientModels.test.ts、UpstreamCompatibility.test.ts、CoreProxyAliasRoutes.test.ts |
| F06 SSE 心跳 | 全局与部署配置、默认禁止客户端覆盖、部署 0 强制关闭；Chat/Messages/Responses 在连接/工具等待期间 ping；结束/断开清理；心跳后错误以 SSE 终止 | CLIProxy 保留现有局部实现。选中部署之前仅一致策略可许可客户端覆盖；mixed pool 有禁用部署则保守关闭；未做生产负载均衡器验证 | SseKeepalive.test.ts、ChatStreamingSpendLog.test.ts、AnthropicMessagesEndpoint.test.ts、ResponsesApiEndpoints.test.ts |
| F07 路由 | 修复 BUG-01/02/03/04/09；required/deny/OR 标签与请求隔离；TTFT 分位数；部署 allowed_fails_policy/cooldown_time、并发满 429；ServiceUnavailable/NotFound/Default 重试继承；消费中取消中止上游 | 标签不继承 Key/Team，不开放 fail-open；未采用有损上下文 compact-to-fit、group priority、动态额度发现或 affinity header mapping，涉及新的路由/内容变更契约。并发计数为当前 Router 实例，不是跨进程信号量 | UpstreamRoutingRegression.test.ts、ProviderRequestExecutor.test.ts、Router 现有测试 |
| F15 日志内容 | DB/YAML metadata include/exclude，费用计算后才投影；强制保留 status/cold_storage_object_key；metadata.litellm_call_id、normalized_error；配置秘密在错误中的脱敏 | 不增 DB 列；未复制企业审计默认、Sentry、OTEL/span hooks 或 OAuth 标记；请求体/响应体存储仍依现有显式开关。normalized_error 使用 TS 可得的 error_class/error_type、error_code，不宣称与 Python 聚类字符串等价 | SpendMetadataFields.test.ts、SpendTracker.test.ts、redactConfiguredSecrets.test.ts |
| F16 Usage API  | caller-scoped Key/User/Team/Org 按模型报表；主体 daily/activity 聚合/CSV；日期默认 30 天且最多 366 天；页大小最多 1000；Key 搜索在分页之前并保持权限约束；带 timezone 的请求按浏览器本地日历分桶；`aggregated` 新增 `view=summary`（日指标 + 除 endpoint 外各维度全区间总量；Endpoint 数据由该 Tab 的 detail 单独读取）与 `view=models/model_groups/providers/api_keys/mcp_servers/endpoints/entities`（按维度分页，默认 20、最大 100，每项带日序列和 Top 10 关联 Key/Model）；不传 `view` 仍是 full 兼容响应。Global Usage 页面 Cost 只取 summary，Model/Key/MCP/Endpoint Activity 按 Tab 懒加载 detail 并在打开分区时取齐该维度全部分页（页大小取后端上限 100，超过时仍可用 “Load more”），导出时才请求 full；Global Model/Key/MCP Activity 顶部直接用该 detail 的 `daily`、Endpoint Activity 用 endpoint detail 画 Token/花费分色堆叠柱状图；Team/Org/User 等实体视图的 Model/Key/Endpoint Activity 改用 full 响应每日 breakdown 着色（同一页面原本就取 full，不额外请求），Team 的 Agent Activity 用 `/agent/daily/activity` 的 `entities` 维度，Token 图与花费图各自按本榜排序并列出该指标的全部实体（不再合并 Other；同一实体在两张图同色，图例各自独立），维度在当前区间没有用量时保留卡片并显示空态 | 模型报表最多 1000 组；聚合查询源明细最多 100000 行、full 聚合结果最多 10000 个，超出返回错误并要求缩小区间，不静默截断；summary/detail 的源明细同样受 100000 行上限约束，但不复制 full breakdown；summary 和非 endpoint detail 不读取 proxy_server_request/metadata；cache token、resolved_model_group、endpoint 由 0019 迁移投影为 SpendLogs 小列，endpoint detail/full 读 endpoint 列，以降低主要 JSON 反序列化成本。带 timezone/timezone_name 的 daily/activity 从 SpendLogs 按本地日聚合（IANA 优先、固定偏移兼容），无时区或 UTC 仍走日汇总表；同一进程内按鉴权范围、时区、过滤条件和实际原始覆盖范围缓存近期 SpendLogs 行（30 秒新鲜、10 分钟 stale-while-revalidate，最多 4 组），起始日不同但原始覆盖相同的 7 天/30 天/YTD 请求共用缓存，summary/detail/full 也复用；进程重启或首次查询仍需扫描原始日志。日汇总表本身仍按 UTC 写入。原始日志尚未覆盖的更早日期由日汇总表补齐，避免因原始日志保留期丢失历史；这些历史日期只能保留 UTC 日粒度，边界不是精确本地日。detail 的 Top 关联项每项最多 10 个，页面通过分页加载全部实体；CSV 导出日期和费用/token/请求总量，非全部 Key 明细；没有新增 global rollup 表、cache leakage/model_top_keys、压缩/自动路由 savings | ScopedSpendReports.test.ts、UsageQuery.test.ts、WebUiSupportEndpoints.test.ts、UsageActivityCache.test.ts、DailyActivityTimezone.test.ts、SpendManagementEndpoint.test.ts、UsageContractsLogic.test.ts、UsageOverviewStore.test.ts |
| F19 管理 API | Team REST PATCH（metadata JSON merge patch）、Org REST PATCH（metadata 替换、预算同事务）；Key alias 更新/搜索/命名规则、状态/过期过滤；BUG-08 permissions 管理员门禁 | PATCH 仅 proxy_admin；不增加 team-admin 委派或 service-account 权限。bulk users/members、custom_key_policy、access-group 对象权限、删除 Key 的 /key/info 与完整 OpenAPI 发布未采用；常用字段外 strict schema 拒绝 | EntityPatchEndpoints.test.ts、KeyAliasPolicy.test.ts、KeyManagementEndpoint.test.ts、AuthorizationGuard.test.ts |

新增行为无需数据库迁移。设置段的配置示例（先在开发/测试配置中启用；这不是生产写入）：

```yaml
litellm_settings:
  sse_keepalive_ping_interval_seconds: 15
  enable_key_alias_format_validation: true
  key_alias_pattern: '[A-Za-z0-9_.-]+'
general_settings:
  spend_logs_metadata_fields:
    exclude: [proxy_server_request, usage_object]
router_settings:
  routing_strategy_args:
    ttft_percentile: 0.9
```

模型部署只存在数据库 `LiteLLM_ProxyModelTable`，由 Dashboard 的模型编辑或管理接口写入；`config.yaml` 的 `model_list` 不再读取。每个部署新增字段的落点：

```json
{
  "litellm_params": {
    "supported_endpoints": ["/v1/responses", "/v1/messages"],
    "keepalive_seconds": 10,
    "allow_client_keepalive_override": false,
    "max_parallel_requests": 4,
    "tags": ["default", "eu", "fast"]
  },
  "model_info": {
    "display_name": "My Model",
    "discoverable": true,
    "service_tiers": ["default", "priority"]
  }
}
```

DB 配置覆盖设置段的 YAML 默认值，读取时保留显式 false/0；metadata 策略和 Key alias regex 在启动与保存时校验。metadata include 与 exclude 互斥，不影响计算费用或预算预占所需的源上下文。上面只是新增键的形状，省略连接配置与真实凭据，不能直接当作可运行 deployment。

## 未进入 BUG 表的判定留档

以下用于防止下次重新把功能空缺或不同机制误报成 BUG，不构成待修复问题清单：

- 原 AUTH-01 / #42064：SCIM active 停用契约未实现（SCIMEndpoints 桩已在功能清理中移除）；没有证明 TS 已有可操作的用户停用功能却继续放行。身份新增能力在 F20。
- 原 SPEND-01 / #45273：TS 为单个 PostgreSQL transaction，不是上游 Redis buffer/batch flush；没有复现同一个批次丢失问题。
- 原 COST-02 / #45472、HIST-03 / #31021/#35491：TS 自定义价走请求上下文且优先，没有上游 register_model 共享覆盖写路径；没有复现自定义价污染。
- 原 HIST-01 / #29273：动态部署存在，部署级 budget limiter 不存在；不能把“没有 limiter”报告成“已有 limiter 在动态模型失效”。
- 原 HIST-04 / #31119：存在 deployment 超时，但两层 router/request deadline 没有完整执行；本次未复现上游同一生命周期超时问题。
- 原 HIST-17 / #32536、HIST-19 / #37558、ROUTER-02 / #45393：namespace 已部分转换、流式部分费用已记账、CLIProxy 有独立原生 fallback；本次没有确认工具历史相邻关系、主动 disconnect 记账或跨加密边界失败，不报告。
- 原 RESP-01 / #45322：普通 previous_response_id/store/background 返回 501，不是已实现持久化续接后指令破坏工具相邻关系。不得把该修复重新归为“本期新增持久化功能”。
- 原 COST-01 / #42345 是新增零费用诊断能力，归 F14；未证明已定价请求在 TS 错误记成 0，不报告计费 BUG。
- 原 MCP-01 / #45401、LOG-02 / #45132、AUTH-03 / #44130：分别没有真实 MCP 执行转发、没有对应 Python regex、没有对应用户 memo 缓存；不报告上游同机制问题。
- 原 BUDGET-02 / #40322、AUTH-02 / #42036、STREAM-01 / #42323、ANTHROPIC-01 / #42152、CRED-02 / #42291、HEALTH-01 / #44982：此前源码与相关现有测试证明所列关键行为已有或机制不同；没有新的失败证据，不进入 BUG 表。
- HIST-09 / #32032 的 teamless denial 撤销已核对，不复制被撤销规则。功能索引另记 router_model_name、session_affinity 默认、UI 路径、ROI 和部分 release 分支 Usage 回退。

## 2026-10-12 发布前审查

用户授权 review 后部署，不包含 Git commit/push 或手工生产数据库写入。保持原工作区；本次针对上一批引入的兼容与流式生命周期回归进行修复。以下新增回归在修复前失败，修复后已包含在完整发布前测试中：

| 审查问题 | 修复与证据 |
| --- | --- |
| 未启用命名规则仍拒绝旧 Key alias | 未配置 naming policy 时保留显示名；启用后执行完整 regex。KeyAliasPolicy.test.ts 覆盖带斜杠/连续点/中文的旧 alias |
| 递归流式 fallback 重复尝试失败候选 | 全链共享已尝试模型集合，并限制候选次数；a/b/c 全部在输出前失败时仅调用 a/b/c 各一次 |
| 取消时 fallback 尚未收到响应头，无法及时中止 | 在整个流式链共享 AbortController，取消连接与读流，不继续重试其他模型；真实 AbortSignal mock 验证只访问 a/b |
| 路由 metadata.tags 被转发至供应商 | Chat/Responses/native Messages 只消费路由 tags，保留其他 metadata 和原请求；无 tags 的请求保留完整部署池，避免新默认过滤改变旧流量 |
| base64 附件被误算为文本 token | 二进制 image/audio/file/document blocks 不送入正文 tokenizer；文本及完整工具 schema 仍计数。输入估算不含供应商专有附件 token 成本，不能用于精确计费 |
| Claude 模型目录返回未编码的非 canonical 别名 | 仅 canonical claude-* ID 原样返回；其他逻辑名编码后可反向解析。3 个回归在修复前失败，覆盖 anthropic 后缀和含 claude 的自定义 alias |
| Codex drop_params 泄露到 CLIProxy 原生协议 | 线上同模型/输入 A/B：普通 UA Responses 200、Codex UA 400 Unsupported drop_params；native Responses/Chat/Messages 在发送前剔除这个网关控制参数，保留其他原生字段。3 个回归在修复前失败 |

发布前核验：后端 typecheck/build 与全量 Jest **1504 个通过、28 个跳过**（116 套件通过、3 套件跳过）；改动源文件 ESLint、9 个隔离探针与 git diff --check 通过。回归测试先证明上述问题可复现，修复后再执行完整后端检查。

全仓既有 **220 个 lint 错误**保留。Dashboard 源码、测试与锁文件均与 HEAD 相同；lint/TypeScript 通过，补充全量 Vitest **3812 通过、5 个基线失败（4 个文件）**。失败涉及重复元素查询、pageDescriptions 缺项、日志过滤调用次数、session mock；未改断言或放宽规则。本次未编辑 UI，前端修改专属门禁不适用，补充测试作为现有基线留档；标准部署脚本的 Next.js production build 已成功。

### 生产发布与核验（2026-10-12）

| 项目 | 结果与证据 |
| --- | --- |
| 发布方式 | 通过 JL3 既有标准入口 `/root/var/tools/service/ai-out-service/restart-litellm.sh`；文件为 0644，使用 Bash 调用原入口。FORCE_FULL_BUILD=1；标准后端/前端构建、镜像完整性与数据库预检均成功后切换。没有手工数据库写入、新迁移或配置变更 |
| 首轮后追加修复 | 首轮生产核验暴露 Claude 别名 ID 与 Codex drop_params 两项问题；补回归并修复，再通过同一标准入口重新发布。最终以第二轮结果为准 |
| 实现基准 | HEAD `ef0ca0e03b2485aea0b9308d7bc42d1d7113e830` + 未提交工作区。378 个 src/构建输入文件的 SHA256 摘要 `3544cd49ab2f1acb9062d1289c1b52db0e0d57beaf41ec47e2979fc7c7c88894`；发布期间源码摘要一致 |
| 最终生产镜像 | `sha256:217812005c68c5e232716d6b37acc84a467c9d1132e710a3b2ca9a69a8f210d1`；litellm-prod 启动于 2026-10-12 10:01:57（Asia/Shanghai）。标准健康检查 6 秒通过；running/healthy，重启 0，OOM=false |
| 真实 Provider 调用 | gpt-6-luna 的 Codex UA Chat、Responses 非流式均 200 并有 usage；Responses SSE 有 ping 与 completed/incomplete 终态，无 error；glm-5-turbo-anthropic 经 Claude 编码 ID 反向解析后，Messages SSE 200，有 message_start/message_stop，无 error。合成测试请求只要求 Reply OK，不使用用户业务内容 |
| 发现与估算 API | OpenAI 模型目录及 Claude 原生目录 200；Claude ID 全部符合 claude 命名；model_info 与 Responses input_tokens 200，字段形状有效 |
| 日志与 Usage API | spend/logs/ui、key/spend/report、team/daily/activity/aggregated、team/daily/activity/export 均 200，分别验证分页、数组、results 与 CSV 形状 |
| 管理 API | key/list status/expiry 筛选、config/list general_settings 查询均 200。生产只做查询，管理写入和事务失败回滚以开发回归验证，不以只读 smoke 冒充生产写入验证 |
| 公网入口 | `https://litellm.gamefantasy.com/health/liveliness` 与 `/ui/?page=logs` 均 200 |
| 发布证据 | JL3 受限日志 `/tmp/litellm-ts-deploy-20261012-second.log`（0600）；开发检查日志位于容器 `/tmp/litellm-upstream-review-20261011/final2-*.log`。日志原文包含运维上下文，不复制到此记录 |

已有模型配置中的 gpt-5.4-mini 不在当前 CLIProxy 实际模型目录中，调用返回 unknown provider；没有修改既有配置或新增其上游支持。本次真实调用选用目录中存在的 gpt-6-luna，不把过期别名可用性算作通过。所有 Provider、生产管理写入、真实慢流超过心跳间隔与实际 fallback 故障切换没有逐一生产验证；相应已实现路径有合成回归，仍须按后续具体场景验证。BUG-06/07 和未选功能的状态保持原记录。

没有 Git commit/push；原始发布前镜像保留。若恢复需要使用已确认的旧镜像及原配置/数据，按部署 Skill 的恢复流程执行；本次未执行回退。

## 验证、实施与恢复边界

修复探针验证当前正确结果，并明确保留 BUG-06/07 的旧行为。新增回归测试覆盖用户可观察的调用、流式生命周期、费用日志、模型发现、权限及事务失败回滚；前端未修改；本批开发验证不包含全部真实 Provider、生产数据与负载均衡行为，后补生产 smoke 的具体范围以发布记录为准。

本批验证（开发容器，2026-10-11）：

| 检查 | 结果与限制 |
| --- | --- |
| `npm run typecheck` | 通过；末次协议 transport 字段过滤后已重跑 |
| `npm test` | 115 个套件通过，3 个跳过；1491 个测试通过，28 个跳过；跳过项不算验证完成 |
| 末次 Provider 协议检查 | 原生 Responses transport 参数清理后，额外重跑 UpstreamCompatibility、ResponsesApiEndpoints、AnthropicMessagesEndpoint，全部通过 |
| `npm run build` | 后端 production build 通过；前端未改、未构建 |
| 修改源文件 ESLint | 独立检查通过；没有放宽配置 |
| `npm run lint` | **未通过：220 个既有错误**。错误全部位于 12 个与 HEAD 内容相同、本批未改的文件；不是本批新增失败 |
| 隔离诊断 | `node --check` 及 9 项探针全部通过：7 项修复结果、2 项保留问题；结果 JSON 已保存 |
| `git diff --check` | 通过；106 行所选功能表结构检查通过 |

全仓 lint 的基线文件：CliProxyResponsesExecution.ts、ProtocolErrorResponse.ts、SchemaPreflight.ts、CostCalculator.ts、ModelManagementEndpoint.ts、CliProxyProvider.ts、ModelsPageSupportEndpoints.ts、modelGroupBuilder.ts、FallbackHandler.ts、ModelOverrides.ts、ReasoningEffortOverride.ts、sessionTimeline.ts。已以 `git diff --exit-code HEAD -- <path>` 核对均未修改。它们的规则错误保留，不能把本批交付描述成全仓所有门禁绿灯。

2026-10-11 的开发命令在既有开发容器 `/root/var/src/jtllab/litellm-ts` 执行，当时未提交、未推送、未部署。2026-10-12 用户授权 review 后部署，已完成上述发布；仍未提交或推送。没有数据库迁移；若后续撤销源码，需要只移除本批修改，保留其他工作区内容及既有配置数据。

## 2026-11-03 流式 fallback 判据修正

生产 request f2dd8cd7（`commandcode/deepseek/deepseek-v4.1-flash`，upstream `terminated`）在思考增量已经下发之后断流，仍然没有 fallback。原因同上一批：`RouterExecution` 用的「已产出 chunk」判据仍然过粗，把 reasoning 增量也当成答案。

修正后按「客户端是否已经拿到答案内容」判定，实现在 [StreamOutputVisibility.ts](../src/router/StreamOutputVisibility.ts)，由普通 Router、Chat 与 Responses 能力流式三处共用：

| 类别 | 是否锁定候选 | 理由 |
| --- | --- | --- |
| 包络块（role delta、finish_reason/usage 收尾、`response.created` 等） | 否 | 对客户端没有信息量 |
| 思考增量（reasoning_content / thinking / `response.reasoning_text.*`） | 否 | 是模型的中间过程；换候选后「思考 → 答案」仍自洽 |
| 正文、拒绝文本、工具调用增量 | 是 | 已下发，重放会出现两段互相矛盾的答案或半截工具 JSON |
| 上游错误透传块 | 否 | 不是模型产出 |

新增回归在修复前失败、修复后通过：Router 层验证 primary 在思考增量后断流时仍切到 b（`UpstreamRoutingRegression.test.ts`），Responses 层验证同场景下客户端最终拿到 `response.completed` 与 fallback 的答案（`ResponsesApiEndpoints.test.ts`）。

## 2026-11-08 Cost Tracking 设置端点补全

Dashboard 的 `/ui/?page=cost-tracking` 一打开就提示读取折扣/保证金配置失败。根因不是前端：Python 有、TS 从未实现的三个端点缺失，请求落进静态资源兜底后返回 HTML 404，前端 `response.json()` 解析失败。

| 端点 | 语义 |
| --- | --- |
| `GET` / `PATCH /config/cost_discount_config` | 折扣配置（provider → 0~1 的比例），存入 `litellm_settings.cost_discount_config` |
| `GET` / `PATCH /config/cost_margin_config` | 保证金配置（provider 或 `global` → 比例，或 `{percentage, fixed_amount}`），存入 `litellm_settings.cost_margin_config` |
| `POST /cost/estimate` | 只读估算：按 `/model_group/info` 同源价格与当前折扣/保证金算出单次、日、月成本 |

计费口径对齐 Python `cost_calculator.py`：base token 成本 → 折扣（`cost *= 1 - d`）→ 保证金（provider 键优先，否则 `global`；percentage 作用于折后金额，fixed_amount 直接相加）。读取的配置是「DB 覆盖 + yaml 默认」的有效值，写入只改 DB 对应键并立即刷新进程内快照（TTL 60s 兜底）。

影响：默认空配置时计费完全不变。一旦配置，实际落账 `spend`、预算 reservation 上界、`/spend/calculate` 与 `usage.cost`（即 `x-litellm-response-cost` 响应头）使用同一函数，预算判断与实际扣费不会互相矛盾；`cost_breakdown` 只在发生调整时补 `original_cost`、`discount_percent`、`margin_percent` 等键。历史 spend 日志不会回溯重算。

验证：`CostTrackingConfig` 14 项、端点 8 项、`SpendTracker`（含 reservation 与落账口径）回归通过；2026-11-08 部署后线上 GET 返回 `200 {values:{}}`、`/cost/estimate` 给出真实价格（glm-4-7-anthropic 100 万输入 + 50 万输出 = $1.75/请求、$52.50/月）、未知模型返回 `404 Could not find pricing for model ...`，页面无错误提示，预算计算器可用。保存失败路径也在线上验证过：给本部署没有的 provider 保存折扣返回 `400` 并原样提示可用 provider 列表，前端回读服务端状态后不保留未生效的行，数据库未被写入。

恢复边界：清空方式是 PATCH 空对象或删除 `litellm_settings` 中的对应键，无需迁移；回滚代码需重新部署。provider 取值只接受本部署 `LlmProviders` 里的真实 provider（外加 `global`），WebUI 的下拉来自上游全量目录，选到本部署没有的 provider 会得到 400 并列出可用值，而不是静默无效。

## 2026-11-09 SpendLog 内容寻址去重

生产库 `LiteLLM_SpendLogs` 实测 885756 行、364 GB，其中 TOAST 占 362 GB（99.4%）：`messages` 181 GB、`proxy_server_request` 157 GB。根因不是单行过大，而是同一段对话被重复存了很多份——累积式聊天快照每轮把整段历史原样重存（同一会话连续请求实测 96%~99% 重复），同一请求内 `messages` 与 `proxy_server_request.body.messages` 又是一份副本。

处理方式是把「单条消息」按内容寻址存进新表 `LiteLLM_SpendLogBlocks`（`block_id` 为规范化 JSON 的 SHA-256 前 128 位 base64url，22 字符；`payload` jsonb；`byte_size`），SpendLogs 的 jsonb 里只留引用 id 数组。不迁移历史行：读侧只在值恰好是合法引用包装时组装，其余原样返回，因此旧行、`ActiveRequestRecovery` 直接复制的行都继续可用。

| 存储位置 | 编码后的形态 |
| --- | --- |
| `SpendLogs.messages`（列根没有父对象） | `{"_litellm_ref_messages": [id...], "_litellm_ref_bytes": 123456}` |
| `proxy_server_request.body.messages` / `.input` | 删除原键，新增 `_litellm_ref_messages` / `_litellm_ref_input` |
| `proxy_server_request.upstream_request.body` | 同上 |
| `response` / `metadata` / `headers` / `tools` / `body.system` | 保持内联 |

关键约定：

- **少于 4 条消息的数组不编码**。这类是单轮请求，几乎没有跨请求复用；保留内联数组让会话时间线的 `messages[0..1]` 分类判定（Claude Code 内部调用识别）不需要 join，也不必把前两条消息额外内联一份。
- **`_litellm_ref_bytes` 记录逻辑字节数**。编码后 `pg_column_size(messages)` 反映的是引用数组大小，会话时间线的 24 MB 窗口预算若直接用它就会失效；预算 SQL 改为优先读这个值，不必为预算 join 块表。
- **客户端自带的 `_litellm_ref_*` 键在写入前剥离**，否则请求体可以伪造引用。
- **块只增不删**。块被多个请求共享，删除会让仍引用它的行失去内容。缺块时读侧返回 `{"_litellm_ref_missing": id}` 占位并记告警，Dashboard 显示「该条内容在日志块存储中已不可用」，不整页失败。缺块只可能来自手工清理、部分恢复或跨环境拷贝。
- 去重是全库范围的，没有租户/会话作用域；因此删除某条日志不再等于删除其内容。

配套改动：日志侧不再截断超长字符串（`MAX_STRING_LENGTH_PROMPT_IN_DB` 与图片的独立上限一起取消），因为 `messages`、`body.messages`、`upstream_request.body.messages` 必须产出完全相同的块才能跨副本命中；脱敏由独立子系统负责，日志侧只保留 PostgreSQL 必需的 NUL 转义与 api_key 头保护。读侧组装点覆盖详情、WebSocket 日志流、`/spend/logs/ui/batch`、`/spend/logs/session/ui?include_content=true` 与旧分页 `GET /spend/logs`；会话时间线把「消息计数 / 窗口字节预算 / 选中序号切片」三处 SQL 改成引用感知，切片只按选中序号去块表取内容。

影响：默认开启（`general_settings.spend_log_block_dedup`，env `SPEND_LOG_BLOCK_DEDUP` 覆盖），关闭后回到优化前的整段 JSONB 存储，两种编码可以逐行混存、读取无差异。已知边界：图片回填查询在 `proxy_server_request.body.prompt` 缺失时会退到 `messages` 的裸字符串形态，编码后的行该字段不再是标量，这条极窄路径会失效（不产生错误数据）；会话时间线的窗口字节预算改按「逻辑内容字节」计算，不再按压缩后的落盘字节，超大会话的单页请求数会比以前略少。

验证：后端 `typecheck`、`build`、全量 Jest（2073 通过）、`git diff --check`、改动文件的 ESLint 通过；前端（`ui/litellm-dashboard`）`vue-tsc`、Vitest 346 项、ESLint、Prettier 与 production build 通过。部署前在生产库用只读探针验证了迁移 DDL、`ON CONFLICT DO NOTHING` 语义与切片 SQL（在回滚事务内，事后确认表未残留）。2026-11-09 部署后线上核验：容器健康、无 OOM/重启，`/health/liveliness` 与 Logs 页面 200；迁移 14 已记账；写入侧实测 323 行中 283 行为引用形态，`messages` 列落盘 1.9 MB（同等内容的逻辑字节为 288 MB），块表 3766 行 13 MB；读侧 `/spend/logs/ui/:request_id`、`/spend/logs/ui/batch`、`/spend/logs/session/ui?include_content=true`、旧分页 `GET /spend/logs` 与 `/spend/logs/session/timeline` 全部返回正常数组、无 `_litellm_ref_*` 泄漏、无缺块占位，时间线 20 个请求 74 个事件在 250 ms 内装配完成（manifest 38 ms / classify 40 ms / payload 18 ms）。

恢复边界：回滚代码不会造成数据不可读（引用行退化成可见的 JSON 结构），真正的修复是恢复 `LiteLLM_SpendLogBlocks`。历史 364 GB 不回溯处理，新写入的请求开始生效。

## 2026-11-09 SpendLog 大字段块化（tools / system / 引用合并）

第一轮把对话数组块化后，生产实测（部署后 396 行）暴露出新的分布：单行 86 kB 里 `proxy_server_request` 占 63 kB，而其中 `body.tools` 与 `upstream_request.body.tools` 合计约 94%（`body.tools` 在 297 行里只有 **1 个不同值**，上下游各存一份且从不相等，因为上游会注入私有工具）；`tools` 才是逐轮重发的主体重发项。另外 `SpendLogs.messages` 的 id 列表与 `body._litellm_ref_input` 在 **425/425 行完全相同**，等于把同一份引用数组存了三遍。`system`（Claude Code 每轮重发，历史采样 1040 行仅 95 个值）也是同类对象。

因此把这三类一起处理，规则与消息块一致（内容寻址、只增不删、字面量永远合法）：

| 字段 | 编码后的形态 |
| --- | --- |
| `body.tools` / `upstream_request.body.tools` | 整数组一个块：`_litellm_ref_tools: "<id>"` + `_litellm_ref_tools_count` + `_litellm_ref_tools_first` |
| `body.system` / `upstream_request.body.system` | 整数组一个块：`_litellm_ref_system: "<id>"` + `_litellm_ref_system_count` + `_litellm_ref_system_first/second` |
| `body.messages` / `body.input`（与 `SpendLogs.messages` 列根完全相同） | `"$messages"`，不再重复写 id 列表 |

要点：

- **按整个数组一块，而不是逐元素**。工具集与 system prompt 是「一次生成、逐轮重发」，跨请求命中的是整份内容；逐元素只会让引用列表膨胀 20 倍，换不到额外复用。
- **分类投影写进行里，读侧不 join**。会话时间线判断 Claude Code 内部调用要用工具个数、首个工具名、system 段数与前两段前缀（256 字符，与 SQL 的 `LEFT(...,256)` 同按码点截断）。这些值在写入时算好存进引用旁边，时间线 SQL 只用 jsonb 取键，查询形状与编码前一致，不引入块表 join；前缀只是分类投影，组装时又从 body 里剥掉，原始请求体形状不变。
- **`"$messages"` 只是省略重复**。写侧比较「本行 messages 列根的 id 列表」与 body 内列表，完全相同才写标记；读侧先还原列根，再用同一批 id 还原 body，任一环节不是引用就退回字面量。
- **回收行补齐编码**。`ActiveRequestRecovery` 的两条 `INSERT ... SELECT` 直接从在途日志搬 `proxy_server_request`，绕过了正常写入路径 —— 一次重启会留下几行 1 MB 以上的完整请求体。现在在同一个事务里、按 `termination_reason` 精确定位刚插入的行补做编码，已带引用键的行跳过，异常只记日志，不影响启动恢复。

影响：`tools`/`system` 缺失块时按占位对象返回，不整页失败；`body.system` 若是字符串（非 Anthropic 数组形态）保持内联。同一内容在 `body` 与 `upstream_request.body` 各存一块（两份内容通常不同，实测 425/425 不相等）。

验证：后端 `typecheck`、`test:types`、全量 Jest（2101 通过）、`build`、ESLint、`git diff --check` 通过。部署前在生产库用只读探针验证了五条分类投影在「引用 / 内联 / 空」三种形态下取值一致。线上实测：Claude Code 请求的 `tools` 39 项、`upstream` 41 项、`system` 4 段经 `/spend/logs/ui/:request_id` 完整还原且无 `_litellm_ref_*` 泄漏；同类行 `proxy_server_request` 落盘从 44.7 kB 降到 11.8 kB，单行 70.2 kB → 57.9 kB（余量主要是 `response` 与 id 列表本身）；会话时间线 61 个请求 331 个事件正常装配、无缺块占位；50 分钟内新块里工具块 4 个、system 块 5 个、消息块 393 个，说明大字段只在内容变化时才新增。近 25 分钟 491 行里 449 行带工具引用、35 行带 system 引用、414 行用 `\"$messages\"` 省略重复列表，id 列表形态归零。回收路径编码同在本次上线：镜像构建阶段拉取 CLIProxyAPI 制品时 GitHub 一度持续返回 504，重试后成功；容器启动日志记录「回收行已按内容寻址去重 {"recovered":8,"blocks":1325}」，这 8 行恢复行的请求体从改造前同类行平均 1.4 MB 降到 9~17 kB，剩余未编码的 `server_restart` 行都是本次部署之前的遗留。上线后 45 行新日志全部带工具引用，`proxy_server_request` 落盘 7.8 kB/行、整行 46 kB/行。

## 2026-11-10 在途行正文内容寻址与记账事务锁顺序

线上 `insert into "LiteLLM_SpendLogs"` 偶发 1~2 秒，调查结论是**语句本身不慢**：回滚事务探针实测整行（24 KB）插入平均 1.4 ms，`EXPLAIN (ANALYZE, BUFFERS)` 为 194 buffer 命中 / 5 次磁盘读 / WAL 56 KB。慢的是等待——3 分钟 20 Hz 采样中该语句的 15 个活跃样本有 11 个停在 `IO | DataFileRead`；而同窗口慢语句日志里 `update "LiteLLM_ActiveRequests"` 有 129 条、平均 991 ms。

根因在两处：

- **在途行正文未去重**。`LiteLLM_ActiveRequests.proxy_server_request` 存整包请求体（实测单行 45.7 MB，近期对话 p95 20 MB），而上游补写用 `COALESCE(psr,'{}') || patch` 整列重建——`jsonb_concat` 是 O(整列) 的「解压-重建-重压缩」，每次约 1 秒。80 分钟内该表 14,869 次 UPDATE、43 次 autovacuum，表体积在 259 MB↔1.4 GB 之间摆动，把 shared_buffers 与 WAL 变成公共竞争（`wal_buffers_full` 约 618 次/秒），最终连累同库其它表的热页被挤出缓存。最终 SpendLog 已经有块去重，唯独这份「进行中」的副本没有。
- **记账事务的锁顺序**。`trackSpendLog` 的 10~12 条语句里，`DELETE LiteLLM_ActiveRequests` 原先排在最后，而它可能被同请求的补写阻塞在行锁上；这段时间事务已经持有预算主体的 `pg_advisory_xact_lock` 与 `SELECT … FOR UPDATE`、以及每日汇总热行，于是同 key/user 的所有记账一起排队。

处理：

| 改动 | 内容 |
| --- | --- |
| 在途行正文块化 | `registerActiveRequest` 与 `ActiveRequestJournal.writeUpstream` 都走 `encodeActiveRequestPayload`：正文换 22 字符引用，块在写行前落库（注册：同事务；补写：先落块再 UPDATE，避免读到缺块占位） |
| 短数组也引用 | 在途行用 `ACTIVE_REQUEST_MIN_REFERENCED_MESSAGE_COUNT = 1`；最终 SpendLogs 仍是 4 条阈值，时间线 SQL 不受影响 |
| 体量预算 | 新块正文合计超过 64 MiB（线上最大观察 45 MB）时回退内联并记 warn，避免把极端请求的上游调用前写入拖成多段大插入 |
| 读侧组装 | `buildActiveRequestDetail` 先 `hydrateSpendLogRow` 再合并 checkpoint 兜底字段；`ActiveRequestRecovery` 原有的「已带引用键就跳过」逻辑保证回收行不被二次编码 |
| 锁顺序 | `DELETE LiteLLM_ActiveRequests` 移到事务首条语句，等待不再发生在持有预算/汇总行锁期间 |

影响：`ActiveRequestRecovery` 回收的行会带上引用，块表是全局的，读侧组装即可还原；回滚代码不会造成不可读（引用退化成可见 JSON）。`spend_log_block_dedup` 关闭时两条路径都保持旧的内联行为，与最终 SpendLogs 的开关一致。

验证：`typecheck`、`test:types`、全量 Jest、ESLint、`git diff --check` 通过；新增回归覆盖在途行落引用（20 KB 正文编码后行内 JSON < 2 KB）、详情页组装无 `_litellm_ref_*` 泄漏、补写 UPDATE 文本不含正文、以及删除先于预算主体累计。

第一次部署在 2026-11-10 23:12 撞上主机 NVMe 故障（根分区 ext4 因 I/O error 被重挂只读，镜像构建在写 `buildkit/metadata_v2.db` 时失败，旧容器未切换、服务在 23:26 随主机恢复），11-11 09:17 重新部署成功（镜像 `5e411ed5`，健康检查 6 秒通过，`dmesg` 无 I/O error，SMART `media_errors=0`）。上线后核验：

- **在途行宽度**：100 次/1 秒采样真实流量，`proxy_server_request` 最大 29.4 kB、无一行超过 256 kB，且全部带 `_litellm_ref_messages`（改造前单行最大 45.7 MB、p95 对话 20 MB）。
- **读侧组装**：流式请求进行中经 `/spend/logs/ui/:request_id` 取回，`proxy_server_request` 含 `body`/`upstream_request`/`upstream_response`、`body.messages` 2 条完整、无 `_litellm_ref_*` 泄漏与缺块占位。
- **等待消失**：30 分钟内慢语句日志 0 条（改造前 25 分钟有 129 条约 1 秒的 `update "LiteLLM_ActiveRequests"`）；`/metrics/summary?window=600` 中 `spend.p95 = 89.7 ms`（77 次写入、0 失败）、`db.p95 = 8.9 ms`、`slow_queries = 0`。
- **无回退日志**：40 分钟内无「引用化预算」「缺块」告警，容器 healthy、无 OOM、无重启。

历史膨胀另行回收：改造前每次补写都整列重写 45 MB 级的 jsonb，`LiteLLM_ActiveRequests` 累计发生 178 万次 TOAST chunk 删除，autovacuum 只能复用页、文件停在峰值（表里当时只有 3 行在途数据，却占 209 MB，其中 TOAST 索引 191 MB）。11-11 09:31 执行 `VACUUM FULL "LiteLLM_ActiveRequests"`，53 ms 完成：总大小 209 MB → 3.3 MB（heap 16 kB、TOAST heap 3.1 MB、TOAST 索引 56 kB），在途注册与删除无感知。

## 2026-11-17 Gemini 4 Hydrogen Provider

Google 于 2026-11-12 发布 `gemini-4-hydrogen`（[公告](https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-hydrogen/)，[LiteLLM Day 0 说明](https://docs.litellm.ai/blog/gemini-4-hydrogen)）。此前 TS 只有订阅运行时内部的 Gemini 信封，普通推理链没有 `gemini` Provider，OpenAI Chat 客户端无法使用 AI Studio 模型。

实现：

| 范围     | 行为                                                                                                                                                                                                                |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider | `LlmProviders.Gemini`；`gemini/` 前缀与裸 `gemini-*` 模型名路由到 `GeminiProvider`；默认 base `https://generativelanguage.googleapis.com/v1beta`                                                                    |
| 协议     | native `generateContent` / `streamGenerateContent?alt=sse`；请求/响应/流式复用 `src/subscriptions/native/protocol/convert` 的规范化编解码，未复制 OpenAI 兼容层                                                     |
| 思考等级 | `reasoning_effort` / `thinking` 映射为 `thinkingConfig.thinkingLevel`（Gemini 3+）；Hydrogen 支持 `xhigh`，其它 Gemini 3/4 收敛到 `high`，Hydrogen 拒绝的 `minimal` 收敛到 `low`；Gemini 2.5 仍用 `thinkingBudget`  |
| 工具签名 | Gemini 返回的 `thoughtSignature` 附在工具调用 ID 末尾（`__thought__<sig>`）；下一轮从 ID 还原，客户端丢弃签名时补官方占位签名，避免 functionCall 历史 400                                                           |
| 计费     | 思考 token 保留在 `completion_tokens` 内，同时去掉 `reasoning_tokens` 明细，避免既有「reasoning 不计费」逻辑漏计 Gemini 输出；价格补丁见 `src/data/model_cost_overrides.json`（$1.50 / $7.50 / cache $0.075 每 1M） |
| UI       | 沿用既有 `Google_AI_Studio` / `gemini` 品牌映射，无新增页面                                                                                                                                                         |

边界：只覆盖 AI Studio（API key）；Vertex AI 仍需 GCP 凭据，未纳入。未实现 explicit caching（Hydrogen 本身不支持）、Interactions API、Gemini embeddings 与图片生成端点。Claude Messages 入口不会转成原生 Gemini，仍按现有 OpenAI Chat 桥接能力处理。

验证：`src/providers/gemini.test.ts`、`provider-registry.test.ts`、`CostCalculator.test.ts` 覆盖请求映射、签名往返、流式帧、计费；`tests/providers/gemini.live.test.ts` 在提供 `GEMINI_API_KEY` 时对真实上游验证非流式、流式与工具签名多轮。生产以模型 `gemini-4-hydrogen` 接入 AI Studio key：非流式、流式、两轮工具调用均返回 200，调用 ID 携带 `__thought__` 签名并可继续多轮；4 条成功 SpendLog 的 $ / token 与官方价一致（如 41 输入 + 46 输出 = $0.0004065）。AI Studio key 为免费层，`gemini-4-hydrogen` 每日 20 次配额在验证过程中耗尽，之后复验会得到上游 429；配额恢复后可继续用同一模型复测。

## 2026-11-18 Anthropic 结构化输出转 Responses

生产请求 `d4f521d2`（`claude-opus` → Codex `/messages`，客户端 `claude-cli`）被上游 400 `Missing required parameter: 'text.format.name'` 拒绝。原因是协议层事实差异：Anthropic 的 `output_config.format` 只有 `type` 与 `schema`，Responses 的 `text.format.name` 必填，转换时字段丢失。补名后又一次 400 `Invalid schema for response_format 'structured_output'`：Responses 省略 `strict` 即按严格模式校验，要求每个对象节点把属性列全且 `additionalProperties: false`，而调用方 schema 未必这么写。

上游两处实现都处理了这层语义，做法不同：

| 维度 | 我们（本次） | LiteLLM Python | CLIProxyAPI |
| --- | --- | --- | --- |
| 入口 | `output_config.format` | `output_format` 与 `output_config.format` | `output_config.format` |
| name 缺省 | `structured_output` | `structured_output` | `cli_proxy_structured_output` |
| strict 缺省 | 按 schema 形态判定 | `true` | `true` |
| 宽松 schema | 发 `strict: false`，schema 原样 | `openai_strict_json_schema()` 补齐 `required` 与 `additionalProperties: false` | `codexSchemaMissesRequired()` 命中则降级 `strict: false` |

依据：[LiteLLM transformation.py](https://github.com/BerriAI/litellm/blob/main/litellm/llms/anthropic/messages/responses_adapters/transformation.py)（`_resolve_output_format_strict`、`openai_strict_json_schema`）、[CLIProxyAPI codex_claude_request.go](https://github.com/router-for-me/CLIProxyAPI/blob/main/internal/translator/codex/claude/codex_claude_request.go)（`ConvertClaudeRequestToCodex` 的 `text.format` 段与 `codexSchemaMissesRequired`）。

本次采用 CLIProxyAPI 的取向：不改写调用方 schema，只在不可满足时放弃严格保证。与它的一处差异是显式 `strict: true` 仍然保留——那是调用方明确要求的契约，schema 不满足时交给上游报错，不静默降级。顺带对齐两条同源字段：`metadata.user_id` 截断到 64 作为 `user`；从该 JSON 的 `session_id` 取 `prompt_cache_key`（LiteLLM `prompt_cache_key_from_user_id` 的同一判断：`user_id` 指人不指会话）。

改动位于 `src/subscriptions/native/protocol/convert/`（`shared.ts` 的严格形态判定与截断、`responses.ts` 的格式编码与出口、`messages.ts` 的 `strict` 保留与会话标识提取）；回归用例见 `src/subscriptions/native/protocol/request.test.ts`。生产核验（`claude-opus` → Codex `/messages`）：严格形态 schema 探针返回 200 且输出符合 schema；同形宽松 schema 探针也返回 200（修复前该请求被上游以 `Invalid schema for response_format` 拒绝），两行 SpendLog 均为 `success`、无 `upstream_errors`。边界：`strict: false` 时不再有强约束保证；工具 schema 的同类严格校验未纳入本次范围。

## 2026-11-18 上游价计费空窗与历史补记

「Spend Over Time by Model」里 `glm-5.3` 长期只显示 $1.24，用户怀疑它被算进了 Other。查下来不是图表算术问题（Other = 当日总量 − 已单独着色部分，逐日可对上），而是这批请求当时真的按 $0 记账：`glm-5.3` 部署没有配置价，价格来自 `opencode-go` 上游目录，而目录快照在进程启动后异步预热（`UpstreamModelInfoService.initialize()` 与监听并行）。2026-11-18 09:21:22Z–10:34:54Z 的 380 条 `success` 请求落在这个空窗里，`spend = 0`；10:35:09Z 才有第一条按上游价记账的行，目录抓取时间为 09:53:18Z 与 13:53:58Z。

处理分两部分：

1. **补记历史花费**（用户授权的一次性生产数据写入）。按第一条真实冻结快照的上游单价（输入 1.4e-6、输出 4.4e-6、缓存读取 2.6e-7）重算这 380 行：`spend` 与 `metadata.cost_breakdown` 一起改写，`price_snapshot` 沿用快照形状并附 `backfill: {at, reason, billed_at_request: 0}`，同一事务内同步 `LiteLLM_DailyUserSpend` 的 4 个 (key, endpoint) 行。`glm-5.3` 区间花费 $1.2444 → $21.1820，其中 343 条大请求 $19.6857、37 条小请求 $0.4963；剩余 37 条 `aborted`/`failure` 且 0 token 的行保持 $0。改前数据备份在 JL3 `/root/backups/glm-backfill-2026-11-18T15-29-49-153Z.json`（343 行）与 `…T15-30-10-492Z.json`（37 行），本机 `.cache/backups/` 各留一份。
2. **让补记可见**。Logs 详情在 `cost_breakdown.backfill` 存在时把标题改为「计费单价（事后补记）」并加灰色「补记」角标（含原因 tooltip），表格价签气泡的 chip 改为「按上游价补记」，不把补记冒充请求时的计费结果。

同一轮修掉图表选择规则：两张图原先共用一个 7 名额池（花费名次与 Token 名次取较小值），补齐花费后 `glm-5.3` 花费排第 6 仍被两个 Token 大户挤出图例——标题写着 by model，却不含前几名花钱的模型。现在 Token 图与花费图各自按本榜取前 7，颜色仍按两榜并集分配（同一实体两图同色），各自的 `Other` 严格等于本图未单独着色的部分；文档与回归用例一并更新。已知边界：候选池仍是按花费排序的第一页 20 个模型，所以纯 Token 大户（如 `hy4-flash-free`）仍只会进入 Other。（该边界已在 2026-11-19 取消 Other 汇总时移除，见下一节。）

## 2026-11-19 /v1/messages 订阅桥错误身份与 fallback 配置漂移

生产请求 `38a5cf14`（`/v1/messages`，模型 `commandcode/deepseek-v4.1-flash`）在所有 commandcode 订阅账号因周额度耗尽进入冷却后，既没有走 fallback，客户端还收到 HTTP 500 `internal_server_error`。两个独立缺陷叠加：

1. **fallback 配置名字漂移（主因）**：Router 只从 `LiteLLM_Config.router_settings.fallbacks` 读链（`FallbackHandler`），而库里没有 `commandcode/deepseek-v4.1-flash` 这个键——只有旧命名 `commandcode/deepseek/deepseek-v4.1-flash`（多一段 `deepseek/`）和拼写错误 `comman-code/deepseek-v4.1-flash`。用户授权后修复了 6 处死名引用（该键自身 + `glm-4-7-anthropic` / `MiniMax-M3.1-Flash` / `gpt-6.1-sol` / `minimax-latest-anthropic` 四条链的目标 + `cheap` 别名的第 4 目标）并删除拼写条目，改前备份在 JL3 `/root/backups/router-settings-2026-11-19T02-01-03.json` 与本机 `.cache/backups/`。注意 `LiteLLM_ProxyModelTable.model_info.fallbacks` 是死存储：`/v2/model/info` 展示与路由执行都只读 `router_settings.fallbacks`，不要据它判断链是否生效。
2. **订阅桥错误身份丢失**：`AnthropicUpstreamDispatch.normalizeProviderFailure` 把桥抛出的 `ApiError`（调度器「所有订阅账号冷却中」的 429）一律包成 `APIConnectionError`，状态码语义被吞掉——链耗尽时按 500 透传，冷却判定还按「连接错误豁免」跳过。修复为 `ApiError` → `ProviderUpstreamError(statusCode, message)`，与真实上游 429 同等待遇；回归用例见 `src/proxy/AnthropicUpstreamDispatch.test.ts`。

线上核验（修复后真实流量）：请求 `commandcode/deepseek-v4.1-flash` 命中冷却后沿链换到 `opencode-go/deepseek-v4.1-flash` 成功，SpendLog 的 `routing_trace` 记录 429 原因（`rate_limit`，含「所有订阅账号冷却中」原文），`fallback_models` 两跳；deployment 处于冷却时走 `no_available_deployment` 直达 fallback。链耗尽透传 429 的分支由单测覆盖（生产无法安全编排全链失败）。

同轮发现并修（用户另行授权）：构建管线的 `RetainClientAssets.mjs` 对清单里已不存在的候选文件直接 `lstat` 崩溃——当时 `ui/out` 清单 12,835 条中有 526 条（全部根级 `__next.*.txt`）不在磁盘上，下一次前端构建必失败，复现两次。修复为缺失候选跳过、父链悬空同样跳过（并行会话完成编辑，本会话验证后部署）；标准部署 02:29Z 构建即以此脏清单跑通，产出清单 12,391 条、磁盘缺失 0 条，管线自愈。

## 2026-11-19 Usage 趋势图取消 Other 汇总

「Tokens Over Time by Model」把 `hy4-flash-free` 藏进了 Other：该模型按免费额度记账、花费为 0，detail 按花费排序且第一页只有 20 个模型，它落在第二页之外；两张图再各自取本榜前 7，于是 2026-11-19 的 409M token 只剩一条灰色 Other。生产数据核对（近 8 天 SpendLogs）：30 个模型、7 个 Key、5 个 endpoint；`hy4-flash-free` 按 token 排第 2，按花费排在最后一个分页。

处理：

1. **图中不再有 Other**。`UsageSeriesLogic` 去掉 top-N 与余量聚合：每个实体都是独立系列，Token 图与花费图各按本榜排序；当时两张图都只收该指标大于 0 的实体，2026-11-29 起花费图改为收全部有用量的实体（`$0` 也作为读数画出），见[开发历史](development.md#开发历史）；颜色按两榜并集分配（同一实体两图同色），超过原有 14 个语义色后由新的 `UsageSeriesPaletteLogic` 按黄金角生成两两不同的颜色。
2. **detail 分页取齐**。`UsageOverviewStore.loadCompleteDetail` 在打开 Global Model/Key Activity 时顺序读取剩余分页（上限 10 页，只防御 `has_more` 异常），`dailyActivityApi.detail` 的页大小改为后端上限 100。没有 Other 兜底后，缺页会让柱高小于当日总量，所以图与折叠列表共用这份完整明细；超过上限时仍保留 “Load more”。
3. **悬浮明细容纳全部实体**。tooltip 行高 16px、间距 2px，最大高度 `min(70vh, 560px)`；19 个模型约 380px，不再被原来的 240px 截断。

验证：`UsageSeriesLogic.test.ts` 覆盖「免费但用量第一的实体留在 Token 图」与每张图颜色唯一（2026-11-29 起同一批用例还要求花费图收下 $0 实体、悬浮明细区分「没有请求」与「$0」）；`UsageSeriesPaletteLogic.test.ts` 覆盖 40 个系列无重复、前 14 色沿用原色板；`UsageOverviewStore.test.ts` 覆盖三页明细按顺序补齐。

线上核验（部署后真实生产页面，1440×1000、Asia/Shanghai、区间 2026-11-12..11-19）：Model Activity 的 Token 图图例 20 个模型、Spend 图 21 个，Key/Endpoint Activity 分别为 7/8 项，均无 Other、也无 “Other groups the rest” 说明；`hy4-flash-free` 在 2026-11-19 的 tooltip 里单独一行（417,031,429 token，颜色与图例一致）；逐个悬浮 8 根柱，Tooltip 各段之和与 summary 当日 `total_tokens` 完全相等（如 11-18 = 2,188,393,741），花费图差异只在两位小数的逐行取整范围内；detail 请求为 `page_size=100&page=1`，21 个模型一页取齐。

## 2026-11-19 模型改名残留清零与引用级联

`c661a22b` 诊断发现改名残留不止 fallback 配置一处：`commandcode/deepseek/deepseek-v4.1-flash` → `commandcode/deepseek-v4.1-flash` 的重建把引用留在了多个面。全面审计（30 组 + 33 别名，扫描 fallback 三段、alias 目标、override/fallbacks、团队/密钥/对象权限白名单、websearch 覆盖、能力执行模型）后修复：

- `yuping` 虚拟密钥白名单锁着旧名（密钥永远用不了改名后的模型）→ 改为新名；
- `glm-web-search-anthropic` 行上的 `model_info.fallbacks` 拼写 `gpt-5-4` → `gpt-5.4`（该字段是历史死存储，顺带改齐）；
- 加别名 `commandcode/deepseek/deepseek-v4.1-flash` → 新名，旧名请求恢复正确路由（此前 12 小时里旧名请求一直被残留 fallback 条目静默弹到 opencode-go）。改前备份 JL3 `/root/backups/rename-leftovers-2026-11-19T04-51-11.json` 与本机 `.cache/backups/` 同名文件。

机制固化（用户要求「改名必须级联修复所有引用方」）：新增 `src/management/ModelReferences.ts` 集中引用清单，三个入口共用——`/model/update` 改 `model_name` 自动级联；`POST /model/rename` 按三种语义（别名改名 / 组名善后 / 死名善后）重写引用；`GET /model/references/audit` 报告悬空。`/model/delete` 对组内最后一行设引用守卫（`force=true` 放行），`/config/update` 拦截新引入的悬空引用（既有悬空不拦，由审计端点暴露）。表边界约束保持：模型与配置仍只经 ModelRepository / ConfigRepository 读写，审计前强制失效缓存保证看到外部直改后的真实状态。规范写入 `docs/development.md` 的改名级联条目。

## 后续维护规则

1. 先读本文件，核实当前 TS commit/工作区，再读取对应源码和上游最终 PR/固定版本。不得覆盖用户未提交改动。
2. 从本次固定截止点往前重叠至少 7 天扫描；核对 published_at 与 mergedAt，展开 backport，排除项目创建前条目，记录 dev/rc 与稳定线差异。发布游标和实现游标分别维护。
3. 新 BUG 只有“对应执行能力已存在 + 当前可触发相同问题 + 源码/行为证据”三个条件同时成立才入表。未验证风险留在调查材料，不加入用户 BUG 报告；缺少子系统不叫 BUG。
4. 新功能进入 F-ID 能力组和逐条索引。原始功能与回补关联，不重复累计功能数；工程维护不当作功能。建议明确添加/条件添加/暂缓/不添加，不能把已有行为写成待复刻。
5. 已实施后记录 TS commit、验证日期/命令、实际覆盖路径和剩余边界；只对验证成立的范围标记对齐。修复后的 BUG 移到已对齐历史，未部署单独注明。
6. 已撤销或改变默认行为时覆盖原建议并保留出处，不机械搬运每条历史 feat/fix。下次根据新证据更新表，不重复创建事实文件。
7. [旧 parity 计划](../.claude/plans/parity-fix-plan.md) 是历史上下文，不作为当前完成状态或生产授权；本记录是唯一对齐维护入口，源码与执行结果是行为事实源。

## 批次日志

| 日期 | 调查范围 | 当前结果 | 业务实施 / 部署 |
| --- | --- | --- | --- |
| 2026-10-11 首轮 | 最近 30 天，后扩展到项目创建以来 | 原 53 个抽样主题；旧表混合 BUG、空缺能力与待验证风险，已由本批次两类报告替代 | 无 / 未部署 |
| 2026-10-11 分类复核 | 固定 171 条发布窗口、完整功能标注及非 feat 新增契约，展开回补源；当前 TS 实现 | 9 个 BUG 隔离探针确认；50 个新增能力组，1420 个原始 PR 逐条建议；60 个工程/回补审计；已排除未验证风险与无对应功能的上游修复 | 无 / 未部署 |
| 2026-10-11 建议实施 | 用户选择 F02/F03/F04/F05/F06/F07/F15/F16/F19；现有 Provider/Router/DB 范围 | 9 组建议增量；7 个确认 BUG 修复，2 个未选 BUG 保留；逐条实施状态见功能索引 | 未提交工作区 / 未部署 |
| 2026-10-12 审查与部署 | 对本批兼容、流式生命周期与生产协议进行审查 | 修复 7 项本批回归；1504 后端测试通过；生产 API 与 4 条真实调用路径通过；保留已有 lint/UI 基线与上游过期别名限制 | 未提交工作区 / 已部署（最终镜像见发布记录） |
| 2026-11-08 Cost Tracking | Dashboard cost-tracking 页面报错，定位为 Python 有、TS 缺失的三个端点 | 实现折扣/保证金配置读写与 `/cost/estimate`，折扣→保证金口径接入落账、预算 reservation、`/spend/calculate` 与响应头；provider 校验限定本部署真实值 | 未提交工作区 / 已部署并线上核验 |
| 2026-11-09 SpendLog 去重 | 生产 `LiteLLM_SpendLogs` 364 GB / 99.4% 是 TOAST，同一会话上下文逐轮重复存储 | 新增 `LiteLLM_SpendLogBlocks` 内容寻址块表，`messages` / `body.messages` / `body.input` 改存引用；读侧 5 个入口统一组装，时间线 SQL 引用感知；日志侧取消 32 KB 截断 | 未提交工作区 / 已部署并线上核验 |
| 2026-11-17 Usage 时区与负载 | Usage 时间过滤按浏览器时区偏移；YTD full 大响应和前端全量加载 | 本地日历分桶（IANA/固定偏移）、历史 UTC 日补齐；新增 summary/detail 视图与分页，Cost 只取 summary，Activity 懒加载 detail，导出仍取 full；full 契约保留 | 未提交工作区 / 已部署并线上核验 |
| 2026-11-17 Usage 请求性能 | Usage 首次加载和切换 Tab 仍慢；summary/detail/导出重复扫描 SpendLogs | summary/detail/导出复用按鉴权、时区、过滤条件和原始覆盖范围隔离的 30 秒新鲜/10 分钟 stale-while-revalidate 内存行缓存，7 天/30 天/YTD 起始日共享；把 cache token、resolved_model_group、endpoint 投影为 SpendLogs 小列（0019），本地时区 raw 查询不再解压 metadata/proxy_server_request；summary 和非 endpoint detail 仍不返回 endpoint 维度，endpoint/full 读 endpoint 列 | 未提交工作区 / 已部署并线上核验 |
| 2026-11-17 SpendLog 读路径 | Logs 列表 metadata 每行解压、详情同一对话下发 3 份、旧 `/spend/logs` 默认 1000 行正文、块缓存 32 MiB | 列表复用 0016/0019 标量列并裁剪重复 usage metadata；详情新增 `compact=true`，重复 body/upstream 只留 `$messages` 标记，前端展示层还原；旧分页默认摘要、正文 `include_content=true` 且最多 50 行；认证头写入与历史读取统一脱敏，删除 Responses 内部 body；块缓存默认 128 MiB/250k 已知 id，Brotli q1 | 未提交工作区 / 2026-11-17 已部署并线上核验：compact 样例 1.59 MB→0.60 MB，列表 50 行摘要 129.9 KB，正文 pageSize 上限 50，历史 Authorization 读取为 `[REDACTED]`，容器 healthy 无 OOM/重启 |
| 2026-11-17 DB 清理 | 读路径切换后仍有 8 个无人查询的 Python 视图、空测试 schema、只写不读的 AgentsTable、Python 迁移历史与块表 `first_seen`；历史认证头/内部 body 仍占 TOAST | `0020` 用 `IF EXISTS` 删除无读入口对象；同步移除 schema/导出/Python 基线引用与 spend 写路径；历史敏感字段用可重入批处理脚本物理替换，块表保持只增不删 | 未提交工作区 / 2026-11-17 已部署并线上核验：`public` 表 34→32、视图 8→0，迁移 21 条，52,128 行敏感字段清零，compact 详情 200 且无明文/内部 body |
| 2026-11-17 前端详情缓存 | Session 切换行时反复请求单条详情；批量详情接口没有前端调用方 | `LogDetailsStore` 按 `request_id + start_date` 缓存已结算详情（在途 10 秒），抽屉按实际渲染的相邻 ±2 行预取；缺失项合并到 `/spend/logs/ui/batch`，批量接口与单条详情共用 compact 组装并对冷存储 payload 做块还原/脱敏；单条详情保留为当前行和未命中兜底 | 未提交工作区 / 2026-11-17 已部署并线上核验：J/K 往返只产生首次单条详情请求，相邻行由一次 3 条批量补齐；详情、Diff 与虚拟列表渲染正常 |
| 2026-11-17 TPS 采样门槛 | TTFT 接近 Duration 时生成窗口只剩几毫秒，按比例算出的输出 TPS 会出现 4000 tok/s 这类读数；Speed 卡片用「各请求 TPS 的算术平均」，短请求与长请求等权 | 生成窗口增加 300 毫秒绝对下限（与 1% 比例门槛并存），Logs 格与 Speed 曲线共用同一判据；Speed 的桶内点与卡片平均值改为 token 加权（Σ输出 token ÷ Σ生成秒数），中位数仍按请求数汇总 | 未提交工作区 / 2026-11-17 已部署并线上核验：下限先取 100 毫秒仍留下 9000–13000 tok/s 的 Responses 投递尖峰，最终取 300 毫秒；近 2 天逐请求读数（无下限／100 毫秒／300 毫秒）p99 4082→992→429、最大 15891→13307→3932，Speed 首位卡片 502.5→222.0→221.0 TPS，Logs 最新 200 行中显示 TPS 的行数 141→133→98 |
| 2026-11-17 Logs TPS | Logs 只有输出 TPS；Speed 卡片仍用总耗时，非流式与缓冲上游行混入曲线 | TPS 列拆 Input（未缓存输入 ÷ TTFT）与 Output（输出 ÷（总耗时 − TTFT））；TTFT 占满请求或生成窗口不足总耗时 1% 时整格隐藏；Speed 改用同一生成窗口与门槛，不可测算行进入 `models_without_speed` | 未提交工作区 / 2026-11-17 已部署并线上核验：Logs 当前 43 个渲染行中 17 行显示 Input、14 行显示 Output，8 行 TTFT=Duration 均不显示 TPS；Speed 返回 9 条可测算序列，top 平均 502.5 TPS，无百万级毛刺 |
| 2026-11-18 结构化输出跨协议 | `d4f521d2` 结构化输出经 Codex `/messages` 返回 400，定位为 name 缺失与 strict 隐含严格校验；对照 LiteLLM 与 CLIProxyAPI 的 main 实现 | 补默认 `name`；`strict` 按 schema 形态判定并在不可满足时降级；`user` 截断 64、`session_id` 转 `prompt_cache_key` | 未提交工作区 / 2026-11-18 已部署并线上核验：严格与宽松 schema 探针均 200（后者修复前 400），SpendLog 全 `success`、容器 healthy 无 OOM/重启 |
| 2026-11-18 上游模型元信息 | 七家订阅上游的模型字段各不相同，本地目录缺上下文/输出上限/价格；逐家核对真实响应：OpenCode Go `limit.*`/`cost.text.*`、CommandCode `context_length`、Codex `context_window`、Claude `/v1/models` 可空限额 + 公开 `model-catalog.json` `runtime.max_*`、Kimi `context_length`、Antigravity `v1internal:fetchAvailableModels` 的 `maxTokens`/`maxOutputTokens`、xAI 官方 `context_length` 与「USD 分 / 100M token」价格 | `upstream/` 适配器 + `LiteLLM_UpstreamModelMeta` 持久弱缓存（4 小时 TTL、失败 10 分钟、stale-while-refresh）；合并优先级 配置 > 内置价目表 > 上游，仅填空缺；费用在配置无正价时用上游目录价，并在请求发生时把实际单价、每字段来源与当时的上游目录价/抓取时间冻结进 `cost_breakdown.price_snapshot`；表单留空单价按未配置处理（不再写 0）；请求侧超输出上限 400；`/v2/model/info` 与 `/model/upstream_info` 暴露上游块；上游图标只在展示值确实来自上游时出现（模型列表/卡片的限额与价格、编辑表单留空字段、日志详情），费用气泡只列单价 | 未提交工作区 / 2026-11-18 已部署并线上核验：`opencode/glm-5.3` 请求按上游 `$1.40/$4.40/$0.26` 每 1M 计价，spend 日志 `price_snapshot.sources` 三个字段均为 `upstream` 且冻结同价目录；Logs 31 行中仅该行出现费用图标，气泡只含三条单价与「上游 glm-5.3 · opencode-go · 抓取于…」；配置价行（`deepseek-v4.1-flash`）无图标、快照无 `upstream` 块；详情「计费单价（请求时冻结）」铺开同样数据 |
| 2026-11-29 输出上限限缩 | `opencode/glm-5.3` 上游上限 131072，客户端按上下文一半发 384000，桥接层直接回 400 并让调用方自己改小 | `clampUpstreamOutputLimit` 在协议转换前按上游缓存上限改写请求侧输出上限（`max_output_tokens` / `max_completion_tokens` / `max_tokens` / `maxOutputTokens` / Gemini `generationConfig`），`max_tokens` 被压时同步压 `thinking.budget_tokens`；客户端原始请求体不动，改写留一根去重的 warn 与 `litellm_llm_output_limit_clamped_total`，并记一条 `output_limit:clamped` 能力标记（Logs 的 Feature 列显示 Output limit clamped 与压过的字段）；没有缓存上限时原样放行 | 未提交工作区 / 2026-11-29 已部署并线上核验：`max_tokens: 384000` 探针打 `opencode/glm-5.3` 返回 200（`content: ok`），warn 中 `limit=131072`、rewrites 为 `max_tokens:384000->131072`，计数同步 +1；上线后真实流量自动限缩 `hungerg-free` / `hy4-flash-free`（上限 65536）；探针行与 7 条真实流量行的 `metadata.applied_features` 都带 `output_limit:clamped`（detail 为 `max_tokens: 384000 → 131072`、`max_output_tokens: 384000 → 65536`），Logs 列表接口同样返回；容器 healthy、无 OOM/重启，health 与 `/ui/` 均 200 |
