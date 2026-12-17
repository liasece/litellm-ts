# 文档地图

先读哪份由问题决定，没有阅读前置顺序。三份纲领文档各自负责一类问题，专题文档是细节真源；纲领文档只写判断和入口，细节留在专题里，避免同一结论两处维护。

## 三份纲领文档

| 文档                       | 回答什么                                                     | 什么时候看                                       |
| -------------------------- | ------------------------------------------------------------ | ------------------------------------------------ |
| [产品文档](product.md)     | 为什么做、服务谁、什么算做对、能力边界、常见误解、产品历史   | 判断某个需求是否属于产品意图，或要向他人解释定位 |
| [开发文档](development.md) | 代码怎么分层、逻辑从哪进、加功能改哪里、规范与门禁、选型理由 | 改代码、找落点、解释架构                         |
| [运维文档](operations.md)  | 依赖哪些外部资源、怎么发布回滚、看什么指标、按现象怎么查     | 发布、核验、回滚、排查生产问题                   |

## 专题文档

| 文档                                                | 用途                                                                                |
| --------------------------------------------------- | ----------------------------------------------------------------------------------- |
| [持久层](persistence.md)                            | 每张表一个仓储、三类缓存形态与写穿/失效矩阵、单实例前提与一致性窗口                 |
| [前端契约](dashboard-ui-contracts.md)               | Dashboard 目录分层、页面与导航模型、界面与交互约定、验证与截图证据规范              |
| [订阅运行时](agent-guides/subscription-runtime.md)  | 进程内订阅 Provider 的账号、调度、协议桥与排查方法                                  |
| [隐私脱敏](privacy-redaction.md)                    | 请求发出前的占位符替换与响应还原、生效范围、已知边界                                |
| [日志能力标记](logs-applied-features.md)            | Logs 列表 Feature 列的 id 契约、记录点、fallback 派生与前端呈现                     |
| [Session 时间线](session-timeline.md)               | Session 模拟的只读事件模型、工具结果与内部调用聚合、增量协议                        |
| [实时通道](realtime-notifications.md)               | Dashboard 各 WebSocket 通道的帧、结算收尾、连接上限与待收敛项                       |
| [公司 Key 只读成本 API](cost-read-api.md)           | 普通虚拟密钥按 request_id / 时间窗口核对费用；鉴权、字段、错误与 cc-server 消费方式 |
| [观测性](observability.md)                          | 指标目录、请求阶段划分、日志分级、排查顺序；`/metrics` 三端点的语义                 |
| [启动链路](startup.md)                              | 启动关键路径与预热划分、一次冷启动的时间线；其中 CLIProxy 子进程段落已过期          |
| [Fallback 与 Alias 候选树](fallback-routing.md)     | fallback / alias 的有序目标、`recurse` 开关、目标分配规则、展开顺序与请求级计划     |
| [Model Group Alias](model-group-alias.md)           | 每日时段路由的配置格式、时间边界与校验规则                                          |
| [Codex API 兼容入口](codex-api.md)                  | Codex 默认 slug 到模型组的映射、目录/推理端点、授权与客户端配置                     |
| [Provider 账户额度](provider-account-quota.md)      | DeepSeek / MiniMax 账户额度卡片的数据来源与 Key 类型识别                            |
| [上游对齐记录](upstream-alignment.md)               | 与 BerriAI/litellm 的 BUG 与能力对齐状态、发布记录、维护规则；对齐状态以这里为准    |
| [上游请求兼容层](upstream-compatibility.md)         | 按上游能力缺口临时改写请求体的集中层、开关、证据与清理条件                          |
| [上游功能索引](upstream-features.md)                | 逐条 PR 的功能清单与采用建议；已退役的核对入口指向清理记录或接替它的专题            |
| [无用功能清理记录](cleanup-candidates.md)           | 2026-11-08 删除页面、桩接口与表的判定依据与保留清单                                 |
| [前端 Vue 重写记录](frontend-vue-migration.md)      | 迁移范围、截图证据、发布门禁与手机端排版专项                                        |
| [Vite 8 测试链评估](vite8-test-chain-evaluation.md) | 2026-11-04 的测试链版本评估结论；Next.js 时期的历史记录，当前版本已不同             |

## 其他事实源

- `AGENTS.md`：项目简介、工作方式、文档入口、授权边界与名词概念；实现细节留在专题文档。
- `ui/litellm-dashboard/AGENTS.md`：前端范围的工作方式；目录、页面与界面契约见 [前端契约](dashboard-ui-contracts.md)。
- `.agents/skills/deploy-litellm-ts/`：生产拓扑、发布与诊断的真源（含 `references/troubleshooting.md`）。
- 用户级 `~/.agents/skills/commit-changes/`：提交改动的两种模式（普通提交 / 仅提交暂存），用户要求提交时使用；不含 push 或部署授权。项目层不再保留副本。
- `.artifacts/frontend-vue/`：前端迁移与手机端排版的原始截图、差异与验收记录，不进入镜像。
