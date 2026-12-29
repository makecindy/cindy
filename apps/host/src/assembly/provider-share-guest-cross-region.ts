import { createHash } from 'node:crypto';
import {
  crossRegionAccountKey,
  crossRegionMarkerPath,
  type CrossRegion,
  type CrossRegionMarkerFs,
} from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.js';
import { rethrowProviderShareError } from '../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import {
  createHostCrossRegionGuest,
  type HostCrossRegionDevice,
} from '../agent/wave4/providerShareGuestCrossRegionCore.js';
import type { HostCrossRegionMarkerWriteSerializer } from '../agent/wave4/providerShareCrossRegionHostCore.js';
import type { ProviderShareGuestLocalCrossRegion } from '../agent/wave4/providerShareGuestLocalCore.js';
import type { createHostServerApi } from '../server-api.js';

export const HOST_CROSS_REGION_GUEST_ASSEMBLY_NOTES = {
  dormant: '只提供工厂，没有生产导入者；第 7b 切换包把 guestCrossRegion 交给 createHostProviderShareGuest，把 local 交给 createHostProviderShareGuestLocal。',
  writable: 'writable 传 B2 写闸 grant 的 check（发起方、租约、hold、代次）加 profile 准入；每次对端请求、身份卡和标记落盘前都调用。',
  epoch: 'epoch 必须带 owner 生命周期、ownerScopeKey、端点、sharingPolicyGeneration 和 hold 代次，未登录、边界未决或 hold 时为 null；onScopeChange 接 hold、边界和换号事件。',
} as const;

const API_PREFIX = '/api/device-link/provider-shares/x';
const PEER_CODES = [
  'NOT_FOUND', 'CONFLICT', 'PERMISSION_DENIED', 'INVALID_PARAMS', 'BAD_REQUEST', 'RATE_LIMITED',
  'PROVIDER_SHARE_LINK_USED', 'PROVIDER_SHARE_LINK_EXPIRED', 'PROVIDER_SHARE_SELF', 'PROVIDER_SHARE_ALREADY_MEMBER',
  'PROVIDER_SHARE_IDENTITY_INVALID', 'PROVIDER_SHARE_CROSS_REGION_DISABLED',
];

export interface HostCrossRegionEndpoints {
  authApiBaseUrl: string;
  deviceLinkApiBaseUrl?: string;
}

export interface HostCrossRegionGuestDeps {
  serverApi: ReturnType<typeof createHostServerApi>;
  authRealm(): CrossRegion;
  userId(): string | null;
  epoch(): string | null;
  onScopeChange?(listener: () => void): () => void;
  userDataDir: string;
  device(): HostCrossRegionDevice | null;
  writable(): void;
  holdGeneration(): number;
  changed(): void;
  endpoints?(region: CrossRegion): HostCrossRegionEndpoints;
  markerFs?: CrossRegionMarkerFs;
  serializeMarkerWrite?: HostCrossRegionMarkerWriteSerializer;
  clock?: { wall(): number; mono(): number };
  recoveryIntervalMs?: number;
  log?: { warn(message: string, detail?: Record<string, unknown>): void };
}

function refused(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider sharing is no longer available');
}

function origin(value: string | undefined): string {
  if (!value) throwIpcError('REGION_MISMATCH', 'This link belongs to another Cindy service');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throwIpcError('REGION_MISMATCH', 'This link belongs to another Cindy service');
  }
  return url.origin;
}

function failed(error: unknown): never {
  const notSent = (error as { code?: unknown; cause?: unknown } | null)?.code === 'REQUEST_NOT_SENT'
    ? (error as { cause?: unknown }).cause : undefined;
  rethrowProviderShareError(notSent ?? error);
}

export function createHostProviderShareGuestCrossRegion(deps: HostCrossRegionGuestDeps) {
  const endpoints = deps.endpoints ?? readAuthEndpoints;
  const peerRegion = (): CrossRegion => deps.authRealm() === 'cn' ? 'global' : 'cn';
  const admitted = (beforeDispatch: () => void) => {
    const generation = deps.holdGeneration();
    return () => {
      try {
        deps.writable();
      } catch {
        refused();
      }
      if (deps.holdGeneration() !== generation) refused();
      beforeDispatch();
    };
  };
  const guest = createHostCrossRegionGuest({
    account() {
      const id = deps.userId();
      return id ? crossRegionAccountKey(deps.authRealm(), id) : null;
    },
    epoch: () => deps.epoch(),
    ...(deps.onScopeChange ? { onScopeChange: deps.onScopeChange } : {}),
    peerRegion,
    ...(deps.clock ? { clock: deps.clock } : {}),
    markerFile: () => crossRegionMarkerPath(deps.userDataDir),
    ...(deps.markerFs ? { markerFs: deps.markerFs } : {}),
    ...(deps.serializeMarkerWrite ? { serializeMarkerWrite: deps.serializeMarkerWrite } : {}),
    assertMarkerWritable: () => deps.writable(),
    changed: () => deps.changed(),
    ...(deps.log ? { log: deps.log } : {}),
    ...(deps.recoveryIntervalMs !== undefined ? { recoveryIntervalMs: deps.recoveryIntervalMs } : {}),
    async peerBase(region) {
      const peer = origin(endpoints(region).deviceLinkApiBaseUrl);
      const local = endpoints(deps.authRealm());
      if (peer === origin(local.deviceLinkApiBaseUrl) || peer === new URL(local.authApiBaseUrl).origin) {
        throwIpcError('REGION_MISMATCH', 'This link belongs to another Cindy service');
      }
      return peer;
    },
    async peerRequest(base, path, body, init) {
      const value = await deps.serverApi<unknown>(`${API_PREFIX}${path}`, {
        method: 'POST', body, baseUrl: base, token: null, skipAutoRefresh: true, skipSessionInvalidation: true,
        ...(init.credential ? { headers: { Authorization: `ProviderShareGuest ${init.credential}` } } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
        beforeDispatch: admitted(init.beforeDispatch), timeoutMs: 15_000, cache: 'no-store', logLabel: API_PREFIX,
        redactErrorDetails: true, allowedRedactedErrorCodes: PEER_CODES,
      }).catch(failed);
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid provider share response');
      return value as Record<string, unknown>;
    },
    async identityCard(purpose, nonce, beforeDispatch) {
      const value = await deps.serverApi<{ card?: unknown }>('/api/me/identity-card', {
        baseUrl: new URL(endpoints(deps.authRealm()).authApiBaseUrl).origin, method: 'POST',
        body: { audience: 'cindy-provider-share', purpose, nonce },
        beforeDispatch: admitted(beforeDispatch), timeoutMs: 15_000, cache: 'no-store', logLabel: '/api/me/identity-card',
        redactErrorDetails: true, allowedRedactedErrorCodes: ['RATE_LIMITED', 'UNAUTHORIZED'],
      }).catch(failed);
      return value?.card;
    },
    device: () => deps.device(),
    sha256Hex: value => createHash('sha256').update(value).digest('hex'),
  });
  const local: ProviderShareGuestLocalCrossRegion = {
    resolve: intent => guest.resolve(intent),
    requests: (guard, background) => guest.requests(guard, background),
  };
  return { guestCrossRegion: guest.guestCrossRegion, local, received: guest.received };
}

export type HostProviderShareGuestCrossRegion = ReturnType<typeof createHostProviderShareGuestCrossRegion>;
