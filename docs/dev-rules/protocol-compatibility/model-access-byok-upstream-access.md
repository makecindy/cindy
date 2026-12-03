# Model Access 企业供应商需上游申请（BYOK 成员目录 v3）

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

有些组织供应商的上游（例如按用量分配席位的账号池）自己审批成员，管理员在 Cindy 授权模型组不代表上游已放行。
成员目录 `GET /api/model-access/byok/providers?schemaVersion=3` 与 v2 相同，只给这类供应商增加一个可选对象：

```ts
upstreamAccess?: { state: 'requires_application'; reason: 'not_listed' | 'revoked'; applyUrl?: string }
```

- 只在上游明确未授权该成员时出现；上游关闭校验、已授权、名单读不到或成员身份未知时都省略，缺省即「没有已知阻拦」。
  v3 的 `revision` 随上游状态变化；v1 / v2 的字节与 revision 不变，永不携带该字段。凭据接口仍为 v1，锁定不影响凭据签发。
- 客户端校验与 model-access-server `contracts/byok.ts` 的 `upstreamAccess` 一致：对象只含 `state`、`reason`、`applyUrl`，
  `state` 为 `requires_application`，`reason` 为 `not_listed` 或 `revoked`，`applyUrl` 可省略，存在时为不超过 1024 字符、
  可解析的 `https:` URL。v3 中形状不合法，或 v1 / v2 响应带该字段，整份目录按无效处理（与既有 imageBinding 的严格度一致），
  沿用上一份目录。供应商级其它未知字段仍按原规则忽略。有效 / 无效 fixture 见
  [byok.test.ts](../../../packages/model-providers/src/__tests__/byok.test.ts)，服务端用同一组边界。
- v3 同时保留 v2 的 `icon`。

## 旧服务端降级与请求次数

- 客户端按 v3 → v2 → v1 请求：旧服务端对不认识的 `schemaVersion` 回 400 时降一级重试，其它错误照旧失败。
- 每个账号身份（`setOwner` 的 scope + organizationId）记住服务端接受的版本，之后的刷新直接从该版本开始，稳态每次刷新仍只有
  一次目录请求；切换账号、区域或重启后重新从 v3 探测。旧服务端升级后，正在运行的客户端在下一次换身份或重启时用上 v3。
- 加密快照按原样保存目录，冷启动恢复时保留锁定状态；之后权威目录去掉该字段即解除锁定，不会从旧快照复活。

## 客户端呈现与路由

- `buildByokProvider` 把锁定落到该供应商每个对话模型：`availability: 'requires_payment'` 加 `upstreamAccess`。复用付费锁定的
  全部既有门禁：新路由准入（`isModelSelectableForNewRoute`）、新任务默认与兜底选模型、发送时的路由裁决、设置页批量显隐。
  路由裁决的拒绝原因为 `upstream-application-required`，与付费一样以 `INVALID_PARAMS` 拒绝切换、保留已保存的选择，
  已在用该模型的任务下一次发送时以 `PERMISSION_DENIED` 停下，说明需先向供应商申请。
- 模型选择器保留这些行并压暗，显示「需申请」锁定徽标；点击不选中，弹出申请提示。有 `applyUrl` 时主按钮经 Main 的
  `shell:open-external`（只放行 http/https）在浏览器打开，否则只提供关闭按钮并提示向管理员了解申请方式。不出现付费文案、
  不跳转计费页。设置页模型列表同样显示「需申请」，没有悬停解锁提示。
- 同一供应商的图像模型本次不锁定，调用失败时仍走既有的上游拒绝说明（Codex translator `accountAccessDenial`）。Pi 原生配置
  照常包含这些模型，发送由上面的路由裁决拦住。

## 跨设备与手机

- Device Link 的 `maker:provider:list` 投影沿用 requires_payment 的处理：锁定模型整行不出被控端，`upstreamAccess` 与申请链接
  也不会下发。手机与远控 Desktop 选不到必然失败的模型，无需新增能力协商，旧控制端与自建中转不受影响。
- 手机端显示锁定行与申请入口延后，另行设计；在此之前手机上看不到这些模型。

## 实现与回归入口

- 解析：`packages/model-providers/src/byok.ts`；同步与降级：`apps/desktop/src/main/model-access/byokSync.ts`；
  投影：`byokProvider.ts`；裁决：`apps/desktop/src/main/maker-host/model-route-guard.ts`。
- 界面：`ModelSelector.tsx`、`UnifiedModelPanel.tsx`、设置 `UnifiedModelList.tsx`。
- 回归：`byok.test.ts`、`byokSync.test.ts`、`byokCache.test.ts`、`byokProvider.test.ts`、`sessionTurnObserver.test.ts`、
  `botBaselineRecovery.test.ts`、`providerListProjection.test.ts`、`modelSelectorCustomProviderCodexGate.test.tsx`。
