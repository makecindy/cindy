import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { and, count, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { TelegramBehaviorConfig } from '@cindy/im';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type {
  BotImConnectionLane,
  BotImConnectionLanesPayload,
  BotImConnectionRecord,
  BotImLaneKind,
  BotImTaskArchiveActivity,
} from '../../../desktop/src/shared/botImConnection.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import {
  archiveBotImTaskRow,
  isBotImConnectionId,
  listBotImConnections,
  readBotImConnection,
  type BotImTaskArchiveCleanup,
} from '../../../desktop/src/main/im/shared/botImConnectionStore.js';
import {
  companionConnectionRouteKeyPrefix,
  parseLaneRouteKey,
} from '../../../desktop/src/main/im/shared/imBotBindingRoute.js';
import {
  getTelegramBehaviorSettingsStore,
  getTelegramPersonaSettingsStore,
  type TelegramPersonaConfig,
} from '../../../desktop/src/main/im/telegram/behaviorStore.js';
import { TELEGRAM_PERSONAL_WINDOW_PROVIDER } from '../../../desktop/src/main/im/telegram/groupWindow.js';
import type { CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botSessionLinks, hookGroupMessages, messages, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { restartBotRuntime } from '../../../desktop/src/main/maker-ipc/botRuntimeRestart.js';
import { assertSessionNotRestarting, withSessionRestartLock } from '../../../desktop/src/main/maker-ipc/sendToSessionLock.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ImControlScope } from '../im-control.js';
import { serializeTeammateChange } from './im-teammate-sources.js';

export interface TelegramPersonaSetResult {
  persona: TelegramPersonaConfig;
  profileSynced?: boolean;
}

export interface DiscordLifecycleSetResult {
  ok: boolean;
  lifecycleAnnouncement: boolean;
}

export interface ImColdSettingsTelegramRuntime {
  control(input: Record<string, unknown>, scope?: ImControlScope): Promise<unknown>;
  feishuControl(input: Record<string, unknown>, scope?: ImControlScope): Promise<unknown>;
  discordControl(input: Record<string, unknown>, scope?: ImControlScope): Promise<unknown>;
}

export interface ImColdSettingsLaneRecovery {
  cancelRecovery(sessionId: string): void;
  prepareNativeSessionRecovery(
    sessionId: string,
    mode: null,
    assertCurrent: () => void,
    signal: AbortSignal,
  ): Promise<unknown>;
}

export interface ImColdSettingsLaneRuntime {
  isTurnRunning(sessionId: string): boolean;
  resetAutoResumeForExplicitStop(sessionId: string): void;
  pauseGoalForExplicitStop(sessionId: string): Promise<unknown> | unknown;
  stop(
    sessionId: string,
    options: { keepQueue: boolean; pauseQueue: boolean; resumeOnUserInput: boolean },
    lifecycle: undefined,
    assertAuthority: () => void,
  ): Promise<unknown>;
  recovery(): ImColdSettingsLaneRecovery | null;
  detachInteractions(sessionId: string): void;
  onSessionClosed(sessionId: string): void;
  capturePendingSwitch?(sessionId: string): Promise<unknown>;
  clearPendingSwitch?(sessionId: string, captured: unknown): Promise<boolean>;
  onPendingSwitchCleared?(sessionId: string): void;
  withSessionLock?: typeof withSessionRestartLock;
}

export interface ImColdSettingsScope {
  readonly profileDir: string;
  readonly owner: HostIpcOwnerStamp;
  readonly signal: AbortSignal;
  assertCurrent(): void;
  assertDelivery(): void;
  readDbSnapshot(): CurrentDbClientSnapshot | null;
  telegram(): ImColdSettingsTelegramRuntime | null;
  laneRuntime(): ImColdSettingsLaneRuntime | null;
  warn(message: string): void;
}

const TELEGRAM_BEHAVIOR_FILE = 'telegram-bot-behavior.json';
const TELEGRAM_PERSONA_FILE = 'telegram-bot-persona.json';
const BOT_IM_CONNECTIONS_FILE = 'bot-im-connections.json';
const EMOJI_LEVELS = new Set(['off', 'minimal', 'expressive']);
const GROUP_QUOTE_MODES = new Set(['off', 'first', 'all']);
const DM_QUOTE_MODES = new Set(['off', 'first']);
const TELEGRAM_CHAT_ID_RE = /^-?\d{1,32}$/;
const SESSION_ID_RE = /^[A-Za-z0-9_.:-]{1,200}$/;
const BOT_NAME_MAX = 64;
const SOUL_MAX = 4000;

const telegramQueues = new Map<string, Promise<unknown>>();
const feishuQueues = new Map<string, Promise<unknown>>();
const discordQueues = new Map<string, Promise<unknown>>();

function enqueueScoped<T>(queues: Map<string, Promise<unknown>>, key: string, run: () => Promise<T>): Promise<T> {
  const prev = queues.get(key) ?? Promise.resolve();
  const next = prev.then(run, run);
  const settled = next.then(() => undefined, () => undefined);
  queues.set(key, settled);
  void settled.finally(() => {
    if (queues.get(key) === settled) queues.delete(key);
  });
  return next;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function requireOwnerRoot(scope: ImColdSettingsScope): string {
  const ownerId = scope.owner.dataOwnerId;
  if (!ownerId) throwIpcError('OWNER_CHANGED', 'Active account is unavailable');
  return ownerScopedPath(scope.profileDir, ownerId);
}

function queueKeyFor(scope: ImColdSettingsScope): string {
  const ownerId = scope.owner.dataOwnerId;
  if (!ownerId) throwIpcError('OWNER_CHANGED', 'Active account is unavailable');
  return `${scope.profileDir}\0${ownerId}`;
}

function parseLifecycleEnabled(payload: unknown): boolean {
  if (!isPlainRecord(payload) || typeof payload.enabled !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
  }
  return payload.enabled;
}

function controlPersonalRuntime(
  scope: ImColdSettingsScope,
  queues: Map<string, Promise<unknown>>,
  provider: 'Feishu' | 'Discord',
  run: (runtime: ImColdSettingsTelegramRuntime, controlScope: ImControlScope) => Promise<unknown>,
): Promise<unknown> {
  const key = queueKeyFor(scope);
  scope.assertCurrent();
  const capturedRuntime = scope.telegram();
  if (!capturedRuntime) throwIpcError('PRECONDITION_FAILED', `Personal ${provider} runtime is unavailable`);
  return enqueueScoped(queues, key, async () => {
    const assertRuntime = (delivery: boolean) => {
      if (delivery) scope.assertDelivery();
      else scope.assertCurrent();
      if (scope.telegram() !== capturedRuntime) {
        throwIpcError('OWNER_CHANGED', `Personal ${provider} runtime changed`);
      }
    };
    assertRuntime(false);
    const result = await run(capturedRuntime, {
      nativeClient: true,
      assertWritable: () => assertRuntime(false),
      assertDelivery: () => assertRuntime(true),
    });
    assertRuntime(true);
    return result;
  });
}

function assertOwnerScopedFile(scope: ImColdSettingsScope, ownerRoot: string, fileName: string, delivery = false): void {
  if (delivery) scope.assertDelivery();
  else scope.assertCurrent();
  if (ownerScopedUserDataPath(fileName) !== path.join(ownerRoot, fileName)) {
    throwIpcError('OWNER_CHANGED', 'Active account path changed');
  }
}

function parseGroupActivationRecord(raw: unknown): Record<string, 'mention' | 'always'> {
  if (!isPlainRecord(raw)) throwIpcError('INVALID_PARAMS', 'groupActivation must be an object');
  const out: Record<string, 'mention' | 'always'> = {};
  for (const [chatId, mode] of Object.entries(raw)) {
    if (!TELEGRAM_CHAT_ID_RE.test(chatId) || (mode !== 'mention' && mode !== 'always')) {
      throwIpcError('INVALID_PARAMS', 'Invalid groupActivation entry');
    }
    out[chatId] = mode;
  }
  return out;
}

function parseTelegramBehaviorPatch(raw: unknown): Partial<TelegramBehaviorConfig> {
  if (!isPlainRecord(raw)) throwIpcError('INVALID_PARAMS', 'Behavior patch must be an object');
  const patch: Partial<TelegramBehaviorConfig> = {};
  if (raw.emojiReactions !== undefined) {
    if (typeof raw.emojiReactions !== 'string' || !EMOJI_LEVELS.has(raw.emojiReactions)) {
      throwIpcError('INVALID_PARAMS', 'Invalid emojiReactions');
    }
    patch.emojiReactions = raw.emojiReactions as TelegramBehaviorConfig['emojiReactions'];
  }
  if (raw.replyQuoteGroup !== undefined) {
    if (typeof raw.replyQuoteGroup !== 'string' || !GROUP_QUOTE_MODES.has(raw.replyQuoteGroup)) {
      throwIpcError('INVALID_PARAMS', 'Invalid replyQuoteGroup');
    }
    patch.replyQuoteGroup = raw.replyQuoteGroup as TelegramBehaviorConfig['replyQuoteGroup'];
  }
  if (raw.replyQuoteDm !== undefined) {
    if (typeof raw.replyQuoteDm !== 'string' || !DM_QUOTE_MODES.has(raw.replyQuoteDm)) {
      throwIpcError('INVALID_PARAMS', 'Invalid replyQuoteDm');
    }
    patch.replyQuoteDm = raw.replyQuoteDm as TelegramBehaviorConfig['replyQuoteDm'];
  }
  if (raw.groupActivation !== undefined) {
    patch.groupActivation = parseGroupActivationRecord(raw.groupActivation);
  }
  return patch;
}

function parseConnectionId(payload: unknown): string {
  const id = isPlainRecord(payload) ? payload.id : undefined;
  if (!isBotImConnectionId(id)) throwIpcError('INVALID_PARAMS', 'id is invalid');
  return id;
}

function parseConnectionSession(payload: unknown): { id: string; sessionId: string } {
  const id = parseConnectionId(payload);
  const sessionId = isPlainRecord(payload) ? payload.sessionId : undefined;
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    throwIpcError('INVALID_PARAMS', 'sessionId is invalid');
  }
  return { id, sessionId };
}

type DrizzleDb = CurrentDbClientSnapshot['client']['drizzle'];
type ScopedLink = { sessionId: string; kind: BotImLaneKind; chatId: string | null; threadId: string | null };

function captureOwnerDb(scope: ImColdSettingsScope, delivery = false): {
  snapshot: CurrentDbClientSnapshot;
  db: DrizzleDb;
  assertDb(useDelivery?: boolean): void;
} {
  const check = (useDelivery = delivery) => {
    if (useDelivery) scope.assertDelivery();
    else scope.assertCurrent();
    const live = scope.readDbSnapshot();
    if (!live || live !== snapshot || live.userId !== scope.owner.dataOwnerId) {
      throwIpcError('OWNER_CHANGED', 'Owner database changed');
    }
  };
  if (delivery) scope.assertDelivery();
  else scope.assertCurrent();
  const snapshot = scope.readDbSnapshot();
  if (!snapshot || snapshot.userId !== scope.owner.dataOwnerId) {
    throwIpcError('PRECONDITION_FAILED', 'Owner database unavailable');
  }
  check();
  return { snapshot, db: snapshot.client.drizzle, assertDb: check };
}

function readOrigin(agentMeta: string | null): { chatName: string | null; senderName: string | null } {
  if (!agentMeta) return { chatName: null, senderName: null };
  try {
    const origin = (JSON.parse(agentMeta) as { imSource?: { origin?: unknown } } | null)?.imSource?.origin;
    const o = isPlainRecord(origin) ? origin : {};
    const chat = isPlainRecord(o.chat) ? o.chat : {};
    const sender = isPlainRecord(o.sender) ? o.sender : {};
    const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : null);
    return { chatName: text(chat.name), senderName: text(sender.name) };
  } catch {
    return { chatName: null, senderName: null };
  }
}

async function readLatestActivity(db: DrizzleDb, sessionId: string) {
  const [latest] = await db
    .select({ role: messages.role, createdAt: messages.createdAt })
    .from(messages)
    .where(and(
      eq(messages.sessionId, sessionId),
      isNull(messages.rewindAt),
      inArray(messages.role, ['user', 'assistant', 'error']),
      sql`(${messages.role} != 'assistant' OR ${messages.agentMeta} IS NULL OR NOT json_valid(${messages.agentMeta}) OR json_type(${messages.agentMeta}, '$.compactBoundary') IS NULL)`,
    ))
    .orderBy(desc(messages.createdAt), desc(sql<number>`rowid`))
    .limit(1);
  return latest;
}

async function readLaneActivity(db: DrizzleDb, sessionId: string) {
  const messageRowid = sql<number>`rowid`;
  const visible = and(eq(messages.sessionId, sessionId), isNull(messages.rewindAt));
  const [session] = await db
    .select({ clearedAt: sessions.clearedAt })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const [rebuild] = await db
    .select({ createdAt: messages.createdAt })
    .from(messages)
    .where(and(eq(messages.sessionId, sessionId), eq(messages.role, 'context_rebuild')))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  const latest = await readLatestActivity(db, sessionId);
  const [lastUser] = await db
    .select({ agentMeta: messages.agentMeta })
    .from(messages)
    .where(and(visible, eq(messages.role, 'user')))
    .orderBy(desc(messages.createdAt), desc(messageRowid))
    .limit(1);
  const rebuiltAt = rebuild?.createdAt ?? 0;
  const contextStart = Math.max(rebuiltAt, session?.clearedAt ?? 0);
  const [counted] = await db
    .select({ n: count() })
    .from(messages)
    .where(and(visible, eq(messages.role, 'user'), gt(messages.createdAt, contextStart)));
  return {
    lastActivityAt: latest?.createdAt ?? null,
    lastTurnFailed: latest?.role === 'error' && latest.createdAt >= rebuiltAt,
    contextMessageCount: Number(counted?.n ?? 0),
    origin: readOrigin(lastUser?.agentMeta ?? null),
  };
}

async function readArchiveActivity(
  db: DrizzleDb,
  sessionId: string,
  archive?: number | BotImTaskArchiveActivity,
): Promise<{ messageId: string | null; hasNewActivity: boolean }> {
  if (typeof archive === 'number') {
    const latest = await readLatestActivity(db, sessionId);
    return { messageId: null, hasNewActivity: latest !== undefined && latest.createdAt > archive };
  }
  const afterAnchor = archive?.messageId === undefined || archive.messageId === null
    ? undefined
    : sql`rowid > coalesce((select rowid from messages where id = ${archive.messageId} and session_id = ${sessionId}), 0)`;
  const [latest] = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(
      eq(messages.sessionId, sessionId),
      isNull(messages.rewindAt),
      inArray(messages.role, ['user', 'assistant', 'error']),
      sql`(${messages.role} != 'assistant' OR ${messages.agentMeta} IS NULL OR NOT json_valid(${messages.agentMeta}) OR json_type(${messages.agentMeta}, '$.compactBoundary') IS NULL)`,
      afterAnchor,
    ))
    .orderBy(desc(sql<number>`rowid`))
    .limit(1);
  return { messageId: latest?.id ?? null, hasNewActivity: latest !== undefined };
}

async function listScopedLinks(db: DrizzleDb, record: BotImConnectionRecord): Promise<ScopedLink[]> {
  if (!record.botContextId) return [];
  const prefix = companionConnectionRouteKeyPrefix(record.channel, record.botContextId);
  const rows = await db
    .select({
      sessionId: botSessionLinks.sessionId,
      role: botSessionLinks.role,
      routeKey: botSessionLinks.routeKey,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.botId, record.botId),
      inArray(botSessionLinks.role, ['canonical', 'channel']),
      isNull(botSessionLinks.archivedAt),
      eq(sessions.source, 'bot'),
      eq(sessions.status, 'active'),
    ));
  const scoped: ScopedLink[] = [];
  for (const row of rows) {
    if (row.role === 'canonical') {
      scoped.push({ sessionId: row.sessionId, kind: 'owner-dm', chatId: null, threadId: null });
      continue;
    }
    if (row.role !== 'channel') continue;
    const lane = parseLaneRouteKey(prefix, row.routeKey);
    if (lane) scoped.push({ sessionId: row.sessionId, ...lane });
  }
  return scoped;
}

function archiveBoundary(
  record: BotImConnectionRecord,
  sessionId: string,
  cutoff: number,
): number | BotImTaskArchiveActivity {
  return record.archivedTaskActivity && Object.hasOwn(record.archivedTaskActivity, sessionId)
    ? record.archivedTaskActivity[sessionId]
    : cutoff;
}

async function listTelegramKnownGroupNames(db: DrizzleDb, botContextId: string): Promise<Map<string, string>> {
  const rows = await db
    .select({
      chatId: hookGroupMessages.chatId,
      chatName: sql<string | null>`max(${hookGroupMessages.chatName})`,
    })
    .from(hookGroupMessages)
    .where(eq(hookGroupMessages.provider, `${TELEGRAM_PERSONAL_WINDOW_PROVIDER}:${botContextId}`))
    .groupBy(hookGroupMessages.chatId)
    .orderBy(sql`max(${hookGroupMessages.sentAt}) desc`)
    .limit(50);
  const names = new Map<string, string>();
  for (const row of rows) {
    if (row.chatName) names.set(row.chatId, row.chatName);
  }
  return names;
}

async function readConnectionLanes(
  scope: ImColdSettingsScope,
  ownerRoot: string,
  id: string,
  delivery: boolean,
): Promise<BotImConnectionLanesPayload> {
  const check = () => assertOwnerScopedFile(scope, ownerRoot, BOT_IM_CONNECTIONS_FILE, delivery);
  check();
  const { db, assertDb } = captureOwnerDb(scope, delivery);
  const record = readBotImConnection(id);
  if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
  const links = await listScopedLinks(db, record);
  assertDb(delivery);
  if (links.length === 0) return { connectionId: id, lanes: [] };

  let groupNames = new Map<string, string>();
  if (record.channel === 'telegram' && record.botContextId
    && links.some(link => link.kind === 'group' || link.kind === 'topic')) {
    try {
      groupNames = await listTelegramKnownGroupNames(db, record.botContextId);
    } catch {
      scope.warn('bot im connection known groups unavailable');
    }
    assertDb(delivery);
  }

  const laneRuntime = scope.laneRuntime();
  const rows = await Promise.all(links.map(async (link): Promise<BotImConnectionLane | null> => {
    const archivedAt = record.archivedTaskRows?.[link.sessionId];
    if (typeof archivedAt === 'number') {
      const activity = await readArchiveActivity(db, link.sessionId, archiveBoundary(record, link.sessionId, archivedAt));
      assertDb(delivery);
      if (!activity.hasNewActivity) return null;
    }
    const activity = await readLaneActivity(db, link.sessionId);
    assertDb(delivery);
    const running = laneRuntime?.isTurnRunning(link.sessionId) === true;
    const name = link.kind === 'owner-dm'
      ? null
      : link.kind === 'guest-dm'
        ? activity.origin.senderName
        : (groupNames.get(link.chatId ?? '') ?? activity.origin.chatName);
    return {
      sessionId: link.sessionId,
      kind: link.kind,
      chatId: link.chatId,
      threadId: link.threadId,
      name,
      state: running ? 'running' : activity.lastTurnFailed ? 'failed' : 'idle',
      lastActivityAt: activity.lastActivityAt,
      contextMessageCount: activity.contextMessageCount,
    };
  }));
  check();
  assertDb(delivery);
  const lanes = rows.filter((lane): lane is BotImConnectionLane => lane !== null);
  lanes.sort((a, b) => {
    if (a.kind === 'owner-dm' || b.kind === 'owner-dm') return a.kind === 'owner-dm' ? -1 : 1;
    return (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0);
  });
  return { connectionId: id, lanes };
}

export function createImColdSettingsCore() {
  return {
    async setTelegramBehavior(scope: ImColdSettingsScope, payload: unknown): Promise<TelegramBehaviorConfig> {
      const patch = parseTelegramBehaviorPatch(payload);
      const ownerRoot = requireOwnerRoot(scope);
      const key = queueKeyFor(scope);
      const checkWrite = () => assertOwnerScopedFile(scope, ownerRoot, TELEGRAM_BEHAVIOR_FILE, false);
      checkWrite();
      return enqueueScoped(telegramQueues, key, async () => {
        checkWrite();
        const store = getTelegramBehaviorSettingsStore();
        const updated = Object.keys(patch).length > 0
          ? await store.updateAtomic(() => {
              checkWrite();
              return patch;
            }, { assertWritable: checkWrite })
          : store.read();
        assertOwnerScopedFile(scope, ownerRoot, TELEGRAM_BEHAVIOR_FILE, true);
        return updated;
      });
    },

    async setTelegramGroupActivation(scope: ImColdSettingsScope, payload: unknown): Promise<TelegramBehaviorConfig> {
      if (!isPlainRecord(payload) || typeof payload.chatId !== 'string' || !TELEGRAM_CHAT_ID_RE.test(payload.chatId)) {
        throwIpcError('INVALID_PARAMS', 'chatId is invalid');
      }
      if (payload.mode !== 'mention' && payload.mode !== 'always') {
        throwIpcError('INVALID_PARAMS', 'mode must be mention or always');
      }
      const { chatId, mode } = payload;
      const ownerRoot = requireOwnerRoot(scope);
      const key = queueKeyFor(scope);
      const checkWrite = () => assertOwnerScopedFile(scope, ownerRoot, TELEGRAM_BEHAVIOR_FILE, false);
      checkWrite();
      return enqueueScoped(telegramQueues, key, async () => {
        checkWrite();
        const store = getTelegramBehaviorSettingsStore();
        const updated = await store.updateAtomic(({ value }) => {
          checkWrite();
          const next = { ...(value.groupActivation ?? {}) };
          if (mode === 'mention') delete next[chatId];
          else next[chatId] = mode;
          return { groupActivation: next };
        }, { assertWritable: checkWrite });
        assertOwnerScopedFile(scope, ownerRoot, TELEGRAM_BEHAVIOR_FILE, true);
        return updated;
      });
    },

    async setTelegramPersona(scope: ImColdSettingsScope, payload: unknown): Promise<TelegramPersonaSetResult> {
      if (!isPlainRecord(payload)) throwIpcError('INVALID_PARAMS', 'Persona payload must be an object');
      const patch: Partial<TelegramPersonaConfig> = {};
      if (payload.botName !== undefined) {
        if (typeof payload.botName !== 'string') throwIpcError('INVALID_PARAMS', 'botName must be a string');
        patch.botName = payload.botName.trim().slice(0, BOT_NAME_MAX);
      }
      if (payload.soul !== undefined) {
        if (typeof payload.soul !== 'string') throwIpcError('INVALID_PARAMS', 'soul must be a string');
        patch.soul = payload.soul.slice(0, SOUL_MAX);
      }
      if (payload.syncProfile !== undefined && typeof payload.syncProfile !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'syncProfile must be a boolean');
      }
      const syncProfile = payload.syncProfile === true;
      const ownerRoot = requireOwnerRoot(scope);
      const key = queueKeyFor(scope);
      const checkWrite = () => assertOwnerScopedFile(scope, ownerRoot, TELEGRAM_PERSONA_FILE, false);
      checkWrite();
      const capturedRuntime = syncProfile ? scope.telegram() : null;
      if (syncProfile && !capturedRuntime) {
        throwIpcError('PRECONDITION_FAILED', 'Personal Telegram runtime is unavailable');
      }
      return enqueueScoped(telegramQueues, key, async () => {
        checkWrite();
        if (syncProfile && scope.telegram() !== capturedRuntime) {
          throwIpcError('OWNER_CHANGED', 'Personal Telegram runtime changed');
        }
        const store = getTelegramPersonaSettingsStore();
        const persona = Object.keys(patch).length > 0
          ? await store.updateAtomic(() => {
              checkWrite();
              return patch;
            }, { assertWritable: checkWrite })
          : store.read();
        if (!syncProfile) {
          assertOwnerScopedFile(scope, ownerRoot, TELEGRAM_PERSONA_FILE, true);
          return { persona };
        }
        checkWrite();
        if (scope.telegram() !== capturedRuntime) {
          throwIpcError('OWNER_CHANGED', 'Personal Telegram runtime changed');
        }
        const controlScope: ImControlScope = {
          nativeClient: true,
          assertWritable() {
            checkWrite();
            if (scope.telegram() !== capturedRuntime) {
              throwIpcError('OWNER_CHANGED', 'Personal Telegram runtime changed');
            }
          },
          assertDelivery() {
            assertOwnerScopedFile(scope, ownerRoot, TELEGRAM_PERSONA_FILE, true);
            if (scope.telegram() !== capturedRuntime) {
              throwIpcError('OWNER_CHANGED', 'Personal Telegram runtime changed');
            }
          },
        };
        const syncedResult = await capturedRuntime!.control(
          { action: 'sync-profile', name: persona.botName },
          controlScope,
        ) as { synced?: unknown } | null;
        controlScope.assertDelivery?.();
        return { persona, profileSynced: syncedResult?.synced === true };
      });
    },

    async setFeishuLifecycleAnnouncement(scope: ImColdSettingsScope, payload: unknown): Promise<{ ok: true }> {
      const enabled = parseLifecycleEnabled(payload);
      await controlPersonalRuntime(scope, feishuQueues, 'Feishu',
        (runtime, controlScope) => runtime.feishuControl({ action: 'set-lifecycle-announcement', enabled }, controlScope));
      return { ok: true as const };
    },

    async setDiscordLifecycleAnnouncement(scope: ImColdSettingsScope, payload: unknown): Promise<DiscordLifecycleSetResult> {
      const enabled = parseLifecycleEnabled(payload);
      const result = await controlPersonalRuntime(scope, discordQueues, 'Discord',
        (runtime, controlScope) => runtime.discordControl({ action: 'set-lifecycle-announcement', enabled }, controlScope));
      if (!isPlainRecord(result) || typeof result.ok !== 'boolean' || typeof result.lifecycleAnnouncement !== 'boolean') {
        throwIpcError('PRECONDITION_FAILED', 'Personal Discord runtime returned an invalid result');
      }
      return { ok: result.ok, lifecycleAnnouncement: result.lifecycleAnnouncement };
    },

    async listBotImLanes(scope: ImColdSettingsScope, payload: unknown): Promise<BotImConnectionLanesPayload> {
      const id = parseConnectionId(payload);
      const ownerRoot = requireOwnerRoot(scope);
      return readConnectionLanes(scope, ownerRoot, id, false);
    },

    async archiveBotImLane(scope: ImColdSettingsScope, payload: unknown): Promise<BotImConnectionLanesPayload> {
      const { id, sessionId } = parseConnectionSession(payload);
      const ownerRoot = requireOwnerRoot(scope);
      const checkWrite = () => assertOwnerScopedFile(scope, ownerRoot, BOT_IM_CONNECTIONS_FILE, false);
      checkWrite();
      return serializeTeammateChange(async () => {
        try {
          checkWrite();
          const { db, assertDb } = captureOwnerDb(scope, false);
          const record = readBotImConnection(id);
          if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
          const links = await listScopedLinks(db, record);
          assertDb(false);
          const link = links.find(item => item.sessionId === sessionId);
          if (!link) throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
          const activity = await readArchiveActivity(db, sessionId);
          assertDb(false);
          const archiveActivity = { messageId: activity.messageId, generation: randomBytes(6).toString('hex') };
          const reclaimable: BotImTaskArchiveCleanup[] = [];
          for (const candidate of [record, ...listBotImConnections().filter(item => item.id !== id)]) {
            if (!candidate.archivedTaskRows) continue;
            let candidateLinks: ScopedLink[];
            try {
              candidateLinks = candidate.id === id ? links : await listScopedLinks(db, candidate);
            } catch {
              assertDb(false);
              continue;
            }
            assertDb(false);
            const linkedIds = new Set(candidateLinks.map(item => item.sessionId));
            const cutoffs: Record<string, number> = Object.create(null);
            for (const [archivedId, cutoff] of Object.entries(candidate.archivedTaskRows)) {
              if (candidate.id === id && archivedId === sessionId) continue;
              if (!linkedIds.has(archivedId)) {
                cutoffs[archivedId] = cutoff;
                continue;
              }
              let hasNewActivity = false;
              try {
                hasNewActivity = (await readArchiveActivity(
                  db,
                  archivedId,
                  archiveBoundary(candidate, archivedId, cutoff),
                )).hasNewActivity;
              } catch {
              }
              assertDb(false);
              if (hasNewActivity) cutoffs[archivedId] = cutoff;
            }
            if (Object.keys(cutoffs).length) reclaimable.push({ connection: candidate, cutoffs });
          }
          checkWrite();
          assertDb(false);
          const current = readBotImConnection(id);
          if (!current || current.botId !== record.botId
            || current.botContextId !== record.botContextId || current.channel !== record.channel) {
            throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
          }
          const saved = await archiveBotImTaskRow(record, sessionId, reclaimable, archiveActivity, () => {
            checkWrite();
            assertDb(false);
          });
          if (!saved) throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
          return await readConnectionLanes(scope, ownerRoot, id, true);
        } catch (error) {
          if (isIpcError(error)) throw error;
          if (error instanceof Error && (error.message === 'ARCHIVE_CAPACITY_REACHED' || error.message === 'OWNER_CHANGED')) {
            throwIpcError('PRECONDITION_FAILED', error.message);
          }
          throwIpcError('INTERNAL', 'LANE_ARCHIVE_FAILED');
        }
      });
    },

    async resetBotImLane(scope: ImColdSettingsScope, payload: unknown): Promise<BotImConnectionLanesPayload> {
      const { id, sessionId } = parseConnectionSession(payload);
      const ownerRoot = requireOwnerRoot(scope);
      const checkWrite = () => assertOwnerScopedFile(scope, ownerRoot, BOT_IM_CONNECTIONS_FILE, false);
      checkWrite();
      const { db, assertDb } = captureOwnerDb(scope, false);
      const record = readBotImConnection(id);
      if (!record) throwIpcError('NOT_FOUND', 'CONNECTION_NOT_FOUND');
      const links = await listScopedLinks(db, record);
      assertDb(false);
      if (!links.some(item => item.sessionId === sessionId)) {
        throwIpcError('NOT_FOUND', 'LANE_NOT_FOUND');
      }
      const laneRuntime = scope.laneRuntime();
      const recovery = laneRuntime?.recovery() ?? null;
      if (!laneRuntime || !recovery) {
        throwIpcError('PRECONDITION_FAILED', 'LANE_RESET_UNAVAILABLE');
      }
      const assertRestartCurrent = () => {
        checkWrite();
        assertDb(false);
        if (scope.laneRuntime() !== laneRuntime || laneRuntime.recovery() !== recovery) {
          throwIpcError('PRECONDITION_FAILED', 'LANE_RESET_UNAVAILABLE');
        }
      };
      assertRestartCurrent();
      try {
        assertSessionNotRestarting(sessionId);
      } catch {
        throwIpcError('PRECONDITION_FAILED', 'LANE_RESET_FAILED');
      }
      let stopPending: Promise<unknown> = Promise.resolve();
      try {
        await restartBotRuntime(sessionId, assertRestartCurrent, {
          stopInput: targetId => {
            assertRestartCurrent();
            laneRuntime.resetAutoResumeForExplicitStop(targetId);
            recovery.cancelRecovery(targetId);
            stopPending = laneRuntime.stop(
              targetId,
              { keepQueue: true, pauseQueue: true, resumeOnUserInput: true },
              undefined,
              assertRestartCurrent,
            );
            void stopPending.catch(() => undefined);
          },
          withSessionLock: laneRuntime.withSessionLock ?? withSessionRestartLock,
          rebuild: async (targetId, assertRebuildCurrent, restartSignal) => {
            const combined = AbortSignal.any([restartSignal, scope.signal]);
            const assertActive = () => {
              combined.throwIfAborted();
              assertRebuildCurrent();
            };
            assertActive();
            const pendingSwitch = await laneRuntime.capturePendingSwitch?.(targetId);
            assertActive();
            await stopPending;
            assertActive();
            await laneRuntime.pauseGoalForExplicitStop(targetId);
            assertActive();
            laneRuntime.detachInteractions(targetId);
            await recovery.prepareNativeSessionRecovery(targetId, null, assertActive, combined);
            assertActive();
            if (pendingSwitch !== undefined && await laneRuntime.clearPendingSwitch?.(targetId, pendingSwitch)) {
              laneRuntime.onPendingSwitchCleared?.(targetId);
            }
          },
          onClosed: targetId => {
            laneRuntime.onSessionClosed(targetId);
          },
        });
      } catch (error) {
        if (isIpcError(error)) throw error;
        scope.warn('bot im connection lane reset failed');
        throwIpcError('PRECONDITION_FAILED', 'LANE_RESET_FAILED');
      }
      return readConnectionLanes(scope, ownerRoot, id, true);
    },
  };
}
