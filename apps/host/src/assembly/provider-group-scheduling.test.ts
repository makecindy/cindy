import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readProviderGroupCooling } from '../../../desktop/src/main/provider-group/coolingStore.js';
import type { ProviderGroupConfig } from '../../../desktop/src/shared/providerGroup.js';
import { SUBSCRIPTION_ACCOUNTS_CHANGED } from '../../../desktop/src/shared/subscriptionAccounts.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { hostProviderGroupScheduling, type ProviderGroupAccountEvents } from './provider-group-scheduling.js';
import { createHostGroupStorage, type HostGroupWriterPolicy } from './provider-group-storage.js';

const profile = mkdtempSync(path.join(os.tmpdir(), 'host-group-scheduling-'));
configureHostOwner({ userDataDir: profile, ownerId: 'group-scheduling-owner', mode: 'cloud' });
test.after(() => rmSync(profile, { recursive: true, force: true }));

const writer: HostGroupWriterPolicy = { check() {}, withAvailabilityPolicyMutation: (_providerId, task) => task() };
const refused = () => { throw new Error('[PRECONDITION_FAILED] Profile held'); };

function setup() {
  const listeners = new Set<Parameters<ProviderGroupAccountEvents['subscribe']>[0]>();
  const events: ProviderGroupAccountEvents = {
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
  const storage = createHostGroupStorage(() => writer);
  const writes: string[] = [];
  const scheduling = hostProviderGroupScheduling(events, {
    ...storage,
    withWriter: task => { writes.push('writer'); return storage.withWriter(task); },
  });
  const publish = (event: unknown) => { for (const listener of [...listeners]) listener(event as never); };
  return { scheduling, storage, writes, listeners, publish };
}

test('only subscription account changes on the Host event bus reach the group, carrying the reset account and the usage or load change', () => {
  const s = setup();
  const seen: unknown[][] = [];
  const off = s.scheduling.onSubscriptionAccountsChanged((...event) => { seen.push(event); });
  const change = (payload: unknown, channel = SUBSCRIPTION_ACCOUNTS_CHANGED, type = 'plugin_push') => s.publish({ type, channel, payload });
  change({ providerId: 'openai', resetAccountId: 'account-1' });
  change({ providerId: 'anthropic', change: 'usage' });
  change({ providerId: 'openai', change: 'load', resetAccountId: 7 });
  change({ providerId: 'plugin-engine:lab', change: 'usage' });
  change({ providerId: 'openai', change: 'other' });
  change(null);
  change({ providerId: 'openai' }, 'provider-group:changed');
  change({ providerId: 'openai' }, SUBSCRIPTION_ACCOUNTS_CHANGED, 'session_changed');
  assert.deepEqual(seen, [
    ['openai', 'account-1', undefined], ['anthropic', undefined, 'usage'], ['openai', undefined, 'load'], ['openai', undefined, undefined],
  ]);
  off();
  assert.equal(s.listeners.size, 0);
});

test('a group without legacy local accounts is ready without the Host writer, and a legacy one is imported inside the writer under the owner check', async () => {
  const s = setup();
  await s.storage.groups.writeProviderGroup('anthropic', { members: [{ key: 'local', kind: 'local', agentDeviceId: null, providerId: 'anthropic', limit: 2, weight: 1, paused: false }] } as unknown as ProviderGroupConfig);
  await s.scheduling.prepareGroup('anthropic', () => {});
  await s.scheduling.prepareGroup('missing', () => {});
  assert.deepEqual(s.writes, []);

  const legacy = { members: [{ kind: 'local' }], localAccountIds: ['work-key'] } as unknown as ProviderGroupConfig;
  await s.storage.groups.writeProviderGroup('lab-key', legacy);
  const stored = s.storage.groups.readProviderGroup('lab-key');
  assert.deepEqual(stored?.localAccountIds, ['work-key']);
  await assert.rejects(s.scheduling.prepareGroup('lab-key', refused), /Profile held/);
  assert.deepEqual(s.writes, ['writer']);
  assert.deepEqual(s.storage.groups.readProviderGroup('lab-key'), stored);
  await assert.rejects(s.scheduling.prepareGroup('lab-key', () => {}), /Subscription pool not available/);
  assert.deepEqual(s.writes, ['writer', 'writer']);
  assert.deepEqual(s.storage.groups.readProviderGroup('lab-key'), stored);
});

test('cooling is merged into the owner cooling file under the owner check, and a refused check writes nothing', async () => {
  const s = setup();
  const until = Date.now() + 3_600_000;
  await s.scheduling.writeCooling({ anthropic: { local: { '': until } } }, () => {});
  assert.deepEqual(readProviderGroupCooling().anthropic, { local: { '': until } });
  await assert.rejects(s.scheduling.writeCooling({ anthropic: { backup: { '': until } } }, refused), /Profile held/);
  assert.deepEqual(readProviderGroupCooling().anthropic, { local: { '': until } });
  const memberKey = 'share:guest:anthropic';
  const recovered = { providerId: 'anthropic', memberKey, scope: 'claude:opus', until };
  await s.scheduling.writeCooling({ anthropic: { [memberKey]: { 'claude:opus': until } } }, () => {});
  await assert.rejects(s.scheduling.writeCooling({}, refused, recovered), /Profile held/);
  assert.deepEqual(readProviderGroupCooling().anthropic[memberKey], { 'claude:opus': until });
  await s.scheduling.writeCooling({}, () => {}, recovered);
  assert.deepEqual(readProviderGroupCooling().anthropic, { local: { '': until } });
});
