// @vitest-environment jsdom
import { createElement, type CSSProperties, type ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PaneViewportProvider } from '@/platform/AdaptiveWindowContext';
import { modalLayout } from '@/platform/modalLayout';
import type { WindowGeometry } from '@/platform/windowGeometry';
import { WorktreeBranchSheet, type WorktreeBranchSheetProps } from '@/session/WorktreeBranchSheet';
import en from '@/i18n/locales/en/session.json';
import zh from '@/i18n/locales/zh-CN/session.json';
import fr from '@/i18n/locales/fr/session.json';

const fixture = vi.hoisted(() => ({
  platform: 'android',
  language: 'en' as 'en' | 'zh' | 'fr',
  folded: true,
  fontScale: 1,
}));

function geometry(): WindowGeometry {
  return {
    width: 720,
    height: 360,
    insets: { top: 0, right: 0, bottom: 0, left: 0 },
    regularWidth: true,
    regularHeight: false,
    barEdge: 'none',
    regions: fixture.folded ? [{ kind: 'division', x: 420, y: 0, width: 20, height: 360 }] : [],
    reservedRegionsSupported: true,
  };
}

const labels = { en: en.new, zh: zh.new, fr: fr.new };

type PressStyle = CSSProperties & { paddingHorizontal?: number; paddingVertical?: number };
type NativeProps = {
  accessibilityLabel?: string;
  accessibilityRole?: string;
  accessibilityState?: { checked?: boolean; selected?: boolean };
  disabled?: boolean;
  onPress?: () => void;
  style?: unknown;
  children?: ReactNode;
  testID?: string;
};

function flattenStyle(style: unknown): PressStyle {
  if (Array.isArray(style)) return Object.assign({}, ...style.map(flattenStyle));
  if (typeof style === 'function') return flattenStyle(style({ pressed: false }));
  return style && typeof style === 'object' ? (style as PressStyle) : {};
}

function nativeElement(tag: 'button' | 'div', props: NativeProps) {
  const { paddingHorizontal, paddingVertical, ...style } = flattenStyle(props.style);
  return createElement(tag, {
    'aria-label': props.accessibilityLabel,
    'aria-checked': props.accessibilityState?.checked,
    'aria-selected': props.accessibilityState?.selected,
    role: props.accessibilityRole,
    disabled: props.disabled,
    onClick: props.onPress,
    'data-testid': props.testID,
    style: {
      paddingLeft: paddingHorizontal, paddingRight: paddingHorizontal,
      paddingTop: paddingVertical, paddingBottom: paddingVertical,
      ...style,
    },
  }, props.children);
}

vi.mock('react-native', () => ({
  Platform: { get OS() { return fixture.platform; } },
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  Dimensions: {
    get: () => ({ width: 720, height: 360, scale: 2, fontScale: fixture.fontScale }),
    addEventListener: () => ({ remove: () => {} }),
  },
  View: (props: NativeProps) => nativeElement('div', props),
  Pressable: (props: NativeProps) => nativeElement('button', props),
  ActivityIndicator: () => null,
}));
vi.mock('@expo/ui/community/segmented-control', () => ({ default: () => null }));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaInsetsContext: {} }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => labels[fixture.language][key.split('.').at(-1) as keyof typeof en.new] ?? key }),
}));
vi.mock('lucide-react-native', () => ({
  AlertTriangle: () => null, Check: () => null, ChevronLeft: () => null, GitBranch: () => null,
  Info: () => null, RefreshCw: () => null, RotateCcw: () => null, Search: () => null, X: () => null,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, numberOfLines }: { children: ReactNode; numberOfLines?: number }) =>
    createElement('span', { 'data-lines': numberOfLines }, children),
  TextInput: () => null,
}));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: () => null }));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: () => {} }));
vi.mock('@/platform/haptics', () => ({ playHaptic: () => {} }));
vi.mock('@/session/useMobileCheckout', () => ({ formatMobileCheckoutError: () => '' }));
vi.mock('@/theme', async () => ({
  ...(await vi.importActual<typeof import('@/theme/tokens')>('@/theme/tokens')),
  useTheme: () => ({ mode: 'light', colors: {} }),
  useThemedStyles: (make: (colors: Record<string, string>) => unknown) => make({}),
}));
vi.mock('@/session/SheetModal', () => ({
  SheetModal: ({ children }: { children: ReactNode }) =>
    <PaneViewportProvider value={modalLayout(geometry()).region}>{children}</PaneViewportProvider>,
}));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: ({ children }: { children: ReactNode }) => children }));

const noop = () => {};
const noopAsync = async () => {};
const props: WorktreeBranchSheetProps = {
  visible: true,
  onClose: noop,
  heights: { half: 320, full: 560 },
  snap: 'half',
  onSnapChange: noop,
  bottomInset: 0,
  worktreeEnabled: true,
  activeBranch: 'main',
  branches: ['main', 'other'],
  loading: false,
  failed: false,
  sync: { busy: false, disabled: false, unsupported: true, details: '', hint: '', refresh: noopAsync, sync: noopAsync },
  checkout: {
    busy: false, refresh: async () => undefined, pick: noopAsync, confirmSwitch: noopAsync,
    closeDialog: noop, undo: noopAsync, restoreStash: noopAsync, dismissNotice: noop, usedWorktree: noop,
  },
  onRetryBranches: noop,
  onSelectBranch: noop,
};

afterEach(() => {
  cleanup();
  Object.assign(fixture, { language: 'en', folded: true, platform: 'android', fontScale: 1 });
});

it.each([
  ['en', 1], ['en', 1.2], ['zh', 1], ['zh', 1.2], ['fr', 1], ['fr', 1.2],
] as const)('keeps both Android creation modes readable in the actual fold pane: %s at font scale %s', (language, scale) => {
  fixture.language = language;
  fixture.fontScale = scale;
  const onChange = vi.fn();
  const mode = { onDemand: true, disabled: false, hint: 'fixture hint', onChange };
  const view = render(<WorktreeBranchSheet {...props} creationMode={mode} />);
  expect(modalLayout(geometry()).region.width).toBe(240);
  const track = screen.getByTestId('newSession.worktreeMode');
  expect(track.style.flexDirection).toBe('column');
  expect(track.getAttribute('role')).toBe('radiogroup');
  const demand = within(track).getByRole('radio', { name: labels[language].isolateOnDemand });
  const immediate = within(track).getByRole('radio', { name: labels[language].isolateNow });
  expect(demand.style.minHeight).toBe('44px');
  expect(demand.querySelector('[data-lines]')).toBeNull();
  expect(immediate.querySelector('[data-lines]')).toBeNull();
  expect(demand.getAttribute('aria-checked')).toBe('true');

  fireEvent.click(immediate);
  expect(onChange).toHaveBeenCalledTimes(1);
  expect(onChange).toHaveBeenCalledWith(false);
  const immediateMode = { ...mode, onDemand: false };
  fixture.folded = false;
  view.rerender(<WorktreeBranchSheet {...props} creationMode={immediateMode} />);
  expect(track.style.flexDirection).toBe('row');
  expect(screen.getByTestId('newSession.worktreeImmediate')).toBe(immediate);
  expect(immediate.getAttribute('aria-checked')).toBe('true');
  fireEvent.click(immediate);
  expect(onChange).toHaveBeenCalledTimes(1);

  fixture.folded = true;
  view.rerender(<WorktreeBranchSheet {...props} creationMode={{ ...immediateMode, disabled: true }} />);
  expect(track.style.flexDirection).toBe('column');
  expect((demand as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(demand);
  expect(onChange).toHaveBeenCalledTimes(1);
});

it('keeps the existing non-Android selector and the branch-only view', () => {
  fixture.platform = 'web';
  const view = render(<WorktreeBranchSheet {...props} creationMode={{ onDemand: true, disabled: false, hint: '', onChange: noop }} />);
  const track = screen.getByRole('tablist');
  expect(within(track).getByRole('tab', { name: en.new.isolateNow })).toBeTruthy();
  view.rerender(<WorktreeBranchSheet {...props} />);
  expect(screen.queryByTestId('newSession.worktreeMode')).toBeNull();
  expect(screen.getByRole('button', { name: 'other' })).toBeTruthy();
});
