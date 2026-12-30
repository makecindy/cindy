// @vitest-environment jsdom
import { EditorView } from '@codemirror/view';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode, useState, type ReactNode } from 'react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { i18n } from '@/i18n';
import type { Session } from '@/lib/ccAgent.types';
import { toast } from '@/lib/toast';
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

const WORKDIR = '/repo-rename-dirty';
const scrollToDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
const disk = new Map<string, string>();
const writeFile = vi.fn();
const renameEntry = vi.fn();
const deviceLinkInvoke = vi.fn();

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="route-location">{`${loc.pathname}${loc.search}`}</div>;
}

function listDirFromDisk(relPath: string) {
  const prefix = relPath ? `${relPath}/` : '';
  const dirs = new Set<string>();
  const files: Array<{ name: string; relPath: string; type: 'file' | 'directory'; size: number; mtimeMs: number }> = [];
  for (const key of disk.keys()) {
    if (!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash >= 0) {
      dirs.add(rest.slice(0, slash));
    } else {
      files.push({ name: rest, relPath: key, type: 'file', size: (disk.get(key) ?? '').length, mtimeMs: 1 });
    }
  }
  const dirEntries = [...dirs].map((name) => ({
    name,
    relPath: prefix ? `${prefix}${name}` : name,
    type: 'directory' as const,
    size: 0,
    mtimeMs: 1,
  }));
  return [...dirEntries, ...files];
}

function WorkspaceHost({
  initialEntry,
  strict = false,
}: {
  initialEntry: string;
  strict?: boolean;
}) {
  const [deviceId, setDeviceId] = useState<string | null>(null);
  function Inner() {
    const navigate = useNavigate();
    return (
      <>
        <LocationProbe />
        <button type="button" data-testid="jump-other" onClick={() => navigate('/cc-agent/files/task-1?file=other.txt')}>
          jump-other
        </button>
        <button type="button" data-testid="switch-device" onClick={() => setDeviceId('dev-2')}>
          switch-device
        </button>
        <WorkdirBrowseSidebar
          sessionId="task-1"
          workdir={WORKDIR}
          deviceId={deviceId}
          displayName="Repo"
          projectKey={null}
          switchProjects={[]}
        />
        <Routes>
          <Route path="/cc-agent/files/:sessionId" element={<WorkdirBrowseRoute />} />
        </Routes>
      </>
    );
  }
  const tree = (
    <ConfirmDialogProvider>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Inner />
      </MemoryRouter>
    </ConfirmDialogProvider>
  );
  return strict ? <StrictMode>{tree}</StrictMode> : tree;
}

async function getVisibleEditor(): Promise<EditorView> {
  const node = await waitFor(() => {
    const found = document.querySelector<HTMLElement>('.cm-editor');
    expect(found).not.toBeNull();
    return found!;
  });
  return EditorView.findFromDOM(node)!;
}

async function editCurrentFile(expectedInitial: string, appendText: string) {
  const editor = await getVisibleEditor();
  await waitFor(() => expect(editor.state.doc.toString()).toBe(expectedInitial));
  await act(async () => {
    editor.dispatch({ changes: { from: editor.state.doc.length, insert: appendText } });
  });
  expect(editor.state.doc.toString()).toBe(expectedInitial + appendText);
  return editor;
}

async function submitTreeRename(entryName: string, nextName: string) {
  const btn = await screen.findByRole('button', { name: entryName });
  fireEvent.contextMenu(btn);
  fireEvent.click(await screen.findByText(i18n.t('ccAgent.workdirBrowse.treeMenu.rename')));
  const input = await waitFor(() => {
    const found = Array.from(document.querySelectorAll<HTMLInputElement>('input')).find(
      (el) => el.value === entryName,
    );
    expect(found).toBeTruthy();
    return found!;
  });
  fireEvent.change(input, { target: { value: nextName } });
  fireEvent.keyDown(input, { key: 'Enter' });
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  disk.clear();
  disk.set('notes.txt', 'original content');
  disk.set('other.txt', 'other content');
  disk.set('docs/spec.txt', 'spec v1');
  state.sessions = [
    {
      id: 'task-1',
      title: 'Task 1',
      status: 'active',
      workingDir: WORKDIR,
      workspaceKind: 'project',
      updatedAt: '2026-12-31T00:00:00.000Z',
    } as Session,
  ];
  writeFile.mockReset().mockImplementation(async ({ relPath, content }: { relPath: string; content: string }) => {
    disk.set(relPath, content);
    return { ok: true, size: content.length, mtimeMs: 2 };
  });
  renameEntry.mockReset().mockImplementation(async ({ fromRel, toRel }: { fromRel: string; toRel: string }) => {
    const updates: Array<[string, string]> = [];
    for (const [k, v] of disk.entries()) {
      if (k === fromRel) {
        updates.push([toRel, v]);
        disk.delete(k);
      } else if (k.startsWith(`${fromRel}/`)) {
        updates.push([`${toRel}/${k.slice(fromRel.length + 1)}`, v]);
        disk.delete(k);
      }
    }
    for (const [k, v] of updates) disk.set(k, v);
    return { ok: true };
  });
  deviceLinkInvoke.mockReset().mockImplementation(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel !== 'file-browser:remote-op') return undefined;
    const payload = args[0] as { op?: string; relPath?: string } | undefined;
    if (payload?.op === 'listDir') return listDirFromDisk(payload.relPath ?? '');
    if (payload?.op === 'renameEntry') return { ok: true };
    return undefined;
  });
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    deviceLink: {
      invoke: deviceLinkInvoke,
      onPresenceChanged: () => () => {},
      onStatusChanged: () => () => {},
      onRemotePush: () => () => {},
    },
    fileBrowser: {
      listDir: async ({ relPath }: { relPath: string }) => listDirFromDisk(relPath),
      startWatch: vi.fn().mockResolvedValue(undefined),
      stopWatch: vi.fn().mockResolvedValue(undefined),
      onEvent: () => () => {},
      stat: async ({ relPath }: { relPath: string }) => ({ mtimeMs: 1, size: (disk.get(relPath) ?? '').length }),
      readFile: async ({ relPath }: { relPath: string }) => ({
        ok: true,
        data: {
          kind: 'text',
          relPath,
          content: disk.get(relPath) ?? '',
          size: (disk.get(relPath) ?? '').length,
          mtimeMs: 1,
          truncated: false,
        },
      }),
      cachePut: async () => undefined,
      writeFile,
      renameEntry,
    },
    search: { onEvent: () => () => {} },
    onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  Object.defineProperty(HTMLElement.prototype, 'scrollTo', { configurable: true, value: vi.fn() });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (scrollToDescriptor) Object.defineProperty(HTMLElement.prototype, 'scrollTo', scrollToDescriptor);
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo');
});

describe('WorkdirBrowseSidebar rename with unsaved edits', () => {
  it('prompts before renaming the active dirty file and saves edits before renaming on confirm', async () => {
    render(<WorkspaceHost initialEntry="/cc-agent/files/task-1?file=notes.txt" />);
    await editCurrentFile('original content', ' + saved');

    await submitTreeRename('notes.txt', 'notes-v2.txt');
    const dialog = await screen.findByRole('alertdialog');
    expect(renameEntry).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save and switch' }));

    await waitFor(() =>
      expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/task-1?file=notes-v2.txt'),
    );
    expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({
      workdir: WORKDIR,
      relPath: 'notes.txt',
      content: 'original content + saved',
    }));
    expect(renameEntry).toHaveBeenCalledWith({
      workdir: WORKDIR,
      remoteHostId: null,
      fromRel: 'notes.txt',
      toRel: 'notes-v2.txt',
    });
    expect(writeFile.mock.invocationCallOrder[0]).toBeLessThan(renameEntry.mock.invocationCallOrder[0]);
    expect(disk.get('notes-v2.txt')).toBe('original content + saved');
    const editorAfter = await getVisibleEditor();
    await waitFor(() => expect(editorAfter.state.doc.toString()).toBe('original content + saved'));
  });

  it('prompts before renaming an ancestor folder of the active dirty file and preserves saved edits', async () => {
    render(<WorkspaceHost initialEntry="/cc-agent/files/task-1?file=docs/spec.txt" />);
    await editCurrentFile('spec v1', ' + folder edit');

    await submitTreeRename('docs', 'guides');
    const dialog = await screen.findByRole('alertdialog');
    expect(renameEntry).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Save and switch' }));

    await waitFor(() =>
      expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/task-1?file=guides%2Fspec.txt'),
    );
    expect(writeFile).toHaveBeenCalledWith(expect.objectContaining({
      workdir: WORKDIR,
      relPath: 'docs/spec.txt',
      content: 'spec v1 + folder edit',
    }));
    expect(renameEntry).toHaveBeenCalledWith({
      workdir: WORKDIR,
      remoteHostId: null,
      fromRel: 'docs',
      toRel: 'guides',
    });
    expect(disk.get('guides/spec.txt')).toBe('spec v1 + folder edit');
    const editorAfter = await getVisibleEditor();
    await waitFor(() => expect(editorAfter.state.doc.toString()).toBe('spec v1 + folder edit'));
  });

  it('does not prompt when renaming an unrelated file while the active file has unsaved edits', async () => {
    render(<WorkspaceHost initialEntry="/cc-agent/files/task-1?file=notes.txt" />);
    const editor = await editCurrentFile('original content', ' + still dirty');

    await submitTreeRename('other.txt', 'other-v2.txt');

    await waitFor(() => expect(renameEntry).toHaveBeenCalledWith({
      workdir: WORKDIR,
      remoteHostId: null,
      fromRel: 'other.txt',
      toRel: 'other-v2.txt',
    }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(writeFile).not.toHaveBeenCalled();
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/task-1?file=notes.txt');
    expect(editor.state.doc.toString()).toBe('original content + still dirty');
  });

  it('cancels rename and keeps unsaved edits when the user cancels the confirmation dialog', async () => {
    render(<WorkspaceHost initialEntry="/cc-agent/files/task-1?file=notes.txt" />);
    const editor = await editCurrentFile('original content', ' + keep me');

    await submitTreeRename('notes.txt', 'notes-v2.txt');
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(writeFile).not.toHaveBeenCalled();
    expect(renameEntry).not.toHaveBeenCalled();
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/task-1?file=notes.txt');
    expect(editor.state.doc.toString()).toBe('original content + keep me');
  });

  it('aborts rename and keeps unsaved edits when saving fails before rename', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockReturnValue('err');
    writeFile.mockResolvedValueOnce({ ok: false, message: 'disk full' });
    render(<WorkspaceHost initialEntry="/cc-agent/files/task-1?file=notes.txt" />);
    const editor = await editCurrentFile('original content', ' + unsaved');

    await submitTreeRename('notes.txt', 'notes-v2.txt');
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save and switch' }));

    await waitFor(() => expect(writeFile).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(renameEntry).not.toHaveBeenCalled();
    expect(errorToast).toHaveBeenCalled();
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/task-1?file=notes.txt');
    expect(editor.state.doc.toString()).toBe('original content + unsaved');
  });

  it('preserves draft and active file selection when renameEntry fails after discard', async () => {
    const errorToast = vi.spyOn(toast, 'error').mockReturnValue('err');
    renameEntry.mockResolvedValueOnce({ ok: false, message: 'permission denied' });
    render(<WorkspaceHost initialEntry="/cc-agent/files/task-1?file=notes.txt" />);
    const editor = await editCurrentFile('original content', ' + still here');

    await submitTreeRename('notes.txt', 'notes-v2.txt');
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.tertiary') }));

    await waitFor(() => expect(renameEntry).toHaveBeenCalledOnce());
    expect(errorToast).toHaveBeenCalledWith(
      i18n.t('ccAgent.workdirBrowse.renameFailed', { message: 'permission denied' }),
    );
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/task-1?file=notes.txt');
    expect(editor.state.doc.toString()).toBe('original content + still here');
  });

  it('aborts stale rename when active file changes while confirmation is open', async () => {
    render(<WorkspaceHost initialEntry="/cc-agent/files/task-1?file=docs/spec.txt" />);
    await editCurrentFile('spec v1', ' + draft');

    await submitTreeRename('docs', 'guides');
    const dialog = await screen.findByRole('alertdialog');

    fireEvent.click(screen.getByTestId('jump-other'));
    await waitFor(() =>
      expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/task-1?file=other.txt'),
    );

    fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.tertiary') }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    expect(renameEntry).not.toHaveBeenCalled();
    expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/task-1?file=other.txt');
  });

  it('aborts stale rename when device changes while confirmation is open without leaking to new device', async () => {
    render(<WorkspaceHost initialEntry="/cc-agent/files/task-1?file=docs/spec.txt" />);
    await editCurrentFile('spec v1', ' + draft');

    await submitTreeRename('docs', 'guides');
    const dialog = await screen.findByRole('alertdialog');

    fireEvent.click(screen.getByTestId('switch-device'));
    await waitFor(() => expect(deviceLinkInvoke).toHaveBeenCalledWith(
      'dev-2',
      'file-browser:remote-op',
      [expect.objectContaining({ op: 'listDir' })],
    ));

    fireEvent.click(within(dialog).getByRole('button', { name: i18n.t('ccAgent.workdirBrowse.confirmSwitchAway.tertiary') }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    expect(renameEntry).not.toHaveBeenCalled();
    expect(deviceLinkInvoke).not.toHaveBeenCalledWith(
      'dev-2',
      'file-browser:remote-op',
      [expect.objectContaining({ op: 'renameEntry' })],
    );
  });

  it('routes rename to the new device when deviceId changes on the same workdir', async () => {
    render(<WorkspaceHost initialEntry="/cc-agent/files/task-1?file=notes.txt" />);
    await screen.findByRole('button', { name: 'other.txt' });

    fireEvent.click(screen.getByTestId('switch-device'));
    await waitFor(() => expect(deviceLinkInvoke).toHaveBeenCalledWith(
      'dev-2',
      'file-browser:remote-op',
      [expect.objectContaining({ op: 'listDir' })],
    ));

    await submitTreeRename('other.txt', 'remote-renamed.txt');
    await waitFor(() => expect(deviceLinkInvoke).toHaveBeenCalledWith(
      'dev-2',
      'file-browser:remote-op',
      [expect.objectContaining({
        op: 'renameEntry',
        workdir: WORKDIR,
        remoteHostId: null,
        fromRel: 'other.txt',
        toRel: 'remote-renamed.txt',
      })],
    ));
    expect(renameEntry).not.toHaveBeenCalled();
  });

  it('completes save-and-rename cleanly under React StrictMode remounts', async () => {
    render(<WorkspaceHost initialEntry="/cc-agent/files/task-1?file=notes.txt" strict />);
    await editCurrentFile('original content', ' + strict');

    await submitTreeRename('notes.txt', 'notes-strict.txt');
    const dialog = await screen.findByRole('alertdialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save and switch' }));

    await waitFor(() =>
      expect(screen.getByTestId('route-location').textContent).toBe('/cc-agent/files/task-1?file=notes-strict.txt'),
    );
    expect(renameEntry).toHaveBeenCalledWith({
      workdir: WORKDIR,
      remoteHostId: null,
      fromRel: 'notes.txt',
      toRel: 'notes-strict.txt',
    });
    expect(disk.get('notes-strict.txt')).toBe('original content + strict');
  });
});
