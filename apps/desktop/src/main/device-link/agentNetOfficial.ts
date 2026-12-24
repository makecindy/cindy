import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash, createPrivateKey, randomBytes } from 'node:crypto';
import { readCloudGuestSync } from '@cindy/auth-client/linux-cloud';
import { openLinkWebSocket } from './linkWebSocket.desktop.js';
import { identityFromSeed, publicBytes, verifyCertificate, type Identity } from '@cindy/agent-net-relay';
import { AgentNetClient, acceptEnrollment, createEnrollmentRequest } from '@cindy/agent-net-relay/client';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getClientEndpoint } from '../clientEndpointsService.js';
import { getActiveAuthRealm, getCurrentOrganizationId, getCurrentUserId, getDeviceId, getRetiredDeviceIds } from '../authManager.js';
import { serverApiFetch } from '../serverApiClient.desktop.js';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop.js';
import { readRelaySecrets, writeRelaySecrets, relayDataPath, secureStorageAvailable, invalidateRelayConfigCache, type RelaySecrets } from './selfHostedRelayConfig.js';
import { activeSelfHostedRelay } from './selfHostedRelayRouting.js';
import { withCrossProcessLock } from './crossProcessLock.js';
import { isTemporaryProviderMetadataFailure } from './providerMetadataContinuity.js';
import { desktopAgentNetMediaRoute } from './agentNetMediaRouteStore.js';

export const OFFICIAL_AGENT_NET_RENEWAL_MARGIN_MS = 24 * 60 * 60_000;
const inflight = new Map<string, Promise<AgentNetClient>>();
export function officialAgentNetBase(): string { return getClientEndpoint('agentNetApiBaseUrl').replace(/\/+$/, ''); }
export function officialAgentNetSlot(base = officialAgentNetBase()): string {
  const bytes = createHash('sha256').update(JSON.stringify(['cindy-agent-net/official-vault/2', getActiveAuthRealm(), base])).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 0x40; bytes[8] = (bytes[8] & 63) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function belongsToCloudGuest(subject: string): boolean {
  try {
    const guest = readCloudGuestSync();
    return guest?.membershipId === subject && guest.organizationId === getCurrentOrganizationId();
  } catch {
    return false;
  }
}
function currentEnrollment(secrets: RelaySecrets) {
  const stored = secrets.agentNet;
  if (!stored) return null;
  const retired = getRetiredDeviceIds();
  if (retired.includes(stored.certificate.deviceId)) return null;
  const signingPrivateKey = createPrivateKey(stored.signingPrivateKey), transportPrivateKey = createPrivateKey(stored.transportPrivateKey);
  const c = stored.certificate;
  if (stored.version !== 2 || signingPrivateKey.asymmetricKeyType !== 'ed25519' || transportPrivateKey.asymmetricKeyType !== 'x25519'
    || !verifyCertificate(stored.rootPublicKey, c, c.issuedAt) || !c.networkId.startsWith('account:')
    || c.subject !== getCurrentUserId()
    || c.signingKey !== publicBytes(signingPrivateKey) || c.transportKey !== publicBytes(transportPrivateKey)) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  if (c.deviceId !== getDeviceId()) {
    if (retired.length > 0 && belongsToCloudGuest(c.subject)) return null;
    throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  }
  const keys: Identity = { deviceId: c.deviceId, signingPrivateKey, transportPrivateKey, signingKey: c.signingKey, transportKey: c.transportKey };
  return { keys, stored };
}
function newIdentity(slot: string, secrets: RelaySecrets): Identity {
  const deviceId = getDeviceId();
  const context = getRetiredDeviceIds().length > 0 ? `${slot}/replacement/${deviceId}` : slot;
  return identityFromSeed(context, secrets.seed, deviceId);
}
function client(base: string, current: ReturnType<typeof currentEnrollment>): AgentNetClient | null {
  if (!current || current.stored.certificate.expiresAt <= Date.now()) return null;
  const { keys, stored } = current;
  return new AgentNetClient(base, keys, stored.certificate, stored.rootPublicKey, undefined, {
    fetch: outboundFetch, createWebSocket: (url, options) => openLinkWebSocket('agent-net', url, options),
    mediaRoute: desktopAgentNetMediaRoute(base),
  });
}
export function officialAgentNetStatementIdentity(): Identity | null {
  if (isAppSessionBoundaryPending() || activeSelfHostedRelay() || !getCurrentUserId()) return null;
  const base = officialAgentNetBase(); if (!base) return null;
  const slot = officialAgentNetSlot(base), secrets = readRelaySecrets(slot);
  return secrets ? currentEnrollment(secrets)?.keys ?? null : null;
}
export function currentOfficialAgentNetClient(): AgentNetClient | null {
  return isAppSessionBoundaryPending() || activeSelfHostedRelay() ? null : outgoingOfficialAgentNetClient();
}
export function outgoingOfficialAgentNetClient(): AgentNetClient | null {
  if (!getCurrentUserId()) return null;
  const base = officialAgentNetBase(); if (!base) return null;
  const stored = readRelaySecrets(officialAgentNetSlot(base)); return stored ? client(base, currentEnrollment(stored)) : null;
}
export function ensureOfficialAgentNetClient(name: string, options: { rejoin?: boolean } = {}): Promise<AgentNetClient> {
  const rejoin = options.rejoin === true;
  const base = officialAgentNetBase(), scope = activeOwnerScopeKey(), subject = getCurrentUserId(), slot = officialAgentNetSlot(base);
  const assertCurrent = () => {
    if (!base || !subject || activeOwnerScopeKey() !== scope || getCurrentUserId() !== subject || isAppSessionBoundaryPending()
      || activeSelfHostedRelay() || officialAgentNetBase() !== base) throw new Error('AGENT_NET_OWNER_CHANGED');
  };
  assertCurrent();
  const url = new URL(base);
  if (url.username || url.password || url.search || url.hash || (url.protocol !== 'https:'
    && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)))) throw new Error('SECURE_AGENT_NET_URL_REQUIRED');
  const routineKey = scope + '\0' + base;
  const rejoinKey = routineKey + '\0rejoin';
  const key = rejoin ? rejoinKey : routineKey;
  const existing = inflight.get(rejoinKey) ?? (!rejoin ? inflight.get(routineKey) : undefined);
  if (existing) return existing;
  const pendingRenewal = rejoin ? inflight.get(routineKey) : undefined;
  const locked = async <T>(operation: () => Promise<T> | T): Promise<T> => {
    const lock = relayDataPath('secrets', slot + '.initialize.lock');
    await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 }); assertCurrent();
    return withCrossProcessLock(lock, { label: 'agent-net-identity', waitMs: 3000 }, async (status) => {
      assertCurrent(); if (!status.held) throw new Error('AGENT_NET_IDENTITY_BUSY'); return operation();
    });
  };
  const work = (async () => {
    if (pendingRenewal) await pendingRenewal.catch(() => undefined);
    const { secrets, current } = await locked(() => {
      let value = readRelaySecrets(slot, { fresh: true });
      if (!value && existsSync(relayDataPath('secrets', slot + '.enc'))) throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
      if (!value) { value = { credential: 'agent-net-only', seed: randomBytes(32).toString('base64url') }; writeRelaySecrets(slot, value); }
      return { secrets: value, current: currentEnrollment(value) };
    });
    assertCurrent();
    const ready = rejoin ? null : client(base, current);
    if (ready && ready.certificate.expiresAt - Date.now() > OFFICIAL_AGENT_NET_RENEWAL_MARGIN_MS) return ready;
    const keys = current?.keys ?? newIdentity(slot, secrets);
    const request = createEnrollmentRequest(keys, name.trim().slice(0, 64) || 'Cindy');
    let response: unknown;
    try { response = await serverApiFetch('/api/agent-net/enroll', {
      baseUrl: () => { assertCurrent(); return base; }, method: 'POST', body: rejoin ? { ...request, rejoin: true } : { ...request, reportRevocation: true },
      timeoutMs: 10_000, cache: 'no-store', logLabel: '/api/agent-net/enroll', redactErrorDetails: true,
      allowedRedactedErrorCodes: ['DEVICE_REVOKED', 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL', 'ACCOUNT_AUTH_INVALID', 'ENROLLMENT_PROOF_INVALID'],
    }); } catch (error) {
      assertCurrent();
      if (ready && ready.certificate.expiresAt > Date.now() && isTemporaryProviderMetadataFailure(error)) return ready;
      throw error;
    }
    assertCurrent();
    const enrolled = acceptEnrollment(keys, response, subject!, secrets.agentNet?.rootPublicKey);
    return locked(() => {
      const latest = readRelaySecrets(slot, { fresh: true });
      if (!latest || latest.seed !== secrets.seed) throw new Error('AGENT_NET_IDENTITY_CHANGED');
      const next = { ...latest, agentNet: { version: 2 as const, ...enrolled,
        signingPrivateKey: String(keys.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
        transportPrivateKey: String(keys.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' })),
      } };
      writeRelaySecrets(slot, next); return client(base, currentEnrollment(next))!;
    });
  })();
  inflight.set(key, work);
  void work.finally(() => { if (inflight.get(key) === work) inflight.delete(key); }).catch(() => undefined);
  return work;
}
export async function backupUnreadableOfficialAgentNetIdentity(assertOperation?: () => void): Promise<boolean> {
  if (isAppSessionBoundaryPending() || activeSelfHostedRelay() || !getCurrentUserId() || !secureStorageAvailable()) return false;
  const base = officialAgentNetBase();
  if (!base) return false;
  const scope = activeOwnerScopeKey(), subject = getCurrentUserId(), slot = officialAgentNetSlot(base);
  const assertCurrent = () => {
    if (!base || !subject || activeOwnerScopeKey() !== scope || getCurrentUserId() !== subject || isAppSessionBoundaryPending()
      || activeSelfHostedRelay() || officialAgentNetBase() !== base) throw new Error('AGENT_NET_OWNER_CHANGED');
  };
  const lock = relayDataPath('secrets', slot + '.initialize.lock');
  assertOperation?.();
  await fs.mkdir(path.dirname(lock), { recursive: true, mode: 0o700 });
  assertCurrent();
  return withCrossProcessLock(lock, { label: 'agent-net-identity', waitMs: 3000, beforeAttempt: assertOperation }, async (status) => {
    assertCurrent();
    if (!status.held) throw new Error('AGENT_NET_IDENTITY_BUSY');
    if (!secureStorageAvailable()) return false;
    const file = relayDataPath('secrets', slot + '.enc');
    if (!existsSync(file)) return false;
    if (readRelaySecrets(slot, { fresh: true })) return false;
    const backup = `${file}.unreadable-${Date.now()}-${randomBytes(4).toString('hex')}.bak`;
    assertOperation?.();
    await fs.rename(file, backup);
    invalidateRelayConfigCache();
    return true;
  });
}
