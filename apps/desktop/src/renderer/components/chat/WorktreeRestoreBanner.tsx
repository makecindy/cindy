import { ErrorNotice } from '@/components/ui/error-notice';
import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { isSharedTaskPeer } from '@cindy/device-link';
import { FolderX, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { extractIpcError } from '../../../shared/ipcError';
import { toast } from '@/lib/toast';
import { scheduleAfterNextPaint } from '@/lib/afterNextPaint';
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

type BannerPhase = 'hidden' | 'restorable' | 'restoring' | 'temporary' | 'continuing';
type BannerVariant = 'missing' | 'pending';
type AutoRestoreFailureReason = 'git-error' | 'references-unverified' | 'in-use' | 'state-changed';
type RestoreFailureReason = 'gone' | 'no-worktree' | AutoRestoreFailureReason | 'unknown';

const RESTORE_FAILURE_BY_IPC_CODE: ReadonlyMap<string, RestoreFailureReason> = new Map([
  ['WORKTREE_REFERENCES_UNVERIFIED', 'references-unverified'],
  ['WORKTREE_IN_USE', 'in-use'],
  ['WORKTREE_STATE_CHANGED', 'state-changed'],
]);

function worktreeNameFromPath(worktreePath: string): string {
  return worktreePath.split(/[\\/]/).filter(Boolean).pop() ?? '';
}

function restoreFailureKey(reason: RestoreFailureReason | undefined): string {
  switch (reason) {
    case 'gone':
      return 'chat.worktreeRestoreBanner.failures.gone';
    case 'no-worktree':
      return 'chat.worktreeRestoreBanner.failures.noWorktree';
    case 'references-unverified':
      return 'chat.worktreeRestoreBanner.failures.referencesUnverified';
    case 'in-use':
      return 'chat.worktreeRestoreBanner.failures.inUse';
    case 'state-changed':
      return 'chat.worktreeRestoreBanner.failures.stateChanged';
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
  canContinueInTemporaryWorkspace,
  className,
  style,
}: {
  sessionId: string;
  deviceId?: string | null;
  online: boolean;
  recheckKey?: string | null;
  canContinueInTemporaryWorkspace?: boolean;
  className?: string;
  style?: React.CSSProperties;
}) {
  const { t } = useTranslation();
  const refreshWorktreeForSession = useRefreshWorktreeForSession();
  const [phase, setPhase] = useState<BannerPhase>('hidden');
  const [variant, setVariant] = useState<BannerVariant>('missing');
  const [worktreePath, setWorktreePath] = useState('');
  const [autoRestoreFailure, setAutoRestoreFailure] = useState<AutoRestoreFailureReason | null>(null);
  const [offer, setOffer] = useState<{ sessionId: string; failureId: string } | null>(null);
  const markedSessionRef = useRef<string | null>(null);
  const lastStatusTargetRef = useRef<string | null>(null);
  const restoreGeneration = useRef(0);
  useLayoutEffect(() => () => {
    restoreGeneration.current += 1;
  }, [deviceId, online, sessionId, recheckKey]);

  const clearOwnAttentionFor = useCallback((target: string) => {
    if (markedSessionRef.current !== target) return;
    markedSessionRef.current = null;
    ackErrorAlertHandled(target);
    void refreshPendingAlerts();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setPhase('hidden');
    const targetKey = sessionId ? JSON.stringify([deviceId ?? null, sessionId]) : null;
    const isSameTargetRecheck = targetKey !== null && lastStatusTargetRef.current === targetKey;
    if (targetKey !== null) lastStatusTargetRef.current = targetKey;
    if (!sessionId || !online || isSharedTaskPeer(deviceId)) return;
    const runCheck = () => {
      if (cancelled) return;
      void (async () => {
        try {
          const api = window.electronAPI;
          const status = deviceId
            ? await api.deviceLink.invoke(deviceId, 'worktree:restore-status', [sessionId]) as Awaited<ReturnType<typeof api.worktreeRestoreStatus>>
            : await api.worktreeRestoreStatus(sessionId);
          if (cancelled) return;
          if (status?.state === 'gone' && status.confirmedMissing === true && !deviceId && !api.hostClientMode
            && recheckKey && !recheckKey.startsWith('WORKDIR_MISSING: ')) {
            setOffer({ sessionId, failureId: recheckKey });
            setPhase('temporary');
            return;
          }
          let nextVariant: BannerVariant;
          let failure: typeof autoRestoreFailure = null;
          if (status?.state === 'restorable') {
            if (status.autoRestoreFailed === false) return;
            nextVariant = 'missing';
            if (status.autoRestoreFailed) failure = status.autoRestoreFailureReason ?? 'git-error';
          } else if (status?.state === 'present' && status.hasSnapshot) {
            nextVariant = 'pending';
          } else {
            if (status?.state === 'present') clearWorktreeRestoreBannerDismissal(sessionId);
            return;
          }
          const nextPath = status.worktreePath ?? '';
          if (
            !failure &&
            isWorktreeRestoreBannerDismissed(
              sessionId,
              worktreeRestoreBannerSignature(nextVariant, nextPath),
            )
          ) {
            return;
          }
          setWorktreePath(nextPath);
          setVariant(nextVariant);
          setAutoRestoreFailure(failure);
          setPhase('restorable');
          markedSessionRef.current = sessionId;
          addSessionAttention(sessionId, 'error');
        } catch {
        }
      })();
    };
    const cancelDeferred = isSameTargetRecheck ? null : scheduleAfterNextPaint(runCheck);
    if (isSameTargetRecheck) runCheck();
    return () => {
      cancelled = true;
      cancelDeferred?.();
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
          setAutoRestoreFailure(null);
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
            message: t(restoreFailureKey(result.reason)),
          }),
        );
        setPhase('restorable');
      }
    } catch (error) {
      if (generation !== restoreGeneration.current) return;
      const code = extractIpcError(error)?.code;
      const reason = (code ? RESTORE_FAILURE_BY_IPC_CODE.get(code) : undefined) ?? 'unknown';
      toast.error(
        t('chat.worktreeRestoreBanner.failed', {
          message: t(restoreFailureKey(reason)),
        }),
      );
      setPhase('restorable');
    }
  }, [clearOwnAttentionFor, deviceId, refreshWorktreeForSession, sessionId, t]);

  if (!online || phase === 'hidden') return null;
  if (phase === 'temporary' || phase === 'continuing') {
    if (!canContinueInTemporaryWorkspace || deviceId || !offer || offer.sessionId !== sessionId || offer.failureId !== recheckKey) return null;
    const continueChat = async () => {
      const generation = restoreGeneration.current;
      setPhase('continuing');
      try {
        await window.electronAPI.maker.input.retryLastError(sessionId, { temporaryWorktreeFailureId: offer.failureId });
        if (generation === restoreGeneration.current) setPhase('hidden');
      } catch {
        if (generation !== restoreGeneration.current) return;
        toast.error(t('chat.worktreeRestoreBanner.temporaryFailed'));
        setPhase('temporary');
      }
    };
    return (
      <ErrorNotice
        className={cn('mx-auto', className)}
        style={style}
        data-testid="worktree-restore-banner"
        icon={<FolderX size={16} />}
        message={t('chat.worktreeRestoreBanner.temporaryMessage')}
        onDismiss={phase === 'temporary' ? () => setPhase('hidden') : undefined}
        dismissLabel={t('chat.worktreeRestoreBanner.dismissTitle')}
        actions={
          <Button size="sm" compact disabled={phase === 'continuing'} onClick={continueChat}>
            {t('chat.worktreeRestoreBanner.temporaryAction')}
          </Button>
        }
      />
    );
  }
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
          : autoRestoreFailure
            ? t('chat.worktreeRestoreBanner.textAutoRestoreFailed', {
                name,
                message: t(restoreFailureKey(autoRestoreFailure)),
              })
            : t('chat.worktreeRestoreBanner.text', { name })
      }
      onDismiss={() => {
        setPhase('hidden');
        if (!sessionId) return;
        if (autoRestoreFailure) {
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
