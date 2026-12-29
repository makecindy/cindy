import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import {
  DeviceLinkClient,
  DeviceLinkError,
  PROTOCOL_VERSION,
  TASK_MIGRATION_CHANNEL,
  TASK_MIGRATION_ESTIMATE_TIMEOUT_MS,
  TASK_MIGRATION_LOCAL_CHANNEL,
  TASK_MIGRATION_RECEIVE_TIMEOUT_MS,
  type Envelope,
  type InvokePayload,
  type InvokeResultPayload,
  type TaskMigrationRequest,
  type TaskMigrationView,
} from '@cindy/device-link';
import {
  beginAppSessionBoundary,
} from '../../../desktop/src/main/appSessionState.js';
import { routeTaskCopy } from '../../../desktop/src/main/commands/remoteTaskCommandsCore.js';
import {
  getDeviceLinkInvokeContext,
  runDeviceLinkInvokeContext,
} from '../../../desktop/src/main/device-link/invoke-context.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import type { ProfileHold } from '../agent/profile-hold.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostDeviceLink } from '../device-link.ts';
import {
  createTaskMigrationInboundHandler,
  createTaskMigrationOutboundInvoker,
  isDeviceOnlyTaskMigrationAction,
  isMutatingTaskMigrationAction,
  isValidTaskMigrationDeviceId,
  resolveTaskMigrationTimeoutMs,
  type TaskMigrationInboundAdmission,
  type TaskMigrationInboundHandler,
  type TaskMigrationTimeoutResolver,
} from './taskCopyTransportCore.ts';

interface Gate {
  entered: Promise<void>;
  enter(): void;
  release(): void;
  promise: Promise<void>;
}

function createGate(): Gate {
  let markEntered!: () => void;
  let releaseGate!: () => void;
  const entered = new Promise<void>(resolve => { markEntered = resolve; });
  const promise = new Promise<void>(resolve => { releaseGate = resolve; });
  return { entered, enter: markEntered, release: releaseGate, promise };
}

async function until(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      assert.fail('Condition did not become true before deadline');
    }
    await nextTurn();
  }
}

function sampleFiles() {
  const file = {
    ref: 'oss://bucket/object',
    size: 16,
    sha256: 'a'.repeat(64),
  };
  return { session: file, workspace: file, manifest: file };
}

async function startLoopbackRelay(t: TestContext) {
  const sockets = new Map<string, WebSocket>();
  const frames: Array<{ src: string; dst?: string; env: Envelope }> = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `ws://127.0.0.1:${address.port}`;
  let blockReconnects = false;

  server.on('connection', (ws, req) => {
    if (blockReconnects) {
      ws.close(1013, 'blocked');
      return;
    }
    const auth = String(req.headers.authorization ?? '');
    const deviceId = auth.startsWith('Bearer ') ? auth.slice('Bearer '.length) : 'unknown';
    sockets.set(deviceId, ws);
    ws.on('message', raw => {
      const env = JSON.parse(String(raw)) as Envelope;
      if (env.kind === 'hello') {
        ws.send(JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'hello-ack',
          payload: {
            serverProtocolVersion: PROTOCOL_VERSION,
            deviceId,
            userId: 'synthetic-task-copy-user',
          },
        }));
        return;
      }
      frames.push({ src: deviceId, dst: env.dst, env });
      if (!env.dst) return;
      const target = sockets.get(env.dst);
      if (!target || target.readyState !== 1) return;
      target.send(JSON.stringify({ ...env, src: deviceId }));
    });
    ws.on('close', () => {
      if (sockets.get(deviceId) === ws) sockets.delete(deviceId);
    });
  });

  t.after(async () => {
    for (const ws of sockets.values()) {
      try { ws.terminate(); } catch { }
    }
    sockets.clear();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  return {
    url,
    frames,
    hasClient: (deviceId: string) => {
      const ws = sockets.get(deviceId);
      return !!ws && ws.readyState === 1;
    },
    setBlockReconnects(blocked: boolean) {
      blockReconnects = blocked;
    },
    dropClient(deviceId: string) {
      const ws = sockets.get(deviceId);
      if (ws) {
        sockets.delete(deviceId);
        ws.terminate();
      }
    },
    inject(dst: string, src: string, frame: Omit<Envelope, 'v' | 'src' | 'dst'>) {
      const target = sockets.get(dst);
      assert.ok(target && target.readyState === 1, `target ${dst} is not connected`);
      target.send(JSON.stringify({ v: PROTOCOL_VERSION, src, dst, ...frame }));
    },
    invokeFrames(channel: string, action?: string) {
      return frames.filter(item => {
        if (item.env.kind !== 'invoke') return false;
        const payload = item.env.payload as InvokePayload | undefined;
        if (payload?.channel !== channel) return false;
        if (!action) return true;
        const arg = payload.args?.[0] as { action?: unknown } | undefined;
        return arg?.action === action;
      });
    },
    invokeResultFramesFrom(src: string) {
      return frames.filter(item => item.src === src && item.env.kind === 'invoke-result');
    },
  };
}

async function createIsolatedHost(
  t: TestContext,
  relay: Awaited<ReturnType<typeof startLoopbackRelay>>,
  deviceId: string,
  options: {
    requestTaskMigration?: TaskMigrationInboundHandler;
    taskMigrationTimeoutMs?: TaskMigrationTimeoutResolver;
    businessWriteHold?: () => ProfileHold | null;
    profileHoldGeneration?: () => number;
    canRegister?: () => boolean;
    settingsAuthority?: 'host' | 'desktop';
    revocationEvidence?: () => { state: 'current'; stamp: string } | undefined;
  } = {},
) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `cindy-task-copy-${deviceId}-`));
  const profileDir = path.join(root, 'profile');
  await fs.mkdir(profileDir, { recursive: true });
  await fs.writeFile(
    path.join(profileDir, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, revokedControllers: [], disabledControlDeviceIds: [] }),
    'utf8',
  );
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const host = createHostDeviceLink({
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    piSubagent: {
      control: async () => ({ ok: true }) as never,
      getLiveSession: () => null,
      stopDetachedTask: async () => ({ ok: true }) as never,
    } as never,
    version: 'test',
    getWsUrl: () => relay.url,
    getToken: async () => deviceId,
    canRegister: options.canRegister ?? (() => true),
    invoke: async () => ({ status: 200, body: {} }),
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    hasPendingInteraction: () => false,
    onProjectTaskStatus: () => {},
    preparePiSkillRuntime: async () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    atContext: () => ({ scan: async () => ({ files: [], truncated: false }), usage: async () => null } as never),
    abortRuntimeSession: async () => ({ ok: true }) as never,
    send: async () => ({}),
    assertRemoteInputControlBoundary: async () => ({}) as never,
    setExtraDirs: async () => [],
    isSessionClaimed: async () => false,
    subscribe: () => () => {},
    disableShareAvailability: async () => {},
    readMachineStatus: async () => ({} as never),
    ...(options.businessWriteHold ? { businessWriteHold: options.businessWriteHold } : {}),
    ...(options.profileHoldGeneration ? { profileHoldGeneration: options.profileHoldGeneration } : {}),
    ...(options.requestTaskMigration ? { requestTaskMigration: options.requestTaskMigration } : {}),
    ...(options.taskMigrationTimeoutMs ? { taskMigrationTimeoutMs: options.taskMigrationTimeoutMs } : {}),
    ...(options.settingsAuthority ? { settingsAuthority: options.settingsAuthority } : {}),
    ...(options.revocationEvidence
      ? {
          revocationEvidence: () => {
            const current = options.revocationEvidence?.();
            return current ? { kind: 'desktop-settings', ...current } as never : undefined;
          },
        }
      : {}),
  });
  t.after(async () => {
    await host.stop();
  });
  await until(() => host.state().status === 'online' && host.getSelfDeviceId() === deviceId);
  return { host, profileDir };
}

async function setupOwnerScope(t: TestContext, ownerId: string) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-task-copy-owner-'));
  configureUserDataDir(root);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: root, ownerId });
  t.after(async () => {
    configureHostOwner({ userDataDir: root, ownerId: null });
    await fs.rm(root, { recursive: true, force: true });
  });
  return root;
}

test('resolves action-differentiated timeouts, validates identities, and enforces local vs device separation', async () => {
  const id = randomUUID();
  assert.equal(
    resolveTaskMigrationTimeoutMs({ action: 'receive', id, sourceSessionId: 's1', targetProject: null, files: sampleFiles() }),
    TASK_MIGRATION_RECEIVE_TIMEOUT_MS,
  );
  assert.equal(
    resolveTaskMigrationTimeoutMs({ action: 'estimate', sessionId: 's1' }),
    TASK_MIGRATION_ESTIMATE_TIMEOUT_MS,
  );
  for (const request of [
    { action: 'caps' },
    { action: 'status', sessionId: 's1' },
    { action: 'receipt', id, sourceSessionId: 's1' },
    { action: 'cancel-receive', id, sourceSessionId: 's1' },
    { action: 'move-project', sessionId: 's1', workingDir: null },
  ] as TaskMigrationRequest[]) {
    assert.equal(resolveTaskMigrationTimeoutMs(request), 30_000);
  }
  assert.equal(
    resolveTaskMigrationTimeoutMs(
      { action: 'receive', id, sourceSessionId: 's1', targetProject: null, files: sampleFiles() },
      { requestTimeoutMs: 5_000 },
    ),
    5_000,
  );
  assert.equal(
    resolveTaskMigrationTimeoutMs(
      { action: 'receipt', id, sourceSessionId: 's1' },
      { requestTimeoutMs: 999_999 },
    ),
    30_000,
  );

  assert.equal(isDeviceOnlyTaskMigrationAction('receive'), true);
  assert.equal(isDeviceOnlyTaskMigrationAction('receipt'), true);
  assert.equal(isDeviceOnlyTaskMigrationAction('cancel-receive'), true);
  assert.equal(isDeviceOnlyTaskMigrationAction('caps'), false);
  assert.equal(isDeviceOnlyTaskMigrationAction('start'), false);

  assert.equal(isMutatingTaskMigrationAction('receive'), true);
  assert.equal(isMutatingTaskMigrationAction('cancel-receive'), true);
  assert.equal(isMutatingTaskMigrationAction('start'), true);
  assert.equal(isMutatingTaskMigrationAction('move-project'), true);
  assert.equal(isMutatingTaskMigrationAction('receipt'), false);
  assert.equal(isMutatingTaskMigrationAction('caps'), false);
  assert.equal(isMutatingTaskMigrationAction('status'), false);
  assert.equal(isMutatingTaskMigrationAction('estimate'), false);

  assert.equal(isValidTaskMigrationDeviceId('device-alpha'), true);
  assert.equal(isValidTaskMigrationDeviceId('shared-task:s1:g1'), false);
  assert.equal(isValidTaskMigrationDeviceId('provider-share:s1:g1'), false);
  assert.equal(isValidTaskMigrationDeviceId('../bad'), false);
  assert.equal(isValidTaskMigrationDeviceId(''), false);

  const projectPeerActions = [
    'project-offer', 'project-offers', 'project-confirm', 'project-finish',
    'project-read', 'project-delta', 'project-release',
  ] as const;
  for (const action of projectPeerActions) {
    assert.equal(isDeviceOnlyTaskMigrationAction(action), true);
    assert.equal(isMutatingTaskMigrationAction(action), action !== 'project-read');
  }
  for (const action of ['project-batch', 'project-preview', 'project-apply', 'project-discard'] as const) {
    assert.equal(isDeviceOnlyTaskMigrationAction(action), false);
    assert.equal(isMutatingTaskMigrationAction(action), true);
  }

  for (const action of ['receive', 'receipt', 'cancel-receive', ...projectPeerActions] as const) {
    await assert.rejects(
      () => routeTaskCopy(
        { action },
        'device-beta',
        () => 'device-alpha',
        peer => peer.startsWith('shared-task:'),
        async () => 'local',
        async () => 'remote',
        () => {},
      ),
      /MIGRATION_ACCESS_REVOKED/,
    );
  }

  let inboundCalls = 0;
  const inbound = createTaskMigrationInboundHandler({
    handler: () => async () => {
      inboundCalls += 1;
      return { supported: true, deviceId: 'device-beta' };
    },
    current: () => true,
    canRegister: () => true,
    selfDeviceId: () => 'device-beta',
    controllerAllowed: () => true,
    settingsReady: () => true,
    remoteControlAccessGeneration: () => 1,
    deviceAccessGeneration: () => 1,
    businessWriteHold: () => null,
    profileHoldGeneration: () => 0,
    isOffline: () => false,
    isConnectionOnline: () => true,
    captureInboundController: () => () => true,
    connectionIdentity: () => ({ connection: 'c1', connectionEpoch: 1, peerLinkGeneration: 1, inboundLinkEpoch: '1', closeEpoch: 0 }),
    onAccessChanged: () => () => {},
    onSettingsChanged: () => () => {},
    onInboundPeerReleased: () => () => {},
    onPeerOffline: () => () => {},
    onRemoteLinkClosed: () => () => {},
    onClientOffline: () => () => {},
  });

  await assert.rejects(() => inbound.handle({ action: 'caps' }), /MIGRATION_ACCESS_REVOKED/);
  await assert.rejects(
    () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'device-alpha', channel: 'maker:list-active' },
      () => inbound.handle({ action: 'caps' }),
    ),
    /MIGRATION_ACCESS_REVOKED/,
  );
  await assert.rejects(
    () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'device-alpha', channel: TASK_MIGRATION_CHANNEL, sharedTask: {} as never },
      () => inbound.handle({ action: 'caps' }),
    ),
    /MIGRATION_ACCESS_REVOKED/,
  );
  await assert.rejects(
    () => runDeviceLinkInvokeContext(
      { controllerDeviceId: 'device-beta', channel: TASK_MIGRATION_CHANNEL },
      () => inbound.handle({ action: 'caps' }),
    ),
    /MIGRATION_ACCESS_REVOKED/,
  );
  assert.equal(inboundCalls, 0);

  let rawInvokes = 0;
  const outbound = createTaskMigrationOutboundInvoker({
    current: () => true,
    canRegister: () => true,
    selfDeviceId: () => 'device-alpha',
    settingsReady: () => true,
    isTargetDisabled: () => false,
    isControllerAllowed: () => true,
    remoteControlAccessGeneration: () => 1,
    deviceAccessGeneration: () => 1,
    businessWriteHold: () => null,
    profileHoldGeneration: () => 0,
    isConnectionOnline: () => true,
    isLinkReady: () => true,
    needsLinkRecovery: () => false,
    isOutboundExplicitlyClosed: () => false,
    connectionIdentity: () => ({ connection: 'c1', connectionEpoch: 1, peerLinkGeneration: 1, closeEpoch: 0 }),
    openLink: async () => {},
    invokeRaw: async () => {
      rawInvokes += 1;
      return { ok: true, result: { supported: true, deviceId: 'device-beta' } };
    },
    onAccessChanged: () => () => {},
    onSettingsChanged: () => () => {},
    onPeerOffline: () => () => {},
    onRemoteLinkClosed: () => () => {},
    onClientOffline: () => () => {},
  });

  await assert.rejects(
    () => outbound.invoke('device-beta', TASK_MIGRATION_LOCAL_CHANNEL, [{ action: 'caps' }]),
    error => error instanceof DeviceLinkError && error.code === 'CHANNEL_NOT_ALLOWED',
  );
  await assert.rejects(
    () => outbound.invoke('device-beta', 'maker:provider:list', [{ action: 'caps' }]),
    error => error instanceof DeviceLinkError && error.code === 'CHANNEL_NOT_ALLOWED',
  );
  await assert.rejects(
    () => outbound.invoke('device-beta', TASK_MIGRATION_CHANNEL, []),
    /MIGRATION_INVALID_REQUEST/,
  );
  await assert.rejects(
    () => outbound.invoke('device-alpha', TASK_MIGRATION_CHANNEL, [{ action: 'caps' }]),
    /MIGRATION_TARGET_INVALID/,
  );
  await assert.rejects(
    () => outbound.invoke('shared-task:s1:g1', TASK_MIGRATION_CHANNEL, [{ action: 'caps' }]),
    /MIGRATION_TARGET_INVALID/,
  );
  await assert.rejects(
    () => outbound.invoke('provider-share:s1:g1', TASK_MIGRATION_CHANNEL, [{ action: 'caps' }]),
    /MIGRATION_TARGET_INVALID/,
  );
  assert.equal(rawInvokes, 0);
});

test('initial offline and cancelled task copy failures are observed before transport dispatch', async t => {
  await setupOwnerScope(t, 'task-copy-pre-send');
  let online = false;
  let rawInvokes = 0;
  const outbound = createTaskMigrationOutboundInvoker({
    current: () => true,
    canRegister: () => true,
    selfDeviceId: () => 'device-alpha',
    settingsReady: () => true,
    isTargetDisabled: () => false,
    isControllerAllowed: () => true,
    remoteControlAccessGeneration: () => 1,
    deviceAccessGeneration: () => 1,
    businessWriteHold: () => null,
    profileHoldGeneration: () => 0,
    isConnectionOnline: () => online,
    isLinkReady: () => true,
    needsLinkRecovery: () => false,
    isOutboundExplicitlyClosed: () => false,
    connectionIdentity: () => ({ connection: 'c1', connectionEpoch: 1, peerLinkGeneration: 1, closeEpoch: 0 }),
    openLink: async () => {},
    invokeRaw: async () => {
      rawInvokes += 1;
      return { ok: true, result: { supported: true, deviceId: 'device-beta' } };
    },
    onAccessChanged: () => () => {},
    onSettingsChanged: () => () => {},
    onPeerOffline: () => () => {},
    onRemoteLinkClosed: () => () => {},
    onClientOffline: () => () => {},
  });

  try {
    const send = (cancelWait?: AbortSignal) => outbound.invoke(
      'device-beta', TASK_MIGRATION_CHANNEL, [{ action: 'caps' }], { cancelWait },
    );
    await assert.rejects(send(), error => error instanceof DeviceLinkError && error.code === 'NOT_CONNECTED');
    online = true;
    const cancelled = new AbortController();
    cancelled.abort(new Error('cancelled before first check'));
    await assert.rejects(send(cancelled.signal), /cancelled before first check/);
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(rawInvokes, 0);
    await send();
    assert.equal(rawInvokes, 1);
  } finally {
    outbound.dispose();
  }
});

test('pre-send rejections reach only the caller, never redispatch, and leave the next valid request sending once', async t => {
  await setupOwnerScope(t, 'task-copy-pre-send-unhandled');
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });
  let online = false;
  let allowed = true;
  let rawInvokes = 0;
  let rawThrowsSync: Error | null = null;
  const outbound = createTaskMigrationOutboundInvoker({
    current: () => true,
    canRegister: () => true,
    selfDeviceId: () => 'device-alpha',
    settingsReady: () => true,
    isTargetDisabled: () => false,
    isControllerAllowed: () => allowed,
    remoteControlAccessGeneration: () => 1,
    deviceAccessGeneration: () => 1,
    businessWriteHold: () => null,
    profileHoldGeneration: () => 0,
    isConnectionOnline: () => online,
    isLinkReady: () => true,
    needsLinkRecovery: () => false,
    isOutboundExplicitlyClosed: () => false,
    connectionIdentity: () => ({ connection: 'c1', connectionEpoch: 1, peerLinkGeneration: 1, closeEpoch: 0 }),
    openLink: async () => {},
    invokeRaw: ((..._args: unknown[]) => {
      if (rawThrowsSync) throw rawThrowsSync;
      rawInvokes += 1;
      return Promise.resolve({ ok: true, result: { supported: true, deviceId: 'device-beta' } });
    }) as never,
    onAccessChanged: () => () => {},
    onSettingsChanged: () => () => {},
    onPeerOffline: () => () => {},
    onRemoteLinkClosed: () => () => {},
    onClientOffline: () => () => {},
  });
  t.after(() => outbound.dispose());
  const send = (options: { cancelWait?: AbortSignal; preSend?: () => void } = {}) => outbound.invoke(
    'device-beta', TASK_MIGRATION_CHANNEL, [{ action: 'caps' }], options,
  );
  const settle = async () => {
    await new Promise<void>(resolve => setImmediate(resolve));
    await new Promise<void>(resolve => setImmediate(resolve));
  };

  await assert.rejects(send(), error => error instanceof DeviceLinkError && error.code === 'NOT_CONNECTED');
  online = true;
  const cancelled = new AbortController();
  const reason = new Error('cancelled before the first check');
  cancelled.abort(reason);
  await assert.rejects(send({ cancelWait: cancelled.signal }), error => error === reason);
  allowed = false;
  await assert.rejects(send(), /MIGRATION_ACCESS_REVOKED/);
  allowed = true;
  const preSendError = new Error('caller pre-send check failed');
  await assert.rejects(send({ preSend: () => { throw preSendError; } }), error => error === preSendError);
  rawThrowsSync = new Error('transport threw synchronously');
  await assert.rejects(send(), error => error === rawThrowsSync);
  rawThrowsSync = null;
  await settle();
  assert.equal(rawInvokes, 0);
  assert.deepEqual(unhandled, []);

  await send();
  await settle();
  assert.equal(rawInvokes, 1);
  assert.deepEqual(unhandled, []);
});

test('bidirectional loopback preserves both device identities, strips forged fields, rejects scoped peers, and keeps unbound hosts closed', async t => {
  await setupOwnerScope(t, 'task-copy-bidir');
  const relay = await startLoopbackRelay(t);

  const betaObserved: Array<{ peer: string; ctxPeer: string; channel: string; keys: string[]; request: TaskMigrationRequest }> = [];
  const alphaObserved: Array<{ peer: string; ctxPeer: string; request: TaskMigrationRequest }> = [];

  const { host: hostAlpha } = await createIsolatedHost(t, relay, 'device-alpha', {
    requestTaskMigration: async (raw, admission) => {
      const ctx = getDeviceLinkInvokeContext();
      assert.ok(ctx);
      assert.equal(ctx.channel, TASK_MIGRATION_CHANNEL);
      assert.equal(ctx.controllerDeviceId, admission.controllerDeviceId);
      admission.assertDelivery();
      const request = raw as TaskMigrationRequest;
      alphaObserved.push({ peer: admission.controllerDeviceId, ctxPeer: ctx.controllerDeviceId, request });
      return { supported: true, deviceId: 'device-alpha', stage: request.action === 'cancel-receive' ? 'cancelled' : 'active' };
    },
  });

  const { host: hostBeta } = await createIsolatedHost(t, relay, 'device-beta', {
    requestTaskMigration: async (raw, admission) => {
      const ctx = getDeviceLinkInvokeContext();
      assert.ok(ctx);
      assert.equal(ctx.channel, TASK_MIGRATION_CHANNEL);
      assert.equal(ctx.controllerDeviceId, admission.controllerDeviceId);
      admission.assertDelivery();
      const request = raw as TaskMigrationRequest;
      betaObserved.push({
        peer: admission.controllerDeviceId,
        ctxPeer: ctx.controllerDeviceId,
        channel: ctx.channel,
        keys: Object.keys(raw as Record<string, unknown>).sort(),
        request,
      });
      return { supported: true, deviceId: 'device-beta', stage: request.action === 'receive' ? 'active' : undefined };
    },
  });

  const { host: hostUnbound } = await createIsolatedHost(t, relay, 'device-unbound');

  const copyId = randomUUID();
  let preSendCalls = 0;
  const forgedReceive = {
    action: 'receive',
    id: copyId,
    sourceSessionId: 'sess-alpha',
    targetProject: null,
    files: sampleFiles(),
    sourceDeviceId: 'device-forged',
    controllerDeviceId: 'device-forged',
  };
  const alphaToBeta = await hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [forgedReceive],
    { preSend: () => { preSendCalls += 1; } },
  );
  assert.equal(alphaToBeta.ok, true);
  assert.deepEqual(alphaToBeta.result, { supported: true, deviceId: 'device-beta', stage: 'active' });
  assert.ok(preSendCalls >= 1);
  assert.equal(betaObserved.length, 1);
  assert.equal(betaObserved[0].peer, 'device-alpha');
  assert.equal(betaObserved[0].ctxPeer, 'device-alpha');
  assert.equal(betaObserved[0].channel, TASK_MIGRATION_CHANNEL);
  assert.deepEqual(betaObserved[0].keys, ['action', 'files', 'id', 'sourceSessionId', 'targetProject']);

  const reverseId = randomUUID();
  const betaToAlpha = await hostBeta.invokeTaskMigration(
    'device-alpha',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'cancel-receive', id: reverseId, sourceSessionId: 'sess-beta' }],
    { preSend: () => {} },
  );
  assert.equal(betaToAlpha.ok, true);
  assert.deepEqual(betaToAlpha.result, { supported: true, deviceId: 'device-alpha', stage: 'cancelled' });
  assert.equal(alphaObserved.length, 1);
  assert.equal(alphaObserved[0].peer, 'device-beta');
  assert.equal(alphaObserved[0].ctxPeer, 'device-beta');

  const unboundReply = await hostAlpha.invokeTaskMigration(
    'device-unbound',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'caps' }],
    { preSend: () => {} },
  );
  assert.equal(unboundReply.ok, false);
  assert.equal(unboundReply.error.message, 'MIGRATION_UNSUPPORTED');
  assert.equal(hostUnbound.getSelfDeviceId(), 'device-unbound');

  const guest = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'shared-task:share-1:guest-1',
    getHello: () => ({ platform: 'darwin', deviceName: 'Guest', appVersion: 'test', remoteControlEnabled: false, remoteDesktopEnabled: false, busy: false, capabilities: [] }),
    createWebSocket: (url, headers) => new WebSocket(url, { headers }) as never,
  });
  guest.start();
  t.after(() => guest.stop());
  await until(() => guest.getStatus() === 'online');
  const guestReply = await guest.invoke('device-beta', { channel: TASK_MIGRATION_CHANNEL, args: [{ action: 'caps' }] }, 2_000);
  assert.equal(guestReply.ok, false);

  const shareGuest = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'provider-share:share-1:guest-1',
    getHello: () => ({ platform: 'darwin', deviceName: 'ShareGuest', appVersion: 'test', remoteControlEnabled: false, remoteDesktopEnabled: false, busy: false, capabilities: [] }),
    createWebSocket: (url, headers) => new WebSocket(url, { headers }) as never,
  });
  shareGuest.start();
  t.after(() => shareGuest.stop());
  await until(() => shareGuest.getStatus() === 'online');
  const shareReply = await shareGuest.invoke('device-beta', { channel: TASK_MIGRATION_CHANNEL, args: [{ action: 'caps' }] }, 2_000);
  assert.equal(shareReply.ok, false);

  const localChannelOverLink = await hostAlpha.invokeRemoteWorker('device-beta', TASK_MIGRATION_LOCAL_CHANNEL, ['device-beta', { action: 'caps' }]);
  assert.equal(localChannelOverLink.ok, false);
  assert.equal(localChannelOverLink.error.code, 'CHANNEL_NOT_ALLOWED');
  assert.equal(betaObserved.length, 1);
});

test('separates pure profile hold from revocation and owner drain on both inbound and outbound paths', async t => {
  await setupOwnerScope(t, 'task-copy-hold');
  const relay = await startLoopbackRelay(t);

  let alphaHold: ProfileHold | null = null;
  let betaHold: ProfileHold | null = null;
  let betaHoldGeneration = 0;
  let betaGate: Gate | null = null;
  let betaCommitMode: 'before-commit' | 'after-commit' | 'none' = 'none';
  let betaAdmission: TaskMigrationInboundAdmission | null = null;
  let committedReceipts = new Map<string, 'active' | 'cancelled'>();
  let betaHandlerCalls = 0;

  t.after(() => {
    betaGate?.release();
  });

  const { host: hostAlpha } = await createIsolatedHost(t, relay, 'device-alpha', {
    businessWriteHold: () => alphaHold,
  });
  const { host: hostBeta } = await createIsolatedHost(t, relay, 'device-beta', {
    businessWriteHold: () => betaHold,
    profileHoldGeneration: () => betaHoldGeneration,
    requestTaskMigration: async (raw, admission) => {
      betaHandlerCalls += 1;
      betaAdmission = admission;
      const req = raw as TaskMigrationRequest;
      if (req.action === 'receipt') {
        admission.assertDelivery();
        return { supported: true, deviceId: 'device-beta', stage: committedReceipts.get(req.id) };
      }
      if (req.action === 'cancel-receive' || req.action === 'receive') {
        admission.assertWritable();
        if (betaCommitMode === 'before-commit' && betaGate) {
          betaGate.enter();
          await betaGate.promise;
          admission.assertWritable();
        }
        committedReceipts.set(req.id, req.action === 'cancel-receive' ? 'cancelled' : 'active');
        if (betaCommitMode === 'after-commit' && betaGate) {
          betaGate.enter();
          await betaGate.promise;
          admission.assertDelivery();
        }
        return { supported: true, deviceId: 'device-beta', stage: committedReceipts.get(req.id) };
      }
      return { supported: true, deviceId: 'device-beta' };
    },
  });

  const idHeld = randomUUID();
  betaHold = 'Desktop holds the profile';
  const readWhileBetaHeld = await hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'receipt', id: idHeld, sourceSessionId: 's1' }],
    { preSend: () => {} },
  );
  assert.equal(readWhileBetaHeld.ok, true);
  assert.equal(betaHandlerCalls, 1);

  const writeWhileBetaHeld = await hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'cancel-receive', id: idHeld, sourceSessionId: 's1' }],
    { preSend: () => {} },
  );
  assert.equal(writeWhileBetaHeld.ok, false);
  assert.equal(writeWhileBetaHeld.error.message, 'MIGRATION_HOST_NOT_READY');
  assert.equal(betaHandlerCalls, 1);
  betaHold = null;

  alphaHold = 'Desktop holds alpha profile';
  const outboundReadWhileAlphaHeld = await hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'receipt', id: idHeld, sourceSessionId: 's1' }],
    { preSend: () => {} },
  );
  assert.equal(outboundReadWhileAlphaHeld.ok, true);
  await assert.rejects(
    () => hostAlpha.invokeTaskMigration(
      'device-beta',
      TASK_MIGRATION_CHANNEL,
      [{ action: 'cancel-receive', id: idHeld, sourceSessionId: 's1' }],
      { preSend: () => {} },
    ),
    /MIGRATION_HOST_NOT_READY/,
  );
  alphaHold = null;

  const idBeforeCommit = randomUUID();
  betaCommitMode = 'before-commit';
  betaGate = createGate();
  const beforeCommitCall = hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'cancel-receive', id: idBeforeCommit, sourceSessionId: 's1' }],
    { preSend: () => {} },
  ).then(r => r, error => ({ ok: false as const, error }));
  await betaGate.entered;
  betaHold = 'Desktop holds before commit';
  betaHoldGeneration += 1;
  betaHold = null;
  betaGate.release();
  const beforeCommitResult = await beforeCommitCall;
  assert.equal(beforeCommitResult.ok, false);
  assert.equal(committedReceipts.has(idBeforeCommit), false);

  const idAfterCommit = randomUUID();
  betaCommitMode = 'after-commit';
  betaGate = createGate();
  const afterCommitCall = hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'cancel-receive', id: idAfterCommit, sourceSessionId: 's1' }],
    { preSend: () => {} },
  );
  await betaGate.entered;
  betaHold = 'Desktop holds after commit';
  betaHoldGeneration += 1;
  assert.equal(betaAdmission!.signal.aborted, false);
  betaGate.release();
  const afterCommitResult = await afterCommitCall;
  assert.equal(afterCommitResult.ok, true);
  assert.deepEqual(afterCommitResult.result, { supported: true, deviceId: 'device-beta', stage: 'cancelled' });
  assert.equal(committedReceipts.get(idAfterCommit), 'cancelled');
  betaHold = null;

  const idOwnerDrain = randomUUID();
  betaCommitMode = 'after-commit';
  betaGate = createGate();
  const drainCall = hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'cancel-receive', id: idOwnerDrain, sourceSessionId: 's1' }],
    { preSend: () => {} },
  ).then(r => r, error => ({ ok: false as const, error }));
  await betaGate.entered;
  betaHold = { code: 'PRECONDITION_FAILED', reason: 'HOST_OWNER_WRITE_DRAINING', message: 'The active account is changing' };
  betaGate.release();
  const drainResult = await drainCall;
  assert.equal(drainResult.ok, false);
  betaHold = null;

  const idRevoked = randomUUID();
  betaCommitMode = 'after-commit';
  betaGate = createGate();
  const revokedCall = hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'cancel-receive', id: idRevoked, sourceSessionId: 's1' }],
    { preSend: () => {} },
  ).then(r => r, error => ({ ok: false as const, error }));
  await betaGate.entered;
  await hostBeta.revoke('device-alpha');
  await until(() => betaAdmission!.signal.aborted);
  betaGate.release();
  const revokedResult = await revokedCall;
  assert.equal(revokedResult.ok, false);
  betaCommitMode = 'none';
  betaGate = null;
});

test('handles disconnect, lost-receipt reconciliation, action timeout, no late delivery, no auto-redispatch, account boundary, and stop', async t => {
  await setupOwnerScope(t, 'task-copy-recovery');
  const relay = await startLoopbackRelay(t);

  const receipts = new Map<string, 'active' | 'cancelled'>();
  let betaHold: ProfileHold | null = null;
  let receiveGate: Gate | null = null;
  let receiptGate: Gate | null = null;
  let estimateGate: Gate | null = null;
  let boundaryGate: Gate | null = null;
  let lastReceiveAdmission: TaskMigrationInboundAdmission | null = null;
  let lastReceiptAdmission: TaskMigrationInboundAdmission | null = null;
  let lastBoundaryAdmission: TaskMigrationInboundAdmission | null = null;

  t.after(() => {
    receiveGate?.release();
    receiptGate?.release();
    estimateGate?.release();
    boundaryGate?.release();
  });

  const actionTimeouts: TaskMigrationTimeoutResolver = req => {
    if (req.action === 'receipt') return 120;
    if (req.action === 'estimate') return 1_200;
    if (req.action === 'receive') return 2_000;
    return 1_000;
  };

  const { host: hostAlpha } = await createIsolatedHost(t, relay, 'device-alpha', {
    taskMigrationTimeoutMs: actionTimeouts,
  });
  const { host: hostBeta } = await createIsolatedHost(t, relay, 'device-beta', {
    businessWriteHold: () => betaHold,
    taskMigrationTimeoutMs: actionTimeouts,
    requestTaskMigration: async (raw, admission) => {
      const req = raw as TaskMigrationRequest;
      if (req.action === 'receive') {
        lastReceiveAdmission = admission;
        admission.assertWritable();
        receipts.set(req.id, 'active');
        if (receiveGate) {
          receiveGate.enter();
          await receiveGate.promise;
        }
        return { supported: true, deviceId: 'device-beta', stage: 'active' };
      }
      if (req.action === 'receipt') {
        lastReceiptAdmission = admission;
        admission.assertDelivery();
        if (receiptGate) {
          receiptGate.enter();
          await receiptGate.promise;
        }
        return { supported: true, deviceId: 'device-beta', stage: receipts.get(req.id) };
      }
      if (req.action === 'estimate') {
        if (estimateGate) {
          estimateGate.enter();
          await estimateGate.promise;
        }
        return { supported: true, deviceId: 'device-beta', estimate: { fileCount: 3, bytes: 48 } };
      }
      if (req.action === 'status') {
        lastBoundaryAdmission = admission;
        if (boundaryGate) {
          boundaryGate.enter();
          await boundaryGate.promise;
        }
        return { supported: true, deviceId: 'device-beta' };
      }
      return { supported: true, deviceId: 'device-beta' };
    },
  });

  const lostReceiptId = randomUUID();
  receiveGate = createGate();
  const betaRepliesBeforeDisconnect = relay.invokeResultFramesFrom('device-beta').length;
  const receiveCall = hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'receive', id: lostReceiptId, sourceSessionId: 'src-1', targetProject: null, files: sampleFiles() }],
    { preSend: () => {} },
  ).then(
    result => ({ settled: 'resolved' as const, result }),
    error => ({ settled: 'rejected' as const, error }),
  );
  await receiveGate.entered;
  assert.equal(receipts.get(lostReceiptId), 'active');
  assert.equal(relay.invokeFrames(TASK_MIGRATION_CHANNEL, 'receive').length, 1);

  relay.dropClient('device-beta');
  relay.dropClient('device-alpha');
  const receiveOutcome = await receiveCall;
  assert.equal(receiveOutcome.settled, 'rejected');
  await until(() => lastReceiveAdmission!.signal.aborted);

  receiveGate.release();
  receiveGate = null;
  await until(() => hostAlpha.state().status === 'online' && hostBeta.state().status === 'online');
  assert.equal(relay.invokeFrames(TASK_MIGRATION_CHANNEL, 'receive').length, 1);
  assert.equal(
    relay.invokeResultFramesFrom('device-beta')
      .slice(betaRepliesBeforeDisconnect)
      .some(frame => (frame.env.payload as InvokeResultPayload | undefined)?.ok === true),
    false,
  );

  betaHold = 'Desktop holds beta while alpha reconciles lost receipt';
  const reconciled = await hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'receipt', id: lostReceiptId, sourceSessionId: 'src-1' }],
    { preSend: () => {} },
  );
  assert.equal(reconciled.ok, true);
  assert.deepEqual(reconciled.result, { supported: true, deviceId: 'device-beta', stage: 'active' });
  assert.equal(relay.invokeFrames(TASK_MIGRATION_CHANNEL, 'receive').length, 1);
  betaHold = null;

  receiptGate = createGate();
  estimateGate = createGate();
  const timeoutId = randomUUID();
  const receiptCountBeforeTimeout = relay.invokeFrames(TASK_MIGRATION_CHANNEL, 'receipt').length;
  const timedOutReceipt = hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'receipt', id: timeoutId, sourceSessionId: 'src-timeout' }],
    { preSend: () => {} },
  ).then(
    result => ({ settled: 'resolved' as const, result }),
    error => ({ settled: 'rejected' as const, error }),
  );
  const slowerEstimate = hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'estimate', sessionId: 'src-timeout' }],
    { preSend: () => {} },
  );
  await receiptGate.entered;
  await estimateGate.entered;

  const timeoutOutcome = await timedOutReceipt;
  assert.equal(timeoutOutcome.settled, 'rejected');
  assert.ok(
    timeoutOutcome.error instanceof DeviceLinkError && timeoutOutcome.error.code === 'INVOKE_TIMEOUT',
    `expected INVOKE_TIMEOUT, got ${String(timeoutOutcome.error)}`,
  );
  await until(() => lastReceiptAdmission!.signal.aborted);

  estimateGate.release();
  estimateGate = null;
  const estimateReply = await slowerEstimate;
  assert.equal(estimateReply.ok, true);
  assert.deepEqual(estimateReply.result, { supported: true, deviceId: 'device-beta', estimate: { fileCount: 3, bytes: 48 } });

  receiptGate.release();
  receiptGate = null;
  assert.equal(relay.invokeFrames(TASK_MIGRATION_CHANNEL, 'receipt').length, receiptCountBeforeTimeout + 1);

  boundaryGate = createGate();
  const boundaryCall = hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'status', sessionId: 'src-boundary' }],
    { preSend: () => {} },
  ).then(
    result => ({ settled: 'resolved' as const, result }),
    error => ({ settled: 'rejected' as const, error }),
  );
  await boundaryGate.entered;
  const endBoundary = beginAppSessionBoundary();
  try {
    boundaryGate.release();
    const boundaryOutcome = await boundaryCall;
    assert.ok(
      boundaryOutcome.settled === 'rejected' || boundaryOutcome.result.ok === false,
      'expected account boundary change to refuse delivery',
    );
    assert.ok(lastBoundaryAdmission);
  } finally {
    endBoundary();
  }
  boundaryGate = null;

  boundaryGate = createGate();
  const stopCall = hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'status', sessionId: 'src-stop' }],
    { preSend: () => {} },
  ).then(
    result => ({ settled: 'resolved' as const, result }),
    error => ({ settled: 'rejected' as const, error }),
  );
  await boundaryGate.entered;
  await hostAlpha.stop();
  const stopOutcome = await stopCall;
  assert.equal(stopOutcome.settled, 'rejected');
  boundaryGate.release();
  boundaryGate = null;

  await assert.rejects(
    () => hostAlpha.invokeTaskMigration('device-beta', TASK_MIGRATION_CHANNEL, [{ action: 'caps' }], { preSend: () => {} }),
    /MIGRATION_OWNER_CHANGED/,
  );
});

test('aborts in-flight accepted link on link-close, blocks disabledControlDeviceIds outbound, and enforces desktop committed revocation', async t => {
  await setupOwnerScope(t, 'task-copy-revocation');
  const relay = await startLoopbackRelay(t);

  let betaGate: Gate | null = null;
  let betaAdmission: TaskMigrationInboundAdmission | null = null;
  t.after(() => { betaGate?.release(); });

  const { host: hostAlpha, profileDir: alphaProfileDir } = await createIsolatedHost(t, relay, 'device-alpha');
  const { host: hostBeta } = await createIsolatedHost(t, relay, 'device-beta', {
    requestTaskMigration: async (_raw, admission) => {
      betaAdmission = admission;
      if (betaGate) {
        betaGate.enter();
        await betaGate.promise;
      }
      admission.assertDelivery();
      return { supported: true, deviceId: 'device-beta', stage: 'active' };
    },
  });

  const controller = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'device-gamma',
    getHello: () => ({ platform: 'darwin', deviceName: 'Gamma', appVersion: 'test', remoteControlEnabled: true, remoteDesktopEnabled: false, busy: false, capabilities: [] }),
    createWebSocket: (url, headers) => new WebSocket(url, { headers }) as never,
  });
  controller.start();
  t.after(() => controller.stop());
  await until(() => controller.getStatus() === 'online');
  await controller.openLink('device-beta', {
    controllerName: 'Gamma',
    protocolVersion: 1,
    appVersion: 'test',
    capabilities: [],
  });

  const repliesBeforeClose = relay.invokeResultFramesFrom('device-beta').length;
  betaGate = createGate();
  const gammaCall = controller.invoke(
    'device-beta',
    { channel: TASK_MIGRATION_CHANNEL, args: [{ action: 'caps' }] },
    2_000,
  ).then(result => result, () => ({ ok: false as const }));
  await betaGate.entered;
  relay.inject('device-beta', 'device-gamma', { kind: 'link-close', payload: { reason: 'peer-closed' } });
  await until(() => betaAdmission!.signal.aborted);
  betaGate.release();
  betaGate = null;
  assert.equal((await gammaCall).ok, false);
  assert.equal(
    relay.invokeResultFramesFrom('device-beta')
      .slice(repliesBeforeClose)
      .some(frame => (frame.env.payload as InvokeResultPayload | undefined)?.ok === true),
    false,
  );

  await fs.writeFile(
    path.join(alphaProfileDir, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, revokedControllers: [], disabledControlDeviceIds: ['device-beta'] }),
    'utf8',
  );
  await assert.rejects(
    () => hostAlpha.invokeTaskMigration('device-beta', TASK_MIGRATION_CHANNEL, [{ action: 'caps' }], { preSend: () => {} }),
    /MIGRATION_ACCESS_REVOKED/,
  );

  const { host: hostDesktopOwned } = await createIsolatedHost(t, relay, 'device-desktop-owned', {
    settingsAuthority: 'desktop',
    requestTaskMigration: async () => ({ supported: true, deviceId: 'device-desktop-owned' }),
  });
  const missingEvidence = await hostBeta.invokeTaskMigration(
    'device-desktop-owned',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'caps' }],
    { preSend: () => {} },
  );
  assert.equal(missingEvidence.ok, false);
  assert.equal(missingEvidence.error.message, 'MIGRATION_ACCESS_REVOKED');
  assert.equal(hostDesktopOwned.getSelfDeviceId(), 'device-desktop-owned');
});

test('recovers invokeTaskMigration after peer shutdown sends link-close before any prior openLink', async t => {
  await setupOwnerScope(t, 'task-copy-peer-restart');
  const relay = await startLoopbackRelay(t);

  const { host: hostAlpha } = await createIsolatedHost(t, relay, 'device-alpha');
  let generation = 1;
  const { host: hostBeta1 } = await createIsolatedHost(t, relay, 'device-beta', {
    requestTaskMigration: async () => ({ supported: true, deviceId: 'device-beta', generation }),
  });

  const firstReply = await hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'caps' }],
    { preSend: () => {} },
  );
  assert.equal(firstReply.ok, true);
  assert.deepEqual(firstReply.result, { supported: true, deviceId: 'device-beta', generation: 1 });

  await hostBeta1.stop();
  await until(() => relay.frames.some(frame => frame.src === 'device-beta' && frame.env.kind === 'link-close'));

  generation = 2;
  await createIsolatedHost(t, relay, 'device-beta', {
    requestTaskMigration: async () => ({ supported: true, deviceId: 'device-beta', generation }),
  });

  const recoveredReply = await hostAlpha.invokeTaskMigration(
    'device-beta',
    TASK_MIGRATION_CHANNEL,
    [{ action: 'caps' }],
    { preSend: () => {} },
  );
  assert.equal(recoveredReply.ok, true);
  assert.deepEqual(recoveredReply.result, { supported: true, deviceId: 'device-beta', generation: 2 });
});
