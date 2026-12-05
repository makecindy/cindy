/**
 * SpreadsheetTable — shared read-only tabular viewer for CSV / TSV and XLSX files.
 *
 * Visual rules (DESIGN.md):
 *   - Strictly semantic tokens (`--surface`, `--surface-elevated`, `--surface-hover`,
 *     `--surface-chip`, `--border-default`, `--text-primary/secondary/tertiary`,
 *     `--focus-ring`) so Light, Dark, and every built-in / imported theme stay legible.
 *   - Hairline 1px grid (`border-separate border-spacing-0`) keeps sticky headers and
 *     row numbers crisp while scrolling both axes.
 *   - Tabular numerals (`tabular-nums`) with right-alignment for plain numeric values.
 *   - Virtualizes vertical rows via `@tanstack/react-virtual` above 200 rows.
 */

import { useMemo, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { observeElementRect, useVirtualizer } from '@tanstack/react-virtual';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import { cn } from '@/lib/utils';

const VIRTUALIZE_ROW_THRESHOLD = 200;
const ESTIMATED_ROW_HEIGHT = 30;
const NUMERIC_CELL_RE = /^-?(?:0(?:\.\d+)?|[1-9]\d{0,2}(?:,\d{3})*(?:\.\d+)?|[1-9]\d*(?:\.\d+)?)%?$/;

export function columnIndexToLabel(index: number): string {
  let n = index + 1;
  let label = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    label = String.fromCharCode(65 + rem) + label;
    n = Math.floor((n - 1) / 26);
  }
  return label;
}

export function isNumericCellValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 32) return false;
  return NUMERIC_CELL_RE.test(trimmed);
}

export interface SpreadsheetTableProps {
  rows: readonly (readonly string[])[];
  totalRows: number;
  totalColumns: number;
  truncatedRows?: boolean;
  truncatedColumns?: boolean;
  /**
   * 'first-row' — row 0 is the sticky table header (CSV / TSV).
   * 'letters'   — sticky Excel-style A / B / C column headers, rows numbered from 1 (XLSX).
   */
  headerMode: 'first-row' | 'letters';
  /** Retain virtual row geometry while a mounted sidebar tab is hidden. */
  visible?: boolean;
  /** Optional top-left toolbar control (e.g. CSV Table / Source SegmentedControl). */
  toolbarLeft?: ReactNode;
  /** Optional bottom worksheet tabs (XLSX workbooks). */
  sheetNames?: readonly string[];
  activeSheetIndex?: number;
  onSelectSheet?: (index: number) => void;
  /** Subtle loading indicator while switching sheets without hiding the sheet tab strip. */
  sheetLoading?: boolean;
  /** Override for empty table message. */
  emptyMessage?: string;
  /** Marks the scrollable viewport as a Lightbox DOM search root when inside TextLightbox. */
  searchRoot?: boolean;
}

export function SpreadsheetTable({
  rows,
  totalRows,
  totalColumns,
  truncatedRows = false,
  truncatedColumns = false,
  headerMode,
  visible = true,
  toolbarLeft,
  sheetNames,
  activeSheetIndex = 0,
  onSelectSheet,
  sheetLoading = false,
  emptyMessage,
  searchRoot = false,
}: SpreadsheetTableProps) {
  const { t } = useTranslation();
  const scrollRef = useRef<HTMLDivElement>(null);
  const tabButtonsRef = useRef<Map<number, HTMLButtonElement>>(new Map());

  const columnCount = useMemo(() => {
    let max = 0;
    for (const row of rows) {
      if (row.length > max) max = row.length;
    }
    return max;
  }, [rows]);

  const headerCells = useMemo(() => {
    if (columnCount === 0) return [];
    if (headerMode === 'first-row') {
      const firstRow = rows[0] ?? [];
      return Array.from({ length: columnCount }, (_, colIndex) => firstRow[colIndex] ?? '');
    }
    return Array.from({ length: columnCount }, (_, colIndex) => columnIndexToLabel(colIndex));
  }, [columnCount, headerMode, rows]);

  const bodyRows = useMemo(
    () => (headerMode === 'first-row' ? rows.slice(1) : rows),
    [headerMode, rows],
  );

  const shouldVirtualize = bodyRows.length > VIRTUALIZE_ROW_THRESHOLD;
  const virtualizer = useVirtualizer({
    count: shouldVirtualize ? bodyRows.length : 0,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    overscan: 20,
    enabled: shouldVirtualize,
    useCachedMeasurements: !visible,
    // display:none is not a change to the logical viewport. Keep the last
    // measured window so the browser can restore the same scroll offset.
    observeElementRect: (instance, onChange) =>
      observeElementRect(instance, (rect) => {
        if (rect.height > 0) onChange(rect);
      }),
  });

  const virtualItems = shouldVirtualize ? virtualizer.getVirtualItems() : [];
  const topSpacerHeight =
    shouldVirtualize && virtualItems.length > 0 ? (virtualItems[0]?.start ?? 0) : 0;
  const bottomSpacerHeight =
    shouldVirtualize && virtualItems.length > 0
      ? Math.max(
          0,
          virtualizer.getTotalSize() - (virtualItems[virtualItems.length - 1]?.end ?? 0),
        )
      : 0;

  const hasSheetBar = Boolean(sheetNames && sheetNames.length > 0);
  const dimensionsText =
    totalRows > 0 || totalColumns > 0
      ? t('ccAgent.workdirBrowse.fileBody.spreadsheet.dimensions', {
          rows: totalRows.toLocaleString(),
          cols: totalColumns.toLocaleString(),
        })
      : null;

  const truncationText = useMemo(() => {
    if (!truncatedRows && !truncatedColumns) return null;
    if (truncatedRows && truncatedColumns) {
      return t('ccAgent.workdirBrowse.fileBody.spreadsheet.truncatedNotice', {
        shownRows: rows.length.toLocaleString(),
        shownCols: columnCount.toLocaleString(),
        totalRows: totalRows.toLocaleString(),
        totalCols: totalColumns.toLocaleString(),
      });
    }
    if (truncatedRows) {
      return t('ccAgent.workdirBrowse.fileBody.spreadsheet.truncatedRowsNotice', {
        shownRows: rows.length.toLocaleString(),
        totalRows: totalRows.toLocaleString(),
      });
    }
    return t('ccAgent.workdirBrowse.fileBody.spreadsheet.truncatedColsNotice', {
      shownCols: columnCount.toLocaleString(),
      totalCols: totalColumns.toLocaleString(),
    });
  }, [columnCount, rows.length, t, totalColumns, totalRows, truncatedColumns, truncatedRows]);

  const handleSheetKeyDown = (event: KeyboardEvent<HTMLButtonElement>, currentIndex: number) => {
    if (!sheetNames || sheetNames.length <= 1 || !onSelectSheet) return;
    let nextIndex: number | null = null;
    switch (event.key) {
      case 'ArrowRight':
        nextIndex = (currentIndex + 1) % sheetNames.length;
        break;
      case 'ArrowLeft':
        nextIndex = (currentIndex - 1 + sheetNames.length) % sheetNames.length;
        break;
      case 'Home':
        nextIndex = 0;
        break;
      case 'End':
        nextIndex = sheetNames.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    tabButtonsRef.current.get(nextIndex)?.focus();
    if (sheetLoading || nextIndex !== activeSheetIndex) onSelectSheet(nextIndex);
  };

  const renderRow = (row: readonly string[], bodyIndex: number, key: number) => {
    const displayRowNumber = headerMode === 'first-row' ? bodyIndex + 2 : bodyIndex + 1;
    return (
      <tr
        key={key}
        data-index={shouldVirtualize ? bodyIndex : undefined}
        ref={shouldVirtualize ? virtualizer.measureElement : undefined}
        className="hover:bg-[var(--surface-hover)]"
      >
        <th
          scope="row"
          className={cn(
            'sticky left-0 z-raised w-10 min-w-[40px] select-none align-top',
            'border-b border-r border-[var(--border-default)] bg-[var(--surface-elevated)]',
            'px-2 py-1.5 text-right text-11 font-normal tabular-nums text-[var(--text-tertiary)]',
          )}
        >
          {displayRowNumber}
        </th>
        {Array.from({ length: columnCount }, (_, colIndex) => {
          const value = row[colIndex] ?? '';
          const numeric = isNumericCellValue(value);
          return (
            <td
              key={colIndex}
              className={cn(
                'min-w-[80px] max-w-[320px] select-text align-top',
                'border-b border-r border-[var(--border-default)] last:border-r-0',
                'px-3 py-1.5 text-12 leading-[1.45] text-[var(--text-primary)]',
                'whitespace-pre-wrap break-words tabular-nums',
                numeric && 'text-right',
              )}
            >
              {value}
            </td>
          );
        })}
      </tr>
    );
  };

  const isEmpty = rows.length === 0 || columnCount === 0;

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col bg-[var(--surface)] text-[var(--text-primary)]">
      {toolbarLeft ? (
        <div
          className={cn(
            'flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-default)]',
            'bg-[var(--surface)] px-4 py-1.5',
          )}
        >
          <div className="flex min-w-0 items-center gap-2">{toolbarLeft}</div>
          {dimensionsText && !hasSheetBar ? (
            <span className="shrink-0 select-none text-11 tabular-nums text-[var(--text-tertiary)]">
              {dimensionsText}
            </span>
          ) : null}
        </div>
      ) : null}

      {truncationText ? (
        <div
          role="status"
          className={cn(
            'shrink-0 border-b border-[var(--border-default)] bg-[var(--surface-chip)]',
            'px-4 py-1.5 text-12 text-[var(--text-secondary)]',
          )}
        >
          {truncationText}
        </div>
      ) : null}

      <div
        ref={scrollRef}
        data-text-lightbox-search-root={searchRoot ? '' : undefined}
        className={cn(
          'relative isolate min-h-0 flex-1 overflow-auto',
          shouldVirtualize && '[overflow-anchor:none]',
        )}
      >
        {sheetLoading ? (
          <div className="flex h-full min-h-[120px] w-full items-center justify-center">
            <Spinner size={16} className="text-[var(--text-tertiary)]" />
          </div>
        ) : isEmpty ? (
          <div className="flex h-full min-h-[120px] w-full items-center justify-center px-6 text-13 text-[var(--text-secondary)]">
            {emptyMessage ??
              t(
                headerMode === 'letters'
                  ? 'ccAgent.workdirBrowse.fileBody.spreadsheet.emptySheet'
                  : 'ccAgent.workdirBrowse.fileBody.spreadsheet.emptyFile',
              )}
          </div>
        ) : (
          <table className="w-max min-w-full border-separate border-spacing-0 text-left text-12 leading-[1.45]">
            <thead>
              <tr>
                <th
                  scope="col"
                  className={cn(
                    'sticky left-0 top-0 z-page-float w-10 min-w-[40px] select-none',
                    'border-b border-r border-[var(--border-default)] bg-[var(--surface-elevated)]',
                    'px-2 py-1.5 text-right text-11 font-medium tabular-nums text-[var(--text-tertiary)]',
                  )}
                >
                  {headerMode === 'first-row' ? '1' : ''}
                </th>
                {headerCells.map((label, colIndex) => (
                  <th
                    key={colIndex}
                    scope="col"
                    className={cn(
                      'sticky top-0 z-raised min-w-[80px] max-w-[320px]',
                      'border-b border-r border-[var(--border-default)] last:border-r-0',
                      'bg-[var(--surface-elevated)] px-3 py-1.5 font-medium',
                      headerMode === 'letters'
                        ? 'select-none text-center text-11 text-[var(--text-tertiary)]'
                        : 'select-text whitespace-pre-wrap break-words text-12 text-[var(--text-primary)]',
                    )}
                  >
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shouldVirtualize ? (
                <>
                  {topSpacerHeight > 0 ? (
                    <tr aria-hidden="true">
                      <td colSpan={columnCount + 1} style={{ height: topSpacerHeight, padding: 0 }} />
                    </tr>
                  ) : null}
                  {virtualItems.map((item) => {
                    const row = bodyRows[item.index];
                    return row ? renderRow(row, item.index, item.index) : null;
                  })}
                  {bottomSpacerHeight > 0 ? (
                    <tr aria-hidden="true">
                      <td colSpan={columnCount + 1} style={{ height: bottomSpacerHeight, padding: 0 }} />
                    </tr>
                  ) : null}
                </>
              ) : (
                bodyRows.map((row, idx) => renderRow(row, idx, idx))
              )}
            </tbody>
          </table>
        )}
      </div>

      {hasSheetBar ? (
        <div
          className={cn(
            'flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border-default)]',
            'bg-[var(--surface)] px-2 py-1',
          )}
        >
          <div
            role="tablist"
            aria-label={t('ccAgent.workdirBrowse.fileBody.spreadsheet.sheetListAria')}
            className="flex min-w-0 flex-1 flex-nowrap items-stretch gap-0.5 overflow-x-auto"
          >
            {sheetNames!.map((sheetName, index) => {
              const selected = index === activeSheetIndex;
              return (
                <button
                  key={`${sheetName}-${index}`}
                  ref={(el) => {
                    if (el) tabButtonsRef.current.set(index, el);
                    else tabButtonsRef.current.delete(index);
                  }}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => {
                    if (sheetLoading || index !== activeSheetIndex) onSelectSheet?.(index);
                  }}
                  onKeyDown={(e) => handleSheetKeyDown(e, index)}
                  className={cn(
                    'inline-flex h-8 shrink-0 select-none items-center whitespace-nowrap rounded-full border px-3',
                    'text-12 font-medium transition-colors duration-[var(--motion-fast)]',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
                    selected
                      ? 'border-[var(--border-default)] bg-[var(--surface-chip)] text-[var(--text-primary)]'
                      : 'border-transparent text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
                  )}
                >
                  {sheetName}
                </button>
              );
            })}
          </div>
          {dimensionsText ? (
            <span className="shrink-0 select-none pr-1.5 text-11 tabular-nums text-[var(--text-tertiary)]">
              {dimensionsText}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
