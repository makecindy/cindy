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
import { gatewayMediaBillingHeaderValue, parseGatewayMediaBillingHeader } from './gatewayMediaBillingHeader.js';
import { readGatewayVideoBilling, type GatewayVideoBillingProjection } from './gatewayVideoSettlementHeader.js';
import type { MessageTurnCostPayload } from '../../shared/turnCostPayload.js';
import type { SessionSpendPayload } from '../sessionSpendBroadcasterCore.js';
import {
  sessionSpendAmounts,
  type MoneyCurrency,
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

type OwnerBroadcastScope = ReturnType<typeof captureDataOwnerBroadcastScope>;
type MediaUserTurn = { clientId: string; scheduleId?: string };

export interface GatewayMediaBillingPorts {
  getGatewayMediaBillingCurrency(): Promise<MoneyCurrency | null>;
  enqueueDurableWrite<T>(label: string, fn: () => Promise<T> | T): Promise<T>;
  rebroadcastTodaySpend(scope: OwnerBroadcastScope): Promise<void> | void;
  sessionTurn: {
    captureMediaUserTurn(db: DbClient, sessionId: string): Promise<MediaUserTurn | null>;
    refreshMediaUserTurnCost(db: DbClient, sessionId: string, clientId: string, preSend?: () => void): Promise<MessageTurnCostPayload | null>;
    broadcastTurnCostPayload(payload: MessageTurnCostPayload, scope: OwnerBroadcastScope): void;
    broadcastSchedulerChanged(scheduleId: string): void;
    broadcastSessionSpend(payload: SessionSpendPayload, scope: OwnerBroadcastScope): void;
  } | null;
}

export type GatewayMediaBillingInput = {
  model: string;
  sessionId?: string;
  db?: DbClient;
  trackUnconfirmedImageBilling?: boolean;
  preSend?: () => void;
  estimatedBilling?: () => { amount: number; currency: 'USD' | 'CNY' } | null;
  onVideoFinal?: (projection: Extract<GatewayVideoBillingProjection, { mode: 'final' }>, target: GatewayVideoBillingTarget) => Promise<void>;
};

export async function prepareGatewayMediaBillingWith(
  ports: GatewayMediaBillingPorts,
  input: GatewayMediaBillingInput,
): Promise<GatewayMediaBillingRecorder> {
  const { enqueueDurableWrite } = ports;
  const sessionTurn = input.sessionId ? ports.sessionTurn : null;
  if (input.sessionId && !sessionTurn) throw new Error('Media billing for tasks is unavailable here');
  const ownerScope = captureDataOwnerBroadcastScope();
  const dbOwnerId = getCurrentDbClientUserId();
  const providerName = getActiveCatalog().providers.find(provider => provider.id === 'xd')?.name;
  const db = input.db ?? (dbOwnerId ? getDbClient() : null);
  const currency = await ports.getGatewayMediaBillingCurrency().catch(() => null);
  const userTurn =
    db && input.sessionId && sessionTurn
      ? await enqueueDurableWrite('media-billing-target', () =>
          sessionTurn.captureMediaUserTurn(db, input.sessionId!),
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
    const value = gatewayMediaBillingHeaderValue(response.headers);
    const previous = response.headers.get('X-Nova-AIGateway-Billing');
    if (previous !== null && previous !== value) log.warn('Conflicting Gateway image billing headers');
    const estimated = input.estimatedBilling?.();
    const actual = parseGatewayMediaBillingHeader(value);
    const billing = actual ?? (estimated ? { cost: estimated.amount } : null);
    const isEstimate = !actual && estimated !== null && estimated !== undefined;
    const billingCurrency = actual ? currency : estimated?.currency ?? currency;
    if (!billing) {
      if (value) log.warn('Ignoring invalid Gateway media billing header');
      const { sessionId, preSend } = input;
      if (!input.trackUnconfirmedImageBilling || !db || !sessionId || !userTurn || !sessionTurn) return;
      try {
        const turnCost = await enqueueDurableWrite('media-billing-pending', async () => {
          await db.exec(`UPDATE messages SET agent_meta = json_patch(
            CASE WHEN json_valid(agent_meta) THEN agent_meta ELSE '{}' END, '{"imageBillingPending":true}')
            WHERE session_id = ? AND client_id = ? AND role = 'user' AND rewind_at IS NULL`,
          [sessionId, userTurn.clientId], preSend);
          return sessionTurn.refreshMediaUserTurnCost(db, sessionId, userTurn.clientId, preSend);
        });
        if (turnCost && isDataOwnerBroadcastScopeCurrent(ownerScope) && getCurrentDbClientUserId() === dbOwnerId) {
          sessionTurn.broadcastTurnCostPayload(turnCost, ownerScope);
        }
      } catch {
        log.warn('Failed to record unconfirmed image billing');
      }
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
        const spend = {
          day: localDayKey(now),
          model: billing.model ?? input.model,
          ...(providerName ? { providerName } : {}),
          amount: billing.cost,
          currency: billingCurrency,
          ...(isEstimate ? { approximate: true } : {}),
          sessionId: input.sessionId,
          userClientId: userTurn?.clientId,
          now,
        };
        const session = input.preSend
          ? await db.tx('usage.recordMediaSpend', spend, undefined, input.preSend)
          : await db.tx('usage.recordMediaSpend', spend);
        const turnCost =
          input.sessionId && userTurn && sessionTurn
            ? await sessionTurn.refreshMediaUserTurnCost(db, input.sessionId, userTurn.clientId, input.preSend).catch(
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
      if (turnCost) sessionTurn?.broadcastTurnCostPayload(turnCost, ownerScope);
      if (userTurn?.scheduleId) sessionTurn?.broadcastSchedulerChanged(userTurn.scheduleId);
      if (input.sessionId && session && sessionTurn) {
        const current: RegionalMoney = {
          amount: session.amount,
          currency: session.currency,
          approximate: Boolean(session.approximate),
          kind: 'actual-cost',
        };
        sessionTurn.broadcastSessionSpend({sessionId: input.sessionId, ...sessionSpendAmounts(session.legacyUsd, current, Boolean(session.usdApproximate))}, ownerScope);
      }
      await ports.rebroadcastTodaySpend(ownerScope);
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
