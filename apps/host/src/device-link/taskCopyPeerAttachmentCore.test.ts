import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, type KeyObject, randomBytes, randomUUID } from 'node:crypto';
import fsSync, { constants } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { setImmediate as nextTick } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { AgentNetSessionLinks, AgentNetWorkerSocket, agentNetSessionLane, routeSessionPeers, type AgentNetSessionLinksOptions } from '@cindy/agent-net';
import {
  approveJoin, createJoinRequest, generateIdentity, issueCertificate, publicBytes, startAgentNetRelay,
} from '@cindy/agent-net-relay';
import { AgentNetClient, pollJoin, submitJoin } from '@cindy/agent-net-relay/client';
import {
  DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1, FILE_PEER_CHANNEL, PROTOCOL_VERSION, buildAttachmentOssRef, buildPeerAttachmentRef,
  parsePeerAttachmentRef, DeviceLinkClient, type Envelope, type InvokePayload, type WsLike,
} from '@cindy/device-link';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createFilePeerCore } from '../../../desktop/src/main/device-link/filePeerCore.js';
import { filePeerSessionStream } from '../../../desktop/src/main/device-link/filePeerSessionRoute.js';
import type { TransferGuard } from '../../../desktop/src/main/device-link/remoteAttachmentCore.js';
import { createPeerAttachmentStore } from '../../../desktop/src/main/device-link/peerAttachmentStoreCore.js';
import { desktopTransferCodec } from '../../../desktop/src/main/device-link/transferCodec.js';
import { configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { ProfileHold } from '../agent/profile-hold.js';
import {
  TaskCopyPeerDiscardError, TaskCopyPeerUploadError, createHostDeviceLink, type HostDeviceLinkPorts,
} from '../device-link.ts';
import { createHostTaskCopyPrivateRelayManager, schedulePrivateRelayExpiry } from './taskCopyPrivateRelayChannelCore.ts';
import { evaluateTaskCopyPeerAttachmentPolicy } from './taskCopyPeerAttachmentCore.ts';

const sha256Hex = (buf: Buffer) => createHash('sha256').update(buf).digest('hex');

async function until(predicate: () => boolean | Promise<boolean>, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for loopback condition');
    await nextTick();
  }
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function listInboxFiles(profileDir: string, ownerId: string): Promise<string[]> {
  const dir = ownerScopedPath(profileDir, ownerId, 'peer-attachment-inbox');
  try {
    return (await fs.readdir(dir)).sort();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw error;
  }
}

interface ControlledRelay {
  url: string;
  sockets: Map<string, WebSocket>;
  frames: Array<{ src: string; dst?: string; env: Envelope }>;
  onInvoke?: (src: string, dst: string, payload: InvokePayload) => Promise<'forward' | 'drop'> | 'forward' | 'drop';
  onInvokeResult?: (src: string, dst: string, reqPayload: InvokePayload | undefined, env: Envelope) => Promise<'forward' | 'drop'> | 'forward' | 'drop';
  dropClient(deviceId: string): void;
  close(): Promise<void>;
}

async function startControlledRelay(t: test.TestContext, ownerId: string): Promise<ControlledRelay> {
  const sockets = new Map<string, WebSocket>();
  const frames: Array<{ src: string; dst?: string; env: Envelope }> = [];
  const reqById = new Map<string, InvokePayload>();
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `ws://127.0.0.1:${address.port}`;

  const relay: ControlledRelay = {
    url,
    sockets,
    frames,
    dropClient(deviceId: string) {
      const ws = sockets.get(deviceId);
      if (ws) {
        sockets.delete(deviceId);
        ws.terminate();
      }
    },
    async close() {
      for (const ws of sockets.values()) {
        try { ws.terminate(); } catch { }
      }
      sockets.clear();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };

  server.on('connection', (ws, req) => {
    const auth = String(req.headers.authorization ?? '');
    const deviceId = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : 'unknown';
    sockets.set(deviceId, ws);
    ws.on('message', async raw => {
      const env = JSON.parse(String(raw)) as Envelope;
      if (env.kind === 'hello') {
        ws.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: { serverProtocolVersion: PROTOCOL_VERSION, deviceId, userId: ownerId },
        }));
        return;
      }
      if (env.kind === 'ping') {
        ws.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'pong' }));
        return;
      }
      frames.push({ src: deviceId, dst: env.dst, env });
      if (env.kind === 'invoke' && env.id && env.dst) {
        const payload = unwrapPayload(env.payload);
        if (payload) reqById.set(env.id, payload);
        if (payload && relay.onInvoke) {
          const decision = await relay.onInvoke(deviceId, env.dst, payload);
          if (decision === 'drop') return;
        }
      }
      if (env.kind === 'invoke-result' && env.id && env.dst && relay.onInvokeResult) {
        const decision = await relay.onInvokeResult(deviceId, env.dst, reqById.get(env.id), env);
        if (decision === 'drop') return;
      }
      if (!env.dst) return;
      const target = sockets.get(env.dst);
      if (!target || target.readyState !== 1) return;
      target.send(JSON.stringify({ ...env, src: deviceId }));
    });
    ws.on('close', () => {
      if (sockets.get(deviceId) === ws) sockets.delete(deviceId);
    });
  });

  t.after(() => relay.close());
  return relay;
}

function unwrapPayload(payload: unknown): InvokePayload | undefined {
  if (!payload || typeof payload !== 'object') return undefined;
  const rec = payload as Record<string, unknown>;
  if ('__cindyDeviceLinkTransport' in rec && typeof rec.data === 'string') {
    try {
      return JSON.parse(rec.data) as InvokePayload;
    } catch {
      return undefined;
    }
  }
  return payload as InvokePayload;
}

function extractAttachmentOp(payload: InvokePayload | undefined): string | null {
  if (!payload || payload.channel !== FILE_PEER_CHANNEL || !Array.isArray(payload.args)) return null;
  const req = payload.args[0] as { action?: unknown; payload?: unknown; request?: { op?: unknown } } | undefined;
  if (!req || typeof req !== 'object') return null;
  if (req.action === 'attachment' && typeof req.request?.op === 'string') return req.request.op;
  if (req.action === 'stream-rpc' && typeof req.payload === 'string') {
    try {
      const inner = JSON.parse(req.payload) as { args?: Array<{ request?: { op?: unknown } }> };
      const op = inner.args?.[0]?.request?.op;
      return typeof op === 'string' ? op : null;
    } catch {
      return null;
    }
  }
  return typeof req.action === 'string' ? req.action : null;
}

async function createPeerHost(
  t: test.TestContext,
  relayUrl: string,
  deviceId: string,
  profileDir: string,
  extra: Partial<HostDeviceLinkPorts> = {},
  options: { autoStop?: boolean; settings?: Record<string, unknown> } = {},
) {
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(
    path.join(profileDir, 'device-link-settings.json'),
    JSON.stringify({
      remoteControlEnabled: true,
      revokedControllers: [],
      disabledControlDeviceIds: [],
      ...options.settings,
    }),
    'utf8',
  );
  const host = createHostDeviceLink({
    profileDir,
    version: '0.0.0-test',
    getWsUrl: () => relayUrl,
    getToken: async () => deviceId,
    canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }),
    subscribe: () => () => {},
    disableShareAvailability: async () => {},
    piSubagent: { getLiveSession: () => null } as unknown as HostDeviceLinkPorts['piSubagent'],
    worktree: {} as unknown as HostDeviceLinkPorts['worktree'],
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    onProjectTaskStatus: () => {},
    preparePiSkillRuntime: async () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    atContext: () => ({ scan: async () => ({}), usage: async () => ({}) }) as unknown as ReturnType<HostDeviceLinkPorts['atContext']>,
    abortRuntimeSession: async () => undefined,
    send: async () => ({}),
    assertRemoteInputControlBoundary: async () => ({ ownerId: 'owner-peer', sourceDeviceId: null }) as unknown as Awaited<ReturnType<HostDeviceLinkPorts['assertRemoteInputControlBoundary']>>,
    setExtraDirs: async () => [],
    isSessionClaimed: async () => false,
    readMachineStatus: async () => ({} as never),
    ...extra,
  });
  if (options.autoStop !== false) {
    t.after(async () => { await host.stop(); });
  }
  await until(() => host.state().status === 'online' && host.getSelfDeviceId() === deviceId);
  return host;
}

async function setupPair(
  t: test.TestContext,
  ownerId: string,
  options: {
    alphaExtra?: Partial<HostDeviceLinkPorts>;
    betaExtra?: Partial<HostDeviceLinkPorts>;
    alphaSettings?: Record<string, unknown>;
    betaSettings?: Record<string, unknown>;
  } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-task-peer-attach-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profileAlpha = path.join(root, 'alpha');
  const profileBeta = path.join(root, 'beta');
  await fs.mkdir(profileAlpha, { recursive: true });
  await fs.mkdir(profileBeta, { recursive: true });
  configureUserDataDir(profileBeta);
  configureHostOwner({ userDataDir: profileBeta, ownerId });
  t.after(() => configureHostOwner({ userDataDir: profileBeta, ownerId: null }));

  const relay = await startControlledRelay(t, ownerId);
  const hostAlpha = await createPeerHost(t, relay.url, 'device-alpha', profileAlpha, options.alphaExtra, { settings: options.alphaSettings });
  let hostBeta = await createPeerHost(t, relay.url, 'device-beta', profileBeta, options.betaExtra, { autoStop: false, settings: options.betaSettings });
  t.after(async () => { await hostBeta.stop(); });

  const restartBeta = async () => {
    await hostBeta.stop();
    hostBeta = await createPeerHost(t, relay.url, 'device-beta', profileBeta, options.betaExtra, { autoStop: false, settings: options.betaSettings });
    return hostBeta;
  };

  return { root, profileAlpha, profileBeta, ownerId, relay, hostAlpha, getHostBeta: () => hostBeta, restartBeta };
}

test('single-chunk and multi-MiB WS uploads land in peer-attachment-inbox, verify byte integrity, and discard cleanly to 0 files', async t => {
  const env = await setupPair(t, 'owner-peer-roundtrip');
  const smallPayload = randomBytes(42 * 1024 + 13);
  const largePayload = randomBytes(2 * 1024 * 1024 + 317 * 1024);
  const handoffId = randomUUID();
  const progressMarks: number[] = [];

  const smallRef = await env.hostAlpha.uploadTaskMigrationFile('device-beta', smallPayload, {
    preSend: () => {},
    signal: new AbortController().signal,
  });
  const parsedSmall = parsePeerAttachmentRef(smallRef);
  assert.ok(parsedSmall);
  assert.equal(parsedSmall.size, smallPayload.length);
  assert.equal(parsedSmall.sha256, sha256Hex(smallPayload));

  const largeRef = await env.hostAlpha.uploadTaskMigrationFile('device-beta', largePayload, {
    preSend: () => {},
    signal: new AbortController().signal,
    handoffId,
    onProgress: bytes => progressMarks.push(bytes),
  });
  const parsedLarge = parsePeerAttachmentRef(largeRef);
  assert.ok(parsedLarge);
  assert.equal(parsedLarge.size, largePayload.length);
  assert.equal(parsedLarge.sha256, sha256Hex(largePayload));
  assert.deepEqual(progressMarks, [1024 * 1024, 2 * 1024 * 1024, largePayload.length]);

  const inboxFiles = await listInboxFiles(env.profileBeta, env.ownerId);
  assert.equal(inboxFiles.length, 4);
  assert.ok(inboxFiles.includes(parsedSmall.ticket));
  assert.ok(inboxFiles.includes(`${parsedSmall.ticket}.json`));
  assert.ok(inboxFiles.includes(parsedLarge.ticket));
  assert.ok(inboxFiles.includes(`${parsedLarge.ticket}.json`));

  await assert.rejects(() => fs.access(ownerScopedPath(env.profileBeta, env.ownerId, 'plugin-package-inbox')));

  const inboxRoot = ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox');
  const store = createPeerAttachmentStore(() => ({ root: inboxRoot, current: () => true }));
  const copiedDir = path.join(env.root, 'copied');
  await fs.mkdir(copiedDir, { recursive: true });
  await store.copyPeerAttachment(parsedSmall, path.join(copiedDir, 'small.bin'), 'device-alpha');
  await store.copyPeerAttachment(parsedLarge, path.join(copiedDir, 'large.bin'), 'device-alpha');
  assert.deepEqual(await fs.readFile(path.join(copiedDir, 'small.bin')), smallPayload);
  assert.deepEqual(await fs.readFile(path.join(copiedDir, 'large.bin')), largePayload);

  await env.hostAlpha.discardTaskMigrationFile('device-beta', smallRef, { preSend: () => {} });
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 2);

  const receipt = await env.hostAlpha.discardTaskMigrationFileVerified('device-beta', largeRef, {
    preSend: () => {},
    handoffId,
  });
  assert.equal(receipt.confirmed, true);
  assert.equal(receipt.status, 'deleted');
  assert.equal(receipt.ticket, parsedLarge.ticket);
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);
});

test('policy and protocol gates block private relay, encrypted-only, direct preference, OSS refs, and plugin-package spoofing', async t => {
  const env = await setupPair(t, 'owner-peer-policy');
  const sample = randomBytes(4096);

  const framesBeforeBadRef = env.relay.frames.length;
  for (const badRef of [
    buildAttachmentOssRef({ ossKey: 'cindy/device-link/media/a.bin', size: 10, sha256: 'a'.repeat(64) }),
    'agent-net-v3/slot/obj',
    'cindy/device-link/shared-task/x.bin',
    'not-a-valid-ref',
  ]) {
    await assert.rejects(
      () => env.hostAlpha.discardTaskMigrationFile('device-beta', badRef, { preSend: () => {} }),
      (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.retryable === false
        && (err.code === 'MIGRATION_UNSUPPORTED' || err.code === 'MIGRATION_INVALID_REQUEST'),
    );
  }
  assert.equal(env.relay.frames.length, framesBeforeBadRef);

  const relayCfgPath = ownerScopedPath(env.profileAlpha, env.ownerId, 'device-link-relay', 'config.json');
  await fs.mkdir(path.dirname(relayCfgPath), { recursive: true });
  await fs.writeFile(relayCfgPath, JSON.stringify({ active: { relayId: 'r1', baseUrl: 'https://relay.example.invalid' } }), 'utf8');
  assert.equal(env.hostAlpha.inspectTaskCopyPeerAttachmentPolicy('device-beta').blockedReason, 'private-relay-active');
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', sample, { preSend: () => {}, signal: new AbortController().signal }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.code === 'MIGRATION_RELAY_BLOCKED' && err.retryable === false,
  );
  const syntheticRef = buildPeerAttachmentRef({ ticket: randomUUID(), size: 16, sha256: 'b'.repeat(64) });
  await assert.rejects(
    () => env.hostAlpha.discardTaskMigrationFile('device-beta', syntheticRef, { preSend: () => {} }),
    (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.code === 'MIGRATION_RELAY_BLOCKED' && err.retryable === false
      && !err.peerExpires,
  );

  await fs.writeFile(relayCfgPath, '{corrupt', 'utf8');
  assert.equal(env.hostAlpha.inspectTaskCopyPeerAttachmentPolicy('device-beta').blockedReason, 'private-relay-unreadable');
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', sample, { preSend: () => {}, signal: new AbortController().signal }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.code === 'MIGRATION_RELAY_BLOCKED',
  );
  assert.equal(env.relay.frames.length, framesBeforeBadRef);
  await fs.rm(relayCfgPath, { force: true });

  await fs.writeFile(
    path.join(env.profileAlpha, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, revokedControllers: [], disabledControlDeviceIds: [], agentNetEnabled: true, agentNetOnlyEncrypted: true }),
    'utf8',
  );
  await until(() => env.hostAlpha.inspectTaskCopyPeerAttachmentPolicy('device-beta').blockedReason === 'encrypted-only-required');
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', sample, { preSend: () => {}, signal: new AbortController().signal }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.code === 'MIGRATION_UNSUPPORTED',
  );

  await fs.writeFile(
    path.join(env.profileAlpha, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, revokedControllers: [], disabledControlDeviceIds: [], peerPathPreferences: { 'device-beta': 'direct' } }),
    'utf8',
  );
  await until(() => env.hostAlpha.inspectTaskCopyPeerAttachmentPolicy('device-beta').blockedReason === 'direct-path-preferred');
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', sample, { preSend: () => {}, signal: new AbortController().signal }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.code === 'MIGRATION_UNSUPPORTED',
  );

  await fs.writeFile(
    path.join(env.profileAlpha, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, revokedControllers: [], disabledControlDeviceIds: [] }),
    'utf8',
  );
  await until(() => env.hostAlpha.inspectTaskCopyPeerAttachmentPolicy('device-beta').allowed);

  const offerBlocked = await env.hostAlpha.invokeRemoteWorker('device-beta', FILE_PEER_CHANNEL, [{ action: 'offer', sdp: 'v=0', purpose: 'plugin-package' }]);
  assert.equal(offerBlocked.ok, false);
  const openBlocked = await env.hostAlpha.invokeRemoteWorker('device-beta', FILE_PEER_CHANNEL, [{ action: 'open', connection: randomUUID(), url: 'xdt-file://open?path=/etc/hosts' }]);
  assert.equal(openBlocked.ok, false);
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);
});

test('cancellation, revocation mid-upload, pure hold, and owner-drain abort cleanly with zero leftover partial files', async t => {
  let alphaHold: ProfileHold | null = null;
  let alphaHoldGen = 0;
  let betaHold: ProfileHold | null = null;
  let betaHoldGen = 0;
  const env = await setupPair(t, 'owner-peer-abort', {
    alphaExtra: { businessWriteHold: () => alphaHold, profileHoldGeneration: () => alphaHoldGen },
    betaExtra: { businessWriteHold: () => betaHold, profileHoldGeneration: () => betaHoldGen },
  });
  const bigBody = randomBytes(2 * 1024 * 1024 + 64 * 1024);

  const abortCtrl = new AbortController();
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', bigBody, {
      preSend: () => {},
      signal: abortCtrl.signal,
      onProgress: () => abortCtrl.abort(new Error('MIGRATION_CANCELLED: user aborted')),
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.uncertainRemote === false,
  );
  await until(async () => (await listInboxFiles(env.profileBeta, env.ownerId)).length === 0 ? true : false).catch(() => {});
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);

  let preSendCalls = 0;
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', bigBody, {
      preSend: () => {
        preSendCalls += 1;
        if (preSendCalls >= 6) throw new Error('MIGRATION_CHANGED: workspace mutated');
      },
      signal: new AbortController().signal,
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.uncertainRemote === false,
  );
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);

  const committedRef = await env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(8192), {
    preSend: () => {},
    signal: new AbortController().signal,
  });
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 2);

  betaHold = { code: 'PRECONDITION_FAILED', reason: 'HOST_PROFILE_RELEASE_FAILED', message: 'Desktop holds profile' };
  betaHoldGen += 1;
  await assert.rejects(
    () => env.hostAlpha.discardTaskMigrationFile('device-beta', committedRef, { preSend: () => {} }),
    (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.retryable === true,
  );
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 2);
  betaHold = null;
  betaHoldGen += 1;

  alphaHold = { code: 'PRECONDITION_FAILED', reason: 'HOST_OWNER_WRITE_DRAINING', message: 'The active account is changing' };
  alphaHoldGen += 1;
  await assert.rejects(
    () => env.hostAlpha.discardTaskMigrationFile('device-beta', committedRef, { preSend: () => {} }),
    (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.code === 'MIGRATION_OWNER_CHANGED' && err.retryable === false,
  );
  alphaHold = null;
  alphaHoldGen += 1;

  let writeCount = 0;
  const revokeReached = deferred<void>();
  const revokeDone = deferred<void>();
  env.relay.onInvoke = async (_src, dst, payload) => {
    if (dst === 'device-beta' && extractAttachmentOp(payload) === 'write') {
      writeCount += 1;
      if (writeCount === 2) {
        revokeReached.resolve();
        await revokeDone.promise;
      }
    }
    return 'forward' as const;
  };
  const uploadPromise = env.hostAlpha.uploadTaskMigrationFile('device-beta', bigBody, {
    preSend: () => {},
    signal: new AbortController().signal,
  }).then(
    ref => ({ ok: true as const, ref }),
    error => ({ ok: false as const, error }),
  );
  await revokeReached.promise;
  await env.getHostBeta().revoke('device-alpha');
  revokeDone.resolve();
  env.relay.onInvoke = undefined;
  const uploadOutcome = await uploadPromise;
  assert.equal(uploadOutcome.ok, false);
  assert.ok(uploadOutcome.error instanceof TaskCopyPeerUploadError);
  assert.equal(uploadOutcome.error.uncertainRemote, false);

  await assert.rejects(
    () => env.hostAlpha.discardTaskMigrationFile('device-beta', committedRef, { preSend: () => {} }),
    (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.code === 'MIGRATION_ACCESS_REVOKED' && err.retryable === false,
  );
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 2);
});

test('a sender hold that lands while stream-open is in flight closes the granted lease for both upload and discard so the peer stays free', async t => {
  let alphaHold: ProfileHold | null = null;
  let alphaHoldGen = 0;
  const env = await setupPair(t, 'owner-peer-hold-open', {
    alphaExtra: { businessWriteHold: () => alphaHold, profileHoldGeneration: () => alphaHoldGen },
  });
  const committedRef = await env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(4096), {
    preSend: () => {},
    signal: new AbortController().signal,
  });
  let opened = 0;
  let closed = 0;
  env.relay.onInvoke = async (_src, dst, payload) => {
    if (dst === 'device-beta' && extractAttachmentOp(payload) === 'close') closed += 1;
    return 'forward' as const;
  };
  env.relay.onInvokeResult = (src, _dst, reqPayload) => {
    if (src === 'device-beta' && extractAttachmentOp(reqPayload) === 'stream-open') {
      opened += 1;
      alphaHold = { code: 'PRECONDITION_FAILED', reason: 'HOST_PROFILE_RELEASE_FAILED', message: 'Desktop holds profile' };
      alphaHoldGen += 1;
    }
    return 'forward';
  };
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(4096), {
      preSend: () => {},
      signal: new AbortController().signal,
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.code === 'MIGRATION_HOST_NOT_READY' && err.uncertainRemote === false,
  );
  alphaHold = null;
  alphaHoldGen += 1;
  await assert.rejects(
    () => env.hostAlpha.discardTaskMigrationFile('device-beta', committedRef, { preSend: () => {} }),
    (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.code === 'MIGRATION_HOST_NOT_READY' && err.retryable === true,
  );
  alphaHold = null;
  alphaHoldGen += 1;
  env.relay.onInvoke = undefined;
  env.relay.onInvokeResult = undefined;
  assert.equal(opened, 2);
  assert.equal(closed, 2);
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 2);

  const ref = await env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(4096), {
    preSend: () => {},
    signal: new AbortController().signal,
  });
  for (const item of [committedRef, ref]) {
    const receipt = await env.hostAlpha.discardTaskMigrationFileVerified('device-beta', item, { preSend: () => {} });
    assert.equal(receipt.status, 'deleted');
  }
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);
});

test('a receiver authority loss after begin creates its inbox files still removes them when the lease closes', async t => {
  let drainOnManifest = false;
  let drained = 0;
  let inbox = '';
  const env = await setupPair(t, 'owner-peer-begin-drain', {
    betaExtra: {
      businessWriteHold: () => {
        if (!drainOnManifest || !inbox || !fsSync.existsSync(inbox)) return null;
        if (!fsSync.readdirSync(inbox).some(name => name.endsWith('.json'))) return null;
        drained += 1;
        return { code: 'PRECONDITION_FAILED', reason: 'HOST_OWNER_WRITE_DRAINING', message: 'The active account is changing' };
      },
    },
  });
  inbox = ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox');
  drainOnManifest = true;
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(4096), {
      preSend: () => {},
      signal: new AbortController().signal,
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.uncertainRemote === false,
  );
  await until(async () => (await listInboxFiles(env.profileBeta, env.ownerId)).length === 0).catch(() => {});
  assert.ok(drained > 0);
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);
  drainOnManifest = false;

  const refs: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    refs.push(await env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(4096), {
      preSend: () => {},
      signal: new AbortController().signal,
    }));
  }
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 6);
  for (const ref of refs) {
    assert.equal((await env.hostAlpha.discardTaskMigrationFileVerified('device-beta', ref, { preSend: () => {} })).status, 'deleted');
  }
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);
});

test('mid-upload disconnect leaves 0 remnants while lost finish reply surfaces uncertainRemote ref for verified recovery discard', async t => {
  const env = await setupPair(t, 'owner-peer-disconnect');
  const bigBody = randomBytes(2 * 1024 * 1024 + 4096);

  let writeSeen = 0;
  env.relay.onInvoke = (_src, dst, payload) => {
    if (dst === 'device-beta' && extractAttachmentOp(payload) === 'write') {
      writeSeen += 1;
      if (writeSeen === 2) {
        env.relay.dropClient('device-alpha');
        return 'drop';
      }
    }
    return 'forward';
  };
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', bigBody, {
      preSend: () => {},
      signal: new AbortController().signal,
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.uncertainRemote === false,
  );
  env.relay.onInvoke = undefined;
  await until(() => env.hostAlpha.state().status === 'online' && env.getHostBeta().state().status === 'online');
  const restarted = await env.restartBeta();
  assert.ok(restarted);
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);

  const smallBody = randomBytes(16 * 1024);
  env.relay.onInvokeResult = (src, _dst, reqPayload) => {
    if (src === 'device-beta' && extractAttachmentOp(reqPayload) === 'finish') {
      env.relay.dropClient('device-alpha');
      return 'drop';
    }
    return 'forward';
  };
  let caughtUncertain: unknown = null;
  try {
    await env.hostAlpha.uploadTaskMigrationFile('device-beta', smallBody, {
      preSend: () => {},
      signal: new AbortController().signal,
    });
  } catch (error) {
    caughtUncertain = error;
  }
  env.relay.onInvokeResult = undefined;
  assert.ok(caughtUncertain instanceof TaskCopyPeerUploadError, String(caughtUncertain));
  const uncertainErr = caughtUncertain;
  assert.equal(uncertainErr.uncertainRemote, true, `${uncertainErr.code}: ${uncertainErr.message}`);
  assert.ok(uncertainErr.ref);
  assert.ok(parsePeerAttachmentRef(uncertainErr.ref));
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 2);

  await until(() => env.hostAlpha.state().status === 'online' && env.getHostBeta().state().status === 'online');
  const receipt = await env.hostAlpha.discardTaskMigrationFileVerified('device-beta', uncertainErr.ref, {
    preSend: () => {},
  });
  assert.equal(receipt.confirmed, true);
  assert.equal(receipt.status, 'deleted');
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);
});

test('lost discard reply fails retryably, duplicate retry across restart confirms absent, orphan data fails unconfirmed, and legacy caps fail closed', async t => {
  const env = await setupPair(t, 'owner-peer-discard');
  const refA = await env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(8192), {
    preSend: () => {},
    signal: new AbortController().signal,
  });
  const refB = await env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(8192), {
    preSend: () => {},
    signal: new AbortController().signal,
  });
  const parsedA = parsePeerAttachmentRef(refA)!;
  const parsedB = parsePeerAttachmentRef(refB)!;
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 4);

  env.relay.onInvokeResult = (src, _dst, reqPayload) => {
    if (src === 'device-beta' && extractAttachmentOp(reqPayload) === 'discard') {
      env.relay.dropClient('device-alpha');
      return 'drop';
    }
    return 'forward';
  };
  let lostErr: TaskCopyPeerDiscardError | null = null;
  try {
    await env.hostAlpha.discardTaskMigrationFile('device-beta', refA, { preSend: () => {} });
    assert.fail('expected lost discard reply to reject');
  } catch (error) {
    assert.ok(error instanceof TaskCopyPeerDiscardError);
    lostErr = error;
  }
  env.relay.onInvokeResult = undefined;
  assert.equal(lostErr.retryable, true);
  assert.equal(lostErr.outcome, 'unknown');
  assert.equal(lostErr.ref, refA);
  assert.equal(lostErr.ticket, parsedA.ticket);

  await env.restartBeta();
  await until(() => env.hostAlpha.state().status === 'online' && env.getHostBeta().state().status === 'online');
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 2);

  const retryReceipt = await env.hostAlpha.discardTaskMigrationFileVerified('device-beta', refA, { preSend: () => {} });
  assert.equal(retryReceipt.confirmed, true);
  assert.equal(retryReceipt.status, 'absent');

  const inboxRoot = ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox');
  const manifestBPath = path.join(inboxRoot, `${parsedB.ticket}.json`);
  const savedManifestB = await fs.readFile(manifestBPath, 'utf8');
  await fs.unlink(manifestBPath);
  await assert.rejects(
    () => env.hostAlpha.discardTaskMigrationFile('device-beta', refB, { preSend: () => {} }),
    (err: unknown) => err instanceof TaskCopyPeerDiscardError
      && err.code === 'MIGRATION_CLEANUP_UNCONFIRMED'
      && err.ticket === parsedB.ticket,
  );
  assert.ok((await listInboxFiles(env.profileBeta, env.ownerId)).includes(parsedB.ticket));

  await fs.writeFile(manifestBPath, savedManifestB, 'utf8');
  if (process.platform !== 'win32') {
    await fs.chmod(inboxRoot, 0o500);
    try {
      await assert.rejects(
        () => env.hostAlpha.discardTaskMigrationFile('device-beta', refB, { preSend: () => {} }),
        (err: unknown) => err instanceof TaskCopyPeerDiscardError
          && err.code === 'MIGRATION_CLEANUP_UNCONFIRMED'
          && err.retryable === true
          && err.ticket === parsedB.ticket,
      );
    } finally {
      await fs.chmod(inboxRoot, 0o700);
    }
  }
  const cleanB = await env.hostAlpha.discardTaskMigrationFileVerified('device-beta', refB, { preSend: () => {} });
  assert.equal(cleanB.confirmed, true);
  assert.equal(cleanB.status, 'deleted');
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);

  env.relay.onInvokeResult = (src, dst, reqPayload, replyEnv) => {
    if (src === 'device-beta' && extractAttachmentOp(reqPayload) === 'caps') {
      const target = env.relay.sockets.get(dst);
      target?.send(JSON.stringify({
        ...replyEnv,
        src,
        payload: { ok: true, result: { version: 1, streaming: true, attachments: true, streamTransport: true } },
      }));
      return 'drop';
    }
    return 'forward';
  };
  await assert.rejects(
    () => env.hostAlpha.discardTaskMigrationFile('device-beta', refB, { preSend: () => {} }),
    (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.code === 'MIGRATION_UNSUPPORTED' && err.retryable === false
      && err.peerExpires,
  );
  env.relay.onInvokeResult = undefined;
});

test('discard rejects foreign peer, forged integrity, and mismatched handoffId while preserving the original file', async t => {
  const env = await setupPair(t, 'owner-peer-isolation');
  const profileGamma = path.join(env.root, 'gamma');
  const hostGamma = await createPeerHost(t, env.relay.url, 'device-gamma', profileGamma);
  const handoff1 = randomUUID();
  const handoff2 = randomUUID();

  const ref = await env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(12_345), {
    preSend: () => {},
    signal: new AbortController().signal,
    handoffId: handoff1,
  });
  const parsed = parsePeerAttachmentRef(ref)!;
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 2);

  await assert.rejects(
    () => hostGamma.discardTaskMigrationFile('device-beta', ref, { preSend: () => {}, handoffId: handoff1 }),
    (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.code === 'FILE_PEER_DENIED' && err.retryable === false,
  );
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 2);

  const forgedHashRef = buildPeerAttachmentRef({ ticket: parsed.ticket, size: parsed.size, sha256: 'f'.repeat(64) });
  await assert.rejects(
    () => env.hostAlpha.discardTaskMigrationFile('device-beta', forgedHashRef, { preSend: () => {}, handoffId: handoff1 }),
    (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.code === 'FILE_PEER_DENIED' && err.retryable === false,
  );

  await assert.rejects(
    () => env.hostAlpha.discardTaskMigrationFile('device-beta', ref, { preSend: () => {}, handoffId: handoff2 }),
    (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.code === 'FILE_PEER_DENIED' && err.retryable === false,
  );
  assert.equal((await listInboxFiles(env.profileBeta, env.ownerId)).length, 2);

  const okReceipt = await env.hostAlpha.discardTaskMigrationFileVerified('device-beta', ref, {
    preSend: () => {},
    handoffId: handoff1,
  });
  assert.equal(okReceipt.confirmed, true);
  assert.equal(okReceipt.status, 'deleted');
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);
});

test('beforeFinish persists before finish, blocks finish on throw or post-callback authority loss, and preserves ref on post-finish delivery loss', async t => {
  const env = await setupPair(t, 'owner-peer-before-finish');
  const payload = randomBytes(1024 * 1024 + 512 * 1024);
  const handoffOk = randomUUID();

  const timeline: string[] = [];
  env.relay.onInvoke = (_src, dst, reqPayload) => {
    if (dst === 'device-beta') {
      const op = extractAttachmentOp(reqPayload);
      if (op === 'begin' || op === 'write' || op === 'finish') timeline.push(`wire:${op}`);
    }
    return 'forward';
  };
  let recordedBeforeFinish = '';
  const refOk = await env.hostAlpha.uploadTaskMigrationFile('device-beta', payload, {
    preSend: () => {},
    signal: new AbortController().signal,
    handoffId: handoffOk,
    beforeFinish: ref => {
      recordedBeforeFinish = ref;
      timeline.push('callback:beforeFinish');
    },
  });
  env.relay.onInvoke = undefined;
  assert.equal(recordedBeforeFinish, refOk);
  assert.deepEqual(timeline, ['wire:begin', 'wire:write', 'wire:write', 'callback:beforeFinish', 'wire:finish']);
  const parsedOk = parsePeerAttachmentRef(refOk)!;
  const manifestPath = path.join(ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox'), `${parsedOk.ticket}.json`);
  const manifestOk = JSON.parse(await fs.readFile(manifestPath, 'utf8')) as { complete?: boolean; handoffId?: string };
  assert.equal(manifestOk.complete, true);
  assert.equal(manifestOk.handoffId, handoffOk);
  await env.hostAlpha.discardTaskMigrationFile('device-beta', refOk, { preSend: () => {}, handoffId: handoffOk });
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);

  let finishSentOnThrow = 0;
  env.relay.onInvoke = (_src, dst, reqPayload) => {
    if (dst === 'device-beta' && extractAttachmentOp(reqPayload) === 'finish') finishSentOnThrow += 1;
    return 'forward';
  };
  let callbackSeenRef = '';
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', payload, {
      preSend: () => {},
      signal: new AbortController().signal,
      handoffId: randomUUID(),
      beforeFinish: ref => {
        callbackSeenRef = ref;
        throw new Error('MIGRATION_JOURNAL_WRITE_FAILED');
      },
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.uncertainRemote === false && err.ref === undefined,
  );
  env.relay.onInvoke = undefined;
  assert.ok(parsePeerAttachmentRef(callbackSeenRef));
  assert.equal(finishSentOnThrow, 0);
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);

  let finishSentOnLostAuth = 0;
  env.relay.onInvoke = (_src, dst, reqPayload) => {
    if (dst === 'device-beta' && extractAttachmentOp(reqPayload) === 'finish') finishSentOnLostAuth += 1;
    return 'forward';
  };
  let allowPreSend = true;
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', payload, {
      preSend: () => {
        if (!allowPreSend) throw new Error('MIGRATION_ACCESS_REVOKED: lost during beforeFinish');
      },
      signal: new AbortController().signal,
      handoffId: randomUUID(),
      beforeFinish: () => {
        allowPreSend = false;
      },
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError
      && err.code === 'MIGRATION_ACCESS_REVOKED'
      && err.uncertainRemote === false
      && err.ref === undefined,
  );
  env.relay.onInvoke = undefined;
  assert.equal(finishSentOnLostAuth, 0);
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);

  const handoffPostCommit = randomUUID();
  const postCommitAbort = new AbortController();
  let preFinishRef = '';
  env.relay.onInvokeResult = (src, _dst, reqPayload) => {
    if (src === 'device-beta' && extractAttachmentOp(reqPayload) === 'finish') {
      postCommitAbort.abort(new Error('MIGRATION_CANCELLED: delivery lost after finish'));
    }
    return 'forward';
  };
  let caughtPostCommit: unknown = null;
  try {
    await env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(8192), {
      preSend: () => {},
      signal: postCommitAbort.signal,
      handoffId: handoffPostCommit,
      beforeFinish: ref => { preFinishRef = ref; },
    });
  } catch (error) {
    caughtPostCommit = error;
  }
  env.relay.onInvokeResult = undefined;
  assert.ok(caughtPostCommit instanceof TaskCopyPeerUploadError, String(caughtPostCommit));
  assert.equal(caughtPostCommit.uncertainRemote, true);
  assert.equal(caughtPostCommit.ref, preFinishRef);
  const parsedPost = parsePeerAttachmentRef(preFinishRef)!;
  const postManifest = JSON.parse(
    await fs.readFile(path.join(ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox'), `${parsedPost.ticket}.json`), 'utf8'),
  ) as { complete?: boolean; handoffId?: string };
  assert.equal(postManifest.complete, true);
  assert.equal(postManifest.handoffId, handoffPostCommit);

  const postReceipt = await env.hostAlpha.discardTaskMigrationFileVerified('device-beta', preFinishRef, {
    preSend: () => {},
    handoffId: handoffPostCommit,
  });
  assert.equal(postReceipt.confirmed, true);
  assert.equal(postReceipt.status, 'deleted');
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);
});

test('reclaims stale and completed unclosed leases after repeated lost-finish WS drops so recovery discard never hits FILE_PEER_BUSY', async t => {
  const env = await setupPair(t, 'owner-peer-reclaim-leases');
  const refs: Array<{ ref: string; handoffId: string }> = [];

  for (let round = 0; round < 3; round += 1) {
    await until(() => env.hostAlpha.state().status === 'online');
    const handoffId = randomUUID();
    let droppedOnce = false;
    let persistedRef = '';
    env.relay.onInvokeResult = (src, _dst, reqPayload) => {
      if (!droppedOnce && src === 'device-beta' && extractAttachmentOp(reqPayload) === 'finish') {
        droppedOnce = true;
        env.relay.dropClient('device-alpha');
        return 'drop';
      }
      return 'forward';
    };
    let caught: unknown = null;
    try {
      await env.hostAlpha.uploadTaskMigrationFile('device-beta', randomBytes(4096), {
        preSend: () => {},
        signal: new AbortController().signal,
        handoffId,
        beforeFinish: ref => { persistedRef = ref; },
      });
    } catch (error) {
      caught = error;
    }
    env.relay.onInvokeResult = undefined;
    assert.ok(caught instanceof TaskCopyPeerUploadError, String(caught));
    assert.equal(caught.uncertainRemote, true);
    assert.equal(caught.ref, persistedRef);
    refs.push({ ref: persistedRef, handoffId });
  }

  await until(() => env.hostAlpha.state().status === 'online');
  for (const item of refs) {
    const receipt = await env.hostAlpha.discardTaskMigrationFileVerified('device-beta', item.ref, {
      preSend: () => {},
      handoffId: item.handoffId,
    });
    assert.equal(receipt.confirmed, true);
    assert.equal(receipt.status, 'deleted');
  }
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);
});

function createDesktopSender(
  root: string,
  via: { invokeRemoteWorker(peer: string, channel: string, args: unknown[]): Promise<unknown> },
  options: { agentNetSession?: boolean; captureGuard?: (peer: string) => TransferGuard } = {},
) {
  const unused = async (): Promise<never> => { throw new Error('receive path is not part of this sender'); };
  const core = createFilePeerCore({
    tempRoot: () => path.join(root, 'desktop-sender-tmp'),
    readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: [] }),
    resolveAuthorizedMedia: unused,
    handlePeerAttachment: unused,
    ...(options.captureGuard ? { captureGuard: options.captureGuard } : {}),
  });
  const liveSession = { closedReason: null } as unknown as ReturnType<AgentNetSessionLinksOptions['session']>;
  const sessionLinks = new AgentNetSessionLinks({
    session: () => (options.agentNetSession ? liveSession : null),
    connectionEpoch: () => 0,
    selfDeviceId: () => 'device-alpha',
    log: { debug() {}, info() {}, warn() {}, error() {} },
  });
  const idleDeviceLink = {
    isLinkReady: () => false,
    needsLinkRecovery: () => false,
    getReliableSendQueueDepth: () => 0,
  } as unknown as DeviceLinkClient;
  const sessionStream = filePeerSessionStream(idleDeviceLink, sessionLinks);
  core.setFilePeerStreamTransport(sessionStream);
  const sent: Array<Record<string, unknown>> = [];
  const invoke = async (peer: string, channel: string, args: unknown[]) => {
    if (channel === FILE_PEER_CHANNEL) sent.push({ ...(args[0] as Record<string, unknown>) });
    return await via.invokeRemoteWorker(peer, channel, args) as { ok: boolean; result?: unknown };
  };
  return { core, invoke, sent, sessionStream };
}

test('Desktop task-copy sender lands attachments on a Host without a plugin package channel while untagged and old-style uploads leave nothing', async t => {
  const env = await setupPair(t, 'owner-desktop-sender');
  const desktop = createDesktopSender(env.root, env.hostAlpha);
  assert.equal(desktop.sessionStream('device-beta'), false);
  const body = randomBytes(1024 * 1024 + 4097);

  const caps = await desktop.invoke('device-beta', FILE_PEER_CHANNEL, [{ action: 'caps' }]);
  assert.equal(caps.ok, false);
  const open = await desktop.invoke('device-beta', FILE_PEER_CHANNEL, [{ action: 'stream-open' }]);
  assert.equal(open.ok, false);
  const legacy = await desktop.core.tryUploadPeerAttachment('device-beta', body, 'application/octet-stream', desktop.invoke);
  assert.equal(legacy, null);
  assert.equal(await desktop.core.tryPeerFile('device-beta', 'xdt-file://local/?path=/tmp/a', desktop.invoke), null);
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);

  const limit = await desktop.core.taskCopyPeerPartLimit('device-beta', desktop.invoke);
  assert.equal(limit, 72 * 1024 * 1024);
  desktop.sent.length = 0;
  const oversized = await desktop.core.tryUploadPeerAttachment(
    'device-beta', Buffer.alloc(limit! + 1), 'application/octet-stream', desktop.invoke, undefined, undefined, 'task-copy');
  assert.equal(oversized, null);
  assert.deepEqual(desktop.sent.map(r => r.action), ['caps']);

  desktop.sent.length = 0;
  const atFinish = deferred();
  const releaseFinish = deferred();
  env.relay.onInvoke = async (_src, _dst, payload): Promise<'forward' | 'drop'> => {
    if (extractAttachmentOp(payload) !== 'finish') return 'forward';
    atFinish.resolve();
    await releaseFinish.promise;
    return 'forward';
  };
  const uploading = desktop.core.tryUploadPeerAttachment(
    'device-beta', body, 'application/octet-stream', desktop.invoke, undefined, undefined, 'task-copy');
  await atFinish.promise;
  assert.equal(await desktop.core.taskCopyPeerPartLimit('device-beta', desktop.invoke), limit);
  releaseFinish.resolve();
  const ref = await uploading;
  env.relay.onInvoke = undefined;
  assert.equal(typeof ref, 'string');
  const parsed = parsePeerAttachmentRef(ref!);
  assert.ok(parsed);
  assert.equal(parsed.size, body.length);
  assert.equal(parsed.sha256, sha256Hex(body));
  const negotiated = desktop.sent.filter(r => r.action === 'caps' || r.action === 'stream-open' || r.action === 'offer');
  assert.deepEqual(negotiated.filter(r => r.action !== 'caps'), [{ action: 'stream-open', purpose: 'task-copy' }]);
  assert.ok(negotiated.every(r => r.purpose === 'task-copy'));
  const landed = await fs.readFile(path.join(ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox'), parsed.ticket));
  assert.equal(sha256Hex(landed), sha256Hex(body));
  await until(() => desktop.sent.some(r => r.action === 'close'));
  const leases: string[] = [];
  for (let i = 0; i < 2; i += 1) {
    const opened = await desktop.invoke('device-beta', FILE_PEER_CHANNEL, [{ action: 'stream-open', purpose: 'task-copy' }]);
    assert.equal(opened.ok, true, JSON.stringify(opened));
    leases.push((opened.result as { connection: string }).connection);
  }
  for (const connection of leases) {
    assert.equal((await desktop.invoke('device-beta', FILE_PEER_CHANNEL, [{ action: 'close', connection }])).ok, true);
  }
});

test('Desktop task-copy sender streams whenever the Host negotiates stream-rpc, with or without an Agent-Net session, and falls back only when neither exists', async t => {
  const env = await setupPair(t, 'owner-desktop-stream-route');
  const body = randomBytes(256 * 1024 + 17);
  const landed: string[] = [];
  for (const agentNetSession of [false, true]) {
    const desktop = createDesktopSender(env.root, env.hostAlpha, { agentNetSession });
    assert.equal(desktop.sessionStream('device-beta'), agentNetSession);
    const ref = await desktop.core.tryUploadPeerAttachment(
      'device-beta', body, 'application/octet-stream', desktop.invoke, undefined, undefined, 'task-copy');
    assert.equal(typeof ref, 'string', `agentNetSession=${agentNetSession}`);
    const parsed = parsePeerAttachmentRef(ref!);
    assert.ok(parsed);
    assert.deepEqual(desktop.sent.filter(r => r.action === 'stream-open' || r.action === 'offer'),
      [{ action: 'stream-open', purpose: 'task-copy' }]);
    const stored = await fs.readFile(path.join(ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox'), parsed.ticket));
    assert.equal(sha256Hex(stored), sha256Hex(body));
    landed.push(parsed.ticket);
    await until(() => desktop.sent.some(r => r.action === 'close'));
  }

  const withoutStreamRpc = createDesktopSender(env.root, {
    invokeRemoteWorker: async (peer, channel, args) => {
      const reply = await env.hostAlpha.invokeRemoteWorker(peer, channel, args) as { ok: boolean; result?: Record<string, unknown> };
      if ((args[0] as { action?: unknown }).action !== 'caps' || !reply.result) return reply;
      const { streaming: _streaming, streamTransport: _streamTransport, ...result } = reply.result;
      return { ...reply, result };
    },
  });
  assert.equal(withoutStreamRpc.sessionStream('device-beta'), false);
  const fallback = await withoutStreamRpc.core.tryUploadPeerAttachment(
    'device-beta', body, 'application/octet-stream', withoutStreamRpc.invoke, undefined, undefined, 'task-copy');
  assert.equal(fallback, null);
  assert.deepEqual(withoutStreamRpc.sent.filter(r => r.action !== 'caps'), []);
  const inbox = await listInboxFiles(env.profileBeta, env.ownerId);
  assert.deepEqual(inbox.filter(name => !name.endsWith('.json')).sort(), [...landed].sort());
});

test('a task-copy upload cancelled right after its stream opens closes the Host lease and leaves the peer free for the next upload', async t => {
  const env = await setupPair(t, 'owner-desktop-cancel-after-open');
  let transfer = new AbortController();
  let cancelAfterOpen = true;
  const desktop = createDesktopSender(env.root, env.hostAlpha, {
    agentNetSession: true,
    captureGuard: () => ({ signal: transfer.signal, assertCurrent() {}, assertDeliveryCurrent() {} }),
  });
  const cancellingInvoke: typeof desktop.invoke = async (peer, channel, args) => {
    const reply = await desktop.invoke(peer, channel, args);
    if (cancelAfterOpen && (args[0] as { action?: unknown }).action === 'stream-open') transfer.abort();
    return reply;
  };
  const body = randomBytes(64 * 1024 + 5);
  await assert.rejects(desktop.core.tryUploadPeerAttachment(
    'device-beta', body, 'application/octet-stream', cancellingInvoke, undefined, undefined, 'task-copy'));
  assert.ok(desktop.sent.some(r => r.action === 'stream-open'));
  await until(() => desktop.sent.some(r => r.action === 'close'));
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);

  const leases: string[] = [];
  await until(async () => {
    const opened = await desktop.invoke('device-beta', FILE_PEER_CHANNEL, [{ action: 'stream-open', purpose: 'task-copy' }]);
    if (opened.ok) leases.push((opened.result as { connection: string }).connection);
    return leases.length === 2;
  });
  for (const connection of leases) {
    assert.equal((await desktop.invoke('device-beta', FILE_PEER_CHANNEL, [{ action: 'close', connection }])).ok, true);
  }

  cancelAfterOpen = false;
  transfer = new AbortController();
  desktop.sent.length = 0;
  const ref = await desktop.core.tryUploadPeerAttachment(
    'device-beta', body, 'application/octet-stream', desktop.invoke, undefined, undefined, 'task-copy');
  assert.equal(typeof ref, 'string');
  assert.deepEqual(desktop.sent.filter(r => r.action === 'caps' || r.action === 'stream-open').map(r => r.action),
    ['caps', 'caps', 'stream-open']);
  const parsed = parsePeerAttachmentRef(ref!);
  assert.ok(parsed);
  const stored = await fs.readFile(path.join(ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox'), parsed.ticket));
  assert.equal(sha256Hex(stored), sha256Hex(body));
});

test('the task-copy part-limit probe returns as soon as the copy is cancelled instead of waiting for a stalled Host', async t => {
  const env = await setupPair(t, 'owner-desktop-probe-cancel');
  const desktop = createDesktopSender(env.root, env.hostAlpha);
  const stalled = deferred();
  const release = deferred();
  const stallingInvoke: typeof desktop.invoke = async (peer, channel, args) => {
    stalled.resolve();
    await release.promise;
    return desktop.invoke(peer, channel, args);
  };
  const cancel = new AbortController();
  let settled = false;
  const probing = desktop.core.taskCopyPeerPartLimit('device-beta', stallingInvoke, cancel.signal);
  void probing.finally(() => { settled = true; });
  await stalled.promise;
  cancel.abort();
  await until(() => settled);
  release.resolve();
  assert.equal(await probing, null);
  assert.equal(await desktop.core.taskCopyPeerPartLimit('device-beta', desktop.invoke), 72 * 1024 * 1024);
});

test('finishing an upload syncs through a writable handle so a Windows Host, which refuses fdatasync on read-only handles, still lands it', async t => {
  const env = await setupPair(t, 'owner-windows-datasync');
  const open = fs.open.bind(fs);
  t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await open(...args);
    const flags = args[1] ?? 'r';
    const writable = typeof flags === 'number'
      ? (flags & (constants.O_WRONLY | constants.O_RDWR)) !== 0
      : /[wa+]/.test(flags);
    if (!writable) {
      handle.datasync = async () => {
        throw Object.assign(new Error('EPERM: operation not permitted, fdatasync'), { code: 'EPERM', syscall: 'fdatasync' });
      };
    }
    return handle;
  });
  const payload = randomBytes(42 * 1024 + 13);
  const ref = await env.hostAlpha.uploadTaskMigrationFile('device-beta', payload, {
    preSend: () => {},
    signal: new AbortController().signal,
  });
  const parsed = parsePeerAttachmentRef(ref);
  assert.ok(parsed);
  const stored = await fs.readFile(path.join(ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox'), parsed.ticket));
  assert.equal(sha256Hex(stored), sha256Hex(payload));
});

const privateRelayWorkerFile = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/agent-net/dist/node-worker.mjs',
);
const privateRelayCoreFile = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../../packages/agent-net-core/dist/core.wasm',
);
let privateRelayCoreModule: Promise<WebAssembly.Module> | null = null;
function loadPrivateRelayCore(): Promise<WebAssembly.Module> {
  privateRelayCoreModule ??= fs.readFile(privateRelayCoreFile).then(bytes => WebAssembly.compile(bytes));
  return privateRelayCoreModule;
}

function privateRelayRuntime(secrets: Map<string, string>, options: { officialBase?: string; reads?: { count: number } } = {}) {
  return {
    officialAgentNetBase: () => options.officialBase ?? 'https://official-agent-net.invalid',
    readRelaySecrets: async (_ownerId: string, relayId: string) => {
      if (options.reads) options.reads.count += 1;
      return secrets.get(relayId) ?? null;
    },
    workerFile: () => privateRelayWorkerFile,
    coreModule: () => loadPrivateRelayCore(),
    fetch: (input: string | URL | Request, init?: RequestInit) => fetch(input, init),
    createWebSocket: async (url: string, options: { headers?: Record<string, string>; maxPayload?: number }) =>
      new WebSocket(url, {
        ...(options.headers ? { headers: options.headers } : {}),
        ...(options.maxPayload ? { maxPayload: options.maxPayload } : {}),
      }),
  };
}

function relayConfig(active: Record<string, unknown>): string {
  return JSON.stringify({
    version: 2,
    active,
    host: { enabled: false, port: 0, listenAll: false, externalUrl: null, relayId: null },
    deployments: [],
  });
}

async function writePrivateRelayState(
  profileDir: string, ownerId: string, active: Record<string, unknown>, secrets: Map<string, string>, plaintext: string,
): Promise<void> {
  const configPath = ownerScopedPath(profileDir, ownerId, 'device-link-relay', 'config.json');
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, relayConfig(active), 'utf8');
  secrets.set(String(active.relayId), plaintext);
}

function privateRelaySecretJson(identity: ReturnType<typeof generateIdentity>, certificate: unknown, rootPublicKey: string): string {
  return JSON.stringify({
    credential: '',
    seed: randomBytes(32).toString('base64url'),
    agentNet: {
      version: 2,
      signingPrivateKey: identity.signingPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      transportPrivateKey: identity.transportPrivateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      certificate,
      rootPublicKey,
    },
  });
}

interface PrivateRelayNetwork {
  relayId: string;
  networkId: string;
  root: KeyObject;
  rootPublicKey: string;
  relayUrl: string;
  ownerId: string;
  ownerClient: AgentNetClient;
  ownerIdentity: ReturnType<typeof generateIdentity>;
  ownerCertificate: ReturnType<typeof issueCertificate>;
  memberDeviceId: string;
  memberIdentity: ReturnType<typeof generateIdentity>;
  memberCertificate: ReturnType<typeof issueCertificate>;
  close(): Promise<void>;
}

async function startPrivateRelayNetwork(t: test.TestContext, ownerId: string, memberDeviceId: string): Promise<PrivateRelayNetwork> {
  for (const asset of [privateRelayCoreFile, privateRelayWorkerFile]) {
    if (!fsSync.existsSync(asset)) {
      execFileSync(process.execPath, ['build.mjs'], { cwd: path.resolve(path.dirname(asset), '..') });
    }
  }
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-private-task-relay-'));
  const root = generateKeyPairSync('ed25519').privateKey;
  const rootPublicKey = publicBytes(root);
  const networkId = `private:${randomUUID()}`;
  const relayId = networkId.slice('private:'.length);
  const ownerIdentity = generateIdentity('device-alpha');
  const ownerCertificate = issueCertificate(root, { networkId, subject: ownerId, identity: ownerIdentity, role: 'owner' });
  const bootstrap = { networkId, name: 'Private attachment relay', rootPublicKey, ownerCertificate };
  const relay = await startAgentNetRelay({ dataDir, bootstrap, port: 0, udpPort: 0 });
  let closed = false;
  const closeRelay = async () => {
    if (closed) return;
    closed = true;
    await relay.close();
  };
  t.after(async () => {
    await closeRelay();
    await fs.rm(dataDir, { recursive: true, force: true });
  });
  const ownerClient = new AgentNetClient(relay.url, ownerIdentity, ownerCertificate, rootPublicKey);
  const network: PrivateRelayNetwork = {
    relayId, networkId, root, rootPublicKey, relayUrl: relay.url, ownerId, ownerClient,
    ownerIdentity, ownerCertificate, memberDeviceId, memberIdentity: ownerIdentity, memberCertificate: ownerCertificate,
    close: closeRelay,
  };
  const member = await joinPrivateRelayMember(network, memberDeviceId);
  network.memberIdentity = member.identity;
  network.memberCertificate = member.certificate;
  return network;
}

async function joinPrivateRelayMember(network: PrivateRelayNetwork, deviceId: string) {
  const { joinCode } = await network.ownerClient.request<{ joinCode: string }>('POST', '/join-codes');
  const identity = generateIdentity(deviceId);
  const joinSecret = randomBytes(32).toString('base64url');
  const request = createJoinRequest(identity, network.networkId, joinCode, deviceId, joinSecret);
  const submitted = await submitJoin(network.relayUrl, request);
  const certificate = approveJoin(network.root, request, joinSecret, network.ownerId);
  await network.ownerClient.request('POST', '/join-requests/' + request.requestId + '/approve', { certificate });
  const polled = await pollJoin(network.relayUrl, network.rootPublicKey, network.networkId, request.requestId, submitted.pollToken);
  assert.equal(polled.status, 'approved');
  return { deviceId, identity, certificate };
}


function countOfficialAttachmentFrames(frames: Array<{ env: Envelope }>): number {
  let count = 0;
  for (const frame of frames) {
    const payload = unwrapPayload(frame.env.payload);
    if (payload?.channel === FILE_PEER_CHANNEL && extractAttachmentOp(payload) !== null) count += 1;
  }
  return count;
}

async function openPrivateRelayProbe(t: test.TestContext, network: PrivateRelayNetwork, deviceId: string) {
  const member = await joinPrivateRelayMember(network, deviceId);
  const agentNetClient = new AgentNetClient(network.relayUrl, member.identity, member.certificate, network.rootPublicKey,
    undefined, {
      fetch: (input, init) => fetch(input, init),
      createWebSocket: async (url, options) => new WebSocket(url, options),
    });
  const module = await loadPrivateRelayCore();
  const silentLog = { debug() {}, info() {}, warn() {}, error() {} };
  const opened = await AgentNetWorkerSocket.open({
    workerFile: privateRelayWorkerFile,
    client: agentNetClient,
    module,
    userId: network.ownerId,
    udp: false,
    lanDiscovery: false,
    log: silentLog,
  });
  t.after(() => { try { opened.terminate(); } catch { } });
  const linkClient = new DeviceLinkClient({
    getWsUrl: () => network.relayUrl,
    getToken: async () => 'private-relay-probe',
    getHello: () => ({
      deviceName: deviceId,
      platform: 'test',
      appVersion: 'test',
      remoteControlEnabled: false,
      remoteDesktopEnabled: false,
      busy: false,
    }),
    createWebSocket: async () => opened as unknown as WsLike,
    logger: silentLog,
    reliablePeerTransport: () => false,
    peerResetReadRetry: false,
    transferCodec: desktopTransferCodec,
  });
  t.after(() => { try { linkClient.stop(); } catch { } });
  const links = new AgentNetSessionLinks({
    session: peer => opened.session(peer),
    connectionEpoch: () => 1,
    connect: peer => opened.connectSession(peer),
    agentNetPeer: peer => (opened.supports(peer) ? 'online' : opened.knowsPeer(peer) ? 'offline' : null),
    selfDeviceId: () => linkClient.getSelfDeviceId(),
    path: peer => opened.pathTo(peer) ?? null,
    rttMs: peer => opened.peerSnapshot(peer)?.rttMs ?? null,
    transferCodec: desktopTransferCodec,
    log: silentLog,
  });
  opened.useSessions({ laneFor: agentNetSessionLane, handlers: peer => links.handlers(peer) });
  const routed = routeSessionPeers(linkClient, links);
  const online = new Set<string>();
  linkClient.onPresenceChanged(snapshot => {
    if (snapshot.online) online.add(snapshot.deviceId);
    else online.delete(snapshot.deviceId);
  });
  linkClient.start();
  await linkClient.waitUntilOnline(8_000);
  return { socket: opened, links: routed, online };
}

async function preparePrivateRelayPair(
  t: test.TestContext,
  ownerId: string,
  extras: { alphaExtra?: Partial<HostDeviceLinkPorts>; betaExtra?: Partial<HostDeviceLinkPorts> } = {},
) {
  const alphaSecrets = new Map<string, string>();
  const betaSecrets = new Map<string, string>();
  const env = await setupPair(t, ownerId, {
    alphaExtra: { ...extras.alphaExtra, taskCopyPrivateRelay: privateRelayRuntime(alphaSecrets) },
    betaExtra: { ...extras.betaExtra, taskCopyPrivateRelay: privateRelayRuntime(betaSecrets) },
  });
  const network = await startPrivateRelayNetwork(t, env.ownerId, 'device-beta');
  const alphaActive = {
    relayId: network.relayId, name: 'Private attachment relay', baseUrl: network.relayUrl,
    role: 'owner', origin: 'server', deviceId: 'device-alpha', ownerPublicKey: network.rootPublicKey,
  };
  const betaActive = {
    relayId: network.relayId, name: 'Private attachment relay', baseUrl: network.relayUrl,
    role: 'member', origin: 'join', deviceId: 'device-beta', ownerPublicKey: network.rootPublicKey,
  };
  await writePrivateRelayState(env.profileAlpha, env.ownerId, alphaActive, alphaSecrets,
    privateRelaySecretJson(network.ownerIdentity, network.ownerCertificate, network.rootPublicKey));
  await writePrivateRelayState(env.profileBeta, env.ownerId, betaActive, betaSecrets,
    privateRelaySecretJson(network.memberIdentity, network.memberCertificate, network.rootPublicKey));
  await until(() => env.hostAlpha.inspectTaskCopyPeerAttachmentPolicy('device-beta').allowed
    && env.getHostBeta().inspectTaskCopyPeerAttachmentPolicy('device-alpha').allowed, 20_000);
  return { env, network, alphaSecrets, betaSecrets, alphaActive, betaActive };
}

test('two Hosts upload, verify, and discard task attachments through a real self-hosted Agent-Net relay with zero official attachment frames', async t => {
  const alphaSecrets = new Map<string, string>();
  const betaSecrets = new Map<string, string>();
  const env = await setupPair(t, 'owner-private-relay-roundtrip', {
    alphaExtra: { taskCopyPrivateRelay: privateRelayRuntime(alphaSecrets) },
    betaExtra: { taskCopyPrivateRelay: privateRelayRuntime(betaSecrets) },
  });
  const network = await startPrivateRelayNetwork(t, env.ownerId, 'device-beta');
  const hostAlpha = env.hostAlpha;
  const hostBeta = env.getHostBeta();
  await writePrivateRelayState(env.profileAlpha, env.ownerId, {
    relayId: network.relayId, name: 'Private attachment relay', baseUrl: network.relayUrl,
    role: 'owner', origin: 'server', deviceId: 'device-alpha', ownerPublicKey: network.rootPublicKey,
  }, alphaSecrets, privateRelaySecretJson(network.ownerIdentity, network.ownerCertificate, network.rootPublicKey));
  await writePrivateRelayState(env.profileBeta, env.ownerId, {
    relayId: network.relayId, name: 'Private attachment relay', baseUrl: network.relayUrl,
    role: 'member', origin: 'join', deviceId: 'device-beta', ownerPublicKey: network.rootPublicKey,
  }, betaSecrets, privateRelaySecretJson(network.memberIdentity, network.memberCertificate, network.rootPublicKey));
  await until(() => hostAlpha.inspectTaskCopyPeerAttachmentPolicy('device-beta').allowed
    && hostBeta.inspectTaskCopyPeerAttachmentPolicy('device-alpha').allowed, 20_000);
  const payload = randomBytes(1536 * 1024 + 19);
  const ref = await hostAlpha.uploadTaskMigrationFile('device-beta', payload, {
    preSend: () => {},
    signal: new AbortController().signal,
  });
  const parsed = parsePeerAttachmentRef(ref);
  assert.ok(parsed);
  assert.equal(parsed.sha256, sha256Hex(payload));
  const inboxFile = path.join(ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox'), parsed.ticket);
  assert.equal(sha256Hex(await fs.readFile(inboxFile)), sha256Hex(payload));
  assert.equal(countOfficialAttachmentFrames(env.relay.frames), 0);
  const receipt = await hostAlpha.discardTaskMigrationFileVerified('device-beta', ref, { preSend: () => {} });
  assert.equal(receipt.confirmed, true);
  assert.equal(receipt.status, 'deleted');
  assert.equal(countOfficialAttachmentFrames(env.relay.frames), 0);
});


test('self-hosted relay stays blocked when only the official encrypted Agent-Net route is online', async () => {
  const snapshot = evaluateTaskCopyPeerAttachmentPolicy({
    profileDir: '/nonexistent-private-relay-profile',
    ownerId: 'owner-private-policy',
    peerDeviceId: 'device-beta',
    settingsReady: true,
    settings: { agentNetEnabled: true, agentNetOnlyEncrypted: true },
    encryptedTransportActive: true,
    directTransportActive: false,
    selfHostedRelay: { state: 'active', relayId: randomUUID(), baseUrl: 'https://relay.example.invalid' },
    privateRelay: { available: false, targetOnline: false },
  });
  assert.equal(snapshot.allowed, false);
  assert.equal(snapshot.blockedReason, 'private-relay-active');
  assert.equal(snapshot.encryptedTransportActive, true);
});

test('self-hosted relay rejects mismatched root, network, official address, and missing identity with zero official attachment frames', async t => {
  const alphaSecrets = new Map<string, string>();
  const alphaReads = { count: 0 };
  const env = await setupPair(t, 'owner-private-relay-validation', {
    alphaExtra: { taskCopyPrivateRelay: privateRelayRuntime(alphaSecrets, { reads: alphaReads }) },
  });
  const network = await startPrivateRelayNetwork(t, env.ownerId, 'device-beta');
  const active = {
    relayId: network.relayId, name: 'Private attachment relay', baseUrl: network.relayUrl,
    role: 'owner', origin: 'server', deviceId: 'device-alpha', ownerPublicKey: network.rootPublicKey,
  };
  const sample = randomBytes(64 * 1024);
  const assertBlocked = async () => {
    await until(() => env.hostAlpha.inspectTaskCopyPeerAttachmentPolicy('device-beta').blockedReason === 'private-relay-active');
    await assert.rejects(
      () => env.hostAlpha.uploadTaskMigrationFile('device-beta', sample, { preSend: () => {}, signal: new AbortController().signal }),
      (err: unknown) => err instanceof TaskCopyPeerUploadError && err.code === 'MIGRATION_RELAY_BLOCKED' && err.retryable === false,
    );
    const syntheticRef = buildPeerAttachmentRef({ ticket: randomUUID(), size: 16, sha256: 'c'.repeat(64) });
    await assert.rejects(
      () => env.hostAlpha.discardTaskMigrationFile('device-beta', syntheticRef, { preSend: () => {} }),
      (err: unknown) => err instanceof TaskCopyPeerDiscardError && err.code === 'MIGRATION_RELAY_BLOCKED' && err.retryable === false,
    );
  };

  const wrongRoot = generateKeyPairSync('ed25519').privateKey;
  await writePrivateRelayState(env.profileAlpha, env.ownerId, { ...active, ownerPublicKey: publicBytes(wrongRoot) },
    alphaSecrets, privateRelaySecretJson(network.ownerIdentity, network.ownerCertificate, network.rootPublicKey));
  let reads = alphaReads.count;
  await until(() => alphaReads.count > reads, 5_000);
  await assertBlocked();

  const otherNetworkId = `private:${randomUUID()}`;
  const wrongNetworkCertificate = issueCertificate(network.root, {
    networkId: otherNetworkId, subject: env.ownerId, identity: network.ownerIdentity, role: 'owner',
  });
  await writePrivateRelayState(env.profileAlpha, env.ownerId, active,
    alphaSecrets, privateRelaySecretJson(network.ownerIdentity, wrongNetworkCertificate, network.rootPublicKey));
  reads = alphaReads.count;
  await until(() => alphaReads.count > reads, 5_000);
  await assertBlocked();

  await writePrivateRelayState(env.profileAlpha, env.ownerId, active, alphaSecrets,
    JSON.stringify({ credential: '', seed: randomBytes(32).toString('base64url') }));
  reads = alphaReads.count;
  await until(() => alphaReads.count > reads, 5_000);
  await assertBlocked();

  const officialBase = 'https://official-agent-net.invalid';
  await writePrivateRelayState(env.profileAlpha, env.ownerId, { ...active, baseUrl: officialBase },
    alphaSecrets, privateRelaySecretJson(network.ownerIdentity, network.ownerCertificate, network.rootPublicKey));
  await assertBlocked();
  assert.equal(countOfficialAttachmentFrames(env.relay.frames), 0);
});


test('switching the self-hosted relay mid-upload fails with MIGRATION_RELAY_BLOCKED and keeps cancel off the official route', async t => {
  const { env, alphaActive } = await preparePrivateRelayPair(t, 'owner-private-relay-switch');
  const configPath = ownerScopedPath(env.profileAlpha, env.ownerId, 'device-link-relay', 'config.json');
  let switched = false;
  const payload = randomBytes(12 * 1024 * 1024);
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', payload, {
      preSend: () => {},
      signal: new AbortController().signal,
      onProgress: () => {
        if (switched) return;
        switched = true;
        fsSync.writeFileSync(configPath, relayConfig({ ...alphaActive, relayId: randomUUID() }), 'utf8');
      },
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.code === 'MIGRATION_RELAY_BLOCKED' && err.uncertainRemote === false,
  );
  assert.equal(switched, true);
  await until(async () => (await listInboxFiles(env.profileBeta, env.ownerId)).length === 0 ? true : false);
  assert.equal(countOfficialAttachmentFrames(env.relay.frames), 0);
});

test('disabling the self-hosted relay mid-upload fails with MIGRATION_RELAY_BLOCKED and leaves no partial files', async t => {
  const { env } = await preparePrivateRelayPair(t, 'owner-private-relay-disable');
  const configPath = ownerScopedPath(env.profileAlpha, env.ownerId, 'device-link-relay', 'config.json');
  let disabled = false;
  const payload = randomBytes(12 * 1024 * 1024);
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', payload, {
      preSend: () => {},
      signal: new AbortController().signal,
      onProgress: () => {
        if (disabled) return;
        disabled = true;
        fsSync.writeFileSync(configPath, relayConfig(null as unknown as Record<string, unknown>), 'utf8');
      },
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.code === 'MIGRATION_RELAY_BLOCKED' && err.uncertainRemote === false,
  );
  assert.equal(disabled, true);
  await until(async () => (await listInboxFiles(env.profileBeta, env.ownerId)).length === 0 ? true : false);
  assert.equal(countOfficialAttachmentFrames(env.relay.frames), 0);
});

test('cancelling a private-relay upload mid-transfer cleans up without any official attachment frame', async t => {
  const { env } = await preparePrivateRelayPair(t, 'owner-private-relay-cancel');
  const controller = new AbortController();
  let cancelled = false;
  const payload = randomBytes(12 * 1024 * 1024);
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', payload, {
      preSend: () => {},
      signal: controller.signal,
      onProgress: () => {
        if (cancelled) return;
        cancelled = true;
        controller.abort(new Error('MIGRATION_CANCELLED: user cancelled private relay upload'));
      },
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.uncertainRemote === false,
  );
  assert.equal(cancelled, true);
  await until(async () => (await listInboxFiles(env.profileBeta, env.ownerId)).length === 0 ? true : false);
  assert.equal(countOfficialAttachmentFrames(env.relay.frames), 0);
});

test('disconnecting the self-hosted relay mid-upload fails and leaves no partial files or official attachment frames', async t => {
  const { env, network } = await preparePrivateRelayPair(t, 'owner-private-relay-disconnect');
  let closed = false;
  const payload = randomBytes(48 * 1024 * 1024);
  await assert.rejects(
    () => env.hostAlpha.uploadTaskMigrationFile('device-beta', payload, {
      preSend: () => {},
      signal: new AbortController().signal,
      onProgress: () => {
        if (closed) return;
        closed = true;
        void network.close();
      },
    }),
    (err: unknown) => err instanceof TaskCopyPeerUploadError && err.code === 'MIGRATION_DISCONNECTED',
  );
  assert.equal(closed, true);
  await until(async () => (await listInboxFiles(env.profileBeta, env.ownerId)).length === 0 ? true : false, 20_000);
  assert.equal(countOfficialAttachmentFrames(env.relay.frames), 0);
});


test('a receiver with an active self-hosted relay rejects task attachment requests arriving on the official route', async t => {
  const { env } = await preparePrivateRelayPair(t, 'owner-private-relay-receiver-official');
  const caps = await env.hostAlpha.invokeRemoteWorker('device-beta', FILE_PEER_CHANNEL, [{ action: 'caps', purpose: 'task-copy' }]);
  assert.equal(caps.ok, false);
  assert.match(JSON.stringify(caps), /FILE_PEER_UNAVAILABLE/);
  const open = await env.hostAlpha.invokeRemoteWorker('device-beta', FILE_PEER_CHANNEL, [{ action: 'stream-open', purpose: 'task-copy' }]);
  assert.equal(open.ok, false);
  assert.match(JSON.stringify(open), /FILE_PEER_UNAVAILABLE/);
  assert.deepEqual(await listInboxFiles(env.profileBeta, env.ownerId), []);
});

test('private relay expiry rechecks long deadlines and stops checking after cancellation', t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const limit = 2_147_483_647;
  let expired = 0;
  const deadline = Date.now() + limit + 500;
  const longClock = t.mock.fn(() => Date.now());
  const cancel = schedulePrivateRelayExpiry(Number.MAX_SAFE_INTEGER, longClock, () => { expired++; });
  schedulePrivateRelayExpiry(deadline, Date.now, () => { expired++; });
  t.mock.timers.tick(limit);
  assert.equal(expired, 0);
  assert.equal(longClock.mock.callCount(), 2);
  cancel();
  t.mock.timers.tick(499);
  assert.equal(expired, 0);
  t.mock.timers.tick(1);
  assert.equal(expired, 1);
  t.mock.timers.tick(limit);
  assert.equal(expired, 1);
  assert.equal(longClock.mock.callCount(), 2);
});

test('the private relay channel accepts only task-copy FILE_PEER_CHANNEL requests and rejects other channels', async t => {
  const { env, network } = await preparePrivateRelayPair(t, 'owner-private-relay-channel-policy');
  const probe = await openPrivateRelayProbe(t, network, 'device-probe');
  await until(() => env.hostAlpha.inspectTaskCopyPeerAttachmentPolicy('device-probe').allowed, 20_000);
  await until(() => probe.online.has('device-alpha') && probe.socket.supports('device-alpha'), 20_000);
  await until(async () => {
    if (!probe.socket.supports('device-alpha')) return false;
    await probe.socket.connectSession('device-alpha').catch(() => false);
    return probe.socket.session('device-alpha') !== null;
  }, 20_000);
  const accepted = await probe.links.openLink('device-alpha', {
    controllerName: 'probe',
    protocolVersion: 1,
    capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
  }, 8_000);
  assert.ok(accepted.capabilities?.includes(DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1));
  const other = await probe.links.invoke('device-alpha', { channel: 'private-probe:other', args: [] }, 8_000);
  assert.equal(other.ok, false);
  assert.equal(other.ok === false ? other.error.code : null, 'CHANNEL_NOT_ALLOWED');
  const pluginOffer = await probe.links.invoke('device-alpha', {
    channel: FILE_PEER_CHANNEL,
    args: [{ action: 'offer', purpose: 'plugin-package' }],
  }, 8_000);
  assert.equal(pluginOffer.ok, false);
  assert.equal(pluginOffer.ok === false ? pluginOffer.error.code : null, 'CHANNEL_NOT_ALLOWED');
  const taskCaps = await probe.links.invoke('device-alpha', {
    channel: FILE_PEER_CHANNEL,
    args: [{ action: 'caps', purpose: 'task-copy' }],
  }, 8_000);
  assert.equal(taskCaps.ok, true);
  assert.equal(taskCaps.ok === true ? (taskCaps.result as { purpose?: unknown })?.purpose : null, 'task-copy');
  assert.equal(countOfficialAttachmentFrames(env.relay.frames), 0);
});

test('maintenance drain rejects private inbound task attachment requests while still allowing connection close', async t => {
  const maintenance = {
    closed: false,
    assertAccepting() {
      if (maintenance.closed) {
        const error = new Error('MAINTENANCE_RETRY: host drain in progress');
        (error as Error & { code?: string }).code = 'PRECONDITION_FAILED';
        throw error;
      }
    },
    invalidate() {},
  };
  const { env, network } = await preparePrivateRelayPair(t, 'owner-private-relay-maintenance-admission', {
    alphaExtra: { maintenance },
  });
  const probe = await openPrivateRelayProbe(t, network, 'device-probe');
  await until(() => env.hostAlpha.inspectTaskCopyPeerAttachmentPolicy('device-probe').allowed, 20_000);
  await until(() => probe.online.has('device-alpha') && probe.socket.supports('device-alpha'), 20_000);
  await until(async () => {
    if (!probe.socket.supports('device-alpha')) return false;
    await probe.socket.connectSession('device-alpha').catch(() => false);
    return probe.socket.session('device-alpha') !== null;
  }, 20_000);
  await probe.links.openLink('device-alpha', {
    controllerName: 'probe',
    protocolVersion: 1,
    capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
  }, 8_000);
  maintenance.closed = true;
  const rejected = await probe.links.invoke('device-alpha', {
    channel: FILE_PEER_CHANNEL,
    args: [{ action: 'caps', purpose: 'task-copy' }],
  }, 8_000);
  assert.equal(rejected.ok, false);
  assert.match(rejected.ok === false ? rejected.error.message : '', /MAINTENANCE_RETRY/);
  const closing = await probe.links.invoke('device-alpha', {
    channel: FILE_PEER_CHANNEL,
    args: [{ action: 'close', connection: randomUUID() }],
  }, 8_000);
  assert.equal(closing.ok, false);
  assert.match(closing.ok === false ? closing.error.message : '', /FILE_PEER_DENIED/);
});

test('maintenance activity counts an in-flight private inbound task attachment request', async t => {
  const observed: number[] = [];
  let armed = false;
  let probing = false;
  let hostBeta: ReturnType<typeof createHostDeviceLink> | null = null;
  const { env } = await preparePrivateRelayPair(t, 'owner-private-relay-maintenance-activity', {
    betaExtra: {
      businessWriteHold: () => {
        if (armed && !probing && hostBeta) {
          probing = true;
          try {
            const count = hostBeta.maintenanceActivity().count;
            if (count !== null) observed.push(count);
          } finally {
            probing = false;
          }
        }
        return null;
      },
    },
  });
  hostBeta = env.getHostBeta();
  const payload = randomBytes(1536 * 1024 + 19);
  armed = true;
  const ref = await env.hostAlpha.uploadTaskMigrationFile('device-beta', payload, {
    preSend: () => {},
    signal: new AbortController().signal,
  });
  armed = false;
  assert.ok(parsePeerAttachmentRef(ref));
  assert.ok(observed.some(count => count >= 1), `expected private inbound work in maintenance activity, observed ${JSON.stringify(observed)}`);
});

test('private relay simultaneous uploads in both directions do not invalidate each other', async t => {
  const { env } = await preparePrivateRelayPair(t, 'owner-private-relay-bidirectional-upload');
  const hostAlpha = env.hostAlpha;
  const hostBeta = env.getHostBeta();
  const alphaPayload = randomBytes(16 * 1024 * 1024 + 17);
  const betaPayload = randomBytes(1024 * 1024 - 7);
  const reverse: { transfer?: Promise<string> } = {};
  let betaProgressed = false;
  let alphaRef: string | null = null;
  try {
    alphaRef = await hostAlpha.uploadTaskMigrationFile('device-beta', alphaPayload, {
      preSend: () => {},
      signal: new AbortController().signal,
      onProgress: () => {
        reverse.transfer ??= hostBeta.uploadTaskMigrationFile('device-alpha', betaPayload, {
          preSend: () => {},
          signal: new AbortController().signal,
          onProgress: () => { betaProgressed = true; },
        });
      },
      beforeFinish: () => {
        assert.equal(betaProgressed, true, 'reverse upload did not interleave with the first upload');
      },
    });
  } catch (error) {
    await reverse.transfer?.catch(() => undefined);
    throw error;
  }
  assert.ok(alphaRef);
  assert.ok(reverse.transfer);
  const betaRef = await reverse.transfer;
  assert.equal(countOfficialAttachmentFrames(env.relay.frames), 0);
  const alphaParsed = parsePeerAttachmentRef(alphaRef);
  const betaParsed = parsePeerAttachmentRef(betaRef);
  assert.ok(alphaParsed);
  assert.ok(betaParsed);
  assert.equal(
    sha256Hex(await fs.readFile(path.join(ownerScopedPath(env.profileBeta, env.ownerId, 'peer-attachment-inbox'), alphaParsed.ticket))),
    sha256Hex(alphaPayload),
  );
  assert.equal(
    sha256Hex(await fs.readFile(path.join(ownerScopedPath(env.profileAlpha, env.ownerId, 'peer-attachment-inbox'), betaParsed.ticket))),
    sha256Hex(betaPayload),
  );
});

test('validated LAN relay reaches HTTP transport and repeat failures log once per state', async t => {
  const profileDir = await fs.mkdtemp(path.join(os.tmpdir(), 'private-lan-'));
  t.after(() => fs.rm(profileDir, { recursive: true, force: true }));
  const owner = 'owner-lan';
  const network = await startPrivateRelayNetwork(t, owner, 'device-beta');
  const secrets = new Map<string, string>();
  const active = {
    relayId: network.relayId, name: 'LAN', baseUrl: 'http://192.168.1.20:47820',
    role: 'owner', origin: 'server', deviceId: 'device-alpha', ownerPublicKey: network.rootPublicKey,
  };
  const valid = privateRelaySecretJson(network.ownerIdentity, network.ownerCertificate, network.rootPublicKey);
  await writePrivateRelayState(profileDir, owner, active, secrets, valid);
  secrets.clear();
  const reads = { count: 0 };
  const warnings: unknown[][] = [];
  const urls: string[] = [];
  const manager = createHostTaskCopyPrivateRelayManager({
    profileDir, current: () => true, ownerId: () => owner, selfDeviceId: () => active.deviceId,
    remoteControlEnabled: () => true, canRegister: () => true, isHeld: () => false,
    delegatedToDaemon: () => false, appVersion: () => '1.0.0', deviceName: () => 'LAN',
    log: { debug() {}, info() {}, warn(...args) { warnings.push(args); }, error() {} },
    runtime: {
      ...privateRelayRuntime(secrets, { reads }),
      async fetch(input) { urls.push(String(input)); throw new Error('unreachable'); },
      async createWebSocket(url) { urls.push(url); throw new Error('unreachable'); },
    },
  });
  t.after(() => manager.stop());
  manager.sync();
  await until(() => reads.count >= 2, 5000);
  assert.deepEqual(warnings, [['private relay channel unavailable', 'PRIVATE_RELAY_SECRET_MISSING']]);
  secrets.set(active.relayId, valid);
  await until(() => urls.length > 0, 6000);
  assert.equal(new URL(urls[0]).host, '192.168.1.20:47820');
});
