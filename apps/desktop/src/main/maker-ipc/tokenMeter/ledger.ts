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
import { emptyFeatureCounts, TOKEN_METER_RENDER_VERSION, type FeatureCounts } from './features.js';

/** 每个 turn 最多留存的请求数；超出即视为该 turn 不可用。 */
const MAX_PENDING_PER_TURN = 256;
/** 同时在册的会话上限（防止长期运行累积）。 */
const MAX_SESSIONS = 64;
/** 残差门控窗口。 */
const RESIDUAL_WINDOW = 40;
/** 每会话截距重估所需的最小样本。 */
const MIN_INTERCEPT_SAMPLES = 3;
/** 每会话截距重估窗口。 */
export const INTERCEPT_WINDOW = 12;
/** 同时拟合的路由上限。 */
const MAX_ROUTES = 64;
/** 每会话最多留存的用量桶；超出视为流态异常，弃样防积累。 */
const MAX_BUCKETS = 64;
/**
 * 每会话截距池按路由分池，而路由键取自插件改写后的发送侧 model：长期会话里插件
 * 反复改写 model 会让这张图无界增长。封顶后最老的路由池被逐出，只会让该路由
 * 重新攒截距样本，不影响估计的正确性（估计在样本不足时回落到无截距）。
 */
const MAX_SESSION_INTERCEPT_ROUTES = 16;
/**
 * 窗口语义下的并发派发判定：同一桶内相邻请求派发间隔小于该值时，
 * 认为是并发子代理流，响应序可能与派发序不一致，弃样不校准。
 * 顺序回回的间隔至少是上一次请求的时延（远大于该值）。
 */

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

/** 用量行的报告语义：决定与请求队列怎么配对。 */
export type TokenMeterUsageMode =
  /** 累计快照：同键后到者替换（Pi segments）；无键时按追加处理，靠数量核对保护。 */
  | 'snapshot'
  /** 逐边界增量桶：每桶只含上一桶之后发出的请求（Claude Code usageSegments、ACP 回执）。 */
  | 'window'
  /** 语义未知（旧引擎兜底的回合总量）：无法可靠配对，不用于校准。 */
  | 'unknown';

/** 每请求真实输入用量（input + cacheRead + cacheCreate），按发出顺序。 */
export interface TokenMeterUsageRow {
  /**
   * 身份键：同键的用量是累计快照，后到者替换（Pi 的 segments 共享 settlementId）；
   * null 表示逐边界增量（Claude Code 的 usageSegments、ACP 回执），按序追加。
   * 续跑边界逐个 done 地到，合并后才能和跨边界的请求队列配对。
   */
  key: string | null;
  input: number;
  /** 行级语义提示；配对以整批的 mode 为准（同一 done 只有一种口径）。 */
  mode?: TokenMeterUsageMode;
}

export interface TokenMeterTurnUsage {
  inputTokens: TokenMeterUsageRow[];
  /** 本批行的报告语义；缺省按 unknown 处理（不用于校准）。 */
  mode?: TokenMeterUsageMode;
  /** 引擎明示本批行不完整（如 CC usageSegmentsComplete=false）时不得用于校准。 */
  calibratable?: boolean;
}

export interface PendingRequest {
  /** 占位槽回填前为 null：配对时仍未回填则整轮 fail-closed 弃样。 */
  orig: FeatureCounts | null;
  /** 不传且 unchanged 时的同体回退：由 record 合成 sent = orig。 */
  sent?: FeatureCounts;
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
  /** 派发时刻（毫秒）；窗口语义下用于识别并发派发。 */
  at: number;
  /** 占位槽 id：大体的旁路扫描完成前先占住派发序，扫描完成后按 id 回填。 */
  slot?: number;
}

/** 一次 done 事件带来的逐请求用量行，按到达顺序保存。 */
interface UsageBucket {
  mode: TokenMeterUsageMode;
  rows: Array<{ key: string | null; input: number }>;
  /** 引擎明示行不完整的桶：照常配对发布估计，但不进训练。 */
  calibratable?: boolean;
}

interface SessionState {
  pending: PendingEntry[];
  /** 每条路由各自的「真实用量 − 系数部分」窗口；跨路由混池会把切换前路由的残差算进切换后的结算。 */
  interceptByRoute: Map<string, number[]>;
  /** 每条路由窗口的估计基准：true=路由拟合、false=纯先验。该路由基准翻转时只清自己的窗。 */
  interceptBasisByRoute: Map<string, boolean>;
  /** 已配对但尚未随 did-turn-end 下发的结算结果。 */
  ready: RequestSettlement[];
  /** 逐边界用量桶，结算时一次性配对。 */
  buckets: UsageBucket[];
  /** 终态错误后关闭：忽略 Pi 重试耗尽时 error 之后补发的同结算 done。 */
  closed?: boolean;
}

function median(values: number[]): number {
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function toFeatureCounts(value: FeatureCounts | null | undefined): FeatureCounts {
  return { ...(value ?? emptyFeatureCounts()) };
}

export class TokenMeterLedger {
  private readonly routes = new Map<string, RouteState>();
  private readonly sessions = new Map<string, SessionState>();
  /** 回合代次按会话独立存账：缺席会话也要换代，否则「首个请求 >512k」的旁路扫描
   * 在排程与提交之间跨越回合边界时拿不到过期证据（缺席恒 0 的空洞）。 */
  /** 回合代次存账：封顶防跨任务累积；逐出只影响老会话的过期扫描防护（宁丢不污染）。 */
  private readonly epochs = new Map<string, number>();

  private bumpEpoch(sessionId: string): void {
    const next = (this.epochs.get(sessionId) ?? 0) + 1;
    this.epochs.set(sessionId, next);
    if (this.epochs.size > MAX_SESSIONS * 4) {
      const oldest = this.epochs.keys().next().value;
      if (oldest !== undefined && oldest !== sessionId) this.epochs.delete(oldest);
    }
  }

  /** 记录一次已发出的请求（折叠前后的特征）；slot 指向占位槽时回填。 */
  record(
    sessionId: string,
    route: TokenMeterRouteKey,
    request: PendingRequest,
    at = Date.now(),
    epoch?: number,
    slot?: number,
  ): void {
    // 过期登记：扫描跨过回合边界才完成（代次已换代），这些特征不可配对，丢弃。
    // 按会话独立存账的代次在会话缺席时也有效。
    if (epoch !== undefined && epoch !== (this.epochs.get(sessionId) ?? 0)) return;
    let session = this.sessions.get(sessionId);
    if (slot !== undefined) {
      const entry = session?.pending.find((p) => p.slot === slot);
      if (!entry) return; // 槽已被回合边界清场：整轮已弃样，别把迟到样本带进下一回合。
      if (request.orig == null) return; // 没带计数的回填不是回填。
      entry.request = {
        orig: toFeatureCounts(request.orig ?? undefined),
        sent: toFeatureCounts(request.unchanged ? request.orig : request.sent),
        unchanged: request.unchanged,
        bodyOnly: request.bodyOnly,
      };
      return;
    }
    if (!session) {
      session = this.ensureSession(sessionId);
    }
    // 新回合的第一个请求重新开门（终态错误关闭的会话在这里恢复计量）。
    session.closed = false;
    // unchanged 意味着插件原样放行：sent 与 orig 同体（估计与校准共用同一体）。
    const sentCounts = request.unchanged ? request.orig : request.sent;
    if (session.pending.length >= MAX_PENDING_PER_TURN) {
      session.pending.length = 0;
      return;
    }
    session.pending.push({
      route: { ...route },
      request: {
        orig: toFeatureCounts(request.orig ?? undefined),
        sent: toFeatureCounts(sentCounts),
        unchanged: request.unchanged,
        bodyOnly: request.bodyOnly,
      },
      at,
    });
    this.routeState(routeKeyOf(route));
  }

  /**
   * 放弃某会话本回合的待配对请求与用量（终态失败 / 回合兜底清理时调用）。
   */
  discardTurn(sessionId: string): void {
    // 代次换代不依赖会话存在：缺席会话也要推进，封住首扫描跨界的空洞。
    this.bumpEpoch(sessionId);
    const session = this.sessions.get(sessionId);
    if (!session) return;
    session.pending.length = 0;
    session.buckets.length = 0;
    session.ready = [];
    session.closed = true;
    // 完全排干的会话即刻移除；有校准残余的保留（LRU/封顶兜底）。
    this.dropIfDrained(sessionId, session);
  }

  /** 当前回合代次；登记方在旁路回调里比对，过期即丢弃。 */
  epochOf(sessionId: string): number {
    return this.epochs.get(sessionId) ?? 0;
  }

  /**
   * 用配好的每请求真实输入量给样本记账并更新路由系数；不改动队列与桶。
   *
   * 真实用量是插件处理后发出的那份正文产生的，校准只能用 sent 的特征：
   * 拿 orig 训练会把较小的实际用量配给较大的原始正文，持续折叠会把系数压低。
   */
  private score(
    session: SessionState,
    pending: PendingEntry[],
    actualInputs: number[],
    calibratable: boolean,
  ): RequestSettlement[] {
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
      // pair() 已拦下未回填的占位槽；这里再收一次窄化类型。
      if (request.orig === null) continue;
      // 并发派发时响应序可能错位；宁可少拟合也不把真实用量安到别的请求上。
      if (calibratable && Number.isFinite(actual) && actual > 0 && !request.bodyOnly) {
        // 校准只用 sent 的特征：拿 orig 训练会持续把系数压低（用量属于发出正文）。
        addEstimationSample(state.estimator, request.sent ?? request.orig, actual);
        const estimate = estimateWithFit(fit, request.sent ?? request.orig);
        if (actual > 0) {
          state.residuals.push(Math.abs(actual - estimate) / actual);
          if (state.residuals.length > RESIDUAL_WINDOW) state.residuals.shift();
        }
        // 截距基准按路由记账：会话内拟合↔冷路由交替时，换代只影响自己的窗，
        // 冷路由的池不被反复清空（否则永远攒不满 MIN_INTERCEPT_SAMPLES）。
        const basis = fit !== null;
        const priorBasis = session.interceptBasisByRoute.get(key);
        if (priorBasis !== undefined && priorBasis !== basis) {
          const ownPool = session.interceptByRoute.get(key);
          if (ownPool) ownPool.length = 0;
        }
        session.interceptBasisByRoute.set(key, basis);
        // 残差按路由分池：会话内切换 provider/模型时，切换前路由的截距不得
        // 泄漏进切换后路由的结算（两者基线量级可以差一个数量级）。
        const pool = session.interceptByRoute.get(key) ?? [];
        if (pool.length === 0 && !session.interceptByRoute.has(key)) {
          session.interceptByRoute.set(key, pool);
          session.interceptBasisByRoute.set(key, basis);
          while (session.interceptByRoute.size > MAX_SESSION_INTERCEPT_ROUTES) {
            const oldest = session.interceptByRoute.keys().next();
            if (oldest.done) break;
            session.interceptByRoute.delete(oldest.value);
            session.interceptBasisByRoute.delete(oldest.value);
          }
        }
        pool.push(actual - estimate);
        if (pool.length > INTERCEPT_WINDOW) pool.shift();
      }
    }

    for (const entry of pending) {
      const request = entry.request;
      // pair() 已拦下未回填的占位槽；这里再收一次窄化类型。
      if (request.orig === null) continue;
      const key = routeKeyOf(entry.route);
      // Score every request with the coefficients it was sent under: refitting
      // first would grade a sample with parameters that already saw it.
      const refit = fitBefore.get(key) ?? null;
      // 系数只管内容增量；会话常量（系统提示词、工具定义）单算。
      // body-only 续写体里没有会话常量，估计不得再叠加全上下文截距。
      const withIntercept = !request.bodyOnly;
      const routePool = session.interceptByRoute.get(key);
      const interceptSum =
        routePool && routePool.length >= MIN_INTERCEPT_SAMPLES ? median(routePool) : 0;
      const errorPct = this.routeErrorPct(this.routeState(key));
      const tokens = (counts: FeatureCounts): number =>
        Math.max(
          0,
          estimateWithFit(refit, counts, { omitIntercept: !withIntercept }) +
            (withIntercept ? interceptSum : 0),
        );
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
      const sentTokens = tokens(request.sent ?? request.orig);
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
   * 回合内的一个 done 事件把逐请求用量交给账本，跨续跑边界按桶累积；
   * 真正的配对延迟到 takeSettlements，最后一个边界到齐后再算。
   */
  noteTurnUsage(sessionId: string, usage: TokenMeterTurnUsage): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) return;
    const rows = usage.inputTokens
      .filter((row) => row.input > 0)
      .map((row) => ({ key: row.key, input: row.input }));
    if (rows.length === 0) return;
    const mode = usage.mode ?? usage.inputTokens[0]?.mode ?? 'unknown';
    const calibratable = usage.calibratable !== false;
    const last = session.buckets[session.buckets.length - 1];
    if (mode === 'snapshot' && last?.mode === 'snapshot') {
      // 同语义的累计快照原位合并：同键替换（重投递/累计重报），新键追加（新边界）。
      if (!calibratable) last.calibratable = false;
      for (const row of rows) {
        const i = row.key === null ? -1 : last.rows.findIndex((r) => r.key === row.key);
        if (i >= 0) last.rows[i] = row;
        else last.rows.push(row);
      }
      return;
    }
    session.buckets.push({ mode, rows, calibratable: calibratable ? undefined : false });
    if (session.buckets.length > MAX_BUCKETS) {
      // 流态异常（桶远多于请求）：弃样防积累。
      session.pending.length = 0;
      session.buckets.length = 0;
    }
  }

  /** 占位槽序号；reserve/record 用它把回填对回派发位。 */
  private slotSeq = 0;

  /**
   * 派发时同步占住请求队列的一个槽位：大体请求的旁路扫描逐片让步，
   * 可能在回合边界之后才完成。先占槽保证配对数量自洽（用量行不会
   * 多于请求行），扫描迟到时整轮 fail-closed 弃样，而不是把上一回合
   * 的特征带进下一回合。
   */
  /** 创建或复用会话状态：创建时强制 MAX_SESSIONS 逐出（含 epochs 同步清理）。 */
  private ensureSession(sessionId: string): SessionState {
    let session = this.sessions.get(sessionId);
    if (session) return session;
    session = {
      pending: [],
      interceptByRoute: new Map(),
      interceptBasisByRoute: new Map(),
      ready: [],
      buckets: [],
    };
    this.sessions.set(sessionId, session);
    if (this.sessions.size > MAX_SESSIONS) {
      const oldest = this.sessions.keys().next().value;
      if (oldest !== undefined && oldest !== sessionId) {
        this.sessions.delete(oldest);
        this.epochs.delete(oldest);
      }
    }
    return session;
  }

  /** 回合边界消费后调用：完全排干且无校准残余的会话即刻移除，不等到 LRU。 */
  private dropIfDrained(sessionId: string, session: SessionState): void {
    if (session.pending.length > 0 || session.buckets.length > 0 || session.ready.length > 0) {
      return;
    }
    for (const pool of session.interceptByRoute.values()) {
      if (pool.length > 0) return;
    }
    this.sessions.delete(sessionId);
  }

  reserve(sessionId: string, route: TokenMeterRouteKey, epoch?: number): number | null {
    if (epoch !== undefined && epoch !== (this.epochs.get(sessionId) ?? 0)) return null;
    const session = this.ensureSession(sessionId);
    session.closed = false;
    if (session.pending.length >= MAX_PENDING_PER_TURN) {
      session.pending.length = 0;
      return null;
    }
    const slot = ++this.slotSeq;
    session.pending.push({
      route: { ...route },
      request: { orig: null, unchanged: false, bodyOnly: false },
      at: Date.now(),
      slot,
    });
    this.routeState(routeKeyOf(route));
    return slot;
  }

  /** 取走本回合已配对的结算结果；回合内残留的请求或用量桶先配对一次再清场。 */
  takeSettlements(sessionId: string): RequestSettlement[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    if (session.ready.length === 0 && (session.pending.length > 0 || session.buckets.length > 0)) {
      const hadPending = session.pending.length > 0;
      session.ready = this.pair(session);
      // 真正消耗了请求队列才换代：此后才完成的旁路扫描属于过期代次。
      // 只有用量桶（计量被关的回合）不算边界，避免顶掉下一回合的有效代次。
      if (hadPending) this.bumpEpoch(sessionId);
    }
    const ready = session.ready;
    session.ready = [];
    // 完全排干且无校准残余的会话即刻移除（epochs 保留以维持代次单调）。
    this.dropIfDrained(sessionId, session);
    return ready;
  }

  /**
   * 回合结束配对：把跨边界累积的用量桶与请求队列按报告语义对齐。
   *
   * 不回轮次（自动化、子代理）的事件不会到达这里，它们的请求会在回合边界被清掉；
   * 数量对不上说明有请求没等到用量（流式截断/压缩插入），整轮弃样——
   * 猜错会把真实用量安到别的请求上，以「拟合很好、外推很差」的形式污染系数。
   *
   * 窗口语义（Claude Code / ACP）的桶只含上一桶之后派发的请求，用光标逐桶对齐；
   * 同桶相邻请求派发间隔过近（并发子代理流）时响应序可能错位，样本不进系数，
   * 结算仍按派发序发布估计值（估计只依赖特征，不依赖配对）。
   */
  private pair(session: SessionState): RequestSettlement[] {
    const buckets = session.buckets;
    const pending = session.pending;
    session.buckets = [];
    session.pending = [];
    if (buckets.length === 0 || pending.length === 0) return [];
    // 占位槽在配对时仍未回填（扫描丢失/跨边界）：整轮 fail-closed 弃样。
    if (pending.some((p) => p.request.orig === null)) return [];

    const modes = new Set(buckets.map((bucket) => bucket.mode));
    if (modes.has('unknown') || modes.size !== 1) return [];

    const actuals: number[] = [];
    let calibratable = true;
    if (modes.has('window')) {
      let cursor = 0;
      for (const bucket of buckets) {
        if (cursor + bucket.rows.length > pending.length) return [];
        if (bucket.calibratable === false) calibratable = false;
        // 同一窗口桶内 ≥2 行即响应序不可证（CC 的用量行按响应事件序插入，并发子请求
        // 的派发间隔再大也证明不了顺序）：fail-closed，配对照做但不进训练。
        if (bucket.rows.length > 1) calibratable = false;
        for (let i = 0; i < bucket.rows.length; i += 1) {
          actuals.push(bucket.rows[i]!.input);
        }
        cursor += bucket.rows.length;
      }
      if (cursor !== pending.length) return [];
    } else {
      // 累计快照：同键后到者替换，按首次出现顺序即派发顺序（键就是关联凭证）。
      const rows: Array<{ key: string | null; input: number }> = [];
      for (const bucket of buckets) {
        if (bucket.calibratable === false) calibratable = false;
        for (const row of bucket.rows) {
          const i = row.key === null ? -1 : rows.findIndex((r) => r.key === row.key);
          if (i >= 0) rows[i] = row;
          else rows.push(row);
        }
      }
      if (rows.length !== pending.length) return [];
      for (const row of rows) actuals.push(row.input);
    }
    return this.score(session, pending, actuals, calibratable);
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

  /** 测试与诊断用：读取某会话某路由的截距残差池快照。 */
  inspectInterceptPool(sessionId: string, route: TokenMeterRouteKey): number[] {
    return [...(this.sessions.get(sessionId)?.interceptByRoute.get(routeKeyOf(route)) ?? [])];
  }

  /** 测试与诊断用：读取路由状态快照。 */
  inspectRoute(route: TokenMeterRouteKey): {
    samples: number;
    residuals: number;
    fit: TokenEstimatorFit | null;
    /** 已记录待配对的请求数（诊断用：卡住的 pending 意味着回合没走到配对）。 */
    pending: number;
  } {
    const state = this.routes.get(routeKeyOf(route));
    if (!state) return { samples: 0, residuals: 0, fit: null, pending: 0 };
    let pending = 0;
    for (const session of this.sessions.values()) pending += session.pending.length;
    return {
      samples: state.estimator.samples,
      residuals: state.residuals.length,
      fit: fitEstimator(state.estimator, TOKEN_METER_RENDER_VERSION),
      pending,
    };
  }
}
