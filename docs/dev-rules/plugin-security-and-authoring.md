# 插件运行时安全与存量兼容（红线）

> **读取时机**：修改 `.cindy` 插件运行时、沙箱、权限、receipt、manifest 或安装布局之前
> **适用路径**：`apps/desktop/src/main/cindy-brain/**`、`apps/desktop/src/main/plugin-*/**`、`packages/plugin-protocol/**`

- **存量插件兼容 = P0**：用户升级后什么都不做，已装/已批准/已启用插件必须照旧可用。新增字段/校验必须提供旧 receipt backfill 迁移与旧布局 fixture 升级测试，不得把“老数据缺新字段”当篡改拒绝。
- 新增运行时插件能力须为跨 Harness 基准能力并进权限投影；改插件基座的 PR 须白名单放行人明确 Approve。
