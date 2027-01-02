// @vitest-environment jsdom
import React, { type ReactNode } from 'react';
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AndroidInstallState } from './androidInstallController';
import { NativeSheetContext } from '@/session/NativeSheetContext';
import { AndroidUpdateSheet } from './AndroidUpdateSheet';

const state = vi.hoisted(() => ({
  viewport: { width: 240, height: 640 },
  footerHeight: 168,
  snapshot: { phase: 'error', progress: null, target: null } as AndroidInstallState,
  close: vi.fn(), retry: vi.fn(), browser: vi.fn(),
}));

vi.mock('./androidInstaller', () => ({
  androidInstaller: { ...state, getSnapshot: () => state.snapshot, subscribe: () => () => {} },
}));
vi.mock('./mobileUpdateNoticeStore', () => ({
  registerAndroidUpdateSheetVisibilityReader: vi.fn(), mobileUpdateNoticeStore: { dismissAutoNotice: vi.fn() },
}));
vi.mock('@/config/env', () => ({ APP_BINARY_VERSION: '', ENDPOINT_MANIFEST_BASE_URL: '' }));
vi.mock('./mobileReleaseNotes', () => ({}));
vi.mock('./mobileReleaseNoticeStorage', () => ({}));
vi.mock('./MobileNoticeBody', () => ({ MobileNoticeBody: () => <span>notes</span> }));
vi.mock('./UpdateSheetHeader', () => ({ UpdateSheetHeader: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/platform/AdaptiveWindowContext', async () => ({
  FloatingSheetContext: (await import('react')).createContext(true), usePaneViewport: () => state.viewport,
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.darkColors }), useThemedStyles: (make: (colors: typeof tokens.darkColors) => unknown) => make(tokens.darkColors) };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('lucide-react-native', () => ({ CircleAlert: () => null, ShieldCheck: () => null }));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: vi.fn() }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('react-native', () => ({
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  ScrollView: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  View: ({ children, onLayout, style, testID }: {
    children?: ReactNode; onLayout?: (event: unknown) => void; style?: React.CSSProperties | React.CSSProperties[]; testID?: string;
  }) => {
    React.useLayoutEffect(() => {
      onLayout?.({ nativeEvent: { layout: { height: state.footerHeight } } });
    }, [onLayout]);
    const resolved = Array.isArray(style) ? Object.assign({}, ...style) : style;
    return <div data-testid={testID} style={{ flexWrap: resolved?.flexWrap }}>{children}</div>;
  },
  Pressable: ({ children, onPress, testID }: { children: ReactNode; onPress: () => void; testID: string }) => (
    <button data-testid={testID} onClick={onPress}>{children}</button>
  ),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.viewport.height = 640;
  state.footerHeight = 168;
});

describe('Android update sheet in a narrow floating pane', () => {
  it('allows the two update buttons to wrap and keeps them pinned when space permits', () => {
    const ui = render(<AndroidUpdateSheet />);
    const actions = ui.getByTestId('update.android.actions');
    expect(actions.style.flexWrap).toBe('wrap');
    expect(actions.closest('section')).toBeNull();
    expect(ui.getByTestId('update.android.cancel').textContent).toBe('update.later');
    expect(ui.getByTestId('update.android.retry').textContent).toBe('update.android.retry');
  });

  it('uses the measured action height at the same pane size', () => {
    state.viewport.height = 280;
    state.footerHeight = 116;
    const ui = render(<AndroidUpdateSheet />);
    const footer = () => ui.getByTestId('update.android.actions').closest('section');
    expect(footer()).toBeNull();
    state.footerHeight = 168;
    ui.rerender(<AndroidUpdateSheet />);
    expect(footer()).not.toBeNull();
  });

  it('leaves the native sheet footer pinned', () => {
    const ui = render(
      <NativeSheetContext.Provider value={{ height: 240, expand: vi.fn() }}>
        <AndroidUpdateSheet />
      </NativeSheetContext.Provider>,
    );
    const actions = ui.getByTestId('update.android.actions');
    expect(actions.closest('section')).toBeNull();
    expect(actions.style.flexWrap).toBe('');
  });

  it('moves all actions into the notes scroller only while the measured footer would crowd out the body', () => {
    const ui = render(<AndroidUpdateSheet />);
    const notes = ui.getByText('notes');
    const actions = () => ui.getByTestId('update.android.actions');
    state.viewport.height = 200;
    ui.rerender(<AndroidUpdateSheet />);
    const scroller = notes.closest('section');
    expect(scroller).not.toBeNull();
    expect(scroller?.contains(actions())).toBe(true);
    expect(scroller?.contains(ui.getByTestId('update.android.browser'))).toBe(true);
    for (const key of ['cancel', 'retry', 'browser']) fireEvent.click(ui.getByTestId('update.android.' + key));
    expect(state.close).toHaveBeenCalledTimes(1);
    expect(state.retry).toHaveBeenCalledTimes(1);
    expect(state.browser).toHaveBeenCalledTimes(1);
    state.viewport.height = 640;
    ui.rerender(<AndroidUpdateSheet />);
    expect(ui.getByText('notes')).toBe(notes);
    expect(actions().closest('section')).toBeNull();
  });
});
