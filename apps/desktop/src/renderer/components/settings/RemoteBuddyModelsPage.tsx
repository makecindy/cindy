import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { SettingsBlock, SettingsPageHeader, SettingsPageScope } from '@/components/ui/settings-rows';
import {
  capabilitiesFollowingDefault,
  capabilitiesWithModelChain,
  createBuddyModelSaveQueue,
  modelSelectionPatch,
} from '@/features/bots/botModelChainPatch';
import type { BotProfile } from '@/features/bots/botStore';
import { useBotTranslation } from '@/features/bots/botPronounContext';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { cloudRemoteBots } from '@/features/bots/companionCloudPresentation';
import { invokeBotSettings, readBotSettingsCaps } from '@/features/bots/remoteBotSettingsClient';
import { createRemoteProfileStore, type RemoteProfileStore } from '@/features/bots/remoteBotSettingsTarget';
import { useRemoteBots } from '@/features/bots/useRemoteBots';
import { toast } from '@/lib/toast';
import type { BotModelRoute } from '../../../shared/botModelChain';
import type { ModelGroupsConfig } from '../../../shared/modelGroups';
import type { BotSettingsOp } from '../../../shared/botRemoteSettings';
import { BuddyModelPanel } from './BuddyModelPanel';

interface Loaded {
  ops: ReadonlySet<BotSettingsOp>;
  defaultChain: BotModelRoute[];
  modelGroups?: ModelGroupsConfig;
  profiles: Record<string, BotProfile>;
  stores: ReadonlyMap<string, RemoteProfileStore>;
}

type RemoteBuddyModelsPageProps = { deviceId: string; onBack(): void };

export function RemoteBuddyModelsPage(props: RemoteBuddyModelsPageProps) {
  return <RemoteBuddyModelsForDevice key={props.deviceId} {...props} />;
}

function RemoteBuddyModelsForDevice({ deviceId, onBack }: RemoteBuddyModelsPageProps) {
  const { t } = useBotTranslation();
  const rosterRemote = useRemoteBots();
  const cloud = useCompanionCloud();
  const bots = useMemo(() => cloudRemoteBots(cloud, rosterRemote).filter((bot) => bot.deviceId === deviceId), [cloud, rosterRemote, deviceId]);
  const deviceName = bots[0]?.deviceName ?? deviceId;
  const botIds = bots.map((bot) => bot.id).sort().join('\u0000');
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [failed, setFailed] = useState(false);
  const [savingDefault, setSavingDefault] = useState(false);
  const [buddyWrites, setBuddyWrites] = useState(0);
  const defaultSaveVersion = useRef(0);
  const refreshExistingProfiles = useRef(false);
  const saveFailed = useCallback(() => toast.error(t('modelGroups.buddies.saveFailed')), [t]);
  const latestRef = useRef({ loaded, saveFailed });
  latestRef.current = { loaded, saveFailed };

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    void (async () => {
      const caps = await readBotSettingsCaps(deviceId);
      if (cancelled) return;
      const ops = new Set(caps.ops);
      const canReadDefault = ops.has('models.default');
      const versionAtRead = defaultSaveVersion.current;
      const defaults = canReadDefault
        ? await invokeBotSettings<{ modelChain: BotModelRoute[]; modelGroups?: ModelGroupsConfig }>(deviceId, 'models.default', null)
        : { modelChain: [] };
      if (cancelled) return;
      const ids = botIds ? botIds.split('\u0000') : [];
      const previous = latestRef.current.loaded;
      const supportsSelection = ops.has('profile.acceptModelSelection');
      const previousStores = previous?.ops.has('profile.acceptModelSelection') === supportsSelection ? previous.stores : undefined;
      const stores = new Map<string, RemoteProfileStore>();
      const refreshedProfiles = new Map<string, BotProfile>();
      const refreshExisting = refreshExistingProfiles.current;
      await Promise.all(ids.map(async (id) => {
        const existing = previousStores?.get(id);
        if (existing) {
          if (refreshExisting) {
            const refreshed = await existing.refresh().catch(() => undefined);
            if (refreshed) refreshedProfiles.set(id, refreshed);
          }
          stores.set(id, existing);
        } else {
          const store = createRemoteProfileStore(deviceId, id, supportsSelection);
          if (await store.load().catch(() => null)) stores.set(id, store);
        }
      }));
      if (cancelled) return;
      refreshExistingProfiles.current = false;
      const keepSavedDefault = canReadDefault && versionAtRead !== defaultSaveVersion.current;
      const latestProfiles = new Map([...stores].map(([id, store]) => [id, store.get()]));
      setLoaded((current) => ({
        ops,
        defaultChain: current && keepSavedDefault ? current.defaultChain : defaults.modelChain,
        ...(defaults.modelGroups?.routes.length ? { modelGroups: defaults.modelGroups } : {}),
        stores,
        profiles: Object.fromEntries([...stores].flatMap(([id, store]) => {
          const latest = latestProfiles.get(id);
          const profile = current?.stores.get(id) !== store || (latest && refreshedProfiles.get(id) === latest)
            ? latest
            : current.profiles[id];
          return profile ? [[id, profile]] : [];
        })),
      }));
    })().catch(() => { if (!cancelled) setFailed(true); });
    return () => { cancelled = true; };
  }, [deviceId, botIds]);

  const saveQueueRef = useRef<ReturnType<typeof createBuddyModelSaveQueue> | null>(null);
  const saveDefault = async (chain: BotModelRoute[]) => {
    if (!saveQueueRef.current) return;
    setSavingDefault(true);
    try {
      const saved = await invokeBotSettings<{ modelChain: BotModelRoute[] }>(deviceId, 'models.setDefault', null, { modelChain: chain });
      defaultSaveVersion.current += 1;
      setLoaded((current) => current && { ...current, defaultChain: saved.modelChain });
    } catch {
      if (saveQueueRef.current) latestRef.current.saveFailed();
    } finally {
      setSavingDefault(false);
    }
  };
  useEffect(() => {
    const queue = createBuddyModelSaveQueue({
      async save(id, chain) {
        const currentLoaded = latestRef.current.loaded;
        const store = currentLoaded?.stores.get(id);
        const profile = currentLoaded?.profiles[id];
        if (!store || !currentLoaded || !profile) return;
        const next = chain
          ? capabilitiesWithModelChain(profile.capabilities, chain)
          : capabilitiesFollowingDefault(profile.capabilities, currentLoaded.defaultChain);
        if (!next) return;
        setBuddyWrites((count) => count + 1);
        try {
          await store.update({ capabilities: modelSelectionPatch(profile.capabilities, next) });
        } finally {
          const settledProfile = store.get();
          if (settledProfile) setLoaded((current) => current?.stores.get(id) === store
            ? { ...current, profiles: { ...current.profiles, [id]: settledProfile } }
            : current);
          setBuddyWrites((count) => count - 1);
        }
      },
      onError: () => latestRef.current.saveFailed(),
    });
    saveQueueRef.current = queue;
    return () => {
      refreshExistingProfiles.current = true;
      queue.dispose();
      if (saveQueueRef.current === queue) saveQueueRef.current = null;
    };
  }, [deviceId]);

  return (
    <SettingsPageScope>
      <div className="flex min-w-0 flex-col" data-testid="remote-buddy-models" data-device-id={deviceId}>
        <SettingsPageHeader
          title={t('modelGroups.buddies.devicePageTitle', { device: deviceName })}
          description={t('modelGroups.buddies.devicePageHint')}
          onBack={onBack}
          backLabel={t('modelGroups.settings.back')}
        />
        <div className="mt-6 flex min-w-0 flex-col gap-3">
          {failed ? (
            <SettingsBlock className="text-13 leading-[1.5] text-[var(--text-secondary)]">{t('modelGroups.buddies.deviceUnavailable')}</SettingsBlock>
          ) : !loaded ? (
            <SettingsBlock className="text-13 leading-[1.5] text-[var(--text-tertiary)]">{t('modelGroups.buddies.deviceLoading')}</SettingsBlock>
          ) : (
            <BuddyModelPanel
              deviceId={deviceId}
              {...(loaded.modelGroups ? { hostModelGroups: loaded.modelGroups } : {})}
              disabled={savingDefault || buddyWrites > 0}
              defaultChain={loaded.defaultChain}
              {...(loaded.ops.has('models.setDefault') ? {
                onDefaultChange: (chain: BotModelRoute[]) => void saveDefault(chain),
              } : { defaultNote: t('modelGroups.buddies.deviceDefaultReadOnly') })}
              buddies={bots.flatMap((bot) => {
                const profile = loaded.profiles[bot.id];
                return profile ? [{ id: bot.id, name: profile.name || bot.name, avatar: bot, capabilities: profile.capabilities }] : [];
              })}
              onSetBuddy={(id, chain) => saveQueueRef.current?.enqueue(id, chain)}
            />
          )}
        </div>
      </div>
    </SettingsPageScope>
  );
}
