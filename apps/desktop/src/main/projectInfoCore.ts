import { normalizeWorktreeBranchPrefix } from '@cindy/maker-shared/project-alias-sync';
import { projectPrefix, writeProjectPrefix, readBranchPrefixes } from './projectBranchPrefixStore.js';
import {
  inspectProjectFolder,
  prepareNewProject,
  projectCreationRootDetails,
  reserveNewProject,
} from './projectCreation.js';
import {
  captureAuthorizedImportDirectories,
  getProjectImportRetryDetails,
  startAsyncProjectImport,
  verifyProjectImportRetryAuthorization,
} from './projectImportCore.js';
import {
  validateLocalProjectDirectory,
  validateExistingLocalProjectDirectory,
} from './projectDirectoryRoot.js';
import {
  upsertRecentWorkdir,
  hasRecentWorkdir,
  removeRecentWorkdir,
} from './localDb/ipc/recentWorkdirsCore.js';
import { restoreLocalProjectVisibility } from './sidebarSettingsStoreCore.js';
import { captureProjectRoot } from '@cindy/maker-core/at-resources';
import {
  forgetProjectRootIdentity,
  hasStaleProjectRoot,
  readProjectDirectoryIdentities,
  readProjectDirectories,
  refreshProjectRoot,
  setProjectDirectories,
} from './projectDirectoryStore.js';
import {
  projectAliasComparisonKey,
  parseProjectDirectories,
  parseProjectRepository,
  resolveProjectDirectories,
  type ProjectDirectory,
} from '@cindy/maker-shared/project-alias-sync';
import {
  requireCanonicalProjectDirectory,
  validateProjectDirectories,
} from './projectDirectoryValidation.js';
import { withCrossProcessLock } from './device-link/crossProcessLock.js';
import { ownerScopedUserDataPath } from './appSessionState.js';
import {
  importProjectIcon,
  releasePreviousProjectImages,
  readProjectIconBytes,
} from './projectIconMedia.js';
import {
  isProjectImage,
  isProjectImageDraft,
  resolveProjectIcon,
} from '@cindy/maker-shared/project-alias-sync';
import { readProjectIcons, setProjectIcon } from './projectIconStore.js';
import {
  isProjectKeyMutedSync,
  readMutedProjects,
  setProjectNotificationsMuted,
} from './projectNotificationMuteStore.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from './appSessionState.js';
import { normalizeProjectKey } from '../shared/projectKeys.js';
import {
  HOST_PROJECT_SETTINGS_VERSION,
  validProjectIcon,
  type HostProjectAliasesSnapshot,
} from '@cindy/maker-shared/project-alias-sync';
import * as core from './localDb/ipc/projectAliasesCore.js';
import { getDbClient } from './localDb/client/current.js';
import { requireObject, throwIpcError } from './utils/ipcValidate.js';
import {
  authorizeProjectDirectoryChanges,
  newProjectDirectoryAccess,
  type ProjectInfoAuthorization,
} from './projectInfoAuthorization.js';

export async function readProjectInfo(previewName?: unknown): Promise<HostProjectAliasesSnapshot> {
  const ownerStamp = getActiveDataOwnerPushStamp();
  if (!ownerStamp.dataOwnerId || isAppSessionBoundaryPending())
    throwIpcError('PRECONDITION_FAILED', 'No active account');
  const aliases = await core.listProjectAliases();
  const { path: creationRoot, source: creationRootSource } = await projectCreationRootDetails();
  const folderAvailability = previewName === undefined ? undefined : await inspectProjectFolder(previewName, creationRoot);
  const current = getActiveDataOwnerPushStamp();
  if (
    isAppSessionBoundaryPending() ||
    current.dataOwnerId !== ownerStamp.dataOwnerId ||
    current.ownerGeneration !== ownerStamp.ownerGeneration
  )
    throwIpcError('PRECONDITION_FAILED', 'Project account changed');
  const worktreeBranchPrefixes = readBranchPrefixes();
  const mutedProjects = readMutedProjects();
  return {
    aliases: aliases
      .filter((row) => !row.projectKey.startsWith('device:'))
      .map(({ projectKey, alias }) => ({ projectKey, alias })),
    icons: Object.fromEntries(
      Object.entries(readProjectIcons()).filter(([key]) => !key.startsWith('device:')),
    ),
    settingsSupported: true,
    settingsVersion: HOST_PROJECT_SETTINGS_VERSION,
    creationRoot,
    creationRootSource,
    ...(folderAvailability && { folderAvailability }),
    directories: readProjectDirectories(),
    ...(Object.keys(worktreeBranchPrefixes).length ? { worktreeBranchPrefixes } : {}),
    ...(mutedProjects.length > 0 ? { mutedProjects } : {}),
    platform: process.platform,
    ownerStamp,
  };
}

interface ProjectInfoWriteOptions {
  authorizedCreation?: string;
  onCommitted?: (createdProjectKey: string) => void;
  onPreserveDirectory?: () => void;
}

export async function updateProjectInfo(
  input: unknown,
  authorization?: ProjectInfoAuthorization,
): Promise<HostProjectAliasesSnapshot> {
  return writeProjectInfo(input, authorization);
}

async function writeProjectInfo(
  input: unknown,
  authorization?: ProjectInfoAuthorization,
  authorizedCreation?: string,
): Promise<HostProjectAliasesSnapshot> {
  const result = await writeProjectInfoCore(input, authorization, { authorizedCreation }, true);
  return result.snapshot!;
}

async function commitAsyncProjectImportInfo(
  input: unknown,
  authorization: ProjectInfoAuthorization,
  authorizedCreation: string,
  callbacks?: {
    onCommitted?: (createdProjectKey: string) => void;
    onPreserveDirectory?: () => void;
  },
): Promise<{ createdProjectKey?: string }> {
  const result = await writeProjectInfoCore(
    input,
    authorization,
    {
      authorizedCreation,
      onCommitted: callbacks?.onCommitted,
      onPreserveDirectory: callbacks?.onPreserveDirectory,
    },
    false,
  );
  return { createdProjectKey: result.createdProjectKey };
}

async function writeProjectInfoCore(
  input: unknown,
  authorization?: ProjectInfoAuthorization,
  options: ProjectInfoWriteOptions = {},
  includeSnapshot = true,
): Promise<{ createdProjectKey?: string; snapshot?: HostProjectAliasesSnapshot }> {
  const { authorizedCreation, onCommitted, onPreserveDirectory } = options;
  const body = requireObject(input, 'input');
  const owner = getActiveDataOwnerPushStamp();
  const assertCurrent = () => {
    authorization?.assertCurrent?.();
    const current = getActiveDataOwnerPushStamp();
    if (
      isAppSessionBoundaryPending() ||
      !owner.dataOwnerId ||
      current.dataOwnerId !== body.dataOwnerId ||
      current.ownerGeneration !== body.ownerGeneration
    )
      throwIpcError('PRECONDITION_FAILED', 'Project account changed');
  };
  const preSend = authorization?.kind === 'host' ? authorization.preSend : undefined;
  const dispatchGuard: [preSend?: () => void] = preSend ? [preSend] : [];
  assertCurrent();
  const automaticCreation =
    body.create === true && (body.projectKey === 'local:' || !!body.repositoryUrl);
  const projectKey =
    typeof body.projectKey === 'string' && body.projectKey.length <= 4096
      ? automaticCreation && body.projectKey === 'local:'
        ? 'local:'
        : normalizeProjectKey(body.projectKey)
      : null;
  if (!projectKey || (!projectKey.startsWith('local:') && !projectKey.startsWith('remote:')))
    throwIpcError('INVALID_PARAMS', 'Invalid host project identity');
  const authorizedProjectKey = authorizedCreation
    ? normalizeProjectKey(authorizedCreation)
    : null;
  const changes =
    body.field === 'profile'
      ? requireObject(body.value, 'value')
      : body.field === 'icon'
        ? { icon: body.value }
        : body.field === 'name'
          ? { name: body.value }
          : body.field === 'notificationsMuted'
            ? { notificationsMuted: body.value }
            : null;
  if (
    !changes ||
    Object.keys(changes).some(
      (key) =>
        key !== 'name' &&
        key !== 'icon' &&
        key !== 'directories' &&
        key !== 'worktreeBranchPrefix' &&
        key !== 'notificationsMuted',
    )
  )
    throwIpcError('INVALID_PARAMS', 'Invalid project setting');
  const prefix = 'worktreeBranchPrefix' in changes ? normalizeWorktreeBranchPrefix(changes.worktreeBranchPrefix) : undefined;
  if (prefix === null || (body.create && prefix !== undefined))
    throwIpcError('INVALID_PARAMS', 'Use a valid branch prefix such as feature/ with up to 8 segments and 64 characters on an existing project');
  if ('notificationsMuted' in changes && typeof changes.notificationsMuted !== 'boolean')
    throwIpcError('INVALID_PARAMS', 'Invalid project notificationsMuted');
  if ('name' in changes && (typeof changes.name !== 'string' || changes.name.trim().length > 80))
    throwIpcError('INVALID_PARAMS', 'Invalid project name');
  if (
    'icon' in changes &&
    changes.icon !== null &&
    !validProjectIcon(changes.icon) &&
    !isProjectImageDraft(changes.icon)
  )
    throwIpcError('INVALID_PARAMS', 'Invalid project icon');
  if (body.create !== undefined && typeof body.create !== 'boolean')
    throwIpcError('INVALID_PARAMS', 'Invalid create mode');
  if (body.create && !projectKey.startsWith('local:'))
    throwIpcError(
      'UNSUPPORTED_CAPABILITY',
      'New projects require a directory on the selected computer',
    );
  if (
    body.repositoryUrl !== undefined &&
    (typeof body.repositoryUrl !== 'string' || body.repositoryUrl.length > 4096 || !body.create)
  )
    throwIpcError('INVALID_PARAMS', 'Invalid repository URL');
  const selectedParent = body.importParent;
  if (selectedParent !== undefined && (typeof selectedParent !== 'string' || !selectedParent ||
      selectedParent.length > 4096 || !automaticCreation || !body.repositoryUrl || projectKey !== 'local:'))
    throwIpcError('INVALID_PARAMS', 'Invalid repository parent directory');
  const previewPath = body.previewPath;
  if (previewPath !== undefined && (typeof previewPath !== 'string' || !previewPath ||
      previewPath.length > 4096 || !body.repositoryUrl || projectKey !== 'local:'))
    throwIpcError('INVALID_PARAMS', 'Invalid repository preview');
  if (body.asyncImport !== undefined && typeof body.asyncImport !== 'boolean')
    throwIpcError('INVALID_PARAMS', 'Invalid async import mode');
  if (body.shallow !== undefined && typeof body.shallow !== 'boolean')
    throwIpcError('INVALID_PARAMS', 'Invalid shallow clone mode');
  if (
    body.replaceImportId !== undefined &&
    (typeof body.replaceImportId !== 'string' || body.replaceImportId.length > 128)
  )
    throwIpcError('INVALID_PARAMS', 'Invalid replace import identifier');
  const requestedDirectories =
    'directories' in changes ? parseProjectDirectories(changes.directories) : undefined;
  if (requestedDirectories === null) throwIpcError('INVALID_PARAMS', 'Invalid project directories');
  if (body.create && !authorization)
    throwIpcError(
      'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED',
      'Project creation was not authorized.',
    );
  const remoteRenderer = projectKey.startsWith('remote:') && authorization?.kind === 'renderer';
  const directories =
    requestedDirectories &&
    (await validateProjectDirectories(projectKey, requestedDirectories, remoteRenderer));
  if (body.create && projectKey !== 'local:') {
    const lexical = validateLocalProjectDirectory((body.projectKey as string).slice(6));
    if (!lexical.ok) throwIpcError('INVALID_PARAMS', lexical.message);
    if (projectKey !== `local:${lexical.workingDir}`)
      throwIpcError(
        'INVALID_PARAMS',
        'Use the project main directory, not a managed task worktree',
      );
    const physical = await validateExistingLocalProjectDirectory(lexical.workingDir);
    if (!physical.ok) throwIpcError('INVALID_PARAMS', physical.message);
    requireCanonicalProjectDirectory(lexical.workingDir, physical.workingDir);
  }
  if (automaticCreation) {
    const replaceImportId =
      body.asyncImport === true &&
      typeof body.replaceImportId === 'string' &&
      body.replaceImportId.trim()
        ? body.replaceImportId.trim()
        : undefined;
    const parsedRepository =
      typeof body.repositoryUrl === 'string'
        ? parseProjectRepository(body.repositoryUrl)
        : null;
    const retry = replaceImportId && parsedRepository
      ? getProjectImportRetryDetails({ importId: replaceImportId, owner, repositoryUrl: parsedRepository.url })
      : null;
    if (replaceImportId && authorization?.kind === 'renderer' && !retry)
      throwIpcError('PRECONDITION_FAILED', 'The failed import is no longer available');
    const importParent = selectedParent ?? (projectKey === 'local:' ? retry?.importParent : undefined);
    const requestedSelection: ProjectDirectory[] = [
      ...(importParent ? [{ path: importParent, access: 'write' as const }] : []),
      ...(projectKey !== 'local:'
        ? [{ path: projectKey.slice(6), access: 'write' as const }]
        : []),
      ...(directories ?? []),
    ];
    let usedRetryAuthorization = false;
    const checkSelection = async (checkOnly: boolean) => {
      if (
        replaceImportId &&
        parsedRepository &&
        authorization?.kind === 'renderer' &&
        requestedSelection.length > 0
      ) {
        const retryAuthorized = await verifyProjectImportRetryAuthorization({
          importId: replaceImportId,
          owner,
          repositoryUrl: parsedRepository.url,
          importParent,
          requested: requestedSelection,
          projectPaths: [
            ...(projectKey === 'local:' ? [] : [projectKey.slice(6)]),
            ...requestedSelection.map((item) => item.path),
          ],
        });
        if (retryAuthorized) {
          usedRetryAuthorization = true;
          return;
        }
      }
      usedRetryAuthorization = false;
      await authorizeProjectDirectoryChanges({
        projectKey,
        authorization,
        previous: [],
        checkOnly,
        requested: requestedSelection,
      });
    };
    const confirmImport =
      authorization?.kind === 'renderer' && body.repositoryUrl
        ? async (url: string, directory: string) => {
            assertCurrent();
            await authorization.check({ kind: 'repository', url, directory });
            assertCurrent();
            await checkSelection(false);
          }
        : undefined;
    await checkSelection(!!confirmImport);
    assertCurrent();
    if (body.asyncImport === true && body.repositoryUrl) {
      const explicitDirectory = projectKey.slice(6) || undefined;
      const reserved = await reserveNewProject(
        {
          directory: projectKey.slice(6),
          importParent,
          previewPath,
          confirmImport,
          directories,
          name: changes.name as string | undefined,
          repositoryUrl: body.repositoryUrl as string,
        },
        assertCurrent,
      );
      let authorizedDirectories;
      try {
        assertCurrent();
        if (directories?.length)
          await validateProjectDirectories(`local:${reserved.directory}`, directories);
        authorizedDirectories =
          requestedSelection.length > 0
            ? await captureAuthorizedImportDirectories(requestedSelection)
            : [];
      } catch (error) {
        await reserved.cleanup();
        throw error;
      }
      const {
        repositoryUrl: _url,
        importParent: _parent,
        previewPath: _preview,
        asyncImport: _asyncImport,
        shallow: _shallow,
        replaceImportId: _replaceImportId,
        ...rest
      } = body;
      const backgroundAssert =
        authorization?.kind === 'host'
          ? authorization.assertCurrent
          : authorization?.assertBackgroundCurrent;
      const backgroundAuth: ProjectInfoAuthorization = {
        kind: 'host',
        ...(backgroundAssert ? { assertCurrent: backgroundAssert } : {}),
        ...(preSend ? { preSend } : {}),
      };
      const uploadedIconDraft =
        'icon' in changes && isProjectImageDraft(changes.icon)
          ? changes.icon
          : !('icon' in changes)
            ? retry?.pendingIconDraft ?? null
            : null;
      const finalizeRest =
        uploadedIconDraft && !('icon' in changes) && body.field === 'profile'
          ? {
              ...rest,
              value: {
                ...(rest.value as Record<string, unknown>),
                icon: uploadedIconDraft,
              },
            }
          : rest;
      let importJob;
      try {
        importJob = startAsyncProjectImport({
          owner,
          reserved,
          name: changes.name as string | undefined,
          icon:
            'icon' in changes &&
            typeof changes.icon === 'string' &&
            !isProjectImageDraft(changes.icon)
              ? changes.icon
              : null,
          pendingIconDraft: uploadedIconDraft,
          explicitDirectory,
          importParent,
          directories,
          authorizedDirectories,
          notificationsMuted:
            'notificationsMuted' in changes && typeof changes.notificationsMuted === 'boolean'
              ? changes.notificationsMuted
              : undefined,
          shallow: body.shallow === true,
          replaceImportId,
          requireReplaceFailed: usedRetryAuthorization,
          assertBackgroundCurrent: () => {
            backgroundAssert?.();
          },
          finalize: (callbacks) =>
            commitAsyncProjectImportInfo(
              { ...finalizeRest, projectKey: `local:${reserved.directory}` },
              backgroundAuth,
              `local:${reserved.directory}`,
              callbacks,
            ),
        });
      } catch (error) {
        await reserved.cleanup().catch(() => {});
        throw error;
      }
      assertCurrent();
      return {
        snapshot: {
          ...(await readProjectInfo()),
          importJob,
        },
      };
    }
    const prepared = await prepareNewProject(
      {
        directory: projectKey.slice(6),
        importParent,
        previewPath,
        confirmImport,
        directories,
        name: changes.name as string | undefined,
        repositoryUrl: body.repositoryUrl as string | undefined,
        shallow: body.shallow === true,
      },
      assertCurrent,
    );
    try {
      assertCurrent();
      if (directories?.length)
        await validateProjectDirectories(`local:${prepared.directory}`, directories);
    } catch (error) {
      await prepared.cleanup();
      throw error;
    }
    const {
      repositoryUrl: _url,
      importParent: _parent,
      previewPath: _preview,
      asyncImport: _asyncImport,
      shallow: _shallow,
      replaceImportId: _replaceImportId,
      ...rest
    } = body;
    return writeProjectInfoCore(
      { ...rest, projectKey: `local:${prepared.directory}` },
      authorization,
      { authorizedCreation: `local:${prepared.directory}`, onCommitted, onPreserveDirectory },
      includeSnapshot,
    );
  }
  const currentDirectories = () =>
    resolveProjectDirectories(
      { aliases: [], platform: process.platform, directories: readProjectDirectories() },
      projectKey,
    );
  let confirmedSsh: typeof directories;
  if (remoteRenderer && directories) {
    confirmedSsh = newProjectDirectoryAccess(directories, currentDirectories() ?? [], true);
    if (confirmedSsh.length) {
      const separator = projectKey.indexOf(':', 7);
      assertCurrent();
      await authorization.check({
        kind: 'ssh',
        host: decodeURIComponent(projectKey.slice(7, separator)),
        project: projectKey.slice(separator + 1),
        directories: confirmedSsh,
      });
    }
  }
  assertCurrent();
  const lockPath = ownerScopedUserDataPath('project-info-write.lock');
  await withCrossProcessLock(
    lockPath,
    { label: 'project-info', waitMs: 12_000 },
    async (status) => {
      if (!status.held) throwIpcError('INTERNAL', 'Project settings are busy');
      assertCurrent();
      const previousDirectories = currentDirectories();
      const previousIdentities = directories && readProjectDirectoryIdentities(projectKey);
      const previouslyRegistered = body.create ? await hasRecentWorkdir(projectKey.slice(6)) : true;
      const staleProjectRoot = body.create && previouslyRegistered && projectKey.startsWith('local:')
        ? await hasStaleProjectRoot(projectKey.slice(6))
        : false;
      if (authorizedProjectKey !== projectKey) {
        await authorizeProjectDirectoryChanges({
          projectKey,
          authorization,
          requested: [
            ...(body.create && (!previouslyRegistered || staleProjectRoot)
              ? [{ path: projectKey.slice(6), access: 'write' as const }]
              : []),
            ...(directories ?? []),
          ],
          previous: previousDirectories ?? [],
          confirmedSsh,
        });
      }
      assertCurrent();
      const previousIcon = resolveProjectIcon(
        { aliases: [], icons: readProjectIcons(), platform: process.platform },
        projectKey,
      );
      let icon = changes.icon as string | null;
      if (isProjectImage(icon) && icon !== previousIcon)
        throwIpcError(
          'INVALID_PARAMS',
          'Upload a project image instead of referring to another image',
        );
      if (isProjectImageDraft(icon))
        icon = await importProjectIcon(icon, projectKey, assertCurrent, ...dispatchGuard);
      assertCurrent();
      const previousAliases = body.create ? await core.listProjectAliases() : [];
      const previousName =
        previousAliases.find(
          (row) =>
            projectAliasComparisonKey(row.projectKey, process.platform) ===
            projectAliasComparisonKey(projectKey, process.platform),
        )?.alias ?? '';
      assertCurrent();
      const previousMuted = isProjectKeyMutedSync(projectKey);
      let nameWritten = false;
      let registrationCommitted = false;
      let projectRootRefreshed = false;
      let previousProjectRoot: Awaited<ReturnType<typeof refreshProjectRoot>> = null;
      let directoriesWritten = false;
      let iconWritten = false;
      const previousPrefix = prefix !== undefined ? projectPrefix(projectKey) : undefined;
      let prefixWritten = false;
      let mutedWritten = false;
      try {
        if ('icon' in changes) {
          await setProjectIcon(projectKey, icon, assertCurrent);
          iconWritten = true;
        }
        if (prefix !== undefined) {
          await writeProjectPrefix(projectKey, prefix, assertCurrent);
          prefixWritten = true;
        }
        if ('notificationsMuted' in changes) {
          await setProjectNotificationsMuted(projectKey, changes.notificationsMuted, assertCurrent);
          mutedWritten = true;
        }
        if (directories) {
          const current = await validateProjectDirectories(
            projectKey,
            requestedDirectories!,
            remoteRenderer,
          );
          directories.forEach((item, i) =>
            requireCanonicalProjectDirectory(item.path, current[i]!.path, remoteRenderer),
          );
          assertCurrent();
          await setProjectDirectories(projectKey, directories, assertCurrent);
          directoriesWritten = true;
        }
        if ('name' in changes) {
          await core.upsertProjectAlias(projectKey, changes.name, process.platform, {
            client: getDbClient(),
            assertCurrent,
            ...(preSend && { preSend }),
          });
          nameWritten = true;
        }
        assertCurrent();
        if (body.create) {
          if (staleProjectRoot) {
            const refreshedIdentity = await captureProjectRoot(projectKey.slice(6)).catch(() => {
              throwIpcError('INVALID_PARAMS', 'Could not register project directory');
            });
            assertCurrent();
            previousProjectRoot = await refreshProjectRoot(refreshedIdentity, assertCurrent);
            projectRootRefreshed = true;
          }
          if (
            !(await upsertRecentWorkdir(
              projectKey.slice(6),
              Date.now(),
              process.platform,
              getDbClient(),
              ...dispatchGuard,
            ))
          )
            throwIpcError('INVALID_PARAMS', 'Could not register project directory');
          registrationCommitted = true;
          assertCurrent();
          await restoreLocalProjectVisibility(projectKey.slice(6), owner, assertCurrent);
        }
      } catch (error) {
        try {
          assertCurrent();
          if (body.create && nameWritten)
            await core.upsertProjectAlias(projectKey, previousName, process.platform, {
              client: getDbClient(),
              assertCurrent,
              ...(preSend && { preSend }),
            });
          if (registrationCommitted && !previouslyRegistered) {
            await removeRecentWorkdir(projectKey.slice(6), process.platform, ...dispatchGuard);
            registrationCommitted = false;
          }
          if (projectRootRefreshed) {
            if (previousProjectRoot) await refreshProjectRoot(previousProjectRoot, assertCurrent);
            else await forgetProjectRootIdentity(projectKey.slice(6), assertCurrent);
            projectRootRefreshed = false;
          }
          if (directoriesWritten)
            await setProjectDirectories(projectKey, previousDirectories, assertCurrent, previousIdentities);
          if (mutedWritten) await setProjectNotificationsMuted(projectKey, previousMuted, assertCurrent);
          if (prefixWritten && previousPrefix !== undefined) await writeProjectPrefix(projectKey, previousPrefix, assertCurrent);
          if (iconWritten) await setProjectIcon(projectKey, previousIcon, assertCurrent);
          if ('icon' in changes)
            await releasePreviousProjectImages(projectKey, previousIcon, assertCurrent, ...dispatchGuard).catch(
              () => {},
            );
        } finally {
          if (registrationCommitted) onPreserveDirectory?.();
        }
        throw error;
      }
      if (registrationCommitted) onCommitted?.(projectKey);
      if ('icon' in changes)
        await releasePreviousProjectImages(projectKey, icon, assertCurrent, ...dispatchGuard).catch(() => {});
    },
  );
  if (!includeSnapshot) {
    return { ...(body.create ? { createdProjectKey: projectKey } : {}) };
  }
  assertCurrent();
  return {
    ...(body.create ? { createdProjectKey: projectKey } : {}),
    snapshot: {
      ...(await readProjectInfo()),
      ...(body.create ? { createdProjectKey: projectKey } : {}),
    },
  };
}

export async function readProjectIconImage(input: unknown): Promise<string | null> {
  const body = requireObject(input, 'input');
  const snapshot = await readProjectInfo();
  if (typeof body.projectKey !== 'string')
    throwIpcError('INVALID_PARAMS', 'Invalid project identity');
  const icon = resolveProjectIcon(snapshot, body.projectKey);
  if (!isProjectImage(icon)) return null;
  const result = await readProjectIconBytes(icon);
  const current = getActiveDataOwnerPushStamp();
  if (
    isAppSessionBoundaryPending() ||
    current.dataOwnerId !== snapshot.ownerStamp?.dataOwnerId ||
    current.ownerGeneration !== snapshot.ownerStamp?.ownerGeneration
  )
    throwIpcError('PRECONDITION_FAILED', 'Project account changed');
  return result;
}
