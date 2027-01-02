import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test, type TestContext } from 'node:test';
import { eq } from 'drizzle-orm';
import type { InvokeResultPayload } from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle } from '@cindy/maker-core';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, commitVolatileAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createAvailabilityPolicy } from '../../../desktop/src/main/device-link/providerShareAvailabilityPolicyCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { createProviderGroupBindings } from '../../../desktop/src/main/provider-group/bindings.js';
import { readProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { createProviderGroupStore } from '../../../desktop/src/main/provider-group/storeCore.js';
import { createRemoteAgentHost, type HostedStartInput } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostProviderGroupRuntime } from '../agent/provider-group-runtime.js';
import { createHostScheduleAgentStarter } from '../agent/scheduler-agent-starter.js';
import {
  createProviderExecutionCore, type ExecutionTurn, type ProviderExecutionPorts,
} from '../agent/wave4/providerGroup/executionCore.js';
import { PROVIDER_GROUP_DEVICE_DISPATCH_NOTES } from '../agent/wave4/providerGroup/deviceDispatchCore.js';
import type { ProviderGroupRebalancePlan } from '../agent/wave4/providerGroup/rebalanceCore.js';
import { bindModelGroupSession } from '../../../desktop/src/main/model-groups/sessionBindings.js';
import { writeModelGroupsConfig } from '../../../desktop/src/main/model-groups/store.js';
import { modelGroupCandidateKey } from '../../../desktop/src/shared/modelGroups.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { LOCAL, MINI, MINI_KEY, claude, claudeUsage, minicomputer } from '../test-support/provider-group-fixture.js';
import { createHostProviderGroupDeviceDispatch } from './provider-group-device-dispatch.js';

const CONTROLLER = 'group-controller';
const DESK = { ...MINI, key: 'device:desk:anthropic-9f8e7d6c', agentDeviceId: 'desk', providerId: 'anthropic-9f8e7d6c' };
const limited = { kind: 'not-started' as const, error: Object.assign(new Error('quota'), { sdkError: 'rate_limit' }) };
const week = (used: number) => ({ updatedAt: Date.now(), fiveHour: null, sevenDay: { utilization: used, resetsAt: (Date.now() + 86_400_000) / 1000 },
  scoped: [], rateLimitStatus: 'allowed', representativeClaim: null });

async function openProfile() {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'pg-device-dispatch-'));
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = dir;
  const profile = path.join(dir, 'CindyHost', process.env.CINDY_HOST_REGION || 'global'), source = path.join(dir, 'source');
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(source);
  const layout = hostRuntimeLayout(), vecPath = process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath;
  configureSqliteVecExtPath(vecPath);
  let held = () => false;
  const occupancy = await admitHostProfile(profile, layout.drizzleDir, {
    target: profile, importSource: source, assertCurrent() {},
    verifyRetirement: async root => ({ profile: root, inventory: 'complete', writerPids: [], telegram: 'closed', discord: 'unused', feishu: 'closed' }),
  }, () => held());
  const lease = occupancy.admission!;
  configureAppDataDir(dir);
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a', mode: 'cloud' });
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId: 'owner-a', isPackaged: false, drizzleDir: layout.drizzleDir, sqliteVecExtPath: vecPath });
  const db = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle });
  setCurrentDbClient(db, 'owner-a');
  return {
    db, dir, profile, lease, watch(check: () => boolean) { held = check; },
    async close() {
      if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
      else process.env.CINDY_HOST_APP_DATA_DIR = previous;
      commitVolatileAppSession('signed-out', null, true);
      clearCurrentDbClient();
      await db.dispose();
      opened.db.close();
      occupancy.release();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

let host: Awaited<ReturnType<typeof openProfile>>;
before(async () => { host = await openProfile(); });
after(async () => { await host?.close(); });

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

function hostedAgent(input: HostedStartInput, record: { sends: string[]; closed: string[] }): AgentSessionHandle {
  const events = queue();
  let running = false;
  return {
    id: 'hosted-' + record.closed.length + '-' + record.sends.length,
    agentKind: input.kind,
    model: input.options.model,
    async send(message) {
      const text = typeof message.content === 'string' ? message.content : JSON.stringify(message.content);
      record.sends.push(text);
      running = true;
      events.push({ type: 'text', data: { text: 'ran:' + text, isFinal: true }, source: input.kind });
      running = false;
      events.push({ type: 'done', data: {}, source: input.kind });
    },
    async steer() {},
    async abort() {},
    async close() { record.closed.push(input.hostSessionId); events.end(); },
    events: () => events,
    getUsageSnapshot: () => ({ tokenUsage: 1, contextTokens: 2, contextWindow: 3, costUsd: 0 }),
    setInteractionResolver() {},
    isTurnRunning: () => running,
    async setPermissionMode() {},
    async setModel() {},
  } as AgentSessionHandle;
}

async function fixture(t: TestContext, members: readonly (typeof LOCAL | typeof MINI)[] = [LOCAL, MINI], options: { moves?: boolean } = {}) {
  const id = 'turn-' + crypto.randomUUID(), ownerId = 'owner-' + id;
  configureHostOwner({ userDataDir: host.profile, ownerId, mode: 'cloud' });
  setCurrentDbClient(host.db, ownerId);
  const db = host.db.drizzle;
  const state = { held: false, generation: 0, authorized: true, epoch: 0, linkReplaced: false,
    duringStart: (() => {}) as () => void | Promise<void>, onCapture: (_peer: string) => {},
    localUsage: claudeUsage(10, 15) as object, miniUsage: null as object | null, plan: null as ProviderGroupRebalancePlan | null,
    relocations: [] as string[], relocateFails: false, relocateLate: false, land: () => {}, deskUsage: null as object | null,
    onWorker: (_peer: string, _name: string): void | Promise<void> => {} };
  host.watch(() => state.held);
  const workDir = path.join(host.dir, id);
  fs.mkdirSync(workDir);
  t.after(() => {
    host.watch(() => false);
    configureHostOwner({ userDataDir: host.profile, ownerId: 'owner-a', mode: 'cloud' });
    setCurrentDbClient(host.db, 'owner-a');
  });
  await db.insert(sessions).values({
    id, title: id, workingDir: workDir, status: 'active', createdAt: 1, updatedAt: 1, providerId: 'anthropic',
    agentKind: 'cc', model: 'claude-fable-5-2',
  });
  const groups = createProviderGroupStore(createAvailabilityPolicy(async () => assert.fail('unexpected share')));
  const storage = { groups, bindings: createProviderGroupBindings(groups) };
  await storage.groups.writeProviderGroup('anthropic', { members: [...members], autoSwitch: true });

  const hosted = { sends: [] as string[], closed: [] as string[], starts: [] as string[] };
  const remote = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
    isAgentAvailable: () => true,
    async startHosted(input) {
      hosted.starts.push(input.hostSessionId);
      await state.duringStart();
      return hostedAgent(input, hosted);
    },
    isControllerAuthorized: controller => controller === CONTROLLER && state.authorized,
    captureOwner: () => 'device-owner', isOwnerCurrent: () => true,
    runsRoot: path.join(workDir, '.runs'),
  });
  t.after(() => remote.dispose());

  const invokes: string[] = [];
  const link = {
    captureRemoteAgentAccess(peer: string) {
      state.onCapture(peer);
      const check = () => {
        if (!state.authorized || !['mini', 'desk'].includes(peer)) throw new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked');
      };
      return Object.assign(check, { assertDeliveryCurrent: check });
    },
    async invokeRemoteAgent(peer: string, _channel: string, args: unknown[], options?: { beforeDispatch?: () => void }) {
      options?.beforeDispatch?.();
      const request = JSON.parse(JSON.stringify(args[0])) as { op: string };
      invokes.push(peer + ':' + request.op);
      const result = await remote.handle(CONTROLLER, request);
      return { ok: true as const, result: JSON.parse(JSON.stringify(result ?? null)) };
    },
  };
  const replacement = { ...link };
  const currentLink = () => state.linkReplaced ? replacement : link;
  const worker = {
    async invokeRemoteWorker(peer: string, name: string, args: unknown[], check?: () => void) {
      check?.();
      await state.onWorker(peer, name);
      if (peer === 'mini' && name === 'maker:usage:claude-subscription' && state.miniUsage) {
        return { ok: true as const, result: { providerId: MINI.providerId, ...state.miniUsage } };
      }
      if (peer === 'mini') return minicomputer(name, args) as InvokeResultPayload;
      assert.equal(peer, 'desk');
      if (name === 'maker:provider:list') {
        return { ok: true as const, result: { providers: [{ ...claude(DESK.providerId), auth: { method: 'oauth', native: 'claude' }, remoteInvocationEnabled: true }] } };
      }
      if (name === 'maker:usage:claude-subscription' && args[0] === DESK.providerId) {
        return { ok: true as const, result: { providerId: DESK.providerId, ...(state.deskUsage ?? claudeUsage(60, 50)) } };
      }
      return minicomputer('maker:unknown') as InvokeResultPayload;
    },
    async listAccountDevices() {
      return { devices: ['mini', 'desk'].map(deviceId => ({ deviceId, name: deviceId, platform: 'darwin', appVersion: '9.9.9',
        lastSeenAt: new Date().toISOString(), online: true, busy: false, remoteControlEnabled: true, controlEnabled: true, isSelf: false })) };
    },
    getRemoteLinkCloseEpoch: () => state.epoch,
    onRemoteLinkClosed: () => () => {}, onRemotePushChannel: () => () => {},
  };

  const changes: string[] = [];
  const dispatch = createHostProviderGroupDeviceDispatch({
    link: currentLink, held: () => state.held, holdGeneration: () => state.generation, storage,
    routeChanged: (sessionId, route) => changes.push(sessionId + '>' + (route.agentDeviceId ?? 'local')),
  });
  const starterCalls: string[] = [];
  const realStarter = createHostScheduleAgentStarter({
    link: currentLink, readProviderGroupBinding: storage.bindings.readProviderGroupBinding,
    rgPath: () => path.join(workDir, 'rg'), mcpProviders: [], prepareMcpBridge: async () => null,
    disabledSkillPaths: () => [],
  });
  const starter = dispatch.guardStarter(async input => {
    starterCalls.push(input.deviceId);
    return realStarter(input);
  });

  const scheduling: ProviderExecutionPorts['scheduling'] = {
    onSubscriptionAccountsChanged: () => () => {},
    readSubscriptionPoolScheduling: async () => null,
    readSubscriptionPoolModelAvailability: async () => null,
    prepareGroup: async () => {},
    writeCooling() {},
  };
  const ports: ProviderExecutionPorts = {
    profileDir: host.profile, admission: () => host.lease, held: () => state.held,
    holdGeneration: () => state.generation, assertExclusiveWriter() {}, live: () => true,
    assertDeviceAuthorized() { assert.fail('local task has no controller'); },
    isMakerTurnRunning: () => false, isEligible: async () => true, storage, scheduling,
    locator: { resolveImplicitProvider: async () => null },
    rebalance: { plan: async () => state.plan, failed() {} },
    ...(options.moves ? {
      async relocate(sessionId: string, route: { providerId: string; agentDeviceId: string | null }, check: () => void) {
        check();
        state.relocations.push(`${route.providerId} ${route.agentDeviceId}`);
        if (state.relocateFails) throw new Error('relocation failed');
        if (state.relocateLate) {
          state.land = () => db.update(sessions).set({ providerId: route.providerId, agentDeviceId: route.agentDeviceId }).where(eq(sessions.id, sessionId)).run();
          throw new Error('relocation timed out');
        }
        db.update(sessions).set({ providerId: route.providerId, agentDeviceId: route.agentDeviceId }).where(eq(sessions.id, sessionId)).run();
        check();
      },
    } : {}),
    runtime: createHostProviderGroupRuntime({
      groups: storage.groups, listBindings: storage.bindings.listProviderGroupBindings, scheduling,
      pluginGroups: null, ownerKey: activeOwnerScopeKey, isBoundaryPending: isAppSessionBoundaryPending,
      deviceLink: () => worker, listLocalProviders: async () => [claude('anthropic')],
      localDeviceName: () => 'fixture', localAppVersion: () => '9.9.9', deviceLinkEndpoint: () => 'https://link.invalid',
      readSubscriptionPoolUsage: async () => undefined,
      usage: { localLoad: async () => new Map(), claude: async () => state.localUsage as ReturnType<typeof claudeUsage>, codex: async () => null, codexRateLimits: async () => null },
    }),
    reserveTarget: dispatch.reserveTarget,
    async acquireAccount() { return assert.fail('no mixed pool'); },
  };
  const core = createProviderExecutionCore(ports);
  t.after(core.close);
  const abort = new AbortController();
  const row = async () => (await readProviderGroupSessionRow(db, id))!;
  const turn: ExecutionTurn = {
    sessionId: id, source: getDeviceLinkInvokeContext(), phase: 'retry', signal: abort.signal, row: await row(),
    assertSessionCurrent() {}, assertCallerCurrent() {}, registerReplyCheck() {},
  };

  type RunRoute = { agentDeviceId: string | null; providerId: string };
  async function start(route: RunRoute, send: () => void, message = 'hello') {
    const handle = await starter({ deviceId: route.agentDeviceId!, agentKind: 'claude-code',
      options: { sessionId: id, workingDir: workDir, model: 'claude-fable-5-2', providerId: route.providerId } });
    try {
      const text: string[] = [];
      send();
      await handle.send({ type: 'user', content: message });
      for await (const event of handle.events()) {
        if (event.type === 'text') text.push(String((event.data as { text: string }).text));
        if (event.type === 'done') break;
      }
      return text;
    } finally {
      await handle.close({ reason: 'navigation' });
    }
  }
  const run = async (route: RunRoute, send: () => void, message = 'hello', inside: () => void | Promise<void> = () => {}) =>
    dispatch.runReserved(id, async () => { await inside(); return start(route, send, message); });
  const rawRow = () => db.select().from(sessions).where(eq(sessions.id, id)).get()!;
  return { id, db, state, hosted, invokes, starterCalls, starter, dispatch, core, turn, abort, row, rawRow, run, start, changes, storage, workDir };
}


const MINI_ROUTE = { providerId: MINI.providerId, agentDeviceId: 'mini', memberKey: MINI_KEY };
const DESK_ROUTE = { providerId: DESK.providerId, agentDeviceId: 'desk' };
const noop = () => {};
type Fixture = Awaited<ReturnType<typeof fixture>>;
const at = (f: Fixture) => ({ providerId: f.turn.row.providerId, agentDeviceId: f.turn.row.agentDeviceId });

async function reserved(f: Fixture, route = MINI_ROUTE) {
  const target = (await f.dispatch.reserveTarget(f.turn, route, noop, at(f)))!;
  await target.persistRoute(noop);
  return target;
}

test('dispatch assembly stays dormant: no production importer, channel or main wiring', () => {
  const root = path.join(import.meta.dirname, '..');
  const readers = fs.readdirSync(root, { recursive: true }).map(String).filter(file =>
    /\.[cm]?[jt]s$/.test(file) && !file.includes('.test.') && !file.startsWith('test-support')
    && /provider-group-device-dispatch|createProviderGroupDeviceDispatch|createHostProviderGroupDeviceDispatch/.test(
      fs.readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(readers.sort(), [
    'agent/wave4/providerGroup/deviceDispatchCore.ts',
    'assembly/provider-group-device-dispatch.ts',
    'assembly/provider-group-execution.ts',
  ].map(file => path.normalize(file)));
  assert.equal(HOST_IPC_ENTRIES.some(entry => /device-dispatch/.test(entry.channel)), false);
  assert.match(PROVIDER_GROUP_DEVICE_DISPATCH_NOTES.dormant, /休眠/);
});

test('a group turn that falls over to a member computer really runs there through the existing device starter', async t => {
  const f = await fixture(t);
  const attempts: string[] = [];
  const result = await f.core.execute(f.turn, async (route, send) => {
    attempts.push(route.memberKey!);
    if (route.memberKey === 'local') return limited;
    assert.equal(f.dispatch.admitsDevice(f.id, 'mini'), false);
    assert.deepEqual(f.dispatch.reserved(f.id), MINI_ROUTE);
    return { kind: 'completed' as const, result: await f.run(route, send, 'hello', () => {
      assert.equal(f.dispatch.admitsDevice(f.id, 'mini'), true);
      assert.equal(f.dispatch.admitsDevice(f.id, 'desk'), false);
      assert.equal(f.dispatch.admitsDevice('another-task', 'mini'), false);
    }) };
  });
  assert.deepEqual(attempts, ['local', MINI_KEY]);
  assert.deepEqual(result, ['ran:hello']);
  assert.equal(f.hosted.starts.length, 1);
  assert.deepEqual(f.hosted.sends, ['hello']);
  assert.deepEqual(f.starterCalls, ['mini']);
  assert.ok(f.invokes.length > 0 && f.invokes.every(entry => entry.startsWith('mini:')));
  assert.ok(f.invokes.includes('mini:open'));
  const stored = await f.row();
  assert.equal(stored.agentDeviceId, 'mini');
  assert.equal(stored.providerId, MINI.providerId);
  assert.deepEqual(f.changes, [f.id + '>mini']);
  assert.equal(f.storage.bindings.readProviderGroupBinding(f.id)?.memberKey, MINI_KEY);
  assert.equal(f.dispatch.reserved(f.id), null);
  assert.equal(f.dispatch.admitsDevice(f.id, 'mini'), false);
  await assert.rejects(f.start(MINI_ROUTE, noop, 'late'), /different computer/);
  assert.throws(() => f.dispatch.runReserved(f.id, noop), /no route ready/);
  assert.deepEqual(f.starterCalls, ['mini']);
  assert.deepEqual(f.hosted.sends, ['hello']);
});

test('only a device member of this group can be reserved; arbitrary computers stay refused', async t => {
  const f = await fixture(t);
  const cases = [
    { providerId: DESK.providerId, agentDeviceId: 'desk', memberKey: DESK.key },
    { providerId: MINI.providerId, agentDeviceId: 'desk', memberKey: MINI_KEY },
    { providerId: 'anthropic', agentDeviceId: 'mini', memberKey: MINI_KEY },
    { providerId: MINI.providerId, agentDeviceId: 'mini' },
    { providerId: MINI.providerId, agentDeviceId: 'mini', memberKey: 'local' },
    { providerId: MINI.providerId, agentDeviceId: '../mini', memberKey: MINI_KEY },
    { providerId: MINI.providerId, agentDeviceId: null, memberKey: MINI_KEY },
    { providerId: 'anthropic', agentDeviceId: null, memberKey: 'device:ghost:anthropic' },
    { providerId: MINI.providerId, agentDeviceId: null, memberKey: 'local' },
  ];
  for (const route of cases) {
    await assert.rejects(f.dispatch.reserveTarget(f.turn, route, noop, at(f)), /PERMISSION_DENIED/, JSON.stringify(route));
    assert.equal(f.dispatch.reserved(f.id), null);
  }
  const ungrouped = { ...f.turn, row: { ...f.turn.row, providerId: 'openai' } };
  await assert.rejects(f.dispatch.reserveTarget(ungrouped, MINI_ROUTE, noop, at(f)), /PERMISSION_DENIED/);
  f.state.held = true;
  assert.equal(await f.dispatch.reserveTarget(f.turn, MINI_ROUTE, noop, at(f)), null);
  f.state.held = false;
  assert.equal(f.dispatch.reserved(f.id), null);
  assert.deepEqual(f.changes, []);
  const target = await reserved(f);
  await assert.rejects(f.run({ agentDeviceId: 'desk', providerId: MINI.providerId }, noop), /different computer/);
  await assert.rejects(f.run({ agentDeviceId: 'mini', providerId: 'anthropic' }, noop), /different computer/);
  assert.equal(f.dispatch.runReserved(f.id, () => f.dispatch.admitsDevice(f.id, 'desk')), false);
  assert.deepEqual(f.starterCalls, []);
  assert.deepEqual(f.hosted.starts, []);
  target.release();
});

test('sessions that never had a group device reservation keep the existing scheduled device start', async t => {
  const f = await fixture(t);
  const other = 'scheduled-' + crypto.randomUUID();
  const handle = await f.starter({ deviceId: 'desk', agentKind: 'claude-code',
    options: { sessionId: other, workingDir: f.workDir, model: 'claude-fable-5-2' } });
  await handle.send({ type: 'user', content: 'scheduled' });
  await handle.close({ reason: 'navigation' });
  assert.deepEqual(f.starterCalls, ['desk']);
  assert.deepEqual(f.hosted.sends, ['scheduled']);
  assert.equal(f.dispatch.admitsDevice(other, 'desk'), false);
});

test('outside the reserving turn nobody is admitted and the single start cannot be taken', async t => {
  const f = await fixture(t);
  const target = await reserved(f);
  assert.equal(f.dispatch.admitsDevice(f.id, 'mini'), false);
  await assert.rejects(f.start(MINI_ROUTE, noop, 'intruder'), /different computer/);
  const outside = await new Promise<boolean>(resolve => setImmediate(() => resolve(f.dispatch.admitsDevice(f.id, 'mini'))));
  assert.equal(outside, false);
  assert.deepEqual(f.starterCalls, []);
  assert.deepEqual(await f.run(MINI_ROUTE, noop), ['ran:hello']);
  assert.deepEqual(f.hosted.sends, ['hello']);
  target.release();
});

test('a task that left its group starts on the computer its user picked, while one still in the group stays fenced', async t => {
  const f = await fixture(t);
  await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: MINI_KEY }, Date.now(), host.lease.assertCurrent);
  const target = await reserved(f);
  assert.deepEqual(await f.run(MINI_ROUTE, noop), ['ran:hello']);
  await f.storage.bindings.writeProviderGroupBinding(f.id, null, Date.now(), host.lease.assertCurrent);
  await assert.rejects(f.start(DESK_ROUTE, noop), /different computer/, 'the turn still holds its reservation');
  target.release();
  await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: MINI_KEY }, Date.now(), host.lease.assertCurrent);
  await assert.rejects(f.start(DESK_ROUTE, noop), /different computer/, 'the task is still in its group');
  await f.storage.bindings.writeProviderGroupBinding(f.id, null, Date.now(), host.lease.assertCurrent);
  assert.deepEqual(await f.start(DESK_ROUTE, noop, 'picked'), ['ran:picked']);
  assert.deepEqual(f.starterCalls, ['mini', 'desk']);
});

test('one live reservation per task; duplicate reserve, second start and late start are refused', async t => {
  const f = await fixture(t);
  const target = (await f.dispatch.reserveTarget(f.turn, MINI_ROUTE, noop, at(f)))!;
  assert.equal(await f.dispatch.reserveTarget(f.turn, MINI_ROUTE, noop, at(f)), null);
  assert.throws(() => f.dispatch.runReserved(f.id, noop), /no route ready/);
  await target.persistRoute(noop);
  assert.deepEqual(await f.run(MINI_ROUTE, noop), ['ran:hello']);
  await assert.rejects(f.run(MINI_ROUTE, noop), /already started/);
  assert.deepEqual(f.starterCalls, ['mini']);
  target.release();
  target.release();
  assert.throws(() => target.assertCurrent(), /released/);
  await assert.rejects(target.persistRoute(noop), /released/);
  await assert.rejects(f.start(MINI_ROUTE, noop), /different computer/);
  assert.deepEqual(f.starterCalls, ['mini']);
  const next = (await f.dispatch.reserveTarget(f.turn, MINI_ROUTE, noop, at(f)))!;
  target.release();
  assert.deepEqual(f.dispatch.reserved(f.id), MINI_ROUTE);
  next.release();
  assert.deepEqual(f.hosted.sends, ['hello']);
});

const LOSSES = {
  hold: (s: Fixture['state']) => { s.held = true; },
  generation: (s: Fixture['state']) => { s.generation++; },
  owner: () => configureHostOwner({ userDataDir: host.profile, ownerId: 'someone-else', mode: 'cloud' }),
  link: (s: Fixture['state']) => { s.linkReplaced = true; },
  revoke: (s: Fixture['state']) => { s.authorized = false; },
} as const;

for (const [name, lose] of Object.entries(LOSSES)) {
  test(`losing authority (${name}) while the remote run starts closes it before any send`, async t => {
    const f = await fixture(t);
    const target = await reserved(f);
    f.state.duringStart = () => lose(f.state);
    let sent = false;
    await assert.rejects(f.run(MINI_ROUTE, () => { sent = true; }), name === 'revoke' ? /revoked|REMOTE_AGENT|PERMISSION/ : /PERMISSION_DENIED/);
    assert.equal(sent, false);
    assert.deepEqual(f.hosted.sends, []);
    assert.equal(f.hosted.starts.length, 1);
    if (name !== 'revoke') assert.deepEqual(f.hosted.closed, f.hosted.starts);
    assert.throws(() => target.assertCurrent());
    target.release();
  });

  test(`losing authority (${name}) after the route write refuses the remote start outright`, async t => {
    const f = await fixture(t);
    const target = await reserved(f);
    f.dispatch.runReserved(f.id, () => {
      lose(f.state);
      assert.throws(() => f.dispatch.admitsDevice(f.id, 'mini'), /PERMISSION_DENIED|revoked/);
    });
    let entered = false;
    assert.throws(() => f.dispatch.runReserved(f.id, () => { entered = true; }), /PERMISSION_DENIED|revoked/);
    assert.equal(entered, false);
    await assert.rejects(f.run(MINI_ROUTE, noop), /PERMISSION_DENIED|revoked/);
    await assert.rejects(f.run(MINI_ROUTE, noop, 'hello', () => lose(f.state)), /PERMISSION_DENIED|revoked/);
    assert.deepEqual(f.starterCalls, []);
    assert.deepEqual(f.invokes, []);
    target.release();
  });

  test(`losing authority (${name}) before the route write leaves the task row untouched`, async t => {
    const f = await fixture(t);
    const target = (await f.dispatch.reserveTarget(f.turn, MINI_ROUTE, noop, at(f)))!;
    lose(f.state);
    await assert.rejects(target.persistRoute(noop));
    configureHostOwner({ userDataDir: host.profile, ownerId: 'owner-' + f.id, mode: 'cloud' });
    const stored = f.rawRow();
    assert.equal(stored.agentDeviceId, null);
    assert.equal(stored.providerId, 'anthropic');
    assert.equal(stored.updatedAt, 1);
    assert.deepEqual(f.changes, []);
    assert.throws(() => f.dispatch.runReserved(f.id, noop), /no route ready/);
    target.release();
  });
}

const TURN_LOSSES = {
  reconnect: async (f: Fixture) => { f.state.epoch++; },
  'member removed': async (f: Fixture) => {
    await f.storage.groups.writeProviderGroup('anthropic', { members: [LOCAL], autoSwitch: true });
  },
  'binding moved': async (f: Fixture) => {
    await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: 'local' }, Date.now(), host.lease.assertCurrent);
  },
  cancel: async (f: Fixture) => { f.abort.abort(); },
} as const;

for (const [name, lose] of Object.entries(TURN_LOSSES)) {
  test(`a turn change (${name}) during the remote start closes it and nothing is sent`, async t => {
    const f = await fixture(t);
    f.state.duringStart = () => lose(f);
    let sent = false;
    await assert.rejects(f.core.execute(f.turn, async (route, send) => {
      if (route.memberKey === 'local') return limited;
      return { kind: 'completed' as const, result: await f.run(route, () => { sent = true; send(); }) };
    }));
    assert.equal(sent, false);
    assert.deepEqual(f.hosted.sends, []);
    assert.equal(f.hosted.starts.length, 1);
    assert.deepEqual(f.hosted.closed, f.hosted.starts);
    assert.equal(f.dispatch.reserved(f.id), null);
  });

  test(`a turn change (${name}) before the remote start opens nothing on the computer`, async t => {
    const f = await fixture(t);
    await assert.rejects(f.core.execute(f.turn, async (route, send) => {
      if (route.memberKey === 'local') return limited;
      return { kind: 'completed' as const, result: await f.run(route, send, 'hello', () => lose(f)) };
    }));
    assert.deepEqual(f.starterCalls, []);
    assert.deepEqual(f.invokes, []);
    assert.deepEqual(f.hosted.starts, []);
  });
}

test('a cancelled turn can neither write its route nor keep its reservation current', async t => {
  const f = await fixture(t);
  const target = (await f.dispatch.reserveTarget(f.turn, MINI_ROUTE, noop, at(f)))!;
  f.abort.abort();
  assert.throws(() => target.assertCurrent(), { name: 'AbortError' });
  await assert.rejects(target.persistRoute(noop), { name: 'AbortError' });
  assert.equal(f.rawRow().agentDeviceId, null);
  target.release();
  await assert.rejects(f.dispatch.reserveTarget(f.turn, MINI_ROUTE, noop, at(f)), { name: 'AbortError' });
});

test('route write is compare-and-swap: a concurrent change to the task wins and nothing is overwritten', async t => {
  const f = await fixture(t);
  for (const change of [{ providerId: 'openai', updatedAt: 7 }, { remoteHostId: 'ssh-box', updatedAt: 8 }]) {
    const target = (await f.dispatch.reserveTarget(f.turn, MINI_ROUTE, noop, at(f)))!;
    f.db.update(sessions).set(change).where(eq(sessions.id, f.id)).run();
    await assert.rejects(target.persistRoute(noop), /route changed/);
    assert.equal(f.rawRow().agentDeviceId, null);
    assert.equal(f.rawRow().updatedAt, change.updatedAt);
    assert.throws(() => f.dispatch.runReserved(f.id, noop), /no route ready/);
    target.release();
    f.db.update(sessions).set({ providerId: 'anthropic', remoteHostId: null }).where(eq(sessions.id, f.id)).run();
  }
  assert.deepEqual(f.changes, []);
});

test('the caller guard runs immediately before the write and can still stop it', async t => {
  const f = await fixture(t);
  const target = (await f.dispatch.reserveTarget(f.turn, MINI_ROUTE, noop, at(f)))!;
  let calls = 0;
  await assert.rejects(target.persistRoute(() => { if (++calls === 2) throw new Error('caller moved'); }), /caller moved/);
  assert.equal(calls, 2);
  assert.equal(f.rawRow().agentDeviceId, null);
  await target.persistRoute(noop);
  assert.equal(f.rawRow().agentDeviceId, 'mini');
  await target.persistRoute(noop);
  assert.deepEqual(f.changes, [f.id + '>mini']);
  target.release();
});

test('a retry moves the committed route from one member computer to the next without losing track', async t => {
  const f = await fixture(t, [MINI, DESK]);
  const attempts: string[] = [];
  const result = await f.core.execute(f.turn, async (route, send) => {
    attempts.push(route.agentDeviceId!);
    if (attempts.length === 1) return limited;
    return { kind: 'completed' as const, result: await f.run(route, send, 'second', () => {
      assert.equal(f.dispatch.admitsDevice(f.id, route.agentDeviceId), true);
      assert.equal(f.dispatch.admitsDevice(f.id, attempts[0]), false);
    }) };
  });
  assert.deepEqual(result, ['ran:second']);
  assert.equal(attempts.length, 2);
  assert.notEqual(attempts[0], attempts[1]);
  assert.equal((await f.row()).agentDeviceId, attempts[1]);
  assert.deepEqual(f.changes, [f.id + '>' + attempts[0], f.id + '>' + attempts[1]]);
  assert.deepEqual(f.starterCalls, [attempts[1]]);
  assert.deepEqual(f.hosted.sends, ['second']);
});

test('local routes of a group need no computer and never touch the device link', async t => {
  const f = await fixture(t);
  const route = { providerId: 'anthropic', agentDeviceId: null, memberKey: 'local' };
  f.state.linkReplaced = true;
  f.state.authorized = false;
  const target = (await f.dispatch.reserveTarget(f.turn, route, noop, at(f)))!;
  await target.persistRoute(noop);
  assert.deepEqual(f.changes, []);
  assert.throws(() => f.dispatch.runReserved(f.id, noop), /no route ready/);
  target.assertCurrent();
  f.state.held = true;
  assert.throws(() => target.assertCurrent(), /owner/);
  target.release();
  f.state.held = false;
  const pool = (await f.dispatch.reserveTarget(f.turn, { providerId: 'anthropic', agentDeviceId: null }, noop, at(f)))!;
  await pool.persistRoute(noop);
  assert.deepEqual(f.changes, []);
  pool.release();
  f.state.linkReplaced = false;
  f.state.authorized = true;
  const handle = await f.starter({ deviceId: 'mini', agentKind: 'claude-code',
    options: { sessionId: f.id, workingDir: f.workDir, model: 'claude-fable-5-2' } });
  await handle.close({ reason: 'navigation' });
  assert.deepEqual(f.starterCalls, ['mini']);
});

async function rebalanced(t: TestContext, members: readonly (typeof LOCAL | typeof MINI)[] = [LOCAL, MINI]) {
  const f = await fixture(t, members, { moves: true });
  await f.storage.groups.writeProviderGroup('anthropic', { strategy: 'expiring', members: [...members], autoSwitch: true });
  await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: 'local' }, Date.now() - 60_000, host.lease.assertCurrent);
  f.state.localUsage = week(70);
  f.state.miniUsage = week(10);
  const config = f.storage.groups.readProviderGroup('anthropic')!;
  f.state.plan = { providerId: 'anthropic', config, current: config.members[0]!, target: MINI_KEY, row: { ...await f.row(), model: 'claude-fable-5-2' },
    locate: async () => 'local' };
  return { ...f, turnFor: async () => ({ ...f.turn, clientId: 'c1', row: await f.row() }) };
}

test('after an accepted rebalance moves the task to another computer the moved route is the confirmed one, so the message runs there', async t => {
  const f = await rebalanced(t);
  const result = await f.core.execute(await f.turnFor(), async (route, send) => {
    assert.equal(route.memberKey, MINI_KEY);
    return { kind: 'completed' as const, result: await f.run(route, send) };
  });
  assert.deepEqual(result, ['ran:hello']);
  assert.deepEqual([f.state.relocations, f.changes, f.starterCalls, f.hosted.sends], [[`${MINI.providerId} mini`], [], ['mini'], ['hello']]);
  const stored = await f.row();
  assert.deepEqual([stored.providerId, stored.agentDeviceId, f.storage.bindings.readProviderGroupBinding(f.id)?.memberKey], [MINI.providerId, 'mini', MINI_KEY]);
});

test('a task row changed by someone else after the move and before its route is written is refused, and nothing is started or sent', async t => {
  const f = await rebalanced(t);
  f.state.onCapture = peer => {
    if (peer !== 'mini') return;
    f.state.onCapture = () => {};
    f.db.update(sessions).set({ providerId: 'anthropic', agentDeviceId: null, updatedAt: 9 }).where(eq(sessions.id, f.id)).run();
  };
  let sends = 0;
  await assert.rejects(f.core.execute(await f.turnFor(), async (route, send) => {
    sends++;
    return { kind: 'completed' as const, result: await f.run(route, send) };
  }));
  assert.deepEqual([sends, f.starterCalls, f.hosted.starts, f.hosted.sends, f.changes], [0, [], [], [], []]);
  assert.deepEqual([f.rawRow().providerId, f.rawRow().agentDeviceId, f.rawRow().updatedAt], ['anthropic', null, 9]);
});

test('after the first computer of a new task fails before starting, a row changed before the second route write is not overwritten and nothing is sent', async t => {
  const f = await fixture(t, [MINI, DESK]);
  let first: string | null = null;
  f.state.onCapture = peer => {
    if (first === null) { first = peer; return; }
    if (peer === first) return;
    f.state.onCapture = () => {};
    f.db.update(sessions).set({ providerId: 'anthropic', agentDeviceId: null, updatedAt: 9 }).where(eq(sessions.id, f.id)).run();
  };
  const attempts: string[] = [];
  await assert.rejects(f.core.execute(f.turn, async (route, send) => {
    attempts.push(route.agentDeviceId!);
    if (attempts.length === 1) return limited;
    return { kind: 'completed' as const, result: await f.run(route, send) };
  }), /route changed/);
  assert.deepEqual([attempts.length, f.changes, f.starterCalls, f.hosted.sends], [1, [f.id + '>' + first], [], []]);
  assert.deepEqual([f.rawRow().providerId, f.rawRow().agentDeviceId, f.rawRow().updatedAt], ['anthropic', null, 9]);
});

const stayed = async (route: { memberKey?: string }, send: () => void) => {
  send();
  return { kind: 'completed' as const, result: route.memberKey };
};

test('a rebalance that does not move keeps the confirmed route: a task someone else moved meanwhile is refused before any computer is reserved, and nothing is sent', async t => {
  const f = await rebalanced(t, [LOCAL, MINI, DESK]);
  f.state.miniUsage = week(100);
  const reserved: string[] = [];
  f.state.onWorker = async (peer, name) => {
    if (peer !== 'mini' || name !== 'maker:usage:claude-subscription') return;
    f.state.onWorker = () => {};
    await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: DESK.key }, Date.now(), host.lease.assertCurrent);
    f.db.update(sessions).set({ providerId: DESK.providerId, agentDeviceId: 'desk', updatedAt: 9 }).where(eq(sessions.id, f.id)).run();
    f.state.onCapture = peer => reserved.push(peer);
  };
  let sends = 0;
  await assert.rejects(f.core.execute(await f.turnFor(), async (route, send) => {
    sends++;
    return { kind: 'completed' as const, result: await f.run(route, send) };
  }), /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual([sends, reserved, f.state.relocations, f.starterCalls, f.hosted.sends, f.changes], [0, [], [], [], [], []]);
  const raw = f.rawRow();
  assert.deepEqual([raw.providerId, raw.agentDeviceId, raw.updatedAt, f.storage.bindings.readProviderGroupBinding(f.id)?.memberKey], [DESK.providerId, 'desk', 9, DESK.key]);
});

test('a rebalance that does not move refuses a task whose group binding someone else cleared meanwhile, and nothing is sent or rebound', async t => {
  const f = await rebalanced(t);
  f.state.miniUsage = week(100);
  f.state.onWorker = async (peer, name) => {
    if (peer !== 'mini' || name !== 'maker:usage:claude-subscription') return;
    f.state.onWorker = () => {};
    await f.storage.bindings.writeProviderGroupBinding(f.id, null, Date.now(), host.lease.assertCurrent);
  };
  let sends = 0;
  await assert.rejects(f.core.execute(await f.turnFor(), async (route, send) => {
    sends++;
    return stayed(route, send);
  }), /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual([sends, f.state.relocations, f.changes, f.storage.bindings.readProviderGroupBinding(f.id)], [0, [], [], null]);
  const stored = await f.row();
  assert.deepEqual([stored.providerId, stored.agentDeviceId], ['anthropic', null]);
});

test('a rebalance that does not move and that nobody touched sends on the member the task was already on', async t => {
  const f = await rebalanced(t);
  f.state.miniUsage = week(100);
  assert.equal(await f.core.execute(await f.turnFor(), stayed), 'local');
  assert.deepEqual([f.state.relocations, f.changes, f.starterCalls, f.hosted.starts], [[], [], [], []]);
  const stored = await f.row();
  assert.deepEqual([stored.providerId, stored.agentDeviceId, f.storage.bindings.readProviderGroupBinding(f.id)?.memberKey], ['anthropic', null, 'local']);
});

test('a rebalance whose relocation fails puts the binding back on the original member, and the untouched task still sends there', async t => {
  const f = await rebalanced(t);
  f.state.relocateFails = true;
  assert.equal(await f.core.execute(await f.turnFor(), stayed), 'local');
  assert.deepEqual([f.state.relocations, f.changes, f.starterCalls, f.hosted.starts], [[`${MINI.providerId} mini`], [], [], []]);
  const stored = await f.row();
  assert.deepEqual([stored.providerId, stored.agentDeviceId, f.storage.bindings.readProviderGroupBinding(f.id)?.memberKey], ['anthropic', null, 'local']);
});

async function switching(t: TestContext, members: readonly (typeof LOCAL | typeof MINI)[], on: typeof LOCAL | typeof MINI = LOCAL) {
  const f = await fixture(t, members, { moves: true });
  await f.storage.bindings.writeProviderGroupBinding(f.id, { providerId: 'anthropic', memberKey: on.key }, Date.now() - 60_000, host.lease.assertCurrent);
  if (on.agentDeviceId) f.db.update(sessions).set({ providerId: on.providerId, agentDeviceId: on.agentDeviceId }).where(eq(sessions.id, f.id)).run();
  const where = async () => {
    const stored = await f.row();
    return [f.storage.bindings.readProviderGroupBinding(f.id)?.memberKey, stored.providerId, stored.agentDeviceId];
  };
  const onMini = async (route: { memberKey?: string; agentDeviceId: string | null; providerId: string }, send: () => void) => {
    assert.equal(route.memberKey, MINI_KEY);
    return { kind: 'completed' as const, result: await f.run(route, send) };
  };
  return { ...f, where, onMini, turnFor: async (extra: Partial<ExecutionTurn> = {}) => ({ ...f.turn, row: await f.row(), ...extra }) };
}

function reserve(id: string, reservePercent: number) {
  const candidate = { agentKind: 'cc' as const, providerId: 'anthropic', model: 'claude-fable-5-2' };
  writeModelGroupsConfig({ routes: [{ id: 'reserve', name: 'Reserve', strategy: 'order', reservePercent, candidates: [candidate] }] });
  assert.equal(bindModelGroupSession(id, { type: 'route', id: 'reserve' }, modelGroupCandidateKey(candidate)), true);
}

const ON_MINI_COMPUTER = [MINI_KEY, MINI.providerId, 'mini'];
const RAN_ON_MINI = [[`${MINI.providerId} mini`], [], ['mini'], ['hello']];

test('a task below its reserve that switches member before sending runs on the new computer, because the settled move is the confirmed route', async t => {
  const f = await switching(t, [LOCAL, MINI]);
  reserve(f.id, 30);
  f.state.localUsage = week(80);
  f.state.miniUsage = week(10);
  assert.deepEqual(await f.core.execute(await f.turnFor(), f.onMini), ['ran:hello']);
  assert.deepEqual([f.state.relocations, f.changes, f.starterCalls, f.hosted.sends], RAN_ON_MINI);
  assert.deepEqual(await f.where(), ON_MINI_COMPUTER);
});

test('a task whose computer was removed from the group switches to a remaining member computer and runs there', async t => {
  const f = await switching(t, [MINI], DESK);
  assert.deepEqual(await f.core.execute(await f.turnFor(), f.onMini), ['ran:hello']);
  assert.deepEqual([f.state.relocations, f.changes, f.starterCalls, f.hosted.sends], RAN_ON_MINI);
  assert.deepEqual(await f.where(), ON_MINI_COMPUTER);
});

test('a continuation whose computer fails before starting moves to another member computer and runs there after its route was already written once', async t => {
  const f = await switching(t, [LOCAL, MINI]);
  const attempts: string[] = [];
  assert.deepEqual(await f.core.execute(await f.turnFor({ phase: 'continue' }), async (route, send) => {
    attempts.push(route.memberKey!);
    return attempts.length === 1 ? limited : f.onMini(route, send);
  }), ['ran:hello']);
  assert.deepEqual([attempts, f.state.relocations, f.changes, f.starterCalls, f.hosted.sends], [['local', MINI_KEY], ...RAN_ON_MINI]);
  assert.deepEqual(await f.where(), ON_MINI_COMPUTER);
});

async function failingSwitch(t: TestContext, mode: 'relocateFails' | 'relocateLate', after: (f: Awaited<ReturnType<typeof switching>>) => void) {
  const f = await switching(t, [LOCAL, MINI, DESK]);
  f.state.localUsage = week(100);
  f.state.deskUsage = week(100);
  f.state[mode] = true;
  f.state.onWorker = (peer, name) => {
    if (peer !== 'desk' || name !== 'maker:usage:claude-subscription' || f.state.relocations.length !== 1) return;
    f.state.onWorker = () => {};
    f.state.localUsage = claudeUsage(10, 15);
    after(f);
  };
  let sends = 0;
  const outcome = f.core.execute(await f.turnFor(), async (route, send) => {
    sends++;
    return stayed(route, send);
  });
  return { ...f, outcome, sends: () => sends };
}

test('a switch that fails and that nobody touched keeps the confirmed route and the task still sends on its member', async t => {
  const f = await failingSwitch(t, 'relocateFails', () => {});
  assert.equal(await f.outcome, 'local');
  assert.deepEqual([f.sends(), f.state.relocations, f.changes, f.starterCalls], [1, [`${MINI.providerId} mini`], [], []]);
  assert.deepEqual(await f.where(), ['local', 'anthropic', null]);
});

test('a switch that fails while someone else changes the task row is refused before any target is reserved, and nothing is sent', async t => {
  const f = await failingSwitch(t, 'relocateFails', g => {
    g.db.update(sessions).set({ providerId: DESK.providerId, agentDeviceId: 'desk', updatedAt: 9 }).where(eq(sessions.id, g.id)).run();
  });
  await assert.rejects(f.outcome, /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual([f.sends(), f.state.relocations, f.changes, f.starterCalls], [0, [`${MINI.providerId} mini`], [], []]);
  assert.deepEqual([f.rawRow().providerId, f.rawRow().agentDeviceId, f.rawRow().updatedAt, f.storage.bindings.readProviderGroupBinding(f.id)?.memberKey],
    [DESK.providerId, 'desk', 9, 'local']);
});

test('a switch that times out reports not moved, and when the late relocation still lands the task is refused and nothing is sent', async t => {
  const f = await failingSwitch(t, 'relocateLate', g => g.state.land());
  await assert.rejects(f.outcome, /UNSUPPORTED_CAPABILITY/);
  assert.deepEqual([f.sends(), f.state.relocations, f.changes, f.starterCalls, f.hosted.starts], [0, [`${MINI.providerId} mini`], [], [], []]);
  assert.deepEqual([f.rawRow().providerId, f.rawRow().agentDeviceId, f.storage.bindings.readProviderGroupBinding(f.id)?.memberKey], [MINI.providerId, 'mini', 'local']);
});
