import { createRoot } from 'react-dom/client';

import '@fontsource-variable/inter';
import './styles/cjk-webfont.css';

import '@/i18n';
import './themes/colors';
import './styles/globals.css';

import { ScreenshotErrorBoundary } from './features/region-screenshot/ScreenshotErrorBoundary';
import { PinView } from './features/region-screenshot/PinView';
import { applyFontSettings, getInitialFontSettings } from './hooks/useFontSettings';
import { followLocalThemeChanges, getInitialThemeVariant } from './hooks/useTheme';
import { bootstrapLocalThemesSync } from './themes/local-themes';
import { themeService } from './themes/theme-service';
import { installMotionPreferenceRuntime } from './lib/motionPreference';

document.documentElement.dataset.platform = window.electronAPI.platform;
installMotionPreferenceRuntime();
bootstrapLocalThemesSync();
themeService.applyTheme(getInitialThemeVariant().theme);
followLocalThemeChanges();
applyFontSettings(getInitialFontSettings());

const rootElement = document.getElementById('root');
const bridge = window.regionScreenshotPin;
if (!rootElement || !bridge) throw new Error('Missing pin root or bridge');

createRoot(rootElement).render(
  <ScreenshotErrorBoundary onFailure={() => bridge.command('close')}>
    <PinView bridge={bridge} />
  </ScreenshotErrorBoundary>,
);
