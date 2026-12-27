import { captureCompanionSchedules, type CompanionScheduleSource } from '../agent/m8/companionSchedulesCore.js';
import type { createHostScheduler } from '../agent/scheduler.js';
import type { createHandoffProvisioningService, HandoffProvisioningService } from '../../../desktop/src/main/worktree/handoffProvisioning.js';
import { dismissWorktreeProvisioning, recordWorktreeProvisioningFailure } from '../../../desktop/src/main/worktree/worktreeMaintenanceInputCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createScheduleWebhooksCore } from '../agent/maintenance/scheduleWebhooksCore.js';
import { createPluginEventReceiverKeeper } from '../agent/maintenance/pluginEventReceiverCore.js';

type HostScheduler = CompanionScheduleSource & Pick<ReturnType<typeof createHostScheduler>, 'createFromTemplate' | 'getSchedulerIfInitialized'>
  & Partial<Pick<ReturnType<typeof createHostScheduler>, 'onStarted' | 'taskMoveBindings'>>;
type Provisioning = HandoffProvisioningService;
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
  pluginEventRetryMs?: number;
}) {
  const schedulerWrites = new Set<Promise<unknown>>();
  function track<T>(work: Promise<T>) {
    schedulerWrites.add(work);
    return work.finally(() => schedulerWrites.delete(work));
  }
  let generation = 0;
  let draining: Promise<void> = Promise.resolve();
  let receiver: { lease: Lease; scheduler: WebhookResources['scheduler']; full: boolean; stop(): Promise<void>;
    handle: { start(): Promise<void>; startPlugins(): Promise<void>; stop(): Promise<void>;
      operations: ReturnType<typeof createScheduleWebhooksCore>['operations'] } } | null = null;
  function stopReceiver() {
    const previous = receiver;
    receiver = null;
    if (previous) draining = draining.then(previous.stop);
    return draining;
  }
  function retire() {
    generation++;
    return Promise.all([stopReceiver(), Promise.allSettled(schedulerWrites)]).finally(() => keeper.ensure());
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
    const provision = <Args extends unknown[], T>(run: (service: Provisioning, check: () => void, ...args: Args) => Promise<T>) =>
      provisioning && (async (...args: Args) => {
        const check = () => {
          assertCurrent();
          if (ports.provisioning() !== provisioning) throwIpcError('PRECONDITION_FAILED', 'Provisioning retired');
        };
        check();
        const value = await run(provisioning, check, ...args);
        deliver();
        return value;
      });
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
      taskMoveBindings: scheduler && ports.scheduler.taskMoveBindings && ((owner: NonNullable<HostScheduler['taskMoveBindings']>) => ({
        restore(input: Parameters<typeof owner.restore>[0], move: Parameters<typeof owner.restore>[1], check: () => void) {
          checkScheduler();
          return track(owner.restore(input, move, () => { checkScheduler(); check(); }));
        },
        settle(id: string, decide: Parameters<typeof owner.settle>[1], check: () => void) {
          checkScheduler();
          return track(owner.settle(id, decide, () => { checkScheduler(); check(); }));
        },
      }))(ports.scheduler.taskMoveBindings),
      retryProvisioning: provision((service, check, sessionId: string) => service.retryProvisioning(sessionId, check)),
      recordProvisioningFailure: provision((service, check, input: unknown) =>
        recordWorktreeProvisioningFailure(input, () => service, check)),
      dismissProvisioning: provision((service, check, sessionId: unknown) =>
        dismissWorktreeProvisioning(sessionId, () => service, check)),
      async isPluginEventSchedule(id: unknown) {
        if (typeof id !== 'string' || !scheduler) return false;
        checkScheduler();
        return (await scheduler.get(id))?.webhookTrigger?.source?.preset === 'plugin';
      },
      webhookReceiver(scope: 'webhooks' | 'plugins' = 'webhooks') {
        if (!scheduler) return null;
        checkScheduler();
        if (receiver && (receiver.lease !== lease || receiver.scheduler !== scheduler)) {
          if (scope === 'webhooks') return null;
          void stopReceiver();
        }
        if (receiver) return scope === 'plugins' || receiver.full ? receiver.handle : null;
        if (!resources || resources !== ports.receiver()) return null;
        const full = Boolean(resources.credentials && resources.options.remote);
        if (scope === 'webhooks' && !full) return null;
        let remoteActive = false;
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
        } }, { ...resources, scheduler, lifetime: { assertCurrent: checkReceiver }, remoteActive: () => remoteActive });
        const previousDrain = draining;
        let stoppedAt: Promise<void> | null = null;
        const handle = {
          async start() {
            if (!full) throwIpcError('PRECONDITION_FAILED', 'Schedule webhooks are unavailable');
            const activating = !remoteActive;
            remoteActive = true;
            await previousDrain;
            checkReceiver();
            await core.start({ assertCurrent: checkReceiver });
            if (activating) core.remoteChanged();
          },
          async startPlugins() { await previousDrain; checkReceiver(); await core.start({ assertCurrent: checkReceiver }); },
          stop() {
            if (receiver?.handle === handle) {
              stopped = true;
              stoppedAt = stopReceiver();
            }
            return stoppedAt ?? draining;
          },
          operations: core.operations,
        };
        receiver = { lease, scheduler, full, handle, async stop() {
          stopped = true;
          await Promise.allSettled(pending);
          await core.stop();
        } };
        return handle;
      },
    };
  }
  const keeper = createPluginEventReceiverKeeper({
    start() {
      const handle = capture()?.webhookReceiver('plugins');
      return handle ? handle.startPlugins() : null;
    },
    waiting: () => ports.current() !== null && ports.receiver() !== null,
    retryMs: ports.pluginEventRetryMs,
    onError: error => ports.receiver()?.logger.warn?.('[schedule-webhook] plugin event receiver start failed', {
      error: error instanceof Error ? error.message : String(error),
    }),
  });
  ports.scheduler.onStarted?.(keeper.arm);
  return { capture, retire, pluginEventsIdle: keeper.idle };
}
