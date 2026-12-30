import { useRef, type ReactNode } from 'react';
import { Check, Copy, Pen } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { domToPngBlob, resolveExportBackground } from '@/lib/rasterizeToImage';
import {
  SHARE_DEFERRED_IMAGE_SRC_ATTR,
  SHARE_PENDING_IMAGE_ATTR,
  buildShareStageMotionFreeze,
  revealPendingImages,
  stripCloneAnchors,
  stripInteractiveElements,
} from '@/lib/shareConversationImage';
import { useCopyAsImage } from './useCopyAsImage';

const PENDING_OR_DEFERRED_IMAGE_SELECTOR =
  `img[${SHARE_PENDING_IMAGE_ATTR}], img[${SHARE_DEFERRED_IMAGE_SRC_ATTR}]`;
const CLONE_IMAGE_LOAD_TIMEOUT_MS = 10_000;

async function waitForCloneImage(img: HTMLImageElement): Promise<void> {
  if (!img.getAttribute('src')) return;
  let timer: number | undefined;
  const withTimeout = (pending: Promise<void>) =>
    Promise.race([
      pending,
      new Promise<void>((resolve) => {
        timer = window.setTimeout(resolve, CLONE_IMAGE_LOAD_TIMEOUT_MS);
      }),
    ]).finally(() => {
      if (timer !== undefined) window.clearTimeout(timer);
    });

  if (typeof img.decode === 'function') {
    await withTimeout(img.decode().catch(() => undefined));
    return;
  }
  if (img.complete) return;
  await withTimeout(
    new Promise<void>((resolve) => {
      const done = () => {
        img.removeEventListener('load', done);
        img.removeEventListener('error', done);
        resolve();
      };
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
      if (img.complete) done();
    }),
  );
}

async function rasterizeCopyBlock(node: HTMLElement): Promise<Blob> {
  const background = resolveExportBackground(node);
  if (!node.querySelector(PENDING_OR_DEFERRED_IMAGE_SELECTOR)) {
    return domToPngBlob(node, { background });
  }

  const host = document.createElement('div');
  host.setAttribute('data-share-export-host', '');
  host.setAttribute('aria-hidden', 'true');
  host.style.position = 'fixed';
  host.style.left = '-99999px';
  host.style.top = '0';
  host.style.zIndex = '-1';
  host.style.pointerEvents = 'none';
  host.appendChild(buildShareStageMotionFreeze());

  const stage = document.createElement('div');
  stage.setAttribute('data-share-export', '');
  if (node.closest('.msg-markdown')) {
    stage.className = 'msg-markdown';
  }
  const computed = window.getComputedStyle(node);
  if (computed.color) stage.style.color = computed.color;
  if (computed.fontFamily) stage.style.fontFamily = computed.fontFamily;
  if (computed.fontSize) stage.style.fontSize = computed.fontSize;
  if (computed.lineHeight) stage.style.lineHeight = computed.lineHeight;
  if (computed.letterSpacing) stage.style.letterSpacing = computed.letterSpacing;
  if (computed.direction) stage.style.direction = computed.direction;
  const liveWidth = Math.max(node.clientWidth, node.scrollWidth);
  if (liveWidth > 0) {
    stage.style.width = `${liveWidth}px`;
  }

  const clone = node.cloneNode(true) as HTMLElement;
  stripInteractiveElements(clone);
  revealPendingImages(clone);
  stripCloneAnchors(clone);
  for (const img of clone.querySelectorAll('img')) {
    if (img.getAttribute('src')) img.setAttribute('loading', 'eager');
  }
  stage.appendChild(clone);
  host.appendChild(stage);

  try {
    document.body.appendChild(host);
    await Promise.all(Array.from(clone.querySelectorAll('img')).map(waitForCloneImage));
    if (clone.scrollWidth > clone.clientWidth) {
      clone.style.overflowX = 'visible';
      clone.style.width = 'max-content';
      clone.style.maxWidth = 'none';
    }
    return await domToPngBlob(clone, { background });
  } finally {
    host.remove();
  }
}

interface CopyAsImageBlockProps {
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  extractPlainText?: (node: HTMLElement) => string | undefined;
}

function originalCellText(cell: HTMLElement): string {
  const original = cell.getAttribute('data-cindy-original-cell');
  if (original !== null) return original;
  if (!cell.querySelector('[data-cindy-message-addition]')) return cell.innerText ?? cell.textContent ?? '';
  const copy = cell.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[data-cindy-message-addition]').forEach(node => node.remove());
  copy.querySelectorAll('br').forEach(node => node.replaceWith(' '));
  return copy.textContent ?? '';
}

export function tableToTsv(node: HTMLElement): string | undefined {
  const rows = Array.from(node.querySelectorAll('tr'));
  if (rows.length === 0) return undefined;
  return rows
    .map((row) =>
      Array.from(row.querySelectorAll('th, td'))
        .map((cell) => originalCellText(cell as HTMLElement).replace(/\s*[\t\n]\s*/g, ' ').trim())
        .join('\t'),
    )
    .join('\n');
}

export function mathBlockToLatex(node: HTMLElement): string | undefined {
  const tex = node
    .querySelector('annotation[encoding="application/x-tex"]')
    ?.textContent?.trim();
  return tex ? `$$\n${tex}\n$$` : undefined;
}

export function CopyAsImageBlock({
  children,
  className,
  contentClassName,
  extractPlainText,
}: CopyAsImageBlockProps) {
  const { t } = useTranslation();
  const contentRef = useRef<HTMLDivElement>(null);

  const { copiedImage, copyAsImage, canAnnotate, openAnnotate, annotateNode } =
    useCopyAsImage(async () => {
      const node = contentRef.current;
      if (!node) throw new Error('content not mounted');
      const blob = await rasterizeCopyBlock(node);
      return { blob, plainText: extractPlainText?.(node) };
    });

  const buttonBackdropClass = 'inline-flex rounded-full bg-[var(--surface-elevated)]';
  const buttonClass = 'w-7 px-0 text-[var(--msg-tool-text)] hover:text-[var(--msg-assistant-text)]';
  const copyLabel = copiedImage
    ? t('chat.markdownRenderer.blockCopied')
    : t('chat.markdownRenderer.copy');
  const annotateLabel = t('chat.markdownRenderer.annotateImage');

  return (
    <div className={cn('group relative', className)}>
      <div ref={contentRef} className={contentClassName}>
        {children}
      </div>
      <div
        data-chat-copy-exclude
        className={cn(
          'absolute right-2 top-2 flex gap-1 select-none',
          'opacity-0 transition-opacity duration-150',
          'group-hover:opacity-100 focus-within:opacity-100',
        )}
      >
        <span className={buttonBackdropClass}>
          <Tip text={copyLabel}>
            <Button
              variant="secondary"
              size="sm"
              onClick={copyAsImage}
              aria-label={copyLabel}
              className={buttonClass}
            >
              {copiedImage ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
            </Button>
          </Tip>
        </span>
        {canAnnotate ? (
          <span className={buttonBackdropClass}>
            <Tip text={annotateLabel}>
              <Button
                variant="secondary"
                size="sm"
                onClick={openAnnotate}
                aria-label={annotateLabel}
                className={buttonClass}
              >
                <Pen className="h-3.5 w-3.5" />
              </Button>
            </Tip>
          </span>
        ) : null}
      </div>
      {annotateNode}
    </div>
  );
}
