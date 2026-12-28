import fs from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExecServerRelay } from '../controller/execServerRelay';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate, type ExecutorGateMode } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';

const REPO = path.resolve(__dirname, '../../../../../..');
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', `${process.platform}-${process.arch}`, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const MODES = ['normal', 'plan', 'readonly', 'full'] as const;
const BEARER = { name: 'authorization', value: 'Bearer ', valueEnvVar: 'FIXTURE_DOCS_KEY' };

interface Message {
  id?: number;
  method?: string;
  params?: { requestId: string; deltaBase64: string; done: boolean; error: string | null };
  result?: { status: number; headers: Array<{ name: string; value: string }>; bodyBase64: string };
  error?: { code: number; message: string };
}

describe.skipIf(!fs.existsSync(CODEX))('native exec-server HTTP requests', () => {
  let base: string;
  let project: string;
  let home: string;
  let server: Server;
  let origin: string;
  let seen: Array<{ method: string; url: string; headers: IncomingHttpHeaders; body: string }>;
  let open: Set<ServerResponse>;
  let dispose: (() => Promise<void>) | undefined;

  function configure(lines: string[]): void {
    fs.mkdirSync(path.join(home, 'codex'), { recursive: true });
    fs.writeFileSync(path.join(home, 'codex', 'config.toml'), lines.join('\n'));
  }

  const docs = () => ['[mcp_servers.docs]', `url="${origin}/mcp"`];
  const keyed = () => ['[mcp_servers.keyed]', `url="${origin}/keyed"`, 'bearer_token_env_var="FIXTURE_DOCS_KEY"'];

  beforeEach(async () => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-http-')));
    project = path.join(base, 'project');
    home = path.join(base, 'home');
    fs.mkdirSync(project);
    seen = [];
    open = new Set();
    server = createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        seen.push({ method: req.method!, url: req.url!, headers: req.headers, body });
        if (req.url === '/moved') { res.writeHead(307, { location: `${origin}/elsewhere` }).end(); return; }
        if (req.url === '/silent' || req.method === 'GET') {
          open.add(res);
          res.on('close', () => open.delete(res));
          if (req.method === 'GET') res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: first\n\n');
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fixture-session' }).end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    configure([...docs(), ...keyed()]);
  });

  afterEach(async () => {
    await dispose?.();
    dispose = undefined;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function connect(mode: ExecutorGateMode) {
    const workspace = new ExecutorWorkspace({ workingDir: project });
    const confirm = vi.fn(async () => false as const);
    const executor = new RemoteExecutor({ workspace, gate: new ExecutorGate(workspace, mode), rgPath: 'unused', confirm });
    const messages: Message[] = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX, cwd: project, workspace,
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, 'codex'), FIXTURE_DOCS_KEY: 'fixture-bearer', FIXTURE_OTHER: 'fixture-other' },
      authorize: (action) => executor.check(action),
      confirm: (...args) => executor.confirm(...args),
      push: async (frames) => {
        for (const frame of frames) {
          if (frame.kind !== 'message') continue;
          parts += frame.data;
          if (!frame.more) { messages.push(JSON.parse(parts) as Message); parts = ''; }
        }
      },
    });
    dispose = async () => { relay.close(); await executor.close(); };
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify(message) });
    let nextId = 0;
    const call = async (method: string, params: unknown) => {
      const id = ++nextId;
      send({ id, method, params });
      await expect.poll(() => messages.some((item) => item.id === id), { timeout: 10_000 }).toBe(true);
      return messages.find((item) => item.id === id)!;
    };
    const http = (url: string, extra: Record<string, unknown> = {}) => call('http/request', {
      method: 'POST', url, headers: [{ name: 'content-type', value: 'application/json' }], bodyBase64: Buffer.from('{}').toString('base64'),
      timeoutMs: 5_000, redirectPolicy: 'stop', requestId: `http-${nextId}`, streamResponse: false, ...extra,
    });
    const deltas = (requestId: string) => messages.filter((item) => item.method === 'http/request/bodyDelta' && item.params?.requestId === requestId)
      .map((item) => item.params!);
    relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
    expect((await call('initialize', { clientName: 'cindy-test', clientVersion: '1' })).error).toBeUndefined();
    send({ method: 'initialized', params: {} });
    return { relay, call, http, deltas, messages, confirm };
  }

  it.each(MODES)('reaches only the configured MCP addresses in %s mode', { timeout: 30_000 }, async (mode) => {
    const { http, messages, confirm } = await connect(mode);
    const reply = await http(`${origin}/mcp`);
    expect(reply.result).toMatchObject({ status: 200, bodyBase64: Buffer.from('{"ok":true}').toString('base64') });
    expect((await http(`${origin}/keyed`, { headers: [BEARER] })).result?.status).toBe(200);
    expect(seen.map((item) => [item.method, item.url, item.headers.authorization])).toEqual([
      ['POST', '/mcp', undefined], ['POST', '/keyed', 'Bearer fixture-bearer'],
    ]);
    for (const [url, extra] of [
      [`${origin}/other`], [`${origin}/mcp/more`], [`${origin}/mcp?a=1`], [`${origin}/.well-known/oauth-protected-resource`],
      [origin.replace('127.0.0.1', 'localhost') + '/mcp'], [`${origin}/mcp`, { headers: [BEARER] }],
      [`${origin}/keyed`, { headers: [{ ...BEARER, valueEnvVar: 'FIXTURE_OTHER' }] }],
    ] as Array<[string, Record<string, unknown>?]>) {
      expect((await http(url, extra)).error?.code).toBe(-32001);
    }
    expect(seen).toHaveLength(2);
    expect(confirm).not.toHaveBeenCalled();
    for (const value of ['fixture-bearer', 'fixture-other']) expect(JSON.stringify(messages)).not.toContain(value);
  });

  it('streams a response and ends it with the connection', { timeout: 30_000 }, async () => {
    const { relay, http, deltas } = await connect('normal');
    const reply = await http(`${origin}/mcp`, { method: 'GET', bodyBase64: null, timeoutMs: null, requestId: 'events', streamResponse: true });
    expect(reply.result).toMatchObject({ status: 200, bodyBase64: '' });
    const text = () => deltas('events').map((delta) => Buffer.from(delta.deltaBase64, 'base64').toString()).join('');
    await expect.poll(text).toBe('data: first\n\n');
    for (const res of open) res.write('data: second\n\n');
    await expect.poll(text).toBe('data: first\n\ndata: second\n\n');
    expect(open.size).toBe(1);
    relay.handle({ t: 'ws', connId: 'c1', kind: 'close' });
    await expect.poll(() => open.size, { timeout: 10_000 }).toBe(0);
  });

  it('ends a request at its timeout', { timeout: 30_000 }, async () => {
    configure(['[mcp_servers.silent]', `url="${origin}/silent"`]);
    const { http, call } = await connect('normal');
    expect((await http(`${origin}/silent`, { timeoutMs: 300 })).error?.code).toBe(-32603);
    await expect.poll(() => open.size, { timeout: 10_000 }).toBe(0);
    expect((await call('environment/info', null)).error).toBeUndefined();
  });

  it('returns a redirect without following it', { timeout: 30_000 }, async () => {
    configure(['[mcp_servers.moved]', `url="${origin}/moved"`]);
    const { http } = await connect('normal');
    for (const redirectPolicy of ['follow', undefined]) {
      expect((await http(`${origin}/moved`, { redirectPolicy })).result?.status).toBe(307);
    }
    expect(seen.map((item) => item.url)).toEqual(['/moved', '/moved']);
  });

  it('changes no file before the connection is initialized', { timeout: 30_000 }, async () => {
    const { relay, messages } = await connect('full');
    const target = path.join(project, 'early.txt');
    const send = (message: unknown) => relay.handle({ t: 'ws', connId: 'c2', kind: 'message', data: JSON.stringify(message) });
    relay.handle({ t: 'ws', connId: 'c2', kind: 'open', path: '/ws/exec-server' });
    send({ id: 101, method: 'initialize', params: { clientName: 'cindy-test', clientVersion: '1' } });
    send({ id: 102, method: 'fs/writeFile', params: { path: pathToFileURL(target).href, dataBase64: '', sandbox: null } });
    await expect.poll(() => messages.find((item) => item.id === 102)?.error, { timeout: 10_000 }).toBeDefined();
    expect(fs.existsSync(target)).toBe(false);
  });

  it('applies the stricter configuration after a change', { timeout: 30_000 }, async () => {
    const { http } = await connect('normal');
    expect((await http(`${origin}/mcp`)).result?.status).toBe(200);
    configure([...docs(), 'enabled=false', ...keyed(), '[mcp_servers.added]', `url="${origin}/added"`]);
    expect((await http(`${origin}/mcp`)).error?.code).toBe(-32001);
    expect((await http(`${origin}/added`)).error?.code).toBe(-32001);
    expect((await http(`${origin}/keyed`, { headers: [BEARER] })).result?.status).toBe(200);
    configure(docs());
    expect((await http(`${origin}/keyed`, { headers: [BEARER] })).error?.code).toBe(-32001);
    expect((await http(`${origin}/mcp`)).result?.status).toBe(200);
  });
});
