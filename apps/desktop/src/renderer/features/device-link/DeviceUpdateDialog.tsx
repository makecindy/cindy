import * as Dialog from '@radix-ui/react-dialog';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, CheckCircle2, Info, RefreshCw } from 'lucide-react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/lib/toast';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';
import {
  peerUpdateStore,
  probePeerUpdate,
  startPeerUpdate,
  updatePeerAutoUpdatePolicy,
  type PeerUpdateEntry,
} from '@/features/remote-connection-v2/peerAppUpdate';
import {
  buildAutoUpdateWindowOptions,
  deserializeAutoUpdateWindow,
  serializeAutoUpdateWindow,
} from './autoUpdateWindowOptions';
import type { CloudHostUpdateReason } from '../../../shared/cloudComputer';
import {
  describeCloudHostUpdate,
  useCloudHostUpdate,
  type CloudHostUpdateOutcome,
  type CloudHostUpdateView,
} from './cloudHostUpdate';

export interface DeviceUpdateDialogTarget {
  deviceId: string;
  deviceName: string;
  appVersion?: string | null;
  platform?: string | null;
  isHost?: boolean;
  cloudComputerId?: string | null;
}

const CLOUD_HOST_REASON_KEYS: Partial<Record<CloudHostUpdateReason, string>> = {
  not_running: 'settings.devices.updateDialog.cloudHost.reasonNotRunning',
  not_delivered: 'settings.devices.updateDialog.cloudHost.reasonNotDelivered',
  release_unavailable: 'settings.devices.updateDialog.cloudHost.reasonReleaseUnavailable',
  expired: 'settings.devices.updateDialog.cloudHost.reasonExpired',
  host_outdated: 'settings.devices.updateDialog.cloudHost.reasonHostOutdated',
};

const CLOUD_HOST_OUTCOME_KEYS: Record<CloudHostUpdateOutcome, string> = {
  updated: 'settings.devices.updateDialog.cloudHost.outcomeUpdated',
  already_current: 'settings.devices.updateDialog.cloudHost.outcomeAlreadyCurrent',
  busy: 'settings.devices.updateDialog.cloudHost.outcomeBusy',
  not_changed: 'settings.devices.updateDialog.cloudHost.outcomeNotChanged',
  rolled_back: 'settings.devices.updateDialog.cloudHost.outcomeRolledBack',
  failed: 'settings.devices.updateDialog.cloudHost.outcomeFailed',
  unreachable: 'settings.devices.updateDialog.cloudHost.outcomeUnreachable',
};

export interface DeviceUpdateDialogProps {
  open: boolean;
  target: DeviceUpdateDialogTarget | null;
  onOpenChange: (open: boolean) => void;
  onOpenRemoteSettings?: (deviceId: string) => void;
}

function resolveVersionText(entry: PeerUpdateEntry | undefined, fallback?: string | null): string | null {
  if (entry && 'currentVersion' in entry && entry.currentVersion) return entry.currentVersion;
  const trimmed = fallback?.trim();
  return trimmed ? trimmed : null;
}

export function DeviceUpdateDialog({
  open,
  target,
  onOpenChange,
  onOpenRemoteSettings,
}: DeviceUpdateDialogProps) {
  const { t } = useTranslation();
  const snapshot = useSyncExternalStore(
    peerUpdateStore.subscribe,
    peerUpdateStore.getSnapshot,
    peerUpdateStore.getSnapshot,
  );
  const entry = target ? snapshot.entries.get(target.deviceId) : undefined;
  const [checking, setChecking] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submittingInstall, setSubmittingInstall] = useState(false);
  const [cloudConfirm, setCloudConfirm] = useState<'update' | 'force' | null>(null);
  const cloudComputerId = target?.cloudComputerId ?? null;
  const cloudHost = useCloudHostUpdate({ open, computerId: cloudComputerId });

  useEffect(() => {
    if (!open || !target) return;
    let active = true;
    setChecking(true);
    void probePeerUpdate(target.deviceId, { observedVersion: target.appVersion }).finally(() => {
      if (active) setChecking(false);
    });
    return () => {
      active = false;
    };
  }, [open, target?.deviceId, target?.appVersion]);

  useEffect(() => {
    if (!open) {
      setConfirmOpen(false);
      setSubmittingInstall(false);
      setSavingPolicy(false);
      setCloudConfirm(null);
    }
  }, [open]);

  const refreshCloudHost = cloudHost.refresh;
  const handleRecheck = useCallback(async () => {
    if (!target || checking) return;
    setChecking(true);
    try {
      await Promise.all([
        probePeerUpdate(target.deviceId, { force: true, observedVersion: target.appVersion }),
        target.cloudComputerId ? refreshCloudHost() : undefined,
      ]);
    } finally {
      setChecking(false);
    }
  }, [checking, refreshCloudHost, target]);

  const policy = entry && 'policy' in entry ? entry.policy : undefined;
  const isHost = policy?.runtimeKind === 'host' || target?.isHost === true || cloudComputerId !== null;
  const currentVersion = resolveVersionText(entry, target?.appVersion);
  const autoRelaunchOnIdle = policy?.autoRelaunchOnIdle === true;
  const autoUpdateWindow = policy?.autoUpdateWindow ?? null;
  const canManageAutoUpdate = !isHost && policy?.canManageAutoUpdate === true;
  const unattendedSupported = policy?.unattendedInstallSupported !== false;
  const targetTimeZone = policy?.timeZone;
  const targetPlatform = (entry && 'platform' in entry ? entry.platform : undefined)
    ?? policy?.platform
    ?? target?.platform
    ?? undefined;

  const windowOptions = useMemo(
    () => buildAutoUpdateWindowOptions(t, autoUpdateWindow),
    [t, autoUpdateWindow],
  );

  const handleToggleAutoUpdate = useCallback(async (next: boolean) => {
    if (!target || savingPolicy) return;
    setSavingPolicy(true);
    try {
      const result = await updatePeerAutoUpdatePolicy(target.deviceId, { autoRelaunchOnIdle: next });
      if (result.ok) {
        toast.success(
          next
            ? t('settings.about.autoUpdateEnabledToast')
            : t('settings.about.autoUpdateDisabledToast'),
        );
      } else {
        toast.error(t('settings.devices.updateDialog.policySaveFailed'));
      }
    } finally {
      setSavingPolicy(false);
    }
  }, [savingPolicy, t, target]);

  const handleWindowChange = useCallback(async (value: string) => {
    if (!target || savingPolicy) return;
    setSavingPolicy(true);
    try {
      const nextWindow = deserializeAutoUpdateWindow(value);
      const result = await updatePeerAutoUpdatePolicy(target.deviceId, { autoUpdateWindow: nextWindow });
      if (result.ok) {
        toast.success(t('settings.about.autoUpdateWindowSavedToast'));
      } else {
        toast.error(t('settings.devices.updateDialog.policySaveFailed'));
      }
    } finally {
      setSavingPolicy(false);
    }
  }, [savingPolicy, t, target]);

  const handleConfirmInstall = useCallback(async () => {
    if (!target || entry?.kind !== 'available' || submittingInstall) return;
    setSubmittingInstall(true);
    try {
      const result = await startPeerUpdate(
        target.deviceId,
        entry.targetVersion,
        entry.currentVersion,
        (errorCode) => {
          toast.error(
            t(
              errorCode === 'version_changed'
                ? 'settings.remoteControl.v2.peerUpdate.toast.versionChanged'
                : 'settings.remoteControl.v2.peerUpdate.toast.failed',
              { name: target.deviceName },
            ),
          );
        },
      );
      setConfirmOpen(false);
      if (result.ok) {
        toast.success(
          t(
            result.state === 'relaunching'
              ? 'settings.remoteControl.v2.peerUpdate.toast.relaunching'
              : 'settings.remoteControl.v2.peerUpdate.toast.started',
            { name: target.deviceName, version: result.targetVersion },
          ),
        );
      } else {
        toast.error(
          t(
            result.code === 'PEER_APP_UPDATE_VERSION_CHANGED'
              ? 'settings.remoteControl.v2.peerUpdate.toast.versionChanged'
              : result.code === 'PEER_APP_UPDATE_NO_UPDATE'
                ? 'settings.remoteControl.v2.peerUpdate.toast.noUpdate'
                : result.code === 'PEER_APP_UPDATE_BUSY'
                  ? 'settings.remoteControl.v2.peerUpdate.toast.busy'
                  : 'settings.remoteControl.v2.peerUpdate.toast.failed',
            { name: target.deviceName },
          ),
        );
      }
    } finally {
      setSubmittingInstall(false);
    }
  }, [entry, submittingInstall, t, target]);

  const isCheckingStatus = checking || !entry || entry.kind === 'checking';
  const isUpdating = entry?.kind === 'updating';
  const canInstallNow = !isHost && entry?.kind === 'available';

  const cloudView = cloudComputerId
    ? describeCloudHostUpdate(cloudHost.status, currentVersion, cloudHost.startedHere)
    : null;
  const showCloudHost = cloudView !== null && cloudView.kind !== 'unsupported';
  const cloudReady = cloudView?.kind === 'ready' ? cloudView : null;
  const canUpdateCloudHost = cloudReady !== null && !cloudReady.upToDate;
  const cloudUpdating = cloudView?.kind === 'in-progress';
  const cloudNote = showCloudHost && cloudView ? cloudHostNote(t, cloudView, currentVersion) : null;
  const recheckBusy = showCloudHost ? checking || cloudView?.kind === 'loading' : isCheckingStatus;

  const requestCloudHostUpdate = cloudHost.request;
  const handleConfirmCloudUpdate = useCallback(async () => {
    if (!cloudConfirm) return;
    const result = await requestCloudHostUpdate(cloudConfirm === 'force');
    setCloudConfirm(null);
    if (result.ok) return;
    toast.error(
      t(
        result.code === 'UNAVAILABLE'
          ? 'settings.devices.updateDialog.cloudHost.toastUnavailable'
          : result.code === 'RESULT_UNKNOWN'
            ? 'settings.devices.updateDialog.cloudHost.toastResultUnknown'
            : 'settings.devices.updateDialog.cloudHost.toastFailed',
      ),
    );
  }, [cloudConfirm, requestCloudHostUpdate, t]);

  const activityNotice = useMemo(() => {
    if (!target || !canInstallNow) return null;
    if (!entry.busy) {
      return {
        tone: 'idle' as const,
        text: t('settings.devices.updateDialog.activityIdle'),
      };
    }
    const count = entry.activeTaskCount;
    if (count !== undefined && count > 0) {
      return entry.hasNonResumableBackgroundWork
        ? {
            tone: 'busy' as const,
            text: t('settings.devices.updateDialog.activityTasksAndBackground', { count }),
          }
        : {
            tone: 'resumable' as const,
            text: t('settings.devices.updateDialog.activityTasksOnly', { count }),
          };
    }
    if (count === 0 && entry.hasNonResumableBackgroundWork === true) {
      return {
        tone: 'busy' as const,
        text: t('settings.devices.updateDialog.activityBackgroundOnly'),
      };
    }
    return {
      tone: 'busy' as const,
      text: t('settings.devices.updateDialog.busyHint'),
    };
  }, [canInstallNow, entry, t, target]);

  if (!target) return null;

  return (
    <>
      <Dialog.Root open={open} onOpenChange={onOpenChange}>
        <Dialog.Portal>
          <Dialog.Overlay
            className="modal-scrim fixed inset-0 z-modal"
            style={WINDOW_DRAG_STYLE}
          >
            <Dialog.Content
              aria-describedby={undefined}
              className="modal-panel fixed inset-0 z-modal m-auto flex h-fit max-h-[85vh] w-[min(460px,calc(100vw-32px))] flex-col p-5 text-[var(--text-primary)]"
              style={WINDOW_NO_DRAG_STYLE}
              onPointerDownOutside={(event) => event.preventDefault()}
              onInteractOutside={(event) => event.preventDefault()}
            >
              <div className="shrink-0">
                <Dialog.Title className="text-18 font-medium leading-[1.35] text-[var(--text-primary)]">
                  {t('settings.devices.updateDialog.title', { name: target.deviceName })}
                </Dialog.Title>
                <p className="mt-1 text-12 text-[var(--text-secondary)]">
                  {currentVersion
                    ? t('settings.devices.updateDialog.currentVersionSubtitle', { version: currentVersion })
                    : t('settings.devices.updateDialog.subtitleFallback')}
                </p>
              </div>

              <div className="mt-4 flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain">
                <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-3.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                      <span className="text-13 font-medium text-[var(--text-primary)]">
                        {t('settings.devices.updateDialog.versionSectionTitle')}
                      </span>
                      {showCloudHost && cloudView ? (
                        <CloudHostStatusBadge view={cloudView} />
                      ) : isCheckingStatus ? (
                        <Badge size="xs" tone="neutral">
                          <Spinner size={11} />
                          <span>{t('settings.devices.updateDialog.statusChecking')}</span>
                        </Badge>
                      ) : isHost ? (
                        <Badge size="xs" tone="neutral">
                          {t('settings.devices.updateDialog.statusHostManaged')}
                        </Badge>
                      ) : entry?.kind === 'available' ? (
                        <Badge size="xs" tone="accent" mono>
                          {t('settings.devices.updateDialog.statusAvailable', { version: entry.targetVersion })}
                        </Badge>
                      ) : entry?.kind === 'updating' ? (
                        <Badge size="xs" tone="accent">
                          <Spinner size={11} />
                          <span>
                            {entry.phase === 'relaunching'
                              ? t('settings.devices.updateDialog.statusRelaunching')
                              : t('settings.devices.updateDialog.statusDownloading')}
                          </span>
                        </Badge>
                      ) : entry?.kind === 'up-to-date' ? (
                        <Badge size="xs" tone="outline" icon={<CheckCircle2 size={11} />}>
                          {t('settings.devices.updateDialog.statusUpToDate')}
                        </Badge>
                      ) : entry?.kind === 'unsupported' ? (
                        <Badge size="xs" tone="neutral">
                          {t('settings.devices.updateDialog.statusUnsupported')}
                        </Badge>
                      ) : (
                        <Badge size="xs" tone="neutral">
                          {t('settings.devices.updateDialog.statusUnavailable')}
                        </Badge>
                      )}
                    </div>
                    {!isUpdating && !cloudUpdating && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={recheckBusy}
                        onClick={() => void handleRecheck()}
                      >
                        <Spinner icon={RefreshCw} size={12} spinning={recheckBusy} />
                        {t('settings.devices.updateDialog.recheck')}
                      </Button>
                    )}
                  </div>

                  {showCloudHost && cloudView ? (
                    <div className="mt-2.5 flex flex-col gap-2">
                      {cloudNote && (
                        <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">{cloudNote}</p>
                      )}
                      {cloudReady?.outcome && (
                        <div
                          data-testid="cloud-host-update-outcome"
                          className="flex items-start gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-2 text-12 text-[var(--text-secondary)]"
                        >
                          {cloudReady.outcome.status === 'updated' || cloudReady.outcome.status === 'already_current' ? (
                            <CheckCircle2
                              size={14}
                              className="mt-0.5 shrink-0 text-[var(--status-success)]"
                              aria-hidden
                            />
                          ) : (
                            <AlertTriangle
                              size={14}
                              className="mt-0.5 shrink-0 text-[var(--warning-accent)]"
                              aria-hidden
                            />
                          )}
                          <span className="min-w-0 flex-1">
                            {t(CLOUD_HOST_OUTCOME_KEYS[cloudReady.outcome.status], {
                              version: cloudReady.outcome.targetVersion ?? cloudReady.latestVersion,
                            })}
                          </span>
                          {cloudReady.outcome.status === 'busy' && canUpdateCloudHost && (
                            <Button
                              variant="secondary"
                              size="sm"
                              disabled={cloudHost.submitting}
                              onClick={() => setCloudConfirm('force')}
                            >
                              {t('settings.devices.updateDialog.cloudHost.forceUpdate')}
                            </Button>
                          )}
                        </div>
                      )}
                      {onOpenRemoteSettings && (
                        <div>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              onOpenChange(false);
                              onOpenRemoteSettings(target.deviceId);
                            }}
                          >
                            {t('settings.devices.updateDialog.openRemoteSettings')}
                          </Button>
                        </div>
                      )}
                    </div>
                  ) : isHost ? (
                    <div className="mt-2.5 flex flex-col gap-2">
                      <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                        {t('settings.devices.updateDialog.hostNote')}
                      </p>
                      {onOpenRemoteSettings && (
                        <div>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => {
                              onOpenChange(false);
                              onOpenRemoteSettings(target.deviceId);
                            }}
                          >
                            {t('settings.devices.updateDialog.openRemoteSettings')}
                          </Button>
                        </div>
                      )}
                    </div>
                  ) : entry?.kind === 'available' ? (
                    <div className="mt-2.5 flex flex-col gap-2">
                      <p className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                        {t('settings.devices.updateDialog.availableNote', {
                          current: entry.currentVersion,
                          target: entry.targetVersion,
                        })}
                      </p>
                      {activityNotice && (
                        <div
                          data-testid="update-dialog-activity-notice"
                          className="flex items-start gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-2 text-12 text-[var(--text-secondary)]"
                        >
                          {activityNotice.tone === 'idle' ? (
                            <CheckCircle2
                              size={14}
                              className="mt-0.5 shrink-0 text-[var(--status-success)]"
                              aria-hidden
                            />
                          ) : activityNotice.tone === 'resumable' ? (
                            <Info
                              size={14}
                              className="mt-0.5 shrink-0 text-[var(--text-secondary)]"
                              aria-hidden
                            />
                          ) : (
                            <AlertTriangle
                              size={14}
                              className="mt-0.5 shrink-0 text-[var(--warning-accent)]"
                              aria-hidden
                            />
                          )}
                          <span>{activityNotice.text}</span>
                        </div>
                      )}
                    </div>
                  ) : entry?.kind === 'updating' ? (
                    <p className="mt-2.5 text-12 leading-[1.5] text-[var(--text-secondary)]">
                      {entry.phase === 'relaunching'
                        ? t('settings.devices.updateDialog.relaunchingNote', { version: entry.targetVersion })
                        : t('settings.devices.updateDialog.downloadingNote', { version: entry.targetVersion })}
                    </p>
                  ) : entry?.kind === 'up-to-date' ? (
                    <p className="mt-2.5 text-12 leading-[1.5] text-[var(--text-secondary)]">
                      {t('settings.devices.updateDialog.upToDateNote', { version: entry.currentVersion })}
                    </p>
                  ) : entry?.kind === 'unsupported' ? (
                    <p className="mt-2.5 text-12 leading-[1.5] text-[var(--text-secondary)]">
                      {t('settings.devices.updateDialog.unsupportedNote')}
                    </p>
                  ) : entry?.kind === 'unavailable' ? (
                    <p className="mt-2.5 text-12 leading-[1.5] text-[var(--text-secondary)]">
                      {t('settings.devices.updateDialog.unavailableNote')}
                    </p>
                  ) : null}
                </div>

                {!isHost && (
                  <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-3.5">
                    <div className="text-13 font-medium text-[var(--text-primary)]">
                      {t('settings.devices.updateDialog.policySectionTitle')}
                    </div>

                    {isCheckingStatus && !policy ? (
                      <div className="mt-2.5 flex items-center gap-2 text-12 text-[var(--text-secondary)]">
                        <Spinner size={13} />
                        <span>{t('settings.devices.updateDialog.loadingPolicy')}</span>
                      </div>
                    ) : canManageAutoUpdate ? (
                      unattendedSupported ? (
                        <div className="mt-2.5 flex flex-col gap-3">
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="text-13 text-[var(--text-primary)]">
                                {t('settings.about.autoUpdateLabel')}
                              </div>
                              <p className="mt-0.5 text-12 leading-[1.45] text-[var(--text-secondary)]">
                                {t('settings.about.autoUpdateDescription')}
                              </p>
                            </div>
                            <Switch
                              checked={autoRelaunchOnIdle}
                              disabled={savingPolicy || isUpdating}
                              onCheckedChange={(checked) => void handleToggleAutoUpdate(checked)}
                              aria-label={t('settings.about.autoUpdateLabel')}
                            />
                          </div>

                          {autoRelaunchOnIdle && (
                            <div className="flex items-start justify-between gap-3 border-t border-[var(--border-default)] pt-3">
                              <div className="min-w-0">
                                <div className="text-13 text-[var(--text-primary)]">
                                  {t('settings.about.autoUpdateWindowLabel')}
                                </div>
                                <p className="mt-0.5 text-12 leading-[1.45] text-[var(--text-secondary)]">
                                  {targetTimeZone
                                    ? t('settings.devices.updateDialog.windowTimezoneHint', { timeZone: targetTimeZone })
                                    : t('settings.devices.updateDialog.windowLocalHint')}
                                </p>
                              </div>
                              <Select
                                label={t('settings.about.autoUpdateWindowLabel')}
                                value={serializeAutoUpdateWindow(autoUpdateWindow)}
                                options={windowOptions}
                                onValueChange={(value) => void handleWindowChange(value)}
                                disabled={savingPolicy || isUpdating}
                                size="compact"
                                width="sm"
                              />
                            </div>
                          )}
                        </div>
                      ) : (
                        <p className="mt-2 text-12 leading-[1.5] text-[var(--text-secondary)]">
                          {t('settings.about.linuxUpdateDescription')}
                        </p>
                      )
                    ) : (
                      <p className="mt-2 text-12 leading-[1.5] text-[var(--text-secondary)]">
                        {t('settings.devices.updateDialog.legacyPolicyNote')}
                      </p>
                    )}
                  </div>
                )}
              </div>

              <div className="mt-5 flex shrink-0 items-center justify-end gap-2.5">
                <Button variant="secondary" size="lg" onClick={() => onOpenChange(false)}>
                  {t('settings.devices.updateDialog.done')}
                </Button>
                {canInstallNow && (
                  <Button
                    variant="primary"
                    size="lg"
                    disabled={submittingInstall}
                    onClick={() => setConfirmOpen(true)}
                  >
                    {t('settings.devices.updateDialog.installNow', { version: entry.targetVersion })}
                  </Button>
                )}
                {canUpdateCloudHost && (
                  <Button
                    variant="primary"
                    size="lg"
                    disabled={cloudHost.submitting}
                    onClick={() => setCloudConfirm('update')}
                  >
                    {t('settings.devices.updateDialog.installNow', { version: cloudReady.latestVersion })}
                  </Button>
                )}
              </div>
            </Dialog.Content>
          </Dialog.Overlay>
        </Dialog.Portal>
      </Dialog.Root>

      <ConfirmDialog
        open={confirmOpen && canInstallNow}
        onOpenChange={(next) => {
          if (!submittingInstall) setConfirmOpen(next);
        }}
        zIndex={Z_INDEX_LAYERS.modal + 10}
        title={t('settings.remoteControl.v2.peerUpdate.confirm.title', { name: target.deviceName })}
        description={
          canInstallNow
            ? [
                t('settings.remoteControl.v2.peerUpdate.confirm.description', {
                  from: entry.currentVersion,
                  to: entry.targetVersion,
                }),
                entry.busy
                  ? (activityNotice?.text ?? t('settings.remoteControl.v2.peerUpdate.confirm.busyWarning'))
                  : '',
                targetPlatform === 'linux'
                  ? t('settings.remoteControl.v2.peerUpdate.confirm.linuxPermissionHint')
                  : targetPlatform === 'win32'
                    ? t('settings.remoteControl.v2.peerUpdate.confirm.windowsPermissionHint')
                    : '',
              ]
                .filter(Boolean)
                .join('\n')
            : undefined
        }
        confirmText={t('settings.remoteControl.v2.peerUpdate.confirm.action')}
        loading={submittingInstall}
        onConfirm={() => void handleConfirmInstall()}
      />

      <ConfirmDialog
        open={cloudConfirm !== null && canUpdateCloudHost}
        onOpenChange={(next) => {
          if (!next && !cloudHost.submitting) setCloudConfirm(null);
        }}
        zIndex={Z_INDEX_LAYERS.modal + 10}
        title={t('settings.remoteControl.v2.peerUpdate.confirm.title', { name: target.deviceName })}
        description={
          cloudConfirm === 'force'
            ? t('settings.devices.updateDialog.cloudHost.forceConfirmDescription')
            : cloudReady && currentVersion
              ? t('settings.devices.updateDialog.cloudHost.confirmDescription', {
                  from: currentVersion,
                  to: cloudReady.latestVersion,
                })
              : t('settings.devices.updateDialog.cloudHost.confirmDescriptionNoCurrent', {
                  to: cloudReady?.latestVersion ?? '',
                })
        }
        confirmText={
          cloudConfirm === 'force'
            ? t('settings.devices.updateDialog.cloudHost.forceUpdate')
            : t('settings.remoteControl.v2.peerUpdate.confirm.action')
        }
        confirmVariant={cloudConfirm === 'force' ? 'destructive' : 'default'}
        loading={cloudHost.submitting}
        onConfirm={() => void handleConfirmCloudUpdate()}
      />
    </>
  );
}

function CloudHostStatusBadge({ view }: { view: CloudHostUpdateView }) {
  const { t } = useTranslation();
  switch (view.kind) {
    case 'loading':
      return (
        <Badge size="xs" tone="neutral">
          <Spinner size={11} />
          <span>{t('settings.devices.updateDialog.statusChecking')}</span>
        </Badge>
      );
    case 'in-progress':
      return (
        <Badge size="xs" tone="accent">
          <Spinner size={11} />
          <span>{t('settings.devices.updateDialog.cloudHost.statusUpdating')}</span>
        </Badge>
      );
    case 'ready':
      return view.upToDate ? (
        <Badge size="xs" tone="outline" icon={<CheckCircle2 size={11} />}>
          {t('settings.devices.updateDialog.statusUpToDate')}
        </Badge>
      ) : (
        <Badge size="xs" tone="accent">
          {t('settings.devices.updateDialog.statusAvailable', { version: view.latestVersion })}
        </Badge>
      );
    case 'unavailable':
      return (
        <Badge size="xs" tone="neutral">
          {t('settings.devices.updateDialog.cloudHost.statusBlocked')}
        </Badge>
      );
    default:
      return (
        <Badge size="xs" tone="neutral">
          {t('settings.devices.updateDialog.statusUnavailable')}
        </Badge>
      );
  }
}

function cloudHostNote(
  t: TFunction,
  view: CloudHostUpdateView,
  currentVersion: string | null,
): string | null {
  switch (view.kind) {
    case 'error':
      return t('settings.devices.updateDialog.cloudHost.readFailed');
    case 'unavailable':
      return t(
        (view.reason ? CLOUD_HOST_REASON_KEYS[view.reason] : undefined)
          ?? 'settings.devices.updateDialog.cloudHost.reasonUnsupported',
      );
    case 'in-progress':
      return view.targetVersion
        ? t('settings.devices.updateDialog.cloudHost.updatingNote', { version: view.targetVersion })
        : t('settings.devices.updateDialog.cloudHost.updatingNoteNoVersion');
    case 'ready':
      if (!view.upToDate) {
        return currentVersion
          ? t('settings.devices.updateDialog.cloudHost.availableNote', {
              current: currentVersion,
              target: view.latestVersion,
            })
          : t('settings.devices.updateDialog.cloudHost.availableNoteNoCurrent', { target: view.latestVersion });
      }
      return view.outcome
        ? null
        : t('settings.devices.updateDialog.upToDateNote', { version: currentVersion ?? view.latestVersion });
    default:
      return null;
  }
}
