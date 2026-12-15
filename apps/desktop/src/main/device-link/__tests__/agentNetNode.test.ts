import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { AgentNetWorkerSocket } from '@cindy/agent-net';
import { createPrivateNetwork, generateIdentity, issueCertificate } from '@cindy/agent-net-relay';
import { createTransportModeProof, verifyTransportModeProof } from '@cindy/agent-net-relay/client';
import { createAgentNetNode, type AgentNetNodePorts } from '../agentNetNode';
import { resetPeerOfficialStunCacheForTest } from '../agentNetStunDiscovery';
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
