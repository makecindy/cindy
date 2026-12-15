import path from 'node:path';
import { app } from 'electron';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';

import {
  acquireWindowsPackagedInstanceBarrier,
  type WindowsPackagedInstanceBarrierLease,
} from '../windowsPackagedInstanceBarrier';

interface SharedBarrierSlot {
  lease: WindowsPackagedInstanceBarrierLease;
  refs: number;
}

interface PendingBarrier {
  promise: Promise<SharedBarrierSlot>;
  waiters: number;
}

type AcquireBarrierFn = (options: {
  userDataDir: string;
  programName: string;
}) => Promise<WindowsPackagedInstanceBarrierLease>;

export function createSharedBarrierGuard(acquire: AcquireBarrierFn) {
  const activeBarriers = new Map<string, SharedBarrierSlot>();
  const pendingBarriers = new Map<string, PendingBarrier>();
  const releasingBarriers = new Map<string, Promise<void>>();

  const releaseSlot = async (key: string, slot: SharedBarrierSlot): Promise<void> => {
    slot.refs -= 1;
    if (slot.refs > 0) return;
    if (activeBarriers.get(key) !== slot) {
      await slot.lease.release();
      return;
    }
    activeBarriers.delete(key);
    const releasing = slot.lease.release().finally(() => {
      if (releasingBarriers.get(key) === releasing) {
        releasingBarriers.delete(key);
      }
    });
    releasingBarriers.set(key, releasing);
    await releasing;
  };

  const acquireSlot = async (key: string, userDataDir: string, programName: string): Promise<SharedBarrierSlot> => {
    while (true) {
      const releasing = releasingBarriers.get(key);
      if (releasing) {
        await releasing;
        continue;
      }
      const active = activeBarriers.get(key);
      if (active) {
        if (active.lease.isHeld()) {
          active.refs += 1;
          return active;
        }
        activeBarriers.delete(key);
        const cleanup = active.lease.release().finally(() => {
          if (releasingBarriers.get(key) === cleanup) {
            releasingBarriers.delete(key);
          }
        });
        releasingBarriers.set(key, cleanup);
        await cleanup;
        continue;
      }
      const pending = pendingBarriers.get(key);
      if (pending) {
        pending.waiters += 1;
        return await pending.promise;
      }
      const record: PendingBarrier = { waiters: 1, promise: Promise.resolve(null as unknown as SharedBarrierSlot) };
      record.promise = acquire({ userDataDir, programName }).then(
        (lease) => {
          const slot: SharedBarrierSlot = { lease, refs: record.waiters };
          if (pendingBarriers.get(key) === record) {
            pendingBarriers.delete(key);
          }
          activeBarriers.set(key, slot);
          return slot;
        },
        (error) => {
          if (pendingBarriers.get(key) === record) {
            pendingBarriers.delete(key);
          }
          throw error;
        },
      );
      pendingBarriers.set(key, record);
      return await record.promise;
    }
  };

  return async function runWithSharedBarrier<T>(
    options: { userDataDir: string; programName: string },
    task: (isHeld: () => boolean) => Promise<T>,
  ): Promise<T> {
    const key = `${options.programName}\0${path.resolve(options.userDataDir).toLowerCase()}`;
    const slot = await acquireSlot(key, options.userDataDir, options.programName);
    try {
      return await task(() => slot.lease.isHeld());
    } finally {
      await releaseSlot(key, slot);
    }
  };
}

const runWithProcessBarrier = createSharedBarrierGuard(acquireWindowsPackagedInstanceBarrier);

export async function withLegacyWorktreeRuntimeGuard<T>(task: (isHeld: () => boolean) => Promise<T>): Promise<T> {
  if (process.platform !== 'win32' || app.isPackaged !== false) return task(() => true);
  return runWithProcessBarrier(
    { userDataDir: app.getPath('userData'), programName: BRAND_IDENTITY.executableName },
    task,
  );
}
