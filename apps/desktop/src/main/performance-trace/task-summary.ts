import type { LocalTraceData, LocalSpan } from './otel';

const number = (span: LocalSpan, key: string) => span.attributes.find(a => a.key === key)?.value.doubleValue;
export interface TaskTraceSummary {
  traceId: string;
  attribution: 'owning-turn-once-no-link-allocation';
  turns: number;
  cancelledTurns: number;
  inputTokens?: number;
  outputTokens?: number;
  usageComplete: boolean;
  unsettledTurns: number;
  billing: Array<{ currency: 'USD' | 'CNY'; estimate: boolean; amount: number; approximate: boolean }>;
  partial: boolean;
  /** Sum over completed turn windows. Concurrent turns can overlap in wall time. */
  timing: {
    turnWallMsSum: number;
    observedHostPathMsSum: number;
    unclassifiedMsSum: number;
    classification: 'partial';
  };
}
/** These spans have direct host-side start/end boundaries. They may include waiting
 * for local IO or a sidecar, so their union is not a CPU or "Cindy overhead" figure. */
function isHostPath(span: LocalSpan): boolean {
  return span.name.startsWith('task.prepare.')
    || span.name === 'task.session.dispatch'
    || span.name.startsWith('agent.tool_event.')
    || span.name.startsWith('agent.tool_persistence.')
    || span.name.startsWith('db.rpc.');
}
function hostIntervalsByTurn(spans: LocalSpan[], byId: Map<string, LocalSpan>) {
  const result = new Map<string, Array<[bigint, bigint]>>();
  for (const span of spans) {
    if (!isHostPath(span)) continue;
    let parentId = span.parentSpanId;
    const visited = new Set([span.spanId]);
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      if (parent.name === 'task.turn') {
        const intervals = result.get(parent.spanId) ?? [];
        intervals.push([BigInt(span.startTimeUnixNano), BigInt(span.endTimeUnixNano)]);
        result.set(parent.spanId, intervals);
        break;
      }
      parentId = parent.parentSpanId;
    }
  }
  return result;
}
function durationWithinTurn(turn: LocalSpan, ownedIntervals: Array<[bigint, bigint]>) {
  const start = BigInt(turn.startTimeUnixNano), end = BigInt(turn.endTimeUnixNano);
  if (end < start) return { wall: 0, observed: 0 };
  const intervals: Array<[bigint, bigint]> = [];
  for (const [left, right] of ownedIntervals) {
    if (right > left && left < end && right > start)
      intervals.push([left > start ? left : start, right < end ? right : end]);
  }
  intervals.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  let observed = 0n, edge = start;
  for (const [left, right] of intervals) {
    if (right > edge) { observed += right - (left > edge ? left : edge); edge = right; }
  }
  return { wall: Number(end - start) / 1e6, observed: Number(observed) / 1e6 };
}
/** Recording-local view only: turn deltas, never receipts + turns or native-child inclusive totals.
 * A settlement revision replaces the previous currency/amount. Missing prices remain missing. */
export function summarizeTaskTrace(data: LocalTraceData): TaskTraceSummary[] {
  const all = data.resourceSpans.flatMap(r => r.scopeSpans.flatMap(s => s.spans));
  const groups = new Map<string, LocalSpan[]>();
  for (const span of all) {
    const group = groups.get(span.traceId) ?? []; group.push(span); groups.set(span.traceId, group);
  }
  const summaries: TaskTraceSummary[] = [];
  for (const [traceId, spans] of groups) {
    const turns = spans.filter(s => s.name === 'task.turn');
    if (!turns.length) continue;
    const byId = new Map(spans.map(s => [s.spanId, s]));
    const ownedIntervals = hostIntervalsByTurn(spans, byId);
    const durations = turns.map(turn => durationWithinTurn(turn, ownedIntervals.get(turn.spanId) ?? []));
    const turnWallMsSum = durations.reduce((sum, value) => sum + value.wall, 0);
    const observedHostPathMsSum = durations.reduce((sum, value) => sum + value.observed, 0);
    const turnIds = new Set(turns.map(s => s.spanId));
    const settlements = new Map<number, LocalSpan>();
    for (const span of spans) {
      if (!/^task\.billing\.snapshot\.(USD|CNY)$/.test(span.name) || !span.parentSpanId || !turnIds.has(span.parentSpanId)) continue;
      const id = number(span, 'billing.settlement'), revision = number(span, 'billing.revision');
      if (id === undefined || revision === undefined) continue;
      const prior = settlements.get(id);
      if (!prior || revision > (number(prior, 'billing.revision') ?? -1)) settlements.set(id, span);
    }
    const billing: TaskTraceSummary['billing'] = [];
    const settledTurns = new Set<string>();
    for (const span of settlements.values()) {
      const amount = number(span, 'billing.amount');
      if (amount === undefined || !Number.isFinite(amount) || amount < 0) continue;
      const currency = span.name.endsWith('.USD') ? 'USD' : 'CNY';
      const estimate = number(span, 'billing.estimate') === 1;
      let total = billing.find(b => b.currency === currency && b.estimate === estimate);
      if (!total) { total = { currency, estimate, amount: 0, approximate: false }; billing.push(total); }
      total.amount += amount; total.approximate ||= number(span, 'billing.approximate') === 1;
      settledTurns.add(span.parentSpanId!);
    }
    const sum = (key: string) => {
      const values = turns.map(s => number(s, key));
      return values.some(v => v === undefined) ? undefined : values.reduce<number>((a, b) => a + b!, 0);
    };
    summaries.push({ traceId, attribution: 'owning-turn-once-no-link-allocation', turns: turns.length,
      cancelledTurns: turns.filter(s => number(s, 'task.cancelled') === 1).length,
      inputTokens: sum('gen_ai.usage.input_tokens'), outputTokens: sum('gen_ai.usage.output_tokens'),
      usageComplete: turns.every(s => number(s, 'gen_ai.usage.segments_complete') === 1),
      unsettledTurns: turns.length - settledTurns.size, billing,
      partial: data.droppedSpans > 0 || data.incompleteSpans > 0
        || spans.some(s => number(s, 'task.unfinished') === 1),
      timing: { turnWallMsSum, observedHostPathMsSum,
        unclassifiedMsSum: Math.max(0, turnWallMsSum - observedHostPathMsSum), classification: 'partial' },
    });
  }
  return summaries;
}
