import '../../downloader/transport.desktop.js';
import type { Scheduler } from '@cindy/maker-scheduler';
import { ghAccountEnv } from '../../git-context/ghCliTokenSource.js';
import { createFailureStreakLog } from './failureLogCore.js';
import { createGhEventBinary, ghEventsSupported } from './ghEventBinary.js';
import { createGhEventSource } from './ghEventSourceCore.js';
import { followedGithubPrs } from './github.js';
import { GithubPrEventWatch, type GithubPrEventWatchDeps } from './githubPrEventWatchCore.js';
import { runDetached, type WebhookLogger } from './scheduleWebhookCore.js';

const COVERAGE_CHECK_MS = 30_000;

export interface GithubPrEventsDeps {
  scheduler: Pick<Scheduler, 'list' | 'on' | 'off'>;
  logger: WebhookLogger;
  coveredByApp(url: string): boolean;
  notify: GithubPrEventWatchDeps['notify'];
}

export function startGithubPrEvents({ scheduler, logger, coveredByApp, notify }: GithubPrEventsDeps): () => void {
  if (!ghEventsSupported()) return () => undefined;
  const lifetime = new AbortController();
  const refreshLog = createFailureStreakLog(logger, 'refresh');
  const readLog = createFailureStreakLog(logger, 'schedule-read');
  const watch = new GithubPrEventWatch({
    source: createGhEventSource({
      binary: createGhEventBinary(lifetime.signal),
      env: () => ({ ...ghAccountEnv(), NO_COLOR: '1', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }),
      logger,
    }),
    notify,
    onNotified: refreshLog.recovered,
    onNotifyFailed: refreshLog.failed,
  });
  let followed: string[] = [];
  let stale = false;
  let reading = false;
  const syncCoverage = () => watch.sync(followed, coveredByApp);
  const read = async () => {
    if (reading) return;
    reading = true;
    try {
      while (stale && !lifetime.signal.aborted) {
        stale = false;
        const schedules = await scheduler.list();
        if (stale) continue;
        followed = followedGithubPrs(schedules);
        syncCoverage();
        readLog.recovered();
      }
    } catch (error) {
      stale = true;
      if (!lifetime.signal.aborted) readLog.failed(error);
    } finally {
      reading = false;
    }
  };
  const reload = () => {
    stale = true;
    void runDetached(read);
  };
  scheduler.on('changed', reload);
  const coverageTimer = runDetached(() => setInterval(() => {
    if (stale) void read();
    else syncCoverage();
  }, COVERAGE_CHECK_MS));
  coverageTimer.unref();
  reload();
  return () => {
    scheduler.off('changed', reload);
    clearInterval(coverageTimer);
    lifetime.abort();
    watch.stop();
  };
}
