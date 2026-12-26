import { useMemo } from 'react';
import { cn } from '@/lib/utils';
import { classifyDiffLines, type DiffLineType } from '../markdown/diffLineClassification';

interface MarkdownDiffBlockProps {
  raw: string;
}

interface DiffLine {
  type: DiffLineType;
  text: string;
  lineNum: number;
}

export function parseDiffText(raw: string): DiffLine[] {
  const lines = raw.replace(/^\n+|\n+$/g, '').split('\n');
  return Array.from(classifyDiffLines(lines), ({ text: line, type, inHunk }, i) => ({
    type,
    text: inHunk ? line.replace(/^[ +-]/, '') : type === 'ctx' ? line : line.slice(1).replace(/^ /, ''),
    lineNum: i + 1,
  }));
}

export function MarkdownDiffBlock({ raw }: MarkdownDiffBlockProps) {
  const lines = useMemo(() => parseDiffText(raw), [raw]);

  const maxLineNum = lines.length > 0 ? lines[lines.length - 1].lineNum : 0;
  const gutterWidth = String(maxLineNum).length;

  return (
    <div
      className={cn(
        'diff-hscroll my-3 overflow-x-auto rounded-xl',
        'border border-[var(--msg-code-block-border)]',
        'bg-[var(--msg-code-block-bg)]',
      )}
    >
      <pre className="m-0 w-max min-w-full p-0 text-[length:calc(var(--app-code-font-size)_-_1px)] leading-[1.5] font-mono">
        {lines.map((line, i) => (
          <div
            key={`${line.type}-${line.lineNum}-${i}`}
            className={cn(
              'flex min-h-[20px]',
              line.type === 'del' && 'bg-[var(--diff-del-bg)]',
              line.type === 'add' && 'bg-[var(--diff-add-bg)]',
            )}
          >
            <span
              className="shrink-0 select-none px-2 text-right text-[var(--diff-line-num)]"
              style={{ minWidth: `${gutterWidth + 3}ch` }}
            >
              {line.lineNum}
            </span>
            <span
              className={cn(
                'shrink-0 w-4 select-none text-center',
                line.type === 'del' && 'text-[var(--diff-del-fg)]',
                line.type === 'add' && 'text-[var(--diff-add-fg)]',
              )}
            >
              {line.type === 'del' ? '-' : line.type === 'add' ? '+' : ' '}
            </span>
            <span
              className={cn(
                'flex-1 whitespace-pre pr-3',
                line.type === 'del' && 'text-[var(--diff-del-fg)]',
                line.type === 'add' && 'text-[var(--diff-add-fg)]',
              )}
            >
              {line.text}
            </span>
          </div>
        ))}
      </pre>
    </div>
  );
}
