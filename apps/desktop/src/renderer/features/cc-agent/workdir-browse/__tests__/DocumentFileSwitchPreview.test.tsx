// @vitest-environment jsdom

import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate, useParams } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { FileLightbox } from '@/components/chat/FileLightbox';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { i18n } from '@/i18n';
import { WorkdirBrowseRoute } from '../WorkdirBrowseRoute';
import { WorkdirBrowseSidebar } from '../WorkdirBrowseSidebar';

const sessionId = 'doc-preview-switch';
const alternateSessionId = 'doc-preview-alternate';
const alternatePath = 'another-document.txt';
const documentPath = 'current.txt';
const nextPath = 'next.txt';
const previewPath = 'chat-preview.txt';
const previewText = 'A read-only file opened from the chat rail';
const sessionFixture = vi.hoisted(() => ({
  sessions: [
    { id: 'doc-preview-switch', title: 'Document task', status: 'active', workingDir: '/doc-preview-switch', workspaceKind: 'project' },
    { id: 'doc-preview-alternate', title: 'Second document task', status: 'active', workingDir: '/other-document-workspace', workspaceKind: 'project' },
  ],
  empty: [],
}));

vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({
  sessions: sessionFixture.sessions, patchLocal: vi.fn(), refreshSessions: vi.fn(),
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

function FileWorkspace() {
  const { search } = useLocation();
  const navigate = useNavigate();
  const { sessionId: activeId } = useParams();
  const active = sessionFixture.sessions.find(session => session.id === activeId)!;
  const [preview, setPreview] = useState(false);
  return (
    <ChatSessionFileProvider value={{ sessionId: active.id, workingDir: active.workingDir, origin: { kind: 'local' } }}>
      <aside aria-label="Documents tree">
        <WorkdirBrowseSidebar key={active.workingDir} sessionId={active.id} workdir={active.workingDir} displayName="Documents"
          projectKey={null} switchProjects={[]} />
      </aside>
      <main aria-label="Documents editor"><WorkdirBrowseRoute /></main>
      <button type="button" onClick={() => setPreview(true)}>Open chat file preview</button>
      <button type="button" onClick={() => navigate(`/cc-agent/files/${alternateSessionId}?file=${alternatePath}`)}>
        Open second workspace
      </button>
      <output aria-label="Current location">{search}</output>
      {preview && <FileLightbox filePath={active.workingDir + '/' + previewPath} onClose={() => setPreview(false)} />}
    </ChatSessionFileProvider>
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountWorkspace() {
  await i18n.changeLanguage('en');
  const writeFile = vi.fn().mockResolvedValue({ ok: true, size: 64, mtimeMs: 2 });
  const readFile = vi.fn(async ({ relPath }: { relPath: string }) => ({
    ok: true, data: { kind: 'text', relPath, content: relPath === previewPath ? previewText : relPath, size: relPath.length, mtimeMs: 1, truncated: false },
  }));
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => [documentPath, nextPath, alternatePath].map(name => ({ name, type: 'file', relPath: name, size: name.length, mtimeMs: 1 })),
      startWatch: vi.fn(), stopWatch: vi.fn(), onEvent: () => () => {}, readFile, writeFile,
    },
    search: { onEvent: () => () => {} },
    onSelectionContextMenuAddToChat: () => () => {},
    setForegroundLightboxOpen: vi.fn(),
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  const view = render(
    <ConfirmDialogProvider>
      <MemoryRouter initialEntries={[`/cc-agent/files/${sessionId}?file=${documentPath}`]}>
        <Routes><Route path="/cc-agent/files/:sessionId" element={<FileWorkspace />} /></Routes>
      </MemoryRouter>
    </ConfirmDialogProvider>,
  );
  const next = await within(screen.getByRole('complementary', { name: 'Documents tree' }))
    .findByRole('button', { name: nextPath });
  const getEditor = () => waitFor(() => {
    const editorDom = view.container.querySelector<HTMLElement>('main .cm-editor');
    expect(editorDom).not.toBeNull();
    return EditorView.findFromDOM(editorDom!)!;
  });
  return { view, next, getEditor, readFile, writeFile };
}

it.each([
  { afterPreview: false, action: 'cancel' },
  { afterPreview: true, action: 'cancel' },
  { afterPreview: true, action: 'tertiary' },
  { afterPreview: true, action: 'saveAndSwitch' },
] as const)('protects the document draft after preview=$afterPreview for $action', async ({ afterPreview, action }) => {
  const { view, next, getEditor, readFile, writeFile } = await mountWorkspace();
  const editor = await getEditor();
  await act(async () => {
    editor.dispatch({ changes: { from: editor.state.doc.length, insert: ' edited' } });
  });
  if (afterPreview) {
    fireEvent.click(screen.getByRole('button', { name: 'Open chat file preview' }));
    const preview = await screen.findByRole('dialog', { name: previewPath });
    await within(preview).findByText(previewText);
    expect(readFile).toHaveBeenCalledWith(expect.objectContaining({ relPath: previewPath }));
    await act(async () => { fireEvent.click(within(preview).getByRole('button', { name: 'Close' })); });
    expect(screen.queryByRole('dialog', { name: previewPath })).toBeNull();
  }
  expect(editor.state.doc.toString()).toBe(documentPath + ' edited');
  expect(writeFile).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(next); });
  expect(screen.getByLabelText('Current location').textContent).toBe(`?file=${documentPath}`);
  const confirmation = screen.getByRole('alertdialog');
  expect(confirmation.textContent).toContain(i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.descriptionSwitchFile', { path: documentPath }));
  await act(async () => {
    fireEvent.click(within(confirmation).getByRole('button', {
      name: i18n.t(`ccAgent.workdirBrowse.confirmSwitchAway.${action}`),
    }));
  });
  if (action === 'cancel') {
    expect(screen.getByLabelText('Current location').textContent).toBe(`?file=${documentPath}`);
    expect(editor.state.doc.toString()).toBe(documentPath + ' edited');
  } else {
    expect(screen.getByLabelText('Current location').textContent).toBe(`?file=${nextPath}`);
    await waitFor(() => {
      const nextEditor = EditorView.findFromDOM(view.container.querySelector<HTMLElement>('main .cm-editor')!)!;
      expect(nextEditor.state.doc.toString()).toBe(nextPath);
    });
  }
  if (action === 'saveAndSwitch') {
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      relPath: documentPath, content: documentPath + ' edited',
    }));
  } else {
    expect(writeFile).not.toHaveBeenCalled();
  }
});


it('navigates the second workspace tree without consulting the first workspace dirty editor', async () => {
  const { getEditor, writeFile } = await mountWorkspace();
  const firstEditor = await getEditor();
  await act(async () => {
    firstEditor.dispatch({ changes: { from: firstEditor.state.doc.length, insert: ' edited' } });
  });
  expect(firstEditor.state.doc.toString()).toBe(documentPath + ' edited');
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Open second workspace' }));
  });
  expect(screen.getByLabelText('Current location').textContent).toBe(`?file=${alternatePath}`);
  await waitFor(async () => expect((await getEditor()).state.doc.toString()).toBe(alternatePath));
  const next = await within(screen.getByRole('complementary', { name: 'Documents tree' }))
    .findByRole('button', { name: nextPath });
  await act(async () => { fireEvent.click(next); });
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(screen.getByLabelText('Current location').textContent).toBe(`?file=${nextPath}`);
  expect(writeFile).not.toHaveBeenCalled();
});
