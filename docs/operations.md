# LiteLLM TS 运维文档

这份文档回答「系统跑在哪里、依赖谁、怎么发、出事按什么顺序看」。当你要发布、核验、回滚或排查生产问题时看它。它给的是**判断与入口**：拓扑值、命令和诊断阈值由 `$deploy-litellm-ts` 技能的 reference 与主机当前脚本维护，本文不复制一份可能漂移的副本。

## 定位与边界

覆盖：事实源与冲突裁决、外部依赖与服务商、持久化与文件位置、发布与回滚的判断、日志与监控入口、按现象组织的排查指引、运维事件历史。

不覆盖：产品意图（[产品文档](product.md)）、代码分层与门禁细节（[开发文档](development.md)）、`AGENTS.md` 里的授权与协作规则（引用，不复述）。

## 事实源与冲突裁决

按下面顺序裁决，前面能回答就不用后面：

1. 用户本轮的授权与范围限制。
2. 当前源码与 `package.json`。
3. 标准部署脚本与主机当前配置。
4. 容器、进程、日志与数据库活动。
5. `$deploy-litellm-ts` 的 reference 里的已知拓扑（只用于定位，不能替代现场确认）。

现场与文档不一致时，先用只读证据确定事实，再决定动作；无法唯一确认安全入口或工具链时停下报告，不要猜路径、版本或容器名，也不要在标准脚本之外自己拼一套部署。

## 运行环境入口

生产是单实例服务：一次性替换容器、允许短暂停机，不做蓝绿或多副本（这条取舍的来历见[产品文档](product.md#定位与边界)）。容器内 `node dist/main.js` 对外监听 `APP_PORT`（默认 4000），Dashboard 由同一进程从 `ui/out` 静态托管。

以下项目**值不写在这里**，每次现场确认，位置如下：

| 项目                       | 去哪里确认                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------ |
| SSH 主机入口、远程副本路径 | `$deploy-litellm-ts` reference 的「已知拓扑与事实源」，再用远端 `pwd`、`git status` 复核                     |
| 验证容器与生产容器名       | 同上 reference，再用 `docker inspect` 核对挂载与状态                                                         |
| 标准部署入口脚本           | 主机当前服务配置；reference 只给候选路径                                                                     |
| 外部入口域名与健康检查路径 | reference 的「标准部署与上线核验」一节                                                                       |
| Node.js 工具链             | `package.json#engines` + 主机实际 `node`/`npm` 版本；不在文档里固化绝对路径                                  |
| 生产配置与环境变量         | 部署脚本与容器运行参数（`config.yaml` 路径由 `CONFIG_PATH` 决定）；只读路径与用途，不打开 `.env`、不输出凭据 |

源码与构建副本的分工：本机 `~/src/liasece/litellm-ts` 是唯一源码，JL3 上的副本只由 `~/bin/jl3-sync <本地仓库路径>` 单向进入（删除跟随本地；`.git`、`node_modules`、`dist`、`ui/out`、`*.tsbuildinfo` 与 `.jl3-sync-ignore` 列出的目录留在远端）。同步是发布的前置条件，但同步本身不等于部署授权。过渡期的 Samba 映射 `/Users/jansen/jl3/src` 只读保留，不再作为工作目录，也不要从它发起同步。

## 外部依赖与服务商

| 依赖                | 用途                                                                                                                                     | 失效时的影响与退路                                                                                                                                                                                                                                                                                                                                 |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL          | 唯一持久化：配置、模型部署、凭据、SpendLogs 与块表、在途登记、预算与汇总                                                                 | 服务不可用；启动阶段会在有限预算内等待数据库就绪（认证失败、库不存在一类配置错误不重试，见[启动链路记录](startup.md)）                                                                                                                                                                                                                             |
| 直连上游 LLM 供应商 | DeepSeek、MiniMax、GLM、MiMo、LLMux、VLLM、OpenAI、Anthropic                                                                             | 单个供应商故障应 fallback 或原样透传，不拖垮网关；入口清单以 `src/providers/ProviderRegistry.ts` 为准                                                                                                                                                                                                                                              |
| 订阅上游九家        | Codex、Claude、Kimi、Antigravity、xAI、CommandCode、OpenCode Go、DevEco Code、OpenKodo                                                             | 账号冷却、配额耗尽、refresh 失败都表现为该来源不可用；账号状态在 Subscriptions 页与 `/subscriptions/*`                                                                                                                                                                                                                                             |
| 远端模型价格快照    | 从 `https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json` 拉取，`src/cost/ModelCostMapService.ts` | 监听后异步预热、失败回退镜像内置的 `src/data/model_prices_and_context_window.json`，不影响启动。上游按 provider 收录、更新滞后，订阅渠道（opencode-go 等）新增模型常常没有条目，价格显示为空；这类缺口写进仓库补丁表 `src/data/model_cost_overrides.json`（维护方式见[持久化与文件位置](#持久化与文件位置)），不要临时改生产库里的 deployment 价格 |
| 上游服务状态页      | Logs 页顶部的 5xx 告警提示（用户 2026-08-04 要求）                                                                                       | 只是提示，不参与路由决策                                                                                                                                                                                                                                                                                                                           |

新增外部依赖前先确认失败语义：它是否在启动关键路径上、失败是降级还是阻断、有没有本地兜底。

## 持久化与文件位置

- **数据库结构与迁移**：结构定义随代码走（`drizzle/`、`src/db/schema/`），实例、连接串与账号随环境走。迁移由容器启动时执行，`0000` 基线字节不可改，后续改动一律新增迁移。
- **SpendLog 存储**：`LiteLLM_SpendLogs` 存行，重复正文按内容寻址进 `LiteLLM_SpendLogBlocks`。块**只增不删**，删块会让仍引用它的日志失去内容；磁盘治理优先处理历史行与 TOAST，不要清块表。引用化覆盖 `messages`、请求体里的 `messages`/`input`/`tools`/`system`，以及响应体回显的 `tools`（Responses API 把请求的工具表原样放回响应，23 万行只有 52 个不同值，与请求侧指向同一个块）。块表只保留 `block_id` / `payload` / `byte_size`；`first_seen` 没有读取方且无法作为清理依据，`0020` 已删除该列与索引。读侧块缓存默认 128 MiB，已知 id 上限 250k，分别用 `LITELLM_SPEND_LOG_BLOCK_CACHE_BYTES`（0 关闭载荷缓存）和 `LITELLM_SPEND_LOG_BLOCK_KNOWN_IDS`（0 关闭 known 集合）调整。缓存只影响命中率，不改变正确性；块 id 由内容决定，跨副本无需失效。当前进程常驻内存约 250 MiB，容器未设内存上限，扩容到 128 MiB 不需要同步改部署参数。
- **在途登记**：`LiteLLM_ActiveRequests` 只应保留真正在途的行；进程启动时会把旧进程遗留行标为 aborted。行在请求期间是增量补写的：路由解析（alias 展开、Model Override、fallback 决策）、上游交换、上游账号与首个 chunk 各有自己的触发点，因此 `model` 与 `metadata.resolved_model_group` 在本轮上游请求发出之前就已经是实际执行模型。`model` 的语义与结算行一致（实际执行模型），`model_group` 才是客户端请求的公共名；排查「进行中的行一直显示别名」时先确认是否停在这条链路上，而不是去查缓存或轮询间隔。
- **持久层缓存**：服务单实例部署，配置与账号变更都经过本进程的仓储层，因此读副本放在仓储层并允许分钟级窗口，写入时由仓储写穿（立刻更新副本）。分两类：整表副本（配置、模型部署、凭据、搜索工具、上游元信息）兜底整表重读默认 300 秒，`LITELLM_TABLE_CACHE_SAFETY_REFRESH_MS` 可调（0 关闭）；按键副本（token、用户、团队、组织、成员关系、预算、项目、终端用户、对象权限）TTL 默认 300 秒，`LITELLM_AUTH_REPOSITORY_CACHE_TTL_MS` 可调（0 关闭）。写路径（注销、续期、记账提交、管理端点改删）一律写穿或按标签失效，所以「改完下一个请求生效」不依赖 TTL；TTL 只兜底运维直接改库这类旁路写入，调大只会让旁路变更晚一点可见。记账与流水表（SpendLogs、块、预留、在途、日汇总、图片历史、隐私统计）不进缓存。命中但剩余 TTL 不足 `LITELLM_AUTH_REPOSITORY_CACHE_REFRESH_AHEAD_MS`（默认 TTL 的四分之一、不少于 250 毫秒，0 关闭）时，请求仍然立刻拿到缓存里的旧值，后台补读一次，把「刚跨过 TTL」的那次同步查询移出请求路径；同一键同时只补读一次，并发上限 8，补读失败保留旧值。
- **旧日志回填**：新请求的[编码器](../src/spend/SpendLogBlocks.ts)会移除输入中已有的引用键。旧日志可能已有块引用，不能将数据库行直接当新请求重新编码。[仓库回填脚本](../scripts/backfill-spend-log-blocks.cjs)区分已编码行，并支持还原比对；它的跳过判断查看消息列，`--response-tools` 模式下改为查看响应里的工具引用键，且该模式只改写 `response`、不碰消息与请求体。先在隔离样本中覆盖纯内联、已引用、仅请求体带引用和混合数据；逐条对照还原后的消息与请求体，再重复回填，确认引用未变、没有缺块。没有可验证的恢复副本或出现不一致时，保留原行与块，停止扩大批次。
- **Usage 投影列**：`0019_spend_log_scalar_columns.sql` 为 `LiteLLM_SpendLogs` 增加 cache token、resolved model group 和 endpoint 四个小列，并在迁移内回填历史行，避免读侧切换窗口。可用 [回填脚本](../scripts/backfill-spend-log-scalar-columns.cjs) 的 `--count` 核对剩余量；只有迁移中断或外部写入造成不一致时才用 `--write` 补跑，脚本只更新四个标量列。列表与详情读路径已经直接使用这些列；不要再为 metadata 里的小字段新增重复列。
- **上游 key 归因列与关联表**：`0025_upstream_key_account.sql` 给 `LiteLLM_SpendLogs` 加可空 `upstream_key_hash`，并新建 `LiteLLM_UpstreamKeyAccount`（hash 主键、`account_kind` / `account_id` / `provider` / `created_at`，无外键）。关联表只增不删：账号或 Credential 删除后仍保留 account_id，旧花费才能继续归组；不要为清理磁盘删除历史关联。旧镜像不读这两列，回滚代码不需要回滚结构；新镜像首次启动会执行迁移，列可空所以不需要回填历史行，历史花费在 Usage 账号视图显示 `Not recorded`。日志详情对管理员额外返回 `upstream_account`（该行最终实际使用的订阅账号或 Credential，label 与 Usage 账号维度同源），非管理员不返回，上游 key 指纹本身也不下发。

- **最新健康检查状态表**：`0028_model_health_check_latest.sql` 新建 `LiteLLM_HealthCheckLatest`，按 `model_key`（deployment ID 或 `alias:<模型组名>`）每个目标一行，保存最近一次主动检查的 `status`、`checked_at`、`latency_ms` 与脱敏截断后的 `error_message`。原先这些结果只在 `/health/latest` 的进程内存里，容器重启或重新部署后模型列表的徽标全部回到未检查；现在写穿到数据库，页面刷新和重启后仍能看到上次结果。表只保留最新一行、不记历史，行数与模型数量同阶，不需要清理任务；要重置全部徽标直接 `DELETE FROM "LiteLLM_HealthCheckLatest"` 即可，下一次检查会重新写入。失败原因写库前已按部署配置与请求头脱敏并截断到 400 字符，不要把它当完整上游响应使用。旧镜像不读这张表，回滚代码不需要回滚结构。

- **在途行账号归因列**：`0027_active_request_upstream_account.sql` 给 `LiteLLM_ActiveRequests` 加可空的 `upstream_account_kind` / `upstream_account_id` / `upstream_account_provider`。结算前的请求还没有 key 指纹与关联，账号只能记在在途行自己身上；三个列由 `recordUpstreamIdentity` 补写（直连解析部署与订阅桥接换 token 后都走它），重试换账号会改写它们，而且换号那一刻就会改写，不需要等本轮请求发出。列可空且不回填，旧镜像不读这三列，回滚代码不需要回滚结构。`GET /spend/logs/ui/active` 是账号卡片「In progress · N」侧边窗口的数据源：只返回 `status = in_progress` 且租约未过期的行（上限 500，按开始时间倒序），管理员额外拿到 `upstream_account`，原始三列不出现在响应里。
- **单价与峰谷投影列**：`0023_spend_log_price_columns.sql` 给 `LiteLLM_SpendLogs` 加 `unit_prices`（本行实收 per-token 单价，已含峰时倍率）与 `peak_tier`（`peak` / `off_peak`，未配置峰谷为 NULL）两列，并在迁移内用一条 UPDATE 回填历史行。回填要 detoast 全表 metadata，2026-11-19 生产实测约 20 秒、写入约 10 万行，是一次性的启动成本；这段时间容器尚未监听，属正常阶段，不要按 unhealthy 重启。读侧以列为准、缺列时回退 `metadata.cost_breakdown.price_snapshot`，所以回填不完整也不影响展示；不要另写脚本补这两列，语义是「请求结束时冻结的实收单价与档位」，事后重算会写出与账单不符的值。旧镜像不读这两列，回滚代码不需要回滚结构。
- **旧日志分页**：`GET /spend/logs` 默认返回轻量摘要，不再带 messages/response/proxy 正文；需要历史正文的脚本或排障调用要显式加 `include_content=true`，该模式单页最多 50 行。这是面向公共读契约的有意收紧，客户端升级前先用小 `page_size` 验证。`GET /spend/logs/ui/:request_id` 支持 `compact=true`，dashboard 固定使用它；手工调用不带时得到完整展开。内部 `POST /spend/logs/ui/batch` 只用于 dashboard 补齐缓存缺失的已结算详情，响应同样是 compact 形状；它不替代按权限实时读取当前详情。
- **TPS 口径**：Logs 列表的 TPS 列分别显示 Input（未缓存输入 token ÷ TTFT）和 Output（输出 token ÷（总耗时 − TTFT））。TTFT 缺失或等于/晚于结束时间时没有独立生成窗口，整格不显示；非流式请求的 TTFT 通常等于结束时间，这是正常现象。上游把整段回答缓冲到最后才写出时，首字与结束只差几毫秒，生成窗口不足总耗时 1%、或短于 300 毫秒的行也隐藏，否则几毫秒的分母会把交付毛刺放大成百万 TPS；两个门槛分别挡长请求与短请求里的短窗口。Speed 页只展示 Output TPS，使用同一分母与同样的 1%／300 毫秒门槛，因此这类调用会出现在「有调用但没有可测算输出速度」列表，而不是被算成异常快或异常的模型；曲线点与卡片右上角都是逐请求 TPS 的中位数，tooltip 与卡片底部的平均值按 token 加权（Σ输出 token ÷ Σ生成秒数），改变权重口径后不要用「各请求 TPS 的算术平均」解释图表。同一张图的右轴与蓝色曲线是同一批可测算请求的首字延迟（TTFT = `completionStartTime - startTime`，单位秒）：蓝色曲线画的是逐请求 TTFT 的中位数，桶内平均是 ΣTTFT ÷ 请求数，卡片底部平均按请求数加权，中位数同样按请求数汇总，而不是像 TPS 那样按生成秒数加权，否则长回答会独占读数；它只是同一组请求在首字之前等了多久，不是 TPS 的分母。排查「某模型有调用却没有速度」时先看 `completionStartTime` 是否严格早于 `endTime`，再看 `endTime - completionStartTime` 是否同时达到总耗时的 1% 与 300 毫秒。
- **请求头脱敏**：SpendLog 与在途行的 `proxy_server_request.headers` 在写入时把 Authorization、Proxy-Authorization、api-key、x-api-key、x-goog-api-key、x-litellm-api-key、cookie、set-cookie 的值替换成 `[REDACTED]`，读取侧对历史行再做一次兜底。排障只能看到头名，不能从 Logs 详情或导出里恢复凭据值。
- **历史敏感字段清理**：读侧脱敏只保证不展示，不会删除历史行 TOAST 里的原值。`0020` 部署完成、确认新容器已提供 `prepareSpendLogProxyForStorage` 后，先把 [清理脚本](../scripts/cleanup-spend-log-sensitive-data.cjs) 放进容器做只统计运行（不要加 `--write`），再按主键游标分批执行；脚本幂等，只改 `proxy_server_request`，不会动账务列、消息正文和块引用。2026-11-17 只读统计为 `LiteLLM_SpendLogs` 52,128 行、`LiteLLM_ActiveRequests` 0 行；执行后复查两项均为 0，原始 Authorization / x-api-key / `__litellm_responses_body` 均为 0。脚本需要 `pg`，在容器内运行时设置 `NODE_PATH=/app/node_modules`，或直接放在 `/app` 下。不要把 `--write` 与在线请求高峰叠在一起；每批默认 200 行、50 ms 间隔，超时和锁等待由脚本事务限制。
- **无读取入口对象**：`0020_cleanup_unused_objects.sql` 删除 8 个无查询视图、空测试 schema `litellm_credential_e2e`、空的 `drizzle` schema、仅被记账结算写入累加 spend 的 `LiteLLM_AgentsTable`、Python 迁移历史 `public._prisma_migrations`，以及块表 `first_seen` 列。`public` 表从 34 张降到 32 张。迁移执行前已用生产 `public` schema 的临时克隆验证；这些对象没有当前读路径，但属于不可逆结构变更，不能按普通代码回滚处理。
- **账号运行状态**：`GET /subscriptions/accounts` 每个账号带 `health`：额度耗尽（`exhausted_until` / `exhausted_reason`）、调度冷却（`cooldown_until` / `cooldown_status` / `cooldown_model`）与最近一次上游失败（`last_error`）。冷却与最近错误是进程内事实，重启后从零观察；额度耗尽能从 `LiteLLM_SubscriptionAccountState` 的落盘状态恢复。排障时若卡片上没有状态行，说明账号当前没有这些事实，不代表历史上没失败过——历史看 Logs 按账号过滤。
- **订阅账号**：正文与有效性都在 `LiteLLM_SubscriptionAccount`（`payload` + `trashed_at`），回收站是字段而不是目录；托管 CommandCode 账号与 OpenCode key 由配置投影成账号行。彻底删除（`DELETE /subscriptions/accounts/:id/purge`）会同时移除配置里的来源，删了就不会被投影重建。旧 `CLIPROXY_RUNTIME_ROOT`（镜像默认 `/var/lib/litellm/cliproxy`）下的 auth 文件与 `.trash` 只在首次启动时导入一次（完成标记在 `LiteLLM_Config.subscription_account_legacy_import_state`），之后不再更新，作为部署时刻的冷备份保留；永久删除某个订阅账号时会一并删除它在 auth 根目录和 `.trash` 的同名副本。备份范围因此以数据库为主；迁移实例时不要只搬 auth 目录。
- **凭据存放**：模型凭据走 `LiteLLM_CredentialsTable`（`CredentialSecretBox` 加密），`LITELLM_SALT_KEY` / master key 只在运行环境里。本文与任何日志、截图、补丁都不得出现它们的值。
- **前端产物**：`ui/out` 由构建阶段产出，运行时只读；缺失资源必须返回 404，SPA 回退只覆盖页面路由。构建脚本会把上一版被引用的 hashed 资源复制到新产物里，让还开着旧页面的客户端不至于 404；兼容窗口由 `ui/litellm-dashboard/scripts/RetainClientAssets.mjs` 的 `MAX_RETAINED_GENERATIONS`（默认 8 版）与 `MAX_RETAINED_BYTES`（默认 192MB）界定，超出即重新计数。早期没有上限，`ui/out` 在生产副本上累积到一万五千多个文件、镜像静态目录近 400MB，构建与同步都被拖慢；清理这个目录是安全的（它只是产物），但不要改历史 manifest 之外的文件名。
- **价格补丁表**：`src/data/model_cost_overrides.json` 与代码同发布、随远端快照一起生效（远端与内置镜像两条路径都会合并）。键按 `provider/model` 写，条目只需价格字段与 `source`；它只补上游没收录的模型，不会删条目。上游收录后仍以补丁为准，需要核对上游价目与原条目是否一致再删除补丁。改价依据优先取供应商官方价目页，不把价格写进 deployment 的临时配置。

## 部署与发布

授权边界不在这里定义：谁可以部署、什么算完成，见 `AGENTS.md` 的「授权与安全边界」「完成定义与部署闭环」，以及 `$deploy-litellm-ts` 的模式判定。运维侧只补充判断：

1. **前置**：按[完整工作树与同步校验](../.agents/skills/deploy-litellm-ts/references/troubleshooting.md#完整工作树与同步校验)记录输入、执行门禁并同步。提交号相同的两次发布也可能包含不同功能，按实际输入指纹与运行镜像核对。
2. **执行**：只用现场确认过的标准入口，不手工拼 `docker run`，不在验证容器里跑宿主机部署脚本。
3. **观察阶段而不是看单条输出**：后端构建 → Dashboard production build → 镜像构建与校验 → 数据库只读预检 → 旧容器切换 → 新容器启动与迁移 → 健康检查。某阶段长时间无输出不等于失败；只要迁移事务仍活跃、容器仍在运行且未 OOM，就不要停止或重启。
4. **上线核验**：容器 running/healthy、无 OOM、无异常重启；有限范围启动日志显示服务与迁移就绪；外部健康入口与 Dashboard 入口可用；本次改动的真实可观察行为在生产上验证过。部署命令结束不等于发布成功。

排查热路径性能时，按相近的请求速率和请求大小对比 `event_loop_delay_ms` 与 `pre_upstream_ms`，并将 `upstream_headers_ms` 单独读。2026-11-28 的同步分词修复上线后 7 分钟内未再观察到长停顿，当时约 16 请求/分钟，发布前高峰有 100 至 290 请求/分钟。下一次同量级流量的样本用于确认高峰效果。上游 429 调度以真实候选、冷却与尝试顺序验收。该窗口内没有 OpenCode Go 429。

失败时先定位到阶段再决定动作，不靠重复重启掩盖构建、依赖、网络或迁移问题。需要新权限、基础设施变更、生产数据写入或破坏性恢复时，保护当前可用状态并请求授权。

## 回滚

- **代码回滚**：保留上一已验证镜像，按 `$deploy-litellm-ts` 的恢复流程切回。不要为此改数据库结构。
- **多名字 alias**：`model_group_alias` 里的 `names` 只是 JSONB 内的字段，没有数据库迁移。旧镜像能读主名字，但会忽略 `names`，附加名字在模型发现和路由里都会消失。回滚代码不需要改库；如果旧镜像期间仍要保留全部名字，先在停服务时把每条 `names` 展开成独立的 map 键（以原名称为键、复制同一份值并删除 `names`），再启动旧镜像。新镜像能直接读取展开后的平铺配置。
- **数据库**：普通迁移以新增为主，但 `0020` 是本轮有意的结构清理，已删除无读入口的视图、表、列与旧迁移 schema；回滚到更早镜像前先确认旧代码是否还引用这些对象。`LiteLLM_AgentsTable` 的 spend 更新已从当前代码删除，旧镜像若恢复该路径，需要先恢复表或同步回滚本次清理。历史上 `0000` 基线字节被改动会触发 `MIGRATION_ARTIFACT_MISMATCH`，这是保护而不是故障。
- **块表与日志**：回滚代码不会让引用形态的行不可读（引用会退化成可见 JSON 结构），但真正的修复是恢复 `LiteLLM_SpendLogBlocks`。因此块表要纳入备份范围。
- **订阅运行时**：账号已迁到 `LiteLLM_SubscriptionAccount`。回滚到不读该表的旧镜像时，旧代码会按 auth 文件启动，只能看到部署时刻导入前的 token 快照——迁移后发生的登录、刷新与回收都不会写回文件，需要在旧镜像里重新登录或手工修文件。前向迁移只新增表与索引，旧镜像不会因为多出这张表而失败。旧镜像若仍期望 CLIProxy 子进程，则不能再按新架构回退（见[运维历史](#运维与事故历史)）。

## 日志与监控入口

| 想知道什么                 | 看哪里                                                                                                                                                         |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 容器活着吗、有没有重启/OOM | `docker ps -a` / `docker inspect`（状态、OOMKilled、RestartCount）                                                                                             |
| 启动到哪一步、报了哪些错   | 容器日志（有限范围读取，不持续刷历史）                                                                                                                         |
| 健康与存活                 | `/health/liveliness`（Docker healthcheck 用的就是它）、`/healthz`（带 `version`/`commit`/`startedAt`/`uptimeSeconds`，部署后先看它确认跑的是哪个构建）         |
| 服务自身指标               | `/metrics`（Prometheus 文本）、`/metrics/summary?window=`（人读概览）、`/metrics/slow`（慢请求与失败明细）。三者都需密钥，语义见[观测性专题](observability.md) |
| 具体请求发生了什么         | Dashboard → Logs：列表、详情（含上下游差异）、session 时间线、Routing 轨迹                                                                                     |
| 某模型快不快               | Dashboard → Speed                                                                                                                                              |
| 脱敏有没有生效             | Dashboard → Privacy（统计与开关）                                                                                                                              |
| 订阅账号与额度             | Dashboard → Subscriptions、`/subscriptions/status`、`/subscriptions/accounts`、`/subscriptions/logs`                                                           |
| 数据库慢语句与锁等待       | 慢语句日志（>800ms 带 SQL 形态指纹）、`pg_stat_activity`（只读）                                                                                               |

观测数据默认开启采集（`LITELLM_OBSERVABILITY_ENABLED=false` 才关闭）。没有部署 Prometheus 服务端，`/metrics` 目前供人工与临时抓取使用。

## 部署后 smoke

`make smoke`（即 `scripts/smoke.sh`）在发布后跑三项，任一失败非零退出：

1. `GET /healthz`：进程活着，并回显 `version`、`commit`、`startedAt`、`uptimeSeconds`。设置了 `LITELLM_EXPECT_VERSION` / `LITELLM_EXPECT_COMMIT` 时还会比对，防止旧镜像占着端口。
2. `GET /health/readiness`：数据库连得上、至少有一个部署。
3. `GET /v1/models`：带 `LITELLM_API_KEY` 的真实业务路径；未设置密钥时跳过并说明。

版本来自 `LITELLM_VERSION`（构建时注入，缺省读 `npm_package_version`），提交号来自 `LITELLM_COMMIT`，没有注入时如实为 `null`，不在运行时算路径。

## 按现象排查

### 会话列表落后于日志

先核对查询权限、最近活动筛选与[会话统计口径](session-timeline.md#可观测性中的会话列表)。迁移 0035 将存量会话键加入 `LiteLLM_SessionRefresh`，单个后台任务优先处理 `live=true` 的新变化，其余按批补齐。可只读按 `live` 分组检查待处理数，持续积压时查 `SessionCatalog` 警告与慢语句。重启会从剩余队列继续，版本变化的会话会重算。撤销访问归属或删除流水会同步撤销旧汇总。

`LiteLLM_SessionCatalog` 是可重建的读模型。回退应用保留新增表、列与触发器，旧版本期间的新变化仍入队。恢复后先核对队列和可见请求数，无须重写流水、费用或历史分支。

| 现象                                                     | 先看什么                                                                                          | 常见原因                                                                                                                                                                         |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 页面打不开或静态资源 500/404                             | 容器状态 → 静态资源路由 → `ui/out` 是否与镜像一致                                                 | 前端产物缺失或版本不匹配；SPA 回退把不存在的资源吞成 HTML                                                                                                                        |
| 请求返回 503「活跃请求记录数据库暂不可用」               | 数据库连通与连接池 → 该时段慢语句                                                                 | 在途登记写库失败；数据库重启或锁等待                                                                                                                                             |
| 首字（TTFT）变慢                                         | `/metrics/summary` 的 `pre_upstream_ms`、`upstream_headers_ms`、`event_loop_delay_ms`             | 本地数据库往返过多、上游慢、事件循环被同步工作占住；判定顺序见[观测性专题](observability.md#排查顺序)                                                                            |
| Logs 列表很慢、数据库 CPU 上涨                           | 列表查询计划与索引 → 分页参数                                                                     | 缺少覆盖索引、历史行过大、TOAST 膨胀；筛选列有专门的物化列与索引迁移                                                                                                             |
| 报「No available deployment for model」                  | 该模型的 deployment 是否启用、健康检查、冷却状态                                                  | 模型未配置、全部进入冷却、订阅来源缺账号或未就绪                                                                                                                                 |
| 订阅请求 401/403 反复                                    | `health.last_error.kind`、账号行 `payload` 的 `expired`/`timestamp`、`status`、`refresh_failures` | 先看 kind：`credential` 才查 refresh token 失效（终态错误会自动禁用），`permission` 是模型权益或地区限制，刷新凭据无效；不要把并发重复刷新当成解法                               |
| 订阅请求 429「所有账号都在冷却中」                       | 账号表 Rate limit、上游 `Retry-After`、`health.cooldown_kind`，以及文案里的「最近失败」           | 配额打满或上游限流；需要加账号或等窗口。只有 `credential` 与 `quota` 按账号冷却，`permission`/`rate_limit`/`upstream` 按模型归属，同账号其他模型不受影响                         |
| 请求 429「No deployments available」，日志里没有上游错误 | Logs 详情的 Cooldown cause 区块（`error_information.cooldown_context`）                           | 预检短路没有自己的上游交换；触发冷却的那一次错误决定原因，按它定位上游限流/鉴权/余额问题                                                                                         |
| 客户端报错但服务端看不到请求                             | 客户端 UA/协议、`codingClientModelMiddleware` 的改写、Alias 解析                                  | 客户端用了别名或 Claude 形状 ID，日志按别名登记；只查实际模型名会漏                                                                                                              |
| 流式失败而非流式成功                                     | 终止事件、压缩错误、连接取消顺序；区分服务端生成完成 / SSE 传输完成 / 客户端读取完成              | 仅见 `AbortError` 无法判断哪一端先失败；需要客户端侧证据                                                                                                                         |
| 流式请求 503「malformed stream event」或空回答           | `response.resp_status`、`metadata.applied_features`、有无线索 `routing_trace`                     | 上游夹了读不出来的帧，或者是上游给了一帧可解释数据都没有；2026-12-06 已改为跳过坏帧并在零可读帧时失败，见[复盘](investigations/2026-12-06-responses-stream-malformed-frame.html) |
| 本地 qwen4 新会话首条 `/v1/messages` 的 `cache_read=0`    | vLLM 是否已自行剥离计费头；同一实例上的 `/v1/responses` 流量与 KV 用量                             | 不是 `x-anthropic-billing-header` 导致；混合 GDN 的共享 Mamba checkpoint 会被其它流量的 LRU 淘汰，见[上游对齐记录](upstream-alignment.md)                                           |
| 容器 unhealthy、部署命令超时                             | `docker inspect` 的 OOM、重启、健康状态；容器日志；`pg_stat_activity`                             | 迁移仍在跑（继续等）、健康检查窗口不足、数据库未就绪                                                                                                                             |
| 启动即失败、日志出现 `57P03`/`ECONNREFUSED`              | 数据库是否与本服务同时冷启动                                                                      | 启动预算内会自动重试；认证失败、库不存在属于配置错误，不重试                                                                                                                     |
| 磁盘或数据库持续变大                                     | 表与索引体积、TOAST 占比、块表增长                                                                | 历史行过多、重复正文、未回收的在途行；治理顺序是先块化后回收，不要直接删块                                                                                                       |
| 部署卡在构建阶段                                         | 构建进程 CPU、构建目录是否有文件写入、依赖下载阶段的网络活动                                      | npm 源或网络不可达导致卡在依赖安装；判定与「只停构建阶段」的安全条件见 reference                                                                                                 |

## 运维与事故历史

| 日期       | 事件                                                                                                  | 结论与后续                                                                                                                                                               | 细节来源                                                                                       |
| ---------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| 2026-07-27 | 确立单点部署与标准入口                                                                                | 一次性全量替换容器、接受停机；后续所有发布沿用                                                                                                                           | 语料 2026-07-27T03:51、03:53                                                                   |
| 2026-07-27 | 生产诊断经验沉淀为 `$deploy-litellm-ts`                                                               | 拓扑与恢复方法只在该 Skill 维护，避免根指令与文档漂移                                                                                                                    | 语料 2026-07-27T13:57、`.agents/skills/deploy-litellm-ts/`                                     |
| 2026-10-12 | 上游对齐批发布，首轮核验暴露两项问题后补修复重发                                                      | 上线核验必须覆盖真实 Provider 调用，不能只看脚本结束                                                                                                                     | [上游对齐记录](upstream-alignment.md#生产发布与核验2026-10-12)                                 |
| 2026-11-08 | Vue Dashboard 发布；清理迁移 `0011` 与发布同轮完成                                                    | `0000` 基线字节未变，回滚代码不需要回滚结构                                                                                                                              | [清理记录](cleanup-candidates.md)                                                              |
| 2026-11-09 | SpendLog 内容寻址块表上线                                                                             | 生产库 364 GB 中 99.4% 为重复 TOAST；块只增不删                                                                                                                          | [上游对齐记录](upstream-alignment.md#2026-11-09-spendlog-内容寻址去重)                         |
| 2026-11-10 | 首次部署撞上主机 NVMe 故障（根分区被重挂只读）                                                        | 旧容器未切换、服务随主机恢复；次日重新部署成功并核对 `dmesg`/SMART                                                                                                       | [上游对齐记录](upstream-alignment.md#2026-11-10-在途行正文内容寻址与记账事务锁顺序)            |
| 2026-11-11 | `VACUUM FULL LiteLLM_ActiveRequests` 回收历史膨胀                                                     | 209 MB → 3.3 MB，在途注册与删除无感知                                                                                                                                    | 同上                                                                                           |
| 2026-11-13 | 手机端排版两次发布后，日志列表按用户要求回退为桌面表格                                                | 该页在手机上靠横向滚动；这是有意接受的代价                                                                                                                               | [Vue 迁移记录](frontend-vue-migration.md#手机端排版专项2026-11-13)                             |
| 2026-11-19 | 改名残留全面清零：虚拟密钥白名单锁旧名、死存储拼写、旧名请求断点；改名级联固化为系统能力              | 引用面审计 17 处（哨兵除外 2 处真残留）已修；`/model/update` 改名自动级联，`POST /model/rename` 补齐，`/model/delete` 与 `/config/update` 设守卫                         | [上游对齐记录](upstream-alignment.md#2026-11-19-模型改名残留清零与引用级联)                    |
| 2026-11-19 | `commandcode/deepseek-v4.1-flash` 全账号冷却时无 fallback 且报 500：配置链用了旧死名 + 桥错误身份被吞 | 用户授权后修 6 处死名引用并部署错误识别修复；线上真实流量已按链降级成功                                                                                                  | [上游对齐记录](upstream-alignment.md#2026-11-19-v1messages-订阅桥错误身份与-fallback-配置漂移) |
| 2026-11-18 | 上游价计费空窗：`glm-5.3` 380 条成功请求按 $0 记账（目录价异步预热前）                                | 用户授权后补记 $19.94 并改图表选择规则；新部署的预热空窗仍存在，短时可能临时按 0 计费                                                                                    | [上游对齐记录](upstream-alignment.md#2026-11-18-上游价计费空窗与历史补记)                      |
| 2026-11-14 | 历史回填误将已编码行当新请求，执行者估计约 11.6 万行丢失正文引用；随后用户选择清空请求日志及块        | 清理是事故后的单独决定。新日志恢复写入不证明旧内容迁移成功；后续回填按上文还原比对                                                                                       | Harness `session-ee92cb22-e7c8-4c9c-a7d6-a6a70eca278d` 第 17 轮                                |
| 2026-11-30 | `response.tools` 引用化上线并回填 22.9 万行历史日志                                                   | 响应列 9.1 GB → 1.4 GB（省 84.5%），复用请求侧块只新增 2 个                                                                                                              | `src/spend/SpendLogBlocks.ts`                                                                  |
| 2026-12-06 | 流式 `/v1/responses` 因单帧不可读而整条 503（请求 `c07e7787`），40 天内累计 20 条                     | 坏帧改为跳过并计数，一帧都读不出来才失败，上游显式报错仍然失败；能力分支响应模型固定为请求模型名；已发布并核验                                                           | [复盘](investigations/2026-12-06-responses-stream-malformed-frame.html)                        |
| 2026-12-07 | 员工私聊正文变成 `x`/`placeholder`/`占位`：10 天内 119 条，全部落在 `commandcode` 的 `message_send`   | 上游模型在长上下文里把正文留在 thinking、工具参数只放占位符；网关不改写也无法在流式后重试，改路由会在限流时压垮可用性。修复落在 cc-server 的整段占位符拒投，已发布并核验 | [复盘](investigations/2026-12-07-message-send-placeholder-body.html)                           |
| 2026-12-20 | 15:02 发布遗漏已上线的未提交功能，模型速度页从五档按钮退回默认七天的下拉框 | 12 月 21 日两次发布沿用了旧版。标准发布固定使用本机完整工作树，核对门禁、同步与上线指纹并检查既有页面 | [完整工作树与同步校验](../.agents/skills/deploy-litellm-ts/references/troubleshooting.md#完整工作树与同步校验) |

同一类故障算一条记录，不按工单累加。新事故先补这一节的一句话与链接，详细过程写进对应专题或发布记录。

## 待确认

- 生产配置 `config.yaml` 的实际存放与版本管理方式（是否纳入主机侧 Git）没有在仓库内表达，需要运维确认后补入口。
- 备份策略：块表、订阅账号表与数据库的备份频率和保留期未在语料或文档中出现，属于已知缺口；订阅账号正文必须在数据库备份里，auth 目录只是部署时刻的冷副本。
- 是否接入真正的 Prometheus 抓取器：目前只有人工与临时抓取。
- `$deploy-litellm-ts` reference 里「Next.js 外部字体死锁」一节属于 React/Next 时期的前端构建；当前 Dashboard 用 Vite 构建，仓库内没有 `next/font/google` 引用。该分支是否还适用需要运维在下次维护 Skill 时确认。

## 这份文档不写什么

- 产品定位、用户诉求、能力边界 → [产品文档](product.md)。
- 代码分层、改动落点、门禁命令 → [开发文档](development.md)。
- 指标语义、阶段划分与排查顺序的推导 → [观测性专题](observability.md)。
- 部署与诊断的完整命令、拓扑值、阈值 → `$deploy-litellm-ts` 及其 reference，本文只引用入口。

## 会话分支归属修正

迁移 `0031` 为既有流水建立会话汇总和前缀索引。计数由事务内触发器维护，初始化时会取得流水表写锁。分支归并规则与读取范围见[时间线专题](session-timeline.md#消息序列分支血缘)。

`scripts/repair-session-branches.cjs` 专用于 2026-12-24 首次上线后尚未升级的分支和重启或租约回收遗漏的记录。用包含相应构建产物的运行容器从标准输入执行脚本，工作目录为应用根。默认只读预演，输出候选数、缺失输入数、预计分支数及输入指纹。只有明确获准修改生产数据时，才可以把同一脚本交给 `node - --apply <预演指纹>`。脚本重新核对输入版本，遇到无法还原的快照、并发改动、费用不符或分支关系异常会停止。部署和数据修正分开执行，后者只改归属和相应派生数据。

旧分支与旧数组保留用于回滚，新归并不再搜索它们。回滚映射存放在 `LiteLLM_SessionBranchRepairs`。回滚前先核对请求仍指向记录的 `new_branch_id`，按需核对后续关联与时间范围。获取生产数据恢复授权后，在事务里仅将匹配行恢复为 `old_branch_id`（允许为空），复核可见条数、费用及新写请求的归属。不得整批删除分支或改写消息。镜像回退不会自行恢复数据映射。

迁移 `0032` 仅为失败与中断候选建立有效状态和时间的联合索引。历史客户端断开仍归为中断。调整判定时同步检查 `spendLogStatusSql` 与索引表达式，构建后运行 `scripts/test-spend-effective-status.cjs` 对照真实筛选结果和执行计划。

### 会话连续性与回滚

迁移 0033 后，消息快照和逻辑分支具有独立身份。原始前缀归属可继续复盘，核对逻辑会话时以同一可见范围内的流水、分支接口及时间线为准。除了计数和分叉深度，还应检查父子时间顺序、裁剪前后工具标识、摘要结果与续接检查点、辅助任务是否独立建根。真实编辑、不同归属范围或证据不足时保留分支。

排查漏归属时同时按下游路径和计费类型分组，先核对客户端显式会话键，再看有效输入和分支。Codex 原生 WebSocket、压缩、Gemini 与 Chat 可能共享计费类型。独立压缩应出现在辅助请求里，普通生成附带压缩仍显示回答。上游未报告用量的 Gemini 和独立压缩请求会标记 `missing_usage`，不能据此认定上游免费。没有会话声明或禁止保存正文的请求不按时间邻近回填。协议适配复用现有表，无需迁移。

历史修正使用 `scripts/reconcile-session-continuity.cjs`。Messages 先使用 `--anthropic` 检查新分支，再用 `--anthropic-tails` 独立检查原分支内部的摘要和尾随系统消息。两个模式分别预演、检查指纹和复查。执行时保留对应参数并在后面追加 `--apply <指纹>`。校验必须使用部署环境相同的脱敏配置。摘要重试分别保留各自的结果，无法证明源分支时只标记摘要，不按时间相邻猜归属。回滚按本次映射恢复分支、请求分类、快照标识、摘要标识和原重定向，先排查后续追加及新的依赖关系。回滚物理分支重定向时按 `coalesce(old_snapshot, old_branch_id)` 定位。已登记的记录仅补分类时沿用首次映射。迁移 0034 仅给修复登记表添加可空的 `prior_links`。若已修正过的分支还要因可验证的自动重试而重新归属，保留最初映射，并在更新目标前追加原分支、分类、快照、检查点与重定向。回退最近一步时从最后一项恢复，复核新写请求与归属投影。

默认只读检查分支首次上线以来的快照切换点，输出修正范围和指纹。仅在得到历史写入授权后，使用相同脚本和 `--apply <指纹>`。每组单独加锁和提交，范围或行数变化、费用与计数不符时中止该组。已提交组保留独立映射，重新预演后只处理剩余组。保留 `LiteLLM_SessionBranchRepairs` 的第一轮映射与 `LiteLLM_SessionContinuityRepairs` 的第二轮映射，不得覆盖原始消息、响应或费用。

恢复历史归属须另获授权。先按相反顺序检查第二轮映射、物理分支指向和修正后新增流水，在同一会话事务中恢复相应的旧归属、分类、检查点和快照指向。未核实新增引用前不可批量撤销重定向。镜像回滚不等于数据回滚。
