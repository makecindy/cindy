import { createHash } from 'node:crypto';
import type { Delegation, GrantKind } from '@cindy/agent-net-protocol';
import { createLogger } from '../logger.js';

const log = createLogger('device-link');
const ref = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
const ERROR_CODES = new Set([
  'AGENT_NET_OWNER_CHANGED', 'AGENT_NET_SHARING_CLOSED', 'AGENT_NET_SHARING_HOST_UNAVAILABLE',
  'AGENT_NET_SHARING_SERVICES_UNAVAILABLE', 'AGENT_NET_SHARING_VAULT_UNREADABLE', 'AGENT_NET_SHARING_VAULT_UNAVAILABLE',
  'AGENT_NET_SHARING_ROUTE_CONFLICT', 'AGENT_NET_SHARING_MEMBER_UNAVAILABLE', 'INVALID_AGENT_NET_SHARING_RESOURCE',
  'INVALID_SHARING_RESPONSE', 'SHARING_REQUEST_TOO_LARGE', 'SHARING_RESPONSE_TOO_LARGE',
  'AGENT_NET_RENEW_TIMEOUT', 'AGENT_NET_SOCKET_CLOSED', 'AGENT_NET_IDENTITY_CHANGED',
  'AGENT_NET_HANDSHAKE_TIMEOUT',
  'AGENT_NET_NETWORK_ERROR', 'AGENT_NET_REQUEST_TIMEOUT', 'AGENT_NET_REQUEST_FAILED',
  'AGENT_NET_WORKER_START_TIMEOUT', 'AGENT_NET_WORKER_FAILED', 'AGENT_NET_WORKER_EXITED',
  'AGENT_NET_CLOSED_4410', 'AGENT_NET_CLOSED_4408', 'AGENT_NET_CLOSED_4401', 'AGENT_NET_CLOSED_4403',
  'AGENT_NET_DELEGATION_EXPIRED',
  'AGENT_NET_SHARING_ABORTED', 'AGENT_NET_SHARING_REQUEST_CHANGED', 'AGENT_NET_SHARING_FAILED',
  'UNTRUSTED_AGENT_NET_SHARING_TRANSPORT', 'UNTRUSTED_DELEGATION_REQUEST',
  'SHARING_AUTHORIZATION_DENIED', 'SHARING_AUTHORIZATION_FAILED', 'INVALID_AGENT_NET_IDENTITY_CARD',
  'DELEGATION_REQUEST_EXPIRED', 'GRANT_INVALID', 'PERMISSION_DENIED', 'NOT_FOUND',
  'DEVICE_LINK_NOT_CONNECTED', 'INVALID_PARAMS', 'CONFLICT', 'SERVER_ERROR', 'INTERNAL_ERROR',
  'EMPTY_RESPONSE', 'UNSUPPORTED_CAPABILITY', 'PRECONDITION_FAILED',
  'UNAUTHORIZED', 'NETWORK_ERROR', 'RATE_LIMITED', 'TOO_MANY_REQUESTS',
  'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
]);

const MESSAGE_ERROR_CODES: ReadonlyMap<string, string> = new Map([
  ['Conflicting sharedTask revision', 'SHARED_TASK_CONFLICTING_REVISION'],
  ['Invalid sharedTask member revision', 'SHARED_TASK_INVALID_MEMBER_REVISION'],
  ['Closed sharedTask cannot reopen', 'SHARED_TASK_CLOSED_REOPEN'],
  ['Revoked sharedTask member cannot return', 'SHARED_TASK_REVOKED_MEMBER_RETURN'],
  ['SharedTask authority scope mismatch', 'SHARED_TASK_AUTHORITY_SCOPE_MISMATCH'],
  ['SharedTask scope changed', 'SHARED_TASK_SCOPE_CHANGED'],
  ['SharedTask account or region changed', 'SHARED_TASK_SCOPE_CHANGED'],
  ['SharedTask host generation changed', 'SHARED_TASK_HOST_CHANGED'],
  ['SharedTask is not hosted by this device', 'SHARED_TASK_NOT_HOSTED_HERE'],
  ['SharedTask is not hosted here', 'SHARED_TASK_NOT_HOSTED_HERE'],
  ['SharedTask is not active here', 'SHARED_TASK_NOT_ACTIVE_HERE'],
  ['SharedTask is closed locally', 'SHARED_TASK_CLOSED_LOCALLY'],
  ['Shared task was closed', 'SHARED_TASK_CLOSED_LOCALLY'],
  ['SharedTask task is unavailable', 'SHARED_TASK_TASK_UNAVAILABLE'],
  ['SharedTask journal scope mismatch', 'SHARED_TASK_JOURNAL_SCOPE_MISMATCH'],
  ['Invalid sharedTask snapshot', 'SHARED_TASK_SNAPSHOT_INVALID'],
  ['Invalid sharedTask response', 'SHARED_TASK_RESPONSE_INVALID'],
  ['Invalid sharedTask identifier', 'SHARED_TASK_IDENTIFIER_INVALID'],
  ['Invalid sharedTask device identifier', 'SHARED_TASK_DEVICE_ID_INVALID'],
  ['Invalid sharedTask label', 'SHARED_TASK_LABEL_INVALID'],
  ['Invalid sharedTask title', 'SHARED_TASK_TITLE_INVALID'],
  ['Invalid sharedTask number', 'SHARED_TASK_NUMBER_INVALID'],
  ['Invalid sharedTask list', 'SHARED_TASK_LIST_INVALID'],
  ['Invalid sharedTask revision', 'SHARED_TASK_REVISION_INVALID'],
  ['Invalid sharedTask status', 'SHARED_TASK_STATUS_INVALID'],
  ['Invalid sharedTask guests', 'SHARED_TASK_GUESTS_INVALID'],
  ['Duplicate sharedTask member', 'SHARED_TASK_DUPLICATE_MEMBER'],
  ['Invalid member devices', 'SHARED_TASK_MEMBER_DEVICES_INVALID'],
  ['Duplicate sharedTask device', 'SHARED_TASK_DUPLICATE_DEVICE'],
  ['SharedTask response scope mismatch', 'SHARED_TASK_RESPONSE_SCOPE_MISMATCH'],
]);

function upgradeStatus(value: unknown): number | undefined {
  const match = typeof value === 'string' ? /^AGENT_NET_UPGRADE_([1-5]\d{2})$/.exec(value) : null;
  return match && match[0] === value ? Number(match[1]) : undefined;
}

function validHttpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

export function classifyAgentNetSharingError(rawError: unknown): { code: string; status?: number } {
  const error = rawError && typeof rawError === 'object'
    ? rawError as { code?: unknown; message?: unknown; name?: unknown; status?: unknown; statusCode?: unknown; cause?: unknown } : null;
  let cause: unknown = error;
  let knownCode: string | undefined;
  let extractedStatus: number | undefined;
  for (let depth = 0; depth < 3 && cause && typeof cause === 'object'; depth++) {
    const item = cause as { code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown; cause?: unknown };
    if (extractedStatus === undefined) {
      extractedStatus = validHttpStatus(item.status) ?? validHttpStatus(item.statusCode);
    }
    if (!knownCode) {
      knownCode = [item.code, item.message].find(value => typeof value === 'string'
        && (ERROR_CODES.has(value) || upgradeStatus(value) !== undefined)) as string | undefined;
      if (!knownCode && typeof item.message === 'string') {
        knownCode = MESSAGE_ERROR_CODES.get(item.message);
      }
    }
    if (knownCode && extractedStatus !== undefined) break;
    cause = item.cause;
  }
  const code = knownCode
    ?? (error?.name === 'AbortError' ? 'ABORTED' : error?.name === 'TimeoutError' ? 'TIMEOUT' : 'OTHER');
  const status = upgradeStatus(knownCode) ?? extractedStatus;
  return status !== undefined ? { code, status } : { code };
}

export interface AgentNetSharingDiagnostic {
  stage: 'acquire' | 'connect' | 'renew' | 'replace' | 'authorize' | 'issue' | 'relay-close' | 'close';
  outcome: 'started' | 'ok' | 'denied' | 'failed' | 'closed';
  grant?: Pick<Delegation, 'id' | 'expiresAt'>;
  activeGrant?: Pick<Delegation, 'id' | 'expiresAt'>;
  requestId?: string;
  requestExpiresAt?: number;
  memberVersion?: number;
  startedAt?: number;
  closeCode?: number;
  serverReason?: string;
  retryMs?: number;
  error?: unknown;
}

export function createAgentNetSharingDiagnostics(context: {
  kind: GrantKind; resourceId: string; role: 'host' | 'guest';
}, emit: (message: string) => void = message => log.info(message)) {
  const resource = ref(context.kind + ':' + context.resourceId);
  let failures = 0, suppressed = 0, lastFailure = '', lastReportedAt = 0;
  return (event: AgentNetSharingDiagnostic): void => {
    const now = Date.now();
    const { code, status } = classifyAgentNetSharingError(event.error);
    const isGuestFailure = context.role === 'guest' && event.outcome === 'failed';
    const isHostFailure = context.role === 'host' && (event.outcome === 'denied' || event.outcome === 'failed');
    const isRecoveryOk = event.outcome === 'ok' && (
      context.role === 'host'
        ? (event.stage === 'issue' || (event.stage === 'authorize' && lastFailure.startsWith('authorize:')))
        : (event.stage === 'replace' || event.stage === 'connect')
    );
    if (isGuestFailure || isHostFailure) {
      failures++;
      const failure = `${event.stage}:${event.outcome}:${code}:${status ?? ''}`;
      if (failure === lastFailure && now >= lastReportedAt && now - lastReportedAt < 60_000) { suppressed++; return; }
      lastFailure = failure; lastReportedAt = now;
    } else if (failures && event.outcome !== 'closed' && !isRecoveryOk) {
      return;
    }
    const includeFailureStats = context.role === 'host' ? (failures > 1 || suppressed > 0) : failures > 0;
    const fields = {
      kind: context.kind, role: context.role, resource, stage: event.stage, outcome: event.outcome,
      ...(event.requestId ? { request: ref(event.requestId) } : {}),
      ...(event.requestExpiresAt !== undefined ? { requestRemainingMs: Math.round(event.requestExpiresAt - now) } : {}),
      ...(event.grant ? { grant: ref(event.grant.id), remainingMs: Math.round(event.grant.expiresAt - now) } : {}),
      ...(event.activeGrant ? { activeGrant: ref(event.activeGrant.id), activeRemainingMs: Math.round(event.activeGrant.expiresAt - now) } : {}),
      ...(event.memberVersion !== undefined ? { memberVersion: event.memberVersion } : {}),
      ...(event.startedAt !== undefined ? { elapsedMs: Math.max(0, now - event.startedAt) } : {}),
      ...(event.closeCode !== undefined ? { closeCode: event.closeCode } : {}),
      ...(event.serverReason !== undefined ? { serverReason: ['access unavailable', 'access revoked', 'credential expired', 'network moved', 'service restart', 'heartbeat timeout', 'empty'].includes(event.serverReason)
        ? event.serverReason : 'other' } : {}),
      ...(event.retryMs !== undefined ? { retryMs: event.retryMs } : {}),
      ...(event.error !== undefined ? { code, ...(status !== undefined ? { status } : {}) } : {}),
      ...(includeFailureStats ? { failures, suppressed } : {}),
    };
    emit('agent-net sharing diagnostic ' + JSON.stringify(fields));
    suppressed = 0;
    if (isRecoveryOk) {
      failures = 0; lastFailure = '';
    }
  };
}
