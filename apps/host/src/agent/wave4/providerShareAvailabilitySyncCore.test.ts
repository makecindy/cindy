import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { ProviderShareOwned } from '@cindy/device-link';
import type { ProviderView } from '@cindy/model-providers';
import type { ProviderGroupConfig } from '../../../../desktop/src/shared/providerGroup.js';
import { resetStandbyPublishBackoff } from '../../../../desktop/src/main/device-link/providerShareAvailabilityBackoff.js';
import {
  createShareAvailabilityPublisher,
  type ShareAvailabilityPublisherPorts,
} from '../../../../desktop/src/main/device-link/providerShareAvailabilityPublisherCore.js';
import {
  createProviderShareAvailabilitySync,
  PROVIDER_SHARE_AVAILABILITY_SYNC,
  type ProviderShareAvailabilitySyncSources,
  type ProviderShareAvailabilityTimers,
} from './providerShareAvailabilitySyncCore.js';

const src = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const SELF = 'device-self';

function share(shareId: string, overrides: Partial<ProviderShareOwned> = {}): ProviderShareOwned {
  return {
    shareId, providerId: 'group-1', providerLabel: 'Group', hostDeviceId: SELF, createdAt: '2026-12-01T00:00:00.000Z',
    members: [{ memberId: 'm1', joinedAt: '2026-12-02T00:00:00.000Z', status: 'active' }] as ProviderShareOwned['members'],
    requests: [],
    ...overrides,
  };
}

function fakeTimers() {
  const intervals = new Set<() => void>();
  const timeouts = new Map<number, () => void>();
  let next = 0;
  const timers: ProviderShareAvailabilityTimers = {
    setInterval: work => { intervals.add(work); return work; },
    clearInterval: handle => { intervals.delete(handle as () => void); },
    setTimeout: work => { next += 1; timeouts.set(next, work); return next; },
    clearTimeout: handle => { timeouts.delete(handle as number); },
  };
  return {
    timers,
    tick() { for (const work of intervals) work(); },
    fire() { const pending = [...timeouts.values()]; timeouts.clear(); for (const work of pending) work(); },
    counts: () => ({ intervals: intervals.size, timeouts: timeouts.size }),
  };
}

function syncHarness(overrides: Partial<ProviderShareAvailabilitySyncSources> = {}) {
  const calls: string[] = [];
  const state = { shares: [share('s1'), share('s2')] as ProviderShareOwned[], legacy: true, routed: new Set<string>() };
  const clock = fakeTimers();
  const sources: ProviderShareAvailabilitySyncSources = {
    shares: () => state.shares,
    deviceId: () => SELF,
    agentNet: { allowsLegacy: () => state.legacy, route: id => state.routed.has(id) ? { id } : null },
    publish: async shares => { calls.push(`publish:${shares.map(row => row.shareId).join(',')}`); },
    usage: { flush: async () => { calls.push('flush'); }, import: async id => { calls.push(`import:${id}`); } },
    resetPublishBackoff: options => { calls.push(`reset-publish:${options?.kind ?? '*'}:${options?.shareId ?? '*'}`); },
    resetUsageBackoff: options => { calls.push(`reset-usage:${options?.shareId ?? '*'}`); },
    warn: (message, details) => { calls.push(`warn:${message}:${String(details.error)}`); },
    timers: clock.timers,
    ...overrides,
  };
  return { calls, state, clock, sync: createProviderShareAvailabilitySync(sources) };
}

test('the availability sync is loaded only by its gate, the share command and the Host sources', () => {
  const importers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name) && entry.name !== 'desktop-module-setters.ts'
        && /providerShareAvailabilitySyncCore|providerShareAvailabilityPublisherCore/.test(fs.readFileSync(file, 'utf8'))) importers.push(path.relative(src, file));
    }
  };
  walk(src);
  assert.deepEqual(importers, [
    path.join('agent', 'wave4', 'providerShareAvailabilityGateCore.ts'),
    path.join('assembly', 'provider-share-command.ts'),
    path.join('assembly', 'provider-share-host-sources.ts'),
  ]);
});

test('nothing runs before start, and stop clears the timer and pending work', async () => {
  const { sync, calls, clock } = syncHarness();
  sync.queue({ publish: true });
  sync.sharesChanged();
  await sync.idle();
  assert.deepEqual(calls, []);
  sync.start();
  assert.deepEqual(clock.counts(), { intervals: 1, timeouts: 0 });
  sync.policyChanged();
  assert.equal(clock.counts().timeouts, 1);
  sync.stop();
  assert.deepEqual(clock.counts(), { intervals: 0, timeouts: 0 });
  clock.tick();
  await sync.idle();
  assert.equal((calls as string[]).some(call => call.startsWith('publish:')), false);
});

test('legacy shares hosted here are published; Agent-Net shares are reported unsupported and never published', async () => {
  const { sync, calls, state } = syncHarness();
  state.shares = [share('s1'), share('s2'), share('s3', { hostDeviceId: 'other' }), share('s4', { providerId: 'acp-plugin:example:agent' })];
  state.routed.add('s2');
  sync.start();
  sync.queue({ publish: true });
  await sync.idle();
  assert.deepEqual(calls, ['publish:s1']);
  assert.deepEqual(sync.unsupported(), ['s2']);
});

test('an encrypted-only policy or a missing route port publishes nothing', async () => {
  const encrypted = syncHarness();
  encrypted.state.legacy = false;
  encrypted.sync.start();
  encrypted.sync.queue({ publish: true, usage: true });
  await encrypted.sync.idle();
  assert.deepEqual(encrypted.calls, []);
  assert.deepEqual(encrypted.sync.unsupported(), ['s1', 's2']);
  const unrouted = syncHarness({ agentNet: undefined });
  unrouted.sync.start();
  unrouted.sync.queue({ publish: true, usage: true });
  await unrouted.sync.idle();
  assert.deepEqual(unrouted.calls, []);
  const throwing = syncHarness();
  throwing.state.routed = { has: () => { throw Error('vault locked'); } } as unknown as Set<string>;
  throwing.sync.start();
  throwing.sync.queue({ publish: true });
  await throwing.sync.idle();
  assert.deepEqual(throwing.calls, []);
});

test('the periodic tick publishes and imports usage; a failed task is logged and the rest still run', async () => {
  const { sync, calls, clock } = syncHarness({ publish: async () => { throw Error('offline'); } });
  sync.start();
  clock.tick();
  await sync.idle();
  assert.deepEqual(calls, ['warn:shared standby synchronization unavailable:Error: offline', 'flush', 'import:s1', 'import:s2']);
});

test('policy changes reset that provider\'s backoff and publish once after the debounce', async () => {
  const { sync, calls, clock, state } = syncHarness();
  state.shares = [share('s1'), share('s2', { providerId: 'group-2' })];
  sync.start();
  sync.policyChanged('group-1');
  sync.policyChanged('group-1');
  assert.equal(clock.counts().timeouts, 1);
  assert.deepEqual(calls, ['reset-publish:bad_request:s1', 'reset-publish:conflict:s1', 'reset-publish:bad_request:s1', 'reset-publish:conflict:s1']);
  clock.fire();
  await sync.idle();
  assert.deepEqual(calls.slice(4), ['publish:s1,s2']);
  assert.equal(PROVIDER_SHARE_AVAILABILITY_SYNC.policyDebounceMs, 500);
});

test('only changed shares reset backoff, and an unchanged snapshot does not republish', async () => {
  const { sync, calls, state } = syncHarness({ usage: undefined });
  sync.start();
  sync.sharesChanged();
  await sync.idle();
  assert.deepEqual(calls, ['reset-publish:*:s1', 'reset-usage:s1', 'reset-publish:*:s2', 'reset-usage:s2', 'publish:s1,s2']);
  calls.length = 0;
  sync.sharesChanged();
  await sync.idle();
  assert.deepEqual(calls, []);
  state.shares = [share('s1'), share('s2', { members: [] })];
  sync.sharesChanged();
  await sync.idle();
  assert.deepEqual(calls, ['reset-publish:*:s2', 'reset-usage:s2', 'publish:s1,s2']);
});

test('work queued while a publish is running is coalesced into one more pass', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let runs = 0;
  const { sync } = syncHarness({ usage: undefined, publish: async () => { runs += 1; if (runs === 1) await gate; } });
  sync.start();
  sync.queue({ publish: true });
  sync.queue({ publish: true });
  sync.queue({ publish: true });
  release();
  await sync.idle();
  assert.equal(runs, 2);
});

const group = { providerId: 'group-1', name: 'Group', members: [], allowFast: true } as unknown as ProviderGroupConfig;
const model = { id: 'claude-x', name: 'Claude X', efforts: ['high'], defaultEffort: 'high', contextWindow: 200_000 };
const source = { id: 'group-1', connected: true, models: { 'claude-code': [model] } } as unknown as ProviderView;
const memberView = { id: 'anthropic', connected: true, source: 'builtin', models: { 'claude-code': [model] } } as unknown as ProviderView;

function publisherHarness(overrides: Partial<ShareAvailabilityPublisherPorts> = {}) {
  const requests: Array<{ action: string; body: unknown }> = [];
  const calls: string[] = [];
  let revision = 7;
  const ports: ShareAvailabilityPublisherPorts = {
    captureManagement: () => () => undefined,
    publishKey: shareId => `owner-a:${shareId}`,
    legacyAllowed: () => true,
    agentNetShare: () => false,
    receivedLocalShare: () => null,
    reshares: () => [],
    ownerQuotaAllows: () => true,
    deviceId: () => SELF,
    readGroup: () => group,
    settings: () => ({ remoteControlEnabled: true, revokedControllers: ['blocked-1'], disabledControlDeviceIds: [] }),
    remoteInvocationAllowed: () => true,
    request: async (_shareId, action, body) => {
      requests.push({ action, body });
      return (action === 'policy' ? { revision, executors: [] } : { revision: ++revision }) as never;
    },
    disable: async shareId => { calls.push(`disable:${shareId}`); },
    listProviders: async () => [source],
    resolveMembers: async () => [{
      member: { kind: 'device', providerId: 'anthropic', agentDeviceId: 'device-b', limit: 2 },
      state: 'ok', view: memberView,
    }] as never,
    outgoingFastPolicy: () => ({ revision: 3, allowFast: true }),
    memberGenerationReady: () => true,
    allowsDelegatedExecution: () => true,
    rememberShare: async shareId => { calls.push(`remember:${shareId}`); },
    withLock: work => work(),
    log: { warn: message => { calls.push(`warn:${message}`); }, debug: () => undefined },
    ...overrides,
  };
  return { requests, calls, publish: createShareAvailabilityPublisher(ports) };
}

test('the shared publisher runs on Host and publishes executors, members and the fast policy', async () => {
  resetStandbyPublishBackoff();
  const { publish, requests, calls } = publisherHarness();
  await publish([share('pub-1')]);
  assert.deepEqual(requests.map(row => row.action), ['policy', 'publish']);
  const policy = (requests[1]!.body as { policy: { revision: number; executors: Array<{ deviceId: string; models: Array<{ id: string }> }>; members: Array<{ memberId: string; models: string[] }>; allowFast: boolean; fastRevision: number; blockedGuestDeviceIds: string[] } }).policy;
  assert.equal(policy.revision, 7);
  assert.deepEqual(policy.executors.map(row => [row.deviceId, row.models.map(item => item.id)]), [['device-b', ['claude-x']]]);
  assert.deepEqual(policy.members.map(row => [row.memberId, row.models]), [['m1', ['claude-x']]]);
  assert.equal(policy.allowFast, true);
  assert.equal(policy.fastRevision, 3);
  assert.deepEqual(policy.blockedGuestDeviceIds, ['blocked-1']);
  assert.deepEqual(calls, ['remember:pub-1']);
  requests.length = 0;
  await publish([share('pub-1')]);
  assert.deepEqual(requests.map(row => row.action), ['policy']);
});

test('the shared publisher skips Agent-Net and foreign shares and disables a removed source', async () => {
  resetStandbyPublishBackoff();
  const skipped = publisherHarness({ agentNetShare: shareId => shareId === 'pub-2' });
  await skipped.publish([share('pub-2'), share('pub-3', { hostDeviceId: 'other' })]);
  assert.deepEqual(skipped.requests, []);
  const encrypted = publisherHarness({ legacyAllowed: () => false });
  await encrypted.publish([share('pub-4')]);
  assert.deepEqual(encrypted.requests, []);
  const removed = publisherHarness({ listProviders: async () => [] });
  await removed.publish([share('pub-5')]);
  assert.deepEqual(removed.calls, ['disable:pub-5']);
});

test('the shared publisher skips untouched disabled shares and revokes active ones via disable without calling publish', async () => {
  resetStandbyPublishBackoff();
  const disabledSettings = { remoteControlEnabled: false, revokedControllers: [], disabledControlDeviceIds: [] };
  const untouched = publisherHarness({
    settings: () => disabledSettings,
    request: async (_shareId, action) => {
      untouched.requests.push({ action, body: {} });
      if (action === 'policy') return { revision: 0, executors: [] } as never;
      throw Object.assign(new Error('Only the online owner can register executors'), { statusCode: 409, code: 'CONFLICT' });
    },
  });
  await untouched.publish([share('pub-disabled-0')]);
  await untouched.publish([share('pub-disabled-0')]);
  assert.deepEqual(untouched.requests.map(row => row.action), ['policy']);
  assert.deepEqual(untouched.calls, []);

  const existing = publisherHarness({
    settings: () => disabledSettings,
    request: async (_shareId, action) => {
      existing.requests.push({ action, body: {} });
      if (action === 'policy') return { revision: 9, executors: [] } as never;
      throw Object.assign(new Error('Only the online owner can register executors'), { statusCode: 409, code: 'CONFLICT' });
    },
  });
  await existing.publish([share('pub-disabled-9')]);
  await existing.publish([share('pub-disabled-9')]);
  assert.deepEqual(existing.requests.map(row => row.action), ['policy']);
  assert.deepEqual(existing.calls, ['disable:pub-disabled-9']);

  const absent = publisherHarness({
    settings: () => disabledSettings,
    request: async (_shareId, action) => {
      absent.requests.push({ action, body: {} });
      return { revision: 3, executors: [] } as never;
    },
    disable: async () => {
      throw Object.assign(new Error('Not found'), { statusCode: 404, code: 'NOT_FOUND' });
    },
  });
  await absent.publish([share('pub-disabled-absent')]);
  await absent.publish([share('pub-disabled-absent')]);
  assert.deepEqual(absent.requests.map(row => row.action), ['policy']);
});
