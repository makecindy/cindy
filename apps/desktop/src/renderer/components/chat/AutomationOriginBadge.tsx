import { useSyncExternalStore, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, MessageSquare, Send, Timer } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { BotAvatar } from '@/features/bots/BotAvatar';
import { useBotProfiles } from '@/features/bots/botStore';
import {
  useGuardedSessionNavigate,
  useSessionNavigationIntent,
  useSessionNavigationMode,
} from '@/features/cc-agent/embeddedSessionNavigation';
import {
  remoteProjectsStore,
  useRemoteSessionTitle,
} from '@/features/device-link/remoteProjectsStore';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import { scheduleFocusPath } from '@/features/scheduler/lib/scheduleSessionBinding';
import type { MessageAutomationOrigin } from '@/lib/ccAgent.types';
import {
  hookConnectionNameFromOrigin,
  isHookSchedulerOrigin,
} from '@/lib/messageAutomationOrigin';
import { botGroupSourcePath, joinSourceTooltip } from '@/lib/messageSourceLabel';
import { parseSourceSessionTarget } from '@cindy/maker-shared/message-source';
import { sessionsStore } from '@/lib/sessionsStore';
import { SHARE_EXCLUDE_ATTR } from '@/lib/shareConversationImage';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';

import { buildSessionDeepLink, buildSessionMessageDeepLink } from '@/lib/deepLink';
import { useSessionLinkTarget } from './SessionLinkChip';
import { CHAT_COLOR_TRANSITION_CLASS, CHAT_FOCUS_CLASS } from './chatChrome';

import { imLabel } from './HookTaskCard';

function useLiveSessionTitle(sessionId: string | undefined, remote: boolean): string | null {
  const localTitle = useSyncExternalStore(
    (onChange) => sessionsStore.subscribe(onChange),
    () => (sessionId && !remote ? sessionsStore.getTitleById(sessionId) : null),
  );
  const remoteTitle = useRemoteSessionTitle(remote ? sessionId : undefined);
  return remote ? remoteTitle : localTitle;
}

const sourceLabelClassName =
  'inline-flex max-w-full items-center gap-1 text-11 text-[var(--cmd-palette-item-meta)]';

export function MessageSourceLabelShell({
  kind,
  icon,
  label,
  tooltip,
  onOpen,
  underlined = false,
}: {
  kind: string;
  icon: ReactNode;
  label: string;
  tooltip?: string;
  onOpen?: (() => void) | null;
  underlined?: boolean;
}) {
  const content = (
    <>
      {icon}
      <span className={cn('min-w-0 truncate', underlined && onOpen && 'underline underline-offset-2')}>
        {label}
      </span>
    </>
  );
  if (!onOpen) {
    return (
      <span data-message-origin={kind} title={tooltip} className={sourceLabelClassName}>
        {content}
      </span>
    );
  }
  return (
    <button
      type="button"
      data-split-pane-route-action=""
      data-message-origin={kind}
      title={tooltip}
      onClick={onOpen}
      className={cn(
        sourceLabelClassName,
        'cursor-pointer hover:text-foreground transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
      )}
    >
      {content}
    </button>
  );
}

export function hasAutomationOriginBadge(origin: MessageAutomationOrigin): boolean {
  return !(origin.kind === 'session' && origin.orca && !origin.senderSessionId);
}

export function AutomationOriginBadge({
  automationOrigin,
  hostSessionId,
  hookIm,
}: {
  automationOrigin: MessageAutomationOrigin;
  hostSessionId?: string;
  hookIm?: string;
}) {
  const { t } = useTranslation();
  const navigate = useGuardedSessionNavigate();
  const navigationMode = useSessionNavigationMode();
  const reportSessionNavigation = useSessionNavigationIntent();
  const senderSessionId =
    automationOrigin.kind === 'session' ? automationOrigin.senderSessionId : undefined;
  const senderMessageClientId =
    automationOrigin.kind === 'session' ? automationOrigin.senderMessageClientId : undefined;
  const sourceTarget = parseSourceSessionTarget(senderSessionId);
  const { openTarget: openCrossDeviceTarget } = useSessionLinkTarget(
    sourceTarget?.deviceId
      ? senderMessageClientId
        ? buildSessionMessageDeepLink(sourceTarget.sessionId, senderMessageClientId, {
            deviceId: sourceTarget.deviceId,
          })
        : buildSessionDeepLink(sourceTarget.sessionId, { deviceId: sourceTarget.deviceId })
      : '',
  );
  const botProfiles = useBotProfiles();
  const hostDeviceId = getStickySessionDeviceId(hostSessionId);
  const liveSenderTitle = useLiveSessionTitle(sourceTarget?.deviceId ? undefined : senderSessionId, Boolean(hostDeviceId));
  const senderBot =
    automationOrigin.kind === 'session' && automationOrigin.senderBotId
      ? (() => {
          const profile = hostDeviceId || sourceTarget?.deviceId
            ? undefined
            : botProfiles.find((item) => item.id === automationOrigin.senderBotId);
          return {
            name: profile?.name || automationOrigin.senderBotName || automationOrigin.senderBotId,
            avatar: profile?.avatar ?? null,
            avatarColor: profile?.avatarColor ?? null,
          };
        })()
      : null;

  if (!hasAutomationOriginBadge(automationOrigin)) return null;

  const { groupRequest, groupThread, senderBotId } =
    automationOrigin.kind === 'session' ? automationOrigin : {};
  const groupOrigin = groupRequest ?? groupThread;
  if (groupOrigin) {
    const groupBasePath = botGroupSourcePath(groupOrigin.groupId);
    const groupJumpPath = botGroupSourcePath(groupOrigin.groupId, {
      messageId: groupOrigin.messageId,
      threadRootId: groupOrigin.threadRootId,
    });
    const interactive = navigationMode !== 'sidebar-embedded' && groupBasePath !== null && groupJumpPath !== null;
    return (
      <MessageSourceLabelShell
        kind={groupRequest ? 'group-request' : 'group-thread'}
        icon={<MessageSquare size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />}
        label={t(
          groupRequest ? 'chat.userMessage.groupRequestSent' : 'chat.userMessage.groupThreadSent',
          {
            name: groupOrigin.speakerName ?? groupOrigin.speakerId,
            group: groupOrigin.groupName ?? groupOrigin.groupId,
          },
        )}
        tooltip={joinSourceTooltip([
          interactive && t('chat.userMessage.groupViewChat'),
          t('chat.userMessage.sourceIds.group', { id: groupOrigin.groupId }),
          t('chat.userMessage.sourceIds.member', { id: groupOrigin.speakerId }),
          !groupRequest &&
            senderBotId &&
            t('chat.userMessage.sourceIds.teammate', { id: senderBotId }),
        ])}
        underlined={interactive}
        onOpen={
          interactive
            ? () => {
                reportSessionNavigation?.(groupBasePath, groupBasePath);
                navigate(groupJumpPath);
              }
            : null
        }
      />
    );
  }

  if (automationOrigin.kind === 'scheduler' && isHookSchedulerOrigin(automationOrigin)) {
    const channel = hookIm ? imLabel(hookIm, t) : hookConnectionNameFromOrigin(automationOrigin);
    return (
      <MessageSourceLabelShell
        kind="hook"
        icon={<MessageSquare size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />}
        label={t('chat.userMessage.hookChannelFrom', { channel: channel ?? 'Hook' })}
      />
    );
  }

  let label: string;
  let viewTitle: string;
  const idLines: string[] = [];
  let open: (() => void) | null;
  if (automationOrigin.kind === 'session') {
    const targetSessionId = automationOrigin.senderSessionId;
    const senderTitle = liveSenderTitle ?? automationOrigin.senderSessionTitle;
    label = senderBot
      ? t('chat.userMessage.botSentNamed', { name: senderBot.name })
      : senderTitle
        ? t('chat.userMessage.sessionSentNamed', { name: senderTitle })
        : t('chat.userMessage.sessionSent');
    viewTitle = t('chat.userMessage.sessionViewSource');
    if (automationOrigin.senderBotId) {
      idLines.push(t('chat.userMessage.sourceIds.teammate', { id: automationOrigin.senderBotId }));
    }
    if (targetSessionId) {
      idLines.push(t('chat.userMessage.sourceIds.session', { id: targetSessionId }));
    }
    open = sourceTarget?.deviceId
      ? () => {
          void openCrossDeviceTarget(false).catch(() => toast.error(t('chat.markdownRenderer.openLinkFailed')));
        }
      : targetSessionId && sourceTarget
      ? () => {
          if (hostDeviceId) remoteProjectsStore.pinSessionOrigin(hostDeviceId, targetSessionId);
          reportSessionNavigation?.(targetSessionId, targetSessionId);
          const route = `/cc-agent/${encodeURIComponent(targetSessionId)}`;
          if (senderMessageClientId) {
            navigate(route, {
              state: {
                searchJump: {
                  kind: 'conversation-search',
                  sessionId: targetSessionId,
                  messageId: senderMessageClientId,
                  messageIdKind: 'clientId',
                  messageClientId: senderMessageClientId,
                },
              },
            });
            return;
          }
          navigate(route);
        }
      : null;
  } else {
    const scheduleId = automationOrigin.scheduleId?.trim();
    label = automationOrigin.scheduleName
      ? t('chat.userMessage.automationSentNamed', { name: automationOrigin.scheduleName })
      : t('chat.userMessage.automationSent');
    viewTitle = t('chat.userMessage.automationViewTask');
    if (scheduleId) {
      idLines.push(t('chat.userMessage.sourceIds.automation', { id: scheduleId }));
    }
    open = scheduleId ? () => navigate(scheduleFocusPath(scheduleId)) : null;
  }

  const Icon = automationOrigin.kind === 'session' ? Send : Timer;
  const interactive = navigationMode !== 'sidebar-embedded' && open !== null;
  return (
    <MessageSourceLabelShell
      kind={senderBot ? 'bot' : automationOrigin.kind}
      icon={
        senderBot ? (
          <BotAvatar bot={senderBot} size="xs" className="h-3.5 w-3.5 text-10" />
        ) : (
          <Icon size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />
        )
      }
      label={label}
      tooltip={joinSourceTooltip([interactive && viewTitle, ...idLines])}
      onOpen={interactive ? open : null}
    />
  );
}

export function AutomationRequestPill({
  automationOrigin,
  expanded,
  onToggle,
}: {
  automationOrigin: MessageAutomationOrigin;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const scheduleName = automationOrigin.kind === 'scheduler' ? automationOrigin.scheduleName?.trim() : undefined;
  const scheduleId = automationOrigin.kind === 'scheduler' ? automationOrigin.scheduleId?.trim() : undefined;
  const label = scheduleName
    ? t('chat.userMessage.automationSentNamed', { name: scheduleName })
    : t('chat.userMessage.automationSent');
  const tooltip = joinSourceTooltip([
    label,
    scheduleId && t('chat.userMessage.sourceIds.automation', { id: scheduleId }),
  ]);
  return (
    <button
      type="button"
      data-testid="automation-request-pill"
      aria-label={label}
      data-message-origin="scheduler"
      aria-expanded={expanded}
      title={tooltip}
      onClick={onToggle}
      className={cn(
        sourceLabelClassName,
        '-mx-1 min-w-0 cursor-pointer rounded px-1 py-0.5 hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]',
        CHAT_FOCUS_CLASS,
        CHAT_COLOR_TRANSITION_CLASS,
      )}
    >
      <Timer size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />
      <span className="automation-label min-w-0 truncate" data-has-name={scheduleName ? '' : undefined}>{label}</span>
      {scheduleName && <span className="automation-name hidden min-w-0 truncate">{scheduleName}</span>}
      {expanded
        ? <ChevronDown size={11} aria-hidden className="shrink-0 opacity-70" />
        : <ChevronRight size={11} aria-hidden className="shrink-0 opacity-70" />}
    </button>
  );
}

export function AutomationRequestOpen({
  automationOrigin,
}: {
  automationOrigin: MessageAutomationOrigin;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const navigationMode = useSessionNavigationMode();
  const scheduleId = automationOrigin.kind === 'scheduler' ? automationOrigin.scheduleId?.trim() : undefined;
  if (!scheduleId || navigationMode === 'sidebar-embedded') return null;
  return (
    <button
      type="button"
      data-split-pane-route-action=""
      data-testid="automation-request-open"
      {...{ [SHARE_EXCLUDE_ATTR]: '' }}
      onClick={() => navigate(scheduleFocusPath(scheduleId))}
      className={cn(
        'inline-flex cursor-pointer items-center gap-0.5 rounded-[4px] text-12 text-[var(--text-secondary)] hover:text-[var(--msg-assistant-text)]',
        CHAT_FOCUS_CLASS,
        CHAT_COLOR_TRANSITION_CLASS,
      )}
    >
      {t('chat.userMessage.automationViewTask')}
      <ChevronRight size={12} aria-hidden className="shrink-0" />
    </button>
  );
}
