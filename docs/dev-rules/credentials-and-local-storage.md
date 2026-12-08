# 凭证与本地存储安全（红线）

> **读取时机**：修改凭证存储、safeStorage、OAuth/CLI 登录、userData 落盘或临时目录之前
> **适用路径**：`apps/desktop/src/main/secrets/**`、`apps/desktop/src/main/**/*{C,c}redential*.ts`、`apps/desktop/src/main/{devKeychain,safeStorage,authManager}.ts`、`apps/mobile/src/auth/secureStorage.ts`

- 凭证/令牌/私钥不得入仓、入日志、入 Renderer store；持久化秘密必须经 `safeStorage` / 系统钥匙串，加密不可用（含 Linux `basic_text`）时 fail-closed 不降级明文。
- Linux 独立 Host 在无 Secret Service 环境下可通过 `options.credentialKeyFile` / `CINDY_HOST_CREDENTIAL_KEY_FILE` 显式指定密钥文件路径，文件须为普通文件且仅属主可访问（`(mode & 0o077) === 0`），加密格式沿用 `v11`。文件缺失、非普通文件、权限过宽或去空白后为空时，必须返回 `CREDENTIAL_STORE_UNAVAILABLE` 并说明原因，禁止回退到密钥环或明文。
- Claude 订阅只经未修改官方 CLI 登录与直连 Anthropic，不设 `ANTHROPIC_BASE_URL` / `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`，不剥除 workspace settings guard，始终剥离继承的 `CLAUDE_SECURESTORAGE_CONFIG_DIR`。
+ Codex 共享登录仅用软链接（禁硬链接），Windows 无软链权限时回退独立 OAuth。
+ 测试仅用明显无效的假凭证，不读真实 `HOME`/userData。只验证不外泄时用普通文本；仅测试脱敏或识别逻辑时才用完整令牌格式。
- Desktop 的[参考汇率](protocol-compatibility/model-access-exchange-rate.md)存到 `userData/cache/usd-cny-rate.json`（`version`、`rate`、`publishedAt`），不含凭证，不按账号区分。冷启动先读回；未保存有效汇率时使用 6.7 兜底。
- 官方飞书的自动化授权和送达记录保存在当前账号目录。 `scheduled-feishu-grants.json` 记录计划标识、原任务摘要、绑定与计划定义指纹及确认代次，写入时清理已删除的计划，最多保留最近 1024 项。`scheduled-feishu-runs.json` 按运行标识摘要保留最近 1024 项文字和卡片送达结果，结果未知时保留原操作标识供重放。每个文件上限 512 KiB，跨进程加锁并原子替换；无法读取或超过体积上限时保留原文件，不从中授权。两个文件均不含消息正文或凭证，旧客户端忽略。
- 任务输入框未发送草稿由目标电脑（Desktop Main 与 `apps/host`）按当前账号落盘至 `composer-drafts.json`（保留 30 天、最多 200 条、单条正文 512 KiB，含文字、Tiptap 富文本与已预上传附件引用；草稿关联的 `cindy-media://blobs/` 受零引用 GC 保护），旧版 Renderer `localStorage` 键 `cindy.composerDraft.v1:owner:<账号>:<任务>` 在宿主确认写入后做一次性静默迁移；Desktop 远控待发队列按当前账号落盘至 `desktop-remote-outbox.json`（保留 30 天、最多 200 条，覆盖远控新建会话与后续消息，同样受媒体 GC 保护）。Mobile 端按 `(authRegion, accountId, deviceId, sessionKey)` 在 AsyncStorage 维护离线可读草稿缓存与断网发送后的 `pendingClear` 标记。侧栏「完成未读」绿点仍存 Renderer `localStorage` 键 `cindy.sessionAttentionDone.v1:<账号>:<任务>`（30 天、最多 500 条）。以上存储均不含凭证，恢复时不重放系统提醒。
