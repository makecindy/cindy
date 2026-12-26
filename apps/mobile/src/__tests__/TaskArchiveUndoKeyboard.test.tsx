// @vitest-environment jsdom
import { act, type PropsWithChildren } from 'react';
import { createRoot } from 'react-dom/client';
import { within } from '@testing-library/dom';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { showTaskArchiveUndo, TaskArchiveUndoHost, TaskArchiveUndoSlot } from '@/session/TaskArchiveUndoNotice';

const device = vi.hoisted(() => ({ os: 'android', shortEdge: 800 }));
vi.mock('react-native', () => ({
  Platform: { get OS() { return device.os; } },
  Dimensions: { get: (kind: string) => kind === 'screen' ? { width: 1200, height: device.shortEdge } : { width: 320, height: 480 } },
  View: ({ children }: PropsWithChildren) => <div>{children}</div>,
  Pressable: ({ children, onPress }: PropsWithChildren<{ onPress(): void }>) => <button onClick={onPress}>{children}</button>,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('@/session/archiveUndoPressKey', async importOriginal => {
  const other = await importOriginal<typeof import('@/session/archiveUndoPressKey')>();
  const android = await import('@/session/archiveUndoPressKey.android');
  return { archiveUndoPressKey: (id: number) => (device.os === 'android' ? android : other).archiveUndoPressKey(id) };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: PropsWithChildren) => <span>{children}</span> }));
vi.mock('@/theme', () => ({ useThemedStyles: () => ({}) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, args?: { title: string }) => args?.title ?? key }) }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
beforeEach(() => {
  vi.useFakeTimers();
  device.os = 'android';
  device.shortEdge = 800;
});
afterEach(() => { act(() => { vi.runAllTimers(); }); vi.useRealTimers(); });

function open(composer: boolean) {
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  onTestFinished(() => { act(() => root.unmount()); host.remove(); });
  const render = () => act(() => root.render(<><TaskArchiveUndoHost /><TaskArchiveUndoSlot active={composer} /></>));
  render();
  const ui = within(host);
  const first = vi.fn();
  const next = vi.fn();
  act(() => showTaskArchiveUndo('Same title', first));
  return { ui, first, next, render, user: userEvent.setup({ delay: null }) };
}

it.each([['host', false, 800], ['composer', true, 600]] as const)(
  'does not transfer a held Space press to a replacement tablet Undo in the %s', async (_, composer, edge) => {
    device.shortEdge = edge;
    const { ui, first, next, user } = open(composer);
    const oldButton = ui.getByRole('button');
    oldButton.focus();
    await act(async () => { await user.keyboard('[Space>]'); });
    act(() => { vi.advanceTimersByTime(7000); showTaskArchiveUndo('Same title', next); });
    await act(async () => { await user.keyboard('[/Space]'); });
    expect(first).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1000); });
    const replacement = ui.getByRole('button');
    expect(replacement).not.toBe(oldButton);
    replacement.focus();
    await act(async () => { await user.keyboard('{Enter}'); });
    expect(next).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    expect(ui.queryByRole('button')).toBeNull();
  },
);

it('keeps focus and the original deadline during tablet rerenders of the same notice', () => {
  const { ui, render, first } = open(true);
  const button = ui.getByRole('button');
  button.focus();
  act(() => { vi.advanceTimersByTime(7000); });
  render();
  expect(document.activeElement).toBe(button);
  act(() => { vi.advanceTimersByTime(1000); });
  expect(ui.queryByRole('button')).toBeNull();
  expect(first).not.toHaveBeenCalled();
});

it.each([['android', 599], ['ios', 800]] as const)('keeps the existing %s %idp target and expiry', (os, edge) => {
  device.os = os;
  device.shortEdge = edge;
  const { ui, first, next } = open(false);
  const button = ui.getByRole('button');
  act(() => showTaskArchiveUndo('Replacement', next));
  expect(ui.getByRole('button')).toBe(button);
  act(() => { vi.advanceTimersByTime(8000); });
  expect(ui.queryByRole('button')).toBeNull();
  expect(first).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
});
