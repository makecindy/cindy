import { createRoot } from 'react-dom/client';

import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles/cjk-webfont.css';

import '@/i18n';
import './themes/colors';

import { captureRouteError } from './components/error/routeCrashDiagnostics';
import { TopLevelErrorBoundary } from './components/error/TopLevelErrorBoundary';
import { initTapdb } from './analytics/tapdbClient';
import { createAuthService } from './lib/authService';
import { createLogger } from './lib/logger';
import { installScrollbarAutoHide } from './lib/scrollbarAutoHide';
import { installIpcErrorToastText } from './lib/ipcErrorToastText';
import { installUnsentWorkResponder } from './lib/unsentWork';
import { installRendererMemorySampleResponder } from './lib/rendererMemorySample';
import { installNetworkFileKeyTransferFilter } from './lib/networkFileKeyTransfer';
import { bootstrapMemorySettingsFromMain } from './lib/memorySettingsStore';
import {
  getVoiceInputSettings,
  migrateLegacyVoiceInputRendererStorage,
  syncVoiceInputGlobalShortcut,
} from './hooks/useVoiceInputSettings';
import { LocaleProvider } from './hooks/useLocale';
import {
  getInitialThemeVariant,
  ThemeProvider,
} from './hooks/useTheme';
import { applyFontSettings, getInitialFontSettings } from './hooks/useFontSettings';
import { ConfirmDialogProvider } from './components/ui/confirm-dialog-provider';
import { bootstrapChatEmbeddingFromMain } from './lib/chatEmbeddingStore';
import { bootstrapGitSafetySettingsFromMain } from './lib/gitSafetySettingsStore';
import { bootstrapLspModeFromMain } from './lib/lspModeStore';
import { bootstrapSilentEncryptedRetryFromMain } from './lib/silentEncryptedRetryStore';
import { initRsbBrowserBridge } from './features/right-sidebar/lib/rsbBrowserBridge';
import { isSecondaryWindow } from './lib/secondaryWindow';
import {
  installForegroundRecoveryDiagnostics,
  installPerformanceTimelineCleanupInterval,
} from './lib/foregroundRecoveryDiagnostics';
import { installRenderLoopWatchdog } from './lib/renderLoopWatchdog';
import { installStructuredDiagnosticsCapture } from './lib/structuredDiagnostics';
import { installHiddenAnimationGate } from './lib/hiddenAnimationGate';
import { installPowerSavingMotion } from './lib/powerSavingMotion';
import { installInteractionJankProbe } from './lib/interactionJankProbe';
import { installSwallowActivationClick } from './lib/swallowActivationClick';
import { installEarlyKeyDownCapture } from './lib/earlyKeyDownCapture';
import { getSwallowActivationClickEnabled } from './hooks/useSwallowActivationClickSettings';
import { bootstrapLocalThemesSync } from './themes/local-themes';
import { installAppearancePresenter, presentTheme } from './appearance/AppearancePresenter';
import './styles/globals.css';
import './styles/sortable.css';

const disposeEarlyKeyDownCapture = installEarlyKeyDownCapture();
installScrollbarAutoHide();
installIpcErrorToastText();
const disposeUnsentWorkResponder = installUnsentWorkResponder();
import.meta.hot?.dispose(disposeUnsentWorkResponder);
const disposeRendererMemorySampleResponder = isSecondaryWindow()
  ? () => {}
  : installRendererMemorySampleResponder();
import.meta.hot?.dispose(disposeRendererMemorySampleResponder);
const disposeNetworkFileKeyTransferFilter = installNetworkFileKeyTransferFilter();
import.meta.hot?.dispose(disposeNetworkFileKeyTransferFilter);
const disposeForegroundRecoveryDiagnostics = installForegroundRecoveryDiagnostics();
const disposeRenderLoopWatchdog = installRenderLoopWatchdog();
const disposeHiddenAnimationGate = installHiddenAnimationGate();
import.meta.hot?.dispose(installPowerSavingMotion(window.electronAPI?.agentPowerNotice));
const disposeStructuredDiagnosticsCapture = installStructuredDiagnosticsCapture();
import.meta.hot?.dispose(disposeStructuredDiagnosticsCapture);

if (!isSecondaryWindow()) {
  migrateLegacyVoiceInputRendererStorage();
  void syncVoiceInputGlobalShortcut(getVoiceInputSettings().shortcut);
}
void bootstrapSilentEncryptedRetryFromMain();
void bootstrapChatEmbeddingFromMain();
void bootstrapLspModeFromMain();

const view = new URLSearchParams(window.location.search).get('view');
const isComputerPermissionGuide = view === 'computer-permission-guide';
const isComputerPermissionBackdrop = view === 'computer-permission-backdrop';
const isComputerPermissionView = isComputerPermissionGuide || isComputerPermissionBackdrop;
document.documentElement.dataset.platform = window.electronAPI.platform;
document.documentElement.dataset.windowBackdropMaterial =
  window.electronAPI.windowBackdropMaterial ?? 'none';
if (window.electronAPI.gpuFallback) {
  document.documentElement.dataset.gpuFallback = 'true';
}
const disposeWindowBackdropMaterialChanged =
  window.electronAPI.onWindowBackdropMaterialChanged?.((material) => {
    document.documentElement.dataset.windowBackdropMaterial = material;
  }) ?? (() => {});
import.meta.hot?.dispose(disposeWindowBackdropMaterialChanged);
if (isComputerPermissionView) {
  document.documentElement.dataset.computerPermissionOverlay = 'true';
}

const disposeSwallowActivationClick =
  !isComputerPermissionView
    ? installSwallowActivationClick({
        window,
        platform: window.electronAPI?.platform ?? '',
        performanceNow: (): number => performance.now(),
        isEnabled: getSwallowActivationClickEnabled,
      })
    : (): void => {};

if (import.meta.env.DEV) {
  const disposePerformanceTimelineCleanupInterval = installPerformanceTimelineCleanupInterval();
  const disposeInteractionJankProbe = installInteractionJankProbe();
  import.meta.hot?.dispose(() => {
    disposeForegroundRecoveryDiagnostics();
    disposeRenderLoopWatchdog();
    disposeHiddenAnimationGate();
    disposeEarlyKeyDownCapture();
    disposePerformanceTimelineCleanupInterval();
    disposeSwallowActivationClick();
    disposeInteractionJankProbe();
  });
}

bootstrapLocalThemesSync();
presentTheme(getInitialThemeVariant().theme, false);
applyFontSettings(getInitialFontSettings());

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Missing #root element');
}
const appMount = document.createElement('div');
appMount.style.cssText = 'width:100%;height:100%;';
rootElement.replaceChildren(appMount);
const root = createRoot(appMount, { onCaughtError: captureRouteError });

void (async () => {
  const disposeAppearancePresenter = installAppearancePresenter(applyFontSettings,
    isComputerPermissionView);
  import.meta.hot?.dispose(disposeAppearancePresenter);
  if (isComputerPermissionBackdrop) {
    const { ComputerPermissionBackdrop } = await import(
      './components/settings/ComputerPermissionGuideWindow'
    );
    root.render(
      <ThemeProvider syncWindowVibrancy={false}>
        <ComputerPermissionBackdrop />
      </ThemeProvider>,
    );
    return;
  }

  if (isComputerPermissionGuide) {
    const { ComputerPermissionGuideWindow } = await import(
      './components/settings/ComputerPermissionGuideWindow'
    );
    root.render(
      <ThemeProvider syncWindowVibrancy={false}>
        <LocaleProvider>
          <ComputerPermissionGuideWindow />
        </LocaleProvider>
      </ThemeProvider>,
    );
    return;
  }

  if (!isSecondaryWindow()) {
    const disposeRsbBrowserBridge = initRsbBrowserBridge();
    import.meta.hot?.dispose(disposeRsbBrowserBridge);
  }

  const auth = createAuthService();
  void auth.initialize().catch((error: unknown) => {
    createLogger('auth-service').error('auth prewarm failed', error);
  });
  window.addEventListener('pagehide', () => auth.dispose(), { once: true });

  const appModulePromise = import('./App');

  if (isSecondaryWindow()) {
    void bootstrapMemorySettingsFromMain();
    void bootstrapGitSafetySettingsFromMain();
  } else {
    await Promise.all([
      bootstrapMemorySettingsFromMain(),
      bootstrapGitSafetySettingsFromMain(),
    ]);
    initTapdb(auth);
  }

  const { App } = await appModulePromise;
  root.render(
    <TopLevelErrorBoundary>
      <App />
    </TopLevelErrorBoundary>,
  );
})();
