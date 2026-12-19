import type { ByokUpstreamAccess } from '@cindy/model-providers';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { cn } from '@/lib/utils';

type ApplicationLink = Pick<ByokUpstreamAccess, 'applyUrl'>;

export function getGroupedUpstreamAccess<T>(rows: readonly T[], accessOf: (row: T) => ApplicationLink | undefined) {
  const first = rows[0] === undefined ? undefined : accessOf(rows[0]);
  if (!first) return undefined;
  return rows.every(row => {
    const access = accessOf(row);
    return access && access.applyUrl === first.applyUrl;
  }) ? first : undefined;
}

export function useUpstreamApplicationDialog() {
  const { t } = useTranslation();
  const dialog = useOptionalConfirmDialog();
  return (model: string, { applyUrl }: ApplicationLink) => {
    if (!dialog) return;
    void dialog.confirm({
      title: t('newChat.modelSelector.upstreamApplication.title'),
      description: applyUrl
        ? t('newChat.modelSelector.upstreamApplication.description', { model })
        : t('newChat.modelSelector.upstreamApplication.descriptionNoLink', { model }),
      confirmText: t(applyUrl
        ? 'newChat.modelSelector.upstreamApplication.action'
        : 'newChat.modelSelector.upstreamApplication.dismiss'),
      ...(applyUrl ? { cancelText: t('newChat.modelSelector.upstreamApplication.dismiss') } : { showCancel: false }),
    }).then(accepted => {
      if (accepted && applyUrl) void window.electronAPI.openExternal(applyUrl);
    });
  };
}

export function UpstreamApplicationGuide({ access, provider, className, disabled }: {
  access: ApplicationLink;
  provider?: string;
  className?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const { applyUrl } = access;
  const message = provider === undefined
    ? t(applyUrl ? 'newChat.modelSelector.upstreamApplication.row' : 'newChat.modelSelector.upstreamApplication.rowNoLink')
    : applyUrl
      ? t('newChat.modelSelector.upstreamApplication.group', { provider })
      : t('newChat.modelSelector.upstreamApplication.groupNoLink', { provider });
  return (
    <div
      data-upstream-application-guide={provider === undefined ? 'row' : 'group'}
      className={cn('flex w-full min-w-0 items-center justify-between gap-2 text-11 leading-[1.4] text-[var(--text-secondary)]',
        provider !== undefined && 'rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated-soft)] px-2 py-1.5', className)}
    >
      <span className={cn('min-w-0 [overflow-wrap:anywhere]', provider !== undefined && 'text-balance')}>{message}</span>
      {applyUrl && (
        <Button type="button" size="sm" variant="cta" disabled={disabled} className="h-6 px-2.5 text-11" onClick={event => {
          event.stopPropagation();
          void window.electronAPI.openExternal(applyUrl);
        }}>
          {t('newChat.modelSelector.upstreamApplication.action')}
        </Button>
      )}
    </div>
  );
}
