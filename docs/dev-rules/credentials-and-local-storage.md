# 凭证与本地存储安全（红线）

> **读取时机**：修改凭证存储、safeStorage、OAuth/CLI 登录、userData 落盘或临时目录之前
> **适用路径**：`apps/desktop/src/main/secrets/**`、`apps/desktop/src/main/**/*{C,c}redential*.ts`、`apps/desktop/src/main/{devKeychain,safeStorage,authManager}.ts`、`apps/mobile/src/auth/secureStorage.ts`、`apps/harmony/entry/src/main/ets/services/{platform,cache,workspace,sso}.js`

- 凭证/令牌/私钥不得入仓、入日志、入 Renderer store；持久化秘密必须经 `safeStorage` / 系统钥匙串，加密不可用（含 Linux `basic_text`）时 fail-closed 不降级明文。
- **超时与瞬态故障不丢登录态（全平台）**：Desktop（macOS / Windows / Linux）与 Mobile 冷启动及运行时遇到启动闸超时、网络未就绪、DNS/代理失败、服务端 5xx/429 或凭证锁/对账暂不可用时，既不得删除持久化凭证，也不得将用户静默踢回空白登录页重走验证码；仅用户主动登出或认证服务返回明确确定性拒绝（如 `INVALID_REFRESH_TOKEN`、`REFRESH_TOKEN_EXPIRED`、`DEVICE_MISMATCH`、`MEMBERSHIP_DISABLED`、`ACCOUNT_UNAVAILABLE`）才退出登录。Desktop 启动闸（20 秒）超时只释放启动画面并保持隔离边界 fail-closed，存在已保存会话或凭证对账重试期间进入「正在恢复登录状态」（`recoveringSession`）并在后台持续恢复：纯本地网络失败（`status=0` 且无 `retryAt`）冷启动先经短随机阶梯（1.5–3s → 3–6s → 6–12s）再并入 1–2m → 2–4m → 4–8m → 5–10m 随机指数退避，网络变更、系统恢复或登录页真实连上认证服务时按有界随机抖动（1–3s 起步，指数封顶 60s）唤醒恢复；服务端 429/503/5xx 与 `Retry-After` 始终遵守长退避与冷却期限防惊群。凭证文件（`cindy_auth_session_v1.enc` 与账号库）一律原子写入并 `fsync` 落盘，启动读取自动从 `.bak` 恢复；macOS 与 Windows 打包版均启用锁屏后加密后端单次进程恢复（`authCredentialRecovery`）。
- Claude 订阅只经未修改官方 CLI 登录与直连 Anthropic，不设 `ANTHROPIC_BASE_URL` / `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`，不剥除 workspace settings guard，始终剥离继承的 `CLAUDE_SECURESTORAGE_CONFIG_DIR`。
+ Codex 共享登录仅用软链接（禁硬链接），Windows 无软链权限时回退独立 OAuth。
+ 测试仅用明显无效的假凭证，不读真实 `HOME`/userData。只验证不外泄时用普通文本；仅测试脱敏或识别逻辑时才用完整令牌格式。
- Desktop 的[参考汇率](protocol-compatibility/model-access-exchange-rate.md)存到 `userData/cache/usd-cny-rate.json`（`version`、`rate`、`publishedAt`），不含凭证，不按账号区分。冷启动先读回；未保存有效汇率时使用 6.7 兜底。
- 官方飞书的自动化授权和送达记录保存在当前账号目录。 `scheduled-feishu-grants.json` 记录计划标识、原任务摘要、绑定与计划定义指纹及确认代次，写入时清理已删除的计划，最多保留最近 1024 项。`scheduled-feishu-runs.json` 按运行标识摘要保留最近 1024 项文字和卡片送达结果，结果未知时保留原操作标识供重放。每个文件上限 512 KiB，跨进程加锁并原子替换；无法读取或超过体积上限时保留原文件，不从中授权。两个文件均不含消息正文或凭证，旧客户端忽略。
- 任务输入框未发送草稿由目标电脑（Desktop Main 与 `apps/host`）按当前账号落盘至 `composer-drafts.json`（保留 30 天、最多 200 条、单条正文 512 KiB，含文字、Tiptap 富文本与已预上传附件引用；草稿关联的 `cindy-media://blobs/` 受零引用 GC 保护），旧版 Renderer `localStorage` 键 `cindy.composerDraft.v1:owner:<账号>:<任务>` 在宿主确认写入后做一次性静默迁移；Desktop 远控待发队列按当前账号落盘至 `desktop-remote-outbox.json`（保留 30 天、最多 200 条，覆盖远控新建会话与后续消息，同样受媒体 GC 保护）。Mobile 端按 `(authRegion, accountId, deviceId, sessionKey)` 在 AsyncStorage 维护离线可读草稿缓存与断网发送后的 `pendingClear` 标记。侧栏「完成未读」绿点仍存 Renderer `localStorage` 键 `cindy.sessionAttentionDone.v1:<账号>:<任务>`（30 天、最多 500 条）。以上存储均不含凭证，恢复时不重放系统提醒。

## 自定义 MCP 凭证

- HTTP/SSE 请求头与 stdio 环境变量的全部值均经 `safeStorage` 加密，与配置一起保存。加密失败时拒绝写入。批量读取按记录隔离无法解密的项，保留原行，设置显示名称和传输类型并可删除。数据库查询失败需单独报告，不能当成空列表。
- stdio 列表和原生编辑表单只回显 `envKeys`。表单通过 `envChanges.set/remove` 替换或移除指定键，Main 合并并条件更新，避免覆盖并发修改。环境值仅经可信表单传给 Main 并注入对应子进程，禁止放进命令参数、全局环境、日志、错误、工具回执或 MCP App 页面。
- Bearer token 单独存放，表单将修改意图和配置一并交由 Main 串行保存。切到 stdio 时若配置写入失败应保留原凭证，切回 HTTP/SSE 前须清除旧 token，失败时不得发布新地址。已有连接始终使用同一版本的地址和凭证，防止新凭证发往旧地址。
