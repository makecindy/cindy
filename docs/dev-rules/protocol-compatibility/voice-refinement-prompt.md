# 托管听写润色提示词兼容

> **读取时机**：修改默认听写润色正文或 `scripts/check-voice-refinement-compat.mjs` 之前
> **适用路径**：`packages/voice-input-core/src/DictationRefiner.ts`、`scripts/check-voice-refinement-compat.mjs`

默认润色提示词受服务端兼容约束，改动须保持 `pnpm exec vite-node scripts/check-voice-refinement-compat.mjs` 通过。
