# Host 签名交付

在主仓根目录用仓库 Node、tsx 和当前平台的构建依赖运行。仅限可信签名机或隔离的 Windows 验证机。所有配置文件保存在仓库外，使用绝对路径，每个动作选一个尚不存在的输出目录。只发布退出码为 0 的完整结果。失败时保留输出排查，重试换新目录。

## 构建

打包任务把主仓源提交的 40 位小写 SHA 写入 CINDY_HOST_COMMIT，把十进制流水线 ID 写入 CINDY_HOST_RUN_ID。GitLab 用 sourceSha 和 CI_PIPELINE_ID，注意打包脚本自身的提交可能不同。GitHub Actions 固定用 GITHUB_SHA 和 GITHUB_RUN_ID。CINDY_HOST_VERSION 对应同批 Desktop 的正式版本，缺省使用 apps/desktop/package.json 的 version。架构随本机 Node，区域显式选择 cn 或 global。未提供提交和流水线的本地功能包不能签发合格证。

先准备同区前端构建、各引擎、原生依赖和浏览器资源。macOS 签名构建设 CINDY_HOST_MAC_BUNDLE_LINKS=1，保留 Chromium 和 Electron 框架的包内相对链接。仅普通功能构建沿用默认复制方式。若 sqlite-vec 是 LFS 指针，可设 CINDY_HOST_SQLITE_VEC_PATH 指向与该指针摘要和长度相同的本机文件。

```sh
node apps/host/scripts/build.mjs --region global --output "$UNSIGNED"
node --import tsx --input-type=module -e "import {digest} from './scripts/windows-qualification/package-checks.ts'; console.log(await digest(process.argv[1]))" "$UNSIGNED/SHA256SUMS.json"
```

在可信构建记录中独立固定上述清单摘要。下列命令的配置均为 JSON。签名动作复制并核对原件，签后重建 host/SHA256SUMS.json。普通文件按文件字节取 SHA-256，保留的相对链接按 UTF-8 的 link、一个零字节和链接文本取 SHA-256。下文的 release 五项均与 release.json 一致，runId 为字符串。所有示例占位值须用真实构建记录替换。

## macOS

由签名任务注入 APPLE_ID、APPLE_TEAM_ID、APPLE_SIGN_IDENTITY 和 APPLE_APP_PASSWORD。使用有时间戳的 Developer ID Application 签名。Desktop 为同批已公证并贴票的独立应用。desktop.sha256 是从可信 Desktop 原件得到的目录摘要。可在打包机用下面的命令计算，两端不得从 QA 待验目录自行选定信任身份。

```sh
node --import tsx --input-type=module -e "import {inventory} from './scripts/macos-qualification/verify-candidate.mts'; console.log((await inventory(process.argv[1])).digest)" "$APP"
node --import tsx scripts/host-signing/release.mts mac "$CONFIG"
```

```json
{
  "release":{"commit":"<sourceSha>","runId":"<pipelineId>","region":"global","version":"1.2.3","arch":"arm64"},
  "root":"/build/unsigned","inventorySha256":"<unsigned inventory SHA-256>","out":"/build/signed",
  "team":"<Apple Team ID>",
  "desktop":{"app":"/build/Cindy.app","sha256":"<Desktop inventory digest>","main":"Contents/MacOS/Cindy","identifier":"<Desktop bundle ID>"},
  "qa":{"directory":"/qa/release","app":"/qa/Cindy.app"}
}
```

qa 可省略，默认使用签名机绝对路径。脚本按内容识别 Mach-O，在嵌套 bundle 之前签署各文件。当前 cindy-host 是 shell 启动器，受目录摘要保护。独立 Host ZIP 走 Apple 日志逐切片核对，保留实际提交的 host.zip、notary-submission.json、notary-log.json 和 releasePolicy.json。交付这四件及摘要、匹配的 Desktop 原件。QA 用 ditto -x -k 还原 host/，保留执行位和相对链接。将 releasePolicy.json 的 SHA-256 从独立受信发布记录提供给 [macOS 验收](../macos-qualification/README.md)，Aqua 配置中 original 指向还原的 host/。

## Windows x64

始终配置 CINDY_QUALIFICATION_SIGNTOOL 为 Windows SDK 中的 signtool.exe 绝对路径。所有动作的配置都需要 release、out、policy。release.arch 固定 x64。policy 从受信发布策略取得，按角色给出可接受的证书 Subject 与证书 SHA-256 指纹列表，例如如下结构。

```json
{"node":[{"subject":"<approved subject>","fingerprint":"<64 hex>"}]}
```

签 Host 需要 node、credential-runtime、helper。出索引还要 setup、desktop、updater、uninstaller。每道签名都要匹配，含厂商保留的多重签名。全量 PE 登记，仅资格校验器明确允许的少数运行时 DLL 可以只校验摘要。

1. 在签名机设置 CINDY_HOST_WINDOWS_SIGN_CMD 为可信签名适配器的绝对路径。配置再加 root 和 inventorySha256。脚本以无 shell 的方式逐次调用该程序，唯一参数为目标文件绝对路径。适配器等待 NPKG 完成并原地写回，成功返回 0。包含每个 exe 和须签名的 DLL、node 及无扩展 PE。直接输出 host/、host.tar.gz 和摘要。
2. 在同一流水线的隔离 Windows 作业运行 windows-stop。配置再加 host 和 attempt。host、setup、update、receipt、source.producer 均为 {"file":"绝对路径","sha256":"受信的文件摘要"}。attempt 为本次构建尝试的正整数。保留 CINDY_HOST_COMMIT、DESKTOP_REGION、GitLab CI 原生的 GITLAB_CI、CI_PROJECT_PATH、CI_PIPELINE_ID、CI_JOB_ID。使用原停机测试要求的 OpenSSL、进程跟踪权限与隔离登录环境，打包时保留 Codex 及其运行依赖。只上传 windows-managed-stop-区域 目录中的 windows-lifecycle.json、producer.json 及摘要。独立保存生产作业和 producer.json 的摘要。换包、换区、重签或换轮后重新取证。
3. 在隔离打包验证机运行 windows-index。使用同一 host、attempt，加 setup、update、installed、receipt 和 source。installed 是从本次 Setup.exe 在干净环境安装所得的 Cindy 目录，含卸载器。update 为同批热更新 ZIP，解开后根目录直接含 Cindy.exe。receipt 指向停机回执。GitLab 使用下例，GitHub 使用 {"provider":"github","artifactId":"十进制 artifact ID"} 并按对应 run 和 attempt 取原件。

```powershell
node --import tsx scripts/host-signing/release.mts windows-sign $SignConfig
node --import tsx scripts/host-signing/release.mts windows-stop $StopConfig
node --import tsx scripts/host-signing/release.mts windows-index $IndexConfig
```

```json
{"provider":"gitlab","producer":{"file":"D:/evidence/windows-managed-stop-global/producer.json","sha256":"<producer.json SHA-256>"}}
```

交付 windows-index 的整个 out，包括 Setup.exe、update.zip、host.tar.gz、update/、host/、停机材料和 index.json。QA 只读挂载。通过独立发布记录提供 index.json 的 SHA-256。GitLab 同时从受信 smash/cindy-build 作业记录提供 CINDY_QUALIFICATION_GITLAB_SOURCE_SHA256，取值为 producer.json 的 SHA-256，不能从待验索引或同目录校验文件自授。GitHub 保持此变量未设置，继续核对 Actions artifact、workflow_run、提交和作业时段。运行 scripts/windows-qualification/qualify.ps1 时，RunId 仍是本次 QA 的 GUID，InputDirectory 是完整交付目录，IndexSha256 是独立取得的摘要。
