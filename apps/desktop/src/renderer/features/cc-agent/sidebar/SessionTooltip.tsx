import { prNumberLabel } from '@cindy/maker-shared';

import { CircleX, GitPullRequest, MessageSquare } from 'lucide-react';
import { isSharedTaskPeer, providerSharePickerState } from '@cindy/device-link';
import { useTranslation } from 'react-i18next';
import { useEffect, useState, type ReactNode } from 'react';

import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { engineIconKindOf } from '@/components/sidebar/VendorIcon';
import { useOptionalAuthDeviceId } from '@/contexts/AuthContext';
import { deviceDisplayName } from '@/lib/deviceName';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { useProviderShareReceived } from '@/features/provider-share/providerShareStore';
import { usePluginEngineIdentity } from '@/hooks/usePluginEngines';
import { modelCatalogKey } from '../../../../shared/controlledModelCatalog';
import { pluginEngineKeyFromProviderId } from '../../../../shared/pluginEngines';
import {
  isProviderShareAgentDeviceId,
  providerShareIdOfAgentDeviceId,
} from '../../../../shared/providerShare';
import type { Session } from '@/lib/ccAgent.types';
import type { PrStatusResult, SessionPrRef } from '@/lib/gitContext.types';
import { prStatusKey, MAX_STATUS_QUERIES } from '@/lib/prStatus';
import { usePrStatuses } from '@/contexts/PrRefsContext';
import { prStatusColor, PR_STATUS_ICON, prFailureCopyKey } from '../gitContextPrVisuals';
import { formatSidebarFutureTime } from '../lib/formatSidebarTime';
import { useAutomationScheduleSessionInfo } from '../hooks/useAutomationScheduleSessionIndex';
import type { UnmergedMarker } from './sessionUnmergedStore';

const META_TOOLTIP_DELAY_MS = 450;

const CONTENT_SURFACE_CLASS = cn(
  'bg-[var(--surface-elevated)] text-[var(--text-primary)]',
  'border-[var(--border-default)] dark:border-[var(--border-default)] shadow-[shadow:var(--shadow-menu)]',
);

function closeRequestOnly(onOpenChange?: (open: boolean) => void) {
  return (open: boolean) => {
    if (!open) onOpenChange?.(false);
  };
}

export interface SessionTooltipMeta {
  session: Session;
  sourceLabel?: string;
  hasAutomation?: boolean;
  followerNames?: readonly string[];
  unmerged?: UnmergedMarker | null;
}

export interface SessionTooltipProps {
  sessionId: string;
  prRefs: readonly SessionPrRef[];
  sourceLabel?: string;
  hoverText?: string | null;
  isAutomationSession?: boolean;
  meta?: SessionTooltipMeta;
  controlledOpen?: boolean;
  suppressContent?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

export function SessionTooltip({
  sessionId,
  prRefs,
  sourceLabel,
  hoverText,
  isAutomationSession,
  meta,
  controlledOpen: requestedOpen,
  suppressContent = false,
  onOpenChange,
  children,
}: SessionTooltipProps) {
  const controlledOpen = suppressContent ? false : requestedOpen;
  if (hoverText) {
    return (
      <SourceTooltip sourceLabel={hoverText} controlledOpen={controlledOpen} suppressContent={suppressContent} onOpenChange={onOpenChange}>
        {children}
      </SourceTooltip>
    );
  }
  if (prRefs.length > 0) {
    return (
      <PrTooltip
        sessionId={sessionId}
        prRefs={prRefs}
        meta={meta}
        controlledOpen={controlledOpen}
        onOpenChange={onOpenChange}
      >
        {children}
      </PrTooltip>
    );
  }
  if (isAutomationSession) {
    return (
      <AutomationTooltip
        sessionId={sessionId}
        meta={meta}
        controlledOpen={controlledOpen}
        onOpenChange={onOpenChange}
      >
        {children}
      </AutomationTooltip>
    );
  }
  if (sourceLabel) {
    return (
        <SourceTooltip
        sourceLabel={sourceLabel}
        controlledOpen={controlledOpen}
          suppressContent={suppressContent}
        onOpenChange={onOpenChange}
      >
        {children}
      </SourceTooltip>
    );
  }
  if (meta) {
    return (
      <MetaTooltip meta={meta} controlledOpen={controlledOpen} suppressContent={suppressContent} onOpenChange={onOpenChange}>
        {children}
      </MetaTooltip>
    );
  }
  return <>{children}</>;
}

function PrTooltipBody({
  sessionId,
  prRefs,
  meta,
}: {
  sessionId: string;
  prRefs: readonly SessionPrRef[];
  meta?: SessionTooltipMeta;
}) {
  const { statuses, fetchStatusesForSession } = usePrStatuses(sessionId);

  useEffect(() => {
    fetchStatusesForSession(sessionId);
  }, [fetchStatusesForSession, sessionId]);

  return (
    <Tooltip.Content
      side="right"
      align="start"
      sideOffset={8}
      variant="mono"
      className={CONTENT_SURFACE_CLASS}
    >
      <div className="flex flex-col gap-1">
        {prRefs.slice(0, MAX_STATUS_QUERIES).map((ref) => (
          <PrLine key={ref.id} prRef={ref} status={statuses.get(prStatusKey(ref))} />
        ))}
        {meta && <SessionMetaTooltipBody meta={meta} subtle />}
      </div>
    </Tooltip.Content>
  );
}

function PrTooltip({
  sessionId,
  prRefs,
  meta,
  controlledOpen,
  onOpenChange,
  children,
}: {
  sessionId: string;
  prRefs: readonly SessionPrRef[];
  meta?: SessionTooltipMeta;
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const isOpen = controlledOpen ?? localOpen;

  return (
    <Tooltip.Provider delayDuration={0} skipDelayDuration={0}>
      <Tooltip.Root
        open={controlledOpen}
        onOpenChange={(open) => {
          if (controlledOpen === undefined) {
            setLocalOpen(open);
          } else if (localOpen) {
            setLocalOpen(false);
          }
          closeRequestOnly(onOpenChange)(open);
        }}
      >
        <Tooltip.Trigger
          asChild
          onFocus={(event) => event.preventDefault()}
        >
          {children}
        </Tooltip.Trigger>
        {isOpen ? <PrTooltipBody sessionId={sessionId} prRefs={prRefs} meta={meta} /> : null}
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function AutomationTooltipBody({ sessionId, meta }: { sessionId: string; meta?: SessionTooltipMeta }) {
  const { t } = useTranslation();
  const scheduleInfo = useAutomationScheduleSessionInfo(sessionId);
  const countdownText =
    scheduleInfo?.scheduleStatus === 'active' && typeof scheduleInfo.nextFireAt === 'number'
      ? formatSidebarFutureTime(scheduleInfo.nextFireAt, t)
      : '';
  const isStopped =
    scheduleInfo?.scheduleStatus === 'paused' || scheduleInfo?.scheduleStatus === 'expired';
  const stoppedText = isStopped ? t('ccAgent.sidebar.automationGroup.stopped') : '';
  const hasContent = countdownText || stoppedText;
  if (!hasContent && !meta) return null;

  return (
    <Tooltip.Content side="right" className={CONTENT_SURFACE_CLASS}>
      <div className="flex flex-col gap-0.5">
        {countdownText && <span>{countdownText}</span>}
        {stoppedText && <span>{stoppedText}</span>}
        {meta && <SessionMetaTooltipBody meta={meta} subtle={Boolean(hasContent)} />}
      </div>
    </Tooltip.Content>
  );
}

function AutomationTooltip({
  sessionId,
  meta,
  controlledOpen,
  onOpenChange,
  children,
}: {
  sessionId: string;
  meta?: SessionTooltipMeta;
  controlledOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const isOpen = controlledOpen ?? localOpen;

  return (
    <Tooltip.Provider delayDuration={0} skipDelayDuration={0}>
      <Tooltip.Root
        open={controlledOpen}
        onOpenChange={(open) => {
          if (controlledOpen === undefined) {
            setLocalOpen(open);
          } else if (localOpen) {
            setLocalOpen(false);
          }
          closeRequestOnly(onOpenChange)(open);
        }}
      >
        <Tooltip.Trigger asChild onFocus={(event) => event.preventDefault()}>
          {children}
        </Tooltip.Trigger>
        {isOpen ? <AutomationTooltipBody sessionId={sessionId} meta={meta} /> : null}
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function MetaTooltip({
  meta,
  controlledOpen,
  suppressContent,
  onOpenChange,
  children,
}: {
  meta: SessionTooltipMeta;
  controlledOpen?: boolean;
  suppressContent: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [delayedOpen, setDelayedOpen] = useState(false);

  useEffect(() => {
    if (controlledOpen === undefined) return undefined;
    if (!controlledOpen) {
      setDelayedOpen(false);
      return undefined;
    }
    const timer = setTimeout(() => setDelayedOpen(true), META_TOOLTIP_DELAY_MS);
    return () => clearTimeout(timer);
  }, [controlledOpen]);

  const open = controlledOpen === undefined ? undefined : controlledOpen && delayedOpen;

  return (
    <Tooltip.Provider delayDuration={META_TOOLTIP_DELAY_MS} skipDelayDuration={150}>
      <Tooltip.Root
        open={open}
        onOpenChange={(next) => {
          if (!next) {
            setDelayedOpen(false);
            onOpenChange?.(false);
          }
        }}
      >
        <Tooltip.Trigger
          asChild
          onFocus={(event) => event.preventDefault()}
          onPointerMove={controlledOpen === undefined ? undefined : (event) => event.preventDefault()}
        >
          {children}
        </Tooltip.Trigger>
        {!suppressContent && (
          <Tooltip.Content side="right" sideOffset={8} className={CONTENT_SURFACE_CLASS}>
            <SessionMetaTooltipBody meta={meta} />
          </Tooltip.Content>
        )}
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function DeviceLinkMetaLabel({
  deviceId,
  fallbackName,
}: {
  deviceId: string;
  fallbackName?: string | null;
}) {
  const devices = useDeviceLinkDeviceList() ?? [];
  return <>{deviceDisplayName(deviceId, fallbackName, devices)}</>;
}

function PluginEngineMetaLabel({
  providerId,
  deviceId,
  readRemote,
}: {
  providerId: string | null | undefined;
  deviceId?: string;
  readRemote: boolean;
}) {
  const selfDeviceId = useOptionalAuthDeviceId();
  const effectiveDeviceId = deviceId && deviceId === selfDeviceId ? undefined : deviceId;
  const { name } = usePluginEngineIdentity(providerId, effectiveDeviceId, { readRemote });
  return <>{name}</>;
}

function SharedPluginEngineMetaLabel({
  providerId,
  shareDeviceId,
  taskDeviceId,
  taskDeviceConnected,
}: {
  providerId: string | null | undefined;
  shareDeviceId: string;
  taskDeviceId?: string;
  taskDeviceConnected: boolean;
}) {
  const { received, loaded } = useProviderShareReceived();
  const shareId = providerShareIdOfAgentDeviceId(shareDeviceId);
  const share = shareId ? received.find((entry) => entry.shareId === shareId) : undefined;
  const directReadable = Boolean(
    share &&
      providerSharePickerState(share) === 'available' &&
      share.hostCapable &&
      pluginEngineKeyFromProviderId(share.providerId) !== null,
  );
  const routed = Boolean(taskDeviceId && loaded && !share);
  const effectiveDeviceId = routed ? modelCatalogKey(shareDeviceId, taskDeviceId) : shareDeviceId;
  const readRemote = routed ? taskDeviceConnected : directReadable;
  const { name } = usePluginEngineIdentity(providerId, effectiveDeviceId, { readRemote });
  return <>{name}</>;
}

function SessionMetaTooltipBody({
  meta,
  subtle = false,
}: {
  meta: SessionTooltipMeta;
  subtle?: boolean;
}) {
  const { t } = useTranslation();
  const { session, sourceLabel, hasAutomation, followerNames, unmerged } = meta;
  const vendor = engineIconKindOf(session.agentKind);
  const agentDeviceId =
    session.agentDeviceId && !session.remoteHostId ? session.agentDeviceId : null;
  const taskDeviceId = session.deviceLinkDeviceId ?? undefined;
  const isSharedTask = isSharedTaskPeer(taskDeviceId);
  const taskDeviceConnected =
    session.deviceLinkConnectionStatus !== 'disconnected' &&
    session.deviceLinkConnectionStatus !== 'connecting';
  const sharedPluginDeviceId =
    !isSharedTask && agentDeviceId && isProviderShareAgentDeviceId(agentDeviceId)
      ? agentDeviceId
      : null;

  const segments: ReactNode[] = [];
  if (sourceLabel) {
    segments.push(<span key="source">{sourceLabel}</span>);
  }
  if (session.deviceLinkDeviceId) {
    segments.push(
      <span key="device">
        <DeviceLinkMetaLabel
          deviceId={session.deviceLinkDeviceId}
          fallbackName={session.deviceLinkDeviceName}
        />
      </span>,
    );
  } else if (session.remoteHostId) {
    segments.push(<span key="ssh">{session.remoteHostId}</span>);
  }
  if (vendor === 'acp') {
    segments.push(
      <span key="engine">
        {sharedPluginDeviceId ? (
          <SharedPluginEngineMetaLabel
            providerId={session.providerId}
            shareDeviceId={sharedPluginDeviceId}
            taskDeviceId={taskDeviceId}
            taskDeviceConnected={taskDeviceConnected}
          />
        ) : (
          <PluginEngineMetaLabel
            providerId={session.providerId}
            deviceId={isSharedTask ? taskDeviceId : (agentDeviceId ?? taskDeviceId)}
            readRemote={isSharedTask ? false : agentDeviceId ? true : taskDeviceConnected}
          />
        )}
      </span>,
    );
  } else {
    segments.push(<span key="engine">{t(`ccAgent.sidebar.filterVendor.${vendor}`)}</span>);
  }
  if (hasAutomation) {
    segments.push(<span key="automation">{t('ccAgent.layout.automations')}</span>);
  }
  if (followerNames && followerNames.length > 0) {
    segments.push(<span key="teammates">{followerNames.join(', ')}</span>);
  }
  if (unmerged) {
    segments.push(<span key="unmerged">{t(`ccAgent.sidebar.unmergedChanges.${unmerged}`)}</span>);
  }

  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-sans text-xs',
        subtle ? 'text-[var(--text-tertiary)]' : 'text-[var(--text-secondary)]',
      )}
    >
      {segments.map((segment, index) => (
        <span key={index} className="inline-flex items-center gap-1.5">
          {index > 0 && <span aria-hidden>·</span>}
          {segment}
        </span>
      ))}
    </div>
  );
}

function SourceTooltip({
  sourceLabel,
  controlledOpen,
  suppressContent,
  onOpenChange,
  children,
}: {
  sourceLabel: string;
  controlledOpen?: boolean;
  suppressContent: boolean;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const [contentMounted, setContentMounted] = useState(() => controlledOpen === true);
  const isOpen = controlledOpen ?? localOpen;
  if (isOpen && !contentMounted) setContentMounted(true);

  return (
    <Tooltip.Provider delayDuration={0} skipDelayDuration={0}>
      <Tooltip.Root
        open={controlledOpen}
        onOpenChange={(open) => {
          if (open) setContentMounted(true);
          if (controlledOpen === undefined) {
            setLocalOpen(open);
          } else if (localOpen) {
            setLocalOpen(false);
          }
          closeRequestOnly(onOpenChange)(open);
        }}
      >
        <Tooltip.Trigger
          asChild
          onFocus={(event) => event.preventDefault()}
          onPointerMove={controlledOpen === undefined ? undefined : (event) => event.preventDefault()}
        >
          {children}
        </Tooltip.Trigger>
        {!suppressContent && (contentMounted || isOpen) ? (
          <Tooltip.Content side="right" className={CONTENT_SURFACE_CLASS}>
            {sourceLabel}
          </Tooltip.Content>
        ) : null}
      </Tooltip.Root>
    </Tooltip.Provider>
  );
}

function PrLine({ prRef, status }: { prRef: SessionPrRef; status: PrStatusResult | undefined }) {
  const { t } = useTranslation();
  const kind = status?.ok ? status.status : null;
  const Icon = kind ? PR_STATUS_ICON[kind] : GitPullRequest;
  const color = prStatusColor(kind, status?.ok ? status.conflicts : null);
  const unresolved = status?.ok && status.unresolvedCount ? status.unresolvedCount : 0;
  const failedChecks =
    status?.ok && (kind === 'open' || kind === 'draft') && status.checks && status.checks.failed > 0
      ? status.checks.failed
      : 0;
  const failureCopyKey = prFailureCopyKey(status, { readOnly: prRef.provider === 'gitlab' });

  return (
    <div className="flex min-w-0 max-w-80 items-center gap-1.5">
      <Icon size={12} strokeWidth={1.75} className="shrink-0" style={{ color }} />
      <span className="min-w-0 truncate">
        {prRef.owner}/{prRef.repo}
        {prNumberLabel(prRef)}
      </span>
      {kind && (
        <span className="shrink-0 whitespace-nowrap">
          · {t(`ccAgent.gitContext.pr.status.${kind}`)}
        </span>
      )}
      {!kind && failureCopyKey && (
        <span className="min-w-0 truncate text-[var(--text-tertiary)]">· {t(failureCopyKey)}</span>
      )}
      {unresolved > 0 && (
        <span
          className="inline-flex shrink-0 items-center gap-0.5"
          style={{ color: 'var(--status-bar-accent)' }}
        >
          <MessageSquare size={10} strokeWidth={2} />
          {unresolved > 99 ? '99+' : unresolved}
        </span>
      )}
      {failedChecks > 0 && (
        <span
          className="inline-flex shrink-0 items-center gap-0.5"
          style={{ color: 'var(--error-fg)' }}
          aria-label={t('ccAgent.gitContext.pr.checksFailed', { count: failedChecks })}
        >
          <CircleX size={10} strokeWidth={2} />
          {failedChecks > 99 ? '99+' : failedChecks}
        </span>
      )}
      {status?.ok && <span className="min-w-0 truncate">· {status.title}</span>}
    </div>
  );
}
