# maker-core 与 Agent 行为边界

> **读取时机**：修改 `packages/maker-core/**` 或进入模型 system 段的提示词之前
> **适用路径**：`packages/maker-core/**`、`apps/desktop/src/main/maker-host/*prompt*.md`

确定性流程与权限边界由代码保证，模型只做需要推理的决策；修改进入 system 段的提示词须核对 prompt cache 稳定性并先向用户说明风险。
