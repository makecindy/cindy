# 通用工程规范（不可约简判断）

> **读取时机**：新增测试、设计 IPC 风格、优化读取/缓存/轮询性能或落地 i18n 术语之前
> **适用路径**：按主题

（裸 `console.log`、`as IpcErrorCode`、手写 `[CODE]` 正则、SVG 动画、生产/单测 `nonBigintInode`、单测 `resetModules`/`realWaits`/`sourceReads`、`sendSync`、i18n key/术语门禁均已由 CI 机械阻断。）

| 事实来源 | 职责 |
| --- | --- |
| [`apps/desktop/src/main/utils/errorChain.ts`](../../apps/desktop/src/main/utils/errorChain.ts) | `describeErrorChain` 格式化 `cause`、`code` 与 `AggregateError` 分支 |
| [`apps/desktop/src/main/requestErrorMessage.ts`](../../apps/desktop/src/main/requestErrorMessage.ts) | 请求错误格式化，含 `SyntaxError`、URL 和长度处理 |

## 1. 日志

问题确认后只清理过程性的临时 `debug`/`trace`，保留失败路径记录根因的日志。禁止把 `Error` 拍扁为裸 `err.message` 写入日志，否则会丢失 `cause`、`code`/`errno` 与 `AggregateError` 分支。错误摘要须脱敏、去换行并限制长度，只保留可安全记录的诊断信息。

1. 网络超时或断连、HTTP 4xx/5xx、权限或校验失败等常见外部失败只记单行安全摘要，禁止记录完整 `stack`。其余失败中，仅普通上下文的 `INTERNAL` 或未预期编程异常可在同一条日志附脱敏堆栈。
2. 一次操作由一个责任点记录失败，按 §2 判断责任归属，避免逐层重复记录。
3. 可选文件的 `ENOENT`、主动 `AbortError`、正常取消和探活等预期内分支豁免 `warn`/`error`，在分支处注释说明或用 `debug` 说明。
4. 高频轮询、心跳和断网重连按状态跳变记录。首次失败用 `warn` 记单行安全摘要，持续同类失败抑制或按周期汇总，恢复时用 `info`。

## 2. IPC 错误协议

**对外收敛、对内保真。** 跨 IPC 的错误信息只传受控错误码与用户文案。默认 `throwIpcError(validCode, msg)` + Renderer `extractIpcError`。仅当查询型 handler 失败后界面仍需结构化 fallback data 才能渲染时使用 `{ success: false, error, ...default }`。

- **记录责任点**。消化或降级底层异常（如返回 `{ ok: false }` 或 fallback）、转换成丢失根因的受控错误（如 `INTERNAL`、`SSH_EXEC_FAILED`）时，由该边界在转换前按上下文写一条 `warn`/`error` 本机日志，并遵守 §1 的豁免与节流。禁止无痕裸 `catch {}` 吞错重抛，禁止以打包版不落盘的 `debug` 替代失败日志。普通上下文中间层只保留 `{ cause }` 重抛且上层明确负责记录时，由上层记一次。
- **普通上下文**。在责任点记单行安全摘要，附失败阶段与非敏感上下文。路径经 `maskPath` 后仅保留非敏感片段，URL 只保留 origin。
- **敏感上下文**。认证或凭证、含密 RPC 响应、用户或第三方正文、可能引用正文的 JSON `SyntaxError` 等，只允许记固定操作名、失败阶段与受控诊断码。严禁直接落盘原始 `cause`、`message`、`stack` 或任意非对象抛值，也不得把这些值附到可能逃逸至外层的异常上（例如进入已允许上报的 `process` 或 `lifecycle` 日志）。

## 其他工程规范

- **测试价值与确定性**：经生产入口测可观察结果（不测源码字面量、不重复 happy path）；默认 `unit` 5 秒预算内用进程内 DI + `vi.useFakeTimers()` / 显式 Promise gate（禁止真假时钟混用、固定端口或裸短睡眠）；线上弱网/竞态故障优先沉淀为毫秒级假时钟确定性回归单测；跨平台宿主路径用 `path.join`/`path.resolve`，逻辑协议路径写明 `/` 契约。
- **数据读取与缓存判断**：单次用户动作复用同一份快照；读/轮询路径禁止写事务；不可见/卸载后停轮询（同时监听主进程窗口隐藏广播，不只看 `visibilityState`）；缓存按 `owner/revision/query/targetDevice` 隔离且有界；收到变化通知先过滤并合并突发刷新；跨页面/tooltip 复用的声明（如快捷键）优先单源注册表驱动。
- **同源多译报告**：`pnpm check:same-source` 用简中和英文一起判定同源，列出各模块译法的分歧；各复数形式分开比较。默认只报告，分歧需结合语境复核，不要求统一；`pnpm check:same-source --strict` 在发现分歧时返回失败。桌面按运行时规则合入云端文案，通用文案优先；不统计文言变体。
- **术语与防冲突**：禁止用 `sed`/正则按术语表批量替换（同形异义须结合英文源与语境）；中文变体按书写体系命名（简体中文/繁体中文，不按地区）；新增多 PR 登记表采用「一文件一项」或按键排序，避免共享追加点。

## Review 清单

1. 日志清理仅移除过程性临时日志。失败日志保留可安全记录的根因，符合单行摘要、堆栈范围、预期分支豁免和高频状态跳变节流要求。
2. 跨 IPC 错误只暴露受控码和用户文案。转换前由单一责任点记录，普通上下文保留失败阶段和脱敏摘要，敏感上下文只留固定操作名、阶段和受控诊断码，原始异常不得落盘或逃逸。
