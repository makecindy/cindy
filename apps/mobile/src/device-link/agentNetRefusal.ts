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

export function recordMobileAgentNetRefusal(reason: string): boolean {
  const current = scope();
  if (!current) return false;
  if (refused?.scope !== current) {
    mobileDebugLog('warn', 'device-link', 'agent-net refused this phone; running on Device Link', { reason });
    const normalizedStage = reason
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '_')
      .slice(0, 32);
    reportMobileDiagnosticError({
      domain: 'agent-net',
      code: 'AGENT_NET_REFUSED',
      ...(normalizedStage ? { stage: normalizedStage } : {}),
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
