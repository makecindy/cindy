# Windows 正式安装包验收

使用与目标架构一致的独立 Windows 交互用户（`win32-x64` 用 Windows x64，`win32-arm64` 用 Windows ARM64）、一个空的本地 NTFS 工作区和独立测试账号。原件及索引摘要由发行负责人分别交付。未取得这些输入时也可运行，回执会记录缺项。请先在受信检出上用仓库固定版本的 pnpm 安装依赖。

## 准备原件

将 Setup.exe、update.zip、host.tar.gz、对应的安全解包目录 update、host 及 index.json 放在独立只读目录。包内 PE 与签后清单逐件核对。卸载器必须是实际安装生成的文件。不得从待验包自行生成发布者策略。使用完整 Windows SDK（`x64` 或 `arm64`，`win32-arm64` 优先 `arm64` 并可回退 `x64`）的 signtool.exe，通过环境变量 CINDY_QUALIFICATION_SIGNTOOL 指向它。第二个真实本地卷可通过 CINDY_QUALIFICATION_SECOND_VOLUME 指定。

索引包含以下字段。所有 sha256 均为签后原件的小写十六进制摘要。

- candidate 含打包 runId（十进制字符串）、attempt（正整数）、commit（完整提交）、region（cn 或 global）、host（Host 归档摘要），以及可选的 target（`win32-x64` 或 `win32-arm64`，省略时默认按 `win32-x64` 解析；验收 ARM64 候选时必须显式填写 `target: "win32-arm64"`）。setup、update 分别为安装包与更新 ZIP 摘要。hostFiles 按相对路径记录独立发行索引中 cindy-host.cmd、bin/host.mjs、bin/node.exe 的摘要。version 为安装登记版本，key 为产品的安装登记 GUID。
- entries 列出每个 PE 的 area、path、role、sha256；policy 按必签角色给出允许的 subject 和 fingerprint。安装主程序、卸载器与 Setup 在各自根目录，分别使用 desktop、uninstaller、setup 角色。
- 从已核实的来源取得停机回执：`win32-x64` 沿用 `windows-managed-stop-<region>/windows-lifecycle.json`（如 `windows-managed-stop-cn/windows-lifecycle.json`），`win32-arm64` 使用 `windows-managed-stop-win32-arm64-<region>/windows-lifecycle.json`（如 `windows-managed-stop-win32-arm64-cn/windows-lifecycle.json`）。lifecycle 为其独立摘要，artifactId 是该工件的十进制 ID 字符串。驱动用 GitHub 的工件及指定 attempt 的 Windows 作业时间（或 GitLab 签名产出的 producer 摘要）复核归属；取不到来源时返回待验。producer 由发行负责人根据实际上传工件的运行和尝试填写，与 candidate 的全部字段逐项配对（包含 `target`；验收 ARM64 时 `candidate` 与 `producer` 均须填写 `target: "win32-arm64"`）。旧回执本身没有 attempt；无法从发布记录证明尝试时不要签发索引。
- 可选 observations.json 是独立验收人在本次专用用户取到的脱敏回执。文件绑定本次 runId（UUID）、host 和 setup 摘要。独立复核后用 CINDY_QUALIFICATION_OBSERVATION_SHA256 提供摘要。切勿从本次待验输入自行认领摘要。无观察时保留待验。

## 执行与中断恢复

新建的专用目录 A 预置关闭窗口时退出，以便验证正常停机。用新的 UUID 开始，在同一个专用 Windows 用户下重入时沿用该 UUID。正常安装、卸载、同处重装都由驱动发起。卸载后的主程序、卸载器、两处登记均须消失，专用目录须保留。中断后先查看回执；有安装意图但完成状态无法证明时保留目录，不再次运行安装器。

```powershell
$driver = '.\scripts\windows-qualification\qualify.ps1'
$id = [guid]::NewGuid()
& $driver -Action Run -RunId $id -InputDirectory $inputDirectory -IndexSha256 $trustedIndexDigest
& $driver -Action Status -RunId $id
& $driver -Action Export -RunId $id
Get-Content -Raw "$env:LOCALAPPDATA/CindyQualification/$id/reports/qualification.json"
```

独立观察人使用产品实窗和隔离测试服务分别记录 A 冷启采用、B 被拒、C 本地解密与两端备份读取、A 完好且零刷新、R 确定性过期拒绝、瞬态错误后恢复及重登后采用。checks 中对应使用 adoptA、denyB、copyIsolation、ciphertext、backupDesktop、backupHost、aUnchanged、expiredRejected、transientPreserved、resetAdopted；每项填 passed、failed 或 blocked。copyReceipt 附同轮包内 codec 与凭据存储夹具的原始脱敏回执（copy、damage、refreshDeltaA、backup）；仅填通过不能签收。Host 的备份观察应看到主文件缺失返回空，Desktop 应实际恢复备份。

另外冷启**损坏副本 C**，确认已隔绝原账号的外网、回环、代理与备用刷新入口，现场看到未登录或重登入口后单独填 window。字段 cold、interactive、isolated 均须为 true，profile 为 damaged-C，exeHash 对应实际签后主程序，state 为 signed-out 或 login-required。缺这次实窗时整体验收待验。将独立回执放入输入目录后，以相同 UUID 再执行 Run。

```powershell
foreach ($action in 'ReleaseLock','StopOwned','CleanupPlan') {
  & $driver -Action $action -RunId $id
  if ($LASTEXITCODE -ne 0) { throw '请保留现场并核对归属' }
}
& $driver -Action Cleanup -RunId $id
if ($LASTEXITCODE -eq 2) { throw 'A 已保留；补交本轮原会话完好回执后，用同一 UUID 重跑 Cleanup' }
if ($LASTEXITCODE -ne 0) { throw '清理失败，请保留现场' }
& $driver -Action VerifyClean -RunId $id
```

ReleaseLock 按本轮随机数、PID、创建时间及文件身份通知持锁程序，收到关闭句柄的回执并观察原进程退出后才完成。StopOwned 再次验证发行启动器和原 Host 实例，通过启动器请求正常停止，并检查原进程、端点登记及监听端口均已撤销。出现未知写者、进程重用、链接、安装登记或文件身份变化时，保留工作区与私有日志；清理仅限确认过的本轮对象。带数据的 A 须先取得原会话完好的回执。

手动工作流 **Windows package qualification** 在主干启动，选择目标架构 `target`（`win32-x64` 默认调度 `windows-2022`，`win32-arm64` 调度 `windows-11-arm`），并填写受控工件 ID、源运行号及独立摘要。工作流从固定 NTFS 卷中挑选与工作区不同且可写的卷。没有合适卷时，锁回执的跨卷项记录为待验，原因码为 second-ntfs-volume-missing。卸载时会在本次运行目录内暂存一份签名摘要相符的卸载器，等待这份副本执行结束，再复核原址卸载结果。只上传 reports 中的六份白名单回执到工件 `windows-package-qualification-<target>`。退出 0 表示全部必验项及清理通过，1 表示实测失败，2 表示存在待验项。编排失败时，qualification.json 记录经过筛选的原因码。私有日志、profile、命令行和认证材料均留在专用用户下。
