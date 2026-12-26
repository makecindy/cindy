// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { NoticeExplainSheet } from '../session/NoticeExplainSheet';

const platform = vi.hoisted(() => ({ OS: 'android' }));
vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = ({ children, testID, onPress }: { children?: React.ReactNode; testID?: string; onPress?: () => void }) =>
    createElement(onPress ? 'button' : 'div', { 'data-testid': testID, onClick: onPress }, children);
  return { Platform: platform, Pressable: view, ScrollView: view, View: view, StyleSheet: { create: (s: unknown) => s } };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({ Info: () => null }));
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).View }));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: {} }));
vi.mock('@/theme', () => ({ useThemedStyles: () => ({}), useTheme: () => ({ colors: {} }) }));
vi.mock('@/theme/tokens', () => ({
  fontWeight: {}, iconSize: {}, iconStroke: {}, lineHeight: {}, radius: {}, spacing: { lg: 20 }, typeScale: {},
}));
vi.mock('../session/SheetModal', () => ({
  SheetModal: ({ visible, children }: { visible: boolean; children?: React.ReactNode }) => visible ? children : null,
}));

it.each(['android', 'ios'])('renders the dedicated Android explanation dismiss action only on Android (%s)', async os => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  platform.OS = os;
  const host = document.createElement('div');
  const root = createRoot(host);
  const onClose = vi.fn();
  const content = {
    title: 'Synthetic', summary: 'Short example', causesTitle: 'Possible reasons',
    actionsTitle: 'Actions', causes: ['A'], actions: ['B'],
  };
  try {
    await act(async () => root.render(<NoticeExplainSheet visible onClose={onClose} content={content} />));
    expect(host.textContent).toContain('Possible reasons');
    const button = host.querySelector<HTMLButtonElement>('[data-testid="notice-explain-details.close"]');
    if (os === 'ios') {
      expect(button).toBeNull();
      return;
    }
    expect(button?.textContent).toBe('shared.closePanel');
    await act(async () => button!.click());
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
  }
});
