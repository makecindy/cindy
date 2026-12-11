import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { hasProviderLogo, ProviderLogoMark } from '@/components/icons/ProviderLogoMark';
import { providerMonogram } from '@/lib/providerModels';
import { cn } from '@/lib/utils';
import { Badge } from '@/components/ui/badge';

export function cardIcon(sel: { providerId?: string; name: string }): ReactNode {
  if (sel.providerId && hasProviderLogo(sel.providerId)) {
    return <ProviderLogoMark providerId={sel.providerId} size={15} />;
  }
  return <span className="text-12 font-medium leading-none">{providerMonogram(sel.name)}</span>;
}

export function ProviderRow({
  icon,
  name,
  meta,
  beta,
  busy,
  className,
  ...buttonProps
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'name'> & {
  icon: ReactNode;
  name: string;
  meta: string;
  beta?: boolean;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <button
      {...buttonProps}
      data-settings-search-action="Select a provider to open its connection setup"
      type="button"
      title={name}
      disabled={busy || buttonProps.disabled}
      aria-busy={busy}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--settings-menu-bg-hover)]',
        className,
      )}
    >
      <span
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
        style={{
          backgroundColor: 'var(--settings-integration-avatar-bg)',
          border: '1px solid var(--settings-integration-avatar-border)',
          color: 'var(--settings-integration-avatar-icon)',
        }}
      >
        {busy ? <span className="h-4 w-4 animate-spin rounded-full border-2 border-current border-t-transparent" /> : icon}
      </span>
      <span
        className="min-w-0 flex-1 truncate text-13 font-medium"
        style={{ color: 'var(--settings-section-title)' }}
      >
        {name}
      </span>
      {beta && (
        <Badge tone="outline" size="xs" className="bg-[var(--settings-badge-bg)]">
          {t('settings.providers.local.beta')}
        </Badge>
      )}
      <span className="min-w-0 truncate text-11" style={{ color: 'var(--text-tertiary)' }}>
        {meta}
      </span>
    </button>
  );
}
