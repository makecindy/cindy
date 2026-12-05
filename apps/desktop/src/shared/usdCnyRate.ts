/**
 * 美元兑人民币展示汇率的唯一入口。
 *
 * 汇率由 AI Gateway 每日同步、经 Model Access 目录（`X-Cindy-Model-Capabilities: exchange_rate`）
 * 下发；主进程收到后写进这里并落盘，冷启动先用上次保存的值。从没拿到过时使用兜底值。
 *
 * 只用于展示与估算换算（混合币种合计、模型组按价排序、阈值启发式、订阅容量估算把人民币用量折成美元样本），
 * 不改写账本里的原币金额，也不参与扣费或调用授权。
 * 历史数据里按旧固定汇率换算过的金额要反推回原币时，用 LEGACY_USD_TO_CNY_FIXED_RATE，
 * 不用这里的实时值。
 */

/** 服务端未下发、本机也没保存过汇率时的兜底值。 */
export const FALLBACK_USD_TO_CNY_RATE = 6.7;

export interface UsdCnyRate {
  /** 1 美元对应的人民币。 */
  rate: number;
  /** 汇率来源的发布时间（RFC3339 UTC）；兜底值为 null。 */
  publishedAt: string | null;
}

const FALLBACK: UsdCnyRate = { rate: FALLBACK_USD_TO_CNY_RATE, publishedAt: null };

/**
 * 发布时间最多允许领先本机时钟这么久（容忍时区与时钟偏差）。更远的未来时间只可能来自数据错误；
 * 若接受，它会被落盘并在之后每次启动挡住所有正常汇率。
 */
const MAX_PUBLISHED_AHEAD_MS = 2 * 24 * 60 * 60 * 1000;

let current: UsdCnyRate = FALLBACK;

function isUsableRate(value: unknown): value is number {
  // 宽松上下限只挡明显错位的值（例如把百分比或反向汇率当成汇率），不做业务判断。
  return typeof value === 'number' && Number.isFinite(value) && value > 1 && value < 100;
}

function publishedAtMs(value: string | null): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/** 当前用于展示换算的汇率（1 USD = rate CNY）。 */
export function usdToCnyRate(): number {
  return current.rate;
}

export function currentUsdCnyRate(): UsdCnyRate {
  return current;
}

/**
 * 采用一份汇率。只接受发布时间不早于当前值的数据，避免磁盘里的旧值覆盖本次目录刚下发的新值。
 * 返回是否发生了变化。
 */
export function applyUsdCnyRate(next: { rate: unknown; publishedAt: unknown } | null | undefined): boolean {
  if (!next || !isUsableRate(next.rate) || typeof next.publishedAt !== 'string') return false;
  const nextMs = publishedAtMs(next.publishedAt);
  if (!Number.isFinite(nextMs) || nextMs > Date.now() + MAX_PUBLISHED_AHEAD_MS) return false;
  if (nextMs < publishedAtMs(current.publishedAt)) return false;
  if (current.rate === next.rate && current.publishedAt === next.publishedAt) return false;
  current = { rate: next.rate, publishedAt: next.publishedAt };
  return true;
}

export function __resetUsdCnyRateForTesting(): void {
  current = FALLBACK;
}
