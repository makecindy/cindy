import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { GithubPrRefresh } from './github.js';

const wake = (url: string): GithubPrRefresh => ({ reason: 'event', notify: [url] });
const refreshOnly = (): GithubPrRefresh => ({ reason: 'event', notify: [] });
const REFRESH_BY_EVENT = new Map<string, (url: string) => GithubPrRefresh>([
  ['com.github.pull_request.comment.created.v1', wake],
  ['com.github.pull_request.head.changed.v1', wake],
  ['com.github.pull_request.merge_conflict.v1', refreshOnly],
  ['com.github.pull_request.check_suite.status.changed.v1', refreshOnly],
  ['com.github.pull_request.review.submitted.v1', (url) => ({ ...wake(url), reviews: [url] })],
  ['com.github.pull_request.state.changed.v1', (url) => ({ ...wake(url), closed: [url] })],
]);
const ATTACHED = /^Listening for events/;
const WAITING_TO_CONNECT = /\b(?:reconnecting|retrying)\b/;
const RESUBSCRIBING = /creating it again\.$/;
const LISTEN_TIMEOUT_EXIT_CODE = 8;
const RENEW_DELAY_MS = 1_000;
const RETRY_DELAY_MS = 10 * 60_000;

export interface GhEventListenerDeps {
  binary(): Promise<string>;
  env(): NodeJS.ProcessEnv;
  refresh(url: string, refresh: GithubPrRefresh): Promise<void>;
  onFailed(error: unknown): void;
  spawn?: typeof spawn;
  platform?: NodeJS.Platform;
}

export function listenToGithubPr(url: string, deps: GhEventListenerDeps): () => void {
  const canKillWhileConnecting = (deps.platform ?? process.platform) !== 'win32';
  let stopped = false;
  let child: ChildProcess | undefined;
  let safeToKill = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshing = Promise.resolve();
  const queued = new Set<string>();

  const refresh = (cause: string, request: GithubPrRefresh) => {
    if (stopped || queued.has(cause)) return;
    queued.add(cause);
    refreshing = refreshing.then(() => {
      queued.delete(cause);
      return stopped ? undefined : deps.refresh(url, request);
    }).catch(deps.onFailed);
  };
  const ended = (error?: unknown) => {
    child = undefined;
    if (stopped) return;
    if (error) deps.onFailed(error);
    retryTimer = setTimeout(() => void run(), error ? RETRY_DELAY_MS : RENEW_DELAY_MS);
  };
  const run = async () => {
    let current: ChildProcess;
    try {
      const binary = await deps.binary();
      if (stopped) return;
      current = (deps.spawn ?? spawn)(binary, [
        'event', 'listen', '--follow', '--timeout', '1h', '--jq', '.type',
        '--resource', url, '--event', [...REFRESH_BY_EVENT.keys()].join(','),
      ], { stdio: ['ignore', 'pipe', 'pipe'], env: deps.env(), windowsHide: true });
    } catch (error) {
      ended(error);
      return;
    }
    child = current;
    safeToKill = canKillWhileConnecting;
    current.once('error', (error) => { if (child === current) ended(error); });
    current.once('close', (code) => {
      if (child === current) ended(code === LISTEN_TIMEOUT_EXIT_CODE ? undefined : new Error(`GH_EXIT_${code}`));
    });
    if (!current.stdout || !current.stderr) return;
    const ignoreBrokenPipe = () => undefined;
    createInterface({ input: current.stdout }).on('error', ignoreBrokenPipe).on('line', (type) => {
      const request = REFRESH_BY_EVENT.get(type);
      if (request) refresh(type, request(url));
    });
    createInterface({ input: current.stderr }).on('error', ignoreBrokenPipe).on('line', (line) => {
      const attached = ATTACHED.test(line);
      const idle = attached || WAITING_TO_CONNECT.test(line);
      if (attached) refresh('attached', { reason: 'reconnect', notify: [url] });
      if (idle && stopped) current.kill();
      if (attached) safeToKill = true;
      else if (idle || RESUBSCRIBING.test(line)) safeToKill = canKillWhileConnecting;
    });
  };
  void run();

  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    if (safeToKill) child?.kill();
  };
}
