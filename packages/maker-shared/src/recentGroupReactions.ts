import { CHAT_REACTION_EMOJIS } from './optimisticReactions';

const limit = 6;
const defaults = CHAT_REACTION_EMOJIS.slice(0, limit);
interface ReactionUse { emoji: string; usedAt: number }
interface Storage {
  getItem(key: string): string | null | Promise<string | null>;
  setItem(key: string, value: string): void | Promise<void>;
  /** Desktop windows share a storage key but have independent in-process queues. */
  withWriteLock?(key: string, write: () => Promise<void>): Promise<void>;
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
  let lastTap = 0;

  function update(owner: string | null, use?: ReactionUse) {
    if (!owner) return;
    const key = 'cindy.group-reactions.recent.v1.' + encodeURIComponent(owner);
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
      const tappedAt = Date.now();
      // A badge can be tapped before any picker loads. Reserve its order after the
      // stored history, even if the wall clock moved backwards since the last run.
      if (!history.has(owner)) update(owner);
      const order = pending.then(() => {
        const latestSaved = history.get(owner)?.[0]?.usedAt ?? 0;
        lastTap = Math.max(tappedAt, lastTap + 1, latestSaved + 1);
        return lastTap;
      });
      return async () => update(owner, { emoji, usedAt: await order });
    },
  };
}
