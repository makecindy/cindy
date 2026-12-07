import { chatInvitationShareHostRegion, groupPublicAddressHostRegion, parseChatInvitationShareId, parseChatInvitationToken, parseGroupPublicAddress } from '@cindy/device-link';
import { useSyncExternalStore } from 'react';

export interface ChatInviteIntent {
  readonly id: number;
  readonly link?: string;
  readonly manualLink?: string;
  readonly manualSourceLink?: string;
  readonly hasOtherInvitation: boolean;
}

let current: ChatInviteIntent | null = null;
let sequence = 0;
const listeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

export function isChatInviteLinkPath(path: string): boolean {
  const beforePayload = path.split(/[?#]/, 1)[0];
  return /(?:^|\/)(?:chat-invite|public-group)(?:\/|$)/i.test(beforePayload) || /^https?:\/\/[^/\s]+\/g\//i.test(beforePayload.trim());
}

function invitationLink(path: string): string | null {
  const native = path.startsWith('/') ? `cindy:/${path}` : path;
  const address = parseGroupPublicAddress(native);
  if (address) return groupPublicAddressHostRegion(path) ? path.trim() : `cindy://public-group/${address}`;
  const token = parseChatInvitationToken(native);
  if (token) return `cindy://chat-invite/${token}`;
  return parseChatInvitationShareId(path) ? path.trim() : null;
}

export function chatInviteDedupeKey(link: string, ownRegion: 'cn' | 'global'): string {
  const address = parseGroupPublicAddress(link);
  if (address) {
    const region = groupPublicAddressHostRegion(link);
    return region && region !== ownRegion ? `public-group:${region}:${address}` : `public-group:${address}`;
  }
  const shareId = parseChatInvitationShareId(link);
  if (shareId) {
    const region = chatInvitationShareHostRegion(link);
    return region ? `chat-invite:${region}:${shareId}` : `chat-invite:${shareId}`;
  }
  const token = parseChatInvitationToken(link);
  return token ? `chat-invite:${token}` : link;
}

function sameInvitation(left: string | undefined, right: string): boolean {
  if (left === right) return true;
  const shareId = parseChatInvitationShareId(left ?? '');
  return shareId !== null && shareId === parseChatInvitationShareId(right);
}

export function parseChatInviteLink(path: string): string | null {
  if (!/^(https?|cindy|cindycn|cindydev):\/\//i.test(path)) return null;
  if (!isChatInviteLinkPath(path)) return null;
  return invitationLink(path);
}

export const getChatInviteSequence = () => sequence;

export function receiveChatInviteLink(path: string): boolean {
  if (!isChatInviteLinkPath(path)) return false;
  const link = invitationLink(path) ?? 'cindy://chat-invite/';
  if (current) {
    if (!sameInvitation(current.link ?? current.manualLink, link) && !sameInvitation(current.manualSourceLink, link) && !current.hasOtherInvitation) {
      current = { ...current, hasOtherInvitation: true };
      notify();
    }
    return true;
  }
  current = { id: ++sequence, link, hasOtherInvitation: false };
  notify();
  return true;
}

export function openManualChatInvite(): void {
  if (current) return;
  current = { id: ++sequence, hasOtherInvitation: false };
  notify();
}

export function setManualChatInviteLink(id: number, link?: string): void {
  if (current?.id !== id || current.link !== undefined) return;
  const manualLink = link ? parseChatInviteLink(link) ?? undefined : undefined;
  if (current.manualLink === manualLink) return;
  const manualSourceLink = !manualLink || parseChatInvitationShareId(manualLink) ? undefined
    : parseChatInvitationShareId(current.manualLink ?? '') ? current.manualLink : current.manualSourceLink;
  current = { ...current, manualLink, manualSourceLink };
  notify();
}

export function closeChatInvite(id: number): void {
  if (current?.id !== id) return;
  current = null;
  notify();
}

export const getChatInviteIntent = () => current;
export function subscribeChatInviteIntent(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export const useChatInviteIntent = () => useSyncExternalStore(
  subscribeChatInviteIntent, getChatInviteIntent, getChatInviteIntent,
);
