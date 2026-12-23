import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderGroupPersistedCooling } from '../../../../../desktop/src/main/provider-group/cooling.js';
import { createProviderGroupScheduling, type ProviderGroupSchedulingSources } from './schedulingCore.js';

const RETIRED = /owner retired/;
const COOLING: ProviderGroupPersistedCooling = { anthropic: { local: { '': 1_900_000_000_000 } } };

function harness() {
  const state = {
    live: true, writable: true, failures: 0, attempts: 0, events: [] as string[], legacy: new Set(['lab-key']),
    listeners: new Set<Parameters<ProviderGroupSchedulingSources['onSubscriptionAccountsChanged']>[0]>(),
    prepare: null as Promise<void> | null, write: null as Promise<void> | null,
    recovery: null as ((ids: readonly string[]) => Promise<void>) | null,
  };
  const lifetime = new AbortController();
  const check = () => {
    if (!state.live) throw new Error('[PRECONDITION_FAILED] Provider group owner retired');
    if (!state.writable) throw new Error('[PRECONDITION_FAILED] Profile held');
  };
  const scheduling = createProviderGroupScheduling({
    onSubscriptionAccountsChanged(listener) {
      state.listeners.add(listener);
      return () => { state.listeners.delete(listener); };
    },
    async prepareGroup(providerId, ownerCheck) {
      state.events.push(`prepare ${providerId}`);
      await state.prepare;
      if (!state.legacy.has(providerId)) return;
      ownerCheck();
      state.events.push(`imported ${providerId}`);
    },
    async writeCooling(value, ownerCheck) {
      state.attempts++;
      await state.write;
      ownerCheck();
      state.events.push(`cooling ${JSON.stringify(value)}`);
    },
  }, {
    lifetime: lifetime.signal,
    live: () => state.live,
    check,
    shareRecovery: () => state.recovery,
    coolingWriteFailed: () => { state.failures++; },
  });
  const emit = (...event: Parameters<Parameters<ProviderGroupSchedulingSources['onSubscriptionAccountsChanged']>[0]>) => {
    for (const listener of [...state.listeners]) listener(...event);
  };
  return { state, scheduling, lifetime, emit };
}

test('an account change reaches the runtime only while its owner is live, and the subscription ends with the owner or when the runtime lets go', () => {
  const h = harness();
  const seen: unknown[][] = [];
  const off = h.scheduling.onSubscriptionAccountsChanged((...event) => { seen.push(event); });
  h.emit('openai', 'account-1');
  h.emit('anthropic', undefined, 'usage');
  h.state.live = false;
  h.emit('openai');
  assert.deepEqual(seen, [['openai', 'account-1'], ['anthropic', undefined, 'usage']]);
  off();
  assert.equal(h.state.listeners.size, 0);

  h.state.live = true;
  h.scheduling.onSubscriptionAccountsChanged(() => {});
  assert.equal(h.state.listeners.size, 1);
  h.lifetime.abort();
  assert.equal(h.state.listeners.size, 0);
  h.state.live = false;
  h.scheduling.onSubscriptionAccountsChanged(() => {})();
  assert.equal(h.state.listeners.size, 0);
});

test('preparing a group runs under the owner writer check before, during and after, and a retired owner never starts one', async () => {
  const h = harness();
  await h.scheduling.prepareGroup('openai');
  await h.scheduling.prepareGroup('lab-key');
  assert.deepEqual(h.state.events, ['prepare openai', 'prepare lab-key', 'imported lab-key']);

  let release!: () => void;
  h.state.prepare = new Promise(resolve => { release = resolve; });
  const importing = h.scheduling.prepareGroup('lab-key');
  h.state.writable = false;
  release();
  await assert.rejects(importing, /Profile held/);

  h.state.writable = true;
  h.state.prepare = new Promise(resolve => { release = resolve; });
  const plain = h.scheduling.prepareGroup('openai');
  h.state.writable = false;
  release();
  await assert.rejects(plain, /Profile held/);
  await assert.rejects(h.scheduling.prepareGroup('openai'), /Profile held/);
  h.state.writable = true;
  h.state.live = false;
  await assert.rejects(h.scheduling.prepareGroup('openai'), RETIRED);
  assert.deepEqual(h.state.events, ['prepare openai', 'prepare lab-key', 'imported lab-key', 'prepare lab-key', 'prepare openai']);
});

test('cooling is written under the owner writer check, dropped once the owner retires, and only a live owner reports a failed write', async () => {
  const h = harness();
  let release!: () => void;
  h.state.write = new Promise(resolve => { release = resolve; });
  h.scheduling.writeCooling(COOLING);
  release();
  await h.state.write;
  await Promise.resolve();
  assert.deepEqual(h.state.events, [`cooling ${JSON.stringify(COOLING)}`]);

  h.state.write = new Promise(resolve => { release = resolve; });
  h.scheduling.writeCooling(COOLING);
  h.state.writable = false;
  release();
  await h.state.write;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.state.failures, 1);

  h.state.writable = true;
  h.state.write = new Promise(resolve => { release = resolve; });
  h.scheduling.writeCooling(COOLING);
  h.state.live = false;
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.state.failures, 1);
  assert.equal(h.state.attempts, 3);
  h.scheduling.writeCooling(COOLING);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.state.attempts, 3);
  assert.deepEqual(h.state.events, [`cooling ${JSON.stringify(COOLING)}`]);
});

test('share recovery runs the recovery the owner held when it was captured, skips it once the owner retires, and pool scheduling facts stay unknown', async () => {
  const h = harness();
  const recovered: string[][] = [];
  assert.equal(await h.scheduling.captureShareRecovery!()(['share:a']), undefined);
  h.state.recovery = async ids => { recovered.push([...ids]); };
  const capture = h.scheduling.captureShareRecovery!();
  h.state.recovery = async () => { recovered.push(['replaced']); };
  await capture(['share:a', 'share:b']);
  const late = h.scheduling.captureShareRecovery!();
  h.state.live = false;
  await late(['share:c']);
  await h.scheduling.captureShareRecovery!()(['share:d']);
  assert.deepEqual(recovered, [['share:a', 'share:b']]);
  assert.equal(await h.scheduling.readSubscriptionPoolScheduling('openai', 'gpt-5', {} as never), null);
  assert.equal(await h.scheduling.readSubscriptionPoolModelAvailability('openai', 'gpt-5', {} as never), null);
});
