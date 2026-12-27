import type { MouseEvent } from 'react';
import type { TFunction } from 'i18next';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { toast } from '@/lib/toast';
import { getLinkOpenPreference, getLinkOpenPreferenceForUrl } from '@/hooks/useLinkOpenPreference';
import { readMailPreview, openMailPreview } from '@/features/right-sidebar/lib/mailPreview';
import {
  openUrlInSidebarBrowser,
  pathToFileUrl,
} from '@/features/right-sidebar/lib/openInSidebarBrowser';
import { isSeparateLinkActivation } from './linkInteraction';
import { resolveTaskWebUrl, type TaskWebLinkContext } from './taskWebLink';

export async function openInSidebar(sessionId: string, url: string, t: TFunction): Promise<void> {
  try {
    await openUrlInSidebarBrowser(sessionId, url);
  } catch {
    toast.error(t('chat.markdownRenderer.openInSidebarFailed'));
  }
}

export async function openUrlByPreference(
  sessionId: string,
  url: string,
  t: TFunction,
): Promise<void> {
  if (url.startsWith('https://')) {
    let supported = false;
    try {
      supported = (await readMailPreview(sessionId, url, false)).supported;
    } catch {
    }
    if (supported) {
      await openMailPreview(sessionId, url);
      return;
    }
  }
  if (getLinkOpenPreferenceForUrl(url) === 'sidebar') {
    await openInSidebar(sessionId, url, t);
    return;
  }
  const res = await window.electronAPI.openExternal(url);
  if (!res.success) toast.error(t('chat.markdownRenderer.openLinkFailed'));
}

export async function activateMessageUrl(
  event: Pick<
    MouseEvent<HTMLElement>,
    'preventDefault' | 'stopPropagation' | 'shiftKey' | 'metaKey' | 'ctrlKey' | 'button'
  >,
  sessionId: string | undefined,
  url: string,
  t: TFunction,
  task?: TaskWebLinkContext,
): Promise<void> {
  event.preventDefault();
  event.stopPropagation();
  const separate = isSeparateLinkActivation(event);
  try {
    const target = task ? await resolveTaskWebUrl(url, task, t) : url;
    if (target === null) return;
    if (sessionId && !separate) {
      await openUrlByPreference(sessionId, target, t);
    } else {
      const result = await window.electronAPI.openExternal(target);
      if (!result.success) toast.error(t('chat.markdownRenderer.openLinkFailed'));
    }
  } catch {
    toast.error(t('chat.markdownRenderer.openLinkFailed'));
  }
}

export function isHtmlFilePath(filePath: string): boolean {
  return /\.(html?|xhtml)$/i.test(filePath);
}

const pendingHtmlPreviews = new Map<string, Promise<void>>();

export async function openHtmlFileByPreference(
  sessionId: string,
  absPath: string,
  t: TFunction,
  context: { origin: SessionFileOrigin; workingDir: string } = {
    origin: { kind: 'local' },
    workingDir: '',
  },
  target?: 'sidebar' | 'external',
): Promise<void> {
  if (context.origin.kind === 'local') {
    if ((target ?? getLinkOpenPreference('local')) === 'sidebar' && sessionId) {
      await openInSidebar(sessionId, pathToFileUrl(absPath), t);
    } else {
      try {
        await window.electronAPI.openFileInBrowser(absPath);
      } catch (error) {
        toast.error(
          t(
            mapIpcErrorToI18nKey(error, {
              namespace: 'chat.markdownRenderer',
              fallback: 'chat.markdownRenderer.openInBrowserFailed',
            }),
          ),
        );
      }
    }
    return;
  }
  const resolvedTarget = target ?? getLinkOpenPreference('local');
  const key = JSON.stringify([
    sessionId,
    context.origin,
    context.workingDir,
    absPath,
    resolvedTarget,
  ]);
  const pending = pendingHtmlPreviews.get(key);
  if (pending) return pending;
  const opening = prepareRemoteHtml().finally(() => {
    if (pendingHtmlPreviews.get(key) === opening) pendingHtmlPreviews.delete(key);
  });
  pendingHtmlPreviews.set(key, opening);
  return opening;

  async function prepareRemoteHtml(): Promise<void> {
    const requestId = crypto.randomUUID();
    let cancelled = false;
    let finished = false;
    let loading: string | null = null;
    const cancel = () => {
      if (cancelled || finished) return;
      cancelled = true;
      pendingHtmlPreviews.delete(key);
      void window.electronAPI.fileBrowser.cancelHtmlPreview(requestId).catch(() => {});
      if (loading) toast.dismiss(loading);
    };
    window.addEventListener('beforeunload', cancel);
    const delayed = setTimeout(() => {
      if (cancelled) return;
      loading = toast.loading(t('chat.remoteFile.previewFetching'), {
        action: { label: t('commonUi.confirmDialog.cancel'), onClick: cancel },
        onClose: cancel,
      });
    }, 600);
    try {
      const result = await window.electronAPI.fileBrowser.previewHtml({
        origin: context.origin,
        workdir: context.workingDir,
        absPath,
        requestId,
      });
      if (cancelled) return;
      finished = true;
      if (resolvedTarget === 'sidebar' && sessionId) {
        await openInSidebar(sessionId, result.url, t);
      } else {
        const opened = await window.electronAPI.openExternal(result.url);
        if (!opened.success) toast.error(t('chat.markdownRenderer.openInBrowserFailed'));
      }
    } catch (error) {
      const code = extractIpcError(error)?.code;
      if (cancelled || code === 'HTML_PREVIEW_CANCELLED') return;
      const key =
        code === 'DEVICE_LINK_BUSY'
          ? 'previewConnectionBusy'
          : code === 'DEVICE_LINK_TIMEOUT'
            ? 'previewTimeout'
            : code === 'DEVICE_LINK_NOT_CONNECTED' ||
                code === 'DEVICE_LINK_DEVICE_OFFLINE' ||
                code === 'DEVICE_LINK_DEVICE_UNRESPONSIVE'
              ? 'previewDisconnected'
              : code === 'HTML_PREVIEW_TOO_LARGE'
                ? 'previewTooLarge'
                : code === 'HTML_PREVIEW_UNSUPPORTED'
                  ? 'previewUnsupported'
                  : code === 'PERMISSION_DENIED'
                    ? 'forbidden'
                    : code === 'NOT_FOUND'
                      ? 'previewNotFound'
                      : 'previewFailed';
      toast.error(t(`chat.remoteFile.${key}`));
    } finally {
      finished = true;
      window.removeEventListener('beforeunload', cancel);
      clearTimeout(delayed);
      if (loading) toast.dismiss(loading);
    }
  }
}
