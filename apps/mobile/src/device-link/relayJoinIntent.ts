import { useSyncExternalStore } from 'react';
import { parseRelayJoinLink, type RelayAccountOffer, type RelayJoinLink } from '@cindy/device-link';

import { getMobileAuthOwner, isMobileAuthOwnerCurrent, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';

export const RELAY_JOIN_ROUTE = '/relay-join';
const RELAY_JOIN_INTENT_TTL_MS = 10 * 60_000;

export interface RelayJoinIntent {
  id: number;
  link: RelayJoinLink | null;
  account?: RelayAccountOffer;
}

let pending: RelayJoinIntent | null = null;
let sequence = 0;
let expiry: ReturnType<typeof setTimeout> | undefined;
let stopWatching: (() => void) | undefined;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function release(): void {
  pending = null;
  clearTimeout(expiry);
  expiry = undefined;
  stopWatching?.();
  stopWatching = undefined;
}

const SCHEME_PREFIX = /^[a-zA-Z][\w+.-]*:\/\//;

function routerPath(path: string): string {
  const noScheme = path.trim().replace(SCHEME_PREFIX, '/');
  return noScheme.startsWith('/') ? noScheme : `/${noScheme}`;
}

export function isRelayJoinPath(path: string): boolean {
  const pathname = routerPath(path).split(/[?#]/)[0].replace(/\/+$/, '');
  return pathname === '/relay' || pathname === '/relay/join';
}

export function receiveRelayJoinIntent(path: string): boolean {
  if (!isRelayJoinPath(path)) return false;
  release();
  let owner = getMobileAuthOwner();
  const candidate = SCHEME_PREFIX.test(path.trim()) ? path : routerPath(path);
  const link = owner.switching ? null : parseRelayJoinLink(candidate);
  pending = { id: ++sequence, link };
  if (link) {
    expiry = setTimeout(clearRelayJoinIntent, RELAY_JOIN_INTENT_TTL_MS);
    stopWatching = subscribeMobileAuthOwner(() => {
      const next = getMobileAuthOwner();
      if (owner.accountKey && !isMobileAuthOwnerCurrent(owner)) clearRelayJoinIntent();
      else if (next.accountKey) owner = next;
    });
  }
  notify();
  return true;
}

export function startRelayAccountJoin(offer: RelayAccountOffer): void {
  release();
  const owner = getMobileAuthOwner();
  pending = { id: ++sequence, link: null, account: offer };
  expiry = setTimeout(clearRelayJoinIntent, RELAY_JOIN_INTENT_TTL_MS);
  stopWatching = subscribeMobileAuthOwner(() => {
    if (!isMobileAuthOwnerCurrent(owner)) clearRelayJoinIntent();
  });
  notify();
}

export function clearRelayJoinIntent(): void {
  if (!pending) return;
  release();
  notify();
}

export const getPendingRelayJoinIntent = (): RelayJoinIntent | null => pending;

export function subscribeRelayJoinIntent(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const usePendingRelayJoinIntent = (): RelayJoinIntent | null =>
  useSyncExternalStore(subscribeRelayJoinIntent, getPendingRelayJoinIntent, getPendingRelayJoinIntent);
