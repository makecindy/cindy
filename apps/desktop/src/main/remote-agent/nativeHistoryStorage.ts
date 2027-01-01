import { readCodexThreadStorageReadOnly } from '../maker-host/codex-thread-storage';
import { dumpCodexThreadStateRows, importSharedCodexThread, removeSharedCodexThread } from '../maker-host/codex-local-sessions';
import { createNativeHistoryStorage, type NativeHistoryStorageDeps } from './nativeHistoryStorageCore';
import type { NativeHistoryStorage } from './nativeHistoryTransfer';

export type { NativeHistoryStorageDeps } from './nativeHistoryStorageCore';

export function nativeHistoryStorage(userDataDir: string, deps?: NativeHistoryStorageDeps): NativeHistoryStorage {
  return createNativeHistoryStorage(userDataDir, {
    readThreadStorage: threadId => readCodexThreadStorageReadOnly(threadId),
    dumpStateRows: (threadId, storage) => dumpCodexThreadStateRows(threadId, storage),
    importThread: params => importSharedCodexThread(params),
    removeThread: (threadId, written) => removeSharedCodexThread(threadId, written),
  }, deps);
}
