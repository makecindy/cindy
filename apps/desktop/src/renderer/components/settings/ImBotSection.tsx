import { imBotSettings } from './ImBotSection.settings-search';

import {
  AtSign,
  Briefcase,
  Feather,
  Gamepad2,
  Hash,
  MessageCircle,
  Plus,
  Send,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { useAuth } from '@/contexts/AuthContext';
import { cn } from '@/lib/utils';
import { useBotProfiles } from '@/features/bots/botStore';
import type { BotImChannel, BotImConnectionView } from '../../../shared/botImConnection';
import {
  SettingsCard,
  SettingsPageHeader,
  SettingsPageScope,
  SettingsRow,
  SettingsRowIcon,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { useSettingsSubpageBack } from './useSettingsEscape';
import { useSettingsSectionTarget } from './useSettingsSectionTarget';
import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { DingTalkBotSettings, useDingTalkListStatus } from './DingTalkBotSection';
import { DiscordBotSettings, useDiscordListStatus } from './DiscordBotSection';
import { FeishuBotSettings, useFeishuListStatus } from './FeishuBotSection';
import {
  HookConnectionsSection,
  type CindyImCard,
  type ChannelBadgeTone,
  type HookConnectionsShow,
  type OfficialImSummary,
} from './HookConnectionsSection';
import { ImChangeAllModelsPanel } from './ImChangeAllModelsPanel';
import { imExistingTasksSupported } from './ImExistingTasksNote';
import { ImBotNavProvider, ImBotStatusText, ImCompanionBotRows, type ImBotNav, type ImBotStatusTone, type ImProjectTarget } from './ImBotPageParts';
import { ImPluginEntrancesCard, useImEntrancePlugins } from './ImPluginEntrances';
import { useImReplyTarget } from './ImReplyTargetField';
import { TelegramBotSettings, useTelegramListStatus } from './TelegramBotSection';
import { WechatBotSettings, useWechatListStatus } from './WechatBotSection';
import { WecomBotSettings, useWecomListStatus } from './WecomBotSection';
import { showCindyGroup } from './imBotVisibility';
import { isDeepLinkImBotApp, type DeepLinkImBotApp } from '../../../shared/deepLinkSchemes';

const desktopOnlyTakeover = (id: string) => window.electronAPI?.hostClientMode === true &&
  (id === 'dingtalk' || id === 'wecom' || id === 'wechat');

export type ImBotSettingsGroup = 'cindy' | 'personal';
export type ImBotSettingsApp = DeepLinkImBotApp;

export function isImBotSettingsGroup(value: string | null): value is ImBotSettingsGroup {
  return value === 'cindy' || value === 'personal';
}

export function isImBotSettingsApp(value: string | null): value is ImBotSettingsApp {
  return isDeepLinkImBotApp(value);
}

type ImBotApp = DeepLinkImBotApp;
type PersonalApp = Exclude<ImBotApp, 'slack' | 'x'>;

interface AppDef {
  id: ImBotApp;
  icon: LucideIcon;
  official?: CindyImCard;
  personal: boolean;
}

const APPS: readonly AppDef[] = [
  { id: 'wechat', icon: MessageCircle, personal: true },
  { id: 'feishu', icon: Feather, official: 'feishu', personal: true },
  { id: 'wecom', icon: Briefcase, official: 'wecom', personal: true },
  { id: 'dingtalk', icon: Zap, official: 'dingtalk', personal: true },
  { id: 'telegram', icon: Send, official: 'telegram', personal: true },
  { id: 'slack', icon: Hash, official: 'slack', personal: false },
  { id: 'discord', icon: Gamepad2, official: 'discord', personal: true },
  { id: 'x', icon: AtSign, official: 'x', personal: false },
];

type Nav =
  | { app: ImBotApp; page: string | null }
  | { app: 'projects'; page: null; target?: ImProjectTarget; returnApp?: ImBotApp; returnPage?: string | null }
  | { app: 'change-all'; page: null }
  | null;

const TOP_PAGES = new Set(['personal', 'official', 'add', 'setup']);

function navForTarget(targetId: string | undefined): Nav {
  if (!targetId) return null;
  if (targetId === imBotSettings.projects.targetId) return { app: 'projects', page: null };
  if (targetId === imBotSettings.changeAll.targetId) return { app: 'change-all', page: null };
  if (targetId === imBotSettings.wecomGroupNotify.targetId) return { app: 'wecom', page: 'groupNotify' };
  if (targetId === 'personal-im-feishu-groups') return { app: 'feishu', page: 'personal' };
  if (targetId === 'personal-im-discord-channels') return { app: 'discord', page: 'channels' };
  if (targetId === 'cindy-im-feishu-working-device') return { app: 'feishu', page: 'official' };
  const match = /^(cindy|personal)-im-([a-z]+)$/.exec(targetId);
  const app = match?.[2] as ImBotApp | undefined;
  if (!app || !APPS.some((item) => item.id === app)) return null;
  const def = APPS.find((item) => item.id === app)!;
  if (match![1] === 'cindy') return def.official ? { app, page: 'official' } : { app, page: null };
  return def.personal ? { app, page: 'personal' } : { app, page: null };
}

function navForDeepLink(
  targetApp: ImBotSettingsApp | null | undefined,
  targetGroup: ImBotSettingsGroup | null,
  cindyGroupAvailable: boolean,
): Nav {
  if (!targetApp) return null;
  const def = APPS.find((item) => item.id === targetApp);
  if (!def) return null;
  if (targetGroup === 'cindy') {
    return def.official && cindyGroupAvailable ? { app: def.id, page: 'official' } : { app: def.id, page: null };
  }
  if (targetGroup === 'personal') {
    return def.personal ? { app: def.id, page: 'personal' } : { app: def.id, page: null };
  }
  return { app: def.id, page: null };
}

const OFFICIAL_TONE: Record<ChannelBadgeTone, ImBotStatusTone> = {
  ok: 'connected',
  progress: 'progress',
  attention: 'attention',
  error: 'error',
};

function AppIcon({ icon: Icon }: { icon: LucideIcon }) {
  return <SettingsRowIcon><Icon size={16} aria-hidden /></SettingsRowIcon>;
}

export function ImBotSection({
  targetGroup,
  targetApp = null,
  targetConnectionId = null,
  onConsumeTarget,
}: {
  targetGroup: ImBotSettingsGroup | null;
  targetApp?: ImBotSettingsApp | null;
  targetConnectionId?: string | null;
  onConsumeTarget?: () => void;
}) {
  const { mode, dataOwnerId, isInitializing, ownerBoundaryPending } = useAuth();
  return (
    <ImBotPages
      key={`${mode}:${dataOwnerId ?? 'none'}`}
      cindyGroupAvailable={showCindyGroup({ mode })}
      targetGroup={targetGroup}
      targetApp={targetApp}
      targetConnectionId={targetConnectionId}
      onConsumeTarget={onConsumeTarget}
      isInitializing={isInitializing}
      ownerBoundaryPending={ownerBoundaryPending}
    />
  );
}

function ImBotPages({
  cindyGroupAvailable,
  targetGroup,
  targetApp,
  targetConnectionId,
  onConsumeTarget,
  isInitializing,
  ownerBoundaryPending,
}: {
  cindyGroupAvailable: boolean;
  targetGroup: ImBotSettingsGroup | null;
  targetApp: ImBotSettingsApp | null;
  targetConnectionId: string | null;
  onConsumeTarget?: () => void;
  isInitializing: boolean;
  ownerBoundaryPending: boolean;
}) {
  const { t } = useTranslation();
  const { entry, activation, scrollContainer } = useSettingsSearchNavigation();
  const imPlugins = useImEntrancePlugins();
  const bots = useBotProfiles();
  const [official, setOfficial] = useState<OfficialImSummary>({});
  const [companionConnections, setCompanionConnections] = useState<BotImConnectionView[]>([]);
  const [pendingConnectionId, setPendingConnectionId] = useState<string | null>(targetConnectionId);
  const [nav, setNav] = useState<Nav>(
    () => navForTarget(entry?.targetId) ?? navForTarget(entry?.fallbackTargetId) ?? navForDeepLink(targetApp, targetGroup, cindyGroupAvailable),
  );
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const api = (window as { electronAPI?: Partial<Window['electronAPI']> }).electronAPI?.botImConnection;
    if (!api || typeof api.list !== 'function') return;
    let cancelled = false;
    void api.list()
      .then((payload) => { if (!cancelled) setCompanionConnections(payload.connections ?? []); })
      .catch(() => {});
    const off = api.onChanged?.((payload) => {
      if (!cancelled) setCompanionConnections(payload.connections ?? []);
    });
    return () => { cancelled = true; off?.(); };
  }, []);

  const personal: Record<PersonalApp, { configured: boolean; tone: ImBotStatusTone; labelKey: string; name?: string | null }> = {
    wechat: useWechatListStatus(),
    feishu: useFeishuListStatus(),
    telegram: useTelegramListStatus(),
    discord: useDiscordListStatus(),
    wecom: useWecomListStatus(),
    dingtalk: useDingTalkListStatus(),
  };
  const replyTargets = {
    telegram: useImReplyTarget('telegram'),
    feishu: useImReplyTarget('feishu'),
    discord: useImReplyTarget('discord'),
    wecom: useImReplyTarget('wecom'),
    dingtalk: useImReplyTarget('dingtalk'),
  };
  const wechatCompanion = useWechatListStatus().companionBotId;

  const configuredBefore = useRef<Partial<Record<PersonalApp, boolean>>>({});
  useEffect(() => {
    for (const app of Object.keys(personal) as PersonalApp[]) {
      const was = configuredBefore.current[app];
      const now = personal[app].configured;
      configuredBefore.current[app] = now;
      if (was && !now) {
        setNav((current) => (current && current.app === app && current.page === 'personal' ? { ...current, page: null } : current));
      }
    }
  });

  const officialVisible = useCallback(
    (app: AppDef) => cindyGroupAvailable && !!app.official && official[app.official]?.visible === true,
    [cindyGroupAvailable, official],
  );
  const availableApps = APPS.filter((app) => app.personal || officialVisible(app));

  useLayoutEffect(() => {
    const target = navForTarget(entry?.targetId) ?? navForTarget(entry?.fallbackTargetId);
    if (!target) return;
    setNav(target);
  }, [entry, activation]);

  useLayoutEffect(() => {
    if (isInitializing || ownerBoundaryPending) return;
    const target = navForDeepLink(targetApp, targetGroup, cindyGroupAvailable);
    if (!target) return;
    setNav(target);
    if (targetConnectionId) setPendingConnectionId(targetConnectionId);
    if (onConsumeTarget) queueMicrotask(onConsumeTarget);
  }, [targetApp, targetGroup, targetConnectionId, cindyGroupAvailable, onConsumeTarget, isInitializing, ownerBoundaryPending]);

  useEffect(() => {
    if (!nav || nav.app === 'projects' || nav.app === 'change-all' || nav.page !== 'official') return;
    const def = APPS.find((item) => item.id === nav.app);
    if (!def?.official) {
      setNav({ app: nav.app, page: null });
      return;
    }
    const summary = official[def.official];
    if (!cindyGroupAvailable || (summary !== undefined && summary.visible === false)) {
      setNav({ app: nav.app, page: null });
    }
  }, [nav, official, cindyGroupAvailable]);

  const projectTarget = nav?.app === 'projects' ? nav.target : undefined;
  useSettingsSectionTarget(projectTarget ? 'im-project-linked-field' : null, scrollContainer ?? null,
    String(activation), imBotSettings.projects.targetId);
  const navKey = nav ? `${nav.app}/${nav.page ?? ''}` : '';
  useLayoutEffect(() => {
    rootRef.current?.scrollIntoView({ block: 'start' });
  }, [navKey]);

  const openApp = (app: ImBotApp | 'projects' | 'change-all') => {
    setPendingConnectionId(null);
    setNav({ app, page: null });
  };
  const appName = useCallback((id: ImBotApp) => t(`settings.imBot.apps.${id}`), [t]);
  const stepBack = useCallback(() => {
    setPendingConnectionId(null);
    setNav((current) => {
      if (!current) return null;
      if (current.app === 'projects') {
        return current.returnApp ? { app: current.returnApp, page: current.returnPage ?? null } : null;
      }
      if (current.app === 'change-all' || !current.page) return null;
      return TOP_PAGES.has(current.page) ? { ...current, page: null } : { ...current, page: 'personal' };
    });
  }, []);
  useSettingsSubpageBack(nav ? stepBack : null);

  const appNav: ImBotNav = useMemo(() => {
    const def = nav && nav.app !== 'projects' && nav.app !== 'change-all' ? APPS.find((app) => app.id === nav.app) : undefined;
    return {
      page: nav?.page ?? null,
      open: (page) => setNav((current) => (current && current.app !== 'projects' && current.app !== 'change-all' ? { ...current, page } : current)),
      openProjects: (target) => setNav((current) => ({
        app: 'projects',
        target,
        page: null,
        ...(current && current.app !== 'projects' && current.app !== 'change-all' ? { returnApp: current.app, returnPage: current.page } : {}),
      })),
      back: stepBack,
      appName: def ? appName(def.id) : undefined,
      companionConnections,
      initialConnectionId: pendingConnectionId,
      consumeConnectionId: () => setPendingConnectionId(null),
      applyCompanionConnections: (next) => setCompanionConnections(next.connections ?? []),
    };
  }, [nav, officialVisible, stepBack, appName, companionConnections, pendingConnectionId]);

  const companionName = (id: string | null | undefined) =>
    id ? bots.find((bot) => bot.id === id)?.name ?? t('settings.imBot.replyTarget.missingCompanion') : null;

  const rowFor = (app: AppDef): { inUse: boolean; hint: ReactNode } => {
    const parts: string[] = [];
    let tone: ImBotStatusTone = 'off';
    const mine = app.personal ? personal[app.id as PersonalApp] : null;
    if (mine?.configured) {
      tone = mine.tone;
      parts.push(t(mine.labelKey));
      if (mine.tone === 'connected') {
        const companionId = app.id === 'wechat'
          ? wechatCompanion
          : replyTargets[app.id as keyof typeof replyTargets]?.companionBotId;
        const name = companionName(companionId);
        parts.push(name ? t('settings.imBot.replyTarget.summary', { name }) : t('settings.imBot.list.cindyReplies'));
      }
    }
    const theirs = app.official && officialVisible(app) ? official[app.official] : undefined;
    if (theirs?.enabled) {
      if (!mine?.configured) tone = OFFICIAL_TONE[theirs.tone];
      parts.push(app.personal ? t('settings.imBot.list.official', { status: theirs.label }) : theirs.label);
      const name = companionName(theirs.companionBotId);
      if (name) parts.push(t('settings.imBot.replyTarget.summary', { name }));
    }
    const dedicated = companionConnections.filter((conn) => conn.channel === app.id);
    if (dedicated.length > 0) {
      const anyConnected = dedicated.some((conn) => conn.status.kind === 'connected');
      const anyError = dedicated.some((conn) => conn.status.kind === 'error');
      const anyProgress = dedicated.some((conn) => conn.status.kind === 'connecting' || conn.status.kind === 'conflict');
      if (parts.length === 0) {
        tone = anyConnected ? 'connected' : anyError ? 'error' : anyProgress ? 'progress' : 'off';
      }
      const names = [...new Set(dedicated.map((conn) => companionName(conn.botId)).filter((n): n is string => Boolean(n)))];
      parts.push(t('settings.imBot.list.companionDedicated', {
        names: names.join(t('bots.channels.handedOverSeparator')),
      }));
    }
    if (parts.length > 0) return { inUse: true, hint: <ImBotStatusText tone={tone}>{parts.join(' · ')}</ImBotStatusText> };
    const hintKey = app.id === 'slack' || app.id === 'x' || app.id === 'wechat'
      ? `settings.imBot.list.hint.${app.id}`
      : officialVisible(app) ? 'settings.imBot.list.hint.both' : 'settings.imBot.list.hint.personal';
    return { inUse: false, hint: t(hintKey) };
  };

  const rootTitle = t(imBotSettings.imBot.sectionKey);

  let content: ReactNode = null;
  let officialShow: HookConnectionsShow = 'list';
  let personalPart: ReactNode = null;

  if (nav === null) {
    const rows = availableApps.map((app) => ({ app, ...rowFor(app) }));
    const inUse = rows.filter((row) => row.inUse);
    const rest = rows.filter((row) => !row.inUse);
    const renderRows = (items: typeof rows) => (
      <SettingsCard>
        {items.map(({ app, hint }) => (
          <SettingsRow key={app.id} lead={<AppIcon icon={app.icon} />} title={appName(app.id)}
            hint={desktopOnlyTakeover(app.id) ? (
              <>{hint}<span className="block">{t('newChat.takeoverMask.desktopOnly')}</span></>
            ) : hint}
            chevron onClick={() => openApp(app.id)} data-im-bot-app={app.id} />
        ))}
      </SettingsCard>
    );
    content = (
      <div id="im-bot-apps" className="flex min-w-0 flex-col">
        <SettingsPageHeader
          title={rootTitle}
          description={t(imBotSettings.imBot.descriptionKey)}
          adornment={<span className="rounded-full border border-[var(--settings-badge-border)] bg-[var(--settings-badge-bg)] px-2 py-px text-10 font-medium uppercase leading-[1.5] tracking-wide text-[var(--text-secondary)]">
            {t('settings.imBot.beta')}
          </span>}
        />
        <div className="mt-6 flex min-w-0 flex-col gap-9">
          {inUse.length > 0 ? <SettingsSection title={t('settings.imBot.list.connected')}>{renderRows(inUse)}</SettingsSection> : null}
          {rest.length > 0 ? (
            <SettingsSection title={t(inUse.length > 0 ? 'settings.imBot.list.available' : 'settings.imBot.list.choose')}>
              {renderRows(rest)}
            </SettingsSection>
          ) : null}
          <SettingsSection className="scroll-mt-4" title={t('settings.imBot.groups.shared')}>
            <SettingsCard>
              <SettingsRow title={t(imBotSettings.projects.titleKey)} hint={t(imBotSettings.projects.descriptionKey)}
                chevron onClick={() => openApp('projects')} />
              {imExistingTasksSupported() ? (
                <SettingsRow title={t(imBotSettings.changeAll.titleKey)} hint={t(imBotSettings.changeAll.descriptionKey)}
                  chevron onClick={() => openApp('change-all')} data-im-change-all="" />
              ) : null}
            </SettingsCard>
          </SettingsSection>
          {imPlugins.length > 0 ? (
            <SettingsSection id="im-bot-group-plugins" className="scroll-mt-4"
              title={t('settings.imBot.groups.plugins')}
              description={t('settings.imBot.tips.plugins')}>
              <ImPluginEntrancesCard plugins={imPlugins} />
            </SettingsSection>
          ) : null}
        </div>
      </div>
    );
  } else if (nav.app === 'projects') {
    officialShow = 'projects';
    const backTarget = nav.returnApp ? appName(nav.returnApp) : rootTitle;
    const backLabel = t('settings.imBot.nav.backTo', { page: backTarget });
    content = (
      <SettingsPageHeader titleId={imBotSettings.projects.targetId} title={t(imBotSettings.projects.titleKey)} description={t(imBotSettings.projects.descriptionKey)}
        onBack={appNav.back} backLabel={backLabel} backProps={{ title: backLabel }} />
    );
  } else if (nav.app === 'change-all') {
    const backLabel = t('settings.imBot.nav.backTo', { page: rootTitle });
    const personalBots = availableApps.filter((app) => app.personal && personal[app.id as PersonalApp].configured);
    content = (
      <>
        <SettingsPageHeader titleId={imBotSettings.changeAll.targetId} title={t(imBotSettings.changeAll.titleKey)}
          description={t(imBotSettings.changeAll.descriptionKey)}
          onBack={appNav.back} backLabel={backLabel} backProps={{ title: backLabel }} />
        <ImChangeAllModelsPanel
          bots={personalBots.map((app) => ({ channel: app.id as PersonalApp, name: appName(app.id) }))}
          botNames={availableApps
            .filter((app) => (app.personal && personal[app.id as PersonalApp].configured)
              || !!(app.official && officialVisible(app) && official[app.official]?.enabled))
            .map((app) => appName(app.id))}
          onDone={stepBack} />
      </>
    );
  } else {
    const def = APPS.find((app) => app.id === nav.app)!;
    const backLabel = t('settings.imBot.nav.backTo', { page: nav.page ? appName(def.id) : rootTitle });
    const appHeader = (title: ReactNode, adornment?: ReactNode, description?: ReactNode) => (
      <SettingsPageHeader title={title} adornment={adornment} description={description}
        onBack={appNav.back} backLabel={backLabel} backProps={{ title: backLabel }} />
    );
    const mine = def.personal ? personal[def.id as PersonalApp] : null;
    const theirs = def.official && officialVisible(def) ? official[def.official] : undefined;
    const officialAdded = !!theirs && (theirs.enabled || theirs.linked);
    const companionRows = def.id === 'wechat' || def.id === 'x' || def.id === 'slack' ? null : def.id;
    const hasCompanionBots = companionConnections.some((conn) => conn.channel === def.id);
    const personalName = mine?.name ?? t('settings.imBot.ways.personal');
    const personalSetupHint = () => {
      if (!mine?.configured) return t(`settings.imBot.ways.personalSetupHint.${def.id}`);
      if (def.id === 'wechat') {
        return t('settings.imBot.ways.wechatOnlyOne', {
          bot: personalName,
          target: t('settings.imBot.replyTarget.label'),
        });
      }
      return t('settings.imBot.ways.personalOnlyOne');
    };
    const replySummary = (companionId: string | null | undefined) => {
      const name = companionName(companionId);
      return name ? t('settings.imBot.replyTarget.summary', { name }) : t('settings.imBot.list.cindyReplies');
    };

    const ways = (
      <SettingsCard>
        {def.official && officialVisible(def) ? (
          <SettingsRow
            title={t('settings.imBot.ways.official')}
            hint={t('settings.imBot.ways.officialHint')}
            value={officialAdded ? t('settings.imBot.ways.added') : undefined}
            chevron={!officialAdded}
            disabled={officialAdded}
            onClick={officialAdded ? undefined : () => appNav.open('official')}
          />
        ) : null}
        {def.personal ? (
          <SettingsRow
            wrap
            title={t('settings.imBot.ways.personalSetupTitle')}
            hint={personalSetupHint()}
            value={mine?.configured ? t('settings.imBot.ways.added') : undefined}
            chevron={!mine?.configured}
            disabled={mine?.configured}
            onClick={mine?.configured ? undefined : () => appNav.open('setup')}
          />
        ) : null}
      </SettingsCard>
    );

    if (!nav.page) {
      const anyBot = officialAdded || !!mine?.configured || hasCompanionBots;
      content = (
        <>
          {appHeader(appName(def.id))}
          {anyBot ? (
            <SettingsSection title={t('settings.imBot.bots.title')} description={t('settings.imBot.bots.description')}>
              <SettingsCard>
                {officialAdded && theirs ? (
                  <SettingsRow
                    data-im-bot-row="official"
                    lead={<AppIcon icon={def.icon} />}
                    title={<span className="inline-flex min-w-0 items-center gap-2">
                      <span className="[overflow-wrap:anywhere]">{t('settings.imBot.ways.official')}</span>
                      <OfficialBadge />
                    </span>}
                    hint={<ImBotStatusText tone={OFFICIAL_TONE[theirs.tone]}>
                      {[theirs.label, theirs.enabled ? replySummary(theirs.companionBotId) : null].filter(Boolean).join(' · ')}
                    </ImBotStatusText>}
                    chevron
                    onClick={() => appNav.open('official')}
                  />
                ) : null}
                {mine?.configured ? (
                  <SettingsRow
                    data-im-bot-row="personal"
                    lead={<BotInitial name={personalName} />}
                    title={personalName}
                    hint={<ImBotStatusText tone={mine.tone}>
                      {[t(mine.labelKey), mine.tone === 'connected'
                        ? replySummary(def.id === 'wechat' ? wechatCompanion : replyTargets[def.id as keyof typeof replyTargets]?.companionBotId)
                        : null].filter(Boolean).join(' · ')}
                    </ImBotStatusText>}
                    chevron
                    onClick={() => appNav.open('personal')}
                  />
                ) : null}
                {companionRows ? <ImCompanionBotRows channel={companionRows as Exclude<BotImChannel, 'imessage'>} /> : null}
                <SettingsRow
                  data-im-bot-row="add"
                  lead={<SettingsRowIcon><Plus size={16} aria-hidden /></SettingsRowIcon>}
                  title={t('settings.imBot.bots.add')}
                  chevron
                  onClick={() => appNav.open('add')}
                />
              </SettingsCard>
            </SettingsSection>
          ) : (
            <SettingsSection title={t('settings.imBot.bots.emptyTitle')} description={t('settings.imBot.bots.emptyDescription')}>
              {ways}
            </SettingsSection>
          )}
        </>
      );
    } else if (nav.page === 'add') {
      content = (
        <>
          {appHeader(t('settings.imBot.bots.addTitle'))}
          {ways}
        </>
      );
    } else if (nav.page === 'official') {
      content = appHeader(t('settings.imBot.ways.official'), <OfficialBadge />);
      if (def.official && officialVisible(def)) officialShow = def.official;
    } else {
      if (nav.page === 'personal') {
        content = appHeader(personalName);
      } else if (nav.page === 'setup' && (def.id === 'telegram' || def.id === 'wecom' || def.id === 'dingtalk' || def.id === 'wechat')) {
        content = appHeader(t('settings.imBot.ways.personalSetupTitle'));
      }
      if (def.personal) {
        personalPart = def.id === 'wechat' ? <WechatBotSettings />
          : def.id === 'feishu' ? <FeishuBotSettings
              preferredService={entry?.id === 'imBot.lark' ? 'lark' : entry?.id === 'imBot.feishu' ? 'feishu' : null}
              searchActivation={activation} />
            : def.id === 'telegram' ? <TelegramBotSettings />
              : def.id === 'discord' ? <DiscordBotSettings />
                : def.id === 'wecom' ? <WecomBotSettings />
                  : <DingTalkBotSettings />;
      }
    }
  }

  const appHeaderShown = !!nav && nav.app !== 'projects' && nav.app !== 'change-all' && content !== null;

  return (
    <ImBotNavProvider value={appNav}>
      <SettingsPageScope>
        <div ref={rootRef} className={cn('flex min-w-0 flex-col', appHeaderShown && 'gap-9 [&>*:first-child]:-mb-3')}>
          {content}
          {cindyGroupAvailable || officialShow === 'projects' ? (
            <HookConnectionsSection projectTarget={projectTarget} show={officialShow} onSummary={cindyGroupAvailable ? setOfficial : undefined} />
          ) : null}
          {personalPart && nav && desktopOnlyTakeover(nav.app) && (
            <p className="text-13 text-[var(--text-secondary)]">{t('newChat.takeoverMask.desktopOnly')}</p>
          )}
          {personalPart}
        </div>
      </SettingsPageScope>
    </ImBotNavProvider>
  );
}

function OfficialBadge() {
  const { t } = useTranslation();
  return (
    <span className="shrink-0 rounded-full border border-[var(--settings-badge-border)] bg-[var(--settings-badge-bg)] px-2 py-px text-10 font-medium leading-[1.5] text-[var(--text-secondary)]">
      {t('settings.imBot.bots.officialBadge')}
    </span>
  );
}

function BotInitial({ name }: { name: string }) {
  const first = Array.from(name.replace(/^@/, '').trim())[0]?.toLocaleUpperCase() ?? '?';
  return (
    <SettingsRowIcon>
      <span aria-hidden className="text-13 font-medium leading-none">{first}</span>
    </SettingsRowIcon>
  );
}
