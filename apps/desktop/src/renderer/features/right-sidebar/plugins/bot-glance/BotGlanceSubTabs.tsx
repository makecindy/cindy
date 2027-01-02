import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  ChevronRight,
  Clock,
  GitPullRequest,
  Plus,
  Radio,
  Settings2,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { prNumberLabel, prStatusKey, sessionPrUrl, type SessionPrRef } from '@cindy/maker-shared';
import type { Schedule } from '@cindy/maker-scheduler';

import { MarkdownRenderer } from '@/components/chat/MarkdownRenderer';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { imEntrancePluginName } from '@/components/settings/ImPluginEntrances';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { SearchInput } from '@/components/ui/search-input';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { usePrStatuses } from '@/contexts/PrRefsContext';
import { teammateProjectSchedules, useTeammateAutomationToggle } from '@/features/bots/BotAutomationsSettings';
import { botImConnectionApi, botImConnectionLanesSupported, useBotImConnections } from '@/features/bots/botImConnectionClient';
import { ConnectionLanes } from '@/features/bots/BotChannelsPage';
import { BotImPluginConnectionStatus } from '@/features/bots/BotImPluginConnectionStatus';
import { BotRelativeTimestamp } from '@/features/bots/BotRelativeTimestamp';
import { GhostPluginIcon } from '@/features/plugin/GhostPluginIcon';
import type { BotSettingsTarget } from '@/features/bots/botSettingsTarget';
import type { BotWorkspaceOutputFile, BotWorkspaceTaskItem } from '@/features/bots/useBotWorkspaceData';
import { PR_STATUS_ICON, prStatusColor } from '@/features/cc-agent/gitContextPrVisuals';
import type { TaskInboxSectionPreview } from '@/features/cc-agent/sidebar/TaskInboxSectionList';
import { useSchedules } from '@/features/scheduler/hooks/useSchedules';
import { isSidebarWindow } from '@/lib/sidebarWindow';
import { cn } from '@/lib/utils';
import type { BotImConnectionView } from '../../../../../shared/botImConnection';
import { installedGhostStoragePart } from '../../../../../shared/pluginIdentity';
import type { BotMemoryDetail, BotMemorySummary } from '../../../../../shared/botMemory';
import { cronToHuman } from '../../../../../shared/scheduleCronLabel';
import { BotGlanceSectionList } from './BotGlanceSectionList';

function scheduleTimingLabel(
  schedule: Schedule,
  t: (key: string, opts?: Record<string, unknown>) => string,
  lang: string,
): string {
  if (schedule.status === 'paused') return t('scheduler.cell.subtitlePaused');
  if (schedule.manual) {
    return t(
      schedule.webhookTrigger
        ? schedule.webhookTrigger.source?.preset === 'plugin'
          ? 'scheduler.webhook.pluginTitle'
          : 'scheduler.webhook.title'
        : 'scheduler.cell.subtitleManual',
    );
  }
  if (schedule.recurring) return cronToHuman(schedule.cronExpr, t, lang);
  return t('scheduler.cell.subtitleOnce');
}

export function BotPanelAutomationsSection({
  botId,
  homeDir,
  preview,
}: {
  botId: string;
  homeDir?: string | null;
  preview: TaskInboxSectionPreview;
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { schedules, loading } = useSchedules();
  const { pending: pendingId, toggle: toggleSchedule } = useTeammateAutomationToggle();

  const items = useMemo(
    () => teammateProjectSchedules(schedules, botId).sort((a, b) => a.name.localeCompare(b.name)),
    [schedules, botId],
  );
  const workspace =
    items[0]?.workingDir ?? (homeDir ? `${homeDir.replace(/[\\/]+$/, '')}/workspace` : null);

  return (
    <BotGlanceSectionList
      id="automations"
      testId="bot-glance-automations"
      label={t('bots.automations.title')}
      items={items}
      itemKey={schedule => schedule.id}
      count={items.length || null}
      headerAction={!isSidebarWindow() && workspace ? (
        <button
          type="button"
          onClick={() => navigate(`/cc-agent/scheduled?workingDir=${encodeURIComponent(workspace)}`)}
          className="inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-1.5 text-11 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
        >
          <Plus size={12} aria-hidden />
          <span>{t('bots.workspace.addAutomation')}</span>
        </button>
      ) : null}
      empty={loading ? (
        <div className="flex items-center gap-2 px-3 py-2 text-12 text-[var(--text-tertiary)]">
          <Spinner size={12} aria-hidden />
          <span>{t('ccAgent.common.loading')}</span>
        </div>
      ) : (
        <div className="px-2 py-1.5 text-12 leading-[1.5] text-[var(--text-tertiary)]">
          {t('bots.workspace.noAutomations')}
        </div>
      )}
      renderItem={schedule => {
        const label = scheduleTimingLabel(
          schedule,
          t,
          i18n.resolvedLanguage ?? i18n.language,
        );
        const active = schedule.status === 'active';
        const expired = schedule.status === 'expired';
        return (
          <div
            data-testid="bot-glance-automation-row"
            className="flex min-h-8 items-center gap-2 rounded-lg px-2 py-1 transition-colors hover:bg-[var(--surface-hover)]"
          >
            <button
              type="button"
              onClick={() => {
                if (!isSidebarWindow()) {
                  navigate(`/cc-agent/scheduled?focus=${encodeURIComponent(schedule.id)}`);
                }
              }}
              className="flex min-w-0 flex-1 items-center gap-2 text-left outline-none"
            >
              <Clock size={13} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
              <span
                title={schedule.name}
                className={cn(
                  'min-w-0 flex-1 truncate text-12 leading-[1.45]',
                  active ? 'text-[var(--text-primary)]' : 'text-[var(--text-tertiary)]',
                )}
              >
                {schedule.name}
              </span>
              <span className="max-w-[110px] shrink-0 truncate text-11 text-[var(--text-tertiary)]">
                {label}
              </span>
            </button>
            <Switch
              aria-label={schedule.name}
              checked={active}
              disabled={expired || pendingId !== null}
              onCheckedChange={(checked) => void toggleSchedule(schedule, checked === true)}
            />
          </div>
        );
      }}
      {...preview}
    />
  );
}

const KNOWN_CHANNEL_PLATFORM_KEYS = new Set([
  'telegram',
  'feishu',
  'lark',
  'wecom',
  'dingtalk',
  'discord',
  'imessage',
]);

function channelNameByKey(channel: string, t: (key: string) => string): string {
  const normalized = channel.trim().toLowerCase();
  if (KNOWN_CHANNEL_PLATFORM_KEYS.has(normalized)) {
    return t(`bots.channels.platform.${normalized}`);
  }
  if (normalized === 'slack') return t('settings.imBot.apps.slack');
  if (normalized === 'wechat') return t('settings.imBot.apps.wechat');
  if (normalized === 'taptap') return t('settings.imBot.apps.taptap');
  if (normalized === 'x') return t('settings.imBot.apps.x');
  return channel.trim() || t('bots.channels.title');
}

function channelPlatformName(
  conn: BotImConnectionView,
  t: (key: string) => string,
): string {
  if (conn.channel === 'feishu' && conn.service === 'lark') {
    return t('bots.channels.platform.lark');
  }
  return t(`bots.channels.platform.${conn.channel}`);
}

export function BotPanelChannelsTab({
  botId,
  botName,
  canonicalSessionId,
  channelTasks,
  onSelectTask,
  onOpenSettings,
  target,
}: {
  botId: string;
  botName: string;
  canonicalSessionId?: string | null;
  channelTasks?: readonly BotWorkspaceTaskItem[];
  onSelectTask?: (taskId: string, deviceId: string | null) => void;
  onOpenSettings: () => void;
  target?: BotSettingsTarget;
}) {
  const { t } = useTranslation();
  const local = target?.kind !== 'remote';
  const imApi = target ? target.channels.im : botImConnectionApi();
  const installedPlugins = useInstalledGhosts(local);
  const { payload, loading, failed, retry } = useBotImConnections(imApi, target, installedPlugins);
  const lanesSupported = botImConnectionLanesSupported(imApi);
  const pluginConnections = useMemo(
    () => (local ? payload?.pluginConnections?.filter((connection) => connection.botId === botId) ?? [] : []),
    [botId, local, payload],
  );

  const connections = useMemo(
    () => (payload?.connections ?? []).filter((conn) => conn.botId === botId),
    [payload, botId],
  );
  const activeConnectionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const conn of connections) {
      if (conn.botContextId) ids.add(conn.id);
    }
    for (const conn of pluginConnections) ids.add(conn.id);
    return ids;
  }, [connections, pluginConnections]);
  const [settledLanes, setSettledLanes] = useState<Record<string, readonly string[]>>({});
  useEffect(() => {
    setSettledLanes({});
  }, [botId, target?.deviceId]);
  useEffect(() => {
    setSettledLanes((previous) => {
      const keys = Object.keys(previous);
      if (keys.every((id) => activeConnectionIds.has(id))) return previous;
      const next: Record<string, readonly string[]> = {};
      for (const id of keys) {
        if (activeConnectionIds.has(id)) next[id] = previous[id];
      }
      return next;
    });
  }, [activeConnectionIds]);
  const handleLanesSettled = useCallback((connectionId: string, sessionIds: readonly string[]) => {
    setSettledLanes((previous) => {
      const existing = previous[connectionId];
      if (existing && existing.length === sessionIds.length && existing.every((id, index) => id === sessionIds[index])) {
        return previous;
      }
      return { ...previous, [connectionId]: sessionIds };
    });
  }, []);

  const unmappedChannelGroups = useMemo(() => {
    const tasks = channelTasks ?? [];
    if (tasks.length === 0) return [];
    const coveredIds = new Set<string>();
    for (const id of activeConnectionIds) {
      for (const sessionId of settledLanes[id] ?? []) coveredIds.add(sessionId);
    }
    for (const conn of connections) {
      for (const id of Object.keys(conn.archivedTaskRows ?? {})) coveredIds.add(id);
    }
    const pendingPlatforms = new Set<string>();
    if (lanesSupported) {
      for (const conn of connections) {
        if (conn.botContextId && !(conn.id in settledLanes)) {
          pendingPlatforms.add(conn.channel.toLowerCase());
        }
      }
    }
    const hasPendingPluginConnections =
      lanesSupported && pluginConnections.some((conn) => !(conn.id in settledLanes));
    const grouped = new Map<string, BotWorkspaceTaskItem[]>();
    for (const item of tasks) {
      if (coveredIds.has(item.session.id)) continue;
      const channelKey = (item.session.companion?.channel ?? '').trim().toLowerCase() || 'other';
      if (pendingPlatforms.has(channelKey)) continue;
      if (hasPendingPluginConnections && !KNOWN_CHANNEL_PLATFORM_KEYS.has(channelKey)
        && channelKey !== 'slack' && channelKey !== 'wechat' && channelKey !== 'taptap' && channelKey !== 'x') {
        continue;
      }
      const list = grouped.get(channelKey);
      if (list) list.push(item);
      else grouped.set(channelKey, [item]);
    }
    return [...grouped.entries()]
      .map(([channel, items]) => ({
        channel,
        items: [...items].sort((a, b) => b.activityAt - a.activityAt),
      }))
      .sort((a, b) => (b.items[0]?.activityAt ?? 0) - (a.items[0]?.activityAt ?? 0));
  }, [activeConnectionIds, channelTasks, connections, lanesSupported, pluginConnections, settledLanes]);

  const hasAnyChannels = connections.length > 0 || pluginConnections.length > 0 || unmappedChannelGroups.length > 0;

  return (
    <div
      data-testid="bot-glance-channels-tab"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 py-3"
    >
      <div className="mb-3 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-13 font-medium leading-[1.45] text-[var(--text-primary)]">
            {t('bots.channels.title')}
          </h3>
          <p className="text-11 leading-[1.45] text-[var(--text-tertiary)]">
            {t('bots.workspace.channelsSubtitle', { name: botName })}
          </p>
        </div>
        {!isSidebarWindow() ? (
          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Settings2 size={13} aria-hidden />
            <span>{t('bots.workspace.manage')}</span>
          </button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-10">
          <Spinner size={16} className="text-[var(--text-tertiary)]" />
        </div>
      ) : failed && unmappedChannelGroups.length === 0 ? (
        <ErrorNotice
          role="alert"
          message={t('bots.remoteSettings.loadFailed')}
          actions={
            <Button variant="secondary" size="sm" onClick={retry}>
              {t('bots.retry')}
            </Button>
          }
        />
      ) : !hasAnyChannels ? (
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-5 text-center">
          <Radio size={18} className="mx-auto mb-2 text-[var(--text-tertiary)]" aria-hidden />
          <p className="text-13 font-medium text-[var(--text-primary)]">
            {t('bots.workspace.channelsEmptyTitle')}
          </p>
          <p className="mt-1 text-12 leading-[1.55] text-[var(--text-tertiary)]">
            {t('bots.workspace.channelsEmptyHint')}
          </p>
          {!isSidebarWindow() ? (
            <button
              type="button"
              onClick={onOpenSettings}
              className="mt-3 inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-3 text-12 font-medium text-[var(--text-primary)] transition-colors hover:bg-[var(--surface-hover)]"
            >
              <Plus size={13} aria-hidden />
              <span>{t('bots.workspace.connectChannel')}</span>
            </button>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-2">
          {failed ? (
            <ErrorNotice
              role="alert"
              message={t('bots.remoteSettings.loadFailed')}
              actions={
                <Button variant="secondary" size="sm" onClick={retry}>
                  {t('bots.retry')}
                </Button>
              }
            />
          ) : null}
          {connections.map((conn) => {
            const connected = conn.status.kind === 'connected';
            const connecting = conn.status.kind === 'connecting';
            const errored = conn.status.kind === 'error' || conn.status.kind === 'conflict';
            const name = channelPlatformName(conn, t);
            const subtitle = conn.identity.username || null;
            return (
              <div
                key={conn.id}
                className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2.5"
              >
                <div className="flex items-center gap-2.5">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center">
                    {connected ? (
                      <span className="h-2 w-2 rounded-full bg-[var(--status-ready)]" aria-hidden />
                    ) : errored ? (
                      <AttentionDot tone="error" />
                    ) : connecting ? (
                      <Spinner size={12} className="text-[var(--text-tertiary)]" aria-hidden />
                    ) : (
                      <span className="h-2 w-2 rounded-full bg-[var(--text-disabled)]" aria-hidden />
                    )}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-13 font-medium leading-[1.45] text-[var(--text-primary)]">
                      {name}
                    </div>
                    {subtitle ? (
                      <div className="truncate text-11 leading-[1.45] text-[var(--text-tertiary)]">
                        {subtitle}
                      </div>
                    ) : null}
                  </div>
                  <span className="shrink-0 text-11 text-[var(--text-secondary)]">
                    {connected
                      ? t('bots.glance.online')
                      : errored
                        ? t('bots.collab.status.failed')
                        : t('bots.glance.offline')}
                  </span>
                </div>
                {conn.botContextId && lanesSupported ? (
                  <ConnectionLanes
                    api={imApi}
                    connectionId={conn.id}
                    botName={botName}
                    platform={name}
                    deviceId={target?.deviceId}
                    defaultExpanded
                    onLanesSettled={handleLanesSettled}
                  />
                ) : null}
              </div>
            );
          })}
          {pluginConnections.map((connection) => {
            const plugin = installedPlugins.find((item) => installedGhostStoragePart(item) === connection.pluginId);
            const name = plugin ? imEntrancePluginName(plugin) : connection.name;
            return (
              <div
                key={`plugin:${connection.id}`}
                className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2.5"
              >
                <div className="flex items-center gap-2.5">
                  <GhostPluginIcon iconId={connection.pluginId} iconName={name} iconDataUrl={plugin?.iconDataUrl} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-13 font-medium leading-[1.45] text-[var(--text-primary)]" title={name}>
                      {name}
                    </div>
                    <BotImPluginConnectionStatus connection={connection} />
                  </div>
                </div>
                {lanesSupported ? (
                  <ConnectionLanes
                    api={imApi}
                    connectionId={connection.id}
                    botName={botName}
                    platform={name}
                    pluginCanonicalSessionId={canonicalSessionId ?? null}
                    defaultExpanded
                    onLanesSettled={handleLanesSettled}
                  />
                ) : null}
              </div>
            );
          })}
          {unmappedChannelGroups.map((group) => {
            const platformLabel = channelNameByKey(group.channel, t);
            const anyRunning = group.items.some((item) => item.isRunning);
            const anyError = group.items.some((item) => item.status === 'error');
            return (
              <div
                key={`channel-group:${group.channel}`}
                data-testid={`bot-glance-channel-group-${group.channel}`}
                className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-3 py-2.5"
              >
                <div className="flex items-center gap-2">
                  {anyError ? (
                    <AttentionDot tone="error" />
                  ) : anyRunning ? (
                    <Spinner size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                  ) : null}
                  <div className="min-w-0 flex-1 truncate text-13 font-medium leading-[1.45] text-[var(--text-primary)]">
                    {platformLabel}
                  </div>
                  <span className="shrink-0 text-11 tabular-nums text-[var(--text-tertiary)]">
                    {group.items.length}
                  </span>
                </div>
                <div className="mt-2 flex flex-col gap-0.5 border-t border-[var(--border-default)] pt-2">
                  {group.items.map((item) => {
                    const title = item.session.title?.trim() || platformLabel;
                    return (
                      <button
                        key={`${item.session.deviceLinkDeviceId ?? ''}:${item.session.id}`}
                        type="button"
                        data-testid="bot-glance-channel-session"
                        onClick={() => onSelectTask?.(item.session.id, item.session.deviceLinkDeviceId ?? null)}
                        className="-mx-2 flex min-h-8 w-[calc(100%+1rem)] items-center gap-2 rounded-lg px-2 py-1 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
                      >
                        <span className="min-w-0 flex-1 truncate text-12 leading-[1.45] text-[var(--text-primary)]" title={title}>
                          {title}
                        </span>
                        {item.isRunning ? (
                          <Spinner size={12} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
                        ) : item.status === 'error' ? (
                          <AttentionDot tone="error" />
                        ) : null}
                        {item.activityAt > 0 ? (
                          <BotRelativeTimestamp
                            timestampAt={item.activityAt}
                            className="shrink-0 text-11 tabular-nums text-[var(--text-tertiary)]"
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function BotPanelMemoryTab({
  botId,
  botName,
  onOpenSettings,
  target,
}: {
  botId: string;
  botName: string;
  onOpenSettings: () => void;
  target?: BotSettingsTarget;
}) {
  const { t } = useTranslation();
  const [query, setQuery] = useState('');
  const [entries, setEntries] = useState<BotMemorySummary[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [detail, setDetail] = useState<BotMemoryDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);

  useEffect(() => {
    let alive = true;
    const api = target ? target.memory : window.electronAPI?.localDb?.bots?.memory;
    if (!api || typeof api.list !== 'function') {
      setLoadFailed(false);
      setEntries([]);
      return;
    }
    const timer = setTimeout(() => {
      void api
        .list(botId, query.trim() || undefined)
        .then((rows) => {
          if (alive) {
            setLoadFailed(false);
            setEntries(rows);
          }
        })
        .catch(() => {
          if (alive) {
            setLoadFailed(true);
            setEntries([]);
          }
        });
    }, query.trim() ? 180 : 0);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [botId, query, target]);

  useEffect(() => {
    if (!selectedFile) {
      setDetail(null);
      return;
    }
    let alive = true;
    const api = target ? target.memory : window.electronAPI?.localDb?.bots?.memory;
    if (!api || typeof api.read !== 'function') return;
    setLoadingDetail(true);
    void api
      .read(botId, selectedFile)
      .then((next) => {
        if (alive) setDetail(next);
      })
      .catch(() => {
        if (alive) setDetail(null);
      })
      .finally(() => {
        if (alive) setLoadingDetail(false);
      });
    return () => {
      alive = false;
    };
  }, [botId, selectedFile, target]);

  return (
    <div
      data-testid="bot-glance-memory-tab"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3.5 py-3"
    >
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-13 font-medium leading-[1.45] text-[var(--text-primary)]">
            {t('bots.memory.title')}
          </h3>
          <p className="text-11 leading-[1.45] text-[var(--text-tertiary)]">
            {t('bots.workspace.memorySubtitle', { name: botName })}
          </p>
        </div>
        {!isSidebarWindow() ? (
          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-full px-2 text-12 text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
          >
            <Settings2 size={13} aria-hidden />
            <span>{t('bots.workspace.manage')}</span>
          </button>
        ) : null}
      </div>

      <div className="mb-3">
        <SearchInput
          value={query}
          onChange={setQuery}
          placeholder={t('bots.workspace.memorySearchPlaceholder')}
        />
      </div>

      {entries === null ? (
        <div className="flex items-center justify-center py-10">
          <Spinner size={16} className="text-[var(--text-tertiary)]" />
        </div>
      ) : loadFailed ? (
        <div className="px-4 py-8 text-center">
          <p className="text-12 text-[var(--text-secondary)]">
            {t('bots.glance.openFailed')}
          </p>
        </div>
      ) : entries.length === 0 ? (
        <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-5 text-center">
          <BookOpen size={18} className="mx-auto mb-2 text-[var(--text-tertiary)]" aria-hidden />
          <p className="text-13 font-medium text-[var(--text-primary)]">
            {t('bots.workspace.memoryEmptyTitle')}
          </p>
          <p className="mt-1 text-12 leading-[1.55] text-[var(--text-tertiary)]">
            {t('bots.workspace.memoryEmptyHint')}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {entries.map((entry) => {
            const expanded = selectedFile === entry.filename;
            return (
              <div
                key={entry.filename}
                className="rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]"
              >
                <button
                  type="button"
                  aria-expanded={expanded}
                  onClick={() => setSelectedFile(expanded ? null : entry.filename)}
                  className="flex w-full items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-[var(--surface-hover)]"
                >
                  {expanded ? (
                    <ChevronDown size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                  ) : (
                    <ChevronRight size={12} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                  )}
                  <span className="min-w-0 flex-1 truncate text-12 font-medium leading-[1.45] text-[var(--text-primary)]">
                    {entry.title || entry.filename}
                  </span>
                  <span className="shrink-0 rounded bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 text-[var(--text-tertiary)]">
                    {entry.type}
                  </span>
                </button>
                {expanded ? (
                  <div className="border-t border-[var(--border-default)] px-3 py-2.5 text-12 leading-[1.55] text-[var(--text-secondary)]">
                    {loadingDetail ? (
                      <Spinner size={13} className="text-[var(--text-tertiary)]" />
                    ) : detail?.body ? (
                      <MarkdownRenderer workingDir="" content={detail.body} />
                    ) : (
                      <p className="text-[var(--text-tertiary)]">{entry.preview}</p>
                    )}
                  </div>
                ) : entry.preview ? (
                  <p className="truncate px-3 pb-2 pl-7 text-11 leading-[1.45] text-[var(--text-tertiary)]">
                    {entry.preview}
                  </p>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function OutputPrItem({ pr }: { pr: SessionPrRef }) {
  const { statuses, successfulStatuses } = usePrStatuses(pr.sessionId);
  const result = statuses.get(prStatusKey(pr));
  const status = result?.ok ? result : successfulStatuses.get(prStatusKey(pr));
  const kind = status?.ok ? status.status : null;
  const Icon = kind ? PR_STATUS_ICON[kind] : GitPullRequest;
  const title = (status?.ok ? status.title?.trim() : undefined) || `${pr.owner}/${pr.repo}`;
  return (
    <button
      type="button"
      data-testid="bot-glance-panel-pr"
      onClick={() => void window.electronAPI.openExternal(sessionPrUrl(pr))}
      className="flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
    >
      <span className="flex h-4 w-4 shrink-0 items-center justify-center">
        <Icon
          size={14}
          aria-hidden
          style={{ color: prStatusColor(kind, status?.ok ? status.conflicts : null) }}
        />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-13 leading-[1.45] text-[var(--text-primary)]">
          {title}
        </span>
        <span className="block truncate font-mono text-11 leading-[1.4] text-[var(--text-tertiary)]">
          {pr.owner}/{pr.repo} {prNumberLabel(pr)}
        </span>
      </span>
    </button>
  );
}

export function BotPanelOutputsTab({
  prs,
  files,
  onOpenFile,
  onOpenTask,
}: {
  prs: readonly SessionPrRef[];
  files: readonly BotWorkspaceOutputFile[];
  onOpenFile: (file: BotWorkspaceOutputFile) => void;
  onOpenTask: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const isEmpty = prs.length === 0 && files.length === 0;

  return (
    <div
      data-testid="bot-glance-outputs-tab"
      className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 py-3"
    >
      {isEmpty ? (
        <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
          <p className="text-13 font-medium text-[var(--text-secondary)]">
            {t('bots.workspace.outputsEmptyTitle')}
          </p>
          <p className="mt-1 text-12 leading-[1.55] text-[var(--text-tertiary)]">
            {t('bots.workspace.outputsEmptyHint')}
          </p>
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          {prs.length > 0 ? (
            <section className="flex flex-col gap-0.5">
              <h3 className="px-2 pb-1 text-12 font-medium tabular-nums text-[var(--text-tertiary)]">
                PR · {prs.length}
              </h3>
              {prs.map((pr) => (
                <OutputPrItem key={prStatusKey(pr)} pr={pr} />
              ))}
            </section>
          ) : null}

          {files.length > 0 ? (
            <section className="flex flex-col gap-0.5">
              <h3 className="px-2 pb-1 text-12 font-medium text-[var(--text-tertiary)]">
                {t('bots.glance.outputs')} · {files.length}
              </h3>
              {files.map((file) => (
                <div
                  key={file.key}
                  className="flex min-h-9 items-center gap-2 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--surface-hover)]"
                >
                  <button
                    type="button"
                    data-testid="bot-glance-panel-file"
                    onClick={() => onOpenFile(file)}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                  >
                    <span className="flex h-4 w-4 shrink-0 items-center justify-center">
                      <FileTypeIcon name={file.name} />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-13 leading-[1.45] text-[var(--text-primary)]">
                        {file.name}
                      </span>
                      {file.taskTitle ? (
                        <span className="block truncate text-11 leading-[1.4] text-[var(--text-tertiary)]">
                          {file.taskTitle}
                        </span>
                      ) : null}
                    </span>
                  </button>
                  {file.childSessionId ? (
                    <button
                      type="button"
                      onClick={() => onOpenTask(file.childSessionId!)}
                      className="shrink-0 rounded-full px-1.5 py-0.5 text-11 text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]"
                    >
                      {t('bots.collab.viewResult')}
                    </button>
                  ) : null}
                </div>
              ))}
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}
