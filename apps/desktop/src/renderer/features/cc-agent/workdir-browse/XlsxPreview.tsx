/**
 * XlsxPreview — read-only `.xlsx` preview inside FileBodyView / FileLightbox.
 *
 * Delegates parsing to main process (`readSpreadsheetPreview` IPC) where ZIP-bomb
 * checks and `exceljs` execute inside a resource-bounded worker thread. Caches
 * already-loaded sheets per `(absPath, size, mtimeMs)` so switching back and forth
 * between worksheets is instant. Falls back to `UnrenderablePlaceholder` if the
 * file is corrupt, encrypted, or exceeds safety limits so the user always retains
 * system-open access.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import { createLogger } from '@/lib/logger';
import type { SpreadsheetPreviewData } from '../../../../shared/spreadsheetPreview';

import { useDelayedFlag } from './hooks/useDelayedFlag';
import { joinPath } from './lib/fileMeta';
import { SpreadsheetTable } from './SpreadsheetTable';
import { UnrenderablePlaceholder } from './UnrenderablePlaceholder';

const log = createLogger('XlsxPreview');
const MAX_CACHED_SHEETS = 4;

export interface XlsxPreviewProps {
  workdir: string;
  /** workdir-relative POSIX path */
  relPath: string;
  size: number;
  mtimeMs: number;
  remote?: boolean;
  localCopyPath?: string | null;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; data: SpreadsheetPreviewData; switchingSheet: boolean }
  | { kind: 'error' };

export function XlsxPreview({
  workdir,
  relPath,
  size,
  mtimeMs,
  remote = false,
  localCopyPath = null,
}: XlsxPreviewProps) {
  const { t } = useTranslation();
  const absPath = joinPath(workdir, relPath);
  const fileKey = `${absPath}\0${size}\0${mtimeMs}`;

  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const sheetCacheRef = useRef<{ key: string; sheets: Map<number, SpreadsheetPreviewData> }>({
    key: fileKey,
    sheets: new Map(),
  });
  const requestIdRef = useRef(0);
  const readingRef = useRef(false);
  const pendingReadRef = useRef<(() => Promise<void>) | null>(null);

  // A preview owns at most one in-flight read and one replaceable selection.
  const drainReads = useCallback(async () => {
    if (readingRef.current) return;
    readingRef.current = true;
    try {
      while (pendingReadRef.current) {
        const read = pendingReadRef.current;
        pendingReadRef.current = null;
        await read();
      }
    } finally {
      readingRef.current = false;
    }
  }, []);

  const showInitialSpinner = useDelayedFlag(state.kind === 'loading');

  const loadSheet = useCallback(
    (sheetIndex: number, isInitial: boolean) => {
      if (sheetCacheRef.current.key !== fileKey) {
        sheetCacheRef.current = { key: fileKey, sheets: new Map() };
      }

      // Cached selections also supersede any worksheet request still in flight.
      const reqId = ++requestIdRef.current;
      pendingReadRef.current = null;
      const cached = sheetCacheRef.current.sheets.get(sheetIndex);
      if (cached) {
        setState({ kind: 'ready', data: cached, switchingSheet: false });
        return;
      }

      if (isInitial) {
        setState({ kind: 'loading' });
      } else {
        setState((prev) =>
          prev.kind === 'ready' ? { ...prev, switchingSheet: true } : { kind: 'loading' },
        );
      }

      const api = window.electronAPI?.readSpreadsheetPreview;
      if (typeof api !== 'function') {
        setState({ kind: 'error' });
        return;
      }

      pendingReadRef.current = async () => {
        try {
          const data = await api({ filePath: absPath, sheetIndex });
          if (requestIdRef.current !== reqId) return;
          const sheets = sheetCacheRef.current.sheets;
          if (!sheets.has(data.sheetIndex) && sheets.size >= MAX_CACHED_SHEETS) {
            const oldest = sheets.keys().next();
            if (!oldest.done) sheets.delete(oldest.value);
          }
          sheets.set(data.sheetIndex, data);
          setState({ kind: 'ready', data, switchingSheet: false });
        } catch (err: unknown) {
          if (requestIdRef.current !== reqId) return;
          log.warn('readSpreadsheetPreview failed, falling back to placeholder', {
            relPath,
            sheetIndex,
            error: err instanceof Error ? err.message : String(err),
          });
          setState({ kind: 'error' });
        }
      };
      void drainReads();
    },
    [absPath, drainReads, fileKey, relPath],
  );

  useEffect(() => {
    sheetCacheRef.current = { key: fileKey, sheets: new Map() };
    loadSheet(0, true);
    return () => {
      requestIdRef.current += 1;
      pendingReadRef.current = null;
    };
  }, [fileKey, loadSheet]);

  const handleSelectSheet = useCallback(
    (nextIndex: number) => {
      loadSheet(nextIndex, false);
    },
    [loadSheet],
  );

  if (state.kind === 'error') {
    return (
      <UnrenderablePlaceholder
        workdir={workdir}
        relPath={relPath}
        size={size}
        mtimeMs={mtimeMs}
        remote={remote}
        localCopyPath={localCopyPath}
      />
    );
  }

  if (state.kind === 'loading') {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 text-13 text-[var(--text-secondary)]">
        {showInitialSpinner ? (
          <>
            <Spinner size={16} className="text-[var(--text-tertiary)]" />
            <span>{t('ccAgent.workdirBrowse.fileBody.spreadsheet.loading')}</span>
          </>
        ) : null}
      </div>
    );
  }

  return (
    <SpreadsheetTable
      rows={state.data.rows}
      totalRows={state.data.totalRows}
      totalColumns={state.data.totalColumns}
      truncatedRows={state.data.truncatedRows}
      truncatedColumns={state.data.truncatedColumns}
      headerMode="letters"
      sheetNames={state.data.sheetNames}
      activeSheetIndex={state.data.sheetIndex}
      onSelectSheet={handleSelectSheet}
      sheetLoading={state.switchingSheet}
    />
  );
}
