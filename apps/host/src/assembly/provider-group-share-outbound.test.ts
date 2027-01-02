import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import type { AgentEvent, AgentSessionHandle, UserMessage } from '@cindy/maker-core';
import { beginAppSessionBoundary } from '../../../desktop/src/main/appSessionState.js';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import type { ProviderGroupPickResult } from '../../../desktop/src/main/provider-group/router.js';
import { createRemoteAgentHost, type HostedStartInput } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import {
  providerGroupMemberKey,
  type ProviderGroupConfig,
  type ProviderGroupMember,
} from '../../../desktop/src/shared/providerGroup.js';
import { createProviderGroupDeviceDispatch } from '../agent/wave4/providerGroup/deviceDispatchCore.js';
import type { ProviderExecutionSources } from '../agent/wave4/providerGroup/executionCore.js';
import type { ProviderGroupShareAdmission } from '../agent/wave4/providerGroup/shareHandoffCore.js';
import { PROVIDER_SHARE_TASK_EXECUTOR_LIMITS } from '../agent/wave4/providerShareTaskExecutorCore.js';
import { LOCAL, owner as FIXTURE_OWNER, providerGroupFixture } from '../test-support/provider-group-fixture.js';
import {
  CROSS_SHARE,
  LEASE_MS,
  OWNER_DEVICE,
  SHARE,
  sharePeers,
} from '../test-support/share-executor-peers.js';
import { waitFor } from '../test-support/share-guest-outbound-owner.js';
import {
  createHostProviderGroupShareOutbound,
  HOST_PROVIDER_GROUP_SHARE_OUTBOUND_NOTES,
} from './provider-group-share-outbound.js';

const PROVIDER_ID = 'anthropic-shared';
const MODEL = 'claude-opus';
const RENEW_MS = 20 * 60_000;
const SESSION_ID = 's-local';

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

function shareMember(shareId: string): ProviderGroupMember {
  const agentDeviceId = `share:${shareId}`;
  return {
    ...LOCAL,
    key: providerGroupMemberKey(agentDeviceId, PROVIDER_ID),
    kind: 'share',
    agentDeviceId,
    providerId: PROVIDER_ID,
  } as unknown as ProviderGroupMember;
}

function shareTarget(shareId: string) {
  const agentDeviceId = `share:${shareId}`;
  return Object.freeze({
    memberKey: providerGroupMemberKey(agentDeviceId, PROVIDER_ID),
    providerId: PROVIDER_ID,
    agentDeviceId,
    shareId,
  });
}

function groupConfig(...shareIds: string[]): ProviderGroupConfig {
  return {
    strategy: 'order',
    autoSwitch: true,
    members: shareIds.map(shareMember),
  } as unknown as ProviderGroupConfig;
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

async function setupCombo(
  t: TestContext,
  options: {
    executorDevice?: string;
    extraExecutors?: readonly string[];
    locates?: boolean;
    holdFirstSend?: boolean;
  } = {},
) {
  const fixture = await providerGroupFixture(t);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'group-share-outbound-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'CLAUDE.md'), '# Joint Combo Guide\n');

  const dbSnapshot = getCurrentDbClientSnapshot()!;
  const updateSession = (patch: Partial<typeof sessions.$inferInsert>, id = SESSION_ID) => {
    dbSnapshot.client.drizzle.update(sessions).set(patch).where(eq(sessions.id, id)).run();
  };
  updateSession({
    status: 'active',
    agentKind: 'cc',
    model: MODEL,
    workingDir: workDir,
    workspaceKind: 'project',
    agentDeviceId: null,
    remoteHostId: null,
    sdkSessionId: null,
  });

  const executorDevice = options.executorDevice ?? 'exec-1';
  const p = sharePeers(t, {
    executorDevice,
    extraExecutors: options.extraExecutors,
    locates: options.locates ?? true,
  });

  const hostedRuns = new Map<string, {
    starts: Array<{ resumeSessionId?: string; model: string }>;
    sends: string[];
    closed: number;
    releaseHeldSend: (() => void) | null;
  }>();

  for (const deviceId of [OWNER_DEVICE, executorDevice, ...(options.extraExecutors ?? [])]) {
    const machine = p.machines.get(deviceId)!;
    const stats = {
      starts: [] as Array<{ resumeSessionId?: string; model: string }>,
      sends: [] as string[],
      closed: 0,
      releaseHeldSend: null as (() => void) | null,
    };
    hostedRuns.set(deviceId, stats);
    void machine.host.dispose();
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      async startHosted(input: HostedStartInput) {
        const resumeId = input.options.resumeSessionId;
        const nativeId = resumeId ?? `native-${deviceId}-${stats.starts.length + 1}`;
        stats.starts.push({ ...(resumeId ? { resumeSessionId: resumeId } : {}), model: input.options.model });
        const ev = queue();
        let running = false;
        return {
          id: nativeId,
          agentKind: input.kind,
          model: input.options.model,
          async send(message: UserMessage) {
            const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
            stats.sends.push(text);
            running = true;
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
          setInteractionResolver() {},
          isTurnRunning: () => running,
          async setPermissionMode() {},
          async setModel() {},
          async requiresModelSwitchRebuild() { return false; },
        } as AgentSessionHandle;
      },
      isControllerAuthorized: id => id === 'guest-peer-1' && p.ledger.guestAllowed,
      controllerTrust: () => 'guest',
      providerAccess: { resolve: async () => 'shared-provider', isAllowed: () => true },
      bindGuestProviderRoute: async () => ({ routeToken: 'route-token', modelIds: [MODEL], release: () => {} }),
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      directGuestExecution: {
        ownerScope: () => 'owner-scope',
        async locate(_controller: string, request: { sessionId: string }) {
          p.ledger.located.push(request.sessionId);
          await p.ledger.locateHook?.();
          const found = p.ledger.locations.get(request.sessionId);
          return found ? { deviceId: found } : null;
        },
        async allocate(_controller: string, request: { sessionId: string; preferredExecutorDeviceId?: string; op: string }) {
          if (deviceId !== OWNER_DEVICE) throw new Error('[REMOTE_AGENT_INVALID] only owner allocates');
          p.ledger.allocations.push({
            sessionId: request.sessionId,
            ...(request.preferredExecutorDeviceId ? { preferredExecutorDeviceId: request.preferredExecutorDeviceId } : {}),
          });
          await p.ledger.allocateHook?.(request);
          if (p.ledger.allocateFails > 0) {
            p.ledger.allocateFails--;
            throw new Error('[REMOTE_AGENT_UNAVAILABLE] owner busy');
          }
          if (p.ledger.ownerRuns) return null;
          const assigned = p.ledger.movedTo ?? p.ledger.locations.get(request.sessionId) ?? p.ledger.executorFor;
          p.ledger.locations.set(request.sessionId, assigned);
          const row = { generation: crypto.randomUUID(), deviceId: assigned };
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
    (machine as { host: typeof host }).host = host;
    t.after(() => host.dispose());
  }

  const state = {
    held: false,
    holdGeneration: 1,
    shareDirectoryPresent: true,
    deviceStarterCalls: 0,
    bindings: new Map<string, { providerId: string; memberKey: string; at: number }>(),
  };
  const extraChanges = new Set<() => void>();
  const emitChange = () => {
    for (const listener of [...extraChanges]) listener();
  };

  const combo = createHostProviderGroupShareOutbound({
    writable: () => p.share.writable,
    held: () => state.held,
    holdGeneration: () => state.holdGeneration,
    shareDirectory: () => (state.shareDirectoryPresent ? p.deps.shareDirectory() : null),
    link: () => p.deps.link(),
    sameRegion: p.deps.sameRegion,
    crossRegion: p.deps.crossRegion,
    changes: [
      ...p.deps.changes,
      listener => {
        extraChanges.add(listener);
        return () => { extraChanges.delete(listener); };
      },
    ],
    setTimer: p.deps.setTimer,
    now: p.deps.now,
    monotonic: p.deps.monotonic,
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
    readProviderGroupBinding: id => state.bindings.get(id) ?? null,
    rgPath: () => path.join(workDir, 'rg'),
    mcpProviders: [],
    prepareMcpBridge: async () => null,
    disabledSkillPaths: () => [],
  });
  t.after(() => combo.dispose());

  const admit = (shareId = SHARE, sessionId = SESSION_ID, model = MODEL, agentKind = 'cc') => combo.handoff.admit(
    { kind: 'member', member: shareMember(shareId), resolved: [] } as unknown as Extract<ProviderGroupPickResult, { kind: 'member' }>,
    { sessionId, agentKind, model, exclude: new Set(), controller: null },
  );

  const admitShare = (shareId = SHARE, sessionId = SESSION_ID) => {
    const admission = admit(shareId, sessionId);
    assert.equal(admission.kind, 'share');
    return admission as Extract<ProviderGroupShareAdmission, { kind: 'share' }>;
  };

  return {
    fixture,
    dbSnapshot,
    workDir,
    updateSession,
    p,
    hostedRuns,
    state,
    emitChange,
    combo,
    admit,
    admitShare,
  };
}

test('group share outbound composition stays dormant with zero production importers and lazy construction', () => {
  const root = path.join(import.meta.dirname, '..');
  const files = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-group-share-outbound|createHostProviderGroupShareOutbound|shareOutboundCore|createProviderGroupShareOutboundCore/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(files.sort(), [
    'agent/wave4/providerGroup/shareOutboundCore.ts',
    'assembly/provider-group-share-outbound.ts',
    'assembly/provider-share-guest-execution.ts',
  ].map(file => path.normalize(file)));
  for (const file of files) {
    assert.doesNotMatch(
      fs.readFileSync(path.join(root, file), 'utf8'),
      /setInterval|setTimeout|registerHost|hostIpcEntries|hostIpcDomains|REMOTE_AGENT_CHANNEL|device-link\.js'/,
    );
  }
  assert.match(HOST_PROVIDER_GROUP_SHARE_OUTBOUND_NOTES.dormant, /休眠/);

  const eager = () => { throw new Error('eager'); };
  assert.doesNotThrow(() => createHostProviderGroupShareOutbound({
    writable: eager,
    held: eager,
    holdGeneration: eager,
    ownerScope: eager,
    shareDirectory: eager,
    link: eager,
    sameRegion: eager,
    changes: [],
    deviceStarter: async () => { throw new Error('eager'); },
    readProviderGroupBinding: eager,
    rgPath: eager,
    mcpProviders: [],
    prepareMcpBridge: async () => null,
    disabledSkillPaths: eager,
  }));
});

test('same-region open, continue (standing lease + resume), and stop work through shared executor and D7 handoff/shareAccess ports', async t => {
  const h = await setupCombo(t);
  const d7Port: {
    readonly handoff: NonNullable<ProviderExecutionSources['shareHandoff']>;
    shareAccess(shareId: string): (() => void) | null;
  } = h.combo;

  const groupId = 'group-share-1';
  const dispatch = createProviderGroupDeviceDispatch({
    owner: () => FIXTURE_OWNER,
    held: () => h.state.held,
    holdGeneration: () => h.state.holdGeneration,
    link: () => ({ captureRemoteAgentAccess: () => { throw new Error('share must not use own device access'); } }),
    shareAccess: shareId => d7Port.shareAccess(shareId),
    readGroup: id => (id === groupId ? { id, ...groupConfig(SHARE) } as never : null),
    readBinding: id => h.state.bindings.get(id) ?? null,
    writeRoute: async (id, route) => {
      h.updateSession({ agentDeviceId: route.agentDeviceId }, id);
      return true;
    },
  });
  const guardedStarter = dispatch.guardStarter(h.combo.starter.startDeviceAgentSession);

  assert.deepEqual([...d7Port.handoff.unreachable(groupConfig(SHARE), { sessionId: SESSION_ID, agentKind: 'cc', model: MODEL })], []);
  const admission1 = h.admitShare(SHARE);
  assert.equal(await d7Port.handoff.handoff(SESSION_ID, admission1, () => {}, new AbortController().signal), true);
  assert.equal(d7Port.handoff.authorized(SESSION_ID, admission1).executorDeviceId, 'exec-1');
  assert.equal(h.combo.routeReady(shareTarget(SHARE), SESSION_ID, 'exec-1'), true);

  const reserved = await dispatch.reserveTarget(
    {
      sessionId: SESSION_ID,
      source: null,
      phase: 'first',
      row: { id: SESSION_ID, providerId: groupId, agentDeviceId: null, model: MODEL } as never,
      signal: new AbortController().signal,
      assertSessionCurrent() {},
      assertCallerCurrent() {},
      registerReplyCheck() {},
    },
    { providerId: PROVIDER_ID, agentDeviceId: `share:${SHARE}`, memberKey: shareTarget(SHARE).memberKey },
    () => {},
    { providerId: groupId, agentDeviceId: null },
  );
  assert.ok(reserved);
  await reserved.persistRoute(() => {});
  h.state.bindings.set(SESSION_ID, { providerId: groupId, memberKey: shareTarget(SHARE).memberKey, at: Date.now() });

  const handle1 = await dispatch.runReserved(SESSION_ID, () => guardedStarter({
    deviceId: `share:${SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
  }));
  const events1 = await collectTurn(handle1, 'same-region-turn-1');
  const nativeId = handle1.id;
  assert.ok(nativeId.startsWith('native-exec-1-'), nativeId);
  assert.ok(events1.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:same-region-turn-1'));
  h.updateSession({ sdkSessionId: nativeId });
  await handle1.close({ reason: 'navigation' });
  reserved.release();

  const admission2 = h.admitShare(SHARE);
  assert.equal(await d7Port.handoff.handoff(SESSION_ID, admission2, () => {}, new AbortController().signal), false);
  const reserved2 = await dispatch.reserveTarget(
    {
      sessionId: SESSION_ID,
      source: null,
      phase: 'continue',
      row: { id: SESSION_ID, providerId: PROVIDER_ID, agentDeviceId: `share:${SHARE}`, model: MODEL } as never,
      signal: new AbortController().signal,
      assertSessionCurrent() {},
      assertCallerCurrent() {},
      registerReplyCheck() {},
    },
    { providerId: PROVIDER_ID, agentDeviceId: `share:${SHARE}`, memberKey: shareTarget(SHARE).memberKey },
    () => {},
    { providerId: PROVIDER_ID, agentDeviceId: `share:${SHARE}` },
  );
  assert.ok(reserved2);
  await reserved2.persistRoute(() => {});
  const handle2 = await dispatch.runReserved(SESSION_ID, () => guardedStarter({
    deviceId: `share:${SHARE}`,
    agentKind: 'claude-code',
    options: {
      sessionId: SESSION_ID,
      workingDir: h.workDir,
      model: MODEL,
      providerId: PROVIDER_ID,
      resumeSessionId: nativeId,
    },
  }));
  const events2 = await collectTurn(handle2, 'same-region-turn-2');
  assert.equal(handle2.id, nativeId);
  assert.ok(events2.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:same-region-turn-2'));
  assert.equal(h.hostedRuns.get('exec-1')!.starts[1]?.resumeSessionId, nativeId);
  await handle2.close({ reason: 'navigation' });
  reserved2.release();

  await d7Port.handoff.release(SESSION_ID, admission2);
  assert.throws(() => d7Port.handoff.authorized(SESSION_ID, admission2), /no execution authorization/);
  assert.equal(h.p.ledger.slots.size, 0);
  assert.equal(h.p.wire.wrongRegion.length, 0);
  assert.deepEqual([...new Set(h.p.wire.writes.map(w => w.region))], ['same']);
  assert.equal(h.state.deviceStarterCalls, 0);
});

test('cross-region open, continue, and stop stay strictly on cross-region link with zero same-region writes', async t => {
  const h = await setupCombo(t);
  h.p.region.sameAvailable = false;

  const admission = h.admitShare(CROSS_SHARE);
  assert.equal(await h.combo.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal), true);
  h.updateSession({ agentDeviceId: `share:${CROSS_SHARE}` });

  const handle1 = await h.combo.starter.startDeviceAgentSession({
    deviceId: `share:${CROSS_SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  const events1 = await collectTurn(handle1, 'cross-turn-1');
  const nativeId = handle1.id;
  assert.ok(events1.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:cross-turn-1'));
  h.updateSession({ sdkSessionId: nativeId });
  await handle1.close({ reason: 'navigation' });

  const admission2 = h.admitShare(CROSS_SHARE);
  assert.equal(await h.combo.handoff.handoff(SESSION_ID, admission2, () => {}, new AbortController().signal), false);
  const handle2 = await h.combo.starter.startDeviceAgentSession({
    deviceId: `share:${CROSS_SHARE}`,
    agentKind: 'claude-code',
    options: {
      sessionId: SESSION_ID,
      workingDir: h.workDir,
      model: MODEL,
      providerId: PROVIDER_ID,
      resumeSessionId: nativeId,
    },
  });
  const events2 = await collectTurn(handle2, 'cross-turn-2');
  assert.ok(events2.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:cross-turn-2'));
  await handle2.close({ reason: 'navigation' });

  await h.combo.handoff.release(SESSION_ID, admission2);
  assert.equal(h.p.ledger.slots.size, 0);
  assert.deepEqual(h.p.wire.connects.filter(c => c.region === 'same'), []);
  assert.deepEqual(h.p.wire.writes.filter(w => w.region === 'same'), []);
  assert.deepEqual(h.p.wire.wrongRegion, []);
  assert.equal(h.state.deviceStarterCalls, 0);
});

test('a group member whose owner assigns no other computer starts and goes on at the owner computer, with no slot to return', async t => {
  const h = await setupCombo(t);
  h.p.ledger.ownerRuns = true;
  let resumeSessionId: string | undefined;
  for (const text of ['start', 'go on']) {
    const admission = h.admitShare(SHARE);
    await h.combo.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal);
    assert.equal(h.combo.handoff.authorized(SESSION_ID, admission).executorDeviceId, OWNER_DEVICE);
    const handle = await h.combo.starter.startDeviceAgentSession({
      deviceId: `share:${SHARE}`,
      agentKind: 'claude-code',
      options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID, resumeSessionId },
    });
    await collectTurn(handle, text);
    resumeSessionId = handle.id;
    h.updateSession({ sdkSessionId: resumeSessionId, agentDeviceId: `share:${SHARE}` });
    await handle.close();
    h.combo.handoff.leave(SESSION_ID);
  }
  assert.deepEqual([h.hostedRuns.get(OWNER_DEVICE)!.sends, h.hostedRuns.get('exec-1')!.sends], [['start', 'go on'], []]);
  assert.deepEqual([h.p.ledger.allocations.length, h.p.ledger.releases], [1, []]);
});

test('history or executor mismatch is refused before or during handoff, withdraws leaked slots, and stops mid-turn renewal move', async t => {
  await t.test('native history on local or another share is excluded before any connect', async st => {
    const h = await setupCombo(st);
    h.updateSession({ sdkSessionId: 'native-local-1', agentDeviceId: null });
    assert.equal(h.combo.routeReady(shareTarget(SHARE), SESSION_ID, null), false);
    assert.deepEqual(h.admit(SHARE), { kind: 'refused', reason: 'unreachable' });
    assert.deepEqual([...h.combo.handoff.unreachable(groupConfig(SHARE), { sessionId: SESSION_ID, agentKind: 'cc', model: MODEL })], [shareTarget(SHARE).memberKey]);

    h.updateSession({ sdkSessionId: 'native-other-1', agentDeviceId: `share:${CROSS_SHARE}` });
    assert.equal(h.combo.routeReady(shareTarget(SHARE), SESSION_ID, null), false);
    assert.deepEqual(h.admit(SHARE), { kind: 'refused', reason: 'unreachable' });
    assert.deepEqual(h.p.wire.connects, []);
  });

  await t.test('history on share whose owner returns a different executor refuses and withdraws slot', async st => {
    const h = await setupCombo(st, { extraExecutors: ['exec-2'] });
    h.updateSession({ sdkSessionId: 'native-exec-1-1', agentDeviceId: `share:${SHARE}` });

    h.p.ledger.locations.set(SESSION_ID, 'exec-1');
    h.p.ledger.movedTo = 'exec-2';
    const admissionMismatch = h.admitShare(SHARE);
    await assert.rejects(() => h.combo.handoff.handoff(SESSION_ID, admissionMismatch, () => {}, new AbortController().signal));
    assert.equal(h.p.ledger.slots.size, 0);

    h.p.ledger.movedTo = null;
    const admissionMidChange = h.admitShare(SHARE);
    h.p.ledger.allocateHook = async () => {
      h.updateSession({ sdkSessionId: 'native-mutated-2' });
    };
    await assert.rejects(
      () => h.combo.handoff.handoff(SESSION_ID, admissionMidChange, () => {}, new AbortController().signal),
      /conversation history/,
    );
    assert.equal(h.p.ledger.slots.size, 0);
    assert.equal(h.state.deviceStarterCalls, 0);
  });

  await t.test('mid-turn executor change at renewal ends the live turn without resend and voids authorization', async st => {
    const h = await setupCombo(st, { extraExecutors: ['exec-2'], holdFirstSend: true });
    const admission = h.admitShare(SHARE);
    await h.combo.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal);
    const handle = await h.combo.starter.startDeviceAgentSession({
      deviceId: `share:${SHARE}`,
      agentKind: 'claude-code',
      options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
    });
    const events: AgentEvent[] = [];
    const done = (async () => { for await (const e of handle.events()) events.push(e); })();
    const sending = handle.send({ type: 'user', content: 'in-flight-move' });
    void sending.catch(() => undefined);
    await waitFor(() => h.hostedRuns.get('exec-1')!.sends.length === 1, 'send reached exec-1');

    h.p.ledger.movedTo = 'exec-2';
    await h.p.advance(RENEW_MS);
    await done;
    await sending.catch(() => undefined);
    const terminal = events.find(e => e.type === 'error' && (e.data as { isTerminal?: boolean })?.isTerminal);
    assert.ok(terminal);
    assert.equal(h.combo.starter.lastDiagnostic(SESSION_ID)?.detail, 'shared-executor-changed');
    assert.throws(() => h.combo.handoff.authorized(SESSION_ID, admission));
    assert.equal(h.hostedRuns.get('exec-1')!.sends.length, 1);
  });
});

test('refusals never downgrade to local deviceStarter or owner host while non-share targets still delegate cleanly', async t => {
  const h = await setupCombo(t);

  await assert.rejects(
    () => h.combo.starter.startDeviceAgentSession({
      deviceId: `share:${SHARE}`,
      agentKind: 'claude-code',
      options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
    }),
    /no current executor/,
  );

  await assert.rejects(
    () => h.combo.starter.startDeviceAgentSession({
      deviceId: 'share:',
      agentKind: 'claude-code',
      options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
    }),
    /REMOTE_AGENT_INVALID/,
  );

  h.state.bindings.set(SESSION_ID, { providerId: 'g1', memberKey: 'share:other:anthropic', at: Date.now() });
  await assert.rejects(
    () => h.combo.starter.startDeviceAgentSession({
      deviceId: `share:${SHARE}`,
      agentKind: 'claude-code',
      options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
    }),
    /PERMISSION_DENIED/,
  );
  h.state.bindings.clear();

  h.updateSession({ remoteHostId: 'ssh-box' });
  assert.equal(h.combo.starter.canStartShare(shareTarget(SHARE), SESSION_ID), false);
  assert.deepEqual(h.admit(SHARE), { kind: 'refused', reason: 'unreachable' });
  h.updateSession({ remoteHostId: null, status: 'archived' });
  assert.equal(h.combo.starter.canStartShare(shareTarget(SHARE), SESSION_ID), false);
  assert.deepEqual(h.admit(SHARE), { kind: 'refused', reason: 'unreachable' });
  h.updateSession({ status: 'active' });

  const endBoundary = beginAppSessionBoundary();
  assert.equal(h.combo.starter.canStartShare(shareTarget(SHARE), SESSION_ID), false);
  assert.equal(h.combo.routeReady(shareTarget(SHARE), SESSION_ID, null), false);
  assert.deepEqual(h.admit(SHARE), { kind: 'refused', reason: 'unreachable' });
  endBoundary();

  setCurrentDbClient(h.dbSnapshot.client, 'other-account');
  assert.equal(h.combo.starter.canStartShare(shareTarget(SHARE), SESSION_ID), false);
  assert.equal(h.combo.shareAccess(SHARE), null);
  clearCurrentDbClient();
  setCurrentDbClient(h.dbSnapshot.client, FIXTURE_OWNER);

  h.state.shareDirectoryPresent = false;
  assert.equal(h.combo.shareAccess(SHARE), null);
  assert.deepEqual(h.admit(SHARE), { kind: 'refused', reason: 'unreachable' });
  h.state.shareDirectoryPresent = true;

  assert.equal(h.state.deviceStarterCalls, 0);
  assert.equal(h.hostedRuns.get(OWNER_DEVICE)!.starts.length, 0);

  const ownHandle = await h.combo.starter.startDeviceAgentSession({
    deviceId: 'own-mac',
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: 'anthropic' },
  });
  assert.equal(ownHandle.id, 'device-own-mac');
  assert.equal(h.state.deviceStarterCalls, 1);
  await ownHandle.close({ reason: 'navigation' });
});

test('hold withdrawal revokes mid-handoff (including hold -> unhold bounce), voids shareAccess, and stops live turn', async t => {
  await t.test('hold -> unhold bounce mid-handoff voids old generation and withdraws owner slot', async st => {
    const h = await setupCombo(st);
    const accessBefore = h.combo.shareAccess(SHARE);
    assert.ok(accessBefore);
    accessBefore();

    const admission = h.admitShare(SHARE);
    h.p.ledger.allocateHook = async () => {
      h.state.held = true;
      h.state.holdGeneration++;
      h.emitChange();
      h.state.held = false;
      h.emitChange();
    };
    await assert.rejects(
      () => h.combo.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal),
      /SHARE_UNAVAILABLE|UNAVAILABLE/,
    );
    assert.throws(accessBefore, /SHARE_UNAVAILABLE/);
    await waitFor(() => h.p.ledger.slots.size === 0, 'owner slot withdrawn after hold bounce');

    h.p.ledger.allocateHook = null;
    const freshAdmission = h.admitShare(SHARE);
    assert.equal(await h.combo.handoff.handoff(SESSION_ID, freshAdmission, () => {}, new AbortController().signal), true);
    assert.equal(h.combo.handoff.authorized(SESSION_ID, freshAdmission).executorDeviceId, 'exec-1');
  });

  await t.test('mid-turn profile hold stops live turn immediately and closes shareAccess/routeReady', async st => {
    const h = await setupCombo(st, { holdFirstSend: true });
    const access = h.combo.shareAccess(SHARE);
    assert.ok(access);
    const admission = h.admitShare(SHARE);
    await h.combo.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal);
    const handle = await h.combo.starter.startDeviceAgentSession({
      deviceId: `share:${SHARE}`,
      agentKind: 'claude-code',
      options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
    });
    const events: AgentEvent[] = [];
    const done = (async () => { for await (const e of handle.events()) events.push(e); })();
    const sending = handle.send({ type: 'user', content: 'in-flight-hold' });
    void sending.catch(() => undefined);
    await waitFor(() => h.hostedRuns.get('exec-1')!.sends.length === 1, 'send reached exec-1');

    h.state.held = true;
    h.state.holdGeneration++;
    h.emitChange();
    await done;
    await sending.catch(() => undefined);
    assert.equal(h.combo.starter.lastDiagnostic(SESSION_ID)?.detail, 'profile-held');
    assert.throws(access, /SHARE_UNAVAILABLE/);
    assert.throws(() => h.combo.handoff.authorized(SESSION_ID, admission));
    assert.equal(h.combo.starter.canStartShare(shareTarget(SHARE), SESSION_ID), false);
    assert.equal(h.combo.routeReady(shareTarget(SHARE), SESSION_ID, null), false);
    assert.equal(h.combo.shareAccess(SHARE), null);
    assert.deepEqual(h.admit(SHARE), { kind: 'refused', reason: 'unreachable' });
  });
});

test('old-generation late allocate arrival after hold/owner change is rejected without poisoning fresh generation', async t => {
  const h = await setupCombo(t);
  const oldAdmission = h.admitShare(SHARE);
  let oldEntered!: () => void;
  const entered = new Promise<void>(resolve => { oldEntered = resolve; });
  let releaseOldAllocate!: () => void;
  const oldGate = new Promise<void>(resolve => { releaseOldAllocate = resolve; });
  let intercepted = false;

  h.p.ledger.allocateHook = async () => {
    if (intercepted) return;
    intercepted = true;
    oldEntered();
    await oldGate;
  };

  const oldPending = h.combo.handoff.handoff(SESSION_ID, oldAdmission, () => {}, new AbortController().signal);
  await entered;

  h.state.held = true;
  h.state.holdGeneration++;
  h.emitChange();
  h.state.held = false;
  h.emitChange();

  releaseOldAllocate();
  await assert.rejects(() => oldPending);
  await waitFor(() => h.p.ledger.slots.size === 0, 'old-gen slot released');

  const freshAdmission = h.admitShare(SHARE);
  assert.equal(await h.combo.handoff.handoff(SESSION_ID, freshAdmission, () => {}, new AbortController().signal), true);
  const handle = await h.combo.starter.startDeviceAgentSession({
    deviceId: `share:${SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  const events = await collectTurn(handle, 'fresh-gen-turn');
  assert.ok(events.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:fresh-gen-turn'));

  const releasesBefore = h.p.ledger.releases.length;
  await h.combo.handoff.release(SESSION_ID, oldAdmission);
  assert.equal(h.p.ledger.releases.length, releasesBefore);
  assert.equal(h.combo.handoff.authorized(SESSION_ID, freshAdmission).executorDeviceId, 'exec-1');
  const events2 = await collectTurn(handle, 'still-alive-after-old-release');
  assert.ok(events2.some(e => e.type === 'text' && (e.data as { text?: string }).text === 'echo:exec-1:still-alive-after-old-release'));
  await handle.close({ reason: 'navigation' });
});

test('same-owner DB client epoch swap and beginAppSessionBoundary bounce invalidate shareAccess, standing lease, and live turn', async t => {
  await t.test('same-owner DB client epoch swap', async st => {
    const h = await setupCombo(st, { holdFirstSend: true });
    const access = h.combo.shareAccess(SHARE);
    assert.ok(access);
    const admission = h.admitShare(SHARE);
    await h.combo.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal);
    const handle = await h.combo.starter.startDeviceAgentSession({
      deviceId: `share:${SHARE}`,
      agentKind: 'claude-code',
      options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
    });
    const done = (async () => { for await (const _e of handle.events()) {} })();
    const sending = handle.send({ type: 'user', content: 'before-db-swap' });
    void sending.catch(() => undefined);
    await waitFor(() => h.hostedRuns.get('exec-1')!.sends.length === 1, 'send reached exec-1');

    setCurrentDbClient(h.dbSnapshot.client, FIXTURE_OWNER);
    await done;
    await sending.catch(() => undefined);
    assert.throws(access, /SHARE_UNAVAILABLE/);
    assert.throws(() => h.combo.handoff.authorized(SESSION_ID, admission));
    assert.equal(h.combo.starter.lastDiagnostic(SESSION_ID)?.detail, 'account-changed');
  });

  await t.test('beginAppSessionBoundary bounce invalidates pre-boundary shareAccess and live turn', async st => {
    const h = await setupCombo(st, { holdFirstSend: true });
    const access = h.combo.shareAccess(SHARE);
    assert.ok(access);
    const admission = h.admitShare(SHARE);
    await h.combo.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal);
    const handle = await h.combo.starter.startDeviceAgentSession({
      deviceId: `share:${SHARE}`,
      agentKind: 'claude-code',
      options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
    });
    const done = (async () => { for await (const _e of handle.events()) {} })();
    const sending = handle.send({ type: 'user', content: 'before-boundary-bounce' });
    void sending.catch(() => undefined);
    await waitFor(() => h.hostedRuns.get('exec-1')!.sends.length === 1, 'send reached exec-1');

    const endBoundary = beginAppSessionBoundary();
    endBoundary();
    await done;
    await sending.catch(() => undefined);
    assert.throws(access, /SHARE_UNAVAILABLE/);
    assert.throws(() => h.combo.handoff.authorized(SESSION_ID, admission));
    assert.equal(h.combo.starter.lastDiagnostic(SESSION_ID)?.detail, 'account-changed');
  });
});

test('in-flight handoff aborts its AbortSignal immediately on hold change without blocking fresh-generation handoff', async t => {
  const h = await setupCombo(t);
  const oldAdmission = h.admitShare(SHARE);
  let oldSignal!: AbortSignal;
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  h.p.wire.connectHook = async () => {};
  const origBeforeWrite = h.p.wire.beforeWrite;
  let trapped = false;
  h.p.wire.beforeWrite = async (req, target) => {
    await origBeforeWrite(req, target);
    if (!trapped && req.op === 'allocate') {
      trapped = true;
      entered();
      await new Promise<void>(resolve => {
        if (oldSignal.aborted) resolve();
        else oldSignal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
  };
  const callerAbort = new AbortController();
  const origConnect = h.p.deps.link()!.connect;
  const linkObj = h.p.deps.link()!;
  let capturedOnce = false;
  const wrappedLink = {
    ...linkObj,
    connect(target: Parameters<typeof origConnect>[0], signal: AbortSignal) {
      if (!capturedOnce) { capturedOnce = true; oldSignal = signal; }
      return origConnect(target, signal);
    },
  };
  const prevLink = h.p.deps.link;
  h.p.deps.link = () => wrappedLink;
  t.after(() => { h.p.deps.link = prevLink; });

  const oldPending = h.combo.handoff.handoff(SESSION_ID, oldAdmission, () => {}, callerAbort.signal);
  await enteredPromise;
  h.state.held = true;
  h.state.holdGeneration++;
  h.emitChange();
  h.state.held = false;
  h.emitChange();

  await assert.rejects(() => oldPending);
  assert.equal(oldSignal.aborted, true);
  assert.equal(callerAbort.signal.aborted, false);

  const freshAdmission = h.admitShare(SHARE);
  assert.equal(await h.combo.handoff.handoff(SESSION_ID, freshAdmission, () => {}, new AbortController().signal), true);
  assert.equal(h.combo.handoff.authorized(SESSION_ID, freshAdmission).executorDeviceId, 'exec-1');
});

test('dispose terminates live sessions, does not deadlock on late-arriving handoff, releases resources, and stays idempotent', async t => {
  const h = await setupCombo(t, { holdFirstSend: true });
  const admission = h.admitShare(SHARE);
  await h.combo.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal);
  const access = h.combo.shareAccess(SHARE);
  assert.ok(access);

  const handle = await h.combo.starter.startDeviceAgentSession({
    deviceId: `share:${SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  const events: AgentEvent[] = [];
  const done = (async () => { for await (const e of handle.events()) events.push(e); })();
  const sending = handle.send({ type: 'user', content: 'live-before-dispose' });
  void sending.catch(() => undefined);
  await waitFor(() => h.hostedRuns.get('exec-1')!.sends.length === 1, 'send reached exec-1');

  await h.combo.dispose();
  await h.combo.dispose();
  await done;
  await sending.catch(() => undefined);

  assert.equal(h.combo.disposed(), true);
  assert.ok(events.some(e => e.type === 'error' && (e.data as { isTerminal?: boolean })?.isTerminal));
  assert.equal(h.combo.starter.poolForPeer(h.p.peerOf('exec-1')), null);
  assert.equal(h.combo.starter.canStartShare(shareTarget(SHARE), SESSION_ID), false);
  assert.equal(h.combo.routeReady(shareTarget(SHARE), SESSION_ID, null), false);
  assert.equal(h.combo.shareAccess(SHARE), null);
  assert.throws(access, /SHARE_UNAVAILABLE/);
  assert.throws(() => h.combo.handoff.authorized(SESSION_ID, admission));
  assert.deepEqual(h.admit(SHARE), { kind: 'refused', reason: 'unreachable' });
  await assert.rejects(() => h.combo.starter.startDeviceAgentSession({
    deviceId: `share:${SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
  }));
  assert.equal(h.state.deviceStarterCalls, 0);
});

test('production teardown boundary before clearCurrentDbClient immediately aborts in-flight handoff and stops live session, while bare clear fails closed', async t => {
  const h = await setupCombo(t, { holdFirstSend: true });
  const liveAdmission = h.admitShare(SHARE);
  assert.equal(await h.combo.handoff.handoff(SESSION_ID, liveAdmission, () => {}, new AbortController().signal), true);
  const handle = await h.combo.starter.startDeviceAgentSession({
    deviceId: `share:${SHARE}`,
    agentKind: 'claude-code',
    options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
  });
  const events: AgentEvent[] = [];
  const done = (async () => { for await (const e of handle.events()) events.push(e); })();
  const sending = handle.send({ type: 'user', content: 'live-before-teardown-clear' });
  void sending.catch(() => undefined);
  await waitFor(() => h.hostedRuns.get('exec-1')!.sends.length === 1, 'live send reached exec-1');

  const secondSession = 's-teardown-inflight';
  const dbSnapshot = getCurrentDbClientSnapshot()!;
  dbSnapshot.client.drizzle.insert(sessions).values({
    id: secondSession,
    title: secondSession,
    status: 'active',
    agentKind: 'cc',
    model: MODEL,
    workspaceKind: 'project',
    workingDir: h.workDir,
    agentDeviceId: null,
    remoteHostId: null,
    sdkSessionId: null,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }).run();

  const inflightAdmission = h.admitShare(SHARE, secondSession);
  let entered!: () => void;
  const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
  let handoffSignal!: AbortSignal;
  const origBeforeWrite = h.p.wire.beforeWrite;
  let trapped = false;
  h.p.wire.beforeWrite = async (req, target) => {
    await origBeforeWrite(req, target);
    if (!trapped && req.op === 'allocate') {
      trapped = true;
      entered();
      await new Promise<void>(resolve => {
        if (handoffSignal.aborted) resolve();
        else handoffSignal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
  };
  const origConnect = h.p.deps.link()!.connect;
  const linkObj = h.p.deps.link()!;
  const wrappedLink = {
    ...linkObj,
    connect(target: Parameters<typeof origConnect>[0], signal: AbortSignal) {
      handoffSignal = signal;
      return origConnect(target, signal);
    },
  };
  const prevLink = h.p.deps.link;
  h.p.deps.link = () => wrappedLink;
  t.after(() => {
    h.p.deps.link = prevLink;
    h.p.wire.beforeWrite = origBeforeWrite;
  });

  const pendingHandoff = h.combo.handoff.handoff(secondSession, inflightAdmission, () => {}, new AbortController().signal);
  await enteredPromise;

  const finishBoundary = beginAppSessionBoundary();
  clearCurrentDbClient(dbSnapshot.client);
  await assert.rejects(() => pendingHandoff, /SHARE_UNAVAILABLE/);
  assert.equal(handoffSignal.aborted, true);
  await done;
  await sending.catch(() => undefined);
  assert.ok(events.some(e => e.type === 'error' && (e.data as { isTerminal?: boolean })?.isTerminal));

  finishBoundary();
  setCurrentDbClient(dbSnapshot.client, FIXTURE_OWNER);
  const restoredAccess = h.combo.shareAccess(SHARE);
  assert.ok(restoredAccess);
  restoredAccess();

  clearCurrentDbClient(dbSnapshot.client);
  assert.throws(restoredAccess, /SHARE_UNAVAILABLE/);
  assert.equal(h.combo.shareAccess(SHARE), null);
  assert.deepEqual(h.admit(SHARE), { kind: 'refused', reason: 'unreachable' });
  await assert.rejects(
    () => h.combo.handoff.handoff(secondSession, inflightAdmission, () => {}, new AbortController().signal),
    /SHARE_UNAVAILABLE/,
  );
});

test('dispose returns active owner slot exactly once on normal teardown, skips direct-release on hold/account change, refuses new work, and bounds hung release', async t => {
  await t.test('normal dispose sends direct-release exactly once, frees owner slot, refuses new admissions/sends, and ignores repeated dispose', async st => {
    const h = await setupCombo(st, { holdFirstSend: true });
    const admission = h.admitShare(SHARE);
    assert.equal(await h.combo.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal), true);
    assert.equal(h.p.ledger.slots.size, 1);

    const handle = await h.combo.starter.startDeviceAgentSession({
      deviceId: `share:${SHARE}`,
      agentKind: 'claude-code',
      options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
    });
    const done = (async () => { for await (const _e of handle.events()) {} })();
    const sending = handle.send({ type: 'user', content: 'live-before-normal-dispose' });
    void sending.catch(() => undefined);
    await waitFor(() => h.hostedRuns.get('exec-1')!.sends.length === 1, 'send reached exec-1');

    let releaseEntered!: () => void;
    const enteredRelease = new Promise<void>(resolve => { releaseEntered = resolve; });
    let allowReleaseReply!: () => void;
    const replyGate = new Promise<void>(resolve => { allowReleaseReply = resolve; });
    const origBeforeReply = h.p.wire.beforeReply;
    h.p.wire.beforeReply = async (req, target) => {
      await origBeforeReply(req, target);
      if (req.op === 'direct-release') {
        releaseEntered();
        await replyGate;
      }
    };
    st.after(() => { h.p.wire.beforeReply = origBeforeReply; });

    const firstDispose = h.combo.dispose();
    const secondDispose = h.combo.dispose();
    assert.equal(secondDispose, firstDispose);
    await Promise.race([enteredRelease, firstDispose]);

    assert.equal(h.combo.disposed(), true);
    assert.deepEqual(h.admit(SHARE), { kind: 'refused', reason: 'unreachable' });
    await assert.rejects(() => handle.send({ type: 'user', content: 'after-dispose-start' }));
    await assert.rejects(() => h.combo.starter.startDeviceAgentSession({
      deviceId: `share:${SHARE}`,
      agentKind: 'claude-code',
      options: { sessionId: SESSION_ID, workingDir: h.workDir, model: MODEL, providerId: PROVIDER_ID },
    }));

    allowReleaseReply();
    await firstDispose;
    await h.combo.dispose();
    await done;
    await sending.catch(() => undefined);

    assert.equal(h.p.writes('direct-release').length, 1);
    assert.equal(h.p.ledger.releases.length, 1);
    assert.equal(h.p.ledger.slots.size, 0);
  });

  await t.test('hold before dispose, hold bounce without change event, or mid-dispose hold before preSend sends zero direct-release', async st => {
    const hBefore = await setupCombo(st);
    const admBefore = hBefore.admitShare(SHARE);
    await hBefore.combo.handoff.handoff(SESSION_ID, admBefore, () => {}, new AbortController().signal);
    hBefore.state.held = true;
    hBefore.state.holdGeneration++;
    await hBefore.combo.dispose();
    assert.equal(hBefore.p.writes('direct-release').length, 0);
    assert.equal(hBefore.p.ledger.releases.length, 0);
    assert.equal(hBefore.p.ledger.slots.size, 1);

    const hBounce = await setupCombo(st);
    const admBounce = hBounce.admitShare(SHARE);
    await hBounce.combo.handoff.handoff(SESSION_ID, admBounce, () => {}, new AbortController().signal);
    hBounce.state.held = true;
    hBounce.state.holdGeneration++;
    hBounce.state.held = false;
    await hBounce.combo.dispose();
    assert.equal(hBounce.p.writes('direct-release').length, 0);
    assert.equal(hBounce.p.ledger.releases.length, 0);
    assert.equal(hBounce.p.ledger.slots.size, 1);

    const hMid = await setupCombo(st);
    const admMid = hMid.admitShare(SHARE);
    await hMid.combo.handoff.handoff(SESSION_ID, admMid, () => {}, new AbortController().signal);
    const origBeforeWrite = hMid.p.wire.beforeWrite;
    hMid.p.wire.beforeWrite = async (req, target) => {
      await origBeforeWrite(req, target);
      if (req.op === 'direct-release') {
        hMid.state.held = true;
        hMid.state.holdGeneration++;
      }
    };
    st.after(() => { hMid.p.wire.beforeWrite = origBeforeWrite; });
    await hMid.combo.dispose();
    assert.equal(hMid.p.writes('direct-release').length, 0);
    assert.equal(hMid.p.ledger.releases.length, 0);
    assert.equal(hMid.p.ledger.slots.size, 1);
  });

  await t.test('account switch before dispose or mid-dispose before preSend sends zero direct-release', async st => {
    const hBefore = await setupCombo(st);
    const admBefore = hBefore.admitShare(SHARE);
    await hBefore.combo.handoff.handoff(SESSION_ID, admBefore, () => {}, new AbortController().signal);
    setCurrentDbClient(hBefore.dbSnapshot.client, 'other-account');
    await hBefore.combo.dispose();
    assert.equal(hBefore.p.writes('direct-release').length, 0);
    assert.equal(hBefore.p.ledger.releases.length, 0);
    assert.equal(hBefore.p.ledger.slots.size, 1);

    const hMid = await setupCombo(st);
    const admMid = hMid.admitShare(SHARE);
    await hMid.combo.handoff.handoff(SESSION_ID, admMid, () => {}, new AbortController().signal);
    const origBeforeWrite = hMid.p.wire.beforeWrite;
    hMid.p.wire.beforeWrite = async (req, target) => {
      await origBeforeWrite(req, target);
      if (req.op === 'direct-release') {
        setCurrentDbClient(hMid.dbSnapshot.client, 'other-account');
      }
    };
    st.after(() => { hMid.p.wire.beforeWrite = origBeforeWrite; });
    await hMid.combo.dispose();
    assert.equal(hMid.p.writes('direct-release').length, 0);
    assert.equal(hMid.p.ledger.releases.length, 0);
    assert.equal(hMid.p.ledger.slots.size, 1);
  });

  await t.test('unresponsive owner during dispose settles on time at releaseTimeoutMs without hanging', async st => {
    const h = await setupCombo(st);
    const admission = h.admitShare(SHARE);
    await h.combo.handoff.handoff(SESSION_ID, admission, () => {}, new AbortController().signal);
    const origBeforeReply = h.p.wire.beforeReply;
    let releaseWritten!: () => void;
    const written = new Promise<void>(resolve => { releaseWritten = resolve; });
    h.p.wire.beforeReply = async (req, target) => {
      await origBeforeReply(req, target);
      if (req.op === 'direct-release') {
        releaseWritten();
        await new Promise<void>(() => {});
      }
    };
    st.after(() => { h.p.wire.beforeReply = origBeforeReply; });

    let settled = false;
    const disposing = h.combo.dispose().then(() => { settled = true; });
    await Promise.race([written, disposing]);
    assert.equal(h.p.writes('direct-release').length, 1);
    assert.equal(settled, false);

    await h.p.advance(PROVIDER_SHARE_TASK_EXECUTOR_LIMITS.releaseTimeoutMs - 1);
    assert.equal(settled, false);
    await h.p.advance(1);
    await disposing;
    assert.equal(settled, true);
  });
});
