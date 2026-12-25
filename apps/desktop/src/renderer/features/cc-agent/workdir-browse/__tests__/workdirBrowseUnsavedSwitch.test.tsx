// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { i18n } from '@/i18n';
import type { Session } from '@/lib/ccAgent.types';
import { WorkdirBrowseRoute } from '../WorkdirBrowseRoute';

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
vi.mock('../FileTabsBar', () => ({ FileTabsBar: () => null }));

const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
const disk = new Map<string, string>();
const writeFile = vi.fn();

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
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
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
