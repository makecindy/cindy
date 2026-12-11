import { randomBytes } from 'node:crypto';

import {
  addProviderSecretsClearedListener,
  readRemoteMcpBridgeToken,
  writeRemoteMcpBridgeToken,
} from '../secrets/providerSecretStore.js';

let cached: string | null | undefined;
let clearListenerRegistered = false;
let unregisterClearListener: (() => void) | null = null;

let tokenRotatedHook: (() => void) | null = null;

export function setRemoteMcpBridgeTokenRotatedHook(fn: (() => void) | null): void {
  tokenRotatedHook = fn;
}

function ensureClearListener(): void {
  if (clearListenerRegistered) return;
  clearListenerRegistered = true;
  unregisterClearListener = addProviderSecretsClearedListener(() => {
    cached = undefined;
    try {
      tokenRotatedHook?.();
    } catch {
    }
  });
}

export function getRemoteMcpBridgeToken(): string | null {
  ensureClearListener();
  if (cached !== undefined) return cached;
  const existing = readRemoteMcpBridgeToken();
  if (existing) {
    cached = existing;
    return existing;
  }
  const created = randomBytes(32).toString('hex');
  cached = writeRemoteMcpBridgeToken(created) ? created : null;
  return cached;
}

export function resetRemoteMcpBridgeTokenCacheForTests(): void {
  cached = undefined;
  unregisterClearListener?.();
  unregisterClearListener = null;
  clearListenerRegistered = false;
}
