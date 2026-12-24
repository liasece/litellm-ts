# Session 时间线协议

Session 模拟面板不是把 `LiteLLM_SpendLogs` 原样铺开，而是由服务端重建成「一轮对话 + 旁路事件」的只读视图。内部能力调用（web、vision、image_generation）本来就是独立记账的 Spend Log 行；协议负责说明它们属于哪一次用户请求、哪一个工具结果，前端只按字段渲染，不再自己猜归属。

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

上面的 Tab 只按 system 提示词区分上下文。同一上下文内部还可能发生客户端改写历史、重试或平行编辑，两条请求的 system 完全相同，只有 `messages` 序列不同，Tab 无法区分。这类差异由结算时归并出的**消息序列分支**表达，它与 Git 的 blob/commit/branch 同构：

1. 消息按内容寻址（`LiteLLM_SpendLogBlocks`），块 ID 只认内容、不认顺序，顺序由有序块 ID 数组承载。
2. 一次请求的序列与该会话现有分支的 `head_prefix` 逐位比较。`head` 是序列前缀就推进该分支；有公共前缀但不在延长线上，就以该前缀为分叉点新建子分支；零共享则新建根分支。
3. 归并与 SpendLogs 行插入在同一事务内，同会话用事务级 advisory lock 串行化；回滚不会留下已推进却没有对应流水的分支。
4. 分支 ID 由我们生成（`b_<uuid>`），写入 `LiteLLM_SpendLogs.branch_id`。历史行保持 `NULL`，不回溯回填。

事件上的两个字段口径不同，不能混用：`branch_id` 是上面的展示 Tab（system 首行推导），`lineage_branch_id` 是这里的消息序列分支（`SpendLogs.branch_id`）。

血缘身份不能直接用存储层块 ID。客户端对同一条消息可能给出等价但不同的序列化：`content` 有时是字符串、有时是单元素 text 块数组，块上还可能带请求级 `cache_control`。按字节比较会让线性追加的对话每一轮都判成分叉，因此分支比较使用归一化后的身份（去掉 `cache_control`、把字符串内容统一成 text 块数组）。存储层块 ID 不变，它服务去重与寻址。

`GET /spend/logs/session/branches` 以 SpendLogs 的可见性为锚点，只返回调用方可见的分支，`request_count` 是可见行计数而不是全局计数；前缀数组只返回深度（`base_depth` / `head_depth`），不下发完整块 ID 列表。

## 内部调用的归属

服务端在 `build()` 最后做一次关联，而不是在写入时决定：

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
