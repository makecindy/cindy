import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { Spinner } from '@/components/ui/spinner';
import { createLogger } from '@/lib/logger';
import { cn } from '@/lib/utils';
import {
  DOCX_PREVIEW_MAX_TABLE_COLUMNS,
  type DocxPreviewBlock,
  type DocxPreviewData,
} from '../../../../shared/docxPreview';

import { useDelayedFlag } from './hooks/useDelayedFlag';
import { joinPath } from './lib/fileMeta';
import { UnrenderablePlaceholder } from './UnrenderablePlaceholder';

const log = createLogger('DocxPreview');
const MAX_QUEUE_RETRIES = 96;
const QUEUE_RETRY_BASE_DELAY_MS = 100;
const QUEUE_RETRY_MAX_DELAY_MS = 500;

function isQueueBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('[PRECONDITION_FAILED]') &&
    message.includes('too many concurrent document previews')
  );
}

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

function tableCellSpan(
  block: Extract<DocxPreviewBlock, { kind: 'table' }>,
  rowIndex: number,
  cellIndex: number,
): number {
  const span = block.columnSpans?.[rowIndex]?.[cellIndex];
  if (span === undefined || !Number.isSafeInteger(span) || span <= 1) return 1;
  return Math.min(span, DOCX_PREVIEW_MAX_TABLE_COLUMNS);
}

function renderTable(block: Extract<DocxPreviewBlock, { kind: 'table' }>): ReactNode {
  return (
    <div className="overflow-x-auto">
      <table className="w-full border-collapse text-12">
        <tbody>
          {block.rows.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {row.map((cell, cellIndex) => {
                const colSpan = tableCellSpan(block, rowIndex, cellIndex);
                return (
                  <td
                    key={cellIndex}
                    colSpan={colSpan > 1 ? colSpan : undefined}
                    className={cn(
                      'border border-[var(--border-default)] px-2.5 py-1.5 text-left align-top whitespace-pre-wrap break-words',
                      'text-[var(--text-primary)]',
                      rowIndex === 0 && 'bg-[var(--surface-chip)] font-medium',
                    )}
                  >
                    {cell}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

type ListItemBlock = Extract<DocxPreviewBlock, { kind: 'listItem' }>;

interface ListNode {
  item: ListItemBlock;
  children: ListGroup[];
}

interface ListGroup {
  ordered: boolean;
  level: number;
  items: ListNode[];
}

function buildListGroups(items: readonly ListItemBlock[]): ListGroup[] {
  const roots: ListGroup[] = [];
  const stack: ListGroup[] = [];

  for (const item of items) {
    const level = Math.min(8, Math.max(0, item.level));
    while (stack.length > 0 && stack[stack.length - 1].level > level) {
      stack.pop();
    }
    const top = stack[stack.length - 1];
    if (top && top.level === level && top.ordered === item.ordered) {
      top.items.push({ item, children: [] });
      continue;
    }
    if (top && top.level === level) {
      stack.pop();
    }
    const group: ListGroup = {
      ordered: item.ordered,
      level,
      items: [{ item, children: [] }],
    };
    const parent = stack[stack.length - 1];
    if (parent && parent.items.length > 0) {
      parent.items[parent.items.length - 1].children.push(group);
    } else {
      roots.push(group);
    }
    stack.push(group);
  }
  return roots;
}

function renderListGroup(group: ListGroup, key: string, depth: number, parentLevel: number): ReactNode {
  const ListTag = group.ordered ? 'ol' : 'ul';
  const relativeIndent = depth === 0 ? group.level * 16 : Math.max(0, group.level - parentLevel - 1) * 16;
  const usesBullets = !group.ordered && group.items.some((node) => node.item.marker !== '');
  return (
    <ListTag
      key={key}
      style={relativeIndent > 0 ? { marginLeft: `${relativeIndent}px` } : undefined}
      className={cn(
        'flex flex-col gap-1',
        group.ordered
          ? 'list-none pl-0'
          : usesBullets
            ? 'list-disc pl-5 marker:text-[var(--text-tertiary)]'
            : 'list-none pl-5',
        depth > 0 && group.ordered && 'mt-1 pl-5',
        depth > 0 && !group.ordered && 'mt-1',
      )}
    >
      {group.items.map((node, itemIndex) => (
        <li
          key={itemIndex}
          className={cn(
            'whitespace-pre-wrap break-words',
            !group.ordered && node.item.marker === '' && 'list-none',
            group.ordered && node.item.marker === undefined && 'pl-5',
          )}
        >
          {group.ordered && node.item.marker ? (
            <>
              <span className="mr-2 inline-block shrink-0 tabular-nums text-[var(--text-tertiary)]">
                {node.item.marker}
              </span>
              {node.item.text}
            </>
          ) : (
            node.item.text
          )}
          {node.children.map((child, childIndex) =>
            renderListGroup(child, `${key}-${itemIndex}-${childIndex}`, depth + 1, group.level),
          )}
        </li>
      ))}
    </ListTag>
  );
}

function renderBlocks(blocks: readonly DocxPreviewBlock[]): ReactNode[] {
  const nodes: ReactNode[] = [];
  let index = 0;
  while (index < blocks.length) {
    const block = blocks[index];
    if (block.kind === 'listItem') {
      const items: ListItemBlock[] = [];
      const startIndex = index;
      while (index < blocks.length) {
        const candidate = blocks[index];
        if (candidate.kind !== 'listItem') break;
        items.push(candidate);
        index += 1;
      }
      const groups = buildListGroups(items);
      for (let g = 0; g < groups.length; g += 1) {
        nodes.push(renderListGroup(groups[g], `list-${startIndex}-${g}`, 0, -1));
      }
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
  const retryWakeRef = useRef<(() => void) | null>(null);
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
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let retryCount = 0;
    let cancelled = false;
    const clearRetryTimer = () => {
      if (retryTimer === undefined) return;
      clearTimeout(retryTimer);
      retryTimer = undefined;
    };
    const load = (): void => {
      void api({ filePath: absPath })
        .then((data) => {
          if (cancelled || requestIdRef.current !== requestId) {
            retryWakeRef.current?.();
            return;
          }
          loadedRef.current = { key: fileKey, data };
          setState({ kind: 'ready', key: fileKey, data });
        })
        .catch((error: unknown) => {
          if (cancelled || requestIdRef.current !== requestId) {
            retryWakeRef.current?.();
            return;
          }
          const message = error instanceof Error ? error.message : String(error);
          if (isQueueBusyError(error) && retryCount < MAX_QUEUE_RETRIES) {
            const delay = Math.min(
              QUEUE_RETRY_MAX_DELAY_MS,
              QUEUE_RETRY_BASE_DELAY_MS * 2 ** retryCount,
            );
            retryCount += 1;
            const wake = (): void => {
              if (
                cancelled ||
                requestIdRef.current !== requestId ||
                retryTimer === undefined
              ) {
                return;
              }
              clearTimeout(retryTimer);
              retryTimer = undefined;
              retryWakeRef.current = null;
              load();
            };
            retryTimer = setTimeout(() => {
              retryTimer = undefined;
              if (retryWakeRef.current === wake) retryWakeRef.current = null;
              if (cancelled || requestIdRef.current !== requestId) return;
              load();
            }, delay);
            retryWakeRef.current = wake;
            return;
          }
          const invalidDocument = message.includes('[INVALID_PARAMS]');
          log.warn('readDocxPreview failed', { invalidDocument });
          setState({ kind: 'error', key: fileKey, invalidDocument });
        });
    };
    setState({ kind: 'loading' });
    load();
    return () => {
      cancelled = true;
      clearRetryTimer();
      retryWakeRef.current = null;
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

  const { blocks, truncated, numberingIncomplete } = state.data;
  const hasUnresolvedNumbering =
    Boolean(numberingIncomplete) ||
    blocks.some((block) => block.kind === 'listItem' && block.ordered && block.marker === undefined);
  if (blocks.length === 0 && !truncated) {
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
      {hasUnresolvedNumbering && (
        <div className="px-6 pt-4">
          <div
            className={cn(
              'rounded-lg border px-3 py-2 text-xs',
              'border-[var(--cmd-palette-border)] bg-[var(--chat-input-chip-bg)] text-[var(--settings-section-desc)]',
            )}
          >
            {t('ccAgent.workdirBrowse.fileBody.docx.numberingIncompleteNotice')}
          </div>
        </div>
      )}
      <article className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-6 py-5 text-13 leading-[1.7] text-[var(--text-primary)] select-text">
        {renderBlocks(blocks)}
      </article>
    </div>
  );
}
