import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../../desktop/src/main/localDb/client/current.js';
import type { HostProviderGroupCommandSources } from '../../../assembly/provider-group-command.js';
import { createHostGroupStorage, type HostGroupWriterPolicy } from '../../../assembly/provider-group-storage.js';
import type { HostProviderGroupRuntimeDeps } from '../../provider-group-runtime.js';
import {
  createProviderGroupHostRuntime, createProviderGroupWriterSlot, type ProviderGroupHostRuntimeSources, type ProviderGroupShareSources,
} from './hostRuntimeCore.ts';

function harness(t: TestContext) {
  const client = {} as Parameters<typeof setCurrentDbClient>[0];
  setCurrentDbClient(client, 'owner-a');
  t.after(() => clearCurrentDbClient(client));
  let holdGeneration = 0, link: unknown = null;
  const listeners = new Set<() => void>();
  const captured = { runtime: [] as HostProviderGroupRuntimeDeps[], command: [] as HostProviderGroupCommandSources[], warnings: [] as string[] };
  const invalidated: string[] = [];
  const guestAccess = {
    shareId: 'share-1', memberId: 'member-1', hostDeviceId: 'host-1', accessEpoch: 1, refusal: 0,
    revocation: {} as never, assertCurrent() {},
  };
  const directory = {
    captureShareGuestAccess: () => guestAccess,
    readCatalog: async (_shareId: string, _args: unknown[], guard: { assertCurrent(): void }) => {
      guard.assertCurrent();
      return { ok: true, result: [] } as never;
    },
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
    runtime: {
      pluginGroups: null, listLocalProviders: async () => [], localDeviceName: () => 'Here', localAppVersion: () => '1',
      deviceLinkEndpoint: () => undefined, readSubscriptionPoolUsage: async () => undefined,
    },
    command: { reads: { localDeviceId: () => 'here' } } as unknown as ProviderGroupHostRuntimeSources['command'],
    accounts: () => ({}) as HostProviderGroupCommandSources['accounts'],
    share: (): ProviderGroupShareSources => ({
      receivedShares: { list: () => [], accessEpoch: () => 7, state: () => 'confirmed' },
      shareDirectory: directory,
      cutover: { remote: { shareDirectory: directory } } as unknown as ProviderGroupShareSources['cutover'],
    }),
    createRuntime(deps) {
      captured.runtime.push(deps);
      return {
        attachDeviceLink: () => () => {}, captureRemoteAccess: () => () => true, router: {}, remoteClient: () => ({}),
        directory: { invalidate: (deviceId: string) => { invalidated.push(deviceId); } },
        receivedShareState: () => deps.receivedShares?.state() ?? 'absent', readsSharedComputers: true,
      } as never;
    },
    createCommand(command) {
      captured.command.push(command);
      return { command: async () => null, close: async () => {} };
    },
    warn: code => { captured.warnings.push(code); },
  };
  const lease = { profile: '/profile', assertCurrent() {} };
  const retire = () => { holdGeneration++; for (const listener of listeners) listener(); };
  return { sources, captured, invalidated, guestAccess, writer, retire, setLink: (next: unknown) => { link = next; } };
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
  assert.deepEqual(await deps.shareDirectory!.readCatalog('share-1', [], { signal: new AbortController().signal, assertCurrent() {} }), { ok: true, result: [] });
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
    () => deps.receivedShares!.accessEpoch('share-1'), () => deps.shareDirectory!.captureShareGuestAccess('share-1')]) {
    assert.throws(check, /PRECONDITION_FAILED/);
  }
  await assert.rejects(deps.shareDirectory!.readCatalog('share-1', [], { signal: new AbortController().signal, assertCurrent() {} }), /PRECONDITION_FAILED/);
  assert.equal(deps.receivedShares!.state(), 'unavailable');
  assert.equal(deps.isBoundaryPending(), true);
  assert.equal(command.admission(), null);
  assert.equal(command.isHeldForDesktop(), true);
  assert.throws(() => command.assertWritable(), /PRECONDITION_FAILED/);
  await runtime.drained();
  assert.ok(runtime.providerGroupCommand());
  assert.equal(h.captured.runtime.length, 2);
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
