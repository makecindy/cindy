import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';

export function ProviderShareEntryButton({
  groupSize,
  pendingCount,
  onOpen,
}: {
  groupSize: number | null;
  pendingCount: number;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const label =
    groupSize === null
      ? t('providerShare.entry.label')
      : t('settings.providers.remote.groupBadge', { count: groupSize });
  const pending = pendingCount > 0 ? t('providerShare.entry.pending', { count: pendingCount }) : null;
  return (
    <Tip text={pending}>
      <Button
        variant="secondary"
        size="sm"
        compact
        data-testid="provider-share-entry"
        aria-label={pending ? `${label} · ${pending}` : undefined}
        onClick={onOpen}
        className="max-w-[240px] pr-2"
      >
        <span className="min-w-0 truncate">{label}</span>
        <ChevronRight size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
        {pending && (
          <span
            aria-hidden="true"
            data-testid="provider-share-entry-dot"
            className="absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full border-[1.5px] border-[var(--settings-theme-card-bg)] bg-[var(--text-primary)]"
          />
        )}
      </Button>
    </Tip>
  );
}
