import { captureCompanionSchedules, type CompanionScheduleSource } from '../agent/m8/companionSchedulesCore.js';
import type { createHostScheduler } from '../agent/scheduler.js';
import type { createHandoffProvisioningService } from '../../../desktop/src/main/worktree/handoffProvisioning.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createScheduleWebhooksCore } from '../agent/maintenance/scheduleWebhooksCore.js';

type HostScheduler = CompanionScheduleSource & Pick<ReturnType<typeof createHostScheduler>, 'createFromTemplate' | 'getSchedulerIfInitialized'>;
type Provisioning = Pick<ReturnType<typeof createHandoffProvisioningService>, 'retryProvisioning'>;
type WebhookResources = Parameters<typeof createScheduleWebhooksCore>[1];
type Lease = WebhookResources['lifetime'] & { assertDeliveryCurrent?(): void };
export type ReceiverPorts = Omit<WebhookResources, 'scheduler' | 'lifetime'>;

export function createMaintenanceServices(ports: {
  scheduler: HostScheduler;
  current(): Lease | null;
  holdGeneration(): number;
  assertWritable(): void;
  provisioning(): Provisioning | null;
  receiver(): ReceiverPorts | null;
}) {
  const schedulerWrites = new Set<Promise<unknown>>();
  function track<T>(work: Promise<T>) {
    schedulerWrites.add(work);
    return work.finally(() => schedulerWrites.delete(work));
  }
  let generation = 0;
  let draining: Promise<void> = Promise.resolve();
  let receiver: { lease: Lease; scheduler: WebhookResources['scheduler']; stop(): Promise<void>;
    handle: { start(): Promise<void>; stop(): Promise<void>; operations: ReturnType<typeof createScheduleWebhooksCore>['operations'] } } | null = null;
  function stopReceiver() {
    const previous = receiver;
    receiver = null;
    if (previous) draining = draining.then(previous.stop);
    return draining;
  }
  function retire() {
    generation++;
    return Promise.all([stopReceiver(), Promise.allSettled(schedulerWrites)]).then(() => {});
  }
  function capture() {
    const lease = ports.current();
    if (!lease) return null;
    const epoch = generation;
    const hold = ports.holdGeneration();
    const assertCurrent = () => {
      if (generation !== epoch || ports.current() !== lease || ports.holdGeneration() !== hold)
        throwIpcError('PRECONDITION_FAILED', 'Maintenance writer retired');
      lease.assertCurrent();
      ports.assertWritable();
    };
    try { assertCurrent(); } catch { return null; }
    const deliver = () => {
      if (ports.current() !== lease) throwIpcError('PRECONDITION_FAILED', 'Maintenance lease changed');
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    const provisioning = ports.provisioning();
    const scheduler = ports.scheduler.getSchedulerIfInitialized();
    const resources = ports.receiver();
    const checkScheduler = () => {
      assertCurrent();
      if (!scheduler || scheduler !== ports.scheduler.getSchedulerIfInitialized())
        throwIpcError('PRECONDITION_FAILED', 'Scheduler retired');
    };
    return {
      assertCurrent,
      deliver,
      getSchedulerIfInitialized() { assertCurrent(); return scheduler === ports.scheduler.getSchedulerIfInitialized() ? scheduler : null; },
      companionSchedules: () => captureCompanionSchedules(ports.scheduler, checkScheduler, track),
      createFromTemplate: scheduler && ((raw: unknown, authority: Parameters<HostScheduler['createFromTemplate']>[1]) => {
        checkScheduler();
        const work = ports.scheduler.createFromTemplate(raw, {
          check() { checkScheduler(); authority.check(); },
          deliver: () => { deliver(); authority.deliver(); },
        });
        return track(work);
      }),
      retryProvisioning: provisioning && (async (sessionId: string) => {
        const check = () => {
          assertCurrent();
          if (ports.provisioning() !== provisioning) throwIpcError('PRECONDITION_FAILED', 'Provisioning retired');
        };
        check();
        const value = await provisioning.retryProvisioning(sessionId, check);
        deliver();
        return value;
      }),
      webhookReceiver() {
        if (!scheduler) return null;
        checkScheduler();
        if (receiver) return receiver.lease === lease && receiver.scheduler === scheduler ? receiver.handle : null;
        if (!resources || resources !== ports.receiver()) return null;
        if (!resources.credentials || !resources.options.remote) return null;
        const pending = new Set<Promise<unknown>>();
        let stopped = false;
        const checkReceiver = () => {
          if (stopped || ports.receiver() !== resources) throwIpcError('PRECONDITION_FAILED', 'Webhook receiver retired');
          checkScheduler();
        };
        const core = createScheduleWebhooksCore({ async withLease(_, run) {
          checkReceiver();
          const job = run({ assertCurrent: checkReceiver });
          pending.add(job);
          try { const value = await job; deliver(); return value; }
          finally { pending.delete(job); }
        } }, { ...resources, scheduler, lifetime: { assertCurrent: checkReceiver } });
        const previousDrain = draining;
        let stoppedAt: Promise<void> | null = null;
        const handle = {
          async start() { await previousDrain; checkReceiver(); await core.start({ assertCurrent: checkReceiver }); },
          stop() {
            if (receiver?.handle === handle) {
              stopped = true;
              stoppedAt = stopReceiver();
            }
            return stoppedAt ?? draining;
          },
          operations: core.operations,
        };
        receiver = { lease, scheduler, handle, async stop() {
          stopped = true;
          await Promise.allSettled(pending);
          await core.stop();
        } };
        return handle;
      },
    };
  }
  return { capture, retire };
}
