import { deviceDisplayName } from '@/lib/deviceName';
import { invokeModelCatalog } from '@/lib/invokeModelCatalog';
import { parseModelCatalogKey } from '../../shared/controlledModelCatalog';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare';

import { useCallback, useMemo } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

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
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { workerAgentDeviceErrorMessage } from '@/features/cc-agent/collaborationErrors';
import type { AgentKind } from '@/lib/ccAgent.types';
import { resolveVoiceInputReadinessRecovery } from '@/voice-input/readinessRecovery';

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
  | 'cc-binary-missing'
  | 'codex-binary-missing'
  | 'pi-binary-missing';

function buildCopy(t: (key: string) => string): Record<CopyKey, DialogCopy> {
  return {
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
      settingsTab: 'providers',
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

interface UseVendorAuthGateReturn {
  checkAndConfirm: (
    vendor: AgentKind,
    options?: { purpose?: GatePurpose; deviceId?: string; existingSessionRoute?: boolean; remoteHostId?: string | null },
  ) => Promise<GateResult>;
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
      options?: { purpose?: GatePurpose; deviceId?: string; existingSessionRoute?: boolean; remoteHostId?: string | null },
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

      const deviceId = options?.deviceId;
      if (deviceId) {
        const sourceDeviceId = parseModelCatalogKey(deviceId)?.agentDeviceId ?? deviceId;
        const selectedShare = isProviderShareAgentDeviceId(sourceDeviceId);
        const providerAgent: ProviderAgentKind =
          vendor === 'codex' ? 'codex' : vendor === 'pi' ? 'pi' : 'claude-code';
        const includeSuspended = options?.existingSessionRoute === true;
        const cachedProviders = getCachedDeviceProviders(deviceId);
        const cachedSourceReady =
          cachedProviders !== null &&
          sourceReadyFromProviderList(cachedProviders, providerAgent, { includeSuspended }) ===
            true;
        const [statusRes, providersRes] = await Promise.allSettled([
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
        const providerProbe = resolveRemoteProviderProbe(providersRes, providerAgent, {
          includeSuspended,
        });
        const statusUnsupported =
          statusRes.status === 'rejected' &&
          isDeviceProvidersUnsupportedError(statusRes.reason);
        const shareError = selectedShare
          ? [providersRes, statusRes].reduce<string | null>((message, result) => message ?? (
              result.status === 'rejected'
                ? workerAgentDeviceErrorMessage(result.reason, t, { sharedProvider: true }) : null
            ), null)
          : null;
        if (
          shareError ||
          (selectedShare && statusRes.status === 'rejected' && !statusUnsupported) ||
          providerProbe.status === 'error' ||
          (providerProbe.status === 'unsupported' &&
            statusRes.status === 'rejected' &&
            !statusUnsupported)
        ) {
          await confirm({
            title: t(selectedShare ? 'logic.confirm.remoteModelUnavailableTitle' : 'newChat.modelSelector.remoteLoadFailedShort'),
            description: shareError ?? t(selectedShare
              ? 'logic.confirm.remoteModelUnavailableDescription'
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
          binaryReady: status?.binaryReady ?? null,
          sourceReady,
          authReady: status?.authReady ?? null,
        });
        if (remoteReadiness === 'ready') return { proceed: true };
        const device = deviceDisplayName(sourceDeviceId, remoteProjectsStore.getDeviceName(sourceDeviceId));
        let title: string;
        let description: string;
        if (selectedShare && remoteReadiness === 'unauthenticated') {
          title = t('logic.confirm.remoteModelUnavailableTitle');
          description = t('logic.confirm.remoteModelUnavailableDescription');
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

      const ok = await confirm({
        title: dialogCopy.title,
        description: dialogCopy.description,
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
