// @vitest-environment jsdom
import { act, fireEvent, render, waitFor, within } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { FileBrowserBody } from '../FileBrowserBody';
import type { FileBrowserState } from '../index';
import '../index';
import { getTabKind } from '../../../registry';
import { saveExpandedSet } from '@/features/cc-agent/workdir-browse/lib/expandedStore';

vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/features/cc-agent/workdir-browse/hooks/useConfirmSwitchAwayIfDirty', () => ({
  useConfirmSwitchAwayIfDirty: () => async () => true,
}));
afterEach(() => vi.unstubAllGlobals());

/**
 * 目录列表是虚拟滚动：视口尺寸取自元素的 offsetWidth/offsetHeight，jsdom 里恒为 0
 * 会一行都不渲染。给出真实尺寸后列表才会出行；返回还原函数。
 */
function stubViewportSize() {
  const height = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetHeight');
  const width = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth');
  Object.defineProperty(HTMLElement.prototype, 'offsetHeight', { configurable: true, value: 600 });
  Object.defineProperty(HTMLElement.prototype, 'offsetWidth', { configurable: true, value: 400 });
  return () => {
    if (height) Object.defineProperty(HTMLElement.prototype, 'offsetHeight', height);
    if (width) Object.defineProperty(HTMLElement.prototype, 'offsetWidth', width);
  };
}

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

// #14724, unit: the directory list offers the same "show in folder" action as the
// project tree, so a file can be located on disk without the tree pane.
it('reveals a listed file in the system file manager from the directory list', async () => {
  const workdir = '/project';
  const showItemInFolder = vi.fn(async () => ({ success: true }));
  const listDir = vi.fn(async ({ relPath }: { relPath: string }) =>
    relPath ? [] : [{ name: 'example.txt', relPath: 'example.txt', type: 'file', size: 12, mtimeMs: 1 }]);
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir, onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
    showItemInFolder,
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const restoreViewport = stubViewportSize();
  try {
    const view = mountBrowser(workdir, { selectedFilePath: null });
    const row = await view.findByText('example.txt');
    fireEvent.contextMenu(row.closest('button')!);
    const action = await view.findByText(i18n.t('ccAgent.workdirBrowse.treeMenu.showInFolder'));
    fireEvent.click(action);
    await waitFor(() => expect(showItemInFolder).toHaveBeenCalledWith({ filePath: '/project/example.txt' }));
    view.unmount();
  } finally {
    restoreViewport();
  }
});

// #14724, unit: a remote session's files are on another computer — the local file
// manager cannot open them, so no reveal action is offered there.
it('offers no reveal action for a remote session listing', async () => {
  const showItemInFolder = vi.fn(async () => ({ success: true }));
  const listDir = vi.fn(async ({ relPath }: { relPath: string }) =>
    relPath ? [] : [{ name: 'remote.txt', relPath: 'remote.txt', type: 'file', size: 12, mtimeMs: 1 }]);
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir, onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
    showItemInFolder,
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const restoreViewport = stubViewportSize();
  try {
    const ctx = { sessionId: 'ssh-files', tabId: 'remote-files', remoteHostId: 'ssh', deviceLinkDeviceId: null,
      workdir: '/remote', patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} };
    const view = render(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: null }} active />);
    const row = await view.findByText('remote.txt');
    fireEvent.contextMenu(row.closest('button')!);
    expect(view.queryByText(i18n.t('ccAgent.workdirBrowse.treeMenu.showInFolder'))).toBeNull();
    expect(showItemInFolder).not.toHaveBeenCalled();
    view.unmount();
  } finally {
    restoreViewport();
  }
});

// #14724, unit: a device-link tab restored before remoteProjectsStore registers it has
// unresolved ownership (deviceLinkDeviceId undefined, registry empty). isRemote is
// false in that window, but the session may live on the controlled device — local-only
// capabilities must fail closed (TabKindHostContext tri-state contract).
it('offers no reveal action while device-link ownership is unresolved', async () => {
  const showItemInFolder = vi.fn(async () => ({ success: true }));
  const listDir = vi.fn(async ({ relPath }: { relPath: string }) =>
    relPath ? [] : [{ name: 'pending.txt', relPath: 'pending.txt', type: 'file', size: 12, mtimeMs: 1 }]);
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir, onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
    showItemInFolder,
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const restoreViewport = stubViewportSize();
  try {
    // deviceLinkDeviceId 缺省(undefined)= 归属尚未解析;remoteHostId 为 null;
    // sessionId 不在 remoteProjectsStore 注册表 → deviceId 解析为 undefined。
    const ctx = { sessionId: 'unresolved-dl', tabId: 'dl-files', remoteHostId: null, deviceLinkDeviceId: undefined,
      workdir: '/pending', patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {} };
    const view = render(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: null }} active />);
    const row = await view.findByText('pending.txt');
    fireEvent.contextMenu(row.closest('button')!);
    expect(view.queryByText(i18n.t('ccAgent.workdirBrowse.treeMenu.showInFolder'))).toBeNull();
    expect(showItemInFolder).not.toHaveBeenCalled();
    view.unmount();
  } finally {
    restoreViewport();
  }
});

// #14724, unit: closing the context menu returns focus to the row that opened it.
// The menu's trigger is a 0×0 placeholder, so without onCloseAutoFocus Radix would
// drop focus to <body> and a keyboard user would lose their place in the list.
it('returns focus to the row after the directory-list context menu closes', async () => {
  const workdir = '/project';
  const showItemInFolder = vi.fn(async () => ({ success: true }));
  const listDir = vi.fn(async ({ relPath }: { relPath: string }) =>
    relPath ? [] : [{ name: 'example.txt', relPath: 'example.txt', type: 'file', size: 12, mtimeMs: 1 }]);
  vi.stubGlobal('electronAPI', {
    fileBrowser: { listDir, onEvent: () => () => {}, startWatch: vi.fn(), stopWatch: vi.fn() },
    search: { onEvent: () => () => {} },
    showItemInFolder,
  });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  const restoreViewport = stubViewportSize();
  try {
    const view = mountBrowser(workdir, { selectedFilePath: null });
    const row = await view.findByText('example.txt');
    const button = row.closest('button')!;
    fireEvent.contextMenu(button);
    await view.findByText(i18n.t('ccAgent.workdirBrowse.treeMenu.showInFolder'));
    fireEvent.keyDown(document.body, { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(button));
    view.unmount();
  } finally {
    restoreViewport();
  }
});
