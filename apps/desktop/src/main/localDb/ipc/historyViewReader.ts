import { createHash, randomUUID } from 'node:crypto';
import { throwIpcError } from '../../utils/ipcValidate';
import { measureTraceOperation } from '../../performance-trace/measure';
import { isDeliveryProseText, isSteerUserRow, isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import {
  HISTORY_VIEW_LIMIT_MESSAGES, HISTORY_VIEW_PAGE_BYTES, HISTORY_VIEW_PAGE_ITEMS, HISTORY_DETAIL_PAGE_BYTES,
  HISTORY_WORK_LINE_LIMIT, completesHistoryTurn, projectHistoryView, projectHistoryWorkLines, historySubagentScopes, mapHistoryViewMessages, historyViewLeaves, historyWorkSummaries,
  type HistoryMessageSource, type HistoryWorkLine, type HistoryViewItem, type HistoryViewPage, type HistoryDetailPage, type HistoryWorkReference,
} from '@cindy/maker-shared/message-window';

export const MAX_HISTORY_SCAN_ROWS = 2000;
export const HISTORY_OUTLINE_QUERY_CHUNK = 200;
export const HISTORY_OUTLINE_BATCH_SIZE = 1000;
const MAX_HISTORY_OUTLINE_SCAN_ROWS = 12000;
const MAX_HISTORY_SCAN_BYTES = 8 * 1024 * 1024;
const TURN_SPLIT_ITEM_BYTES = HISTORY_VIEW_PAGE_BYTES / 2;
const TURN_SPLIT_MARK_INTERVAL = 512;
const LATEST_PAGE_FOLD_BYTES = 128 * 1024;
const HYDRATE_BATCH_IDS = 64;
const WORK_LINE_SOURCE_BATCH = 24;
const MAX_WORK_LINE_SOURCE_ROWS = 384;

interface ReadOptions { limit: number; before?: string; after?: string }

export interface HistoryPageShape {
  keys: string[];
  fingerprints: string[];
  running: Map<string, string>;
  revisionSuffix?: string;
}

export interface HistoryPageOptions {
  retryPending?: boolean;
  workLines?: boolean;
  onShape?: (shape: HistoryPageShape) => void;
  onLiveRows?: (ids: readonly string[]) => void;
}

function isRunningLeafWork<T extends HistoryMessageSource>(item: HistoryViewItem<T>): item is Extract<HistoryViewItem<T>, { type: 'work' }> {
  return item.type === 'work' && !item.children && item.summary.isStreaming;
}

function latestPendingToolUse<T extends HistoryMessageSource>(
  rows: readonly T[], start: number, to: number, end: number,
): T | undefined {
  const settled = new Set<string>();
  for (let index = start; index <= end; index += 1) {
    if (rows[index].role === 'tool_result' && rows[index].toolUseId) settled.add(rows[index].toolUseId!);
  }
  for (let index = to - 1; index >= start; index -= 1) {
    const row = rows[index];
    if (row.role !== 'tool_use' || (row.agentMeta as { parentUuid?: unknown } | null | undefined)?.parentUuid) continue;
    const id = row.toolUseId ?? parseMessageToolUse(row).toolUseId;
    if (id && !settled.has(id)) return row;
  }
  return undefined;
}

function fingerprint(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('base64');
}

function stampContentRevisions<T extends HistoryMessageSource>(
  items: readonly HistoryViewItem<T>[], rows: readonly T[], scope: string,
): void {
  const indexes = new Map(rows.map((row, index) => [row.id, index]));
  const settled = historyViewLeaves(items).filter((item) => !isRunningLeafWork(item));
  for (const summary of historyWorkSummaries(settled)) {
    const start = indexes.get(summary.firstMessageId);
    const end = indexes.get(summary.lastMessageId);
    if (summary.liveMessageIds?.length || start === undefined || end === undefined) continue;
    const uncounted = !summary.parentToolUseId && end - start + 1 !== summary.messageCount
      ? rows.slice(start, end + 1) : [];
    summary.contentRevision = fingerprint([scope, summary.revision, uncounted]);
  }
}

function hasVolatileItem<T extends HistoryMessageSource>(
  items: readonly HistoryViewItem<T>[],
  isVolatile: ((id: string) => boolean) | undefined,
  liveIds: ReadonlySet<string>,
): boolean {
  const volatileId = (id: string) => liveIds.has(id) || isVolatile?.(id) === true;
  return items.some((item) => item.type === 'messages'
    ? item.deferred?.isStreaming === true
      || item.messages.some((message) => volatileId(message.id))
      || item.deferred?.liveMessageIds?.some((id) => volatileId(id)) === true
    : item.summary.isStreaming
      || item.summary.hasRunningTools === true
      || item.summary.liveMessageIds?.some((id) => volatileId(id)) === true
      || item.summary.preview?.liveMessageIds?.some((id) => volatileId(id)) === true
      || (item.children ? hasVolatileItem(item.children, isVolatile, liveIds) : false));
}
export interface HistoryViewReaderDependencies<T extends HistoryMessageSource> {
  list(sessionId: string, opts: ReadOptions, skipImport: boolean): Promise<T[]>;
  outline?(sessionId: string, opts: ReadOptions, skipImport: boolean): Promise<T[]>;
  hydrate?(sessionId: string, ids: string[]): Promise<T[]>;
  revision?(sessionId: string): Promise<string>;
  hiddenEditRevision?(revision: string): string | undefined;
  validate?(sessionId: string, ids: string[]): Promise<void>;
  anchor(sessionId: string, id: string, outline?: boolean): Promise<T>;
  running(sessionId: string): boolean;
  live?(sessionId: string): T[];
  shareScope?(): string;
  isVolatileItemId?(id: string): boolean;
}

function compareRows(a: HistoryMessageSource, b: HistoryMessageSource): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.rowid ?? 0) - (b.rowid ?? 0);
}

function firstId<T extends HistoryMessageSource>(item: HistoryViewItem<T>): string {
  return item.type === 'work' ? item.summary.firstMessageId : item.messages[0].id;
}

function isHistoryPageBoundary(row: HistoryMessageSource): boolean {
  if (row.role === 'user') return !isSteerUserRow(row);
  if (row.role === 'system') return true;
  const meta = row.agentMeta as { parentUuid?: unknown; turnCompleted?: unknown } | null;
  return row.role === 'assistant' && !meta?.parentUuid && meta?.turnCompleted === true
    && typeof row.content === 'string' && isDeliveryProseText(row.content);
}

function historyPageSafeStarts(rows: readonly HistoryMessageSource[]): Set<string> {
  const scopes = historySubagentScopes(rows);
  const headers = new Map<string, number>();
  rows.forEach((row, index) => {
    if (row.role === 'tool_use') {
      const id = parseMessageToolUse(row).toolUseId;
      if (id) headers.set(id, index);
    }
  });
  const safe = new Set<string>();
  let requiredStart = rows.length;
  for (let index = rows.length - 1; index >= 0; index--) {
    const parent = scopes.get(rows[index].id);
    if (parent) requiredStart = Math.min(requiredStart, headers.get(parent) ?? index);
    if (requiredStart >= index) safe.add(rows[index].id);
  }
  return safe;
}

interface HistoryCallIndexes { subagent: number; tool: number; result: number }

function historyCallIndexes(rows: readonly HistoryMessageSource[]): HistoryCallIndexes[] {
  const parentOf = (row: HistoryMessageSource) => {
    const parent = (row.agentMeta as { parentUuid?: unknown } | null | undefined)?.parentUuid;
    return typeof parent === 'string' && parent ? parent : undefined;
  };
  const calls = new Map<string, { index: number; parent?: string }>();
  rows.forEach((row, index) => {
    const id = row.role === 'tool_use' ? parseMessageToolUse(row).toolUseId : undefined;
    if (id) calls.set(id, { index, parent: parentOf(row) });
  });
  return rows.map((row, index) => {
    const parent = parentOf(row);
    const subagent = parent ?? (row.toolUseId ? calls.get(row.toolUseId)?.parent : undefined);
    const related = [parent, row.role === 'tool_result' ? row.toolUseId : undefined];
    return {
      subagent: subagent ? Math.min(index, calls.get(subagent)?.index ?? (isSubagentParentToolUseId(subagent) ? -1 : index)) : index,
      tool: Math.min(index, ...related.map((id) => id ? calls.get(id)?.index ?? -1 : index)),
      result: row.role === 'tool_result' && row.toolUseId ? Math.min(index, calls.get(row.toolUseId)?.index ?? -1) : index,
    };
  });
}

function historyPageBoundary(rows: readonly HistoryMessageSource[], calls: readonly HistoryCallIndexes[], selfContained: boolean): number {
  let boundary = -1;
  let subagent = rows.length;
  let tool = rows.length;
  for (let index = rows.length - 1; index >= 0; index--) {
    subagent = Math.min(subagent, calls[index].subagent);
    tool = Math.min(tool, calls[index].tool);
    if (subagent >= index && isHistoryPageBoundary(rows[index])
      && ((!selfContained && rows[index].role !== 'assistant') || tool >= index)) boundary = index;
  }
  return boundary;
}

function isTurnCommentary(row: HistoryMessageSource | undefined): boolean {
  return row?.role === 'assistant' && !(row.agentMeta as { parentUuid?: unknown } | null | undefined)?.parentUuid
    && typeof row.content === 'string' && !!row.content.trim();
}

function isTurnSplitMark(id: string): boolean {
  return createHash('sha1').update(id).digest().readUInt16BE(0) % TURN_SPLIT_MARK_INTERVAL === 0;
}

type UnreachableCalls = 'keep' | 'omit-results' | 'omit-all';

function historyTurnStarts(calls: readonly HistoryCallIndexes[], unreachable: UnreachableCalls): number[] {
  const starts: number[] = [];
  let reach = calls.length;
  for (let index = calls.length - 1; index >= 0; index--) {
    const { subagent, result } = calls[index];
    const omitResult = unreachable !== 'keep' && result < 0;
    const omitSubagent = unreachable === 'omit-all' && subagent < 0;
    reach = Math.min(reach, omitSubagent ? index : subagent, omitResult ? index : result);
    if (reach >= index && !omitResult && !omitSubagent) starts.push(index);
  }
  return starts.reverse();
}

function historyTurnSplit(
  rows: readonly HistoryMessageSource[], calls: readonly HistoryCallIndexes[], from: number, stored: number,
  complete: boolean, shrink: boolean,
): number {
  const tiers: UnreachableCalls[] = complete ? ['keep'] : ['keep', 'omit-results', 'omit-all'];
  for (const unreachable of tiers) {
    const starts = historyTurnStarts(calls, unreachable).filter((index) => index >= from && index < stored);
    const early = starts.filter((index) => index - from <= (stored - from) / 2);
    if (starts.length === 0 || (early.length === 0 && unreachable !== tiers.at(-1))) continue;
    return early.find((index) => isTurnCommentary(rows[index - 1]))
      ?? early.find((index) => isTurnSplitMark(rows[index].id)) ?? starts[0];
  }
  if (complete) return -1;
  return shrink ? historyLeastSevered(rows, calls, from, stored)
    : rows.findIndex((row, index) => index >= from && index < stored && row.role !== 'tool_result');
}

function historyLeastSevered(
  rows: readonly HistoryMessageSource[], calls: readonly HistoryCallIndexes[], from: number, stored: number,
): number {
  const severed = new Array<number>(calls.length + 1).fill(0);
  calls.forEach(({ subagent, result }, index) => {
    for (const origin of [subagent, result]) {
      if (origin < 0 || origin >= index) continue;
      severed[origin + 1] += 1;
      severed[index + 1] -= 1;
    }
  });
  let best = -1;
  let fewest = Infinity;
  let count = 0;
  for (let index = 0; index < stored; index++) {
    count += severed[index];
    if (index < from || rows[index].role === 'tool_result') continue;
    const early = index - from <= (stored - from) / 2;
    if (count < fewest || (count === fewest && early && isTurnCommentary(rows[index - 1]) && !isTurnCommentary(rows[best - 1]))) {
      best = index;
      fewest = count;
    }
  }
  return best;
}

function historySubagentStart(calls: readonly HistoryCallIndexes[], boundary: number): number {
  for (let reach = boundary; ; boundary = reach) {
    for (let index = boundary; index < calls.length; index++) {
      if (calls[index].subagent >= 0) reach = Math.min(reach, calls[index].subagent);
    }
    if (reach === boundary) return boundary;
  }
}

function historySubagentEnd(calls: readonly HistoryCallIndexes[], start: number): number {
  for (let reach = start; ; start = reach) {
    for (let index = start + 1; index < calls.length; index++) {
      if (calls[index].subagent >= 0 && calls[index].subagent <= start) reach = index;
    }
    if (reach === start) return start + 1;
  }
}

function historyPageStart<T extends HistoryMessageSource>(
  items: readonly HistoryViewItem<T>[], safeStarts: ReadonlySet<string>, measureBytes: boolean,
  processFolds: ReadonlyMap<string, string>, latest: boolean,
): number {
  let start = items.length;
  let split = items.length;
  let bytes = 1024;
  let visibleRows = 0;
  const foldAt = (index: number) => index >= 0 && index < items.length ? processFolds.get(items[index].key) : undefined;
  for (let index = items.length - 1; index >= 0; index--) {
    const fold = foldAt(index);
    const continuesFold = fold !== undefined && fold === foldAt(index + 1);
    if (measureBytes) {
      bytes += Buffer.byteLength(JSON.stringify(items[index]), 'utf8') + 1;
      if (index < items.length - 1 && bytes > HISTORY_VIEW_PAGE_BYTES) break;
      if (latest && continuesFold && start < items.length && items.length - index > HISTORY_VIEW_PAGE_ITEMS
        && bytes > LATEST_PAGE_FOLD_BYTES) break;
    }
    if (!continuesFold) visibleRows += 1;
    if (visibleRows <= HISTORY_VIEW_PAGE_ITEMS) split = index;
    if (!safeStarts.has(firstId(items[index]))) continue;
    start = index;
    if (visibleRows >= HISTORY_VIEW_PAGE_ITEMS && (fold === undefined || fold !== foldAt(index - 1))) break;
  }
  return start === items.length ? split : start;
}

export function createHistoryViewReader<T extends HistoryMessageSource>(deps: HistoryViewReaderDependencies<T>) {
  let readRevision = 0;
  const readerEpoch = randomUUID();
  const detailRanges = new Map<string, { rows: T[]; bytes: number }>();
  let detailRevision: string | undefined;
  let detailCacheBytes = 0;
  const reader = {
    async page(
      sessionId: string, before?: string, lazyDetails = false, options: HistoryPageOptions = {}, knownRevision?: string,
    ): Promise<HistoryViewPage<T>> {
      const outlined = lazyDetails && !!deps.outline && !!deps.hydrate;
      const batchSize = outlined ? HISTORY_OUTLINE_BATCH_SIZE : 100;
      const rowBudget = outlined ? MAX_HISTORY_OUTLINE_SCAN_ROWS : MAX_HISTORY_SCAN_ROWS;
      const read = outlined ? deps.outline! : deps.list;
      const sourceRevision = outlined ? knownRevision ?? await deps.revision?.(sessionId) : undefined;
      const outlineRevision = outlined ? `${readerEpoch}:${sourceRevision ?? ++readRevision}` : undefined;
      const hiddenEdits = sourceRevision === undefined ? undefined : deps.hiddenEditRevision?.(sourceRevision);
      const beforeAnchor = before ? await deps.anchor(sessionId, before, outlined) : undefined;
      let cursor = beforeAnchor?.id.startsWith('history-live:') ? undefined : beforeAnchor?.id;
      const chunks: T[][] = [];
      let raw: T[] = [];
      let exhausted = false;
      let items: HistoryViewItem<T>[] = [];
      let live: T[] = [];
      let processFolds: ReadonlyMap<string, string> = new Map();
      const rowBytes: number[] = [];
      let scannedBytes = 0;
      const project = (live: T[], split = false, selfContained = false, turnStart?: number) => {
        const folds = new Map<string, string>();
        const rows = [...raw, ...live];
        const calls = historyCallIndexes(rows);
        let boundary = turnStart ?? (exhausted ? 0 : split ? raw.findIndex(isHistoryPageBoundary) : historyPageBoundary(rows, calls, selfContained));
        if (boundary < 0) return { items: [], folds, start: boundary };
        if (split) boundary = historySubagentStart(calls, boundary);
        const context = beforeAnchor?.role === 'assistant' && completesHistoryTurn(beforeAnchor)
          ? beforeAnchor : undefined;
        const projected = projectHistoryView(
          [...rows.slice(boundary), ...(context ? [context] : [])],
          !before && deps.running(sessionId), lazyDetails,
          new Set(rows.filter((_, index) => index >= boundary && calls[index].subagent < boundary).map((row) => row.id)),
          (keys) => { for (const key of keys) folds.set(key, keys[0]); },
        );
        return { items: context ? projected.filter((item) => firstId(item) !== context.id) : projected, folds, start: boundary };
      };
      const projectTurn = (complete: boolean, after = -1) => {
        const rows = [...raw, ...live];
        const calls = historyCallIndexes(rows);
        let projected: HistoryViewItem<T>[] = [];
        let folds = processFolds;
        let full = false;
        let start = after;
        const shrink = !complete && after >= 0;
        for (;;) {
          const oversized = shrink && start === after;
          const middle = start < 0 ? 0 : start + Math.ceil((raw.length - start) / 2);
          const from = oversized ? Math.max(middle, historySubagentEnd(calls, start)) : middle;
          let split = from < raw.length ? historyTurnSplit(rows, calls, from, raw.length, complete, shrink) : -1;
          if (split < 0 && oversized && from < raw.length) split = from;
          if (split < 0) break;
          const next = project(live, true, false, split);
          if (next.items.length === 0 || next.start <= start) break;
          projected = next.items;
          folds = next.folds;
          start = next.start;
          if (!projected.slice(-HISTORY_VIEW_PAGE_ITEMS).some((item) =>
            Buffer.byteLength(JSON.stringify(item), 'utf8') > TURN_SPLIT_ITEM_BYTES)) break;
          full = true;
        }
        return { items: projected, folds, start, full: full || projected.length > HISTORY_VIEW_PAGE_ITEMS };
      };
      const pageSafeStarts = () => {
        const rows = [...raw, ...live];
        return insideTurn && cut
          ? new Set(historyTurnStarts(historyCallIndexes(rows), 'omit-all').map((index) => rows[index].id))
          : historyPageSafeStarts(rows);
      };
      const unavailable = () => throwIpcError('UNSUPPORTED_CAPABILITY', HISTORY_VIEW_LIMIT_MESSAGES['scan-budget']);
      const liveRows = (stored: readonly T[]) => {
        const ids = new Set(stored.map((row) => row.clientId));
        const live: T[] = [];
        let bytes = 0;
        for (const row of !before ? (deps.live?.(sessionId) ?? []) : []) {
          if (ids.has(row.clientId)) continue;
          bytes += Buffer.byteLength(JSON.stringify(row), 'utf8');
          if (live.length >= MAX_HISTORY_SCAN_ROWS || bytes > MAX_HISTORY_SCAN_BYTES) unavailable();
          live.push(row);
        }
        return { rows: live, bytes };
      };
      let cut = false;
      let boundaryRows = 0;
      let commentaryRows = 0;
      let turnProbeRows = MAX_HISTORY_SCAN_ROWS;
      let insideTurn = false;
      let turnStart = -1;
      let settled = false;
      let stale = true;
      const projectAll = (selfContained = false) => {
        raw = chunks.slice().reverse().flat();
        const current = liveRows(raw);
        live = current.rows;
        if (scannedBytes + current.bytes > MAX_HISTORY_SCAN_BYTES) {
          while (scannedBytes + current.bytes > MAX_HISTORY_SCAN_BYTES) scannedBytes -= rowBytes.pop()!;
          raw = raw.slice(raw.length - rowBytes.length);
          exhausted = false;
          cut = true;
        }
        options.onLiveRows?.(live.map((row) => row.id));
        ({ items, folds: processFolds } = measureTraceOperation('local-db:messages:project', () => project(live, false, selfContained && !cut)));
        insideTurn = false;
        stale = false;
      };
      for (let scan = 0; !cut; scan++) {
        if (rowBytes.length >= rowBudget) { cut = true; break; }
        const firstChunk = outlined && scan === 0;
        const limit = firstChunk ? HISTORY_OUTLINE_QUERY_CHUNK : batchSize - (rowBytes.length % batchSize);
        const rows = await read(sessionId, { limit, ...(cursor ? { before: cursor } : {}) }, scan > 0);
        for (let index = 0; index < rows.length; index++) {
          const bytes = Buffer.byteLength(JSON.stringify(rows[index]), 'utf8');
          if (rowBytes.length >= rowBudget || scannedBytes + bytes > MAX_HISTORY_SCAN_BYTES) {
            if (index > 0) {
              chunks.push(rows.slice(0, index).reverse());
              stale = true;
            }
            cut = true;
            break;
          }
          rowBytes.push(bytes);
          scannedBytes += bytes;
        }
        if (cut) break;
        if (rows.length === 0) {
          exhausted = true;
          stale = true;
          break;
        }
        const next = rows[rows.length - 1].id;
        if (next === cursor) throwIpcError('INTERNAL', 'History cursor did not advance');
        cursor = next;
        chunks.push(rows.slice().reverse());
        stale = true;
        exhausted = rows.length < limit;
        const batchBoundaries = rows.reduce((total, row) => total + (isHistoryPageBoundary(row) ? 1 : 0), 0);
        boundaryRows += batchBoundaries;
        if (!settled) {
          if (!exhausted && boundaryRows === 0) {
            commentaryRows += rows.filter(isTurnCommentary).length;
            if (!outlined || before || !deps.running(sessionId)
              || rowBytes.length < turnProbeRows || commentaryRows < HISTORY_VIEW_PAGE_ITEMS) continue;
            turnProbeRows *= 2;
            projectAll();
            if (items.length > 0) continue;
            const turn = projectTurn(true);
            items = turn.items;
            turnStart = turn.start;
            processFolds = turn.folds;
            insideTurn = items.length > 0;
            if (turn.full) break;
            continue;
          }
          projectAll(firstChunk);
          settled = !firstChunk;
        } else if (outlined && !exhausted) {
          if (boundaryRows < HISTORY_VIEW_PAGE_ITEMS + 1) continue;
          projectAll();
          if (items.length < HISTORY_VIEW_PAGE_ITEMS) {
            boundaryRows = 0;
            continue;
          }
          break;
        } else if (!outlined && !exhausted && batchBoundaries === 0) {
          continue;
        } else {
          projectAll();
        }
        if (exhausted || items.length >= HISTORY_VIEW_PAGE_ITEMS
          || Buffer.byteLength(JSON.stringify(items), 'utf8') + 1024 >= HISTORY_VIEW_PAGE_BYTES) break;
      }
      if (stale) projectAll();
      if (cut && items.length === 0) {
        ({ items, folds: processFolds } = project(live, true));
      }
      const splitTurn = () => {
        const turn = projectTurn(!cut, turnStart);
        if (turn.items.length === 0) return false;
        items = turn.items;
        processFolds = turn.folds;
        turnStart = turn.start;
        insideTurn = true;
        return true;
      };
      if (cut && items.length === 0) {
        turnStart = -1;
        splitTurn();
      }
      if (cut && items.length === 0) unavailable();
      let safeStarts = pageSafeStarts();
      let hydratedStart = 0;
      const hydrated = new Map<string, T>();
      const bodiesOf = (item: HistoryViewItem<T>): string[] => {
        const ids: string[] = [];
        mapHistoryViewMessages([item], (rows) => {
          ids.push(...rows.filter((row) => !row.id.startsWith('history-live:')).map((row) => row.id));
          return rows;
        });
        return ids;
      };
      const hydrateVisible = async () => {
        hydratedStart = historyPageStart(items, safeStarts, !before, processFolds, !before);
        await measureTraceOperation('local-db:messages:hydrate', async () => {
          let hydratedBytes = 0;
          let reached = items.length;
          while (reached > hydratedStart && hydratedBytes <= HISTORY_VIEW_PAGE_BYTES) {
            const batch: string[] = [];
            while (reached > hydratedStart && batch.length < HYDRATE_BATCH_IDS) batch.unshift(...bodiesOf(items[--reached]));
            const ids = [...new Set(batch)];
            const missing = ids.filter((id) => !hydrated.has(id));
            if (missing.length) for (const row of await deps.hydrate!(sessionId, missing)) hydrated.set(row.id, row);
            for (const id of ids) {
              const row = hydrated.get(id);
              if (row) hydratedBytes += Buffer.byteLength(JSON.stringify(row), 'utf8');
            }
          }
          if (reached > hydratedStart) {
            const safe = items.findIndex((item, index) => index >= reached && safeStarts.has(firstId(item)));
            hydratedStart = safe >= 0 ? safe : reached;
          }
        });
        items.splice(hydratedStart, items.length - hydratedStart,
          ...mapHistoryViewMessages(items.slice(hydratedStart), (rows) => rows.map((row) => hydrated.get(row.id) ?? row)));
      };
      if (outlined) {
        await hydrateVisible();
        while (insideTurn && items.slice(-2).some((item) => item.type === 'work' && item.children
          && 1024 + Buffer.byteLength(JSON.stringify(item), 'utf8') > HISTORY_VIEW_PAGE_BYTES) && splitTurn()) {
          safeStarts = pageSafeStarts();
          await hydrateVisible();
        }
      }
      if (options.workLines && !before) {
        const rows = [...raw, ...live];
        for (const item of items.filter(isRunningLeafWork)) {
          const start = rows.findIndex((row) => row.id === item.summary.firstMessageId);
          const end = rows.findIndex((row) => row.id === item.summary.lastMessageId);
          try {
            const full = new Map<string, T>();
            let lines: HistoryWorkLine[] = [];
            for (let take = WORK_LINE_SOURCE_BATCH; start >= 0 && end >= start; take *= 2) {
              const from = Math.max(start, end + 1 - Math.min(take, MAX_WORK_LINE_SOURCE_ROWS));
              const tail = rows.slice(from, end + 1);
              const missing = outlined ? tail.filter((row) => !row.id.startsWith('history-live:') && !full.has(row.id)) : [];
              if (missing.length) for (const row of await deps.hydrate!(sessionId, missing.map((row) => row.id))) full.set(row.id, row);
              lines = projectHistoryWorkLines(tail.map((row) => full.get(row.id) ?? row), true);
              if (lines.length >= HISTORY_WORK_LINE_LIMIT || from === start || take >= MAX_WORK_LINE_SOURCE_ROWS) {
                const pending = from > start && !lines.some((line) => line.kind === 'tool' && line.status === 'running')
                  ? latestPendingToolUse(rows, start, from, end) : undefined;
                if (pending) {
                  try {
                    const source = outlined && !pending.id.startsWith('history-live:')
                      ? (await deps.hydrate!(sessionId, [pending.id]))[0] : pending;
                    if (source) lines = projectHistoryWorkLines([source, ...tail.map((row) => full.get(row.id) ?? row)], true);
                  } catch {
                  }
                }
                break;
              }
            }
            item.summary.lines = lines;
          } catch {
            item.summary.lines = [];
          }
        }
        const foldedRunningLeaves = historyViewLeaves(items).filter(
          (item): item is Extract<HistoryViewItem<T>, { type: 'work' }> =>
            item.type === 'work' && !item.children && !item.summary.isStreaming && item.summary.hasRunningTools === true,
        );
        if (foldedRunningLeaves.length > 0) {
          const allSettled = new Set<string>();
          for (const row of rows) {
            if (row.role === 'tool_result' && row.toolUseId) allSettled.add(row.toolUseId);
          }
          for (const item of foldedRunningLeaves) {
            const start = rows.findIndex((row) => row.id === item.summary.firstMessageId);
            const end = rows.findIndex((row) => row.id === item.summary.lastMessageId);
            if (start < 0 || end < start) continue;
            try {
              const unsettled: T[] = [];
              for (let index = start; index <= end; index += 1) {
                const row = rows[index];
                if (row.role !== 'tool_use' || (row.agentMeta as { parentUuid?: unknown } | null | undefined)?.parentUuid) continue;
                const toolId = row.toolUseId ?? parseMessageToolUse(row).toolUseId;
                const settled = toolId
                  ? allSettled.has(toolId)
                  : rows[index + 1]?.role === 'tool_result';
                if (!settled) unsettled.push(row);
              }
              const tail = unsettled.slice(-HISTORY_WORK_LINE_LIMIT);
              const missing = outlined ? tail.filter((row) => !row.id.startsWith('history-live:')) : [];
              const hydrated = missing.length > 0
                ? new Map((await deps.hydrate!(sessionId, missing.map((row) => row.id))).map((row) => [row.id, row]))
                : null;
              const lines = projectHistoryWorkLines(
                tail.map((row) => hydrated?.get(row.id) ?? row),
                true,
              );
              if (lines.length > 0) item.summary.lines = lines;
            } catch {
              delete item.summary.lines;
            }
          }
        }
      }
      if (hiddenEdits !== undefined) stampContentRevisions(items, [...raw, ...live], `${readerEpoch}:${hiddenEdits}`);
      const fingerprints = options.onShape && !before ? new Map(items.map((item) => [item,
        isRunningLeafWork(item) ? `running:${item.summary.firstMessageId}` : fingerprint(item)])) : undefined;
      if (outlined) {
        for (const summary of historyWorkSummaries(items)) summary.revision += `:${outlineRevision}`;
      }
      let pageStart = Math.max(hydratedStart, historyPageStart(items, safeStarts, true, processFolds, !before));
      const leading = items[pageStart];
      if (insideTurn && cut && leading?.type === 'messages' && isTurnCommentary(leading.messages[0])
        && pageStart + 1 < items.length && safeStarts.has(firstId(items[pageStart + 1]))) pageStart += 1;
      const selected = items.slice(pageStart);
      const hasMore = !exhausted || selected.length < items.length;
      const anchors = raw.length ? [raw[0].id, raw[raw.length - 1].id] : [];
      if (beforeAnchor) anchors.push(beforeAnchor.id);
      const uniqueAnchors = [...new Set(anchors)];
      if (uniqueAnchors.length && deps.validate) await deps.validate(sessionId, uniqueAnchors);
      else await Promise.all(uniqueAnchors.map((id) => deps.anchor(sessionId, id, outlined)));
      if (fingerprints) {
        options.onShape!({
          keys: selected.map((item) => item.key),
          fingerprints: selected.map((item) => fingerprints.get(item)!),
          running: new Map(selected.filter(isRunningLeafWork).map((item) => [item.key, item.summary.revision])),
          ...(outlined ? { revisionSuffix: `:${outlineRevision}` } : {}),
        });
      }
      return { version: 1, items: selected, hasMore,
        nextCursor: hasMore && selected.length ? firstId(selected[0]) : null };
    },

    async details(sessionId: string, ref: HistoryWorkReference, after?: string): Promise<HistoryDetailPage<T>> {
      const finalize = async (page: HistoryDetailPage<T>): Promise<HistoryDetailPage<T>> => {
        const ids = new Set([ref.firstMessageId, ref.lastMessageId, ...page.messages.map((row) => row.id)]);
        if (deps.validate) await deps.validate(sessionId, [...ids]);
        else for (const id of ids) await deps.anchor(sessionId, id, true);
        return page;
      };
      if (ref.parentToolUseId) {
        const outlined = !!deps.outline && !!deps.hydrate;
        const read = outlined ? deps.outline! : deps.list;
        const first = await deps.anchor(sessionId, ref.firstMessageId, outlined);
        const last = await deps.anchor(sessionId, ref.lastMessageId, outlined);
        if (compareRows(first, last) > 0) throwIpcError('INVALID_PARAMS', 'Invalid history range');
        const cursorAnchor = after ? await deps.anchor(sessionId, after, outlined) : undefined;
        if (cursorAnchor && (compareRows(cursorAnchor, first) < 0 || compareRows(cursorAnchor, last) > 0)) {
          throwIpcError('INVALID_PARAMS', 'Invalid detail cursor');
        }
        const revision = outlined && !ref.liveMessageIds?.length && deps.revision ? await deps.revision(sessionId) : undefined;
        if (revision !== detailRevision) {
          detailRanges.clear(); detailCacheBytes = 0; detailRevision = revision;
        }
        const cacheKey = JSON.stringify([sessionId, ref.parentToolUseId, first.id, last.id, ref.lastStoredMessageId]);
        const cached = revision === undefined ? undefined : detailRanges.get(cacheKey);
        let scoped = cached?.rows;
        if (cached) {
          detailRanges.delete(cacheKey); detailRanges.set(cacheKey, cached);
        }
        if (!scoped) {
          const headers: T[] = [];
          let fullBytes = 0;
          const append = (rows: T[]) => {
            if (!outlined) fullBytes += Buffer.byteLength(JSON.stringify(rows), 'utf8');
            if (headers.length + rows.length > (outlined ? 100000 : MAX_HISTORY_SCAN_ROWS)
              || fullBytes > MAX_HISTORY_SCAN_BYTES) throwIpcError('INVALID_PARAMS', 'History detail range is too large');
            headers.push(...rows);
          };
          if (!first.id.startsWith('history-live:')) {
            append([first]);
            let cursor = first.id;
            const limit = outlined ? HISTORY_OUTLINE_BATCH_SIZE : 100;
            while (cursor !== (ref.lastStoredMessageId ?? last.id)) {
              const batch = (await read(sessionId, { limit, after: cursor }, true)).slice().reverse();
              if (!batch.length) break;
              const bounded = batch.filter((row) => compareRows(row, last) <= 0);
              append(bounded);
              const next = batch.at(-1)!.id;
              if (next === cursor) throwIpcError('INTERNAL', 'History detail cursor did not advance');
              cursor = next;
              if (bounded.length < batch.length || batch.length < limit) break;
            }
          }
          for (const id of ref.liveMessageIds ?? []) {
            const row = await deps.anchor(sessionId, id);
            if (!headers.some((stored) => stored.clientId === row.clientId)) append([row]);
          }
          const scopes = historySubagentScopes(headers, ref.parentToolUseId);
          scoped = headers.filter((row) => scopes.get(row.id) === ref.parentToolUseId);
          if (revision !== undefined && revision === await deps.revision!(sessionId) && revision === detailRevision) {
            const bytes = Buffer.byteLength(JSON.stringify(scoped), 'utf8');
            if (bytes <= MAX_HISTORY_SCAN_BYTES) {
              while (detailRanges.size && (detailRanges.size >= 2 || detailCacheBytes + bytes > MAX_HISTORY_SCAN_BYTES)) {
                const oldest = detailRanges.keys().next().value!;
                detailCacheBytes -= detailRanges.get(oldest)!.bytes;
                detailRanges.delete(oldest);
              }
              detailCacheBytes -= detailRanges.get(cacheKey)?.bytes ?? 0;
              detailRanges.set(cacheKey, { rows: scoped, bytes }); detailCacheBytes += bytes;
            }
          }
        }
        const candidates = scoped.filter((row) => !cursorAnchor || compareRows(row, cursorAnchor) > 0);
        const collected: T[] = [];
        let bytes = 1024;
        const hintedLength = (offset: number) => Number.parseInt(
          candidates[offset]?.historyContentStamp ?? candidates[offset + 1]?.historyContentStamp ?? '', 10);
        const contentLength = hintedLength(0);
        const short = contentLength > 0 && contentLength <= (HISTORY_DETAIL_PAGE_BYTES - bytes) / 100;
        let batchSize = !outlined || short ? 100 : contentLength > 0
          ? Math.max(1, Math.min(100, Math.ceil((HISTORY_DETAIL_PAGE_BYTES - bytes) / contentLength))) : 1;
        for (let offset = 0; offset < candidates.length;) {
          if (bytes >= HISTORY_DETAIL_PAGE_BYTES) {
            return finalize({ version: 1, messages: collected, hasMore: true, nextCursor: collected.at(-1)!.id });
          }
          const bytesBeforeBatch = bytes;
          const batch = candidates.slice(offset, offset + batchSize);
          offset += batch.length;
          const stored = batch.filter((row) => !row.id.startsWith('history-live:'));
          const full = new Map((outlined ? await deps.hydrate!(sessionId, stored.map((row) => row.id)) : stored).map((row) => [row.id, row]));
          for (const header of batch) {
            const row = full.get(header.id) ?? header;
            const size = Buffer.byteLength(JSON.stringify(row), 'utf8');
            if (collected.length && bytes + size > HISTORY_DETAIL_PAGE_BYTES) {
              return finalize({ version: 1, messages: collected, hasMore: true, nextCursor: collected.at(-1)!.id });
            }
            collected.push(row); bytes += size;
          }
          if (outlined && !short) {
            const nextLength = hintedLength(offset);
            const estimatedSize = nextLength > 0 ? nextLength : Math.max(1, (bytes - bytesBeforeBatch) / batch.length);
            batchSize = Math.max(1, Math.min(100, 1 + Math.floor((HISTORY_DETAIL_PAGE_BYTES - bytes) / estimatedSize)));
          }
        }
        return finalize({ version: 1, messages: collected, hasMore: false, nextCursor: null });
      }
      if (ref.liveMessageIds?.length) {
        const liveCursor = after ? ref.liveMessageIds.indexOf(after) : -1;
        const stored = liveCursor >= 0 || !ref.firstStoredMessageId || !ref.lastStoredMessageId
          ? { version: 1 as const, messages: [] as T[], hasMore: false, nextCursor: null }
          : await this.details(sessionId, { key: ref.key, firstMessageId: ref.firstStoredMessageId, lastMessageId: ref.lastStoredMessageId }, after);
        if (stored.hasMore) return finalize(stored);
        const collected = [...stored.messages];
        let bytes = Buffer.byteLength(JSON.stringify(collected), 'utf8') + 1024;
        let cursor = stored.messages.at(-1)?.id ?? after ?? ref.lastStoredMessageId;
        for (let index = liveCursor + 1; index < ref.liveMessageIds.length; index++) {
          const row = await deps.anchor(sessionId, ref.liveMessageIds[index]);
          if (collected.some((storedRow) => storedRow.clientId === row.clientId)) continue;
          const size = Buffer.byteLength(JSON.stringify(row), 'utf8');
          if (collected.length > 0 && bytes + size > HISTORY_DETAIL_PAGE_BYTES) {
            return finalize({ version: 1, messages: collected, hasMore: true, nextCursor: cursor ?? null });
          }
          collected.push(row);
          bytes += size;
          cursor = ref.liveMessageIds[index];
        }
        return finalize({ version: 1, messages: collected, hasMore: false, nextCursor: null });
      }
      const first = await deps.anchor(sessionId, ref.firstMessageId);
      const last = await deps.anchor(sessionId, ref.lastMessageId);
      if (compareRows(first, last) > 0) throwIpcError('INVALID_PARAMS', 'Invalid history range');
      let cursor = after;
      const collected: T[] = [];
      let bytes = 1024;
      if (!after) {
        collected.push(first);
        bytes += Buffer.byteLength(JSON.stringify(first), 'utf8');
        cursor = first.id;
      } else {
        const anchor = await deps.anchor(sessionId, after);
        if (compareRows(anchor, first) < 0 || compareRows(anchor, last) > 0) throwIpcError('INVALID_PARAMS', 'Invalid detail cursor');
      }
      if (cursor === last.id) return finalize({ version: 1, messages: collected, nextCursor: null, hasMore: false });
      for (;;) {
        const rows = (await deps.list(sessionId, { limit: 100, after: cursor }, true)).slice().reverse();
        if (rows.length === 0) throwIpcError('NOT_FOUND', 'History range changed');
        for (const row of rows) {
          if (compareRows(row, last) > 0) throwIpcError('NOT_FOUND', 'History range changed');
          const size = Buffer.byteLength(JSON.stringify(row), 'utf8');
          if (collected.length > 0 && bytes + size > HISTORY_DETAIL_PAGE_BYTES) {
            return finalize({ version: 1, messages: collected, nextCursor: cursor ?? null, hasMore: true });
          }
          if (row.id === cursor) throwIpcError('INTERNAL', 'History detail cursor did not advance');
          collected.push(row);
          bytes += size;
          cursor = row.id;
          if (cursor === last.id) return finalize({ version: 1, messages: collected, nextCursor: null, hasMore: false });
          if (Date.parse(row.createdAt) > Date.parse(last.createdAt)) throwIpcError('NOT_FOUND', 'History range changed');
        }
      }
    },
  };
  const pendingPages = new Map<string, Promise<{ page: HistoryViewPage<T>; shape?: HistoryPageShape }>>();
  const SETTLED_PAGE_MAX_ENTRIES = 8;
  const SETTLED_PAGE_MAX_BYTES = 4 * 1024 * 1024;
  const SETTLED_PAGE_TTL_MS = 30_000;
  const settledPages = new Map<
    string,
    { page: HistoryViewPage<T>; shape?: HistoryPageShape; bytes: number; expiresAt: number }
  >();
  let settledPageBytes = 0;
  let expiryTimer: NodeJS.Timeout | undefined;
  const removeSettledPage = (key: string, bytes: number) => {
    settledPages.delete(key);
    settledPageBytes -= bytes;
    if (!settledPages.size && expiryTimer) {
      clearTimeout(expiryTimer);
      expiryTimer = undefined;
    }
  };
  const expireSettledPages = () => {
    expiryTimer = undefined;
    const now = performance.now();
    let next = Infinity;
    for (const [key, entry] of settledPages) {
      if (entry.expiresAt <= now) removeSettledPage(key, entry.bytes);
      else next = Math.min(next, entry.expiresAt);
    }
    if (Number.isFinite(next)) {
      expiryTimer = setTimeout(expireSettledPages, Math.ceil(next - now)).unref();
    }
  };
  const evictSettledPages = () => {
    while (settledPages.size > SETTLED_PAGE_MAX_ENTRIES || settledPageBytes > SETTLED_PAGE_MAX_BYTES) {
      const oldest = settledPages.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      const entry = settledPages.get(oldest);
      if (entry) removeSettledPage(oldest, entry.bytes);
    }
  };
  return {
    ...reader,
    async page(sessionId: string, before?: string, lazyDetails = false, options: HistoryPageOptions = {}): Promise<HistoryViewPage<T>> {
      const outlined = lazyDetails && !!deps.outline && !!deps.hydrate;
      if (!outlined || !deps.revision || deps.running(sessionId)) return reader.page(sessionId, before, lazyDetails, options);
      const scope = deps.shareScope?.() ?? '';
      const revision = await deps.revision(sessionId);
      if (deps.running(sessionId)) return reader.page(sessionId, before, lazyDetails, options, revision);
      const key = JSON.stringify([scope, sessionId, before ?? null, !!options.workLines, !!options.onShape, revision]);
      const settled = settledPages.get(key);
      if (settled) {
        const liveNow = (deps.live?.(sessionId) ?? []).length > 0;
        if (performance.now() >= settled.expiresAt || liveNow || deps.running(sessionId)) {
          removeSettledPage(key, settled.bytes);
        } else {
          settledPages.delete(key); settledPages.set(key, settled);
          if (settled.shape) options.onShape?.(settled.shape);
          return settled.page;
        }
      }
      let shared = before && options.retryPending ? undefined : pendingPages.get(key);
      if (!shared) {
        let shape: HistoryPageShape | undefined;
        let liveIds: readonly string[] = [];
        const promise = reader.page(sessionId, before, lazyDetails, {
          workLines: options.workLines,
          ...(options.onShape ? { onShape: (value: HistoryPageShape) => { shape = value; } } : {}),
          onLiveRows: (ids) => { liveIds = ids; },
        }, revision).then(async (page) => {
          const liveIdSet = new Set(liveIds);
          const volatile = hasVolatileItem(page.items, deps.isVolatileItemId, liveIdSet);
          if (pendingPages.get(key) === promise && !volatile && !deps.running(sessionId)) {
            const bytes = Buffer.byteLength(JSON.stringify(page), 'utf8');
            if (bytes <= SETTLED_PAGE_MAX_BYTES) {
              settledPages.set(key, { page, shape, bytes, expiresAt: performance.now() + SETTLED_PAGE_TTL_MS });
              settledPageBytes += bytes;
              evictSettledPages();
              expiryTimer ??= setTimeout(expireSettledPages, SETTLED_PAGE_TTL_MS).unref();
            }
          }
          return { page, shape };
        }).finally(() => {
          if (pendingPages.get(key) === promise) pendingPages.delete(key);
        });
        pendingPages.set(key, promise);
        shared = promise;
      }
      const result = await shared;
      if (result.shape) options.onShape?.(result.shape);
      return result.page;
    },
  };
}
