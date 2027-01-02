import {
  getDataOwnerGeneration,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import type { ProviderHookView } from '../../../shared/hookControlIpc';

export const ORG_IM_CONNECT_PROVIDERS = ['wecom', 'dingtalk'] as const;
export type OrgImConnectProvider = (typeof ORG_IM_CONNECT_PROVIDERS)[number];

export const ORG_IM_CONNECT_INTENT_TTL_MS = 30_000;

interface PendingOrgImConnectIntent {
  expiresAt: number;
  owner: DataOwnerGeneration;
}

const pending = new Map<OrgImConnectProvider, PendingOrgImConnectIntent>();
const listeners = new Set<() => void>();

function notifyListeners(): void {
  for (const listener of [...listeners]) listener();
}

subscribeDataOwnerGeneration(() => {
  if (pending.size === 0) return;
  const currentOwner = getDataOwnerGeneration();
  let changed = false;
  for (const [provider, entry] of [...pending.entries()]) {
    if (entry.owner !== currentOwner) {
      pending.delete(provider);
      changed = true;
    }
  }
  if (changed) notifyListeners();
});

export function requestOrgImConnect(
  provider: OrgImConnectProvider,
  now = Date.now(),
  owner: DataOwnerGeneration = getDataOwnerGeneration(),
): void {
  if (getDataOwnerGeneration() !== owner) return;
  pending.set(provider, { expiresAt: now + ORG_IM_CONNECT_INTENT_TTL_MS, owner });
  notifyListeners();
}

export function hasOrgImConnectIntent(provider: OrgImConnectProvider, now = Date.now()): boolean {
  const entry = pending.get(provider);
  if (entry === undefined) return false;
  if (getDataOwnerGeneration() !== entry.owner || entry.expiresAt <= now) {
    pending.delete(provider);
    return false;
  }
  return true;
}

export function clearOrgImConnectIntent(
  provider: OrgImConnectProvider,
  expectedOwner?: DataOwnerGeneration,
): void {
  if (expectedOwner !== undefined) {
    const entry = pending.get(provider);
    if (!entry || entry.owner !== expectedOwner) {
      return;
    }
  }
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
