import type { RegionalMoney } from './regionalMoney.js';
import type { TurnUsageDetails } from './turnUsageDetails.js';

export interface MessageTurnCostPayload {
  sessionId: string;
  clientId: string;
  turnMoney?: RegionalMoney;
  turnCostUsd?: number;
  turnCostIsEstimate?: boolean;
  userTurnMoney?: RegionalMoney;
  userTurnCostUsd?: number;
  userTurnCostIsEstimate?: boolean;
  turnUsageDetails?: TurnUsageDetails;
  mediaValueEstimates?: RegionalMoney[];
}
