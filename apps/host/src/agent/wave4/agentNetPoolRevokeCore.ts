import { createHash, randomBytes } from 'node:crypto';
import { AgentNetSharingClient, type SharingRequestOptions } from '@cindy/agent-net';
import { identityFromSeed, signature } from '@cindy/agent-net-relay';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { createAgentNetPoolPublisher, isOwnedAgentNetPoolRoute } from '../../../../desktop/src/main/device-link/agentNetPoolPublishCore.js';
import { readSharingVault, validSharingRoute, type SharingVaultCodec } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';

export const DEFAULT_AVAILABILITY_REVOCATION_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 300_000] as const;

export interface HostAgentNetPoolRevokerPorts {
  profile: string;
  owner(): string | null | undefined;
  deviceId(): string | null | undefined;
  codec(): Pick<SharingVaultCodec, 'decrypt'> | null | undefined;
  assertWritable(): void;
  member(route: AgentNetSharingRoute, check: () => void): Promise<AgentNetClient | null>;
  identityCard(nonce: string, check: () => void): Promise<{ card: string; expiresAt: string }>;
  fetch(input: Parameters<typeof fetch>[0], init: RequestInit, beforeDispatch: () => void): Promise<Response>;
  warn?(message: string, details?: Record<string, unknown>): void;
}

function vaultReadOnly(): never {
  throw new Error('AGENT_NET_SHARING_VAULT_READ_ONLY');
}

export function createHostAgentNetPoolRevoker(ports: HostAgentNetPoolRevokerPorts) {
  function readVaultV2(owner: string, check: () => void) {
    check();
    const decoder = ports.codec();
    if (!decoder) throw new Error('AGENT_NET_SHARING_VAULT_UNAVAILABLE');
    const file = ownerScopedPath(ports.profile, owner, 'device-link-relay', 'agent-net', 'sharing-v2.enc');
    let ciphertext: string | null = null;
    const saved = readSharingVault(ports.profile, file, 2, {
      encrypt: vaultReadOnly,
      decrypt: cipher => decoder.decrypt(cipher),
    }, raw => { ciphertext = raw; });
    check();
    for (const entry of [...saved.routes, ...(saved.services ?? [])]) {
      if (!entry || entry.v !== 2 || !validSharingRoute(entry, () => !entry.guest && !entry.retired)) {
        throw new Error('AGENT_NET_SHARING_VAULT_UNREADABLE');
      }
    }
    check();
    return { saved, persisted: ciphertext !== null };
  }

  function captureScope(): () => void {
    ports.assertWritable();
    const owner = ports.owner();
    const device = ports.deviceId();
    if (!owner || !device) throw new ProviderShareScopeChangedError();
    return () => {
      ports.assertWritable();
      if (ports.owner() !== owner || ports.deviceId() !== device) throw new ProviderShareScopeChangedError();
    };
  }

  const publisher = createAgentNetPoolPublisher({
    deviceId: () => ports.deviceId(),
    route(shareId) {
      const check = captureScope();
      const owner = ports.owner()!;
      const { saved, persisted } = readVaultV2(owner, check);
      if (!persisted) return null;
      return saved.routes.find(entry => entry.kind === 'provider-share' && entry.resourceId === shareId) ?? null;
    },
    async request(route, path, options: SharingRequestOptions) {
      const scope = captureScope();
      const owner = ports.owner()!;
      const device = ports.deviceId()!;
      const check = () => {
        scope();
        if (options.isCurrent && !options.isCurrent()) throw new ProviderShareScopeChangedError();
      };
      check();
      const { saved, persisted } = readVaultV2(owner, scope);
      if (!persisted) throw new ProviderShareScopeChangedError();
      const member = await ports.member(route, check);
      check();
      if (
        !member || member.delegation || member.base !== route.server || member.rootPublicKey !== route.rootPublicKey
        || member.certificate.networkId !== route.networkId || member.certificate.deviceId !== device
        || member.identity.deviceId !== device || member.certificate.subject !== owner
      ) {
        throw new Error('AGENT_NET_SHARING_MEMBER_UNAVAILABLE');
      }
      const signer = identityFromSeed('cindy-agent-net/sharing-business/2', saved.seed, device);
      const client = new AgentNetSharingClient({
        base: route.server,
        networkId: route.networkId,
        rootPublicKey: route.rootPublicKey,
        privateSharing: false,
        ownerPinnedHttp: true,
        assertCurrent: check,
        hash: bytes => createHash('sha256').update(bytes).digest(),
        signer: {
          identity: signer,
          random: async () => randomBytes(18).toString('base64url'),
          sign: async data => signature(signer.signingPrivateKey, data),
        },
        fetch: (input, init) => {
          check();
          return ports.fetch(input, { ...init, redirect: 'error' }, check);
        },
        memberAuthorization: (method, resourcePath, body) => {
          check();
          return member.header(method, resourcePath, body);
        },
        getIdentityCard: nonce => ports.identityCard(nonce, check),
      });
      try {
        const value = await client.request(path, options);
        check();
        return value;
      } finally {
        client.close();
      }
    },
    captureScope,
  });

  async function disableAgentNetPool(shareId: string): Promise<void | 'retained'> {
    const scope = captureScope();
    const owner = ports.owner()!;
    const currentDevice = ports.deviceId()!;
    const { saved, persisted } = readVaultV2(owner, scope);
    const route = persisted
      ? saved.routes.find(entry => entry.kind === 'provider-share' && entry.resourceId === shareId) ?? null
      : null;
    if (!route || !isOwnedAgentNetPoolRoute(route, route.hostDeviceId)) {
      scope();
      ports.warn?.('no persisted Agent-Net pool route available for revocation; retaining registration', {
        shareId,
        hostDeviceId: currentDevice,
        persisted,
      });
      return 'retained';
    }
    if (route.hostDeviceId !== currentDevice) {
      scope();
      ports.warn?.('stale Agent-Net pool registration belongs to another device and cannot be revoked by this Host; retaining registration without blocking settings', {
        shareId,
        routeDeviceId: route.hostDeviceId,
        hostDeviceId: currentDevice,
      });
      return 'retained';
    }
    await publisher.disableAgentNetPoolPolicy(shareId);
  }

  return { disableAgentNetPool };
}

export interface HostAvailabilityRevocationTimers {
  setTimeout(work: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface HostAvailabilityRevocationSweepPorts {
  hasRegistrations(): boolean;
  revokeAll(signal: AbortSignal): Promise<void>;
  canRun(): boolean;
  captureOwner(): () => boolean;
  warn(message: string, details?: Record<string, unknown>): void;
  retryDelaysMs?: readonly number[];
  timers?: HostAvailabilityRevocationTimers;
}

const NODE_TIMERS: HostAvailabilityRevocationTimers = {
  setTimeout(work, ms) {
    const handle = setTimeout(work, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

export function createHostAvailabilityRevocationSweep(ports: HostAvailabilityRevocationSweepPorts) {
  const timers = ports.timers ?? NODE_TIMERS;
  const delays = ports.retryDelaysMs ?? DEFAULT_AVAILABILITY_REVOCATION_RETRY_DELAYS_MS;
  let stopped = false;
  let inFlight: Promise<void> | null = null;
  let activeAbort: AbortController | null = null;
  let rerunRequested = false;
  let retryTimer: unknown = null;
  let retryAttempt = 0;

  function clearRetry(): void {
    if (retryTimer !== null) {
      timers.clearTimeout(retryTimer);
      retryTimer = null;
    }
  }

  function hasPending(): boolean {
    try { return ports.hasRegistrations(); } catch { return false; }
  }

  function scheduleRetry(isOwnerCurrent: () => boolean): void {
    clearRetry();
    if (stopped || !isOwnerCurrent() || !ports.canRun() || !hasPending() || delays.length === 0) return;
    const delay = delays[Math.min(retryAttempt, delays.length - 1)];
    retryAttempt += 1;
    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      if (stopped || !isOwnerCurrent()) return;
      trigger();
    }, delay);
  }

  function run(): Promise<void> {
    const isOwnerCurrent = ports.captureOwner();
    const controller = new AbortController();
    activeAbort = controller;
    return (async () => {
      try {
        if (stopped || controller.signal.aborted || !isOwnerCurrent() || !ports.canRun() || !hasPending()) return;
        await ports.revokeAll(controller.signal);
        retryAttempt = 0;
      } catch (error) {
        if (!stopped && !controller.signal.aborted && isOwnerCurrent()) {
          ports.warn('deferred legacy standby revocation; keeping registrations for retry', {
            error: error instanceof Error ? error.message : String(error),
          });
          scheduleRetry(isOwnerCurrent);
        }
      }
    })().finally(() => {
      if (activeAbort === controller) activeAbort = null;
      inFlight = null;
      if (rerunRequested && !stopped) {
        rerunRequested = false;
        trigger();
      }
    });
  }

  function trigger(): void {
    if (stopped || !ports.canRun() || !hasPending()) return;
    clearRetry();
    if (inFlight) {
      rerunRequested = true;
      return;
    }
    inFlight = run();
  }

  function pause(): void {
    rerunRequested = false;
    clearRetry();
    activeAbort?.abort();
    activeAbort = null;
  }

  function stop(): void {
    stopped = true;
    rerunRequested = false;
    clearRetry();
    activeAbort?.abort();
    activeAbort = null;
  }

  async function whenIdle(): Promise<void> {
    while (inFlight) await inFlight;
  }

  return { trigger, pause, stop, whenIdle };
}
