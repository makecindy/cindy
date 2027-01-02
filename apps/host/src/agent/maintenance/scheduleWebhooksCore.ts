import path from 'node:path';
import { isGithubPrTriggerUrl, schedulePrTriggers, type Schedule, type Scheduler } from '@cindy/maker-scheduler';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ScheduleWebhookCore, type ScheduleWebhookHostOptions, type WebhookLogger } from '../../../../desktop/src/main/scheduler-host/webhook/scheduleWebhookCore.js';
import { createWebhookManagementCore } from '../../../../desktop/src/main/maker-ipc/webhookManagementCore.js';
import { admittedOperation, type AdmissionLease, type DomainAdmission } from './admissionCore.js';

export const needsCloudEvents = (schedule: Schedule): boolean =>
  schedule.status !== 'expired' && ((!!schedule.webhookTrigger && schedule.webhookTrigger.source?.preset !== 'plugin')
  || schedulePrTriggers(schedule).some(rule => isGithubPrTriggerUrl(rule.url)));

export function createScheduleWebhooksCore(admission: DomainAdmission | undefined, resources: {
  scheduler: Scheduler;
  ownerRoot: string;
  credentials: { encrypt(value: string): string; decrypt(value: string): string } | null;
  logger: WebhookLogger;
  options: ScheduleWebhookHostOptions;
  lifetime: AdmissionLease;
  remoteActive?(): boolean;
}) {
  const active = new AsyncLocalStorage<AdmissionLease>();
  const assertLifetimeAndOperation = (operation: AdmissionLease | null = active.getStore() ?? null) => {
    resources.lifetime.assertCurrent();
    operation?.assertCurrent();
  };
  const remote = resources.options.remote;
  let receiver: ScheduleWebhookCore | null = null;
  const actions = createWebhookManagementCore({
    withScheduler: work => work({ scheduler: resources.scheduler }),
    getScheduleWebhookHost: () => receiver,
    scheduleWebhookReceiver: () => receiver?.receiver() ?? 'unavailable',
    isDeviceLinkInvoke: () => false, assertCurrent: assertLifetimeAndOperation,
  });
  let transition: Promise<void> = Promise.resolve();
  function serialize(work: () => Promise<void>) {
    const next = transition.then(work);
    transition = next.catch(() => undefined);
    return next;
  }
  return {
    start: (lease: AdmissionLease) => serialize(async () => {
      lease.assertCurrent();
      assertLifetimeAndOperation();
      if (receiver) return;
      let starting: AdmissionLease | undefined = lease;
      const assertCurrent = (operation?: AdmissionLease | null) => {
        assertLifetimeAndOperation(operation);
        starting?.assertCurrent();
      };
      const isAdmitted = () => {
        try { assertCurrent(); return true; }
        catch { return false; }
      };
      const credentials = resources.credentials;
      const next = new ScheduleWebhookCore(resources.scheduler, resources.logger, {
        assertCurrent,
        dataDir: path.join(resources.ownerRoot, 'schedule-webhooks'),
        secureStorageAvailable: () => credentials !== null,
        encryptString(value) {
          if (!credentials) throw new Error('CREDENTIAL_STORE_UNAVAILABLE');
          return Buffer.from(credentials.encrypt(value), 'base64');
        },
        decryptString(bytes) {
          if (!credentials) throw new Error('CREDENTIAL_STORE_UNAVAILABLE');
          return credentials.decrypt(bytes.toString('base64'));
        },
      }, {
        ...resources.options,
        remote: remote && {
          ...remote, isAdmitted,
          isSignedIn: () => (resources.remoteActive?.() ?? true) && remote.isSignedIn(),
          runInReceiverContext: work => active.exit(work),
          getAccessToken: () => { assertCurrent(); return remote.getAccessToken(); },
          refreshAccessToken: () => { assertCurrent(); return remote.refreshAccessToken(); },
          fetch: (input, init, beforeDispatch) => {
            const operation = active.getStore() ?? null;
            assertCurrent(operation);
            return remote.fetch(input, init, () => {
              assertCurrent(operation);
              beforeDispatch?.();
            });
          },
        },
      });
      try {
        await next.start();
        assertCurrent();
        starting = undefined;
        receiver = next;
      } catch (error) {
        await next.stop();
        throw error;
      }
    }),
    remoteChanged: () => receiver?.authChanged(false),
    githubEventsHealthy: (url: string) => receiver?.githubEventsHealthy(url) === true,
    status: (schedule: Schedule) => receiver?.status(schedule) ?? null,
    stop: () => serialize(async () => {
      const current = receiver;
      receiver = null;
      await current?.stop();
    }),
    operations: {
      'maker:schedule:webhook-account': admittedOperation(admission, 'maker:schedule:webhook-account', lease => active.run(lease, actions.account)),
      'maker:schedule:webhook-receiver': admittedOperation(admission, 'maker:schedule:webhook-receiver', lease => active.run(lease, actions.receiver)),
      'maker:schedule:webhook-status': admittedOperation(admission, 'maker:schedule:webhook-status', (lease, id: unknown) => active.run(lease, () => actions.status(id))),
      'maker:schedule:webhook-release': admittedOperation(admission, 'maker:schedule:webhook-release', (lease, id: unknown) => active.run(lease, () => actions.release(id))),
      'maker:schedule:webhook-restore': admittedOperation(admission, 'maker:schedule:webhook-restore', (lease, id: unknown) => active.run(lease, () => actions.restore(id))),
      'maker:schedule:webhook-rotate-url': admittedOperation(admission, 'maker:schedule:webhook-rotate-url', (lease, id: unknown) => active.run(lease, () => actions.rotateUrl(id))),
      'maker:schedule:webhook-set-secret': admittedOperation(admission, 'maker:schedule:webhook-set-secret', (lease, id: unknown, secret?: unknown) => active.run(lease, () => actions.setSecret(id, secret))),
    },
  };
}
