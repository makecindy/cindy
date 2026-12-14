import { useCallback } from 'react';
import { useTranslation } from 'react-i18next';

import type { FileDiff, ReviewFileDiffData } from '@/lib/gitReview.types';
import {
  gitReviewApiFor,
  isReviewRemoteOversizeError,
} from '@/lib/gitReviewTransport';
import { PlainUnifiedDiff } from '@/features/right-sidebar/plugins/review/DiffViewer/PlainUnifiedDiff';
import { reviewGitErrorText } from '@/features/right-sidebar/plugins/review/reviewGitErrorCopy';

import { resolveChangeOpenRelPath } from './changeOpenPath';
import type { ChangeSelection } from './changesParams';
import { useChangesViewPrefs } from './changesViewPrefs';

export interface ChangeDiffState {
  data: ReviewFileDiffData | null;
  loading: boolean;
  error: string | null;
  errorCode: string | null;
}

export function visibleChangeDiffState(state: ChangeDiffState, selection: ChangeSelection | null): ChangeDiffState {
  const diff = state.data?.diff;
  if (!diff) return state;
  const owns = selection !== null && diff.source === selection.source && diff.path === selection.path;
  return owns ? state : { ...state, data: null };
}

export interface ChangeDiffViewProps {
  sessionId: string;
  deviceId: string | null;
  workdir: string;
  selection: ChangeSelection | null;
  state: ChangeDiffState;
  onOpenFile: (relPath: string) => void;
}

const SPLIT_HEADER_CLASS =
  'grid h-7 shrink-0 grid-cols-2 border-b border-[var(--border-default)] text-11 font-medium text-[var(--text-tertiary)] select-none';

const SPLIT_HEADER_CELL_CLASS = 'flex min-w-0 items-center pl-14 pr-3';

function trimDiffForRemote(diff: FileDiff): FileDiff {
  return {
    source: diff.source,
    id: diff.id,
    path: diff.path,
    oldPath: diff.oldPath,
    index: diff.index,
    kind: diff.kind,
    size: diff.size,
    status: diff.status,
    isTooLarge: diff.isTooLarge,
    isBinary: diff.isBinary,
  } as FileDiff;
}

export function ChangeDiffView({
  sessionId,
  deviceId,
  workdir,
  selection,
  state,
  onOpenFile,
}: ChangeDiffViewProps) {
  const { t } = useTranslation();
  const prefs = useChangesViewPrefs();
  state = visibleChangeDiffState(state, selection);
  const diff = state.data?.diff ?? null;

  const loadImagePreview = useCallback(
    (target: FileDiff) =>
      gitReviewApiFor(deviceId)
        .imagePreview({
          sessionId,
          diff: deviceId ? trimDiffForRemote(target) : target,
          commitOid: null,
          branchBaseRef: null,
        } as Parameters<typeof window.electronAPI.gitReview.imagePreview>[0])
        .catch((err: unknown) => {
          if (isReviewRemoteOversizeError(err)) {
            throw new Error(t('rightSidebar.review.remote.oversizeDesc'));
          }
          throw err;
        }),
    [deviceId, sessionId, t],
  );

  if (!selection) {
    return <Placeholder title={t('ccAgent.workdirBrowse.changes.selectFile')} />;
  }

  if (!diff) {
    if (state.loading) {
      return <Placeholder title={t('ccAgent.workdirBrowse.changes.diffLoading')} />;
    }
    if (state.error) {
      return (
        <Placeholder
          title={t('ccAgent.workdirBrowse.changes.diffError', {
            message: reviewGitErrorText(t, state.errorCode, state.error),
          })}
          error
        />
      );
    }
    return <Placeholder title={t('ccAgent.workdirBrowse.changes.diffGone')} />;
  }

  const openRelPath = resolveChangeOpenRelPath(workdir, state.data?.scope.repoRoot ?? null, diff);
  return (
    <div className="flex h-full min-h-0 w-full flex-col">
      {prefs.viewMode === 'split' && (
        <div className={SPLIT_HEADER_CLASS}>
          {([
            [t('ccAgent.workdirBrowse.changes.sideOriginal'), 'border-r border-[var(--border-default)]'],
            [t('ccAgent.workdirBrowse.changes.sideModified'), ''],
          ] as const).map(([label, divider]) => (
            <div key={label} className={`${SPLIT_HEADER_CELL_CLASS} ${divider}`}>
              <span className="w-5 shrink-0" />
              <span className="truncate" title={label}>
                {label}
              </span>
            </div>
          ))}
        </div>
      )}
      <div className="min-h-0 flex-1">
        <PlainUnifiedDiff
          key={diff.id}
          diff={diff}
          viewMode={prefs.viewMode}
          wordWrap={prefs.wordWrap}
          fill
          loadImagePreview={loadImagePreview}
          onOpenFile={openRelPath ? () => onOpenFile(openRelPath) : undefined}
        />
      </div>
    </div>
  );
}

function Placeholder({ title, error = false }: { title: string; error?: boolean }) {
  return (
    <div
      role={error ? 'alert' : 'status'}
      className="flex h-full w-full items-center justify-center px-8 text-center text-13 text-[var(--cmd-palette-item-meta)]"
    >
      <span className={error ? 'text-[var(--error-fg)]' : undefined}>{title}</span>
    </div>
  );
}
