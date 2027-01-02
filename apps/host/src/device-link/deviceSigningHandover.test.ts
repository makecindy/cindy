import assert from 'node:assert/strict';
import { createPrivateKey } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createPrivateNetwork, generateIdentity, issueCertificate, publicBytes } from '@cindy/agent-net-relay';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { createAgentNetNode, type AgentNetNodePorts } from '../../../desktop/src/main/device-link/agentNetNode.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.js';

const OWNER = 'synthetic-signing-handover-owner';
const unused = (): never => assert.fail('unexpected side effect');

async function computer(t: TestContext, { agentNetEnabled = false, expired = false, removed = false } = {}) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'host-signing-handover-'));
  configureAppDataDir(profile);
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  commitVolatileAppSession('cloud', OWNER, true);
  fs.writeFileSync(path.join(profile, 'device-link-settings.json'), JSON.stringify({
    remoteControlEnabled: true, remoteDesktopEnabled: false, revokedControllers: [], agentNetEnabled,
  }));
  const { root, bootstrap } = createPrivateNetwork('Test network', generateIdentity('test-root'));
  const records = new Map<string, string>();
  const state = { signedIn: true, enrollmentWorks: true, read: async (key: string): Promise<string | null> => records.get(key) ?? null };
  const agentNet: Omit<AgentNetNodePorts, 'enabled' | 'current'> = {
    base: () => 'https://agent-net.example.test', subject: () => OWNER, deviceId: () => 'host', deviceName: () => 'Computer',
    readSecret: key => state.read(key), writeSecret: async (key, value) => { records.set(key, value); },
    enroll: async (_base, body) => {
      if (!state.enrollmentWorks) throw new Error('ENROLLMENT_SERVICE_UNAVAILABLE');
      return { rootPublicKey: bootstrap.rootPublicKey, certificate: issueCertificate(root, { networkId: 'account:test', subject: OWNER, role: 'member',
        lifetimeMs: 7 * 24 * 60 * 60_000, identity: body as { deviceId: string; signingKey: string; transportKey: string } }) };
    },
    fetch: async () => { throw new Error('NO_NETWORK'); }, createWebSocket: async () => { throw new Error('NO_NETWORK'); },
    workerFile: () => null, coreModule: async () => { throw new Error('NO_CORE'); }, log: { info() {}, warn() {} },
  };
  if (expired) t.mock.timers.enable({ apis: ['Date'], now: Date.now() - 8 * 24 * 60 * 60_000 });
  const { certificate } = await createAgentNetNode({ ...agentNet, enabled: () => true, current: () => true }).member();
  if (expired) t.mock.timers.reset();
  assert.equal(certificate.expiresAt <= Date.now(), expired);
  const host = createHostDeviceLink({
    disableShareAvailability: unused, send: unused, preparePiSkillRuntime: unused, createRuntimeSession: unused,
    closeRuntimeSession: unused, atContext: unused, abortRuntimeSession: unused, onProjectTaskStatus: unused,
    assertRemoteInputControlBoundary: unused, setExtraDirs: unused, publish() {},
    piSubagent: { control: unused, stopDetachedTask: unused, getLiveSession: () => undefined },
    isBusyForProjectArchive: () => false, sessionInTurn: () => false, hasPendingInteraction: () => false,
    isSessionClaimed: async () => false,
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test',
    getWsUrl: () => 'ws://127.0.0.1:1', getToken: async () => 'synthetic-account-token', canRegister: () => state.signedIn,
    invoke: async () => ({ status: 404, body: {} }), subscribe: () => () => {},
    createWebSocket: () => {
      assert.ok(removed, 'unexpected connection');
      const socket = Object.assign(new EventEmitter(), { readyState: 1, bufferedAmount: 0, send() {}, close() {}, terminate() {} });
      setImmediate(() => socket.emit('close', 4410, Buffer.from('device removed')));
      return socket as never;
    },
    remoteDesktop: {
      bind() {}, mayConnect: () => removed, claimsConnection: () => false, request: async () => assert.fail(), settingsChanged() {},
      signalingLost() {}, stop: async () => {},
    },
    agentNet,
  });
  const running = setInterval(() => {}, 1_000);
  t.after(async () => {
    clearInterval(running);
    await host.stop();
    commitVolatileAppSession('signed-out', null, true);
    configureHostOwner({ userDataDir: profile, ownerId: null });
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const handedOver = async () => {
    const config = await host.buildRemoteDaemonEdgeConfig();
    assert.equal(config?.mode, 'delegated-relay');
    const key = config.mode === 'delegated-relay' ? config.deviceSigningKey : undefined;
    return key && { deviceId: key.deviceId, baseUrl: key.baseUrl, publicKey: publicBytes(createPrivateKey(key.signingPrivateKey)) };
  };
  const expected = { deviceId: 'host', baseUrl: 'https://agent-net.example.test', publicKey: certificate.signingKey };
  return { host, state, records, handedOver, expected };
}

test('hands the stored signing key to the background service right after a start with Agent-Net off', async t => {
  const { handedOver, expected } = await computer(t);
  assert.deepEqual(await handedOver(), expected);
});

test('hands over the stored signing key when the certificate expired and cannot be renewed', async t => {
  const { state, handedOver, expected } = await computer(t, { agentNetEnabled: true, expired: true });
  state.enrollmentWorks = false;
  assert.deepEqual(await handedOver(), expected);
});

test('does not wait for a slow read for long, and hands the key over at the next refresh', async t => {
  const { state, records, handedOver, expected } = await computer(t);
  let finish!: () => void;
  const held = new Promise<void>(resolve => { finish = resolve; });
  let reads = 0;
  state.read = async key => { reads += 1; await held; return records.get(key) ?? null; };
  const started = Date.now();
  assert.equal(await handedOver(), undefined);
  assert.ok(Date.now() - started < 10_000);
  finish();
  assert.deepEqual(await handedOver(), expected);
  assert.equal(reads, 1);
});

test('hands the key over at the next refresh when the first read failed', async t => {
  const { state, records, handedOver, expected } = await computer(t);
  state.read = async () => { throw new Error('KEYRING_LOCKED'); };
  assert.equal(await handedOver(), undefined);
  state.read = async key => records.get(key) ?? null;
  assert.deepEqual(await handedOver(), expected);
});

test('hands nothing over when the account signs out while the key is being read', async t => {
  const { host, state, records } = await computer(t);
  state.read = async key => { state.signedIn = false; return records.get(key) ?? null; };
  assert.equal(await host.buildRemoteDaemonEdgeConfig(), null);
});

test('reads the signing key again after the service removed this device', async t => {
  const { host, state, records, handedOver, expected } = await computer(t, { removed: true });
  let reads = 0;
  state.read = async key => { reads += 1; return records.get(key) ?? null; };
  const deadline = Date.now() + 8_000;
  while (host.state().issue !== 'device-removed') {
    assert.ok(Date.now() < deadline, 'the removal was not noticed');
    await new Promise(resolve => setImmediate(resolve));
  }
  const before = reads;
  assert.deepEqual(await handedOver(), expected);
  assert.equal(reads, before + 1);
});

test('reads the signing key again each time the background service reports that this device was removed', async t => {
  const { host, state, records, handedOver, expected } = await computer(t);
  let reads = 0;
  state.read = async key => { reads += 1; return records.get(key) ?? null; };
  const report = async (connected: boolean, issue: string | null, expectedReads: number) => {
    host.setDaemonEdgeStatus({ connected, issue });
    assert.deepEqual(await handedOver(), expected);
    assert.equal(reads, expectedReads);
  };
  await report(true, null, 1);
  await report(false, 'auth-failed', 1);
  await report(false, 'device-removed', 2);
  await report(false, 'device-removed', 2);
  await report(true, null, 2);
  await report(false, 'device-removed', 3);
});
