import type { RemoteMessage, RemoteSession } from '@/session/types';

export const MESSAGE_PAGE_SIZE = 80;
export const MESSAGE_FETCH_PAGE_SIZE = 20;
export const MESSAGE_PAGE_RETRY_LIMITS = [MESSAGE_FETCH_PAGE_SIZE, 10, 5, 1] as const;

export function latestMessageCursor(messages: readonly RemoteMessage[]): string | null {
  let latest: RemoteMessage | null = null;
  for (const message of messages) {
    if (!isHostMessageRow(message)) continue;
    if (!latest || compareMessageOrder(message, latest) > 0) latest = message;
  }
  return latest?.id ?? null;
}

export function oldestMessageCursor(messages: readonly RemoteMessage[]): string | null {
  let oldest: RemoteMessage | null = null;
  for (const message of messages) {
    if (!isHostMessageRow(message)) continue;
    if (!oldest || compareMessageOrder(message, oldest) < 0) {
      oldest = message;
    }
  }
  return oldest?.id ?? null;
}

export function projectLoadedMessageWindow(
  messages: readonly RemoteMessage[],
): readonly RemoteMessage[] {
  let firstHostIndex = -1;
  let lastHostIndex = -1;
  for (let index = 0; index < messages.length; index += 1) {
    if (!isHostMessageRow(messages[index])) continue;
    if (firstHostIndex < 0) firstHostIndex = index;
    lastHostIndex = index;
  }
  if (firstHostIndex < 0) {
    let changed = false;
    const projected: RemoteMessage[] = [];
    for (const message of messages) {
      const previous = projected.at(-1);
      if (isLocalCompactCard(message) && previous && isLocalCompactCard(previous)) {
        projected[projected.length - 1] = message;
        changed = true;
        continue;
      }
      projected.push(message);
    }
    return changed ? projected : messages;
  }

  let latestDetachedTailCompactIndex = -1;
  for (let index = lastHostIndex + 1; index < messages.length; index += 1) {
    if (isLocalCompactCard(messages[index])) latestDetachedTailCompactIndex = index;
  }

  let changed = false;
  const projected: RemoteMessage[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    const localCompact = isLocalCompactCard(message);
    const detachedPrefix = localCompact && index < firstHostIndex;
    const staleDetachedTail = localCompact
      && index > lastHostIndex
      && index !== latestDetachedTailCompactIndex;
    if (detachedPrefix || staleDetachedTail) {
      changed = true;
      continue;
    }
    const previous = projected.at(-1);
    if (isLocalCompactCard(message) && previous && isLocalCompactCard(previous)) {
      projected[projected.length - 1] = message;
      changed = true;
      continue;
    }
    projected.push(message);
  }
  return changed ? projected : messages;
}

export interface LoadedMessageWindowProjection {
  changedIndexes: ReadonlySet<number>;
  projected: readonly RemoteMessage[];
  source: readonly RemoteMessage[];
  sourceToProjectedIndex: Int32Array | null;
  structureToken: object;
}

export function projectLoadedMessageWindowIncrementally(input: {
  changedIndexes: ReadonlySet<number>;
  messages: readonly RemoteMessage[];
  previous?: LoadedMessageWindowProjection | null;
  structureToken: object;
}): LoadedMessageWindowProjection {
  const { changedIndexes, messages, previous, structureToken } = input;
  const sameStructure = previous?.structureToken === structureToken
    && previous.source.length === messages.length;
  let projected: readonly RemoteMessage[];
  let sourceToProjectedIndex: Int32Array | null;
  if (sameStructure && messages === previous.source) {
    projected = previous.projected;
    sourceToProjectedIndex = previous.sourceToProjectedIndex;
  } else if (sameStructure && previous.projected === previous.source) {
    projected = messages;
    sourceToProjectedIndex = null;
  } else if (
    sameStructure
    && previous.sourceToProjectedIndex?.length === messages.length
  ) {
    let patched: RemoteMessage[] | null = null;
    for (const sourceIndex of changedIndexes) {
      const projectedIndex = previous.sourceToProjectedIndex[sourceIndex] ?? -1;
      if (projectedIndex < 0) continue;
      const nextMessage = messages[sourceIndex];
      if (!nextMessage || previous.projected[projectedIndex] === nextMessage) continue;
      patched ??= [...previous.projected];
      patched[projectedIndex] = nextMessage;
    }
    projected = patched ?? previous.projected;
    sourceToProjectedIndex = previous.sourceToProjectedIndex;
  } else {
    projected = projectLoadedMessageWindow(messages);
    if (projected === messages) {
      sourceToProjectedIndex = null;
    } else {
      sourceToProjectedIndex = new Int32Array(messages.length);
      sourceToProjectedIndex.fill(-1);
      let projectedIndex = 0;
      for (let sourceIndex = 0; sourceIndex < messages.length; sourceIndex += 1) {
        if (messages[sourceIndex] !== projected[projectedIndex]) continue;
        sourceToProjectedIndex[sourceIndex] = projectedIndex;
        projectedIndex += 1;
      }
    }
  }
  const projectedChangedIndexes = sourceToProjectedIndex
    ? mapChangedIndexesToProjection(changedIndexes, sourceToProjectedIndex)
    : changedIndexes;
  return {
    changedIndexes: projectedChangedIndexes,
    projected,
    source: messages,
    sourceToProjectedIndex,
    structureToken,
  };
}

function mapChangedIndexesToProjection(
  changedIndexes: ReadonlySet<number>,
  sourceToProjectedIndex: Int32Array,
): ReadonlySet<number> {
  const projectedIndexes = new Set<number>();
  for (const sourceIndex of changedIndexes) {
    const projectedIndex = sourceToProjectedIndex[sourceIndex] ?? -1;
    if (projectedIndex >= 0) projectedIndexes.add(projectedIndex);
  }
  return projectedIndexes;
}

export function hasMoreOlderMessages(page: readonly RemoteMessage[], pageSize = MESSAGE_PAGE_SIZE): boolean {
  if (page.length >= pageSize) return true;
  return page.some((m) => m.agentMeta?.remoteRowsTrimmed === true);
}

export interface MessagePageRetryResult {
  messages: RemoteMessage[];
  limit: number;
  reducedByPayloadTooLarge: boolean;
  moreBeyondWindow?: boolean;
}

export async function listMessagesWithPayloadRetry(
  listMessages: (limit: number) => Promise<RemoteMessage[]>,
  limits: readonly number[] = MESSAGE_PAGE_RETRY_LIMITS,
): Promise<MessagePageRetryResult> {
  let lastPayloadError: unknown = null;
  for (let index = 0; index < limits.length; index += 1) {
    const limit = limits[index];
    try {
      const messages = await listMessages(limit);
      return {
        messages: Array.isArray(messages) ? messages : [],
        limit,
        reducedByPayloadTooLarge: index > 0,
      };
    } catch (err) {
      if (!isPayloadTooLargeError(err)) throw err;
      lastPayloadError = err;
    }
  }
  if (lastPayloadError instanceof Error) throw lastPayloadError;
  throw new Error(String(lastPayloadError ?? 'message page payload too large'));
}

export function shouldKeepOlderMessagesAffordance(page: MessagePageRetryResult): boolean {
  if (page.messages.length === 0) return false;
  if (page.moreBeyondWindow !== undefined) return page.moreBeyondWindow;
  return page.reducedByPayloadTooLarge || hasMoreOlderMessages(page.messages, page.limit);
}

export const LATEST_WINDOW_BRIDGE_MAX_PAGES = 20;

export async function bridgeLatestMessagePage(
  latest: MessagePageRetryResult,
  options: {
    needsBridge: (messages: readonly RemoteMessage[], moreBeyondWindow: boolean) => boolean;
    readBefore: (before: string) => Promise<MessagePageRetryResult>;
    isCurrent: () => boolean;
    maxPages?: number;
  },
): Promise<MessagePageRetryResult> {
  let messages = latest.messages;
  let moreBeyondWindow = shouldKeepOlderMessagesAffordance(latest);
  let pages = 0;
  while (
    pages < (options.maxPages ?? LATEST_WINDOW_BRIDGE_MAX_PAGES)
    && moreBeyondWindow
    && options.isCurrent()
    && options.needsBridge(messages, moreBeyondWindow)
  ) {
    const before = oldestMessageCursor(messages);
    if (!before) break;
    const older = await options.readBefore(before);
    pages += 1;
    const known = new Set(messages.map((message) => message.id));
    messages = [...older.messages.filter((message) => !known.has(message.id)), ...messages];
    moreBeyondWindow = shouldKeepOlderMessagesAffordance(older);
    if (older.messages.length === 0) break;
  }
  return pages === 0 ? latest : { ...latest, messages, moreBeyondWindow };
}

type SessionMessageVersion = Pick<RemoteSession, '_count' | 'updatedAt'>;

export function shouldRefreshLatestMessageWindowOnReopen(input: {
  freshSession: SessionMessageVersion;
  messageWindowSynced: boolean;
  storedSession: SessionMessageVersion | null | undefined;
}): boolean {
  const updatedAtChanged = (input.storedSession?.updatedAt ?? '') !== input.freshSession.updatedAt;
  const freshCount = input.freshSession._count?.messages;
  const storedCount = input.storedSession?._count?.messages;
  const countChanged = typeof freshCount === 'number'
    && typeof storedCount === 'number'
    && freshCount !== storedCount;
  return updatedAtChanged || countChanged || !input.messageWindowSynced;
}

export function hasOlderMessagesAfterReopen(
  totalCount: number | undefined,
  loadedMessages: readonly RemoteMessage[],
  pageSize = MESSAGE_PAGE_SIZE,
): boolean {
  const loadedReal = countRealMessages(loadedMessages);
  if (loadedReal === 0) return false;
  if (typeof totalCount === 'number' && Number.isFinite(totalCount)) {
    return totalCount > loadedReal;
  }
  return loadedReal >= pageSize;
}

export function hasOlderMessagesByServerCount(
  totalCount: number | undefined,
  loadedMessages: readonly RemoteMessage[],
): boolean {
  if (typeof totalCount !== 'number' || !Number.isFinite(totalCount)) return false;
  return totalCount > countRealMessages(loadedMessages);
}

function countRealMessages(messages: readonly RemoteMessage[]): number {
  let count = 0;
  for (const message of messages) {
    if (!isHostMessageRow(message)) continue;
    count += 1;
  }
  return count;
}

export function isHostMessageRow(message: RemoteMessage): boolean {
  if (!message.id || message.id.startsWith('mobile-system-')) return false;
  return !message.id.startsWith('mobile-stream-')
    && !message.clientId.startsWith('mobile-stream-');
}

function isLocalCompactCard(message: RemoteMessage): boolean {
  return message.systemCardType === 'compact'
    && message.id.startsWith('mobile-system-compact:');
}

export function isPayloadTooLargeError(error: unknown): boolean {
  const code = typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code?: unknown }).code ?? '')
    : '';
  const message = error instanceof Error ? error.message : String(error);
  return code === 'PAYLOAD_TOO_LARGE' || message.includes('PAYLOAD_TOO_LARGE') || /frame exceeds \d+ bytes/i.test(message);
}

export function incrementalMessagePageNeedsFallback(input: {
  page: MessagePageRetryResult;
  totalCount?: number;
  previousTotalCount?: number;
  afterMessage?: RemoteMessage | null;
}): boolean {
  const { page, totalCount, previousTotalCount, afterMessage } = input;
  if (page.reducedByPayloadTooLarge) return true;
  if (
    afterMessage
    && page.messages.some((message) => compareMessageOrder(message, afterMessage) <= 0)
  ) {
    return true;
  }
  if (page.messages.length >= page.limit) return true;
  if (
    typeof totalCount === 'number'
    && Number.isFinite(totalCount)
    && typeof previousTotalCount === 'number'
    && Number.isFinite(previousTotalCount)
  ) {
    const expectedNewRows = totalCount - previousTotalCount;
    return expectedNewRows < 0 || page.messages.length !== expectedNewRows;
  }
  return false;
}

export interface CompleteIncrementalMessageCollectionInput {
  initialPage: MessagePageRetryResult;
  afterMessage: RemoteMessage;
  fetchAfter: (after: string) => Promise<MessagePageRetryResult>;
  fetchLatest: () => Promise<MessagePageRetryResult>;
  fetchBefore: (before: string) => Promise<MessagePageRetryResult>;
  maxPages?: number;
}

export async function collectCompleteIncrementalMessages(
  input: CompleteIncrementalMessageCollectionInput,
): Promise<RemoteMessage[] | null> {
  const maxPages = input.maxPages ?? 256;
  const anchor = input.afterMessage;
  const collected = new Map<string, RemoteMessage>();
  const addRowsAfterAnchor = (rows: readonly RemoteMessage[]): boolean => {
    let valid = true;
    for (const message of rows) {
      if (compareMessageOrder(message, anchor) <= 0) {
        valid = false;
        continue;
      }
      const key = message.id || message.clientId;
      if (key) collected.set(key, message);
    }
    return valid;
  };
  const anchorKey = anchor.id || anchor.clientId;
  const containsAnchor = (rows: readonly RemoteMessage[]): boolean =>
    Boolean(anchorKey) && rows.some((message) =>
      (message.id || message.clientId) === anchorKey);
  const ordered = (): RemoteMessage[] => [...collected.values()].sort(compareMessageOrder);
  const hasTrimmedRows = (page: MessagePageRetryResult): boolean =>
    page.messages.some((message) => message.agentMeta?.remoteRowsTrimmed === true);
  let page = input.initialPage;
  let forwardValid = addRowsAfterAnchor(page.messages);
  let cursor = latestMessageCursor(page.messages);
  let forwardComplete = false;
  for (let pageIndex = 0; forwardValid && pageIndex < maxPages; pageIndex += 1) {
    if (!cursor) break;
    if (
      page.messages.length < page.limit
      && !page.reducedByPayloadTooLarge
      && !hasTrimmedRows(page)
    ) {
      forwardComplete = true;
      break;
    }

    const next = await input.fetchAfter(cursor);
    if (next.messages.length === 0) {
      if (pageIndex > 0) forwardComplete = true;
      else forwardValid = false;
      break;
    }
    const nextCursor = latestMessageCursor(next.messages);
    if (!nextCursor || nextCursor === cursor) {
      forwardValid = false;
      break;
    }
    forwardValid = addRowsAfterAnchor(next.messages);
    page = next;
    cursor = nextCursor;
  }
  if (forwardValid && forwardComplete) return ordered();
  if (forwardValid) return null;

  collected.clear();
  page = await input.fetchLatest();
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const reachedAnchor = containsAnchor(page.messages);
    const crossedAnchor = !addRowsAfterAnchor(page.messages);
    if (reachedAnchor) return ordered();
    if (crossedAnchor) return null;
    if (
      page.messages.length < page.limit
      && !page.reducedByPayloadTooLarge
      && !hasTrimmedRows(page)
    ) return null;
    const before = oldestMessageCursor(page.messages);
    if (!before) return null;
    page = await input.fetchBefore(before);
    if (page.messages.length === 0) return null;
  }
  return null;
}

const UTC_MILLISECOND_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function isUtcMillisecondTimestamp(value: unknown): boolean {
  return typeof value === 'string' && value.length === 24 && UTC_MILLISECOND_TIMESTAMP.test(value);
}

export function compareCreatedAt(a: string, b: string): number {
  if (a === b) return 0;
  if (isUtcMillisecondTimestamp(a) && isUtcMillisecondTimestamp(b)) return a < b ? -1 : 1;
  return a.localeCompare(b);
}

function hasFiniteRowid(message: RemoteMessage): message is RemoteMessage & { rowid: number } {
  return typeof message.rowid === 'number' && Number.isFinite(message.rowid);
}

export function messagesAreOrdered(list: readonly RemoteMessage[]): boolean {
  let previousTime = '';
  let sameTimeRowid: number | undefined;
  for (let index = 0; index < list.length; index += 1) {
    const row = list[index]!;
    if (!isUtcMillisecondTimestamp(row.createdAt) || row.createdAt < previousTime) return false;
    if (row.createdAt !== previousTime) sameTimeRowid = undefined;
    previousTime = row.createdAt;
    if (!hasFiniteRowid(row)) continue;
    if (sameTimeRowid !== undefined && row.rowid < sameTimeRowid) return false;
    sameTimeRowid = row.rowid;
  }
  return true;
}

export function orderMessages(list: readonly RemoteMessage[]): RemoteMessage[] {
  const copy = [...list];
  return messagesAreOrdered(copy) ? copy : copy.sort(compareMessageOrder);
}

export function messageFitsOrderedList(
  orderedList: readonly RemoteMessage[],
  index: number,
  message: RemoteMessage,
): boolean {
  if (!isUtcMillisecondTimestamp(message.createdAt)) return false;
  for (let before = index - 1; before >= 0; before -= 1) {
    const order = compareMessageOrder(orderedList[before]!, message);
    if (order > 0) return false;
    if (order < 0) break;
  }
  for (let after = index + 1; after < orderedList.length; after += 1) {
    const order = compareMessageOrder(message, orderedList[after]!);
    if (order > 0) return false;
    if (order < 0) break;
  }
  return true;
}

export function tailOrderKeepsListOrdered(tailOrder: number, message: RemoteMessage): boolean {
  return isUtcMillisecondTimestamp(message.createdAt)
    && (tailOrder < 0 || (tailOrder === 0 && !hasFiniteRowid(message)));
}

export function compareMessageOrder(a: RemoteMessage, b: RemoteMessage): number {
  const byTime = compareCreatedAt(a.createdAt, b.createdAt);
  if (byTime !== 0) return byTime;
  if (
    typeof a.rowid === 'number'
    && Number.isFinite(a.rowid)
    && typeof b.rowid === 'number'
    && Number.isFinite(b.rowid)
    && a.rowid !== b.rowid
  ) return a.rowid - b.rowid;
  return 0;
}

export function clampLiveRowCreatedAt(
  deviceNowIso: string,
  latestExistingCreatedAt: string | undefined,
): string {
  if (!latestExistingCreatedAt) return deviceNowIso;
  return latestExistingCreatedAt;
}
