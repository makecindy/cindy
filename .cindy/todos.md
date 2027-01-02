# 待办清单

> 来源：代码中的 TODO/FIXME、docs 中的后续计划与近期改动。更新于 2026-12-28。

## 近期改动

- [ ] 完成会话内搜索召回（current-session recall）的落地与验证：`recall_current_session` 工具注册、可见文本提取（仅展示文本块）、按 AND 语义匹配、纯文本摘要输出，并跑通相关测试
- [ ] 复核会话检索改动涉及的文件（`searchSessionsCore`、`cjkSeg`、`cindy_memoryMcpServer`、`types`）与 Host 记忆搜索测试（`apps/host/src/agent/memory.test.mjs`）后提交

## 搜索与 Host

- [ ] Host 侧按消息维度的用量/统计明细仍依赖 windowed reader（`apps/host/src/main.ts` 中的 host TODO）

## 架构演进

- [ ] 实现 `profile-registry.sqlite` 的 Registry SQLite 适配器（当前仅有纯模型 `profileRegistryModel.ts`，尚未接入运行时）
- [ ] 建立独立的 Profile Context、Runtime Lease 与旁路文件边界，再考虑新增业务表或批量 migration
- [ ] 将当前账号库中的 `device_link_ownership` 租约迁移到 Registry / broker（保留旧表兼容期）
- [ ] 完成 Chat 投影后续逻辑模型设计（`chat_namespaces`、`chat_actors`、`chat_conversations`、`chat_members` 等，见 `docs/dev-rules/multi-account-database-architecture.md` §11.2）
- [ ] 设计令牌后续：DS-9 消费现有链路，Mobile 端独立接管（`packages/design-tokens`）

## 个人版构建

- [ ] 正式打包产物验收
- [ ] 完整真实双版本交接演练（含独立 checkout 与独立应用身份）
- [ ] 执行文件删除的清理流程
- [ ] 证书身份迁移
- [ ] 本地补丁收拢到 PR 后，确认远端 PR 最终内容包含所需修复，并从源配置移除对应的 `app.localRefs`
