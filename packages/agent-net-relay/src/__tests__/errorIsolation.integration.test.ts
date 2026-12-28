import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createSocket, type Socket as UdpSocket } from 'node:dgram';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { connect, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { API } from '@cindy/agent-net-protocol';
import { createPrivateNetwork } from '../bootstrap.js';
import { AgentNetClient, authorization, type AgentNetUplink } from '../client.js';
import { generateIdentity } from '../identity.js';
import { encodeUdpRegister, verifyUdpRegisterAck } from '../udpRelay.js';

const cleanups: Array<() => Promise<unknown> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function startRelay(clustered = false) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'cindy-agent-net-isolation-'));
  cleanups.push(() => rm(dataDir, { recursive: true, force: true }));
  const owner = generateIdentity('owner'), { bootstrap } = createPrivateNetwork('Private network', owner);
  const child = spawn(process.execPath, ['--import', 'tsx', fileURLToPath(new URL('./helpers/isolationProcess.ts', import.meta.url))], {
    cwd: fileURLToPath(new URL('../..', import.meta.url)),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ISOLATION_PROCESS_OPTIONS: JSON.stringify(clustered
      ? { clustered, dataDir, mediaDir: path.join(dataDir, 'media'), mode: 'official' } : { clustered, dataDir, bootstrap }) },
  });
  const lines: string[] = [], waiting = new Set<() => void>();
  const wake = () => { for (const resolve of waiting) resolve(); waiting.clear(); };
  let stderr = '', closed = false;
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  createInterface({ input: child.stdout }).on('line', line => { lines.push(line); wake(); });
  const ended = once(child, 'close').then(() => { closed = true; wake(); });
  cleanups.push(async () => { child.kill('SIGKILL'); await ended; });
  const line = async (prefix: string): Promise<string> => {
    for (;;) {
      const index = lines.findIndex(value => value.startsWith(prefix));
      if (index >= 0) return lines.splice(index, 1)[0];
      if (closed) throw new Error('relay process ended with ' + child.exitCode + ': ' + stderr);
      await new Promise<void>(resolve => { waiting.add(resolve); });
    }
  };
  const [, udpPort, url] = (await line('ready ')).split(' ');
  return {
    url, udpPort: Number(udpPort), child, line,
    warnings: () => lines.filter(value => value.startsWith('warn ')).map(value => JSON.parse(value.slice('warn '.length)) as unknown),
    credential: () => authorization(owner, bootstrap.ownerCertificate, 'GET', API + '/ws'),
    async command(value: string) { child.stdin.write(value + '\n'); await line('done ' + value.split(' ')[0]); },
    async device() {
      const uplink = await new AgentNetClient(url, owner, bootstrap.ownerCertificate, bootstrap.rootPublicKey).connect();
      cleanups.push(() => uplink.close());
      return uplink;
    },
    async expectRunning() {
      const health = await fetch(url + '/health').catch(async (cause: unknown) => { await ended; throw new Error('relay process ended with ' + child.exitCode + ': ' + stderr, { cause }); });
      expect(health.status).toBe(200);
      expect(child.exitCode).toBeNull();
    },
  };
}
type Relay = Awaited<ReturnType<typeof startRelay>>;

async function expectAnswered(uplink: AgentNetUplink): Promise<void> {
  const directory = once(uplink, 'directory', { signal: AbortSignal.timeout(5_000) });
  uplink.presence(true, [], { platform: 'linux' });
  await directory;
}

const upgrade = (target: string, credential?: string) => 'GET ' + target + ' HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n'
  + 'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' + (credential ? 'Authorization: ' + credential + '\r\n' : '') + '\r\n';
const otherNetwork = 'AgentNet ' + Buffer.from(JSON.stringify({ certificate: { networkId: 'account:someone' } })).toString('base64url');

async function open(relay: Relay): Promise<Socket> {
  const socket = connect(Number(new URL(relay.url).port), '127.0.0.1');
  cleanups.push(() => { socket.destroy(); });
  socket.on('error', () => {});
  await once(socket, 'connect');
  return socket;
}
async function exchange(relay: Relay, request: string): Promise<string> {
  const socket = await open(relay);
  let received = '';
  socket.on('data', (chunk: Buffer) => { received += chunk.toString('latin1'); });
  socket.write(request);
  await once(socket, 'close');
  return received;
}
async function disconnectFirst(relay: Relay, request: string): Promise<void> {
  const socket = await open(relay);
  socket.write('GET /health HTTP/1.1\r\nHost: localhost\r\n\r\n');
  await once(socket, 'data');
  relay.child.kill('SIGSTOP');
  try {
    await new Promise<void>(resolve => { socket.write(request, () => resolve()); });
    socket.resetAndDestroy();
    await once(socket, 'close');
  } finally { relay.child.kill('SIGCONT'); }
}

describe('an error on one connection only affects that connection', () => {
  it('answers and closes it while other devices stay connected', async () => {
    const relay = await startRelay(), online = await relay.device();
    for (const target of ['//a:b' + API + '/ws', '//[']) {
      const answer = await exchange(relay, upgrade(target));
      expect(answer.split('\r\n')[0]).toBe('HTTP/1.1 400 Bad Request');
    }
    await relay.expectRunning();
    await expectAnswered(online);
  });

  describe.skipIf(process.platform === 'win32')('during an upgrade', () => {
    it.each([['/unknown'], ['//['], [API + '/ws'], [API + '/guest/ws']])('case %#', async target => {
      const relay = await startRelay(), online = await relay.device();
      await disconnectFirst(relay, upgrade(target));
      await relay.expectRunning();
      await expectAnswered(online);
    });

    it('for a device that then connects again', async () => {
      const relay = await startRelay();
      await disconnectFirst(relay, upgrade(API + '/ws', relay.credential()));
      await relay.expectRunning();
      await expectAnswered(await relay.device());
    });

    it('on a cluster replica', async () => {
      const relay = await startRelay(true);
      await relay.command('leave');
      await disconnectFirst(relay, upgrade(API + '/ws', otherNetwork));
      await relay.expectRunning();
    });
  });

  it('on a cluster replica with pending state', async () => {
    const relay = await startRelay(true);
    await relay.command('hold');
    const socket = await open(relay);
    socket.write(upgrade(API + '/ws', otherNetwork));
    await relay.line('held');
    socket.resetAndDestroy();
    await relay.expectRunning();
    await relay.command('release');
    await relay.expectRunning();
  });

  it('with one throttled diagnostic that leaves out ordinary disconnects', async () => {
    const relay = await startRelay(true);
    await relay.command('hold');
    const fail = async (code: string) => {
      const socket = await open(relay);
      socket.write(upgrade(API + '/ws', otherNetwork));
      await relay.line('held');
      await relay.command('fail ' + code);
      await relay.line('closed');
    };
    await fail('ECONNRESET');
    await fail('EPIPE');
    expect(relay.warnings()).toEqual([]);
    await fail('ETIMEDOUT');
    await fail('ETIMEDOUT');
    expect(relay.warnings()).toEqual([{ code: 'ETIMEDOUT', message: 'agent-net connection upgrade failed' }]);
    await relay.expectRunning();
  });

  it('after an upgrade', async () => {
    const relay = await startRelay(), online = await relay.device();
    await relay.command('expire');
    const socket = await open(relay);
    let received = Buffer.alloc(0);
    const closing = new Promise<void>(resolve => {
      socket.on('data', (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        if (received.includes('network moved')) resolve();
      });
    });
    socket.write(upgrade(API + '/ws', relay.credential()));
    await closing;
    socket.write(Buffer.from([0x81, 0x01, 0x61]));
    await once(socket, 'close');
    await relay.expectRunning();
    await expectAnswered(online);
  });
});

async function udpSocket(): Promise<UdpSocket> {
  const socket = createSocket('udp4');
  cleanups.push(() => { socket.close(); });
  await new Promise<void>(resolve => socket.bind(0, '127.0.0.1', resolve));
  return socket;
}
function addressQuery(): Buffer {
  const packet = Buffer.alloc(20);
  packet.writeUInt16BE(1, 0); packet.writeUInt32BE(0x2112a442, 4); randomBytes(12).copy(packet, 8);
  return packet;
}
async function answerTo(relay: Relay, packet: Uint8Array): Promise<Buffer> {
  const socket = await udpSocket();
  const answer = once(socket, 'message', { signal: AbortSignal.timeout(5_000) }) as Promise<[Buffer]>;
  socket.send(packet, relay.udpPort, '127.0.0.1');
  return (await answer)[0];
}

describe('an error on one packet only affects that packet', () => {
  it.each([
    ['an address query', () => addressQuery()],
    ['a device registration', (uplink: AgentNetUplink) => encodeUdpRegister(uplink.udp!, 5n, true)],
  ])('for %s', async (_name, packet) => {
    const relay = await startRelay(), online = await relay.device(), socket = await udpSocket();
    await relay.command('report ' + socket.address().port + ' 0');
    socket.send(packet(online), relay.udpPort, '127.0.0.1');
    await relay.line('received');
    await relay.expectRunning();
    const query = addressQuery();
    expect((await answerTo(relay, query)).subarray(8, 20)).toEqual(query.subarray(8, 20));
    expect(verifyUdpRegisterAck(await answerTo(relay, encodeUdpRegister(online.udp!, 5n, true)), online.udp!)).toMatchObject({ counter: 5n });
    await expectAnswered(online);
  });
});
