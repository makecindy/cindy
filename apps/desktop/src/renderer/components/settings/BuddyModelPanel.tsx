import { useMemo } from 'react';
import { AlertTriangle } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { SETTINGS_PAGE_DIVIDER, SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { BotModelChainEditor } from '@/features/bots/BotModelChainEditor';
import { followsDefaultModel } from '@/features/bots/botModelChainPatch';
import type { BotCapabilities } from '@/features/bots/botStore';
import { useBotTranslation } from '@/features/bots/botPronounContext';
import type { MakerVendor } from '@/lib/ccAgent.types';
import { cn } from '@/lib/utils';
import type { BotModelRoute } from '../../../shared/botModelChain';
import type { ModelGroupsConfig } from '../../../shared/modelGroups';
import type { BuddyScheduleModelOverrideWarning } from './buddyScheduleModelWarnings';

export interface BuddyModelPanelBuddy {
  id: string;
  name: string;
  avatar: Parameters<typeof BotAvatar>[0]['bot'];
  capabilities: Pick<BotCapabilities, 'modelChainOverride' | 'modelChain'>;
  scheduleWarnings?: readonly BuddyScheduleModelOverrideWarning[];
}

const GROUP_LABEL = 'px-1 text-12 font-medium leading-[1.33] text-[var(--text-tertiary)]';
const EMPTY_CLEARING_IDS: ReadonlySet<string> = new Set();

function BuddyScheduleOverrideWarning({
  items,
  showBuddyName,
  testId,
  disabled,
  clearingIds,
  activeClearingId,
  onOpen,
  onClear,
  onClearAll,
}: {
  items: readonly BuddyScheduleModelOverrideWarning[];
  showBuddyName: boolean;
  testId: string;
  disabled: boolean;
  clearingIds: ReadonlySet<string>;
  activeClearingId: string | null;
  onOpen?(scheduleId: string): void;
  onClear?(item: BuddyScheduleModelOverrideWarning): void;
  onClearAll?(items: readonly BuddyScheduleModelOverrideWarning[]): void;
}) {
  const { t } = useBotTranslation();
  if (items.length === 0) return null;
  const clearableItems = items.filter((item) => item.clearable);
  const anyClearing = clearableItems.some((item) => clearingIds.has(item.scheduleId));

  return (
    <div
      role="status"
      data-testid={testId}
      className="flex flex-col gap-2 border-t border-[var(--settings-theme-card-border)] bg-[var(--warning-bg-soft)] px-4 py-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          <AlertTriangle size={14} aria-hidden className="mt-0.5 shrink-0 text-[var(--warning-fg)]" />
          <p className="min-w-0 text-12 leading-[1.45] text-[var(--text-primary)] [text-wrap:pretty]">
            {t('modelGroups.buddies.acpScheduleOverrideWarning', { count: items.length })}
          </p>
        </div>
        {clearableItems.length > 1 && onClearAll ? (
          <Button
            data-settings-search-action="Clears incompatible model overrides for all affected bound automations on this plugin engine buddy"
            size="xs"
            variant="secondary"
            compact
            disabled={disabled || anyClearing}
            onClick={() => onClearAll(clearableItems)}
          >
            {t('modelGroups.buddies.acpScheduleOverrideClearAll')}
          </Button>
        ) : null}
      </div>
      <ul className="flex flex-col gap-1.5 pl-5">
        {items.map((item) => {
          const clearing = clearingIds.has(item.scheduleId);
          return (
            <li key={item.scheduleId} className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 flex-1 text-12 leading-[1.4] text-[var(--text-secondary)] [overflow-wrap:anywhere]">
                <span className="font-medium text-[var(--text-primary)]">{item.scheduleName}</span>
                {showBuddyName ? (
                  <span className="text-[var(--text-tertiary)]">{` · ${item.buddyName}`}</span>
                ) : null}
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                {item.clearable && onClear ? (
                  <Button
                    data-settings-search-action="Clears the incompatible model override on one bound automation so it uses the buddy's current model"
                    size="xs"
                    variant="secondary"
                    compact
                    disabled={disabled || clearing}
                    loading={activeClearingId === item.scheduleId}
                    onClick={() => onClear(item)}
                  >
                    {t('modelGroups.buddies.acpScheduleOverrideClear')}
                  </Button>
                ) : null}
                {onOpen ? (
                  <Button
                    data-settings-search-action="Opens the affected bound automation in Automations"
                    size="xs"
                    variant="secondary"
                    tone="quiet"
                    compact
                    disabled={disabled}
                    onClick={() => onOpen(item.scheduleId)}
                  >
                    {t('modelGroups.buddies.acpScheduleOverrideOpen')}
                  </Button>
                ) : null}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export function BuddyModelPanel({
  defaultChain,
  onDefaultChange,
  onDefaultRestore,
  defaultNote,
  buddies,
  onSetBuddy,
  deviceId,
  hostModelGroups,
  hiddenVendors,
  disabled = false,
  onNavigateToProviders,
  defaultScheduleWarnings,
  clearingScheduleIds = EMPTY_CLEARING_IDS,
  activeClearingScheduleId = null,
  onOpenSchedule,
  onClearScheduleOverride,
  onClearAllScheduleOverrides,
}: {
  defaultChain: BotModelRoute[];
  onDefaultChange?(chain: BotModelRoute[]): void;
  onDefaultRestore?(): void;
  defaultNote?: string;
  buddies: readonly BuddyModelPanelBuddy[];
  onSetBuddy(id: string, chain: BotModelRoute[] | null): void;
  deviceId?: string;
  hostModelGroups?: ModelGroupsConfig;
  hiddenVendors?: MakerVendor[];
  disabled?: boolean;
  onNavigateToProviders?(): void;
  defaultScheduleWarnings?: readonly BuddyScheduleModelOverrideWarning[];
  clearingScheduleIds?: ReadonlySet<string>;
  activeClearingScheduleId?: string | null;
  onOpenSchedule?(scheduleId: string): void;
  onClearScheduleOverride?(item: BuddyScheduleModelOverrideWarning): void;
  onClearAllScheduleOverrides?(items: readonly BuddyScheduleModelOverrideWarning[]): void;
}) {
  const { t } = useBotTranslation();
  const own = buddies.filter((buddy) => !followsDefaultModel(buddy.capabilities));
  const following = buddies.filter((buddy) => followsDefaultModel(buddy.capabilities));
  const addOptions = useMemo(
    () => following.map((buddy) => ({ value: buddy.id, label: buddy.name })),
    [following],
  );
  const editorProps = {
    ...(deviceId ? { deviceId } : {}),
    ...(hostModelGroups ? { hostModelGroups } : {}),
    ...(hiddenVendors ? { hiddenVendors } : {}),
    ...(onNavigateToProviders ? { onNavigateToProviders } : {}),
  };
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <SettingsCard>
        <BotModelChainEditor
          data-settings-search-action="Sets the model buddies use unless one has its own; indexed by the buddy models section entry"
          layout="settings"
          settingsRows={{
            primaryLabel: t('modelGroups.buddies.defaultLabel'),
            primaryHint: defaultNote ?? t('modelGroups.buddies.defaultHint'),
            hideCustomizedBadge: true,
          }}
          value={defaultChain}
          disabled={disabled || !onDefaultChange}
          onChange={(chain) => { if (onDefaultChange && chain.length) onDefaultChange(chain); }}
          {...(onDefaultChange && onDefaultRestore ? { onRestoreDefault: onDefaultRestore } : {})}
          {...editorProps}
        />
        {defaultScheduleWarnings && defaultScheduleWarnings.length > 0 ? (
          <BuddyScheduleOverrideWarning
            items={defaultScheduleWarnings}
            showBuddyName
            testId="buddy-default-acp-schedule-warning"
            disabled={disabled}
            clearingIds={clearingScheduleIds}
            activeClearingId={activeClearingScheduleId}
            onOpen={onOpenSchedule}
            onClear={onClearScheduleOverride}
            onClearAll={onClearAllScheduleOverrides}
          />
        ) : null}
      </SettingsCard>
      {buddies.length > 0 && (
        <div className="flex min-w-0 flex-col gap-2">
          <div className={GROUP_LABEL}>
            {own.length > 0 && following.length > 0
              ? t('modelGroups.buddies.ownTitleWithRest', { count: following.length })
              : t('modelGroups.buddies.ownTitle')}
          </div>
          <SettingsCard>
            {own.map((buddy) => (
              <div key={buddy.id} className={cn('min-w-0', SETTINGS_PAGE_DIVIDER)}>
                <BotModelChainEditor
                  data-settings-search-action="Sets one buddy's own model or returns it to the default; indexed by the buddy models section entry"
                  layout="settings"
                  settingsRows={{ primaryLabel: buddy.name, primaryLead: <BotAvatar bot={buddy.avatar} size="sm" /> }}
                  value={buddy.capabilities.modelChain}
                  disabled={disabled}
                  onChange={(chain) => { if (chain.length) onSetBuddy(buddy.id, chain); }}
                  onRestoreDefault={() => onSetBuddy(buddy.id, null)}
                  {...editorProps}
                />
                {buddy.scheduleWarnings && buddy.scheduleWarnings.length > 0 ? (
                  <BuddyScheduleOverrideWarning
                    items={buddy.scheduleWarnings}
                    showBuddyName={false}
                    testId={`buddy-acp-schedule-warning-${buddy.id}`}
                    disabled={disabled}
                    clearingIds={clearingScheduleIds}
                    activeClearingId={activeClearingScheduleId}
                    onOpen={onOpenSchedule}
                    onClear={onClearScheduleOverride}
                    onClearAll={onClearAllScheduleOverrides}
                  />
                ) : null}
              </div>
            ))}
            {following.length > 0 ? (
              <SettingsRow
                title={t('modelGroups.buddies.addOwn')}
                hint={own.length === 0 ? t('modelGroups.buddies.allFollow') : undefined}
                trailing={
                  <Select
                    data-settings-search-action="Gives a buddy that follows the default its own model"
                    label={t('modelGroups.buddies.addOwn')}
                    value=""
                    options={addOptions}
                    disabled={disabled}
                    width="sm"
                    onValueChange={(id) => { if (defaultChain.length) onSetBuddy(id, defaultChain); }}
                  />
                }
              />
            ) : null}
          </SettingsCard>
        </div>
      )}
    </div>
  );
}
