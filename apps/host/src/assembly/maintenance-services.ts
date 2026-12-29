import { captureCompanionSchedules, type CompanionScheduleSource } from '../agent/m8/companionSchedulesCore.js';
import type { Schedule } from '@cindy/maker-scheduler';
import type { createHostScheduler } from '../agent/scheduler.js';
import type { createHandoffProvisioningService } from '../../../desktop/src/main/worktree/handoffProvisioning.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createScheduleWebhooksCore, needsCloudEvents } from '../agent/maintenance/scheduleWebhooksCore.js';
import { createPluginEventReceiverKeeper } from '../agent/maintenance/pluginEventReceiverCore.js';

type HostScheduler = CompanionScheduleSource & Pick<ReturnType<typeof createHostScheduler>, 'createFromTemplate' | 'getSchedulerIfInitialized'>
  & Partial<Pick<ReturnType<typeof createHostScheduler>, 'onStarted' | 'taskMoveBindings' | 'skipWebhookBacklog'>>;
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
  catchUpPullRequests?(isCurrent: () => boolean): Promise<void>;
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
    githubEventsHealthy(url: string): boolean; handle: { start(): Promise<void>; startPlugins(): Promise<void>; startWanted(): Promise<void>; stop(): Promise<void>;
      status(schedule: Schedule): ReturnType<ReturnType<typeof createScheduleWebhooksCore>['status']>;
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
      async isPluginEventSchedule(id: unknown) {
        if (typeof id !== 'string' || !scheduler) return false;
        checkScheduler();
        return (await scheduler.get(id))?.webhookTrigger?.source?.preset === 'plugin';
      },
      webhookStatus(schedule: Schedule) {
        if (!scheduler || receiver?.lease !== lease || receiver.scheduler !== scheduler) return null;
        try { assertCurrent(); } catch { return null; }
        return receiver.handle.status(schedule);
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
        } }, { ...resources, options: { ...resources.options, skipBacklog: ports.scheduler.skipWebhookBacklog },
          scheduler, lifetime: { assertCurrent: checkReceiver }, remoteActive: () => remoteActive });
        const previousDrain = draining;
        let stoppedAt: Promise<void> | null = null;
        let caughtUp = false;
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
          async startWanted() {
            await handle.startPlugins();
            if (full && !remoteActive && (await scheduler.list()).some(needsCloudEvents)) await handle.start();
            if (caughtUp) return;
            caughtUp = true;
            void ports.catchUpPullRequests?.(() => {
              try { checkReceiver(); return true; } catch { return false; }
            });
          },
          stop() {
            if (receiver?.handle === handle) {
              stopped = true;
              stoppedAt = stopReceiver();
            }
            return stoppedAt ?? draining;
          },
          status: (schedule: Schedule) =>
            remoteActive || schedule.webhookTrigger?.source?.preset === 'plugin' ? core.status(schedule) : null,
          operations: core.operations,
        };
        scheduler.on('changed', keeper.ensure);
        receiver = { lease, scheduler, full, handle, githubEventsHealthy: core.githubEventsHealthy, async stop() {
          stopped = true;
          scheduler.off('changed', keeper.ensure);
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
      return handle ? handle.startWanted() : null;
    },
    waiting: () => ports.current() !== null && ports.receiver() !== null,
    retryMs: ports.pluginEventRetryMs,
    onError: error => ports.receiver()?.logger.warn?.('[schedule-webhook] plugin event receiver start failed', {
      error: error instanceof Error ? error.message : String(error),
    }),
  });
  ports.scheduler.onStarted?.(keeper.arm);
  return { capture, retire, pluginEventsIdle: keeper.idle,
    githubEventsHealthy: (url: string) => receiver?.githubEventsHealthy(url) === true };
}
