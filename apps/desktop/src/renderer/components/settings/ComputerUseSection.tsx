import { usesMacProtectionOverride } from '../../../shared/macControlPermission';
import { usePluginInPlace } from '@/features/plugin/lib/pluginInPlace';
import { computerUseSettings } from './ComputerUseSection.settings-search';

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { useInstalledGhosts } from '@/cindy-brain/useInstalledGhosts';
import {
  Check,
  ChevronDown,
  Globe,
  MonitorCog,
  Download,
  LogIn,
  ExternalLink,
  RefreshCw,
  Smartphone,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import accessibilityPermissionIcon from '@/assets/system-settings/accessibility-icon.webp';
import screenRecordingPermissionIcon from '@/assets/system-settings/screen-recording-icon.png';
import { toast } from '@/lib/toast';
import { Switch } from '@/components/ui/switch';
import { Spinner } from '@/components/ui/spinner';
import { DownloadMeter } from '@/components/ui/download-meter';
import { SETTINGS_HINT, SettingsBlock, SettingsCard, SettingsField, SettingsPageHeader, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { DefaultOverrideControls, withDefaultOverride, type DefaultOverrideReset } from './DefaultOverrideControls';
import { useOptionalConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { createLogger } from '@/lib/logger';
import { BrowserBackendSubsection } from './BrowserBackendSubsection';
import { useAutomationSettingsRead } from './useAutomationSettingsRead';
import { ComputerPermissionRow } from './ComputerPermissionRow';
import { BrowserRealProfileSubsection } from './BrowserRealProfileSubsection';
import {
  RECOMMENDED_PAGE_CONTROL_PLUGIN_ID,
  REAL_PROFILE_READ_DENIED,
  type BrowserBackendHealth,
  type BrowserBackendSettingsState,
} from '../../../shared/browserBackend';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';
import {
  browserOpenForLoginErrorCode,
  browserOpenForLoginToastKey,
} from './browserOpenForLoginError';
import {
  androidDeviceLabel,
  androidStatusFallback,
  describeAndroidDeviceStatus,
  getAndroidConnectionGuideKind,
} from './androidStatusPresentation';
import {
  getComputerPermissionSwitchChecked,
  isComputerPermissionPreflightInconclusive,
  isComputerPermissionReady,
  shouldStartComputerPermissionGuide,
} from './computerPermissionFlow';
import {
  confirmEnableRealProfile,
  guideFullDiskAccessAfterReadDenied,
} from './realProfilePermissionGuide';
import { ResetGroupButton } from '@/components/ui/reset-buttons';

const log = createLogger('ComputerUseSection');

const CHROME_DOWNLOAD_URL = 'https://www.google.com/chrome/';
const CUA_GITHUB_URL = 'https://github.com/trycua/cua';
const ANDROID_PLUGIN_ID = 'android';
const BROWSER_PLUGIN_ID = 'browser';
const COMPUTER_PLUGIN_ID = 'computer';
const COMPUTER_PERMISSION_POLL_INTERVAL_MS = 1_500;
const COMPUTER_PERMISSION_POLL_TIMEOUT_MS = 300_000;
const MAC_ACCESSIBILITY_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';
const MAC_SCREEN_RECORDING_SETTINGS_URL =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
const ACTION_BUTTON_CLASS = cn(
  'flex items-center gap-1.5 shrink-0 h-7 px-3 rounded-full',
  'bg-[var(--settings-input-bg)] text-[var(--settings-section-title)]',
  'text-12 font-medium hover:bg-[var(--surface-chip)] transition-colors',
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
  'disabled:opacity-50 disabled:pointer-events-none',
);
const ANDROID_AUTO_DEVICE_VALUE = '__auto__';

function browserBackendHealthFallback(
  active: 'external' | 'rsb-webview' | 'user-browser',
): BrowserBackendHealth {
  return {
    active,
    status: 'error',
    canRecover: active === 'rsb-webview',
    reason: 'status-failed',
  };
}

function androidSourceLabelKey(source: AndroidAdbPathSource | null | undefined): string {
  switch (source) {
    case 'custom':
      return 'settings.computerUse.android.adb.source.custom';
    case 'env':
      return 'settings.computerUse.android.adb.source.env';
    case 'prepared':
      return 'settings.computerUse.android.adb.source.prepared';
    case 'bundled':
      return 'settings.computerUse.android.adb.source.bundled';
    case 'sdk':
      return 'settings.computerUse.android.adb.source.sdk';
    case 'path':
      return 'settings.computerUse.android.adb.source.path';
    default:
      return 'settings.computerUse.android.adb.source.auto';
  }
}

function isComputerAccessibilityPermissionReady(status: ComputerDriverStatus | null): boolean {
  return status?.permissionState?.accessibility === 'granted';
}

function isComputerScreenRecordingPermissionReady(status: ComputerDriverStatus | null): boolean {
  const permissionState = status?.permissionState;
  if (permissionState?.screenRecordingCapturable === 'granted') return true;
  if (permissionState?.screenRecordingCapturable === 'missing') return false;
  return permissionState?.screenRecording === 'granted';
}

function getComputerPermissionLogSummary(status: ComputerDriverStatus | null) {
  const permissionState = status?.permissionState;
  return {
    installed: status?.installed,
    daemonRunning: status?.daemonRunning,
    permissionStatus: permissionState?.status,
    accessibility: permissionState?.accessibility,
    screenRecording: permissionState?.screenRecording,
    screenRecordingCapturable: permissionState?.screenRecordingCapturable,
    source: permissionState?.source,
    reason: permissionState?.reason,
  };
}

interface ComputerUseSectionProps {
  workingDir?: string;
}

function ConfigurationReadStatus({
  label,
  status,
  retry,
}: {
  label: string;
  status: 'loading' | 'retrying' | 'error' | 'ready';
  retry: () => void;
}) {
  const { t } = useTranslation();
  if (status === 'ready') return null;
  return (
    <SettingsBlock
      role="status"
      aria-label={label}
      className="flex flex-wrap items-center gap-2 text-12 text-[var(--settings-section-desc)]"
    >
      {status !== 'error' ? <Spinner size={12} /> : null}
      <span>{t(`settings.computerUse.configurationRead.${status}`, { section: label })}</span>
      {status === 'error' ? (
        <Button data-settings-search-action="Retry, inspect or install the selected computer-control dependency" variant="secondary" size="sm" onClick={retry}>
          {t('settings.computerUse.configurationRead.retry')}
        </Button>
      ) : null}
    </SettingsBlock>
  );
}

export function ComputerUseSection({ workingDir }: ComputerUseSectionProps) {
  const { t, i18n } = useTranslation();
  const modernPermissions = usesMacProtectionOverride(window.electronAPI.platform, window.electronAPI.osRelease);
  const browserRead = useAutomationSettingsRead(
    'browser enable state',
    useCallback(
      async () =>
        (await window.electronAPI.maker.plugins.getState(BROWSER_PLUGIN_ID, workingDir))
          .effectiveEnabled,
      [workingDir],
    ),
  );
  const { value: browserEnabled, setValue: setBrowserEnabled } = browserRead;
  const [androidEnabled, setAndroidEnabled] = useState<boolean | null>(null);
  const computerRead = useAutomationSettingsRead(
    'computer enable state',
    useCallback(
      async () =>
        (await window.electronAPI.maker.plugins.getState(COMPUTER_PLUGIN_ID)).effectiveEnabled,
      [],
    ),
  );
  const { value: computerEnabled, setValue: setComputerEnabled } = computerRead;
  const availabilityRead = useAutomationSettingsRead(
    'browser detection',
    useCallback(() => window.electronAPI.maker.browser.status(), []),
  );
  const {
    value: availability,
    retry: retryAvailability,
    refresh: refreshAvailability,
  } = availabilityRead;
  const [androidStatus, setAndroidStatus] = useState<AndroidStatusSummary | null>(null);
  const [androidConfig, setAndroidConfig] = useState<AndroidAutomationConfigState | null>(null);
  const [androidAdbPathDraft, setAndroidAdbPathDraft] = useState('');
  const [androidAdbPathEdited, setAndroidAdbPathEdited] = useState(false);
  const [computerStatus, setComputerStatus] = useState<ComputerDriverStatus | null>(null);
  const [driverUpdate, setDriverUpdate] = useState<ComputerDriverUpdateCheck | null>(null);
  const [driverCheckPending, setDriverCheckPending] = useState(false);
  const [driverCheckFailed, setDriverCheckFailed] = useState(false);
  const driverCheckRateLimited =
    driverCheckFailed && driverUpdate?.checkError?.kind === 'rate_limited';
  const [driverUpdatePending, setDriverUpdatePending] = useState(false);
  const [driverUpdateProgress, setDriverUpdateProgress] =
    useState<ComputerDriverUpdateProgress | null>(null);
  const [togglePending, setTogglePending] = useState(false);
  const [androidTogglePending, setAndroidTogglePending] = useState(false);
  const [androidStatusPending, setAndroidStatusPending] = useState(false);
  const [androidDevicePending, setAndroidDevicePending] = useState(false);
  const [androidAdbPathPending, setAndroidAdbPathPending] = useState(false);
  const [androidPreparePending, setAndroidPreparePending] = useState(false);
  const [computerTogglePending, setComputerTogglePending] = useState(false);
  const [computerInstallPending, setComputerInstallPending] = useState(false);
  const [computerPermissionPending, setComputerPermissionPending] = useState(false);
  const [computerPermissionRecheckPending, setComputerPermissionRecheckPending] = useState(false);
  const [computerDetailsOpen, setComputerDetailsOpen] = useState(false);
  const computerUseSectionMountedRef = useRef(true);
  const computerTogglePendingRef = useRef(false);
  const computerPermissionPendingRef = useRef(false);
  const computerPermissionPollTimerRef = useRef<number | null>(null);
  const computerPermissionGrantInProgressRef = useRef(false);
  const nextScreenRecordingPane = useRef<'requesting' | 'waitingForControl' | null>(null);
  const computerEnableIntentRef = useRef(false);
  const computerPermissionFlowSeqRef = useRef(0);
  const computerPermissionCompletionInFlightRef = useRef(false);
  const resetComputerPermissionFlow = useCallback(() => {
    computerPermissionGrantInProgressRef.current = false;
    nextScreenRecordingPane.current = null;
  }, []);

  const cancelNativeComputerPermissionGrant = useCallback(() => {
    void window.electronAPI.maker.computer.cancelPermissionGrant().catch((err) => {
      log.debug('computer.cancelPermissionGrant failed (ignored)', err);
    });
  }, []);

  useEffect(() => {
    computerPermissionPendingRef.current = computerPermissionPending;
  }, [computerPermissionPending]);

  useEffect(() => {
    computerUseSectionMountedRef.current = true;
    return () => {
      computerUseSectionMountedRef.current = false;
      computerPermissionFlowSeqRef.current += 1;
      computerEnableIntentRef.current = false;
      computerPermissionCompletionInFlightRef.current = false;
      const hadActivePermissionFlow =
        computerTogglePendingRef.current ||
        computerPermissionPendingRef.current ||
        computerPermissionGrantInProgressRef.current;
      resetComputerPermissionFlow();
      if (hadActivePermissionFlow) {
        cancelNativeComputerPermissionGrant();
      }
      computerTogglePendingRef.current = false;
    };
  }, [cancelNativeComputerPermissionGrant, resetComputerPermissionFlow]);

  const handleCancelPermissionGuide = useCallback(() => {
    computerPermissionFlowSeqRef.current += 1;
    setComputerPermissionPending(false);
    computerEnableIntentRef.current = false;
    computerPermissionCompletionInFlightRef.current = false;
    resetComputerPermissionFlow();
    cancelNativeComputerPermissionGrant();
  }, [cancelNativeComputerPermissionGrant, resetComputerPermissionFlow]);

  const openComputerPermissionSettings = useCallback(
    async (url: string, reason: string): Promise<boolean> => {
      log.debug('opening computer permission settings', { reason, url });
      const result = await window.electronAPI.openExternal(url);
      if (!result.success) {
        toast.error(t('settings.computerUse.directControl.toast.openPermissionSettingsFailed'));
        return false;
      }
      return true;
    },
    [t],
  );

  useEffect(() => {
    return window.electronAPI.maker.computer.onPermissionGuideStatusChanged((status) => {
      setComputerStatus(status);
      if (!computerPermissionPendingRef.current) return;
      if (!status.installed || !isComputerPermissionReady(status)) {
        return;
      }

      if (computerPermissionCompletionInFlightRef.current) return;
      computerPermissionCompletionInFlightRef.current = true;
      setComputerPermissionPending(false);
      resetComputerPermissionFlow();
      cancelNativeComputerPermissionGrant();
      if (computerEnableIntentRef.current || computerEnabled) {
        void window.electronAPI.maker.plugins
          .setEnabled(COMPUTER_PLUGIN_ID, true)
          .then((result) => {
            setComputerEnabled(true);
            if (result.codexMcpRefreshed === false) {
              toast.warning(t('settings.computerUse.codexRefreshDeferred'));
              return;
            }
            toast.success(t('settings.computerUse.directControl.toast.enabled'));
          })
          .catch((err) => {
            log.warn('plugins.setEnabled(computer) after native guide failed', err);
            toast.error(t('settings.computerUse.directControl.toast.toggleFailed'));
          })
          .finally(() => {
            computerPermissionCompletionInFlightRef.current = false;
          });
      } else {
        computerPermissionCompletionInFlightRef.current = false;
      }
    });
  }, [
    cancelNativeComputerPermissionGrant,
    computerEnabled,
    resetComputerPermissionFlow,
    setComputerEnabled,
    t,
  ]);

  const refreshComputerPermissionStatus = useCallback(
    async (
      reason: string,
      options?: { fresh?: boolean; bypassCache?: boolean; passiveOnly?: boolean },
    ) => {
      const status = await window.electronAPI.maker.computer.status({
        forcePermissionProbe: true,
        ...(options?.fresh ? { freshPermissionProbe: true } : {}),
        ...(options?.bypassCache ? { bypassPermissionProbeCache: true } : {}),
        ...(options?.passiveOnly ? { passivePermissionProbeOnly: true } : {}),
      });
      log.debug('computer permission status refreshed', {
        flowReason: reason,
        fresh: options?.fresh === true,
        bypassCache: options?.bypassCache === true,
        passiveOnly: options?.passiveOnly === true,
        ...getComputerPermissionLogSummary(status),
      });
      setComputerStatus(status);
      return status;
    },
    [],
  );

  const requestComputerPermissionGrant = useCallback(
    async (reason: 'toggle' | 'badge', openedPaneUrl?: string) => {
      const flow = computerPermissionFlowSeqRef.current;
      nextScreenRecordingPane.current = reason === 'toggle' ? 'requesting' : null;
      computerPermissionGrantInProgressRef.current = true;
      log.debug('computer permission grant requested', { reason });
      try {
        const result = await window.electronAPI.maker.computer.grantPermissions({
          showGuide: window.electronAPI.platform === 'darwin',
          ...(openedPaneUrl ? { openedPaneUrl } : {}),
        });
        log.debug('computer permission grant result', {
          flowReason: reason,
          ok: result.ok,
          ...getComputerPermissionLogSummary(result.status),
        });
        if (flow !== computerPermissionFlowSeqRef.current) return result.status;
        if (nextScreenRecordingPane.current === 'requesting') {
          const openedControl = result.continueToScreenRecording || openedPaneUrl === MAC_ACCESSIBILITY_SETTINGS_URL;
          nextScreenRecordingPane.current = openedControl ? 'waitingForControl' : null;
        }
        setComputerStatus(result.status);
        return result.status;
      } finally {
        if (flow === computerPermissionFlowSeqRef.current) computerPermissionGrantInProgressRef.current = false;
      }
    },
    [],
  );

  useEffect(() => {
    if (!computerPermissionPending || nextScreenRecordingPane.current !== 'waitingForControl') return;
    if (!isComputerAccessibilityPermissionReady(computerStatus)) return;
    nextScreenRecordingPane.current = null;
    if (!isComputerScreenRecordingPermissionReady(computerStatus)) {
      void openComputerPermissionSettings(MAC_SCREEN_RECORDING_SETTINGS_URL, 'control-granted')
        .catch(error => log.warn('opening screen recording settings failed', error));
    }
  }, [computerPermissionPending, computerStatus, openComputerPermissionSettings]);

  useEffect(() => {
    return window.electronAPI.maker.computer.onPermissionGuideCancelled(
      handleCancelPermissionGuide,
    );
  }, [handleCancelPermissionGuide]);
  const driverUpdateCheckedRef = useRef(false);

  const backendRead = useAutomationSettingsRead<Pick<BrowserBackendSettingsState, 'active' | 'useRealProfile' | 'customBrowser'>>(
    'browser backend configuration',
    useCallback(async () => {
      const state = await window.electronAPI.browserBackend?.getState?.();
      return {
        active: state?.active ?? 'external',
        useRealProfile: state?.useRealProfile === true,
        customBrowser: state?.customBrowser,
      };
    }, []),
  );
  const { value: backendConfig, setValue: setBackendConfig } = backendRead;
  const browserBackendKind = backendConfig?.active ?? null;
  const shouldRefreshAvailabilityOnReturn =
    browserBackendKind === 'external' &&
    availability !== null &&
    (!availability.detected || availability.snapPackaged === true);

  const previousBackendKindRef = useRef(browserBackendKind);

  useEffect(() => {
    const previousBackendKind = previousBackendKindRef.current;
    previousBackendKindRef.current = browserBackendKind;
    if (!shouldRefreshAvailabilityOnReturn) return;
    if (previousBackendKind !== null && previousBackendKind !== 'external') {
      refreshAvailability();
    }
    const handleReturn = () => {
      if (document.visibilityState === 'hidden') return;
      refreshAvailability();
    };
    window.addEventListener('focus', handleReturn);
    document.addEventListener('visibilitychange', handleReturn);
    return () => {
      window.removeEventListener('focus', handleReturn);
      document.removeEventListener('visibilitychange', handleReturn);
    };
  }, [browserBackendKind, refreshAvailability, shouldRefreshAvailabilityOnReturn]);
  const setBrowserBackendKind = useCallback(
    (active: 'external' | 'rsb-webview' | 'user-browser' | null) => {
      setBackendConfig((current) => (current && active ? { ...current, active } : current));
    },
    [setBackendConfig],
  );
  const [browserBackendPending, setBrowserBackendPending] = useState(false);
  const [browserBackendRecovering, setBrowserBackendRecovering] = useState(false);
  const [browserBackendHealth, setBrowserBackendHealth] = useState<BrowserBackendHealth | null>(
    null,
  );
  const useRealProfile = backendConfig?.useRealProfile ?? false;
  const isHostClientMode = window.electronAPI?.hostClientMode === true;
  const customBrowser = isHostClientMode ? undefined : backendConfig?.customBrowser;
  const setUseRealProfile = useCallback(
    (enabled: boolean) => {
      setBackendConfig((current) => (current ? { ...current, useRealProfile: enabled } : current));
    },
    [setBackendConfig],
  );
  const navigate = useNavigate();
  const installedGhosts = useInstalledGhosts();
  const { run: runPluginInPlace } = usePluginInPlace();
  const userBrowserPlugin =
    installedGhosts.find(
      (ghost) => ghost.manifest.id === RECOMMENDED_PAGE_CONTROL_PLUGIN_ID && ghost.namespace == null,
    ) ?? null;
  const [userBrowserSetupBusy, setUserBrowserSetupBusy] = useState(false);
  const browserBackendHealthSeqRef = useRef(0);
  const browserBackendKindRef = useRef(browserBackendKind);
  browserBackendKindRef.current = browserBackendKind;
  const refreshUserBrowserHealth = useCallback(async () => {
    const seq = browserBackendHealthSeqRef.current;
    const next = await window.electronAPI.browserBackend?.getHealth?.().catch(() => null);
    if (seq !== browserBackendHealthSeqRef.current || browserBackendKindRef.current !== 'user-browser') return;
    if (next?.active === 'user-browser') {
      browserBackendHealthSeqRef.current += 1;
      setBrowserBackendHealth(next);
    }
  }, []);
  const handleSetUpUserBrowser = useCallback(async () => {
    const openPluginPage = () =>
      navigate(
        userBrowserPlugin
          ? `/plugins?ghost=${encodeURIComponent(installedGhostStoragePart(userBrowserPlugin))}`
          : '/plugins',
      );
    if (browserBackendHealth?.reason === 'browser-missing') {
      void window.electronAPI.openExternal(CHROME_DOWNLOAD_URL);
      return;
    }
    if (browserBackendHealth?.reason === 'extension-disconnected') {
      setUserBrowserSetupBusy(true);
      const opened = await window.electronAPI.browserBackend
        .openExtensionStore?.()
        .catch(() => null);
      setUserBrowserSetupBusy(false);
      if (opened?.ok) toast.success(t('settings.computerUse.browserBackend.userBrowserSetup.storeOpened'));
      else openPluginPage();
      return;
    }
    if (browserBackendHealth?.reason === 'plugin-selection-required') {
      const candidates = installedGhosts.filter(
        (ghost) => ghost.enabled && ghost.approval.state === 'approved' &&
          ghost.manifest.browserExtension?.pageControl === true,
      );
      navigate(
        candidates.length === 1
          ? `/plugins?ghost=${encodeURIComponent(installedGhostStoragePart(candidates[0]!))}`
          : '/plugins',
      );
      return;
    }
    if (browserBackendHealth?.reason !== 'plugin-missing' || userBrowserPlugin?.enabled) {
      openPluginPage();
      return;
    }
    setUserBrowserSetupBusy(true);
    try {
      await runPluginInPlace({ ghostId: RECOMMENDED_PAGE_CONTROL_PLUGIN_ID, namespace: null, installSource: 'computer_use_guide' }, {
        onReady: refreshUserBrowserHealth,
      });
    } finally {
      setUserBrowserSetupBusy(false);
    }
  }, [browserBackendHealth?.reason, installedGhosts, navigate, refreshUserBrowserHealth, runPluginInPlace, t, userBrowserPlugin]);
  useEffect(() => {
    if (browserBackendKind !== 'user-browser' || browserBackendHealth?.status !== 'error') return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      await refreshUserBrowserHealth();
      if (!stopped) timer = setTimeout(() => void tick(), 3000);
    };
    timer = setTimeout(() => void tick(), 3000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [browserBackendKind, browserBackendHealth?.status, refreshUserBrowserHealth]);
  const [useRealProfilePending, setUseRealProfilePending] = useState(false);
  const confirmDialog = useOptionalConfirmDialog();

  useEffect(() => {
    let cancelled = false;
    setAndroidStatus(null);
    setAndroidStatusPending(true);
    void window.electronAPI.maker.android
      .getConfig()
      .then((config) => {
        if (!cancelled) {
          setAndroidConfig(config);
        }
      })
      .catch((err) => {
        log.warn('android.getConfig failed', err);
      });
    void window.electronAPI.maker.plugins
      .getState(ANDROID_PLUGIN_ID)
      .then((state) => {
        if (cancelled) return;
        setAndroidEnabled(state.effectiveEnabled);
        if (!state.effectiveEnabled) {
          setAndroidStatusPending(false);
          return;
        }
        setAndroidPreparePending(true);
        void window.electronAPI.maker.android
          .prepareAdb()
          .then(() => (cancelled ? undefined : window.electronAPI.maker.android.status()))
          .then((status) => {
            if (!cancelled && status) setAndroidStatus(status);
          })
          .catch((err) => {
            log.warn('android adb probe (prepareAdb/status) failed', err);
            if (!cancelled) setAndroidStatus(androidStatusFallback(err));
          })
          .finally(() => {
            if (!cancelled) {
              setAndroidPreparePending(false);
              setAndroidStatusPending(false);
            }
          });
      })
      .catch((err) => {
        log.warn('plugins.getState(android) failed', err);
        if (!cancelled) {
          setAndroidEnabled(false);
          setAndroidStatusPending(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (androidAdbPathEdited) return;
    const overridePath = androidConfig?.value.adbPathOverride?.trim();
    setAndroidAdbPathDraft(
      overridePath || androidStatus?.adb_path || androidStatus?.adb_preparation?.path || '',
    );
  }, [
    androidAdbPathEdited,
    androidConfig?.value.adbPathOverride,
    androidStatus?.adb_path,
    androidStatus?.adb_preparation?.path,
  ]);

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.maker.computer
      .status({
        refreshPermissionGuide: false,
        forcePermissionProbe: true,
        bypassPermissionProbeCache: true,
        passivePermissionProbeOnly: true,
      })
      .catch((err) => {
        log.warn('computer.status failed', err);
        return {
          installed: false,
          executablePath: null,
          version: null,
          daemonRunning: false,
          installCommand: 'cua-driver install instructions: https://cua.ai/docs/cua-driver',
          docsUrl: 'https://cua.ai/docs/cua-driver',
          error: String(err),
        } as ComputerDriverStatus;
      })
      .then((computer) => {
        if (cancelled) return;
        setComputerStatus((current) => current ?? computer);
        log.debug('computer initial status loaded', getComputerPermissionLogSummary(computer));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    const backendHealthSeq = ++browserBackendHealthSeqRef.current;
    setBrowserBackendHealth(null);
    if (browserBackendKind === null || browserBackendPending) return;
    void (async () => {
      try {
        const health = await (window.electronAPI.browserBackend?.getHealth?.() ?? null);
        if (cancelled || browserBackendHealthSeqRef.current !== backendHealthSeq) return;
        setBrowserBackendHealth(health?.active === browserBackendKind ? health : null);
      } catch (error) {
        log.warn('browserBackend.getHealth failed', error);
        if (cancelled || browserBackendHealthSeqRef.current !== backendHealthSeq) return;
        setBrowserBackendHealth(browserBackendHealthFallback(browserBackendKind));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [browserBackendKind, browserBackendPending]);

  const handleSelectBackend = useCallback(
    async (kind: 'external' | 'rsb-webview' | 'user-browser') => {
      if (browserBackendPending) return;
      if (browserBackendKind === kind) return;
      const prev = browserBackendKind;
      browserBackendHealthSeqRef.current += 1;
      setBrowserBackendKind(kind);
      setBrowserBackendPending(true);
      try {
        const res = await window.electronAPI.browserBackend.setKind(kind);
        setBrowserBackendKind(res.active);
      } catch (err) {
        log.error('browserBackend.setKind failed', err);
        setBrowserBackendKind(prev);
        toast.error(t('settings.computerUse.browserBackend.toggleFailed'));
      } finally {
        setBrowserBackendPending(false);
      }
    },
    [browserBackendKind, browserBackendPending, setBrowserBackendKind, t],
  );

  const handleCustomBrowserChange = useCallback(async (reset: boolean) => {
    if (isHostClientMode || browserBackendPending || useRealProfilePending) return;
    setBrowserBackendPending(true);
    try {
      if (reset) {
        setBackendConfig(await window.electronAPI.browserBackend.resetCustomBrowser());
      } else {
        const result = await window.electronAPI.browserBackend.pickCustomBrowser();
        if (result.canceled) return;
        setBackendConfig(result.state);
      }
      retryAvailability();
    } catch (error) {
      const code = browserOpenForLoginErrorCode(error);
      const fallback = 'settings.computerUse.customBrowser.saveFailed';
      toast.error(t(code ? browserOpenForLoginToastKey(code, fallback) : fallback));
    } finally {
      setBrowserBackendPending(false);
    }
  }, [isHostClientMode, browserBackendPending, retryAvailability, setBackendConfig, t, useRealProfilePending]);

  const handleToggleRealProfile = useCallback(
    async (next: boolean) => {
      if (useRealProfilePending) return;
      if (next) {
        const confirmed = await confirmEnableRealProfile({
          platform: window.electronAPI.platform,
          t,
          confirm: confirmDialog?.confirm,
          openExternal: window.electronAPI.openExternal,
          onOpenSettingsFailed: (result) => {
            log.warn('open Full Disk Access settings failed', result);
          },
          canReadSourceProfile: async () => {
            try {
              const result = await window.electronAPI.browserBackend.probeSourceRead?.();
              return result?.readable;
            } catch (error) {
              log.warn('browserBackend.probeSourceRead failed', error);
              return undefined;
            }
          },
        });
        if (!confirmed) return;
      }
      setUseRealProfilePending(true);
      try {
        const res = await window.electronAPI.browserBackend.setUseRealProfile(next);
        setUseRealProfile(res.enabled);
        retryAvailability();
        toast.success(
          res.enabled
            ? t('settings.computerUse.realProfile.toast.enabled')
            : t('settings.computerUse.realProfile.toast.disabled'),
        );
      } catch (err) {
        log.error('browserBackend.setUseRealProfile failed', err);
        const errorCode = browserOpenForLoginErrorCode(err);
        toast.error(
          t(
            errorCode
              ? browserOpenForLoginToastKey(errorCode, 'settings.computerUse.realProfile.toast.failed')
              : 'settings.computerUse.realProfile.toast.failed',
          ),
        );
      } finally {
        setUseRealProfilePending(false);
      }
    },
    [confirmDialog, retryAvailability, setUseRealProfile, t, useRealProfilePending],
  );

  const handleRecoverBrowserBackend = useCallback(async () => {
    if (browserBackendPending || browserBackendRecovering) return;
    setBrowserBackendRecovering(true);
    try {
      const result = await window.electronAPI.browserBackend.recover();
      browserBackendHealthSeqRef.current += 1;
      setBrowserBackendKind(result.health.active);
      setBrowserBackendHealth(result.health);
      if (result.ok) {
        toast.success(t('settings.computerUse.browserBackend.health.recovered'));
      } else if (result.health.status === 'error') {
        toast.error(t('settings.computerUse.browserBackend.health.recoverFailed'));
      }
    } catch (err) {
      log.error('browserBackend.recover failed', err);
      browserBackendHealthSeqRef.current += 1;
      setBrowserBackendHealth(browserBackendHealthFallback('rsb-webview'));
      toast.error(t('settings.computerUse.browserBackend.health.recoverFailed'));
    } finally {
      setBrowserBackendRecovering(false);
    }
  }, [browserBackendPending, browserBackendRecovering, setBrowserBackendKind, t]);

  useEffect(() => {
    if (!driverUpdatePending) {
      setDriverUpdateProgress(null);
      return;
    }
    const unsubscribe = window.electronAPI.maker.computer.onUpdateProgress((progress) => {
      setDriverUpdateProgress(progress.phase === 'done' ? null : progress);
    });
    return unsubscribe;
  }, [driverUpdatePending]);

  const refreshDriverUpdateCheck = useCallback(async (force = false) => {
    setDriverCheckPending(true);
    setDriverCheckFailed(false);
    try {
      const result = await window.electronAPI.maker.computer.checkUpdate(
        force ? { force: true } : undefined,
      );
      if (!computerUseSectionMountedRef.current) return null;
      setDriverUpdate(result);
      setDriverCheckFailed(
        result.checkStatus === 'error' || !result.currentVersion || !result.latestVersion,
      );
      if (result.currentVersion) {
        setComputerStatus((current) =>
          current?.installed ? { ...current, version: result.currentVersion } : current,
        );
      }
      return result;
    } catch (err) {
      log.warn('computer.checkUpdate failed', err);
      if (computerUseSectionMountedRef.current) setDriverCheckFailed(true);
      return null;
    } finally {
      if (computerUseSectionMountedRef.current) setDriverCheckPending(false);
    }
  }, []);

  const joinDriverUpdate = useCallback(
    async (intent: 'manual' | 'resume-manual' | 'resume-background') => {
      try {
        let nextStatus: ComputerDriverStatus | null = null;
        let updateSucceeded = false;
        try {
          const result = await window.electronAPI.maker.computer.updateDriver(
            intent === 'manual' ? undefined : { joinOnly: true },
          );
          const statusOnly = result.updateSource === 'status-only';
          const background = result.updateSource === 'background' || (statusOnly && intent === 'resume-background');
          if (background) {
            if (!computerUseSectionMountedRef.current) return;
            setComputerStatus(result.status);
            if (!statusOnly && result.ok) setDriverUpdate(null);
            if (!result.ok && intent === 'manual') {
              toast.error(t('settings.computerUse.directControl.update.toast.failed'));
            }
            return;
          }
          nextStatus = result.status;
          updateSucceeded = !statusOnly && result.ok;
        } catch (err) {
          log.warn('computer driver update failed', err);
          if (!computerUseSectionMountedRef.current || intent === 'resume-background') return;
          toast.error(t('settings.computerUse.directControl.update.toast.failed'));
          try {
            nextStatus = await window.electronAPI.maker.computer.status({
              skipPermissionProbe: true,
            });
          } catch (refreshErr) {
            log.warn('computer.status after failed update failed', refreshErr);
          }
        }
        if (!computerUseSectionMountedRef.current) return;
        if (nextStatus) setComputerStatus(nextStatus);
        setDriverUpdate(null);
        if (!nextStatus?.installed || !computerUseSectionMountedRef.current) return;
        if (nextStatus.permissionState?.platform === 'macos') {
          const previousPermissionState = nextStatus.permissionState;
          try {
            const permissions = await window.electronAPI.maker.computer.status({
              forcePermissionProbe: true,
              freshPermissionProbe: true,
            });
            nextStatus = {
              ...permissions,
              installed: true,
              version: nextStatus.version,
              executablePath: nextStatus.executablePath,
            };
          } catch (err) {
            log.warn('computer permission check after update failed', err);
            nextStatus = {
              ...nextStatus,
              permissions: undefined,
              permissionState: {
                ...previousPermissionState,
                status: 'unknown',
                accessibility: 'unknown',
                screenRecording: 'unknown',
                screenRecordingCapturable: 'unknown',
              },
            };
          }
        }
        if (!computerUseSectionMountedRef.current) return;
        setComputerStatus(nextStatus);
        if (!isComputerPermissionReady(nextStatus)) {
          setComputerPermissionPending(false);
          try {
            await window.electronAPI.maker.plugins.setEnabled(COMPUTER_PLUGIN_ID, false);
            if (computerUseSectionMountedRef.current) setComputerEnabled(false);
          } catch (error) {
            log.warn('disabling computer after permission reset failed', error);
          }
          toast.warning(t('settings.computerUse.directControl.toast.permissionPending'));
        }
        if (updateSucceeded && isComputerPermissionReady(nextStatus)) {
          toast.success(t('settings.computerUse.directControl.update.toast.success'));
        }
      } finally {
        if (computerUseSectionMountedRef.current) {
          setDriverUpdatePending(false);
          void refreshDriverUpdateCheck();
        }
      }
    },
    [refreshDriverUpdateCheck, setComputerEnabled, t],
  );

  const driverUpdateJoinActiveRef = useRef(false);
  const joinRunningDriverUpdate = useCallback((background: boolean) => {
    if (driverUpdateJoinActiveRef.current) return;
    driverUpdateJoinActiveRef.current = true;
    setDriverUpdatePending(true);
    void joinDriverUpdate(background ? 'resume-background' : 'resume-manual').finally(() => {
      driverUpdateJoinActiveRef.current = false;
    });
  }, [joinDriverUpdate]);

  useEffect(() => {
    if (!computerStatus?.installed || driverUpdateCheckedRef.current) return;
    driverUpdateCheckedRef.current = true;
    let cancelled = false;
    let settled = false;
    void refreshDriverUpdateCheck()
      .then((result) => {
        settled = true;
        if (cancelled || !result) return;
        if (result.updating) {
          joinRunningDriverUpdate(result.updatingInBackground === true);
        }
      })
      .catch((err) => {
        settled = true;
        log.warn('computer.checkUpdate failed', err);
      });
    return () => {
      cancelled = true;
      if (!settled) driverUpdateCheckedRef.current = false;
    };
  }, [computerStatus?.installed, joinRunningDriverUpdate, refreshDriverUpdateCheck]);

  useEffect(() => {
    if (!computerStatus?.installed || driverUpdatePending) return;
    return window.electronAPI.maker.computer.onUpdateProgress((progress) => {
      if (progress.phase !== 'done') {
        joinRunningDriverUpdate(progress.background === true);
      } else if (!driverUpdateJoinActiveRef.current) {
        void refreshDriverUpdateCheck();
      }
    });
  }, [computerStatus?.installed, driverUpdatePending, joinRunningDriverUpdate, refreshDriverUpdateCheck]);

  const handleUpdateDriver = useCallback(() => {
    if (driverUpdatePending || driverCheckPending || driverUpdateJoinActiveRef.current) return;
    driverUpdateJoinActiveRef.current = true;
    setDriverUpdatePending(true);
    void joinDriverUpdate('manual').finally(() => {
      driverUpdateJoinActiveRef.current = false;
    });
  }, [driverUpdatePending, driverCheckPending, joinDriverUpdate]);

  const persistComputerEnabled = useCallback(
    async (next: boolean) => {
      const result = await window.electronAPI.maker.plugins.setEnabled(COMPUTER_PLUGIN_ID, next);
      setComputerEnabled(next);
      if (result.codexMcpRefreshed === false) {
        toast.warning(t('settings.computerUse.codexRefreshDeferred'));
        return;
      }
      toast.success(
        next
          ? t('settings.computerUse.directControl.toast.enabled')
          : t('settings.computerUse.directControl.toast.disabled'),
      );
    },
    [setComputerEnabled, t],
  );

  useEffect(() => {
    if (!computerPermissionPending) {
      if (computerPermissionPollTimerRef.current !== null) {
        window.clearTimeout(computerPermissionPollTimerRef.current);
        computerPermissionPollTimerRef.current = null;
      }
      return;
    }

    let cancelled = false;
    const deadline = Date.now() + COMPUTER_PERMISSION_POLL_TIMEOUT_MS;
    const poll = async () => {
      try {
        if (!computerPermissionGrantInProgressRef.current) {
          const status = await refreshComputerPermissionStatus('permission-poll', {
            bypassCache: true,
          });
          if (cancelled) return;
          if (isComputerPermissionReady(status)) {
            if (computerPermissionCompletionInFlightRef.current) return;
            computerPermissionCompletionInFlightRef.current = true;
            setComputerPermissionPending(false);
            resetComputerPermissionFlow();
            cancelNativeComputerPermissionGrant();
            try {
              if (computerEnableIntentRef.current || computerEnabled) {
                await persistComputerEnabled(true);
              }
            } finally {
              computerPermissionCompletionInFlightRef.current = false;
            }
            return;
          }
        }
      } catch (err) {
        log.warn('computer permission poll failed', err);
      }

      if (cancelled) return;
      if (Date.now() >= deadline) {
        setComputerPermissionPending(false);
        resetComputerPermissionFlow();
        cancelNativeComputerPermissionGrant();
        if (!computerEnabled) computerEnableIntentRef.current = false;
        toast.warning(t('settings.computerUse.directControl.toast.permissionPending'));
        return;
      }
      computerPermissionPollTimerRef.current = window.setTimeout(
        poll,
        COMPUTER_PERMISSION_POLL_INTERVAL_MS,
      );
    };

    void poll();
    return () => {
      cancelled = true;
      if (computerPermissionPollTimerRef.current !== null) {
        window.clearTimeout(computerPermissionPollTimerRef.current);
        computerPermissionPollTimerRef.current = null;
      }
    };
  }, [
    cancelNativeComputerPermissionGrant,
    computerEnabled,
    computerPermissionPending,
    persistComputerEnabled,
    refreshComputerPermissionStatus,
    resetComputerPermissionFlow,
    t,
  ]);

  const handleToggleBrowser = useCallback(
    async (next: boolean) => {
      setTogglePending(true);
      try {
        if (workingDir) {
          await window.electronAPI.maker.plugins.setProjectEnabled(
            workingDir,
            BROWSER_PLUGIN_ID,
            next,
          );
        } else {
          await window.electronAPI.maker.plugins.setEnabled(BROWSER_PLUGIN_ID, next);
        }
        setBrowserEnabled(next);
        toast.success(
          next
            ? t('settings.computerUse.browser.toast.enabled')
            : t('settings.computerUse.browser.toast.disabled'),
        );
      } catch (err) {
        log.warn('set browser plugin enabled failed', err);
        toast.error(t('settings.computerUse.browser.toast.toggleFailed'));
      } finally {
        setTogglePending(false);
      }
    },
    [setBrowserEnabled, t, workingDir],
  );

  const handleRefreshAndroidStatus = useCallback(
    async (showErrorToast = true) => {
      setAndroidStatusPending(true);
      try {
        const status = await window.electronAPI.maker.android.status();
        setAndroidStatus(status);
      } catch (err) {
        log.warn('android.status refresh failed', err);
        setAndroidStatus(androidStatusFallback(err));
        if (showErrorToast) {
          toast.error(t('settings.computerUse.android.toast.statusFailed'));
        }
      } finally {
        setAndroidStatusPending(false);
      }
    },
    [t],
  );

  const handleSelectAndroidDevice = useCallback(
    async (value: string) => {
      const serial = value === ANDROID_AUTO_DEVICE_VALUE ? null : value;
      setAndroidDevicePending(true);
      try {
        const config = await window.electronAPI.maker.android.setDefaultDevice(serial);
        setAndroidConfig(config);
        await handleRefreshAndroidStatus(false);
      } catch (err) {
        log.warn('android.setDefaultDevice failed', err);
        toast.error(t('settings.computerUse.android.toast.deviceFailed'));
      } finally {
        setAndroidDevicePending(false);
      }
    },
    [handleRefreshAndroidStatus, t],
  );

  const handleSaveAndroidAdbPath = useCallback(async () => {
    const nextAdbPath = androidAdbPathDraft.trim();
    setAndroidAdbPathPending(true);
    try {
      const config = await window.electronAPI.maker.android.setAdbPath(nextAdbPath);
      setAndroidConfig(config);
      setAndroidAdbPathDraft(config.value.adbPathOverride ?? nextAdbPath);
      setAndroidAdbPathEdited(false);
      if (androidEnabled) {
        setAndroidPreparePending(true);
        await window.electronAPI.maker.android.prepareAdb();
      }
      await handleRefreshAndroidStatus(false);
    } catch (err) {
      log.warn('android.setAdbPath failed', err);
      toast.error(t('settings.computerUse.android.toast.adbPathFailed'));
    } finally {
      setAndroidPreparePending(false);
      setAndroidAdbPathPending(false);
    }
  }, [androidAdbPathDraft, androidEnabled, handleRefreshAndroidStatus, t]);

  const handleUseDefaultAndroidAdbPath = useCallback(async () => {
    setAndroidAdbPathPending(true);
    try {
      const config = await window.electronAPI.maker.android.setAdbPath(null);
      if (androidEnabled) {
        setAndroidPreparePending(true);
        await window.electronAPI.maker.android.prepareAdb();
      }
      await handleRefreshAndroidStatus(false);
      setAndroidConfig(config);
      setAndroidAdbPathEdited(false);
    } catch (err) {
      log.warn('android.useDefaultAdbPath failed', err);
      toast.error(t('settings.computerUse.android.toast.adbPathFailed'));
    } finally {
      setAndroidPreparePending(false);
      setAndroidAdbPathPending(false);
    }
  }, [androidEnabled, handleRefreshAndroidStatus, t]);

  const handleToggleAndroid = useCallback(
    async (next: boolean) => {
      setAndroidTogglePending(true);
      try {
        const result = await window.electronAPI.maker.plugins.setEnabled(ANDROID_PLUGIN_ID, next);
        setAndroidEnabled(next);
        if (next) {
          setAndroidPreparePending(true);
          await window.electronAPI.maker.android.prepareAdb();
          await handleRefreshAndroidStatus(false);
        } else {
          setAndroidStatus(null);
        }
        toast.success(
          next
            ? t('settings.computerUse.android.toast.enabled')
            : t('settings.computerUse.android.toast.disabled'),
        );
        if (result.codexMcpRefreshed === false) {
          toast.warning(t('settings.computerUse.codexRefreshDeferred'));
        }
      } catch (err) {
        log.warn('plugins.setEnabled(android) failed', err);
        toast.error(t('settings.computerUse.android.toast.toggleFailed'));
      } finally {
        setAndroidPreparePending(false);
        setAndroidTogglePending(false);
      }
    },
    [handleRefreshAndroidStatus, t],
  );

  const handleToggleComputer = useCallback(
    async (next: boolean) => {
      const flowSeq = computerPermissionFlowSeqRef.current;
      const isCurrentFlow = () =>
        computerUseSectionMountedRef.current && computerPermissionFlowSeqRef.current === flowSeq;
      computerTogglePendingRef.current = true;
      setComputerTogglePending(true);
      computerEnableIntentRef.current = next;
      if (next) computerPermissionCompletionInFlightRef.current = false;
      let nextStatus = computerStatus;
      try {
        if (next && !nextStatus?.installed) {
          setComputerInstallPending(true);
          const installResult = await window.electronAPI.maker.computer.installDriver();
          if (!isCurrentFlow()) return;
          nextStatus = installResult.status;
          setComputerStatus(installResult.status);
          if (!installResult.status.installed) {
            throw new Error(
              installResult.status.error ??
                'cua-driver install did not produce an installed driver',
            );
          }
        }
        if (next && nextStatus?.permissionState?.platform === 'macos') {
          nextStatus = await refreshComputerPermissionStatus('toggle-fresh-preflight', {
            fresh: true,
            bypassCache: true,
          });
          if (!isCurrentFlow()) return;
        }
        if (next && isComputerPermissionPreflightInconclusive(nextStatus)) {
          computerEnableIntentRef.current = false;
          setComputerPermissionPending(false);
          resetComputerPermissionFlow();
          toast.error(t('settings.computerUse.directControl.toast.permissionFailed'));
          return;
        }
        if (shouldStartComputerPermissionGuide(next, nextStatus)) {
          if (!isCurrentFlow()) return;
          setComputerPermissionPending(true);
          let openedPaneUrl: string | undefined;
          if (modernPermissions) {
            const url = isComputerAccessibilityPermissionReady(nextStatus)
              ? MAC_SCREEN_RECORDING_SETTINGS_URL
              : MAC_ACCESSIBILITY_SETTINGS_URL;
            if (await openComputerPermissionSettings(url, 'toggle-missing')) openedPaneUrl = url;
            if (!isCurrentFlow()) return;
          }
          nextStatus = await requestComputerPermissionGrant('toggle', openedPaneUrl);
          if (computerPermissionFlowSeqRef.current !== flowSeq) return;
          if (!isComputerPermissionReady(nextStatus)) {
            toast.warning(t('settings.computerUse.directControl.toast.permissionPending'));
            return;
          }
          setComputerPermissionPending(false);
          resetComputerPermissionFlow();
        }
        if (next && isComputerPermissionReady(nextStatus)) {
          setComputerPermissionPending(false);
          resetComputerPermissionFlow();
        }

        if (!isCurrentFlow()) return;
        await persistComputerEnabled(next);
        if (!next) {
          computerEnableIntentRef.current = false;
          setComputerPermissionPending(false);
          resetComputerPermissionFlow();
        }
        if (nextStatus !== computerStatus) {
          setComputerStatus(nextStatus);
        }
      } catch (err) {
        if (!isCurrentFlow()) return;
        log.warn('setProjectEnabled(computer) failed', err);
        computerEnableIntentRef.current = false;
        setComputerPermissionPending(false);
        resetComputerPermissionFlow();
        cancelNativeComputerPermissionGrant();
        toast.error(
          next && !nextStatus?.installed
            ? t('settings.computerUse.directControl.toast.installFailed')
            : next && !isComputerPermissionReady(nextStatus)
              ? t('settings.computerUse.directControl.toast.permissionFailed')
              : t('settings.computerUse.directControl.toast.toggleFailed'),
        );
      } finally {
        computerTogglePendingRef.current = false;
        if (computerUseSectionMountedRef.current) {
          setComputerInstallPending(false);
          setComputerTogglePending(false);
        }
      }
    },
    [
      computerStatus,
      cancelNativeComputerPermissionGrant,
      modernPermissions,
      openComputerPermissionSettings,
      persistComputerEnabled,
      refreshComputerPermissionStatus,
      requestComputerPermissionGrant,
      resetComputerPermissionFlow,
      t,
    ],
  );

  const handleDownload = useCallback(() => {
    void window.electronAPI.openExternal(CHROME_DOWNLOAD_URL);
  }, []);

  const handleOpenCuaProject = useCallback(() => {
    void window.electronAPI.openExternal(CUA_GITHUB_URL);
  }, []);

  const handleOpenForLogin = useCallback(async () => {
    try {
      await window.electronAPI.maker.browser.openForLogin();
      toast.success(t('settings.computerUse.browser.toast.openedForLogin'));
    } catch (err) {
      log.warn('browser.openForLogin failed', err);
      const errorCode = browserOpenForLoginErrorCode(err);
      if (errorCode === REAL_PROFILE_READ_DENIED) {
        if (!confirmDialog) {
          toast.error(t('settings.computerUse.realProfile.readDeniedDescription'));
        }
        await guideFullDiskAccessAfterReadDenied({
          platform: window.electronAPI.platform,
          t,
          confirm: confirmDialog?.confirm,
          openExternal: window.electronAPI.openExternal,
          onOpenSettingsFailed: (result) => {
            log.warn('open Full Disk Access settings failed', result);
          },
        });
        return;
      }
      toast.error(
        t(
          errorCode
            ? browserOpenForLoginToastKey(errorCode)
            : 'settings.computerUse.browser.toast.openForLoginFailed',
        ),
      );
    }
  }, [confirmDialog, t]);

  const handleOpenComputerPermission = useCallback(
    async (url: string, granted: boolean) => {
      nextScreenRecordingPane.current = null;
      const flowSeq = computerPermissionFlowSeqRef.current;
      const opened = await openComputerPermissionSettings(
        url,
        granted ? 'badge-granted' : 'badge-missing',
      );
      if (
        !computerUseSectionMountedRef.current ||
        computerPermissionFlowSeqRef.current !== flowSeq
      ) {
        return;
      }
      if (!opened || granted || computerPermissionPending) return;

      setComputerPermissionPending(true);
      const initialStatus = computerStatus;
      try {
        if (isComputerPermissionReady(initialStatus)) {
          setComputerPermissionPending(false);
          resetComputerPermissionFlow();
          if (computerEnableIntentRef.current || computerEnabled) {
            await persistComputerEnabled(true);
          }
          return;
        }

        const status = await requestComputerPermissionGrant('badge', url);
        if (computerPermissionFlowSeqRef.current !== flowSeq) return;
        if (isComputerPermissionReady(status)) {
          setComputerPermissionPending(false);
          resetComputerPermissionFlow();
          if (computerEnableIntentRef.current || computerEnabled) {
            await persistComputerEnabled(true);
          }
          return;
        }

        log.debug(
          'computer permission grant still pending after badge action',
          getComputerPermissionLogSummary(status),
        );
        toast.warning(t('settings.computerUse.directControl.toast.permissionPending'));
      } catch (err) {
        if (
          !computerUseSectionMountedRef.current ||
          computerPermissionFlowSeqRef.current !== flowSeq
        ) {
          return;
        }
        log.warn('computer permission grant failed', err);
        setComputerPermissionPending(false);
        resetComputerPermissionFlow();
        cancelNativeComputerPermissionGrant();
        toast.error(t('settings.computerUse.directControl.toast.permissionFailed'));
      }
    },
    [
      computerEnabled,
      computerStatus,
      computerPermissionPending,
      cancelNativeComputerPermissionGrant,
      openComputerPermissionSettings,
      persistComputerEnabled,
      requestComputerPermissionGrant,
      resetComputerPermissionFlow,
      t,
    ],
  );

  const handleRecheckComputerStatus = useCallback(async () => {
    setComputerPermissionRecheckPending(true);
    try {
      const status = await refreshComputerPermissionStatus('recheck', {
        fresh: true,
        bypassCache: true,
      });
      if (!status.installed || !isComputerPermissionReady(status)) {
        log.debug(
          'computer permission recheck found missing permissions',
          getComputerPermissionLogSummary(status),
        );
      }
    } catch (err) {
      log.warn('computer.status refresh failed', err);
      toast.error(t('settings.computerUse.directControl.toast.toggleFailed'));
    } finally {
      setComputerPermissionRecheckPending(false);
    }
  }, [refreshComputerPermissionStatus, t]);

  const computerAccessibilityGranted = isComputerAccessibilityPermissionReady(computerStatus);
  const computerScreenRecordingGranted = isComputerScreenRecordingPermissionReady(computerStatus);
  const computerAccessibilityPending = computerPermissionPending && !computerAccessibilityGranted;
  const computerScreenRecordingPending =
    computerPermissionPending && computerAccessibilityGranted && !computerScreenRecordingGranted;
  const computerReady = computerStatus?.installed && isComputerPermissionReady(computerStatus);
  const computerSwitchChecked = getComputerPermissionSwitchChecked(
    computerEnabled ?? false,
    computerTogglePending,
    computerEnableIntentRef.current,
  );
  const computerSwitchDisabled =
    computerEnabled === null ||
    computerStatus === null ||
    computerTogglePending ||
    computerInstallPending ||
    computerPermissionPending;

  const configuredDefaultAndroidDevice =
    androidConfig?.value.defaultDeviceSerial ??
    androidStatus?.configured_default_device_serial ??
    null;
  const androidDevices = androidStatus?.devices ?? [];
  const selectedAndroidDevice = configuredDefaultAndroidDevice
    ? androidDevices.find((device) => device.device_serial === configuredDefaultAndroidDevice)
    : undefined;
  const androidDeviceTriggerLabel = configuredDefaultAndroidDevice
    ? androidDeviceLabel(selectedAndroidDevice) || configuredDefaultAndroidDevice
    : t('settings.computerUse.android.device.auto');
  const hasStaleConfiguredAndroidDevice = Boolean(
    configuredDefaultAndroidDevice &&
    !androidDevices.some((device) => device.device_serial === configuredDefaultAndroidDevice),
  );
  const androidDeviceStatusText =
    androidEnabled === false && !androidStatus
      ? t('settings.computerUse.android.status.disabled')
      : describeAndroidDeviceStatus(androidStatus, t);
  const androidConnectionGuideKind = getAndroidConnectionGuideKind(androidStatus);
  const androidAdbSource =
    androidStatus?.adb_path_source ?? androidStatus?.adb_preparation?.source ?? null;
  const androidAdbSourceText = androidPreparePending
    ? t('settings.computerUse.android.adb.preparing')
    : androidStatus?.adb_available && androidStatus.adb_path
      ? t('settings.computerUse.android.adb.ready', {
          source: t(androidSourceLabelKey(androidAdbSource)),
        })
      : androidStatus?.adb_preparation?.error
        ? t('settings.computerUse.android.adb.prepareFailed', {
            message: androidStatus.adb_preparation.error,
          })
        : t('settings.computerUse.android.adb.auto');
  const androidAdbPersistedOverride = androidConfig?.value.adbPathOverride?.trim() ?? '';
  const androidAdbActivePath =
    androidStatus?.adb_path ?? androidStatus?.adb_preparation?.path ?? '';
  const androidAdbBaselinePath = androidAdbPersistedOverride || androidAdbActivePath;
  const androidAdbPathTrimmed = androidAdbPathDraft.trim();
  const androidAdbPathDirty =
    androidAdbPathEdited && androidAdbPathTrimmed !== androidAdbBaselinePath.trim();
  const androidAdbPathCanSave = androidAdbPathDirty && androidAdbPathTrimmed.length > 0;
  const androidAdbPathBusy = androidAdbPathPending || androidPreparePending;

  return (
    <SettingsSection
      variant="page"
      title={t(computerUseSettings.computerUse.sectionKey)}
      description={t('settings.computerUse.description')}
    >
      <SettingsSection>
        <SettingsCard id="automation-browser">
          <SettingsRow
            lead={
              <span
                className={cn(
                  'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                  'bg-[var(--settings-input-bg)]',
                )}
              >
                <Globe size={16} className="text-[var(--settings-section-title)]" />
              </span>
            }
            title={
              <span id={computerUseSettings.browserTitle.targetId}>
                {t(computerUseSettings.browserTitle.titleKey)}
              </span>
            }
            hint={t(computerUseSettings.browserTitle.descriptionKey)}
            trailing={
              <Switch data-setting-id={computerUseSettings.browserTitle.id}
                checked={browserEnabled ?? false}
                disabled={browserEnabled === null || togglePending}
                onCheckedChange={handleToggleBrowser}
                aria-label={t('settings.computerUse.browser.toggleAria')}
              />
            }
          />
          <ConfigurationReadStatus
            label={t(computerUseSettings.browserTitle.titleKey)}
            status={browserRead.status}
            retry={browserRead.retry}
          />
          <ConfigurationReadStatus
            label={t('settings.computerUse.browserBackend.title')}
            status={backendRead.status}
            retry={backendRead.retry}
          />
          {browserBackendKind !== null ? (
            <BrowserBackendSubsection
              active={browserBackendKind}
              pending={browserBackendPending || browserBackendRecovering}
              recovering={browserBackendRecovering}
              health={browserBackendHealth}
              onSelect={(kind) => void handleSelectBackend(kind)}
              onRecover={() => void handleRecoverBrowserBackend()}
              userBrowserPluginState={
                userBrowserPlugin === null
                  ? 'not-installed'
                  : userBrowserPlugin.enabled
                    ? 'enabled'
                    : 'disabled'
              }
              userBrowserPluginSupportsControl={userBrowserPlugin?.manifest.browserExtension?.pageControl === true}
              userBrowserSetupBusy={userBrowserSetupBusy}
              onSetUpUserBrowser={() => void handleSetUpUserBrowser()}
            />
          ) : null}
          {!isHostClientMode && browserBackendKind === 'external' && typeof window.electronAPI.browserBackend?.pickCustomBrowser === 'function' ? (
            <SettingsRow
              id={computerUseSettings.customBrowser.targetId}
              wrap
              title={t(computerUseSettings.customBrowser.titleKey)}
              hint={(
                <>
                  {t(computerUseSettings.customBrowser.descriptionKey)}
                  {customBrowser?.executablePath && (
                    <span className="mt-1 block [overflow-wrap:anywhere]" dir="ltr">{customBrowser.executablePath}</span>
                  )}
                </>
              )}
              trailing={(
                <div className="flex flex-wrap items-center gap-2">
                  <DefaultOverrideControls
                    isCustomized={Boolean(customBrowser)}
                    label={t('settings.computerUse.customBrowser.reset')}
                    disabled={browserBackendPending || useRealProfilePending}
                    onReset={() => void handleCustomBrowserChange(true)}
                  />
                  <Button variant="secondary" size="sm" compact type="button"
                    data-setting-id={computerUseSettings.customBrowser.id}
                    disabled={browserBackendPending || useRealProfilePending}
                    onClick={() => void handleCustomBrowserChange(false)}
                  >
                    {t('settings.computerUse.customBrowser.choose')}
                  </Button>
                </div>
              )}
            />
          ) : null}
          {browserBackendKind === 'external' && !customBrowser ? (
            <BrowserRealProfileSubsection
              enabled={useRealProfile}
              pending={useRealProfilePending || browserBackendPending}
              onToggle={(next) => void handleToggleRealProfile(next)}
            />
          ) : null}
          {browserBackendKind === 'external' ? (
            <ConfigurationReadStatus
              label={t('settings.computerUse.configurationRead.browserDetection')}
              status={availabilityRead.status}
              retry={availabilityRead.retry}
            />
          ) : null}
          {browserBackendKind === 'external' && availability !== null ? (
            <SettingsBlock className="flex flex-wrap items-center justify-between gap-3">
              <p className={cn('min-w-0', SETTINGS_HINT)}>
                {availability.detected
                  ? availability.snapPackaged
                    ? t('settings.computerUse.browser.snapDetected', {
                        browser: (availability.browserKind ?? 'chromium').replace(/^./, (c) => c.toUpperCase()),
                      })
                    : customBrowser
                      ? t('settings.computerUse.customBrowser.isolated')
                      : t('settings.computerUse.browser.detected', {
                          browser: (availability.browserKind ?? 'chromium').replace(/^./, (c) => c.toUpperCase()),
                        })
                  : t(customBrowser ? 'settings.computerUse.customBrowser.invalid' : 'settings.computerUse.browser.notDetected')}
              </p>
              {availability.detected && !availability.snapPackaged ? (
                <Button data-setting-id={computerUseSettings.browserTitle.id}
                  variant="secondary"
                  size="sm"
                  className="px-3"
                  type="button"
                  disabled={browserBackendPending}
                  onClick={handleOpenForLogin}
                >
                  <LogIn size={12} className="shrink-0" />
                  {t('settings.computerUse.browser.openForLogin')}
                </Button>
              ) : availability.detected && availability.snapPackaged ? (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    data-settings-search-action="Switch browser backend to the built-in sidebar browser when the resolved Linux external browser is Snap-packaged"
                    variant="secondary"
                    size="sm"
                    className="px-3"
                    type="button"
                    disabled={browserBackendPending || browserBackendRecovering}
                    onClick={() => void handleSelectBackend('rsb-webview')}
                  >
                    {t('settings.computerUse.browser.switchToSidebarBrowser')}
                  </Button>
                  <Button
                    data-settings-search-action="Open Chrome download page to install a native non-Snap external browser on Linux"
                    variant="secondary"
                    size="sm"
                    className="px-3"
                    type="button"
                    onClick={handleDownload}
                  >
                    <Download size={12} className="shrink-0" />
                    {t('settings.computerUse.browser.download')}
                  </Button>
                </div>
              ) : !customBrowser ? (
                <Button data-setting-id={computerUseSettings.browserTitle.id}
                  variant="secondary"
                  size="sm"
                  className="px-3"
                  type="button"
                  onClick={handleDownload}
                >
                  <Download size={12} className="shrink-0" />
                  {t('settings.computerUse.browser.download')}
                </Button>
              ) : null}
            </SettingsBlock>
          ) : null}
        </SettingsCard>

        {browserBackendKind === 'external' && availability?.detected && !availability.snapPackaged ? (
          <p className={SETTINGS_HINT}>
            {t('settings.computerUse.browser.openForLoginHint')}
          </p>
        ) : null}
        <p className={SETTINGS_HINT}>
          {workingDir ? t('settings.computerUse.browser.toggleHint') : (
            <>
              {t('settings.computerUse.browser.userDefaultScopeHint')}{' '}
              {t('settings.computerUse.browser.userDefaultToggleHint')}
            </>
          )}
        </p>
      </SettingsSection>

      <SettingsSection>
        <SettingsCard id="automation-computer">
          <SettingsRow
            lead={
              <span
                className={cn(
                  'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                  'bg-[var(--settings-input-bg)]',
                )}
              >
                <MonitorCog size={16} className="text-[var(--settings-section-title)]" />
              </span>
            }
            title={
              <span id={computerUseSettings.directControlTitle.targetId}>
                {t(computerUseSettings.directControlTitle.titleKey)}
              </span>
            }
            hint={t(computerUseSettings.directControlTitle.descriptionKey)}
            trailing={
              <Switch data-setting-id={computerUseSettings.directControlTitle.id}
                checked={computerSwitchChecked}
                disabled={computerSwitchDisabled}
                onCheckedChange={handleToggleComputer}
                aria-label={t('settings.computerUse.directControl.toggleAria')}
              />
            }
          />
          <ConfigurationReadStatus
            label={t(computerUseSettings.directControlTitle.titleKey)}
            status={computerRead.status}
            retry={computerRead.retry}
          />
          {computerStatus === null ? (
            <SettingsBlock
              role="status"
              className="flex items-center gap-2 text-12 text-[var(--settings-section-desc)]"
            >
              <Spinner size={12} />
              {t('settings.computerUse.directControl.update.readingVersion')}
            </SettingsBlock>
          ) : (
            <>
              {window.electronAPI.platform === 'darwin' ? (
                <SettingsField
                  title={(
                    <span id={computerUseSettings.directControlPermissionsTitle.targetId}>
                      {t(computerUseSettings.directControlPermissionsTitle.titleKey)}
                    </span>
                  )}
                  action={computerInstallPending || computerPermissionPending ? (
                    <span className="inline-flex items-center gap-1.5 text-12 text-[var(--settings-section-desc)]">
                      <Spinner size={12} />
                      {t(computerInstallPending
                        ? 'settings.computerUse.directControl.installing'
                        : modernPermissions
                          ? 'settings.computerUse.directControl.permissionGuide.waiting'
                          : 'settings.computerUse.directControl.authorizing')}
                    </span>
                  ) : (
                    <Button data-setting-id={computerUseSettings.directControlPermissionsTitle.id}
                      variant="secondary"
                      size="sm"
                      className="px-2.5"
                      loading={computerPermissionRecheckPending}
                      type="button"
                      onClick={() => void handleRecheckComputerStatus()}
                      disabled={computerPermissionRecheckPending}
                    >
                      <RefreshCw size={12} className="shrink-0" />
                      {t('settings.computerUse.directControl.permissions.recheck')}
                    </Button>
                  )}
                >
                  {modernPermissions && !computerAccessibilityGranted && (
                    <p className={`${SETTINGS_HINT} whitespace-pre-line`}>{t('macControlPermission.review', { app: 'CuaDriver' })}</p>
                  )}
                  <div
                    id={computerUseSettings.directControlPermissionsAccessibilityLabel.targetId}
                    className="grid gap-2.5 sm:grid-cols-2"
                  >
                    <ComputerPermissionRow
                      label={t(modernPermissions ? 'macControlPermission.pane' : computerUseSettings.directControlPermissionsAccessibilityLabel.titleKey)}
                      iconSrc={accessibilityPermissionIcon}
                      granted={computerAccessibilityGranted}
                      pending={computerAccessibilityPending}
                      disabled={!computerStatus.installed && computerPermissionPending}
                      actionLabel={
                        computerAccessibilityGranted
                          ? t('settings.computerUse.directControl.permissions.granted')
                          : t('settings.computerUse.directControl.permissions.grant')
                      }
                      onAction={() =>
                        void (computerStatus.installed
                          ? handleOpenComputerPermission(
                              MAC_ACCESSIBILITY_SETTINGS_URL,
                              computerAccessibilityGranted,
                            )
                          : handleToggleComputer(true))
                      }
                    />
                    <div id={computerUseSettings.directControlPermissionsScreenRecordingLabel.targetId}>
                      <ComputerPermissionRow
                        label={t(
                          computerUseSettings.directControlPermissionsScreenRecordingLabel.titleKey,
                        )}
                        iconSrc={screenRecordingPermissionIcon}
                        granted={computerScreenRecordingGranted}
                        pending={computerScreenRecordingPending}
                        disabled={!computerStatus.installed && computerPermissionPending}
                        actionLabel={
                          computerScreenRecordingGranted
                            ? t('settings.computerUse.directControl.permissions.granted')
                            : t('settings.computerUse.directControl.permissions.grant')
                        }
                        onAction={() =>
                          void (computerStatus.installed
                            ? handleOpenComputerPermission(
                                MAC_SCREEN_RECORDING_SETTINGS_URL,
                                computerScreenRecordingGranted,
                              )
                            : handleToggleComputer(true))
                        }
                      />
                    </div>
                  </div>
                </SettingsField>
              ) : null}

              <SettingsBlock>
                <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="text-11 text-[var(--settings-section-desc)]">
                      {computerStatus.installed
                        ? t('settings.computerUse.directControl.status.version', {
                            version: computerStatus.version ?? 'cua-driver',
                          })
                        : t('settings.computerUse.directControl.notDetected')}
                    </span>
                    {window.electronAPI.platform !== 'darwin' && computerInstallPending ? (
                      <>
                        <span
                          aria-hidden="true"
                          className="text-11 text-[var(--settings-theme-card-border)]"
                        >
                          ·
                        </span>
                        <span className="inline-flex items-center gap-1.5 text-11 text-[var(--settings-section-desc)]">
                          <Spinner size={12} />
                          {t('settings.computerUse.directControl.installing')}
                        </span>
                      </>
                    ) : null}
                    {computerStatus.installed ? (
                      <>
                        {!driverUpdate?.updateAvailable ||
                        driverCheckPending ||
                        driverUpdatePending ||
                        driverCheckFailed ? (
                          <>
                            <span
                              aria-hidden="true"
                              className="text-11 text-[var(--settings-theme-card-border)]"
                            >
                              ·
                            </span>
                            <span
                              role="status"
                              className="text-11 text-[var(--settings-section-desc)]"
                            >
                              {driverCheckPending
                                ? t('settings.computerUse.directControl.update.checking')
                                : driverUpdatePending
                                  ? driverUpdateProgress?.phase === 'installing'
                                    ? t('settings.computerUse.directControl.update.installing')
                                    : t('settings.computerUse.directControl.update.updating')
                                  : driverCheckRateLimited
                                    ? t('settings.computerUse.directControl.update.rateLimited')
                                    : driverCheckFailed
                                      ? t('settings.computerUse.directControl.update.checkFailed')
                                      : driverUpdate
                                        ? driverUpdate.autoUpdated &&
                                          driverUpdate.autoUpdated.version === driverUpdate.currentVersion
                                          ? t('settings.computerUse.directControl.update.autoUpdated', {
                                              version: driverUpdate.autoUpdated.version,
                                            })
                                          : t('settings.computerUse.directControl.update.upToDate')
                                        : t('settings.computerUse.directControl.update.notChecked')}
                            </span>
                          </>
                        ) : null}
                        {driverUpdate?.checkedAt && !driverUpdatePending ? (
                          <span className="text-11 text-[var(--settings-section-desc)]">
                            {t('settings.computerUse.directControl.update.lastChecked', {
                              time: new Date(driverUpdate.checkedAt).toLocaleString(i18n?.language, {
                                month: 'short',
                                day: 'numeric',
                                hour: '2-digit',
                                minute: '2-digit',
                              }),
                            })}
                          </span>
                        ) : null}
                      </>
                    ) : null}
                    {computerStatus.installed &&
                    driverUpdate?.updateAvailable &&
                    driverUpdate.latestVersion &&
                    !driverUpdatePending ? (
                      <>
                        <span
                          aria-hidden="true"
                          className="text-11 text-[var(--settings-theme-card-border)]"
                        >
                          ·
                        </span>
                        <span className="text-11 text-[var(--settings-section-desc)]">
                          {t(
                            driverCheckFailed
                              ? 'settings.computerUse.directControl.update.previouslyAvailable'
                              : 'settings.computerUse.directControl.update.available',
                            {
                              version: driverUpdate.latestVersion,
                            },
                          )}
                        </span>
                        <Button data-settings-search-action="Retry, inspect or install the selected computer-control dependency"
                          variant="secondary"
                          size="sm"
                          className="px-2.5"
                          type="button"
                          onClick={() => void handleUpdateDriver()}
                          disabled={driverCheckPending || computerInstallPending}
                        >
                          <Download size={12} className="shrink-0" />
                          {t('settings.computerUse.directControl.update.action')}
                        </Button>
                      </>
                    ) : null}
                    {computerStatus.installed ? (
                      <Button data-settings-search-action="Retry, inspect or install the selected computer-control dependency"
                        variant="secondary"
                        size="sm"
                        className="px-2.5"
                        type="button"
                        loading={driverCheckPending}
                        disabled={driverCheckPending || driverUpdatePending || computerInstallPending}
                        onClick={() => void refreshDriverUpdateCheck(true)}
                      >
                        <RefreshCw size={12} className="shrink-0" />
                        {driverCheckFailed
                          ? t('settings.computerUse.directControl.update.retry')
                          : t('settings.computerUse.directControl.update.check')}
                      </Button>
                    ) : null}
                  </div>
                  <button data-settings-search-action="Retry, inspect or install the selected computer-control dependency"
                    type="button"
                    onClick={() => setComputerDetailsOpen((open) => !open)}
                    aria-expanded={computerDetailsOpen}
                    className={cn(
                      'inline-flex h-6 shrink-0 items-center gap-1 rounded-full px-1.5',
                      'text-11 font-medium text-[var(--settings-section-desc)]',
                      'transition-colors hover:bg-[var(--settings-input-bg)] hover:text-[var(--settings-section-title)]',
                      'focus:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    )}
                  >
                    {computerDetailsOpen
                      ? t('settings.computerUse.directControl.permissions.hideDetails')
                      : t('settings.computerUse.directControl.permissions.moreDetails')}
                    <ChevronDown
                      size={12}
                      className={cn(
                        'transition-transform duration-200',
                        computerDetailsOpen && 'rotate-180',
                      )}
                    />
                  </button>
                </div>
                {driverUpdatePending &&
                driverUpdateProgress?.phase !== 'done' &&
                driverUpdateProgress?.download ? (
                  <div className="mt-3">
                    <DownloadMeter label="cua-driver" progress={driverUpdateProgress.download} />
                  </div>
                ) : null}
              </SettingsBlock>

              {computerDetailsOpen ? (
                <SettingsBlock className="flex flex-col gap-3">
                  <div className="flex flex-col gap-2">
                    <p className={SETTINGS_HINT}>
                      {t('settings.computerUse.directControl.driverInfo')}
                    </p>
                    {window.electronAPI.platform === 'darwin' ? (
                      <p className={SETTINGS_HINT}>
                        {computerReady
                          ? t('settings.computerUse.directControl.permissions.runtimeConfirmations')
                          : t('settings.computerUse.directControl.permissions.macosHint')}
                      </p>
                    ) : null}
                  </div>
                  <div>
                    <Button data-settings-search-action="Retry, inspect or install the selected computer-control dependency"
                      variant="secondary"
                      size="sm"
                      className="px-3"
                      type="button"
                      onClick={handleOpenCuaProject}
                    >
                      <ExternalLink size={12} className="shrink-0" />
                      {t('settings.computerUse.directControl.openSourceProject')}
                    </Button>
                  </div>
                </SettingsBlock>
              ) : null}
            </>
          )}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection>
        <SettingsCard id="automation-android">
          <AndroidAutomationHeader
            checked={androidEnabled ?? false}
            disabled={androidEnabled === null || androidTogglePending}
            onChange={handleToggleAndroid}
          />
          <SettingsRow
            wrap
            title={t('settings.computerUse.android.device.title')}
            hint={androidDeviceStatusText}
            trailing={
              <div className="flex flex-wrap items-center gap-2">
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <button data-setting-id={computerUseSettings.androidTitle.id}
                      type="button"
                      disabled={androidDevicePending || !androidStatus}
                      className={cn(ACTION_BUTTON_CLASS, 'max-w-[260px] px-2.5')}
                      aria-label={t('settings.computerUse.android.device.ariaLabel')}
                      title={configuredDefaultAndroidDevice ?? undefined}
                    >
                      <Smartphone size={12} className="shrink-0" />
                      <span className="truncate">{androidDeviceTriggerLabel}</span>
                      <ChevronDown size={12} className="shrink-0 opacity-60" />
                    </button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="min-w-[260px] max-w-[360px]">
                    <DropdownMenuItem
                      onClick={() => void handleSelectAndroidDevice(ANDROID_AUTO_DEVICE_VALUE)}
                      className="flex items-start gap-2"
                    >
                      <Check
                        size={14}
                        className={cn(
                          'mt-0.5 shrink-0',
                          !configuredDefaultAndroidDevice ? 'opacity-100' : 'opacity-0',
                        )}
                      />
                      <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="truncate">
                          {t('settings.computerUse.android.device.auto')}
                        </span>
                        <span className="truncate text-12 leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                          {t('settings.computerUse.android.device.autoHint')}
                        </span>
                      </div>
                    </DropdownMenuItem>
                    {hasStaleConfiguredAndroidDevice ? (
                      <DropdownMenuItem
                        onClick={() =>
                          void handleSelectAndroidDevice(configuredDefaultAndroidDevice ?? '')
                        }
                        className="flex items-start gap-2"
                      >
                        <Check size={14} className="mt-0.5 shrink-0 opacity-100" />
                        <div className="flex min-w-0 flex-col gap-0.5">
                          <span className="truncate">{configuredDefaultAndroidDevice}</span>
                          <span className="truncate text-12 leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                            {t('settings.computerUse.android.device.unavailable')}
                          </span>
                        </div>
                      </DropdownMenuItem>
                    ) : null}
                    {androidDevices.length === 0 ? (
                      <div className="px-2 py-2 text-12 text-[var(--settings-section-desc)]">
                        {t('settings.computerUse.android.device.none')}
                      </div>
                    ) : (
                      androidDevices.map((device) => {
                        const selected = configuredDefaultAndroidDevice === device.device_serial;
                        const ready = device.state === 'device';
                        return (
                          <DropdownMenuItem
                            key={device.device_serial}
                            disabled={!ready}
                            onClick={() => void handleSelectAndroidDevice(device.device_serial)}
                            className="flex items-start gap-2"
                          >
                            <Check
                              size={14}
                              className={cn('mt-0.5 shrink-0', selected ? 'opacity-100' : 'opacity-0')}
                            />
                            <div className="flex min-w-0 flex-col gap-0.5">
                              <span className="truncate">{androidDeviceLabel(device)}</span>
                              <span className="truncate text-12 leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                                {ready
                                  ? t('settings.computerUse.android.device.ready')
                                  : t('settings.computerUse.android.device.state', {
                                      state: device.state,
                                    })}
                              </span>
                            </div>
                          </DropdownMenuItem>
                        );
                      })
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
                <Button data-settings-search-action="Retry, inspect or install the selected computer-control dependency"
                  variant="secondary"
                  size="sm"
                  className="px-3"
                  loading={androidStatusPending}
                  type="button"
                  onClick={() => void handleRefreshAndroidStatus()}
                  disabled={androidStatusPending}
                >
                  <RefreshCw size={12} className="shrink-0" />
                  {t('settings.computerUse.android.refresh')}
                </Button>
              </div>
            }
          />
          {androidConnectionGuideKind ? (
            <SettingsBlock>
              <div className="rounded-xl bg-[var(--settings-input-bg)] px-3 py-3">
                <p className="text-12 font-medium leading-[1.5] text-[var(--settings-section-title)]">
                  {t(
                    `settings.computerUse.android.connectionGuide.${androidConnectionGuideKind}.title`,
                  )}
                </p>
                {androidConnectionGuideKind === 'connect' ? (
                  <>
                    <p className="mt-1.5 text-12 leading-[1.5] text-[var(--settings-section-desc)]">
                      {t('settings.computerUse.android.connectionGuide.connect.adbNote')}
                    </p>
                    <ol className="mt-2 list-decimal space-y-1 pl-4 text-12 leading-[1.5] text-[var(--settings-section-desc)]">
                      {[1, 2, 3, 4].map((step) => (
                        <li key={step}>
                          {t(`settings.computerUse.android.connectionGuide.connect.step${step}`)}
                        </li>
                      ))}
                    </ol>
                  </>
                ) : (
                  <p className="mt-1.5 text-12 leading-[1.5] text-[var(--settings-section-desc)]">
                    {t(
                      `settings.computerUse.android.connectionGuide.${androidConnectionGuideKind}.body`,
                    )}
                  </p>
                )}
              </div>
            </SettingsBlock>
          ) : null}
          <SettingsRow
            wrap
            title={
              <span id={computerUseSettings.androidAdbTitle.targetId}>
                {t(computerUseSettings.androidAdbTitle.titleKey)}
              </span>
            }
            hint={<span className="break-all">{androidAdbSourceText}</span>}
            trailing={
              <div className="flex min-w-[240px] flex-1 flex-wrap items-center justify-end gap-2">
                <input data-setting-id={computerUseSettings.androidAdbTitle.id}
                  value={androidAdbPathDraft}
                  onChange={(event) => {
                    setAndroidAdbPathDraft(event.target.value);
                    setAndroidAdbPathEdited(true);
                  }}
                  disabled={androidAdbPathBusy}
                  placeholder={t('settings.computerUse.android.adb.placeholder')}
                  aria-label={t('settings.computerUse.android.adb.pathAria')}
                  className={cn(
                    'h-8 min-w-[220px] flex-1 rounded-full px-3 text-12 outline-none',
                    'border border-[var(--settings-input-border)]',
                    'bg-[var(--settings-input-bg)] text-[var(--settings-input-text)]',
                    'placeholder:text-[var(--settings-input-placeholder)]',
                    'focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                    'disabled:opacity-50',
                  )}
                />
                <Button data-setting-id={computerUseSettings.androidAdbTitle.id}
                  variant="secondary"
                  size="sm"
                  className="px-3"
                  type="button"
                  onClick={() => void handleSaveAndroidAdbPath()}
                  disabled={!androidAdbPathCanSave || androidAdbPathBusy}
                >
                  {t('settings.computerUse.android.adb.save')}
                </Button>
                <ResetGroupButton data-setting-id={computerUseSettings.androidAdbTitle.id}
                  onClick={() => void handleUseDefaultAndroidAdbPath()}
                  disabled={androidAdbPathBusy}
                  label={t('settings.computerUse.android.adb.useDefault')}
                />
              </div>
            }
          />
        </SettingsCard>

        <p className={SETTINGS_HINT}>
          {t('settings.computerUse.android.toggleHint')}
        </p>
      </SettingsSection>
    </SettingsSection>
  );
}

export function BrowserAutomationHeader({
  checked,
  disabled,
  onChange,
  reset,
  headingStatus,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
  reset?: DefaultOverrideReset;
  headingStatus?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      lead={
        <span
          className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
            'bg-[var(--settings-input-bg)]',
          )}
        >
          <Globe size={16} className="text-[var(--settings-section-title)]" />
        </span>
      }
      title={
        <span id={computerUseSettings.browserTitle.targetId}>
          {t(computerUseSettings.browserTitle.titleKey)}
        </span>
      }
      hint={t(computerUseSettings.browserTitle.descriptionKey)}
      trailing={headingStatus ?? withDefaultOverride(
        <Switch data-setting-id={computerUseSettings.browserTitle.id}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onChange}
          aria-label={t('settings.computerUse.browser.toggleAria')}
        />,
        reset,
      )}
    />
  );
}

export function ComputerAutomationHeader({
  checked,
  disabled,
  onChange,
  reset,
  headingStatus,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
  reset?: DefaultOverrideReset;
  headingStatus?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      lead={
        <span
          className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
            'bg-[var(--settings-input-bg)]',
          )}
        >
          <MonitorCog size={16} className="text-[var(--settings-section-title)]" />
        </span>
      }
      title={
        <span id={computerUseSettings.directControlTitle.targetId}>
          {t(computerUseSettings.directControlTitle.titleKey)}
        </span>
      }
      hint={t(computerUseSettings.directControlTitle.descriptionKey)}
      trailing={headingStatus ?? withDefaultOverride(
        <Switch data-setting-id={computerUseSettings.directControlTitle.id}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onChange}
          aria-label={t('settings.computerUse.directControl.toggleAria')}
        />,
        reset,
      )}
    />
  );
}

export function AndroidAutomationHeader({
  checked,
  disabled,
  onChange,
  reset,
  headingStatus,
}: {
  checked: boolean;
  disabled: boolean;
  onChange: (next: boolean) => void;
  reset?: DefaultOverrideReset;
  headingStatus?: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <SettingsRow
      lead={
        <span
          className={cn(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
            'bg-[var(--settings-input-bg)]',
          )}
        >
          <Smartphone size={16} className="text-[var(--settings-section-title)]" />
        </span>
      }
      title={
        <span id={computerUseSettings.androidTitle.targetId}>
          {t(computerUseSettings.androidTitle.titleKey)}
        </span>
      }
      hint={t(computerUseSettings.androidTitle.descriptionKey)}
      trailing={headingStatus ?? withDefaultOverride(
        <Switch data-setting-id={computerUseSettings.androidTitle.id}
          checked={checked}
          disabled={disabled}
          onCheckedChange={onChange}
          aria-label={t('settings.computerUse.android.toggleAria')}
        />,
        reset,
      )}
    />
  );
}

export function ComputerUseSectionHeader() {
  const { t } = useTranslation();
  return (
    <SettingsPageHeader
      title={t(computerUseSettings.computerUse.sectionKey)}
      description={t('settings.computerUse.description')}
    />
  );
}
