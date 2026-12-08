import { stat } from 'node:fs/promises';

import { and, eq } from 'drizzle-orm';

import { ensureDialogueWorkspaceDir, isManagedDialogueWorkspace } from '../localDb/dialogueWorkspace.js';
import { teammateWorkspaceDir } from './botProjectMemory.js';
import { registeredTaskProject } from '../mcp-integrations/projectManagementCore.js';
import type { MakerSessionCreateOpts } from './sessionRequest.js';
import { ensureBotChatOnlyWorkspaceDir, ensureBotWorkspaceDir } from './botProfileFolder.js';
import { getDbClient } from '../localDb/client/current.js';
import { botGroupPlans, botProfileVersions, botProfiles, botSessionLinks, sessions } from '../localDb/schema.js';
import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { getUserDataDir } from '../userDataPath.js';
import { botGroupPlanRouteKey, groupLaneOfRouteKey, groupLaneUsesChatWorkspace, isReadOnlyProjectGroupLane, parseBotGroupPlanRouteKey } from '../../shared/botGroupChat.js';

export interface BotWorkspaceRuntimeDeps {
  ensureWorkspaceDir?: typeof ensureBotWorkspaceDir;
  registeredProject?: typeof registeredTaskProject;
  dialogueWorkspace?: typeof ensureDialogueWorkspaceDir;
  ownerUserDataPath?: () => string;
  legacyUserDataPath?: () => string;
  isDirectory?: (dir: string) => Promise<boolean>;
}

export async function privateBotWorkspace(botId: string, projectMode: boolean, deps: BotWorkspaceRuntimeDeps = {}) {
  const root = (deps.ownerUserDataPath ?? ownerScopedUserDataPath)();
  if (projectMode) {
    const workspace = teammateWorkspaceDir(root, botId);
    const projectDir = await (deps.registeredProject ?? registeredTaskProject)(workspace);
    const workingDir = projectDir ?? (await probeWorkspace(deps, workspace) ? workspace : undefined);
    return { projectDir, workspaceKind: projectDir ? 'project' as const : 'dialogue' as const, workingDir };
  }
  const workingDir = await (deps.ensureWorkspaceDir ?? ensureBotWorkspaceDir)(root, botId, (deps.legacyUserDataPath ?? getUserDataDir)());
  return { projectDir: null, workspaceKind: 'dialogue' as const, workingDir };
}

async function probeWorkspace(deps: BotWorkspaceRuntimeDeps, dir: string): Promise<boolean> {
  try {
    return await (deps.isDirectory ?? isExistingDirectory)(dir);
  } catch (error) {
    throw workspaceUnavailable(error);
  }
}

export class BotPlanWorkDirUnavailableError extends Error {
  readonly code = 'BOT_GROUP_WORKDIR_UNAVAILABLE';
  constructor() {
    super('[BOT_GROUP_WORKDIR_UNAVAILABLE] 分工的工作目录不可用');
  }
}

export function isBotPlanWorkDirUnavailableText(value: unknown): boolean {
  return typeof value === 'string' && value.includes('[BOT_GROUP_WORKDIR_UNAVAILABLE]');
}

async function isExistingDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

function workspaceUnavailable(cause: unknown): Error {
  return Object.assign(createIpcError('PRECONDITION_FAILED', '[BOT_WORKDIR_UNAVAILABLE] 伙伴的工作目录不可用，请检查存放伙伴工作区的磁盘或权限'), { cause });
}

async function groupWorkspaceUsable(isDirectory: (dir: string) => Promise<boolean>, dir: string): Promise<boolean> {
  try {
    return await isDirectory(dir);
  } catch {
    throw new BotPlanWorkDirUnavailableError();
  }
}

export async function prepareBotWorkspaceRuntime(
  opts: MakerSessionCreateOpts,
  deps: BotWorkspaceRuntimeDeps = {},
): Promise<void> {
  const sessionId = opts.id;
  if (!sessionId) return;

  const db = getDbClient().drizzle;
  const link = await db
    .select({ botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey })
    .from(botSessionLinks)
    .where(eq(botSessionLinks.sessionId, sessionId))
    .limit(1);
  const botId = link[0]?.botId;
  if (!botId || link[0]?.role === 'collab') return;

  const ownerUserDataPath = deps.ownerUserDataPath ?? ownerScopedUserDataPath;
  const groupRouteKey = link[0]?.role === 'group' ? link[0].routeKey : null;
  const [lane] = groupRouteKey ? await db.select({
    workingDir: sessions.workingDir, workspaceKind: sessions.workspaceKind, projectDir: sessions.projectDir,
  }).from(sessions).where(eq(sessions.id, sessionId)).limit(1) : [];
  if (groupRouteKey && groupLaneUsesChatWorkspace(groupRouteKey)) {
    opts.workingDir = await ensureBotChatOnlyWorkspaceDir(ownerUserDataPath(), botId, groupLaneOfRouteKey(groupRouteKey));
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
      workDir = plan && plan.groupId === planRoute.groupId ? plan.workDir : null;
    } else {
      workDir = lane?.workingDir;
    }
    const isDirectory = deps.isDirectory ?? isExistingDirectory;
    if (!workDir || !(await groupWorkspaceUsable(isDirectory, workDir))) throw new BotPlanWorkDirUnavailableError();
    opts.workingDir = workDir;
    opts.workspaceKind = lane?.workspaceKind === 'dialogue' ? 'dialogue' : 'project';
    opts.projectDir = lane?.projectDir ?? undefined;
    opts.remoteHostId = undefined;
    return;
  }

  if (groupRouteKey && lane?.workingDir) {
    const isDirectory = deps.isDirectory ?? isExistingDirectory;
    if (!(await groupWorkspaceUsable(isDirectory, lane.workingDir))) throw new BotPlanWorkDirUnavailableError();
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
  const workspace = await privateBotWorkspace(botId, await readTeammateProjectMode(botId), deps);
  const [stored] = await db.select({ workspaceKind: sessions.workspaceKind, projectDir: sessions.projectDir,
    workingDir: sessions.workingDir, createdAt: sessions.createdAt }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  let dir = workspace.workingDir;
  if (!dir) {
    dir = stored?.workingDir && isManagedDialogueWorkspace(stored.workingDir) && await probeWorkspace(deps, stored.workingDir)
      ? stored.workingDir : (deps.dialogueWorkspace ?? ensureDialogueWorkspaceDir)(sessionId, stored?.createdAt ?? Date.now());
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

export async function readTeammateProjectMode(botId: string): Promise<boolean> {
  const [row] = await getDbClient().drizzle
    .select({ config: botProfileVersions.capabilitiesJson })
    .from(botProfiles)
    .innerJoin(botProfileVersions, and(
      eq(botProfileVersions.botId, botProfiles.id),
      eq(botProfileVersions.version, botProfiles.currentVersion),
    ))
    .where(eq(botProfiles.id, botId))
    .limit(1);
  try {
    return readBotProjectMode(JSON.parse(row?.config ?? '{}') as Record<string, unknown>);
  } catch {
    return false;
  }
}
