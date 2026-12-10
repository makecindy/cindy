## 4.0.3c 决策与重排模型(decisions / rerank)

在 `cindy.models` 声明 `decisions` 或 `rerank`，并在安装或更新时确认相应权限后，可通过 `cindy.send` 同步调用。
旧版本中作为未知字段保存的声明不会随宿主升级自动获得权限，插件原有能力照常可用。
重排和 Cindy AI 的决策模型使用用户的 Cindy AI 模型额度，不经过媒体生成 Guide，也不创建媒体任务。
请用 `minCindyVersion` 声明完成验收的最低客户端版本，并处理旧客户端不支持的响应。

```js
const models = await cindy.send({ type: 'cindy-request', kind: 'list_models', api: 'rerank' });
const ranked = await cindy.send({
  type: 'cindy-request', kind: 'rerank', model: models.models[0].model,
  providerId: models.models[0].providerId, query: '用户的问题',
  documents: ['候选内容一', '候选内容二'], top_n: 1,
});
```

`list_models` 只列当前账号可用且未停用、插件已声明的接口模型。
省略 `model` 时仅在恰好一个模型可用时自动选择，否则返回 `MODEL_REQUIRED`。
决策请求使用 `kind: 'decisions'`、`questions`、`state`；问题按 ID 映射到
`{ type: 'noul' | 'choice' | 'score' | 'box', instructions, criteria? }`。
`criteria` 按题型提供：`noul` 可省略，或写 `{ true: '成立的标准', false: '不成立的标准' }`；
`choice` 必须写 `{ 选项ID: '选项说明' }`；`score` 必须写按从低到高排列的等级说明数组；`box` 省略。
图片放在 state 顶层数组的 `{ type: 'image_url', image_url: { url } }`，url 只能使用
图片 data URL 或本插件名下的受管媒体。每次最多 16 张、图片总大小和请求体分别不超过
32 MiB；`typesafe/` 模型要求图片每边至少 256 像素。主机会校正方向、缩放并转成 PNG/JPEG。
题型支持由所选模型决定，`box` 需要图片且仅支持该题型的模型可用。

成功结果包含 `model`、原始 `usage`、`estimatedCost: { amount, currency } | null`，
决策另含 `answers`，重排另含 `results: [{ index, relevance_score }]`，不重复返回文档原文。
`answers` 以问题 ID 为键：`noul` 是成立的概率（0–1）；`choice` 是概率最高的选项 ID，
`probabilities` 是各选项概率；`score` 是等级序号（从 0 开始）按概率加权的平均值，不是百分制，
最可能的等级看 `probabilities`，序号含义看 `legend`；`box` 是相对图片宽高的 0–1 比例
`{ left, top, right, bottom }`。答案是概率而不是确定结论，需要是/否或分档时由插件按业务设阈值。
重排的 `index` 是 `documents` 的下标，`relevance_score` 越高越相关，只适合在同一次请求内比较。
估算费用计入任务和当天费用；缺价时不猜测金额。失败返回
`{ ok: false, errorCode, message }`；模型提交的失败还带 `retryable` 和 `outcomeKnown`。
超时或断网后的 `SUBMISSION_OUTCOME_UNKNOWN`，以及 HTTP 5xx 返回的 `outcomeKnown: false`，
表示请求可能已执行，不得自动重提付费请求。HTTP 429 表示明确限流，可稍后重试。

`list_models` 的决策模型还带 `source`：`cindy` 是 Cindy AI 的决策模型；`own` 是用户自己的供应商
（ChatGPT 等订阅、API Key、本机模型）里的文本模型，`subscription: true` 表示订阅。清单先列 `cindy`，
再列 `own`（订阅在前）；省略 `model` 时只在恰好一个 `cindy` 模型可用时自动选择。调用 `own` 模型须
原样传 `model` 和 `providerId`：主机让该模型按题目估计概率，返回与上面相同的 `answers`，另带
`providerId` 和 `source: 'own'`；`usage` 与 `estimatedCost` 为 `null`，不使用 Cindy AI 额度。
`own` 模型不支持图片和 `box`，单次最多 40 题、材料不超过 48000 字符，超限在发出前返回
`INVALID_INPUT`；问题或选项 ID 长到答案写不完时也在发出前返回 `INVALID_INPUT`。没按题目作答返回可重试的
`BAD_MODEL_OUTPUT`，凭证或登录不可用返回 `CONNECTION_UNAVAILABLE`；超时、断网或 HTTP 5xx 返回
`SUBMISSION_OUTCOME_UNKNOWN`（`outcomeKnown: false`），请求可能已消耗用户的供应商额度，不得自动重提。
旧客户端的清单没有 `source`，其中都是 Cindy AI 的模型。

`list_models` 请求 `api: 'decisions'` 时若额外传入 `includeRemote: true`，还会列出同账号其他在线电脑和已加入的分享供应商中支持远程决策的模型：每项带 `source: 'remote'`、`agentDeviceId`、`deviceName`、`shared`（是否来自他人分享）和 `subscription`。未传 `includeRemote: true` 时仅列本机与 Cindy AI 模型，以兼容不认识 `agentDeviceId` 的旧插件。调用 `remote` 模型须原样传 `model`、`providerId` 与 `agentDeviceId`，题型、字符数与故障语义同 `own` 模型，成功返回带 `agentDeviceId` 与 `source: 'remote'`，不使用 Cindy AI 额度。目标电脑须为支持远程决策的 Cindy 版本。

### 桌面插件页面：复用宿主统一决策模型选择器

已获准 `cindy.models` 中的 `decisions` 权限的桌面 settings、panel、mainView 与 taskView 页面，可直接调用 Host 注入的 `window.cindyUI.pickDecisionModel` 在按钮旁展开 Cindy 统一的决策模型选择器（复用供应商图标栏、搜索框、订阅账号与额度区分、Cindy AI 决策模型、以及 `allowRemote: true` 时的同账号远程电脑和分享供应商）：

```js
if (typeof window.cindyUI?.pickDecisionModel === 'function') {
  const { x, y, width, height } = button.getBoundingClientRect();
  const result = await window.cindyUI.pickDecisionModel({
    anchor: { x, y, width, height },
    allowRemote: true,
    // initial: { model, providerId, agentDeviceId },
    // extraOptions: [{ id: 'fallback', label: '其他方式', description: '说明', selected: false }],
    // clearOption: { label: '恢复默认', selected: false },
  });
  if (result.ok && result.cleared) {
    // 用户点击了 clearOption
  } else if (result.ok && result.extraOptionId) {
    // 用户选中了插件传入的某项 extraOptions
  } else if (result.ok && result.selection) {
    // 完整保存 selection.model / providerId / agentDeviceId / name / source / deviceName / shared
  }
}
```

`extraOptions` 最多传 8 项，每项 `id` 唯一（1–64 字符）、`label`（1–80 字符）、可选 `description`（最多 160 字符）与 `selected`；返回只含选中模型或 `extraOptionId`，不暴露密钥或内部目录。未获准 `decisions` 权限返回 `PERMISSION_DENIED`；页面滚动、缩放、导航或关闭会取消选择。旧版 Host、手机与远程控制页面没有 `window.cindyUI.pickDecisionModel`，插件应保留基于 `list_models` 的降级选择界面。
