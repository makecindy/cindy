import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enterManagedDesktop } from '../profileHandoverLauncher.js';
import { isWindowsUpdateRunning } from '../windowsUpdateLock.js';

let appData: string;
let source: string;
beforeEach(() => {
  appData = mkdtempSync(join(tmpdir(), 'windows-update-lock-'));
  source = join(appData, 'Cindy');
});
afterEach(() => { rmSync(appData, { recursive: true, force: true }); });

const installation = () => ({ source, appData, region: 'global' as const, version: '1.0.0', platform: 'win32' as const });
const ownLock = () => join(source, 'updates', '.updating');
const attachedLock = (region: string) => join(appData, 'CindyClient', `${region}-0123456789abcdef`, 'updates', '.updating');
const writeLock = (file: string, contents: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
  return file;
};

describe('Windows update lock', () => {
  it('recognizes a running updater both before and after the desktop has moved to the Host', () => {
    expect(isWindowsUpdateRunning(installation())).toBe(false);
    const own = writeLock(ownLock(), `updating ${process.pid}`);
    expect(isWindowsUpdateRunning(installation())).toBe(true);
    rmSync(own);
    const attached = writeLock(attachedLock('global'), `updating ${process.pid}`);
    expect(isWindowsUpdateRunning(installation())).toBe(true);
    rmSync(attached);
    writeLock(attachedLock('cn'), `updating ${process.pid}`);
    expect(isWindowsUpdateRunning(installation())).toBe(false);
  });

  it('never lets a lock left behind by a finished updater keep Cindy closed', () => {
    const finished = spawnSync(process.execPath, ['-e', '']).pid;
    for (const contents of [`updating ${finished}`, 'updating', 'updating 0', '']) {
      writeLock(ownLock(), contents);
      expect(isWindowsUpdateRunning(installation()), contents).toBe(false);
    }
    const hourAgo = new Date(Date.now() - 60 * 60_000);
    utimesSync(writeLock(ownLock(), `updating ${process.pid}`), hourAgo, hourAgo);
    expect(isWindowsUpdateRunning(installation())).toBe(false);
  });

  it('closes the reopened desktop without starting the Host while files are being replaced', async () => {
    writeLock(attachedLock('global'), `updating ${process.pid}`);
    const verify = vi.fn(async () => { throw new Error('must not be reached'); });
    await expect(enterManagedDesktop(installation(), join(appData, 'resources'), verify)).resolves.toBe('coordinate');
    expect(verify).not.toHaveBeenCalled();
    await expect(enterManagedDesktop({ ...installation(), platform: 'darwin' }, join(appData, 'resources'), verify)).rejects.toThrow();
    expect(verify).toHaveBeenCalledOnce();
  });
});
