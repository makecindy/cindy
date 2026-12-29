import fs from 'node:fs';
import path from 'node:path';
import { dataOwnerStorageKey } from '../dataOwnerPath.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { pinDirectory } from '../utils/pinnedDirectory.js';
import { assertSameMediaDirectory } from './mediaDirectory.js';
import { chatAttachmentCacheRoot, chatAttachmentOwnerCacheRoot } from './profileCachePaths.js';

export interface ClearOwnerChatAttachmentsResult {
  readonly cleared: true;
  readonly hadTarget: boolean;
  readonly removedFiles: number;
  readonly removedDirs: number;
}

interface WindowsPinError extends NodeJS.ErrnoException {
  pinStage?: unknown;
  ntStatus?: unknown;
}

const WINDOWS_OBJECT_NAME_NOT_FOUND = '0xc0000034';

function sameEntry(expected: fs.BigIntStats, actual: fs.BigIntStats): boolean {
  if (!expected.ino || expected.dev !== actual.dev || expected.ino !== actual.ino) return false;
  if (expected.birthtimeNs !== actual.birthtimeNs) return false;
  if (actual.isSymbolicLink()) return false;
  return expected.isDirectory() ? actual.isDirectory() : !actual.isDirectory();
}

function lstatSyncSafe(target: string): fs.BigIntStats | null {
  try {
    return fs.lstatSync(target, { bigint: true });
  } catch {
    return null;
  }
}

function statSyncSafe(target: string): fs.BigIntStats | null {
  try {
    return fs.statSync(target, { bigint: true });
  } catch {
    return null;
  }
}

function isWindowsMissingChildPinError(error: unknown): boolean {
  if (process.platform !== 'win32') return false;
  const err = error as WindowsPinError | null;
  if (err?.code !== 'PRECONDITION_FAILED') return false;
  if (err.pinStage !== 'open_child') return false;
  return typeof err.ntStatus === 'string' && err.ntStatus.toLowerCase() === WINDOWS_OBJECT_NAME_NOT_FOUND;
}

function isTrulyMissingCacheRoot(error: unknown, profileDir: string, cacheRoot: string): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code !== 'ENOENT' && !isWindowsMissingChildPinError(error)) return false;
  let rootPin: ReturnType<typeof pinDirectory>;
  try {
    rootPin = pinDirectory(profileDir, profileDir, { allowChildChanges: true });
  } catch {
    return false;
  }
  try {
    const cacheSegment = path.basename(cacheRoot);
    if (cacheSegment !== 'chat-attachment-cache') return false;
    if (fs.lstatSync(path.join(rootPin.path, cacheSegment), { bigint: true, throwIfNoEntry: false }) !== undefined) {
      return false;
    }
    if (fs.lstatSync(cacheRoot, { bigint: true, throwIfNoEntry: false }) !== undefined) {
      return false;
    }
    const liveHandle = statSyncSafe(rootPin.path);
    return !!liveHandle && sameEntry(rootPin.stat, liveHandle);
  } finally {
    rootPin.close();
  }
}

function pinContainedDir(profileDir: string, logicalDir: string) {
  try {
    return pinDirectory(profileDir, logicalDir, { allowChildChanges: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === 'PRECONDITION_FAILED') {
      throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory changed during cleanup');
    }
    throw error;
  }
}

export async function clearPinnedOwnerChatAttachments(
  profileDir: string,
  ownerId: string,
  check: () => void,
): Promise<ClearOwnerChatAttachmentsResult> {
  if (typeof ownerId !== 'string' || ownerId.trim() === '') {
    throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory requires a stable data owner');
  }
  check();
  const cacheRoot = chatAttachmentCacheRoot(profileDir);
  const ownerDir = chatAttachmentOwnerCacheRoot(profileDir, ownerId);
  const ownerSegment = path.basename(ownerDir);
  if (
    path.relative(profileDir, cacheRoot) !== 'chat-attachment-cache'
    || path.dirname(ownerDir) !== cacheRoot
    || ownerSegment !== dataOwnerStorageKey(ownerId)
    || !ownerSegment
    || ownerSegment === '.'
    || ownerSegment === '..'
    || ownerSegment.includes('/')
    || ownerSegment.includes('\\')
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory is invalid');
  }

  let parentPin: ReturnType<typeof pinDirectory>;
  try {
    parentPin = pinDirectory(profileDir, cacheRoot, { allowChildChanges: true });
  } catch (error) {
    if (isTrulyMissingCacheRoot(error, profileDir, cacheRoot)) {
      check();
      return { cleared: true, hadTarget: false, removedFiles: 0, removedDirs: 0 };
    }
    if ((error as NodeJS.ErrnoException | null)?.code === 'PRECONDITION_FAILED') {
      throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory is invalid');
    }
    throw error;
  }

  let removedFiles = 0;
  let removedDirs = 0;

  try {
    check();
    const targetEntry = path.join(parentPin.path, ownerSegment);
    const rootStat = await fs.promises.lstat(targetEntry, { bigint: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') return null;
      throw error;
    });
    if (!rootStat) {
      assertSameMediaDirectory(parentPin.stat, statSyncSafe(parentPin.path));
      assertSameMediaDirectory(parentPin.stat, lstatSyncSafe(cacheRoot));
      check();
      return { cleared: true, hadTarget: false, removedFiles: 0, removedDirs: 0 };
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory() || !rootStat.ino) {
      throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory is invalid');
    }

    const removeTree = async (logicalPath: string, entryPath: string, expected: fs.BigIntStats): Promise<void> => {
      check();
      if (!expected.ino || expected.isSymbolicLink()) {
        throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory contains an unexpected entry');
      }
      if (expected.isDirectory()) {
        const dirPin = pinContainedDir(profileDir, logicalPath);
        try {
          if (!sameEntry(expected, dirPin.stat)) {
            throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory changed during cleanup');
          }
          const names = await fs.promises.readdir(dirPin.path);
          for (const name of names) {
            check();
            const childEntry = path.join(dirPin.path, name);
            let childStat: fs.BigIntStats;
            try {
              childStat = await fs.promises.lstat(childEntry, { bigint: true });
            } catch (error) {
              if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
                throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory changed during cleanup');
              }
              throw error;
            }
            await removeTree(path.join(logicalPath, name), childEntry, childStat);
          }
          check();
          const afterHandle = statSyncSafe(dirPin.path);
          const afterChecked = lstatSyncSafe(logicalPath);
          if (!afterHandle || !afterChecked || !sameEntry(expected, afterHandle) || !sameEntry(expected, afterChecked)) {
            throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory changed during cleanup');
          }
        } finally {
          dirPin.close();
        }
      }
      check();
      let liveEntryStat: fs.BigIntStats;
      try {
        liveEntryStat = fs.lstatSync(entryPath, { bigint: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory changed during cleanup');
        }
        throw error;
      }
      const liveLogicalStat = lstatSyncSafe(logicalPath);
      if (!liveLogicalStat || !sameEntry(expected, liveEntryStat) || !sameEntry(expected, liveLogicalStat)) {
        throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory changed during cleanup');
      }
      check();
      try {
        if (expected.isDirectory()) {
          fs.rmdirSync(entryPath);
          removedDirs += 1;
        } else {
          fs.unlinkSync(entryPath);
          removedFiles += 1;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code === 'ENOENT') {
          throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory changed during cleanup');
        }
        throw error;
      }
    };

    await removeTree(ownerDir, targetEntry, rootStat);
    assertSameMediaDirectory(parentPin.stat, statSyncSafe(parentPin.path));
    assertSameMediaDirectory(parentPin.stat, lstatSyncSafe(cacheRoot));
    check();
    return { cleared: true, hadTarget: true, removedFiles, removedDirs };
  } catch (error) {
    if (error instanceof Error && error.name === 'MediaDirectoryChangedError') {
      throwIpcError('PRECONDITION_FAILED', 'Chat attachment directory changed during cleanup');
    }
    throw error;
  } finally {
    parentPin.close();
  }
}
