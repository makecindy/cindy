import { BrowserWindow } from 'electron';
import { REMOTE_RESOURCE_CHANGED_CHANNEL, type RemoteResourceChangedPayload } from '@cindy/device-link';
import { and, eq, inArray, isNull, or } from 'drizzle-orm';

import {
  BOT_REMOTE_RESOURCE_KIND,
  TEAMMATES_REMOTE_COLLECTION_ID,
} from '../localDb/ipc/botRemoteResourceProjection.js';
import {
  getSafeDataOwnerPushStamp,
  tapWindowBroadcast,
} from '../device-link/broadcast-tap.js';
import { createLogger } from '../logger.js';
import { describeErrorChain } from '../utils/errorChain.js';
import { getDbClient } from '../localDb/client/current.js';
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

export function broadcastBotRemoteResourceChanged(botId: string, options: {
  local?: boolean; activity?: RemoteResourceChangedPayload['activity'];
} = {}): void {
  if (options.local !== false) for (const listener of localListeners) {
    try { listener(botId); } catch { }
  }
  const payload: RemoteResourceChangedPayload = {
    collectionId: TEAMMATES_REMOTE_COLLECTION_ID,
    ...(options.activity ? { activity: options.activity } : {}),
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

type SessionChange = 'message' | ((botId: string) => void) | undefined;
const scheduledSessionLookups = new Map<string, SessionChange>();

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
  change?: SessionChange,
): void {
  let ownerScope: string;
  try {
    ownerScope = ownerScopeAtMutation ?? activeOwnerScopeKey();
  } catch {
    return;
  }
  const key = `${ownerScope}\u0000${sessionId}`;
  if (scheduledSessionLookups.has(key)) {
    if (typeof change === 'function' || scheduledSessionLookups.get(key) === 'message') scheduledSessionLookups.set(key, change);
    return;
  }
  scheduledSessionLookups.set(key, change);
  queueMicrotask(() => {
    const pending = scheduledSessionLookups.get(key);
    scheduledSessionLookups.delete(key);
    if (!isOwnerScopeCurrent(ownerScope)) return;
    void (async () => {
      const [link] = await getDbClient().drizzle
        .select({ botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey })
        .from(botSessionLinks)
        .where(and(
          eq(botSessionLinks.sessionId, sessionId),
          or(
            eq(botSessionLinks.role, 'thread'),
            and(inArray(botSessionLinks.role, ['canonical', 'delegation', 'group']), isNull(botSessionLinks.archivedAt)),
          ),
        ))
        .limit(1);
      if (!link || !isOwnerScopeCurrent(ownerScope)) return;
      if (link.role === 'group') {
        const groupId = parseBotGroupIdFromRouteKey(link.routeKey);
        if (groupId) broadcastBotGroupRemoteResourceChanged(groupId);
      } else {
        const canonical = link.role === 'canonical';
        broadcastBotRemoteResourceChanged(link.botId, pending === 'message' && (canonical || link.role === 'thread')
          ? { activity: canonical ? { kind: 'message', sessionId } : { kind: 'topic-message' } } : undefined);
        if ((canonical || link.role === 'thread') && typeof pending === 'function') pending(link.botId);
      }
    })().catch((error: unknown) => {
      log.warn('resolve teammate Session invalidation failed', { error: describeErrorChain(error) });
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
    const [started, topics, bots] = await Promise.all([
      db.select({ botId: botDelegations.requestingBotId }).from(botDelegations)
        .where(eq(botDelegations.childSessionId, sessionId)),
      db.select({ botId: botSessionLinks.botId }).from(botSessionLinks)
        .where(and(eq(botSessionLinks.sessionId, sessionId), eq(botSessionLinks.role, 'thread'))),
      db.select({ id: botProfiles.id }).from(botProfiles).where(eq(botProfiles.status, 'active')),
    ]);
    const botIds = new Set([...started, ...topics].map((row) => row.botId));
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

export function scheduleBotRemoteResourceChangedForTopics(
  topicSessionIds: readonly string[],
  alreadyNotified: ReadonlySet<string>,
): void {
  if (!topicSessionIds.length) return;
  let ownerScope: string;
  try {
    ownerScope = activeOwnerScopeKey();
  } catch {
    return;
  }
  void (async () => {
    const botIds = new Set<string>();
    for (let start = 0; start < topicSessionIds.length; start += 100) {
      const links = await getDbClient().drizzle.select({ botId: botSessionLinks.botId }).from(botSessionLinks)
        .where(and(inArray(botSessionLinks.sessionId, topicSessionIds.slice(start, start + 100)), eq(botSessionLinks.role, 'thread')));
      for (const { botId } of links) botIds.add(botId);
    }
    if (!isOwnerScopeCurrent(ownerScope)) return;
    for (const botId of botIds) {
      if (!alreadyNotified.has(botId)) broadcastBotRemoteResourceChanged(botId, { local: false, activity: { kind: 'read-position' } });
    }
  })().catch((error: unknown) => {
    log.warn('resolve topic read invalidation failed', { error: describeErrorChain(error) });
  });
}
