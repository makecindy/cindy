import type { DbClient } from '../localDb/client/DbClient.js';
import { AsyncLocalStorage } from 'node:async_hooks';

export const turnUsageAdmission = new AsyncLocalStorage<() => boolean>();

export function mayRecordTurnUsage(): boolean {
  return turnUsageAdmission.getStore()?.() !== false;
}

export const messageCostDatabase = new AsyncLocalStorage<DbClient>();

export function turnUsageBroadcastScope<T>(original: T, capture: () => T): T {
  return turnUsageAdmission.getStore()?.() ? capture() : original;
}
