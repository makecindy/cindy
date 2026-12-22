import type { Scheduler } from '@cindy/maker-scheduler';
import { describeErrorChain } from '../utils/errorChain.js';

interface SchedulerStartupAttempt {
  start(): Promise<void>;
  isCurrent(): boolean;
  onError(error: unknown): void;
}

export function createSchedulerStartupRetry(enqueue: (run: () => Promise<void>) => void) {
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function cancel() {
    generation++;
    if (timer) clearTimeout(timer);
    timer = undefined;
  }

  function start(attempt: SchedulerStartupAttempt): Promise<void> {
    cancel();
    const id = generation;
    const mayRetry = () => generation === id && attempt.isCurrent();
    let delay = 5_000;

    async function run(): Promise<void> {
      try {
        await attempt.start();
      } catch (error) {
        attempt.onError(error);
        if (!mayRetry() || !/\bdb worker RPC (?:queue )?timeout:/.test(describeErrorChain(error))) return;
        timer = setTimeout(() => {
          timer = undefined;
          if (mayRetry()) enqueue(async () => {
            if (mayRetry()) await run();
          });
        }, delay);
        timer.unref?.();
        delay = Math.min(delay * 2, 60_000);
      }
    }

    return run();
  }

  return { start, cancel };
}

interface StartSchedulerLifecycleHooks {
  create: () => Scheduler;
  afterStart?: (scheduler: Scheduler) => void | Promise<void>;
  publish?: (scheduler: Scheduler) => void;
}

export async function runSchedulerStartup(
  startupGeneration: number,
  getGeneration: () => number,
  hooks: StartSchedulerLifecycleHooks,
): Promise<Scheduler> {
  const scheduler = hooks.create();
  await scheduler.start();
  if (getGeneration() !== startupGeneration) {
    await scheduler.stop();
    throw new Error('scheduler startup superseded by reset');
  }
  await hooks.afterStart?.(scheduler);
  if (getGeneration() !== startupGeneration) {
    await scheduler.stop();
    throw new Error('scheduler startup superseded by reset');
  }
  hooks.publish?.(scheduler);
  return scheduler;
}
