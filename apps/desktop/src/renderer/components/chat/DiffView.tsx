import { CHAT_COMPACT_CODE_CLASS } from './chatChrome';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import {
  DIFF_MAIN_THREAD_MAX_CHARS,
  DIFF_VIRTUALIZE_THRESHOLD,
  getDiffDetailsSync,
  requestDiffDetails,
  type DiffDetails,
  type DiffLine,
} from '@/lib/agent-actions/diffStats';

interface DiffViewProps {
  oldString: string;
  newString: string;
  analysis?: DiffDetails;
  contextLines?: number;
}

interface SkipMarker {
  type: 'skip';
  count: number;
  anchorIdx: number;
  truncated?: boolean;
}

type RenderRow = DiffLine | SkipMarker;

const DIFF_PRE_CLASS_NAME =
  cn('m-0 w-max min-w-full p-0', CHAT_COMPACT_CODE_CLASS);

function applyContextLimit(lines: DiffLine[], contextLines: number): RenderRow[] {
  if (lines.length === 0) return [];
  const keep = new Array(lines.length).fill(false);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].type !== 'ctx') {
      const lo = Math.max(0, i - contextLines);
      const hi = Math.min(lines.length - 1, i + contextLines);
      for (let j = lo; j <= hi; j += 1) keep[j] = true;
    }
  }
  const result: RenderRow[] = [];
  let skipStart = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (keep[i]) {
      if (skipStart >= 0) {
        result.push({ type: 'skip', count: i - skipStart, anchorIdx: skipStart });
        skipStart = -1;
      }
      result.push(lines[i]);
    } else if (skipStart < 0) {
      skipStart = i;
    }
  }
  if (skipStart >= 0) {
    result.push({ type: 'skip', count: lines.length - skipStart, anchorIdx: skipStart });
  }
  return result;
}

function DiffLineRow({ row, gutterWidth }: { row: DiffLine; gutterWidth: number }) {
  return (
    <div
      className={cn(
        'flex min-h-[20px]',
        row.type === 'del' && 'bg-[var(--diff-del-bg)]',
        row.type === 'add' && 'bg-[var(--diff-add-bg)]',
      )}
    >
      <span
        className="shrink-0 select-none px-2 text-right text-[var(--diff-line-num)]"
        style={{ minWidth: `${gutterWidth + 3}ch` }}
      >
        {row.lineNum}
      </span>
      <span
        className={cn(
          'shrink-0 w-4 select-none text-center',
          row.type === 'del' && 'text-[var(--diff-del-fg)]',
          row.type === 'add' && 'text-[var(--diff-add-fg)]',
        )}
      >
        {row.type === 'del' ? '-' : row.type === 'add' ? '+' : ' '}
      </span>
      <span
        className={cn(
          'flex-1 whitespace-pre pr-3',
          row.type === 'del' && 'text-[var(--diff-del-fg)]',
          row.type === 'add' && 'text-[var(--diff-add-fg)]',
        )}
      >
        {row.text}
      </span>
    </div>
  );
}

function SkipRow({
  row,
  gutterWidth,
  truncatedLabel,
}: {
  row: SkipMarker;
  gutterWidth: number;
  truncatedLabel: string;
}) {
  const { t } = useTranslation();
  return (
    <div
      className="flex min-h-[20px] select-none text-[var(--diff-line-num)]"
      data-diff-skip-count={row.count}
    >
      <span className="shrink-0 px-2 text-right" style={{ minWidth: `${gutterWidth + 3}ch` }} />
      <span className="shrink-0 w-4 text-center">⋯</span>
      <span className="flex-1 whitespace-pre pr-3 italic">
        {row.truncated ? truncatedLabel : t('chat.lightbox.diffUnchangedLines', { count: row.count })}
      </span>
    </div>
  );
}

function renderRow(row: RenderRow, gutterWidth: number, truncatedLabel: string) {
  return row.type === 'skip' ? (
    <SkipRow row={row} gutterWidth={gutterWidth} truncatedLabel={truncatedLabel} />
  ) : (
    <DiffLineRow row={row} gutterWidth={gutterWidth} />
  );
}

export function DiffView({ oldString, newString, analysis, contextLines }: DiffViewProps) {
  const { t } = useTranslation();
  const parentRef = useRef<HTMLDivElement | null>(null);
  const syncAnalysis = useMemo(() => {
    if (analysis) return analysis;
    if (oldString.length + newString.length > DIFF_MAIN_THREAD_MAX_CHARS) return null;
    return getDiffDetailsSync(oldString, newString);
  }, [analysis, oldString, newString]);
  const [resolvedAnalysis, setResolvedAnalysis] = useState<DiffDetails | null>(syncAnalysis);

  useEffect(() => {
    if (syncAnalysis) {
      setResolvedAnalysis((current) => (current === syncAnalysis ? current : syncAnalysis));
      return;
    }
    let active = true;
    setResolvedAnalysis(null);
    void requestDiffDetails(oldString, newString).then((details) => {
      if (active) setResolvedAnalysis(details);
    });
    return () => {
      active = false;
    };
  }, [newString, oldString, syncAnalysis]);

  const rows = useMemo<RenderRow[]>(() => {
    const all = resolvedAnalysis?.rows ?? [];
    const rendered = contextLines !== undefined ? applyContextLimit(all, contextLines) : all;
    if (!resolvedAnalysis?.truncated && !resolvedAnalysis?.rowsTruncated) return rendered;
    const omitted = Math.max(1, resolvedAnalysis.omittedRows ?? 1);
    return [
      ...rendered,
      {
        type: 'skip',
        count: omitted,
        anchorIdx: all.length,
        truncated: true,
      },
    ];
  }, [contextLines, resolvedAnalysis]);
  const maxLineNum = useMemo(() => {
    let max = 0;
    for (const row of rows) {
      if (row.type !== 'skip' && row.lineNum > max) max = row.lineNum;
    }
    return max;
  }, [rows]);
  const gutterWidth = String(maxLineNum).length || 1;
  const minWidthCh = useMemo(() => {
    let longest = 0;
    for (const row of rows) {
      if (row.type !== 'skip' && row.text.length > longest) longest = row.text.length;
    }
    return Math.max(1, longest + gutterWidth + 7);
  }, [gutterWidth, rows]);
  const virtualized = rows.length > DIFF_VIRTUALIZE_THRESHOLD;
  const truncatedLabel = t('chat.lightbox.diffPreviewTruncated');
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 20,
    overscan: 24,
    getItemKey: (index) => {
      const row = rows[index];
      return row.type === 'skip' ? `skip-${row.anchorIdx}` : `${row.type}-${row.lineNum}-${index}`;
    },
  });

  if (!resolvedAnalysis) {
    return (
      <div className="diff-hscroll overflow-x-auto rounded-xl border border-[var(--msg-tool-card-border)]">
        <div className="px-3 py-3 text-13 text-[var(--msg-tool-card-chevron)]">
          {t('chat.lightbox.diffPreviewLoading')}
        </div>
      </div>
    );
  }

  if (virtualized) {
    return (
      <div
        ref={parentRef}
        data-diff-virtualized="true"
        className="diff-hscroll select-text overflow-x-auto overflow-y-auto max-h-[60vh] rounded-xl border border-[var(--msg-tool-card-border)]"
      >
        <pre
          className={cn('relative', DIFF_PRE_CLASS_NAME)}
          style={{ height: virtualizer.getTotalSize(), minWidth: `${minWidthCh}ch` }}
        >
          {virtualizer.getVirtualItems().map((item) => (
            <div
              key={item.key}
              data-index={item.index}
              ref={virtualizer.measureElement}
              className="absolute left-0 top-0 w-full overflow-visible"
              style={{ transform: `translateY(${item.start}px)` }}
            >
              {renderRow(rows[item.index], gutterWidth, truncatedLabel)}
            </div>
          ))}
        </pre>
      </div>
    );
  }

  return (
    <div className="diff-hscroll select-text overflow-x-auto rounded-xl border border-[var(--msg-tool-card-border)]">
      <pre className={DIFF_PRE_CLASS_NAME}>
        {rows.map((row, index) => (
          <div
            key={
              row.type === 'skip' ? `skip-${row.anchorIdx}` : `${row.type}-${row.lineNum}-${index}`
            }
          >
            {renderRow(row, gutterWidth, truncatedLabel)}
          </div>
        ))}
      </pre>
    </div>
  );
}
