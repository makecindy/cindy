import { isScopedPeer, isProviderAccessDeniedError } from '@cindy/device-link';
import { GROUP_CONTINUITY_MS, parseGroupContinuityRequest, type GroupContinuityAck,
  type GroupContinuityGrant } from '../../shared/providerGroupContinuity.js';

interface Entry { origin: string; grant: GroupContinuityGrant; wall: number; mono: number; current(): boolean }
export interface GroupContinuityExecutorDeps {
  capture(origin: string, controller: string, providerId: string): () => boolean;
  inspect(grant: GroupContinuityGrant): Promise<{ running: number; fastPolicyRequired: boolean }>;
  bindFast(origin: string, grant: GroupContinuityGrant, sessionId: string, current: () => boolean): Promise<void>;
  wall(): number;
  mono(): number;
}

export function createGroupContinuityExecutor(deps: GroupContinuityExecutorDeps) {
  const entries = new Map<string, Entry>();
  const revoked = new Map<string, { wall: number; mono: number }>();
  const closed = new Map<string, { wall: number; mono: number }>();
  const CLOSED_LIMIT = 4096;
  const closedOverflow = new Map<string, { wall: number; mono: number }>();
  let closedOverflowAll: { wall: number; mono: number } | null = null;
  const CLOSED_OVERFLOW_ORIGINS = 256;
  const revokedOverflow = new Map<string, { wall: number; mono: number; lastId: string }>();
  let revokedOverflowAll: { wall: number; mono: number; lastId: string } | null = null;
  const pending = new Map<string, { provider: string; wall: number; mono: number; current(): boolean }>();
  const tails = new Map<string, Promise<unknown>>();
  const key = (origin: string, id: string) => JSON.stringify([origin, id]);
  const valid = (entry: Entry) => entry.current() && deps.wall() < entry.wall && deps.mono() < entry.mono;
  const rememberClosed = (id: string, entry: Entry) => {
    if (deps.wall() >= entry.wall || deps.mono() >= entry.mono) return;
    if (closed.size >= CLOSED_LIMIT) {
      for (const [closedId, row] of closed) {
        if (deps.wall() >= row.wall || deps.mono() >= row.mono) closed.delete(closedId);
      }
    }
    if (closed.size >= CLOSED_LIMIT) {
      markClosedOverflow(entry.origin, entry.wall, entry.mono);
      return;
    }
    closed.set(id, { wall: entry.wall, mono: entry.mono });
  };
  const markClosedOverflow = (origin: string, wall: number, mono: number) => {
    if (closedOverflowAll) {
      closedOverflowAll = { wall: Math.max(closedOverflowAll.wall, wall),
        mono: Math.max(closedOverflowAll.mono, mono) };
      return;
    }
    if (!closedOverflow.has(origin) && closedOverflow.size >= CLOSED_OVERFLOW_ORIGINS) {
      closedOverflowAll = { wall, mono };
      return;
    }
    const previous = closedOverflow.get(origin);
    closedOverflow.set(origin, { wall: Math.max(previous?.wall ?? 0, wall),
      mono: Math.max(previous?.mono ?? 0, mono) });
  };
  const closedOverflowActive = (origin: string): boolean => {
    if (closedOverflowAll && deps.wall() < closedOverflowAll.wall && deps.mono() < closedOverflowAll.mono) {
      return true;
    }
    const row = closedOverflow.get(origin);
    if (!row) return false;
    if (deps.wall() < row.wall && deps.mono() < row.mono) return true;
    closedOverflow.delete(origin);
    return false;
  };
  const prune = () => {
    for (const [id, row] of entries) {
      if (valid(row)) continue;
      entries.delete(id);
      rememberClosed(id, row);
    }
    for (const [id, row] of revoked) if (deps.wall() >= row.wall || deps.mono() >= row.mono) revoked.delete(id);
    for (const [id, row] of closed) if (deps.wall() >= row.wall || deps.mono() >= row.mono) closed.delete(id);
    for (const [origin, row] of closedOverflow) if (deps.wall() >= row.wall || deps.mono() >= row.mono) closedOverflow.delete(origin);
    if (closedOverflowAll && (deps.wall() >= closedOverflowAll.wall || deps.mono() >= closedOverflowAll.mono)) {
      closedOverflowAll = null;
    }
    for (const [origin, row] of revokedOverflow) if (deps.wall() >= row.wall || deps.mono() >= row.mono) revokedOverflow.delete(origin);
    if (revokedOverflowAll && (deps.wall() >= revokedOverflowAll.wall || deps.mono() >= revokedOverflowAll.mono)) {
      revokedOverflowAll = null;
    }
    for (const [id, row] of pending) if (!row.current() || deps.wall() >= row.wall || deps.mono() >= row.mono) pending.delete(id);
  };
  const denied = (): never => { throw new Error('[ACCESS_REVOKED] Group routing context is no longer valid'); };
  const busy = (): never => { throw new Error('[REMOTE_AGENT_UNAVAILABLE] Group routing capacity is temporarily exhausted'); };
  const overflowActive = (origin: string): boolean => {
    if (revokedOverflowAll) return true;
    const row = revokedOverflow.get(origin);
    if (!row) return false;
    if (deps.wall() < row.wall && deps.mono() < row.mono) return true;
    revokedOverflow.delete(origin);
    return false;
  };
  const markOverflow = (origin: string, id: string): void => {
    const wall = deps.wall() + GROUP_CONTINUITY_MS;
    const mono = deps.mono() + GROUP_CONTINUITY_MS;
    if (revokedOverflowAll) {
      if (revokedOverflowAll.lastId === id) return;
      revokedOverflowAll = { wall: Math.max(revokedOverflowAll.wall, wall),
        mono: Math.max(revokedOverflowAll.mono, mono), lastId: id };
      return;
    }
    if (!revokedOverflow.has(origin) && revokedOverflow.size >= 256) {
      revokedOverflowAll = { wall, mono, lastId: id };
      return;
    }
    const previous = revokedOverflow.get(origin);
    if (previous?.lastId === id) return;
    revokedOverflow.set(origin, { wall: Math.max(previous?.wall ?? 0, wall),
      mono: Math.max(previous?.mono ?? 0, mono), lastId: id });
  };
  const ack = (entry: Entry): GroupContinuityAck => ({ id: entry.grant.id,
    remainingMs: Math.min(entry.wall - deps.wall(), entry.mono - deps.mono()) });

  return {
    async handle(origin: string, raw: unknown): Promise<GroupContinuityAck | { ok: true }> {
      if (isScopedPeer(origin)) return denied();
      const request = parseGroupContinuityRequest(raw);
      prune();
      if (request.action === 'continuity-revoke') {
        const id = key(origin, request.id);
        entries.delete(id);
        if (!revoked.has(id) && revoked.size >= 1024) {
          markOverflow(origin, id);
          return { ok: true };
        }
        if (!revoked.has(id)) revoked.set(id, { wall: deps.wall() + GROUP_CONTINUITY_MS, mono: deps.mono() + GROUP_CONTINUITY_MS });
        return { ok: true };
      }
      if (request.action === 'continuity-prepare') {
        if (request.grant.controller === origin) return denied();
        const id = key(origin, request.grant.id);
        if (revoked.has(id) || closed.has(id)) return denied();
        const before = entries.get(id);
        if (before) {
          if (JSON.stringify(before.grant) !== JSON.stringify(request.grant)) return denied();
          return ack(before);
        }
        if (overflowActive(origin) || closedOverflowActive(origin)) return busy();
        if (entries.size >= 512) return busy();
        const row: Entry = { origin, grant: request.grant, wall: deps.wall() + request.grant.remainingMs,
          mono: deps.mono() + request.grant.remainingMs, current: deps.capture(origin, request.grant.controller, request.grant.providerId) };
        if (!valid(row)) return denied();
        entries.set(id, row);
        return ack(row);
      }
      const id = key(request.ownerDeviceId, request.id);
      const entry = entries.get(id);
      if (!entry && request.action === 'continuity-inspect' && origin === request.ownerDeviceId
        && !revoked.has(id) && !closed.has(id)) return { id: request.id, remainingMs: 0 };
      if (!entry || !valid(entry)) return denied();
      const verifier = request.action === 'continuity-inspect' && entry.origin === origin;
      if (entry.grant.controller !== origin && !verifier) return denied();
      const current = () => entries.get(id) === entry && valid(entry);
      const retireEntry = () => {
        if (entries.get(id) !== entry) return false;
        entries.delete(id);
        rememberClosed(id, entry);
        return true;
      };
      const read = async () => {
        if (!current()) return denied();
        const live = await deps.inspect(entry.grant).catch(error => {
          if (isProviderAccessDeniedError(error)) retireEntry();
          throw error;
        });
        if (!current() || !Number.isSafeInteger(live.running) || live.running < 0) return denied();
        if (request.action === 'continuity-admit' && (entry.grant.fastPolicyRequired || live.fastPolicyRequired)) {
          await deps.bindFast(entry.origin, entry.grant, request.sessionId, current);
          if (!current()) return denied();
        }
        prune();
        const running = live.running + [...pending.values()].filter(row => row.provider === entry.grant.providerId).length;
        if (request.action === 'continuity-admit') {
          const reservation = JSON.stringify([origin, request.sessionId, entry.grant.providerId]);
          if (!pending.has(reservation)) {
            if (pending.size >= 1024) return busy();
            pending.set(reservation, { provider: entry.grant.providerId, wall: deps.wall() + 30_000,
              mono: deps.mono() + 30_000, current });
          }
        }
        return { ...ack(entry), running };
      };
      const tailKey = JSON.stringify([entry.origin, origin, entry.grant.group]);
      const prior = tails.get(tailKey) ?? Promise.resolve();
      const result = prior.then(read, read).catch(error => {
        if (isProviderAccessDeniedError(error)) retireEntry();
        throw error;
      });
      const tail = result.then(() => undefined, () => undefined);
      tails.set(tailKey, tail);
      void tail.finally(() => { if (tails.get(tailKey) === tail) tails.delete(tailKey); });
      return result;
    },
    invalidate(match: (entry: Entry) => boolean): number {
      let invalidated = 0;
      for (const [id, entry] of entries) {
        if (!match(entry)) continue;
        entries.delete(id);
        invalidated += 1;
        rememberClosed(id, entry);
      }
      for (const [id, row] of pending) if (!row.current()) pending.delete(id);
      return invalidated;
    },
  };
}
