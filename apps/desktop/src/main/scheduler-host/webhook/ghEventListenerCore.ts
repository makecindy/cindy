import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { GithubPrRefresh } from './github.js';

const wake = (url: string): GithubPrRefresh => ({ reason: 'event', notify: [url] });
const refreshOnly = (): GithubPrRefresh => ({ reason: 'event', notify: [] });
const REFRESH_BY_EVENT = new Map<unknown, (url: string) => GithubPrRefresh>([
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
const TERMINATE_REPEAT_MS = 1_000;

export interface GhEventListenerDeps {
  binary(): Promise<string>;
  env(): NodeJS.ProcessEnv;
  refresh(url: string, refresh: GithubPrRefresh): Promise<void>;
  onFailed(error: unknown): void;
  spawn?: typeof spawn;
  platform?: NodeJS.Platform;
}

function eventType(line: string): unknown {
  try {
    return (JSON.parse(line) as { type?: unknown } | null)?.type;
  } catch {
    return undefined;
  }
}

function terminate(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  const repeat = setInterval(() => child.kill('SIGTERM'), TERMINATE_REPEAT_MS);
  repeat.unref();
  child.once('exit', () => clearInterval(repeat));
}

export function listenToGithubPr(url: string, deps: GhEventListenerDeps): () => void {
  const killInterruptsLogin = (deps.platform ?? process.platform) === 'win32';
  let stopped = false;
  let child: ChildProcess | undefined;
  let connected = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let refreshing = Promise.resolve();
  const queued = new Set<unknown>();

  const refresh = (cause: unknown, request: GithubPrRefresh) => {
    if (stopped || queued.has(cause)) return;
    queued.add(cause);
    refreshing = refreshing.then(() => {
      queued.delete(cause);
      return stopped ? undefined : deps.refresh(url, request);
    }).catch(deps.onFailed);
  };
  const restart = (delay: number) => { retryTimer = setTimeout(() => void run(), delay); };
  const failed = (error: unknown) => {
    if (stopped) return;
    deps.onFailed(error);
    restart(RETRY_DELAY_MS);
  };
  const run = async () => {
    try {
      const binary = await deps.binary();
      if (stopped) return;
      child = (deps.spawn ?? spawn)(binary, [
        'event', 'listen', '--follow', '--timeout', '1h',
        '--resource', url, '--event', [...REFRESH_BY_EVENT.keys()].join(','),
      ], { stdio: ['ignore', 'pipe', 'pipe'], env: deps.env(), windowsHide: true });
    } catch (error) {
      failed(error);
      return;
    }
    const current = child;
    connected = false;
    const ended = (next: () => void) => {
      if (child !== current) return;
      child = undefined;
      if (!stopped) next();
    };
    current.once('error', (error) => ended(() => failed(error)));
    current.once('close', (code) => ended(() => {
      if (code === LISTEN_TIMEOUT_EXIT_CODE) restart(RENEW_DELAY_MS);
      else failed(new Error(`GH_EXIT_${code}`));
    }));
    if (!current.stdout || !current.stderr) return;
    const ignoreBrokenPipe = () => undefined;
    createInterface({ input: current.stdout }).on('error', ignoreBrokenPipe).on('line', (line) => {
      const type = eventType(line);
      const request = REFRESH_BY_EVENT.get(type);
      if (request) refresh(type, request(url));
    });
    createInterface({ input: current.stderr }).on('error', ignoreBrokenPipe).on('line', (line) => {
      const attached = ATTACHED.test(line);
      const waiting = WAITING_TO_CONNECT.test(line);
      if (attached) connected = true;
      else if (waiting || RESUBSCRIBING.test(line)) connected = false;
      if (attached) refresh('attached', { reason: 'reconnect', notify: [url] });
      if (stopped && killInterruptsLogin && (attached || waiting)) current.kill();
    });
  };
  void run();

  return () => {
    stopped = true;
    clearTimeout(retryTimer);
    if (!child) return;
    if (!killInterruptsLogin) terminate(child);
    else if (connected) child.kill();
  };
}
