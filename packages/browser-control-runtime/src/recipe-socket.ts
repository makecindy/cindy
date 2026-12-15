import { openCdpWebSocket } from "./_generated/extension/src/browser/cdp.helpers.js";
import type { RecipeTransport } from "./recipe-sessions.js";
import type { WindowsChromeOwnershipGuard } from "./shim/managed-chrome-ownership.js";

export async function openRecipeSocket(
  wsUrl: string,
  ownership?: WindowsChromeOwnershipGuard,
): Promise<RecipeTransport> {
  if (ownership) await ownership.assertOwnership();
  const socket = openCdpWebSocket(wsUrl, { handshakeTimeoutMs: 10_000 });
  const pending = new Map<
    number,
    {
      resolve(value: unknown): void;
      reject(error: Error): void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  const listeners = new Set<
    (method: string, params: Record<string, unknown>) => void
  >();
  const closeListeners = new Set<() => void>();
  let stopWatchingOwnership: (() => void) | undefined;
  let closeError: Error | undefined;
  let next = 0;
  const dispose = (error = new Error("Recipe browser connection closed")) => {
    if (closeError) return;
    closeError = error;
    stopWatchingOwnership?.();
    for (const item of pending.values()) {
      clearTimeout(item.timer);
      item.reject(error);
    }
    pending.clear();
    listeners.clear();
    for (const listener of closeListeners) listener();
    closeListeners.clear();
    socket.close();
  };
  socket.on("close", () => dispose());
  socket.on("error", (error) => dispose(error));
  socket.on("message", (bytes) => {
    let message: {
      id?: number;
      method?: string;
      params?: Record<string, unknown>;
      result?: unknown;
      error?: { message?: string };
    };
    try {
      message = JSON.parse(String(bytes));
    } catch {
      return;
    }
    if (message.id !== undefined) {
      const item = pending.get(message.id);
      if (!item) return;
      pending.delete(message.id);
      clearTimeout(item.timer);
      if (message.error)
        item.reject(
          new Error(message.error.message ?? "Recipe CDP command failed"),
        );
      else item.resolve(message.result);
    } else if (message.method) {
      for (const listener of listeners)
        listener(message.method, message.params ?? {});
    }
  });
  const opened = new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
    socket.once("close", () =>
      reject(new Error("Recipe browser connection closed")),
    );
  });
  stopWatchingOwnership = ownership?.onRevoked?.(dispose);
  try {
    await opened;
    if (ownership) await ownership.assertOwnership();
    if (closeError) throw closeError;
  } catch (error) {
    const failure = closeError ?? error;
    dispose();
    throw failure;
  }
  return {
    async send(method, params) {
      if (ownership) await ownership.assertOwnership();
      if (closeError || socket.readyState !== socket.OPEN) {
        throw closeError ?? new Error("Recipe browser connection closed");
      }
      const id = ++next;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(dispose, 30_000);
        pending.set(id, { resolve, reject, timer });
        try {
          socket.send(JSON.stringify({ id, method, params }));
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onClose(listener) {
      if (closeError) listener();
      else closeListeners.add(listener);
      return () => { closeListeners.delete(listener); };
    },
    dispose,
  };
}
