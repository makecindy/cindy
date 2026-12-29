import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { alignMxgraphWithGate } from '@/lib/hiddenAnimationGate';
import { createLogger } from '@/lib/logger';

import viewerUrl from '@/vendor/drawio/viewer-static.min.js?url';
import { restrictDrawioLinks } from './drawioLinkPolicy';
import { UnrenderablePlaceholder } from './UnrenderablePlaceholder';

const log = createLogger('DrawioPreview');

interface DrawioGraphViewer {
  processElements: (className?: string) => void;
  createViewerForElement: (element: HTMLElement) => unknown;
}

declare global {
  interface Window {
    GraphViewer?: DrawioGraphViewer;
    DOM_PURIFY_CONFIG?: Record<string, unknown>;
  }
}

let viewerLoadPromise: Promise<DrawioGraphViewer> | null = null;

function loadViewerOnce(): Promise<DrawioGraphViewer> {
  if (window.GraphViewer) return Promise.resolve(window.GraphViewer);
  if (viewerLoadPromise) return viewerLoadPromise;
  viewerLoadPromise = new Promise<DrawioGraphViewer>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = viewerUrl;
    script.async = true;
    script.onload = () => {
      if (window.GraphViewer) {
        restrictDrawioLinks(window);
        resolve(window.GraphViewer);
      } else {
        viewerLoadPromise = null;
        reject(new Error('drawio viewer loaded but GraphViewer is undefined'));
      }
    };
    script.onerror = () => {
      viewerLoadPromise = null;
      reject(new Error('failed to load drawio viewer-static.min.js'));
    };
    document.head.appendChild(script);
  });
  return viewerLoadPromise;
}

export interface DrawioPreviewProps {
  workdir: string;
  relPath: string;
  xmlContent: string;
  size: number;
  mtimeMs: number;
}

type RenderState =
  | { kind: 'loading' }
  | { kind: 'rendered' }
  | { kind: 'error'; message: string };

export function DrawioPreview({ workdir, relPath, xmlContent, size, mtimeMs }: DrawioPreviewProps) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<RenderState>({ kind: 'loading' });

  useEffect(() => {
    let cancelled = false;
    const container = containerRef.current;
    if (!container) return;
    container.replaceChildren();
    setState({ kind: 'loading' });

    (async () => {
      try {
        const viewer = await loadViewerOnce();
        if (cancelled) return;
        const host = document.createElement('div');
        host.className = 'mxgraph';
        host.style.maxWidth = '100%';
        host.setAttribute(
          'data-mxgraph',
          JSON.stringify({
            xml: xmlContent,
            highlight: '#0000ff',
            nav: true,
            resize: true,
            'dark-mode': 'auto',
            'check-visible-state': false,
          }),
        );
        container.appendChild(host);
        alignMxgraphWithGate(host);
        viewer.createViewerForElement(host);
        if (!cancelled) setState({ kind: 'rendered' });
      } catch (err) {
        if (cancelled) return;
        log.warn('drawio render failed', { relPath, error: String(err) });
        setState({ kind: 'error', message: String(err) });
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [workdir, relPath, xmlContent]);

  if (state.kind === 'error') {
    return (
      <UnrenderablePlaceholder
        workdir={workdir}
        relPath={relPath}
        size={size}
        mtimeMs={mtimeMs}
      />
    );
  }

  return (
    <div
      className="relative h-full w-full overflow-auto bg-[var(--surface)]"
      style={{ colorScheme: 'light dark' }}
    >
      <div className="flex min-h-full items-center justify-center p-6">
        <div ref={containerRef} className="max-w-full" />
      </div>
      {state.kind === 'loading' && (
        <div className="absolute inset-x-0 bottom-3 text-center text-xs text-[var(--cmd-palette-item-meta)]">
          {t('ccAgent.workdirBrowse.fileBody.drawioLoading', {
            defaultValue: '正在渲染 drawio…',
          })}
        </div>
      )}
    </div>
  );
}
