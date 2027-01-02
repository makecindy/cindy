import { useRef, type ReactNode } from 'react';
import { Check, Copy, Pen } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tip } from '@/components/ui/tooltip';
import { domToPngBlob, resolveExportBackground } from '@/lib/rasterizeToImage';
import { useCopyAsImage } from './useCopyAsImage';

interface CopyAsImageBlockProps {
  children: ReactNode;
  className?: string;
  contentClassName?: string;
  extractPlainText?: (node: HTMLElement) => string | undefined;
}

function originalCellText(cell: HTMLElement): string {
  const original = cell.getAttribute('data-cindy-original-cell');
  if (original !== null) return original;
  if (!cell.querySelector('[data-cindy-message-addition], .katex')) return cell.innerText ?? cell.textContent ?? '';
  const copy = cell.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('[data-cindy-message-addition]').forEach(node => node.remove());
  copy.querySelectorAll('.katex').forEach((node) => {
    const tex = node.querySelector('annotation[encoding="application/x-tex"]')?.textContent?.trim();
    if (tex) node.replaceWith(tex);
    else node.querySelectorAll('.katex-mathml').forEach(mathml => mathml.remove());
  });
  copy.querySelectorAll('br').forEach(node => node.replaceWith('\n'));
  copy.querySelectorAll('p, div, li, blockquote, pre, h1, h2, h3, h4, h5, h6').forEach((node) => {
    node.before('\n');
    node.after('\n');
  });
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
      const blob = await domToPngBlob(node, {
        background: resolveExportBackground(node),
      });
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
