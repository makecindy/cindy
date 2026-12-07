// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ nativeHeaders: [] as Array<{ title: string; hasBack: boolean; hasRight: boolean }> }));

vi.mock('react-native', async () => {
  const { createElement: el } = await import('react');
  return {
    StyleSheet: { create: (styles: unknown) => styles },
    View: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
    ScrollView: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children),
  };
});
vi.mock('react-native-safe-area-context', async () => {
  const { createElement: el } = await import('react');
  return { SafeAreaView: ({ children, testID }: any) => el('div', { 'data-testid': testID }, children) };
});
vi.mock('@/components/AppText', async () => {
  const { createElement: el } = await import('react');
  return { Text: ({ children, testID }: any) => el('span', { 'data-testid': testID }, children) };
});
vi.mock('@/platform/chrome', () => ({
  SimpleStackHeader: ({ title, onBack, right }: any) => {
    h.nativeHeaders.push({ title, hasBack: Boolean(onBack), hasRight: Boolean(right) });
    return null;
  },
  simpleScrollInsetProps: {},
  simpleScrollScreenSafeAreaEdges: () => [],
}));
vi.mock('@/platform/chrome/NativeChromeBackButton', async () => {
  const { createElement: el } = await import('react');
  return { NativeChromeBackButton: ({ testID, onPress }: any) => el('button', { 'data-testid': testID, onClick: onPress }) };
});
vi.mock('@/session/SettingsGroupRows', () => ({ SettingsCardFill: { Provider: ({ children }: any) => children } }));
vi.mock('@/session/SessionHeaderNativeControls', () => ({ SessionHeaderNativeBlur: () => null }));
vi.mock('@/session/useOptionalHeaderHeight', () => ({ useOptionalHeaderHeight: () => 0 }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {}, mode: 'light' }), useThemedStyles: (fn: any) => fn({}) }));
vi.mock('@/theme/WallpaperBackdrop', async () => {
  const { createElement: el } = await import('react');
  return { WallpaperBackdrop: () => el('div', { 'data-testid': 'wallpaper' }) };
});
vi.mock('@/theme/wallpaper', () => ({ useAppWallpaper: () => ({ selected: 'none' }), wallpaperRaisedFill: () => undefined }));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/voice-call/mobileVoiceCallStore', () => ({ useMobileVoiceFloatingTopInset: () => 0 }));
vi.mock('expo-router', () => ({ useRouter: () => ({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

import { SettingsPaneProvider, SettingsSubpage } from '@/settings/SettingsSubpage';

let root: Root;
let host: HTMLDivElement;
const byTestID = (id: string) => host.querySelector(`[data-testid="${id}"]`);

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.nativeHeaders = [];
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const page = (
  <SettingsSubpage headerRight={<i data-testid="refresh" />} testID="settings.voice" title="Voice">
    <p data-testid="body" />
  </SettingsSubpage>
);

describe('SettingsSubpage', () => {
  it('renders a full page with the native header and its own wallpaper', () => {
    act(() => root.render(page));
    expect(h.nativeHeaders).toEqual([{ title: 'Voice', hasBack: true, hasRight: true }]);
    expect(byTestID('settings.voice.screen')).not.toBeNull();
    expect(byTestID('wallpaper')).not.toBeNull();
    expect(byTestID('settings.voice.scroll')?.querySelector('[data-testid="body"]')).not.toBeNull();
  });

  it('renders as the wide-window detail column without touching the native header', () => {
    act(() => root.render(<SettingsPaneProvider value>{page}</SettingsPaneProvider>));
    // The split screen owns navigation and wallpaper; the column only draws its title row.
    expect(h.nativeHeaders).toEqual([]);
    expect(byTestID('wallpaper')).toBeNull();
    expect(byTestID('settings.pane.back')).toBeNull();
    expect(byTestID('settings.voice.title')?.textContent).toBe('Voice');
    expect(byTestID('refresh')).not.toBeNull();
    expect(byTestID('settings.voice.scroll')?.querySelector('[data-testid="body"]')).not.toBeNull();
  });
});
