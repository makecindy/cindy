import { randomUUID } from 'node:crypto';
import type { UsageSnapshot } from '../../types/events.js';

export interface UsageSegment {
  id?: string;
  model?: string;
  requestModel?: string;
  modelConfirmed?: boolean;
  priceVariant?: 'standard' | 'priority' | 'fast' | 'batch' | 'ultrafast';
  ambiguousPriceVariant?: true;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
  cacheCreate1hTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  requestBoundaryUnknown?: true;
  complete?: boolean;
}

export class RequestUsageTracker {
  private meteringEpoch = randomUUID();
  private meteringModels = new Map<string, UsageSegment>();

  snapshot() {
    return { epoch: this.meteringEpoch, models: [...this.meteringModels.values()].map(row => ({ ...row })) };
  }

  ingest(usage: UsageSegment): void {
    const model = usage.model ?? 'unknown';
    const previous = this.meteringModels.get(model);
    this.meteringModels.set(model, {
      model,
      inputTokens: (previous?.inputTokens ?? 0) + usage.inputTokens,
      outputTokens: (previous?.outputTokens ?? 0) + usage.outputTokens,
      cacheReadTokens: (previous?.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0),
      cacheCreateTokens: (previous?.cacheCreateTokens ?? 0) + (usage.cacheCreateTokens ?? 0),
    });
  }

}

export class UsageTracker {
  private requestMeter = new RequestUsageTracker();
  getRequestMetering() { return this.requestMeter.snapshot(); }
  private currentTurn = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };

  private currentTurnSegments: UsageSegment[] = [];
  private currentTurnSegmentIndex = new Map<string, number>();

  private lastApi = { input: 0, cacheRead: 0, cacheCreate: 0 };

  private contextWindow = 0;

  private cumulativeCostUsd = 0;

  private cumulativeCostUsdByModel = new Map<string, number>();

  private turnCache = { read: 0, create: 0, uncachedInput: 0, apiCalls: 0 };
  private sessionCache = { read: 0, create: 0, uncachedInput: 0, apiCalls: 0 };

  ingestRequestMeteringOnly(usage: UsageSegment): void {
    this.requestMeter.ingest({
      model: usage.model,
      inputTokens: Math.max(0, usage.inputTokens),
      outputTokens: Math.max(0, usage.outputTokens),
      cacheReadTokens: Math.max(0, usage.cacheReadTokens ?? 0),
      cacheCreateTokens: Math.max(0, usage.cacheCreateTokens ?? 0),
    });
  }

  ingestApiCallUsage(usage: UsageSegment): void {
    this.appendUsageSegment(usage);
  }

  upsertApiCallUsage(
    segmentId: string,
    usage: UsageSegment,
    options?: { updateContext?: boolean },
  ): void {
    const updateContext = options?.updateContext !== false;
    if (!segmentId) {
      this.appendUsageSegment(usage, updateContext);
      return;
    }
    const existingIndex = this.currentTurnSegmentIndex.get(segmentId);
    if (existingIndex === undefined) {
      this.appendUsageSegment({ ...usage, id: segmentId }, updateContext);
      return;
    }
    const existing = this.currentTurnSegments[existingIndex]!;
    const merged: UsageSegment = {
      ...existing,
      ...usage,
      id: segmentId,
      model: existing.model ?? usage.model,
      priceVariant: existing.priceVariant ?? usage.priceVariant,
      inputTokens: Math.max(existing.inputTokens, usage.inputTokens),
      outputTokens: Math.max(existing.outputTokens, usage.outputTokens),
      cacheReadTokens: Math.max(existing.cacheReadTokens ?? 0, usage.cacheReadTokens ?? 0),
      cacheCreateTokens: Math.max(existing.cacheCreateTokens ?? 0, usage.cacheCreateTokens ?? 0),
      ...(existing.cacheCreate1hTokens !== undefined || usage.cacheCreate1hTokens !== undefined
        ? {
            cacheCreate1hTokens: Math.max(
              existing.cacheCreate1hTokens ?? 0,
              usage.cacheCreate1hTokens ?? 0,
            ),
          }
        : {}),
      reasoningTokens: Math.max(existing.reasoningTokens ?? 0, usage.reasoningTokens ?? 0),
      costUsd: Math.max(existing.costUsd ?? 0, usage.costUsd ?? 0),
      ...(existing.complete !== undefined || usage.complete !== undefined
        ? { complete: existing.complete === true || usage.complete === true }
        : {}),
    };
    this.currentTurnSegments[existingIndex] = merged;
    this.requestMeter.ingest({
      model: merged.model,
      inputTokens: merged.inputTokens - existing.inputTokens,
      outputTokens: merged.outputTokens - existing.outputTokens,
      cacheReadTokens: (merged.cacheReadTokens ?? 0) - (existing.cacheReadTokens ?? 0),
      cacheCreateTokens: (merged.cacheCreateTokens ?? 0) - (existing.cacheCreateTokens ?? 0),
    });
    this.applyUsageDelta(
      {
        inputTokens: merged.inputTokens - existing.inputTokens,
        outputTokens: merged.outputTokens - existing.outputTokens,
        cacheReadTokens: (merged.cacheReadTokens ?? 0) - (existing.cacheReadTokens ?? 0),
        cacheCreateTokens: (merged.cacheCreateTokens ?? 0) - (existing.cacheCreateTokens ?? 0),
      },
      false,
      updateContext,
    );
    if (
      updateContext &&
      (merged.inputTokens > 0 ||
        (merged.cacheReadTokens ?? 0) > 0 ||
        (merged.cacheCreateTokens ?? 0) > 0)
    ) {
      this.lastApi = {
        input: merged.inputTokens,
        cacheRead: merged.cacheReadTokens ?? 0,
        cacheCreate: merged.cacheCreateTokens ?? 0,
      };
    }
  }

  private appendUsageSegment(usage: UsageSegment, updateContext = true): void {
    const normalized: UsageSegment = {
      ...usage,
      inputTokens: Math.max(0, usage.inputTokens),
      outputTokens: Math.max(0, usage.outputTokens),
      cacheReadTokens: Math.max(0, usage.cacheReadTokens ?? 0),
      cacheCreateTokens: Math.max(0, usage.cacheCreateTokens ?? 0),
      ...(usage.reasoningTokens !== undefined
        ? { reasoningTokens: Math.max(0, usage.reasoningTokens) }
        : {}),
      ...(usage.costUsd !== undefined ? { costUsd: Math.max(0, usage.costUsd) } : {}),
    };
    if (normalized.id)
      this.currentTurnSegmentIndex.set(normalized.id, this.currentTurnSegments.length);
    this.currentTurnSegments.push(normalized);
    this.applyUsageDelta(normalized, !normalized.requestBoundaryUnknown, updateContext);
    this.requestMeter.ingest(normalized);
  }

  private applyUsageDelta(
    usage: Pick<
      UsageSegment,
      'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheCreateTokens'
    >,
    isNewApiCall: boolean,
    updateContext = true,
  ): void {
    const cr = usage.cacheReadTokens ?? 0;
    const cc = usage.cacheCreateTokens ?? 0;

    if (updateContext && isNewApiCall && (usage.inputTokens > 0 || cr > 0 || cc > 0)) {
      this.lastApi.input = usage.inputTokens;
      this.lastApi.cacheRead = cr;
      this.lastApi.cacheCreate = cc;
    }

    this.currentTurn.input += usage.inputTokens;
    this.currentTurn.output += usage.outputTokens;
    this.currentTurn.cacheRead += cr;
    this.currentTurn.cacheCreate += cc;

    this.turnCache.read += cr;
    this.turnCache.create += cc;
    this.turnCache.uncachedInput += usage.inputTokens;
    if (isNewApiCall) this.turnCache.apiCalls += 1;
    this.sessionCache.read += cr;
    this.sessionCache.create += cc;
    this.sessionCache.uncachedInput += usage.inputTokens;
    if (isNewApiCall) this.sessionCache.apiCalls += 1;
  }

  ingestTurnAggregateCacheStats(usage: {
    inputTokens: number;
    cacheReadTokens?: number;
    cacheCreateTokens?: number;
  }): void {
    const aggregateInput = usage.inputTokens;
    const aggregateCacheRead = usage.cacheReadTokens ?? this.currentTurn.cacheRead;
    const aggregateCacheCreate = usage.cacheCreateTokens ?? this.currentTurn.cacheCreate;
    const deltaRead = Math.max(0, aggregateCacheRead - this.currentTurn.cacheRead);
    const deltaCreate = Math.max(0, aggregateCacheCreate - this.currentTurn.cacheCreate);
    const deltaUncached = Math.max(0, aggregateInput - this.currentTurn.input);

    if (deltaRead === 0 && deltaCreate === 0 && deltaUncached === 0) return;

    this.turnCache.read += deltaRead;
    this.turnCache.create += deltaCreate;
    this.turnCache.uncachedInput += deltaUncached;
    this.sessionCache.read += deltaRead;
    this.sessionCache.create += deltaCreate;
    this.sessionCache.uncachedInput += deltaUncached;
    if (this.turnCache.apiCalls === 0) {
      this.turnCache.apiCalls = 1;
      this.sessionCache.apiCalls += 1;
    }
  }

  setContextTokensAfterCompact(postTokens: number): void {
    if (postTokens > 0) {
      this.lastApi = { input: postTokens, cacheRead: 0, cacheCreate: 0 };
    }
  }

  setContextWindow(window: number): void {
    if (window > 0) this.contextWindow = window;
  }

  markContextOverflow(measured?: { promptTokens: number; contextWindow: number }): void {
    if (measured) {
      this.contextWindow = this.contextWindow > 0
        ? Math.min(this.contextWindow, measured.contextWindow) : measured.contextWindow;
      this.lastApi = { input: measured.promptTokens, cacheRead: 0, cacheCreate: 0 };
      return;
    }
    if (this.contextWindow <= 0) return;
    const current = this.lastApi.input + this.lastApi.cacheRead + this.lastApi.cacheCreate;
    if (current >= this.contextWindow) return;
    this.lastApi = { input: this.contextWindow, cacheRead: 0, cacheCreate: 0 };
  }

  getTurnUsage(): {
    input: number;
    output: number;
    cacheRead: number;
    cacheCreate: number;
  } {
    return { ...this.currentTurn };
  }

  getTurnUsageSegments(): UsageSegment[] {
    return this.currentTurnSegments.map((segment) => ({ ...segment }));
  }

  endTurn(turnUsage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreateTokens?: number;
    costUsd?: number;
    replaceLastApi?: boolean;
    lastApiCacheCompletion?: { inputTokens: number; cacheReadTokens: number; cacheCreateTokens: number };
  }): UsageSnapshot {
    if (turnUsage) {
      this.currentTurn.input = turnUsage.inputTokens;
      this.currentTurn.output = turnUsage.outputTokens;
      const cacheRead = turnUsage.cacheReadTokens ?? this.currentTurn.cacheRead;
      const cacheCreate = turnUsage.cacheCreateTokens ?? this.currentTurn.cacheCreate;
      this.currentTurn.cacheRead = cacheRead;
      this.currentTurn.cacheCreate = cacheCreate;
      if (typeof turnUsage.costUsd === 'number') {
        this.cumulativeCostUsd = turnUsage.costUsd;
      }
      if (
        turnUsage.replaceLastApi ??
        (this.lastApi.input === 0 && this.lastApi.cacheRead === 0 && this.lastApi.cacheCreate === 0)
      ) {
        this.lastApi.input = turnUsage.inputTokens;
        this.lastApi.cacheRead = cacheRead;
        this.lastApi.cacheCreate = cacheCreate;
      }
      if (turnUsage.lastApiCacheCompletion) {
        this.lastApi = {
          input: turnUsage.lastApiCacheCompletion.inputTokens,
          cacheRead: turnUsage.lastApiCacheCompletion.cacheReadTokens,
          cacheCreate: turnUsage.lastApiCacheCompletion.cacheCreateTokens,
        };
      }
    }
    const snap = this.snapshot();
    this.currentTurn = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
    this.currentTurnSegments = [];
    this.currentTurnSegmentIndex.clear();
    this.turnCache = { read: 0, create: 0, uncachedInput: 0, apiCalls: 0 };
    return snap;
  }

  beginTurn(): void {
    this.currentTurn = { input: 0, output: 0, cacheRead: 0, cacheCreate: 0 };
    this.currentTurnSegments = [];
    this.currentTurnSegmentIndex.clear();
    this.turnCache = { read: 0, create: 0, uncachedInput: 0, apiCalls: 0 };
  }

  ingestModelCosts(modelCosts: Record<string, number | undefined>): void {
    for (const [model, cost] of Object.entries(modelCosts)) {
      if (typeof cost === 'number' && cost > 0) {
        this.cumulativeCostUsdByModel.set(model, cost);
      }
    }
  }

  getCostByModel(): Record<string, number> {
    return Object.fromEntries(this.cumulativeCostUsdByModel);
  }

  getCacheStats(): {
    turn: {
      read: number;
      create: number;
      uncachedInput: number;
      apiCalls: number;
      hitRate: number | null;
    };
    session: {
      read: number;
      create: number;
      uncachedInput: number;
      apiCalls: number;
      hitRate: number | null;
    };
  } {
    const calc = (b: { read: number; create: number; uncachedInput: number }): number | null => {
      const denom = b.read + b.create + b.uncachedInput;
      return denom > 0 ? b.read / denom : null;
    };
    return {
      turn: { ...this.turnCache, hitRate: calc(this.turnCache) },
      session: { ...this.sessionCache, hitRate: calc(this.sessionCache) },
    };
  }

  snapshot(): UsageSnapshot {
    return {
      tokenUsage: this.currentTurn.input + this.currentTurn.output,
      contextTokens: this.lastApi.input + this.lastApi.cacheRead + this.lastApi.cacheCreate,
      contextWindow: this.contextWindow,
      costUsd: this.cumulativeCostUsd,
    };
  }
}
