import { botDmThreadActiveIdsSql } from '../botDmThreadAuthorityCore.js';
import { ensureDmThread, listDmThreads, type EnsureBotDmThreadResult } from '../botDmThreadOperationsCore.js';
import { emitSessionCreated } from './sessionCreatedBroadcast.js';
import { readBotProfileSource } from '../../../shared/botProfileSources.js';
import { loadBotReadState, loadAcknowledgedBotReadState, readBotReadPosition, seedBotReadPositions } from '../../maker-ipc/botReadStateStore.js';
import { seedTopicReadPositions } from '../../maker-ipc/botReadStateStoreCore.js';
import { registerBotReadStateIpc } from '../../maker-ipc/botReadStateIpc.js';
import { botLinkedProjectAccess } from '../../maker-ipc/botLinkedProjects.js';
import { listBotSkillsForBot } from '../../maker-ipc/botSkillService.js';
import { provisionDefaultBot } from '../../maker-ipc/botDefaultProvisioning.js';
import { BOT_TEMPLATE_PRESET_AVATARS, CINDY_DEFAULT_IDENTITY } from '../../../shared/botTemplatePreset.js';
import { companionHomes, inactiveCompanionCopyIds } from '../../companion-cloud/homes.js';
import { watchCompanionRemoteSessionProjection } from '../../companion-cloud/remoteSessionProjection.js';
import fs from 'node:fs/promises';
import { chooseAvatarSource, COMPANION_AVATAR_FILE_EXTENSIONS } from '../../profileEdit.js';
import { toSdrAvatarImage } from '../../hdrAvatarToSdr.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import type { OpenDialogOptions } from 'electron';
import { and, desc, eq, inArray, isNull, ne, or } from 'drizzle-orm';

import type { AccountRecordPorts } from './accountRecordActionsCore.js';
import { isHostClientMode } from '../../host-client-mode.js';
import { getDbClient, tryGetDbClient } from '../client/current';
import { flushAssistantSamplingMetadata, getPendingAssistantSamplingItemIds } from '../../messagePersistBroadcaster.desktop.js';
import { assistantSamplingSettlements } from '../../assistantSamplingSettlement.js';
import { notifyAgentIslandCompanionChanged } from '../agentIslandSessionPatch.js';
import {
  botProfileVersions,
  botProfiles,
  botSessionLinks,
  sessions,
} from '../schema';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';
import { isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import { requireObject, requireString, throwIpcError } from '../../utils/ipcValidate.js';
import { collectPresentBotRemoteResourceSources } from './botRemoteResourceAbsence.js';
import { createBotChannelLanes } from './botChannelLaneCore.js';
import { isBotVisibleRemotely } from './botRemoteVisibility.js';
import { readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch } from './botRemoteSessionAccess.js';
import { setRemoteBotSessionLookup } from '../../device-link/remoteBotSessionBoundary.js';
import { writeImportedBotInvitation } from './botImportedInvitationCore.js';
import { createBotProfileWriter, findExistingCindyRow, botUserContextSource, readText, readBotAvatar, parseJson, safeJson, normalizeBotModelCapabilitiesOrThrow } from './botProfileWriterCore.js';
import {
  botInboxSnooze, botTopicReadKey, clampBotTopicReadAt, countCanonicalUnread, hasPastBotSessions, listBotFollowScopes, listBotFollowScopesV2, mergeBotReadPositions,
  readBotDirectoryChatPreview, readBotProfileProjection, readBotTopicActivity, readLastReadAtMap,
  type BotChatRole, type BotInboxSnooze, type BotTopicActivity,
} from './botDirectoryCore.js';
export type { BotInboxSnooze } from './botDirectoryCore.js';
import {
  createBotCanonicalSessionCore, reconcileBotCanonicalLink,
  type CreateBotCanonicalSessionInput, type CreateBotCanonicalSessionResult, type CreateBotCanonicalSessionHostOptions,
} from './botCanonicalSessionCore.js';
export type { CreateBotCanonicalSessionInput } from './botCanonicalSessionCore.js';
import {
  readBotModelChainSettingsState,
  resetBotModelChainSettings,
  readEffectiveBotModelChain,
  readEffectiveBotPrimaryRoute,
  writeBotModelChainSettings,
} from '../../maker-host/bot-model-chain-settings-store.js';
import { sessionToCamel } from '../mapper.js';
import { normalizeBotToolCapabilities } from '../../../shared/botCapabilitySelection.js';
import {
  normalizeBotProfileModelChain,
} from './botProfileVersioning.js';
import {
  botProfileDir,
  ensureBotWorkspaceDir,
  readBotProfileFolder,
} from '../../maker-ipc/botProfileFolder.js';
import { reconcileBotProfileFolderCore } from './botProfileFromFolderCore.js';
import { requestBotRuntimeEpochRefresh } from '../../maker-ipc/botRuntimeEpochRefreshSignal.js';
import { createLogger } from '../../logger.js';
import { ensureBotProjectAutomations, ensureWorkspaceRepository, readWorkspaceRepositoryStatus } from '../../maker-ipc/botProjectMode.js';
import { bindProjectAliasOwner } from './projectAliasesCore.js';
import { nameBotProject, prepareBotProjectWorkspace } from '../../maker-ipc/botProjectMode.desktop.js';
import { normalizeRecentWorkdirPath } from './recentWorkdirs.js';
import { setBotProjectSkillsDir } from '../../maker-ipc/botSkillStore.js';
import { readBotProjectMode } from '../../../shared/botProjectMode.js';
import { ownTeammateProjectState } from '../../scheduler-host/ownTeammateProject.js';
import { readBotResponsibilityScope } from '../../maker-ipc/botTaskCreation.js';
import { resolveTeammateModelSelections, validateTaskModel } from '../../maker-ipc/appDefaultModelControl.js';
import { registerRuntimeSettingsSection } from '../../app-settings/runtime.js';
import { createTeammateDefaultModelSettingsSection } from '../../maker-ipc/teammateDefaultModelSettings.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../appSessionState.js';
import { migrateLegacyTeammateAvatar } from './legacyTeammateAvatar.js';
import { MAKER_PUSH } from '../../maker-ipc/channels.js';
import { setBotProfileAvatarCore } from './botAvatarProfileCore.js';
import { decodeBotAvatarImage, validateBotAvatarBuffer, storeTeammateAvatarImage, readDefaultTeammatePortrait } from './botAvatarSelection.js';
import {
  isBotTemplatePresetId,
} from '../../../shared/botTemplatePreset.js';
import { createBotPermissionSync } from '../../maker-ipc/botPermissionSyncCore.js';
import { tx as writeTransaction } from '../worker/opHandlers/tx.js';
import { assertMemberFence, memberWriter } from '../../device-link/memberWriteFence.js';
import { syncBotLanePermission, syncBotLinkedLanePermissions, syncBotPermissionsByBotId } from '../../maker-ipc/botPermissionSync.js';
import { withSessionPermissionChange } from '../../maker-ipc/sessionPermissionChange.js';
import { withBotPermissionChangeForBot } from '../../maker-ipc/botPermissionDispatch.js';
import { broadcastSessionPatched } from './sessions.js';

import { generateBotCreationDraft, readBotCreationDraft, generateBotCreationAvatar } from '../../maker-ipc/botCreationDraft.js';
import { botInvitationProgress, type BotInvitationProgress } from '../../../shared/botInvitation.js';
import type { BotPackageOpening } from '../../../shared/botMarket.js';
import { parseBotDmThreadRouteKey, type BotDmThreadSummary } from '../../../shared/botDmThread.js';
import { ensureBotGroupLane, type BotGroupLaneInput } from './botGroupLaneCore.js';
import { queueBotInvitation as enqueueBotInvitation } from '../../maker-ipc/botInvitation.js';
import { getAuthState, isPassiveSharedUserDataInstance } from '../../authManager.js';
import { getMakerIfReady, validateBotCapabilityAdditions } from '../../maker-host/index.js';
import { getResolvedMainLocale } from '../../i18n.desktop.js';
import { SUPPORTED_LOCALES, type SupportedLocale } from '../../../shared/locale.js';
import { normalizeBotWelcomeContext, type BotWelcomeContext } from '../../../shared/botWelcomeContext';
import { hasCurrentPendingChoice } from '../../maker-ipc/pendingInteractionRegistry.js';
import { broadcastBotRemoteResourceChanged } from '../../maker-ipc/botRemoteResourceInvalidation.js';
import { broadcastBotLinkedProjectsChanged } from '../../maker-ipc/botLinkedProjectStore.js';
import { setTaskBotAttachment } from '../../maker-ipc/botTaskAttachmentCore.js';
import { createBotMemoryCommands } from '../../maker-ipc/botMemoryCommandsCore.js';
import { createBotMemoryService } from '../../maker-ipc/botMemoryService.js';
import { readBotMemoryOwner } from '../../maker-ipc/botMemoryOwnerCore.js';

const log = createLogger('bots');

function queueBotInvitation(botId: string, retry = false): void {
  enqueueBotInvitation(
    botId,
    { createCanonicalSession: createBotCanonicalSession, broadcastProfileChanged: broadcastBotProfileChanged,
      canStartWelcome: async config => (await readEffectiveBotModelChain(config)).length > 0,
      getUserName: () => getAuthState().user?.name },
    retry,
  );
}

function captureBotOperationOwner(intent?: 'create', guard?: () => void) {
  if (intent === 'create' && isAppSessionBoundaryPending()) {
    throwIpcError('PRECONDITION_FAILED', '账号正在切换，请稍后重试');
  }
  const scopeKey = activeOwnerScopeKey();
  const userDataDir = ownerScopedUserDataPath();
  const assertCurrent = () => {
    guard?.();
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scopeKey) {
      throwIpcError('PRECONDITION_FAILED', intent === 'create'
        ? '账号已切换，请在当前账号重新创建伙伴' : '账号已切换，请在当前账号重试');
    }
  };
  assertCurrent();
  return { userDataDir, assertCurrent };
}

let botMemoryService: ReturnType<typeof createBotMemoryService> | null = null;
export function getBotMemoryService(): ReturnType<typeof createBotMemoryService> {
  botMemoryService ??= createBotMemoryService({
    async getStore(scopeKey) {
      const manager = getMakerIfReady()?.makerMemory;
      if (!manager) throwIpcError('MAKER_MEMORY_NOT_READY', 'Memory is not ready');
      return manager.getStore(scopeKey, { skipDisabledCheck: true });
    },
    async readBot(botId) {
      const owner = captureBotOperationOwner();
      return readBotMemoryOwner(botId, getDbClient(), owner.assertCurrent,
        () => path.join(botProfileDir(owner.userDataDir, botId), 'workspace'));
    },
    requestRefresh: (sessionId) => requestBotRuntimeEpochRefresh(sessionId, 'resource'),
  });
  return botMemoryService;
}

import { coordinateBotModelSelection } from '../../maker-ipc/botModelSelectionCoordinator.js';
import { readCompanionHistory, searchCompanionHistory } from './botHistoryCore.js';
import { signalBotProfilesChanged } from '../../maker-ipc/botProfilesChangedSignal.js';
import {
  BOT_FAILURE_REASONS,
  isBotFailureAttentionWorthy,
  type BotFailureReason,
} from '../../../shared/botFailureReason.js';


let createBotCanonicalSessionImpl:
  ((input: CreateBotCanonicalSessionInput, beforeCommit?: () => Promise<void>, hostOptions?: CreateBotCanonicalSessionHostOptions) => Promise<CreateBotCanonicalSessionResult>) | null =
  null;

export async function createBotCanonicalSession(
  input: CreateBotCanonicalSessionInput,
  beforeCommit?: () => Promise<void>,
  hostOptions?: CreateBotCanonicalSessionHostOptions,
): Promise<CreateBotCanonicalSessionResult> {
  if (!createBotCanonicalSessionImpl) {
    throwIpcError('PRECONDITION_FAILED', 'Bot 数据服务尚未初始化');
  }
  const owner = captureBotOperationOwner();
  owner.assertCurrent();
  const result = await createBotCanonicalSessionImpl(input, beforeCommit, hostOptions);
  owner.assertCurrent();
  return result;
}

export type { EnsureBotGroupLaneResult } from './botGroupLaneCore.js';

export function ensureBotGroupLaneSession(input: BotGroupLaneInput, registeredProject?: (dir: string) => Promise<string | null>) {
  return ensureBotGroupLane({
    captureOwner: () => captureBotOperationOwner(),
    db: () => getDbClient(),
    readPrimaryRoute: (config, options, pick) => readEffectiveBotPrimaryRoute(config, options, pick),
    syncLanePermission: id => syncBotLanePermission(id),
    syncLinkedPermissions: id => syncBotLinkedLanePermissions(id),
    sessionCreated: id => emitSessionCreated(id),
    sessionArchived: id => broadcastSessionPatched(id, { status: 'archived' }),
  }, input, registeredProject);
}

export { findBotChannelLaneSession, type EnsureBotChannelLaneResult } from './botChannelLaneCore.js';
const channelLanes = createBotChannelLanes({
  captureOwner: captureBotOperationOwner, primaryRoute: config => readEffectiveBotPrimaryRoute(config),
  syncLane: syncBotLanePermission,
  syncLinked: syncBotLinkedLanePermissions, created: emitSessionCreated,
});
export const ensureBotChannelLaneSession = channelLanes.ensure;

export type { EnsureBotDmThreadResult } from '../botDmThreadOperationsCore.js';

function scopedBotPermissionSync(guard: () => void) {
  return createBotPermissionSync({ getMakerIfReady, broadcastSessionPatched }, {
    guard,
    reconcile(client, sessionId, check) {
      if (!client.withMemberDatabase) throwIpcError('UNSUPPORTED_CAPABILITY', 'Atomic permission writer unavailable');
      return client.withMemberDatabase(db => db.transaction(() => {
        check();
        const fence = memberWriter.getStore();
        if (fence) assertMemberFence(db, fence);
        const saved = writeTransaction(db, { name: 'bots.reconcileLanePermission', args: { sessionId } }) as
          { mode: string | null; changed: boolean; canonicalSessionId?: string };
        check();
        return saved;
      }).immediate());
    },
  });
}

export async function ensureBotDmThreadSession(input: {
  botId: string;
  rootSessionId: string;
  rootClientId: string;
}, onCreated?: (id: string, subject: string, initialTitle: string) => void, guard?: () => void): Promise<EnsureBotDmThreadResult> {
  const owner = captureBotOperationOwner(undefined, guard);
  const permission = guard ? scopedBotPermissionSync(guard) : { syncBotLanePermission, syncBotLinkedLanePermissions };
  const result = await ensureDmThread({
    ...owner, ...permission, client: getDbClient(), guard, onCreated,
    assertDeliveryCurrent: owner.assertCurrent,
    readPrimaryRoute: config => readEffectiveBotPrimaryRoute(config),
  }, input);
  if (result.ok && result.created) {
    emitSessionCreated(result.sessionId);
    broadcastBotTaskListChanged(input.botId);
  }
  return result;
}

export async function listBotDmThreads(botId: string, rootSessionId: string, guard?: () => void): Promise<BotDmThreadSummary[]> {
  const owner = captureBotOperationOwner(undefined, guard);
  return listDmThreads({
    ...owner, client: getDbClient(), guard, assertDeliveryCurrent: owner.assertCurrent,
    flushAssistantSamplingMetadata, isTurnRunning: isBotTurnRunning,
  }, botId, rootSessionId);
}

export async function archiveBotChannelLanes(input: {
  botId?: string;
  routeKey?: string;
  routeKeyPrefix?: string;
  exceptBotId?: string | null;
}): Promise<string[]> {
  const owner = captureBotOperationOwner();
  const result = await getDbClient().tx<{ archivedSessionIds: string[] }>('bots.archiveChannelLanes', {
    routeKey: input.routeKey ?? null,
    botId: input.botId,
    routeKeyPrefix: input.routeKeyPrefix ?? null,
    exceptBotId: input.exceptBotId ?? null,
    now: Date.now(),
  });
  owner.assertCurrent();
  return result.archivedSessionIds;
}

function reconcileCanonicalLink(botId: string, client = getDbClient()) {
  return reconcileBotCanonicalLink(botId, client, (message, fields) => log.warn(message, fields));
}

export async function reconcileBotProfileFolder(botId: string) {
  return reconcileBotProfileFolderCore(botId, { ...captureBotOperationOwner(), client: getDbClient() },
    app.getPath('userData'), (message, fields) => log.warn(message, fields));
}

async function readProfile(
  client: ReturnType<typeof getDbClient>,
  botId: string,
  lastReadAt: number | null = null,
  topics = createTopicActivityReader(client),
) {
  const owner = captureBotOperationOwner();
  const db = client.drizzle;
  let [profile] = await db.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  if (!profile) throwIpcError('NOT_FOUND', 'Bot 不存在');
  if (await migrateLegacyTeammateAvatar(client, profile, owner.assertCurrent)) {
    [profile] = await db.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
    if (!profile) throwIpcError('NOT_FOUND', 'Bot 不存在');
  }
  const canonicalResolution = await reconcileCanonicalLink(botId, client);
  const canonicalSessionId = canonicalResolution.canonicalSessionId;
  if (canonicalSessionId) await flushAssistantSamplingMetadata(canonicalSessionId);
  owner.assertCurrent();
  const projected = await readBotProfileProjection({ ...owner, client }, profile, canonicalSessionId, lastReadAt, {
    isTurnRunning: isBotTurnRunning,
    readTopicActivity: ids => topics.read(ids, owner.assertCurrent),
    readModelChain(config) {
      setBotProjectSkillsDir(owner.userDataDir, botId, readBotProjectMode(config));
      return readEffectiveBotModelChain(config);
    },
  });
  owner.assertCurrent();
  return { ...projected, hasPendingChoice: botHasPendingChoice(canonicalSessionId) };
}

function botHasPendingChoice(sessionId: string | null): boolean {
  return !!sessionId && hasCurrentPendingChoice(sessionId, getMakerIfReady()?.getSession(sessionId) ?? undefined);
}

function isBotTurnRunning(id: string): boolean {
  return getMakerIfReady()?.getSession(id)?.isTurnRunning?.() === true;
}

function createTopicActivityReader(
  client: ReturnType<typeof getDbClient>,
  knownPositions?: ReadonlyMap<string, number>,
  rosterSeeds?: Record<string, number>,
) {
  let positions = knownPositions;
  const readPositions = () => positions ??= mergeHostReadPositions(new Map());
  return {
    readPositions,
    async read(topicSessionIds: readonly string[], assertCurrent: () => void): Promise<ReadonlyMap<string, BotTopicActivity>> {
      if (!topicSessionIds.length) return new Map();
      const positionSnapshot = readPositions();
      const pendingItemIdsByTopic = Object.fromEntries(
        topicSessionIds.map(id => [id, getPendingAssistantSamplingItemIds(id)]),
      );
      const topicIds = new Set(topicSessionIds);
      const settlements = assistantSamplingSettlements.list().filter(entry => topicIds.has(entry.sessionId));
      const unsettledClientIdsByTopic: Record<string, string[]> = {};
      for (const entry of settlements) (unsettledClientIdsByTopic[entry.sessionId] ??= []).push(entry.persistId);
      for (const id of new Set(settlements.map(entry => entry.sessionId))) {
        if (await flushAssistantSamplingMetadata(id)) delete unsettledClientIdsByTopic[id];
      }
      assertCurrent();
      const missingReadPositions = rosterSeeds ?? {};
      const activity = await readBotTopicActivity(client.drizzle, topicSessionIds, {
        readPositions: positionSnapshot, isTurnRunning: isBotTurnRunning,
        pendingItemIds: id => pendingItemIdsByTopic[id] ?? [],
        unsettledClientIdsByTopic,
        assertCurrent, missingReadPositions,
      });
      if (!rosterSeeds) {
        assertCurrent();
        seedTopicReadPositions(missingReadPositions, seedBotReadPositions);
      }
      return activity;
    },
  };
}

function readCanonicalChatPreview(
  db: ReturnType<typeof getDbClient>['drizzle'],
  canonicalSessionId: string | null,
  clearedAt: number | null,
  assertCurrent: () => void,
  repliesOnly = false,
) {
  return readBotDirectoryChatPreview(db, canonicalSessionId, clearedAt,
    canonicalSessionId !== null && isBotTurnRunning(canonicalSessionId), repliesOnly, assertCurrent);
}

export async function readBotSettingsProfile(botId: string) {
  return readProfile(getDbClient(), botId);
}

export async function botProjectRepository(botId: string, retry: boolean, assertExternal: () => void = () => {}) {
  const owner = captureBotOperationOwner();
  const [profile] = await getDbClient().drizzle.select({ id: botProfiles.id })
    .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  owner.assertCurrent();
  assertExternal();
  if (!profile) throwIpcError('NOT_FOUND', 'Bot does not exist');
  const workspace = path.join(botProfileDir(owner.userDataDir, botId), 'workspace');
  if (retry) {
    await ensureWorkspaceRepository(workspace).catch((error) => {
      log.warn('buddy project repository retry failed', { botId, error: String(error) });
    });
    owner.assertCurrent();
    assertExternal();
  }
  const status = await readWorkspaceRepositoryStatus(workspace);
  owner.assertCurrent();
  assertExternal();
  return status;
}

async function readRemoteBotProfile(client: ReturnType<typeof getDbClient>, botId: string, topics = createTopicActivityReader(client)) {
  const owner = captureBotOperationOwner();
  const db = client.drizzle;
  const [stored] = await db.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  if (!stored) throwIpcError('NOT_FOUND', 'Bot 不存在');
  if (!isBotVisibleRemotely(stored)) return null;
  await migrateLegacyTeammateAvatar(client, stored, owner.assertCurrent);
  const [profile] = await db
    .select({
      id: botProfiles.id,
      name: botProfiles.displayName,
      description: botProfiles.description,
      avatar: botProfiles.avatar,
      avatarColor: botProfiles.avatarColor,
      status: botProfiles.status,
      currentVersion: botProfiles.currentVersion,
      canonicalSessionId: botProfiles.canonicalSessionId,
      hiddenAt: botProfiles.hiddenAt,
    })
    .from(botProfiles)
    .where(eq(botProfiles.id, botId))
    .limit(1);
  if (!profile) throwIpcError('NOT_FOUND', 'Bot 不存在');
  if (!isBotVisibleRemotely(profile)) return null;
  const canonicalResolution = await reconcileCanonicalLink(botId, client);
  owner.assertCurrent();
  const personalSessions = await db.select({
    id: sessions.id,
    role: botSessionLinks.role,
    routeKey: botSessionLinks.routeKey,
    status: sessions.status,
  }).from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.botId, botId),
      inArray(botSessionLinks.role, ['canonical', 'history', 'thread']),
      or(ne(botSessionLinks.role, 'thread'), isNull(botSessionLinks.archivedAt)),
      ne(sessions.status, 'deleted'),
    )).orderBy(desc(sessions.updatedAt));
  const activeTopics = new Set(personalSessions.some(session => session.role === 'thread' && session.status === 'active')
    ? (await client.query<{ sessionId: string }>(botDmThreadActiveIdsSql, [botId])).map(topic => topic.sessionId) : []);
  owner.assertCurrent();
  const topicActivity = await topics.read([...activeTopics], owner.assertCurrent);
  const { hiddenAt: _hiddenAt, ...visibleProfile } = profile;
  return {
    ...visibleProfile,
    canonicalSessionId: canonicalResolution.canonicalSessionId ?? undefined,
    dmThreadsSupported: true,
    sessions: personalSessions.filter(session => session.role !== 'thread' || session.status !== 'active' || activeTopics.has(session.id))
      .map(({ routeKey, ...row }) => ({ ...row,
        ...(row.role === 'thread' ? { threadRoot: parseBotDmThreadRouteKey(routeKey), ...topicActivity.get(row.id) } : {}),
      })),
  };
}

export interface BotRemoteResourceSource {
  invitation?: BotInvitationProgress;
  id: string;
  name: string;
  description: string;
  avatar: string;
  avatarColor: string;
  status: string;
  canonicalSessionId?: string;
  hasPendingChoice?: boolean;
  lastMessagePreview: string | null;
  lastMessageAt: number | null;
  lastMessageRole: BotChatRole | null;
  lastReplyAt?: number;
  lastReadAt?: number;
  unreadCount?: number;
  topicUnreadCount?: number;
  topicPreview?: string | null;
  topicTimestamp?: number | null;
  inboxSnooze?: BotInboxSnooze;
  needsAttention: boolean;
  hiddenAt: number | null;
  pinnedAt: number | null;
  activityAt: number;
  currentVersion: number;
  updatedAt: number;
  followingSessionIds?: string[];
}

const MAX_FOLLOWED_TASK_LINKS = 200;

async function readFollowedTaskIds(
  db: ReturnType<typeof getDbClient>['drizzle'],
  userDataDir: string,
  botId: string,
): Promise<string[]> {
  let ids: string[];
  try {
    ids = (await readBotResponsibilityScope(userDataDir, botId)).sessionIds;
  } catch {
    return [];
  }
  const followed: Array<{ id: string; updatedAt: number }> = [];
  for (let start = 0; start < ids.length; start += 500) {
    const rows = await db.select({ id: sessions.id, updatedAt: sessions.updatedAt }).from(sessions).where(and(
      inArray(sessions.id, ids.slice(start, start + 500)),
      eq(sessions.status, 'active'),
      isNull(sessions.remoteHostId),
      inArray(sessions.source, ['desktop', 'plugin']),
      or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
    ));
    followed.push(...rows);
  }
  return followed
    .sort((left, right) => right.updatedAt - left.updatedAt)
    .slice(0, MAX_FOLLOWED_TASK_LINKS)
    .map((row) => row.id)
    .sort();
}

async function readBotRemoteResourceSource(
  client: ReturnType<typeof getDbClient>,
  botId: string,
  topicReader = createTopicActivityReader(client),
): Promise<BotRemoteResourceSource> {
  const owner = captureBotOperationOwner();
  const db = client.drizzle;
  const [profile] = await db.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  if (!profile) throwIpcError('NOT_FOUND', 'Bot 不存在');
  const { canonicalSessionId } = await reconcileCanonicalLink(botId, client);
  owner.assertCurrent();
  const [canonical] = canonicalSessionId ? await db
    .select({ clearedAt: sessions.clearedAt, updatedAt: sessions.updatedAt,
      snoozedUntil: sessions.snoozedUntil, snoozedAt: sessions.snoozedAt, userSendAt: sessions.userSendAt,
      activeTurnStartedAt: sessions.activeTurnStartedAt, lastTurnEndedAt: sessions.lastTurnEndedAt })
    .from(sessions).where(eq(sessions.id, canonicalSessionId)).limit(1) : [];
  owner.assertCurrent();
  if (canonicalSessionId) await flushAssistantSamplingMetadata(canonicalSessionId);
  owner.assertCurrent();
  const latest = await readCanonicalChatPreview(db, canonicalSessionId, canonical?.clearedAt ?? null, owner.assertCurrent);
  const [version] = await db.select({ capabilitiesJson: botProfileVersions.capabilitiesJson })
    .from(botProfileVersions).where(and(eq(botProfileVersions.botId, botId), eq(botProfileVersions.version, profile.currentVersion))).limit(1);
  const invitation = botInvitationProgress(parseJson(version?.capabilitiesJson ?? '{}').invitation);
  const reply = latest.role === 'assistant' ? latest : await readCanonicalChatPreview(db, canonicalSessionId, canonical?.clearedAt ?? null, owner.assertCurrent, true);
  const mainReadAt = topicReader.readPositions().get(profile.id) ?? 0;
  const unreadCount = await countCanonicalUnread(db, canonicalSessionId, canonical?.clearedAt ?? null, mainReadAt || null,
    canonicalSessionId !== null && isBotTurnRunning(canonicalSessionId), owner.assertCurrent);
  const activeTopics = await client.query<{ sessionId: string }>(botDmThreadActiveIdsSql, [botId]);
  owner.assertCurrent();
  const topics = [...(await topicReader.read(activeTopics.map(topic => topic.sessionId), owner.assertCurrent)).values()];
  const newerTopic = topics.reduce<BotTopicActivity | null>((newest, topic) =>
    (topic.lastMessageAt ?? 0) > (newest?.lastMessageAt ?? latest.createdAt ?? 0) ? topic : newest, null);
  const followingSessionIds = profile.status === 'active' ? await readFollowedTaskIds(db, owner.userDataDir, botId) : [];
  owner.assertCurrent();
  return {
    ...(invitation ? { invitation } : {}),
    id: profile.id,
    name: profile.displayName,
    description: profile.description,
    avatar: profile.avatar,
    avatarColor: profile.avatarColor,
    status: profile.status,
    canonicalSessionId: canonicalSessionId ?? undefined,
    hasPendingChoice: botHasPendingChoice(canonicalSessionId),
    lastMessagePreview: latest.preview,
    lastMessageAt: latest.createdAt,
    lastMessageRole: latest.role,
    lastReplyAt: reply.createdAt ?? 0,
    lastReadAt: mainReadAt,
    unreadCount,
    topicUnreadCount: topics.reduce((total, topic) => total + topic.unreadCount, 0),
    topicPreview: newerTopic?.lastMessagePreview ?? null,
    topicTimestamp: newerTopic?.lastMessageAt ?? null,
    ...(canonical ? { inboxSnooze: botInboxSnooze(canonical, latest) } : {}),
    needsAttention: profile.attentionAt !== null &&
      BOT_FAILURE_REASONS.includes(profile.attentionReason as BotFailureReason) &&
      isBotFailureAttentionWorthy(profile.attentionReason as BotFailureReason),
    hiddenAt: profile.hiddenAt,
    pinnedAt: profile.pinnedAt,
    activityAt: Math.max(profile.createdAt, latest.createdAt ?? 0, canonical?.updatedAt ?? 0),
    currentVersion: profile.currentVersion,
    updatedAt: profile.updatedAt,
    followingSessionIds,
  };
}

function readBotInvitationLocale(value: unknown): SupportedLocale {
  return typeof value === 'string' && (SUPPORTED_LOCALES as readonly string[]).includes(value)
    ? value as SupportedLocale
    : getResolvedMainLocale();
}

async function provisionDefaultBotForList(
  client: ReturnType<typeof getDbClient>,
  owner: ReturnType<typeof captureBotOperationOwner>,
  welcomeContext?: BotWelcomeContext,
  locale?: SupportedLocale,
): Promise<void> {
  try {
    await provisionDefaultBot({
      ownerRoot: owner.userDataDir, assertOwner: owner.assertCurrent,
      hasBotHistory: async () => {
        const profiles = await client.drizzle.select({ id: botProfiles.id }).from(botProfiles).limit(1);
        owner.assertCurrent();
        return profiles.length > 0 || await hasPastBotSessions(client);
      },
      create: () => createBotProfile({ id: 'cindy-default', name: 'Cindy', templateId: 'cindy',
        avatar: BOT_TEMPLATE_PRESET_AVATARS.cindy, identitySource: CINDY_DEFAULT_IDENTITY,
        prepareInvitation: true, welcomeContext, locale }),
    });
  } catch (error) {
    log.warn('initial companion deferred', { error: error instanceof Error ? error.name : typeof error });
  }
  owner.assertCurrent();
}

export async function listBotRemoteResourceSources(): Promise<BotRemoteResourceSource[]> {
  const owner = captureBotOperationOwner();
  const client = getDbClient();
  await provisionDefaultBotForList(client, owner);
  const profiles = await client.drizzle.select({ id: botProfiles.id }).from(botProfiles)
    .where(isNull(botProfiles.hiddenAt)).orderBy(desc(botProfiles.updatedAt));
  owner.assertCurrent();
  const rosterSeeds = {};
  const topicReader = createTopicActivityReader(client, undefined, rosterSeeds);
  const sources = await collectPresentBotRemoteResourceSources(
    profiles.map((profile) => profile.id),
    (id) => readBotRemoteResourceSource(client, id, topicReader),
    () => owner.assertCurrent(),
  );
  owner.assertCurrent();
  seedTopicReadPositions(rosterSeeds, seedBotReadPositions);
  return sources;
}

export async function getBotRemoteResourceSource(botId: string): Promise<BotRemoteResourceSource> {
  return readBotRemoteResourceSource(getDbClient(), botId);
}

export async function getBotRemoteSettingsSource(botId: string) {
  const owner = captureBotOperationOwner();
  const client = getDbClient();
  const source = await readBotRemoteResourceSource(client, botId);
  owner.assertCurrent();
  if (!isBotVisibleRemotely(source)) throwIpcError('NOT_FOUND', 'Bot does not exist');
  const [version] = await client.drizzle.select().from(botProfileVersions).where(and(
    eq(botProfileVersions.botId, botId), eq(botProfileVersions.version, source.currentVersion),
  )).limit(1);
  const config = normalizeBotToolCapabilities(parseJson(version?.capabilitiesJson ?? '{}'));
  const modelChain = await readEffectiveBotModelChain(config);
  owner.assertCurrent();
  const strings = (value: unknown) => Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string') : [];
  return {
    source,
    identity: version?.identitySource ?? '',
    userContext: typeof config.userContextSource === 'string' ? config.userContextSource : '',
    memory: config.memory !== false,
    permissions: config.permissions === 'trusted' || config.permissions === 'auto' ? config.permissions : 'ask',
    modelChain,
    followsDefault: !(Array.isArray(config.modelChainOverride) && config.modelChainOverride.length > 0)
      && (config.modelChainOverride === null || config.modelOverride === null
        || (!Array.isArray(config.modelChainOverride) && !Array.isArray(config.modelChain) && typeof config.model !== 'string')),
    skills: strings(config.skills),
    connections: strings(config.mcpServers),
    toolsets: strings(config.toolsets),
    ...(readBotProjectMode(config) ? { projectMode: true as const } : {}),
  };
}

function hostReadPosition(botId: string): number {
  try { return readBotReadPosition(botId) ?? 0; } catch { return 0; }
}

export async function resolveBotTopicReadAt(topicSessionId: string, at: number): Promise<number> {
  const lastReadAt = hostReadPosition(botTopicReadKey(topicSessionId));
  const pendingItemIds = getPendingAssistantSamplingItemIds(topicSessionId);
  if (!await flushAssistantSamplingMetadata(topicSessionId)) return 0;
  return clampBotTopicReadAt(getDbClient().drizzle, topicSessionId, at, lastReadAt,
    { running: isBotTurnRunning(topicSessionId), pendingItemIds });
}

export function mergeHostReadPositions(fromRenderer: Map<string, number>): Map<string, number> {
  let host: Record<string, number> = {};
  let acknowledged: Record<string, number> = {};
  try {
    host = loadBotReadState();
    acknowledged = loadAcknowledgedBotReadState();
  } catch { }
  return mergeBotReadPositions(fromRenderer, host, acknowledged);
}

async function fileExists(candidate: string): Promise<boolean> {
  try {
    await fs.access(candidate);
    return true;
  } catch {
    return false;
  }
}

type NewTeammateSetup = (botId: string, ownerRoot: string, assertCurrent: () => void) => Promise<unknown>;
let newTeammateSetup: NewTeammateSetup | null = null;
export function setNewTeammateSetup(setup: NewTeammateSetup | null): void {
  newTeammateSetup = setup;
}

async function defaultNewBotCapabilities(): Promise<Record<string, unknown>> {
  const modelChain = await readEffectiveBotModelChain({
    modelChainOverride: null,
    modelOverride: null,
  });
  const primary = modelChain[0] ?? {
    harness: 'pi' as const,
    model: '',
    providerId: null,
    effort: '',
    fastMode: false,
  };
  return {
    ...primary,
    modelOverride: null,
    modelChain,
    modelChainOverride: null,
    skillMode: 'allowlist',
    skillsExcluded: [],
    toolCapabilityVersion: 1,
    toolsetMode: 'inherit',
    toolsets: [],
    mcpMode: 'inherit',
    mcpServers: [],
    memory: true,
    permissions: 'auto',
  };
}

export function broadcastBotProfileChanged(payload: {
  botId: string;
  change: 'created' | 'updated';
}): void {
  broadcastBotRemoteResourceChanged(payload.botId);
  signalBotProfilesChanged();
  if (payload.change === 'updated') notifyAgentIslandCompanionChanged(payload.botId);
  sendBotProfileChangedToWindows(payload);
}

export function broadcastBotTaskListChanged(botId: string): void {
  broadcastBotRemoteResourceChanged(botId, { local: false });
  sendBotProfileChangedToWindows({ botId, change: 'updated' });
}

export function sendBotProfileChangedToWindows(payload: { botId: string; change: 'created' | 'updated' }): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(MAKER_PUSH.BOT_PROFILE_CHANGED, payload);
    } catch (error) {
      log.warn('Bot profile broadcast failed', { error: String(error) });
    }
  }
}

export async function recoverActiveTeammateInvitations(): Promise<void> {
  if (isAppSessionBoundaryPending()) return;
  const client = tryGetDbClient();
  if (!client) return;
  const owner = captureBotOperationOwner();
  try {
    const profiles = await client.drizzle
      .select({ id: botProfiles.id })
      .from(botProfiles)
      .where(ne(botProfiles.status, 'archived'));
    owner.assertCurrent();
    for (const { id } of profiles) queueBotInvitation(id);
  } catch (cause) {
    log.warn('recover pending buddy invitations failed', {
      error: cause instanceof Error ? cause.name : typeof cause,
    });
  }
}


export async function setBotProfileAvatar(botId: string, image: { buffer: Buffer; mimeType: string }, expectedVersion?: number, expectedAvatar?: string) {
  const owner = captureBotOperationOwner();
  const client = getDbClient();
  await setBotProfileAvatarCore(botId, image, { client, assertCurrent: owner.assertCurrent, store: storeTeammateAvatarImage },
    expectedVersion, expectedAvatar);
  const profile = await readProfile(client, botId);
  owner.assertCurrent();
  broadcastBotProfileChanged({ botId, change: 'updated' });
  return profile;
}

const profileWriter = createBotProfileWriter({
  captureOwner: intent => {
    const owner = captureBotOperationOwner(intent);
    return { ...owner, ...bindProjectAliasOwner({ ...owner, client: getDbClient() }) };
  },
  legacyUserDataDir: () => app.getPath('userData'),
  readProfile,
  readBotCreationDraft,
  readBotInvitationLocale,
  queueBotInvitation,
  readDefaultTeammatePortrait,
  decodeBotAvatarImage,
  storeTeammateAvatarImage,
  defaultNewBotCapabilities,
  validateTaskModel: route => validateTaskModel(route),
  readEffectiveBotModelChain: config => readEffectiveBotModelChain(config),
  async onNewTeammate(id, owner) { await newTeammateSetup?.(id, owner.userDataDir, owner.assertCurrent); },
  async onProjectModeChanged(id, displayName, config, owner) {
    const aliasScope = { ...owner, preSend: owner.assertCurrent };
    const prepared = await prepareBotProjectWorkspace({ botId: id, displayName, ownerRoot: owner.userDataDir, aliasScope,
      legacyUserDataDir: app.getPath('userData'), assertWritable: owner.assertCurrent }).catch(error => {
      aliasScope.assertCurrent();
      log.warn('buddy project preparation failed', { botId: id, error: String(error) });
      return null;
    });
    owner.assertCurrent();
    if (!prepared) return;
    const [route] = await readEffectiveBotModelChain(config).catch(() => []);
    await ensureBotProjectAutomations({ botId: id, displayName, workingDir: prepared.workingDir, route })
      .catch(error => log.warn('buddy project automations failed', { botId: id, error: String(error) }));
  },
  async onProjectRenamed(id, name, previous, owner) {
    const projectDir = normalizeRecentWorkdirPath(await ensureBotWorkspaceDir(owner.userDataDir, id, app.getPath('userData'), owner.assertCurrent));
    owner.assertCurrent();
    if (projectDir) await nameBotProject(id, projectDir, name, previous, { ...owner, preSend: owner.assertCurrent });
  },
  async onPermissionChanged(id, canonical, assertCurrent, guard) {
    try {
      if (canonical) {
        const maker = getMakerIfReady();
        const live = maker?.getSession(canonical.sessionId);
        try { await live?.setPermissionMode(canonical.mode as 'ask' | 'auto' | 'bypassPermissions'); }
        catch (error) {
          assertCurrent();
          if (maker?.getSession(canonical.sessionId) === live) await maker?.closeSession(canonical.sessionId);
          throw error;
        }
        assertCurrent();
        broadcastSessionPatched(canonical.sessionId, { permissionMode: canonical.mode });
      }
    } finally {
      assertCurrent();
      const sync = guard ? scopedBotPermissionSync(assertCurrent).syncBotPermissionsByBotId : syncBotPermissionsByBotId;
      await sync(id, canonical?.sessionId);
    }
  },
  withPermissionChange: (id, sessionId, commit) => withBotPermissionChangeForBot(id, async () => {
    if (sessionId) await withSessionPermissionChange(sessionId, commit);
    else await commit();
  }),
  coordinateBotModelSelection,
  requestRuntimeRefresh: requestBotRuntimeEpochRefresh,
  onChanged: (botId, change) => broadcastBotProfileChanged({ botId, change }),
  warn: (message, fields) => log.warn(message, fields),
});

export async function createBotProfile(...args: Parameters<typeof profileWriter.createBotProfile>) {
  return profileWriter.createBotProfile(...args);
}

export async function prepareImportedBotInvitation(botId: string, requestId: string, locale?: string,
  opening?: BotPackageOpening): Promise<void> {
  const owner = captureBotOperationOwner();
  const prepared = await writeImportedBotInvitation({ client: getDbClient(), assertCurrent: () => owner.assertCurrent() },
    { botId, requestId, locale: readBotInvitationLocale(locale), opening });
  if (!prepared) return;
  broadcastBotProfileChanged({ botId, change: 'updated' });
  queueBotInvitation(botId);
}

export async function updateBotProfile(...args: Parameters<typeof profileWriter.updateBotProfile>) {
  return profileWriter.updateBotProfile(...args);
}

async function findExistingCindy(client: ReturnType<typeof getDbClient>) {
  const row = await findExistingCindyRow(client);
  return row ? readProfile(client, row.id) : null;
}

export async function searchBotHistory(botId: string, query: string, limit: number) {
  return searchCompanionHistory({ ...captureBotOperationOwner(), client: getDbClient() }, botId, query, limit);
}

let unsubscribeCompanionSessionProjection: (() => void) | undefined;

export async function generateAccountBotDraft(raw: unknown, guard?: () => void) {
  const owner = captureBotOperationOwner(undefined, guard);
  const profiles = await getDbClient().drizzle.select({ name: botProfiles.displayName }).from(botProfiles).where(ne(botProfiles.status, 'archived'));
  owner.assertCurrent();
  return generateBotCreationDraft(raw, profiles.map(p => p.name), guard);
}

export function createAccountBotExecutors(onCreatedTopic?: (id: string, subject: string, title: string) => void):
  Pick<AccountRecordPorts, 'assertTopicWriter' | 'ensureTopic' | 'listTopics' | 'projectAccess' |
    'updateProfile' | 'approveAdditions' | 'generateDraft' | 'generateAvatar'> {
  return {
    async assertTopicWriter(botId, remote) {
      if (remote && await readRemoteBotSessionAccess(botId, 'bot') !== 'visible') throwIpcError('NOT_FOUND', 'Bot 不存在');
      if (!remote && isHostClientMode()) throwIpcError('UNSUPPORTED_CAPABILITY', 'Buddy permission writer unavailable');
    },
    ensureTopic: (root, guard) => ensureBotDmThreadSession(root, onCreatedTopic, guard),
    listTopics: (root, guard) => listBotDmThreads(root.botId, root.rootSessionId, guard),
    projectAccess: botLinkedProjectAccess,
    updateProfile: (input, validate, guard) => updateBotProfile(input, undefined, validate, { assertCurrent: guard }),
    approveAdditions: changes => validateBotCapabilityAdditions(changes as Parameters<typeof validateBotCapabilityAdditions>[0]),
    generateDraft: generateAccountBotDraft,
    generateAvatar: generateBotCreationAvatar,
  };
}

export function registerBotIpc(onCreatedTopic?: (id: string, subject: string, initialTitle: string) => void): void {
  registerBotReadStateIpc();
  ipcMain.handle('local-db:bots:generate-avatar', async (event, token: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof token !== 'string') throwIpcError('INVALID_PARAMS', 'Invalid draft');
    try { return await generateBotCreationAvatar(token); }
    catch { throwIpcError('INTERNAL', '头像生成失败，可以继续使用当前头像'); }
  });
  ipcMain.handle('local-db:bots:generate-draft', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    return generateAccountBotDraft(raw);
  });
  setRemoteBotSessionLookup(readRemoteBotSessionAccess, readRemoteBotSessionAccessBatch);
  unsubscribeCompanionSessionProjection?.();
  unsubscribeCompanionSessionProjection = watchCompanionRemoteSessionProjection();
  ipcMain.handle('local-db:bots:model-chain-settings-get', async (event) => {
    assertTrustedAppRendererEvent(event);
    const state = await readBotModelChainSettingsState();
    return { modelChain: state.value.modelChain, isCustomized: state.isCustomized };
  });

  ipcMain.handle('local-db:bots:model-chain-settings-set', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const state = await writeBotModelChainSettings(body.modelChain);
    return { modelChain: state.value.modelChain, isCustomized: state.isCustomized };
  });

  ipcMain.handle('local-db:bots:model-chain-settings-reset', async (event) => {
    assertTrustedAppRendererEvent(event);
    const owner = captureBotOperationOwner();
    try {
      const state = await resetBotModelChainSettings();
      owner.assertCurrent();
      return { modelChain: state.value.modelChain, isCustomized: state.isCustomized };
    } catch {
      owner.assertCurrent();
      throwIpcError('INTERNAL', 'Could not restore Bot model defaults');
    }
  });

  registerRuntimeSettingsSection(createTeammateDefaultModelSettingsSection({
    readState: () => readBotModelChainSettingsState(),
    write: (modelChain, options) => writeBotModelChainSettings(modelChain, options),
    reset: options => resetBotModelChainSettings(options),
    resolve: resolveTeammateModelSelections,
    captureOwner: () => captureBotOperationOwner(),
  }));

  ipcMain.handle('local-db:bots:owns-project', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const workingDir = requireString(raw, 'workingDir');
    const owner = captureBotOperationOwner();
    try {
      const state = await ownTeammateProjectState(workingDir);
      owner.assertCurrent();
      return state === 'active' || state === 'stopped';
    } catch {
      owner.assertCurrent();
      throwIpcError('INTERNAL', 'Could not check Bot project ownership');
    }
  });

  ipcMain.handle('local-db:bots:list', async (event, raw: unknown) => {
    const remote = isDeviceLinkInvoke();
    if (!remote) assertTrustedAppRendererEvent(event);
    const client = tryGetDbClient();
    if (!client) throwIpcError('PRECONDITION_FAILED', 'DbClient not ready');
    const owner = captureBotOperationOwner();
    const welcomeContext = !remote && raw && typeof raw === 'object'
      ? normalizeBotWelcomeContext((raw as Record<string, unknown>).welcomeContext) : undefined;
    const locale = !remote && raw && typeof raw === 'object'
      ? readBotInvitationLocale((raw as Record<string, unknown>).locale) : undefined;
    await provisionDefaultBotForList(client, owner, welcomeContext, locale);
    const db = client.drizzle;
    const lastReadAtByBotId = remote ? new Map<string, number>() : mergeHostReadPositions(readLastReadAtMap(raw));
    const profiles = await db
      .select({ id: botProfiles.id, status: botProfiles.status })
      .from(botProfiles)
      .orderBy(desc(botProfiles.updatedAt));
    if (!remote) {
      for (const { id, status } of profiles) {
        if (status !== 'archived') queueBotInvitation(id);
      }
    }
    const results = [];
    const rosterSeeds = {};
    const topics = createTopicActivityReader(client, remote ? undefined : lastReadAtByBotId, rosterSeeds);
    for (const { id } of profiles) {
      owner.assertCurrent();
      results.push(await (remote
        ? readRemoteBotProfile(client, id, topics)
        : readProfile(client, id, lastReadAtByBotId.get(id) ?? null, topics)));
    }
    owner.assertCurrent();
    seedTopicReadPositions(rosterSeeds, seedBotReadPositions);
    return results.filter((profile) => profile !== null);
  });

  ipcMain.handle('local-db:bots:get', async (event, rawId: unknown) => {
    const remote = isDeviceLinkInvoke();
    if (!remote) assertTrustedAppRendererEvent(event);
    const client = getDbClient();
    const botId = requireString(rawId, 'botId');
    if (!remote) return readProfile(client, botId);
    const profile = await readRemoteBotProfile(client, botId);
    if (!profile) throwIpcError('NOT_FOUND', 'Bot 不存在');
    return profile;
  });

  ipcMain.handle('local-db:bots:project-repository', async (event, rawId: unknown, retry: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof retry !== 'boolean') throwIpcError('INVALID_PARAMS', 'Retry must be a boolean');
    return botProjectRepository(requireString(rawId, 'botId'), retry);
  });

  ipcMain.handle('local-db:bots:choose-avatar-source', async (event) => {
    assertTrustedAppRendererEvent(event);
    const boundary = captureBotOperationOwner();
    const owner = BrowserWindow.fromWebContents(event.sender);
    const source = await chooseAvatarSource({
      showAvatarOpenDialog: async () => {
        const options: OpenDialogOptions = {
          properties: ['openFile'],
          filters: [{ name: 'Images', extensions: COMPANION_AVATAR_FILE_EXTENSIONS }],
        };
        const selection = owner
          ? await dialog.showOpenDialog(owner, options)
          : await dialog.showOpenDialog(options);
        return selection.canceled ? null : selection.filePaths[0] ?? null;
      },
      readFile: (filePath) => fs.readFile(filePath),
      toSdrAvatar: toSdrAvatarImage,
    }, undefined, { allowGif: true });
    boundary.assertCurrent();
    return source;
  });

  ipcMain.handle('local-db:bots:choose-avatar', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const botId = readText(body.botId, 'botId', 128, true);
    const expectedAvatar = body.expectedAvatar === undefined ? undefined : readBotAvatar(body.expectedAvatar, true);
    const ownerBoundary = captureBotOperationOwner();
    const client = getDbClient();
    const db = client.drizzle;
    const [initial] = await db
      .select({ status: botProfiles.status })
      .from(botProfiles)
      .where(eq(botProfiles.id, botId))
      .limit(1);
    if (!initial) throwIpcError('NOT_FOUND', 'Bot 不存在');
    if (initial.status === 'archived') {
      throwIpcError('PRECONDITION_FAILED', '已停止的 Bot 不能修改头像');
    }
    let image = decodeBotAvatarImage(body.avatarImageBase64);
    if (!image) {
      const owner = BrowserWindow.fromWebContents(event.sender);
      const options: OpenDialogOptions = {
        properties: ['openFile'],
        filters: [{ name: 'Images', extensions: COMPANION_AVATAR_FILE_EXTENSIONS }],
      };
      const selection = owner
        ? await dialog.showOpenDialog(owner, options)
        : await dialog.showOpenDialog(options);
      ownerBoundary.assertCurrent();
      if (selection.canceled || !selection.filePaths[0]) return { canceled: true };

      let buffer: Buffer;
      try {
        buffer = await fs.readFile(selection.filePaths[0]);
      } catch {
        throwIpcError('INVALID_PARAMS', '头像文件无法读取');
      }
      image = { buffer, mimeType: validateBotAvatarBuffer(buffer) };
    }
    ownerBoundary.assertCurrent();

    return { canceled: false, profile: await setBotProfileAvatar(botId, image, undefined, expectedAvatar) };
  });

  ipcMain.handle('local-db:bots:search-history', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const botId = readText(body.botId, 'botId', 128, true);
    const query = readText(body.query, 'query', 500, true);
    const limit =
      typeof body.limit === 'number' && Number.isFinite(body.limit)
        ? Math.max(1, Math.min(50, Math.floor(body.limit)))
        : 20;
    return searchBotHistory(botId, query, limit);
  });

  ipcMain.handle('local-db:bots:create', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    if (body.prepareInvitation === true) {
      const owner = captureBotOperationOwner();
      const capabilities = body.capabilities && typeof body.capabilities === 'object' && !Array.isArray(body.capabilities)
        ? body.capabilities as Record<string, unknown> : {};
      const [primary] = await readEffectiveBotModelChain(capabilities);
      owner.assertCurrent();
      const available = primary && await validateTaskModel(primary);
      owner.assertCurrent();
      if (!available) throwIpcError('INVALID_PARAMS', 'Model route unavailable');
    }
    return createBotProfile(raw);
  });

  ipcMain.handle('local-db:bots:update', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    return updateBotProfile(raw, undefined, validateBotCapabilityAdditions);
  });

  ipcMain.handle('local-db:bots:retry-invitation', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    await updateBotProfile({ id: readText(raw, 'botId', 128, true), retryInvitation: true });
  });

  createBotCanonicalSessionImpl = createBotCanonicalSessionCore({
    captureOwner: () => ({ ...captureBotOperationOwner(), client: getDbClient() }),
    readPrimaryRoute: config => readEffectiveBotPrimaryRoute(config),
    reconcileProfileFolder: botId => reconcileBotProfileFolder(botId),
    closeSession: async id => getMakerIfReady()?.closeSession(id),
    onChanged: botId => broadcastBotProfileChanged({ botId, change: 'updated' }),
    warn: (message, fields) => log.warn(message, fields),
  });

  ipcMain.handle('local-db:bots:create-canonical-session', async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const body =
      raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const botId = readText(body.botId, 'botId', 128, true);
    if (!Object.prototype.hasOwnProperty.call(body, 'expectedCanonicalSessionId')) {
      throwIpcError('INVALID_PARAMS', 'expectedCanonicalSessionId 必须显式提供');
    }
    const expectedCanonicalSessionId =
      body.expectedCanonicalSessionId === null
        ? null
        : readText(body.expectedCanonicalSessionId, 'expectedCanonicalSessionId', 128, true);
    if (!Number.isInteger(body.expectedProfileVersion) || Number(body.expectedProfileVersion) < 1) {
      throwIpcError('INVALID_PARAMS', 'expectedProfileVersion 必须是正整数');
    }
    if (body.recoverMissingOnly !== undefined && typeof body.recoverMissingOnly !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'recoverMissingOnly 必须是 boolean');
    }
    return createBotCanonicalSession({
      botId,
      expectedCanonicalSessionId,
      expectedProfileVersion: Number(body.expectedProfileVersion),
      recoverMissingOnly: body.recoverMissingOnly === true,
    });
  });

  const memory = createBotMemoryCommands(getBotMemoryService(), () => captureBotOperationOwner(), isPassiveSharedUserDataInstance);
  for (const operation of ['list', 'set'] as const) {
    ipcMain.handle(`local-db:bots:projects:${operation}`, async (event, rawBotId: unknown, rawId?: unknown, rawLinked?: unknown) => {
      assertTrustedAppRendererEvent(event);
      const botId = readText(rawBotId, 'botId', 128, true);
      const access = await botLinkedProjectAccess(botId);
      if (operation === 'list') return access.read();
      const id = readText(rawId, 'projectId', 64, true);
      if (typeof rawLinked !== 'boolean') throwIpcError('INVALID_PARAMS', 'linked must be a boolean');
      return access.set(id, rawLinked);
    });
  }
  ipcMain.handle('local-db:bots:workbench:follow-scopes', async (event) => {
    assertTrustedAppRendererEvent(event);
    const owner = captureBotOperationOwner();
    return listBotFollowScopes({ ...owner, client: getDbClient() });
  });
  ipcMain.handle('local-db:bots:workbench:follow-scopes:v2', async (event) => {
    assertTrustedAppRendererEvent(event);
    const owner = captureBotOperationOwner();
    return listBotFollowScopesV2({ ...owner, client: getDbClient() });
  });
  ipcMain.handle('local-db:bots:tasks:set-owner', async (event, rawSessionId: unknown, rawBotId: unknown) => {
    assertTrustedAppRendererEvent(event);
    const sessionId = readText(rawSessionId, 'sessionId', 128, true);
    const botId = rawBotId === null ? null : readText(rawBotId, 'botId', 128, true);
    const owner = captureBotOperationOwner();
    const res = await setTaskBotAttachment(
      {
        client: getDbClient(),
        userDataDir: owner.userDataDir,
        assertCurrent: owner.assertCurrent,
        notifyBotChanged: (id) => {
          broadcastBotLinkedProjectsChanged(id);
          broadcastBotRemoteResourceChanged(id);
        },
      },
      { sessionIds: [sessionId], botId },
    );
    owner.assertCurrent();
    if (!res.ok) {
      if (res.errorCode === 'NOT_FOUND') throwIpcError('NOT_FOUND', res.message);
      if (res.errorCode === 'INVALID_ARGS' || res.errorCode === 'REMOTE_UNSUPPORTED') {
        throwIpcError('INVALID_PARAMS', res.message);
      }
      throwIpcError('PRECONDITION_FAILED', res.message);
    }
    return {
      botId: res.botId,
      updatedSessionIds: res.updatedSessionIds,
      unchangedSessionIds: res.unchangedSessionIds,
    };
  });
  const listSkills = (forConfigSync: boolean) => async (event: Electron.IpcMainInvokeEvent, rawBotId: unknown) => {
    assertTrustedAppRendererEvent(event);
    const botId = readText(rawBotId, 'botId', 128, true);
    const owner = captureBotOperationOwner();
    await getBotRemoteSettingsSource(botId);
    owner.assertCurrent();
    const skills = await listBotSkillsForBot(botId, { forConfigSync });
    owner.assertCurrent();
    return skills;
  };
  ipcMain.handle('local-db:bots:skills:list', listSkills(false));
  ipcMain.handle('local-db:bots:skills:list-for-sync', listSkills(true));
  ipcMain.handle('local-db:bots:memory:list', (event, id, query) => {
    assertTrustedAppRendererEvent(event);
    return memory.list(id, query);
  });
  ipcMain.handle('local-db:bots:memory:read', (event, id, filename) => {
    assertTrustedAppRendererEvent(event);
    return memory.read(id, filename);
  });
  ipcMain.handle('local-db:bots:memory:update', (event, input) => {
    assertTrustedAppRendererEvent(event);
    return memory.update(input);
  });
  ipcMain.handle('local-db:bots:memory:delete', (event, input) => {
    assertTrustedAppRendererEvent(event);
    return memory.delete(input);
  });

  ipcMain.handle('local-db:bots:dm-thread:ensure', async (event, raw: unknown) => {
    const remote = isDeviceLinkInvoke();
    if (!remote) {
      assertTrustedAppRendererEvent(event);
      if (isHostClientMode()) throwIpcError('UNSUPPORTED_CAPABILITY', 'Creating or reopening a topic requires the buddy’s permission writer');
    }
    const body = requireObject(raw, 'body');
    const botId = readText(body.botId, 'botId', 128, true);
    if (remote && await readRemoteBotSessionAccess(botId, 'bot') !== 'visible') throwIpcError('NOT_FOUND', 'Bot 不存在');
    const rootSessionId = readText(body.rootSessionId, 'rootSessionId', 128, true);
    const rootClientId = readText(body.rootClientId, 'rootClientId', 256, true);
    if (!parseBotDmThreadRouteKey(`dm-thread:${rootSessionId}:${rootClientId}`)) {
      throwIpcError('INVALID_PARAMS', '话题的原消息无效');
    }
    return ensureBotDmThreadSession({ botId, rootSessionId, rootClientId }, onCreatedTopic);
  });
  ipcMain.handle('local-db:bots:dm-thread:list', async (event, raw: unknown) => {
    const remote = isDeviceLinkInvoke();
    if (!remote) {
      assertTrustedAppRendererEvent(event);
      if (isHostClientMode()) throwIpcError('UNSUPPORTED_CAPABILITY', 'Listing topics requires the writer for pending message settlements');
    }
    const body = requireObject(raw, 'body');
    const botId = readText(body.botId, 'botId', 128, true);
    if (remote && await readRemoteBotSessionAccess(botId, 'bot') !== 'visible') throwIpcError('NOT_FOUND', 'Bot 不存在');
    const rootSessionId = readText(body.rootSessionId, 'rootSessionId', 128, true);
    return listBotDmThreads(botId, rootSessionId);
  });

  ipcMain.handle('local-db:bots:history', async (event, rawBotId: unknown) => {
    assertTrustedAppRendererEvent(event);
    const botId = readText(rawBotId, 'botId', 128, true);
    return readCompanionHistory({ ...captureBotOperationOwner(), client: getDbClient() }, botId);
  });
}
