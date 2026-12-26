import { extractIpcError } from '@/utils/ipcError';

const key = (name: string) => `bots.groupChat.server.${name}`;

export const threadAccessLost = (code: string) => ['NOT_FOUND', 'PERMISSION_DENIED', 'FORBIDDEN', 'NOT_MEMBER', 'NOT_A_MEMBER',
  'CONVERSATION_NOT_FOUND', 'MESSAGE_NOT_FOUND', 'ACTOR_NOT_FOUND', 'ACCOUNT_UNAVAILABLE'].includes(code);

const NON_RETRYABLE_CHAT_AUTH_ERROR_CODES = new Set([
  'AUTH_REQUIRED',
  'ACCOUNT_REAUTH_REQUIRED',
  'PERMISSION_DENIED',
  'FORBIDDEN',
  'INVALID_TOKEN',
  'TOKEN_EXPIRED',
]);

export function isNonRetryableChatAuthErrorCode(code: string | undefined | null): boolean {
  return typeof code === 'string' && NON_RETRYABLE_CHAT_AUTH_ERROR_CODES.has(code);
}

export function isRecoverableOnAuthStateChange(code: string | undefined | null): boolean {
  return code === 'AUTH_REQUIRED' || code === 'ACCOUNT_REAUTH_REQUIRED' || code === 'INVALID_TOKEN' || code === 'TOKEN_EXPIRED';
}

export function nonRetryableChatAuthErrorCode(error: unknown): string | undefined {
  const ipcCode = extractIpcError(error)?.code;
  if (isNonRetryableChatAuthErrorCode(ipcCode)) return ipcCode;
  const rawCode = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
  if (typeof rawCode === 'string' && isNonRetryableChatAuthErrorCode(rawCode)) return rawCode;
  if (error instanceof Error && isNonRetryableChatAuthErrorCode(error.message)) return error.message;
  return undefined;
}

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
  if (['INVITATION_NOT_FOUND', 'INVITATION_UNAVAILABLE', 'ADDRESS_NOT_FOUND', 'ADDRESS_UNAVAILABLE', 'INVALID_INPUT', 'INVITATION_EXHAUSTED'].includes(code)) return key('invalidInvite');
  if (code === 'ORG_MEMBERSHIP_REQUIRED') return key('orgMembershipRequired');
  if (code === 'MEMBER_BANNED') return key('memberBanned');
  if (code === 'JOIN_APPROVAL_REQUIRED') return key('joinApprovalRequired');
  if (code === 'JOIN_DISABLED') return key('joinDisabled');
  if (code === 'BOT_INVITE_FORBIDDEN') return key('botInviteForbidden');
  if (code === 'EXTERNAL_INVITE_FORBIDDEN') return key('externalInviteForbidden');
  if (code === 'ORG_POLICY_LOCKED') return key('orgPolicyLocked');
  if (code === 'PUBLIC_ADDRESS_CONFLICT') return key('publicAddressConflict');
  if (code === 'JOIN_REQUEST_ALREADY_DECIDED') return key('joinRequestAlreadyDecided');
  if (code === 'ALL_BOTS_MENTION_DISABLED') return 'bots.groupChat.errors.allBotsMentionDisabled';
  if (code === 'ALL_HUMANS_MENTION_FORBIDDEN') return 'bots.groupChat.errors.allHumansMentionForbidden';
  if (code === 'TOPIC_POST_FORBIDDEN') return 'bots.groupChat.errors.topicPostForbidden';
  if (code === 'THREAD_SHARE_FORBIDDEN') return 'bots.groupChat.errors.threadShareForbidden';
  if (code === 'TOPIC_ROOT_DELETED') return 'bots.groupChat.errors.topicRootDeleted';
  if (code === 'MESSAGE_DELETE_FORBIDDEN') return 'bots.groupChat.errors.messageDeleteForbidden';
  if (code === 'SLOWMODE_LIMITED') return 'bots.groupChat.errors.slowmodeLimited';
  if (code === 'TOPIC_LOCKED') return 'bots.groupChat.errors.topicLocked';
  if (code === 'TOPIC_LOCK_FORBIDDEN') return 'bots.groupChat.errors.topicLockForbidden';
  if (code === 'TOPIC_RENAME_FORBIDDEN') return 'bots.groupChat.errors.topicRenameForbidden';
  if (code === 'TOPIC_TITLE_REQUIRED') return 'bots.groupChat.errors.topicTitleRequired';
  if (code === 'MENTION_UNAVAILABLE') return 'bots.groupChat.errors.mentionUnavailable';
  if (code === 'SHARE_UNAVAILABLE') return key('thread.shareUnavailable');
  if (code === 'LIFECYCLE_UNAVAILABLE') return 'bots.groupChat.lifecycle.unavailable';
  if (['GROUP_DISSOLVED', 'CONVERSATION_DISSOLVED'].includes(code)) return 'bots.groupChat.lifecycle.dissolved';
  if (code === 'LAST_OWNER') return key('settings.lastOwner');
  if (code === 'REVISION_CONFLICT') return key('settings.conflict');
  if (code === 'MESSAGE_DELETED') return key('edit.deleted');
  if (code === 'MESSAGE_NOT_EDITABLE' || code === 'SYSTEM_MESSAGE_READ_ONLY') return key('edit.notEditable');
  if (code === 'MESSAGE_TOO_LONG') return key('edit.tooLong');
  if (code === 'EMPTY_MESSAGE') return key('edit.empty');
  if (['FORBIDDEN', 'ROLE_REQUIRED', 'OWNER_REQUIRED', 'HUMAN_OWNER_REQUIRED', 'BOT_OWNER_NOT_IN_GROUP', 'ACTOR_NOT_OWNED', 'IDENTITY_DOMAIN_MISMATCH', 'AUTHOR_REQUIRED'].includes(code)) return key('notAllowed');
  if (['AUTH_REQUIRED', 'OWNER_CHANGED', 'INVALID_TOKEN', 'TOKEN_EXPIRED'].includes(code)) return key('loginRequired');
  return key('requestFailed');
}
