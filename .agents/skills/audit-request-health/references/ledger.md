# 台账与采集契约

`.tmp/request-health/` 是跨运行的唯一记忆。本节定义 `ledger.json`、`SUMMARY.md` 与
`collect.sh` 输出，字段变化时同步更新本文件。

## ledger.json

```jsonc
{
  "version": 2,
  "updatedAt": "2026-12-23T06:40:00.000Z",
  "watermark": "2026-12-23T06:34:07.086Z", // 已处理窗口的最大 endTime；空窗口用 until
  "lastRun": {
    "id": "20260723T064000Z",
    "window": { "since": "...", "until": "...", "truncated": false },
    "requests": 23897,
    "failure": 6,
    "newIssues": 1,
    "gap": null // truncated 时记录 { requestedSince, effectiveSince }
  },
  "recentRuns": [
    // 最近 30 条摘要，新的在前；完整记录在 runs/
    { "id": "...", "window": { "since": "...", "until": "..." }, "requests": 0, "failure": 0, "newIssues": 0 }
  ],
  "issues": [
    {
      "id": "encrypted-content-vllm",
      "title": "vLLM Responses 拒绝 encrypted_content",
      "category": "upstream-gap", // upstream-gap | routing-capacity | account | gateway-bug | client-protocol | upstream-unavailable
      "status": "fixed", // open | investigating | monitoring | fixed | verified | regressed | wontfix
      "signatures": [
        {
          "source": "upstream", // upstream | routing | failure
          "modelGroup": "free",
          "errorType": "BadRequestError",
          "statusCode": "400",
          "message": "Encrypted content is not supported. (parameter=input)",
          "urls": ["http://172.17.0.1:37822/v1/responses"],
          "requests": 27,
          "failed": 3
        },
        {
          "source": "routing",
          "modelGroup": "free",
          "reason": "upstream_error",
          "errorType": "BadRequestError",
          "statusCode": "400",
          "message": "…",
          "attemptedDeployments": ["qwen4-35b-a3b"],
          "requests": 24,
          "failed": 0
        }
      ],
      "firstSeen": "2026-12-21T16:32:30.487Z",
      "lastSeen": "2026-12-23T06:15:21.425Z",
      "occurrences": 27, // 累计受影响请求数（跨运行，不是错误条目数）
      "failedOccurrences": 3,
      "lastWindowOccurrences": 27,
      "runsSeen": 1,
      "sampleRequestIds": ["54f5a15d-518e-4631-8b3a-36f946c55333"],
      "rootCause": "客户端回放 OpenAI 系 encrypted_content，目标 vLLM 无条件拒绝",
      "action": {
        "kind": "compat-fix", // compat-fix | bugfix | config-proposal | account | watch | none
        "commit": "0b5f49c5",
        "deployedAt": "2026-12-23T06:15:46.000Z",
        "verifiedAt": null,
        "verification": "部署后窗口内无新命中",
        "proposal": null
      },
      "notes": ["修复前每次请求多打一次上游再回退"]
    }
  ]
}
```

约定：

- `id` 用稳定 slug，创建后不要改；同类问题再次出现时更新原 issue，不要新建重复项。
- **回退链里的错误同样建案**：`signatures` 可以同时包含 `upstream`（上游拒绝）、`routing`（无可用部署、网关限流、连接失败）与 `failure`（最终失败）。一个请求回退成功，不代表它的第一次尝试没有出错。
- `occurrences` 是跨运行累计的**受影响请求数**，只有分析完成并写台账时才累加；中断的运行不推进水位也不累加。采集器的 `upstreamErrors[].requests` 与 `routingErrors[].requests` 就是请求数（同一次上游尝试可能被订阅桥和直连各记一条，不能直接用错误条目数）。
- `sampleRequestIds` 保留最近 5 个；不要把请求正文写进台账。
- `action.kind = config-proposal` 时，`proposal` 写清「改什么、预期影响、回滚方式」，等用户授权后再改。
- `regressed` 必须带回归窗口和样本；修复后再次 `fixed` 时更新 `action`，不要清空历史。

## 状态机

```
新建 ──► open ──► investigating ──► fixed ──► verified
           │           │   │           │
           │           │   └──► monitoring          └──► regressed ──► investigating
           └───────────┴──► wontfix
```

- `fixed`：修复已部署，但还没有一个完整窗口的无复现证据。
- `verified`：至少一个完整窗口没有该签名；仍保留在观察列表。
- `regressed`：`fixed`/`verified` 之后窗口内再次命中。先确认发布是否回退、目标是否又被改回不兼容配置，再重新调查。
- `monitoring`：已观察、暂不处置（上游瞬时不可用、周期性额度耗尽、低频噪声）。复发或扩大时升级为 `open`。
- `wontfix`：明确不处理，`notes` 写理由与复查条件。

## SUMMARY.md

每次运行后从 ledger 重新生成，保持三段：

```md
# 线上请求健康台账

- 水位（UTC）：...
- 最近运行：... / 窗口 ... / 请求 ... / 失败 ... / 回退 ...
- 首次运行：...

## 未解决

| ID | 问题 | 类别 | 窗口命中 | 累计 | 失败 | 最近出现 | 状态 | 下一步 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |

## 已解决（观察中）

| ID | 问题 | 修复 | 部署 | 最近无复现窗口 | 状态 |
| --- | --- | --- | --- | --- | --- |

## 最近运行

| runId | 窗口 | 请求 | 失败 | 回退 | 新问题 | 动作 |
| --- | --- | --- | --- | --- | --- | --- |
```

## collect.sh 输出

`collect.sh` 输出一个 JSON 文档，字段如下（数值均为窗口内口径）：

| 字段 | 含义 |
| --- | --- |
| `schemaVersion` / `generatedAt` | 采集契约版本与生成时刻（UTC） |
| `window.since` / `window.until` | 实际生效窗口（`since` 可能被钳到 7 天） |
| `window.requestedSince` | 调用方请求的起点；与 `since` 不同说明被截断 |
| `window.truncated` | 是否发生 7 天钳制 |
| `window.maxEndTime` | 窗口内最大 `endTime`；无数据为 `null`，用于推进水位 |
| `window.rows` | 窗口内行数 |
| `totals` | `requests` / `success` / `failure` / `aborted` / `other` |
| `perGroup[]` | 按客户端模型组：`requests`、`success`、`failure`、`aborted`、`fallback_requests` |
| `upstreamErrors[]` | 上游错误签名（含 fallback 目标上的错误）：`model_group`、`error_type`、`status_code`、归一化 `message`、`occurrences`（错误条目数）、`requests`（受影响请求数）、`recovered`、`failed`、`aborted`、`first_seen`、`last_seen`、`urls`、`sample_request_ids` |
| `routingErrors[]` | 回退链自身的错误：`model_group`、`reason`（`upstream_error` / `rate_limit` / `no_available_deployment` 等）、`error_type`、`error_code`、`sample_message`（最近一条归一化样本）、`occurrences`、`requests`、`recovered`、`failed`、`aborted`、`first_seen`、`last_seen`、`attempted_deployments`、`sample_request_ids` |
| `failures[]` | 最终失败签名：`error_code`、`message`、`model_group`、`resolved_model_group`、`occurrences`、`first_seen`、`last_seen`、`sample_request_ids` |
| `fallbacks.requests` | 窗口内发生过回退（含无可用部署）的请求数 |
| `fallbacks.pairs[]` | `from_model`、`to_model`、`routing_type`、`reason`、`attempted_deployment`、`occurrences`（条目数）、`requests`（受影响请求数）、`failed`、`last_seen` |

采集口径：

- 只统计 `endTime > since AND endTime <= until` 的已结算行；`startTime >= since - 3h` 只用于走索引。
- `upstreamErrors` 来自 `metadata.upstream_errors`，包含被 fallback 吸收的错误，也包含 fallback 目标自己失败后继续回退的错误。
- `routingErrors` 来自 `metadata.routing_trace[].error_information`：无可用部署、冷却、网关限流、连接失败等；这些错误经常没有对应的上游响应，单看 `upstream_errors` 会漏掉。
- `message` 已把 UUID 与独立数字归一化后截断 300 字符；需要原文时按 `sample_request_ids` 回看。
- 各列表有上限（错误签名 60、失败 40、回退对 40），超出部分不进本轮聚合；这不是全量导出。
