import { createHash, randomUUID } from 'node:crypto';
import { requireObject, requireString, throwIpcError } from '../../utils/ipcValidate';
import { measureTraceOperation } from '../../performance-trace/measure';
import { isDeliveryProseText, isSteerUserRow, isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { isContinuationMessage, isSyntheticTriggerContent } from '@cindy/maker-shared/synthetic-trigger';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { isSubagentSpawnToolName } from '@cindy/maker-shared/agent-task';
import {
  HISTORY_VIEW_LIMIT_MESSAGES, HISTORY_VIEW_PAGE_BYTES, HISTORY_VIEW_PAGE_ITEMS, HISTORY_DETAIL_PAGE_BYTES,
  HISTORY_WORK_LINE_LIMIT, completesHistoryTurn, projectHistoryView, projectHistoryWorkLines, historySubagentScopes, mapHistoryViewMessages, historyViewLeaves, historyWorkSummaries,
  type HistoryMessageSource, type HistoryWorkLine, type HistoryViewItem, type HistoryViewPage, type HistoryDetailPage, type HistoryWorkReference,
  type HistoryViewAfterOptions, type HistoryViewForwardPage,
} from '@cindy/maker-shared/message-window';

export const MAX_HISTORY_SCAN_ROWS = 2000;
export const HISTORY_OUTLINE_QUERY_CHUNK = 200;
export const HISTORY_OUTLINE_BATCH_SIZE = 1000;
const MAX_HISTORY_OUTLINE_SCAN_ROWS = 12000;
const MAX_HISTORY_SCAN_BYTES = 8 * 1024 * 1024;
const WORK_LINE_SOURCE_BATCH = 24;
const MAX_WORK_LINE_SOURCE_ROWS = 384;

interface ReadOptions { limit: number; before?: string; after?: string; storedOnly?: true }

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
  hydrate?(sessionId: string, ids: string[], storedOnly?: true): Promise<T[]>;
  revision?(sessionId: string): Promise<string>;
  hiddenEditRevision?(revision: string): string | undefined;
  validate?(sessionId: string, ids: string[], storedOnly?: true): Promise<void>;
  anchor(sessionId: string, id: string, outline?: boolean, storedOnly?: true): Promise<T>;
  anchorByClientId?(sessionId: string, clientId: string, outline?: boolean, storedOnly?: true): Promise<T>;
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

function historyParent(row: HistoryMessageSource): string | undefined {
  const parent = (row.agentMeta as { parentUuid?: unknown } | null | undefined)?.parentUuid;
  return typeof parent === 'string' && parent ? parent : undefined;
}

function historyToolParent(row: HistoryMessageSource, headers?: ReadonlyMap<string, number>): string | undefined {
  const parent = historyParent(row);
  return parent && (headers?.has(parent) || isSubagentParentToolUseId(parent)) ? parent : undefined;
}

function historyToolHeaders(rows: readonly HistoryMessageSource[]): Map<string, number> {
  const headers = new Map<string, number>();
  rows.forEach((row, index) => {
    if (row.role !== 'tool_use') return;
    const id = parseMessageToolUse(row).toolUseId;
    if (id) headers.set(id, index);
  });
  return headers;
}

function isHistoryPageBoundary(row: HistoryMessageSource): boolean {
  if (row.role === 'user') return !isSteerUserRow(row);
  if (row.role === 'system') return true;
  const meta = row.agentMeta as { parentUuid?: unknown; turnCompleted?: unknown } | null;
  return row.role === 'assistant' && !meta?.parentUuid && meta?.turnCompleted === true
    && typeof row.content === 'string' && isDeliveryProseText(row.content);
}

function groupedToolUseIds(value: unknown): string[] {
  const ids = (value as { toolUseIds?: unknown } | null | undefined)?.toolUseIds;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && id.length > 0) : [];
}

function historyToolResultIds(row: HistoryMessageSource): string[] {
  let content = row.content;
  if (typeof content === 'string' && content.trimStart()[0] === '{' && content.includes('"toolUseIds"')) {
    try { content = JSON.parse(content); } catch { }
  }
  return [...(row.toolUseId ? [row.toolUseId] : []), ...groupedToolUseIds(content), ...groupedToolUseIds(row.agentMeta)];
}

function historyToolContextStart(row: HistoryMessageSource, index: number, headers: ReadonlyMap<string, number>): number {
  const parent = historyToolParent(row, headers);
  let start = parent ? headers.get(parent) ?? -1 : index;
  if (row.role === 'tool_result') {
    for (const id of historyToolResultIds(row)) start = Math.min(start, headers.get(id) ?? -1);
  }
  return start;
}

function cutsHistoryToolContext(rows: readonly HistoryMessageSource[], headers: ReadonlyMap<string, number>): boolean {
  return rows.some((row, index) => historyToolContextStart(row, index, headers) < 0);
}

function historyPageSafeStarts(rows: readonly HistoryMessageSource[], forwardHeaders?: ReadonlyMap<string, number>): Set<string> {
  const scopes = historySubagentScopes(rows);
  const headers = forwardHeaders ?? historyToolHeaders(rows);
  const safe = new Set<string>();
  let requiredStart = rows.length;
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index];
    const parent = scopes.get(row.id);
    if (parent) requiredStart = Math.min(requiredStart, headers.get(parent) ?? index);
    if (forwardHeaders) {
      const toolParent = historyToolParent(row, headers);
      if (toolParent) requiredStart = Math.min(requiredStart, headers.get(toolParent) ?? -1);
      if (row.role === 'tool_result') {
        for (const id of historyToolResultIds(row)) requiredStart = Math.min(requiredStart, headers.get(id) ?? index);
      }
    }
    if (requiredStart >= index) safe.add(row.id);
  }
  return safe;
}

interface HistoryCallIndexes { subagent: number; tool: number }

function historyCallIndexes(rows: readonly HistoryMessageSource[]): HistoryCallIndexes[] {
  const calls = new Map<string, { index: number; parent?: string }>();
  rows.forEach((row, index) => {
    const id = row.role === 'tool_use' ? parseMessageToolUse(row).toolUseId : undefined;
    if (id) calls.set(id, { index, parent: historyParent(row) });
  });
  return rows.map((row, index) => {
    const parent = historyParent(row);
    const subagent = parent ?? (row.toolUseId ? calls.get(row.toolUseId)?.parent : undefined);
    const related = [parent, row.role === 'tool_result' ? row.toolUseId : undefined];
    return {
      subagent: subagent ? Math.min(index, calls.get(subagent)?.index ?? (isSubagentParentToolUseId(subagent) ? -1 : index)) : index,
      tool: Math.min(index, ...related.map((id) => id ? calls.get(id)?.index ?? -1 : index)),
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

function historyPageStart<T extends HistoryMessageSource>(
  items: readonly HistoryViewItem<T>[], safeStarts: ReadonlySet<string>, measureBytes: boolean,
): number {
  let start = items.length;
  let split = items.length;
  let bytes = 1024;
  for (let index = items.length - 1; index >= 0; index--) {
    if (measureBytes) {
      bytes += Buffer.byteLength(JSON.stringify(items[index]), 'utf8');
      if (index < items.length - 1 && bytes > HISTORY_VIEW_PAGE_BYTES) break;
    }
    if (items.length - split < HISTORY_VIEW_PAGE_ITEMS) split = index;
    if (!safeStarts.has(firstId(items[index]))) continue;
    start = index;
    if (items.length - index >= HISTORY_VIEW_PAGE_ITEMS) break;
  }
  return start === items.length ? split : start;
}

function parseHistoryViewAfterOptions(value: unknown): HistoryViewAfterOptions {
  const { anchorId, anchorKind, inclusive, lazyDetails } = requireObject(value, 'options');
  if ((anchorKind !== undefined && anchorKind !== 'id' && anchorKind !== 'clientId')
    || (inclusive !== undefined && typeof inclusive !== 'boolean')
    || (lazyDetails !== undefined && typeof lazyDetails !== 'boolean')) {
    throwIpcError('INVALID_PARAMS', 'Invalid history view options');
  }
  return { anchorId: requireString(anchorId, 'anchorId'), anchorKind, inclusive, lazyDetails };
}

function isSafeTurnStartRow(row: HistoryMessageSource, headers?: ReadonlyMap<string, number>): boolean {
  return row.role === 'user' && !historyToolParent(row, headers)
    && !isSteerUserRow(row) && !isContinuationMessage(row) && !isSyntheticTriggerContent(row.content);
}

function isCompletedTopLevelAnswer(row: HistoryMessageSource | undefined, headers: ReadonlyMap<string, number>): boolean {
  const meta = row?.agentMeta as { assistantPhase?: unknown; failedSamplingAttempt?: unknown } | null;
  return row?.role === 'assistant' && !historyToolParent(row, headers) && meta?.assistantPhase !== 'commentary'
    && !meta?.failedSamplingAttempt && typeof row.content === 'string' && isDeliveryProseText(row.content)
    && completesHistoryTurn(row);
}

function checkHistoryOrder(rows: readonly HistoryMessageSource[], previous?: HistoryMessageSource): void {
  for (const row of rows) {
    if (row.id.startsWith('history-live:') || (previous && !(compareRows(row, previous) > 0))) {
      throwIpcError('INTERNAL', 'History cursor did not advance');
    }
    previous = row;
  }
}

interface HistoryForwardPageBoundary {
  end: number;
  consumedEnd: number;
  completeTurn: boolean;
  closedTools: boolean;
}

function historyForwardPageBoundaries<T extends HistoryMessageSource>(
  raw: readonly T[], items: readonly HistoryViewItem<T>[], anchor: T | undefined, exhausted: boolean,
): HistoryForwardPageBoundary[] {
  const positions = new Map(raw.map((row, index) => [row.id, index]));
  const anchorIndex = anchor ? positions.get(anchor.id)! : 0;
  const headers = historyToolHeaders(raw);
  const safeStarts = historyPageSafeStarts(raw, headers);
  const pendingTurnTools = new Set<string>();
  const pendingCrossTurnTools = new Set<string>();
  const closedTools = raw.map((row) => {
    if (row.role === 'tool_use') {
      const { toolUseId, toolName } = parseMessageToolUse(row);
      const parent = historyToolParent(row, headers);
      const pending = parent || !toolName || isSubagentSpawnToolName(toolName) ? pendingCrossTurnTools : pendingTurnTools;
      pending.add(toolUseId ?? row.id);
    } else if (row.role === 'tool_result') {
      for (const id of historyToolResultIds(row)) {
        pendingTurnTools.delete(id);
        pendingCrossTurnTools.delete(id);
      }
    } else if (isCompletedTopLevelAnswer(row, headers)) {
      pendingTurnTools.clear();
    }
    return pendingTurnTools.size === 0 && pendingCrossTurnTools.size === 0;
  });
  const boundaries: HistoryForwardPageBoundary[] = [];
  for (let end = 1; end <= items.length; end++) {
    const next = items[end];
    if (!next) {
      if (exhausted) boundaries.push({ end, consumedEnd: raw.length - 1, completeTurn: true, closedTools: true });
      break;
    }
    const nextId = firstId(next);
    const nextStart = positions.get(nextId);
    if (nextStart === undefined || nextStart <= anchorIndex || !safeStarts.has(nextId)) continue;
    const previous = items[end - 1];
    const last = previous.type === 'messages' ? previous.messages.at(-1) : undefined;
    const completeTurn = closedTools[nextStart - 1] && (isSafeTurnStartRow(raw[nextStart], headers)
      || isCompletedTopLevelAnswer(last, headers));
    boundaries.push({ end, consumedEnd: nextStart - 1, completeTurn, closedTools: closedTools[nextStart - 1] && previous.type !== 'work' });
  }
  return boundaries;
}

function historyForwardPageEnd<T extends HistoryMessageSource>(
  items: readonly HistoryViewItem<T>[], boundaries: readonly HistoryForwardPageBoundary[], measureBytes: boolean, cut: boolean,
): { boundary: HistoryForwardPageBoundary | undefined; overBudget: boolean } {
  let maxEnd = items.length;
  let bytes = 1024;
  if (measureBytes) {
    for (let index = 0; index < items.length; index++) {
      bytes += Buffer.byteLength(JSON.stringify(items[index]), 'utf8') + 1;
      if (bytes > HISTORY_VIEW_PAGE_BYTES) { maxEnd = index; break; }
    }
  }
  const overBudget = maxEnd < items.length;
  const complete = boundaries.filter((boundary) => boundary.end <= maxEnd && boundary.completeTurn);
  return {
    boundary: complete.find(({ end }) => end >= HISTORY_VIEW_PAGE_ITEMS) ?? complete.at(-1)
      ?? (cut || overBudget ? boundaries.findLast(({ end, closedTools }) => end <= maxEnd && closedTools) : undefined),
    overBudget,
  };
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
      const rowBytes: number[] = [];
      let scannedBytes = 0;
      const project = (live: T[], split = false, selfContained = false) => {
        const rows = [...raw, ...live];
        const calls = historyCallIndexes(rows);
        let boundary = exhausted ? 0 : split ? raw.findIndex(isHistoryPageBoundary) : historyPageBoundary(rows, calls, selfContained);
        if (boundary < 0) return [];
        if (split) {
          for (let reach = boundary; ; boundary = reach) {
            for (let index = boundary; index < rows.length; index++) {
              if (calls[index].subagent >= 0) reach = Math.min(reach, calls[index].subagent);
            }
            if (reach === boundary) break;
          }
        }
        const context = beforeAnchor?.role === 'assistant' && completesHistoryTurn(beforeAnchor)
          ? beforeAnchor : undefined;
        const projected = projectHistoryView(
          [...rows.slice(boundary), ...(context ? [context] : [])],
          !before && deps.running(sessionId), lazyDetails,
          new Set(rows.filter((_, index) => index >= boundary && calls[index].subagent < boundary).map((row) => row.id)),
        );
        return context ? projected.filter((item) => firstId(item) !== context.id) : projected;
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
        items = measureTraceOperation('local-db:messages:project', () => project(live, false, selfContained && !cut));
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
          if (!exhausted && boundaryRows === 0) continue;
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
      if (cut && items.length === 0) items = project(live, true);
      if (cut && items.length === 0) unavailable();
      const safeStarts = historyPageSafeStarts([...raw, ...live]);
      if (outlined) {
        const candidate = items.slice(historyPageStart(items, safeStarts, false));
        const ids: string[] = [];
        mapHistoryViewMessages(candidate, (rows) => {
          ids.push(...rows.filter((row) => !row.id.startsWith('history-live:')).map((row) => row.id));
          return rows;
        });
        const bodies = await measureTraceOperation('local-db:messages:hydrate', () =>
          deps.hydrate!(sessionId, [...new Set(ids)]));
        const hydrated = new Map(bodies.map((row) => [row.id, row]));
        items.splice(items.length - candidate.length, candidate.length,
          ...mapHistoryViewMessages(candidate, (rows) => rows.map((row) => hydrated.get(row.id) ?? row)));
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
      const selected = items.slice(historyPageStart(items, safeStarts, true));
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

    async pageAfter(session: unknown, options: unknown): Promise<HistoryViewForwardPage<T>> {
      const sessionId = requireString(session, 'sessionId');
      const { anchorId, anchorKind, inclusive = false, lazyDetails = false } = parseHistoryViewAfterOptions(options);
      if (anchorId.startsWith('history-live:')) throwIpcError('NOT_FOUND', 'History range changed');
      const outlined = lazyDetails && !!deps.outline && !!deps.hydrate;
      const batchSize = outlined ? HISTORY_OUTLINE_BATCH_SIZE : 100;
      const rowBudget = outlined ? MAX_HISTORY_OUTLINE_SCAN_ROWS : MAX_HISTORY_SCAN_ROWS;
      const read = outlined ? deps.outline! : deps.list;
      const unavailable = () => throwIpcError('UNSUPPORTED_CAPABILITY', 'History view has no safe forward page within budget');
      if (anchorKind === 'clientId' && !deps.anchorByClientId) unavailable();
      const sourceRevision = outlined ? await deps.revision?.(sessionId) : undefined;
      const outlineRevision = outlined ? `${readerEpoch}:${sourceRevision ?? ++readRevision}` : undefined;
      const hiddenEdits = sourceRevision === undefined ? undefined : deps.hiddenEditRevision?.(sourceRevision);
      const anchor = await (anchorKind === 'clientId' ? deps.anchorByClientId! : deps.anchor)(sessionId, anchorId, outlined, true);
      if (anchor.id.startsWith('history-live:')) throwIpcError('NOT_FOUND', 'History range changed');
      let scannedRows = 0;
      let scannedBytes = 0;
      const fits = (row: T) => {
        if (scannedRows >= rowBudget) return false;
        const bytes = Buffer.byteLength(JSON.stringify(row), 'utf8');
        if (scannedBytes + bytes > MAX_HISTORY_SCAN_BYTES) return false;
        scannedRows++;
        scannedBytes += bytes;
        return true;
      };
      let hasMoreOlder = true;
      let raw: T[] = inclusive ? [anchor] : [];
      const readOlder = (id: string, limit: number) => read(sessionId, { limit, before: id, storedOnly: true }, true);
      const alignInclusiveStart = async () => {
        for (;;) {
          const first = raw[0];
          const batch = (await readOlder(first.id, batchSize)).slice().reverse();
          checkHistoryOrder([...batch, first]);
          const rows = [...batch, ...raw];
          const headers = historyToolHeaders(rows);
          let requiredStart = rows.length;
          let boundary = -1;
          for (let index = rows.length - 1; index >= 0; index--) {
            const row = rows[index];
            requiredStart = Math.min(requiredStart, historyToolContextStart(row, index, headers));
            if (index <= batch.length && requiredStart >= index && isSafeTurnStartRow(row, headers)) {
              boundary = index;
              break;
            }
          }
          const start = Math.max(0, boundary);
          for (let index = batch.length - 1; index >= start; index--) {
            if (!fits(batch[index])) unavailable();
          }
          raw = rows.slice(start);
          if (boundary >= 0 || batch.length < batchSize) {
            hasMoreOlder = start > 0 || (batch.length === batchSize && (await readOlder(raw[0].id, 1)).length > 0);
            return;
          }
          if (scannedRows >= rowBudget) unavailable();
        }
      };
      if (inclusive) {
        if (!fits(anchor)) unavailable();
        if (!historyParent(anchor) && isSafeTurnStartRow(anchor)) {
          hasMoreOlder = (await readOlder(anchor.id, 1)).length > 0;
        } else {
          await alignInclusiveStart();
        }
      }
      let cursor = anchor;
      let exhausted = false;
      let cut = false;
      let stale = true;
      let items: HistoryViewItem<T>[] = [];
      let boundaries: HistoryForwardPageBoundary[] = [];
      const projectAll = () => {
        items = measureTraceOperation('local-db:messages:project', () =>
          projectHistoryView(raw.filter((row) => !(row as T & { historyViewHidden?: boolean }).historyViewHidden), false, lazyDetails));
        boundaries = historyForwardPageBoundaries(raw, items, inclusive ? anchor : undefined, exhausted);
        stale = false;
      };
      let newBoundaries = 0;
      while (!exhausted && !cut) {
        if (scannedRows >= rowBudget) { cut = true; break; }
        const batch = (await read(sessionId, { limit: batchSize, after: cursor.id, storedOnly: true }, true)).slice().reverse();
        checkHistoryOrder(batch, cursor);
        for (const row of batch) {
          if (!fits(row)) { cut = true; break; }
          raw.push(row);
          if (isSafeTurnStartRow(row) || (row.role === 'assistant' && completesHistoryTurn(row))) newBoundaries++;
        }
        if (inclusive && hasMoreOlder) {
          const headers = historyToolHeaders(raw);
          if (!isSafeTurnStartRow(raw[0], headers) || cutsHistoryToolContext(raw, headers)) await alignInclusiveStart();
        }
        exhausted = !cut && batch.length < batchSize;
        stale = true;
        if (batch.length) cursor = batch[batch.length - 1];
        if (!outlined || exhausted || newBoundaries > 0) {
          projectAll();
          newBoundaries = 0;
          const { boundary, overBudget } = historyForwardPageEnd(items, boundaries, !outlined, cut);
          if (boundary && (boundary.end >= HISTORY_VIEW_PAGE_ITEMS || overBudget)) break;
        }
      }
      if (stale) projectAll();
      let selected: HistoryViewItem<T>[] = [];
      let consumedEnd = raw.length - 1;
      if (items.length) {
        const { boundary } = historyForwardPageEnd(items, boundaries, !outlined, cut);
        if (!boundary) return unavailable();
        if (outlined) {
          const ids = new Set<string>();
          const candidate = items.slice(0, boundary.end);
          mapHistoryViewMessages(candidate, (rows) => { rows.forEach((row) => ids.add(row.id)); return rows; });
          const bodies = await measureTraceOperation('local-db:messages:hydrate', () => deps.hydrate!(sessionId, [...ids], true));
          const hydrated = new Map(bodies.map((row) => [row.id, row]));
          if ([...ids].some((id) => !hydrated.has(id))) throwIpcError('NOT_FOUND', 'History range changed');
          items.splice(0, candidate.length, ...mapHistoryViewMessages(candidate, (rows) => rows.map((row) => hydrated.get(row.id)!)));
          if (hiddenEdits !== undefined) stampContentRevisions(items, raw, `${readerEpoch}:${hiddenEdits}`);
          for (const summary of historyWorkSummaries(items)) summary.revision += `:${outlineRevision}`;
        }
        const final = historyForwardPageEnd(items.slice(0, boundary.end), boundaries.filter(({ end }) => end <= boundary.end), true, cut).boundary;
        if (!final) return unavailable();
        selected = items.slice(0, final.end);
        consumedEnd = final.consumedEnd;
      } else if (!exhausted) {
        unavailable();
      }
      const anchors = [...new Set(raw.length ? [raw[0].id, raw[consumedEnd].id, anchor.id] : [anchor.id])];
      if (deps.validate) await deps.validate(sessionId, anchors, true);
      else await Promise.all(anchors.map((id) => deps.anchor(sessionId, id, outlined, true)));
      const hasMoreNewer = !exhausted || consumedEnd < raw.length - 1;
      return {
        version: 1, items: selected, hasMoreOlder,
        prevCursor: hasMoreOlder ? raw[0]?.id ?? null : null,
        hasMoreNewer, nextNewerCursor: hasMoreNewer ? raw[consumedEnd].id : null,
        reachedStoredEnd: !hasMoreNewer,
      };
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
