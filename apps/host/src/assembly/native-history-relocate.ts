import path from 'node:path';
import { createCodexLocalSessions } from '../../../desktop/src/main/maker-host/codexLocalSessionsCore.js';
import { createNativeHistoryStorage, type NativeHistoryCodexPorts } from '../../../desktop/src/main/remote-agent/nativeHistoryStorageCore.js';
import { createNativeHistoryTransfer } from '../../../desktop/src/main/remote-agent/nativeHistoryTransfer.js';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import {
  createHostNativeHistoryRelocation,
  type HostNativeHistoryLink,
  type HostNativeHistoryRelocation,
} from '../agent/wave4/nativeHistoryRelocateCore.js';

export interface HostNativeHistoryRelocateSources {
  readonly profileDir: string;
  readonly admission: HostTaskWriteAdmissionDeps;
  link(): HostNativeHistoryLink | null;
  readonly codexHistory: { readCodexThreadStorageReadOnly: NativeHistoryCodexPorts['readThreadStorage'] };
}

export function createHostNativeHistoryRelocator(sources: HostNativeHistoryRelocateSources): HostNativeHistoryRelocation {
  const codex = createCodexLocalSessions({
    getUserDataDir: () => sources.profileDir,
    assertCurrent: () => sources.admission.assertWritable(),
  });
  const storage = createNativeHistoryStorage(sources.profileDir, {
    readThreadStorage: threadId => sources.codexHistory.readCodexThreadStorageReadOnly(threadId),
    dumpStateRows: (threadId, located) => codex.dumpCodexThreadStateRows(threadId, located),
    importThread: params => codex.importSharedCodexThread(params),
    removeThread: (threadId, written) => codex.removeSharedCodexThread(threadId, written),
  });
  return createHostNativeHistoryRelocation({
    admission: sources.admission,
    transfer: createNativeHistoryTransfer(path.join(sources.profileDir, 'native-history-transfers'), storage),
    link: () => sources.link(),
  });
}
