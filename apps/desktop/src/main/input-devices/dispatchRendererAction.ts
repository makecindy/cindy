/**
 * Shared main-process dispatcher for hardware input-device renderer actions.
 *
 * All input devices (Work Louder, Xbox/PlayStation/Switch/Generic gamepads, and
 * future adapters) route "Open buddy" (`type: 'bot'`) through this single gate so
 * account-switch fencing, ownerStamp attachment, primary-window routing, and
 * window focusing stay identical across hardware.
 *
 * Security invariant: hardware `bot` actions only navigate to the buddy's main
 * chat; they never send messages, start voice recording, or bypass permissions.
 */

import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import {
  WORKLOUDER_CODEX_ACTION_CHANNEL,
  type WorkLouderCodexRendererAction,
} from '../../shared/workLouderCodex.js';
import type { WorkLouderCodexActionWindowLike } from '../worklouder-codex/actionWindow.js';

export interface SendableInputDeviceWindow extends WorkLouderCodexActionWindowLike {
  webContents: {
    isDestroyed(): boolean;
    isLoading(): boolean;
    send(channel: string, payload: unknown): void;
  };
}

export interface InputDeviceRendererActionDispatcherDeps<
  TWindow extends SendableInputDeviceWindow,
> {
  resolveWindow(action: WorkLouderCodexRendererAction): TWindow | null;
  canDispatchBot(): boolean;
  getOwnerPushStamp(): DataOwnerPushStamp;
  focusMainWindow(): void;
  openExternalUrl(url: string): Promise<void>;
  onExternalUrlError(error: unknown): void;
  onUndelivered?(action: WorkLouderCodexRendererAction): void;
}

export function createInputDeviceRendererActionDispatcher<
  TWindow extends SendableInputDeviceWindow,
>(deps: InputDeviceRendererActionDispatcherDeps<TWindow>) {
  function sendWindowMessage(win: TWindow, channel: string, payload: unknown): boolean {
    if (win.isDestroyed() || win.webContents.isDestroyed() || win.webContents.isLoading()) {
      return false;
    }
    win.webContents.send(channel, payload);
    return true;
  }

  return function dispatchInputDeviceRendererAction(
    action: WorkLouderCodexRendererAction,
    focus = true,
  ): void {
    if (action.type === 'bot') {
      if (!deps.canDispatchBot()) return;
      const win = deps.resolveWindow(action);
      if (!win) return;
      const ownerStamp = deps.getOwnerPushStamp();
      if (
        sendWindowMessage(win, WORKLOUDER_CODEX_ACTION_CHANNEL, { ...action, ownerStamp }) &&
        focus
      ) {
        deps.focusMainWindow();
      }
      return;
    }
    if (action.type === 'external-url') {
      void deps.openExternalUrl(action.url).catch((error: unknown) => {
        deps.onExternalUrlError(error);
      });
      return;
    }
    const win = deps.resolveWindow(action);
    if (win && sendWindowMessage(win, WORKLOUDER_CODEX_ACTION_CHANNEL, action)) return;
    deps.onUndelivered?.(action);
  };
}
