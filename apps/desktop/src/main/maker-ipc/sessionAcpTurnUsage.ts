// The desktop's sessionAcpTurnUsage: its core (sessionAcpTurnUsageCore.ts, shared with the Node Host),
// with the desktop functions it imported before bound to its ports (turnUsagePorts.ts), each resolved
// when called.
import { recordTurnUsageOnMessage } from '../turnCostBroadcaster.js';
import { recordSubscriptionCapacityTurn } from '../usage/subscriptionCapacityRuntime.js';
import { rebroadcastTodaySpend, recordModelTurnUsage } from '../usageBroadcaster.js';
import { bindTurnUsagePorts } from './turnUsagePorts.js';

bindTurnUsagePorts({
  recordModelTurnUsage: (...args) => recordModelTurnUsage(...args),
  rebroadcastTodaySpend: (...args) => rebroadcastTodaySpend(...args),
  recordTurnUsageOnMessage: (...args) => recordTurnUsageOnMessage(...args),
  recordSubscriptionCapacityTurn: (...args) => recordSubscriptionCapacityTurn(...args),
});

export * from './sessionAcpTurnUsageCore.js';
