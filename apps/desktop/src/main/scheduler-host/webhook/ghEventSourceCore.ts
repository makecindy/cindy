import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { GithubPrEventSource, GithubPrSignal } from './githubPrEventWatchCore.js';
import { failureCode } from './failureLogCore.js';
import type { WebhookLogger } from './scheduleWebhookCore.js';

const SIGNALS = new Map<unknown, GithubPrSignal>([
  ['com.github.pull_request.comment.created.v1', 'activity'],
  ['com.github.pull_request.head.changed.v1', 'activity'],
  ['com.github.pull_request.merge_conflict.v1', 'status'],
  ['com.github.pull_request.check_suite.status.changed.v1', 'status'],
  ['com.github.pull_request.review.submitted.v1', 'review'],
  ['com.github.pull_request.state.changed.v1', 'state'],
]);
const ATTACHED_PREFIX = 'Listening for events';
const WAITING_TO_CONNECT = /\b(?:reconnecting|retrying)\b/;
const RESUBSCRIBING_SUFFIX = 'creating it again.';
const LISTEN_TIMEOUT = '1h';
const LISTEN_TIMEOUT_EXIT_CODE = 8;
const RENEW_DELAY_MS = 1_000;
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
const SETTLED_RETRY_MS = 60 * 60_000;
const STABLE_AFTER_MS = 60_000;
const TERMINATE_REPEAT_MS = 1_000;

export interface GhEventSourceDeps {
  binary(): Promise<string>;
  env(): NodeJS.ProcessEnv;
  logger: WebhookLogger;
  spawn?: typeof spawn;
  platform?: NodeJS.Platform;
}

function signalFrom(line: string): GithubPrSignal | undefined {
  try {
    return SIGNALS.get((JSON.parse(line) as { type?: unknown } | null)?.type);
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

export function createGhEventSource(deps: GhEventSourceDeps): GithubPrEventSource {
  const killIsImmediate = (deps.platform ?? process.platform) === 'win32';
  return (url, onSignal) => {
    let stopped = false;
    let failures = 0;
    let child: ChildProcess | undefined;
    let connected = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const restart = (delay: number) => {
      if (!stopped) retryTimer = setTimeout(() => void run(), delay);
    };
    const failed = (stage: 'install' | 'spawn' | 'exit', code?: number | string | null) => {
      if (stopped) return;
      if (failures === 0) deps.logger.warn?.('[github-pr-events] listener unavailable, polling continues', { stage, code });
      restart(RETRY_DELAYS_MS[failures] ?? SETTLED_RETRY_MS);
      failures += 1;
    };
    const run = async () => {
      let binary: string;
      try {
        binary = await deps.binary();
      } catch (error) {
        failed('install', failureCode(error));
        return;
      }
      if (stopped) return;
      let current: ChildProcess;
      try {
        current = (deps.spawn ?? spawn)(binary, [
          'event', 'listen', '--follow', '--timeout', LISTEN_TIMEOUT,
          '--resource', url, '--event', [...SIGNALS.keys()].join(','),
        ], { stdio: ['ignore', 'pipe', 'pipe'], env: deps.env(), windowsHide: true });
      } catch (error) {
        failed('spawn', failureCode(error));
        return;
      }
      child = current;
      connected = false;
      let attachedAt: number | undefined;
      let settled = false;
      const settle = (next: () => void) => {
        if (settled) return;
        settled = true;
        if (child === current) child = undefined;
        if (attachedAt !== undefined && Date.now() - attachedAt >= STABLE_AFTER_MS) failures = 0;
        next();
      };
      current.once('error', (error) => settle(() => failed('spawn', failureCode(error))));
      current.once('close', (code) => settle(() => {
        if (code === LISTEN_TIMEOUT_EXIT_CODE) restart(RENEW_DELAY_MS);
        else failed('exit', code);
      }));
      const { stdout, stderr } = current;
      if (!stdout || !stderr) return;
      const ignoreBrokenPipe = () => undefined;
      createInterface({ input: stdout }).on('error', ignoreBrokenPipe).on('line', (line) => {
        const signal = signalFrom(line);
        if (signal && !stopped) onSignal(signal);
      });
      createInterface({ input: stderr }).on('error', ignoreBrokenPipe).on('line', (line) => {
        const attached = line.startsWith(ATTACHED_PREFIX);
        const waiting = WAITING_TO_CONNECT.test(line);
        if (attached) connected = true;
        else if (waiting || line.endsWith(RESUBSCRIBING_SUFFIX)) connected = false;
        if (stopped) {
          if (killIsImmediate && (attached || waiting)) current.kill();
          return;
        }
        if (!attached) return;
        if (attachedAt === undefined) deps.logger.info?.('[github-pr-events] listener attached');
        attachedAt ??= Date.now();
        onSignal('attached');
      });
    };
    void run();

    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      if (!child) return;
      if (!killIsImmediate) terminate(child);
      else if (connected) child.kill();
    };
  };
}
