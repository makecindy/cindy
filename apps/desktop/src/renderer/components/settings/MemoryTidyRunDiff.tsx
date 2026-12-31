import { structuredPatch } from 'diff';
import { ChevronRight } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { Spinner } from '@/components/ui/spinner';
import { PlainUnifiedDiff } from '@/features/right-sidebar/plugins/review/DiffViewer/PlainUnifiedDiff';
import type { DiffLine, FileDiff, Hunk } from '@/lib/gitReview.types';
import { cn } from '@/lib/utils';

export type MemoryTidyRunDetailData = NonNullable<
  Awaited<ReturnType<NonNullable<typeof window.electronAPI.maker.memoryTidyRunDetail>>>
>;
export type MemoryTidyRunUndoData = Awaited<
  ReturnType<NonNullable<typeof window.electronAPI.maker.memoryTidyRunUndo>>
>;
export type MemoryTidyFileChange = MemoryTidyRunDetailData['bots'][number]['files'][number];
export type MemoryTidySkippedFile = MemoryTidyRunUndoData['skippedFiles'][number];

export const SKIP_REASON_KEYS: Record<MemoryTidySkippedFile['reason'], string> = {
  'modified-after-tidy': 'settings.memory.tidy.history.skipReasons.modifiedAfterTidy',
  'missing-after-tidy': 'settings.memory.tidy.history.skipReasons.missingAfterTidy',
  'exists-after-delete': 'settings.memory.tidy.history.skipReasons.existsAfterDelete',
  symlink: 'settings.memory.tidy.history.skipReasons.symlink',
  'invalid-path': 'settings.memory.tidy.history.skipReasons.invalidPath',
  'too-large': 'settings.memory.tidy.history.skipReasons.tooLarge',
  unrecorded: 'settings.memory.tidy.history.skipReasons.unrecorded',
  'concurrent-activity': 'settings.memory.tidy.history.skipReasons.concurrentActivity',
  'bot-missing': 'settings.memory.tidy.history.skipReasons.botMissing',
  'workspace-missing': 'settings.memory.tidy.history.skipReasons.workspaceMissing',
  'write-failed': 'settings.memory.tidy.history.skipReasons.writeFailed',
  'rollback-preserved': 'settings.memory.tidy.history.skipReasons.rollbackPreserved',
};

export const FILE_STATUS_KEYS: Record<MemoryTidyFileChange['status'], string> = {
  added: 'settings.memory.tidy.history.fileStatus.added',
  modified: 'settings.memory.tidy.history.fileStatus.modified',
  deleted: 'settings.memory.tidy.history.fileStatus.deleted',
};

export function buildTidyFileDiff(runId: string, botId: string, file: MemoryTidyFileChange): FileDiff {
  if (file.tooLarge || file.unrecorded) {
    return {
      id: `${runId}:${botId}:${file.relativePath}`,
      source: 'turn',
      path: file.relativePath,
      oldPath: null,
      status: file.status,
      kind: file.unrecorded ? 'binary' : 'too-large',
      size: null,
      additions: 0,
      deletions: 0,
      isBinary: Boolean(file.unrecorded),
      isSubmodule: false,
      isTooLarge: Boolean(file.tooLarge),
      mode: { old: null, new: null },
      index: { oldOid: null, newOid: null },
      rawHeader: '',
      rawPatch: '',
      hunks: [],
      error: null,
    };
  }

  const oldText = file.status === 'added' ? '' : (file.beforeContent ?? '');
  const newText = file.status === 'deleted' ? '' : (file.afterContent ?? '');
  const patch = structuredPatch(file.relativePath, file.relativePath, oldText, newText, '', '', { context: 3 });

  let additions = 0;
  let deletions = 0;
  const hunks: Hunk[] = patch.hunks.map((rawHunk, hunkIndex) => {
    let oldLine = rawHunk.oldStart;
    let newLine = rawHunk.newStart;
    const lines: DiffLine[] = [];
    for (const rawLine of rawHunk.lines) {
      if (rawLine.startsWith('\\')) {
        const previous = lines[lines.length - 1];
        if (previous) previous.noTrailingNewLine = true;
        continue;
      }
      const marker = rawLine[0];
      const content = rawLine.slice(1);
      if (marker === '+') {
        additions += 1;
        lines.push({
          index: lines.length,
          type: 'add',
          content,
          raw: rawLine,
          oldLineNumber: null,
          newLineNumber: newLine++,
          originalLineNumber: null,
          selectable: false,
          noTrailingNewLine: false,
        });
      } else if (marker === '-') {
        deletions += 1;
        lines.push({
          index: lines.length,
          type: 'delete',
          content,
          raw: rawLine,
          oldLineNumber: oldLine++,
          newLineNumber: null,
          originalLineNumber: null,
          selectable: false,
          noTrailingNewLine: false,
        });
      } else {
        lines.push({
          index: lines.length,
          type: 'context',
          content,
          raw: rawLine,
          oldLineNumber: oldLine++,
          newLineNumber: newLine++,
          originalLineNumber: null,
          selectable: false,
          noTrailingNewLine: false,
        });
      }
    }
    const header = `@@ -${rawHunk.oldStart},${rawHunk.oldLines} +${rawHunk.newStart},${rawHunk.newLines} @@`;
    return {
      index: hunkIndex,
      header,
      oldStart: rawHunk.oldStart,
      oldLines: rawHunk.oldLines,
      newStart: rawHunk.newStart,
      newLines: rawHunk.newLines,
      section: '',
      lines,
      selectableLines: [],
      raw: `${header}\n${rawHunk.lines.join('\n')}`,
    };
  });

  return {
    id: `${runId}:${botId}:${file.relativePath}`,
    source: 'turn',
    path: file.relativePath,
    oldPath: null,
    status: file.status,
    kind: 'text',
    size: null,
    additions,
    deletions,
    isBinary: false,
    isSubmodule: false,
    isTooLarge: false,
    mode: { old: null, new: null },
    index: { oldOid: null, newOid: null },
    rawHeader: '',
    rawPatch: '',
    hunks,
    error: null,
  };
}

export function MemoryTidyUndoSummary({
  restoredCount,
  skippedCount,
  skippedFiles,
  blockedReason,
}: {
  restoredCount: number;
  skippedCount: number;
  skippedFiles: readonly MemoryTidySkippedFile[];
  blockedReason?: MemoryTidyRunUndoData['blockedReason'];
}) {
  const { t } = useTranslation();
  const headline = blockedReason === 'bot-missing'
    ? t('settings.memory.tidy.history.undoResult.botMissing')
    : blockedReason === 'workspace-missing'
      ? t('settings.memory.tidy.history.undoResult.workspaceMissing')
      : restoredCount > 0 && skippedCount === 0
        ? t('settings.memory.tidy.history.undoResult.allRestored', { restored: restoredCount })
        : restoredCount > 0
          ? t('settings.memory.tidy.history.undoResult.partial', { restored: restoredCount, skipped: skippedCount })
          : t('settings.memory.tidy.history.undoResult.noneRestored', { skipped: skippedCount });

  return (
    <div
      role="status"
      className="flex flex-col gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] px-3 py-2 text-12 text-[var(--text-secondary)]"
    >
      <span className="font-medium tabular-nums text-[var(--text-primary)]">{headline}</span>
      {skippedFiles.length > 0 && (
        <ul className="flex flex-col gap-1">
          {skippedFiles.map((item) => (
            <li
              key={`${item.botId}:${item.relativePath}:${item.reason}`}
              className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-11"
            >
              <span className="font-medium text-[var(--text-primary)]">{item.displayName}</span>
              <span className="min-w-0 break-all font-mono text-[var(--text-secondary)]">{item.relativePath}</span>
              <span className="text-[var(--text-tertiary)]">{t(SKIP_REASON_KEYS[item.reason])}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function TidyFileChangeItem({
  runId,
  botId,
  file,
  defaultOpen,
}: {
  runId: string;
  botId: string;
  file: MemoryTidyFileChange;
  defaultOpen: boolean;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(defaultOpen);
  const contentId = useId();
  const diff = useMemo(() => buildTidyFileDiff(runId, botId, file), [runId, botId, file]);

  return (
    <div className="flex min-w-0 flex-col gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2">
      <Button
        data-settings-search-action="Expand or collapse the diff for a changed file in this tidying run"
        variant="secondary"
        tone="quiet"
        size="xs"
        type="button"
        aria-expanded={open}
        aria-controls={contentId}
        className="h-auto w-full justify-start gap-1.5 px-1 py-0.5 text-left"
        onClick={() => setOpen((prev) => !prev)}
      >
        <ChevronRight
          size={12}
          aria-hidden
          className={cn('shrink-0 transition-transform motion-reduce:transition-none', open && 'rotate-90')}
        />
        <Badge size="xs" tone="outline">
          {t(FILE_STATUS_KEYS[file.status])}
        </Badge>
        <span className="min-w-0 flex-1 break-all font-mono text-12 text-[var(--text-primary)]">
          {file.relativePath}
        </span>
        {!file.tooLarge && !file.unrecorded && (
          <span className="flex shrink-0 items-center gap-1 text-11 tabular-nums">
            {diff.additions > 0 && (
              <span className="text-[var(--diff-add-fg)]">+{diff.additions}</span>
            )}
            {diff.deletions > 0 && (
              <span className="text-[var(--diff-del-fg)]">-{diff.deletions}</span>
            )}
          </span>
        )}
      </Button>
      <div id={contentId} inert={!open}>
        <Collapse open={open}>
          <div className="min-w-0 pt-1">
            {file.unrecorded ? (
              <p className="rounded-lg bg-[var(--surface)] px-2.5 py-2 text-12 text-[var(--text-secondary)]">
                {t('settings.memory.tidy.history.fileUnrecorded')}
              </p>
            ) : file.tooLarge ? (
              <p className="rounded-lg bg-[var(--surface)] px-2.5 py-2 text-12 text-[var(--text-secondary)]">
                {t('settings.memory.tidy.history.fileTooLarge')}
              </p>
            ) : (
              <PlainUnifiedDiff diff={diff} wordWrap />
            )}
          </div>
        </Collapse>
      </div>
    </div>
  );
}

export function MemoryTidyRunDiff({
  loading,
  error,
  detail,
  latestUndo,
}: {
  loading: boolean;
  error: boolean;
  detail: MemoryTidyRunDetailData | null | undefined;
  latestUndo?: MemoryTidyRunUndoData;
}) {
  const { t } = useTranslation();

  if (loading) {
    return (
      <div className="flex items-center gap-1.5 py-2 text-12 text-[var(--text-secondary)]">
        <Spinner size={12} />
        <span>{t('settings.memory.tidy.history.loadingChanges')}</span>
      </div>
    );
  }

  if (error || !detail) {
    return (
      <p className="py-1 text-12 text-[var(--text-secondary)]">
        {t('settings.memory.tidy.history.changesUnavailable')}
      </p>
    );
  }

  const totalFiles = detail.bots.reduce((sum, bot) => sum + bot.files.length, 0);
  const defaultOpenFile = totalFiles <= 3;
  const undoSummary = latestUndo && (latestUndo.status === 'undone' || latestUndo.status === 'none-restored' || latestUndo.status === 'already-undone')
    ? {
        restoredCount: latestUndo.restoredCount,
        skippedCount: latestUndo.skippedCount,
        skippedFiles: latestUndo.skippedFiles,
        blockedReason: latestUndo.blockedReason,
      }
    : detail.undo
      ? {
          restoredCount: detail.undo.restoredCount,
          skippedCount: detail.undo.skippedCount,
          skippedFiles: detail.undo.skippedFiles,
        }
      : null;

  return (
    <div className="flex min-w-0 flex-col gap-2.5 pt-2">
      {undoSummary && (
        <MemoryTidyUndoSummary
          restoredCount={undoSummary.restoredCount}
          skippedCount={undoSummary.skippedCount}
          skippedFiles={undoSummary.skippedFiles}
          blockedReason={undoSummary.blockedReason}
        />
      )}
      {detail.bots.map((bot) => {
        const botIncomplete = !bot.concurrentActivity && bot.files.length > 0 && bot.files.every((file) => !file.undoable);
        return (
          <section key={bot.botId} className="flex min-w-0 flex-col gap-1.5">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h4 className="text-12 font-medium text-[var(--text-primary)]">{bot.displayName}</h4>
              {bot.concurrentActivity ? (
                <span className="text-11 text-[var(--text-secondary)]">
                  {t('settings.memory.tidy.history.concurrentActivityReason')}
                </span>
              ) : botIncomplete ? (
                <span className="text-11 text-[var(--text-secondary)]">
                  {t('settings.memory.tidy.history.incompleteRecordReason')}
                </span>
              ) : null}
            </div>
            <div className="flex min-w-0 flex-col gap-1.5">
              {bot.files.map((file) => (
                <TidyFileChangeItem
                  key={file.relativePath}
                  runId={detail.runId}
                  botId={bot.botId}
                  file={file}
                  defaultOpen={defaultOpenFile}
                />
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}
