import path from 'node:path';
import { getActiveAppSession } from '../../appSessionState';
import { createNativeHistoryTransfer } from '../nativeHistoryTransfer';
import { nativeHistoryStorage } from '../nativeHistoryStorage';
import { remoteAgentInvoker } from './runClient';
import type { remoteBackgroundInvoke } from '../../device-link/index';
import { readNativeHistoryBackupEndpoint } from './nativeHistoryBackup';
import { createNativeHistoryRelocatorCore } from './relocateNativeHistoryCore';

export function createNativeHistoryRelocator(userDataDir: string, invoke: typeof remoteBackgroundInvoke) {
  return createNativeHistoryRelocatorCore({
    local: createNativeHistoryTransfer(path.join(userDataDir, 'native-history-transfers'), nativeHistoryStorage(userDataDir)),
    captureOwner: () => {
      const owner = getActiveAppSession();
      return {
        key: String(owner.generation),
        assertCurrent: () => {
          if (getActiveAppSession().generation !== owner.generation) throw new Error('REMOTE_AGENT_ACCOUNT_CHANGED');
        },
      };
    },
    remote: (device, preSend) => remoteAgentInvoker(device, (id, channel, args) => invoke(id, channel, args, { preSend })),
    readBackup: readNativeHistoryBackupEndpoint,
  });
}
