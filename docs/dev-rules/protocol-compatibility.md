# 跨端协议兼容

> **读取时机**：修改 `packages/{device-link*,*-protocol}/**` 或跨端 wire payload / allowlist 之前
> **适用路径**：`packages/{device-link*,*-protocol}/**`、`apps/{desktop/src/main,mobile/src}/device-link/**`

- 客户端与服务端独立发布、不共享代码仓。新增字段必须 append-only 且带旧端降级；不兼容变更须声明升级窗口并同步两端校验器与 fixture。
- Ghost manifest（`packages/plugin-protocol/src/manifest.ts` 与 `apps/desktop/src/shared/ghost.ts`）必须保留未知扩展字段/能力动作不拒绝，仅校验已知结构与安全路径；客户端不含内置插件种子。
- **自建中转同步维护（硬性要求）**：任何影响 `packages/device-link-relay` 的改动须在同一次改动完成适配并运行 `pnpm --filter @cindy/device-link-relay run interop`。

## 消息来源定位

- 任务来源锚点 `senderMessageClientId`、`createdBySession.messageClientId` 和群聊来源的 `messageId` / `threadRootId` 均为可选字段。宿主只选发送侧可见对话中的消息；向共享任务访客脱敏时不保留任务来源锚点。缺失或无效时仍可打开有权访问的来源任务或群聊。
- Orca 远端 Worker 的主动回报可在既有 `…:bridge` 请求携带 `senderMessageClientId`。自动回报只从已有历史读取中取匹配的可见输入；`reportedInputClientIds` 只用于结算，不作定位兜底。旧客户端忽略新字段，不新增通道、网络往返、relay 帧或数据库迁移。

## 本机企业模型转发

在既有宿主选型 `acp-plugin:<实例>:<引擎>@<供应商>` 上，v3 `harnesses[].enterpriseModelRelay?: { protocol: 'anthropic-messages' }` 独立声明企业 BYOK 能力。仅当前组织市场来源或当前组织 Forge 作者自测，且 receipt `approvedEnterpriseModelRelay` 记录本引擎时可用；旧 receipt 缺字段不授权、不迁移，普通引擎和宿主代理不变。发布该能力前的宿主保留未知的引擎扩展，但不会启用企业转发。理解本期协议的宿主安装新包时只接受 `enterpriseModelRelay` 对象中的 `protocol`，有额外字段就会拒装；扩展只在同一个引擎声明中追加可选的同级字段。声明格式由 plugin-protocol 校验；存量快照只忽略不合规的企业转发字段而保留普通引擎。

Desktop 本机以固定 argv `--cindy-enterprise-model-relay-url` 和两个仅包装进程可用的环境变量 `CINDY_ENTERPRISE_MODEL_RELAY_TOKEN` / `CINDY_ENTERPRISE_MODEL_RELAY_METADATA` 交付。只允许该进程选中的一对企业供应商和对话模型，真凭证只在 Main 的 HTTPS 出站使用，不跟随重定向。只开放 `POST /v1/messages`；本地鉴权失败不出网。不新增 ACP、Device Link 或中转协议的字段、通道或发送失败码；旧 Host 不发这些参数。启动时撤权的消息沿用既有「未发送」投影：只有用户手动重试才重新校验授权并尝试发送，后续消息和断网恢复不会代为重发。本机任务允许同账号远程操作和共享任务访客发消息，仍以执行电脑当前账号复核授权与归属用量；第一版不支持 Node Host、在其它电脑执行或通过供应商分享借用。现有 argv、环境变量名称及元数据字段含义不变；元数据扩展只追加可选字段。Bearer 是当前会话包装进程有时限、可重复使用的凭证，不是每次请求用一次。`models.enterprisePluginRelay` 只说明这个宿主支持同一套进程契约，不表示某条远程路由可用。作者契约见随包手册「本机引擎使用企业模型」。
