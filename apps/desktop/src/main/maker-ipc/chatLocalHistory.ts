import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import type { BotGroupDetail } from '../../shared/botGroupChat.js';

const MAX_BYTES = 8 * 1024 * 1024;
const MAX_RECENT_ROOMS = 32;
const WRITE_DELAY_MS = 400;
type PendingHistory = {
  group: BotGroupDetail;
  raw: string;
  canCommit: () => boolean;
  timer: ReturnType<typeof setTimeout>;
};

export function chatLocalHistory(endpoint: string, current: () => boolean, onForget?: (roomId: string) => void) {
  const root = ownerScopedUserDataPath('chat-history', createHash('sha256').update(endpoint).digest('hex'));
  const revoked = new Set<string>();
  const recent = new Map<string, BotGroupDetail>();
  const lastSaved = new Map<string, string>();
  const pending = new Map<string, PendingHistory>();
  let disposed = false;
  const active = () => !disposed && current();
  function remember(roomId: string, group: BotGroupDetail) {
    recent.delete(roomId);
    recent.set(roomId, group);
    if (recent.size > MAX_RECENT_ROOMS) {
      const oldest = recent.keys().next().value!;
      recent.delete(oldest);
      lastSaved.delete(oldest);
    }
    return group;
  }
  const file = (roomId: string) => path.join(root, `${createHash('sha256').update(roomId).digest('hex')}.json`);
  const canDisplay = (roomId: string) => active() && (recent.has(roomId) || pending.has(roomId) || !revoked.has(roomId));

  function cancel(roomId: string): void {
    const queued = pending.get(roomId);
    if (!queued) return;
    clearTimeout(queued.timer);
    pending.delete(roomId);
  }

  function commit(roomId: string, queued: PendingHistory): void {
    if (disposed || pending.get(roomId) !== queued) return;
    cancel(roomId);
    try {
      if (!queued.canCommit()) return;
      const target = file(roomId);
      let saved = lastSaved.get(roomId);
      if (saved === undefined && !revoked.has(roomId)) {
        try { saved = readFileSync(target, 'utf8'); } catch { }
      }
      if (saved !== queued.raw) {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        atomicWriteFileSync(target, queued.raw);
      }
      revoked.delete(roomId);
      if (recent.has(roomId)) lastSaved.set(roomId, queued.raw);
    } catch { }
  }

  return {
    canDisplay,
    listRooms(): string[] {
      return active() ? [...new Set([...recent.keys(), ...pending.keys()])] : [];
    },
    read(roomId: string, { repair = true }: { repair?: boolean } = {}): BotGroupDetail | null {
      if (!canDisplay(roomId)) return null;
      const cached = pending.get(roomId)?.group ?? recent.get(roomId);
      if (cached) return remember(roomId, cached);
      try {
        const raw = readAtomicFileSync(file(roomId), { repair });
        if (!raw || Buffer.byteLength(raw) > MAX_BYTES) return null;
        const value = JSON.parse(raw);
        if (value.version !== 1 || value.group?.id !== roomId || !Array.isArray(value.group.messages)
          || !Array.isArray(value.group.members) || !Array.isArray(value.group.plans) || !value.group.round) return null;
        if (!canDisplay(roomId)) return null;
        lastSaved.set(roomId, raw);
        return remember(roomId, value.group);
      } catch { return null; }
    },
    save(roomId: string, group: BotGroupDetail, canCommit = current): void {
      if (!active()) return;
      const raw = JSON.stringify({ version: 1, group });
      if (Buffer.byteLength(raw) > MAX_BYTES) return;
      remember(roomId, group);
      const previous = pending.get(roomId);
      if (previous?.raw === raw) {
        previous.group = group;
        previous.canCommit = canCommit;
        return;
      }
      cancel(roomId);
      if (lastSaved.get(roomId) === raw) return;
      const queued: PendingHistory = {
        group, raw, canCommit,
        timer: setTimeout(() => commit(roomId, queued), WRITE_DELAY_MS),
      };
      queued.timer.unref?.();
      pending.set(roomId, queued);
    },
    forget(roomId: string): void {
      if (!active()) return;
      const first = canDisplay(roomId);
      cancel(roomId);
      recent.delete(roomId);
      lastSaved.delete(roomId);
      revoked.add(roomId);
      if (first) onForget?.(roomId);
      try {
        atomicWriteFileSync(file(roomId), JSON.stringify({ version: 1, group: null }));
        rmSync(`${file(roomId)}.bak`, { force: true }); rmSync(file(roomId), { force: true });
      } catch { }
    },
    saveRead(roomId: string, previous: BotGroupDetail, updated: BotGroupDetail, canCommit: () => boolean): void {
      // A receipt cannot authorize a pending page from a closed document.
      const queued = pending.get(roomId);
      if (queued ? queued.group !== previous || !queued.canCommit()
        : lastSaved.get(roomId) !== JSON.stringify({ version: 1, group: previous })) return;
      this.save(roomId, updated, canCommit);
      const next = pending.get(roomId);
      if (next?.group === updated) commit(roomId, next);
    },
    flush(): void {
      for (const [roomId, queued] of pending) commit(roomId, queued);
    },
    dispose(): void {
      disposed = true;
      for (const roomId of pending.keys()) cancel(roomId);
      recent.clear();
      lastSaved.clear();
      revoked.clear();
    },
  };
}
