# 群聊邀请公开链接

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

新生成邀请为 `<shareBaseUrl>/chat-invite/<32 位 base64url 编号>`；CN `share.cindy.com.cn` 与
Global `share.cindy.app` 读取同一记录，链接不带口令。Share Server 用 AES-256-GCM 加密保存口令，
以口令哈希去重，并记录生成时群名、人数和最多五个成员头像。桌面建链提交生成邀请所用的 actorId；
分享服务使用同一调用者凭证和 `X-Chat-Actor` 预览，要求 groupId 一致、joined=true。一律署名账号本人；
伙伴身份创建时，App 预览仍显示伙伴邀请人。群聊服务、账号服务及原预览/接受协议保持不变。

邀请链接与生成方区域绑定：国内邀请必须由 `https://share.cindy.com.cn` 生成，海外邀请必须由
`https://share.cindy.app` 生成。客户端只能用自身配置的 `shareBaseUrl` 生成链接，不手拼另一区域的
域名，也不把收到的链接改写到另一区域；两个分享域名读取同一记录，不表示链接可以跨区使用。

客户端共享解析分别提供 `parseChatInvitationShareId` 和 `parseChatInvitationToken`。前者只提取编号，
主机只校验 URL 形状，从不作为请求目标或切换区域的依据；取口令始终向自身配置的 `shareBaseUrl`
发送 `POST /api/chat-invites/:id/token`。唯一例外是 host 恰为另一区域官方分享域名时，客户端可在
加入前据此提示链接属于另一区域，但不得改用该 host 请求，也不得自动切换 App 或区域。后者继续接受
裸口令和 `cindy(cn|dev)://chat-invite/<token>`。删除 device-link 旧
`/chat-invite/join#<token>` 网页与解析，不保留双入口。

跨区链接不自动切换 App 或区域，接收方必须使用与链接同区域的 App；目标 App 已安装时，也可以
直接在目标 App 内粘贴 HTTPS 链接完成预览和加入。桌面与手机在预览或接受前识别到另一区域官方
分享域名时，必须给出可见提示（说明这是另一区域的邀请，需用对应区域的 Cindy 打开，或请邀请人
按接收方所在区域重新生成），不得静默预览、接受，也不得把跨区失败伪装成普通邀请失效。同区域
链接与无法判定区域的普通 host 保持现有流程；提示文案复用现有跨区邀请 key，最终措辞由
Localizer 统一出稿。原生深链只带口令、不带区域；桌面统一 `cindy://` 时无法从深链判断生成
区域，客户端不猜测，跨区识别只适用于带 HTTPS 分享域名的链接。

分享网页加载后立即取口令，所有设备只显示一个原生拉起按钮；按钮准备好后自动尝试拉起一次，保留按钮供手动重试。
电脑沿用统一 `cindy://`；手机按可信访问入口选择国内 `cindycn://` 或海外 `cindy://`，失败不切换到其他版本。
不自动回退，是因为页面无法判断设备上实际安装的是哪个区域的 App，也不能把一条邀请悄悄交给另一区域的
账号体系；失败后保留按钮和小字粘贴入口即可。浏览器阻止拉起不影响已准备好的按钮，也不报为口令读取失败；
小字提示也可在 Cindy 中直接粘贴邀请链接，不附加区域或版本条件。电脑具体实例由系统协议注册决定，不新增桌面区域协议。

反例（本次现场）：CN 版 iOS App 打开海外 `https://share.cindy.app/chat-invite/<32 位编号>`，页面按钮使用
`cindy://`，该 App 只注册 `cindycn://`，Safari 报“地址无效”。修复前只能把这条 HTTPS 链接复制到
CN 版 App 内粘贴；修复后它会在预览前提示链接属于另一区域，不再按 CN 区域解析。该反例只描述
修复前的现象，不是支持路径。

深链不展示、不复制；网页复制只给 HTTPS 链接。桌面需已注册 `cindy://`，旧版粘贴 HTTPS 链接需升级；
此前发出的原生深链继续可用。
手机群邀请此前未发布，沿 #7930 同一常驻面板、首页加入入口、剪贴板识别和明确确认加入的合同，
先在原 15 秒/AbortSignal 窗口内取口令，再把内存目标归一为原生深链，接受及未知结果重试的 operationId 不变。
不增加原生 Universal Link 配置或安装归因。

桌面分享服务不可用时明确报错，以同一创建 operationId 重试，不回退生成深链。
撤销先完成群聊服务操作，再通知分享服务，仅创建账号可记录 disabledAt；通知失败重试一次，不回滚撤销。
分享服务不判断其他实时失效，原预览仍由群聊服务最终判定。口令不写 URL、reference、署名回调、日志、HTML
或客户端持久存储；路径编号脱敏。此变更涉及新增分享服务表、加密密钥与匿名取口令，须人工安全 review。
必须先完成分享服务配置、sh-dev 验证并发布生产，再合并并发布客户端；本地测试不表示实际部署已完成。

Chat Server 既有预览接口兼容追加 `avatar` / `memberCount`，V9（2026-10-28）再可选追加
`memberAvatars?: Array<{avatar:string|null,initial:string}>`，不改请求或接受操作幂等合同。
在原邀请校验通过后统计 `state='joined'` 的人和伙伴；邀请中、离开、移除、封禁不计入。
摘要最多五条，Actor ID 升序，和 joined 总数取自同一 SQL 快照；头像取群内覆盖或 Actor 头像，
沿既有公开值支持 HTTPS、`cindy://avatar/preset/(cindy|dash|lizi)`、emoji、null。首字取群内昵称
或 Actor 名称 trim 后的第一个 Unicode 字素，空白为 `''`；无图片仍保留槽。不提供完整姓名、
Actor ID、owner、role 或 grants，不授予成员详情/历史权限，也不由客户端调用成员接口补齐。
旧字段 `avatar:null` 仍表示无群自身照片。旧端忽略摘要，新端接受旧服务端缺省；缺省/空摘要
显示群缺省标识，坏图原槽显示首字，未知人数不能当 0、不能用摘要长度推算。既有邀请拒绝条件
继续适用，不通过本次展示放宽。两端可独立升级，真实摘要/人数展示需服务端与客户端均支持；
生产部署另核验，不新增 schema、原生配置或安装归因。

## 群成员邀请朋友

Chat Server 的 `/me.capabilities.groupMemberInvites=1` 表示支持群邀请配置。
群快照追加 `allow_member_invites`（默认 false），群 PATCH、`ChatGroupAction.update`、
`BotGroupUpdateInput` 和既有远程群设置 update 动作追加可选 `allowMemberInvites`。
投影追加可选 `supportsMemberInvites` 与 `allowMemberInvites`；`canInvite` 同时覆盖有此权限的已加入成员。
旧服务端隐藏开关，保持群主／管理员邀请；旧客户端忽略新字段，仍可正常邀请和使用群聊。
先部署服务端，再更新客户端。滚动部署时旧副本仍拒绝普通成员邀请，需全部副本升级后再启用；
回退旧服务端会恢复原有邀请限制，但保留配置值。自己的伙伴邀请保持原行为。

## 群公开地址

群公开地址是群自己的长期地址（`<shareBaseUrl>/g/<address>`，地址名 3–24 位 `[a-z0-9-]`、首尾非连字符），
不属于任何人的邀请链接；申请、审核与停用归 Chat Server 与 Platform Console，客户端只消费。服务端合同见
cindy-server `docs/chat-server-public-addresses.md`。

- 能力与快照：`/me.capabilities.groupPublicAddress=1`；群快照追加可空 `public_address`（仅生效地址）。桌面投影
  在能力位存在、群未归档未解散时追加 `publicAddress`，并让所有已加入成员 `canInvite=true`；手机按字段存在投影
  （旧服务端不下发该字段）。旧客户端忽略两者，继续按原权限生成个人链接。
- 分享：群有生效地址时，「邀请朋友」不调用 invite-links 与分享服务，直接给 `<本版本 shareBaseUrl>/g/<address>`，
  `createInvite` 回 `{link, expiresAt:null, reusable:true, publicAddress:true}`；弹窗说明这是全体成员共用的
  公开地址，不提供撤销（`revokeInvite` 对 `/g/` 链接拒绝 `INVALID_INPUT`）。
- 解析：`@cindy/device-link` 新增 `parseGroupPublicAddress`，接受一条完整的 `https://<任意主机>/g/<address>`
  （同 share 引用规则：无查询、片段、凭据，HTTP 仅回环）或 `cindy|cindycn|cindydev://public-group/<address>`；
  主机只校验形状，从不作为请求目标。与 `parseChatInvitationShareId` / `parseChatInvitationToken` 互不接受对方链接。
- 跨区：HTTPS `/g/` 链接与个人邀请一样，在预览/加入前按官方分享域名识别另一区域并提示；原生
  `cindy://public-group/<address>` 不带 host，客户端不猜测区域。
- 预览与加入：识别为地址时向自身 Chat Server `POST /v1/public-addresses/preview {address}`、
  `POST /v1/public-addresses/join {address, operationId}`，不访问分享服务、不取口令；预览补
  `expiresAt:null, reusable:true, publicAddress`，`inviterName` 缺省（`ChatInvitePreview.inviterName` 改为可选），
  界面显示「公开群」而非邀请人。`ADDRESS_NOT_FOUND` / `ADDRESS_UNAVAILABLE` 与邀请失效同样处理。
- 拉起：桌面深链新增 `{type:'public-group', address}`（main 解析、preload allowlist、renderer 类型同步），残缺地址
  归为 `chat-invite-malformed`；与群邀请共用待处理队列与确认弹窗。手机 `+native-intent`、剪贴板与手动输入把两种
  形式都归一为 `cindy://public-group/<address>`，沿用同一面板与内存意图，不进路由状态。
- 兼容：纯追加，可独立升级。旧客户端打开分享页拉起 `cindy://public-group/...` 时无反应，分享页文案已注明需要
  最新版；旧客户端粘贴 `/g/` 链接提示格式不对。新客户端连旧服务端时没有能力位与字段，行为不变。发布顺序为服务端先行。
