import { standardSessionRoute } from '@/lib/orcaSessionIdentity';

import { HookConnectionsSection } from '@/components/settings/HookConnectionsSection';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Archive, Briefcase, ChevronRight, ChevronUp, Gamepad2, MessageSquare, Plus, Send, Zap, type LucideIcon } from 'lucide-react';
import { useNavigate } from 'react-router-dom';

import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Spinner } from '@/components/ui/spinner';
import { DiscordChannelAccessSection } from '@/components/settings/DiscordChannelAccessSection';
import { FeishuBotQrConfig } from '@/components/settings/FeishuBotQrConfig';
import { FeishuCardSetupLinks } from '@/components/settings/FeishuCardSetupLinks';
import { imEntrancePluginName, imEntrancePluginSettingsRoute, isImEntrancePlugin } from '@/components/settings/ImPluginEntrances';
import { WecomBotQrConfig } from '@/components/settings/WecomBotQrConfig';
import { WechatBotSection } from '@/components/settings/WechatBotSection';
import { GhostPluginIcon } from '@/features/plugin/GhostPluginIcon';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { type FeishuBotRegistrationTransport } from '@/hooks/useFeishuBotRegistration';
import { type WecomBotRegistrationTransport } from '@/hooks/useWecomBotRegistration';
import { formatRelative } from '@/hooks/useRelativeTime';
import { extractIpcError } from '@/utils/ipcError';
import type {
  BotImAdoptablePersonalBot,
  BotImChannel,
  BotIMessageConfig,
  BotImConnectionAddInput,
  BotImConnectionGroup,
  BotImConnectionLane,
  BotImConnectionListPayload,
  BotImConnectionView,
  BotImPluginConnectionView,
  BotImFeishuService,
  BotImGroupActivationMode,
} from '../../../shared/botImConnection';
import { BOT_IM_CONNECT_TIMEOUT_REASON } from '../../../shared/botImConnection';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import type { InstalledGhost } from '../../../shared/ghost';
import { BotImPluginBindDialog } from './BotImPluginBindDialog';
import { BotImPluginConnectionStatus } from './BotImPluginConnectionStatus';
import { useBotTranslation } from './botPronounContext';
import { useBotSettingsTarget } from './useBotSettingsTarget';
import { RemoteOfficialXCard } from './RemoteOfficialXCard';
import type { BotProfile } from './botStore';
import {
  addBotImConnection,
  archiveBotImConnectionLane,
  botImConnectionLaneArchiveSupported,
  adoptPersonalBot,
  botImConnectionDiscordChannelsSupported,
  botImConnectionGroupsSupported,
  discordChannelAccessSourceFor,
  botImConnectionLanesSupported,
  botImPluginBindingSupported,
  listBotImConnectionGroups,
  listBotImConnectionLanes,
  listAdoptablePersonalBots,
  maskBotImContextId,
  removeBotImConnection,
  resetBotImConnectionLane,
  setBotImConnectionGroupActivation,
  useBotImConnections,
  type BotImConnectionApi,
} from './botImConnectionClient';

const BOT_TOKEN_PATTERN = /^\d+:[A-Za-z0-9_-]{20,}$/;
const OWNER_USER_ID_PATTERN = /^\d{4,20}$/;
const DISCORD_OWNER_ID_PATTERN = /^\d{17,20}$/;

const CHANNEL_ICON: Record<BotImChannel, LucideIcon> = {
  telegram: Send,
  feishu: MessageSquare,
  wecom: Briefcase,
  dingtalk: Zap,
  discord: Gamepad2,
  imessage: MessageSquare,
};

function ChannelIcon({ channel }: { channel: BotImChannel }) {
  const Icon = CHANNEL_ICON[channel] ?? MessageSquare;
  return <Icon size={18} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />;
}

type StatusTone = 'connected' | 'pending' | 'off' | 'error';

function statusPresentation(status: BotImConnectionView['status']): { key: string; tone: StatusTone; detail?: string } {
  switch (status.kind) {
    case 'connected':
      return { key: 'connected', tone: 'connected' };
    case 'connecting':
      return { key: 'connecting', tone: 'pending' };
    case 'offline':
      return { key: 'offline', tone: 'off' };
    case 'conflict':
      return { key: 'conflict', tone: 'error' };
    case 'error':
      return { key: 'error', tone: 'error', detail: status.reason };
    default:
      return { key: 'idle', tone: 'off' };
  }
}

const STATUS_DOT: Record<StatusTone, string> = {
  connected: 'var(--settings-badge-connected)',
  pending: 'var(--settings-badge-needs-config)',
  off: 'var(--settings-badge-needs-config)',
  error: 'var(--error-fg)',
};
const STATUS_TEXT: Record<StatusTone, string> = {
  connected: 'var(--settings-badge-connected-text)',
  pending: 'var(--text-tertiary)',
  off: 'var(--text-tertiary)',
  error: 'var(--error-fg)',
};

export function BotChannelsPage({ bot }: { bot: BotProfile }) {
  const { t } = useBotTranslation();
  const navigate = useNavigate();
  const target = useBotSettingsTarget();
  const { im, wechat, x: remoteX } = target.channels;
  const pluginBindingSupported = target.kind === 'local' && botImPluginBindingSupported(im);
  const installedPlugins = useInstalledGhosts(pluginBindingSupported);
  const { payload, loading, apply } = useBotImConnections(im, target, installedPlugins);
  const pluginConnections = target.kind === 'local' ? (payload?.pluginConnections ?? []).filter((item) => item.botId === bot.id) : [];
  const pluginRoster = installedPlugins.map((plugin) => ({ id: installedGhostStoragePart(plugin), plugin }));
  const candidates = pluginBindingSupported
    ? pluginRoster.filter(({ id, plugin }) => isImEntrancePlugin(plugin) && !pluginConnections.some((item) => item.pluginId === id))
    : [];
  const { confirm } = useConfirmDialog();
  const [adding, setAdding] = useState(false);
  const [bindingPlugin, setBindingPlugin] = useState<{
    botId: string;
    id: string;
    name: string;
    editing?: BotImPluginConnectionView;
  } | null>(null);
  const [editing, setEditing] = useState<{ id: string; config: BotIMessageConfig } | null>(null);
  const [groupVersions, setGroupVersions] = useState<Record<string, number>>({});
  const [loadingEdit, setLoadingEdit] = useState<string | null>(null);
  const edit = async (id: string) => {
    if (!im?.getIMessageConfig || loadingEdit) return;
    setLoadingEdit(id);
    try { setEditing({ id, config: await im.getIMessageConfig({ id }) }); }
    catch { toast.error(t('bots.channels.edit.loadFailed')); }
    finally { setLoadingEdit(null); }
  };
  const [wechatExpanded, setWechatExpanded] = useState(false);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const removing = useRef(false);

  const mine = (payload?.connections ?? []).filter((item) => item.botId === bot.id);

  const platformName = (view: Pick<BotImConnectionView, 'channel' | 'service'>) =>
    view.channel === 'feishu'
      ? t(view.service === 'lark' ? 'bots.channels.platform.lark' : 'bots.channels.platform.feishu')
      : t(`bots.channels.platform.${view.channel}`);
  const identityLabel = (view: BotImConnectionView) => {
    if (view.channel === 'telegram') {
      return view.identity.username ? `@${view.identity.username}` : (view.botContextId ?? '');
    }
    if (view.channel === 'discord' && view.identity.username) return view.identity.username;
    return view.botContextId ? maskBotImContextId(view.botContextId) : '';
  };

  const remove = async (id: string, platform: string, plugin = false) => {
    if (removing.current) return;
    removing.current = true;
    try {
      const ok = await confirm({
        title: t('bots.channels.removeConfirm.title', { platform }),
        description: t(plugin ? 'bots.channels.plugin.removeDescription' : 'bots.channels.removeConfirm.description', { name: bot.name }),
        confirmText: t('bots.channels.removeConfirm.confirm'),
        cancelText: t('bots.channels.removeConfirm.cancel'),
        confirmVariant: 'destructive',
      });
      if (!ok) return;
      setRemovingId(id);
      apply(await removeBotImConnection(im, id));
    } catch {
      await confirm({
        title: t('bots.channels.removeConfirm.failed'),
        confirmText: t('bots.channels.removeConfirm.ok'),
        showCancel: false,
      });
    } finally {
      removing.current = false;
      setRemovingId(null);
    }
  };

  return (
    <section className="flex flex-col gap-4 pt-3" aria-label={t('bots.channels.title')}>
      {target.kind === 'local' ? <HandedOverFromSettings bot={bot} /> : null}
      {remoteX ? <RemoteOfficialXCard bot={bot} api={remoteX} deviceName={target.deviceName ?? ''} /> : null}
      {!remoteX && target.kind === 'local' && typeof window.electronAPI.hookControl?.setXCompanion === 'function' ? <HookConnectionsSection companion={{ id: bot.id, name: bot.name }} /> : null}
      {loading && !payload ? (
        <div className="flex justify-center py-6 text-[var(--text-tertiary)]">
          <Spinner size={16} />
        </div>
      ) : mine.length > 0 || pluginConnections.length > 0 ? (
        <ul className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
          {mine.map((view) => {
            const status = statusPresentation(view.status);
            const identity = identityLabel(view);
            return (
              <li
                key={view.id}
                className="border-b border-[var(--border-default)] px-4 py-3 last:border-b-0"
              >
                <div className="flex min-h-8 items-center gap-3">
                <ChannelIcon channel={view.channel} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-14 text-[var(--text-primary)]">{platformName(view)}</p>
                  <p className="mt-0.5 flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
                    {identity ? (
                      <>
                        <span className="min-w-0 truncate">{identity}</span>
                        <span aria-hidden className="text-[var(--text-tertiary)]">
                          ·
                        </span>
                      </>
                    ) : null}
                    <span
                      className="inline-flex min-w-0 shrink items-center gap-1.5"
                      style={{ color: STATUS_TEXT[status.tone] }}
                      title={status.detail}
                    >
                      <span
                        aria-hidden
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: STATUS_DOT[status.tone] }}
                      />
                      <span className="truncate">
                        {t(`bots.channels.status.${status.key}`)}
                        {status.detail ? ` · ${status.detail}` : ''}
                      </span>
                    </span>
                  </p>
                </div>
                {view.channel === 'imessage' && target.channels.canEnterCredentials && im?.getIMessageConfig && im.updateIMessageConfig ? (
                  <Button type="button" variant="secondary" tone="quiet" size="sm" compact
                    loading={loadingEdit === view.id} disabled={loadingEdit !== null || removingId !== null}
                    onClick={() => void edit(view.id)}>{t('bots.channels.edit.button')}</Button>
                ) : null}
                <Button
                  type="button"
                  variant="secondary"
                  tone="quiet"
                  size="sm"
                  compact
                  loading={removingId === view.id}
                  disabled={removingId !== null && removingId !== view.id}
                  aria-label={t('bots.channels.removeAria', { platform: platformName(view) })}
                  onClick={() => void remove(view.id, platformName(view))}
                >
                  {t('bots.channels.remove')}
                </Button>
                </div>
                {view.channel === 'feishu' && view.service && (
                  <div className="mt-2">
                    <FeishuCardSetupLinks service={view.service} appId={view.status.kind === 'connected' ? view.status.appId : view.botContextId} />
                  </div>
                )}
                {view.health?.automationDenied && (
                  <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">{t('bots.channels.add.imessage.automationDenied')}</p>
                )}
                {view.health && view.health.uncertainInputs + view.health.uncertainSends > 0 ? (
                  <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">{t('bots.channels.add.imessage.uncertain', {
                    count: view.health.uncertainInputs + view.health.uncertainSends,
                  })}</p>
                ) : null}
                {(view.channel === 'telegram' || view.channel === 'imessage') && view.botContextId && botImConnectionGroupsSupported(im) ? (
                  <ConnectionGroups api={im} connectionId={view.id} botName={bot.name} refreshVersion={groupVersions[view.id] ?? 0} />
                ) : null}
                {view.channel === 'discord' && im && botImConnectionDiscordChannelsSupported(im) ? (
                  <ConnectionDiscordChannels api={im} connectionId={view.id} botName={bot.name} deviceId={target.deviceId} />
                ) : null}
                {view.botContextId && botImConnectionLanesSupported(im) ? (
                  <ConnectionLanes api={im} connectionId={view.id} botName={bot.name}
                    platform={platformName(view)} deviceId={target.deviceId} />
                ) : null}
              </li>
            );
          })}
          {pluginConnections.map((view) => {
            const plugin = pluginRoster.find(({ id }) => id === view.pluginId)?.plugin;
            const name = plugin ? imEntrancePluginName(plugin) : view.name;
            return (
              <li key={`plugin:${view.id}`} className="border-b border-[var(--border-default)] px-4 py-3 last:border-b-0">
                <div className="flex min-h-8 flex-wrap items-center gap-2.5">
                  <div className="flex min-w-0 flex-[1_1_140px] items-center gap-3">
                    <GhostPluginIcon iconId={view.pluginId} iconName={name} iconDataUrl={plugin?.iconDataUrl} size="sm" />
                    <div className="min-w-0">
                      <p className="truncate text-14 text-[var(--text-primary)]" title={name}>{name}</p>
                      <BotImPluginConnectionStatus connection={view} />
                      <p className="text-12 text-[var(--text-secondary)]">
                        {t(view.ownerSenderId && view.ownerRouteKey
                          ? 'bots.channels.plugin.privateChatConfigured' : 'bots.channels.plugin.privateChatUnconfigured')}
                      </p>
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {view.availability === 'enabled' && pluginBindingSupported ? (
                      <Button type="button" variant="secondary" tone="quiet" size="sm" compact
                        aria-label={t('bots.channels.plugin.edit.title', { platform: name })}
                        onClick={() => setBindingPlugin({ botId: bot.id, id: view.pluginId, name, editing: view })}>
                        {t('bots.channels.edit.button')}
                      </Button>
                    ) : null}
                    <Button type="button" variant="secondary" tone="quiet" size="sm" compact
                      onClick={() => navigate(view.availability === 'uninstalled' ? '/plugins' : imEntrancePluginSettingsRoute(view.pluginId))}>
                      {t(view.availability === 'uninstalled' ? 'bots.channels.plugin.find' : 'bots.channels.plugin.settings')}
                    </Button>
                    <Button type="button" variant="secondary" tone="quiet" size="sm" compact
                      loading={removingId === view.id} disabled={removingId !== null && removingId !== view.id}
                      aria-label={t('bots.channels.removeAria', { platform: name })}
                      onClick={() => void remove(view.id, name, true)}>
                      {t('bots.channels.remove')}
                    </Button>
                  </div>
                </div>
                {botImConnectionLanesSupported(im) ? (
                  <ConnectionLanes api={im} connectionId={view.id} botName={bot.name} platform={name}
                    pluginCanonicalSessionId={bot.canonicalSessionId ?? null} />
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="px-1 text-13 leading-[1.5] text-[var(--text-secondary)]">
          {t('bots.channels.empty', { name: bot.name })}
        </p>
      )}
      <div>
        <Button type="button" variant="secondary" size="md" onClick={() => setAdding(true)}>
          <Plus size={14} aria-hidden />
          {t('bots.channels.add.button')}
        </Button>
      </div>
      {wechat ? (
        <WechatBotSection companion={{ id: bot.id, name: bot.name }} expanded={wechatExpanded}
          host={{ name: target.deviceName ?? '', api: wechat }}
          onToggle={() => setWechatExpanded((expanded) => !expanded)} />
      ) : target.kind === 'local' && typeof window.electronAPI.wechatBot?.setCompanion === 'function' ? (
        <WechatBotSection companion={{ id: bot.id, name: bot.name }} expanded={wechatExpanded}
          onToggle={() => setWechatExpanded((expanded) => !expanded)} />
      ) : null}
      <p className="px-1 text-12 leading-[1.5] text-[var(--text-tertiary)]">
        {t('bots.channels.externalNote', { name: bot.name })}
      </p>
      <p className="px-1 text-12 leading-[1.5] text-[var(--text-tertiary)]">
        {t('bots.channels.sharedMemoryNote', { name: bot.name })}
      </p>
      {editing ? (
        <BotChannelAddDialog bot={bot} api={im} editing={editing} onApplied={(next) => {
          apply(next);
          setGroupVersions((versions) => ({ ...versions, [editing.id]: (versions[editing.id] ?? 0) + 1 }));
        }}
          onOpenChange={(open) => { if (!open) setEditing(null); }} />
      ) : null}
      {adding ? (
        <BotChannelAddDialog bot={bot} api={im} remoteName={target.channels.canEnterCredentials ? undefined : target.deviceName}
          candidates={candidates} onChoosePlugin={(id, name) => {
            setAdding(false);
            setBindingPlugin({ botId: bot.id, id, name });
          }}
          onApplied={apply} onOpenChange={setAdding} />
      ) : null}
      {bindingPlugin?.botId === bot.id && pluginBindingSupported ? (
        <BotImPluginBindDialog api={im} botId={bot.id} botName={bot.name} pluginId={bindingPlugin.id} platform={bindingPlugin.name}
          editing={bindingPlugin.editing}
          pairingCandidates={payload?.pluginPairingCandidates?.[bindingPlugin.id]}
          available={bindingPlugin.editing
            ? pluginConnections.some((view) => view.id === bindingPlugin.editing?.id && view.availability === 'enabled')
            : candidates.some(({ id }) => id === bindingPlugin.id)}
          onApplied={apply} onClose={() => setBindingPlugin(null)} />
      ) : null}
    </section>
  );
}

function HandedOverFromSettings({ bot }: { bot: BotProfile }) {
  const { t } = useBotTranslation();
  const navigate = useNavigate();
  const [handover, setHandover] = useState<{
    botId: string;
    apps: string[];
    ownsPersonalFeishu: boolean;
  }>();
  useEffect(() => {
    let generation = 0;
    const api = window.electronAPI.botImConnection;
    const refresh = async () => {
      const request = ++generation;
      const found = new Set<string>();
      if (typeof api?.getPersonalChannel === 'function') {
        const states = await Promise.all((['telegram', 'feishu', 'wecom', 'dingtalk', 'discord'] as const)
          .map((channel) => api.getPersonalChannel!({ channel }).catch(() => null)));
        for (const state of states) if (state?.companionBotId === bot.id) found.add(state.channel);
      }
      const ownsPersonalFeishu = found.has('feishu');
      try {
        const { hook } = await window.electronAPI.hookControl!.get();
        if (hook.companionBotId === bot.id) found.add('slack');
        for (const provider of ['telegram', 'feishu', 'discord'] as const) {
          if (hook[provider]?.companionBotId === bot.id) found.add(provider);
        }
      } catch { }
      if (request === generation) setHandover({ botId: bot.id, apps: [...found], ownsPersonalFeishu });
    };
    void refresh();
    const offPersonal = api?.onPersonalChannelChanged?.(() => void refresh());
    const offOfficial = window.electronAPI.hookControl?.onStatusChanged?.(() => void refresh());
    return () => { generation++; offPersonal?.(); offOfficial?.(); };
  }, [bot.id]);
  if (handover?.botId !== bot.id || handover.apps.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3">
      <div className="min-w-0 flex-[1_1_240px]">
        <p className="text-13 leading-[1.5] text-[var(--text-primary)]">
          {t('bots.channels.handedOver', {
            name: bot.name,
            apps: handover.apps.map((app) => t(`settings.imBot.apps.${app}`)).join(t('bots.channels.handedOverSeparator')),
          })}
        </p>
        <p className="mt-0.5 text-12 leading-[1.5] text-[var(--text-secondary)]">
          {t('bots.channels.handedOverHint', { name: bot.name })}
        </p>
      </div>
      <Button type="button" variant="secondary" size="sm" onClick={() => navigate('/settings?tab=im-bot')}>
        {t('bots.channels.manageInSettings')}
      </Button>
      {handover.ownsPersonalFeishu && <HandedOverFeishuSetup key={bot.id} />}
    </div>
  );
}

function HandedOverFeishuSetup() {
  const [app, setApp] = useState<{ appId: string | null; service: BotImFeishuService }>();
  useEffect(() => {
    const api = window.electronAPI.feishuBot;
    const coalesce = createCoalescedRefresh<void>();
    let generation = 0;
    const refresh = () => {
      const request = ++generation;
      void coalesce(async () => {
        if (request !== generation) return;
        const state = await api?.getState?.().catch(() => null);
        if (request !== generation) return;
        setApp(state?.hasSecret && (state.service === 'feishu' || state.service === 'lark')
          ? { appId: state.appId, service: state.service }
          : undefined);
      });
    };
    const off = api?.onStatusChange?.(refresh);
    refresh();
    return () => { generation++; off?.(); };
  }, []);
  if (!app) return null;
  return <div className="w-full"><FeishuCardSetupLinks {...app} /></div>;
}

function ConnectionGroups({ api, connectionId, botName, refreshVersion }: { api: BotImConnectionApi | null; connectionId: string; botName: string; refreshVersion: number }) {
  const { t } = useBotTranslation();
  const [groups, setGroups] = useState<BotImConnectionGroup[] | null>(null);
  const [error, setError] = useState<'load' | 'save' | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const latest = useRef(0);
  const apiRef = useRef(api);
  apiRef.current = api;

  useEffect(() => {
    let cancelled = false;
    setError(null);
    void listBotImConnectionGroups(apiRef.current, connectionId)
      .then((payload) => {
        if (!cancelled) setGroups(payload.groups);
      })
      .catch(() => {
        if (!cancelled) setError('load');
      });
    return () => {
      cancelled = true;
    };
  }, [connectionId, reloadToken, refreshVersion]);

  const setMode = useCallback(
    (chatId: string, mode: BotImGroupActivationMode) => {
      const revision = ++latest.current;
      setGroups((current) =>
        current ? current.map((g) => (g.chatId === chatId ? { ...g, activation: mode } : g)) : current,
      );
      setError(null);
      void setBotImConnectionGroupActivation(apiRef.current, connectionId, chatId, mode)
        .then((payload) => {
          if (revision === latest.current) setGroups(payload.groups);
        })
        .catch(() => {
          if (revision !== latest.current) return;
          setError('save');
          void listBotImConnectionGroups(apiRef.current, connectionId)
            .then((payload) => {
              if (revision === latest.current) setGroups(payload.groups);
            })
            .catch(() => undefined);
        });
    },
    [connectionId],
  );

  if (groups === null && error !== 'load') return null;
  if (groups !== null && groups.length === 0 && error === null) return null;
  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
      <div className="text-12 font-medium text-[var(--text-primary)]">{t('bots.channels.groups.title')}</div>
      <p className="text-11 leading-[1.5] text-[var(--text-tertiary)]">
        {t('bots.channels.groups.hint', { name: botName })}
      </p>
      {error !== null ? (
        <p className="flex items-center gap-2 text-12 text-[var(--text-danger)]">
          <span>{t(error === 'load' ? 'bots.channels.groups.loadFailed' : 'bots.channels.groups.saveFailed')}</span>
          <button
            type="button"
            className="underline-offset-2 hover:underline"
            onClick={() => setReloadToken((value) => value + 1)}
          >
            {t('bots.channels.groups.retry')}
          </button>
        </p>
      ) : null}
      {(groups ?? []).map((group) => (
        <div key={group.chatId} className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="truncate text-12 text-[var(--text-primary)]">{group.chatName || group.chatId}</div>
            <div className="text-11 text-[var(--text-tertiary)]">{group.chatId}</div>
          </div>
          <SegmentedControl
            aria-label={`${group.chatName || group.chatId} · ${t('bots.channels.groups.title')}`}
            value={group.activation}
            onValueChange={(mode) => setMode(group.chatId, mode)}
            optionClassName="text-11"
            options={(['mention', 'always'] as const).map((mode) => ({
              value: mode,
              label: t(`bots.channels.groups.mode.${mode}`),
            }))}
          />
        </div>
      ))}
    </div>
  );
}

function ConnectionDiscordChannels({ api, connectionId, botName, deviceId }: {
  api: BotImConnectionApi; connectionId: string; botName: string; deviceId: string | null | undefined;
}) {
  const source = useMemo(() => discordChannelAccessSourceFor(api, connectionId), [api, connectionId]);
  return (
    <DiscordChannelAccessSection
      connected
      source={source}
      sourceKey={`${deviceId ?? 'local'}:${connectionId}`}
      members={{ botName }}
    />
  );
}

const LANES_REFRESH_MS = 20_000;

const LANE_KIND_KEY: Record<BotImConnectionLane['kind'], string> = {
  'owner-dm': 'ownerDm',
  group: 'group',
  topic: 'topic',
  'guest-dm': 'guestDm',
};

export function ConnectionLanes({ api, connectionId, botName, platform, deviceId, pluginCanonicalSessionId, defaultExpanded = false }: {
  api: BotImConnectionApi | null; connectionId: string; botName: string; platform: string;
  deviceId?: string;
  pluginCanonicalSessionId?: string | null;
  defaultExpanded?: boolean;
}) {
  const { t } = useBotTranslation();
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const contentId = useId();
  const [archivePendingId, setArchivePendingId] = useState<string | null>(null);
  const archiveConfirmRef = useRef<HTMLButtonElement>(null);
  const [lanes, setLanes] = useState<BotImConnectionLane[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [resettingId, setResettingId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ tone: 'done' | 'failed'; text: string } | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const mutatingRef = useRef(false);
  const loadGeneration = useRef(0);
  const apiRef = useRef(api);
  apiRef.current = api;

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      const generation = loadGeneration.current;
      void listBotImConnectionLanes(apiRef.current, connectionId)
        .then((payload) => {
          if (cancelled || generation !== loadGeneration.current || mutatingRef.current) return;
          setLanes(payload.lanes);
          setLoadFailed(false);
          setNow(Date.now());
        })
        .catch(() => {
          if (!cancelled && generation === loadGeneration.current && !mutatingRef.current) setLoadFailed(true);
        });
    };
    load();
    const timer = setInterval(() => {
      if (!document.hidden && !mutatingRef.current) load();
    }, LANES_REFRESH_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [connectionId, reloadToken]);

  useEffect(() => {
    if (!archivePendingId) return;
    if (!expanded) {
      setArchivePendingId(null);
      return;
    }
    const dismiss = () => setArchivePendingId(null);
    const timer = setTimeout(dismiss, 4000);
    const onMouseDown = (event: MouseEvent) => {
      if (event.target instanceof Node && archiveConfirmRef.current?.contains(event.target)) return;
      dismiss();
    };
    document.addEventListener('mousedown', onMouseDown, true);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('mousedown', onMouseDown, true);
    };
  }, [archivePendingId, expanded]);

  const laneName = (lane: BotImConnectionLane) =>
    lane.kind === 'owner-dm' ? t('bots.channels.lanes.ownerName') : lane.name || lane.chatId || '';

  const mutate = async (lane: BotImConnectionLane, action: 'reset' | 'archive') => {
    if (mutatingRef.current) return;
    mutatingRef.current = true;
    loadGeneration.current += 1;
    const name = laneName(lane);
    const previousLanes = lanes;
    try {
      if (action === 'reset') {
        const ok = await confirm({
          title: t('bots.channels.lanes.resetConfirm.title', { lane: name }),
          description: t(
              lane.kind === 'owner-dm' && (pluginCanonicalSessionId === undefined || lane.sessionId === pluginCanonicalSessionId)
              ? 'bots.channels.lanes.resetConfirm.ownerDescription'
              : 'bots.channels.lanes.resetConfirm.description',
            { name: botName },
          ),
          confirmText: t('bots.channels.lanes.resetConfirm.confirm'),
          cancelText: t('bots.channels.lanes.resetConfirm.cancel'),
        });
        if (!ok) return;
      }
      if (action === 'reset') setResettingId(lane.sessionId);
      else {
        setArchivePendingId(null);
        setArchivingId(lane.sessionId);
        setLanes((current) => current?.filter((row) => row.sessionId !== lane.sessionId) ?? null);
      }
      setNotice(null);
      const payload = await (action === 'reset' ? resetBotImConnectionLane : archiveBotImConnectionLane)(apiRef.current, connectionId, lane.sessionId);
      setLanes(payload.lanes);
      setNow(Date.now());
      if (action === 'reset') setNotice({ tone: 'done', text: t('bots.channels.lanes.resetDone', { lane: name }) });
    } catch {
      if (action === 'archive') {
        setLanes(previousLanes);
        toast.error(t('bots.channels.lanes.archiveFailed'));
      } else setNotice({ tone: 'failed', text: t('bots.channels.lanes.resetFailed') });
      setReloadToken((value) => value + 1);
    } finally {
      mutatingRef.current = false;
      setResettingId(null);
      setArchivingId(null);
    }
  };

  if (lanes === null && !loadFailed) return null;
  const others = (lanes ?? []).filter((lane) => lane.kind !== 'owner-dm');
  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
      <div className="flex items-center justify-between text-12 font-medium text-[var(--text-primary)]">
        <span>{t('bots.channels.lanes.title', { platform })}</span>
        <ChromeIconButton
          className="-my-[5px] shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          aria-label={t(expanded ? 'bots.channels.lanes.collapse' : 'bots.channels.lanes.expand', { platform })}
          aria-expanded={expanded}
          aria-controls={contentId}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? <ChevronUp size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
        </ChromeIconButton>
      </div>
      <Collapse open={expanded} id={contentId} inert={!expanded} innerClassName="flex flex-col gap-2">
      <p className="text-11 leading-[1.5] text-[var(--text-tertiary)]">
        {t('bots.channels.lanes.hint', { name: botName })}
      </p>
      {loadFailed ? (
        <p className="flex items-center gap-2 text-12 text-[var(--text-danger)]">
          <span>{t('bots.channels.lanes.loadFailed')}</span>
          <button
            type="button"
            className="underline-offset-2 hover:underline"
            onClick={() => setReloadToken((value) => value + 1)}
          >
            {t('bots.channels.groups.retry')}
          </button>
        </p>
      ) : null}
      {(lanes ?? []).map((lane) => {
        const name = laneName(lane);
        const canonicalPluginLane = lane.sessionId === pluginCanonicalSessionId;
        const laneKind = lane.kind === 'owner-dm' && pluginCanonicalSessionId !== undefined && !canonicalPluginLane
          ? 'guest-dm' : lane.kind;
        const meta = [
          lane.kind === 'topic' && lane.threadId
            ? `${t('bots.channels.lanes.kind.topic')} ${lane.threadId.slice(-6)}`
            : t(`bots.channels.lanes.kind.${LANE_KIND_KEY[laneKind]}`),
          lane.state === 'running'
            ? t('bots.channels.lanes.state.running')
            : lane.state === 'failed'
              ? t('bots.channels.lanes.state.failed')
              : null,
          lane.lastActivityAt !== null
            ? formatRelative(lane.lastActivityAt, Math.max(now, lane.lastActivityAt), t)
            : t('bots.channels.lanes.noActivity'),
          lane.lastActivityAt !== null
            ? t('bots.channels.lanes.messageCount', { count: lane.contextMessageCount })
            : null,
        ].filter((part): part is string => !!part);
        return (
          <div key={lane.sessionId} className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => navigate(standardSessionRoute(lane.sessionId, deviceId))}
              className="min-w-0 flex-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
            >
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="min-w-0 truncate text-12 text-[var(--text-primary)]" title={name}>
                    {name}
                  </span>
                  {lane.state === 'running' ? (
                    <Spinner size={12} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
                  ) : lane.state === 'failed' ? (
                    <AttentionDot tone="error" />
                  ) : null}
                </span>
                <span className="block text-11 leading-[1.5] text-[var(--text-tertiary)]">{meta.join(' · ')}</span>
            </button>
            {!canonicalPluginLane ? <div className="flex shrink-0 items-center gap-1">
            {botImConnectionLaneArchiveSupported(api) ? (
              <div className="relative flex h-7 w-7 shrink-0 items-center justify-end">
              {archivePendingId === lane.sessionId ? (
                <Button
                  ref={archiveConfirmRef}
                  type="button"
                  variant="secondary"
                  tone="danger-surface"
                  size="xs"
                  compact
                  className="absolute right-0 top-1/2 w-max min-w-14 -translate-y-1/2 whitespace-nowrap"
                  aria-label={t('ccAgent.sidebar.sessionMenu.archived')}
                  disabled={archivingId !== null || resettingId !== null}
                  onClick={() => void mutate(lane, 'archive')}
                >
                  {t('ccAgent.sidebar.sessionMenu.archived')}
                </Button>
              ) : (
                <ChromeIconButton
                  className="shrink-0 text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                  aria-label={t('bots.channels.lanes.archiveAria', { lane: name })}
                  tooltip={t('ccAgent.sidebar.sessionMenu.archived')}
                  disabled={archivingId !== null || resettingId !== null}
                  onClick={() => setArchivePendingId(lane.sessionId)}
                >
                  <Archive size={14} strokeWidth={2} aria-hidden />
                </ChromeIconButton>
              )}
              </div>
            ) : null}
            <Button
              type="button"
              variant="secondary"
              size="md"
              compact
              loading={resettingId === lane.sessionId}
              disabled={archivingId !== null || (resettingId !== null && resettingId !== lane.sessionId)}
              aria-label={t('bots.channels.lanes.resetAria', { lane: name })}
              onClick={() => void mutate(lane, 'reset')}
            >
              {t('bots.channels.lanes.reset')}
            </Button>
            </div> : null}
          </div>
        );
      })}
      {lanes !== null && others.length === 0 ? (
        <p className="text-11 leading-[1.5] text-[var(--text-tertiary)]">
          {t('bots.channels.lanes.empty', { name: botName })}
        </p>
      ) : null}
      {notice ? (
        <p
          role="status"
          className={cn(
            'text-12 leading-[1.5]',
            notice.tone === 'failed' ? 'text-[var(--text-danger)]' : 'text-[var(--text-secondary)]',
          )}
        >
          {notice.text}
        </p>
      ) : null}
      </Collapse>
    </div>
  );
}

const PLATFORMS: ReadonlyArray<BotImChannel> = ['telegram', 'feishu', 'wecom', 'dingtalk', 'discord', 'imessage'];

function adoptableIdentity(item: BotImAdoptablePersonalBot): string | undefined {
  if (!item.identity) return undefined;
  if (item.channel === 'telegram' || item.channel === 'discord') return item.identity;
  return maskBotImContextId(item.identity);
}

function SourceOption({
  checked,
  disabled,
  title,
  detail,
  onSelect,
}: {
  checked: boolean;
  disabled: boolean;
  title: string;
  detail?: string;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      onClick={onSelect}
      className={cn(
        'flex min-h-11 w-full min-w-0 flex-col items-start justify-center gap-0.5 rounded-xl border px-3 py-2 text-left outline-none transition-colors',
        'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
        'disabled:cursor-not-allowed',
        checked
          ? 'border-[var(--accent-cta-bg-pure)] bg-[var(--model-item-hover)]'
          : 'border-[var(--border-default)] enabled:hover:bg-[var(--model-item-hover)]',
      )}
    >
      <span className={cn('text-13 leading-[1.5]', checked ? 'text-[var(--text-primary)]' : 'text-[var(--text-secondary)]')}>
        {title}
      </span>
      {detail ? (
        <span className="max-w-full truncate text-12 leading-[1.5] text-[var(--text-secondary)]">{detail}</span>
      ) : null}
    </button>
  );
}

function BotChannelAddDialog({
  bot,
  api,
  remoteName,
  editing,
  candidates,
  onChoosePlugin,
  onApplied,
  onOpenChange,
}: {
  bot: BotProfile;
  api: BotImConnectionApi | null;
  remoteName?: string;
  editing?: { id: string; config: BotIMessageConfig };
  candidates?: readonly { id: string; plugin: InstalledGhost }[];
  onChoosePlugin?: (id: string, name: string) => void;
  onApplied: (next: BotImConnectionListPayload) => void;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useBotTranslation();
  const [channel, setChannel] = useState<BotImChannel>(editing ? 'imessage' : 'telegram');
  const [token, setToken] = useState('');
  const [ownerUserId, setOwnerUserId] = useState('');
  const [service, setService] = useState<BotImFeishuService>('feishu');
  const [wecomBotId, setWecomBotId] = useState('');
  const [wecomSecret, setWecomSecret] = useState('');
  const [wecomManual, setWecomManual] = useState(false);
  const [dingtalkAppKey, setDingtalkAppKey] = useState('');
  const [dingtalkAppSecret, setDingtalkAppSecret] = useState('');
  const [discordToken, setDiscordToken] = useState('');
  const [discordOwnerUserId, setDiscordOwnerUserId] = useState('');
  const [imessage, setIMessage] = useState({ serverUrl: editing?.config.serverUrl ?? '', password: '', ownerAddress: editing?.config.ownerAddress ?? '', chatGuids: editing?.config.chatGuids.join(', ') ?? '', listenHost: editing?.config.listenHost ?? '', listenPort: String(editing?.config.listenPort ?? 18747) });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const firstOptionRef = useRef<HTMLButtonElement>(null);
  const [adoptable, setAdoptable] = useState<BotImAdoptablePersonalBot[]>([]);
  const [source, setSource] = useState<'existing' | 'manual'>('existing');
  const existing = adoptable.find((item) => item.channel === channel) ?? null;
  const credentialsHere = remoteName === undefined;
  const useExisting = existing !== null && (source === 'existing' || !credentialsHere);
  const manualFeishu = channel === 'feishu' && credentialsHere && !useExisting;
  const serviceName = t('bots.channels.platform.' + service);

  const apiRef = useRef(api);
  apiRef.current = api;
  const translateRef = useRef(t);
  translateRef.current = t;
  const feishuTransport = useMemo<FeishuBotRegistrationTransport | undefined>(() => {
    if (
      !api ||
      typeof api.feishuRegistrationBegin !== 'function' ||
      typeof api.feishuRegistrationCancel !== 'function' ||
      typeof api.onFeishuRegistrationStatus !== 'function'
    ) {
      return undefined;
    }
    return {
      begin: async (next) => {
        try {
          return await api.feishuRegistrationBegin({ botId: bot.id, service: next });
        } catch (failure) {
          const ipc = extractIpcError(failure);
          if (ipc?.code === 'NOT_FOUND' || (ipc?.message ?? '').includes('BOT_INACTIVE')) {
            throw new Error(
              translateRef.current('bots.channels.add.errors.botUnavailable', { name: bot.name }),
            );
          }
          throw failure;
        }
      },
      cancel: (runId) => api.feishuRegistrationCancel(runId),
      onStatus: (callback) => api.onFeishuRegistrationStatus(callback),
    };
  }, [api, bot.id, bot.name]);
  const wecomTransport = useMemo<WecomBotRegistrationTransport | undefined>(() => {
    const begin = api?.wecomRegistrationBegin;
    const cancel = api?.wecomRegistrationCancel;
    const onStatus = api?.onWecomRegistrationStatus;
    if (
      typeof begin !== 'function' ||
      typeof cancel !== 'function' ||
      typeof onStatus !== 'function'
    ) {
      return undefined;
    }
    return {
      begin: async () => {
        try {
          return await begin({ botId: bot.id });
        } catch (failure) {
          const ipc = extractIpcError(failure);
          if (ipc?.code === 'NOT_FOUND' || (ipc?.message ?? '').includes('BOT_INACTIVE')) {
            throw new Error(
              translateRef.current('bots.channels.add.errors.botUnavailable', { name: bot.name }),
            );
          }
          throw failure;
        }
      },
      cancel: (runId) => cancel(runId),
      onStatus: (callback) => onStatus(callback),
    };
  }, [api, bot.id, bot.name]);
  const wecomQrMode = channel === 'wecom' && credentialsHere && !useExisting && !wecomManual && Boolean(wecomTransport);
  const handleFeishuConnected = useCallback(() => {
    const current = apiRef.current;
    if (!current) return;
    void current
      .list()
      .then((next) => onApplied(next))
      .catch(() => undefined)
      .finally(() => onOpenChange(false));
  }, [onApplied, onOpenChange]);
  const refreshAdoptable = useCallback(() => {
    void listAdoptablePersonalBots(apiRef.current)
      .then((next) => setAdoptable(next.bots))
      .catch(() => setAdoptable([]));
  }, []);
  useEffect(() => { if (!editing) refreshAdoptable(); }, [refreshAdoptable, editing]);

  useEffect(() => {
    setError(null);
    setSource('existing');
    setWecomManual(false);
  }, [channel]);

  const filled = (...values: string[]) => values.every((value) => value.trim().length > 0);
  const canSubmit = useExisting
    ? true
    : !credentialsHere
      ? false
      : channel === 'imessage'
      ? filled(imessage.serverUrl, imessage.ownerAddress, imessage.chatGuids, imessage.listenHost, imessage.listenPort) && (!!editing || filled(imessage.password))
      : channel === 'telegram'
      ? filled(token, ownerUserId)
      : channel === 'feishu'
        ? false
        : channel === 'wecom'
          ? filled(wecomBotId, wecomSecret)
          : channel === 'dingtalk'
            ? filled(dingtalkAppKey, dingtalkAppSecret)
            : filled(discordToken, discordOwnerUserId);

  const buildInput = (): BotImConnectionAddInput | string => {
    switch (channel) {
      case 'imessage': return { botId: bot.id, channel, ...imessage, groupAliases: [bot.name],
        chatGuids: imessage.chatGuids.split(/[,\n]/).map(value => value.trim()).filter(Boolean),
        listenPort: Number(imessage.listenPort) };
      case 'telegram': {
        const trimmedToken = token.trim();
        const trimmedOwner = ownerUserId.trim();
        if (!BOT_TOKEN_PATTERN.test(trimmedToken)) return t('bots.channels.add.errors.invalidToken');
        if (!OWNER_USER_ID_PATTERN.test(trimmedOwner)) return t('bots.channels.add.errors.invalidOwner');
        return { botId: bot.id, channel: 'telegram', token: trimmedToken, ownerUserId: trimmedOwner };
      }
      case 'feishu':
        return t('bots.channels.add.errors.invalidFeishu');
      case 'wecom': {
        const trimmedBotId = wecomBotId.trim();
        const trimmedSecret = wecomSecret.trim();
        if (!trimmedBotId || !trimmedSecret) return t('bots.channels.add.errors.invalidWecom');
        return { botId: bot.id, channel: 'wecom', wecomBotId: trimmedBotId, secret: trimmedSecret };
      }
      case 'dingtalk': {
        const trimmedKey = dingtalkAppKey.trim();
        const trimmedSecret = dingtalkAppSecret.trim();
        if (!trimmedKey || !trimmedSecret) return t('bots.channels.add.errors.invalidDingtalk');
        return { botId: bot.id, channel: 'dingtalk', appKey: trimmedKey, appSecret: trimmedSecret };
      }
      case 'discord': {
        const trimmedToken = discordToken.trim();
        const trimmedOwner = discordOwnerUserId.trim();
        if (!trimmedToken || /\s/.test(trimmedToken)) return t('bots.channels.add.errors.invalidDiscordToken');
        if (!DISCORD_OWNER_ID_PATTERN.test(trimmedOwner)) return t('bots.channels.add.errors.invalidDiscordOwner');
        return { botId: bot.id, channel: 'discord', token: trimmedToken, ownerUserId: trimmedOwner };
      }
    }
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSubmit || busyRef.current) return;
    const input = useExisting ? null : buildInput();
    if (typeof input === 'string') {
      setError(input);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = editing && input?.channel === 'imessage'
        ? await apiRef.current!.updateIMessageConfig!({ id: editing.id, config: input })
        : input ? await addBotImConnection(apiRef.current, input) : await adoptPersonalBot(apiRef.current, { botId: bot.id, channel });
      onApplied(next);
      onOpenChange(false);
    } catch (failure) {
      const ipc = extractIpcError(failure);
      const message = ipc?.message ?? '';
      if (editing) {
        setError(t('bots.channels.edit.failed'));
      } else if (message.includes('PERSONAL_BOT_NOT_CONFIGURED')) {
        refreshAdoptable();
        setError(t('bots.channels.add.errors.personalBotGone'));
      } else if (message.includes('TOKEN_IN_USE') || message.includes('APP_IN_USE')) {
        setError(t('bots.channels.add.errors.conflict'));
      } else if (ipc?.code === 'NOT_FOUND' || message.includes('BOT_INACTIVE')) {
        setError(t('bots.channels.add.errors.botUnavailable', { name: bot.name }));
      } else if (message.includes('CONNECT_FAILED')) {
        const marker = 'CONNECT_FAILED: ';
        const reason = message.slice(message.indexOf(marker) + marker.length).trim();
        setError(reason === BOT_IM_CONNECT_TIMEOUT_REASON
          ? t('bots.channels.add.errors.connectTimedOut')
          : t('bots.channels.add.errors.connectFailed', { reason: reason || '…' }));
      } else {
        setError(t('bots.channels.add.errors.failed'));
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <Dialog.Root open onOpenChange={(open) => !busyRef.current && onOpenChange(open)}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (busyRef.current) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            if (!firstOptionRef.current) return;
            event.preventDefault();
            firstOptionRef.current.focus();
          }}
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(480px,calc(100vw-32px))] flex-col p-4 outline-none"
        >
          <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)}>
            <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">
              {editing ? t('bots.channels.edit.title') : t('bots.channels.add.title', { name: bot.name })}
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-13 leading-[1.5] text-[var(--confirm-desc)]">
              {editing ? t('bots.channels.edit.description') : manualFeishu
                ? t('bots.channels.add.feishu.description', { service: serviceName, name: bot.name })
                : t('bots.channels.add.description')}
            </Dialog.Description>

            {!editing ? <div
              role="radiogroup"
              aria-label={t('bots.channels.add.platformLabel')}
              className="mt-4 grid grid-cols-2 gap-2 min-[400px]:grid-cols-3"
            >
              {PLATFORMS.map((item, index) => {
                const checked = item === channel;
                return (
                  <button
                    key={item}
                    ref={index === 0 ? firstOptionRef : undefined}
                    type="button"
                    role="radio"
                    aria-checked={checked}
                    disabled={busy}
                    onClick={() => setChannel(item)}
                    className={cn(
                      'flex min-h-9 min-w-0 items-center justify-center gap-2 rounded-full border px-3 text-13 outline-none transition-colors',
                      'focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
                      'disabled:cursor-not-allowed',
                      checked
                        ? 'border-[var(--accent-cta-bg-pure)] bg-[var(--model-item-hover)] text-[var(--text-primary)]'
                        : 'border-[var(--border-default)] text-[var(--text-secondary)] enabled:hover:bg-[var(--model-item-hover)]',
                    )}
                  >
                    <ChannelIcon channel={item} />
                    <span className="truncate">{t(`bots.channels.platform.${item}`)}</span>
                  </button>
                );
              })}
            </div> : null}

            <div className="-mx-1 -mb-1 mt-3 flex min-h-48 flex-col gap-3 overflow-x-hidden overflow-y-auto px-1 pb-1 pt-1">
              {candidates?.length && onChoosePlugin ? (
                <section aria-label={t('bots.channels.plugin.platforms')} className="flex flex-col gap-2">
                  <h3 className="text-12 font-medium text-[var(--text-secondary)]">{t('bots.channels.plugin.platforms')}</h3>
                  <div className="grid grid-cols-2 gap-2 min-[400px]:grid-cols-3">
                    {candidates.map(({ id, plugin }) => {
                      const name = imEntrancePluginName(plugin);
                      return (
                        <Button key={id} type="button" variant="secondary" size="sm" disabled={busy}
                          className="min-w-0 justify-start" onClick={() => onChoosePlugin(id, name)}>
                          <GhostPluginIcon iconId={id} iconName={name} iconDataUrl={plugin.iconDataUrl} size="menu" />
                          <span className="truncate" title={name}>{name}</span>
                        </Button>
                      );
                    })}
                  </div>
                </section>
              ) : null}
              {existing ? (
                <div
                  role="radiogroup"
                  aria-label={t('bots.channels.add.source.label')}
                  className="flex flex-col gap-2"
                >
                  <SourceOption
                    checked={useExisting}
                    disabled={busy}
                    title={t('bots.channels.add.source.existing')}
                    detail={adoptableIdentity(existing)}
                    onSelect={() => setSource('existing')}
                  />
                  {credentialsHere ? (
                    <SourceOption
                      checked={!useExisting}
                      disabled={busy}
                      title={channel === 'feishu' ? t('bots.channels.add.source.manualFeishu') : t('bots.channels.add.source.manual')}
                      onSelect={() => setSource('manual')}
                    />
                  ) : null}
                </div>
              ) : null}
              {useExisting ? (
                <p className="px-1 text-12 leading-[1.5] text-[var(--text-secondary)]">
                  {t('bots.channels.add.source.moveNote', { name: bot.name })}
                </p>
              ) : !credentialsHere ? (
                <p className="px-1 text-12 leading-[1.5] text-[var(--text-secondary)]">
                  {t('bots.remoteSettings.finishOnHost', { device: remoteName })}
                </p>
              ) : channel === 'imessage' ? (
                <>
                  <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">{t('bots.channels.add.imessage.hint')}</p>
                  {(Object.keys(imessage) as Array<keyof typeof imessage>).map(key => (
                    <FormField key={key} label={t(`bots.channels.add.imessage.${key}Label`)}>
                      {control => <Input {...control} mono secret={key === 'password'} value={imessage[key]}
                        onChange={value => setIMessage(previous => ({ ...previous, [key]: value }))}
                        placeholder={editing && key === 'password' ? t('bots.channels.edit.keepPassword') : t(`bots.channels.add.imessage.${key}Placeholder`)} autoComplete="off"
                        spellCheck={false} disabled={busy} />}
                    </FormField>
                  ))}
                </>
              ) : channel === 'telegram' ? (
                <>
                  <FormField label={t('bots.channels.add.telegram.tokenLabel')}>
                    {(control) => (
                      <Input
                        {...control}
                        secret
                        mono
                        value={token}
                        onChange={setToken}
                        placeholder={t('bots.channels.add.telegram.tokenPlaceholder')}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={busy}
                      />
                    )}
                  </FormField>
                  <FormField
                    label={t('bots.channels.add.telegram.ownerLabel')}
                    hint={t('bots.channels.add.telegram.ownerHint', { name: bot.name })}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        mono
                        value={ownerUserId}
                        onChange={setOwnerUserId}
                        placeholder={t('bots.channels.add.telegram.ownerPlaceholder')}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={busy}
                      />
                    )}
                  </FormField>
                </>
              ) : channel === 'feishu' ? (
                feishuTransport ? (
                  <FeishuBotQrConfig
                    service={service}
                    setService={setService}
                    transport={feishuTransport}
                    onConnected={handleFeishuConnected}
                  />
                ) : (
                  <p role="alert" className="text-12 text-[var(--error-fg)]">
                    {t('bots.channels.add.errors.failed')}
                  </p>
                )
              ) : channel === 'wecom' ? (
                wecomQrMode ? (
                  <WecomBotQrConfig
                    transport={wecomTransport}
                    onConnected={handleFeishuConnected}
                    onSwitchToManual={() => setWecomManual(true)}
                  />
                ) : (
                  <>
                    <FormField label={t('bots.channels.add.wecom.botIdLabel')}>
                      {(control) => (
                        <Input
                          {...control}
                          mono
                          value={wecomBotId}
                          onChange={setWecomBotId}
                          placeholder={t('bots.channels.add.wecom.botIdPlaceholder')}
                          autoComplete="off"
                          spellCheck={false}
                          disabled={busy}
                        />
                      )}
                    </FormField>
                    <FormField
                      label={t('bots.channels.add.wecom.secretLabel')}
                      hint={t('bots.channels.add.wecom.ownerHint', { name: bot.name })}
                    >
                      {(control) => (
                        <Input
                          {...control}
                          secret
                          mono
                          value={wecomSecret}
                          onChange={setWecomSecret}
                          placeholder={t('bots.channels.add.wecom.secretPlaceholder')}
                          autoComplete="off"
                          spellCheck={false}
                          disabled={busy}
                        />
                      )}
                    </FormField>
                    {wecomTransport ? (
                      <div className="flex justify-center pt-1">
                        <button
                          type="button"
                          onClick={() => setWecomManual(false)}
                          className="cursor-pointer bg-transparent p-0 text-12 font-medium text-[var(--settings-source-link)] underline decoration-[var(--settings-source-link)] decoration-1 underline-offset-2"
                        >
                          {t('settings.wecomBot.qr.switchToQr')}
                        </button>
                      </div>
                    ) : null}
                  </>
                )
              ) : channel === 'dingtalk' ? (
                <>
                  <FormField label={t('bots.channels.add.dingtalk.appKeyLabel')}>
                    {(control) => (
                      <Input
                        {...control}
                        mono
                        value={dingtalkAppKey}
                        onChange={setDingtalkAppKey}
                        placeholder={t('bots.channels.add.dingtalk.appKeyPlaceholder')}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={busy}
                      />
                    )}
                  </FormField>
                  <FormField
                    label={t('bots.channels.add.dingtalk.appSecretLabel')}
                    hint={t('bots.channels.add.dingtalk.ownerHint', { name: bot.name })}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        secret
                        mono
                        value={dingtalkAppSecret}
                        onChange={setDingtalkAppSecret}
                        placeholder={t('bots.channels.add.dingtalk.appSecretPlaceholder')}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={busy}
                      />
                    )}
                  </FormField>
                </>
              ) : (
                <>
                  <FormField label={t('bots.channels.add.discord.tokenLabel')}>
                    {(control) => (
                      <Input
                        {...control}
                        secret
                        mono
                        value={discordToken}
                        onChange={setDiscordToken}
                        placeholder={t('bots.channels.add.discord.tokenPlaceholder')}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={busy}
                      />
                    )}
                  </FormField>
                  <FormField
                    label={t('bots.channels.add.discord.ownerLabel')}
                    hint={t('bots.channels.add.discord.ownerHint', { name: bot.name })}
                  >
                    {(control) => (
                      <Input
                        {...control}
                        mono
                        value={discordOwnerUserId}
                        onChange={setDiscordOwnerUserId}
                        placeholder={t('bots.channels.add.discord.ownerPlaceholder')}
                        autoComplete="off"
                        spellCheck={false}
                        disabled={busy}
                      />
                    )}
                  </FormField>
                </>
              )}
            </div>

            {error ? (
              <p role="alert" className="mt-3 text-12 text-[var(--error-fg)]">
                {error}
              </p>
            ) : null}

            <div className="mt-5 flex shrink-0 flex-wrap justify-end gap-2.5">
              <Dialog.Close asChild>
                <Button type="button" variant="secondary" palette="confirmation" size="lg" disabled={busy}>
                  {t('bots.cancel')}
                </Button>
              </Dialog.Close>
              {manualFeishu || wecomQrMode ? null : (
                <Button
                  type="submit"
                  variant="cta"
                  palette="confirmation"
                  size="lg"
                  loading={busy}
                  disabled={!canSubmit || busy}
                >
                  {busy
                    ? t('bots.channels.add.connecting')
                    : editing ? t('bots.channels.edit.save') : t('bots.channels.add.confirm')}
                </Button>
              )}
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
