import { ErrorNotice } from '@/components/ui/error-notice';
import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { FolderX, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useRefreshWorktreeForSession } from '@/contexts/WorktreeContext';
import { addSessionAttention } from '@/lib/sessionAttentionStore';
import { ackErrorAlertHandled } from '@/lib/errorAlertAck';
import { refreshPendingAlerts } from '@/hooks/usePendingAlertAttention';
import {
  clearWorktreeRestoreBannerDismissal,
  dismissWorktreeRestoreBanner,
  isWorktreeRestoreBannerDismissed,
  worktreeRestoreBannerSignature,
} from '@/lib/worktreeRestoreBannerDismissal';

type BannerPhase = 'hidden' | 'restorable' | 'restoring';
type BannerVariant = 'missing' | 'pending';
type RestoreFailureReason = 'gone' | 'no-worktree' | 'git-error' | 'unknown';

function worktreeNameFromPath(worktreePath: string): string {
  return worktreePath.split(/[\\/]/).filter(Boolean).pop() ?? '';
}

function restoreFailureKey(reason: RestoreFailureReason | undefined): string {
  switch (reason) {
    case 'gone':
      return 'chat.worktreeRestoreBanner.failures.gone';
    case 'no-worktree':
      return 'chat.worktreeRestoreBanner.failures.noWorktree';
    case 'git-error':
      return 'chat.worktreeRestoreBanner.failures.gitError';
    default:
      return 'chat.worktreeRestoreBanner.failures.unknown';
  }
}

export function WorktreeRestoreBanner({
  sessionId,
  deviceId,
  online,
  recheckKey,
  className,
  style,
}: {
  sessionId: string;
  deviceId?: string | null;
  online: boolean;
  recheckKey?: string | null;
  className?: string;
  style?: React.CSSProperties;
}) {
  const { t } = useTranslation();
  const refreshWorktreeForSession = useRefreshWorktreeForSession();
  const [phase, setPhase] = useState<BannerPhase>('hidden');
  const [variant, setVariant] = useState<BannerVariant>('missing');
  const [worktreePath, setWorktreePath] = useState('');
  const [autoRestoreFailed, setAutoRestoreFailed] = useState(false);
  const markedSessionRef = useRef<string | null>(null);
  const restoreGeneration = useRef(0);
  useLayoutEffect(() => () => {
    restoreGeneration.current += 1;
  }, [deviceId, online, sessionId]);

  const clearOwnAttentionFor = useCallback((target: string) => {
    if (markedSessionRef.current !== target) return;
    markedSessionRef.current = null;
    ackErrorAlertHandled(target);
    void refreshPendingAlerts();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setPhase('hidden');
    if (!sessionId || !online) return;
    void (async () => {
      try {
        const api = window.electronAPI;
        const status = deviceId
          ? await api.deviceLink.invoke(deviceId, 'worktree:restore-status', [sessionId]) as Awaited<ReturnType<typeof api.worktreeRestoreStatus>>
          : await api.worktreeRestoreStatus(sessionId);
        if (cancelled) return;
        let nextVariant: BannerVariant;
        let nextAutoRestoreFailed = false;
        if (status?.state === 'restorable') {
          if (status.autoRestoreFailed === false) return;
          nextVariant = 'missing';
          nextAutoRestoreFailed = status.autoRestoreFailed === true;
        } else if (status?.state === 'present' && status.hasSnapshot) {
          nextVariant = 'pending';
        } else {
          if (status?.state === 'present') clearWorktreeRestoreBannerDismissal(sessionId);
          return;
        }
        const nextPath = status.worktreePath ?? '';
        if (
          !nextAutoRestoreFailed &&
          isWorktreeRestoreBannerDismissed(
            sessionId,
            worktreeRestoreBannerSignature(nextVariant, nextPath),
          )
        ) {
          return;
        }
        setWorktreePath(nextPath);
        setVariant(nextVariant);
        setAutoRestoreFailed(nextAutoRestoreFailed);
        setPhase('restorable');
        markedSessionRef.current = sessionId;
        addSessionAttention(sessionId, 'error');
      } catch {
      }
    })();
    return () => {
      cancelled = true;
      const marked = markedSessionRef.current;
      if (marked) {
        markedSessionRef.current = null;
        ackErrorAlertHandled(marked);
        void refreshPendingAlerts();
      }
    };
  }, [deviceId, online, recheckKey, sessionId]);

  const handleRestore = useCallback(async () => {
    const target = sessionId;
    const generation = restoreGeneration.current;
    setPhase('restoring');
    try {
      const api = window.electronAPI;
      const result = deviceId
        ? await api.deviceLink.invoke(deviceId, 'worktree:restore-for-session', [target]) as Awaited<ReturnType<typeof api.worktreeRestoreForSession>>
        : await api.worktreeRestoreForSession(target);
      if (generation !== restoreGeneration.current) return;
      if (result.ok) {
        if (result.snapshotApplied === false) {
          toast.warning(t('chat.worktreeRestoreBanner.restoredNoSnapshot'));
          setVariant('pending');
          setAutoRestoreFailed(false);
          setPhase('restorable');
        } else {
          toast.success(t('chat.worktreeRestoreBanner.restored'));
          setPhase('hidden');
          clearOwnAttentionFor(target);
          clearWorktreeRestoreBannerDismissal(target);
        }
        if (!deviceId) void refreshWorktreeForSession(target);
      } else {
        toast.error(
          t('chat.worktreeRestoreBanner.failed', {
            message: t(restoreFailureKey(result.reason as RestoreFailureReason | undefined)),
          }),
        );
        setPhase('restorable');
      }
    } catch {
      if (generation !== restoreGeneration.current) return;
      toast.error(
        t('chat.worktreeRestoreBanner.failed', {
          message: t('chat.worktreeRestoreBanner.failures.unknown'),
        }),
      );
      setPhase('restorable');
    }
  }, [clearOwnAttentionFor, deviceId, refreshWorktreeForSession, sessionId, t]);

  if (!online || phase === 'hidden') return null;
  const restoring = phase === 'restoring';
  const pending = variant === 'pending';
  const name = worktreeNameFromPath(worktreePath);

  return (
    <ErrorNotice
      className={cn('mx-auto', className)}
      style={style}
      data-testid="worktree-restore-banner"
      icon={<FolderX size={16} />}
      message={
        pending
          ? t('chat.worktreeRestoreBanner.textPendingSnapshot', { name })
          : autoRestoreFailed
            ? t('chat.worktreeRestoreBanner.textAutoRestoreFailed', {
                name,
                message: t('chat.worktreeRestoreBanner.failures.gitError'),
              })
            : t('chat.worktreeRestoreBanner.text', { name })
      }
      onDismiss={() => {
        setPhase('hidden');
        if (!sessionId) return;
        if (autoRestoreFailed) {
          clearOwnAttentionFor(sessionId);
          return;
        }
        dismissWorktreeRestoreBanner(
          sessionId,
          worktreeRestoreBannerSignature(variant, worktreePath),
        );
        clearOwnAttentionFor(sessionId);
      }}
      dismissLabel={t('chat.worktreeRestoreBanner.dismissTitle')}
      actions={
        <Button
          size="sm"
          compact
          onClick={() => void handleRestore()}
          loading={restoring}
          title={t('chat.worktreeRestoreBanner.restoreTitle')}
        >
          <RefreshCw size={12} />
          {pending
            ? t('chat.worktreeRestoreBanner.applySnapshotAction')
            : t('chat.worktreeRestoreBanner.restoreAction')}
        </Button>
      }
    />
  );
}
