# Cindy 原生鸿蒙手机端

先读[根级规则](../../AGENTS.md)和[鸿蒙开发与验收](../../docs/dev-rules/harmony-development.md)。按改动路径运行 `pnpm rules:for <路径>`。

- 应用入口在 `entry/src/main/ets/EntryAbility.ets`，ArkUI 页面在 `pages/`，账号、连接与任务状态在 `services/`。共享契约从仓库源码生成，修改原始输入后重建。
- 检查页面结构时从 Android 的同一用户操作进入。验收记录区分测试对端、真实电脑、模拟器和签名真机。[各阶段验收](docs/v1-milestones.md#跨阶段待办)
- 涉及系统权限、随包资源或最低系统时，按[发行准备清单](docs/m4-readiness.md)复核最终 HAP。
