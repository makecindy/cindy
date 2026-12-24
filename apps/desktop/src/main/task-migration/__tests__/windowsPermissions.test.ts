import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';

const simulation = vi.hoisted(() => ({
  windows: false,
  ignoreReadOnly: false,
}));

vi.mock('../../worktree/recoveryArchiveWorkerClient', async () => {
  const { executeRecoveryArchiveTask } = await import('../../worktree/recoveryArchiveTask');
  return {
    runRecoveryArchiveTask: async (...args: Parameters<typeof executeRecoveryArchiveTask>) =>
      executeRecoveryArchiveTask(...args),
  };
});
vi.mock('../../logger', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  const real = actual;
  const simulatedMode = (stats: Stats): number | undefined => {
    if (stats.isDirectory()) return 0o40766;
    if (stats.isFile()) {
      const writable = simulation.ignoreReadOnly || (stats.mode & 0o200) !== 0;
      return writable ? 0o100666 : 0o100444;
    }
    return undefined;
  };
  return {
    ...actual,
    default: {
      ...real,
      chmod: async (target: string, mode: number) => {
        if (!simulation.windows) return real.chmod(target, mode);
        const stats = await real.lstat(target);
        if (stats.isDirectory()) return real.chmod(target, mode & 0o200 ? 0o755 : 0o555);
        return real.chmod(target, mode);
      },
      lstat: async (target: string, options?: unknown) => {
        const stats = await (real.lstat as (path: string, options?: unknown) => Promise<Stats>)(target, options);
        if (!simulation.windows || typeof stats.mode === 'bigint' || stats.isSymbolicLink()) return stats;
        const mode = simulatedMode(stats);
        if (mode === undefined) return stats;
        const copy = Object.create(Object.getPrototypeOf(stats)) as Stats;
        Object.assign(copy, stats);
        copy.mode = mode;
        return copy;
      },
    },
  };
});

import {
  createRecoveryArchive,
  sameRestoredWorktreeFiles,
  sameWorktreeFiles,
  type FileEvidence,
} from '../../worktree/recoveryArchiveIO';
import { restorePeerWorkspace } from '../peerWorkspaceCore';
import { restoreWorkspace, snapshotWorkspace } from '../workspace';

const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;

async function asWindows<T>(run: () => Promise<T>): Promise<T> {
  simulation.windows = true;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    return await run();
  } finally {
    Object.defineProperty(process, 'platform', platformDescriptor);
    simulation.windows = false;
  }
}

async function createSampleProject(root: string): Promise<void> {
  await fs.mkdir(root, { recursive: true });
  await fs.mkdir(path.join(root, 'pkg'), { mode: 0o755 });
  await fs.chmod(path.join(root, 'pkg'), 0o755);
  await fs.writeFile(path.join(root, 'pkg', 'read-write'), 'editable');
  await fs.chmod(path.join(root, 'pkg', 'read-write'), 0o644);
  await fs.writeFile(path.join(root, 'secret'), 'private');
  await fs.chmod(path.join(root, 'secret'), 0o600);
  await fs.writeFile(path.join(root, 'locked'), 'read only');
  await fs.chmod(path.join(root, 'locked'), 0o444);
}

describe('workspace restore with Windows permission readback', () => {
  let root: string;
  let source: string;
  let target: string;
  let artifacts: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-windows-permissions-'));
    source = path.join(root, 'source');
    target = path.join(root, 'target');
    artifacts = path.join(root, 'artifacts');
    await fs.mkdir(target);
    await fs.mkdir(artifacts);
    await createSampleProject(source);
  });

  afterEach(async () => {
    simulation.ignoreReadOnly = false;
    await fs.rm(root, { recursive: true, force: true });
  });

  it('restores the macOS sample on the first attempt when Windows reports writable entries as 0666', async () => {
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    await asWindows(() => restoreWorkspace(snapshot, artifacts, target));
    expect(await fs.readFile(path.join(target, 'pkg', 'read-write'), 'utf8')).toBe('editable');
    expect(await fs.readFile(path.join(target, 'secret'), 'utf8')).toBe('private');
    expect(await fs.readFile(path.join(target, 'locked'), 'utf8')).toBe('read only');
  });

  it('rejects a read-only file that comes back writable on Windows', async () => {
    simulation.ignoreReadOnly = true;
    const snapshot = await snapshotWorkspace(source, artifacts, randomUUID());
    await expect(asWindows(() => restoreWorkspace(snapshot, artifacts, target))).rejects.toThrow(
      'restored worktree files do not match recovery archive',
    );
  });

  it('restores a peer workspace on the first attempt when Windows reports writable entries as 0666', async () => {
    const key = randomBytes(32);
    const archive = await createRecoveryArchive(source, randomUUID(), artifacts, key, '', randomBytes(12));
    const encrypted = await fs.readFile(path.join(artifacts, archive.file));
    const workspace = { version: 1 as const, archive, key: key.toString('base64'), unpackedBytes: 24 };
    key.fill(0);
    await asWindows(() => restorePeerWorkspace(workspace, encrypted, target, () => {}));
    expect(await fs.readFile(path.join(target, 'pkg', 'read-write'), 'utf8')).toBe('editable');
    expect(await fs.readFile(path.join(target, 'secret'), 'utf8')).toBe('private');
    expect(await fs.readFile(path.join(target, 'locked'), 'utf8')).toBe('read only');
  });

  it('rejects a peer workspace whose read-only file comes back writable on Windows', async () => {
    simulation.ignoreReadOnly = true;
    const key = randomBytes(32);
    const archive = await createRecoveryArchive(source, randomUUID(), artifacts, key, '', randomBytes(12));
    const encrypted = await fs.readFile(path.join(artifacts, archive.file));
    const workspace = { version: 1 as const, archive, key: key.toString('base64'), unpackedBytes: 24 };
    key.fill(0);
    await expect(asWindows(() => restorePeerWorkspace(workspace, encrypted, target, () => {}))).rejects.toThrow(
      'MIGRATION_INVALID_MANIFEST',
    );
  });

  it('compares only platform-expressible modes on Windows and keeps hashes, kinds, counts and POSIX modes strict', () => {
    const file = (mode: number, hash = 'a'.repeat(64)): FileEvidence => ({ kind: 'file', hash, mode });
    const directory = (mode: number): FileEvidence => ({ kind: 'directory', hash: '', mode });
    const expected = {
      pkg: directory(0o755),
      'pkg/a': file(0o644),
      secret: file(0o600),
      locked: file(0o444),
    };
    const readback = {
      pkg: directory(0o666),
      'pkg/a': file(0o666),
      secret: file(0o666),
      locked: file(0o444),
    };
    expect(sameRestoredWorktreeFiles(readback, expected, false, 'win32')).toBe(true);
    expect(sameRestoredWorktreeFiles({ ...readback, locked: file(0o666) }, expected, false, 'win32')).toBe(false);
    expect(sameRestoredWorktreeFiles({ ...readback, 'pkg/a': file(0o666, 'b'.repeat(64)) }, expected, false, 'win32')).toBe(false);
    const { secret: _missing, ...fewer } = readback;
    expect(sameRestoredWorktreeFiles(fewer, expected, false, 'win32')).toBe(false);
    expect(
      sameRestoredWorktreeFiles({ ...readback, 'pkg/a': { kind: 'link', hash: 'pkg/a', mode: 0o666 } }, expected, false, 'win32'),
    ).toBe(false);
    expect(sameRestoredWorktreeFiles(readback, expected, false, 'linux')).toBe(false);
    expect(sameRestoredWorktreeFiles({ a: file(0o600) }, { a: file(0o644) }, false, 'darwin')).toBe(false);
    expect(sameWorktreeFiles(readback, expected)).toBe(false);
  });
});
