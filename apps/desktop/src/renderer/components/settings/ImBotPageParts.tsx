/**
 * 「IM 机器人」页的共用零件(主页列表 → 聊天软件子页 → 更深一层的设置页)。
 *
 * 导航是页面内状态(ImBotSection 持有): 子页与更深一层都在同一个设置 tab 里换内容,
 * 返回按钮逐级退回。各渠道组件经 useImBotNav 打开自己的更深一层页面, 不直接改 URL。
 */

import { Bot, ChevronDown, ChevronRight } from 'lucide-react';
import { createContext, useContext, useState, type ReactNode } from 'react';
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
import { useBotProfiles } from '@/features/bots/botStore';
import { maskBotImContextId } from '@/features/bots/botImConnectionClient';
import type { BotImChannel, BotImConnectionView } from '../../../shared/botImConnection';

export interface ImBotNav {
  /** 当前打开的更深一层页面; null = 聊天软件子页本身。 */
  page: string | null;
  open(page: string): void;
  /** 从当前子页跳转到「项目与模型」，点返回时回到当前子页。 */
  openProjects(): void;
  back(): void;
  /** 当前所在聊天软件的名称(供更深一层页面的返回按钮标注上一级)。 */
  appName?: string;
  /** 本机已在「伙伴 → 消息平台」配置的伙伴专属机器人(只读展示，升级不丢设置)。 */
  companionConnections: readonly BotImConnectionView[];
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

/** 更深一层的设置页: 返回到聊天软件子页, 标题下 24px 开始内容。 */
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

/** 行内状态: 小圆点 + 一句话(颜色只在点上, 文字保持次级色便于阅读)。 */
export function ImBotStatusText({ tone, children }: { tone: ImBotStatusTone; children: ReactNode }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5" role="status" aria-live="polite">
      <span aria-hidden className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ backgroundColor: DOT_COLOR[tone] }} />
      <span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </span>
  );
}

/** 「怎么创建机器人」: 默认收起的步骤说明 + 外链。 */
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

/** 自己的机器人还没连上时的填写页外壳。id 是设置搜索的落点(personal-im-<channel>)。 */
export function ImBotPersonalWay({ id, children }: { id: string; children: ReactNode }) {
  return (
    <SettingsSection id={id} className="scroll-mt-4">
      {children}
    </SettingsSection>
  );
}

/**
 * 一个机器人的设置页（2026-11-30 主人定稿，参照微信群插件）：各平台同一套顺序 ——
 * 收到消息后 → 新任务默认（项目 / 模型 / 权限并排）→ 群聊和私聊（逐行展开单独改）→ 更多设置 → 连接。
 * 交给伙伴后「新任务默认」「群聊和私聊」收起：说什么、用什么模型都来自伙伴。各平台只填自己的内容。
 */
export function ImPersonalBotLayout({ id, receive, toCompanion, defaults, chats, more, connection }: {
  /** 设置搜索的落点(personal-im-<channel>)。 */
  id: string;
  receive: ReactNode;
  toCompanion: boolean;
  defaults: ReactNode;
  chats?: ReactNode;
  /** 「更多设置」里的几行(群聊里什么时候回复、名字和性格、通知……)；没有就不显示这一组。 */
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
      {toCompanion || !chats ? null : (
        <SettingsSection title={t('settings.imBot.sections.chats')} description={t('settings.imBot.sections.chatsHint')}>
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

/** 宽内容(表单、选择器、原有设置块)放进一张卡里, 保持与设置行同样的内边距。 */
export function ImBotBlockCard({ children }: { children: ReactNode }) {
  return (
    <SettingsCard>
      <SettingsBlock className="flex flex-col gap-5">{children}</SettingsBlock>
    </SettingsCard>
  );
}

/** 选了项目(或官方机器人使用「项目与模型」)时的「模型与权限」直达行，避免隐藏后找不到修改入口。 */
export function ImProjectModelLinkRow({
  summary,
  settingId,
}: {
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
      onClick={() => nav.openProjects()}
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

/**
 * 机器人列表里的伙伴专属机器人（在伙伴「消息平台」里配置，交给那位伙伴回复）。一行一个，标题是机器人自己的
 * 名字，提示里写状态与交给谁；点开去伙伴的设置。没有就什么都不渲染。
 */
export function ImCompanionBotRows({ channel }: { channel: Exclude<BotImChannel, 'imessage'> }) {
  const nav = useImBotNav();
  const inRouter = useInRouterContext();
  const connections = nav.companionConnections.filter((item) => item.channel === channel);
  if (connections.length === 0) return null;
  return inRouter
    ? <ImCompanionBotRowsWithNav channel={channel} connections={connections} />
    : <ImCompanionBotRowsBody channel={channel} connections={connections} />;
}

function ImCompanionBotRowsWithNav({
  channel,
  connections,
}: {
  channel: Exclude<BotImChannel, 'imessage'>;
  connections: readonly BotImConnectionView[];
}) {
  const navigate = useNavigate();
  return <ImCompanionBotRowsBody channel={channel} connections={connections} onOpenBot={(id) => navigate(`/bots/${encodeURIComponent(id)}?settings=1`)} />;
}

function ImCompanionBotRowsBody({
  channel,
  connections,
  onOpenBot,
}: {
  channel: Exclude<BotImChannel, 'imessage'>;
  connections: readonly BotImConnectionView[];
  onOpenBot?: (botId: string) => void;
}) {
  const { t } = useTranslation();
  const bots = useBotProfiles();
  return (
    <>
      {connections.map((conn) => {
        const bot = bots.find((item) => item.id === conn.botId);
        const name = bot?.name ?? t('settings.imBot.replyTarget.missingCompanion');
        const identity = conn.identity.username
          ? (channel === 'telegram' ? `@${conn.identity.username}` : conn.identity.username)
          : conn.botContextId
            ? maskBotImContextId(conn.botContextId)
            : null;
        const statusLabel = t(`bots.channels.status.${conn.status.kind}`);
        return (
          <SettingsRow
            key={conn.id}
            // 与列表里其他机器人同样带头像位; 伙伴专属机器人用交给的那位伙伴的头像。
            lead={bot ? <BotAvatar bot={bot} size="sm" className="h-8 w-8" /> : <SettingsRowIcon><Bot size={16} aria-hidden /></SettingsRowIcon>}
            title={identity ?? t('settings.imBot.list.companionBot')}
            hint={
              <ImBotStatusText tone={COMPANION_CONN_TONE[conn.status.kind]}>
                {[statusLabel, t('settings.imBot.replyTarget.summary', { name })].join(' · ')}
              </ImBotStatusText>
            }
            chevron={!!bot && !!onOpenBot}
            onClick={bot && onOpenBot ? () => onOpenBot(bot.id) : undefined}
          />
        );
      })}
    </>
  );
}
