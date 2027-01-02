import { randomUUID } from 'node:crypto';
import type { InteractionRequest, Session } from '@cindy/maker-core';
import type { t as translate } from '../i18n.desktop.js';
import type { requestHostInteraction as requestInteraction } from '../maker-ipc/interactionRouter.js';
import { MediaDownloadError, type MediaDownloadContext } from './mediaDownloadCore.js';

export interface MediaDownloadApprovalPorts {
  t: typeof translate;
  requestHostInteraction: typeof requestInteraction;
}

export function createMediaDownloadContextWith(
  { t, requestHostInteraction }: MediaDownloadApprovalPorts,
  session: Session,
  isCurrent: () => boolean,
): MediaDownloadContext {
  const generation = session.getTurnGeneration();
  const controller = new AbortController();
  const isActive = () => isCurrent() && session.getTurnGeneration() === generation &&
    session.getStatus() === 'active' && session.isTurnRunning();
  const assertActive = () => {
    if (!isActive() || controller.signal.aborted) {
      throw new MediaDownloadError('MEDIA_DOWNLOAD_DEFERRED', '本次下载已停止，原生成结果已保留');
    }
  };
  const unsubscribe = session.onStatusChange(() => {
    if (!isActive()) controller.abort();
  });
  return {
    approvals: new Set<string>(),
    signal: controller.signal,
    dispose: unsubscribe,
    assertActive,
    confirm: async ({ source, reasons }) => {
      assertActive();
      const approvalSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(8 * 60_000)]);
      const details = reasons.map((reason) => t(`newChat.mediaDownload.${reason}`)).join('\n');
      const request: InteractionRequest = {
        kind: 'permission',
        requestId: randomUUID(),
        toolName: 'cindy.media.download',
        title: t('newChat.mediaDownload.title'),
        description: `${t('newChat.mediaDownload.description')}\n${details}\n${t('newChat.mediaDownload.scope')}`,
        input: { source },
        metadata: { hostOwnedConfirmation: 'media_download' },
      };
      const decision = await session.runHostInteraction(request, () =>
        requestHostInteraction(session, request, approvalSignal));
      assertActive();
      return decision.kind === 'permission' && decision.behavior === 'allow';
    },
  };
}
