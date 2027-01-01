import {
  SSH_TUNNEL_MAX_CHUNK_BYTES,
  SSH_TUNNEL_MAX_PER_CONTROLLER,
  SSH_TUNNEL_READ_WAIT_MS,
  parseSshTunnelRequest,
  type SshTunnelCloseReply,
  type SshTunnelErrorCode,
  type SshTunnelOpenReply,
  type SshTunnelReadReply,
  type SshTunnelWriteReply,
} from '@cindy/device-link';
import {
  createTunnelStreams,
  type TunnelConnection,
  type TunnelConnectionEvents,
} from '../loopback-tunnel/tunnelStreams.js';

export const SSH_TUNNEL_MAX_TOTAL = 16;
export const SSH_TUNNEL_BUFFER_BYTES = 1024 * 1024;
export const SSH_TUNNEL_IDLE_MS = 2 * 60_000;

export type SshTunnelConnection = TunnelConnection;
export type SshTunnelConnectionEvents = TunnelConnectionEvents;

export type SshTunnelConnect = (port: number, events: SshTunnelConnectionEvents) => Promise<SshTunnelConnection>;

export interface SshTunnelAccess {
  tunnelPort(controller: string): Promise<number | null>;
  tunnelAllowed(controller: string): boolean;
  subscribe(listener: () => void): () => void;
}

export interface SshTunnelTargetPorts {
  access: SshTunnelAccess;
  connect: SshTunnelConnect;
  now?(): number;
  log: { info(message: string): void; warn(message: string): void };
}

export class SshTunnelError extends Error {
  constructor(readonly code: SshTunnelErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = 'SshTunnelError';
  }
}

export type SshTunnelReply = SshTunnelOpenReply | SshTunnelWriteReply | SshTunnelReadReply | SshTunnelCloseReply;
export type SshTunnelTarget = ReturnType<typeof createSshTunnelTarget>;

export function createSshTunnelTarget(ports: SshTunnelTargetPorts) {
  const streams = createTunnelStreams({
    label: 'ssh-tunnel',
    maxPerController: SSH_TUNNEL_MAX_PER_CONTROLLER,
    maxTotal: SSH_TUNNEL_MAX_TOTAL,
    maxChunkBytes: SSH_TUNNEL_MAX_CHUNK_BYTES,
    bufferBytes: SSH_TUNNEL_BUFFER_BYTES,
    readWaitMs: SSH_TUNNEL_READ_WAIT_MS,
    idleMs: SSH_TUNNEL_IDLE_MS,
    allowed: (controller) => ports.access.tunnelAllowed(controller),
    error: (kind, message) => new SshTunnelError(`SSH_TUNNEL_${kind}`, message),
    now: () => ports.now?.() ?? Date.now(),
    log: ports.log,
  });

  async function connect(controller: string, events: SshTunnelConnectionEvents): Promise<SshTunnelConnection> {
    const port = await ports.access.tunnelPort(controller).catch(() => null);
    if (port === null) throw new SshTunnelError('SSH_TUNNEL_UNAVAILABLE', 'SSH access is not available to this device');
    try {
      return await ports.connect(port, events);
    } catch {
      throw new SshTunnelError('SSH_TUNNEL_UNAVAILABLE', 'the SSH server on this computer did not accept the connection');
    }
  }

  const unsubscribe = ports.access.subscribe(() => streams.revalidate());

  return {
    async handle(controller: string, raw: unknown): Promise<SshTunnelReply> {
      const request = parseSshTunnelRequest(raw);
      if (!request) throw new SshTunnelError('SSH_TUNNEL_INVALID', 'invalid request');
      switch (request.action) {
        case 'open':
          await streams.open(controller, request.tunnelId, (events) => connect(controller, events));
          return { tunnelId: request.tunnelId };
        case 'read': return streams.read(controller, request.tunnelId, request.offset);
        case 'write': return streams.write(controller, request.tunnelId, request.seq, request.data);
        case 'close':
          streams.close(controller, request.tunnelId);
          return { closed: true };
      }
    },
    revalidate: () => streams.revalidate(),
    controllerGone(controller: string): void {
      streams.closeWhere((owner) => owner === controller, 'controller-gone');
    },
    closeAll(): void {
      streams.closeWhere(() => true, 'stopped');
    },
    openCount: (controller?: string) => streams.openCount(controller),
    dispose(): void {
      unsubscribe();
      streams.closeWhere(() => true, 'stopped');
    },
  };
}
