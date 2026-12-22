# SSH 远程任务工作目录外只读访问

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

SSH 远程任务中，Agent 常读写或交付任务工作目录之外的文件（如 `/tmp/...`、`~/...`、相邻仓库或全局配置）。为在不放宽写边界与侧边栏浏览边界的前提下支持查看、预览与下载这些交付物，`@cindy/remote-file-service` 新增两个只读绝对路径 RPC：

- `statAbs({ absPath, baseDir?, directoryArchive? })`：支持 POSIX 绝对路径与 `~` / `~/...` 展开，返回 `{ absPath, type, size, mtimeMs }`；打包目录时必须收到远端校验后的 `archiveRoot` 方可继续，旧回包缺该字段时拒绝打包。
- `readFileChunkAbs({ absPath, offset, length, baseDir?, maxBytes? })`：分片读取常规文件字节（与 `readFileChunk` 同返回形态）。

同时 `FILE_SERVICE_SCHEMA_VERSION` 从 `5` 升至 `6`，`FILE_SERVICE_BUNDLE_VERSION` 从 `0.2.10` 升至 `0.2.13`，RPC 错误码新增 `FORBIDDEN`。

## 安全边界

- **严格只读**：未新增任何 workdir 外列目录（`listDir`）、写入、创建、重命名、删除、搜索或 watch 能力；侧边栏文件浏览器仍严格限制在任务工作目录内。
- **统一敏感路径黑名单**：`filePathPolicy.ts` 抽至 `@cindy/file-browser-core`，由桌面本地、`device-link` `media:fetch` 与 SSH `remote-file-service` 共享同一套 `getSensitiveMediaBlocklist()` / `isPathAllowedAgainst()` 规则；`statAbs` / `readFileChunkAbs` 在 `realpath` 前后各校验一次，命中黑名单返回 `FORBIDDEN`。
- **打开后仍须满足路径边界**：`readFileChunkAbs` 仅读取常规文件。Linux 在读取前验证已打开句柄指向已授权的真实路径；macOS 打开时由内核拒绝真实路径各级的软链。无法验证时拒绝读取（例如 Linux 缺少 procfs），不会回退到不安全的读取方式。其他系统不提供此分片读取能力。
- **HTML 预览目录收口**：workdir 外的 HTML 预览将 `baseDir` 固定为入口 HTML 所在目录，远端 daemon 在词法与 `realpath` 双层拒绝越出该目录的伴随资源或软链逃逸。
- **共享任务访客不放宽**：被控桌面通过 `media:fetch` 代理 SSH 会话时，若调用来自共享任务访客（`sharedTask`），固定传 `allowOutsideWorkdir: false`，仍严格限制在任务工作目录内。
- **文件夹下载**：直连 SSH 由远端 daemon 校验，Device Link 本机目录由被控端校验。目录本身或其子树若与敏感路径重叠，拒绝整个归档，不跟随目录内软链。暂不支持经被控电脑二跳 SSH 下载目录，不回退到被控电脑的同名目录。

## 跨版本与多端兼容

- **Desktop ↔ SSH daemon**：Desktop 升级后通过 `FILE_SERVICE_SCHEMA_VERSION` / `FILE_SERVICE_BUNDLE_VERSION` 自动重部署远端 `~/.cindy/file-service` bundle，无需用户手工升级远端机器。
- **Device-Link 与自建 Relay**：未新增 channel、allowlist、relay 帧类型或持久化 schema；二跳场景（Desktop A / Mobile → Host Desktop → SSH）复用既有 `media:fetch`（`xdt-file://` + `sessionId`/`remoteHostId`/`workdir` 参数）。旧 Host Desktop 收到 workdir 外 SSH 媒体请求时仍返回 403，升级后自动生效；老移动端不发变化请求，行为不变。
- **Mobile 侧**：预览页与 chip 分享为 SSH 会话补齐 `sshMediaContext` 透传，单文件文本预览在 SSH 场景经 `media:fetch` 只读拉取（不误打被控桌面的本地 `text-file:read-preview`）；on-demand HTML 预览解除 SSH workdir 限制（legacy 枚举模式因依赖 `listDir` 仍限 workdir 内）。
