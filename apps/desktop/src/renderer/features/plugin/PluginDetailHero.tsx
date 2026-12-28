import { useId, type MouseEventHandler, type ReactNode, type Ref } from 'react';
import { Star } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Tip } from '@/components/ui/tooltip';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import type { PluginMarketItem } from '../../../shared/pluginMarket';
import { GhostPluginIcon } from './GhostPluginIcon';
import { PluginPublisherBadge } from './PluginPublisherBadge';
import type { PluginPresentationOrigin } from './lib/pluginMarketPresentation';
import { usePluginRatingStatistics } from './lib/usePluginReviews';
import './plugin-detail-layout.css';

type VersionLabel = 'current' | 'installed' | 'listed';
const versionLabelKeys = {
  current: 'infoVersion',
  installed: 'heroInstalledVersion',
  listed: 'heroListedVersion',
} as const;
const copy = 'settings.ghosts.detail';

export interface PluginDetailHeroProps {
  id: string;
  name: string;
  author?: string | null;
  status?: ReactNode;
  version?: string | null;
  versionLabel?: VersionLabel;
  marketItem?: PluginMarketItem | null;
  onReviews?: MouseEventHandler<HTMLButtonElement>;
  origin?: PluginPresentationOrigin;
  publisherKind?: PluginMarketItem['publisherKind'];
  organizationAdopted?: boolean;
  byokManaged?: boolean;
  installationPending?: boolean;
  iconContainerRef?: Ref<HTMLSpanElement>;
  iconDataUrl?: string;
  placeholderIconDataUrl?: string;
  iconAbsent?: boolean;
  officialCatalog?: boolean;
  onIconLoad?: () => void;
  onIconLoadError?: () => void;
  actions?: ReactNode;
  enableControl?: ReactNode;
  renderAfterIdentity?: (facts: ReactNode) => ReactNode;
  fallbackFacts?: { permissionCount?: number; toolCount?: number; source?: string };
  usage?: { downloadCount?: string; usageCount?: string };
}

export function PluginDetailHero({
  id,
  name,
  author,
  status,
  version,
  versionLabel = 'current',
  marketItem,
  onReviews,
  origin,
  publisherKind,
  organizationAdopted,
  byokManaged,
  installationPending,
  iconContainerRef,
  iconDataUrl,
  placeholderIconDataUrl,
  iconAbsent,
  officialCatalog,
  onIconLoad,
  onIconLoadError,
  actions,
  enableControl,
  renderAfterIdentity,
  fallbackFacts,
  usage,
}: PluginDetailHeroProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n?.resolvedLanguage ?? i18n?.language;
  const sharedMarketItem = marketItem?.sourceType === 'server' && marketItem.scope !== 'personal' ? marketItem : undefined;
  const rating = usePluginRatingStatistics(sharedMarketItem ?? null);
  const downloadCount = sharedMarketItem?.downloadStatistics?.requestCount ?? (sharedMarketItem ? undefined : usage?.downloadCount);
  const weeklyUsage = sharedMarketItem?.usageStatistics?.usageCountLast7Days;
  const usageCount = weeklyUsage ?? sharedMarketItem?.usageStatistics?.usageCount ?? (sharedMarketItem ? undefined : usage?.usageCount);
  const releaseDate = sharedMarketItem?.publishedAt ? new Date(sharedMarketItem.publishedAt) : null;
  const visibleAuthor = origin === 'public' && publisherKind !== 'official' ? null : author;
  const identityLabel = versionLabel === 'listed'
    ? status ?? t('settings.ghosts.contribution.listedVersion')
    : [visibleAuthor, status].filter(Boolean).join(' · ');
  const compactCount = new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 });
  const facts: { title: string; value: string; fullValue?: string; explanation?: string; action?: ReactNode }[] = [];
  if (downloadCount !== undefined) {
    const count = BigInt(downloadCount);
    facts.push({
      title: t(`${copy}.heroDownloads`),
      value: compactCount.format(count),
      fullValue: t('settings.ghosts.usage.downloadsValue', { value: count.toLocaleString(locale) }),
      explanation: t('settings.ghosts.usage.downloadExplanation'),
    });
  }
  if (usageCount !== undefined) {
    const count = BigInt(usageCount);
    const title = t(`${copy}.${weeklyUsage === undefined ? 'heroUsage' : 'heroWeeklyUsage'}`);
    facts.push({
      title,
      value: compactCount.format(count),
      fullValue: weeklyUsage === undefined
        ? t('settings.ghosts.usage.usesValue', { value: count.toLocaleString(locale) })
        : `${title} ${count.toLocaleString(locale)}`,
      explanation: weeklyUsage === undefined
        ? t('settings.ghosts.usage.usesExplanation') : t(`${copy}.heroWeeklyUsageExplanation`),
    });
  }
  if (version) {
    facts.push({ title: t(`${copy}.${versionLabelKeys[versionLabel]}`), value: version.startsWith('v') ? version : `v${version}` });
  }
  if (releaseDate && Number.isFinite(releaseDate.getTime())) {
    facts.push({
      title: t(`${copy}.heroLatestUpdate`),
      value: new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }).format(releaseDate),
    });
  }
  if (fallbackFacts && facts.length < 3) {
    const { permissionCount, toolCount, source } = fallbackFacts;
    const supplements = [
      ...(permissionCount === undefined ? [] : [{
        title: t(`${copy}.permissionsTitle`), value: t('settings.ghosts.perm.itemCount', { count: permissionCount }),
      }]),
      ...(toolCount ? [{ title: t(`${copy}.toolsTitle`), value: t(`${copy}.toolCount`, { count: toolCount }) }] : []),
      ...(source ? [{ title: t('mcpApps.sourceLabel'), value: source }] : []),
    ];
    facts.push(...supplements.slice(0, 3 - facts.length));
  }
  if (rating?.average != null && rating.count > 0 && onReviews) {
    const score = { value: rating.average.toFixed(1), count: rating.count };
    const value = `${score.value} (${score.count.toLocaleString(locale)})`;
    facts.splice(downloadCount === undefined ? 0 : 1, 0, {
      title: t('settings.ghosts.reviews.rating'),
      value,
      action: (
        <button type="button" onClick={onReviews} aria-label={t('settings.ghosts.reviews.score', score)}
          style={WINDOW_NO_DRAG_STYLE}
          className="inline-flex flex-wrap items-center justify-center gap-x-1 rounded-full px-1 align-top text-[var(--text-secondary)] after:absolute after:inset-0 hover:bg-[var(--surface-hover-soft)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]">
          <Star size={13} aria-hidden="true" />{value}
        </button>
      ),
    });
  }
  const factRows = facts.length >= 2 ? (
    <dl className="plugin-detail-hero-facts" aria-busy={installationPending || undefined}>
      {facts.map(({ title, value, fullValue, explanation, action }) => {
        const cell = (
          <div key={title} className={`plugin-detail-hero-fact${action ? ' relative' : ''}`} tabIndex={explanation ? 0 : undefined}
            aria-label={fullValue} aria-description={explanation} role={explanation ? 'group' : undefined}>
            <dt className="text-12 leading-[1.5] text-[var(--text-tertiary)]">{title}</dt>
            <dd className="text-15 font-medium leading-[1.467] tabular-nums text-[var(--text-primary)]">
              {action ?? value}
            </dd>
          </div>
        );
        return explanation ? <Tip key={title} text={explanation}>{cell}</Tip> : cell;
      })}
    </dl>
  ) : null;
  const pendingVersion = marketItem?.installState === 'update-available' && versionLabel !== 'listed'
    ? marketItem.pendingUpdateVersion : undefined;
  const detailFacts = (
    <>
      {factRows}
      {pendingVersion ? (
        <p className="mt-2 text-12 leading-[1.5] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
          {t(`${copy}.pendingUpdate`, { value: pendingVersion.startsWith('v') ? pendingVersion : `v${pendingVersion}` })}
        </p>
      ) : null}
    </>
  );
  return (
    <div className="plugin-detail-hero-container">
      <div data-v5-detail-header className="plugin-detail-identity">
        <div className="plugin-detail-identity-icon">
          <GhostPluginIcon iconId={id} iconName={name} size="detail"
            iconContainerRef={iconContainerRef} iconDataUrl={iconDataUrl}
            placeholderIconDataUrl={placeholderIconDataUrl}
            iconAbsent={iconAbsent}
            officialCatalog={officialCatalog}
            onIconLoad={onIconLoad}
            onIconLoadError={onIconLoadError} />
        </div>
        <div className="plugin-detail-identity-body">
          <div className="min-w-0">
            <h1 title={name}
              className="plugin-detail-identity-name line-clamp-2 min-w-0 font-medium text-[var(--text-primary)] [overflow-wrap:anywhere]">{name}</h1>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 empty:hidden">
              {identityLabel ? (
                <span className="min-w-0 text-15 leading-[1.467] text-[var(--text-secondary)] [overflow-wrap:anywhere]">{identityLabel}</span>
              ) : null}
              <PluginPublisherBadge origin={origin} kind={publisherKind} organizationAdopted={organizationAdopted} byokManaged={byokManaged} />
            </div>
          </div>
          <div className="plugin-detail-identity-controls" style={WINDOW_NO_DRAG_STYLE}>
            {actions ? <div className="plugin-detail-identity-actions">{actions}</div> : null}
            {enableControl ? <div className="plugin-detail-identity-enable">{enableControl}</div> : null}
          </div>
        </div>
      </div>
      {renderAfterIdentity ? renderAfterIdentity(detailFacts) : detailFacts}
    </div>
  );
}

export function PluginDetailEnableControl({ name, enabled, disabled, onToggle }: {
  name: string;
  enabled: boolean;
  disabled?: boolean;
  onToggle: (enabled: boolean) => void;
}) {
  const { t } = useTranslation();
  const id = useId();
  return <label htmlFor={id} className={cn(
    'flex items-center gap-2 rounded-full py-1 pl-2 transition-colors duration-[var(--motion-fast)]',
    'hover:bg-[var(--surface-hover-soft)]',
    disabled ? 'cursor-not-allowed' : 'cursor-pointer',
  )}>
    <span className={cn('plugin-detail-enable-label min-w-0 text-13 text-[var(--text-secondary)] [overflow-wrap:anywhere]', disabled && 'opacity-60')}>
      {t(enabled ? 'settings.ghosts.detail.enabledLabel' : 'settings.ghosts.detail.disabledLabel')}
    </span>
    <Switch id={id} checked={enabled} disabled={disabled} onCheckedChange={onToggle}
      aria-label={t('settings.ghosts.enableAria', { name })} />
  </label>;
}
