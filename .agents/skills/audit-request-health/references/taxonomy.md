# 分诊规则

把每轮采集到的签名归入下表的类别，再按「动作」列决定是自动修复、出方案还是只记录。
分类不准时先补证据，不要为了让问题落进某个类别而猜原因。

## 判定顺序

1. **是不是服务端错误**：`aborted` 是调用方取消，只统计；`success` + `upstream_errors` 是已恢复的回退，计入成本但不建失败案。
2. **是不是上游拒绝**：出现 4xx（400/404/413/422）且同一请求换一个上游能过，按「上游兼容缺口」处理。
3. **是不是回退链自己的错误**：`no_available_deployment`、`ApiError 429`（所有订阅账号冷却）、`TypeError: fetch failed`、520/524 只出现在 `routing_trace` 里，按「回退链错误」处理。
4. **是不是容量/路由**：`429`、cooldown、单部署承担绝大多数回退，按「路由与容量」处理。
5. **是不是账号**：`401/403`、额度耗尽、账号被停用，按「账号与凭据」处理。
6. **是不是我们自己的错**：网关 5xx、序列化、计费、鉴权实现错误，按「网关缺陷」处理。
7. 其余按「客户端/协议」记录。

## 类别与动作

| 类别 | 典型信号 | 取证 | 动作 |
| --- | --- | --- | --- |
| 上游兼容缺口 | 400/422/404 指向某个字段、内容块类型、签名或参数名；换上游可过 | 同一请求的 `upstream_errors`、上游端点、错误原文；必要时对上游做「带该字段 / 不带该字段」单变量对照 | 在 `src/providers/compatibility/` 加最小改写，按 [上游兼容层](../../../../docs/upstream-compatibility.md) 记录依据与删除条件；跑门禁后部署并线上核验 |
| 路由与容量 | `rate_limit_error`、`no_available_deployment`、冷却级联、某个主部署承担了大部分回退 | 回退率（fallback_requests / requests）、主要 `attempted_deployment`、错误类型分布、时间集中度 | 给出权重、别名目标、fallback 链、冷却参数或容量的调整建议与预期收益；**写生产配置等用户授权** |
| 账号与凭据 | 401/403、`insufficient credits`、额度耗尽、账号下线、订阅失效 | 账号标识（脱敏）、影响模型组、是否全部失败 | 报告并对齐订阅运行时的账号状态；需要换号或改配置时等用户授权 |
| 网关缺陷 | 我们的 5xx、`TypeError`、`fetch failed` 伴随网关内部栈、计费为 0 或异常 | 容器日志、request_id、复现条件 | 按仓库规则修复；属于本次授权范围 |
| 客户端/协议 | 请求体结构不合法、缺必填字段、客户端主动取消 | `proxy_server_request.body` 的非法部分（不复制正文） | 记录证据与建议，不静默改写请求 |
| 上游不可用 | `model_unavailable`、`model_backend_unavailable`、流内 `terminated`、供应商 5xx | 上游状态、是否被 fallback 吸收、持续时长 | 观察；若长期化，按路由/容量建议换主候选 |

## 回退链错误（routing_trace）

`routing_trace` 的每个条目都是一次失败尝试或一次跳过；`error_information` 里的错误不一定出现在
`upstream_errors` 中，必须单独归并。

| reason / 类型 | 含义 | 处置 |
| --- | --- | --- |
| `no_available_deployment` / `NoAvailableDeploymentError` 429 | 路由器找不到可用部署，通常由其它部署的冷却级联造成 | 看 `error_information` 里的 `cooldown_list` 与「Most recent cooldown」原因；按容量/账号处理 |
| `rate_limit` / `ApiError` 429 | 网关侧「所有订阅账号在该模型上都处于冷却中」 | 与账号额度、冷却参数一起看 |
| `rate_limit` / `RateLimitError` 429 | 上游返回的并发/额度限制 | 与上游 429 合并归因 |
| `upstream_error` / `TypeError` `fetch failed` | 连接失败，没有 HTTP 响应 | 区分网关网络问题与上游故障；数量大时查 DNS/TLS/超时 |
| `upstream_error` / 520、524 | 上游或 Cloudflare 超时 | 观察；若集中出现，按上游不可用处理 |

同一请求可能同时出现在 `upstreamErrors` 与 `routingErrors` 里（一次失败的上游尝试会留下两条记录），
统计受影响请求数时要按 request_id 去重，不能直接相加。

## 路由评估口径

- **回退率** = `fallback_requests / requests`（按 model group）。高于 10% 就值得解释，高于 30% 说明主候选基本不可用。
- **回退方向**：`from_model → to_model` + `attempted_deployment`。同一个主部署反复被换掉，优先查它而不是查 fallback 目标。
- **恢复型错误**也要计入：每次回退都多一次上游往返与首字延迟，不能因为最终成功就忽略。
- **冷却级联**：`no_available_deployment` 大量出现时，先看是哪个部署先失败进入冷却，再看 `cooldown_time` / `allowed_fails` 是否放大了影响。
- **别名目标组合**：同一个别名里的目标应能互相兜底。若 A 的产物（签名、加密思考、工具历史）B 无法接受，这个 fallback 组合是假的，要按兼容缺口修，或把组合拆开。

## 兼容修复的取证要求

- 生产请求 id + 完整 `upstream_errors` + 上游 URL。
- 说明上游拒绝的是哪个字段/形状；已有同类规则时引用它的依据。
- 能删除一部分请求字段的，优先选择「只删该字段」而不是「整段丢弃」。
- 修复后至少一个完整窗口无该签名，才能把 issue 标成 `verified`。

## 常见误判

- 把「fallback 成功」当成「没有问题」：回退率高本身就是路由问题。
- 只看 `upstream_errors`、忽略 `routing_trace`：会漏掉冷却、无可用部署、网关限流和连接失败。
- 把 `aborted` 当失败：用户取消不属于服务端错误。
- 把「上游 200 但流内 `response.failed`」当成功：要看 `response.status` / `response.error`。
- 看到 429 就只提额：先确认是账号额度、并发上限还是冷却级联，三者处理方式不同。
- 用一个窗口的峰值下结论：至少看两个相邻窗口或时间分布。
