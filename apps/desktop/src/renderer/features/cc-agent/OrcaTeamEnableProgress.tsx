import * as Dialog from '@radix-ui/react-dialog';
import { useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { getWorkerCreationErrorMessage } from './collaborationErrors';
import { orcaTeamEnableRuns, type TeamEnableRun } from './orcaTeamEnableRun';
import { isOrcaTeamModeEnabled } from './orcaTeamMode';

export function OrcaTeamEnableProgress({ run, onBackground, onDismiss, onDone, onEdit }: {
  run: TeamEnableRun;
  onBackground: () => void;
  onDismiss: () => void;
  onDone: () => Promise<void>;
  onEdit?: () => void;
}) {
  const { t } = useTranslation();
  const { queue, members } = run;
  const leadInputSent = useSyncExternalStore(orcaTeamEnableRuns.subscribe, () => orcaTeamEnableRuns.hasSentLeadInput(run));
  const firstAssignmentConfirmed = useSyncExternalStore(orcaTeamEnableRuns.subscribe, () => orcaTeamEnableRuns.hasConfirmedFirstAssignment(run));
  const appendedAssignmentReceipts = useSyncExternalStore(orcaTeamEnableRuns.subscribe, () => orcaTeamEnableRuns.getAppendedAssignmentReceipts(run));
  const snapshot = useSyncExternalStore(queue.subscribe, queue.getSnapshot);
  useSyncExternalStore(revokedDevicesStore.subscribe, revokedDevicesStore.getSnapshot);
  const [checking, setChecking] = useState(false);
  const [checked, setChecked] = useState(false);
  const [completing, setCompleting] = useState(false);
  const running = snapshot.status !== 'finished';
  const canRetry = isOrcaTeamModeEnabled();
  const uncertain = snapshot.members.some(({ progress }) => progress.status === 'uncertain');
  const createdCount = snapshot.members.filter(({ progress }) => progress.status === 'created').length;
  const aboveSoftLimit = snapshot.members.some(({ progress }) => progress.status === 'created' && progress.softLimitExceeded);
  const retryable = snapshot.members.filter(({ id }) => canRetry && queue.canRetry(id));

  return (
    <Dialog.Root open onOpenChange={(next) => { if (!next) (running ? onBackground : onDismiss)(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal flex items-center justify-center" style={WINDOW_NO_DRAG_STYLE}>
          <Dialog.Content
            className="modal-panel relative z-raised flex max-h-[calc(100dvh-32px)] w-[min(540px,calc(100vw-32px))] flex-col gap-4 p-5 outline-none"
            onPointerDownOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => {
              if (event.isComposing || event.keyCode === 229) event.preventDefault();
            }}
            style={WINDOW_NO_DRAG_STYLE}
          >
            <header className="min-w-0">
              <Dialog.Title className="text-16 font-medium">
                {t('orca.teamProgress.title')}
              </Dialog.Title>
              <Dialog.Description className="mt-1 text-13 text-[var(--text-secondary)]" aria-live="polite">
                {t('orca.teamProgress.summary', { created: createdCount, total: members.length })}
              </Dialog.Description>
            </header>
            {aboveSoftLimit && <p className="text-12 text-[var(--warning-fg)]">{t('orca.teamProgress.softLimitExceeded')}</p>}
            <ul className="min-h-0 flex-1 divide-y divide-[var(--border-default)] overflow-y-auto overscroll-contain">
              {snapshot.members.map(({ id, label, progress }, index) => {
                const { form } = members[index];
                const failure = progress.status === 'not-created' || progress.status === 'uncertain';
                const candidate = snapshot.reconciliation?.find(match => match.memberId === id);
                const outcome = progress.status === 'created' ? progress.dispatchOutcome : undefined;
                const accepted = (index === 0 && firstAssignmentConfirmed)
                  || (progress.status === 'created' && appendedAssignmentReceipts.has(progress.workerSessionId))
                  || (outcome?.kind === 'session-dispatch' && outcome.dispatched);
                const rejected = outcome?.kind === 'host-send' && outcome.code !== 'DELIVERY_UNKNOWN'
                  || outcome?.kind === 'session-dispatch' && !outcome.dispatched;
                return (
                  <li key={id} className="flex min-w-0 flex-wrap items-start justify-between gap-2 py-3">
                    <div className="min-w-0 flex-1">
                      <div className="break-words text-13 font-medium">{label ?? form.role}</div>
                      <div className="break-words text-12 text-[var(--text-secondary)]">
                        {form.executionDeviceName ?? t('orca.createWorker.thisComputer')}
                      </div>
                      {failure && <p className="mt-1 break-words text-12 text-[var(--warning-fg)]">
                        {getWorkerCreationErrorMessage(progress.error.cause, t, form, Boolean(form.executionDeviceId))}
                      </p>}
                      {progress.status === 'created' && form.initialTask && progress.dispatched !== true && !accepted && (
                        <p className="mt-1 text-12 text-[var(--warning-fg)]">
                          {t(rejected ? 'orca.teamProgress.initialInstructionNotSent' : 'orca.teamProgress.initialInstructionUnconfirmed')}
                        </p>
                      )}
                      {progress.status === 'not-started' && (
                        <p className="mt-1 text-12 text-[var(--text-secondary)]">
                          {t(`orca.teamProgress.reason.${progress.reason}`)}
                        </p>
                      )}
                      {candidate && <p className="mt-1 break-words text-12 text-[var(--text-secondary)]">
                        {t('orca.teamProgress.rosterCandidate', { name: candidate.worker.label })}
                      </p>}
                    </div>
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <span className="text-12 text-[var(--text-secondary)]">{t(`orca.teamProgress.status.${progress.status}`)}</span>
                      {retryable.some(member => member.id === id) && (
                        <Button variant="secondary" size="sm" disabled={completing} onClick={() => void queue.retry([id])}>
                          {t('orca.teamProgress.retry')}
                        </Button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
            {checked && !checking && uncertain && !snapshot.reconciliation?.length && (
              <p role="status" className="text-12 text-[var(--text-secondary)]">
                {t(snapshot.reconciliation === null ? 'orca.teamProgress.rosterUnavailable' : 'orca.teamProgress.noCandidates')}
              </p>
            )}
            <footer className="flex flex-wrap items-center justify-end gap-2">
              {leadInputSent && <p role="status" className="mr-auto text-12 text-[var(--text-secondary)]">
                {t('orca.newTaskTeam.firstMessageSent')}
              </p>}
              {!running && uncertain && (
                <Button variant="secondary" size="sm" loading={checking} onClick={() => {
                  setChecking(true);
                  void queue.reconcileUncertain().finally(() => { setChecking(false); setChecked(true); });
                }}>
                  {t('orca.teamProgress.reconcile')}
                </Button>
              )}
              {onEdit && queue.canEditFailedEnable() && (
                <Button variant="secondary" size="sm" onClick={onEdit}>{t('orca.teamProgress.edit')}</Button>
              )}
              {retryable.length > 1 && (
                <Button variant="secondary" size="sm" disabled={completing} onClick={() => void queue.retry()}>
                  {t('orca.teamProgress.retryFailed')}
                </Button>
              )}
              <Button variant="cta" palette="confirmation" size="sm" loading={completing} onClick={running ? onBackground : () => {
                setCompleting(true);
                void onDone().finally(() => setCompleting(false));
              }}>
                {t(running ? 'orca.teamProgress.background' : 'orca.teamProgress.done')}
              </Button>
            </footer>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
