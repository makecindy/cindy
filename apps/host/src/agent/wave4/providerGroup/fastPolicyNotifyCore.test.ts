import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderView } from '@cindy/model-providers';
import {
  executeProviderShareFastPolicyCommand,
  type ProviderShareFastPolicyPorts,
} from '../../../../../desktop/src/main/device-link/providerShareFastPolicyCore.js';
import {
  createFastPolicyChangeNotifier,
  type FastPolicyNotifyContext,
  type FastPolicyStorePort,
} from './fastPolicyNotifyCore.js';

const OPENAI = {
  id: 'openai',
  name: 'ChatGPT',
  source: 'builtin',
  auth: { method: 'oauth' },
  subscriptionPool: 'openai',
  connected: true,
  agents: ['codex'],
  models: {},
  routing: {},
} as unknown as ProviderView;

const API_KEY = {
  id: 'custom-api',
  name: 'Custom',
  source: 'user',
  auth: { method: 'apiKey' },
  connected: true,
  agents: ['codex'],
  models: {},
  routing: {},
} as unknown as ProviderView;

function harness(initial?: Record<string, boolean>) {
  const values = new Map<string, boolean>(Object.entries(initial ?? {}));
  const events: string[] = [];
  const errors: Array<{ error: unknown; context: FastPolicyNotifyContext }> = [];
  let ownerKey = 'owner-a';
  let boundaryPending = false;
  let held = false;
  let holdGeneration = 1;
  let scopeToken: object | null = { id: 'bundle-1' };
  let writes = 0;
  let beforeWriteHook: (() => Promise<void> | void) | null = null;
  let afterWriteHook: (() => Promise<void> | void) | null = null;
  let writeError: Error | null = null;
  let notifyError: Error | null = null;
  let notifySyncError: Error | null = null;
  let shareError: Error | null = null;
  let shareSyncError: Error | null = null;
  let errorReporterThrows = false;
  let shareHook: (() => Promise<void> | void) | null = null;

  const store: FastPolicyStorePort = {
    allows: providerId => (values.has(providerId) ? values.get(providerId) === true : true),
    async set(providerId, allowed, assertCurrent) {
      assertCurrent();
      if (beforeWriteHook) await beforeWriteHook();
      assertCurrent();
      if (writeError) throw writeError;
      writes++;
      values.set(providerId, allowed);
      if (afterWriteHook) await afterWriteHook();
      assertCurrent();
    },
  };

  const notifier = createFastPolicyChangeNotifier({
    store,
    ownerKey: () => ownerKey,
    isBoundaryPending: () => boundaryPending,
    isProfileHeld: () => held,
    holdGeneration: () => holdGeneration,
    scopeToken: () => scopeToken,
    afterShareChanged(providerId, assertScope) {
      assertScope();
      if (shareSyncError) throw shareSyncError;
      return (async () => {
        if (shareHook) await shareHook();
        if (shareError) throw shareError;
        events.push(`share:${ownerKey}:${providerId}`);
      })();
    },
    notifyGroup() {
      if (notifySyncError) throw notifySyncError;
      return (async () => {
        if (notifyError) throw notifyError;
        events.push(`group:${ownerKey}`);
      })();
    },
    onNotifyError(error, context) {
      errors.push({ error, context });
      if (errorReporterThrows) throw new Error('reporter boom');
    },
  });

  const ports: ProviderShareFastPolicyPorts = {
    listProviders: async () => [OPENAI, API_KEY],
    allows: notifier.fastPolicy.allows,
    save: notifier.fastPolicy.save,
    captureOwner: () => {
      const captured = ownerKey;
      return () => {
        if (ownerKey !== captured) throw Object.assign(new Error('owner changed'), { code: 'PRECONDITION_FAILED' });
      };
    },
    changed: notifier.fastPolicyChanged,
  };

  return {
    values,
    events,
    errors,
    notifier,
    ports,
    get writes() { return writes; },
    setOwner(next: string) { ownerKey = next; },
    setBoundary(next: boolean) { boundaryPending = next; },
    setHeld(next: boolean, bumpGen = true) { held = next; if (next && bumpGen) holdGeneration++; },
    bumpHoldGen() { holdGeneration++; },
    setToken(next: object | null) { scopeToken = next; },
    setBeforeWrite(fn: (() => Promise<void> | void) | null) { beforeWriteHook = fn; },
    setAfterWrite(fn: (() => Promise<void> | void) | null) { afterWriteHook = fn; },
    setWriteError(err: Error | null) { writeError = err; },
    setNotifyError(err: Error | null) { notifyError = err; },
    setNotifySyncError(err: Error | null) { notifySyncError = err; },
    setShareError(err: Error | null) { shareError = err; },
    setShareSyncError(err: Error | null) { shareSyncError = err; },
    setErrorReporterThrows(next: boolean) { errorReporterThrows = next; },
    setShareHook(fn: (() => Promise<void> | void) | null) { shareHook = fn; },
    setFastPolicy: (providerId: string, allowFast: boolean, assertCurrent: () => void = () => undefined) =>
      executeProviderShareFastPolicyCommand({ action: 'set-fast-policy', providerId, allowFast }, ports, assertCurrent),
    getFastPolicy: (providerId: string, assertCurrent: () => void = () => undefined) =>
      executeProviderShareFastPolicyCommand({ action: 'get-fast-policy', providerId }, ports, assertCurrent),
  };
}

test('notifies exactly once only on actual committed value transitions, including cold-start disk false', async () => {
  const h = harness();
  assert.deepEqual(await h.getFastPolicy('openai'), { supported: true, allowFast: true });
  assert.deepEqual(h.events, []);

  assert.deepEqual(await h.setFastPolicy('openai', true), { supported: true, allowFast: true });
  assert.deepEqual(h.events, []);

  assert.deepEqual(await h.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.deepEqual(h.events, ['share:owner-a:openai', 'group:owner-a']);

  assert.deepEqual(await h.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.deepEqual(h.events, ['share:owner-a:openai', 'group:owner-a']);

  assert.deepEqual(await h.setFastPolicy('openai', true), { supported: true, allowFast: true });
  assert.deepEqual(h.events, ['share:owner-a:openai', 'group:owner-a', 'share:owner-a:openai', 'group:owner-a']);

  const cold = harness({ openai: false });
  assert.deepEqual(await cold.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.deepEqual(cold.events, []);
  assert.deepEqual(await cold.setFastPolicy('openai', true), { supported: true, allowFast: true });
  assert.deepEqual(cold.events, ['share:owner-a:openai', 'group:owner-a']);
});

test('refused writes, stray changed calls and duplicate changed calls never notify', async () => {
  const h = harness();

  await assert.rejects(h.setFastPolicy('custom-api', false), { code: 'INVALID_PARAMS' });
  assert.equal(h.writes, 0);
  assert.deepEqual(h.events, []);

  h.setWriteError(new Error('Subscription Fast policy could not be read'));
  await assert.rejects(h.setFastPolicy('openai', false), /could not be read/);
  assert.equal(h.writes, 0);
  assert.deepEqual(h.events, []);
  h.setWriteError(null);

  const scope = () => undefined;
  await h.notifier.fastPolicyChanged('openai', scope);
  assert.deepEqual(h.events, []);

  await h.notifier.fastPolicy.save('openai', false, scope);
  await h.notifier.fastPolicyChanged('openai', scope);
  await h.notifier.fastPolicyChanged('openai', scope);
  assert.deepEqual(h.events, ['share:owner-a:openai', 'group:owner-a']);

  const scope2 = () => undefined;
  await h.notifier.fastPolicy.save('openai', true, scope2);
  await h.notifier.fastPolicyChanged('anthropic', scope2);
  assert.deepEqual(h.events, ['share:owner-a:openai', 'group:owner-a']);
});

test('old owner, boundary pending, scope token rotation and profile hold never pollute the current view', async () => {
  const h1 = harness();
  h1.setHeld(true);
  await assert.rejects(h1.notifier.fastPolicy.save('openai', false, () => undefined), { code: 'PRECONDITION_FAILED' });
  await assert.rejects(h1.setFastPolicy('openai', false), { code: 'PRECONDITION_FAILED' });
  assert.equal(h1.writes, 0);
  assert.deepEqual(h1.events, []);

  const h2 = harness();
  h2.setBoundary(true);
  await assert.rejects(h2.setFastPolicy('openai', false), { code: 'PRECONDITION_FAILED' });
  assert.equal(h2.writes, 0);
  assert.deepEqual(h2.events, []);

  const h3 = harness();
  h3.setAfterWrite(() => { h3.setOwner('owner-b'); });
  await assert.rejects(h3.setFastPolicy('openai', false), { code: 'PRECONDITION_FAILED' });
  assert.deepEqual(h3.events, []);

  const h4 = harness();
  const scope4 = () => undefined;
  await h4.notifier.fastPolicy.save('openai', false, scope4);
  h4.bumpHoldGen();
  await h4.notifier.fastPolicyChanged('openai', scope4);
  assert.deepEqual(h4.events, []);

  const h4b = harness();
  const scope4b = () => undefined;
  await h4b.notifier.fastPolicy.save('openai', false, scope4b);
  h4b.setHeld(true, false);
  await h4b.notifier.fastPolicyChanged('openai', scope4b);
  assert.deepEqual(h4b.events, []);

  const h4c = harness();
  const scope4c = () => undefined;
  await h4c.notifier.fastPolicy.save('openai', false, scope4c);
  h4c.setOwner('owner-b');
  await h4c.notifier.fastPolicyChanged('openai', scope4c);
  assert.deepEqual(h4c.events, []);

  const h5 = harness();
  h5.setShareHook(() => { h5.setToken({ id: 'bundle-2' }); });
  assert.deepEqual(await h5.setFastPolicy('openai', false), { supported: true, allowFast: false });
  assert.deepEqual(h5.events, ['share:owner-a:openai']);

  const h6 = harness();
  const scope6 = () => undefined;
  await h6.notifier.fastPolicy.save('openai', false, scope6);
  h6.notifier.close();
  await h6.notifier.fastPolicyChanged('openai', scope6);
  assert.deepEqual(h6.events, []);
  await assert.rejects(h6.setFastPolicy('openai', true), { code: 'PRECONDITION_FAILED' });
});

test('notification failures (async, sync and reporter errors) never fail a committed write or trigger write replay', async () => {
  const h = harness();
  h.setNotifyError(new Error('group listener boom'));
  const result = await h.setFastPolicy('openai', false);
  assert.deepEqual(result, { supported: true, allowFast: false });
  assert.equal(h.writes, 1);
  assert.equal(h.values.get('openai'), false);
  assert.deepEqual(h.events, ['share:owner-a:openai']);
  assert.equal(h.errors.length, 1);
  assert.equal(h.errors[0]!.context.phase, 'group');
  assert.equal(h.errors[0]!.context.providerId, 'openai');
  assert.equal(h.errors[0]!.context.allowFast, false);

  h.setNotifyError(null);
  h.setShareError(new Error('share push boom'));
  const result2 = await h.setFastPolicy('openai', true);
  assert.deepEqual(result2, { supported: true, allowFast: true });
  assert.equal(h.writes, 2);
  assert.deepEqual(h.events, ['share:owner-a:openai', 'group:owner-a']);
  assert.equal(h.errors.length, 2);
  assert.equal(h.errors[1]!.context.phase, 'share');

  h.setShareError(null);
  h.setShareSyncError(new Error('share sync boom'));
  h.setNotifySyncError(new Error('group sync boom'));
  h.setErrorReporterThrows(true);
  const result3 = await h.setFastPolicy('openai', false);
  assert.deepEqual(result3, { supported: true, allowFast: false });
  assert.equal(h.writes, 3);
  assert.equal(h.errors.length, 4);
  assert.deepEqual(h.errors.slice(2).map(entry => entry.context.phase), ['share', 'group']);
});

test('concurrent writes serialize before/after detection without cross-talk between scopes', async () => {
  const h = harness();
  const gate = Promise.withResolvers<void>();
  let first = true;
  h.setBeforeWrite(async () => {
    if (!first) return;
    first = false;
    await gate.promise;
  });

  const p1 = h.setFastPolicy('openai', false);
  const p2 = h.setFastPolicy('openai', false);
  const p3 = h.setFastPolicy('openai', true);
  gate.resolve();

  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.supported, true);
  assert.equal(r2.supported, true);
  assert.equal(r3.allowFast, true);
  assert.equal(h.writes, 3);
  assert.deepEqual(
    h.events.filter(event => event.startsWith('group:')),
    ['group:owner-a', 'group:owner-a'],
  );
});

test('external post-write hook deduplicates observed no-ops and resets across owner/hold changes', async () => {
  const h = harness({ openai: true });
  assert.equal(h.notifier.observe('openai'), true);

  h.values.set('openai', true);
  await h.notifier.notifyAfterCommittedWrite('openai', () => undefined);
  assert.deepEqual(h.events, []);

  h.values.set('openai', false);
  await h.notifier.notifyAfterCommittedWrite('openai', () => undefined);
  assert.deepEqual(h.events, ['share:owner-a:openai', 'group:owner-a']);

  await h.notifier.notifyAfterCommittedWrite('openai', () => undefined);
  assert.deepEqual(h.events, ['share:owner-a:openai', 'group:owner-a']);

  h.setHeld(true);
  assert.equal(h.notifier.observe('openai'), null);
  h.values.set('openai', true);
  await h.notifier.notifyAfterCommittedWrite('openai', () => undefined);
  assert.deepEqual(h.events, ['share:owner-a:openai', 'group:owner-a']);

  h.setHeld(false);
  h.setOwner('owner-b');
  assert.equal(h.notifier.observe('openai'), true);
  h.values.set('openai', false);
  await h.notifier.notifyAfterCommittedWrite('openai', () => undefined);
  assert.deepEqual(h.events, ['share:owner-a:openai', 'group:owner-a', 'share:owner-b:openai', 'group:owner-b']);
});
