import { useSyncExternalStore } from 'react';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { reportMobileDiagnosticError } from '@/debug/reportMobileError';
import { getMobileAgentNetPreferences } from './agentNetPreferences';
import { getSelfHostedRelayRouteGeneration } from './selfHostedRelayRouting';

let refused: { scope: string; reason: string } | null = null;
const listeners = new Set<() => void>();

function scope(): string | null {
  const owner = getMobileAuthOwner();
  if (!owner.accountKey) return null;
  return JSON.stringify([owner.accountKey, getSelfHostedRelayRouteGeneration(), getMobileAgentNetPreferences().generation]);
}
function publish(): void { for (const listener of listeners) listener(); }
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function mobileAgentNetIdentityRefused(): boolean {
  const current = scope();
  return current !== null && refused?.scope === current;
}

const KNOWN_REFUSAL_STAGES: Readonly<Record<string, string>> = {
  DEVICE_REVOKED: 'device_revoked',
  DEVICE_NOT_FOUND: 'device_not_found',
  UNAUTHORIZED: 'unauthorized',
  FORBIDDEN: 'forbidden',
  TOKEN_EXPIRED: 'token_expired',
  TOKEN_INVALID: 'token_invalid',
  KEY_MISMATCH: 'key_mismatch',
  INVALID_SIGNATURE: 'invalid_signature',
  HTTP_401: 'http_401',
  HTTP_403: 'http_403',
};

export function recordMobileAgentNetRefusal(reason: string): boolean {
  const current = scope();
  if (!current) return false;
  if (refused?.scope !== current) {
    mobileDebugLog('warn', 'device-link', 'agent-net refused this phone; running on Device Link', { reason });
    const stage = KNOWN_REFUSAL_STAGES[reason.trim().toUpperCase()] ?? 'refused';
    reportMobileDiagnosticError({
      domain: 'agent-net',
      code: 'AGENT_NET_REFUSED',
      stage,
    });
  }
  refused = { scope: current, reason };
  publish();
  return true;
}

export function clearMobileAgentNetRefusal(): void {
  if (!refused) return;
  refused = null;
  publish();
}

export function useMobileAgentNetIdentityRefused(): boolean {
  return useSyncExternalStore(subscribe, mobileAgentNetIdentityRefused);
}
