import { t } from 'i18next';
import { extractIpcError } from '../../../shared/ipcError';
import type { MiniDeliverRequest, MiniDeliverResult } from '../../../shared/catMini';
import type { AttachedFile } from '@/lib/fileTypes';

export type DeliverSession = {
  id: string;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  workingDir?: string | null;
  status?: string | null;
};

export type DeliverDeps = {
  isOwnerCurrent(owner: number): boolean;
  routedDevice(sessionId: string): string | undefined;
  isDeviceDisconnected(deviceId: string): boolean;
  readSession(request: MiniDeliverRequest): Promise<DeliverSession | null>;
  send(
    sessionId: string,
    text: string,
    model: string,
    effort: string,
    permissionMode: string,
    workingDir: string,
    files?: AttachedFile[],
  ): Promise<boolean>;
};

const fail = (error: string): MiniDeliverResult => ({ ok: false, error });

export async function deliverMiniMessage(
  request: MiniDeliverRequest,
  deps: DeliverDeps,
): Promise<MiniDeliverResult> {
  if (!request || typeof request.sessionId !== 'string' || !request.sessionId)
    return fail(t('desktopCat.pick'));
  if (!deps.isOwnerCurrent(request.owner)) return fail(t('deviceLinkSendScope.invalid'));
  if (request.local ? request.deviceId !== null : !request.deviceId)
    return fail(t('desktopCat.unavailable'));
  const text = typeof request.text === 'string' ? request.text.trim() : '';
  if (!text && !request.file) return fail(t('desktopCat.invalid'));
  if (request.deviceId && deps.isDeviceDisconnected(request.deviceId))
    return fail(t('desktopCat.offline'));
  const route = deps.routedDevice(request.sessionId);
  if (route && route !== request.deviceId) return fail(t('desktopCat.unavailable'));
  let session: DeliverSession | null;
  try {
    session = await deps.readSession(request);
  } catch {
    return fail(t('desktopCat.missing'));
  }
  if (
    !session ||
    session.id !== request.sessionId ||
    session.status === 'archived' ||
    session.status === 'deleted'
  )
    return fail(t('desktopCat.missing'));
  if (!session.workingDir) return fail(t('desktopCat.notReady'));
  const files: AttachedFile[] | undefined = request.file
    ? [{ ...request.file, category: 'file' }]
    : undefined;
  let accepted = false;
  try {
    if (!deps.isOwnerCurrent(request.owner)) return fail(t('deviceLinkSendScope.invalid'));
    if (
      deps.routedDevice(request.sessionId) !== (request.deviceId ?? undefined) ||
      (request.deviceId && deps.isDeviceDisconnected(request.deviceId))
    )
      return fail(t('desktopCat.offline'));
    accepted = await deps.send(
      session.id,
      text,
      session.model ?? '',
      session.effort ?? '',
      session.permissionMode ?? 'default',
      session.workingDir,
      files,
    );
  } catch (error) {
    const message = extractIpcError(error)?.message;
    return fail(
      message && message.length <= 80
        ? message
        : t('issueTracker.comments.composer.errorSendFailed'),
    );
  }
  return accepted ? { ok: true } : fail(t('desktopCat.notReady'));
}
