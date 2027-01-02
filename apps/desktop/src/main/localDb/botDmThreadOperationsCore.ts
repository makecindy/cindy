import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { DEFAULT_DRAFT_SESSION_TITLE, normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { BOT_DM_THREAD_ANCHOR_PREFIX } from '@cindy/maker-shared';
import { and, desc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { botDmThreadRouteKey, parseBotDmThreadRouteKey, type BotDmThreadSummary } from '../../shared/botDmThread.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { inheritedSessionSpeed } from '../../shared/pluginEngines.js';
import { parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { createBotRouteAppliedStore } from '../maker-ipc/botRouteAppliedStore.js';
import { privateBotWorkspace } from '../maker-ipc/botWorkspaceRuntime.js';
import { seedBotReadPositionsAt, seedTopicReadPositions } from '../maker-ipc/botReadStateStoreCore.js';
import { SessionEffortUnsupportedError, SessionModelUnavailableError } from '../maker-ipc/sessionExecutionSelection.js';
import { bindModelGroupSession, readModelGroupSessionBinding, targetMatchesPickedKey, type AppliedModelGroupBinding } from '../model-groups/sessionBindings.js';
import { activeDataOwnerId, ownerScopedPath } from '../ownerContext.js';
import { resolveBusinessSessionId } from '../sessionIds.js';
import type { DbClient } from './client/DbClient.js';
import type { BotGroupsCreateLaneResult } from './client/tx/types.js';
import { botTopicReadKey, canonicalReplyCompleted, canonicalReplyVisibility } from './ipc/botDirectoryCore.js';
import { parseJson } from './ipc/botProfileWriterCore.js';
import { botSessionPayload, botSessionPermissionMode, botSessionRouteFields } from './ipc/botSessionCore.js';
import { extractMessagePreview, messageToCamel } from './mapper.js';
import { scanPreviewRows } from './previewScan.js';
import { botProfiles, botProfileVersions, botSessionLinks, messages, sessions } from './schema.js';
import { parseSessionModelChoice } from './sessionModelChoice.js';
import { openSession, type SessionOpenBody } from './sessionOpening.js';
import { botDmThreadAnchorVisibleSql } from './botDmThreadAuthorityCore.js';

interface Scope {
  client: DbClient;
  assertCurrent(): void;
  assertDeliveryCurrent(): void;
  guard?: () => void;
}

interface CreatePorts extends Scope {
  userDataDir: string;
  readPrimaryRoute(config: Record<string, unknown>): Promise<BotModelRoute | null>;
  syncBotLanePermission(id: string): Promise<void>;
  syncBotLinkedLanePermissions(id: string): Promise<void>;
  onCreated?(id: string, subject: string, title: string): void;
  onAnchor?(message: ReturnType<typeof messageToCamel>): void;
}

interface ListPorts extends Scope {
  flushAssistantSamplingMetadata(id: string, guard?: () => void): Promise<boolean>;
  isTurnRunning(id: string): boolean;
}

type ThreadRouteFields = Pick<SessionOpenBody, 'model' | 'providerId' | 'effort' | 'fastMode' | 'carriedFastMode' | 'agentDeviceId' | 'agentKind' | 'permissionMode'>;
type CanonicalModelRow = Pick<typeof sessions.$inferSelect, 'permissionMode' | 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'effort' | 'fastMode' | 'pendingModelChoice' | 'scheduledModelBaseline'>;

function normalizeThreadAgentKind(kind: string | null | undefined): 'cc' | 'codex' | 'pi' | 'acp' | null {
  return kind === 'claude-code' || kind === 'cc' ? 'cc'
    : kind === 'codex' || kind === 'pi' || kind === 'acp' ? kind : null;
}

function isOwnerBindingsDir(userDataDir: string): boolean {
  if (!userDataDir) return false;
  try { return activeDataOwnerId() !== null && path.resolve(ownerScopedPath()) === path.resolve(userDataDir); }
  catch { return false; }
}

function canWriteThreadSidecar(owner: Scope): boolean {
  try { owner.assertCurrent(); return true; }
  catch { owner.assertDeliveryCurrent(); return false; }
}

const appliedKeyWriteQueues = new Map<string, Promise<void>>();

function writeThreadAppliedKey(userDataDir: string, sessionId: string, key: string, owner: Scope): Promise<void> {
  const dir = path.resolve(userDataDir);
  const run = (appliedKeyWriteQueues.get(dir) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    const store = createBotRouteAppliedStore(() => userDataDir, { ownerEpoch: () => (canWriteThreadSidecar(owner) ? userDataDir : '') });
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (!canWriteThreadSidecar(owner)) return;
      try { await store.set(sessionId, key); return; }
      catch (error) { if ((error as NodeJS.ErrnoException)?.code !== 'EAGAIN') { owner.assertDeliveryCurrent(); return; } }
    }
  });
  const tail = run.catch(() => undefined).finally(() => { if (appliedKeyWriteQueues.get(dir) === tail) appliedKeyWriteQueues.delete(dir); });
  appliedKeyWriteQueues.set(dir, tail);
  return run;
}

function resolveInheritedThreadModel(
  canonical: CanonicalModelRow | undefined,
  config: Record<string, unknown>,
  rootSessionId: string,
  useOwnerBindings: boolean,
): { routeFields: ThreadRouteFields; modelGroup: AppliedModelGroupBinding | null } | null {
  if (!canonical) return null;
  const pending = parseSessionModelChoice(canonical.pendingModelChoice)?.choice ?? null;
  const parsedBaseline = parseScheduledModelBaseline(canonical.scheduledModelBaseline);
  const baseline = parsedBaseline && !parsedBaseline.pendingBotProfileVersion ? parsedBaseline : null;
  const manualKind = pending?.kind === 'manual' ? normalizeThreadAgentKind(pending.intent.targetAgentKind) : null;
  const manualSame = pending?.kind === 'manual'
    && manualKind === normalizeThreadAgentKind(canonical.agentKind) && pending.intent.model.trim() === canonical.model.trim();
  const picked = pending?.kind === 'manual'
    ? {
        agentKind: manualKind, model: pending.intent.model.trim(), providerId: pending.intent.providerId ?? null,
        agentDeviceId: pending.intent.targetAgentDeviceId === undefined ? (canonical.agentDeviceId ?? null) : pending.intent.targetAgentDeviceId,
        effort: pending.intent.effort ?? (manualSame ? canonical.effort : ''),
        fastMode: pending.intent.fastMode ?? (manualSame ? canonical.fastMode : false),
      }
    : baseline
      ? {
          agentKind: normalizeThreadAgentKind(baseline.agentKind), model: baseline.model.trim(), providerId: baseline.providerId ?? null,
          agentDeviceId: baseline.agentDeviceId === undefined ? (canonical.agentDeviceId ?? null) : baseline.agentDeviceId,
          effort: baseline.effort ?? '', fastMode: baseline.fastMode,
        }
      : {
          agentKind: normalizeThreadAgentKind(canonical.agentKind), model: canonical.model.trim(), providerId: canonical.providerId ?? null,
          agentDeviceId: canonical.agentDeviceId ?? null, effort: canonical.effort, fastMode: canonical.fastMode,
        };
  if (!picked.agentKind || !picked.model) return null;
  let modelGroup: AppliedModelGroupBinding | null = null;
  if (pending?.kind === 'applied') {
    modelGroup = pending.binding && targetMatchesPickedKey(pending.binding.pickedKey, picked) ? pending.binding : null;
  } else if (pending?.kind !== 'manual' && pending?.kind !== 'route' && (!baseline || baseline.modelGroupId) && useOwnerBindings) {
    const entry = readModelGroupSessionBinding(rootSessionId, { repair: false });
    if (entry && targetMatchesPickedKey(entry.pickedKey, picked)
      && (!baseline?.modelGroupId || (entry.selection.type === 'route' && entry.selection.id === baseline.modelGroupId))) {
      modelGroup = {
        selection: entry.selection, pickedKey: entry.pickedKey,
        ...(entry.taskEffort ? { options: { taskEffort: true, taskEffortLevel: entry.taskEffortLevel } } : {}),
      };
    }
  }
  return {
    routeFields: {
      model: picked.model, providerId: picked.providerId,
      effort: picked.effort || (picked.agentDeviceId ? '' : undefined),
      ...inheritedSessionSpeed(picked.agentKind, picked.fastMode),
      agentDeviceId: picked.agentDeviceId, agentKind: picked.agentKind,
      permissionMode: canonical.permissionMode ?? botSessionPermissionMode(config),
    },
    modelGroup,
  };
}

export type EnsureBotDmThreadResult =
  | { ok: true; sessionId: string; created: boolean }
  | { ok: false; errorCode: 'BOT_UNAVAILABLE' | 'NO_MODEL' | 'ROOT_UNAVAILABLE' | 'IDEMPOTENCY_CONFLICT' | 'PERMISSION_DENIED'; message: string };

export async function ensureDmThread(owner: CreatePorts, input: {
  botId: string;
  rootSessionId: string;
  rootClientId: string;
  caller?: { sessionId: string; clearedAt: number | null };
  summary?: string;
}): Promise<EnsureBotDmThreadResult> {
  const { client, guard } = owner;
  const db = client.drizzle;
  const routeKey = botDmThreadRouteKey(input.rootSessionId, input.rootClientId);
  const findExisting = async () => (await db
    .select({ sessionId: botSessionLinks.sessionId })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.botId, input.botId),
      eq(botSessionLinks.role, 'thread'),
      eq(botSessionLinks.routeKey, routeKey),
      isNull(botSessionLinks.archivedAt),
      eq(sessions.source, 'bot'),
      eq(sessions.status, 'active'),
      input.caller ? isNull(sessions.remoteHostId) : undefined,
    ))
    .limit(1))[0];
  const existing = await findExisting();
  async function readRoot() {
    const [root] = await db.select({ role: messages.role, content: messages.content })
      .from(messages).innerJoin(sessions, eq(messages.sessionId, sessions.id))
      .where(and(eq(messages.sessionId, input.rootSessionId), eq(messages.clientId, input.rootClientId),
        sql.raw(botDmThreadAnchorVisibleSql('messages')),
        sql`(${sessions.clearedAt} IS NULL OR ${messages.createdAt} > ${sessions.clearedAt})`,
        input.caller?.clearedAt != null ? gt(messages.createdAt, input.caller.clearedAt) : undefined)).limit(1);
    return root;
  }
  const rootUnavailable = { ok: false, errorCode: 'ROOT_UNAVAILABLE', message: '原消息已不在私聊里' } as const;
  const conflictingSummary = { ok: false, errorCode: 'IDEMPOTENCY_CONFLICT',
    message: 'Idempotency key already used for a different summary' } as const;
  const root = await readRoot();
  if (!root && (existing || input.summary === undefined)) return rootUnavailable;
  if (input.summary !== undefined && root && (root.role !== 'assistant' || root.content !== JSON.stringify(input.summary))) {
    return conflictingSummary;
  }
  if (existing) {
    owner.assertCurrent();
    await owner.syncBotLanePermission(existing.sessionId);
    const stillVisible = (await findExisting())?.sessionId === existing.sessionId && await readRoot();
    owner.assertDeliveryCurrent();
    if (!stillVisible) return rootUnavailable;
    return { ok: true, sessionId: existing.sessionId, created: false };
  }
  const [profile] = await db.select().from(botProfiles).where(eq(botProfiles.id, input.botId)).limit(1);
  if (!profile || profile.status !== 'active') {
    return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴当前不可用' };
  }
  const [profileVersion] = await db
    .select()
    .from(botProfileVersions)
    .where(and(
      eq(botProfileVersions.botId, input.botId),
      eq(botProfileVersions.version, profile.currentVersion),
    ))
    .limit(1);
  if (!profileVersion) return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴资料版本不存在' };
  const config = parseJson(profileVersion.capabilitiesJson);
  const [canonical] = await db.select({
    permissionMode: sessions.permissionMode, agentKind: sessions.agentKind, model: sessions.model,
    providerId: sessions.providerId, agentDeviceId: sessions.agentDeviceId, effort: sessions.effort,
    fastMode: sessions.fastMode, pendingModelChoice: sessions.pendingModelChoice,
    scheduledModelBaseline: sessions.scheduledModelBaseline,
  }).from(sessions).where(eq(sessions.id, input.rootSessionId)).limit(1);
  const useOwnerBindings = isOwnerBindingsDir(owner.userDataDir);
  const inherited = resolveInheritedThreadModel(canonical, config, input.rootSessionId, useOwnerBindings);
  const appliedStore = owner.userDataDir ? createBotRouteAppliedStore(() => owner.userDataDir) : null;
  const rootAppliedKey = inherited && appliedStore ? await appliedStore.get(input.rootSessionId).catch(() => undefined) : undefined;
  let routeFields = inherited?.routeFields;
  if (!routeFields) {
    const primaryRoute = await owner.readPrimaryRoute(config);
    if (!primaryRoute) return { ok: false, errorCode: 'NO_MODEL', message: '伙伴还没有可用模型' };
    routeFields = botSessionRouteFields(config, primaryRoute);
  }
  owner.assertCurrent();
  const workspace = await privateBotWorkspace(input.botId, readBotProjectMode(config), { ownerUserDataPath: () => owner.userDataDir, assertWritable: owner.assertCurrent });
  const now = Date.now();
  const rootMessage = root;
  const subject = input.summary ?? (rootMessage ? extractMessagePreview(rootMessage.content, rootMessage.role) ?? '' : '');
  const title = normalizeAutoTitle(subject) || DEFAULT_DRAFT_SESSION_TITLE;
  owner.assertCurrent();
  const sessionId = resolveBusinessSessionId(undefined);
  let committed = false;
  let result: BotGroupsCreateLaneResult & { anchorCreated?: boolean };
  const anchor = input.summary === undefined ? undefined : { id: randomUUID(), summary: input.summary };
  const createWithRoute = async (fields: ThreadRouteFields, modelGroup: AppliedModelGroupBinding | null, appliedKey?: string) =>
    (await openSession({
      id: sessionId, now, source: 'bot',
      assertCurrent: () => committed ? owner.assertDeliveryCurrent() : owner.assertCurrent(),
      assertWritable: guard,
      body: { title, ...workspace, ...fields },
    }, async row => {
      const saved = await client.tx<typeof result>('bots.createThreadLane', {
        botId: input.botId,
        routeKey,
        rootSessionId: input.rootSessionId,
        rootClientId: input.rootClientId,
        ...(input.caller ? { caller: input.caller } : {}),
        ...(anchor ? { anchor } : {}),
        session: { ...botSessionPayload(row), permissionMode: canonical?.permissionMode ?? row.permissionMode },
      }, undefined, guard);
      committed = true;
      if (saved.created) {
        owner.assertDeliveryCurrent();
        seedTopicReadPositions({ [botTopicReadKey(saved.sessionId)]: 1 }, positions => seedBotReadPositionsAt(owner.userDataDir, positions));
        if (canWriteThreadSidecar(owner)) {
          if (modelGroup && useOwnerBindings && targetMatchesPickedKey(modelGroup.pickedKey, row)) {
            bindModelGroupSession(saved.sessionId, modelGroup.selection, modelGroup.pickedKey, now,
              modelGroup.options?.taskEffort ? { taskEffort: true, taskEffortLevel: modelGroup.options.taskEffortLevel } : {});
          }
          if (owner.userDataDir && appliedKey !== undefined) {
            await writeThreadAppliedKey(owner.userDataDir, saved.sessionId, appliedKey, owner);
          }
        }
      }
      if (input.caller && saved.created) {
        if (saved.anchorCreated && anchor && owner.onAnchor) {
          const [anchorRow] = await db.select().from(messages).where(eq(messages.id, anchor.id)).limit(1);
          owner.assertDeliveryCurrent();
          if (anchorRow && anchorRow.rewindAt === null) owner.onAnchor(messageToCamel(anchorRow));
        }
        if (subject) owner.onCreated?.(saved.sessionId, subject, title);
      }
      return saved;
    })).value;
  try {
    try {
      result = await createWithRoute(routeFields, inherited?.modelGroup ?? null, rootAppliedKey);
    } catch (cause) {
      if (committed || !inherited || !(cause instanceof SessionModelUnavailableError || cause instanceof SessionEffortUnsupportedError)) throw cause;
      const primaryRoute = await owner.readPrimaryRoute(config);
      if (!primaryRoute) return { ok: false, errorCode: 'NO_MODEL', message: '伙伴还没有可用模型' };
      owner.assertCurrent();
      result = await createWithRoute(botSessionRouteFields(config, primaryRoute), null, undefined);
    }
  } catch (cause) {
    const code = (cause as { code?: unknown } | null)?.code;
    const message = cause instanceof Error ? cause.message : '';
    if (code === 'ROOT_UNAVAILABLE' || message.includes('原消息已不在私聊里')) {
      return rootUnavailable;
    }
    if (code === 'BOT_UNAVAILABLE' || message.includes('伙伴当前不可用')) {
      return { ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴当前不可用' };
    }
    if (code === 'IDEMPOTENCY_CONFLICT') return conflictingSummary;
    if (code === 'PERMISSION_DENIED') {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Private conversation authority changed' };
    }
    throw cause;
  }
  owner.assertDeliveryCurrent();
  if (result.permissionRepairCanonicalSessionId) {
    await owner.syncBotLinkedLanePermissions(result.permissionRepairCanonicalSessionId);
    owner.assertDeliveryCurrent();
  }
  if (!input.caller && result.created && subject) owner.onCreated?.(result.sessionId, subject, title);
  return { ok: true, sessionId: result.sessionId, created: result.created };
}

const DM_THREAD_STATS_SCAN = 500;

export async function listDmThreads(owner: ListPorts, botId: string, rootSessionId: string): Promise<BotDmThreadSummary[]> {
  const db = owner.client.drizzle;
  const links = await db
    .select({
      sessionId: botSessionLinks.sessionId,
      routeKey: botSessionLinks.routeKey,
      createdAt: botSessionLinks.createdAt,
      clearedAt: sessions.clearedAt,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.botId, botId),
      eq(botSessionLinks.role, 'thread'),
      isNull(botSessionLinks.archivedAt),
      eq(sessions.source, 'bot'),
      eq(sessions.status, 'active'),
    ));
  const visibleRoots = async () => new Set((await owner.client.query<{ clientId: string }>(`
    SELECT anchor.client_id AS clientId FROM messages anchor
    JOIN sessions root ON root.id = anchor.session_id
    JOIN bot_session_links link ON link.route_key = 'dm-thread:' || root.id || ':' || anchor.client_id
      AND link.bot_id = ? AND link.role = 'thread' AND link.archived_at IS NULL
    WHERE anchor.session_id = ? AND ${botDmThreadAnchorVisibleSql('anchor')}
      AND (root.cleared_at IS NULL OR anchor.created_at > root.cleared_at)
  `, [botId, rootSessionId])).map(row => row.clientId));
  const roots = await visibleRoots();
  const result: BotDmThreadSummary[] = [];
  for (const link of links) {
    const root = parseBotDmThreadRouteKey(link.routeKey);
    if (!root || root.rootSessionId !== rootSessionId || !roots.has(root.rootClientId)) continue;
    owner.assertCurrent();
    await owner.flushAssistantSamplingMetadata(link.sessionId, owner.guard && owner.assertCurrent);
    owner.assertDeliveryCurrent();
    const running = owner.isTurnRunning(link.sessionId);
    const rows = await db
      .select({ role: messages.role, content: messages.content, createdAt: messages.createdAt })
      .from(messages)
      .where(and(
        eq(messages.sessionId, link.sessionId),
        inArray(messages.role, ['user', 'assistant']),
        or(eq(messages.role, 'user'), and(...canonicalReplyVisibility())),
        ...(running ? [sql`(${messages.role} != 'assistant' OR ${canonicalReplyCompleted()})`] : []),
        isNull(messages.rewindAt),
        sql`(${messages.agentMeta} IS NULL OR json_extract(${messages.agentMeta}, '$.autoResume') IS NOT 1)`,
        ...(link.clearedAt !== null ? [gt(messages.createdAt, link.clearedAt)] : []),
      ))
      .orderBy(desc(messages.createdAt))
      .limit(DM_THREAD_STATS_SCAN);
    let replyCount = 0;
    let lastReplyAt: number | null = null;
    let lastAssistantAt: number | null = null;
    await scanPreviewRows(rows, 'bots:dm-thread:preview', () => owner.assertDeliveryCurrent(), row => {
      if (!extractMessagePreview(row.content, row.role)) return;
      replyCount += 1;
      lastReplyAt ??= row.createdAt;
      if (row.role === 'assistant') lastAssistantAt ??= row.createdAt;
    });
    if (replyCount === 0 && !root.rootClientId.startsWith(BOT_DM_THREAD_ANCHOR_PREFIX)) continue;
    result.push({
      sessionId: link.sessionId,
      rootSessionId: root.rootSessionId,
      rootClientId: root.rootClientId,
      replyCount,
      lastReplyAt,
      lastAssistantAt,
      createdAt: link.createdAt,
    });
  }
  const currentRoots = await visibleRoots();
  owner.assertDeliveryCurrent();
  return result.filter(thread => currentRoots.has(thread.rootClientId));
}
