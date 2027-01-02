// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import {
  __testing as dataOwnerGenerationTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { FileBrowserBody } from '../FileBrowserBody';
import type { FileBrowserState } from '../index';
import { FileBodyView } from '@/features/cc-agent/workdir-browse/FileBodyView';
import {
  useFileContent,
  type FileContent,
} from '@/features/cc-agent/workdir-browse/hooks/useFileContent';

vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/features/cc-agent/workdir-browse/hooks/useConfirmSwitchAwayIfDirty', () => ({
  useConfirmSwitchAwayIfDirty: () => async () => true,
}));
vi.mock('@/features/cc-agent/workdir-browse/hooks/useRevealFileInTree', () => ({
  useRevealFileInTree: () => async () => undefined,
}));
vi.mock('@/lib/logger', () => ({
  createLogger: () => ({
    warn: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  }),
}));

const WORKDIR = '/remote-work';
const REL_PATH = 'docs/report.docx';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type FileMeta = { relPath: string; type: 'file'; size: number; mtimeMs: number };
type RemoteCopy = { ok: true; cachePath: string; stale: boolean } | { ok: false; message: string };
type FetchRemoteParams = Parameters<typeof window.electronAPI.fileBrowser.fetchRemote>[0];

function meta(size = 100, mtimeMs = 1000): FileMeta {
  return { relPath: REL_PATH, type: 'file', size, mtimeMs };
}

function headingData(text: string) {
  return { blocks: [{ kind: 'heading' as const, level: 1, text }], truncated: false };
}

function installElectronMock(options: {
  readFile: unknown;
  stat: unknown;
  fetchRemote: unknown;
  readDocxPreview: unknown;
  deviceInvoke?: unknown;
}) {
  const fileEventListeners = new Set<
    (event: { workdir: string; relPath: string; type?: string }) => void
  >();
  const windowHiddenListeners = new Set<(hidden: boolean) => void>();
  vi.stubGlobal('electronAPI', {
    platform: 'darwin',
    readDocxPreview: options.readDocxPreview,
    openSystemPreview: vi.fn(async () => true),
    openPath: vi.fn(async () => ({ success: true })),
    showItemInFolder: vi.fn(async () => ({ success: true })),
    fileBrowser: {
      listDir: vi.fn(async () => []),
      startWatch: vi.fn(async () => ({ ok: true })),
      stopWatch: vi.fn(),
      onEvent: vi.fn((cb: (event: { workdir: string; relPath: string; type?: string }) => void) => {
        fileEventListeners.add(cb);
        return () => fileEventListeners.delete(cb);
      }),
      onTransferProgress: vi.fn(() => () => {}),
      readFile: options.readFile,
      stat: options.stat,
      fetchRemote: options.fetchRemote,
      readCached: vi.fn(async () => ({ ok: true, kind: 'binary' })),
      cachePut: vi.fn(async () => ({ ok: true })),
      writeFile: vi.fn(async ({ content }: { content: string }) => ({
        ok: true,
        size: content.length,
        mtimeMs: 1,
      })),
    },
    deviceLink: options.deviceInvoke
      ? {
          invoke: options.deviceInvoke,
          subscribe: vi.fn(async () => undefined),
          unsubscribe: vi.fn(async () => undefined),
          onRemotePush: vi.fn(() => () => {}),
          onPresenceChanged: vi.fn(() => () => {}),
          onStatusChanged: vi.fn(() => () => {}),
        }
      : undefined,
    search: { onEvent: () => () => {} },
    onSelectionContextMenuAddToChat: () => () => {},
    onWindowHiddenChange: vi.fn((cb: (hidden: boolean) => void) => {
      windowHiddenListeners.add(cb);
      return () => windowHiddenListeners.delete(cb);
    }),
    appShortcuts: {
      getState: () => ({ platform: 'darwin', overrides: {}, globalFailures: [] }),
      onChanged: () => () => undefined,
    },
  });
  return {
    emitFileEvent(event: { workdir: string; relPath: string; type?: string }) {
      for (const listener of [...fileEventListeners]) listener(event);
    },
    setWindowHidden(hidden: boolean) {
      for (const listener of [...windowHiddenListeners]) listener(hidden);
    },
  };
}

function browserContext(options: {
  sessionId?: string;
  tabId?: string;
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
  workdir?: string;
}) {
  return {
    sessionId: options.sessionId ?? 'task-a',
    tabId: options.tabId ?? 'file-docx',
    remoteHostId: options.remoteHostId ?? null,
    deviceLinkDeviceId: options.deviceLinkDeviceId ?? null,
    workdir: options.workdir ?? WORKDIR,
    patchState: vi.fn(),
    onVisibilityChange: vi.fn(),
    setCloseInterceptor: () => () => {},
  };
}

function waitForHeading(text: string) {
  return waitFor(() => expect(screen.getByRole('heading', { name: text })).toBeTruthy());
}

async function flushActMicrotasks() {
  await act(async () => {
    for (let index = 0; index < 24; index += 1) await Promise.resolve();
  });
}

async function resolveInAct<T>(deferredValue: Deferred<T>, value: NoInfer<T>) {
  await act(async () => {
    deferredValue.resolve(value);
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(async () => {
  await i18n.changeLanguage('en');
  setDataOwnerGeneration('owner-a', 1);
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  dataOwnerGenerationTesting.reset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('FileBrowserBody remote DOCX refresh', () => {
  it('keeps the same remote preview through hidden resume with delayed read, download, version cache path, and reparse', async () => {
    await i18n.changeLanguage('en');
    const oldCache = '/cache/source-a-v2-11111111111111111111-report.docx';
    const newCache = '/cache/source-a-v2-22222222222222222222-report.docx';
    const initialRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
    const initialCopy = deferred<RemoteCopy>();
    const initialParse = deferred<ReturnType<typeof headingData>>();
    const resumedRead = deferred<{ ok: false; code: 'BINARY_FILE' }>();
    const resumedStat = deferred<FileMeta>();
    const resumedCopy = deferred<RemoteCopy>();
    const resumedParse = deferred<ReturnType<typeof headingData>>();
    let currentMeta = meta(100, 1000);
    const readFile = vi.fn()
      .mockReturnValueOnce(initialRead.promise)
      .mockReturnValueOnce(resumedRead.promise)
      .mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
    const stat = vi.fn()
      .mockResolvedValueOnce(currentMeta)
      .mockReturnValueOnce(resumedStat.promise)
      .mockImplementation(async () => currentMeta);
    const fetchRemote = vi.fn()
      .mockReturnValueOnce(initialCopy.promise)
      .mockReturnValueOnce(resumedCopy.promise)
      .mockResolvedValue({ ok: true, cachePath: newCache, stale: false });
    const readDocxPreview = vi.fn()
      .mockReturnValueOnce(initialParse.promise)
      .mockReturnValueOnce(resumedParse.promise)
      .mockResolvedValue(headingData('远端新版'));
    const electron = installElectronMock({ readFile, stat, fetchRemote, readDocxPreview });
    const ctx = browserContext({ remoteHostId: 'ssh-a' });
    const state: FileBrowserState = { selectedFilePath: REL_PATH };
    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);

    expect(screen.queryByRole('heading')).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).not.toHaveBeenCalled();
    await resolveInAct(initialRead, { ok: false, code: 'BINARY_FILE' });
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(1));
    await resolveInAct(initialCopy, { ok: true, cachePath: oldCache, stale: false });
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: oldCache });
    await resolveInAct(initialParse, headingData('远端初版'));
    await waitForHeading('远端初版');
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(stat).toHaveBeenCalledTimes(1);
    expect(fetchRemote).toHaveBeenCalledTimes(1);

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    expect(screen.getByRole('heading', { name: '远端初版' })).toBeTruthy();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(fetchRemote).toHaveBeenCalledTimes(1);

    currentMeta = meta(200, 2000);
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    expect(screen.getByRole('heading', { name: '远端初版' })).toBeTruthy();
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(fetchRemote).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await resolveInAct(resumedRead, { ok: false, code: 'BINARY_FILE' });
    await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('heading', { name: '远端初版' })).toBeTruthy();
    expect(fetchRemote).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await resolveInAct(resumedStat, currentMeta);
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(2));
    expect(fetchRemote).toHaveBeenLastCalledWith(expect.objectContaining({
      workdir: WORKDIR,
      relPath: REL_PATH,
      size: 200,
      mtimeMs: 2000,
      remoteHostId: 'ssh-a',
      deviceId: null,
    }));
    expect(screen.getByRole('heading', { name: '远端初版' })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await resolveInAct(resumedCopy, { ok: true, cachePath: newCache, stale: false });
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: newCache });
    expect(screen.getByRole('heading', { name: '远端初版' })).toBeTruthy();

    await resolveInAct(resumedParse, headingData('远端新版'));
    await waitForHeading('远端新版');
    expect(screen.queryByRole('heading', { name: '远端初版' })).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(fetchRemote).toHaveBeenCalledTimes(2);
    expect(readDocxPreview).toHaveBeenCalledTimes(2);

    await act(async () => {
      electron.emitFileEvent({ workdir: WORKDIR, relPath: REL_PATH, type: 'change' });
      electron.emitFileEvent({ workdir: WORKDIR, relPath: REL_PATH, type: 'change' });
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
    expect(stat).toHaveBeenCalledTimes(3);
    expect(fetchRemote).toHaveBeenCalledTimes(2);
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('heading', { name: '远端新版' })).toBeTruthy();
    view.unmount();
  });

  it('keeps the same preview when document visibility and window-hidden state recover', async () => {
    const oldCache = '/cache/visibility-v1-report.docx';
    const visibilityCache = '/cache/visibility-v2-report.docx';
    const windowCache = '/cache/visibility-v3-report.docx';
    let visibilityState: DocumentVisibilityState = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibilityState);
    let currentMeta = meta(100, 1000);
    const visibilityCopy = deferred<RemoteCopy>();
    const visibilityParse = deferred<ReturnType<typeof headingData>>();
    const windowCopy = deferred<RemoteCopy>();
    const windowParse = deferred<ReturnType<typeof headingData>>();
    const readFile = vi.fn(async () => ({ ok: false as const, code: 'BINARY_FILE' as const }));
    const stat = vi.fn(async () => currentMeta);
    const fetchRemote = vi.fn()
      .mockResolvedValueOnce({ ok: true, cachePath: oldCache, stale: false })
      .mockReturnValueOnce(visibilityCopy.promise)
      .mockReturnValueOnce(windowCopy.promise);
    const readDocxPreview = vi.fn()
      .mockResolvedValueOnce(headingData('可见初版'))
      .mockReturnValueOnce(visibilityParse.promise)
      .mockReturnValueOnce(windowParse.promise);
    const electron = installElectronMock({ readFile, stat, fetchRemote, readDocxPreview });
    const ctx = browserContext({ remoteHostId: 'ssh-a' });
    const state: FileBrowserState = { selectedFilePath: REL_PATH };
    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitForHeading('可见初版');
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(fetchRemote).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await act(async () => {
      visibilityState = 'hidden';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(readFile).toHaveBeenCalledTimes(1);
    currentMeta = meta(200, 2000);
    await act(async () => {
      visibilityState = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('heading', { name: '可见初版' })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    await resolveInAct(visibilityCopy, { ok: true, cachePath: visibilityCache, stale: false });
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: visibilityCache });
    expect(screen.getByRole('heading', { name: '可见初版' })).toBeTruthy();
    await resolveInAct(visibilityParse, headingData('可见新版'));
    await waitForHeading('可见新版');
    expect(screen.queryByRole('heading', { name: '可见初版' })).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(2);

    await act(async () => {
      electron.setWindowHidden(true);
    });
    expect(readFile).toHaveBeenCalledTimes(2);
    currentMeta = meta(300, 3000);
    await act(async () => {
      electron.setWindowHidden(false);
    });
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(3));
    expect(screen.getByRole('heading', { name: '可见新版' })).toBeTruthy();
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    await resolveInAct(windowCopy, { ok: true, cachePath: windowCache, stale: false });
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(3));
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: windowCache });
    expect(screen.getByRole('heading', { name: '可见新版' })).toBeTruthy();
    await resolveInAct(windowParse, headingData('窗口恢复版'));
    await waitForHeading('窗口恢复版');
    expect(screen.queryByRole('heading', { name: '可见新版' })).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(3);
    expect(stat).toHaveBeenCalledTimes(3);
    view.unmount();
  });

  it('keeps conservative error and stale notices for unreadable, rejected, and failed-parse refreshes', async () => {
    const oldCache = '/cache/failure-old-report.docx';
    const newCache = '/cache/failure-new-report.docx';
    let currentMeta = meta(100, 1000);
    const readFile = vi.fn()
      .mockResolvedValueOnce({ ok: false, code: 'READ_FAILED', message: 'permission denied' })
      .mockResolvedValue({ ok: false, code: 'BINARY_FILE' });
    const stat = vi.fn(async () => currentMeta);
    const fetchRemote = vi.fn()
      .mockResolvedValueOnce({ ok: true, cachePath: oldCache, stale: false })
      .mockResolvedValueOnce({ ok: false, message: 'request denied' })
      .mockResolvedValueOnce({ ok: true, cachePath: newCache, stale: false });
    const readDocxPreview = vi.fn()
      .mockResolvedValueOnce(headingData('恢复初版'))
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] document content exceeds the size limit'));
    installElectronMock({ readFile, stat, fetchRemote, readDocxPreview });
    const ctx = browserContext({ remoteHostId: 'ssh-a' });
    const state: FileBrowserState = { selectedFilePath: REL_PATH };
    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    expect(await screen.findByTitle('permission denied')).toBeTruthy();
    expect(screen.queryByRole('heading')).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(fetchRemote).not.toHaveBeenCalled();
    expect(readDocxPreview).not.toHaveBeenCalled();

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    await waitForHeading('恢复初版');
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(stat).toHaveBeenCalledTimes(1);
    expect(fetchRemote).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledWith({ filePath: oldCache });

    currentMeta = meta(200, 2000);
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    await waitFor(() =>
      expect(screen.getByText(i18n.t('ccAgent.workdirBrowse.fileBody.cachedStaleNotice'))).toBeTruthy(),
    );
    expect(screen.getByRole('heading', { name: '恢复初版' })).toBeTruthy();
    expect(readFile).toHaveBeenCalledTimes(3);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(fetchRemote).toHaveBeenCalledTimes(2);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    await waitFor(() =>
      expect(screen.getByText(i18n.t('ccAgent.workdirBrowse.unrenderable.cachedLocally'))).toBeTruthy(),
    );
    expect(screen.queryByRole('heading', { name: '恢复初版' })).toBeNull();
    expect(screen.queryByText(i18n.t('ccAgent.workdirBrowse.fileBody.cachedStaleNotice'))).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(4);
    expect(stat).toHaveBeenCalledTimes(3);
    expect(fetchRemote).toHaveBeenCalledTimes(3);
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: newCache });
    view.unmount();
  });

  it('ignores an old owner cache path and late download at the earliest render and read boundary', async () => {
    const oldCache = '/cache/owner-a-v1-report.docx';
    const oldOwnerLateCache = '/cache/owner-a-v2-report.docx';
    const newOwnerCache = '/cache/owner-b-v3-report.docx';
    let currentMeta = meta(100, 1000);
    const oldOwnerDownload = deferred<RemoteCopy>();
    const newOwnerDownload = deferred<RemoteCopy>();
    const newOwnerParse = deferred<ReturnType<typeof headingData>>();
    const readFile = vi.fn(async () => ({ ok: false as const, code: 'BINARY_FILE' as const }));
    const stat = vi.fn(async () => currentMeta);
    const fetchRemote = vi.fn()
      .mockResolvedValueOnce({ ok: true, cachePath: oldCache, stale: false })
      .mockReturnValueOnce(oldOwnerDownload.promise)
      .mockReturnValueOnce(newOwnerDownload.promise);
    const readDocxPreview = vi.fn()
      .mockResolvedValueOnce(headingData('所有者甲初版'))
      .mockReturnValueOnce(newOwnerParse.promise);
    installElectronMock({ readFile, stat, fetchRemote, readDocxPreview });
    const ctx = browserContext({ remoteHostId: 'ssh-a' });
    const state: FileBrowserState = { selectedFilePath: REL_PATH };
    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitForHeading('所有者甲初版');
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(fetchRemote).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: oldCache });

    currentMeta = meta(200, 2000);
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('heading', { name: '所有者甲初版' })).toBeTruthy();

    currentMeta = meta(300, 3000);
    await act(async () => {
      setDataOwnerGeneration('owner-b', 2);
    });
    expect(screen.queryByRole('heading', { name: '所有者甲初版' })).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(3));
    expect(fetchRemote.mock.calls[2][0]).toMatchObject({
      workdir: WORKDIR,
      relPath: REL_PATH,
      size: 300,
      mtimeMs: 3000,
      remoteHostId: 'ssh-a',
      deviceId: null,
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await resolveInAct(oldOwnerDownload, { ok: true, cachePath: oldOwnerLateCache, stale: false });
    expect(screen.queryByRole('heading', { name: '所有者甲初版' })).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await resolveInAct(newOwnerDownload, { ok: true, cachePath: newOwnerCache, stale: false });
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: newOwnerCache });
    await resolveInAct(newOwnerParse, headingData('所有者乙新版'));
    await waitForHeading('所有者乙新版');
    expect(screen.queryByRole('heading', { name: '所有者甲初版' })).toBeNull();
    expect(readDocxPreview.mock.calls.map(([args]) => args)).toEqual([
      { filePath: oldCache },
      { filePath: newOwnerCache },
    ]);
    expect(readFile).toHaveBeenCalledTimes(3);
    expect(stat).toHaveBeenCalledTimes(3);
    expect(fetchRemote).toHaveBeenCalledTimes(3);
    view.unmount();
  });

  it('renders loading first instead of the old cached path when the data owner changes', async () => {
    const oldCache = '/cache/probe-owner-a-report.docx';
    const oldOwnerLateCache = '/cache/probe-owner-a-late-report.docx';
    const newOwnerCache = '/cache/probe-owner-b-report.docx';
    let currentMeta = meta(100, 1000);
    const oldOwnerDownload = deferred<RemoteCopy>();
    const newOwnerDownload = deferred<RemoteCopy>();
    const newOwnerParse = deferred<ReturnType<typeof headingData>>();
    const readFile = vi.fn(async () => ({ ok: false as const, code: 'BINARY_FILE' as const }));
    const stat = vi.fn(async () => currentMeta);
    const fetchRemote = vi.fn()
      .mockResolvedValueOnce({ ok: true, cachePath: oldCache, stale: false })
      .mockReturnValueOnce(oldOwnerDownload.promise)
      .mockReturnValueOnce(newOwnerDownload.promise);
    const readDocxPreview = vi.fn()
      .mockResolvedValueOnce(headingData('探针旧版'))
      .mockReturnValueOnce(newOwnerParse.promise);
    installElectronMock({ readFile, stat, fetchRemote, readDocxPreview });
    let rendered: FileContent[] = [];
    function HookPreview({ active }: { active: boolean }) {
      const { content } = useFileContent(WORKDIR, REL_PATH, 'ssh-a', null, active);
      rendered.push(content);
      return (
        <FileBodyView
          workdir={WORKDIR}
          relPath={REL_PATH}
          remoteHostId="ssh-a"
          sessionId="task-a"
          visible={active}
          content={content}
        />
      );
    }
    const view = render(<HookPreview active />);
    await waitForHeading('探针旧版');
    await act(async () => {
      view.rerender(<HookPreview active={false} />);
    });
    currentMeta = meta(200, 2000);
    await act(async () => {
      view.rerender(<HookPreview active />);
    });
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('heading', { name: '探针旧版' })).toBeTruthy();

    rendered = [];
    currentMeta = meta(300, 3000);
    await act(async () => {
      setDataOwnerGeneration('owner-b', 2);
    });
    expect(rendered[0]?.kind).toBe('loading');
    expect(rendered.some((content) => content.kind === 'cached' && content.cachePath === oldCache)).toBe(false);
    expect(screen.queryByRole('heading', { name: '探针旧版' })).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(3));
    expect(fetchRemote.mock.calls[2][0]).toMatchObject({ size: 300, mtimeMs: 3000 });

    await resolveInAct(oldOwnerDownload, { ok: true, cachePath: oldOwnerLateCache, stale: false });
    expect(rendered.some((content) => content.kind === 'cached')).toBe(false);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await resolveInAct(newOwnerDownload, { ok: true, cachePath: newOwnerCache, stale: false });
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: newOwnerCache });
    expect(rendered.some((content) => content.kind === 'cached' && content.cachePath === oldCache)).toBe(false);
    await resolveInAct(newOwnerParse, headingData('探针新版'));
    await waitForHeading('探针新版');
    view.unmount();
  });

  it('ignores an old device cache path and late download at the earliest render and read boundary', async () => {
    const oldCache = '/cache/device-a-v1-report.docx';
    const oldDeviceLateCache = '/cache/device-a-v2-report.docx';
    const newDeviceCache = '/cache/device-b-v3-report.docx';
    let currentMeta = meta(100, 1000);
    const oldDeviceDownload = deferred<RemoteCopy>();
    const newDeviceDownload = deferred<RemoteCopy>();
    const newDeviceParse = deferred<ReturnType<typeof headingData>>();
    const deviceReadCounts = new Map<string, number>();
    const deviceStatCounts = new Map<string, number>();
    const deviceInvoke = vi.fn(async (
      deviceId: string,
      _channel: string,
      [args]: [{ op: string; relPath?: string }],
    ) => {
      if (args.op === 'readFile') {
        deviceReadCounts.set(deviceId, (deviceReadCounts.get(deviceId) ?? 0) + 1);
        return { ok: false, code: 'BINARY_FILE' };
      }
      if (args.op === 'stat') {
        deviceStatCounts.set(deviceId, (deviceStatCounts.get(deviceId) ?? 0) + 1);
        return { ...currentMeta, relPath: args.relPath ?? REL_PATH };
      }
      if (args.op === 'listDir') return [];
      return [];
    });
    const readFile = vi.fn();
    const stat = vi.fn();
    const fetchRemote = vi.fn()
      .mockResolvedValueOnce({ ok: true, cachePath: oldCache, stale: false })
      .mockReturnValueOnce(oldDeviceDownload.promise)
      .mockReturnValueOnce(newDeviceDownload.promise);
    const readDocxPreview = vi.fn()
      .mockResolvedValueOnce(headingData('设备甲初版'))
      .mockReturnValueOnce(newDeviceParse.promise);
    installElectronMock({ readFile, stat, fetchRemote, readDocxPreview, deviceInvoke });
    const state: FileBrowserState = { selectedFilePath: REL_PATH };
    const view = render(<FileBrowserBody
      ctx={browserContext({ deviceLinkDeviceId: 'device-a' })}
      state={state}
      active
    />);
    await waitForHeading('设备甲初版');
    expect(deviceReadCounts.get('device-a')).toBe(1);
    expect(deviceStatCounts.get('device-a')).toBe(1);
    expect(fetchRemote).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: oldCache });

    currentMeta = meta(200, 2000);
    await act(async () => {
      view.rerender(<FileBrowserBody
        ctx={browserContext({ deviceLinkDeviceId: 'device-a' })}
        state={state}
        active={false}
      />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody
        ctx={browserContext({ deviceLinkDeviceId: 'device-a' })}
        state={state}
        active
      />);
    });
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('heading', { name: '设备甲初版' })).toBeTruthy();

    currentMeta = meta(300, 3000);
    await act(async () => {
      view.rerender(<FileBrowserBody
        ctx={browserContext({ deviceLinkDeviceId: 'device-b' })}
        state={state}
        active
      />);
    });
    expect(screen.queryByRole('heading', { name: '设备甲初版' })).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(3));
    expect(fetchRemote.mock.calls[2][0]).toMatchObject({
      workdir: WORKDIR,
      relPath: REL_PATH,
      size: 300,
      mtimeMs: 3000,
      remoteHostId: null,
      deviceId: 'device-b',
    });
    expect(deviceReadCounts.get('device-a')).toBe(2);
    expect(deviceReadCounts.get('device-b')).toBe(1);
    expect(deviceStatCounts.get('device-a')).toBe(2);
    expect(deviceStatCounts.get('device-b')).toBe(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await resolveInAct(oldDeviceDownload, { ok: true, cachePath: oldDeviceLateCache, stale: false });
    expect(screen.queryByRole('heading', { name: '设备甲初版' })).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await resolveInAct(newDeviceDownload, { ok: true, cachePath: newDeviceCache, stale: false });
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: newDeviceCache });
    await resolveInAct(newDeviceParse, headingData('设备乙新版'));
    await waitForHeading('设备乙新版');
    expect(screen.queryByRole('heading', { name: '设备甲初版' })).toBeNull();
    expect(readDocxPreview.mock.calls.map(([args]) => args)).toEqual([
      { filePath: oldCache },
      { filePath: newDeviceCache },
    ]);
    expect(fetchRemote).toHaveBeenCalledTimes(3);
    view.unmount();
  });

  it('does not reuse the old preview after closing while hidden and reopening the same file', async () => {
    const oldCache = '/cache/close-v1-report.docx';
    const newCache = '/cache/close-v2-report.docx';
    let currentMeta = meta(100, 1000);
    const reopenedCopy = deferred<RemoteCopy>();
    const reopenedParse = deferred<ReturnType<typeof headingData>>();
    const readFile = vi.fn(async () => ({ ok: false as const, code: 'BINARY_FILE' as const }));
    const stat = vi.fn(async () => currentMeta);
    const fetchRemote = vi.fn()
      .mockResolvedValueOnce({ ok: true, cachePath: oldCache, stale: false })
      .mockReturnValueOnce(reopenedCopy.promise);
    const readDocxPreview = vi.fn()
      .mockResolvedValueOnce(headingData('关闭前版本'))
      .mockReturnValueOnce(reopenedParse.promise);
    installElectronMock({ readFile, stat, fetchRemote, readDocxPreview });
    const ctx = browserContext({ remoteHostId: 'ssh-a' });
    const openState: FileBrowserState = { selectedFilePath: REL_PATH };
    const closedState: FileBrowserState = { selectedFilePath: null };
    const view = render(<FileBrowserBody ctx={ctx} state={openState} active />);
    await waitForHeading('关闭前版本');
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(fetchRemote).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={openState} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={closedState} active={false} />);
    });
    expect(readFile).toHaveBeenCalledTimes(1);
    currentMeta = meta(200, 2000);
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={openState} active />);
    });
    expect(screen.queryByRole('heading', { name: '关闭前版本' })).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole('heading', { name: '关闭前版本' })).toBeNull();
    await resolveInAct(reopenedCopy, { ok: true, cachePath: newCache, stale: false });
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(2));
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: newCache });
    expect(screen.queryByRole('heading', { name: '关闭前版本' })).toBeNull();
    await resolveInAct(reopenedParse, headingData('重开新版'));
    await waitForHeading('重开新版');
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(fetchRemote).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('recovers a transient remote DOCX parse failure after a same-version focus refresh', async () => {
    const cache = '/cache/focus-recovery-v1-report.docx';
    const currentMeta = meta(100, 1000);
    const readFile = vi.fn(async (): Promise<
      { ok: false; code: 'BINARY_FILE' } | { ok: false; code: 'READ_FAILED'; message: string }
    > => ({ ok: false, code: 'BINARY_FILE' }));
    const stat = vi.fn(async () => currentMeta);
    const fetchRemote = vi.fn(
      async (_params: FetchRemoteParams): Promise<RemoteCopy> => ({
        ok: true,
        cachePath: cache,
        stale: false,
      }),
    );
    const readDocxPreview = vi.fn()
      .mockRejectedValueOnce(new Error('[INTERNAL] document preview process exited unexpectedly'))
      .mockResolvedValue(headingData('聚焦恢复版'));
    installElectronMock({ readFile, stat, fetchRemote, readDocxPreview });
    const ctx = browserContext({ remoteHostId: 'ssh-a' });
    const state: FileBrowserState = { selectedFilePath: REL_PATH };
    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: cache });
    expect(
      await screen.findByText(i18n.t('ccAgent.workdirBrowse.unrenderable.cachedLocally')),
    ).toBeTruthy();
    expect(screen.queryByRole('heading')).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(stat).toHaveBeenCalledTimes(1);
    expect(fetchRemote).toHaveBeenCalledTimes(1);
    await act(async () => {
      // real-wait: prove a transient parse failure does not schedule its own retry
      await new Promise((resolve) => setTimeout(resolve, 120));
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitForHeading('聚焦恢复版');
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(readDocxPreview.mock.calls.map(([args]) => args)).toEqual([
      { filePath: cache },
      { filePath: cache },
    ]);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(fetchRemote).toHaveBeenCalledTimes(2);
    expect(fetchRemote.mock.calls[1][0]).toMatchObject({
      workdir: WORKDIR,
      relPath: REL_PATH,
      size: 100,
      mtimeMs: 1000,
      remoteHostId: 'ssh-a',
      deviceId: null,
    });
    expect(screen.queryByText(i18n.t('ccAgent.workdirBrowse.unrenderable.cachedLocally'))).toBeNull();

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(stat).toHaveBeenCalledTimes(3));
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(fetchRemote).toHaveBeenCalledTimes(3);
    expect(screen.getByRole('heading', { name: '聚焦恢复版' })).toBeTruthy();

    readFile.mockResolvedValue({ ok: false, code: 'READ_FAILED', message: 'permission denied' });
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(await screen.findByTitle('permission denied')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '聚焦恢复版' })).toBeNull();
    expect(readFile).toHaveBeenCalledTimes(4);
    expect(stat).toHaveBeenCalledTimes(3);
    expect(fetchRemote).toHaveBeenCalledTimes(3);
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('does not reparse an in-flight or ready remote DOCX on same-version focus refresh', async () => {
    const cache = '/cache/focus-inflight-v1-report.docx';
    const currentMeta = meta(100, 1000);
    const readFile = vi.fn(async () => ({ ok: false as const, code: 'BINARY_FILE' as const }));
    const stat = vi.fn(async () => currentMeta);
    const fetchRemote = vi.fn(
      async (_params: FetchRemoteParams): Promise<RemoteCopy> => ({
        ok: true,
        cachePath: cache,
        stale: false,
      }),
    );
    const parse = deferred<ReturnType<typeof headingData>>();
    const readDocxPreview = vi.fn(() => parse.promise);
    installElectronMock({ readFile, stat, fetchRemote, readDocxPreview });
    const ctx = browserContext({ remoteHostId: 'ssh-a' });
    const state: FileBrowserState = { selectedFilePath: REL_PATH };
    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(stat).toHaveBeenCalledTimes(2));
    expect(fetchRemote).toHaveBeenCalledTimes(2);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('heading')).toBeNull();
    await resolveInAct(parse, headingData('在途恢复版'));
    await waitForHeading('在途恢复版');
    expect(readDocxPreview).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(readFile).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(stat).toHaveBeenCalledTimes(3));
    expect(fetchRemote).toHaveBeenCalledTimes(3);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: '在途恢复版' })).toBeTruthy();
    view.unmount();
  });

  it('does not stack focus refresh with a pending queue retry', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cache = '/cache/focus-queue-v1-report.docx';
    const currentMeta = meta(100, 1000);
    const readFile = vi.fn(async () => ({ ok: false as const, code: 'BINARY_FILE' as const }));
    const stat = vi.fn(async () => currentMeta);
    const fetchRemote = vi.fn(
      async (_params: FetchRemoteParams): Promise<RemoteCopy> => ({
        ok: true,
        cachePath: cache,
        stale: false,
      }),
    );
    const readDocxPreview = vi.fn()
      .mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] too many concurrent document previews'))
      .mockResolvedValue(headingData('队列恢复版'));
    installElectronMock({ readFile, stat, fetchRemote, readDocxPreview });
    const ctx = browserContext({ remoteHostId: 'ssh-a' });
    const state: FileBrowserState = { selectedFilePath: REL_PATH };
    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await flushActMicrotasks();
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(fetchRemote).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
    });
    await flushActMicrotasks();
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(fetchRemote).toHaveBeenCalledTimes(2);
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('heading')).toBeNull();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    await flushActMicrotasks();
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(readDocxPreview.mock.calls.map(([args]) => args)).toEqual([
      { filePath: cache },
      { filePath: cache },
    ]);
    expect(screen.getByRole('heading', { name: '队列恢复版' })).toBeTruthy();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenCalledTimes(2);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(fetchRemote).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('ignores stale switch responses and clears retry timers on unmount', async () => {
    const fileA = 'docs/a.docx';
    const fileB = 'docs/b.docx';
    const fileC = 'docs/c.docx';
    const cacheA = '/cache/switch-a-report.docx';
    const cacheB = '/cache/switch-b-report.docx';
    const cacheC = '/cache/switch-c-report.docx';
    const cacheC2 = '/cache/switch-c2-report.docx';
    const metaByPath = new Map([
      [fileA, meta(100, 1000)],
      [fileB, meta(100, 1000)],
      [fileC, meta(100, 1000)],
    ]);
    const fetchA = deferred<RemoteCopy>();
    const parseB = deferred<ReturnType<typeof headingData>>();
    let cFetchCount = 0;
    const readFile = vi.fn(async ({ relPath }: { relPath: string }) => ({
      ok: false as const,
      code: 'BINARY_FILE' as const,
      relPath,
    }));
    const stat = vi.fn(async ({ relPath }: { relPath: string }) => ({
      ...metaByPath.get(relPath)!,
      relPath,
    }));
    const fetchRemote = vi.fn(async ({ relPath, size }: { relPath: string; size: number }): Promise<RemoteCopy> => {
      if (relPath === fileA) return fetchA.promise;
      if (relPath === fileB) return { ok: true, cachePath: cacheB, stale: false };
      cFetchCount += 1;
      if (cFetchCount === 1 && size === 100) return { ok: true, cachePath: cacheC, stale: false };
      return { ok: true, cachePath: cacheC2, stale: false };
    });
    const readDocxPreview = vi.fn(async ({ filePath }: { filePath: string }) => {
      if (filePath === cacheA) return headingData('甲的迟到版');
      if (filePath === cacheB) return parseB.promise;
      if (filePath === cacheC) return headingData('丙版');
      if (filePath === cacheC2) {
        throw new Error('[PRECONDITION_FAILED] too many concurrent document previews');
      }
      throw new Error(`unexpected ${filePath}`);
    });
    installElectronMock({ readFile, stat, fetchRemote, readDocxPreview });
    const ctx = browserContext({ remoteHostId: 'ssh-a' });
    const view = render(<FileBrowserBody
      ctx={ctx}
      state={{ selectedFilePath: fileA }}
      active
    />);
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(1));
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(stat).toHaveBeenCalledTimes(1);
    expect(readDocxPreview).not.toHaveBeenCalled();

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: fileB }} active />);
    });
    await waitFor(() => expect(readDocxPreview).toHaveBeenCalledTimes(1));
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: cacheB });
    expect(fetchRemote).toHaveBeenCalledTimes(2);
    await resolveInAct(fetchA, { ok: true, cachePath: cacheA, stale: false });
    expect(readDocxPreview).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('heading', { name: '甲的迟到版' })).toBeNull();

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: fileC }} active />);
    });
    await waitForHeading('丙版');
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(readDocxPreview.mock.calls.map(([args]) => args)).toEqual([
      { filePath: cacheB },
      { filePath: cacheC },
    ]);
    await resolveInAct(parseB, headingData('乙的迟到版'));
    expect(screen.getByRole('heading', { name: '丙版' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '乙的迟到版' })).toBeNull();
    expect(readDocxPreview).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenCalledTimes(3);
    expect(stat).toHaveBeenCalledTimes(3);
    expect(fetchRemote).toHaveBeenCalledTimes(3);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    metaByPath.set(fileC, meta(200, 2000));
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: fileC }} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={{ selectedFilePath: fileC }} active />);
    });
    for (let i = 0; i < 20 && readDocxPreview.mock.calls.length < 3; i += 1) {
      await act(async () => {
        await Promise.resolve();
      });
    }
    expect(readDocxPreview).toHaveBeenCalledTimes(3);
    expect(readDocxPreview).toHaveBeenLastCalledWith({ filePath: cacheC2 });
    expect(screen.getByRole('heading', { name: '丙版' })).toBeTruthy();
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    view.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(150);
    });
    expect(readDocxPreview).toHaveBeenCalledTimes(3);
    expect(readFile).toHaveBeenCalledTimes(4);
    expect(stat).toHaveBeenCalledTimes(4);
    expect(fetchRemote).toHaveBeenCalledTimes(4);
  });
});
