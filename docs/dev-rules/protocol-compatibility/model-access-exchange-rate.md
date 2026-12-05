# Model Access 参考汇率

> 通用规则与 Review 清单见[跨端协议兼容](../protocol-compatibility.md)；本文件只记录这一项能力的协议约定。

保持 V5，新增可组合的 `exchange_rate` 能力声明，复用 `X-Cindy-Model-Capabilities` 与 `Vary`。
只有 V5 且声明了该能力的请求，响应顶层才带：

```json
{"exchangeRate": {"base": "USD", "quote": "CNY", "rate": "6.6699", "publishedAt": "2026-11-20T00:00:00Z"}}
```

- 来源：AI Gateway 每天北京时间 8 点从 Open Exchange Rates 同步的最新美元兑人民币汇率
  （Gateway `GET /api/v1/admin/exchange-rates/latest`），Model Access 进程内缓存后随目录下发，
  匿名与登录请求都可带。拿不到（未同步、失败、超时）时省略字段，目录照常返回，不因汇率变慢或失败。
- 旧端：已发布的 V5 解析器对未知顶层字段整份拒收，所以字段只发给声明能力的客户端；未声明能力的
  V5 与 V1–V4 响应不变。新客户端接受旧服务端的无字段响应。
- 客户端：`packages/model-providers` 的 V5 白名单接受 `exchangeRate`，由
  `modelAccessExchangeRate.ts` 单独解析；货币对不是 USD/CNY、`rate` 不是正十进制字符串或
  `publishedAt` 不是 RFC3339 UTC 时只丢弃汇率，不拒收目录，也不清除本机已有的汇率。
- 用途：只做展示与估算换算——混合币种合计换成美元、模型组「最省钱」按美元比价、用量阈值启发式、
  订阅容量估算把人民币用量折成美元样本（样本会保存，换算口径以当时的汇率为准）。不改写账本原币金额，
  不参与扣费或调用授权。历史数据里按旧固定汇率投影过的金额，反推时仍用
  `LEGACY_USD_TO_CNY_FIXED_RATE`（6.7），不用实时值。
- 本机：唯一入口是 `apps/desktop/src/shared/usdCnyRate.ts`（`usdToCnyRate()`），只接受发布时间
  不早于当前值、且不超过本机时钟两天以上的数据（更远的未来时间视为数据错误，避免落盘后挡住之后的汇率）；Desktop 由 `main/usage/usdCnyRateStore.ts` 落盘到
  `userData/cache/usd-cny-rate.json`，冷启动先读回；Node Host 只保存在内存。从没拿到过时用兜底值
  `FALLBACK_USD_TO_CNY_RATE`（6.7）。
- 发布顺序：两端可独立升级。客户端先发时一直用兜底值或上次保存的值；服务端先发时旧客户端不受影响。
- 回归：`packages/model-providers/src/__tests__/modelAccessValidator.test.ts`（V5 exchangeRate extension）、
  `apps/desktop/src/main/model-access/__tests__/modelsSyncRefresh.test.ts`、
  `apps/desktop/src/main/usage/__tests__/usdCnyRateStore.test.ts`、
  `apps/desktop/src/shared/__tests__/regionalMoney.test.ts`。
