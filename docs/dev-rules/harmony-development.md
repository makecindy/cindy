# 原生鸿蒙手机开发与验收

> **读取时机**：开发、构建或验收原生鸿蒙手机端，修改供该端使用的跨端契约，或准备发布 HAP 时。
> **适用路径**：`apps/harmony/**`

## 客户端与共享代码

`apps/harmony` 是中国大陆原生手机控制端，使用 Stage、ArkTS 与 ArkUI，独立生成、签名与分发 HAP。iOS／Android 继续使用 Expo 的开发与更新流程。鸿蒙页面、权限、协议包或随包资源变更随新的 HAP 交付。

`EntryAbility` 接收浏览器登录回调、系统分享、通知和前后台事件。`ets/pages` 展示界面，`ets/services/workspace.js` 持有账号与连接生命周期。协议、解析与纯业务判据从本仓共享源码复用。在 `tools/build-protocol.mjs` 的显式入口新增依赖时，核对其传递依赖能在鸿蒙运行。生成的 JS、离线渲染页与许可副本由 Hvigor 在同一工作树生成。

页面分组、菜单层级、按钮位置和操作结果以 Android 同一场景为对照。保留 ArkUI 的返回键位置、导航转场、贴边滚动、系统权限弹窗及键盘避让。使用应用语义颜色与本地化资源；在明暗两种模式下检查正文、图标、状态和触控区域。[设计规范](../design-rules/DESIGN.md)

## 数据与连接

- 已验收的任务通路为 CN 官方 Device Link。手机声明 `platform=harmonyos`、`remoteControlEnabled=false`，执行、审批授权与任务权威状态归对应 Host。新增通道沿用现有白名单、能力协商及旧 Host 降级。仅支持 Agent-Net 的 Host 和自建中转分别取证。[跨端协议](protocol-compatibility.md) · [远程适配](remote-and-mobile-adaptation.md) · [通道调用频率与重试](server-channel-review.md)
- 凭证使用系统 Asset Store，草稿与任务缓存使用加密 ArkData，按账号、电脑和任务区分。退出或撤权时按实际失效范围清理；切号、换任务和重连后拒绝旧响应回写。系统分享的临时授权与文件按使用期限释放。[凭证与本地存储](credentials-and-local-storage.md)
- 首页头像通过系统普通权限 `ohos.permission.GET_NETWORK_INFO` 观察有没有默认网络。监听限于已登录且应用在前台时，离开前台即释放。电脑是否可用沿用 Device Link 状态和授权设备目录。侧栏读取用量和插件未读时复用现有连接，按账号、电脑及连接代次隔离结果。
- 公开测试材料使用虚构账号、设备、群与任务。截图用相同页面和独立测试数据重拍，逐张注明实际平台、对端和环境。真实登录与联调只记录操作和结果。证书、私钥、签名口令、AGC 私有配置、鉴权日志及个人截图留在授权环境。发布前从 HAP 核对权限、包身份、第三方声明与实际分发资源。[发行准备](../../apps/harmony/docs/m4-readiness.md) · [第三方声明](../legal/notices/README.md)

## 从干净的 worktree 构建

在仓库根目录运行：

```sh
pnpm install --frozen-lockfile
npm ci --prefix apps/harmony/tools --workspaces=false
node --test apps/harmony/tools/*.test.mjs
```

用 DevEco Studio 打开 `apps/harmony`，选择 `default` 产品、`entry` 模块和 Phone 模拟器。命令行使用同一套 DevEco SDK、Node、JDK、Hvigor 与 hdc。在已配置该工具链的环境运行：

```sh
cd apps/harmony
hvigorw --mode module -p product=default -p module=entry@default assembleHap
node tools/verify-hap.mjs entry/build/default/outputs/default/entry-default-unsigned.hap
hdc list targets
hdc -t "$HARMONY_TARGET" install -r entry/build/default/outputs/default/entry-default-unsigned.hap
hdc -t "$HARMONY_TARGET" shell aa start -b com.xd.cindycn.next -a EntryAbility
```

`HARMONY_TARGET` 取目标模拟器的 hdc 标识。默认包标识从 `AppScope/app.json5` 核对。调试包可覆盖安装到同标识、兼容签名的模拟器以保留测试数据；真机使用与应用身份、设备和权益匹配的签名包。UI 改动经应用正常入口重开相应页面，持久化、登录回调或通知入口另测结束进程后的冷启动。

## 验收证据与发行边界

| 环境 | 可据此确认 |
| --- | --- |
| Node 回归（公开 CI） | 涉及鸿蒙或其共享依赖的 PR 在 Linux 上自动验证共享协议与状态、恢复、迟到响应及原生适配契约，使用锁定的工具依赖与独立的测试数据。 |
| DevEco 构建与模拟器 | 记录源码版本、HAP 标识与摘要、构建类型、SDK／镜像，分别记录测试对端与真实 Host 的结果。当前工程兼容配置为 5.0.0（API 12），目标与已验模拟器为 API 26。 |
| 签名真机与实际服务 | 最低系统候选、实际切网、后台回收、系统输入法、真人录音与锁屏云推送分别取证。云推送需把同一任务的投递回执、设备收件和点击后进入的任务关联起来。 |

公开 CI 的 Node 结果与 DevEco 的原生编译各自记录。调整原生工程、分发资源或依赖后，在具备 SDK 的环境构建未签名 HAP，再核对包内文件。正式签名在授权发行环境完成。DevEco 本机生成的签名配置可能含密钥库路径和口令，提交前检查 `build-profile.json5` 的实际差异。待验项目集中维护在[跨阶段待办](../../apps/harmony/docs/v1-milestones.md#跨阶段待办)，可对外承诺的系统、Host 与推送范围见[M4 发行矩阵](../../apps/harmony/docs/m4-readiness.md)。
