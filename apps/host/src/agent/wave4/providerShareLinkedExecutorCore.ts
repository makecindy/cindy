import { randomUUID } from 'node:crypto';
import type { SharingExecutorInput } from '@cindy/agent-net';
import { MAX_GRANT_LIFETIME_MS, certificatePolicyValid, delegationPayload, type Delegation } from '@cindy/agent-net-protocol';
import { signature, verifyCertificate, verifyDelegation } from '@cindy/agent-net-relay';
import { AgentNetClient, AgentNetClientError } from '@cindy/agent-net-relay/client';
import { providerShareGuestPeer } from '@cindy/device-link';

type Input = Readonly<SharingExecutorInput>;
type Lease = { generation: string; expiresAt: number };
type Action = 'grant' | 'revoke' | 'proof';
type GuestKeys = { signingKey: string; transportKey: string };
type Origin = { server: string; networkId: string; rootPublicKey: string; hostDeviceId: string };

export interface LinkedExecutorScope {
  readonly device: string;
  official(): string | null;
  client(): AgentNetClient | null;
  capture(input: Input, action: Action): { current(): boolean; admit(): void } | null;
  route(input: Input, action: Action): Origin | null;
  guest(input: Input): GuestKeys | null;
  certificate(device: string): unknown;
  reserve(task: Lease & { input: Input; route: Readonly<Origin> }): {
    settle(result: 'cleanup' | 'delivered' | 'superseded'): void;
  };
  connected(): boolean;
  target(peer: string): unknown;
  subscribe(changed: () => void): () => void;
  refresh(): void;
}

function denied(): never {
  throw new Error('AGENT_NET_LINKED_EXECUTOR_UNAVAILABLE');
}

function member(scope: LinkedExecutorScope, origin: Origin) {
  const api = scope.client();
  if (!api || api.delegation || api.base !== scope.official() || api.base !== origin.server ||
    !origin.networkId.startsWith('account:') || !origin.hostDeviceId || api.rootPublicKey !== origin.rootPublicKey ||
    api.certificate.networkId !== origin.networkId || api.identity.deviceId !== scope.device ||
    api.certificate.deviceId !== scope.device || api.certificate.signingKey !== api.identity.signingKey ||
    api.certificate.transportKey !== api.identity.transportKey || !verifyCertificate(origin.rootPublicKey, api.certificate)) denied();
  return api;
}

function valid(value: unknown, route: Origin, input: Input): value is Delegation {
  return verifyDelegation(route.rootPublicKey, value) && value.kind === 'provider-share' &&
    value.networkId === route.networkId && value.hostDeviceId === route.hostDeviceId &&
    value.resourceId === input.shareId && value.scope?.memberId === input.memberId &&
    value.guestDeviceId === input.guestDeviceId && value.expiresAt > Date.now();
}

function newer(a: Delegation | null, b: Delegation | null) {
  if (!a || !b) return a ?? b;
  return b.expiresAt > a.expiresAt || (b.expiresAt === a.expiresAt && b.issuedAt > a.issuedAt) ? b : a;
}

export function createProviderShareLinkedExecutorCore(live: () => LinkedExecutorScope | null) {
  const writes = new Map<string, Promise<unknown>>();
  const cache = new Map<string, { input: Input; delegation: Delegation; current(): boolean }>();

  function invalidate(shareId: string, memberId?: string, device?: string) {
    for (const [key, { input }] of cache) {
      if (input.shareId === shareId && (memberId === undefined || input.memberId === memberId) &&
        (device === undefined || input.guestDeviceId === device)) cache.delete(key);
    }
  }

  function open(value: Input, action: Action, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const input = Object.freeze({ shareId: value.shareId, memberId: value.memberId,
      guestDeviceId: value.guestDeviceId, executorDeviceId: value.executorDeviceId });
    const peer = providerShareGuestPeer(input.shareId, input.memberId, input.guestDeviceId);
    if (!input.executorDeviceId) denied();
    const scope = live() ?? denied();
    const source = scope.route(input, action);
    if (!source) return null;
    const route = Object.freeze({ ...source });
    const guard = scope.capture(input, action) ?? denied();
    const api = member(scope, route);
    const device = scope.device;
    if (device !== (action === 'proof' ? input.executorDeviceId : route.hostDeviceId)) denied();
    const stamp = api.certificate.signature;
    const key = JSON.stringify([route.server, route.networkId, route.rootPublicKey, route.hostDeviceId, peer]);
    const guest = action === 'grant' ? scope.guest(input) : null;
    if (action === 'grant' && !guest) return null;
    const signing = guest?.signingKey, transport = guest?.transportKey;
    function check() {
      signal?.throwIfAborted();
      if (live() !== scope || scope.device !== device || !guard.current()) denied();
      const now = scope.route(input, action);
      if (!now || now.server !== route.server || now.rootPublicKey !== route.rootPublicKey ||
        now.networkId !== route.networkId || now.hostDeviceId !== route.hostDeviceId ||
        member(scope, route).certificate.signature !== stamp) denied();
      if (action === 'grant') {
        const current = scope.guest(input);
        if (!current || current.signingKey !== signing || current.transportKey !== transport) denied();
      }
    }
    check();
    function matches(value: unknown, generation?: string): value is Delegation {
      if (!valid(value, route, input) || value.issuerCertificate.signingKey !== api.identity.signingKey) return false;
      if (generation !== undefined) return value.executors?.some(row =>
        row.certificate.deviceId === input.executorDeviceId && row.generation === generation) === true;
      return value.guestSigningKey === signing && value.guestTransportKey === transport;
    }
    function certificate() {
      const cert = scope.certificate(input.executorDeviceId);
      if (!verifyCertificate(route.rootPublicKey, cert) || cert.deviceId !== input.executorDeviceId ||
        cert.networkId !== route.networkId || cert.subject !== api.certificate.subject) denied();
      return cert;
    }
    function proof(generation?: string) {
      check();
      if (!scope.connected()) return null;
      const delegation = scope.target(peer);
      check();
      if (!valid(delegation, route, input)) return null;
      const row = delegation.executors?.find(entry => entry.certificate.deviceId === device);
      if (!row || row.expiresAt <= Date.now() || row.certificate.subject !== api.certificate.subject ||
        row.certificate.signingKey !== api.identity.signingKey || row.certificate.transportKey !== api.identity.transportKey ||
        (generation !== undefined && row.generation !== generation)) return null;
      return { active: true as const, ownerDeviceId: delegation.hostDeviceId, delegation,
        generation: row.generation, expiresAt: row.expiresAt };
    }
    return { scope, key, input, route, peer, api, matches, check, guard, certificate, proof, signal };
  }

  type Bound = NonNullable<ReturnType<typeof open>>;

  async function write(bound: Bound, generation?: string) {
    const { scope, input, route, key, peer, api, check, matches, guard, certificate, signal } = bound;
    const fetch = api.transport.fetch ?? denied();
    let expected: string | undefined;
    const admit = () => {
      check();
      if (expected && certificate().signature !== expected) denied();
      guard.admit();
    };
    const client = new AgentNetClient(api.base, api.identity, api.certificate, api.rootPublicKey, undefined,
      { ...api.transport, fetch: (...args) => { admit(); return fetch(...args); } });

    async function read(id?: string) {
      if (id) {
        try {
          const found = await client.request<{ delegation?: unknown }>('GET', '/grants/' + encodeURIComponent(id), undefined, { signal });
          check();
          if (matches(found?.delegation, generation)) return found.delegation;
        } catch (error) {
          if (!(error instanceof AgentNetClientError && error.status === 404)) throw error;
          check();
        }
      }
      const list = await client.request<{ grants?: unknown }>('GET', '/grants', undefined, { signal });
      check();
      if (!Array.isArray(list?.grants)) denied();
      let found: Delegation | null = null;
      for (const item of list.grants) {
        if (generation && (!verifyDelegation(route.rootPublicKey, item) || item.networkId !== route.networkId ||
          item.hostDeviceId !== route.hostDeviceId || item.issuerCertificate.signingKey !== api.identity.signingKey)) denied();
        if (matches(item, generation)) found = newer(found, item);
      }
      return found;
    }

    check();
    if (!generation) certificate();
    const entry = cache.get(key);
    const cached = entry?.current() && matches(entry.delegation, generation) ? entry.delegation : null;
    if (!cached) cache.delete(key);
    const relay = scope.target(peer);
    const local = newer(cached, matches(relay, generation) ? relay : null);
    let preferred = generation ? entry?.delegation.id : undefined;
    for (let attempt = 0; ; attempt++) {
      expected = undefined;
      const previous = attempt === 0 && local ? local : await read(preferred);
      check();
      if (!previous) return null;
      if (!matches(previous, generation)) denied();
      const at = Date.now();
      const executors = (previous.executors ?? []).filter(e => e.expiresAt > at &&
        !(e.certificate.deviceId === input.executorDeviceId && (!generation || e.generation === generation)));
      let lease: Lease | undefined;
      if (!generation) {
        const cert = certificate();
        expected = cert.signature;
        const expiresAt = Math.min(at + MAX_GRANT_LIFETIME_MS, cert.expiresAt, previous.expiresAt);
        if (expiresAt - at < 5000) {
          cache.delete(key);
          if (!attempt && local) { preferred = previous.id; continue; }
          return null;
        }
        if (executors.length >= 32) throw new Error('AGENT_NET_EXECUTOR_LIMIT');
        lease = { generation: randomUUID(), expiresAt };
        executors.push({ certificate: cert, ...lease });
      }
      const buildNext = () => {
        check();
        const now = Date.now();
        const calibrated = Math.max(Math.min(client.proofNow(), now), previous.issuedAt);
        // A stale negative offset can predate a new certificate before the relay can correct the clock.
        const issuedAt = executors.every(e => certificatePolicyValid(e.certificate, calibrated))
          ? calibrated : Math.max(now, previous.issuedAt);
        const plain = { ...previous, issuedAt, executors };
        const signed = { ...plain, signature: signature(api.identity.signingPrivateKey, delegationPayload(plain)) };
        if (!verifyDelegation(route.rootPublicKey, signed)) throw new Error('INVALID_AGENT_NET_EXECUTOR_GRANT');
        return signed;
      };
      let next = buildNext();
      admit();
      const ticket = lease && scope.reserve({ route, input, ...lease });
      if (lease && typeof ticket?.settle !== 'function') denied();
      try {
        const response = await client.request<{ delegation?: unknown }>('POST', '/grants',
          { delegation: next, previousSignature: previous.signature },
          { signal, rebuildInput: () => { next = buildNext(); return { delegation: next, previousSignature: previous.signature }; } });
        check();
        if (!valid(response?.delegation, route, input) || response.delegation.signature !== next.signature)
          throw new Error('UNCONFIRMED_AGENT_NET_EXECUTOR_GRANT');
        if (lease && (lease.expiresAt <= Date.now() || certificate().signature !== expected)) denied();
      } catch (error) {
        cache.delete(key);
        const conflict = error instanceof AgentNetClientError && (error.code === 'GRANT_CHANGED' || error.code === 'GRANT_EXISTS');
        ticket?.settle(conflict ? 'superseded' : 'cleanup');
        check();
        if (!conflict || attempt >= 4) throw error;
        preferred = error.code === 'GRANT_CHANGED' ? previous.id : undefined;
        continue;
      }
      cache.delete(key);
      if (lease) {
        if (cache.size >= 1024) cache.delete(cache.keys().next().value!);
        cache.set(key, { input, delegation: next, current: () => scope === live() && guard.current() });
        return { lease, ticket: ticket ?? denied(), expected };
      }
      return null;
    }
  }

  async function ordered(bound: Bound, generation?: string) {
    const { key } = bound;
    const task = (writes.get(key) ?? Promise.resolve()).catch(() => undefined).then(() => write(bound, generation));
    writes.set(key, task);
    try { return await task; }
    finally { if (writes.get(key) === task) writes.delete(key); }
  }

  async function grant(input: Input, signal?: AbortSignal) {
    const bound = open(input, 'grant', signal);
    if (!bound) return null;
    const result = await ordered(bound);
    if (!result) {
      bound.check();
      return null;
    }
    const { ticket, lease, expected } = result;
    try {
      bound.check();
      if (lease.expiresAt <= Date.now() || bound.certificate().signature !== expected) denied();
    } catch (error) {
      ticket.settle('cleanup');
      throw error;
    }
    ticket.settle('delivered');
    return { ...lease, linkedShareAgentNet: true as const };
  }

  async function revoke(input: Input & { generation: string; linkedShareAgentNet?: boolean }, signal?: AbortSignal) {
    if (!input.linkedShareAgentNet) return false;
    if (!input.generation) denied();
    const bound = open(input, 'revoke', signal) ?? denied();
    await ordered(bound, input.generation);
    bound.check();
    return true;
  }

  function proof(input: Input, generation?: string) {
    try { return open(input, 'proof')?.proof(generation) ?? null; }
    catch { return null; }
  }

  async function wait(input: Input, generation?: string, signal?: AbortSignal) {
    const bound = open(input, 'proof', signal) ?? denied();
    const { scope, check } = bound;
    const immediate = bound.proof(generation);
    if (!immediate) {
      await new Promise<void>((resolve, reject) => {
        let done = false;
        let off: (() => void) | undefined;
        let deadline: ReturnType<typeof setTimeout> | undefined;
        let refresh: ReturnType<typeof setTimeout> | undefined;
        const finish = (failure?: unknown) => {
          if (done) return;
          done = true;
          clearTimeout(refresh);
          clearTimeout(deadline);
          signal?.removeEventListener('abort', cancel);
          off?.();
          if (failure) reject(failure);
          else resolve();
        };
        const cancel = () => finish(signal?.reason);
        const changed = (request = false) => {
          try {
            if (done) return;
            check();
            if (!scope.connected()) throw new Error('AGENT_NET_EXECUTOR_OFFLINE');
            if (bound.proof(generation)) finish();
            else if (request) scope.refresh();
          } catch (error) { finish(error); }
        };
        signal?.addEventListener('abort', cancel, { once: true });
        try {
          off = scope.subscribe(() => changed());
          if (done) { off(); return; }
          deadline = setTimeout(() => finish(), 4000);
          refresh = setTimeout(() => changed(true), 400);
          changed();
        } catch (error) { finish(error); }
      });
    }
    check();
    if (!scope.connected()) throw new Error('AGENT_NET_EXECUTOR_OFFLINE');
    const found = bound.proof(generation);
    return found ? { active: true as const, proofId: found.delegation.id, generation: found.generation,
      expiresAt: found.expiresAt, ownerDeviceId: found.ownerDeviceId } : { active: false as const };
  }

  return { grant, revoke, proof, wait, invalidate };
}
