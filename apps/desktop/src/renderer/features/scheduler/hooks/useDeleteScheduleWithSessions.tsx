import { Button } from '@/components/ui/button';
import { useCallback, useEffect, useMemo, useState } from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { Archive, MessageSquare, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import type { Session } from '@/lib/ccAgent.types';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import * as sessionService from '@/lib/sessionService';
import { readSessionBatch } from '@/lib/sessionBatchRead';
import { makerChatStore } from '@/lib/makerChatStore';
import { discardDraft as discardComposerDraft } from '@/lib/composerDraftStore';
import { isAutomationGeneratedSession } from '@/features/cc-agent/lib/scheduledSessionGrouping';
import { isIpcErrorCode } from '../../../../shared/ipc-errors';
import {
  deleteScheduleOnDevice,
  getScheduleInflightCountOnDevice,
  listScheduleRunsOnDevice,
  listSchedulesOnDevice,
  removeProjectAutomationOnDevice,
} from '../lib/schedulerTransport';

const RUNS_PER_DELETE_PREVIEW_LIMIT = 10000;
const log = createLogger('DeleteScheduleWithSessions');

export type ScheduleGeneratedSessionDisposition = 'keep' | 'archive' | 'delete';

export interface DeleteScheduleTarget {
  id: string;
  name: string;
  deviceId?: string | null;
  source?: 'user' | 'project';
  workingDir?: string;
  projectConfigId?: string;
  knownSessionIds?: readonly string[];
  targetSessionId?: string;
}

export interface DeletedScheduleGeneratedSessionResult {
  target: DeleteScheduleTarget;
  disposition: ScheduleGeneratedSessionDisposition;
  sessionIds: readonly string[];
  affectedSessionIds: readonly string[];
  failedSessionIds: readonly string[];
}

export interface UseDeleteScheduleWithSessionsOptions {
  onDeleted?: (result: DeletedScheduleGeneratedSessionResult) => void | Promise<void>;
}

export function useDeleteScheduleWithSessions(options: UseDeleteScheduleWithSessionsOptions = {}) {
  const { t } = useTranslation();
  const { onDeleted } = options;
  const [target, setTarget] = useState<DeleteScheduleTarget | null>(null);
  const [disposition, setDisposition] = useState<ScheduleGeneratedSessionDisposition>('keep');
  const [loading, setLoading] = useState(false);
  const [sessionCount, setSessionCount] = useState<number | null>(null);
  const [inflightCount, setInflightCount] = useState<number | null>(null);

  const close = useCallback(() => {
    if (loading) return;
    setTarget(null);
  }, [loading]);

  const requestDeleteSchedule = useCallback((schedule: DeleteScheduleTarget) => {
    setDisposition('keep');
    setSessionCount(null);
    setInflightCount(null);
    setTarget(schedule);
  }, []);

  useEffect(() => {
    if (!target) return;
    let cancelled = false;
    void (async () => {
      const [sessionIds, inflight] = await Promise.all([
        collectGeneratedSessionIds(target),
        getScheduleInflightCountOnDevice(target.deviceId, target.id).catch(() => 0),
      ]);
      if (cancelled) return;
      setSessionCount(sessionIds.length);
      setInflightCount(inflight);
    })();
    return () => {
      cancelled = true;
    };
  }, [target]);

  const confirmDelete = useCallback(async () => {
    if (!target || loading) return;
    setLoading(true);
    try {
      const sessionIds = await collectGeneratedSessionIds(target);
      await deleteScheduleRecord(target);
      const failedSessionIds = await applyGeneratedSessionDisposition(
        sessionIds,
        disposition,
        target.deviceId,
      );
      const failed = new Set(failedSessionIds);
      const affectedSessionIds =
        disposition === 'keep' ? [] : sessionIds.filter((sessionId) => !failed.has(sessionId));
      try {
        await onDeleted?.({
          target,
          disposition,
          sessionIds,
          affectedSessionIds,
          failedSessionIds,
        });
      } catch (error) {
        log.error('[delete schedule] onDeleted failed', error);
      }
      setTarget(null);
      if (failedSessionIds.length > 0) {
        toast.error(
          t('scheduler.deleteDialog.sessionUpdatePartial', {
            ok: sessionIds.length - failedSessionIds.length,
            fail: failedSessionIds.length,
          }),
        );
      } else {
        toast.success(t('scheduler.toast.deleted'));
      }
    } catch (error) {
      toast.error(
        t('scheduler.toast.deleteFailed', {
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    } finally {
      setLoading(false);
    }
  }, [disposition, loading, onDeleted, target, t]);

  const dialog = (
    <DeleteScheduleWithSessionsDialog
      open={target !== null}
      target={target}
      disposition={disposition}
      sessionCount={sessionCount}
      inflightCount={inflightCount}
      loading={loading}
      onDispositionChange={setDisposition}
      onConfirm={confirmDelete}
      onCancel={close}
    />
  );

  return { requestDeleteSchedule, deleteScheduleDialog: dialog };
}

async function resolveBoundSessionId(target: DeleteScheduleTarget): Promise<string | undefined> {
  if (target.targetSessionId !== undefined) return target.targetSessionId;
  try {
    const list = await listSchedulesOnDevice(target.deviceId);
    return list?.find((s) => s?.id === target.id)?.targetSessionId;
  } catch {
    return undefined;
  }
}

const FILTER_DEGRADED_LOG_COOLDOWN_MS = 30_000;
const FILTER_DEGRADED_LOG_MAX_KEYS = 32;
const lastDegradedLogAtByKey = new Map<string, number>();

type FilterDegradedPhase = 'metadata_read' | 'filter_exception';

function shouldEmitDegradedLog(key: string, now: number): boolean {
  const prev = lastDegradedLogAtByKey.get(key);
  if (prev !== undefined && now - prev < FILTER_DEGRADED_LOG_COOLDOWN_MS) {
    return false;
  }
  if (lastDegradedLogAtByKey.size >= FILTER_DEGRADED_LOG_MAX_KEYS) {
    for (const [entryKey, ts] of lastDegradedLogAtByKey) {
      if (now - ts >= FILTER_DEGRADED_LOG_COOLDOWN_MS) {
        lastDegradedLogAtByKey.delete(entryKey);
      }
    }
    if (lastDegradedLogAtByKey.size >= FILTER_DEGRADED_LOG_MAX_KEYS) {
      const oldestKey = lastDegradedLogAtByKey.keys().next().value;
      if (oldestKey !== undefined) lastDegradedLogAtByKey.delete(oldestKey);
    }
  }
  lastDegradedLogAtByKey.set(key, now);
  return true;
}

function warnGeneratedSessionFilterDegraded(input: {
  phase: FilterDegradedPhase;
  code: string;
  remote: boolean;
  candidateCount: number;
  skippedCount: number;
}): void {
  const key = `${input.phase}:${input.code}:${input.remote ? 'remote' : 'local'}`;
  if (!shouldEmitDegradedLog(key, Date.now())) return;
  log.warn('[delete schedule] generated session filter degraded', {
    operation: 'delete_schedule_filter_generated_sessions',
    phase: input.phase,
    code: input.code,
    remote: input.remote,
    candidateCount: input.candidateCount,
    skippedCount: input.skippedCount,
  });
}

function isValidSessionMeta(
  expectedSessionId: string,
  session: Session | undefined,
): session is Session {
  return !!session && typeof session === 'object' && session.id === expectedSessionId;
}

function isConfirmedGeneratedSession(session: Session): boolean {
  if (session.status !== 'active' && session.status !== 'archived') return false;
  return isAutomationGeneratedSession(session);
}

async function filterConfirmedGeneratedSessionIds(
  candidateIds: readonly string[],
  deviceId?: string | null,
): Promise<string[]> {
  if (candidateIds.length === 0) return [];
  const remote = Boolean(deviceId);
  try {
    const results = await readSessionBatch(candidateIds, deviceId || undefined);
    const confirmed: string[] = [];
    let degradedCount = 0;
    let degradedCode: string | undefined;
    for (const result of results) {
      if (result.value === undefined) {
        if (result.errorCode !== 'NOT_FOUND') {
          degradedCount += 1;
          if (!degradedCode) {
            degradedCode = isIpcErrorCode(result.errorCode)
              ? result.errorCode
              : 'METADATA_READ_FAILED';
          }
        }
        continue;
      }
      if (!isValidSessionMeta(result.sessionId, result.value)) {
        degradedCount += 1;
        if (!degradedCode) degradedCode = 'INVALID_SESSION_META';
        continue;
      }
      if (isConfirmedGeneratedSession(result.value)) {
        confirmed.push(result.sessionId);
      }
    }
    if (degradedCount > 0) {
      warnGeneratedSessionFilterDegraded({
        phase: 'metadata_read',
        code: degradedCode ?? 'METADATA_READ_FAILED',
        remote,
        candidateCount: candidateIds.length,
        skippedCount: degradedCount,
      });
    }
    return confirmed;
  } catch (error) {
    warnGeneratedSessionFilterDegraded({
      phase: 'filter_exception',
      code: extractIpcError(error)?.code ?? 'METADATA_FILTER_FAILED',
      remote,
      candidateCount: candidateIds.length,
      skippedCount: candidateIds.length,
    });
    return [];
  }
}

async function collectGeneratedSessionIds(target: DeleteScheduleTarget): Promise<string[]> {
  const boundSessionId = await resolveBoundSessionId(target);
  const ids = new Set<string>();
  const shouldKeep = (id: string | undefined): id is string =>
    !!id && id !== boundSessionId;
  for (const id of target.knownSessionIds ?? []) {
    if (shouldKeep(id)) ids.add(id);
  }
  const runs = await listScheduleRunsOnDevice(
    target.deviceId,
    target.id,
    RUNS_PER_DELETE_PREVIEW_LIMIT,
  );
  for (const run of runs) {
    if (shouldKeep(run.sessionId)) ids.add(run.sessionId);
  }
  return filterConfirmedGeneratedSessionIds([...ids], target.deviceId);
}

async function deleteScheduleRecord(target: DeleteScheduleTarget): Promise<void> {
  if (target.source === 'project' && target.workingDir && target.projectConfigId) {
    await removeProjectAutomationOnDevice(target.deviceId, {
      workingDir: target.workingDir,
      id: target.projectConfigId,
    });
    return;
  }
  await deleteScheduleOnDevice(target.deviceId, target.id);
}

async function applyGeneratedSessionDisposition(
  sessionIds: readonly string[],
  disposition: ScheduleGeneratedSessionDisposition,
  deviceId?: string | null,
): Promise<string[]> {
  if (disposition === 'keep') return [];
  const failed: string[] = [];
  for (const sessionId of sessionIds) {
    try {
      makerChatStore.closeSessionQuery(sessionId);
      if (deviceId) {
        await sessionService.patchMeta(
          sessionId,
          disposition === 'archive' ? { status: 'archived', pinnedAt: null } : { status: 'deleted' },
          { kind: 'device-link', deviceId },
        );
      } else if (disposition === 'archive') {
        await sessionService.update(sessionId, { status: 'archived', pinnedAt: null });
      } else {
        await sessionService.update(sessionId, { status: 'deleted' });
        void window.electronAPI.cleanupSessionImages(sessionId).catch(() => undefined);
      }
      makerChatStore.purgeSession(sessionId, { archived: disposition === 'archive' });
      if (disposition === 'delete') discardComposerDraft(sessionId);
    } catch {
      failed.push(sessionId);
    }
  }
  return failed;
}

interface DeleteScheduleWithSessionsDialogProps {
  open: boolean;
  target: DeleteScheduleTarget | null;
  disposition: ScheduleGeneratedSessionDisposition;
  sessionCount: number | null;
  inflightCount: number | null;
  loading: boolean;
  onDispositionChange: (value: ScheduleGeneratedSessionDisposition) => void;
  onConfirm: () => void;
  onCancel: () => void;
}

function DeleteScheduleWithSessionsDialog({
  open,
  target,
  disposition,
  sessionCount,
  inflightCount,
  loading,
  onDispositionChange,
  onConfirm,
  onCancel,
}: DeleteScheduleWithSessionsDialogProps) {
  const { t } = useTranslation();
  const options = useMemo(
    () => [
      {
        value: 'keep' as const,
        icon: MessageSquare,
        title: t('scheduler.deleteDialog.option.keep.title'),
        description: t('scheduler.deleteDialog.option.keep.description'),
      },
      {
        value: 'archive' as const,
        icon: Archive,
        title: t('scheduler.deleteDialog.option.archive.title'),
        description: t('scheduler.deleteDialog.option.archive.description'),
      },
      {
        value: 'delete' as const,
        icon: Trash2,
        title: t('scheduler.deleteDialog.option.delete.title'),
        description: t('scheduler.deleteDialog.option.delete.description'),
      },
    ],
    [t],
  );

  return (
    <AlertDialog.Root
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
    >
      <AlertDialog.Portal>
        <AlertDialog.Overlay
          className={cn(
            'modal-scrim fixed inset-0 z-modal',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        />
        <AlertDialog.Content
          className={cn(
            'modal-panel fixed left-1/2 top-1/2 z-modal -translate-x-1/2 -translate-y-1/2',
            'w-full max-w-[460px] p-4',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
          onEscapeKeyDown={(event) => {
            if (loading) event.preventDefault();
          }}
        >
          <AlertDialog.Title className="text-lg font-medium text-[var(--confirm-title)]">
            {target
              ? t('scheduler.deleteDialog.title', { name: target.name })
              : t('scheduler.deleteDialog.titleFallback')}
          </AlertDialog.Title>
          <AlertDialog.Description className="mt-2 text-sm leading-relaxed text-[var(--confirm-desc)]">
            {t('scheduler.deleteDialog.description')}
          </AlertDialog.Description>

          <div className="mt-3 rounded-lg border border-[var(--cmd-palette-border)] px-3 py-2 text-xs leading-relaxed text-[var(--cmd-palette-item-meta)]">
            {sessionCount === null
              ? t('scheduler.deleteDialog.sessionCountPending')
              : t('scheduler.deleteDialog.sessionCount', { count: sessionCount })}
            {inflightCount && inflightCount > 0
              ? ` · ${t('scheduler.deleteDialog.inflightCount', { count: inflightCount })}`
              : ''}
          </div>

          <div
            role="radiogroup"
            aria-label={t('scheduler.deleteDialog.optionAria')}
            className="mt-4 flex flex-col gap-2"
          >
            {options.map((option) => {
              const selected = disposition === option.value;
              const Icon = option.icon;
              const destructive = option.value === 'delete';
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={loading}
                  onClick={() => onDispositionChange(option.value)}
                  className={cn(
                    'flex min-h-[64px] w-full items-start gap-3 rounded-lg border px-3 py-2.5 text-left',
                    'transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring-soft)]',
                    selected
                      ? 'border-[var(--settings-source-meta)] bg-[var(--chat-input-chip-bg)]'
                      : 'border-[var(--cmd-palette-border)] bg-transparent hover:bg-[var(--surface-hover)]',
                    loading && 'cursor-default opacity-70',
                  )}
                >
                  <span
                    className={cn(
                      'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full',
                      'bg-[var(--chat-input-chip-bg)] text-[var(--cmd-palette-item-meta)]',
                      destructive && selected && 'text-[hsl(var(--destructive))]',
                    )}
                  >
                    <Icon size={14} strokeWidth={2} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={cn(
                        'block text-sm font-medium text-[var(--msg-assistant-text)]',
                        destructive && selected && 'text-[hsl(var(--destructive))]',
                      )}
                    >
                      {option.title}
                    </span>
                    <span className="mt-0.5 block text-xs leading-relaxed text-[var(--cmd-palette-item-meta)]">
                      {option.description}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          <div className="mt-6 flex justify-end gap-2.5">
            <AlertDialog.Cancel asChild>
              <Button
                variant="secondary"
                size="lg"
                type="button"
                disabled={loading}
                onClick={onCancel}
              >
                {t('scheduler.confirm.delete.cancel')}
              </Button>
            </AlertDialog.Cancel>
            <Button
              variant="cta"
              size="lg"
              loading={loading}
              type="button"
              disabled={loading}
              onClick={onConfirm}
            >
              {disposition === 'delete'
                ? t('scheduler.deleteDialog.confirmDeleteSessions')
                : t('scheduler.deleteDialog.confirm')}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
