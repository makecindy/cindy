import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import { enrollmentPayload } from '@cindy/agent-net-protocol';
import { issueCertificate, publicBytes, verifySignature } from '@cindy/agent-net-relay';
const state = vi.hoisted(() => ({
  subject: 'membership-a', scope: 'scope-a', base: 'https://agent-net.example.test', pending: false, unreadable: false,
  secureStorage: true, renamed: [] as Array<{ from: string; to: string }>, invalidated: 0,
  root: null as any, secrets: new Map<string, any>(), writes: [] as any[], requests: 0, bodies: [] as any[],
  beforeIssue: null as null | (() => Promise<void>), relay: null as any,
  deviceId: 'unit-device', retired: [] as string[], guest: null as null | { membershipId: string; organizationId: string },
}));
vi.mock('node:fs/promises', () => ({ default: {
  mkdir: vi.fn(async () => undefined),
  rename: vi.fn(async (from: string, to: string) => { state.renamed.push({ from, to }); state.unreadable = false; }),
} }));
vi.mock('node:fs', async (original) => ({ ...await original<any>(), existsSync: () => state.unreadable }));
vi.mock('../../appSessionState.js', () => ({ activeOwnerScopeKey: () => state.scope, isAppSessionBoundaryPending: () => state.pending }));
vi.mock('@cindy/auth-client/linux-cloud', () => ({ readCloudGuestSync: () => state.guest }));
vi.mock('../../authManager.js', () => ({ getCurrentUserId: () => state.subject, getCurrentOrganizationId: () => 'org-a', getActiveAuthRealm: () => 'global', getDeviceId: () => state.deviceId,
  getRetiredDeviceIds: () => state.retired }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => state.base }));
vi.mock('../selfHostedRelayRouting.js', () => ({ activeSelfHostedRelay: () => state.relay }));
vi.mock('../selfHostedRelayConfig.js', () => ({
  readRelaySecrets: (id: string) => state.secrets.get(id) ?? null,
  writeRelaySecrets: (id: string, value: unknown) => { state.writes.push(value); state.secrets.set(id, value); },
  relayDataPath: (...parts: string[]) => '/unit-only-never-written/' + parts.join('/'),
  secureStorageAvailable: () => state.secureStorage,
  invalidateRelayConfigCache: () => { state.invalidated++; },
}));
vi.mock('../crossProcessLock.js', () => ({ withCrossProcessLock: async (_path: string, _options: unknown, action: any) => action({ held: true }) }));
vi.mock('../../maker-host/outbound-fetch.desktop.js', () => ({ outboundFetch: vi.fn(), createOutboundHttpAgent: vi.fn() }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: vi.fn(async (_path: string, options: any) => {
  options.baseUrl(); state.requests++;
  const body = options.body; state.bodies.push(body);
  expect(verifySignature(body.signingKey, enrollmentPayload(body), body.signature)).toBe(true);
  await state.beforeIssue?.();
  const certificate = issueCertificate(state.root, { networkId: 'account:unit-network', subject: 'membership-a', role: 'owner',
    identity: { deviceId: body.deviceId, signingKey: body.signingKey, transportKey: body.transportKey } });
  return { rootPublicKey: publicBytes(state.root), certificate };
}) }));
import { backupUnreadableOfficialAgentNetIdentity, currentOfficialAgentNetClient, ensureOfficialAgentNetClient, officialAgentNetSlot, officialAgentNetStatementIdentity, outgoingOfficialAgentNetClient } from '../agentNetOfficial.js';
beforeEach(() => {
  state.subject = 'membership-a'; state.scope = 'scope-a'; state.pending = false; state.unreadable = false;
  state.secureStorage = true; state.renamed = []; state.invalidated = 0;
  state.base = 'https://agent-net.example.test'; state.root = generateKeyPairSync('ed25519').privateKey;
  state.secrets.clear(); state.writes = []; state.requests = 0; state.bodies = []; state.beforeIssue = null; state.relay = null;
  state.deviceId = 'unit-device'; state.retired = []; state.guest = null;
});
afterEach(() => vi.useRealTimers());
it('enrolls again on rejoin while the stored certificate is unexpired, and never falls back to it', async () => {
  const first = await ensureOfficialAgentNetClient('Unit device');
  await ensureOfficialAgentNetClient('Unit device');
  expect(state.requests).toBe(1);
  const rejoined = await ensureOfficialAgentNetClient('Unit device', { rejoin: true });
  expect(state.bodies.map((body) => body.rejoin)).toEqual([undefined, true]);
  expect(rejoined.identity.signingKey).toBe(first.identity.signingKey);
  expect(state.secrets.get(officialAgentNetSlot()).agentNet.certificate.signature).toBe(rejoined.certificate.signature);
  state.beforeIssue = async () => { throw Object.assign(new Error('enrollment unavailable'), { status: 503, code: 'NETWORK_ERROR' }); };
  await expect(ensureOfficialAgentNetClient('Unit device', { rejoin: true })).rejects.toMatchObject({ status: 503 });
});
it('single-flights account enrollment and keeps the signed identity in the existing encrypted vault', async () => {
  const [first, second] = await Promise.all([ensureOfficialAgentNetClient('Unit device'), ensureOfficialAgentNetClient('Unit device')]);
  expect(first).toBe(second); expect(state.requests).toBe(1);
  const saved = state.secrets.get(officialAgentNetSlot());
  expect(saved.agentNet.certificate.deviceId).toBe('unit-device');
  expect(saved.agentNet.signingPrivateKey).toContain('PRIVATE KEY');
  expect((await ensureOfficialAgentNetClient('Renamed')).identity.signingKey).toBe(first.identity.signingKey);
  expect(state.requests).toBe(1);
});
it('enrolls again under a replacement identity but still rejects any other identity mismatch', async () => {
  const original = await ensureOfficialAgentNetClient('Unit device');
  state.deviceId = 'other-device';
  await expect(ensureOfficialAgentNetClient('Unit device')).rejects.toThrow('AGENT_NET_IDENTITY_MISMATCH');
  state.deviceId = 'replacement-device'; state.retired = ['unit-device'];
  const renewed = await ensureOfficialAgentNetClient('Unit device');
  expect(renewed.certificate.deviceId).toBe('replacement-device');
  expect(renewed.certificate.signingKey).not.toBe(original.certificate.signingKey);
  expect(renewed.certificate.transportKey).not.toBe(original.certificate.transportKey);
  expect((await ensureOfficialAgentNetClient('Unit device')).certificate).toEqual(renewed.certificate);
  expect(state.secrets.get(officialAgentNetSlot()).agentNet.certificate.deviceId).toBe('replacement-device');
  expect(state.requests).toBe(2);
  state.deviceId = 'second-replacement'; state.retired.push('replacement-device');
  expect((await ensureOfficialAgentNetClient('Unit device')).certificate.deviceId).toBe('second-replacement');
  expect(state.requests).toBe(3);
});
async function restoreCloudProfile() {
  const old = await ensureOfficialAgentNetClient('Cloud desktop');
  state.deviceId = 'fresh-device';
  state.retired = ['new-hardware'];
  state.guest = { membershipId: 'membership-a', organizationId: 'org-a' };
  return old;
}
it('re-enrolls the restored desktop when the old device was on different hardware, without using its identity', async () => {
  const old = await restoreCloudProfile();
  expect(currentOfficialAgentNetClient()).toBeNull();
  expect(officialAgentNetStatementIdentity()).toBeNull();
  const next = await ensureOfficialAgentNetClient('Cloud desktop');
  expect(next.certificate.deviceId).toBe('fresh-device');
  expect(next.identity.signingKey).not.toBe(old.identity.signingKey);
  expect(next.identity.transportKey).not.toBe(old.identity.transportKey);
  expect(state.bodies[1].rejoin).toBeUndefined();
  expect(state.bodies[1].reportRevocation).toBe(true);
  expect((await ensureOfficialAgentNetClient('Cloud desktop')).certificate.deviceId).toBe('fresh-device');
  expect(state.requests).toBe(2);
});
it('keeps the old entry on failure and pins its root on the replacement request', async () => {
  await restoreCloudProfile();
  state.root = generateKeyPairSync('ed25519').privateKey;
  await expect(ensureOfficialAgentNetClient('Cloud desktop')).rejects.toThrow('UNTRUSTED_ENROLLMENT');
  expect(state.secrets.get(officialAgentNetSlot()).agentNet.certificate.deviceId).toBe('unit-device');
  expect(currentOfficialAgentNetClient()).toBeNull();
});
it.each(['no-guest', 'wrong-member', 'wrong-org', 'no-replacement', 'bad-certificate', 'wrong-owner'] as const)(
  'rejects an unrelated restored identity before requesting enrollment (%s)', async reason => {
    await restoreCloudProfile();
    if (reason === 'no-guest') state.guest = null;
    if (reason === 'wrong-member') state.guest!.membershipId = 'membership-b';
    if (reason === 'wrong-org') state.guest!.organizationId = 'org-b';
    if (reason === 'no-replacement') state.retired = [];
    if (reason === 'bad-certificate') state.secrets.get(officialAgentNetSlot()).agentNet.certificate.signature = 'invalid';
    if (reason === 'wrong-owner') state.subject = state.guest!.membershipId = 'membership-b';
    await expect(ensureOfficialAgentNetClient('Cloud desktop')).rejects.toThrow('AGENT_NET_IDENTITY_MISMATCH');
    expect(state.requests).toBe(1);
  },
);
it('resolves the outgoing official identity for handover close despite a pending boundary or selected relay', async () => {
  const enrolled = await ensureOfficialAgentNetClient('Unit device'), writes = state.writes.length;
  state.pending = true; state.relay = { relayId: 'selected-private' };
  expect(currentOfficialAgentNetClient()).toBeNull();
  expect(outgoingOfficialAgentNetClient()?.certificate.signature).toBe(enrolled.certificate.signature);
  expect(state.writes).toHaveLength(writes);
});
it('pins the original root across renewal and never replaces an unreadable credential file', async () => {
  const first = await ensureOfficialAgentNetClient('Unit device');
  const saved = state.secrets.get(officialAgentNetSlot());
  saved.agentNet.certificate = issueCertificate(state.root, { networkId: first.certificate.networkId, subject: first.certificate.subject,
    identity: first.identity, role: 'owner', now: Date.now() - 13 * 24 * 60 * 60_000 });
  state.root = generateKeyPairSync('ed25519').privateKey;
  await expect(ensureOfficialAgentNetClient('Unit device')).rejects.toThrow('UNTRUSTED_ENROLLMENT');
  expect(saved.agentNet.rootPublicKey).toBe(first.rootPublicKey);
  state.secrets.clear(); state.unreadable = true;
  await expect(ensureOfficialAgentNetClient('Unit device')).rejects.toThrow('AGENT_NET_IDENTITY_UNREADABLE');
});
it('does not persist a late certificate after the account changes', async () => {
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  state.beforeIssue = async () => { started.resolve(); await release.promise; };
  const pending = ensureOfficialAgentNetClient('Unit device'); await started.promise;
  state.scope = 'scope-b'; state.subject = 'membership-b'; release.resolve();
  await expect(pending).rejects.toThrow('AGENT_NET_OWNER_CHANGED');
  expect(state.writes.every((entry) => entry.agentNet === undefined)).toBe(true);
});

it.each([0, 503])('retains an unexpired identity on enrollment status %s and renews on the next attempt', async status => {
  const first = await ensureOfficialAgentNetClient('Unit device'), saved = state.secrets.get(officialAgentNetSlot());
  saved.agentNet.certificate = issueCertificate(state.root, { networkId: first.certificate.networkId, subject: first.certificate.subject,
    identity: first.identity, role: 'owner', now: Date.now() - 13.5 * 24 * 60 * 60_000 });
  const previous = saved.agentNet.certificate;
  state.writes = [];
  state.beforeIssue = async () => { throw Object.assign(new Error('enrollment unavailable'), { status, code: 'NETWORK_ERROR' }); };
  const retained = await ensureOfficialAgentNetClient('Unit device');
  expect(retained.certificate).toEqual(previous);
  expect(retained.identity.signingKey).toBe(first.identity.signingKey);
  expect(state.writes).toHaveLength(0);
  state.beforeIssue = null;
  expect((await ensureOfficialAgentNetClient('Unit device')).certificate.expiresAt).toBeGreaterThan(previous.expiresAt);
});

it('does not retain a certificate past expiry or after an authoritative renewal denial', async () => {
  const first = await ensureOfficialAgentNetClient('Unit device'), saved = state.secrets.get(officialAgentNetSlot());
  saved.agentNet.certificate = issueCertificate(state.root, { networkId: first.certificate.networkId, subject: first.certificate.subject,
    identity: first.identity, role: 'owner', now: Date.now() - 13.5 * 24 * 60 * 60_000 });
  state.beforeIssue = async () => { throw Object.assign(new Error('certificate rejected'), { status: 403, code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' }); };
  await expect(ensureOfficialAgentNetClient('Unit device')).rejects.toMatchObject({ status: 403 });
  vi.useFakeTimers(); vi.setSystemTime(saved.agentNet.certificate.expiresAt - 1);
  state.beforeIssue = async () => {
    vi.setSystemTime(saved.agentNet.certificate.expiresAt + 1);
    throw Object.assign(new Error('enrollment unavailable'), { status: 0, code: 'NETWORK_ERROR' });
  };
  await expect(ensureOfficialAgentNetClient('Unit device')).rejects.toMatchObject({ status: 0 });
});

it('uses the rejoined certificate for a connection arriving during rejoin', async () => {
  const waiting = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  state.beforeIssue = async () => {
    if (state.requests === 1) { started.resolve(); await waiting.promise; }
  };
  const ordinary = ensureOfficialAgentNetClient('Unit device');
  await started.promise;
  const rejoin = ensureOfficialAgentNetClient('Unit device', { rejoin: true });
  const reconnect = ensureOfficialAgentNetClient('Unit device');
  await new Promise<void>(resolve => setImmediate(resolve));
  const startedBeforeRenewalFinished = state.requests;
  waiting.resolve();
  const [previous, restored, connected] = await Promise.all([ordinary, rejoin, reconnect]);
  expect(startedBeforeRenewalFinished).toBe(1);
  expect(connected.certificate.signature).toBe(restored.certificate.signature);
  expect(previous.certificate.signature).not.toBe(restored.certificate.signature);
  expect(currentOfficialAgentNetClient()?.certificate.signature).toBe(restored.certificate.signature);
  expect(state.requests).toBe(2);
});

it('backs up an unreadable official identity file by renaming it and never touches readable files or when secure storage is unavailable', async () => {
  const slot = officialAgentNetSlot();
  state.unreadable = true;
  state.secureStorage = false;
  await expect(backupUnreadableOfficialAgentNetIdentity()).resolves.toBe(false);
  expect(state.renamed).toEqual([]);

  state.secureStorage = true;
  state.secrets.set(slot, { credential: 'agent-net-only', seed: 'valid-seed' });
  await expect(backupUnreadableOfficialAgentNetIdentity()).resolves.toBe(false);
  expect(state.renamed).toEqual([]);

  state.secrets.clear();
  await expect(backupUnreadableOfficialAgentNetIdentity()).resolves.toBe(true);
  expect(state.renamed).toHaveLength(1);
  expect(state.renamed[0].from).toBe('/unit-only-never-written/secrets/' + slot + '.enc');
  expect(state.renamed[0].to).toMatch(new RegExp(`^/unit-only-never-written/secrets/${slot}\\.enc\\.unreadable-\\d+-[0-9a-f]{8}\\.bak$`));
  expect(state.invalidated).toBe(1);
});
