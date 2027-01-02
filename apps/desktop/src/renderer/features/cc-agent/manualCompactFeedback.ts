import { isRequestBodyTooLargeErrorMessage } from '@cindy/maker-shared/context-overflow-error';
import { findErrorTailMessage } from '@/lib/errorTailMessage';
import type { SessionChatState } from '@/lib/makerChatStore';

export function isPiRequestSizeError(
  agentKind: string | null | undefined,
  state: Pick<SessionChatState, 'error' | 'lastStopWasSideTask'>
    & Partial<Pick<SessionChatState, 'messages' | 'disposedErrorPersistId'>>,
  visibleTail?: { clientId: string; text: string } | null,
): boolean {
  if (agentKind !== 'pi' || state.lastStopWasSideTask) return false;
  const error = state.error || (visibleTail &&
    findErrorTailMessage(state.messages ?? [], state.disposedErrorPersistId)?.clientId === visibleTail.clientId
    ? visibleTail.text : null);
  if (!error) return false;
  if (isRequestBodyTooLargeErrorMessage(error)) return true;
  if (/^(?:(?:HTTP(?:\/\d+(?:\.\d+)?)?\s+)?400(?:[:\s]|$)|[\w -]+ API error \(400\):)/i.test(error)
    && /\bdecoded body exceeds [0-9]+ bytes\b/i.test(error)) return true;
  return /\b(?:PI_REQUEST_BODY_RECOVERY_EXHAUSTED|BadRequest\.TooLarge|request_too_large|HTTP(?:\/\d+(?:\.\d+)?)?\s+413)\b/i.test(error)
    || /\b413\s+(?:(?:Payload|Request Entity|Content) Too Large|length limit exceeded)\b/i.test(error)
    || /\b(?:Failed to buffer the request body:\s*length limit exceeded|Exceeded limit on max bytes to request body)\b/i.test(error);
}
