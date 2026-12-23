import { resolveGhBinary } from '../../git-context/ghBinary.js';
import { ghAccountEnv } from '../../git-context/ghCliTokenSource.js';
import { isGhUpToDate } from '../../git-context/githubSetup.js';
import { onQuit } from '../../lifecycle.js';
import { listenToGithubPr, type GhEventListenerDeps } from './ghEventListenerCore.js';
import type { WebhookLogger } from './scheduleWebhookCore.js';

const listeners = new Map<string, () => void>();
const reported = new Set<string>();
let quitting = false;

onQuit('github-pr-events', () => {
  quitting = true;
  stopGithubPrListeners();
}, 'sync');

export function stopGithubPrListeners(): void {
  for (const close of listeners.values()) close();
  listeners.clear();
}

async function recentGhBinary(): Promise<string> {
  const binary = await resolveGhBinary();
  if (!await isGhUpToDate(binary)) throw new Error('GH_OUTDATED');
  return binary;
}

function failureCode(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return [code, message].find((value): value is string => typeof value === 'string' && /^[A-Z][A-Z0-9_]{1,47}$/.test(value)) ?? 'UNEXPECTED';
}

export function syncGithubPrListeners(urls: readonly string[], logger: WebhookLogger, refresh: GhEventListenerDeps['refresh']): void {
  if (quitting) return;
  for (const [url, close] of listeners) {
    if (urls.includes(url)) continue;
    listeners.delete(url);
    close();
  }
  for (const url of urls) {
    if (listeners.has(url)) continue;
    listeners.set(url, listenToGithubPr(url, {
      binary: recentGhBinary,
      env: () => ({ ...ghAccountEnv(), NO_COLOR: '1', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }),
      refresh,
      onFailed: (error) => {
        const code = failureCode(error);
        if (!reported.has(code)) logger.warn?.('[github-pr-events] failed, polling continues', { code });
        reported.add(code);
      },
    }));
  }
}
