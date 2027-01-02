import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import type { AgentEvent, AgentSessionHandle, UserMessage } from '@cindy/maker-core';
import { parseProviderSharePeer, providerShareHostPeer } from '@cindy/device-link';
import { createRemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.js';
import type { HostShareDirectoryAccess } from '../agent/wave4/providerShareAccessCore.js';
import type { HostShareExecutorLink, ShareLinkTarget } from '../agent/wave4/providerShareExecutorLinkContract.js';
import type { ShareOutboundReply, ShareOutboundSendOptions } from '../agent/wave4/providerShareGuestOutboundCore.js';
import {
  SHARE_GRANTED_EXECUTOR_OPS, SHARE_OWNER_LINK_OPS, SHARE_PENDING_EXECUTOR_OPS,
} from '../device-link/shareLinkTargetCore.js';
import { outboundPayload } from './share-guest-outbound-owner.js';

export const SHARE = 'share-x';
export const CROSS_SHARE = 'share-cross';
export const OWNER_DEVICE = 'owner-desk';
export const GUEST_PEER = 'guest-peer-1';
export const MEMBER_KEY = 'share:member-1';
export const LEASE_MS = 30 * 60_000;

export type LinkRegion = 'same' | 'cross';
export type PeerRequest = { op: string; method?: string; runId?: string; callId?: string; uploadId?: string; index?: number };

interface Machine {
  readonly deviceId: string;
  readonly host: ReturnType<typeof createRemoteAgentHost>;
  readonly state: {
    starts: number;
    sends: UserMessage[];
    aborts: number;
    emit: ((event: AgentEvent) => void) | null;
  };
}

export function sharePeers(t: TestContext, options: { executorDevice: string; extraExecutors?: readonly string[]; locates?: boolean;
  ownerDirect?: Partial<NonNullable<Parameters<typeof createRemoteAgentHost>[0]['directGuestExecution']>> }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'share-executor-peers-')));
  const ledger = {
    guestAllowed: true,
    executorFor: options.executorDevice,
    slots: new Map<string, { latest: string; active: { generation: string; deviceId: string }[] }>(),
    revoked: [] as { sessionId: string; generation: string }[],
    allocations: [] as { sessionId: string; preferredExecutorDeviceId?: string }[],
    releases: [] as { sessionId: string; generation: string }[],
    allocateHook: null as null | ((request: { sessionId: string }) => Promise<void>),
    allocateFails: 0,
    ownerRuns: false,
    locations: new Map<string, string>(),
    located: [] as string[],
    locateHook: null as null | (() => Promise<void>),
    movedTo: null as string | null,
  };
  const directGuestExecution = (deviceId: string) => ({
    ownerScope: () => 'owner-scope',
    ...(options.locates ? {
      async locate(_controller: string, request: { sessionId: string }) {
        const found = ledger.locations.get(request.sessionId);
        return found ? { deviceId: found } : null;
      },
    } : {}),
    async allocate(_controller: string, request: { sessionId: string; preferredExecutorDeviceId?: string; op: string }) {
      if (deviceId !== OWNER_DEVICE) throw new Error('[REMOTE_AGENT_INVALID] only the owner allocates');
      ledger.allocations.push({
        sessionId: request.sessionId,
        ...(request.preferredExecutorDeviceId ? { preferredExecutorDeviceId: request.preferredExecutorDeviceId } : {}),
      });
      await ledger.allocateHook?.(request);
      if (ledger.allocateFails > 0) {
        ledger.allocateFails--;
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] the owner is busy');
      }
      if (ledger.ownerRuns) return null;
      const row = { generation: randomUUID(), deviceId: ledger.movedTo ?? ledger.locations.get(request.sessionId) ?? ledger.executorFor };
      if (options.locates) ledger.locations.set(request.sessionId, row.deviceId);
      const slot = ledger.slots.get(request.sessionId) ?? { latest: row.generation, active: [] };
      slot.active.push(row);
      slot.latest = row.generation;
      ledger.slots.set(request.sessionId, slot);
      return { deviceId: row.deviceId, generation: row.generation, leaseDurationMs: LEASE_MS };
    },
    status() {},
    async release(_controller: string, request: { sessionId: string; generation: string }) {
      ledger.releases.push({ sessionId: request.sessionId, generation: request.generation });
      const slot = ledger.slots.get(request.sessionId);
      if (slot?.latest !== request.generation) return;
      for (const row of slot.active) ledger.revoked.push({ sessionId: request.sessionId, generation: row.generation });
      ledger.slots.delete(request.sessionId);
    },
    async switch() { return {}; },
    sessionAllowed: (_controller: string, sessionId: string) => (ledger.ownerRuns && deviceId === OWNER_DEVICE)
      || ledger.slots.get(sessionId)?.active.some(row => row.deviceId === deviceId) === true,
    sessionDelegated: () => false,
    usage() {},
    async delegate() { return false; },
    forget: () => false,
  });
  const machine = (deviceId: string): Machine => {
    const state: Machine['state'] = { starts: 0, sends: [], aborts: 0, emit: null };
    const host = createRemoteAgentHost({ checkHostedReserve: async () => 'ok' as const, 
      isAgentAvailable: () => true,
      async startHosted(input) {
        state.starts++;
        const queue: AgentEvent[] = [];
        let wake: (() => void) | null = null;
        state.emit = event => { queue.push(event); wake?.(); };
        const handle: AgentSessionHandle = {
          id: 'native-' + input.hostSessionId, agentKind: input.kind, model: input.options.model,
          async send(message) { state.sends.push(message); },
          async steer() {},
          async abort() { state.aborts++; },
          async close() {},
          async setVendorOptions() {}, async setExtraDirs() {}, async setWritableDirs() {},
          events: () => ({
            [Symbol.asyncIterator]: (): AsyncIterator<AgentEvent> => ({
              next: async () => {
                while (!queue.length) await new Promise<void>(resolve => { wake = resolve; });
                return { value: queue.shift()!, done: false };
              },
            }),
          }),
          getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
          setInteractionResolver() {},
        };
        return handle;
      },
      isControllerAuthorized: id => id === GUEST_PEER && ledger.guestAllowed,
      controllerTrust: () => 'guest',
      providerAccess: { resolve: async () => 'shared-provider', isAllowed: () => true },
      bindGuestProviderRoute: async () => ({ routeToken: 'route-token', modelIds: ['claude-opus'], release: () => {} }),
      captureOwner: () => 'owner', isOwnerCurrent: () => true,
      directGuestExecution: { ...directGuestExecution(deviceId), ...(deviceId === OWNER_DEVICE ? options.ownerDirect : {}) } as never,
      runsRoot: path.join(root, deviceId, 'runs'),
    });
    return { deviceId, host, state };
  };
  const machines = new Map<string, Machine>();
  for (const deviceId of new Set([OWNER_DEVICE, options.executorDevice, ...(options.extraExecutors ?? [])])) {
    machines.set(deviceId, machine(deviceId));
  }
  t.after(async () => {
    for (const { host } of machines.values()) await host.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const share = { shared: true, epoch: 0, writable: true };
  const knownShares = new Set([SHARE, CROSS_SHARE]);
  const directory: Pick<HostShareDirectoryAccess, 'captureShareGuestAccess'> = {
    captureShareGuestAccess(shareId) {
      if (!share.shared || !knownShares.has(shareId)) throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] not shared');
      const epoch = share.epoch;
      return {
        shareId, memberId: 'member-1', hostDeviceId: OWNER_DEVICE, accessEpoch: epoch,
        assertCurrent() { if (!share.shared || share.epoch !== epoch) throw new Error('[REMOTE_AGENT_SHARE_UNAVAILABLE] share changed'); },
      } as never;
    },
  };

  const region = { cross: false, crossAvailable: true, sameAvailable: true, crossShares: new Set<string>([CROSS_SHARE]) };
  const isCross = (shareId: string) => shareId === SHARE ? region.cross : region.crossShares.has(shareId);
  const wire = {
    writes: [] as (PeerRequest & { peer: string; region: LinkRegion })[],
    refused: [] as { peer: string; op: string; reason: string; region: LinkRegion }[],
    wrongRegion: [] as { link: LinkRegion; op: string; peer: string; shareId: string }[],
    connects: [] as { role: string; peer: string; region: LinkRegion }[],
    rebuildOnConnect: new Set<string>(),
    connectHook: null as null | ((target: ShareLinkTarget) => Promise<void> | void),
    beforeWrite: async (_request: PeerRequest, _target: ShareLinkTarget) => {},
    beforeReply: async (_request: PeerRequest, _target: ShareLinkTarget) => {},
  };
  const verify = (kind: LinkRegion, target: ShareLinkTarget, op: string | null) => {
    const expectCross = kind === 'cross';
    if (isCross(target.shareId) !== expectCross) {
      wire.wrongRegion.push({ link: kind, op: op ?? 'connect', peer: target.wirePeer, shareId: target.shareId });
      throw new Error(`[PERMISSION_DENIED] wrong region link (${kind}) for ${target.shareId}`);
    }
    if (target.role === 'owner') {
      if (!knownShares.has(target.shareId) || target.wirePeer !== providerShareHostPeer(target.shareId, target.access.hostDeviceId)
        || target.access.hostDeviceId !== OWNER_DEVICE) {
        throw new Error('[PERMISSION_DENIED] not the share owner');
      }
      if (op !== null && !SHARE_OWNER_LINK_OPS.has(op)) throw new Error(`[PERMISSION_DENIED] ${op} is not for the owner`);
      target.access.assertCurrent();
      return;
    }
    const { grant } = target;
    const peer = parseProviderSharePeer(target.wirePeer);
    if (target.wirePeer !== grant.executorPeer || peer?.role !== 'host' || peer.shareId !== grant.shareId
      || peer.deviceId !== grant.executorDeviceId || target.shareId !== grant.shareId || grant.hostDeviceId !== OWNER_DEVICE) {
      throw new Error('[PERMISSION_DENIED] not the granted executor');
    }
    if (op !== null && !(grant.phase === 'pending' ? SHARE_PENDING_EXECUTOR_OPS : SHARE_GRANTED_EXECUTOR_OPS).has(op)) {
      throw new Error(`[PERMISSION_DENIED] ${op} is not allowed in ${grant.phase}`);
    }
    grant.assertCurrent();
  };

  interface RegionLinkHandle {
    readonly link: HostShareExecutorLink;
    readonly stamps: Map<string, string>;
    readonly closed: Set<(wirePeer: string | null) => void>;
    rebuild(peer: string): void;
  }

  const makeRegionLink = (kind: LinkRegion, tag: string): RegionLinkHandle => {
    const stamps = new Map<string, string>();
    let seq = 0;
    const closed = new Set<(wirePeer: string | null) => void>();
    const fresh = (peer: string) => {
      const stamp = `${peer}${tag}${++seq}`;
      stamps.set(peer, stamp);
      return stamp;
    };
    const link: HostShareExecutorLink = {
      connectionStamp(peer) {
        const shareId = parseProviderSharePeer(peer)?.shareId;
        if (!shareId || isCross(shareId) !== (kind === 'cross')) return null;
        return stamps.get(peer) ?? null;
      },
      async connect(target) {
        verify(kind, target, null);
        wire.connects.push({ role: kind === 'cross' ? `cross-${target.role}` : target.role, peer: target.wirePeer, region: kind });
        await nextTurn();
        await wire.connectHook?.(target);
        if (!stamps.has(target.wirePeer)) fresh(target.wirePeer);
        if (wire.rebuildOnConnect.delete(target.wirePeer)) {
          fresh(target.wirePeer);
          for (const listener of [...closed]) listener(target.wirePeer);
        }
        verify(kind, target, null);
        return stamps.get(target.wirePeer)!;
      },
      async send(target, args, options: ShareOutboundSendOptions): Promise<ShareOutboundReply> {
        const request = args[0] as PeerRequest;
        try {
          verify(kind, target, request.op);
        } catch (error) {
          wire.refused.push({ peer: target.wirePeer, op: request.op, reason: (error as Error).message, region: kind });
          throw error;
        }
        options.beforeDispatch();
        await wire.beforeWrite(request, target);
        options.cancelBeforeWrite.throwIfAborted();
        try {
          options.preSend();
          verify(kind, target, request.op);
        } catch (error) {
          wire.refused.push({ peer: target.wirePeer, op: request.op, reason: (error as Error).message, region: kind });
          throw error;
        }
        wire.writes.push({ ...request, peer: target.wirePeer, region: kind });
        options.onRequestWritten();
        const device = parseProviderSharePeer(target.wirePeer)?.deviceId;
        const machine = device ? machines.get(device) : undefined;
        let reply: ShareOutboundReply;
        try {
          if (!machine) throw new Error('[DEVICE_LINK_TARGET_CLOSED] no such computer');
          if (request.op === 'direct-locate') {
            ledger.located.push((request as { sessionId?: string }).sessionId ?? '');
            await ledger.locateHook?.();
          }
          reply = { ok: true, result: await machine.host.handle(GUEST_PEER, request as never) };
        } catch (error) {
          const message = (error as Error).message;
          reply = { ok: false, error: { code: /\[([A-Z_]+)\]/.exec(message)?.[1] ?? 'REMOTE_AGENT_ERROR', message } };
        }
        await wire.beforeReply(request, target);
        return reply;
      },
      onPeerClosed(listener) {
        closed.add(listener);
        return () => { closed.delete(listener); };
      },
    };
    return {
      link,
      stamps,
      closed,
      rebuild(peer: string) {
        fresh(peer);
        for (const listener of [...closed]) listener(peer);
      },
    };
  };

  let sameHandle = makeRegionLink('same', '#');
  let crossHandle = makeRegionLink('cross', '~');
  const rebuild = (peer: string) => { sameHandle.rebuild(peer); };
  const crossReconnect = (peer: string) => { crossHandle.rebuild(peer); };
  const replaceCrossLink = () => {
    const old = crossHandle;
    crossHandle = makeRegionLink('cross', '~~');
    for (const listener of [...old.closed]) listener(null);
    return crossHandle.link;
  };
  const replaceSameLink = () => {
    const old = sameHandle;
    sameHandle = makeRegionLink('same', '##');
    for (const listener of [...old.closed]) listener(null);
    return sameHandle.link;
  };

  const clock = {
    now: 2_000_000_000, mono: 10_000,
    timers: new Set<{ at: number; fire: () => void }>(),
  };
  const setTimer = (delayMs: number, fire: () => void) => {
    const timer = { at: clock.mono + Math.max(0, delayMs), fire };
    clock.timers.add(timer);
    return () => { clock.timers.delete(timer); };
  };
  const settle = async (turns = 20) => {
    for (let i = 0; i < turns; i++) await nextTurn();
  };
  const advance = async (ms: number) => {
    const until = clock.mono + ms;
    for (;;) {
      const due = [...clock.timers].filter(timer => timer.at <= until).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      clock.timers.delete(due);
      clock.now += due.at - clock.mono;
      clock.mono = due.at;
      due.fire();
      await settle();
    }
    clock.now += until - clock.mono;
    clock.mono = until;
  };

  const changes = new Set<() => void>();
  const changed = async () => {
    for (const listener of [...changes]) listener();
    await settle();
  };
  const seen = { events: [] as unknown[], closed: [] as string[] };
  const startFor = (shareId: string, sessionId: string, payload: unknown = outboundPayload(sessionId), memberKey = MEMBER_KEY) => ({
    shareId, sessionId, memberKey, agentKind: 'claude-code' as const, payload,
    handlers: {
      onEvent: (event: unknown) => { seen.events.push(event); },
      onState() {}, onWs() {},
      onRequest: async () => ({ ok: false, error: { code: 'UNSUPPORTED', message: 'no reverse requests' } }) as never,
      onClosed: (reason: string) => { seen.closed.push(reason); },
    },
  });
  const start = (sessionId: string, payload: unknown = outboundPayload(sessionId)) => startFor(SHARE, sessionId, payload);
  const targetFor = (shareId: string, memberKey = MEMBER_KEY) => Object.freeze({
    memberKey, providerId: 'provider-1', agentDeviceId: `share:${shareId}`, shareId,
  });
  const target = targetFor(SHARE);
  const peerOf = (deviceId: string, shareId = SHARE) => providerShareHostPeer(shareId, deviceId);
  const writes = (op: string, method?: string, peer?: string, linkRegion?: LinkRegion) =>
    wire.writes.filter(w => w.op === op && w.method === method
      && (peer === undefined || w.peer === peer)
      && (linkRegion === undefined || w.region === linkRegion));
  const deps = {
    writable: () => share.writable,
    shareDirectory: () => directory,
    link: () => (share.writable && region.sameAvailable ? sameHandle.link : null),
    sameRegion: (shareId: string) => knownShares.has(shareId) && !isCross(shareId),
    crossRegion: () => (share.writable && region.crossAvailable ? crossHandle.link : null),
    changes: [(listener: () => void) => {
      changes.add(listener);
      return () => { changes.delete(listener); };
    }],
    setTimer,
    now: () => clock.now,
    monotonic: () => clock.mono,
  };
  return {
    machines, ledger, share, wire,
    get link() { return sameHandle.link; },
    get crossLink() { return crossHandle.link; },
    rebuild, region, crossReconnect, replaceCrossLink, replaceSameLink,
    clock, advance, settle, changed, seen, start, startFor, target, targetFor, peerOf,
    writes, deps,
  };
}
