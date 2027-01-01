// @vitest-environment jsdom
import { Suspense, startTransition, useState, type ComponentProps } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { FileLightbox } from '@/components/chat/FileLightbox';
import { FileChangedBadge } from '@/components/chat/FilePreviewLightboxHost';
import { Tooltip } from '@/components/ui/tooltip';
import { i18n } from '@/i18n';
import type { FileContent } from '@/features/cc-agent/workdir-browse/hooks/useFileContent';

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
}));

vi.mock('@/components/markdown/PlaintextEditor', async () => {
  const React = await import('react');
  return {
    PlaintextEditor: React.forwardRef(function MockPlaintextEditor(
      props: { initialValue: string },
      ref: React.ForwardedRef<unknown>,
    ) {
      React.useImperativeHandle(ref, () => ({
        getValue: () => props.initialValue,
        hasPendingChanges: () => false,
        flushPendingChanges: () => undefined,
        setValue: () => undefined,
        scrollToLine: () => undefined,
        getViewportTopLine: () => 1,
        getSelectionText: () => null,
        getSelectionLineRange: () => null,
        insertMarkdownTableAt: () => undefined,
        search: {
          findAll: () => 0,
          setActive: () => undefined,
          clear: () => undefined,
          indexOfLine: () => 0,
        },
      }));
      return <textarea data-testid="mock-plaintext-editor" readOnly value={props.initialValue} />;
    }),
  };
});

const docxRace = vi.hoisted(() => ({
  suspendForMtime: null as number | null,
  suspended: null as Promise<void> | null,
  release: null as (() => void) | null,
  renderVersions: [] as string[],
}));

vi.mock('@/features/cc-agent/workdir-browse/DocxPreview', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('@/features/cc-agent/workdir-browse/DocxPreview')
  >();
  const React = await import('react');
  return {
    ...actual,
    DocxPreview: function SuspendingDocxPreview(
      props: ComponentProps<typeof actual.DocxPreview>,
    ) {
      docxRace.renderVersions.push(`${props.size}:${props.mtimeMs}`);
      if (docxRace.suspendForMtime === props.mtimeMs) {
        if (!docxRace.suspended) {
          docxRace.suspended = new Promise<void>((resolve) => {
            docxRace.release = () => resolve();
          });
        }
        throw docxRace.suspended;
      }
      return React.createElement(actual.DocxPreview, props);
    },
  };
});

const contentControl = vi.hoisted(() => ({
  initial: null as unknown as FileContent,
  setContent: null as ((content: FileContent) => void) | null,
  refresh: vi.fn(),
  failed: null as { relPath: string; cachePath?: string } | null,
}));

vi.mock('@/features/cc-agent/workdir-browse/hooks/useFileContent', async () => {
  const React = await import('react');
  return {
    useFileContent: () => {
      const [content, setContent] = React.useState<FileContent>(() => contentControl.initial);
      contentControl.setContent = setContent;
      const setPreviewFailed = React.useCallback(
        (failed: boolean, target: { relPath: string; cachePath?: string }) => {
          if (failed) {
            contentControl.failed = target;
            return;
          }
          const current = contentControl.failed;
          if (
            current &&
            current.relPath === target.relPath &&
            current.cachePath === target.cachePath
          ) {
            contentControl.failed = null;
          }
        },
        [],
      );
      const isPreviewFailed = React.useCallback(
        (target: FileContent, relPath: string) => {
          const failed = contentControl.failed;
          if (!failed || failed.relPath !== relPath) return false;
          if (target.kind === 'binary') return failed.cachePath === undefined;
          return false;
        },
        [],
      );
      return {
        content,
        autosaveReady: true,
        refresh: contentControl.refresh,
        setLocal: () => undefined,
        setPreviewFailed,
        isPreviewFailed,
      };
    },
  };
});

const readDocxPreview = vi.fn();

type DocxParseResult = Awaited<ReturnType<typeof window.electronAPI.readDocxPreview>>;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function binaryContent(size: number, mtimeMs: number): FileContent {
  return {
    kind: 'binary',
    stat: { relPath: 'brief.docx', type: 'file', size, mtimeMs },
  };
}

function headingData(text: string): DocxParseResult {
  return {
    blocks: [{ kind: 'heading', level: 1, text }],
    truncated: false,
  };
}

function RaceLightbox({ onRefreshed }: { onRefreshed: (fresh: boolean) => void }) {
  const [refreshToken, setRefreshToken] = useState(0);
  return (
    <Tooltip.Provider>
      <ChatSessionFileProvider
        value={{ sessionId: 's', workingDir: '/work/docs', origin: { kind: 'local' } }}
      >
        <Suspense fallback={<div data-testid="docx-suspense-fallback" />}>
          <FileLightbox
            filePath="/work/docs/brief.docx"
            onClose={vi.fn()}
            refreshToken={refreshToken}
            onRefreshed={onRefreshed}
            changedBadge={
              <FileChangedBadge onClick={() => setRefreshToken((token) => token + 1)} />
            }
          />
        </Suspense>
      </ChatSessionFileProvider>
    </Tooltip.Provider>
  );
}

function renderRaceLightbox(onRefreshed = vi.fn()) {
  const view = render(<RaceLightbox onRefreshed={onRefreshed} />);
  return { view, onRefreshed };
}

function refreshBadge() {
  return screen.getByRole('button', { name: i18n.t('chat.filePreview.changed') });
}

async function flushMicrotasks(count = 8) {
  await act(async () => {
    for (let index = 0; index < count; index += 1) await Promise.resolve();
  });
}

function startSuspendedV2Render() {
  docxRace.suspendForMtime = 2000;
  act(() => {
    startTransition(() => {
      contentControl.setContent?.(binaryContent(2345, 2000));
    });
  });
}

async function releaseSuspendedRender() {
  docxRace.suspendForMtime = null;
  const release = docxRace.release;
  await act(async () => {
    release?.();
    for (let index = 0; index < 12; index += 1) await Promise.resolve();
  });
}

beforeEach(() => {
  localStorage.clear();
  docxRace.suspendForMtime = null;
  docxRace.suspended = null;
  docxRace.release = null;
  docxRace.renderVersions = [];
  contentControl.initial = binaryContent(1234, 1000);
  contentControl.setContent = null;
  contentControl.refresh.mockReset();
  contentControl.failed = null;
  readDocxPreview.mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      readDocxPreview,
      openSystemPreview: vi.fn(async () => true),
      openPath: vi.fn(async () => ({ success: true })),
      showItemInFolder: vi.fn(async () => ({ success: true })),
      onSelectionContextMenuAddToChat: () => () => undefined,
      appShortcuts: {
        getState: () => ({ platform: 'darwin', overrides: {}, globalFailures: [] }),
        onChanged: () => () => undefined,
      },
      fileBrowser: {
        readFile: vi.fn(),
        stat: vi.fn(),
        chatFetch: vi.fn(),
        chatCancel: vi.fn(async () => undefined),
        onTransferProgress: () => () => undefined,
        onEvent: () => () => undefined,
      },
    },
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it('keeps the new version pending when the old version succeeds during its suspended render', async () => {
  const oldParse = deferred<DocxParseResult>();
  const newParse = deferred<DocxParseResult>();
  readDocxPreview
    .mockImplementationOnce(() => oldParse.promise)
    .mockImplementationOnce(() => newParse.promise);
  const { onRefreshed } = renderRaceLightbox();
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));

  fireEvent.click(refreshBadge());
  startSuspendedV2Render();
  expect(docxRace.renderVersions).toContain('2345:2000');
  expect(screen.queryByTestId('docx-suspense-fallback')).toBeNull();
  expect(onRefreshed).not.toHaveBeenCalled();

  await act(async () => {
    oldParse.resolve(headingData('旧版完成'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onRefreshed).not.toHaveBeenCalled();

  await releaseSuspendedRender();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
  expect(onRefreshed).not.toHaveBeenCalled();

  await act(async () => {
    newParse.resolve(headingData('新版完成'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(await screen.findByRole('heading', { name: '新版完成' })).toBeTruthy();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);

  fireEvent.click(refreshBadge());
  await flushMicrotasks();
  await act(async () => {
    contentControl.setContent?.(binaryContent(2345, 2000));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onRefreshed.mock.calls).toEqual([[true], [true]]);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
});

it('keeps the new version pending when the old version fails during its suspended render and retries on the same version', async () => {
  const oldParse = deferred<DocxParseResult>();
  const newParse = deferred<DocxParseResult>();
  const retryParse = deferred<DocxParseResult>();
  readDocxPreview
    .mockImplementationOnce(() => oldParse.promise)
    .mockImplementationOnce(() => newParse.promise)
    .mockImplementationOnce(() => retryParse.promise);
  const { onRefreshed } = renderRaceLightbox();
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));

  fireEvent.click(refreshBadge());
  startSuspendedV2Render();
  expect(docxRace.renderVersions).toContain('2345:2000');

  await act(async () => {
    oldParse.reject(new Error('[INTERNAL] old preview failed'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onRefreshed).not.toHaveBeenCalled();

  await releaseSuspendedRender();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
  expect(onRefreshed).not.toHaveBeenCalled();

  await act(async () => {
    newParse.reject(new Error('[INTERNAL] current preview failed'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(
    await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported')),
  ).toBeTruthy();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(false);

  fireEvent.click(refreshBadge());
  await flushMicrotasks();
  await act(async () => {
    contentControl.setContent?.(binaryContent(2345, 2000));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(readDocxPreview).toHaveBeenCalledTimes(3);
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(false);

  await act(async () => {
    retryParse.resolve(headingData('重试完成'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(await screen.findByRole('heading', { name: '重试完成' })).toBeTruthy();
  expect(onRefreshed.mock.calls).toEqual([[false], [true]]);
  expect(readDocxPreview).toHaveBeenCalledTimes(3);
});

it('keeps the displayed old version pending after a suspended new render is abandoned', async () => {
  const oldParse = deferred<DocxParseResult>();
  readDocxPreview.mockImplementationOnce(() => oldParse.promise);
  const { onRefreshed } = renderRaceLightbox();
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));

  fireEvent.click(refreshBadge());
  startSuspendedV2Render();
  expect(docxRace.renderVersions).toContain('2345:2000');

  await act(async () => {
    oldParse.resolve(headingData('旧版完成'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onRefreshed).not.toHaveBeenCalled();

  await act(async () => {
    contentControl.setContent?.(binaryContent(1234, 1000));
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
  });
  expect(await screen.findByRole('heading', { name: '旧版完成' })).toBeTruthy();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);

  await releaseSuspendedRender();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
});
