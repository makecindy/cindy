import { useEffect } from 'react';
import { useConfirmDialog } from './ui/confirm-dialog-provider';

export function RemoteControlConsentHost() {
  const { confirm } = useConfirmDialog();
  useEffect(() => {
    const api = window.electronAPI.deviceLink;
    if (
      !api?.onRemoteControlConsentRequest ||
      !api.onRemoteControlConsentDismissed ||
      !api.answerRemoteControlConsent
    ) {
      return;
    }
    const pending = new Map<string, AbortController>();
    const offDismiss = api.onRemoteControlConsentDismissed((requestId) => {
      pending.get(requestId)?.abort();
    });
    const offRequest = api.onRemoteControlConsentRequest((request) => {
      if (
        !request ||
        typeof request.requestId !== 'string' ||
        typeof request.title !== 'string' ||
        typeof request.detail !== 'string' ||
        typeof request.confirmText !== 'string' ||
        typeof request.cancelText !== 'string'
      ) {
        return;
      }
      if (pending.has(request.requestId)) return;
      const controller = new AbortController();
      pending.set(request.requestId, controller);
      void (async () => {
        try {
          const approved = await confirm(
            {
              title: request.title,
              textClassName: '[overflow-wrap:anywhere]',
              content: (
                <p className="whitespace-pre-wrap text-13 leading-normal text-[var(--confirm-desc)] [overflow-wrap:anywhere]">
                  {request.detail}
                </p>
              ),
              describeContent: true,
              confirmText: request.confirmText,
              cancelText: request.cancelText,
            },
            controller.signal,
          );
          if (!controller.signal.aborted) {
            await api.answerRemoteControlConsent?.(request.requestId, approved);
          }
        } catch {
          return;
        } finally {
          pending.delete(request.requestId);
        }
      })();
    });
    return () => {
      offRequest();
      offDismiss();
      for (const [id, controller] of pending) {
        controller.abort();
        void api.answerRemoteControlConsent?.(id, false).catch(() => {});
      }
      pending.clear();
    };
  }, [confirm]);
  return null;
}
