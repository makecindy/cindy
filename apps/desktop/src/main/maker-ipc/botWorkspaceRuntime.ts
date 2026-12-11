import { stat } from 'node:fs/promises';

import { eq } from 'drizzle-orm';

import { ensureDialogueWorkspaceDir, isManagedDialogueWorkspace } from '../localDb/dialogueWorkspace.js';
import { teammateWorkspaceDir } from './botProjectMemory.js';
import { registeredTaskProject } from '../mcp-integrations/projectManagementCore.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';
import { ensureBotChatOnlyWorkspaceDir, ensureBotWorkspaceDir } from './botProfileFolder.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { botGroupPlans, botSessionLinks, sessions } from '../localDb/schema.js';
import { readTeammateProjectMode } from '../localDb/botProjectMode.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { getUserDataDir } from '../userDataPath.js';
import { botGroupPlanRouteKey, groupLaneOfRouteKey, groupLaneUsesChatWorkspace, isReadOnlyProjectGroupLane, parseBotGroupPlanRouteKey } from '../../shared/botGroupChat.js';

export interface BotWorkspaceRuntimeDeps {
  ensureWorkspaceDir?: typeof ensureBotWorkspaceDir;
  registeredProject?: typeof registeredTaskProject;
  dialogueWorkspace?: typeof ensureDialogueWorkspaceDir;
  ownerUserDataPath?: () => string;
  legacyUserDataPath?: () => string;
  isDirectory?: (dir: string) => Promise<boolean>;
  assertWritable?: () => void;
}

export async function privateBotWorkspace(botId: string, projectMode: boolean, deps: BotWorkspaceRuntimeDeps = {}) {
  const root = (deps.ownerUserDataPath ?? ownerScopedUserDataPath)();
  if (projectMode) {
    const workspace = teammateWorkspaceDir(root, botId);
    const projectDir = await (deps.registeredProject ?? registeredTaskProject)(workspace);
    const workingDir = projectDir ?? (await (deps.isDirectory ?? isExistingDirectory)(workspace) ? workspace : undefined);
    return { projectDir, workspaceKind: projectDir ? 'project' as const : 'dialogue' as const, workingDir };
  }
  const workingDir = await (deps.ensureWorkspaceDir ?? ensureBotWorkspaceDir)(
    root, botId, (deps.legacyUserDataPath ?? getUserDataDir)(), deps.assertWritable,
  );
  return { projectDir: null, workspaceKind: 'dialogue' as const, workingDir };
}

export class BotPlanWorkDirUnavailableError extends Error {
  readonly code = 'BOT_GROUP_WORKDIR_UNAVAILABLE';
  constructor() {
    super('分工的工作目录不可用');
  }
}

async function isExistingDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

export async function prepareBotWorkspaceRuntime(
  opts: MakerSessionCreateOpts,
  deps: BotWorkspaceRuntimeDeps = {},
): Promise<void> {
  const sessionId = opts.id;
  if (!sessionId) return;

  const owner = getCurrentDbClientSnapshot();
  if (!owner) throw new Error('DbClient not ready');
  const ownerScope = activeOwnerScopeKey();
  const isCurrent = () => getCurrentDbClientSnapshot() === owner
    && activeOwnerScopeKey() === ownerScope && !isAppSessionBoundaryPending();
  if (!isCurrent()) return;
  const db = owner.client.drizzle;
  const link = await db
    .select({ botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey })
    .from(botSessionLinks)
    .where(eq(botSessionLinks.sessionId, sessionId))
    .limit(1);
  if (!isCurrent()) return;
  const botId = link[0]?.botId;
  if (!botId || link[0]?.role === 'collab') return;

  const ownerUserDataPath = deps.ownerUserDataPath ?? ownerScopedUserDataPath;
  const groupRouteKey = link[0]?.role === 'group' ? link[0].routeKey : null;
  const [lane] = groupRouteKey ? await db.select({
    workingDir: sessions.workingDir, workspaceKind: sessions.workspaceKind, projectDir: sessions.projectDir,
  }).from(sessions).where(eq(sessions.id, sessionId)).limit(1) : [];
  if (!isCurrent()) return;
  if (groupRouteKey && groupLaneUsesChatWorkspace(groupRouteKey)) {
    const workingDir = await ensureBotChatOnlyWorkspaceDir(ownerUserDataPath(), botId, groupLaneOfRouteKey(groupRouteKey));
    if (!isCurrent()) return;
    opts.workingDir = workingDir;
    opts.workspaceKind = 'dialogue';
    opts.projectDir = lane?.projectDir ?? undefined;
    opts.remoteHostId = undefined;
    return;
  }

  const planRoute = parseBotGroupPlanRouteKey(groupRouteKey);
  if (planRoute) {
    let workDir: string | null | undefined;
    if (groupRouteKey === botGroupPlanRouteKey(planRoute.groupId, planRoute.planId)) {
      const [plan] = await db
        .select({ groupId: botGroupPlans.groupId, workDir: botGroupPlans.workDir })
        .from(botGroupPlans)
        .where(eq(botGroupPlans.id, planRoute.planId))
        .limit(1);
      if (!isCurrent()) return;
      workDir = plan && plan.groupId === planRoute.groupId ? plan.workDir : null;
    } else {
      workDir = lane?.workingDir;
    }
    const isDirectory = deps.isDirectory ?? isExistingDirectory;
    const available = workDir && await isDirectory(workDir);
    if (!isCurrent()) return;
    if (!workDir || !available) throw new BotPlanWorkDirUnavailableError();
    opts.workingDir = workDir;
    opts.workspaceKind = lane?.workspaceKind === 'dialogue' ? 'dialogue' : 'project';
    opts.projectDir = lane?.projectDir ?? undefined;
    opts.remoteHostId = undefined;
    return;
  }

  if (groupRouteKey && lane?.workingDir) {
    const isDirectory = deps.isDirectory ?? isExistingDirectory;
    const available = await isDirectory(lane.workingDir);
    if (!isCurrent()) return;
    if (!available) throw new BotPlanWorkDirUnavailableError();
    opts.workingDir = lane.workingDir;
    opts.workspaceKind = lane.workspaceKind === 'dialogue' ? 'dialogue' : 'project';
    opts.projectDir = lane.projectDir ?? undefined;
    opts.remoteHostId = undefined;
    if (isReadOnlyProjectGroupLane(groupRouteKey)) {
      opts.readOnlyTools = true;
      opts.permissionMode = 'ask';
    }
    return;
  }
  const projectMode = await readTeammateProjectMode(botId, owner.client);
  if (!isCurrent()) return;
  const ownerChanged = new Error('OWNER_CHANGED');
  const workspace = await privateBotWorkspace(botId, projectMode, {
    ...deps,
    assertWritable: () => {
      if (!isCurrent()) throw ownerChanged;
      deps.assertWritable?.();
    },
  }).catch(error => {
    if (error !== ownerChanged) throw error;
  });
  if (!workspace || !isCurrent()) return;
  const [stored] = await db.select({ workspaceKind: sessions.workspaceKind, projectDir: sessions.projectDir,
    workingDir: sessions.workingDir, createdAt: sessions.createdAt }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  if (!isCurrent()) return;
  let dir = workspace.workingDir;
  if (!dir) {
    const storedDir = stored?.workingDir;
    const reuse = storedDir && isManagedDialogueWorkspace(storedDir) && await isExistingDirectory(storedDir);
    if (!isCurrent()) return;
    dir = reuse ? storedDir : (deps.dialogueWorkspace ?? ensureDialogueWorkspaceDir)(sessionId, stored?.createdAt ?? Date.now());
  }
  opts.workingDir = dir;
  opts.workspaceKind = workspace.workspaceKind;
  opts.projectDir = workspace.projectDir ?? undefined;
  opts.remoteHostId = undefined;
  if (stored && (stored.workspaceKind !== workspace.workspaceKind || stored.projectDir !== workspace.projectDir || stored.workingDir !== dir)) {
    await db.update(sessions).set({ workingDir: dir, workspaceKind: workspace.workspaceKind, projectDir: workspace.projectDir })
      .where(eq(sessions.id, sessionId));
  }
}

export { readTeammateProjectMode };
