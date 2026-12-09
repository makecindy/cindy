import { i18nReady } from './i18n';
import {
  installRendererErrorCapture,
  reportRendererUnknownError,
} from './lib/rendererErrorCapture';

const disposeRendererErrorCapture = installRendererErrorCapture();
import.meta.hot?.dispose(disposeRendererErrorCapture);

const urlParams = new URLSearchParams(window.location.search);
const view = urlParams.get('view');
const isVoiceInputOverlayView =
  view === 'voice-input-overlay' || view === 'voice-input-dictionary-toast';
const isCloudLoginWindow = urlParams.get('cloudLoginWindow') === '1';
const isRecordingPreview = urlParams.get('recordingPreview') === '1';
const isRemoteDesktopViewer = urlParams.get('remoteDesktopViewer') === '1';
const isDeviceTerminal = urlParams.get('deviceTerminal') === '1';
const isResourceUsageWindow = urlParams.get('resourceUsageWindow') === '1';
const isSidebarWindow = urlParams.get('sidebarWindow') === '1';
const isRegionScreenshot = urlParams.get('regionScreenshot') === '1';
const isRegionScreenshotEditor = urlParams.get('regionScreenshotEditor') === '1';
const isRegionScreenshotPin = urlParams.get('regionScreenshotPin') === '1';
const isQuotaTray = urlParams.get('quotaTray') === '1';

void i18nReady
  .then(() =>
    isVoiceInputOverlayView
      ? import('./voice-input-overlay-entry')
      : isCloudLoginWindow
      ? import('./cloud-login-entry')
      : isRecordingPreview
      ? import('./recording-preview-entry')
      : isRemoteDesktopViewer
      ? import('./remote-desktop-viewer-entry')
      : isDeviceTerminal
      ? import('./device-terminal-entry')
      : isResourceUsageWindow
      ? import('./resource-usage-entry')
      : isSidebarWindow
        ? import('./sidebar-window-entry')
        : isRegionScreenshot
          ? import('./region-screenshot-entry')
          : isRegionScreenshotEditor
            ? import('./region-screenshot-entry')
            : isRegionScreenshotPin
              ? import('./region-screenshot-pin-entry')
              : isQuotaTray
                ? import('./quota-tray-entry')
                : import('./main-entry'),
  )
  .catch((error: unknown) => {
    reportRendererUnknownError({
      code: 'RENDERER_ENTRY_LOAD_FAILED',
      severity: 'fatal',
      component: 'renderer/entry',
      error,
    });
    window.electronAPI?.logToMain?.(
      'error',
      'renderer/entry',
      `renderer entry load failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
