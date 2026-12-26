# Third-party notices

本目录位于 `docs/legal/notices/`。`pnpm licenses:generate` 根据锁定依赖生成
以下合规产物：

- `desktop-win.txt`：Windows x64/arm64 桌面分发，包含安装包内的 Rust updater 与 ADB。
- `desktop-macos.txt`：macOS x64/arm64 桌面分发。
- `desktop-linux.txt`：Linux x64/arm64 glibc 桌面分发。
  三份桌面声明也覆盖启动后受管下载的 agent CLI；Claude Code、Codex 与 Pi
  不包含在安装包内，而是下载到用户数据目录。
- `mobile-ios.txt` / `mobile-android.txt`：移动端 JS 生产依赖与仓库显式声明的原生 SDK。
  按 app 实际分发到的设备过滤，不含只在开发机构建期使用的平台可选原生包（这些包的
  JS 主包本身仍在声明内，只是其 `darwin`/`linux`/`win32` 预编译二进制不随 app 分发）。
- [`mobile-harmony.txt`](mobile-harmony.txt) 记录原生 HAP 内离线公式、图表、嵌入字体与随包图标的来源和条款，分别生成[受限清单](mobile-harmony-restricted.txt)与[SPDX](sbom/mobile-harmony.spdx.json)。
- `*-restricted.txt`：与各产物对应的专有、source-available 或许可待确认组件；不计入开源包数量。
- `THIRD-PARTY-RESTRICTED.txt`：上述受限组件的全工程聚合审计表。
- `THIRD-PARTY-NOTICES.txt`：上述开源组件的全工程保守聚合声明。
- `sbom/*.spdx.json`：对应产物的 SPDX 2.3 SBOM。

桌面安装包内继续携带开放声明和桌面全平台受限声明，打包后按目标平台覆盖成
精确版本。移动端 Expo config plugin 会把同样两份文件复制进 iOS bundle 或 Android
`res/raw`。生成器会
阻断 UNKNOWN/UNLICENSED、非法 SPDX 表达式、单一强 copyleft、未锁定 Rust 依赖和
未登记的二进制资产。

每个产物闭包都按显式目标平台收集，产物内容不受生成机器上装了哪些平台可选包影响。
生成器判断可选依赖是否存在靠 `node_modules` 里有没有对应目录，而 pnpm 并不保证只
安装 `pnpm.supportedArchitectures` 声明的架构，因此省掉目标平台参数会让声明内容随
生成机器漂移。覆盖全部支持架构的闭包由 `SUPPORTED_TARGETS` 按该字段叉乘得出。目标平台
是必填的：省掉它会让生成直接失败，而不是静默产出与本机相关的声明。

移动端使用 Expo managed workflow，完整 Pod/Gradle 图只在原生构建阶段产生。因此移动端
静态声明会明确标注范围，不能替代发布构建所产生的 `Podfile.lock` 或 Gradle dependency
report。每次冷更发布仍应留存对应原生依赖报告，后续接入构建机后可将该报告并入 SBOM。


## 鸿蒙 HAP

DevEco 构建将本项目 LICENSE、NOTICE、鸿蒙第三方声明、受限清单和 SPDX 复制到 HAP 的
`resources/rawfile/legal/`。在 `apps/harmony` 运行
`node tools/verify-hap.mjs <实际 HAP 路径>` 可以逐字节核对随包声明与离线渲染资源。

富文本引擎沿用 Mobile 已生成的离线资源。图表上游的预打包代码可能内嵌另一个版本的同名依赖。
更新资源时，从冻结安装的根依赖运行 `python3 scripts/refresh-harmony-asset-licenses.py`。
该维护命令读取 Mermaid 及其解析器的 source map，核对内嵌代码，按 npm 归档校验值取得对应版本的许可文本，
并从 KaTeX 字体读取保留字体名和授权条款。核对 `docs/legal/vendor/harmony-asset-licenses.json` 的变更后，
运行 `pnpm licenses:generate` 并重建 HAP。新增协议包依赖、SVG 或其他随包素材时，同步核对来源与使用范围。
提供商商标及项目角色图在商店描述、宣传图中的使用，由发行负责人核对相应权利。
