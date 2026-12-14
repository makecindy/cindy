import { isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  createMcpAppRetentionScheduler,
  type McpAppRetentionClose,
  type McpAppRetentionScheduler,
  type McpAppRetentionTag,
  type McpAppRetentionVisibility,
} from '@/mcpAppRetentionScheduler';
import type { McpAppController } from '@cindy/maker-shared/mcp-app-controller';
import type { McpAppRetentionEntry } from '../../../shared/mcpAppRetention';

const closeByMount = new WeakMap<object, McpAppRetentionClose>();
let windowScheduler: McpAppRetentionScheduler | undefined;

export function bindMcpAppCardRetention(options: {
  controller: McpAppController;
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
  let needsResume = false;
  const isCurrentMount = () => closeByMount.has(mount) && options.controller.document?.viewId === options.viewId &&
    isDataOwnerGenerationCurrent(options.owner);

  closeByMount.set(mount, (tag, kind) => {
    if (!active || tag.generation !== active.generation || !isCurrentMount()) return;
    active = undefined;
    if (kind === 'retained') options.onRetainedClose();
    options.setRetained(false);
  });

  function cancel() {
    const tag = active;
    active = undefined;
    if (tag) scheduler.cancelRetention(tag);
  }

  async function suspend(tag: McpAppRetentionTag, entry: McpAppRetentionEntry, windowHidden: boolean, localPlugin: boolean) {
    const current = () => active === tag && isCurrentMount();
    if (windowHidden) options.pauseWindow(true);
    try {
      await options.controller.suspend(windowHidden);
      if (!localPlugin || !current()) return;
      const evicted = await options.waitForRelease(entry);
      if (evicted === true && current()) scheduler.finishRetention(tag, 'host-eviction');
    } catch {
      if (current()) scheduler.finishRetention(tag, 'host-unavailable');
    }
  }

  async function resume() {
    const resumeGeneration = generation;
    const current = () => resumeGeneration === generation && isCurrentMount() && options.isVisible();
    try {
      await options.controller.resume();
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
        if (needsResume) {
          needsResume = false;
          void resume();
        }
        return;
      }
      const tag = active ?? { owner, caller: 'renderer:window', viewId: options.viewId, mount, generation: ++generation };
      active = tag;
      const { entry, suspend: pause } = scheduler.observe(tag, visibility, lastInteractionAt);
      if (active !== tag) return;
      if (!entry) active = undefined;
      options.setRetained(!!entry);
      if (entry && pause !== undefined) {
        needsResume = true;
        void suspend(tag, entry, pause, visibility.localPlugin);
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
