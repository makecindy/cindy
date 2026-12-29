import { memo, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { Check, Code2, Copy, Expand, Eye, Pen } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { repairMermaidSource } from '@cindy/maker-shared/mermaid-autofix';

import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { renderMermaidDiagram } from '@/lib/mermaidDiagram';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { resolveExportBackground, svgToPngBlob } from '@/lib/rasterizeToImage';
import { blobToDataUrl } from '@/lib/annotationBurnIn';
import { useMediaPreviewOpenPreference } from '@/hooks/useMediaPreviewOpenPreference';
import { MediaSidebarAction } from './MediaSidebarAction';
import { MermaidLightbox } from './lazyPreviewLightboxes';
import { useCopyAsImage } from './useCopyAsImage';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuFixedAnchor,
  DropdownMenuItem,
} from '@/components/ui/dropdown-menu';

interface MarkdownMermaidBlockProps {
  raw: string;
  streaming?: boolean;
  fullscreen?: boolean;
  fullscreenFallback?: ReactNode;
  fullscreenMenu?: ReactNode;
  onClose?: () => void;
  forceModal?: boolean;
}

function DiagramAction({
  label,
  onClick,
  children,
}: {
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tip text={label}>
      <Button
        size="sm"
        tone="quiet"
        className="w-7 px-0"
        aria-label={label}
        onClick={(event) => {
          event.stopPropagation();
          onClick();
        }}
      >
        {children}
      </Button>
    </Tip>
  );
}

function isDarkMode(): boolean {
  return document.documentElement.classList.contains('dark');
}

const MERMAID_SVG_CACHE_MAX = 32;
const MERMAID_STREAM_DEBOUNCE_MS = 250;
const mermaidSvgCache = new Map<string, { renderId: string; svg: string }>();

function mermaidCacheKey(trimmed: string, dark: boolean): string {
  return `${dark ? 'd' : 'l'}\0${trimmed}`;
}

function getCachedMermaidSvg(raw: string, dark: boolean, targetRenderId: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const key = mermaidCacheKey(trimmed, dark);
  const hit = mermaidSvgCache.get(key);
  if (hit === undefined) return null;
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, hit);
  return hit.renderId === targetRenderId ? hit.svg : hit.svg.replaceAll(hit.renderId, targetRenderId);
}

function rememberMermaidSvg(trimmed: string, dark: boolean, renderId: string, svg: string): void {
  const key = mermaidCacheKey(trimmed, dark);
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, { renderId, svg });
  if (mermaidSvgCache.size > MERMAID_SVG_CACHE_MAX) {
    const oldest = mermaidSvgCache.keys().next().value;
    if (oldest !== undefined) mermaidSvgCache.delete(oldest);
  }
}

export const MarkdownMermaidBlock = memo(function MarkdownMermaidBlock({
  raw,
  streaming = false,
  fullscreen = false,
  fullscreenFallback,
  fullscreenMenu,
  onClose,
  forceModal = false,
}: MarkdownMermaidBlockProps) {
  const { t } = useTranslation();
  const { preference: previewPreference } = useMediaPreviewOpenPreference();
  const reactId = useId();
  const renderId = `mmd-${reactId.replace(/[^a-zA-Z0-9]/g, '')}`;

  const [dark, setDark] = useState<boolean>(isDarkMode);
  const [svg, setSvg] = useState<string | null>(() => getCachedMermaidSvg(raw, isDarkMode(), renderId));
  const [error, setError] = useState<string | null>(null);
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [lightboxMode, setLightboxMode] = useState<'default' | 'modal' | null>(null);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const blockRef = useRef<HTMLDivElement>(null);

  const svgRef = useRef<string | null>(null);
  svgRef.current = svg;
  const rawRef = useRef(raw);
  rawRef.current = raw;
  const { copiedImage, copyAsImage, canAnnotate, openAnnotate, annotateNode } =
    useCopyAsImage(async () => {
      const current = svgRef.current;
      if (!current) throw new Error('no svg rendered');
      const blob = await svgToPngBlob(current, {
        background: resolveExportBackground(blockRef.current),
        fontFamily: window.getComputedStyle(blockRef.current ?? document.body).fontFamily,
      });
      return { blob, plainText: rawRef.current };
    });

  useEffect(() => {
    const observer = new MutationObserver(() => {
      const next = isDarkMode();
      setDark((prev) => (prev === next ? prev : next));
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    const trimmed = raw.trim();
    if (!trimmed) {
      setSvg(null);
      setError(null);
      return;
    }

    const cached = getCachedMermaidSvg(trimmed, dark, renderId);
    if (cached) {
      setSvg(cached);
      setError(null);
      return;
    }

    const render = (source: string) => renderMermaidDiagram(renderId, source, dark, () => cancelled);
    const runRender = async () => {
      try {
        let rendered: string | null;
        try {
          rendered = await render(trimmed);
        } catch (err) {
          if (cancelled) return;
          const repaired = repairMermaidSource(trimmed);
          if (repaired === trimmed) throw err;
          rendered = await render(repaired);
        }
        if (cancelled || rendered === null) return;
        rememberMermaidSvg(trimmed, dark, renderId, rendered);
        setSvg(rendered);
        setError(null);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    };

    if (streaming) {
      const timer = window.setTimeout(runRender, MERMAID_STREAM_DEBOUNCE_MS);
      return () => {
        cancelled = true;
        window.clearTimeout(timer);
      };
    }

    runRender();
    return () => {
      cancelled = true;
    };
  }, [raw, dark, renderId, streaming]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  async function handleCopySourceOnly() {
    try {
      await navigator.clipboard.writeText(raw);
      setCopied(true);
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1500);
    } catch {
      toast.error(t('chat.media.copyFailed'));
    }
  }

  const showSourceView = showSource || (svg == null && error != null);

  if (fullscreen && !svg && fullscreenFallback) return fullscreenFallback;

  if (fullscreen && svg)
    return (
      <>
        <MermaidLightbox
          svg={svg}
          source={raw}
          menu={fullscreenMenu}
          forceModal={forceModal}
          onClose={onClose ?? (() => {})}
          onAnnotate={canAnnotate ? openAnnotate : undefined}
        />
        {annotateNode}
      </>
    );

  return (
    <div ref={blockRef} className="group/diagram relative my-3">
      {showSourceView ? (
        <pre
          className={cn(
            'overflow-x-auto rounded-xl',
            'border border-[var(--msg-code-block-border)]',
            'bg-[var(--msg-code-block-bg)]',
            'p-4 font-mono text-[length:var(--app-code-font-size)] leading-[1.5]',
            'select-text',
          )}
        >
          <code className="language-mermaid">{raw}</code>
        </pre>
      ) : svg != null ? (
        <div
          data-chat-mermaid
          role="button"
          tabIndex={0}
          onClick={() => setLightboxMode('default')}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setMenuPos({ x: event.clientX, y: event.clientY });
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setLightboxMode('default');
            }
          }}
          aria-label={t('chat.mermaid.clickToZoom')}
          title={t('chat.mermaid.clickToZoom')}
          className={cn(
            'overflow-x-auto rounded-xl',
            'border border-[var(--msg-code-block-border)]',
            'bg-[var(--msg-code-block-bg)]',
            'p-4 flex justify-center cursor-zoom-in',
            '[&>svg]:!max-w-full [&>svg]:!max-h-[60vh] [&>svg]:!h-auto [&>svg]:!w-auto',
            '[&>svg.flowchart]:!max-h-[clamp(600px,72vh,840px)]',
          )}
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      ) : (
        <pre
          className={cn(
            'overflow-x-auto rounded-xl',
            'border border-[var(--msg-code-block-border)]',
            'bg-[var(--msg-code-block-bg)]',
            'p-4 font-mono text-[length:var(--app-code-font-size)] leading-[1.5]',
            'select-text opacity-60',
          )}
        >
          <code className="language-mermaid">{raw}</code>
        </pre>
      )}

      {error != null && svg == null ? (
        <div
          className={cn(
            'mt-1 px-3 py-1 text-12',
            'text-[var(--msg-blockquote-text)]',
          )}
          title={error}
        >
          {t('chat.mermaid.renderFailed')}
        </div>
      ) : null}

      <div
        data-chat-copy-exclude
        className={cn(
          'absolute right-2 top-2 flex rounded-full border border-[var(--msg-code-block-border)]',
          'bg-[var(--msg-code-block-bg)] p-0.5 opacity-0 transition-opacity duration-150',
          'group-hover/diagram:opacity-100 focus-within:opacity-100',
        )}
      >
        {svg != null && !showSourceView ? (
          <DiagramAction label={t('chat.mermaid.zoom')} onClick={() => setLightboxMode('modal')}>
            <Expand className="h-3.5 w-3.5" />
          </DiagramAction>
        ) : null}
        {svg != null && !showSourceView && canAnnotate ? (
          <DiagramAction label={t('chat.mermaid.annotate')} onClick={openAnnotate}>
            <Pen className="h-3.5 w-3.5" />
          </DiagramAction>
        ) : null}
        {svg != null ? (
          <DiagramAction
            label={showSourceView ? t('chat.mermaid.viewDiagram') : t('chat.mermaid.viewSource')}
            onClick={() => setShowSource((v) => !v)}
          >
            {showSourceView ? <Eye className="h-3.5 w-3.5" /> : <Code2 className="h-3.5 w-3.5" />}
          </DiagramAction>
        ) : null}
        <DiagramAction
          label={copied || copiedImage ? t('chat.mermaid.copied') : t('chat.mermaid.copy')}
          onClick={svg != null ? copyAsImage : handleCopySourceOnly}
        >
          {copied || copiedImage ? (
            <Check className="h-3.5 w-3.5" />
          ) : (
            <Copy className="h-3.5 w-3.5" />
          )}
        </DiagramAction>
      </div>

      {svg != null && !showSourceView ? (
        <DropdownMenu
          open={menuPos !== null}
          onOpenChange={(open) => {
            if (!open) setMenuPos(null);
          }}
        >
          <DropdownMenuFixedAnchor x={menuPos?.x ?? 0} y={menuPos?.y ?? 0} />
          <DropdownMenuContent align="start" sideOffset={2}>
            {previewPreference === 'sidebar' ? (
              <DropdownMenuItem
                onSelect={() => {
                  setMenuPos(null);
                  setLightboxMode('modal');
                }}
              >
                <Expand className="mr-2 h-4 w-4" />
                {t('chat.markdownRenderer.openInPopupPreview')}
              </DropdownMenuItem>
            ) : (
              <MediaSidebarAction
                menuItem
                kind="image"
                filename="Mermaid.png"
                resolveSrc={async () => {
                  const blob = await svgToPngBlob(svg, {
                    background: resolveExportBackground(blockRef.current),
                    fontFamily: window.getComputedStyle(blockRef.current ?? document.body).fontFamily,
                  });
                  return blobToDataUrl(blob);
                }}
                onOpened={() => setMenuPos(null)}
              />
            )}
            <DropdownMenuItem onClick={copyAsImage}>
              <Copy className="mr-2 h-4 w-4" />
              {t('chat.media.copyImage')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
      {lightboxMode !== null && svg != null ? (
        <MermaidLightbox
          svg={svg}
          source={raw}
          forceModal={forceModal || lightboxMode === 'modal'}
          onAnnotate={
            canAnnotate
              ? () => {
                  setLightboxMode(null);
                  openAnnotate();
                }
              : undefined
          }
          onClose={() => setLightboxMode(null)}
        />
      ) : null}
      {annotateNode}
    </div>
  );
});
