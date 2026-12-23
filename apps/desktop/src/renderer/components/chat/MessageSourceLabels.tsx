import { Bell, Monitor, Puzzle, Smartphone, Users } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import {
  useSessionNavigationIntent,
  useSessionNavigationMode,
} from '@/features/cc-agent/embeddedSessionNavigation';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { getStickySessionDeviceId } from '@/features/device-link/stickySessionOrigin';
import type { MessageAutomationOrigin } from '@/lib/ccAgent.types';
import {
  botGroupSourcePath,
  joinSourceTooltip,
  myDevicesFocusPath,
  resolveSourceDeviceDisplay,
  shouldShowSourceDeviceForViewer,
} from '@/lib/messageSourceLabel';
import { SHARE_SOURCE_ATTR } from '@/lib/shareConversationImage';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  isPeerSourcePluginId,
  messageSourceIdEntries,
  type MessageSourceDevice,
  type MessageSourcePlugin,
  type MessageSourceGroup,
} from '@cindy/maker-shared/message-source';

import { AutomationOriginBadge, MessageSourceLabelShell } from './AutomationOriginBadge';

export function MessageSourceDeviceBadge({ device }: { device: MessageSourceDevice }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const navigationMode = useSessionNavigationMode();
  const authDeviceId = useOptionalAuthDeviceId();
  const devices = useDeviceLinkDeviceList();
  if (!shouldShowSourceDeviceForViewer(device, { authDeviceId, devices })) return null;

  const display = resolveSourceDeviceDisplay(device, devices);
  const mobile = device.platform === 'mobile';
  const label = display.name
    ? t(
        mobile
          ? 'chat.userMessage.deviceSentMobileNamed'
          : 'chat.userMessage.deviceSentDesktopNamed',
        {
          name: display.name,
        },
      )
    : t(mobile ? 'chat.userMessage.deviceSentMobile' : 'chat.userMessage.deviceSentDesktop');
  const interactive = navigationMode !== 'sidebar-embedded';
  const Icon = mobile ? Smartphone : Monitor;
  return (
    <MessageSourceLabelShell
      kind="device"
      icon={<Icon size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />}
      label={label}
      tooltip={joinSourceTooltip([
        interactive && t('chat.userMessage.deviceViewSettings'),
        t('chat.userMessage.sourceIds.device', { id: device.deviceId }),
      ])}
      onOpen={
        interactive
          ? () => {
              if (display.present === false) {
                toast.info(t('chat.userMessage.deviceRemoved'));
                return;
              }
              navigate(myDevicesFocusPath(device.deviceId));
            }
          : null
      }
    />
  );
}

export function QueueSourceDeviceTag({ device, separator = false }: { device: MessageSourceDevice; separator?: boolean }) {
  const { t } = useTranslation();
  const authDeviceId = useOptionalAuthDeviceId();
  const devices = useDeviceLinkDeviceList();
  if (!shouldShowSourceDeviceForViewer(device, { authDeviceId, devices })) return null;
  const display = resolveSourceDeviceDisplay(device, devices);
  const mobile = device.platform === 'mobile';
  const label = display.name
    ? t(mobile ? 'chat.userMessage.deviceSentMobileNamed' : 'chat.userMessage.deviceSentDesktopNamed', {
        name: display.name,
      })
    : t(mobile ? 'chat.userMessage.deviceSentMobile' : 'chat.userMessage.deviceSentDesktop');
  const Icon = mobile ? Smartphone : Monitor;
  return (
    <span
      aria-label={label}
      className="relative top-px inline-flex min-w-0 max-w-[120px] shrink-0 items-center gap-1 text-12 leading-[1.25] text-[var(--text-secondary)]"
      title={joinSourceTooltip([label, t('chat.userMessage.sourceIds.device', { id: device.deviceId })])}
    >
      {separator && <span aria-hidden>·</span>}
      <Icon size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />
      <span className="truncate">{display.name ?? label}</span>
    </span>
  );
}

export function MessageSourcePluginBadge({
  plugin,
  hostSessionId,
}: {
  plugin: MessageSourcePlugin;
  hostSessionId?: string;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const navigationMode = useSessionNavigationMode();
  const remote = Boolean(getStickySessionDeviceId(hostSessionId));
  const isApp = plugin.pluginId.startsWith('mcp-app:');
  const isLocalApp = plugin.pluginId.startsWith('local-app:');
  const isPeer = isPeerSourcePluginId(plugin.pluginId);
  const interactive = navigationMode !== 'sidebar-embedded' && !remote && !plugin.pluginId.includes('::') && !isApp && !isLocalApp;
  return (
    <MessageSourceLabelShell
      kind="plugin"
      icon={isPeer
        ? <Bell size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />
        : <Puzzle size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />}
      label={
        isPeer
          ? plugin.name ? t('peerInbox.messageSource', { name: plugin.name }) : t('peerInbox.messageSourceUnnamed')
          : isLocalApp
          ? t('localAgent.messageSource', { name: plugin.name ?? plugin.pluginId.slice(10) })
          : isApp
          ? t('mcpApps.messageSource', { name: plugin.name ?? plugin.pluginId.slice(8) })
          : plugin.name
            ? t('chat.userMessage.pluginSentNamed', { name: plugin.name })
            : t('chat.userMessage.pluginSent')
      }
      tooltip={joinSourceTooltip([
        interactive && !isPeer && t('chat.userMessage.pluginViewDetail'),
        ...messageSourceIdEntries({ sourcePlugin: plugin }).map(({ kind, id }) =>
          t(`chat.userMessage.sourceIds.${kind}`, { id }),
        ),
      ])}
      onOpen={
        interactive ? () => navigate(isPeer ? '/messages' : `/plugins?ghost=${encodeURIComponent(plugin.pluginId)}`) : null
      }
    />
  );
}

export function MessageSourceLabels({
  automationOrigin,
  hookIm,
  sourceDevice,
  sourcePlugin,
  sourceGroup,
  hostSessionId,
  align = 'end',
}: {
  automationOrigin?: MessageAutomationOrigin;
  hookIm?: string;
  sourceDevice?: MessageSourceDevice;
  sourcePlugin?: MessageSourcePlugin;
  sourceGroup?: MessageSourceGroup;
  hostSessionId?: string;
  align?: 'start' | 'end';
}) {
  if (!automationOrigin && !sourceDevice && !sourcePlugin && !sourceGroup) return null;
  return (
    <div
      {...{ [SHARE_SOURCE_ATTR]: '' }}
      data-message-source-labels=""
      data-selection-quote-scope=""
      className={cn(
        'flex max-w-full flex-wrap items-center gap-x-3 gap-y-0.5 empty:hidden',
        align === 'start' ? 'justify-start' : 'justify-end',
      )}
    >
      {sourceGroup ? (
        <MessageSourceGroupBadge group={sourceGroup} />
      ) : sourcePlugin ? (
        <MessageSourcePluginBadge plugin={sourcePlugin} hostSessionId={hostSessionId} />
      ) : automationOrigin ? (
        <AutomationOriginBadge
          automationOrigin={automationOrigin}
          hostSessionId={hostSessionId}
          hookIm={hookIm}
        />
      ) : null}
      {sourceDevice ? <MessageSourceDeviceBadge device={sourceDevice} /> : null}
    </div>
  );
}

function MessageSourceGroupBadge({ group }: { group: MessageSourceGroup }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const navigationMode = useSessionNavigationMode();
  const reportSessionNavigation = useSessionNavigationIntent();
  const groupBasePath = botGroupSourcePath(group.groupId);
  const groupJumpPath = botGroupSourcePath(group.groupId, {
    messageId: group.messageId,
    threadRootId: group.threadRootId,
  });
  const interactive = navigationMode !== 'sidebar-embedded' && groupBasePath !== null && groupJumpPath !== null;
  return (
    <MessageSourceLabelShell
      kind="group"
      icon={<Users size={11} strokeWidth={1.75} aria-hidden className="shrink-0" />}
      label={
        group.name
          ? t('chat.userMessage.groupSentNamed', { name: group.name })
          : t('chat.userMessage.groupSent')
      }
      tooltip={joinSourceTooltip([
        interactive && t('chat.userMessage.groupViewChat'),
        t('chat.userMessage.sourceIds.group', { id: group.groupId }),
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
