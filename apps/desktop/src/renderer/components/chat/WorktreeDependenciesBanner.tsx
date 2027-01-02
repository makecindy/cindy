import { useCallback, useEffect, useRef, useState } from 'react';
import { CheckCircle2, Package } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useWorktreeForSession } from '@/contexts/WorktreeContext';
import { Button } from '@/components/ui/button';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Spinner } from '@/components/ui/spinner';
import { isWindowShown, subscribeWindowShown } from '@/hooks/useWindowVisible';
import type { WorktreeDependencyAction, WorktreeDependencyStatus } from '../../../shared/worktreeDependencies';

const ACTIVE_POLL_MS = 1_000;
const APPROVAL_POLL_MS = 5_000;
const EMPTY_POLL_MS = 2_000;
const MAX_EMPTY_POLLS = 5;
const DONE_VISIBLE_MS = 5_000;
const HIDDEN: WorktreeDependencyStatus = { state: 'none' };

const FAILURE_KEYS = {
  'missing-manager': 'chat.worktreeDependencies.failures.missingManager',
  timeout: 'chat.worktreeDependencies.failures.timeout',
  exit: 'chat.worktreeDependencies.failures.exit',
  start: 'chat.worktreeDependencies.failures.start',
} as const;

export function WorktreeDependenciesBanner({ sessionId, style }: { sessionId: string; style?: React.CSSProperties }) {
  const { t } = useTranslation();
  const worktree = useWorktreeForSession(sessionId, { includeInvalid: true });
  const ready = Boolean(worktree && !worktree.pendingCommit);
  const worktreePath = worktree?.path;
  const [status, setStatus] = useState<WorktreeDependencyStatus>(HIDDEN);
  const [pending, setPending] = useState<WorktreeDependencyAction | null>(null);
  const [actionFailed, setActionFailed] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const request = useRef(0);
  const sawInstall = useRef(false);
  const poll = useRef<(state: WorktreeDependencyStatus['state']) => void>(() => undefined);

  const apply = useCallback((next: WorktreeDependencyStatus) => {
    if (next.state === 'queued' || next.state === 'running') sawInstall.current = true;
    setShowDone(next.state === 'done' && sawInstall.current);
    setStatus(next);
  }, []);

  useEffect(() => {
    request.current += 1;
    sawInstall.current = false;
    setStatus(HIDDEN);
    setPending(null);
    setActionFailed(false);
    setShowDone(false);
    if (!ready) return undefined;
    let timer: number | undefined;
    let emptyPolls = 0;
    let due = false;
    const read = async () => {
      const generation = request.current;
      try {
        const next = await window.electronAPI.worktreeDependencyStatus(sessionId);
        if (generation !== request.current) return;
        apply(next);
        poll.current(next.state);
      } catch {
        if (generation === request.current) poll.current('none');
      }
    };
    poll.current = (state) => {
      window.clearTimeout(timer);
      let delay: number | undefined;
      if (state === 'checking' || state === 'queued' || state === 'running') delay = ACTIVE_POLL_MS;
      else if (state === 'needs-approval') delay = APPROVAL_POLL_MS;
      else if (state === 'none' && emptyPolls < MAX_EMPTY_POLLS) {
        emptyPolls += 1;
        delay = EMPTY_POLL_MS;
      }
      due = delay !== undefined;
      if (due && isWindowShown()) timer = window.setTimeout(() => void read(), delay);
    };
    const unsubscribe = subscribeWindowShown((shown) => {
      window.clearTimeout(timer);
      if (shown && due) void read();
    });
    void read();
    return () => {
      unsubscribe();
      request.current += 1;
      poll.current = () => undefined;
      window.clearTimeout(timer);
    };
  }, [apply, ready, sessionId, worktreePath]);

  useEffect(() => {
    if (!showDone) return undefined;
    const timer = window.setTimeout(() => setShowDone(false), DONE_VISIBLE_MS);
    return () => window.clearTimeout(timer);
  }, [showDone]);

  const control = async (action: WorktreeDependencyAction) => {
    request.current += 1;
    const generation = request.current;
    setPending(action);
    setActionFailed(false);
    try {
      const next = await window.electronAPI.worktreeDependencyControl({
        sessionId, action, ...(action === 'approve' ? { fingerprint: status.fingerprint } : {}),
      });
      if (generation !== request.current) return;
      apply(next);
      poll.current(next.state);
    } catch {
      if (generation !== request.current) return;
      setActionFailed(true);
      poll.current(status.state);
    } finally {
      if (generation === request.current) setPending(null);
    }
  };

  const { state, command = '', lockfile = '', manager = '' } = status;
  if (!ready || state === 'none' || state === 'checking') return null;
  if (state === 'done') {
    return showDone ? (
      <ErrorNotice
        className="mx-auto"
        style={style}
        role="status"
        tone="neutral"
        icon={<CheckCircle2 size={16} />}
        message={t('chat.worktreeDependencies.done')}
        onDismiss={() => setShowDone(false)}
        dismissLabel={t('chat.worktreeDependencies.dismiss')}
      />
    ) : null;
  }

  const actionError = actionFailed ? (
    <div role="alert" className="mt-1 text-12 leading-[1.667] text-[var(--error-fg)]">
      {t('chat.worktreeDependencies.actionFailed')}
    </div>
  ) : null;

  if (state === 'needs-approval') {
    const { scripts = [], scriptCount = 0 } = status;
    const hidden = scriptCount - scripts.length;
    return (
      <ErrorNotice
        className="mx-auto"
        style={style}
        role="region"
        aria-label={t('chat.worktreeDependencies.label')}
        tone="neutral"
        icon={<Package size={16} />}
        message={t(status.approval === 'changed' ? 'chat.worktreeDependencies.changedTitle' : 'chat.worktreeDependencies.approvalTitle')}
        description={t('chat.worktreeDependencies.approvalDescription', { lockfile })}
        details={scripts.length > 0
          ? [...scripts, ...(hidden > 0 ? [t('chat.worktreeDependencies.moreScripts', { count: hidden })] : [])].join('\n')
          : undefined}
        detailsShowLabel={t('chat.worktreeDependencies.showScripts', { count: scriptCount })}
        detailsHideLabel={t('chat.worktreeDependencies.hideScripts')}
        actions={(
          <>
            <Button size="sm" compact loading={pending === 'approve'} disabled={pending !== null} onClick={() => void control('approve')}>
              {t('chat.worktreeDependencies.approve')}
            </Button>
            <Button size="sm" compact tone="quiet" disabled={pending !== null} onClick={() => void control('skip')}>
              {t('chat.worktreeDependencies.skip')}
            </Button>
          </>
        )}
      >
        <code className="mt-2 block w-fit max-w-full break-words rounded-lg bg-[hsl(var(--surface-hsl))] px-2 py-1 font-mono text-12 leading-[1.667] text-[var(--text-primary)]">
          {command}
        </code>
        <div className="mt-2 text-12 leading-[1.667] text-[var(--text-secondary)]">
          {t('chat.worktreeDependencies.checkLimit')}
        </div>
        {actionError}
      </ErrorNotice>
    );
  }

  const installing = state === 'queued' || state === 'running';
  const failure = state === 'failed' ? status.failure ?? 'start' : null;
  return (
    <ErrorNotice
      className="mx-auto"
      style={style}
      role="status"
      tone={failure ? 'warning' : 'neutral'}
      icon={installing ? <Spinner size={16} /> : failure ? undefined : <Package size={16} />}
      message={t(state === 'queued' ? 'chat.worktreeDependencies.queued'
        : state === 'running' ? 'chat.worktreeDependencies.running'
          : state === 'cancelled' ? 'chat.worktreeDependencies.cancelled'
            : FAILURE_KEYS[failure ?? 'start'], { manager })}
      description={installing ? <code className="font-mono">{command}</code> : t('chat.worktreeDependencies.canContinue')}
      details={failure ? status.output : undefined}
      detailsCopyable
      onDismiss={installing ? undefined : () => void control('skip')}
      dismissLabel={t('chat.worktreeDependencies.dismiss')}
      actions={installing ? (
        <Button size="sm" compact loading={pending === 'cancel'} disabled={pending !== null} onClick={() => void control('cancel')}>
          {t('chat.worktreeDependencies.cancel')}
        </Button>
      ) : (
        <Button size="sm" compact loading={pending === 'retry'} disabled={pending !== null} onClick={() => void control('retry')}>
          {t('chat.worktreeDependencies.retry')}
        </Button>
      )}
    >
      {actionError}
    </ErrorNotice>
  );
}
