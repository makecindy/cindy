import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { GitBranch, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { ErrorNotice } from '@/components/ui/error-notice';
import { Button } from '@/components/ui/button';
import {
  useRefreshWorktreeForSession,
  useWorktreeForSession,
} from '@/contexts/WorktreeContext';
import {
  clearWorktreeBaseStaleBannerDismissal,
  dismissWorktreeBaseStaleBanner,
  isWorktreeBaseStaleBannerDismissed,
} from '@/lib/worktreeBaseStaleBannerDismissal';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  formatWorktreeBaseTargetLabel,
  worktreeBaseStaleSignature,
  type WorktreeBaseRefreshBlockedReason,
  type WorktreeBaseStaleCode,
  type WorktreeBaseStaleInfo,
} from '../../../shared/worktreeBaseRefresh';

interface StaleBannerState {
  staleBase: WorktreeBaseStaleInfo;
  sourceBranch: string;
  branch: string;
  name: string;
  pendingCommit?: boolean;
}

interface BlockedNoticeState {
  blockedReason: WorktreeBaseRefreshBlockedReason;
  targetRef?: string;
  behindCommits?: number;
  aheadCommits?: number;
}

function staleReasonMessageKey(code: WorktreeBaseStaleCode): string {
  switch (code) {
    case 'network':
      return 'chat.worktreeBaseStaleBanner.reasons.network';
    case 'auth':
      return 'chat.worktreeBaseStaleBanner.reasons.auth';
    case 'timeout':
      return 'chat.worktreeBaseStaleBanner.reasons.timeout';
    case 'not-on-remote':
      return 'chat.worktreeBaseStaleBanner.reasons.notOnRemote';
    case 'local-ahead':
      return 'chat.worktreeBaseStaleBanner.reasons.localAhead';
    case 'no-default-branch':
      return 'chat.worktreeBaseStaleBanner.reasons.noDefaultBranch';
    default:
      return 'chat.worktreeBaseStaleBanner.reasons.unknown';
  }
}

function staleReasonHintKey(code: WorktreeBaseStaleCode): string {
  switch (code) {
    case 'network':
      return 'chat.worktreeBaseStaleBanner.hints.network';
    case 'auth':
      return 'chat.worktreeBaseStaleBanner.hints.auth';
    case 'timeout':
      return 'chat.worktreeBaseStaleBanner.hints.timeout';
    case 'not-on-remote':
      return 'chat.worktreeBaseStaleBanner.hints.notOnRemote';
    case 'local-ahead':
      return 'chat.worktreeBaseStaleBanner.hints.localAhead';
    case 'no-default-branch':
      return 'chat.worktreeBaseStaleBanner.hints.noDefaultBranch';
    default:
      return 'chat.worktreeBaseStaleBanner.hints.unknown';
  }
}

function blockedReasonKey(reason: WorktreeBaseRefreshBlockedReason): string {
  switch (reason) {
    case 'dirty':
      return 'chat.worktreeBaseStaleBanner.blocked.dirty';
    case 'unmerged':
      return 'chat.worktreeBaseStaleBanner.blocked.unmerged';
    case 'git-operation-in-progress':
      return 'chat.worktreeBaseStaleBanner.blocked.gitOperationInProgress';
    case 'local-commits':
      return 'chat.worktreeBaseStaleBanner.blocked.localCommits';
    case 'diverged':
      return 'chat.worktreeBaseStaleBanner.blocked.diverged';
    case 'detached-head':
      return 'chat.worktreeBaseStaleBanner.blocked.detachedHead';
    case 'branch-changed':
      return 'chat.worktreeBaseStaleBanner.blocked.branchChanged';
    case 'pending-checkout':
      return 'chat.worktreeBaseStaleBanner.blocked.pendingCheckout';
    case 'background-checkout':
      return 'chat.worktreeBaseStaleBanner.blocked.backgroundCheckout';
    case 'busy':
      return 'chat.worktreeBaseStaleBanner.blocked.busy';
    case 'no-remote':
      return 'chat.worktreeBaseStaleBanner.blocked.noRemote';
    case 'not-fast-forward':
      return 'chat.worktreeBaseStaleBanner.blocked.notFastForward';
    case 'no-worktree':
      return 'chat.worktreeBaseStaleBanner.blocked.noWorktree';
    default:
      return 'chat.worktreeBaseStaleBanner.blocked.statusCheckFailed';
  }
}

export function WorktreeBaseStaleBanner({
  sessionId,
  busy = false,
  className,
  style,
}: {
  sessionId: string;
  busy?: boolean;
  className?: string;
  style?: React.CSSProperties;
}) {
  const { t } = useTranslation();
  const worktree = useWorktreeForSession(sessionId, { includeInvalid: true });
  const refreshWorktreeForSession = useRefreshWorktreeForSession();
  const [banner, setBanner] = useState<StaleBannerState | null>(null);
  const [blocked, setBlocked] = useState<BlockedNoticeState | null>(null);
  const [retrying, setRetrying] = useState(false);
  const generationRef = useRef(0);

  useLayoutEffect(() => {
    setRetrying(false);
    setBlocked(null);
    return () => {
      generationRef.current += 1;
    };
  }, [sessionId]);

  useEffect(() => {
    let cancelled = false;
    setBlocked(null);
    if (!sessionId || !worktree) {
      setBanner(null);
      return;
    }
    const readStatus = window.electronAPI?.worktreeBaseStatus;
    if (!readStatus) {
      setBanner(null);
      return;
    }
    void readStatus(sessionId)
      .then((status) => {
        if (cancelled) return;
        if (!status || status.state !== 'stale') {
          clearWorktreeBaseStaleBannerDismissal(sessionId);
          setBanner(null);
          return;
        }
        const sig = worktreeBaseStaleSignature(status.staleBase);
        if (isWorktreeBaseStaleBannerDismissed(sessionId, sig)) {
          setBanner(null);
          return;
        }
        setBanner({
          staleBase: status.staleBase,
          sourceBranch: status.sourceBranch,
          branch: status.branch,
          name: status.name,
          pendingCommit: status.pendingCommit,
        });
      })
      .catch(() => {
        if (!cancelled) setBanner(null);
      });
    return () => {
      cancelled = true;
    };
  }, [sessionId, worktree]);

  const handleRetry = useCallback(async () => {
    const refreshBase = window.electronAPI?.worktreeRefreshBase;
    if (!sessionId || !refreshBase || retrying) return;
    const targetSession = sessionId;
    const generation = generationRef.current;
    setRetrying(true);
    try {
      const result = await refreshBase(targetSession);
      if (generation !== generationRef.current) return;
      if (result.ok) {
        clearWorktreeBaseStaleBannerDismissal(targetSession);
        setBanner(null);
        setBlocked(null);
        const target = formatWorktreeBaseTargetLabel(
          { targetRef: result.targetRef },
          banner?.sourceBranch,
        );
        if (result.status === 'updated') {
          toast.success(
            result.updatedCommits && result.updatedCommits > 0
              ? t('chat.worktreeBaseStaleBanner.updatedWithCount', {
                  target,
                  count: result.updatedCommits,
                })
              : t('chat.worktreeBaseStaleBanner.updated', { target }),
          );
        } else {
          toast.success(t('chat.worktreeBaseStaleBanner.upToDate', { target }));
        }
        void refreshWorktreeForSession(targetSession);
      } else if (result.status === 'fetch-failed') {
        setBlocked(null);
        setBanner((current) =>
          current
            ? { ...current, staleBase: result.staleBase }
            : {
                staleBase: result.staleBase,
                sourceBranch: worktree?.sourceBranch ?? '',
                branch: worktree?.branch ?? '',
                name: worktree?.name ?? '',
                pendingCommit: Boolean(worktree?.pendingCommit),
              },
        );
        const target = formatWorktreeBaseTargetLabel(result.staleBase, banner?.sourceBranch);
        toast.error(t(staleReasonMessageKey(result.staleBase.code), { target }));
      } else {
        setBlocked({
          blockedReason: result.blockedReason,
          targetRef: result.targetRef,
          behindCommits: result.behindCommits,
          aheadCommits: result.aheadCommits,
        });
        toast.warning(t(blockedReasonKey(result.blockedReason)));
      }
    } catch {
      if (generation !== generationRef.current) return;
      toast.error(t('chat.worktreeBaseStaleBanner.retryInvokeFailed'));
    } finally {
      if (generation === generationRef.current) {
        setRetrying(false);
      }
    }
  }, [banner?.sourceBranch, refreshWorktreeForSession, retrying, sessionId, t, worktree]);

  if (!banner) return null;

  const target = formatWorktreeBaseTargetLabel(
    blocked?.targetRef ? { targetRef: blocked.targetRef } : banner.staleBase,
    banner.sourceBranch,
  );
  const message = blocked
    ? t('chat.worktreeBaseStaleBanner.fetchedNotFastForwardedTitle', { target })
    : t(staleReasonMessageKey(banner.staleBase.code), { target });
  const description = blocked
    ? t(blockedReasonKey(blocked.blockedReason))
    : t(staleReasonHintKey(banner.staleBase.code), { target });
  const details = blocked ? undefined : banner.staleBase.errorSummary;
  const retryDisabled = busy || Boolean(banner.pendingCommit);

  return (
    <ErrorNotice
      tone="warning"
      className={cn('mx-auto', className)}
      style={style}
      data-testid="worktree-base-stale-banner"
      icon={<GitBranch size={16} />}
      message={message}
      description={description}
      details={details}
      detailsCopyable={Boolean(details)}
      detailsShowLabel={t('chat.worktreeBaseStaleBanner.showDetails')}
      detailsHideLabel={t('chat.worktreeBaseStaleBanner.hideDetails')}
      onDismiss={() => {
        dismissWorktreeBaseStaleBanner(sessionId, worktreeBaseStaleSignature(banner.staleBase));
        setBanner(null);
        setBlocked(null);
      }}
      dismissLabel={t('chat.worktreeBaseStaleBanner.dismissTitle')}
      actions={
        <Button
          size="sm"
          compact
          onClick={() => void handleRetry()}
          loading={retrying}
          disabled={retryDisabled}
          title={
            busy
              ? t('chat.worktreeBaseStaleBanner.retryDisabledBusy')
              : banner.pendingCommit
                ? t('chat.worktreeBaseStaleBanner.blocked.pendingCheckout')
                : t('chat.worktreeBaseStaleBanner.retryTitle')
          }
        >
          <RefreshCw size={12} />
          {retrying
            ? t('chat.worktreeBaseStaleBanner.retrying')
            : t('chat.worktreeBaseStaleBanner.retryAction')}
        </Button>
      }
    />
  );
}
