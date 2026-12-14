// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { use, useRef, useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import type { FileDiff, ReviewScope } from '@/lib/gitReview.types';
import { LOCAL_FILE_ORIGIN } from '@/lib/sessionFileOrigin';
import { ChatSessionFileProvider } from '../ChatSessionFileContext';
import { TextLightbox } from '../TextLightbox';
import { AttachmentCollectionContext, AttachmentCollectionPreview } from '../AttachmentCollection';

const state = vi.hoisted(() => ({ line: vi.fn(), parse: vi.fn(), pendingFile: null as Promise<void> | null }));
vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), parse: state.parse } }));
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

function gitScope(repoRoot: string | null, disabledReason: ReviewScope['disabledReason'] = null): ReviewScope {
  return {
    sessionId: 'sess-1',
    workdir: '/repo',
    worktreePath: null,
    workingDir: '/repo',
    repoRoot,
    branch: 'main',
    headOid: 'abc1234',
    isDetached: false,
    isUnborn: false,
    source: 'workingDir',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: false },
    disabledReason,
    disabledMessage: null,
    resolutionChain: [],
  };
}

function sampleDiff(path: string, oldLine: string, newLine: string, source: 'unstaged' | 'staged' = 'unstaged'): FileDiff {
  return {
    id: `${source}:${path}`,
    source,
    path,
    oldPath: null,
    status: 'modified',
    kind: 'text',
    size: 24,
    additions: 1,
    deletions: 1,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: '100644', new: '100644' },
    index: { oldOid: '1111111', newOid: '2222222' },
    rawHeader: `diff --git a/${path} b/${path}`,
    rawPatch: `--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-${oldLine}\n+${newLine}`,
    hunks: [
      {
        index: 0,
        header: '@@ -1,1 +1,1 @@',
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        section: '',
        lines: [
          {
            index: 0,
            type: 'delete',
            content: oldLine,
            raw: `-${oldLine}`,
            oldLineNumber: 1,
            newLineNumber: null,
            originalLineNumber: 1,
            selectable: true,
            noTrailingNewLine: false,
          },
          {
            index: 1,
            type: 'add',
            content: newLine,
            raw: `+${newLine}`,
            oldLineNumber: null,
            newLineNumber: 1,
            originalLineNumber: 1,
            selectable: true,
            noTrailingNewLine: false,
          },
        ],
        selectableLines: [0, 1],
        raw: `-${oldLine}\n+${newLine}`,
      },
    ],
    error: null,
  };
}

it('omits Git Diff toggle for outside-repo, clean, and non-git files', async () => {
  const fileDiff = vi.fn(async () => ({ scope: gitScope('/repo'), diff: null }));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      readTextFilePreview: vi.fn().mockResolvedValue({ success: true, data: 'hello', size: 5 }),
      gitReview: { fileDiff },
    },
  });

  const outside = render(
    <ChatSessionFileProvider value={{ sessionId: 'sess-1', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}>
      <TextLightbox filePath="/outside/other.ts" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  await waitFor(() => expect(screen.getByText('hello')).toBeTruthy());
  expect(fileDiff).not.toHaveBeenCalled();
  expect(screen.queryByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') })).toBeNull();
  outside.unmount();

  const clean = render(
    <ChatSessionFileProvider value={{ sessionId: 'sess-1', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}>
      <TextLightbox filePath="/repo/clean.ts" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  await waitFor(() => expect(fileDiff).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') })).toBeNull();
  clean.unmount();

  fileDiff.mockClear();
  fileDiff.mockResolvedValue({ scope: gitScope(null, 'non-git'), diff: null });
  render(
    <ChatSessionFileProvider value={{ sessionId: 'sess-1', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}>
      <TextLightbox filePath="/repo/plain.ts" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  await waitFor(() => expect(fileDiff).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') })).toBeNull();
});

it('retries with repoRoot-relative path in a subdirectory workdir and ignores stale probes after switching files', async () => {
  const stale = Promise.withResolvers<{ scope: ReviewScope; diff: FileDiff | null }>();
  const subDiff = sampleDiff('apps/desktop/src/app.ts', 'oldVal', 'newVal');
  const fileDiff = vi.fn(async ({ source, path }: { source: string; path: string }) => {
    if (path === 'slow.ts') return stale.promise;
    if (path === 'src/app.ts') return { scope: gitScope('/repo'), diff: null };
    if (path === 'apps/desktop/src/app.ts' && source === 'unstaged') {
      return { scope: gitScope('/repo'), diff: subDiff };
    }
    return { scope: gitScope('/repo'), diff: null };
  });
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      readTextFilePreview: vi.fn().mockResolvedValue({ success: true, data: 'newVal', size: 6 }),
      gitReview: { fileDiff },
    },
  });

  const view = render(
    <ChatSessionFileProvider
      value={{ sessionId: 'sess-1', workingDir: '/repo/apps/desktop', origin: LOCAL_FILE_ORIGIN }}
    >
      <TextLightbox filePath="/repo/apps/desktop/src/app.ts" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  const diffTab = await screen.findByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') });
  fireEvent.click(diffTab);
  expect(document.querySelector('[data-text-lightbox-git-diff="unstaged"]')?.textContent).toContain('oldVal');
  expect((screen.getByRole('button', { name: i18n.t('attachmentPreview.find') }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('chat.lightbox.copyContent') }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith(subDiff.rawPatch));
  view.unmount();

  fileDiff.mockClear();
  const raceView = render(
    <ChatSessionFileProvider value={{ sessionId: 'sess-1', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}>
      <TextLightbox filePath="/repo/slow.ts" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  await waitFor(() => expect(fileDiff).toHaveBeenCalledWith({ sessionId: 'sess-1', source: 'unstaged', path: 'slow.ts' }));

  raceView.rerender(
    <ChatSessionFileProvider value={{ sessionId: 'sess-1', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}>
      <TextLightbox filePath="/repo/fast-clean.ts" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  await waitFor(() => expect(fileDiff).toHaveBeenCalledWith({ sessionId: 'sess-1', source: 'unstaged', path: 'fast-clean.ts' }));

  await act(async () => {
    stale.resolve({ scope: gitScope('/repo'), diff: sampleDiff('slow.ts', 'staleOld', 'staleNew') });
  });
  expect(screen.queryByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') })).toBeNull();
});

it('never renders a colliding repo-root diff in a subdirectory workdir and fails closed when filePath is outside scope.repoRoot', async () => {
  const rootPkgDiff = sampleDiff('package.json', 'rootOld', 'rootNew');
  const desktopPkgDiff = sampleDiff('apps/desktop/package.json', 'desktopOld', 'desktopNew');
  const worktreeNotesDiff = sampleDiff('notes.txt', 'worktreeOld', 'worktreeNew');

  let desktopDirty = false;
  const fileDiff = vi.fn(async ({ source, path }: { source: string; path: string }) => {
    if (path === 'package.json' && source === 'unstaged') {
      return { scope: gitScope('/repo'), diff: rootPkgDiff };
    }
    if (path === 'apps/desktop/package.json' && source === 'unstaged') {
      return { scope: gitScope('/repo'), diff: desktopDirty ? desktopPkgDiff : null };
    }
    if (path === 'notes.txt' && source === 'unstaged') {
      return { scope: gitScope('/worktrees/sess-1'), diff: worktreeNotesDiff };
    }
    return { scope: gitScope('/repo'), diff: null };
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      readTextFilePreview: vi.fn().mockResolvedValue({ success: true, data: '{}', size: 2 }),
      gitReview: { fileDiff },
    },
  });

  const cleanSubdir = render(
    <ChatSessionFileProvider
      value={{ sessionId: 'sess-1', workingDir: '/repo/apps/desktop', origin: LOCAL_FILE_ORIGIN }}
    >
      <TextLightbox filePath="/repo/apps/desktop/package.json" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  await waitFor(() =>
    expect(fileDiff).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      source: 'unstaged',
      path: 'apps/desktop/package.json',
    }),
  );
  expect(screen.queryByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') })).toBeNull();
  cleanSubdir.unmount();

  desktopDirty = true;
  fileDiff.mockClear();
  const dirtySubdir = render(
    <ChatSessionFileProvider
      value={{ sessionId: 'sess-1', workingDir: '/repo/apps/desktop', origin: LOCAL_FILE_ORIGIN }}
    >
      <TextLightbox filePath="/repo/apps/desktop/package.json" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  fireEvent.click(await screen.findByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') }));
  const diffText = document.querySelector('[data-text-lightbox-git-diff="unstaged"]')?.textContent ?? '';
  expect(diffText).toContain('desktopOld');
  expect(diffText).toContain('desktopNew');
  expect(diffText).not.toContain('rootOld');
  dirtySubdir.unmount();

  fileDiff.mockClear();
  render(
    <ChatSessionFileProvider
      value={{ sessionId: 'sess-1', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}
    >
      <TextLightbox filePath="/repo/notes.txt" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
  );
  await waitFor(() =>
    expect(fileDiff).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      source: 'unstaged',
      path: 'notes.txt',
    }),
  );
  expect(screen.queryByRole('radio', { name: i18n.t('chat.textLightbox.gitDiff') })).toBeNull();
});
