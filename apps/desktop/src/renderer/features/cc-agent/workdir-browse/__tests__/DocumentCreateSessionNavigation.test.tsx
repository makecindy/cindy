// @vitest-environment jsdom

import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { Link, MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { getLastCreatedTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { WorkdirBrowseRoute } from '../WorkdirBrowseRoute';
import { WorkdirBrowseSidebar } from '../WorkdirBrowseSidebar';

const sessionId = 'doc-create-session-one';
const createdId = 'doc-create-finished';
const workdir = '/doc-create-fixture';
const documentPath = 'current.txt';
const nextPath = 'other.txt';
const testOwner = 'doc-create-fixture-owner';
const sessionFixture = vi.hoisted(() => ({
  sessions: [{ id: 'doc-create-session-one', title: 'Document task', status: 'active', workingDir: '/doc-create-fixture', workspaceKind: 'project' }],
  empty: [],
  createSession: vi.fn(),
}));

vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({
  sessions: sessionFixture.sessions, patchLocal: vi.fn(), refreshSessions: vi.fn(),
  createSession: sessionFixture.createSession,
}) }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: () => null,
  remoteProjectsStore: { subscribe: () => () => {}, getVisibleMergedRemoteSessions: () => sessionFixture.empty },
}));
vi.mock('@/hooks/useAgentIslandSettings', () => ({ isAgentIslandSupported: () => false }));
vi.mock('@/features/cc-agent/CindyMakeSessionGate', () => ({
  CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({ CCAgentSessionView: () => null }));
vi.mock('@/features/cc-agent/OrcaSplitView', () => ({ OrcaSplitView: () => null }));

function RouteShell() {
  const location = useLocation();
  return (
    <>
      <nav><Link to="/elsewhere">Leave document workspace</Link></nav>
      <output aria-label="Location">{location.pathname + location.search}</output>
      <Routes>
        <Route path="/cc-agent/files/:sessionId" element={
          <>
            <aside aria-label="Documents tree">
              <WorkdirBrowseSidebar sessionId={sessionId} workdir={workdir} displayName="Documents"
                projectKey={null} switchProjects={[]} />
            </aside>
            <main aria-label="Documents workspace"><WorkdirBrowseRoute /></main>
          </>
        } />
        <Route path="/elsewhere" element={<main aria-label="Elsewhere">Other page</main>} />
      </Routes>
    </>
  );
}

beforeEach(() => {
  window.localStorage.clear();
  setDataOwnerGeneration(testOwner);
  sessionFixture.sessions = [{ id: sessionId, title: 'Document task', status: 'active', workingDir: workdir, workspaceKind: 'project' }];
  sessionFixture.createSession.mockReset();
});

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['same route', 'another file', 'left document mode', 'returned to original file'] as const)(
  'only follows a delayed task creation while the initiating route is active (%s)', async (scenario) => {
    await i18n.changeLanguage('en');
    const pendingCreate = Promise.withResolvers<{ id: string }>();
    sessionFixture.createSession.mockReturnValue(pendingCreate.promise);
    const writeFile = vi.fn().mockResolvedValue({ ok: true, size: 64, mtimeMs: 2 });
    vi.stubGlobal('electronAPI', {
      fileBrowser: {
        listDir: async () => [documentPath, nextPath].map(name => ({ name, type: 'file', relPath: name, size: name.length, mtimeMs: 1 })),
        startWatch: vi.fn(), stopWatch: vi.fn(), onEvent: () => () => {}, writeFile,
        readFile: async ({ relPath }: { relPath: string }) => ({
          ok: true, data: { kind: 'text', relPath, content: relPath, size: relPath.length, mtimeMs: 1, truncated: false },
        }),
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
    const view = render(
      <ConfirmDialogProvider>
        <MemoryRouter initialEntries={[`/cc-agent/files/${sessionId}?file=${documentPath}`]}>
          <RouteShell />
        </MemoryRouter>
      </ConfirmDialogProvider>,
    );
    const openMenu = await screen.findByRole('button', { name: i18n.t('ccAgent.workdirBrowse.sessionTabs.newSession') });
    openMenu.focus();
    fireEvent.keyDown(openMenu, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Claude' }));
    expect(sessionFixture.createSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ workingDir: workdir }));
    expect(screen.getByLabelText('Location').textContent).toBe(`/cc-agent/files/${sessionId}?file=${documentPath}`);
    let editedDocument: EditorView | undefined;
    if (scenario === 'another file' || scenario === 'returned to original file') {
      const next = await within(screen.getByRole('complementary', { name: 'Documents tree' }))
        .findByRole('button', { name: nextPath });
      await act(async () => { fireEvent.click(next); });
      const editor = await waitFor(() => {
        const node = view.container.querySelector<HTMLElement>('main .cm-editor');
        const current = node ? EditorView.findFromDOM(node) : null;
        expect(current?.state.doc.toString()).toBe(nextPath);
        return current!;
      });
      expect(screen.getByLabelText('Location').textContent).toBe(`/cc-agent/files/${sessionId}?file=${nextPath}`);
      if (scenario === 'another file') {
        editedDocument = editor;
        act(() => { editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' unsaved addition' } }); });
        expect(editor.state.doc.toString()).toBe(nextPath + ' unsaved addition');
      } else {
        const original = await within(screen.getByRole('complementary', { name: 'Documents tree' }))
          .findByRole('button', { name: documentPath });
        await act(async () => { fireEvent.click(original); });
        expect(screen.getByLabelText('Location').textContent).toBe(`/cc-agent/files/${sessionId}?file=${documentPath}`);
      }
    }
    if (scenario === 'left document mode') {
      await act(async () => { fireEvent.click(screen.getByRole('link', { name: 'Leave document workspace' })); });
      expect(screen.getByLabelText('Location').textContent).toBe('/elsewhere');
    }
    await act(async () => {
      sessionFixture.sessions = [...sessionFixture.sessions, {
        id: createdId, title: 'Created task', status: 'active', workingDir: workdir, workspaceKind: 'project',
      }];
      pendingCreate.resolve({ id: createdId });
    });
    expect(getLastCreatedTaskWorkspace(testOwner)?.workingDir).toBe(workdir);
    const expected = scenario === 'another file' ? `/cc-agent/files/${sessionId}?file=${nextPath}`
      : scenario === 'left document mode' ? '/elsewhere'
      : scenario === 'returned to original file' ? `/cc-agent/files/${sessionId}?file=${documentPath}`
      : `/cc-agent/files/${createdId}?file=${documentPath}`;
    expect(screen.getByLabelText('Location').textContent).toBe(expected);
    if (scenario === 'another file') expect(editedDocument?.state.doc.toString()).toBe(nextPath + ' unsaved addition');
    expect(writeFile).not.toHaveBeenCalled();
  },
);
