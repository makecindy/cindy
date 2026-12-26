import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { abortableSleep } from '../../hook-control/telegramMsgOp.js';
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
const CONNECTED = /^Listening for events/;
const LISTEN_TIMEOUT_EXIT_CODE = 8;
const RENEW_DELAY_MS = 1_000;
const RETRY_DELAY_MS = 10 * 60_000;

export interface GhEventListenerDeps {
  binary(): Promise<string>;
  env(): NodeJS.ProcessEnv;
  refresh(url: string, refresh: GithubPrRefresh): Promise<void>;
  onFailed(error: unknown): void;
  spawn?: typeof spawn;
}
type RequestRefresh = (cause: string, request: GithubPrRefresh) => void;

export function listenToGithubPr(url: string, deps: GhEventListenerDeps): () => void {
  const stopping = new AbortController();
  void keepListening(url, deps, stopping.signal);
  return () => stopping.abort();
}

async function keepListening(url: string, deps: GhEventListenerDeps, signal: AbortSignal): Promise<void> {
  const requestRefresh = mergeRepeatedRefreshes(url, deps, signal);
  const sleep = abortableSleep(signal);
  while (!signal.aborted) {
    try {
      const binary = await deps.binary();
      if (signal.aborted) return;
      await listenUntilTimeout(url, binary, deps, signal, requestRefresh);
      await sleep(RENEW_DELAY_MS);
    } catch (error) {
      if (signal.aborted) return;
      deps.onFailed(error);
      await sleep(RETRY_DELAY_MS);
    }
  }
}

function listenUntilTimeout(
  url: string, binary: string, deps: GhEventListenerDeps, signal: AbortSignal, requestRefresh: RequestRefresh,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = (deps.spawn ?? spawn)(binary, [
      'event', 'listen', '--follow', '--timeout', '1h', '--jq', '.type',
      '--resource', url, '--event', [...REFRESH_BY_EVENT.keys()].join(','),
    ], { stdio: ['ignore', 'pipe', 'pipe'], env: deps.env(), windowsHide: true });
    const stop = () => child.kill();
    signal.addEventListener('abort', stop);
    child.once('error', reject);
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop);
      if (code === LISTEN_TIMEOUT_EXIT_CODE) resolve();
      else reject(new Error(`GH_EXIT_${code}`));
    });
    readLines(child.stdout, (type) => {
      const refreshFor = REFRESH_BY_EVENT.get(type);
      if (refreshFor) requestRefresh(type, refreshFor(url));
    });
    readLines(child.stderr, (line) => {
      if (!CONNECTED.test(line)) return;
      if (signal.aborted) stop();
      else requestRefresh('connected', { reason: 'reconnect', notify: [url] });
    });
  });
}

function readLines(stream: Readable | null, onLine: (line: string) => void): void {
  const ignoreBrokenPipe = () => undefined;
  if (stream) createInterface({ input: stream }).on('error', ignoreBrokenPipe).on('line', onLine);
}

function mergeRepeatedRefreshes(url: string, deps: GhEventListenerDeps, signal: AbortSignal): RequestRefresh {
  const waiting = new Set<string>();
  let lastRefresh = Promise.resolve();
  return (cause, request) => {
    if (waiting.has(cause)) return;
    waiting.add(cause);
    lastRefresh = lastRefresh.then(async () => {
      waiting.delete(cause);
      if (!signal.aborted) await deps.refresh(url, request);
    }).catch(deps.onFailed);
  };
}
