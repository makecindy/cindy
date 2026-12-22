let pending: readonly string[] = [];
export const MALFORMED_CHAT_INVITE = 'malformed';
const listeners = new Set<() => void>();

export const getChatInviteSnapshot = (): readonly string[] => pending;

export const subscribeChatInvite = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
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
  enqueue(MALFORMED_CHAT_INVITE);
}

export function dismissChatInvite(token: string): void {
  pending = pending.filter((value) => value !== token);
  for (const listener of listeners) listener();
}
