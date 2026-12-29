import assert from 'node:assert/strict';
import test from 'node:test';
import type { Schedule } from '@cindy/maker-scheduler';
import type { HostAssemblyContext } from './context.js';
import { createHostPrFollow } from './schedule-pr-follow.js';

test('watching starts with the scheduler, and the same start is offered to the step that ends a hold', () => {
  const started = new Set<() => void>();
  const owner = { dataOwnerId: 'owner-a' };
  const follow = createHostPrFollow({
    profileDir: '/fixture', assertWritable() {}, publish() {}, profileHoldGeneration: () => 1,
    github: {
      owner: () => owner, isBoundaryPending: () => false, profileHoldGeneration: () => 1, held: () => false, serverApi: {},
      deviceId: () => 'device', realm: () => 'global', onHold() {}, onOwnerStop() {},
    },
  } as unknown as HostAssemblyContext, {
    scheduler: {
      getSchedulerIfInitialized: () => null,
      onStarted(listener: () => void) { started.add(listener); return () => { started.delete(listener); }; },
      prFollow: { storage: () => null, canPrecheckBusyPrWatch: (_: Schedule) => false },
    } as unknown as Parameters<typeof createHostPrFollow>[1]['scheduler'],
    isSessionBusy: () => false, log: { info() {}, warn() {} },
  });
  assert.deepEqual([...started], [follow.writesReopening]);
});
