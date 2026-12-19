import assert from 'node:assert/strict';
import test from 'node:test';
import { createHostWindowKeyBinding } from '../agent/wave4/runtimeOwners.js';
import type { HostAssemblyContext } from './context.js';
import { imRegionalProductionFor } from './im-regional-production.js';
import {
  wireWave4ImRegionalProduction,
  type Wave4ImRegionalProductionServices,
} from './wiring/wave4-im-regional-production.js';

function fakeServices() {
  const holds: Array<() => void> = [];
  const gates: Array<() => Promise<boolean> | boolean> = [];
  const ownerStops: Array<() => void> = [];
  const writable = new Set<() => void>();
  const warnings: string[] = [];
  const remove = <T>(list: T[], item: T) => () => {
    const index = list.indexOf(item);
    if (index >= 0) list.splice(index, 1);
  };
  const services = {
    profileDir: '/regional-production-profile',
    account: { authenticated: true, realm: 'cn' },
    admission: null,
    eventHub: { publish() {} },
    hostLog: { warn: (message: string) => { warnings.push(message); } },
    ownerBoundary: { onStop: (listener: () => void) => { ownerStops.push(listener); return remove(ownerStops, listener); } },
    profileHolds: {
      subscribe: (listener: () => void) => { holds.push(listener); return remove(holds, listener); },
      addReleaseGate: (gate: () => Promise<boolean> | boolean) => { gates.push(gate); return remove(gates, gate); },
    },
    taskWriteAdmission: {
      profileHoldGeneration: () => 0,
      assertWritable() {},
    },
    profileWritableListeners: writable,
    ownerConfirmations: null,
    targetedConfirmations: null,
    telegram: null,
  } as unknown as Wave4ImRegionalProductionServices;
  return { services, holds, gates, ownerStops, writable, warnings };
}

test('regional production lifecycle stays unattached and subscribes nothing until the server attaches it', async () => {
  const f = fakeServices();
  const lifecycle = wireWave4ImRegionalProduction(f.services).imRegionalProduction;

  assert.equal(lifecycle.isAttachedHost(), false);
  assert.equal(lifecycle.startOwner({ credentials: (() => null) as never, current: () => true }), undefined);
  await lifecycle.closeOwner();
  await lifecycle.close();
  assert.deepEqual([f.holds.length, f.gates.length, f.ownerStops.length, f.writable.size], [0, 0, 0, 0]);
  assert.deepEqual(f.warnings, []);
});

test('attached regional production lifecycle without owner confirmations never mounts and disposeListeners releases every hold hook once', async () => {
  const f = fakeServices();
  const lifecycle = wireWave4ImRegionalProduction(f.services).imRegionalProduction;
  const windowKey = createHostWindowKeyBinding();

  lifecycle.attachServer('host-instance', windowKey);
  lifecycle.attachServer('host-instance', windowKey);
  assert.equal(lifecycle.isAttachedHost(), true);
  assert.deepEqual([f.holds.length, f.gates.length, f.ownerStops.length, f.writable.size], [1, 1, 1, 1]);
  assert.equal(await f.gates[0]!(), true);

  assert.equal(lifecycle.startOwner({ credentials: (() => null) as never, current: () => true }), undefined);

  lifecycle.disposeListeners();
  assert.deepEqual([f.holds.length, f.gates.length, f.ownerStops.length, f.writable.size], [0, 0, 0, 0]);
  await lifecycle.close();
  assert.deepEqual(f.warnings, []);
});

test('Host main refuses to start without the wired regional production lifecycle', () => {
  assert.throws(
    () => imRegionalProductionFor({ imRegionalProduction: undefined } as unknown as HostAssemblyContext),
    /PRECONDITION_FAILED/,
  );
});
