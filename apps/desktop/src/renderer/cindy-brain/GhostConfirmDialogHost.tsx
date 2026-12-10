import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';

export function GhostConfirmDialogHost() {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();

  useEffect(() => {
    const pending = new Map<string, AbortController>();
    let dismiss: (() => void) | undefined;
    let disconnect: (() => void) | undefined;
    const off = window.electronAPI.ghosts?.onConfirmRequest?.((payload) => {
      if (!payload || typeof payload.requestId !== 'string' || typeof payload.body !== 'string') {
        return;
      }
      const { requestId, ghostName, iconDataUrl, title, body, confirmText, cancelText, danger, contentSelectable } = payload;
      if (pending.has(requestId)) return;
      const abort = new AbortController(); pending.set(requestId, abort);
      dismiss ??= window.electronAPI.ghosts?.onConfirmDismissed?.(({ requestId }) => pending.get(requestId)?.abort());
      if (window.electronAPI.hostConnection?.client === 'browser') {
        disconnect ??= window.electronAPI.hostConnection.onStateChanged(state => {
          if (state.status !== 'connected') for (const pendingAbort of pending.values()) pendingAbort.abort();
        });
      }
      void (async () => {
        let confirmed = false;
        try {
          const resolvedTitle =
            typeof title === 'string' && title.trim().length > 0
              ? title
              : t('settings.ghosts.confirm.dialogTitle', { name: ghostName });
          confirmed = await confirm({
            title: resolvedTitle,
            description: body,
            ...(body.includes('\n') ? { textClassName: 'whitespace-pre-line' } : {}),
            content: (
              <span className="inline-flex items-center gap-1.5">
                {iconDataUrl && (
                  <img
                    src={iconDataUrl}
                    alt=""
                    draggable={false}
                    className="h-4 w-4 rounded-[4px] object-cover"
                  />
                )}
                <span className="max-w-[220px] truncate text-13 font-medium leading-snug text-[var(--text-tertiary)]">
                  {ghostName}
                </span>
              </span>
            ),
            ...(confirmText ? { confirmText } : {}),
            ...(cancelText ? { cancelText } : {}),
            ...(danger ? { confirmVariant: 'destructive' as const } : {}),
            ...(contentSelectable ? { contentSelectable: true } : {}),
          }, abort.signal);
          confirmed = confirmed && !abort.signal.aborted;
        } finally {
          pending.delete(requestId);
          if (!pending.size) { dismiss?.(); dismiss = undefined; disconnect?.(); disconnect = undefined; }
          try {
            await window.electronAPI.ghosts?.resolveConfirm?.(requestId, confirmed);
          } catch {
          }
        }
      })();
    });
    return () => { off?.(); dismiss?.(); dismiss = undefined; disconnect?.(); disconnect = undefined; for (const abort of pending.values()) abort.abort(); };
  }, [confirm, t]);

  return null;
}
