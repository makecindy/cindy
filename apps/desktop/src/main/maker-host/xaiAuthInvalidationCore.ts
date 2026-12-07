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


/**
 * 凭证被作废并清空后的 UI 收尾(bootstrap 注入)。
 *
 * 用注入而不是直接 import maker-host/index 的 broadcast:那条路会在
 * index → proxy host → 本模块 之间成环。与 claude adapter 的
 * setOnInvalidatedBroadcast 同一模式。
 *
 * 通知由 grok 服务的统一失效出口发出 —— 常规到期刷新被作废与这里的强制收口都经它,
 * 所以回调转交给服务保存,本模块不再按 recover 结果自行通知(否则强制路径会通知两次)。
 */
function setXaiAuthInvalidatedHandler(cb: (providerId: string) => void): void {
  setGrokAuthInvalidatedHandler(cb);
}

/** 全局唯一的 xAI 凭证收口入口(两条 agent 链路共用)。 */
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
