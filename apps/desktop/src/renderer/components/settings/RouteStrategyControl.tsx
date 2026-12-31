import { createContext, useContext } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Select } from '@/components/ui/select';
import { routeStrategySelectGroups } from '@/features/model-groups/routeStrategyOptions';

import { SAME_SOURCE_ROUTE_STRATEGIES, type RouteStrategy } from '../../../shared/routeStrategy';

export const OpenSmartRoutingContext = createContext<((providerId?: string) => void) | null>(null);

export function RouteStrategyControl({ strategy, strategies = SAME_SOURCE_ROUTE_STRATEGIES, onChange, disabled, className, providerId, routedBy }: {
  strategy: RouteStrategy;
  strategies?: readonly RouteStrategy[];
  onChange(strategy: RouteStrategy): void;
  disabled?: boolean;
  className?: string;
  providerId?: string;
  routedBy?: string | null;
}) {
  const { t } = useTranslation();
  const open = useContext(OpenSmartRoutingContext);
  const label = t('modelGroups.settings.pick');
  const viewInRouting = open && providerId && (
    <button type="button" data-settings-search-action="Opens Smart routing at this provider to see how it is routed; changes no setting" onClick={() => open(providerId)}
      className="inline-flex min-h-8 shrink-0 items-center gap-0.5 rounded-lg px-2 text-13 text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--border-focus)]">
      {t('modelGroups.auto.viewInRouting')}
      <ChevronRight size={14} aria-hidden />
    </button>
  );
  if (routedBy) {
    return (
      <div data-testid="route-strategy-control" data-routed="" className={className ?? 'mt-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2'}>
        <span className="min-w-[min(200px,100%)] flex-1 text-13 leading-[1.5] text-[var(--text-secondary)] [text-wrap:pretty]">
          {t('modelGroups.auto.routedAccounts', { route: routedBy })}
        </span>
        {viewInRouting}
      </div>
    );
  }
  return (
    <div data-testid="route-strategy-control" className={className ?? 'mt-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2'}>
      <span className="flex min-w-[min(200px,100%)] flex-1 flex-col gap-0.5">
        <span className="text-13 leading-[1.5] text-[var(--text-primary)]">{label}</span>
        <span className="text-12 leading-[1.5] text-[var(--text-secondary)] [text-wrap:pretty]">{t(`modelGroups.strategy.${strategy}.hint`)}</span>
      </span>
      <span className="flex max-w-full shrink-0 flex-wrap items-center justify-end gap-x-1 gap-y-2">
        {viewInRouting}
        <Select
          data-settings-search-action="Sets how one provider picks between its own accounts or computers for a new task"
          label={label}
          value={strategy}
          disabled={disabled}
          width="sm"
          groups={routeStrategySelectGroups(strategies, t, strategy)}
          onValueChange={(value) => { if (value !== strategy) onChange(value as RouteStrategy); }}
        />
      </span>
    </div>
  );
}
