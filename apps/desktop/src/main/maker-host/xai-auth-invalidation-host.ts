import { peekGrokAccessToken, recoverGrokAuthAfterRejection, setGrokAuthInvalidatedHandler } from './grok-oauth-login.desktop.js';
import { createXaiAuthInvalidationHost } from './xaiAuthInvalidationCore.js';
export const { setXaiAuthInvalidatedHandler, invalidateXaiBridgeAuth, createXaiProxyAuthInvalidationObserver } = createXaiAuthInvalidationHost({
  peekGrokAccessToken: (...args) => peekGrokAccessToken(...args),
  recoverGrokAuthAfterRejection: (...args) => recoverGrokAuthAfterRejection(...args),
  setGrokAuthInvalidatedHandler: (...args) => setGrokAuthInvalidatedHandler(...args),
});
