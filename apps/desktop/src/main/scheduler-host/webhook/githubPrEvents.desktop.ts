import { resolveGhBinary } from '../../git-context/ghBinary.js';
import { ghAccountEnv } from '../../git-context/ghCliTokenSource.js';
import { isGhUpToDate } from '../../git-context/githubSetup.js';
import { onQuit } from '../../lifecycle.js';
import { listenToGithubPr, type GhEventListenerDeps } from './ghEventListenerCore.js';
import type { WebhookLogger } from './scheduleWebhookCore.js';

const LOGGABLE_CODE = /^[A-Z][A-Z0-9_]{1,47}$/;
const listeners = new Map<string, () => void>();
const reported = new Set<string>();
let quitting = false;

onQuit('github-pr-events', () => {
  quitting = true;
  stopGithubPrListeners();
}, 'sync');

export function stopGithubPrListeners(): void {
  for (const stop of listeners.values()) stop();
  listeners.clear();
}

async function recentGhBinary(): Promise<string> {
  const binary = await resolveGhBinary();
  if (!await isGhUpToDate(binary)) throw new Error('GH_OUTDATED');
  return binary;
}

function failureCode(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  const text = typeof code === 'string' ? code : message;
  return typeof text === 'string' && LOGGABLE_CODE.test(text) ? text : 'UNEXPECTED';
}

function reportOnce(error: unknown, logger: WebhookLogger): void {
  const code = failureCode(error);
  if (reported.has(code)) return;
  reported.add(code);
  logger.warn?.('[github-pr-events] failed, polling continues', { code });
}

export function syncGithubPrListeners(
  urls: readonly string[], logger: WebhookLogger, refresh: GhEventListenerDeps['refresh'],
): void {
  if (quitting) return;
  for (const [url, stop] of listeners) {
    if (urls.includes(url)) continue;
    listeners.delete(url);
    stop();
  }
  for (const url of urls) {
    if (listeners.has(url)) continue;
    listeners.set(url, listenToGithubPr(url, {
      binary: recentGhBinary,
      env: () => ({ ...ghAccountEnv(), NO_COLOR: '1', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' }),
      refresh,
      onFailed: (error) => reportOnce(error, logger),
    }));
  }
}
