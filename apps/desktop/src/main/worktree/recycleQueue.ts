import { setImmediate } from 'node:timers/promises';

function serialQueue() {
  let tail = Promise.resolve();
  return <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(async () => {
      await setImmediate();
      return task();
    });
    tail = run.then(() => undefined, () => undefined);
    return run;
  };
}

export const queueSessionWorktreeRecycle = serialQueue();
export const withWorktreeRecycleSlot = serialQueue();
