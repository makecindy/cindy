import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ProviderView } from '@cindy/model-providers';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { localizedModelName } from '@/lib/modelDisplayNames';
import { providerDisplayName } from '@/lib/providerDisplayName';
import { cn } from '@/lib/utils';
import { ModelIconMark } from './ModelIconMark';
import { groupQuotaAmount, groupQuotaMeter, isGroupQuotaProvider } from './byokGroupQuotaPresentation';
import type { ByokGroupQuotaSnapshot, ByokQuotaGroup } from '../../../shared/modelAccess';

const toneClass = {
  ok: 'bg-[var(--status-success)]',
  warn: 'bg-[var(--warning-fg)]',
  hot: 'bg-[var(--text-danger)]',
};

type QuotaProps = {
  otherPeriods?: readonly ByokQuotaGroup[] | undefined;
  group: ByokQuotaGroup;
  currency: ByokGroupQuotaSnapshot['currency'];
  consoleUsageUrl: string | null;
  providers: readonly ProviderView[];
  rowSource: { providerId: string; modelId: string };
  measurementOnly?: boolean;
};

export function ByokGroupQuota({ group, otherPeriods = [], currency, consoleUsageUrl, providers, rowSource, measurementOnly }: QuotaProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const [open, setOpen] = useState(false);
  const pinned = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clear = () => clearTimeout(timer.current);
  const close = () => {
    clear();
    pinned.current = false;
    setOpen(false);
  };
  const leave = () => {
    clear();
    if (!pinned.current) timer.current = setTimeout(() => setOpen(false), 220);
  };
  useEffect(() => () => clearTimeout(timer.current), []);

  const meter = groupQuotaMeter(group);
  const remaining = groupQuotaAmount(meter.remaining, currency, locale);
  const amount = remaining.minimum ? t('newChat.modelSelector.groupQuota.lessThan', { amount: remaining.amount }) : remaining.amount;
  const label = meter.exhausted
    ? t(group.daily ? 'newChat.modelSelector.groupQuota.dailyExhausted' : group.weekly ? 'newChat.modelSelector.groupQuota.weeklyExhausted' : 'newChat.modelSelector.groupQuota.exhausted')
    : t(group.daily ? 'newChat.modelSelector.groupQuota.dailyShort' : group.weekly ? 'newChat.modelSelector.groupQuota.weeklyShort' : 'newChat.modelSelector.groupQuota.short', { amount });
  const className = 'ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full px-1.5 py-0.5 text-11 font-medium text-[var(--text-secondary)] tabular-nums whitespace-nowrap';
  const face = <><span aria-hidden className={cn('size-1.5 shrink-0 rounded-full', toneClass[meter.tone])} />{label}</>;
  if (measurementOnly) return <span className={className} aria-hidden>{face}</span>;

  const periods = [group, ...otherPeriods];
  const modelLists: ByokQuotaGroup[][] = [];
  for (const period of periods) {
    const list = modelLists.find(([first]) => first && first.accessGroupId === period.accessGroupId
      && first.modelIds.length === period.modelIds.length && first.modelIds.every((id, index) => id === period.modelIds[index]));
    if (list) list.push(period);
    else modelLists.push([period]);
  }
  return (
    <Popover modal={false} open={open} onOpenChange={value => { if (!value) close(); }}>
      <PopoverTrigger asChild>
        <button type="button" data-byok-group-quota={meter.exhausted ? 'exhausted' : meter.tone}
          className={cn(className, 'hover:bg-[var(--surface-chip)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] data-[state=open]:bg-[var(--surface-chip)]')}
          onPointerEnter={event => {
            if (event.pointerType !== 'mouse') return;
            clear();
            timer.current = setTimeout(() => setOpen(true), 250);
          }}
          onPointerLeave={leave}
          onPointerDown={event => event.stopPropagation()}
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
          }}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            clear();
            pinned.current = !pinned.current;
            setOpen(pinned.current);
          }}>
          {face}
        </button>
      </PopoverTrigger>
      <PopoverContent side="bottom" align="end" sideOffset={4} collisionPadding={12} hideWhenDetached
        aria-label={t('newChat.modelSelector.groupQuota.details')}
        data-byok-group-quota-details
        className="max-h-[var(--radix-popover-content-available-height)] w-72 max-w-[calc(100vw-24px)] overflow-y-auto p-3 text-12 tabular-nums"
        onPointerEnter={clear} onPointerLeave={leave}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') event.stopPropagation();
        }}
        onOpenAutoFocus={event => event.preventDefault()}
        onCloseAutoFocus={event => event.preventDefault()}>
        {periods.map((period, index) => (
          <QuotaDetails compact={periods.length > 2} key={quotaPeriod(period)} group={period} currency={currency}
            consoleUsageUrl={index === 0 ? consoleUsageUrl : null} hideName={periods[index - 1]?.accessGroupId === period.accessGroupId} />
        ))}
        {modelLists.map(list => (
          <QuotaModels key={quotaPeriod(list[0]!)} group={list[0]!} periods={list} providers={providers}
            rowSource={rowSource} showName={modelLists.length > 1} />
        ))}
      </PopoverContent>
    </Popover>
  );
}

function quotaPeriod(group: ByokQuotaGroup) {
  return group.daily ? 'day' : group.weekly ? 'week' : 'month';
}

function QuotaDetails({ group, currency, consoleUsageUrl, hideName, compact }: Pick<QuotaProps, 'group' | 'currency' | 'consoleUsageUrl'> & { hideName: boolean; compact: boolean }) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language;
  const meter = groupQuotaMeter(group);
  const remaining = groupQuotaAmount(meter.remaining, currency, locale);
  const amount = remaining.minimum ? t('newChat.modelSelector.groupQuota.lessThan', { amount: remaining.amount }) : remaining.amount;
  const percent = new Intl.NumberFormat(locale, { style: 'percent' }).format(meter.percent / 100);
  const usedLabel = t(group.daily ? 'newChat.modelSelector.groupQuota.dailyUsed' : group.weekly ? 'newChat.modelSelector.groupQuota.weeklyUsed' : 'newChat.modelSelector.groupQuota.usedTotal');
  const reset = group.resetAt ? new Date(group.resetAt) : null;
  return (
    <section className={cn('not-first:border-t not-first:border-[var(--border-default)]', compact ? 'not-first:mt-1 not-first:pt-1' : 'not-first:mt-2 not-first:pt-2')}>
      <div className="flex min-w-0 items-baseline justify-between gap-2">
        {!hideName && <h3 title={group.name} className="min-w-0 truncate text-13 font-semibold">{group.name}</h3>}
        {meter.exhausted && consoleUsageUrl && <button type="button" className="shrink-0 text-11 text-[var(--text-secondary)] underline underline-offset-2"
          onClick={() => { void window.electronAPI.openExternal(consoleUsageUrl); }}>
          {t('settings.providers.xd.asset.viewUsage')}
        </button>}
        {compact && <span className="ml-auto shrink-0 text-11 text-[var(--text-secondary)]">{usedLabel}</span>}
      </div>
      <div className={cn('flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1', !compact && 'mt-1')}>
        <div className="flex items-baseline gap-1.5">
          <strong className={cn('font-semibold leading-none', compact ? 'text-16' : 'text-20')}>{percent}</strong>
          <span className="text-11 text-[var(--text-secondary)]">{t('newChat.modelSelector.groupQuota.remainingAmount', { amount })}</span>
        </div>
        <div className="ml-auto text-right text-11 text-[var(--text-secondary)]">
          {!compact && usedLabel}
          <p className="text-[var(--text-primary)]">{groupQuotaAmount(group.spend, currency, locale).amount} / {groupQuotaAmount(group.limit, currency, locale).amount}</p>
        </div>
      </div>
      <div role="progressbar" aria-label={t('newChat.modelSelector.groupQuota.details')} aria-valuenow={meter.percent} aria-valuemin={0} aria-valuemax={100}
        className="my-1 h-1 overflow-hidden rounded-full bg-[var(--surface-chip)]">
        <div className={cn('h-full rounded-full', toneClass[meter.tone])} style={{ width: (meter.share * 100).toString() + '%' }} />
      </div>
      {reset && Number.isFinite(reset.getTime()) && <p className="mt-1 text-[var(--text-secondary)]">
        {t('newChat.modelSelector.groupQuota.reset', { at: new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(reset) })}
      </p>}
    </section>
  );
}

function QuotaModels({ group, providers, rowSource, showName, periods }: Pick<QuotaProps, 'group' | 'providers' | 'rowSource'> & { showName: boolean; periods: readonly ByokQuotaGroup[] }) {
  const { t } = useTranslation();
  const quotaProviders = providers.filter(isGroupQuotaProvider);
  return (
    <section className="mt-3 border-t border-[var(--border-default)] pt-2">
      <p className="truncate text-[var(--text-secondary)]" title={group.name}>
        {showName && <span className="mr-1.5 font-medium text-[var(--text-primary)]">{group.name}</span>}
        {t('newChat.modelSelector.groupQuota.models')}
      </p>
      <ul className="mt-1 max-h-24 space-y-1 overflow-y-auto">
        {group.modelIds.map((id, index) => {
          const matches = quotaProviders.flatMap(provider => {
            const model = Object.values(provider.models).flat().find(item => item.id === id)
              ?? provider.byokPluginModels?.find(item => item.id === id);
            return model ? [{ provider, model }] : [];
          });
          const rowMatch = id === rowSource.modelId
            ? matches.find(({ provider }) => provider.id === rowSource.providerId)
            : undefined;
          const { provider, model } = rowMatch ?? (matches.length === 1 ? matches[0] : undefined) ?? {};
          const name = localizedModelName(model?.name ?? group.models[index] ?? id, t);
          const label = provider ? providerDisplayName(provider, t) + ' · ' + name : name;
          return <li key={id} className="flex min-w-0 items-center gap-1.5" title={label}>
            {provider && <ModelIconMark providerId={provider.id} name={provider.name} icon={model?.icon} routing={provider.routing}
              logoKind={provider.logoKind} customIcon={provider.customIcon} withMargin={false} dense />}
            <span className="min-w-0 truncate">{label}</span>
          </li>;
        })}
      </ul>
      <p className="mt-1 text-[var(--text-secondary)]">{
        periods.map(period => t(period.daily ? 'newChat.modelSelector.groupQuota.dailyShared'
          : period.weekly ? 'newChat.modelSelector.groupQuota.weeklyShared' : 'newChat.modelSelector.groupQuota.shared')).join(' ')
      }</p>
    </section>
  );
}
