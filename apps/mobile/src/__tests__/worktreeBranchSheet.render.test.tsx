// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorktreeBranchSheet, type WorktreeBranchSheetProps } from '@/session/WorktreeBranchSheet';

const native = vi.hoisted(() => ({
  window: { width: 1280, height: 900 },
  translate: vi.fn((key: string, _values?: unknown) => key),
  renderText: vi.fn(),
  styles: {},
  finish: undefined as undefined | ((result: { finished: boolean }) => void),
}));
vi.mock('react-native', () => {
  const View = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    View, KeyboardAvoidingView: View,
    Pressable: ({ children, disabled, onPress, testID }: {
      children?: ReactNode; disabled?: boolean; onPress?: () => void; testID?: string;
    }) => <button data-testid={testID} disabled={disabled} onClick={onPress}>{children}</button>,
    Modal: ({ visible, children }: { visible: boolean; children: ReactNode }) => visible ? children : null,
    Platform: { OS: 'android' },
    Dimensions: { get: () => ({ width: 1280, height: 900 }) },
    useWindowDimensions: () => native.window,
    StyleSheet: { absoluteFill: {} },
    Easing: { bezier: () => 0 },
    Animated: {
      View,
      Value: class { interpolate() { return 0; } },
      timing: () => ({ start: (finish: typeof native.finish) => { native.finish = finish; } }),
    },
  };
});
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock('@/session/NativeBottomSheet', () => ({ NativeBottomSheet: () => null }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => false }));
vi.mock('@/theme', () => ({ useThemedStyles: () => native.styles, useTheme: () => ({ colors: {} }), iconSize: {}, iconStroke: {} }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => {
    native.renderText(children);
    return children;
  },
}));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: () => null }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: ({ children }: { children: ReactNode }) => children }));
vi.mock('lucide-react-native', () => ({ Check: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: native.translate }) }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  useAdaptiveWindow: () => ({ ...native.window, regions: [], barEdge: 'none', insets: { top: 0, bottom: 0, left: 0, right: 0 } }),
  PaneViewportProvider: ({ children }: { children: ReactNode }) => children,
  FloatingSheetContext: { Provider: ({ children }: { children: ReactNode }) => children },
}));
vi.mock('@/platform/gestureHandler', () => ({ GestureHandlerRootView: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  native.finish = undefined;
  native.translate.mockClear();
  native.renderText.mockClear();
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));

function branchPicker() {
  const closed = vi.fn();
  const originalSelect = vi.fn();
  const branches = ['main', 'busy', 'available'];
  const checkout: WorktreeBranchSheetProps['checkout'] = {
    busy: false,
    status: {
      current: 'main', head: 'abc', files: [], fingerprint: 'fp', sessions: [],
      occupied: ['busy'], carryAllowed: true, stashes: [],
    },
    refresh: vi.fn(), pick: vi.fn(), confirmSwitch: vi.fn(), closeDialog: vi.fn(),
    undo: vi.fn(), restoreStash: vi.fn(), dismissNotice: vi.fn(), usedWorktree: vi.fn(),
  };
  const draw = (visible: boolean, width: number, height: number, select = originalSelect, activeBranch = 'main') => {
    native.window = { width, height };
    act(() => root.render(<WorktreeBranchSheet
      visible={visible} heights={{ half: height / 2, full: height }} snap="half" bottomInset={0}
      branches={branches} activeBranch={activeBranch} remoteDefaultBranch="refs/remotes/origin/busy"
      checkout={checkout} worktreeEnabled={false} loading={false} failed={false}
      sync={{ busy: false, disabled: true, unsupported: true, details: '', hint: '', refresh: vi.fn(), sync: vi.fn() }}
      onSelectBranch={select} onClose={vi.fn()} onClosed={closed} onSnapChange={vi.fn()} onRetryBranches={vi.fn()}
    />));
  };
  const options = () => Array.from(host.querySelectorAll<HTMLButtonElement>('[data-testid="newSession.worktreeBranchSheet.option"]'));
  return { closed, draw, options, originalSelect };
}

it('keeps worktree rows through Android dismissal but skips their labels on closed tablet resizes', () => {
  const { draw, closed, options } = branchPicker();
  draw(true, 1280, 900);
  expect(host.textContent).toContain('origin/busy');
  expect(host.textContent).toContain('available');
  draw(false, 1280, 900);
  expect(host.textContent).toContain('available');
  expect(closed).not.toHaveBeenCalled();
  act(() => native.finish?.({ finished: true }));
  expect(closed).toHaveBeenCalledOnce();
  expect(host.textContent).toBe('');
  native.translate.mockClear();
  draw(false, 960, 560);
  draw(false, 1100, 720);
  expect(native.translate).not.toHaveBeenCalledWith('session.checkout.errors.occupied', expect.anything());
  draw(true, 1100, 720);
  expect(native.translate).toHaveBeenCalledWith('session.checkout.errors.occupied', { branch: 'busy' });
  expect(native.translate).toHaveBeenCalledWith('session.checkout.errors.occupied', { branch: 'origin/busy' });
  expect(options().map(option => option.disabled)).toEqual([true, false, true, false]);
});

it('reuses unchanged branch labels while resizing but selects through the latest callback', () => {
  const { draw, options, originalSelect } = branchPicker();
  const latestSelect = vi.fn();
  draw(true, 1280, 900);
  expect(native.renderText).toHaveBeenCalledWith('available');
  native.renderText.mockClear();
  draw(true, 960, 560, latestSelect);
  expect(native.renderText).not.toHaveBeenCalledWith('available');
  act(() => options()[3].click());
  expect(latestSelect).toHaveBeenCalledExactlyOnceWith('available');
  expect(originalSelect).not.toHaveBeenCalled();
  draw(true, 960, 560, latestSelect, 'busy');
  expect(options()[2].disabled).toBe(false);
  expect(options()[2].textContent).toBe('busy');
});
