export {
  APP_EXIT_INTERRUPTED_REASON,
  REMOTE_EXEC_BACKGROUND_WAKEUP_CLIENT_ID_PREFIX,
  UI_ACTION_TRIGGER_PREFIX,
  isRemoteExecBackgroundWakeupClientId,
  isSyntheticTriggerText,
  syntheticTriggerKind,
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
} from '@cindy/maker-shared/synthetic-trigger';
import { isSyntheticTriggerContent, isSyntheticTriggerText } from '@cindy/maker-shared/synthetic-trigger';
import { isAnsweredAsyncQuestionClientId } from '@cindy/maker-shared/interaction';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';

export function isSyntheticUserMessageContent(rawContent: string): boolean {
  let content: unknown = rawContent;
  try {
    content = JSON.parse(rawContent);
  } catch {
  }
  if (typeof content === 'string') return isSyntheticTriggerText(content);
  if (!content || typeof content !== 'object' || Array.isArray(content)) return false;
  const record = content as { text?: unknown; images?: unknown; files?: unknown };
  if (
    (Array.isArray(record.images) && record.images.length > 0) ||
    (Array.isArray(record.files) && record.files.length > 0)
  ) {
    return false;
  }
  return typeof record.text === 'string' && isSyntheticTriggerText(record.text);
}

function parseUserRowAgentMeta(rawMeta: unknown): Record<string, unknown> | null {
  if (!rawMeta) return null;
  if (typeof rawMeta === 'string') {
    if (!rawMeta.trimStart().startsWith('{')) return null;
    try {
      const parsed = JSON.parse(rawMeta) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof rawMeta === 'object' && !Array.isArray(rawMeta)
    ? (rawMeta as Record<string, unknown>)
    : null;
}

export function isEditableVisibleUserRow(row: {
  role?: unknown;
  clientId?: unknown;
  content?: unknown;
  agentMeta?: unknown;
  parentToolUseId?: unknown;
}): boolean {
  if (row.role !== 'user') return false;
  if (isAnsweredAsyncQuestionClientId(row.clientId)) return false;
  if (
    isSyntheticTriggerContent(row.content) ||
    (typeof row.content === 'string' && isSyntheticUserMessageContent(row.content))
  ) {
    return false;
  }
  const meta = parseUserRowAgentMeta(row.agentMeta);
  if (meta?.autoResume === true) return false;
  const parent =
    typeof row.parentToolUseId === 'string' && row.parentToolUseId
      ? row.parentToolUseId
      : typeof meta?.parentToolUseId === 'string' && meta.parentToolUseId
        ? meta.parentToolUseId
        : typeof meta?.parentUuid === 'string' && meta.parentUuid
          ? meta.parentUuid
          : null;
  if (parent && isSubagentParentToolUseId(parent)) return false;
  return true;
}

export function mergeDismissedIntoErrorContent(raw: string): Record<string, unknown> {
  try {
    const p = JSON.parse(raw) as unknown;
    if (p && typeof p === 'object' && !Array.isArray(p)) {
      return { ...(p as Record<string, unknown>), dismissed: true };
    }
  } catch {
  }
  return { message: raw, dismissed: true };
}

export function isBlockingAskUserToolName(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  return name === 'AskUserQuestion' || /(?:^|[_:.])ask_user_question$/.test(name);
}

export function interruptedAskCardState(card: {
  status?: unknown;
  withdrawalReason?: unknown;
}): 'open' | 'closed' | 'settled' {
  if (card.status === 'pending') return 'open';
  if (card.status === 'cancelled' && !(typeof card.withdrawalReason === 'string' && card.withdrawalReason.trim())) {
    return 'closed';
  }
  return 'settled';
}

export function findReopenableAskClientId(
  messages: readonly {
    role: string;
    clientId: string;
    askUserStatus?: string;
    askUserWithdrawalReason?: string;
  }[],
): string | null {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role === 'user') return null;
    if (message.role !== 'ask_user') continue;
    if (message.askUserStatus === 'answered' || message.askUserWithdrawalReason?.trim()) return null;
    return message.clientId;
  }
  return null;
}
