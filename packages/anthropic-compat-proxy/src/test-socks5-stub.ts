import type { Server as HttpServer } from 'node:http';
import { connect as netConnect, createServer as createNetServer, type Socket } from 'node:net';

import { listenOnAvailableLoopbackPort } from './test-loopback-server.js';

export interface Socks5StubOptions {
  requireAuth?: boolean;
  rejectAllMethods?: boolean;
  authShouldFail?: boolean;
  authReplyVersion?: number;
  replyCode?: number;
  tunnelToPort?: number;
  replyAddressType?: 'ipv4' | 'domain' | 'ipv6';
  closeAfterConnect?: boolean;
}

export interface Socks5Stub {
  port: number;
  offeredMethods: number[][];
  credentials: Array<{ username: string; password: string }>;
  requests: Array<{ atyp: number; host: string; port: number }>;
  close: () => Promise<void>;
}

function createReader(socket: Socket): (n: number) => Promise<Buffer> {
  let buffered: Buffer = Buffer.alloc(0);
  let waiter: { need: number; resolve: (b: Buffer) => void; reject: (e: Error) => void } | null = null;
  const settle = (): void => {
    if (!waiter || buffered.length < waiter.need) return;
    const { need, resolve } = waiter;
    waiter = null;
    resolve(buffered.subarray(0, need));
    buffered = buffered.subarray(need);
  };
  socket.on('data', (chunk: Buffer) => {
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
    settle();
  });
  const abort = (): void => {
    const pending = waiter;
    waiter = null;
    pending?.reject(new Error('socks5 stub: socket closed mid-handshake'));
  };
  socket.on('error', abort);
  socket.on('close', abort);
  return (n: number) => new Promise<Buffer>((resolve, reject) => {
    waiter = { need: n, resolve, reject };
    settle();
  });
}

function formatBoundAddress(kind: Socks5StubOptions['replyAddressType']): Buffer {
  if (kind === 'domain') {
    const domain = Buffer.from('proxy.local', 'utf8');
    return Buffer.concat([Buffer.of(0x03, domain.length), domain]);
  }
  if (kind === 'ipv6') return Buffer.concat([Buffer.of(0x04), Buffer.alloc(16)]);
  return Buffer.concat([Buffer.of(0x01), Buffer.of(0, 0, 0, 0)]);
}

export async function startSocks5Stub(options: Socks5StubOptions = {}): Promise<Socks5Stub> {
  const offeredMethods: number[][] = [];
  const credentials: Array<{ username: string; password: string }> = [];
  const requests: Array<{ atyp: number; host: string; port: number }> = [];

  const server = createNetServer((socket) => {
    const read = createReader(socket);
    void (async () => {
      const greeting = await read(2);
      offeredMethods.push([...await read(greeting[1])]);
      if (options.rejectAllMethods) { socket.end(Buffer.of(0x05, 0xff)); return; }
      const method = options.requireAuth ? 0x02 : 0x00;
      socket.write(Buffer.of(0x05, method));

      if (method === 0x02) {
        await read(1);
        const username = (await read((await read(1))[0])).toString('utf8');
        const password = (await read((await read(1))[0])).toString('utf8');
        credentials.push({ username, password });
        socket.write(Buffer.of(options.authReplyVersion ?? 0x01, options.authShouldFail ? 0x01 : 0x00));
        if (options.authShouldFail) { socket.end(); return; }
      }

      const head = await read(4);
      const atyp = head[3];
      let host = '';
      if (atyp === 0x01) {
        host = [...await read(4)].join('.');
      } else if (atyp === 0x03) {
        host = (await read((await read(1))[0])).toString('utf8');
      } else {
        const raw = await read(16);
        host = Array.from({ length: 8 }, (_, i) => raw.readUInt16BE(i * 2).toString(16)).join(':');
      }
      const port = (await read(2)).readUInt16BE(0);
      requests.push({ atyp, host, port });
      if (options.closeAfterConnect) { socket.end(); return; }

      const replyCode = options.replyCode ?? 0x00;
      const reply = Buffer.concat([
        Buffer.of(0x05, replyCode, 0x00),
        formatBoundAddress(options.replyAddressType),
        Buffer.of(0x00, 0x00),
      ]);
      if (replyCode !== 0x00) { socket.end(reply); return; }
      if (options.tunnelToPort === undefined) { socket.write(reply); return; }

      const upstream = netConnect(options.tunnelToPort, '127.0.0.1', () => {
        socket.write(reply);
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on('error', () => socket.destroy());
      socket.on('error', () => upstream.destroy());
    })().catch(() => socket.destroy());
  });

  const port = await listenOnAvailableLoopbackPort(server as unknown as HttpServer);
  return {
    port,
    offeredMethods,
    credentials,
    requests,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}
