import { chatWorkdirKey, MissingChatWorkdirs, type ChatFileStatResult } from '../../shared/chatFileStat.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import type { ChatFileFetchArgs, statChatFile } from './chat-file.js';

const MISSING_WORKDIR_TTL_MS = 30_000;

export function createChatFileStatHandler(
  ownerScope: () => string | null,
  onInvalidated: (invalidate: () => void) => void,
  probe: (args: ChatFileFetchArgs, signal: AbortSignal) => ReturnType<typeof statChatFile>,
) {
  const missing = new MissingChatWorkdirs();
  let lifetime = new AbortController();
  onInvalidated(() => {
    missing.clear();
    lifetime.abort();
    lifetime = new AbortController();
  });

  return async (args: ChatFileFetchArgs): Promise<ChatFileStatResult> => {
    const owner = ownerScope();
    const { signal } = lifetime;
    if (!owner) throw createIpcError('OWNER_CHANGED', 'The active account changed');
    const key = chatWorkdirKey(args?.origin, args?.workdir, args?.absPath);
    const hit = missing.get(key);
    if (hit) return hit;
    const verdict = await probe(args, signal);
    if (signal.aborted || owner !== ownerScope()) {
      throw createIpcError('OWNER_CHANGED', 'The active account changed');
    }
    if (verdict !== 'workdir-missing') return { verdict };
    const until = Date.now() + MISSING_WORKDIR_TTL_MS;
    if (key) missing.remember(key, until);
    return { verdict: 'nonfile', workdirMissingUntil: until };
  };
}
