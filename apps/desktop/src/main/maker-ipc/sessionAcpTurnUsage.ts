// The desktop's sessionAcpTurnUsage: its core (sessionAcpTurnUsageCore.ts, shared with the Node Host), with the desktop
// functions it imported before bound to its ports (turnUsagePorts.ts), each resolved when called.
import { recordTurnUsageOnMessage } from '../turnCostBroadcaster.js';
import { rebroadcastTodaySpend, recordModelTurnUsage } from '../usageBroadcaster.js';
import { bindTurnUsagePorts } from './turnUsagePorts.js';

bindTurnUsagePorts({
  rebroadcastTodaySpend: (...args) => rebroadcastTodaySpend(...args),
  recordModelTurnUsage: (...args) => recordModelTurnUsage(...args),
  recordTurnUsageOnMessage: (...args) => recordTurnUsageOnMessage(...args),
});

export * from './sessionAcpTurnUsageCore.js';
