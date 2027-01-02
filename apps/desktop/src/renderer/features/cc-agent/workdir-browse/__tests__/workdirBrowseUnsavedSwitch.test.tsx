// @vitest-environment jsdom
import { transferableAbortController } from 'node:util';
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect, useState, type ReactNode } from 'react';
import {
  createMemoryRouter,
  MemoryRouter,
  Route,
  RouterProvider,
  Routes,
  useLocation,
  useNavigate,
} from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { createSessionEntryNavigator } from '@/features/bots/botSessionOwners';
import { i18n } from '@/i18n';
import type { Session } from '@/lib/ccAgent.types';
import { WorkdirBrowseRoute } from '../WorkdirBrowseRoute';
import { WorkdirBrowseSidebar } from '../WorkdirBrowseSidebar';

const state = vi.hoisted(() => ({
  sessions: [] as Session[],
  empty: [] as never[],
  emptyMap: new Map(),
}));

vi.mock('@/hooks/useCCSessions', () => ({
  useCCSessions: () => ({
    sessions: state.sessions,
    patchLocal: vi.fn(),
    refreshSessions: vi.fn(),
    createSession: vi.fn(),
  }),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    subscribeAll: () => () => {},
    getRunningSnapshot: () => state.emptyMap,
    closeSessionQuery: vi.fn(),
    purgeSession: vi.fn(),
  },
}));
vi.mock('@/hooks/useAgentIslandSettings', () => ({ isAgentIslandSupported: () => false }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => null,
  remoteProjectsStore: {
    subscribe: () => () => {},
    getVisibleMergedRemoteSessions: () => state.empty,
  },
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({ CCAgentSessionView: () => null }));
vi.mock('@/features/cc-agent/CindyMakeSessionGate', () => ({
  CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/features/cc-agent/OrcaSplitView', () => ({ OrcaSplitView: () => null }));
vi.mock('@/components/interaction-portal', () => ({ InteractionPromptSlot: () => null }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/components/sidebar/VendorIcon', () => ({
  VendorIcon: () => null,
  engineIconKindOf: () => 'claude',
}));
vi.mock('../FileTabsBar', () => ({
  FileTabsBar: ({ onActivate }: { onActivate: (path: string) => void }) => (
    <button type="button" onClick={() => onActivate('other.txt')}>Open other.txt</button>
  ),
}));

const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
const disk = new Map<string, string>();
const writeFile = vi.fn();
const activeRouters: Array<{ dispose: () => void }> = [];

function diskKey(workdir: string, relPath: string) {
  return `${workdir.toLowerCase()}::${relPath}`;
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="route-location">{`${loc.pathname}${loc.search}`}</div>;
}

function renderRoute(initialEntry: string) {
  return render(
    <ConfirmDialogProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <LocationProbe />
        <Routes>
          <Route path="/cc-agent/files/:sessionId" element={<WorkdirBrowseRoute />} />
        </Routes>
      </MemoryRouter>
    </ConfirmDialogProvider>,
  );
}

async function getVisibleEditor(): Promise<EditorView> {
  const node = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('.cm-editor');
    expect(found).not.toBeNull();
    return found!;
  });
  return EditorView.findFromDOM(node)!;
}

async function editAndVerifyDirty(initialText: string, appendText: string) {
  const editor = await getVisibleEditor();
  await waitFor(() => expect(editor.state.doc.toString()).toBe(initialText));
  await act(async () => {
    editor.dispatch({ changes: { from: editor.state.doc.length, insert: appendText } });
  });
  expect(editor.state.doc.toString()).toBe(initialText + appendText);
  return editor;
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  disk.clear();
  disk.set(diskKey('d:/ai/project', 'notes.txt'), 'original');
  disk.set(diskKey('d:/ai/project-wt', 'notes.txt'), 'worktree-original');
  writeFile.mockReset();
  writeFile.mockImplementation(async ({ workdir, relPath, content }: { workdir: string; relPath: string; content: string }) => {
    disk.set(diskKey(workdir, relPath), content);
    return { ok: true, size: content.length, mtimeMs: 2 };
  });
  vi.stubGlobal('electronAPI', {
    platform: 'win32',
    fileBrowser: {
      listDir: async () => [],
      startWatch: vi.fn(),
      stopWatch: vi.fn(),
      onEvent: () => () => {},
      stat: async () => ({ mtimeMs: 1, size: 8 }),
      readFile: async ({ workdir, relPath }: { workdir: string; relPath: string }) => ({
        ok: true,
        data: {
          kind: 'text',
          relPath,
          content: disk.get(diskKey(workdir, relPath)) ?? '',
          size: (disk.get(diskKey(workdir, relPath)) ?? '').length,
          mtimeMs: 1,
          truncated: false,
        },
      }),
      cachePut: async () => undefined,
      writeFile,
    },
    search: { onEvent: () => () => {} },
    onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('Request', class extends Request {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      const signal = init?.signal;
      if (!signal) {
        super(input, init);
        return;
      }
      const controller = transferableAbortController();
      const abort = () => controller.abort(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
      super(input, { ...init, signal: controller.signal });
    }
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  while (activeRouters.length > 0) activeRouters.pop()?.dispose();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
  if (scrollToDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollToDescriptor);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
});

describe('WorkdirBrowseRoute unsaved edits when switching session tabs', () => {
  it('prompts before switching to a same-project worktree session tab and preserves edits on cancel, then saves before switching on confirm', async () => {
    state.sessions = [
      {
        id: 'main-task',
        title: 'Main Task',
        status: 'active',
        workingDir: 'd:/ai/project',
        workspaceKind: 'project',
        updatedAt: '2026-06-15T00:00:02.000Z',
      } as Session,
      {
        id: 'wt-task',
        title: 'Worktree Task',
        status: 'active',
        workingDir: 'd:/ai/project-wt',
        projectDir: 'd:/ai/project',
        workspaceKind: 'project',
        updatedAt: '2026-06-15T00:00:01.000Z',
      } as Session,
    ];

    renderRoute('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    fireEvent.click(screen.getByText('Worktree Task'));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');
    expect((await getVisibleEditor()).state.doc.toString()).toBe('original unsaved');
    expect(writeFile).not.toHaveBeenCalled();

    const pendingSave = Promise.withResolvers<void>();
    writeFile.mockImplementationOnce(async ({ workdir, relPath, content }: { workdir: string; relPath: string; content: string }) => {
      await pendingSave.promise;
      disk.set(diskKey(workdir, relPath), content);
      return { ok: true, size: content.length, mtimeMs: 2 };
    });

    fireEvent.click(screen.getByText('Worktree Task'));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'Save and switch' }));

    await waitFor(() => expect(writeFile).toHaveBeenCalledOnce());
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');

    await act(async () => { pendingSave.resolve(); });
    await waitFor(() =>
      expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/wt-task?file=notes.txt'),
    );
    expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({
      workdir: 'd:/ai/project',
      relPath: 'notes.txt',
      content: 'original unsaved',
    }));
  });

  it('keeps tab rename draft on composing Escape, then closes after composition ends', () => {
    state.sessions = [{ id: 'main-task', title: 'Old title', status: 'active', workingDir: 'd:/ai/project', workspaceKind: 'project' } as Session];
    renderRoute('/cc-agent/files/main-task?file=notes.txt');
    fireEvent.doubleClick(screen.getByText('Old title'));
    const input = screen.getByDisplayValue('Old title') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'New title' } }); fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true }); fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 });
    expect.soft(screen.queryByDisplayValue('New title')).toBe(input);
    fireEvent.compositionEnd(input); fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByDisplayValue('New title')).toBeNull();
  });
  it('lists and guards different-casing Windows session tabs, while switching same-casing tabs without prompting', async () => {
    state.sessions = [
      {
        id: 'lower-task',
        title: 'Lower Task',
        status: 'active',
        workingDir: 'd:/ai/project',
        workspaceKind: 'project',
        updatedAt: '2026-06-15T00:00:03.000Z',
      } as Session,
      {
        id: 'same-case-task',
        title: 'Same Case Task',
        status: 'active',
        workingDir: 'd:/ai/project',
        workspaceKind: 'project',
        updatedAt: '2026-06-15T00:00:02.000Z',
      } as Session,
      {
        id: 'upper-task',
        title: 'Upper Task',
        status: 'active',
        workingDir: 'D:/AI/Project',
        workspaceKind: 'project',
        updatedAt: '2026-06-15T00:00:01.000Z',
      } as Session,
    ];

    renderRoute('/cc-agent/files/lower-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    fireEvent.click(screen.getByText('Same Case Task'));
    await waitFor(() =>
      expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/same-case-task?file=notes.txt'),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect((await getVisibleEditor()).state.doc.toString()).toBe('original unsaved');
    expect(writeFile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Upper Task'));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/same-case-task?file=notes.txt');
    expect((await getVisibleEditor()).state.doc.toString()).toBe('original unsaved');

    fireEvent.click(screen.getByText('Upper Task'));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'Save and switch' }));
    await waitFor(() =>
      expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/upper-task?file=notes.txt'),
    );
    expect(writeFile).toHaveBeenCalledOnce();
    expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({
      workdir: 'd:/ai/project',
      relPath: 'notes.txt',
      content: 'original unsaved',
    }));
  });
});

describe('WorkdirBrowseRoute unsaved edits when leaving doc mode via settings or notifications', () => {
  function renderDataRouterApp(initialEntry: string) {
    let settingsMounts = 0;
    let chatMounts = 0;
    let botMounts = 0;
    const consumeAlert = vi.fn();
    let triggerNotification: ((sessionId: string, alertId?: string) => void) | null = null;

    function SettingsProbe() {
      useEffect(() => {
        settingsMounts += 1;
      }, []);
      return <div data-testid="settings-page">Settings</div>;
    }

    function ChatProbe() {
      useEffect(() => {
        chatMounts += 1;
      }, []);
      return <div data-testid="chat-session-page">Chat</div>;
    }

    function BotProbe() {
      useEffect(() => {
        botMounts += 1;
      }, []);
      return <div data-testid="bot-session-page">Bot</div>;
    }

    function Shell({ children }: { children: ReactNode }) {
      const location = useLocation();
      const navigate = useNavigate();
      const [navigateToSession] = useState(() =>
        createSessionEntryNavigator({
          readKnownBotRoute: (id) =>
            id === 'bot-session'
              ? { route: '/bots/bot-1/session/bot-session', consumesAlert: true, gateConsumesAlert: false }
              : null,
          resolveBotRoute: async () => null,
          openBotRoute: (route) => {
            navigate(route);
          },
          consumeAlert,
          openOrdinary: (id) => {
            navigate(`/cc-agent/${encodeURIComponent(id)}`);
          },
        }),
      );

      useEffect(() => {
        navigateToSession.locationCommitted(`${location.pathname}${location.search}`);
      }, [location.pathname, location.search, navigateToSession]);

      triggerNotification = (id: string, alertId?: string) => {
        navigateToSession(id, undefined, alertId);
      };

      return (
        <>
          <LocationProbe />
          <button
            type="button"
            onClick={() => {
              if (location.pathname !== '/settings') navigate('/settings');
            }}
          >
            Open Settings
          </button>
          {children}
        </>
      );
    }

    const router = createMemoryRouter(
      [
        {
          path: '/cc-agent/files/:sessionId',
          element: (
            <Shell>
              <WorkdirBrowseSidebar
                sessionId="main-task"
                workdir="d:/ai/project"
                displayName="project"
                projectKey={null}
                switchProjects={[]}
              />
              <WorkdirBrowseRoute />
            </Shell>
          ),
        },
        {
          path: '/settings',
          element: (
            <Shell>
              <SettingsProbe />
            </Shell>
          ),
        },
        {
          path: '/cc-agent/:sessionId',
          element: (
            <Shell>
              <ChatProbe />
            </Shell>
          ),
        },
        {
          path: '/bots/:botId/session/:sessionId',
          element: (
            <Shell>
              <BotProbe />
            </Shell>
          ),
        },
        {
          path: '/cc-agent',
          element: (
            <Shell>
              <div data-testid="projects-home">Projects</div>
            </Shell>
          ),
        },
        {
          path: '/login',
          element: (
            <Shell>
              <div data-testid="login-page">Login</div>
            </Shell>
          ),
        },
      ],
      { initialEntries: [initialEntry] },
    );
    activeRouters.push(router);

    const view = render(
      <ConfirmDialogProvider>
        <RouterProvider router={router} />
      </ConfirmDialogProvider>,
    );

    return {
      view,
      router,
      consumeAlert,
      getSettingsMounts: () => settingsMounts,
      getChatMounts: () => chatMounts,
      getBotMounts: () => botMounts,
      triggerNotification: (id: string, alertId?: string) => triggerNotification!(id, alertId),
    };
  }

  beforeEach(() => {
    state.sessions = [
      {
        id: 'main-task',
        title: 'Main Task',
        status: 'active',
        workingDir: 'd:/ai/project',
        workspaceKind: 'project',
        updatedAt: '2026-06-15T00:00:02.000Z',
      } as Session,
      {
        id: 'same-dir-task',
        title: 'Same Dir Task',
        status: 'active',
        workingDir: 'd:/ai/project',
        workspaceKind: 'project',
        updatedAt: '2026-06-15T00:00:01.000Z',
      } as Session,
    ];
  });

  it('guards clicking Settings with unsaved edits on cancel and discard without half-opening Settings', async () => {
    const app = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    await screen.findByRole('alertdialog');
    expect(app.getSettingsMounts()).toBe(0);
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(app.getSettingsMounts()).toBe(0);
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');
    expect((await getVisibleEditor()).state.doc.toString()).toBe('original unsaved');
    expect(writeFile).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: "Don't save" }));
    await waitFor(() => expect(screen.getByTestId('route-location').textContent).toBe('/settings'));
    expect(app.getSettingsMounts()).toBe(1);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('saves before leaving to Settings and stays on save failure', async () => {
    const app = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    writeFile.mockResolvedValueOnce({ ok: false, message: 'disk full' });
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'Save and switch' }));

    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(app.getSettingsMounts()).toBe(0);
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');
    expect((await getVisibleEditor()).state.doc.toString()).toBe('original unsaved');

    const pendingSave = Promise.withResolvers<void>();
    writeFile.mockImplementationOnce(async ({ workdir, relPath, content }: { workdir: string; relPath: string; content: string }) => {
      await pendingSave.promise;
      disk.set(diskKey(workdir, relPath), content);
      return { ok: true, size: content.length, mtimeMs: 2 };
    });

    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: 'Save and switch' }));

    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(2));
    expect(app.getSettingsMounts()).toBe(0);
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');

    await act(async () => { pendingSave.resolve(); });
    await waitFor(() => expect(screen.getByTestId('route-location').textContent).toBe('/settings'));
    expect(app.getSettingsMounts()).toBe(1);
    expect(writeFile).toHaveBeenLastCalledWith(expect.objectContaining({
      workdir: 'd:/ai/project',
      relPath: 'notes.txt',
      content: 'original unsaved',
    }));
  });

  it('guards clicking a system notification without half-opening or consuming alert on cancel, and leaves on discard', async () => {
    const app = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    act(() => { app.triggerNotification('other-task'); });
    await screen.findByRole('alertdialog');
    expect(app.getChatMounts()).toBe(0);
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(app.getChatMounts()).toBe(0);
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');
    expect((await getVisibleEditor()).state.doc.toString()).toBe('original unsaved');

    act(() => { app.triggerNotification('bot-session', 'alert-42'); });
    await screen.findByRole('alertdialog');
    expect(app.getBotMounts()).toBe(0);
    expect(app.consumeAlert).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(app.getBotMounts()).toBe(0);
    expect(app.consumeAlert).not.toHaveBeenCalled();
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');

    act(() => { app.triggerNotification('bot-session', 'alert-42'); });
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: "Don't save" }));
    await waitFor(() =>
      expect(screen.getByTestId('route-location').textContent).toBe('/bots/bot-1/session/bot-session'),
    );
    expect(app.getBotMounts()).toBe(1);
    expect(app.consumeAlert).toHaveBeenCalledWith('bot-session', 'alert-42');
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('clears a queued notification prompt when a confirmed file switch wins', async () => {
    const app = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    fireEvent.click(screen.getByRole('button', { name: 'Open other.txt' }));
    await screen.findByRole('alertdialog');
    act(() => { app.triggerNotification('other-task'); });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByRole('button', { name: "Don't save" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    } finally {
      vi.useRealTimers();
    }

    await waitFor(() =>
      expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=other.txt'),
    );
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(app.getChatMounts()).toBe(0);
    expect(writeFile).not.toHaveBeenCalled();

    act(() => { app.triggerNotification('other-task'); });
    await waitFor(() => expect(app.getChatMounts()).toBe(1));
  });

  it('leaves immediately without prompting when there are no unsaved edits', async () => {
    const app = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    const editor = await getVisibleEditor();
    await waitFor(() => expect(editor.state.doc.toString()).toBe('original'));

    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    await waitFor(() => expect(screen.getByTestId('route-location').textContent).toBe('/settings'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(app.getSettingsMounts()).toBe(1);

    await act(async () => { await app.router.navigate('/cc-agent/files/main-task?file=notes.txt'); });
    const reloaded = await getVisibleEditor();
    await waitFor(() => expect(reloaded.state.doc.toString()).toBe('original'));

    act(() => { app.triggerNotification('other-task'); });
    await waitFor(() => expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/other-task'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(app.getChatMounts()).toBe(1);
  });

  it('does not double-prompt when discarding via Back to projects and does not prompt for same-folder session tabs', async () => {
    renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    fireEvent.click(screen.getByText('Same Dir Task'));
    await waitFor(() =>
      expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/same-dir-task?file=notes.txt'),
    );
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect((await getVisibleEditor()).state.doc.toString()).toBe('original unsaved');

    fireEvent.click(screen.getByRole('button', { name: i18n.t('ccAgent.workdirBrowse.backToProjects') }));
    await screen.findByRole('alertdialog');
    fireEvent.click(screen.getByRole('button', { name: "Don't save" }));
    await waitFor(() => expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('bypasses confirmation on account switch and resets an open confirm dialog without committing stale Settings', async () => {
    setDataOwnerGeneration('account-a');
    const first = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    act(() => {
      setDataOwnerGeneration('account-b');
      void first.router.navigate('/cc-agent', { replace: true });
    });
    await waitFor(() => expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(writeFile).not.toHaveBeenCalled();

    first.view.unmount();
    first.router.dispose();

    setDataOwnerGeneration('account-b');
    const second = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    await screen.findByRole('alertdialog');
    expect(second.getSettingsMounts()).toBe(0);
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');

    act(() => {
      setDataOwnerGeneration(null);
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');
    expect(second.getSettingsMounts()).toBe(0);

    act(() => {
      void second.router.navigate('/login', { replace: true });
    });
    await waitFor(() => expect(screen.getByTestId('route-location').textContent).toBe('/login'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(second.getSettingsMounts()).toBe(0);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('resets an open confirm dialog when data owner becomes invalid and guards unsaved edits after remounting', async () => {
    setDataOwnerGeneration('account-a', 10);
    const first = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    await screen.findByRole('alertdialog');
    expect(first.getSettingsMounts()).toBe(0);

    act(() => {
      setDataOwnerGeneration(null);
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');
    expect(first.getSettingsMounts()).toBe(0);

    first.view.unmount();
    first.router.dispose();

    setDataOwnerGeneration('account-a', 10);
    const remounted = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' after-remount');

    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    await screen.findByRole('alertdialog');
    expect(remounted.getSettingsMounts()).toBe(0);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');
    expect((await getVisibleEditor()).state.doc.toString()).toBe('original after-remount');
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('keeps guarding unsaved edits after the same account refreshes its session', async () => {
    setDataOwnerGeneration('account-a', 10);
    const app = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    act(() => { setDataOwnerGeneration('account-a', 11); });
    fireEvent.click(screen.getByRole('button', { name: 'Open Settings' }));
    await screen.findByRole('alertdialog');
    expect(app.getSettingsMounts()).toBe(0);

    act(() => { setDataOwnerGeneration('account-a', 12); });
    fireEvent.click(screen.getByRole('button', { name: "Don't save" }));
    await waitFor(() => expect(screen.getByTestId('route-location').textContent).toBe('/settings'));
    expect(app.getSettingsMounts()).toBe(1);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it('does not commit a blocked notification navigation or consume its alert when the account switches', async () => {
    setDataOwnerGeneration('account-a');
    const app = renderDataRouterApp('/cc-agent/files/main-task?file=notes.txt');
    await editAndVerifyDirty('original', ' unsaved');

    act(() => { app.triggerNotification('bot-session', 'alert-99'); });
    await screen.findByRole('alertdialog');
    expect(app.getBotMounts()).toBe(0);
    expect(app.consumeAlert).not.toHaveBeenCalled();

    act(() => {
      setDataOwnerGeneration(null);
      setDataOwnerGeneration('account-b');
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/main-task?file=notes.txt');
    expect(app.getBotMounts()).toBe(0);
    expect(app.consumeAlert).not.toHaveBeenCalled();

    act(() => {
      void app.router.navigate('/cc-agent', { replace: true });
    });
    await waitFor(() => expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(app.getBotMounts()).toBe(0);
    expect(app.consumeAlert).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });
});
