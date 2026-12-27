import type { AskQuestionContextMessage } from '@cindy/maker-shared/interaction';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { hasSubagentParent } from '@cindy/maker-shared/message-render';
import { historyViewLeaves, type HistoryViewSnapshot } from '@cindy/maker-shared/message-window';
import { questionToolImageRefs } from '@cindy/maker-shared/payload-summary';
import type { RemoteMessage } from './types';

function readMessageContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    const text = (content as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return '';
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
  if (!snapshot?.ready) return [...liveMessages];
  const rows: RemoteMessage[] = [];
  const indexByKey = new Map<string, number>();
  const append = (row: RemoteMessage) => {
    const key = row.clientId || row.id;
    if (!key || indexByKey.has(key)) return;
    indexByKey.set(key, rows.length);
    rows.push(row);
  };
  for (const item of historyViewLeaves(snapshot.items)) {
    if (item.type === 'messages') {
      for (const row of item.messages) append(row);
      if (item.deferred) {
        const detail = snapshot.details.get(item.deferred.key);
        if (detail?.messages?.length) {
          for (const row of detail.messages) append(row);
        }
      }
      continue;
    }
    const detail = snapshot.details.get(item.summary.key);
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
