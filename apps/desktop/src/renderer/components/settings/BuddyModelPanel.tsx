import { useId, useMemo } from 'react';

import { Select } from '@/components/ui/select';
import { SettingsCard, SettingsRow } from '@/components/ui/settings-rows';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { BotModelChainEditor } from '@/features/bots/BotModelChainEditor';
import { followsDefaultModel } from '@/features/bots/botModelChainPatch';
import type { BotCapabilities } from '@/features/bots/botStore';
import { useBotTranslation } from '@/features/bots/botPronounContext';
import type { MakerVendor } from '@/lib/ccAgent.types';
import type { BotModelRoute } from '../../../shared/botModelChain';
import type { ModelGroupsConfig } from '../../../shared/modelGroups';

export interface BuddyModelPanelBuddy {
  id: string;
  name: string;
  avatar: Parameters<typeof BotAvatar>[0]['bot'];
  capabilities: Pick<BotCapabilities, 'modelChainOverride' | 'modelChain'>;
}

const GROUP_LABEL = 'px-1 text-12 font-medium leading-[1.33] text-[var(--text-tertiary)]';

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
}) {
  const { t } = useBotTranslation();
  const own = buddies.filter((buddy) => !followsDefaultModel(buddy.capabilities));
  const following = buddies.filter((buddy) => followsDefaultModel(buddy.capabilities));
  const addHintId = useId();
  const hasDefault = defaultChain.length > 0;
  const canAdd = hasDefault && !disabled;
  const addHint = !hasDefault
    ? t('modelGroups.buddies.addOwnNeedsDefault')
    : own.length === 0 ? t('modelGroups.buddies.allFollow') : undefined;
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
              <BotModelChainEditor
                key={buddy.id}
                data-settings-search-action="Sets one buddy's own model or returns it to the default; indexed by the buddy models section entry"
                layout="settings"
                settingsRows={{ primaryLabel: buddy.name, primaryLead: <BotAvatar bot={buddy.avatar} size="sm" /> }}
                value={buddy.capabilities.modelChain}
                disabled={disabled}
                onChange={(chain) => { if (chain.length) onSetBuddy(buddy.id, chain); }}
                onRestoreDefault={() => onSetBuddy(buddy.id, null)}
                {...editorProps}
              />
            ))}
            {following.length > 0 ? (
              <SettingsRow
                title={t('modelGroups.buddies.addOwn')}
                hint={addHint && <span id={addHintId}>{addHint}</span>}
                trailing={
                  <Select
                    key={canAdd ? 'enabled' : 'disabled'}
                    data-settings-search-action="Gives a buddy that follows the default its own model"
                    label={t('modelGroups.buddies.addOwn')}
                    aria-describedby={addHint ? addHintId : undefined}
                    value=""
                    options={addOptions}
                    disabled={!canAdd}
                    width="sm"
                    onValueChange={(id) => { if (canAdd) onSetBuddy(id, defaultChain); }}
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
