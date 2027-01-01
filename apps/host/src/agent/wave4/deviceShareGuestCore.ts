import { executionCapabilities } from '@cindy/maker-shared/execution-target';
import { z } from 'zod';
import { agentNetSharingSubject } from '@cindy/agent-net-protocol';
import { randomBytes } from 'node:crypto';
import { syncAgentNetSharingOrigins } from '@cindy/agent-net';
import { signature, verifyCertificate, verifySignature, verifyDelegation } from '@cindy/agent-net-relay';
import { DeviceLinkClient, DEVICE_SHARE_CHANNEL, DEVICE_SHARE_RELAY_CAPABILITY, deviceShareHostPeer, PROTOCOL_VERSION,
  resolveRemoteInvokeTimeoutMs, type DeviceLinkClientOptions } from '@cindy/device-link';
import type { AgentNetNode } from '../../../../desktop/src/main/device-link/agentNetNode.js';
import type { AgentNetSharingRoute } from '../../../../desktop/src/main/device-link/agentNetSharing.js';
import { deviceSharePolicySchema, type DeviceShareList, type DeviceShareView } from '../../../../desktop/src/shared/deviceShare.js';
import { readDeviceShareSource } from '../../../../desktop/src/main/device-link/deviceShareManagementCore.js';
import { captureSharedTaskNetwork } from '../shared-task-network.js';
import { openHostGuestClient } from '../../shared-tasks.js';
import { afterVaultChange, agentNetShareOriginKey, createHostAgentNetShareRoutes } from './agentNetShareRoutesCore.js';
import type { DeviceShareRecovery } from './deviceShareOwnerCore.js';

const api = '/api/device-link/device-shares';
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/);
const joined = z.object({
  shareId: id, hostDeviceId: id, memberId: id, memberVersion: z.number().int().positive(),
  guestSubject: z.string().min(1).max(128), deviceName: z.string().trim().min(1).max(128),
}).strict();
const directory = z.object({ shares: z.array(joined).max(256) }).strict();
const description = z.object({ policy: deviceSharePolicySchema, projectContext: z.boolean().optional(), platform: z.enum(['win32', 'darwin', 'linux']) });
type Member = z.infer<typeof joined>;
type Check = () => void;
type Slot = { row: Member; identity: string; connection?: DeviceLinkClient; ready: Promise<Check>; check?: Check; dispose(): void };

function denied(): never { throw new Error('DEVICE_SHARE_UNAVAILABLE'); }

const guestPorts = { syncAgentNetSharingOrigins, createHostAgentNetShareRoutes, captureSharedTaskNetwork, openHostGuestClient, verifyDelegation, DeviceLinkClient };

export function createDeviceShareGuest(p: {
  profile: string;
  node: Pick<AgentNetNode, 'openScopedSocket' | 'active' | 'prepareTransportStatement' | 'currentMember'>;
  getHello: DeviceLinkClientOptions['getHello'];
  recover(): DeviceShareRecovery | null;
  check(): void;
}, ports = guestPorts) {
  const slots = new Map<string, Slot>();
  let closed = false;
  async function context() {
    const { owner, direct, assertOwner } = p.recover() ?? denied();
    const guard = () => {
      if (closed || !p.node.active()) denied();
      p.check();
      assertOwner();
    };
    guard();
    if (!p.node.currentMember()) {
      await p.node.prepareTransportStatement();
      guard();
    }
    const device = direct.deviceId() ?? denied();
    const codec = direct.credentials(guard) ?? denied();
    const selected = ports.captureSharedTaskNetwork(direct.network, device, guard, guard);
    const net = await selected.prefetch([]);
    if (!net.encryptedActive()) denied();
    const vault = ports.createHostAgentNetShareRoutes({ profile: p.profile, owner, device, codec, network: net, check: selected.check });
    const subject = (route: AgentNetSharingRoute) => route.v === 3
      ? 'guest:' + vault.identity(3).signingKey : agentNetSharingSubject(owner, net.realm, route.region);
    return { owner, device, vault, net, subject, check: selected.check };
  }
  type Context = Awaited<ReturnType<typeof context>>;
  async function members(ctx: Context, route: AgentNetSharingRoute) {
    const raw = await ctx.vault.request(route, api + '/received', { method: 'GET', signal: AbortSignal.timeout(12_000) });
    ctx.check();
    const rows = directory.parse(raw).shares;
    if (rows.some(row => row.guestSubject !== ctx.subject(route)) || new Set(rows.map(r => r.shareId)).size !== rows.length) denied();
    return rows;
  }
  function matches(r: AgentNetSharingRoute, m: Member) {
    return r.kind === 'device-share' && !!r.guest && !r.retired && !!r.seed && r.resourceId === m.shareId
      && r.memberId === m.memberId && r.hostDeviceId === m.hostDeviceId;
  }
  function identityFor(ctx: Context, route: AgentNetSharingRoute, row: Member) {
    return JSON.stringify([ctx.owner, ctx.device, agentNetShareOriginKey(route), row.hostDeviceId,
      row.memberId, row.memberVersion, row.guestSubject, route.seed]);
  }
  function connect(ctx: Context, route: AgentNetSharingRoute, row: Member) {
    const shareId = row.shareId;
    const identity = identityFor(ctx, route, row);
    const old = slots.get(shareId);
    if (old?.identity === identity) {
      try { old.check?.(); return old; } catch { ctx.check(); }
    }
    old?.dispose();
    const peer = deviceShareHostPeer(shareId, row.hostDeviceId);
    let expiry: ReturnType<typeof setTimeout> | undefined;
    const slot: Slot = {
      row, identity,
      dispose() {
        if (slots.get(shareId) !== slot) return;
        slots.delete(shareId);
        clearTimeout(expiry);
        slot.connection?.stop();
      },
      ready: Promise.resolve().then(async () => {
        const check = () => {
          if (slots.get(shareId) !== slot) denied();
          ctx.check();
        };
        check();
        const api = await ports.openHostGuestClient(ctx.vault, ctx.net, ctx.owner, ctx.device, route, check);
        check();
        const grant = api.delegation;
        if (!ports.verifyDelegation(route.rootPublicKey, grant) || !grant.scope || grant.kind !== 'device-share' || grant.executors
          || grant.resourceId !== shareId || grant.hostDeviceId !== row.hostDeviceId || grant.networkId !== route.networkId
          || grant.scope.memberId !== row.memberId || grant.scope.guestSubject !== row.guestSubject
          || grant.scope.memberVersion !== row.memberVersion || grant.guestDeviceId !== api.identity.deviceId
          || grant.guestSigningKey !== api.identity.signingKey || grant.guestTransportKey !== api.identity.transportKey) denied();
        const live = () => { check(); if (grant.expiresAt <= Date.now()) denied(); };
        live();
        expiry = setTimeout(slot.dispose, grant.expiresAt - Date.now());
        expiry.unref();
        const connection = slot.connection = new ports.DeviceLinkClient({
          scopedPeersOnly: true, getHello: p.getHello,
          getWsUrl: () => api.base.replace(/^http/, 'ws') + '/api/agent-net/guest/ws',
          getToken: async () => { live(); return 'agent-net-scoped-node'; },
          createWebSocket: () => p.node.openScopedSocket(api, live),
          transportAllowed: () => { try { live(); return true; } catch { return false; } },
        });
        connection.start();
        await connection.waitUntilOnline(12_000);
        live();
        const epoch = connection.getConnectionEpoch();
        const connected = () => {
          live();
          if (connection.getConnectionEpoch() !== epoch || connection.getStatus() !== 'online'
            || connection.getSelfDeviceId() !== api.identity.deviceId || !connection.hasServerCapability(DEVICE_SHARE_RELAY_CAPABILITY)) denied();
        };
        connected();
        const hello = p.getHello();
        const accepted = await connection.openLink(peer, { controllerName: hello.deviceName, appVersion: hello.appVersion,
          protocolVersion: PROTOCOL_VERSION, capabilities: [DEVICE_SHARE_RELAY_CAPABILITY] }, undefined, { preSend: connected });
        connected();
        if (!accepted.capabilities?.includes(DEVICE_SHARE_RELAY_CAPABILITY)) denied();
        const generation = connection.getPeerLinkGeneration(peer);
        slot.check = () => {
          connected();
          if (!connection.isLinkReady(peer) || generation !== connection.getPeerLinkGeneration(peer)) denied();
        };
        return slot.check;
      }).catch(error => { slot.dispose(); throw error; }),
    };
    slots.set(shareId, slot);
    return slot;
  }

  async function send(ctx: Context, route: AgentNetSharingRoute, row: Member, request: unknown, current: Check) {
    ctx.check();
    current();
    if (!matches(route, row)) denied();
    const slot = connect(ctx, route, row);
    const ready = await slot.ready;
    const guard = () => { ctx.check(); current(); ready(); };
    guard();
    const connection = slot.connection ?? denied();
    const peer = deviceShareHostPeer(row.shareId, row.hostDeviceId);
    const result = await connection.invoke(peer, { channel: DEVICE_SHARE_CHANNEL, args: [request] },
      resolveRemoteInvokeTimeoutMs(DEVICE_SHARE_CHANNEL, [request], 'desktop'),
      { preSend: guard, beforeDispatch: guard, noResultCache: true });
    guard();
    if (!result.ok) denied();
    return result.result;
  }
  async function invoke(shareId: string, request: unknown, current: Check = () => {}) {
    const op = z.object({ op: z.enum(['describe', 'prepare', 'release', 'context', 'execute', 'result', 'cancel']), shareId: id.optional() }).parse(request);
    if (op.shareId !== undefined && op.shareId !== shareId) denied();
    const ctx = await context();
    const route = ctx.vault.route('device-share', shareId);
    if (!route?.guest || route.retired || !route.memberId) denied();
    current();
    ctx.check();
    const cached = slots.get(shareId);
    let row: Member | undefined;
    if (cached && matches(route, cached.row) && cached.identity === identityFor(ctx, route, cached.row)) {
      try {
        (await cached.ready)();
        row = cached.row;
      } catch {
        cached.dispose();
        current();
        ctx.check();
      }
    } else cached?.dispose();
    row ??= (await members(ctx, route)).find(m => m.shareId === shareId);
    if (!row || !matches(route, row)) {
      slots.get(shareId)?.dispose();
      denied();
    }
    const pending = send(ctx, route, row, request, current);
    const used = slots.get(shareId);
    try { return await pending; } catch (error) {
      if (used && slots.get(shareId) === used) {
        try { (await used.ready)(); } catch { used.dispose(); }
      }
      throw error;
    }
  }
  async function join(link: string, current: Check) {
    const ctx = await context();
    const { route, invitation } = ctx.vault.invitationRoute(link, 'device-share') ?? denied();
    current();
    const row = joined.parse(await ctx.vault.request(route, api + '/join', { method: 'POST', body: { invitation } }, current));
    ctx.check();
    if (row.shareId !== route.resourceId || row.hostDeviceId !== route.hostDeviceId || row.guestSubject !== ctx.subject(route)) denied();
    ctx.vault.rememberGuest(route, row.memberId);
    if (route.v === 2) await syncSources(ctx, current);
    current();
    return { ok: true };
  }
  async function syncSources(ctx: Context, current: Check) {
    const selected = ctx.net.service();
    if (!selected || selected.v !== 2 || !selected.networkId.startsWith('account:')) return;
    const client = ctx.net.member(selected);
    if (!client || client.delegation) return;
    const { identity } = client;
    const origins = [...ctx.vault.services(), ...ctx.vault.routes('device-share'), ...ctx.vault.routes('provider-share'),
      ...ctx.vault.routes('shared-task')].filter(r => r.v === 2 && r.networkId.startsWith('account:'))
      .map(({ server, networkId, rootPublicKey, region }) => ({ server, networkId, rootPublicKey, region }));
    const assertCurrent = () => { ctx.check(); current(); };
    const found = await readDeviceShareSource(() => ports.syncAgentNetSharingOrigins({
      client, origins, assertCurrent, verifyCertificate, verifySignature,
      signer: { identity, random: async () => randomBytes(18).toString('base64url'), sign: async data => signature(identity.signingPrivateKey, data) },
    }), assertCurrent);
    for (const origin of found ?? []) {
      if (origin.networkId.startsWith('account:')) ctx.vault.rememberService({ ...origin, v: 2,
        kind: 'shared-task', resourceId: 'origin-discovery', hostDeviceId: 'origin-discovery' });
    }
  }
  async function received(current: Check): Promise<DeviceShareList> {
    const ctx = await context();
    const known = ctx.vault.routes('device-share').filter(route => route.guest && !route.retired && route.memberId);
    const groups = new Map<string, Promise<Member[] | undefined>>();
    await syncSources(ctx, current);
    const sources = new Map<string, AgentNetSharingRoute>();
    for (const source of ctx.vault.services()) {
      if (source.v === 2 && !source.retired && source.networkId.startsWith('account:')) {
        sources.set(agentNetShareOriginKey(source), { ...source, kind: 'device-share' });
      }
    }
    const pending = [...sources.values()];
    const unread: string[] = [];
    let partial = false;
    let available = false;
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, pending.length) }, async () => {
      while (cursor < pending.length) {
        const source = pending[cursor++];
        const listing = readDeviceShareSource(() => members(ctx, source), ctx.check);
        groups.set(agentNetShareOriginKey(source), listing);
        const rows = await listing;
        ctx.check();
        current();
        if (rows) available = true;
        else partial = true;
        for (const row of rows ?? []) {
          if (ctx.vault.route('device-share', row.shareId)) continue;
          const saved = ctx.vault.rememberGuest({ ...source, hostDeviceId: row.hostDeviceId, resourceId: row.shareId }, row.memberId);
          if (matches(saved, row)) known.push(saved);
        }
      }
    }));
    const views: DeviceShareView[] = [];
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(known.length, 4) }, async () => {
      while (next < known.length) {
        const route = known[next++];
        const key = agentNetShareOriginKey(route);
        const listing = groups.get(key) ?? readDeviceShareSource(() => members(ctx, route), ctx.check);
        groups.set(key, listing);
        const rows = await listing;
        ctx.check();
        current();
        if (!rows) {
          partial = true;
          unread.push(route.resourceId);
          continue;
        }
        available = true;
        const row = rows.find(m => m.shareId === route.resourceId);
        if (!row || !matches(route, row)) {
          slots.get(route.resourceId)?.dispose();
          afterVaultChange(() => {
            const latest = ctx.vault.route('device-share', route.resourceId);
            if (latest?.memberId === route.memberId && latest?.seed === route.seed) ctx.vault.retireGuest('device-share', route.resourceId);
          });
          continue;
        }
        const peerId = deviceShareHostPeer(row.shareId, row.hostDeviceId);
        try {
          const { policy, platform, projectContext } = description.parse(await send(ctx, route, row, { op: 'describe' }, current));
          views.push({ ...row, ...executionCapabilities({ projectContext }), peerId, online: true, policy, platform });
        } catch {
          ctx.check();
          current();
          views.push({ ...row, peerId, online: false });
        }
      }
    }));
    ctx.check();
    current();
    if (known.length && !available) denied();
    return { shares: views.sort((a, b) => a.shareId.localeCompare(b.shareId)), ...(partial ? { unread } : {}) };
  }
  return { invoke, join, received, close() {
    closed = true;
    for (const slot of slots.values()) slot.dispose();
  } };
}
