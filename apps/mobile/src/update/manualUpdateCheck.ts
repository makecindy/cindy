import type { TFunction } from 'i18next';

export type BundleUpdateCheckOutcome =
  | 'skipped'
  | 'busy'
  | 'up-to-date'
  | 'update-available'
  | 'error';

export type ManualUpdateCheckPhase = 'checking' | 'downloading';

export type ManualUpdateCheckOutcome =
  | { kind: 'bundle-update-available' }
  | { kind: 'up-to-date' }
  | { kind: 'ota-unavailable' }
  | { kind: 'reloading' }
  | { kind: 'restart-required' }
  | { kind: 'busy' }
  | { kind: 'error'; reason: 'bundle-check' | 'ota-check' | 'testflight-check'; detail?: string };

export interface ManualOtaClient {
  checkForUpdateAsync: () => Promise<{ isAvailable: boolean }>;
  fetchUpdateAsync: () => Promise<{ isNew: boolean }>;
  reloadAsync: () => Promise<void>;
}

export interface ManualUpdateCheckDeps {
  checkBundleUpdate?: () => Promise<BundleUpdateCheckOutcome>;
  otaEnabled: boolean;
  isConsented?: () => boolean;
  withOtaClient?: <T>(operation: (client: ManualOtaClient) => Promise<T>) => Promise<T>;
  checkOtaUpdate: () => Promise<{ isAvailable: boolean }>;
  fetchOtaUpdate: () => Promise<{ isNew: boolean }>;
  reload: () => Promise<void>;
  isEmergencyLaunch: () => boolean;
  onPhase: (phase: ManualUpdateCheckPhase) => void;
}

export async function runManualUpdateCheck({
  checkBundleUpdate,
  otaEnabled,
  isConsented,
  withOtaClient,
  checkOtaUpdate,
  fetchOtaUpdate,
  reload,
  isEmergencyLaunch,
  onPhase,
}: ManualUpdateCheckDeps): Promise<ManualUpdateCheckOutcome> {
  onPhase('checking');

  if (checkBundleUpdate) {
    let bundleOutcome: BundleUpdateCheckOutcome;
    try {
      bundleOutcome = await checkBundleUpdate();
    } catch {
      return { kind: 'error', reason: 'bundle-check' };
    }
    if (bundleOutcome === 'update-available') return { kind: 'bundle-update-available' };
    if (bundleOutcome === 'error') return { kind: 'error', reason: 'bundle-check' };
    if (bundleOutcome === 'busy') return { kind: 'busy' };
  }

  if (!otaEnabled) return { kind: 'ota-unavailable' };
  if (isConsented && !isConsented()) return { kind: 'ota-unavailable' };

  let fetchedNewBundle = false;
  try {
    const operation = async (client: ManualOtaClient): Promise<ManualUpdateCheckOutcome> => {
      const ota = await client.checkForUpdateAsync();
      if (!ota.isAvailable) return { kind: 'up-to-date' };
      if (isConsented && !isConsented()) return { kind: 'ota-unavailable' };
      onPhase('downloading');
      const fetched = await client.fetchUpdateAsync();
      fetchedNewBundle = fetched.isNew;
      if (!fetched.isNew) return { kind: 'up-to-date' };
      await client.reloadAsync();
      return { kind: 'reloading' };
    };
    const client: ManualOtaClient = {
      checkForUpdateAsync: checkOtaUpdate,
      fetchUpdateAsync: fetchOtaUpdate,
      reloadAsync: reload,
    };
    return withOtaClient
      ? await withOtaClient(operation)
      : await operation(client);
  } catch (error) {
    if (fetchedNewBundle && isEmergencyLaunch()) return { kind: 'restart-required' };
    const detail = error instanceof Error ? error.message.trim() : String(error).trim();
    return {
      kind: 'error',
      reason: 'ota-check',
      ...(detail ? { detail } : {}),
    };
  }
}

export function manualUpdateCheckMessage(
  outcome: ManualUpdateCheckOutcome,
  options: { isTestFlightBuild: boolean; isGooglePlayInstallation?: boolean; t: TFunction },
): string | null {
  const { isTestFlightBuild, isGooglePlayInstallation, t } = options;
  switch (outcome.kind) {
    case 'bundle-update-available':
      return t('settings.version.bundleUpdateFound');
    case 'up-to-date':
      return t(isTestFlightBuild
        ? 'settings.version.testFlightNoContentUpdate'
        : isGooglePlayInstallation
          ? 'settings.version.googlePlayNoContentUpdate'
          : 'settings.version.upToDate');
    case 'ota-unavailable':
      return t(isTestFlightBuild
        ? 'settings.version.testFlightContentUpdateUnavailable'
        : isGooglePlayInstallation
          ? 'settings.version.googlePlayContentUpdateUnavailable'
          : 'settings.version.bundleUpToDateNoOta');
    case 'reloading':
      return t('settings.version.downloadedRestarting');
    case 'restart-required':
      return t('settings.version.downloadedRestartRequired');
    case 'error':
      if (outcome.reason === 'bundle-check') return t('settings.version.bundleCheckFailed');
      return outcome.detail
        ? t('settings.version.checkFailedDetail', { detail: outcome.detail })
        : t('settings.version.checkFailed');
    case 'busy':
      return null;
  }
}
