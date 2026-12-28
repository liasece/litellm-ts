# 服务观测性

这份文档说明本服务内置的观测能力：能回答什么问题、指标与日志在哪里、出问题按什么顺序看。
它是性能优化与线上排障的事实入口，不依赖任何外部监控组件。

## 为什么自带

线上的「接口慢」有三种完全不同的成因，混在一起看永远分不清：

1. **本地开销**：鉴权链、运行时配置、在途登记各自串行查库，某些请求在调用上游前就已经花了 1-2 秒；
2. **上游慢**：等响应头久，或者首个内容块久（生成阶段）；
3. **自身阻塞**：单事件循环被 JSON 序列化、同步日志、GC 暂停或记账事务尾巴占住。

观测按阶段切分。聚合指标只使用低基数标签。请求日志和慢请求明细通过轨迹 ID 关联。

## 采集开关

| 变量                            | 默认         | 作用                                            |
| ------------------------------- | ------------ | ----------------------------------------------- |
| `LITELLM_OBSERVABILITY_ENABLED` | 不设置即开启 | 设为 `false` 关闭全部采集与端点（端点返回 404） |

关闭后不做任何计时、不注册中间件，请求路径回到接入前的行为。

## 端点

三个端点都挂在认证之后：模型名、流量分布与耗时结构属于运营数据，不对外公开。
用 master key 或任一有效虚拟密钥访问，例如在容器内：

```bash
# Prometheus 文本（推荐给抓取器）
curl -s -H "x-litellm-api-key: $LITELLM_MASTER_KEY" http://127.0.0.1:4000/metrics

# 人读的 JSON 概览，window 为统计窗口秒数（默认 300，范围 15-3600）
curl -s -H "x-litellm-api-key: $LITELLM_MASTER_KEY" "http://127.0.0.1:4000/metrics/summary?window=300"

# 最近的慢请求与失败请求明细（最新在前）
curl -s -H "x-litellm-api-key: $LITELLM_MASTER_KEY" "http://127.0.0.1:4000/metrics/slow?limit=20"
```

`/metrics/summary` 的窗口统计来自内存里的两层环形分片（5 秒 × 60 片覆盖最近 5 分钟，60 秒 × 60 片覆盖最近 1 小时），
不查库，因此可以在事故现场高频调用；`window` ≤ 300 读细粒度层，> 300 读粗粒度层，两层同时写入但一次查询只读一层。
`/metrics/slow` 保留最近 40 条，概览的 `top_slow` 取其中最新 10 条，两者都按记录时间排列，不受聚合窗口过滤。
推理请求上游首块或流式首个内容帧超过 10 秒、总耗时超过 120 秒、其他请求超过 2 秒时记录慢请求。
未断开的 5xx 请求和单条数据库往返达到 800 毫秒的请求也进明细。仅因数据库耗时入选时不重复写慢请求告警。

## 请求时间轴

一次推理请求被切成 14 段。`/metrics/summary` 的 `llm` 段对应其中可测量的阶段：

| #     | 阶段                 | 指标                                                                       | 说明                                                                                                                              |
| ----- | -------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| 1     | 请求到达             | `litellm_http_request_duration_seconds`                                    | 观测中间件是整条链的第一个中间件                                                                                                  |
| 2     | 请求体就绪           | `body_parse_ms`（慢请求明细）、`litellm_body_received_ms`（日志 metadata） | 含客户端上传耗时；zstd 解压 + `JSON.parse` 都是同步 CPU                                                                           |
| 3     | 认证完成             | `auth_ms`（慢请求明细）                                                    | 鉴权通过即打点，失败请求不会记成成功                                                                                              |
| 4     | 运行时配置           | 同上                                                                       | 每请求 1 个只读事务                                                                                                               |
| 5     | 部署选定             | 同上                                                                       | 路由决策本身不查库                                                                                                                |
| 6     | 记账预留             | `reservation_ms`（慢请求明细）                                             | 费用估算 + 预算锁 + 在途登记事务                                                                                                  |
| 7-8   | 上游响应头           | `litellm_llm_upstream_headers_seconds`                                     | 按上游主机分组，能区分是哪个上游慢                                                                                                |
| 9 | 上游首块与首内容 | `litellm_llm_ttfb_seconds`、`litellm_llm_first_content_seconds` | 前者可能只是协议开始事件，后者由流式业务标记。传输首字节另看 `litellm_llm_first_byte_seconds`。 |
| 10    | 上游流结束           | 无                                                                         | 当前未单独打点                                                                                                                    |
| 11-12 | 响应结束             | `litellm_llm_stream_duration_seconds`                                      | 首字到响应结束                                                                                                                    |
| 13    | 记账提交             | `litellm_spend_write_seconds`                                              | 流式请求发生在响应之后                                                                                                            |
| 14    | handler 返回         | 无                                                                         | —                                                                                                                                 |

派生量：

- `pre_upstream = 上游请求发出时刻 - 请求到达`：本地开销总和，是「首字慢但不是上游慢」的直接证据；
- `first_content_ms` 从请求到达计到流式业务首次调用 `markFirstContentFrame`，与账单共用标记。未打点、非流式、仅心跳等请求不贡献样本。它反映网关侧的写出时刻，客户端网络时间另计。
- `proxy_overhead_ms` 从上游首块计到下游首次非前言写出。Messages 的首块可能只是协议开始事件，为支持失败回退，网关可能还在等待上游生成可提交的答案。这个间隔包含等待，不能直接当成处理器耗时。逐条对照同一轨迹，避免相减不同分布的分位数。
- `llm_pre_upstream_db_queries`：发出首个上游请求之前**完成**的语句条数，直接对应鉴权 + 运行时配置 + 在途登记的扇出规模。统计点在首个上游请求开始的那一刻取值，因此在上游请求之后才落库的语句（例如延后执行的进行中登记）不计入；整条请求的语句总数看慢日志里的 `db_queries`。

`pre_upstream` 只说明「本地总开销」，`/metrics/slow` 与慢请求日志把它拆成 `body_parse_ms`、
`auth_ms`、`reservation_ms` 三段：前两段来自中间件打点，第三段由 `spend/SpendReservation.ts` 在
预算锁前后各记一次 `reservation_start` / `reservation_done`。排查「TTFT 高但上游不慢」时先看这
三段，避免把费用预留的 CPU 误判成上游排队。

`pre_upstream` 里还有一段不是代理干的活：请求到达中间件跑在 body 解析之前，客户端上传请求体的
时间也计入其中。`LiteLLM_SpendLogs.metadata.litellm_body_received_ms` 记录「到达 → body 解析完成」
的毫秒数，用 `litellm_overhead_time_ms` 减去它才是代理自己的前置工作；日志详情里 `LiteLLM
Overhead` 与 `Body Upload` 两行就是这两个数。慢上行链路上传几百 KB 的会话能占几百毫秒，没有这个
拆分就会把「客户端网络慢」读成「代理变慢」。

### Messages 流式首答案

普通 `/v1/messages` 会暂存协议包络和思考块，直到有正文、工具调用等可以提交的答案才一起写出。这样上游在答案前失败时仍能切换候选。首块可能只是 `message_start`。内置能力的多轮私有流不使用这条暂存路径，不能从下面的统计推断其耗时。

在 `/metrics/slow` 或概览的 `top_slow` 查看单条 `messages_stream`，慢请求日志中的字段为 `messagesStream`。结算日志 `metadata.messages_stream` 保留同样的数值，进程重启后仍可按请求回查。只记录最后一次打开流的时间线，`attempt` 是这次打开的序号，包含同部署降级重试，不等同于模型组回退深度或底层 HTTP 调用次数。各帧时刻是从请求到达算起的毫秒偏移，首次失败的候选可能已经贡献了请求级 `ttfb_ms`，应以本次的 `first_frame_ms` 为起点。

| 观察点 | 字段 | 如何解读 |
| --- | --- | --- |
| 协议转换前 | `source_first_ms`、`source_first_thinking_ms`、`source_last_thinking_ms`、`source_thinking_frames`、`source_answer_ms` | 首个已解析对象、首末推理增量及帧数、首个可见答案。Responses 工具声明在转换为 Messages 时会产生可提交的工具块，按声明到达计时。思考结束事件附带的全文不重复计数。直连 Chat 从供应商解析器输出开始观察。 |
| 上游读取 | `source_read_ms` | 上游首事件至首答案之间，等待响应体读取完成的累计时间，含网络与事件循环调度。直连 Chat 无原始读取计时，缺失时留空。 |
| Messages 端点 | `first_frame_ms`、`first_thinking_ms`、`last_thinking_ms`、`answer_ms` | 迭代器交出首帧、首末思考帧和首个可提交答案的时刻。对照转换前时刻可定位翻译和队列积压。 |
| 思考和暂存 | `thinking_frames`、`thinking_span_ms`、`buffered_frames` | 非空思考帧数、首末思考帧的跨度、暂存总帧数。签名和空块不算思考。只有一帧时跨度为零，不能推断模型内部计算时间。 |
| 等待和写出 | `wait_ms`、`max_wait_ms`、`handling_ms`、`flush_ms` | 首帧后等待后续帧的累计值和最长单次等待、端点处理与暂存、批量调用响应写入的耗时。写入结束不代表客户端已经收到。 |

对同一条已写出答案的流，`first_content_ms - first_frame_ms` 约等于 `wait_ms + handling_ms + flush_ms`。上游读取、思考跨度、端点等待可能同时发生，不可累加。如果上游一直在返回思考帧，首答案到达后很快写出，主要等待发生在答案生成期间。若上游已给出答案而端点迟迟没有收到，先查协议转换、预读队列和事件循环停顿。只有处理或写出时间高时再查端点同步工作及批量写出。

概览的 `llm.messages_stream` 返回已写出答案的五组窗口分布，缺失阶段不贡献样本。协议空流、写出前断开与未完成的流不能计成零毫秒。单请求时间线不保留事件正文、工具名、参数或签名。

## 指标目录

所有指标以 `litellm_` 为前缀，标签值截断到 120 字符，每个直方图最多 1000 条序列（超出部分计入 `litellm_observability_dropped_series`）。

### HTTP

| 指标                                    | 类型      | 标签                      | 含义                                                                |
| --------------------------------------- | --------- | ------------------------- | ------------------------------------------------------------------- |
| `litellm_http_requests_total`           | counter   | `route` `method` `status` | 请求数；`route` 已归一化（数字与长 ID 段变 `:id`，超三段折叠 `/*`） |
| `litellm_http_request_duration_seconds` | histogram | `route` `method`          | 端到端耗时                                                          |
| `litellm_http_response_bytes`           | histogram | `route`                   | 写回字节数                                                          |
| `litellm_http_in_flight`                | gauge     | —                         | 同时在处理的请求数                                                  |

### 推理

| 指标                                     | 类型      | 标签                                 | 含义                                                                                                                                                                                                                                                                                           |
| ---------------------------------------- | --------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `litellm_llm_requests_total`             | counter   | `model` `provider` `stream` `status` | `status` 为 `ok` / `error`（含 4xx/5xx）/ `aborted`（客户端断开）                                                                                                                                                                                                                              |
| `litellm_llm_request_duration_seconds`   | histogram | `model` `stream`                     | 推理请求端到端                                                                                                                                                                                                                                                                                 |
| `litellm_llm_first_byte_seconds`         | histogram | `model` `stream`                     | 客户端收到第一个字节（可能只是心跳/填充帧）                                                                                                                                                                                                                                                    |
| `litellm_messages_stream_duration_seconds` | histogram | `phase` | Messages 首答案阶段，按 `source_read`、`thinking_span`、`wait`、`handling`、`flush` 分组 |
| `litellm_llm_first_content_seconds` | histogram | `model` | 流式请求到达至业务首个内容帧标记 |
| `litellm_llm_ttfb_seconds`               | histogram | `model` `stream`                     | 首字：请求到达 → 上游开始输出                                                                                                                                                                                                                                                                  |
| `litellm_llm_pre_upstream_seconds`       | histogram | `model`                              | 上游请求发出前的本地耗时                                                                                                                                                                                                                                                                       |
| `litellm_llm_pre_upstream_db_queries`    | histogram | —                                    | 首个上游请求之前完成的语句条数                                                                                                                                                                                                                                                                 |
| `litellm_llm_upstream_headers_seconds`   | histogram | `provider`                           | 等待上游响应头                                                                                                                                                                                                                                                                                 |
| `litellm_llm_proxy_overhead_seconds`     | histogram | `model`                              | 上游首块到客户端首内容；本地前言早于上游时不记录（差值为负无意义）                                                                                                                                                                                                                             |
| `litellm_llm_stream_duration_seconds`    | histogram | `model`                              | 首字到响应结束                                                                                                                                                                                                                                                                                 |
| `litellm_llm_upstream_attempts_total`    | counter   | `provider` `outcome`                 | 上游尝试与重试次数                                                                                                                                                                                                                                                                             |
| `litellm_llm_output_limit_clamped_total` | counter   | `provider`                           | 请求声明的输出上限超过直连部署的模型上限或订阅上游上限、被限缩到上限的次数；逐次细节见限缩层的 warn 日志（同一改写形态一分钟一条）                                                                                                                                                             |
| `litellm_llm_tokens_total`               | counter   | `model` `kind`                       | `kind` 为 `prompt` / `completion`，记账成功时累加                                                                                                                                                                                                                                              |
| `litellm_llm_recovery_probes_total`      | counter   | `scope` `result`                     | 冷却到期后的恢复探针；`scope` 为 `deployment` / `subscription`，`result` 为 `healthy`（探针通过，立刻回到轮转）/ `unhealthy`（探针未通过，按退避延长冷却）/ `invalid`（探针请求本身不被接受或无法构造，按未验证放行、不惩罚目标）/ `skipped`（整组都在待验证、放行给真实请求，同时仍然发探针） |

### 单笔请求的回退耗时

在 Dashboard 的请求日志中打开一笔已结算的请求。详情的 `metadata.fallback_timing` 由网关单调时钟记录，仅在详情返回。列表里的 `routing_trace` 解释为什么换组，不能据此推算外呼次数或等待。

- **回退增加首字等待**（`ttft_overhead_ms`）等于产生首个下游内容的那次外呼开始时间减去本轮第一次真实外呼开始时间。包含中间失败、切换、排队、同部署重试和退避。首次外呼前的准备以及产生首内容的上游自身等待均不计入。这个差值表示实际经过的串行等待，无法预测直接请求后备模型时它会多快响应。
- **逐次尝试**（`attempts`）记录模型、相对请求到达的起点、响应头等待、耗时和结果。响应头等待包含在耗时内。订阅换号会产生多行，本地跳过与退避单列，后台短探测不计入。失败计到判定失败，正常流式成功计到首内容，首内容之后的补救仍可查看，不增加首字等待。最多保留 32 行，截断时保留首行和最近的尝试，首字增量独立计算。
- 已下发思考也算首内容。若第一笔外呼已输出思考，此后才切换，增量为零。Messages 暂存未交付的思考不计入首内容。多轮工具执行按交付首内容的那一轮统计，不把此前的工具执行算作回退。
- 仅成功且有首内容时展示流式增量。非流式、失败或无首内容的请求查看逐次明细。旧日志没有计时时不回填推测值。

### 流式 fallback

| 指标                                      | 类型    | 标签                          | 含义                                                                                                                                                                                                                     |
| ----------------------------------------- | ------- | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `litellm_stream_fallback_decisions_total` | counter | `outcome` `reason` `protocol` | 流式失败后的最终 fallback 决策。`outcome=fallback_succeeded` 表示切换候选后完成；`exhausted` 区分无计划、候选耗尽与达到上限；`skipped` 且 `reason=answer_committed` 表示已经写出答案，不能再重播；`aborted` 是客户端断开 |

`metadata.stream_fallback` 保存每个请求的最终决策及 `locked_by`（触发答案锁定的上游事件类型、序号）；`metadata.error_information` 同时保留 `error_code`（等价 HTTP 状态）与 `provider_error_code` / `provider_error_type`。只有真正切换候选才写 `routing_trace`；没有切换时看 `stream_fallback`：`answer_committed` 通常是预期行为，`no_fallback_plan` 或 `max_fallbacks` 且响应失败前没有语义输出时，需要检查配置与容量。

### 数据库

| 指标                                | 类型      | 标签           | 含义                                 |
| ----------------------------------- | --------- | -------------- | ------------------------------------ |
| `litellm_db_queries_total`          | counter   | `op` `outcome` | 语句数与失败数                       |
| `litellm_db_query_duration_seconds` | histogram | `op`           | 语句耗时                             |
| `litellm_db_pool_wait_seconds`      | histogram | —              | 从池里取连接的等待                   |
| `litellm_db_pool_connections`       | gauge     | `state`        | `total` / `idle` / `waiting` / `max` |
| `litellm_db_slow_queries_total`     | counter   | `op`           | 耗时 ≥ 800ms 的成功语句              |

语句计数、耗时、慢语句告警和请求轨迹都以一次 `client.query` 调用为单位，显式事务的 `BEGIN`、`COMMIT`、`ROLLBACK` 也各计一次。`pool.query` 会在借到连接后调用它。`pool.connect` 的耗时单独计入连接池等待，包含新建连接和排队。取连接失败没有发出语句，不计为语句失败。语句耗时是应用侧往返时间，包含驱动和事件循环开销，不能直接当成数据库执行时间。

`/metrics/summary?window=3600` 的 `db.slow_queries` 汇总窗口内所有操作的慢语句，`db.by_op[].slow_queries` 按操作拆分。发布前旧版概览误读无标签计数，可能显示为零。复盘旧数据需按时间筛选「慢语句」日志或计算两次抓取累计计数的增量，跨重启分开统计。

慢语句日志用 `traceId` 关联 `/metrics/slow` 的 `trace_id`。后台或已结束的请求上下文不附轨迹。明细中 `db_query_ms` 是响应结束前已完成语句耗时之和，`db_max_query_ms` 是其中最大值，`db_pool_wait_ms` 单列取连接累计耗时。并发时累计值可能超过请求总耗时。先对照最长单次与累计值，再看连接等待和事件循环延迟。SQL 形态与表名只进日志，遇到注释、美元引用、转义等无法可靠脱敏的内容时留空。

对比修复前后的历史指标时，旧版对经 `pool.query` 发出的同一条语句会同时在连接池和物理连接计时，可能产生两条接近的慢语句告警。显式事务不经过该转发路径，历史总数无法直接折半换算。

**按请求的语句序列（排障开关）。** `litellm_db_queries_total` 与 `pre_upstream_db_queries` 只能说明「一个请求在上游之前做了几次往返」，回答不了「分别是什么」。需要逐条归因时，在 `LiteLLM_Config` 的 `general_settings` 里加一个字段（用 `POST /config/update` 写入，深合并不影响其它字段）：

```json
{
  "general_settings": {
    "db_trace": {
      "enabled": true,
      "requests": 5,
      "statements": 240,
      "session": "2026-12-06-a"
    }
  }
}
```

打开后，下一条走代理的请求开始记录语句，每个被记录的请求在结束时按执行顺序打一串 `info` 日志：先一条 `语句序列`（`traceId`、`total`、`preUpstream`），再每条语句一行 `语句`（`n`、`phase`、`op`、`table`、`ms`、`sql`）。`phase=pre` 表示发生在首个上游请求之前，就是要压缩的那一段；`sql` 是归一化后的语句，字面量与参数都已替换成 `?`，不含任何取值。

开关默认关闭，并且按 `requests` 限额自动停：配额只会因为配置本身发生变化而重置，所以要用同一份配置再抓一批，把 `session` 换成任意新值即可。排查结束后把 `db_trace` 删掉或写成 `{"enabled": false}`，不要长期开着，因为语句序列属于排障信息，长期开启会放大日志量，也会把表结构与查询形态长期暴露在日志系统里。

### 进程

| 指标                                           | 类型      | 标签       | 含义                                                              |
| ---------------------------------------------- | --------- | ---------- | ----------------------------------------------------------------- |
| `litellm_process_event_loop_delay_seconds`     | gauge     | `quantile` | 事件循环延迟 p50/p95/p99，每秒刷新                                |
| `litellm_process_event_loop_delay_max_seconds` | gauge     | —          | 启动以来最大停顿                                                  |
| `litellm_process_memory_bytes`                 | gauge     | `kind`     | `rss` / `heap_used` / `heap_total` / `external` / `array_buffers` |
| `litellm_process_cpu_seconds_total`            | counter   | `mode`     | 用户态/内核态 CPU                                                 |
| `litellm_process_uptime_seconds`               | gauge     | —          | 运行时长                                                          |
| `litellm_process_start_time_seconds`           | gauge     | —          | 进程启动时刻（Unix 秒），用于对齐外部事件与日志                   |
| `litellm_process_active_resources`             | gauge     | `kind`     | 活跃句柄/请求数，按类型分组                                       |
| `litellm_nodejs_gc_duration_seconds`           | histogram | `kind`     | GC 暂停                                                           |
| `litellm_nodejs_gc_collections_total`          | counter   | `kind`     | GC 次数                                                           |

### 记账

| 指标                                 | 类型      | 标签 | 含义         |
| ------------------------------------ | --------- | ---- | ------------ |
| `litellm_spend_write_seconds`        | histogram | —    | 记账落库耗时 |
| `litellm_spend_write_failures_total` | counter   | —    | 记账失败数   |

## 日志

请求级日志通过 `traceId` 与 `/metrics/slow` 记录对应。

| 级别    | 触发条件                                                | 关键字段                                                                                                   |
| ------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `warn`  | 推理请求首块或流式首内容 > 10s 或总耗时 > 120s；其他请求总耗时 > 2s | `totalMs` `firstContentMs` `ttfbMs` `preUpstreamMs` `upstreamHeadersMs` `proxyOverheadMs` `streamMs` `dbQueries` `dbQueryMs` `dbMaxQueryMs` `dbPoolWaitMs` `attempts` |
| `error` | 推理路径 5xx 且未断开且未触发慢请求                               | 同上                                                                                                       |
| `warn`  | 成功语句 ≥ 800ms                                        | `op` `durationMs` `table` `sql`（形态指纹：字面量与参数替换成 `?`，不泄露内容）                                    |
| `warn`  | 记账 > 1.5s                                             | `durationMs` `route` `model`                                                                               |
| `warn`  | 事件循环单次停顿 > 200ms                                | `maxMs` `p99Ms`                                                                                            |
| `warn`  | 客户端在请求体读完前断开                                | `method` `url` `error`                                                                                     |
| `error` | 连接池空闲连接异常                                      | `error`                                                                                                    |
| `debug` | 每个请求（仅 debug 级别开启时）                         | 完整阶段分解                                                                                               |

调试单个请求时把日志级别调到 `debug`，就能拿到逐段耗时，不需要改代码。

访问日志由 `src/middleware/AccessLogFilter.ts` 统一写一行：默认只记非 2xx，`LITELLM_ACCESS_LOG=1` 时 2xx 也记 `info`。每行带 `requestId`，优先取响应头的 `request-id`，没有则用请求轨迹的 id；协议错误响应（如 Anthropic 的 `request_id`）现在直接复用 trace id，所以「用户截图里的 id」能在访问行、错误行与 `/metrics/slow` 里查到同一串。只有成功请求也进日志时，按路由算 p50/p95 才有分母，所以需要分位数时再打开这个开关，平时保持关闭以免放大日志量。

## 排查顺序

1. **首内容慢**。先看 `llm.first_content_ms` 和样本数，再用 `/metrics/slow` 对照同一请求的 `pre_upstream_ms`、`upstream_headers_ms`、`ttfb_ms` 和 `first_content_ms`。响应头返回之后上游仍可能等待生成。若首块早而首内容晚，核对协议开始事件、思考输出、工具执行与回退前的暂存。
2. **发送上游前就慢**。先区分上传解析、鉴权和费用预留，再看语句次数、累计耗时、最长单次与连接等待。事件循环停顿需要按日志时间对齐，不能用启动以来的最大值解释任一请求。
3. **等待响应头久**。按 `provider` 看连接与排队，结合 `attempts_total{outcome="error"}` 判断是否在重试。
4. **首内容正常但总耗时长**。检查后续流传输、生成量和重试。响应后的结算另看 `spend_write`。
5. **`db.pool.waiting` 持续大于零**。对照 `db.pool.max`、`db.wait_ms` 和慢语句时间，再判断是并发过高、数据库变慢还是连接未释放。
6. **错误率升高**。用 `http.by_status` 看状态码分布，`llm.by_model` 按模型和流式标记分别统计错误，`llm.by_provider` 按上游统计尝试结果。

## 已知边界

- **客户端中断的记账口径**：请求体还没读完就断开（客户端取消、关页面、网络中断）由
  `ErrorHandler` 按 400 `invalid_request_error` 收口，只记一条 `warn`（不带堆栈），不再以
  500 + 堆栈进入服务端错误；响应已经开始写、之后才断开的，仍按推理指标的 `aborted` 记录。
- **CLIProxy 透传**：直接 pipe 上游字节，没有「上游尝试」记录，因此这类请求的 `provider` 标签是 `unknown`、也没有 `upstream_headers` 指标；首字、总耗时、流时长、数据库与进程指标仍然完整。
- **首字口径**：`llm.ttfb_ms` 取「上游开始输出」的时刻，而不是客户端的第一个字节。原因见线上实测——`/responses` 会在
  调用上游前先给客户端写 4KB 填充帧与本地合成事件（约 150ms 到达），而上游真正开始产出在 3s 左右；若按第一个字节算首字，
  会把 3s 的模型等待读成 150ms。对照同一慢请求的 `first_byte_ms` 与 `ttfb_ms`。缺少上游首块标记时，后者会回退到下游首个非前言写出或传输首字节。
- **Dashboard 的 TTFT** 是从请求到达代理（WebSocket 按每轮请求起算）到代理首次向客户端写出内容的时间：
  `completionStartTime - startTime`。它与 `llm.ttfb_ms` 的区别在终点：上游已开始输出，不代表客户端已收到内容。
  正文、思考和公开工具调用都可以是首个输出；心跳、协议开始事件、空增量、用量和仅在网关内部执行的工具不算。
  Messages 启用内置工具时也逐步下发公开内容。仅发送用量的空流或在首个输出前失败的请求没有 TTFT；
  已经发出内容后再失败则保留首次写出的时间。非流式成功请求一次交付整份结果，后端仍把整份响应就绪
  的时刻记成 `completionStartTime`（与 PY 口径一致），但 Dashboard 不会再把它显示成 TTFT：日志行带
  `stream` 标记（读 `proxy_server_request.body.stream`，body 缺失时为 NULL），标记为非流式时表格与详情
  的 TTFT 显示 `-`，避免与 Duration 重复。
  对登记了在途行的请求，首次交付即更新 `LiteLLM_ActiveRequests`；进行中的日志列表（`include_active=true`）
  和最终 SpendLog 读取同一次观测。历史行里缺失的首帧时间无法由结束时间反推。
- **流式输出速度**使用 `endTime - completionStartTime` 作为生成时长。Responses、Chat Completions 和 Messages 在网关写完流或观测到中断时确定 `endTime`，然后等待最后的检查点并结算。这个时长包含上游生成和流式转发，无法单独衡量显卡解码速度。2026 年 12 月 28 日修复前，部分路径会把检查点等待计入生成时长，旧日志缺少独立的终态时间，保留原值。
- **内置能力没有 TTFT**：内置 web / vision / image_generation 的内部调用由网关本地发起；worker 非流式，
  continuation 即使上游流式，首字也属于主请求而不是这一行。观测不到「该行自己的首个 token 写回下游」
  的时刻，其 SpendLog 只记请求时长（`endTime - startTime`），`completionStartTime` 落 NULL，日志列表与
  详情的 TTFT 显示 `-`。直连工具（DeepSeek Search / Fetch）同理：一次 HTTP 交换只有耗时，没有首字。
  审计行的 `proxy_server_request.body` 与 `response` 保存该次调用实际发往/收到的上游交换（流式
  continuation 存终态原生响应），内部标记只写 `metadata`，不注入请求体。
- **百分位口径**：窗口分位来自内存分片（≤ 300 秒用 5 秒分片，更长用 60 秒分片），按桶上界线性插值（与 `histogram_quantile` 同口径）。桶很粗时（例如 `db` 的毫秒级桶），分位是区间估计而不是精确样本值；粗粒度层让 1 小时窗口只损失时间分辨率、不损失样本数。
- **`upstreamPayloadMs` 只对非流式有意义**：流式请求永远读不完响应体，只有首块时刻。
- **没有部署 Prometheus 服务端**：`/metrics` 目前供人工与临时抓取使用；接入抓取器时按上面的 curl 形式配置抓取目标与密钥头。
- **序列上限**：单个直方图 1000 条序列，超出丢弃并计入 `litellm_observability_dropped_series`；`route`、`model`、`provider` 都是低基数标签，不会随请求参数增长。

## 流式错误与结算

HTTP 200 只说明流已建立。订阅桥在协议翻译前读取错误帧，路由器在答案发出前可继续尝试备用模型，已交付答案内容后不再重放。网关发出的终态与上游尝试分别记录，缺少用量或响应侧估价失败不会改写已发出的终态。

- 下游正文开关控制 `response` 和 `proxy_server_request.downstream_error`。Responses 的失败终态在 `response` 中同时保留已发出的推理、正文和错误。遇到空的终态输出，网关按输出项补齐流中的增量，不额外发送完成事件，也不改写上游原始记录。Chat、Messages 和 WebSocket 的独立错误帧存入 `downstream_error`，与此前的输出分开保存。日志能核对网关发出的数据，客户端是否读完仍需客户端证据。
- 上游详情开关控制 `proxy_server_request.upstream_error_events`，保留每次错误的传输状态、可用的模型名及脱敏后的错误体。最后一次交换仍由 `upstream_response` 表示。列表的 `metadata.upstream_errors` 仅用于摘要，`error_information` 用于诊断。
- 流内上游错误的最终状态与原始码同时写入 `error_information`（`provider`、`error_kind`、`upstream_status`、`provider_error_code`、`provider_error_type`）；客户端 Responses 终态在下游码无法表达具体语义时保留 `provider_error_code`（例如 `model_unavailable`），429 等可重试状态仍映射为标准客户端错误码。
- 历史记录无法从内部异常还原丢失的错误帧。使用请求标识和时间对照客户端日志，避免将结算异常误判为供应商返回的错误。
