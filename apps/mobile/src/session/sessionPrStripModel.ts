import {
  prStatusKey,
  prStatusQuery,
  remotePrStatuses,
  type PrChecksSummary,
  type PrStatusResult,
  type SessionPrRef,
} from '@cindy/maker-shared';
import { expireHomeSessionPr, homeSessionPrCacheKey, latestPrRef, type HomeSessionPrInfo } from './homeSessionPrStore';

export const MAX_PR_STRIP_CARDS = 10;

export type PrStripStatus = Extract<PrStatusResult, { ok: true }>;
export type PrChecksSegmentKind = 'passed' | 'skipped' | 'failed' | 'pending';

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

function isSettled(row: HomeSessionPrInfo): boolean {
  const status = okStatus(row.status);
  return status?.status === 'merged' || status?.status === 'closed';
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
