import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PlainUnifiedDiff } from '@/features/right-sidebar/plugins/review/DiffViewer/PlainUnifiedDiff';
import { toOsAbsolutePath } from '@/features/cc-agent/workdir-browse/lib/fileMeta';
import { useRepositoryTrustGeneration } from '@/hooks/useRepositoryTrustGeneration';
import type { FileDiff, ReviewFileDiffData } from '@/lib/gitReview.types';
import { toWorkdirRel } from '../../../shared/workdirPath';

export interface DocumentGitTarget {
  sessionId: string;
  workingDir: string;
  relPath: string;
}

type ChangeResult = FileDiff[] | 'unavailable' | 'error';

async function readChanges({ sessionId, workingDir, relPath }: DocumentGitTarget): Promise<ChangeResult> {
  const { fileBrowser, gitReview } = window.electronAPI;
  const [directory, file] = await Promise.all([
    fileBrowser.stat({ workdir: workingDir, relPath: '', canonicalDirectory: true }),
    fileBrowser.stat({ workdir: workingDir, relPath }),
  ]);
  if (directory.type !== 'directory' || !directory.resolvedPath || file.type !== 'file') return 'error';
  const probe = await gitReview.fileDiff({ sessionId, source: 'unstaged', path: relPath });
  const { scope } = probe;
  if (scope.disabledReason === 'non-git' || scope.vcs === 'svn') return 'unavailable';
  if (scope.sessionId !== sessionId || scope.disabledReason || !scope.repoRoot || scope.source === 'remote') return 'error';
  const path = toWorkdirRel(scope.repoRoot, toOsAbsolutePath(directory.resolvedPath, relPath));
  if (!path) return 'error';
  const read = (source: 'unstaged' | 'staged') => gitReview.fileDiff({ sessionId, source, path });
  const [unstaged, staged] = await Promise.all([path === relPath ? probe : read('unstaged'), read('staged')]);
  const matches = ({ scope: current, diff }: ReviewFileDiffData, source: FileDiff['source']) =>
    current.sessionId === sessionId && current.repoRoot === scope.repoRoot && current.headOid === scope.headOid
    && !current.disabledReason && current.source !== 'remote' && current.vcs !== 'svn'
    && (!diff || (diff.source === source && diff.path === path));
  if (!matches(unstaged, 'unstaged') || !matches(staged, 'staged')) return 'error';
  return [unstaged.diff, staged.diff].filter((diff): diff is FileDiff => diff !== null);
}

export default function DocumentGitChanges({ target }: { target: DocumentGitTarget }) {
  const { t } = useTranslation();
  const [result, setResult] = useState<ChangeResult | null>(null);
  const trustGeneration = useRepositoryTrustGeneration();
  useEffect(() => {
    let current = true;
    void readChanges(target).then(
      value => { if (current) setResult(value); },
      () => { if (current) setResult('error'); },
    );
    return () => { current = false; };
  }, [target, trustGeneration]);

  if (!Array.isArray(result) || !result.length) {
    return (
      <div role="status" className="flex flex-1 items-center justify-center p-4 text-sm text-[var(--text-secondary)]">
        {result === null ? t('rightSidebar.review.loadingTitle')
          : result === 'error' ? t('rightSidebar.review.errorTitle')
            : result === 'unavailable' ? t('rightSidebar.review.disabled.non-git.title')
              : t('rightSidebar.review.emptyTitle')}
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-1 space-y-5 overflow-auto p-4 select-text">
      {result.map(diff => (
        <section key={diff.source} className="min-w-0">
          <h3 className="mb-2 text-xs font-medium text-[var(--text-secondary)]">
            {diff.source === 'unstaged' ? t('rightSidebar.review.source.unstaged') : t('rightSidebar.review.source.staged')}
          </h3>
          <PlainUnifiedDiff diff={diff} />
        </section>
      ))}
    </div>
  );
}
