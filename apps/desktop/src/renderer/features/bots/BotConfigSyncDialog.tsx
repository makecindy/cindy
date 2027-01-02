import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { isCindyApp, isMobilePlatform } from '@cindy/maker-shared/device-list';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { toast } from '@/lib/toast';
import { normalizeBotName } from '../../../shared/botCreation';
import { useBotProfiles, type BotProfile } from './botStore';
import {
  BotConfigSyncError,
  pickUniqueCopyName,
  syncBotConfigAcrossDevices,
  type BotConfigSyncErrorCode,
  type BotConfigSyncSource,
  type BotConfigSyncTarget,
} from './botConfigSync';
import { useRemoteBotsSnapshot } from './remoteBotsSnapshot';
import { retryRemoteBotRoster } from './useRemoteBots';

interface TargetDeviceOption {
  value: string;
  label: string;
  deviceId: string | null;
  deviceName: string;
}

function errorKeyFor(code: BotConfigSyncErrorCode): string {
  switch (code) {
    case 'PROFILE_SNAPSHOT_MISSING':
      return 'bots.configSync.errors.snapshotMissing';
    case 'REMOTE_HOST_UNSUPPORTED':
      return 'bots.configSync.errors.remoteUnsupported';
    case 'REMOTE_OFFLINE':
      return 'bots.configSync.errors.remoteOffline';
    case 'REMOTE_CONTROL_OFF':
      return 'bots.configSync.errors.remoteControlOff';
    case 'REMOTE_MAIN_TASK_UNAVAILABLE':
      return 'bots.configSync.errors.remoteMainTaskUnavailable';
    case 'MODEL_REQUIRED':
    case 'REMOTE_MODEL_UNAVAILABLE':
      return 'bots.configSync.errors.remoteModelUnavailable';
    case 'DUPLICATE_NAME':
      return 'bots.guided.duplicateName';
    case 'CINDY_IDENTITY_BLOCKED':
      return 'bots.configSync.errors.cindyBlocked';
    default:
      return 'bots.configSync.errors.failed';
  }
}

export function useOnlineControllableComputers(excludeDeviceId?: string) {
  const devices = useDeviceLinkDeviceList();
  const revoked = useSyncExternalStore(revokedDevicesStore.subscribe, revokedDevicesStore.getSnapshot);
  return useMemo(
    () =>
      (devices ?? []).filter(
        (device) =>
          !device.isSelf
          && device.deviceId !== excludeDeviceId
          && isCindyApp(device.app)
          && !isMobilePlatform(device.platform)
          && device.online
          && device.remoteControlEnabled
          && device.controlEnabled
          && !revoked.has(device.deviceId),
      ),
    [devices, excludeDeviceId, revoked],
  );
}

export function BotConfigSyncDialog({
  source,
  open,
  onOpenChange,
}: {
  source: BotConfigSyncSource | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  if (!open || !source) return null;
  return (
    <BotConfigSyncDialogContent
      key={`${source.kind}:${source.kind === 'remote' ? source.bot.deviceId : 'local'}:${source.bot.id}`}
      source={source}
      onOpenChange={onOpenChange}
    />
  );
}

function BotConfigSyncDialogContent({
  source,
  onOpenChange,
}: {
  source: BotConfigSyncSource;
  onOpenChange: (open: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const localProfiles = useBotProfiles();
  const remoteBots = useRemoteBotsSnapshot();
  const excludeDeviceId = source.kind === 'remote' ? source.bot.deviceId : undefined;
  const controllablePeers = useOnlineControllableComputers(excludeDeviceId);

  const deviceOptions = useMemo<TargetDeviceOption[]>(() => {
    const options: TargetDeviceOption[] = [];
    if (source.kind === 'remote') {
      options.push({
        value: 'local',
        label: t('bots.cloud.thisComputer'),
        deviceId: null,
        deviceName: t('bots.cloud.thisComputer'),
      });
    }
    for (const peer of controllablePeers) {
      options.push({
        value: `device:${peer.deviceId}`,
        label: peer.name,
        deviceId: peer.deviceId,
        deviceName: peer.name,
      });
    }
    return options;
  }, [controllablePeers, source.kind, t]);

  const [selectedDeviceValue, setSelectedDeviceValue] = useState<string>(() => deviceOptions[0]?.value ?? '');
  const [resumableTarget, setResumableTarget] = useState<{
    deviceId: string | null;
    id: string;
    name: string;
    localProfile?: BotProfile;
  } | null>(null);
  const selectedDevice = deviceOptions.find((option) => option.value === selectedDeviceValue) ?? deviceOptions[0] ?? null;

  const effectiveLocalProfiles = useMemo(() => {
    if (
      resumableTarget
      && resumableTarget.deviceId === null
      && resumableTarget.localProfile
      && resumableTarget.localProfile.id === resumableTarget.id
      && !localProfiles.some((profile) => profile.id === resumableTarget.id)
    ) {
      return [resumableTarget.localProfile, ...localProfiles];
    }
    return localProfiles;
  }, [localProfiles, resumableTarget]);

  const existingTargets = useMemo(() => {
    if (!selectedDevice) return [];
    if (!selectedDevice.deviceId) {
      return effectiveLocalProfiles
        .filter((profile) => profile.status === 'active' && profile.templateId !== 'cindy')
        .map((profile) => ({ id: profile.id, name: profile.name }));
    }
    const list = remoteBots
      .filter(
        (bot) =>
          bot.deviceId === selectedDevice.deviceId
          && bot.status !== 'archived'
          && bot.status !== 'deleting'
          && bot.templateId !== 'cindy'
          && bot.id !== 'cindy-default',
      )
      .map((bot) => ({ id: bot.id, name: bot.name }));
    if (
      resumableTarget
      && resumableTarget.deviceId === selectedDevice.deviceId
      && !list.some((entry) => entry.id === resumableTarget.id)
    ) {
      list.unshift({ id: resumableTarget.id, name: resumableTarget.name });
    }
    return list;
  }, [effectiveLocalProfiles, remoteBots, resumableTarget, selectedDevice]);

  const existingNamesOnTarget = useMemo(() => {
    if (!selectedDevice) return [];
    if (!selectedDevice.deviceId) {
      return effectiveLocalProfiles.filter((profile) => profile.status !== 'archived').map((profile) => profile.name);
    }
    return remoteBots
      .filter((bot) => bot.deviceId === selectedDevice.deviceId && bot.status !== 'archived')
      .map((bot) => bot.name);
  }, [effectiveLocalProfiles, remoteBots, selectedDevice]);

  const [mode, setMode] = useState<'create' | 'update'>('create');
  const [name, setName] = useState(() => pickUniqueCopyName(source.bot.name, existingNamesOnTarget));
  const [nameEdited, setNameEdited] = useState(false);
  const [targetBotId, setTargetBotId] = useState<string>(() => existingTargets[0]?.id ?? '');
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!nameEdited) {
      setName(pickUniqueCopyName(source.bot.name, existingNamesOnTarget));
    }
  }, [existingNamesOnTarget, nameEdited, source.bot.name]);

  useEffect(() => {
    if (existingTargets.length === 0) {
      setMode('create');
      setTargetBotId('');
      setOverwriteConfirmed(false);
      return;
    }
    if (!existingTargets.some((entry) => entry.id === targetBotId)) {
      setTargetBotId(existingTargets[0]!.id);
      setOverwriteConfirmed(false);
    }
  }, [existingTargets, targetBotId]);

  const selectedTargetBot = existingTargets.find((entry) => entry.id === targetBotId) ?? null;
  const duplicateName = mode === 'create'
    && !!name.trim()
    && existingNamesOnTarget.some((existing) => normalizeBotName(existing) === normalizeBotName(name));

  const canSubmit = Boolean(
    selectedDevice
    && !busy
    && (mode === 'create'
      ? name.trim().length > 0 && !duplicateName
      : selectedTargetBot && overwriteConfirmed),
  );

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (!canSubmit || !selectedDevice || busyRef.current) return;
    const target: BotConfigSyncTarget = selectedDevice.deviceId
      ? mode === 'create'
        ? { kind: 'remote', deviceId: selectedDevice.deviceId, deviceName: selectedDevice.deviceName, mode: 'create', name: name.trim() }
        : { kind: 'remote', deviceId: selectedDevice.deviceId, deviceName: selectedDevice.deviceName, mode: 'update', botId: selectedTargetBot!.id, botName: selectedTargetBot!.name }
      : mode === 'create'
        ? { kind: 'local', mode: 'create', name: name.trim() }
        : { kind: 'local', mode: 'update', botId: selectedTargetBot!.id, botName: selectedTargetBot!.name };

    busyRef.current = true;
    setBusy(true);
    setError(null);
    const owner = getDataOwnerGeneration();
    try {
      const result = await syncBotConfigAcrossDevices({
        source,
        target,
        locale: i18n.language,
        localProfiles: effectiveLocalProfiles,
      });
      if (!alive.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (result.deviceId) retryRemoteBotRoster(result.deviceId);
      const route = result.deviceId
        ? `/bots/remote/${encodeURIComponent(result.deviceId)}/${encodeURIComponent(result.botId)}`
        : `/bots/${encodeURIComponent(result.botId)}`;
      const missingCount = result.missingSkills.length + result.missingMcpServers.length + result.missingToolsets.length;
      const missingItems = [
        ...result.missingSkills,
        ...result.missingMcpServers,
        ...result.missingToolsets,
      ].slice(0, 4).join('、');
      const targetDisplayName = mode === 'create' ? name.trim() : selectedTargetBot!.name;
      const summaryMessage = result.mode === 'create'
        ? t('bots.configSync.created', { name: targetDisplayName, device: selectedDevice.deviceName })
        : t('bots.configSync.updated', { name: targetDisplayName, device: selectedDevice.deviceName });
      const warningParts: string[] = [];
      if (missingCount > 0) {
        warningParts.push(t('bots.configSync.missingCapabilitiesNotice', { count: missingCount, items: missingItems }));
      }
      if (result.failedPersonalSkills.length > 0) {
        warningParts.push(t('bots.configSync.partialSkillsNotice', { count: result.failedPersonalSkills.length }));
      }
      const toastMessage = warningParts.length > 0 ? `${summaryMessage} ${warningParts.join(' ')}` : summaryMessage;
      toast.success(toastMessage, {
        duration: warningParts.length > 0 ? 8000 : 6000,
        action: {
          label: t('bots.configSync.openBuddy'),
          onClick: () => {
            if (isDataOwnerGenerationCurrent(owner)) navigate(route);
          },
        },
      });
      onOpenChange(false);
    } catch (cause) {
      if (!alive.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (cause instanceof BotConfigSyncError) {
        if (cause.code === 'OWNER_CHANGED') return;
        if (cause.createdTarget) {
          if (cause.createdTarget.deviceId) {
            retryRemoteBotRoster(cause.createdTarget.deviceId);
          }
          setResumableTarget({
            deviceId: cause.createdTarget.deviceId,
            id: cause.createdTarget.botId,
            name: cause.createdTarget.name,
            localProfile: cause.createdTarget.localProfile,
          });
          setMode('update');
          setTargetBotId(cause.createdTarget.botId);
          setOverwriteConfirmed(false);
          setError(t('bots.configSync.errors.partialRemoteCreate', {
            createdName: cause.createdTarget.name,
            device: selectedDevice.deviceName,
          }));
          return;
        }
        setError(t(errorKeyFor(cause.code), {
          name: source.bot.name,
          device: selectedDevice.deviceName,
          target: selectedTargetBot?.name,
        }));
      } else {
        setError(t('bots.configSync.errors.failed', { name: source.bot.name, device: selectedDevice.deviceName }));
      }
    } finally {
      busyRef.current = false;
      if (alive.current) setBusy(false);
    }
  };

  return (
    <Dialog.Root open onOpenChange={(nextOpen) => { if (!nextOpen && !busyRef.current) onOpenChange(false); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229 || busyRef.current) event.preventDefault();
          }}
          className="modal-panel fixed left-1/2 top-1/2 z-modal-raised flex max-h-[85vh] w-[min(480px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2 flex-col p-5 text-[var(--text-primary)] outline-none"
        >
          <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)} noValidate>
            <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">
              {t('bots.configSync.title', { name: source.bot.name })}
            </Dialog.Title>
            <Dialog.Description className="mt-1 text-13 leading-normal text-[var(--confirm-desc)]">
              {t('bots.configSync.description')}
            </Dialog.Description>

            <div className="mt-4 flex min-h-0 flex-col gap-4 overflow-y-auto px-0.5 pb-1">
              {deviceOptions.length === 0 ? (
                <p role="status" className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] px-3.5 py-3 text-13 text-[var(--text-secondary)]">
                  {t('bots.configSync.noTargetComputer')}
                </p>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-4 text-13">
                    <span className="font-medium text-[var(--text-primary)]">{t('bots.configSync.targetComputer')}</span>
                    <Select
                      label={t('bots.configSync.targetComputer')}
                      size="compact"
                      width="sm"
                      value={selectedDevice?.value ?? ''}
                      disabled={busy}
                      options={deviceOptions.map((option) => ({ value: option.value, label: option.label }))}
                      onValueChange={(value) => {
                        setSelectedDeviceValue(value);
                        setResumableTarget(null);
                        setOverwriteConfirmed(false);
                        setError(null);
                      }}
                    />
                  </div>

                  {existingTargets.length > 0 ? (
                    <div className="flex items-center justify-between gap-4 text-13">
                      <span className="font-medium text-[var(--text-primary)]">{t('bots.configSync.modeLabel')}</span>
                      <Select
                        label={t('bots.configSync.modeLabel')}
                        size="compact"
                        width="sm"
                        value={mode}
                        disabled={busy}
                        options={[
                          { value: 'create', label: t('bots.configSync.modeCreate') },
                          { value: 'update', label: t('bots.configSync.modeUpdate') },
                        ]}
                        onValueChange={(value) => {
                          setMode(value === 'update' ? 'update' : 'create');
                          setOverwriteConfirmed(false);
                          setError(null);
                        }}
                      />
                    </div>
                  ) : null}

                  {mode === 'create' ? (
                    <FormField
                      label={t('bots.configSync.newBuddyName')}
                      error={duplicateName ? t('bots.guided.duplicateName') : undefined}
                      required
                    >
                      {(control) => (
                        <Input
                          {...control}
                          size="md"
                          value={name}
                          maxLength={200}
                          disabled={busy}
                          onChange={(value) => {
                            setName(value);
                            setNameEdited(true);
                            setError(null);
                          }}
                        />
                      )}
                    </FormField>
                  ) : (
                    <div className="flex flex-col gap-3">
                      <div className="flex items-center justify-between gap-4 text-13">
                        <span className="font-medium text-[var(--text-primary)]">{t('bots.configSync.targetBuddy')}</span>
                        <Select
                          label={t('bots.configSync.targetBuddy')}
                          size="compact"
                          width="sm"
                          value={targetBotId}
                          disabled={busy}
                          options={existingTargets.map((entry) => ({ value: entry.id, label: entry.name }))}
                          onValueChange={(value) => {
                            setTargetBotId(value);
                            setOverwriteConfirmed(false);
                            setError(null);
                          }}
                        />
                      </div>
                      {selectedTargetBot ? (
                        <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[var(--border-default)] bg-[var(--surface)] px-3.5 py-2.5 text-12 leading-[1.667] text-[var(--text-secondary)]">
                          <Checkbox
                            checked={overwriteConfirmed}
                            disabled={busy}
                            onChange={(event) => setOverwriteConfirmed(event.target.checked)}
                            className="mt-0.5"
                          />
                          <span>{t('bots.configSync.confirmOverwrite', { name: selectedTargetBot.name })}</span>
                        </label>
                      ) : null}
                    </div>
                  )}

                  <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] px-3.5 py-2.5 text-12 leading-[1.667] text-[var(--text-secondary)]">
                    <p>{t('bots.configSync.scopeIncluded')}</p>
                    <p className="mt-1 text-[var(--text-tertiary)]">{t('bots.configSync.scopeExcluded')}</p>
                  </div>
                </>
              )}
            </div>

            {error ? (
              <p role="alert" className="mt-3 text-12 text-[var(--text-danger)]">
                {error}
              </p>
            ) : null}

            <div className="mt-5 flex shrink-0 flex-wrap justify-end gap-2.5">
              <Dialog.Close asChild>
                <Button type="button" variant="secondary" palette="confirmation" size="lg" disabled={busy}>
                  {t('bots.cancel')}
                </Button>
              </Dialog.Close>
              <Button
                type="submit"
                variant="cta"
                palette="confirmation"
                size="lg"
                loading={busy}
                disabled={!canSubmit}
              >
                {t(mode === 'create' ? 'bots.configSync.submitCreate' : 'bots.configSync.submitUpdate')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
