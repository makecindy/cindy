import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { Button } from '@/components/ui/button';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, type SelectOption, type SelectProps } from '@/components/ui/select';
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
import type { BotProfile } from '@/features/bots/botStore';
import { remoteBotKey, type RemoteBot } from '@/features/bots/remoteBotRoster';
import { botRosterLabel } from '../../../shared/botCreation';
import type { CompanionCloudSnapshot } from '../../../shared/companionCloud';
import {
  WORKLOUDER_CODEX_COMMAND_IDS,
  WORKLOUDER_CODEX_KEYCAP_ACTIONS,
  WORKLOUDER_CODEX_KEYCAP_IDS,
  type WorkLouderCodexAction,
  type WorkLouderCodexCommandId,
  type WorkLouderCodexKeycapId,
  type WorkLouderCodexState,
  type WorkLouderKeyRole,
} from '../../../shared/workLouderCodex';
import { keyboardShortcutsSettings } from './KeyboardShortcutsSection.settings-search';
import { workLouderCodexCommandName } from './workLouderCodexCommandCopy';

export const workLouderLayoutSearchTarget = keyboardShortcutsSettings.workLouderBotBinding.targetId;

export interface WorkLouderBotTarget {
  botId: string;
  deviceId?: string;
}

export interface WorkLouderBotOrderSnapshot {
  localIds: string[];
  hiddenLocalIds: string[];
  remoteKeys: string[];
}

export interface WorkLouderBotCatalogEntry {
  value: string;
  target: WorkLouderBotTarget;
  label: string;
  title: string;
  description?: string;
  group: 'local' | 'remote' | 'hidden';
}

export interface WorkLouderBotCatalog {
  localVisible: WorkLouderBotCatalogEntry[];
  remoteVisible: WorkLouderBotCatalogEntry[];
  localHidden: WorkLouderBotCatalogEntry[];
  selectableByValue: Map<string, WorkLouderBotCatalogEntry>;
  totalSelectable: number;
  profiles: readonly BotProfile[];
  localNonShadowed: readonly BotProfile[];
  remoteBots: readonly RemoteBot[];
  cloud: CompanionCloudSnapshot;
  loadState: 'pending' | 'ready' | 'error';
}

export interface ResolvedWorkLouderBotBinding {
  status: 'empty' | 'loading' | 'available' | 'paused' | 'unavailable';
  value: string;
  label: string | null;
  title?: string;
  selectable: boolean;
  target?: WorkLouderBotTarget;
}

export function encodeWorkLouderBotTarget(target: WorkLouderBotTarget): string {
  return target.deviceId
    ? `remote:${encodeURIComponent(target.deviceId)}:${encodeURIComponent(target.botId)}`
    : `local:${encodeURIComponent(target.botId)}`;
}

export function decodeWorkLouderBotTarget(value: string): WorkLouderBotTarget | null {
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
    const leftPinned = finiteTimestamp(left.pinnedAt);
    const rightPinned = finiteTimestamp(right.pinnedAt);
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

export function captureWorkLouderBotOrderSnapshot(
  catalog: Pick<WorkLouderBotCatalog, 'localVisible' | 'localHidden' | 'remoteVisible'>,
): WorkLouderBotOrderSnapshot {
  return {
    localIds: catalog.localVisible.map((entry) => entry.target.botId),
    hiddenLocalIds: catalog.localHidden.map((entry) => entry.target.botId),
    remoteKeys: catalog.remoteVisible.map((entry) =>
      remoteBotKey({ deviceId: entry.target.deviceId ?? '', id: entry.target.botId }),
    ),
  };
}

export function buildWorkLouderBotCatalog(input: {
  profiles: readonly BotProfile[];
  loadState: 'pending' | 'ready' | 'error';
  remoteBots: readonly RemoteBot[];
  cloud: CompanionCloudSnapshot;
  devices: readonly { deviceId: string; name: string }[];
  hiddenRemoteKeys: ReadonlySet<string>;
  revokedDeviceIds: ReadonlySet<string>;
  orderSnapshot?: WorkLouderBotOrderSnapshot | null;
  t: TFunction;
}): WorkLouderBotCatalog {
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

  const localVisible: WorkLouderBotCatalogEntry[] = localVisibleProfiles.map((bot) => {
    const target: WorkLouderBotTarget = { botId: bot.id };
    const label = botRosterLabel(bot, localNonShadowed);
    return {
      value: encodeWorkLouderBotTarget(target),
      target,
      label,
      title: label,
      group: 'local',
    };
  });

  const localHidden: WorkLouderBotCatalogEntry[] = localHiddenProfiles.map((bot) => {
    const target: WorkLouderBotTarget = { botId: bot.id };
    const label = botRosterLabel(bot, localNonShadowed);
    return {
      value: encodeWorkLouderBotTarget(target),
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
  const remoteVisibleRaw = sortRemoteBuddies(
    partitionRemoteBotRoster(allCloudRemote, hiddenRemoteKeys).visible,
  );
  const remoteVisibleBots = applyOrderSnapshot(
    remoteVisibleRaw,
    (bot) => remoteBotKey(bot),
    orderSnapshot?.remoteKeys,
  );
  const offlineLabel = t('settings.shortcuts.workLouderCodex.actions.botOffline');
  const remoteVisible: WorkLouderBotCatalogEntry[] = remoteVisibleBots.map((bot) => {
    const target: WorkLouderBotTarget = { botId: bot.id, deviceId: bot.deviceId };
    const deviceLabel = botDeviceLabel({ deviceId: bot.deviceId, name: bot.deviceName }, devices);
    const label = `${bot.name} · ${deviceLabel}`;
    const offline = bot.connectionKnown === true && !bot.online;
    return {
      value: encodeWorkLouderBotTarget(target),
      target,
      label,
      title: offline ? `${label} (${offlineLabel})` : label,
      description: offline
        ? t('settings.shortcuts.workLouderCodex.actions.botDeviceOffline', { device: deviceLabel })
        : deviceLabel,
      group: 'remote',
    };
  });

  const selectableByValue = new Map<string, WorkLouderBotCatalogEntry>();
  for (const entry of [...localVisible, ...remoteVisible, ...localHidden]) {
    selectableByValue.set(entry.value, entry);
  }

  return {
    localVisible,
    remoteVisible,
    localHidden,
    selectableByValue,
    totalSelectable: selectableByValue.size,
    profiles,
    localNonShadowed,
    remoteBots,
    cloud,
    loadState,
  };
}

export function resolveWorkLouderBotBinding(
  target: WorkLouderBotTarget | null,
  catalog: WorkLouderBotCatalog,
  t: TFunction,
): ResolvedWorkLouderBotBinding {
  if (!target) {
    return { status: 'empty', value: '', label: null, selectable: false };
  }
  const encoded = encodeWorkLouderBotTarget(target);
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

  // A previously local cloud buddy whose home moved to another computer still routes there seamlessly.
  if (!target.deviceId && cloudActor?.homeDeviceId && cloudActor.homeDeviceId !== catalog.cloud.selfDeviceId) {
    const migrated = catalog.selectableByValue.get(
      encodeWorkLouderBotTarget({ botId: target.botId, deviceId: cloudActor.homeDeviceId }),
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

  // A remote binding whose cloud home moved back to this computer matches its local profile.
  if (
    target.deviceId &&
    cloudActor?.homeDeviceId &&
    cloudActor.homeDeviceId === catalog.cloud.selfDeviceId
  ) {
    const localHome = catalog.selectableByValue.get(encodeWorkLouderBotTarget({ botId: target.botId }));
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
  if (!target.deviceId || target.deviceId === catalog.cloud.selfDeviceId) {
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

export function CreatorKeyRoleChoice({
  role,
  disabled,
  disableTask = false,
  disableTaskTitle,
  taskLabel,
  actionLabel,
  botLabel,
  ariaLabel,
  onChange,
}: {
  role: WorkLouderKeyRole;
  disabled: boolean;
  disableTask?: boolean;
  disableTaskTitle?: string;
  taskLabel: string;
  actionLabel: string;
  botLabel: string;
  ariaLabel: string;
  onChange: (role: WorkLouderKeyRole) => void;
}) {
  return (
    <SegmentedControl
      data-setting-id={keyboardShortcutsSettings.workLouderBotBinding.id}
      aria-label={ariaLabel}
      value={role}
      onValueChange={(next) => {
        if (next !== role) onChange(next);
      }}
      options={[
        {
          value: 'task',
          label: taskLabel,
          disabled: disableTask,
          title: disableTask ? disableTaskTitle : undefined,
        },
        { value: 'action', label: actionLabel },
        { value: 'bot', label: botLabel },
      ]}
      disabled={disabled}
    />
  );
}

export function WorkLouderCodexBotSelect({
  botTarget,
  catalog,
  disabled,
  onChange,
  onRetryLoad,
  className,
}: {
  botTarget: WorkLouderBotTarget | null;
  catalog: WorkLouderBotCatalog;
  disabled: boolean;
  onChange(target: WorkLouderBotTarget): void;
  onRetryLoad?(): void;
  className?: string;
}) {
  const { t } = useTranslation();
  const resolved = resolveWorkLouderBotBinding(botTarget, catalog, t);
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
    (resolved.status === 'unavailable' || resolved.status === 'paused' || resolved.status === 'loading')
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

  const hasMultipleGroups =
    Number(catalog.localVisible.length > 0) +
      Number(catalog.remoteVisible.length > 0) +
      Number(catalog.localHidden.length > 0) >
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

  if (catalog.localHidden.length > 0) {
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.botGroups.hidden'),
      options: catalog.localHidden.map((entry) => ({
        value: entry.value,
        label: entry.label,
        title: entry.title,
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
      data-setting-id={keyboardShortcutsSettings.workLouderBotBinding.id}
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

export function WorkLouderCodexActionSelect({
  action,
  state,
  skills,
  disabled,
  emptyLabel,
  allowTasks = false,
  allowKeycaps = false,
  allowVoice = false,
  botCatalog,
  onChange,
  className,
}: {
  action: WorkLouderCodexAction | null;
  state: WorkLouderCodexState | null;
  skills: SkillhubSkill[];
  disabled: boolean;
  emptyLabel: string;
  allowTasks?: boolean;
  allowKeycaps?: boolean;
  /** Only physical keys can hold-to-talk; stick, encoder, and task editors omit it. */
  allowVoice?: boolean;
  botCatalog?: WorkLouderBotCatalog;
  onChange(action: WorkLouderCodexAction | null): void;
  className?: string;
}) {
  const { t } = useTranslation();
  const groups: NonNullable<SelectProps['groups']>[number][] = [
    {
      options: [
        { value: 'none', label: emptyLabel },
        // Hold-to-talk voice on a physical key — how blank-cap boards bind it.
        ...(allowVoice
          ? [{ value: 'voice', label: t('settings.shortcuts.workLouderCodex.actions.voice') }]
          : []),
      ],
    },
  ];
  // Preserve display/unbinding if a legacy saved custom task slot already holds a bot action.
  if (action?.type === 'bot') {
    const resolved = botCatalog
      ? resolveWorkLouderBotBinding(
          { botId: action.botId, ...(action.deviceId ? { deviceId: action.deviceId } : {}) },
          botCatalog,
          t,
        )
      : null;
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.openBot'),
      options: [
        {
          value: actionValue(action),
          label:
            resolved?.label ?? t('settings.shortcuts.workLouderCodex.actions.botUnavailable'),
          disabled: !resolved?.selectable,
        },
      ],
    });
  }
  if (allowTasks && state && state.taskOptions.length > 0) {
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.tasks'),
      options: state.taskOptions.map((task) => ({
        value: `task:${task.id}`,
        label: task.title || t('ccAgent.common.unnamedSession'),
      })),
    });
  }
  groups.push({
    label: t('settings.shortcuts.workLouderCodex.actions.commands'),
    options: WORKLOUDER_CODEX_COMMAND_IDS.map((commandId) => ({
      value: `command:${commandId}`,
      label: workLouderCodexCommandName(t, commandId),
    })),
  });
  if (allowKeycaps) {
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.keycaps'),
      options: WORKLOUDER_CODEX_KEYCAP_IDS.filter(
        (keycapId) => WORKLOUDER_CODEX_KEYCAP_ACTIONS[keycapId],
      ).map((keycapId) => ({
        value: `keycap:${keycapId}`,
        label: keycapId,
      })),
    });
  }
  if (skills.length > 0) {
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.skills'),
      options: skills.map((skill) => ({
        value: `skill:${skill.id}`,
        label: skill.name,
      })),
    });
  }
  return (
    <Select
      data-settings-search-action="Choose the action bound to this device input"
      label={t('settings.shortcuts.workLouderCodex.actions.choose')}
      value={actionValue(action)}
      disabled={disabled}
      onValueChange={(value) => onChange(parseActionValue(value, state, skills, botCatalog))}
      width="sm"
      className={className}
      groups={groups}
    />
  );
}

function actionValue(action: WorkLouderCodexAction | null): string {
  if (!action) return 'none';
  switch (action.type) {
    case 'command':
      return `command:${action.commandId}`;
    case 'voice':
      return 'voice';
    case 'bot':
      return `bot:${encodeWorkLouderBotTarget({ botId: action.botId, ...(action.deviceId ? { deviceId: action.deviceId } : {}) })}`;
    case 'task':
      return `task:${action.sessionId}`;
    case 'keycap':
      return `keycap:${action.keycapId}`;
    case 'skill':
      return `skill:${action.skillId}`;
    case 'composer-text':
      return `text:${action.text}`;
    case 'external-url':
      return `url:${action.url}`;
  }
}

function parseActionValue(
  value: string,
  state: WorkLouderCodexState | null,
  skills: SkillhubSkill[],
  botCatalog?: WorkLouderBotCatalog,
): WorkLouderCodexAction | null {
  if (value === 'none') return null;
  if (value === 'voice') return { type: 'voice' };
  if (value.startsWith('command:')) {
    return { type: 'command', commandId: value.slice(8) as WorkLouderCodexCommandId };
  }
  if (value.startsWith('bot:')) {
    const encoded = value.slice(4);
    const entry = botCatalog?.selectableByValue.get(encoded);
    if (!entry) return null;
    return {
      type: 'bot',
      botId: entry.target.botId,
      ...(entry.target.deviceId ? { deviceId: entry.target.deviceId } : {}),
    };
  }
  if (value.startsWith('task:')) {
    const sessionId = value.slice(5);
    return state?.taskOptions.some((task) => task.id === sessionId)
      ? { type: 'task', sessionId }
      : null;
  }
  if (value.startsWith('keycap:')) {
    return { type: 'keycap', keycapId: value.slice(7) as WorkLouderCodexKeycapId };
  }
  if (value.startsWith('skill:')) {
    const skillId = value.slice(6);
    const skill = skills.find((item) => item.id === skillId);
    return skill ? { type: 'skill', skillId, name: skill.name } : null;
  }
  if (value.startsWith('text:')) {
    return { type: 'composer-text', text: value.slice(5) };
  }
  if (value.startsWith('url:')) {
    const url = value.slice(4);
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    } catch {
      return null;
    }
    return { type: 'external-url', url };
  }
  return null;
}
