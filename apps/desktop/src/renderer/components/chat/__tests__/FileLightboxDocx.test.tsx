// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useLayoutEffect, useState, type ComponentProps, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { FileLightbox } from '@/components/chat/FileLightbox';
import { FileChangedBadge } from '@/components/chat/FilePreviewLightboxHost';
import { Tooltip } from '@/components/ui/tooltip';
import type { ChatFileFetchOutcome } from '@/lib/remoteFileOpen';
import {
  __testing as dataOwnerGenerationTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { i18n } from '@/i18n';
import type { SessionFileOrigin } from '@/lib/sessionFileOrigin';
import {
  _resetMediaPreviewOpenPreferenceForTests,
  MEDIA_PREVIEW_OPEN_STORAGE_KEY,
} from '@/hooks/useMediaPreviewOpenPreference';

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

interface MockPdfPreviewProps {
  workdir: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  cached?: boolean;
  onRenderStateChange?: (state: 'rendered' | 'error') => void;
}

const pdfPreviewMock = vi.hoisted(() => ({
  mounts: 0,
  fail: (() => undefined) as () => void,
}));

vi.mock('@/features/cc-agent/workdir-browse/PdfPreview', async () => {
  const React = await import('react');
  return {
    PdfPreview: function MockPdfPreview(props: MockPdfPreviewProps) {
      const [failed, setFailed] = React.useState(false);
      pdfPreviewMock.fail = () => {
        setFailed(true);
        props.onRenderStateChange?.('error');
      };
      React.useEffect(() => {
        pdfPreviewMock.mounts += 1;
      }, []);
      if (failed) {
        return React.createElement('div', { 'data-testid': 'mock-pdf-error' }, 'PDF failed');
      }
      return React.createElement('div', { 'data-testid': 'mock-pdf-preview' });
    },
  };
});

const readDocxPreview = vi.fn();
const readFile = vi.fn();
const stat = vi.fn();
const chatFetch = vi.fn();
const chatCancel = vi.fn();
const fileEventListeners = new Set<
  (event: { workdir: string; relPath: string; type?: string }) => void
>();

function emitFileChange(relPath: string) {
  for (const listener of [...fileEventListeners]) {
    listener({ workdir: '/work/docs', relPath, type: 'change' });
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function LocalDocxLightbox({
  filePath,
  onClose = vi.fn(),
  onRefreshed,
}: {
  filePath: string;
  onClose?: () => void;
  onRefreshed?: (fresh: boolean) => void;
}) {
  const [refreshToken, setRefreshToken] = useState(0);
  return (
    <ChatSessionFileProvider
      value={{ sessionId: 's', workingDir: '/work/docs', origin: { kind: 'local' } }}
    >
      <FileLightbox
        filePath={filePath}
        onClose={onClose}
        refreshToken={refreshToken}
        onRefreshed={onRefreshed}
        changedBadge={
          <FileChangedBadge onClick={() => setRefreshToken((token) => token + 1)} />
        }
      />
    </ChatSessionFileProvider>
  );
}

function localDocxTree(
  filePath = '/work/docs/brief.docx',
  onRefreshed?: (fresh: boolean) => void,
) {
  return (
    <Tooltip.Provider>
      <LocalDocxLightbox filePath={filePath} onRefreshed={onRefreshed} />
    </Tooltip.Provider>
  );
}

function renderLocalDocx(
  filePath = '/work/docs/brief.docx',
  onRefreshed?: (fresh: boolean) => void,
) {
  return render(localDocxTree(filePath, onRefreshed));
}

function refreshBadge() {
  return screen.getByRole('button', { name: i18n.t('chat.filePreview.changed') });
}

type RemoteDownload = ChatFileFetchOutcome;
type ChatFetchParams = Parameters<typeof window.electronAPI.fileBrowser.chatFetch>[0];
type ReadFileParams = Parameters<typeof window.electronAPI.fileBrowser.readFile>[0];
type ReadFileResult = Awaited<ReturnType<typeof window.electronAPI.fileBrowser.readFile>>;
type StatParams = Parameters<typeof window.electronAPI.fileBrowser.stat>[0];
type StatResult = Awaited<ReturnType<typeof window.electronAPI.fileBrowser.stat>>;
type ReadDocxParams = Parameters<typeof window.electronAPI.readDocxPreview>[0];
type DocxParseResult = Awaited<ReturnType<typeof window.electronAPI.readDocxPreview>>;

const REMOTE_WORKDIR = '/remote/work';
const REMOTE_FILE = '/remote/work/docs/brief.docx';
const REMOTE_ORIGIN: SessionFileOrigin = { kind: 'device', deviceId: 'device-a' };

function RemoteDocxLightbox({
  filePath = REMOTE_FILE,
  sessionId = 'task-a',
  workingDir = REMOTE_WORKDIR,
  origin = REMOTE_ORIGIN,
  onRefreshed,
}: {
  filePath?: string;
  sessionId?: string;
  workingDir?: string;
  origin?: SessionFileOrigin;
  onRefreshed?: (fresh: boolean) => void;
}) {
  const [refreshToken, setRefreshToken] = useState(0);
  return (
    <ChatSessionFileProvider value={{ sessionId, workingDir, origin }}>
      <FileLightbox
        filePath={filePath}
        onClose={vi.fn()}
        refreshToken={refreshToken}
        onRefreshed={onRefreshed}
        changedBadge={
          <FileChangedBadge onClick={() => setRefreshToken((token) => token + 1)} />
        }
      />
    </ChatSessionFileProvider>
  );
}

function remoteDocxTree(props: ComponentProps<typeof RemoteDocxLightbox> = {}) {
  return (
    <Tooltip.Provider>
      <RemoteDocxLightbox {...props} />
    </Tooltip.Provider>
  );
}

function renderRemoteDocx(props: ComponentProps<typeof RemoteDocxLightbox> = {}) {
  return render(remoteDocxTree(props));
}

function ControlledRemoteDocxLightbox({
  version,
  filePath = REMOTE_FILE,
  sessionId = 'task-a',
  workingDir = REMOTE_WORKDIR,
  origin = REMOTE_ORIGIN,
  refreshToken = 0,
  onRefreshed,
  onLayoutCommit,
  onLayoutUnmount,
}: {
  version: number;
  filePath?: string;
  sessionId?: string;
  workingDir?: string;
  origin?: SessionFileOrigin;
  refreshToken?: number;
  onRefreshed?: (fresh: boolean) => void;
  onLayoutCommit?: (version: number) => void;
  onLayoutUnmount?: (version: number) => void;
}) {
  useLayoutEffect(() => {
    onLayoutCommit?.(version);
    return () => onLayoutUnmount?.(version);
  }, [version, onLayoutCommit, onLayoutUnmount]);
  return (
    <ChatSessionFileProvider value={{ sessionId, workingDir, origin }}>
      <FileLightbox
        filePath={filePath}
        onClose={vi.fn()}
        refreshToken={refreshToken}
        onRefreshed={onRefreshed}
      />
    </ChatSessionFileProvider>
  );
}

function controlledRemoteDocxTree(props: ComponentProps<typeof ControlledRemoteDocxLightbox>) {
  return (
    <Tooltip.Provider>
      <ControlledRemoteDocxLightbox {...props} />
    </Tooltip.Provider>
  );
}

async function mountControlled(element: ReactElement) {
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  await act(async () => {
    root.render(element);
  });
  let unmounted = false;
  return {
    root,
    async unmount() {
      if (unmounted) return;
      unmounted = true;
      await act(async () => {
        root.unmount();
      });
      container.remove();
    },
  };
}

async function withoutActEnvironment(run: () => Promise<void>) {
  const prevActEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
  try {
    await run();
  } finally {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = prevActEnvironment;
  }
}

async function flushMicrotasks() {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function cacheBase(cachePath: string) {
  return cachePath.split('/').at(-1)!;
}

function cacheMeta(cachePath: string, size: number, mtimeMs: number) {
  return { relPath: cacheBase(cachePath), type: 'file' as const, size, mtimeMs };
}

function mockBinaryReadFile() {
  readFile.mockImplementation(async (_params: ReadFileParams): Promise<ReadFileResult> => ({
    ok: false,
    code: 'BINARY_FILE',
  }));
}

function mockStatMeta(size = 1234, mtimeMs = 1000) {
  stat.mockImplementation(async (params: StatParams): Promise<StatResult> => ({
    relPath: params.relPath,
    type: 'file',
    size,
    mtimeMs,
  }));
}

async function flushActMicrotasks() {
  await act(async () => {
    for (let index = 0; index < 24; index += 1) await Promise.resolve();
  });
}

async function resolveStage<T>(stage: ReturnType<typeof deferred<T>>, value: NoInfer<T>) {
  await act(async () => {
    stage.resolve(value);
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function loadRemoteDocx({
  cachePath = '/cache/source-a-v2-11111111111111111111-brief.docx',
  title = '远程旧版标题',
  paragraph = '远程旧版正文',
  props = {},
}: {
  cachePath?: string;
  title?: string;
  paragraph?: string;
  props?: ComponentProps<typeof RemoteDocxLightbox>;
} = {}) {
  const download = deferred<RemoteDownload>();
  const read = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const fileStat = deferred<ReturnType<typeof cacheMeta>>();
  const parse = deferred<ReturnType<typeof headingData>>();
  chatFetch.mockReturnValueOnce(download.promise);
  readFile.mockReturnValueOnce(read.promise);
  stat.mockReturnValueOnce(fileStat.promise);
  readDocxPreview.mockReturnValueOnce(parse.promise);
  const view = renderRemoteDocx(props);
  expect(chatFetch).toHaveBeenCalledTimes(1);
  await resolveStage(download, { ok: true, cachePath, stale: false, size: 1234 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
  expect(readFile).toHaveBeenLastCalledWith(expect.objectContaining({
    workdir: cachePath.slice(0, cachePath.lastIndexOf('/')),
    relPath: cacheBase(cachePath),
  }));
  await resolveStage(read, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(1));
  await resolveStage(fileStat, cacheMeta(cachePath, 1234, 1000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: cachePath });
  await resolveStage(parse, headingData(title, paragraph));
  const heading = await screen.findByRole('heading', { name: title });
  const paragraphNode = screen.getByText(paragraph);
  const scroller = heading.closest('.overflow-auto') as HTMLElement;
  scroller.scrollTop = 180;
  return { view, heading, paragraphNode, scroller, cachePath };
}

function headingData(text: string, paragraph = '正文') {
  return {
    blocks: [
      { kind: 'heading' as const, level: 1, text },
      { kind: 'paragraph' as const, text: paragraph },
    ],
    truncated: false,
  };
}

beforeEach(() => {
  localStorage.clear();
  _resetMediaPreviewOpenPreferenceForTests();
  fileEventListeners.clear();
  pdfPreviewMock.mounts = 0;
  pdfPreviewMock.fail = () => undefined;
  readDocxPreview.mockReset();
  readFile.mockReset();
  stat.mockReset();
  chatFetch.mockReset();
  chatCancel.mockReset().mockResolvedValue(undefined);
  readFile.mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  stat.mockImplementation(async ({ relPath }: { relPath: string }) => ({
    relPath,
    type: 'file',
    size: 1234,
    mtimeMs: 1000,
  }));
  readDocxPreview.mockResolvedValue({
    blocks: [
      { kind: 'heading', level: 1, text: '季度总结' },
      { kind: 'paragraph', text: '本地 docx 正文。' },
    ],
    truncated: false,
  });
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
        readFile,
        stat,
        chatFetch,
        chatCancel,
        onTransferProgress: () => () => undefined,
        onEvent: (
          listener: (event: { workdir: string; relPath: string; type?: string }) => void,
        ) => {
          fileEventListeners.add(listener);
          return () => fileEventListeners.delete(listener);
        },
      },
    },
  });
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  _resetStore();
  _resetMediaPreviewOpenPreferenceForTests();
  dataOwnerGenerationTesting.reset();
});

it('keeps the modal preview for a local docx by default and renders its body', async () => {
  expect(localStorage.getItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY)).toBeNull();
  render(
    <ChatSessionFileProvider
      value={{ sessionId: 's', workingDir: '/work/docs', origin: { kind: 'local' } }}
    >
      <FileLightbox filePath="/work/docs/brief.docx" onClose={vi.fn()} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );

  expect(await screen.findByRole('heading', { name: '季度总结', level: 1 })).toBeTruthy();
  expect(screen.getByRole('dialog', { name: 'brief.docx' })).toBeTruthy();
  expect(screen.getByText('本地 docx 正文。')).toBeTruthy();
  expect(screen.queryByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported'))).toBeNull();
  expect(readDocxPreview).toHaveBeenCalledWith({ filePath: '/work/docs/brief.docx' });
});

it('opens a renderable docx in the sidebar file browser when preference is sidebar', async () => {
  localStorage.setItem(MEDIA_PREVIEW_OPEN_STORAGE_KEY, 'sidebar');
  _resetMediaPreviewOpenPreferenceForTests();
  const onClose = vi.fn();
  render(
    <ChatSessionFileProvider
      value={{ sessionId: 's', workingDir: '/work/docs', origin: { kind: 'local' } }}
    >
      <FileLightbox filePath="/work/docs/brief.docx" onClose={onClose} />
    </ChatSessionFileProvider>,
    { wrapper: Tooltip.Provider },
  );

  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(getBucket('s').tabs).toMatchObject([
    { kind: 'file-browser', state: { selectedFilePath: 'brief.docx' } },
  ]);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(readDocxPreview).not.toHaveBeenCalled();
});

it('keeps loaded local DOCX nodes and scroll through changed-badge refresh delays', async () => {
  const initial = headingData('旧版标题', '旧版正文');
  const updated = headingData('新版标题', '新版正文');
  const refreshRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const refreshParse = deferred<ReturnType<typeof headingData>>();
  let meta = { size: 1234, mtimeMs: 1000 };
  stat.mockImplementation(async ({ relPath }: { relPath: string }) => ({
    relPath,
    type: 'file',
    ...meta,
  }));
  readFile
    .mockReset()
    .mockResolvedValueOnce({ ok: false, code: 'BINARY_FILE' })
    .mockReturnValueOnce(refreshRead.promise);
  readDocxPreview
    .mockReset()
    .mockResolvedValueOnce(initial)
    .mockImplementationOnce(() => refreshParse.promise);

  const onRefreshed = vi.fn();
  renderLocalDocx('/work/docs/brief.docx', onRefreshed);
  const oldHeading = await screen.findByRole('heading', { name: '旧版标题' });
  const oldParagraph = screen.getByText('旧版正文');
  const scroller = oldHeading.closest('.overflow-auto') as HTMLElement;
  expect(scroller).toBeTruthy();
  scroller.scrollTop = 180;

  meta = { size: 2345, mtimeMs: 2000 };
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('heading', { name: '旧版标题' })).toBe(oldHeading);
  expect(oldHeading.isConnected).toBe(true);
  expect(screen.getByText('旧版正文')).toBe(oldParagraph);
  expect(oldHeading.closest('.overflow-auto')).toBe(scroller);
  expect(scroller.scrollTop).toBe(180);

  await act(async () => {
    refreshRead.resolve({ ok: false, code: 'BINARY_FILE' });
    await Promise.resolve();
    await Promise.resolve();
  });
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: '/work/docs/brief.docx' });
  expect(screen.getByRole('heading', { name: '旧版标题' })).toBe(oldHeading);
  expect(oldHeading.closest('.overflow-auto')).toBe(scroller);
  expect(scroller.scrollTop).toBe(180);
  expect(onRefreshed).not.toHaveBeenCalled();

  await act(async () => {
    refreshParse.resolve(updated);
    await Promise.resolve();
    await Promise.resolve();
  });
  const newHeading = await screen.findByRole('heading', { name: '新版标题' });
  expect(newHeading.closest('.overflow-auto')).toBe(scroller);
  expect(screen.getByText('新版正文')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '旧版标题' })).toBeNull();
  expect(scroller.scrollTop).toBe(180);
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
});

it('clears on file switch and ignores a late previous-file parse reply', async () => {
  const lateA = deferred<ReturnType<typeof headingData>>();
  const parseB = deferred<ReturnType<typeof headingData>>();
  let briefMeta = { size: 1000, mtimeMs: 1000 };
  stat.mockImplementation(async ({ relPath }: { relPath: string }) => ({
    relPath,
    type: 'file',
    ...(relPath === 'brief.docx' ? briefMeta : { size: 3000, mtimeMs: 3000 }),
  }));
  readDocxPreview
    .mockReset()
    .mockResolvedValueOnce(headingData('甲文档'))
    .mockImplementationOnce(() => lateA.promise)
    .mockImplementationOnce(() => parseB.promise);

  const view = renderLocalDocx();
  expect(await screen.findByRole('heading', { name: '甲文档' })).toBeTruthy();
  briefMeta = { size: 2000, mtimeMs: 2000 };
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));

  view.rerender(localDocxTree('/work/docs/other.docx'));
  expect(screen.queryByRole('heading', { name: '甲文档' })).toBeNull();
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(3));
  expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: '/work/docs/other.docx' });

  await act(async () => {
    lateA.resolve(headingData('甲迟到版'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(screen.queryByRole('heading', { name: '甲迟到版' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '甲文档' })).toBeNull();

  await act(async () => {
    parseB.resolve(headingData('乙新版'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(await screen.findByRole('heading', { name: '乙新版' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '甲迟到版' })).toBeNull();
  expect(readDocxPreview.mock.calls.map(([args]) => args)).toEqual([
    { filePath: '/work/docs/brief.docx' },
    { filePath: '/work/docs/brief.docx' },
    { filePath: '/work/docs/other.docx' },
  ]);
});

it('clears on permission and validation failures and retries fresh content', async () => {
  const initial = headingData('旧版');
  const updated = headingData('重试新版');
  let meta = { size: 1000, mtimeMs: 1000 };
  stat.mockImplementation(async ({ relPath }: { relPath: string }) => ({
    relPath,
    type: 'file',
    ...meta,
  }));
  readFile
    .mockReset()
    .mockResolvedValueOnce({ ok: false, code: 'BINARY_FILE' })
    .mockResolvedValueOnce({ ok: false, code: 'READ_FAILED', message: 'permission denied' })
    .mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  readDocxPreview
    .mockReset()
    .mockResolvedValueOnce(initial)
    .mockRejectedValueOnce(new Error('[INVALID_PARAMS] invalid archive'))
    .mockResolvedValueOnce(updated);

  renderLocalDocx();
  expect(await screen.findByRole('heading', { name: '旧版' })).toBeTruthy();
  meta = { size: 2000, mtimeMs: 2000 };
  fireEvent.click(refreshBadge());
  expect(await screen.findByTitle('permission denied')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '旧版' })).toBeNull();

  meta = { size: 3000, mtimeMs: 3000 };
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  expect(
    await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported')),
  ).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '旧版' })).toBeNull();

  meta = { size: 4000, mtimeMs: 4000 };
  fireEvent.click(refreshBadge());
  expect(await screen.findByRole('heading', { name: '重试新版' })).toBeTruthy();
  expect(
    screen.queryByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported')),
  ).toBeNull();
  expect(readDocxPreview).toHaveBeenCalledTimes(3);
});

it('clears local text and shows permission error on changed-badge refresh', async () => {
  readFile
    .mockReset()
    .mockResolvedValueOnce({
      ok: true,
      data: {
        content: '旧文本内容',
        relPath: 'notes.txt',
        size: 12,
        mtimeMs: 1000,
        truncated: false,
      },
    })
    .mockResolvedValue({ ok: false, code: 'READ_FAILED', message: 'permission denied' });
  renderLocalDocx('/work/docs/notes.txt');
  const editor = (await screen.findByTestId('mock-plaintext-editor')) as HTMLTextAreaElement;
  expect(editor.value).toBe('旧文本内容');
  fireEvent.click(refreshBadge());
  expect(await screen.findByTitle('permission denied')).toBeTruthy();
  expect(screen.queryByTestId('mock-plaintext-editor')).toBeNull();
  expect(readFile).toHaveBeenCalledTimes(2);
});

it('clears loaded local DOCX when a file change notification becomes unreadable and recovers', async () => {
  let meta = { size: 1000, mtimeMs: 1000 };
  stat.mockImplementation(async ({ relPath }: { relPath: string }) => ({
    relPath,
    type: 'file',
    ...meta,
  }));
  readFile
    .mockReset()
    .mockResolvedValueOnce({ ok: false, code: 'BINARY_FILE' })
    .mockRejectedValueOnce(new Error('permission lost'))
    .mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
  readDocxPreview
    .mockReset()
    .mockResolvedValueOnce(headingData('已加载'))
    .mockResolvedValueOnce(headingData('权限恢复版本'));

  renderLocalDocx();
  expect(await screen.findByRole('heading', { name: '已加载' })).toBeTruthy();
  meta = { size: 2000, mtimeMs: 2000 };
  await act(async () => {
    emitFileChange('brief.docx');
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(await screen.findByTitle('Error: permission lost')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '已加载' })).toBeNull();

  meta = { size: 3000, mtimeMs: 3000 };
  await act(async () => {
    emitFileChange('brief.docx');
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(await screen.findByRole('heading', { name: '权限恢复版本' })).toBeTruthy();
  expect(screen.queryByTitle('Error: permission lost')).toBeNull();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
});

it('clears on data-owner change and unmount before late replies', async () => {
  const lateOld = deferred<ReturnType<typeof headingData>>();
  const ownerParse = deferred<ReturnType<typeof headingData>>();
  const closedParse = deferred<ReturnType<typeof headingData>>();
  const reopenedParse = deferred<ReturnType<typeof headingData>>();
  let meta = { size: 1000, mtimeMs: 1000 };
  stat.mockImplementation(async ({ relPath }: { relPath: string }) => ({
    relPath,
    type: 'file',
    ...meta,
  }));
  readDocxPreview
    .mockReset()
    .mockResolvedValueOnce(headingData('旧所有者初版'))
    .mockImplementationOnce(() => lateOld.promise)
    .mockImplementationOnce(() => ownerParse.promise)
    .mockImplementationOnce(() => closedParse.promise)
    .mockImplementationOnce(() => reopenedParse.promise);

  const view = renderLocalDocx();
  expect(await screen.findByRole('heading', { name: '旧所有者初版' })).toBeTruthy();
  meta = { size: 2000, mtimeMs: 2000 };
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));

  await act(async () => {
    dataOwnerGenerationTesting.reset();
    setDataOwnerGeneration('owner-b', 2);
  });
  expect(screen.queryByRole('heading', { name: '旧所有者初版' })).toBeNull();
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(3));
  expect(screen.queryByRole('heading', { name: '旧所有者初版' })).toBeNull();

  await act(async () => {
    lateOld.resolve(headingData('旧所有者迟到版'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(screen.queryByRole('heading', { name: '旧所有者迟到版' })).toBeNull();
  await act(async () => {
    ownerParse.resolve(headingData('新所有者新版'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(await screen.findByRole('heading', { name: '新所有者新版' })).toBeTruthy();

  meta = { size: 3000, mtimeMs: 3000 };
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(4));
  view.unmount();
  await act(async () => {
    closedParse.resolve(headingData('关闭前解析'));
    await Promise.resolve();
    await Promise.resolve();
  });

  renderLocalDocx();
  expect(screen.queryByRole('heading', { name: '新所有者新版' })).toBeNull();
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(5));
  expect(screen.queryByRole('heading', { name: '关闭前解析' })).toBeNull();
  await act(async () => {
    reopenedParse.resolve(headingData('重开新版'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(await screen.findByRole('heading', { name: '重开新版' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '关闭前解析' })).toBeNull();
});

it.each([
  [
    'versioned cache path',
    '/cache/source-a-v2-11111111111111111111-brief.docx',
    '/cache/source-a-v2-22222222222222222222-brief.docx',
  ],
  [
    'same cache path',
    '/cache/source-a-v2-11111111111111111111-brief.docx',
    '/cache/source-a-v2-11111111111111111111-brief.docx',
  ],
])('keeps remote DOCX body, node, and scroll through %s refresh stages', async (_label, oldCache, newCache) => {
  const onRefreshed = vi.fn();
  const loaded = await loadRemoteDocx({ cachePath: oldCache, props: { onRefreshed } });
  const refreshDownload = deferred<RemoteDownload>();
  const refreshRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const refreshStat = deferred<ReturnType<typeof cacheMeta>>();
  const refreshParse = deferred<ReturnType<typeof headingData>>();
  chatFetch.mockReturnValueOnce(refreshDownload.promise);
  readFile.mockReturnValueOnce(refreshRead.promise);
  stat.mockReturnValueOnce(refreshStat.promise);
  readDocxPreview.mockReturnValueOnce(refreshParse.promise);

  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);
  expect(loaded.heading.isConnected).toBe(true);
  expect(loaded.heading.closest('.overflow-auto')).toBe(loaded.scroller);
  expect(loaded.scroller.scrollTop).toBe(180);
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);

  await resolveStage(refreshDownload, { ok: true, cachePath: newCache, stale: false, size: 2345 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  expect(readFile).toHaveBeenLastCalledWith(expect.objectContaining({
    workdir: newCache.slice(0, newCache.lastIndexOf('/')),
    relPath: cacheBase(newCache),
  }));
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);
  expect(screen.getByText('远程旧版正文')).toBe(loaded.paragraphNode);
  expect(loaded.heading.closest('.overflow-auto')).toBe(loaded.scroller);
  expect(loaded.scroller.scrollTop).toBe(180);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);

  await resolveStage(refreshRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);
  expect(loaded.heading.closest('.overflow-auto')).toBe(loaded.scroller);
  expect(loaded.scroller.scrollTop).toBe(180);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);

  await resolveStage(refreshStat, cacheMeta(newCache, 2345, 2000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: newCache });
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);
  expect(loaded.heading.closest('.overflow-auto')).toBe(loaded.scroller);
  expect(loaded.scroller.scrollTop).toBe(180);

  expect(onRefreshed).not.toHaveBeenCalled();
  await resolveStage(refreshParse, headingData('远程新版标题', '远程新版正文'));
  const newHeading = await screen.findByRole('heading', { name: '远程新版标题' });
  expect(newHeading.closest('.overflow-auto')).toBe(loaded.scroller);
  expect(loaded.scroller.scrollTop).toBe(180);
  expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
  expect(screen.getByText('远程新版正文')).toBeTruthy();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  expect(chatFetch).toHaveBeenCalledTimes(2);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
});

it('keeps the stale prompt and recovers a failed remote DOCX download refresh without extra reads or parses', async () => {
  const onRefreshed = vi.fn();
  const loaded = await loadRemoteDocx({
    cachePath: '/cache/source-a-v2-11111111111111111111-brief.docx',
    props: { onRefreshed },
  });
  chatFetch.mockResolvedValueOnce({ ok: false, code: 'FETCH_FAILED', message: 'offline' });
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  expect(await screen.findByText(i18n.t('chat.remoteFile.staleBadge'))).toBeTruthy();
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);
  expect(loaded.heading.closest('.overflow-auto')).toBe(loaded.scroller);
  expect(loaded.scroller.scrollTop).toBe(180);
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
  expect(onRefreshed).toHaveBeenLastCalledWith(false);

  const retryDownload = deferred<RemoteDownload>();
  const retryRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const retryStat = deferred<ReturnType<typeof cacheMeta>>();
  const retryParse = deferred<ReturnType<typeof headingData>>();
  chatFetch.mockReturnValueOnce(retryDownload.promise);
  readFile.mockReturnValueOnce(retryRead.promise);
  stat.mockReturnValueOnce(retryStat.promise);
  readDocxPreview.mockReturnValueOnce(retryParse.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(3));
  const newCache = '/cache/source-a-v2-33333333333333333333-brief.docx';
  await resolveStage(retryDownload, { ok: true, cachePath: newCache, stale: false, size: 2345 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  await resolveStage(retryRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await resolveStage(retryStat, cacheMeta(newCache, 2345, 2000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: newCache });
  await resolveStage(retryParse, headingData('恢复新版标题', '恢复新版正文'));
  expect(await screen.findByRole('heading', { name: '恢复新版标题' })).toBeTruthy();
  const scroller = screen.getByRole('heading', { name: '恢复新版标题' }).closest('.overflow-auto');
  expect(scroller).toBe(loaded.scroller);
  expect(loaded.scroller.scrollTop).toBe(180);
  expect(screen.queryByText(i18n.t('chat.remoteFile.staleBadge'))).toBeNull();
  expect(onRefreshed).toHaveBeenLastCalledWith(true);
  expect(chatFetch).toHaveBeenCalledTimes(3);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
});

it('shows the controlled failure on an initial remote DOCX forbidden refresh and recovers on retry', async () => {
  const cachePath = '/cache/source-a-v2-11111111111111111111-brief.docx';
  chatFetch
    .mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN', message: 'synthetic denial' })
    .mockResolvedValueOnce({ ok: true, cachePath, stale: false, size: 1234 });
  renderRemoteDocx();
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(1));
  expect(await screen.findByText(i18n.t('logic.errors.openFileFailed'))).toBeTruthy();
  expect(screen.getByRole('button', { name: i18n.t('attachmentPreview.retry') })).toBeTruthy();
  expect(screen.queryByText(i18n.t('chat.remoteFile.staleBadge'))).toBeNull();
  expect(readFile).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
  expect(readDocxPreview).not.toHaveBeenCalled();

  const retryRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const retryStat = deferred<ReturnType<typeof cacheMeta>>();
  const retryParse = deferred<ReturnType<typeof headingData>>();
  readFile.mockReturnValueOnce(retryRead.promise);
  stat.mockReturnValueOnce(retryStat.promise);
  readDocxPreview.mockReturnValueOnce(retryParse.promise);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.retry') }));
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
  await resolveStage(retryRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(1));
  await resolveStage(retryStat, cacheMeta(cachePath, 1234, 1000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  await resolveStage(retryParse, headingData('初始恢复标题', '初始恢复正文'));
  expect(await screen.findByRole('heading', { name: '初始恢复标题' })).toBeTruthy();
  expect(screen.queryByText(i18n.t('logic.errors.openFileFailed'))).toBeNull();
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(stat).toHaveBeenCalledTimes(1);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
});

it('clears loaded remote DOCX on a forbidden refresh, ignores a waiting parse, and recovers fresh reads', async () => {
  const onRefreshed = vi.fn();
  const oldCache = '/cache/source-a-v2-11111111111111111111-brief.docx';
  const refreshCache = '/cache/source-a-v2-22222222222222222222-brief.docx';
  const loaded = await loadRemoteDocx({ cachePath: oldCache, props: { onRefreshed } });
  const refreshDownload = deferred<RemoteDownload>();
  const refreshRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const refreshStat = deferred<ReturnType<typeof cacheMeta>>();
  const waitingParse = deferred<ReturnType<typeof headingData>>();
  chatFetch
    .mockReturnValueOnce(refreshDownload.promise)
    .mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN' });
  readFile.mockReturnValueOnce(refreshRead.promise);
  stat.mockReturnValueOnce(refreshStat.promise);
  readDocxPreview.mockReturnValueOnce(waitingParse.promise);

  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  await resolveStage(refreshDownload, { ok: true, cachePath: refreshCache, stale: false, size: 2345 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  await resolveStage(refreshRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await resolveStage(refreshStat, cacheMeta(refreshCache, 2345, 2000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);

  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(3));
  expect(await screen.findByText(i18n.t('logic.errors.openFileFailed'))).toBeTruthy();
  expect(screen.getByRole('button', { name: i18n.t('attachmentPreview.retry') })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
  expect(loaded.heading.isConnected).toBe(false);
  expect(screen.queryByText(i18n.t('chat.remoteFile.staleBadge'))).toBeNull();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(false);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);

  await resolveStage(waitingParse, headingData('等待解析结果', '等待解析正文'));
  expect(screen.queryByRole('heading', { name: '等待解析结果' })).toBeNull();
  expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
  expect(screen.getByText(i18n.t('logic.errors.openFileFailed'))).toBeTruthy();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(false);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);

  const retryDownload = deferred<RemoteDownload>();
  const retryRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const retryStat = deferred<ReturnType<typeof cacheMeta>>();
  const retryParse = deferred<ReturnType<typeof headingData>>();
  const retryCache = '/cache/source-a-v2-33333333333333333333-brief.docx';
  chatFetch.mockReturnValueOnce(retryDownload.promise);
  readFile.mockReturnValueOnce(retryRead.promise);
  stat.mockReturnValueOnce(retryStat.promise);
  readDocxPreview.mockReturnValueOnce(retryParse.promise);
  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.retry') }));
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(4));
  await resolveStage(retryDownload, { ok: true, cachePath: retryCache, stale: false, size: 3456 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
  await resolveStage(retryRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(3));
  await resolveStage(retryStat, cacheMeta(retryCache, 3456, 2000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(3));
  await resolveStage(retryParse, headingData('恢复新版标题', '恢复新版正文'));
  expect(await screen.findByRole('heading', { name: '恢复新版标题' })).toBeTruthy();
  expect(screen.queryByText(i18n.t('logic.errors.openFileFailed'))).toBeNull();
  expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
  expect(screen.queryByText(i18n.t('chat.remoteFile.staleBadge'))).toBeNull();
  expect(onRefreshed.mock.calls).toEqual([[false], [true]]);
  expect(chatFetch).toHaveBeenCalledTimes(4);
  expect(readFile).toHaveBeenCalledTimes(3);
  expect(stat).toHaveBeenCalledTimes(3);
  expect(readDocxPreview).toHaveBeenCalledTimes(3);
});

it('stops reading an older remote DOCX copy after a forbidden refresh and ignores its late reply', async () => {
  const oldCache = '/cache/source-a-v2-11111111111111111111-brief.docx';
  const acceptedCache = '/cache/source-a-v2-22222222222222222222-brief.docx';
  const loaded = await loadRemoteDocx({ cachePath: oldCache });
  const acceptedDownload = deferred<RemoteDownload>();
  const acceptedRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const forbiddenDownload = deferred<RemoteDownload>();
  chatFetch
    .mockReturnValueOnce(acceptedDownload.promise)
    .mockReturnValueOnce(forbiddenDownload.promise);
  readFile.mockReturnValueOnce(acceptedRead.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  await resolveStage(acceptedDownload, { ok: true, cachePath: acceptedCache, stale: false, size: 2345 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);

  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(3));
  await resolveStage(forbiddenDownload, { ok: false, code: 'FORBIDDEN' });
  expect(await screen.findByText(i18n.t('logic.errors.openFileFailed'))).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
  expect(loaded.heading.isConnected).toBe(false);

  await resolveStage(acceptedRead, { ok: false, code: 'BINARY_FILE' });
  expect(stat).toHaveBeenCalledTimes(1);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
  expect(screen.getByText(i18n.t('logic.errors.openFileFailed'))).toBeTruthy();
});

it('ignores a late forbidden refresh after switching the remote DOCX target and loads the new target', async () => {
  const oldCache = '/cache/source-a-v2-11111111111111111111-brief.docx';
  const nextCache = '/cache/source-a-v2-22222222222222222222-brief.docx';
  const loaded = await loadRemoteDocx({ cachePath: oldCache });
  const oldRefresh = deferred<RemoteDownload>();
  const nextDownload = deferred<RemoteDownload>();
  chatFetch.mockReturnValueOnce(oldRefresh.promise).mockReturnValueOnce(nextDownload.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  const oldRequestId = chatFetch.mock.calls[1][0].requestId;

  const nextRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const nextStat = deferred<ReturnType<typeof cacheMeta>>();
  const nextParse = deferred<ReturnType<typeof headingData>>();
  readFile.mockReturnValueOnce(nextRead.promise);
  stat.mockReturnValueOnce(nextStat.promise);
  readDocxPreview.mockReturnValueOnce(nextParse.promise);
  loaded.view.rerender(remoteDocxTree({ filePath: '/remote/work/docs/other.docx' }));
  expect(chatFetch).toHaveBeenCalledTimes(3);
  expect(chatCancel).toHaveBeenCalledWith(oldRequestId);
  expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();

  await resolveStage(oldRefresh, { ok: false, code: 'FORBIDDEN', message: 'late old target denial' });
  expect(screen.queryByText(i18n.t('logic.errors.openFileFailed'))).toBeNull();
  expect(screen.queryByText(i18n.t('chat.remoteFile.staleBadge'))).toBeNull();
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(stat).toHaveBeenCalledTimes(1);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);

  await resolveStage(nextDownload, { ok: true, cachePath: nextCache, stale: false, size: 2345 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  await resolveStage(nextRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await resolveStage(nextStat, cacheMeta(nextCache, 2345, 2000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  await resolveStage(nextParse, headingData('切换后标题', '切换后正文'));
  expect(await screen.findByRole('heading', { name: '切换后标题' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
  expect(screen.queryByText(i18n.t('logic.errors.openFileFailed'))).toBeNull();
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
});

it('keeps non-DOCX remote refresh behavior on a forbidden download', async () => {
  const cachePath = '/cache/source-a-v2-11111111111111111111-notes.txt';
  chatFetch
    .mockResolvedValueOnce({ ok: true, cachePath, stale: false, size: 12 })
    .mockResolvedValueOnce({ ok: false, code: 'FORBIDDEN' });
  readFile.mockResolvedValueOnce({
    ok: true,
    data: {
      content: '远程旧文本',
      relPath: cacheBase(cachePath),
      size: 12,
      mtimeMs: 1000,
      truncated: false,
    },
  });
  renderRemoteDocx({ filePath: '/remote/work/docs/notes.txt' });
  const editor = (await screen.findByTestId('mock-plaintext-editor')) as HTMLTextAreaElement;
  expect(editor.value).toBe('远程旧文本');

  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  expect(await screen.findByText(i18n.t('chat.remoteFile.staleBadge'))).toBeTruthy();
  expect(screen.getByTestId('mock-plaintext-editor')).toBe(editor);
  expect(editor.value).toBe('远程旧文本');
  expect(screen.queryByText(i18n.t('logic.errors.openFileFailed'))).toBeNull();
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(stat).not.toHaveBeenCalled();
  expect(readDocxPreview).not.toHaveBeenCalled();
});

it('clears old remote DOCX on unreadable cache refresh and recovers fresh content', async () => {
  const loaded = await loadRemoteDocx({
    cachePath: '/cache/source-a-v2-11111111111111111111-brief.docx',
  });
  const failedDownload = deferred<RemoteDownload>();
  const failedRead = deferred<{ ok: false; code: 'READ_FAILED'; message: string }>();
  chatFetch.mockReturnValueOnce(failedDownload.promise);
  readFile.mockReturnValueOnce(failedRead.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  await resolveStage(failedDownload, {
    ok: true,
    cachePath: '/cache/source-a-v2-22222222222222222222-brief.docx',
    stale: false,
    size: 2345,
  });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  await resolveStage(failedRead, { ok: false, code: 'READ_FAILED', message: 'permission denied' });
  expect(await screen.findByTitle('permission denied')).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
  expect(loaded.heading.isConnected).toBe(false);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);

  const retryDownload = deferred<RemoteDownload>();
  const retryRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const retryStat = deferred<ReturnType<typeof cacheMeta>>();
  const retryParse = deferred<ReturnType<typeof headingData>>();
  const newCache = '/cache/source-a-v2-33333333333333333333-brief.docx';
  chatFetch.mockReturnValueOnce(retryDownload.promise);
  readFile.mockReturnValueOnce(retryRead.promise);
  stat.mockReturnValueOnce(retryStat.promise);
  readDocxPreview.mockReturnValueOnce(retryParse.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(3));
  await resolveStage(retryDownload, { ok: true, cachePath: newCache, stale: false, size: 3456 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
  await resolveStage(retryRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await resolveStage(retryStat, cacheMeta(newCache, 3456, 3000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  await resolveStage(retryParse, headingData('重试恢复标题', '重试恢复正文'));
  expect(await screen.findByRole('heading', { name: '重试恢复标题' })).toBeTruthy();
  expect(screen.queryByTitle('permission denied')).toBeNull();
  expect(readFile).toHaveBeenCalledTimes(3);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
});

it('clears old remote DOCX on rejected refresh parse and recovers on the next badge click', async () => {
  const onRefreshed = vi.fn();
  const loaded = await loadRemoteDocx({
    cachePath: '/cache/source-a-v2-11111111111111111111-brief.docx',
    props: { onRefreshed },
  });
  const failedDownload = deferred<RemoteDownload>();
  const failedRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const failedStat = deferred<ReturnType<typeof cacheMeta>>();
  const failedParse = deferred<ReturnType<typeof headingData>>();
  const failedCache = '/cache/source-a-v2-22222222222222222222-brief.docx';
  chatFetch.mockReturnValueOnce(failedDownload.promise);
  readFile.mockReturnValueOnce(failedRead.promise);
  stat.mockReturnValueOnce(failedStat.promise);
  readDocxPreview.mockReturnValueOnce(failedParse.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  await resolveStage(failedDownload, { ok: true, cachePath: failedCache, stale: false, size: 2345 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  await resolveStage(failedRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await resolveStage(failedStat, cacheMeta(failedCache, 2345, 2000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  expect(onRefreshed).not.toHaveBeenCalled();
  await act(async () => {
    failedParse.reject(new Error('[INVALID_PARAMS] invalid archive'));
    await Promise.resolve();
    await Promise.resolve();
  });
  await waitFor(() => expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull());
  expect(loaded.heading.isConnected).toBe(false);
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(false);

  const retryDownload = deferred<RemoteDownload>();
  const retryRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const retryStat = deferred<ReturnType<typeof cacheMeta>>();
  const retryParse = deferred<ReturnType<typeof headingData>>();
  const newCache = '/cache/source-a-v2-33333333333333333333-brief.docx';
  chatFetch.mockReturnValueOnce(retryDownload.promise);
  readFile.mockReturnValueOnce(retryRead.promise);
  stat.mockReturnValueOnce(retryStat.promise);
  readDocxPreview.mockReturnValueOnce(retryParse.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(3));
  await resolveStage(retryDownload, { ok: true, cachePath: newCache, stale: false, size: 3456 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
  await resolveStage(retryRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(3));
  await resolveStage(retryStat, cacheMeta(newCache, 3456, 3000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(3));
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(false);
  await resolveStage(retryParse, headingData('解析恢复标题', '解析恢复正文'));
  expect(await screen.findByRole('heading', { name: '解析恢复标题' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
  expect(onRefreshed.mock.calls).toEqual([[false], [true]]);
  expect(readDocxPreview).toHaveBeenCalledTimes(3);
});

it.each([
  ['file switch', { filePath: '/remote/work/docs/other.docx' }, false],
  ['device switch', { origin: { kind: 'device', deviceId: 'device-b' } as SessionFileOrigin }, false],
  ['ssh source switch', { origin: { kind: 'ssh', remoteHostId: 'ssh-b' } as SessionFileOrigin }, false],
  ['task switch', { sessionId: 'task-b' }, false],
  ['data owner switch', {}, true],
] as Array<[string, ComponentProps<typeof RemoteDocxLightbox>, boolean]>)('ignores a late old remote download across %s without display or reread', async (_label, nextProps, ownerChange) => {
  const oldDownload = deferred<RemoteDownload>();
  const newDownload = deferred<RemoteDownload>();
  const newCache = '/cache/next-source-v2-22222222222222222222-brief.docx';
  chatFetch.mockReturnValueOnce(oldDownload.promise).mockReturnValueOnce(newDownload.promise);
  const view = renderRemoteDocx();
  expect(chatFetch).toHaveBeenCalledTimes(1);
  const oldRequestId = chatFetch.mock.calls[0][0].requestId;

  const newRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const newStat = deferred<ReturnType<typeof cacheMeta>>();
  const newParse = deferred<ReturnType<typeof headingData>>();
  readFile.mockReturnValueOnce(newRead.promise);
  stat.mockReturnValueOnce(newStat.promise);
  readDocxPreview.mockReturnValueOnce(newParse.promise);
  if (ownerChange) {
    await act(async () => {
      setDataOwnerGeneration('owner-b', 2);
      await Promise.resolve();
      await Promise.resolve();
    });
  } else {
    view.rerender(remoteDocxTree(nextProps));
  }
  expect(chatFetch).toHaveBeenCalledTimes(2);
  const newRequest = chatFetch.mock.calls[1][0];
  expect(newRequest.requestId).not.toBe(oldRequestId);
  expect(chatCancel).toHaveBeenCalledWith(oldRequestId);
  if ('filePath' in nextProps) expect(newRequest.absPath).toBe(nextProps.filePath);

  await resolveStage(oldDownload, {
    ok: true,
    cachePath: '/cache/stale-source-v2-11111111111111111111-brief.docx',
    stale: false,
    size: 1234,
  });
  expect(readFile).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
  expect(readDocxPreview).not.toHaveBeenCalled();
  expect(screen.queryByRole('heading', { name: '旧来源迟到标题' })).toBeNull();

  await resolveStage(newDownload, { ok: true, cachePath: newCache, stale: false, size: 2345 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
  expect(readFile).toHaveBeenLastCalledWith(expect.objectContaining({
    workdir: newCache.slice(0, newCache.lastIndexOf('/')),
    relPath: cacheBase(newCache),
  }));
  await resolveStage(newRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(1));
  await resolveStage(newStat, cacheMeta(newCache, 2345, 2000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: newCache });
  await resolveStage(newParse, headingData('新来源标题', '新来源正文'));
  expect(await screen.findByRole('heading', { name: '新来源标题' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '旧来源迟到标题' })).toBeNull();
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(stat).toHaveBeenCalledTimes(1);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
});

it('ignores late remote downloads after unmount and close-reopen without display or reread', async () => {
  const oldDownload = deferred<RemoteDownload>();
  const reopenedDownload = deferred<RemoteDownload>();
  const oldCache = '/cache/source-a-v2-11111111111111111111-brief.docx';
  const newCache = '/cache/source-a-v2-22222222222222222222-brief.docx';
  chatFetch.mockReturnValueOnce(oldDownload.promise).mockReturnValueOnce(reopenedDownload.promise);
  const first = renderRemoteDocx();
  expect(chatFetch).toHaveBeenCalledTimes(1);
  const oldRequestId = chatFetch.mock.calls[0][0].requestId;
  first.unmount();
  expect(chatCancel).toHaveBeenCalledExactlyOnceWith(oldRequestId);

  const reopened = renderRemoteDocx();
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  const newRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const newStat = deferred<ReturnType<typeof cacheMeta>>();
  const newParse = deferred<ReturnType<typeof headingData>>();
  readFile.mockReturnValueOnce(newRead.promise);
  stat.mockReturnValueOnce(newStat.promise);
  readDocxPreview.mockReturnValueOnce(newParse.promise);
  await resolveStage(oldDownload, { ok: true, cachePath: oldCache, stale: false, size: 1234 });
  expect(readFile).not.toHaveBeenCalled();
  expect(stat).not.toHaveBeenCalled();
  expect(readDocxPreview).not.toHaveBeenCalled();
  expect(screen.queryByRole('heading', { name: '关闭前旧标题' })).toBeNull();

  await resolveStage(reopenedDownload, { ok: true, cachePath: newCache, stale: false, size: 2345 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
  expect(readFile).toHaveBeenLastCalledWith(expect.objectContaining({
    workdir: newCache.slice(0, newCache.lastIndexOf('/')),
    relPath: cacheBase(newCache),
  }));
  await resolveStage(newRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(1));
  await resolveStage(newStat, cacheMeta(newCache, 2345, 2000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: newCache });
  await resolveStage(newParse, headingData('重开标题', '重开正文'));
  expect(await screen.findByRole('heading', { name: '重开标题' })).toBeTruthy();
  expect(screen.queryByRole('heading', { name: '关闭前旧标题' })).toBeNull();
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
  expect(chatFetch).toHaveBeenCalledTimes(2);
});

it('does not stack duplicate remote DOCX refresh clicks, same-version success, or focus', async () => {
  const oldCache = '/cache/source-a-v2-11111111111111111111-brief.docx';
  const onRefreshed = vi.fn();
  const loaded = await loadRemoteDocx({ cachePath: oldCache, props: { onRefreshed } });
  const firstRefresh = deferred<RemoteDownload>();
  const secondRefresh = deferred<RemoteDownload>();
  chatFetch.mockReturnValueOnce(firstRefresh.promise).mockReturnValueOnce(secondRefresh.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  const firstRefreshRequestId = chatFetch.mock.calls[1][0].requestId;
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(3));
  expect(chatCancel).toHaveBeenCalledWith(firstRefreshRequestId);
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);
  expect(loaded.heading.closest('.overflow-auto')).toBe(loaded.scroller);
  expect(loaded.scroller.scrollTop).toBe(180);
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);

  await resolveStage(firstRefresh, {
    ok: true,
    cachePath: '/cache/source-a-v2-33333333333333333333-brief.docx',
    stale: false,
    size: 2345,
  });
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);

  const refreshRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const refreshStat = deferred<ReturnType<typeof cacheMeta>>();
  readFile.mockReturnValueOnce(refreshRead.promise);
  stat.mockReturnValueOnce(refreshStat.promise);
  await resolveStage(secondRefresh, { ok: true, cachePath: oldCache, stale: false, size: 1234 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  expect(readFile).toHaveBeenLastCalledWith(expect.objectContaining({
    workdir: oldCache.slice(0, oldCache.lastIndexOf('/')),
    relPath: cacheBase(oldCache),
  }));
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);
  await resolveStage(refreshRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);
  expect(onRefreshed).not.toHaveBeenCalled();
  await resolveStage(refreshStat, cacheMeta(oldCache, 1234, 1000));
  await waitFor(() => expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  window.dispatchEvent(new Event('focus'));
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBe(loaded.heading);
  expect(loaded.heading.closest('.overflow-auto')).toBe(loaded.scroller);
  expect(loaded.scroller.scrollTop).toBe(180);
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  expect(chatFetch).toHaveBeenCalledTimes(3);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
});

it.each([
  ['success', { ok: true, cachePath: '/cache/source-a-v2-11111111111111111111-brief.docx', stale: false, size: 2345 }],
  ['forbidden', { ok: false, code: 'FORBIDDEN', message: 'late old denial' }],
  ['fetch-failed', { ok: false, code: 'FETCH_FAILED', message: 'late old offline' }],
  ['throw', new Error('late old download rejected')],
] as Array<[string, RemoteDownload | Error]>)('ignores a late old remote DOCX %s after a target switch before passive cleanup', async (_label, oldOutcome) => {
  const nextCache = '/cache/source-a-v2-22222222222222222222-other.docx';
  const oldOnRefreshed = vi.fn();
  const nextOnRefreshed = vi.fn();
  const oldDownload = deferred<RemoteDownload>();
  const nextDownload = deferred<RemoteDownload>();
  const newFetchStarted = deferred<void>();
  const lateOldSettled = deferred<void>();
  chatFetch
    .mockReturnValueOnce(oldDownload.promise)
    .mockImplementationOnce(() => {
      newFetchStarted.resolve();
      return nextDownload.promise;
    });
  const onLayoutCommit = (version: number) => {
    if (version !== 2) return;
    queueMicrotask(() => {
      if (oldOutcome instanceof Error) oldDownload.reject(oldOutcome);
      else oldDownload.resolve(oldOutcome);
      lateOldSettled.resolve();
    });
  };
  const mounted = await mountControlled(controlledRemoteDocxTree({
    version: 1,
    refreshToken: 1,
    onRefreshed: oldOnRefreshed,
    onLayoutCommit,
  }));
  try {
    expect(chatFetch).toHaveBeenCalledTimes(1);
    const oldRequest = chatFetch.mock.calls[0][0];
    expect(oldRequest).toMatchObject({
      origin: { kind: 'device', deviceId: 'device-a' },
      workdir: REMOTE_WORKDIR,
      absPath: REMOTE_FILE,
    });
    const nextRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
    const nextStat = deferred<ReturnType<typeof cacheMeta>>();
    const nextParse = deferred<ReturnType<typeof headingData>>();
    readFile.mockReturnValueOnce(nextRead.promise);
    stat.mockReturnValueOnce(nextStat.promise);
    readDocxPreview.mockReturnValueOnce(nextParse.promise);
    await withoutActEnvironment(async () => {
      mounted.root.render(controlledRemoteDocxTree({
        version: 2,
        filePath: '/remote/work/docs/other.docx',
        refreshToken: 1,
        onRefreshed: nextOnRefreshed,
        onLayoutCommit,
      }));
      await lateOldSettled.promise;
      await flushMicrotasks();
      await newFetchStarted.promise;
      expect(chatFetch).toHaveBeenCalledTimes(2);
      const nextRequest = chatFetch.mock.calls[1][0];
      expect(nextRequest).toMatchObject({
        origin: { kind: 'device', deviceId: 'device-a' },
        workdir: REMOTE_WORKDIR,
        absPath: '/remote/work/docs/other.docx',
      });
      expect(nextRequest.requestId).not.toBe(oldRequest.requestId);
      expect(oldOnRefreshed).not.toHaveBeenCalled();
      expect(nextOnRefreshed).not.toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
      expect(stat).not.toHaveBeenCalled();
      expect(readDocxPreview).not.toHaveBeenCalled();
      expect(screen.queryByText(i18n.t('logic.errors.openFileFailed'))).toBeNull();
      expect(screen.queryByText(i18n.t('chat.remoteFile.staleBadge'))).toBeNull();
    });
    await resolveStage(nextDownload, { ok: true, cachePath: nextCache, stale: false, size: 2345 });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(1));
    expect(readFile).toHaveBeenLastCalledWith(expect.objectContaining({
      workdir: nextCache.slice(0, nextCache.lastIndexOf('/')),
      relPath: cacheBase(nextCache),
    }));
    await resolveStage(nextRead, { ok: false, code: 'BINARY_FILE' });
    await waitFor(() => expect(stat).toHaveBeenCalledTimes(1));
    await resolveStage(nextStat, cacheMeta(nextCache, 2345, 2000));
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
    await resolveStage(nextParse, headingData('切换新标题', '切换新正文'));
    expect(await screen.findByRole('heading', { name: '切换新标题' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(stat).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(chatFetch).toHaveBeenCalledTimes(2);
    expect(oldOnRefreshed).not.toHaveBeenCalled();
    expect(nextOnRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  } finally {
    await mounted.unmount();
  }
});

it('ignores a late old disk read after switching remote DOCX before passive cleanup', async () => {
  const oldCache = '/cache/source-a-v2-11111111111111111111-brief.docx';
  const acceptedCache = '/cache/source-a-v2-22222222222222222222-brief.docx';
  const nextCache = '/cache/source-a-v2-33333333333333333333-other.docx';
  readDocxPreview.mockResolvedValueOnce(headingData('远程旧版标题', '远程旧版正文'));
  chatFetch.mockResolvedValueOnce({ ok: true, cachePath: oldCache, stale: false, size: 1234 });
  const mounted = await mountControlled(controlledRemoteDocxTree({ version: 1 }));
  try {
    expect(await screen.findByRole('heading', { name: '远程旧版标题' })).toBeTruthy();
    expect(chatFetch).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(stat).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    const acceptedDownload = deferred<RemoteDownload>();
    const acceptedRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
    chatFetch.mockReturnValueOnce(acceptedDownload.promise);
    readFile.mockReturnValueOnce(acceptedRead.promise);
    await act(async () => {
      mounted.root.render(controlledRemoteDocxTree({ version: 1, refreshToken: 1 }));
      await Promise.resolve();
    });
    await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
    await resolveStage(acceptedDownload, { ok: true, cachePath: acceptedCache, stale: false, size: 2345 });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('heading', { name: '远程旧版标题' })).toBeTruthy();

    const nextDownload = deferred<RemoteDownload>();
    const nextRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
    const nextStat = deferred<ReturnType<typeof cacheMeta>>();
    const nextParse = deferred<ReturnType<typeof headingData>>();
    const newFetchStarted = deferred<void>();
    const lateReadSettled = deferred<void>();
    chatFetch.mockImplementationOnce(() => {
      newFetchStarted.resolve();
      return nextDownload.promise;
    });
    readFile.mockReturnValueOnce(nextRead.promise);
    stat.mockReturnValueOnce(nextStat.promise);
    readDocxPreview.mockReturnValueOnce(nextParse.promise);
    const onLayoutCommit = (version: number) => {
      if (version !== 2) return;
      queueMicrotask(() => {
        acceptedRead.resolve({ ok: false, code: 'BINARY_FILE' });
        lateReadSettled.resolve();
      });
    };
    await withoutActEnvironment(async () => {
      mounted.root.render(controlledRemoteDocxTree({
        version: 2,
        filePath: '/remote/work/docs/other.docx',
        refreshToken: 1,
        onLayoutCommit,
      }));
      await lateReadSettled.promise;
      await flushMicrotasks();
      await newFetchStarted.promise;
      expect(stat).toHaveBeenCalledTimes(1);
      expect(readDocxPreview).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
      expect(chatFetch).toHaveBeenCalledTimes(3);
      expect(chatFetch.mock.calls[2][0]).toMatchObject({
        absPath: '/remote/work/docs/other.docx',
      });
    });
    await resolveStage(nextDownload, { ok: true, cachePath: nextCache, stale: false, size: 3456 });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
    await resolveStage(nextRead, { ok: false, code: 'BINARY_FILE' });
    await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
    await resolveStage(nextStat, cacheMeta(nextCache, 3456, 2000));
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
    await resolveStage(nextParse, headingData('换目标新版标题', '换目标新版正文'));
    expect(await screen.findByRole('heading', { name: '换目标新版标题' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '远程旧版标题' })).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(3);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
  } finally {
    await mounted.unmount();
  }
});

it.each(['FORBIDDEN', 'FETCH_FAILED'] as const)('ignores a late old remote DOCX %s failure after unmount before passive cleanup', async (code) => {
  const oldOnRefreshed = vi.fn();
  const oldDownload = deferred<RemoteDownload>();
  const lateOldSettled = deferred<void>();
  chatFetch.mockReturnValueOnce(oldDownload.promise);
  const onLayoutUnmount = (version: number) => {
    if (version !== 1) return;
    queueMicrotask(() => {
      oldDownload.resolve({ ok: false, code });
      lateOldSettled.resolve();
    });
  };
  const mounted = await mountControlled(controlledRemoteDocxTree({
    version: 1,
    refreshToken: 1,
    onRefreshed: oldOnRefreshed,
    onLayoutUnmount,
  }));
  try {
    expect(chatFetch).toHaveBeenCalledTimes(1);
    await withoutActEnvironment(async () => {
      mounted.root.render(null);
      await lateOldSettled.promise;
      await flushMicrotasks();
      expect(oldOnRefreshed).not.toHaveBeenCalled();
      expect(chatFetch).toHaveBeenCalledTimes(1);
    });
  } finally {
    await mounted.unmount();
  }
});

it('binds a pending remote DOCX rejection to its initiating callback across same-version rerenders', async () => {
  const firstOnRefreshed = vi.fn();
  const secondOnRefreshed = vi.fn();
  const loaded = await loadRemoteDocx({
    cachePath: '/cache/source-a-v2-11111111111111111111-brief.docx',
    props: { onRefreshed: firstOnRefreshed },
  });
  const refreshDownload = deferred<RemoteDownload>();
  chatFetch.mockReturnValueOnce(refreshDownload.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  loaded.view.rerender(remoteDocxTree({ onRefreshed: secondOnRefreshed }));
  expect(chatFetch).toHaveBeenCalledTimes(2);
  await resolveStage(refreshDownload, { ok: false, code: 'FORBIDDEN' });
  expect(firstOnRefreshed).toHaveBeenCalledExactlyOnceWith(false);
  expect(secondOnRefreshed).not.toHaveBeenCalled();
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(stat).toHaveBeenCalledTimes(1);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
});

it('binds a completed pending remote DOCX refresh to its initiating callback across same-version rerenders', async () => {
  const firstOnRefreshed = vi.fn();
  const secondOnRefreshed = vi.fn();
  const thirdOnRefreshed = vi.fn();
  const oldCache = '/cache/source-a-v2-11111111111111111111-brief.docx';
  const newCache = '/cache/source-a-v2-22222222222222222222-brief.docx';
  const loaded = await loadRemoteDocx({
    cachePath: oldCache,
    props: { onRefreshed: firstOnRefreshed },
  });
  const refreshDownload = deferred<RemoteDownload>();
  const refreshRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
  const refreshStat = deferred<ReturnType<typeof cacheMeta>>();
  const refreshParse = deferred<ReturnType<typeof headingData>>();
  chatFetch.mockReturnValueOnce(refreshDownload.promise);
  readFile.mockReturnValueOnce(refreshRead.promise);
  stat.mockReturnValueOnce(refreshStat.promise);
  readDocxPreview.mockReturnValueOnce(refreshParse.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  loaded.view.rerender(remoteDocxTree({ onRefreshed: secondOnRefreshed }));
  expect(chatFetch).toHaveBeenCalledTimes(2);
  await resolveStage(refreshDownload, { ok: true, cachePath: newCache, stale: false, size: 2345 });
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  loaded.view.rerender(remoteDocxTree({ onRefreshed: thirdOnRefreshed }));
  expect(chatFetch).toHaveBeenCalledTimes(2);
  await resolveStage(refreshRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await resolveStage(refreshStat, cacheMeta(newCache, 2345, 2000));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  expect(firstOnRefreshed).not.toHaveBeenCalled();
  expect(secondOnRefreshed).not.toHaveBeenCalled();
  expect(thirdOnRefreshed).not.toHaveBeenCalled();
  await resolveStage(refreshParse, headingData('同版回调新版', '同版回调正文'));
  expect(await screen.findByRole('heading', { name: '同版回调新版' })).toBeTruthy();
  expect(firstOnRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  expect(secondOnRefreshed).not.toHaveBeenCalled();
  expect(thirdOnRefreshed).not.toHaveBeenCalled();
  expect(chatFetch).toHaveBeenCalledTimes(2);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
});

it('does not refetch a pending remote DOCX request on a same-version rerender with a new origin object', async () => {
  const firstOnRefreshed = vi.fn();
  const secondOnRefreshed = vi.fn();
  const download = deferred<RemoteDownload>();
  const extraDownload = deferred<RemoteDownload>();
  chatFetch.mockReturnValueOnce(download.promise).mockReturnValueOnce(extraDownload.promise);
  const view = renderRemoteDocx({ onRefreshed: firstOnRefreshed });
  expect(chatFetch).toHaveBeenCalledTimes(1);
  const request = chatFetch.mock.calls[0][0];
  view.rerender(remoteDocxTree({
    onRefreshed: secondOnRefreshed,
    origin: { kind: 'device', deviceId: 'device-a' } as SessionFileOrigin,
  }));
  expect(chatFetch).toHaveBeenCalledTimes(1);
  expect(chatFetch.mock.calls[0][0]).toBe(request);
  expect(chatFetch.mock.calls[0][0]).toMatchObject({
    origin: { kind: 'device', deviceId: 'device-a' },
    workdir: REMOTE_WORKDIR,
    absPath: REMOTE_FILE,
  });
});

it('keeps a failed modal PDF view without extra rereads or remounts on same-version file change', async () => {
  mockBinaryReadFile();
  mockStatMeta(1200, 2000);
  renderLocalDocx('/work/docs/report.pdf');
  expect(await screen.findByTestId('mock-pdf-preview')).toBeTruthy();
  await waitFor(() => expect(pdfPreviewMock.mounts).toBe(1));
  expect(readFile).toHaveBeenCalledTimes(1);
  expect(stat).toHaveBeenCalledTimes(1);

  act(() => {
    pdfPreviewMock.fail();
  });
  const failedPdf = screen.getByTestId('mock-pdf-error');
  expect(failedPdf).toBeTruthy();

  const watchRead = deferred<ReadFileResult>();
  const watchStat = deferred<StatResult>();
  readFile.mockImplementationOnce((_params: ReadFileParams): Promise<ReadFileResult> => watchRead.promise);
  stat.mockImplementationOnce((_params: StatParams): Promise<StatResult> => watchStat.promise);
  await act(async () => {
    emitFileChange('report.pdf');
    await Promise.resolve();
  });
  expect(readFile).toHaveBeenCalledTimes(2);
  await resolveStage(watchRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await resolveStage(watchStat, {
    relPath: 'report.pdf',
    type: 'file',
    size: 1200,
    mtimeMs: 2000,
  });
  await flushActMicrotasks();
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(pdfPreviewMock.mounts).toBe(1);
  expect(screen.getByTestId('mock-pdf-error')).toBe(failedPdf);
  expect(screen.queryByTestId('mock-pdf-preview')).toBeNull();
});

it('recovers a modal local DOCX parse failure on same-version refresh with one extra parse', async () => {
  mockBinaryReadFile();
  mockStatMeta(1234, 1000);
  const onRefreshed = vi.fn();
  const recoveryParse = deferred<DocxParseResult>();
  readDocxPreview
    .mockReset()
    .mockImplementationOnce(async (_params: ReadDocxParams): Promise<DocxParseResult> => {
      throw new Error('[INTERNAL] document preview process exited unexpectedly');
    })
    .mockImplementationOnce((_params: ReadDocxParams): Promise<DocxParseResult> => recoveryParse.promise);

  renderLocalDocx('/work/docs/brief.docx', onRefreshed);
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  expect(
    await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported')),
  ).toBeTruthy();
  expect(screen.queryByRole('heading')).toBeNull();
  expect(onRefreshed).not.toHaveBeenCalled();

  const refreshRead = deferred<ReadFileResult>();
  const refreshStat = deferred<StatResult>();
  readFile.mockImplementationOnce((_params: ReadFileParams): Promise<ReadFileResult> => refreshRead.promise);
  stat.mockImplementationOnce((_params: StatParams): Promise<StatResult> => refreshStat.promise);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  await resolveStage(refreshRead, { ok: false, code: 'BINARY_FILE' });
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await resolveStage(refreshStat, {
    relPath: 'brief.docx',
    type: 'file',
    size: 1234,
    mtimeMs: 1000,
  });
  await flushActMicrotasks();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: '/work/docs/brief.docx' });
  expect(onRefreshed).not.toHaveBeenCalled();

  await resolveStage(recoveryParse, headingData('本地恢复标题', '本地恢复正文'));
  expect(await screen.findByRole('heading', { name: '本地恢复标题' })).toBeTruthy();
  expect(
    screen.queryByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported')),
  ).toBeNull();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);

  readFile.mockImplementationOnce(async (_params: ReadFileParams): Promise<ReadFileResult> => ({
    ok: false,
    code: 'BINARY_FILE',
  }));
  stat.mockImplementationOnce(async (_params: StatParams): Promise<StatResult> => ({
    relPath: 'brief.docx',
    type: 'file',
    size: 1234,
    mtimeMs: 1000,
  }));
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(3));
  await flushActMicrotasks();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('heading', { name: '本地恢复标题' })).toBeTruthy();
  expect(onRefreshed.mock.calls).toEqual([[true], [true]]);
});

it('recovers a modal remote DOCX parse failure on same-version refresh with one extra parse', async () => {
  const cachePath = '/cache/source-a-v2-11111111111111111111-brief.docx';
  mockBinaryReadFile();
  mockStatMeta(1234, 1000);
  const onRefreshed = vi.fn();
  const recoveryParse = deferred<DocxParseResult>();
  chatFetch.mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
    ok: true,
    cachePath,
    stale: false,
    size: 1234,
  }));
  readDocxPreview
    .mockReset()
    .mockImplementationOnce(async (_params: ReadDocxParams): Promise<DocxParseResult> => {
      throw new Error('[INTERNAL] document preview process exited unexpectedly');
    })
    .mockImplementationOnce((_params: ReadDocxParams): Promise<DocxParseResult> => recoveryParse.promise);

  renderRemoteDocx({ onRefreshed });
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: cachePath });
  expect(
    await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.remoteNotSupported')),
  ).toBeTruthy();
  expect(screen.queryByRole('heading')).toBeNull();
  expect(onRefreshed).not.toHaveBeenCalled();

  chatFetch.mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
    ok: true,
    cachePath,
    stale: false,
    size: 1234,
  }));
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await flushActMicrotasks();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: cachePath });
  expect(onRefreshed).not.toHaveBeenCalled();

  await resolveStage(recoveryParse, headingData('远程恢复标题', '远程恢复正文'));
  expect(await screen.findByRole('heading', { name: '远程恢复标题' })).toBeTruthy();
  expect(
    screen.queryByText(i18n.t('ccAgent.workdirBrowse.unrenderable.remoteNotSupported')),
  ).toBeNull();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  expect(chatFetch).toHaveBeenCalledTimes(2);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);

  chatFetch.mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
    ok: true,
    cachePath,
    stale: false,
    size: 1234,
  }));
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(3));
  await flushActMicrotasks();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('heading', { name: '远程恢复标题' })).toBeTruthy();
  expect(onRefreshed.mock.calls).toEqual([[true], [true]]);
});

it('keeps a modal local DOCX parse in flight without duplicate parses on same-version refresh', async () => {
  mockBinaryReadFile();
  mockStatMeta(1234, 1000);
  const onRefreshed = vi.fn();
  const parse = deferred<DocxParseResult>();
  readDocxPreview
    .mockReset()
    .mockImplementationOnce((_params: ReadDocxParams): Promise<DocxParseResult> => parse.promise);

  renderLocalDocx('/work/docs/brief.docx', onRefreshed);
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await flushActMicrotasks();
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
  expect(onRefreshed).not.toHaveBeenCalled();

  await resolveStage(parse, headingData('在途恢复标题', '在途恢复正文'));
  expect(await screen.findByRole('heading', { name: '在途恢复标题' })).toBeTruthy();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
});

it('keeps a modal remote DOCX parse in flight without duplicate parses on same-version refresh', async () => {
  const cachePath = '/cache/source-a-v2-11111111111111111111-brief.docx';
  mockBinaryReadFile();
  mockStatMeta(1234, 1000);
  const onRefreshed = vi.fn();
  const parse = deferred<DocxParseResult>();
  chatFetch
    .mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
      ok: true,
      cachePath,
      stale: false,
      size: 1234,
    }))
    .mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
      ok: true,
      cachePath,
      stale: false,
      size: 1234,
    }));
  readDocxPreview
    .mockReset()
    .mockImplementationOnce((_params: ReadDocxParams): Promise<DocxParseResult> => parse.promise);

  renderRemoteDocx({ onRefreshed });
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await flushActMicrotasks();
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
  expect(onRefreshed).not.toHaveBeenCalled();

  await resolveStage(parse, headingData('远程在途标题', '远程在途正文'));
  expect(await screen.findByRole('heading', { name: '远程在途标题' })).toBeTruthy();
  expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  expect(chatFetch).toHaveBeenCalledTimes(2);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(1);
});

it('does not report a pending modal local DOCX refresh after unmount while parsing', async () => {
  mockBinaryReadFile();
  mockStatMeta(1234, 1000);
  const refreshParse = deferred<DocxParseResult>();
  readDocxPreview
    .mockReset()
    .mockResolvedValueOnce(headingData('关闭前初版'))
    .mockImplementationOnce((_params: ReadDocxParams): Promise<DocxParseResult> => refreshParse.promise);
  const onRefreshed = vi.fn();

  const view = renderLocalDocx('/work/docs/brief.docx', onRefreshed);
  expect(await screen.findByRole('heading', { name: '关闭前初版' })).toBeTruthy();
  mockStatMeta(2345, 2000);
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  expect(onRefreshed).not.toHaveBeenCalled();

  view.unmount();
  await act(async () => {
    refreshParse.resolve(headingData('关闭前新版'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onRefreshed).not.toHaveBeenCalled();
});

it('does not report a pending modal remote DOCX refresh after unmount while parsing', async () => {
  mockBinaryReadFile();
  mockStatMeta(1234, 1000);
  const cachePath = '/cache/source-a-v2-11111111111111111111-brief.docx';
  const nextCache = '/cache/source-a-v2-22222222222222222222-brief.docx';
  const refreshParse = deferred<DocxParseResult>();
  chatFetch
    .mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
      ok: true,
      cachePath,
      stale: false,
      size: 1234,
    }))
    .mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
      ok: true,
      cachePath: nextCache,
      stale: false,
      size: 2345,
    }));
  readDocxPreview
    .mockReset()
    .mockResolvedValueOnce(headingData('远程关闭前初版'))
    .mockImplementationOnce((_params: ReadDocxParams): Promise<DocxParseResult> => refreshParse.promise);
  const onRefreshed = vi.fn();

  const view = renderRemoteDocx({ onRefreshed });
  expect(await screen.findByRole('heading', { name: '远程关闭前初版' })).toBeTruthy();
  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
  expect(onRefreshed).not.toHaveBeenCalled();

  view.unmount();
  await act(async () => {
    refreshParse.resolve(headingData('远程关闭前新版'));
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(onRefreshed).not.toHaveBeenCalled();
});

it('does not stack a modal DOCX same-version refresh with a pending queue retry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    mockBinaryReadFile();
    mockStatMeta(1234, 1000);
    const onRefreshed = vi.fn();
    const queuedParse = deferred<DocxParseResult>();
    readDocxPreview
      .mockReset()
      .mockImplementationOnce(async (_params: ReadDocxParams): Promise<DocxParseResult> => {
        throw new Error('[PRECONDITION_FAILED] too many concurrent document previews');
      })
      .mockImplementationOnce((_params: ReadDocxParams): Promise<DocxParseResult> => queuedParse.promise);

    renderLocalDocx('/work/docs/brief.docx', onRefreshed);
    await flushActMicrotasks();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    fireEvent.click(refreshBadge());
    await flushActMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(onRefreshed).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(onRefreshed).not.toHaveBeenCalled();

    await act(async () => {
      queuedParse.resolve(headingData('队列恢复标题', '队列恢复正文'));
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: '队列恢复标题' })).toBeTruthy();
    expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  } finally {
    vi.useRealTimers();
  }
});

it('does not stack a modal remote DOCX same-version refresh with a pending queue retry', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const cachePath = '/cache/source-a-v2-11111111111111111111-brief.docx';
    mockBinaryReadFile();
    mockStatMeta(1234, 1000);
    const onRefreshed = vi.fn();
    const queuedParse = deferred<DocxParseResult>();
    const download = { ok: true as const, cachePath, stale: false, size: 1234 };
    chatFetch
      .mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => download)
      .mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => download);
    readDocxPreview
      .mockReset()
      .mockImplementationOnce(async (_params: ReadDocxParams): Promise<DocxParseResult> => {
        throw new Error('[PRECONDITION_FAILED] too many concurrent document previews');
      })
      .mockImplementationOnce((_params: ReadDocxParams): Promise<DocxParseResult> => queuedParse.promise);

    renderRemoteDocx({ onRefreshed });
    await flushActMicrotasks();
    expect(chatFetch).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    fireEvent.click(refreshBadge());
    await flushActMicrotasks();
    expect(chatFetch).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(onRefreshed).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(onRefreshed).not.toHaveBeenCalled();

    await act(async () => {
      queuedParse.resolve(headingData('远程队列恢复标题', '远程队列恢复正文'));
      for (let index = 0; index < 8; index += 1) await Promise.resolve();
    });
    expect(screen.getByRole('heading', { name: '远程队列恢复标题' })).toBeTruthy();
    expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(onRefreshed).toHaveBeenCalledExactlyOnceWith(true);
  } finally {
    vi.useRealTimers();
  }
});

it('clears modal local DOCX failure state across path switches', async () => {
  mockBinaryReadFile();
  mockStatMeta(1234, 1000);
  readDocxPreview
    .mockReset()
    .mockImplementationOnce(async (_params: ReadDocxParams): Promise<DocxParseResult> => {
      throw new Error('[INTERNAL] old path failure');
    })
    .mockImplementationOnce(async (params: ReadDocxParams): Promise<DocxParseResult> => {
      expect(params).toEqual({ filePath: '/work/docs/other.docx' });
      return headingData('切换后标题', '切换后正文');
    });

  const view = renderLocalDocx();
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  expect(
    await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported')),
  ).toBeTruthy();

  view.rerender(localDocxTree('/work/docs/other.docx'));
  expect(await screen.findByRole('heading', { name: '切换后标题' })).toBeTruthy();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(i18n.t('ccAgent.workdirBrowse.unrenderable.notSupported'))).toBeNull();

  fireEvent.click(refreshBadge());
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(3));
  await flushActMicrotasks();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('heading', { name: '切换后标题' })).toBeTruthy();
});

it('clears modal remote DOCX failure state across source switches', async () => {
  const cachePath = '/cache/source-a-v2-11111111111111111111-brief.docx';
  mockBinaryReadFile();
  mockStatMeta(1234, 1000);
  chatFetch.mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
    ok: true,
    cachePath,
    stale: false,
    size: 1234,
  }));
  readDocxPreview
    .mockReset()
    .mockImplementationOnce(async (_params: ReadDocxParams): Promise<DocxParseResult> => {
      throw new Error('[INTERNAL] source a failure');
    })
    .mockImplementationOnce(async (_params: ReadDocxParams): Promise<DocxParseResult> =>
      headingData('新来源标题', '新来源正文'),
    );

  const view = renderRemoteDocx();
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  expect(
    await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.remoteNotSupported')),
  ).toBeTruthy();

  const nextDownload = deferred<RemoteDownload>();
  chatFetch.mockImplementationOnce((params: ChatFetchParams): Promise<RemoteDownload> => {
    expect(params).toMatchObject({
      origin: { kind: 'device', deviceId: 'device-b' },
      workdir: REMOTE_WORKDIR,
      absPath: REMOTE_FILE,
    });
    return nextDownload.promise;
  });
  view.rerender(remoteDocxTree({
    origin: { kind: 'device', deviceId: 'device-b' } as SessionFileOrigin,
  }));
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  await flushActMicrotasks();
  await resolveStage(nextDownload, { ok: true, cachePath, stale: false, size: 1234 });
  expect(await screen.findByRole('heading', { name: '新来源标题' })).toBeTruthy();
  expect(
    screen.queryByText(i18n.t('ccAgent.workdirBrowse.unrenderable.remoteNotSupported')),
  ).toBeNull();
  expect(chatFetch).toHaveBeenCalledTimes(2);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
});

it('does not re-show a failed modal remote DOCX after a forbidden refresh and recovers on retry', async () => {
  const cachePath = '/cache/source-a-v2-11111111111111111111-brief.docx';
  mockBinaryReadFile();
  mockStatMeta(1234, 1000);
  const recoveryParse = deferred<DocxParseResult>();
  chatFetch
    .mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
      ok: true,
      cachePath,
      stale: false,
      size: 1234,
    }))
    .mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
      ok: false,
      code: 'FORBIDDEN',
      message: 'synthetic denial',
    }))
    .mockImplementationOnce(async (_params: ChatFetchParams): Promise<RemoteDownload> => ({
      ok: true,
      cachePath,
      stale: false,
      size: 1234,
    }));
  readDocxPreview
    .mockReset()
    .mockImplementationOnce(async (_params: ReadDocxParams): Promise<DocxParseResult> => {
      throw new Error('[INTERNAL] transient parse failure');
    })
    .mockImplementationOnce((_params: ReadDocxParams): Promise<DocxParseResult> => recoveryParse.promise);

  renderRemoteDocx();
  await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
  expect(
    await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.remoteNotSupported')),
  ).toBeTruthy();

  fireEvent.click(refreshBadge());
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(2));
  expect(await screen.findByText(i18n.t('logic.errors.openFileFailed'))).toBeTruthy();
  expect(
    screen.queryByText(i18n.t('ccAgent.workdirBrowse.unrenderable.remoteNotSupported')),
  ).toBeNull();
  expect(screen.queryByText(i18n.t('chat.remoteFile.staleBadge'))).toBeNull();
  expect(screen.getByRole('button', { name: i18n.t('attachmentPreview.retry') })).toBeTruthy();
  expect(readDocxPreview).toHaveBeenCalledTimes(1);

  fireEvent.click(screen.getByRole('button', { name: i18n.t('attachmentPreview.retry') }));
  await waitFor(() => expect(chatFetch).toHaveBeenCalledTimes(3));
  await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
  await flushActMicrotasks();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);

  await resolveStage(recoveryParse, headingData('授权后恢复标题', '授权后恢复正文'));
  expect(await screen.findByRole('heading', { name: '授权后恢复标题' })).toBeTruthy();
  expect(screen.queryByText(i18n.t('logic.errors.openFileFailed'))).toBeNull();
  expect(readDocxPreview).toHaveBeenCalledTimes(2);
  expect(readFile).toHaveBeenCalledTimes(2);
  expect(stat).toHaveBeenCalledTimes(2);
});
