import { ClipboardList, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

interface PlanModeIndicatorProps {
  onExit: () => void;
  disabled?: boolean;
}

export function PlanModeIndicator({ onExit, disabled }: PlanModeIndicatorProps): React.ReactElement {
  const { t } = useTranslation();
  return (
    <div
      className="mx-auto flex max-w-full select-none items-center gap-2 rounded-lg px-2.5 py-1.5 text-12"
      style={{
        backgroundColor: 'var(--surface-chip)',
        border: '1px solid var(--border-default)',
      }}
    >
      <ClipboardList
        size={13}
        strokeWidth={2}
        aria-hidden
        className="shrink-0"
        style={{ color: 'var(--text-secondary)' }}
      />
      <span className="shrink-0 font-medium" style={{ color: 'var(--text-secondary)' }}>
        {t('planMode.indicator.title')}
      </span>
      <span className="min-w-0 flex-1 truncate" style={{ color: 'var(--text-tertiary)' }}>
        {t('planMode.indicator.hint')}
      </span>
      {!disabled && (
        <button
          type="button"
          aria-label={t('planMode.exit')}
          title={t('planMode.exit')}
          className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-[var(--surface-elevated)]"
          style={{ color: 'var(--text-tertiary)' }}
          onClick={onExit}
        >
          <X size={12} strokeWidth={2} />
        </button>
      )}
    </div>
  );
}
