import type { PrIdentity } from '@cindy/maker-shared';
import type { GhCliLoginList, GhCliTokenReadResult } from './ghCliTokenSource.js';

const DEFAULT_TTL_MS = 30 * 60_000;
const DEFAULT_MISS_TTL_MS = 10 * 60_000;
const MAX_TRACKED_REPOS = 200;

export type RepoAccessPhase = 'precheck' | 'candidate';

export interface RepoAccountDeps {
  readToken(): Promise<(GhCliTokenReadResult & { source?: 'gh-cli' | 'github-app' | 'plugin-pat' })>;
  listLogins(): Promise<GhCliLoginList | null>;
  readTokenForLogin(login: string): Promise<string | null>;
  repoAccess(token: string, pr: PrIdentity, phase: RepoAccessPhase, signal?: AbortSignal): Promise<boolean | 'unknown'>;
  ttlMs?: number;
  missTtlMs?: number;
  now?: () => number;
}

export type RepoAccountRecovery =
  | { ok: true; token: string }
  | { ok: false; reason: 'unknown' }
  | null;

const UNKNOWN_RECOVERY = { ok: false, reason: 'unknown' } as const;

export interface RepoAccountResolver {
  tokenFor(pr: PrIdentity): Promise<GhCliTokenReadResult>;
  peekToken(pr: PrIdentity): string | undefined;
  recover(pr: PrIdentity, failedToken?: string, signal?: AbortSignal): Promise<RepoAccountRecovery>;
  reset(): void;
}

export function createRepoAccountResolver(deps: RepoAccountDeps): RepoAccountResolver {
  const ttl = deps.ttlMs ?? DEFAULT_TTL_MS;
  const missTtl = deps.missTtlMs ?? DEFAULT_MISS_TTL_MS;
  const now = deps.now ?? Date.now;
  const chosen = new Map<string, { login: string; token: string; until: number }>();
  const missing = new Map<string, number>();
  const pending = new Map<string, {
    promise: Promise<RepoAccountRecovery>;
    controller: AbortController;
    waiters: number;
  }>();
  const key = (pr: PrIdentity) => `${pr.owner}/${pr.repo}`.toLowerCase();
  let generation = 0;

  function remember<K, V>(map: Map<K, V>, k: K, value: V): void {
    if (map.size >= MAX_TRACKED_REPOS && !map.has(k)) map.delete(map.keys().next().value!);
    map.set(k, value);
  }

  async function saved(pr: PrIdentity): Promise<{ ok: true; token: string } | null> {
    const k = key(pr);
    const hit = chosen.get(k);
    if (!hit) return null;
    if (hit.until <= now()) {
      chosen.delete(k);
      return null;
    }
    const gen = generation;
    const token = await deps.readTokenForLogin(hit.login).catch(() => null);
    if (gen !== generation || chosen.get(k) !== hit) return null;
    if (token) {
      hit.token = token;
      return { ok: true, token };
    }
    chosen.delete(k);
    return null;
  }

  async function find(
    pr: PrIdentity,
    failedToken?: string,
    gen: number = generation,
    signal?: AbortSignal,
  ): Promise<RepoAccountRecovery> {
    signal?.throwIfAborted();
    const k = key(pr);
    const known = await saved(pr).catch(() => null);
    signal?.throwIfAborted();
    if (known) return known;
    if ((missing.get(k) ?? 0) > now()) return null;
    let unknown = false;
    const tested = new Set<string>();
    const active = await deps.readToken();
    signal?.throwIfAborted();
    if (!active.ok) unknown = true;
    const listed = await deps.listLogins();
    signal?.throwIfAborted();
    if (!listed) unknown = true;
    for (const login of listed?.logins ?? []) {
      signal?.throwIfAborted();
      const token = await deps.readTokenForLogin(login);
      signal?.throwIfAborted();
      if (!token) {
        unknown = true;
        continue;
      }
      if (token === failedToken || (!failedToken && active.ok && active.token === token)) continue;
      tested.add(token);
      signal?.throwIfAborted();
      const access = await deps.repoAccess(token, pr, 'candidate', signal);
      signal?.throwIfAborted();
      if (access === 'unknown') {
        unknown = true;
        continue;
      }
      if (!access) continue;
      if (gen !== generation) return UNKNOWN_RECOVERY;
      remember(chosen, k, { login, token, until: now() + ttl });
      missing.delete(k);
      return { ok: true, token };
    }
    if (
      active.ok &&
      active.source !== undefined &&
      active.token !== failedToken &&
      !tested.has(active.token)
    ) {
      signal?.throwIfAborted();
      const access = await deps.repoAccess(active.token, pr, 'candidate', signal);
      signal?.throwIfAborted();
      if (access === 'unknown') unknown = true;
      else if (access) {
        if (gen !== generation) return UNKNOWN_RECOVERY;
        missing.delete(k);
        return { ok: true, token: active.token };
      }
    }
    if (unknown || !listed?.complete || gen !== generation) return UNKNOWN_RECOVERY;
    remember(missing, k, now() + missTtl);
    return null;
  }

  function waitRecovery(
    entry: { promise: Promise<RepoAccountRecovery>; controller: AbortController; waiters: number },
    pendingKey: string,
    signal?: AbortSignal,
  ): Promise<RepoAccountRecovery> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    entry.waiters += 1;
    return new Promise<RepoAccountRecovery>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (settled) return false;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        entry.waiters -= 1;
        return true;
      };
      const onAbort = () => {
        if (!cleanup()) return;
        if (entry.waiters === 0) {
          entry.controller.abort(signal?.reason);
          if (pending.get(pendingKey) === entry) pending.delete(pendingKey);
        }
        reject(signal?.reason);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (value) => { if (cleanup()) resolve(value); },
        (error) => { if (cleanup()) reject(error); },
      );
    });
  }

  return {
    peekToken(pr: PrIdentity): string | undefined {
      const hit = chosen.get(key(pr));
      return hit && hit.until > now() ? hit.token : undefined;
    },
    async tokenFor(pr: PrIdentity): Promise<GhCliTokenReadResult> {
      const gen = generation;
      const known = await saved(pr);
      if (known) return known;
      const active = await deps.readToken();
      return gen === generation ? active : deps.readToken();
    },
    async recover(pr: PrIdentity, failedToken?: string, signal?: AbortSignal): Promise<RepoAccountRecovery> {
      signal?.throwIfAborted();
      const k = key(pr);
      const gen = generation;
      const pendingKey = `${k}\u0000${failedToken ?? ''}`;
      const inflight = pending.get(pendingKey);
      if (inflight) return waitRecovery(inflight, pendingKey, signal);
      const choiceAtStart = chosen.get(k);
      const controller = new AbortController();
      const recoverySignal = controller.signal;
      const p = (async () => {
        if ((missing.get(k) ?? 0) > now()) return null;
        recoverySignal.throwIfAborted();
        if (failedToken) {
          const access = await deps.repoAccess(failedToken, pr, 'precheck', recoverySignal);
          recoverySignal.throwIfAborted();
          if (access === 'unknown') return UNKNOWN_RECOVERY;
          if (access !== false) return null;
        }
        recoverySignal.throwIfAborted();
        if (gen !== generation) return UNKNOWN_RECOVERY;
        if (chosen.get(k) === choiceAtStart
          && (!failedToken || choiceAtStart?.token === failedToken)) chosen.delete(k);
        return find(pr, failedToken, gen, recoverySignal);
      })()
        .catch(() => UNKNOWN_RECOVERY)
        .finally(() => {
          const entry = pending.get(pendingKey);
          if (entry?.promise === p) pending.delete(pendingKey);
        });
      const entry = { promise: p, controller, waiters: 0 };
      pending.set(pendingKey, entry);
      return waitRecovery(entry, pendingKey, signal);
    },
    reset() {
      for (const entry of pending.values()) entry.controller.abort();
      generation += 1;
      chosen.clear();
      missing.clear();
      pending.clear();
    },
  };
}
