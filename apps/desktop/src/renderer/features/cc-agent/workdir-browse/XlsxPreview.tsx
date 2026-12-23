import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import { createLogger } from '@/lib/logger';
import type { SpreadsheetPreviewData } from '../../../../shared/spreadsheetPreview';

import { useDelayedFlag } from './hooks/useDelayedFlag';
import { joinPath } from './lib/fileMeta';
import { OpenInSystemActions } from './OpenInSystemActions';
import { SpreadsheetTable } from './SpreadsheetTable';
import { UnrenderablePlaceholder } from './UnrenderablePlaceholder';

const log = createLogger('XlsxPreview');
const MAX_CACHED_SHEETS = 4;

export interface XlsxPreviewProps {
  workdir: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  visible?: boolean;
  remote?: boolean;
  localCopyPath?: string | null;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; data: SpreadsheetPreviewData; switchingSheet: boolean; failed?: boolean }
  | { kind: 'error' };

export function XlsxPreview({
  workdir,
  relPath,
  size,
  mtimeMs,
  visible = true,
  remote = false,
  localCopyPath = null,
}: XlsxPreviewProps) {
  const { t } = useTranslation();
  const absPath = joinPath(workdir, relPath);
  const fileKey = `${absPath}\0${size}\0${mtimeMs}`;

  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const sheetCacheRef = useRef<{
    key: string;
    selectedSheet: number;
    failed?: boolean;
    sheets: Map<number, SpreadsheetPreviewData>;
  }>({
    key: fileKey,
    selectedSheet: 0,
    sheets: new Map(),
  });
  const requestIdRef = useRef(0);
  const readingRef = useRef(false);
  const pendingReadRef = useRef<(() => Promise<void>) | null>(null);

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
      if (!visible) return;
      if (sheetCacheRef.current.key !== fileKey) {
        sheetCacheRef.current = { key: fileKey, selectedSheet: 0, sheets: new Map() };
      }
      sheetCacheRef.current.selectedSheet = sheetIndex;
      sheetCacheRef.current.failed = false;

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
          log.warn('readSpreadsheetPreview failed', {
            relPath,
            sheetIndex,
            error: err instanceof Error ? err.message : String(err),
          });
          const hasLoadedSheet = sheetCacheRef.current.sheets.size > 0;
          sheetCacheRef.current.failed = hasLoadedSheet;
          setState((prev) => {
            if (!hasLoadedSheet || prev.kind !== 'ready') return { kind: 'error' };
            const { sheetNames } = prev.data;
            return {
              kind: 'ready',
              data: {
                sheetNames,
                sheetIndex,
                sheetName: sheetNames[sheetIndex] ?? '',
                rows: [],
                totalRows: 0,
                totalColumns: 0,
                truncatedRows: false,
                truncatedColumns: false,
              },
              switchingSheet: false,
              failed: true,
            };
          });
        }
      };
      void drainReads();
    },
    [absPath, drainReads, fileKey, relPath, visible],
  );

  useLayoutEffect(() => {
    if (!visible) return;
    const sameFile = sheetCacheRef.current.key === fileKey;
    if (!sameFile || !sheetCacheRef.current.failed) {
      loadSheet(sameFile ? sheetCacheRef.current.selectedSheet : 0, !sameFile);
    }
    return () => {
      requestIdRef.current += 1;
      pendingReadRef.current = null;
    };
  }, [fileKey, loadSheet, visible]);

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

  const failedActions = !state.failed || state.switchingSheet ? null : localCopyPath ? (
    <OpenInSystemActions absPath={localCopyPath} fileName={relPath} systemPreview={false} />
  ) : !remote ? (
    <OpenInSystemActions absPath={absPath} fileName={relPath} />
  ) : null;

  return (
    <SpreadsheetTable
      rows={state.data.rows}
      totalRows={state.data.totalRows}
      totalColumns={state.data.totalColumns}
      truncatedRows={state.data.truncatedRows}
      truncatedColumns={state.data.truncatedColumns}
      headerMode="letters"
      visible={visible}
      toolbarLeft={failedActions}
      sheetNames={state.data.sheetNames}
      activeSheetIndex={state.data.sheetIndex}
      onSelectSheet={handleSelectSheet}
      sheetLoading={state.switchingSheet}
      emptyMessage={state.failed ? t('rightSidebar.review.richPreview.loadFailed') : undefined}
    />
  );
}
