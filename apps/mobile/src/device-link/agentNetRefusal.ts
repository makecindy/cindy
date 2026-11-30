import { useSyncExternalStore } from 'react';
import { getMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { getMobileAgentNetPreferences } from './agentNetPreferences';
import { getSelfHostedRelayRouteGeneration } from './selfHostedRelayRouting';

/**
 * Agent-Net refused this phone's identity (agentNetRuntime.ts): for this account, route and switch generation the phone runs as
 * with Agent-Net off, on Device Link. Three places read it: the main connection (isMobileAgentNetActive), the signed statement to
 * computers, which must say "off" (agentNetMode.ts, docs/dev-rules/protocol-compatibility/agent-net-device-removal.md), and the
 * switch, which shows it with 「重新加入 Agent-Net」 (AgentNetSettingsGroup). 2026-11-30: a refused phone kept the switch on with
 * nothing shown and kept saying "on", so computers answered every Device Link request with "Encrypted transport required".
 */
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

/** True once the Agent-Net service refused this phone's identity; resets on account/route/preference change. */
export function mobileAgentNetIdentityRefused(): boolean {
  const current = scope();
  return current !== null && refused?.scope === current;
}

/**
 * Records the refusal for the current scope (false without a signed-in account). The reason — a status or error code such as
 * `AGENT_NET_UPGRADE_403` or `DEVICE_REVOKED`, never a credential — goes to the phone's diagnostic log once per scope.
 */
export function recordMobileAgentNetRefusal(reason: string): boolean {
  const current = scope();
  if (!current) return false;
  if (refused?.scope !== current) {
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

export function useMobileAgentNetIdentityRefused(): boolean {
  return useSyncExternalStore(subscribe, mobileAgentNetIdentityRefused);
}
