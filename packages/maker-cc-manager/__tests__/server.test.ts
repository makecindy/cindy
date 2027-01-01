import { spawn } from 'node:child_process';
import * as net from 'node:net';
import * as path from 'node:path';
import * as os from 'node:os';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RpcClient, RpcClientError } from '../src/client.js';
import { ManagerServer } from '../src/server.js';
import { PROTOCOL_VERSION } from '../src/protocol.js';

interface Ctx {
  server: ManagerServer;
  socketPath: string;
  socket: net.Socket;
  client: RpcClient;
}

let ctx: Ctx | null = null;

function makeIpcPath(): string {
  const uniq = `cc-mgr-test-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\${uniq}`;
  }
  return path.join(os.tmpdir(), `${uniq}.sock`);
}

beforeEach(async () => {
  const socketPath = makeIpcPath();
  const server = new ManagerServer({
    socketPath,
    managerVersion: 'test-0.0.0',
    logger: {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    },
  });
  await server.start();
  const socket = net.connect(socketPath);
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', () => resolve());
    socket.once('error', reject);
  });
  const client = new RpcClient(socket);
  ctx = { server, socketPath, socket, client };
});

afterEach(async () => {
  if (!ctx) return;
  ctx.client.dispose();
  ctx.socket.destroy();
  await ctx.server.stop();
  ctx = null;
});

describe('ManagerServer Phase 1 skeleton', () => {
  it('returns hello response with server version', async () => {
    const res = await ctx!.client.hello();
    expect(res.protocolVersion).toBe(PROTOCOL_VERSION);
    expect(res.managerVersion).toBe('test-0.0.0');
  });

  it('rejects mismatched protocol version', async () => {
    await expect(
      ctx!.client.request('protocol/hello', { protocolVersion: 999 }),
    ).rejects.toBeInstanceOf(RpcClientError);
    try {
      await ctx!.client.request('protocol/hello', { protocolVersion: 999 });
    } catch (err) {
      expect((err as RpcClientError).rpcError.code).toBe('INVALID_PROTOCOL_VERSION');
    }
  });

  it('returns NOT_INITIALIZED for any method before hello', async () => {
    try {
      await ctx!.client.request('query/start', { sessionId: 'x' });
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(RpcClientError);
      expect((err as RpcClientError).rpcError.code).toBe('NOT_INITIALIZED');
    }
  });

  it('returns UNKNOWN_METHOD for an unregistered method (after hello)', async () => {
    await ctx!.client.hello();
    try {
      await ctx!.client.request('totally/made-up', {});
      throw new Error('expected rejection');
    } catch (err) {
      expect(err).toBeInstanceOf(RpcClientError);
      expect((err as RpcClientError).rpcError.code).toBe('UNKNOWN_METHOD');
    }
  });

  it('honors setHandler for custom methods', async () => {
    ctx!.server.setHandler('echo/test', async (params) => ({ echoed: params }));
    await ctx!.client.hello();
    const result = await ctx!.client.request<{ echoed: unknown }>('echo/test', { hello: 'world' });
    expect(result.echoed).toEqual({ hello: 'world' });
  });

  it.skipIf(process.platform === 'win32')(
    'refuses to unlink or replace an actively listening unix socket',
    async () => {
      const competing = new ManagerServer({
        socketPath: ctx!.socketPath,
        managerVersion: 'competing-0.0.0',
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
      });
      await expect(competing.start()).rejects.toThrow(/already in use/i);

      const probeSocket = net.connect(ctx!.socketPath);
      await new Promise<void>((resolve, reject) => {
        probeSocket.once('connect', () => resolve());
        probeSocket.once('error', reject);
      });
      const probeClient = new RpcClient(probeSocket);
      try {
        const res = await probeClient.hello();
        expect(res.managerVersion).toBe('test-0.0.0');
      } finally {
        probeClient.dispose();
        probeSocket.destroy();
      }
    },
  );

  it.skipIf(process.platform === 'win32')(
    'replaces a stale unix socket left by a killed process',
    async () => {
      const staleSocketPath = makeIpcPath();
      const child = spawn(
        process.execPath,
        [
          '-e',
          `const net = require('node:net'); const s = net.createServer(); s.listen(process.argv[1], () => process.stdout.write('READY\\n'));`,
          staleSocketPath,
        ],
        { stdio: ['ignore', 'pipe', 'ignore'] },
      );
      await new Promise<void>((resolve, reject) => {
        child.stdout.once('data', () => resolve());
        child.once('error', reject);
        child.once('exit', () => reject(new Error('helper exited before listening')));
      });
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGKILL');
      await exited;

      const recovered = new ManagerServer({
        socketPath: staleSocketPath,
        managerVersion: 'recovered-0.0.0',
        logger: {
          debug: () => undefined,
          info: () => undefined,
          warn: () => undefined,
          error: () => undefined,
        },
      });
      await recovered.start();
      const probeSocket = net.connect(staleSocketPath);
      await new Promise<void>((resolve, reject) => {
        probeSocket.once('connect', () => resolve());
        probeSocket.once('error', reject);
      });
      const probeClient = new RpcClient(probeSocket);
      try {
        const res = await probeClient.hello();
        expect(res.managerVersion).toBe('recovered-0.0.0');
      } finally {
        probeClient.dispose();
        probeSocket.destroy();
        await recovered.stop();
      }
    },
  );
});
