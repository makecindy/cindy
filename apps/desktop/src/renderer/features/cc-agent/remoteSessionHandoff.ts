import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { isExplicitRemoteNotFoundError } from './remotePrecreatedWorktree';
import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import type { AttachedFile } from '@/lib/fileTypes';
import type { ChatMessage } from '@/lib/makerChatStore';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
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
import { patchDraft } from '@/state/newMakerDraft';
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
  waitForRemoteCreationReconnect,
} from '@/lib/desktopRemoteOutbox';
import type { DesktopRemoteOutboxCreationRecord } from '../../../main/maker-host/remoteOutboxStoreCore';

import { buildProvisionalRemoteSession, type DeviceLinkCreateArgs } from './deviceLinkCreateArgs';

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
}

export function commitRemoteSessionHandoff(p: RemoteSessionHandoffParams): void {
  remoteProjectsStore.pinSessionOrigin(p.deviceId, p.remoteSessionId);
  markSessionStarting(p.remoteSessionId);
  if (p.markFirstSend) remoteProjectsStore.setPendingFirstSend(p.remoteSessionId, p.nowIso);
  const existing = remoteProjectsStore.getDeviceSessions(p.deviceId).some(row => row.id === p.remoteSessionId);
  if (existing) return;
  if (p.workDir) {
    const row = buildProvisionalRemoteSession({
      sessionId: p.remoteSessionId, workDir: p.workDir, args: p.createArgs, nowIso: p.nowIso,
    });
    const projectDir = remoteProjectsStore.getCreationPreview(p.remoteSessionId)?.row.projectDir;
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

export function previewRemoteCreation(p: RemoteSessionHandoffParams, title: string | null, message: ChatMessage, files?: AttachedFile[]): void {
  remoteProjectsStore.pinSessionOrigin(p.deviceId, p.remoteSessionId);
  markSessionStarting(p.remoteSessionId);
  if (title) remoteProjectsStore.setPendingTitlePreview(p.remoteSessionId, title, Boolean(normalizeAutoTitle(message.content)));
  remoteProjectsStore.setPendingFirstSend(p.remoteSessionId, p.nowIso);
  recordPendingRemoteCreation({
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
      ...(message.quotesEncoded ? { quotesEncoded: true } : {}),
      ...(message.agentReferences?.length ? { agentReferences: message.agentReferences } : {}),
      ...(message.pastedTextRanges?.length ? { pastedTextRanges: message.pastedTextRanges } : {}),
      ...(message.slashCommandRanges !== undefined
        ? { slashCommandRanges: message.slashCommandRanges }
        : {}),
      permissionModeAtSend: p.createArgs.permissionMode,
      ...(p.createArgs.planMode !== undefined ? { planModeAtSend: p.createArgs.planMode } : {}),
    },
  });
  const preview = buildTaskCreationPreview(p.remoteSessionId, p.workDir, p.createArgs, p.nowIso, title, message, files);
  remoteProjectsStore.setCreationPreview({
    ...preview,
    row: { ...preview.row, deviceLinkDeviceId: p.deviceId, deviceLinkDeviceName: p.deviceName, deviceLinkConnectionStatus: 'connected' },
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

export async function createRemoteSessionForPreview(
  args: DeviceLinkCreateArgs, id: string,
  invoke: (channel: string, args: unknown[]) => Promise<unknown>,
  retry = false,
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
      const pending = getPendingRemoteCreation(id);
      if (
        isTransientRemoteError(error) &&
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
    sessionId: string;
    workingDir: string;
    createArgs: DeviceLinkCreateArgs;
    firstMessage: DesktopRemoteOutboxCreationRecord['firstMessage'];
    files: AttachedFile[] | undefined;
  }) => Promise<boolean>,
  options?: {
    onEditAfterFailureNavigate?: (sessionId: string) => void;
  },
): Promise<void> {
  const owner = getDataOwnerGeneration();
  const createArgs = record.createArgs as unknown as DeviceLinkCreateArgs;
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
  previewRemoteCreation(
    {
      deviceId: record.deviceId,
      deviceName: record.deviceName,
      remoteSessionId: record.sessionId,
      workDir: record.firstMessage.workingDir ?? createArgs.workingDir,
      createArgs,
      nowIso,
      logTag: 'resumed remote outbox creation',
    },
    record.title || null,
    message,
    files,
  );
  const invoke = window.electronAPI?.deviceLink?.invoke;
  if (!invoke) return;
  try {
    const created = await createRemoteSessionForPreview(
      createArgs,
      record.sessionId,
      (channel, args) => invoke(record.deviceId, channel, args),
      Boolean(record.hostCreateStarted),
    );
    if (!isDataOwnerGenerationCurrent(owner) || !hasPendingRemoteCreation(record.sessionId)) return;
    const workDir = created.workDir ?? record.firstMessage.workingDir ?? createArgs.workingDir ?? '';
    commitRemoteSessionHandoff({
      deviceId: record.deviceId,
      deviceName: record.deviceName,
      remoteSessionId: record.sessionId,
      workDir,
      createArgs,
      nowIso,
      logTag: 'resumed remote outbox creation',
      markFirstSend: true,
    });
    if (workDir) {
      await dispatchFirstMessage({
        sessionId: record.sessionId,
        workingDir: workDir,
        createArgs,
        firstMessage: record.firstMessage,
        files,
      });
    }
    remoteProjectsStore.clearCreationPreview(record.sessionId);
    completePendingRemoteCreation(record.sessionId);
  } catch (err) {
    if (!isDataOwnerGenerationCurrent(owner)) return;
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
    const editAfterFailure = () => {
      if (
        !isDataOwnerGenerationCurrent(owner) ||
        !remoteProjectsStore.getCreationPreview(record.sessionId)
      ) {
        return;
      }
      if (!record.worktree?.enabled) {
        rememberRemoteCreationRetry(record.sessionId, record.deviceId, createArgs);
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
      clearDraftAndNotify(record.sessionId);
      patchDraft({
        workingDir: createArgs.workingDir ?? '',
        deviceLinkDeviceId: record.deviceId,
        deviceLinkDeviceName: record.deviceName,
        extraDirs: createArgs.extraDirs ?? [],
        writableDirs: createArgs.writableDirs ?? [],
      });
      remoteProjectsStore.clearCreationPreview(record.sessionId);
      failPendingRemoteCreation(record.sessionId);
      options?.onEditAfterFailureNavigate?.(record.sessionId);
    };
    remoteProjectsStore.setCreationPreview({ ...preview, editAfterFailure });
  }
}
