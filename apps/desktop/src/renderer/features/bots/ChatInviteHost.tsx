import { useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChatInviteDialog } from './ChatInviteDialog';
import { useLegalTermsGateBlocking } from '@/components/auth/legalTermsGateState';

let pending: readonly string[] = [];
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

export function requestPublicGroup(address: string): void {
  if (/^[a-z0-9][a-z0-9-]{1,22}[a-z0-9]$/.test(address)) enqueue(`cindy://public-group/${address}`);
}

export function reportMalformedChatInvite(): void {
  enqueue(MALFORMED);
}

function dismiss(token: string): void {
  pending = pending.filter(value => value !== token);
  for (const listener of listeners) listener();
}

export function ChatInviteHost() {
  const [token] = useSyncExternalStore(subscribe, getSnapshot);
  const navigate = useNavigate();
  const legalTermsGateBlocking = useLegalTermsGateBlocking();
  if (legalTermsGateBlocking) return null;
  if (token === MALFORMED) return <ChatInviteDialog key={token} malformedLink onClose={() => dismiss(token)} />;
  return token ? <ChatInviteDialog key={token} initialLink={token.startsWith('cindy://') ? token : `cindy://chat-invite/${token}`}
    onClose={() => dismiss(token)}
    onJoined={(id, configureMask) => navigate(`/bots/groups/${encodeURIComponent(id)}${configureMask ? '?groupSettings=1&groupMask=1' : ''}`)} /> : null;
}
