import { createLogger } from '../logger.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import type { MediaValueTarget } from '../cindy-media/mediaInvocationStore.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../device-link/broadcast-tap.js';
import type { MessageTurnCostPayload } from '../../shared/turnCostPayload.js';
import {
  sumMoneyByCurrency,
  type ModelPriceQuote,
  type RegionalMoney,
} from '../../shared/regionalMoney.js';
import {
  MEDIA_VALUE_DETAILS_KEY,
  MEDIA_VALUE_ESTIMATES_KEY,
  mediaValueEstimates,
} from '../../shared/mediaValueEstimates.js';

const log = createLogger('byokMediaValue');

type OwnerBroadcastScope = ReturnType<typeof captureDataOwnerBroadcastScope>;

export function mediaUsageTokens(response: unknown, path: readonly string[] | undefined): number | null {
  if (!path?.length) return null;
  let current: unknown = response;
  for (const segment of path) {
    if (!current || typeof current !== 'object' || Array.isArray(current) || !Object.hasOwn(current, segment)) return null;
    current = (current as Record<string, unknown>)[segment];
  }
  const value = typeof current === 'string' && /^\d{1,16}$/.test(current) ? Number(current) : current;
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

export function byokMediaValue(tokens: number, quote: ModelPriceQuote | undefined): RegionalMoney | null {
  if (!quote || !Number.isSafeInteger(tokens) || tokens <= 0) return null;
  if (!Number.isFinite(quote.inputPerMtok) || quote.inputPerMtok <= 0) return null;
  const discount = typeof quote.costDiscount === 'number' && Number.isFinite(quote.costDiscount) &&
    quote.costDiscount > 0 && quote.costDiscount <= 1 ? quote.costDiscount : 0;
  const amount = (tokens * quote.inputPerMtok / 1_000_000) * (1 - discount);
  if (!(amount > 0)) return null;
  return { amount, currency: quote.currency, approximate: true, kind: 'value-estimate', estimateReasons: ['reference-price'] };
}

export interface ByokMediaValuePorts {
  enqueueDurableWrite<T>(label: string, fn: () => Promise<T> | T): Promise<T>;
  captureMediaUserTurn(db: DbClient, sessionId: string): Promise<{ clientId: string } | null>;
  broadcastTurnCostPayload(payload: MessageTurnCostPayload, scope: OwnerBroadcastScope): void;
  priceQuote(providerId: string, modelId: string): ModelPriceQuote | undefined;
  providerName(providerId: string): string | undefined;
  refreshUserTurnCost(db: DbClient, sessionId: string, userClientId: string, preSend?: () => void): Promise<MessageTurnCostPayload | null>;
}

export interface ByokMediaValueInput {
  db: DbClient;
  target: MediaValueTarget;
  providerId: string;
  modelId: string;
  tokens: number;
  preSend?: () => void;
}

export async function captureByokMediaValueTurnWith(
  ports: Pick<ByokMediaValuePorts, 'enqueueDurableWrite' | 'captureMediaUserTurn'>,
  db: DbClient,
  sessionId: string,
): Promise<{ clientId: string } | null> {
  const turn = await ports.enqueueDurableWrite('byok-media-value-target', () => ports.captureMediaUserTurn(db, sessionId));
  return turn ? { clientId: turn.clientId } : null;
}

export async function recordByokMediaValueWith(ports: ByokMediaValuePorts, input: ByokMediaValueInput): Promise<void> {
  const money = byokMediaValue(input.tokens, ports.priceQuote(input.providerId, input.modelId));
  if (!money) return;
  const { sessionId, clientId, key } = input.target;
  const ownerScope = captureDataOwnerBroadcastScope();
  const recorded = await ports.enqueueDurableWrite('byok-media-value', async () => {
    const row = await input.db.queryOne<{ agentMeta: string | null }>(
      `SELECT agent_meta AS agentMeta FROM messages WHERE session_id = ? AND client_id = ? AND role = 'user'`,
      [sessionId, clientId],
    );
    if (!row) return null;
    let meta: Record<string, unknown> = {};
    try {
      const parsed: unknown = JSON.parse(row.agentMeta ?? '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) meta = parsed as Record<string, unknown>;
    } catch {
    }
    const details = Array.isArray(meta[MEDIA_VALUE_DETAILS_KEY]) ? [...meta[MEDIA_VALUE_DETAILS_KEY] as unknown[]] : [];
    if (details.some(detail => detail && typeof detail === 'object' && (detail as Record<string, unknown>).valueKey === key)) return null;
    const estimates = sumMoneyByCurrency([...mediaValueEstimates(meta), money]);
    const providerName = ports.providerName(input.providerId);
    details.push({
      model: input.target.modelName ?? input.modelId, category: 'additional', billingSource: 'provider', providerId: input.providerId,
      ...(providerName ? { providerName } : {}), money: { amount: money.amount, currency: money.currency, approximate: true, kind: 'value-estimate' },
      valueKey: key,
    });
    await input.db.exec(
      `UPDATE messages SET agent_meta = json_patch(
        CASE WHEN json_valid(agent_meta) THEN agent_meta ELSE '{}' END, ?)
        WHERE session_id = ? AND client_id = ? AND role = 'user'`,
      [JSON.stringify({ [MEDIA_VALUE_ESTIMATES_KEY]: estimates, [MEDIA_VALUE_DETAILS_KEY]: details }), sessionId, clientId],
      input.preSend,
    );
    let turnCost: MessageTurnCostPayload | null = null;
    try {
      turnCost = await ports.refreshUserTurnCost(input.db, sessionId, clientId, input.preSend);
    } catch {
      log.warn('Failed to refresh BYOK media user-turn cost');
    }
    return { estimates, turnCost };
  });
  if (!recorded || !isDataOwnerBroadcastScopeCurrent(ownerScope)) return;
  ports.broadcastTurnCostPayload({ sessionId, clientId, mediaValueEstimates: recorded.estimates }, ownerScope);
  if (recorded.turnCost) ports.broadcastTurnCostPayload(recorded.turnCost, ownerScope);
}
