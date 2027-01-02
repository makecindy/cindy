import { z } from 'zod';
import { readAgentSparseProfiles } from '../worktree/agentSparseProfiles.js';
import { WORKTREE_SPARSE_PROFILE_ID_RE } from '@cindy/maker-shared/worktree-paths';
import type { XdtHelperMcpDeps } from '@cindy/mcps';
import type { InvokeResultPayload } from '@cindy/device-link';
import {
  HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED,
  PROJECT_SETTINGS_SET_CHANNEL,
  hostSupportsProjectIcon,
  parseHostProjectAliasesSnapshot,
  resolveProjectDirectories,
  resolveProjectIcon,
  resolveProjectNotificationsMuted,
  projectAliasComparisonKey,
  parseProjectSymbol,
  parseProjectLetters,
} from '@cindy/maker-shared/project-alias-sync';
import { createProject as createLocalProject } from './createProjectCore.js';
import {
  listProjects as listLocalProjects,
  renameProject as renameLocalProject,
  removeProject as removeLocalProject,
} from './projectManagementCore.js';
import {
  readProjectInfo as readLocalInfo,
  updateProjectInfo as writeLocalInfo,
} from '../projectInfoCore.js';
import { resolveAutomaticProjectIcon as inspectLocalIcon } from '../projectAutomaticIcon.js';
import {
  assertTaskActionCurrent,
  captureTaskActionSyncGuard,
  taskActionCallerKey,
} from '../maker-ipc/taskActionAuthorization.js';
import { isSessionSharedTaskActive } from '../device-link/sharedTaskDispatch.js';

const profileId = z.string().regex(WORKTREE_SPARSE_PROFILE_ID_RE);
const profileList = z.object({
  profiles: z.array(z.object({
    id: profileId,
    label: z.string().max(80).optional(),
    summary: z.string().max(300).optional(),
    pathCount: z.number().int().min(1).max(512),
    sparsePaths: z.array(z.string().max(512)).max(512).optional(),
    skipLfsSmudge: z.boolean().optional(),
  })).max(64),
  defaultProfile: profileId.optional(),
});

const defaultLocal = {
  listWorktreeSparseProfiles: readAgentSparseProfiles,
  createProject: (...args: Parameters<typeof createLocalProject>) => createLocalProject(...args),
  listProjects: (...args: Parameters<typeof listLocalProjects>) => listLocalProjects(...args),
  renameProject: (...args: Parameters<typeof renameLocalProject>) => renameLocalProject(...args),
  removeProject: (...args: Parameters<typeof removeLocalProject>) => removeLocalProject(...args),
  readProjectInfo: (...args: Parameters<typeof readLocalInfo>) => readLocalInfo(...args),
  updateProjectInfo: (...args: Parameters<typeof writeLocalInfo>) => writeLocalInfo(...args),
  resolveAutomaticProjectIcon: (...args: Parameters<typeof inspectLocalIcon>) =>
    inspectLocalIcon(...args),
};
export interface ProjectToolPorts {
  deviceId(): string;
  beginProjectImportWait?(sessionId: string): (() => void) | undefined;
  withAccountDataAccess<T>(
    sessionId: string | undefined,
    operation: (assertCurrent: () => Promise<void>, assertCurrentSync: () => void) => Promise<T>,
  ): Promise<T>;
  invokeRemote?: (
    deviceId: string,
    channel: string,
    args: unknown[],
    options?: { preSend?: () => void },
  ) => Promise<InvokeResultPayload>;
  local?: Partial<typeof defaultLocal>;
}

const initiatorUnsupported = () => ({
  ok: false as const,
  errorCode: 'REMOTE_UNSUPPORTED',
  message:
    '当前宿主尚不支持作为发起端操作其它电脑上的项目（目标电脑在线也一样）；重连或升级目标电脑均无效。',
});

export function createProjectToolCallbacks(
  deps: ProjectToolPorts,
): Pick<XdtHelperMcpDeps, 'createProject' | 'projectManagement' | 'listWorktreeSparseProfiles'> {
  const {
    createProject,
    listWorktreeSparseProfiles,
    listProjects,
    renameProject,
    removeProject,
    readProjectInfo,
    updateProjectInfo,
    resolveAutomaticProjectIcon,
  } = { ...defaultLocal, ...deps.local };
  const getDeviceId = () => deps.deviceId();
  const guardedRemote = (assertCurrent: () => Promise<void>, preSend: () => void) =>
    async (device: string, channel: string, args: unknown[]) => {
      await assertCurrent();
      return deps.invokeRemote!(device, channel, args, { preSend });
    };
  const withProjectWriteAccess = <T>(
    sessionId: string | undefined,
    operation: (assertCurrent: () => Promise<void>, preSend: () => void) => Promise<T>,
  ) =>
    deps.withAccountDataAccess(sessionId, (assertAccess, assertAccessSync) => {
      const assertActionSync = captureTaskActionSyncGuard();
      return operation(async () => {
        await assertTaskActionCurrent();
        await assertAccess();
      }, () => {
        assertAccessSync();
        assertActionSync?.();
      });
    });
  return {
    listWorktreeSparseProfiles: async ({ callerSessionId, workingDir, repoDir, device }) => {
      if (isSessionSharedTaskActive(callerSessionId))
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Not available in a shared task' };
      return deps.withAccountDataAccess(callerSessionId, async (assertCurrent, preSend) => {
        if (!device || device === 'local' || device === getDeviceId())
          return listWorktreeSparseProfiles(repoDir ?? workingDir);
        if (!repoDir || device === 'all')
          return { ok: false as const, errorCode: 'INVALID_ARGS', message: 'Specify one device and its absolute repo_dir.' };
        if (!deps.invokeRemote) return initiatorUnsupported();
        const response = await guardedRemote(assertCurrent, preSend)(
          device, 'worktree:list-sparse-profiles', [{ baseRepo: repoDir, includeDetails: true }],
        );
        await assertCurrent();
        if (!response.ok) {
          const code = response.error.code;
          return { ok: false as const, errorCode: code === 'CHANNEL_NOT_ALLOWED' ? 'REMOTE_UNSUPPORTED' : code, message: response.error.message };
        }
        const parsed = profileList.safeParse(response.result);
        if (!parsed.success || parsed.data.profiles.some(p => p.sparsePaths && p.sparsePaths.length !== p.pathCount)
          || (parsed.data.defaultProfile && !parsed.data.profiles.some(p => p.id === parsed.data.defaultProfile)))
          return { ok: false as const, errorCode: 'REMOTE_UNAVAILABLE', message: 'Invalid worktree profile response.' };
        return { ok: true as const, ...parsed.data };
      });
    },
    createProject: async ({ device, ...params }) => {
      await assertTaskActionCurrent();
      if (params.callerSessionId && isSessionSharedTaskActive(params.callerSessionId))
        return {
          ok: false,
          errorCode: 'PERMISSION_DENIED',
          message: 'Not available in a shared task',
        };
      return withProjectWriteAccess(params.callerSessionId, async (assertCurrent, assertCurrentSync) => {
        await assertCurrent();
        const endWait = params.callerSessionId && params.repositoryUrl
          ? deps.beginProjectImportWait?.(params.callerSessionId) : undefined;
        try {
          assertCurrentSync();
          if (!device || device === 'local' || device === getDeviceId()) {
            const result = await createProject(params);
            await assertCurrent();
            return result;
          }
          if (!deps.invokeRemote) return initiatorUnsupported();
          const read = await guardedRemote(assertCurrent, assertCurrentSync)(device, 'sidebar-settings:get-project-aliases', []);
          if (!read.ok)
            return { ok: false as const, errorCode: read.error.code, message: read.error.message };
          const snapshot = parseHostProjectAliasesSnapshot(read.result);
          if (
            !snapshot?.ownerStamp ||
            (snapshot.settingsVersion ?? 0) < (params.repositoryUrl || !params.workingDir ? 7 : 6)
          )
            return {
              ok: false as const,
              errorCode: 'UNSUPPORTED_CAPABILITY',
              message: 'Update the selected computer to create this project.',
            };
          if (!hostSupportsProjectIcon(params.icon, snapshot.settingsVersion))
            return {
              ok: false as const,
              errorCode: 'UNSUPPORTED_CAPABILITY',
              message: 'Update the selected computer to use this icon.',
            };
          const result = await guardedRemote(assertCurrent, assertCurrentSync)(
            device,
            PROJECT_SETTINGS_SET_CHANNEL,
            [
              {
                ...snapshot.ownerStamp,
                create: true,
                projectKey: `local:${params.workingDir ?? ''}`,
                repositoryUrl: params.repositoryUrl,
                field: 'profile',
                value: {
                  ...(params.name !== undefined ? { name: params.name } : {}),
                  ...(params.icon !== undefined ? { icon: params.icon } : {}),
                  ...(params.directories !== undefined ? { directories: params.directories } : {}),
                },
              },
            ],
          );
          await assertCurrent();
          if (!result.ok)
            return {
              ok: false as const,
              errorCode: result.error.code,
              message: result.error.message,
            };
          const created = (result.result as { createdProjectKey?: string })?.createdProjectKey;
          const workingDir = created?.startsWith('local:') ? created.slice(6) : params.workingDir;
          return workingDir
            ? { ok: true as const, workingDir }
            : {
                ok: false as const,
                errorCode: 'INTERNAL',
                message: 'Project creation result unavailable.',
              };
        } finally {
          endWait?.();
        }
      });
    },
    projectManagement: {
      ...(deps.invokeRemote ? {} : { crossDeviceAvailable: false }),
      readInfo: async ({ callerSessionId, device, projectKey }) => {
        if (callerSessionId && isSessionSharedTaskActive(callerSessionId))
          return {
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            message: 'Not available in a shared task',
          };
        return deps.withAccountDataAccess(callerSessionId, async (assertCurrent, assertCurrentSync) => {
          const local = !device || device === 'local' || device === getDeviceId();
          if (!local && !deps.invokeRemote) return initiatorUnsupported();
          const response =
            local
              ? await readProjectInfo()
              : await guardedRemote(assertCurrent, assertCurrentSync)(device, 'sidebar-settings:get-project-aliases', [])
                  .then((result) => {
                    if (!result.ok) throw new Error(result.error.message);
                    return result.result;
                  });
          await assertCurrent();
          const snapshot = parseHostProjectAliasesSnapshot(response);
          if (!snapshot)
            return {
              ok: false as const,
              errorCode: 'UNSUPPORTED_CAPABILITY',
              message: 'Project settings unavailable',
            };
          const comparison = projectAliasComparisonKey(projectKey, snapshot.platform);
          return {
            ok: true as const,
            project: {
              project_key: projectKey,
              device: device ?? 'local',
              main_directory: projectKey.startsWith('local:')
                ? projectKey.slice(6)
                : projectKey.startsWith('remote:')
                  ? projectKey.slice(projectKey.indexOf(':', 7) + 1)
                  : null,
              settings_version: snapshot.settingsVersion ?? 0,
              name:
                snapshot.aliases.find(
                  (row) =>
                    projectAliasComparisonKey(row.projectKey, snapshot.platform) === comparison,
                )?.alias ?? null,
              icon: resolveProjectIcon(snapshot, projectKey),
              directories: resolveProjectDirectories(snapshot, projectKey) ?? [],
              directories_supported: (snapshot.settingsVersion ?? 0) >= 6,
              ...((snapshot.settingsVersion ?? 0) >= HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED && {
                notifications_muted: resolveProjectNotificationsMuted(snapshot, projectKey),
              }),
            },
          };
        });
      },
      inspectIcon: async ({ callerSessionId, device, projectKey }) => {
        if (callerSessionId && isSessionSharedTaskActive(callerSessionId))
          return {
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            message: 'Not available in a shared task',
          };
        return deps.withAccountDataAccess(callerSessionId, async (assertCurrent, assertCurrentSync) => {
          if (!device || device === 'local' || device === getDeviceId()) {
            const icon = taskActionCallerKey()?.startsWith('plugin:')
              ? await resolveAutomaticProjectIcon({ projectKey }, assertCurrentSync)
              : await resolveAutomaticProjectIcon({ projectKey });
            await assertCurrent();
            return { ok: true as const, icon };
          }
          if (!deps.invokeRemote) return initiatorUnsupported();
          const response = await guardedRemote(assertCurrent, assertCurrentSync)(
            device,
            'sidebar-settings:get-project-auto-icon',
            [{ projectKey }],
          );
          await assertCurrent();
          return response.ok
            ? { ok: true as const, icon: response.result }
            : {
                ok: false as const,
                errorCode: 'UNSUPPORTED_CAPABILITY',
                message: response.error.message,
              };
        });
      },
      updateInfo: async ({ callerSessionId, device, ...request }) => {
        await assertTaskActionCurrent();
        if (callerSessionId && isSessionSharedTaskActive(callerSessionId))
          return {
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            message: 'Not available in a shared task',
          };
        return withProjectWriteAccess(callerSessionId, async (assertCurrent, assertCurrentSync) => {
          if (!device || device === 'local' || device === getDeviceId()) {
            const snapshot = await readProjectInfo();
            await assertCurrent();
            await updateProjectInfo(
              { ...request, ...snapshot.ownerStamp },
              {
                kind: 'host',
                assertCurrent: captureTaskActionSyncGuard(),
                ...(taskActionCallerKey()?.startsWith('plugin:') && { preSend: assertCurrentSync }),
              },
            );
          } else {
            if (!deps.invokeRemote) return initiatorUnsupported();
            const response = await guardedRemote(assertCurrent, assertCurrentSync)(
              device,
              'sidebar-settings:get-project-aliases',
              [],
            );
            await assertCurrent();
            if (!response.ok)
              return {
                ok: false as const,
                errorCode: 'INTERNAL',
                message: response.error.message,
              };
            const snapshot = response.result as {
              settingsSupported?: boolean;
              settingsVersion?: number;
              ownerStamp?: unknown;
            };
            if (
              !snapshot.settingsSupported ||
              (snapshot.settingsVersion ?? 0) < 2 ||
              !snapshot.ownerStamp
            )
              return {
                ok: false as const,
                errorCode: 'UNSUPPORTED_CAPABILITY',
                message: 'Update the target computer and retry.',
              };
            if (
              request.field === 'profile' &&
              request.value &&
              typeof request.value === 'object' &&
              'directories' in request.value &&
              (snapshot.settingsVersion ?? 0) < 6
            )
              return {
                ok: false as const,
                errorCode: 'UNSUPPORTED_CAPABILITY',
                message: 'Update the target computer to configure project directories.',
              };
            if (
              request.field === 'notificationsMuted' &&
              (snapshot.settingsVersion ?? 0) < HOST_PROJECT_SETTINGS_VERSION_NOTIFICATIONS_MUTED
            )
              return {
                ok: false as const,
                errorCode: 'UNSUPPORTED_CAPABILITY',
                message: 'Update the target computer to configure project notification muting.',
              };
            const requestedIcon =
              request.field === 'icon'
                ? request.value
                : request.field === 'profile' && request.value && typeof request.value === 'object'
                  ? request.value.icon
                  : null;
            if (!hostSupportsProjectIcon(requestedIcon, snapshot.settingsVersion))
              return {
                ok: false as const,
                errorCode: 'UNSUPPORTED_CAPABILITY',
                message: 'Update the target computer to use this icon.',
              };
            const symbol =
              typeof requestedIcon === 'string' ? parseProjectSymbol(requestedIcon) : null;
            if (symbol && symbol.color !== 'default' && (snapshot.settingsVersion ?? 0) < 3)
              return {
                ok: false as const,
                errorCode: 'UNSUPPORTED_CAPABILITY',
                message: 'Update the target computer to set an icon color.',
              };
            const letters =
              typeof requestedIcon === 'string' ? parseProjectLetters(requestedIcon) : null;
            if (letters && letters.color !== 'default' && (snapshot.settingsVersion ?? 0) < 5)
              return {
                ok: false as const,
                errorCode: 'UNSUPPORTED_CAPABILITY',
                message: 'Update the target computer to set a letter color.',
              };
            const saved = await guardedRemote(assertCurrent, assertCurrentSync)(
              device,
              'sidebar-settings:set-project-info',
              [{ ...request, ...(snapshot.ownerStamp as object) }],
            );
            await assertCurrent();
            if (!saved.ok)
              return { ok: false as const, errorCode: 'INTERNAL', message: saved.error.message };
          }
          return { ok: true as const, saved: true };
        });
      },
      list: async ({ device, ...options }) => {
        if (!device || device === 'local' || device === getDeviceId())
          return deps.withAccountDataAccess(options.callerSessionId, () => listProjects(options));
        if (options.callerSessionId && isSessionSharedTaskActive(options.callerSessionId))
          return {
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            message: 'Not available in a shared task',
          };
        return deps.withAccountDataAccess(options.callerSessionId, async (assertCurrent, assertCurrentSync) => {
          if (!deps.invokeRemote) return initiatorUnsupported();
          const support = await guardedRemote(assertCurrent, assertCurrentSync)(
            device,
            'maker:session:handoff',
            [{ action: 'task-action-capability' }],
          );
          await assertCurrent();
          if (
            !support.ok ||
            (support.result as { projectCatalogVersion?: unknown } | null)
              ?.projectCatalogVersion !== 1
          )
            return {
              ok: false as const,
              errorCode: 'UNSUPPORTED_CAPABILITY',
              message:
                'The destination must support the remote project catalog. Update it and retry.',
            };
          const { callerSessionId: _caller, ...remoteOptions } = options;
          const response = await guardedRemote(assertCurrent, assertCurrentSync)(
            device,
            'maker:session:handoff',
            [{ action: 'list-projects', options: remoteOptions }],
          );
          await assertCurrent();
          if (!response.ok)
            return { ok: false as const, errorCode: 'INTERNAL', message: response.error.message };
          return response.result as Awaited<ReturnType<typeof listProjects>>;
        });
      },
      rename: (params) =>
        deps.withAccountDataAccess(params.callerSessionId, () => renameProject(params)),
      remove: (params) =>
        deps.withAccountDataAccess(params.callerSessionId, () => removeProject(params)),
    },
  };
}
