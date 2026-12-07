# LiteLLM TS 仓库协作约定

## 快速上手

- 后端入口 `src/main.ts`，容器 `src/container.ts`；核心目录 `src/router`、`src/providers`、`src/proxy`。
- 前端在 `ui/litellm-dashboard/src/features/<域>`。
- 先读 `docs/README.md` 选文档，目录职责看 `docs/development.md`，验证 `make ci`。
- 需要主动维护文档的错漏。

## 适用范围与事实源

以当前用户目标、有效协议和实际实现判断任务。[公司共同工作约定](/Users/jansen/src/liasece/OPC/organization/shared-guidance.md)提供通用方法，可按当前疑问参考；该绝对路径位于管理端 Mac，JL3 不默认有此路径。资料按会话需求和已有上下文选取，不设置文档阅读前置步骤；关键依据不可取得时说明影响，不猜测授权。

- 本文件只保存每次仓库任务都需要的稳定边界。具体实现、命令和版本以当前源码、`package.json`、
  锁文件及实际脚本为准，不在这里维护日期化测试数量、工具链补丁版本或生产现场快照。
- `ui/litellm-dashboard/AGENTS.md` 表达前端范围的工作方法和约束，可按问题定位；更近目录的规则只覆盖其作用域。
- 上游近期变更评估与对齐状态维护在 [docs/upstream-alignment.md](docs/upstream-alignment.md)；类似调查可从该记录定位已有尝试，状态从当前源码和验证结果核实。
- 生产部署、线上核验和故障恢复使用 `$deploy-litellm-ts`。生产拓扑与诊断信号只在该 Skill 的
  reference 中维护，不复制到根指令。

## 文档入口

按问题选取。每类问题只有一份主文档，其余位置只留一行引用，细节留在专题。

| 问题                                                             | 文档                                       |
| ---------------------------------------------------------------- | ------------------------------------------ |
| 为什么做、服务谁、什么算做对、能力边界与常见误解                 | [docs/product.md](docs/product.md)         |
| 目录职责与分层、关键逻辑入口、加功能改哪里、规范与门禁、选型理由 | [docs/development.md](docs/development.md) |
| 外部依赖、发布与回滚判断、日志与监控入口、按现象排查、运维事件   | [docs/operations.md](docs/operations.md)   |

专题细节仍由各专题维护，[docs/README.md](docs/README.md) 是一句话用途的文档地图。常用的有：订阅运行时 [docs/agent-guides/subscription-runtime.md](docs/agent-guides/subscription-runtime.md)、观测性与指标语义 [docs/observability.md](docs/observability.md)、隐私脱敏 [docs/privacy-redaction.md](docs/privacy-redaction.md)、上游对齐状态 [docs/upstream-alignment.md](docs/upstream-alignment.md)、功能清理判定 [docs/cleanup-candidates.md](docs/cleanup-candidates.md)、前端契约 [ui/litellm-dashboard/AGENTS.md](ui/litellm-dashboard/AGENTS.md)。

三份文档与专题不复制本文件的授权与协作规则；需要时引用本文件与公司共同工作约定。生产拓扑、部署命令与诊断阈值只在 `$deploy-litellm-ts` 的 reference 维护。

## 实时通知

- 面向 dashboard 的 WebSocket 对已成型数据只发资源更新通知（日志列表通道 `/spend/logs/ui/live` 即此形态）；进行中的日志详情与活动请求属于流式内容，可以携带正文，但结算帧只发完成信号（不带简化结果或完整详情），由客户端经 `/spend/logs/...` 重新取数。Session 时间线的初始快照与已结算事件仍属成型资源，待收敛为通知加分页拉取。
- 前端收到通知后经既有接口重新取数；通知可以合并、重复或丢失，断线重连后重新拉取当前视图。流式内容放进独立的临时状态，不与 API 快照混写，结束后以 API 结果对齐。
- Responses API 等外部协议入口不属于本条；新增面向 dashboard 的实时通道按[公司约定](/Users/jansen/src/liasece/OPC/organization/shared-guidance.md#实时通知与业务数据分离)设计。

## 订阅 Provider 运行时

订阅执行器在 LiteLLM 进程内运行，不再启动 Go 子进程、不维护 CPA 配置或插件管理面。七家 Provider（Codex、Claude、Kimi、Antigravity、xAI、CommandCode、OpenCode Go）共享 `src/subscriptions/native/` 的账号、调度与协议桥，各自在 `providers/` 实现上游协议、目录与额度。Provider 与原始上游模型 ID 分开持久化；订阅账号正文与有效性在 `LiteLLM_SubscriptionAccount`（`trashed_at` 决定是否参与调度），旧 auth 文件目录只在启动时一次性导入并保留为冷备份。

订阅账号表、旧 auth 文件冷备份、托管 CommandCode 账号与 OpenCode key 投影是运维边界；密钥不进日志或样例。服务监听不等待订阅运行时或远端价格快照，预热在监听后异步进行；数据库迁移、在途请求回收和路由装配仍在必要关键路径。

[订阅运行时专题](docs/agent-guides/subscription-runtime.md)提供请求链路、账号与排查方法；真实行为由当前 `src/subscriptions/native/`、`src/providers/SubscriptionProvider.ts` 和 `src/cliproxy/CliProxyEndpoints.ts` 表达。

## 工作判断

区分最新产品目标、仍需兑现的公共协议和费用/数据责任、当前实现与运行状态；代码说明现状，不能自动否定新需求。以 API 调用方、上游供应商、Proxy、费用与日志、Dashboard、数据库和运维的完整可观察结果判断方案。必要约束由类型、数据库或检查保证；不能用局部代码更短把兼容、迁移或恢复成本转给其他人。低风险任务无需形式化问卷，公共协议、费用、持久化和生产变更应说明影响、验证与恢复边界。

## 授权与安全边界

- 回答、解释、审查、规划或诊断请求只授权调查和报告，不授权修改代码或改变外部状态。
- 用户对 LiteLLM TS 问题修复给予持续部署授权：修复完成并通过与风险相称的必要验证后，应及时使用
  `$deploy-litellm-ts` 执行标准生产部署及本次问题的线上核验，不因缺少本轮重复部署指令而停在本地。
  此授权适用于该 Skill 的部署变更模式；用户明确要求只改代码、暂不部署或限定环境时，遵循当次限制。
- 功能实现、调整与修复默认包含生产部署：门禁通过后直接完成标准发布与线上核验，见
  “完成定义与部署闭环”。只有用户当轮明确限制（只改代码、暂不部署、限定环境）时才停在本地。
  回答、解释、审查、规划、状态检查和诊断仍只授权只读调查；发现问题不自动授权修复或部署。
- 发布门禁失败或出现超出授权范围的生产数据、基础设施、破坏性恢复等变化时，先诊断并报告具体阻塞，
  不绕过检查。交付时明确区分代码修复、实际部署与线上行为核验的结果；未部署时说明原因。
- `git commit`、push、生产数据写入、基础设施变更和破坏性操作分别需要用户明确授权；一种授权不
  自动包含另一种授权。
- 保留工作区中已有的 staged、unstaged 和 untracked 内容。不要擅自 `reset`、`restore`、`clean`、
  stash、暂存或提交。
- 不得在命令输出、日志摘要、截图、补丁或回复中展示密钥、数据库连接串、认证头或其他凭据。
- 可以自行提交。

## 工作区边界

- 本机 `~/src/jtllab/litellm-ts` 是唯一源码：读取、编辑、命令、生成和测试都在本机执行。过渡期 `/Users/jansen/jl3/src/jtllab/litellm-ts` 的 Samba 映射只读保留，不再作为工作目录，也不从它发起同步。
- JL3 `/root/var/src/jtllab/litellm-ts` 是构建与部署副本，只由本机 `~/bin/jl3-sync <本地仓库路径>` 单向增量进入，永不反向同步。`.git`、`node_modules`、`dist`、`ui/out`、`*.tsbuildinfo` 等排除项在远端保留，用于维持增量构建与部署缓存。
- 构建、部署与生产核验仍在 JL3 上执行；完成一次同步是部署的前置条件，但同步本身不等于部署授权，该入口也不等于生产容器。
- 首次连接或环境变化时核实远端副本与同步目标；容器或挂载不符时报告阻塞，不启动或替换容器。
- 已授权的开发任务可以在本机完成实现与门禁，并按需连接 JL3 做构建相关验证，不需要借用生产运维 Skill；只有生产状态查询或已授权部署才使用 deploy-litellm-ts。
- 平台依赖错配时先核对本机 Node 主版本与构建镜像是否一致，在对应侧重装依赖，不为绕过问题删除锁文件、依赖目录或放宽门禁。

## 验证与交付

- 从当前 `package.json` 选择与改动相称的命令。后端常用门禁为 `npm run typecheck`、相关 Jest、
  `npm run test:types` 和 `npm run lint`；`npm run build` 只在确实需要 `dist` 产物时运行，它要发射
  declaration/declarationMap/sourceMap，比类型检查慢数倍，发布构建也由 JL3 构建容器统一执行。
  Jest 走 `isolatedModules` 只转译不做类型检查，测试文件与 `tests/` 的类型由 `npm run test:types`
  覆盖，改动测试或新增文件时一并运行。不要把本文列举当成替代当前脚本的第二事实源。
- 门禁分两档，本机都要能跑：`make ci` 是快速档（lint、typecheck、单测、循环依赖、迁移登记、格式，
  约 10–30s），日常提交前跑；`make ci-full` 是全量档（快速档 + `test:types` + 前端 vue-tsc、Vitest、
  ESLint、Prettier，约 1–2 分钟），发布前、改前端或改测试类型时跑。两档由 `make help` 列出；前端四项
  与测试类型检查不再只存在于 CI 和部署脚本里，本地就能在提交前发现。
- 修改后至少运行 `git diff --check`，并运行能覆盖受影响行为的最小充分检查。高风险、跨模块或发布前
  改动应扩大到完整相关测试和 production build。
- 前端改动遵守 `ui/litellm-dashboard/AGENTS.md`，至少覆盖相关 ESLint、Vitest、TypeScript 检查、Prettier 和
  Vue/Vite production build；改动涉及浏览器语义时再跑 `npm run test:components`，它与 Vitest、vue-tsc 一起由 CI 的
  frontend/components 两个 job 执行。已知基线问题必须与本次回归分开说明，不能用放宽配置绕过。
- 必需检查失败时先诊断根因。若环境阻塞且不在当前授权范围内，保留现场并报告已验证、失败原因和
  未验证项；不得把未解释的失败或未执行的生产核验描述为通过。

## 完成定义与部署闭环

- 功能实现、调整与修复属于默认部署类改动：代码、相关门禁与生产部署构成同一次交付。只有标准部署
  成功、并完成该改动的线上可观察行为核验，任务才算完成；不要停在“本地通过、等待另行授权”。
- 本地或验证容器内的检查通过只是前置条件。单元测试、类型检查、`next build` 成功或压缩产物文本
  都不能替代生产页面、接口或真实日志上的核验。
- 部署入口、门禁范围与核验方式以 `$deploy-litellm-ts` 及其 reference 为准。部署失败时沿具体阶段
  继续定位、修复并复验，不因首次失败或重复确认而提前交付。
- 例外只有两种：用户当轮明确限制部署范围，或发布门禁失败且根因修复超出本次授权。出现例外时必须
  说明已完成的检查、未执行的部署与具体阻塞，不得把未部署或未核验描述为完成。
- 该定义同样约束子代理交付：未部署并核验的功能改动不能报告为已完成。

## 测试质量

- 只新增能够验证可观察行为、业务契约、重要逻辑分支或明确回归风险的测试。
- 不得为了形式上的“修改配测试”而添加仅重复静态配置或实现细节的断言，例如直接读取列定义，
  再断言一个已删除的列名不存在。
- 新增回归测试时，应能说明它在修复前为何失败、在修复后验证了什么真实行为；如果简单的展示配置
  变更没有值得自动化验证的行为，可以只运行现有相关测试、类型检查、构建及必要的页面验证。
- 不以测试数量或覆盖率数字代替测试价值；测试不应因无关重构或文案调整而频繁失败。

## 专用工作流

- 生产检查、部署或部署故障：使用 `$deploy-litellm-ts`，先区分只读诊断与已授权部署。
- 提交已暂存内容：仅在用户明确要求提交时使用 `$commit-staged-changes`；该 Skill 不授权 push 或部署。
