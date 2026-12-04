import * as Dialog from '@radix-ui/react-dialog';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, CheckCircle2, RefreshCw } from 'lucide-react';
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

export interface DeviceUpdateDialogTarget {
  deviceId: string;
  deviceName: string;
  appVersion?: string | null;
  platform?: string | null;
  isHost?: boolean;
}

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

/**
 * 跨设备更新弹窗（全设备通用：Mac / Windows / Linux 桌面 / 自建 Host / 云主机）。
 *
 * - 打开时按需向对端查一次状态（`device-link:peer-app-update:v1`），不后台轮询。
 * - 支持读写对端的「空闲时自动更新」开关与「更新时段」（与本机「关于」页同款控件）。
 * - 触发远程立即更新前仍走二次确认，并在重启期间交给 peerUpdateStore 持续观察。
 */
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
    }
  }, [open]);

  const handleRecheck = useCallback(async () => {
    if (!target || checking) return;
    setChecking(true);
    try {
      await probePeerUpdate(target.deviceId, { force: true, observedVersion: target.appVersion });
    } finally {
      setChecking(false);
    }
  }, [checking, target]);

  const policy = entry && 'policy' in entry ? entry.policy : undefined;
  const isHost = policy?.runtimeKind === 'host' || target?.isHost === true;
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
      return {
        tone: 'busy' as const,
        text: entry.hasNonResumableBackgroundWork
          ? t('settings.devices.updateDialog.activityTasksAndBackground', { count })
          : t('settings.devices.updateDialog.activityTasksOnly', { count }),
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
                      {isCheckingStatus ? (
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
                    {!isUpdating && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={isCheckingStatus}
                        onClick={() => void handleRecheck()}
                      >
                        <Spinner icon={RefreshCw} size={12} spinning={isCheckingStatus} />
                        {t('settings.devices.updateDialog.recheck')}
                      </Button>
                    )}
                  </div>

                  {isHost ? (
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
    </>
  );
}
