# maker-core 与 Agent 行为边界

> **读取时机**：修改 `packages/maker-core/**` 或进入模型 system 段的提示词之前
> **适用路径**：`packages/maker-core/**`、`apps/desktop/src/main/maker-host/*prompt*.md`

确定性流程与权限边界由代码保证，模型只做需要推理的决策；修改进入 system 段的提示词须核对 prompt cache 稳定性并先向用户说明风险。

**重复工具调用复核**：辅助模型在后台复核，Agent 不暂停；模型回答 STOP 时中断，CONTINUE 时给予 20 次普通结果的宽限。复核缺席、无候选、失败、超时或回答无效时，仅当调度工具连续四次以相同参数收到相同的结构化 `INVALID_ARGS` 拒绝才中断；成功轮询、截图与可恢复错误仍有宽限。每个 turn 最多复核三次（Claude Code 子代理共享），用尽后按复核缺席处理，硬上限仍有效。日志 `outcome` 记录模型判断、失败或跳过原因，`decision` 记录守卫动作。
