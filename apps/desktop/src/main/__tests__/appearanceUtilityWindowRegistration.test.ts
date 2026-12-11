import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

function readMainSource(relativePath: string): string {
  return readFileSync(resolve(__dirname, '..', relativePath), 'utf8');
}

function expectBefore(source: string, registration: string, load: string): void {
  const registrationIndex = source.indexOf(registration);
  const loadIndex = source.indexOf(load, registrationIndex);
  expect(registrationIndex).toBeGreaterThanOrEqual(0);
  expect(loadIndex).toBeGreaterThan(registrationIndex);
}

describe('utility window appearance bootstrap registration', () => {
  it('detached sidebar roots install the common appearance consumer before rendering', () => {
    const source = readMainSource('../renderer/sidebar-window-entry.tsx');
    expectBefore(source, 'const disposeAppearancePresenter = installAppearancePresenter(', 'createRoot(rootElement).render(');
    expect(source).toContain('import.meta.hot?.dispose(disposeAppearancePresenter)');
    expect(source).toContain('installAppearancePresenter(applyFontSettings, false, initialAppearance)');
    expect(source).toContain('onAppearanceChange={presentAppearance}');
  });

  it('权限引导的 backdrop 与 guide 在加载 renderer 前登记只读权限', () => {
    const source = readMainSource('computer-permission-guide/window.ts');
    expectBefore(
      source,
      'markAppearanceSettingsReaderWindow(backdrop)',
      'loadPermissionView(backdrop',
    );
    expectBefore(source, 'markAppearanceSettingsReaderWindow(guide)', 'loadPermissionView(guide');
  });

  it('语音浮窗与词典 toast 在加载 renderer 前登记只读权限', () => {
    const source = readMainSource('voice-input/global.ts');
    expectBefore(source, 'markAppearanceSettingsReaderWindow(window)', 'window.loadURL(');
    const toastFactory = source.slice(source.indexOf('function createDictionaryToastWindow'));
    expectBefore(toastFactory, 'markAppearanceSettingsReaderWindow(window)', 'window.loadURL(');
  });

  it('utility renderer 分流前安装公共外观消费者并保留热更新清理', () => {
    const mainSource = readMainSource('../renderer/main-entry.tsx');
    for (const view of ['isComputerPermissionBackdrop', 'isComputerPermissionGuide']) {
      expectBefore(
        mainSource,
        'const disposeAppearancePresenter = installAppearancePresenter(applyFontSettings,',
        `if (${view})`,
      );
    }
    expect(mainSource).toContain('import.meta.hot?.dispose(disposeAppearancePresenter)');
    expect(mainSource.match(/<ThemeProvider syncWindowVibrancy=\{false\}>/g)).toHaveLength(2);

    const voiceOverlaySource = readMainSource('../renderer/voice-input-overlay-entry.tsx');
    for (const view of ['isVoiceInputDictionaryToast', 'isVoiceInputOverlay']) {
      expectBefore(
        voiceOverlaySource,
        'const disposeAppearancePresenter = installAppearancePresenter(applyFontSettings, true);',
        `if (${view})`,
      );
    }
    expect(voiceOverlaySource).toContain('import.meta.hot?.dispose(disposeAppearancePresenter)');
    expect(voiceOverlaySource.match(/<ThemeProvider syncWindowVibrancy=\{false\}>/g)).toHaveLength(2);
  });
});
