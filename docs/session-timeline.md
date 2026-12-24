# Session 时间线协议

Session 模拟面板不是把 `LiteLLM_SpendLogs` 原样铺开，而是由服务端重建成「一轮对话 + 旁路事件」的只读视图。内部能力调用（web、vision、image_generation）本来就是独立记账的 Spend Log 行；协议负责说明它们属于哪一次用户请求、哪一个工具结果，前端只按字段渲染，不再自己猜归属。

## 可观测性中的会话列表

`/ui/sessions` 沿用日志可见范围。一个规范会话键显示一行，分支、摘要和内部调用仍在会话内。列表的时间筛选针对最近活动，统计覆盖整段可见历史。请求数包含在途请求，费用、用量、分支和压缩只统计已结算记录。活动时间取最后的结算时间或进行中请求的开始时间。没有可用首问时显示会话标识。

- `GET /spend/logs/sessions` 按最近活动和会话键倒序游标翻页。进行中与已结算在同一快照合并。每种权限范围独立汇总，标题只在定页后按原始权限回查。页面复用日志变更通知，接收后合并刷新。历史补齐期间返回 `indexing`，仍可查询已完成部分。
- `GET /spend/logs/session/detail` 返回可见分支、最多 160 个用量区间、健康证据和可翻页的请求。选分支只裁剪请求页。用量图按相邻请求等量分桶，显示上下文峰值与分桶用量。对话标签复用时间线，正文不进入汇总表。
- 历史数据以已保存的会话键为准。分支功能上线前缺少分支的记录标记为历史，客户端无法判定时展示协议。旧记录不补造分支，也不据此报告漏归属。
- 健康标记用于复核。深前缀分叉、同分支身份变化或深度骤降、有可用输入和显式会话却缺失分支、压缩后有新请求却无匹配延续、重复请求或缓存骤降都可产生线索。详情显示各类次数和最近证据。页面没有自动改挂或改账操作。

## 入口

| 入口                                     | 用途                                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `GET /spend/logs/session/timeline`       | 快照与前后分页，返回 `data`、`summary`、`window`                        |
| `WS /spend/logs/session/timeline/stream` | 首帧同快照，之后推 `update` 增量                                        |
| `GET /spend/logs/session/branches`       | 按消息序列归并出的分支树（`session_key` + `branches`）                  |
| `GET /spend/cost/session`                | 公司 Key 的账单请求行；内部调用行带分类字段，便于消费方按父请求归集费用 |

时间线读取范围仍由 `session_group_type + session_group_id` 与可见性条件决定；协议不新增权限旁路。

`window` 描述当前页的翻页位置，`direction` 只决定从会话哪一端开始读：

- 缺省（或 `direction=backward`）读最近一页，`before` 继续向更早翻页；这一页是「实时头部」，会带 `active_requests`。
- `direction=forward` 从会话开头读最早一页，`after` 继续向更新翻页；这两类历史页不读、也不返回 `active_requests`。在途请求属于尚未加载的尾部，提前展开一条长请求的累计历史会让历史页的响应体积和首屏时间成倍增加。

## 事件与工具结果

事件是 `SessionTimelineItem`：

| 字段                   | 说明                                                                |
| ---------------------- | ------------------------------------------------------------------- |
| `id`                   | 稳定事件 id；增量更新按它 upsert/remove                             |
| `branch_id`            | 事件所属的上下文分支；旧响应没有该字段时按单分支处理                |
| `role`                 | `system/user/assistant/tool/request/error`                          |
| `parts`                | 结构化内容块，`tool_call`/`tool_result`/图片等                      |
| `call`                 | 工具结果事件上匹配到的 `tool_call` 块，带 `id`、`name`、`data` 参数 |
| `internal_calls`       | 归属于该工具结果的内置能力调用明细                                  |
| `internal_call_detail` | 独立内部调用事件的明细；没有匹配工具结果时使用                      |

工具结果卡片因此可以直接显示「工具名 + 参数 + 返回值」。`call.data` 是解析后的参数对象，和 `tool_result` 的 `text`/`data`/`parts` 同属一次工具调用；不需要前端再从相邻消息里找配对。

## 分支与 Tab

同一个 `session_group_key` 可能被多个逻辑上下文复用：主对话、下一条用户消息建议、旁路研究请求都会写入同一组。它们的请求快照彼此不可归并，按全局时间铺开会让不同上下文的消息互相穿插。服务端在装配时先分分支，再分别去重和排序：

1. 分支身份取请求 `messages` 中首个 system/developer 提示词的第一行，而不是整段提示词。同一 agent 升级提示词（模型名、工具清单变化）仍归入同一分支；不同用途的 system 首行不同，会被分开。
2. 首个 system 块在压缩 payload 之前由 SQL 投影为 `request_branch_system_key` / `request_branch_system_prompt`。不能从窗口里的压缩消息重新解析——长会话的 system 通常在选中尾部之外，否则所有行都会退化成默认分支。
3. 每个分支使用独立的 `SessionTimelineBuilder`，互不共享请求内序号和去重状态；内部能力调用归到父请求所在分支。
4. `SessionTimelineBranchBuilder` 按分支最大请求消息数降序合并，第一个是默认 Tab；`data` 按分支顺序拼接，事件带 `branch_id`。
5. 前端 `SessionTimelineStore` 默认只显示 `branches[0]`，切换 Tab 只过滤已加载事件，不重新请求；分页和实时增量仍按原协议合并。新分支在后续页面才出现时，Tab 会在该页响应中追加。

`branches` 字段：

| 字段            | 说明                                          |
| --------------- | --------------------------------------------- |
| `id`            | 稳定的分支 id，由 system 首行摘要生成         |
| `label`         | Tab 标签，取 system 首行                      |
| `preview`       | 更长的 system 提示词前缀，用于悬停/诊断       |
| `request_count` | 当前响应内该分支的请求数                      |
| `message_count` | 该分支内最大的请求消息数，用于排序与 Tab 计数 |
| `event_count`   | 该分支在本次响应内渲染的事件数                |

分支只改变展示组织，不改变 `summary` 的会话总量；窗口、游标和 `active_requests` 仍描述整个 session 分组。

## 消息序列分支（血缘）

客户端声明的会话键负责分组，网关生成的分支标识负责区分内部对话。旧的展示 Tab 仍按首条 system 提示词分组。事件里的 `branch_id` 表示 Tab，`lineage_branch_id` 对应流水中的 `branch_id`。

- `LiteLLM_Sessions` 是所有已结算流水的会话总数投影，包含更早的无分支记录。全局管理员可直接使用。指定团队或权限受限的请求始终从可见流水统计。
- `LiteLLM_SessionBranches` 维护各内部对话的父节点、分叉深度、当前深度和已结算请求数。列表保留 `session_total_count`，另给出 `branch_total_count`。分支摘要的首末请求、时间和数量取自当前可见行。不可见的父节点不下发。
- `LiteLLM_SessionPrefixes` 记录每个有序前缀的首次归属。消息块身份只由单条消息的内容决定，额外的路径标识才包含顺序。起点包含会话键、组织、团队、密钥归属、用户与最终用户。协议层的缓存标注和等价文本表示经归一化处理，工具参数保持原义，存储用的块标识不变。

### 识别下游对话

`sessionProtocol.ts` 依据下游路由与日志类型提取消息。计费类型由多个入口共用，不能单独决定消息格式。

| 入口                                            | 归并依据                                                                                                                                                      |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Chat、Cursor、Anthropic Messages                | 原始消息、独立系统指令。Cursor 走 Responses 时按实际协议处理                                                                                                  |
| Responses HTTP、Codex 原生 WebSocket            | `input` 与 `instructions`。兼容字符串、整包旧日志、只有请求体的回收行。WebSocket 续接时核对调用方和会话，展开上一轮输入与可重放输出，独立新轮不继承前一轮线程 |
| Responses compact                               | 按压缩前的完整输入确定分支。用输出里最后一个带载荷的 `compaction` 项匹配后续输入，支持结算乱序。普通加密推理不作为压缩证据                                    |
| Gemini generateContent 与 streamGenerateContent | 统一单个与数组形式的 `contents`、缺省 user 角色，保留 parts、系统指令与缓存上下文                                                                             |

只有明确声明会话并保存了有效消息的请求才参与消息归并。向量、计数、媒体、搜索和文本补全等请求不按同名输入字段推断对话。关闭正文存储时，重启和租约回收也遵循保留策略。

### 分开保存消息快照和逻辑分支

`snapshot_branch_id` 对应实际的输入序列，`branch_id` 对应用户持续进行的工作。上下文维护可以更换快照，同一逻辑分支下仍可查到每次输入、输出和独立费用。首个快照建立后，如果新的序列改写历史，只有明确的续接证据才会复用已有逻辑分支。

- DSH 裁剪工具结果时，逐个核对变化位置的调用标识、保留首尾和非文本字段。任何其他早期变化仍按真实分叉处理。用户消息中引用裁剪标记不算证据。
- DSH 摘要和建议优先匹配维护指令之前的输入前缀。缺少精确前缀时按同一归属范围内较早的主请求定位。检查点内容必须与摘要响应的最终可见正文匹配，推理内容不参与。Codex 显式压缩项以相同载荷匹配。只有通用 system 开头不能证明压缩续接。
- Anthropic Messages 的维护指令可能单独出现，也可能追加在工具结果或文本之后。归并只还原指令前的输入，保留尾部独立系统消息参与前缀校验，原始请求保持不变。续接首条 user 必须带客户端完整包装，摘要与成功响应的可见正文一致。截断、失败、重启中断都不提供续接证据。先收到续接、后结算摘要时也会补连。
- Messages 出现新的快照路径时才核对前一轮。脱敏变化要求逐处验证占位符，并核对后续工具调用和结果或上轮回答。在摘要或追加输入时，如果仅省略或恢复工具调用前的旧思考块，仍需核对其后的全部调用、参数与多组工具往返。系统指令变化须属于同一模板，保留历史并完整复述上轮回答及跟进用户输入。客户端明确使用恢复占位时，另按下一条规则处理。通过校验后沿用原逻辑分支，原系统指令与快照仍可独立复盘。任意工具参数、用户编辑都不能被忽略。
- 客户端恢复占位只在完整继承输入、三段系统指令仅末段更新、额外一条精确的占位消息及一条用户输入时参与判断。还须确认上次是只调用工具且已有多组完整工具往返，或首问明确因客户端断开而中断且重提任务重复多段原文。单凭占位文字、短问候、一次普通失败或同名会话不能续接。验证后按 `resume` 保存，时间线把占位显示为客户端上下文，模型原始回复仍保留。
- 当 Messages 重试在末项工具结果后补充维护指令时，前缀、工具调用标识与原结果必须一致。只有经核实的服务重启中断或仅返回思考块且正常结束的上一轮，才可匹配相应的客户端恢复指令。普通用户补充仍视为不同输入。
- 网关内置能力按可信审计标记和父请求标识关联。父子结算顺序都支持，归属不符或父级缺失时不独立建根。增量 Responses 无可验证完整上下文时按前置响应标识隔离。
- 旧的物理前缀保留原始归属供复盘。历史修正按请求时间而非回填时间建立逻辑对应。可见树只在父分支可见且不晚于子分支时才输出父子关系。

常规写入先在事务外准备路径，流水主键确认新增后才在同一事务内归并。已知前缀直接归原快照，较短快照不缩短末端。进程缓存仅保存有界的可信块标识与前缀摘要。热追加只发送锚点和新增部分，数据库按会话锁验证锚点，缓存未命中、并发推进或事务回滚导致不匹配时，回退到完整向量的二分查找。校验通过后仅写新前缀。

在途补写按内容块共享同时进行的判存与自动提交。写入成功后才发布引用，失败回退到内联正文。注册、结算和中断回收各自持有事务，不等待或复用其他事务中尚未提交的块。客户端恢复轮从当前快照读取末两项，避免上游独立系统消息影响上一轮的位置计数。

服务重启和租约过期先提交中断流水，再按保留下来的请求快照补归属。没有可用输入或会话键时不推测分支。时间线 HTTP 与 WebSocket 通过 `lineage_branch_id` 在服务器上限定分页、统计与增量。选定分支只显示已结算请求。摘要、建议与独立的上下文压缩请求进入「辅助请求」，按请求查看用量和原始详情，不参与主对话的消息位置计算。压缩后重置历史位置，读取检查点与有限的尾部。剪裁后只追加新增位置。

分页游标只按窗口本身的请求推进，补入的窗口外内部审计事件不占用分页位置。跨页展示优先采用同一逻辑分支已有的标签，避免系统词更新造成额外 Tab。

实现入口为 `sessionBranch.ts`、`sessionContinuity.ts`、`anthropicContinuity.ts`、`anthropicSnapshot.ts`、`SessionBranchRepository.ts`、`SessionInternalCallRepository.ts`、迁移 0031 与 0033 及 `SessionTimelineStore.ts`。独立 PostgreSQL 验证入口为 `scripts/test-session-{prefixes,continuity,internal-calls,reconciliation,recovery,anthropic}.cjs`，历史修正见[运维文档](operations.md#会话分支归属修正)。

## 内部调用的归属

内部调用在结算时继承已核实的父分支。时间线在 `build()` 最后把审计事件放回对应工具块：

1. 内部调用来自 `metadata.internal_call_type = "builtin_capability"` 的审计行。
2. 优先用 `parent_request_id + tool_call_id` 匹配同一父请求里的私有 `tool_result` 块。
3. 父请求已不在当前窗口时，退回用 `tool_call_id` 全局匹配（工具调用 id 在一次会话内唯一）。
4. 匹配成功：内部调用进入工具结果的 `internal_calls`，原独立事件从 `data` 移除；工具结果事件通过 `upsert` 更新，独立事件 id 进入 `removed`。
5. 匹配不到：保留独立事件，`internal_call: true`，并带 `internal_call_detail`；用户仍能展开参数、输出与费用。

这样审计行先落库、父请求后落库，或父请求分页在另一页时，结果都不会重复展示。窗口快照会按父请求 id 把落在时间片外的审计行一起取回；前端合并分页时也会把已嵌套的独立事件隐藏，作为边界兜底。

### `SessionTimelineInternalCall`

| 字段                                      | 说明                                                          |
| ----------------------------------------- | ------------------------------------------------------------- |
| `id` / `request_id`                       | 审计事件 id 与该次内部调用的 Spend Log 请求 id                |
| `capability`                              | `web` / `vision` / `image_generation`                         |
| `stage`                                   | `handler`（能力执行器）或 `continuation`（主模型续写）        |
| `call_type`                               | `acompletion` / `amessages` / `aimage_generation` / `asearch` |
| `model` / `executor` / `credential`       | 执行模型、执行链标识与命名 Credential（不含密钥）             |
| `status` / `error`                        | 结算状态；失败时带错误摘要                                    |
| `start_time` / `end_time` / `duration_ms` | 本次尝试的时间与耗时                                          |
| `spend` / `total_tokens`                  | 该审计行自己的费用与 token                                    |
| `tool_call_ids`                           | 触发它的私有工具调用 id；continuation 可能逗号连接多个        |
| `arguments`                               | 审计时保存的可展示参数副本（递归限长）                        |
| `thinking`                                | 该次调用自己的 reasoning；`thinking_truncated` 表示截断       |
| `output`                                  | 从上游响应提取的文本；`output_truncated` 表示截断             |

参数与输出只用于展示：审计 metadata 在写入时递归限制字符串长度、键数量与深度；图片 base64、密钥等敏感内容不进入该字段。

### 续写思考的归属

上游把一次工具循环的多次 continuation 合并进主请求的最终响应时，`response` 事件可能同时带有前面几轮模型调用的 thinking。服务端以审计行自己的 `response` 为准，把 thinking 放进对应 `SessionTimelineInternalCall.thinking`；再从下游消息里移除已经归属内部调用的段落，以及最终响应中与更早 assistant 轮次重复的段落。

因此最终 `response` 只保留本轮真正的回复文本，工具循环里的续写思考在对应内部调用卡片里展开查看；已经在历史 assistant 轮次出现过的思考不会在末尾重复一遍。

### 累计快照里的 reasoning-only 条目

Codex/DSH 的累计请求历史会把上一轮的 reasoning item 原样放进下一次请求。它已经由上一轮 `response` 的 thinking 部分展示过；如果再次渲染，会出现在下一次请求的开始时间，和上一轮回答的结束时间错位，造成「先看到下一轮提问、再看到上一轮回答」的乱序。服务端会按 thinking 文本匹配已出现的条目：匹配到就只推进 occurrence，不生成新事件；当前请求自己的首次 reasoning 仍然保留。

## system 提示词

`system` 事件来自请求正文里实际记录的 system/instructions，并且只在它第一次出现时生成一条。长会话的请求快照会压缩到最近 40 条消息，system 通常在选中窗口之外；最早优先的第一页会额外选入首条消息（仅当它是 system），否则“从头回放”的页面反而看不到真正开头的提示词。

若会话开头没有 system，通常是这段日志本身没有保存 system（例如客户端压缩了历史或上游只记录增量输入），时间线不会凭模型或客户端猜测补一条；后续请求里真正出现新的 system 时，它仍会按时间顺序出现。

进行中的请求在 `ActiveRequests` 里保存的是从会话开头开始的完整请求，因此它的 system 不是本轮增量；实时叠加层不生成 system 事件，也不把该提示词记入已见集合。等请求结算、由真正包含它的落库行装配时，system 才在正确位置出现一次。否则在最新优先窗口里没有更早的 system 可去重，每次刷新都会在时间线顶部刷出一条相同的系统消息。

## 前端展示与滚动

思考块（`thinking` / `redacted_thinking`）在 Session 时间线默认折叠，只保留一行标签和内容预览；点击标题展开 Markdown，再次点击收起。预览超出可用宽度时用单行省略号截断。折叠由时间线传入 `collapsibleThinking` 开启，普通日志详情的 `PrettyMessageParts` 仍按原样展开。

消息正文、工具返回原文、内部调用正文与日志详情的 JSON / Metadata / Diff 都按内容定高，不设竖向滚动：详情抽屉与时间线只有外层一个竖向滚动层，读者不会先在卡片里滚一段、再在页面里滚一段，长正文也不会被截成两段上下文拼接。横向滚动是例外，代码块仍可左右滚动，因为折行会把代码读乱。

这些容器也不能使用 `overscroll-behavior: contain`：内容没有超出、没有滚动条时，Chromium 仍会把滚轮事件截获在容器内，鼠标停在消息上就无法滚动抽屉。保留默认的链式滚动。

工具结果、内部调用和懒加载摘要使用三行预览。只要预览还有被行数上限裁掉的文本，就必须显示省略号；`-webkit-line-clamp` 在按钮内或中文换行时可能只裁切不画省略号，因此用 `scrollHeight > clientHeight` 检测并补一个可见标记，不能因为最后一行较短或发生换行就省略提示。

### 大图按需加载

时间线不把大图 base64 塞进首屏响应。图片部分超过 256 KiB 时，服务端只下发
`data.imageRef`（短时签名凭证）与 `data.mimeType`，前端按当前 API base 拼成
`/spend/logs/session/image/:token`，交给 `<img>` 直接加载；工具结果折叠时先显示缩略图，
展开后仍保留完整图片与工具原文。

按需入口挂在 publicRouter 上，因为 `<img>` 无法附加 Bearer 头。授权由签名凭证承担：
凭证只在时间线响应通过 spend 可见性检查后签发，有效期 2 小时，且只能读取签发时的
`request_id` 与图片摘要；篡改或过期返回 404。当前服务是单实例，密钥只存在进程内，
重启后旧引用失效并由页面重新拉取时间线；改成多实例时需要共享密钥。

`data.truncated` 只表示日志入库时图片数据真的被截断，UI 仍显示“日志入库时被截断”；
时间线为了传输预算省略图片时使用 `imageRef`，不能再复用这句提示。

## 增量与汇总

`SessionTimelineUpdate` 的 `upsert`、`removed`、`order` 都以事件 id 为单位；内部调用被聚合时，前端应删除独立事件并替换工具结果事件。`summary.request_count` 仍统计窗口内全部 Spend Log 行（含内部调用），`event_count` 是实际返回的可见事件数，因此聚合前后 `event_count` 会减少。

## 验证

```bash
npm test -- src/spend/sessionTimeline.test.ts src/spend/sessionTimelineLive.test.ts src/spend/sessionTimelineImageAssets.test.ts
npm run typecheck
```

前端对应字段在 `SessionTimelineApi.ts` 的 Zod schema 与 `SessionTimelineModels.ts` 中定义；改协议时两边同步，不能只在组件里做分组。

## 富文本输出

模型回复、工具结果和内部调用输出可能是 Markdown 或 HTML。前端用 `detectRichTextFormat` 判断格式：Markdown 交给 `MarkdownContent`，HTML 先经 DOMPurify 按标签/属性白名单清洗再渲染；两者都提供「渲染 / 原文」切换，原文视图保留完整文本，便于复制和排查。

HTML 清洗会去掉脚本、表单、iframe、内联样式、class/id 和事件属性，只保留常见文档结构、表格、链接与图片；外链统一新窗口打开。渲染 HTML 时不能绕过 `sanitizeRichHtml` 直接 `v-html`。
