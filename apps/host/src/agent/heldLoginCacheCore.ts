import type { GuardedOAuthStorage } from '../../../desktop/src/main/maker-host/generic-oauth.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { heldCredentialError } from './held-credentials.js';

const log = createLogger('host-held-logins');

export const HELD_LOGIN_CACHE_NOTES = {
  why: '登录服务把落盘登录缓存在内存里，桌面独立运行期间可能续期、换号或退出。hold 期间每次使用前、hold 结束后第一次使用前，都先核对落盘内容；不同就让登录服务忘掉内存里的那份，相同则不发请求也不推进登录代次。',
  pending: 'hold 期间才回来的续期结果，先重读落盘登录：仍是被续期的那一份就立即写回，否则桌面会拿着已用过的续期令牌。已被替换或退出就丢弃，改用落盘的。读不出或写不进时先留在内存，之后每次核对都再试，hold 期间也补写；xAI 在补写成功前不再续期。',
  signIn: 'hold 期间不接受主动登录，免得盖掉桌面正在用的登录。界面入口本来就会拒绝，登录服务这层在开始时和写入前各查一次。',
  rejection: '服务端拒绝续期会让登录服务删除登录。发出续期前、写回结果前、删除前都按账号重读落盘登录，不看 hold 代次：桌面可能在本机发现它之前就已改写。已被替换就改用新的；hold 期间或读不出时不发也不删，留到能确认后再处理。',
  unreadable: '落盘登录读不出时保留内存里的那份，但不续期、不删除，下次再核对。用户主动登录或退出不受此限制。',
} as const;

interface StoredLogin { refresh_token?: unknown; expires_at?: unknown }

function parsed(raw: string | null | undefined): StoredLogin | null {
  try { return JSON.parse(raw ?? 'null') as StoredLogin | null; } catch { return null; }
}

export function createHeldLoginCache(ports: {
  storage: GuardedOAuthStorage;
  isProfileHeld(): boolean;
  holdGeneration(): number;
  forget(id: string): void;
}) {
  const { storage } = ports;
  const loaded = new Map<string, string | null>();
  const checked = new Map<string, number>();
  const pending = new Map<string, string>();

  function drop(id: string): void {
    loaded.delete(id);
    checked.delete(id);
    pending.delete(id);
  }

  function note(id: string, value: string | null): void {
    loaded.set(id, value);
    pending.delete(id);
    if (ports.isProfileHeld()) checked.delete(id);
    else checked.set(id, ports.holdGeneration());
  }

  function keep(id: string, value: string, reason: string): void {
    if (pending.get(id) === value) return;
    log.warn('renewed sign-in is kept in memory until it can be saved', { id, reason });
    pending.set(id, value);
  }

  function save(id: string, value: string): void {
    let reason = 'not saved';
    try {
      if (storage.write(id, value)) return note(id, value);
    } catch (error) { reason = (error as NodeJS.ErrnoException).code ?? (error as Error).name; }
    keep(id, value, reason);
  }

  function settle(id: string, reread = false): boolean {
    if (!loaded.has(id)) return true;
    const held = ports.isProfileHeld();
    if (!reread && !held && checked.get(id) === ports.holdGeneration()) return true;
    let stored: string | null;
    try {
      stored = storage.readStrict(id);
    } catch {
      checked.delete(id);
      return false;
    }
    if (stored !== loaded.get(id)) {
      drop(id);
      ports.forget(id);
      return true;
    }
    const late = pending.get(id);
    if (late === undefined) note(id, stored);
    else save(id, late);
    return true;
  }

  const tracked: GuardedOAuthStorage = {
    ...storage,
    read(id) {
      const value = storage.read(id);
      note(id, value);
      return value;
    },
    write(id, value, guard) {
      const held = ports.isProfileHeld();
      const known = loaded.has(id);
      const readable = settle(id);
      if (known && !loaded.has(id)) throw new Error('The stored sign-in changed');
      if (held) {
        if (known && readable) save(id, value);
        else keep(id, value, 'unreadable');
        return true;
      }
      if (!readable) throw new Error('The stored sign-in cannot be read');
      const saved = storage.write(id, value, guard);
      if (saved) note(id, value);
      return saved;
    },
    remove(id, guard) {
      if (ports.isProfileHeld()) throw heldCredentialError('the sign-in is not removed');
      const removed = storage.remove(id, guard);
      if (removed) note(id, null);
      return removed;
    },
  };

  return {
    storage: tracked,
    settle,
    confirm: (id: string): boolean => settle(id, true) && !pending.has(id) && !ports.isProfileHeld(),
    settleOrForget(id: string): void {
      if (settle(id)) return;
      drop(id);
      ports.forget(id);
    },
    syncWritten(id: string, previous: string | null, value: string): 'skipped' | 'matched' | 'reset' {
      if (!loaded.has(id)) return 'skipped';
      if (pending.has(id) || loaded.get(id) !== previous) {
        drop(id);
        ports.forget(id);
        return 'reset';
      }
      note(id, value);
      return 'matched';
    },
    drop,
    clear(): void { for (const id of [...loaded.keys()]) drop(id); },
    current: (id: string): StoredLogin | null => parsed(pending.get(id) ?? loaded.get(id)),
  };
}
