import { useTranslation } from 'react-i18next';
import { useLocalNetworkAccess } from '@/hooks/useLocalNetworkAccess';

export interface LocalNetworkPermissionController {
  granted: boolean;
  pending: boolean;
  actionLabel: string;
  hint: string;
  failed: boolean;
  act(): void;
  app: { name: string; path: string; reveal(): void } | null;
}

export function useLocalNetworkPermission(): LocalNetworkPermissionController | null {
  const { t } = useTranslation();
  const {
    state,
    requesting,
    prompted,
    openedSettings,
    separateWindowRetry,
    appBundlePath,
    failed,
    request,
    openSettings,
    revealApp,
  } = useLocalNetworkAccess({ poll: true });
  if (!state || (state.access !== 'granted' && state.access !== 'denied')) return null;
  const granted = state.access === 'granted';
  const appName = appBundlePath?.split('/').pop();
  return {
    granted,
    pending: requesting,
    actionLabel: requesting
      ? t('remoteDesktop.permissionChecking')
      : granted
        ? t('remoteDesktop.permissionGranted')
        : separateWindowRetry
          ? t('remoteDesktop.openPermissionInNewWindow')
          : openedSettings || prompted
            ? t('remoteDesktop.openPermissionSettings')
            : t('sidebar.localNetwork.allow'),
    hint: openedSettings
      ? t('settings.devices.localNetwork.settingsHint')
      : prompted
        ? t('settings.devices.localNetwork.promptedHint')
        : t('settings.devices.localNetwork.deniedHint'),
    failed: Boolean(failed),
    act: () => {
      if (granted) return;
      void (openedSettings || prompted ? openSettings() : request());
    },
    app: !granted && openedSettings && appBundlePath && appName
      ? { name: appName, path: appBundlePath, reveal: () => void revealApp() }
      : null,
  };
}
