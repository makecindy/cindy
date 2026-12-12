import { getRandomBytes } from 'expo-crypto';
import { sha256 } from '@noble/hashes/sha256';
import { md5 } from '@noble/hashes/legacy';
import { bytesToHex } from '@noble/hashes/utils';
import { enrollmentPayload, type DeviceCertificate } from '@cindy/agent-net-protocol';
import { PortableAgentNetClient, fromBase64Url, toBase64Url, utf8, type BinarySocket } from '@cindy/agent-net/portable';
import { getSecureItem, setSecureItem } from '@/auth/secureStorage';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, type MobileAuthOwnerGeneration } from '@/auth/authOwnerGeneration';
import { getOfficialAgentNetApiBaseUrl } from '@/config/env';
import { getMobileAgentNetPreferences } from './agentNetPreferences';
import { MobileAgentNetEngine, type NativeAgentNetOptions } from './agentNetNative';
import { verifyMobileAgentNetCertificate, verifyMobileAgentNetDelegation } from './agentNetProtocol';
import { completeSelfHostedAgentNetMembership } from './selfHostedRelay';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration, subscribeSelfHostedRelayRoute } from './selfHostedRelayRouting';
import { clearMobileAgentNetMediaRoutes, mobileAgentNetMediaRoute } from './agentNetMediaRouteStore';
import { isNativeBackgroundUploadSupported, uploadBytesInBackground } from '@/session/nativeBackgroundUpload';

const MAX_SHARED_CRYPTO_SESSIONS = 12;

export interface MobileAgentNetCryptoLease {
  engine: MobileAgentNetEngine;
  release(broken?: boolean): Promise<void>;
}

export interface MobileAgentNetEnrollmentOptions {
  deviceId: string;
  deviceName: string;
  getAccessToken(): Promise<string | null>;
  rejoin?: boolean;
}
export interface PreparedMobileAgentNetIdentity {
  scope: string;
  api: PortableAgentNetClient;
  signer: MobileAgentNetEngine;
  seed: string;
  context: string;
  legacySigning: boolean;
  newTransportEngine(extraGuard: () => void, enhancedTransport: boolean): Promise<MobileAgentNetEngine>;
  newCryptoEngine(extraGuard: () => void): Promise<MobileAgentNetEngine>;
  acquireCryptoEngine(extraGuard?: () => void): Promise<MobileAgentNetCryptoLease>;
  dispose(options?: { drain?: boolean }): Promise<void>;
}
interface OfficialRecord { version: 2; seed: string; rootPublicKey?: string; certificate?: DeviceCertificate; }
const inflight = new Map<string, Promise<PreparedMobileAgentNetIdentity>>();
const drainingDisposers = new Set<() => Promise<void>>();
let cached: PreparedMobileAgentNetIdentity | null = null;
let modeIdentity: { seed: string; context: string; deviceId: string; guard(): void } | null = null;

export function mobileAgentNetIdentityScope(deviceId: string): string {
  const owner = getMobileAuthOwner(), route = getActiveSelfHostedRelay();
  return JSON.stringify([owner.accountKey, owner.generation, getSelfHostedRelayRouteGeneration(),
    route?.relayId ?? null, route?.baseUrl ?? getOfficialAgentNetApiBaseUrl(), deviceId]);
}
export function currentMobileAgentNetIdentity(): PreparedMobileAgentNetIdentity | null {
  try { cached?.signer.assertCurrent(); return cached; } catch { return null; }
}
export function currentMobileAgentNetModeIdentity(): typeof modeIdentity {
  try { modeIdentity?.guard(); return modeIdentity; } catch { return null; }
}
export async function clearMobileAgentNetIdentity(): Promise<void> {
  const previous = cached; cached = null; modeIdentity = null;
  clearMobileAgentNetMediaRoutes();
  const draining = [...drainingDisposers];
  drainingDisposers.clear();
  await Promise.all([
    previous?.dispose(),
    ...draining.map(dispose => dispose()),
  ]);
}
function officialSlot(owner: MobileAuthOwnerGeneration, base: string): string {
  return bytesToHex(sha256(utf8(JSON.stringify(['cindy-agent-net/mobile-official-vault/2', owner.accountKey, base]))));
}
export async function loadExistingMobileAgentNetModeIdentity(deviceId: string): Promise<void> {
  if (getActiveSelfHostedRelay()) return;
  const base = getOfficialAgentNetApiBaseUrl();
  if (!base) return;
  const owner = getMobileAuthOwner(), scope = mobileAgentNetIdentityScope(deviceId), guard = ownerGuard(owner, scope, deviceId);
  guard();
  const context = officialSlot(owner, base), raw = await getSecureItem('cindy.agent-net.official.v2.' + context);
  guard();
  if (!raw) return;
  const record = JSON.parse(raw) as OfficialRecord;
  if (record.version !== 2 || typeof record.seed !== 'string' || fromBase64Url(record.seed).length !== 32
    || !record.rootPublicKey || !record.certificate
    || !verifyMobileAgentNetCertificate(record.rootPublicKey, record.certificate, record.certificate.issuedAt)
    || record.certificate.deviceId !== deviceId || record.certificate.subject !== owner.accountId) {
    throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
  }
  modeIdentity = { seed: record.seed, context, deviceId, guard };
}
export async function hasStoredMobileOfficialAgentNetIdentity(): Promise<boolean> {
  const base = getOfficialAgentNetApiBaseUrl(), owner = getMobileAuthOwner();
  if (getActiveSelfHostedRelay() || !base || !owner.accountKey) return false;
  const raw = await getSecureItem('cindy.agent-net.official.v2.' + officialSlot(owner, base));
  if (!raw) return false;
  try { return !!(JSON.parse(raw) as OfficialRecord).certificate; } catch { return false; }
}
function ownerGuard(owner: MobileAuthOwnerGeneration, scope: string, deviceId: string): () => void {
  return () => {
    if (!owner.accountId || !isMobileAuthOwnerCurrent(owner) || mobileAgentNetIdentityScope(deviceId) !== scope) {
      throw new Error('AGENT_NET_OWNER_CHANGED');
    }
  };
}
async function post(base: string, resource: string, body: unknown, guard: () => void, authorization?: string): Promise<unknown> {
  guard();
  const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 12_000);
  const readTransport = async <T>(read: () => Promise<T>, status?: number): Promise<T> => {
    try { return await read(); }
    catch (error) {
      guard();
      if (status && status >= 400) {
        const code = 'AGENT_NET_REQUEST_' + status;
        throw Object.assign(new Error(code), { status, code });
      }
      if (controller.signal.aborted || error instanceof TypeError || (error as { name?: unknown } | null)?.name === 'AbortError') {
        const code = controller.signal.aborted ? 'AGENT_NET_REQUEST_TIMEOUT' : 'AGENT_NET_NETWORK_ERROR';
        throw Object.assign(new Error(code), { status: 0, code });
      }
      throw error;
    }
  };
  try {
    const response = await readTransport(() => fetch(base + '/api/agent-net' + resource, {
      method: 'POST', headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(body), signal: controller.signal, redirect: 'error',
    }));
    guard();
    const value = await readTransport(() => response.json(), response.status);
    guard();
    if (!response.ok) {
      const serverCode = (value as { error?: { code?: unknown } } | null)?.error?.code;
      const code = typeof serverCode === 'string' && /^[A-Z0-9_]{1,80}$/.test(serverCode) ? serverCode : 'AGENT_NET_REQUEST_' + response.status;
      throw Object.assign(new Error(code), { status: response.status, code });
    }
    return value;
  } finally { clearTimeout(timer); }
}
function enrollmentUnavailable(error: unknown): boolean {
  const value = error as { status?: unknown; code?: unknown } | null;
  if (typeof value?.code === 'string' && /INVALID|DENIED|REVOKED|UNAUTHORIZED|FORBIDDEN|SCOPE_CHANGED|OWNER_CHANGED/.test(value.code)) return false;
  return value?.status === 0 || value?.status === 429
    || typeof value?.status === 'number' && value.status >= 500 && value.status < 600;
}
function binarySocket(url: string, headers: Record<string, string>): BinarySocket {
  const Constructor = globalThis.WebSocket as unknown as new (url: string, protocols?: string[] | null,
    options?: { headers: Record<string, string> }) => BinarySocket;
  return new Constructor(url, undefined, { headers });
}
const NATIVE_HASH_MIN_BYTES = 4096;
const NATIVE_HASH_MAX_BYTES = 16 * 1024 * 1024;
export function mobileAgentNetSha256Base64Url(value: Uint8Array): string | Promise<string> {
  if (value.byteLength >= NATIVE_HASH_MIN_BYTES && value.byteLength <= NATIVE_HASH_MAX_BYTES
    && typeof MobileAgentNetEngine.supportsSha256Bytes === 'function' && MobileAgentNetEngine.supportsSha256Bytes()
    && typeof MobileAgentNetEngine.sha256Bytes === 'function') {
    return MobileAgentNetEngine.sha256Bytes(value)
      .then(native => toBase64Url(native ?? sha256(value)));
  }
  return toBase64Url(sha256(value));
}
export function mobileAgentNetMd5(value: Uint8Array): Uint8Array | Promise<Uint8Array> {
  if (value.byteLength >= NATIVE_HASH_MIN_BYTES && value.byteLength <= NATIVE_HASH_MAX_BYTES
    && typeof MobileAgentNetEngine.supportsMd5Bytes === 'function' && MobileAgentNetEngine.supportsMd5Bytes()
    && typeof MobileAgentNetEngine.md5Bytes === 'function') {
    return MobileAgentNetEngine.md5Bytes(value)
      .then(native => native ?? md5(value));
  }
  return md5(value);
}
function prepared(scope: string, base: string, signer: MobileAgentNetEngine, native: NativeAgentNetOptions,
  certificate: DeviceCertificate, root: string, guard: () => void, privateHttp: boolean): PreparedMobileAgentNetIdentity {
  if (!verifyMobileAgentNetCertificate(root, certificate) || certificate.subject !== getMobileAuthOwner().accountId
    || certificate.deviceId !== native.deviceId) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  const existing = cached?.scope === scope && cached.api.base === base && cached.api.rootPublicKey === root ? cached.api : null;
  const api = existing ?? new PortableAgentNetClient(base, signer, certificate, root, {
    assertCurrent: guard, verifyCertificate: verifyMobileAgentNetCertificate, verifyDelegation: verifyMobileAgentNetDelegation,
    sha256: mobileAgentNetSha256Base64Url, md5: mobileAgentNetMd5, createWebSocket: binarySocket, ownerPinnedHttp: privateHttp,
    relayUdpEnabled: () => getMobileAgentNetPreferences().enabled,
    mediaRoute: mobileAgentNetMediaRoute(base),
    ...(isNativeBackgroundUploadSupported()
      ? {
          directUpload: (target, body, opts) => uploadBytesInBackground(target.url, body, target.headers, {
            method: target.method,
            timeoutMs: opts.timeoutMs,
            signal: opts.signal,
            disableRedirects: true,
          }),
        }
      : {}),
  });
  if (existing) existing.replaceCredentials(signer, certificate);
  let sharedCrypto: MobileAgentNetEngine | null = null;
  let sharedCryptoPending: Promise<MobileAgentNetEngine> | null = null;
  let settlingShared: MobileAgentNetEngine | null = null;
  let sharedPendingWaiters = 0;
  let retired = false;
  let hardDisposed = false;
  let routeSubscribed = true;
  const leases = new Map<MobileAgentNetEngine, number>();
  const overflowEngines = new Set<MobileAgentNetEngine>();
  const pendingOverflow = new Set<Promise<MobileAgentNetEngine>>();
  const destroyEngine = (engine: MobileAgentNetEngine | null): Promise<void> => {
    if (!engine) return Promise.resolve();
    leases.delete(engine);
    overflowEngines.delete(engine);
    if (settlingShared === engine) settlingShared = null;
    return engine.destroy().catch(() => undefined);
  };
  let unsubscribeRoute = () => {};
  const detachRouteListener = () => {
    if (!routeSubscribed) return;
    routeSubscribed = false;
    unsubscribeRoute();
  };
  const maybeFinishDrain = () => {
    if (!retired) return;
    if (
      sharedCrypto === null
      && sharedCryptoPending === null
      && sharedPendingWaiters === 0
      && leases.size === 0
      && overflowEngines.size === 0
      && pendingOverflow.size === 0
    ) {
      drainingDisposers.delete(hardDispose);
      detachRouteListener();
    }
  };
  const hardDispose = async (): Promise<void> => {
    if (hardDisposed) return;
    retired = true;
    hardDisposed = true;
    drainingDisposers.delete(hardDispose);
    detachRouteListener();
    const pendingShared = sharedCryptoPending;
    sharedCryptoPending = null;
    const activeOverflowPending = [...pendingOverflow];
    pendingOverflow.clear();
    const activeEngines = new Set<MobileAgentNetEngine>([
      ...leases.keys(),
      ...overflowEngines,
    ]);
    if (sharedCrypto) activeEngines.add(sharedCrypto);
    if (settlingShared) activeEngines.add(settlingShared);
    sharedCrypto = null;
    settlingShared = null;
    leases.clear();
    overflowEngines.clear();
    await Promise.all([
      signer.destroy().catch(() => undefined),
      ...[...activeEngines].map(engine => engine.destroy().catch(() => undefined)),
      pendingShared ? pendingShared.then(engine => engine.destroy().catch(() => undefined), () => undefined) : Promise.resolve(),
      ...activeOverflowPending.map(pending => pending.then(engine => engine.destroy().catch(() => undefined), () => undefined)),
    ]);
  };
  unsubscribeRoute = typeof subscribeSelfHostedRelayRoute === 'function'
    ? subscribeSelfHostedRelayRoute(() => {
        try { guard(); }
        catch {
          void hardDispose();
        }
      })
    : () => {};
  const cryptoGuard = () => {
    if (hardDisposed) throw new Error('AGENT_NET_OWNER_CHANGED');
    guard();
  };
  const leaseShared = (engine: MobileAgentNetEngine): MobileAgentNetCryptoLease => {
    leases.set(engine, (leases.get(engine) ?? 0) + 1);
    let released = false;
    return {
      engine,
      release: async (broken = false) => {
        if (released) return;
        released = true;
        const remaining = Math.max(0, (leases.get(engine) ?? 1) - 1);
        if (remaining === 0) leases.delete(engine);
        else leases.set(engine, remaining);
        if (broken && sharedCrypto === engine) sharedCrypto = null;
        const waitingForThisEngine = settlingShared === engine && sharedPendingWaiters > 0;
        if (sharedCrypto !== engine && ((!waitingForThisEngine && remaining === 0) || hardDisposed || engine.isDestroyed === true)) {
          await destroyEngine(engine);
        }
        maybeFinishDrain();
      },
    };
  };
  const createOverflowLease = async (extraGuard?: () => void): Promise<MobileAgentNetCryptoLease> => {
    const creation = MobileAgentNetEngine.create({ ...native, udp: false }, () => {
      cryptoGuard();
      extraGuard?.();
    });
    pendingOverflow.add(creation);
    let ephemeral: MobileAgentNetEngine;
    try {
      ephemeral = await creation;
    } catch (error) {
      pendingOverflow.delete(creation);
      maybeFinishDrain();
      throw error;
    }
    if (hardDisposed) {
      pendingOverflow.delete(creation);
      await ephemeral.destroy().catch(() => undefined);
      maybeFinishDrain();
      throw new Error('AGENT_NET_OWNER_CHANGED');
    }
    try {
      cryptoGuard();
      extraGuard?.();
    } catch (error) {
      pendingOverflow.delete(creation);
      await ephemeral.destroy().catch(() => undefined);
      maybeFinishDrain();
      throw error;
    }
    overflowEngines.add(ephemeral);
    pendingOverflow.delete(creation);
    let released = false;
    return {
      engine: ephemeral,
      release: async () => {
        if (released) return;
        released = true;
        overflowEngines.delete(ephemeral);
        await ephemeral.destroy().catch(() => undefined);
        maybeFinishDrain();
      },
    };
  };
  const acquireCryptoEngine = async (extraGuard?: () => void): Promise<MobileAgentNetCryptoLease> => {
    if (retired) throw new Error('AGENT_NET_OWNER_CHANGED');
    cryptoGuard();
    extraGuard?.();
    if (sharedCrypto && sharedCrypto.isDestroyed === true) {
      leases.delete(sharedCrypto);
      sharedCrypto = null;
    }
    if (sharedCrypto && (leases.get(sharedCrypto) ?? 0) < MAX_SHARED_CRYPTO_SESSIONS) {
      return leaseShared(sharedCrypto);
    }
    if (sharedCrypto && (leases.get(sharedCrypto) ?? 0) >= MAX_SHARED_CRYPTO_SESSIONS) {
      return createOverflowLease(extraGuard);
    }
    if (!sharedCryptoPending) {
      const creation = MobileAgentNetEngine.create({ ...native, udp: false }, cryptoGuard).then(
        engine => {
          if (sharedCryptoPending === creation) sharedCryptoPending = null;
          if (hardDisposed) {
            void engine.destroy().catch(() => undefined);
            throw new Error('AGENT_NET_OWNER_CHANGED');
          }
          try {
            cryptoGuard();
          } catch (error) {
            void engine.destroy().catch(() => undefined);
            throw error;
          }
          settlingShared = engine;
          if (!retired) sharedCrypto = engine;
          return engine;
        },
        error => {
          if (sharedCryptoPending === creation) sharedCryptoPending = null;
          maybeFinishDrain();
          throw error;
        },
      );
      sharedCryptoPending = creation;
    }
    sharedPendingWaiters += 1;
    let engine: MobileAgentNetEngine;
    try {
      engine = await sharedCryptoPending;
    } catch (error) {
      sharedPendingWaiters = Math.max(0, sharedPendingWaiters - 1);
      maybeFinishDrain();
      throw error;
    }
    const finishWaiter = () => {
      sharedPendingWaiters = Math.max(0, sharedPendingWaiters - 1);
      if (sharedPendingWaiters === 0 && settlingShared === engine) settlingShared = null;
    };
    if (hardDisposed || engine.isDestroyed === true) {
      finishWaiter();
      if (sharedCrypto !== engine && (leases.get(engine) ?? 0) === 0 && sharedPendingWaiters === 0) {
        await destroyEngine(engine);
      }
      maybeFinishDrain();
      throw new Error('AGENT_NET_OWNER_CHANGED');
    }
    try {
      cryptoGuard();
      extraGuard?.();
    } catch (error) {
      finishWaiter();
      if (sharedCrypto !== engine && (leases.get(engine) ?? 0) === 0 && sharedPendingWaiters === 0) {
        await destroyEngine(engine);
      }
      maybeFinishDrain();
      throw error;
    }
    if ((retired || sharedCrypto === engine) && (leases.get(engine) ?? 0) < MAX_SHARED_CRYPTO_SESSIONS) {
      const lease = leaseShared(engine);
      finishWaiter();
      return lease;
    }
    const overflowPromise = createOverflowLease(extraGuard);
    finishWaiter();
    return overflowPromise;
  };
  return { scope, api, signer, seed: native.seed, context: native.context, legacySigning: native.legacySigning === true,
    newTransportEngine(extraGuard, enhancedTransport) { return MobileAgentNetEngine.create({ ...native, udp: true, enhancedTransport }, () => { guard(); extraGuard(); }); },
    newCryptoEngine(extraGuard) { return MobileAgentNetEngine.create({ ...native, udp: false }, () => { guard(); extraGuard(); }); },
    acquireCryptoEngine,
    dispose: async (options?: { drain?: boolean }) => {
      if (hardDisposed) return;
      if (options?.drain) {
        retired = true;
        const hasPendingSharedHandover = sharedCrypto !== null && sharedCrypto === settlingShared && sharedPendingWaiters > 0;
        const idleShared = sharedCrypto && (leases.get(sharedCrypto) ?? 0) === 0 && !hasPendingSharedHandover ? sharedCrypto : null;
        sharedCrypto = null;
        drainingDisposers.add(hardDispose);
        await Promise.all([
          signer.destroy().catch(() => undefined),
          destroyEngine(idleShared),
        ]);
        maybeFinishDrain();
        return;
      }
      await hardDispose();
    } };
}

export async function ensureMobileAgentNetIdentity(options: MobileAgentNetEnrollmentOptions): Promise<PreparedMobileAgentNetIdentity> {
  const scope = mobileAgentNetIdentityScope(options.deviceId), owner = getMobileAuthOwner();
  const guard = ownerGuard(owner, scope, options.deviceId);
  guard();
  const rejoin = options.rejoin === true && !getActiveSelfHostedRelay();
  const pendingRejoin = inflight.get(scope + '\0rejoin');
  if (pendingRejoin) return pendingRejoin;
  if (!rejoin && cached?.scope === scope && cached.api.certificate.expiresAt - Date.now() > 24 * 60 * 60_000) return cached;
  const flightKey = rejoin ? scope + '\0rejoin' : scope;
  const existing = inflight.get(flightKey); if (existing) return existing;
  const routine = rejoin ? inflight.get(scope)?.catch(() => undefined) : undefined;
  const work = (async () => {
    await routine; guard();
    const route = getActiveSelfHostedRelay();
    if (route) {
      const signing = route.signing, membership = signing?.agentNet;
      if (!signing || !membership || membership.networkId !== 'private:' + route.relayId || membership.rootPublicKey !== signing.ownerPublicKey) {
        throw new Error('AGENT_NET_PAIRING_REQUIRED');
      }
      const native = { seed: signing.seed, context: route.relayId, deviceId: options.deviceId, legacySigning: true, udp: false };
      const signer = await MobileAgentNetEngine.create(native, guard);
      let retained = false;
      try {
        if (membership.pending) {
          const result = await post(route.baseUrl, '/join/status', { networkId: membership.networkId,
            requestId: membership.pending.requestId, pollToken: membership.pending.pollToken }, guard) as {
              status?: string; rootPublicKey?: string; certificate?: DeviceCertificate;
            };
          if (result.status !== 'approved' || result.rootPublicKey !== membership.rootPublicKey
            || !verifyMobileAgentNetCertificate(membership.rootPublicKey, result.certificate)
            || result.certificate.signingKey !== signer.identity.signingKey || result.certificate.transportKey !== signer.identity.transportKey) {
            throw new Error('AGENT_NET_PAIRING_NOT_APPROVED');
          }
          await completeSelfHostedAgentNetMembership({ owner, relayId: route.relayId, seed: signing.seed,
            expectedTransportKey: signer.identity.transportKey, expectedSigningKey: signer.identity.signingKey, membership: { version: 2,
              networkId: membership.networkId, rootPublicKey: membership.rootPublicKey, certificate: result.certificate } });
          await signer.destroy();
          return ensureMobileAgentNetIdentity(options);
        }
        if (!membership.certificate) throw new Error('AGENT_NET_PAIRING_REQUIRED');
        const value = prepared(scope, route.baseUrl, signer, native, membership.certificate, membership.rootPublicKey, guard, true);
        guard(); const previous = cached; cached = value; retained = true;
        if (previous && previous !== value) void previous.dispose({ drain: previous.scope === value.scope });
        return value;
      } finally { if (!retained) await signer.destroy(); }
    }
    const base = getOfficialAgentNetApiBaseUrl();
    if (!base || !base.startsWith('https://')) throw new Error('AGENT_NET_NOT_CONFIGURED');
    const slot = officialSlot(owner, base);
    const key = 'cindy.agent-net.official.v2.' + slot;
    const raw = await getSecureItem(key); guard();
    let record: OfficialRecord;
    if (raw) {
      try { record = JSON.parse(raw); } catch { throw new Error('AGENT_NET_IDENTITY_UNREADABLE'); }
      if (record.version !== 2 || typeof record.seed !== 'string' || fromBase64Url(record.seed).length !== 32
        || (!!record.rootPublicKey !== !!record.certificate)) throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
    } else {
      record = { version: 2, seed: toBase64Url(getRandomBytes(32)) };
      await setSecureItem(key, JSON.stringify(record), { thisDeviceOnly: true }); guard();
    }
    const native = { seed: record.seed, context: slot, deviceId: options.deviceId, udp: false };
    const signer = await MobileAgentNetEngine.create(native, guard);
    let retained = false;
    try {
      const old = record.certificate;
      if (old && (!record.rootPublicKey || !verifyMobileAgentNetCertificate(record.rootPublicKey, old, old.issuedAt)
        || old.subject !== owner.accountId || old.deviceId !== options.deviceId || !old.networkId.startsWith('account:')
        || old.signingKey !== signer.identity.signingKey || old.transportKey !== signer.identity.transportKey)) {
        throw new Error('AGENT_NET_IDENTITY_MISMATCH');
      }
      if (rejoin || !old || old.expiresAt - Date.now() <= 24 * 60 * 60_000) {
        try {
          const request = { deviceId: options.deviceId, name: options.deviceName.trim().slice(0, 64),
            signingKey: signer.identity.signingKey, transportKey: signer.identity.transportKey };
          const signature = await signer.sign(enrollmentPayload(request));
          const token = await options.getAccessToken(); guard();
          if (!token) throw new Error('AGENT_NET_ACCOUNT_AUTH_REQUIRED');
          const result = await post(base, '/enroll', { ...request, signature, ...(rejoin ? { rejoin: true } : { reportRevocation: true }) }, guard,
            'Bearer ' + token) as {
            rootPublicKey?: string; certificate?: DeviceCertificate;
          };
          if (typeof result.rootPublicKey !== 'string' || (record.rootPublicKey && record.rootPublicKey !== result.rootPublicKey)
            || !verifyMobileAgentNetCertificate(result.rootPublicKey, result.certificate)
            || !result.certificate.networkId.startsWith('account:') || result.certificate.subject !== owner.accountId
            || result.certificate.deviceId !== options.deviceId || result.certificate.signingKey !== signer.identity.signingKey
            || result.certificate.transportKey !== signer.identity.transportKey) throw new Error('AGENT_NET_IDENTITY_MISMATCH');
          record = { ...record, rootPublicKey: result.rootPublicKey, certificate: result.certificate };
          await setSecureItem(key, JSON.stringify(record), { thisDeviceOnly: true }); guard();
        } catch (error) {
          guard();
          if (rejoin || !old || old.expiresAt <= Date.now() || !enrollmentUnavailable(error)) throw error;
          if (cached?.scope === scope && cached.api.certificate.signature === old.signature) {
            cached.signer.assertCurrent();
            return cached;
          }
        }
      }
      const value = prepared(scope, base, signer, native, record.certificate!, record.rootPublicKey!, guard, false);
      guard(); const previous = cached; cached = value; retained = true;
      modeIdentity = { seed: record.seed, context: slot, deviceId: options.deviceId, guard };
      if (previous && previous !== value) void previous.dispose({ drain: !rejoin && previous.scope === value.scope });
      return value;
    } finally { if (!retained) await signer.destroy(); }
  })();
  inflight.set(flightKey, work);
  try { return await work; } finally { if (inflight.get(flightKey) === work) inflight.delete(flightKey); }
}
