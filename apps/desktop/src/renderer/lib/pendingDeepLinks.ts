import { isSecondaryWindow } from './secondaryWindow';

export async function drainPendingDeepLinks<T extends { type: string }>(
  take: () => Promise<T | null>,
  receive: (payload: T) => void,
): Promise<void> {
  if (isSecondaryWindow()) return;
  let payload;
  do {
    payload = await take();
    if (payload) receive(payload);
  } while (payload?.type === 'chat-invite' || payload?.type === 'chat-invite-malformed' || payload?.type === 'public-group' || payload?.type === 'ask');
}
