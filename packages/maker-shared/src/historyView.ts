import type { HistoryWorkLine } from './historyWorkLines.js';
import type { ProcessMediaRef } from './toolProcessMedia.js';

export const HISTORY_VIEW_VERSION = 1 as const;
export const HISTORY_VIEW_PAGE_ITEMS = 20;
export const HISTORY_VIEW_PAGE_BYTES = 1024 * 1024;
export const HISTORY_DETAIL_PAGE_BYTES = 256 * 1024;

export interface HistoryCacheReceipt { run: string; order: number }
const cacheReceiptRun = `${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
let cacheReceiptOrder = 0;
export function nextHistoryCacheReceipt(): HistoryCacheReceipt {
  return { run: cacheReceiptRun, order: ++cacheReceiptOrder };
}
export function isHistoryCacheReceipt(value: unknown): value is HistoryCacheReceipt {
  const receipt = value as HistoryCacheReceipt | null;
  return !!receipt && typeof receipt.run === 'string' && Number.isSafeInteger(receipt.order) && receipt.order > 0;
}
export function historyCacheReceiptFollows(receipt: unknown, read: unknown, restored = false): boolean {
  if (!isHistoryCacheReceipt(receipt)) return false;
  if (!isHistoryCacheReceipt(read)) return true;
  return receipt.run === read.run ? receipt.order > read.order : restored && receipt.run === cacheReceiptRun;
}

export function isHistoryViewUnavailable(error: unknown): boolean {
  return /CHANNEL_NOT_ALLOWED|UNSUPPORTED_CAPABILITY|not registered|No handler/i.test(String(error));
}

export const HISTORY_VIEW_LIMIT_MESSAGES = {
  'scan-budget': 'History view scan budget exceeded',
  'split-context': 'History page would split tool context',
} as const;
export type HistoryViewLimit = keyof typeof HISTORY_VIEW_LIMIT_MESSAGES;

export function historyViewLimit(error: unknown): HistoryViewLimit | undefined {
  const message = String(error);
  return (Object.keys(HISTORY_VIEW_LIMIT_MESSAGES) as HistoryViewLimit[])
    .find((limit) => message.includes(HISTORY_VIEW_LIMIT_MESSAGES[limit]));
}

export interface HistoryFileArtifact {
  path: string;
  source: 'tool' | 'command';
  createdAt: string;
  toolUseId?: string;
  ready?: boolean;
  exclude?: 'command' | 'all';
}

export interface HistoryPluginCall {
  clientId: string;
  replyToClientId?: string;
  toolName: string;
  toolUseId?: string;
  ghostId: string;
  namespace?: string | null;
  settled: boolean;
}

export interface HistoryMessageSource {
  id: string;
  clientId: string;
  role: string;
  content: unknown;
  createdAt: string;
  rowid?: number;
  cacheReceipt?: HistoryCacheReceipt;
  toolUseId?: string | null;
  agentMeta?: object | null;
  historyArtifacts?: HistoryFileArtifact[];
  historyContentStamp?: string;
}

export interface HistoryWorkReference {
  key: string;
  firstMessageId: string;
  lastMessageId: string;
  firstStoredMessageId?: string;
  lastStoredMessageId?: string;
  liveMessageIds?: string[];
  parentToolUseId?: string;
}

export interface HistoryWorkSummary extends HistoryWorkReference {
  anchorClientId?: string;
  artifacts?: HistoryFileArtifact[];
  pluginCalls?: HistoryPluginCall[];
  images?: ProcessMediaRef[];
  model?: string;
  preview?: HistoryWorkSummary;
  lines?: HistoryWorkLine[];
  startedAtMs: number;
  endedAtMs: number;
  isStreaming: boolean;
  hasRunningTools?: boolean;
  messageCount: number;
  toolCount: number;
  revision: string;
  contentRevision?: string;
}

export function historyDetailRevision(summary: Pick<HistoryWorkSummary, 'revision' | 'contentRevision'>): string {
  return summary.contentRevision ?? summary.revision;
}

export interface DeferredHistoryWork {
  owner?: object;
  key?: string;
  revision?: string;
  timelineBoundaries?: readonly Pick<HistoryWorkSummary, 'lastMessageId' | 'endedAtMs' | 'isStreaming'>[];
  setVisible?(expanded: boolean, preview: boolean): () => void;
  livePreview?: boolean;
  hasRunningTools?: boolean;
  previewComplete?: boolean;
  lines?: readonly HistoryWorkLine[];
  images?: readonly ProcessMediaRef[];
  imageCallIds?: ReadonlySet<string>;
  awaitingDetails?: boolean;
  expanded: boolean;
  loading: boolean;
  failed: boolean;
  toggle(): void;
  retry(): void;
}

export function isFirstHistoryDetailLoad(deferred: Pick<DeferredHistoryWork, 'loading' | 'awaitingDetails'> | undefined): boolean {
  return deferred?.loading === true && deferred.awaitingDetails === true;
}

export type HistoryViewItem<TMessage extends HistoryMessageSource> =
  | { type: 'messages'; key: string; messages: TMessage[]; deferred?: HistoryWorkSummary }
  | { type: 'work'; key: string; summary: HistoryWorkSummary; children?: HistoryViewItem<TMessage>[] };

function forEachHistoryLeaf<T extends HistoryMessageSource>(
  items: readonly HistoryViewItem<T>[], visit: (item: HistoryViewItem<T>) => void,
): void {
  for (const item of items) {
    if (item.type === 'work' && item.children) forEachHistoryLeaf(item.children, visit);
    else visit(item);
  }
}

export function historyViewLeaves<T extends HistoryMessageSource>(items: readonly HistoryViewItem<T>[]): HistoryViewItem<T>[] {
  const leaves: HistoryViewItem<T>[] = [];
  forEachHistoryLeaf(items, item => leaves.push(item));
  return leaves;
}

export function historyWorkSummaries<T extends HistoryMessageSource>(items: readonly HistoryViewItem<T>[]): HistoryWorkSummary[] {
  const summaries: HistoryWorkSummary[] = [];
  forEachHistoryLeaf(items, item => {
    if (item.type === 'work') {
      summaries.push(item.summary);
      if (item.summary.preview) summaries.push(item.summary.preview);
    } else if (item.deferred) summaries.push(item.deferred);
  });
  return summaries;
}

export function mapHistoryViewMessages<T extends HistoryMessageSource, U extends HistoryMessageSource>(
  items: readonly HistoryViewItem<T>[], map: (rows: T[]) => U[],
): HistoryViewItem<U>[] {
  return items.map((item) => item.type === 'messages' ? { ...item, messages: map(item.messages) }
    : { ...item, children: item.children ? mapHistoryViewMessages(item.children, map) : undefined });
}

function settleHistoryWorkSummary(summary: HistoryWorkSummary): HistoryWorkSummary {
  const { hasRunningTools: _dropRunning, ...rest } = summary;
  return {
    ...rest,
    isStreaming: false,
    ...(summary.preview ? { preview: settleHistoryWorkSummary(summary.preview) } : {}),
  };
}

export function settleHistoryMessages<T extends HistoryMessageSource>(rows: readonly T[]): T[] {
  return rows.map((row) => {
    const meta = row.agentMeta as { isStreaming?: unknown; streaming?: unknown } | null | undefined;
    if (meta?.isStreaming !== true && meta?.streaming !== true) return row;
    return { ...row, agentMeta: { ...meta,
      ...(meta.isStreaming === true ? { isStreaming: false } : {}),
      ...(meta.streaming === true ? { streaming: false } : {}),
    } };
  });
}

export function settleHistoryViewItems<T extends HistoryMessageSource>(items: readonly HistoryViewItem<T>[]): HistoryViewItem<T>[] {
  return items.map((item) => item.type === 'messages'
    ? { ...item, messages: settleHistoryMessages(item.messages),
      ...(item.deferred ? { deferred: settleHistoryWorkSummary(item.deferred) } : {}) }
    : { ...item, summary: settleHistoryWorkSummary(item.summary),
      ...(item.children ? { children: settleHistoryViewItems(item.children) } : {}) });
}

export interface HistoryViewPage<TMessage extends HistoryMessageSource> {
  version: typeof HISTORY_VIEW_VERSION;
  items: HistoryViewItem<TMessage>[];
  nextCursor: string | null;
  hasMore: boolean;
}

function historyPrefixBoundary<T extends HistoryMessageSource>(
  page: HistoryViewPage<T>, previous: readonly HistoryViewItem<T>[],
): number {
  const firstSourceId = (item: HistoryViewItem<T> | undefined) => item?.type === 'work'
    ? item.summary.firstMessageId : item?.messages[0]?.id;
  const first = page.items[0];
  if (!first) return -1;
  const sourceId = firstSourceId(first);
  for (let i = 0; i < previous.length; i++) {
    const item = previous[i];
    if (item.key === first.key || (sourceId !== undefined && firstSourceId(item) === sourceId)) return i;
  }
  return -1;
}

export const HISTORY_VIEW_MAX_RETAINED_ITEMS = 400;

export interface RetainHistoryViewPrefixOptions {
  maxRetainedItems?: number;
  dropPrefixBeforeIndex?: number | null;
  pageCursors?: ReadonlyMap<string, string>;
}

function prefixCursorAt<T extends HistoryMessageSource>(
  index: number,
  boundary: number,
  page: HistoryViewPage<T>,
  previousItems: readonly HistoryViewItem<T>[],
  pageCursors?: ReadonlyMap<string, string>,
): string | null {
  if (index === boundary) return page.nextCursor;
  const item = previousItems[index];
  return item ? (pageCursors?.get(item.key) ?? null) : null;
}

export function retainHistoryViewPrefix<T extends HistoryMessageSource>(
  page: HistoryViewPage<T>,
  previous: { items: readonly HistoryViewItem<T>[]; hasMore: boolean; nextCursor: string | null } | null | undefined,
  options?: RetainHistoryViewPrefixOptions,
): HistoryViewPage<T> {
  if (!page.hasMore || !previous?.items.length) return page;
  const boundary = historyPrefixBoundary(page, previous.items);
  if (boundary <= 0) return page;

  const keepAll = (): HistoryViewPage<T> => ({
    ...page,
    items: [...previous.items.slice(0, boundary), ...page.items],
    hasMore: previous.hasMore,
    nextCursor: previous.nextCursor,
  });

  const dropBefore = options?.dropPrefixBeforeIndex;
  if (dropBefore === null) return keepAll();

  let cut = 0;
  if (dropBefore !== undefined) {
    if (dropBefore > 0) {
      const floorLimit = Math.min(boundary, dropBefore);
      for (let index = floorLimit; index >= 1; index -= 1) {
        if (prefixCursorAt(index, boundary, page, previous.items, options?.pageCursors)) {
          cut = index;
          break;
        }
      }
    }
  } else {
    const maxItems = options?.maxRetainedItems;
    const total = boundary + page.items.length;
    if (maxItems !== undefined && maxItems > 0 && total > maxItems) {
      const minDrop = Math.min(boundary, total - maxItems);
      const minRetainedAfterCut = total >= maxItems * 2 ? 0 : Math.floor(maxItems / 2);
      for (let index = minDrop; index <= boundary; index += 1) {
        if (total - index < minRetainedAfterCut) break;
        if (prefixCursorAt(index, boundary, page, previous.items, options?.pageCursors)) {
          cut = index;
          break;
        }
      }
    }
  }

  if (cut <= 0) return keepAll();
  if (cut >= boundary) return page;
  const cursor = prefixCursorAt(cut, boundary, page, previous.items, options?.pageCursors);
  if (!cursor) return keepAll();
  return {
    ...page,
    items: [...previous.items.slice(cut, boundary), ...page.items],
    hasMore: true,
    nextCursor: cursor,
  };
}

export const HISTORY_VIEW_GAP_MAX_PAGES = 4;

export interface ReadContinuousHistoryDiagnostic {
  gapPages: number;
  gapCapped: boolean;
  gapFallbackOnError: boolean;
  gapError?: unknown;
}

export interface ReadContinuousHistoryOptions {
  maxPages?: number;
  fallbackOnError?: boolean;
  onDiagnostic?: (info: ReadContinuousHistoryDiagnostic) => void;
}

export function historyNeedsGapFill<T extends HistoryMessageSource>(
  page: HistoryViewPage<T>,
  previous: { items: readonly HistoryViewItem<T>[]; hasMore: boolean; nextCursor: string | null } | null | undefined,
): boolean {
  if (!previous?.items.length || !page.hasMore) return false;
  if (historyPrefixBoundary(page, previous.items) >= 0) return false;
  const startedAt = (item: HistoryViewItem<T> | undefined) => item?.type === 'work'
    ? item.summary.startedAtMs : Date.parse(item?.messages[0]?.createdAt ?? '');
  return startedAt(page.items[0]) >= startedAt(previous.items[0]);
}

export const HISTORY_EARLIER_WINDOW_LIMIT = 4;

export interface HistoryEarlierWindow<T extends HistoryMessageSource> {
  items: readonly HistoryViewItem<T>[];
  hasMore: boolean;
  nextCursor: string | null;
}

export function stitchHistoryWindows<T extends HistoryMessageSource>(
  page: HistoryViewPage<T>,
  windows: readonly HistoryEarlierWindow<T>[],
): { page: HistoryViewPage<T>; windows: readonly HistoryEarlierWindow<T>[] } {
  let stitched = page;
  for (let index = windows.length - 1; index >= 0; index--) {
    if (historyNeedsGapFill(stitched, windows[index])) return { page: stitched, windows: windows.slice(0, index + 1) };
    stitched = retainHistoryViewPrefix(stitched, windows[index]);
  }
  return { page: stitched, windows: [] };
}

export async function readContinuousHistoryPage<T extends HistoryMessageSource>(
  latest: HistoryViewPage<T>,
  previous: { items: readonly HistoryViewItem<T>[]; hasMore: boolean; nextCursor: string | null } | null | undefined,
  readOlder: (before: string) => Promise<HistoryViewPage<T> | null | undefined>,
  isCurrent: () => boolean,
  options?: ReadContinuousHistoryOptions,
): Promise<HistoryViewPage<T> | null> {
  let page = latest;
  const maxPages = options?.maxPages ?? Number.POSITIVE_INFINITY;
  const seen = new Set<string>();
  const newer: HistoryViewItem<T>[][] = [];
  const keys = new Set<string>();
  const joined = () => {
    if (!newer.length) return page;
    const items = page.items.slice();
    for (let i = newer.length - 1; i >= 0; i--) {
      for (const item of newer[i]) items.push(item);
    }
    return { ...page, items };
  };
  while (isCurrent() && historyNeedsGapFill(page, previous)) {
    if (seen.size >= maxPages) {
      options?.onDiagnostic?.({ gapPages: seen.size, gapCapped: true, gapFallbackOnError: false });
      return isCurrent() ? joined() : null;
    }
    const cursor = page.nextCursor;
    if (!cursor || seen.has(cursor)) {
      const error = new Error('History page cursor did not advance');
      if (options?.fallbackOnError) {
        options.onDiagnostic?.({ gapPages: seen.size, gapCapped: false, gapFallbackOnError: true, gapError: error });
        return isCurrent() ? joined() : null;
      }
      throw error;
    }
    seen.add(cursor);
    let older: HistoryViewPage<T> | null | undefined;
    try {
      older = await readOlder(cursor);
    } catch (error) {
      if (!isCurrent()) return null;
      if (options?.fallbackOnError && !isHistoryViewUnavailable(error)) {
        options.onDiagnostic?.({ gapPages: seen.size, gapCapped: false, gapFallbackOnError: true, gapError: error });
        return joined();
      }
      throw error;
    }
    if (!isCurrent()) return null;
    if (!older) {
      const error = new Error('History page is unavailable while filling a gap');
      if (options?.fallbackOnError) {
        options.onDiagnostic?.({ gapPages: seen.size, gapCapped: false, gapFallbackOnError: true, gapError: error });
        return joined();
      }
      throw error;
    }
    for (const item of page.items) keys.add(item.key);
    const prefix = older.items.filter(item => !keys.has(item.key));
    if (prefix.length) newer.push(page.items);
    page = { ...older, items: prefix.length ? prefix : page.items };
  }
  if (isCurrent() && seen.size > 0) {
    options?.onDiagnostic?.({ gapPages: seen.size, gapCapped: false, gapFallbackOnError: false });
  }
  return isCurrent() ? joined() : null;
}

export interface HistoryWorkPatch {
  version: typeof HISTORY_VIEW_VERSION;
  sessionId: string;
  baseRevision: string;
  item: { type: 'work'; key: string; summary: HistoryWorkSummary };
}

export const HISTORY_WORK_PATCH_CHANNEL = 'maker:history-work-patch';

export interface HistoryDetailPage<TMessage extends HistoryMessageSource> {
  version: typeof HISTORY_VIEW_VERSION;
  messages: TMessage[];
  nextCursor: string | null;
  hasMore: boolean;
}

export async function readHistoryWorkDetails<TMessage extends HistoryMessageSource>(options: {
  readPage(cursor: string | null): Promise<HistoryDetailPage<TMessage>>;
  initialCursor?: string | null;
  isCurrent(): boolean;
  onPage(messages: readonly TMessage[]): void;
}): Promise<void> {
  let cursor: string | null = options.initialCursor ?? null;
  const seen = new Set<string>();
  while (options.isCurrent()) {
    const page = await options.readPage(cursor);
    if (!options.isCurrent()) return;
    options.onPage(page.messages);
    if (!page.hasMore) return;
    if (!page.nextCursor || seen.has(page.nextCursor)) {
      throw new Error('History detail cursor did not advance');
    }
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
}
