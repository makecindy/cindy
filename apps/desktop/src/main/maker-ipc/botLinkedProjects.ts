import { listBotProjectOptions } from './botProjectOptionsCore.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { getBotRemoteSettingsSource } from '../localDb/ipc/bots.js';
import { listRecentWorkdirs } from '../localDb/ipc/recentWorkdirs.js';
import { listProjectAliases } from '../localDb/ipc/projectAliases.js';
import { loadSidebarSettingsSnapshot } from '../sidebarSettingsStore.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { readBotLinkedProjects, setBotLinkedProject } from './botLinkedProjectStore.js';
import { broadcastBotRemoteResourceChanged } from './botRemoteResourceInvalidation.js';
import { withBotProfileLocks } from './botProfileLock.js';
import { resolveTeammateMainCaller } from './botTaskCreation.js';
import { assertTaskActionCurrent, captureTaskActionSyncGuard, hasTaskActionAuthorization } from './taskActionAuthorization.js';

export async function botLinkedProjectAccess(botId: string) {
  const owner = activeOwnerScopeKey();
  const root = ownerScopedUserDataPath();
  const assertCurrent = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== owner)
      throwIpcError('PRECONDITION_FAILED', 'Account changed');
  };
  assertCurrent();
  await getBotRemoteSettingsSource(botId);
  assertCurrent();
  const read = async () => {
    assertCurrent();
    const [linked, registered, aliases] = await Promise.all([
      readBotLinkedProjects(root, botId), listRecentWorkdirs(), listProjectAliases(),
    ]);
    return listBotProjectOptions(linked, registered, aliases, () => loadSidebarSettingsSnapshot().hiddenProjectKeys, assertCurrent);
  };
  return {
    read,
    async set(id: string, linked: boolean, actionGuard: () => void = () => {}) {
      return withBotProfileLocks([botId], async () => {
        assertCurrent();
        const settings = await getBotRemoteSettingsSource(botId);
        assertCurrent();
        if (settings.source.status !== 'active') throwIpcError('PRECONDITION_FAILED', 'Buddy is not active');
        const project = (await read()).find(item => item.id === id);
        if (!project || linked && !project.linked && !project.available) throwIpcError('NOT_FOUND', 'Project unavailable');
        const guard = () => { assertCurrent(); actionGuard(); };
        guard();
        await setBotLinkedProject(root, botId, { path: project.path, ...(project.deviceId ? { deviceId: project.deviceId } : {}) }, linked, guard);
        broadcastBotRemoteResourceChanged(botId);
        return read();
      });
    },
  };
}

export async function runBotProjectsTool(params: {
  callerSessionId: string; projectId?: string; linked?: boolean; includeAvailable?: boolean;
}) {
  const owner = activeOwnerScopeKey();
  try {
    if (isAppSessionBoundaryPending()) throw new Error('OWNER_SCOPE_CHANGED');
    const caller = await resolveTeammateMainCaller(params.callerSessionId);
    if (!caller.ok) return caller;
    if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) throw new Error('OWNER_SCOPE_CHANGED');
    const access = await botLinkedProjectAccess(caller.botId);
    let projects;
    if (params.projectId !== undefined) {
      if (typeof params.linked !== 'boolean' || !hasTaskActionAuthorization(params.callerSessionId))
        return { ok: false as const, errorCode: 'TASK_ACTION_AUTHORIZATION_REQUIRED', message: 'Changing project links requires authorization.' };
      await assertTaskActionCurrent();
      projects = await access.set(params.projectId, params.linked, captureTaskActionSyncGuard());
    } else projects = await access.read();
    return { ok: true as const, projects: projects.filter(project => project.linked || params.includeAvailable).map(project => ({
      project_id: project.id, name: project.name, working_dir: project.path,
      device_id: project.deviceId ?? null, linked: project.linked, available_locally: project.available,
      ...(!project.deviceId && project.available ? { context_locations: ['AGENTS.md', 'CLAUDE.md', 'README.md', '.cindy/project-knowledge/TOC.md'] } : {}),
    })) };
  } catch {
    return { ok: false as const, errorCode: 'PROJECTS_UNAVAILABLE', message: 'Could not read or save project links. Re-read the saved state before retrying.' };
  }
}
