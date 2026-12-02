import type { ReactNode } from 'react';
import { ChevronDown, Gauge } from 'lucide-react';
import { useTranslation } from 'react-i18next';

interface UsageChipLabelProps {
  collapsed: boolean;
  label: ReactNode;
  summary: ReactNode;
}

/** Non-interactive label; callers own the separate details and collapse controls. */
export function UsageChipLabel({ collapsed, label, summary }: UsageChipLabelProps) {
  const { t } = useTranslation();
  return (
    <span className="inline-flex min-w-0 items-center gap-1" data-testid="task-usage-label">
      <Gauge className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      {collapsed ? <span className="truncate">{summary ?? label}</span> : <span className="inline-flex min-w-0 flex-1 items-center flex-wrap gap-y-1">{label}</span>}
      {collapsed ? <ChevronDown className="h-3 w-3 shrink-0" aria-hidden="true" /> : null}
      {collapsed ? <span className="sr-only">{t('quotaCard.expandDetails')}</span> : null}
    </span>
  );
}
