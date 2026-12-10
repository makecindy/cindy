import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

import { handleIncomingCindyFile, takePendingCindyInstall } from '../openFileInstall.js';

let tempDir = '';

function makeWindow(id: number, destroyed = false) {
  return { isDestroyed: () => destroyed, webContents: { id, isDestroyed: () => false, send: vi.fn() } };
}

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-open-file-install-'));
});

afterEach(() => {
  takePendingCindyInstall(10);
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe('handleIncomingCindyFile', () => {
  it('only lets the designated window consume a pending install', async () => {
    const file = path.join(tempDir, 'eval-lab-1.0.0.cindy');
    fs.writeFileSync(file, 'pkg');
    const mainWin = makeWindow(10);

    const handled = await handleIncomingCindyFile(file, 'open-file', {
      targetWindow: mainWin as never,
      isCurrent: () => true,
    });

    expect(handled).toBe(true);
    expect(mainWin.webContents.send).toHaveBeenCalledExactlyOnceWith('ghosts:install-requested');
    expect(takePendingCindyInstall(20)).toBeNull();
    expect(takePendingCindyInstall(10)).toBe(file);
    expect(takePendingCindyInstall(10)).toBeNull();
  });

  it('discards pending install when owner session changes before or after dispatch', async () => {
    const file = path.join(tempDir, 'eval-lab-1.0.0.cindy');
    fs.writeFileSync(file, 'pkg');
    const mainWin = makeWindow(10);

    const rejectedBefore = await handleIncomingCindyFile(file, 'shell-open-path', {
      targetWindow: mainWin as never,
      isCurrent: () => false,
    });
    expect(rejectedBefore).toBe(false);
    expect(mainWin.webContents.send).not.toHaveBeenCalled();
    expect(takePendingCindyInstall(10)).toBeNull();

    let current = true;
    const accepted = await handleIncomingCindyFile(file, 'shell-open-path', {
      targetWindow: mainWin as never,
      isCurrent: () => current,
    });
    expect(accepted).toBe(true);
    current = false;
    expect(takePendingCindyInstall(10)).toBeNull();
  });

  it('refuses to deliver pending installs to a closed target', async () => {
    const file = path.join(tempDir, 'eval-lab-1.0.0.cindy');
    fs.writeFileSync(file, 'pkg');
    const closedWindow = makeWindow(10, true);

    const handled = await handleIncomingCindyFile(file, 'shell-open-path', {
      targetWindow: closedWindow as never,
      isCurrent: () => true,
    });

    expect(handled).toBe(false);
    expect(closedWindow.webContents.send).not.toHaveBeenCalled();
    expect(takePendingCindyInstall(10)).toBeNull();
  });

  it('rejects missing files and directories', async () => {
    const missing = path.join(tempDir, 'missing.cindy');
    const dir = path.join(tempDir, 'dir.cindy');
    fs.mkdirSync(dir);
    const win = makeWindow(10);
    const options = { targetWindow: win as never, isCurrent: () => true };

    expect(await handleIncomingCindyFile(missing, 'shell-open-path', options)).toBe(false);
    expect(await handleIncomingCindyFile(dir, 'shell-open-path', options)).toBe(false);
    expect(win.webContents.send).not.toHaveBeenCalled();
    expect(takePendingCindyInstall(10)).toBeNull();
  });
});
