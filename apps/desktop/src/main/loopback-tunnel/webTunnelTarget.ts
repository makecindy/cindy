import { randomBytes } from 'node:crypto';
import {
  WEB_TUNNEL_IDLE_MS,
  WEB_TUNNEL_MAX_CHUNK_BYTES,
  WEB_TUNNEL_MAX_CONNECTIONS_PER_CONTROLLER,
  WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER,
  WEB_TUNNEL_READ_WAIT_MS,
  parseWebTunnelRequest,
  type SshTunnelCloseReply,
  type SshTunnelOpenReply,
  type SshTunnelReadReply,
  type SshTunnelWriteReply,
  type WebTunnelAddress,
  type WebTunnelAuthorizeReply,
  type WebTunnelErrorCode,
  type WebTunnelReleaseReply,
} from '@cindy/device-link';
import { createByteRate } from './byteRate.js';
import type { ConnectLoopback, LoopbackAddress } from './connectLoopback.js';
import { createTunnelStreams, type TunnelConnection, type TunnelConnectionEvents } from './tunnelStreams.js';

export const WEB_TUNNEL_MAX_CONNECTIONS_TOTAL = 64;
export const WEB_TUNNEL_BUFFER_BYTES = 512 * 1024;
export const WEB_TUNNEL_STREAM_IDLE_MS = 2 * 60_000;
export const WEB_TUNNEL_RELAY_BYTES_PER_SECOND = 1024 * 1024;
const RELAY_BURST_BYTES = 256 * 1024;
const SWEEP_MS = 30_000;

export interface WebTunnelTask { open: boolean; runsElsewhere: boolean }

export interface WebTunnelTargetPorts {
  task(sessionId: string): Promise<WebTunnelTask | null>;
  mentions(sessionId: string, address: WebTunnelAddress): Promise<boolean>;
  preview?(sessionId: string, address: WebTunnelAddress): { linkedOrigins: readonly string[] } | null;
  ownPort(port: number): boolean;
  relayed(controller: string): boolean;
  connect: ConnectLoopback;
  now?(): number;
  log: { info(message: string): void; warn(message: string): void };
}

export class WebTunnelError extends Error {
  constructor(readonly code: WebTunnelErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'WebTunnelError';
  }
}

export type WebTunnelReply =
  | WebTunnelAuthorizeReply
  | WebTunnelReleaseReply
  | SshTunnelOpenReply
  | SshTunnelReadReply
  | SshTunnelWriteReply
  | SshTunnelCloseReply;

export type WebTunnelTarget = ReturnType<typeof createWebTunnelTarget>;

interface Grant extends WebTunnelAddress {
  id: string;
  controller: string;
  sessionId: string;
  lastUsed: number;
  readonly preview: boolean;
}

interface PendingAuthorization { controller: string; sessionId: string; cancelled: boolean }

export function createWebTunnelTarget(ports: WebTunnelTargetPorts) {
  const now = () => ports.now?.() ?? Date.now();
  const grants = new Map<string, Grant>();
  const tunnelGrants = new Map<string, Grant>();
  const pending = new Set<PendingAuthorization>();
  const relayRate = createByteRate(WEB_TUNNEL_RELAY_BYTES_PER_SECOND, RELAY_BURST_BYTES, now);
  let sweepTimer: ReturnType<typeof setInterval> | null = null;

  const tunnelKey = (controller: string, tunnelId: string) => `${controller}\u0000${tunnelId}`;
  const fail = (code: WebTunnelErrorCode, message: string): never => { throw new WebTunnelError(code, message); };
  const grantOf = (controller: string, tunnelId: string) => tunnelGrants.get(tunnelKey(controller, tunnelId));
  const live = (grant: Grant | undefined) => !!grant && grants.get(grant.id) === grant;

  const streams = createTunnelStreams({
    label: 'web-tunnel',
    maxPerController: WEB_TUNNEL_MAX_CONNECTIONS_PER_CONTROLLER,
    maxTotal: WEB_TUNNEL_MAX_CONNECTIONS_TOTAL,
    maxChunkBytes: WEB_TUNNEL_MAX_CHUNK_BYTES,
    bufferBytes: WEB_TUNNEL_BUFFER_BYTES,
    readWaitMs: WEB_TUNNEL_READ_WAIT_MS,
    idleMs: WEB_TUNNEL_STREAM_IDLE_MS,
    allowed: (controller, tunnelId) => live(grantOf(controller, tunnelId)),
    error: (kind, message) => new WebTunnelError(`WEB_TUNNEL_${kind}`, message),
    pace: async (controller, bytes) => {
      if (ports.relayed(controller)) await relayRate.take(controller, bytes);
    },
    onClosed: (controller, tunnelId) => { tunnelGrants.delete(tunnelKey(controller, tunnelId)); },
    now,
    log: ports.log,
  });

  function endGrant(grant: Grant, reason: string): void {
    if (grants.get(grant.id) !== grant) return;
    grants.delete(grant.id);
    streams.closeWhere((controller, tunnelId) => grantOf(controller, tunnelId) === grant, reason);
    ports.log.info(`web-tunnel port ended for ${grant.controller.slice(0, 8)} (${reason}); ${grants.size} left`);
    if (!grants.size && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  function endWhere(matches: (entry: { controller: string; sessionId: string }) => boolean, reason: string): void {
    for (const entry of pending) if (matches(entry)) entry.cancelled = true;
    for (const grant of [...grants.values()]) if (matches(grant)) endGrant(grant, reason);
  }

  async function assertTask(sessionId: string, preview: boolean): Promise<void> {
    const task = await ports.task(sessionId);
    if (!task?.open) fail('WEB_TUNNEL_TASK_UNAVAILABLE', 'the task is not open');
    if (task!.runsElsewhere && !preview) fail('WEB_TUNNEL_RUNS_ELSEWHERE', 'the task runs on another host');
  }

  function assertPort(port: number): void {
    if (ports.ownPort(port)) fail('WEB_TUNNEL_PORT_BLOCKED', 'the port belongs to Cindy');
  }

  async function assertGrant(grant: Grant): Promise<void> {
    await assertTask(grant.sessionId, grant.preview);
    if (grant.preview && !ports.preview?.(grant.sessionId, grant)) fail('WEB_TUNNEL_CLOSED', 'the plugin no longer offers this page');
    assertPort(grant.port);
  }

  async function sweep(): Promise<void> {
    const at = now();
    for (const grant of [...grants.values()]) {
      if (at - grant.lastUsed > WEB_TUNNEL_IDLE_MS) {
        endGrant(grant, 'idle');
        continue;
      }
      try {
        await assertGrant(grant);
      } catch (error) {
        endGrant(grant, error instanceof WebTunnelError ? 'access-ended' : 'check-failed');
      }
    }
  }

  function ensureSweep(): void {
    if (sweepTimer) return;
    sweepTimer = setInterval(() => { void sweep(); }, SWEEP_MS);
    (sweepTimer as { unref?: () => void }).unref?.();
  }

  async function connect(address: WebTunnelAddress, events: TunnelConnectionEvents): Promise<TunnelConnection> {
    const hosts: LoopbackAddress[] = address.host === 'localhost' ? ['127.0.0.1', '::1'] : ['127.0.0.1'];
    for (const host of hosts) {
      try {
        return await ports.connect(host, address.port, events);
      } catch {
        continue;
      }
    }
    return fail('WEB_TUNNEL_UNREACHABLE', 'nothing answers on that port');
  }

  function makeRoom(controller: string): void {
    const own = [...grants.values()].filter((grant) => grant.controller === controller);
    if (own.length < WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER) return;
    const busy = new Set(tunnelGrants.values());
    const spare = own.filter((grant) => !busy.has(grant)).sort((a, b) => a.lastUsed - b.lastUsed)[0];
    if (!spare) fail('WEB_TUNNEL_LIMIT', `at most ${WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER} ports per device`);
    endGrant(spare!, 'replaced');
  }

  async function authorize(controller: string, sessionId: string, address: WebTunnelAddress, preview: boolean): Promise<WebTunnelAuthorizeReply> {
    const entry: PendingAuthorization = { controller, sessionId, cancelled: false };
    pending.add(entry);
    try {
      await assertTask(sessionId, preview);
      if (preview && !ports.preview?.(sessionId, address)) fail('WEB_TUNNEL_CLOSED', 'the plugin no longer offers this page');
      if (!preview && !(await ports.mentions(sessionId, address))) fail('WEB_TUNNEL_NOT_IN_TASK', 'the task never showed this address');
      assertPort(address.port);
      const probe = await connect(address, { data() {}, end() {} });
      probe.destroy();
      if (entry.cancelled) fail('WEB_TUNNEL_CLOSED', 'access ended');
      const registration = preview ? ports.preview?.(sessionId, address) : null;
      if (preview && !registration) fail('WEB_TUNNEL_CLOSED', 'the plugin no longer offers this page');
      const known = [...grants.values()].find((grant) => grant.controller === controller && grant.sessionId === sessionId
        && grant.host === address.host && grant.port === address.port && grant.preview === preview);
      const linked = registration ? { linkedOrigins: [...registration.linkedOrigins] } : {};
      if (known) {
        known.lastUsed = now();
        return { grantId: known.id, ...linked };
      }
      makeRoom(controller);
      const grant: Grant = {
        ...address, id: randomBytes(18).toString('base64url'), controller, sessionId, lastUsed: now(), preview,
      };
      grants.set(grant.id, grant);
      ensureSweep();
      ports.log.info(`web-tunnel port allowed for ${controller.slice(0, 8)}; ${grants.size} open`);
      return { grantId: grant.id, ...linked };
    } finally {
      pending.delete(entry);
    }
  }

  function requireGrant(controller: string, grantId: string): Grant {
    const grant = grants.get(grantId);
    return grant?.controller === controller ? grant : fail('WEB_TUNNEL_CLOSED', 'the port is no longer open');
  }

  async function open(controller: string, grantId: string, tunnelId: string): Promise<SshTunnelOpenReply> {
    const grant = requireGrant(controller, grantId);
    try {
      await assertGrant(grant);
    } catch (error) {
      endGrant(grant, 'access-ended');
      throw error;
    }
    requireGrant(controller, grantId);
    await streams.open(controller, tunnelId, (events) => {
      tunnelGrants.set(tunnelKey(controller, tunnelId), grant);
      return connect(grant, events);
    });
    grant.lastUsed = now();
    return { tunnelId };
  }

  function touch(controller: string, tunnelId: string): void {
    const grant = grantOf(controller, tunnelId);
    if (grant) grant.lastUsed = now();
  }

  return {
    async handle(controller: string, raw: unknown): Promise<WebTunnelReply> {
      const request = parseWebTunnelRequest(raw);
      if (!request) return fail('WEB_TUNNEL_INVALID', 'invalid request');
      switch (request.action) {
        case 'authorize': return authorize(controller, request.sessionId, { host: request.host, port: request.port }, request.pluginPreview === true);
        case 'open': return open(controller, request.grantId, request.tunnelId);
        case 'read': {
          const reply = await streams.read(controller, request.tunnelId, request.offset);
          if (reply.data) touch(controller, request.tunnelId);
          return reply;
        }
        case 'write':
          touch(controller, request.tunnelId);
          return streams.write(controller, request.tunnelId, request.seq, request.data);
        case 'close':
          streams.close(controller, request.tunnelId);
          return { closed: true };
        case 'release': {
          const grant = grants.get(request.grantId);
          if (grant?.controller === controller) endGrant(grant, 'released');
          return { released: true };
        }
      }
    },
    sessionEnded(sessionId: string): void {
      endWhere((entry) => entry.sessionId === sessionId, 'task-ended');
    },
    controllerGone(controller: string): void {
      endWhere((entry) => entry.controller === controller, 'controller-gone');
      relayRate.forget(controller);
    },
    closeAll(): void {
      endWhere(() => true, 'stopped');
    },
    openCount: () => streams.openCount(),
    portCount: () => grants.size,
  };
}
