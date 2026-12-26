import type { ProviderHookView } from '../../../shared/hookControlIpc';

export const ORG_IM_CONNECT_PROVIDERS = ['wecom', 'dingtalk'] as const;
export type OrgImConnectProvider = (typeof ORG_IM_CONNECT_PROVIDERS)[number];

export const ORG_IM_CONNECT_INTENT_TTL_MS = 30_000;

const pending = new Map<OrgImConnectProvider, number>();
const listeners = new Set<() => void>();

export function requestOrgImConnect(provider: OrgImConnectProvider, now = Date.now()): void {
  pending.set(provider, now + ORG_IM_CONNECT_INTENT_TTL_MS);
  for (const listener of [...listeners]) listener();
}

export function hasOrgImConnectIntent(provider: OrgImConnectProvider, now = Date.now()): boolean {
  const expiresAt = pending.get(provider);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    pending.delete(provider);
    return false;
  }
  return true;
}

export function clearOrgImConnectIntent(provider: OrgImConnectProvider): void {
  pending.delete(provider);
}

export function subscribeOrgImConnectIntent(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type OrgImConnectStep = 'wait' | 'enable' | 'start' | 'copy' | 'done';

export function nextOrgImConnectStep(
  view: Pick<ProviderHookView, 'enabled' | 'url' | 'status' | 'available' | 'capabilityPending' | 'binding'>,
): OrgImConnectStep {
  if (!view.enabled) return view.url.length === 0 ? 'done' : 'enable';
  if (view.status !== 'connected' || view.capabilityPending) return 'wait';
  if (!view.available) return 'done';
  const state = view.binding?.state ?? 'none';
  if (state === 'confirmed' || state === 'awaiting_confirmation') return 'done';
  if (state === 'pending') return view.binding?.bindCode ? 'copy' : 'wait';
  if (state === 'none') return 'start';
  return view.binding?.actions.includes('retry') ? 'start' : 'done';
}
