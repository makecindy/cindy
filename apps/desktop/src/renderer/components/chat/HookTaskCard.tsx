import '@/styles/chatContentDirection.css';
import { useId, useState } from 'react';
import { ChevronRight, MessageSquare, Send } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { MessageSourcePlugin } from '@cindy/maker-shared/message-source';
import { useInstalledGhostByInstance } from '@/cindy-brain/useInstalledGhosts';
import { imEntrancePluginName } from '@/components/settings/ImPluginEntrances';
import { GhostPluginIcon } from '@/features/plugin/GhostPluginIcon';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { SHARE_SOURCE_ATTR } from '@/lib/shareConversationImage';
import { cn } from '@/lib/utils';
import { Collapse } from '@/components/ui/collapse';
import SlackIcon from './SlackIcon';
import XIcon from './XIcon';
import {
  isImMessageCount,
  type ImMessageOrigin,
  type ImMessageSource,
} from '../../../shared/imMessageSource';
import { displayImContext, isOwnImSender } from './userMessageDisplayText';
import { mayExceedVisualLineThreshold, useUserMessageAutoCollapse } from './userMessageCollapse';

type ThreadContextEntry = NonNullable<ImMessageSource['threadContext']>[number];

interface HookTaskCardProps {
  im: string;
  platformName?: string;
  platformIcon?: { id: string; dataUrl: string };
  origin?: ImMessageOrigin;
  userText: string;
  collapseUserText?: boolean;
  threadContext?: ThreadContextEntry[];
  groupContext?: string | null;
  replyContext?: string;
  groupMessageCount?: number;
  replyMessageCount?: number;
}

export function ImIcon({ im }: { im: string }) {
  switch (im) {
    case 'slack':
      return <SlackIcon className="w-[14px] h-[14px] shrink-0 text-[var(--text-primary)]" />;
    case 'telegram':
      return <Send size={14} strokeWidth={1.75} className="shrink-0 text-[var(--text-primary)]" />;
    case 'x':
      return <XIcon className="w-[14px] h-[14px] shrink-0 text-[var(--text-primary)]" />;
    default:
      return (
        <MessageSquare
          size={14}
          strokeWidth={1.75}
          className="shrink-0 text-[var(--text-primary)]"
        />
      );
  }
}

const disclosureClassName =
  'inline-flex min-h-6 min-w-6 items-center py-1 w-fit cursor-pointer text-12 text-[var(--text-tertiary)] hover:text-[var(--text-secondary)] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]';

export function imLabel(im: string, t: TFunction): string {
  switch (im) {
    case 'slack':
      return t('settings.tina.prefs.providerSlack');
    case 'telegram':
      return t('settings.tina.prefs.providerTelegram');
    case 'x':
      return t('settings.tina.prefs.providerX');
    case 'feishu':
      return t('settings.feishuBot.services.feishu');
    case 'lark':
      return t('settings.feishuBot.services.lark');
    case 'imessage':
      return t('bots.channels.platform.imessage');
    case 'discord':
      return t('settings.tina.prefs.providerDiscord');
    case 'wechat':
      return t('login.social.wechat');
    case 'wecom':
      return t('settings.wecomBot.serviceName');
    case 'dingtalk':
      return t('settings.dingtalkBot.serviceName');
    case 'taptap':
      return t('settings.tina.prefs.providerTaptap');
    default:
      return im;
  }
}

export function hookTaskCardHeading(
  im: string,
  origin: ImMessageOrigin | undefined,
  t: TFunction,
  platformName?: string,
): { label: string; title?: string } {
  const platform = platformName ?? imLabel(im, t);
  const sender = origin?.sender;
  if (isOwnImSender(origin)) return { label: t('chat.threadContext.cindyFrom', { platform }) };
  const name = sender?.name?.trim() || sender?.id || t('chat.threadContext.unknownSender');
  const title = sender?.id;
  if (origin?.chat?.kind === 'direct') {
    return { label: t('chat.threadContext.guestFromDm', { name, platform }), ...(title ? { title } : {}) };
  }
  const group = origin?.chat?.name?.trim();
  return {
    label: group
      ? t('chat.threadContext.memberFromGroup', { name, platform, group })
      : t('chat.threadContext.memberFromPlatform', { name, platform }),
    ...(title ? { title } : {}),
  };
}

export function usePluginRelayPlatform(
  im: string | undefined,
  source: MessageSourcePlugin | undefined,
  sessionId: string | undefined,
) {
  const relaySource = source?.relay && source.relay.platform === im ? source : undefined;
  const installed = useInstalledGhostByInstance(!getStickySessionDeviceId(sessionId) ? relaySource?.pluginId : undefined);
  return {
    name: installed ? imEntrancePluginName(installed) : relaySource?.name,
    icon: installed?.iconDataUrl && relaySource ? { id: relaySource.pluginId, dataUrl: installed.iconDataUrl } : undefined,
  };
}

export default function HookTaskCard({
  im,
  platformName,
  platformIcon,
  origin,
  userText,
  collapseUserText = false,
  threadContext,
  groupContext,
  replyContext,
  groupMessageCount,
  replyMessageCount,
}: HookTaskCardProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const [bodyExpanded, setBodyExpanded] = useState(false);
  const measureBody = collapseUserText && mayExceedVisualLineThreshold(userText);
  const { mirrorRef, shouldCollapse } = useUserMessageAutoCollapse(userText, measureBody);
  const contextId = useId();
  const entries = threadContext ?? [];
  const hasGroupContext = typeof groupContext === 'string' && Boolean(groupContext.trim());
  const hasReplyContext = typeof replyContext === 'string' && Boolean(replyContext.trim());
  const replyCount = !hasReplyContext
    ? entries.length
    : isImMessageCount(replyMessageCount)
      ? replyMessageCount + entries.length
      : undefined;
  const groupCount = !hasGroupContext
    ? 0
    : isImMessageCount(groupMessageCount)
      ? groupMessageCount
      : undefined;
  const totalCount =
    replyCount !== undefined && groupCount !== undefined ? replyCount + groupCount : undefined;

  return (
    <div
      className={cn(
        'w-full rounded-xl overflow-hidden pt-2.5',
        'bg-[var(--msg-tool-card-bg)]',
        'border border-[var(--msg-tool-card-border)]',
      )}
    >
      <div
        {...{ [SHARE_SOURCE_ATTR]: '' }}
        className="flex items-center gap-2 px-3.5 pb-1.5"
      >
        {platformIcon && platformName ? (
          <GhostPluginIcon iconId={platformIcon.id} iconName={platformName} iconDataUrl={platformIcon.dataUrl} size="menu" />
        ) : <ImIcon im={platformName ? '' : im} />}
        {(() => {
          const heading = hookTaskCardHeading(im, origin, t, platformName);
          return (
            <span
              className="min-w-0 truncate text-13 font-medium text-[var(--text-primary)]"
              title={heading.title}
            >
              {heading.label}
            </span>
          );
        })()}
      </div>

      <div className="px-3.5 pb-3 flex flex-col gap-2">
        <div className="relative text-14 leading-[1.6] text-[var(--text-primary)] whitespace-pre-wrap [overflow-wrap:anywhere]">
          {measureBody && (
            <div
              ref={mirrorRef}
              aria-hidden="true"
              className="chat-content-text invisible absolute inset-x-0 top-0 max-h-0 overflow-hidden"
            >
              {userText}
            </div>
          )}
          <div data-selection-quote-body="" className={cn('chat-content-text', shouldCollapse && !bodyExpanded && 'line-clamp-10')}>{userText}</div>
          {shouldCollapse && (
            <button
              type="button"
              aria-expanded={bodyExpanded}
              onClick={() => setBodyExpanded((value) => !value)}
              className={cn(disclosureClassName, 'mt-2')}
            >
              {t(
                bodyExpanded
                  ? 'chat.userMessage.collapseLongMessage'
                  : 'chat.userMessage.expandLongMessage',
              )}
            </button>
          )}
        </div>

        {(entries.length > 0 || hasReplyContext || hasGroupContext) && (
          <>
            <button
              type="button"
              aria-expanded={expanded}
              aria-controls={expanded ? contextId : undefined}
              onClick={() => setExpanded((v) => !v)}
              className={cn(disclosureClassName, 'gap-1.5 font-medium text-left')}
            >
              <ChevronRight
                size={12}
                className={cn(
                  'shrink-0',
                  'transition-transform duration-[var(--motion-fast,150ms)]',
                  expanded && 'rotate-90',
                )}
              />
              <span>
                {totalCount !== undefined
                  ? t('chat.threadContext.attachedContextCount', { count: totalCount })
                  : t('chat.threadContext.attachedContext')}
              </span>
            </button>
            <Collapse open={expanded} id={contextId} className="-mt-2" innerClassName="pt-2">
              <div className="flex flex-col gap-3 pl-[18px] text-12 leading-[1.5] text-[var(--text-secondary)] break-words">
                {(entries.length > 0 || hasReplyContext) && (
                  <section aria-labelledby={`${contextId}-replies`} className="flex flex-col gap-1">
                    <h4
                      id={`${contextId}-replies`}
                      className="font-medium text-[var(--text-tertiary)]"
                    >
                      {replyCount !== undefined
                        ? t('chat.threadContext.referencedMessages', { count: replyCount })
                        : t('chat.threadContext.referencedContext')}
                    </h4>
                    {hasReplyContext && <div className="chat-content-text whitespace-pre-wrap">{displayImContext(im, replyContext, 'reply')}</div>}
                    {entries.map((entry, i) => (
                      <div key={i} className="chat-content-text whitespace-pre-wrap">
                        <bdi className="font-semibold">[{entry.author}]</bdi> {displayImContext(im, entry.text, 'reply')}
                      </div>
                    ))}
                  </section>
                )}
                {hasGroupContext && (
                  <section aria-labelledby={`${contextId}-group`} className="flex flex-col gap-1">
                    <h4
                      id={`${contextId}-group`}
                      className="font-medium text-[var(--text-tertiary)]"
                    >
                      {groupCount !== undefined
                        ? t('chat.threadContext.groupBackgroundCount', { count: groupCount })
                        : t('chat.threadContext.groupBackground')}
                    </h4>
                    <div className="chat-content-text whitespace-pre-wrap">{displayImContext(im, groupContext, 'group')}</div>
                  </section>
                )}
              </div>
            </Collapse>
          </>
        )}
      </div>
    </div>
  );
}
