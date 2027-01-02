import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';
import { runDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureMigrationRuntime } from '../../../desktop/src/main/localDb/migrationRuntime.js';
import { runMigrations } from '../../../desktop/src/main/localDb/migrate.js';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { configureSqliteVecExtPath, loadSqliteVec } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { readProviderGroupSessionRow } from '../../../desktop/src/main/provider-group/sessionGroupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createProfileHoldNotifier } from '../agent/profile-hold.js';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { manualTimers } from '../test-support/providerGroupManualTimers.ts';
import { createHostProviderGroupAccountPorts } from './provider-group-account-ports.js';
import {
  createHostProviderGroupRemoteLinks, createHostProviderGroupStore, hostProviderGroupOwnerAccountSources, hostProviderGroupOwnerExecution, wireHostProviderGroupOwner, type HostProviderGroupOwner,
  type HostProviderGroupOwnerServices, type HostProviderGroupOwnerSources, type HostProviderGroupStore,
} from './provider-group-owner.ts';
import { createHostProviderGroupContinuityHoldHooks } from './provider-group-continuity-ports.ts';
import { createHostProviderGroupSessionSwitch } from './provider-group-session-switch.ts';
import { closeHostOwners, retireHostOwners } from './provider-group/owner-lifecycle.ts';
import { registerHostProviderGroupOwner } from './provider-group/provider-group.ts';
import { wireProviderGroup } from './wiring/provider-group.ts';
import { OPEN_EXECUTION_GATE } from '../test-support/providerGroupExecutionGate.js';
import { createHostProviderGroupHost, hostProviderGroupOwnerSources, type HostProviderGroupHostServices } from './provider-group/provider-group-host.ts';
import { quietFastPolicies } from '../test-support/quiet-fast-policies.ts';

function owner(calls: string[]) {
  const command = { command: async () => null };
  const runtime = {};
  return {
    command, runtime,
    owner: {
      providerGroupCommand: () => command,
      providerGroup: () => runtime,
      retireOwner: async () => { calls.push('retire'); },
      close: async () => { calls.push('close'); },
    } as unknown as HostProviderGroupOwner,
  };
}

test('the owner is retired and closed through the wiring lifecycle hook exactly once', async () => {
  const host = {};
  const calls: string[] = [];
  registerHostProviderGroupOwner(host, owner(calls).owner);
  await retireHostOwners(host);
  await closeHostOwners(host);
  await closeHostOwners(host);
  await retireHostOwners(host);
  assert.deepEqual(calls, ['retire', 'close']);
});

test('the provider group family reads the registered owner and forgets it once unregistered', async () => {
  const host = {};
  const calls: string[] = [];
  const family = wireProviderGroup(host);
  assert.equal(family.providerGroupCommand(), null);
  const registered = owner(calls);
  const off = registerHostProviderGroupOwner(host, registered.owner);
  assert.equal(family.providerGroupCommand(), registered.command);
  assert.equal(family.providerGroup(), registered.runtime);
  off();
  assert.equal(family.providerGroupCommand(), null);
  await closeHostOwners(host);
  assert.deepEqual(calls, []);
});

function ownerServices(profileDir: string) {
  return {
    profileDir,
    serverApi: {} as never,
    sessionControlAdmission: { current: () => null, issue: () => null, assertCurrent() {} } as never,
    taskWriteAdmission: { readOwnerStamp: () => ({ dataOwnerId: null, ownerGeneration: 0 }), isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0, assertWritable() {} },
    profileHolds: createProfileHoldNotifier(),
    hostLog: { warn() {}, info() {}, error() {} } as never,
    inputQueue: { isHeldForDesktop: () => false, isTurnRunning: () => false, isTurnRecovering: () => false, orcaCoordinator: () => null },
    eventHub: { publish() {}, subscribe: () => () => {} } as never,
    agentGraph: null, account: { authenticated: false, realm: null }, ownerConfirmations: null as never, captureOwnerCredentials: () => null,
    listProviders: (async () => ({ providers: [] })) as never, currentGateway: () => null as never,
    runtime: { owner: null } as never, layout: { version: '1' }, currentDeviceId: 'here', providerConfig: null,
  } as unknown as HostProviderGroupOwnerServices & HostProviderGroupHostServices;
}

function wiredOwner(timers: ReturnType<typeof manualTimers>['timers'], sessionSwitch: () => Promise<void>,
  extra: Partial<HostProviderGroupOwnerSources> = {}) {
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'provider-group-owner-'));
  configureUserDataDir(profileDir);
  const store = createHostProviderGroupStore(timers);
  const services = ownerServices(profileDir);
  const owner = wireHostProviderGroupOwner(services, store, {
    codexRuntime: () => null, fastPolicies: () => quietFastPolicies, nativeHistoryLink: () => null, deviceLink: () => null, isProfileHeld: () => false,
    isMakerTurnRunning: () => false, isRemoteProviderInvocationAllowed: () => false, hostUsageService: () => null,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    executionGate: OPEN_EXECUTION_GATE,
    executionPrerequisites: { acquireAccount: () => (async () => null) as never, sessionSwitch: () => async () => { await sessionSwitch(); } },
    ...extra,
  });
  const relocate = (sessionId: string) => store.execution.executionSources({ acquireAccount: () => (async () => null) as never,
    deviceAuthorization: () => () => {}, sessionSwitch: () => async () => { await sessionSwitch(); } }, () => false)!.relocate!(sessionId,
    { agentKind: 'claude-code', model: 'm', providerId: 'p', agentDeviceId: 'dev' }, () => {});
  return { owner, relocate, cleanup: () => fs.rmSync(services.profileDir, { recursive: true, force: true }) };
}

test('retiring and closing the owner surface a relocation that never returned instead of passing as drained, and still finish the rest', async t => {
  const clock = manualTimers();
  const gate = Promise.withResolvers<void>();
  const f = wiredOwner(clock.timers, () => gate.promise);
  t.after(() => { gate.resolve(); f.cleanup(); });
  const moving = f.relocate('s1');
  await new Promise(resolve => setImmediate(resolve));
  clock.fire(120_000);
  await assert.rejects(moving, /did not answer in time/);
  const unsettled = /PRECONDITION_FAILED.*did not return after it was given up/;
  const retiring = f.owner.retireOwner();
  await new Promise(resolve => setImmediate(resolve));
  clock.fire(30_000);
  await assert.rejects(retiring, unsettled, 'a retirement over a stuck switch fails instead of hanging or passing');
  await f.owner.retireOwner();
  const live = f.relocate('s2');
  await new Promise(resolve => setImmediate(resolve));
  const closing = f.owner.close();
  await assert.rejects(live, /withdrawn/);
  await new Promise(resolve => setImmediate(resolve));
  clock.fire(30_000);
  await assert.rejects(closing, unsettled, 'closing reports the switch it could not drain');
  assert.equal(f.owner.close(), f.owner.close(), 'close runs once');
  await assert.rejects(f.owner.close(), unsettled);
  assert.equal(clock.pending(), 0);
});

const REMOTE = 'provider-group:remote';
const SHARE_LINK = [{ action: 'manage-share', command: { action: 'create-link', providerId: 'anthropic' } }];
function remoteDevice(onRequest: (args: unknown[], check: () => void) => void) {
  return {
    getRemoteLinkCloseEpoch: () => 3,
    async invokeRemoteWorker(_peer: string, _channel: string, args: unknown[], check: () => void) { onRequest(args, check); return { ok: true, result: null }; },
  } as unknown as Parameters<ReturnType<typeof createHostProviderGroupRemoteLinks>>[0];
}

test('a device link keeps one remote port, so managing another computer works, and a share link is never asked for there', async () => {
  const sent: unknown[] = [];
  let checked = 0;
  const device = () => remoteDevice((args, check) => { check(); sent.push(args); });
  const links = createHostProviderGroupRemoteLinks(), link = device(), preSend = () => { checked++; };
  const port = links(link);
  assert.equal(links(link), port);
  assert.notEqual(links(device()), port);
  assert.equal(port.getRemoteLinkCloseEpoch('desk'), 3);
  await port.invokeRemote('desk', REMOTE, [{ action: 'view' }], { preSend });
  await assert.rejects(port.invokeRemote('desk', REMOTE, SHARE_LINK, { preSend }), { code: 'UNSUPPORTED_CAPABILITY' });
  assert.deepEqual([sent, checked], [[[{ action: 'view' }]], 1]);
});

function accountAllocation(calls: string[]) {
  const acquire = (async () => null) as never;
  const allocator = { readSubscriptionPoolScheduling: async () => null };
  const cooling = { until: 1 } as never;
  const wrapped: unknown[] = [];
  return {
    acquire, allocator, cooling, wrapped,
    accounts: {
      accountFacts: (factory: NonNullable<HostProviderGroupOwnerSources['accountFacts']>) => {
        calls.push('wrap');
        return (owner: Parameters<typeof factory>[0]) => {
          const source = factory(owner);
          const facts = { ...source, close() { calls.push('facts close'); source.close(); } };
          wrapped.push(facts);
          return facts;
        };
      },
      acquireAccount: () => acquire,
      allocator: () => allocator as never,
      memoryCooling: () => cooling,
      close: () => { calls.push('accounts close'); },
    },
  };
}

function factsFactory(calls: string[]): NonNullable<HostProviderGroupOwnerSources['accountFacts']> {
  return () => ({
    facts: { snapshot: async () => null }, onAccountChange: () => () => {}, invalidate() {}, rejectCredential() {},
    close() { calls.push('base facts close'); },
  }) as never;
}

test('wiring the production session switch keeps the owner device authorization and the allocation acquire', async () => {
  const calls: string[] = [];
  const allocation = accountAllocation(calls);
  const switched: string[] = [];
  let runtime: object | null = {};
  const hostSwitch = createHostProviderGroupSessionSwitch({
    runtime: () => runtime,
    selection: () => ({ providerGroupSessionSwitch: async (sessionId: string) => { switched.push(sessionId); } }),
  });
  const composed = hostProviderGroupOwnerAccountSources({ executionPrerequisites: hostSwitch.prerequisites(), accounts: allocation.accounts });
  assert.equal(composed.executionPrerequisites!.acquireAccount, allocation.accounts.acquireAccount, 'the allocation acquire wins over the switch default');
  let received: Parameters<HostProviderGroupStore['execution']['executionSources']>[0] | undefined;
  const store = { execution: { executionSources: (prerequisites: typeof received) => { received = prerequisites; return undefined; } } } as never;
  hostProviderGroupOwnerExecution(store, { executionGate: OPEN_EXECUTION_GATE, executionPrerequisites: composed.executionPrerequisites,
    isMakerTurnRunning: () => false, deviceLink: () => null }, null)();
  assert.ok(received);
  assert.equal(received!.acquireAccount, allocation.accounts.acquireAccount);
  assert.equal(typeof received!.deviceAuthorization(), 'function', 'the owner supplies its own device authorization, not the dormant null');
  assert.throws(() => (received!.deviceAuthorization() as (...args: never[]) => void)(...([] as never[])), /expired|EXPIRED|authoriz/i);
  assert.equal(typeof received!.sessionSwitch!(), 'function', 'the session switch comes from the production supply');
  const handed = received!.sessionSwitch!()!;
  runtime = {};
  const signal = new AbortController().signal;
  await assert.rejects(handed('s1', {} as never, { signal, assertCurrent() { throw new Error('hub withdrew the turn'); } }), /hub withdrew the turn/,
    'when both checks fail the execution side reports its own reason');
  await assert.rejects(handed('s1', {} as never, { signal, assertCurrent() {} }), /earlier agent runtime/);
  runtime = null;
  assert.equal(received!.sessionSwitch!(), null, 'no runtime, no switch');
  hostSwitch.close();
  runtime = {};
  assert.equal(received!.sessionSwitch!(), null, 'a closed supply gives no switch');
  assert.deepEqual(switched, []);
});

test('without an open execution gate the owner hands no execution sources to the runtime and reads none of the prerequisites', () => {
  const calls: string[] = [];
  const allocation = accountAllocation(calls);
  let read = 0, built = 0;
  const executionPrerequisites = { acquireAccount: () => { read++; return allocation.accounts.acquireAccount(); }, sessionSwitch: () => { read++; return null; } };
  const store = { execution: { executionSources: () => { built++; return {} as never; } } } as never;
  for (const executionGate of [undefined, { open: () => false }, { open: () => 'yes' as never }]) {
    const open = hostProviderGroupOwnerExecution(store, { ...(executionGate ? { executionGate } : {}), executionPrerequisites,
      isMakerTurnRunning: () => false, deviceLink: () => null }, null);
    assert.equal(open(), undefined);
  }
  assert.deepEqual([read, built], [0, 0], 'a closed gate is decided before any prerequisite is read');
  let opened = false;
  const open = hostProviderGroupOwnerExecution(store, { executionGate: { open: () => opened }, executionPrerequisites,
    isMakerTurnRunning: () => false, deviceLink: () => null }, null);
  assert.equal(open(), undefined);
  opened = true;
  assert.ok(open(), 'the gate is read again when the next bundle opens');
  assert.equal(built, 1);
});

test('the owner subscribes the continuity ports to the hold hook once and lets go when it closes', async t => {
  const clock = manualTimers();
  const hooks = createHostProviderGroupContinuityHoldHooks();
  let subscribed = 0, released = 0, heard = 0;
  const counted = {
    beforeProfileHold: hooks.beforeProfileHold,
    onBeforeProfileHold(listener: () => void) {
      subscribed++;
      const off = hooks.onBeforeProfileHold(() => { heard++; listener(); });
      return () => { released++; off(); };
    },
  };
  const f = wiredOwner(clock.timers, async () => {}, { continuityHoldHooks: counted });
  t.after(() => f.cleanup());
  assert.equal(subscribed, 1, 'one factory, one subscription');
  hooks.beforeProfileHold();
  assert.equal(heard, 1, 'the hold reaches the continuity ports before the queue holds');
  await f.owner.close();
  assert.equal(released, 1, 'closing the owner releases the subscription');
  hooks.beforeProfileHold();
  assert.equal(heard, 1, 'nothing hears a hold after the owner closed');
});
test('the owner hands the account allocation its three injection points and closes it after the pool', async t => {
  const calls: string[] = [];
  const allocation = accountAllocation(calls);
  const factory = factsFactory(calls);
  const callerAcquire = () => (async () => null) as never;
  const sessionSwitch = () => null;
  const pool = { legacyCanRun: () => true };
  const given = { pool, accountFacts: factory, executionPrerequisites: { acquireAccount: callerAcquire, sessionSwitch }, accounts: allocation.accounts };
  const composed = hostProviderGroupOwnerAccountSources(given);
  assert.equal(composed.pool!.allocator, allocation.accounts.allocator, 'the pool schedules through the allocator');
  assert.equal(composed.pool!.memoryCooling, allocation.accounts.memoryCooling, 'the pool merges the in-process cooling');
  assert.equal(composed.pool!.legacyCanRun, pool.legacyCanRun);
  assert.equal(composed.executionPrerequisites!.acquireAccount, allocation.accounts.acquireAccount, 'the caller acquire is not used');
  assert.equal(composed.executionPrerequisites!.sessionSwitch, sessionSwitch);
  assert.deepEqual(calls, ['wrap']);
  const bare = hostProviderGroupOwnerAccountSources({ executionPrerequisites: { acquireAccount: callerAcquire }, accounts: allocation.accounts });
  assert.equal(bare.pool, undefined);
  assert.equal(bare.accountFacts, undefined, 'without a facts factory the allocation adopts nothing and acquire stays null');
  assert.equal(bare.executionPrerequisites!.acquireAccount, allocation.accounts.acquireAccount);
  assert.equal(bare.executionPrerequisites!.deviceAuthorization?.(), null);
  const plain = { executionPrerequisites: { acquireAccount: callerAcquire } };
  assert.equal(hostProviderGroupOwnerAccountSources(plain), plain, 'without an allocation nothing changes');

  calls.length = 0;
  const clock = manualTimers();
  const f = wiredOwner(clock.timers, async () => {}, { pool, accountFacts: factory, accounts: allocation.accounts });
  t.after(() => f.cleanup());
  assert.ok(f.owner.pool, 'the owner builds the pool on the wrapped facts');
  assert.equal(f.owner.pool.accountFacts, allocation.wrapped[0], 'the pool reads the very facts the allocator adopted');
  assert.deepEqual(calls, ['wrap']);
  await f.owner.retireOwner();
  assert.deepEqual(calls, ['wrap'], 'retiring the owner leaves the allocation to retire itself on the next owner scope');
  await f.owner.close();
  await f.owner.close();
  assert.deepEqual(calls, ['wrap', 'facts close', 'base facts close', 'accounts close'], 'the pool closes first, the allocation once after it');
});

test('closing the owner waits for the account allocation to finish saving, and only then settles', async t => {
  const calls: string[] = [];
  const allocation = accountAllocation(calls);
  let saved!: () => void;
  const saving = new Promise<void>(resolve => { saved = resolve; });
  const clock = manualTimers();
  const f = wiredOwner(clock.timers, async () => {}, { pool: { legacyCanRun: () => true }, accountFacts: factsFactory(calls),
    accounts: { ...allocation.accounts, close: () => { calls.push('accounts close'); return saving; } } });
  t.after(() => f.cleanup());
  let closed = false;
  const closing = f.owner.close().then(() => { closed = true; });
  for (let turn = 0; turn < 50; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ['wrap', 'facts close', 'base facts close', 'accounts close']);
  assert.equal(closed, false);
  saved();
  await closing;
});

test('owner close collects failures from accounts, relocator, and bounded share disposal without skipping peer cleanup or returning early on slow save', async t => {
  function wiredWithRelocatorSpy(
    clock: ReturnType<typeof manualTimers>,
    extra: Partial<HostProviderGroupOwnerSources>,
    wrapRelocatorClose: (orig: () => Promise<void>) => () => Promise<void>,
  ) {
    const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'provider-group-owner-close-'));
    t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
    configureUserDataDir(profileDir);
    const store = createHostProviderGroupStore(clock.timers);
    const services = ownerServices(profileDir);
    const origAttach = store.execution.attach.bind(store.execution);
    store.execution.attach = next => {
      const relocator = next.relocator as { close: () => Promise<void> } | undefined;
      if (relocator) {
        const origClose = relocator.close.bind(relocator);
        relocator.close = wrapRelocatorClose(origClose);
      }
      return origAttach(next);
    };
    const owner = wireHostProviderGroupOwner(services, store, {
      codexRuntime: () => null,
      fastPolicies: () => quietFastPolicies,
      nativeHistoryLink: () => null,
      deviceLink: () => null,
      isProfileHeld: () => false,
      isMakerTurnRunning: () => false,
      isRemoteProviderInvocationAllowed: () => false,
      hostUsageService: () => null,
      withAvailabilityPolicyMutation: async (_providerId, work) => work(),
      executionGate: OPEN_EXECUTION_GATE,
      executionPrerequisites: { acquireAccount: () => (async () => null) as never, sessionSwitch: () => async () => {} },
      ...extra,
    });
    return { owner };
  }

  {
    const calls: string[] = [];
    const allocation = accountAllocation(calls);
    const clock = manualTimers();
    const relocatorGate = Promise.withResolvers<void>();
    t.after(() => { relocatorGate.resolve(); });
    const { owner } = wiredWithRelocatorSpy(
      clock,
      {
        pool: { legacyCanRun: () => true },
        accountFacts: factsFactory(calls),
        accounts: {
          ...allocation.accounts,
          close: () => {
            calls.push('accounts sync throw');
            throw new Error('accounts-sync-boom');
          },
        },
      },
      origClose => async () => {
        calls.push('relocator close start');
        await relocatorGate.promise;
        await origClose();
        calls.push('relocator close reject');
        throw new Error('relocator-async-boom');
      },
    );
    let settled = false;
    const closing = owner.close().finally(() => { settled = true; });
    closing.catch(() => undefined);
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(
      calls,
      ['wrap', 'facts close', 'base facts close', 'accounts sync throw', 'relocator close start'],
      'sync accounts.close failure must still close pool first and start relocator.close()',
    );
    assert.equal(settled, false, 'sync accounts.close failure must still wait for slow relocator.close()');
    relocatorGate.resolve();
    await assert.rejects(closing, error => {
      assert.ok(error instanceof AggregateError, 'both sync accounts failure and relocator failure must be collected');
      assert.equal(error.errors.length, 2);
      assert.match(String(error.errors[0]), /accounts-sync-boom/);
      assert.match(String(error.errors[1]), /relocator-async-boom/);
      return true;
    });
    assert.equal(calls.at(-1), 'relocator close reject');
    assert.equal(clock.pending(), 0);
  }

  {
    const calls: string[] = [];
    const allocation = accountAllocation(calls);
    const clock = manualTimers();
    const saving = Promise.withResolvers<void>();
    t.after(() => { saving.resolve(); });
    const { owner } = wiredWithRelocatorSpy(
      clock,
      {
        pool: { legacyCanRun: () => true },
        accountFacts: factsFactory(calls),
        accounts: {
          ...allocation.accounts,
          close: async () => {
            calls.push('accounts close start');
            await saving.promise;
            calls.push('accounts close done');
          },
        },
      },
      origClose => async () => {
        await origClose();
        calls.push('relocator close reject');
        throw new Error('relocator-fail-first');
      },
    );
    let settled = false;
    const closing = owner.close().finally(() => { settled = true; });
    closing.catch(() => undefined);
    for (let turn = 0; turn < 30; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(settled, false, 'relocator.close() failing first must NOT let owner.close() return before slow accounts.close() finishes');
    assert.deepEqual(calls, ['wrap', 'facts close', 'base facts close', 'accounts close start', 'relocator close reject']);
    saving.resolve();
    await assert.rejects(closing, /relocator-fail-first/);
    assert.deepEqual(calls, ['wrap', 'facts close', 'base facts close', 'accounts close start', 'relocator close reject', 'accounts close done']);
    assert.equal(clock.pending(), 0);
  }

  {
    const calls: string[] = [];
    const allocation = accountAllocation(calls);
    const clock = manualTimers();
    const shareDispose = Promise.withResolvers<void>();
    const saving = Promise.withResolvers<void>();
    t.after(() => { shareDispose.resolve(); saving.resolve(); });
    const { owner } = wiredWithRelocatorSpy(
      clock,
      {
        pool: { legacyCanRun: () => true },
        accountFacts: factsFactory(calls),
        accounts: {
          ...allocation.accounts,
          close: async () => {
            calls.push('accounts close start');
            await saving.promise;
            calls.push('accounts close reject');
            throw new Error('accounts-async-boom');
          },
        },
        shareExecution: () => ({
          handoff: {
            unreachable: () => new Set(),
            admit: () => ({ kind: 'own' as const }),
            handoff: async () => false,
            authorized: () => { throw new Error('unused'); },
            release: async () => {},
            leave: () => {},
          },
          shareAccess: () => null,
          dispose: async () => {
            calls.push('share dispose start');
            await shareDispose.promise;
          },
        }),
      },
      origClose => async () => {
        await origClose();
        calls.push('relocator close done');
      },
    );
    let settled = false;
    const closing = owner.close().finally(() => { settled = true; });
    closing.catch(() => undefined);
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls, ['wrap', 'share dispose start'], 'bounded share disposal runs before pool and accounts close');
    assert.equal(settled, false);
    clock.fire(10_000);
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(
      calls,
      ['wrap', 'share dispose start', 'facts close', 'base facts close', 'accounts close start', 'relocator close done'],
      'bounded share disposal timeout still closes pool before starting accounts.close() and relocator.close()',
    );
    assert.equal(settled, false, 'owner.close() must still wait for slow accounts.close() after share disposal timeout');
    saving.resolve();
    await assert.rejects(closing, error => {
      assert.ok(error instanceof AggregateError, 'both bounded share disposal timeout and async accounts.close() rejection must be collected');
      assert.equal(error.errors.length, 2);
      assert.match(String(error.errors[0]), /dispose timed out/i);
      assert.match(String(error.errors[1]), /accounts-async-boom/);
      return true;
    });
    assert.equal(calls.at(-1), 'accounts close reject');
    assert.equal(clock.pending(), 0);
  }
});

test('owner startup rollback closes pool before accounts and absorbs async rejection from accounts.close()', async t => {
  const calls: string[] = [];
  const allocation = accountAllocation(calls);
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  t.after(() => { process.off('unhandledRejection', onUnhandled); });

  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'provider-group-owner-rollback-'));
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  configureUserDataDir(profileDir);
  const clock = manualTimers();
  const store = createHostProviderGroupStore(clock.timers);
  const services = ownerServices(profileDir);
  const originalAttach = store.remote.attach.bind(store.remote);
  store.remote.attach = () => {
    calls.push('remote attach throw');
    throw new Error('startup-remote-attach-boom');
  };
  t.after(() => { store.remote.attach = originalAttach; });

  assert.throws(
    () => wireHostProviderGroupOwner(services, store, {
      codexRuntime: () => null,
      fastPolicies: () => quietFastPolicies,
      nativeHistoryLink: () => null,
      deviceLink: () => null,
      isProfileHeld: () => false,
      isMakerTurnRunning: () => false,
      isRemoteProviderInvocationAllowed: () => false,
      hostUsageService: () => null,
      withAvailabilityPolicyMutation: async (_providerId, work) => work(),
      pool: { legacyCanRun: () => true },
      accountFacts: factsFactory(calls),
      accounts: {
        ...allocation.accounts,
        close: async () => {
          calls.push('accounts rollback close');
          throw new Error('rollback-accounts-async-boom');
        },
      },
    }),
    /startup-remote-attach-boom/,
  );
  for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(
    calls,
    ['wrap', 'remote attach throw', 'facts close', 'base facts close', 'accounts rollback close'],
    'startup rollback closes pool before accounts.close()',
  );
  assert.deepEqual(unhandled, [], 'startup rollback must not leak unhandledRejection when accounts.close() rejects asynchronously');
});

test('an owner retirement over a relocation that never returned is logged and finishes, while any other retirement failure still throws', async t => {
  const clock = manualTimers();
  const gate = Promise.withResolvers<void>();
  const f = wiredOwner(clock.timers, () => gate.promise);
  t.after(() => { gate.resolve(); f.cleanup(); });
  const host = {};
  const warnings: string[] = [];
  registerHostProviderGroupOwner(host, f.owner, { warn: message => { warnings.push(message); } });
  const moving = f.relocate('s1');
  await new Promise(resolve => setImmediate(resolve));
  clock.fire(120_000);
  await assert.rejects(moving, /did not answer in time/);
  const retiring = retireHostOwners(host);
  await new Promise(resolve => setImmediate(resolve));
  clock.fire(30_000);
  await retiring;
  assert.deepEqual(warnings, ['provider group relocation still out at owner retirement'], 'the owner change finishes and the stuck switch is logged');
  await assert.rejects(f.relocate('s1'), /still settling/, 'the task of the stuck switch stays refused');
  assert.equal(clock.pending(), 0);

  const other = {};
  const failing = owner([]);
  (failing.owner as { retireOwner(): Promise<void> }).retireOwner = async () => { throw new Error('storage gone'); };
  registerHostProviderGroupOwner(other, failing.owner, { warn: message => { warnings.push(message); } });
  await assert.rejects(retireHostOwners(other), /storage gone/);
  const mixed = {};
  const both = owner([]);
  (both.owner as { retireOwner(): Promise<void> }).retireOwner = async () => {
    throw new AggregateError([new Error('[PRECONDITION_FAILED] Provider group relocation did not return after it was given up'), new Error('storage gone')]);
  };
  registerHostProviderGroupOwner(mixed, both.owner);
  await assert.rejects(retireHostOwners(mixed), AggregateError, 'an unsettled relocation does not hide another failure');
  assert.equal(warnings.length, 1);
});

test('the provider group host composes the owner without an execution gate and reads the main.ts handles only when the owner asks', async () => {
  const reads: string[] = [];
  let held = false, graph: unknown = null, gateway: unknown = null;
  const services = {
    get agentGraph() { reads.push('agentGraph'); return graph; },
    get providerConfig() { reads.push('providerConfig'); return { publicViewsReadOnly: async (viaGateway: boolean) => [{ viaGateway }] }; },
    inputQueue: { isHeldForDesktop: () => held },
    currentGateway: () => gateway,
  } as unknown as HostProviderGroupHostServices;
  const mutations: (string | undefined)[] = [];
  const link = { link: true };
  const sources = hostProviderGroupOwnerSources(services, {
    deviceLink: () => { reads.push('deviceLink'); return link as never; },
    codexRuntime: () => { reads.push('codexRuntime'); return null; },
    fastPolicies: () => { reads.push('fastPolicies'); return quietFastPolicies; },
    remoteProviderAccess: () => { reads.push('remoteProviderAccess'); return { isRemoteProviderInvocationAllowed: (id: string) => id === 'allowed' } as never; },
    remoteModelAccess: () => { reads.push('remoteModelAccess'); return null; },
    hostUsageService: () => { reads.push('hostUsageService'); return null; },
    runtimeSelection: () => { reads.push('runtimeSelection'); return null; },
    withAvailabilityPolicyMutation: async (providerId, work) => { mutations.push(providerId); return await work(); },
  }, { accountPorts: { pool: { legacyCanRun: () => false }, accountFacts: undefined, accounts: undefined } as never,
    sessionSwitch: { prerequisites: () => ({ sessionSwitch: () => null }) as never } });
  assert.equal(reads.length, 0, 'composing reads none of the handles main.ts still owns');
  assert.equal('executionGate' in sources, false, 'no execution gate is composed, so group execution stays closed');
  const open = hostProviderGroupOwnerExecution({ execution: { executionSources: () => assert.fail('a closed gate builds nothing') } } as never, sources, null);
  assert.equal(open(), undefined);
  assert.equal(sources.deviceLink(), link);
  assert.equal(sources.nativeHistoryLink(), link);
  assert.equal(sources.isProfileHeld(), false);
  held = true;
  assert.equal(sources.isProfileHeld(), true, 'the Desktop hold is read live from the queue');
  assert.equal(sources.isMakerTurnRunning('s'), false);
  graph = { maker: { getSession: (id: string) => ({ isTurnRunning: () => id === 's' }) } };
  assert.equal(sources.isMakerTurnRunning('s'), true, 'the agent graph is read when asked, not when composed');
  assert.equal(sources.isRemoteProviderInvocationAllowed('allowed'), true);
  assert.equal(sources.isRemoteProviderInvocationAllowed('other'), false);
  gateway = {};
  assert.deepEqual(await sources.providerViewsReadOnly!(), [{ viaGateway: true }]);
  assert.equal(await sources.withAvailabilityPolicyMutation(undefined, async () => 'done'), 'done');
  assert.deepEqual(mutations, [undefined], 'an unspecified provider reaches the main.ts policy mutation as it is');
  assert.equal(sources.codexRuntime(), null);
  assert.equal(sources.fastPolicies(), quietFastPolicies);
  assert.equal(sources.hostUsageService(), null);
  assert.equal(reads.includes('runtimeSelection'), false, 'the runtime selection belongs to the session switch only');
});

test('the provider group host wires the owner once, and the generic Host close takes the session switch down before the owner', async t => {
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'provider-group-host-'));
  configureUserDataDir(profileDir);
  t.after(() => fs.rmSync(profileDir, { recursive: true, force: true }));
  const services = Object.assign(ownerServices(profileDir), { agentGraph: { maker: { getSession: () => null } } as never });
  const order: string[] = [], handed: unknown[] = [];
  const host = createHostProviderGroupHost();
  const deps = {
    deviceLink: () => null, codexRuntime: () => null, fastPolicies: () => quietFastPolicies, remoteProviderAccess: () => null, remoteModelAccess: () => null,
    hostUsageService: () => null, runtimeSelection: () => ({ providerGroupSessionSwitch: async () => assert.fail('nothing moves') }),
    withAvailabilityPolicyMutation: async <T>(_providerId: string | undefined, work: () => Promise<T>) => await work(),
    createAccountPorts: (given: HostProviderGroupHostServices) => {
      handed.push(given);
      return createHostProviderGroupAccountPorts({ services: given,
        remoteProviderAccess: () => null, remoteModelAccess: () => null });
    },
  };
  const built = host.wire(services, deps);
  assert.equal(handed.length === 1 && handed[0], services, 'the account ports read the same Host services as the owner');
  const facts = built.owner.pool?.accountFacts;
  assert.ok(facts, 'the production account ports give the owner its pool and its one account facts source');
  assert.throws(() => host.wire(services, deps), /PRECONDITION_FAILED/, 'a second wiring is refused');
  const ownerClose = built.owner.close.bind(built.owner);
  built.owner.close = () => { order.push(built.sessionSwitch.sessionSwitch() ? 'owner closes with the switch open' : 'owner closes after the switch'); return ownerClose(); };
  assert.ok(built.sessionSwitch.sessionSwitch(), 'the switch is handed out while the Host runs');
  assert.ok(built.sessionSwitch.prerequisites().sessionSwitch?.(), 'the owner prerequisites hand out the same switch');
  await retireHostOwners(services);
  assert.ok(built.sessionSwitch.sessionSwitch(), 'retiring the owner leaves the switch to the Host stop');
  const errors: unknown[] = [];
  await closeHostOwners(services, error => errors.push(error));
  assert.equal(built.sessionSwitch.sessionSwitch(), null, 'the generic close takes the switch down');
  await assert.rejects(facts.facts('openai', 'default', () => {}), 'the account facts close with the owner');
  assert.deepEqual(order, ['owner closes after the switch']);
  assert.equal(errors.length, 0);
  await closeHostOwners(services, error => errors.push(error));
  assert.deepEqual(order, ['owner closes after the switch'], 'nothing closes twice');
});

test('the provider group host admission reads production storage and clears bindings only while the wired owner holds active write authority', async t => {
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'provider-group-host-live-'));
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', 'owner-host-live');
  const drizzleDir = path.resolve(import.meta.dirname, '../../../desktop/drizzle');
  const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${ext}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(profileDir, 'host-live.sqlite');
  const handle = new Database(dbPath);
  loadSqliteVec(handle);
  await runMigrations(handle, dbPath);
  const db = drizzle(handle, { schema });
  const client = createDbClientForHandle({ db: handle, drizzle: db });
  setCurrentDbClient(client, 'owner-host-live');

  let held = false;
  let holds = 0;
  const lease = {
    profile: fs.realpathSync.native(profileDir),
    assertCurrent() {
      if (held) throw new Error('[PRECONDITION_FAILED] held');
    },
  };
  const stamp = getActiveDataOwnerPushStamp();
  const profileHolds = createProfileHoldNotifier();
  const services = Object.assign(ownerServices(profileDir), {
    agentGraph: { maker: { getSession: () => null } } as never,
    account: { authenticated: true, realm: 'cloud' },
    runtime: { owner: 'owner-host-live' } as never,
    profileHolds,
    inputQueue: { isHeldForDesktop: () => held, isTurnRunning: () => false, isTurnRecovering: () => false, orcaCoordinator: () => null },
    sessionControlAdmission: { current: () => lease, issue: () => lease, assertCurrent() { lease.assertCurrent(); } } as never,
    taskWriteAdmission: {
      readOwnerStamp: () => ({ dataOwnerId: 'owner-host-live', ownerGeneration: stamp.ownerGeneration }),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => holds,
      assertWritable() {
        if (held) throw new Error('[PRECONDITION_FAILED] held');
      },
    },
  }) as unknown as HostProviderGroupHostServices;

  t.after(async () => {
    try { await closeHostOwners(services); }
    finally {
      clearCurrentDbClient(client);
      handle.close();
      fs.rmSync(profileDir, { recursive: true, force: true });
    }
  });

  const host = createHostProviderGroupHost();
  const built = host.wire(services, {
    deviceLink: () => null,
    codexRuntime: () => null,
    fastPolicies: () => quietFastPolicies,
    remoteProviderAccess: () => null,
    remoteModelAccess: () => null,
    hostUsageService: () => null,
    runtimeSelection: () => ({ providerGroupSessionSwitch: async () => assert.fail('nothing moves') }),
    withAvailabilityPolicyMutation: async (_providerId, work) => await work(),
  });
  assert.ok(built.owner.providerGroup(), 'wired host with live owner context must open provider group owner');

  await host.storage.groups.writeProviderGroup('anthropic', {
    strategy: 'order',
    autoSwitch: false,
    members: [{ key: 'local', kind: 'local', providerId: 'anthropic', agentDeviceId: null, limit: 4, weight: 1, paused: false }],
  });
  assert.equal(host.isProviderGroupTask('s-host-check', 'anthropic', null), true, 'host admission reads production store.storage');
  assert.throws(() => host.assertProviderExecutionSupported('s-host-check', 'anthropic', null), /UNSUPPORTED_CAPABILITY/, 'dormant gate still refuses group execution');

  await host.storage.bindings.writeProviderGroupBinding('s-host-clear', { providerId: 'anthropic', memberKey: 'local' });
  await host.storage.bindings.writeProviderGroupBinding('s-host-held', { providerId: 'anthropic', memberKey: 'local' });
  await host.storage.bindings.writeProviderGroupBinding('s-host-closed', { providerId: 'anthropic', memberKey: 'local' });

  await host.runtimeSelectionPorts.clearProviderGroupBinding('s-host-clear');
  assert.equal(host.runtimeSelectionPorts.readProviderGroupBinding('s-host-clear'), null, 'wired host clears binding while authority is active');

  const bindingsPath = ownerScopedUserDataPath('provider-group-bindings.json');
  const beforeHold = fs.readFileSync(bindingsPath, 'utf8');
  held = true;
  holds += 1;
  profileHolds.notify();
  await assert.rejects(host.runtimeSelectionPorts.clearProviderGroupBinding('s-host-held'), /PRECONDITION_FAILED/, 'held host refuses binding clears');
  assert.equal(fs.readFileSync(bindingsPath, 'utf8'), beforeHold, 'held host leaves binding file unchanged on disk');
  assert.equal(await profileHolds.mayRelease(), true, 'hold release gate drains cleanly');

  held = false;
  profileHolds.notify();
  assert.ok(built.owner.providerGroup(), 'released host re-opens live provider group bundle');
  await host.runtimeSelectionPorts.clearProviderGroupBinding('s-host-held');
  assert.equal(host.runtimeSelectionPorts.readProviderGroupBinding('s-host-held'), null, 'released host clears binding again');

  const beforeClose = fs.readFileSync(bindingsPath, 'utf8');
  await closeHostOwners(services);
  assert.equal(built.owner.providerGroup(), null, 'closed host clears live provider group bundle');
  await assert.rejects(host.runtimeSelectionPorts.clearProviderGroupBinding('s-host-closed'), /PRECONDITION_FAILED/, 'closed host refuses binding clears');
  assert.equal(fs.readFileSync(bindingsPath, 'utf8'), beforeClose, 'closed host leaves binding file unchanged on disk');
  assert.equal(host.runtimeSelectionPorts.readProviderGroupBinding('s-host-closed')?.providerId, 'anthropic', 'closed host preserves binding');
});

test('owner.close drains in-flight execution concurrently with wired.close instead of deadlocking, and closes pool and accounts only after drain settles', async t => {
  const clock = manualTimers();
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'provider-group-owner-close-'));
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', 'owner-close');
  const drizzleDir = path.resolve(import.meta.dirname, '../../../desktop/drizzle');
  const ext = process.platform === 'darwin' ? 'dylib' : process.platform === 'win32' ? 'dll' : 'so';
  configureSqliteVecExtPath(path.resolve(drizzleDir, `../native/sqlite-vec/${process.platform}-${process.arch}/vec0.${ext}`));
  configureMigrationRuntime({ drizzleDir, isPackaged: false });
  const dbPath = path.join(profileDir, 'owner-close.sqlite');
  const handle = new Database(dbPath);
  loadSqliteVec(handle);
  await runMigrations(handle, dbPath);
  const db = drizzle(handle, { schema });
  const client = createDbClientForHandle({ db: handle, drizzle: db });
  await db.insert(schema.sessions).values({
    id: 's-close-deadlock',
    title: 'close deadlock',
    agentKind: 'claude-code',
    model: 'claude-test',
    providerId: 'anthropic',
    workingDir: profileDir,
    status: 'active',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  });
  setCurrentDbClient(client, 'owner-close');
  let closeOwner: (() => Promise<void>) | null = null;
  t.after(async () => {
    await closeOwner?.().catch(() => {});
    clearCurrentDbClient(client);
    handle.close();
    commitVolatileAppSession('signed-out', null);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const calls: string[] = [];
  const allocation = accountAllocation(calls);
  const store = createHostProviderGroupStore(clock.timers);
  const lease = { profile: profileDir, assertCurrent() {} };
  const confirmations = createHostConfirmations({ current: () => true });
  t.after(() => confirmations.close());
  const localProvider = {
    id: 'anthropic', name: 'Claude', source: 'builtin', auth: { method: 'oauth', native: 'claude' },
    agents: ['claude-code'], connected: true, remoteInvocationEnabled: true,
    models: { 'claude-code': [{ id: 'claude-test', name: 'Test', contextWindow: 200_000, efforts: [], defaultEffort: null }] },
    routing: { 'claude-code': {} },
  };
  const services = Object.assign(ownerServices(profileDir), {
    sessionControlAdmission: { current: () => lease, issue: () => lease, assertCurrent() {} } as never,
    taskWriteAdmission: {
      readOwnerStamp: () => getActiveDataOwnerPushStamp(),
      isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => 0,
      assertWritable() {},
    },
    inputQueue: {
      isHeldForDesktop: () => false,
      isTurnRunning: () => false,
      isTurnRecovering: () => false,
      orcaCoordinator: () => ({
        isExecutionPaused: () => false,
        ownsCompanionProviderGroupInput: () => false,
        scheduledQuotaOrigin: () => null,
      }),
    },
    eventHub: createEventHub(),
    ownerConfirmations: confirmations,
    providerConfig: { readKey: () => null } as never,
    listProviders: (async () => ({ providers: [localProvider] })) as never,
    runtime: { owner: 'owner-close' } as never,
  });
  const owner = wireHostProviderGroupOwner(services, store, {
    codexRuntime: () => null,
    fastPolicies: () => quietFastPolicies,
    nativeHistoryLink: () => null,
    deviceLink: () => null,
    isProfileHeld: () => false,
    isMakerTurnRunning: () => false,
    isRemoteProviderInvocationAllowed: () => false,
    hostUsageService: () => null,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    pool: { legacyCanRun: () => true },
    accountFacts: factsFactory(calls),
    accounts: allocation.accounts,
    executionGate: OPEN_EXECUTION_GATE,
    executionPrerequisites: { acquireAccount: () => null, sessionSwitch: () => null },
  });
  closeOwner = () => owner.close();

  assert.ok(owner.providerGroup(), 'bundle must open with active owner and open execution gate');
  await store.storage.groups.writeProviderGroup('anthropic', {
    strategy: 'order',
    autoSwitch: true,
    members: [{ key: 'local', kind: 'local', providerId: 'anthropic', agentDeviceId: null, limit: 4, weight: 1, paused: false }],
  });
  const claim = store.execution.send.claim('s-close-deadlock', { providerId: 'anthropic' });
  assert.ok(claim, 'open bundle execution must claim group session');

  const storedRow = await readProviderGroupSessionRow(db, 's-close-deadlock');
  assert.ok(storedRow, 'seeded session row must be readable');
  const entered = Promise.withResolvers<void>();
  let observedBundleClosed = false;
  const pending = claim.executor.execute(
    {
      sessionId: 's-close-deadlock',
      source: null,
      phase: 'first',
      row: storedRow,
      signal: new AbortController().signal,
      assertSessionCurrent() {},
      assertCallerCurrent() {},
      registerReplyCheck() {},
    },
    async () => {
      calls.push('in-flight entered');
      entered.resolve();
      for (let i = 0; i < 64 && owner.providerGroup() !== null; i += 1) {
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.equal(owner.providerGroup(), null, 'owner.close must close the runtime bundle concurrently rather than deadlocking on store.execution.drained');
      observedBundleClosed = true;
      calls.push('bundle closed');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(calls.includes('facts close'), false, 'pool must not close while in-flight execution is still running');
      assert.equal(calls.includes('accounts close'), false, 'accounts must not close while in-flight execution is still running');
      calls.push('in-flight exited');
      return { kind: 'not-started', error: new Error('[PRECONDITION_FAILED] owner closing') };
    },
  );
  void pending.then(() => entered.reject(new Error('execute resolved before entering dispatch')), err => entered.reject(err));

  await entered.promise;
  await owner.close();
  await assert.rejects(pending, /Provider execution authority unavailable/);
  assert.equal(observedBundleClosed, true);
  assert.deepEqual(calls, ['wrap', 'in-flight entered', 'bundle closed', 'in-flight exited', 'facts close', 'base facts close', 'accounts close']);
});

test('owner remote assembly rejects multi-part usage-part on first chunk when partyUsage is absent or null', async t => {
  const clock = manualTimers();
  const profileDir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'provider-group-usage-shortcircuit-'));
  configureAppDataDir(profileDir);
  configureUserDataDir(profileDir);
  commitVolatileAppSession('cloud', 'owner-usage-shortcircuit');
  const dbPath = path.join(profileDir, 'usage-shortcircuit.sqlite');
  const handle = new Database(dbPath);
  const db = drizzle(handle, { schema });
  const client = createDbClientForHandle({ db: handle, drizzle: db });
  setCurrentDbClient(client, 'owner-usage-shortcircuit');
  t.after(() => {
    clearCurrentDbClient(client);
    handle.close();
    commitVolatileAppSession('signed-out', null);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const runCase = async (
    partyUsage?: () => { acceptReport: (controller: string, report: unknown, admit: () => void) => Promise<boolean> } | null,
    afterFirstRefusal?: () => void,
    afterAccepted?: () => void,
  ) => {
    const store = createHostProviderGroupStore(clock.timers);
    const lease = { profile: profileDir, assertCurrent() {} };
    const confirmations = createHostConfirmations({ current: () => true });
    t.after(() => confirmations.close());
    const localProvider = {
      id: 'anthropic', name: 'Claude', source: 'builtin', auth: { method: 'oauth', native: 'claude' },
      agents: ['claude-code'], connected: true, remoteInvocationEnabled: true,
      models: { 'claude-code': [{ id: 'claude-test', name: 'Test', contextWindow: 200_000, efforts: [], defaultEffort: null }] },
      routing: { 'claude-code': {} },
    };
    const services = Object.assign(ownerServices(profileDir), {
      sessionControlAdmission: { current: () => lease, issue: () => lease, assertCurrent() {} } as never,
      taskWriteAdmission: {
        readOwnerStamp: () => getActiveDataOwnerPushStamp(),
        isOwnerBoundaryPending: () => false,
        profileHoldGeneration: () => 0,
        assertWritable() {},
      },
      inputQueue: {
        isHeldForDesktop: () => false,
        isTurnRunning: () => false,
        isTurnRecovering: () => false,
        orcaCoordinator: () => ({
          isExecutionPaused: () => false,
          ownsCompanionProviderGroupInput: () => false,
          scheduledQuotaOrigin: () => null,
        }),
      },
      eventHub: createEventHub(),
      ownerConfirmations: confirmations,
      providerConfig: { readKey: () => null } as never,
      listProviders: (async () => ({ providers: [localProvider] })) as never,
      runtime: { owner: 'owner-usage-shortcircuit' } as never,
    });
    const deviceLink = {
      getSelfDeviceId: () => 'here',
      getRemoteLinkCloseEpoch: () => 0,
      onRemoteLinkClosed: () => () => {},
      onRemotePushChannel: () => () => {},
      readDeviceLinkSettings: () => ({ agentNetOnlyEncrypted: false }),
      listAccountDevices: async () => ({ devices: [] }),
      remoteControlAccess: () => ({ allowed: true }),
      remoteAgentTurnRunningProviders: () => [] as string[],
      settingsRevocation: {
        epoch: () => 0,
        isControllerRevoked: () => false,
        onChange: () => () => {},
        capture: (target: unknown) => ({ state: 'current' as const, target, epoch: 0 }),
        assertCurrent() {},
      },
      captureRemoteAgentAccess: () => () => {},
      invokeRemoteWorker: async () => null,
    };
    const owner = wireHostProviderGroupOwner(services, store, {
      codexRuntime: () => null,
      fastPolicies: () => quietFastPolicies,
      nativeHistoryLink: () => null,
      deviceLink: () => deviceLink as never,
      isProfileHeld: () => false,
      isMakerTurnRunning: () => false,
      isRemoteProviderInvocationAllowed: () => true,
      hostUsageService: () => null,
      withAvailabilityPolicyMutation: async (_providerId, work) => work(),
      executionGate: OPEN_EXECUTION_GATE,
      executionPrerequisites: { acquireAccount: () => null, sessionSwitch: () => null },
      ...(partyUsage ? { partyUsage: partyUsage as never } : {}),
    });
    try {
      assert.ok(owner.providerGroup(), 'bundle must open before remote usage check');
      const part = {
        action: 'usage-part',
        seq: 1,
        sinceDay: null,
        total: 2,
        offset: 0,
        rows: [['2027-01-01', 'anthropic', 'device:peer-dev:anthropic', 'claude-code', 'claude-test', 1, 10, 5, 0, 0, 0, 1_766_000_000_000]],
      };
      await assert.rejects(
        runDeviceLinkInvokeContext(
          { channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: 'peer-dev' },
          () => store.remote.handler.handle('peer-dev', part),
        ),
        /UNSUPPORTED_CAPABILITY/,
      );
      if (afterFirstRefusal) {
        afterFirstRefusal();
        const accepted = await runDeviceLinkInvokeContext(
          { channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: 'peer-dev' },
          () => store.remote.handler.handle('peer-dev', {
            action: 'usage',
            seq: 2,
            sinceDay: null,
            rows: part.rows,
          }),
        );
        assert.deepEqual(accepted, {});
      }
      if (afterAccepted) {
        afterAccepted();
        await assert.rejects(
          runDeviceLinkInvokeContext(
            { channel: PROVIDER_GROUP_REMOTE_CHANNEL, controllerDeviceId: 'peer-dev' },
            () => store.remote.handler.handle('peer-dev', { ...part, seq: 3 }),
          ),
          /UNSUPPORTED_CAPABILITY/,
        );
      }
    } finally {
      await owner.close();
    }
  };

  await runCase(undefined);
  await runCase(() => null);
  let writer: { acceptReport: (controller: string, report: unknown, admit: () => void) => Promise<boolean> } | null = null;
  let acceptedCount = 0;
  await runCase(
    () => writer,
    () => {
      writer = {
        async acceptReport(_controller, _report, admit) {
          admit();
          acceptedCount += 1;
          return true;
        },
      };
    },
    () => {
      writer = null;
    },
  );
  assert.equal(acceptedCount, 1);
});
