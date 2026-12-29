import { useVisibleTaskKind } from '@/features/cc-agent/sidebar/localTaskMarks';
import type { ReactNode } from 'react';
import { isSharedTaskPeer, providerSharePickerState } from '@cindy/device-link';
import { Archive, Pencil, RadioTower, UsersRound } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import type { Session } from '@/lib/ccAgent.types';
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
import { useComposerDraftPresence } from '@/hooks/useComposerDraftPresence';
import { useSessionPausedQueue } from '@/hooks/useSessionPausedQueue';
import { useGhostSessionBusy } from '@/cindy-brain/ghostSessionActivityStore';
import { useSessionAttentionKind } from '@/lib/sessionAttentionStore';
import {
  mergeOrcaLeadAttentionKind,
  useOrcaLeadWorkerAttentionKind,
} from '../lib/orcaLeadWorkerAttention';
import { useSessionAttentionUrgency } from '../contexts/SessionAttentionUrgencyContext';
import { AttentionDot } from '@/components/sidebar/AttentionDot';
import {
  VendorIcon,
  engineIconKindOf,
  type EngineIconKind,
} from '@/components/sidebar/VendorIcon';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useProviderShareReceived } from '@/features/provider-share/providerShareStore';
import { useProviderShareAgentDevices } from '@/features/provider-share/useProviderShareAgentDevices';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { usePluginEngineIdentity } from '@/hooks/usePluginEngines';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { pluginEngineKeyFromProviderId } from '../../../../shared/pluginEngines';
import {
  isProviderShareAgentDeviceId,
  providerShareIdOfAgentDeviceId,
} from '../../../../shared/providerShare';
import { PluginSessionIcon } from './PluginSessionIcon';
import { SidebarRightStatusIndicator } from './SidebarRightStatusIndicator';
import { useCindyMakeActivity } from './useCindyMakeActivity';

function PluginEngineVendorIcon({
  providerId,
  deviceId,
  readRemote,
  ...iconProps
}: {
  providerId: string | null | undefined;
  deviceId?: string;
  readRemote?: boolean;
  remote?: boolean;
  size: number;
  running: boolean;
  colorClassName?: string;
}) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const effectiveDeviceId = deviceId && deviceId === selfDeviceId ? undefined : deviceId;
  const { name, iconDataUrl } = usePluginEngineIdentity(providerId, effectiveDeviceId, { readRemote });
  return <VendorIcon {...iconProps} vendor="acp" title={name} {...(iconDataUrl ? { iconDataUrl } : {})} />;
}

function SharedPluginEngineVendorIcon({
  providerId,
  shareDeviceId,
  taskDeviceId,
  taskDeviceConnected,
  ...iconProps
}: {
  providerId: string | null | undefined;
  shareDeviceId: string;
  taskDeviceId?: string;
  taskDeviceConnected: boolean;
  remote?: boolean;
  size: number;
  running: boolean;
  colorClassName?: string;
}) {
  const { received, loaded } = useProviderShareReceived();
  const shareId = providerShareIdOfAgentDeviceId(shareDeviceId);
  const share = shareId ? received.find((entry) => entry.shareId === shareId) : undefined;
  const directReadable = Boolean(
    share
    && providerSharePickerState(share) === 'available'
    && share.hostCapable
    && pluginEngineKeyFromProviderId(share.providerId) !== null,
  );
  const routed = Boolean(taskDeviceId && loaded && !share);
  const effectiveDeviceId = routed ? modelCatalogKey(shareDeviceId, taskDeviceId) : shareDeviceId;
  const readRemote = routed ? taskDeviceConnected : directReadable;
  const { name, iconDataUrl } = usePluginEngineIdentity(providerId, effectiveDeviceId, { readRemote });
  return <VendorIcon {...iconProps} vendor="acp" title={name} {...(iconDataUrl ? { iconDataUrl } : {})} />;
}

function AgentDeviceVendorIcon({
  deviceId,
  controlledTask,
  showSignal,
  ...iconProps
}: {
  deviceId: string;
  controlledTask: boolean;
  showSignal: boolean;
  vendor: EngineIconKind;
  size: number;
  running: boolean;
  colorClassName?: string;
}) {
  const { t } = useTranslation();
  const device = useDeviceLinkDeviceList()?.find((item) => item.deviceId === deviceId);
  const { nameFor: providerShareDeviceName } = useProviderShareAgentDevices();
  const name = device?.name || (controlledTask ? null : providerShareDeviceName(deviceId));
  const offline = device ? !device.online : false;
  return (
    <VendorIcon
      {...iconProps}
      remote={showSignal}
      title={
        name
          ? t(
              offline
                ? 'ccAgent.sessionHeader.agentDeviceOffline'
                : 'ccAgent.sessionHeader.agentDevice',
              { device: name },
            )
          : t('newChat.modelSelector.trigger.agentDeviceUnnamed')
      }
    />
  );
}

export interface SessionStatusIconProps {
  identityIcon?: ReactNode;
  identityIconKind?: 'project' | 'dialogue';
  hideHarness?: boolean;
  hideArchivedIcon?: boolean;
  hasSeparateStatusIndicator?: boolean;
  session: Session;
  isRunning: boolean;
  isAttached: boolean;
  hasAttentionNotification: boolean;
  isActive: boolean;
  size?: number;
  showAttentionDot?: boolean;
  attentionToneOverride?: 'error' | 'awaiting' | 'done';
  nameAttentionDot?: boolean;
}

export function SessionStatusIcon({
  identityIcon,
  identityIconKind,
  hideHarness = false,
  hideArchivedIcon = false,
  hasSeparateStatusIndicator = false,
  session,
  isRunning: isAgentRunning,
  isAttached,
  hasAttentionNotification,
  isActive,
  size,
  showAttentionDot = true,
  attentionToneOverride,
  nameAttentionDot = false,
}: SessionStatusIconProps) {
  const { t } = useTranslation();
  const isGhostBusy = useGhostSessionBusy(session.id);
  const cindyMakeActivity = useCindyMakeActivity(session);
  const isRunning = isAgentRunning || isGhostBusy || cindyMakeActivity != null;
  const vendor = engineIconKindOf(session.agentKind);
  const agentDeviceId =
    session.agentDeviceId && !session.remoteHostId ? session.agentDeviceId : null;
  const taskDeviceId = session.deviceLinkDeviceId ?? undefined;
  const isSharedTask = isSharedTaskPeer(taskDeviceId);
  const taskDeviceConnected =
    session.deviceLinkConnectionStatus !== 'disconnected'
    && session.deviceLinkConnectionStatus !== 'connecting';
  const sharedPluginDeviceId =
    !isSharedTask && agentDeviceId && isProviderShareAgentDeviceId(agentDeviceId)
      ? agentDeviceId
      : null;
  const isOrcaLead = isOrcaLeadSession(session);
  const isArchived = session.status === 'archived';
  const ownAttentionKind = useVisibleTaskKind(session.id, useSessionAttentionKind(session.id, session.deviceLinkDeviceId));
  const orcaWorkerAttentionKind = useOrcaLeadWorkerAttentionKind(session.id);
  const attentionKind = mergeOrcaLeadAttentionKind(ownAttentionKind, orcaWorkerAttentionKind);
  const hasAttentionDot =
    hasAttentionNotification || ownAttentionKind !== undefined || orcaWorkerAttentionKind !== undefined;
  const isUrgentFromContext = useSessionAttentionUrgency(session.id, session.deviceLinkDeviceId);
  const attentionTone =
    attentionToneOverride ??
    (isUrgentFromContext || attentionKind === 'error'
      ? 'error'
      : attentionKind === 'awaiting'
        ? 'awaiting'
        : 'done');
  const hasDraft = useComposerDraftPresence(session.id);
  const hasPausedQueue = useSessionPausedQueue(session.id);
  const showDraftIndicator = (hasDraft || hasPausedQueue) && !isActive;
  const draftIndicatorLabel = hasDraft
    ? t('ccAgent.sidebar.hasDraft')
    : t('ccAgent.sidebar.hasPausedQueue');

  const showArchivedIcon = isArchived && !hideArchivedIcon;
  const hideVendor = hideHarness && session.source !== 'plugin-page' && !identityIcon && !showArchivedIcon && !isAttached;
  const showRunningIndicator = hideVendor && !hasSeparateStatusIndicator && isRunning;
  const showProjectRunningRing = Boolean(identityIcon) && identityIconKind === 'project' && isRunning;
  const projectRingIsPrimaryStatus = showProjectRunningRing && !hasSeparateStatusIndicator;
  if (hideVendor && !showRunningIndicator && !showDraftIndicator && !(showAttentionDot && hasAttentionDot)) return null;

  const attentionDotName = !nameAttentionDot || !showAttentionDot || !hasAttentionDot
    ? null
    : attentionTone === 'error'
      ? t('ccAgent.sidebar.status.error', 'Failed — click to view')
      : attentionTone === 'awaiting'
        ? t('ccAgent.sidebar.status.needsAttention', 'Awaiting your input')
        : t('ccAgent.sidebar.status.done', 'Completed — click to view');

  const icon = (
    <span className={cn("relative shrink-0 inline-flex items-center justify-center", identityIcon ? (size ? undefined : "size-4") : "size-3")} aria-hidden={showRunningIndicator || projectRingIsPrimaryStatus ? undefined : true}>
      {identityIcon ? (
        identityIconKind === 'dialogue' ? (
          <span
            className={cn(
              'inline-flex shrink-0',
              isRunning
                ? 'text-[var(--status-bar-accent)] session-status-breathing'
                : isActive
                  ? 'text-sidebar-item-active-foreground/70'
                  : 'text-[var(--cmd-palette-item-meta)]',
            )}
          >
            {identityIcon}
          </span>
        ) : (
          identityIcon
        )
      ) : (session.source === 'plugin-page' ? (
        <PluginSessionIcon source={session.pluginSession} deviceId={taskDeviceId} size={size ?? 12} />
      ) : showArchivedIcon ? (
        <Archive
          size={size ?? 12}
          strokeWidth={1.75}
          className={
            isActive
              ? 'text-[var(--sidebar-item-active-foreground)]'
              : 'text-[var(--cmd-palette-item-meta)]'
          }
        />
      ) : isOrcaLead ? (
        hideVendor ? null : (
          <span
            className={cn(
              'inline-flex shrink-0',
              isRunning
                ? 'text-[var(--status-bar-accent)]'
                : isActive
                  ? 'text-[var(--sidebar-item-active-foreground)]'
                  : 'text-[var(--cmd-palette-item-meta)]',
              isRunning && 'session-status-breathing',
            )}
          >
            <UsersRound size={size ?? 13} strokeWidth={1.75} className="shrink-0" />
          </span>
        )
      ) : isAttached ? (
        <span
          className={cn(
            'inline-flex shrink-0',
            isRunning
              ? 'text-[var(--status-bar-accent)]'
              : isActive
                ? 'text-[var(--sidebar-item-active-foreground)]'
                : 'text-[var(--cmd-palette-item-meta)]',
            isRunning && 'session-status-breathing',
          )}
        >
          <RadioTower size={size ?? 12} strokeWidth={1.75} className="shrink-0" />
        </span>
      ) : hideVendor ? null : vendor === 'acp' ? (
        sharedPluginDeviceId ? (
          <SharedPluginEngineVendorIcon
            providerId={session.providerId}
            shareDeviceId={sharedPluginDeviceId}
            taskDeviceId={taskDeviceId}
            taskDeviceConnected={taskDeviceConnected}
            remote={!(showAttentionDot && hasAttentionDot)}
            size={size ?? 12}
            running={isRunning}
            colorClassName={isActive ? 'text-[var(--sidebar-item-active-foreground)]' : undefined}
          />
        ) : (
          <PluginEngineVendorIcon
            providerId={session.providerId}
            deviceId={isSharedTask ? taskDeviceId : (agentDeviceId ?? taskDeviceId)}
            readRemote={isSharedTask ? false : (agentDeviceId ? true : taskDeviceConnected)}
            remote={!!agentDeviceId && !(showAttentionDot && hasAttentionDot)}
            size={size ?? 12}
            running={isRunning}
            colorClassName={isActive ? 'text-[var(--sidebar-item-active-foreground)]' : undefined}
          />
        )
      ) : agentDeviceId ? (
        <AgentDeviceVendorIcon
          deviceId={agentDeviceId}
          controlledTask={Boolean(session.deviceLinkDeviceId)}
          showSignal={!(showAttentionDot && hasAttentionDot)}
          vendor={vendor}
          size={size ?? (vendor === 'cc' ? 13 : 12)}
          running={isRunning}
          colorClassName={isActive ? 'text-[var(--sidebar-item-active-foreground)]' : undefined}
        />
      ) : (
        <VendorIcon
          vendor={vendor}
          size={size ?? (vendor === 'cc' ? 13 : 12)}
          running={isRunning}
          colorClassName={isActive ? 'text-[var(--sidebar-item-active-foreground)]' : undefined}
        />
      ))}
      {showProjectRunningRing && (
        <span
          data-project-icon-running="true"
          data-size={size !== undefined && size <= 13 ? 'sm' : undefined}
          data-sidebar-right-status={projectRingIsPrimaryStatus ? 'running' : undefined}
          role={projectRingIsPrimaryStatus ? 'img' : undefined}
          aria-label={projectRingIsPrimaryStatus ? t('ccAgent.sidebar.status.running', 'Running') : undefined}
          title={projectRingIsPrimaryStatus ? t('ccAgent.sidebar.status.running', 'Running') : undefined}
          aria-hidden={projectRingIsPrimaryStatus ? undefined : true}
          className="project-icon-running-ring"
        />
      )}
      {showRunningIndicator && (
        <SidebarRightStatusIndicator kind="running" isActive={isActive} className="size-3" />
      )}
      {showAttentionDot && hasAttentionDot && (
        <AttentionDot size={6} tone={attentionTone} className="absolute -top-0.5 -right-0.5" />
      )}
      {showDraftIndicator && (
        <span
          className="absolute -bottom-0.5 -right-0.5 text-[var(--sidebar-draft-indicator)]"
          aria-label={draftIndicatorLabel}
          title={draftIndicatorLabel}
          role="img"
        >
          <Pencil size={8} strokeWidth={2.25} aria-hidden />
        </span>
      )}
    </span>
  );

  return (
    <>
      {attentionDotName && <span className="sr-only">{attentionDotName}</span>}
      {icon}
    </>
  );
}
