import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import type { HostProviderGroupCommandSources } from '../../../assembly/provider-group-command.js';
import { createHostGroupStorage, type HostGroupWriterPolicy } from '../../../assembly/provider-group-storage.js';
import type { HostProviderGroupRuntimeDeps } from '../../provider-group-runtime.js';
import type { ProviderGroupInputOwner, ProviderGroupOwnerInputs } from './hostInputsCore.ts';
import {
  createProviderGroupHostRuntime, createProviderGroupWriterSlot, type ProviderGroupCutoverSources, type ProviderGroupHostRuntimeSources,
  type ProviderGroupReceivedShareAccess,
} from './hostRuntimeCore.ts';

function harness(t: TestContext) {
  const client = {} as Parameters<typeof setCurrentDbClient>[0];
  setCurrentDbClient(client, 'owner-a');
  t.after(() => clearCurrentDbClient(client));
  let holdGeneration = 0, link: unknown = null, inputGeneration = 1;
  const opened: ProviderGroupInputOwner[] = [];
  const listeners = new Set<() => void>();
  const captured = { runtime: [] as HostProviderGroupRuntimeDeps[], command: [] as HostProviderGroupCommandSources[], warnings: [] as string[], poolViews: [] as string[] };
  const scheduled = {
    probes: [] as ((sessionId: string) => boolean)[], running: new Set<string>(), cooling: [] as string[], coolingFails: false,
    prepared: [] as string[], recovered: [] as string[][], refreshed: [] as number[], accountListeners: new Set<unknown>(),
  };
  const invalidated: string[] = [];
  const guestAccess = {
    shareId: 'share-1', memberId: 'member-1', hostDeviceId: 'host-1', accessEpoch: 1, refusal: 0,
    revocation: {} as never, assertCurrent() {},
  };
  const shares = { generation: 1 as number | null, directory: true, epoch: 7, list: [] as string[], removed: ['1:share-gone', '2:share-old'] as string[], refreshed: [] as string[], changed: [] as (string | undefined)[] };
  const shareListeners = new Set<() => void>();
  const expired = (generation: number) => { if (shares.generation !== generation) throw new Error('PRECONDITION_FAILED: Provider share scope changed'); };
  const received = (): ProviderGroupReceivedShareAccess | null => {
    const generation = shares.generation;
    if (generation === null) return null;
    return {
      list: () => { expired(generation); return shares.list.map(shareId => ({ shareId, generation })) as never; },
      accessEpoch: () => { expired(generation); return shares.epoch; },
      state: () => (shares.generation === generation ? 'confirmed' : 'unavailable'),
      removed: (shareId: string) => shares.generation === generation && shares.removed.includes(`${generation}:${shareId}`),
      requests: () => { expired(generation); return { refresh: async (reason: string) => { shares.refreshed.push(`${generation}:${reason}`); } }; },
    };
  };
  const shareDirectory = () => {
    const generation = shares.generation;
    if (generation === null || !shares.directory) return null;
    return {
      captureShareGuestAccess: () => { expired(generation); return { ...guestAccess, assertCurrent() { expired(generation); } }; },
      readCatalog: async (_shareId: string, _args: unknown[], guard: { assertCurrent(): void }) => {
        expired(generation);
        guard.assertCurrent();
        return { ok: true, result: [generation] } as never;
      },
    };
  };
  const writer = createProviderGroupWriterSlot();
  const sources: ProviderGroupHostRuntimeSources = {
    profileDir: '/profile',
    scope: {
      readOwnerStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }) as never,
      ownerKey: () => 'owner-a',
      isBoundaryPending: () => false,
      admission: () => lease,
      isHeldForDesktop: () => false,
      profileHoldGeneration: () => holdGeneration,
      assertWritable() {},
      deviceLink: () => link as never,
      onInvalidated(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    },
    storage: createHostGroupStorage(writer.policy),
    writer,
    withAvailabilityPolicyMutation: async (_providerId, work) => work(),
    inputs: {
      generation: () => [inputGeneration],
      open(owner) {
        opened.push(owner);
        return {
          runtime: {
            pluginGroups: null, listLocalProviders: async () => [], localDeviceName: () => 'Here', localAppVersion: () => '1',
            deviceLinkEndpoint: () => undefined, readSubscriptionPoolUsage: async () => undefined,
          },
          command: { reads: { localDeviceId: () => 'here' } } as unknown as ProviderGroupOwnerInputs['command'],
          accounts: { credentials: () => null, readKey: () => null },
          session: {
            isTurnRunning: sessionId => scheduled.running.has(sessionId), isEligible: async () => true, movesSessions: () => false,
            captureSessionPatch: () => () => {},
          },
          quota: {
            readCodexRateLimits: async () => ({}),
            readPoolView: async providerId => { captured.poolViews.push(providerId); return { accounts: [{ id: 'default' }] }; },
          },
        };
      },
    },
    scheduling: {
      onSubscriptionAccountsChanged(listener) {
        scheduled.accountListeners.add(listener);
        return () => { scheduled.accountListeners.delete(listener); };
      },
      async prepareGroup(providerId, check) { check(); scheduled.prepared.push(providerId); },
      async writeCooling(value, check) {
        check();
        if (scheduled.coolingFails) throw new Error('disk full');
        scheduled.cooling.push(JSON.stringify(value));
      },
    },
    createAccounts: () => ({}) as HostProviderGroupCommandSources['accounts'],
    share: {
      receivedShares: received,
      shareDirectory,
      onReceivedChanged(listener) { shareListeners.add(listener); return () => { shareListeners.delete(listener); }; },
      shareChanged: providerId => { shares.changed.push(providerId); },
    },
    cutover: () => ({ remote: {} }) as unknown as ProviderGroupCutoverSources,
    createRuntime(deps) {
      captured.runtime.push(deps);
      return {
        attachDeviceLink: () => () => {}, captureRemoteAccess: () => () => true, router: {}, remoteClient: () => ({}),
        setTurnProbe: (probe: (sessionId: string) => boolean) => { scheduled.probes.push(probe); },
        directory: { invalidate: (deviceId: string) => { invalidated.push(deviceId); } },
        receivedShareState: () => deps.receivedShares?.state() ?? 'absent', readsSharedComputers: deps.shareDirectory !== undefined,
      } as never;
    },
    createCommand(command) {
      captured.command.push(command);
      const owner = captured.command.length;
      return { command: async () => null, close: async () => {}, startFastPolicyRefresh: () => { scheduled.refreshed.push(owner); }, captureShareRecovery: () => async ids => { scheduled.recovered.push([`owner ${owner}`, ...ids]); } };
    },
    warn: code => { captured.warnings.push(code); },
  };
  const lease = { profile: '/profile', assertCurrent() {} };
  const retire = () => { holdGeneration++; for (const listener of listeners) listener(); };
  const shareEvent = () => { for (const listener of [...shareListeners]) listener(); };
  return {
    sources, captured, scheduled, invalidated, guestAccess, writer, retire, shares, shareListeners, shareEvent, opened,
    setLink: (next: unknown) => { link = next; }, setInputGeneration: (next: number) => { inputGeneration = next; },
  };
}

test('share members, catalog reads and remote members handed to an owner are refused once it retires', async t => {
  const h = harness(t);
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.ok(runtime.providerGroupCommand());
  const deps = h.captured.runtime[0]!, command = h.captured.command[0]!, remote = command.cutover.remote;
  const shareAccess = deps.shareDirectory!.captureShareGuestAccess('share-1');
  const remoteShare = remote.shareDirectory.captureShareGuestAccess('share-1');
  const member = remote.captureRemoteAccess('peer-1');
  assert.equal(deps.receivedShares!.accessEpoch('share-1'), 7);
  assert.deepEqual(deps.receivedShares!.list(), []);
  assert.equal(deps.receivedShares!.removed!('share-gone'), true);
  assert.equal(deps.receivedShares!.removed!('share-1'), false);
  assert.deepEqual(await deps.shareDirectory!.readCatalog('share-1', [], { signal: new AbortController().signal, assertCurrent() {} }), { ok: true, result: [1] });
  assert.equal(member(), true);
  assert.equal(remote.localDeviceId(), 'here');
  remote.invalidateCatalog?.('peer-1');
  assert.deepEqual(h.invalidated, ['peer-1']);
  assert.equal(remote.lifetime.aborted, false);
  assert.equal(command.admission()?.profile, '/profile');

  h.retire();
  assert.equal(remote.lifetime.aborted, true);
  assert.equal(member(), false);
  for (const check of [() => shareAccess.assertCurrent(), () => remoteShare.assertCurrent(), () => deps.receivedShares!.list(),
    () => deps.receivedShares!.accessEpoch('share-1'), () => deps.shareDirectory!.captureShareGuestAccess('share-1'),
    () => remote.shareGuest.list(), () => remote.shareGuest.accessEpoch('share-1')]) {
    assert.throws(check, /PRECONDITION_FAILED/);
  }
  await assert.rejects(remote.shareGuest.refresh!('remote-group'), /PRECONDITION_FAILED/);
  assert.equal(remote.shareGuest.state(), 'unavailable');
  assert.deepEqual(h.shares.refreshed, []);
  await assert.rejects(deps.shareDirectory!.readCatalog('share-1', [], { signal: new AbortController().signal, assertCurrent() {} }), /PRECONDITION_FAILED/);
  assert.equal(deps.receivedShares!.state(), 'unavailable');
  assert.equal(deps.receivedShares!.removed!('share-gone'), false, 'a retired owner never reports a share as removed');
  assert.equal(deps.isBoundaryPending(), true);
  assert.equal(command.admission(), null);
  assert.equal(command.isHeldForDesktop(), true);
  assert.throws(() => command.assertWritable(), /PRECONDITION_FAILED/);
  await runtime.drained();
  assert.ok(runtime.providerGroupCommand());
  assert.equal(h.captured.runtime.length, 2);
});

test('each owner keeps its own rebalance decisions, shared by its command and bundle and refused once it retires', async t => {
  const h = harness(t);
  const runtime = createProviderGroupHostRuntime(h.sources);
  const first = runtime.current()!;
  assert.equal(h.captured.command[0]!.rebalance, first.rebalance);
  assert.equal(first.rebalance.take('s1', 'm1'), null);
  first.rebalance.failed('anthropic', 'local');
  h.retire();
  assert.throws(() => first.rebalance.take('s1', 'm1'), /PRECONDITION_FAILED\] Provider group owner retired/);
  assert.throws(() => first.rebalance.failed('anthropic', 'local'), /PRECONDITION_FAILED/);
  await runtime.drained();
  const second = runtime.current()!;
  assert.notEqual(second.rebalance, first.rebalance);
  assert.equal(h.captured.command[1]!.rebalance, second.rebalance);
  assert.equal(second.rebalance.take('s1', 'm1'), null);
});

test('each owner starts sending its group Fast policies again on its own, once', async t => {
  const h = harness(t);
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.ok(runtime.current());
  assert.ok(runtime.providerGroupCommand());
  assert.deepEqual(h.scheduled.refreshed, [1]);
  h.retire();
  await runtime.drained();
  assert.ok(runtime.current());
  assert.deepEqual(h.scheduled.refreshed, [1, 2]);
});

test('each owner gets its own quota refresh, which is refused once that owner retires', async t => {
  const h = harness(t);
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.ok(runtime.current());
  const first = h.captured.command[0]!.quota;
  h.retire();
  await assert.rejects(first.refreshAccountQuota('openai', true), /PRECONDITION_FAILED\] Provider group owner retired/);
  assert.deepEqual(h.captured.poolViews, []);
  await runtime.drained();
  assert.ok(runtime.current());
  assert.notEqual(h.captured.command[1]!.quota, first);
});

test('share reads reach whichever share generation is live at the call, while a guest access captured under the old one expires', async t => {
  const h = harness(t);
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.ok(runtime.providerGroupCommand());
  const deps = h.captured.runtime[0]!, remote = h.captured.command[0]!.cutover.remote;
  const guard = { signal: new AbortController().signal, assertCurrent() {} };
  const captured = deps.shareDirectory!.captureShareGuestAccess('share-1');

  h.shares.generation = 2;
  h.shares.list = ['share-2'];
  h.shares.epoch = 9;
  assert.deepEqual(deps.receivedShares!.list(), [{ shareId: 'share-2', generation: 2 }]);
  assert.equal(deps.receivedShares!.accessEpoch('share-2'), 9);
  assert.deepEqual([deps.receivedShares!.removed!('share-gone'), deps.receivedShares!.removed!('share-old')], [false, true]);
  assert.deepEqual(remote.shareGuest.list(), [{ shareId: 'share-2', generation: 2 }]);
  assert.equal(remote.shareGuest.accessEpoch('share-2'), 9);
  assert.deepEqual(await deps.shareDirectory!.readCatalog('share-2', [], guard), { ok: true, result: [2] });
  assert.deepEqual(await remote.shareDirectory.readCatalog('share-2', [], guard), { ok: true, result: [2] });
  await remote.shareGuest.refresh!('access-failure');
  await remote.shareGuest.refresh!();
  assert.deepEqual(h.shares.refreshed, ['2:access-failure', '2:remote-group']);
  assert.throws(() => captured.assertCurrent(), /Provider share scope changed/);
  assert.equal(h.captured.runtime.length, 1);
  assert.equal(remote.lifetime.aborted, false);
});

test('with no share generation in use, received shares read as empty, epoch 0 and unavailable, and shared computers are out of reach', async t => {
  const h = harness(t);
  h.shares.directory = false;
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.ok(runtime.providerGroupCommand());
  const deps = h.captured.runtime[0]!, command = h.captured.command[0]!, remote = command.cutover.remote;
  assert.equal(deps.shareDirectory, undefined);
  assert.equal(command.runtime.readsSharedComputers, false);

  h.shares.generation = null;
  assert.deepEqual(deps.receivedShares!.list(), []);
  assert.equal(deps.receivedShares!.accessEpoch('share-1'), 0);
  assert.equal(command.runtime.receivedShareState(), 'unavailable');
  assert.deepEqual(remote.shareGuest.list(), []);
  assert.equal(remote.shareGuest.accessEpoch('share-1'), 0);
  assert.equal(remote.shareGuest.state(), 'unavailable');
  await remote.shareGuest.refresh!('remote-group');
  assert.deepEqual(h.shares.refreshed, []);
  assert.throws(() => remote.shareDirectory.captureShareGuestAccess('share-1'), /UNSUPPORTED_CAPABILITY/);
  await assert.rejects(remote.shareDirectory.readCatalog('share-1', [], { signal: new AbortController().signal, assertCurrent() {} }), /UNSUPPORTED_CAPABILITY/);
  assert.equal(h.captured.runtime.length, 1);
  assert.equal(remote.lifetime.aborted, false);
});

test('the share directory coming or going retires the owner and frees its writer, on the share side event or else on first use', async t => {
  const h = harness(t);
  h.shares.directory = false;
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.ok(runtime.providerGroupCommand());
  const first = h.captured.command[0]!, firstPolicy = h.writer.policy()!;
  assert.equal(h.shareListeners.size, 1);

  h.shares.directory = true;
  h.shareEvent();
  assert.equal(first.cutover.remote.lifetime.aborted, true);
  assert.throws(() => firstPolicy.check(), /PRECONDITION_FAILED/);
  assert.equal(runtime.providerGroupCommand(), null);
  await runtime.drained();
  assert.equal(h.writer.policy(), null);
  assert.ok(runtime.providerGroupCommand());
  assert.ok(h.captured.runtime[1]!.shareDirectory);
  const second = h.captured.command[1]!;
  assert.equal(second.runtime.readsSharedComputers, true);
  assert.notEqual(h.writer.policy(), firstPolicy);

  h.shares.directory = false;
  assert.throws(() => second.cutover.remote.shareGuest.list(), /PRECONDITION_FAILED\] Provider group owner retired/);
  assert.equal(second.cutover.remote.lifetime.aborted, true);
  await runtime.drained();
  assert.ok(runtime.providerGroupCommand());
  assert.equal(h.captured.runtime[2]!.shareDirectory, undefined);
  await runtime.dispose();
  assert.equal(h.shareListeners.size, 0);
});

test('a group config change asks the share side to reclassify availability only while its owner is live', async t => {
  const h = harness(t);
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.ok(runtime.providerGroupCommand());
  const command = h.captured.command[0]!;
  command.shareChanged!('anthropic');
  assert.deepEqual(h.shares.changed, ['anthropic']);

  h.retire();
  command.shareChanged!('anthropic');
  assert.deepEqual(h.shares.changed, ['anthropic']);
  await runtime.dispose();
});

test('the Host group writer binds to one owner at a time, and an owner that finds it taken does not open', async t => {
  const h = harness(t);
  const foreign: HostGroupWriterPolicy = { check() {}, withAvailabilityPolicyMutation: async (_id, work) => work() };
  h.writer.bind(foreign);
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.equal(runtime.providerGroupCommand(), null);
  assert.deepEqual(h.captured.warnings, ['PROVIDER_GROUP_OWNER_OPEN_FAILED']);
  assert.equal(h.captured.runtime.length, 0);
  assert.equal(h.writer.policy(), foreign);

  h.writer.release(foreign);
  assert.ok(runtime.providerGroupCommand());
  const bound = h.writer.policy()!;
  assert.notEqual(bound, foreign);
  assert.throws(() => h.writer.bind(foreign), /PRECONDITION_FAILED/);
  h.writer.release(foreign);
  assert.equal(h.writer.policy(), bound);
  await runtime.dispose();
  assert.equal(h.writer.policy(), null);
});

test('an entry handed to the owner that finds the identity moved without any event refuses and retires the owner on that first use', async t => {
  const h = harness(t);
  const first = { name: 'first link' }, second = { name: 'second link' };
  h.setLink(first);
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.ok(runtime.providerGroupCommand());
  const deps = h.captured.runtime[0]!, command = h.captured.command[0]!;
  assert.equal(deps.deviceLink(), first);
  assert.equal(deps.isBoundaryPending(), false);

  h.setLink(second);
  assert.equal(runtime.live(), true);
  assert.equal(deps.deviceLink(), null);
  assert.equal(runtime.live(), false);
  assert.equal(command.cutover.remote.lifetime.aborted, true);
  assert.equal(deps.isBoundaryPending(), true);
  assert.equal(command.admission(), null);
  await runtime.drained();
  assert.equal(h.writer.policy(), null);
  assert.ok(runtime.providerGroupCommand());
  assert.equal(h.captured.runtime[1]!.deviceLink(), second);
});

test('each owner opens the Host inputs once with its own stamp and link, and a new Host service generation retires it on first use', async t => {
  const h = harness(t);
  const link = { name: 'link' };
  h.setLink(link);
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.ok(runtime.providerGroupCommand());
  assert.equal(h.opened.length, 1);
  const first = h.opened[0]!, policy = h.writer.policy()!;
  assert.deepEqual([first.stamp, first.link, first.live()], [{ dataOwnerId: 'owner-a', ownerGeneration: 1 }, link, true]);

  h.setInputGeneration(2);
  assert.equal(first.live(), false);
  assert.throws(() => policy.check(), /PRECONDITION_FAILED\] Provider group owner retired/);
  assert.equal(runtime.live(), false);
  await runtime.drained();
  assert.equal(h.writer.policy(), null);
  assert.ok(runtime.providerGroupCommand());
  assert.equal(h.opened.length, 2);
  assert.equal(h.opened[1]!.live(), true);
  assert.equal(first.live(), false);
});

test('each owner runtime counts a bound turn as running from that owner session ports, and the probe goes quiet once the owner retires', async t => {
  const h = harness(t);
  const runtime = createProviderGroupHostRuntime(h.sources);
  assert.ok(runtime.current());
  const [probe] = h.scheduled.probes;
  h.scheduled.running.add('s1');
  assert.deepEqual([probe!('s1'), probe!('s2')], [true, false]);
  h.retire();
  assert.equal(probe!('s1'), false);
  await runtime.drained();
  assert.ok(runtime.current());
  assert.equal(h.scheduled.probes.length, 2);
  assert.equal(h.scheduled.probes[1]!('s1'), true);
});

test('the scheduling an owner runtime runs with is the owner bundle scheduling, writing cooling and preparing groups under that owner writer and recovering shares through its command', async t => {
  const h = harness(t);
  const runtime = createProviderGroupHostRuntime(h.sources);
  const bundle = runtime.current()!;
  const deps = h.captured.runtime[0]!;
  assert.equal(deps.scheduling, bundle.scheduling);
  const cooling = { anthropic: { local: { '': 1_900_000_000_000 } } };
  deps.scheduling!.writeCooling(cooling);
  await deps.scheduling!.prepareGroup('openai');
  const recover = deps.scheduling!.captureShareRecovery!();
  await recover(['share:a']);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([h.scheduled.cooling, h.scheduled.prepared, h.scheduled.recovered], [[JSON.stringify(cooling)], ['openai'], [['owner 1', 'share:a']]]);
  h.scheduled.coolingFails = true;
  deps.scheduling!.writeCooling(cooling);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.captured.warnings, ['PROVIDER_GROUP_COOLING_WRITE_FAILED']);
  h.scheduled.coolingFails = false;
  deps.scheduling!.onSubscriptionAccountsChanged(() => {});
  assert.equal(h.scheduled.accountListeners.size, 1);

  h.retire();
  assert.equal(h.scheduled.accountListeners.size, 0);
  deps.scheduling!.writeCooling(cooling);
  await assert.rejects(deps.scheduling!.prepareGroup('openai'), /PRECONDITION_FAILED/);
  await recover(['share:b']);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([h.scheduled.cooling.length, h.scheduled.prepared, h.scheduled.recovered.length, h.captured.warnings.length], [1, ['openai'], 1, 1]);
  await runtime.drained();
  const next = runtime.current()!;
  assert.notEqual(next.scheduling, bundle.scheduling);
  assert.equal(h.captured.runtime[1]!.scheduling, next.scheduling);
});
