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

成功结果包含 `model`、`usage`、`estimatedCost: { amount, currency } | null`，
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

| 决策模型字段 | 含义 |
| --- | --- |
| `source` | `cindy` 用 Cindy AI 额度，`own` 用用户自己的供应商，`remote` 用另一台电脑或共享供应商。 |
| `subscription` | `true` 表示订阅供应商。 |
| `execution_mode` | `native` 为供应商的原生决策接口，`llm_simulated` 为普通文本模型模拟。清单优先列出原生模型。 |
| `capabilities.images` | 是否支持在 `state` 中提供图片。 |
| `capabilities.box` | 是否支持图片框选。请同时提供图片。 |
| `capabilities.max_questions` | 单次题数上限。等于 `Number.MAX_SAFE_INTEGER` 时宿主没有独立的题数上限，仍有上下文和请求大小限制。 |

优先选 `native`，并根据 `capabilities` 过滤题型与题量。OpenAI 官方 `gpt-6-luna` 原生决策支持图片和最多 400 题，
支持 2–255 个单选项和 2–10 个评分等级。需要框选时选 `capabilities.box: true` 的 Cindy AI 模型。
`llm_simulated` 通过普通聊天接口发提示词并生成 JSON，明显更慢、更贵，会产生完整的生成延迟和输出 token 消耗，
概率未经原生决策校准。只有模拟可用时优先选轻量模型，在界面告诉用户这是模拟决策及其耗时和用量影响，
避免高频或静默批量调用。模拟只支持文本，单次最多 40 题，材料最多 48000 字符。

调用 `own` 模型时传入清单中的 `model` 和 `providerId`。省略 `model` 时只在恰好一个 `cindy` 模型可用时
自动选择。`own` 与 `remote` 的 `estimatedCost` 为 `null`，OpenAI 原生的 `usage` 包含
`input_tokens`、`output_tokens: 0`、`cached_tokens` 和 `cache_write_tokens`，模拟结果的 `usage` 为 `null`。
自有供应商中显式配置为决策类型（`mode: evaluation`）且协议为 `typesafe-system-one` 的模型也以 `native` 列出，
调用该供应商自己的 `/v1/systemone`，只使用该供应商的凭证，不经 Cindy AI 网关也不计费；这类模型不提供给远程设备。
参数超限会在发出前返回 `INVALID_INPUT`。凭证不可用返回 `CONNECTION_UNAVAILABLE`。收到
`SUBMISSION_OUTCOME_UNKNOWN` 时请求可能已经消耗供应商额度，禁止自动重提。

传入 `includeRemote: true` 可列出同账号在线电脑与已加入的共享供应商。远程条目有 `agentDeviceId`、`deviceName`
和 `shared`。调用时原样传入 `model`、`providerId` 与 `agentDeviceId`。远程原生决策的传输材料上限为 768 KiB，
包含图片转码后的数据。旧远端未提供执行方式和能力字段时视为纯文本模拟。旧版宿主可能没有这两个字段，已明确标为 Cindy AI
或旧版清单中没有 `source` 的 Cindy AI 模型可继续按原有能力使用。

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
