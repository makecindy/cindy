import type { Schedule } from '@cindy/maker-scheduler';
import { deviceName } from '../../../desktop/src/main/device-link/deviceName.js';
import { createPrFollowRuntime, type PrFollowRuntimePorts } from '../../../desktop/src/main/git-context/prFollowRuntimeCore.js';
import type { SchedulerHostStartDeps } from '../../../desktop/src/main/scheduler-host/index.js';
import type { createHostScheduler } from '../agent/scheduler.js';
import type { HostAssemblyContext } from './context.js';
import { assembledPullRequestReader, watchAssembledPullRequests } from './git-github.js';
import type { ReceiverPorts } from './maintenance-services.js';

export const PR_FOLLOW_NOTES = [
  'The reader reports every status it sees, whoever asked, so a window polling a pull request also feeds the watcher.',
  'Nothing is remembered before automations can run, so the first status read afterwards is the one compared with the past.',
  'Watching starts with the scheduler, and again in the same step that ends a hold: anything later leaves a gap in which a new automation looks like an older one.',
  'A hold or an account change resets the watcher together with the cached statuses; what it had deferred is found again by the next comparison.',
] as const;

const statusReadTimeoutMs = 60_000;
const startComparisonGraceMs = 10_000;

export function createHostPrFollow(ctx: HostAssemblyContext, ports: {
  scheduler: Pick<ReturnType<typeof createHostScheduler>, 'getSchedulerIfInitialized' | 'prFollow' | 'onStarted'>;
  isSessionBusy(sessionId: string): boolean;
  log: PrFollowRuntimePorts['log'];
}) {
  const request = () => ({ owner: ctx.github.owner(), signal: AbortSignal.timeout(statusReadTimeoutMs) });
  const pulls = assembledPullRequestReader(ctx);
  const statuses: NonNullable<ReturnType<PrFollowRuntimePorts['statuses']>> = {
    getStatuses: (queries, options) => pulls.followed(request(), queries, { refresh: options?.refresh === true }),
    cachedStatuses: queries => pulls.followed(request(), queries, { cached: true }),
  };
  const follow = createPrFollowRuntime({
    scheduler: ports.scheduler.getSchedulerIfInitialized,
    storage: ports.scheduler.prFollow.storage,
    canPrecheckBusyPrWatch: (schedule: Schedule) => ports.scheduler.prFollow.canPrecheckBusyPrWatch(schedule),
    statuses: () => statuses,
    scope: async () => JSON.stringify([ctx.github.owner(), ctx.profileHoldGeneration()]),
    isSessionBusy: ports.isSessionBusy,
    catchUpGraceMs: startComparisonGraceMs,
    log: ports.log,
  });
  ports.scheduler.onStarted(follow.open);
  watchAssembledPullRequests(ctx, { observe: follow.observe, reset: () => follow.watch.reset() });
  const { refreshSchedulePr, readPrMergedAt, readCachedPrMergedAt } = follow;
  return {
    writesReopening: follow.open,
    catchUp: follow.catchUp,
    sessionIdle: (sessionId: string) => follow.watch.notifySessionIdle(sessionId),
    schedulerDeps: { refreshSchedulePr, readPrMergedAt, readCachedPrMergedAt } satisfies Partial<SchedulerHostStartDeps>,
    receiverPorts: {
      deviceName, githubPrHeads: follow.githubPrHeads, onGithubPrs: follow.notifyGithubPrEvents,
    } satisfies Partial<NonNullable<ReceiverPorts['options']['remote']>>,
  };
}
