import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { versionDirectoryFor } from '../paths.js';
import type { VersionedDaemonStore } from '../upgrade/versionedStore.js';

const SOURCE_NODE = 'node.exe';
export const WINDOWS_DAEMON_NODE = 'daemon-node.exe';

export type WindowsRuntimeSyncStage = 'validate' | 'copy' | 'replace';
export type WindowsRuntimeSyncCode =
  | 'PATH_INVALID'
  | 'STALE_VERSION'
  | 'FILE_INVALID'
  | 'DIGEST_MISMATCH'
  | 'BUSY'
  | 'PERMISSION_DENIED'
  | 'NOT_FOUND'
  | 'IO_ERROR';
export type WindowsRuntimeSyncFailure = (
  stage: WindowsRuntimeSyncStage,
  code: WindowsRuntimeSyncCode,
) => void | Promise<void>;

export function classifyWindowsRuntimeSyncError(error: unknown): WindowsRuntimeSyncCode {
  if (error instanceof Error) {
    if (
      error.message === 'REMOTE_DAEMON_NODE_PATH_INVALID' ||
      error.message === 'REMOTE_DAEMON_SUPERVISOR_PATH_INVALID'
    ) return 'PATH_INVALID';
    if (
      error.message === 'REMOTE_DAEMON_NODE_STALE_VERSION' ||
      error.message === 'REMOTE_DAEMON_SUPERVISOR_STALE_VERSION'
    ) return 'STALE_VERSION';
    if (
      error.message === 'REMOTE_DAEMON_NODE_FILE_INVALID' ||
      error.message === 'REMOTE_DAEMON_SUPERVISOR_FILE_INVALID'
    ) return 'FILE_INVALID';
    if (
      error.message === 'REMOTE_DAEMON_NODE_DIGEST_MISMATCH' ||
      error.message === 'REMOTE_DAEMON_SUPERVISOR_DIGEST_MISMATCH'
    ) return 'DIGEST_MISMATCH';
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EBUSY' || code === 'EEXIST') return 'BUSY';
    if (code === 'EPERM' || code === 'EACCES') return 'PERMISSION_DENIED';
    if (code === 'ENOENT') return 'NOT_FOUND';
  }
  return 'IO_ERROR';
}

async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function inspect(file: string, invalidError: string) {
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error(invalidError);
  }
  return stat;
}

async function syncManagedFile(options: {
  source: string;
  target: string;
  stateDir: string;
  tempPrefix: string;
  invalidError: string;
  digestError: string;
  checkActive: () => Promise<void>;
  onStage?: (stage: WindowsRuntimeSyncStage) => void;
}): Promise<string> {
  const { source, target, stateDir, tempPrefix, invalidError, digestError, checkActive, onStage } = options;
  onStage?.('validate');
  const input = await inspect(source, invalidError);
  if (!input || !input.size) throw new Error(invalidError);
  const installed = await inspect(target, invalidError);
  const expected = await digest(source);
  if (installed && installed.size === input.size && await digest(target) === expected) {
    await checkActive();
    return target;
  }

  onStage?.('copy');
  const temporary = path.join(stateDir, tempPrefix + '.' + randomUUID() + '.tmp');
  await fs.copyFile(source, temporary, constants.COPYFILE_EXCL);
  try {
    const copy = await inspect(temporary, invalidError);
    if (!copy || copy.size !== input.size || await digest(temporary) !== expected) {
      throw new Error(digestError);
    }
    onStage?.('replace');
    for (let attempt = 0; ; attempt++) {
      await checkActive();
      try {
        await fs.rename(temporary, target);
        break;
      } catch (error) {
        if (attempt >= 5 || !['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          throw error;
        }
        await delay(100);
      }
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
  await checkActive();
  return target;
}

export async function prepareWindowsNodeRuntime(
  store: VersionedDaemonStore,
  version: string,
  options: { onFailure?: WindowsRuntimeSyncFailure } = {},
): Promise<string | null> {
  let stage: WindowsRuntimeSyncStage = 'validate';
  try {
    const { paths } = store;
    const release = versionDirectoryFor(paths, version);
    const source = path.join(release, 'native', SOURCE_NODE);
    const runtime = path.join(paths.stateDir, WINDOWS_DAEMON_NODE);
    const root = await fs.realpath(paths.root);
    const expectedRelease = path.join(root, 'versions', version);
    const checkActive = async () => {
      if (await store.readActiveVersion() !== version) throw new Error('REMOTE_DAEMON_NODE_STALE_VERSION');
    };
    if (path.relative(path.join(root, 'state'), await fs.realpath(paths.stateDir))) {
      throw new Error('REMOTE_DAEMON_NODE_PATH_INVALID');
    }
    await checkActive();
    const input = await inspect(source, 'REMOTE_DAEMON_NODE_FILE_INVALID');
    if (!input) return null;
    if (!input.size) throw new Error('REMOTE_DAEMON_NODE_FILE_INVALID');
    if (path.relative(path.join(expectedRelease, 'native'), await fs.realpath(path.dirname(source)))) {
      throw new Error('REMOTE_DAEMON_NODE_PATH_INVALID');
    }
    return await syncManagedFile({
      source,
      target: runtime,
      stateDir: paths.stateDir,
      tempPrefix: WINDOWS_DAEMON_NODE,
      invalidError: 'REMOTE_DAEMON_NODE_FILE_INVALID',
      digestError: 'REMOTE_DAEMON_NODE_DIGEST_MISMATCH',
      checkActive,
      onStage: (next) => {
        stage = next;
      },
    });
  } catch (error) {
    await options.onFailure?.(stage, classifyWindowsRuntimeSyncError(error));
    throw error;
  }
}

export async function syncWindowsDaemonSupervisor(
  store: VersionedDaemonStore,
  version: string,
  entry: string,
  options: { onFailure?: WindowsRuntimeSyncFailure } = {},
): Promise<string> {
  let stage: WindowsRuntimeSyncStage = 'validate';
  try {
    const { paths } = store;
    const release = versionDirectoryFor(paths, version);
    const source = path.join(release, 'daemon.mjs');
    const target = paths.supervisorFile;
    const root = await fs.realpath(paths.root);
    const expectedRelease = path.join(root, 'versions', version);
    const actualEntry = await fs.realpath(entry).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    const checkActive = async () => {
      if (await store.readActiveVersion() !== version) throw new Error('REMOTE_DAEMON_SUPERVISOR_STALE_VERSION');
    };
    if (
      !actualEntry || path.relative(path.join(expectedRelease, 'daemon.mjs'), actualEntry) ||
      path.relative(path.join(root, 'state'), await fs.realpath(paths.stateDir))
    ) {
      throw new Error('REMOTE_DAEMON_SUPERVISOR_PATH_INVALID');
    }
    await checkActive();
    if (path.relative(expectedRelease, await fs.realpath(path.dirname(source)))) {
      throw new Error('REMOTE_DAEMON_SUPERVISOR_PATH_INVALID');
    }
    return await syncManagedFile({
      source,
      target,
      stateDir: paths.stateDir,
      tempPrefix: path.basename(target),
      invalidError: 'REMOTE_DAEMON_SUPERVISOR_FILE_INVALID',
      digestError: 'REMOTE_DAEMON_SUPERVISOR_DIGEST_MISMATCH',
      checkActive,
      onStage: (next) => {
        stage = next;
      },
    });
  } catch (error) {
    await options.onFailure?.(stage, classifyWindowsRuntimeSyncError(error));
    throw error;
  }
}
