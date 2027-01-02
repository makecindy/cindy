import { isSharedTaskMediaKey } from '@cindy/device-link';
import { DEVICE_LINK_API_BASE_URL, getOfficialDeviceLinkApiBaseUrl, setDeviceLinkApiBaseOverride } from '@/config/env';
import { coldStartRelayKey, setColdStartRelayRoute } from '../session/mobileColdStartCache';
import { endCurrentRelayAccess } from './remoteAccessTargets';

export interface SelfHostedRelayRoute {
  relayId: string;
  name: string;
  baseUrl: string;
  credential: string | null;
  signing: SelfHostedRelaySigning | null;
  agentNetOnly?: boolean;
  shared?: { ownerName: string | null };
}

export function isAgentNetOnlyRoute(route: SelfHostedRelayRoute | null): boolean {
  return route?.agentNetOnly === true;
}

export interface SelfHostedRelaySigning {
  agentNet?: import('./agentNetMembership').MobileAgentNetMembership;
  deviceId: string;
  ownerPublicKey: string;
  seed: string;
}

export function deviceLinkMediaApiBaseUrl(key: unknown): string {
  return isSharedTaskMediaKey(key) ? getOfficialDeviceLinkApiBaseUrl() : DEVICE_LINK_API_BASE_URL;
}

export type SelfHostedRelayAuthorization =
  | { kind: 'relay'; credential: string }
  | { kind: 'blocked' };

let active: SelfHostedRelayRoute | null = null;
let generation = 0;
let loading = false;
let loadWaiters: Array<() => void> = [];
const knownRelayBases = new Set<string>();
const listeners = new Set<() => void>();

export function normalizeSelfHostedRelayBase(url: string): string {
  const trimmed = url.trim().replace(/\/+$/, '');
  const match = /^([a-z][a-z0-9+.-]*:\/\/[^/?#]+)(.*)$/i.exec(trimmed);
  return match ? match[1].toLowerCase() + match[2] : trimmed;
}

function sameSigning(a: SelfHostedRelaySigning | null, b: SelfHostedRelaySigning | null): boolean {
  if (!a || !b) return a === b;
  return a.deviceId === b.deviceId && a.ownerPublicKey === b.ownerPublicKey && a.seed === b.seed
    && JSON.stringify(a.agentNet ?? null) === JSON.stringify(b.agentNet ?? null);
}

function sameRoute(a: SelfHostedRelayRoute | null, b: SelfHostedRelayRoute | null): boolean {
  if (!a || !b) return a === b;
  return a.relayId === b.relayId && a.name === b.name && a.baseUrl === b.baseUrl && a.credential === b.credential
    && sameSigning(a.signing, b.signing) && !!a.agentNetOnly === !!b.agentNetOnly
    && JSON.stringify(a.shared ?? null) === JSON.stringify(b.shared ?? null);
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function getActiveSelfHostedRelay(): SelfHostedRelayRoute | null {
  return active;
}

export function getSelfHostedRelayRouteGeneration(): number {
  return generation;
}

export function subscribeSelfHostedRelayRoute(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setActiveSelfHostedRelay(next: SelfHostedRelayRoute | null, options?: { restored: true }): void {
  const normalized = next ? { ...next, baseUrl: normalizeSelfHostedRelayBase(next.baseUrl) } : null;
  if (normalized) knownRelayBases.add(normalized.baseUrl);
  const changed = !sameRoute(active, normalized);
  const baseChanged = (active?.baseUrl ?? null) !== (normalized?.baseUrl ?? null);
  const switchedRelay = baseChanged || active?.relayId !== normalized?.relayId;
  active = normalized;
  if (baseChanged) setDeviceLinkApiBaseOverride(normalized?.baseUrl ?? null);
  if (!changed) return;
  generation += 1;
  if (switchedRelay && !options?.restored) endCurrentRelayAccess();
  setColdStartRelayRoute(coldStartRelayKey(active), generation);
  notify();
}

export function setSelfHostedRelayLoading(next: boolean): void {
  if (loading === next) return;
  loading = next;
  if (next) return;
  const waiters = loadWaiters;
  loadWaiters = [];
  for (const resolve of waiters) resolve();
}

export function waitForSelfHostedRelayRoute(): Promise<void> {
  if (!loading) return Promise.resolve();
  return new Promise((resolve) => {
    loadWaiters.push(resolve);
  });
}

export function isSelfHostedRelayBaseUrl(baseUrl: string | undefined | null): boolean {
  if (!baseUrl) return false;
  if (!active && knownRelayBases.size === 0) return false;
  return knownRelayBases.has(normalizeSelfHostedRelayBase(baseUrl));
}

export function selfHostedRelayAuthorizationFor(
  baseUrl: string | undefined | null,
): SelfHostedRelayAuthorization | null {
  if (!isSelfHostedRelayBaseUrl(baseUrl)) return null;
  if (active?.credential && active.baseUrl === normalizeSelfHostedRelayBase(baseUrl!)) {
    return { kind: 'relay', credential: active.credential };
  }
  return { kind: 'blocked' };
}

export const __testing = {
  reset(): void {
    setActiveSelfHostedRelay(null);
    knownRelayBases.clear();
    setSelfHostedRelayLoading(false);
  },
};
