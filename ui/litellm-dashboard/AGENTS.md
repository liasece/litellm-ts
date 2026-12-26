# Dashboard 前端

`ui/litellm-dashboard/` 是 LiteLLM TS 的 Dashboard，一个独立运行端：有自己的依赖、构建与类型检查。本文件说明这个目录的工作方式；根目录 `AGENTS.md` 的环境、授权、保护已有修改、部署与线上核验约定继续适用。

## 目录与分层

浏览器从 `src/runtime/main.ts` 启动。相对 `src/`，`features/application` 装配外壳、导航和页面，`features/platform` 提供与业务无关的界面能力。跨端路径和模型家族标记在仓库根 `src/shared/`。

业务按 `src/features/<业务域>/` 组织。

| 目录      | 负责什么                             |
| --------- | ------------------------------------ |
| `api`     | 私有协议适配和校验，只供 `data` 使用 |
| `data`    | 远程读写、请求生命周期与服务端事实   |
| `logic`   | 纯派生、规则和状态转换               |
| `stores`  | 用户选择、草稿、反馈与页面生命周期   |
| `render`  | 可视化所需的数据形状，按需设置       |
| `support` | 域内共享类型与工具                   |
| `ui`      | 组件装配、交互和样式                 |

组件和 Store 通过具名数据操作取数，旧响应不能覆盖新草稿或替用户换页。见[跨端架构](../../docs/development.md#架构边界与验证)和[前端契约](../../docs/dashboard-ui-contracts.md#目录与分层)。

## 页面模型

每个侧边栏导航项有独立页面与路径，同组页面共用一个组件文件，按页面 id 切换分区。页面 id 和路径都是兼容契约。

- 变更时按[页面与导航](../../docs/dashboard-ui-contracts.md#页面与导航)同步导航、根目录 `src/shared/WebUiPaths.ts` 的双向映射、页面注册和分区逻辑。
- 拆分时沿用旧页面 id 作为 `enabled_ui_pages_internal_users` 的准入别名，避免旧配置隐藏新页面。
- 下线时保留旧路径、旧标识和旧分区到有效页面的跳转。例如 2026 年 11 月 19 日[下线独立健康页](../../docs/cleanup-candidates.md#2026-11-19-dashboard-页面精简)后，旧 `models/health` 转到 `models`，健康信息仍在模型列表。

## 开发流程

1. 先确认页面和分层。组件只做装配与交互，派生值用计算属性或纯函数。Store 管用户意图、反馈与页面生命周期，不依赖渲染器。
2. 与网络、浏览器事件、计时器、订阅、流和图表实例同步的逻辑，都要有明确的初始化和销毁，并取消过期请求，避免旧响应覆盖新状态。
3. 认证边界保持 HttpOnly session cookie、写请求 CSRF 和显式虚拟密钥推理；凭据不进截图、日志与示例。
4. [2026 年 11 月 8 日面板迁移](../../docs/frontend-vue-migration.md)后沿用现有 Vue 入口。旧 React/Next 实现只读对照，不随镜像交付。无后端支撑的入口已清理。不引入第二套技术栈、状态库或组件设计。

## 验证与交付

- 仓库根 `make ci-full` 含以下面板检查，同版同环境可复用。仅排查单项或补缺时，在本目录按 [package.json](package.json) 运行对应命令。
    - 架构和相关用例用 `npm run check:architecture`、`npm run test`。
    - 类型、静态和格式分别用 `npm run typecheck`、`npm run lint`、`npm run format:check`。
- 另跑 `npm run build` 和 `git diff --check`。发布按根指引核对输入、暂存差异与两端构建。
- 构建包含类型检查，但不能代替覆盖源码与测试的独立 typecheck。不得用 `as any`、`@ts-ignore`、放宽 tsconfig 或关闭 ESLint 规则掩盖问题。
- 2026 年 11 月 23 日已移除前端组件测试和 `test:components`。涉及原生模态与焦点、剪贴板降级、图表命中、键盘与无障碍、滚动分页或流式增量时，仍须在浏览器人工验收。后续自动化只验交互语义，不断言像素或样式数值。
- 截图与视觉证据的规范、`out` 目录和构建指纹的关系见[前端契约](../../docs/dashboard-ui-contracts.md#验证与视觉证据)。

## 名词概念

- 分区页：侧边栏的一个导航项与它对应的独立路径。同一业务的多个分区共用一个组件文件，页面 id 决定当前显示哪一段。
- 页面 id：稳定的内部标识，同时用于路径映射、旧配置准入和旧链接重定向；它和 URL 路径分开维护。
- Store 管理用户意图、反馈和页面生命周期，通过具名数据操作读写。请求与服务端事实归数据层。
- 平台层：`features/platform` 提供的通用界面与交互组件，业务页组合它们，不复制一套。
