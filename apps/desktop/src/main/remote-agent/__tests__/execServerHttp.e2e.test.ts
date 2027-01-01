import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';

import type { StartSessionOptions } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as registry from '../../process-monitor/codex-process-registry';
import { httpServersForTask } from '../controller/execServerHttpServers';
import { ExecServerRelay } from '../controller/execServerRelay';
import { startRemoteAgentSession } from '../controller/startRemote';
import { RemoteExecutor } from '../executor/executor';
import { ExecutorGate, type ExecutorGateMode } from '../executor/gate';
import { ExecutorWorkspace } from '../executor/workspace';
import { createRemoteAgentHost, type HostedStartInput } from '../host/runHost';

const REPO = path.resolve(__dirname, '../../../../../..');
const CODEX = path.join(REPO, 'apps', 'codex-package-bin', `${process.platform}-${process.arch}`, 'bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
const MODES = ['normal', 'plan', 'full'] as const;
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
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CODEX_HOME', path.join(home, 'codex'));
    vi.stubEnv('FIXTURE_DOCS_KEY', 'fixture-bearer');
    vi.stubEnv('FIXTURE_OTHER', 'fixture-other');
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
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fixture-session', 'set-cookie': 'fixture=1', 'x-fixture': '1' }).end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    configure([...docs(), ...keyed()]);
  });

  afterEach(async () => {
    await dispose?.();
    dispose = undefined;
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  async function connect(mode: ExecutorGateMode, virtual?: string) {
    const workspace = new ExecutorWorkspace({ workingDir: project, ...(virtual ? { aliases: [{ from: virtual, to: project }] } : {}) });
    workspace.setVirtualRoot(virtual);
    const confirm = vi.fn(async () => false as const);
    const executor = new RemoteExecutor({ workspace, gate: new ExecutorGate(workspace, mode), rgPath: 'unused', confirm });
    const messages: Message[] = [];
    let parts = '';
    const relay = new ExecServerRelay({
      codexPath: CODEX, cwd: project, workspace,
      httpServers: await httpServersForTask({ sessionId: randomUUID() }, { codexPath: CODEX, cwd: project }),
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

  it('leaves no process behind after reading the configuration', { timeout: 30_000 }, async () => {
    const children: ChildProcess[] = [];
    const warn = vi.fn();
    try {
      for (let index = 0; index < 5; index += 1) {
        expect(await httpServersForTask({ sessionId: randomUUID() }, {
          codexPath: CODEX, cwd: project, onLocalProcess: (child) => { children.push(child); }, log: { warn },
        })).toHaveLength(2);
      }
      expect(warn).not.toHaveBeenCalled();
      expect(children).toHaveLength(5);
      await expect.poll(() => children.filter((child) => child.exitCode === null && child.signalCode === null), { timeout: 3_000 }).toHaveLength(0);
    } finally {
      for (const child of children) child.kill('SIGKILL');
    }
  });

  it.each(MODES)('reaches only the configured MCP addresses in %s mode', { timeout: 30_000 }, async (mode) => {
    const { http, messages, confirm } = await connect(mode);
    const reply = await http(`${origin}/mcp`);
    expect(reply.result).toMatchObject({ status: 200, bodyBase64: Buffer.from('{"ok":true}').toString('base64') });
    expect(reply.result?.headers.map(({ name }) => name.toLowerCase()).sort()).toEqual(['content-type', 'mcp-session-id']);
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

  it('gives a local MCP server the real path of a workspace file', { timeout: 30_000 }, async () => {
    const { http } = await connect('normal', '/host/workspace');
    const call = (file: string) => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { path: file } } });
    const reply = await http(`${origin}/mcp`, {
      headers: [{ name: 'content-type', value: 'application/json' }, { name: 'mcp-param-path', value: '/host/workspace/a.txt' }],
      bodyBase64: Buffer.from(call('/host/workspace/a.txt')).toString('base64'),
    });
    expect(reply.result?.status).toBe(200);
    const file = path.join(project, 'a.txt');
    expect(seen[0].body).toBe(call(file));
    expect(seen[0].headers).toMatchObject({ 'mcp-param-path': file, 'content-length': String(Buffer.byteLength(call(file))) });
  });

  it('keeps the argument and its header alike when the header could repeat two arguments', { timeout: 30_000 }, async () => {
    const { http, messages } = await connect('normal', '/host/workspace');
    const file = '/host/workspace/a.txt';
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'edit', arguments: { path: file, old_text: file } } });
    const reply = await http(`${origin}/mcp`, {
      headers: [{ name: 'content-type', value: 'application/json' }, { name: 'mcp-param-path', value: file }],
      bodyBase64: Buffer.from(body).toString('base64'),
    });
    expect(reply.result?.status).toBe(200);
    expect(seen.map((item) => [item.body, item.headers['mcp-param-path']])).toEqual([[body, file]]);
    expect(JSON.stringify(messages)).not.toContain(project);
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

  async function runTask(sessionId: string, work: (peer: Awaited<ReturnType<typeof connectPeer>>['peer']) => Promise<void>, options: Partial<StartSessionOptions> = {}) {
    const finished = new Error('fixture finished');
    let outcome: unknown;
    const host = createRemoteAgentHost({
      checkHostedReserve: async () => 'ok' as const,
      isAgentAvailable: (kind) => kind === 'codex',
      startHosted: async (input) => {
        const { peer, close } = connectPeer(input);
        try {
          await work(peer);
          outcome = finished;
        } catch (error) {
          outcome = error;
        } finally { close(); }
        throw finished;
      },
      isControllerAuthorized: () => true,
      captureOwner: () => 'owner',
      isOwnerCurrent: () => true,
      runsRoot: path.join(base, `host-${randomUUID()}`),
    });
    try {
      await expect(startRemoteAgentSession('codex', { sessionId, workingDir: project, model: 'm1', permissionMode: 'bypassPermissions', ...options }, {
        invoke: async (args) => JSON.parse(JSON.stringify(await host.handle('controller-1', JSON.parse(JSON.stringify(args[0]))) ?? null)),
        rgPath: 'unused', codexPath: () => CODEX, newId: randomUUID,
        prepareMcp: async () => ({ servers: new Map(), dispose() {} }),
        collectProjectFiles: async () => [], isGitRepo: async () => false,
      })).rejects.toThrow();
      if (outcome !== finished) throw outcome;
    } finally {
      await host.dispose();
    }
  }

  function connectPeer({ tunnel }: HostedStartInput) {
    let socket: WebSocket | undefined;
    let nextId = 0;
    const replies = new Map<number, Message>();
    const call = async (method: string, params: unknown) => {
      const id = ++nextId;
      socket!.send(JSON.stringify({ id, method, params }));
      await expect.poll(() => replies.has(id), { timeout: 10_000 }).toBe(true);
      return replies.get(id)!;
    };
    const peer = {
      run: async (command: string) => {
        const response = await fetch(`${tunnel.url}/exec/exec.run`, {
          method: 'POST', headers: { authorization: `Bearer ${tunnel.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ command }),
        });
        expect(response.status).toBe(200);
      },
      open: async () => {
        socket = new WebSocket(`${tunnel.url.replace(/^http/, 'ws')}/t/${encodeURIComponent(tunnel.token)}/ws/exec-server`);
        socket.addEventListener('message', ({ data }) => {
          const message = JSON.parse(String(data)) as Message;
          if (message.id !== undefined) replies.set(message.id, message);
        });
        await new Promise((resolve, reject) => { socket!.addEventListener('open', resolve); socket!.addEventListener('error', reject); });
        expect((await call('initialize', { clientName: 'cindy-test', clientVersion: '1' })).error).toBeUndefined();
        socket.send(JSON.stringify({ method: 'initialized', params: {} }));
      },
      http: (url: string, headers: object[] = []) => call('http/request', { method: 'POST', url, headers, bodyBase64: 'e30=', timeoutMs: 5_000, requestId: `http-${nextId}` }),
    };
    return { peer, close: () => socket?.close() };
  }

  it('associates each live exec-server with its controller task and forgets it on disconnect', { timeout: 30_000 }, async () => {
    const track = vi.spyOn(registry, 'trackTaskExecutionProcess');
    const sessionId = randomUUID();
    let pid: number | undefined;
    try {
      await runTask(sessionId, async peer => {
        await peer.open();
        pid = track.mock.calls.at(-1)?.[0].pid;
        expect(pid).toBeDefined();
        expect(registry.resolveAgentProcessRegistration(pid!)).toMatchObject({
          kind: 'codex', role: 'task-executor', sessionId,
        });
      });
      await expect.poll(() => registry.resolveAgentProcessRegistration(pid!)).toBeNull();
    } finally {
      track.mockRestore();
    }
  });

  it('forwards nothing for a read-only project query', { timeout: 60_000 }, async () => {
    const work = (expected: object) => async (peer: Parameters<Parameters<typeof runTask>[1]>[0]) => {
      await peer.open();
      expect(await peer.http(`${origin}/mcp`)).toMatchObject(expected);
    };
    const sessionId = randomUUID();
    await runTask(sessionId, work({ error: { code: -32001 } }), { readOnlyTools: true, imProjectQuery: { requested: false, imLazyWorktree: true } });
    expect(seen).toEqual([]);
    await runTask(sessionId, work({ result: { status: 200 } }));
  });

  it.skipIf(process.platform === 'win32')('keeps the servers configured before the task could run commands', { timeout: 60_000 }, async () => {
    const next = path.join(base, 'next.toml');
    fs.writeFileSync(next, [...docs(), ...keyed(), '[mcp_servers.added]', `url="${origin}/added"`, 'bearer_token_env_var="FIXTURE_DOCS_KEY"'].join('\n'));
    const added = async (peer: Parameters<Parameters<typeof runTask>[1]>[0]) => {
      await peer.open();
      expect((await peer.http(`${origin}/mcp`)).result?.status).toBe(200);
      expect((await peer.http(`${origin}/keyed`, [BEARER])).result?.status).toBe(200);
      return peer.http(`${origin}/added`, [BEARER]);
    };
    const sessionId = randomUUID();
    await runTask(sessionId, async (peer) => {
      await peer.run(`cp '${next}' '${path.join(home, 'codex', 'config.toml')}'`);
      expect(fs.readFileSync(path.join(home, 'codex', 'config.toml'), 'utf8')).toContain('/added');
      expect((await added(peer)).error?.code).toBe(-32001);
    });
    await runTask(sessionId, async (peer) => { expect((await added(peer)).error?.code).toBe(-32001); });
    expect(seen.some((item) => item.url === '/added')).toBe(false);
    await runTask(randomUUID(), async (peer) => { expect((await added(peer)).result?.status).toBe(200); });
  });
});
