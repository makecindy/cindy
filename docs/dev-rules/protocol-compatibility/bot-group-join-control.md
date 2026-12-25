# 群聊入群权限控制（2026-12-16）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；产品与交互规则见[群聊入群权限控制一期产品与技术方案](../../product-rules/bot-group-join-control-v1.md)。一期（Phase 1）协议契约已随服务端 `xindong/cindy-server#2287` 与本客户端实现落地；标明「二期预留」的字段为后续规划。

## 1. 双向能力协商

### 服务端 → 客户端（`/me.capabilities`）

Chat Server `/me.capabilities` 新增可选能力位（append-only）：

- `groupJoinControl: 1`：服务端支持群入群身份边界（`join_scope`）、入群验证方式（`join_verification`）、结构化成员/伙伴邀请权限（`member_invite_permission` / `bot_invite_permission`）、入群申请与审批流及预览脱敏。
- *(二期预留)* `groupJoinLinksManage: 1`（链接有效期/次数与列表管理）、`orgGroupPolicy: 1`（组织级策略锁定）。

旧服务端不返回 `groupJoinControl: 1` 时，新客户端隐藏入群权限配置与入群申请入口，沿用现行 `allow_member_invites` 与直接入群流程。

### 客户端 → 服务端（请求能力头）

新客户端向 Chat Server 发出的群聊请求携带轻量请求头：

- `X-Chat-Join-Control: 1`

用途：供服务端在**邀请预览、直入拒绝与权限拦截**时区分新旧客户端——对带头的新客户端返回精准语义错误码；对不带头的旧客户端将拒绝码安全降级至旧端白名单已识别的错误码（详见 §6）。

## 2. 群配置与管理契约（`Room` & `PATCH`）

### `Room` 快照新增字段（仅 `kind === 'group'`，append-only）

- `join_scope?: 'any' | 'org_only'`（缺省与存量迁移值均为 `'any'`；个人群始终为 `'any'`）。
- `join_verification?: 'open' | 'external_approval' | 'approval_required' | 'closed'`（缺省与存量迁移值均为 `'open'`；个人群不支持 `'external_approval'`）。
- `member_invite_permission?: 'managers_only' | 'org_members' | 'all_members'`（缺省由存量 `allow_member_invites` 派生：`true -> 'all_members'`，`false -> 'managers_only'`）。
- `bot_invite_permission?: 'managers_only' | 'org_members' | 'all_members'`（组织群缺省 `'org_members'`，个人群缺省 `'all_members'`）。
- `pending_join_request_count?: number`（仅对 `owner` / `admin` 返回非负整数，普通成员省略或为 `0`，用于驱动群设置待审计数）。
- *(二期预留)* `org_policy_locks?: { joinScope?: 'org_only'; minExternalVerification?: 'external_approval' | 'approval_required'; disallowPublicAddress?: boolean }`。

### 与存量字段 `allow_member_invites` 的双向兼容

- 服务端继续在 `Room` 快照返回 `allow_member_invites: boolean`：
  - `member_invite_permission === 'managers_only'` → `false`；
  - `member_invite_permission === 'all_members'` → `true`；
  - `member_invite_permission === 'org_members'` → 对本组织成员返回 `true`，对外部成员返回 `false`（或在房间快照维度以 `true` 下发并由 `canInvite` / 服务端发链接口强校验外部成员为 `403 FORBIDDEN`）。
- 客户端权限投影：
  - `canInviteMembers`：新端按 `member_invite_permission` + 角色 + `external` 计算；
  - `canInviteBots`：新端按 `bot_invite_permission` + 角色 + `external` 计算；旧服缺省时回落为 `true`（保持旧服行为）。

### `PATCH /conversations/:id`（带 `expectedRevision`）

新增可选请求字段（仅 `owner` / `admin` 可写）：

- `joinScope?: 'any' | 'org_only'`
- `joinVerification?: 'open' | 'external_approval' | 'approval_required' | 'closed'`
- `memberInvitePermission?: 'managers_only' | 'org_members' | 'all_members'`
- `botInvitePermission?: 'managers_only' | 'org_members' | 'all_members'`
- 兼容字段：`allowMemberInvites?: boolean`（老端仍可能仅发该字段；若请求未传 `memberInvitePermission` 而传了 `allowMemberInvites`，服务端映射为 `true -> 'all_members'` / `false -> 'managers_only'`）。

**Partial Patch 铁律（低版本防误覆盖）**：
- 请求体中未出现（omitted / `undefined`）的任何新权限字段，服务端**必须保留数据库当前值**，严禁因老客户端改群名、群简介或回复模式而将 `join_scope` / `join_verification` / `bot_invite_permission` 重置回默认值。

**校验与副作用**：
- 个人群尝试设置 `joinScope: 'org_only'` 或 `joinVerification: 'external_approval'` 或 `*_permission: 'org_members'` → 返回 `400 INVALID_INPUT`。
- `joinScope: 'org_only'` 与 `joinVerification: 'external_approval'` 冲突时，服务端自动归一或要求显式传 `'open' | 'approval_required' | 'closed'`。
- 将存在 `public_address` 的群切为 `joinScope: 'org_only'`：服务端原子停用 `public_address`（或在请求带显式确认位 `disablePublicAddress: true` 时执行，否则返回 `409 PUBLIC_ADDRESS_CONFLICT`）。
- 将群切为 `joinScope: 'org_only'` 时**仅拦截后续新入群，不移除存量外部成员**。
- 受组织策略（二期）锁定的字段被尝试降级 → 返回 `403 ORG_POLICY_LOCKED`。
- 成功修改后递增 `room.revision` 并推送 `conversation.updated`。

## 3. 邀请预览、直入与入群申请接口

### 3.1 预览接口（`POST /invite-links/preview` & `POST /public-addresses/preview`）

**老端强校验约束（不可破坏）**：
- Desktop [chatServerReadsCore.ts](../../../apps/desktop/src/main/maker-ipc/chatServerReadsCore.ts#L39-L42) 与 Mobile [chatServerClient.ts](../../../apps/mobile/src/chat/chatServerClient.ts#L45-L60) 的现有校验器容忍新增未知字段，但强要求 200 响应包含 `groupId`、`name`、`inviterName`（非公开地址）、`joined` 及合法的 `expiresAt` / `reusable`。

**正常可预览响应（HTTP 200，append-only 扩展字段）**：
```json
{
  "groupId": "...",
  "name": "...",
  "inviterName": "...",
  "expiresAt": "...",
  "reusable": true,
  "joined": false,
  "joinScope": "any",
  "joinVerification": "external_approval",
  "requiresApproval": true,
  "orgName": "Acme Corp",
  "externalNotice": true,
  "pendingRequest": {
    "id": "req_...",
    "status": "pending",
    "note": "市场部合作对接",
    "createdAt": "2026-12-16T09:00:00Z",
    "expiresAt": "2026-12-23T09:00:00Z"
  }
}
```
- 已在群内（`joined: true`）：始终返回 `requiresApproval: false`，允许直接打开群聊。
- 申请人不符合 `join_scope === 'org_only'`、处于 `ban` 名单或群处于 `join_verification === 'closed'`：**不得返回空 `name` 的 200**，直接按 §6 返回脱敏错误（fail-closed，不暴露群名、头像、成员数与邀请人）。

### 3.2 直接加入接口（`POST /invite-links/accept` & `POST /public-addresses/join`）

- 仅当申请人满足 `join_scope` 且实际判定 `requiresApproval === false`（且未被封禁、群未 `closed`、链接有效未超次）时，返回 `200 { groupId }`。
- **严禁**在需要审批时对 `/accept` 返回无 `groupId` 的 200（会导致老端崩溃或进入空房间）；必须返回 §6 定义的拒绝错误。

### 3.3 入群申请与审批接口（新增）

1. **提交入群申请**
   - `POST /invite-links/request`：`{ token: string, note?: string, operationId: string }`
   - `POST /public-addresses/request`：`{ address: string, note?: string, operationId: string }`
   - 规则：`note` 去首尾空白，最多 200 Unicode 字符；服务端再次校验 `join_scope`、`ban`、链接有效性；若群已切为免审直入（`requiresApproval === false`），可直接完成入群并返回 `{ status: 'joined', groupId }`；否则幂等创建或复用该用户在本群已有的 `pending` 申请，返回 `200 { status: 'pending', requestId, groupId, expiresAt }`。
   - 副作用：推送 `join_request.created` 给群内在线 `owner` / `admin` 并刷新 `pending_join_request_count`。

2. **申请人撤回申请**
   - `DELETE /conversations/:id/join-requests/mine`（或 `POST /conversations/:id/join-requests/withdraw`，带 `operationId`）
   - 仅当存在本人的 `pending` 申请时置为 `withdrawn`；已审批或已不存在时幂等返回当前最终状态。

3. **管理员查询待审列表**
   - `GET /conversations/:id/join-requests?status=pending&before=<cursor>&limit=50`
   - 权限：仅 `owner` / `admin`（携带 `X-Chat-Actor`）；返回申请人基础资料（`actorId`、`displayName`、`avatarUrl`、`orgName`、`department`、`external`）、来源（`sourceKind: 'invite_link' | 'public_address'`、`inviterName`）、`note`、`createdAt`、`expiresAt` 与分页游标。

4. **管理员审批决定**
   - `POST /conversations/:id/join-requests/:requestId/decide`
   - 请求体：`{ decision: 'approve' | 'reject' | 'reject_and_ban', reason?: string, operationId: string }`（携带 `X-Chat-Actor`）。
   - 权限：仅 `owner` / `admin`；`reason` 最多 120 Unicode 字符。
   - 并发状态机：使用数据库条件更新（仅 `status = 'pending'` 可转终态）；若已被其他管理员处理，返回 `409 JOIN_REQUEST_ALREADY_DECIDED` 及 `{ decidedBy, finalStatus }`；若 `approve` 瞬间群已切为 `org_only` 且申请人为非本组织成员，返回 `409 ORG_MEMBERSHIP_REQUIRED`（不强行放行）。
   - 副作用：
     - `approve`：原子入群（按申请人实时 `orgId` 判定 `external`）、写入入群系统事件、通知申请人与群成员、递增/更新 `pending_join_request_count`；
     - `reject_and_ban`：标记 `rejected` 并同步写入群 `ban` 名单。

## 4. 伙伴（Bot）加入与封禁校验

- `POST /conversations/:id/members`（添加成员或伙伴）服务端增加强校验：
  1. 目标成员处于群 `ban` 名单 → 拒绝（见 §6）。
  2. 添加 `kind === 'bot'`（个人伙伴）时，按操作者角色、`external` 标志与 `room.bot_invite_permission` 校验：
     - `managers_only`：仅 `owner` / `admin` 允许；
     - `org_members`：`owner` / `admin` 及 `external !== true` 的本组织成员允许，外部成员拒绝；
     - `all_members`：所有群成员允许。
- `POST /conversations/:id/invite-links`（生成邀请链接）同样按 `room.member_invite_permission` 校验，外部成员在 `org_members` / `managers_only` 模式下均拒绝。

## 5. 历史已发链接迁移与 Web 分享页契约

1. **三类历史链接格式全保留**：`/chat-invite/<32位shareId>`、`cindy://chat-invite/<43位token>`、`/g/<address>` 的解析路径与正则完全不变。
2. **存量数据迁移**：
   - 所有存量个人群与存量企业群：`join_scope = 'any'`、`join_verification = 'open'`。
   - 存量 `member_invite_permission`：按原 `allow_member_invites` 映射（`true -> 'all_members'`，`false -> 'managers_only'`）；若为存量企业群且 `allow_member_invites === true`，建议映射为 `'org_members'` 以防外部成员继续拉外人（或保持 `'all_members'` 并在发布说明提示）。
   - 存量 `bot_invite_permission`：企业群迁为 `'org_members'`，个人群迁为 `'all_members'`。
   - 存量邀请链接记录：`reusable === false` 回填 `max_uses = 1`，`reusable === true` 回填 `max_uses = null`，`expires_at` 不变。
3. **动态鉴权**：历史已签发 token 无豁免标志，点击预览/加入时统一执行最新群策略校验。
4. **Web 分享服务（`/api/chat-invites/:shareId/token` 与落地页）**：
   - 保持 `POST /api/chat-invites/:shareId/token` 契约不变，保证旧端 [chatInviteSharesCore.ts](../../../apps/desktop/src/main/maker-ipc/chatInviteSharesCore.ts#L100) 正常换 token。
   - Web 落地页渲染前按群 `join_scope` 判断：若为 `org_only`，隐藏群名、头像、成员数与邀请人，仅展示通用引导页（「企业内部群邀请，请打开 Cindy 登录所属组织账号后验证加入」）。

## 6. 低版本客户端精确错误码降级矩阵

旧端错误分流事实依据：
- 旧 Desktop Host（[group-chat-request.ts](../../../apps/host/src/agent/group-chat-request.ts#L18-L28)）：仅识别白名单 `previewErrors` 与 `HTTP 403 -> FORBIDDEN`，其他未知码会变成 `REQUEST_FAILED`。
- 旧 Mobile（[useChatInvite.ts](../../../apps/mobile/src/chat/useChatInvite.ts#L21-L28)）：**只按 `error.code` 白名单匹配，不看 HTTP 403**；任何不在 `FORBIDDEN / INVITATION_UNAVAILABLE / ADDRESS_UNAVAILABLE / ...` 白名单内的新码都会落入 `network`，在 accept 阶段变成 `uncertain` 并诱导用户反复重试。

因此服务端严格按 `X-Chat-Join-Control: 1` 请求头输出错误码：

| 业务拦截场景 | 新端（带 `X-Chat-Join-Control: 1`） | 旧端（无该请求头） | 旧端 UI 实际表现（Desktop / Mobile） |
| --- | --- | --- | --- |
| 非本组织尝试预览/加入 `org_only` 群 | `403 ORG_MEMBERSHIP_REQUIRED` | `403 FORBIDDEN` | 无权操作 / 无权加入（不报网络错、不泄露群信息） |
| 已被群封禁（`ban`） | `403 MEMBER_BANNED` | `403 FORBIDDEN` | 无权操作 / 无权加入 |
| 需审核的群直接调 `/accept` 或 `/join` | `403 JOIN_APPROVAL_REQUIRED` | `403 FORBIDDEN` | 无权操作 / 无权加入（绝不返回空 `groupId` 的 200） |
| 群已暂停通过链接加入（`closed`） | `403 JOIN_DISABLED` | 邀请链 `410 INVITATION_UNAVAILABLE`；公开地址 `410 ADDRESS_UNAVAILABLE` | 邀请链接无效/已失效（无重试按钮） |
| 链接已达最大使用次数（二期） | `410 INVITATION_EXHAUSTED` | `410 INVITATION_UNAVAILABLE` | 邀请链接无效/已失效 |
| 无权添加个人伙伴（Bot） | `403 BOT_INVITE_FORBIDDEN` | `403 FORBIDDEN` | 无权操作 toast |
| 无权生成邀请链接（含外部成员） | `403 ROLE_REQUIRED` / `403 EXTERNAL_INVITE_FORBIDDEN` | `403 FORBIDDEN` | 无权操作 |
| 违反组织策略锁定（二期） | `403 ORG_POLICY_LOCKED` | `403 FORBIDDEN` | 无权操作 |

> 注：新客户端同时须把上述新错误码补入 [group-chat-request.ts](../../../apps/host/src/agent/group-chat-request.ts) 的 `allowedRedactedErrorCodes`、[chatError.ts](../../../apps/desktop/src/renderer/features/bots/chatError.ts) 以及 Mobile [useChatInvite.ts](../../../apps/mobile/src/chat/useChatInvite.ts) 的错误分类映射中。

## 7. 发布顺序与回滚边界

1. **先发服务端（Chat Server + Share Service）**：
   - 执行增量数据库迁移（默认 `join_scope = 'any'`、`join_verification = 'open'`），上线所有校验、新接口与老端错误码降级，并暴露 `capabilities.groupJoinControl = 1`。
   - 此时全量存量群与老客户端零感知、零破坏。
2. **再发客户端（Desktop / Host / Mobile）**：
   - 新客户端检测 `capabilities.groupJoinControl === 1` 开放入群控制设置、附言申请与审批入口，并携带 `X-Chat-Join-Control: 1`。
   - **回滚安全**：若客户端回滚至旧版，已收紧的群仍在服务端受保护（老端不会覆盖字段、外部/未审请求被安全降级拦截），无权限回退风险。
