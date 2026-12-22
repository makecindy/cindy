import { BrowserWindow } from 'electron';
import { patchMessageAgentMeta } from './localDb/ipc/messages.js';
import { enqueueMessageUsageWrite } from './usage/messageUsageWrite.desktop.js';
import { messageCostDatabase } from './usage/turnUsageAdmission.js';
import { patchMessageAgentMetaWithResultRow } from './localDb/messageMutations.js';
import { bindUsageBroadcastPorts } from './usageBroadcastPorts.js';

bindUsageBroadcastPorts({
  getAllWindows: () => BrowserWindow.getAllWindows(),
  patchMessageAgentMeta: async (...args) => {
    const client = messageCostDatabase.getStore();
    return client ? Boolean(await patchMessageAgentMetaWithResultRow(client, ...args)) : patchMessageAgentMeta(...args);
  },
  enqueueDurableWrite: enqueueMessageUsageWrite,
});

export * from './modelMismatchBroadcasterCore.js';
