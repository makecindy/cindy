import { eq, isNotNull, or } from 'drizzle-orm';
import type { DbClient } from './client/DbClient.js';
import * as currentDb from './client/current.js';
import { sessions } from './schema.js';
import { createLogger } from '../logger.js';

const log = createLogger('session-flag-registry');

let owner: DbClient | null = null;
let hiddenIds = new Set<string>();
let mutedIds = new Set<string>();
let orcaWorkerIds = new Set<string>();
let loaded = false;
let loading: Promise<void> | null = null;
let touchedHiddenDuringLoad = new Set<string>();
let touchedMutedDuringLoad = new Set<string>();
let touchedWorkersDuringLoad = new Set<string>();
const RETRY_AFTER_FAILURE_MS = 30_000;
let failedAt = 0;

type SessionHiddenListener = (sessionId: string, hidden: boolean) => void;
const hiddenListeners = new Set<SessionHiddenListener>();

export function onSessionHiddenChange(listener: SessionHiddenListener): () => void {
  hiddenListeners.add(listener);
  return () => {
    hiddenListeners.delete(listener);
  };
}

function notifySessionHiddenListeners(sessionId: string, hidden: boolean): void {
  for (const listener of [...hiddenListeners]) {
    try {
      listener(sessionId, hidden);
    } catch {
    }
  }
}

function currentClient(): DbClient | null {
  try {
    return currentDb.getCurrentDbClientSnapshot?.()?.client ?? null;
  } catch {
    return null;
  }
}

function adopt(client: DbClient): void {
  if (owner === client) return;
  owner = client;
  hiddenIds = new Set();
  mutedIds = new Set();
  orcaWorkerIds = new Set();
  loaded = false;
  loading = null;
  touchedHiddenDuringLoad = new Set<string>();
  touchedMutedDuringLoad = new Set<string>();
  touchedWorkersDuringLoad = new Set<string>();
  failedAt = 0;
}

export function ensureSessionFlagRegistryLoaded(): Promise<void> {
  const client = currentClient();
  if (!client) return Promise.resolve();
  adopt(client);
  if (loaded) return Promise.resolve();
  if (loading) return loading;
  if (failedAt && Date.now() - failedAt < RETRY_AFTER_FAILURE_MS) return Promise.resolve();
  let pending: Promise<void> | null = null;
  pending = (async () => {
    try {
      const rows = await client.drizzle
        .select({
          id: sessions.id,
          hiddenAt: sessions.hiddenAt,
          notificationsMuted: sessions.notificationsMuted,
          orcaRole: sessions.orcaRole,
          orcaRemoteLead: sessions.orcaRemoteLead,
        })
        .from(sessions)
        .where(or(
          isNotNull(sessions.hiddenAt),
          eq(sessions.notificationsMuted, true),
          eq(sessions.orcaRole, 'worker'),
          isNotNull(sessions.orcaRemoteLead),
        ));
      if (owner !== client) return;
      const newlyHidden: string[] = [];
      for (const row of rows) {
        if (!touchedWorkersDuringLoad.has(row.id) && (row.orcaRole === 'worker' || row.orcaRemoteLead)) {
          orcaWorkerIds.add(row.id);
        }
        if (!touchedHiddenDuringLoad.has(row.id) && row.hiddenAt != null) {
          if (!hiddenIds.has(row.id)) newlyHidden.push(row.id);
          hiddenIds.add(row.id);
        }
        if (!touchedMutedDuringLoad.has(row.id) && row.notificationsMuted) mutedIds.add(row.id);
      }
      loaded = true;
      touchedHiddenDuringLoad = new Set<string>();
      touchedMutedDuringLoad = new Set<string>();
      touchedWorkersDuringLoad = new Set<string>();
      for (const sessionId of newlyHidden) notifySessionHiddenListeners(sessionId, true);
    } catch (error) {
      if (owner === client) failedAt = Date.now();
      log.warn('load session flags failed', {
        err: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (owner === client && loading === pending) loading = null;
    }
  })();
  loading = pending;
  return pending;
}

export function isSessionHiddenSync(sessionId: string): boolean {
  const client = currentClient();
  if (!client) return false;
  if (owner !== client || !loaded) void ensureSessionFlagRegistryLoaded();
  return owner === client && hiddenIds.has(sessionId);
}

export function isSessionNotificationsMutedSync(sessionId: string): boolean {
  const client = currentClient();
  if (!client) return false;
  if (owner !== client || !loaded) void ensureSessionFlagRegistryLoaded();
  return owner === client && mutedIds.has(sessionId);
}

export function isPersistedOrcaWorkerSessionSync(sessionId: string): boolean {
  const client = currentClient();
  if (!client) return false;
  if (owner !== client || !loaded) void ensureSessionFlagRegistryLoaded();
  return owner === client && orcaWorkerIds.has(sessionId);
}

export function notePersistedOrcaWorkerSession(sessionId: string, worker: boolean, client: DbClient): void {
  if (client !== currentClient()) return;
  adopt(client);
  if (!loaded) touchedWorkersDuringLoad.add(sessionId);
  if (worker) orcaWorkerIds.add(sessionId);
  else orcaWorkerIds.delete(sessionId);
  if (!loaded) void ensureSessionFlagRegistryLoaded();
}

export function noteSessionHidden(sessionId: string, hidden: boolean, client = currentClient()): void {
  if (!client || client !== currentClient()) return;
  adopt(client);
  if (!loaded) touchedHiddenDuringLoad.add(sessionId);
  const changed = hidden ? !hiddenIds.has(sessionId) : hiddenIds.has(sessionId);
  if (hidden) hiddenIds.add(sessionId);
  else hiddenIds.delete(sessionId);
  if (!loaded) void ensureSessionFlagRegistryLoaded();
  if (changed) notifySessionHiddenListeners(sessionId, hidden);
}

export function noteSessionNotificationsMuted(
  sessionId: string,
  muted: boolean,
  client = currentClient(),
): void {
  if (!client || client !== currentClient()) return;
  adopt(client);
  if (!loaded) touchedMutedDuringLoad.add(sessionId);
  if (muted) mutedIds.add(sessionId);
  else mutedIds.delete(sessionId);
  if (!loaded) void ensureSessionFlagRegistryLoaded();
}

export function resetSessionFlagRegistryForTesting(): void {
  owner = null;
  hiddenIds = new Set();
  mutedIds = new Set();
  orcaWorkerIds = new Set();
  loaded = false;
  loading = null;
  touchedHiddenDuringLoad = new Set<string>();
  touchedMutedDuringLoad = new Set<string>();
  touchedWorkersDuringLoad = new Set<string>();
  failedAt = 0;
}
