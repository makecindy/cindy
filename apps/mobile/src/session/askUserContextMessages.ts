import {
  findAskQuestionContextTarget,
  isAnsweredAsyncQuestionClientId,
  type AskQuestion,
  type AskQuestionContextMessage,
  type AskQuestionContextTarget,
} from '@cindy/maker-shared/interaction';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { hasSubagentParent } from '@cindy/maker-shared/message-render';
import {
  displayedHistorySnapshot,
  historyLoadedItems,
  historyViewLeaves,
  type HistoryViewSnapshot,
} from '@cindy/maker-shared/message-window';
import { questionToolImageRefs } from '@cindy/maker-shared/payload-summary';
import { isSyntheticTriggerText, parseInputHandoffEndRecord } from '@cindy/maker-shared/synthetic-trigger';
import type { RemoteMessage } from './types';

function readMessageContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const text = (content as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return '';
}

function readUserMessageText(content: unknown): string {
  if (typeof content === 'string') {
    const trimmed = content.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as { text?: unknown };
        if (typeof parsed?.text === 'string') return parsed.text;
      } catch {
      }
    }
    return content;
  }
  return readMessageContentText(content);
}

function isHiddenSyntheticUserMessage(msg: RemoteMessage): boolean {
  if (msg.role !== 'user' || msg.agentMeta?.autoResume === true) return false;
  const text = readUserMessageText(msg.content);
  return isSyntheticTriggerText(text) && !parseInputHandoffEndRecord(text);
}

function readAskUserRequestId(content: unknown): string | undefined {
  let obj: unknown = content;
  if (typeof content === 'string') {
    try {
      obj = JSON.parse(content);
    } catch {
      return undefined;
    }
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const reqId = (obj as { requestId?: unknown }).requestId;
    if (typeof reqId === 'string' && reqId.trim()) return reqId.trim();
  }
  return undefined;
}

const mobileAskQuestionContextCache = new WeakMap<RemoteMessage, AskQuestionContextMessage>();

function toMobileAskQuestionContextMessage(msg: RemoteMessage): AskQuestionContextMessage {
  const cached = mobileAskQuestionContextCache.get(msg);
  if (cached) return cached;
  const clientId = msg.clientId || msg.id;
  let result: AskQuestionContextMessage;
  if (msg.role === 'tool_result') {
    const imageRefs = questionToolImageRefs(msg.content);
    result = {
      clientId,
      id: msg.id,
      role: msg.role,
      ...(msg.toolUseId ? { toolUseId: msg.toolUseId } : {}),
      hasImage: imageRefs.length > 0,
      ...(imageRefs.length > 0 ? { imageRefs } : {}),
    };
  } else {
    result = {
      clientId,
      id: msg.id,
      role: msg.role,
      ...(msg.role === 'assistant' ? { text: readMessageContentText(msg.content) } : {}),
      ...(msg.toolUseId ? { toolUseId: msg.toolUseId } : {}),
      ...(msg.role === 'ask_user' ? { askUserRequestId: readAskUserRequestId(msg.content) } : {}),
      ...(isHiddenSyntheticUserMessage(msg) ? { isSyntheticTrigger: true } : {}),
    };
  }
  mobileAskQuestionContextCache.set(msg, result);
  return result;
}

function isHiddenMobileContextMessage(msg: RemoteMessage): boolean {
  if (hasSubagentParent({ agentMeta: msg.agentMeta ?? undefined })) return true;
  if (msg.role === 'tool_use') {
    const toolName = parseMessageToolUse(msg).toolName;
    if (toolName === 'AskUserQuestion' || toolName === 'ExitPlanMode') return true;
  }
  return false;
}

export function collectMobileAskContextSourceMessages(
  snapshot: HistoryViewSnapshot<RemoteMessage> | null | undefined,
  liveMessages: readonly RemoteMessage[],
): RemoteMessage[] {
  const effective = snapshot ? displayedHistorySnapshot(snapshot) : null;
  if (!effective?.ready) return [...liveMessages];
  const rows: RemoteMessage[] = [];
  const indexByKey = new Map<string, number>();
  const append = (row: RemoteMessage) => {
    const key = row.clientId || row.id;
    if (!key || indexByKey.has(key)) return;
    indexByKey.set(key, rows.length);
    rows.push(row);
  };
  for (const item of historyViewLeaves(historyLoadedItems(effective))) {
    if (item.type === 'messages') {
      for (const row of item.messages) append(row);
      if (item.deferred) {
        const detail = effective.details.get(item.deferred.key);
        if (detail?.messages?.length) {
          for (const row of detail.messages) append(row);
        }
      }
      continue;
    }
    const detail = effective.details.get(item.summary.key);
    if (detail?.messages?.length) {
      for (const row of detail.messages) append(row);
    }
  }
  for (const row of liveMessages) {
    const key = row.clientId || row.id;
    if (!key) continue;
    const existingIndex = indexByKey.get(key);
    if (existingIndex !== undefined) {
      rows[existingIndex] = row;
    } else {
      indexByKey.set(key, rows.length);
      rows.push(row);
    }
  }
  return rows;
}

export function toMobileAskQuestionContextMessages(
  messages: readonly RemoteMessage[],
): AskQuestionContextMessage[] {
  const result: AskQuestionContextMessage[] = [];
  for (const msg of messages) {
    if (isHiddenMobileContextMessage(msg)) continue;
    result.push(toMobileAskQuestionContextMessage(msg));
  }
  return result;
}

export function hasMobileAskQuestionAnchor(
  messages: readonly AskQuestionContextMessage[],
  anchor: {
    messageClientId?: string | null;
    persistId?: string | null;
    requestId?: string | null;
  },
): boolean {
  if (!anchor.messageClientId && !anchor.persistId && !anchor.requestId) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (
      (anchor.messageClientId && msg.clientId === anchor.messageClientId)
      || (anchor.persistId && (msg.id === anchor.persistId || msg.clientId === anchor.persistId))
      || (anchor.requestId && msg.role === 'ask_user' && msg.askUserRequestId === anchor.requestId)
    ) {
      return true;
    }
  }
  return false;
}

function hasNewerTailContextForUnloadedAsk(
  messages: readonly AskQuestionContextMessage[],
): boolean {
  const toolUseIds = new Set<string>();
  for (const msg of messages) {
    if (msg.role === 'tool_use' && msg.toolUseId && msg.clientId) {
      toolUseIds.add(msg.toolUseId);
    }
  }
  for (const msg of messages) {
    if (
      msg.role === 'user'
      && msg.isSyntheticTrigger !== true
      && !isAnsweredAsyncQuestionClientId(msg.clientId)
      && (msg.text === undefined || !isSyntheticTriggerText(msg.text))
    ) {
      return true;
    }
    if (msg.role === 'assistant') {
      if (
        msg.text === undefined
        || msg.text.trim().length > 0
        || msg.hasImage === true
        || (msg.imageRefs !== undefined && msg.imageRefs.length > 0)
      ) {
        return true;
      }
    }
    if (
      msg.role === 'tool_result'
      && msg.toolUseId
      && toolUseIds.has(msg.toolUseId)
      && (msg.hasImage === true || (msg.imageRefs !== undefined && msg.imageRefs.length > 0))
    ) {
      return true;
    }
  }
  return false;
}

export function findHistoryMobileAskSourceTarget(
  messages: readonly AskQuestionContextMessage[],
  anchor: {
    messageClientId?: string | null;
    persistId?: string | null;
    requestId?: string | null;
    questions?: readonly AskQuestion[];
  },
): AskQuestionContextTarget | null {
  if (!messages.length || !hasMobileAskQuestionAnchor(messages, anchor)) return null;
  return findAskQuestionContextTarget(messages, {
    ...anchor,
    isPending: false,
  });
}

export function findPendingMobileAskSourceTarget(
  messages: readonly AskQuestionContextMessage[],
  anchor: {
    persistId?: string | null;
    requestId?: string | null;
    questions?: readonly AskQuestion[];
    hasUnloadedOlderHistory?: boolean;
  },
): AskQuestionContextTarget | null {
  if (!messages.length) return null;
  const persistId = anchor.persistId?.trim() || undefined;
  if (
    anchor.hasUnloadedOlderHistory
    && persistId
    && !hasMobileAskQuestionAnchor(messages, { persistId, requestId: anchor.requestId })
  ) {
    if (hasNewerTailContextForUnloadedAsk(messages)) {
      return { clientId: persistId, kind: 'context', resolveAroundAnchor: true };
    }
    return null;
  }
  return findAskQuestionContextTarget(messages, {
    persistId,
    requestId: anchor.requestId,
    questions: anchor.questions,
    isPending: true,
    hasUnloadedOlderHistory: anchor.hasUnloadedOlderHistory,
    allowPendingAnchorTarget: false,
  });
}
