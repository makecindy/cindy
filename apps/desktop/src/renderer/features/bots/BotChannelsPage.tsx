import { useEffect, useRef, useState } from 'react';
import {
  AtSign,
  Briefcase,
  Feather,
  Gamepad2,
  Hash,
  Joystick,
  MessageCircle,
  MessageSquare,
  Plus,
  Send,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';

import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  SETTINGS_DIVIDER,
  SettingsCard,
  SettingsDrawerScope,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { FeishuCardSetupLinks } from '@/components/settings/FeishuCardSetupLinks';
import {
  imEntrancePluginName,
  imEntrancePluginSettingsRoute,
  isImEntrancePlugin,
} from '@/components/settings/ImPluginEntrances';
import { WechatBotSection } from '@/components/settings/WechatBotSection';
import { GhostPluginIcon } from '@/features/plugin/GhostPluginIcon';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';
import type {
  BotImChannel,
  BotImConnectionView,
  BotImFeishuService,
  BotImPluginConnectionView,
} from '../../../shared/botImConnection';
import type { ProviderHookView, SlackHookView } from '../../../shared/hookControlIpc';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import { BotImPluginBindDialog } from './BotImPluginBindDialog';
import { BotImPluginConnectionStatus } from './BotImPluginConnectionStatus';
import { useBotTranslation } from './botPronounContext';
import { useBotSettingsTarget } from './useBotSettingsTarget';
import { RemoteOfficialXCard } from './RemoteOfficialXCard';
import type { BotProfile } from './botStore';
import {
  botImConnectionLanesSupported,
  botImPluginBindingSupported,
  maskBotImContextId,
  removeBotImConnection,
  useBotImConnections,
} from './botImConnectionClient';
import { BotChannelAddDialog } from './BotChannelAddDialog';
import {
  BotImConnectionDialog,
  ChannelStatusValue,
  ConnectionLanes,
  botImIdentityLabel,
  statusPresentation,
  type ChannelRowStatus,
} from './BotImConnectionDialog';

export { ConnectionLanes };

type HandedOverApp = 'wechat' | 'feishu' | 'wecom' | 'dingtalk' | 'telegram' | 'slack' | 'discord' | 'taptap' | 'x';
type PersonalHandedOverApp = 'wechat' | 'feishu' | 'wecom' | 'dingtalk' | 'telegram' | 'discord';

const HANDED_OVER_ORDER: readonly HandedOverApp[] = [
  'wechat',
  'feishu',
  'wecom',
  'dingtalk',
  'telegram',
  'slack',
  'discord',
  'taptap',
  'x',
];

const SETTINGS_APP_ICON: Record<HandedOverApp, LucideIcon> = {
  wechat: MessageCircle,
  feishu: Feather,
  wecom: Briefcase,
  dingtalk: Zap,
  telegram: Send,
  slack: Hash,
  discord: Gamepad2,
  taptap: Joystick,
  x: AtSign,
};

function SettingsAppIcon({ app }: { app: HandedOverApp }) {
  const Icon = SETTINGS_APP_ICON[app] ?? MessageSquare;
  return <Icon size={16} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />;
}

const CHANNEL_ICON: Record<BotImChannel, LucideIcon> = {
  telegram: Send,
  feishu: Feather,
  wecom: Briefcase,
  dingtalk: Zap,
  discord: Gamepad2,
  imessage: MessageSquare,
};

function ChannelIcon({ channel }: { channel: BotImChannel }) {
  const Icon = CHANNEL_ICON[channel] ?? MessageSquare;
  return <Icon size={16} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />;
}

interface HandedOverDetails {
  account?: string;
  status?: ChannelRowStatus;
}

interface HandedOverAppEntry {
  app: HandedOverApp;
  account?: string;
  status?: ChannelRowStatus;
}

function wechatStatusFromPhase(phase: string): ChannelRowStatus {
  switch (phase) {
    case 'connected':
      return { tone: 'connected', labelKey: 'settings.wechatBot.status.connected' };
    case 'authorizing':
      return { tone: 'pending', labelKey: 'settings.wechatBot.status.authorizing' };
    case 'waiting_confirmation':
      return { tone: 'pending', labelKey: 'settings.wechatBot.status.waitingConfirmation' };
    case 'reconnecting':
      return { tone: 'pending', labelKey: 'settings.wechatBot.status.reconnecting' };
    case 'needs_reauth':
      return { tone: 'pending', labelKey: 'settings.wechatBot.status.needsReauth' };
    case 'disabled_by_policy':
      return { tone: 'error', labelKey: 'settings.wechatBot.status.disabled' };
    case 'error':
      return { tone: 'error', labelKey: 'settings.wechatBot.status.error' };
    default:
      return { tone: 'off', labelKey: 'settings.wechatBot.status.disconnected' };
  }
}

function personalWireStatus(status: { kind: string; reason?: string } | undefined): ChannelRowStatus | undefined {
  if (!status) return undefined;
  switch (status.kind) {
    case 'connected':
      return { tone: 'connected', labelKey: 'bots.channels.status.connected' };
    case 'connecting':
      return { tone: 'pending', labelKey: 'bots.channels.status.connecting' };
    case 'offline':
      return { tone: 'off', labelKey: 'bots.channels.status.offline' };
    case 'conflict':
      return { tone: 'error', labelKey: 'bots.channels.status.conflict' };
    case 'error':
      return { tone: 'error', labelKey: 'bots.channels.status.error', detail: status.reason };
    default:
      return { tone: 'off', labelKey: 'bots.channels.status.idle' };
  }
}

const TELEGRAM_ERROR_CODES = new Set([
  'invalid-token',
  'provider-api',
  'network',
  'secret-unavailable',
]);

function personalTelegramStatus(
  status: { kind: string; reason?: string; code?: string } | undefined,
): ChannelRowStatus | undefined {
  if (!status) return undefined;
  if (status.kind === 'error') {
    return {
      tone: 'error',
      labelKey:
        status.code && TELEGRAM_ERROR_CODES.has(status.code)
          ? `settings.telegramBot.errorCode.${status.code}`
          : 'bots.channels.status.error',
    };
  }
  return personalWireStatus(status);
}

function personalFeishuStatus(status: string | undefined, error?: string): ChannelRowStatus | undefined {
  if (!status) return undefined;
  switch (status) {
    case 'connected':
      return { tone: 'connected', labelKey: 'bots.channels.status.connected' };
    case 'testing':
    case 'reconnecting':
      return { tone: 'pending', labelKey: 'bots.channels.status.connecting' };
    case 'conflict':
      return { tone: 'error', labelKey: 'bots.channels.status.conflict' };
    case 'error':
      return { tone: 'error', labelKey: 'bots.channels.status.error', detail: error };
    default:
      return { tone: 'off', labelKey: 'bots.channels.status.idle' };
  }
}

function officialStatusFromHook(
  enabled: boolean | undefined,
  status: string | undefined,
  linked: boolean,
  lastError?: string | null,
): ChannelRowStatus | undefined {
  if (enabled === undefined && !status) return undefined;
  if (!enabled) return { tone: 'off', labelKey: 'bots.channels.status.offline' };
  if (status === 'error') {
    return {
      tone: 'error',
      labelKey: 'bots.channels.status.error',
      detail: lastError && lastError !== 'not logged in' ? lastError : undefined,
    };
  }
  if (status === 'connecting' || status === 'standby') {
    return { tone: 'pending', labelKey: 'bots.channels.status.connecting' };
  }
  if (status === 'connected') {
    return linked
      ? { tone: 'connected', labelKey: 'bots.channels.status.connected' }
      : { tone: 'off', labelKey: 'settings.remoteControl.hook.statusUnbound' };
  }
  return { tone: 'off', labelKey: 'bots.channels.status.offline' };
}

function officialProviderDetails(
  provider: 'telegram' | 'feishu' | 'discord' | 'wecom' | 'dingtalk' | 'taptap' | 'x',
  view: Partial<ProviderHookView>,
): HandedOverDetails {
  const bindings = Array.isArray(view.bindings) ? view.bindings : [];
  const confirmed =
    bindings.find((item) => item.state === 'confirmed' && item.workingDevice?.isCurrent !== false) ??
    bindings.find((item) => item.state === 'confirmed') ??
    (view.binding?.state === 'confirmed' ? view.binding : null);
  const account = confirmed?.principalName
    ? (provider === 'x' && !confirmed.principalName.startsWith('@')
      ? `@${confirmed.principalName}`
      : confirmed.principalName)
    : (confirmed?.principalId ?? undefined);
  return {
    account,
    status: officialStatusFromHook(view.enabled, view.status, Boolean(confirmed), view.lastError),
  };
}

function officialSlackDetails(hook: Partial<SlackHookView>): HandedOverDetails {
  const activeTeams = Array.isArray(hook.bindings) ? hook.bindings.filter((item) => !item.displaced) : [];
  const linked = activeTeams.length > 0 || hook.binding?.state === 'confirmed';
  let account: string | undefined;
  if (activeTeams.length > 0) {
    const first = activeTeams[0]!;
    const user = first.slackUserName ? `@${first.slackUserName}` : first.slackUserId;
    const team = first.teamName ?? first.teamId;
    account = activeTeams.length === 1 ? [user, team].filter(Boolean).join(' · ') : (team || user);
  } else if (hook.binding?.state === 'confirmed') {
    const user = hook.binding.slackUserName ? `@${hook.binding.slackUserName}` : hook.binding.slackUserId;
    account = [user, hook.binding.teamName].filter(Boolean).join(' · ') || undefined;
  }
  return {
    account,
    status: officialStatusFromHook(hook.enabled, hook.status, linked, hook.lastError),
  };
}

function pickHandedOverDetails(personal?: HandedOverDetails, official?: HandedOverDetails): HandedOverDetails {
  if (personal && official) {
    if (official.status?.tone === 'connected' && personal.status?.tone !== 'connected') return official;
    if (personal.status || personal.account) return personal;
    return official;
  }
  return personal ?? official ?? {};
}

function useHandedOverSettingsApps(botId: string, enabled: boolean) {
  const [ownership, setOwnership] = useState<{
    botId: string;
    personalApps: PersonalHandedOverApp[];
    officialDetails: Partial<Record<HandedOverApp, HandedOverDetails>>;
  }>();
  const [personalDetails, setPersonalDetails] = useState<Partial<Record<PersonalHandedOverApp, HandedOverDetails>>>({});
  const [feishuSetup, setFeishuSetup] = useState<{ appId: string | null; service: BotImFeishuService }>();

  useEffect(() => {
    if (!enabled) return;
    let generation = 0;
    const api = window.electronAPI.botImConnection;
    const wechatApi = window.electronAPI.wechatBot;
    const hookApi = window.electronAPI.hookControl;
    const refresh = async () => {
      const request = ++generation;
      const personalApps: PersonalHandedOverApp[] = [];
      const officialDetails: Partial<Record<HandedOverApp, HandedOverDetails>> = {};
      if (typeof wechatApi?.getChannelSettings === 'function') {
        const wechatState = await wechatApi.getChannelSettings().catch(() => null);
        if (wechatState?.companionBotId === botId) personalApps.push('wechat');
      }
      if (typeof api?.getPersonalChannel === 'function') {
        const states = await Promise.all((['feishu', 'wecom', 'dingtalk', 'telegram', 'discord'] as const)
          .map((channel) => api.getPersonalChannel!({ channel }).catch(() => null)));
        for (const item of states) {
          if (item?.companionBotId === botId) personalApps.push(item.channel as PersonalHandedOverApp);
        }
      }
      if (typeof hookApi?.get === 'function') {
        const result = await hookApi.get().catch(() => null);
        const hookView = result?.hook as Partial<SlackHookView> | undefined;
        if (hookView?.companionBotId === botId) {
          officialDetails.slack = officialSlackDetails(hookView);
        }
        for (const provider of ['telegram', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap', 'x'] as const) {
          const view = hookView?.[provider] as Partial<ProviderHookView> | undefined;
          if (view?.companionBotId === botId) {
            officialDetails[provider] = officialProviderDetails(provider, view);
          }
        }
      }
      if (request === generation) setOwnership({ botId, personalApps, officialDetails });
    };
    void refresh();
    const offPersonal = api?.onPersonalChannelChanged?.(() => void refresh());
    const offWechat = wechatApi?.onChannelSettingsChange?.(() => void refresh());
    const offOfficial = hookApi?.onStatusChanged?.(() => void refresh());
    return () => { generation++; offPersonal?.(); offWechat?.(); offOfficial?.(); };
  }, [botId, enabled]);

  const personalAppsKey = ownership?.botId === botId ? ownership.personalApps.join(',') : '';

  useEffect(() => {
    if (!enabled || !personalAppsKey) {
      setPersonalDetails({});
      setFeishuSetup(undefined);
      return;
    }
    const owned = new Set(personalAppsKey.split(',') as PersonalHandedOverApp[]);
    setPersonalDetails((current) => {
      const next: Partial<Record<PersonalHandedOverApp, HandedOverDetails>> = {};
      for (const app of owned) {
        if (current[app]) next[app] = current[app];
      }
      return next;
    });
    let active = true;
    const cleanups: Array<() => void> = [];
    const updateDetail = (app: PersonalHandedOverApp, detail: HandedOverDetails) => {
      if (!active) return;
      setPersonalDetails((current) => ({ ...current, [app]: detail }));
    };

    if (owned.has('wechat')) {
      const wechatApi = window.electronAPI.wechatBot;
      const refreshWechat = () => {
        if (typeof wechatApi?.getState !== 'function') return;
        void wechatApi.getState().then((state) => {
          if (state?.phase) updateDetail('wechat', { status: wechatStatusFromPhase(state.phase) });
        }).catch(() => {});
      };
      refreshWechat();
      const off = wechatApi?.onStateChange?.((state) => {
        if (state?.phase) updateDetail('wechat', { status: wechatStatusFromPhase(state.phase) });
        else refreshWechat();
      });
      if (off) cleanups.push(off);
    }

    if (owned.has('feishu')) {
      const feishuApi = window.electronAPI.feishuBot;
      const coalesce = createCoalescedRefresh<void>();
      let generation = 0;
      const refreshFeishu = () => {
        if (typeof feishuApi?.getState !== 'function') return;
        const request = ++generation;
        void coalesce(async () => {
          if (!active || request !== generation) return;
          const state = await feishuApi.getState().catch(() => null);
          if (!active || request !== generation || !state) return;
          updateDetail('feishu', {
            account: state.appId ? maskBotImContextId(state.appId) : undefined,
            status: personalFeishuStatus(state.status, state.error),
          });
          setFeishuSetup(
            state.hasSecret && (state.service === 'feishu' || state.service === 'lark')
              ? { appId: state.appId, service: state.service }
              : undefined,
          );
        });
      };
      refreshFeishu();
      const off = feishuApi?.onStatusChange?.(refreshFeishu);
      cleanups.push(() => { generation++; off?.(); });
    } else {
      setFeishuSetup(undefined);
    }

    if (owned.has('telegram')) {
      const telegramApi = window.electronAPI.telegramBot;
      const refreshTelegram = () => {
        if (typeof telegramApi?.getStatus !== 'function') return;
        void telegramApi.getStatus().then((state) => {
          if (!state) return;
          updateDetail('telegram', {
            account: state.botUsername ? `@${state.botUsername}` : undefined,
            status: personalTelegramStatus(state.status as { kind: string; reason?: string; code?: string }),
          });
        }).catch(() => {});
      };
      refreshTelegram();
      const off = telegramApi?.onStatusChange?.(() => refreshTelegram());
      if (off) cleanups.push(off);
    }

    if (owned.has('discord')) {
      const discordApi = window.electronAPI.discordBot;
      const refreshDiscord = () => {
        if (typeof discordApi?.getStatus !== 'function') return;
        void discordApi.getStatus().then((state) => {
          if (!state) return;
          const statusObj = state.status as { kind: string; appId?: string; reason?: string };
          updateDetail('discord', {
            account: statusObj?.appId ? maskBotImContextId(statusObj.appId) : undefined,
            status: personalWireStatus(statusObj),
          });
        }).catch(() => {});
      };
      refreshDiscord();
      const off = discordApi?.onStatusChange?.(() => refreshDiscord());
      if (off) cleanups.push(off);
    }

    if (owned.has('wecom')) {
      const wecomApi = window.electronAPI.wecomBot;
      const refreshWecom = () => {
        if (typeof wecomApi?.getStatus !== 'function') return;
        void wecomApi.getStatus().then((state) => {
          if (!state) return;
          updateDetail('wecom', {
            account: state.botId ? maskBotImContextId(state.botId) : undefined,
            status: personalWireStatus(state.status as { kind: string; reason?: string }),
          });
        }).catch(() => {});
      };
      refreshWecom();
      const off = wecomApi?.onStatusChange?.(() => refreshWecom());
      if (off) cleanups.push(off);
    }

    if (owned.has('dingtalk')) {
      const dingtalkApi = window.electronAPI.dingtalkBot;
      const refreshDingtalk = () => {
        if (typeof dingtalkApi?.getState !== 'function') return;
        void dingtalkApi.getState().then((state) => {
          if (!state) return;
          updateDetail('dingtalk', {
            account: state.appKey ? maskBotImContextId(state.appKey) : undefined,
            status: personalWireStatus(state.status as { kind: string; reason?: string }),
          });
        }).catch(() => {});
      };
      refreshDingtalk();
      const off = dingtalkApi?.onStatusChange?.(() => refreshDingtalk());
      if (off) cleanups.push(off);
    }

    return () => {
      active = false;
      for (const cleanup of cleanups) cleanup();
    };
  }, [enabled, personalAppsKey]);

  if (!enabled) {
    return { ready: true, apps: [] as HandedOverAppEntry[], feishuSetup: undefined as { appId: string | null; service: BotImFeishuService } | undefined };
  }
  if (ownership?.botId !== botId) {
    return { ready: false, apps: [] as HandedOverAppEntry[], feishuSetup: undefined as { appId: string | null; service: BotImFeishuService } | undefined };
  }
  const ownedPersonal = new Set(ownership.personalApps);
  const apps: HandedOverAppEntry[] = HANDED_OVER_ORDER
    .filter((app) => ownedPersonal.has(app as PersonalHandedOverApp) || app in ownership.officialDetails)
    .map((app) => {
      const personal = ownedPersonal.has(app as PersonalHandedOverApp)
        ? personalDetails[app as PersonalHandedOverApp]
        : undefined;
      const official = ownership.officialDetails[app];
      return { app, ...pickHandedOverDetails(personal, official) };
    });
  return { ready: true, apps, feishuSetup: ownedPersonal.has('feishu') ? feishuSetup : undefined };
}

export function BotChannelsPage({ bot }: { bot: BotProfile }) {
  const { t } = useBotTranslation();
  const navigate = useNavigate();
  const target = useBotSettingsTarget();
  const isLocal = target.kind === 'local';
  const { im, wechat, x: remoteX } = target.channels;
  const pluginBindingSupported = isLocal && botImPluginBindingSupported(im);
  const installedPlugins = useInstalledGhosts(pluginBindingSupported);
  const { payload, loading, failed: imFailed, retry: retryIm, apply } = useBotImConnections(im, target, installedPlugins);
  const [xFailed, setXFailed] = useState(false);
  const [wechatFailed, setWechatFailed] = useState(false);
  const [sharedAttempt, setSharedAttempt] = useState(0);
  const { confirm } = useConfirmDialog();
  const handover = useHandedOverSettingsApps(bot.id, isLocal);
  const [wechatExpanded, setWechatExpanded] = useState(false);
  const [dialogConnectionId, setDialogConnectionId] = useState<string | null>(null);
  const [addingLocal, setAddingLocal] = useState(false);
  const [bindingPlugin, setBindingPlugin] = useState<{
    botId: string;
    id: string;
    name: string;
    editing?: BotImPluginConnectionView;
  } | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);
  const removing = useRef(false);

  useEffect(() => {
    setDialogConnectionId(null);
    setAddingLocal(false);
    setBindingPlugin(null);
  }, [bot.id]);

  const mine = (payload?.connections ?? []).filter((item) => item.botId === bot.id);
  const pluginConnections = isLocal
    ? (payload?.pluginConnections ?? []).filter((item) => item.botId === bot.id)
    : [];
  const pluginRoster = installedPlugins.map((plugin) => ({
    id: installedGhostStoragePart(plugin),
    plugin,
  }));
  const candidates = pluginBindingSupported
    ? pluginRoster.filter(
        ({ id, plugin }) =>
          isImEntrancePlugin(plugin) && !pluginConnections.some((item) => item.pluginId === id),
      )
    : [];
  const dialogConnection = dialogConnectionId
    ? (mine.find((item) => item.id === dialogConnectionId) ?? null)
    : null;

  const removePlugin = async (id: string, platform: string) => {
    if (removing.current) return;
    removing.current = true;
    try {
      const ok = await confirm({
        title: t('bots.channels.removeConfirm.title', { platform }),
        description: t('bots.channels.plugin.removeDescription', { name: bot.name }),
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

  const platformName = (view: Pick<BotImConnectionView, 'channel' | 'service'>) =>
    view.channel === 'feishu'
      ? t(view.service === 'lark' ? 'bots.channels.platform.lark' : 'bots.channels.platform.feishu')
      : t(`bots.channels.platform.${view.channel}`);

  const openLegacyRow = (view: BotImConnectionView) => {
    if (isLocal && view.channel !== 'imessage') {
      navigate(`/settings?tab=im-bot&imApp=${view.channel}&imConn=${encodeURIComponent(view.id)}`);
      return;
    }
    setDialogConnectionId(view.id);
  };

  const renderLegacyRows = () =>
    mine.map((view) => {
      const status = statusPresentation(view);
      const identity = botImIdentityLabel(view);
      return (
        <SettingsRow
          key={view.id}
          lead={<ChannelIcon channel={view.channel} />}
          title={platformName(view)}
          hint={identity || undefined}
          value={
            <ChannelStatusValue
              status={{
                labelKey: `bots.channels.status.${status.key}`,
                tone: status.tone,
                detail: status.detail,
              }}
            />
          }
          chevron
          onClick={() => openLegacyRow(view)}
        />
      );
    });

  const initialLoading = (loading && !payload) || !handover.ready;
  const hasBuiltInLocalPlatforms = handover.apps.length > 0 || mine.length > 0;
  const hasLocalPlatforms = hasBuiltInLocalPlatforms || pluginConnections.length > 0;
  const canAddBuiltIn = isLocal && target.channels.canEnterCredentials && typeof im?.add === 'function';
  const canAddLocal = canAddBuiltIn || candidates.length > 0;
  const hasRemoteExtra = Boolean(remoteX || wechat);
  const sharedShown = Boolean((remoteX && !xFailed) || (wechat && !wechatFailed));
  const readFailed = imFailed || Boolean(remoteX && xFailed) || Boolean(wechat && wechatFailed);

  return (
    <SettingsDrawerScope>
      <section className="flex flex-col gap-4 pt-3" aria-label={t('bots.channels.title')}>
        {initialLoading ? (
          <div className="flex justify-center py-6 text-[var(--text-tertiary)]">
            <Spinner size={16} />
          </div>
        ) : (
          <>
            {isLocal ? (
              <>
                {hasBuiltInLocalPlatforms ? (
                  <SettingsCard>
                    {handover.apps.map((entry) => (
                      <div key={`settings-${entry.app}`} className={SETTINGS_DIVIDER}>
                        <SettingsRow
                          lead={<SettingsAppIcon app={entry.app} />}
                          title={t(`settings.imBot.apps.${entry.app}`)}
                          hint={entry.account}
                          value={
                            entry.status
                              ? <ChannelStatusValue status={entry.status} />
                              : t('bots.channels.manageInSettings')
                          }
                          chevron
                          onClick={() => navigate(`/settings?tab=im-bot&imApp=${entry.app}`)}
                        />
                        {entry.app === 'feishu' && handover.feishuSetup ? (
                          <div className="px-4 pb-3">
                            <div className="w-full">
                              <FeishuCardSetupLinks {...handover.feishuSetup} />
                            </div>
                          </div>
                        ) : null}
                      </div>
                    ))}
                    {renderLegacyRows()}
                    <SettingsRow
                      title={t('bots.channels.manageMoreInSettings')}
                      chevron
                      onClick={() => navigate('/settings?tab=im-bot')}
                    />
                  </SettingsCard>
                ) : null}
                {pluginConnections.length > 0 ? (
                  <ul className="overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
                    {pluginConnections.map((view) => {
                      const plugin = pluginRoster.find(({ id }) => id === view.pluginId)?.plugin;
                      const name = plugin ? imEntrancePluginName(plugin) : view.name;
                      return (
                        <li
                          key={`plugin:${view.id}`}
                          className="border-b border-[var(--border-default)] px-4 py-3 last:border-b-0"
                        >
                          <div className="flex min-h-8 flex-wrap items-center gap-2.5">
                            <div className="flex min-w-0 flex-[1_1_140px] items-center gap-3">
                              <GhostPluginIcon
                                iconId={view.pluginId}
                                iconName={name}
                                iconDataUrl={plugin?.iconDataUrl}
                                size="sm"
                              />
                              <div className="min-w-0">
                                <p className="truncate text-14 text-[var(--text-primary)]" title={name}>
                                  {name}
                                </p>
                                <BotImPluginConnectionStatus connection={view} />
                                <p className="text-12 text-[var(--text-secondary)]">
                                  {t(
                                    view.ownerSenderId && view.ownerRouteKey
                                      ? 'bots.channels.plugin.privateChatConfigured'
                                      : 'bots.channels.plugin.privateChatUnconfigured',
                                  )}
                                </p>
                              </div>
                            </div>
                            <div className="flex flex-wrap gap-1.5">
                              {view.availability === 'enabled' && pluginBindingSupported ? (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  tone="quiet"
                                  size="sm"
                                  compact
                                  aria-label={t('bots.channels.plugin.edit.title', { platform: name })}
                                  onClick={() =>
                                    setBindingPlugin({ botId: bot.id, id: view.pluginId, name, editing: view })
                                  }
                                >
                                  {t('bots.channels.edit.button')}
                                </Button>
                              ) : null}
                              <Button
                                type="button"
                                variant="secondary"
                                tone="quiet"
                                size="sm"
                                compact
                                onClick={() =>
                                  navigate(
                                    view.availability === 'uninstalled'
                                      ? '/plugins'
                                      : imEntrancePluginSettingsRoute(view.pluginId),
                                  )
                                }
                              >
                                {t(
                                  view.availability === 'uninstalled'
                                    ? 'bots.channels.plugin.find'
                                    : 'bots.channels.plugin.settings',
                                )}
                              </Button>
                              <Button
                                type="button"
                                variant="secondary"
                                tone="quiet"
                                size="sm"
                                compact
                                loading={removingId === view.id}
                                disabled={removingId !== null && removingId !== view.id}
                                aria-label={t('bots.channels.removeAria', { platform: name })}
                                onClick={() => void removePlugin(view.id, name)}
                              >
                                {t('bots.channels.remove')}
                              </Button>
                            </div>
                          </div>
                          {botImConnectionLanesSupported(im) ? (
                            <ConnectionLanes
                              api={im}
                              connectionId={view.id}
                              botName={bot.name}
                              platform={name}
                              pluginCanonicalSessionId={bot.canonicalSessionId ?? null}
                            />
                          ) : null}
                        </li>
                      );
                    })}
                  </ul>
                ) : null}
                {!hasLocalPlatforms ? (
                  <SettingsCard>
                    <SettingsRow
                      title={t('bots.channels.emptyTitle')}
                      hint={t('bots.channels.empty', { name: bot.name })}
                      value={t('bots.channels.manageInSettings')}
                      chevron
                      onClick={() => navigate('/settings?tab=im-bot')}
                    />
                  </SettingsCard>
                ) : null}
                {canAddLocal ? (
                  <div>
                    <Button
                      type="button"
                      variant="secondary"
                      tone="quiet"
                      size="sm"
                      compact
                      onClick={() => setAddingLocal(true)}
                    >
                      <Plus size={14} aria-hidden />
                      {t('bots.channels.add.button')}
                    </Button>
                  </div>
                ) : null}
              </>
            ) : (
              <>
                {readFailed ? (
                  <ErrorNotice
                    role="alert"
                    message={t('bots.remoteSettings.loadFailed')}
                    actions={
                      <Button variant="secondary" size="sm" onClick={() => { retryIm(); setSharedAttempt((value) => value + 1); }}>
                        {t('bots.retry')}
                      </Button>
                    }
                  />
                ) : null}
                {mine.length > 0 ? <SettingsCard>{renderLegacyRows()}</SettingsCard> : null}
                {hasRemoteExtra ? (
                  <SettingsSection title={mine.length > 0 && sharedShown ? t('bots.channels.remoteShared.title', { device: target.deviceName ?? '' }) : undefined}>
                    <div className="flex flex-col gap-3">
                      {remoteX ? <RemoteOfficialXCard key={`x-${sharedAttempt}`} bot={bot} api={remoteX} deviceName={target.deviceName ?? ''} onReadFailed={setXFailed} /> : null}
                      {wechat ? (
                        <WechatBotSection key={`wechat-${sharedAttempt}`} companion={{ id: bot.id, name: bot.name }} expanded={wechatExpanded}
                          onReadFailed={setWechatFailed}
                          host={{ name: target.deviceName ?? '', api: wechat }}
                          onToggle={() => setWechatExpanded((expanded) => !expanded)} />
                      ) : null}
                    </div>
                  </SettingsSection>
                ) : null}
                {mine.length === 0 && !hasRemoteExtra && !imFailed ? (
                  <SettingsCard>
                    <SettingsRow
                      title={t('bots.channels.emptyTitle')}
                      hint={t('bots.channels.remoteEmpty', { name: bot.name, device: target.deviceName ?? '' })}
                    />
                  </SettingsCard>
                ) : null}
              </>
            )}
            <p className="px-1 text-12 leading-[1.5] text-[var(--text-tertiary)]">
              {t('bots.channels.sharedMemoryNote', { name: bot.name })}
            </p>
          </>
        )}
        {dialogConnection ? (
          <BotImConnectionDialog
            key={dialogConnection.id}
            connection={dialogConnection}
            api={im}
            botName={bot.name}
            deviceId={target.deviceId}
            canEnterCredentials={target.channels.canEnterCredentials}
            open
            onOpenChange={(open) => { if (!open) setDialogConnectionId(null); }}
            onApplied={apply}
          />
        ) : null}
        {addingLocal ? (
          <BotChannelAddDialog
            key={bot.id}
            bot={bot}
            api={im}
            canAddBuiltIn={canAddBuiltIn}
            candidates={candidates}
            onChoosePlugin={(id, name) => {
              setAddingLocal(false);
              setBindingPlugin({ botId: bot.id, id, name });
            }}
            onApplied={apply}
            onOpenChange={setAddingLocal}
          />
        ) : null}
        {bindingPlugin && bindingPlugin.botId === bot.id ? (
          <BotImPluginBindDialog
            api={im}
            botId={bot.id}
            botName={bot.name}
            pluginId={bindingPlugin.id}
            platform={bindingPlugin.name}
            available={Boolean(
              pluginRoster.find(({ id, plugin }) => id === bindingPlugin.id && isImEntrancePlugin(plugin)),
            )}
            editing={bindingPlugin.editing}
            pairingCandidates={payload?.pluginPairingCandidates?.[bindingPlugin.id]}
            onApplied={apply}
            onClose={() => setBindingPlugin(null)}
          />
        ) : null}
      </section>
    </SettingsDrawerScope>
  );
}
