import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Select } from '@/components/ui/select';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import {
  BotConfigCopyError,
  copyBotConfiguration,
  isCopyableBotIdentity,
  totalMissingCapabilities,
  type BotConfigCopySource,
  type BotConfigCopyTarget,
} from './botConfigCopy';
import { BotModelSelectionRequiredError, useBotProfiles } from './botStore';
import { withoutShadowedBots } from './companionCloudPresentation';
import { useCompanionCloud } from './companionCloudStore';
import { useRemoteBots } from './useRemoteBots';

export interface BotConfigCopyDialogProps {
  source: BotConfigCopySource | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function useOnlineCopyTargetDevices() {
  const devices = useDeviceLinkDeviceList();
  const revoked = useSyncExternalStore(revokedDevicesStore.subscribe, revokedDevicesStore.getSnapshot);
  return useMemo(
    () => (devices ?? []).filter(
      (device) => !device.isSelf
        && isCindyApp(device.app)
        && !isMobilePlatform(device.platform)
        && device.online
        && device.remoteControlEnabled
        && device.controlEnabled
        && !revoked.has(device.deviceId),
    ),
    [devices, revoked],
  );
}

export function BotConfigCopyDialog({ source, open, onOpenChange }: BotConfigCopyDialogProps) {
  if (!open || !source) return null;
  return <BotConfigCopyDialogContent source={source} onOpenChange={onOpenChange} />;
}

function BotConfigCopyDialogContent({
  source,
  onOpenChange,
}: {
  source: BotConfigCopySource;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const localProfiles = useBotProfiles();
  const remoteBots = useRemoteBots();
  const cloud = useCompanionCloud();
  const targetDevices = useOnlineCopyTargetDevices();
  const [targetDeviceId, setTargetDeviceId] = useState<string>('');
  const [mode, setMode] = useState<'create' | 'update'>('create');
  const [existingBotId, setExistingBotId] = useState<string>('');
  const [confirmOverwriteOpen, setConfirmOverwriteOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const toRemote = source.kind === 'local';
  const effectiveDeviceId = toRemote
    ? (targetDevices.some((device) => device.deviceId === targetDeviceId) ? targetDeviceId : targetDevices[0]?.deviceId ?? '')
    : '';
  const selectedDevice = toRemote
    ? targetDevices.find((device) => device.deviceId === effectiveDeviceId) ?? null
    : null;

  const existingCandidates = useMemo(() => {
    if (toRemote) {
      if (!effectiveDeviceId) return [];
      return remoteBots
        .filter((bot) => bot.deviceId === effectiveDeviceId && bot.status !== 'archived' && bot.status !== 'deleting' && isCopyableBotIdentity(bot))
        .map((bot) => ({ id: bot.id, name: bot.name }));
    }
    return withoutShadowedBots(localProfiles, cloud)
      .filter((bot) => bot.status !== 'archived' && bot.status !== 'deleting' && isCopyableBotIdentity(bot))
      .map((bot) => ({ id: bot.id, name: bot.name }));
  }, [toRemote, effectiveDeviceId, remoteBots, localProfiles, cloud]);

  useEffect(() => {
    setMode('create');
    setExistingBotId('');
    setConfirmOverwriteOpen(false);
    setError(null);
    if (source.kind === 'local') {
      setTargetDeviceId((current) =>
        targetDevices.some((device) => device.deviceId === current) ? current : (targetDevices[0]?.deviceId ?? ''),
      );
    }
  }, [source, targetDevices]);

  useEffect(() => {
    if (mode !== 'update') return;
    if (existingCandidates.length === 0) {
      setMode('create');
      setExistingBotId('');
      return;
    }
    if (!existingCandidates.some((item) => item.id === existingBotId)) {
      setExistingBotId(existingCandidates[0]!.id);
    }
  }, [mode, existingCandidates, existingBotId]);

  const selectedExisting = existingCandidates.find((item) => item.id === existingBotId) ?? null;
  const targetDeviceLabel = toRemote
    ? (selectedDevice?.name.trim() || t('bots.cloud.unknownDevice'))
    : t('bots.cloud.thisComputer');

  const errorMessageFor = (cause: unknown): string => {
    if (cause instanceof BotModelSelectionRequiredError) {
      return t('bots.guided.modelRequired');
    }
    if (cause instanceof BotConfigCopyError) {
      if (cause.code === 'PROFILE_SNAPSHOT_MISSING') {
        return t('bots.copyConfig.errors.snapshotMissing', { name: source.name });
      }
      if (cause.code === 'CINDY_NOT_ALLOWED') {
        return t('bots.copyConfig.errors.cindyNotAllowed');
      }
      if (cause.code === 'UNSUPPORTED_CAPABILITY') {
        return t('bots.copyConfig.errors.hostUnsupported', { device: targetDeviceLabel });
      }
      if (cause.code === 'OFFLINE') {
        return t('bots.copyConfig.errors.offline');
      }
      if (cause.code === 'NOT_ENABLED' || cause.code === 'NOT_FOUND') {
        return t('bots.copyConfig.errors.snapshotUnavailable', { name: source.name });
      }
      return t('bots.copyConfig.errors.failed');
    }
    const ipc = extractIpcError(cause);
    const code = ipc?.code;
    if (code === 'BOT_CREATION_MODEL_UNAVAILABLE' || (code === 'INVALID_PARAMS' && ipc?.message.endsWith('Model route unavailable'))) {
      return t('bots.guided.remoteDefaultModelRequired', { device: targetDeviceLabel });
    }
    if (code === 'UNSUPPORTED_CAPABILITY' || code === 'DEVICE_LINK_CHANNEL_NOT_ALLOWED') {
      return t('bots.copyConfig.errors.hostUnsupported', { device: targetDeviceLabel });
    }
    if (code === 'DEVICE_LINK_ACCESS_REVOKED' || code === 'DEVICE_LINK_REMOTE_DISABLED' || code === 'DEVICE_LINK_CONTROL_DISABLED') {
      return t('bots.cloud.homeControlOff', { device: targetDeviceLabel });
    }
    if (code === 'DEVICE_LINK_NOT_CONNECTED' || code === 'DEVICE_LINK_DEVICE_OFFLINE') {
      return t('bots.cloud.homeOffline', { device: targetDeviceLabel });
    }
    return t('bots.copyConfig.errors.failed');
  };

  const executeCopy = async () => {
    if (busyRef.current) return;
    if (toRemote && !selectedDevice) {
      setError(t('bots.copyConfig.errors.noTargetDevice'));
      return;
    }
    if (mode === 'update' && !selectedExisting) {
      setError(t('bots.copyConfig.errors.noTargetBuddy'));
      return;
    }
    const target: BotConfigCopyTarget = toRemote
      ? {
          kind: 'remote',
          deviceId: selectedDevice!.deviceId,
          deviceName: selectedDevice!.name,
          ...(mode === 'update' && selectedExisting
            ? { existingBotId: selectedExisting.id, existingBotName: selectedExisting.name }
            : {}),
        }
      : {
          kind: 'local',
          ...(mode === 'update' && selectedExisting
            ? { existingBotId: selectedExisting.id, existingBotName: selectedExisting.name }
            : {}),
        };

    busyRef.current = true;
    setBusy(true);
    setError(null);
    setConfirmOverwriteOpen(false);
    const owner = getDataOwnerGeneration();
    try {
      const result = await copyBotConfiguration({
        source,
        target,
        locale: i18n.language,
      });
      if (!aliveRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      const missingItems = totalMissingCapabilities(result.missing);
      const route = result.deviceId
        ? `/bots/remote/${encodeURIComponent(result.deviceId)}/${encodeURIComponent(result.botId)}`
        : `/bots/${encodeURIComponent(result.botId)}`;
      const openAction = {
        label: t('bots.copyConfig.openBuddy'),
        onClick: () => {
          if (isDataOwnerGenerationCurrent(owner)) navigate(route);
        },
      };
      if (missingItems.length > 0) {
        const preview = missingItems.slice(0, 4).join(', ');
        const suffix = missingItems.length > 4 ? ` (+${missingItems.length - 4})` : '';
        toast.warning(
          t(result.mode === 'update' ? 'bots.copyConfig.updatedWithMissing' : 'bots.copyConfig.copiedWithMissing', {
            name: result.botName,
            device: targetDeviceLabel,
            items: `${preview}${suffix}`,
          }),
          { duration: 8000, action: openAction },
        );
      } else {
        toast.success(
          t(result.mode === 'update' ? 'bots.copyConfig.updated' : 'bots.copyConfig.copied', {
            name: result.botName,
            device: targetDeviceLabel,
          }),
          { duration: 6000, action: openAction },
        );
      }
      onOpenChange(false);
    } catch (cause) {
      if (!aliveRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (cause instanceof BotConfigCopyError && cause.code === 'OWNER_CHANGED') return;
      setError(errorMessageFor(cause));
    } finally {
      busyRef.current = false;
      if (aliveRef.current) setBusy(false);
    }
  };

  const handlePrimaryClick = () => {
    if (mode === 'update') {
      if (!selectedExisting) {
        setError(t('bots.copyConfig.errors.noTargetBuddy'));
        return;
      }
      setConfirmOverwriteOpen(true);
      return;
    }
    void executeCopy();
  };

  const canSubmit = !busy && (!toRemote || !!selectedDevice) && (mode === 'create' || !!selectedExisting);

  return (
    <>
      <Dialog.Root open onOpenChange={(next) => { if (!busyRef.current) onOpenChange(next); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
          <Dialog.Content
            onPointerDownOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => {
              if (busyRef.current) event.preventDefault();
            }}
            className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex w-[min(460px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col gap-4 p-5 text-[var(--text-primary)] outline-none"
          >
            <div>
              <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">
                {t('bots.copyConfig.title', { name: source.name })}
              </Dialog.Title>
              <Dialog.Description className="mt-1.5 text-13 leading-5 text-[var(--text-secondary)]">
                {t('bots.copyConfig.scopeHint')}
              </Dialog.Description>
            </div>

            <div className="flex flex-col gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3.5 text-13">
              <div className="flex items-center justify-between gap-4">
                <span className="text-[var(--text-secondary)]">{t('bots.copyConfig.targetDeviceLabel')}</span>
                {toRemote ? (
                  targetDevices.length > 0 ? (
                    <Select
                      label={t('bots.copyConfig.targetDeviceLabel')}
                      size="compact"
                      width="sm"
                      disabled={busy}
                      value={effectiveDeviceId}
                      options={targetDevices.map((device) => ({
                        value: device.deviceId,
                        label: device.name,
                      }))}
                      onValueChange={(value) => {
                        setTargetDeviceId(value);
                        setError(null);
                      }}
                    />
                  ) : (
                    <span className="text-12 text-[var(--text-tertiary)]">
                      {t('bots.copyConfig.errors.noTargetDevice')}
                    </span>
                  )
                ) : (
                  <span className="font-medium text-[var(--text-primary)]">
                    {t('bots.cloud.thisComputer')}
                  </span>
                )}
              </div>

              <div className="flex items-center justify-between gap-4">
                <span className="text-[var(--text-secondary)]">{t('bots.copyConfig.modeLabel')}</span>
                <Select
                  label={t('bots.copyConfig.modeLabel')}
                  size="compact"
                  width="sm"
                  disabled={busy}
                  value={mode}
                  options={[
                    { value: 'create', label: t('bots.copyConfig.modeCreate') },
                    ...(existingCandidates.length > 0
                      ? [{ value: 'update', label: t('bots.copyConfig.modeUpdate') }]
                      : []),
                  ]}
                  onValueChange={(value) => {
                    setMode(value === 'update' ? 'update' : 'create');
                    setError(null);
                  }}
                />
              </div>

              {mode === 'update' && existingCandidates.length > 0 ? (
                <div className="flex flex-col gap-2 border-t border-[var(--border-default)] pt-3">
                  <div className="flex items-center justify-between gap-4">
                    <span className="text-[var(--text-secondary)]">{t('bots.copyConfig.targetBuddyLabel')}</span>
                    <Select
                      label={t('bots.copyConfig.targetBuddyLabel')}
                      size="compact"
                      width="sm"
                      disabled={busy}
                      value={selectedExisting?.id ?? ''}
                      options={existingCandidates.map((item) => ({
                        value: item.id,
                        label: item.name,
                      }))}
                      onValueChange={(value) => {
                        setExistingBotId(value);
                        setError(null);
                      }}
                    />
                  </div>
                  <p className="text-12 leading-5 text-[var(--text-tertiary)]">
                    {t('bots.copyConfig.overwriteHint')}
                  </p>
                </div>
              ) : null}
            </div>

            {error ? (
              <p role="alert" className="text-12 leading-5 text-[var(--text-danger)]">
                {error}
              </p>
            ) : null}

            <div className="flex justify-end gap-2.5">
              <Button
                type="button"
                variant="secondary"
                palette="confirmation"
                size="lg"
                disabled={busy}
                onClick={() => onOpenChange(false)}
              >
                {t('bots.cancel')}
              </Button>
              <Button
                type="button"
                variant="cta"
                palette="confirmation"
                size="lg"
                loading={busy}
                disabled={!canSubmit}
                onClick={handlePrimaryClick}
              >
                {t(mode === 'update' ? 'bots.copyConfig.submitUpdate' : 'bots.copyConfig.submitCreate')}
              </Button>
            </div>
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

      <ConfirmDialog
        open={confirmOverwriteOpen}
        onOpenChange={(next) => { if (!busy) setConfirmOverwriteOpen(next); }}
        title={t('bots.copyConfig.confirmOverwriteTitle', { name: selectedExisting?.name ?? '' })}
        description={t('bots.copyConfig.confirmOverwriteDescription', {
          source: source.name,
          target: selectedExisting?.name ?? '',
          device: targetDeviceLabel,
        })}
        confirmText={t('bots.copyConfig.confirmOverwriteAction')}
        cancelText={t('bots.cancel')}
        confirmVariant="destructive"
        loading={busy}
        onConfirm={() => void executeCopy()}
      />
    </>
  );
}
