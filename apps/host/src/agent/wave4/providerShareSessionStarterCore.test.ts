import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentSessionHandle, StartSessionOptions } from '@cindy/maker-core';
import { providerShareHostPeer } from '@cindy/device-link';
import { RemoteAgentPoller } from '../../../../desktop/src/main/remote-agent/controller/poller.js';
import { providerGroupMemberKey } from '../../../../desktop/src/shared/providerGroup.js';
import {
  createProviderShareSessionStarterCore,
  type ShareSessionDiagnostic,
  type ShareSessionOutboundPort,
  type ShareSessionRow,
  type ShareSessionTarget,
  type ShareSessionTransport,
} from './providerShareSessionStarterCore.js';

const SHARE_ID = 'share-1';
const DEVICE_ID = `share:${SHARE_ID}`;
const PROVIDER_ID = 'anthropic-shared';
const MEMBER_KEY = providerGroupMemberKey(DEVICE_ID, PROVIDER_ID);
const TARGET: ShareSessionTarget = {
  memberKey: MEMBER_KEY,
  providerId: PROVIDER_ID,
  agentDeviceId: DEVICE_ID,
  shareId: SHARE_ID,
};

function makeTransport(options: {
  shareId?: string;
  sessionId?: string;
  memberKey?: string;
  executorDeviceId?: string;
} = {}) {
  const shareId = options.shareId ?? SHARE_ID;
  const sessionId = options.sessionId ?? 's1';
  const executorDeviceId = options.executorDeviceId ?? 'exec-1';
  const controller = new AbortController();
  const listeners = new Set<(reason: Error) => void>();
  let released = false;
  let activeCheck: (() => boolean) | null = null;
  const invoke = async () => ({ ok: true });
  const poller = new RemoteAgentPoller(invoke);
  const transport: ShareSessionTransport = {
    runsOnOwner: false,
    shareId,
    sessionId,
    ...(options.memberKey ? { memberKey: options.memberKey } : {}),
    wirePeer: providerShareHostPeer(shareId, executorDeviceId),
    executorDeviceId,
    generation: 1,
    signal: controller.signal,
    invoke,
    poller,
    check() {
      if (released || controller.signal.aborted) {
        throw controller.signal.reason instanceof Error
          ? controller.signal.reason
          : new Error('[REMOTE_AGENT_UNAVAILABLE] transport closed');
      }
    },
    alive() {
      return !released && !controller.signal.aborted;
    },
    setActiveCheck(check) {
      activeCheck = check;
    },
    onInvalid(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    release() {
      if (released) return;
      released = true;
      if (!controller.signal.aborted) controller.abort(new Error('released'));
      listeners.clear();
    },
  };
  return {
    transport,
    isReleased: () => released,
    activeCheck: () => activeCheck,
    invalidate(closeReason?: string, message = 'invalidated') {
      const error = Object.assign(new Error(message), closeReason ? { closeReason } : {});
      if (!controller.signal.aborted) controller.abort(error);
      for (const listener of [...listeners]) listener(error);
    },
  };
}

function makeFakeHandle(model = 'claude-opus') {
  const closedWith: unknown[] = [];
  const detachedWith: unknown[] = [];
  const setModels: string[] = [];
  const handle: AgentSessionHandle = {
    id: 'native-1',
    agentKind: 'claude-code',
    model,
    async send() {},
    async steer() {},
    async abort() {},
    async close(opts) { closedWith.push(opts); },
    async detach(opts) { detachedWith.push(opts); },
    async setModel(next) { setModels.push(next); },
    async requiresModelSwitchRebuild() { return false; },
    events: () => ({ async *[Symbol.asyncIterator]() {} }),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
  };
  return { handle, closedWith, detachedWith, setModels };
}

function createFixture(options: { withOutbound?: boolean; codexPath?: string } = {}) {
  const state = {
    writable: true,
    ownerScope: 'owner-a',
    held: false,
    holdGeneration: 1,
    outboundDisposed: false,
    codexPath: options.codexPath,
    deviceStarts: 0,
    remoteStarts: 0,
    sessions: new Map<string, ShareSessionRow>([
      ['s1', { agentKind: 'cc', workspaceKind: 'project', workingDir: '/tmp/work', remoteHostId: null }],
    ]),
    bindings: new Map<string, { providerId: string; memberKey: string; groupDeviceId?: string | null }>(),
    acquired: [] as Array<{ shareId: string; sessionId: string; memberKey?: string }>,
    diagnostics: [] as ShareSessionDiagnostic[],
    nextTransport: null as ReturnType<typeof makeTransport> | null,
    nextHandle: null as ReturnType<typeof makeFakeHandle> | null,
    beforeStartResolve: null as null | (() => Promise<void> | void),
    startupSignals: [] as AbortSignal[],
  };
  const changeListeners = new Set<() => void>();
  const outbound: ShareSessionOutboundPort = {
    acquireTransport(input) {
      state.acquired.push(input);
      const made = state.nextTransport ?? makeTransport(input);
      state.nextTransport = made;
      return made.transport;
    },
    disposed: () => state.outboundDisposed,
  };
  const starter = createProviderShareSessionStarterCore({
    deviceStarter: async () => {
      state.deviceStarts++;
      return makeFakeHandle().handle;
    },
    ...(options.withOutbound === false ? {} : { shareOutbound: () => outbound }),
    writable: () => state.writable,
    ownerScope: () => state.ownerScope,
    held: () => state.held,
    holdGeneration: () => state.holdGeneration,
    changes: [listener => {
      changeListeners.add(listener);
      return () => { changeListeners.delete(listener); };
    }],
    readSession: id => state.sessions.get(id) ?? null,
    readProviderGroupBinding: id => state.bindings.get(id) ?? null,
    codexPath: () => state.codexPath,
    onDiagnostic: diag => state.diagnostics.push(diag),
    async startRemoteSession({ options: startOpts, startupSignal }) {
      state.remoteStarts++;
      state.startupSignals.push(startupSignal);
      await state.beforeStartResolve?.();
      const made = state.nextHandle ?? makeFakeHandle(startOpts.model);
      state.nextHandle = made;
      return made.handle;
    },
  });
  const baseOptions = (overrides: Partial<StartSessionOptions> = {}): StartSessionOptions => ({
    sessionId: 's1',
    workingDir: '/tmp/work',
    model: 'claude-opus',
    providerId: PROVIDER_ID,
    ...overrides,
  });
  return {
    state,
    starter,
    baseOptions,
    emitChange() {
      for (const listener of [...changeListeners]) listener();
    },
  };
}

test('canStartShare checks readiness synchronously without requiring authorization or matching session location', () => {
  const f = createFixture({ codexPath: '/usr/local/bin/codex' });
  assert.equal(f.starter.canStartShare(TARGET, 's1'), true);
  assert.equal(f.state.acquired.length, 0);

  f.state.sessions.set('s-pi', { agentKind: 'pi', workspaceKind: 'dialogue', workingDir: null, remoteHostId: null });
  assert.equal(f.starter.canStartShare(TARGET, 's-pi'), true);

  f.state.sessions.set('s-codex', { agentKind: 'codex', workspaceKind: 'project', workingDir: '/tmp/work', remoteHostId: null });
  assert.equal(f.starter.canStartShare(TARGET, 's-codex'), true);
  f.state.codexPath = undefined;
  assert.equal(f.starter.canStartShare(TARGET, 's-codex'), false);
  f.state.codexPath = '/usr/local/bin/codex';

  f.state.sessions.set('s-acp', { agentKind: 'acp', workspaceKind: 'project', workingDir: '/tmp/work', remoteHostId: null });
  assert.equal(f.starter.canStartShare(TARGET, 's-acp'), false);

  f.state.sessions.set('s-ssh', { agentKind: 'cc', workspaceKind: 'project', workingDir: '/tmp/work', remoteHostId: 'ssh-box' });
  assert.equal(f.starter.canStartShare(TARGET, 's-ssh'), false);

  f.state.sessions.set('s-empty-dir', { agentKind: 'cc', workspaceKind: 'project', workingDir: '', remoteHostId: null });
  assert.equal(f.starter.canStartShare(TARGET, 's-empty-dir'), false);

  assert.equal(f.starter.canStartShare(TARGET, 'missing'), false);
  assert.equal(f.starter.canStartShare({ ...TARGET, memberKey: 'share:share-1:other' }, 's1'), false);
  assert.equal(f.starter.canStartShare({ ...TARGET, agentDeviceId: 'plain-device' }, 's1'), false);
  assert.equal(f.starter.canStartShare({ ...TARGET, shareId: 'other-share' }, 's1'), false);

  f.state.held = true;
  assert.equal(f.starter.canStartShare(TARGET, 's1'), false);
  f.state.held = false;
  f.state.writable = false;
  assert.equal(f.starter.canStartShare(TARGET, 's1'), false);
  f.state.writable = true;
  f.state.outboundDisposed = true;
  assert.equal(f.starter.canStartShare(TARGET, 's1'), false);

  const unwired = createFixture({ withOutbound: false });
  assert.equal(unwired.starter.canStartShare(TARGET, 's1'), false);
});

test('non-share devices pass through unchanged; unwired share rejects without falling back', async () => {
  const unwired = createFixture({ withOutbound: false });
  await unwired.starter.startDeviceAgentSession({
    deviceId: 'own-mac',
    agentKind: 'claude-code',
    options: unwired.baseOptions(),
  });
  assert.equal(unwired.state.deviceStarts, 1);

  await assert.rejects(
    () => unwired.starter.startDeviceAgentSession({
      deviceId: DEVICE_ID,
      agentKind: 'claude-code',
      options: unwired.baseOptions(),
    }),
    /unavailable/,
  );
  assert.equal(unwired.state.deviceStarts, 1);
  assert.equal(unwired.state.remoteStarts, 0);
});

test('unified memberKey rule rejects missing providerId or mismatched group binding without fallback', async () => {
  const f = createFixture();
  await assert.rejects(
    () => f.starter.startDeviceAgentSession({
      deviceId: DEVICE_ID,
      agentKind: 'claude-code',
      options: f.baseOptions({ providerId: undefined }),
    }),
    /provider id/,
  );
  assert.equal(f.state.acquired.length, 0);

  f.state.bindings.set('s1', { providerId: 'group-1', memberKey: 'share:share-1:other-provider' });
  await assert.rejects(
    () => f.starter.startDeviceAgentSession({
      deviceId: DEVICE_ID,
      agentKind: 'claude-code',
      options: f.baseOptions(),
    }),
    /PERMISSION_DENIED/,
  );
  assert.equal(f.state.acquired.length, 0);
  assert.equal(f.state.deviceStarts, 0);

  f.state.bindings.set('s1', { providerId: 'group-1', memberKey: MEMBER_KEY });
  const handle = await f.starter.startDeviceAgentSession({
    deviceId: DEVICE_ID,
    agentKind: 'claude-code',
    options: f.baseOptions(),
  });
  assert.deepEqual(f.state.acquired, [{ shareId: SHARE_ID, sessionId: 's1', memberKey: MEMBER_KEY }]);
  assert.equal(await handle.requiresModelSwitchRebuild?.('claude-sonnet'), true);
  assert.equal(await handle.requiresModelSwitchRebuild?.('claude-opus'), false);
  await assert.rejects(() => handle.setModel!('claude-sonnet'), /bound to the current model/);
  await handle.setModel!('claude-opus');
  await handle.close({ reason: 'navigation' });
  assert.equal(f.state.nextTransport?.isReleased(), true);
});

test('invalidation and scope changes map to desktop-compatible sharedAccessEnd while keeping fine-grained diagnostics', async () => {
  const cases: Array<{
    name: string;
    trigger: (f: ReturnType<typeof createFixture>) => void;
    expectedAccessEnd: 'shared-grant-expired' | 'shared-permission-changed';
    expectedDetail: ShareSessionDiagnostic['detail'];
  }> = [
    {
      name: 'lease expired',
      trigger: f => f.state.nextTransport!.invalidate('shared-grant-expired', 'expired'),
      expectedAccessEnd: 'shared-grant-expired',
      expectedDetail: 'shared-grant-expired',
    },
    {
      name: 'executor changed',
      trigger: f => f.state.nextTransport!.invalidate('shared-executor-changed', 'moved'),
      expectedAccessEnd: 'shared-permission-changed',
      expectedDetail: 'shared-executor-changed',
    },
    {
      name: 'share revoked',
      trigger: f => f.state.nextTransport!.invalidate('share-access-changed', 'revoked'),
      expectedAccessEnd: 'shared-permission-changed',
      expectedDetail: 'share-access-changed',
    },
    {
      name: 'account changed',
      trigger: f => { f.state.ownerScope = 'owner-b'; f.emitChange(); },
      expectedAccessEnd: 'shared-permission-changed',
      expectedDetail: 'account-changed',
    },
    {
      name: 'profile held',
      trigger: f => { f.state.held = true; f.state.holdGeneration++; f.emitChange(); },
      expectedAccessEnd: 'shared-permission-changed',
      expectedDetail: 'profile-held',
    },
  ];

  for (const item of cases) {
    const f = createFixture();
    await f.starter.startDeviceAgentSession({
      deviceId: DEVICE_ID,
      agentKind: 'claude-code',
      options: f.baseOptions(),
    });
    item.trigger(f);
    const diag = f.starter.lastDiagnostic('s1');
    assert.ok(diag, item.name);
    assert.equal(diag.sharedAccessEnd, item.expectedAccessEnd, item.name);
    assert.equal(diag.detail, item.expectedDetail, item.name);
    assert.equal(f.state.nextTransport?.isReleased(), true, item.name);
    assert.deepEqual(f.state.nextHandle?.closedWith, [{
      reason: 'account-boundary',
      sharedAccessEnd: item.expectedAccessEnd,
    }], item.name);
  }
});

test('invalidation racing with startRemoteSession resolution closes the opened handle and rejects', async () => {
  const f = createFixture();
  f.state.beforeStartResolve = () => {
    f.state.nextTransport!.invalidate('shared-grant-expired', 'expired during start');
  };
  await assert.rejects(
    () => f.starter.startDeviceAgentSession({
      deviceId: DEVICE_ID,
      agentKind: 'claude-code',
      options: f.baseOptions(),
    }),
  );
  assert.equal(f.state.nextTransport?.isReleased(), true);
  assert.deepEqual(f.state.nextHandle?.closedWith, [{
    reason: 'account-boundary',
    sharedAccessEnd: 'shared-grant-expired',
  }]);
});

test('malformed share: deviceId rejects without falling back and pool leave releases transport and prunes peer pool', async () => {
  const f = createFixture();
  await assert.rejects(
    () => f.starter.startDeviceAgentSession({
      deviceId: 'share:',
      agentKind: 'claude-code',
      options: f.baseOptions(),
    }),
    /Invalid shared computer target/,
  );
  assert.equal(f.state.deviceStarts, 0);

  let leavePool: (() => void) | null = null;
  let capturedWirePeer = '';
  const fLeave = createProviderShareSessionStarterCore({
    deviceStarter: async () => makeFakeHandle().handle,
    shareOutbound: () => ({
      acquireTransport(input) {
        const made = makeTransport(input);
        f.state.nextTransport = made;
        capturedWirePeer = made.transport.wirePeer;
        return made.transport;
      },
    }),
    writable: () => true,
    readSession: () => ({ agentKind: 'cc', workspaceKind: 'project', workingDir: '/tmp/work' }),
    async startRemoteSession({ pool, options }) {
      leavePool = pool.add({
        occupiesSlot: () => true,
        isIdle: () => false,
        lastActivityAt: () => Date.now(),
        release: async () => false,
      });
      return makeFakeHandle(options.model).handle;
    },
  });
  await fLeave.startDeviceAgentSession({
    deviceId: DEVICE_ID,
    agentKind: 'claude-code',
    options: f.baseOptions(),
  });
  assert.ok(fLeave.poolForPeer(capturedWirePeer));
  assert.equal(f.state.nextTransport?.isReleased(), false);

  leavePool!();
  assert.equal(f.state.nextTransport?.isReleased(), true);
  assert.equal(fLeave.poolForPeer(capturedWirePeer), null);
});

test('stopping the task cancels a shared start, and so does losing access while it starts', async () => {
  for (const cause of ['task', 'access'] as const) {
    const f = createFixture();
    const stop = new AbortController();
    f.state.beforeStartResolve = () => {
      if (cause === 'task') stop.abort(new Error('stopped by the user'));
      else {
        f.state.ownerScope = 'owner-b';
        f.emitChange();
      }
      f.state.startupSignals[0]!.throwIfAborted();
    };
    await assert.rejects(f.starter.startDeviceAgentSession({
      deviceId: DEVICE_ID, agentKind: 'claude-code', options: f.baseOptions({ startupSignal: stop.signal }),
    }), cause === 'task' ? /stopped by the user/ : /account changed/);
    assert.equal(f.state.startupSignals[0]!.aborted, true);
    assert.equal(f.state.nextTransport!.isReleased(), true);
  }
});
