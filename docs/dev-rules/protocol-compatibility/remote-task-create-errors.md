# 同账号远程创建任务的引擎拒绝原因

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这项能力的协议约定。

云主机收到 `maker:create-session` 时先按原有规则判断能否创建。无法创建且确认当前引擎图没有可用引擎时，
在原有 `PRECONDITION_FAILED` 消息里以 `binary_not_ready:` 开头。若云主机启动时已经明确发现选定的 Pi 版本
不可用，则在相同信封内使用 `pi_selection_invalid:`，后接通用的创建失败正文。引擎图暂未就绪沿用普通前置条件拒绝；
选定 Pi 版本不可用时也不会选用其他 Pi 版本。两种引擎拒绝均发生在目录分配、任务记录、输入与队列写入之前。

新版桌面和手机只识别上述前缀及其 `PRECONDITION_FAILED` 信封（隧道外层可为 `IPC_ERROR`）。
确认缺引擎时提示在请求目标安装，选定版本不可用时提示在目标恢复可用版本；重启目标后重试。
设备名只来自控制端原请求或原草稿，缺失时使用「远程电脑」。断连、资料占用以及其他前置条件继续按原有语义显示。
旧控制端按通用失败处理 `pi_selection_invalid`（旧手机版新建页可能展示通用原文），不会把它识别为安装引擎的提示。
新版控制端连接旧云主机仍按原有 `binary_not_ready` 处理。两端可独立升级；不增加通道、字段、外层错误码或新请求，
官方与自建中转均透明转发原有 IPC 错误正文，无需修改或协调升级。

实现见 `apps/host/src/agent/create-runtime-session.ts` 与 `packages/maker-shared/src/deviceLinkContract.ts`。
回归见 Host `input-queue.test.mjs` 的远程创建准入用例、桌面 `newMakerDraftSubmission.test.ts` 与手机
`remoteStatus.test.ts`。
