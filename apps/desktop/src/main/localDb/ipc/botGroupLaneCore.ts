import path from 'node:path';
import { and, eq, isNull } from 'drizzle-orm';
import {
  botGroupLaneRouteKey, botGroupPlanRouteKey, chatGroupLaneRouteKey, chatGroupTalkRouteKey,
  chatGroupThreadRouteKey, groupLaneGuestPolicy, groupLaneOfRouteKey, groupLaneUsesChatWorkspace,
  isReadOnlyProjectGroupLane, type ChatLaneAccess,
} from '../../../shared/botGroupChat.js';
import type { GroupBotModelRouteOverride } from '../../../shared/groupBotSettings.js';
import type { BotModelRoute } from '../../../shared/botModelChain.js';
import { botProfileDir, ensureBotChatOnlyWorkspaceDir } from '../../maker-ipc/botProfileFolder.js';
import type { readEffectiveBotPrimaryRoute } from '../../maker-host/bot-model-chain-settings-store.js';
import { resolveBusinessSessionId } from '../../sessionIds.js';
import type { getDbClient } from '../client/current.js';
import type { BotGroupsCreateLaneResult } from '../client/tx/types.js';
import { botProfileVersions, botProfiles, botSessionLinks, sessions } from '../schema.js';
import { openSession } from '../sessionOpening.js';
import { parseJson } from './botProfileWriterCore.js';
import { botSessionAgentKind, botSessionPayload, botSessionRouteFields } from './botSessionCore.js';

export type EnsureBotGroupLaneResult =
  | { ok: true; sessionId: string; workingDir?: string; created: boolean; replacedSessionId?: string; permissionSynced?: boolean }
  | { ok: false; errorCode: 'MEMBER_UNAVAILABLE' | 'NO_MODEL'; message: string };

/**
 * The Bot's isolated lane for one group chat (docs/product-rules/bot-group-chat.md).
 * Same Profile, Home workspace and model chain as the canonical Chat; never a
 * second canonical Session. Group work is listed under its companion project.
 *
 * With `plan`, the Bot's 分工 Session for that plan instead (§7.4): same Profile and
 * model chain, but it works in the plan's recorded work directory. A worktree plan
 * passes the Session id the worktree was registered for.
 *
 * With `threadRootId` (server groups only), the Bot's own lane for that Thread: same
 * Profile, model chain and working place as the group lane, but its own context.
 *
 * With `talkPlanId` (server groups only), the Bot's own lane for that queue: like a Thread
 * lane, it talks in the group lane's place with its own context; no project folder.
 *
 * With `projectDir` (the group's project folder on this computer), a V2 teammate's group and
 * Thread lanes that answer its owner work in that folder instead of the Home workspace, like an
 * ordinary task there (bot-group-chat.md §7.5). The lane follows the folder: one created
 * elsewhere is archived and replaced.
 */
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
  /** Optional host-local per-group model override; null/undefined = follow companion's own model chain. */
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

function overrideToBotModelRoute(override: GroupBotModelRouteOverride): BotModelRoute {
  const harness: BotModelRoute['harness'] = override.agentKind === 'claude-code' ? 'claude' : override.agentKind;
  return {
    harness,
    model: override.model,
    providerId: override.providerId ?? null,
    effort: (override.effort as BotModelRoute['effort']) ?? undefined,
    fastMode: override.fastMode ?? false,
    modelGroup: override.modelGroup ?? undefined,
  };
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
  const overrideRoute = input.modelRoute ? overrideToBotModelRoute(input.modelRoute) : null;

  let loadedConfig: Record<string, unknown> | null = null;
  let loadedPrimaryRoute: BotModelRoute | null = null;
  const loadProfileRoute = async (): Promise<
    | { ok: true; config: Record<string, unknown>; primaryRoute: BotModelRoute }
    | { ok: false; errorCode: 'MEMBER_UNAVAILABLE' | 'NO_MODEL'; message: string }
  > => {
    if (loadedConfig && loadedPrimaryRoute) {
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
    const primaryRoute = overrideRoute ?? await ports.readPrimaryRoute(config);
    if (!primaryRoute) return { ok: false, errorCode: 'NO_MODEL', message: '伙伴还没有可用模型' };
    loadedConfig = config;
    loadedPrimaryRoute = primaryRoute;
    return { ok: true, config, primaryRoute };
  };

  let modelChanged = false;
  if (existing && overrideRoute) {
    modelChanged = (
      existing.model !== overrideRoute.model
      || existing.agentKind !== botSessionAgentKind(overrideRoute)
      || (overrideRoute.providerId !== null && existing.providerId !== overrideRoute.providerId)
      || (overrideRoute.effort !== undefined && existing.effort !== overrideRoute.effort)
      || existing.fastMode !== Boolean(overrideRoute.fastMode)
    );
  } else if (existing && input.modelRoute === null) {
    // Explicit "follow buddy": detect when a lane previously ran on a custom override
    // (or stale model) and replace it so resetting to follow buddy takes effect immediately.
    const loaded = await loadProfileRoute();
    owner.assertCurrent();
    if (loaded.ok) {
      const expected = botSessionRouteFields(loaded.config, loaded.primaryRoute);
      modelChanged = (
        existing.model !== expected.model
        || existing.agentKind !== expected.agentKind
        || (expected.providerId !== undefined && existing.providerId !== expected.providerId)
        || (expected.effort !== undefined && existing.effort !== expected.effort)
      );
    }
  }
  const moves = !!existing && (chatDir
    ? existing.workingDir !== chatDir || priorProject !== wantedProject || modelChanged
    : (!input.plan && (priorProject !== wantedProject || legacyHome)) || modelChanged);
  if (existing && !moves) {
    await ports.syncLanePermission(existing.sessionId);
    owner.assertCurrent();
    return { ok: true, sessionId: existing.sessionId, workingDir: existing.workingDir ?? undefined, created: false, permissionSynced: true };
  }
  const loaded = await loadProfileRoute();
  owner.assertCurrent();
  if (!loaded.ok) return loaded;
  const routeFields = botSessionRouteFields(loaded.config, loaded.primaryRoute);
  const guestPolicy = groupLaneGuestPolicy(routeKey);
  if (isReadOnlyProjectGroupLane(routeKey)) {
    routeFields.permissionMode = 'ask';
  } else if (guestPolicy === 'auto' && routeFields.permissionMode === 'bypassPermissions') {
    routeFields.permissionMode = 'auto';
  }
  const workspaceKind = wantedProject && !conversationOnly ? ('project' as const) : ('dialogue' as const);
  const now = Date.now();
  const sessionId = resolveBusinessSessionId(input.plan?.sessionId);
  const { row, value: result } = await openSession({ id: sessionId, now, source: 'bot', assertCurrent: owner.assertCurrent,
    body: { title: input.title, workspaceKind, projectDir: wantedProject,
      workingDir: chatDir || input.plan?.workDir || wantedProject || undefined, ...routeFields },
  }, async row => client.tx<BotGroupsCreateLaneResult>('bots.createGroupLane', {
    botId: input.botId,
    groupId: input.groupId,
    routeKey,
    ...(moves ? { replaceSessionId: existing.sessionId } : {}),
    session: botSessionPayload(row),
  }));
  owner.assertCurrent();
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
