import { waitForTurnChangeSetPersistence } from '../../../desktop/src/main/turn-change-set/store.js';
import { closeMultiboxAutoUpdate } from '../../../desktop/src/main/worktree/multiboxAutoUpdate.js';

export const HOST_EXIT_WRITES_NOTES = Object.freeze([
  'A clean exit records what the profile looks like, so everything that still writes there has to finish first. A file that changes later would make the next start ask for a computer restart.',
  'These writers close side by side under one limit that starts with the cleanup, so together they do not add to the shutdown. Work that the cleanup itself starts last still gets a short moment of its own.',
  'When the limit passes or a close fails, Host finishes the other cleanup but does not record a clean exit. Whatever stayed open can keep the process alive, so Host then ends the process itself.',
]);

const LAST_MOMENT_MS = 250;
const LEFT_OPEN_EXIT_MS = 500;

export function createHostExitWrites(ports: { closeLocalAgent(): Promise<void>; warn(unfinished: string[], reason: string): void }) {
  const held = new Set<Promise<unknown>>();
  let leftOpen = false;
  return {
    hold<T>(work: Promise<T>): Promise<T> {
      held.add(work);
      const drop = () => { held.delete(work); };
      work.then(drop, drop);
      return work;
    },
    close(limitMs: number) {
      const deadline = performance.now() + limitMs;
      const unfinished = new Set<string>();
      const finish = async (name: string, work: Promise<unknown>) => {
        unfinished.add(name);
        await work;
        unfinished.delete(name);
      };
      const closing = Promise.all([finish('local-agent', ports.closeLocalAgent()), finish('multibox-update', closeMultiboxAutoUpdate())]);
      closing.catch(() => {});
      return async () => {
        const late = Promise.withResolvers<never>();
        const limit = setTimeout(() => late.reject(new Error('HOST_EXIT_WRITES_TIMED_OUT')), Math.max(LAST_MOMENT_MS, deadline - performance.now()));
        try {
          await Promise.race([late.promise, Promise.all([
            closing, finish('change-records', waitForTurnChangeSetPersistence()), finish('deleted-tasks', Promise.allSettled([...held])),
          ])]);
        } catch (error) {
          leftOpen = true;
          ports.warn([...unfinished], error instanceof Error ? error.message : 'unknown');
          throw error;
        } finally {
          clearTimeout(limit);
        }
      };
    },
    endProcessIfLeftOpen() {
      if (leftOpen) setTimeout(() => process.exit(), LEFT_OPEN_EXIT_MS).unref();
    },
  };
}
