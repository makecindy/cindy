import { useSyncExternalStore } from 'react';
import * as authOwnerGeneration from '@/auth/authOwnerGeneration';
import { MOBILE_VISUAL_MOCK_ENABLED } from '@/config/env';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { getMobileAgentNetPreferences, subscribeMobileAgentNetPreferences } from './agentNetPreferences';
import { getActiveSelfHostedRelay, getSelfHostedRelayRouteGeneration, subscribeSelfHostedRelayRoute } from './selfHostedRelayRouting';

export const AGENT_NET_REENROLLMENT_APPROVAL_REASON = 'DEVICE_REENROLLMENT_REQUIRES_APPROVAL';

let refused: { scope: string; reason: string } | null = null;
const listeners = new Set<() => void>();

function scope(): string | null {
  const owner = authOwnerGeneration.getMobileAuthOwner();
  if (!owner.accountKey) return null;
  return JSON.stringify([owner.accountKey, getSelfHostedRelayRouteGeneration(), getMobileAgentNetPreferences().generation]);
}
function publish(): void { for (const listener of listeners) listener(); }
function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function mobileAgentNetIdentityRefusalReason(): string | null {
  const current = scope();
  return current !== null && refused?.scope === current ? refused.reason : null;
}

export function mobileAgentNetIdentityRefused(): boolean {
  return mobileAgentNetIdentityRefusalReason() !== null;
}

export function isMobileAgentNetReenrollmentApprovalReason(reason: string | null | undefined): boolean {
  return reason === AGENT_NET_REENROLLMENT_APPROVAL_REASON;
}

export function mobileAgentNetRefusalVisibleReason(): string | null {
  if (MOBILE_VISUAL_MOCK_ENABLED || getActiveSelfHostedRelay() !== null) return null;
  if (!getMobileAgentNetPreferences().enabled) return null;
  return mobileAgentNetIdentityRefusalReason();
}

export function recordMobileAgentNetRefusal(reason: string): boolean {
  const current = scope();
  if (!current) return false;
  if (refused?.scope !== current || refused.reason !== reason) {
    mobileDebugLog('warn', 'device-link', 'agent-net refused this phone; running on Device Link', { reason });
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

function subscribeScopedRefusal(listener: () => void): () => void {
  const offRefusal = subscribe(listener);
  const offPrefs = subscribeMobileAgentNetPreferences(listener);
  const offRelay = subscribeSelfHostedRelayRoute(listener);
  const offOwner = typeof authOwnerGeneration.subscribeMobileAuthOwner === 'function'
    ? authOwnerGeneration.subscribeMobileAuthOwner(listener)
    : () => {};
  return () => {
    offRefusal();
    offPrefs();
    offRelay();
    offOwner();
  };
}

export function useMobileAgentNetIdentityRefused(): boolean {
  return useSyncExternalStore(subscribeScopedRefusal, mobileAgentNetIdentityRefused, mobileAgentNetIdentityRefused);
}

export function useMobileAgentNetIdentityRefusalReason(): string | null {
  return useSyncExternalStore(subscribeScopedRefusal, mobileAgentNetIdentityRefusalReason, mobileAgentNetIdentityRefusalReason);
}

export function useMobileAgentNetVisibleRefusalReason(): string | null {
  return useSyncExternalStore(
    subscribeScopedRefusal,
    mobileAgentNetRefusalVisibleReason,
    mobileAgentNetRefusalVisibleReason,
  );
}
