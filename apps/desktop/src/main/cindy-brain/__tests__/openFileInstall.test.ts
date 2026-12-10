import { describe, expect, it, vi } from 'vitest';

import {
  claimPendingCindyInstall,
  notifyPendingCindyInstall,
  peekPendingCindyInstall,
  queuePendingCindyInstall,
} from '../openFileInstall.js';
import type { DataOwnerPushStamp } from '../../../shared/dataOwnerPush';

const ownerA = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const ownerB = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
const packagePath = '/tmp/example.cindy';

function makeWindow(id: number) {
  return { isDestroyed: vi.fn(() => false), webContents: { id, isDestroyed: () => false, send: vi.fn() } };
}

describe('pending Cindy file install', () => {
  it('waits through cold-start auth and pins the request to the first stable account', () => {
    const mainWindow = makeWindow(10);
    let owner: DataOwnerPushStamp | null = { dataOwnerId: null, ownerGeneration: 0 };
    expect(queuePendingCindyInstall(packagePath, mainWindow as never, null, () => owner)).toBe(true);
    expect(peekPendingCindyInstall(10)).toBeNull();
    owner = null;
    notifyPendingCindyInstall();
    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    owner = ownerA;
    notifyPendingCindyInstall();
    expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith('ghosts:install-requested');
    expect(peekPendingCindyInstall(10)).toMatchObject({ filePath: packagePath, owner: ownerA });
    owner = ownerB;
    notifyPendingCindyInstall();
    expect(peekPendingCindyInstall(10)).toBeNull();
    expect(mainWindow.webContents.send).toHaveBeenCalledOnce();
  });

  it('allows a fresh claim after rollback but never consumes from a secondary window', () => {
    const mainWindow = makeWindow(10);
    let owner: DataOwnerPushStamp | null = ownerA;
    queuePendingCindyInstall(packagePath, mainWindow as never, ownerA, () => owner);
    const pending = peekPendingCindyInstall(10)!;
    expect(peekPendingCindyInstall(20)).toBeNull();
    expect(claimPendingCindyInstall(20, pending.id)).toBeNull();
    owner = null;
    expect(claimPendingCindyInstall(10, pending.id)).toBeNull();
    owner = ownerA;
    notifyPendingCindyInstall();
    expect(peekPendingCindyInstall(10)).toEqual(pending);
    expect(claimPendingCindyInstall(10, pending.id)).toBe(packagePath);
    expect(claimPendingCindyInstall(10, pending.id)).toBeNull();
  });

  it('does not consume a replacement request or deliver one to a closed window', () => {
    const mainWindow = makeWindow(10);
    queuePendingCindyInstall(packagePath, mainWindow as never, ownerA, () => ownerA);
    const stale = peekPendingCindyInstall(10)!;
    queuePendingCindyInstall('/tmp/replacement.cindy', mainWindow as never, ownerA, () => ownerA);
    expect(claimPendingCindyInstall(10, stale.id)).toBeNull();
    expect(peekPendingCindyInstall(10)?.filePath).toBe('/tmp/replacement.cindy');
    mainWindow.isDestroyed.mockReturnValue(true);
    expect(peekPendingCindyInstall(10)).toBeNull();
    expect(queuePendingCindyInstall(packagePath, mainWindow as never, ownerA, () => ownerA)).toBe(false);
  });
});
