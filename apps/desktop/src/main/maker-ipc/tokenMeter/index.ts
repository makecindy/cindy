/**
 * 宿主 Token 计量服务（供应商正交）。
 *
 * 折叠前/折叠后 Token 由同一个估计器算出，两者相减得到节省量：
 *   tokens(body) = c + w · features(body)
 *
 * `w` 是路由（agentKind × providerId × model）级系数，来自该路由真实用量的
 * 岭回归，向离线拟合的通用先验收缩；`c` 是截距，按会话重估。相减时 `c` 与
 * 系统提示词、工具定义等常量部分全部抵消，误差只落在被折叠的内容上。
 *
 * 精度边界：这里没有分词器，`measure` 是拟合估计而非真分词。同族模型实测
 * 折叠量误差中位约 3%，分词器族未知的路由约 7%。因此对外暴露的误差带由
 * `errorPct` 给出；为 null 时调用方不应把数字当作精确值展示。
 */
import { featureCountsOfRequestBody } from './features.js';
import {
  TokenMeterLedger,
  type RequestSettlement,
  type TokenMeterRouteKey,
  type TokenMeterTurnUsage,
} from './ledger.js';
import { estimateWithFit, type TokenEstimatorFit } from './estimator.js';
import type { FeatureCounts } from './features.js';

export type { FeatureCounts } from './features.js';
export type { RequestSettlement, TokenMeterRouteKey, TokenMeterTurnUsage } from './ledger.js';
export { tokenMeterTurnUsageOf } from './collect.js';
export { RESIDUAL_GATE } from './ledger.js';

/** 一次请求的折叠前后 Token 与节省量。 */
export interface TokenMeasurement {
  origTokens: number;
  sentTokens: number;
  savedTokens: number;
}

export class TokenMeter {
  private readonly ledger = new TokenMeterLedger();

  /**
   * 估计某请求体的 Token 总数。
   *
   * 系数不足时退回纯先验；调用方应从 `settleTurn` 的 `errorPct` 取误差带，
   * 不要把这个值当作分词器结果。
   */
  measure(route: TokenMeterRouteKey, body: unknown): number {
    return Math.max(0, estimateWithFit(this.ledger.fitOf(route), featureCountsOfRequestBody(body)));
  }

  /**
   * 折叠前后 Token 一次算出（同一组系数，两次调用只差特征）。
   *
   * 两次估计共用截距与系统提示词部分，相减即只剩余被折叠内容的差异。
   */
  measurePair(route: TokenMeterRouteKey, origBody: unknown, sentBody: unknown): TokenMeasurement {
    const fit = this.ledger.fitOf(route);
    const origTokens = Math.max(0, estimateWithFit(fit, featureCountsOfRequestBody(origBody)));
    const sentTokens = Math.max(0, estimateWithFit(fit, featureCountsOfRequestBody(sentBody)));
    return {
      origTokens: Math.round(origTokens),
      sentTokens: Math.round(sentTokens),
      savedTokens: Math.max(0, Math.round(origTokens - sentTokens)),
    };
  }

  /** 请求发出后登记折叠前后特征，等回合结束与真实用量配对。 */
  recordRequest(
    sessionId: string,
    route: TokenMeterRouteKey,
    input: {
      origCounts: FeatureCounts;
      /** 未改写时可以省略，按先验回退到 origCounts。 */
      sentCounts?: FeatureCounts;
      unchanged: boolean;
      bodyOnly: boolean;
    },
    epoch?: number,
    slot?: number,
  ): void {
    this.ledger.record(
      sessionId,
      route,
      {
        orig: input.origCounts,
        sent: input.sentCounts ?? input.origCounts,
        unchanged: input.unchanged,
        bodyOnly: input.bodyOnly,
      },
      Date.now(),
      epoch,
      slot,
    );
  }

  /**
   * 派发时同步占住派发序槽位：大体请求的旁路扫描可能跨回合边界才完成，
   * 先占槽保证配对数量自洽；返回槽 id，供 recordRequest 回填。
   */
  reserveRequest(
    sessionId: string,
    route: TokenMeterRouteKey,
    epoch = this.ledger.epochOf(sessionId),
  ): number | null {
    return this.ledger.reserve(sessionId, route, epoch);
  }

  /** 当前回合代次；旁路扫描用它在提交时丢弃跨边界的过期样本。 */
  epochOf(sessionId: string): number {
    return this.ledger.epochOf(sessionId);
  }

  discardTurn(sessionId: string): void {
    this.ledger.discardTurn(sessionId);
  }

  /** 收官：真实用量到达时按口径合并，等下—条 did-turn-end 配对。 */
  noteTurnUsage(sessionId: string, usage: TokenMeterTurnUsage): void {
    this.ledger.noteTurnUsage(sessionId, usage);
  }

  /** 取走本回合已配对的结算结果。 */
  takeSettlements(sessionId: string): RequestSettlement[] {
    return this.ledger.takeSettlements(sessionId);
  }

  inspect(route: TokenMeterRouteKey): {
    samples: number;
    residuals: number;
    fit: TokenEstimatorFit | null;
    pending: number;
  } {
    return this.ledger.inspectRoute(route);
  }

  /** 测试与诊断用：读取某会话某路由的截距残差池。 */
  inspectInterceptPool(sessionId: string, route: TokenMeterRouteKey): number[] {
    return this.ledger.inspectInterceptPool(sessionId, route);
  }
}

let shared: TokenMeter | null = null;

export function tokenMeter(): TokenMeter {
  if (!shared) shared = new TokenMeter();
  return shared;
}

/** 测试用：丢弃进程级单例。 */
export function resetTokenMeter(): void {
  shared = null;
}
