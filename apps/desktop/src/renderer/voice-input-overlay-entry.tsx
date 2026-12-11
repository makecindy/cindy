import { createRoot } from 'react-dom/client';

import '@fontsource-variable/inter';
import './styles/cjk-webfont.css';

import '@/i18n';
import './themes/colors';
import './styles/globals.css';

import { LocaleProvider } from './hooks/useLocale';
import { getInitialThemeVariant, needsSavedLocalThemes, ThemeProvider } from './hooks/useTheme';
import { applyFontSettings, getInitialFontSettings } from './hooks/useFontSettings';
import { ConfirmDialogProvider } from './components/ui/confirm-dialog-provider';
import { installHiddenAnimationGate } from './lib/hiddenAnimationGate';
import { installMotionPreferenceRuntime } from './lib/motionPreference';
import { bootstrapLocalThemesSync } from './themes/local-themes';
import { installAppearancePresenter, presentTheme } from './appearance/AppearancePresenter';

const disposeHiddenAnimationGate = installHiddenAnimationGate();
const disposeMotionPreference = installMotionPreferenceRuntime();

const view = new URLSearchParams(window.location.search).get('view');
const isVoiceInputOverlay = view === 'voice-input-overlay';
const isVoiceInputDictionaryToast = view === 'voice-input-dictionary-toast';

document.documentElement.dataset.platform = window.electronAPI.platform;
document.documentElement.dataset.windowBackdropMaterial =
  window.electronAPI.windowBackdropMaterial ?? 'none';
if (window.electronAPI.gpuFallback) {
  document.documentElement.dataset.gpuFallback = 'true';
}
document.documentElement.dataset.voiceInputOverlay = 'true';

const disposeWindowBackdropMaterialChanged =
  window.electronAPI.onWindowBackdropMaterialChanged?.((material) => {
    document.documentElement.dataset.windowBackdropMaterial = material;
  }) ?? (() => {});
import.meta.hot?.dispose(() => {
  disposeWindowBackdropMaterialChanged();
  disposeMotionPreference();
  disposeHiddenAnimationGate();
});

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Missing #root element');
}
const root = createRoot(rootElement);

void (async () => {
  if (needsSavedLocalThemes()) await window.electronAPI.localThemes.whenReady?.();
  bootstrapLocalThemesSync();
  presentTheme(getInitialThemeVariant().theme, false);
  applyFontSettings(getInitialFontSettings());

  const disposeAppearancePresenter = installAppearancePresenter(applyFontSettings, true);
  import.meta.hot?.dispose(disposeAppearancePresenter);

  if (isVoiceInputDictionaryToast) {
    const { VoiceInputDictionaryToast } = await import('./voice-input/VoiceInputDictionaryToast');
    root.render(
      <ThemeProvider syncWindowVibrancy={false}>
        <LocaleProvider>
          <VoiceInputDictionaryToast />
        </LocaleProvider>
      </ThemeProvider>,
    );
    return;
  }

  if (isVoiceInputOverlay) {
    const { VoiceInputOverlay } = await import('./voice-input/VoiceInputOverlay');
    root.render(
      <ThemeProvider syncWindowVibrancy={false}>
        <LocaleProvider>
          <ConfirmDialogProvider>
            <VoiceInputOverlay />
          </ConfirmDialogProvider>
        </LocaleProvider>
      </ThemeProvider>,
    );
  }
})();
