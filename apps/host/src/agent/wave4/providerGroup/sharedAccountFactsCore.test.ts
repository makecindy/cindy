import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSharedSubscriptionAccountFacts,
  type SharedSubscriptionAccountFacts,
} from './sharedAccountFactsCore.ts';
import type { HostSubscriptionAccountFacts, SubscriptionAccountChange } from './subscriptionAccountFactsCore.ts';

function fakeShared() {
  const listeners = new Set<(change: SubscriptionAccountChange) => void>();
  const calls: Array<{ provider: string; accountId: string; fresh?: boolean; reservePercent?: number }> = [];
  const rejected: Array<{ provider: string; accountId: string; owner: string; token?: string; credential?: string }> = [];
  let closed = false;
  let gate: PromiseWithResolvers<void> | null = null;
  let reached: PromiseWithResolvers<void> | null = null;
  let current: HostSubscriptionAccountFacts | null = { authenticated: true, identity: 'a@example.invalid' };
  let cred: string | undefined = 'fp-a-1';

  const shared: SharedSubscriptionAccountFacts & { close(): void } = {
    async facts(provider, accountId, check, options) {
      check();
      calls.push({ provider, accountId, ...options });
      const activeGate = gate;
      if (activeGate) {
        gate = null;
        reached?.resolve();
        await activeGate.promise;
      }
      check();
      return current;
    },
    known() {
      return current;
    },
    credentialOf() {
      return cred;
    },
    rejectCredential(provider, accountId, failure) {
      rejected.push({ provider, accountId, ...failure });
    },
    onAccountChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      closed = true;
    },
  };

  return {
    shared,
    calls,
    rejected,
    listenerCount: () => listeners.size,
    wasClosed: () => closed,
    setFacts(next: HostSubscriptionAccountFacts | null) {
      current = next;
    },
    setCredential(next: string | undefined) {
      cred = next;
    },
    emit(change: SubscriptionAccountChange) {
      for (const listener of [...listeners]) listener(change);
    },
    pause() {
      const nextGate = Promise.withResolvers<void>();
      const nextReached = Promise.withResolvers<void>();
      gate = nextGate;
      reached = nextReached;
      return {
        reached: nextReached.promise,
        release: () => nextGate.resolve(),
      };
    },
  };
}

test('delegates facts, known, credentialOf, rejectCredential, and onAccountChange to shared source while keeping invalidate local-only', async () => {
  const upstream = fakeShared();
  const state = { owner: 'owner-a', held: false, hold: 0 };
  const adapter = createSharedSubscriptionAccountFacts(
    () => upstream.shared,
    { owner: () => state.owner, held: () => state.held, holdGeneration: () => state.hold },
  );

  assert.equal(upstream.listenerCount(), 0);
  const seen: SubscriptionAccountChange[] = [];
  const off = adapter.onAccountChange(change => seen.push(change));
  assert.equal(upstream.listenerCount(), 1);

  const result = await adapter.facts('anthropic', 'acc-1', () => {}, { cacheOnly: true, fresh: true, reservePercent: 20 });
  assert.deepEqual(result, { authenticated: true, identity: 'a@example.invalid' });
  assert.deepEqual(upstream.calls, [{ provider: 'anthropic', accountId: 'acc-1', cacheOnly: true, fresh: true, reservePercent: 20 }]);
  assert.deepEqual(adapter.known('anthropic', 'acc-1'), { authenticated: true, identity: 'a@example.invalid' });
  assert.equal(adapter.credentialOf?.('openai', 'acc-2'), 'fp-a-1');

  upstream.emit({ provider: 'anthropic', accountId: 'acc-1', reason: 'account-switch' });
  adapter.invalidate('openai', 'acc-2', 'quota-reset');
  adapter.rejectCredential('openai', 'acc-2', { owner: 'owner-a', credential: 'fp-a-1' });
  assert.deepEqual(seen, [
    { provider: 'anthropic', accountId: 'acc-1', reason: 'account-switch' },
    { provider: 'openai', accountId: 'acc-2', reason: 'quota-reset' },
  ]);
  assert.deepEqual(upstream.rejected, [{ provider: 'openai', accountId: 'acc-2', owner: 'owner-a', credential: 'fp-a-1' }]);

  off();
  off();
  assert.equal(upstream.listenerCount(), 0);
  assert.equal(upstream.wasClosed(), false);
  adapter.close();
});

test('fails closed when shared source is absent and attaches automatically once available', async () => {
  let current: SharedSubscriptionAccountFacts | null = null;
  const state = { owner: 'owner-a', held: false, hold: 0 };
  const adapter = createSharedSubscriptionAccountFacts(
    () => current,
    { owner: () => state.owner, held: () => state.held, holdGeneration: () => state.hold },
  );

  const seen: SubscriptionAccountChange[] = [];
  const off = adapter.onAccountChange(change => seen.push(change));
  assert.equal(adapter.known('anthropic', 'default'), null);
  assert.equal(adapter.credentialOf?.('openai', 'default'), undefined);
  await assert.rejects(adapter.facts('anthropic', 'default', () => {}), /PRECONDITION_FAILED/);

  const upstream = fakeShared();
  current = upstream.shared;
  assert.equal(adapter.known('anthropic', 'default')?.identity, 'a@example.invalid');
  assert.equal(upstream.listenerCount(), 1);
  upstream.emit({ provider: 'anthropic', accountId: 'default', reason: 'login' });
  assert.deepEqual(seen, [{ provider: 'anthropic', accountId: 'default', reason: 'login' }]);

  const replacement = fakeShared();
  replacement.setFacts({ authenticated: true, identity: 'b@example.invalid' });
  current = replacement.shared;
  assert.equal((await adapter.facts('anthropic', 'default', () => {}))?.identity, 'b@example.invalid');
  assert.equal(upstream.listenerCount(), 0);
  assert.equal(replacement.listenerCount(), 1);

  off();
  adapter.close();
  assert.equal(upstream.wasClosed(), false);
  assert.equal(replacement.wasClosed(), false);
});

test('profile hold, owner mismatch, and close refuse credentialOf and drop rejectCredential without closing shared instance', async () => {
  const upstream = fakeShared();
  const holdListeners = new Set<() => void>();
  const state = { owner: 'owner-a', held: false, hold: 0 };
  const adapter = createSharedSubscriptionAccountFacts(
    () => upstream.shared,
    { owner: () => state.owner, held: () => state.held, holdGeneration: () => state.hold },
    {
      subscribeHold(listener) {
        holdListeners.add(listener);
        return () => {
          holdListeners.delete(listener);
        };
      },
    },
  );

  const seen: SubscriptionAccountChange[] = [];
  adapter.onAccountChange(change => seen.push(change));
  assert.equal(upstream.listenerCount(), 1);
  assert.equal(holdListeners.size, 1);

  state.held = true;
  state.hold++;
  for (const listener of [...holdListeners]) listener();
  assert.equal(upstream.listenerCount(), 0, 'entering hold cancels upstream subscription immediately');
  assert.equal(upstream.wasClosed(), false, 'hold must not close shared instance');
  assert.equal(adapter.known('anthropic', 'acc-1'), null);
  assert.equal(adapter.credentialOf?.('openai', 'acc-1'), undefined);
  adapter.rejectCredential('openai', 'acc-1', { owner: 'owner-a', credential: 'fp-a-1' });
  assert.deepEqual(upstream.rejected, [], 'rejectCredential during hold is dropped');
  await assert.rejects(adapter.facts('anthropic', 'acc-1', () => {}), /PRECONDITION_FAILED/);
  assert.equal(upstream.calls.length, 0, 'hold refuses before touching shared facts');

  upstream.emit({ provider: 'anthropic', accountId: 'acc-1', reason: 'login' });
  assert.deepEqual(seen, [], 'events during hold are not delivered');

  state.held = false;
  for (const listener of [...holdListeners]) listener();
  assert.equal(upstream.listenerCount(), 1, 'releasing hold re-subscribes cleanly');
  assert.equal((await adapter.facts('anthropic', 'acc-1', () => {}))?.authenticated, true);
  upstream.emit({ provider: 'anthropic', accountId: 'acc-1', reason: 'account-switch' });
  assert.deepEqual(seen, [{ provider: 'anthropic', accountId: 'acc-1', reason: 'account-switch' }]);

  state.owner = 'owner-b';
  adapter.rejectCredential('openai', 'acc-1', { owner: 'owner-a', credential: 'fp-a-1' });
  assert.deepEqual(upstream.rejected, [], 'rejectCredential with stale owner is dropped');

  adapter.close();
  adapter.close();
  adapter.rejectCredential('openai', 'acc-1', { owner: 'owner-b', credential: 'fp-a-1' });
  assert.deepEqual(upstream.rejected, [], 'rejectCredential after close is dropped');
  assert.equal(upstream.listenerCount(), 0, 'close cancels upstream subscription');
  assert.equal(holdListeners.size, 0, 'close cancels hold subscription');
  assert.equal(upstream.wasClosed(), false, 'close never closes shared instance');
  assert.equal(adapter.known('anthropic', 'acc-1'), null);
  assert.equal(adapter.credentialOf?.('openai', 'acc-1'), undefined);
  await assert.rejects(adapter.facts('anthropic', 'acc-1', () => {}), /PRECONDITION_FAILED/);
});

test('in-flight read rejects if hold, owner change, source replacement, or close happens before completion', async () => {
  const upstream = fakeShared();
  const state = { owner: 'owner-a', held: false, hold: 0 };
  const adapter = createSharedSubscriptionAccountFacts(
    () => upstream.shared,
    { owner: () => state.owner, held: () => state.held, holdGeneration: () => state.hold },
  );

  const p1 = upstream.pause();
  const f1 = adapter.facts('anthropic', 'acc-1', () => {});
  await p1.reached;
  state.held = true;
  state.hold++;
  p1.release();
  await assert.rejects(f1, /PRECONDITION_FAILED/);

  state.held = false;
  const p2 = upstream.pause();
  const f2 = adapter.facts('anthropic', 'acc-1', () => {});
  await p2.reached;
  state.owner = 'owner-b';
  p2.release();
  await assert.rejects(f2, /PRECONDITION_FAILED/);

  const p3 = upstream.pause();
  const f3 = adapter.facts('anthropic', 'acc-1', () => {});
  await p3.reached;
  adapter.close();
  p3.release();
  await assert.rejects(f3, /PRECONDITION_FAILED/);
  assert.equal(upstream.wasClosed(), false);
});
