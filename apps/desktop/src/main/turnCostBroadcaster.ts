import { enqueueMessageUsageWrite } from './usage/messageUsageWrite.desktop.js';
import { patchMessageAgentMetaWithResultRow } from './localDb/messageMutations.js';
import { messageCostDatabase } from './usage/turnUsageAdmission.js';
import { BrowserWindow } from 'electron';
import { patchMessageAgentMetaWithResult, readPriorUserRoundCost } from './localDb/ipc/messages.js';
import { bindUsageBroadcastPorts } from './usageBroadcastPorts.js';

bindUsageBroadcastPorts({
  getAllWindows: () => BrowserWindow.getAllWindows(),
  patchMessageAgentMetaWithResult: (...args) => {
    const client = messageCostDatabase.getStore();
    return client ? patchMessageAgentMetaWithResultRow(client, ...args) : patchMessageAgentMetaWithResult(...args);
  },
  readPriorUserRoundCost: (...args) => readPriorUserRoundCost(...args, messageCostDatabase.getStore()),
  enqueueDurableWrite: enqueueMessageUsageWrite,
});

export * from './turnCostBroadcasterCore.js';
