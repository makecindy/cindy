import { i18nReady } from './i18n';

const urlParams = new URLSearchParams(window.location.search);
const isCatMini = urlParams.get('catMini') === '1';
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

function selectRenderer() {
  if (isCatMini) return () => import('./cat-mini-entry');
  if (isVoiceInputOverlayView) return () => import('./voice-input-overlay-entry');
  if (isCloudLoginWindow) return () => import('./cloud-login-entry');
  if (isRecordingPreview) return () => import('./recording-preview-entry');
  if (isRemoteDesktopViewer) return () => import('./remote-desktop-viewer-entry');
  if (isDeviceTerminal) return () => import('./device-terminal-entry');
  if (isResourceUsageWindow) return () => import('./resource-usage-entry');
  if (isSidebarWindow) return () => import('./sidebar-window-entry');
  if (isRegionScreenshot) return () => import('./region-screenshot-entry');
  if (isRegionScreenshotEditor) return () => import('./region-screenshot-entry');
  if (isRegionScreenshotPin) return () => import('./region-screenshot-pin-entry');
  if (isQuotaTray) return () => import('./quota-tray-entry');
  return () => import('./main-entry');
}

void i18nReady
  .then(selectRenderer())
  .catch((error: unknown) => {
    window.electronAPI?.logToMain?.(
      'error',
      'renderer/entry',
      `renderer entry load failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
