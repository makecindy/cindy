/**
 * 「模型供应商 → 智能路由」页里的伙伴一栏(2026-11-26 用户裁决，方案 B「默认为主」)：这台电脑的伙伴默认模型，
 * 只列单独设置了模型的伙伴；其他电脑上的伙伴每台电脑一行，点进去是那台电脑同样的一页(RemoteBuddyModelsPage)，
 * 在这里改、保存到那台电脑，不跳到伙伴的设置页。伙伴的设置页里只留一行说明和入口。
 * 存下的形状与伙伴自己的设置相同(botModelChainPatch)。
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';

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
import { BotContextWindowBudgetSetting, botContextWindowBudgetRowVisible } from '@/features/bots/BotContextWindowBudgetSetting';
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
  // 与伙伴页同一份名册：交给别的电脑运行的本机副本不在这里改，每个云端伙伴只在它的主力电脑上列一行。
  const roster = useMemo(() => withoutShadowedBots(profiles.filter((bot) => bot.status !== 'archived'), cloud), [profiles, cloud]);
  const devices = useMemo(() => {
    const byDevice = new Map<string, { deviceId: string; name: string; count: number }>();
    for (const bot of cloudRemoteBots(cloud, rosterRemote)) {
      const entry = byDevice.get(bot.deviceId) ?? { deviceId: bot.deviceId, name: bot.deviceName, count: 0 };
      entry.count += 1;
      byDevice.set(bot.deviceId, entry);
    }
    // 按电脑名排，名册更新时顺序不跳。
    return [...byDevice.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [cloud, rosterRemote]);
  const defaultChain = localBotSettingsTarget.useDefaultModelChain();
  // 还没读到(null)时也给恢复入口，读失败不能把它藏起来。
  const defaultCustomized = useSyncExternalStore(subscribeBotGlobalModel, isBotGlobalModelChainCustomized) !== false;
  const hiddenVendors = localBotSettingsTarget.useHiddenVendors();
  const { providers } = useProviders();
  // 只列出「上下文上限」真会渲染的伙伴：一行都没有时连标题和说明一起不出，
  // 否则伙伴走解不出唯一窗口的智能路由时，页面上只剩一个空标题。
  const budgetRows = useMemo(
    () =>
      roster
        .map((bot) => ({ bot, route: displayedModelChain(bot.capabilities, defaultChain)[0] ?? null }))
        .filter(({ bot, route }) =>
          botContextWindowBudgetRowVisible({ providers }, route, bot.capabilities.contextWindowBudget)),
    [roster, defaultChain, providers],
  );
  const failed = () => toast.error(t('modelGroups.buddies.saveFailed'));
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
        {budgetRows.length > 0 ? (
          <div className="mt-3 flex min-w-0 flex-col gap-2">
            <div className={GROUP_LABEL}>{t('modelGroups.buddies.contextWindow.title')}</div>
            <div className={GROUP_LABEL}>{t('modelGroups.buddies.contextWindow.description')}</div>
            {budgetRows.map(({ bot, route }) => (
              <BotContextWindowBudgetSetting
                key={bot.id}
                title={bot.name}
                route={route}
                value={bot.capabilities.contextWindowBudget}
                onChange={(next) => {
                  void localBotSettingsTarget.profile
                    // 只发这一个字段：主进程按最新资料合并，整份快照会把别处刚改的模型/工具回写成旧值。
                    .update(bot.id, { capabilities: { contextWindowBudget: next } })
                    .catch(failed);
                }}
              />
            ))}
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
