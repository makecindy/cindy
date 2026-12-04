import { createHash, randomUUID } from 'node:crypto';
import { throwIpcError } from '../../utils/ipcValidate';
import type { startDiagnosticSpan } from '../../performance-trace/otel';
import { isDeliveryProseText } from '@cindy/maker-shared/message-render';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import {
  HISTORY_VIEW_PAGE_BYTES, HISTORY_VIEW_PAGE_ITEMS, HISTORY_DETAIL_PAGE_BYTES,
  HISTORY_WORK_LINE_LIMIT, completesHistoryTurn, projectHistoryView, projectHistoryWorkLines, historySubagentScopes, mapHistoryViewMessages, historyWorkSummaries,
  type HistoryMessageSource, type HistoryWorkLine, type HistoryViewItem, type HistoryViewPage, type HistoryDetailPage, type HistoryWorkReference,
} from '@cindy/maker-shared/message-window';

export const MAX_HISTORY_SCAN_ROWS = 2000;
/** Outlined pages hide subagent rows behind cards, so one page may read several
 *  batches to reach its visible items. Twelve bound it; deeper scans return a
 *  partial page and nextCursor reads the rest. */
const MAX_HISTORY_OUTLINE_SCAN_ROWS = 12000;
const MAX_HISTORY_SCAN_BYTES = 8 * 1024 * 1024;
const WORK_LINE_SOURCE_BATCH = 24;
/** Bounds the bodies read for one running preview; a longer duplicate run shows fewer lines. */
const MAX_WORK_LINE_SOURCE_ROWS = 384;

interface ReadOptions { limit: number; before?: string; after?: string }

/**
 * What a latest page looked like when it was delivered. Each top-level item has a
 * fingerprint taken before the outline revision suffix (a per-task write counter, or a
 * DB-wide one on connections without it); a running leaf work item is identified only by its start,
 * because its contents are exactly what a work patch replaces.
 */
export interface HistoryPageShape {
  keys: string[];
  fingerprints: string[];
  /** Running top-level leaf work items, key → revision exactly as delivered. */
  running: Map<string, string>;
  /** Outline suffix appended to every work summary revision of this page, if any. */
  revisionSuffix?: string;
}

export interface HistoryPageOptions {
  /** Attach Host-projected single-line activities to running top-level work items. */
  workLines?: boolean;
  /** Receives the latest page's shape; never serialized. */
  onShape?: (shape: HistoryPageShape) => void;
  /** Receives the live-source rows the projection merged into the page. */
  onLiveRows?: (ids: readonly string[]) => void;
}

function isRunningLeafWork<T extends HistoryMessageSource>(item: HistoryViewItem<T>): item is Extract<HistoryViewItem<T>, { type: 'work' }> {
  return item.type === 'work' && !item.children && item.summary.isStreaming;
}

function fingerprint(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('base64');
}

/** True when the page tree still holds live state: a volatile row id, a folded
 *  live id, a row the live source owns, or a work group projected as streaming. */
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
      || item.summary.liveMessageIds?.some((id) => volatileId(id)) === true
      || item.summary.preview?.liveMessageIds?.some((id) => volatileId(id)) === true
      || (item.children ? hasVolatileItem(item.children, isVolatile, liveIds) : false));
}
export interface HistoryViewReaderDependencies<T extends HistoryMessageSource> {
  startDiagnosticSpan?: typeof startDiagnosticSpan;
  list(sessionId: string, opts: ReadOptions, skipImport: boolean): Promise<T[]>;
  /** Lightweight rows sufficient for grouping, never used as message bodies. */
  outline?(sessionId: string, opts: ReadOptions, skipImport: boolean): Promise<T[]>;
  hydrate?(sessionId: string, ids: string[]): Promise<T[]>;
  /** Changes whenever this task's history may have changed; see localHistoryViewReader. */
  revision?(sessionId: string): Promise<string>;
  validate?(sessionId: string, ids: string[]): Promise<void>;
  /** Must reject anchors outside this session, cleared history or rewound history. */
  anchor(sessionId: string, id: string, outline?: boolean): Promise<T>;
  running(sessionId: string): boolean;
  live?(sessionId: string): T[];
  /** Caller context that changes what `list` does (e.g. import side effects). Read per call. */
  shareScope?(): string;
  /** True for item ids that only exist while a run is live (e.g. `history-live:`)
   * — pages containing them are never kept in the settled cache. */
  isVolatileItemId?(id: string): boolean;
}

function compareRows(a: HistoryMessageSource, b: HistoryMessageSource): number {
  return Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.rowid ?? 0) - (b.rowid ?? 0);
}

function firstId<T extends HistoryMessageSource>(item: HistoryViewItem<T>): string {
  return item.type === 'work' ? item.summary.firstMessageId : item.messages[0].id;
}

/** A progress seal can fold into later work; only a delivered answer is a stable cut. */
function isHistoryPageBoundary(row: HistoryMessageSource): boolean {
  if (row.role === 'user' || row.role === 'system') return true;
  const meta = row.agentMeta as { parentUuid?: unknown; turnCompleted?: unknown } | null;
  return row.role === 'assistant' && !meta?.parentUuid && meta?.turnCompleted === true
    && typeof row.content === 'string' && isDeliveryProseText(row.content);
}

/** A suffix must retain the tool headers that establish its parent/result scope. */
function cutsHistoryToolContext(rows: readonly HistoryMessageSource[], start: number, knownScopes?: ReadonlyMap<string, string>): boolean {
  const tools = new Set<string>();
  for (let i = start; i < rows.length; i++) {
    if (rows[i].role !== 'tool_use') continue;
    const id = parseMessageToolUse(rows[i]).toolUseId;
    if (id) tools.add(id);
  }
  for (let i = start; i < rows.length; i++) {
    const row = rows[i];
    const parent = knownScopes ? knownScopes.get(row.id)
      : (row.agentMeta as { parentUuid?: unknown } | null)?.parentUuid;
    if (typeof parent === 'string' && parent && !tools.has(parent)) return true;
    // Before reading the owning call, an orphan result could be a child row.
    // Once scopes are known, ordinary main-task results may paginate normally.
    if (!knownScopes && row.role === 'tool_result' && row.toolUseId && !tools.has(row.toolUseId)) return true;
  }
  return false;
}

/** Legal source cursors keep every deferred child with its owning Agent header. */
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

/** Twenty items is a target; the byte limit still bounds an intact tool span. */
function historyPageStart<T extends HistoryMessageSource>(
  items: readonly HistoryViewItem<T>[], safeStarts: ReadonlySet<string>, measureBytes: boolean,
): number {
  let start = items.length;
  let bytes = 1024;
  for (let index = items.length - 1; index >= 0; index--) {
    if (measureBytes) {
      bytes += Buffer.byteLength(JSON.stringify(items[index]), 'utf8');
      // Preserve the existing single-item delivery exception. A multi-item
      // Agent span may not bypass the page byte budget.
      if (index < items.length - 1 && bytes > HISTORY_VIEW_PAGE_BYTES) break;
    }
    if (!safeStarts.has(firstId(items[index]))) continue;
    start = index;
    if (items.length - index >= HISTORY_VIEW_PAGE_ITEMS) break;
  }
  if (items.length && start === items.length) {
    throwIpcError('UNSUPPORTED_CAPABILITY', 'History page would split tool context');
  }
  return start;
}

export function createHistoryViewReader<T extends HistoryMessageSource>(deps: HistoryViewReaderDependencies<T>) {
  let readRevision = 0;
  const readerEpoch = randomUUID();
  // Only retain scoped headers, never hydrated bodies. Revisions invalidate the
  // cache on DB writes/account changes; live ranges remain uncached.
  const detailRanges = new Map<string, { rows: T[]; bytes: number }>();
  let detailRevision: string | undefined;
  let detailCacheBytes = 0;
  const reader = {
    async page(
      sessionId: string, before?: string, lazyDetails = false, options: HistoryPageOptions = {}, knownRevision?: string,
    ): Promise<HistoryViewPage<T>> {
      const diagnostic = deps.startDiagnosticSpan?.('db.history.page');
      let readWaitMs = 0, projectionMs = 0, hydrationMs = 0, validationMs = 0;
      let readCalls = 0, pageItems = 0, scannedRows = 0, scannedBytes = 0;
      const execute = async (): Promise<HistoryViewPage<T>> => {
      const outlined = lazyDetails && !!deps.outline && !!deps.hydrate;
      const batchSize = outlined ? 1000 : 100;
      const rowBudget = outlined ? MAX_HISTORY_OUTLINE_SCAN_ROWS : MAX_HISTORY_SCAN_ROWS;
      const read = outlined ? deps.outline! : deps.list;
      const outlineRevision = outlined ? `${readerEpoch}:${knownRevision ?? await deps.revision?.(sessionId) ?? ++readRevision}` : undefined;
      const beforeAnchor = before ? await deps.anchor(sessionId, before, outlined) : undefined;
      let cursor = beforeAnchor?.id.startsWith('history-live:') ? undefined : beforeAnchor?.id;
      const chunks: T[][] = [];
      let raw: T[] = [];
      let exhausted = false;
      let items: HistoryViewItem<T>[] = [];
      let live: T[] = [];
      const project = (live: T[]) => {
        const boundary = exhausted ? 0 : raw.findIndex(isHistoryPageBoundary);
        if (boundary < 0) return [];
        // Continue back to the owning headers instead of promoting orphan child
        // rows to the main timeline at a newly introduced delivery boundary.
        if (!exhausted && raw[boundary].role === 'assistant'
          && cutsHistoryToolContext([...raw, ...live], boundary)) return [];
        // A page may start at a sealed answer. Keep that answer as right-hand
        // context when reading the preceding page, or an older progress seal
        // would become the "last answer" and escape its completed work group.
        // Uses the projection's seal, so a cost-stamped interrupted answer still
        // closes its turn when it is the first item of the newer page.
        const context = beforeAnchor?.role === 'assistant' && completesHistoryTurn(beforeAnchor)
          ? beforeAnchor : undefined;
        const projected = projectHistoryView(
          [...raw.slice(boundary), ...live, ...(context ? [context] : [])],
          !before && deps.running(sessionId), lazyDetails,
        );
        return context ? projected.filter((item) => firstId(item) !== context.id) : projected;
      };
      const projectMeasured = (live: T[]) => {
        if (!diagnostic) return project(live);
        const started = performance.now();
        try { return project(live); }
        finally { projectionMs += performance.now() - started; }
      };
      const unavailable = () => throwIpcError('UNSUPPORTED_CAPABILITY', 'History view scan budget exceeded');
      const liveRows = (stored: readonly T[]) => {
        const ids = new Set(stored.map((row) => row.clientId));
        const live: T[] = [];
        let bytes = scannedBytes;
        for (const row of !before ? (deps.live?.(sessionId) ?? []) : []) {
          if (ids.has(row.clientId)) continue;
          bytes += Buffer.byteLength(JSON.stringify(row), 'utf8');
          if (live.length >= MAX_HISTORY_SCAN_ROWS || bytes > MAX_HISTORY_SCAN_BYTES) unavailable();
          live.push(row);
        }
        return live;
      };
      // Scan locally until the *visible* page fills. The oldest open group is
      // withheld until a boundary is known, so a long run is not split per DB batch.
      let cut = false;
      let boundaryRows = 0;
      let settled = false;
      let stale = true;
      const projectAll = () => {
        raw = chunks.slice().reverse().flat();
        live = liveRows(raw);
        options.onLiveRows?.(live.map((row) => row.id));
        items = projectMeasured(live);
        stale = false;
      };
      for (let scan = 0; ; scan++) {
        // Stop at a pageable cut and let nextCursor read the rest: a page of
        // visible items must never cost an unbounded row scan. A group that is
        // still open (no boundary) needs the raw window path instead.
        if (scannedRows >= rowBudget) { cut = true; break; }
        const readStarted = diagnostic ? performance.now() : 0;
        const rows = await read(sessionId, { limit: batchSize, ...(cursor ? { before: cursor } : {}) }, scan > 0);
        if (diagnostic) readWaitMs += performance.now() - readStarted;
        readCalls++;
        for (const row of rows) {
          scannedRows++;
          scannedBytes += Buffer.byteLength(JSON.stringify(row), 'utf8');
          // A batch is appended whole or not at all, so read the cap before the
          // append below; one page stops here and the cursor continues.
          if (scannedRows > rowBudget || scannedBytes > MAX_HISTORY_SCAN_BYTES) { cut = true; break; }
        }
        if (cut) break;
        if (rows.length === 0) {
          // Reaching the start of history moves project()'s cut from the first
          // boundary to row 0, so the snapshot must be rebuilt even though no row
          // was appended; otherwise the oldest work group never comes back.
          exhausted = true;
          stale = true;
          break;
        }
        const next = rows[rows.length - 1].id;
        if (next === cursor) throwIpcError('INTERNAL', 'History cursor did not advance');
        cursor = next;
        chunks.push(rows.slice().reverse());
        stale = true;
        exhausted = rows.length < batchSize;
        const batchBoundaries = rows.reduce((total, row) => total + (isHistoryPageBoundary(row) ? 1 : 0), 0);
        boundaryRows += batchBoundaries;
        // Projecting the whole accumulated window after every batch is quadratic,
        // and a page that needs several batches paid it on the click path.
        // Outline batches hold 1000 rows, so after the first projection they use
        // the boundary count (each boundary row starts an item) as a lower bound
        // and project only at the stop.
        if (!settled) {
          if (!exhausted && boundaryRows === 0) continue;
          projectAll();
          settled = true;
        } else if (outlined && !exhausted) {
          if (boundaryRows < HISTORY_VIEW_PAGE_ITEMS + 1) continue;
          projectAll();
          // A cut that lands inside a tool context projects nothing; the page
          // anchor owns that case, so keep scanning instead of serving a blank.
          if (items.length === 0) {
            boundaryRows = 0;
            continue;
          }
          break;
        } else if (!outlined && !exhausted && batchBoundaries === 0) {
          continue;
        } else {
          projectAll();
        }
        // Large completed groups can fill the byte-limited page well before
        // twenty items. Continuing to scan then only spends the scan budget.
        if (exhausted || items.length >= HISTORY_VIEW_PAGE_ITEMS
          || Buffer.byteLength(JSON.stringify(items), 'utf8') + 1024 >= HISTORY_VIEW_PAGE_BYTES) break;
      }
      // Rows read after the last projection need one more pass; otherwise the
      // settled snapshot is reused as-is.
      if (stale) projectAll();
      if (cut && items.length === 0) unavailable();
      const safeStarts = historyPageSafeStarts([...raw, ...live]);
      if (outlined) {
        // Select by visible objects before reading any hidden payloads. Every
        // hydrated row is rechecked against the current session/rewind epoch.
        const candidate = items.slice(historyPageStart(items, safeStarts, false));
        const ids: string[] = [];
        mapHistoryViewMessages(candidate, (rows) => {
          ids.push(...rows.filter((row) => !row.id.startsWith('history-live:')).map((row) => row.id));
          return rows;
        });
        const hydrateStarted = diagnostic ? performance.now() : 0;
        const hydratedRows = await deps.hydrate!(sessionId, [...new Set(ids)]);
        if (diagnostic) hydrationMs += performance.now() - hydrateStarted;
        const hydrated = new Map(hydratedRows.map((row) => [row.id, row]));
        items.splice(items.length - candidate.length, candidate.length,
          ...mapHistoryViewMessages(candidate, (rows) => rows.map((row) => hydrated.get(row.id) ?? row)));
      }
      if (options.workLines && !before) {
        const rows = [...raw, ...live];
        for (const item of items.filter(isRunningLeafWork)) {
          const start = rows.findIndex((row) => row.id === item.summary.firstMessageId);
          const end = rows.findIndex((row) => row.id === item.summary.lastMessageId);
          try {
            // Repeated reads and empty thoughts are dropped by the projection, so a fixed
            // source tail can yield fewer lines than are visible. Widen from the end until
            // five display lines exist or the group starts, hydrating each row only once.
            const full = new Map<string, T>();
            let lines: HistoryWorkLine[] = [];
            for (let take = WORK_LINE_SOURCE_BATCH; start >= 0 && end >= start; take *= 2) {
              const from = Math.max(start, end + 1 - Math.min(take, MAX_WORK_LINE_SOURCE_ROWS));
              const tail = rows.slice(from, end + 1);
              const missing = outlined ? tail.filter((row) => !row.id.startsWith('history-live:') && !full.has(row.id)) : [];
              if (missing.length) {
                const hydrateStarted = diagnostic ? performance.now() : 0;
                const hydratedRows = await deps.hydrate!(sessionId, missing.map((row) => row.id));
                if (diagnostic) hydrationMs += performance.now() - hydrateStarted;
                for (const row of hydratedRows) full.set(row.id, row);
              }
              lines = projectHistoryWorkLines(tail.map((row) => full.get(row.id) ?? row), true);
              if (lines.length >= HISTORY_WORK_LINE_LIMIT || from === start || take >= MAX_WORK_LINE_SOURCE_ROWS) break;
            }
            item.summary.lines = lines;
          } catch {
            // Lines are a display hint. A range changing mid-read keeps the page usable;
            // the next activity notice recomputes them.
            item.summary.lines = [];
          }
        }
      }
      const fingerprints = options.onShape && !before ? new Map(items.map((item) => [item,
        isRunningLeafWork(item) ? `running:${item.summary.firstMessageId}` : fingerprint(item)])) : undefined;
      if (outlined) {
        // The outline deliberately omits bodies, so it cannot hash their bytes.
        // SQLite change counters also cover edits to hidden bodies without
        // reading them. Unchanged snapshots retain their rendering identities.
        for (const summary of historyWorkSummaries(items)) summary.revision += `:${outlineRevision}`;
      }
      const selected = items.slice(historyPageStart(items, safeStarts, true));
      const hasMore = !exhausted || selected.length < items.length;
      // A clear/rewind during the scan invalidates the whole snapshot, including
      // already-read rows. Never publish a prefix from the previous history epoch.
      // The cursor can also supply grouping context without appearing in raw.
      const anchors = raw.length ? [raw[0].id, raw[raw.length - 1].id] : [];
      if (beforeAnchor) anchors.push(beforeAnchor.id);
      const uniqueAnchors = [...new Set(anchors)];
      // Validation needs membership, not the endpoint bodies. Reuse the same
      // bounded clear/rewind-aware batch validator as detail reads.
      const validationStarted = diagnostic ? performance.now() : 0;
      if (uniqueAnchors.length && deps.validate) await deps.validate(sessionId, uniqueAnchors);
      else await Promise.all(uniqueAnchors.map((id) => deps.anchor(sessionId, id, outlined)));
      if (diagnostic) validationMs += performance.now() - validationStarted;
      if (fingerprints) {
        options.onShape!({
          keys: selected.map((item) => item.key),
          fingerprints: selected.map((item) => fingerprints.get(item)!),
          running: new Map(selected.filter(isRunningLeafWork).map((item) => [item.key, item.summary.revision])),
          ...(outlined ? { revisionSuffix: `:${outlineRevision}` } : {}),
        });
      }
      pageItems = selected.length;
      return { version: 1, items: selected, hasMore,
        nextCursor: hasMore && selected.length ? firstId(selected[0]) : null };
      };
      if (!diagnostic) return execute();
      return diagnostic.run(async () => {
        try {
          const page = await execute();
          diagnostic.end(true, {
            'db.history.read_wait_ms': readWaitMs, 'db.history.projection_ms': projectionMs,
            'db.history.hydration_ms': hydrationMs, 'db.history.validation_ms': validationMs,
            'db.history.read_calls': readCalls, 'db.history.scanned_rows': scannedRows,
            'db.history.scanned_bytes': scannedBytes, 'db.history.page_items': pageItems,
          });
          return page;
        } catch (error) {
          diagnostic.end(false, {
            'db.history.read_calls': readCalls, 'db.history.scanned_rows': scannedRows,
            'db.history.scanned_bytes': scannedBytes,
          });
          throw error;
        }
      });
    },

    async details(sessionId: string, ref: HistoryWorkReference, after?: string): Promise<HistoryDetailPage<T>> {
      const finalize = async (page: HistoryDetailPage<T>): Promise<HistoryDetailPage<T>> => {
        // Like the summary scan, every detail exit must reject a clear/rewind
        // that happened while an earlier DB batch was already collected.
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
            const limit = outlined ? 1000 : 100;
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
          // A write during the scan must not publish a cache for an older epoch.
          if (revision !== undefined && revision === await deps.revision!(sessionId) && revision === detailRevision) {
            const bytes = Buffer.byteLength(JSON.stringify(scoped), 'utf8');
            if (bytes <= MAX_HISTORY_SCAN_BYTES) {
              while (detailRanges.size && (detailRanges.size >= 2 || detailCacheBytes + bytes > MAX_HISTORY_SCAN_BYTES)) {
                const oldest = detailRanges.keys().next().value!;
                detailCacheBytes -= detailRanges.get(oldest)!.bytes;
                detailRanges.delete(oldest);
              }
              // Concurrent requests may have inserted the same range.
              detailCacheBytes -= detailRanges.get(cacheKey)?.bytes ?? 0;
              detailRanges.set(cacheKey, { rows: scoped, bytes }); detailCacheBytes += bytes;
            }
          }
        }
        const candidates = scoped.filter((row) => !cursorAnchor || compareRows(row, cursorAnchor) > 0);
        const collected: T[] = [];
        let bytes = 1024;
        for (let offset = 0; offset < candidates.length; offset += 100) {
          const batch = candidates.slice(offset, offset + 100);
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
  // A task switch can request the same closed page from several surfaces at
  // once. Share in-flight reads, then keep the settled page: the key carries
  // the DB revision, so a cached page stays valid until the next DB write
  // bumps it out of the key space. A running task keeps independent reads:
  // its live rows change without writes.
  const pendingPages = new Map<string, Promise<{ page: HistoryViewPage<T>; shape?: HistoryPageShape }>>();
  const SETTLED_PAGE_MAX_ENTRIES = 8;
  const SETTLED_PAGE_MAX_BYTES = 4 * 1024 * 1024;
  // The world can move while a read is in flight: a cancelled run drops its
  // live-thinking row without a DB write, and a failed task-image restore
  // stays a degraded-but-successful page. Neither bumps the revision, so a
  // settled entry also needs a short TTL and a volatile-row guard.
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
  // Map order follows reads (LRU), while deadlines follow admission. Only
  // inspect the bounded cache when the earliest scheduled deadline arrives.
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
      // Same shared-page semantics as a concurrent in-flight read: callers get
      // one page object per key; the serialization boundary is the caller's.
      const settled = settledPages.get(key);
      if (settled) {
        // The settled cache is only valid while the session stays idle with an
        // empty live source. A run that ended leaves its final row in the live
        // source until the write lands (a failed write keeps it there), and the
        // revision only moves when a write succeeds: serving the settled page
        // then hides the newest message until the TTL expires. Re-read instead.
        const liveNow = (deps.live?.(sessionId) ?? []).length > 0;
        if (performance.now() >= settled.expiresAt || liveNow || deps.running(sessionId)) {
          removeSettledPage(key, settled.bytes);
        } else {
          settledPages.delete(key); settledPages.set(key, settled);
          if (settled.shape) options.onShape?.(settled.shape);
          return settled.page;
        }
      }
      let shared = pendingPages.get(key);
      if (!shared) {
        let shape: HistoryPageShape | undefined;
        // Live rows belong to the run that produced them: a cancelled run drops
        // them without a DB write, so a page holding one must never outlive it.
        // The reader reports the rows it merged, so the wrapper never asks the
        // live source on its own: that read has its own timing meaning.
        let liveIds: readonly string[] = [];
        const promise = reader.page(sessionId, before, lazyDetails, {
          workLines: options.workLines,
          ...(options.onShape ? { onShape: (value: HistoryPageShape) => { shape = value; } } : {}),
          onLiveRows: (ids) => { liveIds = ids; },
        }, revision).then(async (page) => {
          // A live-projected row is volatile wherever it hides: as an unfolded row
          // in `messages`, or as a folded ID kept in a work summary (`liveMessageIds`).
          // Nested work groups keep their own summary, so scan the tree instead of
          // the leaf-only summaries (`historyWorkSummaries` drops those parents).
          // A group projected while the session ran keeps a streaming summary, and
          // a run that started during the read is live again by now: both mean the
          // page is not settled, whatever the revision says.
          const liveIdSet = new Set(liveIds);
          const volatile = hasVolatileItem(page.items, deps.isVolatileItemId, liveIdSet);
          // The key carries the revision read before the page, so a write during
          // the read only makes this entry unreachable — it is never served, and
          // re-reading the revision here would add a query per read.
          if (!volatile && !deps.running(sessionId)) {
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
