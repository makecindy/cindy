# 实包账户体验跑测

在仓库根目录使用 `apps/desktop/scripts/performance-benchmark/suite.mjs`。以下 PowerShell 示例中的三个路径变量由跑测环境提供。

- `$candidateManifest` 指向候选包的 candidate-build.json。
- `$dedicatedLaunch` 指向授权专用账户环境的原始 UUID-launch.json。其 exe/asar 必须与候选包匹配。采集器校验目录归属，启动隔离的 HOME、USERPROFILE、APPDATA、LOCALAPPDATA 和 user-data-dir。遇到交互认证会登记受阻。
- `$newOutput` 是本次尚不存在的目录。复测使用新的目录。保留旧批次和交付登记。

## 定向运行

```powershell
$suite = 'apps/desktop/scripts/performance-benchmark/suite.mjs'
node $suite list --scenes package-reply,package-reply-pi,terminal-pi-success --account-profile $dedicatedLaunch
node $suite run --scenes tool-result-restore --account-profile $dedicatedLaunch --package-build $candidateManifest --out $newOutput
```

可选 `--design <旧批目录>` 读取其哈希锁定的 preflight。账户模式将总表中 35 个逻辑场景合并到最多 19 个用户任务，其余场景沿用各自的实现。list 和 dry-run 可以先检查物理任务。只选一个附带指标时会调度产生该指标的用户任务；一次选择多个指标会按同引擎、同任务去重。已有真实回合的其他可用指标随报告列出。`--experience true` 在没有显式场景时只选择这 35 项；`--experience false` 可复现旧版独立调度。`verify-account-chain` 默认实际执行三引擎成功和取消共六个任务，会产生模型请求。

工具任务在专用目录建立随机文件，只通过真实 UI 提问；采集器验证原生调用、同 ID 工具结果、盲值答案及重新加载实包界面后正确追问。记录追问是否再次用工具。增长任务测连续三轮；长材料是实际提交的测试输入，压缩验收须见新增原生压缩条目及正确续答。并发在父子两个独立会话提交不同随机标记，核对同钟区间、各自原生助手与可见消息、无串答和完整的双轮 trace。

## 查证和比较

每批从 `preflight.json` 查逻辑场景和物理任务，从 `run.json` 查执行状态。每次操作先登记意图，`delivery-calls` 登记原件散列。每轮保存 UI 回执、native-receipt、task-otel 和 accepted；复合任务另存 experience.json。两份可见 DOM 样本的间隔与原生模型输出速率单位不同；三帧矩形稳定是布局观测窗口。共享 DB/WAL 文件大小与会话级 SQL 聚合分开记载。restore 的正确回答与 SDK 内部读取或上游请求投影分开验收。

```powershell
node $suite results --out $newReport $completedRun $completedRetest
```

单批自动生成 `scene-results/index.html`，汇总入口链接到 `account-experience.html` 和 `account-experience.json`。实包账户页按 runId/attemptId 去重，单列建聊操作、已点击、账户链验收、缺测及同轮附带项目。产物保留每轮来源路径和 SHA-256。真实侧缺少连接、请求或内部阶段的配对原件时，字段保持缺测。候选包 task_link_known=0 的独立上游请求，不能归给同窗回合。旧版单窗与新任务回执均不获得重复量测资格。

```powershell
node --test apps/desktop/scripts/performance-benchmark/real-usage/experience.test.mjs apps/desktop/scripts/performance-benchmark/suite.test.mjs
```
