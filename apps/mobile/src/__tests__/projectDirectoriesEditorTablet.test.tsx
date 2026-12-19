// @vitest-environment jsdom
import type { CSSProperties, PropsWithChildren } from 'react';
import type { TextInputProps } from 'react-native';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PaneViewportProvider } from '@/platform/AdaptiveWindowContext';
import de from '@/i18n/locales/de/settings.json';
import { ProjectDirectoriesEditor } from '@/session/ProjectDirectoriesEditor';

const display = vi.hoisted(() => ({
  os: 'android',
  screen: { width: 1280, height: 800, scale: 2.5, fontScale: 1.2 },
  window: { width: 840, height: 500, scale: 2.5, fontScale: 1.2 },
  changes: new Set<() => void>(),
}));
const inlineStyle = (style: unknown): CSSProperties => Object.assign({}, ...[style].flat());
vi.mock('react-native', () => ({
  Platform: { get OS() { return display.os; } },
  Dimensions: {
    get: (type: 'screen' | 'window') => display[type],
    addEventListener: (_: string, callback: () => void) => {
      display.changes.add(callback);
      return { remove: () => display.changes.delete(callback) };
    },
  },
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children, style }: PropsWithChildren<{ style: unknown }>) => <div style={inlineStyle(style)}>{children}</div>,
  Pressable: ({ children, style, disabled, onPress, accessibilityLabel }: PropsWithChildren<{
    style: unknown; disabled?: boolean; onPress(): void; accessibilityLabel?: string;
  }>) => <button type="button" disabled={disabled} onClick={onPress} style={inlineStyle(style)} aria-label={accessibilityLabel}>{children}</button>,
}));
vi.mock('react-native-safe-area-context', async () => {
  const { createContext } = await import('react');
  return { SafeAreaInsetsContext: createContext(null) };
});
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ mode: 'light', colors: tokens.lightColors }) };
});
vi.mock('@/components/AppText', () => ({
  MAX_FONT_SIZE_MULTIPLIER: 1.2,
  Text: ({ children, style }: PropsWithChildren<{ style: unknown }>) => <span style={inlineStyle(style)}>{children}</span>,
  TextInput: ({ accessibilityLabel, placeholder, editable, value, onChangeText }: TextInputProps) =>
    <input aria-label={accessibilityLabel} placeholder={placeholder} disabled={editable === false} value={value}
      onChange={event => onChangeText?.(event.currentTarget.value)} />,
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: { disabled?: boolean; label: string; onPress(): void } }) =>
    <button type="button" onClick={action.onPress} disabled={action.disabled}>{action.label}</button>,
}));
vi.mock('lucide-react-native', () => ({ Check: 'i', Copy: 'i', X: 'i' }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string) => de.projectInfo[key.split('.').at(-1) as keyof typeof de.projectInfo] ?? key,
}) }));

const directory = '/home/demo/workspaces/research-and-model-testing';
const onChoose = vi.fn();
const onChange = vi.fn();
const onCopy = vi.fn();

function editor(width: number, height: number, automatic = true, disabled = false) {
  return <PaneViewportProvider value={{ width, height }}>
    <ProjectDirectoriesEditor mainDirectory={directory} automatic={automatic} onChooseMainDirectory={onChoose}
      value={[]} onChange={onChange} onCopy={onCopy} copied={false} disabled={disabled} />
  </PaneViewportProvider>;
}

beforeEach(() => {
  display.os = 'android';
  display.screen = { width: 1280, height: 800, scale: 2.5, fontScale: 1.2 };
  display.window = { width: 840, height: 500, scale: 2.5, fontScale: 1.2 };
  vi.clearAllMocks();
});
afterEach(() => cleanup());

it('gives an automatically chosen directory its own line when the tablet editor shrinks under a focused action', () => {
  const view = render(editor(560, 460));
  const text = view.getByText(directory);
  const path = text.parentElement!;
  const action = view.getByRole('button', { name: de.projectInfo.chooseExistingFolder });
  expect(path.style.width).toBe('');
  action.focus();
  view.rerender(editor(280, 190));
  expect(view.getByText(directory)).toBe(text);
  expect(action.parentElement?.style.flexWrap).toBe('wrap');
  expect(path.style.width).toBe('100%');
  expect(document.activeElement).toBe(action);
  fireEvent.click(action);
  expect(onChoose).toHaveBeenCalledOnce();
  view.rerender(editor(560, 460));
  expect(path.style.width).toBe('');
  expect(document.activeElement).toBe(action);
});

it('uses the live font scale and retains manual directory actions without replacing the buttons', () => {
  display.window.fontScale = 1;
  const { getByRole, getByText, rerender } = render(editor(375, 278, false));
  const path = getByText(directory).parentElement!;
  const change = getByRole('button', { name: de.projectInfo.changeMainDirectory });
  const copy = getByRole('button', { name: de.projectInfo.copy });
  expect(path.style.width).toBe('');
  copy.focus();
  act(() => {
    display.window = { ...display.window, fontScale: 1.2 };
    display.changes.forEach(notify => notify());
  });
  expect(path.style.width).toBe('100%');
  expect(document.activeElement).toBe(copy);
  fireEvent.click(copy);
  expect(onCopy).toHaveBeenCalledOnce();
  rerender(editor(280, 178, false, true));
  fireEvent.click(change);
  fireEvent.click(copy);
  expect(onChoose).not.toHaveBeenCalled();
  expect(onCopy).toHaveBeenCalledOnce();
});

it('does not discard or save the remote project path draft when the split window contracts', () => {
  const view = render(editor(540, 420, false));
  fireEvent.click(view.getByRole('button', { name: de.projectInfo.addDirectory }));
  const input = view.getByRole('textbox', { name: de.projectInfo.directoryPath }) as HTMLInputElement;
  input.focus();
  fireEvent.change(input, { target: { value: '  /home/demo/another-workspace  ' } });
  view.rerender(editor(280, 190, false));
  expect(view.getByRole('textbox', { name: de.projectInfo.directoryPath })).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe('  /home/demo/another-workspace  ');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole('button', { name: de.projectInfo.addDirectory }));
  expect(onChange).toHaveBeenCalledExactlyOnceWith([{ path: '/home/demo/another-workspace', access: 'write' }]);
});

it.each([
  ['Android phone', 'android', { width: 390, height: 840 }],
  ['iOS split window', 'ios', { width: 1280, height: 800 }],
] as const)('preserves native row layout on %s', (_, os, size) => {
  display.os = os;
  display.screen = { ...display.screen, ...size };
  const view = render(editor(280, 190));
  expect(view.getByText(directory).parentElement?.style.width).toBe('');
  expect(view.getByRole('button', { name: de.projectInfo.chooseExistingFolder }).parentElement?.style.flexWrap).toBe('');
});
