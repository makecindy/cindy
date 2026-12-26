import { Bot, ChevronDown, ChevronRight } from 'lucide-react';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useInRouterContext, useNavigate } from 'react-router-dom';

import {
  SettingsBlock,
  SettingsCard,
  SettingsPageHeader,
  SettingsPageScope,
  SettingsRow,
  SettingsRowIcon,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { BotImConnectionDialog, botImIdentityLabel } from '@/features/bots/BotImConnectionDialog';
import { useBotProfiles } from '@/features/bots/botStore';
import { botImConnectionApi } from '@/features/bots/botImConnectionClient';
import type { BotImChannel, BotImConnectionListPayload, BotImConnectionView } from '../../../shared/botImConnection';

export type ImProjectTarget = { alias: string; field: 'model' | 'permission' };

export interface ImBotNav {
  page: string | null;
  open(page: string): void;
  openProjects(target: ImProjectTarget): void;
  back(): void;
  appName?: string;
  companionConnections: readonly BotImConnectionView[];
  initialConnectionId?: string | null;
  consumeConnectionId?: () => void;
  applyCompanionConnections?: (next: BotImConnectionListPayload) => void;
}

const ImBotNavContext = createContext<ImBotNav>({
  page: null,
  open: () => {},
  openProjects: () => {},
  back: () => {},
  companionConnections: [],
});

export const ImBotNavProvider = ImBotNavContext.Provider;

export function useImBotNav(): ImBotNav {
  return useContext(ImBotNavContext);
}

export function ImBotSubPage({ title, description, children }: { title: ReactNode; description?: ReactNode; children: ReactNode }) {
  const { t } = useTranslation();
  const nav = useImBotNav();
  const backLabel = nav.appName
    ? t('settings.imBot.nav.backTo', { page: nav.appName })
    : t('settings.imBot.nav.back');
  return (
    <SettingsPageScope>
      <section className="flex min-w-0 flex-col">
        <SettingsPageHeader
          title={title}
          description={description}
          onBack={nav.back}
          backLabel={backLabel}
          backProps={{ title: backLabel }}
        />
        <div className="mt-6 flex min-w-0 flex-col gap-9">{children}</div>
      </section>
    </SettingsPageScope>
  );
}

export type ImBotStatusTone = 'connected' | 'progress' | 'attention' | 'error' | 'off';

const DOT_COLOR: Record<ImBotStatusTone, string> = {
  connected: 'var(--settings-badge-connected)',
  progress: 'var(--settings-badge-saved)',
  attention: 'var(--settings-badge-saved)',
  error: 'var(--settings-badge-error)',
  off: 'var(--settings-badge-needs-config)',
};

export function ImBotStatusText({ tone, children }: { tone: ImBotStatusTone; children: ReactNode }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" role="status" aria-live="polite">
      <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: DOT_COLOR[tone] }} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </span>
  );
}

export function ImBotSetupGuide({ title, steps, linkLabel, onOpenLink, settingId }: {
  title: string;
  steps: Array<{ title?: string; body: string }>;
  linkLabel?: string;
  onOpenLink?: () => void;
  settingId?: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="border-t border-[var(--settings-theme-card-border)] pt-3">
      <button data-setting-id={settingId} data-settings-search-action="Toggle the bot setup guide" type="button" onClick={() => setOpen(!open)} aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 bg-transparent p-0 text-left">
        <span className="text-13 font-medium text-[var(--settings-section-title)]">{title}</span>
        <span className="text-[var(--settings-section-desc)]">{open ? <ChevronDown size={16} /> : <ChevronRight size={16} />}</span>
      </button>
      {open ? (
        <div className="mt-3 flex flex-col gap-3">
          {steps.map((step, index) => (
            <div key={index} className="flex gap-3">
              <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-[var(--settings-badge-border)] bg-[var(--settings-badge-bg)] text-11 font-medium text-[var(--settings-section-title)]">
                {index + 1}
              </span>
              <div className="min-w-0">
                {step.title ? <div className="text-12 font-medium text-[var(--settings-section-title)]">{step.title}</div> : null}
                <div className="mt-0.5 text-12 leading-[1.6] text-[var(--settings-section-desc)]">{step.body}</div>
              </div>
            </div>
          ))}
          {linkLabel && onOpenLink ? (
            <button data-setting-id={settingId} data-settings-search-action="Open the external bot setup guide" type="button" onClick={onOpenLink}
              className="w-fit cursor-pointer bg-transparent p-0 text-12 font-medium text-[var(--settings-source-link)] underline decoration-[var(--settings-source-link)] decoration-1 underline-offset-2">
              {linkLabel}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ImBotPersonalWay({ id, children }: { id: string; children: ReactNode }) {
  return (
    <SettingsSection id={id} className="scroll-mt-4">
      {children}
    </SettingsSection>
  );
}

export function ImPersonalBotLayout({ id, receive, toCompanion, defaults, chats, more, connection }: {
  id: string;
  receive: ReactNode;
  toCompanion: boolean;
  defaults: ReactNode;
  chats?: ReactNode;
  more?: ReactNode;
  connection: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <div id={id} className="flex min-w-0 scroll-mt-4 flex-col gap-9">
      <SettingsCard>{receive}</SettingsCard>
      {toCompanion ? null : (
        <SettingsSection title={t('settings.imBot.sections.defaults')} description={t('settings.imBot.sections.defaultsHint')}>
          {defaults}
        </SettingsSection>
      )}
      {!chats ? null : (
        <SettingsSection title={t(toCompanion ? 'settings.imBot.chats.kindGroup' : 'settings.imBot.sections.chats')}
          description={toCompanion ? undefined : t('settings.imBot.sections.chatsHint')}>
          {chats}
        </SettingsSection>
      )}
      {more ? (
        <SettingsSection title={t('settings.imBot.sections.more')}>
          <SettingsCard>{more}</SettingsCard>
        </SettingsSection>
      ) : null}
      <SettingsSection title={t('settings.imBot.sections.connection')}>{connection}</SettingsSection>
    </div>
  );
}

export function ImBotBlockCard({ children }: { children: ReactNode }) {
  return (
    <SettingsCard>
      <SettingsBlock className="flex flex-col gap-5">{children}</SettingsBlock>
    </SettingsCard>
  );
}

export function ImProjectModelLinkRow({
  alias,
  summary,
  settingId,
}: {
  alias: string;
  summary?: ReactNode;
  settingId?: string;
}) {
  const { t } = useTranslation();
  const nav = useImBotNav();
  return (
    <SettingsRow
      data-setting-id={settingId}
      title={t('settings.imBot.rows.projectModel')}
      hint={t('settings.imBot.rows.projectModelHint')}
      value={summary}
      chevron
      onClick={() => nav.openProjects({ alias, field: 'model' })}
    />
  );
}

const COMPANION_CONN_TONE: Record<BotImConnectionView['status']['kind'], ImBotStatusTone> = {
  connected: 'connected',
  connecting: 'progress',
  conflict: 'attention',
  offline: 'off',
  idle: 'off',
  error: 'error',
};

export function ImCompanionBotRows({ channel }: { channel: Exclude<BotImChannel, 'imessage'> }) {
  const nav = useImBotNav();
  const inRouter = useInRouterContext();
  const connections = nav.companionConnections.filter((item) => item.channel === channel);
  if (connections.length === 0) return null;
  return inRouter
    ? <ImCompanionBotRowsWithNav connections={connections} />
    : <ImCompanionBotRowsBody connections={connections} />;
}

function ImCompanionBotRowsWithNav({
  connections,
}: {
  connections: readonly BotImConnectionView[];
}) {
  const navigate = useNavigate();
  return <ImCompanionBotRowsBody connections={connections} onOpenBot={(id) => navigate(`/bots/${encodeURIComponent(id)}?settings=1&settingsPage=channels`)} />;
}

function ImCompanionBotRowsBody({
  connections,
  onOpenBot,
}: {
  connections: readonly BotImConnectionView[];
  onOpenBot?: (botId: string) => void;
}) {
  const { t } = useTranslation();
  const nav = useImBotNav();
  const bots = useBotProfiles();
  const api = botImConnectionApi();
  const [openId, setOpenId] = useState<string | null>(null);

  useEffect(() => {
    if (!nav.initialConnectionId) return;
    if (connections.some((item) => item.id === nav.initialConnectionId)) {
      setOpenId(nav.initialConnectionId);
      nav.consumeConnectionId?.();
    }
  }, [connections, nav]);

  const rowTitle = (conn: BotImConnectionView) =>
    botImIdentityLabel(conn) || t('settings.imBot.list.companionBot');
  const activeConn = openId ? (connections.find((item) => item.id === openId) ?? null) : null;
  const activeBot = activeConn ? bots.find((item) => item.id === activeConn.botId) : undefined;
  const activeName = activeBot?.name ?? t('settings.imBot.replyTarget.missingCompanion');

  return (
    <>
      {connections.map((conn) => {
        const bot = bots.find((item) => item.id === conn.botId);
        const name = bot?.name ?? t('settings.imBot.replyTarget.missingCompanion');
        const statusLabel = t(`bots.channels.status.${conn.status.kind}`);
        return (
          <SettingsRow
            key={conn.id}
            lead={bot ? <BotAvatar bot={bot} size="sm" className="h-8 w-8" /> : <SettingsRowIcon><Bot size={16} aria-hidden /></SettingsRowIcon>}
            title={rowTitle(conn)}
            hint={
              <ImBotStatusText tone={COMPANION_CONN_TONE[conn.status.kind]}>
                {[statusLabel, t('settings.imBot.replyTarget.summary', { name })].join(' · ')}
              </ImBotStatusText>
            }
            chevron
            onClick={() => setOpenId(conn.id)}
          />
        );
      })}
      {activeConn ? (
        <BotImConnectionDialog
          key={activeConn.id}
          connection={activeConn}
          api={api}
          botName={activeName}
          title={rowTitle(activeConn)}
          open
          onOpenChange={(next) => { if (!next) setOpenId(null); }}
          onApplied={(next) => nav.applyCompanionConnections?.(next)}
          onOpenBot={activeBot && onOpenBot ? () => onOpenBot(activeBot.id) : undefined}
        />
      ) : null}
    </>
  );
}
