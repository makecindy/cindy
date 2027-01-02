import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import {
  createRemoteSessionWithPrecreatedWorktree,
  isExplicitRemoteNotFoundError,
  isRemotePrecreatedWorktreeCleanupPendingError,
  precreateRemoteDraftWorktree,
  releaseActiveRemotePrecreatedWorktree,
} from './remotePrecreatedWorktree';
import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import type { AttachedFile, MentionedResource } from '@/lib/fileTypes';
import type { Session } from '@/lib/ccAgent.types';
import type { ChatMessage } from '@/lib/makerChatStore';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { formatRemoteError, isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { remoteProjectsStore, type CreationPreview } from '@/features/device-link/remoteProjectsStore';
import { createLogger } from '@/lib/logger';
import { clearSessionStarting, markSessionStarting } from '@/lib/sessionStartingStore';
import {
  clearDraftAndNotify,
  flushDraft,
  getDraft as getComposerDraft,
  restoreRemoteOptimisticDraft,
  saveDraft as saveComposerDraft,
} from '@/lib/composerDraftStore';
import { plainTextToComposerDocument } from '@/lib/composerListDocument';
import { remoteWorktreeProjectKey } from '@cindy/maker-shared/worktree-paths';
import { resolveTaskWorktreeName } from '@/lib/worktreeModelNaming';
import { patchDraft, setProjectWorktreePreference } from '@/state/newMakerDraft';
import {
  completePendingRemoteCreation,
  failPendingRemoteCreation,
  fromOutboxAttachments,
  getPendingRemoteCreation,
  hasPendingRemoteCreation,
  isRemoteOutboxPersistenceAvailable,
  markPendingRemoteCreationHostStarted,
  recordPendingRemoteCreation,
  toOutboxAttachments,
  updatePendingRemoteCreationAttachments,
  updatePendingRemoteCreationWorktree,
  waitForRemoteCreationReconnect,
} from '@/lib/desktopRemoteOutbox';
import type {
  DesktopRemoteOutboxCreationRecord,
  DesktopRemoteOutboxWorktreeIntent,
} from '../../../main/maker-host/remoteOutboxStoreCore';

import { buildProvisionalRemoteSession, type DeviceLinkCreateArgs } from './deviceLinkCreateArgs';
import {
  getModelDisplayNameCacheGeneration,
  recordModelDisplayName,
} from '@/state/modelDisplayNameCache';
import {
  findModelGroupRoute,
  modelGroupAutoSwitchOn,
  modelGroupSelectionForOwner,
  type ModelGroupResolveResult,
  type ModelGroupsConfig,
  type ModelGroupSelection,
  type ModelGroupSessionBindingView,
} from '../../../shared/modelGroups';

const log = createLogger('remoteSessionHandoff');

export interface RemoteSessionHandoffParams {
  deviceId: string;
  deviceName: string;
  remoteSessionId: string;
  workDir?: string;
  createArgs: DeviceLinkCreateArgs;
  nowIso: string;
  logTag: string;
  markFirstSend?: boolean;
  worktree?: DesktopRemoteOutboxWorktreeIntent;
  mentions?: MentionedResource[];
  collabOptions?: Record<string, unknown>;
  modelDisplayName?: string;
  catalogDeviceId?: string;
  modelGroupBinding?: Session['modelGroupBinding'];
  discardModelGroupPreview?: boolean;
  modelGroupPreview?: {
    selection: ModelGroupSelection;
    config: ModelGroupsConfig;
    routeResult: ModelGroupResolveResult;
    taskEffortLevel?: string | null;
  };
}

function resolveProvisionalModelGroupBinding(
  p: Pick<RemoteSessionHandoffParams, 'modelGroupBinding' | 'modelGroupPreview'>,
): ModelGroupSessionBindingView | undefined {
  if (p.modelGroupBinding) return p.modelGroupBinding;
  const preview = p.modelGroupPreview;
  if (!preview || preview.routeResult.outcome !== 'routed') return undefined;
  const route = findModelGroupRoute(preview.config, preview.selection);
  return {
    selection: modelGroupSelectionForOwner(preview.selection),
    routeName: route?.parent?.name ?? route?.name ?? preview.routeResult.groupName,
    ...(route?.parent
      ? { parentId: route.parent.id, parentName: route.parent.name, isSourceRoute: true as const }
      : {}),
    autoSwitch: route ? modelGroupAutoSwitchOn(route) : false,
    ...(preview.routeResult.route.accountId ? { currentAccountId: preview.routeResult.route.accountId } : {}),
    ...(preview.taskEffortLevel
      ? { taskEffort: true as const, taskEffortLevel: preview.taskEffortLevel }
      : {}),
  };
}

function seedRemoteCreationModelDisplayName(p: RemoteSessionHandoffParams): void {
  if (!p.modelDisplayName || p.createArgs.agentKind === 'acp' || !p.createArgs.model) return;
  const cacheGeneration = getModelDisplayNameCacheGeneration();
  const targetDeviceId = p.catalogDeviceId ?? p.deviceId;
  recordModelDisplayName(
    {
      deviceId: targetDeviceId,
      providerId: p.createArgs.providerId ?? null,
      agentKind: p.createArgs.agentKind,
      modelId: p.createArgs.model,
    },
    p.modelDisplayName,
    cacheGeneration,
  );
}

export function commitRemoteSessionHandoff(p: RemoteSessionHandoffParams): void {
  remoteProjectsStore.pinSessionOrigin(p.deviceId, p.remoteSessionId);
  markSessionStarting(p.remoteSessionId);
  if (p.markFirstSend) remoteProjectsStore.setPendingFirstSend(p.remoteSessionId, p.nowIso);
  const existing = remoteProjectsStore.getDeviceSessions(p.deviceId).some(row => row.id === p.remoteSessionId);
  if (existing) return;
  if (p.workDir) {
    const previewRow = remoteProjectsStore.getCreationPreview(p.remoteSessionId)?.row;
    const modelGroupBinding = p.discardModelGroupPreview ? undefined
      : resolveProvisionalModelGroupBinding(p) ?? previewRow?.modelGroupBinding;
    const row = buildProvisionalRemoteSession({
      sessionId: p.remoteSessionId,
      workDir: p.workDir,
      args: p.createArgs,
      nowIso: p.nowIso,
      ...(modelGroupBinding ? { modelGroupBinding } : {}),
    });
    const projectDir = previewRow?.projectDir;
    remoteProjectsStore.mergeDeviceSessions(p.deviceId, p.deviceName, [projectDir ? { ...row, projectDir } : row]);
  }
  void refreshRemoteDeviceSessions(p.deviceId, p.deviceName)
    .then((refreshResult) => {
      if (refreshResult !== 'ok') {
        log.warn(`[${p.logTag}] remote sessions refresh after create`, refreshResult);
      }
    })
    .catch((err) => {
      log.warn(`[${p.logTag}] remote sessions refresh after create threw`, err);
    });
}

export async function previewRemoteCreation(p: RemoteSessionHandoffParams, title: string | null, message: ChatMessage, files?: AttachedFile[]): Promise<void> {
  const owner = getDataOwnerGeneration();
  if (getPendingRemoteCreation(p.remoteSessionId)?.clientId !== message.clientId) {
    await recordPendingRemoteCreation({
      deviceId: p.deviceId,
      deviceName: p.deviceName,
      sessionId: p.remoteSessionId,
      clientId: message.clientId,
      title: title ?? '',
      createArgs: { ...p.createArgs } as Record<string, unknown>,
      firstMessage: {
        clientId: message.clientId,
        content: message.content,
        createdAt: message.createdAt ?? p.nowIso,
        model: p.createArgs.model,
        effort: p.createArgs.effort ?? undefined,
        workingDir: p.workDir ?? p.createArgs.workingDir,
        attachments: toOutboxAttachments(files),
        ...(p.mentions?.length ? { mentions: p.mentions } : {}),
        ...(message.quotesEncoded ? { quotesEncoded: true } : {}),
        ...(message.agentReferences?.length ? { agentReferences: message.agentReferences } : {}),
        ...(message.pastedTextRanges?.length ? { pastedTextRanges: message.pastedTextRanges } : {}),
        ...(message.slashCommandRanges !== undefined
          ? { slashCommandRanges: message.slashCommandRanges }
          : {}),
        permissionModeAtSend: p.createArgs.permissionMode,
        ...(p.createArgs.planMode !== undefined ? { planModeAtSend: p.createArgs.planMode } : {}),
      },
      ...(p.worktree ? { worktree: p.worktree } : {}),
      ...(p.collabOptions ? { collabOptions: p.collabOptions } : {}),
    });
  }
  if (!isDataOwnerGenerationCurrent(owner)) throw new Error('Remote creation owner changed');
  remoteProjectsStore.pinSessionOrigin(p.deviceId, p.remoteSessionId);
  markSessionStarting(p.remoteSessionId);
  if (title) remoteProjectsStore.setPendingTitlePreview(p.remoteSessionId, title, Boolean(normalizeAutoTitle(message.content)));
  remoteProjectsStore.setPendingFirstSend(p.remoteSessionId, p.nowIso);
  seedRemoteCreationModelDisplayName(p);
  const modelGroupBinding = resolveProvisionalModelGroupBinding(p);
  const preview = buildTaskCreationPreview(p.remoteSessionId, p.workDir, p.createArgs, p.nowIso, title, message, files);
  remoteProjectsStore.setCreationPreview({
    ...preview,
    row: {
      ...preview.row,
      ...(modelGroupBinding ? { modelGroupBinding } : {}),
      deviceLinkDeviceId: p.deviceId,
      deviceLinkDeviceName: p.deviceName,
      deviceLinkConnectionStatus: 'connected',
    },
  });
}

export function updateRemoteCreationPrecreatedWorktree(
  sessionId: string,
  update: {
    createdPath: string;
    recoveryKey: string;
    createdAt?: number;
    createArgs?: DeviceLinkCreateArgs;
  },
): void {
  updatePendingRemoteCreationWorktree(sessionId, {
    createdPath: update.createdPath,
    recoveryKey: update.recoveryKey,
    ...(update.createdAt !== undefined ? { createdAt: update.createdAt } : {}),
    ...(update.createArgs
      ? { createArgs: { ...update.createArgs } as Record<string, unknown> }
      : {}),
  });
}

export function buildTaskCreationPreview(id: string, workDir: string | undefined, args: DeviceLinkCreateArgs,
  nowIso: string, title: string | null, message: ChatMessage, files?: AttachedFile[],
  kind?: 'task' | 'worktree') {
  const row = buildProvisionalRemoteSession({ sessionId: id, workDir: workDir ?? '', args, nowIso });
  const attachments = buildUserMessageAttachmentPayload(files);
  return {
    row: { ...row, projectDir: args.workingDir, title: title || row.title, userSendAt: nowIso },
    message: { ...message, images: attachments.imageAttachments, files: attachments.fileAttachments },
    ...(kind ? { kind } : {}),
  };
}

export function updateRemoteCreationAttachments(id: string, files: AttachedFile[],
  store: Pick<typeof remoteProjectsStore, 'getCreationPreview' | 'setCreationPreview'> = remoteProjectsStore): void {
  updatePendingRemoteCreationAttachments(id, files);
  const preview = store.getCreationPreview(id);
  if (!preview) return;
  const { imageAttachments, fileAttachments } = buildUserMessageAttachmentPayload(files);
  store.setCreationPreview({
    ...preview, message: { ...preview.message, images: imageAttachments, files: fileAttachments },
  });
}

const retryTargets = new WeakMap<ReturnType<typeof getDataOwnerGeneration>, Map<string, string>>();
function targetKey(deviceId: string, args: DeviceLinkCreateArgs): string {
  return JSON.stringify([deviceId, { ...args, id: undefined }]);
}

export function rememberRemoteCreationRetry(id: string, deviceId: string, args: DeviceLinkCreateArgs): void {
  const owner = getDataOwnerGeneration();
  const targets = retryTargets.get(owner) ?? new Map();
  targets.set(id, targetKey(deviceId, args));
  retryTargets.set(owner, targets);
}

export function remoteCreationRetryId(composerKey: string, deviceId: string, args: DeviceLinkCreateArgs): string | undefined {
  const id = composerKey.replace(/^remote-create-draft-/, '');
  if (composerKey !== id && retryTargets.get(getDataOwnerGeneration())?.get(id) === targetKey(deviceId, args)) return id;
  return undefined;
}

type RetryableRemoteCreationError = (error: unknown) => boolean | Promise<boolean>;

async function readLocalDeviceLinkStandby(): Promise<boolean | undefined> {
  try {
    const state = await window.electronAPI?.deviceLink?.getState?.();
    return typeof state?.standby === 'boolean' ? state.standby : undefined;
  } catch {
    return undefined;
  }
}

async function isLocalDeviceLinkOwnershipPending(error: unknown): Promise<boolean> {
  if (!formatRemoteError(error).includes('DEVICE_LINK_STANDBY')) return false;
  return (await readLocalDeviceLinkStandby()) === false;
}

async function isRetryableResumedCreationError(error: unknown): Promise<boolean> {
  return isTransientRemoteError(error) || await isLocalDeviceLinkOwnershipPending(error);
}

export async function createRemoteSessionForPreview(
  args: DeviceLinkCreateArgs, id: string,
  invoke: (channel: string, args: unknown[]) => Promise<unknown>,
  retry = false,
  isRetryableError: RetryableRemoteCreationError = isTransientRemoteError,
): Promise<{ sessionId: string; workDir?: string }> {
  const owner = getDataOwnerGeneration();
  const probe = async () => {
    const row = await invoke('local-db:sessions:get', [id]) as { id?: string; workingDir?: string; status?: string };
    if (row?.id !== id || row.status !== 'active' || !row.workingDir) throw new Error('Remote task could not be confirmed');
    retryTargets.get(owner)?.delete(id);
    return { sessionId: id, workDir: row.workingDir };
  };
  let shouldProbeFirst = retry;
  let backoffMs = 3_000;
  while (true) {
    try {
      if (shouldProbeFirst) {
        try { return await probe(); }
        catch (error) { if (!isExplicitRemoteNotFoundError(error)) throw error; }
      }
      let result: { sessionId?: string; workDir?: string } | null;
      try {
        result = await invoke('maker:create-session', [args]) as typeof result;
      } catch (error) {
        if (isTransientRemoteError(error)) {
          try { return await probe(); } catch { }
        }
        throw error;
      }
      if (result?.sessionId !== id) throw new Error('Remote host did not confirm the requested task');
      retryTargets.get(owner)?.delete(id);
      return { sessionId: id, workDir: result.workDir };
    } catch (error) {
      const verdict = isRetryableError(error);
      const retryable = typeof verdict === 'boolean' ? verdict : await verdict;
      const pending = getPendingRemoteCreation(id);
      if (
        retryable &&
        pending &&
        hasPendingRemoteCreation(id) &&
        isRemoteOutboxPersistenceAvailable() &&
        isDataOwnerGenerationCurrent(owner)
      ) {
        markPendingRemoteCreationHostStarted(id);
        const action = await waitForRemoteCreationReconnect(id, pending.deviceId, backoffMs);
        if (action === 'cancelled' || !isDataOwnerGenerationCurrent(owner)) throw error;
        backoffMs = Math.min(backoffMs * 2, 15_000);
        shouldProbeFirst = true;
        continue;
      }
      throw error;
    }
  }
}

export async function resumePersistedRemoteCreation(
  record: DesktopRemoteOutboxCreationRecord,
  dispatchFirstMessage: (input: {
    deviceId: string;
    sessionId: string;
    workingDir: string;
    createArgs: DeviceLinkCreateArgs;
    firstMessage: DesktopRemoteOutboxCreationRecord['firstMessage'];
    files: AttachedFile[] | undefined;
    collabOptions?: Record<string, unknown>;
  }) => Promise<boolean | 'retry-persistence'>,
  options?: {
    onEditAfterFailureNavigate?: (sessionId: string) => void;
  },
): Promise<void> {
  const owner = getDataOwnerGeneration();
  const effectiveCreateArgs: DeviceLinkCreateArgs = {
    ...(record.createArgs as unknown as DeviceLinkCreateArgs),
  };
  const worktreeProjectDir = record.worktree?.enabled && record.worktree.onDemand &&
    record.worktree.workingDir && record.worktree.workingDir !== record.worktree.baseRepo
    ? record.worktree.workingDir : undefined;
  if (worktreeProjectDir && effectiveCreateArgs.projectDir === undefined) {
    effectiveCreateArgs.projectDir = worktreeProjectDir;
  }
  const files = fromOutboxAttachments(record.firstMessage.attachments);
  const nowIso = record.firstMessage.createdAt;
  const message: ChatMessage = {
    clientId: record.firstMessage.clientId,
    role: 'user',
    content: record.firstMessage.content,
    createdAt: nowIso,
    isPendingPersist: true,
    ...(record.firstMessage.quotesEncoded ? { quotesEncoded: true } : {}),
    ...(record.firstMessage.agentReferences
      ? { agentReferences: record.firstMessage.agentReferences as ChatMessage['agentReferences'] }
      : {}),
    ...(record.firstMessage.pastedTextRanges
      ? { pastedTextRanges: record.firstMessage.pastedTextRanges as ChatMessage['pastedTextRanges'] }
      : {}),
    ...(record.firstMessage.slashCommandRanges !== undefined
      ? {
          slashCommandRanges:
            record.firstMessage.slashCommandRanges as ChatMessage['slashCommandRanges'],
        }
      : {}),
  };
  const workDir = record.worktree?.createdPath ?? record.firstMessage.workingDir ?? effectiveCreateArgs.workingDir;
  if (record.state === 'failed') {
    const preview = buildTaskCreationPreview(record.sessionId, workDir, effectiveCreateArgs, nowIso, record.title || null, message, files);
    remoteProjectsStore.pinSessionOrigin(record.deviceId, record.sessionId);
    showFailedPreview({
      ...preview,
      row: {
        ...preview.row,
        deviceLinkDeviceId: record.deviceId,
        deviceLinkDeviceName: record.deviceName,
        deviceLinkConnectionStatus: remoteProjectsStore.getDeviceIds().includes(record.deviceId) ? 'connected' : 'disconnected',
      },
    });
    return;
  }
  await previewRemoteCreation(
    {
      deviceId: record.deviceId,
      deviceName: record.deviceName,
      remoteSessionId: record.sessionId,
      workDir,
      createArgs: effectiveCreateArgs,
      nowIso,
      logTag: 'resumed remote outbox creation',
      ...(record.worktree ? { worktree: record.worktree } : {}),
      ...(record.firstMessage.mentions?.length
        ? { mentions: record.firstMessage.mentions as MentionedResource[] }
        : {}),
      ...(record.collabOptions ? { collabOptions: record.collabOptions } : {}),
    },
    record.title || null,
    message,
    files,
  );
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) return;
  const isCurrentOwner = () => isDataOwnerGenerationCurrent(owner);
  const isCurrentCreation = () => isCurrentOwner() &&
    getPendingRemoteCreation(record.sessionId)?.clientId === record.clientId;
  if (!isCurrentCreation()) return;
  const invokeRemote = (channel: string, args: unknown[]) => {
    if (!isCurrentCreation()) throw new Error('Remote creation is no longer current');
    return invoke(record.deviceId, channel, args);
  };

  const isRetryableWorktreeError = async (error: unknown): Promise<boolean> => {
    if (isRemotePrecreatedWorktreeCleanupPendingError(error) && error.failureKind === 'offline') {
      return (await readLocalDeviceLinkStandby()) !== true;
    }
    return await isRetryableResumedCreationError(error);
  };

  const createWithPrecreatedWorktreeWithRetry = async (
    worktreePath: string,
    recoveryKey: string,
    createdAt?: number,
  ): Promise<{ sessionId: string; workDir: string }> => {
    effectiveCreateArgs.workingDir = worktreePath;
    let shouldProbeFirst = Boolean(record.hostCreateStarted);
    let backoffMs = 3_000;
    while (true) {
      try {
        if (shouldProbeFirst) {
          try {
            const row = (await invokeRemote('local-db:sessions:get', [record.sessionId])) as {
              id?: string;
              workingDir?: string;
              status?: string;
            };
            if (row?.id === record.sessionId && row.status === 'active' && row.workingDir) {
              return { sessionId: record.sessionId, workDir: row.workingDir };
            }
          } catch (probeErr) {
            if (!isExplicitRemoteNotFoundError(probeErr)) throw probeErr;
          }
        }
        const sessionId = await createRemoteSessionWithPrecreatedWorktree({
          deviceId: record.deviceId,
          deviceName: record.deviceName,
          sessionId: record.sessionId,
          path: worktreePath,
          recoveryKey,
          ...(owner.dataOwnerId ? { dataOwnerId: owner.dataOwnerId } : {}),
          ...(createdAt !== undefined ? { createdAt } : {}),
          createArgs: effectiveCreateArgs,
          invoke: invokeRemote,
          isCurrent: isCurrentOwner,
        });
        return { sessionId, workDir: worktreePath };
      } catch (error) {
        if (
          await isRetryableWorktreeError(error) &&
          hasPendingRemoteCreation(record.sessionId) &&
          isRemoteOutboxPersistenceAvailable() &&
          isCurrentOwner()
        ) {
          markPendingRemoteCreationHostStarted(record.sessionId);
          const action = await waitForRemoteCreationReconnect(
            record.sessionId,
            record.deviceId,
            backoffMs,
          );
          if (action === 'cancelled' || !isCurrentOwner()) throw error;
          backoffMs = Math.min(backoffMs * 2, 15_000);
          shouldProbeFirst = true;
          continue;
        }
        throw error;
      }
    }
  };

  try {
    let created: { sessionId: string; workDir?: string };
    if (record.worktree?.enabled) {
      if (record.worktree.createdPath) {
        created = await createWithPrecreatedWorktreeWithRetry(
          record.worktree.createdPath,
          record.worktree.recoveryKey,
          record.worktree.createdAt,
        );
      } else if (
        record.worktree.baseRepo &&
        record.worktree.supportsRecoveryKeyDiscard === true
      ) {
        let backoffMs = 3_000;
        let precreated: { path: string; recoveryKey: string; createdAt: number };
        while (true) {
          try {
            const res = await precreateRemoteDraftWorktree({
              deviceId: record.deviceId,
              deviceName: record.deviceName,
              sessionId: record.sessionId,
              dataOwnerId: owner.dataOwnerId,
              baseRepo: record.worktree.baseRepo,
              name: record.worktree.name ?? '',
              sourceBranch: record.worktree.sourceBranch ?? 'HEAD',
              ...(record.worktree.onDemand ? { onDemand: true, agentKind: record.worktree.agentKind } : {}),
              ...(record.worktree.sparseProfile ? { sparseProfile: record.worktree.sparseProfile } : {}),
              ...(worktreeProjectDir ? { projectDir: worktreeProjectDir } : {}),
              resolveName: async (name) => {
                try {
                  return await resolveTaskWorktreeName(record.firstMessage.content, name);
                } catch {
                  return name;
                }
              },
              makeRecoveryKey: () => record.worktree?.recoveryKey || `${record.sessionId}-${Date.now()}`,
              invoke: invokeRemote,
              isCurrent: isCurrentOwner,
              progress: {
                start: () => undefined,
                named: () => undefined,
                end: () => undefined,
              },
            });
            if (res.ok) {
              precreated = res;
              break;
            }
            if (
              await isRetryableResumedCreationError(res.error.message) &&
              hasPendingRemoteCreation(record.sessionId) &&
              isRemoteOutboxPersistenceAvailable() &&
              isCurrentOwner()
            ) {
              const action = await waitForRemoteCreationReconnect(
                record.sessionId,
                record.deviceId,
                backoffMs,
              );
              if (action === 'cancelled' || !isCurrentOwner()) {
                throw new Error(res.error.message);
              }
              backoffMs = Math.min(backoffMs * 2, 15_000);
              continue;
            }
            throw new Error(res.error.message);
          } catch (err) {
            if (
              await isRetryableWorktreeError(err) &&
              hasPendingRemoteCreation(record.sessionId) &&
              isRemoteOutboxPersistenceAvailable() &&
              isCurrentOwner()
            ) {
              const action = await waitForRemoteCreationReconnect(
                record.sessionId,
                record.deviceId,
                backoffMs,
              );
              if (action === 'cancelled' || !isCurrentOwner()) throw err;
              backoffMs = Math.min(backoffMs * 2, 15_000);
              continue;
            }
            throw err;
          }
        }
        try {
          effectiveCreateArgs.workingDir = precreated.path;
          updateRemoteCreationPrecreatedWorktree(record.sessionId, {
            createdPath: precreated.path,
            recoveryKey: precreated.recoveryKey,
            createdAt: precreated.createdAt,
            createArgs: effectiveCreateArgs,
          });
          created = await createWithPrecreatedWorktreeWithRetry(
            precreated.path,
            precreated.recoveryKey,
            precreated.createdAt,
          );
        } finally {
          releaseActiveRemotePrecreatedWorktree({
            deviceId: record.deviceId,
            sessionId: record.sessionId,
            ...(owner.dataOwnerId ? { dataOwnerId: owner.dataOwnerId } : {}),
          });
        }
      } else {
        throw new Error('Worktree creation cannot resume automatically without precreation support');
      }
    } else {
      created = await createRemoteSessionForPreview(
        effectiveCreateArgs,
        record.sessionId,
        invokeRemote,
        Boolean(record.hostCreateStarted),
        isRetryableResumedCreationError,
      );
    }
    if (!isCurrentCreation()) return;
    const workDir =
      created.workDir ?? record.firstMessage.workingDir ?? effectiveCreateArgs.workingDir ?? '';
    commitRemoteSessionHandoff({
      deviceId: record.deviceId,
      deviceName: record.deviceName,
      remoteSessionId: record.sessionId,
      workDir,
      createArgs: effectiveCreateArgs,
      nowIso,
      logTag: 'resumed remote outbox creation',
      markFirstSend: true,
    });
    let accepted = false;
    if (workDir) {
      let backoffMs = 3_000;
      while (isCurrentCreation()) {
        const result = await dispatchFirstMessage({
          deviceId: record.deviceId,
          sessionId: record.sessionId,
          workingDir: workDir,
          createArgs: effectiveCreateArgs,
          firstMessage: record.firstMessage,
          files,
          ...(record.collabOptions ? { collabOptions: record.collabOptions } : {}),
        });
        if (!isCurrentCreation()) return;
        if (result !== 'retry-persistence') {
          accepted = result;
          break;
        }
        const action = await waitForRemoteCreationReconnect(record.sessionId, record.deviceId, backoffMs);
        if (action === 'cancelled' || !isCurrentCreation()) return;
        backoffMs = Math.min(backoffMs * 2, 15_000);
      }
    }
    if (!isCurrentCreation()) return;
    if (!accepted) {
      const text =
        record.firstMessage.content.trim().length > 0
          ? plainTextToComposerDocument(record.firstMessage.content)
          : null;
      const attachments = files ? [...files] : [];
      if (text || attachments.length > 0) {
        flushDraft(record.sessionId);
        restoreRemoteOptimisticDraft(record.sessionId, {
          clientId: record.firstMessage.clientId,
          text,
          attachments,
          browserComments: [],
        });
      }
      remoteProjectsStore.clearPendingTitlePreview(record.sessionId);
      remoteProjectsStore.clearPendingFirstSend(record.sessionId);
    }
    remoteProjectsStore.clearCreationPreview(record.sessionId);
    completePendingRemoteCreation(record.sessionId);
  } catch (err) {
    if (!isCurrentCreation()) return;
    log.warn('resumed persisted remote creation failed', {
      sessionId: record.sessionId,
      error: String(err),
    });
    clearSessionStarting(record.sessionId);
    remoteProjectsStore.clearPendingTitlePreview(record.sessionId);
    remoteProjectsStore.clearPendingFirstSend(record.sessionId);
    const preview = remoteProjectsStore.getCreationPreview(record.sessionId);
    if (!preview) {
      failPendingRemoteCreation(record.sessionId);
      return;
    }
    showFailedPreview(preview);
  }

  function showFailedPreview(preview: CreationPreview): void {
    const editAfterFailure = () => {
      if (
        !isDataOwnerGenerationCurrent(owner) ||
        remoteProjectsStore.getCreationPreview(record.sessionId)?.editAfterFailure !== editAfterFailure
      ) {
        return;
      }
      if (!record.worktree?.enabled) {
        rememberRemoteCreationRetry(record.sessionId, record.deviceId, effectiveCreateArgs);
      }
      const recoveredKey = `remote-create-draft-${record.sessionId}`;
      flushDraft(record.sessionId);
      const followup = getComposerDraft(record.sessionId);
      if (followup) saveComposerDraft(recoveredKey, followup);
      restoreRemoteOptimisticDraft(recoveredKey, {
        clientId: record.firstMessage.clientId,
        text: record.firstMessage.content
          ? plainTextToComposerDocument(record.firstMessage.content)
          : null,
        attachments: files ?? [],
        browserComments: [],
      });
      clearDraftAndNotify(record.sessionId, { reason: 'sent' });
      const restoreWorkingDir = record.worktree?.workingDir ?? effectiveCreateArgs.workingDir ?? '';
      if (record.worktree?.enabled && restoreWorkingDir) {
        const mode = record.worktree.onDemand ? 'on-demand' : undefined;
        setProjectWorktreePreference(restoreWorkingDir, true, mode);
        const remoteKey = record.deviceId
          ? remoteWorktreeProjectKey(record.deviceId, record.worktree.baseRepo || restoreWorkingDir)
          : null;
        if (remoteKey) setProjectWorktreePreference(remoteKey, true, mode);
      }
      patchDraft({
        workingDir: restoreWorkingDir,
        deviceLinkDeviceId: record.deviceId,
        deviceLinkDeviceName: record.deviceName,
        extraDirs: effectiveCreateArgs.extraDirs ?? [],
        writableDirs: effectiveCreateArgs.writableDirs ?? [],
      });
      remoteProjectsStore.clearCreationPreview(record.sessionId);
      failPendingRemoteCreation(record.sessionId);
      options?.onEditAfterFailureNavigate?.(record.sessionId);
    };
    remoteProjectsStore.setCreationPreview({ ...preview, editAfterFailure });
  }
}
