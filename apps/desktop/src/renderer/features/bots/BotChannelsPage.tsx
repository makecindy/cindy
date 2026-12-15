import { useEffect, useState } from 'react';
import {
  AtSign,
  Briefcase,
  Feather,
  Gamepad2,
  Hash,
  MessageCircle,
  MessageSquare,
  Plus,
  Send,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import {
  SETTINGS_DIVIDER,
  SettingsCard,
  SettingsDrawerScope,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { Spinner } from '@/components/ui/spinner';
import { FeishuCardSetupLinks } from '@/components/settings/FeishuCardSetupLinks';
import { WechatBotSection } from '@/components/settings/WechatBotSection';
import { createCoalescedRefresh } from '@/lib/coalescedRefresh';
import type {
  BotImChannel,
  BotImConnectionView,
  BotImFeishuService,
} from '../../../shared/botImConnection';
import type { ProviderHookView, SlackHookView } from '../../../shared/hookControlIpc';
import { useBotTranslation } from './botPronounContext';
import { useBotSettingsTarget } from './useBotSettingsTarget';
import { RemoteOfficialXCard } from './RemoteOfficialXCard';
import type { BotProfile } from './botStore';
import {
  maskBotImContextId,
  useBotImConnections,
} from './botImConnectionClient';
import {
  BotIMessageFormDialog,
  BotImConnectionDialog,
  ChannelStatusValue,
  botImIdentityLabel,
  statusPresentation,
  type ChannelRowStatus,
} from './BotImConnectionDialog';

type HandedOverApp = 'wechat' | 'feishu' | 'wecom' | 'dingtalk' | 'telegram' | 'slack' | 'discord' | 'x';
type PersonalHandedOverApp = 'wechat' | 'feishu' | 'wecom' | 'dingtalk' | 'telegram' | 'discord';

const HANDED_OVER_ORDER: readonly HandedOverApp[] = [
  'wechat',
  'feishu',
  'wecom',
  'dingtalk',
  'telegram',
  'slack',
  'discord',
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
  provider: 'telegram' | 'feishu' | 'discord' | 'x',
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
        for (const provider of ['telegram', 'feishu', 'discord', 'x'] as const) {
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
            status: personalWireStatus(state.status as { kind: string; reason?: string }),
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
  const { payload, loading, apply } = useBotImConnections(im, target);
  const handover = useHandedOverSettingsApps(bot.id, isLocal);
  const [wechatExpanded, setWechatExpanded] = useState(false);
  const [dialogConnectionId, setDialogConnectionId] = useState<string | null>(null);
  const [addingIMessage, setAddingIMessage] = useState(false);

  useEffect(() => {
    setDialogConnectionId(null);
    setAddingIMessage(false);
  }, [bot.id]);

  const mine = (payload?.connections ?? []).filter((item) => item.botId === bot.id);
  const dialogConnection = dialogConnectionId
    ? (mine.find((item) => item.id === dialogConnectionId) ?? null)
    : null;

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
  const hasLocalPlatforms = handover.apps.length > 0 || mine.length > 0;
  const canAddIMessage = isLocal && target.channels.canEnterCredentials && typeof im?.add === 'function';
  const hasRemoteExtra = Boolean(remoteX || wechat);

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
                {hasLocalPlatforms ? (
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
                ) : (
                  <SettingsCard>
                    <SettingsRow
                      title={t('bots.channels.emptyTitle')}
                      hint={t('bots.channels.empty', { name: bot.name })}
                      value={t('bots.channels.manageInSettings')}
                      chevron
                      onClick={() => navigate('/settings?tab=im-bot')}
                    />
                  </SettingsCard>
                )}
                {canAddIMessage ? (
                  <div>
                    <Button
                      type="button"
                      variant="secondary"
                      tone="quiet"
                      size="sm"
                      compact
                      aria-label={`${t('bots.channels.add.button')} ${t('bots.channels.platform.imessage')}`}
                      onClick={() => setAddingIMessage(true)}
                    >
                      <Plus size={14} aria-hidden />
                      {t('bots.channels.platform.imessage')}
                    </Button>
                  </div>
                ) : null}
              </>
            ) : (
              <>
                {mine.length > 0 ? <SettingsCard>{renderLegacyRows()}</SettingsCard> : null}
                {hasRemoteExtra ? (
                  <SettingsSection title={mine.length > 0 ? t('bots.channels.remoteShared.title', { device: target.deviceName ?? '' }) : undefined}>
                    <div className="flex flex-col gap-3">
                      {remoteX ? <RemoteOfficialXCard bot={bot} api={remoteX} deviceName={target.deviceName ?? ''} /> : null}
                      {wechat ? (
                        <WechatBotSection companion={{ id: bot.id, name: bot.name }} expanded={wechatExpanded}
                          host={{ name: target.deviceName ?? '', api: wechat }}
                          onToggle={() => setWechatExpanded((expanded) => !expanded)} />
                      ) : null}
                    </div>
                  </SettingsSection>
                ) : null}
                {mine.length === 0 && !hasRemoteExtra ? (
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
        {addingIMessage ? (
          <BotIMessageFormDialog
            botId={bot.id}
            botName={bot.name}
            api={im}
            onApplied={apply}
            onOpenChange={setAddingIMessage}
          />
        ) : null}
      </section>
    </SettingsDrawerScope>
  );
}
