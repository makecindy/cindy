import { ipcRenderer } from 'electron';
import {
  GHOST_PANEL_DETACH_READY_CHANNEL,
  GHOST_PANEL_LIFECYCLE_CHANNEL,
  isValidGhostPanelDetachRequestId,
  parseGhostPanelLifecycleMessage,
  type GhostPanelDetachReadyMessage,
  type GhostPanelLifecycleMessage,
} from '@cindy/plugin-protocol';

export type GhostPanelLifecycleListener = (
  message: GhostPanelLifecycleMessage,
  ack: () => void,
) => void | Promise<void>;

export interface GhostPageLifecycleIpc {
  on(channel: string, listener: (_event: unknown, ...args: unknown[]) => void): unknown;
  sendToHost(channel: string, ...args: unknown[]): void;
}

export interface PluginPageLifecycleApi {
  onPanelLifecycle: (listener: GhostPanelLifecycleListener) => () => void;
  notifyDetachReady: (requestId: string) => void;
}

/**
 * Plugin page guest bridge for `panel-lifecycle` / `detach-ready` handshake.
 * Uses only `<webview>` host-to-guest (`webview.send`) and guest-to-host (`ipcRenderer.sendToHost`)
 * messaging; never reaches `ipcMain` and grants no host privilege.
 */
export function createPluginPageLifecycleApi(
  ipc: GhostPageLifecycleIpc = ipcRenderer,
): PluginPageLifecycleApi {
  const listeners = new Set<GhostPanelLifecycleListener>();
  let subscribed = false;

  const notifyDetachReady = (requestId: string): void => {
    if (!isValidGhostPanelDetachRequestId(requestId)) return;
    const ackMessage: GhostPanelDetachReadyMessage = {
      type: GHOST_PANEL_DETACH_READY_CHANNEL,
      requestId,
    };
    ipc.sendToHost(GHOST_PANEL_DETACH_READY_CHANNEL, ackMessage);
  };

  const ensureSubscribed = () => {
    if (subscribed) return;
    subscribed = true;
    ipc.on(GHOST_PANEL_LIFECYCLE_CHANNEL, (_event: unknown, raw: unknown) => {
      const message = parseGhostPanelLifecycleMessage(raw);
      if (!message) return;
      let acked = false;
      const ack = () => {
        if (acked) return;
        acked = true;
        notifyDetachReady(message.requestId);
      };
      for (const listener of [...listeners]) {
        try {
          const result = listener(message, ack);
          if (result && typeof (result as PromiseLike<unknown>).then === 'function') {
            void Promise.resolve(result).catch(() => {
              // Isolate async listener rejections so preload does not emit unhandled rejections.
            });
          }
        } catch {
          // A faulty plugin listener must not prevent sibling listeners or break the host deadline.
        }
      }
    });
  };

  return {
    onPanelLifecycle(listener: GhostPanelLifecycleListener): () => void {
      if (typeof listener !== 'function') return () => {};
      ensureSubscribed();
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    notifyDetachReady,
  };
}
