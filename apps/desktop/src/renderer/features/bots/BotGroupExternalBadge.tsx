import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';

export function BotGroupExternalBadge({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <span
      data-testid="bot-group-external-badge"
      className={cn(
        'inline-flex shrink-0 select-none items-center rounded px-1.5 py-px text-11 font-medium leading-[1.35]',
        'bg-[color-mix(in_srgb,var(--status-info)_14%,transparent)] text-[var(--status-info)]',
        className,
      )}
    >
      {t('bots.groupChat.externalBadge')}
    </span>
  );
}
