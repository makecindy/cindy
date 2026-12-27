// @vitest-environment jsdom

import { act, fireEvent, render, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { FileBrowserBody } from '../FileBrowserBody';
import type { FileBrowserState } from '../index';

vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/features/cc-agent/workdir-browse/hooks/useConfirmSwitchAwayIfDirty', () => ({
  useConfirmSwitchAwayIfDirty: () => async () => true,
}));
vi.mock('@/features/cc-agent/workdir-browse/hooks/useRevealFileInTree', () => ({
  useRevealFileInTree: () => async () => undefined,
}));

const pdfMocks = vi.hoisted(() => ({
  getDocument: vi.fn(),
  destroy: vi.fn(async () => undefined),
}));

vi.mock('pdfjs-dist', () => ({
  GlobalWorkerOptions: {},
  getDocument: pdfMocks.getDocument,
  TextLayer: class {
    render() {
      return Promise.resolve();
    }
    cancel() {}
  },
}));

function makeFakePdf(numPages = 5) {
  return {
    numPages,
    loadingTask: { destroy: pdfMocks.destroy },
    getPage: vi.fn(async () => ({
      getViewport: ({ scale }: { scale: number }) => ({
        width: 600 * scale,
        height: 800 * scale,
        scale,
      }),
      render: () => ({ cancel: vi.fn(), promise: Promise.resolve() }),
      getTextContent: async () => ({ items: [] }),
    })),
  };
}

function setupPdfDocumentMock(numPages = 5) {
  pdfMocks.getDocument.mockImplementation(() => ({
    promise: Promise.resolve(makeFakePdf(numPages)),
    destroy: pdfMocks.destroy,
    onPassword: undefined,
  }));
}

function installPageGeometry(container: HTMLElement) {
  const scroller = container.querySelector<HTMLElement>('.overflow-auto');
  if (!scroller) return null;
  Object.defineProperty(scroller, 'clientWidth', { configurable: true, value: 640 });
  Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 800 });
  Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 4000 });
  Object.defineProperty(scroller, 'scrollWidth', { configurable: true, value: 1200 });
  const pages = Array.from(container.querySelectorAll<HTMLElement>('[data-pdf-page]'));
  pages.forEach((page, index) => {
    Object.defineProperty(page, 'offsetTop', { configurable: true, value: index * 808 });
    Object.defineProperty(page, 'offsetHeight', { configurable: true, value: 800 });
    page.getBoundingClientRect = () => new DOMRect(0, index * 808 - scroller.scrollTop, 600, 800);
  });
  scroller.getBoundingClientRect = () => new DOMRect(0, 0, 640, 800);
  return scroller;
}

describe('FileBrowserBody PDF reading position across tab switches', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupPdfDocumentMock(5);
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
    vi.unstubAllGlobals();
  });

  it('preserves page, zoom, and scroll position for an unchanged local PDF when switching tabs', async () => {
    const readFileBytes = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]) }));
    const stat = vi.fn(async ({ relPath }: { relPath: string }) => ({
      relPath,
      type: 'file' as const,
      size: 2048,
      mtimeMs: 100,
    }));
    vi.stubGlobal('electronAPI', {
      readFileBytes,
      fileBrowser: {
        listDir: async () => [],
        startWatch: async () => ({ ok: true }),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
        stat,
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    const ctx = {
      sessionId: 's1',
      tabId: 'pdf-a',
      remoteHostId: null,
      deviceLinkDeviceId: null,
      workdir: '/pdf-local-keep',
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: () => () => {},
    };
    const state: FileBrowserState = { selectedFilePath: 'docs/a.pdf' };

    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);

    const scroller = installPageGeometry(view.container)!;
    const zoomIn = view.getByRole('button', { name: i18n.t('attachmentPreview.zoomIn') });
    fireEvent.click(zoomIn);
    const zoomedLabel = view.container.querySelector('span.w-12')?.textContent;
    expect(zoomedLabel).not.toBe('100%');

    const pageInput = view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement;
    scroller.scrollTop = 1800;
    scroller.scrollLeft = 120;
    fireEvent.scroll(scroller);
    await waitFor(() => expect(pageInput.value).toBe('3'));

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });

    expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5);
    expect(view.container.querySelector<HTMLElement>('.overflow-auto')).toBe(scroller);
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
    expect(readFileBytes).toHaveBeenCalledTimes(1);
    expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3');
    expect(view.container.querySelector('span.w-12')?.textContent).toBe(zoomedLabel);
    expect(scroller.scrollTop).toBe(1800);
    expect(scroller.scrollLeft).toBe(120);
    view.unmount();
  });

  it('reloads a local PDF when its size or mtimeMs changed while hidden', async () => {
    let mtimeMs = 100;
    const readFileBytes = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]) }));
    vi.stubGlobal('electronAPI', {
      readFileBytes,
      fileBrowser: {
        listDir: async () => [],
        startWatch: async () => ({ ok: true }),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
        stat: async ({ relPath }: { relPath: string }) => ({
          relPath,
          type: 'file' as const,
          size: 2048,
          mtimeMs,
        }),
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    const ctx = {
      sessionId: 's1',
      tabId: 'pdf-local-changed',
      remoteHostId: null,
      deviceLinkDeviceId: null,
      workdir: '/pdf-local-changed',
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: () => () => {},
    };
    const state: FileBrowserState = { selectedFilePath: 'docs/a.pdf' };

    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    mtimeMs = 200;
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });

    await waitFor(() => expect(pdfMocks.getDocument).toHaveBeenCalledTimes(2));
    expect(readFileBytes).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it.each([
    ['docs/c.pdf', './docs//c.pdf'],
    ['./docs/c.pdf', 'docs/c.pdf'],
    ['docs\\c.pdf', 'docs/c.pdf'],
  ])('preserves reading position when re-revealing %s as %s', async (selectedFilePath, revealFilePath) => {
    const readFileBytes = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]) }));
    vi.stubGlobal('electronAPI', {
      readFileBytes,
      fileBrowser: {
        listDir: async () => [],
        startWatch: async () => ({ ok: true }),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
        stat: async () => ({
          relPath: 'docs/c.pdf',
          type: 'file' as const,
          size: 2048,
          mtimeMs: 100,
        }),
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    let updateState!: (next: FileBrowserState) => void;
    function Harness() {
      const [state, setState] = useState<FileBrowserState>({ selectedFilePath });
      const [active, setActive] = useState(true);
      updateState = (next) => {
        setState(next);
        setActive(true);
      };
      return (
        <>
          <button type="button" onClick={() => setActive(false)}>hide</button>
          <FileBrowserBody
            ctx={{
              sessionId: 's1',
              tabId: 'pdf-c',
              remoteHostId: null,
              deviceLinkDeviceId: null,
              workdir: '/pdf-norm-reveal',
              patchState: (patch) =>
                setState((current) =>
                  typeof patch === 'function'
                    ? (patch(current) as FileBrowserState)
                    : { ...current, ...(patch as Partial<FileBrowserState>) },
                ),
              onVisibilityChange: vi.fn(),
              setCloseInterceptor: () => () => {},
            }}
            state={state}
            active={active}
          />
        </>
      );
    }

    const view = render(<Harness />);
    await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));
    const scroller = installPageGeometry(view.container)!;
    scroller.scrollTop = 1800;
    fireEvent.scroll(scroller);
    await waitFor(() =>
      expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3'),
    );

    fireEvent.click(view.getByText('hide'));
    await act(async () => {
      updateState({ selectedFilePath, revealFilePath, revealFileNonce: 2 });
    });

    expect(view.container.querySelectorAll('[data-pdf-page]')).toHaveLength(5);
    expect(view.container.querySelector<HTMLElement>('.overflow-auto')).toBe(scroller);
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
    expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3');
    expect(scroller.scrollTop).toBe(1800);
    view.unmount();
  });

  it.each(['fetchRemote', 'readFile rejection', 'READ_FAILED', 'stat', 'initially offline device'])(
    'preserves remote PDF position through %s failure and recovery', async (failure) => {
      let mtimeMs = 10;
      const readFileBytes = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]) }));
      const fetchRemote = vi.fn(async () => ({ ok: true, cachePath: '/cache/remote-a.pdf', stale: false }));
      const readFile = vi.fn(async () => ({ ok: false, code: 'BINARY_FILE' }));
      const stat = vi.fn(async ({ relPath }: { relPath: string }) => ({
        relPath, type: 'file' as const, size: 4096, mtimeMs,
      }));
      const deviceId = failure === 'initially offline device' ? 'pdf-peer' : null;
      if (deviceId) {
        readFile.mockRejectedValue(new Error('offline'));
        fetchRemote.mockResolvedValue({ ok: true, cachePath: '/cache/remote-a.pdf', stale: true });
      }
      vi.stubGlobal('electronAPI', {
        readFileBytes,
        fileBrowser: {
          listDir: async () => [],
          startWatch: vi.fn(),
          stopWatch: vi.fn(),
          onEvent: () => () => {},
          onTransferProgress: () => () => {},
          readFile,
          stat,
          fetchRemote,
          cachePut: vi.fn(),
        },
        deviceLink: {
          subscribe: vi.fn(), unsubscribe: vi.fn(), onRemotePush: () => () => {},
          onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
          invoke: async (_id: string, _channel: string, [args]: [{ op: string; relPath: string }]) => {
            if (args.op === 'readFile') return readFile();
            if (args.op === 'stat') return stat(args);
            return [];
          },
        },
        search: { onEvent: () => () => {} },
        onSelectionContextMenuAddToChat: () => () => {},
      });

      const ctx = {
        sessionId: 's1',
        tabId: 'pdf-remote',
        remoteHostId: deviceId ? null : 'ssh',
        deviceLinkDeviceId: deviceId,
        workdir: '/remote-pdf-keep',
        patchState: vi.fn(),
        onVisibilityChange: vi.fn(),
        setCloseInterceptor: () => () => {},
      };
      const state: FileBrowserState = { selectedFilePath: 'docs/a.pdf' };

      const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
      await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));
      const scroller = installPageGeometry(view.container)!;
      fireEvent.click(view.getByRole('button', { name: i18n.t('attachmentPreview.zoomIn') }));
      const zoom = view.container.querySelector('span.w-12')?.textContent;
      scroller.scrollTop = 1800;
      fireEvent.scroll(scroller);
      await waitFor(() =>
        expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3'),
      );

      await act(async () => {
        view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
      });
      await act(async () => {
        view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
      });

      expect(view.container.querySelector<HTMLElement>('.overflow-auto')).toBe(scroller);
      expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
      expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3');
      expect(scroller.scrollTop).toBe(1800);

      if (failure === 'fetchRemote') {
        fetchRemote.mockRejectedValueOnce(new Error('offline'));
        mtimeMs = 11;
      } else if (failure === 'readFile rejection') {
        readFile.mockRejectedValueOnce(new Error('offline'));
        fetchRemote.mockResolvedValueOnce({ ok: true, cachePath: '/cache/remote-a.pdf', stale: true });
      } else if (failure === 'READ_FAILED') {
        readFile.mockResolvedValueOnce({ ok: false, code: 'READ_FAILED' });
      } else if (failure === 'stat') {
        stat.mockRejectedValueOnce(new Error('offline'));
      }
      await act(async () => {
        view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
      });
      await act(async () => {
        view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
      });

      await waitFor(() =>
        expect(view.getByText(i18n.t('ccAgent.workdirBrowse.fileBody.cachedStaleNotice'))).toBeTruthy(),
      );
      expect(view.container.querySelector<HTMLElement>('.overflow-auto')).toBe(scroller);
      expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
      expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3');
      expect(scroller.scrollTop).toBe(1800);
      expect(view.container.querySelector('span.w-12')?.textContent).toBe(zoom);

      readFile.mockReset();
      fetchRemote.mockReset();
      mtimeMs = 10;
      await act(async () => {
        view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
      });
      await act(async () => {
        view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
      });
      expect(view.queryByText(i18n.t('ccAgent.workdirBrowse.fileBody.cachedStaleNotice'))).toBeNull();
      expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
      expect(view.container.querySelector<HTMLElement>('.overflow-auto')).toBe(scroller);
      expect(scroller.scrollTop).toBe(1800);
      expect(view.container.querySelector('span.w-12')?.textContent).toBe(zoom);
      expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3');
      view.unmount();
    },
  );

  it('reloads a remote PDF when a new cached copy arrives after the file changes', async () => {
    let mtimeMs = 10;
    const readFileBytes = vi.fn(async () => ({ bytes: new Uint8Array([1, 2, 3]) }));
    const fetchRemote = vi.fn(async () => ({
      ok: true,
      cachePath: `/cache/remote-${mtimeMs}.pdf`,
      stale: false,
    }));
    vi.stubGlobal('electronAPI', {
      readFileBytes,
      fileBrowser: {
        listDir: async () => [],
        startWatch: vi.fn(),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        onTransferProgress: () => () => {},
        readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
        stat: async ({ relPath }: { relPath: string }) => ({
          relPath,
          type: 'file' as const,
          size: 4096,
          mtimeMs,
        }),
        fetchRemote,
        cachePut: vi.fn(),
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    const ctx = {
      sessionId: 's1',
      tabId: 'pdf-remote-changed',
      remoteHostId: 'ssh',
      deviceLinkDeviceId: null,
      workdir: '/remote-pdf-changed',
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: () => () => {},
    };
    const state: FileBrowserState = { selectedFilePath: 'docs/a.pdf' };

    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);

    mtimeMs = 20;
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });

    await waitFor(() => expect(pdfMocks.getDocument).toHaveBeenCalledTimes(2));
    expect(readFileBytes).toHaveBeenCalledTimes(2);
    view.unmount();
  });

  it('recovers a failed local PDF when switching away and back with unchanged metadata', async () => {
    let fail = true;
    const readFileBytes = vi.fn(async () => {
      if (fail) throw new Error('EBUSY');
      return { bytes: new Uint8Array([1, 2, 3]) };
    });
    vi.stubGlobal('electronAPI', {
      readFileBytes,
      fileBrowser: {
        listDir: async () => [],
        startWatch: async () => ({ ok: true }),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
        stat: async ({ relPath }: { relPath: string }) => ({
          relPath,
          type: 'file' as const,
          size: 2048,
          mtimeMs: 100,
        }),
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    const ctx = {
      sessionId: 's1',
      tabId: 'pdf-local-error-recover',
      remoteHostId: null,
      deviceLinkDeviceId: null,
      workdir: '/pdf-local-error-recover',
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: () => () => {},
    };
    const state: FileBrowserState = { selectedFilePath: 'docs/a.pdf' };

    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitFor(() =>
      expect(view.getByRole('button', { name: i18n.t('attachmentPreview.retry') })).toBeTruthy(),
    );
    expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(0);

    fail = false;
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });

    await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));
    expect(readFileBytes).toHaveBeenCalledTimes(2);
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);

    const scroller = installPageGeometry(view.container)!;
    scroller.scrollTop = 1800;
    fireEvent.scroll(scroller);
    await waitFor(() =>
      expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3'),
    );

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector<HTMLElement>('.overflow-auto')).toBe(scroller);
    expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3');
    view.unmount();
  });

  it('recovers an initially offline device PDF whose stale cache copy was unreadable', async () => {
    let online = false;
    let cacheReadable = false;
    const readFileBytes = vi.fn(async () => {
      if (!cacheReadable) throw new Error('ENOENT');
      return { bytes: new Uint8Array([1, 2, 3]) };
    });
    const fetchRemote = vi.fn(async () => ({
      ok: true,
      cachePath: '/cache/remote-a.pdf',
      stale: !online,
    }));
    const readFile = vi.fn(async () => {
      if (!online) throw new Error('offline');
      return { ok: false, code: 'BINARY_FILE' };
    });
    const stat = vi.fn(async ({ relPath }: { relPath: string }) => ({
      relPath,
      type: 'file' as const,
      size: 4096,
      mtimeMs: 10,
    }));
    vi.stubGlobal('electronAPI', {
      readFileBytes,
      fileBrowser: {
        listDir: async () => [],
        startWatch: vi.fn(),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        onTransferProgress: () => () => {},
        readFile,
        stat,
        fetchRemote,
        cachePut: vi.fn(),
      },
      deviceLink: {
        subscribe: vi.fn(), unsubscribe: vi.fn(), onRemotePush: () => () => {},
        onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
        invoke: async (_id: string, _channel: string, [args]: [{ op: string; relPath: string }]) => {
          if (args.op === 'readFile') return readFile();
          if (args.op === 'stat') return stat(args);
          return [];
        },
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    const ctx = {
      sessionId: 's1',
      tabId: 'pdf-device-error-recover',
      remoteHostId: null,
      deviceLinkDeviceId: 'pdf-peer-err',
      workdir: '/remote-pdf-error-recover',
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: () => () => {},
    };
    const state: FileBrowserState = { selectedFilePath: 'docs/a.pdf' };

    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitFor(() =>
      expect(view.getByRole('button', { name: i18n.t('attachmentPreview.retry') })).toBeTruthy(),
    );
    expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(0);

    online = true;
    cacheReadable = true;
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });

    await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));
    expect(view.queryByText(i18n.t('ccAgent.workdirBrowse.fileBody.cachedStaleNotice'))).toBeNull();
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);

    const scroller = installPageGeometry(view.container)!;
    scroller.scrollTop = 1800;
    fireEvent.scroll(scroller);
    await waitFor(() =>
      expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3'),
    );

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
    expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3');
    view.unmount();
  });

  it('recovers a remote PDF after cached bytes fail with unchanged metadata and same cache path', async () => {
    let fail = true;
    const readFileBytes = vi.fn(async () => {
      if (fail) throw new Error('EACCES');
      return { bytes: new Uint8Array([1, 2, 3]) };
    });
    vi.stubGlobal('electronAPI', {
      readFileBytes,
      fileBrowser: {
        listDir: async () => [],
        startWatch: vi.fn(),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        onTransferProgress: () => () => {},
        readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
        stat: async ({ relPath }: { relPath: string }) => ({
          relPath,
          type: 'file' as const,
          size: 4096,
          mtimeMs: 10,
        }),
        fetchRemote: async () => ({ ok: true, cachePath: '/cache/remote-a.pdf', stale: false }),
        cachePut: vi.fn(),
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    const ctx = {
      sessionId: 's1',
      tabId: 'pdf-remote-unchanged-error',
      remoteHostId: 'ssh',
      deviceLinkDeviceId: null,
      workdir: '/remote-pdf-unchanged-error',
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: () => () => {},
    };
    const state: FileBrowserState = { selectedFilePath: 'docs/a.pdf' };

    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitFor(() =>
      expect(view.getByRole('button', { name: i18n.t('attachmentPreview.retry') })).toBeTruthy(),
    );
    expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(0);

    fail = false;
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });

    await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));
    expect(readFileBytes).toHaveBeenCalledTimes(2);
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  it('keeps manual retry working and ignores stale failure after switching away and back', async () => {
    let call = 0;
    let rejectStaleRetry!: (err: unknown) => void;
    let resolveFresh!: (val: { bytes: Uint8Array }) => void;
    const readFileBytes = vi.fn(() => {
      call += 1;
      if (call === 1) return Promise.reject(new Error('EBUSY'));
      if (call === 2) {
        return new Promise<{ bytes: Uint8Array }>((_resolve, reject) => {
          rejectStaleRetry = reject;
        });
      }
      if (call === 3) {
        return new Promise<{ bytes: Uint8Array }>((resolve) => {
          resolveFresh = resolve;
        });
      }
      return Promise.resolve({ bytes: new Uint8Array([1, 2, 3]) });
    });
    vi.stubGlobal('electronAPI', {
      readFileBytes,
      fileBrowser: {
        listDir: async () => [],
        startWatch: async () => ({ ok: true }),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
        stat: async ({ relPath }: { relPath: string }) => ({
          relPath,
          type: 'file' as const,
          size: 2048,
          mtimeMs: 100,
        }),
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    const ctx = {
      sessionId: 's1',
      tabId: 'pdf-local-manual-stale',
      remoteHostId: null,
      deviceLinkDeviceId: null,
      workdir: '/pdf-local-manual-stale',
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: () => () => {},
    };
    const state: FileBrowserState = { selectedFilePath: 'docs/a.pdf' };

    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    const retryBtn = await waitFor(() =>
      view.getByRole('button', { name: i18n.t('attachmentPreview.retry') }),
    );
    fireEvent.click(retryBtn);
    await waitFor(() => expect(readFileBytes).toHaveBeenCalledTimes(2));

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    await waitFor(() => expect(readFileBytes).toHaveBeenCalledTimes(3));

    await act(async () => {
      resolveFresh({ bytes: new Uint8Array([1, 2, 3]) });
    });
    await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));

    await act(async () => {
      rejectStaleRetry(new Error('stale retry failed'));
    });
    expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5);
    expect(view.queryByRole('button', { name: i18n.t('attachmentPreview.retry') })).toBeNull();

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
    expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5);
    view.unmount();
  });

  it('clears failed state after manual retry succeeds so subsequent tab switches keep reading position', async () => {
    let fail = true;
    const readFileBytes = vi.fn(async () => {
      if (fail) throw new Error('EBUSY');
      return { bytes: new Uint8Array([1, 2, 3]) };
    });
    vi.stubGlobal('electronAPI', {
      readFileBytes,
      fileBrowser: {
        listDir: async () => [],
        startWatch: async () => ({ ok: true }),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        readFile: async () => ({ ok: false, code: 'BINARY_FILE' }),
        stat: async ({ relPath }: { relPath: string }) => ({
          relPath,
          type: 'file' as const,
          size: 2048,
          mtimeMs: 100,
        }),
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    const ctx = {
      sessionId: 's1',
      tabId: 'pdf-local-manual-retry-keep',
      remoteHostId: null,
      deviceLinkDeviceId: null,
      workdir: '/pdf-local-manual-retry-keep',
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: () => () => {},
    };
    const state: FileBrowserState = { selectedFilePath: 'docs/a.pdf' };

    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    const retryBtn = await waitFor(() =>
      view.getByRole('button', { name: i18n.t('attachmentPreview.retry') }),
    );
    fail = false;
    fireEvent.click(retryBtn);
    await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));

    const scroller = installPageGeometry(view.container)!;
    scroller.scrollTop = 1800;
    fireEvent.scroll(scroller);
    await waitFor(() =>
      expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3'),
    );

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });

    expect(view.container.querySelector<HTMLElement>('.overflow-auto')).toBe(scroller);
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
    expect((view.getByLabelText(i18n.t('attachmentPreview.pageNumber')) as HTMLInputElement).value).toBe('3');
    view.unmount();
  });

  it('ignores stale remote recovery responses when switching tabs again during recovery', async () => {
    let online = false;
    let cacheReadable = false;
    let fetchCount = 0;
    let resolveStaleFetch!: (val: { ok: true; cachePath: string; stale: boolean }) => void;
    const readFileBytes = vi.fn(async () => {
      if (!cacheReadable) throw new Error('ENOENT');
      return { bytes: new Uint8Array([1, 2, 3]) };
    });
    const fetchRemote = vi.fn(() => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return Promise.resolve({ ok: true as const, cachePath: '/cache/remote-a.pdf', stale: true });
      }
      if (fetchCount === 2) {
        return new Promise<{ ok: true; cachePath: string; stale: boolean }>((resolve) => {
          resolveStaleFetch = resolve;
        });
      }
      return Promise.resolve({ ok: true as const, cachePath: '/cache/remote-b.pdf', stale: false });
    });
    const readFile = vi.fn(async () => {
      if (!online) throw new Error('offline');
      return { ok: false, code: 'BINARY_FILE' };
    });
    const stat = vi.fn(async ({ relPath }: { relPath: string }) => ({
      relPath,
      type: 'file' as const,
      size: 4096,
      mtimeMs: 10,
    }));
    vi.stubGlobal('electronAPI', {
      readFileBytes,
      fileBrowser: {
        listDir: async () => [],
        startWatch: vi.fn(),
        stopWatch: vi.fn(),
        onEvent: () => () => {},
        onTransferProgress: () => () => {},
        readFile,
        stat,
        fetchRemote,
        cachePut: vi.fn(),
      },
      deviceLink: {
        subscribe: vi.fn(), unsubscribe: vi.fn(), onRemotePush: () => () => {},
        onPresenceChanged: () => () => {}, onStatusChanged: () => () => {},
        invoke: async (_id: string, _channel: string, [args]: [{ op: string; relPath: string }]) => {
          if (args.op === 'readFile') return readFile();
          if (args.op === 'stat') return stat(args);
          return [];
        },
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    const ctx = {
      sessionId: 's1',
      tabId: 'pdf-remote-stale-recovery',
      remoteHostId: null,
      deviceLinkDeviceId: 'pdf-peer-stale',
      workdir: '/remote-pdf-stale-recovery',
      patchState: vi.fn(),
      onVisibilityChange: vi.fn(),
      setCloseInterceptor: () => () => {},
    };
    const state: FileBrowserState = { selectedFilePath: 'docs/a.pdf' };

    const view = render(<FileBrowserBody ctx={ctx} state={state} active />);
    await waitFor(() =>
      expect(view.getByRole('button', { name: i18n.t('attachmentPreview.retry') })).toBeTruthy(),
    );

    online = true;
    cacheReadable = true;
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    await waitFor(() => expect(fetchRemote).toHaveBeenCalledTimes(2));

    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active={false} />);
    });
    await act(async () => {
      view.rerender(<FileBrowserBody ctx={ctx} state={state} active />);
    });
    await waitFor(() => expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5));
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveStaleFetch({ ok: true, cachePath: '/cache/remote-a.pdf', stale: true });
    });
    expect(view.queryByText(i18n.t('ccAgent.workdirBrowse.fileBody.cachedStaleNotice'))).toBeNull();
    expect(view.container.querySelectorAll('[data-pdf-page]').length).toBe(5);
    expect(pdfMocks.getDocument).toHaveBeenCalledTimes(1);
    view.unmount();
  });
});
