import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockWriteFile, mockRename } = vi.hoisted(() => ({
  mockWriteFile: vi.fn<typeof fs.writeFile>(),
  mockRename: vi.fn<typeof fs.rename>(),
}));

vi.mock('node:fs/promises', async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  mockWriteFile.mockImplementation(actual.writeFile);
  mockRename.mockImplementation(actual.rename);
  const patched = {
    ...actual,
    writeFile: mockWriteFile,
    rename: mockRename,
  };
  return {
    ...patched,
    default: patched,
  };
});

import { VersionedDaemonStore } from '../upgrade/versionedStore.js';

describe('VersionedDaemonStore writeAtomicJson temp file cleanup', () => {
  const tempRoots: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    mockWriteFile.mockReset().mockImplementation(actual.writeFile);
    mockRename.mockReset().mockImplementation(actual.rename);
    await Promise.all(tempRoots.splice(0).map((dir) => actual.rm(dir, { recursive: true, force: true })));
  });

  async function setupStore() {
    const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    const root = await actual.mkdtemp(path.join(os.tmpdir(), 'cindy-write-atomic-'));
    tempRoots.push(root);
    const store = new VersionedDaemonStore(root);
    await store.ensureLayout();
    const existing = {
      activeVersion: '1.0.0',
      previousVersion: null,
      stagedVersion: null,
      stagedSha256: null,
      stagedAt: null,
      pendingCommitVersion: null,
      applyAttempts: 0,
      lastRollbackAt: null,
      rolledBackRelease: null,
    };
    await store.writeUpgradeRecord(existing);
    const unrelatedTmp = `${store.paths.upgradeStateFile}.other.tmp`;
    await actual.writeFile(unrelatedTmp, 'keep-me\n', 'utf8');
    return { actual, root, store, existing, unrelatedTmp };
  }

  it('writes valid JSON and leaves no temp file on success', async () => {
    const { actual, store, unrelatedTmp } = await setupStore();
    const next = {
      activeVersion: '1.1.0',
      previousVersion: '1.0.0',
      stagedVersion: null,
      stagedSha256: null,
      stagedAt: null,
      pendingCommitVersion: null,
      applyAttempts: 0,
      lastRollbackAt: null,
      rolledBackRelease: null,
    };

    await store.writeUpgradeRecord(next);

    const saved = JSON.parse(await actual.readFile(store.paths.upgradeStateFile, 'utf8'));
    expect(saved).toEqual(next);
    const entries = await actual.readdir(store.paths.stateDir);
    const tmpFiles = entries.filter((name) => name.endsWith('.tmp'));
    expect(tmpFiles).toEqual([path.basename(unrelatedTmp)]);
  });

  it('cleans up its exclusive temp file and preserves original error and existing files when writeFile fails', async () => {
    const { actual, store, existing, unrelatedTmp } = await setupStore();
    const writeError = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    let capturedTmpPath = '';

    mockWriteFile.mockImplementationOnce(async (filePath, _data, options) => {
      capturedTmpPath = String(filePath);
      await actual.writeFile(capturedTmpPath, 'partial-json', options as never);
      throw writeError;
    });

    await expect(
      store.writeUpgradeRecord({
        ...existing,
        activeVersion: '2.0.0',
      }),
    ).rejects.toBe(writeError);

    expect(capturedTmpPath).toContain(`${store.paths.upgradeStateFile}.${process.pid}.`);
    await expect(actual.access(capturedTmpPath)).rejects.toThrow();
    expect(JSON.parse(await actual.readFile(store.paths.upgradeStateFile, 'utf8'))).toEqual(existing);
    expect(await actual.readFile(unrelatedTmp, 'utf8')).toBe('keep-me\n');
  });

  it('cleans up its exclusive temp file and preserves original error and existing files when rename fails', async () => {
    const { actual, store, existing, unrelatedTmp } = await setupStore();
    const renameError = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    let capturedTmpPath = '';

    mockRename.mockImplementationOnce(async (oldPath, _newPath) => {
      capturedTmpPath = String(oldPath);
      throw renameError;
    });

    await expect(
      store.writeUpgradeRecord({
        ...existing,
        activeVersion: '2.0.0',
      }),
    ).rejects.toBe(renameError);

    expect(capturedTmpPath).toContain(`${store.paths.upgradeStateFile}.${process.pid}.`);
    await expect(actual.access(capturedTmpPath)).rejects.toThrow();
    expect(JSON.parse(await actual.readFile(store.paths.upgradeStateFile, 'utf8'))).toEqual(existing);
    expect(await actual.readFile(unrelatedTmp, 'utf8')).toBe('keep-me\n');
  });
});
