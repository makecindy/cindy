import '../../downloader/transport.desktop.js';
import type { Scheduler } from '@cindy/maker-scheduler';
import { ghAccountEnv } from '../../git-context/ghCliTokenSource.js';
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
  const watch = new GithubPrEventWatch({
    source: createGhEventSource({
      binary: createGhEventBinary(lifetime.signal),
      env: () => ({ ...ghAccountEnv(), NO_COLOR: '1', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }),
      logger,
    }),
    notify,
    onNotifyFailed: (error) => logger.warn?.('[github-pr-events] refresh failed, polling continues', { error: String(error) }),
  });
  let followed: string[] = [];
  const syncCoverage = () => watch.sync(followed.filter((url) => !coveredByApp(url)));
  const reload = () => {
    void runDetached(async () => {
      try {
        followed = followedGithubPrs(await scheduler.list());
        syncCoverage();
      } catch (error) {
        logger.warn?.('[github-pr-events] schedule read failed', { error: String(error) });
      }
    });
  };
  scheduler.on('changed', reload);
  const coverageTimer = runDetached(() => setInterval(syncCoverage, COVERAGE_CHECK_MS));
  coverageTimer.unref();
  reload();
  return () => {
    scheduler.off('changed', reload);
    clearInterval(coverageTimer);
    lifetime.abort();
    watch.stop();
  };
}
