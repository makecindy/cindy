import {
  createXaiAuthInvalidationObserver,
  createXaiBridgeAuthInvalidator,
} from './xai-bridge-auth-invalidation.js';


export function createXaiAuthInvalidationHost(ports: {
  peekGrokAccessToken: typeof import('./grok-oauth-login.desktop.js').peekGrokAccessToken;
  recoverGrokAuthAfterRejection: typeof import('./grok-oauth-login.desktop.js').recoverGrokAuthAfterRejection;
  setGrokAuthInvalidatedHandler: typeof import('./grok-oauth-login.desktop.js').setGrokAuthInvalidatedHandler;
}) {
const { peekGrokAccessToken, recoverGrokAuthAfterRejection, setGrokAuthInvalidatedHandler } = ports;


function setXaiAuthInvalidatedHandler(cb: (providerId: string) => void): void {
  setGrokAuthInvalidatedHandler(cb);
}

const createForAccount = (providerId: string) => createXaiBridgeAuthInvalidator({
  getCurrentAccessToken: async () => peekGrokAccessToken(providerId),
  recover: async (_reason, failedAccessToken) =>
    await recoverGrokAuthAfterRejection(failedAccessToken, providerId),
});

const invalidators = new Map<string, ReturnType<typeof createForAccount>>(); function invalidateXaiBridgeAuth(input: Parameters<ReturnType<typeof createForAccount>>[0], providerId = 'xai') {
  let invalidator = invalidators.get(providerId);
  if (!invalidator) { invalidator = createForAccount(providerId); invalidators.set(providerId, invalidator); }
  return invalidator(input);
} function createXaiProxyAuthInvalidationObserver(
  resolveProviderId?: (ctx: Parameters<ReturnType<typeof createXaiAuthInvalidationObserver>>[0]) => string | null,
): ReturnType<
  typeof createXaiAuthInvalidationObserver
> {
  return (ctx) => {
    const providerId = resolveProviderId?.(ctx) ?? 'xai';
    return createXaiAuthInvalidationObserver((failure) => invalidateXaiBridgeAuth(failure, providerId))(ctx);
  };
}
return { setXaiAuthInvalidatedHandler, invalidateXaiBridgeAuth, createXaiProxyAuthInvalidationObserver };
}
