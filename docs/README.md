# Docs 规范索引

安装、接入模型、用手机连接电脑，请从 [Cindy 中国版用户文档](https://cindy.cn/docs/) 或 [国际版用户文档](https://cindy.app/docs/) 开始。

本索引用于发现 `docs/` 下仍保留的产品规则、设计规则、开发规则、运维与合规文档。

**状态含义**：`authoritative` = 权威、对治理模块有约束力；`参考` = 设计 / 记录 / spike，非约束、仅供背景参考（不区分是否完成，要看正文）。

| 文档 | 类型 | 状态 | 治理/相关代码 | owner |
|---|---|---|---|---|
| [README.md](./README.md) | 索引 | — | `docs/` 文档目录 | — |
| [faq.md](./faq.md) · [faq.zh-CN.md](./faq.zh-CN.md) | 常见问题 | 参考 | 面向用户的问答，含与 Codex、T3 Code、Orca 等工具的对比、来源与核对日期；竞品信息需定期复核。README 只链接此文，不放竞品对比 | — |
| [privacy-and-telemetry.md](./privacy-and-telemetry.md) · [privacy-and-telemetry.zh-CN.md](./privacy-and-telemetry.zh-CN.md) | 隐私说明 | authoritative | 使用统计、心跳、日志上传与源码构建行为的完整公开说明（根 README 只留摘要） | — |
| [offline-buddy-setup.md](./offline-buddy-setup.md) · [offline-buddy-setup.zh-CN.md](./offline-buddy-setup.zh-CN.md) | 使用说明 | 参考 | 跳过登录与离线建立伙伴的边界 | — |
| [native-plugins-troubleshooting.md](./native-plugins-troubleshooting.md) | 排障说明 | 参考 | Desktop 原生插件、Skill 与 Cindy 插件的加载核对 | — |
| [product-rules/README.md](./product-rules/README.md) | 产品规则索引 | authoritative | Cindy 产品行为、体验与边界 | — |
| [core-product-principles.md](./product-rules/core-product-principles.md) | 产品原则 | authoritative | Cindy Core、Agent、Skill、插件与多端产品边界 | — |
| [im-message-presentation.md](./product-rules/im-message-presentation.md) | 产品契约 | authoritative | IM 入站上下文、快照计数与 App 完成提醒 | — |
| [goal-mode.md](./product-rules/goal-mode.md) | 产品契约 | authoritative | 目标运行中的补充消息、停止与手机 `/goal` | — |
| [plugin-engines-and-models.md](./product-rules/plugin-engines-and-models.md) | 产品契约 | authoritative | 插件执行引擎（ACP）、插件路由模型与插件任务选模的边界与能力台账 | — |
| [design-rules/README.md](./design-rules/README.md) | 设计规则索引 | authoritative | Cindy UI 视觉、交互与内容设计 | — |
| [design-rules/DESIGN.md](design-rules/DESIGN.md) | 设计规范 | authoritative | Desktop 与 Mobile 的视觉语言、Token、组件和交互约定 | — |
| [dev-rules/README.md](./dev-rules/README.md) | 开发规则索引 | authoritative | Cindy 客户端工程规则 | — |
| [DSH harness 接入计划](./plans/dsh-harness-integration.md) | 接入提案与证据入口 | 参考 | 第四种 Agent 的现状、F0–F11 依赖与验收条件；尚未实现 | — |
| [远程使用的电脑：按需了解情况与负载收尾](./plans/machine-management-design.md) | 设计草稿 | 参考 | 按需查看机器负载、进程归属与收尾规则、项目声明 `.cindy/resources.json`；尚未实现 | — |
| [environment-setup.md](./dev-rules/environment-setup.md) | 开发环境 | authoritative | 公共依赖、submodule 与首次安装 | — |
| [model-catalog-maintenance.md](./dev-rules/model-catalog-maintenance.md) | 模型配置与下发入口 | authoritative | 架构、配置层级、修改位置、代码导航与发布验收 | — |
| [model-metadata-precedence.md](./product-rules/model-metadata-precedence.md) | 模型资料合同 | authoritative | 继承、用户覆盖、多账号与成员语义 | — |
| [local-model-selection.md](./product-rules/local-model-selection.md) | 本地模型规则 | authoritative | 包装、硬件、候选和推荐 | — |
| [model-registry-v4-media.md](./model-registry-v4-media.md) | 媒体模型合同 | authoritative | 全类型资料与发布兼容条件 | — |
| [model-catalog-runtime.md](./dev-rules/model-catalog-runtime.md) | 模型运行细则 | authoritative | 窗口、压缩、原生缓存与显示 | — |
| [model-catalog.md](./examples/model-catalog.md) | 模型配置示例 | 参考 | 可校验的最小配置和维护场景 | — |
| [model-catalog-history.md](./model-catalog-history.md) | 模型历史记录 | 参考 | 旧型号取舍与迁移记录，不代表当前发布状态 | — |
| [desktop-development.md](./dev-rules/desktop-development.md) | Desktop 开发规则 | authoritative | Desktop 启动、重启与验证 | — |
| [electron-security-and-process-boundaries.md](./dev-rules/electron-security-and-process-boundaries.md) | Electron 安全规则 | authoritative | Renderer、preload、BrowserWindow、WebView、IPC、CSP 与进程边界 | — |
| [credentials-and-local-storage.md](./dev-rules/credentials-and-local-storage.md) | 本地数据安全规则 | authoritative | 凭证、用户持久数据、临时文件与测试目录 | — |
| [media-storage-and-protocols.md](./dev-rules/media-storage-and-protocols.md) | 媒体存储规则 | authoritative | Desktop 媒体入库、协议、引用与回收 | — |
| [database-and-migrations.md](./dev-rules/database-and-migrations.md) | 数据库规则 | authoritative | Desktop SQLite schema、migration、companion 与运行期访问 | — |
| [mobile-development.md](./dev-rules/mobile-development.md) | Mobile 开发规则 | authoritative | Mobile 模拟器、验证与专项入口 | — |
| [orca-team-architecture.md](./dev-rules/orca-team-architecture.md) | 契约/规范 | authoritative | `apps/desktop` 的 `maker-ipc/orca*` 服务 + `mcp-integrations` codex MCP、`packages/lizi-mcps` 的 `orca`、`packages/orca-workflow`、`packages/maker-core` 的 codex MCP context | — |
| [maker-core-and-agent-behavior.md](./dev-rules/maker-core-and-agent-behavior.md) | maker-core 规则 | authoritative | `packages/maker-core` 的 Agent 编排、prompt 组装、translator、model 映射、缓存率/性能/准确性指标与 system prompt 门禁 | — |
| [acp-plugin-harness.md](./dev-rules/acp-plugin-harness.md) | ACP 引擎规则 | authoritative | ACP 插件执行引擎与插件模型的类型、准入、进程、协议扩展、防回落不变量与回归入口 | — |
| [plugin-security-and-authoring.md](./dev-rules/plugin-security-and-authoring.md) | 插件安全规则 | authoritative | 插件（`.cindy`）运行时沙箱、直接能力声明、网络/凭证/资源交接、存量插件向下兼容与无感升级、作者契约与编写手册同步 | — |
| [host-capabilities-plan.md](./host-capabilities-plan.md) | 架构规划与准入规范 | authoritative | 宿主能力逐步放开（界面全可改、信息全可取）的整体分层架构、三级作用域、能力协商、通道收口、五问准入闸与分阶段路线 | — |
| [cindy-updater.md](./dev-rules/cindy-updater.md) | 更新器规则 | authoritative | 客户端自动更新链路（`cindy-updater` + Electron 更新服务）的 owner 确认门禁 | — |
| [engineering-conventions.md](./dev-rules/engineering-conventions.md) | 通用工程规范 | authoritative | Desktop 日志、IPC 错误协议、main 侧测试、跨平台双端兼容与 UI 文案 i18n | — |
| [log-upload-and-redaction.md](./dev-rules/log-upload-and-redaction.md) | 日志上报规则 | authoritative | 客户端日志采集/脱敏/上报：记录边界不变量、来源白名单方向、标记代次与原子清除、区域绑定与崩溃时序 | — |
| [protocol-compatibility.md](./dev-rules/protocol-compatibility.md) | 跨端协议规则 | authoritative | 两仓本地协议包、device-link relay 层与 wire protocol 兼容 | — |
| [architecture-invariants.md](./dev-rules/architecture-invariants.md) | 架构原则与不变量 | authoritative | 能力与界面解耦、多端事实、用户偏好、main 静态依赖与布局树 | — |
| [configuration-and-overrides.md](./dev-rules/configuration-and-overrides.md) | 配置契约 | authoritative | 配置可见性分层、默认值+override 分离、迁移与恢复默认语义 | — |
| [remote-and-mobile-adaptation.md](./dev-rules/remote-and-mobile-adaptation.md) | 远程/手机版门禁 | authoritative | SSH 远程工作区、device-link allowlist、`apps/mobile` 入口与功能类 PR 三选一门禁 | — |
| [development-workflow.md](./dev-rules/development-workflow.md) | 开发工作流 | authoritative | worktree dogfooding 契约、提 PR/直推 main 门禁、Review P0/P1/P2 口径、项目知识归属 | — |
| [plugin-setup-runtime.md](./plugin-setup-runtime.md) | 技术设计 | 参考 | `ghost_list` / `ghost_info` / `ghost_call` 插件配置前置检查、Ask-shell Setup 卡片、配置变更回调与原调用恢复 | — |
| [remote-plugin-oauth.md](./remote-plugin-oauth.md) | 客户端契约 | 参考 | 远程设备插件 OAuth 事务、Desktop 回调桥、任务授权指引及兼容边界 | — |
| [desktop-login-hosted-callback.md](./desktop-login-hosted-callback.md) | 跨仓契约 | 参考 | Desktop 系统浏览器登录的托管回调链路：auth-server 路由契约、结果页模板交付、灰度开关与回滚 | — |
| [auth-realm-routing.md](./auth-realm-routing.md) | 跨仓契约 | 参考 | 组织 SSO 双区域发现、会话区域持久化与 token 消费端点路由 | — |
| [client-log-upload-requirements.md](./client-log-upload-requirements.md) | 需求文档 | 参考 | Desktop 客户端日志上报（手动 + 崩溃自动）的目标、数据边界、同意闸与可靠性要求 | — |
| [client-log-upload-implementation-plan.md](./client-log-upload-implementation-plan.md) | 实现方案 | 参考 | 上述需求的落地方案：模块布局、四层收窄管道、定位读取与锚点裁剪、标记代次、分期 | — |
| [legal/README.md](./legal/README.md) | 法律/合规索引 | authoritative | 法律合规资料归档边界与固定路径例外 | — |
| [legal/notices/README.md](./legal/notices/README.md) | 第三方许可/SBOM | generated | `pnpm licenses:generate`、Desktop/Mobile 随包声明 | — |
