import { randomBytes, randomUUID, generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { identityFromSeed, issueCertificate, publicBytes, signature } from '../../../../packages/agent-net-relay/src/index.js';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';

const state = vi.hoisted(() => ({
  vault: new Map<string, string>(),
  writes: vi.fn(),
  destroy: vi.fn(),
  created: [] as Array<{ id: number; destroyed: boolean; destroy: ReturnType<typeof vi.fn> }>,
  createGate: null as ((index: number) => Promise<void> | void) | null,
  relayGeneration: 0,
  routeListeners: new Set<() => void>(),
}));
vi.mock('expo-crypto', () => ({ randomUUID: () => randomUUID(), getRandomBytes: (size: number) => new Uint8Array(randomBytes(size)) }));
vi.mock('@/config/env', () => ({ getOfficialAgentNetApiBaseUrl: () => 'https://agent-net.example.test' }));
vi.mock('@/auth/secureStorage', () => ({
  getSecureItem: async (key: string) => state.vault.get(key) ?? null,
  setSecureItem: async (key: string, value: string) => { state.writes(); state.vault.set(key, value); },
}));
vi.mock('@/device-link/selfHostedRelay', () => ({ completeSelfHostedAgentNetMembership: vi.fn() }));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => null,
  getSelfHostedRelayRouteGeneration: () => state.relayGeneration,
  subscribeSelfHostedRelayRoute: (listener: () => void) => {
    state.routeListeners.add(listener);
    return () => { state.routeListeners.delete(listener); };
  },
}));
vi.mock('@/device-link/agentNetNative', () => ({ MobileAgentNetEngine: class {
  identity: ReturnType<typeof identityFromSeed>; assertCurrent: () => void;
  private record: { id: number; destroyed: boolean; destroy: ReturnType<typeof vi.fn> };
  get isDestroyed() { return this.record.destroyed; }
  constructor(options: { context: string; seed: string; deviceId: string }, guard: () => void) {
    this.identity = identityFromSeed(options.context, options.seed, options.deviceId); this.assertCurrent = guard;
    this.record = { id: state.created.length + 1, destroyed: false, destroy: vi.fn() };
    state.created.push(this.record);
  }
  static async create(options: { context: string; seed: string; deviceId: string }, guard: () => void) {
    guard();
    const gate = state.createGate;
    if (gate) await gate(state.created.length + 1);
    return new this(options, guard);
  }
  async sign(text: string) { this.assertCurrent(); return signature(this.identity.signingPrivateKey, text); }
  async random() { return randomBytes(32).toString('base64url'); }
  async destroy() {
    if (this.record.destroyed) return;
    this.record.destroyed = true;
    this.record.destroy();
    state.destroy();
  }
} }));
import { clearMobileAgentNetIdentity, ensureMobileAgentNetIdentity } from '@/device-link/agentNetIdentity';

const options = { deviceId: 'phone', deviceName: 'Phone', getAccessToken: async () => 'unit-test-not-a-real-token' };
let root = generateKeyPairSync('ed25519').privateKey;
let issuedAt = Date.now(), status = 200, failure: Error | null = null, changeOwner = false;
beforeEach(async () => {
  state.createGate = null;
  await clearMobileAgentNetIdentity(); state.vault.clear(); state.writes.mockClear(); state.destroy.mockClear();
  state.created.length = 0; state.relayGeneration = 0; state.routeListeners.clear();
  setMobileAuthOwner('member'); root = generateKeyPairSync('ed25519').privateKey;
  issuedAt = Date.now() - 13.5 * 24 * 60 * 60_000; status = 200; failure = null; changeOwner = false;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    if (changeOwner) setMobileAuthOwner('other-member');
    if (failure) throw failure;
    if (status !== 200) return Response.json({ error: { code: status === 403 ? 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' : 'SERVICE_UNAVAILABLE' } }, { status });
    const request = JSON.parse(String(init.body));
    const certificate = issueCertificate(root, { networkId: 'account:unit-network', subject: getMobileAuthOwner().accountId,
      identity: request, role: 'owner', now: issuedAt });
    return Response.json({ rootPublicKey: publicBytes(root), certificate });
  }));
});
afterEach(async () => { await clearMobileAgentNetIdentity(); vi.useRealTimers(); vi.unstubAllGlobals(); setMobileAuthOwner(null); });

it.each(['network', 'service'] as const)('retains the stored certificate on a %s outage and renews on the next attempt', async kind => {
  const first = await ensureMobileAgentNetIdentity(options), previous = first.api.certificate;
  await clearMobileAgentNetIdentity(); state.writes.mockClear();
  const stored = [...state.vault.values()];
  if (kind === 'network') failure = new TypeError('Network request failed');
  else vi.mocked(fetch).mockResolvedValueOnce(new Response('Service unavailable', { status: 503 }));
  const retained = await ensureMobileAgentNetIdentity(options);
  expect(retained.api.certificate).toEqual(previous);
  expect([...state.vault.values()]).toEqual(stored); expect(state.writes).not.toHaveBeenCalled();
  failure = null; status = 200; issuedAt = Date.now();
  expect((await ensureMobileAgentNetIdentity(options)).api.certificate.expiresAt).toBeGreaterThan(previous.expiresAt);
});

it('keeps an existing signer and socket identity when early renewal is temporarily offline', async () => {
  const first = await ensureMobileAgentNetIdentity(options);
  failure = new TypeError('Network request failed');
  const retained = await ensureMobileAgentNetIdentity(options);
  expect(retained).toBe(first);
  expect(state.destroy).toHaveBeenCalledTimes(1);
  expect(() => first.signer.assertCurrent()).not.toThrow();
});

it('does not use an old certificate after an authoritative denial or pinned-root change', async () => {
  await ensureMobileAgentNetIdentity(options); await clearMobileAgentNetIdentity(); state.writes.mockClear();
  status = 403;
  await expect(ensureMobileAgentNetIdentity(options)).rejects.toThrow('DEVICE_REENROLLMENT_REQUIRES_APPROVAL');
  vi.mocked(fetch).mockResolvedValueOnce(new Response(new ReadableStream({ start(controller) {
    controller.error(new TypeError('Network request failed'));
  } }), { status: 403 }));
  await expect(ensureMobileAgentNetIdentity(options)).rejects.toMatchObject({ status: 403 });
  status = 200; root = generateKeyPairSync('ed25519').privateKey;
  await expect(ensureMobileAgentNetIdentity(options)).rejects.toThrow('AGENT_NET_IDENTITY_MISMATCH');
  expect(state.writes).not.toHaveBeenCalled();
});

it('does not reuse an expired identity or complete renewal for a changed account', async () => {
  const first = await ensureMobileAgentNetIdentity(options), expiration = first.api.certificate.expiresAt;
  await clearMobileAgentNetIdentity(); state.writes.mockClear();
  failure = new TypeError('Network request failed');
  vi.useFakeTimers(); vi.setSystemTime(expiration + 1);
  await expect(ensureMobileAgentNetIdentity(options)).rejects.toMatchObject({ status: 0 });
  vi.setSystemTime(expiration - 1); changeOwner = true;
  await expect(ensureMobileAgentNetIdentity(options)).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
  expect(state.writes).not.toHaveBeenCalled();
});

it('cannot invent an identity when initial enrollment is offline', async () => {
  failure = new TypeError('Network request failed');
  await expect(ensureMobileAgentNetIdentity(options)).rejects.toMatchObject({ status: 0 });
  expect([...state.vault.values()].every(raw => !JSON.parse(raw).certificate)).toBe(true);
});

it('rejoins at once with an unexpired revoked certificate and never falls back to it', async () => {
  issuedAt = Date.now() - 60_000;
  const first = await ensureMobileAgentNetIdentity(options), revoked = first.api.certificate;
  vi.mocked(fetch).mockClear();
  expect(await ensureMobileAgentNetIdentity(options)).toBe(first);
  expect(fetch).not.toHaveBeenCalled();
  failure = new TypeError('Network request failed');
  await expect(ensureMobileAgentNetIdentity({ ...options, rejoin: true })).rejects.toMatchObject({ status: 0 });
  failure = null; issuedAt = Date.now();
  const rejoined = await ensureMobileAgentNetIdentity({ ...options, rejoin: true });
  expect(JSON.parse(String(vi.mocked(fetch).mock.calls.at(-1)![1]!.body))).toMatchObject({ deviceId: 'phone', rejoin: true });
  expect(rejoined.api.certificate.issuedAt).toBeGreaterThan(revoked.issuedAt);
  expect(JSON.parse([...state.vault.values()][0]).certificate).toEqual(rejoined.api.certificate);
});

it('reuses a single persistent crypto engine across concurrent and sequential leases and cleans up on dispose and route change', async () => {
  issuedAt = Date.now() - 60_000;
  const identity = await ensureMobileAgentNetIdentity(options);
  const createdBefore = state.created.length;

  const [leaseA, leaseB] = await Promise.all([
    identity.acquireCryptoEngine(),
    identity.acquireCryptoEngine(),
  ]);
  expect(leaseA.engine).toBe(leaseB.engine);
  expect(state.created.length).toBe(createdBefore + 1);
  const sharedRecord = state.created.at(-1)!;

  await leaseA.release();
  await leaseB.release();
  expect(sharedRecord.destroyed).toBe(false);

  const leaseC = await identity.acquireCryptoEngine();
  expect(leaseC.engine).toBe(leaseA.engine);
  expect(state.created.length).toBe(createdBefore + 1);
  await leaseC.release();

  const brokenLease = await identity.acquireCryptoEngine();
  const concurrentLease = await identity.acquireCryptoEngine();
  await brokenLease.release(true);
  expect(sharedRecord.destroyed).toBe(false);
  await concurrentLease.release();
  expect(sharedRecord.destroyed).toBe(true);

  const freshLease = await identity.acquireCryptoEngine();
  expect(freshLease.engine).not.toBe(leaseA.engine);
  const freshRecord = state.created.at(-1)!;
  await freshLease.release();
  expect(freshRecord.destroyed).toBe(false);

  state.relayGeneration += 1;
  for (const listener of [...state.routeListeners]) listener();
  expect(freshRecord.destroyed).toBe(true);
});

it('overflows beyond the shared crypto session cap into tracked ephemeral engines destroyed immediately on clearMobileAgentNetIdentity and route change', async () => {
  issuedAt = Date.now() - 60_000;
  const identity = await ensureMobileAgentNetIdentity(options);
  const createdBefore = state.created.length;

  const sharedLeases = await Promise.all(
    Array.from({ length: 12 }, () => identity.acquireCryptoEngine()),
  );
  expect(state.created.length).toBe(createdBefore + 1);
  const sharedEngine = sharedLeases[0]!.engine;
  expect(sharedLeases.every(lease => lease.engine === sharedEngine)).toBe(true);

  const overflowLease = await identity.acquireCryptoEngine();
  expect(overflowLease.engine).not.toBe(sharedEngine);
  expect(state.created.length).toBe(createdBefore + 2);
  const sharedRecord = state.created[createdBefore]!;
  const overflowRecord = state.created[createdBefore + 1]!;
  expect(overflowRecord.destroyed).toBe(false);

  await clearMobileAgentNetIdentity();
  expect(sharedRecord.destroyed).toBe(true);
  expect(overflowRecord.destroyed).toBe(true);
  expect(overflowRecord.destroy).toHaveBeenCalledTimes(1);

  await overflowLease.release();
  for (const lease of sharedLeases) await lease.release();
  expect(overflowRecord.destroy).toHaveBeenCalledTimes(1);
  expect(state.created.every(record => record.destroyed)).toBe(true);

  const secondIdentity = await ensureMobileAgentNetIdentity(options);
  const secondCreatedBefore = state.created.length;
  const concurrentBurst = await Promise.all(
    Array.from({ length: 13 }, () => secondIdentity.acquireCryptoEngine()),
  );
  expect(state.created.length).toBe(secondCreatedBefore + 2);
  const secondSharedRecord = state.created[secondCreatedBefore]!;
  const secondOverflowRecord = state.created[secondCreatedBefore + 1]!;
  expect(secondOverflowRecord.destroyed).toBe(false);

  state.relayGeneration += 1;
  for (const listener of [...state.routeListeners]) listener();
  await Promise.resolve();
  expect(secondSharedRecord.destroyed).toBe(true);
  expect(secondOverflowRecord.destroyed).toBe(true);

  for (const lease of concurrentBurst) await lease.release();
  expect(secondOverflowRecord.destroy).toHaveBeenCalledTimes(1);
});

it('drains active shared and overflow crypto engines across same-scope certificate renewal without interrupting in-flight transfers', async () => {
  issuedAt = Date.now() - 13.5 * 24 * 60 * 60_000;
  const first = await ensureMobileAgentNetIdentity(options);
  const createdBefore = state.created.length;
  const leases = await Promise.all(
    Array.from({ length: 13 }, () => first.acquireCryptoEngine()),
  );
  const oldSharedRecord = state.created[createdBefore]!;
  const oldOverflowRecord = state.created[createdBefore + 1]!;

  issuedAt = Date.now();
  const renewed = await ensureMobileAgentNetIdentity(options);
  expect(renewed).not.toBe(first);
  expect(renewed.scope).toBe(first.scope);
  expect(oldSharedRecord.destroyed).toBe(false);
  expect(oldOverflowRecord.destroyed).toBe(false);
  expect(() => leases[0]!.engine.assertCurrent()).not.toThrow();
  expect(() => leases[12]!.engine.assertCurrent()).not.toThrow();
  await expect(first.acquireCryptoEngine()).rejects.toThrow('AGENT_NET_OWNER_CHANGED');

  await leases[12]!.release();
  expect(oldOverflowRecord.destroyed).toBe(true);
  expect(oldSharedRecord.destroyed).toBe(false);

  for (let i = 0; i < 11; i += 1) await leases[i]!.release();
  expect(oldSharedRecord.destroyed).toBe(false);
  await leases[11]!.release();
  expect(oldSharedRecord.destroyed).toBe(true);

  const secondLease = await renewed.acquireCryptoEngine();
  const renewedSharedRecord = state.created.at(-1)!;
  issuedAt = Date.now() - 13.5 * 24 * 60 * 60_000;
  await ensureMobileAgentNetIdentity({ ...options, rejoin: true });
  expect(renewedSharedRecord.destroyed).toBe(true);
  await secondLease.release();
});

it('enforces the 12-session shared cap when renewal retires an identity while concurrent callers wait on initial crypto engine creation', async () => {
  issuedAt = Date.now() - 13.5 * 24 * 60 * 60_000;
  const first = await ensureMobileAgentNetIdentity(options);
  let releaseInitialCrypto!: () => void;
  let initialBlocked = false;
  const blockedId = state.created.length + 1;
  state.createGate = (nextId) => {
    if (nextId === blockedId && !initialBlocked) {
      initialBlocked = true;
      return new Promise<void>((resolve) => { releaseInitialCrypto = resolve; });
    }
    return undefined;
  };

  const pendingLeases = Promise.all(
    Array.from({ length: 17 }, () => first.acquireCryptoEngine()),
  );
  await vi.waitFor(() => expect(initialBlocked).toBe(true));

  state.createGate = null;
  issuedAt = Date.now();
  const renewed = await ensureMobileAgentNetIdentity(options);
  expect(renewed).not.toBe(first);

  const createdBeforeRelease = state.created.length;
  releaseInitialCrypto();
  const leases = await pendingLeases;
  expect(leases).toHaveLength(17);

  const perEngine = new Map<unknown, number>();
  for (const lease of leases) {
    perEngine.set(lease.engine, (perEngine.get(lease.engine) ?? 0) + 1);
  }
  expect(Math.max(...perEngine.values())).toBe(12);
  expect(perEngine.size).toBe(6);

  const drainRecords = state.created.slice(createdBeforeRelease);
  expect(drainRecords).toHaveLength(6);
  expect(drainRecords.every(record => !record.destroyed)).toBe(true);

  await clearMobileAgentNetIdentity();
  expect(drainRecords.every(record => record.destroyed)).toBe(true);
  for (const lease of leases) await lease.release();
  expect(drainRecords.every(record => record.destroy.mock.calls.length === 1)).toBe(true);
});

it('keeps draining cleanup hooks alive when shared leases release before a pending overflow engine finishes creation', async () => {
  issuedAt = Date.now() - 13.5 * 24 * 60 * 60_000;
  const first = await ensureMobileAgentNetIdentity(options);
  const sharedLeases = await Promise.all(
    Array.from({ length: 12 }, () => first.acquireCryptoEngine()),
  );

  let releaseOverflow!: () => void;
  let overflowBlocked = false;
  const overflowId = state.created.length + 1;
  state.createGate = (nextId) => {
    if (nextId === overflowId && !overflowBlocked) {
      overflowBlocked = true;
      return new Promise<void>((resolve) => { releaseOverflow = resolve; });
    }
    return undefined;
  };
  const pendingOverflowLease = first.acquireCryptoEngine();
  await vi.waitFor(() => expect(overflowBlocked).toBe(true));

  state.createGate = null;
  issuedAt = Date.now();
  await ensureMobileAgentNetIdentity(options);

  for (const lease of sharedLeases) await lease.release();
  const overflowRecordIndex = state.created.length;
  releaseOverflow();
  const overflowLease = await pendingOverflowLease;
  const overflowRecord = state.created[overflowRecordIndex]!;
  expect(overflowRecord.destroyed).toBe(false);

  await clearMobileAgentNetIdentity();
  expect(overflowRecord.destroyed).toBe(true);
  expect(overflowRecord.destroy).toHaveBeenCalledTimes(1);

  await overflowLease.release();
  expect(overflowRecord.destroy).toHaveBeenCalledTimes(1);
});

it('preserves a freshly created shared crypto engine when drain runs between creation callback and awaiting continuations', async () => {
  issuedAt = Date.now() - 13.5 * 24 * 60 * 60_000;
  const first = await ensureMobileAgentNetIdentity(options);
  let releaseCreate!: () => void;
  let gatePromise!: Promise<void>;
  let blocked = false;
  const blockedId = state.created.length + 1;
  state.createGate = (nextId) => {
    if (nextId === blockedId && !blocked) {
      blocked = true;
      gatePromise = new Promise<void>((resolve) => { releaseCreate = resolve; });
      return gatePromise;
    }
    return undefined;
  };

  const leaseAPromise = first.acquireCryptoEngine();
  const leaseBPromise = first.acquireCryptoEngine();
  await vi.waitFor(() => expect(blocked).toBe(true));

  const events: string[] = [];
  let drainPromise!: Promise<void>;
  void gatePromise.then(() => Promise.resolve().then(() => {
    events.push('drain-start');
    drainPromise = first.dispose({ drain: true });
  }));
  void leaseAPromise.then(() => { events.push('leaseA-resolved'); }, () => { events.push('leaseA-rejected'); });
  void leaseBPromise.then(() => { events.push('leaseB-resolved'); }, () => { events.push('leaseB-rejected'); });

  state.createGate = null;
  releaseCreate();

  const [leaseA, leaseB] = await Promise.all([leaseAPromise, leaseBPromise]);
  await drainPromise;
  expect(events[0]).toBe('drain-start');
  expect(leaseA.engine).toBe(leaseB.engine);
  const sharedRecord = state.created[blockedId - 1]!;
  expect(sharedRecord.destroyed).toBe(false);
  expect(() => leaseA.engine.assertCurrent()).not.toThrow();

  await leaseA.release();
  expect(sharedRecord.destroyed).toBe(false);
  await leaseB.release();
  expect(sharedRecord.destroyed).toBe(true);
  expect(sharedRecord.destroy).toHaveBeenCalledTimes(1);

  const second = await ensureMobileAgentNetIdentity(options);
  let releaseSecond!: () => void;
  let secondGate!: Promise<void>;
  let secondBlocked = false;
  const secondBlockedId = state.created.length + 1;
  state.createGate = (nextId) => {
    if (nextId === secondBlockedId && !secondBlocked) {
      secondBlocked = true;
      secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
      return secondGate;
    }
    return undefined;
  };
  let failExtra = false;
  const failedAcquire = second.acquireCryptoEngine(() => {
    if (failExtra) throw new Error('CALLER_ABORTED');
  });
  await vi.waitFor(() => expect(secondBlocked).toBe(true));
  let secondDrain!: Promise<void>;
  void secondGate.then(() => Promise.resolve().then(() => {
    failExtra = true;
    secondDrain = second.dispose({ drain: true });
  }));
  state.createGate = null;
  releaseSecond();
  await expect(failedAcquire).rejects.toThrow('CALLER_ABORTED');
  await secondDrain;
  const abandonedRecord = state.created[secondBlockedId - 1]!;
  expect(abandonedRecord.destroyed).toBe(true);
  expect(abandonedRecord.destroy).toHaveBeenCalledTimes(1);
});
