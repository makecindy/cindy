import { ORG_BYOK_PREFIX } from '@cindy/model-providers/model-identity';
import { groupUsageCostRows, type UsageCostRow } from '@cindy/maker-shared/usage-cost-details';
import type { TFunction } from 'i18next';
import { SUBSCRIPTION_DIRECT_MODEL_PREFIXES } from '../../shared/subscriptionModels';
import type { TurnUsageDetails } from '../../shared/turnUsageDetails';
import { usageModelSelection } from '../../shared/usageModelLabel';
import { formatItemizedUsageModelLabel, formatTurnCostMoney } from './usageFormat';

function costModelKey(raw: string): string {
  const model = raw.trim();
  return JSON.stringify([
    usageModelSelection(model).usageId || model,
    model.match(ORG_BYOK_PREFIX)?.[0] ?? SUBSCRIPTION_DIRECT_MODEL_PREFIXES.find(prefix => model.startsWith(prefix)),
    model.match(/#billing=(?:api|subscription)$/)?.[0],
  ]);
}

export function groupConversationCosts(rows: readonly UsageCostRow[]) {
  return rows.length > 1 ? groupUsageCostRows(rows, costModelKey) : rows;
}

export function turnUsageModels(details: TurnUsageDetails, t: TFunction) {
  const costs = details.perModelCost && groupConversationCosts(
    details.perModelCost.map(row => ({ ...row, category: 'conversation' })),
  );
  const models = details.models ?? costs?.map(row => row.model) ?? [];
  const count = models.length > 1
    ? new Set(models.map(model => usageModelSelection(model).usageId || model)).size
    : models.length;
  return {
    model: details.model ?? (count > 1 ? t('usageDetails.multipleModels', { count }) : models[0] ?? null),
    perModelCost: costs?.map(row => ({
      model: formatItemizedUsageModelLabel(row.model),
      costText: formatTurnCostMoney(row.money),
    })),
  };
}
