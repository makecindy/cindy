import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import { fastModeToStorage } from '@cindy/maker-shared';
import {
  botGroupLaneRouteKey, botGroupPlanRouteKey, chatGroupLaneRouteKey, chatGroupTalkRouteKey,
  chatGroupThreadRouteKey, effectiveBotLanePermissionMode, groupLaneOfRouteKey, groupLaneUsesChatWorkspace,
  isReadOnlyProjectGroupLane, type ChatLaneAccess,
} from '../../../shared/botGroupChat.js';
import { groupBotModelRoute, type GroupBotModelRouteOverride } from '../../../shared/groupBotSettings.js';
import type { BotModelRoute } from '../../../shared/botModelChain.js';
import { botProfileDir, ensureBotChatOnlyWorkspaceDir } from '../../maker-ipc/botProfileFolder.js';
import { isExpandedModelGroupId } from '../../../shared/modelGroups.js';
import type { readEffectiveBotPrimaryRoute } from '../../maker-host/bot-model-chain-settings-store.js';
import { SessionEffortUnsupportedError } from '../../maker-ipc/sessionExecutionSelection.js';
import { resolveBusinessSessionId } from '../../sessionIds.js';
import type { getDbClient } from '../client/current.js';
import type { BotGroupsCreateLaneResult } from '../client/tx/types.js';
import { botProfileVersions, botProfiles, botSessionLinks, sessions } from '../schema.js';
import { openSession } from '../sessionOpening.js';
import { parseJson } from './botProfileWriterCore.js';
import { botSessionAgentKind, botSessionPayload, botSessionRouteFields } from './botSessionCore.js';

export type EnsureBotGroupLaneResult =
  | { ok: true; sessionId: string; workingDir?: string; created: boolean; replacedSessionId?: string; permissionSynced?: boolean }
  | { ok: false; errorCode: 'MEMBER_UNAVAILABLE' | 'NO_MODEL' | 'READ_ONLY_ENGINE_UNSUPPORTED' | 'EFFORT_UNSUPPORTED'; message: string };

const READ_ONLY_ENGINE_UNSUPPORTED = {
  ok: false, errorCode: 'READ_ONLY_ENGINE_UNSUPPORTED', message: 'Read-only project access requires a supported local engine',
} as const;

function readOnlyLaneEngineUnsupported(routeKey: string, route: { agentKind: string | null; agentDeviceId?: string | null }): boolean {
  return isReadOnlyProjectGroupLane(routeKey) && (route.agentKind === 'acp' || !!route.agentDeviceId);
}

export interface BotGroupLaneInput {
  botId: string;
  groupId: string;
  title: string;
  chatAccess?: ChatLaneAccess;
  plan?: { planId: string; workDir: string; sessionId?: string };
  threadRootId?: string;
  talkPlanId?: string;
  personalDigest?: boolean;
  projectDir?: string;
  continueConversation?: boolean;
  modelRoute?: GroupBotModelRouteOverride | null;
}

export interface BotGroupLanePorts {
  captureOwner(): { userDataDir: string; assertCurrent(): void };
  db(): ReturnType<typeof getDbClient>;
  readPrimaryRoute: typeof readEffectiveBotPrimaryRoute;
  syncLanePermission(sessionId: string): Promise<void>;
  syncLinkedPermissions(sessionId: string): Promise<void>;
  sessionCreated(sessionId: string): void;
  sessionArchived(sessionId: string): void;
}

export async function ensureBotGroupLane(
  ports: BotGroupLanePorts,
  input: BotGroupLaneInput,
  registeredProject?: (dir: string) => Promise<string | null>,
): Promise<EnsureBotGroupLaneResult> {
  const owner = ports.captureOwner();
  const client = ports.db();
  const db = client.drizzle;
  const routeKey = input.personalDigest && input.chatAccess
    ? `${chatGroupLaneRouteKey(input.groupId,input.chatAccess)}:personal-digest`
    : input.plan
    ? input.chatAccess ? `${chatGroupLaneRouteKey(input.groupId, input.chatAccess)}:plan:${input.plan.planId}` : botGroupPlanRouteKey(input.groupId, input.plan.planId)
    : input.chatAccess && input.talkPlanId ? chatGroupTalkRouteKey(input.groupId, input.chatAccess, input.talkPlanId)
    : input.chatAccess && input.threadRootId ? chatGroupThreadRouteKey(input.groupId, input.chatAccess, input.threadRootId)
    : input.chatAccess ? chatGroupLaneRouteKey(input.groupId, input.chatAccess) : botGroupLaneRouteKey(input.groupId);
  const [existing] = await db
    .select({
      sessionId: botSessionLinks.sessionId,
      workingDir: sessions.workingDir,
      projectDir: sessions.projectDir,
      workspaceKind: sessions.workspaceKind,
      model: sessions.model,
      agentKind: sessions.agentKind,
      agentDeviceId: sessions.agentDeviceId,
      providerId: sessions.providerId,
      effort: sessions.effort,
      fastMode: sessions.fastMode,
    })
    .from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(
      eq(botSessionLinks.botId, input.botId),
      eq(botSessionLinks.role, 'group'),
      eq(botSessionLinks.routeKey, routeKey),
      isNull(botSessionLinks.archivedAt),
      eq(sessions.source, 'bot'),
      eq(sessions.status, 'active'),
    ))
    .limit(1);
  let wantedProject = input.projectDir ?? null;
  if (input.continueConversation && existing?.projectDir && registeredProject)
    wantedProject = await registeredProject(existing.projectDir) ?? wantedProject;
  const conversationOnly = groupLaneUsesChatWorkspace(routeKey);
  const chatDir = conversationOnly ? await ensureBotChatOnlyWorkspaceDir(owner.userDataDir, input.botId, groupLaneOfRouteKey(routeKey)) : null;
  owner.assertCurrent();
  const priorProject = existing?.projectDir ?? (existing?.workspaceKind === 'project' ? existing.workingDir : null);
  const legacyHome = !wantedProject && existing?.workingDir === path.join(botProfileDir(owner.userDataDir, input.botId), 'workspace');
  const overrideRoute = input.modelRoute ? groupBotModelRoute(input.modelRoute) : null;
  const overrideEffortChosen = input.modelRoute?.effort != null;

  let loadedConfig: Record<string, unknown> | null = null;
  let loadedPrimaryRoute: BotModelRoute | null = null;
  let loadedForExisting = false;
  const loadProfileRoute = async (forExisting = false): Promise<
    | { ok: true; config: Record<string, unknown>; primaryRoute: BotModelRoute }
    | { ok: false; errorCode: 'MEMBER_UNAVAILABLE' | 'NO_MODEL'; message: string }
  > => {
    if (loadedConfig && loadedPrimaryRoute && (forExisting || !loadedForExisting)) {
      return { ok: true, config: loadedConfig, primaryRoute: loadedPrimaryRoute };
    }
    const [profile] = await db.select().from(botProfiles).where(eq(botProfiles.id, input.botId)).limit(1);
    if (!profile || profile.status !== 'active') {
      return { ok: false, errorCode: 'MEMBER_UNAVAILABLE', message: '伙伴当前不可用' };
    }
    const [profileVersion] = await db
      .select()
      .from(botProfileVersions)
      .where(and(
        eq(botProfileVersions.botId, input.botId),
        eq(botProfileVersions.version, profile.currentVersion),
      ))
      .limit(1);
    if (!profileVersion) return { ok: false, errorCode: 'MEMBER_UNAVAILABLE', message: '伙伴资料版本不存在' };
    const config = parseJson(profileVersion.capabilitiesJson);
    const primaryRoute = overrideRoute
      ? (overrideRoute.modelGroup
          ? (await ports.readPrimaryRoute({ ...config, modelChainOverride: [overrideRoute] }, undefined, {
              localOnly: isReadOnlyProjectGroupLane(routeKey), ignoreSavedEffort: forExisting && !overrideEffortChosen,
            })) ?? overrideRoute
          : overrideRoute)
      : await ports.readPrimaryRoute(config, undefined, {
          localOnly: isReadOnlyProjectGroupLane(routeKey), ignoreSavedEffort: forExisting,
        });
    if (!primaryRoute) return { ok: false, errorCode: 'NO_MODEL', message: '伙伴还没有可用模型' };
    loadedConfig = config;
    loadedPrimaryRoute = primaryRoute;
    loadedForExisting = forExisting && isExpandedModelGroupId(primaryRoute.modelGroup ?? '');
    return { ok: true, config, primaryRoute };
  };

  let modelChanged = false;
  if (existing && overrideRoute) {
    const resolvedOverride = overrideRoute.modelGroup
      ? ((await loadProfileRoute(true)).ok ? loadedPrimaryRoute ?? overrideRoute : overrideRoute)
      : overrideRoute;
    owner.assertCurrent();
    modelChanged = (
      existing.model !== resolvedOverride.model
      || existing.agentKind !== botSessionAgentKind(resolvedOverride)
      || (existing.agentDeviceId ?? null) !== (resolvedOverride.agentDeviceId ?? null)
      || (resolvedOverride.providerId !== null && existing.providerId !== resolvedOverride.providerId)
      || (overrideEffortChosen && (!resolvedOverride.modelGroup || !!resolvedOverride.effort) && existing.effort !== resolvedOverride.effort)
      || fastModeToStorage(existing.fastMode) !== fastModeToStorage(resolvedOverride.fastMode)
    );
  } else if (existing && input.modelRoute === null) {
    const loaded = await loadProfileRoute(true);
    owner.assertCurrent();
    if (loaded.ok) {
      const expected = botSessionRouteFields(loaded.config, loaded.primaryRoute);
      modelChanged = (
        existing.model !== expected.model
        || existing.agentKind !== expected.agentKind
        || (existing.agentDeviceId ?? null) !== (expected.agentDeviceId ?? null)
        || (expected.providerId !== undefined && existing.providerId !== expected.providerId)
        || (expected.effort !== undefined && existing.effort !== expected.effort)
        || fastModeToStorage(existing.fastMode) !== fastModeToStorage(expected.fastMode)
      );
    }
  }
  if (existing && !overrideRoute && !modelChanged && readOnlyLaneEngineUnsupported(routeKey, existing)) {
    const loaded = await loadProfileRoute(true);
    owner.assertCurrent();
    if (loaded.ok && loaded.primaryRoute.modelGroup) {
      const expected = botSessionRouteFields(loaded.config, loaded.primaryRoute);
      modelChanged = !readOnlyLaneEngineUnsupported(routeKey, expected);
    }
  }
  const moves = !!existing && (chatDir
    ? existing.workingDir !== chatDir || priorProject !== wantedProject || modelChanged
    : (!input.plan && (priorProject !== wantedProject || legacyHome)) || modelChanged);
  if (existing && !moves) {
    if (readOnlyLaneEngineUnsupported(routeKey, existing)) {
      const loaded = await loadProfileRoute(true);
      owner.assertCurrent();
      if (!loaded.ok) return loaded;
      if (readOnlyLaneEngineUnsupported(routeKey, botSessionRouteFields(loaded.config, loaded.primaryRoute))) return READ_ONLY_ENGINE_UNSUPPORTED;
    }
    await ports.syncLanePermission(existing.sessionId);
    owner.assertCurrent();
    return { ok: true, sessionId: existing.sessionId, workingDir: existing.workingDir ?? undefined, created: false, permissionSynced: true };
  }
  const loaded = await loadProfileRoute();
  owner.assertCurrent();
  if (!loaded.ok) return loaded;
  const routeFields = botSessionRouteFields(loaded.config, loaded.primaryRoute);
  if (readOnlyLaneEngineUnsupported(routeKey, routeFields)) return READ_ONLY_ENGINE_UNSUPPORTED;
  routeFields.permissionMode = effectiveBotLanePermissionMode(routeFields.permissionMode, 'group', routeKey);
  const workspaceKind = wantedProject && !conversationOnly ? ('project' as const) : ('dialogue' as const);
  const now = Date.now();
  const sessionId = resolveBusinessSessionId(input.plan?.sessionId);
  const opened = await openSession({ id: sessionId, now, source: 'bot', assertCurrent: owner.assertCurrent,
    body: { title: input.title, workspaceKind, projectDir: wantedProject,
      workingDir: chatDir || input.plan?.workDir || wantedProject || undefined, ...routeFields },
  }, async row => client.tx<BotGroupsCreateLaneResult>('bots.createGroupLane', {
    botId: input.botId,
    groupId: input.groupId,
    routeKey,
    ...(moves ? { replaceSessionId: existing.sessionId } : {}),
    session: botSessionPayload(row),
  })).catch((error: unknown) => {
    if (input.chatAccess && error instanceof SessionEffortUnsupportedError) return null;
    throw error;
  });
  owner.assertCurrent();
  if (!opened) return { ok: false, errorCode: 'EFFORT_UNSUPPORTED', message: 'RUNTIME_ERROR' };
  const { row, value: result } = opened;
  if (result.permissionRepairCanonicalSessionId) {
    await ports.syncLinkedPermissions(result.permissionRepairCanonicalSessionId);
    owner.assertCurrent();
  }
  if (result.created) ports.sessionCreated(result.sessionId);
  if (result.replacedSessionId) ports.sessionArchived(result.replacedSessionId);
  const workingDir = result.sessionId === row.id ? row.workingDir : (await db.select({ workingDir: sessions.workingDir })
    .from(sessions).where(eq(sessions.id, result.sessionId)).limit(1))[0]?.workingDir;
  owner.assertCurrent();
  return { ok: true, sessionId: result.sessionId, workingDir: workingDir ?? undefined, created: result.created,
    ...(result.replacedSessionId ? { replacedSessionId: result.replacedSessionId } : {}) };
}
