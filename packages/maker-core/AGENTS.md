# maker-core 入口

继承根 [AGENTS.md](../../AGENTS.md)。跨引擎改动须以 `EngineKind` 穷举（`matchEngineKind`），确保 `'acp'` 显式处理或 fail-closed，不隐式回落 `'claude-code'`。
