import { extractIpcError } from '@/utils/ipcError';

const key = (name: string) => `bots.groupChat.server.${name}`;

const NON_RETRYABLE_CHAT_AUTH_ERROR_CODES = new Set([
  'AUTH_REQUIRED',
  'ACCOUNT_REAUTH_REQUIRED',
  'PERMISSION_DENIED',
  'FORBIDDEN',
  'INVALID_TOKEN',
  'TOKEN_EXPIRED',
]);

/** Error codes where timed background retries cannot succeed until auth or permissions change. */
export function isNonRetryableChatAuthErrorCode(code: string | undefined | null): boolean {
  return typeof code === 'string' && NON_RETRYABLE_CHAT_AUTH_ERROR_CODES.has(code);
}

/** Whether a halted auth failure can recover automatically once cloud auth is restored for the same owner. */
export function isRecoverableOnAuthStateChange(code: string | undefined | null): boolean {
  return code === 'AUTH_REQUIRED' || code === 'ACCOUNT_REAUTH_REQUIRED' || code === 'INVALID_TOKEN' || code === 'TOKEN_EXPIRED';
}

/** Extract a non-retryable chat auth/permission error code from an IPC rejection or coded Error. */
export function nonRetryableChatAuthErrorCode(error: unknown): string | undefined {
  const ipcCode = extractIpcError(error)?.code;
  if (isNonRetryableChatAuthErrorCode(ipcCode)) return ipcCode;
  const rawCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof rawCode === 'string' && isNonRetryableChatAuthErrorCode(rawCode)) return rawCode;
  if (error instanceof Error && isNonRetryableChatAuthErrorCode(error.message)) return error.message;
  return undefined;
}

/** True only when an auth state push reports authenticated for the caller's active owner generation. */
export function isSameOwnerAuthenticatedState(
  state: { isAuthenticated?: unknown; dataOwnerId?: unknown; ownerGeneration?: unknown } | null | undefined,
  owner: { readonly dataOwnerId: string | null; readonly generation: number },
): boolean {
  if (!state || state.isAuthenticated !== true || state.dataOwnerId === null) return false;
  if (owner && typeof owner === 'object') {
    if (owner.dataOwnerId === null) return false;
    if (state.dataOwnerId !== undefined && state.dataOwnerId !== owner.dataOwnerId) return false;
    if (state.ownerGeneration !== undefined && state.ownerGeneration !== owner.generation) return false;
  }
  return true;
}

export function chatErrorKey(code: string) {
  if (code === 'INVITE_REVOKE_UNSUPPORTED') return key('revokeUnsupported');
  if (['INVITATION_NOT_FOUND', 'INVITATION_UNAVAILABLE', 'ADDRESS_NOT_FOUND', 'ADDRESS_UNAVAILABLE', 'INVALID_INPUT'].includes(code)) return key('invalidInvite');
  if (code === 'ALL_BOTS_MENTION_DISABLED') return 'bots.groupChat.errors.allBotsMentionDisabled';
  if (code === 'ALL_HUMANS_MENTION_FORBIDDEN') return 'bots.groupChat.errors.allHumansMentionForbidden';
  if (code === 'MENTION_UNAVAILABLE') return 'bots.groupChat.errors.mentionUnavailable';
  if (code === 'SHARE_UNAVAILABLE') return key('thread.shareUnavailable');
  if (code === 'LIFECYCLE_UNAVAILABLE') return 'bots.groupChat.lifecycle.unavailable';
  if (['GROUP_DISSOLVED', 'CONVERSATION_DISSOLVED'].includes(code)) return 'bots.groupChat.lifecycle.dissolved';
  if (code === 'LAST_OWNER') return key('settings.lastOwner');
  if (code === 'REVISION_CONFLICT') return key('settings.conflict');
  if (['FORBIDDEN', 'ROLE_REQUIRED', 'OWNER_REQUIRED', 'HUMAN_OWNER_REQUIRED', 'BOT_OWNER_NOT_IN_GROUP', 'ACTOR_NOT_OWNED', 'IDENTITY_DOMAIN_MISMATCH'].includes(code)) return key('notAllowed');
  if (['AUTH_REQUIRED', 'OWNER_CHANGED', 'INVALID_TOKEN', 'TOKEN_EXPIRED'].includes(code)) return key('loginRequired');
  return key('requestFailed');
}
