import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { beforeAll, afterAll, describe, expect, it, vi } from 'vitest';

import {
  attachStartupCindyInstallWindow,
  claimPendingCindyInstall,
  notifyPendingCindyInstall,
  peekPendingCindyInstall,
  queueOsCindyInstall,
  queuePendingCindyInstall,
} from '../openFileInstall.js';
import type { CindyPackageOpenResolution } from '../openFileInstallCore.js';
import type { DataOwnerPushStamp } from '../../../shared/dataOwnerPush';
import { resolveLocalCindyPackageForOpen } from '../../shellOpenPath.js';

const ownerA = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
const ownerB = { dataOwnerId: 'owner-b', ownerGeneration: 2 };
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'open-file-install-')));
const packagePath = path.join(root, 'example.cindy');
beforeAll(() => {
  for (const name of ['example', 'resolved', 'replacement', 'latest']) fs.writeFileSync(path.join(root, name + '.cindy'), name);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function makeWindow(id: number) {
  return { isDestroyed: vi.fn(() => false), webContents: Object.assign(new EventEmitter(), { id, mainFrame: {}, isDestroyed: () => false, send: vi.fn() }) };
}

function commitDocument(window: ReturnType<typeof makeWindow>, url: string) {
  window.webContents.emit('did-navigate', {}, url);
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
    queuePendingCindyInstall(path.join(root, 'replacement.cindy'), mainWindow as never, ownerA, () => ownerA);
    expect(claimPendingCindyInstall(10, stale.id)).toBeNull();
    expect(peekPendingCindyInstall(10)?.filePath).toBe(path.join(root, 'replacement.cindy'));
    mainWindow.isDestroyed.mockReturnValue(true);
    expect(peekPendingCindyInstall(10)).toBeNull();
    expect(queuePendingCindyInstall(packagePath, mainWindow as never, ownerA, () => ownerA)).toBe(false);
  });
});

describe('OS Cindy file install', () => {
  const resolvedPath = path.join(root, 'resolved.cindy');
  const resolvedPackage = { kind: 'package', targetPath: resolvedPath } as const;

  it('validates the resolved path during startup and delivers it after the first stable sign-in and window attachment', async () => {
    const mainWindow = makeWindow(10);
    let owner: DataOwnerPushStamp | null = null;
    const { promise, resolve } = Promise.withResolvers<string>();
    const realpath = vi.fn(() => promise);
    const queued = queueOsCindyInstall(null, null, () => owner, () =>
      resolveLocalCindyPackageForOpen(packagePath, () => true, {
        realpath, stat: async () => ({ isFile: () => true }),
      }));
    expect(realpath).toHaveBeenCalledExactlyOnceWith(packagePath);
    owner = ownerA;
    notifyPendingCindyInstall();
    expect(peekPendingCindyInstall(10)).toBeNull();
    resolve(resolvedPath);
    expect(await queued).toBe(true);
    attachStartupCindyInstallWindow(mainWindow as never);
    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    commitDocument(mainWindow, 'file:///cindy/index.html');
    expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith('ghosts:install-requested');
    const pending = peekPendingCindyInstall(10)!;
    expect(pending.owner).toEqual(ownerA);
    expect(claimPendingCindyInstall(10, pending.id)).toBe(resolvedPath);
    expect(claimPendingCindyInstall(10, pending.id)).toBeNull();
  });

  it.each(['file:///cindy/index.html', 'http://localhost:5173/'])('skips the startup blank page, binds to %s and drops the request after a later navigation', async (appUrl) => {
    const mainWindow = makeWindow(10);
    const navigate = () => mainWindow.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    expect(await queueOsCindyInstall(null, null, () => ownerA, async () => resolvedPackage)).toBe(true);
    attachStartupCindyInstallWindow(mainWindow as never);
    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    expect(peekPendingCindyInstall(10)).toBeNull();
    commitDocument(mainWindow, 'about:blank');
    notifyPendingCindyInstall();
    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    expect(peekPendingCindyInstall(10)).toBeNull();
    navigate();
    commitDocument(mainWindow, appUrl);
    expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith('ghosts:install-requested');
    expect(peekPendingCindyInstall(10)).toMatchObject({ filePath: resolvedPath, owner: ownerA });
    navigate();
    expect(peekPendingCindyInstall(10)).toBeNull();
    commitDocument(mainWindow, 'about:blank');
    expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith('ghosts:install-requested');
    expect(peekPendingCindyInstall(10)).toBeNull();
  });

  it('holds a file validated on the blank page until the app document commits', async () => {
    const mainWindow = makeWindow(30);
    const { promise, resolve } = Promise.withResolvers<CindyPackageOpenResolution>();
    const queued = queueOsCindyInstall(null, null, () => ownerA, () => promise);
    attachStartupCindyInstallWindow(mainWindow as never);
    commitDocument(mainWindow, 'about:blank');
    resolve(resolvedPackage);
    expect(await queued).toBe(true);
    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    expect(peekPendingCindyInstall(30)).toBeNull();
    mainWindow.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    commitDocument(mainWindow, 'file:///cindy/index.html');
    expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith('ghosts:install-requested');
    const pending = peekPendingCindyInstall(30)!;
    expect(claimPendingCindyInstall(30, pending.id)).toBe(resolvedPath);
  });

  it('rejects a cold-start validation result that arrives after the initial document is replaced', async () => {
    const mainWindow = makeWindow(10);
    const { promise, resolve } = Promise.withResolvers<CindyPackageOpenResolution>();
    const queued = queueOsCindyInstall(null, null, () => ownerA, () => promise);
    attachStartupCindyInstallWindow(mainWindow as never);
    commitDocument(mainWindow, 'about:blank');
    mainWindow.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    commitDocument(mainWindow, 'file:///cindy/index.html');
    mainWindow.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    commitDocument(mainWindow, 'file:///cindy/other.html');
    resolve(resolvedPackage);
    expect(await queued).toBe(false);
    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    expect(peekPendingCindyInstall(10)).toBeNull();
  });

  it('drops a request bound to a loaded window when that window navigates to another document', () => {
    const mainWindow = makeWindow(10);
    expect(queuePendingCindyInstall(packagePath, mainWindow as never, ownerA, () => ownerA)).toBe(true);
    attachStartupCindyInstallWindow(mainWindow as never);
    mainWindow.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    commitDocument(mainWindow, 'file:///cindy/other.html');
    expect(peekPendingCindyInstall(10)).toBeNull();
  });

  it.each(['rollback', 'switch'] as const)('holds a file opened during a boundary until %s', async (outcome) => {
    const mainWindow = makeWindow(10);
    let owner: DataOwnerPushStamp | null = null;
    expect(await queueOsCindyInstall(mainWindow as never, ownerA, () => owner, async () => resolvedPackage)).toBe(true);
    expect(peekPendingCindyInstall(10)).toBeNull();
    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    owner = outcome === 'rollback' ? ownerA : ownerB;
    notifyPendingCindyInstall();
    if (outcome === 'rollback') {
      const pending = peekPendingCindyInstall(10)!;
      expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith('ghosts:install-requested');
      expect(claimPendingCindyInstall(10, pending.id)).toBe(resolvedPath);
    } else {
      owner = ownerA;
      notifyPendingCindyInstall();
      expect(mainWindow.webContents.send).not.toHaveBeenCalled();
      expect(peekPendingCindyInstall(10)).toBeNull();
    }
  });

  it('does not rebind a cold-start file if a second account signs in before validation completes', async () => {
    const mainWindow = makeWindow(10);
    let owner: DataOwnerPushStamp | null = null;
    const { promise, resolve } = Promise.withResolvers<CindyPackageOpenResolution>();
    const queued = queueOsCindyInstall(null, null, () => owner, () => promise);
    owner = ownerA;
    notifyPendingCindyInstall();
    owner = ownerB;
    notifyPendingCindyInstall();
    attachStartupCindyInstallWindow(mainWindow as never);
    resolve(resolvedPackage);
    expect(await queued).toBe(false);
    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    expect(peekPendingCindyInstall(10)).toBeNull();
  });

  it.each(['blocked', 'not-package'] as const)('does not expose a %s OS path after sign-in', async (kind) => {
    const mainWindow = makeWindow(10);
    let owner: DataOwnerPushStamp | null = null;
    expect(await queueOsCindyInstall(mainWindow as never, null, () => owner, async () => ({ kind }))).toBe(false);
    owner = ownerA;
    notifyPendingCindyInstall();
    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    expect(peekPendingCindyInstall(10)).toBeNull();
  });

  it('does not hand a validated file to a replacement window after its original window closes', async () => {
    const mainWindow = makeWindow(10);
    const replacement = makeWindow(20);
    const { promise, resolve } = Promise.withResolvers<CindyPackageOpenResolution>();
    const queued = queueOsCindyInstall(mainWindow as never, ownerA, () => ownerA, () => promise);
    mainWindow.isDestroyed.mockReturnValue(true);
    attachStartupCindyInstallWindow(replacement as never);
    resolve(resolvedPackage);
    expect(await queued).toBe(false);
    expect(mainWindow.webContents.send).not.toHaveBeenCalled();
    expect(replacement.webContents.send).not.toHaveBeenCalled();
    expect(peekPendingCindyInstall(20)).toBeNull();
  });

  it('ignores a late validation result after a newer open replaces it', async () => {
    const mainWindow = makeWindow(10);
    const { promise, resolve } = Promise.withResolvers<CindyPackageOpenResolution>();
    const previous = queueOsCindyInstall(mainWindow as never, ownerA, () => ownerA, () => promise);
    const latestPath = path.join(root, 'latest.cindy');
    expect(await queueOsCindyInstall(mainWindow as never, ownerA, () => ownerA, async () => ({
      kind: 'package', targetPath: latestPath,
    }))).toBe(true);
    expect(claimPendingCindyInstall(10, peekPendingCindyInstall(10)!.id)).toBe(latestPath);
    resolve(resolvedPackage);
    expect(await previous).toBe(false);
    expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith('ghosts:install-requested');
    expect(peekPendingCindyInstall(10)).toBeNull();
  });

  it.each(['blocked', 'not-package', 'throws'] as const)('preserves an app request when a later OS open is %s', async (outcome) => {
    const mainWindow = makeWindow(10);
    queuePendingCindyInstall(packagePath, mainWindow as never, ownerA, () => ownerA);
    const pending = peekPendingCindyInstall(10)!;
    const { promise, resolve, reject } = Promise.withResolvers<CindyPackageOpenResolution>();
    const failed = queueOsCindyInstall(mainWindow as never, ownerA, () => ownerA, () => promise);
    expect(peekPendingCindyInstall(10)).toEqual(pending);
    if (outcome === 'throws') {
      const failure = new Error('path resolution failed');
      reject(failure);
      await expect(failed).rejects.toBe(failure);
    } else {
      resolve({ kind: outcome });
      expect(await failed).toBe(false);
    }
    expect(mainWindow.webContents.send).toHaveBeenCalledExactlyOnceWith('ghosts:install-requested');
    expect(claimPendingCindyInstall(10, pending.id)).toBe(packagePath);
  });

  it.each(['valid-first', 'invalid-first'] as const)('keeps the earlier OS open when the later one fails (%s)', async (order) => {
    const mainWindow = makeWindow(10);
    const validPath = Promise.withResolvers<CindyPackageOpenResolution>();
    const invalidPath = Promise.withResolvers<CindyPackageOpenResolution>();
    const validOpen = queueOsCindyInstall(mainWindow as never, ownerA, () => ownerA, () => validPath.promise);
    const invalidOpen = queueOsCindyInstall(mainWindow as never, ownerA, () => ownerA, () => invalidPath.promise);
    const completeValid = async () => {
      validPath.resolve(resolvedPackage);
      expect(await validOpen).toBe(true);
    };
    const completeInvalid = async () => {
      invalidPath.resolve({ kind: 'blocked' });
      expect(await invalidOpen).toBe(false);
    };
    if (order === 'valid-first') {
      await completeValid();
      await completeInvalid();
    } else {
      await completeInvalid();
      await completeValid();
    }
    expect(claimPendingCindyInstall(10, peekPendingCindyInstall(10)!.id)).toBe(resolvedPath);
  });

  it('does not restore an older OS open after a validated app request is claimed', async () => {
    const mainWindow = makeWindow(10);
    const { promise, resolve } = Promise.withResolvers<CindyPackageOpenResolution>();
    const previous = queueOsCindyInstall(mainWindow as never, ownerA, () => ownerA, () => promise);
    queuePendingCindyInstall(packagePath, mainWindow as never, ownerA, () => ownerA);
    expect(claimPendingCindyInstall(10, peekPendingCindyInstall(10)!.id)).toBe(packagePath);
    resolve(resolvedPackage);
    expect(await previous).toBe(false);
    expect(peekPendingCindyInstall(10)).toBeNull();
  });
});
