import type { CapturedAgentRequest } from './forwardedRequest.js';
import { matchesForwardedRequest, readForwardedRequestSource, type AgentRequestReceipt, type ForwardedRequestSource } from '../../shared/forwardedRequest.js';
import { parseBotPeerAddress, botPeerAddress, MAX_BOT_PEER_ADDRESS_CHARS } from '../../shared/botPeerAddress.js';
import { isCompanionShadowed } from '../companion-cloud/homes.js';
import { createHash, randomUUID } from 'node:crypto';
import { withBotProfileLocks } from './botProfileLock.js';
import { authorizeGroupTool, GroupToolAuthorizationError } from './botGroupToolAuthorization.js';
import { t } from '../i18n.js';
import { AcceptedCallbackDispatchCancelled } from './acceptedCallbackRunner.js';

import { and, asc, desc, eq, inArray, isNull, ne, sql } from 'drizzle-orm';

import { getDbClient } from '../localDb/client/current.js';
import { broadcastMessageDeleted, broadcastMessageRow, createMessage, maybeBroadcastSessionListPreview } from '../localDb/ipc/messages.js';
import type { DataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import {
  botDirectMessages,
  botDirectMessageThreads,
  botProfiles,
  botSessionLinks,
  messages,
  sessions,
} from '../localDb/schema.js';
import { UI_ACTION_TRIGGER_PREFIX } from '../../shared/interruptedTurn.js';
import {
  BOT_DIRECT_MESSAGE_CLIENT_ID,
  type BotDirectMessageChangedPayload,
  type BotDirectMessageMeta,
  type BotDirectMessageThreadResult,
  type BotDirectMessageThreadView,
} from '../../shared/botDirectMessage.js';

const MAX_MESSAGE_CHARS = 16_000;
const MAX_SENDER_NAME_CHARS = 48;
const MAX_SENDER_ID_CHARS = MAX_BOT_PEER_ADDRESS_CHARS;
/** Six request/reply pairs are enough to clarify a handoff without letting two Bots chatter forever. */
const MAX_MESSAGES_PER_THREAD = 12;
const THREAD_IDLE_TIMEOUT_MS = 15 * 60_000;
const LIMIT_COOLDOWN_MS = 5 * 60_000;

/** Routine lanes speak as their companion, with the same per-turn tool authorization. */
function isCompanionMessageSource(role: string | null | undefined): boolean {
  return role === 'canonical' || role === 'routine';
}

function trustedHeaderLabel(value: string, maxChars: number): string {
  const withoutControlCharacters = Array.from(value, (character) => {
    const code = character.charCodeAt(0);
    return code <= 0x1f || code === 0x7f ? ' ' : character;
  }).join('');
  const normalized = withoutControlCharacters
    .replace(/["\\]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(0, maxChars - 1))}…`;
}

type DispatchResult =
  | {
      ok: true;
      targetSessionId: string;
      wakeKind: 'resumed' | 'already-active' | 'created' | 'queued';
    }
  | { ok: false; errorCode: string; message: string };

type BotDirectMessageWakeKind = Extract<DispatchResult, { ok: true }>['wakeKind'] | 'unknown';

interface BotRosterEntry {
  id: string;
  name: string;
}

export type BotDirectMessageResult =
  | {
      ok: true;
      targetBotId: string;
      targetBotName: string;
      targetSessionId: string;
      wakeKind: BotDirectMessageWakeKind;
      threadId: string;
      messageCount: number;
      remainingMessages: number;
      conversationEnded: boolean;
      messageId: string;
      accepted: true;
      delivered: boolean;
      transport?: 'remote-conversation';
    }
  | {
      ok: false;
      errorCode: string;
      message: string;
      availableBots?: BotRosterEntry[];
      messageId?: string;
    };

/** Device transport is injected; it retains device-link's account and control gates. */
export interface BotMessageTransport {
  selfDeviceId(): string | null;
  verifySender(input: { controllerDeviceId: string; senderBotId: string; targetBotId: string; messageId: string; message: string; requestSource?: ForwardedRequestSource }, assertCurrent: () => void): Promise<boolean>;
  resolve(targetId: string): Promise<{ id: string; name: string; bridgeSessionId?: string }>;
  list(): Promise<{ agents: Array<{ id: string; name: string; deviceId: string; deviceName: string }>; unavailableDevices: Array<{ deviceId: string; deviceName: string; errorCode: string }> }>;
  send(input: { targetId: string; senderBotId: string; senderName?: string; message: string; messageId: string; bridgeSessionId?: string; requestSource?: ForwardedRequestSource }, assertCurrent: () => void): Promise<BotDirectMessageResult>;
  readReceipt?(input: { targetId: string; senderBotId: string; messageId: string }, assertCurrent: () => void): Promise<{ messageId: string; accepted: true | null }>;
  readReply?(input: { targetId: string; sessionId: string; messageId: string }, assertCurrent: () => void): Promise<{
    delivered: boolean; replies: Array<{ id: string; content: string }>; truncated: boolean;
  }>;
}

export interface BotDirectMessageServiceDeps {
  transport?: BotMessageTransport;
  /** Capture the accepted caller input, never model-written claims of approval. */
  captureRequest?: (sessionId: string, supplement: string) => Promise<CapturedAgentRequest>;
  dispatch: (params: {
    autoReviewUserText?: AgentRequestReceipt;
    targetSessionId: string;
    dispatcherSessionId?: string;
    message: string;
    persistedContent?: string;
    clientId?: string;
    durableDelivery?: true;
    onAccepted?: () => void | Promise<void>;
    onAcceptedRollback?: () => void | Promise<void>;
  }) => Promise<DispatchResult>;
  /** Reuses the canonical-session ensure path for newly-created/recovering Bots. */
  ensureCanonicalSession?: (
    botId: string,
    beforeRecovery?: () => Promise<void>,
  ) => Promise<{ ok: true; sessionId: string } | { ok: false; errorCode: string; message: string }>;
  /** Current in memory clear boundary, including a clear still being persisted. */
  getClearBoundaryMs?: (sessionId: string) => number | null;
  /** True only when the durable input queue already owns this delivery. */
  hasQueuedDelivery?: (sessionId: string, clientId: string) => Promise<boolean>;
  /** Flush the target session's queue snapshot before reporting queue ownership remotely. */
  awaitQueuePersistence?: (sessionId: string) => Promise<void>;
  /** Persist a replay fence before a discarded durable delivery becomes terminal. */
  sealDiscardedDelivery?: (sessionId: string, clientId: string) => Promise<boolean>;
  discardQueuedDelivery?: (sessionId: string, clientId: string, assertOwner: () => void) => Promise<void>;
  captureOwnerScope?: () => DataOwnerBroadcastScope;
  isOwnerScopeCurrent?: (scope: DataOwnerBroadcastScope) => boolean;
  onChanged?: (payload: BotDirectMessageChangedPayload, ownerScope?: DataOwnerBroadcastScope) => void;
  now?: () => number;
  createId?: () => string;
}

async function activeRoster(beforeReturn?: () => Promise<void>): Promise<BotRosterEntry[]> {
  const db = getDbClient().drizzle;
  const roster = await db
    .select({ id: botProfiles.id, name: botProfiles.displayName })
    .from(botProfiles)
    .where(eq(botProfiles.status, 'active'))
    .orderBy(desc(botProfiles.updatedAt));
  await beforeReturn?.();
  // Demoted copies run on another computer, where list_agents finds them remotely.
  return roster.filter(row => !isCompanionShadowed(row.id));
}

async function failed(
  errorCode: string,
  message: string,
  includeRoster = false,
  beforeRosterReturn?: () => Promise<void>,
): Promise<BotDirectMessageResult> {
  return {
    ok: false,
    errorCode,
    message,
    ...(includeRoster ? { availableBots: await activeRoster(beforeRosterReturn) } : {}),
  };
}

async function loadCaller(sessionId: string) {
  const db = getDbClient().drizzle;
  const [caller] = await db
    .select({
      botId: botSessionLinks.botId,
      role: botSessionLinks.role,
      linkArchivedAt: botSessionLinks.archivedAt,
      sessionSource: sessions.source,
      sessionStatus: sessions.status,
      botStatus: botProfiles.status,
      botName: botProfiles.displayName,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
    .where(eq(botSessionLinks.sessionId, sessionId))
    .limit(1);
  return caller;
}

async function loadTargetProfile(botId: string) {
  const db = getDbClient().drizzle;
  const [profile] = await db
    .select({ status: botProfiles.status, name: botProfiles.displayName, hiddenAt: botProfiles.hiddenAt })
    .from(botProfiles)
    .where(eq(botProfiles.id, botId))
    .limit(1);
  return profile;
}

async function loadTargetCanonicalSession(botId: string) {
  const db = getDbClient().drizzle;
  const [target] = await db
    .select({ sessionId: botSessionLinks.sessionId })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(
      and(
        eq(botSessionLinks.botId, botId),
        eq(botSessionLinks.role, 'canonical'),
        isNull(botSessionLinks.archivedAt),
        eq(sessions.source, 'bot'),
        eq(sessions.status, 'active'),
      ),
    )
    .limit(1);
  return target;
}

/**
 * `send_to_agent`: a lightweight Bot-to-Bot DM over Cindy's real
 * canonical Session. It intentionally does not create delegation state,
 * workers, transcripts or a second runtime.
 */
export function createBotDirectMessageService(deps: BotDirectMessageServiceDeps) {
  const createId = deps.createId ?? randomUUID;
  const now = deps.now ?? Date.now;
  const pairLocks = new Map<string, Promise<void>>();
  const isQueueOwnedPending = async (row: typeof botDirectMessages.$inferSelect): Promise<boolean> => {
    if (row.deliveryStatus !== 'pending' || !row.recipientSessionId || !deps.hasQueuedDelivery) return false;
    return deps.hasQueuedDelivery(row.recipientSessionId, `bot-dm:${row.threadId}:${row.id}`);
  };

  const withPairLock = async <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const previous = pairLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queued = previous.then(() => current);
    pairLocks.set(key, queued);
    await previous;
    try {
      return await run();
    } finally {
      release();
      if (pairLocks.get(key) === queued) pairLocks.delete(key);
    }
  };

  const pairOf = (left: string, right: string): [string, string] =>
    left.localeCompare(right) <= 0 ? [left, right] : [right, left];
  const pairLockKey = (left: string, right: string) => pairOf(left, right).join('\u0000');

  const hasNewerThreadForPair = async (
    db: ReturnType<typeof getDbClient>['drizzle'],
    threadId: string,
    createdAt: number,
    leftBotId: string,
    rightBotId: string,
  ): Promise<boolean> => {
    const [botAId, botBId] = pairOf(leftBotId, rightBotId);
    const others = await db.select({ createdAt: botDirectMessageThreads.createdAt })
      .from(botDirectMessageThreads)
      .where(and(
        eq(botDirectMessageThreads.botAId, botAId),
        eq(botDirectMessageThreads.botBId, botBId),
        ne(botDirectMessageThreads.id, threadId),
      ));
    // Closed successors still own the pair cooldown. Reopening an older lane
    // would bypass the message-limit block even though the successor is no longer active.
    return others.some((other) => other.createdAt >= createdAt);
  };

  // Bind every projection (send, recovery and reply) to the operation's original
  // owner. createMessage retains that scope across its own asynchronous DB write
  // and drops stale broadcasts rather than stamping them as the next account.
  const assertProjectionOwner = (owner: DataOwnerBroadcastScope | undefined) => {
    if (owner !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(owner)) {
      throw Object.assign(new Error('Account changed'), { code: 'OWNER_CHANGED' });
    }
  };

  const persistTimelineAnchor = async (params: {
    threadId: string;
    deliveryId: string;
    sequence: number;
    sessionId: string;
    viewerBotId: string;
    peerBotId: string;
    peerBotName: string;
    direction: BotDirectMessageMeta['direction'];
    deliveryStatus?: BotDirectMessageMeta['deliveryStatus'];
    preview: string;
    createdAt: number;
    ownerScope: DataOwnerBroadcastScope | undefined;
  }): Promise<boolean> => {
    assertProjectionOwner(params.ownerScope);
    const clientId = BOT_DIRECT_MESSAGE_CLIENT_ID.timelineAnchor(
      params.threadId,
      params.deliveryId,
      params.sessionId,
    );
    const [before] = await getDbClient().drizzle.select({ id: messages.id, agentMeta: messages.agentMeta })
      .from(messages)
      .where(and(eq(messages.sessionId, params.sessionId), eq(messages.clientId, clientId), isNull(messages.rewindAt)))
      .limit(1);
    const deliveryStatus = params.deliveryStatus ?? 'delivered';
    const agentMeta = {
      botDirectMessage: {
        v: 1,
        threadId: params.threadId,
        viewerBotId: params.viewerBotId,
        peerBotId: params.peerBotId,
        peerBotName: params.peerBotName,
        direction: params.direction,
        deliveryStatus,
        sequence: params.sequence,
        preview: params.preview.slice(0, 400),
      } satisfies BotDirectMessageMeta,
    };
    const anchor = await createMessage(params.sessionId, {
      clientId,
      role: 'assistant',
      content: '',
      agentKind: null,
      createdAt: params.createdAt,
      agentMeta,
    }, { broadcastOwnerScope: params.ownerScope, shouldBroadcast: () => false });
    if (anchor.rewindAt !== null) return false;
    let changed = !before;
    let projectedMeta = anchor.agentMeta;
    const existingMeta = anchor.agentMeta as { botDirectMessage?: { deliveryStatus?: string } } | null;
    if (existingMeta?.botDirectMessage?.deliveryStatus !== deliveryStatus) {
      const serializedMeta = JSON.stringify(agentMeta);
      const nextMeta = deliveryStatus === 'queued'
        ? sql`CASE WHEN json_valid(${messages.agentMeta}) THEN
            CASE WHEN json_extract(${messages.agentMeta}, '$.botDirectMessage.deliveryStatus') IN ('delivered', 'failed')
              THEN ${messages.agentMeta} ELSE ${serializedMeta} END
          ELSE ${serializedMeta} END`
        : serializedMeta;
      const [updated] = await getDbClient().drizzle.update(messages).set({ agentMeta: nextMeta })
        .where(and(eq(messages.id, anchor.id), eq(messages.sessionId, params.sessionId),
          eq(messages.clientId, clientId), eq(messages.role, 'assistant'), isNull(messages.rewindAt)))
        .returning({ agentMeta: messages.agentMeta });
      if (updated) {
        projectedMeta = agentMeta;
        try {
          projectedMeta = updated.agentMeta ? JSON.parse(updated.agentMeta) : null;
        } catch {
          // The row is a host-owned timeline anchor; keep its desired projection
          // in this broadcast if a legacy malformed metadata row is encountered.
        }
        if (JSON.stringify(projectedMeta) !== JSON.stringify(anchor.agentMeta)) {
          changed = true;
        }
      }
    }
    if (!changed) return false;
    // A clear or rewind can win while createMessage or the metadata update is pending.
    // Read the durable row and boundary before publishing any projection.
    const [visible] = await getDbClient().drizzle.select({ row: messages, clearedAt: sessions.clearedAt })
      .from(messages).innerJoin(sessions, eq(sessions.id, messages.sessionId))
      .where(and(eq(messages.id, anchor.id), eq(messages.sessionId, params.sessionId),
        eq(messages.clientId, clientId), isNull(messages.rewindAt))).limit(1);
    const isVisible = () => {
      const memoryBoundary = deps.getClearBoundaryMs?.(params.sessionId) ?? null;
      return !!visible && (visible.clearedAt === null || visible.row.createdAt > visible.clearedAt)
        && (memoryBoundary === null || visible.row.createdAt > memoryBoundary);
    };
    if (!visible || !isVisible()) return false;
    assertProjectionOwner(params.ownerScope);
    broadcastMessageRow(params.sessionId, { ...anchor, agentMeta: projectedMeta }, params.ownerScope);
    await maybeBroadcastSessionListPreview(params.sessionId, visible.row, params.ownerScope, isVisible);
    return true;
  };

  const persistDeliveryAnchors = async (
    row: typeof botDirectMessages.$inferSelect,
    senderName: string,
    recipientName: string,
    ownerScope: DataOwnerBroadcastScope | undefined,
    deliveryStatus: BotDirectMessageMeta['deliveryStatus'] = 'delivered',
  ): Promise<boolean> => {
    const anchors = await Promise.allSettled([
      ...(row.senderSessionId ? [persistTimelineAnchor({
        threadId: row.threadId, deliveryId: row.id, sequence: row.sequence,
        sessionId: row.senderSessionId, viewerBotId: row.senderBotId,
        peerBotId: row.recipientBotId, peerBotName: recipientName,
        deliveryStatus,
        direction: 'sent', preview: row.content, createdAt: row.createdAt, ownerScope,
      })] : []),
      ...(row.recipientSessionId ? [persistTimelineAnchor({
        threadId: row.threadId, deliveryId: row.id, sequence: row.sequence,
        sessionId: row.recipientSessionId, viewerBotId: row.recipientBotId,
        peerBotId: row.senderBotId, peerBotName: senderName,
        deliveryStatus,
        direction: 'received', preview: row.content, createdAt: row.createdAt, ownerScope,
      })] : []),
    ]);
    // Settle both writes before rollback so a late write cannot recreate an orphan.
    const rejected = anchors.find((anchor) => anchor.status === 'rejected');
    if (rejected?.status === 'rejected') throw rejected.reason;
    return anchors.some((anchor) => anchor.status === 'fulfilled' && anchor.value);
  };

  const persistFailedTimelineAnchor = async (
    db: ReturnType<typeof getDbClient>['drizzle'],
    row: typeof botDirectMessages.$inferSelect,
    ownerScope: DataOwnerBroadcastScope | undefined,
  ): Promise<boolean> => {
    const sessionId = row.senderSessionId ?? row.recipientSessionId;
    if (!sessionId) return false;
    const senderView = sessionId === row.senderSessionId;
    const clientId = BOT_DIRECT_MESSAGE_CLIENT_ID.timelineAnchor(row.threadId, row.id, sessionId);
    const [existing] = await db.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId), isNull(messages.rewindAt)))
      .limit(1);
    if (existing) return false;
    return persistTimelineAnchor({
      threadId: row.threadId,
      deliveryId: row.id,
      sequence: row.sequence,
      sessionId,
      viewerBotId: senderView ? row.senderBotId : row.recipientBotId,
      peerBotId: senderView ? row.recipientBotId : row.senderBotId,
      peerBotName: senderView ? row.recipientName ?? row.recipientBotId : row.senderName ?? row.senderBotId,
      direction: senderView ? 'sent' : 'received',
      deliveryStatus: 'failed',
      preview: row.content,
      createdAt: row.createdAt,
      ownerScope,
    });
  };

  // senderSessionId and the durable Bot link retain the source identity across
  // restarts. A missing local link cannot prove companion ownership either.
  const canRestoreDelivery = async (db: ReturnType<typeof getDbClient>['drizzle'], row: typeof botDirectMessages.$inferSelect): Promise<boolean> => {
    if (row.deliveryStatus === 'failed') return false;
    if (!row.senderSessionId) return !!parseBotPeerAddress(row.senderBotId); // Remote peer, not a deleted local source.
    const [link] = await db.select({ role: botSessionLinks.role }).from(botSessionLinks)
      .where(and(eq(botSessionLinks.sessionId, row.senderSessionId), eq(botSessionLinks.botId, row.senderBotId))).limit(1);
    return isCompanionMessageSource(link?.role);
  };

  const assertRestoredQueuedDelivery = async (sessionId: string, clientId: string): Promise<void> => {
    if (!clientId.startsWith('bot-dm:')) return;
    const owner = deps.captureOwnerScope?.();
    const db = getDbClient().drizzle;
    const [row] = await db.select().from(botDirectMessages)
      .where(and(eq(botDirectMessages.recipientSessionId, sessionId),
        eq(sql`'bot-dm:' || ${botDirectMessages.threadId} || ':' || ${botDirectMessages.id}`, clientId))).limit(1);
    const restorable = row && await canRestoreDelivery(db, row);
    if (!restorable || (owner !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(owner))) {
      throw new AcceptedCallbackDispatchCancelled(new GroupToolAuthorizationError().message);
    }
  };

  /** Finalize a restored queue projection as soon as the recipient persists its user receipt. */
  const acceptRestoredQueuedDelivery = async (sessionId: string, clientId: string): Promise<void> => {
    if (!clientId.startsWith('bot-dm:')) return;
    const owner = deps.captureOwnerScope?.();
    const db = getDbClient().drizzle;
    const [candidate] = await db.select().from(botDirectMessages)
      .where(and(eq(botDirectMessages.recipientSessionId, sessionId),
        eq(sql`'bot-dm:' || ${botDirectMessages.threadId} || ':' || ${botDirectMessages.id}`, clientId))).limit(1);
    if (!candidate) throw new AcceptedCallbackDispatchCancelled('Restored Bot message is unavailable');
    const pairKey = pairLockKey(candidate.senderBotId, candidate.recipientBotId);
    await withPairLock(pairKey, async () => {
      const [row] = await db.select().from(botDirectMessages)
        .where(and(eq(botDirectMessages.id, candidate.id), eq(botDirectMessages.recipientSessionId, sessionId))).limit(1);
      if (!row || !await canRestoreDelivery(db, row)) {
        throw new AcceptedCallbackDispatchCancelled('Restored Bot message is no longer deliverable');
      }
      const receipt = await readRecipientReceipt(db, sessionId, clientId);
      if (!receipt) return; // The next reconciliation can finish if the queue callback raced persistence.
      if (owner !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(owner)) {
        throw new AcceptedCallbackDispatchCancelled('Bot message owner changed');
      }
      const projectionChanged = await persistDeliveryAnchors(row,
        row.senderName ?? row.senderBotId, row.recipientName ?? row.recipientBotId, owner, 'delivered');
      assertProjectionOwner(owner);
      const [updated] = await db.update(botDirectMessages).set({ deliveryStatus: 'delivered' })
        .where(and(eq(botDirectMessages.id, row.id), eq(botDirectMessages.deliveryStatus, 'pending')))
        .returning({ id: botDirectMessages.id });
      if (updated || projectionChanged) {
        deps.onChanged?.({ threadId: row.threadId, participantBotIds: [row.senderBotId, row.recipientBotId] }, owner);
      }
    });
  };

  const readRecipientReceipt = async (
    db: ReturnType<typeof getDbClient>['drizzle'],
    sessionId: string,
    clientId: string,
  ) => {
    const [receipt] = await db.select({ id: messages.id }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.clientId, clientId),
        eq(messages.role, 'user'), isNull(messages.rewindAt)))
      .limit(1);
    return receipt;
  };

  type TimelineAnchorSource = Pick<typeof botDirectMessages.$inferSelect,
    'id' | 'threadId' | 'senderSessionId' | 'recipientSessionId'>;

  const deleteTimelineAnchors = async (
    db: ReturnType<typeof getDbClient>['drizzle'],
    row: TimelineAnchorSource,
    ownerScope: DataOwnerBroadcastScope | undefined,
    includeDeliveryClient = false,
  ): Promise<void> => {
    const anchorClientIds = [row.senderSessionId, row.recipientSessionId]
      .filter((id): id is string => !!id)
      .map((id) => BOT_DIRECT_MESSAGE_CLIENT_ID.timelineAnchor(row.threadId, row.id, id));
    if (anchorClientIds.length === 0) return;
    const existingAnchors = await db.select({ sessionId: messages.sessionId, clientId: messages.clientId })
      .from(messages)
      .where(and(inArray(messages.clientId, anchorClientIds), isNull(messages.rewindAt), ne(messages.role, 'message_tombstone')));
    const clientIds = includeDeliveryClient
      ? [`bot-dm:${row.threadId}:${row.id}`, ...anchorClientIds]
      : anchorClientIds;
    await db.delete(messages).where(and(inArray(messages.clientId, clientIds), isNull(messages.rewindAt),
      ne(messages.role, 'message_tombstone')));
    for (const anchor of existingAnchors) {
      assertProjectionOwner(ownerScope);
      broadcastMessageDeleted({
        sessionId: anchor.sessionId,
        clientId: anchor.clientId,
        clientIds: [anchor.clientId],
      }, ownerScope);
    }
  };

  /** Group-originated deliveries may outlive the first read of the DM timeline. */
  const runtimeAuthorizedQueuedDeliveries = new Set<string>();
  // A reservation exists before dispatch can acquire the recipient's send lock.
  // Recovery must leave it alone until dispatch has either queued or settled it.
  const inFlightLocalDeliveries = new Set<string>();

  /** Reconcile receipts after restart without replaying uncertain model/tool work. */
  let restoreFlight: Promise<void> | null = null;
  const restore = async (): Promise<void> => {
    if (restoreFlight) return restoreFlight;
    restoreFlight = reconcilePendingDeliveries();
    try {
      await restoreFlight;
    } finally {
      restoreFlight = null;
    }
  };

  const reconcilePendingDeliveries = async (threadId?: string): Promise<void> => {
    const owner = deps.captureOwnerScope?.();
    const assertOwner = () => {
      if (owner !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(owner)) {
        throw new Error('owner changed during Bot message recovery');
      }
    };
    const db = getDbClient().drizzle;
    const pending = await db.select().from(botDirectMessages)
      .where(and(eq(botDirectMessages.deliveryStatus, 'pending'),
        threadId ? eq(botDirectMessages.threadId, threadId) : undefined));
    for (const candidate of pending) {
      assertOwner();
      const pairKey = pairLockKey(candidate.senderBotId, candidate.recipientBotId);
      await withPairLock(pairKey, async () => {
        assertOwner();
        const [row] = await db.select().from(botDirectMessages)
          .where(and(eq(botDirectMessages.id, candidate.id), eq(botDirectMessages.deliveryStatus, 'pending')))
          .limit(1);
        if (!row || inFlightLocalDeliveries.has(row.id)) return;
        // An outbound remote timeout is uncertain. Never refund its budget or replay
        // it based on the absence of a receipt in this device's local database.
        if (parseBotPeerAddress(row.recipientBotId)) return;
        const clientId = `bot-dm:${row.threadId}:${row.id}`;
        const runtimeAuthorized = runtimeAuthorizedQueuedDeliveries.has(row.id);
        const restorable = runtimeAuthorized || await canRestoreDelivery(db, row);
        if (!restorable && row.recipientSessionId) {
          assertOwner();
          await deps.discardQueuedDelivery?.(row.recipientSessionId, clientId, assertOwner);
        }
        let receipt = row.recipientSessionId
          ? await readRecipientReceipt(db, row.recipientSessionId, clientId) : undefined;
        const queued = restorable && !receipt && row.recipientSessionId && deps.hasQueuedDelivery
          ? await deps.hasQueuedDelivery(row.recipientSessionId, clientId) : false;
        assertOwner();
        if (!receipt && !queued) {
          if (row.recipientSessionId) {
            // A user row can commit after the first receipt read but before the
            // tombstone's unique-key insert. Recheck after that serialization
            // point so the receipt wins over an undelivered settlement.
            await deps.sealDiscardedDelivery?.(row.recipientSessionId, clientId);
            assertOwner();
            receipt = await readRecipientReceipt(db, row.recipientSessionId, clientId);
          }
          if (!receipt) {
            // Never delete the tombstone itself: it is the durable replay fence.
            await deleteTimelineAnchors(db, row, owner, true);
          }
        }
        let projectionChanged = false;
        if (receipt || queued) {
          const names = await db.select({ id: botProfiles.id, name: botProfiles.displayName }).from(botProfiles)
            .where(inArray(botProfiles.id, [row.senderBotId, row.recipientBotId]));
          assertOwner();
          projectionChanged = await persistDeliveryAnchors(row,
            names.find((item) => item.id === row.senderBotId)?.name ?? row.senderName ?? row.senderBotId,
            names.find((item) => item.id === row.recipientBotId)?.name ?? row.recipientName ?? row.recipientBotId,
            owner, receipt ? 'delivered' : 'queued');
        }
        const [thread] = await db.select().from(botDirectMessageThreads)
          .where(eq(botDirectMessageThreads.id, row.threadId)).limit(1);
        if (thread) {
          const live = await db.select({ id: botDirectMessages.id }).from(botDirectMessages)
            .where(and(eq(botDirectMessages.threadId, row.threadId), ne(botDirectMessages.deliveryStatus, 'failed')));
          const messageCount = live.filter((item) => receipt || queued || item.id !== row.id).length;
          const hasReplacement = thread.closeReason === 'message-limit' && messageCount < thread.maxMessages
            ? await hasOtherActiveThreadForPair(db, thread.id, thread.botAId, thread.botBId)
            : false;
          assertOwner();
          await db.update(botDirectMessageThreads).set({
            messageCount,
            ...(thread.closeReason === 'message-limit' && messageCount < thread.maxMessages && !hasReplacement
              ? { status: 'active' as const, closeReason: null, blockedUntil: null, closedAt: null } : {}),
          }).where(eq(botDirectMessageThreads.id, row.threadId));
        }
        assertOwner();
        // Finish last: a crash while repairing anchors/counts leaves a pending row
        // that the next restore can reconcile again without replaying the delivery.
        if (!receipt && !queued) {
          projectionChanged = await persistFailedTimelineAnchor(db, row, owner);
          runtimeAuthorizedQueuedDeliveries.delete(row.id);
        }
        await db.update(botDirectMessages).set({ deliveryStatus: receipt ? 'delivered' : queued ? 'pending' : 'failed' })
          .where(and(eq(botDirectMessages.id, row.id), eq(botDirectMessages.deliveryStatus, 'pending')));
        assertOwner();
        if (projectionChanged || receipt || !queued) {
          deps.onChanged?.({ threadId: row.threadId, participantBotIds: [row.senderBotId, row.recipientBotId] }, owner);
        }
      });
    }
  };

  /** Settle a local Bot DM that the durable queue discarded before dispatch. */
  const settleDiscardedQueuedDelivery = async (sessionId: string, clientId: string): Promise<boolean> => {
    if (!clientId.startsWith('bot-dm:')) return false;
    const owner = deps.captureOwnerScope?.();
    const db = getDbClient().drizzle;
    const assertOwner = () => assertProjectionOwner(owner);
    const [candidate] = await db.select().from(botDirectMessages)
      .where(and(eq(botDirectMessages.recipientSessionId, sessionId),
        eq(sql`'bot-dm:' || ${botDirectMessages.threadId} || ':' || ${botDirectMessages.id}`, clientId))).limit(1);
    if (!candidate) return false;
    const pairKey = pairLockKey(candidate.senderBotId, candidate.recipientBotId);
    return withPairLock(pairKey, async () => {
      assertOwner();
      const [row] = await db.select().from(botDirectMessages)
        .where(and(eq(botDirectMessages.id, candidate.id), eq(botDirectMessages.recipientSessionId, sessionId),
          inArray(botDirectMessages.deliveryStatus, ['pending', 'delivered']))).limit(1);
      if (!row) return false;

      let receipt = await readRecipientReceipt(db, sessionId, clientId);
      assertOwner();
      if (!receipt && deps.hasQueuedDelivery && await deps.hasQueuedDelivery(sessionId, clientId)) {
        assertOwner();
        return false;
      }

      if (!receipt && row.deliveryStatus === 'delivered') {
        // A restored queue may have been provisionally reconciled as delivered.
        // Reopen it before projection/count writes so a crash leaves a pending
        // row that the next startup restore can finish reconciling.
        const [reopened] = await db.update(botDirectMessages).set({ deliveryStatus: 'pending' })
          .where(and(eq(botDirectMessages.id, row.id), eq(botDirectMessages.deliveryStatus, 'delivered')))
          .returning({ id: botDirectMessages.id });
        if (!reopened) return false;
      }

      if (!receipt) {
        // The queue snapshot is a separate durable store. Seal its clientId before
        // committing failure so an older snapshot cannot resurrect this delivery.
        await deps.sealDiscardedDelivery?.(sessionId, clientId);
        assertOwner();
        // The in-flight recipient persistence may have won the unique-key race
        // before the tombstone. Its valid user row is the authoritative receipt.
        receipt = await readRecipientReceipt(db, sessionId, clientId);
      }

      if (receipt) {
        await persistDeliveryAnchors(row, row.senderName ?? row.senderBotId, row.recipientName ?? row.recipientBotId, owner);
      } else {
        await deleteTimelineAnchors(db, row, owner);
      }

      const [thread] = await db.select().from(botDirectMessageThreads)
        .where(eq(botDirectMessageThreads.id, row.threadId)).limit(1);
      if (thread) {
        const live = await db.select({ id: botDirectMessages.id }).from(botDirectMessages)
          .where(and(eq(botDirectMessages.threadId, row.threadId), ne(botDirectMessages.deliveryStatus, 'failed')));
        const messageCount = live.filter((item) => receipt || item.id !== row.id).length;
        const hasReplacement = thread.closeReason === 'message-limit' && messageCount < thread.maxMessages
          ? await hasNewerThreadForPair(db, thread.id, thread.createdAt, thread.botAId, thread.botBId)
          : false;
        await db.update(botDirectMessageThreads).set({
          messageCount,
          ...(thread.closeReason === 'message-limit' && messageCount < thread.maxMessages && !hasReplacement
            ? { status: 'active' as const, closeReason: null, blockedUntil: null, closedAt: null } : {}),
        }).where(eq(botDirectMessageThreads.id, row.threadId));
      }

      if (!receipt) await persistFailedTimelineAnchor(db, row, owner);
      assertOwner();
      const [settled] = await db.update(botDirectMessages)
        .set({ deliveryStatus: receipt ? 'delivered' : 'failed' })
        .where(and(eq(botDirectMessages.id, row.id),
          inArray(botDirectMessages.deliveryStatus, ['pending', 'delivered'])))
        .returning({ id: botDirectMessages.id });
      if (!settled) return false;
      deps.onChanged?.({ threadId: row.threadId, participantBotIds: [row.senderBotId, row.recipientBotId] }, owner);
      return true;
    });
  };

  const getThread = async (
    threadId: string,
    viewerBotId: string,
  ): Promise<BotDirectMessageThreadResult> => {
    const db = getDbClient().drizzle;
    const [initialThread] = await db.select().from(botDirectMessageThreads)
      .where(eq(botDirectMessageThreads.id, threadId)).limit(1);
    if (!initialThread || (initialThread.botAId !== viewerBotId && initialThread.botBId !== viewerBotId)) {
      return { ok: false, errorCode: 'NOT_FOUND', message: '找不到这条伙伴对话' };
    }
    // Reading one thread must not depend on writes for unrelated pending messages.
    if (deps.hasQueuedDelivery) await reconcilePendingDeliveries(threadId);
    const [thread] = await db
      .select()
      .from(botDirectMessageThreads)
      .where(eq(botDirectMessageThreads.id, threadId))
      .limit(1);
    if (!thread || (thread.botAId !== viewerBotId && thread.botBId !== viewerBotId)) {
      return { ok: false, errorCode: 'NOT_FOUND', message: '找不到这条伙伴对话' };
    }
    const [profiles, rows] = await Promise.all([
      db.select({ id: botProfiles.id, name: botProfiles.displayName }).from(botProfiles),
      db
        .select()
        .from(botDirectMessages)
        .where(eq(botDirectMessages.threadId, threadId))
        .orderBy(asc(botDirectMessages.sequence)),
    ]);
    const nameOf = (botId: string): string =>
      profiles.find((profile) => profile.id === botId)?.name
      ?? rows.find((row) => row.senderBotId === botId)?.senderName
      ?? rows.find((row) => row.recipientBotId === botId)?.recipientName ?? botId;
    const expired = thread.status === 'active' && thread.expiresAt <= now();
    const queuedRows = await Promise.all(rows.map(async (row) => [row.id, await isQueueOwnedPending(row)] as const));
    const queuedRowIds = new Set(queuedRows.filter(([, queued]) => queued).map(([id]) => id));
    const visibleRows = rows.filter((row) => row.deliveryStatus === 'delivered'
      || queuedRowIds.has(row.id)
      || (row.deliveryStatus === 'failed' && (row.senderBotId === viewerBotId
        || (!row.senderSessionId && row.recipientBotId === viewerBotId))));
    const view: BotDirectMessageThreadView = {
      id: thread.id,
      botAId: thread.botAId,
      botAName: nameOf(thread.botAId),
      botBId: thread.botBId,
      botBName: nameOf(thread.botBId),
      status: expired ? 'closed' : thread.status,
      closeReason: expired ? 'idle-timeout' : thread.closeReason,
      messageCount: rows.filter((row) => row.deliveryStatus === 'delivered' || queuedRowIds.has(row.id)).length,
      maxMessages: thread.maxMessages,
      createdAt: thread.createdAt,
      updatedAt: thread.updatedAt,
      closedAt: expired ? thread.expiresAt : thread.closedAt,
      messages: visibleRows.map((row) => ({
        id: row.id,
        sequence: row.sequence,
        deliveryStatus: queuedRowIds.has(row.id) ? 'queued' : row.deliveryStatus as 'delivered' | 'failed',
        senderBotId: row.senderBotId,
        senderBotName: nameOf(row.senderBotId),
        recipientBotId: row.recipientBotId,
        recipientBotName: nameOf(row.recipientBotId),
        content: row.content,
        createdAt: row.createdAt,
      })),
    };
    return { ok: true, thread: view };
  };

  const sendMessage = async (input: {
    callerSessionId: string;
    targetBotId: string;
    message: string;
  }, remoteSender?: { id: string; name: string; messageId: string; requestSource?: ForwardedRequestSource }): Promise<BotDirectMessageResult> => {
    const ownerScope = deps.captureOwnerScope?.();
    const ownerIsCurrent = (): boolean =>
      ownerScope === undefined || !deps.isOwnerScopeCurrent || deps.isOwnerScopeCurrent(ownerScope);
    const rawMessage = input.message.trim();
    if (!rawMessage || rawMessage.length > (remoteSender ? 200_000 : MAX_MESSAGE_CHARS)) {
      return failed('INVALID_ARGS', `message 必须为 1-${MAX_MESSAGE_CHARS} 个字符`);
    }

    const captured: CapturedAgentRequest = remoteSender ? { message: rawMessage,
      autoReviewUserText: { kind: 'agent-request',
        ...(remoteSender.requestSource ? { request: remoteSender.requestSource } : {}) } }
      : await deps.captureRequest?.(input.callerSessionId, rawMessage)
        ?? { message: rawMessage, autoReviewUserText: { kind: 'agent-request' } };
    // No original words means a normal peer message, including on older peers
    // whose optional requestSource validator requires a quotation envelope.
    if (captured.autoReviewUserText.request?.userText === null)
      captured.autoReviewUserText = { kind: 'agent-request' };
    const message = captured.message;

    const caller = remoteSender ? {
      botId: remoteSender.id, botName: remoteSender.name, sessionSource: 'bot',
      sessionStatus: 'active', botStatus: 'active', role: 'canonical', linkArchivedAt: null,
    } : await loadCaller(input.callerSessionId);
    if (!ownerIsCurrent()) return failed('OWNER_CHANGED', '账号已经切换，本次伙伴消息未发送');
    if (!caller || caller.sessionSource !== 'bot') {
      return failed('NOT_A_BOT_SESSION', '当前任务不属于任何伙伴');
    }
    if (caller.sessionStatus !== 'active' || caller.botStatus !== 'active') {
      return failed('BOT_SESSION_INACTIVE', '当前 Bot 主任务已暂停、归档或删除');
    }
    const groupAuthority = caller.role === 'group'
      ? await authorizeGroupTool(input.callerSessionId, caller.botId, 'owner-action') : null;
    if ((!groupAuthority && !isCompanionMessageSource(caller.role)) || caller.linkArchivedAt !== null) {
      return failed('NOT_CANONICAL_BOT_SESSION', 'send_to_agent 只能从伙伴主任务发送');
    }
    if (caller.botId === input.targetBotId) {
      return failed('SELF_MESSAGE', '不能给当前伙伴自己发送消息');
    }

    const remoteTarget = parseBotPeerAddress(input.targetBotId);
    if (groupAuthority && remoteTarget) return failed('PERMISSION_DENIED', t('groupTools.localPeersOnly'));
    if (remoteTarget && remoteSender) return failed('INVALID_ARGS', 'Remote forwarding is not supported');
    let targetProfile: { name: string; status: string; hiddenAt?: number | null } | undefined;
    let bridgeSessionId: string | undefined;
    if (remoteTarget) {
      if (!deps.transport?.selfDeviceId()) return failed('DEVICE_LINK_NOT_CONNECTED', 'Device link is not connected');
      try {
        const target = await deps.transport.resolve(input.targetBotId);
        bridgeSessionId = target.bridgeSessionId;
        targetProfile = { name: target.name, status: 'active' };
      } catch (error) {
        return transportFailure(error);
      }
    } else targetProfile = await loadTargetProfile(input.targetBotId);
    if (!ownerIsCurrent()) return failed('OWNER_CHANGED', '账号已经切换，本次伙伴消息未发送');
    if (!targetProfile) {
      return failed('TARGET_BOT_NOT_FOUND', '找不到目标 Bot', true, groupAuthority?.refresh);
    }
    if (remoteSender && targetProfile.hiddenAt) return failed('NOT_FOUND', 'Remote teammate is unavailable');
    if (targetProfile.status !== 'active') {
      return failed('TARGET_BOT_INACTIVE', '目标 Bot 已暂停或归档', true, groupAuthority?.refresh);
    }

    // Resolve on every use so a missing/deleted canonical task can be repaired
    // before the message is persisted or queued against a Session id.
    let targetSessionId: string | null = null;
    if (!remoteTarget && deps.ensureCanonicalSession) {
      const ensured = groupAuthority
        ? await deps.ensureCanonicalSession(input.targetBotId, groupAuthority.refresh).finally(groupAuthority.refresh)
        : await deps.ensureCanonicalSession(input.targetBotId);
      if (!ownerIsCurrent()) return failed('OWNER_CHANGED', '账号已经切换，本次伙伴消息未发送');
      if (ensured.ok) targetSessionId = ensured.sessionId;
      else return failed(ensured.errorCode, ensured.message, true, groupAuthority?.refresh);
    }
    if (!remoteTarget && !targetSessionId) {
      const target = await loadTargetCanonicalSession(input.targetBotId);
      targetSessionId = target?.sessionId ?? null;
    }
    if (!remoteTarget && !targetSessionId) {
      return failed('TARGET_CANONICAL_UNAVAILABLE', '目标 Bot 没有可用的主任务', true, groupAuthority?.refresh);
    }

    const [botAId, botBId] = pairOf(caller.botId, input.targetBotId);
    const pairKey = pairLockKey(botAId, botBId);
    const outcome = await withBotProfileLocks([botAId, botBId], async () => {
      const reserved = await withPairLock(pairKey, async (): Promise<BotDirectMessageResult | (() => Promise<BotDirectMessageResult>)> => {
      if (!ownerIsCurrent()) return failed('OWNER_CHANGED', '账号已经切换，本次伙伴消息未发送');
      // Admission above may precede a queued delete/pause. Re-read after obtaining
      // both lifecycle locks, before creating any shared thread or message row.
      const currentCaller = remoteSender ? caller : await loadCaller(input.callerSessionId);
      await groupAuthority?.refresh();
      if (!currentCaller || currentCaller.botId !== caller.botId || currentCaller.sessionSource !== 'bot'
        || currentCaller.sessionStatus !== 'active' || currentCaller.botStatus !== 'active'
        || currentCaller.role !== caller.role || currentCaller.linkArchivedAt !== null) {
        return failed('BOT_SESSION_INACTIVE', '当前 Bot 主任务已暂停、归档或删除');
      }
      const currentTarget = remoteTarget ? targetProfile : await loadTargetProfile(input.targetBotId);
      await groupAuthority?.refresh();
      if (!currentTarget || currentTarget.status !== 'active' || (remoteSender && currentTarget.hiddenAt)) {
        return failed('TARGET_BOT_INACTIVE', '目标 Bot 已暂停或归档', true, groupAuthority?.refresh);
      }
      if (!ownerIsCurrent()) return failed('OWNER_CHANGED', '账号已经切换，本次伙伴消息未发送');
      const db = getDbClient().drizzle;
      if (remoteSender) {
        const [existing] = await db.select().from(botDirectMessages)
          .where(eq(botDirectMessages.id, remoteSender.messageId)).limit(1);
        if (existing) {
          if (existing.senderBotId !== caller.botId || existing.recipientBotId !== input.targetBotId
            || existing.content !== message) return failed('INVALID_ARGS', 'Message identity conflict');
          // A retry may inspect the durable queue ownership but cannot dispatch twice.
          if (existing.deliveryStatus !== 'delivered' && !await isQueueOwnedPending(existing)) return {
            ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Delivery is unconfirmed; do not resend', messageId: existing.id,
          };
          const [thread] = await db.select().from(botDirectMessageThreads)
            .where(eq(botDirectMessageThreads.id, existing.threadId)).limit(1);
          return { ok: true, targetBotId: input.targetBotId, targetBotName: targetProfile.name,
            targetSessionId: existing.recipientSessionId ?? '', wakeKind: 'queued', threadId: existing.threadId,
            messageCount: thread?.messageCount ?? 0, remainingMessages: 0, conversationEnded: thread?.status === 'closed',
            messageId: existing.id, accepted: true, delivered: false };
        }
      }
      const sentAt = now();
      const activeThreads = await db
        .select()
        .from(botDirectMessageThreads)
        .where(
          and(
            eq(botDirectMessageThreads.botAId, botAId),
            eq(botDirectMessageThreads.botBId, botBId),
            eq(botDirectMessageThreads.status, 'active'),
          ),
        )
        .limit(1);
      await groupAuthority?.refresh();
      let thread: typeof botDirectMessageThreads.$inferSelect | undefined = activeThreads[0];

      if (thread && thread.expiresAt <= sentAt) {
        await db
          .update(botDirectMessageThreads)
          .set({
            status: 'closed',
            closeReason: 'idle-timeout',
            closedAt: sentAt,
            updatedAt: sentAt,
          })
          .where(eq(botDirectMessageThreads.id, thread.id));
        thread = undefined;
      }

      if (!thread) {
        const [latest] = await db
          .select()
          .from(botDirectMessageThreads)
          .where(
            and(
              eq(botDirectMessageThreads.botAId, botAId),
              eq(botDirectMessageThreads.botBId, botBId),
            ),
          )
          .orderBy(desc(botDirectMessageThreads.updatedAt))
          .limit(1);
        await groupAuthority?.refresh();
        if (
          latest?.closeReason === 'message-limit' &&
          latest.blockedUntil !== null &&
          latest.blockedUntil > sentAt
        ) {
          return failed(
            'CONVERSATION_LIMIT_REACHED',
            '这轮伙伴对话已达到往来上限，请先回到各自主任务整理结果，稍后再开启新一轮。',
          );
        }
        const threadId = createId();
        await db.insert(botDirectMessageThreads).values({
          id: threadId,
          botAId,
          botBId,
          status: 'active',
          closeReason: null,
          messageCount: 0,
          maxMessages: MAX_MESSAGES_PER_THREAD,
          expiresAt: sentAt + THREAD_IDLE_TIMEOUT_MS,
          blockedUntil: null,
          createdAt: sentAt,
          updatedAt: sentAt,
          closedAt: null,
        });
        [thread] = await db
          .select()
          .from(botDirectMessageThreads)
          .where(eq(botDirectMessageThreads.id, threadId))
          .limit(1);
      }
      await groupAuthority?.refresh();
      if (!thread) return failed('INTERNAL', '伙伴对话未能建立');

      // A previous process may have stopped between reserving a delivery and
      // updating the thread counter. Re-derive the small bounded count so one
      // partial write can never wedge the pair forever or reopen extra budget.
      const reservations = await db
        .select({
          deliveryStatus: botDirectMessages.deliveryStatus,
          sequence: botDirectMessages.sequence,
        })
        .from(botDirectMessages)
        .where(eq(botDirectMessages.threadId, thread.id));
      await groupAuthority?.refresh();
      const reservedCount = reservations.filter((row) => row.deliveryStatus !== 'failed').length;
      if (reservedCount !== thread.messageCount) {
        await db
          .update(botDirectMessageThreads)
          .set({ messageCount: reservedCount })
          .where(eq(botDirectMessageThreads.id, thread.id));
        thread = { ...thread, messageCount: reservedCount };
      }
      await groupAuthority?.refresh();
      if (thread.messageCount >= thread.maxMessages - (bridgeSessionId ? 1 : 0)) {
        return failed('CONVERSATION_LIMIT_REACHED', '这轮伙伴对话已达到往来上限，请先回到各自主任务整理结果。');
      }

      const recent = await db
        .select({ senderBotId: botDirectMessages.senderBotId })
        .from(botDirectMessages)
        .where(
          and(
            eq(botDirectMessages.threadId, thread.id),
            ne(botDirectMessages.deliveryStatus, 'failed'),
          ),
        )
        .orderBy(desc(botDirectMessages.sequence))
        .limit(2);
      await groupAuthority?.refresh();
      if (recent.length === 2 && recent.every((row) => row.senderBotId === caller.botId)) {
        return failed('WAIT_FOR_PEER', '已连续发出 2 条消息，请等待对方回应后再继续。');
      }

      const senderName = trustedHeaderLabel(caller.botName, MAX_SENDER_NAME_CHARS);
      const senderId = trustedHeaderLabel(caller.botId, MAX_SENDER_ID_CHARS);
      const envelope = [
        `[Direct message from Cindy Bot "${senderName}" (${senderId})]`,
        ...(groupAuthority ? [
          `[Group source: ${trustedHeaderLabel(groupAuthority.sourceGroup?.name ?? '', MAX_SENDER_NAME_CHARS)} (${trustedHeaderLabel(groupAuthority.sourceGroup?.groupId ?? '', MAX_SENDER_ID_CHARS)}); lane: ${trustedHeaderLabel(input.callerSessionId, MAX_SENDER_ID_CHARS)}]`,
          'Replies go to the sender teammate\'s private chat with its owner. They are not delivered to the group lane. Retain this group source when replying.',
        ] : []),
        message,
      ].join('\n\n');
      const deliveryId = remoteSender?.messageId ?? createId();
      const nextCount = thread.messageCount + 1;
      // Failed deliveries release budget but retain their audit row. Sequence
      // is a durable ordering key, so it must never reuse a failed row's value.
      const nextSequence = reservations.reduce((last, row) => Math.max(last, row.sequence), 0) + 1;
      const ended = nextCount >= thread.maxMessages;

      // Reserve budget before enqueueing. Pending rows count against the hard
      // loop limit, so a busy target cannot accumulate an unbounded hidden queue.
      await db.insert(botDirectMessages).values({
        id: deliveryId,
        threadId: thread.id,
        sequence: nextSequence,
        senderBotId: caller.botId,
        recipientBotId: input.targetBotId,
        senderSessionId: remoteSender ? null : input.callerSessionId,
        recipientSessionId: targetSessionId,
        deliveryStatus: 'pending',
        senderName: caller.botName, recipientName: targetProfile.name, bridgeSessionId: bridgeSessionId ?? null,
        content: message,
        createdAt: sentAt,
      });
      try {
        await groupAuthority?.refresh();
        await db
          .update(botDirectMessageThreads)
          .set({
            messageCount: nextCount,
            updatedAt: sentAt,
            expiresAt: sentAt + THREAD_IDLE_TIMEOUT_MS,
            ...(ended
              ? {
                  status: 'closed' as const,
                  closeReason: 'message-limit' as const,
                  blockedUntil: sentAt + LIMIT_COOLDOWN_MS,
                  closedAt: sentAt,
                }
              : {}),
          })
          .where(eq(botDirectMessageThreads.id, thread.id));
      } catch (error) {
        await db
          .update(botDirectMessages)
          .set({ deliveryStatus: 'failed' })
          .where(eq(botDirectMessages.id, deliveryId))
          .catch(() => undefined);
        throw error;
      }

      let accepted = false;
      const rollbackReservation = async (detachedKnownRejection = false) => {
        // `db` was captured before reservation and is bound to that owner's database
        // (both the worker proxy and in-process Drizzle handle). A known rejection
        // may clean up that handle after logout, but must never reacquire the current
        // client's database. A disposed handle fails closed; no new-owner broadcast.
        if (!detachedKnownRejection && !ownerIsCurrent()) return;
        if (accepted) return;
        if (!remoteTarget && targetSessionId) {
          // Accepted callbacks can fail after the recipient's user row committed
          // (for example, a transient receipt read error). That durable row wins
          // over rollback and must retain its budget and delivered projections.
          const receipt = await readRecipientReceipt(db, targetSessionId, `bot-dm:${thread.id}:${deliveryId}`);
          if (receipt) {
            await persistDeliveryAnchors({
              id: deliveryId, threadId: thread.id, sequence: nextSequence,
              senderBotId: caller.botId, recipientBotId: input.targetBotId,
              senderSessionId: remoteSender ? null : input.callerSessionId, recipientSessionId: targetSessionId,
              senderName: caller.botName, recipientName: targetProfile.name, bridgeSessionId: bridgeSessionId ?? null,
              content: message, deliveryStatus: 'delivered', createdAt: sentAt,
            }, caller.botName, targetProfile.name, ownerScope);
            await db.update(botDirectMessages).set({ deliveryStatus: 'delivered' })
              .where(and(eq(botDirectMessages.id, deliveryId),
                inArray(botDirectMessages.deliveryStatus, ['pending', 'delivered'])));
            accepted = true;
            runtimeAuthorizedQueuedDeliveries.delete(deliveryId);
            deps.onChanged?.({ threadId: thread.id, participantBotIds: [botAId, botBId] }, ownerScope);
            return;
          }
        }
        await db
          .update(botDirectMessages)
          .set({ deliveryStatus: 'failed' })
          .where(eq(botDirectMessages.id, deliveryId));
        runtimeAuthorizedQueuedDeliveries.delete(deliveryId);
        // `onAccepted` writes one anchor per canonical timeline. If its second
        // write (or the final delivery-status update) fails, remove any partial
        // projection so neither Bot sees a conversation entry that never
        // became an accepted delivery.
        await deleteTimelineAnchors(db, {
          id: deliveryId,
          threadId: thread.id,
          senderSessionId: remoteTarget ? null : input.callerSessionId,
          recipientSessionId: targetSessionId,
        }, ownerScope).catch(() => undefined);
        const liveReservations = await db
          .select({ id: botDirectMessages.id })
          .from(botDirectMessages)
          .where(
            and(
              eq(botDirectMessages.threadId, thread.id),
              ne(botDirectMessages.deliveryStatus, 'failed'),
            ),
          );
        const liveCount = liveReservations.length;
        // A reverse send may have reached the limit while this remote request
        // awaited its receipt outside the pair lock. Re-read under the lock so
        // rollback releases that closure without reopening a different one.
        const [currentThread] = await db.select().from(botDirectMessageThreads)
          .where(eq(botDirectMessageThreads.id, thread.id)).limit(1);
        await db
          .update(botDirectMessageThreads)
          .set({
            messageCount: liveCount,
            ...(currentThread?.closeReason === 'message-limit' && liveCount < currentThread.maxMessages
              ? {
                  status: 'active' as const,
                  closeReason: null,
                  blockedUntil: null,
                  closedAt: null,
                }
              : {}),
          })
          .where(eq(botDirectMessageThreads.id, thread.id));
      };

      const onAccepted = async () => {
        await groupAuthority?.refresh();
        if (!ownerIsCurrent()) throw new Error('owner changed before Bot message acceptance');
        if (!remoteTarget) {
          const receipt = targetSessionId
            ? await readRecipientReceipt(db, targetSessionId, `bot-dm:${thread.id}:${deliveryId}`)
            : undefined;
          if (!receipt) {
            // The local queue callback is reached only after the recipient's user
            // row is durable. If cancellation won, don't publish or dispatch it.
            throw new AcceptedCallbackDispatchCancelled('Bot message was cancelled before recipient persistence');
          }
        }
        await persistDeliveryAnchors({
          id: deliveryId, threadId: thread.id, sequence: nextSequence,
          senderBotId: caller.botId, recipientBotId: input.targetBotId,
          senderSessionId: remoteSender ? null : input.callerSessionId, recipientSessionId: targetSessionId,
          senderName: caller.botName, recipientName: targetProfile.name, bridgeSessionId: bridgeSessionId ?? null,
          content: message, deliveryStatus: 'delivered', createdAt: sentAt,
        }, caller.botName, targetProfile.name, ownerScope);
        await db.update(botDirectMessages).set({ deliveryStatus: 'delivered' })
          .where(and(eq(botDirectMessages.id, deliveryId), eq(botDirectMessages.deliveryStatus, 'pending')));
        accepted = true;
        runtimeAuthorizedQueuedDeliveries.delete(deliveryId);
        deps.onChanged?.({ threadId: thread.id, participantBotIds: [botAId, botBId] }, ownerScope);
      };
      if (remoteTarget) return async (): Promise<BotDirectMessageResult> => {
        // Preserve pending state when the response is lost: the peer may already be
        // running tools. Transport writes are never automatically replayed.
        try {
          const result = await deps.transport!.send({ targetId: input.targetBotId,
            senderBotId: caller.botId, senderName: caller.botName, message, messageId: deliveryId, bridgeSessionId, requestSource: captured.autoReviewUserText.request }, () => {
            if (!ownerIsCurrent()) throw new Error('[OWNER_CHANGED] Account changed');
          });
          if (!result.ok && result.errorCode !== 'DELIVERY_UNKNOWN') {
            // Preserve a definite pre-send/rejection result even if the owner changed.
            // If its old handle has already closed, retain the conservative reservation
            // until the existing thread expiry; never write through a new owner's client.
            await withPairLock(pairKey, () => rollbackReservation(true)).catch(() => undefined);
            return { ...result, messageId: deliveryId };
          }
          if (!ownerIsCurrent()) return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Account changed before receipt', messageId: deliveryId };
          if (!result.ok) return { ...result, messageId: deliveryId };
          await withPairLock(pairKey, onAccepted);
          return { ...result, targetBotId: input.targetBotId, targetBotName: targetProfile.name,
            targetSessionId: '', threadId: thread.id, messageId: deliveryId,
            messageCount: nextCount, remainingMessages: Math.max(0, thread.maxMessages - nextCount), conversationEnded: ended };
        } catch {
          return { ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'Remote acceptance is unconfirmed. Do not resend automatically.', messageId: deliveryId };
        }
      };
      // Release the pair and profile locks before waiting for the recipient's
      // send lock. Restored acceptance takes those locks in the opposite order.
      inFlightLocalDeliveries.add(deliveryId);
      return async (): Promise<BotDirectMessageResult> => {
      try {
              let dispatched: DispatchResult;
              {
                if (groupAuthority) runtimeAuthorizedQueuedDeliveries.add(deliveryId);
                try {
                  dispatched = await deps.dispatch({
                    targetSessionId: targetSessionId!, message: envelope, autoReviewUserText: captured.autoReviewUserText,
                    ...(groupAuthority ? { dispatcherSessionId: input.callerSessionId } : {}),
                    // Group routing details belong only to the agent wire. Shared
                    // history and queue projections can expose the persisted body.
                    persistedContent: `${UI_ACTION_TRIGGER_PREFIX}${groupAuthority ? message : envelope}`,
                    clientId: `bot-dm:${thread.id}:${deliveryId}`,
                    durableDelivery: true,
                    onAccepted: () => withPairLock(pairKey, onAccepted),
                    onAcceptedRollback: () => withPairLock(pairKey, () => rollbackReservation()),
                  });
                } catch (error) {
                  await withPairLock(pairKey, () => rollbackReservation()).catch(() => undefined);
                  const [settled] = await db.select({ deliveryStatus: botDirectMessages.deliveryStatus })
                    .from(botDirectMessages).where(eq(botDirectMessages.id, deliveryId)).limit(1);
                  if (settled?.deliveryStatus === 'delivered') {
                    // The receiver's durable user row is authoritative even if repairing
                    // its timeline projection initially failed. Do not report a rejection
                    // after rollback repaired the accepted delivery.
                    return {
                      ok: true,
                      targetBotId: input.targetBotId,
                      targetBotName: targetProfile.name,
                      targetSessionId: targetSessionId!,
                      wakeKind: 'unknown' as const,
                      threadId: thread.id,
                      messageCount: nextCount,
                      remainingMessages: Math.max(0, thread.maxMessages - nextCount),
                      conversationEnded: ended,
                      messageId: deliveryId,
                      accepted: true as const,
                      delivered: true,
                    };
                  }
                  return failed('DELIVERY_NOT_ACCEPTED', error instanceof Error ? error.message : String(error), true, groupAuthority?.refresh);
                }
                if (!dispatched.ok) {
                  await withPairLock(pairKey, () => rollbackReservation()).catch(() => undefined);
                  return failed(dispatched.errorCode, dispatched.message, true, groupAuthority?.refresh);
                }
                if (dispatched.wakeKind !== 'queued') runtimeAuthorizedQueuedDeliveries.delete(deliveryId);
              }

              return {
                ok: true,
                targetBotId: input.targetBotId,
                targetBotName: targetProfile.name,
                targetSessionId: dispatched.targetSessionId,
                wakeKind: dispatched.wakeKind,
                threadId: thread.id,
                messageCount: nextCount,
                remainingMessages: Math.max(0, thread.maxMessages - nextCount),
                conversationEnded: ended,
                messageId: deliveryId, accepted: true,
                delivered: dispatched.wakeKind !== 'queued',
              };
      } finally {
        inFlightLocalDeliveries.delete(deliveryId);
      }
      };
      });
      // Keep profile lifecycle locks through local dispatch, while allowing
      // restored callbacks to acquire the pair lock. Remote I/O stays outside.
      return typeof reserved === 'function' && !remoteTarget ? reserved() : reserved;
    });
    return typeof outcome === 'function' ? outcome() : outcome;
  };

  const messageAgent = async (input: { callerSessionId: string; targetBotId: string; message: string }) => {
    const peer = parseBotPeerAddress(input.targetBotId);
    // Addresses copied back onto their own device still resolve to the local profile.
    try {
      return await sendMessage(peer && peer.deviceId === deps.transport?.selfDeviceId()
        ? { ...input, targetBotId: peer.botId } : input);
    } catch (error) {
      if (error instanceof GroupToolAuthorizationError) return failed(error.code, error.message);
      throw error;
    }
  };
  const receiveRemote = async (input: { controllerDeviceId: string; senderBotId: string; targetBotId: string; messageId: string; message: string; requestSource?: ForwardedRequestSource }) => {
    if (input.requestSource !== undefined && (!readForwardedRequestSource(input.requestSource)
      || !matchesForwardedRequest(input.requestSource, input.message))) return failed('INVALID_ARGS', 'Request source does not match the forwarded body');
    if (!deps.transport) return failed('HOST_NOT_READY', 'Device messaging is not ready');
    const scope = deps.captureOwnerScope?.();
    const assertCurrent = () => {
      if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope)) {
        throw Object.assign(new Error('Account changed'), { code: 'OWNER_CHANGED' });
      }
    };
    const senderId = botPeerAddress(input.controllerDeviceId, input.senderBotId);
    try {
      const sender = await deps.transport.resolve(senderId);
      assertCurrent();
      if (!await deps.transport.verifySender(input, assertCurrent)) return failed('PERMISSION_DENIED', 'Sender has no matching canonical message reservation');
      assertCurrent();
      return sendMessage({ callerSessionId: '', targetBotId: input.targetBotId, message: input.message },
        { id: senderId, name: sender.name, messageId: input.messageId, requestSource: readForwardedRequestSource(input.requestSource) ?? undefined });
    } catch (error) { return transportFailure(error); }
  };
  // One in-flight discovery per current owner, shared by all local teammate sessions.
  // Never cache settled rosters, or let an old account's flight serve a new owner.
  let rosterFlight: { scope: DataOwnerBroadcastScope | undefined; promise: ReturnType<BotMessageTransport['list']> } | undefined;
  const listAgents = async (callerSessionId: string) => {
    const scope = deps.captureOwnerScope?.();
    const caller = await loadCaller(callerSessionId);
    const groupAuthority = caller?.role === 'group'
      ? await authorizeGroupTool(callerSessionId, caller.botId, 'owner-action') : null;
    if (!caller || (!groupAuthority && !isCompanionMessageSource(caller.role)) || caller.linkArchivedAt !== null
      || caller.sessionSource !== 'bot' || caller.sessionStatus !== 'active' || caller.botStatus !== 'active') {
      return { ok: false as const, errorCode: 'NOT_A_BOT_SESSION', message: 'An active canonical teammate is required' };
    }
    const local = (await activeRoster(groupAuthority?.refresh)).filter(row => row.id !== caller.botId);
    if (groupAuthority) {
      if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
        return { ok: false as const, errorCode: 'OWNER_CHANGED', message: t('groupTools.ownerChanged') };
      return { ok: true as const, agents: local.map(row => ({ ...row, local: true })), unavailableDevices: [] };
    }
    let remote: Awaited<ReturnType<BotMessageTransport['list']>> = { agents: [], unavailableDevices: [] };
    let discoveryError: string | undefined;
    try {
      if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
        return { ok: false as const, errorCode: 'OWNER_CHANGED', message: 'Account changed' };
      if (deps.transport) {
        if (!rosterFlight || (rosterFlight.scope !== undefined && deps.isOwnerScopeCurrent
          && !deps.isOwnerScopeCurrent(rosterFlight.scope))) {
          const flight = { scope, promise: deps.transport.list() };
          rosterFlight = flight;
          void flight.promise.finally(() => {
            if (rosterFlight === flight) rosterFlight = undefined;
          }).catch(() => undefined);
        }
        remote = await rosterFlight.promise;
      }
    }
    catch { discoveryError = 'REMOTE_DIRECTORY_UNAVAILABLE'; }
    if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope)) {
      return { ok: false as const, errorCode: 'OWNER_CHANGED', message: 'Account changed' };
    }
    return { ok: true as const, agents: [...local.map(row => ({ ...row, local: true })),
      ...remote.agents.map(row => ({ ...row, local: false }))], unavailableDevices: remote.unavailableDevices, ...(discoveryError ? { discoveryError } : {}) };
  };
  const verifyRemoteMessage = async (input: { controllerDeviceId: string; senderBotId: string; targetBotId: string; messageId: string; message: string; requestSource?: ForwardedRequestSource }): Promise<boolean> => {
    const scope = deps.captureOwnerScope?.();
    const [row] = await getDbClient().drizzle.select().from(botDirectMessages)
      .where(eq(botDirectMessages.id, input.messageId)).limit(1);
    if (!row || row.bridgeSessionId || row.senderBotId !== input.senderBotId || row.recipientBotId !== botPeerAddress(input.controllerDeviceId, input.targetBotId)
      || row.content !== input.message.trim() || row.deliveryStatus === 'failed' || !row.senderSessionId) return false;
    const caller = await loadCaller(row.senderSessionId);
    if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope)) return false;
    return !!caller && caller.botId === input.senderBotId && isCompanionMessageSource(caller.role) && caller.linkArchivedAt === null
      && caller.sessionSource === 'bot' && caller.sessionStatus === 'active' && caller.botStatus === 'active';
  };
  /** Read only the receipt belonging to the authenticated source device and exact pair. */
  const readRemoteReceipt = async (input: { controllerDeviceId: string; senderBotId: string; targetBotId: string; messageId: string }) => {
    const scope = deps.captureOwnerScope?.();
    const [row] = await getDbClient().drizzle.select().from(botDirectMessages)
      .where(and(eq(botDirectMessages.id, input.messageId),
        eq(botDirectMessages.senderBotId, botPeerAddress(input.controllerDeviceId, input.senderBotId)),
        eq(botDirectMessages.recipientBotId, input.targetBotId))).limit(1);
    if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
      throw Object.assign(new Error('Account changed'), { code: 'OWNER_CHANGED' });
    // Missing/pending/failed rows are not proof of non-delivery: a dispatch may still
    // be settling. A durable accepted row proves acceptance, not engine delivery.
    const clientId = row ? `bot-dm:${row.threadId}:${row.id}` : '';
    let receipt = row?.recipientSessionId
      ? await readRecipientReceipt(getDbClient().drizzle, row.recipientSessionId, clientId)
      : undefined;
    if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
      throw Object.assign(new Error('Account changed'), { code: 'OWNER_CHANGED' });
    // A persisted user receipt already proves acceptance. Queue persistence
    // may be unavailable during recovery and must not override that proof.
    let queued = !receipt && row ? await isQueueOwnedPending(row) : false;
    if (queued && row?.recipientSessionId && deps.awaitQueuePersistence) {
      try {
        await deps.awaitQueuePersistence(row.recipientSessionId);
      } catch {
        if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
          throw Object.assign(new Error('Account changed'), { code: 'OWNER_CHANGED' });
        return { messageId: input.messageId, accepted: null };
      }
      if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
        throw Object.assign(new Error('Account changed'), { code: 'OWNER_CHANGED' });
      receipt = await readRecipientReceipt(getDbClient().drizzle, row.recipientSessionId, clientId);
      queued = deps.hasQueuedDelivery
        ? await deps.hasQueuedDelivery(row.recipientSessionId, clientId)
        : await isQueueOwnedPending(row);
    }
    if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
      throw Object.assign(new Error('Account changed'), { code: 'OWNER_CHANGED' });
    return {
      messageId: input.messageId,
      accepted: row?.deliveryStatus === 'delivered' || Boolean(receipt) || queued ? true as const : null,
    };
  };
  /** Read a native receipt or ordinary legacy reply without re-sending model/tool work. */
  const checkMessage = async (input: { callerSessionId: string; messageId: string }) => {
    const owner = deps.captureOwnerScope?.();
    const assertCurrent = () => {
      if (owner !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(owner)) {
        throw Object.assign(new Error('Account changed'), { code: 'OWNER_CHANGED' });
      }
    };
    try {
      const db = getDbClient().drizzle;
      const caller = await loadCaller(input.callerSessionId);
      if (
        !caller ||
        !isCompanionMessageSource(caller.role) ||
        caller.linkArchivedAt !== null ||
        caller.sessionSource !== 'bot' ||
        caller.sessionStatus !== 'active' ||
        caller.botStatus !== 'active'
      )
        return failed('NOT_A_BOT_SESSION', 'An active canonical teammate is required');
      const [sent] = await db
        .select()
        .from(botDirectMessages)
        .where(eq(botDirectMessages.id, input.messageId))
        .limit(1);
      assertCurrent();
      if (!sent || sent.senderBotId !== caller.botId)
        return failed('NOT_FOUND', 'Message not found');
      if (sent.deliveryStatus === 'failed')
        return failed('MESSAGE_NOT_SENT', 'Message was rejected');
      if (!sent.bridgeSessionId) {
        if (!parseBotPeerAddress(sent.recipientBotId) || !deps.transport?.readReceipt)
          return failed('UNSUPPORTED_CAPABILITY', 'Receipt lookup is unavailable');
        const receipt = await deps.transport.readReceipt({ targetId: sent.recipientBotId,
          senderBotId: caller.botId, messageId: sent.id }, assertCurrent);
        assertCurrent();
        if (receipt.messageId !== sent.id)
          return failed('DELIVERY_UNKNOWN', 'Receipt identity mismatch');
        if (receipt.accepted === true) {
          const pairKey = pairLockKey(sent.senderBotId, sent.recipientBotId);
          await withPairLock(pairKey, async () => {
            const currentCaller = await loadCaller(input.callerSessionId);
            assertCurrent();
            if (!currentCaller || currentCaller.botId !== caller.botId || !isCompanionMessageSource(currentCaller.role)
              || currentCaller.linkArchivedAt !== null || currentCaller.sessionStatus !== 'active' || currentCaller.botStatus !== 'active')
              throw Object.assign(new Error('Caller inactive'), { code: 'OWNER_CHANGED' });
            const [row] = await db.select().from(botDirectMessages).where(eq(botDirectMessages.id, sent.id)).limit(1);
            assertCurrent();
            if (!row || row.deliveryStatus !== 'pending') return;
            await persistDeliveryAnchors(row, caller.botName, row.recipientName ?? row.recipientBotId, owner);
            assertCurrent();
            await db.update(botDirectMessages).set({ deliveryStatus: 'delivered' }).where(eq(botDirectMessages.id, row.id));
            assertCurrent();
            deps.onChanged?.({ threadId: row.threadId, participantBotIds: [row.senderBotId, row.recipientBotId] }, owner);
          });
        }
        return { ok: true as const, message_id: sent.id, target_id: sent.recipientBotId,
          source: 'native-receipt' as const, accepted: receipt.accepted, delivered: null, replied: false,
          guidance: 'This read only confirms durable acceptance, not engine delivery or a reply. Unknown receipts retain their budget until the existing thread expiry/cooldown. Do not resend or poll.' };
      }
      if (!deps.transport?.readReply)
        return failed('UNSUPPORTED_CAPABILITY', 'Reply lookup is unavailable');
      const result = await deps.transport.readReply(
        { targetId: sent.recipientBotId, sessionId: sent.bridgeSessionId, messageId: sent.id },
        assertCurrent,
      );
      assertCurrent();
      if (result.replies.length) {
        const pairKey = pairLockKey(sent.senderBotId, sent.recipientBotId);
        await withPairLock(pairKey, async () => {
          assertCurrent();
          const currentCaller = await loadCaller(input.callerSessionId);
          if (
            !currentCaller ||
            currentCaller.botId !== caller.botId ||
            !isCompanionMessageSource(currentCaller.role) ||
            currentCaller.linkArchivedAt !== null ||
            currentCaller.sessionStatus !== 'active' ||
            currentCaller.botStatus !== 'active'
          )
            throw Object.assign(new Error('Caller inactive'), { code: 'OWNER_CHANGED' });
          const replyId = `bridge-reply-${createHash('sha256').update(sent.id).digest('hex')}`;
          const [existing] = await db
            .select()
            .from(botDirectMessages)
            .where(eq(botDirectMessages.id, replyId))
            .limit(1);
          const content =
            '[Ordinary remote conversation reply, read by the sending host; not a remote send_to_agent call]\n\n' +
            result.replies.map((reply) => reply.content).join('\n\n');
          assertCurrent();
          const rows = await db.select().from(botDirectMessages).where(eq(botDirectMessages.threadId, sent.threadId));
          const count = rows.filter(item => item.deliveryStatus !== 'failed').length;
          assertCurrent();
          if (!existing && count >= MAX_MESSAGES_PER_THREAD) return;
          const row = existing ? { ...existing, content } : {
            id: replyId, threadId: sent.threadId,
            sequence: rows.reduce((last, item) => Math.max(last, item.sequence), 0) + 1,
            senderBotId: sent.recipientBotId, recipientBotId: sent.senderBotId,
            senderSessionId: null, recipientSessionId: input.callerSessionId,
            senderName: sent.recipientName, recipientName: sent.senderName,
            bridgeSessionId: sent.bridgeSessionId, content, createdAt: now(), deliveryStatus: 'delivered' as const,
          };
          if (existing) await db.update(botDirectMessages).set({ content }).where(eq(botDirectMessages.id, replyId));
          else await db.insert(botDirectMessages).values(row);
          // Retry repairs projections after an interrupted write, without re-sending or double counting.
          await persistDeliveryAnchors(row, sent.recipientName ?? sent.recipientBotId, caller.botName, owner);
          await persistDeliveryAnchors(sent, caller.botName, sent.recipientName ?? sent.recipientBotId, owner);
          const nextCount = count + (existing ? 0 : 1);
          const [thread] = await db.select().from(botDirectMessageThreads).where(eq(botDirectMessageThreads.id, sent.threadId)).limit(1);
          assertCurrent();
          await db.update(botDirectMessageThreads).set({ messageCount: nextCount,
            ...(nextCount >= MAX_MESSAGES_PER_THREAD && thread?.closeReason !== 'message-limit' ? { status: 'closed' as const, closeReason: 'message-limit' as const,
              blockedUntil: now() + LIMIT_COOLDOWN_MS, closedAt: now() } : {}),
          }).where(eq(botDirectMessageThreads.id, sent.threadId));
          assertCurrent();
          await db.update(botDirectMessages).set({ deliveryStatus: 'delivered' }).where(eq(botDirectMessages.id, sent.id));
          assertCurrent();
          deps.onChanged?.(
            { threadId: sent.threadId, participantBotIds: [sent.senderBotId, sent.recipientBotId] },
            owner,
          );
        });
      }
      return {
        ok: true as const,
        message_id: sent.id,
        target_id: sent.recipientBotId,
        source: 'remote-conversation' as const,
        delivered: result.delivered ? true : null,
        replied: result.replies.length > 0,
        replies: result.replies,
        truncated: result.truncated,
        guidance:
          'These are persisted ordinary reply text blocks from the remote conversation, not a remote send_to_agent call or proof that the turn has completed. A null delivered value means this read has no delivery evidence; it does not negate an earlier receipt.',
      };
    } catch (error) {
      return transportFailure(error);
    }
  };
  const sendToUser = async (input: { callerSessionId: string; message: string; idempotencyKey: string }) => {
    try {
      const scope = deps.captureOwnerScope?.();
      const caller = await loadCaller(input.callerSessionId);
      if (!caller || caller.role !== 'group' || caller.linkArchivedAt !== null
        || caller.sessionSource !== 'bot' || caller.sessionStatus !== 'active' || caller.botStatus !== 'active')
        return { ok: false as const, errorCode: 'GROUP_AUTHORIZATION_REQUIRED', message: t('groupTools.authorizationRequired') };
      const authority = await authorizeGroupTool(input.callerSessionId, caller.botId, 'owner-action');
      if (!authority.sourceGroup) throw new GroupToolAuthorizationError();
      const message = input.message.trim();
      if (!message || message.length > MAX_MESSAGE_CHARS || !/^[\w-]{8,100}$/.test(input.idempotencyKey))
        return { ok: false as const, errorCode: 'INVALID_ARGS', message: t('groupTools.invalidMessage') };
      if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
        return { ok: false as const, errorCode: 'OWNER_CHANGED', message: t('groupTools.ownerChanged') };
      // Use the same recovery as peer messages before taking the delivery lock.
      // Recovery may await profile/Session preparation, so it cannot authorize delivery.
      if (deps.ensureCanonicalSession) {
        await authority.refresh();
        const ensured = await deps.ensureCanonicalSession(caller.botId, authority.refresh).finally(() => authority.refresh());
        if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
          return { ok: false as const, errorCode: 'OWNER_CHANGED', message: t('groupTools.ownerChanged') };
        if (!ensured.ok) return { ...ensured, message: t('groupTools.privateUnavailable') };
      }
      return await withBotProfileLocks([caller.botId], async () => {
        const current = await loadCaller(input.callerSessionId);
        const target = await loadTargetCanonicalSession(caller.botId);
        const clientId = `bot-group-private:${input.callerSessionId}:${input.idempotencyKey}`;
        // Recovery replaces the canonical Session but preserves its historical
        // link. A lane's retry key still identifies the original delivery.
        const [existing] = target ? await getDbClient().drizzle.select({ id: messages.id, content: messages.content, sessionId: messages.sessionId })
          .from(messages)
          .innerJoin(botSessionLinks, eq(botSessionLinks.sessionId, messages.sessionId))
          .innerJoin(sessions, eq(sessions.id, messages.sessionId))
          .where(and(eq(botSessionLinks.botId, caller.botId), inArray(botSessionLinks.role, ['canonical', 'history']),
            eq(sessions.source, 'bot'), eq(messages.clientId, clientId))).limit(1) : [];
        await authority.refresh();
        if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
          return { ok: false as const, errorCode: 'OWNER_CHANGED', message: t('groupTools.ownerChanged') };
        if (!target || !current || current.botId !== caller.botId || current.role !== 'group'
          || current.linkArchivedAt !== null || current.botStatus !== 'active' || current.sessionStatus !== 'active')
          return { ok: false as const, errorCode: 'TARGET_CANONICAL_UNAVAILABLE', message: t('groupTools.privateUnavailable') };
        if (existing) return existing.content === message
          ? { ok: true as const, messageId: existing.id, targetSessionId: existing.sessionId, delivered: true }
          : { ok: false as const, errorCode: 'IDEMPOTENCY_CONFLICT', message: t('groupTools.idempotencyConflict') };
        // An assistant message for the owner, never synthetic user input to the Bot.
        // Host-derived target prevents another account or a namesake from receiving it.
        const saved = await createMessage(target.sessionId, {
          clientId, role: 'assistant', content: message, agentKind: null,
          agentMeta: { sourceGroup: authority.sourceGroup, origin: { kind: 'session', senderSessionId: input.callerSessionId,
            senderBotId: caller.botId, senderBotName: caller.botName } },
        }, { broadcastOwnerScope: scope, beforePublish: async () => {
          await authority.refresh();
          if (scope !== undefined && deps.isOwnerScopeCurrent && !deps.isOwnerScopeCurrent(scope))
            throw new GroupToolAuthorizationError();
        } });
        return { ok: true as const, messageId: saved.id, targetSessionId: target.sessionId, delivered: true };
      });
    } catch (error) {
      return { ok: false as const, errorCode: error instanceof GroupToolAuthorizationError ? error.code : 'PRIVATE_MESSAGE_UNAVAILABLE',
        message: error instanceof GroupToolAuthorizationError ? error.message : t('groupTools.privateUnconfirmed') };
    }
  };
  return { messageAgent, sendToUser, receiveRemote, verifyRemoteMessage, readRemoteReceipt,
    listAgents: async (sessionId: string) => {
      try { return await listAgents(sessionId); } catch (error) {
        if (error instanceof GroupToolAuthorizationError) return { ok: false as const, errorCode: error.code, message: error.message };
        throw error;
      }
    }, checkMessage, getThread, restore, assertRestoredQueuedDelivery, acceptRestoredQueuedDelivery, settleDiscardedQueuedDelivery };
}

export type BotDirectMessageService = ReturnType<typeof createBotDirectMessageService>;

/** Only stable transport codes cross the model boundary; never credentials or raw responses. */
function transportFailure(error: unknown): BotDirectMessageResult {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  const known = ['TARGET_CONVERSATION_CHANGED', 'SESSION_RUNNING', 'DEVICE_OFFLINE', 'REMOTE_DISABLED', 'PERMISSION_DENIED', 'DEVICE_UNRESPONSIVE',
    'ACCESS_REVOKED', 'CHANNEL_NOT_ALLOWED', 'NOT_CONNECTED', 'LINK_NOT_OPEN',
    'DEVICE_LINK_NOT_CONNECTED', 'NOT_FOUND', 'TARGET_BOT_INACTIVE', 'UNSUPPORTED_CAPABILITY', 'OWNER_CHANGED'];
  const errorCode = known.includes(code) ? code : 'REMOTE_UNAVAILABLE';
  return { ok: false, errorCode, message: `Teammate unavailable: ${errorCode}` };
}
