import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';

import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  capabilitiesFollowingDefault,
  capabilitiesWithModelChain,
  createBuddyModelSaveQueue,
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
import { useModelGroups } from '@/features/model-groups/modelGroupsClient';
import { useSchedules } from '@/features/scheduler/hooks/useSchedules';
import { toast } from '@/lib/toast';
import type { GroupBotSettingsEntry } from '../../../shared/groupBotSettings';
import { BuddyModelPanel } from './BuddyModelPanel';
import {
  CLEAR_COMPANION_SCHEDULE_MODEL_OVERRIDE_PATCH,
  collectAcpBuddyScheduleWarnings,
  collectReferencedAcpGroupIds,
  type BuddyScheduleModelOverrideWarning,
} from './buddyScheduleModelWarnings';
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
  const { schedules, refresh: refreshSchedules } = useSchedules();
  const { config: modelGroupsConfig, loaded: modelGroupsLoaded } = useModelGroups(true, { includeHidden: true });
  const dataOwner = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const clearingIdsRef = useRef<Set<string>>(new Set());
  const [clearingScheduleIds, setClearingScheduleIds] = useState<ReadonlySet<string>>(() => new Set());
  const [activeClearingScheduleId, setActiveClearingScheduleId] = useState<string | null>(null);
  const [groupBotSettingsByGroup, setGroupBotSettingsByGroup] = useState<
    Record<string, Record<string, GroupBotSettingsEntry>>
  >({});
  useEffect(() => {
    clearingIdsRef.current.clear();
    setClearingScheduleIds(new Set());
    setActiveClearingScheduleId(null);
    setGroupBotSettingsByGroup({});
  }, [dataOwner]);

  const referencedGroupIds = useMemo(
    () => collectReferencedAcpGroupIds(roster, defaultChain, schedules),
    [roster, defaultChain, schedules],
  );
  const referencedGroupIdsKey = referencedGroupIds.join('\0');
  const readGroupBotSettings = window.electronAPI?.maker?.groupBotSettingsList;
  useEffect(() => {
    if (!referencedGroupIdsKey || typeof readGroupBotSettings !== 'function') return;
    let active = true;
    const owner = getDataOwnerGeneration();
    const ids = referencedGroupIdsKey.split('\0');
    void Promise.all(
      ids.map(async (groupId) => {
        try {
          const entries = await readGroupBotSettings(groupId);
          return [groupId, entries ?? {}] as const;
        } catch {
          return null;
        }
      }),
    ).then((loaded) => {
      if (!active || !mountedRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      const next: Record<string, Record<string, GroupBotSettingsEntry>> = {};
      for (const item of loaded) {
        if (item) next[item[0]] = item[1];
      }
      setGroupBotSettingsByGroup(next);
    });
    return () => {
      active = false;
    };
  }, [dataOwner, readGroupBotSettings, referencedGroupIdsKey]);

  const { defaultWarnings, buddyWarnings } = useMemo(
    () => collectAcpBuddyScheduleWarnings({
      buddies: roster,
      defaultChain,
      schedules,
      modelGroupsConfig,
      modelGroupsLoaded,
      groupBotSettingsByGroup: typeof readGroupBotSettings === 'function' ? groupBotSettingsByGroup : undefined,
    }),
    [roster, defaultChain, schedules, modelGroupsConfig, modelGroupsLoaded, readGroupBotSettings, groupBotSettingsByGroup],
  );

  const handleOpenSchedule = useCallback((scheduleId: string) => {
    navigate(`/cc-agent/scheduled?focus=${encodeURIComponent(scheduleId)}`);
  }, [navigate]);

  const clearScheduleOverrides = useCallback(async (items: readonly BuddyScheduleModelOverrideWarning[]) => {
    const targets = items.filter((item) => item.clearable && !clearingIdsRef.current.has(item.scheduleId));
    if (targets.length === 0) return;
    const updateSchedule = window.electronAPI?.maker?.schedule?.update;
    if (!updateSchedule) {
      toast.error(t('modelGroups.buddies.acpScheduleOverrideClearFailed'));
      return;
    }
    const owner = getDataOwnerGeneration();
    for (const item of targets) clearingIdsRef.current.add(item.scheduleId);
    setClearingScheduleIds(new Set(clearingIdsRef.current));
    let cleared = 0;
    let failedCount = 0;
    try {
      for (const item of targets) {
        if (!isDataOwnerGenerationCurrent(owner)) break;
        if (mountedRef.current) setActiveClearingScheduleId(item.scheduleId);
        try {
          await updateSchedule(item.scheduleId, CLEAR_COMPANION_SCHEDULE_MODEL_OVERRIDE_PATCH);
          cleared += 1;
        } catch {
          failedCount += 1;
        } finally {
          if (isDataOwnerGenerationCurrent(owner)) {
            clearingIdsRef.current.delete(item.scheduleId);
            if (mountedRef.current) {
              setClearingScheduleIds(new Set(clearingIdsRef.current));
            }
          }
        }
      }
    } finally {
      if (isDataOwnerGenerationCurrent(owner)) {
        for (const item of targets) clearingIdsRef.current.delete(item.scheduleId);
        if (mountedRef.current) {
          setClearingScheduleIds(new Set(clearingIdsRef.current));
          setActiveClearingScheduleId((current) =>
            current && targets.some((item) => item.scheduleId === current) ? null : current,
          );
        }
      }
    }
    if (!isDataOwnerGenerationCurrent(owner)) return;
    if (cleared > 0) {
      await refreshSchedules();
      if (!isDataOwnerGenerationCurrent(owner)) return;
    }
    if (!mountedRef.current) return;
    if (targets.length === 1) {
      if (cleared === 1) {
        toast.success(t('modelGroups.buddies.acpScheduleOverrideCleared', { name: targets[0]!.scheduleName }));
      } else {
        toast.error(t('modelGroups.buddies.acpScheduleOverrideClearFailed'));
      }
      return;
    }
    if (failedCount === 0) {
      toast.success(t('modelGroups.buddies.acpScheduleOverrideClearedAll', { count: cleared }));
    } else if (cleared > 0) {
      toast.warning(t('modelGroups.buddies.acpScheduleOverrideClearPartialFailed', {
        cleared,
        total: targets.length,
      }));
    } else {
      toast.error(t('modelGroups.buddies.acpScheduleOverrideClearFailed'));
    }
  }, [refreshSchedules, t]);

  const handleClearSingleOverride = useCallback((item: BuddyScheduleModelOverrideWarning) => {
    void clearScheduleOverrides([item]);
  }, [clearScheduleOverrides]);

  const handleClearAllOverrides = useCallback((items: readonly BuddyScheduleModelOverrideWarning[]) => {
    void clearScheduleOverrides(items);
  }, [clearScheduleOverrides]);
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
          buddies={roster.map((bot) => ({
            id: bot.id,
            name: bot.name,
            avatar: bot,
            capabilities: bot.capabilities,
            scheduleWarnings: buddyWarnings.get(bot.id),
          }))}
          defaultScheduleWarnings={defaultWarnings}
          clearingScheduleIds={clearingScheduleIds}
          activeClearingScheduleId={activeClearingScheduleId}
          onOpenSchedule={handleOpenSchedule}
          onClearScheduleOverride={handleClearSingleOverride}
          onClearAllScheduleOverrides={handleClearAllOverrides}
          onSetBuddy={(id, chain) => saveQueueRef.current?.enqueue(id, chain)}
          hiddenVendors={hiddenVendors}
          onNavigateToProviders={() => navigate('/settings?tab=providers')}
        />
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
