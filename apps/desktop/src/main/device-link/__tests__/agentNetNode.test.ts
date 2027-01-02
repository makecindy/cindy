import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { AgentNetWorkerSocket } from '@cindy/agent-net';
import { createPrivateNetwork, generateIdentity, issueCertificate, verifySignature } from '@cindy/agent-net-relay';
import { createTransportModeProof, verifyTransportModeProof } from '@cindy/agent-net-relay/client';
import { agentNetNodeSharingView, createAgentNetNode, resetAgentNetNodeRelayCacheForTest, type AgentNetNodePorts } from '../agentNetNode';
import { getCachedPeerOfficialStunServer, resetPeerOfficialStunCacheForTest } from '../agentNetStunDiscovery';
import { acceptTransportStatement } from '../agentNetTransportStatement';

const { root, bootstrap } = createPrivateNetwork('Unit official network', generateIdentity('unit-root-owner'));

function fixture() {
  const records = new Map<string, string>();
  const state = { subject: 'account-a', lifetimeMs: 7 * 24 * 60 * 60_000, enrollments: 0, failEnrollment: false, enabled: true };
  const ports: AgentNetNodePorts = {
    base: () => 'https://agent-net.example.test', subject: () => state.subject, deviceId: () => 'host-device', deviceName: () => 'Unit Host',
    enabled: () => state.enabled, current: () => true,
    readSecret: async (key) => records.get(key) ?? null,
    writeSecret: async (key, value) => { records.set(key, value); },
    enroll: async (_base, body) => {
      state.enrollments++;
      if (state.failEnrollment) throw new Error('ENROLLMENT_SERVICE_UNAVAILABLE');
      const request = body as { deviceId: string; signingKey: string; transportKey: string };
      return { rootPublicKey: bootstrap.rootPublicKey, certificate: issueCertificate(root, { networkId: 'account:unit', subject: state.subject,
        identity: request, role: 'member', lifetimeMs: state.lifetimeMs }) };
    },
    fetch: async () => { throw new Error('NO_NETWORK_IN_UNIT_TEST'); },
    createWebSocket: async () => { throw new Error('NO_NETWORK_IN_UNIT_TEST'); },
    workerFile: () => null, coreModule: async () => { throw new Error('NO_CORE_IN_UNIT_TEST'); },
    log: { info() {}, warn() {} },
  };
  return { records, state, ports };
}

describe('createAgentNetNode', () => {
  afterEach(() => { vi.useRealTimers(); resetPeerOfficialStunCacheForTest(); });
  it('starts from the device list it saved last time when the official service cannot be reached', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-net-node-cache-'));
    const { ports } = fixture();
    Object.assign(ports, { directoryCacheFile: () => path.join(dir, 'directory.json'), workerFile: () => 'unit-worker.mjs',
      coreModule: async () => ({}) as WebAssembly.Module });
    const peer = { certificate: issueCertificate(root, { networkId: 'account:unit', subject: 'account-a', identity: generateIdentity('peer-desktop'),
      role: 'member' }), name: 'Desktop', online: true, remoteControlEnabled: true, capabilities: [] };
    const opened: Array<Parameters<typeof AgentNetWorkerSocket.open>[0]> = [];
    const socket = Object.assign(new EventEmitter(), { close: vi.fn(), useSessions: vi.fn(), restrictPeers: vi.fn() });
    const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockImplementation(async (options) => { opened.push(options); return socket as never; });
    try {
      await createAgentNetNode(ports).openSocket('account-a');
      expect(opened[0].cachedDirectory?.map((view) => view.certificate.deviceId)).toEqual(['host-device']);
      opened[0].onDirectory?.([peer]);
      await createAgentNetNode(ports).openSocket('account-a');
      expect(opened[1].cachedDirectory?.map((view) => view.certificate.deviceId).sort()).toEqual(['host-device', 'peer-desktop']);
      expect(opened[1].directoryExpiresAt).toBeGreaterThan(Date.now());
    } finally { open.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('enrolls once, keeps the identity only in the launcher credential record, and reuses it after a restart', async () => {
    const { records, state, ports } = fixture();
    const first = await createAgentNetNode(ports).member();
    expect(first.certificate).toMatchObject({ subject: 'account-a', deviceId: 'host-device', networkId: 'account:unit' });
    expect(state.enrollments).toBe(1);
    expect(records.size).toBe(1);
    const [[key, value]] = [...records];
    expect(key).toMatch(/^agent-net-[0-9a-f]{32}$/);
    expect(value).toContain('PRIVATE KEY');
    expect(key).not.toContain('example.test'); expect(key).not.toContain('account-a');
    const restarted = await createAgentNetNode(ports).member();
    expect(restarted.certificate.signature).toBe(first.certificate.signature);
    expect(state.enrollments).toBe(1);
    state.subject = 'account-b';
    const other = await createAgentNetNode(ports).member();
    expect(other.certificate.subject).toBe('account-b');
    expect(state.enrollments).toBe(2);
    expect(records.size).toBe(2);
  });

  it('exports a renewed certificate without opening a node, keeping the valid one during a transient failure', async () => {
    const { state, ports } = fixture();
    state.lifetimeMs = 60 * 60_000;
    const short = await createAgentNetNode(ports).member();
    state.failEnrollment = true;
    const kept = await createAgentNetNode(ports).exportEnrolledIdentity();
    expect(state.enrollments).toBe(2);
    expect(kept?.certificate.signature).toBe(short.certificate.signature);
    state.failEnrollment = false; state.lifetimeMs = 7 * 24 * 60 * 60_000;
    const renewed = await createAgentNetNode(ports).exportEnrolledIdentity();
    expect(state.enrollments).toBe(3);
    expect(renewed?.certificate.expiresAt).toBeGreaterThan(short.certificate.expiresAt);
    expect(renewed?.certificate.signingKey).toBe(short.identity.signingKey);
  });

  it('signs relay links with its stored identity while Agent-Net is off, and signs nothing it has no identity for', async () => {
    const { state, ports } = fixture();
    state.enabled = false;
    const neverJoined = createAgentNetNode(ports);
    await neverJoined.prepareTransportStatement();
    expect(neverJoined.transportAttestation('desktop-a', 'request-1')).toBeUndefined();
    expect(state.enrollments).toBe(0);
    state.enabled = true;
    const certificate = (await createAgentNetNode(ports).member()).certificate;
    state.enabled = false;
    const restarted = createAgentNetNode(ports);
    await restarted.prepareTransportStatement();
    const proof = restarted.transportAttestation('desktop-a', 'request-2');
    expect(proof).toMatchObject({ enabled: false });
    expect(verifyTransportModeProof(certificate, 'desktop-a', 'request-2', proof)).toBe(true);
    expect(state.enrollments).toBe(1);
    state.subject = 'account-b';
    expect(restarted.transportAttestation('desktop-a', 'request-3')).toBeUndefined();
  });

  it('signs requests with its stored identity while Agent-Net is off and for its own account only', async () => {
    const { state, ports } = fixture();
    expect(createAgentNetNode(ports).deviceSigner.key()).toBeNull();
    const { certificate } = await createAgentNetNode(ports).member();
    state.enabled = false;
    const node = createAgentNetNode(ports);
    await node.prepareTransportStatement();
    const key = node.deviceSigner.key()!;
    expect(key.deviceId).toBe('host-device');
    expect(verifySignature(certificate.signingKey, 'text', key.sign('text'))).toBe(true);
    expect(node.exportedDeviceKey()).toMatchObject({ deviceSigningKey: { deviceId: 'host-device', baseUrl: 'https://agent-net.example.test' } });
    state.subject = 'account-b';
    expect(node.deviceSigner.key()).toBeNull();
    expect(node.exportedDeviceKey()).toEqual({});
  });

  const signingKeyOf = async (ports: AgentNetNodePorts) => (await createAgentNetNode(ports).member()).certificate.signingKey;
  const signsWith = (node: ReturnType<typeof createAgentNetNode>, signingKey: string) => {
    const key = node.deviceSigner.key();
    return key !== null && verifySignature(signingKey, 'text', key.sign('text'));
  };

  it('never signs for a service with the key of another one', async () => {
    const { state, ports } = fixture();
    let base = 'https://agent-net.example.test';
    ports.base = () => base;
    const first = await signingKeyOf(ports);
    base = 'https://other-agent-net.example.test';
    const second = await signingKeyOf(ports);
    expect(second).not.toBe(first);
    state.enabled = false;
    base = 'https://agent-net.example.test/';
    const started = createAgentNetNode(ports);
    base = 'https://agent-net.example.test';
    await started.prepareTransportStatement();
    const joined = createAgentNetNode(ports);
    await joined.member();
    for (const node of [started, joined]) {
      base = 'https://agent-net.example.test';
      expect(signsWith(node, first)).toBe(true);
      base = 'https://other-agent-net.example.test';
      expect(node.deviceSigner.key()).toBeNull();
      expect(node.exportedDeviceKey()).toEqual({});
      await vi.waitFor(() => expect(signsWith(node, second)).toBe(true));
      expect(node.exportedDeviceKey()).toMatchObject({ deviceSigningKey: { baseUrl: base } });
    }
  });

  it.each([
    ['it is closed', (node: ReturnType<typeof createAgentNetNode>) => node.close()],
    ['this device was removed', (node: ReturnType<typeof createAgentNetNode>) => node.noteIdentityRefused('relay closed 4410')],
  ])('reads the signing key again after %s and still says "off"', async (_name, end) => {
    const { state, ports, records } = fixture();
    const signingKey = await signingKeyOf(ports);
    state.enabled = false;
    const started = createAgentNetNode(ports);
    await started.prepareTransportStatement();
    const joined = createAgentNetNode(ports);
    await joined.member();
    const stored = new Map(records);
    for (const node of [started, joined]) {
      expect(signsWith(node, signingKey)).toBe(true);
      end(node);
      expect(node.transportAttestation('desktop-a', 'request-1')).toMatchObject({ enabled: false });
      records.clear();
      expect(node.deviceSigner.key()).toBeNull();
      await node.prepareTransportStatement();
      expect(node.deviceSigner.key()).toBeNull();
      expect(node.transportAttestation('desktop-a', 'request-2')).toMatchObject({ enabled: false });
      for (const [key, value] of stored) records.set(key, value);
      end(node);
      expect(node.deviceSigner.key()).toBeNull();
      await vi.waitFor(() => expect(signsWith(node, signingKey)).toBe(true));
    }
  });

  it('does not take back a signing key that was still being read when it was closed', async () => {
    const { ports, records } = fixture();
    const signingKey = await signingKeyOf(ports);
    const stored = [...records];
    const waiting: Array<() => void> = [];
    const node = createAgentNetNode({ ...ports, readSecret: (key) => {
      const value = records.get(key) ?? null;
      return new Promise((resolve) => { waiting.push(() => resolve(value)); });
    } });
    const reading = node.prepareTransportStatement();
    node.close();
    records.clear();
    waiting.shift()!();
    await reading;
    expect(node.deviceSigner.key()).toBeNull();
    for (const [key, value] of stored) records.set(key, value);
    node.close();
    const again = node.prepareTransportStatement();
    await vi.waitFor(() => expect(waiting).toHaveLength(2));
    waiting[1]!();
    await again;
    expect(signsWith(node, signingKey)).toBe(true);
  });

  it('signs with the stored key once an enrollment that outlived the connection is finished', async () => {
    const { ports } = fixture();
    let finish!: () => void;
    const held = new Promise<void>((resolve) => { finish = resolve; });
    const node = createAgentNetNode({ ...ports, enroll: async (base, body) => { await held; return ports.enroll(base, body); } });
    const joining = node.member();
    node.close();
    await node.prepareTransportStatement();
    expect(node.deviceSigner.key()).toBeNull();
    finish();
    const { certificate } = await joining;
    await vi.waitFor(() => expect(signsWith(node, certificate.signingKey)).toBe(true));
  });

  it('asks for a key it could not read again, at most twice a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { ports } = fixture();
    const signingKey = await signingKeyOf(ports);
    let locked = true;
    const readSecret = vi.fn(async (key: string) => { if (locked) throw new Error('KEYRING_LOCKED'); return ports.readSecret(key); });
    const warn = vi.fn();
    const node = createAgentNetNode({ ...ports, readSecret, log: { info() {}, warn } });
    await node.prepareTransportStatement();
    locked = false;
    for (let i = 0; i < 3; i++) expect(node.deviceSigner.key()).toBeNull();
    expect(readSecret).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 30_000);
    expect(node.deviceSigner.key()).toBeNull();
    await vi.waitFor(() => expect(signsWith(node, signingKey)).toBe(true));
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  const SERVICES = ['https://agent-net.example.test', 'https://other-agent-net.example.test'] as const;
  async function twoServices() {
    const fixed = fixture(), place = { base: SERVICES[0] as string };
    fixed.ports.base = () => place.base;
    const first = await signingKeyOf(fixed.ports);
    place.base = SERVICES[1];
    const second = await signingKeyOf(fixed.ports);
    place.base = SERVICES[0];
    return { ...fixed, place, first, second };
  }

  it('keeps signing for the current service when an enrollment for the previous one finishes later', async () => {
    const { ports, state, records, place, second } = await twoServices();
    const enrolledElsewhere = [...records].at(-1)!;
    records.clear(); records.set(...enrolledElsewhere);
    const waiting = Promise.withResolvers<void>();
    const enroll = vi.fn(async (base: string, body: unknown) => { await waiting.promise; return ports.enroll(base, body); });
    const node = createAgentNetNode({ ...ports, enroll });
    const joining = node.member();
    await vi.waitFor(() => expect(enroll).toHaveBeenCalled());
    state.enabled = false;
    place.base = SERVICES[1];
    await node.prepareTransportStatement();
    expect(signsWith(node, second)).toBe(true);
    waiting.resolve();
    const { certificate } = await joining;
    expect(signsWith(node, second)).toBe(true);
    expect(node.exportedDeviceKey()).toMatchObject({ deviceSigningKey: { baseUrl: SERVICES[1] } });
    place.base = SERVICES[0];
    expect(node.deviceSigner.key()).toBeNull();
    await vi.waitFor(() => expect(signsWith(node, certificate.signingKey)).toBe(true));
  });

  it.each([
    ['before the change back', true, false], ['before the change back, with a request in between', true, true],
    ['after the change back, with a request in between', false, true],
  ])('signs again when the service was changed and changed back while its key was read, finished %s', async (_name, finishedAway, askedAway) => {
    const { ports, place, first } = await twoServices();
    const waiting: Array<() => void> = [];
    const node = createAgentNetNode({ ...ports, readSecret: async (key) => {
      await new Promise<void>((resolve) => { waiting.push(resolve); });
      return ports.readSecret(key);
    } });
    const reading = node.prepareTransportStatement();
    place.base = SERVICES[1];
    if (askedAway) expect(node.deviceSigner.key()).toBeNull();
    if (finishedAway) { waiting.shift()!(); await reading; }
    place.base = SERVICES[0];
    expect(node.deviceSigner.key()).toBeNull();
    await vi.waitFor(() => expect(waiting.length).toBeGreaterThan(0));
    for (const finish of waiting) finish();
    await vi.waitFor(() => expect(signsWith(node, first)).toBe(true));
  });

  it('finds a key that was stored by another process after it read none, and reads a missing one at most twice a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { ports, records } = fixture();
    const signingKey = await signingKeyOf(ports);
    const stored = [...records];
    records.clear();
    const readSecret = vi.fn(ports.readSecret);
    const warn = vi.fn();
    const node = createAgentNetNode({ ...ports, readSecret, log: { info() {}, warn } });
    for (let i = 0; i < 3; i++) {
      await node.prepareTransportStatement();
      expect(node.deviceSigner.key()).toBeNull();
    }
    expect(readSecret).toHaveBeenCalledTimes(1);
    for (const [key, value] of stored) records.set(key, value);
    vi.setSystemTime(Date.now() + 30_000);
    expect(node.deviceSigner.key()).toBeNull();
    await vi.waitFor(() => expect(signsWith(node, signingKey)).toBe(true));
    await node.prepareTransportStatement();
    expect(readSecret).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('does not hold an earlier failure against a service whose key it has read since', async () => {
    const { ports, place, first, second } = await twoServices();
    let locked = true;
    const node = createAgentNetNode({ ...ports, readSecret: async (key) => { if (locked) throw new Error('KEYRING_LOCKED'); return ports.readSecret(key); } });
    await node.prepareTransportStatement();
    locked = false;
    await node.prepareTransportStatement();
    expect(signsWith(node, first)).toBe(true);
    for (const [base, signingKey] of [[SERVICES[1], second], [SERVICES[0], first]] as const) {
      place.base = base;
      expect(node.deviceSigner.key()).toBeNull();
      await vi.waitFor(() => expect(signsWith(node, signingKey)).toBe(true));
    }
  });

  it('never signs with a wrong key and always recovers the right one, in whatever order changes, reads and enrollments finish', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const accounts = ['account-a', 'account-b'], devices = ['host-device', 'host-device', 'other-device'];
    let recovered = 0;
    for (let seed = 1; seed <= 40; seed++) {
      let random = seed * 0x9e3779b1;
      const below = (limit: number): number => {
        random = (random + 0x6d2b79f5) | 0;
        let mixed = Math.imul(random ^ (random >>> 15), 1 | random);
        mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
        return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
      };
      const { ports, records, state } = fixture();
      const place = { base: SERVICES[0] as string, device: 'host-device' };
      ports.base = () => place.base;
      ports.deviceId = () => place.device;
      const elsewhere: Array<[string, string]> = [];
      for (const base of SERVICES) {
        place.base = base;
        if (below(3) === 0) continue;
        await createAgentNetNode(ports).member();
        if (below(2) === 0) { elsewhere.push([...records].at(-1)!); records.delete(elsewhere.at(-1)![0]); }
      }
      const held: Array<() => void> = [];
      let enrolling = 0, slot = '', settled = false;
      const hold = () => settled ? Promise.resolve() : new Promise<void>((resolve) => { held.push(resolve); });
      const node = createAgentNetNode({ ...ports,
        readSecret: async (key) => {
          const value = records.get(key) ?? null, fails = !settled && below(6) === 0;
          await hold();
          if (fails) throw new Error('KEYRING_LOCKED');
          return value;
        },
        enroll: async (base, body) => { await hold(); return ports.enroll(base, body); } });
      const expected = async (): Promise<string | null> => {
        const probe = vi.fn(async (key: string) => { slot = key; return null; });
        await createAgentNetNode({ ...ports, readSecret: probe }).prepareTransportStatement();
        const certificate = (JSON.parse(records.get(slot) ?? '{}') as { agentNet?: { certificate: { deviceId: string; signingKey: string } } }).agentNet?.certificate;
        return certificate?.deviceId === place.device ? certificate.signingKey : null;
      };
      const flush = () => new Promise<void>((resolve) => { setImmediate(resolve); });
      const check = async (): Promise<boolean> => {
        const right = await expected(), key = node.deviceSigner.key();
        if (!key) return right === null;
        expect(right && verifySignature(right, 'text', key.sign('text')), `seed ${seed}`).toBe(true);
        expect(node.exportedDeviceKey()).toMatchObject({ deviceSigningKey: { deviceId: place.device, baseUrl: place.base } });
        return true;
      };
      const steps: Array<() => unknown> = [
        () => { place.base = SERVICES[below(2)]!; },
        () => { state.subject = accounts[below(5) === 0 ? 1 : 0]!; },
        () => { place.device = devices[below(3)]!; },
        () => node.close(),
        () => below(2) ? node.noteIdentityRefused('relay closed 4410') : node.forgetSigningIdentity(),
        () => { void node.prepareTransportStatement(); },
        () => { enrolling++; void (below(3) ? node.member() : node.rejoin()).catch(() => undefined).finally(() => { enrolling--; }); },
        () => { if (enrolling === 0) for (const [key, value] of elsewhere.splice(0)) if (!records.has(key)) records.set(key, value); },
        () => { vi.setSystemTime(Date.now() + below(40_000)); },
        check, check,
        ...Array.from({ length: 5 }, () => () => { held.splice(below(held.length || 1), 1)[0]?.(); }),
      ];
      for (let round = 0; round < 8; round++) {
        settled = false;
        for (let step = 0; step < 10; step++) {
          await steps[below(steps.length)]!();
          if (below(3)) await flush();
        }
        settled = true;
        for (const finish of held.splice(0)) finish();
        for (let turn = 0; turn < 50 && enrolling > 0; turn++) await flush();
        expect(enrolling).toBe(0);
        await flush();
        vi.setSystemTime(Date.now() + 30_000);
        await check();
        await flush();
        expect(await check(), `seed ${seed} round ${round}`).toBe(true);
        if (node.deviceSigner.key()) recovered++;
      }
    }
    expect(recovered).toBeGreaterThan(100);
  });

  it('still says "off" after its certificate expired while off, and a peer takes only "off" from an expired certificate', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.UTC(2026, 10, 1));
    const { state, ports } = fixture();
    state.lifetimeMs = 14 * 24 * 60 * 60_000;
    const joined = await createAgentNetNode(ports).member();
    state.enabled = false;
    vi.setSystemTime(Date.UTC(2026, 10, 22));
    const node = createAgentNetNode(ports);
    await node.prepareTransportStatement();
    const off = node.transportAttestation('desktop-a', 'request-1');
    expect(off).toMatchObject({ enabled: false });
    expect(state.enrollments).toBe(1);
    const accept = (proof: unknown, requestId: string, accepted = true) =>
      acceptTransportStatement(bootstrap.rootPublicKey, joined.certificate, 'desktop-a', requestId, proof, accepted);
    expect(accept(off, 'request-1')).toBe(true);
    expect(accept(createTransportModeProof(joined.identity, 'desktop-a', 'request-2', true), 'request-2')).toBe(false);
    expect(accept(off, 'request-1', false)).toBe(false);
    expect(accept(off, 'request-other')).toBe(false);
    expect(acceptTransportStatement(bootstrap.rootPublicKey, joined.certificate, 'desktop-b', 'request-1', off)).toBe(false);
    const otherRoot = createPrivateNetwork('Another network', generateIdentity('other-root-owner')).bootstrap.rootPublicKey;
    expect(acceptTransportStatement(otherRoot, joined.certificate, 'desktop-a', 'request-1', off)).toBe(false);
    vi.setSystemTime(Date.UTC(2026, 10, 2));
    expect(accept(createTransportModeProof(joined.identity, 'desktop-a', 'request-3', true), 'request-3')).toBe(true);
  });

  it('runs on the relay once Agent-Net refuses this identity, says "off", and peers take only "off" from a revoked device', async () => {
    const { state, ports } = fixture();
    const joined = await createAgentNetNode(ports).member();
    state.enabled = true;
    const node = createAgentNetNode({ ...ports, enroll: async () => { throw Object.assign(new Error('refused'), { code: 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL' }); },
      readSecret: async () => null, writeSecret: async () => {} });
    expect(node.active()).toBe(true);
    await expect(node.openSocket('account-a')).rejects.toThrow('AGENT_NET_IDENTITY_REFUSED');
    expect(node.active()).toBe(false);
    await expect(node.openSocket('account-a')).resolves.toBeNull();
    const revoked = createAgentNetNode(ports);
    await revoked.prepareTransportStatement();
    revoked.noteIdentityRefused('relay closed 4410');
    const off = revoked.transportAttestation('desktop-a', 'request-1');
    expect(off).toMatchObject({ enabled: false });
    const accept = (proof: unknown, requestId: string, accepted = true) => acceptTransportStatement(bootstrap.rootPublicKey,
      joined.certificate, 'desktop-a', requestId, proof, accepted, { offOnly: true });
    expect(accept(off, 'request-1')).toBe(true);
    expect(accept(createTransportModeProof(joined.identity, 'desktop-a', 'request-2', true), 'request-2')).toBe(false);
    expect(accept(off, 'request-1', false)).toBe(false);
    const broken = createAgentNetNode({ ...ports, readSecret: async () => { throw new Error('KEYRING_LOCKED'); } });
    await expect(broken.openSocket('account-a')).rejects.toThrow('KEYRING_LOCKED');
    expect(broken.active()).toBe(true);
  });

  it('rejoins whatever the certificate expiry, clears the refusal, and never falls back to the revoked certificate', async () => {
    const { state, ports } = fixture();
    const bodies: Array<{ rejoin?: unknown }> = [];
    const enroll = ports.enroll;
    ports.enroll = async (base, body) => { bodies.push(body as { rejoin?: unknown }); return enroll(base, body); };
    state.enabled = false;
    expect(await createAgentNetNode(ports).rejoin()).toBe('skipped');
    expect(state.enrollments).toBe(0);
    state.enabled = true;
    const node = createAgentNetNode(ports);
    const joined = await node.member();
    node.noteIdentityRefused('relay closed 4410');
    expect(node.active()).toBe(false);
    expect(await node.rejoin()).toBe('rejoined');
    expect(node.active()).toBe(true);
    expect(bodies.map((body) => body.rejoin)).toEqual([undefined, true]);
    expect((await node.member()).identity.signingKey).toBe(joined.identity.signingKey);
    expect(state.enrollments).toBe(2);
    state.failEnrollment = true;
    await expect(node.rejoin()).rejects.toThrow('ENROLLMENT_SERVICE_UNAVAILABLE');
  });
});


it('uses the rejoined Host certificate for a member request during rejoin', async () => {
  const { ports, state } = fixture();
  const waiting = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const enroll = ports.enroll;
  ports.enroll = async (base, body) => {
    const result = await enroll(base, body);
    if (!(body as { rejoin?: boolean }).rejoin) { started.resolve(); await waiting.promise; }
    return result;
  };
  const node = createAgentNetNode(ports);
  const ordinary = node.member();
  await started.promise;
  const rejoin = node.rejoin();
  await Promise.resolve();
  const reconnect = node.member();
  await new Promise<void>(resolve => setImmediate(resolve));
  const startedBeforeRenewalFinished = state.enrollments;
  waiting.resolve();
  const [previous, , connected] = await Promise.all([ordinary, rejoin, reconnect]);
  expect(startedBeforeRenewalFinished).toBe(1);
  expect(connected.certificate.signature).not.toBe(previous.certificate.signature);
  expect((await node.member()).certificate.signature).toBe(connected.certificate.signature);
});

it('discovers dual-region official STUN without blocking openSocket and forwards optional bindPort on Node Host', async () => {
  resetPeerOfficialStunCacheForTest();
  const { ports } = fixture();
  let resolvePeer!: (res: Response) => void;
  const fetched: string[] = [];
  ports.base = () => 'https://agent-net.cindy.com.cn';
  ports.workerFile = () => 'unit-worker.mjs';
  ports.coreModule = async () => ({}) as WebAssembly.Module;
  ports.bindPort = () => 41641;
  ports.fetch = async (url) => {
    fetched.push(String(url));
    if (String(url) === 'https://agent-net.cindy.com.cn/api/agent-net/info') {
      return Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: 'agent-net-stun.cindy.com.cn', features: [] });
    }
    if (String(url) === 'https://agent-net.cindy.app/api/agent-net/info') {
      return new Promise<Response>((resolve) => { resolvePeer = resolve; });
    }
    return new Response(null, { status: 404 });
  };
  const opened: Array<Parameters<typeof AgentNetWorkerSocket.open>[0]> = [];
  const socket = Object.assign(new EventEmitter(), { close: vi.fn(), useSessions: vi.fn(), restrictPeers: vi.fn(), setStunServers: vi.fn() });
  const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockImplementation(async (options) => { opened.push(options); return socket as never; });
  try {
    await createAgentNetNode(ports).openSocket('account-a');
    expect(opened[0].bindPort).toBe(41641);
    expect(opened[0].relayUdpServer).toBe('agent-net-stun.cindy.com.cn:3479');
    expect(opened[0].stunServers).toEqual(['agent-net-stun.cindy.com.cn:3479']);
    expect(fetched).toEqual(['https://agent-net.cindy.app/api/agent-net/info', 'https://agent-net.cindy.com.cn/api/agent-net/info']);
    resolvePeer(Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: 'agent-net-stun.cindy.app', features: [] }));
    await vi.waitFor(() => expect(socket.setStunServers).toHaveBeenCalledWith([
      'agent-net-stun.cindy.com.cn:3479',
      'agent-net-stun.cindy.app:3479',
    ]));

    const nonOfficialFetched: string[] = [];
    const { ports: custom } = fixture();
    custom.workerFile = () => 'unit-worker.mjs';
    custom.coreModule = async () => ({}) as WebAssembly.Module;
    custom.fetch = async (url) => {
      nonOfficialFetched.push(String(url));
      return Response.json({ protocolVersion: 2, mode: 'self-hosted', udpPort: 3479, stunHost: 'custom-stun.example.test', features: [] });
    };
    await createAgentNetNode(custom).openSocket('account-a');
    expect(nonOfficialFetched).toEqual(['https://agent-net.example.test/api/agent-net/info']);
    expect(opened[1].stunServers).toEqual(['custom-stun.example.test:3479']);
    expect(opened[1].bindPort).toBeUndefined();
  } finally { open.mockRestore(); resetPeerOfficialStunCacheForTest(); }
});

describe('sharing reads on the Agent-Net node', () => {
  const sockets: Array<EventEmitter & Record<string, unknown>> = [];
  function fakeSocket(extra: Record<string, unknown> = {}) {
    const socket: EventEmitter & Record<string, unknown> = Object.assign(new EventEmitter(), {
      useSessions: vi.fn(), restrictPeers: vi.fn(), refreshDirectory: vi.fn(),
      supports: vi.fn(() => true), certificateFor: vi.fn(() => undefined), scopedPeerTarget: vi.fn(() => null),
      relayConnected: vi.fn(() => true), ...extra,
    }) as unknown as EventEmitter & Record<string, unknown>;
    socket.close = vi.fn(() => { socket.emit('close', 1000); });
    sockets.push(socket);
    return socket;
  }
  function opening() {
    const opened: Array<Parameters<typeof AgentNetWorkerSocket.open>[0]> = [];
    const queue: Array<ReturnType<typeof fakeSocket>> = [];
    const open = vi.spyOn(AgentNetWorkerSocket, 'open').mockImplementation(async (options) => {
      opened.push(options);
      return (queue.shift() ?? fakeSocket()) as never;
    });
    return { opened, queue, open };
  }
  function ready() {
    const fx = fixture();
    fx.ports.workerFile = () => 'unit-worker.mjs';
    fx.ports.coreModule = async () => ({}) as WebAssembly.Module;
    return fx;
  }
  function request(host: { deviceId: string; networkId: string }, id = '00000000-0000-4000-8000-000000000001') {
    const guest = generateIdentity('guest-1'), now = Date.now();
    return { id, kind: 'provider-share' as const, networkId: host.networkId, hostDeviceId: host.deviceId, resourceId: 'share-1',
      guestDeviceId: 'guest-1', guestSigningKey: guest.signingKey, guestTransportKey: guest.transportKey,
      scope: { memberId: 'member-1', guestSubject: 'guest', memberVersion: 1 }, requestedAt: now, expiresAt: now + 60_000 };
  }
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); sockets.length = 0; });

  it('keeps the primary socket unscoped unless a delegation policy is supplied, then hands requests to it until the socket closes', async () => {
    const { opened } = opening();
    await createAgentNetNode(ready().ports).openSocket('account-a');
    expect(opened[0].scoped).toBeUndefined();
    expect(opened[0].onDelegationRequests).toBeUndefined();

    const { ports } = ready();
    const asked: string[] = [];
    ports.authorizeDelegation = async (req) => { asked.push(req.id); return false; };
    const node = createAgentNetNode(ports);
    const primary = fakeSocket();
    const { opened: scopedOpen, queue } = opening();
    queue.push(primary);
    await node.openSocket('account-a');
    expect(scopedOpen[0].scoped).toBe(true);
    const api = await node.member();
    scopedOpen[0].onDelegationRequests!([request(api.certificate)]);
    await vi.waitFor(() => expect(asked).toEqual(['00000000-0000-4000-8000-000000000001']));
    primary.emit('close', 1000);
    scopedOpen[0].onDelegationRequests!([request(api.certificate, '00000000-0000-4000-8000-000000000002')]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(asked).toEqual(['00000000-0000-4000-8000-000000000001']);
  });

  it('tells listeners when the current socket opens, its delegations change and it closes, and ignores a replaced socket', async () => {
    const { queue } = opening();
    const node = createAgentNetNode(ready().ports);
    const first = fakeSocket(), second = fakeSocket();
    queue.push(first, second);
    const seen: Array<unknown> = [], after: Array<unknown> = [];
    node.onDelegationsChange(() => { throw new Error('listener broke'); });
    const off = node.onDelegationsChange((socket) => seen.push(socket));
    node.onDelegationsChange((socket) => after.push(socket));
    await node.openSocket('account-a');
    first.emit('delegations');
    await node.openSocket('account-a');
    first.emit('delegations');
    second.emit('delegations');
    off();
    second.emit('close', 1000);
    expect(seen).toEqual([first, first, second, second]);
    expect(after).toEqual([first, first, second, second, null]);
  });

  it('stops approving and tells listeners the primary socket is gone as soon as the node closes, before the socket finishes closing', async () => {
    const { opened, queue } = opening();
    const fx = ready();
    const asked: string[] = [];
    fx.ports.authorizeDelegation = async (req) => { asked.push(req.id); return false; };
    const node = createAgentNetNode(fx.ports);
    const primary = fakeSocket();
    primary.close = vi.fn(() => { setImmediate(() => primary.emit('close', 1000)); });
    queue.push(primary);
    const seen: Array<unknown> = [];
    node.onDelegationsChange((socket) => seen.push(socket));
    await node.openSocket('account-a');
    const api = node.currentMember()!;
    node.close();
    expect(seen).toEqual([primary, null]);
    opened[0].onDelegationRequests!([request(api.certificate, '00000000-0000-4000-8000-000000000002')]);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(asked).toEqual([]);
    expect(seen).toEqual([primary, null]);
  });

  it('answers no scoped target instead of throwing while a newer connection replaces the socket', async () => {
    const { queue } = opening();
    const node = createAgentNetNode(ready().ports);
    queue.push(fakeSocket({ scopedPeerTarget: vi.fn(() => { throw new Error('AGENT_NET_CONNECTION_SUPERSEDED'); }) }));
    await node.openSocket('account-a');
    expect(node.scopedPeerTarget('peer')).toBeNull();
  });

  it('reads scoped targets, relay state and directory refresh only while Agent-Net is active', async () => {
    const { queue } = opening();
    const fx = ready();
    const node = createAgentNetNode(fx.ports);
    expect(node.scopedPeerTarget('peer')).toBeNull();
    expect(node.relayConnected()).toBe(false);
    node.refreshDirectory();
    const target = { relayId: 'relay-1', transportKey: 'key', delegation: {} };
    const socket = fakeSocket({ scopedPeerTarget: vi.fn((peer: string) => peer === 'peer' ? target : null) });
    queue.push(socket);
    await node.openSocket('account-a');
    expect(node.scopedPeerTarget('peer')).toBe(target);
    expect(node.scopedPeerTarget('other')).toBeNull();
    expect(node.relayConnected()).toBe(true);
    socket.relayConnected = vi.fn(() => false);
    expect(node.relayConnected()).toBe(false);
    delete socket.relayConnected;
    expect(node.relayConnected()).toBe(true);
    node.refreshDirectory();
    expect(socket.refreshDirectory).toHaveBeenCalledTimes(1);
    fx.state.enabled = false;
    expect(node.scopedPeerTarget('peer')).toBeNull();
    expect(node.relayConnected()).toBe(false);
  });

  it('gives only a verified, online certificate of another device on the same account', async () => {
    const { queue } = opening();
    const fx = ready();
    const node = createAgentNetNode(fx.ports);
    const issue = (id: string, subject = 'account-a', networkId = 'account:unit', signer = root) =>
      issueCertificate(signer, { networkId, subject, identity: generateIdentity(id), role: 'member' });
    const other = createPrivateNetwork('Other network', generateIdentity('other-owner'));
    const certs = new Map<string, unknown>([
      ['peer', issue('peer')], ['host-device', issue('host-device')], ['stranger', issue('stranger', 'account-b')],
      ['elsewhere', issue('elsewhere', 'account-a', 'account:other')], ['forged', issue('forged', 'account-a', 'account:unit', other.root)],
      ['renamed', issue('someone-else')], ['offline', issue('offline')],
    ]);
    const socket = fakeSocket({ supports: vi.fn((id: string) => id !== 'offline'), certificateFor: vi.fn((id: string) => certs.get(id)) });
    expect(node.certificateFor('peer')).toBeNull();
    queue.push(socket);
    await node.openSocket('account-a');
    expect(node.certificateFor('peer')).toBe(certs.get('peer'));
    for (const id of ['host-device', 'stranger', 'elsewhere', 'forged', 'renamed', 'offline', 'missing']) expect(node.certificateFor(id), id).toBeNull();
    fx.state.enabled = false;
    expect(node.certificateFor('peer')).toBeNull();
  });

  it('opens scoped sockets with the cached relay probe, its own guard and delegation events, and leaves them to the caller', async () => {
    const { opened, queue } = opening();
    const fx = ready();
    fx.ports.base = () => 'https://scoped.example.test';
    const fetched: string[] = [];
    fx.ports.fetch = async (url) => {
      fetched.push(String(url));
      return Response.json({ protocolVersion: 2, mode: 'self-hosted', udpPort: 3479, stunHost: 'scoped-stun.example.test', features: [] });
    };
    const asked: string[] = [];
    fx.ports.authorizeDelegation = async (req) => { asked.push(req.id); return false; };
    const node = createAgentNetNode(fx.ports);
    const api = await node.member();
    const seen: Array<unknown> = [];
    node.onDelegationsChange((socket) => seen.push(socket));
    const scoped = fakeSocket();
    queue.push(scoped);
    const onRelayClosed = vi.fn();
    const socket = await node.openScopedSocket(api, () => undefined, { onRelayClosed });
    expect(socket).toBe(scoped);
    expect(opened[0]).toMatchObject({ scoped: true, userId: 'account-a', relayUdpServer: 'scoped-stun.example.test:3479',
      stunServers: ['scoped-stun.example.test:3479'], onRelayClosed, workerFile: 'unit-worker.mjs' });
    opened[0].onDelegationRequests!([request(api.certificate)]);
    await vi.waitFor(() => expect(asked).toEqual(['00000000-0000-4000-8000-000000000001']));
    scoped.emit('delegations');
    node.close();
    expect(scoped.close).not.toHaveBeenCalled();
    scoped.emit('close', 1000);
    expect(seen).toEqual([scoped, scoped, scoped]);
    opened[0].onDelegationRequests!([request(api.certificate, '00000000-0000-4000-8000-000000000002')]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(asked).toEqual(['00000000-0000-4000-8000-000000000001']);
    await node.openScopedSocket(api, () => undefined);
    expect(fetched).toHaveLength(1);
    expect(opened[1].onRelayClosed).toBeUndefined();

    let allowed = true;
    const refused = fakeSocket();
    const guard = () => { if (!allowed) throw new Error('SCOPE_CHANGED'); };
    opening().open.mockImplementation(async () => { allowed = false; return refused as never; });
    await expect(node.openScopedSocket(api, guard)).rejects.toThrow('SCOPE_CHANGED');
    expect(refused.close).toHaveBeenCalled();
    await expect(node.openScopedSocket(api, guard)).rejects.toThrow('SCOPE_CHANGED');
  });

  it('drops what the old certificate was approving and hands the pending requests to the renewed certificate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { opened, queue } = opening();
    const fx = ready();
    fx.state.lifetimeMs = 23 * 60 * 60_000;
    const writes: string[] = [];
    fx.ports.fetch = async (url) => { if (!String(url).endsWith('/info')) writes.push(String(url)); throw new Error('NO_NETWORK_IN_UNIT_TEST'); };
    let release!: (allowed: boolean) => void;
    const decided = new Promise<boolean>((resolve) => { release = resolve; });
    const asked: string[] = [];
    fx.ports.authorizeDelegation = (req) => { asked.push(req.id); return asked.length === 1 ? decided : Promise.resolve(false); };
    const node = createAgentNetNode(fx.ports);
    const socket = fakeSocket({ replaceClient: vi.fn(async () => undefined) });
    socket.close = vi.fn();
    queue.push(socket);
    await node.openSocket('account-a');
    const before = node.currentMember()!;
    opened[0].onDelegationRequests!([request(before.certificate)]);
    await vi.waitFor(() => expect(asked).toEqual(['00000000-0000-4000-8000-000000000001']));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(socket.replaceClient).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(asked).toEqual(['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001']));
    release(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(writes).toEqual([]);
    expect(asked).toEqual(['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001']);
    opened[0].onDelegationRequests!([request(node.currentMember()!.certificate, '00000000-0000-4000-8000-000000000003')]);
    await vi.waitFor(() => expect(asked).toEqual(['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003']));
    node.close();
    opened[0].onDelegationRequests!([request(before.certificate, '00000000-0000-4000-8000-000000000002')]);
    await vi.advanceTimersByTimeAsync(0);
    expect(asked).toEqual(['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000003']);
    expect(node.currentMember()!.certificate.signature).not.toBe(before.certificate.signature);
  });

  it('does not rebuild the approver or replay requests when the node closes while the renewed certificate is being installed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { opened, queue } = opening();
    const fx = ready();
    fx.state.lifetimeMs = 23 * 60 * 60_000;
    fx.ports.fetch = async () => { throw new Error('NO_NETWORK_IN_UNIT_TEST'); };
    const asked: string[] = [];
    fx.ports.authorizeDelegation = (req) => { asked.push(req.id); return Promise.resolve(false); };
    const node = createAgentNetNode(fx.ports);
    let installed!: () => void;
    const socket = fakeSocket({ replaceClient: vi.fn(() => new Promise<void>((resolve) => { installed = resolve; })) });
    socket.close = vi.fn();
    queue.push(socket);
    await node.openSocket('account-a');
    const before = node.currentMember()!;
    opened[0].onDelegationRequests!([request(before.certificate)]);
    await vi.waitFor(() => expect(asked).toEqual(['00000000-0000-4000-8000-000000000001']));
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.waitFor(() => expect(socket.replaceClient).toHaveBeenCalledTimes(1));
    const changes: unknown[] = [];
    node.onDelegationsChange((value) => { changes.push(value); });
    const seen = [...asked];
    node.close();
    installed();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(asked).toEqual(seen);
    opened[0].onDelegationRequests!([request(before.certificate, '00000000-0000-4000-8000-000000000002')]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(asked).toEqual(seen);
    expect(changes).toEqual([null]);
  });

  it('lets a scoped socket reuse the relay mode the primary socket already read instead of probing again', async () => {
    const { opened, queue } = opening();
    const fx = ready();
    fx.ports.base = () => 'https://primary-mode.example.test';
    const fetched: string[] = [];
    fx.ports.fetch = async (url) => {
      fetched.push(String(url));
      return Response.json({ protocolVersion: 2, mode: 'self-hosted', udpPort: 3479, stunHost: 'primary-stun.example.test', features: [] });
    };
    const node = createAgentNetNode(fx.ports);
    queue.push(fakeSocket(), fakeSocket());
    await node.openSocket('account-a');
    await node.openScopedSocket(await node.member(), () => undefined);
    expect(fetched).toEqual(['https://primary-mode.example.test/api/agent-net/info']);
    expect(opened[1].stunServers).toEqual(['primary-stun.example.test:3479']);
  });

  it('never adds the official peer STUN to a scoped socket while the relay mode is unknown or self-hosted', async () => {
    resetPeerOfficialStunCacheForTest(); resetAgentNetNodeRelayCacheForTest();
    const { opened, queue } = opening();
    const fx = ready();
    const official = 'https://agent-net.cindy.com.cn', peer = 'https://agent-net.cindy.app';
    fx.ports.base = () => official;
    let mode: string | null = null;
    fx.ports.fetch = async (url) => {
      if (String(url) === peer + '/api/agent-net/info') {
        return Response.json({ protocolVersion: 2, mode: 'official', udpPort: 3479, stunHost: 'agent-net-stun.cindy.app', features: [] });
      }
      if (mode === null) throw new Error('INFO_UNREACHABLE');
      return Response.json({ protocolVersion: 2, mode, udpPort: 3479, stunHost: 'relay-stun.example.test', features: [] });
    };
    const node = createAgentNetNode(fx.ports);
    queue.push(fakeSocket(), fakeSocket(), fakeSocket(), fakeSocket());
    try {
      await node.openSocket('account-a');
      await vi.waitFor(() => expect(getCachedPeerOfficialStunServer(peer)).toBe('agent-net-stun.cindy.app:3479'));
      const api = await node.member();
      await node.openScopedSocket(api, () => undefined);
      expect(opened[1].stunServers ?? []).toEqual([]);
      resetAgentNetNodeRelayCacheForTest();
      mode = 'self-hosted';
      await node.openScopedSocket(api, () => undefined);
      expect(opened[2].stunServers).toEqual(['relay-stun.example.test:3479']);
      resetAgentNetNodeRelayCacheForTest();
      mode = 'official';
      await node.openScopedSocket(api, () => undefined);
      expect(opened[3].stunServers).toEqual(['relay-stun.example.test:3479', 'agent-net-stun.cindy.app:3479']);
    } finally { resetPeerOfficialStunCacheForTest(); resetAgentNetNodeRelayCacheForTest(); }
  });

  it('skips the delegation policy for a delegated client and exposes only reads through the sharing view', async () => {
    const { opened, queue } = opening();
    const fx = ready();
    fx.ports.authorizeDelegation = vi.fn(async () => true);
    const node = createAgentNetNode(fx.ports);
    const api = await node.member();
    const delegated = Object.assign(Object.create(Object.getPrototypeOf(api)), api, { delegation: { id: 'grant' } });
    queue.push(fakeSocket());
    await node.openScopedSocket(delegated, () => undefined);
    opened[0].onDelegationRequests!([request(api.certificate)]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(fx.ports.authorizeDelegation).not.toHaveBeenCalled();
    const view = agentNetNodeSharingView(node);
    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.keys(view).sort()).toEqual(['active', 'certificateFor', 'currentMember', 'onDelegationsChange', 'openScopedSocket',
      'refreshDirectory', 'relayConnected', 'scopedPeerTarget', 'supportsLinkedProviderShares']);
    expect(view.active()).toBe(true);
    fx.state.enabled = false;
    expect(view.active()).toBe(false);
  });

  it('tracks linked-provider-shares-v1 capability from /api/agent-net/info and fails closed when unavailable or inactive', async () => {
    resetAgentNetNodeRelayCacheForTest();
    const { queue } = opening();
    const fx = ready();
    fx.ports.base = () => 'https://linked-cap.example.test/';
    let mode: 'supported' | 'missing' | 'error' = 'error';
    fx.ports.fetch = async () => {
      if (mode === 'error') throw new Error('INFO_UNAVAILABLE');
      return Response.json({
        protocolVersion: 2,
        mode: 'official',
        features: mode === 'supported' ? ['sharing-authority-v2', 'linked-provider-shares-v1'] : ['sharing-authority-v2'],
      });
    };
    const node = createAgentNetNode(fx.ports);
    const view = agentNetNodeSharingView(node);
    queue.push(fakeSocket(), fakeSocket(), fakeSocket());
    try {
      await node.openSocket('account-a');
      const api = node.currentMember()!;
      expect(node.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(false);
      expect(view.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(false);

      mode = 'supported';
      await node.openSocket('account-a');
      expect(node.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(true);
      expect(view.supportsLinkedProviderShares(api.base + '/', api.rootPublicKey)).toBe(true);
      expect(node.supportsLinkedProviderShares(api.base, 'wrong-root')).toBe(false);
      expect(node.supportsLinkedProviderShares('https://other.example.test', api.rootPublicKey)).toBe(false);

      fx.state.enabled = false;
      expect(node.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(false);
      expect(view.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(false);
      fx.state.enabled = true;
      expect(view.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(true);

      mode = 'missing';
      await node.openSocket('account-a');
      expect(node.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(false);
      expect(view.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(false);
    } finally {
      node.close();
      resetAgentNetNodeRelayCacheForTest();
    }
  });

  it('prevents scoped sockets and superseded primary opens from poisoning or clearing linked-provider-shares-v1 cache', async () => {
    resetAgentNetNodeRelayCacheForTest();
    const { queue } = opening();
    const fx = ready();
    fx.ports.base = () => 'https://linked-guard.example.test';
    let releaseFirstInfo!: (response: Response) => void;
    let infoCall = 0;
    fx.ports.fetch = async () => {
      infoCall += 1;
      if (infoCall === 1) {
        return await new Promise<Response>((resolve) => { releaseFirstInfo = resolve; });
      }
      return Response.json({
        protocolVersion: 2,
        mode: 'official',
        features: ['sharing-authority-v2', 'linked-provider-shares-v1'],
      });
    };
    const node = createAgentNetNode(fx.ports);
    queue.push(fakeSocket(), fakeSocket(), fakeSocket());
    try {
      const staleOpen = node.openSocket('account-a');
      await vi.waitFor(() => expect(infoCall).toBe(1));
      await node.openSocket('account-a');
      const api = node.currentMember()!;
      expect(node.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(true);

      releaseFirstInfo(Response.json({ protocolVersion: 2, mode: 'official', features: [] }));
      await expect(staleOpen).rejects.toThrow('AGENT_NET_CONNECTION_SUPERSEDED');
      expect(node.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(true);

      const foreign = Object.assign(Object.create(Object.getPrototypeOf(api)), api, {
        rootPublicKey: 'foreign-root-key',
        delegation: { id: 'foreign-grant' },
      });
      await node.openScopedSocket(foreign, () => undefined);
      expect(node.supportsLinkedProviderShares(api.base, api.rootPublicKey)).toBe(true);
      expect(node.supportsLinkedProviderShares(api.base, 'foreign-root-key')).toBe(false);
    } finally {
      node.close();
      resetAgentNetNodeRelayCacheForTest();
    }
  });
});
