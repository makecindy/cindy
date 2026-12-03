# 登录：注册前确认与扫码登录（2026-11-26）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

- **事实来源**：客户端 `packages/auth-client`（`types.ts` 的 `signupRequiredOutcomeSchema`、QR 各响应
  schema 与 `AuthFlowState`，`qrLoginPayload.ts` 的二维码编解码，`client.ts` 的请求）；服务端仓
  `auth-server` 的 `services/{loginCapabilities,signupTicket,signup,qrLogin}.ts`、`routes/qrLogin.ts`
  与 `docs/auth-server/auth-server-api.md` A3 / I 节。两仓各自维护实现，不共享代码。
- **能力声明（opt-in）**：客户端在邮箱 / 手机 `verify-code`、`/api/auth/token`、原生三方登录的请求体
  里带 `capabilities: ["signup_confirmation_v1"]`；浏览器三方 / SSO 的 `authorize` 用逗号分隔的
  `capabilities` query，服务端冻结进事务与绑定票据，回调换码时沿用。**只有声明了的请求**，服务端在
  账号不存在时才返回 `{ status: "signup_required", signupTicket, channel, targetMasked? }`；未声明的调用方
  （旧 Desktop / Mobile、Console、cindy-host CLI）保持「验证即注册」。旧客户端的 `loginOutcomeSchema`
  是严格判别联合，收到新 status 会解析失败，所以这个 status 不能对未声明的调用方下发。
- **注册票据**：`POST /api/auth/signup { signupTicket }`，返回与其他登录相同的 `LoginOutcome`（可能继续
  `select_account` / `binding_required` 等）。票据 10 分钟、单次使用、绑定发起时的 deviceId；确认期间
  同一联系方式已被别处注册时合并进该账号，不重复建号。放弃确认不留下任何账号。
- **扫码登录只有一个方向**（`/api/auth/qr-login/handoffs`，2026-11-27 定）：已登录的电脑（「远程控制
  Cindy」弹窗）出码；未登录的手机扫码 `claim`；电脑 `state` 看到认领者后 `decision`（允许 / 拒绝）；
  手机 `poll` 领取令牌。电脑登录页不出码，手机也不能确认电脑登录。
  - 领取凭据：手机认领时自己生成 `pollSecret`，请求与服务端只出现
    `pollSecretHash = base64url(sha256(pollSecret))`；二维码里的 `scanToken` 证明扫码方确实看到了码。
    个人身份与企业身份都可以出码（2026-12-01 决策，含开了「SSO 优先」的企业；协助身份除外）：个人
    （非 SSO）会话出码时手机按 Passport 登录（`ok / select_account`）；企业或 SSO 会话出码时手机只拿到
    同一个企业身份（`ok`）。签发给手机的令牌 `amr=["qr"]`、不带账号对。接口形状不变，旧客户端无需改动；
    服务端以前对企业身份返回的 `QR_LOGIN_PERSONAL_ONLY` 已删除（客户端出码失败一律退回下载码）。
- **跨版本**：二维码里带电脑的 `region`。与手机安装的版本不同时，手机先询问是否切换，同意后直接向
  电脑所在区域 `claim` / `poll`，登录态区域随之切换；两区之间只传随机 id、摘要与区域标识，不传
  邮箱、手机号或令牌。用户同意切换前不向另一区域发请求。
- **二维码内容与系统相机直连（分两阶段灰度上线，避免存量 CN iOS 404）**：
  - 协议格式：`<官网规范域名>/<路径>?cindy_login=<base64url(JSON)>`（`v/k/r/i/t/n/p` 短字段，`k`
    固定为 `"h"`，见 `qrLoginPayload.ts`；`resolveQrLoginBaseUrl` 将 `cindy.com.cn` 归一为
    `cindy.cn`、`www.cindy.app` 归一为 `cindy.app`，保证 Universal Link 命中前不发生 302）。
  - **阶段一（纯 JS OTA，不改原生 fingerprint）**：Mobile 先具备外部深链拦截与认领能力（同时接收
    `/app/login?cindy_login=...`、旧版 `/download/?cindy_login=...` 与官网按钮自定义 scheme
    `cindycn://qr-login` / `cindy://qr-login`），`scanToken` 仅留内存不进路由；桌面端暂保持
    `/download/`，待阶段一 OTA 推送到存量中国版/国际版装机后再切 `/app/login`（避免已有
    `applinks:cindy.cn` 的存量 CN iOS 旧包先劫持 `/app/login` 落入 404）。
  - **阶段二（原生冷更 + 桌面切 `/app/login`）**：官网部署 `/app/login`、`/download/` 兼容横幅与
    `.well-known` 校验文件，Mobile `app.config.js` 补齐国际版 iOS Universal Links 与双市场 Android
    App Links，桌面切换出码路径至 `/app/login` 并更新提示文案。
  - App 内扫码与外部深链共用 `decodeQrLoginUrl` 解析，继续兼容旧版 `/download/?cindy_login=...` 链接；
    新增字段只能追加且可选，解码端对未知字段忽略、对缺失必填字段或未知 `k` 返回 `null`。
    未登录时从外部深链进入登录页，复用服务条款／隐私协议确认弹窗，同意后才认领；不同意、通过其他方式登录或本机待处理链接到期时丢弃请求。码本身是否过期仍由服务端判定。
    手机已登录时扫到二维码走添加账号模式，取消或过期不打断当前登录态，电脑允许后同账号无缝刷新、
    不同账号添加并切换。
- **发布顺序**：服务端（[xindong/cindy-server#1690](https://github.com/xindong/cindy-server/pull/1690)）
  先上线。服务端还不支持时客户端声明的 `capabilities` 被忽略，行为回到「验证即注册」，不报错；
  没有 `/api/auth/qr-login` 时「远程控制 Cindy」弹窗回落为普通下载二维码，其他登录方式不受影响。
- **轮询预算**：电脑弹窗只在打开时每 2 秒 `state` 一次，手机 `qr-waiting` 每 2 秒 `poll` 一次，均到期即停、
  不自动续期；单张码每端最多约 60 次请求。
- **本地 IPC**：Desktop 在既有 `auth:dispatch-login-action` 上新增 `confirm-signup` 动作，另增
  `auth:qr-handoff:{create,state,decide}` channel；只在本机 renderer ↔ main 之间使用，不进 device-link
  allowlist，也不经远程控制转发。
- **实现与回归**：`packages/auth-client/src/__tests__/client.test.ts`（signup / QR 请求与 payload
  编解码）、Desktop `LoginPage.pr2a.harness.test.tsx`「signup confirmation」、`authIpc.test.ts`、
  `useQrLoginHandoff.test.ts`、Mobile `browserAuthSession.test.tsx`
  「asks before creating an account…」「asks before switching editions…」；服务端
  `signupConfirmation.test.ts` 与 `qrLogin.test.ts`。
