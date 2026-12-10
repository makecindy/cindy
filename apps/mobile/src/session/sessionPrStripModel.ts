import {
  prNumberLabel,
  prStatusKey,
  prStatusQuery,
  remotePrStatuses,
  type PrChecksSummary,
  type PrStatusResult,
  type SessionPrRef,
} from '@cindy/maker-shared';
import { expireHomeSessionPr, homeSessionPrCacheKey, latestPrRef, type HomeSessionPrInfo } from './homeSessionPrStore';

export const MAX_PR_STRIP_CARDS = 10;
export const MAX_PR_CAPSULE_BEADS = 3;

export type PrStripStatus = Extract<PrStatusResult, { ok: true }>;
export type PrChecksSegmentKind = 'passed' | 'skipped' | 'failed' | 'pending';
export type PrCapsuleKind =
  | 'failed'
  | 'conflict'
  | 'pending'
  | 'passed'
  | 'open'
  | 'draft'
  | 'unavailable'
  | 'merged'
  | 'closed';
export type PrCapsulePeekKind = 'failed' | 'conflict' | 'merged' | 'passed';

export type PrCapsuleHeadline =
  | { mode: 'single-pending'; number: string; completed: number; total: number }
  | { mode: 'single'; number: string; kind: PrCapsuleKind }
  | { mode: 'all'; kind: PrCapsuleKind }
  | { mode: 'count'; count: number; kind: PrCapsuleKind };

export type PrCapsuleSummary = {
  beads: HomeSessionPrInfo[];
  overflowCount: number;
  headline: PrCapsuleHeadline;
  quiet: boolean;
  total: number;
};

export type PrCapsuleRingArc = {
  kind: PrChecksSegmentKind;
  dashLength: number;
  dashOffset: number;
};

export type PrCapsuleRingModel =
  | { mode: 'merged' }
  | { mode: 'closed' }
  | { mode: 'dashed' }
  | { mode: 'segments'; circumference: number; arcs: PrCapsuleRingArc[] };

export type PrCapsulePeek = {
  key: string;
  number: string;
  kind: PrCapsulePeekKind;
};

const CAPSULE_URGENCY_ORDER: readonly PrCapsuleKind[] = [
  'failed',
  'conflict',
  'pending',
  'passed',
  'open',
  'draft',
  'unavailable',
  'merged',
  'closed',
];

const PEEK_URGENCY_ORDER: readonly PrCapsulePeekKind[] = [
  'failed',
  'conflict',
  'merged',
  'passed',
];

const RING_MIN_FRACTION = 0.1;
const RING_MULTI_ARC_GAP = 1.7;
const RING_MIN_ARC_LENGTH = 0.6;

type Invoke = <T>(deviceId: string, channel: string, args: unknown[]) => Promise<T>;

const editListeners = new Map<string, () => void>();

export function sessionPrStripCacheKey(scope: string, deviceId: string, sessionId: string): string {
  return homeSessionPrCacheKey(scope, deviceId, sessionId) + ':strip';
}

export function subscribeSessionPrStripEdits(key: string, listener: () => void): () => void {
  editListeners.set(key, listener);
  return () => {
    if (editListeners.get(key) === listener) editListeners.delete(key);
  };
}

export function notifySessionPrStripEdit(scope: string, deviceId: string, sessionId: string): void {
  const key = sessionPrStripCacheKey(scope, deviceId, sessionId);
  const listener = editListeners.get(key);
  if (listener) listener();
  else expireHomeSessionPr(key);
}

function selectPrStripRefs(value: unknown): SessionPrRef[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const refs: SessionPrRef[] = [];
  for (const item of value) {
    const ref = latestPrRef([item]);
    if (!ref || (ref.removedAt ?? null) !== null) continue;
    const key = prStatusKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(ref);
  }
  return refs;
}

export function orderPrStripCards(rows: HomeSessionPrInfo[]): HomeSessionPrInfo[] {
  return [...rows].sort((a, b) => {
    const explicit = Number(!!b.ref.pinned) - Number(!!a.ref.pinned)
      || (b.ref.priority ?? 0) - (a.ref.priority ?? 0);
    if (explicit) return explicit;
    return Number(isSettled(a)) - Number(isSettled(b))
      || (b.ref.lastSeenAt ?? 0) - (a.ref.lastSeenAt ?? 0);
  });
}

function isSettledStatus(status: PrStripStatus | null | undefined): boolean {
  return status?.status === 'merged' || status?.status === 'closed';
}

function isSettled(row: HomeSessionPrInfo): boolean {
  return isSettledStatus(okStatus(row.status));
}

function normalizedChecks(checks: PrChecksSummary | null | undefined): {
  passed: number;
  skipped: number;
  failed: number;
  pending: number;
  total: number;
} | null {
  if (!checks || !Number.isFinite(checks.total) || !(checks.total > 0)) return null;
  const passed = Number.isFinite(checks.passed) && checks.passed > 0 ? checks.passed : 0;
  const skipped = Number.isFinite(checks.skipped) && checks.skipped > 0 ? checks.skipped : 0;
  const failed = Number.isFinite(checks.failed) && checks.failed > 0 ? checks.failed : 0;
  const pending = Number.isFinite(checks.pending) && checks.pending > 0 ? checks.pending : 0;
  const sum = passed + skipped + failed + pending;
  if (!(sum > 0)) return null;
  return { passed, skipped, failed, pending, total: sum };
}

export function prCapsuleKind(row: HomeSessionPrInfo): PrCapsuleKind {
  const status = okStatus(row.status);
  if (!status) return 'unavailable';
  if (status.status === 'merged') return 'merged';
  if (status.status === 'closed') return 'closed';
  const checks = normalizedChecks(status.checks);
  if (checks && checks.failed > 0) return 'failed';
  if (status.conflicts === true) return 'conflict';
  if (checks && checks.pending > 0) return 'pending';
  if (status.status === 'draft') return 'draft';
  if (checks && checks.passed > 0) return 'passed';
  return 'open';
}

export function orderPrCapsuleUrgency(rows: HomeSessionPrInfo[]): HomeSessionPrInfo[] {
  return [...rows].sort(
    (a, b) => CAPSULE_URGENCY_ORDER.indexOf(prCapsuleKind(a)) - CAPSULE_URGENCY_ORDER.indexOf(prCapsuleKind(b)),
  );
}

export function prCapsuleSummary(rows: HomeSessionPrInfo[]): PrCapsuleSummary | null {
  const visible = rows.slice(0, MAX_PR_STRIP_CARDS);
  if (visible.length === 0) return null;
  const sorted = orderPrCapsuleUrgency(visible);
  const top = sorted[0]!;
  const topKind = prCapsuleKind(top);
  const topNumber = prNumberLabel(top.ref);
  let headline: PrCapsuleHeadline;
  if (visible.length === 1) {
    const checks = normalizedChecks(okStatus(top.status)?.checks);
    if (topKind === 'pending' && checks) {
      headline = {
        mode: 'single-pending',
        number: topNumber,
        completed: checks.passed + checks.skipped,
        total: checks.total,
      };
    } else {
      headline = { mode: 'single', number: topNumber, kind: topKind };
    }
  } else {
    const sameCount = sorted.filter((row) => prCapsuleKind(row) === topKind).length;
    if (sameCount === visible.length) {
      headline = { mode: 'all', kind: topKind };
    } else if (sameCount === 1) {
      headline = { mode: 'single', number: topNumber, kind: topKind };
    } else {
      headline = { mode: 'count', count: sameCount, kind: topKind };
    }
  }
  return {
    beads: sorted.slice(0, MAX_PR_CAPSULE_BEADS),
    overflowCount: Math.max(0, visible.length - MAX_PR_CAPSULE_BEADS),
    headline,
    quiet: visible.every(isSettled),
    total: visible.length,
  };
}

export function prCapsuleRingModel(row: HomeSessionPrInfo, ringRadius: number): PrCapsuleRingModel {
  const status = okStatus(row.status);
  if (status?.status === 'merged') return { mode: 'merged' };
  if (status?.status === 'closed') return { mode: 'closed' };
  if (!Number.isFinite(ringRadius) || !(ringRadius > 0)) return { mode: 'dashed' };
  const segments = prChecksSegments(status?.checks);
  if (segments.length === 0) return { mode: 'dashed' };
  const circumference = 2 * Math.PI * ringRadius;
  const total = segments.reduce((sum, segment) => sum + segment.count, 0);
  const clamped = segments.map((segment) => Math.max(segment.count / total, RING_MIN_FRACTION));
  const norm = clamped.reduce((sum, value) => sum + value, 0);
  const gap = segments.length > 1 ? Math.min(RING_MULTI_ARC_GAP, circumference / (segments.length * 3)) : 0;
  const minArc = Math.min(RING_MIN_ARC_LENGTH, circumference / segments.length);
  let offset = 0;
  const arcs: PrCapsuleRingArc[] = segments.map((segment, index) => {
    const span = (clamped[index]! / norm) * circumference;
    const dashLength = Math.max(span - gap, minArc);
    const dashOffset = -(offset + gap / 2);
    offset += span;
    return { kind: segment.kind, dashLength, dashOffset };
  });
  return { mode: 'segments', circumference, arcs };
}

function isAllChecksPassed(status: PrStripStatus): boolean {
  const checks = normalizedChecks(status.checks);
  return !!checks && checks.failed === 0 && checks.pending === 0 && checks.passed > 0;
}

function hasUnsettledChecks(status: PrStripStatus): boolean {
  if (isSettledStatus(status)) return false;
  const checks = normalizedChecks(status.checks);
  return !!checks && (checks.pending > 0 || checks.failed > 0);
}

export function detectPrCapsulePeek(
  previousRows: HomeSessionPrInfo[],
  nextRows: HomeSessionPrInfo[],
): PrCapsulePeek | null {
  if (previousRows.length === 0 || nextRows.length === 0) return null;
  const prevByKey = new Map<string, PrStripStatus>();
  for (const row of previousRows) {
    const status = okStatus(row.status);
    if (status) prevByKey.set(prStatusKey(row.ref), status);
  }
  if (prevByKey.size === 0) return null;
  let best: PrCapsulePeek | null = null;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const row of nextRows.slice(0, MAX_PR_STRIP_CARDS)) {
    const key = prStatusKey(row.ref);
    const prev = prevByKey.get(key);
    const next = okStatus(row.status);
    if (!prev || !next) continue;
    const prevChecks = normalizedChecks(prev.checks);
    const nextChecks = normalizedChecks(next.checks);
    let kind: PrCapsulePeekKind | null = null;
    const nextSettled = isSettledStatus(next);
    if (!nextSettled && (nextChecks?.failed ?? 0) > 0 && (prevChecks?.failed ?? 0) === 0) {
      kind = 'failed';
    } else if (!nextSettled && next.conflicts === true && prev.conflicts !== true) {
      kind = 'conflict';
    } else if (next.status === 'merged' && prev.status !== 'merged') {
      kind = 'merged';
    } else if (!nextSettled && isAllChecksPassed(next) && hasUnsettledChecks(prev)) {
      kind = 'passed';
    }
    if (!kind) continue;
    const rank = PEEK_URGENCY_ORDER.indexOf(kind);
    if (rank < bestRank) {
      bestRank = rank;
      best = { key, number: prNumberLabel(row.ref), kind };
    }
  }
  return best;
}

export function okStatus(status: PrStatusResult | null | undefined): PrStripStatus | null {
  return status?.ok ? status : null;
}

export function prStripRows(value: HomeSessionPrInfo | null): HomeSessionPrInfo[] {
  if (!value) return [];
  return [{ ref: value.ref, status: value.status }, ...(value.additional ?? [])];
}

export function prChecksSegments(
  checks: PrChecksSummary | null | undefined,
): Array<{ kind: PrChecksSegmentKind; count: number }> {
  if (!checks || !(checks.total > 0)) return [];
  const segments: Array<{ kind: PrChecksSegmentKind; count: number }> = [
    { kind: 'passed', count: checks.passed },
    { kind: 'skipped', count: checks.skipped },
    { kind: 'failed', count: checks.failed },
    { kind: 'pending', count: checks.pending },
  ];
  return segments.filter((segment) => Number.isFinite(segment.count) && segment.count > 0);
}

export function loadSessionPrStrip(
  invoke: Invoke,
  deviceId: string,
  sessionId: string,
  previous: HomeSessionPrInfo | null,
  reuseStatuses = false,
): Promise<HomeSessionPrInfo | null> & { cancel: () => void } {
  const controller = new AbortController();
  return Object.assign(
    loadSessionPrStripData(invoke, deviceId, sessionId, previous, reuseStatuses, controller.signal),
    { cancel: () => controller.abort() },
  );
}

async function loadSessionPrStripData(
  invoke: Invoke,
  deviceId: string,
  sessionId: string,
  previous: HomeSessionPrInfo | null,
  reuseStatuses: boolean,
  signal: AbortSignal,
): Promise<HomeSessionPrInfo | null> {
  const refs = selectPrStripRefs(await invoke<unknown>(deviceId, 'git-context:pr-refs:list', [sessionId]));
  if (signal.aborted) return previous;
  if (refs.length === 0) return null;
  const known = new Map(prStripRows(previous).map((row) => [prStatusKey(row.ref), row.status] as const));
  const candidates = orderPrStripCards(refs.map((ref) => ({ ref, status: known.get(prStatusKey(ref)) ?? null })));
  const query = candidates
    .filter(({ status }) => okStatus(status)?.status !== 'merged')
    .slice(0, MAX_PR_STRIP_CARDS)
    .filter(({ status }) => !(reuseStatuses && okStatus(status)))
    .map(({ ref }) => ref);
  const queried = new Set(query.map(prStatusKey));
  let fresh: PrStatusResult[] = [];
  if (query.length > 0) {
    try {
      fresh = await remotePrStatuses(query.map(prStatusQuery), sessionId, async (channel, args) => {
        if (signal.aborted) throw new Error('PR strip read superseded');
        return invoke(deviceId, channel, args);
      });
    } catch {
      fresh = [];
    }
  }
  if (signal.aborted) return previous;
  const rows = candidates
    .filter(({ ref }) => known.has(prStatusKey(ref)) || queried.has(prStatusKey(ref)))
    .map(({ ref, status }) => {
      const key = prStatusKey(ref);
      const next = fresh.find((result) => result && prStatusKey(result) === key) ?? null;
      return { ref, status: next?.ok ? next : status ?? next };
    });
  const [first, ...additional] = orderPrStripCards(rows);
  return first ? { ...first, additional } : null;
}
