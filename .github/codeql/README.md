# 用已扫描的 main 提交准备发版

发版前先选候选，再对锁定的提交执行原有漏洞策略和发版门禁。脚本只读 GitHub，不切换检出、不发布，也不判断漏洞是否可接受。GitHub 的分析任务成功只表示扫描执行成功。

## 在发版机接入

使用受信任版本的脚本、Node.js 22 及已登录 github.com 的 GitHub CLI。查询只需读取 makecindy/cindy 的 Contents 和 Actions。不要在带发布凭证的环境执行来自待审 PR 的脚本。

1. 在选定打包版本之前，取同一发布渠道上次发版的完整提交 SHA 作为下限。若有更晚的必发修复，可指定包含这些修复和上次版本的最低提交。旧工作流期间加 `--default-setup`，切换后移除。

   ```sh
   node scripts/get-release-ready-commit.mjs --default-setup --min-sha "$MIN_SHA"
   ```

2. 退出码非零时停止，不回退到 main。成功时 stdout 是一行 JSON。查看 `sha`、查询时的 `mainSha`、落后数 `behind`、缺少的主线提交列表 `missing` 和 `runUrl`。提交标题仅供展示，不能拼进 shell。明确确认缺少的改动可以延后，并按渠道策略防止重发或回退。有指定版本时直接传 `--sha`，扫描没完成就等待，绝不另选。指定提交的扫描若在排队时被更新的推送替换，运行会显示为已取消，需在 Actions 中重新运行该次扫描。只要求包含某个修复时，用 `--min-sha` 选择包含它的更新候选。
3. 锁定完整 SHA。打包、测试、漏洞判定、签名、打标签和发布均使用同一份源码。正式放行前用固定版本的脚本复核，在 Advanced Setup 下运行以下命令。

   ```sh
   node scripts/get-release-ready-commit.mjs --sha "$RELEASE_SHA" --min-sha "$MIN_SHA"
   ```

4. 保留原有漏洞门禁与其他检查。`requiresReleaseGate` 始终为 true。核对该 SHA 和运行批次对应的扫描结果，按既有漏洞基线判定。不能把其他提交、分支最新结果或按裸 SHA 查询得到的空告警列表当作通过。结果不可核实就停止。等待期间可以继续准备其他不依赖放行的步骤。

脚本查看最近 100 条 main 提交和对应工作流最近 100 次 main 推送记录，沿第一父提交链选择。仅接受同一次运行、同一尝试、同一 SHA 的八项分析全部成功。只重跑部分任务造成批次不一致时，需重跑全部分析。超出窗口、查询失败或无法确认最低版本时停止。周扫、手动运行、PR 和合并队列的结果不参与候选选择。

## 切换和回滚

1. 先保留 Default Setup。新工作流由仓库 Actions 变量 `CODEQL_ADVANCED_SETUP` 控制，未启用时会跳过。用旧工作流参数在发版机只读试跑，确认外部脚本按工作流路径、事件和 SHA 匹配，不能只看名称或整次运行的成功状态。
2. 合入后，在无发版的窗口暂停放行。管理员[关闭 Default Setup](https://docs.github.com/en/code-security/reference/code-scanning/sarif-files/troubleshoot-sarif-uploads/default-setup-enabled)，再把变量设为 `true`。在 main 手动运行 CodeQL Advanced 验证配置，并确认第一条真实 push 的八项任务和 SARIF 均成功。复核切换期间的提交，未完成扫描的版本不能发布。
3. 切换外部门禁到 `.github/workflows/codeql.yml` 的 main push，移除 `--default-setup`，按上述流程验证后恢复放行。回滚时先暂停放行，关闭变量，恢复 Default Setup 并确认工作流 ID 和扫描结果，再切回旧流程。不可跳过门禁。
4. 分开记录扫描耗时、选版查询耗时和发版门禁实际等待，单列无可用候选的情况。提前完成扫描可以缩短发版等待，新提交仍需完成扫描。

## 覆盖范围

main 推送同一时间只运行一组扫描，不取消正在运行的，排队中的只保留最新一次，中间提交的改动由后一次扫描覆盖。PR 仅取消同一个 PR 的过时任务。日常 JS/TS 排除列明的测试与预览文件，保留运行时代码、默认查询和 SARIF 上传，关闭 JS/TS 数据库上传。每周日北京时间 03:23 计划运行一次不带路径排除的扫描，结果单独分类。

Advanced 工作流和周扫对 Java/Kotlin 使用自动构建，与 Default Setup 共用下述构建入口。不要改回免构建模式，[该模式不分析 Kotlin](https://docs.github.com/en/code-security/reference/code-scanning/codeql/build-options-for-compiled-languages)。

## Java 和 Kotlin 构建

CodeQL 自动构建会寻找构建入口。[codeql/build.xml](../../codeql/build.xml) 供 Default Setup 和 Advanced 工作流的 Java/Kotlin 自动构建调用。只在全新的 Linux CI 检出上执行 `ant -f codeql/build.xml`，需要 Node.js、JDK 17、curl、unzip 和 Android SDK。脚本会安装锁定的移动端依赖并用 Expo 生成 Android 工程，已有 Android 工程时会停止。

Kotlin 测试样例用脚本里锁定版本和 SHA-256 的官方 Kotlin 编译器编译，不用运行器自带的 `kotlinc`。运行器镜像升级后自带版本可能超出 CodeQL 支持的范围，自动构建会报 `kotlin-version-too-new` 并失败。升级编译器时同时修改版本和校验和，版本须低于 CodeQL 当前支持的上限（CodeQL 2.27.7 为 2.4.30），并与移动端 Gradle 使用的 Kotlin 版本保持一致。

入口编译独立的 Java 测试、三组 Kotlin 测试样例，以及各 Android 模块的调试源码和测试源码。它不打包 APK，也不为打包构建 JNI 动态库。Rust 仍由独立的 Rust 分析任务检查。新增 JVM 源码目录时需核对 [编译任务映射](../../codeql/build-jvm.mjs)。

验收时分别核对 Java 和 Kotlin 的实际覆盖数。只看到 `Analyze (java-kotlin)` 成功无法证明 Kotlin 已被提取。
