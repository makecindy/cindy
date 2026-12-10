import { mayRecordTurnUsage, turnUsageBroadcastScope } from './usage/turnUsageAdmission.js';

import { BrowserWindow } from './usageBroadcastPorts.js';
import { sql } from 'drizzle-orm';

import { sessions } from './localDb/schema';
import { getDbClient } from './localDb/client/current';
import { recordSessionContextSnapshotWith } from './localDb/sessionContextSnapshotPersistence.js';
import { createLogger } from './logger';
import * as broadcastTap from './device-link/broadcast-tap.js';
import {
  sessionSpendAmounts,
  normalizeRegionalMoney,
  type RegionalMoney,
} from '../shared/regionalMoney.js';

const log = createLogger('sessionSpendBroadcaster');

export const USAGE_SESSION_SPEND_CHANGED = 'usage:session-spend-changed';
export const USAGE_SESSION_TOKENS_CHANGED = 'usage:session-tokens-changed';

export const USAGE_SESSION_CONTEXT_CHANGED = 'usage:session-context-changed';

export interface SessionSpendPayload {
  sessionId: string;
  totalMoney: RegionalMoney;
  totalCostUsd?: number;
  totalCostUsdIsApproximate?: boolean;
}

export interface SessionTokensPayload {
  sessionId: string;
  totalTokens: number;
}

export interface SessionContextPayload {
  sessionId: string;
  contextTokens: number;
  contextWindow: number;
}

type OwnerScope = ReturnType<typeof broadcastTap.captureDataOwnerBroadcastScope>;

function captureOwnerScope(): OwnerScope | null {
  return broadcastTap.captureDataOwnerBroadcastScope?.() ?? null;
}

function isOwnerScopeCurrent(scope: OwnerScope | null): boolean {
  return scope === null || broadcastTap.isDataOwnerBroadcastScopeCurrent?.(scope) !== false;
}

export async function recordSessionTurnSpend(
  sessionId: string,
  money: RegionalMoney,
): Promise<void> {
  if (!sessionId) return;
  const ownerScope = captureOwnerScope();
  const normalized = normalizeRegionalMoney(money);
  if (!normalized || normalized.amount < 1e-10) return;
  try {
    const db = getDbClient().drizzle;
    const keepCny = sql`(${sessions.totalCostCurrency} = 'CNY' AND ${normalized.currency} = 'USD')`;
    const moveUsd = sql`(${sessions.totalCostCurrency} = 'USD' AND ${normalized.currency} = 'CNY')`;
    await db
      .update(sessions)
      .set({
        totalCostUsdIsApproximate: sql`${sessions.totalCostUsdIsApproximate} OR CASE WHEN ${keepCny} THEN ${Number(normalized.approximate)} WHEN ${moveUsd} THEN ${sessions.totalCostIsApproximate} ELSE 0 END`,
        totalCostUsd: sql`${sessions.totalCostUsd} + CASE WHEN ${keepCny} THEN ${normalized.amount} WHEN ${moveUsd} THEN ${sessions.totalCostAmount} ELSE 0 END`,
        totalCostAmount: sql`CASE WHEN ${keepCny} THEN ${sessions.totalCostAmount} WHEN ${moveUsd} THEN ${normalized.amount} ELSE ${sessions.totalCostAmount} + ${normalized.amount} END`,
        totalCostCurrency: sql`CASE WHEN ${keepCny} THEN 'CNY' ELSE ${normalized.currency} END`,
        totalCostIsApproximate: sql`CASE WHEN ${keepCny} THEN ${sessions.totalCostIsApproximate} WHEN ${moveUsd} THEN ${normalized.approximate ? 1 : 0} ELSE (${sessions.totalCostIsApproximate} OR ${normalized.approximate ? 1 : 0}) END`,
      })
      .where(sql`${sessions.id} = ${sessionId}`)
      .run();
    const row = await db
      .select({
        totalCostUsd: sessions.totalCostUsd,
        usdApproximate: sessions.totalCostUsdIsApproximate,
        totalCostAmount: sessions.totalCostAmount,
        totalCostCurrency: sessions.totalCostCurrency,
        totalCostIsApproximate: sessions.totalCostIsApproximate,
      })
      .from(sessions)
      .where(sql`${sessions.id} = ${sessionId}`)
      .get();
    const current = normalizeRegionalMoney({
      amount: row?.totalCostAmount ?? 0,
      currency: row?.totalCostCurrency ?? normalized.currency,
      approximate: row?.totalCostIsApproximate ?? false,
      kind: 'actual-cost',
    });
    broadcastSessionSpend({sessionId, ...sessionSpendAmounts(row?.totalCostUsd ?? 0, current, row?.usdApproximate)}, ownerScope);
  } catch (err) {
    log.warn('recordSessionTurnSpend failed:', err instanceof Error ? err.message : String(err));
  }
}

export function broadcastSessionSpend(payload: SessionSpendPayload, ownerScope: OwnerScope | null = null): void {
  ownerScope = turnUsageBroadcastScope(ownerScope, captureOwnerScope);
  if (!mayRecordTurnUsage() || !isOwnerScopeCurrent(ownerScope)) return;
  const ownerStamp = ownerScope ? ownerScope.ownerStamp : broadcastTap.getSafeDataOwnerPushStamp?.();
  if (ownerScope === null) {
    broadcastTap.tapWindowBroadcast(USAGE_SESSION_SPEND_CHANGED, payload);
  } else {
    broadcastTap.tapWindowBroadcast(USAGE_SESSION_SPEND_CHANGED, payload, ownerStamp);
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      if (ownerScope === null) {
        win.webContents.send(USAGE_SESSION_SPEND_CHANGED, payload);
      } else {
        win.webContents.send(USAGE_SESSION_SPEND_CHANGED, payload, ownerStamp);
      }
    }
  }
}

export async function recordSessionTurnTokens(
  sessionId: string,
  tokenDelta: number,
): Promise<void> {
  if (!sessionId) return;
  if (!Number.isFinite(tokenDelta) || tokenDelta <= 0) return;
  const ownerScope = captureOwnerScope();
  try {
    const db = getDbClient().drizzle;
    await db
      .update(sessions)
      .set({ totalTokenUsage: sql`${sessions.totalTokenUsage} + ${Math.floor(tokenDelta)}` })
      .where(sql`${sessions.id} = ${sessionId}`)
      .run();
    const row = await db
      .select({ totalTokenUsage: sessions.totalTokenUsage })
      .from(sessions)
      .where(sql`${sessions.id} = ${sessionId}`)
      .get();
    broadcastSessionTokens({ sessionId, totalTokens: row?.totalTokenUsage ?? 0 }, ownerScope);
  } catch (err) {
    log.warn('recordSessionTurnTokens failed:', err instanceof Error ? err.message : String(err));
  }
}

export function broadcastSessionTokens(payload: SessionTokensPayload, ownerScope: OwnerScope | null = null): void {
  ownerScope = turnUsageBroadcastScope(ownerScope, captureOwnerScope);
  if (!mayRecordTurnUsage() || !isOwnerScopeCurrent(ownerScope)) return;
  const ownerStamp = ownerScope ? ownerScope.ownerStamp : broadcastTap.getSafeDataOwnerPushStamp?.();
  if (ownerScope === null) {
    broadcastTap.tapWindowBroadcast(USAGE_SESSION_TOKENS_CHANGED, payload);
  } else {
    broadcastTap.tapWindowBroadcast(USAGE_SESSION_TOKENS_CHANGED, payload, ownerStamp);
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      if (ownerScope === null) {
        win.webContents.send(USAGE_SESSION_TOKENS_CHANGED, payload);
      } else {
        win.webContents.send(USAGE_SESSION_TOKENS_CHANGED, payload, ownerStamp);
      }
    }
  }
}

export async function recordSessionContextSnapshot(
  sessionId: string,
  contextTokens: number,
  contextWindow: number,
): Promise<void> {
  return recordSessionContextSnapshotWith(
    { captureOwnerScope, isOwnerScopeCurrent, broadcastContext, log },
    sessionId, contextTokens, contextWindow,
  );
}

function broadcastContext(payload: SessionContextPayload, ownerScope: OwnerScope | null = null): void {
  const ownerStamp = ownerScope ? ownerScope.ownerStamp : broadcastTap.getSafeDataOwnerPushStamp?.();
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      if (ownerScope === null) {
        win.webContents.send(USAGE_SESSION_CONTEXT_CHANGED, payload);
      } else {
        win.webContents.send(USAGE_SESSION_CONTEXT_CHANGED, payload, ownerStamp);
      }
    }
  }
}
