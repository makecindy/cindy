import { ArrowLeft } from 'lucide-react';
import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { ProviderAccountHeader } from '@/components/settings/ProviderAccountHeader';

export function ProviderSharePaneHeader({ icon, name, deviceName, backLabel, onBack, actions }: {
  icon: ReactNode;
  name: string;
  deviceName?: string;
  backLabel?: string;
  onBack: () => void;
  actions?: ReactNode;
}) {
  const { t } = useTranslation();
  const label = t('providerShare.entry.label');
  return (
    <div className="shrink-0 border-b border-[var(--settings-theme-card-border)]">
      <ProviderAccountHeader
        leading={(
          <button
            type="button"
            data-settings-search-action="Return from sharing to the provider details"
            data-testid="provider-share-back"
            onClick={onBack}
            aria-label={t('settings.imBot.nav.backTo', { page: backLabel ?? name })}
            className="-ml-2 flex size-8 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]"
          >
            <ArrowLeft size={17} aria-hidden />
          </button>
        )}
        icon={icon}
        title={name}
        titleAs="h2"
        subtitle={deviceName ? `${label} · ${deviceName}` : label}
        actions={actions}
        wrapActions
      />
    </div>
  );
}

export function ProviderShareUnavailablePane({ received, ...header }: {
  received: boolean;
  icon: ReactNode;
  name: string;
  deviceName?: string;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div data-testid="provider-share-unavailable" className="flex min-h-0 flex-1 flex-col">
      <ProviderSharePaneHeader {...header} />
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-8 py-6">
        <p role="status" className="max-w-[380px] text-center text-13 leading-[1.5] text-[var(--text-secondary)]">
          {t(received ? 'providerShare.manage.unavailableReceived' : 'providerShare.manage.unavailable')}
        </p>
      </div>
    </div>
  );
}
