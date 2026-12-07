# Dashboard 前端契约

这份文档回答「Dashboard 前端的目录怎么分、页面怎么组织、界面约定从哪来、改动怎么验收」。它是前端实现契约的真源；`ui/litellm-dashboard/AGENTS.md` 只写这个目录的工作方式，[开发文档](development.md)写后端分层与全仓库门禁，[Vue 重写记录](frontend-vue-migration.md)保存迁移范围与历史验收证据。三者冲突时，当前代码说明现状，用户的最新决定说明意图，契约文档负责把两者对齐。

## 目录与分层

前端在 `ui/litellm-dashboard/`，是一个独立运行端，有自己的依赖、构建与类型检查。业务按域放在 `src/features/<业务域>/`，每个域内按职责分层：

| 目录      | 职责                                                   |
| --------- | ------------------------------------------------------ |
| `api`     | 请求构造、响应解析与错误映射                           |
| `data`    | 静态目录、缓存与常量数据                               |
| `logic`   | 纯派生值、规则与状态转换，可以单独测试                 |
| `stores`  | 异步状态、加载与错误，持有生命周期                     |
| `render`  | 图表与可视化所需的数据形状（没有可视化的域不设这一层） |
| `support` | 域内共享的类型与工具                                   |
| `ui`      | 组件：装配、交互与样式                                 |

`features/platform` 是与业务无关的界面层，提供表格、弹窗、筛选、图标等通用组件和交互逻辑；`features/application` 负责应用外壳、导航与页面装配。跨端共用的页面路径与模型家族标记放在仓库根 `src/shared/`，前后端读同一份定义。

## 页面与导航

侧边栏的每一项都是一个独立页面，有自己的路径，不是页面内的 `UiTabs`。同一业务区的多个页面共用一个组件文件，靠页面 id 决定当前显示哪一段；这样切分区时组件实例不重建，已经加载的数据、用量视图和日期范围都保留。

`PageRegistry` 按组件文件路径缓存异步组件，所以页面 id 变化不会换出新的包装组件。页面从 `currentPageKey` 取自己是谁，不要各自再解析一遍 URL。

新增一个分区页要同时改四处，缺一处就会表现为入口不可达、路径错乱或旧配置把新页面隐藏：

1. `src/features/application/data/NavigationData.ts` 增加一条带页面 id 的导航项。
2. `src/shared/WebUiPaths.ts` 的 `pathPages`（入站路径到页面 id）与 `pagePaths`（页面 id 到出站路径）各加一条。
3. `src/features/application/data/PageRegistry.ts` 把页面 id 指到同一个组件文件。
4. 分区逻辑（例如 `src/features/models/logic/ModelManagementSections.ts`）增加页面 id 到分区的映射。

拆分页面时沿用旧页面 id 作为 `enabled_ui_pages_internal_users` 的准入别名。否则老配置只放行了旧 id，新页面会全部被隐藏。

下线一个页面时同样四处收口：`NavigationData.ts`、`PageRegistry.ts` 与 `WebUiPaths.ts` 的 `pagePaths` 删掉；入站 `pathPages` 留一条指向活页面的别名（例如 `models/health` → `models`），让旧书签落在还有人维护的页面；查询形式的旧 id 加进 `src/features/application/logic/NavigationLogic.ts` 的 `retiredPageRedirects`；旧的 `?tab=` 值在分区逻辑里改指默认分区。只被该页面使用的组件、样式、Store 与逻辑测试一起删除；同一批数据在别处仍然可见的部分（例如 All Models 里的健康徽标还在用 `ModelHealthStore`）留在原处。后端管理端点不随页面删除，因为 API 调用方与配置仓库仍在用它们。

路径路由与 legacy `?page=...` 同时兼容，导航选中映射与后端静态路径共用 `src/shared/WebUiPaths.ts`。HTML 回退只覆盖页面路由，资源不存在必须返回 404；否则缺失的脚本或样式会拿到一整页 HTML，排查时看不出是资源本身不存在。

## 状态、生命周期与认证

组件只负责装配与交互，纯派生值用 computed 或纯函数表达。Store 管理异步数据、加载状态与错误状态，不依赖渲染器，这样同一份数据可以被多个页面和图表复用。

与网络、浏览器事件、计时器、订阅、流和图表实例同步的逻辑，都要有明确的初始化与销毁。切换筛选或翻页时要取消旧请求，否则过期响应会覆盖新状态，界面显示的内容与当前筛选条件对不上。

认证边界保持三条：HttpOnly session cookie 承载登录态，写请求走 CSRF 校验，推理请求显式使用虚拟密钥。截图、日志和示例里都不得出现真实凭据。

界面能做什么由服务端算，不在前端按角色名推断。`/auth/session` 返回 `can_create_key` 与 `can_modify_keys`，两者由后端 `AuthorizationGuard` 的同一组谓词计算，和真正拒绝请求的守卫是同一段判断；`KeyPermissionLogic` 只保留对象级核对（这个 key 属于哪个团队、归谁），不再有「哪些角色能建 key」的本地清单。新增一个受权限控制的操作时，先在守卫里加谓词、再由 session 下发，界面只读字段，不写角色字符串。

## 弹窗与分区组件

表单类弹窗复用 `src/features/platform/ui/` 的分区组件，不要为每个对话框重写边框与间距：`UiSectionCard` 提供标题、说明、右上角操作和底部开关条；`UiEntryCard` 是带序号的条目框，`primary` 变体强调首项；`UiSwitchRow` 是「左边说明、右边开关」的一行；`UiEntryRemove` 是条目右侧统一的移除按钮。

列表类配置（Fallback 目标、别名目标）都用这个结构表达顺序：序号即执行顺序，拖动把手 `UiDragHandle` 改序，键盘的 ↑/↓/Home/End 提供等价操作。不要在序号之外再摆一组上下箭头按钮，那样既占位置，也让两套排序入口容易不同步。

条目按场景二选一：弹窗里用 `UiEntryCard`，内联表单里用 `UiSortableRow`。两者共用 `UiSortableList` 的拖拽状态与落点高亮，所以拖拽手感一致。没有顺序语义的列表（时段、语义路由、缓存注入点）不要加这层交互，避免让读者误以为顺序有含义。

`UiDialog` 默认页脚的 OK 只在绑定了 `@ok` 时才有动作。表单自带提交按钮的弹窗要写 `:show-footer="false"`，让表单自己给出取消与提交（例如 Add Model、凭据创建、密钥创建），否则会出现一个点了没有反应的蓝色 OK。

抽屉与详情里的长文本只保留外层一个竖向滚动层：JSON 树、Metadata、上下游 Diff、消息正文、工具参数与返回原文都按内容定高，不设 `max-height` 加 `overflow-y: auto`。限高会让读者先在卡片里滚一段、再在抽屉里滚一段，而且没有滚动条时 Chromium 仍会把滚轮截在容器内。折叠动画用 `grid-template-rows` 在 `0fr` 与 `1fr` 之间过渡，不要用一个大数值的 `max-height`，否则正文超过这个数值就会被裁掉。需要左右滚动的代码块只设 `overflow-x`，并保留折行以外的原始排版。

## 时间范围筛选

后台表的时间范围筛选统一走 `src/features/platform/ui/UiTimeRangeFilter.vue` 与 `useTimeRangeFilter.ts`。预设、输入框和时间线只改草稿，按下 Apply 才提交一次查询，避免拖动时间线时连续打接口。

两端都用 `∞` 表示全部时间，此时不显示筛选 chip。每端是独立开区间，只有有限的一端会转成 ISO 字符串发给接口。

服务端分页表必须把 `after` / `before` 下推到查询和 `total`，不能只筛当前页，否则分页总数与页内行数会对不上。用户、密钥列表这类一次只接受一个时间窗口的接口，表格在切换时间列时要清掉其他列，避免 chip 显示的条件与实际请求不一致。新增时间列时要同步传 `presets: DATE_RANGE_PRESETS`，否则 30/90 天档会显示成 Custom。

## 图标、品牌与归组

图标统一用 `UiLucideIcon`，名字写 `GripVertical` 或 `GripVerticalIcon` 都可以：定义表由 lucide 生成、键名混用两种后缀，`resolveIconNodes` 负责统一解析。名字彻底写错时只会渲染一个空 `<svg>`，页面看起来像「什么都没画」，所以新增图标后要在页面上实际看一眼，当前没有自动化检查兜住这类错误。

模型列表的 Credentials 列按「可复用凭据 → 订阅 Provider → Manual」取值。订阅部署的账号由订阅运行时持有，没有 `litellm_credential_name`，这时要显示 Provider 品牌并链到该 Provider 的订阅账号页，不要退化成 “Manual”，否则读者会以为要在这条部署上手填密钥。逻辑在 `src/features/models/logic/ModelCredentialLogic.ts`，表格与手机卡片共用 `ModelCredentialCellComponent`。

品牌按模型名里的品牌词判定，名字开头优先，其次是名字中间。`anthropic/` 这类路径前缀只是协议兼容层，同一个前缀下可能跑着 vLLM 部署的千问，所以不能拿它当品牌兜底。新增品牌只改 `src/shared/ModelFamily.ts` 的词干表，前后端共用这一份定义。

列表里的品牌分组是分组优先于排序的：`ModelFamilyGrouping` 先按家族切段（未识别品牌排最前，其余按家族名排序），段内保留当前排序或服务端顺序。模型表、别名表和手机卡片都用 `ModelFamilyLabelComponent` 这一条家族带，不要各写一套分组逻辑。

## 图表

按日期分桶的图表必须覆盖所选范围的每一天。缺数据的日子交给 `padUsageRows` 补成 `__noData` 空行，图表画浅灰竖带并写 `No data`，连续的空日合并成一段只标一次，悬浮提示也写 `No data`。

不要用补 0 的方式表达「当天没有请求」。补 0 会让稀疏实体的折线真的贴到底部，读者分不清「没调用」和「调用了但没用量」，而这两种情况对应的排查方向完全不同。

## 表格

列宽只设下限，不设权重。`UiTableColumn` 给一个 `minWidth`，要求是表头单行放得下、常规内容不被截断；`UiTable` 在出现 `minWidth` 时切到 `computeUiTableColumnWidths`：容器更宽就按各列下限等比放大填满，更窄就保持下限、由外层横向滚动。要让某列更宽只调它的 `minWidth`，不要再加每列权重。

表头始终单行。列比文字窄时用省略号，而不是折行把表头撑高（见 `TableFilters.css`），所以长表头名要配得起它的下限，实在压不下去就换短名，例如把 `Model Access Group` 改成 `Access Group`。

一格要放多个数值时压成一行：用图标区分含义（例如 Costs 的 `ArrowDownToLine` 是输入、`ArrowUpFromLine` 是输出、`Database` 是缓存读取），数值紧跟图标，和日志的 Tokens 列同一套读法。不要用多行 “In: … / Out: …” 文本，窄列里它只会折行或被截断。

表格里表达「有序候选」用带序号的 chip，Fallbacks 表的候选列和别名的 Resolution 列都是这个形态，不要写成 “A → B → C” 的灰色句子。保护性开关（例如禁止递归）用带图标的 pill 加 tooltip 说明后果，不要用一整句灰字，否则读者要读完整句才知道这个开关会改变什么。

## 动效与静态资源

动效默认是不生效的：`src/features/platform/ui/styles/Foundation.css` 的 `*` 重置把 `animation-duration` 压到 1 毫秒、`animation-iteration-count` 压到 1，避免界面整体抖动。确实需要动画的元素要像 `.ui-spinner` 那样显式用 `!important` 取回时长与循环，并在 `prefers-reduced-motion: reduce` 下停用。光晕、呼吸这类提示性动效放在伪元素上，不要让承载信息的实心块自身淡入淡出。

入口 CSS 的链接带 `?b=<源码指纹>`。它是 `index.html` 里唯一长期同名的资源，内容不变时文件名也不变，边缘缓存如果在部署窗口里存下过一次 404，浏览器就会整页丢掉基础样式。改这个行为之前先读 `ui/litellm-dashboard/scripts/BuildRuntime.mjs` 里的说明。

## 验证与视觉证据

本目录的检查命令以 `ui/litellm-dashboard/package.json` 为准。修改后至少运行相关 Vitest、`npm run typecheck`、`npm run lint`、`npm run format:check`、`npm run build` 和 `git diff --check`；构建里包含的类型检查不能代替覆盖源码与测试的独立 typecheck。

表单校验、请求体映射、状态流转和错误码处理放在 Vitest 逻辑测试里（node 环境，`src/**/*.test.ts`）。浏览器语义当前没有自动化入口：2026-11-23 按用户要求移除了前端组件测试与 `test:components`，原生 dialog 的模态与焦点、剪贴板降级、图表指针命中、键盘与 aria 交互、滚动分页、流式增量改由人工验收。将来如果引入浏览器用例，只覆盖这些语义，不断言像素、字号、阴影、渐变等样式数值，也不复制已经由 Vitest 覆盖的 payload 断言。

前后截图要使用同一浏览器、视口、时区和合成数据，并保留原图、SHA、DOM、请求记录和实际构建指纹。Vite dev 环境的截图只能用于诊断，不能代表生产产物验收；也不要用占位页、遮罩或统一像素容差替代逐项核对。

`out` 在静态截图读取期间保持不变。`BuildRuntime` 会校验前后源码指纹，保留上一发布产物的客户端静态资源，并写入构建来源与资源清单，所以对比截图前要先确认两侧的构建指纹与资源清单一致。

## 迁移遗留与不可并存的实现

本次 Vue 迁移的范围、截图证据与发布门禁见 [Vue 重写记录](frontend-vue-migration.md)。迁移保留现有外观、响应式布局、URL、权限、认证和业务交互；验收例外必须有用户的明确决定。

当前运行时只有一套前端实现，不再引入 React、Next、TanStack Query 或另一套组件设计。现有视觉由本项目的 CSS 与 Vue 组件实现；复用的图标、算法和静态资源要保留来源与许可证，许可证文件与定义表放在使用它们的目录里。

旧 React 实现的对照源码与产物位于 `ui/litellm-dashboard-react-reference/`，只供调查和回退，不参与构建，也不作为实现依据。
