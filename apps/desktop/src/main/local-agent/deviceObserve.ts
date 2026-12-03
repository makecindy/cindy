import {
  resolveSessionRightStatus,
  type SessionActivityTransition,
} from '@cindy/maker-shared/session-activity';
import { getAgentIslandService, onAgentIslandServiceReady } from '../agent-island/service.js';
import { openMainWindowSession } from '../deepLink.js';
import {
  assertDeviceObservableTask,
  listDeviceObserveTasks,
} from '../maker-ipc/pluginObserveTasks.js';
import { LocalAgentError, type LocalAgentDeviceObserve } from './server.js';

/** Ignore in-turn streaming progress ticks that cannot alter a device's task projection. */
function hasDeviceProjectionChange(transition?: SessionActivityTransition): boolean {
  if (!transition?.previous || !transition.current) return true;
  const { previous, current } = transition;
  return (
    resolveSessionRightStatus(previous) !== resolveSessionRightStatus(current) ||
    previous.startedAtMs !== current.startedAtMs ||
    previous.recordStatus !== current.recordStatus
  );
}

/** Task observation for external devices; the island may start after this host, so attach lazily. */
export function desktopDeviceObserve(assertCurrent: () => void): LocalAgentDeviceObserve {
  const listeners = new Set<() => void>();
  let detach: (() => void) | undefined;
  let cancelReady: (() => void) | undefined;
  const notifyListeners = () => {
    for (const listener of listeners) listener();
  };
  const onActivityTransition = (transition?: SessionActivityTransition) => {
    if (hasDeviceProjectionChange(transition)) notifyListeners();
  };
  const attach = () => {
    if (detach || !listeners.size) return;
    const service = getAgentIslandService();
    if (service) {
      detach = service.subscribeSessionActivity(onActivityTransition);
      return;
    }
    if (cancelReady) return;
    cancelReady = onAgentIslandServiceReady((readyService) => {
      cancelReady = undefined;
      if (!listeners.size) return;
      detach = readyService.subscribeSessionActivity(onActivityTransition);
      notifyListeners();
    });
  };
  return {
    async tasks() {
      assertCurrent();
      attach();
      const tasks = await listDeviceObserveTasks();
      assertCurrent();
      return tasks;
    },
    subscribe(listener) {
      listeners.add(listener);
      attach();
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        detach?.();
        detach = undefined;
        cancelReady?.();
        cancelReady = undefined;
      };
    },
    async focus(sessionId, focus, assertAuthorized) {
      assertCurrent();
      assertAuthorized?.();
      try {
        await assertDeviceObservableTask(sessionId);
      } catch (error) {
        if (error instanceof Error && error.message === 'TARGET_UNAVAILABLE') {
          throw new LocalAgentError('TARGET_UNAVAILABLE', '该任务不存在或不可查看。');
        }
        throw error;
      }
      assertCurrent();
      assertAuthorized?.();
      openMainWindowSession(sessionId, { focus });
    },
  };
}
