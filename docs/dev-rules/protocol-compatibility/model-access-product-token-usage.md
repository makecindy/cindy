# 产品 Token 用量上报

Desktop 在用户同意产品统计后向 `POST /api/model-access/product-token-usage` 发送日汇总。版本 1 发送 `cells`，版本 2 另带 `choices`。扩大分类取值时先部署兼容的 Model Access 服务端，再发布桌面端。

## 字段与隐私

- `harness` 匹配 `^[a-z0-9][a-z0-9:._-]{0,119}$`。内置引擎保留既有名称。宿主确认的公开插件使用 `plugin:<ghostId>`，去掉存储键的 `_root__` 前缀并转小写。私有、本地或来源不明的插件统一使用 `plugin:other`。插件的 `source` 与 `harness` 相同。
- `billing` 使用 `cindy-ai`、`subscription`、`provider` 或 `unknown`。当前插件回执的账号状态、额度窗口和参考价格无法证明计费方式，ACP 使用 `unknown`。
- 企业 BYOK 的 `model` 固定为 `byok`。公开模型以官方目录为准，保留目录中独立登记的变体。客户端可在本地去掉组织前缀来确定公开模型家族或展示个人用量。产品上报始终使用哨兵，企业非网关上报拒收 BYOK。不同用途共享模型变体规则，各自使用独立的白名单与出端投影。
- `modelFamily` 匹配 `^[a-z0-9][a-z0-9_-]{0,47}$`。官方目录对应公开模型家族，插件的 `group` 只允许提示已知公开家族。Magpie 的来源覆盖继续生效。

## 执行端与兼容

- SSH 由控制端归因回合用量。缺少计费来源证据时，该维度上报 `unknown`。无法确认实际模型时保留 Token 数，模型上报 `unknown`。Pi 压缩回执复用可选的 `modelConfirmed` 字段区分结果回执与运行时模型；缺少该字段的旧回执沿用既有解析。从另一台 Cindy 电脑执行时沿用跨设备上报边界。
- ACP 当前不支持 SSH。个人账本使用的插件实例标识和引擎名称只用于同账号统计展示，产品出端按公开来源规则投影。
- 已有授权文件、历史计数基线和模型选择键保持可读。含冒号的插件引擎键单独解析。`byok` 和 `other` 各自按公开家族去重。

回归入口为 `apps/desktop/src/main/product-token-usage/__tests__/reporting.test.ts` 和 `apps/desktop/src/main/maker-ipc/__tests__/sessionEventPipeline.test.ts`。
