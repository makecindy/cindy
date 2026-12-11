import type { Schedule, ScheduleWebhookEvent } from '@cindy/maker-scheduler';
import { isGithubPrTriggerUrl, schedulePrTriggers } from '@cindy/maker-scheduler';

export const GITHUB_WATCH_SCHEDULE = '__github_pr_watch__';
export const GITHUB_EVENT_CACHE_TTL_MS = 5 * 60_000;
export interface GithubPrRefresh {
  reason: 'event' | 'overflow' | 'reconnect';
  notify: readonly string[];
  reviews?: readonly string[];
  closed?: readonly string[];
}
export interface GithubAppStatus {
  available: boolean;
  login?: string | null;
  endpointId?: string | null;
  installUrl?: string;
  repositories?: string[];
  unavailable?: string[];
  userAuthorization?: boolean;
  prSubscriptions?: boolean;
  dailyQuotaExempt?: boolean;
  automationSubscriptions?: boolean;
  events?: string[];
  deliveryHealthy?: boolean;
}

export function followedGithubPrs(schedules: readonly Schedule[]): string[] {
  const urls = new Set<string>();
  for (const schedule of schedules) {
    if (schedule.status !== 'active') continue;
    for (const trigger of schedulePrTriggers(schedule)) if (isGithubPrTriggerUrl(trigger.url)) urls.add(trigger.url);
  }
  return [...urls];
}

export function matchingGithubPrs(
  urls: readonly string[], events: readonly ScheduleWebhookEvent[], heads: Readonly<Record<string, string>> = {},
): string[] {
  return urls.filter(url => {
    const match = /^https:\/\/github\.com\/(.+)\/pull\/(\d+)$/.exec(url);
    return match && events.some(event => !['issues', 'push', 'release'].includes(event.event)
      && event.repository?.toLowerCase() === match[1]!.toLowerCase()
      && (event.number !== undefined ? event.number === Number(match[2])
        : Boolean(event.headSha && heads[url] && event.headSha.toLowerCase() === heads[url]!.toLowerCase())));
  });
}
