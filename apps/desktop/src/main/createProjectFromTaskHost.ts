import { eq } from 'drizzle-orm';
import {
  activeOwnerScopeKey, ownerScopedUserDataPath,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from './appSessionState.js';
import { createProjectFromTaskHandlers, type CreateProjectFromTaskDeps } from './createProjectFromTask.js';
import { isManagedDialogueWorkspace } from './localDb/dialogueWorkspace.js';
import { tryGetDbClient } from './localDb/client/current.js';
import { sessions } from './localDb/schema.js';
import { withSessionRouteLock } from './localDb/sessionRouteLock.js';
import {
  createProject,
  validateExistingLocalProjectDirectory,
  withLocalProjectContext,
} from './mcp-integrations/createProject.js';
import { assertSessionMovable, moveSessionProjectFromHost } from './mcp-integrations/moveSession.js';
import { resolveProjectsRoot } from './mcp-integrations/projectManagement.js';
import { writeProjectsRootDirectory } from './projects-root-settings.js';
import { createProjectsRootStore, PROJECTS_ROOT_SETTINGS_FILE } from './ownerDirectorySettingsCore.js';
import { createLogger } from './logger.js';
import { upsertRecentWorkdir } from './localDb/ipc/recentWorkdirsCore.js';
import { setProjectHidden } from './sidebarSettingsStoreCore.js';
import { captureDataOwnerBroadcastScope } from './device-link/broadcast-tap.js';
import { broadcastProjectAliasesChanged } from './localDb/ipc/projectAliases.js';
import { setLocalProjectHidden } from './sidebarSettingsStore.js';
import { throwIpcError } from './utils/ipcValidate.js';
import { isIpcErrorCode } from '../shared/ipc-errors.js';

export function createLocalProjectFromTaskHandlers(deps: {
  isSessionBusy(sessionId: string): boolean;
  chooseDirectory(): Promise<string | null>;
}) {
  const inTaskContext = async <T extends object>(
    sessionId: string,
    run: Parameters<typeof withLocalProjectContext<T>>[1],
  ): Promise<T> => {
    const result = await withLocalProjectContext(sessionId, run);
    if (result.ok) return result;
    throwIpcError(isIpcErrorCode(result.errorCode) ? result.errorCode : 'INTERNAL', result.message);
  };
  const service: CreateProjectFromTaskDeps = {
    withTaskLock: withSessionRouteLock,
    readTask: (sessionId) =>
      inTaskContext(sessionId, async ({ client, assertCurrent }) => {
        const [row] = await client.drizzle
          .select({ title: sessions.title, projectDir: sessions.projectDir, workingDir: sessions.workingDir, workspaceKind: sessions.workspaceKind })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
        assertCurrent();
        if (!row) throwIpcError('NOT_FOUND', 'Task does not exist in this account.');
        return { ok: true as const, ...row };
      }),
    assertMovable: async (sessionId) => {
      await inTaskContext(sessionId, async ({ client, assertCurrent }) => {
        await assertSessionMovable(client, sessionId, deps.isSessionBusy, assertCurrent);
        return { ok: true as const };
      });
    },
    isManagedDialogueWorkspace,
    validateProjectDirectory: validateExistingLocalProjectDirectory,
    async registerProject(sessionId, workingDir, guard) {
      if (!guard) return createProject({ callerSessionId: sessionId, workingDir });
      let writeDispatched = false;
      const result = await withLocalProjectContext<{ workingDir: string }>(sessionId, async ({ client, owner, assertCurrent }) => {
        const recipient = captureDataOwnerBroadcastScope();
        const check = () => { assertCurrent(); guard(); };
        check();
        const registered = await upsertRecentWorkdir(workingDir, Date.now(), process.platform, client, check, () => {
          writeDispatched = true;
        });
        check();
        if (!registered) return { ok: false, errorCode: 'INTERNAL', message: 'Project registration failed' };
        await setProjectHidden({ ...owner, projectKey: workingDir, hidden: false }, { assertWritable: check });
        check();
        broadcastProjectAliasesChanged(recipient);
        return { ok: true, workingDir };
      });
      return { ...result, writeDispatched };
    },
    hideProject: async (directory, check) => {
      const owner = getActiveDataOwnerPushStamp();
      if (check) await setProjectHidden({ ...owner, projectKey: directory, hidden: true }, { assertWritable: check });
      else await setLocalProjectHidden(directory, true, owner);
    },
    moveTask: (sessionId, directory, check) =>
      moveSessionProjectFromHost(deps.isSessionBusy, sessionId, directory, check ?? (() => {})),
  };
  return createProjectFromTaskHandlers({
    service,
    resolveRoot: resolveCurrentProjectsRoot,
    chooseDirectory: deps.chooseDirectory,
    async writeRoot(directory, check) {
      if (!check) return writeProjectsRootDirectory(directory);
      const store = createProjectsRootStore({ filePath: () => ownerScopedUserDataPath(PROJECTS_ROOT_SETTINGS_FILE),
        scopeKey: activeOwnerScopeKey, log: createLogger('projects-root-settings') });
      await store.updateAtomic(() => ({ directory }), { assertWritable: check });
    },
  });
}

function resolveCurrentProjectsRoot() {
  const client = tryGetDbClient();
  if (!client || isAppSessionBoundaryPending()) {
    throwIpcError('PRECONDITION_FAILED', 'Cindy project storage is not ready.');
  }
  return resolveProjectsRoot(client);
}

export function createProjectsRootSettingsHandlers(deps: { chooseDirectory(): Promise<string | null> }) {
  const mutate = async (choose: boolean) => {
    const scope = activeOwnerScopeKey();
    const directory = choose ? await deps.chooseDirectory() : null;
    if (choose && directory === null) return resolveCurrentProjectsRoot();
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scope) {
      throwIpcError('PRECONDITION_FAILED', 'projects root owner changed');
    }
    await writeProjectsRootDirectory(directory);
    return resolveCurrentProjectsRoot();
  };
  return {
    get: resolveCurrentProjectsRoot,
    choose: () => mutate(true),
    reset: () => mutate(false),
  };
}
