import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { createHostWindowKeyBinding } from '../agent/wave4/runtimeOwners.js';
import { createWave4ImRegionalRegistrationWiring, regionalRegistrationFallback } from './wave4-im-regional-registration-wiring.js';
import type { HostAssemblyContext } from './context.js';
import { imRegionalProductionFor } from './im-regional-production.js';
import {
  wireWave4ImRegionalProduction,
  type Wave4ImRegionalProductionServices,
} from './im-regional-production-source.js';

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

test('a synchronous regional offer failure leaves the Host owner without a regional runtime instead of failing startup', async () => {
  const f = fakeServices();
  Object.defineProperty(f.services, 'telegram', { get() { throw new Error('telegram projection failed'); } });
  const confirmations = { captureDocument: () => null, sendToDocument: () => false };
  Object.defineProperty(f.services, 'ownerConfirmations', { value: confirmations });
  const lifecycle = wireWave4ImRegionalProduction(f.services).imRegionalProduction;
  const { publicKey } = generateKeyPairSync('ed25519');

  lifecycle.attachServer('host-instance', createHostWindowKeyBinding(publicKey));
  assert.equal(lifecycle.startOwner({ credentials: (() => null) as never, current: () => true }), undefined);
  assert.deepEqual(f.warnings, ['Regional IM owner attach unavailable']);
  await lifecycle.closeOwner();
  await lifecycle.close();
});

test('Host main refuses to start without the wired regional production lifecycle', () => {
  assert.throws(
    () => imRegionalProductionFor({ imRegionalProduction: undefined } as unknown as HostAssemblyContext),
    /PRECONDITION_FAILED/,
  );
});

test('staged WeCom registration source stays out of production, stays lazy and refuses standalone Host work once the server attaches without a regional take', async t => {
  const f = fakeServices();
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'regional-registration-source-')));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  let captures = 0;
  Object.assign(f.services, {
    profileDir: profile,
    captureWave4: () => { captures += 1; return null; },
    captureOwnerCredentials: () => null,
  });
  Object.assign(f.services.taskWriteAdmission, {
    readOwnerStamp: () => ({ dataOwnerId: 'owner-a', ownerGeneration: 1 }),
    isOwnerBoundaryPending: () => false,
  });
  const production = wireWave4ImRegionalProduction(f.services);
  assert.deepEqual(Object.keys(production), ['imRegionalProduction']);
  const staged = createWave4ImRegionalRegistrationWiring(f.services as never, undefined,
    regionalRegistrationFallback(f.services as never, production.imRegionalProduction));
  const wired = { ...staged.sources, imRegionalProduction: production.imRegionalProduction };
  assert.deepEqual([f.holds.length, f.ownerStops.length], [0, 0]);
  const request = (): HostIpcHandlerContext => ({
    owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 }, caller: 'local', callerDocument: 'doc-a',
    nativeHostInstance: 'host-instance', signal: new AbortController().signal,
    assertCallerAuthorized() {}, registerReplyCheck() {}, onReplyFinished() {},
  });

  assert.throws(() => wired.captureRegionalRegistration(request(), 'wecomBot:get-status'), { code: 'PERMISSION_DENIED' });
  assert.equal(captures, 1);
  assert.deepEqual([f.holds.length, f.ownerStops.length], [1, 1]);

  wired.imRegionalProduction.attachServer('host-instance', createHostWindowKeyBinding());
  for (const channel of ['wecomBot:set-config', 'botImConnection:wecom-registration-begin'] as const) {
    assert.throws(() => wired.captureRegionalRegistration(request(), channel), /IM_REGIONAL_HANDOVER_REQUIRED/);
  }
  assert.equal(captures, 1);
  await wired.imRegionalProduction.close();
});
