import { useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { WorkdirBrowseSidebar } from '../../../src/renderer/features/cc-agent/workdir-browse/WorkdirBrowseSidebar';
import { FileTabsBar } from '../../../src/renderer/features/cc-agent/workdir-browse/FileTabsBar';
import {
  ChangeDiffView,
  visibleChangeDiffState,
} from '../../../src/renderer/features/cc-agent/workdir-browse/changes/ChangeDiffView';
import { DiffTools } from '../../../src/renderer/features/cc-agent/workdir-browse/changes/DiffTools';
import { changeStatusLetter, changeStatusTone } from '../../../src/renderer/features/cc-agent/workdir-browse/changes/changeRows';
import { resolveChangeOpenRelPath } from '../../../src/renderer/features/cc-agent/workdir-browse/changes/changeOpenPath';
import {
  exitChangesView,
  isChangesView,
  readChangeSelection,
} from '../../../src/renderer/features/cc-agent/workdir-browse/changes/changesParams';
import {
  setChangesDiffViewMode,
  setChangesWordWrap,
  useChangesViewPrefs,
} from '../../../src/renderer/features/cc-agent/workdir-browse/changes/changesViewPrefs';
import { useChangeStatusLabel } from '../../../src/renderer/features/cc-agent/workdir-browse/changes/useChangeStatusLabel';
import { buildNormalFileSelectionParams } from '../../../src/renderer/features/cc-agent/workdir-browse/lib/fileSelectionParams';
import { basename } from '../../../src/renderer/features/cc-agent/workdir-browse/lib/fileMeta';
import { useReviewFileDiff } from '../../../src/renderer/features/right-sidebar/plugins/review/useReviewGitState';
import { parseGitDiffs } from '../../../src/main/git-review/diffParser';
import type { FileStatus, ReviewData, ReviewScope } from '../../../src/shared/gitReviewWire';
import type { FileDiff } from '../../../src/lib/gitReview.types';
import { AppFrame, ctx, mountPage, subscription } from '../../ui-page/harness';

const sessionId = 'workdir-changes';
const workdir = '/fixture/acme-site';
const mode = String(ctx.data.mode);

const patches = ctx.data.patches as { unstaged: string; staged: string } | undefined;

const drift = mode === 'drift';
const scope: ReviewScope = {
  sessionId,
  workdir: drift ? '/opt/toolbox' : workdir,
  worktreePath: null,
  workingDir: workdir,
  repoRoot: drift ? '/opt/toolbox' : workdir,
  branch: 'main',
  headOid: '1b2c3d4',
  isDetached: false,
  isUnborn: false,
  source: drift ? 'telemetry' : 'worktree',
  aheadBehind: { ahead: 0, behind: 0, upstream: 'origin/main', stale: false },
  disabledReason: mode === 'non-git' ? 'non-git' : null,
  disabledMessage: null,
  resolutionChain: [],
};

const statusFiles: FileStatus[] = [
  { path: 'docs/launch-checklist.md', oldPath: null, indexStatus: null, worktreeStatus: 'untracked', isUntracked: true, isUnmerged: false, isSubmodule: false, sources: ['unstaged'], rawXY: '??' },
  { path: 'src/legacy/Banner.tsx', oldPath: null, indexStatus: null, worktreeStatus: 'deleted', isUntracked: false, isUnmerged: false, isSubmodule: false, sources: ['unstaged'], rawXY: ' D' },
  { path: 'src/pages/Home.tsx', oldPath: null, indexStatus: null, worktreeStatus: 'modified', isUntracked: false, isUnmerged: false, isSubmodule: false, sources: ['unstaged'], rawXY: ' M' },
  { path: 'src/api/client.ts', oldPath: null, indexStatus: 'modified', worktreeStatus: null, isUntracked: false, isUnmerged: false, isSubmodule: false, sources: ['staged'], rawXY: 'M ' },
  { path: 'src/utils/format.ts', oldPath: 'src/lib/format.ts', indexStatus: 'renamed', worktreeStatus: null, isUntracked: false, isUnmerged: false, isSubmodule: false, sources: ['staged'], rawXY: 'R ' },
];

function changeKind(file: FileStatus, source: 'staged' | 'unstaged'): FileDiff['status'] {
  if (file.isUntracked) return 'untracked';
  const status = source === 'unstaged'
    ? file.worktreeStatus ?? file.indexStatus
    : file.indexStatus ?? file.worktreeStatus;
  switch (status) {
    case 'added':
    case 'modified':
    case 'deleted':
    case 'renamed':
    case 'copied':
    case 'typechange':
      return status;
    default:
      return 'unknown';
  }
}

function parsePatches(raw: string, source: 'staged' | 'unstaged'): FileDiff[] {
  return parseGitDiffs(raw, { source }).map((diff) => {
    const file = statusFiles.find((entry) => entry.path === diff.path);
    if (!file || (diff.status !== 'unknown' && !file.isUntracked)) return diff;
    return { ...diff, status: changeKind(file, source) };
  });
}

function buildReviewData(): ReviewData {
  const readable = mode === 'changes' || drift;
  const unstaged = readable ? parsePatches(String(patches?.unstaged), 'unstaged') : [];
  const staged = readable ? parsePatches(String(patches?.staged), 'staged') : [];
  const files = readable ? statusFiles : [];
  return {
    scope,
    status: {
      scope,
      files,
      stagedCount: staged.length,
      unstagedCount: unstaged.length,
      untrackedCount: unstaged.filter((diff) => diff.status === 'untracked').length,
      unmergedCount: 0,
      inProgress: [],
      writeDisabledReasons: [],
      dirty: files.length > 0,
    },
    diffs: { staged, unstaged, capped: { staged: null, unstaged: null } },
    summary: {
      sessionId,
      disabledReason: scope.disabledReason,
      disabledMessage: null,
      totalFiles: files.length,
      stagedFiles: staged.length,
      unstagedFiles: unstaged.length,
      untrackedFiles: 1,
      unmergedFiles: 0,
      dirty: files.length > 0,
    },
  };
}

const reviewData = buildReviewData();

function Fixture() {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const changesActive = isChangesView(params);
  const selection = changesActive ? readChangeSelection(params) : null;
  const diffState = useReviewFileDiff(sessionId, selection, 0, null, workdir, changesActive);
  const changeDiff = changesActive ? (visibleChangeDiffState(diffState, selection).data?.diff ?? null) : null;
  const prefs = useChangesViewPrefs();
  const changeStatusLabel = useChangeStatusLabel();
  const changesTitle = t('ccAgent.workdirBrowse.changes.title');
  const pinnedTab = changesActive
    ? {
        label: changeDiff ? basename(changeDiff.path) : changesTitle,
        tooltip: changeDiff
          ? changeDiff.oldPath ? `${changeDiff.oldPath} → ${changeDiff.path}` : changeDiff.path
          : changesTitle,
        statusLetter: changeDiff ? changeStatusLetter(changeDiff.status) : null,
        statusLabel: changeDiff ? changeStatusLabel(changeDiff.status) : null,
        statusTone: changeDiff ? changeStatusTone(changeDiff.status) : ('neutral' as const),
      }
    : null;
  const openRelPath = changeDiff ? resolveChangeOpenRelPath(workdir, scope.repoRoot, changeDiff) : null;
  const openFile = (relPath: string) =>
    setParams((prev) => buildNormalFileSelectionParams(prev, relPath), { replace: true });
  return (
    <AppFrame
      sidebar={
        <WorkdirBrowseSidebar
          sessionId={sessionId}
          workdir={workdir}
          remoteHostId={null}
          deviceId={null}
          displayName="acme-site"
          projectKey="local:/fixture/acme-site"
          switchProjects={[]}
        />
      }
    >
      <div className="flex h-full min-h-0 flex-col">
        <FileTabsBar
          workdir={workdir}
          activePath={changesActive ? null : params.get('file')}
          onActivate={openFile}
          onClear={() => {}}
          pinnedTab={pinnedTab}
          onClosePinnedTab={() => setParams((prev) => exitChangesView(prev), { replace: true })}
          pinnedTrailing={
            changesActive && changeDiff ? (
              <DiffTools
                viewMode={prefs.viewMode}
                wordWrap={prefs.wordWrap}
                onViewModeChange={setChangesDiffViewMode}
                onWordWrapChange={setChangesWordWrap}
                onOpenFile={openRelPath ? () => openFile(openRelPath) : null}
              />
            ) : null
          }
        />
        <div className="min-h-0 flex-1">
          {changesActive ? (
            <ChangeDiffView
              sessionId={sessionId}
              deviceId={null}
              workdir={workdir}
              selection={selection}
              state={diffState}
              onOpenFile={openFile}
            />
          ) : (
            <div className="flex h-full w-full items-center justify-center px-8 text-13 text-[var(--cmd-palette-item-meta)]">
              {params.get('file') ?? t('ccAgent.workdirBrowse.fileBody.selectFile')}
            </div>
          )}
        </div>
      </div>
    </AppFrame>
  );
}

const empty = { ok: true, unsubscribe: () => {} };

void mountPage({
  route: '/cc-agent/files/workdir-changes',
  host: {
    gitReview: {
      summary: async () => reviewData.summary,
      get: async () => (scope.disabledReason ? { ...reviewData, status: null, diffs: { staged: [], unstaged: [], capped: { staged: null, unstaged: null } } } : reviewData),
      fileDiff: async ({ source, path }: { source: 'staged' | 'unstaged'; path: string }) => ({
        scope,
        diff: reviewData.diffs[source].find((diff) => diff.path === path) ?? null,
      }),
      imagePreview: async () => ({ diffId: '', old: null, new: null, maxBytes: 0 }),
    },
    fileBrowser: {
      listDir: async ({ relPath }: { relPath: string }) => {
        if (relPath) return [];
        return [
          { name: 'src', relPath: 'src', type: 'directory', size: 0, mtimeMs: 0 },
          { name: 'docs', relPath: 'docs', type: 'directory', size: 0, mtimeMs: 0 },
          { name: 'README.md', relPath: 'README.md', type: 'file', size: 512, mtimeMs: 0 },
        ];
      },
      listAllFiles: async () => ({ files: ['README.md', 'src/pages/Home.tsx', 'src/api/client.ts'], truncated: false, elapsedMs: 0 }),
      stat: async () => ({ type: 'file', size: 512, mtimeMs: 0 }),
      startWatch: async () => empty,
      stopWatch: async () => empty,
      onEvent: subscription('file'),
    },
    search: { onEvent: subscription('search'), cancel: async () => undefined },
  },
  render: () => <Fixture />,
});
