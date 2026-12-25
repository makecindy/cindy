import { AsyncLocalStorage } from 'node:async_hooks';
import type {
  PluginSecretOffer,
  PluginConnectionOffer,
  PluginConnectionInput,
  PluginOauthCallback,
  PluginOauthOffer,
  PluginDeviceOffer,
  PluginAuthorizationOffer,
  PluginDeviceOpened,
  InputHandoffOffer,
  InputHandoffSubmission,
} from '@cindy/device-link';

export interface RemoteOauthContext {
  scope: string;
  peer?: string;
  assertCurrent(): void;
  authorize(offer: PluginOauthOffer, signal: AbortSignal): Promise<PluginOauthCallback>;
  authorizeDevice?(offer: PluginDeviceOffer, signal: AbortSignal): Promise<void>;
  authorizePlugin?(
    offer: PluginAuthorizationOffer,
    signal: AbortSignal,
  ): Promise<PluginOauthCallback | PluginDeviceOpened>;
  submitSecret?(offer: PluginSecretOffer): Promise<string>;
  submitConnection?(offer: PluginConnectionOffer): Promise<PluginConnectionInput>;
  submitInput?(offer: InputHandoffOffer): Promise<InputHandoffSubmission>;
  readonly expiresAt?: number;
  cancelled?: AbortSignal;
  finish(ok: boolean): void;
}
const storage = new AsyncLocalStorage<RemoteOauthContext>();
export const getRemoteOauthContext = () => storage.getStore();
export function withRemoteOauthContext<T>(context: RemoteOauthContext, action: () => T): T {
  return storage.run(context, action);
}
const closedListeners = new Set<(requestId: string) => void>();
export function onOauthCardClosed(listener: (requestId: string) => void): () => void {
  closedListeners.add(listener);
  return () => {
    closedListeners.delete(listener);
  };
}
export function notifyOauthCardClosed(requestId: string): void {
  for (const listener of closedListeners) listener(requestId);
}
