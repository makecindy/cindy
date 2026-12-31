// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { FileLightbox } from '@/components/chat/FileLightbox';
import { FileChangedBadge } from '@/components/chat/FilePreviewLightboxHost';
import { Tooltip } from '@/components/ui/tooltip';
import {
  __testing as dataOwnerGenerationTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { _resetStore, getBucket } from '@/features/right-sidebar/store';
import { i18n } from '@/i18n';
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

const readDocxPreview = vi.fn();
const readFile = vi.fn();
const stat = vi.fn();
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

function LocalDocxLightbox({ filePath, onClose = vi.fn() }: { filePath: string; onClose?: () => void }) {
  const [refreshToken, setRefreshToken] = useState(0);
  return (
    <ChatSessionFileProvider
      value={{ sessionId: 's', workingDir: '/work/docs', origin: { kind: 'local' } }}
    >
      <FileLightbox
        filePath={filePath}
        onClose={onClose}
        refreshToken={refreshToken}
        changedBadge={
          <FileChangedBadge onClick={() => setRefreshToken((token) => token + 1)} />
        }
      />
    </ChatSessionFileProvider>
  );
}

function localDocxTree(filePath = '/work/docs/brief.docx') {
  return (
    <Tooltip.Provider>
      <LocalDocxLightbox filePath={filePath} />
    </Tooltip.Provider>
  );
}

function renderLocalDocx(filePath = '/work/docs/brief.docx') {
  return render(localDocxTree(filePath));
}

function refreshBadge() {
  return screen.getByRole('button', { name: i18n.t('chat.filePreview.changed') });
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
  readDocxPreview.mockReset();
  readFile.mockReset();
  stat.mockReset();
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

  renderLocalDocx();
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
