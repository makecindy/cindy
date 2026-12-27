// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SideChatComposerRow, SideChatTabs } from '../session/SideChatTabs';
import type { SideChatPanel } from '../session/useSideChatPanel';
import type { RemoteSession } from '../session/types';

const mocks = vi.hoisted(() => ({
  showMenu: vi.fn(), alert: vi.fn(), isCurrent: vi.fn(() => true),
  onSelect: vi.fn(), onCreate: vi.fn(), onClose: vi.fn(), update: vi.fn(),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios', isPad: false },
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Pressable: ({ children, onPress, onLongPress, testID, accessibilityLabel, disabled }: {
    children: ReactNode; onPress(): void; onLongPress?(): void; testID: string; accessibilityLabel: string; disabled?: boolean;
  }) => <button data-id={testID} aria-label={accessibilityLabel} disabled={disabled}
      onClick={onPress} onContextMenu={onLongPress}>{children}</button>,
  ActivityIndicator: () => <span>running</span>,
  Alert: { alert: mocks.alert },
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args?: { target: string }) => args?.target ?? key.split('.').pop() }),
}));
vi.mock('lucide-react-native', () => ({
  ArrowLeftRight: () => null, CircleAlert: () => null, Minimize2: () => null, Pin: () => null, Plus: () => null,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children: ReactNode; testID: string }) => <span data-id={testID}>{children}</span>,
}));
vi.mock('@/platform/chrome', () => ({ showActionMenu: mocks.showMenu }));
vi.mock('@/theme', () => ({
  fontWeight: {}, iconSize: {}, spacing: {}, typeScale: {}, useTheme: () => ({ colors: {}, mode: 'light' }),
}));
vi.mock('../session/sideChatsCache', () => ({ isSideChatsCacheScopeCurrent: mocks.isCurrent }));
vi.mock('../session/remoteSessionStore', () => ({ remoteSessionStore: {
  subscribe: () => () => {},
  getSessionLiveActivity: (id: string) => id === 'b' ? { attention: true } : id === 'a' ? { phase: 'needs-interaction' } : null,
  isSessionRunning: (id: string) => id === 'main',
  getPendingInteractions: () => [],
} }));
vi.mock('../session/RenameSessionModal', () => ({
  RenameSessionModal: ({ visible, onConfirm }: { visible: boolean; onConfirm(value: string): void }) => visible
    ? <><button data-id="rename" onClick={() => onConfirm(' New ')} />
      <button data-id="duplicate" onClick={() => onConfirm('Q2')} /></> : null,
}));

const parent = { id: 'main' } as RemoteSession;
const tabs = ['a', 'b'].map((id, index) => ({
  row: { id, source: 'side-chat', parentSessionId: parent.id } as RemoteSession,
  number: index + 1, label: 'Q' + (index + 1), pinned: false,
}));
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const button = (id: string) => host.querySelector<HTMLButtonElement>('[data-id="' + id + '"]')!;
const press = (id: string) => act(() => button(id).click());
async function manage(key: string) {
  mocks.showMenu.mockResolvedValueOnce({ kind: 'action', key });
  await act(async () => { button('session.split.tab.a').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })); });
}
function render(mainActive = true, expanded = false, enabled = true, rows = tabs) {
  const panel: SideChatPanel = {
    mainActive, expanded, prefs: {}, selected: rows[0], tabs: rows, scope: {} as SideChatPanel['scope'],
    split: { mainWidth: 440, chatWidth: 320, parentId: 'main', bounds: { min: 280, max: 440 } },
    offset: mainActive || expanded ? 0 : 440, activeWidth: expanded ? 760 : mainActive ? 440 : 320,
    update: mocks.update, remember: vi.fn(),
  };
  act(() => root.render(<>
    {enabled ? <SideChatTabs panel={panel} session={mainActive ? parent : rows[0].row} deviceId="phone"
      onSelect={mocks.onSelect} onCreate={mocks.onCreate} onClose={mocks.onClose} canCreate online /> : null}
    <SideChatComposerRow panel={enabled ? panel : null} onSelect={mocks.onSelect}><input defaultValue="draft" /></SideChatComposerRow>
  </>));
}
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.isCurrent.mockReturnValue(true);
  host = document.createElement('div');
  root = createRoot(host);
  render();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('keeps the focused input and selection across rotation and late tab discovery', () => {
  document.body.appendChild(host);
  render(true, false, false);
  const input = host.querySelector('input')!;
  input.value = 'unfinished draft';
  input.focus();
  input.setSelectionRange(2, 7);
  for (const enabled of [true, false, true]) {
    render(true, false, enabled);
    expect(host.querySelector('input')).toBe(input);
    expect(document.activeElement).toBe(input);
    expect([input.selectionStart, input.selectionEnd]).toEqual([2, 7]);
    expect(input.value).toBe('unfinished draft');
    expect(!!button('session.split.switch')).toBe(enabled);
  }
});

it('only shows a running indicator for an unfinished turn without a live status', () => {
  const row = { ...tabs[0].row, id: 'c', activeTurnStartedAt: 10 };
  render(true, false, true, [{ ...tabs[0], row: { ...row, lastTurnEndedAt: 12 } }]);
  expect(button('session.split.tab.c').getAttribute('aria-label')).not.toContain('running');
  render(true, false, true, [{ ...tabs[0], row: { ...row, lastTurnEndedAt: 8 } }]);
  expect(button('session.split.tab.c').getAttribute('aria-label')).toContain('running');
});

it('keeps one composer, labels the target and uses only the arrow for switching', () => {
  const input = host.querySelector('input')!;
  expect(host.querySelectorAll('input')).toHaveLength(1);
  expect(button('session.split.target').textContent).toBe('mainTask');
  expect(button('session.split.switch').getAttribute('aria-label')).toBe('Q1');
  expect(button('session.split.switch').textContent).toBe('');
  press('session.split.switch');
  expect(mocks.onSelect).toHaveBeenCalledWith(tabs[0].row);
  render(false);
  expect(host.querySelector('input')).toBe(input);
  expect(button('session.split.target').textContent).toBe('Q1');
  press('session.split.switch');
  expect(mocks.onSelect).toHaveBeenLastCalledWith(null);
  press('session.split.create');
  expect(mocks.onCreate).toHaveBeenCalledTimes(1);
});

it('exposes independent status labels and distinguishes a single tap from a double tap', () => {
  expect(button('session.split.main').getAttribute('aria-label')).toContain('running');
  expect(button('session.split.tab.a').getAttribute('aria-label')).toContain('waiting');
  expect(button('session.split.tab.b').getAttribute('aria-label')).toContain('unread');
  press('session.split.tab.b');
  act(() => { vi.advanceTimersByTime(270); });
  expect(mocks.onSelect).toHaveBeenCalledExactlyOnceWith(tabs[1].row, false);
  mocks.onSelect.mockClear();
  press('session.split.tab.a');
  press('session.split.tab.a');
  act(() => { vi.advanceTimersByTime(300); });
  expect(mocks.onSelect).toHaveBeenCalledExactlyOnceWith(tabs[0].row, true);
  render(false, true);
  expect(button('session.split.main')).toBeNull();
  press('session.split.restore');
  expect(mocks.update).toHaveBeenCalledWith({ expanded: false });
  render();
  press('session.split.main');
  press('session.split.main');
  expect(mocks.onSelect).toHaveBeenLastCalledWith(null, true);
});

it('only opens the last tab when two different targets are tapped quickly', () => {
  press('session.split.tab.a');
  act(() => { vi.advanceTimersByTime(100); });
  press('session.split.tab.b');
  act(() => { vi.advanceTimersByTime(300); });
  expect(mocks.onSelect).toHaveBeenCalledExactlyOnceWith(tabs[1].row, false);
});

it('cancels a pending single tap for the long-press menu, edits local labels and delegates closing', async () => {
  press('session.split.tab.a');
  await manage('pin');
  act(() => { vi.advanceTimersByTime(300); });
  expect(mocks.onSelect).not.toHaveBeenCalled();
  expect(mocks.update).toHaveBeenCalledWith({ pinned: new Set(['a']) });
  await manage('rename');
  press('rename');
  expect(mocks.update).toHaveBeenCalledWith({ labels: new Map([['a', 'New']]) });
  await manage('rename');
  press('duplicate');
  expect(mocks.alert).toHaveBeenCalledWith('duplicateName');
  await manage('close');
  expect(mocks.onClose).toHaveBeenCalledExactlyOnceWith(tabs[0].row);
  mocks.isCurrent.mockReturnValue(false);
  await manage('close');
  expect(mocks.onClose).toHaveBeenCalledTimes(1);
});
