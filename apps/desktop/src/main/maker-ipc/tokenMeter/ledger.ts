/**
 * 请求账本：把「宿主实际发送的请求体」与「供应商回报的真实用量」配对，
 * 产出每请求的折叠前后 Token 估计与节省量。
 *
 * 配对按 turn 进行：一次 turn 内的请求按发出顺序排队，回合结束时用该回合的
 * 逐请求真实用量对齐。数量不符（子代理、断点续跑、压缩插入等）时整轮弃样，
 * 绝不按位置硬配——错配会以「拟合很好、外推很差」的形式污染路由系数。
 */
import {
  addEstimationSample,
  createEstimatorState,
  estimateWithFit,
  fitEstimator,
  type TokenEstimatorFit,
  type TokenEstimatorState,
} from './estimator.js';
import { TOKEN_METER_RENDER_VERSION, type FeatureCounts } from './features.js';

/** 每个 turn 最多留存的请求数；超出即视为该 turn 不可用。 */
const MAX_PENDING_PER_TURN = 256;
/** 同时在册的会话上限（防止长期运行累积）。 */
const MAX_SESSIONS = 64;
/** 残差门控窗口。 */
const RESIDUAL_WINDOW = 40;
/** 每会话截距重估所需的最小样本。 */
const MIN_INTERCEPT_SAMPLES = 3;
/** 每会话截距重估窗口。 */
const INTERCEPT_WINDOW = 12;
/** 同时拟合的路由上限。 */
const MAX_ROUTES = 64;
/** 门控阈值：前瞻残差中位数不超过该比例才对外展示数字。 */
export const RESIDUAL_GATE = 0.015;

export interface TokenMeterRouteKey {
  agentKind: string;
  providerId: string;
  model: string;
}

export function routeKeyOf(route: TokenMeterRouteKey): string {
  return `${route.agentKind}\u0000${route.providerId}\u0000${route.model}`;
}

/** 每请求真实输入用量（input + cacheRead + cacheCreate），按发出顺序。 */
export interface TokenMeterTurnUsage {
  inputTokens: number[];
}

export interface PendingRequest {
  orig: FeatureCounts;
  sent: FeatureCounts;
  /** 请求体在插件处理后是否未变化（未变化时 sent 与 orig 相同，节省恒 0）。 */
  unchanged: boolean;
  /** 带 previous_response_id 的增量请求：只计量本次请求体，不含服务端历史。 */
  bodyOnly: boolean;
}

export interface RequestSettlement {
  origTokens: number;
  sentTokens: number;
  savedTokens: number;
  /** 当前路由的估计误差（比例）；不足样本或未过门控时为 null。 */
  errorPct: number | null;
  scope: 'full' | 'body-only';
}

interface RouteState {
  estimator: TokenEstimatorState;
  /** 最近若干请求的相对残差（|y − est| / y）。 */
  residuals: number[];
}

interface PendingEntry {
  route: TokenMeterRouteKey;
  request: PendingRequest;
}

interface SessionState {
  pending: PendingEntry[];
  /** 最近若干请求的「真实用量 − 系数部分」，用于本会话截距。 */
  interceptSamples: number[];
  /** 已配对但尚未随 did-turn-end 下发的结算结果。 */
  ready: RequestSettlement[];
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function toFeatureCounts(value: FeatureCounts): FeatureCounts {
  return { ...value };
}

export class TokenMeterLedger {
  private readonly routes = new Map<string, RouteState>();
  private readonly sessions = new Map<string, SessionState>();

  /** 记录一次已发出的请求（折叠前后的特征）。 */
  record(sessionId: string, route: TokenMeterRouteKey, request: PendingRequest): void {
    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { pending: [], interceptSamples: [], ready: [] };
      this.sessions.set(sessionId, session);
      if (this.sessions.size > MAX_SESSIONS) {
        const oldest = this.sessions.keys().next().value;
        if (oldest !== undefined && oldest !== sessionId) this.sessions.delete(oldest);
      }
    }
    if (session.pending.length >= MAX_PENDING_PER_TURN) {
      session.pending.length = 0;
      return;
    }
    session.pending.push({
      route: { ...route },
      request: {
        orig: toFeatureCounts(request.orig),
        sent: toFeatureCounts(request.sent),
        unchanged: request.unchanged,
        bodyOnly: request.bodyOnly,
      },
    });
    this.routeState(routeKeyOf(route));
  }

  /** 放弃某会话本回合的待配对请求（请求被 skip/block/失败时调用）。 */
  discardTurn(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.pending.length = 0;
  }

  /**
   * 回合结束：用该回合逐请求的真实用量配对，产出每请求结果并更新路由系数。
   *
   * 不回轮次（自动化、子代理）的事件不会到达这里，它们的请求会留在队列里；
   * 流式截断也可能少回几条 usage。两种情况都无法判断队列里哪几条属于本轮，
   * 猜错会把真实用量安到别的请求上、污染系数，所以数量不等就整轮弃样并清空。
   * 队列随干随空，下一次轮次重新开始，不会持续积累。
   *
   * @param actualInputs 每请求的真实输入用量（input + cacheRead + cacheCreate）。
   */
  settleTurn(sessionId: string, actualInputs: number[]): RequestSettlement[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    const pending = session.pending;
    session.pending = [];
    if (pending.length === 0 || actualInputs.length === 0) return [];
    if (pending.length !== actualInputs.length) return [];

    const fits = new Map<string, TokenEstimatorState>();
    for (const entry of pending) {
      fits.set(routeKeyOf(entry.route), this.routeState(routeKeyOf(entry.route)).estimator);
    }
    const fitBefore = new Map<string, TokenEstimatorFit | null>();
    for (const [key, estimator] of fits)
      fitBefore.set(key, fitEstimator(estimator, TOKEN_METER_RENDER_VERSION));

    const settlements: RequestSettlement[] = [];
    for (let i = 0; i < pending.length; i += 1) {
      const entry = pending[i]!;
      const request = entry.request;
      const actual = actualInputs[i]!;
      const key = routeKeyOf(entry.route);
      const state = this.routeState(key);
      const fit = fitBefore.get(key) ?? null;
      if (Number.isFinite(actual) && actual > 0 && !request.bodyOnly) {
        // 真实用量是插件处理后发出的那份正文产生的，校准只能用 sent 的特征：
        // 拿 orig 训练会把较小的实际用量配给较大的原始正文，持续折叠会把系数压低。
        addEstimationSample(state.estimator, request.sent, actual);
        const estimate = estimateWithFit(fit, request.sent);
        if (actual > 0) {
          state.residuals.push(Math.abs(actual - estimate) / actual);
          if (state.residuals.length > RESIDUAL_WINDOW) state.residuals.shift();
        }
        session.interceptSamples.push(actual - estimate);
        if (session.interceptSamples.length > INTERCEPT_WINDOW) session.interceptSamples.shift();
      }
    }

    const sessionIntercept =
      session.interceptSamples.length >= MIN_INTERCEPT_SAMPLES
        ? median(session.interceptSamples)
        : null;

    for (const entry of pending) {
      const request = entry.request;
      const key = routeKeyOf(entry.route);
      // Score every request with the coefficients it was sent under: refitting
      // first would grade a sample with parameters that already saw it.
      const refit = fitBefore.get(key) ?? null;
      // 系数只管内容增量；会话常量（系统提示词、工具定义）单算。
      const interceptSum = sessionIntercept ?? 0;
      const errorPct = this.routeErrorPct(this.routeState(key));
      const tokens = (counts: FeatureCounts): number =>
        Math.max(0, estimateWithFit(refit, counts) + interceptSum);
      if (request.unchanged) {
        const value = Math.round(tokens(request.orig));
        settlements.push({
          origTokens: value,
          sentTokens: value,
          savedTokens: 0,
          errorPct,
          scope: request.bodyOnly ? 'body-only' : 'full',
        });
        continue;
      }
      const origTokens = tokens(request.orig);
      const sentTokens = tokens(request.sent);
      settlements.push({
        origTokens: Math.round(origTokens),
        sentTokens: Math.round(sentTokens),
        savedTokens: Math.max(0, Math.round(origTokens - sentTokens)),
        errorPct,
        scope: request.bodyOnly ? 'body-only' : 'full',
      });
    }
    return settlements;
  }

  /**
   * 回合结束时把逐请求真实用量交给账本配对，结果留待下一条 did-turn-end 取走。
   *
   * 数量不符即整轮弃样：子代理、断点续跑、压缩插入都会让两边行数对不上，
   * 按位置硬配会以「拟合很好、外推很差」的形式污染系数。
   */
  noteTurnUsage(sessionId: string, usage: TokenMeterTurnUsage): void {
    const settlements = this.settleTurn(sessionId, usage.inputTokens);
    if (settlements.length === 0) return;
    const session = this.sessions.get(sessionId);
    if (session) session.ready = settlements;
  }

  /** 取走本回合已配对的结算结果。 */
  takeSettlements(sessionId: string): RequestSettlement[] {
    const session = this.sessions.get(sessionId);
    if (!session || session.ready.length === 0) return [];
    const ready = session.ready;
    session.ready = [];
    return ready;
  }

  /** 某路由当前的拟合结果；样本不足返回 null（调用方退回纯先验）。 */
  fitOf(route: TokenMeterRouteKey): TokenEstimatorFit | null {
    const state = this.routes.get(routeKeyOf(route));
    if (!state) return null;
    return fitEstimator(state.estimator, TOKEN_METER_RENDER_VERSION);
  }

  /** 某路由当前的估计误差；样本不足或未过门控时为 null。 */
  routeErrorPct(state: RouteState): number | null {
    if (state.residuals.length < 8) return null;
    const value = median(state.residuals);
    return value <= RESIDUAL_GATE ? value : null;
  }

  private routeState(key: string): RouteState {
    let state = this.routes.get(key);
    if (!state) {
      state = { estimator: createEstimatorState(TOKEN_METER_RENDER_VERSION), residuals: [] };
      this.routes.set(key, state);
      if (this.routes.size > MAX_ROUTES) {
        const oldest = this.routes.keys().next().value;
        if (oldest !== undefined && oldest !== key) this.routes.delete(oldest);
      }
    }
    return state;
  }

  /** 测试与诊断用：读取路由状态快照。 */
  inspectRoute(route: TokenMeterRouteKey): {
    samples: number;
    residuals: number;
    fit: TokenEstimatorFit | null;
  } {
    const state = this.routes.get(routeKeyOf(route));
    if (!state) return { samples: 0, residuals: 0, fit: null };
    return {
      samples: state.estimator.samples,
      residuals: state.residuals.length,
      fit: fitEstimator(state.estimator, TOKEN_METER_RENDER_VERSION),
    };
  }
}
