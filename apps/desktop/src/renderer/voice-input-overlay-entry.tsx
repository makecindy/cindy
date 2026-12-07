/**
 * 全局语音输入浮窗与词典学习提示 toast 的独立轻量渲染入口。
 *
 * 与主应用共用同一个受信任 HTML/origin，但绕过 main-entry.tsx 的完整主应用模块图
 * （不再加载 App、authService、TapDB、诊断探针、RSB 桥接、主窗设置同步与等宽字体）。
 * 浮窗保留预热以保证快捷键首次唤起响应速度，同时尽量压低常驻进程内存占用。
 */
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
import { bootstrapLocalThemesSync } from './themes/local-themes';
import { installAppearancePresenter, presentTheme } from './appearance/AppearancePresenter';

// 浮窗建窗时 backgroundThrottling:false 以保住麦克风回调调度，隐藏期必须靠动画闸门
// 配合 main 的 window-hidden-change 广播冻结 mic 波形等 infinite 装饰动画。
const disposeHiddenAnimationGate = installHiddenAnimationGate();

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
