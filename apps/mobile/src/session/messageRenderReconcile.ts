import { botStartedTasksEqual } from '@/session/companionStartedTasks';
import type { NormalizedRemoteMessage } from '@/session/messageNormalize';
import type {
  MobileMessageRenderItem,
  MobileWorkChildItem,
} from '@/session/messageRenderModel';
import type { RemoteMessage } from '@/session/types';
import { deepValueEqual } from '@/utils/valueEquality';
import type { DeferredHistoryWork } from '@cindy/maker-shared/message-window';

type ReconciledRenderItem = MobileMessageRenderItem | MobileWorkChildItem;

function sameDeferred(a?: DeferredHistoryWork, b?: DeferredHistoryWork): boolean {
  if (!a || !b) return a === b;
  return a.owner === b.owner && a.key === b.key && a.revision === b.revision
    && a.expanded === b.expanded && a.loading === b.loading && a.failed === b.failed
    && a.hasRunningTools === b.hasRunningTools
    && a.previewComplete === b.previewComplete && a.awaitingDetails === b.awaitingDetails;
}

export function reconcileMobileMessageRenderItems(
  previous: readonly MobileMessageRenderItem[],
  next: readonly MobileMessageRenderItem[],
  stablePrefixItemCount = 0,
): readonly MobileMessageRenderItem[] {
  return reconcileRenderItemList(
    previous,
    next,
    stablePrefixItemCount,
  ) as readonly MobileMessageRenderItem[];
}

function reconcileRenderItemList<T extends ReconciledRenderItem>(
  previous: readonly T[],
  next: readonly T[],
  stablePrefixItemCount = 0,
): readonly T[] {
  if (next.length === 0) return previous.length === 0 ? previous : next;
  const trustedPrefixLength = Math.max(
    0,
    Math.min(stablePrefixItemCount, previous.length, next.length),
  );
  let previousByKey: Map<string, T> | undefined;
  const reconciled = next as unknown as T[];
  let unchanged = previous.length === reconciled.length;
  for (let index = trustedPrefixLength; index < reconciled.length; index += 1) {
    const item = reconciled[index];
    const atIndex = previous[index];
    if (item === atIndex) continue;
    if (!previousByKey && atIndex && atIndex.key !== item.key) {
      previousByKey = new Map<string, T>();
      for (let i = trustedPrefixLength; i < previous.length; i += 1) {
        previousByKey.set(previous[i].key, previous[i]);
      }
    }
    const prior = previousByKey ? previousByKey.get(item.key) : atIndex;
    reconciled[index] = reconcileRenderItem(prior, item) as T;
    if (reconciled[index] !== atIndex) unchanged = false;
  }
  return unchanged ? previous : reconciled;
}

function reconcileRenderItem(
  previous: ReconciledRenderItem | undefined,
  next: ReconciledRenderItem,
): ReconciledRenderItem {
  if (!previous || previous.type !== next.type || previous.key !== next.key) return next;

  switch (next.type) {
    case 'message': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'message' }>;
      const message = reconcileNormalizedMessage(prior.message, next.message);
      return message === prior.message ? prior : { ...next, message };
    }
    case 'thinking': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'thinking' }>;
      const message = reconcileNormalizedMessage(prior.message, next.message);
      if (
        message === prior.message
        && prior.durationMs === next.durationMs
        && prior.redacted === next.redacted
      ) {
        return prior;
      }
      return message === next.message ? next : { ...next, message };
    }
    case 'tool_group': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'tool_group' }>;
      const tools = reconcileNormalizedMessageList(prior.tools, next.tools);
      return tools === prior.tools ? prior : { ...next, tools: [...tools] };
    }
    case 'tool_media': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'tool_media' }>;
      const tools = reconcileNormalizedMessageList(prior.tools, next.tools);
      return tools === prior.tools ? prior : { ...next, tools: [...tools] };
    }
    case 'todo': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'todo' }>;
      return prior.createdAt === next.createdAt
        && prior.isStreaming === next.isStreaming
        && deepValueEqual(prior.todos, next.todos)
        ? prior
        : next;
    }
    case 'agent_task': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'agent_task' }>;
      const toolCall = prior.toolCall && next.toolCall
        ? reconcileNormalizedMessage(prior.toolCall, next.toolCall)
        : next.toolCall;
      if (
        prior.createdAt === next.createdAt
        && toolCall === prior.toolCall
        && deepValueEqual(prior.update, next.update)
      ) {
        return prior;
      }
      return toolCall === next.toolCall ? next : { ...next, toolCall };
    }
    case 'work_group': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'work_group' }>;
      const children = reconcileRenderItemList(prior.children, next.children);
      if (
        children === prior.children
        && prior.durationMs === next.durationMs
        && prior.isStreaming === next.isStreaming
        && prior.hasRunningTools === next.hasRunningTools
        && prior.startedAtMs === next.startedAtMs
        && prior.openTail === next.openTail
        && sameDeferred(prior.deferred, next.deferred)
      ) {
        return prior;
      }
      return children === next.children ? next : { ...next, children: [...children] };
    }
    case 'subagent_group': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'subagent_group' }>;
      const childItems = reconcileMobileMessageRenderItems(prior.childItems, next.childItems);
      if (
        childItems === prior.childItems
        && prior.header.description === next.header.description
        && prior.header.subagentType === next.header.subagentType
        && prior.summary === next.summary
        && prior.status === next.status
        && prior.durationMs === next.durationMs
        && sameDeferred(prior.deferred, next.deferred)
      ) {
        return prior;
      }
      return childItems === next.childItems ? next : { ...next, childItems: [...childItems] };
    }
    case 'fork_origin': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'fork_origin' }>;
      return prior.parentSessionId === next.parentSessionId
        && prior.forkedAtMessageId === next.forkedAtMessageId
        ? prior
        : next;
    }
    case 'history_gap': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'history_gap' }>;
      return prior.loading === next.loading ? prior : next;
    }
    case 'bot_started_tasks': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'bot_started_tasks' }>;
      return botStartedTasksEqual(prior.tasks, next.tasks) ? prior : next;
    }
    case 'silent_turns': {
      const prior = previous as Extract<ReconciledRenderItem, { type: 'silent_turns' }>;
      const priorTurns = new Map(prior.turns.map(turn => [turn.turnId, turn] as const));
      const turns = next.turns.map(turn => {
        const priorTurn = priorTurns.get(turn.turnId);
        if (!priorTurn) return turn;
        const items = reconcileMobileMessageRenderItems(priorTurn.items, turn.items);
        const rows = turn.rows && priorTurn.rows ? reconcileMobileMessageRenderItems(priorTurn.rows, turn.rows) : turn.rows;
        return items === priorTurn.items && rows === priorTurn.rows ? priorTurn
          : { ...turn, items: [...items], ...(rows ? { rows: [...rows] } : {}) };
      });
      return prior.preview === next.preview && prior.turns.length === turns.length
        && turns.every((turn, index) => turn === prior.turns[index])
        ? prior
        : { ...next, turns };
    }
    default:
      return next;
  }
}

function reconcileNormalizedMessageList(
  previous: readonly NormalizedRemoteMessage[],
  next: readonly NormalizedRemoteMessage[],
): readonly NormalizedRemoteMessage[] {
  if (next.length === 0) return previous.length === 0 ? previous : next;
  const previousByKey = new Map(previous.map((message) => [message.key, message] as const));
  const reconciled = next.map((message) => (
    reconcileNormalizedMessage(previousByKey.get(message.key), message)
  ));
  if (
    previous.length === reconciled.length
    && reconciled.every((message, index) => message === previous[index])
  ) {
    return previous;
  }
  return reconciled;
}

function reconcileNormalizedMessage(
  previous: NormalizedRemoteMessage | undefined,
  next: NormalizedRemoteMessage,
): NormalizedRemoteMessage {
  if (!previous || !normalizedMessageEqual(previous, next)) return next;
  return previous;
}

function normalizedMessageEqual(
  previous: NormalizedRemoteMessage,
  next: NormalizedRemoteMessage,
): boolean {
  return previous.key === next.key
    && previous.kind === next.kind
    && previous.role === next.role
    && previous.label === next.label
    && previous.body === next.body
    && previous.secondaryBody === next.secondaryBody
    && previous.toolResultIsError === next.toolResultIsError
    && previous.systemCardType === next.systemCardType
    && previous.align === next.align
    && previous.createdAt === next.createdAt
    && previous.isStreaming === next.isStreaming
    && previous.turnCostUsd === next.turnCostUsd
    && previous.toolSettled === next.toolSettled
    && previous.settledAt === next.settledAt
    && deepValueEqual(previous.orcaDispatchEvidence, next.orcaDispatchEvidence)
    && previous.isTurnFinalAssistant === next.isTurnFinalAssistant
    && previous.isSyntheticTrigger === next.isSyntheticTrigger
    && previous.hasOpenQuestion === next.hasOpenQuestion
    && botStartedTasksEqual(previous.botStartedTasks, next.botStartedTasks)
    && remoteMessageEqual(previous.source, next.source);
}

function remoteMessageEqual(previous: RemoteMessage, next: RemoteMessage): boolean {
  if (previous === next) return true;
  return previous.id === next.id
    && previous.clientId === next.clientId
    && previous.sessionId === next.sessionId
    && previous.role === next.role
    && previous.toolUseId === next.toolUseId
    && previous.createdAt === next.createdAt
    && previous.systemCardType === next.systemCardType
    && deepValueEqual(previous.content, next.content)
    && deepValueEqual(previous.agentMeta, next.agentMeta)
    && deepValueEqual(previous.mobileToolInputProjection, next.mobileToolInputProjection)
    && deepValueEqual(previous.systemCardData, next.systemCardData);
}
