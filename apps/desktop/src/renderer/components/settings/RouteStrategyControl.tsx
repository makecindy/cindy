/**
 * 供应商页里「这几个账号／这几台电脑按什么选法分配」的那一行(2026-11-28 用户裁决：同一个供应商内部怎么分在供应商页里设置，
 * 取代 11-26 的「选法只在智能路由里改，这里只写现状并给入口」)。账号区、OpenAI 账号组、电脑组用同一个控件、同一组选项
 * (只提供「自动」「按顺序」，已选的旧选法照实显示)。旁边保留一个去智能路由的入口：在那里看这个供应商在整张图里怎么走。
 */
import { createContext, useContext } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Select } from '@/components/ui/select';
import { sameSourceStrategySelectGroups } from '@/features/model-groups/routeStrategyOptions';

import type { RouteStrategy } from '../../../shared/routeStrategy';

/** 打开设置里的「智能路由」。不在供应商页里(测试、别的窗口)时为 null，控件照常显示，只是没有入口。 */
export const OpenSmartRoutingContext = createContext<((providerId?: string) => void) | null>(null);

/**
 * `providerId`：点「在智能路由里查看」后落到智能路由里这个供应商那一行(在合并路由里时先打开那条路由)；
 * 不给(组在另一台电脑上，这台的智能路由里没有它)就不显示入口。
 */
export function RouteStrategyControl({ strategy, onChange, disabled, className, providerId, routedBy }: {
  strategy: RouteStrategy;
  onChange(strategy: RouteStrategy): void;
  disabled?: boolean;
  className?: string;
  providerId?: string;
  /**
   * 这几个账号按账号进了这条合并路由(每个账号是路由里的一个来源，见 model-groups.md §3.5 单层扁平原则)：经路由开的任务
   * 用哪个、谁先谁后由路由定，这里的选法管不到它们。这时不放选择框(调了没用，2026-11-29 用户裁决)，只说明并给入口。
   */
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
        {/* 账号之间、电脑之间与智能路由同一套选法规则(2026-11-26)：写出这个选法本身怎么挑。 */}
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
          groups={sameSourceStrategySelectGroups(strategy, t)}
          onValueChange={(value) => { if (value !== strategy) onChange(value as RouteStrategy); }}
        />
      </span>
    </div>
  );
}
