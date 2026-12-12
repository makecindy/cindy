import { BrowserWindow } from 'electron';
import { bindUsageBroadcastPorts } from './usageBroadcastPorts.js';

bindUsageBroadcastPorts({
  getAllWindows: () => BrowserWindow.getAllWindows(),
});

export * from './sessionSpendBroadcasterCore.js';
