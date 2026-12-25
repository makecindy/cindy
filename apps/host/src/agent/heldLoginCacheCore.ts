import type { GuardedOAuthStorage } from '../../../desktop/src/main/maker-host/generic-oauth.js';
import { heldCredentialError, heldCredentialResponse } from './held-credentials.js';

export const HELD_LOGIN_CACHE_NOTES = {
  why: '登录服务把落盘登录缓存在内存里，桌面独立运行期间可能续期、换号或退出。hold 期间每次使用前、hold 结束后第一次使用前，都先核对落盘内容；不同就让登录服务忘掉内存里的那份，相同则不发请求也不推进登录代次。',
  pending: 'hold 期间才回来的续期结果只留在内存，不写盘。hold 结束后落盘登录仍是被续期的那一份才补写，否则丢弃。',
  rejection: '服务端拒绝续期会让登录服务删除登录，因此续期发出前和被拒后都先核对被续期的那份登录：hold 期间或读不出时一律换成暂时不可用，发出前发现已被替换的也不再发出。登录流程自己的请求不受影响。',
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

  function settle(id: string): boolean {
    if (!loaded.has(id)) return true;
    const held = ports.isProfileHeld();
    if (!held && checked.get(id) === ports.holdGeneration()) return true;
    try {
      if (storage.readStrict(id) !== loaded.get(id)) {
        drop(id);
        ports.forget(id);
        return true;
      }
      const late = pending.get(id);
      if (!held && late !== undefined) storage.write(id, late);
      if (!held) note(id, late ?? loaded.get(id)!);
      return true;
    } catch { return false; }
  }

  function settleRenewal(refreshToken: string | null): 'confirmed' | 'replaced' | 'unreadable' {
    let state: 'confirmed' | 'replaced' | 'unreadable' = 'confirmed';
    for (const [id, raw] of [...loaded]) {
      const readable = settle(id);
      if (parsed(raw)?.refresh_token !== refreshToken) continue;
      if (!readable) state = 'unreadable';
      else if (!loaded.has(id)) state = 'replaced';
    }
    return state;
  }

  const tracked: GuardedOAuthStorage = {
    ...storage,
    read(id) {
      const value = storage.read(id);
      note(id, value);
      return value;
    },
    write(id, value, guard) {
      if (ports.isProfileHeld()) {
        pending.set(id, value);
        return true;
      }
      if (loaded.has(id) && (!settle(id) || !loaded.has(id))) throw new Error('The stored sign-in changed or cannot be read');
      const saved = storage.write(id, value, guard);
      note(id, value);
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
    settleOrForget(id: string): void {
      if (settle(id)) return;
      drop(id);
      ports.forget(id);
    },
    drop,
    clear(): void { for (const id of [...loaded.keys()]) drop(id); },
    current: (id: string): StoredLogin | null => parsed(pending.get(id) ?? loaded.get(id)),
    guardFetch: (fetchImpl: typeof fetch, what: string): typeof fetch => async (input, init) => {
      const renewing = new URLSearchParams(String(init?.body ?? '')).get('refresh_token');
      if (renewing !== null && (ports.isProfileHeld() || settleRenewal(renewing) !== 'confirmed')) return heldCredentialResponse(what);
      const response = await fetchImpl(input, init);
      const body = renewing === null || response.ok ? null : await response.text().catch(() => '');
      const state = settleRenewal(renewing);
      if (body === null) return response;
      if (state === 'unreadable' || ports.isProfileHeld()) return heldCredentialResponse(what);
      return new Response(body || null, { status: response.status, headers: response.headers });
    },
  };
}
