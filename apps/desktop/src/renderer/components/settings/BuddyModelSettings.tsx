import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';

import { Select } from '@/components/ui/select';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import {
  capabilitiesFollowingDefault,
  capabilitiesWithModelChain,
  createBuddyModelSaveQueue,
  displayedModelChain,
} from '@/features/bots/botModelChainPatch';
import {
  isBotGlobalModelChainCustomized,
  resetBotGlobalModelChain,
  setBotGlobalModelChain,
  subscribeBotGlobalModel,
  useBotProfiles,
} from '@/features/bots/botStore';
import { useBotTranslation } from '@/features/bots/botPronounContext';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { cloudRemoteBots, withoutShadowedBots } from '@/features/bots/companionCloudPresentation';
import { localBotSettingsTarget } from '@/features/bots/localBotSettingsTarget';
import { useRemoteBots } from '@/features/bots/useRemoteBots';
import { toast } from '@/lib/toast';
import {
  BotContextWindowBudgetSetting,
  botContextWindowBudgetRowVisible,
  botContextWindowDefaultWindow,
} from '@/features/bots/BotContextWindowBudgetSetting';
import { splitBuddyContextWindowBudgets } from '@/features/bots/buddyContextWindowBudgetGroups';
import {
  setBuddyContextWindowDefault,
  useBuddyContextWindowDefault,
} from '@/features/bots/buddyContextWindowDefaultStore';
import { useProviders } from '@/hooks/useProviders';
import { BuddyModelPanel } from './BuddyModelPanel';
import { modelGroupsSettings } from './ModelGroupsSection.settings-search';

const GROUP_LABEL = 'px-1 text-12 font-medium leading-[1.33] text-[var(--text-tertiary)]';

export function BuddyModelSettings({ onOpenDevice }: { onOpenDevice?(deviceId: string): void }) {
  const { t } = useBotTranslation();
  const navigate = useNavigate();
  const profiles = useBotProfiles();
  const rosterRemote = useRemoteBots();
  const cloud = useCompanionCloud();
  const roster = useMemo(() => withoutShadowedBots(profiles.filter((bot) => bot.status !== 'archived'), cloud), [profiles, cloud]);
  const devices = useMemo(() => {
    const byDevice = new Map<string, { deviceId: string; name: string; count: number }>();
    for (const bot of cloudRemoteBots(cloud, rosterRemote)) {
      const entry = byDevice.get(bot.deviceId) ?? { deviceId: bot.deviceId, name: bot.deviceName, count: 0 };
      entry.count += 1;
      byDevice.set(bot.deviceId, entry);
    }
    return [...byDevice.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [cloud, rosterRemote]);
  const { modelChain: defaultChain } = localBotSettingsTarget.useModelDefaults();
  const defaultCustomized = useSyncExternalStore(subscribeBotGlobalModel, isBotGlobalModelChainCustomized) !== false;
  const hiddenVendors = localBotSettingsTarget.useHiddenVendors();
  const { providers } = useProviders();
  const budgetDefault = useBuddyContextWindowDefault();
  const budgetGroups = useMemo(
    () =>
      splitBuddyContextWindowBudgets(
        { providers },
        roster.map((bot) => ({
          id: bot.id,
          name: bot.name,
          value: bot.capabilities.contextWindowBudget,
          route: displayedModelChain(bot.capabilities, defaultChain)[0] ?? null,
        })),
      ),
    [roster, defaultChain, providers],
  );
  const { own: budgetRows, following: budgetCandidates } = budgetGroups;
  const defaultBudgetRoute = defaultChain[0] ?? null;
  const defaultBudgetVisible = botContextWindowBudgetRowVisible(
    { providers },
    defaultBudgetRoute,
    budgetDefault,
  );
  const failed = () => toast.error(t('modelGroups.buddies.saveFailed'));
  const seedBuddyBudget = (id: string) => {
    const row = budgetCandidates.find((item) => item.id === id);
    if (!row) return;
    const seed = budgetDefault ?? botContextWindowDefaultWindow({ providers }, row.route);
    if (seed === null) return;
    void localBotSettingsTarget.profile
      .update(row.id, { capabilities: { contextWindowBudget: seed } })
      .catch(failed);
  };
  const latestRef = useRef({ roster, defaultChain, failed });
  latestRef.current = { roster, defaultChain, failed };
  const saveQueueRef = useRef<ReturnType<typeof createBuddyModelSaveQueue> | null>(null);
  useEffect(() => {
    const queue = createBuddyModelSaveQueue({
      async save(id, chain) {
        const bot = latestRef.current.roster.find((item) => item.id === id);
        if (!bot) return;
        const next = chain
          ? capabilitiesWithModelChain(bot.capabilities, chain)
          : capabilitiesFollowingDefault(bot.capabilities, latestRef.current.defaultChain);
        if (next) await localBotSettingsTarget.profile.update(bot.id, { capabilities: next });
      },
      onError: () => latestRef.current.failed(),
    });
    saveQueueRef.current = queue;
    return () => {
      queue.dispose();
      if (saveQueueRef.current === queue) saveQueueRef.current = null;
    };
  }, []);

  return (
    <div id={modelGroupsSettings.buddies.targetId}>
      <SettingsSection title={t('modelGroups.buddies.title')} description={t('modelGroups.buddies.description')} testId="model-settings-buddies">
        <BuddyModelPanel
          defaultChain={defaultChain}
          onDefaultChange={(chain) => { void setBotGlobalModelChain(chain).catch(failed); }}
          {...(defaultCustomized ? { onDefaultRestore: () => { void resetBotGlobalModelChain().catch(failed); } } : {})}
          buddies={roster.map((bot) => ({ id: bot.id, name: bot.name, avatar: bot, capabilities: bot.capabilities }))}
          onSetBuddy={(id, chain) => saveQueueRef.current?.enqueue(id, chain)}
          hiddenVendors={hiddenVendors}
          onNavigateToProviders={() => navigate('/settings?tab=providers')}
        />
        {budgetRows.length > 0 || defaultBudgetVisible ? (
          <div className="mt-3 flex min-w-0 flex-col gap-2">
            <div className={GROUP_LABEL}>{t('modelGroups.buddies.contextWindow.title')}</div>
            <div className={GROUP_LABEL}>{t('modelGroups.buddies.contextWindow.description')}</div>
            {defaultBudgetVisible ? (
              <SettingsCard>
                <BotContextWindowBudgetSetting
                  title={t('modelGroups.buddies.contextWindow.defaultLabel')}
                  hint={t('modelGroups.buddies.contextWindow.defaultHint')}
                  route={defaultBudgetRoute}
                  value={budgetDefault}
                  searchAction="Sets the default context window for every buddy without its own; indexed by the buddy models section entry"
                  onChange={(next) => {
                    void setBuddyContextWindowDefault(next).catch(failed);
                  }}
                />
              </SettingsCard>
            ) : null}
            {budgetRows.length > 0 || budgetCandidates.length > 0 ? (
              <div className="mt-1 flex min-w-0 flex-col gap-2">
                <div className={GROUP_LABEL}>
                  {budgetRows.length > 0 && budgetCandidates.length > 0
                    ? t('modelGroups.buddies.contextWindow.ownTitleWithRest', { count: budgetCandidates.length })
                    : t('modelGroups.buddies.contextWindow.ownTitle')}
                </div>
                <SettingsCard>
                  {budgetRows.map(({ id, name, value, route }) => (
                    <BotContextWindowBudgetSetting
                      key={id}
                      title={name}
                      route={route}
                      value={value}
                      followedWindow={budgetDefault}
                      onChange={(next) => {
                        void localBotSettingsTarget.profile
                          .update(id, { capabilities: { contextWindowBudget: next } })
                          .catch(failed);
                      }}
                    />
                  ))}
                  {budgetCandidates.length > 0 ? (
                    <SettingsRow
                      title={t('modelGroups.buddies.contextWindow.addOwn')}
                      hint={budgetRows.length === 0 ? t('modelGroups.buddies.contextWindow.allFollow') : undefined}
                      trailing={
                        <Select
                          data-settings-search-action="Gives a buddy its own context window; indexed by the buddy models section entry"
                          label={t('modelGroups.buddies.contextWindow.addOwn')}
                          value=""
                          options={budgetCandidates.map(({ id, name }) => ({ value: id, label: name }))}
                          width="sm"
                          onValueChange={(id) => seedBuddyBudget(id)}
                        />
                      }
                    />
                  ) : null}
                </SettingsCard>
              </div>
            ) : null}
          </div>
        ) : null}
        {devices.length > 0 ? (
          <div className="mt-3 flex min-w-0 flex-col gap-2">
            <div className={GROUP_LABEL}>{t('modelGroups.buddies.otherComputers')}</div>
            <SettingsCard>
              {devices.map((device) => (
                <SettingsRow
                  key={device.deviceId}
                  data-remote-buddy-device={device.deviceId}
                  title={device.name}
                  hint={t('modelGroups.buddies.deviceBuddies', { count: device.count })}
                  chevron
                  {...(onOpenDevice ? { onClick: () => onOpenDevice(device.deviceId) } : {})}
                />
              ))}
            </SettingsCard>
          </div>
        ) : null}
      </SettingsSection>
    </div>
  );
}
