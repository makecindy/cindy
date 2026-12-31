import type { SharingRequestOptions } from '@cindy/agent-net';
import type { DelegationRequest } from '@cindy/agent-net-protocol';
import type { AgentNetClient } from '@cindy/agent-net-relay/client';
import { parseProviderSharePeer, providerShareGuestPeer } from '@cindy/device-link';
import {
  LINKED_SHARES_LIMITS, linkedVaultValid, sameLinkedRoute, type LinkedSharesVault, type LinkRoute,
} from '../../../../desktop/src/main/device-link/agentNetLinkedSharesVaultCore.js';
import type { OwnedShareGuestAccessCheck } from '../../../../desktop/src/main/device-link/providerShareOwnedSnapshotCore.js';
import { parseProviderShareAgentNetLinkRequest, type ProviderShareAgentNetLinkResponse } from '../../../../desktop/src/shared/providerShareAgentNetLink.js';
import {
  guardedVaultCodec, vaultUnavailable, type ShareVaultSession, type VaultCheck, type VaultTransaction, type ShareWriteView,
} from './providerShareVaultCore.js';
import { admittedLinkedGuest } from './providerShareLinkedHostCore.js';

type Owned = ReadonlyMap<string, ReadonlySet<string>>;
type Match = (controller: string) => boolean;
type Member = AgentNetClient | null;

export interface VaultFile {
  readonly id: string;
  read(): string | null;
  write(cipher: string, check: VaultCheck): void;
}

interface LinkedNetwork {
  official(): string | null;
  realm(): 'cn' | 'global';
  member(): Member;
  supportsLinked(base: string, root: string): boolean;
  executors: { invalidate(share: string, member?: string, device?: string): void };
  business(route: LinkRoute, member: AgentNetClient, seed: string, check: VaultCheck): {
    request(resource: string, options: SharingRequestOptions): Promise<unknown>;
    close(): void;
  };
}

interface LinkedInputs extends LinkedNetwork {
  scope(): string | null;
  device(): string;
  codec(): ShareVaultSession['codec'];
  vault(scope: string): VaultFile;
  authority: { capture(): { check(): void } };
  now(): number;
  log: { info(message: string): void; warn(message: string): void };
}

interface LinkedPort {
  admission(request: DelegationRequest): boolean | null;
  link(controller: string, raw: unknown): Promise<ProviderShareAgentNetLinkResponse>;
  revokeGuests(match: Match): Promise<void>;
  reconcile(owned: Owned): Promise<{ nextAt: number | null }>;
  close(): void;
}

export interface ShareVaultRoster {
  readonly epoch: ShareVaultSession['epoch'];
  complete(): readonly {
    shareId: string;
    hostDeviceId: string;
    members: readonly { memberId: string; joinedAt: string; status: string }[];
  }[] | null;
  guestAccess(controller: string): OwnedShareGuestAccessCheck;
  check(): void;
}

export interface VaultLinkedSources extends LinkedNetwork {
  createLinked(inputs: LinkedInputs): LinkedPort;
  roster(): ShareVaultRoster | null;
  authorizeGuest(controller: string): { check(): void; receipt(): void };
  now(): number;
  schedule(at: number, run: () => Promise<void>): () => void;
  retryFailed(): void;
}

interface Action extends VaultTransaction {
  member: Member;
  owned?: Owned;
  controller?: string;
}

function equalRoster(left: Owned, right: Owned) {
  if (left.size !== right.size) return false;
  for (const [shareId, members] of left) {
    const other = right.get(shareId);
    if (!other || other.size !== members.size) return false;
    for (const member of members) if (!other.has(member)) return false;
  }
  return true;
}

function captureRoster(session: ShareVaultSession, sources: VaultLinkedSources, supplied?: Owned) {
  const expected = supplied && new Map([...supplied].map(([id, ids]) => [id, new Set(ids)]));
  const snapshot = sources.roster() ?? vaultUnavailable();
  function read() {
    snapshot.check();
    if (snapshot.epoch !== session.epoch || sources.roster() !== snapshot) vaultUnavailable();
    const rows = snapshot.complete() ?? vaultUnavailable();
    if (sources.roster() !== snapshot || snapshot.epoch !== session.epoch) vaultUnavailable();
    return rows;
  }
  function members(shares: ReturnType<typeof read>) {
    const result = new Map<string, Set<string>>();
    for (const share of shares) {
      const ids = new Set(share.members.map(row => row.memberId));
      if (!share.shareId || result.has(share.shareId) || ids.size !== share.members.length) vaultUnavailable();
      result.set(share.shareId, ids);
    }
    return result;
  }
  const shares = read();
  const owned = members(shares);
  if (expected && !equalRoster(owned, expected)) vaultUnavailable();
  function check() {
    if (!equalRoster(owned, members(read())) || (supplied && !equalRoster(owned, supplied))) vaultUnavailable();
  }
  function guest(controller: string, shareId: string, memberId: string) {
    const joined = shares.find(row => row.shareId === shareId)?.members.find(row => row.memberId === memberId)?.joinedAt;
    if (!joined) vaultUnavailable();
    return () => {
      const current = read();
      const share = current.find(row => row.shareId === shareId);
      const member = share?.members.find(row => row.memberId === memberId);
      if (share?.hostDeviceId !== session.device || member?.status !== 'active' || member.joinedAt !== joined
        || !equalRoster(owned, members(current))) vaultUnavailable();
      const access = snapshot.guestAccess(controller);
      if (!('access' in access) || access.access.shareId !== shareId || access.access.memberId !== memberId
        || sources.roster() !== snapshot) vaultUnavailable();
    };
  }
  check();
  return { owned, check, guest };
}

function createRetry(session: ShareVaultSession, sources: VaultLinkedSources, retry: () => Promise<void>) {
  let due: { at: number; cancel(): void } | undefined;
  function clear() {
    const prior = due;
    due = undefined;
    prior?.cancel();
  }
  session.signal.addEventListener('abort', clear, { once: true });
  return function arm(at: number | null) {
    session.current();
    if (at === null) { clear(); return; }
    if (!Number.isFinite(at)) vaultUnavailable();
    if (due && due.at <= at) return;
    clear();
    const token = { at, cancel: (): void => {} };
    due = token;
    try {
      token.cancel = sources.schedule(at, async () => {
        if (due !== token) return;
        due = undefined;
        try {
          session.current();
          const now = sources.now();
          if (!Number.isFinite(now)) vaultUnavailable();
          if (now < at) { arm(at); return; }
          await retry();
        } catch {
          if (!session.signal.aborted) sources.retryFailed();
        }
      });
      if (due !== token) token.cancel();
    } catch (error) {
      if (due === token) due = undefined;
      throw error;
    }
  };
}

export function createVaultLinked(session: ShareVaultSession, store: VaultFile, sources: VaultLinkedSources) {
  let awaitingRoster = session.afterHandover;
  let refreshing = false;
  let active: Action | undefined;
  let revision = 0;
  let cipher: string | null | undefined;
  let saved: LinkedSharesVault | null = null;
  let dirty = false;
  let unreadable = false;
  const links = new Set<{ controller: string; cancelled: boolean }>();
  const schedule = createRetry(session, sources, () => reconcile(undefined, session.current));

  function action() {
    const request = active ?? vaultUnavailable();
    request.check();
    return request;
  }

  function unchanged() {
    if (store.read() !== cipher) throw new Error('AGENT_NET_LINKED_SHARES_CHANGED');
  }

  function decode(value: string): LinkedSharesVault {
    try {
      if (Buffer.byteLength(value) <= LINKED_SHARES_LIMITS.vaultBytes) {
        const parsed: unknown = JSON.parse(session.codec.decrypt(value));
        if (linkedVaultValid(parsed)) return parsed;
      }
    } catch {
      throw new Error('AGENT_NET_LINKED_SHARES_UNREADABLE');
    }
    throw new Error('AGENT_NET_LINKED_SHARES_UNREADABLE');
  }

  function load() {
    const disk = store.read();
    const record = disk === null ? null : decode(disk);
    if (disk !== cipher) {
      revision++;
      cipher = disk;
      saved = record;
    }
  }

  const host = sources.createLinked({
    scope: () => active ? String(revision) : null,
    device: () => session.device,
    realm: () => sources.realm(),
    official: () => sources.official(),
    supportsLinked: (base, root) => sources.supportsLinked(base, root),
    member: () => action().member,
    codec: () => {
      const codec = guardedVaultCodec(session.codec, () => { action(); });
      return {
        encrypt: codec.encrypt,
        decrypt(value) {
          try { return codec.decrypt(value); } catch (error) {
            unreadable = true;
            throw error;
          }
        },
      };
    },
    authority: { capture: () => ({ check: action().check }) },
    vault: () => ({
      id: store.id,
      read() {
        action();
        try { unchanged(); } catch (error) {
          unreadable = true;
          throw error;
        }
        return cipher ?? null;
      },
      write(value, beforeReplace) {
        const request = action();
        const next = decode(value);
        store.write(value, () => {
          beforeReplace();
          request.check();
          unchanged();
        });
        saved = next;
        cipher = value;
        dirty = false;
      },
    }),
    business: (route, member, seed, guard) => ({
      async request(resource, options) {
        const request = action();
        const check = () => {
          guard();
          request.check();
          unchanged();
          if (request !== active || request.member !== member || member.base !== route.server
            || member.rootPublicKey !== route.rootPublicKey || member.certificate.networkId !== route.networkId
            || member.identity.deviceId !== route.hostDeviceId || member.certificate.deviceId !== session.device
            || member.delegation || sources.official() !== route.server || sources.realm() !== route.region) vaultUnavailable();
          if (request.controller) {
            if (resource !== '/api/device-link/provider-shares/linked') vaultUnavailable();
          } else {
            const pending = saved?.hosted.find(h => h.pendingUnlink && sameLinkedRoute(h.route, route)
              && resource === '/api/device-link/provider-shares/linked/' + encodeURIComponent(h.shareId) + '/remove');
            if (!pending || !request.owned || request.owned.has(pending.shareId)) vaultUnavailable();
          }
        };
        check();
        const client = sources.business(route, member, seed, check);
        const close = () => client.close();
        request.signal.addEventListener('abort', close, { once: true });
        try {
          check();
          const result = await client.request(resource, options);
          check();
          return result;
        } finally {
          request.signal.removeEventListener('abort', close);
          if (!request.signal.aborted) close();
        }
      },
      close() {},
    }),
    executors: {
      invalidate(share, member, device) {
        if (!active?.controller) dirty = true;
        sources.executors.invalidate(share, member, device);
      },
    },
    now: () => sources.now(),
    log: { info() {}, warn() {} },
  });
  session.signal.addEventListener('abort', () => host.close(), { once: true });

  async function run<T>(check: VaultCheck, options: Pick<Action, 'controller' | 'owned'>, work: (request: Action) => Promise<T>, view?: ShareWriteView) {
    return session.transact(store.id, check, async tx => {
      if (active) vaultUnavailable();
      const member = sources.member();
      const request: Action = {
        ...options, member, signal: tx.signal,
        check() {
          if (active !== request || sources.member() !== member) vaultUnavailable();
          tx.check();
        },
      };
      active = request;
      try {
        request.check();
        unreadable = false;
        load();
        request.check();
        const result = await work(request);
        if (unreadable) vaultUnavailable();
        return result;
      } finally {
        active = undefined;
      }
    }, view);
  }

  async function withGuest<T>(controller: string, check: VaultCheck, work: (request: Action) => Promise<T>, view?: ShareWriteView) {
    const peer = parseProviderSharePeer(controller);
    if (peer?.role !== 'guest') vaultUnavailable();
    if (awaitingRoster) vaultUnavailable();
    const permit = sources.authorizeGuest(controller);
    const guard = captureRoster(session, sources).guest(controller, peer.shareId, peer.memberId);
    const pending = { controller, cancelled: false };
    links.add(pending);
    function current() {
      guard();
      if (pending.cancelled) vaultUnavailable();
    }
    function allowed() {
      check();
      permit.check();
      current();
    }
    try {
      const result = await run(allowed, { controller }, work, view);
      permit.receipt();
      current();
      return result;
    } finally { links.delete(pending); }
  }

  async function link(controller: string, raw: unknown, check: VaultCheck, view?: ShareWriteView) {
    const keys = parseProviderShareAgentNetLinkRequest(raw);
    if (!keys) vaultUnavailable();
    return withGuest(controller, check, async request => {
      const reply = await host.link(controller, keys);
      if (!('route' in reply)) request.check();
      return reply;
    }, view);
  }

  async function admission(input: DelegationRequest, check: VaultCheck, view?: ShareWriteView) {
    try {
      if (input.kind !== 'provider-share' || input.hostDeviceId !== session.device) return false;
      const request = { ...input, scope: { ...input.scope } };
      const controller = providerShareGuestPeer(request.resourceId, request.scope.memberId, request.guestDeviceId);
      return await withGuest(controller, check, async action => {
        const admitted = host.admission(request) === true;
        action.check();
        unchanged();
        return admitted;
      }, view);
    } catch { return false; }
  }

  async function revokeGuests(match: Match, check: VaultCheck, view?: ShareWriteView) {
    session.capture(check, view);
    for (const pending of links) if (match(pending.controller)) pending.cancelled = true;
    await run(check, {}, async request => {
      await host.revokeGuests(match);
      if (dirty) {
        request.check();
        schedule(sources.now() + LINKED_SHARES_LIMITS.unlinkRetryMs);
      }
    }, view);
  }

  async function reconcile(owned: Owned | undefined, check: VaultCheck) {
    const roster = captureRoster(session, sources, owned);
    await run(() => { check(); roster.check(); }, { owned: roster.owned }, async request => {
      await host.revokeGuests(controller => {
        const peer = parseProviderSharePeer(controller);
        if (peer?.role !== 'guest') return false;
        const members = roster.owned.get(peer.shareId);
        return !!members && !members.has(peer.memberId);
      });
      request.check();
      const { nextAt } = await host.reconcile(roster.owned);
      request.check();
      const pending = saved?.hosted.some(row => row.pendingUnlink && !roster.owned.has(row.shareId));
      if (nextAt === null) dirty = false;
      schedule(!pending && !dirty ? null : nextAt ?? sources.now() + LINKED_SHARES_LIMITS.unlinkRetryMs);
    });
  }

  async function refreshAfterHandover(refresh: () => Promise<ShareVaultRoster>, check: VaultCheck) {
    if (!awaitingRoster || refreshing) vaultUnavailable();
    refreshing = true;
    try {
      const grant = session.capture(check);
      const previous = sources.roster();
      const snapshot = await refresh();
      const current = () => {
        check();
        grant.check();
        session.current();
        if (!snapshot || snapshot === previous || sources.roster() !== snapshot || snapshot.epoch !== session.epoch) vaultUnavailable();
        snapshot.check();
      };
      current();
      const roster = captureRoster(session, sources);
      await reconcile(roster.owned, current);
      roster.check();
      current();
      awaitingRoster = false;
    } finally { refreshing = false; }
  }

  let viewed: { readonly cipher: string | null; readonly vault: LinkedSharesVault | null } | null = null;

  function hosted(shareId: string) {
    session.current();
    const disk = store.read();
    if (viewed?.cipher !== disk) viewed = { cipher: disk, vault: disk === null ? null : decode(disk) };
    return viewed?.vault?.hosted.find(row => row.shareId === shareId) ?? null;
  }

  const linkedView = Object.freeze({
    hosts: (shareId: string) => hosted(shareId) !== null,
    admission(request: DelegationRequest): boolean | null {
      const row = request.kind === 'provider-share' ? hosted(request.resourceId) : null;
      if (!row) return null;
      const member = sources.member();
      return !awaitingRoster && !!member && !member.delegation && member.base === sources.official()
        && member.certificate.deviceId === session.device && request.hostDeviceId === session.device
        && admittedLinkedGuest(row, member, request) !== null;
    },
  });

  return {
    awaitingRoster: () => awaitingRoster,
    linkedView,
    refreshAfterHandover,
    link,
    admission,
    revokeGuests,
    reconcileLinked: (owned: Owned, check: VaultCheck) => reconcile(owned, check),
  };
}
