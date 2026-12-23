import { broadcastSessionSpend } from '../sessionSpendBroadcaster.js';
import { rebroadcastTodaySpend } from '../usageBroadcaster.js';
import { getGatewayMediaBillingCurrency } from './modelPricing.js';
import { captureMediaUserTurn, refreshMediaUserTurnCost } from './mediaTurnCost.js';
import { enqueueDurableWrite } from '../messagePersistBroadcaster.desktop.js';
import { broadcastTurnCostPayload } from '../turnCostBroadcaster.js';
import { broadcastSchedulerChanged } from '../maker-ipc/schedule.js';
import {
  prepareGatewayMediaBillingWith,
  type GatewayMediaBillingInput,
  type GatewayMediaBillingPorts,
  type GatewayMediaBillingRecorder,
} from './gatewayMediaBillingCore.js';

export type { GatewayMediaBillingRecorder, GatewayVideoBillingTarget } from './gatewayMediaBillingCore.js';
export { captureByokMediaValueTurn, recordByokMediaValue } from './byokMediaValue.js';

const desktopPorts: GatewayMediaBillingPorts = {
  getGatewayMediaBillingCurrency: () => getGatewayMediaBillingCurrency(),
  enqueueDurableWrite: (label, fn) => enqueueDurableWrite(label, fn),
  rebroadcastTodaySpend: scope => rebroadcastTodaySpend(scope),
  sessionTurn: {
    captureMediaUserTurn: (db, sessionId) => captureMediaUserTurn(db, sessionId),
    refreshMediaUserTurnCost: (db, sessionId, clientId) => refreshMediaUserTurnCost(db, sessionId, clientId),
    broadcastTurnCostPayload: (payload, scope) => broadcastTurnCostPayload(payload, scope),
    broadcastSchedulerChanged: scheduleId => broadcastSchedulerChanged(scheduleId),
    broadcastSessionSpend: (payload, scope) => broadcastSessionSpend(payload, scope),
  },
};

export function prepareGatewayMediaBilling(input: GatewayMediaBillingInput): Promise<GatewayMediaBillingRecorder> {
  return prepareGatewayMediaBillingWith(desktopPorts, input);
}
