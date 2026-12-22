import {
  buildProviderShareLink,
  parseProviderShareInvitationIntent,
  parseProviderShareLink,
  PROVIDER_SHARE_LINK_TTL_MS,
} from '@cindy/device-link';

import { getMobileAuthOwner, subscribeMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { buildAgentNetSharingInvitation, parseAgentNetSharingInvitation } from '@cindy/agent-net/portable';

export const PROVIDER_SHARE_LINK_ROUTE = '/provider-share';

type Pending = { id: number; link: string | null };

let pending: Pending | null = null;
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

function providerSharePath(path: string): { pathname: string; query: string; hash: boolean } | null {
  const noScheme = path.replace(/^[a-zA-Z][\w+.-]*:\/\//, '/');
  const withSlash = noScheme.startsWith('/') ? noScheme : `/${noScheme}`;
  const hashIndex = withSlash.indexOf('#');
  const beforeHash = hashIndex >= 0 ? withSlash.slice(0, hashIndex) : withSlash;
  const queryIndex = beforeHash.indexOf('?');
  const pathname = (queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash).replace(/\/+$/, '') || '/';
  if (pathname !== PROVIDER_SHARE_LINK_ROUTE && !pathname.startsWith(`${PROVIDER_SHARE_LINK_ROUTE}/`)) return null;
  return { pathname, query: queryIndex >= 0 ? beforeHash.slice(queryIndex + 1) : '', hash: hashIndex >= 0 };
}

export function isProviderShareLinkPath(path: string): boolean {
  if (/^https?:\/\//i.test(path)) {
    try { return new URL(path).pathname.endsWith('/provider-share/join'); } catch { return false; }
  }
  return providerSharePath(path) !== null;
}

function appHint(path: string): 'cindy' | 'cindycn' | 'cindydev' {
  if (/^https?:\/\//i.test(path)) {
    if (path.endsWith('?app=cindycn')) return 'cindycn';
    if (path.endsWith('?app=cindydev')) return 'cindydev';
  }
  const scheme = /^([a-zA-Z][\w+.-]*):/.exec(path)?.[1]?.toLowerCase();
  return scheme === 'cindycn' || scheme === 'cindydev' ? scheme : 'cindy';
}

function shareableLink(path: string): string | null {
  const v2 = parseAgentNetSharingInvitation(path, 'provider-share')
    ?? parseAgentNetSharingInvitation('cindy://' + path.replace(/^\//, ''), 'provider-share');
  if (v2) return buildAgentNetSharingInvitation(v2.receipt, v2.server, appHint(path));
  if (/^https?:\/\//i.test(path)) {
    const parsed = parseProviderShareLink(path);
    return parsed ? buildProviderShareLink(parsed.invitation, parsed.server, appHint(path)) : null;
  }
  const parts = providerSharePath(path);
  if (!parts || parts.pathname !== `${PROVIDER_SHARE_LINK_ROUTE}/join` || parts.hash) return null;
  const intent = parseProviderShareInvitationIntent(`cindy://provider-share/join?${parts.query}`);
  if (!intent) return null;
  try {
    return buildProviderShareLink(intent.invitation, intent.server, appHint(path));
  } catch {
    return null;
  }
}

export function receiveProviderShareLinkIntent(path: string): boolean {
  if (!isProviderShareLinkPath(path)) return false;
  release();
  let owner = getMobileAuthOwner();
  const link = owner.switching ? null : shareableLink(path);
  pending = { id: ++sequence, link };
  if (link) {
    expiry = setTimeout(clearProviderShareLinkIntent, PROVIDER_SHARE_LINK_TTL_MS);
    stopWatching = subscribeMobileAuthOwner(() => {
      const next = getMobileAuthOwner();
      if (next.switching || (owner.accountKey && next.accountKey !== owner.accountKey)) {
        clearProviderShareLinkIntent();
      } else if (next.accountKey) owner = next;
    });
  }
  notify();
  return true;
}

export function takeProviderShareLinkIntent(): { link: string | null } | null {
  if (!pending) return null;
  const { link } = pending;
  release();
  return { link };
}

export function clearProviderShareLinkIntent(): void {
  if (!pending) return;
  release();
  notify();
}

export const getPendingProviderShareLink = (): string | null => pending?.link ?? null;

export const getProviderShareLinkIntentSequence = (): number => sequence;

export function subscribeProviderShareLinkIntent(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const peekProviderShareLinkIntentForTest = (): { link: string | null } | null =>
  pending ? { link: pending.link } : null;
