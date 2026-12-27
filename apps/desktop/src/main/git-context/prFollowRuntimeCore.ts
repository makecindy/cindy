import { schedulePrTriggers, type Schedule, type Scheduler } from '@cindy/maker-scheduler';
import { timedRoundReadsPrStatus } from '@cindy/maker-scheduler/pr-trigger';
import { parseSessionPrUrl, type PrStatusResult } from '@cindy/maker-shared';
import type { DrizzleScheduleStorage } from '../scheduler-host/storage';
import type { GithubPrRefresh } from '../scheduler-host/webhook/github';
import { cachedGithubPrHeads, refreshGithubPrEvents } from './githubPrEvents';
import { PrFollowWatch, changesBetween, type PrFollowWatchDeps } from './prFollowWatch';
import type { PrStatusQuery, PrStatusService } from './prStatusService';
import { PR_STATUS_BATCH } from './taskArchivePrStatusCore';

export const PR_FOLLOW_RUNTIME_NOTES = [
  'Pull request signatures live in memory, so a change that lands while nobody is watching would only be noticed at the next one.',
  'With catchUpGraceMs set, the first status read after watching starts is compared with the state each older automation last ran for.',
  'An automation with no recorded state runs once when the pull request already shows work of the kind it follows.',
  'The comparison waits a moment before running, so an event the cloud kept for the same automation replaces it instead of adding a run.',
  'A status read that fails at start is compared whenever that pull request is next read.',
  'Watching starts the moment automations can be made here, so one made on the desktop before that counts as older and one made while the receiver connects does not.',
  'An event that arrives after the comparison ran, with nothing new on the pull request since, was already handled by it.',
] as const;

export interface PrFollowRuntimePorts extends Pick<PrFollowWatchDeps, 'isSessionBusy' | 'canPrecheckBusyPrWatch' | 'catchUpGraceMs'> {
  scheduler(): Scheduler | null;
  storage(): Pick<DrizzleScheduleStorage, 'hasSuccessfulPrRunSince' | 'lastSuccessfulMrObservation'> | null;
  statuses(): Pick<PrStatusService, 'getStatuses' | 'cachedStatuses'> | null;
  scope(): Promise<unknown>;
  onWritesOpen?(listener: () => void): void;
  log: Required<NonNullable<PrFollowWatchDeps['log']>>;
}

function prMergedAt(result: PrStatusResult | undefined): number | null {
  if (!result?.ok || result.status !== 'merged') return null;
  const mergedAt = Date.parse(String(result.metadata?.merged_at ?? ''));
  return Number.isFinite(mergedAt) ? mergedAt : null;
}

function prQuery(url: string): PrStatusQuery | null {
  const ref = parseSessionPrUrl(url);
  if (!ref) return null;
  const { url: link, ...query } = ref;
  void link;
  return query;
}

export function createPrFollowRuntime(ports: PrFollowRuntimePorts) {
  const { log } = ports;
  const listActive = async () => (await ports.scheduler()?.list({ status: 'active' })) ?? [];
  const autoRunAllowed = () => {
    const scheduler = ports.scheduler();
    return scheduler?.isPassive() === false && !scheduler.isStopping();
  };
  const watch = new PrFollowWatch({
    autoRunAllowed,
    listActive,
    hasSuccessfulPrRunSince: async (id, since) => (await ports.storage()?.hasSuccessfulPrRunSince(id, since)) ?? false,
    lastSuccessfulMrObservation: async id => (await ports.storage()?.lastSuccessfulMrObservation(id)) ?? null,
    inflight: (id) => ports.scheduler()?.getInflightCount(id) ?? 0,
    hasCapacity: (schedule) => {
      const scheduler = ports.scheduler();
      if (!scheduler) return false;
      return schedule?.preRunHook?.command?.trim()
        ? scheduler.hasFreePrecheckSlot()
        : scheduler.hasFreeSlot();
    },
    catchUpGraceMs: ports.catchUpGraceMs,
    isSessionBusy: ports.isSessionBusy,
    canPrecheckBusyPrWatch: ports.canPrecheckBusyPrWatch,
    refreshSiblingOpenPrs: async ({ owner, repo, mergedNumber }) => {
      const service = ports.statuses();
      if (!service) return;
      const scope = await ports.scope();
      const ownerLower = owner.toLowerCase();
      const repoLower = repo.toLowerCase();
      const seen = new Set<number>();
      const queries: PrStatusQuery[] = [];
      for (const s of await listActive()) {
        for (const rule of schedulePrTriggers(s)) {
          const ref = parseSessionPrUrl(rule.url);
          if (!ref || ref.provider !== 'github') continue;
          if (ref.owner.toLowerCase() !== ownerLower || ref.repo.toLowerCase() !== repoLower) continue;
          if (ref.prNumber === mergedNumber || seen.has(ref.prNumber)) continue;
          seen.add(ref.prNumber);
          queries.push({ provider: 'github', owner: ref.owner, repo: ref.repo, prNumber: ref.prNumber });
        }
      }
      if (queries.length === 0) return;
      log.info('pr follow watch: refreshing sibling open PRs after base merge', {
        repo: `${owner}/${repo}`,
        mergedNumber,
        siblingCount: queries.length,
      });
      for (let offset = 0; offset < queries.length; offset += PR_STATUS_BATCH) {
        if (scope !== await ports.scope() || ports.statuses() !== service || !autoRunAllowed()) return;
        await service.getStatuses(queries.slice(offset, offset + PR_STATUS_BATCH), {
          waitForFresh: true, refresh: true,
        });
      }
    },
    runNow: async (id, trigger, expectedSchedule, mrObservation) => {
      const scheduler = ports.scheduler();
      if (!scheduler) return null;
      return scheduler.dispatchEvent(id, { kind: 'watch', trigger, mrObservation, expectedSchedule });
    },
    log,
  });
  ports.onWritesOpen?.(() => watch.open());

  async function refreshSchedulePr(url: string, schedule?: Schedule): Promise<number | null> {
    const service = ports.statuses();
    if (!service) throw new Error('HOST_NOT_READY');
    const query = prQuery(url);
    if (!query) throw new Error('INVALID_PR_URL');
    const before = watch.observedSignature(query);
    const [result] = await service.getStatuses([query], { waitForFresh: true, refresh: true });
    if (!result?.ok) {
      const reason = (result as { reason?: unknown } | undefined)?.reason;
      const host = query.host ?? 'this GitLab instance';
      const hint = reason === 'glab-missing'
        ? `no GitLab account for ${host}: glab is not installed and the GitLab plugin has no connection for it`
        : reason === 'glab-not-logged-in'
          ? `no GitLab account for ${host}: glab is not signed in and the GitLab plugin has no connection for it`
          : typeof reason === 'string' ? reason : undefined;
      throw new Error(hint ? `PR_VERIFICATION_FAILED: ${hint}` : 'PR_VERIFICATION_FAILED');
    }
    if (schedule && query.provider === 'gitlab' && !changesBetween(before, watch.observedSignature(query), query.provider).length) {
      await watch.reconcileInitialMrWork(schedule, result);
    }
    return prMergedAt(result);
  }

  async function readMergedAt(url: string, read: 'getStatuses' | 'cachedStatuses'): Promise<number | null> {
    const query = prQuery(url);
    const [result] = query ? await ports.statuses()?.[read]([query]) ?? [] : [];
    return prMergedAt(result);
  }

  return {
    watch,
    observe(query: PrStatusQuery, result: PrStatusResult) { if (autoRunAllowed()) watch.observe(query, result); },
    refreshSchedulePr,
    readPrMergedAt: (url: string) => readMergedAt(url, 'getStatuses'),
    readCachedPrMergedAt: (url: string) => readMergedAt(url, 'cachedStatuses'),
    async githubPrHeads(urls: readonly string[]): Promise<Record<string, string>> {
      const service = ports.statuses();
      if (!service) throw new Error('HOST_NOT_READY');
      return cachedGithubPrHeads(service, urls);
    },
    async notifyGithubPrEvents(urls: readonly string[], isCurrent: () => boolean, refresh: GithubPrRefresh): Promise<void> {
      const service = ports.statuses();
      if (!service) throw new Error('HOST_NOT_READY');
      await refreshGithubPrEvents(service, watch, urls, isCurrent, refresh);
      if (isCurrent()) log.info('github app: refreshed PR statuses', { reason: refresh.reason, count: urls.length, gates: refresh.notify.length });
    },
    async catchUp(isCurrent: () => boolean): Promise<void> {
      const failed = (error: unknown) => log.warn('pr follow watch start comparison failed', { error: String(error) });
      for (const schedule of await listActive().catch(error => { failed(error); return []; })) {
        const rule = schedule.prTrigger;
        if (!rule || !(schedule.manual || timedRoundReadsPrStatus(schedule))) continue;
        if (!isCurrent()) return;
        await refreshSchedulePr(rule.url, schedule).catch(failed);
      }
    },
  };
}
