import type { Scheduler } from '@cindy/maker-scheduler';
import { ghAccountEnv } from '../../git-context/ghCliTokenSource.js';
import { currentGhBinary, ghFailureCode } from '../../git-context/ghInstall.desktop.js';
import { onQuit } from '../../lifecycle.js';
import { listenToGithubPr } from './ghEventListenerCore.js';
import { followedGithubPrs, type GithubPrRefresh } from './github.js';
import { getScheduleWebhookHost, notifyGithubPrs } from './runtime.js';
import type { WebhookLogger } from './scheduleWebhookCore.js';

const SYNC_INTERVAL_MS = 30_000;

let stop: (() => void) | undefined;

export function stopGithubPrEvents(): void {
  stop?.();
  stop = undefined;
}
onQuit('github-pr-events', stopGithubPrEvents, 'sync');

export function startGithubPrEvents(scheduler: Pick<Scheduler, 'list'>, logger: WebhookLogger): void {
  stopGithubPrEvents();
  const listeners = new Map<string, () => void>();
  let followed = new Set<string>();
  let stopped = false;
  const reported = new Set<string>();
  const onFailed = (error: unknown) => {
    const code = ghFailureCode(error);
    if (stopped || reported.has(code)) return;
    reported.add(code);
    logger.warn?.('[github-pr-events] failed, polling continues', { code });
  };
  const deps = {
    binary: currentGhBinary,
    env: () => ({ ...ghAccountEnv(), NO_COLOR: '1', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }),
    refresh: (url: string, refresh: GithubPrRefresh) =>
      notifyGithubPrs([url], () => followed.has(url.toLowerCase()), refresh),
    onFailed,
  };
  const sync = async () => {
    const urls = followedGithubPrs(await scheduler.list());
    if (stopped) return;
    followed = new Set(urls.map((url) => url.toLowerCase()));
    const app = getScheduleWebhookHost();
    const wanted = new Map(urls.filter((url) => !app?.githubEventsHealthy(url)).map((url) => [url.toLowerCase(), url]));
    for (const [key, close] of listeners) {
      if (wanted.has(key)) continue;
      listeners.delete(key);
      close();
    }
    for (const [key, url] of wanted) {
      if (!listeners.has(key)) listeners.set(key, listenToGithubPr(url, deps));
    }
  };
  const timer = setInterval(() => void sync().catch(onFailed), SYNC_INTERVAL_MS);
  timer.unref();
  stop = () => {
    stopped = true;
    followed.clear();
    clearInterval(timer);
    for (const close of listeners.values()) close();
  };
}
