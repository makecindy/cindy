import type { ChatMessage } from '@/hooks/useCCAgentChat';
import { isRealAutomationOrigin } from '@/lib/messageAutomationOrigin';
import { classifyAskUserCard, queuedAsyncQuestionReplyRequestId } from '@cindy/maker-shared/interaction';
import { stripGoalVerdictBlock } from '@cindy/maker-shared/goal-verdict';
import {
  answeredQuestionPreview,
  clipPreviewText,
  isOwnQuestion,
  NAV_RAIL_PROMPT_MAX_CHARS,
  promptPreviewLine,
  parseOrcaCommunicationContent,
  resolveUserDisplayText,
} from '@cindy/maker-shared/message-search';
import {
  NAV_RAIL_EXCERPT_MAX_CHARS,
  normalizeExcerpt,
  type NavRailEntry,
} from '../../../shared/messageNavIndex';
export { NAV_RAIL_PROMPT_MAX_CHARS, clipPreviewText, promptPreviewLine } from '@cindy/maker-shared/message-search';
export { NAV_RAIL_EXCERPT_MAX_CHARS, normalizeExcerpt, type NavRailEntry };

export const NAV_RAIL_MIN_ENTRIES = 4;

export const NAV_RAIL_JUMP_TOP_OFFSET_PX = 12;

export const NAV_RAIL_ACTIVE_FUDGE_PX = 40;

export const NAV_RAIL_BACKFILL_TARGET_ENTRIES = 8;

export const NAV_RAIL_BACKFILL_MAX_ROUNDS = 3;

export function shouldBackfillForNavRail(input: {
  entryCount: number;
  hasMoreMessages: boolean;
  isLoadingMore: boolean;
  rounds: number;
}): boolean {
  if (!input.hasMoreMessages || input.isLoadingMore) return false;
  if (input.rounds >= NAV_RAIL_BACKFILL_MAX_ROUNDS) return false;
  return input.entryCount < NAV_RAIL_BACKFILL_TARGET_ENTRIES;
}

export function shouldFetchFullNavIndex(input: {
  navRailEnabled: boolean;
  simplifiedBotConversation: boolean;
  sessionId?: string;
  historyLoaded: boolean;
  hasUnloadedHistory: boolean;
}): boolean {
  return (
    input.navRailEnabled &&
    !input.simplifiedBotConversation &&
    Boolean(input.sessionId) &&
    input.historyLoaded &&
    input.hasUnloadedHistory
  );
}

export const NAV_RAIL_MIN_GUTTER_PX = 44;

export const NAV_RAIL_TICK_PITCH_PX = 9;

export const NAV_RAIL_MAX_TICKS = 50;

export const NAV_RAIL_MIN_AVAIL_HEIGHT_PX = NAV_RAIL_MIN_ENTRIES * NAV_RAIL_TICK_PITCH_PX;

export const NAV_RAIL_MAX_HEIGHT_RATIO = 0.7;

export interface NavRailScrollLayout {
  pitchPx: number;
  totalHeightPx: number;
  maxHeightPx: number;
  scrollable: boolean;
}

export function planNavRailScrollLayout(
  entryCount: number,
  availableHeightPx: number,
): NavRailScrollLayout {
  const pitchPx = NAV_RAIL_TICK_PITCH_PX;
  const totalHeightPx = Math.max(0, entryCount) * pitchPx;
  const maxHeightPx =
    availableHeightPx <= 0
      ? 0
      : Math.min(
          availableHeightPx,
          Math.max(
            NAV_RAIL_MIN_AVAIL_HEIGHT_PX,
            Math.floor(availableHeightPx * NAV_RAIL_MAX_HEIGHT_RATIO),
          ),
        );
  return {
    pitchPx,
    totalHeightPx,
    maxHeightPx,
    scrollable: maxHeightPx > 0 && totalHeightPx > maxHeightPx,
  };
}

function navEntryAnswerRequestId(entry: NavRailEntry): string | undefined {
  return entry.answerRequestId ?? queuedAsyncQuestionReplyRequestId(entry.id) ?? undefined;
}

function navEntryTimestampMs(entry: NavRailEntry): number {
  const raw = entry.sender.createdAt;
  if (!raw) return Number.NaN;
  return Date.parse(raw);
}

interface PositionedNavEntry {
  entry: NavRailEntry;
  timestampMs: number;
  anchorBeforePrimaryIdx: number;
}

function mergeChronologicalNavEntries(
  primary: readonly NavRailEntry[],
  secondary: readonly NavRailEntry[],
  preferSecondaryOnMatch: boolean,
): NavRailEntry[] {
  const secondaryById = new Map<string, NavRailEntry>();
  const secondaryVisibleReplyRequestIds = new Set<string>();
  for (const entry of secondary) {
    secondaryById.set(entry.id, entry);
    const queuedRequestId = queuedAsyncQuestionReplyRequestId(entry.id);
    if (queuedRequestId) secondaryVisibleReplyRequestIds.add(queuedRequestId);
  }

  const base: NavRailEntry[] = [];
  const baseIndexById = new Map<string, number>();
  const seenIds = new Set<string>();
  const seenAnswerRequestIds = new Set<string>();
  for (const entry of primary) {
    const answerRequestId = navEntryAnswerRequestId(entry);
    if (
      answerRequestId &&
      !queuedAsyncQuestionReplyRequestId(entry.id) &&
      secondaryVisibleReplyRequestIds.has(answerRequestId)
    ) {
      continue;
    }
    const resolved = preferSecondaryOnMatch ? (secondaryById.get(entry.id) ?? entry) : entry;
    baseIndexById.set(entry.id, base.length);
    seenIds.add(entry.id);
    if (answerRequestId) seenAnswerRequestIds.add(answerRequestId);
    base.push(resolved);
  }

  const nextMatchedBaseIdx = new Array<number>(secondary.length).fill(base.length);
  let nextAnchor = base.length;
  for (let i = secondary.length - 1; i >= 0; i--) {
    const matched = baseIndexById.get(secondary[i].id);
    if (matched !== undefined) {
      nextAnchor = matched;
    }
    nextMatchedBaseIdx[i] = nextAnchor;
  }

  const additions: PositionedNavEntry[] = [];
  for (let i = 0; i < secondary.length; i++) {
    const entry = secondary[i];
    const answerRequestId = navEntryAnswerRequestId(entry);
    if (seenIds.has(entry.id)) continue;
    if (answerRequestId && seenAnswerRequestIds.has(answerRequestId)) continue;
    seenIds.add(entry.id);
    if (answerRequestId) seenAnswerRequestIds.add(answerRequestId);
    additions.push({
      entry,
      timestampMs: navEntryTimestampMs(entry),
      anchorBeforePrimaryIdx: nextMatchedBaseIdx[i],
    });
  }

  if (additions.length === 0) return base;
  if (base.length === 0) return additions.map((item) => item.entry);

  const baseTimestamps = base.map(navEntryTimestampMs);
  const merged: NavRailEntry[] = [];
  let i = 0;
  let j = 0;
  while (i < base.length && j < additions.length) {
    const baseMs = baseTimestamps[i];
    const add = additions[j];
    const takeAddition =
      !Number.isNaN(add.timestampMs) && !Number.isNaN(baseMs)
        ? add.timestampMs < baseMs
        : i >= add.anchorBeforePrimaryIdx;
    if (takeAddition) {
      merged.push(add.entry);
      j += 1;
    } else {
      merged.push(base[i]);
      i += 1;
    }
  }
  while (i < base.length) {
    merged.push(base[i]);
    i += 1;
  }
  while (j < additions.length) {
    merged.push(additions[j].entry);
    j += 1;
  }
  return merged;
}

export function prependOlderNavIndexPage(
  olderEntries: readonly NavRailEntry[],
  existingEntries: readonly NavRailEntry[] | null,
): NavRailEntry[] {
  if (!existingEntries || existingEntries.length === 0) return [...olderEntries];
  if (olderEntries.length === 0) return [...existingEntries];
  return mergeChronologicalNavEntries(olderEntries, existingEntries, true);
}

export function mergeNavRailEntries(
  indexedEntries: readonly NavRailEntry[] | null,
  loadedEntries: readonly NavRailEntry[],
  hasUnloadedHistory: boolean,
): NavRailEntry[] {
  if (!indexedEntries) return loadedEntries as NavRailEntry[];
  if (!hasUnloadedHistory) return loadedEntries as NavRailEntry[];
  if (indexedEntries.length === 0) return loadedEntries as NavRailEntry[];
  return mergeChronologicalNavEntries(indexedEntries, loadedEntries, true);
}

export function collectDroppedUnindexedNavRailEntries(
  indexedEntries: readonly NavRailEntry[] | null,
  prevLoadedEntries: readonly NavRailEntry[],
  currentLoadedEntries: readonly NavRailEntry[],
  removedIds?: ReadonlySet<string>,
): NavRailEntry[] {
  if (prevLoadedEntries.length === 0) return [];
  const currentIds = new Set<string>();
  const currentAnswerRequestIds = new Set<string>();
  for (const entry of currentLoadedEntries) {
    currentIds.add(entry.id);
    const answerRequestId = navEntryAnswerRequestId(entry);
    if (answerRequestId) currentAnswerRequestIds.add(answerRequestId);
  }
  const indexedIds = indexedEntries ? new Set<string>() : null;
  const indexedAnswerRequestIds = indexedEntries ? new Set<string>() : null;
  if (indexedEntries && indexedIds && indexedAnswerRequestIds) {
    for (const entry of indexedEntries) {
      indexedIds.add(entry.id);
      const answerRequestId = navEntryAnswerRequestId(entry);
      if (answerRequestId) indexedAnswerRequestIds.add(answerRequestId);
    }
  }
  const dropped: NavRailEntry[] = [];
  for (const entry of prevLoadedEntries) {
    if (currentIds.has(entry.id)) continue;
    if (removedIds?.has(entry.id)) continue;
    if (indexedIds?.has(entry.id)) continue;
    const answerRequestId = navEntryAnswerRequestId(entry);
    if (
      answerRequestId &&
      (currentAnswerRequestIds.has(answerRequestId) ||
        indexedAnswerRequestIds?.has(answerRequestId))
    ) {
      continue;
    }
    dropped.push(entry);
  }
  return dropped;
}

export function appendDroppedNavRailEntries(
  indexedEntries: readonly NavRailEntry[] | null,
  droppedEntries: readonly NavRailEntry[],
): NavRailEntry[] | null {
  if (!indexedEntries || droppedEntries.length === 0) {
    return indexedEntries as NavRailEntry[] | null;
  }
  const next = mergeChronologicalNavEntries(indexedEntries, droppedEntries, false);
  if (
    next.length === indexedEntries.length &&
    next.every((entry, idx) => entry === indexedEntries[idx])
  ) {
    return indexedEntries as NavRailEntry[];
  }
  return next;
}

export interface MountedNavAnchor {
  index: number;
  top: number;
}

export function pickActiveNavIdFromMounted(
  ids: ReadonlyArray<string>,
  thresholdTop: number,
  mounted: readonly MountedNavAnchor[],
): string | null {
  if (ids.length === 0 || mounted.length === 0) return null;
  let found: number | null = null;
  for (const item of mounted) {
    if (item.top <= thresholdTop) {
      found = item.index;
    } else {
      break;
    }
  }
  if (found !== null) return ids[found] ?? null;
  const firstIndex = mounted[0].index;
  return ids[firstIndex > 0 ? firstIndex - 1 : 0] ?? null;
}

export function pickVisibleNavRangeFromMounted(
  ids: ReadonlyArray<string>,
  viewTop: number,
  viewBottom: number,
  mounted: readonly MountedNavAnchor[],
): NavRailVisibleRange | null {
  if (ids.length === 0 || mounted.length === 0) return null;
  let endIndex = -1;
  for (const item of mounted) {
    if (item.top < viewBottom) {
      endIndex = item.index;
    } else {
      break;
    }
  }
  const firstMountedIndex = mounted[0].index;
  if (endIndex < 0) {
    if (firstMountedIndex > 0) {
      const prev = firstMountedIndex - 1;
      return { startIndex: prev, endIndex: prev };
    }
    return null;
  }
  let startIndex = -1;
  for (const item of mounted) {
    if (item.top <= viewTop) {
      startIndex = item.index;
    } else {
      break;
    }
  }
  const resolvedStart =
    startIndex >= 0 ? startIndex : firstMountedIndex > 0 ? firstMountedIndex - 1 : 0;
  return { startIndex: Math.min(endIndex, resolvedStart), endIndex };
}

export function isCollapsedAutomationUserMessage(
  message: Pick<ChatMessage, 'automationOrigin' | 'hookSource' | 'content'>,
  orca?: ReturnType<typeof parseOrcaCommunicationContent>,
): boolean {
  if (!isRealAutomationOrigin(message.automationOrigin) || message.hookSource) return false;
  const parsed = orca === undefined ? parseOrcaCommunicationContent(message.content) : orca;
  return !parsed;
}

export function collectPrevUserMessageTargets(
  items: readonly { type: string; message?: ChatMessage }[],
): { userMessageIds: string[]; previewById: Map<string, string> } {
  const userMessageIds: string[] = [];
  const previewById = new Map<string, string>();
  for (const item of items) {
    if (item.type !== 'message' || !item.message || item.message.role !== 'user') continue;
    if (item.message.isSyntheticTrigger || isCollapsedAutomationUserMessage(item.message)) continue;
    userMessageIds.push(item.message.clientId);
    previewById.set(item.message.clientId, resolveUserDisplayText(item.message));
  }
  return { userMessageIds, previewById };
}

export function deriveNavRailEntries(messages: readonly ChatMessage[]): NavRailEntry[] {
  const visibleReplies = new Map<string, string>();
  for (const message of messages) {
    if (
      message.role !== 'user' ||
      message.delivery === 'steer' ||
      message.isSyntheticTrigger ||
      message.systemCardType ||
      isCollapsedAutomationUserMessage(message)
    ) {
      continue;
    }
    const requestId = queuedAsyncQuestionReplyRequestId(message.clientId);
    if (requestId && !visibleReplies.has(requestId)) visibleReplies.set(requestId, message.clientId);
  }

  const entries: NavRailEntry[] = [];
  const addedCards = new Set<string>();
  let lastOwnsAnswers = false;
  let lastExcerptSealed = false;
  let pendingAnswers: ChatMessage[] = [];
  let committedExcerpt: string | null = null;

  const excerptFromPending = (): string | null => {
    for (let i = pendingAnswers.length - 1; i >= 0; i--) {
      const excerpt = normalizeExcerpt(stripGoalVerdictBlock(pendingAnswers[i].content));
      if (excerpt) return excerpt;
    }
    return null;
  };

  const commitPendingIfAny = () => {
    const excerpt = excerptFromPending();
    if (excerpt) committedExcerpt = excerpt;
    pendingAnswers = [];
  };

  const applyToLastEntry = () => {
    const last = entries[entries.length - 1];
    if (last) {
      const live = lastExcerptSealed ? null : excerptFromPending();
      const excerpt = live ?? committedExcerpt;
      if (excerpt) last.answerExcerpt = excerpt;
    }
    pendingAnswers = [];
    committedExcerpt = null;
  };

  const closeAnswerTurn = () => {
    applyToLastEntry();
    lastOwnsAnswers = false;
    lastExcerptSealed = false;
  };

  for (const m of messages) {
    if (m.role === 'ask_user' && m.askUserStatus === 'answered') {
      const requestId = m.askUserRequestId;
      if (requestId && (visibleReplies.has(requestId) || addedCards.has(requestId))) continue;
      const answer = answeredQuestionPreview(classifyAskUserCard({
        status: m.askUserStatus,
        questions: m.askUserQuestions,
        legacyQuestion: m.content,
        legacyReply: m.askUserReply,
        answers: m.askUserAnswers,
        skippedKeys: m.askUserSkippedKeys,
        withdrawalReason: m.askUserWithdrawalReason,
        answeredBy: m.askUserAnsweredBy,
      }), m.askUserImages?.length ?? 0);
      if (!answer) continue;
      closeAnswerTurn();
      entries.push({
        id: m.clientId,
        sender: m,
        isAnswer: true,
        ...(requestId ? { answerRequestId: requestId } : {}),
        ...answer,
      });
      if (requestId) addedCards.add(requestId);
      lastOwnsAnswers = true;
      continue;
    }
    if (m.role === 'user') {
      if (m.delivery === 'steer') continue;
      if (m.isSyntheticTrigger || m.systemCardType) {
        closeAnswerTurn();
        continue;
      }
      const orca = parseOrcaCommunicationContent(m.content);
      if (isCollapsedAutomationUserMessage(m, orca)) {
        closeAnswerTurn();
        continue;
      }
      const isOwn = isOwnQuestion(m, orca);
      let preview = promptPreviewLine(resolveUserDisplayText(m, orca), isOwn);
      const attachmentNames = [
        ...(m.images ?? []).map((image) =>
          'originalName' in image ? image.originalName : undefined,
        ),
        ...(m.files ?? []).map((file) => file.name),
      ].filter((name): name is string => Boolean(name));
      if (!preview) preview = attachmentNames.join(' · ');
      if (isOwn) preview = clipPreviewText(preview, NAV_RAIL_PROMPT_MAX_CHARS);
      const attachmentCount = (m.images?.length ?? 0) + (m.files?.length ?? 0);
      closeAnswerTurn();
      const requestId = queuedAsyncQuestionReplyRequestId(m.clientId);
      if (requestId && visibleReplies.get(requestId) !== m.clientId) continue;
      if (preview || attachmentCount > 0) {
        entries.push({
          id: m.clientId,
          preview,
          ...(!preview && { attachmentsOnly: attachmentCount }),
          sender: m,
          orcaSource: orca?.orcaSource,
          isOwn,
          ...(requestId && { isAnswer: true, answerRequestId: requestId }),
        });
        lastOwnsAnswers = true;
      }
      continue;
    }
    if (!lastOwnsAnswers) continue;
    if (m.role !== 'assistant' || m.systemCardType) continue;
    const sealed = isSealedAssistantAnswer(m);
    if (m.content.trim().length > 0) pendingAnswers.push(m);
    if (sealed) {
      commitPendingIfAny();
      lastExcerptSealed = true;
    }
  }
  applyToLastEntry();
  return entries;
}

function isSealedAssistantAnswer(message: ChatMessage): boolean {
  if (message.turnCompleted === false) return false;
  if (message.turnCompleted === true) return true;
  return (
    (message.turnMoney?.amount ?? 0) > 0 ||
    (typeof message.turnCostUsd === 'number' && message.turnCostUsd > 0) ||
    message.turnUsageDetails !== undefined
  );
}

export function nearestOwnNavIndex(entries: readonly NavRailEntry[], index: number): number {
  for (let distance = 0; distance < entries.length; distance++) {
    if (entries[index - distance]?.isOwn) return index - distance;
    if (entries[index + distance]?.isOwn) return index + distance;
  }
  return -1;
}

export function previousOwnNavIndex(entries: readonly NavRailEntry[], index: number): number {
  for (let i = index; i >= 0; i--) {
    if (entries[i]?.isOwn) return i;
  }
  return -1;
}

export function pickActiveNavId(
  ids: ReadonlyArray<string>,
  thresholdTop: number,
  topAt: (index: number) => number | null,
): string | null {
  if (ids.length === 0) return null;
  const idx = lastIndexAtOrBelow(ids.length, thresholdTop, topAt, true);
  return idx >= 0 ? ids[idx] : ids[0];
}

function lastIndexAtOrBelow(
  count: number,
  limit: number,
  topAt: (index: number) => number | null,
  inclusive: boolean,
): number {
  let lo = 0;
  let hi = count - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const top = topAt(mid) ?? Number.NEGATIVE_INFINITY;
    if (inclusive ? top <= limit : top < limit) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

export const NAV_RAIL_RANGE_BOTTOM_EDGE_PX = 8;

export interface NavRailVisibleRange {
  startIndex: number;
  endIndex: number;
}

export function pickVisibleNavRange(
  ids: ReadonlyArray<string>,
  viewTop: number,
  viewBottom: number,
  topAt: (index: number) => number | null,
): NavRailVisibleRange | null {
  const n = ids.length;
  if (n === 0) return null;
  const endIndex = lastIndexAtOrBelow(n, viewBottom, topAt, false);
  if (endIndex < 0) return null;
  const startIndex = Math.min(endIndex, Math.max(0, lastIndexAtOrBelow(n, viewTop, topAt, true)));
  return { startIndex, endIndex };
}

export interface NavRailWindowPlan {
  startIndex: number;
  slotCount: number;
  capacity: number;
  pitchPx: number;
  hiddenBefore: number;
}

export function planNavRailWindow(input: {
  entryCount: number;
  availableHeightPx: number;
  activeIndex: number | null;
  anchorStart?: number | null;
  frozenStart?: number | null;
}): NavRailWindowPlan {
  const capacity = Math.min(
    NAV_RAIL_MAX_TICKS,
    Math.max(
      NAV_RAIL_MIN_ENTRIES,
      Math.floor(Math.max(0, input.availableHeightPx) / NAV_RAIL_TICK_PITCH_PX),
    ),
  );
  const pitchPx = NAV_RAIL_TICK_PITCH_PX;
  const entryCount = input.entryCount;
  if (entryCount <= capacity) {
    return { startIndex: 0, slotCount: Math.max(0, entryCount), capacity, pitchPx, hiddenBefore: 0 };
  }
  const active =
    input.activeIndex === null
      ? null
      : Math.min(Math.max(0, Math.round(input.activeIndex)), entryCount - 1);
  const place = (guess: number): NavRailWindowPlan => {
    let start = Math.max(0, Math.round(guess));
    for (let pass = 0; pass < 2; pass += 1) {
      const ticks = capacity - (start > 0 ? 1 : 0);
      const maxStart = Math.max(0, entryCount - ticks);
      if (input.frozenStart == null && active !== null && active > start + ticks - 1) {
        start = active - ticks + 1;
      }
      start = Math.min(Math.max(0, start), maxStart);
    }
    const slotCount = Math.max(1, capacity - (start > 0 ? 1 : 0));
    return { startIndex: start, slotCount, capacity, pitchPx, hiddenBefore: start };
  };
  if (input.frozenStart != null) return place(input.frozenStart);
  if (active === null) return place(entryCount);
  const margin = Math.max(1, Math.min(8, Math.floor(capacity / 8)));
  const half = Math.floor((capacity - 1) / 2);
  if (input.anchorStart != null) {
    const raw = Math.max(0, Math.round(input.anchorStart));
    const anchor = Math.min(raw, Math.max(0, entryCount - (capacity - (raw > 0 ? 1 : 0))));
    const ticks = capacity - (anchor > 0 ? 1 : 0);
    if (active >= anchor + margin && active <= anchor + ticks - 1 - margin) return place(anchor);
  }
  return place(active - half);
}

export function stepNavRailWindow(input: {
  start: number;
  dir: number;
  entryCount: number;
  capacity: number;
}): { start: number; targetIndex: number } | null {
  const dir = input.dir < 0 ? -1 : 1;
  const ticksAt = (start: number) => Math.max(1, input.capacity - (start > 0 ? 1 : 0));
  const maxStart = Math.max(
    0,
    input.entryCount - (input.entryCount > input.capacity ? ticksAt(1) : ticksAt(0)),
  );
  const next = Math.min(Math.max(0, input.start + dir), maxStart);
  if (next === input.start) return null;
  const targetIndex = Math.min(
    Math.max(0, input.entryCount - 1),
    dir > 0 ? next + ticksAt(next) - 1 : next,
  );
  return { start: next, targetIndex };
}

export const NAV_RAIL_SCRUB_EDGE_PX = 12;
export const NAV_RAIL_SCRUB_ESCAPE_PX = 24;

export function pickScrubEdgeDirection(input: {
  clientX: number;
  clientY: number;
  railLeft: number;
  railRight: number;
  bandTop: number;
  bandBottom: number;
  startIndex: number;
  slotCount: number;
  entryCount: number;
}): -1 | 0 | 1 {
  if (
    input.clientX < input.railLeft - NAV_RAIL_SCRUB_ESCAPE_PX ||
    input.clientX > input.railRight + NAV_RAIL_SCRUB_ESCAPE_PX
  ) {
    return 0;
  }
  if (input.clientY <= input.bandTop + NAV_RAIL_SCRUB_EDGE_PX) {
    return input.startIndex > 0 ? -1 : 0;
  }
  if (input.clientY >= input.bandBottom - NAV_RAIL_SCRUB_EDGE_PX) {
    return input.startIndex + input.slotCount < input.entryCount ? 1 : 0;
  }
  return 0;
}

export function planNavRailTickWidth(input: {
  distance: number | null;
  isActive: boolean;
  inView: boolean;
}): string {
  void input;
  return 'w-[26px]';
}

export function planNavRailTickProgress(distance: number | null): number {
  if (distance === null) return 0;
  if (distance === 0) return 1;
  if (distance === 1) return 0.7;
  if (distance === 2) return 0.4;
  if (distance === 3) return 0.2;
  return 0;
}

export function hasNavRailRoom(containerWidthPx: number, contentMaxWidthPx: number): boolean {
  if (containerWidthPx <= 0) return false;
  const contentWidth = Math.min(containerWidthPx, contentMaxWidthPx);
  return (containerWidthPx - contentWidth) / 2 >= NAV_RAIL_MIN_GUTTER_PX;
}
