import { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';

import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles/cjk-webfont.css';

import '@/i18n';
import './themes/colors';
import './styles/globals.css';

import { TopLevelErrorBoundary } from './components/error/TopLevelErrorBoundary';
import { SidebarWindowLayout } from './components/layout/SidebarWindowLayout';
import { SidebarTabWindowLayout } from './components/layout/SidebarTabWindowLayout';
import { isSidebarTabWindow } from './lib/sidebarTabWindow';
import { AuthProvider } from './contexts/AuthContext';
import { ConfirmDialogProvider } from './components/ui/confirm-dialog-provider';
import { Tooltip } from './components/ui/tooltip';
import { applyFontSettings, getInitialAppearanceSettings } from './hooks/useFontSettings';
import { installAppearancePresenter, presentAppearance } from './appearance/AppearancePresenter';
import { LocaleProvider, bootstrapInitialLocale } from './hooks/useLocale';
import { followLocalThemeChanges, followThemeSelectionChanges, getInitialThemeVariant } from './hooks/useTheme';
import { WallpaperSettingsProvider } from './hooks/useWallpaperSettings';
import { bootstrapLocalThemesSync } from './themes/local-themes';
import { themeService } from './themes/theme-service';
import { installHiddenAnimationGate } from './lib/hiddenAnimationGate';
const PluginModelPickerHost = lazy(() =>
  import('./cindy-brain/PluginModelPickerHost').then((module) => ({
    default: module.PluginModelPickerHost,
  })),
);
import { MainConfirmationHost } from './components/MainConfirmationHost';

document.documentElement.dataset.platform = window.electronAPI.platform;
installHiddenAnimationGate();
bootstrapLocalThemesSync();
themeService.applyTheme(getInitialThemeVariant().theme);
const disposeLocalThemeChanges = followLocalThemeChanges();
const disposeThemeSelectionChanges = followThemeSelectionChanges();
import.meta.hot?.dispose(() => {
  disposeLocalThemeChanges();
  disposeThemeSelectionChanges();
});
const initialAppearance = getInitialAppearanceSettings();
applyFontSettings(initialAppearance);
const disposeAppearancePresenter = installAppearancePresenter(applyFontSettings, false, initialAppearance);
import.meta.hot?.dispose(disposeAppearancePresenter);
bootstrapInitialLocale();

const rootElement = document.getElementById('root');
if (!rootElement) throw new Error('Missing #root element');
const appMount = document.createElement('div');
appMount.style.cssText = 'width:100%;height:100%;';
rootElement.replaceChildren(appMount);

createRoot(appMount).render(
  <TopLevelErrorBoundary>
    <LocaleProvider>
      <ConfirmDialogProvider>
        <AuthProvider enableSessionExpiredPrompt={false}>
          <Tooltip.Provider>
            <WallpaperSettingsProvider desktopBackground={false} onAppearanceChange={presentAppearance}>
              {isSidebarTabWindow() ? <SidebarTabWindowLayout /> : <SidebarWindowLayout />}
              <Suspense fallback={null}>
                <PluginModelPickerHost bootstrapCatalog />
              </Suspense>
              <MainConfirmationHost />
            </WallpaperSettingsProvider>
          </Tooltip.Provider>
        </AuthProvider>
      </ConfirmDialogProvider>
    </LocaleProvider>
  </TopLevelErrorBoundary>,
);
