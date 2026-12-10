import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  windows: [] as Array<{
    isDestroyed: () => boolean;
    webContents: { id: number; send: ReturnType<typeof vi.fn> };
  }>,
}));

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => state.windows,
  },
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

import { handleIncomingCindyFile, takePendingCindyInstall } from '../openFileInstall.js';

let tempDir = '';

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-open-file-install-'));
  state.windows = [];
  takePendingCindyInstall();
});

afterEach(() => {
  takePendingCindyInstall();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('handleIncomingCindyFile', () => {
  it('targets the provided window and prevents other windows from stealing pending installs', async () => {
    const file = path.join(tempDir, 'eval-lab-1.0.0.cindy');
    fs.writeFileSync(file, 'pkg');
    const mainWin = { isDestroyed: () => false, webContents: { id: 10, send: vi.fn() } };
    const otherWin = { isDestroyed: () => false, webContents: { id: 20, send: vi.fn() } };
    state.windows = [mainWin, otherWin];

    const handled = await handleIncomingCindyFile(file, 'shell-open-path', {
      targetWindow: mainWin as never,
      isCurrent: () => true,
      requireTargetWindow: true,
    });

    expect(handled).toBe(true);
    expect(mainWin.webContents.send).toHaveBeenCalledExactlyOnceWith('ghosts:install-requested');
    expect(otherWin.webContents.send).not.toHaveBeenCalled();
    expect(takePendingCindyInstall(20)).toBeNull();
    expect(takePendingCindyInstall(10)).toBe(file);
    expect(takePendingCindyInstall(10)).toBeNull();
  });

  it('discards pending install when owner session changes before or after dispatch', async () => {
    const file = path.join(tempDir, 'eval-lab-1.0.0.cindy');
    fs.writeFileSync(file, 'pkg');
    const mainWin = { isDestroyed: () => false, webContents: { id: 10, send: vi.fn() } };
    state.windows = [mainWin];

    const rejectedBefore = await handleIncomingCindyFile(file, 'shell-open-path', {
      targetWindow: mainWin as never,
      isCurrent: () => false,
      requireTargetWindow: true,
    });
    expect(rejectedBefore).toBe(false);
    expect(mainWin.webContents.send).not.toHaveBeenCalled();
    expect(takePendingCindyInstall(10)).toBeNull();

    let current = true;
    const accepted = await handleIncomingCindyFile(file, 'shell-open-path', {
      targetWindow: mainWin as never,
      isCurrent: () => current,
      requireTargetWindow: true,
    });
    expect(accepted).toBe(true);
    current = false;
    expect(takePendingCindyInstall(10)).toBeNull();
  });

  it('refuses to broadcast or strand pending state when requireTargetWindow has no live target', async () => {
    const file = path.join(tempDir, 'eval-lab-1.0.0.cindy');
    fs.writeFileSync(file, 'pkg');
    const spareWin = { isDestroyed: () => false, webContents: { id: 99, send: vi.fn() } };
    state.windows = [spareWin];

    const handled = await handleIncomingCindyFile(file, 'shell-open-path', {
      targetWindow: null,
      requireTargetWindow: true,
    });

    expect(handled).toBe(false);
    expect(spareWin.webContents.send).not.toHaveBeenCalled();
    expect(takePendingCindyInstall(99)).toBeNull();
  });

  it('rejects missing files and directories', async () => {
    const missing = path.join(tempDir, 'missing.cindy');
    const dir = path.join(tempDir, 'dir.cindy');
    fs.mkdirSync(dir);
    const win = { isDestroyed: () => false, webContents: { id: 1, send: vi.fn() } };
    state.windows = [win];

    expect(await handleIncomingCindyFile(missing, 'shell-open-path')).toBe(false);
    expect(await handleIncomingCindyFile(dir, 'shell-open-path')).toBe(false);
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(takePendingCindyInstall()).toBeNull();
  });
});
