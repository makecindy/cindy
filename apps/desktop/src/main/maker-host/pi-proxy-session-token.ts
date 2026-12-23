import { createHmac, randomBytes } from 'node:crypto';

import {
  addProviderSecretsClearedListener,
  readPiProxyDerivationKey,
  writePiProxyDerivationKey,
} from '../secrets/providerSecretStore.js';

const KEY_RE = /^[a-f0-9]{64}$/;
let cachedKey: string | null | undefined;
let unregisterClearListener: (() => void) | null = null;

function ensureClearListener(): void {
  if (unregisterClearListener) return;
  unregisterClearListener = addProviderSecretsClearedListener(() => {
    cachedKey = undefined;
  });
}

function getOrCreateDerivationKey(): string | null {
  ensureClearListener();
  if (cachedKey !== undefined) return cachedKey;
  const existing = readPiProxyDerivationKey();
  if (existing && KEY_RE.test(existing)) {
    cachedKey = existing;
    return existing;
  }
  const created = randomBytes(32).toString('hex');
  if (!writePiProxyDerivationKey(created)) return null;
  cachedKey = created;
  return created;
}

export function derivePiProxySessionToken(sessionId: string): string {
  const key = getOrCreateDerivationKey();
  if (!key) {
    throw new Error(
      '[PI_PROXY_DERIVATION_KEY_UNAVAILABLE] Cannot persist remote Pi proxy authentication; reconnect after secure storage becomes available.',
    );
  }
  return createHmac('sha256', key).update(sessionId).digest('base64url');
}

export function resetPiProxyDerivationKeyCacheForTests(): void {
  cachedKey = undefined;
  unregisterClearListener?.();
  unregisterClearListener = null;
}
