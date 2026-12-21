import type { CatalogModel } from '@cindy/model-providers';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { cn } from '@/lib/utils';

export interface UpstreamApplication {
  providerId: string;
  applyUrl?: string;
  upstreamGuide?: CatalogModel['upstreamGuide'];
}

type UpstreamApplicationModel = Pick<CatalogModel, 'availability' | 'upstreamGuide'> & {
  upstreamAccess?: { applyUrl?: string };
};

export function upstreamApplicationForModel(providerId: string, model?: UpstreamApplicationModel): UpstreamApplication | undefined {
  if (model?.availability !== 'requires_payment' || !model.upstreamAccess) return undefined;
  return { providerId, applyUrl: model.upstreamAccess.applyUrl, upstreamGuide: model.upstreamGuide };
}

export function getGroupedUpstreamAccess<T>(rows: readonly T[], accessOf: (row: T) => UpstreamApplication | undefined) {
  const first = rows[0] === undefined ? undefined : accessOf(rows[0]);
  if (!first) return undefined;
  return rows.every(row => {
    const access = accessOf(row);
    return access?.providerId === first.providerId && access.applyUrl === first.applyUrl
      && access.upstreamGuide?.hint === first.upstreamGuide?.hint
      && access.upstreamGuide?.description === first.upstreamGuide?.description;
  }) ? first : undefined;
}

function getApplyUrl(value?: string) {
  if (!value || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === 'https:' ? url : undefined;
}

export function useUpstreamApplicationDialog() {
  const { t } = useTranslation();
  const dialog = useOptionalConfirmDialog();
  return (model: string, provider: string, access: UpstreamApplication) => {
    if (!dialog) return;
    const applyUrl = getApplyUrl(access.applyUrl);
    const customDescription = access.upstreamGuide?.description || access.upstreamGuide?.hint;
    const description = customDescription || (applyUrl
      ? t('newChat.modelSelector.upstreamApplication.description', { model })
      : t('newChat.modelSelector.upstreamApplication.descriptionNoLink', { model }));
    void dialog.confirm({
      title: t(customDescription ? 'newChat.modelSelector.upstreamApplication.customTitle' : 'newChat.modelSelector.upstreamApplication.title'),
      description,
      ...(customDescription ? {
        textClassName: 'whitespace-pre-line break-words [overflow-wrap:anywhere]',
        content: <div className="space-y-1 break-words text-12 text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          <p>{t('newChat.modelSelector.upstreamApplication.provider', { provider })}</p>
          {applyUrl && <p>{t('newChat.modelSelector.upstreamApplication.destination', { domain: applyUrl.hostname })}</p>}
        </div>,
      } : {}),
      confirmText: t(applyUrl
        ? 'newChat.modelSelector.upstreamApplication.action'
        : 'newChat.modelSelector.upstreamApplication.dismiss'),
      ...(applyUrl ? { cancelText: t('newChat.modelSelector.upstreamApplication.dismiss') } : { showCancel: false, autoFocusConfirm: true }),
    }).then(accepted => {
      if (accepted && applyUrl && access.applyUrl) void window.electronAPI.openExternal(access.applyUrl);
    });
  };
}

export function UpstreamApplicationGuide({ access, provider, className, disabled }: {
  access: UpstreamApplication;
  provider?: string;
  className?: string;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const showDetails = useUpstreamApplicationDialog();
  const applyUrl = getApplyUrl(access.applyUrl);
  const { hint, description } = access.upstreamGuide ?? {};
  const actionLabel = t('newChat.modelSelector.upstreamApplication.action');
  const fallback = provider === undefined
    ? t(applyUrl ? 'newChat.modelSelector.upstreamApplication.row' : 'newChat.modelSelector.upstreamApplication.rowNoLink')
    : applyUrl
      ? t('newChat.modelSelector.upstreamApplication.group', { provider })
      : t('newChat.modelSelector.upstreamApplication.groupNoLink', { provider });
  const message = hint || (description ? t('newChat.modelSelector.upstreamApplication.customHint') : fallback);
  const messageClass = cn('min-w-0 [overflow-wrap:anywhere]', provider !== undefined && 'text-balance',
    (hint || description) && 'line-clamp-2 break-words');
  return (
    <div
      data-upstream-application-guide={provider === undefined ? 'row' : 'group'}
      className={cn('flex w-full min-w-0 items-center justify-between gap-2 text-11 leading-[1.4] text-[var(--text-secondary)]',
        provider !== undefined && 'rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated-soft)] px-2 py-1.5', className)}
    >
      {provider !== undefined && description && !hint ? (
        <button type="button" className={cn(messageClass, 'rounded text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]')}
          disabled={disabled} onClick={() => showDetails(provider, provider, access)}>{message}</button>
      ) : <span className={messageClass}>{message}</span>}
      {applyUrl && access.applyUrl && (
        <Button type="button" size="sm" variant="cta" disabled={disabled} className="h-6 px-2.5 text-11"
          title={hint || description ? `${actionLabel} (${applyUrl.hostname})` : undefined} onClick={event => {
          event.stopPropagation();
          if (access.applyUrl) void window.electronAPI.openExternal(access.applyUrl);
        }}>
          {actionLabel}
        </Button>
      )}
    </div>
  );
}
