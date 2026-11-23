# Session 时间线协议

Session 模拟面板不是把 `LiteLLM_SpendLogs` 原样铺开，而是由服务端重建成「一轮对话 + 旁路事件」的只读视图。内部能力调用（web、vision、image_generation）本来就是独立记账的 Spend Log 行；协议负责说明它们属于哪一次用户请求、哪一个工具结果，前端只按字段渲染，不再自己猜归属。

## 入口

| 入口                                     | 用途                                                                    |
| ---------------------------------------- | ----------------------------------------------------------------------- |
| `GET /spend/logs/session/timeline`       | 快照与前后分页，返回 `data`、`summary`、`window`                        |
| `WS /spend/logs/session/timeline/stream` | 首帧同快照，之后推 `update` 增量                                        |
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
| `role`                 | `system/user/assistant/tool/request/error`                          |
| `parts`                | 结构化内容块，`tool_call`/`tool_result`/图片等                      |
| `call`                 | 工具结果事件上匹配到的 `tool_call` 块，带 `id`、`name`、`data` 参数 |
| `internal_calls`       | 归属于该工具结果的内置能力调用明细                                  |
| `internal_call_detail` | 独立内部调用事件的明细；没有匹配工具结果时使用                      |

工具结果卡片因此可以直接显示「工具名 + 参数 + 返回值」。`call.data` 是解析后的参数对象，和 `tool_result` 的 `text`/`data`/`parts` 同属一次工具调用；不需要前端再从相邻消息里找配对。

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

## system 提示词

`system` 事件来自请求正文里实际记录的 system/instructions，并且只在它第一次出现时生成一条。若会话开头没有 system，通常是这段日志本身没有保存 system（例如客户端压缩了历史或上游只记录增量输入），时间线不会凭模型或客户端猜测补一条；后续请求里真正出现新的 system 时，它仍会按时间顺序出现。

## 增量与汇总

`SessionTimelineUpdate` 的 `upsert`、`removed`、`order` 都以事件 id 为单位；内部调用被聚合时，前端应删除独立事件并替换工具结果事件。`summary.request_count` 仍统计窗口内全部 Spend Log 行（含内部调用），`event_count` 是实际返回的可见事件数，因此聚合前后 `event_count` 会减少。

## 验证

```bash
npx jest src/spend/sessionTimeline.test.ts src/spend/sessionTimelineLive.test.ts --runInBand
npm run typecheck
```

前端对应字段在 `SessionTimelineApi.ts` 的 Zod schema 与 `SessionTimelineModels.ts` 中定义；改协议时两边同步，不能只在组件里做分组。

## 富文本输出

模型回复、工具结果和内部调用输出可能是 Markdown 或 HTML。前端用 `detectRichTextFormat` 判断格式：Markdown 交给 `MarkdownContent`，HTML 先经 DOMPurify 按标签/属性白名单清洗再渲染；两者都提供「渲染 / 原文」切换，原文视图保留完整文本，便于复制和排查。

HTML 清洗会去掉脚本、表单、iframe、内联样式、class/id 和事件属性，只保留常见文档结构、表格、链接与图片；外链统一新窗口打开。渲染 HTML 时不能绕过 `sanitizeRichHtml` 直接 `v-html`。
