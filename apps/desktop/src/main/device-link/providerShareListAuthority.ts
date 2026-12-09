import { PROVIDER_SHARE_AUTHORITY_GRACE_MS } from '@cindy/device-link';

import type { IpcErrorCode } from '../../shared/ipc-errors.js';

export interface ProviderListConfirmed { wall: number; mono: number; expired?: true }

export function remainingAuthorityGraceMs(
  confirmed: ProviderListConfirmed | undefined,
  at?: { wall: number; mono: number },
): number {
  if (!confirmed || confirmed.expired) return 0;
  const remaining = Math.max(0, PROVIDER_SHARE_AUTHORITY_GRACE_MS
    - Math.max(0, (at?.wall ?? Date.now()) - confirmed.wall, (at?.mono ?? performance.now()) - confirmed.mono));
  if (remaining === 0) confirmed.expired = true;
  return remaining;
}

export function isTransientProviderListFailure(error: unknown): boolean {
  const row = error as { status?: number; statusCode?: number; httpStatus?: number; code?: string; name?: string; message?: string } | null | undefined;
  const status = row?.statusCode ?? row?.status ?? row?.httpStatus;
  if (status === 401 || status === 403) return false;
  return error instanceof TypeError || row?.name === 'TimeoutError' || row?.name === 'AbortError'
    || row?.message === 'AGENT_NET_DIRECTORY_DEADLINE' || row?.code === 'NETWORK_ERROR' || row?.code === 'RATE_LIMITED'
    || status === 0 || status === 408 || status === 429 || status !== undefined && status >= 500 && status < 600;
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
