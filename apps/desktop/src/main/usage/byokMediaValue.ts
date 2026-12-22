import { getByokPricing } from '../model-access/byokPricing.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { enqueueDurableWrite } from '../messagePersistBroadcaster.desktop.js';
import { broadcastTurnCostPayload } from '../turnCostBroadcaster.js';
import { modelPricingKey } from '../../shared/modelPriceQuote.js';
import { captureMediaUserTurn } from './mediaTurnCost.js';
import {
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
};

export function recordByokMediaValue(input: ByokMediaValueInput): Promise<void> {
  return recordByokMediaValueWith(desktopPorts, input);
}
