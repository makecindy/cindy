import { isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import { ServerApiError, type ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';

export const INVITE_PREVIEW_REFUSALS: readonly string[] = ['INVITATION_NOT_FOUND', 'INVITATION_UNAVAILABLE', 'ADDRESS_NOT_FOUND', 'ADDRESS_UNAVAILABLE'];
const INVITE_PREVIEW_ROUTES = new Set(['/invite-links/preview', '/public-addresses/preview']);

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
          'DISCUSSION_ACTIVE', 'PLAN_OPEN', 'MESSAGE_DELETED', 'STOP_REQUESTED', 'CONVERSATION_NOT_FOUND', 'CONVERSATION_ARCHIVED', 'EXECUTION_NOT_FOUND',
          'TOKEN_EXPIRED', 'INVALID_TOKEN', 'AUTH_REQUIRED',
          ...(INVITE_PREVIEW_ROUTES.has(route) ? INVITE_PREVIEW_REFUSALS : [])],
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
        headers: { 'X-Chat-Desktop': '1', ...(actorId ? { 'X-Chat-Actor': actorId } : {}) },
      });
    } catch (error) {
      if (!(error instanceof ServerApiError) || error.statusCode === 0) throw error;
      throw new ChatResponseError(error.code, error.statusCode, error.retryAt);
    }
  };
}
