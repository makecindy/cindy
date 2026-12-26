import assert from 'node:assert/strict';
import test from 'node:test';
import { DEFAULT_REMOTE_AGENT_LIMITS, type RemoteAgentLimits } from '../../../../desktop/src/shared/remoteAgentLimits.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { createProviderShareRunLimitsLocal } from './providerShareRunLimitsLocalCore.js';

function fixture(options: { usage?: boolean; live?: { on: boolean } } = {}) {
  let value: RemoteAgentLimits = { ...DEFAULT_REMOTE_AGENT_LIMITS };
  const saves: (Partial<RemoteAgentLimits> | null)[] = [];
  const state = { current: true };
  const registration: DocumentRegistration = {
    connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner', ownerGeneration: 1 },
    signal: new AbortController().signal,
  };
  const scope: RequestDocumentScope = {
    registration, signal: registration.signal,
    assertCurrent() { if (!state.current) throw new Error('PRECONDITION_FAILED'); },
  };
  const local = createProviderShareRunLimitsLocal({
    limits: {
      read: () => ({ value: { ...value }, defaults: DEFAULT_REMOTE_AGENT_LIMITS, isCustomized: saves.length > 0, customizedKeys: [] }),
      async save(patch) {
        saves.push(patch);
        value = patch === null ? { ...DEFAULT_REMOTE_AGENT_LIMITS } : { ...value, ...patch };
      },
    },
    ...(options.usage === false ? {} : {
      usage: () => options.live?.on === false ? null : { total: 1, devices: 1, largestDevice: 1 },
    }),
    assertCurrent() { if (!state.current) throw new Error('OWNER_CHANGED'); },
  });
  return { local, registration, scope, saves, state };
}

test('only run limit actions get a local port, bound to the document that asked', () => {
  const f = fixture();
  assert.equal(f.local(f.registration, 'set-fast-policy'), undefined);
  assert.equal(f.local(f.registration, 'leave'), undefined);
  const port = f.local(f.registration, 'get-run-limits');
  assert.equal(port?.registration, f.registration);
  port!.assertCurrent();
  f.state.current = false;
  assert.throws(() => port!.assertCurrent(), /OWNER_CHANGED/);
});

test('a read answers from the store with live usage and writes nothing', async () => {
  const f = fixture();
  const prepared = await f.local(f.registration, 'get-run-limits')!.prepare({ action: 'get-run-limits' }, f.scope);
  assert.ok('result' in prepared);
  assert.deepEqual((prepared.result as { usage: unknown }).usage, { total: 1, devices: 1, largestDevice: 1 });
  assert.deepEqual(f.saves, []);
});

test('a write commits only through the original transaction check', async () => {
  const f = fixture();
  const prepared = await f.local(f.registration, 'set-run-limits')!.prepare({ action: 'set-run-limits', limits: { perDevice: 2 } }, f.scope);
  assert.ok('commit' in prepared);
  assert.deepEqual(f.saves, [], 'prepare never writes');
  const checks: string[] = [];
  const result = await prepared.commit(() => { checks.push('check'); });
  assert.equal((result as { value: RemoteAgentLimits }).value.perDevice, 2);
  assert.deepEqual(f.saves, [{ perDevice: 2 }]);
  assert.deepEqual(checks, ['check', 'check'], 'checked before the write and before answering');
  const reset = await f.local(f.registration, 'reset-run-limits')!.prepare({ action: 'reset-run-limits' }, f.scope);
  assert.ok('commit' in reset);
  await reset.commit(() => undefined);
  assert.deepEqual(f.saves.at(-1), null);
});

test('lost authority before the commit writes nothing', async () => {
  const f = fixture();
  const prepared = await f.local(f.registration, 'set-run-limits')!.prepare({ action: 'set-run-limits', limits: { total: 8 } }, f.scope);
  assert.ok('commit' in prepared);
  await assert.rejects(prepared.commit(() => { throw new Error('PRECONDITION_FAILED'); }), /PRECONDITION_FAILED/);
  assert.deepEqual(f.saves, []);
  f.state.current = false;
  await assert.rejects(f.local(f.registration, 'set-run-limits')!.prepare({ action: 'set-run-limits', limits: { total: 8 } }, f.scope),
    /PRECONDITION_FAILED/);
  assert.deepEqual(f.saves, []);
});

test('without the live usage source every action is refused before any write', async () => {
  const f = fixture({ usage: false });
  for (const raw of [{ action: 'get-run-limits' }, { action: 'set-run-limits', limits: { total: 8 } }, { action: 'reset-run-limits' }]) {
    await assert.rejects(f.local(f.registration, raw.action)!.prepare(raw, f.scope), /PRECONDITION_FAILED/, raw.action);
  }
  assert.deepEqual(f.saves, []);
});

test('usage lost between prepare and commit is refused before the write', async () => {
  const live = { on: true };
  const f = fixture({ live });
  const prepared = await f.local(f.registration, 'set-run-limits')!.prepare({ action: 'set-run-limits', limits: { total: 8 } }, f.scope);
  assert.ok('commit' in prepared);
  live.on = false;
  await assert.rejects(prepared.commit(() => undefined), /PRECONDITION_FAILED/);
  assert.deepEqual(f.saves, []);
});

test('invalid or mismatched commands are refused before any write', async () => {
  const f = fixture();
  const port = f.local(f.registration, 'set-run-limits')!;
  await assert.rejects(port.prepare({ action: 'set-run-limits', limits: { perDevice: 0 } }, f.scope), /INVALID_PARAMS/);
  await assert.rejects(port.prepare({ action: 'reset-run-limits' }, f.scope), /INVALID_PARAMS/);
  assert.deepEqual(f.saves, []);
});
