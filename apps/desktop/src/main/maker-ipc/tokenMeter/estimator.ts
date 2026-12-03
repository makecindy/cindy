/**
 * 路由级 Token 估计器：8 类字符特征的岭回归，向通用先验收缩。
 *
 * 拟合目标是每个请求的**绝对用量** y = input + cacheRead + cacheWrite，
 * 不用相邻请求差值（差值里混着工具定义披露、图片、重发块，噪声压过信号）。
 *
 * 模型只有 8 个系数、没有截距：截距是系统提示词与工具定义这类「每个会话固定、
 * 每个请求相同」的常量，它跟特征总量近乎共线。放在同一次拟合里，截距会去吸收
 * 「请求整体变大」的方差，训练区间窄、外推到长会话时把内容量算错。这里把常量
 * 交给调用方按会话单独估（`y − w·x` 的中位数），估计器只负责内容增量。
 *
 * 状态只保存原始正规方程的和（rawX / rawA / rawB / n，共 63 个浮点数），
 * 每次求解时按当前特征均值归一化后再加正则项——增量更新与一次性拟合等价，
 * 不必回放历史样本。
 */
import { FEATURE_KEYS, type FeatureCounts, type FeatureKey } from './features.js';
import { FEATURE_PRIOR, MIN_FIT_SAMPLES, RIDGE_ALPHA } from './priors.js';

const DIM = FEATURE_KEYS.length;
/** 8×8 对称矩阵的上三角长度。 */
const TRI_LEN = (DIM * (DIM + 1)) / 2;

export interface TokenEstimatorState {
  /** 渲染规则版本；与 TOKEN_METER_RENDER_VERSION 不符则状态作废。 */
  renderVersion: number;
  /** 已参与拟合的请求数。 */
  samples: number;
  /** Σ x_i，归一化用。 */
  rawX: number[];
  /** Σ x_i x_j 的上三角（行优先：i=0..7，j=i..7）。 */
  rawA: number[];
  /** Σ x_i y。 */
  rawB: number[];
}

export interface TokenEstimatorFit {
  /** 每类字符的 tokens / char。 */
  weights: Record<FeatureKey, number>;
  samples: number;
}

export function createEstimatorState(renderVersion: number): TokenEstimatorState {
  return {
    renderVersion,
    samples: 0,
    rawX: new Array(DIM).fill(0),
    rawA: new Array(TRI_LEN).fill(0),
    rawB: new Array(DIM).fill(0),
  };
}

function triIndex(i: number, j: number): number {
  const row = Math.min(i, j);
  const col = Math.max(i, j);
  return (row * (2 * DIM - row + 1)) / 2 + (col - row);
}

/** 累加一行观测。y 必须非负；异常值由调用方过滤。 */
export function addEstimationSample(
  state: TokenEstimatorState,
  counts: FeatureCounts,
  tokens: number,
): void {
  if (!Number.isFinite(tokens) || tokens < 0) return;
  const x = FEATURE_KEYS.map((key) => counts[key]);
  for (let i = 0; i < DIM; i += 1) {
    const xi = x[i]!;
    if (xi === 0) continue;
    state.rawX[i]! += xi;
    state.rawB[i]! += xi * tokens;
    for (let j = i; j < DIM; j += 1) {
      const xj = x[j]!;
      if (xj === 0) continue;
      state.rawA[triIndex(i, j)]! += xi * xj;
    }
  }
  state.samples += 1;
}

function solve(matrix: number[][], rhs: number[]): number[] | null {
  const size = rhs.length;
  const a = matrix.map((row) => row.slice());
  const b = rhs.slice();
  for (let i = 0; i < size; i += 1) {
    let pivot = i;
    for (let r = i + 1; r < size; r += 1)
      if (Math.abs(a[r]![i]!) > Math.abs(a[pivot]![i]!)) pivot = r;
    if (Math.abs(a[pivot]![i]!) < 1e-12) return null;
    if (pivot !== i) {
      const row = a[i]!;
      a[i] = a[pivot]!;
      a[pivot] = row;
      const value = b[i]!;
      b[i] = b[pivot]!;
      b[pivot] = value;
    }
    const diag = a[i]![i]!;
    for (let r = i + 1; r < size; r += 1) {
      const factor = a[r]![i]! / diag;
      if (factor === 0) continue;
      for (let c = i; c < size; c += 1) a[r]![c]! -= factor * a[i]![c]!;
      b[r]! -= factor * b[i]!;
    }
  }
  const out = new Array<number>(size).fill(0);
  for (let i = size - 1; i >= 0; i -= 1) {
    let sum = b[i]!;
    for (let c = i + 1; c < size; c += 1) sum -= a[i]![c]! * out[c]!;
    out[i] = sum / a[i]![i]!;
  }
  return out.every((value) => Number.isFinite(value)) ? out : null;
}

/**
 * 求解当前系数。样本不足或数值退化时返回 null，调用方退回纯先验。
 *
 * 归一化用 x / mean：z 的量级恒定在 1 附近，正则强度不随字符类绝对量级漂移。
 * 试过 (x − mean) / sd，小方差特征（假名、谚文在工具输出里偶发）的系数会失控，
 * 折叠误差尾部从 12% 恶化到 74%——这里不能追求统计上「更标准」，要的是尾部稳。
 */
export function fitEstimator(
  state: TokenEstimatorState,
  renderVersion: number,
): TokenEstimatorFit | null {
  if (state.renderVersion !== renderVersion) return null;
  const n = state.samples;
  if (n < MIN_FIT_SAMPLES) return null;

  const mean = FEATURE_KEYS.map((_, i) => state.rawX[i]! / n);
  const active: number[] = [];
  for (let i = 0; i < DIM; i += 1) if (mean[i]! > 0) active.push(i);
  if (active.length === 0) return null;

  const size = active.length;
  const matrix: number[][] = Array.from({ length: size }, () => new Array<number>(size).fill(0));
  const rhs = new Array<number>(size).fill(0);
  const scale: number[] = [];

  for (let a = 0; a < size; a += 1) {
    const i = active[a]!;
    const si = mean[i]!;
    scale.push(si);
    for (let b = 0; b < size; b += 1) {
      const j = active[b]!;
      matrix[a]![b] = state.rawA[triIndex(i, j)]! / (si * mean[j]!);
    }
    rhs[a] = state.rawB[i]! / si;
  }

  // 向先验收缩：先验是 tokens/char，z 空间里对应 pri × mean。
  for (let a = 0; a < size; a += 1) {
    const key = FEATURE_KEYS[active[a]!]!;
    matrix[a]![a]! += RIDGE_ALPHA * n;
    rhs[a]! += RIDGE_ALPHA * n * FEATURE_PRIOR[key] * scale[a]!;
  }

  const solved = solve(matrix, rhs);
  if (!solved) return null;

  const weights = { ...FEATURE_PRIOR } as Record<FeatureKey, number>;
  for (let a = 0; a < size; a += 1) weights[FEATURE_KEYS[active[a]!]!] = solved[a]! / scale[a]!;
  return { weights, samples: n };
}

/** 用通用先验估算一组特征（无路由系数时的回退）。 */
export function estimateTokens(counts: FeatureCounts): number {
  let total = 0;
  for (const key of FEATURE_KEYS) total += FEATURE_PRIOR[key] * counts[key];
  return Math.max(0, total);
}

/** 用拟合结果估算一组特征。 */
export function estimateWithFit(fit: TokenEstimatorFit | null, counts: FeatureCounts): number {
  if (!fit) return estimateTokens(counts);
  let total = 0;
  for (const key of FEATURE_KEYS) total += fit.weights[key] * counts[key];
  return Math.max(0, total);
}
