/**
 * 路由级 Token 估计器：8 类字符特征的岭回归，向通用先验收缩。
 *
 * 拟合目标是每个请求的**绝对用量** y = input + cacheRead + cacheWrite，
 * 不用相邻请求差值（差值里混着工具定义披露、图片、重发块，噪声压过信号）。
 *
 * 模型是 `y = c + Σ w_i x_i`，c 是按路由求出的截距。截距不可省：系统提示词与
 * 工具定义是每个请求都带的几万 Token，不建模时它们会被摊进 w，把每个系数整体
 * 抬高，于是 `measure(orig) − measure(sent)` 也按同一比例放大。拟合在中心化数据上
 * 进行（等价于带截距的最小二乘，见 fitEstimator），于是「样本里恒定的那一块」
 * 只进 c、不进 w，恒定特征的系数会自动留在先验上。
 *
 * 状态只保存原始正规方程的和（rawX / rawA / rawB / rawY / n），每次求解时
 * 按特征均值归一化后再加正则项——增量更新与一次性拟合等价，不必回放历史样本。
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
  /** Σ y，中心化用（截距的充分统计量）。 */
  rawY: number;
}

export interface TokenEstimatorFit {
  /** 每类字符的 tokens / char。 */
  weights: Record<FeatureKey, number>;
  /** 与 requests 无关的固定部分（系统提示词、工具定义等），用于估计绝对用量。 */
  intercept: number;
  samples: number;
}

export function createEstimatorState(renderVersion: number): TokenEstimatorState {
  return {
    renderVersion,
    samples: 0,
    rawX: new Array(DIM).fill(0),
    rawA: new Array(TRI_LEN).fill(0),
    rawB: new Array(DIM).fill(0),
    rawY: 0,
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
  state.rawY += tokens;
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
 * 拟合在中心化且标准化后的数据上做：`y − ȳ ≈ Σ β_a z_a`，`z = (x − mean) / sd`，
 * 截距由 c = ȳ − Σ w_a·mean_a 单独给出。这样协方差里的常量部分自动消掉。写回 w 时
 * 要除回 sd（先验同理乘上 sd）。这个形式与离线实验（`exp_e.py` 的 ridge）逐项一致，
 * 先验、alpha 与实测误差都是在那上面得出的。
 *
 * 归一化用 (x − mean) / sd 而不是 x / mean：后者保留原点，截距只能靠调用方补，
 * 而实际这样做时系数会把会话常量吸进去。sd 太小的维度（假名、谚文在工具输出里
 * 偶发）直接不参与拟合，留给截距和先验，避免系数被除成天文数字。
 */
export function fitEstimator(
  state: TokenEstimatorState,
  renderVersion: number,
): TokenEstimatorFit | null {
  if (state.renderVersion !== renderVersion) return null;
  const n = state.samples;
  if (n < MIN_FIT_SAMPLES) return null;

  const mean = FEATURE_KEYS.map((_, i) => state.rawX[i]! / n);
  const meanY = state.rawY / n;
  const active: number[] = [];
  const scale: number[] = new Array<number>(DIM).fill(0);
  for (let i = 0; i < DIM; i += 1) {
    const variance = state.rawA[triIndex(i, i)]! / n - mean[i]! * mean[i]!;
    const sd = variance > 0 ? Math.sqrt(variance) : 0;
    // 几乎恒定的维度留给截距，不参与拟合：否则系数会被除成天文数字，
    // 而它在 orig/sent 差值里的贡献本来就极小。
    if (sd > 0 && sd >= mean[i]! * 1e-3) {
      active.push(i);
      scale[i] = sd;
    }
  }
  if (active.length === 0) return null;

  const size = active.length;
  const matrix: number[][] = Array.from({ length: size }, () => new Array<number>(size).fill(0));
  const rhs = new Array<number>(size).fill(0);

  for (let a = 0; a < size; a += 1) {
    const i = active[a]!;
    const sd = scale[i]!;
    for (let b = 0; b < size; b += 1) {
      const j = active[b]!;
      // 中心化协方差：恒定维度归零，只进截距，系数不被常量抬高。
      matrix[a]![b] = (state.rawA[triIndex(i, j)]! - n * mean[i]! * mean[j]!) / (sd * scale[j]!);
    }
    rhs[a] = (state.rawB[i]! - n * mean[i]! * meanY) / sd;
  }

  // 向先验收缩：先验是 tokens/char，z 空间里对应 pri × mean。
  for (let a = 0; a < size; a += 1) {
    const key = FEATURE_KEYS[active[a]!]!;
    matrix[a]![a]! += RIDGE_ALPHA * n;
    rhs[a]! += RIDGE_ALPHA * n * FEATURE_PRIOR[key] * scale[active[a]!]!;
  }

  const solved = solve(matrix, rhs);
  if (!solved) return null;

  const weights = { ...FEATURE_PRIOR } as Record<FeatureKey, number>;
  for (let a = 0; a < size; a += 1) {
    weights[FEATURE_KEYS[active[a]!]!] = solved[a]! / scale[active[a]!]!;
  }
  // 截距要吸收**每一维**的加权均值：没参与拟合的恒定维度仍按先验权重估算，
  // 若这里只扣参与拟合的维度，它们会和截距各算一次，估计偏高、残差永远过不了门控。
  let intercept = meanY;
  for (let i = 0; i < FEATURE_KEYS.length; i += 1)
    intercept -= weights[FEATURE_KEYS[i]!] * mean[i]!;
  return { weights, samples: n, intercept };
}

/** 用通用先验估算一组特征（无路由系数时的回退）。 */
export function estimateTokens(counts: FeatureCounts): number {
  let total = 0;
  for (const key of FEATURE_KEYS) total += FEATURE_PRIOR[key] * counts[key];
  return Math.max(0, total);
}

/** 用拟合结果估算一组特征。 */
export function estimateWithFit(
  fit: TokenEstimatorFit | null,
  counts: FeatureCounts,
  opts?: { omitIntercept?: boolean },
): number {
  if (!fit) return estimateTokens(counts);
  // body-only 续写体里没有会话常量，拟合截距（训练自全量样本）也不得叠加。
  let total = opts?.omitIntercept ? 0 : fit.intercept;
  for (const key of FEATURE_KEYS) total += fit.weights[key] * counts[key];
  return Math.max(0, total);
}
