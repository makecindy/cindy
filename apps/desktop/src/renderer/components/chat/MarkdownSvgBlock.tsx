import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Code2, Copy, Expand, Eye } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { svgSourceInfo, svgToRichVector } from '@cindy/maker-shared/svg-to-rich-vector';
import type { RichNode } from '@cindy/maker-shared/rich-answer';
import remarkParse from 'remark-parse';
import { unified, type Processor } from 'unified';
import { visit } from 'unist-util-visit';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { cindyLight } from '@/themes/builtin/cindy-light';
import { useIsDarkMode } from '../markdown/useIsDarkMode';
import { RichVectorSvg } from './RichVectorSvg';
import { SvgOriginalLightbox } from './SvgOriginalLightbox';

const openedFences = new WeakSet<object>();
const closedFences = new WeakSet<object>();
let fenceParser: ReturnType<typeof createFenceParser> | undefined;

function trackFenceClosing(this: Processor) {
  const data = this.data();
  (data.fromMarkdownExtensions ??= []).push({
    enter: {
      codeFencedFence() {
        for (let index = this.stack.length - 1; index >= 0; index--) {
          const node = this.stack[index];
          if (node.type !== 'code') continue;
          if (openedFences.has(node)) closedFences.add(node);
          else openedFences.add(node);
          return;
        }
      },
    },
  });
}

function createFenceParser() {
  return unified().use(remarkParse).use(trackFenceClosing);
}

export function unclosedSvgFenceBodies(source: string): string[] {
  if (!/svg/i.test(source) || (!source.includes('```') && !source.includes('~~~'))) return [];
  const open: string[] = [];
  const complete = new Set<string>();
  visit((fenceParser ??= createFenceParser()).parse(source), 'code', (node) => {
    if (node.lang?.toLowerCase() !== 'svg') return;
    if (closedFences.has(node)) complete.add(node.value.trimEnd());
    else open.push(node.value);
  });
  return open.filter((body) => !complete.has(body.trimEnd()));
}

const toolbarButton = cn(
  'inline-flex h-7 w-7 items-center justify-center',
  'rounded-lg border border-[var(--msg-code-block-border)]',
  'bg-[var(--msg-code-block-bg)] text-[var(--msg-tool-text)]',
  'hover:bg-[var(--cmd-palette-item-hover)] hover:text-[var(--msg-assistant-text)]',
);
export const SVG_LIGHT_CANVAS = cindyLight.colors['surface-elevated'];

const frame = cn('rounded-xl border border-[var(--msg-code-block-border)]', 'bg-[var(--msg-code-block-bg)]');

interface MarkdownSvgBlockProps {
  raw: string;
  open?: boolean;
}

export const MarkdownSvgBlock = memo(function MarkdownSvgBlock({ raw, open = false }: MarkdownSvgBlockProps) {
  const { t } = useTranslation();
  const [showSource, setShowSource] = useState(false);
  const [copied, setCopied] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const isDark = useIsDarkMode();
  const result = useMemo(
    () => (open ? null : svgToRichVector(raw, { colorScheme: isDark ? 'dark' : 'light' })),
    [open, raw, isDark],
  );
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
  const intrinsicWidth = info?.width ?? Number(result?.ok ? result.viewBox.split(' ')[2] : 0);
  const label = result?.ok ? result.alt : undefined;
  const canvas = drawn && result?.ok && !result.themed && isDark ? SVG_LIGHT_CANVAS : undefined;
  const maxWidth = intrinsicWidth > 0 ? Math.max(intrinsicWidth, 64) : undefined;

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
          {canvas ? (
            <div
              data-svg-canvas="light"
              className="w-full rounded-xl border border-[var(--msg-tool-card-border)] p-3"
              style={{ backgroundColor: canvas, maxWidth: maxWidth ? `${maxWidth + 26}px` : undefined }}
            >
              <RichVectorSvg node={node} label={label} rawColors style={{ maxHeight: '60vh' }} />
            </div>
          ) : (
            <RichVectorSvg
              node={node}
              label={label}
              rawColors
              style={{ maxWidth: maxWidth ? `${maxWidth}px` : undefined, maxHeight: '60vh' }}
            />
          )}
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
          'opacity-0 transition-opacity duration-[var(--motion-fast)]',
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
