import assert from 'node:assert/strict';
import test from 'node:test';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createModelServices } from '../../assembly/model-services.js';
import { createModelOperationScope } from '../../assembly/wiring/services.js';

type Writer = { assertCurrent(): void; deliver(): void };
type Access = { gateway: { endpoint: string | null; credential: string | null }; reportRejectedKey(key: string): void; sync: { rotate(): Promise<string> } };
type Rotation = { rotate(): Promise<unknown> } | null;

function world() {
  const events: string[] = [];
  const state = { writer: true, writerStale: false, access: null as Access | null, operationCheck: null as (() => void) | null };
  const operation = createModelOperationScope();
  const makeAccess = (name: string): Access => ({
    gateway: { endpoint: 'https://gateway.test', credential: `${name}-key` },
    reportRejectedKey: key => events.push(`reject:${name}:${key}`),
    sync: {
      async rotate() {
        events.push(`rotate:${name}`);
        state.operationCheck = operation.current() ?? null;
        return `${name}-rotated`;
      },
    },
  });
  const maintenance = {
    capture(): Writer | null {
      events.push('capture-writer');
      if (!state.writer) return null;
      return {
        assertCurrent() {
          events.push('writer-check');
          if (state.writerStale) throwIpcError('PRECONDITION_FAILED', 'Maintenance writer retired');
        },
        deliver() { events.push('writer-deliver'); },
      };
    },
  };
  const readAccess = () => {
    events.push('read-access');
    return state.access;
  };
  const legacy = (): Rotation => {
    const captured = maintenance.capture();
    const original = readAccess();
    if (!captured || !original) return null;
    return operation.capture(original.sync as never, () => {
      captured.assertCurrent();
      if (readAccess() !== original) throwIpcError('PRECONDITION_FAILED', 'Model service retired');
    }, captured.deliver);
  };
  const services = createModelServices({
    maintenance: maintenance as never,
    operation,
    modelAccess: readAccess as never,
    pricing: { getGatewayMediaBillingCurrency: async () => 'CNY' },
  });
  return { events, state, makeAccess, legacy, moved: (): Rotation => services.modelAccessSync() as Rotation };
}

async function trace(scenario: (w: ReturnType<typeof world>, rotation: () => Rotation) => Promise<unknown>, pick: 'legacy' | 'moved') {
  const w = world();
  let outcome: unknown;
  try {
    outcome = await scenario(w, pick === 'legacy' ? w.legacy : w.moved);
  } catch (error) {
    outcome = { error: (error as { code?: string; message: string }).code ?? 'unknown', message: (error as Error).message };
  }
  return { events: w.events, outcome };
}

const scenarios: Record<string, (w: ReturnType<typeof world>, rotation: () => Rotation) => Promise<unknown>> = {
  'no maintenance writer': async (w, rotation) => { w.state.access = w.makeAccess('a'); w.state.writer = false; return rotation(); },
  'no model service': async (_w, rotation) => rotation(),
  'rotates under the captured operation check and delivers afterwards': async (w, rotation) => {
    w.state.access = w.makeAccess('a');
    const captured = rotation()!;
    const result = await captured.rotate();
    w.state.operationCheck?.();
    return result;
  },
  'a replaced model service refuses before rotating': async (w, rotation) => {
    w.state.access = w.makeAccess('a');
    const captured = rotation()!;
    w.state.access = w.makeAccess('b');
    return captured.rotate();
  },
  'a retired maintenance writer refuses before rotating': async (w, rotation) => {
    w.state.access = w.makeAccess('a');
    const captured = rotation()!;
    w.state.writerStale = true;
    return captured.rotate();
  },
  'a model service replaced during the rotation fails the in-flight operation check': async (w, rotation) => {
    w.state.access = w.makeAccess('a');
    const captured = rotation()!;
    await captured.rotate();
    w.state.access = w.makeAccess('b');
    w.state.operationCheck?.();
    return 'unreachable';
  },
};

for (const [name, scenario] of Object.entries(scenarios)) {
  test(`modelAccessSync moved out of main.ts behaves like the original getter: ${name}`, async () => {
    const legacy = await trace(scenario, 'legacy');
    const moved = await trace(scenario, 'moved');
    assert.deepEqual(moved, legacy);
  });
}

test('the original getter traces pin the expected order of captures, checks, rotation and delivery', async () => {
  assert.deepEqual(await trace(scenarios['rotates under the captured operation check and delivers afterwards'], 'moved'), {
    events: ['capture-writer', 'read-access', 'writer-check', 'read-access', 'rotate:a', 'writer-deliver', 'writer-check', 'read-access'],
    outcome: 'a-rotated',
  });
  assert.deepEqual(await trace(scenarios['a replaced model service refuses before rotating'], 'moved'), {
    events: ['capture-writer', 'read-access', 'writer-check', 'read-access'],
    outcome: { error: 'PRECONDITION_FAILED', message: '[PRECONDITION_FAILED] Model service retired' },
  });
  assert.deepEqual(await trace(scenarios['no maintenance writer'], 'moved'), { events: ['capture-writer', 'read-access'], outcome: null });
});

test('the moved model services pass the existing pricing instance through without another lookup', async () => {
  let calls = 0;
  const pricing = { getGatewayMediaBillingCurrency: async () => { calls += 1; return 'USD' as const; } };
  const services = createModelServices({
    maintenance: { capture: () => null } as never,
    operation: createModelOperationScope(),
    modelAccess: () => null,
    pricing,
  });
  assert.equal(await services.gatewayMedia.billingCurrency(), 'USD');
  assert.equal(calls, 1);
  assert.equal(services.gatewayMedia.captureGateway(), null);
});
