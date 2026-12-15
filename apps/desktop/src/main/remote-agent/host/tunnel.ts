import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import type { RemoteAgentWalkApproval } from '@cindy/device-link';
import type { DeviceHostedLinkActivity } from '@cindy/maker-core';
import { WebSocketServer, type WebSocket } from 'ws';

import {
  createMcpHandshakeTracker,
  mcpHandshakeOutcome,
  parseMcpHandshakeRequest,
  type McpHandshakeSnapshot,
} from '../execMcpHandshake';
import { TunnelLinkActivity } from './linkActivity';

export const TUNNEL_MAX_BODY_BYTES = 48 * 1024 * 1024;
const MAX_WS_CONNECTIONS = 16;
const MAX_WS_FRAME_BYTES = 48 * 1024 * 1024;
const MCP_KEEPALIVE_MS = 15_000;

function execMcpMessage(req: IncomingMessage, requestPath: string, body: Buffer): { kind: 'call' | 'cancel'; id: string | number } | undefined {
  if (req.method !== 'POST' || requestPath.split('?')[0] !== '/mcp/cindy_exec') return undefined;
  try {
    const message = JSON.parse(body.toString('utf8'));
    if (message?.jsonrpc !== '2.0') return undefined;
    if (message.method === 'tools/call' && (typeof message.id === 'string' || typeof message.id === 'number')) {
      return { kind: 'call', id: message.id };
    }
    const cancelledId = message.params?.requestId;
    if (message.id === undefined && message.method === 'notifications/cancelled'
      && (typeof cancelledId === 'string' || typeof cancelledId === 'number')) return { kind: 'cancel', id: cancelledId };
  } catch { }
  return undefined;
}

export interface TunnelHttpRequest {
  method: string;
  path: string;
  headers: Array<[string, string]>;
  body?: Buffer;
}

export interface TunnelHttpResponse {
  status: number;
  headers: Array<[string, string]>;
  body?: Buffer;
}

export interface TunnelHandlers {
  trackStartupMcp?: boolean;
  allowWebSockets?: boolean;
  now?: () => number;
  http(request: TunnelHttpRequest, signal: AbortSignal): Promise<TunnelHttpResponse>;
  wsOpen(connId: string, path: string): void;
  wsMessage(connId: string, data: string): void;
  wsClose(connId: string): void;
}

export interface RunTunnel {
  url: string;
  token: string;
  sendWs(connId: string, data: string): void;
  closeWs(connId: string): void;
  linkActivity(): DeviceHostedLinkActivity;
  recordExecProgress?(): void;
  walkApproval?(approval: RemoteAgentWalkApproval): void;
  mcpHandshakes(): McpHandshakeSnapshot;
  close(): Promise<void>;
}

const FORWARDED_HEADERS = new Set([
  'content-type',
  'accept',
  'mcp-session-id',
  'mcp-protocol-version',
  'last-event-id',
]);

function sameToken(given: string, token: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer (.+)$/.exec(header ?? '');
  return !!match && sameToken(match[1], token);
}

function authorizedPath(url: string | undefined, header: string | undefined, token: string): string | null {
  const target = url ?? '/';
  const prefix = /^\/t\/([^/?#]+)(\/.*)$/.exec(target);
  if (prefix) {
    let given: string;
    try {
      given = decodeURIComponent(prefix[1]);
    } catch {
      return null;
    }
    return sameToken(given, token) ? prefix[2] : null;
  }
  return tokenMatches(header, token) ? target : null;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > TUNNEL_MAX_BODY_BYTES) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function createRunTunnel(handlers: TunnelHandlers): Promise<RunTunnel> {
  const token = randomBytes(32).toString('base64url');
  const sockets = new Set<Socket>();
  const connections = new Map<string, WebSocket>();
  const pendingExecCalls = new Map<string, () => void>();
  let nextConn = 0;
  let closed = false;
  const activity = new TunnelLinkActivity(handlers.now);
  let handshakes = handlers.trackStartupMcp ? createMcpHandshakeTracker() : undefined;

  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const requestPath = authorizedPath(req.url, req.headers.authorization, token);
      if (requestPath === null) {
        res.writeHead(401).end();
        req.resume();
        return;
      }
      const abort = new AbortController();
      res.on('close', () => {
        if (!res.writableFinished) abort.abort();
      });
      let body: Buffer;
      try {
        body = await readBody(req);
      } catch {
        if (!res.headersSent) res.writeHead(413).end();
        return;
      }
      const headers: Array<[string, string]> = [];
      for (const [name, value] of Object.entries(req.headers)) {
        if (!FORWARDED_HEADERS.has(name) || value === undefined) continue;
        headers.push([name, Array.isArray(value) ? value.join(', ') : value]);
      }
      const execMessage = execMcpMessage(req, requestPath, body);
      const callKey = execMessage ? JSON.stringify([req.headers['mcp-session-id'] ?? null, execMessage.id]) : undefined;
      if (execMessage?.kind === 'cancel') {
        const cancelPendingCall = pendingExecCalls.get(callKey!);
        if (typeof cancelPendingCall === 'function') cancelPendingCall();
        res.writeHead(202).end();
        return;
      }
      if (callKey !== undefined && pendingExecCalls.has(callKey)) {
        res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({
          jsonrpc: '2.0', id: execMessage!.id, error: { code: -32600, message: 'Request ID is already in use.' },
        }));
        return;
      }
      const streamId = execMessage?.kind === 'call'
        && req.headers.accept?.split(',').some((part) => part.trim().split(';')[0] === 'text/event-stream')
        ? execMessage.id : undefined;
      let keepalive: ReturnType<typeof setInterval> | undefined;
      const streamMessage = (value: unknown) => res.end(`event: message\ndata: ${JSON.stringify(value)}\n\n`);
      const streamError = () => streamMessage({
        jsonrpc: '2.0', id: streamId,
        error: { code: -32603, message: 'The tool request could not be completed.' },
      });
      if (streamId !== undefined) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(': waiting\n\n');
        keepalive = setInterval(() => {
          if (!res.destroyed && !res.writableNeedDrain) res.write(': waiting\n\n');
        }, MCP_KEEPALIVE_MS);
        keepalive.unref();
      }
      const release = () => {
        clearInterval(keepalive);
        if (callKey !== undefined && pendingExecCalls.get(callKey) === cancel) pendingExecCalls.delete(callKey);
      };
      const cancel = () => {
        abort.abort();
        release();
        if (res.destroyed || res.writableEnded) return;
        const cancelled = { jsonrpc: '2.0', id: execMessage!.id, error: { code: -32800, message: 'Request cancelled.' } };
        if (streamId !== undefined) streamMessage(cancelled);
        else res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(cancelled));
      };
      if (callKey !== undefined) pendingExecCalls.set(callKey, cancel);
      res.once('close', release);
      const handshake = handshakes && parseMcpHandshakeRequest(req.method ?? 'GET', requestPath, body);
      const settleHandshake = handshake ? handshakes?.begin(handshake) : undefined;
      activity.httpStarted();
      try {
        const response = await handlers.http({
          method: req.method ?? 'GET',
          path: requestPath,
          headers,
          ...(body.length ? { body } : {}),
        }, abort.signal);
        if (res.destroyed || res.writableEnded) return;
        if (streamId !== undefined) {
          if (response.status !== 200 || !response.body) streamError();
          else {
            try { streamMessage(JSON.parse(response.body.toString('utf8'))); }
            catch { streamError(); }
          }
          return;
        }
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(response.body);
        if (!abort.signal.aborted) settleHandshake?.(mcpHandshakeOutcome(response.status, response.body));
      } catch (error) {
        if (res.destroyed || res.writableEnded) return;
        if (streamId !== undefined) {
          streamError();
          return;
        }
        const raw = error instanceof Error ? error.message : String(error);
        const message = /aborted/i.test(raw)
          ? 'The request was cancelled.'
          : 'The task has ended on the computer where it runs.';
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'REMOTE_AGENT_TUNNEL', message } }));
      } finally {
        settleHandshake?.(abort.signal.aborted ? 'unanswered' : 'failed');
        release();
        activity.httpFinished();
      }
    })();
  });
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_FRAME_BYTES });
  server.on('upgrade', (req, socket, head) => {
    const wsPath = authorizedPath(req.url, req.headers.authorization, token);
    if (closed || handlers.allowWebSockets === false || wsPath === null || connections.size >= MAX_WS_CONNECTIONS) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      nextConn += 1;
      const connId = `c${nextConn}`;
      connections.set(connId, ws);
      activity.connection(connId, false);
      handlers.wsOpen(connId, wsPath ?? '/');
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        const text = data.toString();
        activity.agentMessage(connId, text);
        handlers.wsMessage(connId, text);
      });
      ws.on('close', () => {
        if (!connections.delete(connId)) return;
        activity.connection(connId, true);
        handlers.wsClose(connId);
      });
      ws.on('error', () => ws.terminate());
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    token,
    sendWs(connId, data) {
      const ws = connections.get(connId);
      if (!ws || ws.readyState !== ws.OPEN) return;
      activity.environmentMessage(connId, data);
      ws.send(data);
    },
    closeWs(connId) {
      const ws = connections.get(connId);
      if (!ws) return;
      connections.delete(connId);
      activity.connection(connId, true);
      ws.close();
    },
    linkActivity: () => activity.snapshot(),
    recordExecProgress: () => activity.execProgress(),
    walkApproval: approval => activity.walkApproval(approval),
    mcpHandshakes: () => {
      const snapshot = handshakes?.finish() ?? {};
      handshakes = undefined;
      return snapshot;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const ws of connections.values()) ws.terminate();
      connections.clear();
      wss.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
