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

由签名任务注入 APPLE_ID、APPLE_TEAM_ID、APPLE_SIGN_IDENTITY 和 APPLE_APP_PASSWORD。使用有时间戳的 Developer ID Application 签名。Host 随 Desktop 一起分发时，先签 Host，隔离验收见[内嵌进 Desktop](#内嵌进-desktop只供隔离验收)，正式发布见[正式发布](#内嵌进-desktop正式发布)。下面是独立分发 Host 的做法。

Desktop 为同批已公证并贴票的独立应用。desktop.sha256 是从可信 Desktop 原件得到的目录摘要。可在打包机用下面的命令计算，两端不得从 QA 待验目录自行选定信任身份。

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

qa 可省略，默认使用签名机绝对路径。脚本按内容识别 Mach-O，在嵌套 bundle 之前签署各文件。

重签会清掉程序原有的系统权限，所以脚本按下面的规则补回，签完逐个读回核对，多一项或少一项都停，不提交公证：

- bin/node：即时编译、允许加载第三方模块，与 Desktop 运行插件时一致。
- Claude Code 和 Codex 目录里的程序：照厂商原有的权限重签，只认即时编译、未签名可执行内存、允许加载第三方模块、自动化和麦克风。厂商新增了别的权限，或主程序没有即时编译，都在签名前停下，先确认用途再改脚本。
- pi 和各 .app 的主程序：即时编译。
- 其他程序：没有额外权限。

当前 cindy-host 是 shell 启动器，受目录摘要保护。独立 Host ZIP 走 Apple 日志逐切片核对，保留实际提交的 host.zip、notary-submission.json、notary-log.json 和 releasePolicy.json。交付这四件及摘要、匹配的 Desktop 原件。QA 用 ditto -x -k 还原 host/，保留执行位和相对链接。将 releasePolicy.json 的 SHA-256 从独立受信发布记录提供给 [macOS 验收](../macos-qualification/README.md)，Aqua 配置中 original 指向还原的 host/。

### 内嵌进 Desktop（只供隔离验收）

Desktop 要把签好的 Host 装进去，所以先签 Host，这时还没有 Cindy.app。仍用 mac 动作，配置只留下面这些字段。去掉 desktop 和 qa，多出任何字段都会拒绝，避免漏写或写错 desktop 时误走这条流程。

```json
{
  "release":{"commit":"<sourceSha>","runId":"<pipelineId>","region":"global","version":"1.2.3","arch":"arm64"},
  "root":"/build/unsigned","inventorySha256":"<unsigned inventory SHA-256>","out":"/build/signed-host",
  "team":"<Apple Team ID>"
}
```

```sh
node --import tsx scripts/host-signing/release.mts mac "$CONFIG"
```

签名前先按 Desktop 打包时的规则检查 Host，区域、架构、版本、Node ABI 或进程树观测程序不符就停，不提交公证。运行脚本的 Node 须与构建 Host 的 Node ABI 相同，都用仓库指定版本即可。签名、公证和 verifyHost 核对通过后，脚本用 Desktop 打包时的同一段校验再查一遍，确认内容没有变，然后在内存里生成一次性 Ed25519 密钥，对清单摘要签名并验签。私钥不写文件、不进日志，用完即弃。

| 输出 | 用途 |
| --- | --- |
| host/、host.sig | 签好的 Host 和它的 64 字节签名。两者须放在同一目录，改名时一起改，签名文件名始终是「目录名.sig」 |
| acceptance-only.pem | 验证 host.sig 的公钥，须放在 host/ 之外 |
| host.zip、notary-submission.json、notary-log.json | 实际提交公证的原件和 Apple 的结果 |
| acceptance-only.json | 交付单，含签后清单摘要 inventorySha256、公钥摘要和版本信息，标明只供隔离验收 |

每个文件另有同名的 .sha256。目录里还有签名用的 jit.plist 和 node.plist，不必交付。

**这套输出只供隔离验收，不得用于正式发布，不得放进任何更新渠道。** 一次性密钥只证明打包时用的是刚签好的这份 Host。

打包机先用独立的构建记录核对 acceptance-only.json 的 SHA-256，再核对公钥文件的 SHA-256 等于其中的 publicKeySha256。下面的 HOST_SHA256 取核对过的交付单里的 inventorySha256，预检和打包都会拿它比对清单，不符就停。预检不需要 Cindy.app。

```sh
node --import tsx apps/desktop/scripts/check-managed-host.mts --host "$SIGNED/host" --key "$SIGNED/acceptance-only.pem" --sha256 "$HOST_SHA256" --commit "$SOURCE_SHA" --platform darwin --arch arm64 --version 1.2.3 --region global
node apps/desktop/scripts/package-desktop.mjs --version 1.2.3 --region global --arch arm64 --managed-host "$SIGNED/host" --managed-host-key "$SIGNED/acceptance-only.pem" --managed-host-sha256 "$HOST_SHA256"
```

Desktop 完成外层签名、公证和贴票后，需要 releasePolicy.json 时用 mac-policy 单独生成。它只核对，不重签 Host，不需要 Apple 账号。signed 是上一步的整个输出目录，receiptSha256 是独立记录的 acceptance-only.json 摘要（正式发布时是 release-signing.json），desktop 与 qa 的填法同前。Host 签后有改动时会拒绝。内嵌的 Host 先过 Desktop 启动时的同一段校验，再与签好的逐项比对文件、目录、链接和执行权限，有改动、多出或缺少都会拒绝。输出目录里有 releasePolicy.json 和同一份交付单，两者一起交付，用途与交付单相同。

```json
{
  "release":{"commit":"<sourceSha>","runId":"<pipelineId>","region":"global","version":"1.2.3","arch":"arm64"},
  "signed":"/build/signed-host","receiptSha256":"<acceptance-only.json SHA-256>","out":"/build/policy",
  "team":"<Apple Team ID>",
  "desktop":{"app":"/build/Cindy.app","sha256":"<Desktop inventory digest>","main":"Contents/MacOS/Cindy","identifier":"<Desktop bundle ID>"}
}
```

```sh
node --import tsx scripts/host-signing/release.mts mac-policy "$POLICY_CONFIG"
```

### 内嵌进 Desktop（正式发布）

用 mac-release 动作，配置和上一节的五个字段相同，签名、公证和核对也相同。每次用一次性密钥，签完即弃，没有长期密钥要保管。交付单是 release-signing.json，公钥是 release-signing.pem，其余文件同上表。没有设 APPLE_* 变量时，和打包 Desktop 一样按 region 从 release-regions.json 取签名账号。签好不等于可以发布，包还要通过[发版启动检查](../../docs/dev-rules/environment-setup.md)才会列为可发布文件。

**防止 Host 被换掉靠的是清单摘要，不是公钥。** 公钥每次都不同，和 Host 放在一起传，能换掉 Host 的人也能一起换掉公钥。所以签名命令的标准输出只有一行，就是签后 Host 的清单摘要，日志都走标准错误。打包和外层签名都必须传入这个摘要。缺少、格式不对或对不上都会停下，不留成品。

摘要只能来自签名那一步的输出，不要和 Host 放在一起传，也不要从收到的 Host、应用或交付单里现算或照抄。运行这些命令的 Node 须同一个主版本。

同一台机器、同一个作业做完时，直接用变量传给打包命令。外层签名前后各核对一次应用里的 Host，不用另外运行。

```sh
set -euo pipefail
HOST_SHA256="$(node --import tsx scripts/host-signing/release.mts mac-release "$CONFIG")"
node apps/desktop/scripts/package-desktop.mjs --version 1.2.3 --region global --arch arm64 --managed-host "$SIGNED/host" --managed-host-key "$SIGNED/release-signing.pem" --managed-host-sha256 "$HOST_SHA256"
```

打包和签名分两台机器时，签名机留下自己签 Host 时得到的摘要，外层签名时用留下的那份。打包机上的摘要只用来早点发现拿错，不能代替签名机的核对。

```sh
node apps/desktop/scripts/package-desktop.mjs --stage build --version 1.2.3 --region global --arch arm64 --managed-host "$SIGNED/host" --managed-host-key "$SIGNED/release-signing.pem" --managed-host-sha256 "$HOST_SHA256"
pnpm --dir apps/desktop release:sign --build-info "$BUILD_INFO" --managed-host-sha256 "$RETAINED_HOST_SHA256"
```

第一条在打包机运行，第二条在签名机运行。签名机还会先比对 build-info.json 里有没有 Host 的记录，和是否传了摘要不一致就停。应用里带了 Host 却没传摘要，或传了摘要却没有 Host，签名机都会拒绝。这一步只核对 Host，Desktop 自己的代码仍以打包机为准。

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
