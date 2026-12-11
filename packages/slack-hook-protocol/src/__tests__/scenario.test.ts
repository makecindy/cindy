import { createServer, type Server, type Socket } from 'node:net';
import { once } from 'node:events';

import { afterEach, describe, expect, it } from 'vitest';

import {
  makeHello,
  makePing,
  makeTaskAck,
  makeTaskDispatch,
  makeTurnEnd,
  makeWelcome,
  parseHookMessage,
  serializeHookMessage,
  type HookMessage,
  type HookTaskAckMessage,
} from '../index';

function sendFrame(sock: Socket, message: HookMessage): void {
  sock.write(serializeHookMessage(message) + '\n');
}

function frameReader(sock: Socket): { next: () => Promise<HookMessage> } {
  let buffer = '';
  const queue: HookMessage[] = [];
  const waiters: Array<(m: HookMessage) => void> = [];

  sock.on('data', (chunk) => {
    buffer += chunk.toString('utf-8');
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      const parsed = parseHookMessage(line);
      if (!parsed.ok) throw new Error(`bad frame on wire: ${parsed.error}`);
      const waiter = waiters.shift();
      if (waiter) waiter(parsed.message);
      else queue.push(parsed.message);
    }
  });

  return {
    next: () =>
      queue.length > 0
        ? Promise.resolve(queue.shift() as HookMessage)
        : new Promise((resolve) => waiters.push(resolve)),
  };
}

async function loopbackPair(): Promise<{
  server: Server;
  serverSock: Socket;
  desktopSock: Socket;
  serverRead: ReturnType<typeof frameReader>;
  desktopRead: ReturnType<typeof frameReader>;
  close: () => Promise<void>;
}> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (addr === null || typeof addr === 'string') throw new Error('no port');

  const { connect } = await import('node:net');
  const acceptPromise = once(server, 'connection');
  const desktopSock = connect(addr.port, '127.0.0.1');
  await once(desktopSock, 'connect');
  const [serverSock] = (await acceptPromise) as [Socket];

  return {
    server,
    serverSock,
    desktopSock,
    serverRead: frameReader(serverSock),
    desktopRead: frameReader(desktopSock),
    close: async () => {
      desktopSock.destroy();
      serverSock.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function createMiniDesktop(workspaces: Set<string>) {
  const ackByRequestId = new Map<string, HookTaskAckMessage['payload']>();
  let executions = 0;

  return {
    get executions() {
      return executions;
    },
    handleDispatch(payload: {
      requestId: string;
      workspace: string | null;
      sessionId: string | null;
    }): HookTaskAckMessage['payload'] {
      const replay = ackByRequestId.get(payload.requestId);
      if (replay) return replay;
      let ack: HookTaskAckMessage['payload'];
      if (payload.sessionId === null && !workspaces.has(payload.workspace ?? '')) {
        ack = {
          requestId: payload.requestId,
          result: 'rejected',
          reason: 'unknown_workspace',
          sessionId: null,
          queuePosition: null,
        };
      } else {
        executions += 1;
        ack = {
          requestId: payload.requestId,
          result: 'accepted',
          reason: null,
          sessionId: `sess-${payload.requestId}`,
          queuePosition: null,
        };
      }
      ackByRequestId.set(payload.requestId, ack);
      return ack;
    },
  };
}

let cleanup: (() => Promise<void>) | null = null;
afterEach(async () => {
  await cleanup?.();
  cleanup = null;
});

describe('协议场景: 真实 socket 上的完整生命周期', () => {
  it('四幕 happy path: hello -> welcome -> dispatch -> ack -> turn.end', async () => {
    const pair = await loopbackPair();
    cleanup = pair.close;
    const { serverSock, desktopSock, serverRead, desktopRead } = pair;

    sendFrame(
      desktopSock,
      makeHello({
        deviceId: 'dev-1',
        deviceName: 'Cindy',
        workspaces: ['cindy'],
        agents: ['cc'],
      }),
    );
    const hello = await serverRead.next();
    expect(hello.type).toBe('hello');
    if (hello.type !== 'hello') return;
    expect(hello.payload.workspaces).toEqual(['cindy']);

    sendFrame(serverSock, makeWelcome({ serverName: 'my-hooks', features: [] }));
    const welcome = await desktopRead.next();
    expect(welcome.type).toBe('welcome');

    sendFrame(serverSock, makePing());
    expect((await desktopRead.next()).type).toBe('ping');

    const desktop = createMiniDesktop(new Set(hello.payload.workspaces));
    sendFrame(
      serverSock,
      makeTaskDispatch({
        requestId: 'req-100',
        externalKey: 'team-slack:C123:1720000.123',
        workspace: 'cindy',
        prompt: '看下 #632 的 CI 为什么挂了',
      }),
    );
    const dispatch = await desktopRead.next();
    expect(dispatch.type).toBe('task.dispatch');
    if (dispatch.type !== 'task.dispatch') return;
    sendFrame(desktopSock, makeTaskAck(desktop.handleDispatch(dispatch.payload)));

    const ack = await serverRead.next();
    expect(ack.type).toBe('task.ack');
    if (ack.type !== 'task.ack') return;
    expect(ack.payload).toMatchObject({ requestId: 'req-100', result: 'accepted' });
    expect(desktop.executions).toBe(1);

    sendFrame(
      desktopSock,
      makeTurnEnd({
        requestId: 'req-100',
        externalKey: dispatch.payload.externalKey,
        sessionId: ack.payload.sessionId,
        status: 'ok',
        finalText: 'CI 挂在 typecheck, 已定位',
        errorMessage: null,
        usage: { durationMs: 42_000 },
      }),
    );
    const turnEnd = await serverRead.next();
    expect(turnEnd.type).toBe('turn.end');
    if (turnEnd.type !== 'turn.end') return;
    expect(turnEnd.payload.externalKey).toBe('team-slack:C123:1720000.123');
    expect(turnEnd.payload.status).toBe('ok');
  });

  it('requestId 幂等: 重投同一任务只执行一次, ack 原样回放', async () => {
    const pair = await loopbackPair();
    cleanup = pair.close;
    const { serverSock, desktopSock, serverRead, desktopRead } = pair;
    const desktop = createMiniDesktop(new Set(['cindy']));

    const dispatchMsg = makeTaskDispatch({
      requestId: 'req-200',
      externalKey: 'team-slack:C123:1720009.999',
      workspace: 'cindy',
      prompt: '干活',
    });

    for (let i = 0; i < 2; i++) {
      sendFrame(serverSock, dispatchMsg);
      const d = await desktopRead.next();
      if (d.type !== 'task.dispatch') throw new Error('unexpected frame');
      sendFrame(desktopSock, makeTaskAck(desktop.handleDispatch(d.payload)));
    }

    const ack1 = await serverRead.next();
    const ack2 = await serverRead.next();
    if (ack1.type !== 'task.ack' || ack2.type !== 'task.ack') throw new Error('unexpected frame');
    expect(desktop.executions).toBe(1);
    expect(ack2.payload).toEqual(ack1.payload);
  });

  it('拒绝路径: 未注册的 workspace 别名被 rejected', async () => {
    const pair = await loopbackPair();
    cleanup = pair.close;
    const { serverSock, desktopSock, serverRead, desktopRead } = pair;
    const desktop = createMiniDesktop(new Set(['cindy']));

    sendFrame(
      serverSock,
      makeTaskDispatch({
        requestId: 'req-300',
        externalKey: 'gh:cindy/protocol-demo:issue:632',
        workspace: 'not-registered',
        prompt: '修一下',
      }),
    );
    const d = await desktopRead.next();
    if (d.type !== 'task.dispatch') throw new Error('unexpected frame');
    sendFrame(desktopSock, makeTaskAck(desktop.handleDispatch(d.payload)));

    const ack = await serverRead.next();
    if (ack.type !== 'task.ack') throw new Error('unexpected frame');
    expect(ack.payload).toMatchObject({
      result: 'rejected',
      reason: 'unknown_workspace',
      sessionId: null,
    });
    expect(desktop.executions).toBe(0);
  });
});
