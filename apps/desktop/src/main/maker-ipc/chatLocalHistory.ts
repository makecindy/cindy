import { createHash } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import type { BotGroupDetail } from '../../shared/botGroupChat.js';

const MAX_BYTES = 8 * 1024 * 1024;
const WRITE_DELAY_MS = 400;
export function chatLocalHistory(endpoint: string, current: () => boolean, onForget?: (roomId: string) => void) {
  const root = ownerScopedUserDataPath('chat-history', createHash('sha256').update(endpoint).digest('hex'));
  const revoked = new Set<string>();
  const recent = new Map<string, BotGroupDetail>();
  const lastSaved = new Map<string, string>();
  const pending = new Map<string, { raw: string; timer: ReturnType<typeof setTimeout> | null }>();
  let disposed = false;
  function remember(roomId: string, group: BotGroupDetail) {
    recent.delete(roomId);
    recent.set(roomId, group);
    if (recent.size > 32) {
      const oldest = recent.keys().next().value!;
      recent.delete(oldest);
      if (!pending.has(oldest)) lastSaved.delete(oldest);
    }
    return group;
  }
  const file = (roomId: string) => path.join(root, `${createHash('sha256').update(roomId).digest('hex')}.json`);
  const canDisplay = (roomId: string) => !disposed && current() && (recent.has(roomId) || !revoked.has(roomId));
  const commit = (roomId: string) => {
    const entry = pending.get(roomId);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    pending.delete(roomId);
    if (disposed || !current() || revoked.has(roomId)) return;
    if (lastSaved.get(roomId) === entry.raw) return;
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      atomicWriteFileSync(file(roomId), entry.raw);
      lastSaved.set(roomId, entry.raw);
    } catch {
      return;
    }
  };
  return {
    canDisplay,
    listRooms(): string[] {
      return !disposed && current() ? [...recent.keys()] : [];
    },
    read(roomId: string): BotGroupDetail | null {
      if (!canDisplay(roomId)) return null;
      const cached = recent.get(roomId);
      if (cached) return remember(roomId, cached);
      try {
        const raw = readAtomicFileSync(file(roomId));
        if (!raw || Buffer.byteLength(raw) > MAX_BYTES) return null;
        const value = JSON.parse(raw);
        if (value.version !== 1 || value.group?.id !== roomId || !Array.isArray(value.group.messages)
          || !Array.isArray(value.group.members) || !Array.isArray(value.group.plans) || !value.group.round) return null;
        if (!canDisplay(roomId)) return null;
        lastSaved.set(roomId, raw);
        return remember(roomId, value.group);
      } catch { return null; }
    },
    save(roomId: string, group: BotGroupDetail): void {
      if (disposed || !current()) return;
      const raw = JSON.stringify({ version: 1, group });
      if (Buffer.byteLength(raw) > MAX_BYTES) return;
      remember(roomId, group);
      revoked.delete(roomId);
      const prev = pending.get(roomId);
      if (prev?.timer) clearTimeout(prev.timer);
      if (lastSaved.get(roomId) === raw) {
        pending.delete(roomId);
        return;
      }
      const entry = { raw, timer: null as ReturnType<typeof setTimeout> | null };
      entry.timer = setTimeout(() => { entry.timer = null; commit(roomId); }, WRITE_DELAY_MS);
      entry.timer.unref?.();
      pending.set(roomId, entry);
    },
    forget(roomId: string): void {
      if (disposed || !current()) return;
      const prev = pending.get(roomId);
      if (prev?.timer) clearTimeout(prev.timer);
      pending.delete(roomId);
      lastSaved.delete(roomId);
      const first = canDisplay(roomId);
      recent.delete(roomId);
      revoked.add(roomId);
      if (first) onForget?.(roomId);
      try {
        atomicWriteFileSync(file(roomId), JSON.stringify({ version: 1, group: null }));
        rmSync(`${file(roomId)}.bak`, { force: true }); rmSync(file(roomId), { force: true });
      } catch { }
    },
    flush(): void {
      for (const roomId of [...pending.keys()]) commit(roomId);
    },
    dispose(): void {
      disposed = true;
      for (const entry of pending.values()) if (entry.timer) clearTimeout(entry.timer);
      pending.clear();
      recent.clear();
      lastSaved.clear();
    },
  };
}
