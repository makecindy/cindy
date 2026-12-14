# macOS 发行包无窗口验收

普通 PR 在 Linux 运行 `pnpm test:macos-qualification:contracts`。该命令只使用合成目录、隔离的 Node 子进程、回环认证服务和 Apple 验证工具替身。开发者的登录会话不执行正式验签，不访问钥匙串，不加载 LaunchAgent。

## 准备 plist 与只读诊断

先在安装根之外创建独立状态目录及其 `logs/` 子目录。在仓库根执行以下命令，把已解析并校验的 plist 写到本次验收目录。模板取自对应 Host 的 `resources/app.cindy.host.plist`。渲染操作没有注册或启动服务的副作用。

```sh
node --import tsx scripts/macos-qualification/launchagent-plist.mts "$INSTALL_ROOT" "$STATE_DIR" "$TEST_LABEL" > "$RUN_DIR/agent.plist"
node --import tsx scripts/macos-qualification/diagnostics.mts inspect --run-dir "$RUN_DIR"
```

诊断只投影本次已留存的 `candidate.json`、`status-before.json`、`status-after.json`。可记录候选提交及摘要、区和架构、认证与 owner 匹配状态、writer 数、PID、退出码、阶段和结果。请在清理前留存这份输出。日志正文、路径、凭据、刷新答复和端点密钥不进入输出。

## 正式候选

仅隔离的 macOS 验签 CI 用户 `cindy-qualification` 执行以下命令。验证前须已确认该用户不共享日常登录会话、个人凭据或签名权限；无法确认时记 blocked。验收机从发行方只读取得锁定 run 的原件和材料，工作目录在验证期间只读。策略文件的 SHA-256 从独立可信发行记录取得。

```sh
node --import tsx scripts/macos-qualification/verify-candidate.mts "$HOST_ROOT" "$RELEASE_POLICY" "$TRUSTED_POLICY_SHA256"
```

策略包含 runId（十进制字符串）、commit、version、region、arch、payloadSha256，以及每个 Mach-O 相对路径的 signers（Team 和 identifier）。GitHub Actions 自动写入 release.json 的 commit 和 runId，其他打包机传入 CINDY_HOST_COMMIT 与 CINDY_HOST_RUN_ID，验收时逐项比对。生成步骤见 [Host 签名交付](../host-signing/README.md)。Desktop 另填 desktop.app、sha256、main（包内可执行文件相对路径）及其 signers。目录摘要使用导出的 `inventory(root).digest`：对排序后的相对路径、类型、执行位、链接目标和文件 SHA-256 作 JSON 序列化再取 SHA-256。摘要与身份清单由发行方在签名后计算并固定，不能从待验文件反推信任策略。

独立 Host 至少具备下面一种材料。两种均提供时均须通过。

- **实际载体**：carrier.path、sha256、payload（载体内相对路径）。app 用目录摘要，签名 DMG/PKG 用文件 SHA-256。ZIP、tar.gz 和裸 CLI 不能直接作为可贴票载体传入。独立分发时使用 Apple 日志；若是已贴票 app 的外层归档，先解出该 app 并核对受信目录摘要。若 payload 为内层压缩包，另给 nested.archiveSha256、nested.root，验证时以实际解出的内容和 Host 逐项比对。
- **Apple 公证回执**：ticket.log、sha256（发行方留存的日志摘要）、submission（贴票前 Apple 收到的原始提交物）、submissionId。独立 CLI 不执行只适用于 app 的 Gatekeeper execute 评估。Accepted 日志须绑定该提交物摘要与每个实发 Mach-O 切片的算法及 cdhash。只有 Desktop 票据时独立 Host 仍缺证。

PKG 和内层归档仅在 macOS 沙箱中解包，写入限于解包临时目录，不开放网络；沙箱或解包失败时不会回退到非隔离模式。

退出 0 表示指定签名和公证材料均通过，4 表示缺少必要材料或隔离环境，5 表示给出的证据未通过。功能副本的通过次数不计入正式验收。真实重登、服务启停和真实系统授权提示需要各自的独立验收记录；本工具不会执行这些动作。

## 手工验收交接

自动化结束后先运行上面的只读诊断，按同一候选摘要、区域、架构核对结果。缺正式原件或缺专用 Aqua 用户时，对应项目与整体验收都记为 blocked。普通 PR 的功能测试通过次数不计入实机结果。

在专用测试用户中，由操作人先记录原默认钥匙串、有序搜索列表和锁态。上一轮异常中断时先按原记录复位。用同一条测试记录完成 Desktop 写、Host 冷读和反向冷读；访问提示先拒后允，保留原记录，不重新登录。若没有出现真实提示，该项记 blocked。独立账号不能采用该记录。

另用可控测试账号验证过期与复位。让访问到期并在测试服务端撤销对应刷新会话，确认下一次受保护操作要求重新登录，另一个账号的记录保持原样。完成重新登录后冷启，再验证一次受保护操作成功。收尾按登记记录逐项还原，复核后再清理测试数据。服务启停验收记录原 writer、stop 回执、端点撤销以及异常退出后的新实例；只读诊断不会代为启停或改变系统授权。
