import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { GithubPrEventSource, GithubPrSignal } from './githubPrEventWatchCore.js';
import type { WebhookLogger } from './scheduleWebhookCore.js';

const SIGNALS = new Map<unknown, GithubPrSignal>([
  ['com.github.pull_request.comment.created.v1', 'activity'],
  ['com.github.pull_request.head.changed.v1', 'activity'],
  ['com.github.pull_request.merge_conflict.v1', 'activity'],
  ['com.github.pull_request.check_suite.status.changed.v1', 'activity'],
  ['com.github.pull_request.review.submitted.v1', 'review'],
  ['com.github.pull_request.state.changed.v1', 'state'],
]);
const ATTACHED_PREFIX = 'Listening for events';
const LISTEN_TIMEOUT = '12h';
const LISTEN_TIMEOUT_EXIT_CODE = 8;
const RENEW_DELAY_MS = 1_000;
const RETRY_DELAYS_MS = [5_000, 30_000, 120_000];
const SETTLED_RETRY_MS = 60 * 60_000;
const STABLE_AFTER_MS = 60_000;
const TERMINATE_REPEAT_MS = 5_000;

export interface GhEventSourceDeps {
  binary(): Promise<string>;
  env(): NodeJS.ProcessEnv;
  logger: WebhookLogger;
  spawn?: typeof spawn;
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
  return (url, onSignal) => {
    let stopped = false;
    let failures = 0;
    let child: ChildProcess | undefined;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const restart = (delay: number) => {
      if (!stopped) retryTimer = setTimeout(() => void run(), delay);
    };
    const failed = (stage: 'install' | 'spawn' | 'exit', code?: number | null) => {
      if (stopped) return;
      if (failures === 0) deps.logger.warn?.('[github-pr-events] listener unavailable, polling continues', { stage, code });
      restart(RETRY_DELAYS_MS[failures] ?? SETTLED_RETRY_MS);
      failures += 1;
    };
    const run = async () => {
      let binary: string;
      try {
        binary = await deps.binary();
      } catch {
        failed('install');
        return;
      }
      if (stopped) return;
      const current = (deps.spawn ?? spawn)(binary, [
        'event', 'listen', '--follow', '--timeout', LISTEN_TIMEOUT,
        '--resource', url, '--event', [...SIGNALS.keys()].join(','),
      ], { stdio: ['ignore', 'pipe', 'pipe'], env: deps.env() });
      child = current;
      let attachedAt: number | undefined;
      let settled = false;
      const settle = (next: () => void) => {
        if (settled) return;
        settled = true;
        if (child === current) child = undefined;
        if (attachedAt !== undefined && Date.now() - attachedAt >= STABLE_AFTER_MS) failures = 0;
        next();
      };
      createInterface({ input: current.stdout! }).on('line', (line) => {
        const signal = signalFrom(line);
        if (signal && !stopped) onSignal(signal);
      });
      createInterface({ input: current.stderr! }).on('line', (line) => {
        if (stopped || !line.startsWith(ATTACHED_PREFIX)) return;
        if (attachedAt === undefined) deps.logger.info?.('[github-pr-events] listener attached');
        attachedAt ??= Date.now();
        onSignal('attached');
      });
      current.once('error', () => settle(() => failed('spawn')));
      current.once('close', (code) => settle(() => {
        if (code === LISTEN_TIMEOUT_EXIT_CODE) restart(RENEW_DELAY_MS);
        else failed('exit', code);
      }));
    };
    void run();

    return () => {
      stopped = true;
      clearTimeout(retryTimer);
      if (child) terminate(child);
    };
  };
}
