# 插件运行时安全与存量兼容（红线）

> **读取时机**：修改 `.cindy` 插件运行时、沙箱、权限、receipt、manifest 或安装布局之前
> **适用路径**：`apps/desktop/src/main/cindy-brain/**`、`apps/desktop/src/main/plugin-*/**`、`packages/plugin-protocol/**`

- **存量插件兼容 = P0**：用户升级后什么都不做，已装/已批准/已启用插件必须照旧可用。新增字段/校验必须提供旧 receipt backfill 迁移与旧布局 fixture 升级测试，不得把“老数据缺新字段”当篡改拒绝。
- 新增运行时插件能力须为跨 Harness 基准能力并进权限投影；改插件基座的 PR 须白名单放行人明确 Approve。
- 插件宿主工具的批准凭据（receipt）须当次读盘校验，优先读目标实例。跨 `await`、执行写入或变更、返回结果及延迟投递时均重新读盘，校验不通过即拒绝。只可在同一无 `await` 的同步段内复用已验明的凭据；禁止跨调用缓存或以 mtime 替代校验。
