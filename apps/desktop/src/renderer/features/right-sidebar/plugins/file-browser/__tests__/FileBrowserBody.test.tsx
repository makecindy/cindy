// @vitest-environment jsdom
import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { i18n } from '@/i18n';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { dispatchForwardedAppShortcut } from '@/lib/desktopShortcutCommands';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { FileBrowserBody } from '../FileBrowserBody';
import type { FileBrowserState } from '../index';
import '../index';
import { getTabKind } from '../../../registry';
import { saveExpandedSet } from '@/features/cc-agent/workdir-browse/lib/expandedStore';
import { WorkdirBrowseSidebar } from '@/features/cc-agent/workdir-browse/WorkdirBrowseSidebar';

vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/features/cc-agent/workdir-browse/hooks/useConfirmSwitchAwayIfDirty', () => ({
  useConfirmSwitchAwayIfDirty: () => async () => true,
}));
afterEach(() => {
  revokedDevicesStore.clearAll();
  vi.unstubAllGlobals();
});

function mountBrowser(workdir: string, initial: FileBrowserState, save = (_state: FileBrowserState) => {}) {
  function Tab() {
    const [state, setState] = useState(initial);
    return <FileBrowserBody
      ctx={{ sessionId: '', tabId: 'browser', remoteHostId: null, deviceLinkDeviceId: null, workdir,
        patchState: patch => {
          const next = Object.assign({}, state, patch);
          save(next);
          setState(next);
        }, onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} }}
      state={state}
    />;
  }
  return render(<Tab />);
}

function stubProjectSearchBrowser() {
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => [], startWatch: async () => ({ ok: true }), stopWatch: vi.fn(), onEvent: () => () => {},
      readFile: async () => ({ ok: true, data: { relPath: 'a.txt', content: 'abc', size: 3, mtimeMs: 1, truncated: false } }),
      cachePut: vi.fn(),
    },
    search: { onEvent: () => () => {} },
    onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
}

it.each([
  ['keyboard', 'directory'],
  ['forwarded', 'directory'],
  ['keyboard', 'file'],
  ['forwarded', 'file'],
])('routes %s project search to the focused %s group', async (source, kind) => {
  stubProjectSearchBrowser();
  const view = render(<>
    {['left', 'right'].map(tabId => (
      <FileBrowserBody key={tabId} active shellVisible state={{ selectedFilePath: kind === 'file' ? 'a.txt' : null }}
        ctx={{ sessionId: 'split', tabId, remoteHostId: null, deviceLinkDeviceId: null, workdir: '/split-' + kind,
          patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} }} />
    ))}
  </>);
  try {
    const trees = view.getAllByRole('button', { name: i18n.t('ccAgent.workdirBrowse.projectTree') });
    const searches = view.container.querySelectorAll<HTMLInputElement>('[data-workdir-search-input]');
    const targets = kind === 'file'
      ? await waitFor(() => {
        const editors = view.container.querySelectorAll<HTMLElement>('.cm-content');
        expect(editors).toHaveLength(2);
        return editors;
      })
      : view.getAllByPlaceholderText(i18n.t('ccAgent.workdirBrowse.filterDirectory'));
    const metaKey = getAppShortcutPlatform() === 'darwin';
    for (const index of [1, 0]) {
      act(() => targets[index].focus());
      expect(document.activeElement).toBe(targets[index]);
      if (source === 'keyboard') {
        expect(fireEvent.keyDown(targets[index], { key: 'F', code: 'KeyF', shiftKey: true, metaKey, ctrlKey: !metaKey })).toBe(false);
      } else {
        act(() => { expect(dispatchForwardedAppShortcut('search-in-project')).toBe(true); });
      }
      expect(trees[index].getAttribute('aria-expanded')).toBe('true');
      expect(trees[1 - index].getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(searches[index]);
      fireEvent.click(trees[index]);
    }
    act(() => targets[0].focus());
    fireEvent.click(view.getAllByText(i18n.t('ccAgent.workdirBrowse.searchPanel.placeholderSearch'))[1]);
    expect(document.activeElement).toBe(searches[1]);
  } finally {
    view.unmount();
  }
});

it('opens project search only in the visible browser and keeps document focus local', async () => {
  stubProjectSearchBrowser();
  const panels = (active: number, shellVisible = true) => <>
    {[null, 'a.txt'].map((selectedFilePath, index) => (
      <FileBrowserBody key={index} state={{ selectedFilePath }} active={active === index} shellVisible={shellVisible}
        ctx={{ sessionId: 'search', tabId: String(index), remoteHostId: null, deviceLinkDeviceId: null, workdir: '/search-keys',
          patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} }} />
    ))}
    <ConfirmDialogProvider><MemoryRouter>
      <WorkdirBrowseSidebar sessionId="doc" workdir="/docs" remoteHostId={null} displayName="Docs"
        projectKey={null} switchProjects={[]} />
    </MemoryRouter></ConfirmDialogProvider>
  </>;
  const view = render(panels(0));
  try {
    const inputs = view.container.querySelectorAll<HTMLInputElement>('[data-workdir-search-input]');
    const trees = view.getAllByRole('button', { name: i18n.t('ccAgent.workdirBrowse.projectTree') });
    const buttons = view.getAllByText(i18n.t('ccAgent.workdirBrowse.searchPanel.placeholderSearch'));
    const metaKey = getAppShortcutPlatform() === 'darwin';
    for (const index of [0, 1]) {
      await act(async () => { view.rerender(panels(index)); });
      expect(trees[index].getAttribute('aria-expanded')).toBe('false');
      expect(buttons[index].querySelector('kbd')?.textContent).toMatch(/F/i);
      fireEvent.click(buttons[index]);
      expect(document.activeElement).toBe(inputs[index]);
      fireEvent.click(trees[index]);
      fireEvent.keyDown(window, { key: 'F', code: 'KeyF', shiftKey: true, metaKey, ctrlKey: !metaKey });
      expect(trees[index].getAttribute('aria-expanded')).toBe('true');
      expect(trees[1 - index].getAttribute('aria-expanded')).toBe('false');
      expect(document.activeElement).toBe(inputs[index]);
      inputs[index].blur();
      act(() => { expect(dispatchForwardedAppShortcut('search-in-project')).toBe(true); });
      expect(document.activeElement).toBe(inputs[index]);
      fireEvent.click(trees[index]);
    }
    view.rerender(panels(0, false));
    expect(dispatchForwardedAppShortcut('search-in-project')).toBe(false);
    fireEvent(window, new CustomEvent('workdir-open-project-search'));
    expect(document.activeElement).toBe(inputs[2]);
    expect(trees.map(tree => tree.getAttribute('aria-expanded'))).toEqual(['false', 'false']);
  } finally {
    view.unmount();
  }
});

it('locates project search hits in the same editor and across cached files', async () => {
  const relPath = 'notes.txt';
  const content = 'key one\nmiddle\nkey two';
  const readFile = vi.fn(async ({ relPath: path }: { relPath: string }) => {
    const text = path === relPath ? content : 'intro\nkey other';
    return { ok: true, data: { relPath: path, content: text, size: text.length, mtimeMs: 1, truncated: false } };
  });
  const searchId = 'notes';
  const replay = [
    ...[1, 3].map(lineNumber => ({
      type: 'match', searchId, relPath, lineNumber, lineText: content.split('\n')[lineNumber - 1],
      submatches: [{ start: 0, end: 3 }],
    })),
    { type: 'match', searchId, relPath: 'other.txt', lineNumber: 2, lineText: 'key other', submatches: [{ start: 0, end: 3 }] },
    { type: 'end', searchId, truncated: false },
  ];
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => [], startWatch: async () => ({ ok: true }), stopWatch: vi.fn(), onEvent: () => () => {},
      readFile, cachePut: vi.fn(),
    },
    search: { onEvent: () => () => {}, start: async () => ({ ok: true, searchId, replay }) },
    onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  const createRange = vi.spyOn(document, 'createRange').mockImplementation(() =>
    Object.assign(new Range(), { getClientRects: () => [], getBoundingClientRect: () => new DOMRect() }));
  const view = mountBrowser('/search-lines', { selectedFilePath: null });
  try {
    const openSearch = () => fireEvent.click(view.getByLabelText(i18n.t('ccAgent.workdirBrowse.searchPanel.searchFiles')));
    const activeLine = () => view.container.querySelector('.cm-doc-search-active')?.closest('.cm-line')?.textContent;
    fireEvent.click(view.getByText(i18n.t('ccAgent.workdirBrowse.projectTree')));
    openSearch();
    const input = view.container.querySelector('[data-workdir-search-input]')!;
    fireEvent.change(input, { target: { value: ' key ' } });
    fireEvent.click(await view.findByTitle('Line 3'));
    await waitFor(() => expect(activeLine()).toBe('key two'));
    openSearch();
    fireEvent.click(view.getByTitle('Line 2'));
    await waitFor(() => expect(activeLine()).toBe('key other'));
    openSearch();
    fireEvent.click(view.getByTitle('Line 3'));
    await waitFor(() => expect(activeLine()).toBe('key two'));
    expect(readFile).toHaveBeenCalledTimes(2);
    const editor = view.container.querySelector('.cm-editor');
    act(() => { dispatchForwardedAppShortcut('find-in-page'); });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(activeLine()).toBeUndefined();
    openSearch();
    fireEvent.click(view.getByTitle('Line 3'));
    await waitFor(() => expect(activeLine()).toBe('key two'));
    openSearch();
    fireEvent.change(input, { target: { value: 'middle' } });
    fireEvent.click(view.getByTitle('Line 1'));
    await waitFor(() => expect(activeLine()).toBe('key one'));
    expect(view.container.querySelector('.cm-editor')).toBe(editor);
  } finally {
    view.unmount();
    createRange.mockRestore();
    height.mockRestore();
  }
});

it('retries from the displayed subdirectory when the root read failed', async () => {
  const workdir = '/project';
  const onEvent = vi.fn((_listener: (event: { workdir: string; relPath: string }) => void) => () => {});
  let failRoot = false;
  const listDir = vi.fn(async ({ relPath }: { relPath: string }) => {
    if (!relPath && failRoot) throw new Error('offline');
    return relPath ? [] : [{ name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 1 }];
  });
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir, onEvent, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const view = mountBrowser(workdir, { selectedFilePath: null, revealDirPath: 'docs' });
  await waitFor(() => expect(listDir).toHaveBeenCalledWith(expect.objectContaining({ relPath: 'docs' })));
  failRoot = true;
  act(() => {
    for (const [listener] of onEvent.mock.calls) listener({ workdir, relPath: 'changed.txt' });
  });
  const errorText = i18n.t('rightSidebar.fileBrowser.loadFailed');
  const error = await view.findByText(errorText);
  failRoot = false;
  listDir.mockClear();
  fireEvent.click(within(error.parentElement!).getByRole('button'));
  await waitFor(() => expect(listDir.mock.calls.map(([args]) => args.relPath).sort()).toEqual(['', 'docs']));
  expect(view.queryByText(errorText)).toBeNull();
  view.unmount();
});

function mountPeerBrowser(workdir: string, invoke: (...args: never[]) => Promise<unknown>, state: FileBrowserState) {
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      invoke, subscribe: vi.fn(async () => undefined), unsubscribe: vi.fn(async () => undefined),
      onRemotePush: () => () => {}, onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
    },
    fileBrowser: { onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  return render(<FileBrowserBody
    ctx={{ sessionId: 's', tabId: 'revoked', remoteHostId: null, deviceLinkDeviceId: 'peer', workdir,
      patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} }}
    state={state}
  />);
}

it.each(['before the panel opens', 'while the folder is loading'])(
  'shows a failed tree instead of an empty folder when a peer revokes access %s', async when => {
    const workdir = `/peer/${when}`;
    const before = when === 'before the panel opens';
    const invoke = vi.fn(() => new Promise(() => {}));
    if (before) revokedDevicesStore.markRevoked('peer');
    const view = mountPeerBrowser(workdir, invoke, { selectedFilePath: 'notes.txt' });
    if (!before) {
      await waitFor(() => expect(invoke).toHaveBeenCalledWith('peer', expect.anything(), [expect.objectContaining({ relPath: '' })]));
      act(() => revokedDevicesStore.markRevoked('peer'));
    }
    const tree = within(view.container.querySelector<HTMLElement>('.rsb-fbody-tree-pane')!);
    const error = await tree.findByText(i18n.t('rightSidebar.fileBrowser.loadFailed'));
    expect(tree.queryByText(i18n.t('ccAgent.workdirBrowse.treeEmpty'))).toBeNull();
    expect(within(error.parentElement!).getByRole('button')).toBeTruthy();
    view.unmount();
  });

it('keeps an open subfolder visible when access is revoked before the root was read', async () => {
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  const guide = { name: 'guide.txt', relPath: 'docs/guide.txt', type: 'file', size: 1, mtimeMs: 1 };
  const invoke = vi.fn((_deviceId: string, _channel: string, [request]: [{ relPath?: string }]) =>
    request.relPath === 'docs' ? Promise.resolve([guide]) : new Promise(() => {}));
  saveExpandedSet('/peer/subfolder', new Set(['docs']), { showIgnoredDirs: false });
  const view = mountPeerBrowser('/peer/subfolder', invoke, { selectedFilePath: null, currentDirectory: 'docs' });
  try {
    await view.findByText('guide.txt');
    act(() => revokedDevicesStore.markRevoked('peer'));
    const tree = within(view.container.querySelector<HTMLElement>('.rsb-fbody-tree-pane')!);
    expect(tree.getByText(i18n.t('rightSidebar.fileBrowser.loadFailed'))).toBeTruthy();
    expect(view.getAllByText(i18n.t('rightSidebar.fileBrowser.loadFailed'))).toHaveLength(1);
    expect(view.getByText('guide.txt')).toBeTruthy();
    expect(view.queryByText(i18n.t('ccAgent.workdirBrowse.treeEmpty'))).toBeNull();
    act(() => revokedDevicesStore.clearRevoked('peer'));
    expect(view.queryByText(i18n.t('rightSidebar.fileBrowser.loadFailed'))).toBeNull();
    expect(view.queryByText(i18n.t('ccAgent.workdirBrowse.treeEmpty'))).toBeNull();
  } finally {
    view.unmount();
    height.mockRestore();
  }
});

it.each(['file panel', 'document sidebar'])('searches files again after retrying a failed tree in the %s', async surface => {
  const workdir = `/ssh/${surface}`;
  let online = false;
  const listDir = vi.fn(async () => {
    if (!online) throw new Error('offline');
    return [{ name: 'readme.txt', relPath: 'readme.txt', type: 'file', size: 1, mtimeMs: 1 }];
  });
  const listAllFiles = vi.fn(async () => online
    ? { files: ['docs/guide.txt'], truncated: false, elapsedMs: 0 }
    : { files: [], truncated: false, elapsedMs: 0, error: 'offline' });
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir, listAllFiles, onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  const panel = surface === 'file panel';
  const view = render(panel
    ? <FileBrowserBody
      ctx={{ sessionId: 's', tabId: 'ssh-retry', remoteHostId: 'ssh', deviceLinkDeviceId: null, workdir,
        patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} }}
      state={{ selectedFilePath: null }}
    />
    : <ConfirmDialogProvider>
      <MemoryRouter>
        <WorkdirBrowseSidebar sessionId="s" workdir={workdir} remoteHostId="ssh" displayName="SSH"
          projectKey={null} switchProjects={[]} />
      </MemoryRouter>
    </ConfirmDialogProvider>);
  try {
    if (panel) fireEvent.click(view.getByRole('button', { name: i18n.t('ccAgent.workdirBrowse.projectTree'), expanded: false }));
    const tree = within(panel ? view.container.querySelector<HTMLElement>('.rsb-fbody-tree-pane')! : view.container);
    const failed = i18n.t('rightSidebar.fileBrowser.loadFailed');
    await tree.findByText(failed);
    const filter = tree.getByPlaceholderText(i18n.t('rightSidebar.fileBrowser.filterPlaceholder'));
    fireEvent.change(filter, { target: { value: 'guide' } });
    await tree.findByText(i18n.t('rightSidebar.fileBrowser.filterIndexFailed'));
    fireEvent.change(filter, { target: { value: '' } });
    online = true;
    fireEvent.click(within((await tree.findByText(failed)).parentElement!).getByRole('button'));
    await tree.findByText('readme.txt');
    expect(listAllFiles).toHaveBeenCalledTimes(1);
    fireEvent.change(filter, { target: { value: 'guide' } });
    expect(await tree.findByText('guide.txt')).toBeTruthy();
    expect(listAllFiles).toHaveBeenCalledTimes(2);
  } finally {
    view.unmount();
    height.mockRestore();
  }
});

it('reopens the saved directory even when its tree was collapsed before handoff', async () => {
  const workdir = '/handoff';
  const listDir = vi.fn(async ({ relPath }: { relPath: string }) => {
    if (relPath === 'docs') return [{ name: 'draft', relPath: 'docs/draft', type: 'directory', size: 0, mtimeMs: 1 }];
    return relPath ? [] : [{ name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 1 }];
  });
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir, onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const save = vi.fn();
  const view = mountBrowser(workdir, { selectedFilePath: null, revealDirPath: 'docs/draft' }, save);
  fireEvent.click(await view.findByRole('button', { name: 'docs' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ currentDirectory: 'docs' })));
  view.unmount();
  saveExpandedSet(workdir, new Set(), { showIgnoredDirs: false });
  listDir.mockClear();
  const hydrate = getTabKind('file-browser')!.hydrateState!;
  const saved = hydrate(JSON.parse(JSON.stringify(save.mock.lastCall![0]))) as FileBrowserState;
  const reopened = mountBrowser(workdir, saved);
  await waitFor(() => expect(listDir).toHaveBeenCalledWith(expect.objectContaining({ relPath: 'docs' })));
  expect(reopened.queryByText(i18n.t('rightSidebar.fileBrowser.loadFailed'))).toBeNull();
  reopened.unmount();
});

it.each([
  { form: 'NFD', filename: '资料 (cafe\u0301).TXT', query: 'CAFÉ' },
  { form: 'NFC', filename: '资料 (café).TXT', query: 'CAFE\u0301' },
])('filters the current directory across Unicode forms and opens the original $form path', async ({ form, filename, query }) => {
  const plain = '资料 (cafe).TXT';
  const entries = [plain, filename].map(name => ({ name, relPath: name, type: 'file', size: 4, mtimeMs: 1 }));
  const readFile = vi.fn(async () => ({
    ok: true, data: { relPath: filename, content: 'text', size: 4, mtimeMs: 1, truncated: false },
  }));
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir: async () => entries, readFile, onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(600);
  const save = vi.fn();
  let view: ReturnType<typeof mountBrowser> | undefined;
  try {
    view = mountBrowser(`/unicode-${form}`, { selectedFilePath: null }, save);
    await view.findByText(filename);
    const input = view.getByPlaceholderText(i18n.t('ccAgent.workdirBrowse.filterDirectory'));
    fireEvent.change(input, { target: { value: 'cafe' } });
    expect(view.queryByText(filename)).toBeNull();
    expect(view.getByText(plain)).toBeTruthy();
    fireEvent.change(input, { target: { value: query } });
    expect(view.queryByText(plain)).toBeNull();
    fireEvent.click(view.getByText(filename));
    await waitFor(() => expect(readFile).toHaveBeenCalledWith(expect.objectContaining({ relPath: filename })));
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ selectedFilePath: filename }));
  } finally {
    view?.unmount();
    height.mockRestore();
  }
});

it('restores the selected HTML view after the preview must be recreated', async () => {
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => [], onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn(),
      readFile: async () => ({ ok: true, data: { content: '<p>draft</p>', size: 12, mtimeMs: 1, truncated: false } }),
    },
    search: { onEvent: () => () => {} }, onRsbBrowserCommand: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const save = vi.fn();
  const view = mountBrowser('/html-mode', { selectedFilePath: 'draft.html' }, save);
  fireEvent.click(await view.findByRole('button', { name: i18n.t('ccAgent.workdirBrowse.previewFile') }));
  await waitFor(() => expect(document.querySelector('webview')?.getAttribute('src')).toContain('draft.html'));
  view.unmount();
  const hydrate = getTabKind('file-browser')!.hydrateState!;
  const saved = hydrate(JSON.parse(JSON.stringify(save.mock.lastCall![0]))) as FileBrowserState;
  const reopened = mountBrowser('/html-mode', saved, save);
  await waitFor(() => expect(document.querySelector('webview')?.getAttribute('src')).toContain('draft.html'));
  fireEvent.click(reopened.getByRole('button', { name: i18n.t('chat.markdownRenderer.viewSourceFile') }));
  expect(document.querySelector('webview')).toBeNull();
  expect(hydrate(save.mock.lastCall![0])).not.toHaveProperty('previewHtmlPath');
  reopened.unmount();
});

it('pauses remote directory reads while the sidebar preview is hidden', async () => {
  const workdir = '/remote/notes';
  type Notice = { workdir: string; relPath: string; type: string };
  const listeners = new Set<(event: Notice) => void>();
  const listDir = vi.fn(async () => []);
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir, startWatch: vi.fn(), stopWatch: vi.fn(),
      onEvent: (fn: (event: Notice) => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      previewHtml: vi.fn().mockResolvedValue({ url: 'http://localhost/draft.html' }),
      cancelHtmlPreview: vi.fn().mockResolvedValue({ ok: true }),
    }, search: { onEvent: () => () => {} }, onRsbBrowserCommand: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const ctx = { sessionId: 'ssh-notes', tabId: 'remote-preview', remoteHostId: 'ssh', deviceLinkDeviceId: null,
    workdir, patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} };
  const state = { selectedFilePath: 'draft.html', previewHtmlPath: 'draft.html' };
  const view = render(<FileBrowserBody ctx={ctx} state={state} active={false} />);
  expect(listDir).not.toHaveBeenCalled();
  view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
  await waitFor(() => expect(listDir).toHaveBeenCalledTimes(1));
  const guest = document.querySelector('webview');
  expect(guest).not.toBeNull();
  view.rerender(<FileBrowserBody ctx={ctx} state={state} active shellVisible={false} />);
  listDir.mockClear();
  await act(async () => {
    window.dispatchEvent(new Event('focus'));
    for (const notify of listeners) notify({ workdir, relPath: 'new.txt', type: 'add' });
    await new Promise(resolve => setTimeout(resolve, 75));
  });
  expect(listDir).not.toHaveBeenCalled();
  view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
  await waitFor(() => expect(listDir).toHaveBeenCalledTimes(1));
  expect(document.querySelector('webview')).toBe(guest);
  view.unmount();
});

it.each([null, 'ssh'])('pauses the video on hide and keeps its position on return (remote=%s)', async remoteHostId => {
  const relPath = 'recording.mp4';
  let mtimeMs = 1;
  const readFile = vi.fn(async () => ({ ok: false, code: 'BINARY_FILE' }));
  const onEvent = vi.fn((_listener: (event: { workdir: string; relPath: string; type: string }) => void) => () => {});
  const fetchRemote = vi.fn(async () => ({ ok: true, cachePath: '/cache/video.mp4' }));
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir: async () => [], startWatch: vi.fn(), stopWatch: vi.fn(), onEvent,
      readFile, stat: async () => ({ type: 'file', relPath, size: 1024, mtimeMs }),
      fetchRemote,
      onTransferProgress: () => () => {} },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const ctx = { sessionId: 'video', tabId: 'file', remoteHostId, deviceLinkDeviceId: null, workdir: '/videos',
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} };
  const tab = (active: boolean, shellVisible: boolean) =>
    <FileBrowserBody ctx={ctx} state={{ selectedFilePath: relPath }} active={active} shellVisible={shellVisible} />;
  const view = render(tab(true, true));
  const video = await waitFor(() => {
    const player = view.container.querySelector('video');
    expect(player).not.toBeNull();
    return player!;
  });
  let paused = false;
  Object.defineProperty(video, 'paused', { get: () => paused });
  vi.spyOn(video, 'pause').mockImplementation(() => { paused = true; });
  const play = vi.spyOn(video, 'play').mockResolvedValue(undefined);
  video.currentTime = 14;
  for (const hidden of [tab(false, true), tab(true, false)]) {
    paused = false;
    view.rerender(hidden);
    expect(video.paused).toBe(true);
    paused = false;
    fireEvent.play(video);
    expect(video.paused).toBe(true);
    await act(async () => { view.rerender(tab(true, true)); });
    expect(view.container.querySelector('video')).toBe(video);
    expect(video.currentTime).toBe(14);
    expect(play).not.toHaveBeenCalled();
  }
  view.rerender(tab(false, true));
  mtimeMs++;
  await act(async () => { view.rerender(tab(true, true)); });
  const replacement = view.container.querySelector('video')!;
  expect(replacement).not.toBe(video);
  expect(replacement.currentTime).toBe(0);
  const notify = () => {
    for (const [listener] of onEvent.mock.calls) listener({ workdir: ctx.workdir, relPath, type: 'change' });
  };
  replacement.currentTime = 9;
  const previousSrc = replacement.src;
  fetchRemote.mockClear();
  await act(async () => { notify(); });
  expect(view.container.querySelector('video')).toBe(replacement);
  expect(replacement.currentTime).toBe(9);
  expect(fetchRemote).not.toHaveBeenCalled();
  mtimeMs++;
  await act(async () => { notify(); notify(); });
  const regenerated = view.container.querySelector('video')!;
  expect(regenerated).not.toBe(replacement);
  expect(regenerated.currentTime).toBe(0);
  expect(regenerated.src).not.toBe(previousSrc);
  expect(fetchRemote).toHaveBeenCalledTimes(remoteHostId ? 1 : 0);
  view.unmount();
});

it.each(['ssh', 'device'])('shows only the replacement transfer beside the playing %s video', async source => {
  const workdir = '/progress-' + source;
  const relPath = 'recording.mp4';
  const deviceId = source === 'device' ? 'video-peer' : null;
  const owner = getDataOwnerGeneration();
  setDataOwnerGeneration('preview-test');
  let mtimeMs = 1;
  const stat = () => ({ type: 'file', relPath, size: 8 * 1024 * 1024, mtimeMs });
  const binary = { ok: false, code: 'BINARY_FILE' };
  const change = { workdir, relPath, type: 'change' };
  const onEvent = vi.fn((_cb: (event: typeof change) => void) => () => {});
  const push = { deviceId, channel: 'maker:file-browser:event', payload: change };
  const onRemotePush = vi.fn((_cb: (event: typeof push) => void) => () => {});
  type Progress = { requestId: string; received: number; total: number; phase: 'upload' | 'download' };
  const listeners = new Set<(event: Progress) => void>();
  const emit = (event: Progress) => listeners.forEach(listener => listener(event));
  const copy = { ok: true, cachePath: '/cache/recording.mp4' };
  const initial = Promise.withResolvers<typeof copy>();
  const replacement = Promise.withResolvers<typeof copy>();
  const upload = { received: stat().size / 2, total: stat().size, phase: 'upload' as const };
  const fetchRemote = vi.fn(async ({ requestId }: { requestId: string }) => {
    if (mtimeMs === 1) {
      emit({ ...upload, phase: 'download', requestId });
      return initial.promise;
    }
    emit({ ...upload, requestId });
    return replacement.promise;
  });
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir: async () => [], startWatch: vi.fn(), stopWatch: vi.fn(), onEvent,
      readFile: async () => binary, stat, fetchRemote, onTransferProgress: (cb: (event: Progress) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      } },
    deviceLink: { subscribe: vi.fn(), unsubscribe: vi.fn(), onRemotePush,
      onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
      invoke: async (_id: string, _channel: string, [{ op }]: [{ op: string }]) => {
        if (op === 'readFile') return binary;
        if (op === 'stat') return stat();
        return [];
      } },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const ctx = { sessionId: '', tabId: 'video', remoteHostId: deviceId ? null : 'ssh', deviceLinkDeviceId: deviceId,
    workdir, patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} };
  const view = render(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: relPath }} active />);
  const notify = () => {
    if (deviceId) onRemotePush.mock.calls.forEach(([cb]) => cb(push));
    else onEvent.mock.calls.forEach(([cb]) => cb(change));
  };
  try {
    await view.findByText(i18n.t('ccAgent.workdirBrowse.fileBody.fetchingRemote', {
      percent: 50, received: '4.0 MB', total: '8.0 MB', speed: '—',
    }));
    expect(view.container.querySelector('video')).toBeNull();
    await act(async () => { initial.resolve(copy); });
    const player = await waitFor(() => {
      const node = view.container.querySelector('video');
      expect(node).not.toBeNull();
      return node!;
    });
    player.currentTime = 9;
    mtimeMs++;
    await act(async () => { notify(); });
    const meter = view.getByRole('progressbar');
    expect(meter.getAttribute('aria-valuenow')).toBe('50');
    const firstId = fetchRemote.mock.calls[0][0].requestId;
    const newId = fetchRemote.mock.lastCall![0].requestId;
    expect(newId).toBeTruthy();
    expect(newId).not.toBe(firstId);
    act(() => emit({ ...upload, received: 0, requestId: firstId }));
    expect(meter.getAttribute('aria-valuenow')).toBe('50');
    await act(async () => { notify(); });
    act(() => emit({ requestId: newId, phase: 'download', received: 4096, total: 0 }));
    expect(meter.hasAttribute('aria-valuenow')).toBe(false);
    expect(meter.textContent).toContain('4.0 KB');
    expect(view.container.querySelector('video')).toBe(player);
    expect(player.currentTime).toBe(9);
    await act(async () => { replacement.resolve(copy); });
    expect(view.queryByRole('progressbar')).toBeNull();
    expect(view.container.querySelector('video')).not.toBe(player);
    expect(listeners.size).toBe(0);
    const lastGood = view.container.querySelector('video');
    fetchRemote.mockRejectedValueOnce(new Error('offline'));
    mtimeMs++;
    await act(async () => { notify(); });
    expect(view.getByText(i18n.t('ccAgent.workdirBrowse.fileBody.cachedStaleNotice'))).toBeTruthy();
    expect(view.queryByRole('progressbar')).toBeNull();
    expect(view.container.querySelector('video')).toBe(lastGood);
    expect(listeners.size).toBe(0);
    fetchRemote.mockImplementationOnce(() => new Promise(() => {}));
    await act(async () => { notify(); });
    expect(listeners.size).toBe(1);
    view.rerender(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: relPath }} active={false} />);
    expect(listeners.size).toBe(0);
  } finally {
    view.unmount();
    setDataOwnerGeneration(owner.dataOwnerId, owner.generation);
  }
  expect(listeners.size).toBe(0);
});

it.each(['A', 'B'])('preserves the draft through a failed focus recheck and reconciles remote content %s', async diskAfterFocus => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const relPath = 'note.md';
  const response = (content: string) => ({ ok: true, data: { relPath, content, size: content.length, mtimeMs: 1, truncated: false } });
  const pending = Promise.withResolvers<unknown>();
  const readFile = vi.fn().mockResolvedValueOnce(response('A')).mockReturnValueOnce(pending.promise)
    .mockResolvedValue(response(diskAfterFocus));
  const writeFile = vi.fn().mockResolvedValue({ ok: true, size: 7, mtimeMs: 2 });
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir: async () => [], startWatch: vi.fn(), stopWatch: vi.fn(), onEvent: () => () => {},
      readFile, writeFile, cachePut: vi.fn() },
    search: { onEvent: () => () => {} }, onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const ctx = { sessionId: 'focus', tabId: 'files', remoteHostId: 'ssh', deviceLinkDeviceId: null,
    workdir: '/focus-' + diskAfterFocus, patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} };
  const view = render(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: relPath }} active />);
  try {
    await act(async () => {});
    const node = view.container.querySelector<HTMLElement>('.cm-editor')!;
    const editor = EditorView.findFromDOM(node)!;
    act(() => { editor.dispatch({ changes: { from: 1, insert: ' draft' } }); });
    fireEvent.blur(window);
    fireEvent.focus(window);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(writeFile).not.toHaveBeenCalled();
    await act(async () => { pending.resolve({ ok: false, code: 'READ_FAILED' }); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(writeFile).not.toHaveBeenCalled();
    fireEvent.focus(window);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(view.container.querySelector('.cm-editor')).toBe(node);
    expect(editor.state.doc.toString()).toBe('A draft');
    if (diskAfterFocus === 'B') {
      expect(writeFile).not.toHaveBeenCalled();
      expect(view.getByRole('alert').textContent).toContain(i18n.t('ccAgent.workdirBrowse.fileBody.externalChangeBlocked'));
    } else {
      expect(writeFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ relPath, remoteHostId: 'ssh', content: 'A draft' }));
    }
  } finally {
    view.unmount();
    vi.useRealTimers();
  }
});

it.each(['keyboard', 'forwarded'])('routes %s save to the visible file rather than a retained tab', async source => {
  const writeFile = vi.fn().mockResolvedValue({ ok: true, size: 7, mtimeMs: 2 });
  vi.stubGlobal('electronAPI', {
    fileBrowser: {
      listDir: async () => [], startWatch: vi.fn(), stopWatch: vi.fn(), onEvent: () => () => {}, writeFile,
      readFile: async ({ relPath }: { relPath: string }) => ({
        ok: true, data: { relPath, content: 'A', size: 1, mtimeMs: 1, truncated: false },
      }),
    },
    search: { onEvent: () => () => {} }, onSelectionContextMenuAddToChat: () => () => {},
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const tabs = (active: number, shellVisible = true) => ['first.txt', 'second.txt'].map((path, index) => (
    <FileBrowserBody key={path} state={{ selectedFilePath: path }} active={active === index} shellVisible={shellVisible}
      ctx={{ sessionId: 'shortcut', tabId: path, remoteHostId: null, deviceLinkDeviceId: null, workdir: '/keys-' + source,
        patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} }} />
  ));
  const view = render(<>{tabs(0)}</>);
  const edit = (index: number) => {
    const node = view.container.querySelectorAll<HTMLElement>('.cm-editor')[index];
    const editor = EditorView.findFromDOM(node)!;
    act(() => { editor.dispatch({ changes: { from: 1, insert: ' ' + index } }); });
  };
  const active = source === 'keyboard' ? 1 : 0;
  const metaKey = getAppShortcutPlatform() === 'darwin';
  const save = () => source === 'keyboard'
    ? !fireEvent.keyDown(window, { key: 's', code: 'KeyS', metaKey, ctrlKey: !metaKey })
    : dispatchForwardedAppShortcut('save-file');
  try {
    await act(async () => {});
    edit(0);
    await act(async () => { view.rerender(<>{tabs(1)}</>); });
    edit(1);
    await act(async () => { view.rerender(<>{tabs(active)}</>); });
    await act(async () => { expect(save()).toBe(true); });
    expect(writeFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      relPath: active ? 'second.txt' : 'first.txt', content: 'A ' + active,
    }));
    await act(async () => { view.rerender(<>{tabs(active, false)}</>); });
    expect(save()).toBe(false);
    expect(dispatchForwardedAppShortcut('search-in-project')).toBe(false);
    expect(writeFile).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
  }
});

it.each([
  ['CHANNEL_NOT_ALLOWED'],
  ["[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel 'file-browser:remote-op' not allowed remotely"],
])('reports remote file browsing as not offered or allowed when the channel is denied (%s)', async message => {
  const invoke = vi.fn(async () => {
    throw new Error(message);
  });
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), onRemotePush: () => () => {},
      onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
    },
    fileBrowser: { listDir: vi.fn(), onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const ctx = { sessionId: '', tabId: 'browser', remoteHostId: null, deviceLinkDeviceId: 'peer', workdir: '/remote-denied',
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} };
  const view = render(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: null }} />);
  try {
    const notices = await view.findAllByText(i18n.t('rightSidebar.fileBrowser.channelNotAllowed'));
    expect(notices.length).toBeGreaterThan(0);
    expect(view.container.textContent).not.toMatch(/upgrade|update|older|version|升级|更新|版本/i);
    for (const notice of notices) {
      expect(within(notice.parentElement!).queryByRole('button')).toBeNull();
    }
  } finally {
    view.unmount();
  }
});

it('retries a remote file tree after an ordinary load failure', async () => {
  const workdir = '/remote-retry';
  let fail = true;
  const listDirPaths: string[] = [];
  const invoke = vi.fn(async (_deviceId: string, _channel: string, [{ op, relPath }]: [{ op: string; relPath?: string }]) => {
    if (op === 'caps') return { ok: false, message: 'unknown op: caps' };
    if (op === 'listDir') {
      listDirPaths.push(relPath ?? '');
      if (fail) throw new Error('device link tunnel is not connected');
      return relPath ? [] : [{ name: 'notes', relPath: 'notes', type: 'directory', size: 0, mtimeMs: 1 }];
    }
    return null;
  });
  vi.stubGlobal('electronAPI', {
    deviceLink: {
      invoke, subscribe: vi.fn(), unsubscribe: vi.fn(), onRemotePush: () => () => {},
      onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
    },
    fileBrowser: { listDir: vi.fn(), onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const ctx = { sessionId: '', tabId: 'browser', remoteHostId: null, deviceLinkDeviceId: 'peer', workdir,
    patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} };
  const view = render(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: null }} />);
  try {
    const errors = await view.findAllByText(i18n.t('rightSidebar.fileBrowser.loadFailed'));
    expect(errors.length).toBeGreaterThan(0);
    expect(listDirPaths).toEqual(['']);
    fail = false;
    fireEvent.click(within(errors[0].parentElement!).getByRole('button'));
    await waitFor(() => expect(listDirPaths).toEqual(['', '']));
    await waitFor(() => expect(view.queryAllByText(i18n.t('rightSidebar.fileBrowser.loadFailed'))).toEqual([]));
  } finally {
    view.unmount();
  }
});
