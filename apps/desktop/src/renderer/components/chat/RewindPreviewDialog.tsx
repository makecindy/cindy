import { ErrorNotice } from '@/components/ui/error-notice';
import { FileTypeIcon } from '@/components/ui/file-type-icon';
import { Button } from '@/components/ui/button';

import { useCallback, useEffect, useState } from 'react';
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { FileText, Undo2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import { cn } from '@/lib/utils';
import { Spinner } from '@/components/ui/spinner';
import { Tooltip } from '@/components/ui/tooltip';
import { ApiError } from '@/lib/httpClient';
import { rewindPreview, rewindCommit } from '@/lib/sessionService';
import type { Session } from '@/lib/ccAgent.types';

type DialogState =
  | { kind: 'running' }
  | { kind: 'batch-running' }
  | { kind: 'loading' }
  | {
      kind: 'default';
      filesChanged: string[];
      insertions: number;
      deletions: number;
    }
  | { kind: 'empty'; note?: string }
  | { kind: 'error'; errorText: string };

interface RewindPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sessionId: string;
  clientId: string;
  sessionRunning: boolean;
  queuedBatch?: boolean;
  onCommitted: (session: Session) => void;
}

export function RewindPreviewDialog({
  open,
  onOpenChange,
  sessionId,
  clientId,
  sessionRunning,
  queuedBatch = false,
  onCommitted,
}: RewindPreviewDialogProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<DialogState>(
    sessionRunning ? { kind: queuedBatch ? 'batch-running' : 'running' } : { kind: 'loading' },
  );
  const [committing, setCommitting] = useState(false);
  const [batchMessages, setBatchMessages] = useState<RewindFilesResultPayload['queuedBatchMessages']>();

  useEffect(() => {
    if (!open || committing) return;
    setBatchMessages(undefined);
    if (sessionRunning) {
      setState({ kind: queuedBatch ? 'batch-running' : 'running' });
      setCommitting(false);
      return;
    }
    let cancelled = false;
    setState({ kind: 'loading' });
    setCommitting(false);
    rewindPreview(sessionId, clientId)
      .then((result) => {
        if (cancelled) return;
        setBatchMessages(result.queuedBatchMessages);
        const files = result.filesChanged ?? [];
        if (result.canRewind && files.length > 0) {
          setState({
            kind: 'default',
            filesChanged: files,
            insertions: result.insertions ?? 0,
            deletions: result.deletions ?? 0,
          });
        } else if (result.canRewind && result.conversationOnly) {
          setState({
            kind: 'empty',
            note: result.gitSafetyDisabled
              ? t('chat.rewind.gitSafetyDisabledNotice')
              : t('chat.rewind.conversationOnlyNotice'),
          });
        } else if (result.canRewind) {
          setState({ kind: 'empty' });
        } else {
          setState({
            kind: 'empty',
            note: result.error || t('chat.rewind.noFilesToRollback'),
          });
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const code = err instanceof ApiError ? err.code : 'UNKNOWN';
        if (code === 'SESSION_RUNNING') {
          setState({ kind: queuedBatch ? 'batch-running' : 'running' });
          return;
        }
        const msg =
          code === 'NO_PRIOR_ASSISTANT'
            ? t('chat.rewind.errors.noPriorAssistantPreview')
            : code === 'NO_LIVE_QUERY'
            ? t('chat.rewind.errors.noLiveQuery')
            : err instanceof Error
            ? err.message
            : String(err);
        setState({ kind: 'error', errorText: msg });
      });
    return () => {
      cancelled = true;
    };
  }, [open, sessionId, clientId, sessionRunning, queuedBatch, committing, t]);

  const handleConfirm = useCallback(async () => {
    if (committing) return;
    if (state.kind !== 'running' && state.kind !== 'default' && state.kind !== 'empty') return;
    setCommitting(true);
    try {
      const session = await rewindCommit(sessionId, clientId, {
        stopIfRunning: true,
        ...(batchMessages?.length ? { confirmedBatchClientIds: batchMessages.map(row => row.clientId) } : {}),
        ...(state.kind === 'empty' ? { allowFileRestore: false } : {}),
      });
      onCommitted(session);
      onOpenChange(false);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : 'UNKNOWN';
      const msg =
        code === 'SESSION_RUNNING'
          ? t('chat.rewind.errors.sessionRunning')
          : code === 'NO_PRIOR_ASSISTANT'
          ? t('chat.rewind.errors.noPriorAssistantCommit')
          : t('chat.rewind.errors.commitGeneric');
      const { toast } = await import('@/lib/toast');
      toast.error(msg);
    } finally {
      setCommitting(false);
    }
  }, [committing, state.kind, sessionId, clientId, batchMessages, onCommitted, onOpenChange, t]);

  const canConfirm =
    (state.kind === 'running' || state.kind === 'default' || state.kind === 'empty') &&
    !committing;
  const batchRunning = state.kind === 'batch-running';
  const isError = state.kind === 'error' || batchRunning;

  return (
    <AlertDialog.Root open={open} onOpenChange={onOpenChange}>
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
            'w-[640px] p-5',
          )}
          style={{ WebkitAppRegion: 'no-drag' } as React.CSSProperties}
        >
          <div className="flex flex-col gap-1.5">
            <AlertDialog.Title className="text-18 font-medium text-[var(--confirm-title)]">
              {isError ? t('chat.rewind.dialog.titleError') : t('chat.rewind.dialog.title')}
            </AlertDialog.Title>
            <AlertDialog.Description className="text-14 leading-[1.5] text-[var(--cmd-palette-item-meta)]">
              {batchRunning
                ? t('chat.rewind.dialog.batchRunningNotice')
                : isError
                  ? t('chat.rewind.dialog.errorDescription')
                  : describeSummary(state, t)}
            </AlertDialog.Description>
          </div>

          {!batchRunning && <div className="mt-5">
            {state.kind === 'running' && <BodyRunning />}
            {state.kind === 'loading' && <BodyLoading />}
            {state.kind === 'default' && <BodyDefault files={state.filesChanged} />}
            {state.kind === 'empty' && <BodyEmpty note={state.note} />}
            {state.kind === 'error' && <BodyError errorText={state.errorText} />}
          </div>}


          {batchMessages?.length ? (
            <div className="mt-3 max-h-32 overflow-y-auto text-12 text-[var(--settings-section-desc)]">
              <div className="font-medium">{t('chat.rewind.dialog.queuedBatchMessages')}</div>
              <ol className="list-decimal pl-5">
                {batchMessages.map(row => <li key={row.clientId} className="whitespace-pre-wrap break-all">{row.content || row.clientId}</li>)}
              </ol>
            </div>
          ) : null}

          {state.kind === 'default' && (
            <div className="mt-3 text-12 text-[var(--settings-section-desc)]">
              {t('chat.rewind.dialog.summaryPrefix', { count: state.filesChanged.length })}
              <span className="text-[var(--diff-add-fg)]">+{state.insertions}</span>
              {' / '}
              <span className="text-[var(--diff-del-fg)]">−{state.deletions}</span>{' '}
              {t('chat.rewind.dialog.linesSuffix')}
            </div>
          )}

          {state.kind === 'error' && (
            <div className="mt-3 text-12 leading-[1.5] text-[var(--settings-section-desc)]">
              {t('chat.rewind.dialog.errorHint')}
            </div>
          )}

          <div className="mt-5 flex justify-end gap-2.5">
            {!isError ? (
              <>
                <AlertDialog.Cancel asChild>
                  <Button variant="secondary" size="lg" type="button"
                  >
                    {t('chat.rewind.dialog.cancel')}
                  </Button>
                </AlertDialog.Cancel>
                <Button
                  variant="cta"
                  size="lg"
                  loading={committing}
                  type="button"
                  onClick={handleConfirm}
                  disabled={!canConfirm}
                >
                  {committing ? (
                    <Spinner size={14} strokeWidth={2} />
                  ) : (
                    <Undo2 size={14} strokeWidth={2} />
                  )}
                  {committing
                    ? t(
                        state.kind === 'running'
                          ? 'chat.rewind.dialog.stoppingAndRewinding'
                          : 'chat.rewind.dialog.rewinding',
                      )
                    : t(
                        state.kind === 'running'
                          ? 'chat.rewind.dialog.confirmRunning'
                          : 'chat.rewind.dialog.confirm',
                      )}
                </Button>
              </>
            ) : (
              <AlertDialog.Cancel asChild>
                <Button variant="cta" size="lg" type="button"
                >
                  {t('chat.rewind.dialog.acknowledge')}
                </Button>
              </AlertDialog.Cancel>
            )}
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}

function BodyRunning() {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        'h-[240px] rounded-lg border border-[var(--board)]',
        'flex flex-col items-center justify-center gap-3 px-6 text-center',
        'text-13 text-[var(--cmd-palette-item-meta)]',
      )}
    >
      <Undo2 size={20} strokeWidth={1.5} className="text-[var(--settings-section-desc)]" />
      <div>{t('chat.rewind.dialog.runningNotice')}</div>
      <div className="text-12 text-[var(--settings-section-desc)]">
        {t('chat.rewind.dialog.runningQueueNotice')}
      </div>
    </div>
  );
}

function BodyLoading() {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        'h-[240px] rounded-lg border border-[var(--board)]',
        'flex flex-col items-center justify-center gap-3',
        'text-13 text-[var(--cmd-palette-item-meta)]',
      )}
    >
      <Spinner size={18} strokeWidth={2} className="text-[var(--status-bar-accent)]" />
      {t('chat.rewind.dialog.calculating')}
    </div>
  );
}

function BodyEmpty({ note }: { note?: string }) {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        'h-[240px] rounded-lg border border-[var(--board)]',
        'flex flex-col items-center justify-center gap-3 px-6 text-center',
        'text-13 text-[var(--cmd-palette-item-meta)]',
      )}
    >
      <FileText size={20} strokeWidth={1.5} className="text-[var(--settings-section-desc)]" />
      <div>{note ?? t('chat.rewind.dialog.noChanges')}</div>
      {note && (
        <div className="text-12 text-[var(--settings-section-desc)]">
          {t('chat.rewind.dialog.continueWillTruncate')}
        </div>
      )}
    </div>
  );
}

function BodyDefault({ files }: { files: string[] }) {
  const { t } = useTranslation();
  return (
    <div
      className={cn(
        'h-[240px] rounded-lg border border-[var(--board)]',
        'overflow-y-auto',
        'flex flex-col',
      )}
    >
      {files.map((path, idx) => (
        <Tooltip.Root key={`${idx}-${path}`}>
          <Tooltip.Trigger asChild>
            <div
              className={cn(
                'flex items-center gap-2 px-3 py-2.5',
                'cursor-default',
                idx > 0 && 'border-t border-[var(--board)]',
              )}
            >
              <FileTypeIcon name={path}
                size={14}
                className="shrink-0 text-[var(--cmd-palette-item-meta)]"
              />
              <span
                className={cn(
                  'flex-1 truncate font-mono text-13',
                  'text-[var(--settings-back-text)]',
                )}
              >
                {path}
              </span>
            </div>
          </Tooltip.Trigger>
          <Tooltip.Content>{t('chat.rewind.dialog.noPerFileDiff')}</Tooltip.Content>
        </Tooltip.Root>
      ))}
    </div>
  );
}

function BodyError({ errorText }: { errorText: string }) {
  return <ErrorNotice message={errorText} />;
}

function describeSummary(state: DialogState, t: TFunction): string {
  if (state.kind === 'running') {
    return t('chat.rewind.dialog.summaryRunning');
  }
  if (state.kind === 'default') {
    return t('chat.rewind.dialog.summaryDefault', { count: state.filesChanged.length });
  }
  if (state.kind === 'empty') {
    return state.note
      ? t('chat.rewind.dialog.summaryEmptyWithNote')
      : t('chat.rewind.dialog.summaryEmpty');
  }
  return t('chat.rewind.dialog.calculating');
}
