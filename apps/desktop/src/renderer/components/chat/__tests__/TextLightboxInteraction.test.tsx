// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { use, useRef, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { i18n } from '@/i18n';
import { TextLightbox } from '../TextLightbox';
import { ChatSessionFileProvider, type ChatSessionFileContextValue } from '../ChatSessionFileContext';
import { AttachmentCollectionContext, AttachmentCollectionPreview } from '../AttachmentCollection';

const state = vi.hoisted(() => ({ line: vi.fn(), parse: vi.fn(), pendingFile: null as Promise<void> | null }));
vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), parse: state.parse } }));
vi.mock('@/features/right-sidebar/plugins/review/DiffViewer/PlainUnifiedDiff', () => ({
  PlainUnifiedDiff: ({ diff }: { diff: { hunks: { header: string }[] } }) => <pre>{diff.hunks[0]?.header}</pre>,
}));
vi.mock('@/components/markdown/PlaintextEditor', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return {
    PlaintextEditor: forwardRef(({ initialValue }: { initialValue: string }, ref) => {
      useImperativeHandle(ref, () => ({ scrollToLine: state.line, search: { clear: vi.fn() } }));
      return <pre>{initialValue}</pre>;
    }),
  };
});
vi.mock('../MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => content === '# Retry section'
    ? <h1 id="retry-section">Retry section</h1>
    : <video aria-label="Preview video" tabIndex={0} />,
}));
vi.mock('../useCopyAsImage', () => ({ useCopyAsImage: () => ({ canAnnotate: false }) }));
vi.mock('../FileLightbox', () => ({
  FileLightbox: () => state.pendingFile && <PendingFile ready={state.pendingFile} />,
}));

function PendingFile({ ready }: { ready: Promise<void> }) {
  use(ready);
  return <div>File content</div>;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  state.pendingFile = null;
  Reflect.deleteProperty(document, 'fullscreenElement');
});

function mockFile(content: string) {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      readTextFilePreview: vi
        .fn()
        .mockResolvedValue({ success: true, data: content, size: content.length }),
    },
  });
}

function openFileActions() {
  fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
}

function gitFileContext(overrides: Partial<ChatSessionFileContextValue> = {}) {
  return { sessionId: 'task', workingDir: '/alias', localConfirmed: true, origin: { kind: 'local' } as const, ...overrides };
}

function renderDocument(filePath: string, context = gitFileContext(), refreshToken = 0) {
  return <ChatSessionFileProvider value={context}><TextLightbox filePath={filePath} refreshToken={refreshToken} onClose={vi.fn()} /></ChatSessionFileProvider>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

function mockGitDiff(version: () => number) {
  const stat = vi.fn(async ({ relPath }) => relPath
    ? { type: 'file' }
    : { type: 'directory', resolvedPath: '/repo' });
  const fileDiff = vi.fn(async ({ sessionId, path, source }) => ({
    scope: { sessionId, repoRoot: '/repo' },
    diff: { id: source + path, source, path, kind: 'text', hunks: [{ header: `${source} ${path} v${version()}` }] },
  }));
  Object.assign(window.electronAPI, { fileBrowser: { stat }, gitReview: { fileDiff } });
  return { fileDiff, stat };
}

function mockReview() {
  mockFile('current file');
  const stat = vi.fn(async ({ relPath }) => relPath
    ? { type: 'file' }
    : { type: 'directory', resolvedPath: '/repo/src' });
  const fileDiff = vi.fn(async ({ sessionId, path, source }) => ({
    scope: { sessionId, repoRoot: '/repo' },
    diff: { id: source, source, path, kind: 'text', hunks: [{ header: source + ' ' + path }] },
  }));
  Object.assign(window.electronAPI, { fileBrowser: { stat }, gitReview: { fileDiff } });
  return { fileDiff, stat };
}

it('reads only on demand, rebases an aliased workspace and keeps staged and unstaged changes distinct', async () => {
  const { fileDiff, stat } = mockReview();
  render(renderDocument('/alias/file.txt'));
  await screen.findByText('current file');
  expect(stat).not.toHaveBeenCalled();
  openFileActions();
  fireEvent.click(screen.getByText(i18n.t('chat.agentActionRow.verb.gitDiff')));
  await screen.findByText('unstaged src/file.txt');
  expect(screen.getByText('staged src/file.txt')).toBeTruthy();
  expect(screen.queryByText('unstaged file.txt')).toBeNull();
  expect(screen.getByText(i18n.t('rightSidebar.review.source.unstaged'))).toBeTruthy();
  expect(screen.getByText(i18n.t('rightSidebar.review.source.staged'))).toBeTruthy();
  expect(fileDiff.mock.calls.map(([request]) => request)).toEqual([
    { sessionId: 'task', source: 'unstaged', path: 'file.txt' },
    { sessionId: 'task', source: 'unstaged', path: 'src/file.txt' },
    { sessionId: 'task', source: 'staged', path: 'src/file.txt' },
  ]);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.ghostHook.viewOriginal') }));
  expect(screen.getByText('current file')).toBeTruthy();
  expect(window.electronAPI.readTextFilePreview).toHaveBeenCalledOnce();
});

it('refreshes the open code changes once after the file reload completes and keeps them in view', async () => {
  mockFile('current file v1');
  let version = 1;
  const { fileDiff, stat } = mockGitDiff(() => version);
  type PreviewResult = Awaited<ReturnType<typeof window.electronAPI.readTextFilePreview>>;
  const reloads: Array<ReturnType<typeof deferred<PreviewResult>>> = [];
  const readTextFilePreview = vi.mocked(window.electronAPI.readTextFilePreview);
  const onRefreshed = vi.fn();
  function Host() {
    const [refreshToken, setRefreshToken] = useState(0);
    return (
      <ChatSessionFileProvider value={gitFileContext({ workingDir: '/repo' })}>
        <TextLightbox
          filePath="/repo/file.txt"
          refreshToken={refreshToken}
          onRefreshed={onRefreshed}
          changedBadge={<button onClick={() => { version += 1; setRefreshToken((token) => token + 1); }}>refresh file</button>}
          onClose={vi.fn()}
        />
      </ChatSessionFileProvider>
    );
  }
  render(<Host />);
  await screen.findByText('current file v1');
  openFileActions();
  fireEvent.click(screen.getByText(i18n.t('chat.agentActionRow.verb.gitDiff')));
  await screen.findByText('unstaged file.txt v1');
  expect(screen.getByText('staged file.txt v1')).toBeTruthy();
  expect(stat).toHaveBeenCalledTimes(2);
  expect(fileDiff).toHaveBeenCalledTimes(2);
  readTextFilePreview.mockImplementation(() => {
    const reload = deferred<PreviewResult>();
    reloads.push(reload);
    return reload.promise;
  });

  const staged = deferred<void>();
  const readDiff = fileDiff.getMockImplementation()!;
  fileDiff.mockImplementationOnce(readDiff).mockImplementationOnce(async request => {
    await staged.promise;
    return readDiff(request);
  });
  fireEvent.click(screen.getByText('refresh file'));
  expect(readTextFilePreview).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(fileDiff).toHaveBeenCalledTimes(2);
  expect(onRefreshed).not.toHaveBeenCalled();
  expect(screen.queryByText(i18n.t('rightSidebar.review.loadingTitle'))).toBeNull();
  expect(screen.getByText('unstaged file.txt v1')).toBeTruthy();
  await act(async () => { reloads.shift()!.resolve({ success: true, data: 'current file v2', size: 16 }); });
  expect(onRefreshed).not.toHaveBeenCalled();
  expect(fileDiff).toHaveBeenCalledTimes(4);
  expect(screen.getByRole('status').textContent).toBe(i18n.t('rightSidebar.review.loadingTitle'));
  expect(screen.getByText('unstaged file.txt v1')).toBeTruthy();
  expect(screen.getByText('staged file.txt v1')).toBeTruthy();
  expect(screen.queryByText('unstaged file.txt v2')).toBeNull();
  await act(async () => { staged.resolve(); });
  await screen.findByText('unstaged file.txt v2');
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true, 1);
  expect(screen.queryByRole('status')).toBeNull();
  expect(screen.getByText('staged file.txt v2')).toBeTruthy();
  expect(screen.queryByText('unstaged file.txt v1')).toBeNull();
  expect(screen.queryByText('staged file.txt v1')).toBeNull();
  expect(stat).toHaveBeenCalledTimes(4);
  expect(fileDiff).toHaveBeenCalledTimes(4);
  expect(readTextFilePreview).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByText('refresh file'));
  expect(readTextFilePreview).toHaveBeenCalledTimes(3);
  expect(stat).toHaveBeenCalledTimes(4);
  expect(fileDiff).toHaveBeenCalledTimes(4);
  await act(async () => { reloads.shift()!.resolve({ success: true, data: 'current file v3', size: 16 }); });
  await screen.findByText('unstaged file.txt v3');
  expect(screen.getByText('staged file.txt v3')).toBeTruthy();
  expect(stat).toHaveBeenCalledTimes(6);
  expect(fileDiff).toHaveBeenCalledTimes(6);
});

it('replaces a failed diff with loading on retry and ignores its late failure after a newer refresh', async () => {
  mockFile('current file');
  let version = 1;
  const { fileDiff } = mockGitDiff(() => version);
  const preview = () => renderDocument('/repo/file.txt', gitFileContext({ workingDir: '/repo' }), version - 1);
  const view = render(preview());
  await screen.findByText('current file');
  openFileActions();
  fireEvent.click(screen.getByText(i18n.t('chat.agentActionRow.verb.gitDiff')));
  await screen.findByText('unstaged file.txt v1');

  fileDiff.mockRejectedValueOnce(new Error('failed'));
  version = 2;
  view.rerender(preview());
  await screen.findByText(i18n.t('rightSidebar.review.errorTitle'));
  expect(screen.queryByText('unstaged file.txt v1')).toBeNull();

  const retry = deferred<void>();
  fileDiff.mockImplementationOnce(async () => {
    await retry.promise;
    throw new Error('late failure');
  });
  version = 3;
  view.rerender(preview());
  await screen.findByText(i18n.t('rightSidebar.review.loadingTitle'));
  expect(screen.queryByText(i18n.t('rightSidebar.review.errorTitle'))).toBeNull();
  version = 4;
  view.rerender(preview());
  await screen.findByText('unstaged file.txt v4');
  await act(async () => { retry.resolve(); });
  expect(screen.getByText('unstaged file.txt v4')).toBeTruthy();
  expect(screen.getByText('staged file.txt v4')).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
  expect(fileDiff).toHaveBeenCalledTimes(6);
});

it('does not reread the open code changes when a language change reloads the file', async () => {
  mockFile('current file v1');
  let version = 1;
  const { fileDiff, stat } = mockGitDiff(() => version);
  const readTextFilePreview = vi.mocked(window.electronAPI.readTextFilePreview);
  readTextFilePreview
    .mockResolvedValueOnce({ success: true, data: 'current file v1', size: 14 })
    .mockResolvedValueOnce({ success: true, data: 'current file reloaded', size: 21 });
  const previousLanguage = i18n.language;
  const nextLanguage = previousLanguage === 'en' ? 'zh-CN' : 'en';
  const view = render(renderDocument('/repo/file.txt', gitFileContext({ workingDir: '/repo' })));
  await screen.findByText('current file v1');
  openFileActions();
  fireEvent.click(screen.getByText(i18n.t('chat.agentActionRow.verb.gitDiff')));
  await screen.findByText('unstaged file.txt v1');
  expect(stat).toHaveBeenCalledTimes(2);
  expect(fileDiff).toHaveBeenCalledTimes(2);

  await act(async () => { await i18n.changeLanguage(nextLanguage); });
  await vi.waitFor(() => expect(readTextFilePreview).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.ghostHook.viewOriginal') }));
  await screen.findByText('current file reloaded');
  expect(stat).toHaveBeenCalledTimes(2);
  expect(fileDiff).toHaveBeenCalledTimes(2);
  view.unmount();
  await act(async () => { await i18n.changeLanguage(previousLanguage); });
});

it.each(['oversize', 'error'] as const)('keeps updating the open code changes when a refresh reload ends in %s', async (reason) => {
  mockFile('current file v1');
  let version = 1;
  const { fileDiff, stat } = mockGitDiff(() => version);
  const readTextFilePreview = vi.mocked(window.electronAPI.readTextFilePreview);
  readTextFilePreview.mockResolvedValueOnce({ success: true, data: 'current file v1', size: 14 });
  const failedReload = reason === 'oversize'
    ? { success: false, reason: 'oversize' as const, size: 20_000_000, limitMb: 10 }
    : { success: false, error: 'read failed', size: 0 };
  function Host() {
    const [refreshToken, setRefreshToken] = useState(0);
    return (
      <ChatSessionFileProvider value={gitFileContext({ workingDir: '/repo' })}>
        <TextLightbox
          filePath="/repo/file.txt"
          refreshToken={refreshToken}
          changedBadge={<button onClick={() => { version += 1; setRefreshToken((token) => token + 1); }}>refresh file</button>}
          onClose={vi.fn()}
        />
      </ChatSessionFileProvider>
    );
  }
  render(<Host />);
  await screen.findByText('current file v1');
  openFileActions();
  fireEvent.click(screen.getByText(i18n.t('chat.agentActionRow.verb.gitDiff')));
  await screen.findByText('unstaged file.txt v1');
  expect(stat).toHaveBeenCalledTimes(2);
  expect(fileDiff).toHaveBeenCalledTimes(2);

  readTextFilePreview.mockResolvedValueOnce(failedReload);
  fireEvent.click(screen.getByText('refresh file'));
  await screen.findByText('unstaged file.txt v2');
  expect(screen.getByText('staged file.txt v2')).toBeTruthy();

  readTextFilePreview.mockResolvedValueOnce(failedReload);
  fireEvent.click(screen.getByText('refresh file'));
  await screen.findByText('unstaged file.txt v3');
  expect(screen.getByText('staged file.txt v3')).toBeTruthy();
  expect(stat).toHaveBeenCalledTimes(6);
  expect(fileDiff).toHaveBeenCalledTimes(6);
});

it.each([
  ['/outside/file.txt', gitFileContext()],
  ['/alias/../file.txt', gitFileContext()],
  ['/alias/file.txt', gitFileContext({ localConfirmed: false })],
  ['/alias/file.txt', gitFileContext({ sessionId: undefined })],
] as const)('does not probe a file outside a confirmed task workspace at %s', async (path, context) => {
  const { fileDiff, stat } = mockReview();
  render(renderDocument(path, context));
  await screen.findByText('current file');
  openFileActions();
  expect(screen.getByRole('menu')).toBeTruthy();
  expect(screen.queryByText(i18n.t('chat.agentActionRow.verb.gitDiff'))).toBeNull();
  expect(stat).not.toHaveBeenCalled();
  expect(fileDiff).not.toHaveBeenCalled();
});

it.each(['single file', 'attachment collection'])('lets Escape close the %s while its viewer is loading without changing its layer on reveal', async (kind) => {
  let reveal!: () => void;
  const pending = new Promise<void>((resolve) => { reveal = resolve; });
  state.pendingFile = pending;
  const report = vi.fn();
  vi.stubGlobal('electronAPI', { setForegroundLightboxOpen: report });
  const close = vi.fn();
  const preview = kind === 'single file' ? (
    <TextLightbox filePath="/archive.zip" onClose={close} />
  ) : (
    <AttachmentCollectionPreview
      items={[{ id: 'zip', name: 'archive.zip', source: '/archive.zip', kind: 'file' }]}
      source="/archive.zip"
      initial={<PendingFile ready={pending} />}
      onClose={close}
    />
  );
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(preview); });

  expect(screen.getByText('archive.zip')).toBeTruthy();
  expect(report).toHaveBeenCalledExactlyOnceWith(expect.any(Number), true);
  const layerId = report.mock.calls[0]![0];
  fireEvent.keyDown(document.body, { key: 'Escape' });
  expect(close).toHaveBeenCalledOnce();

  await act(async () => { reveal(); });
  expect(await screen.findByText('File content')).toBeTruthy();
  expect(report).toHaveBeenCalledTimes(1);
  view.unmount();
  expect(report).toHaveBeenLastCalledWith(layerId, false);
});

it.each(['before', 'after'])('keeps the preview open when fullscreen exits %s Escape', async (order) => {
  vi.useFakeTimers();
  mockFile('# Video');
  const close = vi.fn();
  render(<TextLightbox filePath="/video.md" onClose={close} />);
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  const video = screen.getByLabelText('Preview video');
  act(() => video.focus());
  let fullscreen: Element | null = video;
  Object.defineProperty(document, 'fullscreenElement', { configurable: true, get: () => fullscreen });
  fireEvent(document, new Event('fullscreenchange'));
  const exitFullscreen = () => {
    fullscreen = null;
    fireEvent(document, new Event('fullscreenchange'));
  };
  if (order === 'before') exitFullscreen();
  fireEvent.keyDown(video, { key: 'Escape' });
  if (order === 'after') exitFullscreen();
  await act(async () => { await vi.advanceTimersByTimeAsync(210); });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyUp(video, { key: 'Escape' });
  fireEvent.keyDown(video, { key: 'Escape' });
  await act(async () => { await vi.advanceTimersByTimeAsync(210); });
  expect(close).toHaveBeenCalledOnce();
});

it('scrolls to the original section after retrying a failed attachment preview', async () => {
  const readTextFilePreview = vi.fn()
    .mockResolvedValueOnce({ success: false, reason: 'read_failed' })
    .mockResolvedValue({ success: true, data: '# Retry section', size: 15 });
  vi.stubGlobal('electronAPI', { readTextFilePreview });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return new DOMRect(0, this.id === 'retry-section' ? 600 : 0, 100, 100);
  });
  render(
    <AttachmentCollectionContext.Provider value={[
      { id: 'guide', name: 'guide.md', source: '/guide.md', kind: 'markdown' },
      { id: 'notes', name: 'notes.md', source: '/notes.md', kind: 'markdown' },
    ]}>
      <TextLightbox filePath="/guide.md" initialFragment="retry-section" onClose={vi.fn()} />
    </AttachmentCollectionContext.Provider>,
  );

  fireEvent.click(await screen.findByRole('button', { name: i18n.t('attachmentPreview.retry') }));
  const title = await screen.findByRole('heading', { name: 'Retry section' });
  const viewport = title.closest('[data-text-lightbox-search-root]');
  await waitFor(() => expect(viewport?.scrollTop).toBe(600));
  expect(readTextFilePreview).toHaveBeenCalledTimes(2);
});

it('opens the referenced line in a collection and returns focus even after switching files', async () => {
  vi.useFakeTimers();
  mockFile('one\ntwo\nthree');
  function Host() {
    const [open, setOpen] = useState(true);
    const triggerRef = useRef<HTMLButtonElement>(null);
    return (
      <>
        <button ref={triggerRef}>entry</button>
        {open && (
          <AttachmentCollectionContext.Provider
            value={[
              { id: 'one', name: 'one.txt', source: '/one.txt', kind: 'text' },
              { id: 'two', name: 'two.txt', source: '/two.txt', kind: 'text' },
            ]}
          >
            <TextLightbox
              filePath="/one.txt"
              initialLine={3}
              triggerRef={triggerRef}
              onClose={() => setOpen(false)}
            />
          </AttachmentCollectionContext.Provider>
        )}
      </>
    );
  }
  render(<Host />);
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20);
  });
  expect(state.line).toHaveBeenCalledWith(3);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.next') }));
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.lightbox.close') }));
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
  expect(document.activeElement).toBe(screen.getByText('entry'));
  expect(document.querySelector('[data-text-lightbox-overlay]')).toBeNull();
});

it.each(['pending', 'invalid'])('keeps the diagram %s state closable', async (phase) => {
  vi.useFakeTimers();
  state.parse.mockImplementation(() =>
    phase === 'pending' ? new Promise(() => {}) : Promise.reject(new Error('invalid syntax')),
  );
  mockFile('invalid diagram');
  const close = vi.fn();
  render(<TextLightbox filePath="/flow.mmd" onClose={close} />);
  fireEvent.pointerDown(document.body);
  await act(async () => {
    await vi.runOnlyPendingTimersAsync();
  });
  const button = screen.getByRole('button', { name: i18n.t('chat.lightbox.close') });
  if (phase === 'pending') {
    if (screen.queryByRole('tooltip')) {
      fireEvent.keyDown(document.body, { key: 'Escape' });
      expect(close).not.toHaveBeenCalled();
    }
    fireEvent.keyDown(document.body, { key: 'Escape' });
  }
  else fireEvent.click(button);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(250);
  });
  expect(close).toHaveBeenCalledOnce();
});

it('closes its menu before the document on Escape', async () => {
  vi.useFakeTimers();
  mockFile('content');
  const close = vi.fn();
  render(<TextLightbox filePath="/preview.md" onClose={close} />);
  await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  fireEvent.keyDown(screen.getByRole('button', { name: i18n.t('attachmentPreview.more') }), { key: 'Enter' });
  const menu = screen.getByRole('menu');
  fireEvent.keyDown(menu, { key: 'Escape' });
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(screen.queryByRole('menu')).toBeNull();
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(document.body, { key: 'Escape' });
  await act(async () => { await vi.advanceTimersByTimeAsync(250); });
  expect(close).toHaveBeenCalledOnce();
});

function mockOversizeFile(name: string) {
  const openPath = vi.fn().mockResolvedValue({ success: true });
  const showItemInFolder = vi.fn().mockResolvedValue({ success: true });
  const chatDownload = vi.fn().mockResolvedValue({ ok: true, path: '/downloads/' + name, stale: false, skipped: 0 });
  const size = 11 * 1024 * 1024;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openPath,
      showItemInFolder,
      readTextFilePreview: vi.fn().mockResolvedValue({ success: false, reason: 'oversize', size, limitMb: 10 }),
      fileBrowser: {
        onTransferProgress: () => () => {},
        chatCancel: vi.fn().mockResolvedValue(undefined),
        chatFetch: vi.fn().mockResolvedValue({ ok: true, stale: false, size, cachePath: '/cache/copy-' + name }),
        chatDownload,
      },
    },
  });
  return { openPath, showItemInFolder, chatDownload };
}

const remoteContext = () => gitFileContext({
  workingDir: '/remote', localConfirmed: false, origin: { kind: 'device', deviceId: 'device-1' },
});

it.each([
  ['win32', '/c/work/query 1.sql', 'C:\\work\\query 1.sql'],
  ['win32', '/D:/work/source.ts', 'D:\\work\\source.ts'],
  ['darwin', '/c/work/query.sql', '/c/work/query.sql'],
] as const)('opens the same local preview on %s for %s', async (platform, input, expected) => {
  mockFile('preview');
  const openPath = vi.fn().mockResolvedValue({ success: true });
  const showItemInFolder = vi.fn().mockResolvedValue({ success: true });
  Object.assign(window.electronAPI, { platform, openPath, showItemInFolder });
  render(renderDocument(input));
  await screen.findByText('preview');
  openFileActions();
  await act(async () => { fireEvent.click(screen.getByText(i18n.t('chat.media.openWithApp'))); });
  expect(openPath).toHaveBeenCalledExactlyOnceWith(expected, 'preview-original');
  expect(screen.getByText('preview')).toBeTruthy();
  openFileActions();
  await act(async () => { fireEvent.click(screen.getByText(i18n.t('chat.lightbox.openInExplorer'))); });
  expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith({ filePath: expected });
});

it('opens the original SQL file on demand and keeps the preview and reveal action on failure', async () => {
  mockFile('SELECT 1');
  const openPath = vi.fn().mockResolvedValue({ success: false });
  const error = vi.spyOn(toast, 'error').mockReturnValue('error');
  Object.assign(window.electronAPI, { openPath });
  render(renderDocument('/alias/query 1.sql'));
  await screen.findByText('SELECT 1');
  openFileActions();
  expect(screen.getByText(i18n.t('chat.lightbox.openInExplorer'))).toBeTruthy();
  expect(openPath).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByText(i18n.t('chat.media.openWithApp'))); });
  expect(openPath).toHaveBeenCalledExactlyOnceWith('/alias/query 1.sql', 'preview-original');
  expect(error).toHaveBeenCalledExactlyOnceWith(i18n.t('chat.textLightbox.openSystemFailed'));
  expect(screen.getByText('SELECT 1')).toBeTruthy();
});

it.each([
  ['/alias/query.sql', gitFileContext({ localConfirmed: false })],
  ['/alias/script.py', gitFileContext()],
  ['/alias/script.mjs', gitFileContext()],
  ['cindy-media://copy.sql', gitFileContext()],
] as const)('omits default open for %s', async (filePath, context) => {
  mockFile('preview');
  render(renderDocument(filePath, context));
  await screen.findByText('preview');
  openFileActions();
  expect(screen.getByText(i18n.t('chat.lightbox.openInExplorer'))).toBeTruthy();
  expect(screen.queryByText(i18n.t('chat.media.openWithApp'))).toBeNull();
});

it('keeps only download for a remote SQL preview', async () => {
  mockFile('');
  Object.assign(window.electronAPI, { fileBrowser: {
    onTransferProgress: () => () => {},
    chatFetch: async () => ({ ok: true, stale: false, size: 8, cachePath: '/cache/query.sql' }),
    readCached: async () => ({ ok: true, kind: 'text', content: 'SELECT 1' }),
  } });
  render(renderDocument('/remote/query.sql', remoteContext()));
  await screen.findByText('SELECT 1');
  openFileActions();
  expect(screen.getByText(i18n.t('chat.remoteFile.downloadToLocal'))).toBeTruthy();
  expect(screen.queryByText(i18n.t('chat.media.openWithApp'))).toBeNull();
});

it.each(['build.js', 'build.py'])('downloads oversized remote %s instead of opening it', async (name) => {
  const { openPath, showItemInFolder, chatDownload } = mockOversizeFile(name);
  render(renderDocument('/remote/' + name, remoteContext()));
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('chat.remoteFile.downloadToLocal') }));
  await vi.waitFor(() => expect(showItemInFolder).toHaveBeenCalledExactlyOnceWith({ filePath: '/downloads/' + name }));
  expect(chatDownload).toHaveBeenCalledWith(expect.objectContaining({ absPath: '/remote/' + name }));
  expect(screen.queryByRole('button', { name: i18n.t('chat.textLightbox.openInSystem') })).toBeNull();
  expect(openPath).not.toHaveBeenCalled();
});

it.each([
  ['/remote/log.txt', remoteContext(), '/cache/copy-log.txt'],
  ['/alias/build.py', gitFileContext(), '/alias/build.py'],
])('still opens oversized %s in the system app', async (filePath, context, target) => {
  const { openPath } = mockOversizeFile(filePath.split('/').pop()!);
  render(renderDocument(filePath, context));
  fireEvent.click(await screen.findByRole('button', { name: i18n.t('chat.textLightbox.openInSystem') }));
  await vi.waitFor(() => expect(openPath).toHaveBeenCalledExactlyOnceWith(target));
});
