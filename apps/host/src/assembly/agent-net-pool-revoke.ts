import { AsyncLocalStorage } from 'node:async_hooks';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import type { SharingVaultCodec } from '../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import {
  createHostAgentNetPoolRevoker,
  createHostAvailabilityRevocationSweep,
} from '../agent/wave4/agentNetPoolRevokeCore.js';
import type { createHostServerApi } from '../server-api.js';

export interface HostLegacyShareAvailabilityDisableOptions {
  signal?: AbortSignal;
  background?: boolean;
}

export interface HostLegacyShareAvailabilityDisablerPorts {
  serverApi: ReturnType<typeof createHostServerApi>;
  deviceLinkApiBaseUrl(): string | null | undefined;
  activeOwnerScopeKey(): string;
  isAppSessionBoundaryPending(): boolean;
  assertWritable(): void;
}

export function createHostLegacyShareAvailabilityDisabler(ports: HostLegacyShareAvailabilityDisablerPorts) {
  return async function disableShareAvailability(
    shareId: string,
    options?: HostLegacyShareAvailabilityDisableOptions,
  ): Promise<void> {
    const owner = ports.activeOwnerScopeKey();
    const check = () => {
      if (ports.isAppSessionBoundaryPending() || ports.activeOwnerScopeKey() !== owner) {
        throw new Error('Provider share account changed');
      }
      ports.assertWritable();
    };
    check();
    const baseUrl = ports.deviceLinkApiBaseUrl();
    if (!baseUrl) throw new Error('Device Link endpoint is unavailable');
    await ports.serverApi(`/api/device-link/provider-shares/availability/${encodeURIComponent(shareId)}/disable`, {
      baseUrl,
      method: 'POST',
      body: {},
      beforeDispatch: check,
      authAdmission: () => { check(); return true; },
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.background ? { skipAutoRefresh: true, skipSessionInvalidation: true } : {}),
      timeoutMs: 15_000,
      cache: 'no-store',
      allowedRedactedErrorCodes: ['NOT_FOUND'],
      logLabel: '/api/device-link/provider-shares/availability',
      redactErrorDetails: true,
    });
  };
}

export interface HostAvailabilityRevocationDeviceLink {
  state(): { status: string };
  relay: { onChanged(listener: () => void): () => void };
  agentNetSharingNode(): {
    currentMember(): AgentNetClient | null;
    onDelegationsChange(listener: (socket: unknown) => void): () => void;
  } | null;
  resolveAgentNetPoolMember(check: () => void): Promise<AgentNetClient | null>;
}

export interface HostAvailabilityRevocationPorts {
  profile: string;
  owner(): string | null | undefined;
  deviceId(): string | null | undefined;
  realm(): 'cn' | 'global';
  codec(): Pick<SharingVaultCodec, 'decrypt'> | null | undefined;
  authApiBaseUrl(): string | null | undefined;
  serverApi: ReturnType<typeof createHostServerApi>;
  outboundFetch(input: Parameters<typeof fetch>[0], init: RequestInit, beforeDispatch: () => void): Promise<Response>;
  disableShareAvailability(shareId: string, options?: HostLegacyShareAvailabilityDisableOptions): Promise<void>;
  assertWritable(): void;
  holdGeneration?(): number;
  runScoped?<T>(work: () => Promise<T>): Promise<T>;
  canRun(): boolean;
  captureOwner(): () => boolean;
  deviceLink(): HostAvailabilityRevocationDeviceLink | null;
  warn(message: string, details?: Record<string, unknown>): void;
}

export function createHostAvailabilityRevocation(ports: HostAvailabilityRevocationPorts) {
  const sweepScope = new AsyncLocalStorage<{ readonly holdGeneration: number; readonly signal: AbortSignal }>();
  const assertWritable = () => {
    ports.assertWritable();
    const activeSweep = sweepScope.getStore();
    if (!activeSweep) return;
    if (activeSweep.signal.aborted) throw new Error('HOST_REQUEST_INTERRUPTED');
    if (ports.holdGeneration && ports.holdGeneration() !== activeSweep.holdGeneration) {
      throw new Error('HOST_REQUEST_INTERRUPTED');
    }
  };

  const revoker = createHostAgentNetPoolRevoker({
    profile: ports.profile,
    owner: ports.owner,
    deviceId: ports.deviceId,
    realm: ports.realm,
    codec: ports.codec,
    assertWritable,
    warn: ports.warn,
    async member(route, check) {
      check();
      const link = ports.deviceLink();
      if (!link) return null;
      const live = link.agentNetSharingNode()?.currentMember() ?? null;
      if (live && live.base === route.server && live.rootPublicKey === route.rootPublicKey && live.certificate.networkId === route.networkId) {
        return live;
      }
      return link.resolveAgentNetPoolMember(check);
    },
    async identityCard(nonce, check) {
      check();
      if (!/^[a-f0-9]{64}$/.test(nonce)) throw new Error('Invalid sharing challenge');
      const baseUrl = ports.authApiBaseUrl();
      if (!baseUrl) throw new Error('Auth endpoint is unavailable');
      const activeSweep = sweepScope.getStore();
      const result = await ports.serverApi<{ card: string; expiresAt: string }>('/api/me/identity-card', {
        baseUrl,
        method: 'POST',
        body: { audience: 'cindy-agent-net-sharing', purpose: 'network-session', nonce },
        beforeDispatch: check,
        authAdmission: () => { check(); return true; },
        ...(activeSweep ? { signal: activeSweep.signal, skipAutoRefresh: true, skipSessionInvalidation: true } : {}),
        timeoutMs: 12_000,
        cache: 'no-store',
        logLabel: '/api/me/identity-card',
        redactErrorDetails: true,
      });
      check();
      if (typeof result?.card !== 'string' || !result.card || result.card.length > 8192 || !(Date.parse(result.expiresAt) > Date.now())) {
        throw new Error('Invalid sharing identity card');
      }
      return result;
    },
    fetch(input, init, beforeDispatch) {
      const sweepSignal = sweepScope.getStore()?.signal;
      const signal = sweepSignal
        ? (init.signal ? AbortSignal.any([init.signal, sweepSignal]) : sweepSignal)
        : init.signal;
      return ports.outboundFetch(input, signal ? { ...init, signal } : init, beforeDispatch);
    },
  });

  const policy = createAvailabilityPolicy(async shareId => {
    assertWritable();
    const activeSweep = sweepScope.getStore();
    await ports.disableShareAvailability(
      shareId,
      activeSweep ? { signal: activeSweep.signal, background: true } : undefined,
    );
    assertWritable();
  }, {
    assertWritable,
    disableAgentNetPool: revoker.disableAgentNetPool,
  });

  const sweep = createHostAvailabilityRevocationSweep({
    hasRegistrations: () => policy.hasAvailabilityRegistrations(),
    revokeAll(signal) {
      const run = () => sweepScope.run(
        { holdGeneration: ports.holdGeneration?.() ?? 0, signal },
        () => policy.withAvailabilityPolicyMutation(undefined, async () => {}),
      );
      return ports.runScoped ? ports.runScoped(run) : run();
    },
    canRun: ports.canRun,
    captureOwner: ports.captureOwner,
    warn: ports.warn,
  });

  let cleanups: Array<() => void> = [];
  function detachDeviceLink(): void {
    for (const off of cleanups.splice(0)) {
      try { off(); } catch { }
    }
  }

  function attachDeviceLink(link: HostAvailabilityRevocationDeviceLink): void {
    detachDeviceLink();
    cleanups.push(link.relay.onChanged(() => {
      if (link.state().status === 'online') sweep.trigger();
    }));
    const node = link.agentNetSharingNode();
    if (node) {
      cleanups.push(node.onDelegationsChange(socket => {
        if (socket) sweep.trigger();
      }));
    }
    sweep.trigger();
  }

  function stop(): void {
    detachDeviceLink();
    sweep.stop();
  }

  return {
    policy,
    disableAgentNetPool: revoker.disableAgentNetPool,
    attachDeviceLink,
    trigger: sweep.trigger,
    pause: sweep.pause,
    stop,
    whenIdle: sweep.whenIdle,
  };
}
