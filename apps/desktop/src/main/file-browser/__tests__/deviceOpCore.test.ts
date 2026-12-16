import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFileBrowserRemoteOpHandler } from '../deviceOpCore.js';

describe('file-browser remote op admission ports', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function makeDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-device-op-core-'));
    dirs.push(dir);
    return dir;
  }

  it('requires and rechecks write admission after the working directory await', async () => {
    const dir = makeDir();
    const assertCurrent = vi.fn();
    let checks = 0;
    let allowed = true;
    let releaseGuard!: () => void;
    let guardEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      guardEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseGuard = resolve;
    });
    const handle = createFileBrowserRemoteOpHandler({
      checkRemoteWorkingDir: async () => {
        guardEntered();
        await gate;
        return { allowed: true, source: 'filesystem' };
      },
      getRipgrepBinaryPath: () => '/nonexistent/rg',
      assertCurrent,
      captureWriteAdmission: () => () => {
        checks += 1;
        if (!allowed) throw new Error('[PERMISSION_DENIED] admission revoked');
      },
      capabilities: { fileRead: false, dirExport: false, folderAttachment: false },
      resolveWorkdirExecution: async () => ({ kind: 'local' }),
    });

    const pending = handle({ op: 'writeFile', workdir: dir, relPath: 'late.txt', content: 'late' });
    await entered;
    allowed = false;
    releaseGuard();
    await expect(pending).rejects.toThrow('admission revoked');
    expect(checks).toBeGreaterThanOrEqual(2);
    expect(assertCurrent).toHaveBeenCalled();
    expect(fs.existsSync(path.join(dir, 'late.txt'))).toBe(false);
  });

  it('does not call write admission for read-only ops while still checking current state', async () => {
    const dir = makeDir();
    fs.writeFileSync(path.join(dir, 'read.txt'), 'content');
    const assertCurrent = vi.fn();
    const captureWriteAdmission = vi.fn(() => () => {});
    const handle = createFileBrowserRemoteOpHandler({
      checkRemoteWorkingDir: async () => ({ allowed: true, source: 'filesystem' }),
      getRipgrepBinaryPath: () => '/nonexistent/rg',
      assertCurrent,
      captureWriteAdmission,
      capabilities: { fileRead: true, dirExport: false, folderAttachment: false },
      resolveWorkdirExecution: async () => ({ kind: 'local' }),
    });
    const result = await handle({ op: 'readFile', workdir: dir, relPath: 'read.txt' });
    expect(result).toMatchObject({ ok: true });
    expect(captureWriteAdmission).not.toHaveBeenCalled();
    expect(assertCurrent).toHaveBeenCalled();
  });
});
