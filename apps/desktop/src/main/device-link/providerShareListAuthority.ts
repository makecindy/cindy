import { PROVIDER_SHARE_AUTHORITY_GRACE_MS, type ProviderShareOwned } from '@cindy/device-link';

import { getPowerSleepTime } from '../sleepAware.js';
import { createIpcError, type IpcErrorCode } from '../../shared/ipc-errors.js';

export interface ProviderListTime { wall: number; mono: number; suspendedMs?: number }
export interface ProviderListConfirmed extends ProviderListTime { expired?: true }

export function providerListTime(received = false): ProviderListTime {
  const wall = Date.now(), mono = performance.now();
  return received && process.platform === 'darwin'
    ? { wall, mono, suspendedMs: getPowerSleepTime(mono).suspendedMs } : { wall, mono };
}

export function providerListElapsed(start: ProviderListTime, end: ProviderListTime): number {
  const suspended = start.suspendedMs !== undefined && end.suspendedMs !== undefined
    ? Math.max(0, end.suspendedMs - start.suspendedMs) : 0;
  return Math.max(0, end.wall - start.wall - suspended, end.mono - start.mono - suspended);
}

export function remainingAuthorityGraceMs(
  confirmed: ProviderListConfirmed | undefined,
  at?: ProviderListTime,
): number {
  if (!confirmed || confirmed.expired) return 0;
  const remaining = Math.max(0, PROVIDER_SHARE_AUTHORITY_GRACE_MS
    - providerListElapsed(confirmed, at ?? providerListTime(confirmed.suspendedMs !== undefined)));
  if (remaining === 0) confirmed.expired = true;
  return remaining;
}

export interface ProviderShareMemberIdentity {
  sourceKey: string;
  shareId: string;
  providerId: string;
  hostDeviceId: string;
  memberId: string;
  joinedAt: string;
}

export interface ProviderShareMemberCommit {
  member?: ProviderShareMemberIdentity;
  isCurrent(): boolean;
  allowsResume(): boolean;
}

type ProviderShareMemberStatus = 'active' | 'paused' | 'removed';

interface ProviderShareCommitHealth {
  revision: number;
  evidenceRevision?: number;
  invalidatedRevision?: number;
  confirmed?: ProviderListConfirmed;
}

export interface ProviderShareMemberCommitSource<H extends ProviderShareCommitHealth> {
  key: string;
  state: { lists: Map<string, unknown[]>; providerListHealth: Map<string, H> };
  current(): boolean;
  recordChange?(member: ProviderShareMemberIdentity, status: Exclude<ProviderShareMemberStatus, 'active'>): void;
}

export function matchesProviderShareMember(share: ProviderShareOwned, member: ProviderShareMemberIdentity): boolean {
  return share.shareId === member.shareId && share.providerId === member.providerId && share.hostDeviceId === member.hostDeviceId;
}

export function captureProviderShareMemberCommitFrom<H extends ProviderShareCommitHealth>(
  source: ProviderShareMemberCommitSource<H> | undefined,
  memberId: string,
): (status: ProviderShareMemberStatus) => ProviderShareMemberCommit {
  const key = source?.key ?? '', state = source?.state;
  const owned = () => state?.lists.get(key) as ProviderShareOwned[] | undefined;
  const health = state?.providerListHealth.get(key), revision = health?.revision;
  const original = owned()?.find(share => share.members.some(member => member.memberId === memberId));
  const saved = original?.members.find(member => member.memberId === memberId);
  const member = original && saved ? { sourceKey: key, shareId: original.shareId, providerId: original.providerId,
    hostDeviceId: original.hostDeviceId, memberId, joinedAt: saved.joinedAt } : undefined;
  const matchesCached = () => !!member && !!source?.current()
    && owned()?.some(share => matchesProviderShareMember(share, member)
      && share.members.some(row => row.memberId === memberId && row.joinedAt === member.joinedAt)) === true;
  const removalCurrent = () => !!member && !!source?.current()
    && !owned()?.some(share => share.shareId === member.shareId
      && share.members.some(row => row.memberId === memberId && (!matchesProviderShareMember(share, member) || row.joinedAt !== member.joinedAt)));
  const quiescent = health?.confirmed && revision === health.evidenceRevision;
  return (status) => {
    if (!source || !state || !member || !(status === 'removed' ? removalCurrent() : matchesCached())) {
      return { member, isCurrent: () => false, allowsResume: () => false };
    }
    const current = state.providerListHealth.get(key);
    const resume = !!quiescent && current === health && current?.revision === revision;
    const next: H | undefined = current && { ...current, revision: current.revision + 1, invalidatedRevision: current.revision + 1 };
    if (next) state.providerListHealth.set(key, next);
    if (status !== 'active' || resume) {
      state.lists.set(key, (owned() ?? []).map(share => !matchesProviderShareMember(share, member) ? share : ({ ...share,
        members: share.members.flatMap(row => row.memberId !== memberId || row.joinedAt !== member.joinedAt ? [row]
          : status === 'removed' ? [] : [{ ...row, status }]),
      })));
      if (status !== 'active') source.recordChange?.(member, status);
    }
    const isCurrent = status === 'removed' ? removalCurrent : matchesCached;
    return { member, isCurrent, allowsResume: () => resume && isCurrent() && !!next?.confirmed
      && state.providerListHealth.get(key) === next && next.revision === (revision ?? 0) + 1
      && remainingAuthorityGraceMs(next.confirmed) > 0 };
  };
}

const RELAY_TRANSITION_FAILURES = new Set([
  'AGENT_NET_SHARING_MEMBER_UNAVAILABLE',
  'INVALID_SHARING_RESPONSE',
  'AGENT_NET_NETWORK_ERROR',
  'AGENT_NET_REQUEST_TIMEOUT',
]);

function isRelayTransitionFailure(row: { code?: string; message?: string } | null | undefined): boolean {
  return RELAY_TRANSITION_FAILURES.has(row?.code ?? '') || RELAY_TRANSITION_FAILURES.has(row?.message ?? '');
}

export function isTransientProviderListFailure(error: unknown): boolean {
  const row = error as { status?: number; statusCode?: number; httpStatus?: number; code?: string; name?: string; message?: string } | null | undefined;
  const status = row?.statusCode ?? row?.status ?? row?.httpStatus;
  if (status === 401 || status === 403 || row?.code === 'PERMISSION_DENIED' || row?.code === 'UNAUTHORIZED' || row?.code === 'FORBIDDEN') return false;
  if (status === 200 && row?.code === 'EMPTY_RESPONSE') return true;
  return error instanceof TypeError || row?.name === 'TimeoutError' || row?.name === 'AbortError'
    || row?.message === 'AGENT_NET_DIRECTORY_DEADLINE' || row?.code === 'NETWORK_ERROR' || row?.code === 'RATE_LIMITED'
    || status === undefined && isRelayTransitionFailure(row)
    || status === 0 || status === 408 || status === 429 || status !== undefined && status >= 500 && status < 600;
}

export function providerListConfirmationAfterFailure(
  confirmed: ProviderListConfirmed | undefined,
  error: unknown,
): ProviderListConfirmed | undefined {
  return isTransientProviderListFailure(error) ? confirmed : undefined;
}

export const PROVIDER_SHARE_ACTIONABLE_CODES: Readonly<Record<string, IpcErrorCode>> = {
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'PRECONDITION_FAILED',
  PERMISSION_DENIED: 'PERMISSION_DENIED',
  INVALID_PARAMS: 'INVALID_PARAMS',
  BAD_REQUEST: 'INVALID_PARAMS',
  RATE_LIMITED: 'PRECONDITION_FAILED',
  PROVIDER_SHARE_LINK_USED: 'PROVIDER_SHARE_LINK_USED',
  PROVIDER_SHARE_LINK_EXPIRED: 'PROVIDER_SHARE_LINK_EXPIRED',
  PROVIDER_SHARE_SELF: 'PROVIDER_SHARE_SELF',
  PROVIDER_SHARE_ALREADY_MEMBER: 'PROVIDER_SHARE_ALREADY_MEMBER',
  PROVIDER_SHARE_IDENTITY_INVALID: 'PROVIDER_SHARE_IDENTITY_INVALID',
  PROVIDER_SHARE_NOT_HOST_DEVICE: 'PROVIDER_SHARE_NOT_HOST_DEVICE',
  PROVIDER_SHARE_CROSS_REGION_DISABLED: 'PROVIDER_SHARE_CROSS_REGION_DISABLED',
};

export function rethrowProviderShareError(error: unknown): never {
  const row = error && typeof error === 'object'
    ? error as { code?: unknown; statusCode?: unknown; status?: unknown; httpStatus?: unknown; retryAt?: unknown }
    : {};
  const code = row.code;
  const mapped = typeof code === 'string' && Object.hasOwn(PROVIDER_SHARE_ACTIONABLE_CODES, code) ? PROVIDER_SHARE_ACTIONABLE_CODES[code] : undefined;
  const status = typeof row.statusCode === 'number' ? row.statusCode
    : typeof row.status === 'number' ? row.status
      : typeof row.httpStatus === 'number' ? row.httpStatus : undefined;
  const retryAt = typeof row.retryAt === 'number' && Number.isFinite(row.retryAt) ? row.retryAt : undefined;
  const rateLimited = code === 'RATE_LIMITED' || status === 429;
  if (mapped) {
    const ipcError = createIpcError(mapped, 'Provider share request rejected');
    if (rateLimited) {
      Object.assign(ipcError, { statusCode: 429, ...(retryAt !== undefined ? { retryAt } : {}) });
    }
    throw ipcError;
  }
  if (code === 'NETWORK_ERROR') {
    const ipcError = createIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider share service unreachable');
    if (rateLimited) {
      Object.assign(ipcError, { statusCode: 429, ...(retryAt !== undefined ? { retryAt } : {}) });
    }
    throw ipcError;
  }
  throw error;
}
