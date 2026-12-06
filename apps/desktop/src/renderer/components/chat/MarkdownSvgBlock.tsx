/**
 * MarkdownSvgBlock
 * ---------------------------------------------------------------------------
 * A ```svg fence in a reply. While the fence is still open (streaming) it is
 * plain source. Once closed, the SVG is converted into cindy-ui vector shapes
 * (maker-shared `svgToRichVector`) and drawn natively in theme colors through
 * the same renderer as the cindy-ui `svg` component — the model's markup is
 * never inserted into the page. What cannot be drawn shows as source; the
 * original image is always one click away in a static `<img>` viewer.
 */

import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Code2, Copy, Expand, Eye } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { svgSourceInfo, svgToRichVector } from '@cindy/maker-shared/svg-to-rich-vector';
import type { RichNode } from '@cindy/maker-shared/rich-answer';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { RichVectorSvg } from './RichVectorSvg';
import { SvgOriginalLightbox } from './SvgOriginalLightbox';

const FENCE_LINE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;

/**
 * Whether `raw` is the body of a ```svg fence that is still open at the end of a
 * streaming source. The Markdown parser closes an open fence at the end of input
 * (and streaming repair may add the closing line), so only the original text knows.
 */
export function isOpenTrailingSvgFence(source: string, raw: string): boolean {
  const body = openTrailingSvgFenceBody(source);
  return body !== null && body.trimEnd() === raw.trimEnd();
}

/** Body of the svg fence still open at the end of `source`, or null when there is none. */
export function openTrailingSvgFenceBody(source: string): string | null {
  if (!/svg/i.test(source)) return null;
  let open: { marker: string; svg: boolean; body: string[] } | null = null;
  for (const line of source.split(/\r?\n/)) {
    const m = FENCE_LINE.exec(line);
    if (!open) {
      if (m) open = { marker: m[1], svg: /^svg(?:\s|$)/i.test(m[2].trim()), body: [] };
      continue;
    }
    if (m && m[1][0] === open.marker[0] && m[1].length >= open.marker.length && /^[ \t]*$/.test(m[2])) {
      open = null;
      continue;
    }
    open.body.push(line);
  }
  return open?.svg ? open.body.join('\n') : null;
}

const toolbarButton = cn(
  'inline-flex h-7 w-7 items-center justify-center',
  'rounded-lg border border-[var(--msg-code-block-border)]',
  'bg-[var(--msg-code-block-bg)] text-[var(--msg-tool-text)]',
  'hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--msg-assistant-text)]',
);
const frame = cn('rounded-xl border border-[var(--msg-code-block-border)]', 'bg-[var(--msg-code-block-bg)]');

interface MarkdownSvgBlockProps {
  raw: string;
  /** The fence has not closed yet: show source only. */
  open?: boolean;
}

export const MarkdownSvgBlock = memo(function MarkdownSvgBlock({ raw, open = false }: MarkdownSvgBlockProps) {
  const { t } = useTranslation();
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const result = useMemo(() => (open ? null : svgToRichVector(raw)), [open, raw]);
  const info = useMemo(() => (open ? null : svgSourceInfo(raw)), [open, raw]);
  const node = useMemo<RichNode | null>(
    () =>
      result?.ok
        ? { id: 'svg-fence', kind: 'svg', props: { viewBox: result.viewBox, shapes: result.shapes }, children: [] }
        : null,
    [result],
  );

  useEffect(
    () => () => {
      if (copyTimerRef.current != null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  async function copySource() {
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

  const drawn = node != null && !showSource;
  // Small icons keep their own size instead of stretching across the reply.
  const intrinsicWidth = info?.width ?? Number(result?.ok ? result.viewBox.split(' ')[2] : 0);
  const label = result?.ok ? result.alt : undefined;

  return (
    <div data-chat-svg-block className="group relative my-3">
      {drawn ? (
        <div
          data-chat-svg-drawing
          role="button"
          tabIndex={0}
          onClick={() => setViewerOpen(true)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              setViewerOpen(true);
            }
          }}
          aria-label={t('chat.svg.viewOriginal')}
          className={cn(frame, 'flex cursor-zoom-in justify-center overflow-hidden p-4')}
        >
          <RichVectorSvg
            node={node}
            label={label}
            style={{
              maxWidth: intrinsicWidth > 0 ? `${Math.max(intrinsicWidth, 64)}px` : undefined,
              maxHeight: '60vh',
            }}
          />
        </div>
      ) : (
        <pre
          className={cn(
            frame,
            'overflow-x-auto p-4 font-mono text-[length:var(--app-code-font-size)] leading-[1.5] select-text',
          )}
        >
          <code className="language-svg">{raw}</code>
        </pre>
      )}

      {!open && result && !result.ok ? (
        <div className="mt-1 px-3 py-1 text-12 text-[var(--msg-blockquote-text)]">{t('chat.svg.unsupported')}</div>
      ) : drawn && result?.ok && result.lossy ? (
        <button
          type="button"
          data-chat-copy-exclude
          onClick={() => setViewerOpen(true)}
          className="mt-1 px-3 py-1 text-12 text-[var(--text-tertiary)] hover:text-[var(--text-secondary)]"
        >
          {t('chat.svg.lossyHint')}
        </button>
      ) : null}

      <div
        data-chat-copy-exclude
        className={cn(
          'absolute right-2 top-2 flex gap-1',
          'opacity-0 transition-opacity duration-150',
          'group-hover:opacity-100 focus-within:opacity-100',
        )}
      >
        {node != null ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setShowSource((value) => !value);
            }}
            aria-label={showSource ? t('chat.svg.viewImage') : t('chat.svg.viewSource')}
            title={showSource ? t('chat.svg.viewImage') : t('chat.svg.viewSource')}
            className={toolbarButton}
          >
            {showSource ? <Eye className="h-3.5 w-3.5" /> : <Code2 className="h-3.5 w-3.5" />}
          </button>
        ) : null}
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            void copySource();
          }}
          aria-label={copied ? t('chat.svg.copied') : t('chat.svg.copy')}
          title={copied ? t('chat.svg.copied') : t('chat.svg.copy')}
          className={toolbarButton}
        >
          {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
        </button>
        {!open ? (
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              setViewerOpen(true);
            }}
            aria-label={t('chat.svg.viewOriginal')}
            title={t('chat.svg.viewOriginal')}
            className={toolbarButton}
          >
            <Expand className="h-3.5 w-3.5" />
          </button>
        ) : null}
      </div>

      {viewerOpen ? (
        <SvgOriginalLightbox source={raw} title={label} onClose={() => setViewerOpen(false)} />
      ) : null}
    </div>
  );
});
