import { createHash } from 'node:crypto';
import type { DeviceLinkClientOptions } from '@cindy/device-link';
import {
  crossRegionAccountKey,
  crossRegionMarkerPath,
  nodeCrossRegionMarkerFs,
  type CrossRegion,
  type CrossRegionMarkerFs,
} from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.js';
import { rethrowProviderShareError } from '../../../desktop/src/main/device-link/providerShareListAuthority.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import {
  createHostCrossRegionInvokePorts,
  type HostCrossRegionAvailabilityOptions,
  type HostCrossRegionContinuityWrapper,
  type HostCrossRegionInvokeOptions,
  type HostCrossRegionInvokePorts,
} from '../agent/wave4/providerShareCrossRegionInvokeCore.js';
import {
  createHostCrossRegionLiveCore,
  type HostCrossRegionClientConfig,
  type HostCrossRegionLinkClient,
  type HostCrossRegionLiveDevice,
  type HostCrossRegionLiveTimers,
  type HostCrossRegionLiveTimings,
} from '../agent/wave4/providerShareCrossRegionLiveCore.js';
import type { ProviderShareGuestLocalCrossRegion } from '../agent/wave4/providerShareGuestLocalCore.js';
import {
  createHostProviderShareGuestCrossRegion,
  type HostCrossRegionEndpoints,
  type HostCrossRegionGuestDeps,
} from './provider-share-guest-cross-region.js';

export const HOST_CROSS_REGION_GUEST_LIVE_ASSEMBLY_NOTES = {
  dormant: '休眠装配壳：不进 hostIpcEntries、不被生产模块导入、不注册通道、不改 B8 核心与 main.ts / device-link.ts / 桌面。',
  wrapB8: '通过装配层包装 B8 createHostProviderShareGuestCrossRegion：复用 B8 的链接解析与申请/查询/撤回，长连、定时刷新、退避、目录推送、实时在线态、对端重启和退出清连统一由 live 核心管理。',
  markerQueue: 'B8 与 live 共享同一串行标记写入队列，避免并发 markPresent 与 refresh 交错落盘。',
} as const;

const API_PREFIX = '/api/device-link/provider-shares/x';
const PEER_CODES = [
  'NOT_FOUND', 'CONFLICT', 'PERMISSION_DENIED', 'INVALID_PARAMS', 'BAD_REQUEST', 'RATE_LIMITED',
  'PROVIDER_SHARE_LINK_USED', 'PROVIDER_SHARE_LINK_EXPIRED', 'PROVIDER_SHARE_SELF', 'PROVIDER_SHARE_ALREADY_MEMBER',
  'PROVIDER_SHARE_IDENTITY_INVALID', 'PROVIDER_SHARE_CROSS_REGION_DISABLED',
];

export interface HostCrossRegionGuestLiveDeps extends HostCrossRegionGuestDeps {
  appVersion(): string;
  isWritable?(): boolean;
  createWebSocket?: DeviceLinkClientOptions['createWebSocket'];
  createClient?(config: HostCrossRegionClientConfig): HostCrossRegionLinkClient;
  wrapContinuity?: HostCrossRegionContinuityWrapper;
  timers?: HostCrossRegionLiveTimers;
  random?: () => number;
  timings?: HostCrossRegionLiveTimings;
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
  const source = notSent ?? error;
  const row = source && typeof source === 'object'
    ? source as { statusCode?: unknown; status?: unknown; httpStatus?: unknown; retryAt?: unknown }
    : {};
  const status = typeof row.statusCode === 'number' ? row.statusCode
    : typeof row.status === 'number' ? row.status
      : typeof row.httpStatus === 'number' ? row.httpStatus : undefined;
  const retryAt = typeof row.retryAt === 'number' && Number.isFinite(row.retryAt) ? row.retryAt : undefined;
  try {
    rethrowProviderShareError(source);
  } catch (mapped) {
    if (mapped && typeof mapped === 'object') {
      if (status !== undefined && (mapped as { statusCode?: unknown }).statusCode === undefined) {
        Object.assign(mapped, { statusCode: status });
      }
      if (retryAt !== undefined && (mapped as { retryAt?: unknown }).retryAt === undefined) {
        Object.assign(mapped, { retryAt });
      }
    }
    throw mapped;
  }
}

function alreadyMember(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { code?: unknown }).code === 'PROVIDER_SHARE_ALREADY_MEMBER';
}

function serializeMarkerFs(base: CrossRegionMarkerFs): CrossRegionMarkerFs {
  let tail = Promise.resolve();
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
  return {
    readText: file => base.readText(file),
    mkdirp: dir => enqueue(() => base.mkdirp(dir)),
    writeFile: (file, text) => enqueue(() => base.writeFile(file, text)),
    rename: (from, to) => enqueue(() => base.rename(from, to)),
    remove: file => enqueue(() => base.remove(file)),
  };
}

export function createHostProviderShareGuestCrossRegionLive(deps: HostCrossRegionGuestLiveDeps) {
  const endpoints = deps.endpoints ?? readAuthEndpoints;
  const peerRegion = (): CrossRegion => deps.authRealm() === 'cn' ? 'global' : 'cn';
  const sharedMarkerFs = serializeMarkerFs(deps.markerFs ?? nodeCrossRegionMarkerFs);

  const isWritable = (): boolean => {
    if (deps.isWritable && !deps.isWritable()) return false;
    try {
      deps.writable();
      return true;
    } catch {
      return false;
    }
  };

  const admitted = (beforeDispatch: () => void) => {
    const generation = deps.holdGeneration();
    return () => {
      if (deps.isWritable && !deps.isWritable()) refused();
      deps.writable();
      if (deps.holdGeneration() !== generation) refused();
      beforeDispatch();
    };
  };

  const b8 = createHostProviderShareGuestCrossRegion({
    ...deps,
    markerFs: sharedMarkerFs,
  });

  const live = createHostCrossRegionLiveCore({
    account() {
      const id = deps.userId();
      return id ? crossRegionAccountKey(deps.authRealm(), id) : null;
    },
    epoch: () => {
      const value = deps.epoch();
      return value === null ? null : JSON.stringify([value, deps.holdGeneration(), deps.authRealm()]);
    },
    peerRegion,
    isWritable,
    assertWritable: () => {
      if (deps.isWritable && !deps.isWritable()) refused();
      deps.writable();
    },
    ...(deps.onScopeChange ? { onInvalidated: deps.onScopeChange } : {}),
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
        method: 'POST',
        body,
        baseUrl: base,
        token: null,
        skipAutoRefresh: true,
        skipSessionInvalidation: true,
        ...(init.credential ? { headers: { Authorization: `ProviderShareGuest ${init.credential}` } } : {}),
        ...(init.signal ? { signal: init.signal } : {}),
        ...(init.expectedErrors ? { expectedErrors: init.expectedErrors } : {}),
        beforeDispatch: admitted(init.beforeDispatch),
        timeoutMs: 15_000,
        cache: 'no-store',
        logLabel: API_PREFIX,
        redactErrorDetails: true,
        allowedRedactedErrorCodes: PEER_CODES,
      }).catch(failed);
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('Invalid provider share response');
      }
      return value as Record<string, unknown>;
    },
    async identityCard(purpose, nonce, beforeDispatch) {
      const value = await deps.serverApi<{ card?: unknown }>('/api/me/identity-card', {
        baseUrl: new URL(endpoints(deps.authRealm()).authApiBaseUrl).origin,
        method: 'POST',
        body: { audience: 'cindy-provider-share', purpose, nonce },
        beforeDispatch: admitted(beforeDispatch),
        timeoutMs: 15_000,
        cache: 'no-store',
        logLabel: '/api/me/identity-card',
        redactErrorDetails: true,
        allowedRedactedErrorCodes: ['RATE_LIMITED', 'UNAUTHORIZED'],
      }).catch(failed);
      return value?.card;
    },
    device: (): HostCrossRegionLiveDevice | null => deps.device(),
    appVersion: () => deps.appVersion(),
    sha256Hex: value => createHash('sha256').update(value).digest('hex'),
    markerFile: dir => crossRegionMarkerPath(dir ?? deps.userDataDir),
    markerFs: sharedMarkerFs,
    ...(deps.createWebSocket ? { createWebSocket: deps.createWebSocket } : {}),
    ...(deps.createClient ? { createClient: deps.createClient } : {}),
    ...(deps.clock ? { clock: deps.clock } : {}),
    ...(deps.timers ? { timers: deps.timers } : {}),
    ...(deps.random ? { random: deps.random } : {}),
    ...(deps.timings ? { timings: deps.timings } : {}),
    ...(deps.log ? { log: deps.log } : {}),
  });

  const guestCrossRegion = {
    ...live.guestCrossRegion,
    start(
      events: Parameters<typeof live.guestCrossRegion.start>[0],
      options: Parameters<typeof live.guestCrossRegion.start>[1],
    ) {
      live.guestCrossRegion.start({
        changed: () => {
          deps.changed();
          return events.changed();
        },
        catalogChanged: agentDeviceId => events.catalogChanged(agentDeviceId),
        peerRestart: event => events.peerRestart(event),
      }, options);
    },
    stop() {
      live.guestCrossRegion.stop();
      b8.guestCrossRegion.stop();
    },
  };

  const local: ProviderShareGuestLocalCrossRegion = {
    resolve: intent => b8.local.resolve(intent),
    requests(guard, background) {
      const inner = b8.local.requests(guard, background);
      return {
        async preview(region, invitation) {
          try {
            return await inner.preview(region, invitation);
          } catch (error) {
            if (alreadyMember(error)) await live.markPresentAndRefresh(region);
            throw error;
          }
        },
        async sendRequest(region, invitation) {
          live.invalidateRegion(region);
          try {
            return await inner.sendRequest(region, invitation);
          } catch (error) {
            if (alreadyMember(error)) await live.markPresentAndRefresh(region);
            throw error;
          }
        },
        getRequest: (region, requestId, requestToken) => inner.getRequest(region, requestId, requestToken),
        async withdraw(region, requestId, requestToken) {
          live.invalidateRegion(region);
          await inner.withdraw(region, requestId, requestToken);
        },
        leave: (memberId, onLeft) => live.leave(memberId, onLeft, guard),
        refresh: region => live.refresh(region),
        waitForReceived: () => live.guestCrossRegion.waitForReceived(),
      };
    },
  };

  const ports = createHostCrossRegionInvokePorts(live, deps.wrapContinuity);

  return {
    guestCrossRegion,
    local,
    ports,
    live,
    b8,
  };
}

export type HostProviderShareGuestCrossRegionLive = ReturnType<typeof createHostProviderShareGuestCrossRegionLive>;
export type {
  HostCrossRegionAvailabilityOptions,
  HostCrossRegionContinuityWrapper,
  HostCrossRegionEndpoints,
  HostCrossRegionInvokeOptions,
  HostCrossRegionInvokePorts,
  HostCrossRegionLiveDevice,
  HostCrossRegionLiveTimers,
  HostCrossRegionLiveTimings,
};
