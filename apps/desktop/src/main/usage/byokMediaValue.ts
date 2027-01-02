import { getByokPricing } from '../model-access/byokPricing.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { enqueueDurableWrite } from '../messagePersistBroadcaster.desktop.js';
import { broadcastTurnCostPayload } from '../turnCostBroadcaster.js';
import { modelPricingKey } from '../../shared/modelPriceQuote.js';
import { captureMediaUserTurn, refreshMediaUserTurnCost } from './mediaTurnCost.js';
import {
  captureByokMediaValueTurnWith,
  recordByokMediaValueWith,
  type ByokMediaValueInput,
  type ByokMediaValuePorts,
} from './byokMediaValueCore.js';

const desktopPorts: ByokMediaValuePorts = {
  enqueueDurableWrite: (label, fn) => enqueueDurableWrite(label, fn),
  captureMediaUserTurn: (db, sessionId) => captureMediaUserTurn(db, sessionId),
  broadcastTurnCostPayload: (payload, scope) => broadcastTurnCostPayload(payload, scope),
  priceQuote: (providerId, modelId) => getByokPricing()[providerId]?.[modelPricingKey(modelId)],
  providerName: providerId => getActiveCatalog().providers.find(provider => provider.id === providerId)?.name,
  refreshUserTurnCost: (db, sessionId, clientId, preSend) =>
    refreshMediaUserTurnCost(db, sessionId, clientId, preSend),
};

export function captureByokMediaValueTurn(db: DbClient, sessionId: string): Promise<{ clientId: string } | null> {
  return captureByokMediaValueTurnWith(desktopPorts, db, sessionId);
}

export function recordByokMediaValue(input: ByokMediaValueInput): Promise<void> {
  return recordByokMediaValueWith(desktopPorts, input);
}
