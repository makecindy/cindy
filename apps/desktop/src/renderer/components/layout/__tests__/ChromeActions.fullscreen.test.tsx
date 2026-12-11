// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { MemoryRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fullscreenState = vi.hoisted(() => ({ isMac: true, isFullscreen: true }));
const sessionPatches = vi.hoisted(() => {
  type Listener = (id: string, patch: { status?: string }, row: null) => void;
  const listeners = new Set<Listener>();
  return {
    emit(id: string, patch: { status?: string }) {
      for (const listener of listeners) listener(id, patch, null);
    },
    subscribePatches(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clear() {
      listeners.clear();
    },
  };
});

const remoteRemovals = vi.hoisted(() => {
  type Listener = (sessionId: string) => void;
  const listeners = new Set<Listener>();
  return {
    emit(sessionId: string) {
      for (const listener of listeners) listener(sessionId);
    },
    subscribe(listener: Listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    clear() {
      listeners.clear();
    },
  };
});

const botProfilesMock = vi.hoisted(() => {
  type BotRow = {
    id: string;
    status?: string;
    sessions?: Array<{ id: string; kind: string; role: string; status: string }>;
  };
  let loaded = false;
  let rows: BotRow[] = [];
  const listeners = new Set<() => void>();
  return {
    set(next: BotRow[], isLoaded = true) {
      rows = next;
      loaded = isLoaded;
      for (const listener of listeners) listener();
    },
    get: () => rows,
    hasLoaded: () => loaded,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset() {
      rows = [];
      loaded = false;
      listeners.clear();
    },
  };
});

const botGroupsMock = vi.hoisted(() => {
  let snapshot: { groups: Array<{ id: string }>; loaded: boolean } = { groups: [], loaded: false };
  const listeners = new Set<() => void>();
  const removals = new Set<(groupId: string) => void>();
  return {
    remove(groupId: string) {
      for (const listener of removals) listener(groupId);
    },
    subscribeRemoval(listener: (groupId: string) => void) {
      removals.add(listener);
      return () => removals.delete(listener);
    },
    set(groups: Array<{ id: string }>, loaded = true) {
      snapshot = { groups, loaded };
      for (const listener of listeners) listener();
    },
    snapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reset() {
      snapshot = { groups: [], loaded: false };
      listeners.clear();
      removals.clear();
    },
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/hooks/useMacFullscreen', () => ({
  useMacFullscreen: () => fullscreenState,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ dataOwnerId: 'owner-a', dataOwnerRecoveryEpoch: 1 }),
}));
vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: { subscribePatches: sessionPatches.subscribePatches },
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  subscribeRemoteSessionRemoval: remoteRemovals.subscribe,
}));
vi.mock('@/features/bots/botStore', () => ({
  getBotProfiles: () => botProfilesMock.get(),
  hasLoadedBotProfiles: () => botProfilesMock.hasLoaded(),
  subscribeBotProfiles: botProfilesMock.subscribe,
}));
vi.mock('@/features/bots/botGroupStore', () => ({
  getBotGroupListSnapshot: () => botGroupsMock.snapshot(),
  subscribeBotGroups: botGroupsMock.subscribe,
  subscribeBotGroupRemoval: botGroupsMock.subscribeRemoval,
}));
vi.mock('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({ children, onSelect }: { children: ReactNode; onSelect?: () => void }) => (
    <button onClick={onSelect}>{children}</button>
  ),
  DropdownMenuSeparator: () => <hr />,
  DropdownMenuShortcut: ({ children }: { children: ReactNode }) => (
    <span aria-hidden="true">{children}</span>
  ),
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

import { ChromeActions, SessionHistoryButtons } from '../ChromeActions';
import {
  formatAppShortcutCombo,
  getEffectiveAppShortcuts,
  type AppShortcutId,
} from '../../../../shared/appShortcuts';
import { useDeletedSessionExit } from '@/features/cc-agent/lib/sessionRemovalNavigation';
import { createSessionBrowseHistory, sessionBrowseHistory } from '@/features/cc-agent/sessionBrowseHistory';
import type { SessionBrowseHistory } from '@/features/cc-agent/sessionBrowseHistory';
import { useSessionBrowseHistory } from '@/features/cc-agent/useSessionBrowseHistory';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';

vi.mock('@/features/device-link/useSharedTaskTasks', () => ({ useSharedTaskTasks: vi.fn() }));
vi.mock('@/features/device-link/JoinSharedTaskDialog', () => ({ JoinSharedTaskDialog: () => null }));
vi.mock('@/features/device-link/SharedTaskEndedNotice', () => ({ SharedTaskEndedNotice: () => null }));

afterEach(() => {
  cleanup();
  fullscreenState.isMac = true;
  fullscreenState.isFullscreen = true;
  sessionPatches.clear();
  remoteRemovals.clear();
  botProfilesMock.reset();
  botGroupsMock.reset();
  delete (window as Partial<Window>).electronAPI;
});

describe('ChromeActions fullscreen fallback', () => {
  const idleBrowseHistory = {
    canBack: false,
    canForward: false,
    goBack: () => false,
    goForward: () => false,
  };

  it('lets a macOS user exit fullscreen when native traffic lights are unavailable', () => {
    const windowExitFullscreen = vi.fn();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { windowExitFullscreen } as Partial<Window['electronAPI']>,
    });

    render(
      <MemoryRouter>
        <ChromeActions isSidebarCollapsed={false} onToggleSidebar={vi.fn()} browseHistory={idleBrowseHistory} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'contentHeader.exitFullscreen' }));

    expect(windowExitFullscreen).toHaveBeenCalledOnce();
  });

  it('does not show the fallback outside macOS fullscreen', () => {
    fullscreenState.isFullscreen = false;

    render(
      <MemoryRouter>
        <ChromeActions isSidebarCollapsed={false} onToggleSidebar={vi.fn()} browseHistory={idleBrowseHistory} />
      </MemoryRouter>,
    );

    expect(screen.queryByRole('button', { name: 'contentHeader.exitFullscreen' })).toBeNull();
  });

  it('shows the toggle-sidebar shortcut in the sidebar toggle tooltip', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <ChromeActions isSidebarCollapsed={false} onToggleSidebar={vi.fn()} browseHistory={idleBrowseHistory} />
      </MemoryRouter>,
    );
    const { platform, combo } = defaultCombo('toggle-sidebar');
    await user.hover(screen.getByRole('button', { name: 'contentHeader.collapseSidebar' }));
    const tip = await screen.findByRole('tooltip');
    expect(tip.textContent).toContain('contentHeader.collapseSidebar');
    expect(tip.querySelector('kbd')?.textContent).toBe(formatAppShortcutCombo(combo, platform));
  });
});

function PathLabel(): React.ReactElement {
  const { pathname, search } = useLocation();
  return <span data-testid="path">{pathname + search}</span>;
}

function OpenTask({ id }: { id: string }): React.ReactElement {
  const navigate = useNavigate();
  return <button onClick={() => navigate(`/cc-agent/${id}`)}>{`open ${id}`}</button>;
}

function OpenPath({ label, to }: { label: string; to: string }): React.ReactElement {
  const navigate = useNavigate();
  return <button onClick={() => navigate(to)}>{label}</button>;
}

function OpenDraft(): React.ReactElement {
  const navigate = useNavigate();
  return <button onClick={() => navigate('/cc-agent/new')}>open draft</button>;
}

function Harness({
  history,
  ownerKey,
}: {
  history: SessionBrowseHistory;
  ownerKey?: string;
}): React.ReactElement {
  return (
    <>
      <SessionHistoryButtons {...useSessionBrowseHistory({ history, ownerKey })} />
      <PathLabel />
      <OpenTask id="b" />
      <OpenTask id="c" />
      <OpenPath label="open companion" to="/bots/cindy/session/chat-1" />
      <OpenPath label="open companion base" to="/bots/cindy" />
      <OpenPath label="open remote companion" to="/bots/remote/mac-2/cindy" />
      <OpenPath label="open group" to="/bots/groups/g-1" />
      <OpenPath label="open group 2" to="/bots/groups/g-2" />
      <OpenPath
        label="open group notification"
        to="/bots/groups/g-1?messageId=40000000-0000-4000-8000-000000000001"
      />
      <OpenPath label="open direct group" to="/bots/groups/g-1?conversationKind=direct" />
      <OpenDraft />
      <div className="cm-editor">
        <div className="cm-content" contentEditable suppressContentEditableWarning />
      </div>
    </>
  );
}

function renderAt(pathname: string): SessionBrowseHistory {
  const history = createSessionBrowseHistory();
  render(
    <MemoryRouter initialEntries={[pathname]}>
      <Harness history={history} />
    </MemoryRouter>,
  );
  return history;
}

function DeletedTask() {
  const exitDeletedSession = useDeletedSessionExit();
  return <button onClick={() => exitDeletedSession({ sessionId: 'b', ownsWindowRoute: true })}>Exit deleted task</button>;
}

function defaultCombo(id: AppShortcutId) {
  const platform = getAppShortcutPlatform();
  const combo = getEffectiveAppShortcuts({}, platform).get(id)?.[0];
  if (!combo) throw new Error(`no default combo for ${id}`);
  return { platform, combo };
}

function keyInit(combo: { code: string; meta: boolean; ctrl: boolean; alt: boolean; shift: boolean }) {
  return {
    code: combo.code,
    metaKey: combo.meta,
    ctrlKey: combo.ctrl,
    altKey: combo.alt,
    shiftKey: combo.shift,
  };
}

function press(combo: Parameters<typeof keyInit>[0]) {
  fireEvent.keyDown(window, keyInit(combo));
}

describe('session browse history buttons', () => {
  it('greys both directions out on the first task and says why', () => {
    renderAt('/cc-agent/a');

    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/a');
    expect(
      screen
        .getByRole('button', { name: 'titleBar.historyBackUnavailable' })
        .getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      screen
        .getByRole('button', { name: 'titleBar.historyForwardUnavailable' })
        .getAttribute('aria-disabled'),
    ).toBe('true');
  });

  it('walks back to the previous task and forward again, state following the stack', async () => {
    const user = userEvent.setup();
    renderAt('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'open b' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');

    const back = screen.getByRole('button', { name: 'titleBar.historyBack' });
    expect(back.hasAttribute('disabled')).toBe(false);

    await user.click(back);
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/a');
    expect(screen.getByRole('button', { name: 'titleBar.historyBackUnavailable' })).toBeTruthy();

    await user.click(screen.getByRole('button', { name: 'titleBar.historyForward' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');
    expect(screen.getByRole('button', { name: 'titleBar.historyForwardUnavailable' })).toBeTruthy();
  });

  it('drops the forward side when a different task opens after going back', async () => {
    const user = userEvent.setup();
    renderAt('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'open b' }));
    await user.click(screen.getByRole('button', { name: 'open c' }));
    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');

    await user.click(screen.getByRole('button', { name: 'open c' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/c');
    expect(screen.getByRole('button', { name: 'titleBar.historyForwardUnavailable' })).toBeTruthy();
  });

  it('returns to the most recent task first when going back from a page outside the stack', async () => {
    const user = userEvent.setup();
    renderAt('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'open b' }));
    await user.click(screen.getByRole('button', { name: 'open draft' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/new');

    const back = screen.getByRole('button', { name: 'titleBar.historyBack' });
    expect(back.hasAttribute('disabled')).toBe(false);
    await user.click(back);
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');

    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/a');
  });

  it('forgets a task as soon as it is deleted instead of offering it again', async () => {
    const user = userEvent.setup();
    renderAt('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'open b' }));
    act(() => sessionPatches.emit('a', { status: 'deleted' }));

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'titleBar.historyBackUnavailable' }),
      ).toBeTruthy(),
    );
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');
  });

  it('forgets a task deleted on the device it runs on', async () => {
    const user = userEvent.setup();
    renderAt('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'open b' }));
    act(() => remoteRemovals.emit('a'));

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'titleBar.historyBackUnavailable' }),
      ).toBeTruthy(),
    );
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');
  });

  it('names the shortcut in the tooltip', async () => {
    const user = userEvent.setup();
    renderAt('/cc-agent/a');
    await user.click(screen.getByRole('button', { name: 'open b' }));

    const { platform, combo } = defaultCombo('session-history-back');
    await user.hover(screen.getByRole('button', { name: 'titleBar.historyBack' }));

    const tip = await screen.findByRole('tooltip');
    expect(tip.textContent).toContain('titleBar.historyBack');
    expect(tip.querySelector('kbd')?.textContent).toBe(formatAppShortcutCombo(combo, platform));
  });

  it('walks the same stack from the keyboard shortcut', async () => {
    renderAt('/cc-agent/a');
    fireEvent.click(screen.getByRole('button', { name: 'open b' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');

    press(defaultCombo('session-history-back').combo);
    await waitFor(() => expect(screen.getByTestId('path').textContent).toBe('/cc-agent/a'));

    press(defaultCombo('session-history-forward').combo);
    await waitFor(() => expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b'));
  });

  it('leaves the bracket shortcut to the file editor that owns it', async () => {
    renderAt('/cc-agent/a');
    fireEvent.click(screen.getByRole('button', { name: 'open b' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');

    const editorContent = document.querySelector('.cm-content') as HTMLElement;
    fireEvent.keyDown(editorContent, keyInit(defaultCombo('session-history-back').combo));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');

    press(defaultCombo('session-history-back').combo);
    await waitFor(() => expect(screen.getByTestId('path').textContent).toBe('/cc-agent/a'));
  });

  it('goes back to the prior live task after the deleted task exits', async () => {
    const user = userEvent.setup();
    render(
      <MemoryRouter initialEntries={['/cc-agent/a']}>
        <Harness history={sessionBrowseHistory} ownerKey="deleted-task-regression" />
        <Routes>
          <Route path="/cc-agent/b" element={<DeletedTask />} />
          <Route path="/cc-agent" element={<Navigate to="/cc-agent/c" replace />} />
          <Route path="/cc-agent/:sessionId" element={null} />
        </Routes>
      </MemoryRouter>,
    );

    await user.click(screen.getByRole('button', { name: 'open b' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');

    await user.click(screen.getByRole('button', { name: 'Exit deleted task' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/c');

    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/a');
  });

  it('walks back from a companion to an ordinary task and forward into the companion again', async () => {
    const user = userEvent.setup();
    botProfilesMock.set([
      {
        id: 'cindy',
        status: 'active',
        sessions: [{ id: 'chat-1', kind: 'chat', role: 'canonical', status: 'active' }],
      },
    ]);
    renderAt('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'open companion' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/cindy/session/chat-1');

    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'titleBar.historyForward' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/cindy/session/chat-1');
    expect(screen.getByRole('button', { name: 'titleBar.historyForwardUnavailable' })).toBeTruthy();
  });

  it('deduplicates companion base route redirects and preserves remote and group chats on the stack', async () => {
    const user = userEvent.setup();
    renderAt('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'open companion base' }));
    await user.click(screen.getByRole('button', { name: 'open companion' }));
    await user.click(screen.getByRole('button', { name: 'open remote companion' }));
    await user.click(screen.getByRole('button', { name: 'open group' }));
    await user.click(screen.getByRole('button', { name: 'open direct group' }));

    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/groups/g-1');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/remote/mac-2/cindy');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/cindy');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'titleBar.historyForward' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/cindy');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyForward' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/remote/mac-2/cindy');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyForward' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/groups/g-1');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyForward' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/groups/g-1?conversationKind=direct');
  });

  it('keeps hidden groups in back and forward history but forgets deleted groups and companions', async () => {
    const user = userEvent.setup();
    botProfilesMock.set([
      {
        id: 'cindy',
        status: 'active',
        sessions: [{ id: 'chat-1', kind: 'chat', role: 'canonical', status: 'active' }],
      },
    ]);
    botGroupsMock.set([{ id: 'g-1' }]);
    renderAt('/bots/cindy/session/chat-1');

    await user.click(screen.getByRole('button', { name: 'open group' }));
    await user.click(screen.getByRole('button', { name: 'open b' }));

    act(() => botGroupsMock.set([]));
    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/groups/g-1');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyForward' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');

    act(() => {
      botProfilesMock.set([]);
      botGroupsMock.remove('g-1');
    });

    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'titleBar.historyBackUnavailable' }),
      ).toBeTruthy(),
    );
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');
  });

  it('returns to the last companion from an off-stack page and forgets a deleting companion', async () => {
    const user = userEvent.setup();
    botProfilesMock.set([
      {
        id: 'cindy',
        status: 'active',
        sessions: [{ id: 'chat-1', kind: 'chat', role: 'canonical', status: 'active' }],
      },
    ]);
    renderAt('/bots/cindy/session/chat-1');

    await user.click(screen.getByRole('button', { name: 'open draft' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/new');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/cindy/session/chat-1');

    await user.click(screen.getByRole('button', { name: 'open b' }));
    act(() => {
      botProfilesMock.set([
        {
          id: 'cindy',
          status: 'deleting',
          sessions: [{ id: 'chat-1', kind: 'chat', role: 'canonical', status: 'active' }],
        },
      ]);
    });
    await waitFor(() =>
      expect(
        screen.getByRole('button', { name: 'titleBar.historyBackUnavailable' }),
      ).toBeTruthy(),
    );
  });

  it('resets seen companion tracking when ownerKey switches without unmounting', async () => {
    const user = userEvent.setup();
    const history = createSessionBrowseHistory();
    botProfilesMock.set([
      {
        id: 'cindy',
        status: 'active',
        sessions: [{ id: 'chat-1', kind: 'chat', role: 'canonical', status: 'active' }],
      },
    ]);
    const view = render(
      <MemoryRouter initialEntries={['/bots/cindy/session/chat-1']}>
        <Harness history={history} ownerKey="owner-1" />
      </MemoryRouter>,
    );
    expect(history.snapshot().ids).toEqual(['/bots/cindy']);

    botProfilesMock.set([]);
    view.rerender(
      <MemoryRouter initialEntries={['/bots/cindy/session/chat-1']}>
        <Harness history={history} ownerKey="owner-2" />
      </MemoryRouter>,
    );
    expect(history.snapshot().ids).toEqual([]);

    await user.click(screen.getByRole('button', { name: 'open b' }));
    await user.click(screen.getByRole('button', { name: 'open companion' }));
    expect(history.snapshot().ids).toEqual(['b', '/bots/cindy']);

    act(() => {
      botProfilesMock.set([]);
    });
    expect(history.snapshot().ids).toEqual(['b', '/bots/cindy']);
  });

  it('walks back and forward across group chats, tasks, and notification jumps without replaying messageId', async () => {
    const user = userEvent.setup();
    renderAt('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'open group notification' }));
    await user.click(screen.getByRole('button', { name: 'open group 2' }));
    await user.click(screen.getByRole('button', { name: 'open b' }));

    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/groups/g-2');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/groups/g-1');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyBack' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/a');

    await user.click(screen.getByRole('button', { name: 'titleBar.historyForward' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/groups/g-1');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyForward' }));
    expect(screen.getByTestId('path').textContent).toBe('/bots/groups/g-2');
    await user.click(screen.getByRole('button', { name: 'titleBar.historyForward' }));
    expect(screen.getByTestId('path').textContent).toBe('/cc-agent/b');
  });
});
