import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { Button } from '@/components/ui/button';
import { Select, type SelectProps } from '@/components/ui/select';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  canBindBotConversation,
  canOpenHardwareBotConversation,
} from '@/features/bots/botNavigation';
import {
  botDeviceLabel,
  botRosterActivityAt,
  partitionRemoteBotRoster,
} from '@/features/bots/botRosterDisplay';
import {
  cloudRemoteBots,
  localCompanionNeedsRecovery,
  withoutShadowedBots,
} from '@/features/bots/companionCloudPresentation';
import {
  ensureBotProfilesLoaded,
  useBotProfiles,
  useBotProfilesLoadState,
  type BotProfile,
} from '@/features/bots/botStore';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { remoteBotKey, type RemoteBot } from '@/features/bots/remoteBotRoster';
import {
  isHiddenRemoteBotsStorageEvent,
  readHiddenRemoteBotKeys,
} from '@/features/bots/teammatesSectionPrefs';
import { useRemoteBotsMirror } from '@/features/bots/useRemoteBots';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { botRosterLabel } from '../../../shared/botCreation';
import type { CompanionCloudSnapshot } from '../../../shared/companionCloud';

export interface InputDeviceBotTarget {
  botId: string;
  deviceId?: string;
}

export interface InputDeviceBotOrderSnapshot {
  localIds: string[];
  hiddenLocalIds: string[];
  remoteKeys: string[];
  hiddenRemoteKeys?: string[];
}

export interface InputDeviceBotCatalogEntry {
  value: string;
  target: InputDeviceBotTarget;
  label: string;
  title: string;
  description?: string;
  group: 'local' | 'remote' | 'hidden';
}

export interface InputDeviceBotCatalog {
  localVisible: InputDeviceBotCatalogEntry[];
  remoteVisible: InputDeviceBotCatalogEntry[];
  localHidden: InputDeviceBotCatalogEntry[];
  remoteHidden: InputDeviceBotCatalogEntry[];
  selectableByValue: Map<string, InputDeviceBotCatalogEntry>;
  totalSelectable: number;
  profiles: readonly BotProfile[];
  localNonShadowed: readonly BotProfile[];
  remoteBots: readonly RemoteBot[];
  cloud: CompanionCloudSnapshot;
  loadState: 'pending' | 'ready' | 'error';
}

export interface ResolvedInputDeviceBotBinding {
  status: 'empty' | 'loading' | 'available' | 'paused' | 'unavailable';
  value: string;
  label: string | null;
  title?: string;
  selectable: boolean;
  target?: InputDeviceBotTarget;
}

export function encodeInputDeviceBotTarget(target: InputDeviceBotTarget): string {
  return target.deviceId
    ? `remote:${encodeURIComponent(target.deviceId)}:${encodeURIComponent(target.botId)}`
    : `local:${encodeURIComponent(target.botId)}`;
}

export function decodeInputDeviceBotTarget(value: string): InputDeviceBotTarget | null {
  if (value.startsWith('local:')) {
    const botId = decodeURIComponent(value.slice(6));
    return botId ? { botId } : null;
  }
  if (value.startsWith('remote:')) {
    const rest = value.slice(7);
    const sep = rest.indexOf(':');
    if (sep <= 0 || sep === rest.length - 1) return null;
    const deviceId = decodeURIComponent(rest.slice(0, sep));
    const botId = decodeURIComponent(rest.slice(sep + 1));
    return deviceId && botId ? { botId, deviceId } : null;
  }
  return null;
}

function finiteTimestamp(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function sortLocalBuddies(bots: readonly BotProfile[]): BotProfile[] {
  return [...bots].sort((left, right) => {
    const leftPinned = finiteTimestamp(left.pinnedAt) > 0 ? 1 : 0;
    const rightPinned = finiteTimestamp(right.pinnedAt) > 0 ? 1 : 0;
    if (leftPinned !== rightPinned) return rightPinned - leftPinned;
    const activity = botRosterActivityAt(right) - botRosterActivityAt(left);
    if (activity !== 0) return activity;
    const created = finiteTimestamp(left.createdAt) - finiteTimestamp(right.createdAt);
    if (created !== 0) return created;
    return left.id.localeCompare(right.id);
  });
}

function sortRemoteBuddies(bots: readonly RemoteBot[]): RemoteBot[] {
  return [...bots].sort(
    (left, right) =>
      finiteTimestamp(right.activityAt) - finiteTimestamp(left.activityAt) ||
      remoteBotKey(left).localeCompare(remoteBotKey(right)),
  );
}

function applyOrderSnapshot<T>(
  items: readonly T[],
  keyOf: (item: T) => string,
  frozenKeys: readonly string[] | undefined,
): T[] {
  if (!frozenKeys || frozenKeys.length === 0) return [...items];
  const byKey = new Map(items.map((item) => [keyOf(item), item] as const));
  const ordered: T[] = [];
  const seen = new Set<string>();
  for (const key of frozenKeys) {
    const found = byKey.get(key);
    if (found) {
      ordered.push(found);
      seen.add(key);
    }
  }
  for (const item of items) {
    if (!seen.has(keyOf(item))) ordered.push(item);
  }
  return ordered;
}

export function captureInputDeviceBotOrderSnapshot(
  catalog: Pick<
    InputDeviceBotCatalog,
    'localVisible' | 'localHidden' | 'remoteVisible' | 'remoteHidden'
  >,
): InputDeviceBotOrderSnapshot {
  return {
    localIds: catalog.localVisible.map((entry) => entry.target.botId),
    hiddenLocalIds: catalog.localHidden.map((entry) => entry.target.botId),
    remoteKeys: catalog.remoteVisible.map((entry) =>
      remoteBotKey({ deviceId: entry.target.deviceId ?? '', id: entry.target.botId }),
    ),
    hiddenRemoteKeys: catalog.remoteHidden.map((entry) =>
      remoteBotKey({ deviceId: entry.target.deviceId ?? '', id: entry.target.botId }),
    ),
  };
}

export function buildInputDeviceBotCatalog(input: {
  profiles: readonly BotProfile[];
  loadState: 'pending' | 'ready' | 'error';
  remoteBots: readonly RemoteBot[];
  cloud: CompanionCloudSnapshot;
  devices: readonly { deviceId: string; name: string }[];
  hiddenRemoteKeys: ReadonlySet<string>;
  revokedDeviceIds: ReadonlySet<string>;
  orderSnapshot?: InputDeviceBotOrderSnapshot | null;
  t: TFunction;
}): InputDeviceBotCatalog {
  const {
    profiles,
    loadState,
    remoteBots,
    cloud,
    devices,
    hiddenRemoteKeys,
    revokedDeviceIds,
    orderSnapshot,
    t,
  } = input;
  const localNonShadowed = withoutShadowedBots(profiles, cloud);
  const localBindable = sortLocalBuddies(localNonShadowed.filter(canBindBotConversation));
  const localVisibleProfiles = applyOrderSnapshot(
    localBindable.filter((bot) => !bot.hiddenAt),
    (bot) => bot.id,
    orderSnapshot?.localIds,
  );
  const localHiddenProfiles = applyOrderSnapshot(
    localBindable.filter((bot) => !!bot.hiddenAt),
    (bot) => bot.id,
    orderSnapshot?.hiddenLocalIds,
  );

  const localVisible: InputDeviceBotCatalogEntry[] = localVisibleProfiles.map((bot) => {
    const target: InputDeviceBotTarget = { botId: bot.id };
    const label = botRosterLabel(bot, localNonShadowed);
    return {
      value: encodeInputDeviceBotTarget(target),
      target,
      label,
      title: label,
      group: 'local',
    };
  });

  const localHidden: InputDeviceBotCatalogEntry[] = localHiddenProfiles.map((bot) => {
    const target: InputDeviceBotTarget = { botId: bot.id };
    const label = botRosterLabel(bot, localNonShadowed);
    return {
      value: encodeInputDeviceBotTarget(target),
      target,
      label,
      title: label,
      group: 'hidden',
    };
  });

  const allCloudRemote = cloudRemoteBots(cloud, remoteBots).filter(
    (bot) =>
      !revokedDeviceIds.has(bot.deviceId) &&
      (bot.deviceId !== cloud.selfDeviceId || localCompanionNeedsRecovery(cloud, bot.id)),
  );
  const partitionedRemote = partitionRemoteBotRoster(allCloudRemote, hiddenRemoteKeys);
  const remoteVisibleRaw = sortRemoteBuddies(partitionedRemote.visible);
  const remoteHiddenRaw = sortRemoteBuddies(partitionedRemote.hidden);
  const remoteVisibleBots = applyOrderSnapshot(
    remoteVisibleRaw,
    (bot) => remoteBotKey(bot),
    orderSnapshot?.remoteKeys,
  );
  const remoteHiddenBots = applyOrderSnapshot(
    remoteHiddenRaw,
    (bot) => remoteBotKey(bot),
    orderSnapshot?.hiddenRemoteKeys,
  );
  const offlineLabel = t('settings.shortcuts.workLouderCodex.actions.botOffline');
  const mapRemoteEntry = (
    bot: RemoteBot,
    group: 'remote' | 'hidden',
  ): InputDeviceBotCatalogEntry => {
    const target: InputDeviceBotTarget = { botId: bot.id, deviceId: bot.deviceId };
    const deviceLabel = botDeviceLabel({ deviceId: bot.deviceId, name: bot.deviceName }, devices);
    const label = `${bot.name} · ${deviceLabel}`;
    const offline = bot.connectionKnown === true && !bot.online;
    return {
      value: encodeInputDeviceBotTarget(target),
      target,
      label,
      title: offline ? `${label} (${offlineLabel})` : label,
      description: offline ? offlineLabel : undefined,
      group,
    };
  };
  const remoteVisible: InputDeviceBotCatalogEntry[] = remoteVisibleBots.map((bot) =>
    mapRemoteEntry(bot, 'remote'),
  );
  const remoteHidden: InputDeviceBotCatalogEntry[] = remoteHiddenBots.map((bot) =>
    mapRemoteEntry(bot, 'hidden'),
  );

  const selectableByValue = new Map<string, InputDeviceBotCatalogEntry>();
  for (const entry of [...localVisible, ...remoteVisible, ...localHidden, ...remoteHidden]) {
    selectableByValue.set(entry.value, entry);
  }

  return {
    localVisible,
    remoteVisible,
    localHidden,
    remoteHidden,
    selectableByValue,
    totalSelectable: selectableByValue.size,
    profiles,
    localNonShadowed,
    remoteBots,
    cloud,
    loadState,
  };
}

export function resolveInputDeviceBotBinding(
  target: InputDeviceBotTarget | null,
  catalog: InputDeviceBotCatalog,
  t: TFunction,
): ResolvedInputDeviceBotBinding {
  if (!target) {
    return { status: 'empty', value: '', label: null, selectable: false };
  }
  const encoded = encodeInputDeviceBotTarget(target);
  const direct = catalog.selectableByValue.get(encoded);
  if (direct) {
    return {
      status: 'available',
      value: direct.value,
      label: direct.label,
      title: direct.title,
      selectable: true,
      target: direct.target,
    };
  }

  const cloudActor = catalog.cloud.enabled
    ? catalog.cloud.actors.find((actor) => actor.externalId === target.botId)
    : undefined;
  const cloudHomeDeviceId = cloudActor?.homeDeviceId ?? null;
  const isLocalRecovery = localCompanionNeedsRecovery(catalog.cloud, target.botId);

  // Follow the latest cloud home across local->remote, remote->remote (B->C),
  // and local-copy-needs-recovery states, matching resolveHardwareBotNavigationTarget.
  if (
    cloudHomeDeviceId &&
    (cloudHomeDeviceId !== catalog.cloud.selfDeviceId || isLocalRecovery)
  ) {
    const migrated = catalog.selectableByValue.get(
      encodeInputDeviceBotTarget({ botId: target.botId, deviceId: cloudHomeDeviceId }),
    );
    if (migrated) {
      return {
        status: 'available',
        value: migrated.value,
        label: migrated.label,
        title: migrated.title,
        selectable: true,
        target: migrated.target,
      };
    }
  }

  // A remote binding whose cloud home moved back to this computer (and does not need recovery)
  // matches its local profile.
  if (
    target.deviceId &&
    !isLocalRecovery &&
    cloudHomeDeviceId &&
    cloudHomeDeviceId === catalog.cloud.selfDeviceId
  ) {
    const localHome = catalog.selectableByValue.get(
      encodeInputDeviceBotTarget({ botId: target.botId }),
    );
    if (localHome) {
      return {
        status: 'available',
        value: localHome.value,
        label: localHome.label,
        title: localHome.title,
        selectable: true,
        target: localHome.target,
      };
    }
  }

  if (catalog.loadState === 'pending' && !target.deviceId) {
    const loading = t('settings.shortcuts.workLouderCodex.actions.botLoading');
    return {
      status: 'loading',
      value: encoded,
      label: loading,
      title: loading,
      selectable: false,
      target,
    };
  }

  // Local paused or error buddies still open their conversation view when pressed (matches sidebar).
  const resolvesLocally =
    !isLocalRecovery &&
    (!target.deviceId ||
      target.deviceId === catalog.cloud.selfDeviceId ||
      (cloudHomeDeviceId !== null && cloudHomeDeviceId === catalog.cloud.selfDeviceId));
  if (resolvesLocally) {
    const localProfile = catalog.localNonShadowed.find(
      (profile) => profile.id === target.botId && canOpenHardwareBotConversation(profile),
    );
    if (localProfile) {
      const name = botRosterLabel(localProfile, catalog.localNonShadowed);
      const label = t('settings.shortcuts.workLouderCodex.actions.botPausedNamed', { name });
      return {
        status: 'paused',
        value: encoded,
        label,
        title: label,
        selectable: false,
        target,
      };
    }
  }

  // Preserve the original buddy's name whenever a local archived profile, cloud actor, or cached remote row knows it.
  const knownLocal = catalog.profiles.find((profile) => profile.id === target.botId);
  const knownRemote = catalog.remoteBots.find(
    (bot) => bot.id === target.botId && (!target.deviceId || bot.deviceId === target.deviceId),
  );
  const fallbackName =
    (knownLocal ? botRosterLabel(knownLocal, catalog.profiles) : null) ??
    cloudActor?.name ??
    knownRemote?.name ??
    null;
  const label = fallbackName
    ? t('settings.shortcuts.workLouderCodex.actions.botUnavailableNamed', { name: fallbackName })
    : t('settings.shortcuts.workLouderCodex.actions.botUnavailable');
  return {
    status: 'unavailable',
    value: encoded,
    label,
    title: label,
    selectable: false,
    target,
  };
}

/**
 * Shared React hook for all desktop input-device settings pages (Work Louder,
 * Xbox/PlayStation/Switch/Generic gamepads, and future accessories).
 *
 * Returns both the live buddy catalog (used for diagram badges/tooltips) and an
 * optional snapshot-stabilized editor catalog (so opening a control modal keeps
 * dropdown ordering steady while background activity updates).
 */
export function useInputDeviceBotCatalog(
  orderSnapshot?: InputDeviceBotOrderSnapshot | null,
): {
  liveCatalog: InputDeviceBotCatalog;
  editorCatalog: InputDeviceBotCatalog;
  retryLoad: () => void;
} {
  const { t } = useTranslation();
  const profiles = useBotProfiles();
  const profileLoadState = useBotProfilesLoadState();
  const companionCloud = useCompanionCloud();
  const remoteBots = useRemoteBotsMirror();
  const deviceList = useDeviceLinkDeviceList();
  const revokedDevices = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  const dataOwnerId = getDataOwnerGeneration().dataOwnerId;
  const [hiddenRemoteVersion, setHiddenRemoteVersion] = useState(0);
  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (isHiddenRemoteBotsStorageEvent(event, dataOwnerId)) {
        setHiddenRemoteVersion((version) => version + 1);
      }
    };
    window.addEventListener('storage', handleStorage);
    return () => window.removeEventListener('storage', handleStorage);
  }, [dataOwnerId]);
  const hiddenRemoteKeySet = useMemo(
    () => new Set(readHiddenRemoteBotKeys(dataOwnerId)),
    [dataOwnerId, remoteBots, orderSnapshot, hiddenRemoteVersion],
  );

  useEffect(() => {
    void ensureBotProfilesLoaded();
  }, []);

  const liveCatalog = useMemo(
    () =>
      buildInputDeviceBotCatalog({
        profiles,
        loadState: profileLoadState,
        remoteBots,
        cloud: companionCloud,
        devices: deviceList ?? [],
        hiddenRemoteKeys: hiddenRemoteKeySet,
        revokedDeviceIds: revokedDevices,
        t,
      }),
    [
      profiles,
      profileLoadState,
      remoteBots,
      companionCloud,
      deviceList,
      hiddenRemoteKeySet,
      revokedDevices,
      t,
    ],
  );

  const editorCatalog = useMemo(
    () =>
      orderSnapshot
        ? buildInputDeviceBotCatalog({
            profiles,
            loadState: profileLoadState,
            remoteBots,
            cloud: companionCloud,
            devices: deviceList ?? [],
            hiddenRemoteKeys: hiddenRemoteKeySet,
            revokedDeviceIds: revokedDevices,
            orderSnapshot,
            t,
          })
        : liveCatalog,
    [
      orderSnapshot,
      profiles,
      profileLoadState,
      remoteBots,
      companionCloud,
      deviceList,
      hiddenRemoteKeySet,
      revokedDevices,
      liveCatalog,
      t,
    ],
  );

  return {
    liveCatalog,
    editorCatalog,
    retryLoad: () => {
      void ensureBotProfilesLoaded(true);
    },
  };
}

export function InputDeviceBotSelect({
  botTarget,
  catalog,
  disabled,
  onChange,
  onRetryLoad,
  className,
  settingId,
}: {
  botTarget: InputDeviceBotTarget | null;
  catalog: InputDeviceBotCatalog;
  disabled: boolean;
  onChange(target: InputDeviceBotTarget): void;
  onRetryLoad?(): void;
  className?: string;
  /** Optional settings-search id for pages opted into `data-setting-id` indexing. */
  settingId?: string;
}) {
  const { t } = useTranslation();
  const resolved = resolveInputDeviceBotBinding(botTarget, catalog, t);
  const isLoading = catalog.loadState === 'pending' && catalog.totalSelectable === 0;
  const isLoadError = catalog.loadState === 'error' && catalog.totalSelectable === 0;
  const isEmpty = catalog.loadState === 'ready' && catalog.totalSelectable === 0 && !botTarget;
  const isUnavailable = resolved.status === 'unavailable';

  if (isLoadError) {
    return (
      <div className="flex flex-wrap items-center justify-end gap-2">
        <span className="text-12 text-[var(--error-fg)]">
          {t('settings.shortcuts.workLouderCodex.actions.botLoadError')}
        </span>
        {onRetryLoad ? (
          <Button
            data-settings-search-action="Retry loading buddies for device key binding"
            variant="secondary"
            size="sm"
            compact
            type="button"
            onClick={onRetryLoad}
          >
            {t('settings.shortcuts.workLouderCodex.actions.botRetry')}
          </Button>
        ) : null}
      </div>
    );
  }

  const groups: NonNullable<SelectProps['groups']>[number][] = [];
  if (
    resolved.label &&
    (resolved.status === 'unavailable' ||
      resolved.status === 'paused' ||
      resolved.status === 'loading')
  ) {
    groups.push({
      options: [
        {
          value: resolved.value,
          label: resolved.label,
          title: resolved.title ?? resolved.label,
          disabled: true,
        },
      ],
    });
  }

  const hiddenEntries = [...catalog.localHidden, ...catalog.remoteHidden];
  const hasMultipleGroups =
    Number(catalog.localVisible.length > 0) +
      Number(catalog.remoteVisible.length > 0) +
      Number(hiddenEntries.length > 0) >
    1;

  if (catalog.localVisible.length > 0) {
    groups.push({
      label: hasMultipleGroups
        ? t('settings.shortcuts.workLouderCodex.actions.botGroups.local')
        : undefined,
      options: catalog.localVisible.map((entry) => ({
        value: entry.value,
        label: entry.label,
        title: entry.title,
      })),
    });
  }

  if (catalog.remoteVisible.length > 0) {
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.botGroups.remote'),
      options: catalog.remoteVisible.map((entry) => ({
        value: entry.value,
        label: entry.label,
        title: entry.title,
        description: entry.description,
      })),
    });
  }

  if (hiddenEntries.length > 0) {
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.botGroups.hidden'),
      options: hiddenEntries.map((entry) => ({
        value: entry.value,
        label: entry.label,
        title: entry.title,
        ...(entry.description ? { description: entry.description } : {}),
      })),
    });
  }

  const placeholder = isLoading
    ? t('settings.shortcuts.workLouderCodex.actions.botLoading')
    : isEmpty
      ? t('settings.shortcuts.workLouderCodex.actions.botEmpty')
      : t('settings.shortcuts.workLouderCodex.actions.chooseBot');

  return (
    <Select
      data-setting-id={settingId}
      data-settings-search-action="Choose the buddy opened by this device control"
      label={t('settings.shortcuts.workLouderCodex.actions.chooseBot')}
      placeholder={placeholder}
      value={resolved.value}
      disabled={disabled || isLoading || isEmpty}
      error={isUnavailable}
      truncateOptions
      contentClassName="min-w-[var(--radix-select-trigger-width)] w-max max-w-[300px]"
      onValueChange={(value) => {
        const entry = catalog.selectableByValue.get(value);
        if (entry) onChange(entry.target);
      }}
      width="sm"
      className={className}
      groups={groups}
    />
  );
}

export function InputDeviceBotStatusNotice({
  botTarget,
  catalog,
  unavailableText,
}: {
  botTarget: InputDeviceBotTarget | null;
  catalog: InputDeviceBotCatalog;
  /** Optional device-specific unavailable guidance (defaults to Work Louder wording). */
  unavailableText?: string;
}) {
  const { t } = useTranslation();
  const resolved = resolveInputDeviceBotBinding(botTarget, catalog, t);
  if (resolved.status === 'unavailable') {
    return (
      <p className="pb-3 text-12 leading-[1.45] text-[var(--error-fg)]">
        {unavailableText ?? t('settings.shortcuts.workLouderCodex.actions.botUnavailableNotice')}
      </p>
    );
  }
  if (resolved.status === 'paused') {
    return (
      <p className="pb-3 text-12 leading-[1.45] text-[var(--text-secondary)]">
        {t('settings.shortcuts.workLouderCodex.actions.botPausedNotice')}
      </p>
    );
  }
  if (catalog.loadState === 'ready' && catalog.totalSelectable === 0 && !botTarget) {
    return (
      <p className="pb-3 text-12 leading-[1.45] text-[var(--text-secondary)]">
        {t('settings.shortcuts.workLouderCodex.actions.botEmptyNotice')}
      </p>
    );
  }
  return null;
}
