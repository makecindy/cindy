import { deviceDisplayName } from '@/lib/deviceName';
import { invokeModelCatalog } from '@/lib/invokeModelCatalog';
import { LIVE_SHARE_CATALOG_REQUEST, parseModelCatalogKey } from '../../shared/controlledModelCatalog';
import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare';

import { useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { isSharedTaskPeer, providerSharePickerState, readProviderMetadataContinuity } from '@cindy/device-link';
import { isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import {
  connectedProvidersForAgent,
  type AgentKind as ProviderAgentKind,
} from '@cindy/model-providers';

import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { useVendorReadiness, type Readiness } from '@/hooks/useVendorReadiness';
import {
  getCachedDeviceProviders,
  isDeviceProvidersUnsupportedError,
  parseDeviceProvidersPayload,
} from '@/hooks/useDeviceProviders';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { getCachedDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { getReceivedProviderShare } from '@/features/provider-share/providerShareStore';
import type { AgentKind } from '@/lib/ccAgent.types';
import { extractIpcError } from '@/utils/ipcError';
import { resolveVoiceInputReadinessRecovery } from '@/voice-input/readinessRecovery';

const DEFINITIVE_SHARE_ERROR_CODES = new Set([
  'REMOTE_AGENT_SHARE_PAUSED',
  'REMOTE_AGENT_SHARE_REMOVED',
  'REMOTE_AGENT_SHARE_LEGACY_DISABLED',
]);

const SHARE_UNAVAILABLE_ERROR_CODES = new Set([
  'REMOTE_AGENT_SHARE_UNAVAILABLE',
  'REMOTE_AGENT_DEVICE_UNREACHABLE',
  'REMOTE_AGENT_OFFLINE',
  'REMOTE_AGENT_UNAVAILABLE',
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_LINK_TIMEOUT',
  'DEVICE_LINK_NOT_CONNECTED',
  'DEVICE_LINK_DEVICE_UNRESPONSIVE',
]);

const REMOTE_NOT_REACHED_ERROR_CODES = new Set<string | undefined>([
  'DEVICE_LINK_DEVICE_OFFLINE',
  'DEVICE_LINK_NOT_CONNECTED',
]);

const LOCAL_SHARE_DIRECTORY_FAILURES = new Set([
  'provider sharing is not ready',
  'shared provider service is unavailable',
  'shared providers are not loaded yet',
]);

function isLocalShareDirectoryFailure(err: unknown): boolean {
  const error = extractIpcError(err);
  return error?.code === 'DEVICE_LINK_NOT_CONNECTED' && LOCAL_SHARE_DIRECTORY_FAILURES.has(error.message);
}

function definitiveShareErrorKey(err: unknown): string | null {
  const code = extractIpcError(err)?.code;
  return code && DEFINITIVE_SHARE_ERROR_CODES.has(code) ? `chat.remoteError.${code}` : null;
}

function shareUnavailableErrorKey(err: unknown): string | null {
  const code = extractIpcError(err)?.code;
  return code && SHARE_UNAVAILABLE_ERROR_CODES.has(code)
    ? 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE'
    : null;
}

function firstRejectedErrorKey(
  results: readonly PromiseSettledResult<unknown>[],
  classify: (err: unknown) => string | null,
): string | null {
  for (const result of results) {
    if (result.status !== 'rejected') continue;
    const key = classify(result.reason);
    if (key) return key;
  }
  return null;
}

function isTemporaryShareProbeFailure(result: PromiseSettledResult<unknown>): boolean {
  if (result.status !== 'rejected') return false;
  const code = extractIpcError(result.reason)?.code;
  return code !== 'DEVICE_LINK_BUSY' && isTransientRemoteError(code ?? result.reason);
}

interface DialogCopy {
  title: string;
  description: string;
  confirmText: string;
  cancelText: string;
  settingsTab: SettingsTab;
}

type GatePurpose = 'send' | 'voice-input';
type SettingsTab = 'api-keys' | 'connections' | 'providers' | 'about';

type CopyKey =
  | 'no-source'
  | 'engine-directory-unavailable'
  | 'cc-binary-missing'
  | 'codex-binary-missing'
  | 'pi-binary-missing';

function buildCopy(t: (key: string) => string): Record<CopyKey, DialogCopy> {
  return {
    'engine-directory-unavailable': {
      title: t('logic.confirm.ccBinaryMissingTitle'),
      description: t('settings.about.storage.engineRootUnavailable'),
      confirmText: t('logic.confirm.goToSettings'),
      cancelText: t('logic.confirm.cancel'),
      settingsTab: 'about',
    },
    'no-source': {
      title: t('newChat.noProvider.title'),
      description: t('newChat.noProvider.description'),
      confirmText: t('newChat.noProvider.connect'),
      cancelText: t('logic.confirm.cancel'),
      settingsTab: 'providers',
    },
    'cc-binary-missing': {
      title: t('logic.confirm.ccBinaryMissingTitle'),
      description: t('logic.confirm.ccBinaryMissingDescription'),
      confirmText: t('logic.confirm.goToSettings'),
      cancelText: t('logic.confirm.cancel'),
      settingsTab: 'about',
    },
    'codex-binary-missing': {
      title: t('logic.confirm.codexBinaryMissingTitle'),
      description: t('logic.confirm.codexBinaryMissingDescription'),
      confirmText: t('logic.confirm.goToSettings'),
      cancelText: t('logic.confirm.cancel'),
      settingsTab: 'about',
    },
    'pi-binary-missing': {
      title: t('logic.confirm.piBinaryMissingTitle'),
      description: t('logic.confirm.piBinaryMissingDescription'),
      confirmText: t('logic.confirm.goToSettings'),
      cancelText: t('logic.confirm.cancel'),
      settingsTab: 'about',
    },
  };
}

function pickCopy(
  copy: Record<CopyKey, DialogCopy>,
  vendor: AgentKind,
  readiness: Readiness,
): DialogCopy | null {
  if (readiness === 'engine-directory-unavailable') return {
    ...copy['engine-directory-unavailable'],
    title: vendor === 'codex' ? copy['codex-binary-missing'].title : copy['cc-binary-missing'].title,
  };
  if (readiness === 'binary-missing' && vendor === 'cc') return copy['cc-binary-missing'];
  if (readiness === 'binary-missing' && vendor === 'codex') return copy['codex-binary-missing'];
  if (readiness === 'binary-missing' && vendor === 'pi') return copy['pi-binary-missing'];
  if (readiness !== 'unauthenticated') return null;
  return copy['no-source'];
}

export function deriveRemoteReadiness(
  vendor: AgentKind,
  input: {
    binaryReady: boolean | null;
    sourceReady: boolean | null;
    authReady: boolean | null;
  },
): Readiness {
  if (input.binaryReady === false) return 'binary-missing';
  if (input.sourceReady !== null) return input.sourceReady ? 'ready' : 'unauthenticated';
  if (input.authReady !== null) return input.authReady ? 'ready' : 'unauthenticated';
  return 'ready';
}

export function sourceReadyFromProviderList(
  value: unknown,
  agent: ProviderAgentKind,
  opts?: { includeSuspended?: boolean },
): boolean | null {
  try {
    const { providers } = parseDeviceProvidersPayload(value);
    return connectedProvidersForAgent(providers, agent, {
      includeSuspended: opts?.includeSuspended === true,
    }).length > 0;
  } catch {
    return null;
  }
}

export type RemoteProviderProbe =
  | { status: 'ready'; sourceReady: boolean }
  | { status: 'unsupported'; sourceReady: null }
  | { status: 'error'; sourceReady: null };

export function resolveRemoteProviderProbe(
  result: PromiseSettledResult<unknown>,
  agent: ProviderAgentKind,
  opts?: { includeSuspended?: boolean },
): RemoteProviderProbe {
  if (result.status === 'rejected') {
    return isDeviceProvidersUnsupportedError(result.reason)
      ? { status: 'unsupported', sourceReady: null }
      : { status: 'error', sourceReady: null };
  }
  const sourceReady = sourceReadyFromProviderList(result.value, agent, opts);
  return sourceReady === null
    ? { status: 'error', sourceReady: null }
    : { status: 'ready', sourceReady };
}

interface GateResult {
  proceed: boolean;
}

interface VendorAuthGateOptions {
  purpose?: GatePurpose;
  deviceId?: string;
  existingSessionRoute?: boolean;
  checkRestoredModel?: boolean;
  remoteHostId?: string | null;
  allowRemoteRestartWait?: boolean;
}

interface UseVendorAuthGateReturn {
  checkAndConfirm: (
    vendor: AgentKind,
    options?: VendorAuthGateOptions,
  ) => Promise<GateResult>;
}

function canCheckRestoredModel(id: string) {
  if (id === 'local' || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || revokedDevicesStore.has(id)) return false;
  const directory = getCachedDeviceLinkDeviceList();
  if (!directory?.authoritative) return false;
  const old = directory.devices.find(device => device.deviceId === id);
  return !old || (!old.isSelf && !old.online && old.controlEnabled && old.remoteControlEnabled);
}

export function useVendorAuthGate(): UseVendorAuthGateReturn {
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();
  const copy = useMemo(() => buildCopy(t), [t]);
  const cc = useVendorReadiness('cc', { eager: false, trackState: false });
  const codex = useVendorReadiness('codex', { eager: false, trackState: false });
  const pi = useVendorReadiness('pi', { eager: false, trackState: false });

  const checkAndConfirm = useCallback(
    async (
      vendor: AgentKind,
      options?: VendorAuthGateOptions,
    ): Promise<GateResult> => {
      if (options?.purpose === 'voice-input') {
        const cached = window.electronAPI.voiceInput.getReadinessCached();
        const readiness = cached?.ok ? cached : await window.electronAPI.voiceInput.getReadiness();
        if (readiness.ok) return { proceed: true };

        const recovery = resolveVoiceInputReadinessRecovery(readiness, readiness.serviceMode);
        const ok = await confirm({
          title: t('settings.voiceInput.title'),
          description: t(recovery.messageKey),
          confirmText: t('logic.confirm.goToSettings'),
          cancelText: t('logic.confirm.cancel'),
          autoFocusConfirm: true,
        });
        if (ok) {
          navigate(`/settings?tab=${recovery.settingsTab}`);
        }
        return { proceed: false };
      }

      let deviceId = options?.deviceId;
      if (deviceId && options?.checkRestoredModel && options.existingSessionRoute && !options.remoteHostId &&
          window.electronAPI?.deviceLink?.cloudComputerRestoredModel && canCheckRestoredModel(deviceId)) {
        const owner = getDataOwnerGeneration();
        const receipt = await window.electronAPI.deviceLink.cloudComputerRestoredModel(deviceId).catch(() => null);
        if (!isDataOwnerGenerationCurrent(owner)) return { proceed: false };
        const target = receipt?.deviceId;
        const peer = target && getCachedDeviceLinkDeviceList()?.devices.find(d => d.deviceId === target);
        if (peer && peer.online && !peer.isSelf && peer.controlEnabled && peer.remoteControlEnabled &&
            !revokedDevicesStore.has(peer.deviceId) && canCheckRestoredModel(deviceId)) {
          deviceId = peer.deviceId;
        }
      }
      if (deviceId) {
        const catalogRoute = parseModelCatalogKey(deviceId);
        const sourceDeviceId = catalogRoute?.agentDeviceId ?? deviceId;
        const selectedShareId = providerShareIdOfAgentDeviceId(sourceDeviceId);
        const selectedShare = selectedShareId !== null;
        const directShare = selectedShare && !catalogRoute
          ? getReceivedProviderShare(selectedShareId)
          : null;
        const localShareState = directShare === null ? null : providerSharePickerState(directShare);
        const shareLocallyOffline = localShareState === 'offline';
        const providerAgent: ProviderAgentKind =
          vendor === 'codex' ? 'codex' : vendor === 'pi' ? 'pi' : 'claude-code';
        const includeSuspended = options?.existingSessionRoute === true;
        const cachedProviders = getCachedDeviceProviders(deviceId);
        const cachedSourceReady =
          cachedProviders !== null &&
          (!selectedShare || readProviderMetadataContinuity(cachedProviders)?.stale !== true) &&
          sourceReadyFromProviderList(cachedProviders, providerAgent, { includeSuspended }) ===
            true;
        const [statusRes, initialProvidersRes] = await Promise.allSettled([
          cachedSourceReady && vendor === 'cc' && !selectedShare
            ? Promise.resolve(null)
            : invokeModelCatalog(window.electronAPI.deviceLink, deviceId, 'maker:agent:status', [providerAgent]),
          cachedSourceReady
            ? Promise.resolve(cachedProviders)
            : invokeModelCatalog(window.electronAPI.deviceLink, deviceId, 'maker:provider:list', []),
        ]);
        const status =
          statusRes.status === 'fulfilled'
            ? (statusRes.value as { binaryReady: boolean; authReady: boolean } | null)
            : null;
        const statusUnsupported =
          statusRes.status === 'rejected' &&
          isDeviceProvidersUnsupportedError(statusRes.reason);
        const statusStale =
          statusRes.status === 'fulfilled' &&
          readProviderMetadataContinuity(statusRes.value)?.stale === true;
        const statusErrorCode = statusRes.status === 'rejected' ? extractIpcError(statusRes.reason)?.code : undefined;
        const statusAllowsStandby =
          selectedShare &&
          (statusStale ||
            (!statusUnsupported && statusErrorCode !== undefined &&
              statusErrorCode !== 'REMOTE_AGENT_SHARE_UNAVAILABLE' &&
              (statusErrorCode === 'DEVICE_LINK_BUSY' || SHARE_UNAVAILABLE_ERROR_CODES.has(statusErrorCode))));
        const statusFailedOrStale =
          selectedShare &&
          ((statusRes.status === 'rejected' && !statusUnsupported) || statusStale);

        let providersRes = initialProvidersRes;
        let providersFromCache = cachedSourceReady;
        const earlyDefinitiveKey = selectedShare
          ? firstRejectedErrorKey([providersRes, statusRes], definitiveShareErrorKey)
          : null;
        const mayBeContinuitySnapshot = providersRes.status === 'fulfilled'
          && readProviderMetadataContinuity(providersRes.value) !== undefined;
        if (!earlyDefinitiveKey && statusAllowsStandby && (cachedSourceReady || mayBeContinuitySnapshot)) {
          const [liveProvidersRes] = await Promise.allSettled([
            invokeModelCatalog(window.electronAPI.deviceLink, deviceId, 'maker:provider:list', [LIVE_SHARE_CATALOG_REQUEST])
              .catch((error: unknown) => {
                const rejection = extractIpcError(error);
                if (!catalogRoute || rejection?.code !== 'INVALID_PARAMS'
                  || rejection.message !== 'Invalid model catalog arguments') throw error;
                return invokeModelCatalog(window.electronAPI.deviceLink, deviceId, 'maker:provider:list', []);
              }),
          ]);
          providersRes = liveProvidersRes;
          providersFromCache = false;
        }

        const providerProbe = resolveRemoteProviderProbe(providersRes, providerAgent, {
          includeSuspended,
        });
        const providersStale =
          providersRes.status === 'fulfilled' &&
          readProviderMetadataContinuity(providersRes.value)?.stale === true;
        const providersFreshStandbyReady =
          statusAllowsStandby &&
          !providersFromCache &&
          providerProbe.status === 'ready' &&
          providerProbe.sourceReady &&
          providersRes.status === 'fulfilled' &&
          readProviderMetadataContinuity(providersRes.value) === undefined;

        const hostProvenOnline = statusRes.status === 'fulfilled' && status !== null && !statusStale;
        const shareDefinitiveKey = selectedShare
          ? firstRejectedErrorKey([providersRes, statusRes], definitiveShareErrorKey)
          : null;
        const shareUnavailableKey = selectedShare
          ? firstRejectedErrorKey([providersRes, statusRes], error =>
              !catalogRoute && localShareState !== 'paused' && isLocalShareDirectoryFailure(error)
                ? null
                : shareUnavailableErrorKey(error)) ??
            (statusStale || providersStale || (shareLocallyOffline && !hostProvenOnline)
              ? 'chat.remoteError.REMOTE_AGENT_SHARE_UNAVAILABLE'
              : null)
          : null;

        const temporaryStatusFailure = isTemporaryShareProbeFailure(statusRes);
        const temporaryProviderFailure = isTemporaryShareProbeFailure(providersRes);
        if (
          selectedShare &&
          localShareState !== 'paused' &&
          !shareDefinitiveKey &&
          (statusStale || providersStale || temporaryStatusFailure || temporaryProviderFailure) &&
          (statusRes.status === 'fulfilled' || statusUnsupported || temporaryStatusFailure) &&
          (statusStale || status?.binaryReady !== false) &&
          (providerProbe.sourceReady === true ||
            ((temporaryProviderFailure || providersStale) &&
              initialProvidersRes.status === 'fulfilled' &&
              sourceReadyFromProviderList(initialProvidersRes.value, providerAgent, { includeSuspended }) === true))
        ) {
          return { proceed: true };
        }

        if (options?.allowRemoteRestartWait && vendor === 'codex' && !catalogRoute &&
          !selectedShare && !isSharedTaskPeer(deviceId) &&
          providersRes.status === 'rejected' &&
          REMOTE_NOT_REACHED_ERROR_CODES.has(extractIpcError(providersRes.reason)?.code) &&
          (REMOTE_NOT_REACHED_ERROR_CODES.has(statusErrorCode) ||
            (status?.binaryReady === true && status.authReady === true && !statusStale))) {
          return { proceed: true };
        }

        if (
          shareDefinitiveKey ||
          (statusFailedOrStale && !providersFreshStandbyReady) ||
          (shareLocallyOffline && !hostProvenOnline && !providersFreshStandbyReady) ||
          (selectedShare && providersStale) ||
          providerProbe.status === 'error' ||
          (providerProbe.status === 'unsupported' &&
            statusRes.status === 'rejected' &&
            !statusUnsupported)
        ) {
          await confirm({
            title: t(selectedShare
              ? 'logic.confirm.remoteModelUnavailableTitle'
              : 'newChat.modelSelector.remoteLoadFailedShort'),
            description: t(selectedShare
              ? (shareDefinitiveKey ?? shareUnavailableKey ?? 'logic.confirm.remoteModelUnavailableDescription')
              : 'newChat.modelSelector.remoteLoadFailed'),
            confirmText: t('logic.confirm.gotIt'),
            showCancel: false,
            autoFocusConfirm: true,
          });
          return { proceed: false };
        }
        const sourceReady =
          providerProbe.status === 'ready' ? providerProbe.sourceReady : null;
        const remoteReadiness = deriveRemoteReadiness(vendor, {
          binaryReady: providersFreshStandbyReady ? null : (status?.binaryReady ?? null),
          sourceReady,
          authReady: status?.authReady ?? null,
        });
        if (remoteReadiness === 'ready') return { proceed: true };
        const device = deviceDisplayName(sourceDeviceId, remoteProjectsStore.getDeviceName(sourceDeviceId));
        let title: string;
        let description: string;
        if (selectedShare && remoteReadiness === 'unauthenticated') {
          title = t('logic.confirm.remoteModelUnavailableTitle');
          description = t(shareUnavailableKey ?? 'logic.confirm.remoteModelUnavailableDescription');
        } else if (remoteReadiness === 'binary-missing') {
          title = t(vendor === 'pi'
            ? 'logic.confirm.remotePiBinaryMissingTitle'
            : vendor === 'cc'
              ? 'logic.confirm.remoteCcBinaryMissingTitle'
              : 'logic.confirm.remoteCodexBinaryMissingTitle');
          description = t('logic.confirm.remoteAuthDescription', { device });
        } else if (vendor === 'codex') {
          title = t('logic.confirm.remoteCodexNoSourceTitle');
          description = t('logic.confirm.remoteCodexNoSourceDescription', { device });
        } else if (vendor === 'pi') {
          title = t('logic.confirm.remotePiNoSourceTitle');
          description = t('logic.confirm.remotePiNoSourceDescription', { device });
        } else {
          title = t('logic.confirm.remoteCcNoSourceTitle');
          description = t('logic.confirm.remoteCcNoSourceDescription', { device });
        }
        await confirm({
          title,
          description,
          confirmText: t('logic.confirm.gotIt'),
          showCancel: false,
          autoFocusConfirm: true,
        });
        return { proceed: false };
      }

      const target = vendor === 'codex' ? codex : vendor === 'pi' ? pi : cc;
      const readiness = await target.revalidate({
        includeSuspended: options?.existingSessionRoute === true,
        skipBinary: Boolean(options?.remoteHostId),
      });
      const dialogCopy = pickCopy(copy, vendor, readiness);
      if (!dialogCopy) return { proceed: true };

      let description = dialogCopy.description;
      let infoOnly = false;
      if (readiness === 'binary-missing' && (vendor === 'cc' || vendor === 'codex')) {
        const managedKind = vendor === 'cc' ? 'claude-code' : 'codex';
        const name = vendor === 'cc' ? 'Claude Code' : 'Codex';
        if (window.electronAPI?.hostClientMode) {
          description = t('splash.tips.hostManagedEngines');
          infoOnly = true;
        } else {
          const cliState = window.electronAPI?.engineRoot?.managedCli
            ? await window.electronAPI.engineRoot.managedCli(managedKind, 'get').catch(() => null)
            : null;
          if (cliState?.lockedByEnv) {
            description = `${name} — ${t('settings.about.harnessEnvDisabledFootnote')}`;
            infoOnly = true;
          } else if (cliState?.disabled) {
            description = `${name} — ${t('settings.about.harnessUninstalledError')}`;
          } else if (
            window.electronAPI?.platform === 'win32' &&
            window.electronAPI?.engineRoot?.source
          ) {
            const localSource = await window.electronAPI.engineRoot
              .source(managedKind, 'get')
              .catch(() => null);
            if (localSource?.invalid) {
              description = t('settings.about.storage.localEngineError');
            }
          }
        }
      }

      if (infoOnly) {
        await confirm({
          title: dialogCopy.title,
          description,
          confirmText: t('logic.confirm.gotIt'),
          showCancel: false,
          autoFocusConfirm: true,
        });
        return { proceed: false };
      }

      const ok = await confirm({
        title: dialogCopy.title,
        description,
        confirmText: dialogCopy.confirmText,
        cancelText: dialogCopy.cancelText,
        autoFocusConfirm: true,
      });
      if (ok) {
        navigate(`/settings?tab=${dialogCopy.settingsTab}`);
      }
      return { proceed: false };
    },
    [cc, codex, pi, confirm, copy, navigate, t],
  );

  return { checkAndConfirm };
}
