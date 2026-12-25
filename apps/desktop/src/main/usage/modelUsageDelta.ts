export interface ModelUsageCumulative {
  costUSD: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export interface ModelUsageDeltaEntry {
  model: string;
  costUsdDelta: number;
  inputTokensDelta: number;
  outputTokensDelta: number;
  cacheReadTokensDelta: number;
  cacheCreateTokensDelta: number;
}

export interface ObservedModelTurnUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
}

export function modelUsageTokenCount(delta: Pick<ModelUsageDeltaEntry,
  'inputTokensDelta' | 'outputTokensDelta' | 'cacheReadTokensDelta' | 'cacheCreateTokensDelta'
>): number {
  return Math.round(num(delta.inputTokensDelta) + num(delta.outputTokensDelta) +
    num(delta.cacheReadTokensDelta) + num(delta.cacheCreateTokensDelta));
}

function sanitize(raw: unknown): ModelUsageCumulative {
  const r = (raw ?? {}) as Record<string, unknown>;
  return {
    costUSD: num(r.costUSD),
    inputTokens: num(r.inputTokens),
    outputTokens: num(r.outputTokens),
    cacheReadInputTokens: num(r.cacheReadInputTokens),
    cacheCreationInputTokens: num(r.cacheCreationInputTokens),
  };
}

export function computeModelUsageDeltas(
  prev: Map<string, ModelUsageCumulative> | undefined,
  current: Record<string, unknown>,
  observedTurnUsage?: ReadonlyMap<string, ObservedModelTurnUsage>,
  options: { cumulativeStartsAtZero?: boolean } = {},
): { next: Map<string, ModelUsageCumulative>; deltas: ModelUsageDeltaEntry[] } {
  const next = new Map<string, ModelUsageCumulative>();
  const deltas: ModelUsageDeltaEntry[] = [];

  for (const [model, raw] of Object.entries(current)) {
    if (!model) continue;
    const cum = sanitize(raw);
    const last = prev?.get(model);
    const reset =
      last !== undefined &&
      (cum.costUSD < last.costUSD ||
        cum.inputTokens < last.inputTokens ||
        cum.outputTokens < last.outputTokens ||
        cum.cacheReadInputTokens < last.cacheReadInputTokens ||
        cum.cacheCreationInputTokens < last.cacheCreationInputTokens);
    const unbaselined = reset || last === undefined;
    const cumulativeStartsAtZero = options.cumulativeStartsAtZero === true;
    const observed =
      observedTurnUsage?.get(model) ?? observedTurnUsage?.get(model.replace(/\[[^\]]*\]\s*$/, ''));
    const observedMatchesCumulative =
      observed !== undefined &&
      cum.inputTokens === observed.inputTokens &&
      cum.outputTokens === observed.outputTokens &&
      cum.cacheReadInputTokens === observed.cacheReadTokens &&
      cum.cacheCreationInputTokens === observed.cacheCreateTokens;
    const base = unbaselined
      ? cumulativeStartsAtZero
        ? {
            costUSD: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          }
        : cum
      : last;

    const entry: ModelUsageDeltaEntry = {
      model,
      costUsdDelta: unbaselined
        ? cumulativeStartsAtZero || observedMatchesCumulative
          ? cum.costUSD
          : 0
        : Math.max(0, cum.costUSD - base.costUSD),
      inputTokensDelta:
        observed && unbaselined && !cumulativeStartsAtZero
          ? observed.inputTokens
          : Math.max(0, cum.inputTokens - base.inputTokens),
      outputTokensDelta:
        observed && unbaselined && !cumulativeStartsAtZero
          ? observed.outputTokens
          : Math.max(0, cum.outputTokens - base.outputTokens),
      cacheReadTokensDelta:
        observed && unbaselined && !cumulativeStartsAtZero
          ? observed.cacheReadTokens
          : Math.max(0, cum.cacheReadInputTokens - base.cacheReadInputTokens),
      cacheCreateTokensDelta:
        observed && unbaselined && !cumulativeStartsAtZero
          ? observed.cacheCreateTokens
          : Math.max(0, cum.cacheCreationInputTokens - base.cacheCreationInputTokens),
    };
    next.set(model, cum);
    if (
      entry.costUsdDelta > 0 ||
      entry.inputTokensDelta > 0 ||
      entry.outputTokensDelta > 0 ||
      entry.cacheReadTokensDelta > 0 ||
      entry.cacheCreateTokensDelta > 0
    ) {
      deltas.push(entry);
    }
  }

  if (prev) {
    for (const [model, snap] of prev) {
      if (!next.has(model)) next.set(model, snap);
    }
  }

  return { next, deltas };
}

export function detectOutputLag(
  deltas: readonly ModelUsageDeltaEntry[],
  requestId?: string,
): boolean {
  if (!requestId?.startsWith('msg_vrtx_')) return false;
  const OUTPUT_FLOOR = 64;
  const INPUT_SIGNIFICANT = 10_000;
  return deltas.some((delta) => {
    const inputSide =
      delta.inputTokensDelta + delta.cacheReadTokensDelta + delta.cacheCreateTokensDelta;
    return inputSide >= INPUT_SIGNIFICANT && delta.outputTokensDelta < OUTPUT_FLOOR;
  });
}

export class ClaudeOutputLagTimingGuard {
  private readonly suppressCurrentTurnBySession = new Set<string>();
  private readonly detectedInCurrentTurnBySession = new Set<string>();

  evaluate(
    sessionId: string,
    deltas: readonly ModelUsageDeltaEntry[],
    isProductTurnFinal: boolean,
    requestId?: string,
    allowDetection = true,
  ): { detected: boolean; suppressTiming: boolean } {
    const detected = allowDetection && detectOutputLag(deltas, requestId);
    if (detected) this.detectedInCurrentTurnBySession.add(sessionId);
    const suppressTiming =
      this.suppressCurrentTurnBySession.has(sessionId) ||
      this.detectedInCurrentTurnBySession.has(sessionId);
    if (isProductTurnFinal) {
      if (this.detectedInCurrentTurnBySession.has(sessionId)) {
        this.suppressCurrentTurnBySession.add(sessionId);
      } else {
        this.suppressCurrentTurnBySession.delete(sessionId);
      }
      this.detectedInCurrentTurnBySession.delete(sessionId);
    }
    return {
      detected,
      suppressTiming,
    };
  }

  clear(sessionId: string): void {
    this.suppressCurrentTurnBySession.delete(sessionId);
    this.detectedInCurrentTurnBySession.delete(sessionId);
  }
}
