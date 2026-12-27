import syncFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ warn: mocks.warn }),
}));

import { createHandoffProvisioningService } from '../handoffProvisioning';

const tempDirs: string[] = [];
const ownerToken = {};

function createService(userDataDir: string) {
  return createHandoffProvisioningService({
    getUserDataDir: () => userDataDir,
    getOwnerScopeKey: () => 'owner',
    captureOwnerToken: () => ownerToken,
    isOwnerTokenCurrent: (token) => token === ownerToken,
    readSessionLifecycle: async () => ({
      state: 'active',
      localProjectDir: '/repo',
    }),
    bindWorktreeToSession: async () => {},
    setProvisioningLock: () => {},
    createWorktree: async () => ({ ok: false, message: 'unused' }),
    discardOrphanWorktree: async () => {},
    isQueueBusy: async () => false,
  });
}

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-prov-log-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  mocks.warn.mockClear();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('handoff provisioning logging', () => {
  it('logs non-ENOENT archive scan failures with the stage and safe error code', async () => {
    const dir = await makeTempDir();
    const file = path.join(dir, 'worktree-provisioning.json');
    await fs.writeFile(file, JSON.stringify({ version: 1, entries: [] }));
    const originalReaddir = syncFs.readdirSync;
    vi.spyOn(syncFs, 'readdirSync').mockImplementation(((target: syncFs.PathLike) => {
      if (String(target) === dir) {
        throw Object.assign(new Error(`EACCES: permission denied, scandir '${dir}'`), {
          code: 'EACCES',
        });
      }
      return (originalReaddir as (value: syncFs.PathLike) => unknown)(target);
    }) as typeof syncFs.readdirSync);

    const service = createService(dir);
    expect(service.holdsRestoredQueue()).toBe(true);
    expect(mocks.warn).toHaveBeenCalledWith(
      'worktree provisioning state file archive scan failed',
      { stage: 'archive-scan', code: 'EACCES' },
    );
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(dir);
  });

  it('uses a fixed diagnostic code when an archive scan failure code is not safe', async () => {
    const dir = await makeTempDir();
    const originalReaddir = syncFs.readdirSync;
    vi.spyOn(syncFs, 'readdirSync').mockImplementation(((target: syncFs.PathLike) => {
      if (String(target) === dir) {
        throw Object.assign(new Error(`failed under '${dir}'`), {
          code: `unsafe/${dir}`,
        });
      }
      return (originalReaddir as (value: syncFs.PathLike) => unknown)(target);
    }) as typeof syncFs.readdirSync);

    const service = createService(dir);
    expect(service.holdsRestoredQueue()).toBe(true);
    expect(mocks.warn).toHaveBeenCalledWith(
      'worktree provisioning state file archive scan failed',
      { stage: 'archive-scan', code: 'UNKNOWN' },
    );
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(dir);
  });

  it('does not log an ENOENT archive scan failure', async () => {
    const dir = await makeTempDir();
    vi.spyOn(syncFs, 'readdirSync').mockImplementation(() => {
      throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    });

    const service = createService(dir);
    expect(service.holdsRestoredQueue()).toBe(false);
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('logs corrupt-file archive failures without leaking paths with spaces, including nested causes', async () => {
    const dirs = [
      'C:\\Test Person\\AppData\\Roaming\\Demo',
      '/Users/Test Person/Library/Application Support/Demo',
    ];
    for (const dir of dirs) {
      mocks.warn.mockClear();
      vi.spyOn(syncFs, 'readdirSync').mockReturnValue([] as never);
      vi.spyOn(syncFs, 'readFileSync').mockReturnValue('{"version":1,"entries":[' as never);
      vi.spyOn(syncFs, 'existsSync').mockReturnValue(false);
      vi.spyOn(syncFs, 'renameSync').mockImplementation(((source: syncFs.PathLike, target: syncFs.PathLike) => {
        const archiveError = Object.assign(
          new Error(`EACCES: permission denied, rename '${String(source)}' -> '${String(target)}'`),
          {
            code: 'EACCES',
            errno: -13,
            cause: Object.assign(
              new Error(`EBUSY: resource busy or locked, unlink '${dir}'`),
              { code: 'EBUSY', errno: -16 },
            ),
          },
        );
        throw archiveError;
      }) as typeof syncFs.renameSync);

      const service = createService(dir);
      const result = await service.recordFailure({
        sessionId: 'task-1',
        baseRepo: '/repo',
        sourceBranch: 'main',
        error: 'worktree creation failed',
      });
      expect(result.ok).toBe(true);
      const archiveCall = mocks.warn.mock.calls.find(
        ([message]) => message === 'worktree provisioning state file archive failed',
      );
      expect(archiveCall).toBeDefined();
      const details = archiveCall?.[1] as { stage?: unknown; error?: unknown };
      expect(details.stage).toBe('archive-rename');
      expect(typeof details.error).toBe('string');
      const errorText = details.error as string;
      expect(errorText).toContain('EACCES');
      expect(errorText).toContain('-13');
      expect(errorText).toContain('EBUSY');
      expect(errorText).toContain('-16');
      expect(errorText).not.toContain('Test Person');
      expect(errorText).not.toContain('Person');
      expect(errorText).not.toContain('Support');
      expect(errorText).not.toContain('Application Support');
      expect(errorText).not.toContain('worktree-provisioning.json');
      expect(errorText).not.toContain(dir);
      vi.restoreAllMocks();
    }
  });
});
