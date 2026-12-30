import { createHash, createPrivateKey, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { AgentNetSharingClient, type SharingRequestOptions } from '@cindy/agent-net';
import { identityFromSeed, publicBytes, signature, verifyCertificate } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { ProviderShareScopeChangedError } from '@cindy/device-link';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { createAgentNetPoolPublisher, isOwnedAgentNetPoolRoute } from '../../../../desktop/src/main/device-link/agentNetPoolPublishCore.js';
import { readSharingVault, validSharingRoute, type SharingVaultCodec } from '../../../../desktop/src/main/device-link/agentNetSharingVaultCore.js';
import { parseRelaySecrets } from '../../../../desktop/src/main/device-link/selfHostedRelayConfigCore.js';
import { officialAgentNetSecretsPath } from '../../device-link/agent-net-official-identity.js';

export const DEFAULT_AVAILABILITY_REVOCATION_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 300_000] as const;

export interface HostAgentNetPoolRevokerPorts {
  profile: string;
  owner(): string | null | undefined;
  deviceId(): string | null | undefined;
  realm(): 'cn' | 'global';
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

function isDefinitiveCrossDeviceRejection(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as { statusCode?: unknown; status?: unknown; code?: unknown };
  const status = typeof candidate.statusCode === 'number'
    ? candidate.statusCode
    : typeof candidate.status === 'number'
      ? candidate.status
      : undefined;
  return (status === 403 && candidate.code === 'PERMISSION_DENIED')
    || (status === 401 && candidate.code === 'DEVICE_REVOKED');
}

function memberMatchesRoute(
  member: AgentNetClient | null,
  route: AgentNetSharingRoute,
  owner: string,
  expectedDeviceId: string,
): member is AgentNetClient {
  return Boolean(
    member
    && !member.delegation
    && member.base === route.server
    && member.rootPublicKey === route.rootPublicKey
    && member.certificate.networkId === route.networkId
    && member.certificate.deviceId === expectedDeviceId
    && member.identity.deviceId === expectedDeviceId
    && member.certificate.subject === owner,
  );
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

  function readPersistedOfficialMember(
    route: AgentNetSharingRoute,
    owner: string,
    check: () => void,
  ): { client: AgentNetClient | null; reason: string } {
    check();
    const decoder = ports.codec();
    if (!decoder) return { client: null, reason: 'vault-unavailable' };
    const file = officialAgentNetSecretsPath(ports.profile, owner, ports.realm(), route.server);
    let ciphertext: string;
    try {
      ciphertext = fs.readFileSync(file, 'utf8');
    } catch (error) {
      check();
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { client: null, reason: 'missing' };
      return { client: null, reason: 'unreadable' };
    }
    check();
    let parsed: ReturnType<typeof parseRelaySecrets>;
    try {
      parsed = parseRelaySecrets(decoder.decrypt(ciphertext));
    } catch {
      check();
      return { client: null, reason: 'unreadable' };
    }
    check();
    const stored = parsed?.agentNet;
    if (!stored) return { client: null, reason: 'not-enrolled' };
    const cert = stored.certificate;
    if (stored.version !== 2) return { client: null, reason: 'identity-mismatch' };
    if (cert.deviceId !== route.hostDeviceId) return { client: null, reason: 'device-mismatch' };
    if (cert.expiresAt <= Date.now()) return { client: null, reason: 'expired' };
    if (
      cert.subject !== owner
      || cert.networkId !== route.networkId
      || stored.rootPublicKey !== route.rootPublicKey
    ) {
      return { client: null, reason: 'identity-mismatch' };
    }
    try {
      const signingPrivateKey = createPrivateKey(stored.signingPrivateKey);
      const transportPrivateKey = createPrivateKey(stored.transportPrivateKey);
      if (
        signingPrivateKey.asymmetricKeyType !== 'ed25519'
        || transportPrivateKey.asymmetricKeyType !== 'x25519'
        || !verifyCertificate(stored.rootPublicKey, cert, cert.issuedAt)
        || cert.signingKey !== publicBytes(signingPrivateKey)
        || cert.transportKey !== publicBytes(transportPrivateKey)
      ) {
        return { client: null, reason: 'identity-mismatch' };
      }
      const keys = {
        deviceId: cert.deviceId,
        signingPrivateKey,
        transportPrivateKey,
        signingKey: cert.signingKey,
        transportKey: cert.transportKey,
      };
      return { client: new AgentNetClient(route.server, keys, cert, stored.rootPublicKey), reason: 'ok' };
    } catch {
      check();
      return { client: null, reason: 'identity-mismatch' };
    }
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

  async function publishRevocationForDevice(
    shareId: string,
    effectiveDeviceId: string,
    memberOverride: AgentNetClient | null,
  ): Promise<void> {
    const publisher = createAgentNetPoolPublisher({
      deviceId: () => effectiveDeviceId,
      route(id) {
        const check = captureScope();
        const owner = ports.owner()!;
        const { saved, persisted } = readVaultV2(owner, check);
        if (!persisted) return null;
        return saved.routes.find(entry => entry.kind === 'provider-share' && entry.resourceId === id) ?? null;
      },
      async request(route, path, options: SharingRequestOptions) {
        const scope = captureScope();
        const owner = ports.owner()!;
        const check = () => {
          scope();
          if (options.isCurrent && !options.isCurrent()) throw new ProviderShareScopeChangedError();
        };
        check();
        const { saved, persisted } = readVaultV2(owner, scope);
        if (!persisted) throw new ProviderShareScopeChangedError();
        let member = memberOverride;
        if (!member) {
          const resolved = await ports.member(route, check);
          check();
          member = memberMatchesRoute(resolved, route, owner, effectiveDeviceId)
            ? resolved
            : readPersistedOfficialMember(route, owner, check).client;
        }
        check();
        if (!memberMatchesRoute(member, route, owner, effectiveDeviceId)) {
          throw new Error('AGENT_NET_SHARING_MEMBER_UNAVAILABLE');
        }
        const signer = identityFromSeed('cindy-agent-net/sharing-business/2', saved.seed, effectiveDeviceId);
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
    await publisher.disableAgentNetPoolPolicy(shareId);
  }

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
    if (route.hostDeviceId === currentDevice) {
      await publishRevocationForDevice(shareId, currentDevice, null);
      return;
    }
    const persistedMember = readPersistedOfficialMember(route, owner, scope);
    if (!persistedMember.client) {
      scope();
      ports.warn?.('cannot revoke stale Agent-Net pool registration from independent Host without original device identity; retaining registration', {
        shareId,
        routeDeviceId: route.hostDeviceId,
        hostDeviceId: currentDevice,
        reason: persistedMember.reason,
      });
      return 'retained';
    }
    try {
      await publishRevocationForDevice(shareId, route.hostDeviceId, persistedMember.client);
    } catch (error) {
      scope();
      if (isDefinitiveCrossDeviceRejection(error)) {
        ports.warn?.('relay rejected original Desktop identity during cross-device pool revocation; retaining registration', {
          shareId,
          routeDeviceId: route.hostDeviceId,
          hostDeviceId: currentDevice,
          error: error instanceof Error ? error.message : String(error),
        });
        return 'retained';
      }
      throw error;
    }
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
