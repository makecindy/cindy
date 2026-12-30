import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WEB_TUNNEL_IDLE_MS,
  WEB_TUNNEL_MAX_CHUNK_BYTES,
  WEB_TUNNEL_MAX_CONNECTIONS_PER_CONTROLLER,
  WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER,
  webTunnelErrorCode,
} from '@cindy/device-link';
import type { TunnelConnectionEvents } from '../tunnelStreams.js';
import {
  WEB_TUNNEL_MAX_CONNECTIONS_TOTAL,
  WEB_TUNNEL_RELAY_BYTES_PER_SECOND,
  createWebTunnelTarget,
  type WebTunnelTarget,
  type WebTunnelTask,
} from '../webTunnelTarget.js';

const LAPTOP = 'laptop-fedcba9876543210';
const STUDIO = 'studio-0011223344556677';
const TASK = 'task-1';
const id = (n: number) => `tunnel_${String(n).padStart(16, '0')}`;
const b64 = (text: string) => Buffer.from(text).toString('base64');

interface FakeConnection { host: string; port: number; events: TunnelConnectionEvents; destroyed: boolean }

let tasks: Map<string, WebTunnelTask>;
let shown: Set<string>;
let own: Set<number>;
let listening: Set<string>;
let relayed: boolean;
let previewed: Map<string, string[]>;
let connections: FakeConnection[];
let beforeMentions: () => void;
let duringConnect: () => void;
let target: WebTunnelTarget;

beforeEach(() => {
  vi.useFakeTimers();
  tasks = new Map([[TASK, { open: true, runsElsewhere: false }]]);
  shown = new Set(['localhost:5173', '127.0.0.1:5173', 'localhost:18800']);
  own = new Set();
  listening = new Set(['127.0.0.1:5173', '127.0.0.1:18800']);
  relayed = false;
  previewed = new Map();
  connections = [];
  beforeMentions = () => undefined;
  duringConnect = () => undefined;
  target = createWebTunnelTarget({
    task: async (sessionId) => tasks.get(sessionId) ?? null,
    mentions: async (_sessionId, address) => {
      beforeMentions();
      return shown.has(`${address.host}:${address.port}`);
    },
    preview: (_sessionId, address) => {
      const linkedOrigins = previewed.get(`${address.host}:${address.port}`);
      return linkedOrigins ? { linkedOrigins } : null;
    },
    ownPort: (port) => own.has(port),
    relayed: () => relayed,
    connect: async (host, port, events) => {
      if (!listening.has(`${host}:${port}`)) throw new Error('ECONNREFUSED');
      const connection: FakeConnection = { host, port, events, destroyed: false };
      connections.push(connection);
      duringConnect();
      return { write: async () => undefined, pause() {}, resume() {}, destroy: () => { connection.destroyed = true; } };
    },
    log: { info() {}, warn() {} },
  });
});

afterEach(() => {
  target.closeAll();
  vi.useRealTimers();
});

const authorize = async (port = 5173, controller = LAPTOP, host = 'localhost', sessionId = TASK) =>
  ((await target.handle(controller, { action: 'authorize', sessionId, host, port })) as { grantId: string }).grantId;
const open = (grantId: string, n = 1, controller = LAPTOP) => target.handle(controller, { action: 'open', grantId, tunnelId: id(n) });
const read = (offset: number, n = 1, controller = LAPTOP) => target.handle(controller, { action: 'read', tunnelId: id(n), offset });
const code = (work: Promise<unknown>) => work.then(() => 'ok', (error: Error) => webTunnelErrorCode(error.message));

describe('web tunnel access', () => {
  it('opens a port only for an open task that showed the address', async () => {
    const grantId = await authorize();
    await expect(open(grantId)).resolves.toEqual({ tunnelId: id(1) });
    expect(connections.at(-1)).toMatchObject({ host: '127.0.0.1', port: 5173 });
    expect(await code(authorize(5174))).toBe('WEB_TUNNEL_NOT_IN_TASK');
    expect(await code(authorize(5173, LAPTOP, 'localhost', 'missing'))).toBe('WEB_TUNNEL_TASK_UNAVAILABLE');
    tasks.set('closed', { open: false, runsElsewhere: false });
    expect(await code(authorize(5173, LAPTOP, 'localhost', 'closed'))).toBe('WEB_TUNNEL_TASK_UNAVAILABLE');
    tasks.set('ssh', { open: true, runsElsewhere: true });
    expect(await code(authorize(5173, LAPTOP, 'localhost', 'ssh'))).toBe('WEB_TUNNEL_RUNS_ELSEWHERE');
    expect(await code(authorize(5173, LAPTOP, '192.0.2.10'))).toBe('WEB_TUNNEL_INVALID');
  });

  it('keeps task and plugin grants independent at the same address', async () => {
    const taskGrant = await authorize();
    await open(taskGrant, 1);
    previewed.set('localhost:5173', []);
    const previewGrant = await target.handle(LAPTOP, {
      action: 'authorize', sessionId: TASK, host: 'localhost', port: 5173, pluginPreview: true,
    }) as { grantId: string };
    expect(previewGrant).toEqual({ grantId: expect.any(String), linkedOrigins: [] });
    expect(previewGrant.grantId).not.toBe(taskGrant);
    expect(await authorize()).toBe(taskGrant);
    await open(previewGrant.grantId, 2);
    previewed.clear();
    expect(await code(open(previewGrant.grantId, 3))).toBe('WEB_TUNNEL_CLOSED');
    expect(await code(open(taskGrant, 4))).toBe('ok');
  });

  it('opens an address a plugin is previewing, also for a task on another host, until the plugin withdraws it', async () => {
    listening.add('127.0.0.1:8792');
    tasks.set('ssh', { open: true, runsElsewhere: true });
    const request = { action: 'authorize', sessionId: 'ssh', host: 'localhost', port: 8792 };
    expect(await code(target.handle(LAPTOP, request))).toBe('WEB_TUNNEL_RUNS_ELSEWHERE');
    previewed.set('localhost:8792', ['http://127.0.0.1:8793']);
    const reply = await target.handle(LAPTOP, { ...request, pluginPreview: true }) as { grantId: string };
    expect(reply).toEqual({ grantId: expect.any(String), linkedOrigins: ['http://127.0.0.1:8793'] });
    await expect(open(reply.grantId)).resolves.toEqual({ tunnelId: id(1) });
    previewed.clear();
    expect(await code(open(reply.grantId, 2))).toBe('WEB_TUNNEL_CLOSED');
    expect(connections.at(-1)!.destroyed).toBe(true);
    previewed.set('localhost:18800', []);
    own.add(18800);
    expect(await code(target.handle(LAPTOP, { ...request, port: 18800, sessionId: TASK, pluginPreview: true }))).toBe('WEB_TUNNEL_PORT_BLOCKED');
  });

  it('refuses ports that belong to Cindy, also when Cindy takes the port later', async () => {
    own.add(18800);
    expect(await code(authorize(18800))).toBe('WEB_TUNNEL_PORT_BLOCKED');
    const grantId = await authorize();
    own.add(5173);
    expect(await code(open(grantId))).toBe('WEB_TUNNEL_PORT_BLOCKED');
    expect(target.portCount()).toBe(0);
  });

  it('reaches a server on ::1 only through localhost, and reports a silent port', async () => {
    listening = new Set(['::1:5173']);
    await open(await authorize());
    expect(connections.at(-1)?.host).toBe('::1');
    expect(await code(authorize(5173, LAPTOP, '127.0.0.1'))).toBe('WEB_TUNNEL_UNREACHABLE');
  });

  it('keeps one device from using the port or connection of another', async () => {
    const grantId = await authorize();
    await open(grantId);
    expect(await code(open(grantId, 2, STUDIO))).toBe('WEB_TUNNEL_CLOSED');
    expect(await code(read(0, 1, STUDIO))).toBe('WEB_TUNNEL_CLOSED');
    await target.handle(STUDIO, { action: 'release', grantId });
    expect(target.portCount()).toBe(1);
  });

  it('returns the same grant for the same task address', async () => {
    const first = await authorize();
    expect(await authorize()).toBe(first);
    expect(await authorize(5173, LAPTOP, '127.0.0.1')).not.toBe(first);
    expect(await authorize(5173, STUDIO)).not.toBe(first);
  });
});

describe('web tunnel teardown', () => {
  it.each<[string, () => unknown]>([
    ['the task closes', () => target.sessionEnded(TASK)],
    ['the device leaves or is revoked', () => target.controllerGone(LAPTOP)],
    ['remote control stops', () => target.closeAll()],
  ])('closes ports and connections when %s', async (_name, end) => {
    const grantId = await authorize();
    await open(grantId);
    end();
    expect(connections.at(-1)?.destroyed).toBe(true);
    expect([target.portCount(), target.openCount()]).toEqual([0, 0]);
    expect(await code(open(grantId, 2))).toBe('WEB_TUNNEL_CLOSED');
    expect(await code(read(0))).toBe('WEB_TUNNEL_CLOSED');
  });

  it('releases a port on request and closes its connections', async () => {
    const grantId = await authorize();
    await open(grantId);
    await expect(target.handle(LAPTOP, { action: 'release', grantId })).resolves.toEqual({ released: true });
    expect(connections.at(-1)?.destroyed).toBe(true);
    expect(target.portCount()).toBe(0);
  });

  it.each<[string, () => void]>([
    ['the device is revoked', () => target.controllerGone(LAPTOP)],
    ['the task closes', () => target.sessionEnded(TASK)],
  ])('grants nothing when %s while access is being checked', async (_name, end) => {
    beforeMentions = end;
    expect(await code(authorize())).toBe('WEB_TUNNEL_CLOSED');
    expect(target.portCount()).toBe(0);
  });

  it('drops a connection that finishes after the device was revoked', async () => {
    const grantId = await authorize();
    duringConnect = () => target.controllerGone(LAPTOP);
    expect(await code(open(grantId))).toBe('WEB_TUNNEL_CLOSED');
    expect(connections.at(-1)?.destroyed).toBe(true);
    expect([target.portCount(), target.openCount()]).toEqual([0, 0]);
  });

  it('notices a closed task in the background and ends unused ports after 30 minutes', async () => {
    await open(await authorize());
    tasks.set(TASK, { open: false, runsElsewhere: false });
    await vi.advanceTimersByTimeAsync(31_000);
    expect(target.portCount()).toBe(0);
    tasks.set(TASK, { open: true, runsElsewhere: false });
    await authorize();
    await vi.advanceTimersByTimeAsync(WEB_TUNNEL_IDLE_MS - 60_000);
    expect(target.portCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(target.portCount()).toBe(0);
  });
});

describe('web tunnel limits', () => {
  it('replaces the oldest unused port and refuses one more while all are in use', async () => {
    const ports = Array.from({ length: WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER + 1 }, (_, index) => 6000 + index);
    for (const port of ports) {
      shown.add(`localhost:${port}`);
      listening.add(`127.0.0.1:${port}`);
    }
    const grants: string[] = [];
    for (const port of ports.slice(0, -1)) {
      grants.push(await authorize(port));
      await vi.advanceTimersByTimeAsync(10);
    }
    for (const [index, grantId] of grants.entries()) await open(grantId, index);
    expect(await code(authorize(ports.at(-1)))).toBe('WEB_TUNNEL_LIMIT');
    await target.handle(LAPTOP, { action: 'close', tunnelId: id(1) });
    await authorize(ports.at(-1));
    expect(target.portCount()).toBe(WEB_TUNNEL_MAX_PORTS_PER_CONTROLLER);
    expect(await code(open(grants[1]!, 9))).toBe('WEB_TUNNEL_CLOSED');
  });

  it('caps connections per device and on the whole computer', async () => {
    let n = 0;
    for (const controller of ['a', 'b']) {
      const grantId = await authorize(5173, controller);
      for (let i = 0; i < WEB_TUNNEL_MAX_CONNECTIONS_PER_CONTROLLER; i += 1) await open(grantId, n++, controller);
      expect(await code(open(grantId, n++, controller))).toBe('WEB_TUNNEL_LIMIT');
    }
    expect(target.openCount()).toBe(WEB_TUNNEL_MAX_CONNECTIONS_TOTAL);
    expect(await code(open(await authorize(5173, 'c'), n++, 'c'))).toBe('WEB_TUNNEL_LIMIT');
  });

  it.each([[true, 1_000], [false, 0]])('paces relayed traffic (relayed: %s)', async (viaRelay, expectedMs) => {
    relayed = viaRelay;
    await open(await authorize());
    const total = WEB_TUNNEL_RELAY_BYTES_PER_SECOND + 256 * 1024;
    const startedAt = Date.now();
    let offset = 0;
    const done = (async () => {
      while (offset < total) {
        connections.at(-1)!.events.data(Buffer.alloc(WEB_TUNNEL_MAX_CHUNK_BYTES));
        const reply = await read(offset) as { data: string };
        offset += Buffer.from(reply.data, 'base64').length;
      }
      return Date.now() - startedAt;
    })();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(Math.abs(await done - expectedMs)).toBeLessThanOrEqual(50);
  });

  it('acknowledges a repeated write once and rejects a gap', async () => {
    await open(await authorize());
    const write = (seq: number) => target.handle(LAPTOP, { action: 'write', tunnelId: id(1), seq, data: b64('GET') });
    await expect(write(0)).resolves.toEqual({ seq: 0 });
    await expect(write(0)).resolves.toEqual({ seq: 0 });
    expect(await code(write(2))).toBe('WEB_TUNNEL_INVALID');
    expect(target.openCount()).toBe(0);
  });
});
