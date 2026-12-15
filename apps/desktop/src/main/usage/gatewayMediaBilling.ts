import { getDbClient, getCurrentDbClientUserId } from '../localDb/client/current.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { retainDbClient } from '../localDb/client/pendingOperations.js';
import { localDayKey } from '../localDb/dailySpend.js';
import { createLogger } from '../logger.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../device-link/broadcast-tap.js';
import { broadcastSessionSpend } from '../sessionSpendBroadcaster.js';
import { rebroadcastTodaySpend } from '../usageBroadcaster.js';
import { getGatewayMediaBillingCurrency } from './modelPricing.js';
import { parseGatewayMediaBillingHeader } from './gatewayMediaBillingHeader.js';
import { readGatewayVideoBilling, type GatewayVideoBillingProjection } from './gatewayVideoSettlementHeader.js';
import { captureMediaUserTurn, refreshMediaUserTurnCost } from './mediaTurnCost.js';
import { enqueueDurableWrite } from '../messagePersistBroadcaster.desktop.js';
import { broadcastTurnCostPayload } from '../turnCostBroadcaster.js';
import { broadcastSchedulerChanged } from '../maker-ipc/schedule.js';
import {
  sessionSpendAmounts,
  type RegionalMoney,
} from '../../shared/regionalMoney.js';

const log = createLogger('gatewayMediaBilling');

export type GatewayMediaBillingRecorder = ((response: Response) => Promise<void>) & {
  finish(): void;
};

export interface GatewayVideoBillingTarget {
  db: DbClient | null;
  dbOwnerId: string | null;
  model: string;
  providerName?: string;
  sessionId?: string;
  userClientId?: string;
  scheduleId?: string;
  createdAt: number;
}

export async function prepareGatewayMediaBilling(input: {
  model: string;
  sessionId?: string;
  db?: DbClient;
  estimatedBilling?: () => { amount: number; currency: 'USD' | 'CNY' } | null;
  onVideoFinal?: (projection: Extract<GatewayVideoBillingProjection, { mode: 'final' }>, target: GatewayVideoBillingTarget) => Promise<void>;
}): Promise<GatewayMediaBillingRecorder> {
  const ownerScope = captureDataOwnerBroadcastScope();
  const dbOwnerId = getCurrentDbClientUserId();
  const providerName = getActiveCatalog().providers.find(provider => provider.id === 'xd')?.name;
  const db = input.db ?? (dbOwnerId ? getDbClient() : null);
  const currency = await getGatewayMediaBillingCurrency().catch(() => null);
  const userTurn =
    db && input.sessionId
      ? await enqueueDurableWrite('media-billing-target', () =>
          captureMediaUserTurn(db, input.sessionId!),
        )
      : null;
  if (!isDataOwnerBroadcastScopeCurrent(ownerScope) || getCurrentDbClientUserId() !== dbOwnerId) {
    throw new Error('Media billing account changed before dispatch');
  }
  const finish = db ? retainDbClient(db) : () => undefined;
  const videoTarget: GatewayVideoBillingTarget = {
    db, dbOwnerId, model: input.model, providerName, sessionId: input.sessionId,
    userClientId: userTurn?.clientId, scheduleId: userTurn?.scheduleId, createdAt: Date.now(),
  };
  const record = async (response: Response): Promise<void> => {
    if (input.onVideoFinal) {
      const projection = readGatewayVideoBilling(response, 'creation');
      if (projection.mode === 'final') {
        await input.onVideoFinal(projection, videoTarget);
        return;
      }
    }
    if (!response.ok) return;
    const value = response.headers.get('X-Nova-AIGateway-Billing');
    const estimated = input.estimatedBilling?.();
    const actual = parseGatewayMediaBillingHeader(value);
    const billing = actual ?? (estimated ? { cost: estimated.amount } : null);
    const isEstimate = !actual && estimated !== null && estimated !== undefined;
    const billingCurrency = actual ? currency : estimated?.currency ?? currency;
    if (!billing) {
      if (value) log.warn('Ignoring invalid Gateway media billing header');
      return;
    }
    if (billing.cost === 0) return;
    if (!db || !billingCurrency) {
      log.warn('Media billing unavailable: account database or settlement currency missing');
      return;
    }
    try {
      const now = Date.now();
      const { session, turnCost } = await enqueueDurableWrite('media-billing', async () => {
        const session = await db.tx('usage.recordMediaSpend', {
          day: localDayKey(now),
          model: billing.model ?? input.model,
          ...(providerName ? { providerName } : {}),
          amount: billing.cost,
          currency: billingCurrency,
          ...(isEstimate ? { approximate: true } : {}),
          sessionId: input.sessionId,
          userClientId: userTurn?.clientId,
          now,
        });
        const turnCost =
          input.sessionId && userTurn
            ? await refreshMediaUserTurnCost(db, input.sessionId, userTurn.clientId).catch(
                (error) => {
                  log.warn('Failed to refresh media user-turn cost', String(error));
                  return null;
                },
              )
            : null;
        return { session, turnCost };
      });
      if (!isDataOwnerBroadcastScopeCurrent(ownerScope) || getCurrentDbClientUserId() !== dbOwnerId)
        return;
      if (turnCost) broadcastTurnCostPayload(turnCost, ownerScope);
      if (userTurn?.scheduleId) broadcastSchedulerChanged(userTurn.scheduleId);
      if (input.sessionId && session) {
        const current: RegionalMoney = {
          amount: session.amount,
          currency: session.currency,
          approximate: Boolean(session.approximate),
          kind: 'actual-cost',
        };
        broadcastSessionSpend({sessionId: input.sessionId, ...sessionSpendAmounts(session.legacyUsd, current, Boolean(session.usdApproximate))}, ownerScope);
      }
      await rebroadcastTodaySpend(ownerScope);
    } catch (error) {
      log.warn(
        'Failed to record Gateway media billing',
        error instanceof Error ? error.message : String(error),
      );
    }
  };
  let recording: Promise<void> | undefined;
  return Object.assign(
    (response: Response) => recording ??= record(response).finally(finish),
    { finish },
  );
}
