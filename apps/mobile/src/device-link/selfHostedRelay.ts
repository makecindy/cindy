import { useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { isRelayPublicKey, normalizeRelayBaseUrl, type RelayFetch } from '@cindy/device-link';

import {
  getMobileAuthOwner,
  isMobileAuthOwnerCurrent,
  subscribeMobileAuthOwner,
  type MobileAuthOwnerGeneration,
} from '@/auth/authOwnerGeneration';
import { deleteSecureItem, getSecureItem, setSecureItem } from '@/auth/secureStorage';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { parseMobileAgentNetMembership, type MobileAgentNetMembership } from './agentNetMembership';

import {
  getActiveSelfHostedRelay,
  getSelfHostedRelayRouteGeneration,
  setActiveSelfHostedRelay,
  setSelfHostedRelayLoading,
  subscribeSelfHostedRelayRoute,
  type SelfHostedRelayRoute,
} from './selfHostedRelayRouting';

const CONFIG_PREFIX = 'cindy.mobile.self-hosted-relay.v2.';
const SECRETS_PREFIX = 'cindy.selfHostedRelay.credential.v2.';
const LEGACY_CONFIG_PREFIX = 'cindy.mobile.self-hosted-relay.v1.';
const LEGACY_CREDENTIAL_PREFIX = 'cindy.selfHostedRelay.credential.v1.';
const SEED_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const LEAVE_TIMEOUT_MS = 5_000;

interface StoredRelayConfig {
  version: 2;
  mode: 'self-hosted';
  relayId: string;
  name: string;
  baseUrl: string;
  role: 'member';
  deviceId: string;
  ownerPublicKey: string;
  shared?: { ownerName: string | null };
}

interface StoredRelaySecrets {
  credential: string;
  seed: string;
  agentNet?: MobileAgentNetMembership;
}

function accountHash(accountKey: string): string {
  return bytesToHex(sha256(utf8ToBytes(accountKey))).slice(0, 32);
}

function configKey(accountKey: string): string {
  return CONFIG_PREFIX + accountKey;
}

function secretsKey(accountKey: string): string {
  return SECRETS_PREFIX + accountHash(accountKey);
}

function parseStoredConfig(raw: string | null): StoredRelayConfig | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<StoredRelayConfig>;
    const baseUrl = typeof value.baseUrl === 'string' ? normalizeRelayBaseUrl(value.baseUrl) : null;
    if (
      value.version !== 2 ||
      value.mode !== 'self-hosted' ||
      typeof value.relayId !== 'string' ||
      typeof value.name !== 'string' ||
      typeof value.deviceId !== 'string' ||
      !isRelayPublicKey(value.ownerPublicKey) ||
      !baseUrl
    ) {
      return null;
    }
    const shared = value.shared && typeof value.shared === 'object' ? value.shared : null;
    return {
      version: 2,
      mode: 'self-hosted',
      relayId: value.relayId,
      name: value.name,
      baseUrl,
      role: 'member',
      deviceId: value.deviceId,
      ownerPublicKey: value.ownerPublicKey,
      ...(shared ? { shared: { ownerName: typeof shared.ownerName === 'string' ? shared.ownerName.slice(0, 64) : null } } : {}),
    };
  } catch {
    return null;
  }
}

function parseStoredSecrets(raw: string | null): StoredRelaySecrets | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<StoredRelaySecrets>;
    if (typeof value.credential !== 'string') return null;
    if (typeof value.seed !== 'string' || !SEED_PATTERN.test(value.seed)) return null;
    const agentNet = parseMobileAgentNetMembership(value.agentNet);
    if (!value.credential && !agentNet?.certificate) return null;
    return { credential: value.credential, seed: value.seed, ...(agentNet ? { agentNet } : {}) };
  } catch {
    return null;
  }
}

async function discardLegacyRelay(accountKey: string): Promise<void> {
  try {
    if ((await AsyncStorage.getItem(LEGACY_CONFIG_PREFIX + accountKey)) === null) return;
    await deleteSecureItem(LEGACY_CREDENTIAL_PREFIX + accountHash(accountKey));
    await AsyncStorage.removeItem(LEGACY_CONFIG_PREFIX + accountKey);
    mobileDebugLog('info', 'device-link', 'discarded self-hosted relay settings from before device signatures');
  } catch (error) {
    mobileDebugLog('warn', 'device-link', 'legacy self-hosted relay cleanup failed',
      error instanceof Error ? error.name : 'unknown');
  }
}

let currentConfig: StoredRelayConfig | null = null;
let loadedAccountKey = '';
let loadSequence = 0;

function syncOwner(): void {
  const owner = getMobileAuthOwner();
  if (owner.switching || !owner.accountKey) {
    loadSequence += 1;
    loadedAccountKey = '';
    currentConfig = null;
    setActiveSelfHostedRelay(null);
    setSelfHostedRelayLoading(false);
    return;
  }
  if (owner.accountKey === loadedAccountKey) return;
  loadedAccountKey = owner.accountKey;
  const sequence = ++loadSequence;
  currentConfig = null;
  setActiveSelfHostedRelay(null);
  setSelfHostedRelayLoading(true);
  void discardLegacyRelay(owner.accountKey);
  void (async () => {
    let config: StoredRelayConfig | null = null;
    let secrets: StoredRelaySecrets | null = null;
    try {
      config = parseStoredConfig(await AsyncStorage.getItem(configKey(owner.accountKey)));
      if (config) secrets = parseStoredSecrets(await getSecureItem(secretsKey(owner.accountKey)));
    } catch (error) {
      mobileDebugLog('warn', 'device-link', 'self-hosted relay settings unavailable',
        error instanceof Error ? error.name : 'unknown');
    }
    if (sequence !== loadSequence) return;
    currentConfig = config;
    setActiveSelfHostedRelay(config ? routeFromConfig(config, secrets) : null, { restored: true });
    setSelfHostedRelayLoading(false);
  })();
}

function routeFromConfig(config: StoredRelayConfig, secrets: StoredRelaySecrets | null): SelfHostedRelayRoute {
  return {
    relayId: config.relayId,
    name: config.name,
    baseUrl: config.baseUrl,
    credential: secrets?.credential || null,
    signing: secrets
      ? { deviceId: config.deviceId, ownerPublicKey: config.ownerPublicKey, seed: secrets.seed,
          ...(secrets.agentNet?.networkId === 'private:' + config.relayId && secrets.agentNet.rootPublicKey === config.ownerPublicKey
            ? { agentNet: secrets.agentNet } : {}) }
      : null,
    ...(secrets && !secrets.credential ? { agentNetOnly: true } : {}),
    ...(config.shared ? { shared: config.shared } : {}),
  };
}

subscribeMobileAuthOwner(syncOwner);
syncOwner();

function assertOwnerCurrent(owner: MobileAuthOwnerGeneration): void {
  if (!owner.accountKey || owner.switching || !isMobileAuthOwnerCurrent(owner)) {
    throw new Error('ACCOUNT_CHANGED');
  }
}

let relayMutationTail: Promise<void> = Promise.resolve();
function mutateRelay<T>(owner: MobileAuthOwnerGeneration, run: () => Promise<T>): Promise<T> {
  const work = relayMutationTail.then(() => { assertOwnerCurrent(owner); return run(); });
  relayMutationTail = work.then(() => undefined, () => undefined);
  return work;
}

async function saveSelfHostedRelayNow(input: {
  owner: MobileAuthOwnerGeneration;
  relayId: string;
  name: string;
  baseUrl: string;
  deviceId: string;
  ownerPublicKey: string;
  credential: string;
  seed: string;
  agentNet?: MobileAgentNetMembership;
  shared?: { ownerName: string | null };
}): Promise<void> {
  assertOwnerCurrent(input.owner);
  const baseUrl = normalizeRelayBaseUrl(input.baseUrl);
  if (!baseUrl || (!input.credential && !input.agentNet?.certificate) || !SEED_PATTERN.test(input.seed)
    || !isRelayPublicKey(input.ownerPublicKey)) {
    throw new Error('INVALID_RELAY');
  }
  const accountKey = input.owner.accountKey;
  const previousConfig = currentConfig;
  const previousRoute = getActiveSelfHostedRelay();
  const config: StoredRelayConfig = {
    version: 2,
    mode: 'self-hosted',
    relayId: input.relayId,
    name: input.name,
    baseUrl,
    role: 'member',
    deviceId: input.deviceId,
    ownerPublicKey: input.ownerPublicKey,
    ...(input.shared ? { shared: { ownerName: input.shared.ownerName?.slice(0, 64) ?? null } } : {}),
  };
  const agentNet = parseMobileAgentNetMembership(input.agentNet);
  if (!input.credential && !agentNet?.certificate) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  if (input.agentNet && (!agentNet || agentNet.networkId !== 'private:' + input.relayId
    || agentNet.rootPublicKey !== input.ownerPublicKey || (agentNet.certificate
      && (agentNet.certificate.deviceId !== input.deviceId || agentNet.certificate.subject !== input.owner.accountId)))) {
    throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  }
  const secrets: StoredRelaySecrets = { credential: input.credential, seed: input.seed, ...(agentNet ? { agentNet } : {}) };
  await setSecureItem(secretsKey(accountKey), JSON.stringify(secrets), { thisDeviceOnly: true });
  try {
    await AsyncStorage.setItem(configKey(accountKey), JSON.stringify(config));
  } catch (error) {
    const previousSecrets: StoredRelaySecrets | null = previousRoute?.credential && previousRoute.signing
      ? { credential: previousRoute.credential, seed: previousRoute.signing.seed,
          ...(previousRoute.signing.agentNet ? { agentNet: previousRoute.signing.agentNet } : {}) }
      : null;
    const restore = previousSecrets
      ? setSecureItem(secretsKey(accountKey), JSON.stringify(previousSecrets), { thisDeviceOnly: true })
      : deleteSecureItem(secretsKey(accountKey));
    await restore.catch(() => undefined);
    throw error;
  }
  if (!isMobileAuthOwnerCurrent(input.owner)) return;
  currentConfig = config;
  setActiveSelfHostedRelay(routeFromConfig(config, secrets));
  if (previousConfig && previousRoute?.credential && previousConfig.baseUrl !== baseUrl) {
    void leaveRelayBestEffort(previousConfig, previousRoute.credential);
  }
}

export function saveSelfHostedRelay(input: Parameters<typeof saveSelfHostedRelayNow>[0]): Promise<void> {
  return mutateRelay(input.owner, () => saveSelfHostedRelayNow(input));
}

export function completeSelfHostedAgentNetMembership(input: {
  owner: MobileAuthOwnerGeneration; relayId: string; seed: string;
  expectedTransportKey: string; expectedSigningKey: string; membership: MobileAgentNetMembership;
}): Promise<void> {
  return mutateRelay(input.owner, async () => {
    const config = currentConfig, route = getActiveSelfHostedRelay();
    const agentNet = parseMobileAgentNetMembership(input.membership);
    if (!config || config.relayId !== input.relayId || !route?.credential || route.signing?.seed !== input.seed
      || !agentNet?.certificate || agentNet.networkId !== 'private:' + config.relayId || agentNet.rootPublicKey !== config.ownerPublicKey
      || agentNet.certificate.deviceId !== config.deviceId || agentNet.certificate.subject !== input.owner.accountId
      || agentNet.certificate.transportKey !== input.expectedTransportKey
      || agentNet.certificate.signingKey !== input.expectedSigningKey) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
    const raw = await getSecureItem(secretsKey(input.owner.accountKey));
    assertOwnerCurrent(input.owner);
    const secrets = parseStoredSecrets(raw);
    if (!secrets || secrets.seed !== input.seed || secrets.credential !== route.credential) throw new Error('AGENT_NET_OWNER_CHANGED');
    const next = { ...secrets, agentNet };
    await setSecureItem(secretsKey(input.owner.accountKey), JSON.stringify(next), { thisDeviceOnly: true });
    if (isMobileAuthOwnerCurrent(input.owner)) setActiveSelfHostedRelay(routeFromConfig(config, next));
  });
}

export function clearSelfHostedRelay(): Promise<void> {
  const owner = getMobileAuthOwner();
  return mutateRelay(owner, () => clearSelfHostedRelayNow(owner));
}
async function clearSelfHostedRelayNow(owner: MobileAuthOwnerGeneration): Promise<void> {
  assertOwnerCurrent(owner);
  const leavingConfig = currentConfig;
  const leavingCredential = getActiveSelfHostedRelay()?.credential ?? null;
  await AsyncStorage.removeItem(configKey(owner.accountKey));
  await deleteSecureItem(secretsKey(owner.accountKey)).catch((error: unknown) => {
    mobileDebugLog('warn', 'device-link', 'self-hosted relay credential cleanup failed',
      error instanceof Error ? error.name : 'unknown');
  });
  if (isMobileAuthOwnerCurrent(owner)) {
    currentConfig = null;
    setActiveSelfHostedRelay(null);
  }
  if (leavingConfig && leavingCredential) void leaveRelayBestEffort(leavingConfig, leavingCredential);
}

async function leaveRelayBestEffort(config: StoredRelayConfig, credential: string): Promise<void> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LEAVE_TIMEOUT_MS);
  try {
    await fetch(`${config.baseUrl}/api/device-link/devices/${encodeURIComponent(config.deviceId)}`, {
      method: 'DELETE',
      headers: { Authorization: `CindyRelay ${credential}` },
      signal: controller.signal,
    });
  } catch {
  } finally {
    clearTimeout(timer);
  }
}

export function createRelayJoinFetch(timeoutMs: number): RelayFetch {
  return async (url, init) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, timeoutMs);
    if (init.signal?.aborted) controller.abort();
    init.signal?.addEventListener('abort', abort, { once: true });
    try {
      return await fetch(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      init.signal?.removeEventListener('abort', abort);
    }
  };
}

export function useSelfHostedRelay(): SelfHostedRelayRoute | null {
  return useSyncExternalStore(subscribeSelfHostedRelayRoute, getActiveSelfHostedRelay, getActiveSelfHostedRelay);
}

export function useSelfHostedRelayRouteGeneration(): number {
  return useSyncExternalStore(
    subscribeSelfHostedRelayRoute,
    getSelfHostedRelayRouteGeneration,
    getSelfHostedRelayRouteGeneration,
  );
}
