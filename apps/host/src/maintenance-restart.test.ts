import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMaintenanceRestartCoordinator, type MaintenanceTarget } from './maintenance-restart.ts';

const registrar = { pid: 123, startedAtMs: 1000, executablePath: '/installed/host' };
const first: MaintenanceTarget = {
  receipt: {
    profileIdentity: 'volume/file', ownerId: 'owner-A', botId: 'bot-A',
    receiptId: '295930d8-bfec-4c19-942b-cb72caf6b393', registrar,
  },
  host: { ...registrar, instanceId: 'H0' },
  ownerGeneration: 8,
};
const second = { ...first, host: { ...first.host, startedAtMs: 2000, instanceId: 'H1' }, ownerGeneration: 1 };
const drained = { phase: 'pending', activity: 'drained', admissionClosed: true, writableControl: true } as const;

const otherTargets: MaintenanceTarget[] = [
  { ...first, receipt: { ...first.receipt, receiptId: 'bf7fe5a2-1c2c-4cb7-8834-aa4451404b02' } },
  { ...first, receipt: { ...first.receipt, registrar: { ...registrar, startedAtMs: 3010 } } },
  { ...first, receipt: { ...first.receipt, profileIdentity: 'replacement-volume/file' } },
  { ...first, receipt: { ...first.receipt, ownerId: 'owner-B' } },
  { ...first, receipt: { ...first.receipt, botId: 'bot-B' } },
  { ...first, ownerGeneration: first.ownerGeneration + 1 },
  { ...first, host: { ...first.host, instanceId: 'H3' } },
  { ...first, host: { ...first.host, pid: 124 } },
  { ...first, host: { ...first.host, executablePath: '/replacement/host' } },
  { ...first, host: { ...first.host, startedAtMs: 3010 } },
];

function start() {
  const coordinator = createMaintenanceRestartCoordinator();
  const attempt = coordinator.prepareOnClick(first, 'pending');
  assert.ok(attempt);
  return { coordinator, attempt };
}

test('preparation requires a pending UUID and verified process identities before authorizing a stop', () => {
  const coordinator = createMaintenanceRestartCoordinator();
  assert.equal(coordinator.prepareOnClick(first, 'other'), undefined);
  for (const target of [
    { ...first, receipt: { ...first.receipt, receiptId: 'pending' } },
    { ...first, host: { ...first.host, startedAtMs: 0 } },
    { ...first, ownerGeneration: NaN },
    { ...first, receipt: { ...first.receipt, profileIdentity: '' } },
  ]) assert.equal(coordinator.prepareOnClick(target, 'pending'), undefined);
  assert.equal(coordinator.prepareOnClick(second, 'pending'), undefined);
  assert.equal(coordinator.prepareOnClick(second, 'pending', second.host), undefined);
});

test('a competing receipt, owner epoch or replacement process cannot join or consume an open attempt', () => {
  for (const other of otherTargets) {
    const { coordinator, attempt } = start();
    assert.equal(coordinator.prepareOnClick(other, 'pending', other.receipt.registrar), undefined);
    assert.equal(coordinator.prepareOnClick(structuredClone(first), 'pending'), attempt);
    assert.equal(attempt.acceptStop(other, drained), false);
    assert.equal(attempt.phase, 'deferred');
    assert.equal(attempt.acceptStop(first, drained), false);
  }
});

test('editing a caller-owned snapshot after preparation cannot retarget the accepted stop', () => {
  const current = { ...first, host: { ...first.host }, receipt: { ...first.receipt, registrar: { ...registrar } } };
  const attempt = createMaintenanceRestartCoordinator().prepareOnClick(current, 'pending');
  assert.ok(attempt);
  current.receipt.receiptId = otherTargets[0]!.receipt.receiptId;
  current.host.pid += 1;
  current.receipt.registrar.pid += 1;
  assert.equal(attempt.acceptStop(first, drained), true);
});

test('late durable drain evidence cannot commit a deferred click or deliver two stops to concurrent windows', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'maintenance-drain-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'receipt');
  const { coordinator, attempt } = start();
  const gate = Promise.withResolvers<void>();
  const late = gate.promise.then(async () => {
    const observed = await readFile(filename, 'utf8');
    return attempt.acceptStop({ ...first, receipt: { ...first.receipt, receiptId: observed } }, drained);
  });
  assert.equal(attempt.defer(), true);
  const fresh = coordinator.prepareOnClick(first, 'pending');
  assert.ok(fresh);
  assert.notEqual(fresh, attempt);
  const duplicate = coordinator.prepareOnClick(first, 'pending');
  assert.equal(duplicate, fresh);
  await writeFile(filename, first.receipt.receiptId);
  gate.resolve();
  const accepted = await Promise.all([
    late,
    gate.promise.then(() => fresh.acceptStop(first, drained)),
    gate.promise.then(() => duplicate!.acceptStop(first, drained)),
  ]);
  assert.deepEqual(accepted, [false, true, false]);
});

test('unsettled work, missing admission, cancelled receipt or changed authorization consumes the old click', () => {
  for (const change of [
    { activity: 'busy' }, { activity: 'unknown' }, { phase: 'other' },
    { admissionClosed: false }, { writableControl: false },
  ] as const) {
    const { attempt } = start();
    assert.equal(attempt.acceptStop(first, { ...drained, ...change }), false);
    assert.equal(attempt.phase, 'deferred');
    assert.equal(attempt.acceptStop(first, drained), false);
  }
});

test('only a verified exit of the pinned tree allows the launcher to bind a distinct successor', () => {
  const { attempt } = start();
  assert.equal(attempt.observeExit(first, 'verified-tree-exit'), false);
  assert.equal(attempt.acceptStop(first, drained), true);
  assert.equal(attempt.defer(), false);
  for (const event of ['host-exited', 'endpoint-revoked'] as const)
    assert.equal(attempt.observeExit(first, event), false);
  for (const other of otherTargets) assert.equal(attempt.observeExit(other, 'verified-tree-exit'), false);
  assert.equal(attempt.bindLaunchedHost(second), false);
  assert.equal(attempt.observeExit(first, 'verified-tree-exit'), true);
  for (const invalid of [
    { ...second, host: { ...second.host, instanceId: first.host.instanceId } },
    { ...second, host: { ...first.host, instanceId: 'H2', executablePath: '/updated/host' } },
    { ...second, receipt: otherTargets[0]!.receipt },
  ]) assert.equal(attempt.bindLaunchedHost(invalid), false);
  assert.equal(attempt.bindLaunchedHost(second), true);
  assert.equal(attempt.bindLaunchedHost(second), false);
});

function handoff() {
  const { coordinator, attempt } = start();
  assert.ok(attempt.acceptStop(first, drained));
  assert.ok(attempt.observeExit(first, 'verified-tree-exit'));
  assert.ok(attempt.bindLaunchedHost(second));
  return { coordinator, attempt };
}

test('a reader skips the original receipt until a new click explicitly authorizes its own retirement', () => {
  const { coordinator, attempt } = handoff();
  assert.equal(attempt.observeRecovery(second, 'reader-skipped'), true);
  assert.equal(attempt.settle(second, 'completed'), false);
  assert.equal(attempt.acceptStop(second, drained), false);
  assert.equal(coordinator.prepareOnClick(second, 'pending'), undefined);
  const retry = coordinator.prepareOnClick(second, 'pending', registrar);
  assert.ok(retry);
  assert.notEqual(retry, attempt);
  assert.equal(retry.acceptStop(second, drained), true);
});

test('startup failure or cancellation never settles the receipt before writer entry', () => {
  for (const [event, expected] of [['failed', 'startup-failed'], ['cancelled', 'startup-cancelled']] as const) {
    const { coordinator, attempt } = handoff();
    assert.equal(attempt.observeRecovery({ ...second, ownerGeneration: second.ownerGeneration + 1 }, event), false);
    for (const result of ['completed', 'backup-retained'] as const) {
      assert.equal(Reflect.apply(attempt.observeRecovery, attempt, [second, result]), false);
    }
    assert.equal(attempt.phase, 'awaiting-writer');
    assert.equal(attempt.observeRecovery(second, event), true);
    assert.equal(attempt.phase, expected);
    assert.equal(attempt.settle(second, event), false);
    assert.equal(attempt.observeRecovery(second, 'writer-entered'), false);
    assert.equal(coordinator.prepareOnClick(second, 'pending'), undefined);
    const retry = coordinator.prepareOnClick(second, 'pending', registrar);
    assert.ok(retry);
    assert.notEqual(retry, attempt);
    assert.equal(retry.phase, 'draining');
  }
});

test('writer entry and durable outcome must refer to the launched successor, owner and exact receipt', () => {
  for (const outcome of ['failed', 'cancelled', 'backup-retained', 'completed'] as const) {
    const { attempt } = handoff();
    const wrong = [
      first, { ...second, receipt: otherTargets[0]!.receipt },
      { ...second, ownerGeneration: second.ownerGeneration + 1 },
    ];
    for (const other of wrong) assert.equal(attempt.observeRecovery(other, 'writer-entered'), false);
    assert.equal(attempt.settle(second, outcome), false);
    assert.ok(attempt.observeRecovery(second, 'writer-entered'));
    for (const other of wrong) assert.equal(attempt.settle(other, outcome), false);
    assert.ok(attempt.settle(second, outcome));
    assert.equal(attempt.phase, outcome);
    assert.equal(attempt.settle(second, outcome), false);
  }
});
