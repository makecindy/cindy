import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SSH_TUNNEL_MAX_CHUNK_BYTES, SSH_TUNNEL_MAX_PER_CONTROLLER, SSH_TUNNEL_READ_WAIT_MS } from '@cindy/device-link';
import {
  SSH_TUNNEL_BUFFER_BYTES,
  SSH_TUNNEL_IDLE_MS,
  SSH_TUNNEL_MAX_TOTAL,
  createSshTunnelTarget,
  type SshTunnelConnectionEvents,
  type SshTunnelTarget,
} from '../sshTunnelTarget.js';

const LAPTOP = 'laptop-fedcba9876543210';
const STUDIO = 'studio-0011223344556677';
const SSHD_PORT = 2222;
const id = (n: number) => `tunnel_${String(n).padStart(16, '0')}`;
const b64 = (text: string) => Buffer.from(text).toString('base64');
const text = (data: string) => Buffer.from(data, 'base64').toString();

interface FakeConnection {
  port: number;
  events: SshTunnelConnectionEvents;
  written: string[];
  paused: number;
  resumed: number;
  destroyed: boolean;
  failWrites: boolean;
}

let allowed: Set<string>;
let connections: FakeConnection[];
let refuseConnect: boolean;
let listeners: Array<() => void>;
let tunnels: SshTunnelTarget;

function make(): SshTunnelTarget {
  return createSshTunnelTarget({
    access: {
      tunnelPort: async (controller) => (allowed.has(controller) ? SSHD_PORT : null),
      tunnelAllowed: (controller) => allowed.has(controller),
      subscribe: (listener) => {
        listeners.push(listener);
        return () => { listeners = listeners.filter((entry) => entry !== listener); };
      },
    },
    connect: async (port, events) => {
      if (refuseConnect) throw new Error('ECONNREFUSED');
      const connection: FakeConnection = { port, events, written: [], paused: 0, resumed: 0, destroyed: false, failWrites: false };
      connections.push(connection);
      return {
        write: async (data) => {
          if (connection.failWrites) throw new Error('EPIPE');
          connection.written.push(Buffer.from(data).toString());
        },
        pause: () => { connection.paused += 1; },
        resume: () => { connection.resumed += 1; },
        destroy: () => { connection.destroyed = true; },
      };
    },
    log: { info() {}, warn() {} },
  });
}

const call = (controller: string, request: unknown) => tunnels.handle(controller, request);
const open = (n: number, controller = LAPTOP) => call(controller, { action: 'open', tunnelId: id(n) });
const read = (offset: number, n = 1, controller = LAPTOP) => call(controller, { action: 'read', tunnelId: id(n), offset });
const write = (seq: number, data: string, n = 1) => call(LAPTOP, { action: 'write', tunnelId: id(n), seq, data: b64(data) });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  allowed = new Set([LAPTOP, STUDIO]);
  connections = [];
  refuseConnect = false;
  listeners = [];
  tunnels = make();
});

afterEach(() => {
  tunnels.dispose();
  vi.useRealTimers();
});

describe('SSH tunnel target: who may open a tunnel and where it goes', () => {
  it('connects an allowed device only to this computer\'s sshd port, whatever else the request carries', async () => {
    await expect(call(LAPTOP, { action: 'open', tunnelId: id(1), host: '10.0.0.9', port: 25 })).resolves.toEqual({ tunnelId: id(1) });
    expect(connections.map((connection) => connection.port)).toEqual([SSHD_PORT]);
    await expect(open(1)).resolves.toEqual({ tunnelId: id(1) });
    expect(connections).toHaveLength(1);
  });

  it('refuses a device SSH access does not cover, a refused sshd connection and malformed requests', async () => {
    allowed.delete(LAPTOP);
    await expect(open(1)).rejects.toThrow('[SSH_TUNNEL_UNAVAILABLE]');
    expect(connections).toEqual([]);
    allowed.add(LAPTOP);
    refuseConnect = true;
    await expect(open(1)).rejects.toThrow('[SSH_TUNNEL_UNAVAILABLE]');
    expect(tunnels.openCount()).toBe(0);
    await expect(call(LAPTOP, { action: 'open', tunnelId: 'x' })).rejects.toThrow('[SSH_TUNNEL_INVALID]');
    await expect(read(0, 9)).rejects.toThrow('[SSH_TUNNEL_CLOSED]');
  });

  it('keeps each device to its own tunnels and caps them per device and in total', async () => {
    for (let n = 0; n < SSH_TUNNEL_MAX_PER_CONTROLLER; n += 1) await open(n);
    await expect(open(99)).rejects.toThrow('[SSH_TUNNEL_LIMIT]');
    await expect(read(0, 0, STUDIO)).rejects.toThrow('[SSH_TUNNEL_CLOSED]');
    const others = Array.from({ length: SSH_TUNNEL_MAX_TOTAL - SSH_TUNNEL_MAX_PER_CONTROLLER }, (_, n) => `device-${String(n).padStart(16, '0')}`);
    for (const device of others) {
      allowed.add(device);
      await open(1, device);
    }
    allowed.add('late-0123456789abcdef');
    await expect(open(1, 'late-0123456789abcdef')).rejects.toThrow('[SSH_TUNNEL_LIMIT]');
    await call(LAPTOP, { action: 'close', tunnelId: id(0) });
    await expect(open(1, 'late-0123456789abcdef')).resolves.toEqual({ tunnelId: id(1) });
  });
});

describe('SSH tunnel target: the byte streams', () => {
  it('writes upstream strictly in sequence, answers a replayed write without writing twice and closes on a gap', async () => {
    await open(1);
    await expect(write(0, 'SSH-2.0-client\r\n')).resolves.toEqual({ seq: 0 });
    await expect(write(1, 'kex')).resolves.toEqual({ seq: 1 });
    await expect(write(1, 'kex')).resolves.toEqual({ seq: 1 });
    expect(connections[0]!.written).toEqual(['SSH-2.0-client\r\n', 'kex']);
    await expect(write(3, 'late')).rejects.toThrow('[SSH_TUNNEL_INVALID]');
    expect(connections[0]!.destroyed).toBe(true);
    await expect(read(0)).rejects.toThrow('[SSH_TUNNEL_CLOSED]');
  });

  it('serves downstream bytes by offset, re-serves an unacknowledged offset and drops bytes once the next read acknowledges them', async () => {
    await open(1);
    connections[0]!.events.data(Buffer.from('SSH-2.0-OpenSSH\r\n'));
    const first = await read(0) as { offset: number; data: string; eof: boolean };
    expect({ ...first, data: text(first.data) }).toEqual({ offset: 0, data: 'SSH-2.0-OpenSSH\r\n', eof: false });
    await expect(read(0)).resolves.toEqual(first);
    const next = read(17);
    connections[0]!.events.data(Buffer.from('more'));
    const second = await next as { data: string };
    expect(text(second.data)).toBe('more');
    await expect(read(0)).rejects.toThrow('[SSH_TUNNEL_INVALID]');
    expect(connections[0]!.destroyed).toBe(true);
  });

  it('long-polls for up to the read wait, then answers empty so the controller polls again', async () => {
    await open(1);
    const pending = read(0);
    await vi.advanceTimersByTimeAsync(SSH_TUNNEL_READ_WAIT_MS - 1);
    let settled = false;
    void pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ offset: 0, data: '', eof: false });
  });

  it('reports the end of the sshd stream only after the last bytes were served', async () => {
    await open(1);
    connections[0]!.events.data(Buffer.from('bye'));
    connections[0]!.events.end();
    const last = await read(0) as { data: string; eof: boolean };
    expect({ data: text(last.data), eof: last.eof }).toEqual({ data: 'bye', eof: true });
    await expect(read(3)).resolves.toEqual({ offset: 3, data: '', eof: true });
  });

  it('pauses sshd while 1 MiB waits unread, serves it in 32 KiB chunks and resumes once reads drain half of it', async () => {
    await open(1);
    const connection = connections[0]!;
    const block = Buffer.alloc(64 * 1024, 7);
    for (let sent = 0; sent < SSH_TUNNEL_BUFFER_BYTES; sent += block.length) connection.events.data(block);
    expect(connection.paused).toBe(1);
    let offset = 0;
    while (connection.resumed === 0) {
      const reply = await read(offset) as { data: string };
      const bytes = Buffer.from(reply.data, 'base64').length;
      expect(bytes).toBe(SSH_TUNNEL_MAX_CHUNK_BYTES);
      offset += bytes;
    }
    expect(offset).toBeGreaterThanOrEqual(SSH_TUNNEL_BUFFER_BYTES / 2);
    expect(offset).toBeLessThanOrEqual(SSH_TUNNEL_BUFFER_BYTES / 2 + SSH_TUNNEL_MAX_CHUNK_BYTES);
  });

  it('closes the tunnel when sshd stops taking writes', async () => {
    await open(1);
    connections[0]!.failWrites = true;
    await expect(write(0, 'x')).rejects.toThrow('[SSH_TUNNEL_CLOSED]');
    expect(tunnels.openCount()).toBe(0);
  });
});

describe('SSH tunnel target: cleanup', () => {
  it('closes a tunnel nobody read or wrote for two minutes', async () => {
    await open(1);
    await open(2);
    for (let elapsed = 0; elapsed < SSH_TUNNEL_IDLE_MS; elapsed += 30_000) {
      await vi.advanceTimersByTimeAsync(30_000);
      await write(elapsed / 30_000, 'k', 2);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(connections[0]!.destroyed).toBe(true);
    expect(connections[1]!.destroyed).toBe(false);
    expect(tunnels.openCount()).toBe(1);
  });

  it('closes a device\'s tunnels when its link goes, when SSH access stops covering it and when everything stops', async () => {
    await open(1);
    await open(1, STUDIO);
    const waiting = read(0, 1, STUDIO);
    tunnels.controllerGone(LAPTOP);
    expect(connections[0]!.destroyed).toBe(true);
    expect(tunnels.openCount()).toBe(1);
    allowed.delete(STUDIO);
    for (const listener of listeners) listener();
    await expect(waiting).rejects.toThrow('[SSH_TUNNEL_CLOSED]');
    expect(tunnels.openCount()).toBe(0);
    allowed.add(STUDIO);
    await open(2, STUDIO);
    allowed.delete(STUDIO);
    await expect(read(0, 2, STUDIO)).rejects.toThrow('[SSH_TUNNEL_UNAVAILABLE]');
    allowed.add(STUDIO);
    await open(3, STUDIO);
    tunnels.closeAll();
    expect(tunnels.openCount()).toBe(0);
    expect(connections.every((connection) => connection.destroyed)).toBe(true);
  });

  it('answers close for an unknown tunnel so a repeated close is harmless', async () => {
    await expect(call(LAPTOP, { action: 'close', tunnelId: id(5) })).resolves.toEqual({ closed: true });
  });
});
