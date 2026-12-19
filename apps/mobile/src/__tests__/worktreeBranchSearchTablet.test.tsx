// @vitest-environment jsdom
import type { PropsWithChildren, ReactNode } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WorktreeBranchSheet, type WorktreeBranchSheetProps } from '@/session/WorktreeBranchSheet';
import { WorktreeBranchSheet as IOSWorktreeBranchSheet } from '@/session/WorktreeBranchSheet.ios';

const display = vi.hoisted(() => ({
  platform: 'android',
  screen: { width: 1280, height: 800 },
  window: { width: 800, height: 290 },
}));
vi.mock('react-native', () => ({
  Platform: { get OS() { return display.platform; } },
  Dimensions: { get: (kind: 'screen' | 'window') => display[kind] },
  useWindowDimensions: () => display.window,
  PlatformColor: (name: string) => name,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  View: ({ children, testID }: PropsWithChildren<{ testID?: string }>) => <div data-testid={testID}>{children}</div>,
  Pressable: ({ children, testID, disabled, accessibilityLabel, onPress }: PropsWithChildren<{
    testID?: string; disabled?: boolean; accessibilityLabel?: string; onPress(): void;
  }>) => <button type="button" data-testid={testID} disabled={disabled} aria-label={accessibilityLabel} onClick={onPress}>{children}</button>,
  ActivityIndicator: () => <span role="progressbar" />,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: PropsWithChildren<{ testID?: string }>) => <span data-testid={testID}>{children}</span>,
  TextInput: ({ value, accessibilityLabel, onChangeText, onFocus, onBlur, testID }: {
    value: string; accessibilityLabel: string; onChangeText(value: string): void;
    onFocus?: () => void; onBlur?: () => void; testID: string;
  }) => <input value={value} aria-label={accessibilityLabel} data-testid={testID}
    onChange={event => onChangeText(event.currentTarget.value)} onFocus={onFocus} onBlur={onBlur} />,
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});
vi.mock('@/session/SheetModal', () => ({
  SheetModal: ({ visible, children, onRequestClose }: PropsWithChildren<{ visible: boolean; onRequestClose(): void }>) => visible
    ? <section aria-label="branch picker" data-viewport-height={display.window.height}>
      <button aria-label="system Back" onClick={onRequestClose} />{children}</section>
    : null,
}));
vi.mock('@/session/SheetSurface', () => ({
  SheetSurface: ({ children }: PropsWithChildren) => <div>{children}</div>,
}));
vi.mock('@/session/ComposerSheet', () => ({
  ComposerSheet: ({ children, visible, nativeHeader }: PropsWithChildren<{ visible: boolean; nativeHeader?: ReactNode }>) =>
    visible ? <section>{nativeHeader}{children}</section> : null,
}));
vi.mock('@/session/ComposerNativeSection', () => ({
  ComposerNativeSection: ({ children }: PropsWithChildren) => <section>{children}</section>,
}));
vi.mock('@/session/ComposerNativeRow', () => ({
  ComposerNativeRow: ({ title, testID, onPress }: { title: string; testID: string; onPress(): void }) =>
    <button data-testid={testID} onClick={onPress}>{title}</button>,
}));
vi.mock('@/session/composerSectionHeader', async () => {
  const { createContext } = await import('react');
  return { ComposerSectionSettingsHeader: createContext(false) };
});
vi.mock('@/components/NativeErrorNotice.ios', () => ({
  NativeErrorNotice: ({ message }: { message: string }) => <span role="alert">{message}</span>,
}));
vi.mock('@expo/ui/swift-ui', async () => {
  const { useMemo } = await import('react');
  const Box = ({ children }: PropsWithChildren) => <div>{children}</div>;
  const TextField = Object.assign(
    ({ placeholder, onTextChange, onFocusChange }: {
      placeholder: string; onTextChange(value: string): void; onFocusChange(value: boolean): void;
    }) => <input aria-label={placeholder} onChange={event => onTextChange(event.currentTarget.value)}
      onFocus={() => onFocusChange(true)} onBlur={() => onFocusChange(false)} />,
    { Placeholder: Box },
  );
  return { TextField, HStack: Box, VStack: Box, Text: Box, Spacer: Box, Image: () => null,
    Button: Box, ProgressView: () => <span role="progressbar" />,
    useNativeState: () => useMemo(() => ({ set: () => {} }), []) };
});
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  ...Object.fromEntries([
    'accessibilityLabel', 'autocorrectionDisabled', 'background', 'buttonBorderShape', 'buttonStyle',
    'contentShape', 'controlSize', 'disabled', 'fixedSize', 'font', 'foregroundStyle', 'frame',
    'lineLimit', 'listRowInsets', 'onSubmit', 'padding', 'submitLabel', 'textFieldStyle', 'textInputAutocapitalization',
  ].map(name => [name, () => ({})])),
  shapes: { roundedRectangle: () => ({}), rectangle: () => ({}) },
}));
vi.mock('@/session/useMobileCheckout', () => ({ formatMobileCheckoutError: () => '' }));
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: ({ message }: { message: string }) => <span role="alert">{message}</span> }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({
  AlertTriangle: 'i', Check: 'i', GitBranch: 'i', Info: 'i', RefreshCw: 'i', RotateCcw: 'i', Search: 'i', X: 'i',
}));

const branches = ['main', 'develop', 'docs', 'experiments', 'release/old', 'production', 'shared', 'training'];
const onSelectBranch = vi.fn();
const onRetryBranches = vi.fn();
const onClose = vi.fn();
const searchLabel = 'session.branchSync.searchPlaceholder';
const optionTestID = 'newSession.worktreeBranchSheet.option';

function sheet(overrides: Partial<WorktreeBranchSheetProps> = {}, Sheet = WorktreeBranchSheet) {
  return <Sheet visible onClose={onClose} heights={{ half: 180, full: 250 }} snap="full"
    onSnapChange={() => {}} bottomInset={16} worktreeEnabled={false} activeBranch="main" branches={branches}
    loading={false} failed={false} onRetryBranches={onRetryBranches} onSelectBranch={onSelectBranch}
    sync={{ busy: false, unsupported: true, disabled: false, details: '', hint: '', refresh: async () => {}, sync: async () => {} }}
    checkout={{ busy: false, refresh: async () => undefined, pick: async () => {}, confirmSwitch: async () => {},
      closeDialog: () => {}, undo: async () => {}, restoreStash: async () => {}, dismissNotice: () => {},
      usedWorktree: () => {} }}
    {...overrides} />;
}
beforeEach(() => {
  vi.clearAllMocks();
  display.platform = 'android';
  display.screen = { width: 1280, height: 800 };
  display.window = { width: 800, height: 290 };
});
afterEach(() => cleanup());

it('keeps the focused draft on a short Android tablet while a branch refresh fails and retries', () => {
  const view = render(sheet());
  const input = view.getByRole('textbox', { name: searchLabel }) as HTMLInputElement;
  act(() => input.focus());
  fireEvent.change(input, { target: { value: 'release/' } });
  expect(view.getAllByTestId(optionTestID)).toHaveLength(1);
  display.window = { width: 740, height: 240 };
  view.rerender(sheet({ loading: true, branches: [] }));
  expect(view.getByRole('textbox', { name: searchLabel })).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('release/');
  expect(view.queryAllByTestId(optionTestID)).toHaveLength(0);
  expect(view.getByText('session.new.worktreeBranchesLoading')).not.toBeNull();
  view.rerender(sheet({ failed: true, branches: [] }));
  expect(view.getByRole('textbox', { name: searchLabel })).toBe(input);
  fireEvent.click(view.getByRole('button', { name: 'session.new.worktreeBranchesRetry' }));
  expect(onRetryBranches).toHaveBeenCalledOnce();
  view.rerender(sheet({ loading: true, branches: [] }));
  fireEvent.change(input, { target: { value: 'release/new' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onSelectBranch).not.toHaveBeenCalled();
  view.rerender(sheet({ branches: ['main', 'release/new', 'release/unrelated'] }));
  expect(view.getByRole('textbox', { name: searchLabel })).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('release/new');
  expect(view.getAllByTestId(optionTestID)).toHaveLength(1);
  fireEvent.click(view.getByRole('button', { name: 'release/new' }));
  expect(onSelectBranch).toHaveBeenCalledExactlyOnceWith('release/new');
});

it('retains even an empty focused editor, then clears search state on dismissal and reopening', () => {
  const view = render(sheet());
  const input = view.getByRole('textbox', { name: searchLabel }) as HTMLInputElement;
  act(() => input.focus());
  view.rerender(sheet({ loading: true, branches: [] }));
  expect(view.getByRole('textbox', { name: searchLabel })).toBe(input);
  expect(document.activeElement).toBe(input);
  fireEvent.change(input, { target: { value: 'stale' } });
  fireEvent.click(view.getByRole('button', { name: 'system Back' }));
  expect(onClose).toHaveBeenCalledOnce();
  view.rerender(sheet({ visible: false, loading: true, branches: [] }));
  view.rerender(sheet({ loading: true, branches: [] }));
  expect(view.queryByRole('textbox', { name: searchLabel })).toBeNull();
  view.rerender(sheet());
  expect((view.getByRole('textbox', { name: searchLabel }) as HTMLInputElement).value).toBe('');
});

it('does not show an unused search field for the initial tablet load or a small branch list', () => {
  const view = render(sheet({ loading: true, branches: [] }));
  expect(view.queryByRole('textbox', { name: searchLabel })).toBeNull();
  view.rerender(sheet({ branches: ['main'] }));
  expect(view.queryByRole('textbox', { name: searchLabel })).toBeNull();
});

it('leaves the existing refresh presentation on an Android phone', () => {
  display.screen = { width: 390, height: 840 };
  const view = render(sheet());
  const input = view.getByRole('textbox', { name: searchLabel });
  act(() => input.focus());
  fireEvent.change(input, { target: { value: 'release' } });
  view.rerender(sheet({ loading: true, branches: [] }));
  expect(view.queryByRole('textbox', { name: searchLabel })).toBeNull();
  expect(onSelectBranch).not.toHaveBeenCalled();
});

it('leaves the real iPad branch picker and its native search header unchanged', () => {
  display.platform = 'ios';
  const view = render(sheet({}, IOSWorktreeBranchSheet));
  const input = view.getByRole('textbox', { name: searchLabel });
  act(() => input.focus());
  fireEvent.change(input, { target: { value: 'release' } });
  expect(view.getAllByTestId(optionTestID)).toHaveLength(1);
  view.rerender(sheet({ loading: true, branches: [] }, IOSWorktreeBranchSheet));
  expect(view.queryByRole('textbox', { name: searchLabel })).toBeNull();
  expect(view.queryAllByTestId(optionTestID)).toHaveLength(0);
});
