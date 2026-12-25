import { Button } from '@/components/ui/button';
import { useTranslation } from 'react-i18next';
import { ChevronDown, Clock3, Download, Eye, Pencil, Trash2, type LucideIcon } from 'lucide-react';

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { cn } from '@/lib/utils';
import { i18n } from '@/i18n';
import type { MarketSkill } from '../hooks/useMarketList';
import type { MarketCardPrimaryAction } from '../lib/marketDetailViewModel';
import { marketVisibilityLabelKey } from '../lib/marketVisibility';
import { skillPublisherLabel } from '../lib/publisherLabel';
import {
  effectivePublishedStatus,
  isEffectiveActivePublishedReview,
  publishedStatusClass,
  publishedStatusLabelKey,
} from '../lib/publishedStatus';
import { SkillIcon } from './SkillIcon';
import { SkillTagList } from './SkillTagList';
import { MarketInstallStatus, type MarketInstallStatusProps } from './MarketInstallStatus';

function visibilityLabel(skill: MarketSkill, allowPrivateLabel: boolean): string {
  return i18n.t(marketVisibilityLabelKey({
    visibility: skill.visibility,
    publishedVisibility: skill.publishedVisibility,
    allowPrivateLabel,
  }));
}

export type MarketCardManageAction = 'edit' | 'manageVisibility' | 'clone' | 'delete';

interface MarketCardProps extends MarketInstallStatusProps {
  primaryAction?: MarketCardPrimaryAction;
  allowPrivateVisibilityLabel?: boolean;
  onClone: (skill: MarketSkill) => void;
  onManageAction?: (skill: MarketSkill, action: MarketCardManageAction) => void;
  onClick?: (skill: MarketSkill) => void;
  selected?: boolean;
}

function CloneButton({ onClick }: { onClick: (e: React.MouseEvent) => void }) {
  const { t } = useTranslation();
  return (
    <Button variant="cta" size="lg" compact type="button" onClick={onClick}>
      <Download size={14} className="shrink-0" />
      <span className="leading-none">{t('skillhub.marketCard.clone')}</span>
    </Button>
  );
}

export function ManageMenu({
  skill,
  onAction,
}: {
  skill: MarketSkill;
  onAction: (skill: MarketSkill, action: MarketCardManageAction) => void;
}) {
  const { t } = useTranslation();
  const inReview = isEffectiveActivePublishedReview(skill);
  const items: Array<{
    action: MarketCardManageAction;
    labelKey: string;
    icon: LucideIcon;
    danger?: boolean;
    disabled?: boolean;
  }> = [
    { action: 'edit', labelKey: 'skillhub.marketActions.edit', icon: Pencil },
    { action: 'manageVisibility', labelKey: 'skillhub.marketActions.manageVisibility', icon: Eye, disabled: inReview },
    { action: 'clone', labelKey: 'skillhub.marketActions.clone', icon: Download },
    { action: 'delete', labelKey: 'skillhub.marketActions.delete', icon: Trash2, danger: true },
  ];
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="primary"
          size="lg"
          type="button"
          onClick={(e) => e.stopPropagation()}
          className="shrink-0"
        >
          <span className="leading-none">{t('skillhub.marketCard.manage')}</span>
          <ChevronDown size={14} className="shrink-0" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        sideOffset={8}
        onClick={(e) => e.stopPropagation()}
        className="w-56"
      >
        {items.map(({ action, labelKey, icon: Icon, danger, disabled }) => {
          const item = (
            <DropdownMenuItem
              key={action}
              disabled={disabled}
              onSelect={() => onAction(skill, action)}
              variant={danger ? 'danger' : 'default'}
            >
              <Icon size={15} className="mr-3 shrink-0" />
              {t(labelKey)}
            </DropdownMenuItem>
          );
          return action === 'delete'
            ? <div key={action}><DropdownMenuSeparator />{item}</div>
            : item;
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function MarketCard({
  skill,
  primaryAction = 'clone',
  allowPrivateVisibilityLabel = false,
  onClone,
  onManageAction,
  onClick,
  selected,
  onUpdate,
  updating,
}: MarketCardProps) {
  const { t, i18n: i18next } = useTranslation();
  const versionStr = `v${skill.latestVersion}`;
  const status = effectivePublishedStatus(skill);
  const language = i18next.resolvedLanguage ?? i18next.language;
  const downloads = new Intl.NumberFormat(language).format(skill.downloads);

  return (
    <div
      onClick={onClick ? () => onClick(skill) : undefined}
      className={cn(
        'select-text flex w-full flex-col rounded-xl border p-3',
        'bg-[var(--cmd-palette-bg)]',
        selected
          ? 'border-[var(--settings-theme-preview-border-active)]'
          : 'border-[var(--cmd-palette-border)]',
        onClick ? 'cursor-pointer' : '',
      )}
      style={{ gap: 'var(--space-2_5)', minHeight: '220px', borderWidth: '1.5px' }}
    >
      <div className="flex w-full min-w-0 items-center" style={{ gap: 'var(--space-2_5)' }}>
        <SkillIcon url={skill.icon} />
        <h3
          className="min-w-0 flex-1 truncate font-medium text-[var(--msg-assistant-text)]"
          style={{ fontSize: 'var(--text-16)' }}
        >
          {onClick ? (
            <button
              type="button"
              onClick={(event) => { event.stopPropagation(); onClick(skill); }}
              className="block w-full truncate text-left [font:inherit] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]"
            >
              {skill.displayName || skill.name}
            </button>
          ) : skill.displayName || skill.name}
        </h3>
        <SkillTagList tags={skill.tags} maxVisible={1} className="shrink-0" />
      </div>

      <div className="flex w-full items-center" style={{ gap: 'var(--space-2)' }}>
        <span className="text-[var(--cmd-palette-item-meta)]" style={{ fontSize: 'var(--text-12)' }}>
          {skillPublisherLabel(skill)} · {versionStr}
        </span>
        {status ? (
          <span
            className={cn('inline-flex shrink-0 items-center justify-center rounded-full border font-medium', publishedStatusClass(status))}
            style={{ height: '20px', padding: '0 var(--space-2)', fontSize: 'var(--text-11)' }}
          >
            {t(publishedStatusLabelKey(status))}
          </span>
        ) : null}
        <span
          className="ml-auto inline-flex shrink-0 items-center justify-center rounded-full bg-[var(--chat-input-chip-bg)] text-[var(--settings-section-desc)]"
          style={{ height: '20px', padding: '0 var(--space-2)', fontSize: 'var(--text-11)' }}
        >
          {visibilityLabel(skill, allowPrivateVisibilityLabel)}
        </span>
      </div>

      <p
        className="line-clamp-3 text-[var(--settings-section-desc)]"
        style={{ fontSize: 'var(--text-13)', lineHeight: 1.55 }}
      >
        {skill.description}
      </p>

      <div style={{ flex: '1 1 auto' }} />

      <div
        className="flex w-full flex-wrap items-center justify-between"
        style={{ gap: 'var(--space-2)', minHeight: '36px' }}
      >
        <div
          className="flex min-w-0 items-center text-[var(--cmd-palette-item-meta)]"
          style={{ gap: 'var(--space-3)', fontSize: 'var(--text-11)' }}
        >
          <span
            className="flex min-w-0 items-center"
            style={{ gap: 'var(--space-1)' }}
            title={t('skillhub.marketCard.timeLabel')}
            aria-label={t('skillhub.marketCard.timeLabel')}
          >
            <Clock3 size={12} className="shrink-0" />
            <span className="truncate">{skill.relativeTime}</span>
          </span>
          <span
            className="flex shrink-0 items-center"
            style={{ gap: 'var(--space-1)' }}
            title={t('skillhub.marketCard.downloadsLabel')}
            aria-label={t('skillhub.marketCard.downloadsLabel')}
          >
            <Download size={12} className="shrink-0" />
            <span>{downloads}</span>
          </span>
        </div>
        <div className="flex max-w-full flex-wrap items-center gap-2">
          <MarketInstallStatus skill={skill} onUpdate={onUpdate} updating={updating} />
          {primaryAction === 'manage' && onManageAction ? (
            <ManageMenu skill={skill} onAction={onManageAction} />
          ) : primaryAction === 'clone' && !skill.updateAvailable && !updating ? (
            <CloneButton
              onClick={(e) => {
                e.stopPropagation();
                onClone(skill);
              }}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
