import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { formatBytes } from '@/components/chat/formatBytes';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';

function DownloadConfirmContent({ download, t, locale }: {
  download: import('../../shared/ghost').GhostDownloadConfirmDetails;
  t: TFunction;
  locale: string;
}) {
  const prefix = 'settings.ghosts.downloadConsent.';
  const filename = download.filename ?? t(prefix + 'unknown');
  const chars = Array.from(filename);
  // Keep the end (including customary compound extensions) visible while CSS
  // shortens the leading portion to the space actually available.
  const hasTail = chars.length > 16;
  const head = hasTail ? chars.slice(0, -12).join('') : filename;
  const tail = hasTail ? chars.slice(-12).join('') : '';
  const filePattern = t(prefix + 'filename');
  const [before, after] = filePattern.split('{{filename}}');
  const bytes = download.bytes;
  const size = bytes === null ? t(prefix + 'unknown') : formatBytes(bytes);
  const exactSize = bytes === null ? undefined : new Intl.NumberFormat(locale, {
    style: 'unit', unit: 'byte', unitDisplay: 'short',
  }).format(bytes);
  return (
    <div className="mb-3 min-w-0 text-base text-[var(--confirm-desc)]">
      <div className="[overflow-wrap:anywhere]">{t(prefix + 'host', { host: download.hostname })}</div>
      <div className="flex min-w-0 items-baseline whitespace-nowrap" title={filename}>
        <span className="shrink-0 whitespace-pre">{before}</span>
        <bdi className="inline-flex min-w-0" aria-label={filename} dir="ltr">
          <span className="min-w-0 truncate" aria-hidden>{head}</span>
          {tail && <span className="shrink-0" aria-hidden>{tail}</span>}
        </bdi>
        {after && <span className="shrink-0 whitespace-pre">{after}</span>}
      </div>
      <div title={exactSize}>{t(prefix + 'size', { size })}</div>
      {download.note && (
        <div className="mt-3 whitespace-pre-line [overflow-wrap:anywhere]">
          {t(prefix + 'pluginNote', { note: download.note })}
        </div>
      )}
    </div>
  );
}

export function GhostConfirmDialogHost() {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const { confirm } = useConfirmDialog();

  useEffect(() => {
    const pending = new Map<string, AbortController>();
    let dismiss: (() => void) | undefined;
    let disconnect: (() => void) | undefined;
    const off = window.electronAPI.ghosts?.onConfirmRequest?.((payload) => {
      if (!payload || typeof payload.requestId !== 'string' || typeof payload.body !== 'string') {
        return;
      }
      const { requestId, ghostName, iconDataUrl, title, body, download, confirmText, cancelText, danger } = payload;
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
            ...(download ? { describeContent: true } : { description: body }),
            ...(body.includes('\n') ? { textClassName: 'whitespace-pre-line' } : {}),
            content: (
              <>
                {download && <DownloadConfirmContent download={download} t={t} locale={locale} />}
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
              </>
            ),
            ...(confirmText ? { confirmText } : {}),
            ...(cancelText ? { cancelText } : {}),
            ...(danger ? { confirmVariant: 'destructive' as const } : {}),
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
  }, [confirm, locale, t]);

  return null;
}
