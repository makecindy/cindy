# 任务导入 `session-import`（Remote Resource，2026-10-30；v2 扩展来源，2026-12）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

新增隐藏集合 `session-import`（resourceKind `import`），只对声明 client primitive `session-import` 的控制端返回内容，
旧控制端拿到 `UNSUPPORTED_CAPABILITY`，电脑详情页的入口只在新版手机出现。资源 `scan` / `scan:force` 返回可导入的任务：
key、来源、标题、分组名（不含路径，分组键是不透明摘要）、时间、大小与状态位；`job:<requestId>` / `job:latest` 返回导入进度与
逐项结果。动作 `import`（`input.keys`，最多 400 个）开始导入并以 `navigate` 指向对应 job；`cancel`（`input.requestId`）停止。
文件路径、来源内部定位信息不出电脑；原文件夹不存在的任务只能在电脑上选新文件夹。桌面、手机与 Agent 同时发起时，
已在另一次导入里排队或进行中的条目不会重复导入。不改 relay 帧、服务端 schema 或 Mobile 原生配置，自建中转无需适配。

## 扩展来源与插件引擎续做兼容（`session-import-sources-v2`）

- 支持的外部工具来源从首批 11 个（`claude`, `codex`, `pi`, `gemini`, `cursor`, `opencode`, `windsurf`, `qwen`, `kimi`, `workbuddy`, `deepseek`）扩展到 21 个（新增 `antigravity`, `copilot`, `cline`, `roocode`, `kilocode`, `goose`, `amp`, `t3`, `orca`, `paseo`），导入结果的续做引擎 `harness` 亦允许插件引擎 `'acp'` 并附带可选 `harnessLabel` 展示名。
- 已发布旧版手机的 `ImportSourceMarkNative` 会直接索引 `IMPORT_SOURCE_MARKS[source]`，缺少回退图标，收到新增来源会崩溃。因此工作端仅在控制端声明 `session-import-sources-v2` 时返回扩展来源与 `'acp'` / `harnessLabel`；未声明该 primitive 的旧控制端仅收到首批 11 个来源，且 `job` 中的 `'acp'` harness 降级为 `'cc'`，保证严格向后兼容。
- 新版手机读取资源和调用导入动作时都声明 `['session-import', 'session-import-sources-v2']`；动作回包和后续进度读取返回同样完整的来源与续做引擎。未知来源由 `FALLBACK_IMPORT_SOURCE_MARK` 兜底。
