import { BrowserWindow } from 'electron';
import { REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';
import { and, eq, inArray, isNull } from 'drizzle-orm';

import {
  BOT_REMOTE_RESOURCE_KIND,
  TEAMMATES_REMOTE_COLLECTION_ID,
} from '../localDb/ipc/botRemoteResourceProjection.js';
import {
  getSafeDataOwnerPushStamp,
  tapWindowBroadcast,
} from '../device-link/broadcast-tap.js';
import { createLogger } from '../logger.js';
import { getDbClient, tryGetDbClient } from '../localDb/client/current.js';
import { extractSafeTransportErrorCode } from '../utils/errorChain.js';
import { botDelegations, botProfiles, botSessionLinks } from '../localDb/schema.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../appSessionState.js';
import { readTaskResponsibilities } from './botTaskResponsibility.js';
import { parseBotGroupIdFromRouteKey } from '../../shared/botGroupChat.js';
import { broadcastBotGroupRemoteResourceChanged } from './botGroupRemoteResourceInvalidation.js';

const log = createLogger('maker-ipc:bot-remote-resource');

const localListeners = new Set<(botId: string) => void>();

export function onBotRemoteResourceChanged(listener: (botId: string) => void): () => void {
  localListeners.add(listener);
  return () => { localListeners.delete(listener); };
}

export function broadcastBotRemoteResourceChanged(botId: string, options: { local?: boolean } = {}): void {
  if (options.local !== false) for (const listener of localListeners) {
    try { listener(botId); } catch { }
  }
  const payload = {
    collectionId: TEAMMATES_REMOTE_COLLECTION_ID,
    resourceRefs: [{
      collectionId: TEAMMATES_REMOTE_COLLECTION_ID,
      kind: BOT_REMOTE_RESOURCE_KIND,
      id: botId,
    }],
  };
  try {
    tapWindowBroadcast(REMOTE_RESOURCE_CHANGED_CHANNEL, payload, getSafeDataOwnerPushStamp());
  } catch (error) {
    log.warn('remote teammate invalidation broadcast failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  }
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(REMOTE_RESOURCE_CHANGED_CHANNEL, payload);
    } catch (error) {
      log.warn('remote teammate window invalidation failed', { error: String(error) });
    }
  }
}

const scheduledSessionLookups = new Map<string, ((botId: string) => void) | undefined>();

function isOwnerScopeCurrent(ownerScope: string): boolean {
  try {
    return !isAppSessionBoundaryPending() && activeOwnerScopeKey() === ownerScope;
  } catch {
    return false;
  }
}

export function scheduleBotRemoteResourceChangedForSession(
  sessionId: string,
  ownerScopeAtMutation?: string,
  notifyCanonicalProfile?: (botId: string) => void,
): void {
  let ownerScope: string;
  try {
    ownerScope = ownerScopeAtMutation ?? activeOwnerScopeKey();
  } catch {
    return;
  }
  const key = `${ownerScope}\u0000${sessionId}`;
  if (scheduledSessionLookups.has(key)) {
    if (notifyCanonicalProfile) scheduledSessionLookups.set(key, notifyCanonicalProfile);
    return;
  }
  scheduledSessionLookups.set(key, notifyCanonicalProfile);
  void Promise.resolve().then(async () => {
    const notifyProfile = scheduledSessionLookups.get(key);
    scheduledSessionLookups.delete(key);
    if (!isOwnerScopeCurrent(ownerScope)) return;
    const client = tryGetDbClient();
    if (!client) return;
    const [link] = await client.drizzle
      .select({ botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey })
      .from(botSessionLinks)
      .where(and(
        eq(botSessionLinks.sessionId, sessionId),
        inArray(botSessionLinks.role, ['canonical', 'delegation', 'group']),
        isNull(botSessionLinks.archivedAt),
      ))
      .limit(1);
    if (!link || !isOwnerScopeCurrent(ownerScope) || tryGetDbClient() !== client) return;
    if (link.role === 'group') {
      const groupId = parseBotGroupIdFromRouteKey(link.routeKey);
      if (groupId) broadcastBotGroupRemoteResourceChanged(groupId);
    } else {
      broadcastBotRemoteResourceChanged(link.botId);
      if (link.role === 'canonical') notifyProfile?.(link.botId);
    }
  }).catch((error: unknown) => {
    log.warn('resolve teammate Session invalidation failed', {
      code: extractSafeTransportErrorCode(error),
    });
  });
}

export function scheduleBotRemoteResourceChangedForFollowedSession(sessionId: string): void {
  let ownerScope: string;
  try {
    ownerScope = activeOwnerScopeKey();
  } catch {
    return;
  }
  void (async () => {
    const db = getDbClient().drizzle;
    const [started, bots] = await Promise.all([
      db.select({ botId: botDelegations.requestingBotId }).from(botDelegations)
        .where(eq(botDelegations.childSessionId, sessionId)),
      db.select({ id: botProfiles.id }).from(botProfiles).where(eq(botProfiles.status, 'active')),
    ]);
    const botIds = new Set(started.map((row) => row.botId));
    const root = ownerScopedUserDataPath();
    await Promise.all(bots.filter(({ id }) => !botIds.has(id)).map(async ({ id }) => {
      const records = await readTaskResponsibilities(root, id).catch(() => ({}));
      if (Object.hasOwn(records, sessionId)) botIds.add(id);
    }));
    if (!isOwnerScopeCurrent(ownerScope)) return;
    for (const botId of botIds) broadcastBotRemoteResourceChanged(botId);
  })().catch((error: unknown) => {
    log.warn('resolve followed task invalidation failed', {
      error: error instanceof Error ? error.message : String(error),
    });
  });
}
