import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { replyText, type Latch } from './latch.mts';

export const latestTurn = (body: string) => [...body.matchAll(/packaged-attach:([a-z]+)/g)].at(-1)?.[1];
export type Membership = { id: string; kind: 'personal'; role: 'owner'; displayName: string; email: null; orgId: null; orgName: null };

async function listen(server: Server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (server.address() as AddressInfo).port;
}

async function close(server: Server) {
  if (!server.listening) return;
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

async function readBody(request: IncomingMessage) {
  let raw = '';
  request.setEncoding('utf8');
  for await (const chunk of request) raw += chunk;
  return raw;
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

function codexResponse(response: ServerResponse, id: string, text: string) {
  const item = { type: 'message', role: 'assistant', id: `msg-${id}`, status: 'completed', content: [{ type: 'output_text', text }] };
  const events = [
    { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
  response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
}

export async function startModelFixture(latch: Latch) {
  const waiting = new Map<string, () => void>();
  let background = 0;
  const server = createHttpServer(async (request, response) => {
    const raw = await readBody(request);
    if (request.method !== 'POST' || !request.url?.split('?')[0].endsWith('/responses')) {
      sendJson(response, 404, { error: { message: 'No optional endpoint in fixture' } });
      return;
    }
    const turn = latestTurn(raw);
    if (request.headers['x-openai-subagent'] || !turn) {
      codexResponse(response, `background-${++background}`, 'Synthetic background response');
      return;
    }
    const id = latch.hold(turn);
    await new Promise<void>(resolve => waiting.set(id, resolve));
    codexResponse(response, id, replyText(turn));
  });
  const port = await listen(server);
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    background: () => background,
    release(id: string) {
      const released = latch.release(id);
      if (released) waiting.get(id)?.();
      return released;
    },
    close: async () => {
      for (const resolve of waiting.values()) resolve();
      await close(server);
    },
  };
}

export async function startAuthFixture(dir: string, owner: string, refreshToken: string) {
  await mkdir(dir, { recursive: true });
  const [keyFile, certFile] = [path.join(dir, 'auth-key.pem'), path.join(dir, 'auth-ca.pem')];
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-keyout', keyFile,
    '-out', certFile, '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1'], { timeout: 20_000, killSignal: 'SIGKILL' });
  const membership: Membership = { id: owner, kind: 'personal', role: 'owner', displayName: 'Packaged attach fixture', email: null, orgId: null, orgName: null };
  const accessToken = `synthetic-access-${owner}`;
  let refreshes = 0;
  const server = createHttpsServer({ key: await readFile(keyFile), cert: await readFile(certFile) }, async (request, response) => {
    const raw = await readBody(request);
    const bearer = request.headers.authorization === `Bearer ${accessToken}`;
    if (request.method === 'POST' && request.url === '/api/auth/refresh') {
      let token: unknown;
      try { token = JSON.parse(raw).refreshToken; } catch { token = undefined; }
      if (token !== refreshToken) return sendJson(response, 401, { error: 'invalid_refresh_token' });
      refreshes++;
      return sendJson(response, 200, { membership, accessToken, refreshToken });
    }
    if (bearer && request.url === '/api/me') return sendJson(response, 200, { passportId: owner, membership, identities: [membership] });
    if (bearer && request.url === '/api/model-access/models') return sendJson(response, 200, { schemaVersion: 5, accountTier: 'paid', models: [] });
    if (bearer && request.url === '/api/model-access/credentials') return sendJson(response, 200, { apiKey: 'synthetic-gateway-key', endpoint: `https://127.0.0.1:${port}/gateway` });
    sendJson(response, 404, {});
  }) as unknown as Server;
  const port = await listen(server);
  return { baseUrl: `https://127.0.0.1:${port}`, caFile: certFile, refreshes: () => refreshes, close: () => close(server) };
}

export async function writeEndpointManifest(dir: string, region: 'cn' | 'global', baseUrl: string) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, region === 'cn' ? 'endpoint.json' : 'endpoint.global.json');
  await writeFile(file, JSON.stringify({ authApiBaseUrl: baseUrl, deviceLinkApiBaseUrl: baseUrl, modelAccessApiBaseUrl: baseUrl }));
  return file;
}

export async function writeFakeSecretTool(dir: string, application: string, secret: string) {
  for (const value of [application, secret]) {
    if (!/^[A-Za-z0-9._-]+$/.test(value)) throw new Error('Keyring fixture values must be shell-safe');
  }
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, 'secret-tool');
  await writeFile(file, `#!/bin/sh\n[ "$1" = lookup ] && [ "$2" = application ] && [ "$3" = ${application} ] || exit 1\nprintf '%s\\n' ${secret}\n`, { mode: 0o700 });
  return file;
}
