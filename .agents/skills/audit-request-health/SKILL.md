---
name: audit-request-health
description: 定期巡检 LiteLLM TS 线上请求的错误与 fallback：从上次水位起只处理新增区间，按错误签名归并、评估路由、修复上游兼容缺口，并把进度写入项目临时台账。用户要求巡检线上请求错误、复盘异常 fallback 或定期体检时使用。
---

# 线上请求健康巡检

每轮只回答三个问题：

1. 从上次水位到现在，线上请求出现了哪些**新的**错误签名或回退？影响多少请求、多少彻底失败？
2. 哪些能在网关侧吸收（上游兼容改写），哪些属于路由、容量或账号问题？
3. 相对上次，已知问题是仍在发生、已解决，还是**回归**了？

不做全量历史复盘。水位之前的请求已经被上一次执行处理过，只有需要补证时才按 request_id 单独回看。

## 授权边界

| 动作 | 授权 |
| --- | --- |
| 只读采集、分析、写 `.tmp/request-health/` 台账 | 本技能默认执行 |
| 代码级上游兼容修复 + 标准部署 + 线上核验 | 根 `AGENTS.md` 的持续部署授权覆盖；按 `$deploy-litellm-ts` 执行，门禁不通过不得部署 |
| 生产数据写入（模型组、别名、部署、权重、冷却参数、凭据） | **不在自动范围**：只出方案与预期收益，等用户明确授权 |
| 账号、凭据、配额、基础设施、删除数据 | 不在范围，只报告 |
| 客户端自身问题（请求构造错误、取消） | 记录证据，不静默兜底、不改客户端 |

「在上游屏蔽错误」指在网关的上游出口做有边界的兼容改写，不是把错误吞掉后返回空响应。任何兼容规则都必须写明触发条件与删除条件。

## 数据源与口径

- 表：生产 `LiteLLM_SpendLogs`（JL3 的 `litellm-postgres`，库 `litellm`）。
- 一行是**已结算**的一次请求（在途请求在 `LiteLLM_ActiveRequests`，不在这里）。
- `status`：`success` / `failure` / `aborted`。`aborted` 是调用方取消，只统计，不算服务端错误。
- 错误必须四处合看，任何一处单独看都会漏：
  1. `metadata.upstream_errors[]`：上游拒绝，包含已被 fallback 吸收的错误，也包含 fallback 目标自己失败后继续回退的错误；
  2. `metadata.routing_trace[]`：回退链自身的错误——无可用部署、冷却、网关限流、连接失败。这些经常没有对应的上游响应，单看 `upstream_errors` 会漏掉；
  3. `status='failure'` 的 `error_code` 与 `response.error`：最终失败，流内失败也可能只有 `response.error`；
  4. `metadata.applied_features`：别名解析、订阅账号、参数钳制等已生效的处理。
- **回退成功不等于没有错误**：一个请求从 A 回退到 B 并成功，A 的错误仍然要建案或计入观察项；如果 B 也失败再回退到 C，B 的错误同样要纳入。
- 时间列是无时区 `timestamp`，值按 UTC 解释。窗口、水位、报告一律用 UTC。
- **水位键是 `endTime`**（结算时刻）：晚结算的请求不会漏，也不会重复计数；`startTime` 只用来限定索引扫描范围。

## 文件布局

```
.tmp/request-health/
├── ledger.json                  # 唯一权威：水位 + 问题台账（机器可读）
├── SUMMARY.md                   # 人读台账：当前问题、状态、最近运行
├── runs/<runId>.json            # 本轮采集原始输出（collect.sh）
└── runs/<runId>.md              # 本轮结论、证据、动作、待办
```

`.tmp/` 已被 git 忽略、也不会同步到 JL3。它是**跨运行的唯一记忆**，不得清理或覆盖；除运行记录外不要往里放无关文件。

## 每轮流程

### 1. 读台账，确定窗口

```bash
cd ~/src/liasece/litellm-ts
ledger=.tmp/request-health/ledger.json
if [ -f "$ledger" ]; then
  since=$(jq -r '.watermark // empty' "$ledger")
fi
[ -n "${since:-}" ] || since=$(date -u -v-24H +%Y-%m-%dT%H:%M:%SZ)   # 首次运行：最近 24 小时
until=$(date -u +%Y-%m-%dT%H:%M:%SZ)
```

- 首次运行没有台账：窗口取最近 24 小时，并在本轮报告里注明「首次运行」。
- 水位存在：`since = watermark`。
- 水位早于 `until - 7d`：采集器会钳到 7 天并给出 `window.truncated=true`；台账必须记录缺口区间，下一轮不得假装连续。
- 不要在窗口上做自定义截断；`collect.sh` 的 7 天上限是唯一的兜底。

### 2. 采集

```bash
run_id=$(date -u +%Y%m%dT%H%M%SZ)
mkdir -p .tmp/request-health/runs
bash .agents/skills/audit-request-health/scripts/collect.sh --since "$since" --until "$until" \
  > ".tmp/request-health/runs/$run_id.json"
```

采集器只读、输出固定结构的聚合 JSON（字段见 [台账与采集契约](references/ledger.md)）。不要绕过它手写 SQL 拉全量行；需要单条证据时按 `sample_request_ids` 精确回看。

### 3. 环境快检

窗口内如果发生过发布，先排除发布瞬间的异常，再判断是否为真实回归：

```bash
ssh -o BatchMode=yes jl3 'docker inspect litellm-prod --format "started={{.State.StartedAt}} health={{.State.Health.Status}} restarts={{.RestartCount}} oom={{.State.OOMKilled}}"'
```

### 4. 归并签名，更新台账

本轮采集给出三份错误清单：`upstreamErrors`（上游）、`routingErrors`（回退链）、`failures`（最终失败）。三份都要归并，缺一份就会漏掉回退过程中的错误。按「来源 + 错误类型/原因 + 状态码 + 归一化消息 + 同一 model group（+ 部署）」把签名归到 issue：

- 命中已有 issue：累加 `occurrences`，更新 `lastSeen`、`lastWindowOccurrences`、样本；把新签名按 `source` + 类型/原因 + 模型组并入 `signatures`，保留历史来源；
  - `open` / `investigating` / `monitoring`：保持状态，必要时升级为 `open`；
  - `fixed` / `verified`：置为 `regressed`，注明回归窗口与样本，重新调查（修复被回退、目标配置被改回不兼容、或修复只覆盖了部分路径）；
- 未命中且满足建案阈值：新建 issue。阈值：
  - 出现 `failed > 0`：一律建案；
  - 只有被 fallback 吸收（`failed = 0`）但受影响请求数 >= 20：建成路由/容量观察项；
  - 更少的只写本轮报告，不建案，避免台账被一次性抖动污染。
- 同一 issue 的多份签名可能覆盖同一批请求（例如一次失败的上游尝试同时留下 `upstreamErrors` 与 `routingErrors`）：`occurrences` 用去重后的请求数；无法可靠去重时取各来源请求数的最大值，并在 `notes` 写明口径。
- 已知问题连续多轮不再出现：`fixed → verified`（至少一个完整窗口无复现）。
- `aborted` 不建案，只记录数量与涉及的模型组。

每个 issue 必须带：`id`、`title`、`category`、`status`、`signatures`（数组，可同时含上游、回退链、最终失败三种来源）、`firstSeen`、`lastSeen`、`occurrences`、`failedOccurrences`、`sampleRequestIds`、`rootCause`（未知就写待确认）、`action`、`notes`。

### 5. 分诊与动作

按 [分诊规则](references/taxonomy.md) 分类，再决定动作：

- **上游兼容缺口**（400/422/404 与字段、形状、签名相关，且同一请求在别的上游能过）：在 `src/providers/compatibility/` 加最小改写，按 `docs/upstream-compatibility.md` 记录依据与删除条件；修完跑门禁，按 `$deploy-litellm-ts` 部署并线上核验。
- **路由/容量**（`no_available_deployment`、429 并发/额度、单部署承担绝大多数回退）：先算清回退率、主要尝试部署与错误分布，给出配置调整建议与预期收益；**写生产配置要用户授权**。
- **账号/凭据**（401/403、额度耗尽、账号下线）：报告账号与影响面，等用户处理。
- **网关自身错误**（我们的 5xx、序列化/计费异常）：属于 bug，按根 `AGENTS.md` 修复。
- **客户端/协议**（请求本身不合法、取消）：记录证据，不猜测客户端意图。

修复属于当前授权时，按「先取证、再改、后验证」执行，并把 commit、部署时间、核验请求写回 issue 的 `action`。取证优先用生产已有记录（request_id、upstream_errors、response.error）；需要直连上游做单变量对照时，先用只读方式确认凭据与端点，不把请求体或密钥写进报告。

### 6. 写记录

- `runs/<runId>.json`：采集器原始输出，不要改字段。
- `runs/<runId>.md`：窗口、总量、新问题、状态变化、已执行动作、需要授权的建议、下一轮关注点。
- `SUMMARY.md`：由 ledger 重生成的人读视图（未解决表 + 已解决观察表 + 最近运行表）。
- `ledger.json`：最后写。写之前跑一次 `jq empty` 校验。

**台账写成功才算本轮完成**；分析中断时不要推进水位，下一轮会重新覆盖同一窗口。

### 7. 推进水位

```bash
new_watermark=$(jq -r '.window.maxEndTime // .window.until' .tmp/request-health/runs/$run_id.json)
```

- 窗口有数据：`watermark = window.maxEndTime`；
- 窗口为空：`watermark = window.until`（不因为空窗口反复扫描）；
- `truncated=true` 时在 `lastRun.gap` 记录 `requestedSince` 与有效 `since` 的差。

同时更新 `lastRun`（runId、窗口、总量）与 `recentRuns`（只保留最近 30 条摘要）。

### 8. 汇报

只讲重点：

- 新增问题、回归、已解决/已验证；
- 已执行的动作与线上核验结果；
- 需要用户授权的配置建议（附数据与预期收益）；
- 没有异常的窗口一句话带过。

不要把整张签名表贴进回复；明细留在台账与本轮报告里。

## 质量约束

- 不把「已 fallback 成功」当成请求失败，但必须计入回退成本：一次恢复型错误仍然意味着多打了一次上游、多花了一份延迟。
- 回退链里的错误必须纳入：`no_available_deployment`、冷却、网关限流、连接失败与被 fallback 吸收的上游错误一样建案或记观察项，不能只看最终失败。
- 单次抖动不下结论：恢复型签名至少 3 次命中或 2 个不同请求才建案；出现最终失败的一律建案。
- 不输出请求正文、密钥、认证头、完整聊天内容；报告只写签名、计数、request_id、模型组、部署名。
- 不因为「看起来像上游问题」就跳过取证：兼容改写必须能说明上游拒绝的具体字段或形状。
- 任何兼容规则都要写删除条件；上游补齐能力后优先删规则，而不是继续叠加例外。
- 台账里的 `verified` 必须有窗口证据：修复后至少一个完整窗口没有该签名。

## 手动执行

用户当轮要求「巡检」「看看最近的错误」时，按本流程完整执行一次；只在用户明确要求修复或已有持续授权覆盖时改代码与部署。
