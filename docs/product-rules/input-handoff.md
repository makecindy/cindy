# 代输入与续接

> **读取时机**：修改代输入卡、宿主读页与执行、终端 askpass 或表单值传递之前
> **适用路径**：`apps/desktop/src/main/input-handoff/**`、`apps/desktop/src/renderer/features/input-handoff/**`、`apps/mobile/src/inputHandoff/**`、`packages/device-link/src/**/inputHandoff*`

只有提供工具的电脑是 Mac 时，Pi、Claude Code 和 Codex 才提供 `request_input_handoff`；Windows 和 Linux 不提供此工具。

登录或秘密字段出现时，先暂停 Agent 对该页面的读取，再交给用户；填写值只交宿主执行，不经模型。交还不等于成功，Agent 接着核对结果。

从 IM 发起的代输入结束后，若原去向仍有效，回复回到原聊天和话题；从 Cindy 发起或被 Cindy 的新派发／插话接管则留在 Cindy。实现与边界见 [IM 轮次与续接回传](../dev-rules/im-turn-flow.md)。
