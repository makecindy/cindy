# 通用工程规范（不可约简判断）

> **读取时机**：新增测试、设计 IPC 风格、优化读取/缓存/轮询性能或落地 i18n 术语之前
> **适用路径**：按主题

（裸 `console.log`、`as IpcErrorCode`、手写 `[CODE]` 正则、SVG 动画、生产/单测 `nonBigintInode`、单测 `resetModules`/`realWaits`/`sourceReads`、`sendSync`、i18n key/术语门禁均已由 CI 机械阻断。）

- **IPC 风格取舍**：默认 `throwIpcError(validCode, msg)` + Renderer `extractIpcError`；仅当查询型 handler 失败后界面仍需结构化 fallback data 才能渲染时使用 `{ success: false, error, ...default }`。
- **测试价值与确定性**：经生产入口测可观察结果（不测源码字面量、不重复 happy path）；默认 `unit` 5 秒预算内用进程内 DI + `vi.useFakeTimers()` / 显式 Promise gate（禁止真假时钟混用、固定端口或裸短睡眠）；线上弱网/竞态故障优先沉淀为毫秒级假时钟确定性回归单测；跨平台宿主路径用 `path.join`/`path.resolve`，逻辑协议路径写明 `/` 契约。
- **数据读取与缓存判断**：单次用户动作复用同一份快照；读/轮询路径禁止写事务；不可见/卸载后停轮询（同时监听主进程窗口隐藏广播，不只看 `visibilityState`）；缓存按 `owner/revision/query/targetDevice` 隔离且有界；收到变化通知先过滤并合并突发刷新；跨页面/tooltip 复用的声明（如快捷键）优先单源注册表驱动。
- **术语与防冲突**：禁止用 `sed`/正则按术语表批量替换（同形异义须结合英文源与语境）；中文变体按书写体系命名（简体中文/繁体中文，不按地区）；新增多 PR 登记表采用「一文件一项」或按键排序，避免共享追加点。
- **同源多译报告**：`pnpm check:same-source` 用简中和英文一起判定同源，列出各模块译法的分歧；各复数形式分开比较。默认只报告，分歧需结合语境复核，不要求统一；`pnpm check:same-source --strict` 在发现分歧时返回失败。桌面按运行时规则合入云端文案，通用文案优先；不统计文言变体。
