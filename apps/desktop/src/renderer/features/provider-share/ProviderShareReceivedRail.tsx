import { ProviderAccountHeader } from '@/components/settings/ProviderAccountHeader';
import { useProviderTaskHeader, type ProviderTaskUsage } from '@/components/settings/ProviderTasksInUse';
import { ProviderShareInsightsSection } from './ProviderShareInsightsSection';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { pluginEngineProviderIconDataUrl } from '@cindy/maker-shared/branding';
import { readProviderShareGroupSize, type ProviderShareInvitation, type ProviderShareReceived } from '@cindy/device-link';

import { PluginEngineIcon } from '@/components/icons/PluginEngineIcon';
import { hasProviderLogo, ProviderLogoMark } from '@/components/icons/ProviderLogoMark';
import { PluginHarnessTag } from '@/components/settings/PluginEngineProviders';
import {
  ReadOnlyProviderModelSection,
  readOnlyProviderModels,
} from '@/components/settings/ReadOnlyProviderModels';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useRemotePluginEngines } from '@/hooks/usePluginEngines';
import { providerMonogram } from '@/lib/providerModels';
import { retryProviderShareCatalog } from '@/lib/remoteCatalogSnapshot';
import { toast } from '@/lib/toast';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import { extractIpcError, mapIpcErrorToI18nKey } from '@/utils/ipcError';
import { pluginEngineKeyFromProviderId } from '../../../shared/pluginEngines';

import { providerShareAgentDeviceId } from './providerShareFormat';
import { useProviderShareDisplayNames } from './providerShareNames';
import {
  refreshProviderShareReceived,
  useProviderShareInvitations,
  useProviderShareReceived,
} from './providerShareStore';
import { ReceivedShareNoteButton } from './ReceivedShareNoteButton';
import { useReceivedShareNoteOwner } from './receivedShareNotes';
import { useProviderShareSource } from './providerShareSource';
import { ShareAvatar } from './ShareAvatar';
import { SharedProviderGroupStatus } from './SharedProviderGroupStatus';
import { ProviderShareModelSettingsDialog } from './ProviderShareModelSettingsDialog';

type ReceivedStatus = 'active' | 'paused' | 'offline' | 'needs-update';

function receivedStatus(share: ProviderShareReceived): ReceivedStatus {
  if (share.status !== 'active') return 'paused';
  if (!share.hostOnline) return 'offline';
  return share.hostCapable ? 'active' : 'needs-update';
}

const STATUS_LABEL_KEY: Record<ReceivedStatus, string> = {
  active: 'providerShare.received.statusActive',
  paused: 'providerShare.received.statusPaused',
  offline: 'providerShare.received.hostOffline',
  'needs-update': 'providerShare.received.hostUnavailable',
};

function StatusDot({ status }: { status: ReceivedStatus }) {
  return (
    <span
      aria-hidden="true"
      className="h-1.5 w-1.5 shrink-0 rounded-full"
      style={{
        backgroundColor: status === 'active' ? 'var(--remote-status-ready)' : 'var(--border-default)',
      }}
    />
  );
}

const EMPTY_INVITATIONS: readonly ProviderShareInvitation[] = [];

export function ProviderShareReceivedRailGroup({
  displayShares,
  selectedShareId,
  onSelect,
  hiddenShareIds,
  invitations,
  selectedInvitationId,
  onSelectInvitation,
}: {
  displayShares?: readonly ProviderShareReceived[];
  selectedShareId: string | null;
  onSelect: (shareId: string) => void;
  hiddenShareIds?: ReadonlySet<string>;
  invitations?: readonly ProviderShareInvitation[];
  selectedInvitationId?: string | null;
  onSelectInvitation?: (memberId: string) => void;
}) {
  const source = useProviderShareSource();
  if (invitations === undefined && !source) {
    return (
      <LocalProviderShareReceivedRailGroup
        displayShares={displayShares}
        selectedShareId={selectedShareId}
        onSelect={onSelect}
        hiddenShareIds={hiddenShareIds}
        selectedInvitationId={selectedInvitationId}
        onSelectInvitation={onSelectInvitation}
      />
    );
  }
  return (
    <ProviderShareReceivedRailGroupBody
      displayShares={displayShares}
      selectedShareId={selectedShareId}
      onSelect={onSelect}
      hiddenShareIds={hiddenShareIds}
      invitations={invitations ?? EMPTY_INVITATIONS}
      selectedInvitationId={selectedInvitationId}
      onSelectInvitation={onSelectInvitation}
    />
  );
}

function LocalProviderShareReceivedRailGroup({
  displayShares,
  selectedShareId,
  onSelect,
  hiddenShareIds,
  selectedInvitationId,
  onSelectInvitation,
}: {
  displayShares?: readonly ProviderShareReceived[];
  selectedShareId: string | null;
  onSelect: (shareId: string) => void;
  hiddenShareIds?: ReadonlySet<string>;
  selectedInvitationId?: string | null;
  onSelectInvitation?: (memberId: string) => void;
}) {
  const invitations = useProviderShareInvitations();
  return (
    <ProviderShareReceivedRailGroupBody
      displayShares={displayShares}
      selectedShareId={selectedShareId}
      onSelect={onSelect}
      hiddenShareIds={hiddenShareIds}
      invitations={invitations}
      selectedInvitationId={selectedInvitationId}
      onSelectInvitation={onSelectInvitation}
    />
  );
}

function ProviderShareReceivedRailGroupBody({
  displayShares,
  selectedShareId,
  onSelect,
  hiddenShareIds,
  invitations,
  selectedInvitationId,
  onSelectInvitation,
}: {
  displayShares?: readonly ProviderShareReceived[];
  selectedShareId: string | null;
  onSelect: (shareId: string) => void;
  hiddenShareIds?: ReadonlySet<string>;
  invitations: readonly ProviderShareInvitation[];
  selectedInvitationId?: string | null;
  onSelectInvitation?: (memberId: string) => void;
}) {
  const { t } = useTranslation();
  const source = useProviderShareSource();
  const local = useProviderShareReceived();
  const all = displayShares ?? (source?.received ?? local).received;
  const received = hiddenShareIds?.size
    ? all.filter((share) => share.shareId === selectedShareId || !hiddenShareIds.has(share.shareId))
    : all;
  const names = useProviderShareDisplayNames(all, t);
  if (received.length === 0 && invitations.length === 0) return null;

  return (
    <div data-testid="provider-share-received" className="flex flex-col gap-0.5">
      <span
        className="truncate px-2.5 pb-1 pt-3 text-11 font-medium"
        style={{ color: 'var(--text-tertiary)' }}
      >
        {t('providerShare.received.title')}
      </span>
      {invitations.map((invitation) => {
        const owner = t('providerShare.received.fromOwner', { name: invitation.owner.displayName });
        const selected = selectedInvitationId === invitation.memberId;
        const badge = t('providerShare.invitation.pendingBadge');
        return (
          <Tip
            key={invitation.memberId}
            text={owner}
            side="right"
            contentClassName="max-w-[360px] break-words"
          >
            <button
              type="button"
              data-testid="provider-share-invitation-row"
              aria-current={selected}
              aria-label={`${invitation.providerLabel} · ${owner} · ${badge}`}
              onClick={() => onSelectInvitation?.(invitation.memberId)}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-lg py-2 pl-3 pr-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]',
                selected
                  ? 'bg-[var(--settings-menu-bg-selected)]'
                  : 'hover:bg-[var(--settings-menu-bg-hover)]',
              )}
            >
              <ShareAvatar displayName={invitation.owner.displayName} avatarUrl={invitation.owner.avatarUrl} size="sm" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-13 font-medium" style={{ color: 'var(--settings-section-title)' }}>
                  {invitation.providerLabel}
                </span>
                <span className="truncate text-11" style={{ color: 'var(--text-tertiary)' }}>
                  {owner}
                </span>
              </span>
              <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 font-medium text-[var(--text-secondary)]">
                {badge}
              </span>
            </button>
          </Tip>
        );
      })}
      {received.map((share) => {
        const status = receivedStatus(share);
        const owner = names.get(share.shareId) ?? '';
        const selected = selectedShareId === share.shareId;
        return (
          <Tip
            key={share.shareId}
            text={owner}
            side="right"
            contentClassName="max-w-[360px] break-words"
          >
            <button
              type="button"
              data-testid="provider-share-received-row"
              aria-current={selected}
              aria-label={`${share.providerLabel} · ${owner} · ${t(STATUS_LABEL_KEY[status])}`}
              onClick={() => onSelect(share.shareId)}
              className={cn(
                'flex w-full items-center gap-2.5 rounded-lg py-2 pl-3 pr-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring-soft)]',
                selected
                  ? 'bg-[var(--settings-menu-bg-selected)]'
                  : 'hover:bg-[var(--settings-menu-bg-hover)]',
              )}
            >
              <ShareAvatar displayName={share.owner.displayName} avatarUrl={share.owner.avatarUrl} size="sm" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span
                  className="truncate text-13 font-medium"
                  style={{
                    color: status === 'active' ? 'var(--settings-section-title)' : 'var(--text-tertiary)',
                  }}
                >
                  {share.providerLabel}
                </span>
                <span className="truncate text-11" style={{ color: 'var(--text-tertiary)' }}>
                  {owner}
                </span>
              </span>
              <StatusDot status={status} />
            </button>
          </Tip>
        );
      })}
    </div>
  );
}

function useCredentialConsent(shareId: string, leaving: boolean) {
  const { t } = useTranslation();
  const [skip, setSkip] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const revision = useRef(0);
  const source = useRef(useProviderShareSource());
  const savingRef = useRef(false);
  const command: Window['electronAPI']['providerShare']['command'] = (value) =>
    (source.current?.command ?? window.electronAPI.providerShare.command)(value);
  useEffect(() => {
    if (leaving) return;
    savingRef.current = false;
    setSkip(null);
    setSaving(false);
    const refresh = () => {
      const currentRevision = ++revision.current;
      void command({ action: 'get-credential-consent', shareId })
        .then((view) => {
          if (revision.current === currentRevision) setSkip(view.skip === true);
        })
        .catch(() => {
          if (revision.current === currentRevision) setSkip((previous) => previous ?? false);
        });
    };
    refresh();
    const onFocusOrVisible = () => {
      if (document.visibilityState === 'hidden' || savingRef.current) return;
      refresh();
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      revision.current += 1;
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [shareId, leaving]);
  const update = (next: boolean) => {
    const currentRevision = ++revision.current;
    savingRef.current = true;
    setSaving(true);
    void command({ action: 'set-credential-consent', shareId, skip: next })
      .then((view) => {
        if (revision.current === currentRevision) setSkip(view.skip === true);
      })
      .catch(() => {
        if (revision.current !== currentRevision) return;
        toast.error(t('providerShare.received.credentialConsent.writeFailed'));
      })
      .finally(() => {
        if (revision.current === currentRevision) {
          savingRef.current = false;
          setSaving(false);
        }
      });
  };
  return { skip, saving, update };
}

export function ProviderShareReceivedCatalogRetry({ shareId }: { shareId: string }) {
  const { t } = useTranslation();
  const [retrying, setRetrying] = useState(false);
  const retry = async () => {
    setRetrying(true);
    try {
      await retryProviderShareCatalog(providerShareAgentDeviceId(shareId));
    } catch {
    } finally {
      setRetrying(false);
    }
  };

  return (
    <ErrorNotice
      className="m-5"
      message={t('newChat.modelSelector.remoteLoadFailed')}
      actions={(
        <Button variant="secondary" size="sm" disabled={retrying} onClick={() => void retry()}>
          {t(retrying ? 'providerShare.received.modelsLoading' : 'providerShare.received.retryModels')}
        </Button>
      )}
    />
  );
}

export function ProviderShareInvitationDetail({
  invitation,
  onActionStart,
  onActionEnd,
  onAccepted,
  onDeclined,
}: {
  invitation: ProviderShareInvitation;
  onActionStart?: (invitation: ProviderShareInvitation) => void;
  onActionEnd?: (invitation: ProviderShareInvitation) => void;
  onAccepted?: (shareId: string, invitation: ProviderShareInvitation) => void;
  onDeclined?: (invitation: ProviderShareInvitation) => void;
}) {
  const { t } = useTranslation();
  const source = useProviderShareSource();
  const [busy, setBusy] = useState<'accept' | 'decline' | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const owner = invitation.owner.displayName;
  const provider = invitation.providerLabel;
  const isPluginEngine = pluginEngineKeyFromProviderId(invitation.providerId) !== null;
  const command = source?.command ?? window.electronAPI.providerShare.command;

  const accept = async () => {
    if (busy) return;
    const ownerAtStart = getDataOwnerGeneration();
    setBusy('accept');
    onActionStart?.(invitation);
    let succeeded = false;
    try {
      const result = await command({ action: 'accept-invitation', memberId: invitation.memberId });
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return;
      refreshProviderShareReceived();
      succeeded = true;
      toast.success(
        result.status === 'paused' || result.ownerPaused
          ? t('providerShare.invitation.enabledPausedToast', { name: owner, provider })
          : t('providerShare.invitation.enabledToast', { name: owner, provider }),
      );
      onAccepted?.(result.shareId, invitation);
    } catch (error) {
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return;
      toast.error(t(mapIpcErrorToI18nKey(error)));
    } finally {
      if (!succeeded) onActionEnd?.(invitation);
      if (mounted.current && isDataOwnerGenerationCurrent(ownerAtStart)) setBusy(null);
    }
  };

  const decline = async () => {
    if (busy) return;
    const ownerAtStart = getDataOwnerGeneration();
    setBusy('decline');
    onActionStart?.(invitation);
    let succeeded = false;
    try {
      await command({ action: 'leave', memberId: invitation.memberId });
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return;
      refreshProviderShareReceived();
      succeeded = true;
      toast.info(t('providerShare.invitation.declinedToast', { name: owner, provider }));
      onDeclined?.(invitation);
    } catch (error) {
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return;
      toast.error(t(mapIpcErrorToI18nKey(error)));
    } finally {
      if (!succeeded) onActionEnd?.(invitation);
      if (mounted.current && isDataOwnerGenerationCurrent(ownerAtStart)) setBusy(null);
    }
  };

  const icon = isPluginEngine ? (
    <PluginEngineIcon
      size={18}
      iconDataUrl={pluginEngineProviderIconDataUrl({ providerId: invitation.providerId, name: provider })}
    />
  ) : hasProviderLogo(invitation.providerId) ? (
    <ProviderLogoMark providerId={invitation.providerId} size={18} />
  ) : (
    <span className="text-15 font-medium leading-none">{providerMonogram(provider)}</span>
  );

  return (
    <div
      data-testid="provider-share-invitation-detail"
      className="flex h-full min-h-0 flex-1 flex-col overflow-y-auto"
    >
      <ProviderAccountHeader
        icon={icon}
        title={provider}
        badges={isPluginEngine ? <PluginHarnessTag engine={{ providerId: invitation.providerId, name: provider }} /> : undefined}
        subtitle={t('providerShare.received.fromOwner', { name: owner })}
        actions={(
          <span className="inline-flex shrink-0 items-center rounded-full bg-[var(--surface-chip)] px-2.5 py-0.5 text-12 font-medium text-[var(--text-secondary)]">
            {t('providerShare.invitation.pendingBadge')}
          </span>
        )}
      />

      <div
        className="flex flex-1 flex-col items-start gap-4 border-t px-6 py-6"
        style={{ borderColor: 'var(--settings-theme-card-border)' }}
      >
        <div className="flex items-start gap-3">
          <ShareAvatar displayName={owner} avatarUrl={invitation.owner.avatarUrl} size="md" />
          <div className="flex min-w-0 flex-col gap-1.5">
            <h3 className="text-15 font-medium text-[var(--text-primary)]">
              {t('providerShare.invitation.detailHeading')}
            </h3>
            <p className="max-w-[540px] text-13 leading-[1.6]" style={{ color: 'var(--settings-section-desc)' }}>
              {t('providerShare.invitation.detailDescription', { name: owner })}
            </p>
            {invitation.ownerPaused && (
              <p className="mt-1 rounded-lg bg-[var(--surface-chip)] px-3 py-2 text-12 leading-[1.5] text-[var(--text-secondary)]">
                {t('providerShare.invitation.ownerPausedHint')}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 pl-11">
          <Button
            variant="cta"
            size="md"
            data-testid="provider-share-invitation-detail-enable"
            loading={busy === 'accept'}
            disabled={busy !== null}
            onClick={() => void accept()}
          >
            {t('providerShare.invitation.enable')}
          </Button>
          <Button
            variant="secondary"
            size="md"
            data-testid="provider-share-invitation-detail-decline"
            loading={busy === 'decline'}
            disabled={busy !== null}
            onClick={() => void decline()}
          >
            {t('providerShare.invitation.decline')}
          </Button>
        </div>
      </div>
    </div>
  );
}

export function ProviderShareReceivedDetail({ share, displayShares, taskUsage }: {
  share: ProviderShareReceived;
  displayShares?: readonly ProviderShareReceived[];
  taskUsage?: ProviderTaskUsage;
}) {
  const providerLabel = displayShares?.find(item => item.shareId === share.shareId
    && item.memberId === share.memberId && item.providerId === share.providerId)?.providerLabel ?? share.providerLabel;
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const [leaving, setLeaving] = useState(false);
  const leaveMounted = useRef(true);
  const leaveSeq = useRef(0);
  const leaveConfirmAbortRef = useRef<AbortController | null>(null);
  const [configuringModel, setConfiguringModel] = useState<{ id: string; name: string } | null>(null);

  useEffect(() => {
    leaveMounted.current = true;
    leaveSeq.current += 1;
    return () => {
      leaveMounted.current = false;
      leaveSeq.current += 1;
      leaveConfirmAbortRef.current?.abort();
      leaveConfirmAbortRef.current = null;
    };
  }, [share.memberId]);
  const credentialConsent = useCredentialConsent(share.shareId, leaving);
  const source = useProviderShareSource();
  const status = receivedStatus(share);
  const isPluginEngine = pluginEngineKeyFromProviderId(share.providerId) !== null;
  const catalogDeviceId = providerShareAgentDeviceId(share.shareId);
  const catalog = useDeviceProviders(!isPluginEngine && status === 'active' ? catalogDeviceId : undefined);
  const pluginCatalogue = useRemotePluginEngines(
    isPluginEngine && status === 'active' ? catalogDeviceId : undefined,
    'once',
  );
  const provider = isPluginEngine
    ? null
    : catalog.providers.find((entry) => entry.id === share.providerId) ?? catalog.providers[0] ?? null;
  const pluginEngine = isPluginEngine
    ? pluginCatalogue.engines?.find((entry) => entry.providerId === share.providerId) ?? pluginCatalogue.engines?.[0] ?? null
    : null;

  const models = useMemo(() => {
    if (isPluginEngine) {
      if (!pluginEngine) return [];
      if (pluginEngine.models.length === 0) {
        return pluginEngine.defaultModelAllowed === false
          ? []
          : [{ id: 'default', name: t('newChat.pluginEngines.defaultModel') }];
      }
      return pluginEngine.models.map((model) => ({ id: model.id, name: model.displayName || model.id }));
    }
    return readOnlyProviderModels(provider, catalog.modelVisibilityOverrides);
  }, [isPluginEngine, pluginEngine, provider, catalog.modelVisibilityOverrides, t]);

  const leave = async () => {
    const ownerAtStart = getDataOwnerGeneration();
    const seq = leaveSeq.current;
    leaveConfirmAbortRef.current?.abort();
    const controller = new AbortController();
    leaveConfirmAbortRef.current = controller;
    let ok = false;
    try {
      ok = await confirm(
        {
          title: t('providerShare.received.leaveConfirm.title', {
            name: share.owner.displayName,
            provider: providerLabel,
          }),
          description: t('providerShare.received.leaveConfirm.description'),
          confirmText: t('providerShare.received.leaveConfirm.confirm'),
          confirmVariant: 'destructive',
        },
        controller.signal,
      );
    } finally {
      if (leaveConfirmAbortRef.current === controller) {
        leaveConfirmAbortRef.current = null;
      }
    }
    if (
      !ok
      || controller.signal.aborted
      || !leaveMounted.current
      || seq !== leaveSeq.current
      || !isDataOwnerGenerationCurrent(ownerAtStart)
    ) {
      return;
    }
    setLeaving(true);
    try {
      await (source?.command ?? window.electronAPI.providerShare.command)({
        action: 'leave',
        memberId: share.memberId,
      });
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return;
      toast.success(
        t('providerShare.received.left', {
          name: share.owner.displayName,
          provider: providerLabel,
        }),
      );
    } catch (error) {
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return;
      toast.error(t(mapIpcErrorToI18nKey(error)));
    } finally {
      if (leaveMounted.current && isDataOwnerGenerationCurrent(ownerAtStart)) setLeaving(false);
    }
  };

  const localReceived = useProviderShareReceived();
  const allReceived = displayShares ?? (source?.received ?? localReceived).received;
  const noteOwner = useReceivedShareNoteOwner();
  const groupSize = readProviderShareGroupSize(provider);
  const ownerName =
    useProviderShareDisplayNames(allReceived, t).get(share.shareId) ??
    t('providerShare.received.fromOwner', { name: share.owner.displayName });
  const owner =
    groupSize !== null
      ? `${ownerName} · ${t('settings.providers.remote.groupBadge', { count: groupSize })}`
      : ownerName;
  let body: string | null = null;
  if (status === 'paused') body = t('providerShare.received.pausedNote');
  else if (status === 'offline') body = t('providerShare.received.offlineNote');
  else if (status === 'needs-update') body = t('providerShare.received.needsUpdateNote');
  else if (isPluginEngine) {
    if (pluginCatalogue.engines === null) body = t('providerShare.received.modelsLoading');
    else if (!pluginEngine) body = t('providerShare.received.modelsRefused');
    else if (models.length === 0) body = t('providerShare.received.modelsEmpty');
  } else if (catalog.error) {
    const code = extractIpcError(new Error(catalog.error))?.code ?? null;
    body = code === 'REMOTE_AGENT_SHARE_UNAVAILABLE'
      ? t('providerShare.received.modelsRefused')
      : t('providerShare.received.modelsFailedWithCode', { code: code ?? 'UNKNOWN' });
  }
  else if (catalog.loading) body = t('providerShare.received.modelsLoading');
  else if (models.length === 0) body = t('providerShare.received.modelsEmpty');

  const taskHeader = useProviderTaskHeader(taskUsage, { providerName: providerLabel });
  return (
    <div ref={taskHeader.rootRef} data-testid="provider-share-received-detail" className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <ProviderAccountHeader
        title={providerLabel} subtitle={owner}
        icon={<>{isPluginEngine ? (
                <PluginEngineIcon
                  size={18}
                  iconDataUrl={
                    pluginEngine?.iconDataUrl
                    ?? pluginEngineProviderIconDataUrl({ providerId: share.providerId, name: share.providerLabel })
                  }
                />
              ) : provider && hasProviderLogo(provider.id, provider.routing) ? (
                <ProviderLogoMark providerId={provider.id} routing={provider.routing} size={18} />
              ) : (
                <span className="text-15 font-medium leading-none">
                  {providerMonogram(providerLabel)}
                </span>
              )}</>}
        badges={isPluginEngine ? <PluginHarnessTag engine={{
          ghostId: pluginEngine?.ghostId, providerId: share.providerId, name: share.providerLabel, iconDataUrl: pluginEngine?.iconDataUrl,
        }}/> : undefined}
        usageStatus={taskHeader.usageStatus}
        actions={<>{!source?.readOnly && noteOwner.dataOwnerId && (
              <ReceivedShareNoteButton
                key={JSON.stringify([noteOwner.dataOwnerId, noteOwner.generation, share.shareId])}
                owner={noteOwner}
                shareId={share.shareId}
              />
            )}
            <span role="status" className="inline-flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
              <StatusDot status={status} />
              {t(
                status === 'active' && groupSize !== null
                  ? 'providerShare.received.groupStatus.shareActive'
                  : STATUS_LABEL_KEY[status],
              )}
            </span>
            {(source?.allows?.('leave') ?? !source?.readOnly) && <Button
              variant="secondary"
              size="md"
              loading={leaving}
              aria-label={t('providerShare.received.leaveAria', {
                name: share.owner.displayName,
                provider: providerLabel,
              })}
              onClick={() => void leave()}
            >
              {t('providerShare.received.leave')}
            </Button>}</>}
        overflowMenu={taskHeader.overflowOnly}
        overflowOnlyWhenCollapsed
      />
      {taskHeader.dialog}

      <div
        className="flex shrink-0 items-start gap-3 border-t px-5 py-3"
        style={{ borderColor: 'var(--settings-theme-card-border)' }}
      >
        <ShareAvatar displayName={share.owner.displayName} avatarUrl={share.owner.avatarUrl} size="sm" />
        <p className="min-w-0 flex-1 text-13 leading-[1.5]" style={{ color: 'var(--settings-section-desc)' }}>
          {t('providerShare.received.detailNote', { name: share.owner.displayName })}
        </p>
      </div>

      <div
        data-testid="provider-share-credential-consent"
        className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-t px-5 py-3"
        style={{ borderColor: 'var(--settings-theme-card-border)' }}
      >
        <div className="flex min-w-[min(100%,240px)] flex-1 flex-col gap-1">
          <span className="text-13 font-medium text-[var(--text-primary)]">
            {t('providerShare.received.credentialConsent.label', { name: share.owner.displayName })}
          </span>
          <span className="text-12 leading-[1.4] text-[var(--text-tertiary)]">
            {t('providerShare.received.credentialConsent.description')}
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center">
          <Switch
            checked={credentialConsent.skip === true}
            disabled={leaving || !(source?.allows?.('set-credential-consent') ?? !source?.readOnly) || credentialConsent.skip === null || credentialConsent.saving}
            aria-label={t('providerShare.received.credentialConsent.ariaLabel', {
              name: share.owner.displayName,
              provider: providerLabel,
            })}
            onCheckedChange={(next) => credentialConsent.update(next)}
          />
        </div>
      </div>

      {status === 'active' && groupSize !== null && (
        <SharedProviderGroupStatus key={catalogDeviceId} deviceId={catalogDeviceId} providerId={share.providerId} initialSize={groupSize} />
      )}

      <ProviderShareInsightsSection key={share.shareId} share={share} />

      <div className="flex min-h-40 flex-1 flex-col">
        <ReadOnlyProviderModelSection
          title={t('providerShare.received.modelsTitle')}
          models={models}
          note={body}
          onConfigure={!isPluginEngine && !source?.readOnly && provider
            ? (model) => setConfiguringModel(model)
            : undefined}
          configureLabel={t('providerShare.received.modelSettings.configureAction')}
          onRefresh={status === 'active'
            ? (isPluginEngine
                ? () => pluginCatalogue.refresh()
                : () => void retryProviderShareCatalog(catalogDeviceId).catch(() => undefined))
            : undefined}
          refreshing={isPluginEngine ? pluginCatalogue.engines === null && status === 'active' : catalog.loading}
          action={
            status === 'active' && !isPluginEngine && catalog.error ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void retryProviderShareCatalog(catalogDeviceId).catch(() => undefined)}
              >
                {t('providerShare.received.retryModels')}
              </Button>
            ) : null
          }
          testId="provider-share-received-models"
        />
      </div>
      {provider && configuringModel && (
        <ProviderShareModelSettingsDialog
          open={true}
          onOpenChange={(next) => {
            if (!next) setConfiguringModel(null);
          }}
          provider={provider}
          providerLabel={providerLabel}
          agentDeviceId={catalogDeviceId}
          modelId={configuringModel.id}
          modelName={configuringModel.name}
        />
      )}
    </div>
  );
}
