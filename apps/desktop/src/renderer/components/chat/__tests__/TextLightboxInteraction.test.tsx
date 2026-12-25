// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { use, useRef, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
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
vi.mock('../MarkdownRenderer', () => ({ MarkdownRenderer: () => <video aria-label="Preview video" tabIndex={0} /> }));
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

function renderDocument(filePath: string, context = gitFileContext()) {
  return <ChatSessionFileProvider value={context}><TextLightbox filePath={filePath} onClose={vi.fn()} /></ChatSessionFileProvider>;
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

it('refreshes the open code changes and keeps them in view when the file is reloaded', async () => {
  mockFile('current file');
  let version = 1;
  const stat = vi.fn(async ({ relPath }) => relPath
    ? { type: 'file' }
    : { type: 'directory', resolvedPath: '/repo' });
  const fileDiff = vi.fn(async ({ sessionId, path, source }) => ({
    scope: { sessionId, repoRoot: '/repo' },
    diff: { id: source + path, source, path, kind: 'text', hunks: [{ header: `${source} ${path} v${version}` }] },
  }));
  const readTextFilePreview = vi.fn(async () => ({
    success: true,
    data: `current file v${version}`,
    size: 10,
  }));
  Object.assign(window.electronAPI, { fileBrowser: { stat }, gitReview: { fileDiff }, readTextFilePreview });
  function Host() {
    const [refreshToken, setRefreshToken] = useState(0);
    return (
      <ChatSessionFileProvider value={gitFileContext({ workingDir: '/repo' })}>
        <TextLightbox
          filePath="/repo/file.txt"
          refreshToken={refreshToken}
          changedBadge={<button onClick={() => { version = 2; setRefreshToken((token) => token + 1); }}>refresh file</button>}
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

  fireEvent.click(screen.getByText('refresh file'));
  await screen.findByText('unstaged file.txt v2');
  expect(screen.getByText('staged file.txt v2')).toBeTruthy();
  expect(screen.queryByText('unstaged file.txt v1')).toBeNull();
  expect(readTextFilePreview).toHaveBeenCalledTimes(2);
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
