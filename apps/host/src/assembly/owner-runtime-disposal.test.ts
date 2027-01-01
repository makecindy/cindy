import assert from 'node:assert/strict';
import test from 'node:test';
import { runMainFunctions } from '../test-support/main-function-scope.js';
import { withPlacesReturned } from './shared-model-tasks.js';

function fixture(failures: Partial<Record<'retire' | 'notify' | 'recovery' | 'link' | 'queue' | 'group' | 'storage', Error>>) {
  const steps: string[] = [];
  const step = (name: keyof typeof failures) => async () => {
    steps.push(name);
    if (failures[name]) throw failures[name];
  };
  const runtime = { state: 'ready', storage: 'open', owner: 'owner' as string | null, coexistence: { state: 'ready' } as unknown };
  const state: Record<string, unknown> = {
    productionOwner: undefined,
    wave4: { async retire() {} },
    companionAssembly: { stop() { steps.push('companion'); } },
    providerShareCutover: {
      retire: step('retire'),
      notifyDeviceLinkReplaced() {
        steps.push('notify');
        if (failures.notify) throw failures.notify;
      },
    },
    providerGroupCutover: { beforeOwnerChange: step('recovery'), retire: step('group') },
    deviceLink: { stop: step('link') },
    inputQueue: { dispose: step('queue'), async drainHistories() {} },
    closeStorage: step('storage'),
    runtimeLease: { async release() { steps.push('lease'); } },
    orca: null, agentGraph: null, plugins: null, pluginGateway: null, withPlacesReturned,
    account: { authenticated: true, realm: 'global' },
    activeOwner: 'owner', runtime,
  };
  const { disposeOwnerRuntimeWithMaintenance: dispose } = runMainFunctions<{
    disposeOwnerRuntimeWithMaintenance(retire: (...holders: string[]) => void): Promise<void>;
  }>(['stopCompanionRuntime', 'disposeOwnerRuntimeWithMaintenance'], state);
  return { steps, state, runtime, dispose: () => dispose(() => {}) };
}

const cleanup = ['companion', 'retire', 'notify', 'link', 'recovery', 'queue', 'group', 'storage', 'lease'];

function assertReleased(f: ReturnType<typeof fixture>) {
  assert.deepEqual(f.steps, cleanup);
  assert.equal(f.state.deviceLink, null);
  assert.equal(f.state.closeStorage, null);
  assert.equal(f.state.runtimeLease, null);
  assert.equal(f.state.activeOwner, null);
  assert.deepEqual(f.runtime, { state: 'uninitialized', storage: 'unopened', owner: null, coexistence: undefined });
}

test('a clean sign-out releases sharing, the device link, saves waiting recoveries, then releases the queue, the provider group and storage in order', async () => {
  const f = fixture({});
  await f.dispose();
  assertReleased(f);
});

for (const failed of ['retire', 'notify'] as const) {
  test(`a failed sharing ${failed} still releases the device link, the queue and storage`, async () => {
    const failure = new Error(`${failed} failed`);
    const f = fixture({ [failed]: failure });
    await assert.rejects(f.dispose(), (error: unknown) => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.errors, [failure]);
      return true;
    });
    assertReleased(f);
  });
}

test('every cleanup failure after a failed sharing shutdown is reported together', async () => {
  const failures = {
    retire: new Error('retire failed'), link: new Error('link failed'), recovery: new Error('recovery failed'),
    queue: new Error('queue failed'), group: new Error('group failed'), storage: new Error('storage failed'),
  };
  const f = fixture(failures);
  await assert.rejects(f.dispose(), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [failures.retire, failures.link, failures.recovery, failures.queue, failures.group, failures.storage]);
    return true;
  });
  assertReleased(f);
});
