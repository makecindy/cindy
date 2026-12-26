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

  it('preserves reading position when re-revealing the same PDF with a normalized-equivalent path', async () => {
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
          mtimeMs: 100,
        }),
      },
      search: { onEvent: () => () => {} },
      onSelectionContextMenuAddToChat: () => () => {},
    });

    let updateState!: (next: FileBrowserState) => void;
    function Harness() {
      const [state, setState] = useState<FileBrowserState>({ selectedFilePath: 'docs/c.pdf' });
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
      updateState({ selectedFilePath: 'docs/c.pdf', revealFilePath: './docs//c.pdf', revealFileNonce: 2 });
    });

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
});
