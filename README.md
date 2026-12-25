# LiteLLM TS

内部统一模型网关和管理面板。网关负责协议兼容、上游调度、计量与审计，并托管浏览器管理面板。两端各有依赖和构建，随同一服务发布。

- [架构、目录落点与验证命令](docs/development.md#架构边界与验证)涵盖服务装配、数据访问、共享界面和门禁。
- [前端契约](docs/dashboard-ui-contracts.md)说明功能目录、页面注册、布局和交互验收。
- [产品边界](docs/product.md)、[运维手册](docs/operations.md)及[文档地图](docs/README.md)分别介绍业务、发布和专题。
- [智能体协作入口](AGENTS.md)规定工作区、发布权限和安全边界。

在根目录和 `ui/litellm-dashboard` 分别按锁文件安装依赖。日常运行 `make ci`，发布前运行 `make ci-full` 和两端的生产构建。生产操作遵循运维手册。
