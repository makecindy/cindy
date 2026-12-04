import { createRoot } from 'react-dom/client';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles/cjk-webfont.css';
import '@/i18n';
import './themes/colors';
import './styles/globals.css';
import { getInitialThemeVariant, ThemeProvider } from './hooks/useTheme';
import { applyFontSettings, getInitialFontSettings } from './hooks/useFontSettings';
import { bootstrapLocalThemesSync } from './themes/local-themes';
import { themeService } from './themes/theme-service';
import { installHiddenAnimationGate } from './lib/hiddenAnimationGate';
import { DeviceTerminalWindow } from './features/device-terminal/DeviceTerminalWindow';
import { TopLevelErrorBoundary } from './components/error/TopLevelErrorBoundary';

document.documentElement.dataset.platform = window.electronAPI.platform;
installHiddenAnimationGate();
bootstrapLocalThemesSync();
themeService.applyTheme(getInitialThemeVariant().theme);
applyFontSettings(getInitialFontSettings());
const root = document.getElementById('root');
if (!root) throw new Error('Missing device terminal root');
createRoot(root).render(
  <TopLevelErrorBoundary>
    <ThemeProvider syncWindowVibrancy={false}>
      <DeviceTerminalWindow />
    </ThemeProvider>
  </TopLevelErrorBoundary>,
);
