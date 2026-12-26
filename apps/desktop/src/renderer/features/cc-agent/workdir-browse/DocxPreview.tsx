import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import { createLogger } from '@/lib/logger';
import { cn } from '@/lib/utils';
import type { DocxPreviewBlock, DocxPreviewData } from '../../../../shared/docxPreview';

import { useDelayedFlag } from './hooks/useDelayedFlag';
import { joinPath } from './lib/fileMeta';
import { UnrenderablePlaceholder } from './UnrenderablePlaceholder';

const log = createLogger('DocxPreview');

export interface DocxPreviewProps {
  workdir: string;
  relPath: string;
  size: number;
  mtimeMs: number;
  visible?: boolean;
  remote?: boolean;
  invalidDocumentFallback?: ReactNode;
  localCopyPath?: string | null;
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'ready'; key: string; data: DocxPreviewData }
  | { kind: 'error'; key: string; invalidDocument?: boolean };

const HEADING_CLASS: Record<number, string> = {
  1: 'text-20 font-semibold',
  2: 'text-16 font-semibold',
  3: 'text-14 font-semibold',
  4: 'text-13 font-semibold',
  5: 'text-13 font-semibold',
  6: 'text-13 font-semibold',
};

function renderTable(block: Extract<DocxPreviewBlock, { kind: 'table' }>): ReactNode {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-12">
        <tbody>
          {block.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => (
                <td
                  key={cellIndex}
                  className={cn(
                    'border border-[var(--border-default)] px-2.5 py-1.5 text-left align-top whitespace-pre-wrap break-words',
                    'text-[var(--text-primary)]',
                    rowIndex === 0 && 'bg-[var(--surface-chip)] font-medium',
                  )}
                >
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function renderBlocks(blocks: readonly DocxPreviewBlock[]): ReactNode[] {
  const nodes: ReactNode[] = [];
  let index = 0;
  while (index < blocks.length) {
    const block = blocks[index];
    if (block.kind === 'listItem') {
      const ordered = block.ordered;
      const items: Extract<DocxPreviewBlock, { kind: 'listItem' }>[] = [];
      while (index < blocks.length) {
        const candidate = blocks[index];
        if (candidate.kind !== 'listItem' || candidate.ordered !== ordered) break;
        items.push(candidate);
        index += 1;
      }
      const ListTag = ordered ? 'ol' : 'ul';
      nodes.push(
        <ListTag
          key={`list-${index}`}
          className={cn(
            'flex flex-col gap-1 pl-5',
            ordered ? 'list-decimal' : 'list-disc',
            'marker:text-[var(--text-tertiary)]',
          )}
        >
          {items.map((item, itemIndex) => (
            <li
              key={itemIndex}
              style={{ marginLeft: `${Math.min(item.level, 8) * 16}px` }}
              className="whitespace-pre-wrap break-words"
            >
              {item.text}
            </li>
          ))}
        </ListTag>,
      );
      continue;
    }
    if (block.kind === 'heading') {
      const level = Math.min(6, Math.max(1, block.level));
      const HeadingTag = `h${level}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6';
      nodes.push(
        <HeadingTag
          key={`heading-${index}`}
          className={cn('break-words text-[var(--text-primary)]', HEADING_CLASS[level])}
        >
          {block.text}
        </HeadingTag>,
      );
    } else if (block.kind === 'paragraph') {
      nodes.push(
        <p
          key={`paragraph-${index}`}
          className="whitespace-pre-wrap break-words text-[var(--text-primary)]"
        >
          {block.text}
        </p>,
      );
    } else {
      nodes.push(<div key={`table-${index}`}>{renderTable(block)}</div>);
    }
    index += 1;
  }
  return nodes;
}

export function DocxPreview({
  workdir,
  relPath,
  size,
  mtimeMs,
  visible = true,
  remote = false,
  invalidDocumentFallback,
  localCopyPath = null,
}: DocxPreviewProps) {
  const { t } = useTranslation();
  const absPath = joinPath(workdir, relPath);
  const fileKey = `${absPath}\0${size}\0${mtimeMs}`;
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const loadedRef = useRef<{ key: string; data: DocxPreviewData } | null>(null);
  const requestIdRef = useRef(0);
  const showInitialSpinner = useDelayedFlag(state.kind === 'loading');

  useEffect(() => {
    if (!visible) return;
    if (loadedRef.current?.key === fileKey) {
      setState({ kind: 'ready', key: fileKey, data: loadedRef.current.data });
      return;
    }
    const api = window.electronAPI?.readDocxPreview;
    if (typeof api !== 'function') {
      setState({ kind: 'error', key: fileKey });
      return;
    }
    const requestId = ++requestIdRef.current;
    setState({ kind: 'loading' });
    void api({ filePath: absPath })
      .then((data) => {
        if (requestIdRef.current !== requestId) return;
        loadedRef.current = { key: fileKey, data };
        setState({ kind: 'ready', key: fileKey, data });
      })
      .catch((error: unknown) => {
        if (requestIdRef.current !== requestId) return;
        const message = error instanceof Error ? error.message : String(error);
        const invalidDocument = message.includes('[INVALID_PARAMS]');
        log.warn('readDocxPreview failed', { invalidDocument });
        setState({ kind: 'error', key: fileKey, invalidDocument });
      });
    return () => {
      requestIdRef.current += 1;
    };
  }, [absPath, fileKey, relPath, visible]);

  if (state.kind === 'error' && state.key === fileKey) {
    if (state.invalidDocument && invalidDocumentFallback) return invalidDocumentFallback;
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

  if (state.kind !== 'ready' || state.key !== fileKey) {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 text-13 text-[var(--text-secondary)]">
        {showInitialSpinner ? (
          <>
            <Spinner size={16} className="text-[var(--text-tertiary)]" />
            <span>{t('ccAgent.workdirBrowse.fileBody.docx.loading')}</span>
          </>
        ) : null}
      </div>
    );
  }

  const { blocks, truncated } = state.data;
  if (blocks.length === 0) {
    return (
      <div className="flex h-full w-full items-center justify-center px-8 text-13 text-[var(--cmd-palette-item-meta)]">
        {t('ccAgent.workdirBrowse.fileBody.docx.empty')}
      </div>
    );
  }

  return (
    <div className="h-full w-full overflow-auto">
      {truncated && (
        <div className="px-6 pt-4">
          <div
            className={cn(
              'rounded-lg border px-3 py-2 text-xs',
              'border-[var(--cmd-palette-border)] bg-[var(--chat-input-chip-bg)] text-[var(--settings-section-desc)]',
            )}
          >
            {t('ccAgent.workdirBrowse.fileBody.docx.truncatedNotice')}
          </div>
        </div>
      )}
      <article className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-6 py-5 text-13 leading-[1.7] text-[var(--text-primary)] select-text">
        {renderBlocks(blocks)}
      </article>
    </div>
  );
}
