import assert from 'node:assert/strict';
import test from 'node:test';
import type { Schedule } from '@cindy/maker-scheduler';
import type { HostAssemblyContext } from './context.js';
import { createHostPrFollow } from './schedule-pr-follow.js';

test('watching starts again when automations start and when writes reopen after a hold', () => {
  const started = new Set<() => void>(), writable = new Set<() => void>(), holds: Array<() => void> = [];
  const owner = { dataOwnerId: 'owner-a' };
  createHostPrFollow({
    profileDir: '/fixture', assertWritable() {}, publish() {}, profileHoldGeneration: () => 1,
    github: {
      owner: () => owner, isBoundaryPending: () => false, profileHoldGeneration: () => 1, held: () => false, serverApi: {},
      deviceId: () => 'device', realm: () => 'global', onHold: (listener: () => void) => { holds.push(listener); }, onOwnerStop() {},
    },
  } as unknown as HostAssemblyContext, {
    scheduler: {
      getSchedulerIfInitialized: () => null,
      onStarted(listener: () => void) { started.add(listener); return () => { started.delete(listener); }; },
      prFollow: { storage: () => null, canPrecheckBusyPrWatch: (_: Schedule) => false },
    } as unknown as Parameters<typeof createHostPrFollow>[1]['scheduler'],
    writable, isSessionBusy: () => false, log: { info() {}, warn() {} },
  });
  assert.equal(started.size, 1);
  assert.deepEqual([...writable], [...started]);
  assert.equal(holds.length, 1);
});
