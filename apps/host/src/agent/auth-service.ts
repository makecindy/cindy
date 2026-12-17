import { EventEmitter } from 'node:events';
import type { createHostNativeModelDiscovery } from './native-model-discovery.js';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import type { Maker } from '@cindy/maker-core';
import { registerMakerAuthHandlers, type AuthLoginController } from '../../../desktop/src/main/maker-ipc/authHandlers.js';
import type { IpcHandler } from '../../../desktop/src/main/maker-ipc/ipcHandlerRegistry.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';

export function createHostAgentAuth(options: {
  nativeModels: Pick<ReturnType<typeof createHostNativeModelDiscovery>, 'authChanged'>;
  maker: Maker; readApiKey(): string | null; publish(channel: string, payload: unknown): void;
}) {
  const owner = activeOwnerScopeKey();
  let closed = false;
  const controllers = new Map<string, AuthLoginController & EventEmitter>();
  const handlers = new Map<string, IpcHandler>();
  const ownerCurrent = () => !closed && owner === activeOwnerScopeKey() && !isAppSessionBoundaryPending();
  const check = () => {
    if (!ownerCurrent()) throw new Error('AUTH_OWNER_CHANGED');
  };
  registerMakerAuthHandlers({ handle: (channel, handler) => handlers.set(channel, handler) }, options.maker,
    (channel, payload) => {
      if (!ownerCurrent()) return;
      if (channel === MAKER_PUSH.AUTH_STATE_CHANGED && payload && typeof payload === 'object'
        && 'agentKind' in payload && payload.agentKind === 'claude-code'
        && 'authenticated' in payload && typeof payload.authenticated === 'boolean' && !('errorReason' in payload)) {
        options.nativeModels.authChanged('anthropic', payload.authenticated);
      }
      options.publish(channel, payload);
    },
    options.readApiKey, (authenticated, applied, current) => {
      if (ownerCurrent() && current()) options.nativeModels.authChanged('openai', authenticated, applied);
    },
    event => typeof event === 'string' ? controllers.get(event) ?? null : null);
  return {
    async invoke(channel: string, args: unknown[], caller: string) {
      check();
      if (!caller) throw new Error('Authenticated login controller is required');
      const handler = handlers.get(channel);
      if (!handler) throw new Error('Unknown authentication operation');
      if (!controllers.has(caller)) controllers.set(caller, Object.assign(new EventEmitter(), { id: caller }));
      const result = await handler(caller, ...args); check(); return result;
    },
    releaseCaller(caller: string) {
      const controller = controllers.get(caller); controllers.delete(caller); controller?.emit('destroyed');
    },
    close() {
      closed = true;
      for (const controller of controllers.values()) controller.emit('destroyed');
      controllers.clear();
    },
  };
}
