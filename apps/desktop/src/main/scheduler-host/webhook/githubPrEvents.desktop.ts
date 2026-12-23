import type { Scheduler } from '@cindy/maker-scheduler';
import { ghAccountEnv } from '../../git-context/ghCliTokenSource.js';
import { currentGhBinary } from '../../git-context/ghInstall.desktop.js';
import { createFailureStreakLog } from './failureLogCore.js';
import { createGhEventSource } from './ghEventSourceCore.js';
import { followedGithubPrs } from './github.js';
import { GithubPrEventWatch, type GithubPrEventWatchDeps } from './githubPrEventWatchCore.js';
import { runDetached, type WebhookLogger } from './scheduleWebhookCore.js';

const RECHECK_MS = 30_000;

export interface GithubPrEventsDeps {
  scheduler: Pick<Scheduler, 'list' | 'on' | 'off'>;
  logger: WebhookLogger;
  coveredByApp(url: string): boolean;
  notify: GithubPrEventWatchDeps['notify'];
}

export function startGithubPrEvents({ scheduler, logger, coveredByApp, notify }: GithubPrEventsDeps): () => void {
  const refreshLog = createFailureStreakLog(logger, 'refresh');
  const readLog = createFailureStreakLog(logger, 'schedule-read');
  const watch = new GithubPrEventWatch({
    source: createGhEventSource({
      binary: currentGhBinary,
      env: () => ({ ...ghAccountEnv(), NO_COLOR: '1', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }),
      logger,
    }),
    notify,
    onNotified: refreshLog.recovered,
    onNotifyFailed: refreshLog.failed,
  });
  let revision = 0;
  const read = async () => {
    const current = ++revision;
    try {
      const schedules = await scheduler.list();
      if (current !== revision) return;
      watch.sync(followedGithubPrs(schedules), coveredByApp);
      readLog.recovered();
    } catch (error) {
      if (current === revision) readLog.failed(error);
    }
  };
  const reload = () => { void runDetached(read); };
  scheduler.on('changed', reload);
  const timer = setInterval(reload, RECHECK_MS);
  timer.unref();
  reload();
  return () => {
    scheduler.off('changed', reload);
    clearInterval(timer);
    revision += 1;
    watch.stop();
  };
}
