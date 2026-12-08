import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { isExplicitRemoteNotFoundError } from './remotePrecreatedWorktree';
import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import type { AttachedFile } from '@/lib/fileTypes';
import type { ChatMessage } from '@/lib/makerChatStore';
import { normalizeAutoTitle } from '@cindy/maker-shared/session-title';
import { isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { refreshRemoteDeviceSessions } from '@/features/device-link/refreshRemoteSessions';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { createLogger } from '@/lib/logger';
import { markSessionStarting } from '@/lib/sessionStartingStore';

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
  if (retry) {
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
}
