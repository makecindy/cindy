import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { eq } from 'drizzle-orm';
import { createDbClientForHandle } from '../../../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.ts';
import { messages, sessions } from '../../../../../desktop/src/main/localDb/schema.ts';
import { openOwnerDatabase } from '../../../../../desktop/src/main/localDb/startupCore.ts';
import { configureAppDataDir } from '../../../../../desktop/src/main/userDataPath.ts';
import { manualTimers } from '../../../test-support/providerGroupManualTimers.ts';
import { configureHostOwner } from '../../claude-auth.mjs';
import { createHostAgentHandoffPending } from '../../handoff-pending.ts';
import { hostRuntimeLayout } from '../../../runtime-layout.mjs';
import { createHostRuntimeSelection } from '../../runtime-selection.ts';
import type { ProviderGroupRelocation } from './rebalanceMoveCore.ts';
import { createProviderGroupRelocateSource, type ProviderGroupSessionSwitch, type ProviderGroupSessionSwitchControl } from './relocateSourceCore.ts';
import { createProviderGroupSessionSwitchSupply, PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES } from './sessionSwitchSupplyCore.ts';

const ROUTE: ProviderGroupRelocation = { agentKind: 'claude-code', model: 'claude-fable-5-2', providerId: 'anthropic-mini', agentDeviceId: 'mini' };

test('session switch supply stays dormant until both runtime and switch port are ready and forwards once on a live runtime', async () => {
  let runtime: object | null = null;
  let inner: ProviderGroupSessionSwitch | null = null;
  const calls: Array<{ sessionId: string; route: ProviderGroupRelocation; aborted: boolean }> = [];
  const supply = createProviderGroupSessionSwitchSupply({ runtime: () => runtime, sessionSwitch: () => inner });

  assert.equal(supply.sessionSwitch(), null);
  runtime = { id: 'rt-1' };
  assert.equal(supply.sessionSwitch(), null);
  inner = async (sessionId, route, control) => {
    control.assertCurrent();
    calls.push({ sessionId, route, aborted: control.signal.aborted });
  };
  const sw = supply.sessionSwitch();
  assert.ok(sw);
  await sw('s1', ROUTE, { signal: new AbortController().signal, assertCurrent: () => {} });
  assert.deepEqual(calls, [{ sessionId: 's1', route: ROUTE, aborted: false }]);
});

test('replacing the runtime or going through null invalidates previously handed-out switches and aborts in-flight work', async () => {
  const rt1 = { id: 'rt-1' };
  const rt2 = { id: 'rt-2' };
  let runtime: object | null = rt1;
  const seen: ProviderGroupSessionSwitchControl[] = [];
  const gate = Promise.withResolvers<void>();
  let inner: ProviderGroupSessionSwitch | null = async (_sessionId, _route, control) => {
    seen.push(control);
    await gate.promise;
    control.assertCurrent();
  };
  const supply = createProviderGroupSessionSwitchSupply({ runtime: () => runtime, sessionSwitch: () => inner });

  const sw1 = supply.sessionSwitch();
  assert.ok(sw1);
  const inFlight = sw1('s1', ROUTE, { signal: new AbortController().signal, assertCurrent: () => {} });
  await Promise.resolve();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].signal.aborted, false);

  runtime = null;
  inner = null;
  assert.equal(supply.sessionSwitch(), null);
  assert.equal(seen[0].signal.aborted, true);
  assert.match(String(seen[0].signal.reason), /earlier agent runtime/);

  runtime = rt1;
  inner = async () => {};
  gate.resolve();
  await assert.rejects(inFlight, new RegExp(PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES.stale));
  await assert.rejects(
    sw1('s1', ROUTE, { signal: new AbortController().signal, assertCurrent: () => {} }),
    new RegExp(PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES.stale),
  );

  const swSameObjectNewEpoch = supply.sessionSwitch();
  assert.ok(swSameObjectNewEpoch);
  await swSameObjectNewEpoch('s1', ROUTE, { signal: new AbortController().signal, assertCurrent: () => {} });

  runtime = rt2;
  await assert.rejects(
    swSameObjectNewEpoch('s1', ROUTE, { signal: new AbortController().signal, assertCurrent: () => {} }),
    new RegExp(PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES.stale),
  );
  const sw2 = supply.sessionSwitch();
  assert.ok(sw2);
  await sw2('s1', ROUTE, { signal: new AbortController().signal, assertCurrent: () => {} });
});

test('closing the supply aborts in-flight switches, refuses old handles, and stops handing out new ones', async () => {
  const rt = { id: 'rt-1' };
  const captured: ProviderGroupSessionSwitchControl[] = [];
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const supply = createProviderGroupSessionSwitchSupply({
    runtime: () => rt,
    sessionSwitch: () => async (_sessionId, _route, control) => {
      calls++;
      captured.push(control);
      await gate.promise;
      control.assertCurrent();
    },
  });

  const sw = supply.sessionSwitch();
  assert.ok(sw);
  const run = sw('s1', ROUTE, { signal: new AbortController().signal, assertCurrent: () => {} });
  await Promise.resolve();
  assert.equal(captured.length, 1);
  assert.equal(captured[0].signal.aborted, false);

  supply.close();
  supply.close();
  assert.equal(supply.sessionSwitch(), null);
  assert.equal(captured[0].signal.aborted, true);
  assert.match(String(captured[0].signal.reason), /supply closed/);

  gate.resolve();
  await assert.rejects(run, new RegExp(PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES.closed));
  await assert.rejects(
    sw('s1', ROUTE, { signal: new AbortController().signal, assertCurrent: () => {} }),
    new RegExp(PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES.closed),
  );
  assert.equal(calls, 1);
});

test('when both supply and caller control fail, caller control reason wins while runtime retirement still aborts the signal', async () => {
  let runtime: object | null = { id: 'rt-1' };
  const innerControls: ProviderGroupSessionSwitchControl[] = [];
  let innerCalls = 0;
  const gate = Promise.withResolvers<void>();
  const supply = createProviderGroupSessionSwitchSupply({
    runtime: () => runtime,
    sessionSwitch: () => async (_sessionId, _route, control) => {
      innerCalls++;
      innerControls.push(control);
      await gate.promise;
      control.assertCurrent();
    },
  });

  const sw = supply.sessionSwitch();
  assert.ok(sw);
  let callerErr: Error | null = null;
  const inFlight = sw('s1', ROUTE, {
    signal: new AbortController().signal,
    assertCurrent: () => { if (callerErr) throw callerErr; },
  });
  await Promise.resolve();
  assert.equal(innerControls.length, 1);

  runtime = { id: 'rt-2' };
  callerErr = new Error('owner retired');
  gate.resolve();
  await assert.rejects(inFlight, /owner retired/);
  assert.equal(innerControls[0].signal.aborted, true);
  assert.match(String(innerControls[0].signal.reason), /earlier agent runtime/);

  await assert.rejects(
    sw('s1', ROUTE, {
      signal: new AbortController().signal,
      assertCurrent: () => { throw new Error('hub withdrawn'); },
    }),
    /hub withdrawn/,
  );
  assert.equal(innerCalls, 1);
});

test('composed with relocateSourceCore, runtime swap aborts in-flight relocation and keeps the task busy until settled', async () => {
  const clock = manualTimers();
  let runtime: object | null = { id: 'rt-1' };
  const gate = Promise.withResolvers<void>();
  const controls: ProviderGroupSessionSwitchControl[] = [];
  let calls = 0;
  const supply = createProviderGroupSessionSwitchSupply({
    runtime: () => runtime,
    sessionSwitch: () => async (_sessionId, _route, control) => {
      calls++;
      controls.push(control);
      await gate.promise;
      control.assertCurrent();
    },
  });
  const hubLifetime = new AbortController();
  const source = createProviderGroupRelocateSource({ lifetime: () => hubLifetime.signal, timers: clock.timers, ms: 500, settleMs: 200 });
  const sw = supply.sessionSwitch();
  assert.ok(sw);
  const relocate = source.bind(sw);

  const first = relocate('s1', ROUTE, () => {});
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(controls.length, 1);
  assert.equal(source.settling('s1'), true);

  runtime = { id: 'rt-2' };
  assert.ok(supply.sessionSwitch());
  assert.equal(controls[0].signal.aborted, true);

  await assert.rejects(relocate('s1', ROUTE, () => {}), /still settling/);
  const drained = source.drained();
  gate.resolve();
  await assert.rejects(first, new RegExp(PROVIDER_GROUP_SESSION_SWITCH_SUPPLY_NOTES.stale));
  await drained;
  assert.equal(source.settling('s1'), false);
  assert.equal(calls, 1);
});

test('runtime-selection providerGroupSessionSwitch skips local provider admission for remote member devices while still enforcing it locally', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-relocate-switch-'));
  const profile = path.join(root, 'profile');
  mkdirSync(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-relocate-switch' });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: 'owner-relocate-switch',
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const database = createDbClientForHandle({ db: opened.db, drizzle: opened.drizzle, dispose: async () => { opened.db.close(); } });
  setCurrentDbClient(database, 'owner-relocate-switch');
  t.after(async () => {
    clearCurrentDbClient();
    await database.dispose();
    configureHostOwner({ userDataDir: profile, ownerId: null });
    rmSync(root, { recursive: true, force: true });
  });

  const now = Date.now();
  await database.drizzle.insert(sessions).values({
    id: 'sess-remote-switch',
    title: 'Relocation test',
    agentKind: 'cc',
    model: 'big',
    providerId: 'local-only',
    agentDeviceId: null,
    sdkSessionId: 'sdk-old',
    workingDir: root,
    createdAt: now,
    updatedAt: now,
  });
  await database.drizzle.insert(messages).values({
    id: 'msg-1',
    clientId: 'client-msg-1',
    sessionId: 'sess-remote-switch',
    role: 'user',
    content: JSON.stringify([{ type: 'text', text: 'hello' }]),
    createdAt: now,
  });

  const quiet = { debug() {}, info() {}, warn() {}, error() {} };
  const maker = {
    getSession: () => null,
    getSessionMeta: () => null,
    closeSession: async () => {},
    listActiveSessions: () => [],
  } as unknown as Parameters<typeof createHostRuntimeSelection>[0]['getMaker'] extends () => infer R ? R : never;
  const relocatedCalls: string[] = [];
  const pendingHandoff = createHostAgentHandoffPending({ getOwner: getCurrentDbClientSnapshot, publish: () => {}, log: quiet });
  const selection = createHostRuntimeSelection({
    nativeHistoryRelocation: () => async input => {
      relocatedCalls.push(`${input.sessionId}:${input.fromDevice ?? 'local'}->${input.toDevice ?? 'local'}`);
      return null;
    },
    userDataDir: profile,
    readProviderGroupBinding: () => null,
    readProviderGroup: () => null,
    getMaker: () => maker,
    getMakerIfReady: () => maker,
    publish: () => {},
    createDbMessage: async () => {},
    pendingHandoff,
    listProviderViews: async () => [{
      id: 'local-only',
      connected: true,
      agents: ['claude-code'],
      source: 'user',
      routing: { 'claude-code': {} },
      models: { 'claude-code': [{ id: 'big', efforts: ['high'], defaultEffort: 'high', supportsFastMode: false }] },
    }] as never,
    resolveConfiguredContextWindow: () => 200_000,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    inputQueue: {
      contextRecoveryRollover: () => null,
      accountSelectionReplay: () => undefined, scheduledQuotaOrigin: () => undefined,
      sessionDbAgentKind: () => 'cc',
      isTurnRunning: () => false,
      isHeldForDesktop: () => false,
      profileRouteStartupSignal: () => new AbortController().signal,
      startPorts: () => ({
        checkWorkDirExists: async (_sessionId: string, workingDir: string) => workingDir,
      }),
      wakeSession() {},
      refreshQueuedRoute() {},
      cancelUsageLimitWait() {},
    } as unknown as Parameters<typeof createHostRuntimeSelection>[0]['inputQueue'],
    log: quiet as never,
  });

  await selection.providerGroupSessionSwitch(
    'sess-remote-switch',
    { agentKind: 'claude-code', model: 'big', providerId: 'remote-only-mini', agentDeviceId: 'mini' },
    { signal: new AbortController().signal, assertCurrent: () => {} },
  );
  const [afterRemote] = await database.drizzle.select().from(sessions).where(eq(sessions.id, 'sess-remote-switch'));
  assert.equal(afterRemote?.providerId, 'remote-only-mini');
  assert.equal(afterRemote?.agentDeviceId, 'mini');
  assert.deepEqual(relocatedCalls, ['sess-remote-switch:local->mini']);

  await assert.rejects(
    selection.providerGroupSessionSwitch(
      'sess-remote-switch',
      { agentKind: 'claude-code', model: 'big', providerId: 'missing-local-prov', agentDeviceId: null },
      { signal: new AbortController().signal, assertCurrent: () => {} },
    ),
    /INVALID_PARAMS/,
  );
  const [afterLocalReject] = await database.drizzle.select().from(sessions).where(eq(sessions.id, 'sess-remote-switch'));
  assert.equal(afterLocalReject?.providerId, 'remote-only-mini');
  assert.equal(afterLocalReject?.agentDeviceId, 'mini');
});
