import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import * as pdfjs from 'pdfjs-dist';
import 'pdfjs-dist/web/pdf_viewer.css';
import {
  ChevronLeft,
  ChevronRight,
  Maximize,
  MoveHorizontal,
  Minus,
  Plus,
  Search,
} from 'lucide-react';
import { PreviewButton, PreviewFooter } from '@/components/chat/PreviewChrome';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

import { createLogger } from '@/lib/logger';

import { UnrenderablePlaceholder } from './UnrenderablePlaceholder';
import { joinPath } from './lib/fileMeta';
import { getPdfScale, type PdfDimensions, type PdfZoom } from './pdfZoom';

const log = createLogger('PdfPreview');

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

export const PDF_PREVIEW_MAX_DPR = 2;
export const PDF_PREVIEW_MAX_CANVAS_PIXELS = 4_000_000;
const PDF_PAGE_PLACEHOLDER_SIZE = { width: 612, height: 792 };
const PDF_PAGE_ROOT_MARGIN = '400px 0px 400px 0px';

export interface PdfPreviewProps {
  workdir: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  cached?: boolean;
  onRenderStateChange?: (state: 'rendered' | 'error') => void;
}

type RenderState =
  | { kind: 'loading' }
  | { kind: 'rendered'; pageCount: number }
  | { kind: 'error'; message: string };

type PageRenderState = 'idle' | 'rendering' | 'rendered';

type ActiveRenderTask = {
  cancel: () => void;
  promise: Promise<unknown>;
};

export function getPdfRenderPixelRatio(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio: number,
): number {
  const safeDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const dpr = Math.min(safeDpr, PDF_PREVIEW_MAX_DPR);
  const width = Math.max(1, cssWidth);
  const height = Math.max(1, cssHeight);
  const budgetRatio =
    Math.sqrt(PDF_PREVIEW_MAX_CANVAS_PIXELS) / Math.sqrt(width) / Math.sqrt(height);
  const minSideBudgetRatio = PDF_PREVIEW_MAX_CANVAS_PIXELS / Math.max(width, height);
  return Math.min(dpr, budgetRatio, minSideBudgetRatio);
}

function cancelRenderTask(task: ActiveRenderTask | null) {
  if (!task) return;
  try {
    task.cancel();
  } catch {
  }
}

function clearCanvas(canvas: HTMLCanvasElement | null) {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
  canvas.style.width = '0px';
  canvas.style.height = '0px';
}

interface PdfPageProps {
  pdf: pdfjs.PDFDocumentProxy;
  pageNumber: number;
  isVisible: boolean;
  zoom: PdfZoom;
  containerSize: PdfDimensions;
  naturalSize: PdfDimensions;
  onSize: (pageNumber: number, size: PdfDimensions) => void;
  onError: (pageNumber: number, error: unknown) => void;
}

function PdfPage({
  pdf,
  pageNumber,
  isVisible,
  zoom,
  containerSize,
  naturalSize,
  onSize,
  onError,
}: PdfPageProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textRef = useRef<HTMLDivElement>(null);
  const renderTaskRef = useRef<ActiveRenderTask | null>(null);
  const [renderState, setRenderState] = useState<PageRenderState>('idle');
  const [page, setPage] = useState<pdfjs.PDFPageProxy | null>(null);
  const scale = getPdfScale(zoom, containerSize, naturalSize);
  const pageSize = { width: naturalSize.width * scale, height: naturalSize.height * scale };

  useEffect(() => {
    if (isVisible) return;

    cancelRenderTask(renderTaskRef.current);
    renderTaskRef.current = null;
    clearCanvas(canvasRef.current);
    textRef.current?.replaceChildren();
    setRenderState((current) => (current === 'idle' ? current : 'idle'));
  }, [isVisible]);

  useEffect(() => {
    if (!isVisible) return;
    let cancelled = false;
    void pdf
      .getPage(pageNumber)
      .then((loaded) => {
        if (cancelled) return;
        const natural = loaded.getViewport({ scale: 1 });
        onSize(pageNumber, { width: natural.width, height: natural.height });
        setPage(loaded);
      })
      .catch((error: unknown) => {
        if (!cancelled) onError(pageNumber, error);
      });
    return () => {
      cancelled = true;
    };
  }, [isVisible, onError, onSize, pageNumber, pdf]);

  useEffect(() => {
    if (!isVisible || !page) return;
    let cancelled = false;
    let activeTask: ActiveRenderTask | null = null;
    let textTask: pdfjs.TextLayer | null = null;

    setRenderState('rendering');
    void (async () => {
      try {
        const viewport = page.getViewport({ scale });

        const canvas = canvasRef.current;
        if (!canvas || cancelled) return;

        const pixelRatio = getPdfRenderPixelRatio(
          viewport.width,
          viewport.height,
          window.devicePixelRatio || 1,
        );
        canvas.width = Math.max(1, Math.floor(viewport.width * pixelRatio));
        canvas.height = Math.max(1, Math.floor(viewport.height * pixelRatio));
        canvas.style.width = `${Math.floor(viewport.width)}px`;
        canvas.style.height = `${Math.floor(viewport.height)}px`;

        const task = page.render({
          canvas,
          viewport,
          transform: pixelRatio !== 1 ? [pixelRatio, 0, 0, pixelRatio, 0, 0] : undefined,
        });
        activeTask = task;
        renderTaskRef.current = task;
        await task.promise;
        if (cancelled || renderTaskRef.current !== task) return;
        renderTaskRef.current = null;
        setRenderState('rendered');
        const textHost = textRef.current;
        if (textHost) {
          textHost.replaceChildren();
          const textContentSource = await page.getTextContent();
          if (cancelled) return;
          const container = document.createElement('div');
          container.className = 'textLayer';
          container.style.setProperty('--scale-factor', String(viewport.scale));
          container.style.setProperty('--total-scale-factor', String(viewport.scale));
          textTask = new pdfjs.TextLayer({ textContentSource, container, viewport });
          await textTask.render();
          if (cancelled) return;
          textHost.replaceChildren(container);
        }
      } catch (error) {
        if (
          cancelled ||
          (error &&
            typeof error === 'object' &&
            'name' in error &&
            error.name === 'RenderingCancelledException')
        ) {
          if (renderTaskRef.current === activeTask) renderTaskRef.current = null;
          if (!cancelled) setRenderState('idle');
          return;
        }
        renderTaskRef.current = null;
        setRenderState('idle');
        onError(pageNumber, error);
      }
    })();

    return () => {
      cancelled = true;
      textTask?.cancel();
      textRef.current?.replaceChildren();
      cancelRenderTask(activeTask ?? renderTaskRef.current);
      if (renderTaskRef.current === activeTask) renderTaskRef.current = null;
    };
  }, [isVisible, onError, pageNumber, page, scale]);

  return (
    <div
      data-pdf-page={pageNumber}
      data-pdf-page-placeholder={renderState !== 'rendered' ? 'true' : undefined}
      aria-busy={renderState !== 'rendered'}
      className="relative mb-2 shrink-0 overflow-hidden rounded-sm bg-white shadow-sm last:mb-0"
      style={{
        width: `${Math.floor(pageSize.width)}px`,
        height: `${Math.floor(pageSize.height)}px`,
      }}
    >
      {(isVisible || renderState !== 'idle') && (
        <canvas
          ref={canvasRef}
          width={0}
          height={0}
          aria-hidden={renderState !== 'rendered'}
          className="block bg-white"
          style={{
            display: renderState === 'rendered' ? 'block' : 'none',
            width: renderState === 'rendered' ? `${Math.floor(pageSize.width)}px` : '0px',
            height: renderState === 'rendered' ? `${Math.floor(pageSize.height)}px` : '0px',
          }}
        />
      )}
      <div ref={textRef} />
      {renderState !== 'rendered' && (
        <div
          className="absolute inset-0 border border-[var(--border-default)] bg-white"
          aria-hidden="true"
        />
      )}
    </div>
  );
}

export function PdfPreview({
  workdir,
  relPath,
  size,
  mtimeMs,
  cached,
  onRenderStateChange,
}: PdfPreviewProps) {
  const localVersion = cached ? null : `${size}:${mtimeMs}`;
  const onRenderStateChangeRef = useRef(onRenderStateChange);
  onRenderStateChangeRef.current = onRenderStateChange;
  const { t } = useTranslation();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const pagesHostRef = useRef<HTMLDivElement>(null);
  const [pdfDoc, setPdfDoc] = useState<pdfjs.PDFDocumentProxy | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const [zoom, setZoom] = useState<PdfZoom>({ mode: 'width' });
  const [containerSize, setContainerSize] = useState({ width: 640, height: 800 });
  const containerSizeRef = useRef(containerSize);
  containerSizeRef.current = containerSize;
  const [pageSizes, setPageSizes] = useState<Record<number, PdfDimensions>>({});
  const pageSizesRef = useRef(pageSizes);
  pageSizesRef.current = pageSizes;
  const firstPageSize = pageSizes[1] ?? PDF_PAGE_PLACEHOLDER_SIZE;
  const scale = getPdfScale(zoom, containerSize, pageSizes[currentPage] ?? firstPageSize);
  const [pageInput, setPageInput] = useState<string | null>(null);
  const anchor = useRef<{ page: number; fraction: number; left: number } | null>(null);
  const captureAnchor = useCallback(() => {
    if (anchor.current) return;
    const root = scrollContainerRef.current;
    if (!root) return;
    const page = Array.from(
      pagesHostRef.current?.querySelectorAll<HTMLElement>('[data-pdf-page]') ?? [],
    ).find((element) => element.offsetTop + element.offsetHeight > root.scrollTop);
    if (page)
      anchor.current = {
        page: Number(page.dataset.pdfPage),
        fraction: (root.scrollTop - page.offsetTop) / Math.max(1, page.offsetHeight),
        left: root.scrollLeft / Math.max(1, root.scrollWidth),
      };
  }, []);
  const changeZoom = useCallback(
    (next: PdfZoom) => {
      captureAnchor();
      flushSync(() => setZoom(next));
    },
    [captureAnchor],
  );
  const zoomBy = useCallback(
    (factor: number) => {
      const next =
        factor < 1
          ? Math.min(scale, Math.max(0.1, scale * factor))
          : Math.max(scale, Math.min(8, scale * factor));
      if (next !== scale) changeZoom({ mode: 'custom', scale: next });
    },
    [changeZoom, scale],
  );
  const handlePageSize = useCallback(
    (page: number, size: PdfDimensions) => {
      const previous = pageSizesRef.current[page];
      if (previous?.width === size.width && previous?.height === size.height) return;
      captureAnchor();
      flushSync(() => setPageSizes((sizes) => ({ ...sizes, [page]: size })));
    },
    [captureAnchor],
  );
  const [password, setPassword] = useState('');
  const [passwordNeeded, setPasswordNeeded] = useState(false);
  const passwordReply = useRef<((value: string) => void) | null>(null);
  const [retry, setRetry] = useState(0);
  const [find, setFind] = useState(false);
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<number[] | null>(null);
  const searchGeneration = useRef(0);
  const clearFindResults = useCallback(() => {
    searchGeneration.current++;
    setMatches(null);
  }, []);
  const go = (page: number) => {
    if (!Number.isFinite(page)) {
      setPageInput(null);
      return;
    }
    const next = Math.max(1, Math.min(pageCount, Math.trunc(page)));
    pagesHostRef.current
      ?.querySelector<HTMLElement>(`[data-pdf-page="${next}"]`)
      ?.scrollIntoView({ block: 'start' });
    setCurrentPage(next);
    setPageInput(null);
  };
  const search = async () => {
    if (!pdfDoc) return;
    const generation = ++searchGeneration.current;
    const found: number[] = [];
    const needle = query.toLocaleLowerCase();
    for (let page = 1; needle && page <= pdfDoc.numPages; page++) {
      let content: Awaited<ReturnType<pdfjs.PDFPageProxy['getTextContent']>>;
      try {
        const pdfPage = await pdfDoc.getPage(page);
        if (generation !== searchGeneration.current) return;
        content = await pdfPage.getTextContent();
      } catch (err) {
        if (generation === searchGeneration.current) {
          setMatches(null);
          log.warn('pdf search page read failed', { page, error: String(err) });
        }
        return;
      }
      if (generation !== searchGeneration.current) return;
      if (
        content.items
          .map((item) => ('str' in item ? item.str : ''))
          .join(' ')
          .toLocaleLowerCase()
          .includes(needle)
      )
        found.push(page);
    }
    setMatches(found);
    if (found[0]) go(found[0]);
  };
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set());
  const documentVersionRef = useRef(0);
  const [documentVersion, setDocumentVersion] = useState(0);
  const [state, setState] = useState<RenderState>({ kind: 'loading' });
  useLayoutEffect(() => {
    const root = scrollContainerRef.current;
    if (!root) return;
    const measure = () => {
      if (!root.clientWidth || !root.clientHeight) return;
      if (
        root.clientWidth === containerSizeRef.current.width &&
        root.clientHeight === containerSizeRef.current.height
      )
        return;
      captureAnchor();
      setContainerSize((previous) =>
        previous.width === root.clientWidth && previous.height === root.clientHeight
          ? previous
          : { width: root.clientWidth, height: root.clientHeight },
      );
    };
    measure();
    const observer =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => flushSync(measure));
    observer?.observe(root);
    return () => observer?.disconnect();
  }, [captureAnchor, state.kind]);

  useLayoutEffect(() => {
    const saved = anchor.current;
    const root = scrollContainerRef.current;
    const page =
      saved && pagesHostRef.current?.querySelector<HTMLElement>(`[data-pdf-page="${saved.page}"]`);
    if (root && page && saved) {
      root.scrollTop = page.offsetTop + saved.fraction * page.offsetHeight;
      root.scrollLeft = zoom.mode === 'custom' ? saved.left * root.scrollWidth : 0;
    }
    anchor.current = null;
  }, [zoom, containerSize, pageSizes]);

  useEffect(() => {
    const root = scrollContainerRef.current;
    if (!root || !pdfDoc) return;
    const wheel = (event: WheelEvent) => {
      if ((!event.ctrlKey && !event.metaKey) || event.deltaY === 0) return;
      event.preventDefault();
      event.stopPropagation();
      zoomBy(event.deltaY < 0 ? 1.1 : 1 / 1.1);
    };
    root.addEventListener('wheel', wheel, { passive: false });
    return () => root.removeEventListener('wheel', wheel);
  }, [pdfDoc, zoomBy]);
  const handlePageError = useCallback(
    (pageNumber: number, error: unknown) => {
      log.warn('pdf page render failed', {
        relPath,
        pageNumber,
        error: String(error),
      });
      setState({ kind: 'error', message: String(error) });
      onRenderStateChangeRef.current?.('error');
    },
    [relPath],
  );

  useEffect(() => {
    let cancelled = false;
    let loadingTask: ReturnType<typeof pdfjs.getDocument> | null = null;
    const nextDocumentVersion = documentVersionRef.current + 1;
    documentVersionRef.current = nextDocumentVersion;
    setDocumentVersion(nextDocumentVersion);
    setPdfDoc(null);
    setPageCount(0);
    setVisiblePages(new Set());
    setState({ kind: 'loading' });
    setPasswordNeeded(false);
    setPassword('');
    setCurrentPage(1);
    setPageInput(null);
    setPageSizes({});
    setZoom({ mode: 'width' });
    anchor.current = null;
    if (scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
      scrollContainerRef.current.scrollLeft = 0;
    }
    clearFindResults();

    const absPath = joinPath(workdir, relPath);

    (async () => {
      try {
        const { bytes } = await window.electronAPI.readFileBytes({ filePath: absPath });
        if (cancelled) return;
        loadingTask = pdfjs.getDocument({
          data: bytes,
          cMapUrl: new URL('./pdfjs/cmaps/', document.baseURI).href,
          cMapPacked: true,
          standardFontDataUrl: new URL('./pdfjs/standard_fonts/', document.baseURI).href,
        });
        loadingTask.onPassword = (update: (password: string) => void) => {
          if (!cancelled) {
            passwordReply.current = update;
            setPasswordNeeded(true);
          }
        };
        const pdf = await loadingTask.promise;
        if (cancelled) return;
        const first = await pdf.getPage(1);
        if (cancelled) return;
        const viewport = first.getViewport({ scale: 1 });
        setPageSizes({ 1: { width: viewport.width, height: viewport.height } });
        setPdfDoc(pdf);
        setPageCount(pdf.numPages);
        setState({ kind: 'rendered', pageCount: pdf.numPages });
        onRenderStateChangeRef.current?.('rendered');
      } catch (err) {
        if (cancelled) return;
        log.warn('pdf render failed', { relPath, error: String(err) });
        setPdfDoc(null);
        setPageCount(0);
        setState({ kind: 'error', message: String(err) });
        onRenderStateChangeRef.current?.('error');
      }
    })();

    return () => {
      cancelled = true;
      searchGeneration.current++;
      passwordReply.current = null;
      void loadingTask?.destroy();
    };
  }, [workdir, relPath, localVersion, retry, clearFindResults]);

  useEffect(() => {
    const host = pagesHostRef.current;
    if (state.kind !== 'rendered' || !pdfDoc || pageCount === 0 || !host) {
      setVisiblePages(new Set());
      return;
    }

    if (typeof IntersectionObserver === 'undefined') {
      setVisiblePages(new Set([1]));
      return;
    }

    let disposed = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (disposed) return;
        setVisiblePages((current) => {
          const next = new Set(current);
          let changed = false;
          for (const entry of entries) {
            const pageNumber = Number((entry.target as HTMLElement).dataset.pdfPage);
            if (!Number.isInteger(pageNumber) || pageNumber < 1) continue;
            if (entry.isIntersecting) {
              if (!next.has(pageNumber)) {
                next.add(pageNumber);
                changed = true;
              }
            } else if (next.delete(pageNumber)) {
              changed = true;
            }
          }
          return changed ? next : current;
        });
      },
      {
        root: scrollContainerRef.current,
        rootMargin: PDF_PAGE_ROOT_MARGIN,
        threshold: 0,
      },
    );
    host.querySelectorAll<HTMLElement>('[data-pdf-page]').forEach((page) => observer.observe(page));
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [pageCount, pdfDoc, state.kind]);

  useEffect(() => {
    if (state.kind !== 'error' || !pdfDoc) return;

    setPdfDoc(null);
    setPageCount(0);
    setVisiblePages(new Set());
    void pdfDoc.loadingTask.destroy();
  }, [pdfDoc, state.kind]);

  if (state.kind === 'error') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3">
        <PreviewFooter collectionOnly />
        <UnrenderablePlaceholder
          workdir={workdir}
          relPath={relPath}
          size={size}
          mtimeMs={mtimeMs}
        />
        <button type="button" onClick={() => setRetry((value) => value + 1)}>
          {t('attachmentPreview.retry')}
        </button>
      </div>
    );
  }

  return (
    <div className="relative flex h-full w-full flex-col bg-[var(--surface)]">
      <div
        ref={scrollContainerRef}
        onScroll={() => {
          const root = scrollContainerRef.current;
          if (!root) return;
          if (root.scrollTop > 0 && root.scrollHeight - root.clientHeight - root.scrollTop <= 1) {
            setCurrentPage(pageCount);
            return;
          }
          const pages = pagesHostRef.current?.children;
          if (!pages || !pageCount) return;
          const edge = root.getBoundingClientRect().top + 24;
          const count = Math.min(pageCount, pages.length);
          let low = 0;
          let high = count;
          while (low < high) {
            const mid = Math.floor((low + high) / 2);
            if (pages[mid].getBoundingClientRect().bottom > edge) high = mid;
            else low = mid + 1;
          }
          if (low < count) setCurrentPage(low + 1);
        }}
        className="relative min-h-0 w-full flex-1 overflow-auto bg-[var(--surface)]"
        style={{ scrollbarGutter: 'stable', overflowAnchor: 'none' }}
      >
        <div ref={pagesHostRef} className="mx-auto flex w-fit flex-col items-start gap-2 px-4 py-6">
          {pdfDoc &&
            Array.from({ length: pageCount }, (_, index) => (
              <PdfPage
                key={`${documentVersion}-${index + 1}`}
                pdf={pdfDoc}
                pageNumber={index + 1}
                isVisible={visiblePages.has(index + 1)}
                onError={handlePageError}
                zoom={zoom}
                containerSize={containerSize}
                naturalSize={pageSizes[index + 1] ?? firstPageSize}
                onSize={handlePageSize}
              />
            ))}
          {state.kind === 'loading' && (
            <div className="py-3 text-xs text-[var(--cmd-palette-item-meta)]">
              {t('ccAgent.workdirBrowse.fileBody.pdfLoading', {
                defaultValue: '正在渲染 PDF…',
              })}
            </div>
          )}
        </div>
      </div>
      {passwordNeeded ? (
        <form
          className="absolute inset-0 flex flex-col items-center justify-center gap-4 bg-[var(--surface)]"
          onSubmit={(event) => {
            event.preventDefault();
            passwordReply.current?.(password);
            setPassword('');
            setPasswordNeeded(false);
          }}
        >
          <label htmlFor="preview-pdf-password">{t('attachmentPreview.password')}</label>
          <input
            id="preview-pdf-password"
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-3"
          />
          <button type="submit">{t('attachmentPreview.open')}</button>
        </form>
      ) : null}
      {find ? (
        <form
          className="absolute inset-x-0 top-0 flex items-center gap-3 border-b border-[var(--border-default)] bg-[var(--surface)] px-4 py-2"
          onSubmit={(event) => {
            event.preventDefault();
            void search();
          }}
        >
          <input
            aria-label={t('attachmentPreview.find')}
            placeholder={t('attachmentPreview.find')}
            value={query}
            onChange={(event) => {
              clearFindResults();
              setQuery(event.target.value);
            }}
            className="min-w-0 flex-1 bg-transparent"
          />
          <button type="submit">
            <Search size={16} />
          </button>
          {matches ? (
            <span className="text-xs">
              {t('attachmentPreview.matches', { count: matches.length })}
            </span>
          ) : null}
        </form>
      ) : null}
      {pageCount ? (
        <PreviewFooter className="relative shrink-0">
          <div className="flex items-center gap-1">
            <PreviewButton
              label={t('attachmentPreview.previousPage')}
              disabled={currentPage <= 1}
              onClick={() => go(currentPage - 1)}
            >
              <ChevronLeft size={16} />
            </PreviewButton>
            <form
              className="flex items-center gap-1 text-xs tabular-nums"
              onSubmit={(event) => {
                event.preventDefault();
                if (pageInput?.trim()) go(Number(pageInput));
                else setPageInput(null);
              }}
            >
              <input
                aria-label={t('attachmentPreview.pageNumber')}
                inputMode="numeric"
                value={pageInput ?? String(currentPage)}
                onChange={(event) => setPageInput(event.target.value)}
                onFocus={(event) => event.target.select()}
                onBlur={() => setPageInput(null)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape') setPageInput(null);
                }}
                className="h-8 w-12 rounded-full border border-[var(--border-default)] bg-transparent text-center focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              />
              <span>/ {pageCount}</span>
            </form>
            <PreviewButton
              label={t('attachmentPreview.nextPage')}
              disabled={currentPage >= pageCount}
              onClick={() => go(currentPage + 1)}
            >
              <ChevronRight size={16} />
            </PreviewButton>
          </div>
          <div className="flex items-center gap-1">
            <PreviewButton
              label={t('attachmentPreview.zoomOut')}
              onClick={() => zoomBy(1 / 1.25)}
              disabled={scale <= 0.1}
            >
              <Minus size={16} />
            </PreviewButton>
            <span className="w-12 text-center text-xs">{Math.round(scale * 100)}%</span>
            <PreviewButton
              label={t('attachmentPreview.zoomIn')}
              onClick={() => zoomBy(1.25)}
              disabled={scale >= 8}
            >
              <Plus size={16} />
            </PreviewButton>
          </div>
          <div className="flex items-center gap-1">
            <PreviewButton
              label={t('attachmentPreview.fitWidth')}
              onClick={() => changeZoom({ mode: 'width' })}
            >
              <MoveHorizontal size={16} />
            </PreviewButton>
            <PreviewButton
              label={t('attachmentPreview.fitPage')}
              onClick={() => changeZoom({ mode: 'page' })}
            >
              <Maximize size={16} />
            </PreviewButton>
            <PreviewButton
              label={t('attachmentPreview.find')}
              onClick={() => {
                if (find) clearFindResults();
                setFind(!find);
              }}
            >
              <Search size={16} />
            </PreviewButton>
          </div>
        </PreviewFooter>
      ) : null}
    </div>
  );
}
