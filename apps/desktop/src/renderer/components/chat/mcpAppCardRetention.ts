import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  createMcpAppRetentionScheduler,
  type McpAppRetentionClose,
  type McpAppRetentionScheduler,
  type McpAppRetentionTag,
  type McpAppRetentionVisibility,
} from '@/mcpAppRetentionScheduler';
import type { AppInvoker, McpAppController } from '@cindy/maker-shared/mcp-app-controller';
import type { McpAppRetentionEntry } from '../../../shared/mcpAppRetention';

const closeByMount = new WeakMap<object, McpAppRetentionClose>();
let windowScheduler: McpAppRetentionScheduler | undefined;

export function createMcpAppCardVisibilityDelivery(invoke: AppInvoker) {
  let pending = Promise.resolve();
  let recordFailure: ((error: unknown) => void) | undefined;

  return {
    invoke(id: Parameters<AppInvoker>[0], input: Parameters<AppInvoker>[1]) {
      const fail = input.op === 'suspend' || input.op === 'resume' ? recordFailure : undefined;
      if (!fail) return invoke(id, input);
      return (async () => {
        try {
          return await invoke(id, input);
        } catch (error) {
          fail(error);
        }
      })();
    },
    deliver(transition: () => Promise<void>): Promise<void> {
      const result = pending.then(async () => {
        const outcome: { failure?: { error: unknown } } = {};
        recordFailure = error => { outcome.failure = { error }; };
        try {
          await transition();
          if (outcome.failure) throw outcome.failure.error;
        } finally {
          recordFailure = undefined;
        }
      });
      pending = result.catch(() => {});
      return result;
    },
  };
}

export function bindMcpAppCardRetention(options: {
  controller: McpAppController;
  deliverVisibility(transition: () => Promise<void>): Promise<void>;
  viewId: string;
  owner: DataOwnerGeneration;
  isVisible(): boolean;
  setRetained(retained: boolean): void;
  pauseWindow(paused: boolean): void;
  waitForRelease(entry: McpAppRetentionEntry): Promise<unknown>;
  onResumed(): void;
  onResumeFailed(): void;
  onRetainedClose(): void;
}) {
  const scheduler = windowScheduler ??= createMcpAppRetentionScheduler((tag, kind) => closeByMount.get(tag.mount)?.(tag, kind));
  const mount = options.controller;
  const owner = JSON.stringify([options.owner.dataOwnerId, options.owner.generation]);
  let generation = 0;
  let active: McpAppRetentionTag | undefined;
  let pendingSuspend: (() => void) | undefined;
  let committedTransition = 0;
  let needsResume = false;
  const isCurrentMount = () => closeByMount.has(mount) && options.controller.document?.viewId === options.viewId &&
    isDataOwnerGenerationCurrent(options.owner);

  closeByMount.set(mount, (tag, kind) => {
    if (!active || tag.generation !== active.generation || !isCurrentMount()) return;
    active = undefined;
    pendingSuspend = undefined;
    if (kind === 'retained') options.onRetainedClose();
    options.setRetained(false);
  });

  function cancel() {
    const tag = active;
    active = undefined;
    pendingSuspend = undefined;
    if (tag) scheduler.cancelRetention(tag);
  }

  async function suspend(tag: McpAppRetentionTag, entry: McpAppRetentionEntry, windowHidden: boolean, localPlugin: boolean) {
    const current = () => active === tag && isCurrentMount();
    if (!current()) return;
    if (windowHidden) options.pauseWindow(true);
    try {
      await options.deliverVisibility(async () => {
        if (isCurrentMount()) await options.controller.suspend(windowHidden);
      });
      if (!localPlugin || !current()) return;
      const evicted = await options.waitForRelease(entry);
      if (evicted === true && current()) scheduler.finishRetention(tag, 'host-eviction');
    } catch {
      if (current()) scheduler.finishRetention(tag, 'host-unavailable');
    }
  }

  async function resume() {
    const transition = committedTransition;
    const current = () => transition === committedTransition && isCurrentMount() && options.isVisible();
    try {
      await options.deliverVisibility(async () => {
        if (isCurrentMount()) await options.controller.resume();
      });
    } catch {
      if (current()) options.onResumeFailed();
      return;
    }
    if (current()) {
      options.pauseWindow(false);
      options.onResumed();
    }
  }

  return {
    observe(visibility: McpAppRetentionVisibility, lastInteractionAt: number) {
      if (!isCurrentMount()) return;
      if (options.isVisible()) {
        cancel();
        options.setRetained(false);
        return;
      }
      const tag = active ?? { owner, caller: 'renderer:window', viewId: options.viewId, mount, generation: ++generation };
      active = tag;
      const { entry, suspend: pause } = scheduler.observe(tag, visibility, lastInteractionAt);
      if (active !== tag) return;
      if (!entry) {
        active = undefined;
        pendingSuspend = undefined;
      }
      options.setRetained(!!entry);
      if (entry && pause !== undefined) {
        pendingSuspend = () => { void suspend(tag, entry, pause, visibility.localPlugin); };
      }
    },
    commitVisibility(visible: boolean) {
      if (!isCurrentMount()) return;
      if (visible && needsResume) {
        committedTransition++;
        needsResume = false;
        void resume();
      } else if (!visible && pendingSuspend) {
        const start = pendingSuspend;
        pendingSuspend = undefined;
        committedTransition++;
        needsResume = true;
        start();
      }
    },
    hiddenActivity() {
      if (active && isCurrentMount()) scheduler.finishRetention(active, 'hidden-activity');
    },
    dispose() {
      closeByMount.delete(mount);
      cancel();
    },
  };
}
