# 群聊入群权限控制一期产品与技术方案

> **状态**：一期（Phase 1）已落地（服务端见 `xindong/cindy-server#2287`，客户端含 Shared / Host / Desktop / Mobile）；二期（Phase 2）企业后台策略与链接管理仍为规划项。权威群聊规则见 [伙伴群聊](bot-group-chat.md)，跨端协议与低版本兼容契约见 [群聊入群权限控制协议兼容](../dev-rules/protocol-compatibility/bot-group-join-control.md)。

## 1. 目标与现状缺口

解决当前群聊邀请链接和公开地址缺少身份验证与入群门槛的问题，同时面向未来企业与组织协作场景建立可持续演进的入群治理模型，且对个人用户的轻量使用保持零额外配置负担。

基于当前客户端仓代码的事实基线：

- **已有底座**：账号已区分个人与组织身份（`membershipKind: 'personal' | 'org'`、`orgId`、`orgName`、`membershipRole`）；房间已有 `org_id`、`org_name`、`external`；成员已有 `role: 'owner' | 'admin' | 'member' | 'guest'`、`department`、`external` 与 `guestAccess`；成员动作协议已预留 `ban` / `unban`。
- **核心缺口**：
  1. **入群无身份校验**：拿到邀请链接或公开地址后，任意账号可直接加入，企业内部群链接外泄即导致外部账号直接入群。
  2. **缺少入群审核与暂停入群**：目前群设置仅控制「是否允许普通成员生成邀请链接」（`allow_member_invites`），无法开启管理员审批或暂停通过链接加入。
  3. **未鉴权前预览存在信息泄露**：受限群在校验入群资格前直接返回群名与邀请人信息。
  4. **伙伴（Bot）接入未纳入同套治理**：`ChatGroupInviteMenu` 中「邀请我的伙伴」目前对所有群成员常开，外部成员或普通成员可不受约束地将个人伙伴拉入企业群。

## 2. 已确认产品裁决

1. **默认宽松、按需收紧**：无论是个人群还是企业/组织群，**新建群与存量群统一默认「都可加入（`any`）+ 直接加入（`open`）」**，由群主/管理员按需手动收紧为「仅限本组织」或「需审核」。未来企业管理员可在组织后台通过组织级策略（Org Policy）统一修改本组织新建群的默认策略或锁定下限。
2. **收紧策略仅拦新、不踢旧**：群主/管理员将群从「允许外部成员（`any`）」收紧为「仅限本组织（`org_only`）」时，**仅拦截后续新的外部账号加入，不自动移出存量外部成员**；操作确认时明确告知当前群内已有外部成员数量，管理员可随后在成员页按需手动移出。
3. **伙伴（Bot）加入权限一期同步纳管**：与人员邀请权限同处治理，默认禁止外部成员（`external: true`）拉入新成员或添加自己的伙伴，并允许群主/管理员控制普通成员是否可向群内添加个人伙伴。
4. **历史已发链接动态鉴权**：历史发出的邀请短链、Token 链与公开地址全部保留兼容、无需重发，但**不享有权限豁免**——点击时一律按群当前实时生效的入群策略与申请人实时身份校验。
5. **低版本安全降级（Fail-Closed）**：旧客户端连新服务端时不得绕过审批、不得因未知错误码误报网络故障/诱导循环重试、不得因旧端修改群名而覆盖新权限字段；新客户端连旧服务端按 `capabilities` 隐藏新入口、原样运行。

## 3. 权限模型设计

以「3 个正交群级维度 + 1 层企业组织策略兜底」表达全部入群控制，避免将配置膨胀为难以理解的权限矩阵。

### 3.1 身份边界（`joinScope`：谁有资格进）

- **`any`（所有人可加入，默认值）**：个人账号与任意组织账号均有资格加入；在组织群中，非本组织成员加入后自动标记 `external: true` 并展示「外部」徽标。
- **`org_only`（仅本组织成员，仅组织群可选）**：服务端强制校验申请人的 `orgId === room.org_id`。非本组织账号与个人账号直接拦截，且在预览阶段执行 fail-closed 脱敏（不暴露群名、成员数、头像与邀请人）。
- **与公开地址（`publicAddress`）互斥**：
  - `org_only` 群禁止设置或开启公开地址；
  - 若群已存在公开地址并切换为 `org_only`，确认弹窗须明确提示「切换后将停用公开群地址 `/g/<address>`」，确认后同步停用公开地址。
- **二期预留扩展**：后续面向大型企业可在 `joinScope` 下平滑扩展部门白名单、指定合作组织 ID（`allowedOrgIds`）或认证邮箱域名白名单（`allowedDomains`），不改变一期核心模型。

### 3.2 入群验证方式（`joinVerification`：怎么进）

- **`open`（直接加入，默认值）**：满足身份边界且链接有效即可直接入群。
- **`external_approval`（仅外部成员需审核，仅组织群且 `joinScope === 'any'` 时可选）**：本组织同事凭有效链接免审直入；非本组织与个人账号必须提交入群申请，由群主/管理员审批通过后入群。
- **`approval_required`（所有人需审核）**：通过邀请链接或公开地址入群均需群主/管理员审批（群主/管理员直接发起的定向拉人可免审）。
- **`closed`（暂停通过链接加入）**：暂停所有邀请链接与公开地址的入群和申请（历史链接暂不可用，恢复放开后未过期的链接重新生效）。

### 3.3 邀请权限与伙伴接入权限

将现有单一开关 `allow_member_invites` 演进为结构化权限（保持向后兼容）：

- **邀请新成员权限（`memberInvitePermission`）**：
  - `managers_only`（仅群主和管理员，默认值，与现行 `allow_member_invites = false` 一致）
  - `org_members`（仅本组织成员，仅组织群可选；允许本组织普通成员邀请，**明确禁止外部成员拉人**）
  - `all_members`（全员可邀请，与现行 `allow_member_invites = true` 一致）
- **添加伙伴（Bot）权限（`botInvitePermission`）**：
  - `managers_only`（仅群主和管理员）
  - `org_members`（仅本组织成员，**组织群默认值**：本组织成员可按需添加自己的伙伴，外部成员不可向企业群拉入外部伙伴）
  - `all_members`（全员可添加，**个人群默认值**）
  - **收紧原则**：同样遵循「拦新不踢旧」，修改 `botInvitePermission` 不自动移除已在群内的伙伴，管理员可按需手动移除。

### 3.4 邀请链接凭证治理

- **一期必做**：保留现有单条生成与撤销（`revoke`）；在邀请链接弹窗明确展示当前群的入群门槛摘要（例如「仅本组织成员可加入」「外部成员需审核」「所有人需审核」），避免邀请人发错群或误解链接效力。
- **二期增强**：支持生成链接时选择有效期（24 小时 / 7 天 / 30 天 / 长期）与最大使用次数（单次 / 限次 / 不限），并在群管理提供「有效链接管理」列表与一键重置全部链接。

### 3.5 企业组织级策略兜底（Org Policy，二期企业后台接入）

企业后台策略在服务端作为高于群主设置的硬红线（ceiling），客户端从房间快照读取 `org_policy_locks` 仅作只读展示与置灰提示：

- **默认建群策略覆盖**：组织管理员可将本组织新建群默认 `joinScope` 设为 `org_only`（覆盖全局 `any` 默认值）。
- **外部群总开关（`allowExternalGroups`）**：关闭时，群主不可将群切为 `any`，且全局禁用公开地址。
- **外部入群强审（`requireExternalApproval`）**：开启时，所有允许外部成员的群不可降级为外部免审（`open`）。
- **成员离职联动**：员工移出组织或账号停用时，服务端自动将其移出所有 `org_only` 群并吊销其创建的有效邀请链接。
- **审计日志**：记录入群策略变更、审批同意/拒绝/拉黑、链接创建/吊销与外部成员进出记录。

## 4. 完整生命周期闭环

### 4.1 群设置配置（Desktop & Mobile）

- **入口**：Desktop [ChatGroupSettings.tsx](../../apps/desktop/src/renderer/features/bots/ChatGroupSettings.tsx)「群管理 → 成员权限」、Mobile [ChatGroupSettingsSheet.tsx](../../apps/mobile/src/session/ChatGroupSettingsSheet.tsx)「群管理」；仅 `owner` / `admin` 可见可改，提交携带 `expectedRevision` 乐观锁。
- **个人群视图（极简）**：仅展示「入群方式（直接加入 / 需管理员审核 / 暂停通过链接加入）」「谁可以邀请成员（仅群主和管理员 / 全员）」「谁可以添加伙伴（仅群主和管理员 / 全员）」，**不出现任何组织/企业概念**。
- **企业/组织群视图**：增加「成员范围（所有人可加入 / 仅本组织成员）」，并在「入群方式」中对 `any` 状态提供「外部成员需审核」档位，在邀请/添加伙伴权限中提供「仅本组织成员」档位；若某项受组织策略锁定，置灰并展示单行说明。
- **状态联动与回退闭环**：
  - `any → org_only`：若群内已有 `N > 0` 名外部成员，弹出确认提示「当前群内已有 N 位外部成员，切换后仅阻止新的外部成员加入，已有成员不会被移出」；若同时存在公开地址，合并告知将停用公开地址。
  - `org_only → any`：允许随时放开；若原 `joinVerification` 无效则保持 `open`（或按组织策略回落至 `external_approval`）。
  - `closed ↔ open / approval`：随时可暂停与恢复，暂停期间界面提示「已暂停通过链接加入，恢复后未过期的链接将继续可用」。

### 4.2 受邀者端预览与加入/申请闭环

- **直接可入（`requiresApproval: false`）**：沿用现有群资料预览页 → 点击「加入群聊」直接入群。
- **需要审批（`requiresApproval: true`）**：
  1. 预览页展示群名、头像、邀请人/公开群说明及提示「需群主或管理员审核通过后加入」，提供可选单行/多行附言输入框（上限 200 字符，如说明部门或来意）。
  2. 主按钮为「申请加入」；提交后立即转为「已提交申请，等待审核」状态，支持点击「撤回申请」。
  3. 同一用户对同一群保持**幂等单条 `pending` 申请**：重复打开同一群的新旧链接直接展示当前待审态，不重复建单。
  4. 待审申请超过有效期（默认 7 天）自动过期关闭，允许重新提交；被拒绝后允许携带新附言再次申请（除非被管理员「拒绝并拉黑」）。
  5. 审批通过后，申请人自动入群并同步到群列表（推送 `conversation.created` / `membership.joined`）；被拒绝时收到轻提示（可选展示管理员填写的拒绝说明）。
- **无资格被拒（Fail-Closed）**：
  - **非本组织成员（`ORG_MEMBERSHIP_REQUIRED`）**：预览阶段直接拦截，不展示群名、成员数与邀请人，明确文案「此群仅限所属组织成员加入；如果你属于该组织，请切换至对应的企业账号后重试」，提供「切换账号」快捷引导（不自动登出当前账号）。
  - **已被封禁（`MEMBER_BANNED`）**：直接提示「你无法加入此群」，不可提交申请。
  - **暂停链接加入（`JOIN_DISABLED`）**：提示「该群已暂停通过链接加入，请联系群管理员」。

### 4.3 管理员端审批闭环

- **入口与通知层级**：
  - 在群设置/成员页顶部展示「入群申请（N）」条目；当群存在待审申请时，群设置图标展示中性轻提醒点，**不侵入主群消息时间线、不破坏外层侧栏「蓝点仅代表 `@我`」的既定规则**（见 [伙伴群聊](bot-group-chat.md)）。
- **审批卡片信息**：申请人头像、姓名、组织名称/部门（同组织）或「外部」徽标（非本组织）、来源（邀请人姓名 / 公开地址）、申请时间与申请附言。
- **审批动作**：
  - **同意**：原子将申请人加入群成员（自动按其当前 `orgId` 判定 `external`）并将申请置为 `approved`；写入标准入群系统事件。
  - **拒绝**：将申请置为 `rejected`（支持可选拒绝理由，最多 120 字符）。
  - **拒绝并拉黑**：将申请置为 `rejected` 同时写入群 `ban` 名单，阻止其后续通过任意链接再次申请或直入。
- **并发与边界**：多管理员同时操作同一条申请时由服务端乐观锁保证先到先得，后操作方收到「已由 XXX 处理」结果并静默刷新列表；若审批同意瞬间群已切换为 `org_only` 且申请人为外部账号，服务端返回冲突提示，需管理员先调整群策略或拒绝申请。

### 4.4 伙伴（Bot）加入群边界

- Desktop [ChatGroupInviteMenu.tsx](../../apps/desktop/src/renderer/features/bots/ChatGroupInviteMenu.tsx) 与 Mobile 群邀请入口统一基于服务端下发的 `canInviteMembers` 与 `canInviteBots`（由角色、`external` 状态与 `memberInvitePermission` / `botInvitePermission` 计算）决定入口可用性：
  - 无权邀请成员时，「邀请朋友」置灰并提示原因；
  - 无权添加伙伴时，「添加我的伙伴」置灰并提示原因（外部成员提示「外部成员不可向本群添加伙伴」，普通成员提示「仅群主和管理员可添加伙伴」）；
  - 服务端在 `POST /conversations/:id/members` 做最终权威校验，防止绕过 UI。

## 5. 历史链接与低版本兼容摘要

详细字段、请求头与状态码降级矩阵见 [群聊入群权限控制协议兼容](../dev-rules/protocol-compatibility/bot-group-join-control.md)，核心原则如下：

- **历史链接**：URL 格式、短链换 token 与公开地址全保留；存量群默认迁为 `any + open`，个人群与现有外部合作群零感知；任何群一旦收紧策略，历史已发出的链接立即按新策略受控。
- **低版本客户端**：
  - 新客户端发请求携带 `X-Chat-Join-Control: 1`；服务端对不带该头的老端自动将新拒绝码降级映射为老端白名单识别的 `FORBIDDEN` 或 `INVITATION_UNAVAILABLE` / `ADDRESS_UNAVAILABLE`，避免老移动端误落入网络异常/`uncertain` 循环重试。
  - 老端改群设置时省略新字段，服务端必须 Partial Patch 保持原值。
  - 新端连旧服按 `/me.capabilities.groupJoinControl === 1` 显隐新 UI。

## 6. 分期落地与模块影响面

### Phase 1（MVP：核心安全基线与完整闭环）

- **服务端（独立仓）**：Room 权限字段与存量迁移、组织/封禁/审批/Bot 加入强校验、preview 脱敏、入群申请与审批 API、老端错误码降级、`capabilities.groupJoinControl: 1`、Web 分享页对 `org_only` 脱敏。
- **共享层（`packages/maker-shared/`）**：
  - [botGroupChat.ts](../../packages/maker-shared/src/botGroupChat.ts)：新增 `BotGroupJoinScope`、`BotGroupJoinVerification`、`BotGroupInvitePermission`、`ChatJoinRequestView`、`ChatServerApi` 申请/审批接口与 `canInviteBots` 投影字段。
- **Desktop Main & Node Host**：
  - [chatServerGroupCore.ts](../../apps/desktop/src/main/maker-ipc/chatServerGroupCore.ts)、[chatServer.ts](../../apps/desktop/src/main/maker-ipc/chatServer.ts)、[chatRoomOperationsCore.ts](../../apps/desktop/src/main/maker-ipc/chatRoomOperationsCore.ts)、[chatServerReadsCore.ts](../../apps/desktop/src/main/maker-ipc/chatServerReadsCore.ts)、[group-chat-request.ts](../../apps/host/src/agent/group-chat-request.ts)：透传 `X-Chat-Join-Control: 1`、新预览字段、新错误码白名单、申请/撤回/审批操作与房间权限变更。
- **Desktop UI（`apps/desktop/src/renderer/features/bots/`）**：
  - [ChatGroupSettings.tsx](../../apps/desktop/src/renderer/features/bots/ChatGroupSettings.tsx)：成员权限区新增入群策略与添加伙伴权限、`any → org_only` 与停用公开地址确认、待审入群申请入口与审批子页。
  - [ChatGroupInviteMenu.tsx](../../apps/desktop/src/renderer/features/bots/ChatGroupInviteMenu.tsx)：区分 `canInviteMembers` / `canInviteBots`。
  - [ChatInviteDialog.tsx](../../apps/desktop/src/renderer/features/bots/ChatInviteDialog.tsx) & [chatError.ts](../../apps/desktop/src/renderer/features/bots/chatError.ts)：支持附言申请、待审撤回、非本组织脱敏提示与切账号引导、精准错误文案。
- **Mobile UI（`apps/mobile/src/`）**：
  - [chatServerClient.ts](../../apps/mobile/src/chat/chatServerClient.ts)、[useChatInvite.ts](../../apps/mobile/src/chat/useChatInvite.ts)、[ChatInviteSheet.tsx](../../apps/mobile/src/chat/ChatInviteSheet.tsx)、[ChatInviteView.tsx](../../apps/mobile/src/chat/ChatInviteView.tsx)、[ChatGroupSettingsSheet.tsx](../../apps/mobile/src/session/ChatGroupSettingsSheet.tsx)：与桌面端完全对齐策略配置、申请/撤回、审批与双端预览体验。

### Phase 2（企业治理增强）

- 链接有效期与使用次数配置、有效链接管理列表与一键重置。
- 企业后台 Org Policy 下发（默认建群策略、外部群总开关、外部强审、禁公开地址）与 `org_policy_locks` 客户端只读锁定态。
- 成员离职自动清退 `org_only` 群并吊销其链接。
- 组织通讯录直接选同事拉群（免链接）与新成员历史消息可见性开关。
- 审计日志与部门/合作组织/域名白名单。

## 7. 联调与回归验收矩阵

- **身份与策略闭环**：
  - 新建个人群/企业群与存量群均默认 `any + open`，既有邀请链接直入无回归；
  - 企业群切为 `org_only`：非本组织账号预览 fail-closed 不泄露群信息且无法入群，本组织账号直入成功；群内已有外部成员不被移出；已有公开地址同步停用；
  - 企业群设为 `external_approval`：本组织同事免审直入，外部账号走申请 → 管理员审批通过后入群并标「外部」；
  - 设为 `approval_required` / `closed`：历史链接立即受控，放开后未过期链接恢复可用。
- **审批与封禁闭环**：提交附言 → 重复打开幂等 → 申请人撤回 / 重新提交 → 管理员同意 / 拒绝 / 拒绝并拉黑 → 被拉黑账号用任意新旧链接均被拦截 → 多管理员并发审批无重复错误。
- **伙伴（Bot）权限闭环**：外部成员默认无法添加个人伙伴；`botInvitePermission = 'managers_only'` 时普通成员添加被服务端与 UI 双拦；已有群内伙伴不受影响。
- **跨版本兼容矩阵**：
  - 旧 Desktop / 旧 Mobile 打开受限群链接（非本组织 / 需审核 / 暂停加入 / 已封禁）均展示清晰拒绝或失效提示，**不报网络异常、不触发 `uncertain` 重试循环、不崩溃**；
  - 旧端管理员修改群名/简介/回复模式，不重置新权限字段；
  - 新端连接旧服务端，隐藏入群权限控制与审批 UI，原流程完全正常。
