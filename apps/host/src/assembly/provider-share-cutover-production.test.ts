import '../boot-settings.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { shareActivationFixture } from '../test-support/provider-share-activation-fixture.ts';
import { DEVICE } from '../test-support/provider-share-world.ts';
import {
  wireHostProviderShareCutover, type HostProviderShareCutoverRuntime, type HostProviderShareCutoverServices,
} from './provider-share-cutover-production.ts';
import { attachProviderShareEntry } from './wiring/provider-share.ts';

const refuse = (name: string) => () => assert.fail(`${name} was read`);

test('the production wiring brings up the plain device link and keeps sharing closed until the provider group owner is up', async t => {
  for (const channel of ['provider-group:command', 'provider-share:command']) assert.ok(HOST_IPC_ENTRIES.some(entry => entry.channel === channel), channel);
  const f = await shareActivationFixture(t, { form: 'unattended' });
  const writable = new Set<() => void>();
  const services = Object.assign(f.sources.directory.services, {
    eventHub: f.hub, profileHolds: { subscribe: () => () => {} }, profileWritableListeners: writable, layout: { version: 'test' }, runtime: { owner: f.owner },
    inputQueue: { isHeldForDesktop: () => f.state.held, profileHoldGeneration: () => f.state.hold }, agentGraph: null, providerConfig: null,
    currentGateway: refuse('gateway'), listProviders: refuse('providers'),
    hostModelGroups: { refresh: refuse('model catalog') }, hostProviderBindings: { readProviderGroupBinding: refuse('bindings') }, hostProviderGroups: { readProviderGroup: refuse('groups') },
  }) as unknown as HostProviderShareCutoverServices;
  const built: unknown[] = [];
  let stops = 0;
  const cutover = wireHostProviderShareCutover(services, {
    groupOwner: () => null, deviceLink: () => null, onDesktopSettingsCommitted: () => () => {},
    buildLink(directory) { built.push(directory); return { stop() { stops++; } }; },
    confirmations: () => null, pluginEngines: refuse('plugin engines'), remoteAccess: refuse('remote access'), usageService: refuse('usage'),
    enterpriseQuota: refuse('quota'), credentials: refuse('credentials'), availabilityPolicy: refuse('availability'), fastPolicies: refuse('fast policies'),
    pricing: { getGatewayModelPricing: refuse('pricing') },
  } satisfies HostProviderShareCutoverRuntime);
  t.after(() => cutover.close());
  const files = f.files([f.profile]), { reads } = f.seen, posts = [...f.seen.posts];

  assert.throws(() => attachProviderShareEntry(services, () => null), /already attached/);
  assert.deepEqual(cutover.decide(), { state: 'refused', reason: 'group-not-switched' });
  await cutover.begin();
  for (const listener of [...writable]) listener();
  assert.deepEqual([built, cutover.entry(), cutover.boundary.lifecycle.owned.selfDeviceId()], [[null], null, DEVICE]);
  assert.deepEqual([f.files([f.profile]), f.seen.reads, f.seen.posts], [files, reads, posts]);
  await cutover.retire();
  assert.equal(stops, 1);
});
