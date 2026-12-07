import { HISTORY_GAP_SPLIT_MS } from '@cindy/maker-shared/history-gap';

import { MESSAGE_FETCH_PAGE_SIZE } from '@/session/messagePaging';
import type { RemoteMessage } from '@/session/types';

export const HISTORY_BACKFILL_MAX_ROWS = 400;

export const HISTORY_BACKFILL_MAX_GAPS_PER_VISIT = 3;

export const HISTORY_GAP_MAX_CONSIDERED_PER_VISIT = 6;

export const HISTORY_BACKFILL_MAX_REQUESTS = Math.ceil(HISTORY_BACKFILL_MAX_ROWS / MESSAGE_FETCH_PAGE_SIZE) + 7;

export const HISTORY_GAP_PROBE_LIMIT = 1;

export const HISTORY_GAP_PROBE_MAX_STEPS = 8;

export interface HistoryWindowGap {
  newerId: string;
  olderId: string;
  newerMs: number;
  olderMs: number;
  gapMs: number;
}

export type HistoryBackfillOutcome =
  | 'covered'
  | 'contiguous'
  | 'exhausted'
  | 'budget'
  | 'cancelled'
  | 'failed';

export interface HistoryBackfillDeps {
  listPage(before: string, limit: number): Promise<readonly RemoteMessage[]>;
  merge(rows: readonly RemoteMessage[]): void;
  isCancelled(): boolean;
}

export function findHistoryWindowGap(
  messages: readonly RemoteMessage[],
  consideredGapKeys: ReadonlySet<string> = new Set(),
): HistoryWindowGap | null {
  const rows = messages
    .filter((message) => !!message.id && !message.id.startsWith('mobile-system-'))
    .map((message) => ({ id: message.id, ms: Date.parse(message.createdAt) }))
    .filter((row) => Number.isFinite(row.ms))
    .sort((a, b) => (a.ms === b.ms ? a.id.localeCompare(b.id) : a.ms - b.ms));
  for (let index = rows.length - 1; index > 0; index--) {
    const newer = rows[index];
    const older = rows[index - 1];
    const gapMs = newer.ms - older.ms;
    if (gapMs <= HISTORY_GAP_SPLIT_MS) continue;
    const gap: HistoryWindowGap = {
      newerId: newer.id,
      olderId: older.id,
      newerMs: newer.ms,
      olderMs: older.ms,
      gapMs,
    };
    if (consideredGapKeys.has(historyWindowGapKey(gap))) continue;
    return gap;
  }
  return null;
}

export async function backfillHistoryWindowGap(
  gap: HistoryWindowGap,
  deps: HistoryBackfillDeps,
): Promise<HistoryBackfillOutcome> {
  if (deps.isCancelled()) return 'cancelled';
  try {
    let probeCursor = gap.newerId;
    let probeRows = 0;
    let probeRequests = 0;
    for (let step = 0; step < HISTORY_GAP_PROBE_MAX_STEPS; step++) {
      const probe = await deps.listPage(probeCursor, HISTORY_GAP_PROBE_LIMIT);
      if (deps.isCancelled()) return 'cancelled';
      probeRequests += 1;
      if (probe.length === 0) return 'exhausted';
      const probedId = nextPageCursor(probe);
      const probedMs = probedRowMs(probe);
      if (!probedId || probedMs === null) {
        deps.merge(probe);
        probeRows += probe.length;
        probeCursor = probedId ?? probeCursor;
        break;
      }
      if (probedMs <= gap.olderMs) {
        return 'contiguous';
      }
      deps.merge(probe);
      probeRows += probe.length;
      probeCursor = probedId;
      if (probedMs !== gap.newerMs) break;
    }

    let before = probeCursor;
    let rows = probeRows;
    let requests = probeRequests;
    while (rows < HISTORY_BACKFILL_MAX_ROWS && requests < HISTORY_BACKFILL_MAX_REQUESTS) {
      const page = await deps.listPage(before, MESSAGE_FETCH_PAGE_SIZE);
      if (deps.isCancelled()) return 'cancelled';
      requests += 1;
      if (page.length === 0) return 'exhausted';
      deps.merge(page);
      rows += page.length;
      if (page.some((row) => rowMsAtOrBefore(row, gap.olderMs))) return 'covered';
      const nextBefore = nextPageCursor(page);
      if (!nextBefore || nextBefore === before) return 'exhausted';
      before = nextBefore;
    }
    return 'budget';
  } catch {
    return 'failed';
  }
}

function nextPageCursor(page: readonly RemoteMessage[]): string | null {
  return pageTailRow(page)?.id ?? null;
}

function probedRowMs(page: readonly RemoteMessage[]): number | null {
  const row = pageTailRow(page);
  if (!row) return null;
  const ms = Date.parse(row.createdAt);
  return Number.isFinite(ms) ? ms : null;
}

function rowMsAtOrBefore(row: RemoteMessage, ms: number): boolean {
  const rowMs = Date.parse(row.createdAt);
  return Number.isFinite(rowMs) && rowMs <= ms;
}

function pageTailRow(page: readonly RemoteMessage[]): RemoteMessage | null {
  for (let index = page.length - 1; index >= 0; index--) {
    const message = page[index];
    if (!message.id || message.id.startsWith('mobile-system-')) continue;
    return message;
  }
  return null;
}

export function historyWindowGapKey(gap: HistoryWindowGap): string {
  return `${gap.olderMs}→${gap.newerMs}`;
}
