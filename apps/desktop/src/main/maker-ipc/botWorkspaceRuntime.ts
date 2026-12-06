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

/** Opening a chat may allocate a dialogue directory, never the missing project of a buddy. */
export async function privateBotWorkspace(botId: string, projectMode: boolean, deps: BotWorkspaceRuntimeDeps = {}) {
  const root = (deps.ownerUserDataPath ?? ownerScopedUserDataPath)();
  if (projectMode) {
    const workspace = teammateWorkspaceDir(root, botId);
    const projectDir = await (deps.registeredProject ?? registeredTaskProject)(workspace);
    // Native engines load the teammate's rules from cwd even when its project is hidden.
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

/**
 * The group lane dispatches through the durable queue, so this error is caught at session start,
 * not at the dispatch call: `makerSendTransaction` flattens it into `LAZY_CREATE_FAILED: <message>`
 * and the custom `code` is gone by the time the group settles the lane. Keep the code in the text
 * so the workdir notice survives that hop (same reason `prepareStartOptions` carries stable
 * markers in its messages).
 */
export class BotPlanWorkDirUnavailableError extends Error {
  readonly code = 'BOT_GROUP_WORKDIR_UNAVAILABLE';
  constructor() {
    super('[BOT_GROUP_WORKDIR_UNAVAILABLE] 分工的工作目录不可用');
  }
}

/** Group settlement only sees the flattened send-failure text, so it reads the marker back from it. */
export function isBotPlanWorkDirUnavailableText(value: unknown): boolean {
  return typeof value === 'string' && value.includes('[BOT_GROUP_WORKDIR_UNAVAILABLE]');
}

/**
 * 伙伴工作区「不在」和「读不出来」是两回事。目录不在（伙伴还没有工作区）才退到对话目录；
 * 目录在却读不出来（权限、掉线的移动盘、繁忙的挂载点）必须让调用方看见这个失败 ——
 * 否则伙伴在没人察觉的情况下被挪进对话会话，规则与产出都落到项目外面。
 */
async function isExistingDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw error;
  }
}

/**
 * The probe failure crosses Electron IPC from four handlers under `localDb/ipc`. There the raw
 * fs error is neither allowed nor useful: the syscall message carries the absolute workspace
 * path, and Electron drops the custom `Error.code`, so the renderer cannot tell this expected
 * failure apart from anything else. Translate it to a sanitized IPC error; main keeps the raw
 * one as `cause` for its own logs.
 *
 * Queued starts reach this through `LAZY_CREATE_FAILED: <message>`, where a model group would
 * otherwise take it for a provider failure and try its next source on the same unreadable
 * directory. The marker keeps it a local preparation failure (`botCandidateRecovery.ts`).
 */
function workspaceUnavailable(cause: unknown): Error {
  return Object.assign(createIpcError('PRECONDITION_FAILED', '[BOT_WORKDIR_UNAVAILABLE] 伙伴的工作目录不可用，请检查存放伙伴工作区的磁盘或权限'), { cause });
}

/**
 * Same probe for the group lanes: there an unreadable directory still means the work
 * directory is unusable, but the caller has to see it as `BOT_GROUP_WORKDIR_UNAVAILABLE`
 * to show the workdir notice rather than a generic member failure.
 */
async function groupWorkspaceUsable(isDirectory: (dir: string) => Promise<boolean>, dir: string): Promise<boolean> {
  try {
    return await isDirectory(dir);
  } catch {
    throw new BotPlanWorkDirUnavailableError();
  }
}

/**
 * Restore the recorded execution directory on start and resume. Private conversations use
 * the buddy's workspace, group tasks use their own selected workspace, and chat-only
 * grants always use an isolated directory. A missing plan workspace stops that step.
 */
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
  if (!botId) return;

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
      // A server plan's local workspace is recorded when its access-scoped lane
      // is created. Never resolve a coincidentally matching legacy plan id.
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
