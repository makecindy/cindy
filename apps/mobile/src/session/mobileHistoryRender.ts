import { historyViewLeaves, renderHistoryView, resolveHistoryReadingTail, type HistoryViewController, type HistoryViewSnapshot, type HistoryWorkSummary } from '@cindy/maker-shared/message-window';
import type { AgentTaskUpdate } from '@cindy/maker-shared/agent-task';
import { timedStallWork } from '@/debug/stallWork';
import { insertMobileForkOriginItem, type MobileForkOrigin, type MobileMessageRenderItem, type MobileWorkChildItem } from './messageRenderModel';
import type { RemoteMessage, RemoteSession } from './types';
import { buildMobileStreamingRenderWindow, committedMobileStreamingPrefixItemCount,
  type MobileStreamingRenderPrefixCache } from './messageRenderStreamingCache';
import { reconcileMobileMessageRenderItems } from './messageRenderReconcile';
import { countMobileRenderItemDiffs } from './messagePresentation';
import { resolveUntypedTaskUpdates } from './untypedTaskUpdates';

export function mobileSessionHistoryBoundary(session: Pick<RemoteSession, 'source' | 'sideChatPromoted' | 'createdAt'> | null): number | undefined {
  return session?.source === 'side-chat' || session?.sideChatPromoted ? Date.parse(session.createdAt) : undefined;
}

const historyPrefixes = new WeakMap<HistoryViewController<RemoteMessage>, {
  key: string;
  prefix: { current: MobileStreamingRenderPrefixCache | null };
  placeholders: WeakMap<HistoryWorkSummary, RemoteMessage>;
}>();

export function buildMobileHistoryRenderItems(options: {
  view: HistoryViewController<RemoteMessage>;
  snapshot: HistoryViewSnapshot<RemoteMessage>;
  messages: readonly RemoteMessage[];
  streaming: boolean;
  sessionId: string;
  sessionSource?: string | null;
  pendingQuestionIds?: ReadonlySet<string>;
  keepHiddenTurnBoundaries?: boolean;
  pendingHandoff?: ReadonlySet<string>;
  onOrderedOverlayTail?(row: RemoteMessage): void;
  staleTail?: ReadonlySet<string>;
  localUserClientIds?: ReadonlySet<string>;
  taskUpdates?: ReadonlyMap<string, AgentTaskUpdate>;
  cacheKey?: string;
  retainSyntheticTriggers?: boolean;
}): MobileMessageRenderItem[] {
  const key = JSON.stringify([options.sessionId, options.sessionSource, options.cacheKey, options.retainSyntheticTriggers]);
  let cache = historyPrefixes.get(options.view);
  if (!cache || cache.key !== key) {
    cache = { key, prefix: { current: null }, placeholders: new WeakMap() };
    historyPrefixes.set(options.view, cache);
  }
  const renderCache = cache;
  return renderHistoryView<RemoteMessage, MobileMessageRenderItem>({
    view: options.view, snapshot: options.snapshot, liveMessages: options.messages,
    isLive: (row) => row.agentMeta?.isStreaming === true,
    pendingHandoff: options.pendingHandoff,
    onOrderedOverlayTail: options.onOrderedOverlayTail,
    staleTail: options.staleTail,
    isLocalUser: (row) => options.localUserClientIds?.has(row.clientId) === true,
    streaming: options.streaming,
    build: (rows, streaming, _artifacts, partialWorkBySourceId) => buildMobileStreamingRenderWindow({
      messages: rows, cacheKey: key, prefixCache: renderCache.prefix, allowTruncatedTurn: false,
      options: {
        isSessionStreaming: streaming,
        sessionId: options.sessionId,
        sessionSource: options.sessionSource,
        pendingQuestionIds: options.pendingQuestionIds,
        keepHiddenTurnBoundaries: options.keepHiddenTurnBoundaries,
        preserveSourceOrder: true,
        retainSyntheticTriggers: options.retainSyntheticTriggers,
        ...(partialWorkBySourceId.size ? { partialWorkBySourceId } : {}),
      }, taskUpdates: options.taskUpdates,
    }).items,
    structure: {
      placeholder: (summary) => {
        let row = renderCache.placeholders.get(summary);
        if (!row) {
          row = { id: summary.firstMessageId,
            clientId: summary.anchorClientId ?? summary.key.slice('work-'.length), sessionId: options.sessionId,
            role: 'thinking', content: { text: '', isRedacted: true, durationMs: Math.max(0, summary.endedAtMs - summary.startedAtMs) },
            createdAt: new Date(summary.endedAtMs).toISOString(), toolUseId: null, agentMeta: null,
          };
          renderCache.placeholders.set(summary, row);
        }
        return row;
      },
      children: (item) => item.type === 'work_group' ? item.children
        : item.type === 'subagent_group' ? item.childItems : undefined,
      sourceIds: (item) => item.type === 'subagent_group' && item.sourceClientId ? [item.sourceClientId]
        : item.type === 'message' || item.type === 'thinking' ? [item.message.source.clientId]
        : item.type === 'tool_group' || item.type === 'tool_media' ? item.tools.map((tool) => tool.source.clientId)
        : item.type === 'agent_task' && item.toolCall ? [item.toolCall.source.clientId] : [],
      rebuild: (item, children, deferred) => {
        if (item.type === 'work_group') {
          const nextChildren = children as MobileWorkChildItem[];
          const foldedCount = item.key.startsWith('work-summary-')
            ? Math.max(0, nextChildren.length - Math.max(0, item.openTail ?? 0))
            : nextChildren.length;
          const hasRunningTools = item.hasRunningTools === true
            || deferred?.hasRunningTools === true
            || nextChildren.slice(0, foldedCount).some(
              (child) => child.type === 'work_group' && child.hasRunningTools === true,
            );
          return {
            ...item,
            children: nextChildren,
            ...(hasRunningTools ? { hasRunningTools: true } : {}),
            deferred,
          };
        }
        return item.type === 'subagent_group' ? { ...item, childItems: children, deferred } : item;
      },
    },
  });
}

export const buildMobileSessionRenderWindow = timedStallWork('messageBuildMs', ({
  history, raw, previousRenderState, forkOrigin, errorTailClientId, activeError,
}: {
  history: Parameters<typeof buildMobileHistoryRenderItems>[0];
  raw: Parameters<typeof buildMobileStreamingRenderWindow>[0];
  previousRenderState?: {
    sessionId: string;
    items: readonly MobileMessageRenderItem[];
    prefix: MobileStreamingRenderPrefixCache | null;
  } | null;
  forkOrigin?: MobileForkOrigin | null;
  errorTailClientId?: string | null;
  activeError?: {
    errorInstanceId?: string | null;
    clientId?: string | null;
    targetClientId?: string | null;
    message: string;
    reason?: string | null;
  } | null;
}) => {
  if (history.snapshot.ready && raw.prefixCache) raw.prefixCache.current = null;
  const { snapshot } = history;
  const builtWindow = snapshot.ready ? null : buildMobileStreamingRenderWindow({
    ...raw, taskUpdates: resolveUntypedTaskUpdates(raw.taskUpdates, () => [raw.messages]),
  });
  let orderedOverlayTail: RemoteMessage | undefined;
  const historyItems = builtWindow ? builtWindow.items : buildMobileHistoryRenderItems({
    ...history, taskUpdates: resolveUntypedTaskUpdates(history.taskUpdates, () => [
      history.messages,
      ...historyViewLeaves(snapshot.items).flatMap((item) => item.type === 'messages' ? [item.messages] : []),
      ...[...snapshot.details.values()].map((detail) => detail.messages),
    ]),
    cacheKey: raw.cacheKey, keepHiddenTurnBoundaries: raw.options.keepHiddenTurnBoundaries,
    onOrderedOverlayTail: row => { orderedOverlayTail = row; },
  });
  const readingTail = resolveHistoryReadingTail(
    history.snapshot.ready ? history.snapshot.items : undefined, raw.messages, orderedOverlayTail,
    row => row.id.startsWith('mobile-system-') || row.clientId.startsWith('mobile-system-'),
  );
  let items = insertMobileForkOriginItem(
    historyItems,
    forkOrigin,
  );
  let activeErrorDetails: string | undefined;
  const hasHiddenError = Boolean(errorTailClientId || activeError);
  if (hasHiddenError) {
    items = items.filter((item) => {
      if (item.type !== 'message' || item.message.role !== 'error') return true;
      const { source, rawError, errorReason } = item.message;
      if (!activeError) return source.clientId !== errorTailClientId;
      const replyTo = source.agentMeta?.replyToClientId;
      const matches = activeError.clientId ? source.clientId === activeError.clientId
        : !!readingTail?.clientId && source.clientId === readingTail.clientId
          && (!activeError.targetClientId || !replyTo || activeError.targetClientId === replyTo)
          && rawError === activeError.message
          && (!activeError.reason || !errorReason || activeError.reason === errorReason);
      if (matches && (activeError.clientId || !activeError.errorInstanceId)) activeErrorDetails = item.message.errorDetails;
      return !matches;
    });
  }
  const committed = previousRenderState?.sessionId === history.sessionId ? previousRenderState : null;
  const previous = committed?.items ?? [];
  const committedPrefix = !builtWindow || forkOrigin || hasHiddenError
    ? null
    : builtWindow.prefix;
  const stablePrefixItemCount = !builtWindow || forkOrigin || hasHiddenError
    ? 0
    : committedMobileStreamingPrefixItemCount(
        builtWindow,
        committed?.prefix,
      );
  const reconciled = reconcileMobileMessageRenderItems(
    previous,
    items,
    stablePrefixItemCount,
  );
  return {
    diffCount: !builtWindow || hasHiddenError
      ? countMobileRenderItemDiffs(reconciled)
      : builtWindow.diffCount,
    items: reconciled,
    activeErrorDetails,
    readingTail,
    prefix: committedPrefix,
    stablePrefixItemCount,
  };
});
