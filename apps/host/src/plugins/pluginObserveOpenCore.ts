import { openPluginSession } from '../../../desktop/src/main/maker-ipc/pluginSessionNavigation.js';
import type { HostPluginTaskWindow } from './pluginTaskControlsCore.js';

export interface HostPluginObserveOpenPorts {
  window(): HostPluginTaskWindow | undefined;
  assertObservableTask(taskId: string, guard: () => void): Promise<void>;
  readSession(sessionId: string, guard: () => void): Promise<unknown>;
}

const fail = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};

export function createHostPluginObserveOpen(ports: HostPluginObserveOpenPorts) {
  const originalWindow = () => {
    const window = ports.window();
    return window?.available() ? window : fail('HOST_NOT_READY');
  };
  const stillOriginal = (window: HostPluginTaskWindow) => {
    if (ports.window() !== window || !window.available()) fail('HOST_NOT_READY');
  };
  const focused = async (focus: Promise<boolean> | undefined) => {
    if (!focus || !await focus) fail('HOST_NOT_READY');
  };

  return {
    async openTask(taskId: string, guard: () => void): Promise<void> {
      const window = originalWindow();
      await ports.assertObservableTask(taskId, guard);
      guard();
      stillOriginal(window);
      await focused(window.focus(taskId));
    },
    async openSession(sessionId: string, guard: () => void): Promise<void> {
      const window = originalWindow();
      let focus: Promise<boolean> | undefined;
      await openPluginSession({
        selfDeviceId: () => null,
        closeEpoch: () => 0,
        readLocal: id => ports.readSession(id, guard),
        readRemote: () => fail('UNSUPPORTED_CAPABILITY'),
        navigate(id, deviceId) {
          if (deviceId !== 'local') fail('UNSUPPORTED_CAPABILITY');
          stillOriginal(window);
          focus = window.focus(id);
        },
      }, sessionId, undefined, guard);
      await focused(focus);
    },
  };
}
