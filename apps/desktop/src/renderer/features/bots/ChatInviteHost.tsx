import { useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChatInviteDialog } from './ChatInviteDialog';
import { useLegalTermsGateBlocking } from '@/components/auth/legalTermsGateState';

// An invitation is a navigation intent, not account data. Keep only its target
// in memory through login/owner remounts; every new dialog re-previews as the
// current account and still requires explicit acceptance.
let pending: readonly string[] = [];
/** Stands in for a clicked link whose token was unreadable; never a valid 43-character token. */
const MALFORMED = 'malformed';
const listeners = new Set<() => void>();
const getSnapshot = () => pending;
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

function enqueue(entry: string): void {
  if (pending.includes(entry)) return;
  pending = [...pending, entry];
  for (const listener of listeners) listener();
}

export function requestChatInvite(token: string): void {
  if (/^[A-Za-z0-9_-]{43}$/.test(token)) enqueue(token);
}

/** A group's public address; queued beside invitations as its native link, which can never be a token. */
export function requestPublicGroup(address: string): void {
  if (/^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/.test(address)) enqueue(`cindy://public-group/${address}`);
}

/** A clicked invitation link was truncated or altered: say so instead of ignoring the click. */
export function reportMalformedChatInvite(): void {
  enqueue(MALFORMED);
}

function dismiss(token: string): void {
  pending = pending.filter(value => value !== token);
  for (const listener of listeners) listener();
}

/** One confirmation at a time, regardless of which page received the deep link. */
export function ChatInviteHost() {
  const [token] = useSyncExternalStore(subscribe, getSnapshot);
  const navigate = useNavigate();
  // 协议更新确认挡着时邀请留在队列里,确认后再弹(见 legalTermsGateState)。
  const legalTermsGateBlocking = useLegalTermsGateBlocking();
  if (legalTermsGateBlocking) return null;
  if (token === MALFORMED) return <ChatInviteDialog key={token} malformedLink onClose={() => dismiss(token)} />;
  return token ? <ChatInviteDialog key={token} initialLink={token.startsWith('cindy://') ? token : `cindy://chat-invite/${token}`}
    onClose={() => dismiss(token)}
    onJoined={(id, configureMask) => navigate(`/bots/groups/${encodeURIComponent(id)}${configureMask ? '?groupSettings=1&groupMask=1' : ''}`)} /> : null;
}
