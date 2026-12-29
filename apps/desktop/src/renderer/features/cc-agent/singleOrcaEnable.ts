import type { TFunction } from 'i18next';

import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import type { RsbWindowCommandRouteResult } from '../../../shared/rightSidebarWindow';
import { getWorkerCreationErrorMessage, remoteWorkerProjectFailure } from './collaborationErrors';
import type { CreateWorkerForm } from './CreateWorkerPopover';
import { didOpenOrcaWorkersTab, revealOrcaWorkersWithRetry } from './lib/orcaWorkersRevealRetry';
import type { SingleEnableResult } from './orcaMemberCreation';

const log = createLogger('CCAgentSessionView');

interface SingleOrcaEnableInput {
  leadSessionId: string;
  form: CreateWorkerForm;
  remoteProject: boolean;
  remoteDevice: boolean;
  t: TFunction;
  enable: (beforeRequest: () => void) => Promise<SingleEnableResult>;
  revealWorkers?: () => Promise<RsbWindowCommandRouteResult>;
  closeWorkers: () => Promise<unknown>;
  setBusy: (busy: boolean) => void;
  selectWorker: () => void;
  restoreWorker: () => void;
  closeDialog: () => void;
  onEnabled: (leadSessionId: string) => void | Promise<void>;
}

export async function submitSingleOrcaEnable(input: SingleOrcaEnableInput): Promise<void> {
  const { form, remoteProject, remoteDevice, t } = input;
  let started = false;
  let workersTabOpened = false;
  let revealWorkersTab = Promise.resolve();
  try {
    const result = await input.enable(() => {
      started = true;
      input.setBusy(true);
      if (input.revealWorkers) {
        revealWorkersTab = revealOrcaWorkersWithRetry({ reveal: input.revealWorkers })
          .then((routeResult) => {
            workersTabOpened = didOpenOrcaWorkersTab(routeResult);
            if (routeResult === 'stale-context') {
              log.warn('revealOrcaWorkersTab remained stale after bounded retries', {
                sessionId: input.leadSessionId,
              });
            }
          })
          .catch((err) => {
            log.warn('revealOrcaWorkersTab failed before enableOrca', err);
          });
      }
      input.selectWorker();
      if (!remoteProject) input.closeDialog();
    });
    if (result.status !== 'single-complete') {
      if (!started && result.error.code === 'BUSY') return;
      throw result.error.cause;
    }
    await input.onEnabled(result.leadSessionId);
    await revealWorkersTab;
  } catch (err) {
    await revealWorkersTab;
    if (workersTabOpened) {
      void input.closeWorkers().catch((closeErr) => {
        log.warn('rollback closeOrcaWorkersTabAfterTeamEnd failed', closeErr);
      });
    }
    input.restoreWorker();
    log.error('enableOrca failed', err);
    if (remoteProject && remoteWorkerProjectFailure(err, form)) throw err;
    if (remoteProject) input.closeDialog();
    toast.error(getWorkerCreationErrorMessage(err, t, form, remoteDevice));
  } finally {
    if (started) input.setBusy(false);
  }
}
