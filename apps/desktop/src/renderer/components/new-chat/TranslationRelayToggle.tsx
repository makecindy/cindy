import { Languages } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useTranslationRelaySettings } from '@/hooks/useTranslationRelaySettings';
import { cn } from '@/lib/utils';

export function TranslationRelayToggle({ disabled = false }: { disabled?: boolean }) {
  const { t } = useTranslation();
  const { settings, pending, update } = useTranslationRelaySettings();

  if (!settings) return null;

  const enabled = settings.enabled;
  return (
    <button
      type="button"
      disabled={disabled || pending}
      onClick={() => {
        void update({ enabled: !enabled });
      }}
      title={t(
        enabled
          ? 'chat.translationRelay.toggleActiveTooltip'
          : 'chat.translationRelay.toggleInactiveTooltip',
      )}
      aria-label={t('chat.translationRelay.toggleLabel')}
      aria-pressed={enabled}
      className={cn(
        'flex h-7 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full px-2 text-12 transition-colors',
        'hover:bg-[var(--model-trigger-hover)] disabled:cursor-not-allowed disabled:opacity-50',
        enabled
          ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
          : 'bg-transparent text-[var(--text-secondary)]',
      )}
    >
      <Languages size={13} className="shrink-0" />
      <span className="leading-none">{t('chat.translationRelay.toggleShort')}</span>
    </button>
  );
}
