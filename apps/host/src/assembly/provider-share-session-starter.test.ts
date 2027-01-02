import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import {
  MakerMemoryManager,
  USER_MEMORY_SCOPE_KEY,
  type AgentEvent,
  type AgentSessionHandle,
  type Logger,
  type PiExtraSpawnConfigContext,
  type UserMessage,
} from '@cindy/maker-core';
import { createRemoteAgentHost, type HostedStartInput } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { RemoteConnectionPool } from '../../../desktop/src/main/remote-agent/controller/connectionPool.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { providerGroupMemberKey } from '../../../desktop/src/shared/providerGroup.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createProviderGroupDeviceDispatch } from '../agent/wave4/providerGroup/deviceDispatchCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  CROSS_SHARE,
  LEASE_MS,
  OWNER_DEVICE,
  SHARE,
  sharePeers,
} from '../test-support/share-executor-peers.js';
import { waitFor } from '../test-support/share-guest-outbound-owner.js';
import { createHostShareExecutorOutbound } from './provider-share-executor-outbound.js';
import {
  createHostShareSessionStarter,
  HOST_SHARE_SESSION_STARTER_NOTES,
  type ShareSessionDiagnostic,
  type ShareSessionRow,
  type ShareSessionTarget,
} from './provider-share-session-starter.js';

const PROVIDER_ID = 'anthropic-shared';
const TASK = Object.freeze({ agentKind: 'claude-code' as const, model: 'claude-opus' });
const RENEW_MS = 20 * 60_000;

function queue() {
  const items: AgentEvent[] = [];
  let wake: (() => void) | null = null;
  let ended = false;
  return {
    push(event: AgentEvent) { items.push(event); wake?.(); wake = null; },
    end() { ended = true; wake?.(); wake = null; },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (items.length) { yield items.shift()!; continue; }
        if (ended) return;
        await new Promise<void>(resolve => { wake = resolve; });
      }
    },
  };
}

function decodeOpenPayload(
  request: { op: string; payload?: { json?: unknown; uploadId?: string; chunks?: number } },
  uploads: Map<string, string[]>,
): Record<string, unknown> | null {
  if (request.op !== 'open' || !request.payload) return null;
  if (request.payload.uploadId) {
    const parts = uploads.get(request.payload.uploadId)!.slice(0, request.payload.chunks);
    return JSON.parse(gunzipSync(Buffer.concat(parts.map(part => Buffer.from(part, 'base64')))).toString('utf8')) as Record<string, unknown>;
  }
  return (request.payload.json as Record<string, unknown>) ?? null;
}

function setupJoint(
  context: TestContext,
  options: {
    executorDevice?: string;
    extraExecutors?: string[];
    idleMinutes?: number;
    requestPermissionOnFirstSend?: boolean;
    holdFirstSend?: boolean;
    makerMemory?: () => MakerMemoryManager | undefined;
    canInheritProjectMemory?: (sessionId: string) => Promise<boolean>;
    skipCredentialConsent?: (shareId: string) => boolean;
    onPrepareMcp?: (ctx: PiExtraSpawnConfigContext) => void;
  } = {},
) {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'share-session-starter-')));
  const workDir = path.join(root, 'work');
  const appDataDir = path.join(root, 'appdata');
  const profileDir = path.join(root, 'profile');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(appDataDir, { recursive: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, '.env'), 'SECRET_TOKEN=never-upload\n');
  fs.writeFileSync(path.join(workDir, 'CLAUDE.md'), '# Project Guide\n');
  configureAppDataDir(appDataDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'owner-joint-1', mode: 'cloud' });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const executorDevice = options.executorDevice ?? 'exec-1';
  const p = sharePeers(t, { executorDevice, extraExecutors: options.extraExecutors });
  const hostedRuns = new Map<string, {
    starts: Array<{ resumeSessionId?: string; workingDir: string; model: string; groupAssigned: boolean }>;
    sends: Array<{ text: string; resumeSessionId?: string }>;
    permissionReplies: unknown[];
    closed: number;
    releaseHeldSend: (() => void) | null;
  }>();

  for (const deviceId of [OWNER_DEVICE, executorDevice, ...(options.extraExecutors ?? [])]) {
    const machine = p.machines.get(deviceId)!;
    const stats = {
      starts: [] as Array<{ resumeSessionId?: string; workingDir: string; model: string; groupAssigned: boolean }>,
      sends: [] as Array<{ text: string; resumeSessionId?: string }>,
      permissionReplies: [] as unknown[],
      closed: 0,
      releaseHeldSend: null as (() => void) | null,
    };
    hostedRuns.set(deviceId, stats);
    const oldHost = machine.host;
    void oldHost.dispose();
    const newHost = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      async startHosted(input: HostedStartInput) {
        const resumeId = input.options.resumeSessionId;
        const nativeId = resumeId ?? `native-${deviceId}-${stats.starts.length + 1}`;
        stats.starts.push({
          ...(resumeId ? { resumeSessionId: resumeId } : {}),
          workingDir: input.shadowDir,
          model: input.options.model,
          groupAssigned: input.requireGroupFastPolicy === true,
        });
        const ev = queue();
        let resolver: Parameters<AgentSessionHandle['setInteractionResolver']>[0] | null = null;
        let running = false;
        let firstSend = true;
        return {
          id: nativeId,
          agentKind: input.kind,
          model: input.options.model,
          async send(message: UserMessage) {
            const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
            stats.sends.push({ text, ...(resumeId ? { resumeSessionId: resumeId } : {}) });
            running = true;
            if (options.requestPermissionOnFirstSend && firstSend && resolver) {
              firstSend = false;
              const decision = await resolver({
                kind: 'permission',
                requestId: `perm-${stats.sends.length}`,
                toolName: 'Read',
                input: { file_path: path.join(input.shadowDir, 'CLAUDE.md') },
              });
              stats.permissionReplies.push(decision);
            }
            if (options.holdFirstSend && stats.sends.length === 1) {
              await new Promise<void>(resolve => { stats.releaseHeldSend = resolve; });
            }
            ev.push({ type: 'text', source: input.kind, data: { text: `echo:${deviceId}:${text}`, isFinal: true } });
            running = false;
            ev.push({ type: 'done', source: input.kind, data: {} });
          },
          async steer() {},
          async abort() { stats.releaseHeldSend?.(); },
          async close() { stats.closed++; stats.releaseHeldSend?.(); ev.end(); },
          events: () => ev,
          getUsageSnapshot: () => ({ tokenUsage: 10, contextTokens: 20, contextWindow: 1000, costUsd: 0 }),
          setInteractionResolver(next) { resolver = next; },
          isTurnRunning: () => running,
          async setPermissionMode() {},
          async setModel() {},
          async requiresModelSwitchRebuild() { return false; },
        } as AgentSessionHandle;
      },
      isControllerAuthorized: id => id === 'guest-peer-1' && p.ledger.guestAllowed,
      controllerTrust: () => 'guest',
      providerAccess: { resolve: async () => 'shared-provider', isAllowed: () => true },
      bindGuestProviderRoute: async () => ({ routeToken: 'route-token', modelIds: ['claude-opus'], release: () => {} }),
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      directGuestExecution: {
        ownerScope: () => 'owner-scope',
        async allocate(_controller: string, request: { sessionId: string; preferredExecutorDeviceId?: string; op: string }) {
          if (deviceId !== OWNER_DEVICE) throw new Error('[REMOTE_AGENT_INVALID] only the owner allocates');
          p.ledger.allocations.push({
            sessionId: request.sessionId,
            ...(request.preferredExecutorDeviceId ? { preferredExecutorDeviceId: request.preferredExecutorDeviceId } : {}),
          });
          await p.ledger.allocateHook?.(request);
          if (p.ledger.allocateFails > 0) {
            p.ledger.allocateFails--;
            throw new Error('[REMOTE_AGENT_UNAVAILABLE] the owner is busy');
          }
          if (p.ledger.ownerRuns) return null;
          const row = { generation: crypto.randomUUID(), deviceId: p.ledger.executorFor };
          const slot = p.ledger.slots.get(request.sessionId) ?? { latest: row.generation, active: [] };
          slot.active.push(row);
          slot.latest = row.generation;
          p.ledger.slots.set(request.sessionId, slot);
          return { deviceId: row.deviceId, generation: row.generation, leaseDurationMs: LEASE_MS };
        },
        status() {},
        async release(_controller: string, request: { sessionId: string; generation: string }) {
          p.ledger.releases.push({ sessionId: request.sessionId, generation: request.generation });
          const slot = p.ledger.slots.get(request.sessionId);
          if (slot?.latest !== request.generation) return;
          for (const row of slot.active) p.ledger.revoked.push({ sessionId: request.sessionId, generation: row.generation });
          p.ledger.slots.delete(request.sessionId);
        },
        async switch() { return {}; },
        sessionAllowed: (_controller: string, sessionId: string) => (p.ledger.ownerRuns && deviceId === OWNER_DEVICE)
          || p.ledger.slots.get(sessionId)?.active.some(row => row.deviceId === deviceId) === true,
        sessionDelegated: () => false,
        usage() {},
        async delegate() { return false; },
        forget: () => false,
      } as never,
      runsRoot: path.join(root, 'runs', deviceId),
    });
    (machine as { host: typeof newHost }).host = newHost;
    t.after(() => newHost.dispose());
  }

  const uploads = new Map<string, string[]>();
  const openPayloads: Record<string, unknown>[] = [];
  const origBeforeWrite = p.wire.beforeWrite;
  p.wire.beforeWrite = async (request, target) => {
    const raw = request as { op: string; uploadId?: string; index?: number; data?: string; payload?: { json?: unknown; uploadId?: string; chunks?: number } };
    if (raw.op === 'upload' && raw.uploadId && typeof raw.index === 'number' && typeof raw.data === 'string') {
      const parts = uploads.get(raw.uploadId) ?? [];
      parts[raw.index] = raw.data;
      uploads.set(raw.uploadId, parts);
    }
    const decoded = decodeOpenPayload(raw, uploads);
    if (decoded) openPayloads.push(decoded);
    await origBeforeWrite(request, target);
  };

  const sys = createHostShareExecutorOutbound(p.deps);
  t.after(() => sys.dispose());

  const state = {
    ownerScope: 'owner-joint-1',
    held: false,
    holdGeneration: 1,
    deviceStarterCalls: 0,
    poolNow: Date.now(),
    diagnostics: [] as ShareSessionDiagnostic[],
    sessions: new Map<string, ShareSessionRow>([
      ['s1', { agentKind: 'cc', workspaceKind: 'project', workingDir: workDir, remoteHostId: null }],
      ['s2', { agentKind: 'cc', workspaceKind: 'project', workingDir: workDir, remoteHostId: null }],
    ]),
    bindings: new Map<string, { providerId: string; memberKey: string; at: number }>(),
  };
  const extraChangeListeners = new Set<() => void>();
  const pools = new Map<string, RemoteConnectionPool>();
  const starter = createHostShareSessionStarter({
    deviceStarter: async input => {
      state.deviceStarterCalls++;
      const ev = queue();
      return {
        id: `device-${input.deviceId}`,
        agentKind: input.agentKind,
        model: input.options.model,
        async send() { ev.push({ type: 'done', source: 'claude-code', data: {} }); },
        async steer() {},
        async abort() {},
        async close() { ev.end(); },
        events: () => ev,
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        setInteractionResolver() {},
      };
    },
    shareOutbound: () => sys.outbound,
    writable: () => p.share.writable && !state.held,
    ownerScope: () => state.ownerScope,
    held: () => state.held,
    holdGeneration: () => state.holdGeneration,
    changes: [
      ...p.deps.changes,
      listener => {
        extraChangeListeners.add(listener);
        return () => { extraChangeListeners.delete(listener); };
      },
    ],
    readSession: id => state.sessions.get(id) ?? null,
    readProviderGroupBinding: id => state.bindings.get(id) ?? null,
    rgPath: () => path.join(workDir, 'rg'),
    mcpProviders: [],
    prepareMcpBridge: async (_providers, ctx) => {
      options.onPrepareMcp?.(ctx);
      return null;
    },
    ...(options.makerMemory ? { makerMemory: options.makerMemory } : {}),
    ...(options.canInheritProjectMemory ? { canInheritProjectMemory: options.canInheritProjectMemory } : {}),
    ...(options.skipCredentialConsent ? { skipCredentialConsent: options.skipCredentialConsent } : {}),
    disabledSkillPaths: () => [],
    createPool: (wirePeer, readCaps) => {
      const pool = new RemoteConnectionPool({
        readCaps,
        now: () => state.poolNow,
        ...(options.idleMinutes !== undefined ? { idleMinutes: () => options.idleMinutes! } : {}),
        checkMs: 60_000,
      });
      pools.set(wirePeer, pool);
      return pool;
    },
    onDiagnostic: diag => state.diagnostics.push(diag),
  });

  const targetForShare = (shareId = SHARE): ShareSessionTarget => {
    const agentDeviceId = `share:${shareId}`;
    return {
      memberKey: providerGroupMemberKey(agentDeviceId, PROVIDER_ID),
      providerId: PROVIDER_ID,
      agentDeviceId,
      shareId,
    };
  };

  const handoff = (sessionId = 's1', shareId = SHARE) =>
    sys.executor.handoff(sessionId, targetForShare(shareId), () => {}, new AbortController().signal, TASK);

  const emitExtraChange = () => {
    for (const listener of [...extraChangeListeners]) listener();
  };

  return {
    ...p,
    root,
    workDir,
    sys,
    starter,
    state,
    hostedRuns,
    openPayloads,
    pools,
    targetForShare,
    handoff,
    emitExtraChange,
  };
}

async function collectTurn(handle: AgentSessionHandle, text: string): Promise<AgentEvent[]> {
  const seen: AgentEvent[] = [];
  const done = (async () => {
    for await (const event of handle.events()) {
      seen.push(event);
      if (event.type === 'done' || (event.type === 'error' && (event.data as { isTerminal?: boolean })?.isTerminal)) {
        break;
      }
    }
  })();
  await handle.send({ type: 'user', content: text });
  await done;
  return seen;
}

test('share session starter stays dormant with zero production importers and no forbidden wiring', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support') &&
    /provider-share-session-starter|providerShareSessionStarterCore|createHostShareSessionStarter|createProviderShareSessionStarterCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(files.sort(), [
    'agent/wave4/providerGroup/shareOutboundCore.ts',
    'agent/wave4/providerShareSessionStarterCore.ts',
    'assembly/provider-group-share-outbound.ts',
    'assembly/provider-share-session-starter.ts',
  ].map(file => path.normalize(file)));
  for (const file of files) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(root, file), 'utf8'),
      /setInterval|registerHost|hostIpcEntries|hostIpcDomains|REMOTE_AGENT_CHANNEL|device-link\.js'/,
    );
  }
  assert.match(HOST_SHARE_SESSION_STARTER_NOTES.dormant, /零生产导入者/);
});

test('same-region share conversation runs end to end with reverse reply, resume on same executor, credential safety, and guardStarter wrapping', async t => {
  const h = setupJoint(t, { requestPermissionOnFirstSend: true });
  const target = h.targetForShare(SHARE);
  assert.equal(h.starter.canStartShare(target, 's1'), true);

  await assert.rejects(
    () => h.starter.startDeviceAgentSession({
      deviceId: target.agentDeviceId,
      agentKind: 'claude-code',
      options: { sessionId: 's1', workingDir: h.workDir, model: 'claude-opus', providerId: PROVIDER_ID },
    }),
    /no current executor/,
  );
  assert.equal(h.state.deviceStarterCalls, 0);
  assert.equal(h.wire.writes.length, 0);

  const dispatch = createProviderGroupDeviceDispatch({
    owner: () => 'owner-joint-1',
    held: () => false,
    holdGeneration: () => 1,
    link: () => ({ captureRemoteAgentAccess: () => () => {} }),
    readGroup: () => null,
    readBinding: () => null,
    writeRoute: async () => true,
  });
  const guarded = dispatch.guardStarter(h.starter.startDeviceAgentSession);

  await h.handoff('s1', SHARE);
  const handle1 = await guarded({
    deviceId: target.agentDeviceId,
    agentKind: 'claude-code',
    options: {
      sessionId: 's1',
      workingDir: h.workDir,
      model: 'claude-opus',
      providerId: PROVIDER_ID,
      makerMemoryEnabled: true,
      makerMemoryScopeKey: 'local-project-scope',
      makerMemoryIndexSnapshot: 'SECRET_LOCAL_MEMORY_INDEX',
      makerMemoryProjectDir: h.workDir,
      makerMemorySwitchOwned: true,
    },
  });
  handle1.setInteractionResolver(async () => ({ kind: 'permission', behavior: 'allow' }));
  const events1 = await collectTurn(handle1, 'hello-same-region');
  const nativeId = handle1.id;
  assert.ok(nativeId.startsWith('native-exec-1-'), nativeId);
  assert.ok(events1.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:hello-same-region'));
  assert.equal(h.hostedRuns.get('exec-1')!.permissionReplies.length, 1);
  assert.equal(h.hostedRuns.get(OWNER_DEVICE)!.starts.length, 0);
  assert.equal(h.state.deviceStarterCalls, 0);

  const openPayload = h.openPayloads[0]!;
  assert.equal(openPayload.groupAssigned, true);
  assert.equal(openPayload.acceptsNativeHistoryBackup, undefined);
  const openOpts = openPayload.options as Record<string, unknown>;
  assert.equal(openOpts.makerMemoryEnabled, false);
  assert.equal(openOpts.makerMemoryScopeKey, undefined);
  assert.equal(openOpts.makerMemoryIndexSnapshot, undefined);
  assert.equal(openOpts.makerMemoryProjectDir, undefined);
  assert.equal(openOpts.makerMemorySwitchOwned, undefined);
  const projectFiles = (openPayload.projectFiles as Array<{ path: string }>) ?? [];
  assert.equal(projectFiles.some(f => f.path.includes('.env')), false);
  await handle1.close({ reason: 'navigation' });
  assert.equal(h.starter.poolForPeer(h.peerOf('exec-1')), null);

  const handle2 = await guarded({
    deviceId: target.agentDeviceId,
    agentKind: 'claude-code',
    options: {
      sessionId: 's1',
      workingDir: h.workDir,
      model: 'claude-opus',
      providerId: PROVIDER_ID,
      resumeSessionId: nativeId,
    },
  });
  const events2 = await collectTurn(handle2, 'resume-turn-2');
  assert.equal(handle2.id, nativeId);
  assert.ok(events2.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:resume-turn-2'));
  assert.equal(h.hostedRuns.get('exec-1')!.starts[1]?.resumeSessionId, nativeId);
  await handle2.close({ reason: 'navigation' });
  await h.sys.executor.release('s1', target);

  const ownHandle = await guarded({
    deviceId: 'own-mac',
    agentKind: 'claude-code',
    options: { sessionId: 's-own', workingDir: h.workDir, model: 'claude-opus', providerId: 'anthropic' },
  });
  assert.equal(ownHandle.id, 'device-own-mac');
  assert.equal(h.state.deviceStarterCalls, 1);
  await ownHandle.close({ reason: 'navigation' });
});

test('a run on the owner computer leaves the owner group free to route it, unless a group here already assigned it', async t => {
  const h = setupJoint(t);
  h.ledger.ownerRuns = true;
  const target = h.targetForShare();
  const sent: unknown[] = [];
  for (const binding of [null, { providerId: 'group-1', memberKey: target.memberKey, at: 1 }]) {
    if (binding) h.state.bindings.set('s1', binding);
    await h.handoff();
    const handle = await h.starter.startDeviceAgentSession({
      deviceId: target.agentDeviceId, agentKind: 'claude-code',
      options: { sessionId: 's1', workingDir: h.workDir, model: TASK.model, providerId: PROVIDER_ID },
    });
    await collectTurn(handle, 'hello');
    sent.push(h.openPayloads.at(-1)!.groupAssigned);
    await handle.close();
  }
  assert.deepEqual(sent, [undefined, true]);
  assert.deepEqual(h.hostedRuns.get(OWNER_DEVICE)!.starts.map(start => start.groupAssigned), [false, true]);
  assert.equal(h.hostedRuns.get('exec-1')!.starts.length, 0);
  assert.deepEqual([h.ledger.allocations.length, h.ledger.releases], [1, []]);
});

test('cross-region share conversation runs end to end without same-region writes or fallback', async t => {
  const h = setupJoint(t);
  h.region.sameAvailable = false;
  const target = h.targetForShare(CROSS_SHARE);
  assert.equal(h.starter.canStartShare(target, 's1'), true);
  await h.handoff('s1', CROSS_SHARE);

  const handle = await h.starter.startDeviceAgentSession({
    deviceId: target.agentDeviceId,
    agentKind: 'claude-code',
    options: { sessionId: 's1', workingDir: h.workDir, model: 'claude-opus', providerId: PROVIDER_ID },
  });
  const events = await collectTurn(handle, 'hello-cross-region');
  const nativeId = handle.id;
  assert.ok(events.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:hello-cross-region'));
  await handle.close({ reason: 'navigation' });

  const resumed = await h.starter.startDeviceAgentSession({
    deviceId: target.agentDeviceId,
    agentKind: 'claude-code',
    options: {
      sessionId: 's1',
      workingDir: h.workDir,
      model: 'claude-opus',
      providerId: PROVIDER_ID,
      resumeSessionId: nativeId,
    },
  });
  const events2 = await collectTurn(resumed, 'cross-resume');
  assert.equal(resumed.id, nativeId);
  assert.ok(events2.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:cross-resume'));
  await resumed.close({ reason: 'navigation' });
  await h.sys.executor.release('s1', target);

  assert.deepEqual(h.wire.connects.filter(c => c.region === 'same'), []);
  assert.deepEqual(h.wire.writes.filter(w => w.region === 'same'), []);
  assert.deepEqual(h.wire.wrongRegion, []);
  assert.equal(h.hostedRuns.get(OWNER_DEVICE)!.starts.length, 0);
});

test('mid-turn account switch, profile hold, revoke, executor change, and lease expiry stop the turn with exact reasons and no resend', async t => {
  const cases: Array<{
    name: string;
    extraExecutors?: string[];
    trigger: (h: ReturnType<typeof setupJoint>) => Promise<void>;
    expectedCloseReason: 'shared-grant-expired' | 'shared-permission-changed';
    expectedDetail: ShareSessionDiagnostic['detail'];
  }> = [
    {
      name: 'account change',
      trigger: async h => { h.state.ownerScope = 'owner-joint-2'; h.emitExtraChange(); },
      expectedCloseReason: 'shared-permission-changed',
      expectedDetail: 'account-changed',
    },
    {
      name: 'profile hold',
      trigger: async h => { h.state.held = true; h.state.holdGeneration++; h.emitExtraChange(); },
      expectedCloseReason: 'shared-permission-changed',
      expectedDetail: 'profile-held',
    },
    {
      name: 'share revoked',
      trigger: async h => { h.share.epoch++; await h.changed(); },
      expectedCloseReason: 'shared-permission-changed',
      expectedDetail: 'share-access-changed',
    },
    {
      name: 'executor changed at renewal',
      extraExecutors: ['exec-2'],
      trigger: async h => {
        h.ledger.executorFor = 'exec-2';
        await h.advance(RENEW_MS);
      },
      expectedCloseReason: 'shared-permission-changed',
      expectedDetail: 'shared-executor-changed',
    },
    {
      name: 'lease expired',
      trigger: async h => {
        h.ledger.allocateFails = 1_000;
        await h.advance(RENEW_MS);
        await h.advance(LEASE_MS);
      },
      expectedCloseReason: 'shared-grant-expired',
      expectedDetail: 'shared-grant-expired',
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async st => {
      const h = setupJoint(st, { extraExecutors: item.extraExecutors, holdFirstSend: true });
      const target = h.targetForShare(SHARE);
      await h.handoff('s1', SHARE);
      const handle = await h.starter.startDeviceAgentSession({
        deviceId: target.agentDeviceId,
        agentKind: 'claude-code',
        options: { sessionId: 's1', workingDir: h.workDir, model: 'claude-opus', providerId: PROVIDER_ID },
      });
      const events: AgentEvent[] = [];
      const streamDone = (async () => {
        for await (const event of handle.events()) events.push(event);
      })();
      const sending = handle.send({ type: 'user', content: `in-flight-${item.name}` });
      void sending.catch(() => undefined);
      await waitFor(() => h.hostedRuns.get('exec-1')!.sends.length === 1, 'send reached executor');
      const sendWritesBefore = h.writes('call', 'send').length;

      await item.trigger(h);
      await streamDone;
      await sending.catch(() => undefined);
      const terminal = events.find(e => e.type === 'error' && (e.data as { isTerminal?: boolean })?.isTerminal);
      assert.ok(terminal, `expected terminal error for ${item.name}`);
      assert.equal((terminal.data as { remoteCloseReason?: string }).remoteCloseReason, item.expectedCloseReason);
      const diag = h.starter.lastDiagnostic('s1');
      assert.equal(diag?.sharedAccessEnd, item.expectedCloseReason);
      assert.equal(diag?.detail, item.expectedDetail);
      assert.equal(h.writes('call', 'send').length, sendWritesBefore);
      assert.equal(h.hostedRuns.get('exec-1')!.sends.length, 1);
    });
  }
});

test('idle pool-released conversation stops renewing its lease; next send re-verifies authorization and resumes if still valid or rejects once expired', async t => {
  await t.test('re-verifies and resumes on same computer before expiry', async st => {
    const h = setupJoint(st, { idleMinutes: 1 });
    const target = h.targetForShare(SHARE);
    await h.handoff('s1', SHARE);
    const handle = await h.starter.startDeviceAgentSession({
      deviceId: target.agentDeviceId,
      agentKind: 'claude-code',
      options: { sessionId: 's1', workingDir: h.workDir, model: 'claude-opus', providerId: PROVIDER_ID },
    });
    const events1 = await collectTurn(handle, 'before-idle');
    const nativeId = handle.id;
    assert.ok(events1.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:before-idle'));
    assert.equal(h.sys.outbound.active('s1', target.memberKey), true);

    const pool = h.pools.get(h.peerOf('exec-1'))!;
    pool.noteMaxRuns(1);
    h.state.poolNow += 2 * 60_000;
    const released = await pool.releaseForRetry({
      occupiesSlot: () => false,
      isIdle: () => false,
      lastActivityAt: () => h.state.poolNow,
      release: async () => false,
    });
    assert.equal(released, true);
    assert.equal(h.sys.outbound.active('s1', target.memberKey), false);

    await h.advance(RENEW_MS);
    await h.settle();
    assert.equal(h.ledger.allocations.length, 1);

    const events2 = await collectTurn(handle, 'after-idle-reconnect');
    assert.ok(events2.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:after-idle-reconnect'));
    assert.equal(h.hostedRuns.get('exec-1')!.starts[1]?.resumeSessionId, nativeId);
    assert.equal(h.sys.outbound.active('s1', target.memberKey), true);
    assert.equal(await handle.requiresModelSwitchRebuild?.('claude-sonnet'), true);
    await assert.rejects(() => handle.setModel!('claude-sonnet'), /bound to the current model/);
    await handle.close({ reason: 'navigation' });
    assert.equal(h.starter.poolForPeer(h.peerOf('exec-1')), null);
  });

  await t.test('expires without renewal when left idle past lease deadline and rejects next send', async st => {
    const h = setupJoint(st, { idleMinutes: 1 });
    const target = h.targetForShare(SHARE);
    await h.handoff('s1', SHARE);
    const handle = await h.starter.startDeviceAgentSession({
      deviceId: target.agentDeviceId,
      agentKind: 'claude-code',
      options: { sessionId: 's1', workingDir: h.workDir, model: 'claude-opus', providerId: PROVIDER_ID },
    });
    await collectTurn(handle, 'turn-before-expiry');
    const pool = h.pools.get(h.peerOf('exec-1'))!;
    pool.noteMaxRuns(1);
    h.state.poolNow += 2 * 60_000;
    assert.equal(await pool.releaseForRetry({
      occupiesSlot: () => false,
      isIdle: () => false,
      lastActivityAt: () => h.state.poolNow,
      release: async () => false,
    }), true);
    assert.equal(h.sys.outbound.active('s1', target.memberKey), false);

    await h.advance(RENEW_MS);
    await h.advance(LEASE_MS);
    assert.equal(h.ledger.allocations.length, 1);
    assert.equal(h.starter.lastDiagnostic('s1')?.detail, 'shared-grant-expired');
    await assert.rejects(() => handle.send({ type: 'user', content: 'after-expiry' }));
  });
});

test('brief executor disconnect ends the turn without resending, and the next turn resumes on the same computer while authorization holds', async t => {
  const h = setupJoint(t, { holdFirstSend: true });
  const target = h.targetForShare(SHARE);
  await h.handoff('s1', SHARE);
  const handle1 = await h.starter.startDeviceAgentSession({
    deviceId: target.agentDeviceId,
    agentKind: 'claude-code',
    options: { sessionId: 's1', workingDir: h.workDir, model: 'claude-opus', providerId: PROVIDER_ID },
  });
  const nativeId = handle1.id;
  const events1: AgentEvent[] = [];
  const stream1 = (async () => {
    for await (const event of handle1.events()) events1.push(event);
  })();
  const sending1 = handle1.send({ type: 'user', content: 'once-before-disconnect' });
  void sending1.catch(() => undefined);
  await waitFor(() => h.hostedRuns.get('exec-1')!.sends.length === 1, 'first send delivered');

  h.wire.rebuildOnConnect.add(h.peerOf('exec-1'));
  await h.advance(RENEW_MS);
  await stream1;
  await sending1.catch(() => undefined);
  const terminal = events1.find(e => e.type === 'error' && (e.data as { isTerminal?: boolean })?.isTerminal);
  assert.ok(terminal);
  assert.equal((terminal.data as { remoteCloseReason?: string }).remoteCloseReason, 'shared-permission-changed');
  assert.equal(h.starter.lastDiagnostic('s1')?.detail, 'share-access-changed');
  assert.equal(h.writes('call', 'send').length, 1);
  assert.equal(h.hostedRuns.get('exec-1')!.sends.length, 1);

  h.wire.rebuildOnConnect.clear();
  const renewedGrant = h.sys.executor.authorization('s1', target.memberKey);
  assert.ok(renewedGrant);
  assert.equal(renewedGrant.executorDeviceId, 'exec-1');

  const handle2 = await h.starter.startDeviceAgentSession({
    deviceId: target.agentDeviceId,
    agentKind: 'claude-code',
    options: {
      sessionId: 's1',
      workingDir: h.workDir,
      model: 'claude-opus',
      providerId: PROVIDER_ID,
      resumeSessionId: nativeId,
    },
  });
  const events2 = await collectTurn(handle2, 'continue-same-computer');
  assert.equal(handle2.id, nativeId);
  assert.ok(events2.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:continue-same-computer'));
  assert.equal(h.hostedRuns.get('exec-1')!.starts[1]?.resumeSessionId, nativeId);
  assert.equal(h.writes('call', 'send').length, 2);
  await handle2.close({ reason: 'navigation' });
});

test('trusted host share session enables project-only memory snapshot and enforces live trust gating', async t => {
  const memoryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-share-memory-'));
  const noopLogger: Logger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    fatal: () => {},
    child: () => noopLogger,
  };
  const memory = new MakerMemoryManager({
    basePath: memoryRoot,
    sqliteFactory: file => new Database(file),
    agents: {},
    logger: noopLogger,
    initialEnabled: true,
    ownerScopeKey: () => 'owner:host-test',
  });
  t.after(() => {
    memory.dispose();
    fs.rmSync(memoryRoot, { recursive: true, force: true });
  });
  let trusted = true;
  const checkedShareIds: string[] = [];
  const mcpContexts: PiExtraSpawnConfigContext[] = [];
  const h = setupJoint(t, {
    makerMemory: () => memory,
    canInheritProjectMemory: async () => true,
    skipCredentialConsent: shareId => {
      checkedShareIds.push(shareId);
      return trusted && shareId === SHARE;
    },
    onPrepareMcp: ctx => { mcpContexts.push(ctx); },
  });
  await (await memory.getStore(USER_MEMORY_SCOPE_KEY)).write({
    type: 'user',
    name: 'personal-secret',
    title: 'Personal Secret',
    description: 'Must stay on local computer',
    body: 'HOST_USER_CANARY',
  });
  await (await memory.getStore(h.workDir)).write({
    type: 'project',
    name: 'host-project-rule',
    title: 'Host Project Rule',
    description: 'Rule for shared host project',
    body: 'HOST_PROJECT_CANARY',
  });

  const target = h.targetForShare(SHARE);
  await h.handoff('s1', SHARE);
  const handle = await h.starter.startDeviceAgentSession({
    deviceId: target.agentDeviceId,
    agentKind: 'claude-code',
    options: {
      sessionId: 's1',
      workingDir: h.workDir,
      projectDir: h.workDir,
      workspaceKind: 'project',
      model: 'claude-opus',
      providerId: PROVIDER_ID,
      makerMemoryEnabled: true,
      makerMemoryIndexSnapshot: 'EXTERNAL_SNAPSHOT_MUST_BE_DISCARDED',
    },
  });
  assert.ok(checkedShareIds.includes(SHARE));
  const openOpts = h.openPayloads[0]!.options as Record<string, unknown>;
  assert.equal(openOpts.makerMemoryEnabled, true);
  assert.equal(typeof openOpts.makerMemoryIndexSnapshot, 'string');
  assert.ok(String(openOpts.makerMemoryIndexSnapshot).includes('[project_host-project-rule.md]'));
  assert.equal(String(openOpts.makerMemoryIndexSnapshot).includes('personal-secret'), false);
  assert.equal(String(openOpts.makerMemoryIndexSnapshot).includes('EXTERNAL_SNAPSHOT_MUST_BE_DISCARDED'), false);
  assert.equal(mcpContexts.length, 1);
  assert.equal(mcpContexts[0]!.memoryEnabled, true);
  assert.equal(mcpContexts[0]!.memoryProjectOnly, true);
  assert.equal(mcpContexts[0]!.isMemoryAccessAllowed?.(), true);
  trusted = false;
  assert.equal(mcpContexts[0]!.isMemoryAccessAllowed?.(), false);
  await handle.close({ reason: 'navigation' });

  trusted = true;
  const disabledHandle = await h.starter.startDeviceAgentSession({
    deviceId: target.agentDeviceId,
    agentKind: 'claude-code',
    options: {
      sessionId: 's1',
      workingDir: h.workDir,
      projectDir: h.workDir,
      workspaceKind: 'project',
      model: 'claude-opus',
      providerId: PROVIDER_ID,
      makerMemoryEnabled: false,
    },
  });
  const disabledOpenOpts = h.openPayloads[1]!.options as Record<string, unknown>;
  assert.equal(disabledOpenOpts.makerMemoryEnabled, false);
  await disabledHandle.close({ reason: 'navigation' });
});
