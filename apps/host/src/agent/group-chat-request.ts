import type { ChatServerResult } from '@cindy/maker-shared/botGroupChat';
import { isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { ChatResponseError, rateLimitDeadline } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { ServerApiError, type ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';

const joinControlErrors = [
  'ORG_MEMBERSHIP_REQUIRED', 'MEMBER_BANNED', 'JOIN_APPROVAL_REQUIRED', 'JOIN_DISABLED',
  'INVITATION_EXHAUSTED', 'BOT_INVITE_FORBIDDEN', 'EXTERNAL_INVITE_FORBIDDEN',
  'ORG_POLICY_LOCKED', 'PUBLIC_ADDRESS_CONFLICT', 'JOIN_REQUEST_ALREADY_DECIDED', 'JOIN_REQUEST_PENDING',
];
const inviteErrors = ['INVITATION_NOT_FOUND', 'INVITATION_UNAVAILABLE', ...joinControlErrors];
const addressErrors = ['ADDRESS_NOT_FOUND', 'ADDRESS_UNAVAILABLE', ...joinControlErrors];
const inboxErrors = ['INBOX_UNAVAILABLE', 'ORGANIZATION_REQUIRED', 'HUMAN_REQUIRED', 'NOT_HANDLING_DEVICE', 'DEVICE_REQUIRED',
  'CLAIM_LOST', 'INBOX_MESSAGE_NOT_FOUND', 'REPLY_TARGET_NOT_FOUND'];
const previewErrors = [...inviteErrors, ...addressErrors, 'INVALID_INPUT', 'CHAT_RESPONSE_INVALID',
  'REQUEST_FAILED', 'TOKEN_EXPIRED', 'INVALID_TOKEN', 'AUTH_REQUIRED'];

export function invitePreviewFailure(error: unknown, warn: (code: string) => void): ChatServerResult<never> {
  const retryAt = rateLimitDeadline(error, 15_000);
  if (retryAt !== undefined) return { ok: false, errorCode: 'RATE_LIMITED', retryAt };
  if (error instanceof ServerApiError && error.statusCode === 0) return { ok: false, errorCode: 'REQUEST_FAILED' };
  if (isIpcError(error)) throw error;
  if (error instanceof ChatResponseError) {
    if (error.status === 401 && !['INVALID_TOKEN', 'TOKEN_EXPIRED'].includes(error.message)) return { ok: false, errorCode: 'AUTH_REQUIRED' };
    if (error.status === 403 && !joinControlErrors.includes(error.message)) return { ok: false, errorCode: 'FORBIDDEN' };
    if (error.status >= 500) return { ok: false, errorCode: 'REQUEST_FAILED' };
  }
  const errorCode = error instanceof Error && previewErrors.find(code => code === error.message);
  if (errorCode) {
    if (!(error instanceof ChatResponseError)) warn(errorCode);
    return { ok: false, errorCode };
  }
  if (error instanceof ChatResponseError) return { ok: false, errorCode: 'REQUEST_FAILED' };
  throw error;
}

export function createHostGroupChatRequest(ports: {
  endpoint(): string | null | undefined;
  serverApi<T>(route: string, options: ApiFetchOptions & { authAdmission?: () => boolean }): Promise<T>;
}) {
  return async function request<T>(
    baseUrl: string, route: string, signal: AbortSignal, method = 'GET', body?: unknown, actorId?: string,
    assertCurrent?: () => void, readOnly = false, prepareHop?: () => Promise<void> | void, beforeDispatch?: () => void, singleDispatch = false,
  ): Promise<T> {
    const owner = getCurrentDbClientSnapshot();
    const assertOwner = () => {
      signal.throwIfAborted();
      if (owner !== getCurrentDbClientSnapshot() || baseUrl !== ports.endpoint() || isAppSessionBoundaryPending())
        throw new Error('OWNER_CHANGED');
    };
    try {
      return await ports.serverApi<T>(`/v1${route}`, {
        baseUrl, method, body, cache: 'no-store', redactErrorDetails: true,
        logLabel: '/v1/companion', timeoutMs: 10_000, signal,
        ...(singleDispatch ? { transientGatewayRetries: 0 as const } : {}),
        ...(readOnly || singleDispatch ? { skipAutoRefresh: true, skipSessionInvalidation: true } : {}),
        allowedRedactedErrorCodes: ['HOME_DEVICE_CONFLICT', 'REVISION_CONFLICT', 'STALE_EXECUTOR', 'ACCOUNT_UNAVAILABLE',
          'OPERATION_CONFLICT', 'UPLOAD_EXPIRED', 'NOT_FOUND', 'INVALID_INPUT', 'PERMISSION_DENIED', 'STALE_REVISION', 'IDENTITY_MISMATCH',
          'DISCUSSION_ACTIVE', 'PLAN_OPEN', 'MESSAGE_DELETED', 'STOP_REQUESTED', 'CONVERSATION_NOT_FOUND', 'CONVERSATION_ARCHIVED',
          'CONVERSATION_DISSOLVED', 'EXECUTION_NOT_FOUND', 'TOKEN_EXPIRED', 'INVALID_TOKEN', 'AUTH_REQUIRED',
          'ROLE_REQUIRED', 'OWNER_REQUIRED', 'LAST_OWNER', 'ACTOR_NOT_OWNED', 'MEMBER_NOT_FOUND', 'MEMBER_LIMIT',
          'HUMAN_OWNER_REQUIRED', 'LIFECYCLE_UNAVAILABLE', 'UNSUPPORTED_OPERATION', 'MESSAGE_DELETE_FORBIDDEN',
          'TOPIC_LOCK_FORBIDDEN', 'TOPIC_RENAME_FORBIDDEN', 'TOPIC_TITLE_REQUIRED',
          'TOPIC_LOCKED', 'TOPIC_ROOT_DELETED', 'TOPIC_POST_FORBIDDEN', 'QUOTE_UNAVAILABLE', 'MENTION_UNAVAILABLE',
          'ALL_HUMANS_MENTION_FORBIDDEN', 'ALL_BOTS_MENTION_DISABLED', 'SLOWMODE_LIMITED', 'INVITE_REVOKE_UNSUPPORTED', ...joinControlErrors,
          ...(route === '/invite-links/preview' || route === '/invite-links/accept' || route === '/invite-links/request' || route.endsWith('/invite-links/revoke')
            ? inviteErrors
            : route === '/public-addresses/preview' || route === '/public-addresses/join' || route === '/public-addresses/request' ? addressErrors
              : route.startsWith('/inbox/') ? inboxErrors : [])],
        prepareHop,
        authAdmission() {
          try {
            assertOwner();
            assertCurrent?.();
            return true;
          } catch {
            return false;
          }
        },
        beforeHop() {
          assertOwner();
          assertCurrent?.();
        },
        ...(beforeDispatch ? { beforeDispatch() { assertOwner(); beforeDispatch(); } } : {}),
        headers: { 'X-Chat-Desktop': '1', 'X-Chat-Join-Control': '1', ...(actorId ? { 'X-Chat-Actor': actorId } : {}) },
      });
    } catch (error) {
      if (!(error instanceof ServerApiError) || error.statusCode === 0) throw error;
      throw new ChatResponseError(error.code, error.statusCode, error.retryAt);
    }
  };
}
