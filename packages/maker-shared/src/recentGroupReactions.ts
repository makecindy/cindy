import { CHAT_REACTION_EMOJIS } from './optimisticReactions';

const limit = 6;
const defaults = CHAT_REACTION_EMOJIS.slice(0, limit);
interface ReactionUse { emoji: string; usedAt: number }
interface Storage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  /** Desktop windows share a storage key but have independent in-process queues. */
  withWriteLock?<T>(key: string, write: () => Promise<T>): Promise<T>;
}

function historyKey(owner: string) {
  return 'cindy.group-reactions.recent.v1.' + encodeURIComponent(owner);
}

function decode(raw: string | null): ReactionUse[] {
  if (!raw) return [];
  try {
    const items: unknown = JSON.parse(raw);
    return Array.isArray(items) ? items.slice(0, limit).filter(item =>
      typeof item?.emoji === 'string' && item.emoji && Number.isFinite(item.usedAt)) : [];
  } catch { return []; }
}

/** Both pickers use tap order even when the server acknowledges additions out of order. */
export function createRecentGroupReactions(storage: Storage) {
  const history = new Map<string, ReactionUse[]>();
  const choices = new Map<string, string[]>();
  const listeners = new Set<() => void>();
  let pending = Promise.resolve();
  const lastTap = new Map<string, number>();

  function update(owner: string | null, use?: ReactionUse) {
    if (!owner) return;
    const key = historyKey(owner);
    // Serialize read/merge/write on mobile, including a picker opening during a write.
    const merge = async () => {
      let saved: ReactionUse[] = [];
      let readable = true;
      try { saved = decode(await storage.getItem(key)); } catch { readable = false; }
      const merged = [...(history.get(owner) ?? []), ...saved];
      if (use) merged.push(use);
      merged.sort((a, b) => b.usedAt - a.usedAt);
      const recent = merged.filter((item, i) => merged.findIndex(other => other.emoji === item.emoji) === i).slice(0, limit);
      history.set(owner, recent);
      const next = [...new Set([...recent.map(item => item.emoji), ...defaults])].slice(0, limit);
      const previous = choices.get(owner) ?? defaults;
      if (next.some((emoji, i) => emoji !== previous[i])) {
        choices.set(owner, next);
        for (const listener of listeners) listener();
      }
      if (use && readable) await storage.setItem(key, JSON.stringify(recent));
    };
    pending = pending.then(() => use && storage.withWriteLock ? storage.withWriteLock(key, merge) : merge())
      .catch(() => { /* Keep this session's choices if storage is unavailable. */ });
    return pending;
  }

  function reserveOrder(owner: string) {
    const tappedAt = Date.now();
    const next = (floor = 0) => {
      const latestSaved = history.get(owner)?.[0]?.usedAt ?? 0;
      const order = Math.max(tappedAt, Math.max(lastTap.get(owner) ?? 0, latestSaved, floor) + 1);
      lastTap.set(owner, order);
      return order;
    };
    if (!storage.withWriteLock) {
      if (!history.has(owner)) update(owner);
      return pending.then(() => next());
    }
    // Request the lock on tap, before either window can receive its server reply.
    // Only the order is reserved. A rejected addition never enters the emoji list.
    const key = historyKey(owner);
    const cursorKey = key + '/order';
    return storage.withWriteLock(key, async () => {
      const cursor = Number(await storage.getItem(cursorKey));
      const floor = Number.isSafeInteger(cursor) && cursor > 0 ? cursor
        : Math.max(0, ...decode(await storage.getItem(key)).map(item => item.usedAt));
      const order = next(floor);
      try { await storage.setItem(cursorKey, String(order)); } catch { /* Keep the in-memory order. */ }
      return order;
    }).catch(() => next());
  }

  return {
    choices: (owner: string | null): readonly string[] => (owner && choices.get(owner)) || defaults,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    load: (owner: string | null) => update(owner),
    // Capture order at selection time. Only the successful final add calls the returned function.
    addition(owner: string | null, emoji: string) {
      if (!owner) return () => {};
      const order = reserveOrder(owner);
      return async () => update(owner, { emoji, usedAt: await order });
    },
  };
}
