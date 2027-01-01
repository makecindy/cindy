import {
  prepareGatewayMediaBillingWith,
  type GatewayMediaBillingInput,
  type GatewayMediaBillingRecorder,
} from '../../../desktop/src/main/usage/gatewayMediaBillingCore.js';
import { captureMediaUserTurn, refreshMediaUserTurnCost } from '../../../desktop/src/main/usage/mediaTurnCost.js';
import { broadcastSessionSpend } from '../../../desktop/src/main/sessionSpendBroadcasterCore.js';
import { broadcastTurnCostPayload } from '../../../desktop/src/main/turnCostBroadcasterCore.js';
import { rebroadcastTodaySpend } from '../../../desktop/src/main/usageBroadcasterCore.js';
import type { MoneyCurrency } from '../../../desktop/src/shared/regionalMoney.js';
import { notifyHostScheduleChanged } from './schedule-changed.js';

export interface HostGatewayMediaBillingPorts {
  billingCurrency(): Promise<MoneyCurrency | null>;
  assertProfileWritable(): void;
}

export function hostGatewayMediaBilling(
  ports: HostGatewayMediaBillingPorts,
): (input: GatewayMediaBillingInput) => Promise<GatewayMediaBillingRecorder> {
  return input => {
    const preSend = input.preSend;
    return prepareGatewayMediaBillingWith({
      getGatewayMediaBillingCurrency: () => ports.billingCurrency(),
      enqueueDurableWrite: async (_label, write) => {
        ports.assertProfileWritable();
        return write();
      },
      rebroadcastTodaySpend: scope => rebroadcastTodaySpend(scope),
      sessionTurn: {
        captureMediaUserTurn: (db, sessionId) => captureMediaUserTurn(db, sessionId),
        refreshMediaUserTurnCost: (db, sessionId, clientId, guard) => refreshMediaUserTurnCost(db, sessionId, clientId, guard),
        broadcastTurnCostPayload: (payload, scope) => broadcastTurnCostPayload(payload, scope),
        broadcastSchedulerChanged: scheduleId => notifyHostScheduleChanged(scheduleId),
        broadcastSessionSpend: (payload, scope) => broadcastSessionSpend(payload, scope),
      },
    }, {
      ...input,
      preSend: () => {
        preSend?.();
        ports.assertProfileWritable();
      },
    });
  };
}
