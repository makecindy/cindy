import type { ChatMessage } from '@/lib/makerChatStore';
import { matchesOverloadRetryError } from '@/utils/overloadError';

/** Only suppress duplicate overload progress, never actionable auth/quota errors. */
export function hasInlineOverloadRetry({
  error,
  errorReason,
  isRecoverable,
  messages,
  continuationTurnClientId,
}: {
  error: string | null;
  errorReason: string | null;
  isRecoverable: boolean;
  messages: readonly ChatMessage[];
  continuationTurnClientId: string | null;
}): boolean {
  if (!isRecoverable || !error) return false;
  return messages.some((message) => {
    const pending = message.systemCardType === 'auto-resume-pending';
    const ownedContinuation =
      message.systemCardType === 'auto-resume' &&
      message.clientId === continuationTurnClientId;
    return (
      (pending || ownedContinuation) &&
      message.systemCardData?.outcome === undefined &&
      matchesOverloadRetryError(error, errorReason, message.systemCardData?.error)
    );
  });
}
